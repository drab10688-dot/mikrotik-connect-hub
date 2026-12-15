package net.omnisync.asistencia;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.Network;
import android.os.Build;
import android.os.IBinder;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Mientras la asistencia está activa: pide a Omnisync las peticiones del técnico,
 * las hace SOLO a la IP del router (por el WiFi) y devuelve la respuesta.
 * Corre en primer plano con una notificación visible para que el cliente sepa
 * que hay un técnico conectado y pueda terminarlo.
 */
public class AssistService extends Service {
    static final String EXTRA_TOKEN = "token";
    static final String EXTRA_GATEWAY = "gateway";
    static final String EXTRA_ISP = "isp";
    static final String ACTION_END = "net.omnisync.asistencia.END";
    private static final String CHANNEL = "asistencia";
    private static final int MAX_BODY = 8 * 1024 * 1024;

    /** Estado que lee la pantalla principal. */
    static volatile boolean running = false;
    static volatile String endReason = null;
    static volatile long startedAt = 0;
    static volatile String isp = "";

    private volatile String token;
    private volatile String gateway;
    private volatile boolean stop = false;
    private Thread loop;
    private ExecutorService pool;

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_END.equals(intent.getAction())) {
            finish("Terminaste la asistencia", true);
            return START_NOT_STICKY;
        }
        if (intent == null || running) return START_NOT_STICKY;
        token = intent.getStringExtra(EXTRA_TOKEN);
        gateway = intent.getStringExtra(EXTRA_GATEWAY);
        isp = intent.getStringExtra(EXTRA_ISP) != null ? intent.getStringExtra(EXTRA_ISP) : "";
        running = true;
        endReason = null;
        startedAt = System.currentTimeMillis();
        goForeground();
        pool = Executors.newFixedThreadPool(6);
        loop = new Thread(this::pollLoop, "asistencia");
        loop.start();
        return START_NOT_STICKY;
    }

    private void goForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm != null) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL, "Asistencia", NotificationManager.IMPORTANCE_LOW));
        }
        int piFlags = Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0;
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), piFlags);
        PendingIntent end = PendingIntent.getService(this, 1, new Intent(this, AssistService.class).setAction(ACTION_END), piFlags);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        Notification n = b.setSmallIcon(android.R.drawable.stat_sys_upload)
                .setContentTitle("Técnico conectado a tu router")
                .setContentText((isp.isEmpty() ? "Tu proveedor" : isp) + " puede entrar a tu router por 30 minutos")
                .setOngoing(true)
                .setContentIntent(open)
                .addAction(new Notification.Action.Builder(null, "Terminar", end).build())
                .build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(7, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        else startForeground(7, n);
    }

    private void pollLoop() {
        int fails = 0;
        while (!stop) {
            try {
                JSONObject d = Net.call("GET", "/poll", null, token, 40000);
                fails = 0;
                if ("ended".equals(d.optString("status"))) {
                    String why = d.optString("end_reason", "");
                    finish(why.isEmpty() ? "La asistencia terminó" : "La asistencia terminó: " + why, false);
                    return;
                }
                JSONArray reqs = d.optJSONArray("requests");
                if (reqs != null) {
                    for (int i = 0; i < reqs.length(); i++) {
                        final JSONObject r = reqs.getJSONObject(i);
                        pool.execute(() -> handle(r));
                    }
                }
            } catch (Net.ApiError e) {
                if (e.code == 404) { finish("La asistencia terminó", false); return; }
                fails++;
                sleep(2000);
            } catch (Exception e) {
                fails++;
                if (fails > 40) { finish("Se perdió la conexión con Omnisync", false); return; }
                sleep(3000);
            }
        }
    }

    /** Hace una petición al router y devuelve la respuesta a Omnisync. */
    private void handle(JSONObject r) {
        JSONObject reply = new JSONObject();
        try {
            reply.put("id", r.getString("id"));
            String path = r.optString("path", "/");
            // Solo rutas del propio router: nada de "//otro-host" ni direcciones completas
            if (!path.startsWith("/") || path.startsWith("//") || path.contains("@") || path.contains("\\")) {
                throw new Exception("Ruta no permitida");
            }
            URL url = new URL("http", gateway, 80, path);
            if (!gateway.equals(url.getHost())) throw new Exception("Destino no permitido");
            Network wifi = Net.wifiNetwork(this);
            HttpURLConnection c = (HttpURLConnection) (wifi != null ? wifi.openConnection(url) : url.openConnection());
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setConnectTimeout(8000);
            c.setReadTimeout(30000);
            String method = r.optString("method", "GET").toUpperCase();
            c.setRequestMethod("PATCH".equals(method) ? "POST" : method);
            JSONObject h = r.optJSONObject("headers");
            if (h != null) {
                Iterator<String> keys = h.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    c.setRequestProperty(k, h.optString(k));
                }
            }
            byte[] body = Base64.decode(r.optString("body_b64", ""), Base64.DEFAULT);
            if (body.length > 0 && !"GET".equals(method) && !"HEAD".equals(method)) {
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(body.length);
                OutputStream os = c.getOutputStream();
                os.write(body);
                os.close();
            }
            int status = c.getResponseCode();
            JSONObject rh = new JSONObject();
            for (Map.Entry<String, List<String>> e : c.getHeaderFields().entrySet()) {
                if (e.getKey() == null || e.getValue() == null) continue;
                String k = e.getKey().toLowerCase();
                if ("set-cookie".equals(k)) rh.put(k, new JSONArray(e.getValue()));
                else rh.put(k, android.text.TextUtils.join(", ", e.getValue()));
            }
            byte[] data;
            try {
                data = Net.readAll(status >= 400 ? c.getErrorStream() : c.getInputStream());
            } catch (Exception e) {
                data = new byte[0];
            }
            c.disconnect();
            if (data.length > MAX_BODY) throw new Exception("La respuesta del router es muy grande");
            reply.put("status", status);
            reply.put("headers", rh);
            reply.put("body_b64", Base64.encodeToString(data, Base64.NO_WRAP));
        } catch (Exception e) {
            try {
                reply.put("status", 502);
                reply.put("error", "El celular no pudo abrir el router " + gateway + ": " + e.getMessage());
            } catch (Exception ignored) {
            }
        }
        try {
            JSONObject wrap = new JSONObject();
            wrap.put("replies", new JSONArray().put(reply));
            Net.call("POST", "/reply", wrap, token, 30000);
        } catch (Exception ignored) {
        }
    }

    private void finish(String reason, boolean tellServer) {
        if (stop) return;
        stop = true;
        endReason = reason;
        running = false;
        if (tellServer && token != null) {
            final String t = token;
            new Thread(() -> {
                try { Net.call("POST", "/end", new JSONObject(), t, 10000); } catch (Exception ignored) { }
            }).start();
        }
        if (pool != null) pool.shutdownNow();
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
        else stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        if (!stop) finish("La asistencia terminó", true);
        super.onDestroy();
    }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignored) { }
    }
}
