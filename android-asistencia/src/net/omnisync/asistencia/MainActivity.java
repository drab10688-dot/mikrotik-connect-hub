package net.omnisync.asistencia;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputFilter;
import android.text.InputType;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

/**
 * Pantalla única: el cliente escribe el código que le dio el técnico, ve qué
 * proveedor lo pide, acepta, y mientras dura ve el tiempo y puede terminarla.
 */
public class MainActivity extends Activity {
    private static final int BLUE = Color.parseColor("#1f6f8b");
    private final Handler ui = new Handler(Looper.getMainLooper());

    private LinearLayout homeBox, askBox, liveBox;
    private boolean asking = false;
    private EditText code;
    private Button go;
    private TextView status, liveTitle, liveTime;
    private String lastShownEnd = null;

    private int dp(float v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    private TextView text(String s, float sp, boolean bold, int color) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        t.setGravity(Gravity.CENTER);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setPadding(0, dp(6), 0, dp(6));
        return t;
    }

    private Button button(String s, boolean primary) {
        Button b = new Button(this);
        b.setText(s);
        b.setAllCaps(false);
        b.setTextSize(17);
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(12));
        if (primary) { bg.setColor(BLUE); b.setTextColor(Color.WHITE); }
        else { bg.setColor(Color.WHITE); bg.setStroke(dp(1), BLUE); b.setTextColor(BLUE); }
        b.setBackground(bg);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(54));
        lp.topMargin = dp(14);
        b.setLayoutParams(lp);
        return b;
    }

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().setStatusBarColor(Color.WHITE);
        if (Build.VERSION.SDK_INT >= 23) getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER_HORIZONTAL);
        root.setPadding(dp(28), dp(28), dp(28), dp(28));
        root.setBackgroundColor(Color.WHITE);

        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.logo);
        logo.setAdjustViewBounds(true);
        root.addView(logo, new LinearLayout.LayoutParams(dp(170), dp(170)));
        root.addView(text(getString(R.string.app_name), 24, true, Color.parseColor("#112233")));

        // ── Inicio: dos opciones ──
        homeBox = new LinearLayout(this);
        homeBox.setOrientation(LinearLayout.VERTICAL);
        homeBox.addView(text("¿Qué quieres hacer?", 16, false, Color.DKGRAY));
        Button install = button("📡  Instalar mi antena", true);
        install.setOnClickListener(v -> InstallActivity.open(this));
        homeBox.addView(install);
        Button align = button("🎯  Alinear mi antena", false);
        align.setOnClickListener(v -> InstallActivity.openAlign(this));
        homeBox.addView(align);
        Button wifi = button("🔑  Cambiar contraseña WiFi", false);
        wifi.setOnClickListener(v -> { asking = true; status.setText(""); });
        homeBox.addView(wifi);
        root.addView(homeBox);

        // ── Pedir código de asistencia ──
        askBox = new LinearLayout(this);
        askBox.setOrientation(LinearLayout.VERTICAL);
        askBox.addView(text("Un técnico entrará a tu router para cambiar la clave. Conéctate al WiFi de tu casa y escribe el código que te dio el técnico.", 16, false, Color.DKGRAY));
        code = new EditText(this);
        code.setInputType(InputType.TYPE_CLASS_NUMBER);
        code.setFilters(new InputFilter[]{new InputFilter.LengthFilter(6)});
        code.setGravity(Gravity.CENTER);
        code.setTextSize(34);
        code.setLetterSpacing(0.3f);
        code.setHint("000000");
        code.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        askBox.addView(code, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        go = button("Continuar", true);
        go.setOnClickListener(v -> lookup());
        askBox.addView(go);
        Button back = button("Volver", false);
        back.setOnClickListener(v -> { asking = false; status.setText(""); });
        askBox.addView(back);
        root.addView(askBox);

        // ── Asistencia activa ──
        liveBox = new LinearLayout(this);
        liveBox.setOrientation(LinearLayout.VERTICAL);
        liveTitle = text("", 18, true, BLUE);
        liveTime = text("", 16, false, Color.DKGRAY);
        liveBox.addView(liveTitle);
        liveBox.addView(liveTime);
        liveBox.addView(text("El técnico solo puede ver la configuración de tu router. Puedes terminar cuando quieras.", 14, false, Color.GRAY));
        Button end = button("Terminar asistencia", false);
        end.setOnClickListener(v -> startService(new Intent(this, AssistService.class).setAction(AssistService.ACTION_END)));
        liveBox.addView(end);
        root.addView(liveBox);

        status = text("", 15, false, Color.parseColor("#b3261e"));
        root.addView(status);

        ScrollView sv = new ScrollView(this);
        sv.setFillViewport(true);
        sv.addView(root);
        setContentView(sv);
        Net.fitSystemBars(sv);
        tick.run();
    }

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            boolean live = AssistService.running;
            homeBox.setVisibility(!live && !asking ? View.VISIBLE : View.GONE);
            askBox.setVisibility(!live && asking ? View.VISIBLE : View.GONE);
            liveBox.setVisibility(live ? View.VISIBLE : View.GONE);
            if (live) {
                String who = AssistService.isp.isEmpty() ? "tu proveedor" : AssistService.isp;
                liveTitle.setText("Técnico de " + who + " conectado a tu router");
                long left = Math.max(0, 30 * 60_000L - (System.currentTimeMillis() - AssistService.startedAt)) / 1000;
                liveTime.setText(String.format("Termina sola en %d:%02d", left / 60, left % 60));
                status.setText("");
            } else if (AssistService.endReason != null && !AssistService.endReason.equals(lastShownEnd)) {
                lastShownEnd = AssistService.endReason;
                status.setTextColor(Color.DKGRAY);
                status.setText(AssistService.endReason);
            }
            ui.postDelayed(this, 1000);
        }
    };

    @Override
    protected void onDestroy() {
        ui.removeCallbacks(tick);
        super.onDestroy();
    }

    private void error(String msg) {
        status.setTextColor(Color.parseColor("#b3261e"));
        status.setText(msg);
        go.setEnabled(true);
        go.setText("Continuar");
    }

    private void lookup() {
        final String c = code.getText().toString().trim();
        if (c.length() != 6) { error("El código tiene 6 números."); return; }
        final String gw = Net.gateway(this);
        if (gw == null) { error("No estás conectado a un WiFi. Conéctate al WiFi de tu casa e inténtalo de nuevo."); return; }
        go.setEnabled(false);
        go.setText("Verificando…");
        status.setText("");
        new Thread(() -> {
            try {
                JSONObject d = Net.call("GET", "/lookup?code=" + c, null, null, 15000);
                JSONObject isp = d.optJSONObject("isp");
                final String name = isp != null ? isp.optString("name", "Tu proveedor de internet") : "Tu proveedor de internet";
                final Bitmap logo = decodeLogo(isp != null ? isp.optString("logo_url", "") : "");
                ui.post(() -> confirm(c, gw, name, logo));
            } catch (Exception e) {
                final String m = e.getMessage();
                ui.post(() -> error(m != null ? m : "No se pudo conectar con el servidor."));
            }
        }).start();
    }

    private static Bitmap decodeLogo(String url) {
        try {
            if (url != null && url.startsWith("data:image") && url.contains(",")) {
                byte[] b = Base64.decode(url.substring(url.indexOf(',') + 1), Base64.DEFAULT);
                return BitmapFactory.decodeByteArray(b, 0, b.length);
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private void confirm(String c, String gw, String isp, Bitmap logo) {
        AlertDialog.Builder b = new AlertDialog.Builder(this)
                .setTitle("¿Permitir la asistencia?")
                .setMessage(isp + " quiere entrar a la configuración de tu router (" + gw + ") durante máximo 30 minutos, "
                        + "por ejemplo para cambiar la clave del WiFi.\n\nSolo podrá ver tu router, no tu celular ni tus otros equipos. "
                        + "Puedes terminar la asistencia cuando quieras.")
                .setNegativeButton("No permitir", (d, w) -> error("No diste permiso."))
                .setPositiveButton("Permitir", (d, w) -> accept(c, gw, isp))
                .setCancelable(false);
        if (logo != null) {
            ImageView iv = new ImageView(this);
            iv.setImageBitmap(logo);
            iv.setAdjustViewBounds(true);
            iv.setMaxHeight(dp(90));
            iv.setPadding(dp(20), dp(16), dp(20), 0);
            b.setView(iv);
        }
        b.show();
    }

    private void accept(String c, String gw, String isp) {
        go.setText("Conectando…");
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1);
        new Thread(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("code", c);
                body.put("gateway", gw);
                body.put("device", Build.MANUFACTURER + " " + Build.MODEL);
                JSONObject d = Net.call("POST", "/accept", body, null, 15000);
                final String token = d.getString("token");
                ui.post(() -> {
                    Intent i = new Intent(this, AssistService.class)
                            .putExtra(AssistService.EXTRA_TOKEN, token)
                            .putExtra(AssistService.EXTRA_GATEWAY, gw)
                            .putExtra(AssistService.EXTRA_ISP, isp);
                    if (Build.VERSION.SDK_INT >= 26) startForegroundService(i);
                    else startService(i);
                    code.setText("");
                    go.setEnabled(true);
                    go.setText("Continuar");
                });
            } catch (Exception e) {
                final String m = e.getMessage();
                ui.post(() -> error(m != null ? m : "No se pudo conectar con el servidor."));
            }
        }).start();
    }
}
