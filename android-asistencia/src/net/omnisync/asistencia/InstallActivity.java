package net.omnisync.asistencia;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.media.AudioManager;
import android.media.ToneGenerator;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputFilter;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Instalación guiada de la antena por el cliente:
 * código del kit → montaje → conectar al WiFi del router → escaneo y mejor
 * sector → apuntar con señal en vivo y pitido → verificación del PPPoE.
 */
public class InstallActivity extends Activity implements SensorEventListener, LocationListener {
    private static final int BLUE = Color.parseColor("#1f6f8b");
    private static final int GOOD = -65, OK = -72, MIN_FINISH = -78;
    private final Handler ui = new Handler(Looper.getMainLooper());

    private LinearLayout box;
    private String code;
    private JSONObject kit;
    private Antenna antenna;
    private Antenna.Seen chosen;
    private JSONObject chosenSector;

    // Ubicación y brújula
    private SensorManager sensors;
    private LocationManager locations;
    private Location here;
    private float heading = Float.NaN;
    private TextView arrow, arrowText;

    // Apuntado
    private volatile boolean aiming = false;
    private volatile Integer liveSignal = null, liveCcq = null;
    private volatile boolean liveConnected = false;
    private ToneGenerator tone;
    private TextView bigSignal, signalHint;
    private Button finishBtn;

    // ── Utilidades de pantalla ──
    private int dp(float v) { return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()); }

    private TextView text(String s, float sp, boolean bold, int color) {
        TextView t = new TextView(this);
        t.setText(s); t.setTextSize(sp); t.setTextColor(color); t.setGravity(Gravity.CENTER);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setPadding(0, dp(6), 0, dp(6));
        box.addView(t);
        return t;
    }

    private TextView para(String s) {
        TextView t = text(s, 16, false, Color.DKGRAY);
        t.setGravity(Gravity.START);
        return t;
    }

    private Button button(String s, boolean primary, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(s); b.setAllCaps(false); b.setTextSize(17);
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(12));
        if (primary) { bg.setColor(BLUE); b.setTextColor(Color.WHITE); }
        else { bg.setColor(Color.WHITE); bg.setStroke(dp(1), BLUE); b.setTextColor(BLUE); }
        b.setBackground(bg);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(54));
        lp.topMargin = dp(12);
        b.setLayoutParams(lp);
        b.setOnClickListener(l);
        box.addView(b);
        return b;
    }

    private void screen(String step, String title) {
        stopAiming();
        box.removeAllViews();
        text(step, 13, false, Color.GRAY);
        text(title, 22, true, Color.parseColor("#112233"));
    }

    private void error(TextView where, String msg) {
        where.setTextColor(Color.parseColor("#b3261e"));
        where.setText(msg);
    }

    private void bg(Runnable r) { new Thread(r).start(); }

    private void progress(String step) {
        if (code == null) return;
        final JSONObject b = new JSONObject();
        try {
            b.put("step", step);
            if (chosenSector != null) b.put("sector", chosenSector.optString("name"));
            if (liveSignal != null) b.put("signal", liveSignal);
            if (here != null) { b.put("lat", here.getLatitude()); b.put("lng", here.getLongitude()); }
        } catch (Exception ignored) { }
        bg(() -> { try { Net.kit("POST", "/" + code + "/progress", b); } catch (Exception ignored) { } });
    }

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().setStatusBarColor(Color.WHITE);
        if (Build.VERSION.SDK_INT >= 23) getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(24), dp(24), dp(24), dp(24));
        box.setBackgroundColor(Color.WHITE);
        ScrollView sv = new ScrollView(this);
        sv.setFillViewport(true);
        sv.setBackgroundColor(Color.WHITE);
        sv.addView(box);
        setContentView(sv);
        sensors = (SensorManager) getSystemService(SENSOR_SERVICE);
        locations = (LocationManager) getSystemService(LOCATION_SERVICE);

        Uri data = getIntent() != null ? getIntent().getData() : null;
        String fromLink = null;
        if (data != null) {
            List<String> seg = data.getPathSegments();
            fromLink = "kit".equals(data.getHost()) && !seg.isEmpty() ? seg.get(0) : (seg.size() >= 2 ? seg.get(1) : null);
        }
        if (fromLink != null) { code = fromLink.toUpperCase(Locale.ROOT).replaceAll("[^A-Z0-9]", ""); loadKit(); }
        else askCode(null);
    }

    @Override
    protected void onDestroy() {
        stopAiming();
        try { sensors.unregisterListener(this); } catch (Exception ignored) { }
        try { locations.removeUpdates(this); } catch (Exception ignored) { }
        if (antenna instanceof MikroAntenna) ((MikroAntenna) antenna).close();
        super.onDestroy();
    }

    // ── 1. Código del kit ──
    private void askCode(String err) {
        screen("Paso 1 de 5", "Instala tu antena");
        para("Escribe el código que viene en la etiqueta de tu antena o en la tarjeta de la caja.");
        final EditText in = new EditText(this);
        in.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS);
        in.setFilters(new InputFilter[]{new InputFilter.LengthFilter(12), new InputFilter.AllCaps()});
        in.setGravity(Gravity.CENTER); in.setTextSize(28); in.setLetterSpacing(0.2f);
        in.setTypeface(Typeface.MONOSPACE, Typeface.BOLD); in.setHint("ABCD2345");
        if (code != null) in.setText(code);
        box.addView(in);
        final TextView msg = text("", 15, false, Color.DKGRAY);
        if (err != null) error(msg, err);
        button("Continuar", true, v -> {
            code = in.getText().toString().toUpperCase(Locale.ROOT).replaceAll("[^A-Z0-9]", "");
            if (code.length() < 6) { error(msg, "El código tiene 8 letras y números."); return; }
            loadKit();
        });
    }

    private void loadKit() {
        screen("Paso 1 de 5", "Buscando tu kit…");
        bg(() -> {
            try {
                JSONObject d = Net.kit("GET", "/" + code, null);
                ui.post(() -> {
                    kit = d;
                    if (d.optBoolean("done")) { doneScreen(true); return; }
                    welcome();
                });
            } catch (Exception e) {
                final String m = e.getMessage();
                ui.post(() -> askCode(m != null ? m : "No se pudo conectar con el servidor. Revisa tus datos móviles."));
            }
        });
    }

    private String ispName() {
        JSONObject isp = kit.optJSONObject("isp");
        return isp != null ? isp.optString("name", "tu proveedor") : "tu proveedor";
    }

    private boolean ubnt() { return "ubiquiti".equals(kit.optString("brand")); }

    // ── 2. Bienvenida, seguridad y ubicación ──
    private void welcome() {
        screen("Paso 2 de 5", (kit.optString("client", "").isEmpty() ? "¡Hola!" : "¡Hola, " + kit.optString("client") + "!"));
        para(ispName() + " te va a guiar para instalar tu antena " + (ubnt() ? "Ubiquiti" : "MikroTik")
                + (kit.optString("model", "").isEmpty() ? "" : " " + kit.optString("model")) + ". Toma unos 15 minutos.");
        TextView warn = para("⚠️ Por tu seguridad: no subas a techos inclinados, mojados o sin apoyo, ni cerca de cables eléctricos. "
                + "Si el lugar es peligroso, pide una visita técnica.");
        warn.setTextColor(Color.parseColor("#8a5300"));
        para("La antena debe quedar lo más alta posible y \"ver\" la torre: sin árboles, edificios ni lomas en el medio. "
                + "La flecha te muestra hacia dónde está tu torre más cercana:");
        arrow = text("⬆", 80, true, BLUE);
        arrowText = text("Buscando tu ubicación…", 15, false, Color.DKGRAY);
        startCompass();
        button("Ya la monté, sigamos", true, v -> cables());
        progress("bienvenida");
    }

    private void startCompass() {
        if (Build.VERSION.SDK_INT >= 23 && checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{android.Manifest.permission.ACCESS_FINE_LOCATION, android.Manifest.permission.ACCESS_COARSE_LOCATION}, 5);
        } else {
            listenLocation();
        }
        Sensor rv = sensors.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR);
        if (rv != null) sensors.registerListener(this, rv, SensorManager.SENSOR_DELAY_UI);
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] p, int[] r) {
        if (req == 5 && r.length > 0 && r[0] == PackageManager.PERMISSION_GRANTED) listenLocation();
        else if (arrowText != null) arrowText.setText("Sin permiso de ubicación: apunta la antena hacia la torre de " + ispName() + " que conozcas.");
    }

    @SuppressWarnings("MissingPermission")
    private void listenLocation() {
        try {
            for (String prov : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
                if (!locations.isProviderEnabled(prov)) continue;
                Location l = locations.getLastKnownLocation(prov);
                if (l != null && (here == null || l.getAccuracy() < here.getAccuracy())) here = l;
                locations.requestLocationUpdates(prov, 2000, 1, this);
            }
        } catch (Exception ignored) { }
        updateArrow();
    }

    @Override public void onLocationChanged(Location l) { here = l; updateArrow(); }
    @Override public void onStatusChanged(String p, int s, Bundle b) { }
    @Override public void onProviderEnabled(String p) { }
    @Override public void onProviderDisabled(String p) { }
    @Override public void onAccuracyChanged(Sensor s, int a) { }

    @Override
    public void onSensorChanged(SensorEvent e) {
        float[] rot = new float[9], ori = new float[3];
        SensorManager.getRotationMatrixFromVector(rot, e.values);
        SensorManager.getOrientation(rot, ori);
        heading = (float) ((Math.toDegrees(ori[0]) + 360) % 360);
        updateArrow();
    }

    /** Torre más cercana con ubicación. */
    private JSONObject nearestTower() {
        JSONArray s = kit.optJSONArray("sectors");
        if (s == null || here == null) return null;
        JSONObject best = null;
        float bestD = Float.MAX_VALUE;
        for (int i = 0; i < s.length(); i++) {
            JSONObject o = s.optJSONObject(i);
            if (o == null || o.isNull("latitude") || o.isNull("longitude")) continue;
            float[] d = new float[1];
            Location.distanceBetween(here.getLatitude(), here.getLongitude(), o.optDouble("latitude"), o.optDouble("longitude"), d);
            if (d[0] < bestD) { bestD = d[0]; best = o; }
        }
        return best;
    }

    private void updateArrow() {
        if (arrow == null || arrowText == null || kit == null) return;
        JSONObject t = nearestTower();
        if (t == null) {
            if (here != null) arrowText.setText("Apunta la antena hacia la torre de " + ispName() + ".");
            return;
        }
        Location to = new Location("t");
        to.setLatitude(t.optDouble("latitude"));
        to.setLongitude(t.optDouble("longitude"));
        float bearing = (here.bearingTo(to) + 360) % 360;
        float km = here.distanceTo(to) / 1000f;
        String name = t.optString("tower", "").isEmpty() ? t.optString("name") : t.optString("tower");
        if (!Float.isNaN(heading)) arrow.setRotation(bearing - heading);
        arrowText.setText(String.format(Locale.ROOT, "Torre %s a %.1f km.%s", name, km,
                Float.isNaN(heading) ? "" : " Gira el celular hasta que la flecha apunte hacia arriba: esa es la dirección."));
    }

    // ── 3. Cables y WiFi del router ──
    private void cables() {
        try { sensors.unregisterListener(this); } catch (Exception ignored) { }
        screen("Paso 3 de 5", "Conecta los cables");
        if (ubnt()) {
            para("1. Cable de la antena → puerto POE del adaptador.");
            para("2. Puerto LAN del adaptador → puerto WAN / Internet del router (casi siempre es de otro color).");
        } else {
            para("1. Cable de la antena → lado del inyector que dice POE (o PWR+DATA).");
            para("2. El otro lado del inyector (DATA o LAN) → puerto WAN / Internet del router.");
        }
        para("3. Enchufa el adaptador y el router. Espera 1 minuto a que enciendan.");
        para("4. Conecta tu celular al WiFi del router (el nombre y la clave están en la etiqueta del router).");
        final TextView msg = text("", 15, false, Color.DKGRAY);
        button("Ya conecté todo", true, v -> connectAntenna(msg));
        progress("cables");
    }

    private void connectAntenna(final TextView msg) {
        msg.setTextColor(Color.DKGRAY);
        if (Net.gateway(this) == null) { error(msg, "Tu celular no está en un WiFi. Conéctate al WiFi del router."); return; }
        msg.setText("Buscando la antena…");
        final JSONObject a = kit.optJSONObject("antenna");
        bg(() -> {
            try {
                Network wifi = Net.wifiNetwork(this);
                Antenna ant = ubnt()
                        ? new AirOsAntenna(wifi, a.optString("ip"), a.optString("user"), a.optString("pass"))
                        : new MikroAntenna(wifi, a.optString("ip"), a.optInt("api_port", 8728), a.optString("user"), a.optString("pass"));
                ant.login();
                antenna = ant;
                ui.post(this::scanScreen);
            } catch (Exception e) {
                final String m = e.getMessage();
                ui.post(() -> error(msg, m));
            }
        });
    }

    // ── 4. Escaneo y mejor sector ──
    private void scanScreen() {
        screen("Paso 4 de 5", "Buscando tu torre");
        para("La antena está mirando qué torres de " + ispName() + " alcanza. Tarda unos segundos…");
        final TextView msg = text("", 15, false, Color.DKGRAY);
        progress("escaneo");
        bg(() -> {
            try {
                // ¿Ya está enlazada a uno de nuestros sectores con buena señal?
                Antenna.Link l = antenna.link();
                JSONObject already = l.connected ? sectorBySsid(l.ssid) : null;
                if (already != null && l.signal != null && l.signal >= OK) {
                    chosenSector = already;
                    ui.post(this::aimScreen);
                    return;
                }
                List<Antenna.Seen> seen = antenna.scan();
                final List<Antenna.Seen> ours = new ArrayList<>();
                for (Antenna.Seen s : seen) if (sectorBySsid(s.ssid) != null) ours.add(s);
                Collections.sort(ours, (x, y) -> y.signal - x.signal);
                ui.post(() -> showSectors(ours));
            } catch (Exception e) {
                final String m = e.getMessage();
                ui.post(() -> { error(msg, "No se pudo escanear: " + m); button("Intentar de nuevo", true, v -> scanScreen()); });
            }
        });
    }

    private JSONObject sectorBySsid(String ssid) {
        JSONArray s = kit.optJSONArray("sectors");
        if (s == null || ssid == null) return null;
        for (int i = 0; i < s.length(); i++) {
            JSONObject o = s.optJSONObject(i);
            if (o != null && ssid.equals(o.optString("ssid"))) return o;
        }
        return null;
    }

    private void showSectors(List<Antenna.Seen> ours) {
        screen("Paso 4 de 5", ours.isEmpty() ? "No veo tu torre" : "¡Encontré tu torre!");
        if (ours.isEmpty()) {
            para("La antena no ve ninguna torre de " + ispName() + ". Gírala despacio hacia la flecha del paso anterior, "
                    + "súbela un poco más si puedes, y busca de nuevo.");
            button("Buscar de nuevo", true, v -> scanScreen());
            helpButton("No encuentro la torre");
            progress("sin-torre");
            return;
        }
        chosen = ours.get(0);
        chosenSector = sectorBySsid(chosen.ssid);
        for (int i = 0; i < Math.min(ours.size(), 4); i++) {
            Antenna.Seen s = ours.get(i);
            JSONObject sec = sectorBySsid(s.ssid);
            TextView t = para((i == 0 ? "✅ " : "• ") + sec.optString("name") + "  " + s.signal + " dBm" + (i == 0 ? "  (la mejor)" : ""));
            if (i == 0) t.setTypeface(Typeface.DEFAULT_BOLD);
        }
        final TextView msg = text("", 15, false, Color.DKGRAY);
        button("Conectar a " + chosenSector.optString("name"), true, v -> applySector(msg));
        button("Buscar de nuevo", false, v -> scanScreen());
    }

    private void applySector(final TextView msg) {
        msg.setTextColor(Color.DKGRAY);
        msg.setText("Configurando la antena… puede reiniciarse (hasta 1 minuto).");
        final String ssid = chosenSector.optString("ssid"), key = chosenSector.optString("wifi_key", "");
        progress("configurando");
        bg(() -> {
            try {
                antenna.setSector(ssid, key);
                ui.post(this::aimScreen);
            } catch (Exception e) {
                final String m = e.getMessage();
                ui.post(() -> error(msg, "No se pudo configurar: " + m));
            }
        });
    }

    // ── 5. Apuntar ──
    private void aimScreen() {
        screen("Paso 5 de 5", "Apunta la antena");
        para("Gira la antena MUY despacio, de a poquito, hacia los lados y un poco arriba/abajo. "
                + "El pitido se acelera cuando la señal mejora. Déjala donde suene más rápido y aprieta los tornillos.");
        bigSignal = text("—", 64, true, Color.GRAY);
        signalHint = text("Conectando con la torre…", 16, false, Color.DKGRAY);
        finishBtn = button("Terminé de apuntar", true, v -> verify());
        finishBtn.setEnabled(false);
        finishBtn.setAlpha(0.4f);
        helpButton("No logro buena señal");
        startAiming();
        progress("apuntando");
    }

    private void startAiming() {
        aiming = true;
        try { tone = new ToneGenerator(AudioManager.STREAM_MUSIC, 90); } catch (Exception ignored) { }
        bg(() -> {
            int fails = 0;
            while (aiming) {
                try {
                    Antenna.Link l = antenna.link();
                    liveConnected = l.connected;
                    liveSignal = l.signal;
                    liveCcq = l.ccq;
                    fails = 0;
                } catch (Exception e) {
                    liveConnected = false; liveSignal = null;
                    if (++fails % 5 == 0) { try { antenna.login(); } catch (Exception ignored) { } }
                }
                ui.post(this::paintSignal);
                try { Thread.sleep(1000); } catch (InterruptedException ignored) { }
            }
        });
        ui.post(beep);
    }

    private final Runnable beep = new Runnable() {
        @Override public void run() {
            if (!aiming) return;
            Integer s = liveSignal;
            long next = 1500;
            if (liveConnected && s != null) {
                // -90 dBm → 1 pitido por segundo; -50 dBm → casi continuo
                float q = Math.max(0, Math.min(1, (s + 90) / 40f));
                next = (long) (1000 - q * 880);
                if (tone != null) tone.startTone(ToneGenerator.TONE_PROP_BEEP, 60);
            }
            ui.postDelayed(this, next);
        }
    };

    private void paintSignal() {
        if (bigSignal == null) return;
        Integer s = liveSignal;
        if (!liveConnected || s == null) {
            bigSignal.setText("—");
            bigSignal.setTextColor(Color.GRAY);
            signalHint.setText("Todavía no conecta con la torre. Gira despacio hacia la flecha…");
            finishBtn.setEnabled(false); finishBtn.setAlpha(0.4f);
            return;
        }
        bigSignal.setText(s + " dBm");
        String q;
        int c;
        if (s >= GOOD) { c = Color.parseColor("#1e8e3e"); q = "¡Excelente! Ya puedes apretar los tornillos."; }
        else if (s >= OK) { c = Color.parseColor("#3c9a2e"); q = "Buena. Intenta un poquito más para mejorarla."; }
        else if (s >= MIN_FINISH) { c = Color.parseColor("#e0a000"); q = "Regular. Sigue girando despacio."; }
        else { c = Color.parseColor("#d93025"); q = "Débil. Sigue girando despacio o sube la antena."; }
        bigSignal.setTextColor(c);
        signalHint.setText(q + (liveCcq != null ? "  Calidad " + liveCcq + "%" : ""));
        boolean can = s >= MIN_FINISH;
        finishBtn.setEnabled(can);
        finishBtn.setAlpha(can ? 1f : 0.4f);
    }

    private void stopAiming() {
        aiming = false;
        ui.removeCallbacks(beep);
        if (tone != null) { try { tone.release(); } catch (Exception ignored) { } tone = null; }
    }

    // ── Verificación ──
    private void verify() {
        final Integer sig = liveSignal, ccq = liveCcq;
        screen("Último paso", "Comprobando tu internet…");
        para("Ya casi. Estamos esperando que tu servicio conecte (hasta 3 minutos).");
        final TextView msg = text("", 15, false, Color.DKGRAY);
        bg(() -> {
            JSONObject b = new JSONObject();
            try {
                if (chosenSector != null) { b.put("sector", chosenSector.optString("name")); b.put("ssid", chosenSector.optString("ssid")); }
                if (sig != null) b.put("signal", sig);
                if (ccq != null) b.put("ccq", ccq);
                if (here != null) { b.put("lat", here.getLatitude()); b.put("lng", here.getLongitude()); }
                b.put("device", Build.MANUFACTURER + " " + Build.MODEL);
            } catch (Exception ignored) { }
            for (int i = 0; i < 18; i++) {
                try {
                    JSONObject r = Net.kit("POST", "/" + code + "/finish", b);
                    if (r.optBoolean("online")) { ui.post(() -> doneScreen(false)); return; }
                } catch (Exception ignored) { }
                try { Thread.sleep(10000); } catch (InterruptedException ignored) { }
            }
            ui.post(() -> {
                error(msg, "Tu antena tiene señal pero el servicio todavía no conecta. Puede ser el usuario del servicio: escríbenos y lo revisamos.");
                button("Volver a comprobar", true, v -> verify());
                helpButton("La antena tiene señal pero no conecta");
            });
        });
    }

    private void doneScreen(boolean before) {
        screen("", "¡Listo! 🎉");
        para(before ? "Esta antena ya quedó instalada. ¡Disfruta tu internet!"
                : "Tu internet ya está funcionando. " + ispName() + " recibió el aviso de tu instalación. ¡Gracias!");
        button("Cerrar", true, v -> finish());
    }

    private void helpButton(final String problem) {
        final String phone = kit != null ? kit.optString("support_phone", "").replaceAll("[^0-9]", "") : "";
        if (phone.isEmpty()) return;
        button("Pedir ayuda por WhatsApp", false, v -> {
            String t = "Hola, estoy instalando mi antena (kit " + code + "). " + problem + "."
                    + (liveSignal != null ? " Señal: " + liveSignal + " dBm." : "");
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/" + phone + "?text=" + Uri.encode(t))));
        });
    }

    static void open(Context c) { c.startActivity(new Intent(c, InstallActivity.class)); }
}
