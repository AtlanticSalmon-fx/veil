package chat.veil.app;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import androidx.core.app.RemoteInput;
import org.json.JSONObject;

/**
 * The buttons on a message notification (VeilPush.show): "Reply" and "Mark as read".
 *
 * Both need the group's keys, and those live only in the Veil page (the WebView):
 * they are never copied into the app. So the receiver hands the job to the page
 * through its channel (VeilPush.ask). That works whenever the page is loaded,
 * also with the app in the background. When Android has closed the app since,
 * there is no page: a reply then comes back as a notification "not sent", which
 * opens the room with the text in the box; "read" is remembered and done when
 * the app is next opened.
 */
public class NotifyActionReceiver extends BroadcastReceiver {

    static final String ACTION_REPLY = "chat.veil.app.REPLY";
    static final String ACTION_READ = "chat.veil.app.READ";
    static final String KEY_TEXT = "veil_reply";
    /** A receiver has about ten seconds; leave room for showing "not sent". */
    private static final long TIMEOUT_MS = 8000;

    static PendingIntent intent(Context c, String action, String room, boolean mutable) {
        Intent i = new Intent(c, NotifyActionReceiver.class).setAction(action).putExtra(VeilPush.EXTRA_ROOM, room);
        // The reply's text is added by the system, so that one must be mutable (the intent is explicit).
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (mutable ? PendingIntent.FLAG_MUTABLE : PendingIntent.FLAG_IMMUTABLE);
        return PendingIntent.getBroadcast(c, (action + room).hashCode(), i, flags);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        Context c = context.getApplicationContext();
        String room = intent.getStringExtra(VeilPush.EXTRA_ROOM);
        if (!VeilPush.validRoom(room)) return;
        if (ACTION_REPLY.equals(intent.getAction())) {
            Bundle input = RemoteInput.getResultsFromIntent(intent);
            CharSequence typed = input == null ? null : input.getCharSequence(KEY_TEXT);
            String text = typed == null ? "" : typed.toString().trim();
            if (text.isEmpty()) {
                VeilPush.cancel(c, room);
                return;
            }
            PendingResult pending = goAsync();
            JSONObject data = new JSONObject();
            try {
                data.put("room", room).put("text", text);
            } catch (Exception e) {
                pending.finish();
                return;
            }
            VeilPush.ask("reply", data, TIMEOUT_MS, result -> {
                // Sent (and the room is read now): the notification has done its job.
                if (result != null) VeilPush.cancel(c, room);
                else VeilPush.showUnsent(c, room, text);
                pending.finish();
            });
        } else if (ACTION_READ.equals(intent.getAction())) {
            VeilPush.cancel(c, room);
            PendingResult pending = goAsync();
            JSONObject data = new JSONObject();
            try {
                data.put("room", room);
            } catch (Exception e) {
                pending.finish();
                return;
            }
            VeilPush.ask("read", data, TIMEOUT_MS, result -> {
                if (result == null) VeilPush.queueRead(c, room);
                pending.finish();
            });
        }
    }
}
