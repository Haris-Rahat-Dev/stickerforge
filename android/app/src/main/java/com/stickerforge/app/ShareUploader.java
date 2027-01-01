package com.stickerforge.app;

import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * Streams a shared clip to {@code POST /api/upload} as the multipart "file" field, signed
 * with the phone's link token. That token can only upload; it lands in the account's
 * staging shelf on the StickerForge host.
 */
final class ShareUploader {

    /** The host refused the token: the phone was never linked, or linked again elsewhere. */
    static final class NotLinked extends IOException {
        NotLinked() { super("not linked"); }
    }

    private ShareUploader() {}

    /** Blocking; call off the main thread. Returns the uploaded file's display name. */
    static String upload(ContentResolver resolver, Uri uri, String token) throws IOException {
        String name = displayName(resolver, uri);
        String type = resolver.getType(uri);
        if (type == null) type = "application/octet-stream";
        String boundary = "sf" + UUID.randomUUID().toString().replace("-", "");

        HttpURLConnection conn = (HttpURLConnection) new URL(BuildConfig.API_BASE + "/api/upload").openConnection();
        conn.setConnectTimeout(10_000);
        conn.setReadTimeout(120_000);
        conn.setDoOutput(true);
        conn.setRequestMethod("POST");
        conn.setChunkedStreamingMode(64 * 1024);
        conn.setRequestProperty("Authorization", "Device " + token);
        conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
        try {
            try (OutputStream out = conn.getOutputStream();
                 InputStream in = resolver.openInputStream(uri)) {
                if (in == null) throw new IOException("cannot read " + name);
                String head = "--" + boundary + "\r\n"
                        + "Content-Disposition: form-data; name=\"file\"; filename=\""
                        + name.replace("\"", "'").replace("\r", "").replace("\n", "") + "\"\r\n"
                        + "Content-Type: " + type + "\r\n\r\n";
                out.write(head.getBytes(StandardCharsets.UTF_8));
                byte[] buf = new byte[64 * 1024];
                for (int n; (n = in.read(buf)) != -1; ) out.write(buf, 0, n);
                out.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            if (code == 401) throw new NotLinked();
            if (code / 100 != 2) throw new IOException(name + " — " + reason(conn, code));
            return name;
        } finally {
            conn.disconnect();
        }
    }

    /** Blocking; sends a shared URL to {@code POST /api/import-url} and returns how many items landed in Staging. */
    static int importUrl(String url, String token) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(BuildConfig.API_BASE + "/api/import-url").openConnection();
        conn.setConnectTimeout(10_000);
        conn.setReadTimeout(120_000);
        conn.setDoOutput(true);
        conn.setRequestMethod("POST");
        conn.setRequestProperty("Authorization", "Device " + token);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        try {
            org.json.JSONObject payload = new org.json.JSONObject();
            payload.put("url", url);
            byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(bytes);
            }
            int code = conn.getResponseCode();
            if (code == 401) throw new NotLinked();
            if (code / 100 != 2) throw new IOException(reason(conn, code));
            try (InputStream in = conn.getInputStream()) {
                java.io.ByteArrayOutputStream body = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                for (int n; body.size() < 256 * 1024 && (n = in.read(buf)) != -1; ) body.write(buf, 0, n);
                org.json.JSONObject resp = new org.json.JSONObject(body.toString("UTF-8"));
                org.json.JSONArray arr = resp.optJSONArray("files");
                return arr != null ? arr.length() : 1;
            }
        } catch (org.json.JSONException e) {
            throw new IOException("bad response from server");
        } finally {
            conn.disconnect();
        }
    }

    /** The host's own explanation ({"error": "…"}) when it sent one, else the status code. */
    private static String reason(HttpURLConnection conn, int code) {
        try (InputStream err = conn.getErrorStream()) {
            if (err != null) {
                java.io.ByteArrayOutputStream body = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                for (int n; body.size() < 16 * 1024 && (n = err.read(buf)) != -1; ) body.write(buf, 0, n);
                String message = new org.json.JSONObject(body.toString("UTF-8")).optString("error", "");
                if (!message.isEmpty()) return message;
            }
        } catch (IOException | org.json.JSONException ignored) {
            // not JSON, or the connection dropped: the status code will do
        }
        return "the server answered " + code;
    }

    private static String displayName(ContentResolver resolver, Uri uri) {
        try (Cursor c = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getString(0);
        } catch (RuntimeException ignored) {
            // some providers refuse the query; the path segment is good enough
        }
        String last = uri.getLastPathSegment();
        return last != null ? last : "clip.mp4";
    }
}
