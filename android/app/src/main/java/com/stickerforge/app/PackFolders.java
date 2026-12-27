package com.stickerforge.app;

import java.io.File;

/**
 * Replaces an installed pack's folder in one step. A pack downloads into
 * {@code <identifier>.next} and only takes the live name once it is complete, so a failed
 * or cancelled update leaves the pack WhatsApp already holds exactly as it was. The
 * provider ignores both suffixed names: a folder only counts when its manifest names it.
 */
final class PackFolders {

    private static final String NEXT = ".next";
    private static final String PREV = ".prev";

    private PackFolders() {}

    /** Where a download of this pack is collected. */
    static File staging(File live) {
        return new File(live.getPath() + NEXT);
    }

    /**
     * Puts the finished download in the live folder's place. False when the disk refused,
     * with the previous pack still (or again) live. Shares a lock with the provider's
     * reads, so WhatsApp never looks between the two renames.
     */
    static synchronized boolean commit(File live) {
        File next = staging(live);
        File prev = new File(live.getPath() + PREV);
        if (!next.isDirectory()) return false;
        if (live.exists()) {
            if (!delete(prev) || !live.renameTo(prev)) return false;
        }
        if (!next.renameTo(live)) {
            if (prev.exists()) prev.renameTo(live);
            return false;
        }
        delete(prev);
        return true;
    }

    /**
     * Cleans up after a process killed mid-update: a pack caught between the two renames
     * is put back, and half-finished downloads go. Runs before anything can be downloading.
     */
    static synchronized void recover(File root) {
        File[] entries = root.listFiles();
        if (entries == null) return;
        for (File entry : entries) {
            String path = entry.getPath();
            if (path.endsWith(NEXT)) {
                delete(entry);
            } else if (path.endsWith(PREV)) {
                File live = new File(path.substring(0, path.length() - PREV.length()));
                if (live.exists()) delete(entry);
                else entry.renameTo(live);
            }
        }
    }

    /** Removes a folder and its files. True when nothing is left at that path. */
    static boolean delete(File target) {
        File[] children = target.listFiles();
        if (children != null) for (File child : children) delete(child);
        return !target.exists() || target.delete();
    }
}
