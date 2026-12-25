package chat.veil.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Remembers which Veil server this app talks to, and keeps the window on it.
 *
 * The launcher page (app/www) asks for the team's server address and stores it
 * here. From then on the WebView may show exactly two things: the launcher
 * itself and that one https origin. Any other link goes to the system browser
 * (Capacitor's default), so a link in a chat can never load inside the app.
 *
 * "veilapp://change-server" (the link on Veil's sign-in page inside the app)
 * brings the launcher back so another address can be entered.
 *
 * "veilapp://open?url=https://server/#…" (the "Open in the app" button on Veil
 * links opened in a phone's browser, see MainActivity) opens such a link here:
 * on the saved server right away; a link to another server goes through the
 * launcher, which asks before switching (pendingLink, read by getServer).
 */
@CapacitorPlugin(name = "VeilShell")
public class VeilShellPlugin extends Plugin {

    static final String PREFS = "veil_shell";
    static final String KEY = "server";

    /** A Veil link from outside, for the launcher to open or ask about. Taken by getServer. */
    static volatile String pendingLink;

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /**
     * May a server's page load in this window? Not on a system WebView too old for
     * origin-bound channels: there Capacitor's native bridge is a plain JavaScript
     * interface, which every page loaded here could call (the launcher's plugins, and
     * native requests that carry the cookies of any site this WebView has signed in to).
     * Such a phone opens the server in its browser instead (Capacitor's default for
     * other sites). The Veil page needs a newer WebView anyway.
     */
    static boolean canHost() {
        return WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER);
    }

    /** "https://host[:port]" for an https URL, otherwise null. */
    static String origin(Uri uri) {
        if (uri == null || uri.getScheme() == null || uri.getHost() == null) return null;
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost().isEmpty()) return null;
        String origin = "https://" + uri.getHost().toLowerCase();
        int port = uri.getPort();
        return port == -1 || port == 443 ? origin : origin + ":" + port;
    }

    @PluginMethod
    public void getServer(PluginCall call) {
        JSObject result = new JSObject();
        String server = prefs().getString(KEY, null);
        if (server != null) result.put("url", server);
        String link = pendingLink;
        pendingLink = null;
        if (link != null) result.put("open", link);
        call.resolve(result);
    }

    @PluginMethod
    public void setServer(PluginCall call) {
        String raw = call.getString("url");
        String server = raw == null ? null : origin(Uri.parse(raw));
        if (server == null) {
            call.reject("an https address is required");
            return;
        }
        prefs().edit().putString(KEY, server).commit();
        JSObject result = new JSObject();
        result.put("url", server);
        // Queued on the UI thread before the launcher's navigation to the server (which also
        // goes through the UI thread), so the server's page finds window.VeilNative. The answer
        // does not wait for it: if that step ever stalls, the launcher still moves on.
        serverChanged();
        call.resolve(result);
    }

    @PluginMethod
    public void clearServer(PluginCall call) {
        prefs().edit().remove(KEY).commit();
        serverChanged();
        call.resolve();
    }

    private void serverChanged() {
        android.app.Activity a = getActivity();
        if (!(a instanceof MainActivity)) return;
        a.runOnUiThread(() -> {
            try {
                ((MainActivity) a).serverChanged();
            } catch (RuntimeException e) {
                android.util.Log.w("VeilShell", "serverChanged", e);
            }
        });
    }

    /** true: do not load here. false: load in the app. null: Capacitor decides (other sites open in the browser). */
    @Override
    public Boolean shouldOverrideLoad(Uri url) {
        if ("veilapp".equalsIgnoreCase(url.getScheme())) {
            String home = bridge.getAppUrl();
            String launcher = home + (home.endsWith("/") ? "" : "/") + "?change";
            bridge.getWebView().post(() -> bridge.getWebView().loadUrl(launcher));
            return true;
        }
        String server = prefs().getString(KEY, null);
        if (server != null && server.equals(origin(url))) return canHost() ? false : null;
        return null;
    }
}
