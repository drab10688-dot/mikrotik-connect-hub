package net.omnisync.asistencia;

import android.content.Context;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.security.SecureRandom;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Fallas de la app del técnico. En pantalla solo sale un texto simple y un código
 * (E-XXXXX); el detalle técnico va al panel (Kits → Referencias). Si no hay internet
 * queda cifrado en el celular y se manda cuando vuelva.
 */
final class TechErrors {
    private static final String ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    private static final int MAX = 30;
    private static final AtomicBoolean sending = new AtomicBoolean();
    private TechErrors() {}

    private static JSONArray load(Context c) {
        try { return new JSONArray(Safe.get(c, "errors")); } catch (Exception e) { return new JSONArray(); }
    }

    /** Guarda la falla, la manda en segundo plano y devuelve su código. */
    static synchronized String add(Context c, String reason, String step, String detail, JSONObject extra) {
        SecureRandom r = new SecureRandom();
        StringBuilder s = new StringBuilder("E-");
        for (int i = 0; i < 5; i++) s.append(ABC.charAt(r.nextInt(ABC.length())));
        String ref = s.toString();
        try {
            JSONObject o = extra != null ? extra : new JSONObject();
            o.put("ref", ref).put("reason", reason).put("step", step).put("detail", detail)
                    .put("at", System.currentTimeMillis()).put("device", Build.MANUFACTURER + " " + Build.MODEL);
            JSONArray old = load(c), n = new JSONArray();
            for (int i = Math.max(0, old.length() - MAX + 1); i < old.length(); i++) n.put(old.get(i));
            Safe.put(c, "errors", n.put(o).toString());
        } catch (Exception ignored) { }
        flush(c);
        return ref;
    }

    private static synchronized void remove(Context c, String ref) {
        JSONArray old = load(c), n = new JSONArray();
        for (int i = 0; i < old.length(); i++) {
            JSONObject o = old.optJSONObject(i);
            if (o != null && !ref.equals(o.optString("ref"))) n.put(o);
        }
        Safe.put(c, "errors", n.toString());
    }

    static void flush(final Context ctx) {
        final Context c = ctx.getApplicationContext();
        new Thread(() -> {
            // La red del celular cambia mucho junto a la antena: unos intentos más antes de dejarlo para después
            for (int i = 0; i < 4; i++) {
                send(c);
                synchronized (TechErrors.class) { if (load(c).length() == 0) return; }
                try { Thread.sleep(10000); } catch (InterruptedException e) { return; }
            }
        }).start();
    }

    /** Manda lo pendiente (bloquea: no llamar en el hilo de la pantalla). */
    static void send(Context c) {
        if (!sending.compareAndSet(false, true)) return;
        try {
            String token = Safe.get(c, "token");
            if (token == null) return;
            JSONArray a;
            synchronized (TechErrors.class) { a = load(c); }
            for (int i = 0; i < a.length(); i++) {
                JSONObject o = a.optJSONObject(i);
                if (o == null) continue;
                try { Net.tech("POST", "/errors", o, token, 15000); }
                catch (Net.ApiError e) { if (e.code != 400) return; }   // 400: el panel no lo acepta, no insistir
                remove(c, o.optString("ref"));
            }
        } catch (Exception ignored) {   // sin internet: queda para la próxima
        } finally { sending.set(false); }
    }
}
