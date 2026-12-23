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
 * sector (y PPPoE del kit) → apuntar con señal en vivo y pitido → verificación del PPPoE.
 *
 * Modo alinear (cliente que ya tiene servicio): código de 6 números → WiFi de
 * la casa → la app lee de la antena su usuario PPPoE y MAC (sin cambiar nada)
 * → apuntar → verificación.
 *
 * Nunca se muestran al cliente usuario/clave PPPoE, MAC, IP ni clave de la
 * antena: si algo falla ve un texto simple y un código de referencia (R-XXXX)
 * que el ISP busca en el panel.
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

    // Modo alinear y datos leídos de la antena (solo viajan al servidor, nunca a la pantalla)
    private boolean alignMode;
    private String step = "inicio";
    private String brandRead;
    private String readUser;
    private final List<String> antennaMacs = new ArrayList<>();
    private Integer signalBefore;
    private String backupCfg;        // configuración anterior, para devolverla si el PPPoE nuevo no conecta
    private boolean pppWritten;
    private Button supportBtn;
    private JSONObject identifyBody;  // lo leído de la antena, por si no hubo internet al leerlo
    private volatile boolean identified;

    // Ubicación y brújula
    private SensorManager sensors;
    private LocationManager locations;
    private Location here;
    private Location best;              // la ubicación más precisa leída (la que se manda)
    private String antennaModel;
    private Runnable gpsWaiting;        // pantalla de ubicación esperando un punto bueno
    private TextView gpsMsg;
    private long gpsSince;
    private float heading = Float.NaN;
    private TextView arrowText;
    private Draw.Radar radar;
    private Draw.Gauge gauge;

    // Apuntado
    private volatile boolean aiming = false;
    private volatile Integer liveSignal = null, liveCcq = null;
    private volatile boolean liveConnected = false;
    private ToneGenerator tone;
    private TextView signalHint;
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

    private void screen(int step, String title) {
        stopAiming();
        radar = null;
        box.removeAllViews();
        if (step > 0) {
            int total = alignMode ? 3 : 5;
            box.addView(new Draw.Steps(this, total, step));
            text("Paso " + step + " de " + total, 13, false, Color.GRAY);
        }
        text(title, 22, true, Color.parseColor("#112233"));
    }

    private void add(View v) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        lp.bottomMargin = dp(8);
        box.addView(v, lp);
    }

    private TextView legend(String s, int color) {
        TextView t = para("●  " + s);
        android.text.SpannableString sp = new android.text.SpannableString(t.getText());
        sp.setSpan(new android.text.style.ForegroundColorSpan(color), 0, 1, 0);
        t.setText(sp);
        return t;
    }

    // ── Kit guardado en el celular (para seguir sin internet) ──
    private static final long KEEP_MS = 7L * 24 * 3600 * 1000;

    private void saveKit(String c, JSONObject k) {
        android.content.SharedPreferences sp = getSharedPreferences("kit", MODE_PRIVATE);
        // Se guarda hasta que venza el kit; si el servidor no dice cuándo, 7 días
        long until = System.currentTimeMillis() + KEEP_MS;
        String exp = k.optString("expires_at", "");
        if (exp.length() >= 19) {
            try {
                java.text.SimpleDateFormat f = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
                f.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
                until = f.parse(exp.substring(0, 19)).getTime();
            } catch (Exception ignored) { }
        }
        sp.edit().putString("code", c).putLong("at", System.currentTimeMillis()).putLong("until", until).apply();
        Safe.put(sp, "json", k.toString());   // trae claves: va cifrado
    }

    private JSONObject savedKit(String c) {
        android.content.SharedPreferences sp = getSharedPreferences("kit", MODE_PRIVATE);
        String sc = sp.getString("code", null);
        if (sc == null) return null;
        if (System.currentTimeMillis() > sp.getLong("until", sp.getLong("at", 0) + KEEP_MS)) { forgetKit(); return null; }
        if (c != null && !c.equals(sc)) return null;
        try { return new JSONObject(Safe.get(sp, "json")); } catch (Exception e) { return null; }
    }

    private String savedCode() {
        return savedKit(null) != null ? getSharedPreferences("kit", MODE_PRIVATE).getString("code", null) : null;
    }

    private void forgetKit() { getSharedPreferences("kit", MODE_PRIVATE).edit().clear().apply(); }

    private void error(TextView where, String msg) {
        where.setTextColor(Color.parseColor("#b3261e"));
        where.setText(msg);
    }

    private void bg(Runnable r) { new Thread(r).start(); }

    /** Ruta de la API: kit (8 letras) o código de alinear (6 números). */
    private String apiBase() { return alignMode ? "/align/" + code : "/" + code; }

    private void progress(String step) {
        this.step = step;
        if (code == null) return;
        final JSONObject b = new JSONObject();
        try {
            b.put("step", step);
            if (chosenSector != null) b.put("sector", chosenSector.optString("name"));
            if (liveSignal != null) b.put("signal", liveSignal);
            if (here != null) { b.put("lat", here.getLatitude()); b.put("lng", here.getLongitude()); }
        } catch (Exception ignored) { }
        bg(() -> { try { Net.kit("POST", apiBase() + "/progress", b); } catch (Exception ignored) { } });
    }

    // ── Fallas con código de referencia ──
    interface GotRef { void ref(String ref); }

    /** Envía la falla (con el detalle técnico) y devuelve el código R-XXXX, o null sin internet. */
    private void report(final String reason, final String detail, final GotRef then) {
        final JSONObject b = new JSONObject();
        try {
            b.put("reason", reason);
            if (detail != null) b.put("detail", detail);
            b.put("step", step);
            if (chosenSector != null) b.put("sector", chosenSector.optString("name"));
            if (liveSignal != null) b.put("signal", liveSignal);
            if (brandRead != null) b.put("brand", brandRead);
            if (readUser != null) b.put("pppoe_user", readUser);
            if (!antennaMacs.isEmpty()) b.put("macs", new JSONArray(antennaMacs));
            b.put("device", Build.MANUFACTURER + " " + Build.MODEL);
        } catch (Exception ignored) { }
        bg(() -> {
            String ref = null;
            try { ref = Net.kit("POST", apiBase() + "/report", b).optString("ref", null); } catch (Exception ignored) { }
            final String r = ref;
            ui.post(() -> then.ref(r));
        });
    }

    /** Texto simple para el cliente según el motivo. */
    private static String friendly(String reason) {
        switch (reason) {
            case "antena-no-encontrada":
                return "No encontramos la antena. Revisa que el cable de la antena esté en el puerto POE del adaptador, "
                        + "que el cable del adaptador vaya al router y que tu celular esté en el WiFi del router.";
            case "antena-acceso": return "No pudimos entrar a tu antena.";
            case "escaneo": return "No pudimos buscar la torre.";
            case "configurar":
            case "plantilla-sin-pppoe": return "No pudimos configurar tu antena.";
            case "pppoe-no-conecta": return "Tu antena tiene señal pero el servicio todavía no conecta.";
            case "antena-ajena": return "Esta antena no corresponde a tu código.";
            default: return "Algo no salió bien.";
        }
    }

    private static String reasonOf(Exception e) { return e instanceof Antenna.Fail ? ((Antenna.Fail) e).reason : "configurar"; }

    /** Muestra la falla al cliente: texto simple + código para soporte + botón de WhatsApp. */
    private void fail(final TextView where, final String reason, final String detail) {
        final String text = friendly(reason);
        error(where, text);
        report(reason, detail, ref -> {
            if (where.getParent() != box) return;   // ya cambió de pantalla
            if (ref != null) error(where, text + "\n\nEnvía este código a soporte: " + ref);
            supportButton(ref);
        });
    }

    private void supportButton(final String ref) {
        final String phone = kit != null ? kit.optString("support_phone", "").replaceAll("[^0-9]", "") : "";
        if (phone.isEmpty()) return;
        if (supportBtn != null && supportBtn.getParent() == box) box.removeView(supportBtn);
        supportBtn = button("Escribir a soporte por WhatsApp", false, v -> {
            String t = "Hola, necesito ayuda con mi antena. Código: " + (ref != null ? ref : (alignMode ? "alinear " : "kit ") + code);
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/" + phone + "?text=" + Uri.encode(t))));
        });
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
        Net.fitSystemBars(sv);
        sensors = (SensorManager) getSystemService(SENSOR_SERVICE);
        locations = (LocationManager) getSystemService(LOCATION_SERVICE);

        Uri data = getIntent() != null ? getIntent().getData() : null;
        alignMode = getIntent() != null && getIntent().getBooleanExtra("align", false);
        String fromLink = null;
        if (data != null) {
            List<String> seg = data.getPathSegments();
            if ("alinear".equals(data.getHost())) alignMode = true;
            fromLink = ("kit".equals(data.getHost()) || "alinear".equals(data.getHost())) && !seg.isEmpty() ? seg.get(0)
                    : (seg.size() >= 2 ? seg.get(1) : null);
        }
        if (alignMode) {
            if (fromLink != null) { code = fromLink.replaceAll("[^0-9]", ""); loadAlign(); }
            else askAlignCode(null);
            return;
        }
        if (fromLink != null) { code = fromLink.toUpperCase(Locale.ROOT).replaceAll("[^A-Z0-9]", ""); loadKit(); }
        else askCode(null);
    }

    // ── Alinear: código de 6 números ──
    private void askAlignCode(String err) {
        screen(1, "Alinea tu antena");
        para("Escribe el código de 6 números que te envió tu proveedor de internet.");
        final EditText in = new EditText(this);
        in.setInputType(InputType.TYPE_CLASS_NUMBER);
        in.setFilters(new InputFilter[]{new InputFilter.LengthFilter(6)});
        in.setGravity(Gravity.CENTER); in.setTextSize(32); in.setLetterSpacing(0.3f);
        in.setTypeface(Typeface.MONOSPACE, Typeface.BOLD); in.setHint("123456");
        if (code != null) in.setText(code);
        box.addView(in);
        final TextView msg = text("", 15, false, Color.DKGRAY);
        if (err != null) error(msg, err);
        para("Necesitas internet (datos móviles) para revisar el código.");
        button("Continuar", true, v -> {
            code = in.getText().toString().replaceAll("[^0-9]", "");
            if (code.length() != 6) { error(msg, "El código tiene 6 números."); return; }
            loadAlign();
        });
    }

    private void loadAlign() {
        screen(1, "Revisando tu código…");
        bg(() -> {
            try {
                JSONObject d = Net.kit("GET", "/align/" + code, null);
                ui.post(() -> { kit = d; alignWifi(); });
            } catch (Exception e) {
                final String m = e instanceof Net.ApiError ? e.getMessage() : "No hay internet. Activa tus datos móviles y vuelve a intentar.";
                ui.post(() -> askAlignCode(m));
            }
        });
    }

    private void alignWifi() {
        screen(2, kit.optString("client", "").isEmpty() ? "Conéctate al WiFi de tu casa" : "Hola, " + kit.optString("client"));
        para("Vamos a revisar tu antena y ayudarte a apuntarla. No cambiamos nada de su configuración.");
        add(new Draw.Wifi(this));
        para("Conecta el celular al WiFi de tu casa (el de tu router). Si dice \"Esta red no tiene internet\", elige \"Mantener conexión\".");
        final TextView msg = text("", 15, false, Color.DKGRAY);
        button("Ya estoy en el WiFi de mi casa", true, v -> alignConnect(msg));
        progress("wifi");
    }

    /** Prueba Ubiquiti y luego MikroTik con los datos de Ajustes; lee usuario PPPoE, MAC y señal. */
    private void alignConnect(final TextView msg) {
        msg.setTextColor(Color.DKGRAY);
        if (Net.gateway(this) == null) { error(msg, "Tu celular no está en un WiFi. Conéctate al WiFi de tu casa."); return; }
        msg.setText("Buscando tu antena… (puede tardar hasta 1 minuto)");
        final JSONArray list = kit.optJSONArray("antennas");
        bg(() -> {
            Network wifi = Net.wifiNetwork(this);
            Antenna ant = null;
            Exception last = null;
            StringBuilder tried = new StringBuilder();
            for (int i = 0; list != null && i < list.length() && ant == null; i++) {
                JSONObject a = list.optJSONObject(i);
                if (a == null) continue;
                boolean mk = "mikrotik".equals(a.optString("brand"));
                Antenna c = mk
                        ? new MikroAntenna(wifi, a.optString("ip"), a.optInt("api_port", 8728), a.optString("user"), a.optString("pass"))
                        : new AirOsAntenna(wifi, a.optString("ip"), a.optString("user"), a.optString("pass"));
                try {
                    c.login();
                    ant = c;
                    brandRead = mk ? "mikrotik" : "ubiquiti";
                } catch (Exception e) {
                    // Si una marca dijo "clave incorrecta", ese es el motivo más útil
                    if (last == null || reasonOf(e).equals("antena-acceso")) last = e;
                    tried.append(e.getMessage()).append(". ");
                }
            }
            if (ant == null) {
                final String reason = last != null ? reasonOf(last) : "antena-no-encontrada";
                final String detail = tried.length() > 0 ? tried.toString() : "No hay datos de antena en Ajustes";
                ui.post(() -> fail(msg, reason, detail));
                return;
            }
            antenna = ant;
            try {
                Antenna.Identity id = ant.identity();
                readUser = id.pppoeUser;
                antennaMacs.clear();
                antennaMacs.addAll(id.macs);
            } catch (Exception ignored) { }
            try {
                Antenna.Link l = ant.link();
                if (l.connected) { signalBefore = l.signal; liveSignal = l.signal; chosenSector = sectorBySsid(l.ssid); }
            } catch (Exception ignored) { }
            JSONObject b = new JSONObject();
            try {
                b.put("brand", brandRead);
                if (readUser != null) b.put("pppoe_user", readUser);
                b.put("macs", new JSONArray(antennaMacs));
                if (signalBefore != null) b.put("signal", signalBefore);
                if (chosenSector != null) b.put("sector", chosenSector.optString("name"));
            } catch (Exception ignored) { }
            identifyBody = b;
            try {
                Net.kit("POST", "/align/" + code + "/identify", b);
                identified = true;
                ui.post(this::aimScreen);
            } catch (Net.ApiError e) {
                final String ref = e.body != null ? e.body.optString("ref", null) : null;
                ui.post(() -> {
                    if (ref != null) { error(msg, friendly("antena-ajena") + "\n\nEnvía este código a soporte: " + ref); supportButton(ref); }
                    else error(msg, e.getMessage());
                });
            } catch (Exception e) {
                // Sin internet en este momento: se puede apuntar igual y se comprueba al final
                ui.post(this::aimScreen);
            }
        });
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
        screen(1, "Instala tu antena");
        final String saved = savedCode();
        if (saved != null) {
            TextView t = para("✅ Tu kit " + saved + " ya está descargado. Puedes instalar aunque no tengas internet.");
            t.setTextColor(Draw.C3);
            button("Empezar la instalación", true, v -> { code = saved; kit = savedKit(saved); welcome(); });
            text("¿Es otro kit?", 15, true, Color.GRAY);
        }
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

    /** Kit de ejemplo para mostrar la app (no toca el servidor). */
    private static JSONObject demoKit(String c) {
        try {
            boolean mk = c.startsWith("DEMOMK");
            JSONObject k = new JSONObject();
            k.put("code", c).put("status", "assigned").put("brand", mk ? "mikrotik" : "ubiquiti")
                    .put("model", mk ? "LDF 5" : "LiteBeam M5").put("client", "Demo")
                    .put("isp", new JSONObject().put("name", "Tu proveedor"));
            k.put("antenna", new JSONObject().put("ip", mk ? "192.168.88.1" : "192.168.1.20").put("user", "demo").put("pass", "demo"));
            k.put("sectors", new org.json.JSONArray().put(new JSONObject().put("name", "Torre demo").put("ssid", "DEMO")
                    .put("tower", "Demo").put("latitude", 3.4516).put("longitude", -76.532)));
            return k;
        } catch (Exception e) { return null; }
    }

    private void loadKit() {
        if (code.startsWith("DEMO")) { kit = demoKit(code); welcome(); return; }
        screen(1, "Buscando tu kit…");
        bg(() -> {
            try {
                JSONObject d = Net.kit("GET", "/" + code, null);
                ui.post(() -> {
                    kit = d;
                    if (d.optBoolean("done")) { forgetKit(); doneScreen(true); return; }
                    saveKit(code, d);
                    readyScreen();
                });
            } catch (Exception e) {
                final String m = e.getMessage();
                final JSONObject cached = savedKit(code);
                final boolean sign = e instanceof Net.ApiError && ((Net.ApiError) e).body != null && ((Net.ApiError) e).body.optBoolean("need_sign");
                ui.post(() -> {
                    if (sign) { signScreen(); return; }
                    if (cached != null && !(e instanceof Net.ApiError)) { kit = cached; welcome(); return; }
                    askCode(e instanceof Net.ApiError ? m
                            : "No hay internet. Activa tus datos móviles, o carga el código donde tengas internet (por ejemplo al recibir el kit) y después sigue en tu casa sin internet.");
                });
            }
        });
    }

    /** El kit ya quedó en el celular: puede instalar ahora o más tarde, sin internet. */
    private void readyScreen() {
        screen(1, "✅ Listo");
        TextView t = text("Ya puedes instalar sin internet", 20, true, Draw.C3);
        t.setPadding(0, dp(4), 0, dp(12));
        para("Guardamos tu kit " + code + " en este celular. Lleva este mismo celular al sitio y no borres la app.");
        para("Cuando estés allá, abre la app y toca \"Instalar mi antena\".");
        button("Instalar ahora", true, v -> welcome());
        button("Instalar más tarde", false, v -> finish());
    }

    /** Falta firmar el acuerdo: se firma en la página del kit y se vuelve a la app. */
    private void signScreen() {
        screen(1, "Falta firmar el acuerdo");
        para("Antes de instalar, lee y firma el acuerdo de tu antena. Toma un minuto y necesitas internet.");
        button("Leer y firmar", true, v -> startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(Net.SERVER + "/kit/" + code))));
        button("Ya firmé, continuar", false, v -> loadKit());
    }

    private String ispName() {
        JSONObject isp = kit.optJSONObject("isp");
        return isp != null ? isp.optString("name", "tu proveedor") : "tu proveedor";
    }

    private boolean ubnt() { return "ubiquiti".equals(kit.optString("brand")); }

    // ── 2. Bienvenida, seguridad y ubicación ──
    private void welcome() {
        screen(2, (kit.optString("client", "").isEmpty() ? "¡Hola!" : "¡Hola, " + kit.optString("client") + "!"));
        para(ispName() + " te va a guiar para instalar tu antena " + (ubnt() ? "Ubiquiti" : "MikroTik")
                + (kit.isNull("model") || kit.optString("model", "").isEmpty() ? "" : " " + kit.optString("model")) + ". Toma unos 15 minutos.");
        TextView warn = para("⚠️ Por tu seguridad: no subas a techos inclinados, mojados o sin apoyo, ni cerca de cables eléctricos. "
                + "Si el lugar es peligroso, pide una visita técnica.");
        warn.setTextColor(Color.parseColor("#8a5300"));
        para("La antena debe quedar lo más alta posible y \"ver\" la torre: sin árboles, edificios ni lomas en el medio.");
        add(new Draw.Mount(this));
        text("¿Hacia dónde está tu torre?", 18, true, Color.parseColor("#112233"));
        para("Sal al patio o a la terraza con el celular plano en la mano. Gira hasta que la torre 📡 quede arriba: esa es la dirección para apuntar la antena.");
        radar = new Draw.Radar(this);
        add(radar);
        arrowText = text("", 14, false, Color.GRAY);
        arrowText.setText("Si la torre salta de un lado a otro, mueve el celular haciendo un \"8\" en el aire para calibrar la brújula.");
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
        else if (gpsWaiting != null) gpsScreen();
        else if (arrowText != null) arrowText.setText("Sin permiso de ubicación no puedo mostrarte la torre. Apunta la antena hacia la torre de " + ispName() + " que conozcas.");
    }

    @SuppressWarnings("MissingPermission")
    private void listenLocation() {
        try {
            for (String prov : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
                if (!locations.isProviderEnabled(prov)) continue;
                Location l = locations.getLastKnownLocation(prov);
                if (l != null && (here == null || l.getAccuracy() < here.getAccuracy())) here = l;
                if (l != null && System.currentTimeMillis() - l.getTime() < 10 * 60000) keepBest(l);
                locations.requestLocationUpdates(prov, 2000, 1, this);
            }
        } catch (Exception ignored) { }
        updateArrow();
    }

    @Override public void onLocationChanged(Location l) { here = l; keepBest(l); updateArrow(); checkGps(); }

    private void keepBest(Location l) {
        if (best == null || l.getAccuracy() <= best.getAccuracy() || l.getTime() - best.getTime() > 5 * 60000) best = l;
    }

    private Location sendLoc() { return best != null ? best : here; }

    // ── Ubicación obligatoria (kits que crean al cliente): sin ella no se activa el internet ──
    private boolean needsGps() {
        if (alignMode || kit == null || !kit.optBoolean("require_gps")) return false;
        Location l = sendLoc();
        if (l == null) return true;
        if (l.getAccuracy() <= 50) return false;
        return gpsSince == 0 || System.currentTimeMillis() - gpsSince < 120000;   // tras 2 minutos se queda con el mejor punto
    }

    private boolean locationOn() {
        try {
            return locations.isProviderEnabled(LocationManager.GPS_PROVIDER) || locations.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
        } catch (Exception e) { return false; }
    }

    /** Pide la ubicación antes de seguir; then corre cuando ya hay un punto aceptable. */
    private void gpsGate(Runnable then) {
        if (!needsGps()) { then.run(); return; }
        gpsWaiting = then;
        gpsSince = System.currentTimeMillis();
        gpsScreen();
    }

    private void gpsScreen() {
        screen(0, "Ubicación de tu antena");
        para("Para activar tu internet necesitamos la ubicación donde queda instalada la antena. "
                + "Sirve para darte soporte y por si hay que recoger el equipo.");
        para("Quédate afuera, cerca de la antena, con el celular en la mano. No necesitas internet para esto.");
        gpsMsg = text("", 16, true, Color.parseColor("#112233"));
        boolean perm = Build.VERSION.SDK_INT < 23 || checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        if (!perm) {
            gpsMsg.setText("Falta el permiso de ubicación.");
            button("Dar permiso de ubicación", true, v -> requestPermissions(new String[]{android.Manifest.permission.ACCESS_FINE_LOCATION, android.Manifest.permission.ACCESS_COARSE_LOCATION}, 5));
            button("Abrir ajustes de la app", false, v -> {
                try { startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()))); } catch (Exception ignored) { }
            });
            return;
        }
        if (!locationOn()) {
            gpsMsg.setText("La ubicación (GPS) del celular está apagada.");
            button("Encender la ubicación", true, v -> {
                try { startActivity(new Intent(android.provider.Settings.ACTION_LOCATION_SOURCE_SETTINGS)); } catch (Exception ignored) { }
            });
            button("Ya la encendí", false, v -> { listenLocation(); gpsScreen(); });
            return;
        }
        listenLocation();
        add(new Draw.Scan(this));
        checkGps();
        ui.postDelayed(this::gpsTick, 5000);
    }

    private void gpsTick() {
        if (gpsWaiting == null) return;
        if (!locationOn()) { gpsScreen(); return; }
        checkGps();
        if (gpsWaiting != null) ui.postDelayed(this::gpsTick, 5000);
    }

    private void checkGps() {
        if (gpsWaiting == null || gpsMsg == null) return;
        Location l = sendLoc();
        if (!needsGps()) {
            Runnable go = gpsWaiting;
            gpsWaiting = null;
            go.run();
            return;
        }
        long left = Math.max(0, 120 - (System.currentTimeMillis() - gpsSince) / 1000);
        gpsMsg.setText(l == null ? "Buscando tu ubicación… (puede tardar hasta 2 minutos)"
                : String.format(Locale.ROOT, "Precisión: ±%.0f m. Esperando una mejor (%d s)…", l.getAccuracy(), left));
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (gpsWaiting != null && locations != null) gpsScreen();
    }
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
        if (radar == null || kit == null) return;
        radar.heading = heading;
        JSONObject t = nearestTower();
        if (t == null) {
            if (here != null) radar.distance = "Sin ubicación de la torre";
            return;
        }
        Location to = new Location("t");
        to.setLatitude(t.optDouble("latitude"));
        to.setLongitude(t.optDouble("longitude"));
        float bearing = (here.bearingTo(to) + 360) % 360;
        float km = here.distanceTo(to) / 1000f;
        String name = t.isNull("tower") || t.optString("tower").isEmpty() ? t.optString("name") : t.optString("tower");
        radar.bearing = bearing;
        radar.distance = String.format(Locale.ROOT, "%s · %.1f km", name, km);
    }

    // ── 3. Cables y WiFi del router ──
    private void cables() {
        try { sensors.unregisterListener(this); } catch (Exception ignored) { }
        screen(3, "Conecta los cables");
        add(new Draw.Cables(this, ubnt()));
        if (ubnt()) {
            legend("1. Cable de la antena → puerto POE del adaptador.", Draw.C1);
            legend("2. Puerto LAN del adaptador → puerto WAN / Internet del router (casi siempre es de otro color).", Draw.C2);
            legend("3. Enchufa el adaptador a la pared.", Draw.C3);
        } else {
            legend("1. Cable de la antena → puerto \"Data+Power\" del inyector.", Draw.C1);
            legend("2. El conector del inyector → puerto WAN / Internet del router.", Draw.C2);
            legend("3. La fuente: al hueco redondo del inyector y a la pared.", Draw.C3);
        }
        para("Enchufa también el router y espera 1 minuto a que enciendan.");
        text("Conéctate al WiFi del router", 18, true, Color.parseColor("#112233"));
        add(new Draw.Wifi(this));
        para("El nombre y la clave del WiFi están en la etiqueta debajo del router. Si el celular dice \"Esta red no tiene internet\", elige \"Mantener conexión\" o \"Sí\": todavía no tiene internet y es normal.");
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
                brandRead = ubnt() ? "ubiquiti" : "mikrotik";
                prepareRollback();
                ui.post(this::scanScreen);
            } catch (Exception e) {
                final String reason = reasonOf(e), detail = e.getMessage();
                ui.post(() -> fail(msg, reason, detail));
            }
        });
    }

    /** Usuario y clave PPPoE que el kit pide escribir en la antena (null = no tocar el PPPoE). */
    private JSONObject kitPppoe() {
        JSONObject p = kit != null ? kit.optJSONObject("pppoe") : null;
        return p != null && !p.optString("user", "").isEmpty() ? p : null;
    }

    /**
     * Si la antena ya funcionaba con otro usuario PPPoE (y enlazada a un sector),
     * se guarda su configuración para devolverla si el usuario nuevo no conecta.
     */
    private void prepareRollback() {
        try {
            Antenna.Identity id = antenna.identity();
            readUser = id.pppoeUser;
            antennaModel = id.model;
            antennaMacs.clear();
            antennaMacs.addAll(id.macs);
        } catch (Exception ignored) { }
        JSONObject p = kitPppoe();
        if (p == null || readUser == null || readUser.equalsIgnoreCase(p.optString("user"))) return;
        try {
            if (antenna.link().connected) backupCfg = antenna.backup();
        } catch (Exception ignored) { }
    }

    /** Escribe el PPPoE del kit (y el sector si se da). Lanza la falla si no puede. */
    private void writeConfig(String ssid, String key) throws Exception {
        JSONObject p = pppWritten ? null : kitPppoe();
        if (ssid == null && p == null) return;
        // Junto con el PPPoE, la antena toma el nombre del usuario; la clave NV2 va aparte de la WPA2
        String name = p != null ? p.optString("user").trim().replaceAll("[^A-Za-z0-9._-]+", "_") : null;
        if (antenna instanceof MikroAntenna) {
            ((MikroAntenna) antenna).deviceName = name;
            ((MikroAntenna) antenna).nv2Key = ssid != null && chosenSector != null ? chosenSector.optString("nv2_key", "") : null;
        } else if (antenna instanceof AirOsAntenna) ((AirOsAntenna) antenna).deviceName = name;
        antenna.configure(ssid, key, p != null ? p.optString("user") : null, p != null ? p.optString("pass") : null);
        if (p != null) pppWritten = true;
    }

    // ── 4. Escaneo y mejor sector ──
    private void scanScreen() {
        screen(4, "Buscando tu torre");
        add(new Draw.Scan(this));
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
                    ui.post(() -> msg.setText("Guardando tu servicio en la antena…"));
                    try {
                        writeConfig(null, null);   // solo el PPPoE del kit, si tiene
                    } catch (Exception e) {
                        final String reason = reasonOf(e), detail = e.getMessage();
                        ui.post(() -> { fail(msg, reason, detail); button("Intentar de nuevo", true, v -> scanScreen()); });
                        return;
                    }
                    ui.post(this::aimScreen);
                    return;
                }
                List<Antenna.Seen> seen = antenna.scan();
                final List<Antenna.Seen> ours = new ArrayList<>();
                for (Antenna.Seen s : seen) if (sectorBySsid(s.ssid) != null) ours.add(s);
                Collections.sort(ours, (x, y) -> y.signal - x.signal);
                ui.post(() -> showSectors(ours));
            } catch (Exception e) {
                final String detail = e.getMessage();
                ui.post(() -> { fail(msg, "escaneo", detail); button("Intentar de nuevo", true, v -> scanScreen()); });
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
        screen(4, ours.isEmpty() ? "No veo tu torre" : "¡Encontré tu torre!");
        if (ours.isEmpty()) {
            para("La antena no ve ninguna torre de " + ispName() + ". Gírala despacio hacia la flecha del paso anterior, "
                    + "súbela un poco más si puedes, y busca de nuevo.");
            button("Buscar de nuevo", true, v -> scanScreen());
            progress("sin-torre");
            helpButton("sin-torre", "Escaneo sin sectores propios");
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

    private void applySector(final TextView msg0) {
        if (needsGps()) { gpsGate(this::applySectorNow); return; }
        applySectorNow(msg0);
    }

    /** Tras la pantalla de ubicación: muestra el progreso en una pantalla nueva. */
    private void applySectorNow() {
        screen(4, "Configurando la antena");
        add(new Draw.Scan(this));
        applySectorNow(text("", 15, false, Color.DKGRAY));
    }

    private void applySectorNow(final TextView msg) {
        msg.setTextColor(Color.DKGRAY);
        msg.setText("Configurando la antena… puede reiniciarse (hasta 1 minuto).");
        final String ssid = chosenSector.optString("ssid"), key = chosenSector.optString("wifi_key", "");
        progress("configurando");
        bg(() -> {
            try {
                writeConfig(ssid, key);   // sector y, si el kit trae clave, el PPPoE en el mismo paso
                ui.post(this::aimScreen);
            } catch (Exception e) {
                final String reason = reasonOf(e), detail = e.getMessage();
                ui.post(() -> fail(msg, reason, detail));
            }
        });
    }

    // ── 5. Apuntar ──
    private void aimScreen() {
        screen(alignMode ? 3 : 5, "Apunta la antena");
        gauge = new Draw.Gauge(this);
        add(gauge);
        signalHint = text("Conectando con la torre…", 16, true, Color.DKGRAY);
        para("Gira la antena MUY despacio, de a poquito, hacia los lados y un poco arriba y abajo. "
                + "El pitido se acelera cuando la señal mejora. Déjala donde la aguja quede más a la derecha y aprieta los tornillos.");
        finishBtn = button("Terminé de apuntar", true, v -> verify());
        finishBtn.setEnabled(false);
        finishBtn.setAlpha(0.4f);
        progress("apuntando");
        helpButton("senal-baja", "El cliente no logra buena señal al apuntar");
        startAiming();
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
        if (gauge == null) return;
        Integer s = liveSignal;
        gauge.target = liveConnected ? s : null;
        if (!liveConnected || s == null) {
            signalHint.setText("Todavía no conecta con la torre. Gira despacio hacia la flecha…");
            finishBtn.setEnabled(false); finishBtn.setAlpha(0.4f);
            return;
        }
        String q;
        int c;
        if (s >= GOOD) { c = Color.parseColor("#1e8e3e"); q = "¡Excelente! Ya puedes apretar los tornillos."; }
        else if (s >= OK) { c = Color.parseColor("#3c9a2e"); q = "Buena. Intenta un poquito más para mejorarla."; }
        else if (s >= MIN_FINISH) { c = Color.parseColor("#e0a000"); q = "Regular. Sigue girando despacio."; }
        else { c = Color.parseColor("#d93025"); q = "Débil. Sigue girando despacio o sube la antena."; }
        signalHint.setTextColor(c);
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
        gauge = null;
        screen(0, "Comprobando tu internet…");
        add(new Draw.Scan(this));
        para("Ya casi. Estamos esperando que tu servicio conecte (hasta 3 minutos).");
        final TextView msg = text("", 15, false, Color.DKGRAY);
        progress("comprobando");
        bg(() -> {
            JSONObject b = new JSONObject();
            try {
                if (chosenSector != null) { b.put("sector", chosenSector.optString("name")); b.put("ssid", chosenSector.optString("ssid")); }
                if (sig != null) b.put("signal", sig);
                if (ccq != null) b.put("ccq", ccq);
                Location loc = sendLoc();
                if (loc != null) { b.put("lat", loc.getLatitude()); b.put("lng", loc.getLongitude()); b.put("accuracy", Math.round(loc.getAccuracy())); }
                if (!antennaMacs.isEmpty()) b.put("macs", new JSONArray(antennaMacs));
                if (antennaModel != null && !antennaModel.isEmpty()) b.put("antenna_model", antennaModel);
                b.put("device", Build.MANUFACTURER + " " + Build.MODEL);
            } catch (Exception ignored) { }
            for (int i = 0; i < 18; i++) {
                try {
                    // Alinear sin internet al leer la antena: se manda ahora lo que se leyó
                    if (alignMode && !identified && identifyBody != null) {
                        Net.kit("POST", "/align/" + code + "/identify", identifyBody);
                        identified = true;
                    }
                    final JSONObject r = Net.kit("POST", apiBase() + "/finish", b);
                    if (r.optBoolean("online")) { ui.post(() -> doneScreen(false, r)); return; }
                } catch (Net.ApiError e) {
                    if (e.code == 403 && e.body != null && e.body.has("ref")) {
                        final String ref = e.body.optString("ref");
                        ui.post(() -> { error(msg, friendly("antena-ajena") + "\n\nEnvía este código a soporte: " + ref); supportButton(ref); });
                        return;
                    }
                } catch (Exception ignored) { }
                try { Thread.sleep(10000); } catch (InterruptedException ignored) { }
            }
            // No conectó: si la antena ya funcionaba con otro usuario, se deja como estaba
            String undo = "";
            if (backupCfg != null) {
                try {
                    antenna.restore(backupCfg);
                    backupCfg = null;
                    pppWritten = false;
                    undo = "Se devolvió la antena a su configuración anterior.";
                } catch (Exception e) {
                    undo = "No se pudo devolver la configuración anterior: " + e.getMessage();
                }
            }
            final String detail = ("Señal " + (sig != null ? sig + " dBm" : "—") + ". " + undo).trim();
            ui.post(() -> {
                fail(msg, "pppoe-no-conecta", detail);
                button("Volver a comprobar", true, v -> verify());
            });
        });
    }

    private void doneScreen(boolean before) { doneScreen(before, null); }

    private void doneScreen(boolean before, JSONObject r) {
        gauge = null;
        if (!alignMode) forgetKit();
        screen(0, "¡Listo! 🎉");
        add(new Draw.Done(this));
        if (alignMode) {
            Integer b4 = r != null && r.has("signal_before") && !r.isNull("signal_before") ? r.optInt("signal_before") : null;
            Integer now = r != null && r.has("signal") && !r.isNull("signal") ? r.optInt("signal") : null;
            String better = b4 != null && now != null && now > b4 ? " La señal mejoró de " + b4 + " a " + now + " dBm." : "";
            para("Tu antena quedó bien apuntada y tu internet está funcionando." + better + " " + ispName() + " recibió el aviso. ¡Gracias!");
        } else {
            para(before ? "Esta antena ya quedó instalada. ¡Disfruta tu internet!"
                    : "Tu internet ya está funcionando. " + ispName() + " recibió el aviso de tu instalación. ¡Gracias!");
        }
        button("Cerrar", true, v -> finish());
    }

    /** Botón de ayuda: crea el código de referencia y abre WhatsApp con él. */
    private void helpButton(final String reason, final String detail) {
        final String phone = kit != null ? kit.optString("support_phone", "").replaceAll("[^0-9]", "") : "";
        if (phone.isEmpty()) return;
        button("Pedir ayuda por WhatsApp", false, v -> {
            v.setEnabled(false);
            report(reason, detail + (liveSignal != null ? ". Señal " + liveSignal + " dBm" : ""), ref -> {
                v.setEnabled(true);
                String t = "Hola, necesito ayuda con mi antena. Código: " + (ref != null ? ref : (alignMode ? "alinear " : "kit ") + code);
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/" + phone + "?text=" + Uri.encode(t))));
            });
        });
    }

    static void open(Context c) { c.startActivity(new Intent(c, InstallActivity.class)); }

    static void openAlign(Context c) { c.startActivity(new Intent(c, InstallActivity.class).putExtra("align", true)); }
}
