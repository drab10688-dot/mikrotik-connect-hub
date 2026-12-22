package net.omnisync.asistencia;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Cada 3 horas, con la app cerrada y si hay internet, baja los datos del técnico
 * (sectores, claves, planes) y los deja guardados. Avisa solo si cambió un sector.
 */
public class TechSync extends JobService {
    private static final int JOB = 31;
    private static final long EVERY = 3 * 60 * 60 * 1000L;

    static void schedule(Context c) {
        JobScheduler js = (JobScheduler) c.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (js == null) return;
        for (JobInfo j : js.getAllPendingJobs()) if (j.getId() == JOB && j.getIntervalMillis() == EVERY) return;
        try {
            js.schedule(new JobInfo.Builder(JOB, new ComponentName(c, TechSync.class))
                    .setPeriodic(EVERY).setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true).build());
        } catch (Exception ignored) { }
    }

    static void cancel(Context c) {
        JobScheduler js = (JobScheduler) c.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (js != null) js.cancel(JOB);
    }

    private static Map<String, String[]> sectors(JSONObject me) {
        Map<String, String[]> out = new HashMap<>();
        JSONArray a = me.optJSONArray("sectors");
        for (int i = 0; a != null && i < a.length(); i++) {
            JSONObject s = a.optJSONObject(i);
            if (s != null) out.put(s.optString("ssid"), new String[]{s.optString("name"), s.toString()});
        }
        return out;
    }

    /** Guarda los datos y devuelve los sectores nuevos o cambiados (vacío la primera vez). */
    static synchronized List<String> save(Context c, JSONObject me) {
        List<String> changed = new ArrayList<>();
        String old = Safe.get(c, "me");
        if (old != null) {
            try {
                Map<String, String[]> before = sectors(new JSONObject(old));
                for (Map.Entry<String, String[]> e : sectors(me).entrySet()) {
                    String[] b = before.get(e.getKey());
                    if (b == null || !b[1].equals(e.getValue()[1])) changed.add(e.getValue()[0]);
                }
            } catch (Exception ignored) { }
        }
        Safe.put(c, "me", me.toString());
        return changed;
    }

    static String text(List<String> names) {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < names.size() && i < 5; i++) b.append(i > 0 ? ", " : "").append(names.get(i));
        if (names.size() > 5) b.append(" y ").append(names.size() - 5).append(" más");
        return b.append(names.size() == 1 ? ". Ya puedes usarlo sin internet." : ". Ya puedes usarlos sin internet.").toString();
    }

    private static void notify(Context c, String title, String body) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(new NotificationChannel("sync", "Sectores actualizados", NotificationManager.IMPORTANCE_DEFAULT));
        PendingIntent open = PendingIntent.getActivity(c, 0, new Intent(c, TechActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, "sync") : new Notification.Builder(c);
        nm.notify(JOB, b.setSmallIcon(android.R.drawable.stat_notify_sync).setContentTitle(title).setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body)).setContentIntent(open).setAutoCancel(true).build());
    }

    private volatile boolean stopped;

    @Override
    public boolean onStartJob(final JobParameters p) {
        final String token = Safe.get(this, "token");
        if (token == null) { cancel(this); return false; }
        stopped = false;
        new Thread(() -> {
            boolean retry = false;
            try {
                JSONObject me = Net.tech("GET", "/me", null, token, 20000);
                TechErrors.send(this);
                // Si mientras tanto cerró sesión (o entró otro), no se guarda nada
                if (token.equals(Safe.get(this, "token"))) {
                    List<String> ch = save(this, me);
                    if (!ch.isEmpty()) notify(this, "Sectores actualizados", text(ch));
                }
            } catch (Net.ApiError e) {
                if (e.code == 401 && token.equals(Safe.get(this, "token"))) {
                    Safe.clear(this);
                    cancel(this);
                    notify(this, "Inicia sesión de nuevo", "Tu sesión terminó: abre la app con internet y entra antes de salir a instalar.");
                    return;
                }
            } catch (Exception e) {
                retry = true;
            }
            if (!stopped) jobFinished(p, retry);
        }).start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters p) { stopped = true; return true; }
}
