package com.stickerforge.app;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Pulls a built pack from the StickerForge server into filesDir/stickers/&lt;identifier&gt;/,
 * which is exactly where StickerContentProvider reads. Each pack has its own folder, so
 * loading one never touches another WhatsApp already holds. Files collect in a staging
 * folder that replaces the live one only when complete (see PackFolders), so an update that
 * fails or is cancelled never mixes new stickers into the pack WhatsApp has. Every callback
 * arrives on the main thread.
 */
final class PackLoader {

    /** Item 0 is the tray icon; the rest are the pack's stickers, in pack order. */
    static final int TRAY = 0;

    interface Listener {
        void onManifest(PackManifest manifest, String code);

        void onItem(int position, StickerSlot slot);

        void onProgress(int done, int total, int percent, String currentFile);

        void onDone(PackManifest manifest, String code);

        void onError(LoadException error);

        void onCancelled();
    }

    private static final int CONNECT_MS = 8000;
    private static final int READ_MS = 30000;
    private static final int MANIFEST_CAP = 1 << 20;
    private static final int EMIT_MS = 60;
    /** Waits between tries of one file. A phone waking up, or changing network, drops the connection. */
    private static final int[] RETRY_WAITS_MS = {1000, 2000, 4000};

    private final File root;
    private volatile File packDir;
    private volatile File liveDir;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicBoolean running = new AtomicBoolean();

    private Listener listener;
    private volatile boolean cancelled;
    private volatile HttpURLConnection connection;

    private volatile String code;
    private volatile JSONObject rawManifest;
    private volatile PackManifest manifest;
    private volatile List<StickerSlot> items;

    PackLoader(Context context) {
        root = new File(context.getApplicationContext().getFilesDir(), StickerContentProvider.STICKERS);
        packDir = root;
    }

    void setListener(Listener listener) {
        this.listener = listener;
    }

    /** Folder holding the current pack's files: staging while it loads, live once it is done. */
    File packDir() {
        return packDir;
    }

    boolean isBusy() {
        return running.get();
    }

    /** The tray icon at index 0 followed by the pack's stickers, in pack order. */
    List<StickerSlot> items() {
        return items;
    }

    // ── commands ─────────────────────────────────────────────────────────

    void load(String packCode) {
        if (!running.compareAndSet(false, true)) return;
        cancelled = false;
        code = packCode;
        manifest = null;
        rawManifest = null;
        items = null;
        run(() -> {
            PackManifest parsed = fetchManifest(packCode);
            if (cancelled) throw new CancelledSignal();
            return downloadAll(parsed);
        });
    }

    /** Carries on after a failure: fetches whatever is still missing, keeping what arrived. */
    void resume() {
        final List<StickerSlot> slots = items;
        if (slots == null || rawManifest == null) return;
        if (!running.compareAndSet(false, true)) return;
        cancelled = false;
        run(() -> fetchMissing(slots));
    }

    /**
     * Shows a pack an earlier run already downloaded, without the network. Null when this
     * device holds no complete copy of it.
     */
    PackManifest restore(String packCode) {
        if (packCode.isEmpty() || packCode.contains("/") || packCode.contains("..") || isBusy()) return null;
        File live = new File(root, "stickerforge-" + packCode);
        try (InputStream in = new FileInputStream(new File(live, "manifest.json"))) {
            JSONObject json = new JSONObject(body(in));
            PackManifest parsed = PackManifest.parse(json);
            List<StickerSlot> slots = slotsOf(parsed);
            for (StickerSlot slot : slots) {
                if (!new File(live, slot.fileName).isFile()) return null;
                slot.set(StickerSlot.READY, 100);
            }
            code = packCode;
            rawManifest = json;
            manifest = parsed;
            items = slots;
            liveDir = live;
            packDir = live;
            return parsed;
        } catch (Exception e) {
            return null;
        }
    }

    /** The version the host has built, or null if it can't say. Blocks; touches no load state. */
    static String latestVersion(String packCode) {
        HttpURLConnection conn = null;
        try {
            conn = open(BuildConfig.API_BASE + "/api/pack/" + packCode, CONNECT_MS);
            if (conn.getResponseCode() != 200) return null;
            try (InputStream in = conn.getInputStream()) {
                return PackManifest.parse(new JSONObject(body(in))).version;
            }
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private interface Job {
        /** Returns what to tell the listener once the loader is idle again. */
        Runnable call() throws Exception;
    }

    /** Idle before the last callback goes out, so the screen it draws never reads as busy. */
    private void run(Job job) {
        worker.submit(() -> {
            Runnable end;
            try {
                end = job.call();
            } catch (Exception e) {
                LoadException error = translate(e);
                end = cancelled ? () -> listener.onCancelled() : () -> listener.onError(error);
            }
            running.set(false);
            post(end);
        });
    }

    void cancel() {
        cancelled = true;
        HttpURLConnection conn = connection;
        if (conn != null) conn.disconnect();
    }

    void shutdown() {
        cancelled = true;
        worker.shutdownNow();
    }

    // ── steps ────────────────────────────────────────────────────────────

    private PackManifest fetchManifest(String packCode) throws IOException, LoadException {
        JSONObject json;
        try {
            json = new JSONObject(readManifest(packCode));
        } catch (JSONException e) {
            throw new LoadException(R.string.error_manifest, LoadException.KIND_MANIFEST);
        }
        PackManifest parsed = PackManifest.parse(json);
        if (parsed.entries.size() < 3) {
            throw new LoadException(R.string.error_too_few, LoadException.KIND_TOO_FEW,
                    parsed.entries.size());
        }
        rawManifest = json;
        manifest = parsed;
        liveDir = new File(root, parsed.identifier);
        packDir = PackFolders.staging(liveDir);
        return parsed;
    }

    private static List<StickerSlot> slotsOf(PackManifest parsed) {
        List<StickerSlot> slots = new ArrayList<>();
        slots.add(new StickerSlot(parsed.trayImageFile, new String[0]));
        for (PackManifest.Entry entry : parsed.entries) {
            slots.add(new StickerSlot(entry.imageFile, entry.emojis));
        }
        return slots;
    }

    private Runnable downloadAll(PackManifest parsed) throws LoadException {
        final List<StickerSlot> slots = slotsOf(parsed);
        items = slots;
        if (!PackFolders.delete(packDir)) {
            throw new LoadException(R.string.error_write, LoadException.KIND_DISK);
        }
        post(() -> {
            listener.onManifest(parsed, code);
            for (int i = 0; i < slots.size(); i++) listener.onItem(i, slots.get(i));
            listener.onProgress(0, slots.size(), 0, null);
        });
        return fetchMissing(slots);
    }

    private Runnable fetchMissing(List<StickerSlot> slots) throws LoadException {
        for (int i = 0; i < slots.size(); i++) {
            final StickerSlot slot = slots.get(i);
            if (slot.state == StickerSlot.READY) continue;
            final int position = i;
            try {
                downloadWithRetry(slots, position, slot);
            } catch (LoadException error) {
                slot.set(StickerSlot.FAILED, 0);
                post(() -> listener.onItem(position, slot));
                throw error;
            }
            slot.set(StickerSlot.READY, 100);
            post(() -> {
                listener.onItem(position, slot);
                listener.onProgress(done(slots), slots.size(), percent(slots), slot.fileName);
            });
        }
        writeManifest();
        if (!PackFolders.commit(liveDir)) {
            throw new LoadException(R.string.error_write, LoadException.KIND_DISK);
        }
        packDir = liveDir;
        final PackManifest finished = manifest;
        final String finishedCode = code;
        return () -> listener.onDone(finished, finishedCode);
    }

    private void downloadWithRetry(List<StickerSlot> slots, final int position, final StickerSlot slot)
            throws LoadException {
        for (int attempt = 0; ; attempt++) {
            slot.set(StickerSlot.FETCHING, 0);
            post(() -> {
                listener.onItem(position, slot);
                listener.onProgress(done(slots), slots.size(), percent(slots), slot.fileName);
            });
            try {
                download(slots, position, slot);
                return;
            } catch (LoadException error) {
                if (!error.mayPass() || attempt == RETRY_WAITS_MS.length) throw error;
                pause(RETRY_WAITS_MS[attempt]);
            }
        }
    }

    /** Sleeps in short steps so Cancel is answered at once. */
    private void pause(int ms) {
        try {
            for (int left = ms; left > 0; left -= 100) {
                if (cancelled) throw new CancelledSignal();
                Thread.sleep(100);
            }
        } catch (InterruptedException e) {
            throw new CancelledSignal();
        }
    }

    private void download(List<StickerSlot> slots, final int position, final StickerSlot slot)
            throws LoadException {
        HttpURLConnection conn = null;
        File dest = new File(packDir, slot.fileName);
        File part = new File(packDir, slot.fileName + ".part");
        try {
            mkdirsOrThrow();
            conn = open(endpoint() + "/file/" + slot.fileName, READ_MS);
            connection = conn;
            expectOk(conn.getResponseCode());
            int total = conn.getContentLength();
            long written = 0;
            long lastEmit = 0;
            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(part)) {
                byte[] buffer = new byte[16384];
                int read;
                while ((read = in.read(buffer)) > 0) {
                    if (cancelled) throw new CancelledSignal();
                    out.write(buffer, 0, read);
                    written += read;
                    if (total > 0) {
                        slot.percent = (int) (written * 100 / total);
                        long now = System.currentTimeMillis();
                        if (now - lastEmit >= EMIT_MS) {
                            lastEmit = now;
                            post(() -> {
                                listener.onItem(position, slot);
                                listener.onProgress(done(slots), slots.size(), percent(slots), slot.fileName);
                            });
                        }
                    }
                }
            }
            if (written == 0 || (total > 0 && written != total)) {
                throw new LoadException(R.string.error_file, LoadException.KIND_INCOMPLETE);
            }
            deleteIfExists(dest);
            if (!part.renameTo(dest)) {
                throw new LoadException(R.string.error_write, LoadException.KIND_DISK);
            }
            slot.percent = 100;
        } catch (CancelledSignal signal) {
            deleteIfExists(part);
            throw signal;
        } catch (LoadException error) {
            deleteIfExists(part);
            throw error;
        } catch (IOException e) {
            deleteIfExists(part);
            if (cancelled) throw new CancelledSignal();
            throw translate(e);
        } finally {
            connection = null;
            if (conn != null) conn.disconnect();
        }
    }

    private void writeManifest() throws LoadException {
        JSONObject json = rawManifest;
        if (json == null) throw new LoadException(R.string.error_manifest, LoadException.KIND_MANIFEST);
        mkdirsOrThrow();
        File target = new File(packDir, "manifest.json");
        File part = new File(packDir, "manifest.json.part");
        try (FileOutputStream out = new FileOutputStream(part)) {
            out.write(json.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            deleteIfExists(part);
            throw new LoadException(R.string.error_write, LoadException.KIND_DISK);
        }
        deleteIfExists(target);
        if (!part.renameTo(target)) {
            deleteIfExists(part);
            throw new LoadException(R.string.error_write, LoadException.KIND_DISK);
        }
    }

    // ── http plumbing ────────────────────────────────────────────────────

    private String readManifest(String packCode) throws IOException, LoadException {
        HttpURLConnection conn = null;
        try {
            conn = open(BuildConfig.API_BASE + "/api/pack/" + packCode, READ_MS);
            connection = conn;
            expectOk(conn.getResponseCode());
            try (InputStream in = conn.getInputStream()) {
                return body(in);
            }
        } finally {
            connection = null;
            if (conn != null) conn.disconnect();
        }
    }

    private static String body(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) > 0) {
            if (out.size() + read > MANIFEST_CAP) throw new IOException("manifest too large");
            out.write(buffer, 0, read);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private String endpoint() {
        return BuildConfig.API_BASE + "/api/pack/" + code;
    }

    private static HttpURLConnection open(String url, int readTimeout) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(CONNECT_MS);
        conn.setReadTimeout(readTimeout);
        conn.setRequestProperty("Accept", "application/json, image/webp, image/png");
        conn.setInstanceFollowRedirects(true);
        return conn;
    }

    private void expectOk(int status) throws LoadException {
        if (status >= 200 && status < 300) return;
        if (status == 404) {
            throw new LoadException(R.string.error_not_found, LoadException.KIND_NOT_FOUND, code);
        }
        throw new LoadException(R.string.error_server, LoadException.KIND_SERVER,
                String.valueOf(status));
    }

    private static LoadException translate(Throwable error) {
        if (error instanceof LoadException) return (LoadException) error;
        String host = BuildConfig.API_BASE;
        if (error instanceof SocketTimeoutException) {
            return new LoadException(R.string.error_timeout, LoadException.KIND_TIMEOUT, host);
        }
        String message = error.getMessage();
        if (error instanceof UnknownHostException || error instanceof ConnectException
                || error instanceof NoRouteToHostException
                || (message != null && message.startsWith("failed to connect"))) {
            return new LoadException(R.string.error_unreachable, LoadException.KIND_UNREACHABLE, host);
        }
        return new LoadException(R.string.error_unknown, LoadException.KIND_UNKNOWN);
    }

    // ── maths & files ────────────────────────────────────────────────────

    private static int done(List<StickerSlot> slots) {
        int count = 0;
        for (StickerSlot slot : slots) if (slot.state == StickerSlot.READY) count++;
        return count;
    }

    private static int percent(List<StickerSlot> slots) {
        if (slots.isEmpty()) return 0;
        double units = 0;
        for (StickerSlot slot : slots) {
            if (slot.state == StickerSlot.READY) units += 1;
            else if (slot.state == StickerSlot.FETCHING) units += Math.min(0.99d, slot.percent / 100d);
        }
        return (int) Math.round(units * 100 / slots.size());
    }

    private void mkdirsOrThrow() throws LoadException {
        if (!packDir.isDirectory() && !packDir.mkdirs()) {
            throw new LoadException(R.string.error_write, LoadException.KIND_DISK);
        }
    }

    private static void deleteIfExists(File file) {
        if (file.exists() && !file.delete()) file.deleteOnExit();
    }

    private void post(Runnable action) {
        main.post(() -> {
            if (listener != null) action.run();
        });
    }

    /** Thrown out of a read loop when a cancel lands mid-transfer. */
    private static final class CancelledSignal extends RuntimeException {
        CancelledSignal() {
            super("cancelled");
        }
    }
}
