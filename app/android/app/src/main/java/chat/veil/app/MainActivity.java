package chat.veil.app;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebSettings;
import androidx.activity.EdgeToEdge;
import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    /** The app is on screen: pushes then show no notification (the page shows the message). */
    static volatile boolean visible;

    private VeilPush push;
    VeilLock lock;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(VeilShellPlugin.class);
        // Before the launcher asks for it (getServer): a link that started the app.
        takeLink(getIntent(), true);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        // Passkeys (WebAuthn) inside the WebView. Android only allows this for
        // sites that name this app in /.well-known/assetlinks.json, see docs/app.md.
        WebSettings settings = getBridge().getWebView().getSettings();
        // No scroll bar along the right edge (the page scrolls inside its own panes anyway).
        getBridge().getWebView().setVerticalScrollBarEnabled(false);
        getBridge().getWebView().setHorizontalScrollBarEnabled(false);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
            WebSettingsCompat.setWebAuthenticationSupport(settings, WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP);
        }

        // App lock, hidden recent-apps picture, no screenshots (VeilLock).
        lock = new VeilLock(this);
        lock.applyWindow();

        // The page's channel (VeilPush): push, sharing, settings, notification buttons.
        push = new VeilPush(this);
        push.attach();
        handle(getIntent());
    }

    /** The server address changed (VeilShellPlugin): give the new origin the push channel. */
    void serverChanged() {
        if (push != null) push.attach();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        takeLink(intent, false);
        handle(intent);
    }

    /** A tapped notification, a reply that was not sent, or something shared into the app. */
    private void handle(Intent intent) {
        if (intent == null || push == null) return;
        String draft = intent.getStringExtra(VeilPush.EXTRA_DRAFT);
        if (draft != null) push.openDraft(intent.getStringExtra(VeilPush.EXTRA_ROOM), draft);
        else push.openRoom(intent.getStringExtra(VeilPush.EXTRA_ROOM));
        if (VeilShare.isShare(intent)) VeilShare.take(this, intent, push::shareReady);
        // Handled once: not again when the activity is recreated.
        intent.removeExtra(VeilPush.EXTRA_ROOM);
        intent.removeExtra(VeilPush.EXTRA_DRAFT);
        if (VeilShare.isShare(intent)) intent.setAction(Intent.ACTION_MAIN);
    }

    /**
     * "Open in the Veil app" on a Veil link in the phone's browser (web/openInApp.ts):
     * veilapp://open?url=https://server/#g=…  Only the part after # is kept, so it can
     * only open the server's own start page with that link. On the saved server it
     * opens right away; a link to another server goes through the launcher, which
     * asks before switching (VeilShellPlugin.pendingLink).
     */
    private void takeLink(Intent intent, boolean starting) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri data = intent.getData();
        if (data == null || !"veilapp".equalsIgnoreCase(data.getScheme()) || !"open".equalsIgnoreCase(data.getHost())) return;
        String raw = data.getQueryParameter("url");
        Uri url = raw == null ? null : Uri.parse(raw);
        String origin = VeilShellPlugin.origin(url);
        if (origin == null) return;
        String fragment = url.getEncodedFragment();
        String link = origin + "/" + (fragment == null ? "" : "#" + (fragment.length() > 2000 ? fragment.substring(0, 2000) : fragment));
        String saved = getSharedPreferences(VeilShellPlugin.PREFS, Context.MODE_PRIVATE).getString(VeilShellPlugin.KEY, null);
        intent.setData(null);
        if (starting || getBridge() == null) {
            VeilShellPlugin.pendingLink = link;
        } else if (origin.equals(saved) && VeilShellPlugin.canHost()) {
            getBridge().getWebView().loadUrl(link);
        } else {
            VeilShellPlugin.pendingLink = link;
            String home = getBridge().getAppUrl();
            getBridge().getWebView().loadUrl(home + (home.endsWith("/") ? "" : "/") + "?open");
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        if (lock != null) lock.onStart();
    }

    @Override
    public void onResume() {
        super.onResume();
        visible = true;
        if (lock != null) {
            lock.onResume();
            if (!lock.isLocked()) VeilUpdate.daily(this);
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        visible = false;
    }

    @Override
    public void onStop() {
        super.onStop();
        if (lock != null) lock.onStop();
    }

    @Override
    public void onDestroy() {
        if (push != null) push.detach();
        super.onDestroy();
    }
}
