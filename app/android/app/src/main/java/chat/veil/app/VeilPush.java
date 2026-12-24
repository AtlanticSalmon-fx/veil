package chat.veil.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.RemoteInput;
import androidx.core.content.ContextCompat;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.interfaces.ECPrivateKey;
import java.security.interfaces.ECPublicKey;
import java.security.SecureRandom;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Push notifications for the app, through Firebase Cloud Messaging (FCM).
 *
 * The Veil page (served by the team's server) talks to this class over a
 * message channel, window.VeilNative, that Android gives only to that one
 * origin (addWebMessageListener). The page asks it to "subscribe": this
 * asks for the notification permission, gets the FCM token and a key pair
 * made here, and hands back { endpoint: "fcm:<token>", keys } in the same
 * shape as a browser's push subscription. The page gives that to its server.
 *
 * The server encrypts each push to these keys (RFC 8291) and sends it through
 * the push relay (relay/, docs/push-relay.md) to FCM. VeilMessagingService
 * decrypts it here, so Google and the relay see only ciphertext. It says only
 * which room; the notification says "new message" and opens that room.
 *
 * Without google-services.json at build time there is no Firebase: the page is
 * told push is unavailable, and everything else works as before.
 *
 * The same channel carries the app's other jobs for the page: things shared
 * into the app (VeilShare), the app's own settings (VeilLock, VeilUpdate), and
 * requests the other way, from the app to the page ("ask"): a notification's
 * title, a reply typed into a notification, "mark as read". Those need the
 * group keys, which only the page has (they never leave it), so they work
 * while the page is loaded, also with the app in the background; otherwise
 * the app says so and the page finishes the job when it is next opened.
 */
public final class VeilPush {

    private static final String TAG = "VeilPush";
    private static final String PREFS = "veil_push";
    private static final String CHANNEL = "messages";
    static final String EXTRA_ROOM = "veil_room";
    static final String EXTRA_DRAFT = "veil_draft";
    private static final Pattern ROOM_RE = Pattern.compile("^[A-Za-z0-9_-]{1,64}$");

    /** The open app's channel, if the app is running (for the notification receiver and service). */
    static volatile VeilPush current;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private final Map<String, Callback> asked = new HashMap<>();
    private int seq;

    /** The page's answer to ask(), or null: no page, it failed, or it took too long. */
    interface Callback {
        void done(JSONObject result);
    }

    private final MainActivity activity;
    private final ActivityResultLauncher<String> permission;
    private Runnable afterPermission;
    private String origin;
    private JavaScriptReplyProxy page;
    private String pendingRoom;

    VeilPush(MainActivity activity) {
        this.activity = activity;
        // Must be registered before the activity starts.
        this.permission = activity.registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
            Runnable r = afterPermission;
            afterPermission = null;
            if (r != null) r.run();
        });
        current = this;
    }

    void detach() {
        if (current == this) current = null;
        page = null;
    }

    // ---- the page's channel ------------------------------------------------------------

    /** Offer window.VeilNative to the saved server's origin (again after it changes; UI thread). */
    void attach() {
        String server = activity.getSharedPreferences(VeilShellPlugin.PREFS, Context.MODE_PRIVATE).getString(VeilShellPlugin.KEY, null);
        if (server != null && server.equals(origin)) return;
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return;
        WebView web = activity.getBridge().getWebView();
        if (origin != null) {
            WebViewCompat.removeWebMessageListener(web, "VeilNative");
            // Another server: the old one's pushes must not be readable any more.
            // (Off the UI thread: Firebase may do disk work.)
            Context app = activity.getApplicationContext();
            // Nor what was waiting for the old server's page: files shared into the app,
            // a room to open, a reply that was not sent.
            new Thread(() -> {
                forget(app);
                VeilShare.clear(app);
            }).start();
            page = null;
            pendingRoom = null;
            pendingDraft = null;
        }
        origin = server;
        if (server == null) return;
        WebViewCompat.addWebMessageListener(web, "VeilNative", Collections.singleton(server), this::onMessage);
    }

    private void onMessage(WebView view, WebMessageCompat message, Uri source, boolean mainFrame, JavaScriptReplyProxy reply) {
        if (!mainFrame || origin == null || !origin.equals(VeilShellPlugin.origin(source))) return;
        String id = "";
        try {
            JSONObject m = new JSONObject(message.getData());
            id = m.optString("id");
            switch (m.optString("op")) {
                case "hello":
                    page = reply;
                    JSONObject s = status();
                    if (pendingRoom != null) s.put("room", pendingRoom);
                    pendingRoom = null;
                    if (pendingDraft != null) s.put("draft", new JSONObject().put("room", pendingDraft[0]).put("text", pendingDraft[1]));
                    pendingDraft = null;
                    JSONArray read = takeReads(activity);
                    if (read.length() > 0) s.put("read", read);
                    s.put("share", VeilShare.pending());
                    s.put("app", VeilLock.settings(activity).put("version", BuildConfig.VERSION_NAME));
                    answer(reply, id, s);
                    break;
                case "done": {
                    // The page's answer to ask().
                    Callback cb = asked.remove(m.optString("ref"));
                    if (cb != null) {
                        JSONObject result = m.optJSONObject("result");
                        cb.done(!m.optBoolean("ok") ? null : result != null ? result : new JSONObject());
                    }
                    break;
                }
                case "shareGet":
                    answer(reply, id, VeilShare.describe());
                    break;
                case "shareRead":
                    answer(reply, id, VeilShare.read(activity, m.optInt("i"), m.optLong("at")));
                    break;
                case "shareDone":
                    VeilShare.clear(activity);
                    answer(reply, id, new JSONObject());
                    break;
                case "settings":
                    answer(reply, id, VeilLock.settings(activity).put("version", BuildConfig.VERSION_NAME));
                    break;
                case "setSettings": {
                    final String rid = id;
                    activity.lock.change(m.optJSONObject("set"), error -> {
                        if (error != null) fail(reply, rid, error);
                        else {
                            try {
                                answer(reply, rid, VeilLock.settings(activity).put("version", BuildConfig.VERSION_NAME));
                            } catch (Exception e) {
                                fail(reply, rid, String.valueOf(e.getMessage()));
                            }
                        }
                    });
                    break;
                }
                case "passkey": {
                    final String rid = id;
                    VeilPasskey.run(activity, origin, m.optString("kind"), m.optString("options"), (json, error) -> {
                        if (error != null) fail(reply, rid, error);
                        else {
                            try {
                                answer(reply, rid, new JSONObject().put("json", json));
                            } catch (Exception e) {
                                fail(reply, rid, String.valueOf(e.getMessage()));
                            }
                        }
                    });
                    break;
                }
                case "checkUpdate": {
                    final String rid = id;
                    VeilUpdate.check(activity, true, (result, error) -> {
                        if (error != null) fail(reply, rid, error);
                        else answer(reply, rid, result);
                    });
                    break;
                }
                case "subscribe":
                    subscribe(reply, id);
                    break;
                case "unsubscribe":
                    forget(activity);
                    answer(reply, id, new JSONObject());
                    break;
                default:
                    fail(reply, id, "unknown op");
            }
        } catch (Exception e) {
            fail(reply, id, String.valueOf(e.getMessage()));
        }
    }

    private static void answer(JavaScriptReplyProxy reply, String id, JSONObject result) {
        try {
            reply.postMessage(new JSONObject().put("id", id).put("ok", true).put("result", result).toString());
        } catch (Exception e) {
            Log.w(TAG, "reply", e);
        }
    }

    private static void fail(JavaScriptReplyProxy reply, String id, String error) {
        try {
            reply.postMessage(new JSONObject().put("id", id).put("ok", false).put("error", error).toString());
        } catch (Exception e) {
            Log.w(TAG, "reply", e);
        }
    }

    private JSONObject status() throws Exception {
        return new JSONObject()
            .put("available", available(activity))
            .put("permission", allowed() ? "granted" : "default")
            .put("subscribed", prefs(activity).contains("priv"));
    }

    private boolean allowed() {
        if (Build.VERSION.SDK_INT >= 33
            && ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        return NotificationManagerCompat.from(activity).areNotificationsEnabled();
    }

    private void subscribe(JavaScriptReplyProxy reply, String id) {
        if (!available(activity)) {
            fail(reply, id, "unavailable");
            return;
        }
        Runnable go = () -> {
            if (!allowed()) {
                fail(reply, id, "denied");
                return;
            }
            FirebaseMessaging.getInstance().getToken().addOnCompleteListener(t -> {
                if (!t.isSuccessful() || t.getResult() == null) {
                    // Usually: no Google Play services on this phone, or Google is unreachable.
                    Log.w(TAG, "token", t.getException());
                    fail(reply, id, "no-token");
                    return;
                }
                try {
                    String[] keys = keys(activity);
                    JSONObject k = new JSONObject().put("p256dh", keys[0]).put("auth", keys[1]);
                    answer(reply, id, new JSONObject().put("endpoint", "fcm:" + t.getResult()).put("keys", k));
                } catch (Exception e) {
                    fail(reply, id, String.valueOf(e.getMessage()));
                }
            });
        };
        if (Build.VERSION.SDK_INT >= 33
            && ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            afterPermission = go;
            permission.launch(Manifest.permission.POST_NOTIFICATIONS);
        } else {
            go.run();
        }
    }

    /** Tell the page something; false if there is no page to tell. UI thread. */
    boolean tell(JSONObject event) {
        if (page == null) return false;
        try {
            page.postMessage(event.toString());
            return true;
        } catch (Exception e) {
            Log.w(TAG, "tell", e);
            return false;
        }
    }

    /**
     * Ask the page to do something with its keys (any thread). The callback runs on the UI
     * thread, once: with the page's answer, or null if there is no page or it took too long.
     */
    static void ask(String event, JSONObject data, long timeoutMs, Callback cb) {
        MAIN.post(() -> {
            VeilPush p = current;
            if (p == null || p.page == null) {
                cb.done(null);
                return;
            }
            String ref = "n" + (++p.seq);
            try {
                data.put("event", event).put("ref", ref);
            } catch (Exception e) {
                cb.done(null);
                return;
            }
            p.asked.put(ref, cb);
            if (!p.tell(data)) {
                p.asked.remove(ref);
                cb.done(null);
                return;
            }
            MAIN.postDelayed(() -> {
                Callback late = p.asked.remove(ref);
                if (late != null) late.done(null);
            }, timeoutMs);
        });
    }

    /** Something was shared into the app: the page shows where to send it (now, or at hello). */
    void shareReady() {
        try {
            tell(new JSONObject().put("event", "share"));
        } catch (Exception e) {
            Log.w(TAG, "share", e);
        }
    }

    private String[] pendingDraft;

    /** A reply that could not be sent from the notification: open the room with it in the box. */
    void openDraft(String room, String text) {
        if (room == null || !ROOM_RE.matcher(room).matches() || text == null) return;
        try {
            if (tell(new JSONObject().put("event", "draft").put("room", room).put("text", text))) return;
        } catch (Exception e) {
            Log.w(TAG, "draft", e);
        }
        pendingDraft = new String[] {room, text};
    }

    /** A notification was tapped: open its room in the page (now, or once the page says hello). */
    void openRoom(String room) {
        if (room == null || !ROOM_RE.matcher(room).matches()) return;
        if (page != null) {
            try {
                page.postMessage(new JSONObject().put("event", "open").put("room", room).toString());
                return;
            } catch (Exception e) {
                Log.w(TAG, "open", e);
            }
        }
        pendingRoom = room;
    }

    // ---- keys -----------------------------------------------------------------------------

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static boolean validRoom(String room) {
        return room != null && ROOM_RE.matcher(room).matches();
    }

    static boolean available(Context c) {
        return !FirebaseApp.getApps(c).isEmpty();
    }

    private static String b64(byte[] b) {
        return Base64.encodeToString(b, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    private static byte[] unb64(String s) {
        return Base64.decode(s, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    /** { p256dh, auth } for this device, made on first use. Kept in app-private storage, never backed up. */
    @SuppressLint("ApplySharedPref")
    private static synchronized String[] keys(Context c) throws Exception {
        SharedPreferences p = prefs(c);
        if (!p.contains("priv")) {
            KeyPair kp = WebPushCrypto.generate();
            byte[] auth = new byte[16];
            new SecureRandom().nextBytes(auth);
            p.edit()
                .putString("priv", b64(kp.getPrivate().getEncoded()))
                .putString("pub", b64(kp.getPublic().getEncoded()))
                .putString("auth", b64(auth))
                .commit();
        }
        ECPublicKey pub = (ECPublicKey) KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(unb64(p.getString("pub", ""))));
        return new String[] {b64(WebPushCrypto.rawPublic(pub)), p.getString("auth", "")};
    }

    /** Drop the keys (old pushes can no longer be read) and the FCM token. */
    static void forget(Context c) {
        prefs(c).edit().clear().apply();
        if (available(c)) FirebaseMessaging.getInstance().deleteToken();
    }

    /** The room id inside a push, or null if it was not made for this device. */
    static String decryptRoom(Context c, String data) {
        try {
            SharedPreferences p = prefs(c);
            if (!p.contains("priv")) return null;
            KeyFactory kf = KeyFactory.getInstance("EC");
            ECPrivateKey priv = (ECPrivateKey) kf.generatePrivate(new PKCS8EncodedKeySpec(unb64(p.getString("priv", ""))));
            ECPublicKey pub = (ECPublicKey) kf.generatePublic(new X509EncodedKeySpec(unb64(p.getString("pub", ""))));
            byte[] plain = WebPushCrypto.decrypt(unb64(data), priv, pub, unb64(p.getString("auth", "")));
            String room = new JSONObject(new String(plain, StandardCharsets.UTF_8)).optString("r", "");
            return ROOM_RE.matcher(room).matches() ? room : "";
        } catch (Exception e) {
            Log.w(TAG, "a push this device cannot read", e);
            return null;
        }
    }

    // ---- "mark as read" while the page was not there --------------------------------

    /** Remember a room marked read in a notification, for the page's next hello. */
    static void queueRead(Context c, String room) {
        SharedPreferences p = prefs(c);
        Set<String> rooms = new HashSet<>(p.getStringSet("read", Collections.emptySet()));
        rooms.add(room);
        p.edit().putStringSet("read", rooms).apply();
    }

    private static JSONArray takeReads(Context c) {
        SharedPreferences p = prefs(c);
        JSONArray out = new JSONArray();
        for (String r : p.getStringSet("read", Collections.emptySet())) out.put(r);
        if (out.length() > 0) p.edit().remove("read").apply();
        return out;
    }

    // ---- notifications ----------------------------------------------------------------

    private static void channel(Context c) {
        NotificationChannel ch = new NotificationChannel(CHANNEL, c.getString(R.string.push_channel), NotificationManager.IMPORTANCE_HIGH);
        c.getSystemService(NotificationManager.class).createNotificationChannel(ch);
    }

    static String tag(String room) {
        return room.isEmpty() ? "veil" : "room:" + room;
    }

    static void cancel(Context c, String room) {
        NotificationManagerCompat.from(c).cancel(tag(room), 1);
    }

    /** "New message", one per room; tapping it opens the room. Says nothing else, like the web version. */
    static void show(Context c, String room) {
        show(c, room, null, null);
    }

    /**
     * A room's notification. Title and text come from the page (it alone can read the
     * group: VeilMessagingService asks it) or are the generic "new message". With a room,
     * it can be answered or marked read from the notification (NotifyActionReceiver).
     */
    static void show(Context c, String room, String title, String body) {
        NotificationManagerCompat nm = NotificationManagerCompat.from(c);
        if (!nm.areNotificationsEnabled()) return;
        channel(c);
        Intent open = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (!room.isEmpty()) open.putExtra(EXTRA_ROOM, room);
        PendingIntent tap = PendingIntent.getActivity(c, room.hashCode(), open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        String text = body != null && !body.isEmpty() ? body : c.getString(R.string.push_new_message);
        NotificationCompat.Builder n = new NotificationCompat.Builder(c, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_veil)
            .setContentTitle(title != null && !title.isEmpty() ? title : c.getString(R.string.app_name))
            .setContentText(text)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            // The lock screen shows only "Veil": names and text stay hidden there.
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(new NotificationCompat.Builder(c, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_veil)
                .setContentTitle(c.getString(R.string.app_name))
                .setContentText(c.getString(R.string.push_new_message))
                .build())
            .setAutoCancel(true)
            .setContentIntent(tap);
        if (!room.isEmpty()) {
            RemoteInput input = new RemoteInput.Builder(NotifyActionReceiver.KEY_TEXT).setLabel(c.getString(R.string.push_reply)).build();
            n.addAction(new NotificationCompat.Action.Builder(R.drawable.ic_stat_veil, c.getString(R.string.push_reply),
                    NotifyActionReceiver.intent(c, NotifyActionReceiver.ACTION_REPLY, room, true))
                .addRemoteInput(input)
                .setAllowGeneratedReplies(false)
                .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
                .setShowsUserInterface(false)
                // Answering from the lock screen needs the phone unlocked first.
                .setAuthenticationRequired(true)
                .build());
            n.addAction(new NotificationCompat.Action.Builder(R.drawable.ic_stat_veil, c.getString(R.string.push_mark_read),
                    NotifyActionReceiver.intent(c, NotifyActionReceiver.ACTION_READ, room, false))
                .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
                .setShowsUserInterface(false)
                .setAuthenticationRequired(true)
                .build());
        }
        try {
            nm.notify(tag(room), 1, n.build());
        } catch (SecurityException e) {
            Log.w(TAG, "notify", e);
        }
    }

    /** The reply typed into a notification was not sent: say so; tapping opens the room with it in the box. */
    static void showUnsent(Context c, String room, String text) {
        NotificationManagerCompat nm = NotificationManagerCompat.from(c);
        if (!nm.areNotificationsEnabled()) return;
        channel(c);
        Intent open = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(EXTRA_ROOM, room)
            .putExtra(EXTRA_DRAFT, text);
        PendingIntent tap = PendingIntent.getActivity(c, ("draft:" + room).hashCode(), open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder n = new NotificationCompat.Builder(c, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_veil)
            .setContentTitle(c.getString(R.string.push_reply_failed))
            .setContentText(c.getString(R.string.push_reply_failed_body))
            .setCategory(NotificationCompat.CATEGORY_ERROR)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .setContentIntent(tap);
        try {
            nm.notify(tag(room), 1, n.build());
        } catch (SecurityException e) {
            Log.w(TAG, "notify", e);
        }
    }
}
