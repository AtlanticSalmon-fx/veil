package chat.veil.app;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;

/**
 * Receives FCM pushes (see VeilPush): decrypt, then show a notification unless the app is open.
 *
 * The push says only which room. If the Veil page is still loaded (the app is in the
 * background), it is asked for the room's name, and for sender and text if the person
 * turned previews on (the page's notification settings), as the web version does. If
 * not, the notification says "new message".
 */
public class VeilMessagingService extends FirebaseMessagingService {

    @Override
    public void onMessageReceived(RemoteMessage message) {
        String data = message.getData().get("v");
        if (data == null) return;
        String room = VeilPush.decryptRoom(this, data);
        // Not for this device's keys (an old server, or someone else's): show nothing.
        if (room == null) return;
        if (MainActivity.visible) return;
        String title = null, body = null;
        if (!room.isEmpty()) {
            // This runs on a background thread: waiting a moment for the page is fine.
            CountDownLatch done = new CountDownLatch(1);
            AtomicReference<JSONObject> answer = new AtomicReference<>();
            try {
                VeilPush.ask("describe", new JSONObject().put("room", room), 2500, r -> {
                    answer.set(r);
                    done.countDown();
                });
                done.await(3, TimeUnit.SECONDS);
            } catch (Exception ignored) {
                // generic text
            }
            JSONObject r = answer.get();
            if (r != null) {
                title = r.optString("title", null);
                body = r.optString("body", null);
            }
        }
        VeilPush.show(this, room, title, body);
    }

    @Override
    public void onNewToken(String token) {
        // The page sends the current token to its server each time it starts
        // (web/notify.ts), so nothing to do here; until then the server keeps
        // the old one, and FCM tells it the old one is gone.
    }
}
