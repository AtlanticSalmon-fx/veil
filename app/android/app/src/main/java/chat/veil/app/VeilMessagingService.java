package chat.veil.app;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

/** Receives FCM pushes (see VeilPush): decrypt, then show "new message" unless the app is open. */
public class VeilMessagingService extends FirebaseMessagingService {

    @Override
    public void onMessageReceived(RemoteMessage message) {
        String data = message.getData().get("v");
        if (data == null) return;
        String room = VeilPush.decryptRoom(this, data);
        // Not for this device's keys (an old server, or someone else's): show nothing.
        if (room == null) return;
        if (MainActivity.visible) return;
        VeilPush.show(this, room);
    }

    @Override
    public void onNewToken(String token) {
        // The page sends the current token to its server each time it starts
        // (web/notify.ts), so nothing to do here; until then the server keeps
        // the old one, and FCM tells it the old one is gone.
    }
}
