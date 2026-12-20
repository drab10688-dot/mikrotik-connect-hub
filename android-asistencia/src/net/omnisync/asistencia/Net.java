package net.omnisync.asistencia;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.RouteInfo;
import android.net.wifi.WifiManager;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Llamadas a Omnisync y detección del router (puerta de enlace del WiFi). */
final class Net {
    /** Servidor Omnisync. */
    static final String SERVER = "https://omnisync.ddns.net";
    static final String API = SERVER + "/api/public/assist";

    private Net() {}

    /** Red WiFi actual (o null si el celular no está en WiFi). */
    static Network wifiNetwork(Context ctx) {
        ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return null;
        for (Network n : cm.getAllNetworks()) {
            NetworkCapabilities c = cm.getNetworkCapabilities(n);
            if (c != null && c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return n;
        }
        return null;
    }

    /** IP del router: la puerta de enlace IPv4 de la red WiFi. */
    @SuppressWarnings("deprecation")
    static String gateway(Context ctx) {
        ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        Network wifi = wifiNetwork(ctx);
        if (cm != null && wifi != null) {
            LinkProperties lp = cm.getLinkProperties(wifi);
            if (lp != null) {
                for (RouteInfo r : lp.getRoutes()) {
                    InetAddress g = r.getGateway();
                    if (r.isDefaultRoute() && g instanceof Inet4Address && !g.isAnyLocalAddress()) return g.getHostAddress();
                }
            }
        }
        try {
            WifiManager wm = (WifiManager) ctx.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            int g = wm != null && wm.getDhcpInfo() != null ? wm.getDhcpInfo().gateway : 0;
            if (g != 0) return (g & 0xff) + "." + ((g >> 8) & 0xff) + "." + ((g >> 16) & 0xff) + "." + ((g >> 24) & 0xff);
        } catch (Exception ignored) {
        }
        return null;
    }

    static byte[] readAll(InputStream in) throws java.io.IOException {
        if (in == null) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        in.close();
        return out.toByteArray();
    }

    /** Petición JSON a Omnisync. Lanza excepción con el mensaje de error del servidor. */
    static JSONObject call(String method, String path, JSONObject body, String token, int timeoutMs) throws Exception {
        return callUrl(method, API + path, body, token, timeoutMs);
    }

    /** API de autoinstalación de kits. */
    static JSONObject kit(String method, String path, JSONObject body) throws Exception {
        return callUrl(method, SERVER + "/api/public/kit" + path, body, null, 20000);
    }

    static JSONObject callUrl(String method, String fullUrl, JSONObject body, String token, int timeoutMs) throws Exception {
        return send(method, fullUrl, body, token != null ? "X-Assist-Token" : null, token, timeoutMs);
    }

    /** API de la app Omnisync Técnico (token del técnico). */
    static JSONObject tech(String method, String path, JSONObject body, String bearer, int timeoutMs) throws Exception {
        return send(method, SERVER + "/api/public/tech" + path, body, bearer != null ? "Authorization" : null,
                bearer != null ? "Bearer " + bearer : null, timeoutMs);
    }

    /** Descarga un archivo (PDF) de la API del técnico. */
    static byte[] techBytes(String path, String bearer, int timeoutMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(SERVER + "/api/public/tech" + path).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(timeoutMs);
        c.setRequestProperty("Authorization", "Bearer " + bearer);
        int code = c.getResponseCode();
        byte[] data = readAll(code >= 400 ? c.getErrorStream() : c.getInputStream());
        c.disconnect();
        if (code >= 400) {
            String m = "Error " + code;
            try { m = new JSONObject(new String(data, StandardCharsets.UTF_8)).optString("error", m); } catch (Exception ignored) { }
            throw new ApiError(code, m, new JSONObject());
        }
        return data;
    }

    private static JSONObject send(String method, String fullUrl, JSONObject body, String header, String value, int timeoutMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(fullUrl).openConnection();
        c.setRequestMethod(method);
        c.setConnectTimeout(15000);
        c.setReadTimeout(timeoutMs);
        c.setRequestProperty("Accept", "application/json");
        if (header != null) c.setRequestProperty(header, value);
        if (body != null) {
            byte[] b = body.toString().getBytes(StandardCharsets.UTF_8);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            c.setFixedLengthStreamingMode(b.length);
            OutputStream os = c.getOutputStream();
            os.write(b);
            os.close();
        }
        int code = c.getResponseCode();
        byte[] data = readAll(code >= 400 ? c.getErrorStream() : c.getInputStream());
        c.disconnect();
        JSONObject json;
        try {
            json = new JSONObject(new String(data, StandardCharsets.UTF_8));
        } catch (Exception e) {
            throw new Exception("Omnisync respondió algo inesperado (" + code + ")");
        }
        if (code >= 400) throw new ApiError(code, json.optString("error", "Error " + code), json);
        return json.optJSONObject("data") != null ? json.optJSONObject("data") : new JSONObject();
    }

    static final class ApiError extends Exception {
        final int code;
        final JSONObject body;
        ApiError(int code, String msg, JSONObject body) { super(msg); this.code = code; this.body = body; }
    }

    /** Android 15 dibuja bajo las barras del sistema: deja espacio arriba y abajo. */
    static void fitSystemBars(android.view.View v) {
        final int l = v.getPaddingLeft(), t = v.getPaddingTop(), r = v.getPaddingRight(), b = v.getPaddingBottom();
        v.setOnApplyWindowInsetsListener((view, in) -> {
            int top = 0, bottom = 0, left = 0, right = 0;
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets s = in.getInsets(android.view.WindowInsets.Type.systemBars()
                        | android.view.WindowInsets.Type.displayCutout() | android.view.WindowInsets.Type.ime());
                top = s.top; bottom = s.bottom; left = s.left; right = s.right;
            } else {
                top = in.getSystemWindowInsetTop(); bottom = in.getSystemWindowInsetBottom();
                left = in.getSystemWindowInsetLeft(); right = in.getSystemWindowInsetRight();
            }
            view.setPadding(l + left, t + top, r + right, b + bottom);
            return in;
        });
        v.requestApplyInsets();
    }
}
