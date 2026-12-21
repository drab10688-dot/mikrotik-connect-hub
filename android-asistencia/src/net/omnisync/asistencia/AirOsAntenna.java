package net.omnisync.asistencia;

import android.net.Network;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * Antena Ubiquiti airMAX (LiteBeam M5, airOS 6 / 8) por su página web.
 * Login igual que el navegador (cookie + login.cgi), señal en status.cgi,
 * escaneo en survey.json.cgi y cambio de sector subiendo la configuración.
 */
final class AirOsAntenna implements Antenna {
    private final Network net;
    private final String host, user, pass;
    private String base;
    private final Map<String, String> jar = new LinkedHashMap<>();

    AirOsAntenna(Network net, String host, String user, String pass) {
        this.net = net; this.host = host; this.user = user; this.pass = pass;
    }

    private static SSLContext trustAll;
    static {
        try {
            trustAll = SSLContext.getInstance("TLS");
            trustAll.init(null, new TrustManager[]{new X509TrustManager() {
                public void checkClientTrusted(X509Certificate[] c, String a) { }
                public void checkServerTrusted(X509Certificate[] c, String a) { }
                public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            }}, null);
        } catch (Exception ignored) { }
    }

    private HttpURLConnection open(String path) throws Exception {
        URL u = new URL(base + path);
        HttpURLConnection c = (HttpURLConnection) (net != null ? net.openConnection(u) : u.openConnection());
        if (c instanceof HttpsURLConnection && trustAll != null) {
            // Certificado propio de la antena (solo para la IP LAN de la antena del kit)
            ((HttpsURLConnection) c).setSSLSocketFactory(trustAll.getSocketFactory());
            ((HttpsURLConnection) c).setHostnameVerifier((h, s) -> host.equals(h));
        }
        c.setConnectTimeout(6000);
        c.setReadTimeout(20000);
        c.setInstanceFollowRedirects(false);
        c.setUseCaches(false);
        c.setRequestProperty("User-Agent", "Mozilla/5.0");
        if (!jar.isEmpty()) c.setRequestProperty("Cookie", cookies());
        return c;
    }

    private String cookies() {
        StringBuilder sb = new StringBuilder();
        for (String v : jar.values()) { if (sb.length() > 0) sb.append("; "); sb.append(v); }
        return sb.toString();
    }

    private void keep(HttpURLConnection c) {
        List<String> sc = c.getHeaderFields().get("Set-Cookie");
        if (sc == null) sc = c.getHeaderFields().get("set-cookie");
        if (sc == null) return;
        for (String raw : sc) {
            String kv = raw.split(";")[0].trim();
            int i = kv.indexOf('=');
            if (i <= 0) continue;
            String name = kv.substring(0, i), val = kv.substring(i + 1);
            if ("deleted".equalsIgnoreCase(val)) jar.remove(name); else jar.put(name, kv);
        }
    }

    private String get(String path) throws Exception {
        HttpURLConnection c = open(path);
        int code = c.getResponseCode();
        keep(c);
        byte[] b = Net.readAll(code >= 400 ? c.getErrorStream() : c.getInputStream());
        c.disconnect();
        String loc = c.getHeaderField("Location");
        if ((code == 302 || code == 301) && loc != null && loc.contains("login")) throw new Exception("sesion");
        return new String(b, StandardCharsets.UTF_8);
    }

    private static String enc(String s) throws Exception {
        return URLEncoder.encode(s == null ? "" : s, "UTF-8").replace("*", "%2A");
    }

    @Override
    public void login() throws Exception {
        Exception last = null;
        for (String scheme : new String[]{"https", "http"}) {
            base = scheme + "://" + host;
            jar.clear();
            try {
                HttpURLConnection c = open("/");
                c.getResponseCode();
                keep(c);
                String loc = c.getHeaderField("Location");
                c.disconnect();
                if (loc != null && loc.contains("cookiechecker")) {
                    HttpURLConnection k = open(loc.startsWith("http") ? loc.replaceFirst("^https?://[^/]+", "") : (loc.startsWith("/") ? loc : "/" + loc));
                    k.getResponseCode(); keep(k); k.disconnect();
                }
                HttpURLConnection g = open("/login.cgi?uri=/index.html");
                g.getResponseCode(); keep(g); g.disconnect();
                byte[] body = ("username=" + enc(user) + "&password=" + enc(pass) + "&uri=%2Fstatus.cgi&Submit=Login").getBytes(StandardCharsets.UTF_8);
                HttpURLConnection p = open("/login.cgi");
                p.setRequestMethod("POST");
                p.setDoOutput(true);
                p.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                p.setRequestProperty("Referer", base + "/login.cgi?uri=/index.html");
                p.setFixedLengthStreamingMode(body.length);
                OutputStream os = p.getOutputStream(); os.write(body); os.close();
                p.getResponseCode(); keep(p); p.disconnect();
                // Comprobación: status.cgi responde JSON solo con sesión válida
                String st = get("/status.cgi");
                new JSONObject(st.substring(st.indexOf('{')));
                return;
            } catch (Exception e) {
                last = e;
            }
        }
        if (last != null && "sesion".equals(last.getMessage())) {
            throw new Fail("antena-acceso", "Ubiquiti en " + host + " rechazó el usuario y la clave de Ajustes");
        }
        throw new Fail("antena-no-encontrada", "Sin respuesta de la página web de una Ubiquiti en " + host
                + (last != null && last.getMessage() != null ? " (" + last.getMessage() + ")" : ""));
    }

    private JSONObject status() throws Exception {
        String st;
        try { st = get("/status.cgi"); } catch (Exception e) { login(); st = get("/status.cgi"); }
        return new JSONObject(st.substring(st.indexOf('{')));
    }

    @Override
    public Link link() throws Exception {
        JSONObject w = status().optJSONObject("wireless");
        Link l = new Link();
        if (w == null) return l;
        l.ssid = w.optString("essid", "");
        int sig = w.optInt("signal", 0);
        String apmac = w.optString("apmac", "");
        l.connected = sig != 0 && !apmac.isEmpty() && !apmac.startsWith("00:00:00");
        if (l.connected) {
            l.signal = sig;
            int ccq = w.optInt("ccq", -1);
            if (ccq >= 0) l.ccq = ccq > 100 ? ccq / 10 : ccq;
        }
        return l;
    }

    @Override
    public List<Seen> scan() throws Exception {
        String s;
        try { s = get("/survey.json.cgi?iface=ath0"); } catch (Exception e) { login(); s = get("/survey.json.cgi?iface=ath0"); }
        int i = s.indexOf('[');
        JSONArray arr = new JSONArray(i >= 0 ? s.substring(i) : "[]");
        Map<String, Seen> best = new HashMap<>();
        for (int k = 0; k < arr.length(); k++) {
            JSONObject o = arr.getJSONObject(k);
            String ssid = o.optString("essid", "");
            int sig = o.has("signal_level") ? o.optInt("signal_level") : o.optInt("signal", 0);
            if (ssid.isEmpty() || sig == 0) continue;
            Seen old = best.get(ssid);
            if (old == null || sig > old.signal) best.put(ssid, new Seen(ssid, o.optString("mac", ""), sig));
        }
        return new ArrayList<>(best.values());
    }

    private String readCfg() throws Exception {
        String cfg;
        try { cfg = get("/cfg.cgi"); } catch (Exception e) { login(); cfg = get("/cfg.cgi"); }
        if (!cfg.contains("wireless.1.ssid")) throw new Fail("configurar", "No se pudo leer system.cfg de la Ubiquiti");
        return cfg;
    }

    private static String value(String cfg, String key) {
        for (String line : cfg.split("\n")) {
            String l = line.replace("\r", "");
            if (l.startsWith(key + "=")) return l.substring(key.length() + 1);
        }
        return null;
    }

    /** MAC del radio (ath0) en status.cgi; null si no viene. */
    static String wifiMac(String status) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("\"ifname\"\\s*:\\s*\"ath0\"[^{}]*?\"hwaddr\"\\s*:\\s*\"([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\"").matcher(status);
        if (!m.find()) return null;
        String mac = m.group(1).toUpperCase(java.util.Locale.ROOT);
        return mac.startsWith("00:00:00") ? null : mac;
    }

    /** PPPoE activo en la plantilla (modo router con PPPoE). */
    private static boolean pppoeOn(String cfg) {
        return value(cfg, "ppp.1.name") != null
                && !"disabled".equals(value(cfg, "ppp.status")) && !"disabled".equals(value(cfg, "ppp.1.status"));
    }

    /**
     * Cambia sector y/o PPPoE en system.cfg, lo sube y lo aplica en un solo paso
     * (la antena reinicia el radio una sola vez).
     */
    /** Nombre del equipo que se pone junto con el PPPoE. Null = no tocarlo. */
    String deviceName;

    @Override
    public void configure(String ssid, String key, String pppUser, String pppPass) throws Exception {
        String cfg = readCfg();
        boolean ppp = pppUser != null;
        if (ppp && !pppoeOn(cfg)) throw new Fail("plantilla-sin-pppoe", "La Ubiquiti no tiene PPPoE activo (ppp.1.name) en su configuración");
        boolean passDone = false;
        StringBuilder sb = new StringBuilder();
        for (String line : cfg.split("\n")) {
            String l = line.replace("\r", "");
            if (l.isEmpty()) continue;
            if (ssid != null) {
                if (l.startsWith("wireless.1.ssid=")) l = "wireless.1.ssid=" + ssid;
                else if (l.startsWith("wireless.1.ap=")) l = "wireless.1.ap=";           // sin bloqueo a un AP viejo
                else if (l.matches("wpasupplicant\\.profile\\.1\\.network\\.\\d+\\.ssid=.*")) l = l.substring(0, l.indexOf('=') + 1) + ssid;
                else if (key != null && !key.isEmpty() && l.matches("wpasupplicant\\.profile\\.1\\.network\\.\\d+\\.psk=.*")) l = l.substring(0, l.indexOf('=') + 1) + key;
            }
            if (ppp) {
                if (deviceName != null && !deviceName.isEmpty() && l.startsWith("resolv.host.1.name=")) l = "resolv.host.1.name=" + deviceName;
                else if (l.startsWith("ppp.1.name=")) l = "ppp.1.name=" + pppUser;
                else if (l.startsWith("ppp.1.password=")) { l = "ppp.1.password=" + (pppPass == null ? "" : pppPass); passDone = true; }
            }
            sb.append(l).append('\n');
        }
        if (ppp && !passDone) sb.append("ppp.1.password=").append(pppPass == null ? "" : pppPass).append('\n');
        upload(sb.toString());
    }

    @Override
    public Identity identity() throws Exception {
        Identity id = new Identity();
        String cfg = readCfg();
        if (pppoeOn(cfg)) {
            String u = value(cfg, "ppp.1.name");
            if (u != null && !u.trim().isEmpty()) id.pppoeUser = u.trim();
        }
        // MACs de las interfaces (el PPPoE sale por el radio, ath0)
        String st;
        try { st = get("/status.cgi"); } catch (Exception e) { login(); st = get("/status.cgi"); }
        id.wifiMac = wifiMac(st);
        if (id.wifiMac != null) id.macs.add(id.wifiMac);
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("\"hwaddr\"\\s*:\\s*\"([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\"").matcher(st);
        while (m.find()) {
            String mac = m.group(1).toUpperCase(java.util.Locale.ROOT);
            if (!mac.startsWith("00:00:00") && !id.macs.contains(mac)) id.macs.add(mac);
        }
        java.util.regex.Matcher dm = java.util.regex.Pattern.compile("\"devmodel\"\\s*:\\s*\"([^\"]{1,60})\"").matcher(st);
        if (dm.find()) id.model = dm.group(1);
        return id;
    }

    @Override
    public String backup() throws Exception { return readCfg(); }

    @Override
    public void restore(String backup) throws Exception {
        if (backup == null || !backup.contains("wireless.1.ssid")) return;
        try { upload(backup); } catch (Exception e) { login(); upload(backup); }
    }

    /** Sube system.cfg como "Upload configuration" de la página Sistema y lo aplica. */
    private void upload(String text) throws Exception {
        String bnd = "----omni" + System.currentTimeMillis();
        byte[] head = ("--" + bnd + "\r\nContent-Disposition: form-data; name=\"cfgfile\"; filename=\"system.cfg\"\r\n" +
                "Content-Type: application/octet-stream\r\n\r\n").getBytes(StandardCharsets.UTF_8);
        byte[] data = text.getBytes(StandardCharsets.UTF_8);
        byte[] tail = ("\r\n--" + bnd + "\r\nContent-Disposition: form-data; name=\"cfgupload\"\r\n\r\nUpload\r\n--" + bnd + "--\r\n").getBytes(StandardCharsets.UTF_8);
        HttpURLConnection p = open("/system.cgi");
        p.setRequestMethod("POST");
        p.setDoOutput(true);
        p.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + bnd);
        p.setFixedLengthStreamingMode(head.length + data.length + tail.length);
        OutputStream os = p.getOutputStream(); os.write(head); os.write(data); os.write(tail); os.close();
        int code = p.getResponseCode(); keep(p); p.disconnect();
        if (code >= 400) throw new Fail("configurar", "La Ubiquiti no aceptó system.cfg (HTTP " + code + ")");
        // Aplicar (airOS guarda y reinicia los servicios)
        HttpURLConnection a = open("/apply.cgi");
        try { a.getResponseCode(); keep(a); } catch (Exception ignored) { } finally { a.disconnect(); }
    }
}
