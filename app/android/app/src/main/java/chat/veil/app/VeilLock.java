package chat.veil.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.os.SystemClock;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import java.util.function.Consumer;
import org.json.JSONObject;

/**
 * The app's own privacy settings, changed from the Veil page (its "App" settings,
 * over the channel in VeilPush):
 *
 *   lock           ask for a fingerprint, face or the phone's screen lock when Veil is
 *                  opened again after lockAfter seconds away (0: every time)
 *   hideRecents    the recent-apps screen shows no chat (always while lock is on)
 *   noScreenshots  no screenshots or screen recording of the app (FLAG_SECURE)
 *   updates        look for a new version once a day (VeilUpdate)
 *
 * The lock is a cover over the app, not encryption: the keys stay where they are
 * (the WebView's storage), as on the web. It keeps out someone holding the
 * unlocked phone, and keeps chats out of the recent-apps screen.
 */
final class VeilLock {

    static final String PREFS = "veil_app";
    private static final int AUTHENTICATORS = BiometricManager.Authenticators.BIOMETRIC_WEAK | BiometricManager.Authenticators.DEVICE_CREDENTIAL;

    private final MainActivity activity;
    private final OnBackPressedCallback back;
    private View cover;
    private boolean locked;
    private boolean authenticating;
    private boolean started;
    private long hiddenAt = -1;

    VeilLock(MainActivity activity) {
        this.activity = activity;
        // While locked, "back" leaves the app instead of going back inside it.
        back = new OnBackPressedCallback(false) {
            @Override
            public void handleOnBackPressed() {
                activity.moveTaskToBack(true);
            }
        };
        activity.getOnBackPressedDispatcher().addCallback(activity, back);
    }

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static boolean canLock(Context c) {
        return BiometricManager.from(c).canAuthenticate(AUTHENTICATORS) == BiometricManager.BIOMETRIC_SUCCESS;
    }

    /** The settings, for the page. */
    static JSONObject settings(Context c) throws Exception {
        SharedPreferences p = prefs(c);
        return new JSONObject()
            .put("lock", p.getBoolean("lock", false))
            .put("lockAfter", p.getInt("lockAfter", 60))
            .put("hideRecents", p.getBoolean("hideRecents", false))
            .put("noScreenshots", p.getBoolean("noScreenshots", false))
            .put("updates", p.getBoolean("updates", true))
            .put("canLock", canLock(c))
            .put("canUpdate", VeilUpdate.enabled());
    }

    boolean isLocked() {
        return locked;
    }

    // ---- window flags -------------------------------------------------------------------

    void applyWindow() {
        SharedPreferences p = prefs(activity);
        boolean hide = p.getBoolean("hideRecents", false) || p.getBoolean("lock", false);
        // Before Android 13 the only way to keep the recent-apps picture blank is FLAG_SECURE,
        // which also blocks screenshots.
        boolean secure = p.getBoolean("noScreenshots", false) || (hide && Build.VERSION.SDK_INT < 33);
        if (secure) activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        else activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
        if (Build.VERSION.SDK_INT >= 33) activity.setRecentsScreenshotEnabled(!hide);
    }

    // ---- lifecycle (from MainActivity) --------------------------------------------------

    void onStart() {
        if (authenticating) return;
        SharedPreferences p = prefs(activity);
        boolean first = !started;
        started = true;
        if (!p.getBoolean("lock", false)) return;
        long after = p.getInt("lockAfter", 60) * 1000L;
        if (first || (hiddenAt >= 0 && SystemClock.elapsedRealtime() - hiddenAt >= after)) lock();
    }

    void onResume() {
        if (locked && !authenticating && cover != null) cover.post(this::prompt);
    }

    void onStop() {
        if (authenticating || activity.isChangingConfigurations()) return;
        hiddenAt = SystemClock.elapsedRealtime();
        SharedPreferences p = prefs(activity);
        // "Every time": cover now, so nothing shows for a moment on the way back.
        if (p.getBoolean("lock", false) && p.getInt("lockAfter", 60) == 0) lock();
    }

    // ---- the cover ----------------------------------------------------------------------

    private void lock() {
        if (locked) return;
        locked = true;
        back.setEnabled(true);
        if (cover == null) cover = makeCover();
        if (cover.getParent() == null) activity.addContentView(cover, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        cover.setVisibility(View.VISIBLE);
        View web = activity.getBridge() == null ? null : activity.getBridge().getWebView();
        if (web != null) web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
    }

    private void unlock() {
        locked = false;
        hiddenAt = -1;
        back.setEnabled(false);
        if (cover != null) cover.setVisibility(View.GONE);
        View web = activity.getBridge() == null ? null : activity.getBridge().getWebView();
        if (web != null) web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
    }

    private int dp(int v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, activity.getResources().getDisplayMetrics());
    }

    private View makeCover() {
        boolean dark = (activity.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        FrameLayout root = new FrameLayout(activity);
        root.setBackgroundColor(dark ? Color.rgb(0x1c, 0x1c, 0x1e) : Color.rgb(0xee, 0xf0, 0xf7));
        root.setClickable(true);
        root.setFocusable(true);
        LinearLayout box = new LinearLayout(activity);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        ImageView icon = new ImageView(activity);
        icon.setImageDrawable(ContextCompat.getDrawable(activity, R.mipmap.ic_launcher_round));
        icon.setContentDescription(null);
        box.addView(icon, new LinearLayout.LayoutParams(dp(72), dp(72)));
        TextView title = new TextView(activity);
        title.setText(R.string.lock_locked);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        title.setTextColor(dark ? Color.WHITE : Color.rgb(0x1c, 0x1c, 0x1e));
        title.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams tp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tp.topMargin = dp(16);
        box.addView(title, tp);
        Button unlock = new Button(activity);
        unlock.setText(R.string.lock_unlock);
        unlock.setAllCaps(false);
        unlock.setOnClickListener(v -> prompt());
        LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        bp.topMargin = dp(24);
        box.addView(unlock, bp);
        root.addView(box, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        return root;
    }

    // ---- asking for the fingerprint / face / screen lock --------------------------------

    private void prompt() {
        if (!locked || authenticating) return;
        if (!canLock(activity)) {
            // The phone's screen lock was removed since: nothing to ask for. Turn the lock off
            // rather than shut the person out of their chats.
            prefs(activity).edit().putBoolean("lock", false).apply();
            applyWindow();
            unlock();
            return;
        }
        authenticate(ok -> {
            if (ok) unlock();
        });
    }

    private void authenticate(Consumer<Boolean> done) {
        authenticating = true;
        BiometricPrompt p = new BiometricPrompt(activity, ContextCompat.getMainExecutor(activity), new BiometricPrompt.AuthenticationCallback() {
            @Override
            public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                authenticating = false;
                done.accept(true);
            }

            @Override
            public void onAuthenticationError(int code, CharSequence message) {
                authenticating = false;
                done.accept(false);
            }
        });
        p.authenticate(new BiometricPrompt.PromptInfo.Builder()
            .setTitle(activity.getString(R.string.lock_title))
            .setAllowedAuthenticators(AUTHENTICATORS)
            .build());
    }

    // ---- changing the settings (from the page) ------------------------------------------

    /** Apply `set` (any of the settings); done(null) or done(error). Turning the lock on asks once first. */
    void change(JSONObject set, Consumer<String> done) {
        if (set == null) {
            done.accept("bad request");
            return;
        }
        SharedPreferences p = prefs(activity);
        Runnable save = () -> {
            SharedPreferences.Editor e = p.edit();
            for (String k : new String[] {"lock", "hideRecents", "noScreenshots", "updates"}) {
                if (set.has(k)) e.putBoolean(k, set.optBoolean(k));
            }
            if (set.has("lockAfter")) e.putInt("lockAfter", Math.max(0, Math.min(86400, set.optInt("lockAfter", 60))));
            e.apply();
            applyWindow();
            done.accept(null);
        };
        if (set.optBoolean("lock") && !p.getBoolean("lock", false)) {
            if (!canLock(activity)) {
                done.accept("no-screen-lock");
                return;
            }
            authenticate(ok -> {
                if (ok) save.run();
                else done.accept("cancelled");
            });
            return;
        }
        save.run();
    }
}
