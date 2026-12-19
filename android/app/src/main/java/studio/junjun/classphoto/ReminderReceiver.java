package studio.junjun.classphoto;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Daily alarm fired: show the notification, then arm tomorrow's. */
public class ReminderReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (!ReminderHelper.isEnabled(context)) return;
        ReminderHelper.showNotification(context, false);
        ReminderHelper.reschedule(context);
    }
}
