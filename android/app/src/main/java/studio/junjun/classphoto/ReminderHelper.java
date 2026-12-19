package studio.junjun.classphoto;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;

import org.json.JSONObject;

import java.util.Calendar;

/**
 * Native daily check-in reminder: AlarmManager one-shot re-armed daily,
 * settings persisted in SharedPreferences so boot / app-closed still works.
 * JS syncs enabled/time/weekly notification bodies through the bridge;
 * native prefs are the source of truth after reboot.
 */
public final class ReminderHelper {
    static final String PREFS = "daily_reminder";
    static final String KEY_ENABLED = "enabled";
    static final String KEY_TIME = "time";
    static final String KEY_BODIES = "bodies_json";
    static final String KEY_NEXT = "next_trigger_ms";
    static final String CHANNEL_ID = "daily_checkin";
    static final int NOTIFICATION_ID = 1001;
    static final int ALARM_REQUEST = 2001;
    static final String DEFAULT_TIME = "20:00";
    static final String DEFAULT_BODY = "匯入今天拍的課堂照片，順便複習重點吧！";

    private ReminderHelper() { }

    static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static boolean isEnabled(Context ctx) {
        return prefs(ctx).getBoolean(KEY_ENABLED, false);
    }

    static String time(Context ctx) {
        String t = prefs(ctx).getString(KEY_TIME, DEFAULT_TIME);
        return parseTime(t) != null ? t : DEFAULT_TIME;
    }

    /** @return {hour, minute} or null when invalid. */
    static int[] parseTime(String value) {
        if (value == null) return null;
        String[] parts = value.trim().split(":");
        if (parts.length != 2) return null;
        try {
            int h = Integer.parseInt(parts[0]);
            int m = Integer.parseInt(parts[1]);
            if (h < 0 || h > 23 || m < 0 || m > 59) return null;
            return new int[]{h, m};
        } catch (NumberFormatException e) {
            return null;
        }
    }

    /** Next trigger: today if still ahead, otherwise tomorrow. */
    static long nextTriggerMs(String time, long nowMs) {
        int[] hm = parseTime(time);
        if (hm == null) hm = new int[]{20, 0};
        Calendar cal = Calendar.getInstance();
        cal.setTimeInMillis(nowMs);
        cal.set(Calendar.HOUR_OF_DAY, hm[0]);
        cal.set(Calendar.MINUTE, hm[1]);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        if (cal.getTimeInMillis() <= nowMs) cal.add(Calendar.DAY_OF_YEAR, 1);
        return cal.getTimeInMillis();
    }

    static boolean hasNotificationPermission(Context ctx) {
        if (Build.VERSION.SDK_INT < 33) return true;
        return ctx.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }

    static boolean canScheduleExact(Context ctx) {
        if (Build.VERSION.SDK_INT < 31) return true;
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        return am != null && am.canScheduleExactAlarms();
    }

    /** Persist settings and (re)schedule or cancel. Returns next trigger ms (0 if off). */
    static long applySettings(Context ctx, boolean enabled, String time, String bodiesJson) {
        SharedPreferences.Editor ed = prefs(ctx).edit()
                .putBoolean(KEY_ENABLED, enabled)
                .putString(KEY_TIME, parseTime(time) != null ? time : DEFAULT_TIME);
        if (bodiesJson != null && !bodiesJson.isEmpty()) ed.putString(KEY_BODIES, bodiesJson);
        ed.apply();
        return reschedule(ctx);
    }

    /** (Re)arm tomorrow/today alarm from prefs. Returns next trigger ms (0 if off). */
    static long reschedule(Context ctx) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        PendingIntent pi = alarmPendingIntent(ctx);
        if (am == null) return 0;
        if (!isEnabled(ctx)) {
            am.cancel(pi);
            prefs(ctx).edit().putLong(KEY_NEXT, 0).apply();
            return 0;
        }
        long trigger = nextTriggerMs(time(ctx), System.currentTimeMillis());
        try {
            if (canScheduleExact(ctx)) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, trigger, pi);
            } else {
                // No exact-alarm grant: inexact idle alarm may drift a few
                // minutes; UI explains this instead of crashing.
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, trigger, pi);
            }
        } catch (SecurityException e) {
            try {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, trigger, pi);
            } catch (Exception ignored) {
                return 0;
            }
        }
        prefs(ctx).edit().putLong(KEY_NEXT, trigger).apply();
        return trigger;
    }

    private static PendingIntent alarmPendingIntent(Context ctx) {
        Intent intent = new Intent(ctx, ReminderReceiver.class)
                .setAction("studio.junjun.classphoto.DAILY_REMINDER");
        return PendingIntent.getBroadcast(ctx, ALARM_REQUEST, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static void ensureChannel(Context ctx) {
        NotificationManager nm =
                (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "每日簽到提醒", NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription("每天定時提醒簽到、匯入課堂照片與複習重點");
        nm.createNotificationChannel(channel);
    }

    /** Body for today's weekday from the JS-synced weekly map; generic fallback. */
    static String bodyForToday(Context ctx) {
        String json = prefs(ctx).getString(KEY_BODIES, "");
        if (json != null && !json.isEmpty()) {
            try {
                if (json.trim().startsWith("{")) {
                    // JS weekday: 1=Mon..7=Sun; Calendar: 1=Sun..7=Sat.
                    int calDow = Calendar.getInstance().get(Calendar.DAY_OF_WEEK);
                    int jsDow = calDow == Calendar.SUNDAY ? 7 : calDow - 1;
                    String body = new JSONObject(json).optString(String.valueOf(jsDow), "");
                    if (!body.isEmpty()) return body;
                } else {
                    return json; // plain text from older bridge calls
                }
            } catch (Exception ignored) { }
        }
        return DEFAULT_BODY;
    }

    static void showNotification(Context ctx, boolean test) {
        ensureChannel(ctx);
        Intent open = new Intent(ctx, MainActivity.class)
                .putExtra("open_view", "today")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_CLEAR_TOP
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent content = PendingIntent.getActivity(ctx, NOTIFICATION_ID, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        String body = test ? "測試通知：定時提醒已設定，之後每天這個時間會提醒你簽到。"
                : bodyForToday(ctx);
        Notification notification = new Notification.Builder(ctx, CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("課照整理：每日簽到")
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setContentIntent(content)
                .setAutoCancel(true)
                .build();
        NotificationManager nm =
                (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIFICATION_ID, notification);
    }

    static JSONObject statusJson(Context ctx) {
        JSONObject status = new JSONObject();
        try {
            boolean enabled = isEnabled(ctx);
            status.put("enabled", enabled);
            status.put("time", time(ctx));
            status.put("permissionGranted", hasNotificationPermission(ctx));
            status.put("exactAlarm", canScheduleExact(ctx));
            status.put("nextTriggerMs", enabled
                    ? prefs(ctx).getLong(KEY_NEXT, 0) : 0);
        } catch (Exception ignored) { }
        return status;
    }
}
