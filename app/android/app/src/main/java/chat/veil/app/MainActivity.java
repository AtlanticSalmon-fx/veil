package chat.veil.app;

import android.content.Intent;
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

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(VeilShellPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        // Passkeys (WebAuthn) inside the WebView. Android only allows this for
        // sites that name this app in /.well-known/assetlinks.json, see docs/app.md.
        WebSettings settings = getBridge().getWebView().getSettings();
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
            WebSettingsCompat.setWebAuthenticationSupport(settings, WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP);
        }

        // Push notifications (VeilPush): the server's page gets window.VeilNative.
        push = new VeilPush(this);
        push.attach();
        push.openRoom(getIntent().getStringExtra(VeilPush.EXTRA_ROOM));
    }

    /** The server address changed (VeilShellPlugin): give the new origin the push channel. */
    void serverChanged() {
        if (push != null) push.attach();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (push != null) push.openRoom(intent.getStringExtra(VeilPush.EXTRA_ROOM));
    }

    @Override
    public void onResume() {
        super.onResume();
        visible = true;
    }

    @Override
    public void onPause() {
        super.onPause();
        visible = false;
    }
}
