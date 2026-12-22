package net.omnisync.asistencia;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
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
import android.provider.MediaStore;
import android.text.InputType;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * App "Omnisync Técnico": el técnico entra con su usuario, lee la MAC del WiFi
 * de la antena (o toma su foto), la enlaza y alinea, llena los datos del cliente y registra. Omnisync crea el usuario PPPoE en el User
 * Manager, el cliente y el servicio en el CRM y la antena en UISP; la app
 * escribe el PPPoE en la antena y comprueba que conecte.
 */
public class TechActivity extends Activity implements LocationListener {
    private static final int BLUE = Color.parseColor("#1f6f8b");
    private static final int DARK = Color.parseColor("#112233");
    private static final int RED = Color.parseColor("#b3261e");
    private static final int GREEN = Color.parseColor("#1e8e3e");
    private static final int BLUE2 = Color.parseColor("#14506a");
    private static final int AMBER = Color.parseColor("#a15c00");
    private static final int BG = Color.parseColor("#eef3f6");
    private static final int LINE = Color.parseColor("#d5dee6");
    private static final int MUTED = Color.parseColor("#5b6b7a");
    private static final String[] STEP_NAMES = {"Antena", "Datos del cliente", "Registrar"};
    private static final int REQ_CAMERA = 10, REQ_GALLERY = 20;
    private static final String[] KINDS = {"mac", "cedula", "recibo"};
    private static final String[] KIND_LABEL = {"Etiqueta con la MAC", "Cédula (opcional)", "Recibo de energía (opcional)"};

    private final Handler ui = new Handler(Looper.getMainLooper());
    private LinearLayout box, root;
    private SharedPreferences prefs;
    private String token;
    private JSONObject me;

    // Datos del registro en curso
    private final JSONObject client = new JSONObject();
    private int planId = -1;
    private Integer orgId = null;       // organización del CRM escogida (null = la única o ninguna)
    private JSONArray orgPlans = null;  // planes de esa organización
    private String planName = "";
    private final Map<String, String> photos = new HashMap<>();
    private String pendingKind;
    private Antenna antenna;
    private JSONObject antCfg;   // con qué IP y acceso entró: para reconectar si el WiFi del celular cambió
    private String brand, model, sectorName, wifiMac;
    private boolean macAuto;   // la imagen de la MAC es la ficha que arma la app, no una foto
    private final List<String> macs = new ArrayList<>();
    private volatile Integer signal;
    private volatile boolean linked;
    private String regId, ref, pppUser, pppPass;
    private String kitBrand;   // marca escogida al crear un kit (se conserva si hay error)

    private Bitmap techLogo;   // logo del técnico (Técnicos → Logo en su app)
    private LocationManager locations;
    private Location here;
    private volatile boolean aiming;
    private ToneGenerator tone;

    // ── Pantalla ──
    private int dp(float v) { return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()); }

    private TextView text(String s, float sp, boolean bold, int color) {
        TextView t = new TextView(this);
        t.setText(s); t.setTextSize(sp); t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setPadding(0, dp(6), 0, dp(6));
        box.addView(t);
        return t;
    }

    private TextView para(String s) { return text(s, 15, false, MUTED); }

    // ── Piezas de diseño ──
    private GradientDrawable round(int color, float r) {
        GradientDrawable g = new GradientDrawable(); g.setColor(color); g.setCornerRadius(dp(r)); return g;
    }

    private GradientDrawable grad(int a, int b, float r) {
        GradientDrawable g = new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[]{a, b});
        g.setCornerRadius(dp(r)); return g;
    }

    private LinearLayout.LayoutParams mw(int top) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(top); return lp;
    }

    /** Tarjeta blanca: lo que se agregue hasta cardClose() queda adentro. */
    private final java.util.ArrayDeque<LinearLayout> boxes = new java.util.ArrayDeque<>();
    private LinearLayout cardOpen() {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setPadding(dp(16), dp(10), dp(16), dp(14));
        GradientDrawable g = round(Color.WHITE, 16); g.setStroke(dp(1), LINE);
        c.setBackground(g);
        box.addView(c, mw(12));
        boxes.push(box);
        box = c;
        return c;
    }
    private void cardClose() { if (!boxes.isEmpty()) box = boxes.pop(); }

    /** Subtítulo de sección. */
    private TextView section(String s) {
        TextView t = text(s, 17, true, DARK);
        t.setPadding(dp(2), dp(16), 0, dp(2));
        return t;
    }

    /** Fila "icono  etiqueta / valor" para resúmenes. */
    private void row(String icon, String label, String value) {
        LinearLayout r = new LinearLayout(this);
        r.setOrientation(LinearLayout.HORIZONTAL);
        r.setGravity(Gravity.CENTER_VERTICAL);
        r.setPadding(0, dp(6), 0, dp(6));
        TextView i = new TextView(this); i.setText(icon); i.setTextSize(20); i.setGravity(Gravity.CENTER);
        i.setBackground(round(Color.parseColor("#e3f1f6"), 20));
        r.addView(i, new LinearLayout.LayoutParams(dp(40), dp(40)));
        LinearLayout tx = new LinearLayout(this); tx.setOrientation(LinearLayout.VERTICAL); tx.setPadding(dp(12), 0, 0, 0);
        TextView l = new TextView(this); l.setText(label); l.setTextSize(12); l.setTextColor(MUTED); tx.addView(l);
        TextView v = new TextView(this); v.setText(value); v.setTextSize(16); v.setTextColor(DARK); tx.addView(v);
        r.addView(tx, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        box.addView(r);
    }

    /** Opción seleccionable con forma de tarjeta (planes, marca, medio de pago). */
    private RadioButton option(RadioGroup g, String label, int id, boolean checked) {
        RadioButton rb = new RadioButton(this);
        rb.setText(label); rb.setTextSize(16); rb.setTextColor(DARK); rb.setId(id);
        rb.setPadding(dp(8), dp(12), dp(12), dp(12));
        android.graphics.drawable.StateListDrawable s = new android.graphics.drawable.StateListDrawable();
        GradientDrawable on = round(Color.parseColor("#e3f1f6"), 12); on.setStroke(dp(2), BLUE);
        GradientDrawable off = round(Color.WHITE, 12); off.setStroke(dp(1), LINE);
        s.addState(new int[]{android.R.attr.state_checked}, on);
        s.addState(new int[]{}, off);
        rb.setBackground(s);
        if (Build.VERSION.SDK_INT >= 21) rb.setButtonTintList(android.content.res.ColorStateList.valueOf(BLUE));
        RadioGroup.LayoutParams lp = new RadioGroup.LayoutParams(RadioGroup.LayoutParams.MATCH_PARENT, RadioGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        g.addView(rb, lp);
        if (checked) rb.setChecked(true);
        return rb;
    }

    /** Aviso de color (amarillo = atención, rojo = error, verde = bien). */
    private TextView banner(String s, int color, int bgColor) {
        TextView t = new TextView(this);
        t.setText(s); t.setTextSize(14); t.setTextColor(color);
        t.setPadding(dp(14), dp(12), dp(14), dp(12));
        t.setBackground(round(bgColor, 12));
        box.addView(t, mw(12));
        return t;
    }

    /** Elemento de lista con etiqueta de estado de color. */
    private void itemCard(LinearLayout parent, String title, String sub, String chip, int chipColor) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setPadding(dp(14), dp(12), dp(14), dp(12));
        GradientDrawable g = round(Color.WHITE, 14); g.setStroke(dp(1), LINE);
        c.setBackground(g);
        LinearLayout top = new LinearLayout(this); top.setOrientation(LinearLayout.HORIZONTAL); top.setGravity(Gravity.CENTER_VERTICAL);
        TextView t = new TextView(this); t.setText(title); t.setTextSize(15); t.setTypeface(Typeface.DEFAULT_BOLD); t.setTextColor(DARK);
        top.addView(t, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        if (chip != null) {
            TextView ch = new TextView(this); ch.setText(chip); ch.setTextSize(12); ch.setTypeface(Typeface.DEFAULT_BOLD); ch.setTextColor(chipColor);
            ch.setPadding(dp(10), dp(4), dp(10), dp(4));
            ch.setBackground(round(Color.argb(30, Color.red(chipColor), Color.green(chipColor), Color.blue(chipColor)), 20));
            top.addView(ch);
        }
        c.addView(top);
        if (sub != null && !sub.isEmpty()) {
            TextView s = new TextView(this); s.setText(sub); s.setTextSize(13); s.setTextColor(MUTED); s.setPadding(0, dp(4), 0, 0);
            c.addView(s);
        }
        parent.addView(c, mw(8));
    }

    /** Cuadro grande del inicio (icono + texto). */
    private LinearLayout tile(String icon, String label, String sub, int tint, boolean hero, View.OnClickListener l) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(hero ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        c.setGravity(hero ? Gravity.CENTER_VERTICAL : Gravity.START);
        c.setPadding(dp(16), dp(16), dp(16), dp(16));
        if (hero) c.setBackground(grad(BLUE, BLUE2, 18));
        else { GradientDrawable g = round(Color.WHITE, 18); g.setStroke(dp(1), LINE); c.setBackground(g); }
        if (Build.VERSION.SDK_INT >= 21) c.setElevation(dp(hero ? 4 : 1));
        TextView i = new TextView(this); i.setText(icon); i.setTextSize(hero ? 30 : 24); i.setGravity(Gravity.CENTER);
        i.setBackground(round(hero ? Color.argb(50, 255, 255, 255) : Color.argb(30, Color.red(tint), Color.green(tint), Color.blue(tint)), 28));
        c.addView(i, new LinearLayout.LayoutParams(dp(hero ? 60 : 50), dp(hero ? 60 : 50)));
        LinearLayout tx = new LinearLayout(this); tx.setOrientation(LinearLayout.VERTICAL);
        tx.setPadding(hero ? dp(14) : 0, hero ? 0 : dp(10), 0, 0);
        TextView t = new TextView(this); t.setText(label); t.setTextSize(hero ? 19 : 15); t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setTextColor(hero ? Color.WHITE : DARK); tx.addView(t);
        if (sub != null) { TextView s = new TextView(this); s.setText(sub); s.setTextSize(12); s.setTextColor(hero ? Color.parseColor("#d3eaf2") : MUTED); tx.addView(s); }
        c.addView(tx, hero ? new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1) : new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        c.setClickable(true);
        c.setOnClickListener(l);
        c.setOnTouchListener((v, e) -> {
            if (e.getAction() == android.view.MotionEvent.ACTION_DOWN) v.setAlpha(0.75f);
            else if (e.getAction() == android.view.MotionEvent.ACTION_UP || e.getAction() == android.view.MotionEvent.ACTION_CANCEL) v.setAlpha(1f);
            return false;
        });
        return c;
    }

    // ── Trabajando: bloquea botones y "atrás" mientras el servidor termina ──
    private boolean busy;
    /** Ficha que se escanea, sin decir qué se está haciendo (registros, kits y pagos). */
    private void busy(String title) {
        screen(0, title);
        busy = true;
        add(new TechDraw.Ficha(this));
        TextView st = text("Registrando…", 20, true, BLUE);
        st.setGravity(Gravity.CENTER);
        TextView n = para("No cierres la app ni regreses mientras termina.");
        n.setGravity(Gravity.CENTER);
    }

    /** Con la antena: ondas de antena y lo que va haciendo. */
    private void busy(String title, final String[] stages) {
        screen(0, title);
        busy = true;
        add(new Draw.Scan(this));
        final TextView st = text(stages[0], 18, true, BLUE);
        st.setGravity(Gravity.CENTER);
        android.widget.ProgressBar pb = new android.widget.ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        pb.setIndeterminate(true);
        if (Build.VERSION.SDK_INT >= 21) pb.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(BLUE));
        box.addView(pb, mw(10));
        TextView n = para("No cierres la app ni regreses mientras termina.");
        n.setGravity(Gravity.CENTER);
        if (stages.length > 1) {
            final int[] k = {0};
            ui.postDelayed(new Runnable() {
                @Override public void run() {
                    if (!busy || st.getParent() != box || k[0] >= stages.length - 1) return;
                    st.setText(stages[++k[0]]);
                    ui.postDelayed(this, 3500);
                }
            }, 3500);
        }
    }

    @Override
    public void onBackPressed() {
        if (busy) { Toasts.show(this, "Espera a que termine, todavía se está registrando"); return; }
        super.onBackPressed();
    }

    private TextView title(String s) {
        TextView t = text(s, 22, true, DARK);
        t.setGravity(Gravity.CENTER);
        return t;
    }

    private Button button(String s, boolean primary, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(s); b.setAllCaps(false); b.setTextSize(16); b.setTypeface(Typeface.DEFAULT_BOLD);
        GradientDrawable bg;
        if (primary) { bg = grad(BLUE, BLUE2, 14); b.setTextColor(Color.WHITE); }
        else { bg = round(Color.WHITE, 14); bg.setStroke(dp(1.5f), BLUE); b.setTextColor(BLUE); }
        b.setBackground(bg);
        if (Build.VERSION.SDK_INT >= 21) { b.setStateListAnimator(null); b.setElevation(primary ? dp(3) : 0); }
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(54));
        lp.topMargin = dp(12);
        b.setLayoutParams(lp);
        b.setOnClickListener(l);
        box.addView(b);
        return b;
    }

    private EditText field(String hint, int type, String value) {
        TextView l = new TextView(this);
        l.setText(hint); l.setTextSize(13); l.setTypeface(Typeface.DEFAULT_BOLD); l.setTextColor(MUTED);
        l.setPadding(dp(4), dp(12), 0, dp(5));
        box.addView(l);
        EditText e = new EditText(this);
        e.setInputType(type); e.setSingleLine(true); e.setTextSize(17); e.setTextColor(DARK);
        e.setPadding(dp(14), dp(13), dp(14), dp(13));
        final GradientDrawable g = round(Color.WHITE, 12);
        g.setStroke(dp(1), LINE);
        e.setBackground(g);
        e.setOnFocusChangeListener((v, f) -> g.setStroke(dp(f ? 2 : 1), f ? BLUE : LINE));
        if (value != null) e.setText(value);
        boolean secret = (type & InputType.TYPE_MASK_VARIATION) == InputType.TYPE_TEXT_VARIATION_PASSWORD;
        if (!secret) { box.addView(e, mw(0)); return e; }
        // Contraseña: oculta (setSingleLine quita el enmascarado, se pone después) y un ojo para verla
        final EditText pe = e;
        pe.setTransformationMethod(android.text.method.PasswordTransformationMethod.getInstance());
        pe.setPadding(dp(14), dp(13), dp(52), dp(13));
        android.widget.FrameLayout fr = new android.widget.FrameLayout(this);
        fr.addView(pe, new android.widget.FrameLayout.LayoutParams(-1, -2));
        final TextView eye = new TextView(this);
        eye.setText("👁"); eye.setTextSize(20); eye.setGravity(Gravity.CENTER); eye.setAlpha(0.45f);
        eye.setContentDescription("Mostrar contraseña");
        eye.setOnClickListener(v -> {
            boolean hidden = pe.getTransformationMethod() instanceof android.text.method.PasswordTransformationMethod;
            pe.setTransformationMethod(hidden ? null : android.text.method.PasswordTransformationMethod.getInstance());
            eye.setAlpha(hidden ? 1f : 0.45f);
            eye.setContentDescription(hidden ? "Ocultar contraseña" : "Mostrar contraseña");
            pe.setSelection(pe.getText().length());
        });
        fr.addView(eye, new android.widget.FrameLayout.LayoutParams(dp(48), -1, Gravity.END | Gravity.CENTER_VERTICAL));
        box.addView(fr, mw(0));
        return pe;
    }

    private void screen(int step, String t) { screen(step, t, null); }

    /** Encabezado de color con logo, título y subtítulo; abajo, los pasos del registro. */
    private void screen(int step, String t, String sub) {
        screenTitle = t;
        stopAiming();
        busy = false;
        boxes.clear();
        box = root;
        box.removeAllViews();
        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.VERTICAL);
        head.setGravity(Gravity.CENTER_HORIZONTAL);
        head.setPadding(dp(18), dp(16), dp(18), dp(18));
        head.setBackground(grad(BLUE, BLUE2, 22));
        if (Build.VERSION.SDK_INT >= 21) head.setElevation(dp(4));
        if (techLogo != null || me == null) {
            ImageView lg = new ImageView(this);
            if (techLogo != null) lg.setImageBitmap(techLogo); else lg.setImageResource(R.drawable.logo);
            lg.setAdjustViewBounds(true);
            lg.setBackground(round(Color.WHITE, 14));
            lg.setPadding(dp(10), dp(6), dp(10), dp(6));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dp(step == 0 ? 72 : 48));
            lp.bottomMargin = dp(10);
            head.addView(lg, lp);
        }
        TextView tt = new TextView(this);
        tt.setText(t); tt.setTextSize(21); tt.setTypeface(Typeface.DEFAULT_BOLD); tt.setTextColor(Color.WHITE); tt.setGravity(Gravity.CENTER);
        head.addView(tt);
        if (sub != null && !sub.isEmpty()) {
            TextView s = new TextView(this);
            s.setText(sub); s.setTextSize(14); s.setTextColor(Color.parseColor("#d3eaf2")); s.setGravity(Gravity.CENTER); s.setPadding(0, dp(2), 0, 0);
            head.addView(s);
        }
        LinearLayout.LayoutParams hp = mw(0);
        hp.bottomMargin = dp(8);
        box.addView(head, hp);
        if (step > 0) {
            box.addView(new Draw.Steps(this, 3, step));
            TextView s = text("Paso " + step + " de 3 · " + STEP_NAMES[step - 1], 13, true, BLUE);
            s.setGravity(Gravity.CENTER);
        }
    }

    private void error(TextView where, String msg) { where.setTextColor(RED); where.setText(msg); }

    private void bg(Runnable r) { new Thread(r).start(); }

    /** Texto para el técnico. Lo interno (error del servidor o de la app) va al panel con un código. */
    private String msgOf(Exception e) {
        if (e instanceof Net.ApiError && ((Net.ApiError) e).code < 500) return e.getMessage();
        if (e instanceof java.io.IOException) return "No hay internet o se cortó la conexión. Revisa los datos móviles y vuelve a intentar.";
        return "Algo no salió bien. Avísale al administrador." + codeOf("app", String.valueOf(e.getMessage()));
    }

    /** Manda el detalle técnico al panel y devuelve la línea con el código de error. */
    private String codeOf(String reason, String detail) {
        JSONObject x = new JSONObject();
        try {
            if (brand != null) x.put("brand", brand);
            if (sectorName != null) x.put("sector", sectorName);
            if (signal != null) x.put("signal", signal);
            if (!macs.isEmpty()) x.put("macs", new JSONArray(macs));
            String cl = (client.optString("first_name") + " " + client.optString("last_name")).trim();
            if (!cl.isEmpty()) x.put("client", cl);
        } catch (Exception ignored) { }
        return "\n\nCódigo de error: " + TechErrors.add(this, reason, screenTitle, detail, x);
    }

    private String antennaMsg(String reason, String detail) {
        String t;
        switch (reason) {
            case "antena-no-encontrada": t = "No encontramos la antena. Revisa que esté encendida, que el cable vaya al puerto WAN del router y que el celular esté en ese WiFi."; break;
            case "antena-acceso": t = "Encontramos la antena, pero no nos dejó entrar. Avísale al administrador."; break;
            case "escaneo": t = "La antena no pudo buscar las redes. Intenta de nuevo."; break;
            default: t = "No se pudo configurar la antena. Intenta de nuevo.";
        }
        return t + codeOf(reason, detail);
    }

    private volatile String screenTitle = "";

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().setStatusBarColor(BG);
        if (Build.VERSION.SDK_INT >= 23) getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(14), dp(16), dp(24));
        root.setBackgroundColor(BG);
        box = root;
        ScrollView sv = new ScrollView(this);
        sv.setFillViewport(true);
        sv.setBackgroundColor(BG);
        sv.addView(root);
        setContentView(sv);
        Net.fitSystemBars(sv);
        prefs = getSharedPreferences("tech", MODE_PRIVATE);
        locations = (LocationManager) getSystemService(LOCATION_SERVICE);
        techLogo = loadLogo();
        token = Safe.get(this, "token");
        if (token == null) login(null); else { TechSync.schedule(this); loadMe(); }
    }

    @Override
    protected void onDestroy() {
        stopAiming();
        try { locations.removeUpdates(this); } catch (Exception ignored) { }
        if (antenna instanceof MikroAntenna) ((MikroAntenna) antenna).close();
        super.onDestroy();
    }

    // ── Inicio de sesión ──
    private void login(String err) {
        screen(0, "Bienvenido", "Entra con el usuario que te dio el administrador");
        cardOpen();
        final EditText user = field("Usuario", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD, prefs.getString("user", ""));
        final EditText pass = field("Contraseña", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD, null);
        cardClose();
        final TextView msg = para("");
        if (err != null) error(msg, err);
        button("Entrar", true, v -> {
            final String u = user.getText().toString().trim().toLowerCase(Locale.ROOT), p = pass.getText().toString();
            if (u.isEmpty() || p.isEmpty()) { error(msg, "Escribe usuario y contraseña"); return; }
            msg.setTextColor(Color.DKGRAY); msg.setText("Entrando…");
            bg(() -> {
                try {
                    JSONObject b = new JSONObject().put("username", u).put("password", p);
                    JSONObject r = Net.tech("POST", "/login", b, null, 20000);
                    token = r.optString("token");
                    Safe.clear(this);   // que no quede nada de otro técnico
                    Safe.put(this, "token", token);
                    prefs.edit().putString("user", u).apply();
                    TechSync.schedule(this);
                    ui.post(this::loadMe);
                } catch (Exception e) {
                    final String m = msgOf(e);
                    ui.post(() -> error(msg, m));
                }
            });
        });
    }

    private void logout() {
        endSession(null);
    }

    /** Sale y borra del celular la sesión, los sectores y las claves. */
    private void endSession(String why) {
        Safe.clear(this);
        TechSync.cancel(this);
        token = null; me = null;
        login(why);
    }

    /** Guarda cifrado lo que bajó; si cambió algún sector, lo dice. */
    private void saveMe(JSONObject r) {
        final List<String> ch = TechSync.save(this, r);
        if (!ch.isEmpty()) ui.post(() -> Toasts.show(this, "Sectores actualizados: " + TechSync.text(ch)));
    }

    private void loadMe() {
        screen(0, "Cargando…");
        bg(() -> {
            try {
                JSONObject r = Net.tech("GET", "/me", null, token, 30000);
                saveMe(r);
                TechErrors.flush(this);
                syncLogo(r.isNull("logo_url") ? null : r.optString("logo_url", null));
                ui.post(() -> { me = r; home(); });
            } catch (Net.ApiError e) {
                final String m = msgOf(e);
                ui.post(() -> { if (e.code == 401) endSession(m); else homeOffline(m); });
            } catch (Exception e) {
                final String m = msgOf(e);
                ui.post(() -> homeOffline(m));
            }
        });
    }

    // ── Logo del técnico ──
    private java.io.File logoFile() { return new java.io.File(getFilesDir(), "logo-tecnico.img"); }

    private Bitmap loadLogo() {
        java.io.File f = logoFile();
        if (!f.exists()) return null;
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(f.getPath(), o);
        int sample = 1;
        while (Math.max(o.outWidth, o.outHeight) / (sample * 2) >= 800) sample *= 2;
        BitmapFactory.Options o2 = new BitmapFactory.Options();
        o2.inSampleSize = sample;
        return BitmapFactory.decodeFile(f.getPath(), o2);
    }

    /** Descarga el logo si cambió (corre en segundo plano). null = sin logo propio. */
    private void syncLogo(String url) {
        String have = prefs.getString("logo_url", null);
        if (url == null) {
            if (have != null || logoFile().exists()) {
                //noinspection ResultOfMethodCallIgnored
                logoFile().delete();
                prefs.edit().remove("logo_url").apply();
                ui.post(() -> techLogo = null);
            }
            return;
        }
        if (url.equals(have) && logoFile().exists()) return;
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(Net.SERVER + url).openConnection();
            c.setConnectTimeout(15000); c.setReadTimeout(20000);
            if (c.getResponseCode() != 200) { c.disconnect(); return; }
            byte[] data = Net.readAll(c.getInputStream());
            c.disconnect();
            if (data.length < 100 || data.length > 1024 * 1024 || BitmapFactory.decodeByteArray(data, 0, data.length) == null) return;
            java.io.FileOutputStream out = new java.io.FileOutputStream(logoFile());
            out.write(data); out.close();
            prefs.edit().putString("logo_url", url).apply();
            final Bitmap b = loadLogo();
            ui.post(() -> techLogo = b);
        } catch (Exception ignored) { }
    }

    /** Sin internet: se puede seguir con la última configuración guardada. */
    private void homeOffline(String m) {
        String saved = Safe.get(this, "me");
        if (saved != null) {
            try { me = new JSONObject(saved); home(); Toasts.show(this, m); return; } catch (Exception ignored) { }
        }
        screen(0, "Sin conexión");
        para(m);
        button("Intentar de nuevo", true, v -> loadMe());
    }

    // ── Inicio ──
    private void home() {
        if (Build.VERSION.SDK_INT >= 33 && !prefs.getBoolean("asked_notif", false)
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            prefs.edit().putBoolean("asked_notif", true).apply();
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 6);
        }
        screen(0, "Hola, " + me.optString("name").trim().split("\\s+")[0] + " 👋", me.optString("isp"));
        JSONArray miss = me.optJSONArray("missing");
        if (miss != null && miss.length() > 0) {
            // El detalle (User Manager, rangos, planes) es interno: lo ve el admin en el panel.
            banner("⚠️ Tu cuenta todavía no está lista para registrar clientes. Avísale al administrador.", AMBER, Color.parseColor("#fff4de"));
        }
        LinearLayout hero = tile("📡", "Registrar cliente nuevo", "Antena, datos y listo", BLUE, true, v -> { resetDraft(); pickOrg(false); });
        box.addView(hero, mw(14));
        // Cuadros de 2 en 2 según los permisos
        List<View> tiles = new ArrayList<>();
        if (me.optBoolean("can_kits")) {
            tiles.add(tile("📦", "Crear kit", "El cliente instala solo", Color.parseColor("#7b4ce0"), false, v -> { resetDraft(); pickOrg(true); }));
            tiles.add(tile("📋", "Mis kits", "Cómo va cada uno", Color.parseColor("#7b4ce0"), false, v -> myKits()));
        }
        if (me.optBoolean("can_payments")) {
            tiles.add(tile("💵", "Registrar pago", "Entra directo al sistema", GREEN, false, v -> payFind(null)));
            tiles.add(tile("📊", "Mis pagos", "Hoy, semana y mes", GREEN, false, v -> myPayments(null)));
        }
        for (int i = 0; i < tiles.size(); i += 2) {
            LinearLayout r = new LinearLayout(this);
            r.setOrientation(LinearLayout.HORIZONTAL);
            for (int j = i; j < i + 2; j++) {
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1);
                if (j > i) lp.leftMargin = dp(10);
                if (j < tiles.size()) r.addView(tiles.get(j), lp); else r.addView(new View(this), lp);
            }
            box.addView(r, mw(10));
        }
        final TextView list = section("Tus últimos registros");
        final LinearLayout items = new LinearLayout(this);
        items.setOrientation(LinearLayout.VERTICAL);
        box.addView(items);
        final TextView wait = para("Cargando…");
        bg(() -> {
            try {
                final JSONArray arr = Net.tech("GET", "/registrations", null, token, 20000).optJSONArray("items");
                ui.post(() -> {
                    wait.setText("");
                    if (arr == null || arr.length() == 0) { wait.setText("Todavía no has registrado clientes. ¡Empieza con el botón de arriba!"); return; }
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject o = arr.optJSONObject(i);
                        String st = o.optString("status");
                        String chip = "online".equals(st) ? "✓ Conectado" : "pending".equals(st) ? "Esperando conexión" : "error".equals(st) ? "Incompleto" : "…";
                        int col = "online".equals(st) ? GREEN : "pending".equals(st) ? AMBER : "error".equals(st) ? RED : MUTED;
                        String at = o.optString("created_at");
                        itemCard(items, o.optString("first_name") + " " + o.optString("last_name"),
                                o.optString("plan_name") + "  ·  " + o.optString("ref") + "  ·  " + at.replace('T', ' ').substring(0, Math.min(16, at.length())),
                                chip, col);
                    }
                });
            } catch (Exception e) {
                ui.post(() -> wait.setText("No se pudieron cargar tus registros"));
            }
        });
        TextView out = text("Cerrar sesión", 15, true, BLUE);
        out.setGravity(Gravity.CENTER);
        out.setPadding(0, dp(22), 0, dp(8));
        out.setOnClickListener(v -> logout());
        refreshMe();
    }

    /** Vuelve a leer los permisos del técnico; si cambió algo (p. ej. le quitaron pagos), redibuja el inicio. */
    private long lastRefresh = 0;
    private void refreshMe() {
        if (System.currentTimeMillis() - lastRefresh < 15000) return;
        lastRefresh = System.currentTimeMillis();
        bg(() -> {
            try {
                final JSONObject r = Net.tech("GET", "/me", null, token, 20000);
                saveMe(r);
                TechErrors.flush(this);
                final boolean changed = r.optBoolean("can_payments") != me.optBoolean("can_payments")
                        || r.optBoolean("can_kits") != me.optBoolean("can_kits")
                        || !r.optString("name").equals(me.optString("name"));
                ui.post(() -> { me = r; if (changed && box.getChildCount() > 0) home(); });
            } catch (Net.ApiError e) {
                if (e.code == 401) { final String m = e.getMessage(); ui.post(() -> endSession(m)); }
            } catch (Exception ignored) { }
        });
    }

    /** Si el servidor dice que ya no tiene permiso de pagos, vuelve al inicio sin el botón. */
    private boolean payDenied(Exception e) {
        if (!(e instanceof Net.ApiError) || ((Net.ApiError) e).code != 403) return false;
        try { me.put("can_payments", false); } catch (Exception ignored) { }
        final String m = e.getMessage();
        ui.post(() -> { home(); Toasts.show(this, m); });
        return true;
    }

    private void resetDraft() {
        try {
            JSONArray n = client.names();
            for (int i = 0; n != null && i < n.length(); i++) client.remove(n.optString(i));
        } catch (Exception ignored) { }
        planId = -1; planName = ""; photos.clear(); orgId = null; orgPlans = null;
        if (antenna instanceof MikroAntenna) ((MikroAntenna) antenna).close();
        antenna = null; antCfg = null; brand = null; model = null; sectorName = null; macs.clear(); signal = null; linked = false;
        wifiMac = null; macAuto = false; regId = null; ref = null; pppUser = null; pppPass = null; kitBrand = null;
    }

    // ── 1. Datos del cliente ──
    private void form(String err) {
        screen(2, "Datos del cliente");
        startLocation();
        section("👤 Cliente");
        cardOpen();
        final EditText first = field("Nombres", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS, client.optString("first_name", null));
        final EditText last = field("Apellidos", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS, client.optString("last_name", null));
        final EditText ced = field("Cédula", InputType.TYPE_CLASS_NUMBER, client.optString("cedula", null));
        cardClose();
        section("📱 Contacto y dirección");
        cardOpen();
        final EditText phone = field("Celular", InputType.TYPE_CLASS_PHONE, client.optString("phone", null));
        final EditText mail = field("Correo", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS, client.optString("email", null));
        final EditText addr = field("Dirección o vereda", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES, client.optString("address", null));
        final EditText city = field("Municipio", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS, client.optString("city", null));
        cardClose();
        section("📶 Plan");
        final RadioGroup rg = planOptions(planId);
        final TextView gps = banner(here != null ? gpsText() : "📍 Buscando ubicación GPS…", BLUE, Color.parseColor("#e3f1f6"));
        gpsLabel = gps;
        final TextView msg = para("");
        if (err != null) error(msg, err);
        final Runnable keep = () -> {
            try {
                client.put("first_name", first.getText().toString().trim());
                client.put("last_name", last.getText().toString().trim());
                client.put("cedula", ced.getText().toString().replaceAll("[^0-9]", ""));
                client.put("phone", phone.getText().toString().trim());
                client.put("email", mail.getText().toString().trim());
                client.put("address", addr.getText().toString().trim());
                client.put("city", city.getText().toString().trim());
            } catch (Exception ignored) { }
            int pick = rg.getCheckedRadioButtonId();
            if (pick != -1) planId = pick;
        };
        button("Siguiente", true, v -> {
            keep.run();
            if (client.optString("first_name").isEmpty() || client.optString("last_name").isEmpty()) { error(msg, "Faltan nombres y apellidos"); return; }
            if (client.optString("cedula").length() < 5) { error(msg, "Revisa la cédula"); return; }
            if (client.optString("phone").replaceAll("[^0-9]", "").length() < 7) { error(msg, "Revisa el celular"); return; }
            if (!client.optString("email").matches("[^@\\s]+@[^@\\s]+\\.[A-Za-z]{2,}")) { error(msg, "Escribe un correo válido (ej. nombre@gmail.com)"); return; }
            int sel = rg.getCheckedRadioButtonId();
            if (sel == -1) { error(msg, "Escoge el plan"); return; }
            planId = sel;
            RadioButton rb = rg.findViewById(sel);
            planName = rb != null ? rb.getText().toString() : "";
            photosScreen(false);
        });
        button("Volver a la antena", false, v -> { keep.run(); if (antenna != null) antennaInfo(); else antennaScreen(); });
        button("Cancelar el registro", false, v -> home());
    }

    /** Planes de la organización escogida, como tarjetas seleccionables. */
    private RadioGroup planOptions(int selected) {
        final RadioGroup rg = new RadioGroup(this);
        JSONArray plans = orgPlans != null ? orgPlans : me.optJSONArray("plans");
        for (int i = 0; plans != null && i < plans.length(); i++) {
            JSONObject p = plans.optJSONObject(i);
            String extra = !p.isNull("price") ? "  ·  $" + String.format(Locale.ROOT, "%,.0f", p.optDouble("price")).replace(',', '.') : "";
            option(rg, p.optString("name") + extra, p.optInt("id"), p.optInt("id") == selected);
        }
        box.addView(rg);
        return rg;
    }

    // ── Organización (si el técnico instala en varias) ──
    private void pickOrg(final boolean kit) {
        JSONArray orgs = me.optJSONArray("orgs");
        if (orgs == null || orgs.length() <= 1) {
            JSONObject o = orgs != null && orgs.length() == 1 ? orgs.optJSONObject(0) : null;
            orgId = o != null && !o.isNull("id") ? o.optInt("id") : null;
            orgPlans = o != null ? o.optJSONArray("plans") : null;
            if (kit) kitForm(null); else antennaScreen();
            return;
        }
        screen(0, "¿Para qué empresa?");
        para("Escoge dónde va a quedar el cliente. Cada una tiene sus planes.");
        for (int i = 0; i < orgs.length(); i++) {
            final JSONObject o = orgs.optJSONObject(i);
            button(o.optString("name"), true, v -> {
                orgId = o.isNull("id") ? null : o.optInt("id");
                orgPlans = o.optJSONArray("plans");
                if (kit) kitForm(null); else antennaScreen();
            });
        }
        button("Cancelar", false, v -> home());
    }

    // ── Kit para que el cliente instale solo ──
    private void kitForm(String err) {
        screen(0, "Kit para un cliente", "El cliente instala la antena solo con la app");
        banner("📦 Se crea el cliente con su plan y te doy un código. El cliente instala con la app y el código; al conectar se registra la antena sola.",
                BLUE, Color.parseColor("#e3f1f6"));
        section("👤 Cliente");
        cardOpen();
        final EditText first = field("Nombres", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS, client.optString("first_name", null));
        final EditText last = field("Apellidos", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS, client.optString("last_name", null));
        final EditText ced = field("Cédula", InputType.TYPE_CLASS_NUMBER, client.optString("cedula", null));
        cardClose();
        section("📱 Contacto y dirección");
        cardOpen();
        final EditText phone = field("Celular (WhatsApp)", InputType.TYPE_CLASS_PHONE, client.optString("phone", null));
        final EditText mail = field("Correo", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS, client.optString("email", null));
        final EditText addr = field("Dirección o vereda", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES, client.optString("address", null));
        final EditText city = field("Municipio", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS, client.optString("city", null));
        cardClose();
        section("📶 Plan");
        final RadioGroup rg = planOptions(planId);
        section("📡 Antena del kit");
        final RadioGroup br = new RadioGroup(this);
        option(br, "Ubiquiti", 1, !"mikrotik".equals(kitBrand));
        option(br, "MikroTik", 2, "mikrotik".equals(kitBrand));
        box.addView(br);
        final TextView msg = para("");
        if (err != null) error(msg, err);
        final Button[] go = new Button[1];
        go[0] = button("Crear kit", true, v -> {
            try {
                client.put("first_name", first.getText().toString().trim());
                client.put("last_name", last.getText().toString().trim());
                client.put("cedula", ced.getText().toString().replaceAll("[^0-9]", ""));
                client.put("phone", phone.getText().toString().trim());
                client.put("email", mail.getText().toString().trim());
                client.put("address", addr.getText().toString().trim());
                client.put("city", city.getText().toString().trim());
            } catch (Exception ignored) { }
            if (client.optString("first_name").isEmpty() || client.optString("last_name").isEmpty()) { error(msg, "Faltan nombres y apellidos"); return; }
            if (client.optString("cedula").length() < 5) { error(msg, "Revisa la cédula"); return; }
            if (client.optString("phone").replaceAll("[^0-9]", "").length() < 7) { error(msg, "Revisa el celular"); return; }
            if (!client.optString("email").matches("[^@\\s]+@[^@\\s]+\\.[A-Za-z]{2,}")) { error(msg, "Escribe un correo válido (ej. nombre@gmail.com)"); return; }
            if (client.optString("address").isEmpty()) { error(msg, "Falta la dirección (sirve si hay que recoger el equipo)"); return; }
            final int sel = rg.getCheckedRadioButtonId();
            if (sel == -1) { error(msg, "Escoge el plan"); return; }
            final String brandSel = br.getCheckedRadioButtonId() == 2 ? "mikrotik" : "ubiquiti";
            planId = sel; kitBrand = brandSel;
            busy("Creando el kit");
            bg(() -> {
                try {
                    JSONObject b = new JSONObject().put("client", client).put("plan_id", sel).put("brand", brandSel);
                    if (orgId != null) b.put("org_id", orgId);
                    final JSONObject r = Net.tech("POST", "/kits", b, token, 120000);
                    ui.post(() -> kitDone(r));
                } catch (Exception e) {
                    final String m = msgOf(e);
                    ui.post(() -> kitForm(m));
                }
            });
        });
        button("Cancelar", false, v -> home());
    }

    private String kitText(JSONObject r) {
        String code = r.optString("code");
        return "Hola " + r.optString("client") + ", este es el código para instalar tu internet"
                + (r.optString("isp").isEmpty() ? "" : " de " + r.optString("isp")) + ": *" + code + "*\n\n"
                + "1. Descarga la app: " + Net.SERVER + "/descargas/cambio-clave-wifi.apk\n"
                + "2. Abre \"Instalar mi antena\" y escribe el código, o abre: " + Net.SERVER + "/kit/" + code + "\n"
                + "3. La app te pide la ubicación (enciende el GPS) y te guía para apuntar la antena.";
    }

    private void kitDone(final JSONObject r) {
        screen(0, r.optBoolean("ok") ? "Kit creado ✅" : "Kit creado", "Para " + r.optString("client"));
        cardOpen();
        TextView cl = para("Código del kit");
        cl.setGravity(Gravity.CENTER);
        TextView c = text(r.optString("code"), 36, true, BLUE);
        c.setGravity(Gravity.CENTER);
        c.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        c.setLetterSpacing(0.15f);
        c.setTextIsSelectable(true);
        cardClose();
        para(r.optBoolean("ok") ? "Entrégale la antena y mándale este código. Cuando instale y conecte, te llega el aviso."
                : "El código ya sirve, pero el administrador debe revisar algo del registro (ref. " + r.optString("ref") + ").");
        final String text = kitText(r);
        final String ph = r.optString("phone").replaceAll("[^0-9]", "");
        final String wa = ph.length() == 10 && ph.startsWith("3") ? "57" + ph : ph;
        if (!wa.isEmpty()) button("Enviar al cliente por WhatsApp", true, v -> {
            try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/" + wa + "?text=" + Uri.encode(text)))); }
            catch (Exception e) { share(text, null, true); }
        });
        button("Compartir de otra forma", false, v -> share(text, null, false));
        button("Volver al inicio", false, v -> home());
    }

    // ── Mis kits: cómo va cada uno ──
    private void myKits() {
        screen(0, "Mis kits");
        final TextView msg = para("Cargando…");
        final LinearLayout items = new LinearLayout(this);
        items.setOrientation(LinearLayout.VERTICAL);
        box.addView(items);
        button("Actualizar", false, v -> myKits());
        button("Volver al inicio", false, v -> home());
        bg(() -> {
            try {
                final JSONArray arr = Net.tech("GET", "/kits", null, token, 20000).optJSONArray("items");
                ui.post(() -> {
                    if (arr == null || arr.length() == 0) { msg.setText("Todavía no tienes kits asignados."); return; }
                    msg.setText("Los últimos " + arr.length() + " kits a tu nombre:");
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject k = arr.optJSONObject(i);
                        String st = k.optString("status");
                        String label = "done".equals(st) ? "✓ Instalado"
                                : "installing".equals(st) ? "Instalando" + (k.isNull("step") ? "" : " · " + stepName(k.optString("step")))
                                : "assigned".equals(st) ? "Entregado" : "Sin activar";
                        int col = "done".equals(st) ? GREEN : "installing".equals(st) ? BLUE : "assigned".equals(st) ? AMBER : MUTED;
                        StringBuilder sb = new StringBuilder();
                        sb.append("Código ").append(k.optString("code"));
                        if (!k.isNull("sector")) sb.append("\nSector ").append(k.optString("sector"));
                        if (!k.isNull("signal")) sb.append("  ·  Señal ").append(k.optInt("signal")).append(" dBm");
                        if ("done".equals(st)) sb.append(k.optBoolean("located") ? "  ·  📍 con ubicación" : "  ·  ⚠️ sin ubicación");
                        if (!k.optString("plan").isEmpty()) sb.append("\n").append(k.optString("plan"));
                        String when = "done".equals(st) ? k.optString("done_at") : k.optString("created_at");
                        if (when.length() >= 16) sb.append("  ·  ").append(when.replace('T', ' ').substring(0, 16));
                        if (k.optBoolean("issue")) sb.append("\n⚠️ El administrador debe revisar el registro");
                        itemCard(items, k.optString("client", "Sin cliente"), sb.toString(), label, col);
                    }
                });
            } catch (Exception e) {
                final String m = msgOf(e);
                ui.post(() -> error(msg, m));
            }
        });
    }

    private static String stepName(String s) {
        switch (s) {
            case "bienvenida": return "montando la antena";
            case "configurando": return "configurando";
            case "comprobando": return "comprobando internet";
            default: return s.replace('-', ' ');
        }
    }

    private TextView gpsLabel;

    private String gpsText() {
        return String.format(Locale.ROOT, "📍 Ubicación: %.5f, %.5f (±%.0f m)", here.getLatitude(), here.getLongitude(), here.getAccuracy());
    }

    private void startLocation() {
        if (Build.VERSION.SDK_INT >= 23 && checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{android.Manifest.permission.ACCESS_FINE_LOCATION, android.Manifest.permission.ACCESS_COARSE_LOCATION}, 5);
        } else listenLocation();
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] p, int[] r) {
        if (req == 5 && r.length > 0 && r[0] == PackageManager.PERMISSION_GRANTED) listenLocation();
        else if (req == 5 && gpsLabel != null) gpsLabel.setText("Sin permiso de ubicación: el cliente queda sin GPS.");
    }

    @SuppressWarnings("MissingPermission")
    private void listenLocation() {
        try {
            for (String prov : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
                if (!locations.isProviderEnabled(prov)) continue;
                Location l = locations.getLastKnownLocation(prov);
                if (l != null && (here == null || l.getAccuracy() < here.getAccuracy())) here = l;
                locations.requestLocationUpdates(prov, 3000, 1, this);
            }
        } catch (Exception ignored) { }
        if (here != null && gpsLabel != null) gpsLabel.setText(gpsText());
    }

    @Override public void onLocationChanged(Location l) {
        if (here == null || l.getAccuracy() <= here.getAccuracy() || l.getTime() - here.getTime() > 60000) here = l;
        if (gpsLabel != null && gpsLabel.getParent() == box) gpsLabel.setText(gpsText());
    }
    @Override public void onStatusChanged(String p, int s, Bundle b) { }
    @Override public void onProviderEnabled(String p) { }
    @Override public void onProviderDisabled(String p) { }

    // ── Fotos: la MAC de primera (con la antena arriba ya no se alcanza); cédula y recibo después de los datos ──
    private boolean macPhotos = true;
    private void photosScreen(final boolean mac) {
        macPhotos = mac;
        screen(mac ? 1 : 2, mac ? "Foto de la antena" : "Fotos del cliente");
        para(mac ? "Toma la foto de la etiqueta donde se vea la MAC del WiFi (WLAN), bien enfocada y con luz."
                : "Son opcionales: puedes seguir sin ellas.");
        for (int i = mac ? 0 : 1; i < (mac ? 1 : KINDS.length); i++) {
            final String kind = KINDS[i];
            boolean has = photos.containsKey(kind) && !(mac && macAuto);
            TextView t = text((has ? "✅ " : "• ") + KIND_LABEL[i], 16, true, has ? GREEN : DARK);
            t.setPadding(0, dp(14), 0, 0);
            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            box.addView(row);
            LinearLayout keep = box;
            box = row;
            Button cam = button(has ? "Repetir foto" : "Tomar foto", !has, v -> takePhoto(kind));
            Button gal = button("Galería", false, v -> pickPhoto(kind));
            box = keep;
            LinearLayout.LayoutParams a = new LinearLayout.LayoutParams(0, dp(48), 2f), b = new LinearLayout.LayoutParams(0, dp(48), 1f);
            a.topMargin = b.topMargin = dp(6); b.leftMargin = dp(8);
            cam.setLayoutParams(a); gal.setLayoutParams(b);
        }
        final TextView msg = para("");
        button(mac ? "Siguiente: datos del cliente" : "Siguiente: revisar", true, v -> {
            if (!photos.containsKey("mac")) { error(msg, "Falta la foto de la etiqueta con la MAC"); return; }
            if (mac) form(null); else confirmScreen();
        });
        if (mac) button("Atrás", false, v -> { if (antenna != null) antennaInfo(); else antennaScreen(); });
        else button("Atrás", false, v -> form(null));
    }

    private void takePhoto(String kind) {
        pendingKind = kind;
        Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        Uri out = TechFiles.uri(this, kind + ".jpg");
        i.putExtra(MediaStore.EXTRA_OUTPUT, out);
        i.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try { startActivityForResult(i, REQ_CAMERA); }
        catch (Exception e) { Toasts.show(this, "No se encontró la cámara: usa Galería"); }
    }

    private void pickPhoto(String kind) {
        pendingKind = kind;
        Intent i = new Intent(Intent.ACTION_GET_CONTENT).setType("image/*").addCategory(Intent.CATEGORY_OPENABLE);
        try { startActivityForResult(Intent.createChooser(i, "Escoge la foto"), REQ_GALLERY); }
        catch (Exception e) { Toasts.show(this, "No se pudo abrir la galería"); }
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (res != RESULT_OK || pendingKind == null) return;
        final String kind = pendingKind;
        final Uri src = req == REQ_CAMERA ? Uri.fromFile(TechFiles.file(this, kind + ".jpg")) : (data != null ? data.getData() : null);
        if (src == null) return;
        bg(() -> {
            String b64 = shrink(src);
            ui.post(() -> {
                if (b64 == null) { Toasts.show(this, "No se pudo leer la foto, inténtalo de nuevo"); return; }
                photos.put(kind, b64);
                if ("mac".equals(kind)) macAuto = false;
                photosScreen(macPhotos);
            });
        });
    }

    /** Foto a máximo 1600 px, JPEG 82 %, en base64 (unos 300–600 KB). */
    private String shrink(Uri src) {
        try {
            BitmapFactory.Options o = new BitmapFactory.Options();
            o.inJustDecodeBounds = true;
            InputStream in = getContentResolver().openInputStream(src);
            BitmapFactory.decodeStream(in, null, o);
            if (in != null) in.close();
            int max = Math.max(o.outWidth, o.outHeight), sample = 1;
            while (max / (sample * 2) >= 1600) sample *= 2;
            BitmapFactory.Options o2 = new BitmapFactory.Options();
            o2.inSampleSize = sample;
            in = getContentResolver().openInputStream(src);
            Bitmap bm = BitmapFactory.decodeStream(in, null, o2);
            if (in != null) in.close();
            if (bm == null) return null;
            int big = Math.max(bm.getWidth(), bm.getHeight());
            if (big > 1600) {
                float k = 1600f / big;
                bm = Bitmap.createScaledBitmap(bm, Math.round(bm.getWidth() * k), Math.round(bm.getHeight() * k), true);
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            bm.compress(Bitmap.CompressFormat.JPEG, 82, out);
            return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
        } catch (Exception e) {
            return null;
        }
    }

    // ── 3. Antena ──
    private void antennaScreen() {
        screen(1, "La antena");
        startLocation();
        add(new Draw.Wifi(this));
        para("Conecta la antena a un router (o al punto de acceso) y conecta el celular a ese WiFi. "
                + "Si dice \"Esta red no tiene internet\", elige \"Mantener conexión\": los datos móviles siguen funcionando para registrar.");
        final TextView msg = para("");
        button("Buscar la antena", true, v -> findAntenna(msg));
        button("Registrar sin leer la antena", false, v -> {
            if (antenna instanceof MikroAntenna) ((MikroAntenna) antenna).close();
            antenna = null; antCfg = null; brand = null; model = null; sectorName = null; macs.clear(); signal = null; linked = false;
            wifiMac = null;
            if (macAuto) { photos.remove("mac"); macAuto = false; }
            photosScreen(true);
        });
        button("Cancelar", false, v -> home());
    }

    private void add(View v) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8); lp.bottomMargin = dp(8);
        box.addView(v, lp);
    }

    /** Candidatos: los de Ajustes, los de fábrica y la puerta de enlace del WiFi. */
    private List<JSONObject> candidates() {
        List<JSONObject> out = new ArrayList<>();
        JSONArray a = me.optJSONArray("antennas");
        for (int i = 0; a != null && i < a.length(); i++) out.add(a.optJSONObject(i));
        String gw = Net.gateway(this);
        try {
            out.add(new JSONObject().put("brand", "ubiquiti").put("ip", "192.168.1.20").put("user", "ubnt").put("pass", "ubnt"));
            out.add(new JSONObject().put("brand", "mikrotik").put("ip", "192.168.88.1").put("user", "admin").put("pass", "").put("api_port", 8728));
            if (gw != null && !gw.equals("192.168.1.20") && !gw.equals("192.168.88.1")) {
                for (int i = 0; a != null && i < a.length(); i++) {
                    JSONObject c = new JSONObject(a.optJSONObject(i).toString());
                    out.add(c.put("ip", gw));
                }
                out.add(new JSONObject().put("brand", "ubiquiti").put("ip", gw).put("user", "ubnt").put("pass", "ubnt"));
                out.add(new JSONObject().put("brand", "mikrotik").put("ip", gw).put("user", "admin").put("pass", "").put("api_port", 8728));
            }
        } catch (Exception ignored) { }
        return out;
    }

    private Antenna makeAntenna(JSONObject a) {
        Network wifi = Net.wifiNetwork(this);
        return "mikrotik".equals(a.optString("brand"))
                ? new MikroAntenna(wifi, a.optString("ip"), a.optInt("api_port", 8728), a.optString("user"), a.optString("pass"))
                : new AirOsAntenna(wifi, a.optString("ip"), a.optString("user"), a.optString("pass"));
    }

    /** Vuelve a entrar a la antena: mientras se llenan los datos el celular pudo cambiar de red. */
    private void reconnect() throws Exception {
        if (antCfg == null) { antenna.login(); return; }
        Antenna n = makeAntenna(antCfg);
        n.login();
        if (antenna instanceof MikroAntenna) ((MikroAntenna) antenna).close();
        antenna = n;
    }

    private void findAntenna(final TextView msg) {
        msg.setTextColor(Color.DKGRAY);
        if (Net.gateway(this) == null) { error(msg, "El celular no está en un WiFi. Conéctalo al WiFi del router de la antena."); return; }
        msg.setText("Buscando la antena… (hasta 1 minuto)");
        final List<JSONObject> list = candidates();
        bg(() -> {
            StringBuilder tried = new StringBuilder();
            String reason = "antena-no-encontrada";
            int own = me.optJSONArray("antennas") != null ? me.optJSONArray("antennas").length() : 0, n = 0;
            Antenna ant = null;
            String br = null;
            for (JSONObject a : list) {
                n++;
                if (a == null) continue;
                boolean mk = "mikrotik".equals(a.optString("brand"));
                Antenna c = makeAntenna(a);
                try { c.login(); ant = c; antCfg = a; br = mk ? "mikrotik" : "ubiquiti"; break; }
                catch (Exception e) {
                    if (c instanceof MikroAntenna) ((MikroAntenna) c).close();
                    // Respondió en una de sus IP pero no dejó entrar (clave o API apagada)
                    if (n <= own && e instanceof Antenna.Fail && ((Antenna.Fail) e).reason.equals("antena-acceso")) reason = "antena-acceso";
                    tried.append(mk ? "MikroTik " : "Ubiquiti ").append(a.optString("ip")).append(": ").append(e.getMessage()).append("\n");
                }
            }
            if (ant == null) {
                final String t = antennaMsg(reason, (own == 0 ? "El técnico no tiene datos de antena en el panel.\n" : "") + tried.toString().trim());
                ui.post(() -> error(msg, t));
                return;
            }
            antenna = ant; brand = br;
            macs.clear(); wifiMac = null; model = null;
            if (macAuto) { photos.remove("mac"); macAuto = false; }
            try {
                Antenna.Identity id = ant.identity();
                macs.addAll(id.macs);
                wifiMac = id.wifiMac;
                model = id.model;
            } catch (Exception ignored) { }
            readLink();
            fichaMac();
            ui.post(this::antennaInfo);
        });
    }

    private void readLink() {
        try {
            Antenna.Link l = antenna.link();
            linked = l.connected;
            signal = l.connected ? l.signal : null;
            JSONObject s = l.connected ? sectorBySsid(l.ssid) : null;
            sectorName = s != null ? s.optString("name") : (l.connected ? l.ssid : null);
        } catch (Exception e) {
            linked = false; signal = null;
        }
    }

    private JSONObject sectorBySsid(String ssid) {
        JSONArray s = me.optJSONArray("sectors");
        for (int i = 0; s != null && ssid != null && i < s.length(); i++) {
            JSONObject o = s.optJSONObject(i);
            if (o != null && ssid.equals(o.optString("ssid"))) return o;
        }
        return null;
    }

    /** A los datos del cliente; si no hay MAC leída ni foto, primero la foto. */
    private void toForm() { if (photos.containsKey("mac")) form(null); else photosScreen(true); }

    /** Ficha en imagen con la MAC del WiFi leída de la antena: reemplaza la foto de la etiqueta. */
    private void fichaMac() {
        if (wifiMac == null || (photos.containsKey("mac") && !macAuto)) return;
        List<String[]> f = new ArrayList<>();
        f.add(new String[]{"MAC del WiFi (WLAN)", wifiMac});
        f.add(new String[]{"Equipo", ("mikrotik".equals(brand) ? "MikroTik" : "Ubiquiti") + (model != null ? " " + model : "")});
        String cl = (client.optString("first_name") + " " + client.optString("last_name")).trim();
        if (!cl.isEmpty()) f.add(new String[]{"Cliente", cl});
        if (sectorName != null) f.add(new String[]{"Red", sectorName + (signal != null ? "  ·  " + signal + " dBm" : "")});
        f.add(new String[]{"Técnico", me.optString("name")});
        f.add(new String[]{"Fecha", new java.text.SimpleDateFormat("dd/MM/yyyy h:mm a", new Locale("es", "CO")).format(new java.util.Date())});
        int w = 1000, h = 190 + f.size() * 120;
        Bitmap b = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        android.graphics.Canvas c = new android.graphics.Canvas(b);
        c.drawColor(Color.WHITE);
        android.graphics.Paint p = new android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG);
        p.setColor(BLUE2); c.drawRect(0, 0, w, 130, p);
        p.setColor(Color.WHITE); p.setTextSize(48); p.setTypeface(Typeface.DEFAULT_BOLD);
        c.drawText("Datos leídos de la antena", 50, 82, p);
        int y = 190;
        for (int i = 0; i < f.size(); i++) {
            p.setTypeface(Typeface.DEFAULT); p.setColor(MUTED); p.setTextSize(30);
            c.drawText(f.get(i)[0], 50, y, p);
            p.setTypeface(i == 0 ? Typeface.create(Typeface.MONOSPACE, Typeface.BOLD) : Typeface.DEFAULT_BOLD);
            p.setColor(DARK); p.setTextSize(i == 0 ? 62 : 42);
            while (p.measureText(f.get(i)[1]) > w - 100 && p.getTextSize() > 20) p.setTextSize(p.getTextSize() - 2);
            c.drawText(f.get(i)[1], 50, y + (i == 0 ? 62 : 50), p);
            y += 120;
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        b.compress(Bitmap.CompressFormat.JPEG, 90, out);
        b.recycle();
        photos.put("mac", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
        macAuto = true;
    }

    private void antennaInfo() {
        screen(1, "Antena encontrada");
        cardOpen();
        row("📡", "Equipo", ("mikrotik".equals(brand) ? "MikroTik" : "Ubiquiti") + (model != null ? " " + model : ""));
        row("📶", "MAC del WiFi (WLAN)", wifiMac != null ? wifiMac : "No se pudo leer");
        cardClose();
        if (wifiMac != null) banner(macAuto ? "✅ La app leyó la MAC: no necesitas tomar la foto." : "✅ MAC leída y foto de la etiqueta guardada.", GREEN, Color.parseColor("#e4f4e8"));
        else banner("No se pudo leer la MAC del WiFi: después te pide la foto de la etiqueta.", AMBER, Color.parseColor("#fff4de"));
        if (linked) banner("✅ Enlazada a " + sectorName + (signal != null ? " con " + signal + " dBm" : ""), GREEN, Color.parseColor("#e4f4e8"));
        else banner("Todavía no está enlazada con ninguna torre.", AMBER, Color.parseColor("#fff4de"));
        if (linked) button("Alinear con señal en vivo", true, v -> aimScreen());
        button("Escanear redes", !linked, v -> scanScreen());
        button(linked ? "Siguiente: datos del cliente" : "Seguir sin enlazar", false, v -> toForm());
        if (wifiMac != null) button("Agregar foto de la etiqueta (opcional)", false, v -> photosScreen(true));
        button("Atrás", false, v -> antennaScreen());
    }

    // ── Escaneo: como el "Site Survey" / "Scan" de la antena, con los sectores del técnico de primeros ──
    private void scanScreen() {
        screen(1, "Escaneando redes");
        add(new Draw.Scan(this));
        final TextView msg = para("La antena está mirando qué redes alcanza…");
        msg.setGravity(Gravity.CENTER);
        bg(() -> {
            // Por si el administrador acaba de asignar un sector (si no hay internet, se usa lo guardado)
            final JSONObject[] fresh = {null};
            Thread t = new Thread(() -> { try { fresh[0] = Net.tech("GET", "/me", null, token, 8000); } catch (Exception ignored) { } });
            t.start();
            try {
                List<Antenna.Seen> got;
                try { got = antenna.scan(); } catch (Exception first) { reconnect(); got = antenna.scan(); }
                try { t.join(8000); } catch (InterruptedException ignored) { }
                final List<Antenna.Seen> seen = new ArrayList<>(got);
                ui.post(() -> {
                    if (msg.getParent() != box) return;
                    if (fresh[0] != null) { me = fresh[0]; saveMe(me); }
                    showNetworks(seen);
                });
            } catch (Exception e) {
                final String m = antennaMsg("escaneo", e.getMessage());
                ui.post(() -> {
                    if (msg.getParent() != box) return;
                    error(msg, m);
                    button("Intentar de nuevo", true, v -> scanScreen());
                    button("Atrás", false, v -> antennaInfo());
                });
            }
        });
    }

    private static int signalColor(int s) {
        return s >= -65 ? GREEN : s >= -72 ? Color.parseColor("#3c9a2e") : s >= -78 ? Color.parseColor("#e0a000") : RED;
    }

    private void showNetworks(List<Antenna.Seen> seen) {
        List<Antenna.Seen> ours = new ArrayList<>(), others = new ArrayList<>();
        for (Antenna.Seen s : seen) (sectorBySsid(s.ssid) != null ? ours : others).add(s);
        Collections.sort(ours, (x, y) -> y.signal - x.signal);
        Collections.sort(others, (x, y) -> y.signal - x.signal);
        JSONArray mine = me.optJSONArray("sectors");
        screen(1, "Redes que ve la antena", seen.size() + (seen.size() == 1 ? " red" : " redes"));
        if (seen.isEmpty()) banner("La antena no ve ninguna red. Gírala hacia la torre y vuelve a escanear.", AMBER, Color.parseColor("#fff4de"));
        if (mine == null || mine.length() == 0) banner("⚠️ No tienes sectores asignados. Avísale al administrador.", AMBER, Color.parseColor("#fff4de"));
        else if (ours.isEmpty() && !others.isEmpty())
            banner("La antena ve estas redes, pero ninguna está asignada a ti. Gírala hacia tu torre o avísale al administrador cuál falta.", AMBER, Color.parseColor("#fff4de"));
        button("Volver a escanear", ours.isEmpty(), v -> scanScreen());
        if (!ours.isEmpty()) {
            section("⭐ Tus sectores");
            for (Antenna.Seen s : ours) netCard(s, sectorBySsid(s.ssid));
        }
        if (!others.isEmpty()) {
            section("Otras redes");
            for (int i = 0; i < Math.min(others.size(), 25); i++) netCard(others.get(i), null);
        }
        button("Seguir sin enlazar", false, v -> toForm());
        button("Atrás", false, v -> antennaInfo());
    }

    /** Una red del escaneo: nombre, MAC, dBm y barra de señal. */
    private void netCard(final Antenna.Seen s, final JSONObject sec) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setPadding(dp(14), dp(12), dp(14), dp(12));
        GradientDrawable g = round(sec != null ? Color.WHITE : Color.parseColor("#f3f6f8"), 14);
        g.setStroke(dp(sec != null ? 2 : 1), sec != null ? BLUE : LINE);
        c.setBackground(g);
        LinearLayout top = new LinearLayout(this); top.setGravity(Gravity.CENTER_VERTICAL);
        TextView n = new TextView(this);
        n.setText(sec != null ? sec.optString("name") : s.ssid); n.setTextSize(16); n.setTypeface(Typeface.DEFAULT_BOLD); n.setTextColor(sec != null ? DARK : MUTED);
        top.addView(n, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        int col = signalColor(s.signal);
        TextView d = new TextView(this);
        d.setText(s.signal + " dBm"); d.setTextSize(15); d.setTypeface(Typeface.DEFAULT_BOLD); d.setTextColor(col);
        top.addView(d);
        c.addView(top);
        String sub = (sec != null ? s.ssid : "") + (s.mac != null && !s.mac.isEmpty() ? (sec != null ? "  ·  " : "") + s.mac : "");
        if (!sub.isEmpty()) {
            TextView t = new TextView(this); t.setText(sub); t.setTextSize(13); t.setTextColor(MUTED); t.setPadding(0, dp(2), 0, 0);
            c.addView(t);
        }
        // Barra: -90 vacía, -50 llena
        float q = Math.max(0.04f, Math.min(1f, (s.signal + 90) / 40f));
        LinearLayout bar = new LinearLayout(this);
        bar.setBackground(round(LINE, 4));
        View fill = new View(this); fill.setBackground(round(col, 4));
        bar.addView(fill, new LinearLayout.LayoutParams(0, dp(6), q));
        bar.addView(new View(this), new LinearLayout.LayoutParams(0, dp(6), 1f - q));
        c.addView(bar, mw(8));
        c.setClickable(true);
        c.setOnClickListener(v -> askConnect(s, sec));
        box.addView(c, mw(8));
    }

    private void askConnect(final Antenna.Seen s, final JSONObject sec) {
        final boolean mk = "mikrotik".equals(brand);
        StringBuilder t = new StringBuilder("La antena se conectará a " + s.ssid + " (" + s.signal + " dBm).");
        if (sec != null && mk != "mikrotik".equals(sec.optString("kind")))
            t.append("\n\n⚠️ La torre es ").append(mk ? "Ubiquiti y la antena es MikroTik" : "MikroTik y la antena es Ubiquiti").append(": puede que no conecte.");
        android.app.AlertDialog.Builder b = new android.app.AlertDialog.Builder(this);
        if (sec == null) t.append("\n\n⚠️ Esta red no está asignada a ti. Sigue solo si es de tu empresa. Si no conecta, pídele al administrador que la agregue.");
        b.setTitle(sec != null ? "¿Conectar a " + sec.optString("name") + "?" : "¿Conectar a esta red?")
                .setMessage(t.toString())
                .setNegativeButton("Cancelar", null)
                .setPositiveButton("Conectar", (dlg, w) -> {
                    if (sec != null) connectTo(s.ssid, sec.optString("name"), sec.optString(mk ? "wifi_key_mk" : "wifi_key_ubnt"), sec.optString("nv2_key_mk"));
                    else connectTo(s.ssid, s.ssid, "", "");   // solo el SSID: quedan las claves de la antena
                }).show();
    }

    /** Cambia el SSID; las claves solo si el panel tiene una: si no, quedan las de la antena. */
    private void connectTo(final String ssid, final String name, final String key, final String nv2) {
        busy("Conectando a " + name, new String[]{"Cambiando la red de la antena…", "La antena puede reiniciarse (hasta 1 minuto)…"});
        bg(() -> {
            try {
                try { setNv2(nv2); antenna.configure(ssid, key, null, null); }
                catch (Exception first) { reconnect(); setNv2(nv2); antenna.configure(ssid, key, null, null); }
                sectorName = name;
                linked = false; signal = null;
                ui.post(this::aimScreen);
            } catch (Exception e) {
                final String m = antennaMsg("configurar", "Red " + ssid + ": " + e.getMessage());
                ui.post(() -> { antennaInfo(); banner("⚠️ " + m, RED, Color.parseColor("#fde8e7")); });
            }
        });
    }

    private void setNv2(String k) { if (antenna instanceof MikroAntenna) ((MikroAntenna) antenna).nv2Key = k; }

    private Draw.Gauge gauge;
    private TextView hint;

    private void aimScreen() {
        screen(1, "Alinea la antena", sectorName);
        gauge = new Draw.Gauge(this);
        add(gauge);
        hint = text("Conectando con la torre…", 16, true, Color.DKGRAY);
        hint.setGravity(Gravity.CENTER);
        para("Gira despacio. El pitido se acelera cuando la señal mejora.");
        button("Listo: datos del cliente", true, v -> aimDone());
        button("Escanear otra vez", false, v -> scanScreen());
        button("Atrás", false, v -> antennaInfo());
        aiming = true;
        try { tone = new ToneGenerator(AudioManager.STREAM_MUSIC, 90); } catch (Exception ignored) { }
        bg(() -> {
            int fails = 0;
            while (aiming) {
                try {
                    Antenna.Link l = antenna.link();
                    linked = l.connected; signal = l.connected ? l.signal : null;
                    JSONObject s = l.connected ? sectorBySsid(l.ssid) : null;
                    if (s != null) sectorName = s.optString("name");
                    fails = 0;
                } catch (Exception e) {
                    linked = false; signal = null;
                    if (++fails % 5 == 0) { try { reconnect(); } catch (Exception ignored) { } }
                }
                ui.post(this::paintSignal);
                try { Thread.sleep(1000); } catch (InterruptedException ignored) { }
            }
        });
        ui.post(beep);
    }

    /** Avisa si la señal es débil o no hay enlace, pero deja seguir. */
    private void aimDone() {
        final Integer s = signal;
        final boolean ok = linked && s != null;
        if (ok && s >= -75) { toForm(); return; }
        new android.app.AlertDialog.Builder(this)
                .setTitle(ok ? "Señal débil" : "Sin enlace")
                .setMessage(ok ? "La señal está en " + s + " dBm. Con menos de -75 el internet puede fallar. ¿Seguir así?"
                        : "La antena no está enlazada con la torre, así que el cliente no tendrá internet al registrar. ¿Seguir así?")
                .setNegativeButton("Seguir alineando", null)
                .setPositiveButton("Seguir así", (d, w) -> toForm()).show();
    }

    private void paintSignal() {
        if (gauge == null || hint == null) return;
        Integer s = signal;
        gauge.target = linked ? s : null;
        gauge.invalidate();
        if (!linked || s == null) { hint.setTextColor(Color.DKGRAY); hint.setText("Sin enlace todavía…"); return; }
        hint.setTextColor(signalColor(s));
        hint.setText(s + " dBm" + (sectorName != null ? "  ·  " + sectorName : ""));
    }

    private final Runnable beep = new Runnable() {
        @Override public void run() {
            if (!aiming) return;
            Integer s = signal;
            long next = 1500;
            if (linked && s != null) {
                float q = Math.max(0, Math.min(1, (s + 90) / 40f));
                next = (long) (1000 - q * 880);
                if (tone != null) tone.startTone(ToneGenerator.TONE_PROP_BEEP, 60);
            }
            ui.postDelayed(this, next);
        }
    };

    private void stopAiming() {
        aiming = false;
        ui.removeCallbacks(beep);
        if (tone != null) { try { tone.release(); } catch (Exception ignored) { } tone = null; }
        gauge = null;
    }

    // ── 4. Registrar ──
    private void confirmScreen() { confirmScreen(null); }

    private void confirmScreen(String err) {
        screen(3, "Revisa y registra");
        cardOpen();
        row("👤", "Cliente", client.optString("first_name") + " " + client.optString("last_name") + "\nCC " + client.optString("cedula"));
        row("📱", "Contacto", client.optString("phone") + (client.optString("email").isEmpty() ? "" : "\n" + client.optString("email")));
        row("🏠", "Dirección", client.optString("address") + (client.optString("city").isEmpty() ? "" : ", " + client.optString("city")));
        row("📶", "Plan", planName);
        int shots = photos.size() - (macAuto ? 1 : 0);
        row("📷", "Fotos", (macAuto ? "Ficha de la antena (automática)" : "") + (shots > 0 ? (macAuto ? " + " : "") + shots + " foto" + (shots == 1 ? "" : "s") : ""));
        row("📡", "Antena", antenna != null ? (wifiMac == null ? "MAC sin leer" : wifiMac) + (signal != null ? "  ·  " + signal + " dBm" : "") + (sectorName != null ? "\n" + (sectorName.toLowerCase(Locale.ROOT).startsWith("sector") ? "" : "Sector ") + sectorName : "")
                : "Sin leer: se usa la foto de la MAC");
        row("📍", "Ubicación", here != null ? String.format(Locale.ROOT, "%.5f, %.5f (±%.0f m)", here.getLatitude(), here.getLongitude(), here.getAccuracy()) : "Sin GPS");
        cardClose();
        if (err != null) banner("⚠️ " + err, RED, Color.parseColor("#fde8e7"));
        button("Registrar cliente", true, v -> submit());
        button("Corregir datos", false, v -> form(null));
    }

    private void submit() {
        busy("Registrando cliente");
        bg(() -> {
            try {
                if (here != null) { client.put("lat", here.getLatitude()); client.put("lng", here.getLongitude()); }
                if (macAuto) fichaMac();   // con el cliente, la red y la señal ya definidos
                JSONObject b = new JSONObject().put("client", client).put("plan_id", planId);
                if (orgId != null) b.put("org_id", orgId);
                JSONObject ant = new JSONObject().put("macs", new JSONArray(macs));
                if (brand != null) ant.put("brand", brand);
                if (model != null) ant.put("model", model);
                if (signal != null) ant.put("signal", signal);
                if (sectorName != null) ant.put("sector", sectorName);
                b.put("antenna", ant);
                JSONArray ph = new JSONArray();
                for (String k : KINDS) if (photos.containsKey(k)) ph.put(new JSONObject().put("kind", k).put("mime", "image/jpeg").put("data", photos.get(k)));
                b.put("photos", ph);
                final JSONObject r = Net.tech("POST", "/registrations", b, token, 180000);
                ui.post(() -> result(r));
            } catch (Exception e) {
                final String m = msgOf(e);
                ui.post(() -> confirmScreen(m));
            }
        });
    }

    /**
     * Al técnico no se le muestra qué se creó por detrás: si ya hay usuario PPPoE
     * se escribe en la antena y se comprueba; si no, solo el código del registro.
     * El detalle queda en el panel (Técnicos → Registros).
     */
    private void result(JSONObject r) {
        regId = r.optString("id");
        ref = r.optString("ref");
        JSONObject p = r.optJSONObject("pppoe");
        if (p != null) { pppUser = p.optString("user"); pppPass = p.optString("pass"); }
        if (pppUser != null) {
            if (antenna != null) writePppoe(); else verify();
            return;
        }
        failed(null);
    }

    private void failed(String err) {
        screen(0, "No se pudo terminar el registro", "Código " + ref);
        banner("Los datos y las fotos quedaron guardados y el administrador ya recibió el aviso.", AMBER, Color.parseColor("#fff4de"));
        if (err != null) banner("⚠️ " + err, RED, Color.parseColor("#fde8e7"));
        button("Reintentar", true, v -> retry());
        shareButtons();
        button("Ir al inicio", false, v -> home());
    }

    private void retry() {
        busy("Reintentando el registro");
        bg(() -> {
            try {
                final JSONObject r = Net.tech("POST", "/registrations/" + regId + "/retry", new JSONObject(), token, 180000);
                ui.post(() -> result(r));
            } catch (Exception e) {
                final String m = msgOf(e);
                ui.post(() -> failed(m));
            }
        });
    }

    /** El equipo queda con el nombre del cliente (el mismo del PPPoE), no con el de la plantilla. */
    private void nameDevice() {
        if (antenna instanceof MikroAntenna) ((MikroAntenna) antenna).deviceName = pppUser;
        else if (antenna instanceof AirOsAntenna) ((AirOsAntenna) antenna).deviceName = pppUser;
    }

    private void writePppoe() {
        busy("Configurando la antena", new String[]{"Escribiendo el usuario de internet en la antena…", "Guardando la configuración…"});
        bg(() -> {
            try {
                try { nameDevice(); antenna.configure(null, null, pppUser, pppPass); }
                catch (Exception first) { reconnect(); nameDevice(); antenna.configure(null, null, pppUser, pppPass); }
            } catch (Exception e) {
                final String d = "No se pudo escribir el PPPoE en la antena: " + e.getMessage();
                try { Net.tech("POST", "/registrations/" + regId + "/report", new JSONObject().put("detail", d), token, 20000); } catch (Exception ignored) { }
            }
            ui.post(this::verify);
        });
    }

    private void verify() {
        screen(0, "Comprobando conexión…");
        add(new Draw.Scan(this));
        final TextView msg = para("Esperando que el cliente conecte (hasta 3 minutos).");
        bg(() -> {
            for (int i = 0; i < 18; i++) {
                try {
                    if (antenna != null) readLink();
                    JSONObject b = new JSONObject();
                    if (signal != null) b.put("signal", signal);
                    JSONObject r = Net.tech("POST", "/registrations/" + regId + "/check", b, token, 20000);
                    if (r.optBoolean("online")) { ui.post(this::doneScreen); return; }
                } catch (Exception ignored) { }
                final int left = (17 - i) * 10;
                ui.post(() -> { if (msg.getParent() == box) msg.setText("Esperando que el cliente conecte… (" + left + " s)" + (signal != null ? "\nSeñal " + signal + " dBm" : "")); });
                try { Thread.sleep(10000); } catch (InterruptedException ignored) { }
            }
            String detail = "Señal " + (signal != null ? signal + " dBm" : "—") + (linked ? ", enlazada" : ", sin enlace");
            try { Net.tech("POST", "/registrations/" + regId + "/report", new JSONObject().put("detail", detail), token, 20000); } catch (Exception ignored) { }
            ui.post(() -> {
                screen(0, "Todavía no conecta");
                para("El cliente quedó registrado y el administrador recibió el aviso. Revisa que la antena esté enlazada y vuelve a comprobar.");
                TextView t = para("Código: " + ref);
                t.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
                if (antenna != null) button("Volver a configurar la antena", false, v -> writePppoe());
                button("Volver a comprobar", true, v -> verify());
                shareButtons();
                button("Ir al inicio", false, v -> home());
            });
        });
    }

    private void doneScreen() {
        screen(0, "¡Cliente conectado! 🎉", "Código " + ref);
        add(new Draw.Done(this));
        banner("✅ " + client.optString("first_name") + " " + client.optString("last_name") + " ya tiene internet con " + planName + ".",
                GREEN, Color.parseColor("#e4f4e8"));
        shareButtons();
        button("Registrar otro cliente", true, v -> { resetDraft(); pickOrg(false); });
        button("Ir al inicio", false, v -> home());
    }

    // ── Compartir por WhatsApp / Telegram ──
    /** Datos de la instalación (sin PPPoE) para mandar al grupo o al administrador. */
    private String installText() {
        StringBuilder sb = new StringBuilder();
        sb.append("📋 *Instalación ").append(me.optString("isp")).append("*\n");
        sb.append("👤 ").append(client.optString("first_name")).append(" ").append(client.optString("last_name")).append("\n");
        sb.append("🪪 CC ").append(client.optString("cedula")).append("\n");
        sb.append("📱 ").append(client.optString("phone")).append("\n");
        sb.append("🏠 ").append(client.optString("address"));
        if (!client.optString("city").isEmpty()) sb.append(", ").append(client.optString("city"));
        sb.append("\n📶 Plan: ").append(planName).append("\n");
        if (!macs.isEmpty()) sb.append("📡 MAC: ").append(macs.get(0)).append("\n");
        if (model != null) sb.append("🔧 Antena: ").append(model).append("\n");
        if (sectorName != null) sb.append("🗼 Sector: ").append(sectorName).append("\n");
        if (signal != null) sb.append("📈 Señal: ").append(signal).append(" dBm\n");
        if (here != null) sb.append("📍 https://maps.google.com/?q=").append(String.format(Locale.US, "%.6f,%.6f", here.getLatitude(), here.getLongitude())).append("\n");
        sb.append("👷 Técnico: ").append(me.optString("name")).append("\n");
        if (ref != null) sb.append("🔖 Código: ").append(ref);
        return sb.toString();
    }

    private Uri macPhotoUri() {
        String b64 = photos.get("mac");
        if (b64 == null) return null;
        try {
            java.io.File f = TechFiles.file(this, "compartir_mac.jpg");
            try (java.io.FileOutputStream o = new java.io.FileOutputStream(f)) { o.write(Base64.decode(b64, Base64.DEFAULT)); }
            return TechFiles.uri(this, "compartir_mac.jpg");
        } catch (Exception e) { return null; }
    }

    private void shareButtons() {
        button("Compartir por WhatsApp", false, v -> share(installText(), macPhotoUri(), true));
        button("Compartir por Telegram u otra", false, v -> share(installText(), macPhotoUri(), false));
    }

    private void share(String text, Uri image, boolean whatsapp) {
        Intent i = new Intent(Intent.ACTION_SEND);
        i.putExtra(Intent.EXTRA_TEXT, text);
        if (image != null) {
            i.setType(String.valueOf(image.getLastPathSegment()).endsWith(".pdf") ? "application/pdf" : "image/jpeg");
            i.putExtra(Intent.EXTRA_STREAM, image);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } else i.setType("text/plain");
        if (whatsapp) {
            for (String pkg : new String[]{"com.whatsapp", "com.whatsapp.w4b"}) {
                try { i.setPackage(pkg); startActivity(i); return; } catch (Exception ignored) { }
            }
            i.setPackage(null);
            Toasts.show(this, "No encontré WhatsApp: escoge la aplicación");
        }
        startActivity(Intent.createChooser(i, "Compartir"));
    }

    // ── Pagos (entran directo al CRM) ──
    private static String money(double v) { return "$" + String.format(new Locale("es", "CO"), "%,.0f", v).replace(',', '.'); }

    private void payFind(String err) {
        screen(0, "Registrar pago");
        para("Busca al cliente por su ID de cliente, cédula o nombre.");
        final EditText q = field("ID de cliente, cédula o nombre", InputType.TYPE_CLASS_TEXT, null);
        final TextView msg = para(err == null ? "" : err);
        if (err != null) msg.setTextColor(RED);
        final LinearLayout items = new LinearLayout(this);
        items.setOrientation(LinearLayout.VERTICAL);
        final Button go = button("Buscar", true, null);
        box.addView(items);
        go.setOnClickListener(v -> {
            final String term = q.getText().toString().trim();
            if (term.length() < 3) { error(msg, "Escribe al menos 3 letras o números"); return; }
            go.setEnabled(false); msg.setTextColor(Color.DKGRAY); msg.setText("Buscando…"); items.removeAllViews();
            bg(() -> {
                try {
                    final JSONArray arr = Net.tech("GET", "/clients?q=" + Uri.encode(term), null, token, 30000).optJSONArray("items");
                    ui.post(() -> {
                        go.setEnabled(true);
                        if (arr == null || arr.length() == 0) { error(msg, "No encontré ese cliente en tus organizaciones"); return; }
                        msg.setText(arr.length() == 1 ? "" : "Toca el cliente:");
                        for (int i = 0; i < arr.length(); i++) {
                            final JSONObject c = arr.optJSONObject(i);
                            Button b = new Button(this);
                            b.setAllCaps(false); b.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
                            b.setText(c.optString("name") + (c.isNull("ident") ? "" : "  ·  ID " + c.optString("ident"))
                                    + "\nDebe: " + money(c.optDouble("outstanding", 0)) + (c.optString("address").isEmpty() ? "" : "  ·  " + c.optString("address")));
                            b.setOnClickListener(x -> payForm(c, null));
                            items.addView(b);
                        }
                        if (arr.length() == 1) payForm(arr.optJSONObject(0), null);
                    });
                } catch (Exception e) {
                    if (payDenied(e)) return;
                    final String m = msgOf(e);
                    ui.post(() -> { go.setEnabled(true); error(msg, m); });
                }
            });
        });
        button("Ir al inicio", false, v -> home());
    }

    private void payForm(final JSONObject c, String err) {
        screen(0, "Pago de " + c.optString("name"));
        if (!c.isNull("ident")) para("ID de cliente: " + c.optString("ident"));
        double owe = c.optDouble("outstanding", 0);
        TextView d = text(owe > 0 ? "Debe " + money(owe) : "Está al día", 20, true, owe > 0 ? RED : GREEN);
        d.setGravity(Gravity.CENTER);
        if (owe <= 0) { TextView a = para("No tiene saldo pendiente: si paga, queda como pago adelantado para sus próximas facturas."); a.setGravity(Gravity.CENTER); }
        final EditText amount = field("Valor recibido", InputType.TYPE_CLASS_NUMBER, owe > 0 ? String.valueOf(Math.round(owe)) : null);
        text("Medio de pago", 15, true, DARK);
        final RadioGroup rg = new RadioGroup(this);
        JSONArray ms = me.optJSONArray("payment_methods");
        for (int i = 0; ms != null && i < ms.length(); i++) {
            JSONObject m = ms.optJSONObject(i);
            RadioButton rb = option(rg, m.optString("name"), View.generateViewId(),
                    i == 0 || m.optString("name").toLowerCase(Locale.ROOT).contains("efectivo"));
            rb.setTag(m.optString("id"));
        }
        box.addView(rg);
        final TextView msg = para(err == null ? "" : err);
        if (err != null) msg.setTextColor(RED);
        final Button go = button("Registrar pago", true, null);
        go.setOnClickListener(v -> {
            double val;
            try { val = Double.parseDouble(amount.getText().toString().replaceAll("[^0-9]", "")); } catch (Exception e) { val = 0; }
            RadioButton sel = rg.findViewById(rg.getCheckedRadioButtonId());
            if (val < 100) { error(msg, "Escribe el valor recibido"); return; }
            if (sel == null) { error(msg, "Escoge el medio de pago"); return; }
            final double fv = val; final String mid = String.valueOf(sel.getTag()); final String mname = sel.getText().toString();
            final String extra = owe <= 0
                    ? "\n\nNo tiene saldo pendiente. ¿Quiere hacer el pago adelantado? Queda a favor para sus próximas facturas."
                    : fv > owe + 0.5 ? "\n\nPaga " + money(fv - owe) + " más de lo que debe: esa parte queda como pago adelantado." : "";
            new android.app.AlertDialog.Builder(this)
                    .setTitle(owe <= 0 ? "¿Pago adelantado?" : "¿Registrar el pago?")
                    .setMessage(money(fv) + " en " + mname + "\n" + c.optString("name") + extra + "\n\nEntra de una vez al sistema.")
                    .setPositiveButton(owe <= 0 ? "Sí, pago adelantado" : "Sí, registrar", (dlg, w) -> {
                        busy("Registrando pago");
                        bg(() -> {
                            try {
                                JSONObject b = new JSONObject().put("client_id", c.optInt("id")).put("amount", fv).put("method_id", mid);
                                final JSONObject r = Net.tech("POST", "/payments", b, token, 60000);
                                ui.post(() -> payDone(r));
                            } catch (Exception e) {
                                if (payDenied(e)) return;
                                final String m = msgOf(e);
                                ui.post(() -> payForm(c, m));
                            }
                        });
                    })
                    .setNegativeButton("Cancelar", null).show();
        });
        button("Buscar otro cliente", false, v -> payFind(null));
    }

    private String payText(JSONObject r) {
        StringBuilder sb = new StringBuilder();
        sb.append("🧾 *Soporte de pago ").append(r.optString("isp")).append("*\n");
        sb.append("👤 ").append(r.optString("client")).append("\n");
        if (!r.isNull("ident")) sb.append("🆔 ID de cliente: ").append(r.optString("ident")).append("\n");
        sb.append("💵 Valor: ").append(money(r.optDouble("amount"))).append("\n");
        sb.append("💳 Medio: ").append(r.optString("method")).append("\n");
        if (!r.isNull("credit") && r.optDouble("credit") > 0) sb.append("⭐ Saldo a favor: ").append(money(r.optDouble("credit"))).append("\n");
        else if (!r.isNull("outstanding")) sb.append(r.optDouble("outstanding") > 0 ? "📌 Saldo pendiente: " + money(r.optDouble("outstanding")) : "✅ Queda al día").append("\n");
        sb.append("📅 ").append(new java.text.SimpleDateFormat("dd/MM/yyyy HH:mm", Locale.US).format(new java.util.Date())).append("\n");
        sb.append("👷 Recibió: ").append(r.optString("tech")).append("\n");
        sb.append("🔖 ").append(r.optString("ref"));
        return sb.toString();
    }

    /** Baja el soporte que genera el CRM y lo comparte. */
    private void sharePayPdf(final JSONObject r, final boolean whatsapp, final TextView msg) {
        msg.setTextColor(Color.DKGRAY); msg.setText("Descargando el soporte del sistema…");
        bg(() -> {
            try {
                byte[] pdf = Net.techBytes("/payments/" + Uri.encode(r.optString("ref")) + "/pdf", token, 40000);
                String name = "soporte_" + r.optString("ref").toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]", "") + ".pdf";
                java.io.File f = TechFiles.file(this, name);
                try (java.io.FileOutputStream o = new java.io.FileOutputStream(f)) { o.write(pdf); }
                final Uri u = TechFiles.uri(this, name);
                ui.post(() -> { msg.setText(""); share(payText(r), u, whatsapp); });
            } catch (Exception e) {
                final String m = msgOf(e);
                ui.post(() -> { error(msg, m + "\nSe envía solo el texto."); share(payText(r), null, whatsapp); });
            }
        });
    }

    private void payDone(final JSONObject r) {
        screen(0, "Pago registrado ✅");
        add(new Draw.Done(this));
        TextView v = text(money(r.optDouble("amount")) + " · " + r.optString("method"), 20, true, GREEN);
        v.setGravity(Gravity.CENTER);
        para(r.optString("client") + (r.isNull("ident") ? "" : "  ·  ID " + r.optString("ident")));
        if (!r.isNull("credit") && r.optDouble("credit") > 0) para("Saldo a favor (adelantado): " + money(r.optDouble("credit")));
        else if (!r.isNull("outstanding")) para(r.optDouble("outstanding") > 0 ? "Saldo pendiente: " + money(r.optDouble("outstanding")) : "Queda al día");
        para("Código: " + r.optString("ref"));
        final TextView msg = para("");
        button("Enviar soporte por WhatsApp", true, x -> sharePayPdf(r, true, msg));
        button("Compartir por Telegram u otra", false, x -> sharePayPdf(r, false, msg));
        button("Registrar otro pago", false, x -> payFind(null));
        button("Ir al inicio", false, x -> home());
    }

    // ── Mis pagos: totales de hoy, semana y mes, y lista por mes ──
    private static final String[] MESES = {"enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"};
    private static String monthName(String ym) {
        try { return MESES[Integer.parseInt(ym.substring(5, 7)) - 1] + " " + ym.substring(0, 4); } catch (Exception e) { return ym; }
    }

    private LinearLayout card(String label, String value, String sub) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setPadding(dp(10), dp(8), dp(10), dp(8));
        GradientDrawable g = new GradientDrawable(); g.setColor(Color.parseColor("#eef4f7")); g.setCornerRadius(dp(10));
        c.setBackground(g);
        TextView l = new TextView(this); l.setText(label); l.setTextSize(13); l.setTextColor(Color.GRAY); c.addView(l);
        TextView v = new TextView(this); v.setText(value); v.setTextSize(18); v.setTypeface(Typeface.DEFAULT_BOLD); v.setTextColor(DARK); c.addView(v);
        TextView su = new TextView(this); su.setText(sub); su.setTextSize(12); su.setTextColor(Color.GRAY); c.addView(su);
        return c;
    }

    private void myPayments(final String month) {
        screen(0, "Mis pagos");
        final TextView msg = para("Cargando…");
        bg(() -> {
            try {
                final JSONObject r = Net.tech("GET", "/payments" + (month != null ? "?month=" + month : ""), null, token, 30000);
                ui.post(() -> showMyPayments(r));
            } catch (Exception e) {
                final String m = msgOf(e);
                ui.post(() -> error(msg, m));
            }
        });
        button("Ir al inicio", false, v -> home());
    }

    private void showMyPayments(final JSONObject r) {
        screen(0, "Mis pagos");
        JSONObject t = r.optJSONObject("totals");
        if (t == null) t = new JSONObject();
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        String[][] cards = {
                {"Hoy", money(t.optDouble("day")), t.optInt("day_n") + " pago" + (t.optInt("day_n") == 1 ? "" : "s")},
                {"Esta semana", money(t.optDouble("week")), t.optInt("week_n") + " pago" + (t.optInt("week_n") == 1 ? "" : "s")},
        };
        for (int i = 0; i < cards.length; i++) {
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1);
            if (i > 0) lp.leftMargin = dp(8);
            row.addView(card(cards[i][0], cards[i][1], cards[i][2]), lp);
        }
        box.addView(row);

        // Selector de mes
        final String month = r.optString("month");
        final JSONArray months = r.optJSONArray("months");
        final List<String> ms = new ArrayList<>();
        for (int i = 0; months != null && i < months.length(); i++) ms.add(months.optString(i));
        if (!ms.contains(month)) ms.add(0, month);
        final int idx = ms.indexOf(month);
        LinearLayout nav = new LinearLayout(this);
        nav.setOrientation(LinearLayout.HORIZONTAL); nav.setGravity(Gravity.CENTER_VERTICAL);
        nav.setPadding(0, dp(12), 0, dp(4));
        Button prev = new Button(this); prev.setText("‹"); prev.setTextSize(20);
        prev.setEnabled(idx < ms.size() - 1);
        prev.setOnClickListener(v -> myPayments(ms.get(idx + 1)));
        TextView mt = new TextView(this); mt.setText(monthName(month)); mt.setTextSize(18); mt.setTypeface(Typeface.DEFAULT_BOLD);
        mt.setTextColor(DARK); mt.setGravity(Gravity.CENTER);
        Button next = new Button(this); next.setText("›"); next.setTextSize(20);
        next.setEnabled(idx > 0);
        next.setOnClickListener(v -> myPayments(ms.get(idx - 1)));
        nav.addView(prev, new LinearLayout.LayoutParams(dp(56), LinearLayout.LayoutParams.WRAP_CONTENT));
        nav.addView(mt, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        nav.addView(next, new LinearLayout.LayoutParams(dp(56), LinearLayout.LayoutParams.WRAP_CONTENT));
        box.addView(nav);

        LinearLayout mc = card("Total del mes", money(t.optDouble("month")), t.optInt("month_n") + " pago" + (t.optInt("month_n") == 1 ? "" : "s"));
        box.addView(mc);
        JSONArray bm = r.optJSONArray("by_method");
        for (int i = 0; bm != null && i < bm.length(); i++) {
            JSONObject o = bm.optJSONObject(i);
            TextView l = para("• " + o.optString("method") + ": " + money(o.optDouble("total")) + "  (" + o.optInt("n") + ")");
            l.setTextSize(14);
        }

        JSONArray items = r.optJSONArray("items");
        if (items == null || items.length() == 0) para("No registraste pagos en " + monthName(month) + ".");
        else {
            text("Detalle", 16, true, DARK);
            String lastDay = "";
            for (int i = 0; i < items.length(); i++) {
                JSONObject o = items.optJSONObject(i);
                String at = o.optString("at");
                String day = at.length() >= 10 ? at.substring(0, 10) : at;
                if (!day.equals(lastDay)) {
                    lastDay = day;
                    double sum = 0; int n = 0;
                    for (int j = i; j < items.length(); j++) {
                        JSONObject q = items.optJSONObject(j);
                        if (!q.optString("at").startsWith(day)) break;
                        sum += q.optDouble("amount"); n++;
                    }
                    TextView h = text(day.substring(8) + "/" + day.substring(5, 7) + "  ·  " + money(sum) + " (" + n + ")", 14, true, BLUE);
                    h.setPadding(0, dp(10), 0, dp(2));
                }
                TextView it = new TextView(this);
                it.setText(o.optString("client") + (o.isNull("ident") ? "" : "  ·  ID " + o.optString("ident")) + "\n"
                        + money(o.optDouble("amount")) + "  ·  " + o.optString("method") + "  ·  " + (at.length() >= 16 ? at.substring(11, 16) : "") + "  ·  " + o.optString("ref"));
                it.setTextSize(14); it.setTextColor(Color.DKGRAY); it.setPadding(0, dp(4), 0, dp(4));
                box.addView(it);
            }
        }
        button("Ir al inicio", false, v -> home());
    }

    /** Toast sin depender de la pantalla actual. */
    static final class Toasts {
        static void show(android.content.Context c, String m) { android.widget.Toast.makeText(c, m, android.widget.Toast.LENGTH_LONG).show(); }
    }
}
