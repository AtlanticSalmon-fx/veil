package chat.veil.app;

import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * "A new version is out": the official app is not in an app store, so it looks for itself.
 *
 * Once a day (setting "updates", on by default; VeilLock has the settings) it asks GitHub
 * for the latest release of the repository it was built from (BuildConfig.UPDATE_REPO,
 * empty in builds that should not ask) and, if that release is newer and has an APK,
 * offers to download it. Downloading happens in the browser and installing in Android's
 * own installer, which only accepts an update signed with the same key as the installed
 * app, so a wrong file cannot replace it. GitHub sees the phone's IP address once a day
 * and nothing else (no account, nothing about the server or the chats).
 */
final class VeilUpdate {

    private static final String TAG = "VeilUpdate";
    private static final long DAY_MS = 24L * 60 * 60 * 1000;

    interface Result {
        void done(JSONObject result, String error);
    }

    private VeilUpdate() {}

    /** This build can look for updates (a release build that names its repository). */
    static boolean enabled() {
        return !BuildConfig.DEBUG && !BuildConfig.UPDATE_REPO.isEmpty();
    }

    /** On start: at most once a day, and only if turned on. Shows a dialog if there is something. */
    static void daily(MainActivity activity) {
        if (!enabled()) return;
        SharedPreferences p = VeilLock.prefs(activity);
        if (!p.getBoolean("updates", true)) return;
        long now = System.currentTimeMillis();
        if (now - p.getLong("updateCheckedAt", 0) < DAY_MS) return;
        p.edit().putLong("updateCheckedAt", now).apply();
        check(activity, false, (r, error) -> {
            if (r == null || !r.optBoolean("newer")) return;
            String version = r.optString("latest");
            if (version.equals(p.getString("updateSkipped", ""))) return;
            offer(activity, r);
        });
    }

    /** Ask GitHub now. result: { current, latest, newer, url }. Manual checks also show the dialog. */
    static void check(MainActivity activity, boolean manual, Result cb) {
        if (!enabled()) {
            cb.done(null, "unavailable");
            return;
        }
        new Thread(() -> {
            JSONObject result = null;
            String error = null;
            try {
                JSONObject release = new JSONObject(get("https://api.github.com/repos/" + BuildConfig.UPDATE_REPO + "/releases/latest"));
                String latest = release.optString("tag_name").replaceFirst("^v", "");
                String apk = null;
                JSONArray assets = release.optJSONArray("assets");
                for (int i = 0; assets != null && i < assets.length(); i++) {
                    JSONObject a = assets.getJSONObject(i);
                    String url = a.optString("browser_download_url");
                    if (a.optString("name").endsWith(".apk") && url.startsWith("https://github.com/")) apk = url;
                }
                String page = release.optString("html_url");
                if (!page.startsWith("https://github.com/")) page = "https://github.com/" + BuildConfig.UPDATE_REPO + "/releases/latest";
                result = new JSONObject()
                    .put("current", BuildConfig.VERSION_NAME)
                    .put("latest", latest)
                    .put("newer", apk != null && newer(latest, BuildConfig.VERSION_NAME))
                    .put("url", apk != null ? apk : page)
                    .put("page", page);
            } catch (Exception e) {
                Log.w(TAG, "check", e);
                error = "offline";
            }
            JSONObject r = result;
            String err = error;
            new Handler(Looper.getMainLooper()).post(() -> {
                if (manual && r != null && r.optBoolean("newer")) offer(activity, r);
                cb.done(r, err);
            });
        }).start();
    }

    private static String get(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(10000);
        c.setReadTimeout(10000);
        c.setRequestProperty("Accept", "application/vnd.github+json");
        c.setRequestProperty("User-Agent", "VeilApp");
        try {
            if (c.getResponseCode() != 200) throw new Exception("HTTP " + c.getResponseCode());
            try (InputStream in = c.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[16 * 1024];
                int n;
                while ((n = in.read(buf)) > 0 && out.size() < 2 * 1024 * 1024) out.write(buf, 0, n);
                return out.toString(StandardCharsets.UTF_8.name());
            }
        } finally {
            c.disconnect();
        }
    }

    /** "0.10.0" > "0.9.3"; anything that is not x.y.z is never newer. */
    static boolean newer(String a, String b) {
        int[] x = parse(a), y = parse(b);
        if (x == null || y == null) return false;
        for (int i = 0; i < 3; i++) if (x[i] != y[i]) return x[i] > y[i];
        return false;
    }

    private static int[] parse(String v) {
        String[] p = v.trim().split("[.-]");
        if (p.length < 3) return null;
        try {
            return new int[] {Integer.parseInt(p[0]), Integer.parseInt(p[1]), Integer.parseInt(p[2])};
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static void offer(MainActivity activity, JSONObject r) {
        if (activity.isFinishing() || activity.isDestroyed() || activity.lock.isLocked()) return;
        String version = r.optString("latest");
        new AlertDialog.Builder(activity)
            .setTitle(activity.getString(R.string.update_title, version))
            .setMessage(activity.getString(R.string.update_body, BuildConfig.VERSION_NAME))
            .setPositiveButton(R.string.update_download, (d, w) -> {
                try {
                    activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(r.optString("url"))));
                } catch (Exception e) {
                    Log.w(TAG, "open", e);
                }
            })
            .setNegativeButton(R.string.update_later, null)
            .setNeutralButton(R.string.update_skip, (d, w) -> VeilLock.prefs(activity).edit().putString("updateSkipped", version).apply())
            .show();
    }
}
