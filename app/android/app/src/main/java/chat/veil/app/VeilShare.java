package chat.veil.app;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * "Share to Veil" from other apps (gallery, files, browser...): ACTION_SEND and
 * ACTION_SEND_MULTIPLE, see AndroidManifest.xml.
 *
 * The shared files are copied into the app's private cache right away (another
 * app's permission to read them ends with this activity), then the Veil page
 * asks for them over its channel (VeilPush: shareGet, shareRead in pieces,
 * shareDone). The page lets the person pick a group and encrypts and sends them
 * like any attachment. Nothing is sent anywhere by the app itself.
 */
final class VeilShare {

    private static final String TAG = "VeilShare";
    /** As the web page's own limit (web/room/attachments.ts); the server has the final say. */
    static final long MAX_BYTES = 25L * 1024 * 1024;
    static final int MAX_FILES = 10;
    /** One piece for shareRead, before base64. */
    private static final int CHUNK = 512 * 1024;

    private static final class Item {
        final File file;
        final String name, type;
        final long size;

        Item(File file, String name, String type, long size) {
            this.file = file;
            this.name = name;
            this.type = type;
            this.size = size;
        }
    }

    private static String text = "";
    private static final List<Item> files = new ArrayList<>();
    private static final List<String> skipped = new ArrayList<>();
    private static volatile boolean ready;
    /** Read on the UI thread (hello) while a copy may be running: no lock. */
    private static volatile boolean hasContent;

    private VeilShare() {}

    static boolean pending() {
        return ready && hasContent;
    }

    static boolean isShare(Intent intent) {
        String a = intent == null ? null : intent.getAction();
        return Intent.ACTION_SEND.equals(a) || Intent.ACTION_SEND_MULTIPLE.equals(a);
    }

    /** Copy what was shared (background thread), then call done on the UI thread. */
    static void take(MainActivity activity, Intent intent, Runnable done) {
        Context c = activity.getApplicationContext();
        String shared = intent.getStringExtra(Intent.EXTRA_TEXT);
        String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            ArrayList<Uri> list = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        } else {
            Uri one = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class) : intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (one != null) uris.add(one);
        }
        String type = intent.getType();
        new Thread(() -> {
            synchronized (VeilShare.class) {
                clearLocked(c);
                StringBuilder t = new StringBuilder();
                // A shared web page comes as subject (its title) + text (its link).
                if (subject != null && !subject.trim().isEmpty() && (shared == null || !shared.contains(subject.trim()))) t.append(subject.trim());
                if (shared != null && !shared.trim().isEmpty()) t.append(t.length() > 0 ? "\n" : "").append(shared.trim());
                text = t.length() > 20000 ? t.substring(0, 20000) : t.toString();
                File dir = new File(c.getCacheDir(), "share");
                dir.mkdirs();
                ContentResolver cr = c.getContentResolver();
                for (Uri uri : uris) {
                    String name = displayName(cr, uri);
                    if (files.size() >= MAX_FILES) {
                        skipped.add(name);
                        continue;
                    }
                    // Only content the sharing app granted us, never this app's own files.
                    if (!"content".equals(uri.getScheme()) || (c.getPackageName() + ".fileprovider").equals(uri.getAuthority())) {
                        skipped.add(name);
                        continue;
                    }
                    File out = new File(dir, String.valueOf(files.size()));
                    long size = 0;
                    boolean ok = true;
                    try (InputStream in = cr.openInputStream(uri); OutputStream os = new FileOutputStream(out)) {
                        if (in == null) throw new java.io.IOException("no stream");
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            size += n;
                            if (size > MAX_BYTES) {
                                ok = false;
                                break;
                            }
                            os.write(buf, 0, n);
                        }
                    } catch (Exception e) {
                        Log.w(TAG, "read shared file", e);
                        ok = false;
                    }
                    if (!ok) {
                        out.delete();
                        skipped.add(name);
                        continue;
                    }
                    String mime = cr.getType(uri);
                    if (mime == null) mime = type != null && !type.contains("*") ? type : "";
                    files.add(new Item(out, name, mime, size));
                }
                hasContent = !text.isEmpty() || !files.isEmpty() || !skipped.isEmpty();
                ready = true;
            }
            activity.runOnUiThread(done);
        }).start();
    }

    private static String displayName(ContentResolver cr, Uri uri) {
        String name = null;
        try (Cursor cur = cr.query(uri, new String[] {OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cur != null && cur.moveToFirst()) name = cur.getString(0);
        } catch (Exception ignored) {
            // fall back below
        }
        if (name == null || name.trim().isEmpty()) name = uri.getLastPathSegment();
        if (name == null || name.trim().isEmpty()) name = "file";
        name = name.replaceAll("[\\\\/\\u0000-\\u001f]", "_");
        return name.length() > 200 ? name.substring(name.length() - 200) : name;
    }

    /** { text, files: [{ i, name, type, size }], skipped: [names] } */
    static synchronized JSONObject describe() throws Exception {
        JSONObject r = new JSONObject().put("text", ready ? text : "");
        JSONArray list = new JSONArray();
        if (ready) {
            for (int i = 0; i < files.size(); i++) {
                Item it = files.get(i);
                list.put(new JSONObject().put("i", i).put("name", it.name).put("type", it.type).put("size", it.size));
            }
        }
        r.put("files", list);
        JSONArray skip = new JSONArray();
        if (ready) for (String s : skipped) skip.put(s);
        r.put("skipped", skip);
        r.put("maxMb", MAX_BYTES / (1024 * 1024));
        return r;
    }

    /** { data: base64 of up to CHUNK bytes from `at`, end: true at the end of the file } */
    static synchronized JSONObject read(Context c, int i, long at) throws Exception {
        if (!ready || i < 0 || i >= files.size()) throw new IllegalArgumentException("gone");
        Item it = files.get(i);
        if (at < 0 || at > it.size) throw new IllegalArgumentException("bad offset");
        int len = (int) Math.min(CHUNK, it.size - at);
        byte[] buf = new byte[len];
        try (RandomAccessFile f = new RandomAccessFile(it.file, "r")) {
            f.seek(at);
            f.readFully(buf);
        }
        return new JSONObject().put("data", Base64.encodeToString(buf, Base64.NO_WRAP)).put("end", at + len >= it.size);
    }

    static synchronized void clear(Context c) {
        clearLocked(c);
    }

    private static void clearLocked(Context c) {
        ready = false;
        hasContent = false;
        text = "";
        files.clear();
        skipped.clear();
        File dir = new File(c.getCacheDir(), "share");
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) f.delete();
    }
}
