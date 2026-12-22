package net.omnisync.asistencia;

import android.net.Network;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Antena MikroTik (LDF, SXTsq…) por la API de RouterOS (puerto 8728).
 * Usa el paquete "wireless" (RouterOS 6 y 7 en estos equipos).
 */
final class MikroAntenna implements Antenna {
    private final Network net;
    private final String host, user, pass;
    private final int port;
    private Socket sock;
    private InputStream in;
    private OutputStream out;
    private String wlan = null, profile = null, protocol = null;
    /** Clave NV2 del sector: va aparte de la WPA2. Null o vacía = la que trae la antena. */
    String nv2Key;
    /** Nombre del equipo que se pone junto con el PPPoE. Null = no tocarlo. */
    String deviceName;

    MikroAntenna(Network net, String host, int port, String user, String pass) {
        this.net = net; this.host = host; this.port = port; this.user = user; this.pass = pass;
    }

    // ── Protocolo de la API ──
    private void writeLen(int l) throws Exception {
        if (l < 0x80) out.write(l);
        else if (l < 0x4000) { out.write((l >> 8) | 0x80); out.write(l & 0xff); }
        else if (l < 0x200000) { out.write((l >> 16) | 0xC0); out.write((l >> 8) & 0xff); out.write(l & 0xff); }
        else { out.write((l >> 24) | 0xE0); out.write((l >> 16) & 0xff); out.write((l >> 8) & 0xff); out.write(l & 0xff); }
    }

    private int readByte() throws Exception {
        int b = in.read();
        if (b < 0) throw new Exception("La antena cerró la conexión");
        return b;
    }

    private int readLen() throws Exception {
        int c = readByte();
        if ((c & 0x80) == 0) return c;
        if ((c & 0xC0) == 0x80) return ((c & 0x3F) << 8) | readByte();
        if ((c & 0xE0) == 0xC0) return ((c & 0x1F) << 16) | (readByte() << 8) | readByte();
        if ((c & 0xF0) == 0xE0) return ((c & 0x0F) << 24) | (readByte() << 16) | (readByte() << 8) | readByte();
        return (readByte() << 24) | (readByte() << 16) | (readByte() << 8) | readByte();
    }

    private void send(String... words) throws Exception {
        for (String w : words) {
            byte[] b = w.getBytes(StandardCharsets.UTF_8);
            writeLen(b.length);
            out.write(b);
        }
        out.write(0);
        out.flush();
    }

    /** Ejecuta un comando y devuelve las filas (!re). Lanza el mensaje de !trap. */
    private List<Map<String, String>> cmd(String... words) throws Exception {
        send(words);
        List<Map<String, String>> rows = new ArrayList<>();
        String trap = null;
        while (true) {
            String type = null;
            Map<String, String> row = new HashMap<>();
            while (true) {
                int len = readLen();
                if (len == 0) break;
                byte[] b = new byte[len];
                int r = 0;
                while (r < len) {
                    int n = in.read(b, r, len - r);
                    if (n < 0) throw new Exception("La antena cerró la conexión");
                    r += n;
                }
                String w = new String(b, StandardCharsets.UTF_8);
                if (type == null) { type = w; continue; }
                if (w.startsWith("=")) {
                    int i = w.indexOf('=', 1);
                    if (i > 0) row.put(w.substring(1, i), w.substring(i + 1));
                }
            }
            if ("!re".equals(type)) rows.add(row);
            else if ("!trap".equals(type)) trap = row.get("message");
            else if ("!done".equals(type)) break;
            else if ("!fatal".equals(type)) throw new Exception("La antena rechazó la conexión");
        }
        if (trap != null) throw new Exception(trap);
        return rows;
    }

    @Override
    public void login() throws Exception {
        close();
        sock = net != null ? net.getSocketFactory().createSocket() : new Socket();
        try {
            sock.connect(new InetSocketAddress(host, port), 6000);
        } catch (Exception e) {
            if (String.valueOf(e.getMessage()).contains("ECONNREFUSED"))
                throw new Fail("antena-acceso", "Hay un equipo en " + host + ", pero la API de MikroTik (puerto " + port + ") está apagada: actívala en IP → Services → api");
            throw new Fail("antena-no-encontrada", "Sin respuesta de la API de MikroTik en " + host + ":" + port + " (" + e.getMessage() + ")");
        }
        sock.setSoTimeout(20000);
        in = sock.getInputStream();
        out = sock.getOutputStream();
        try {
            cmd("/login", "=name=" + user, "=password=" + pass);
        } catch (Exception e) {
            throw new Fail("antena-acceso", "MikroTik en " + host + " rechazó el usuario de Ajustes (" + e.getMessage() + ")");
        }
        List<Map<String, String>> w = cmd("/interface/wireless/print");
        if (w.isEmpty()) throw new Fail("antena-acceso", "La MikroTik en " + host + " no tiene interfaz wireless (¿es un router y no la antena?)");
        Map<String, String> first = w.get(0);
        wlan = first.get(".id");
        profile = first.get("security-profile");
        protocol = first.get("wireless-protocol");
    }

    void close() {
        try { if (sock != null) sock.close(); } catch (Exception ignored) { }
        sock = null;
    }

    /** Map.getOrDefault no existe en Android 6. */
    private static String val(Map<String, String> m, String k, String def) {
        String v = m.get(k);
        return v != null ? v : def;
    }

    private static Integer dbm(String s) {
        if (s == null) return null;
        Matcher m = Pattern.compile("-?\\d+").matcher(s);
        return m.find() ? Integer.parseInt(m.group()) : null;
    }

    @Override
    public Link link() throws Exception {
        Link l = new Link();
        List<Map<String, String>> r = cmd("/interface/wireless/monitor", "=.id=" + wlan, "=once=");
        if (r.isEmpty()) return l;
        Map<String, String> m = r.get(0);
        String st = val(m, "status", "");
        l.connected = st.startsWith("connected");
        l.ssid = val(m, "ssid", "");
        if (l.connected) {
            l.signal = dbm(m.get("signal-strength"));
            l.ccq = dbm(m.get("tx-ccq"));
        }
        return l;
    }

    @Override
    public List<Seen> scan() throws Exception {
        List<Map<String, String>> r = cmd("/interface/wireless/scan", "=.id=" + wlan, "=duration=6");
        Map<String, Seen> best = new HashMap<>();
        for (Map<String, String> m : r) {
            String ssid = m.get("ssid");
            Integer sig = dbm(m.get("sig"));
            if (sig == null) sig = dbm(m.get("signal-strength"));
            if (ssid == null || ssid.isEmpty() || sig == null) continue;
            Seen old = best.get(ssid);
            if (old == null || sig > old.signal) best.put(ssid, new Seen(ssid, m.get("address"), sig));
        }
        return new ArrayList<>(best.values());
    }

    private Map<String, String> pppoeClient() throws Exception {
        List<Map<String, String>> r = cmd("/interface/pppoe-client/print");
        return r.isEmpty() ? null : r.get(0);
    }

    @Override
    public void configure(String ssid, String key, String pppUser, String pppPass) throws Exception {
        Map<String, String> pc = null;
        if (pppUser != null) {
            pc = pppoeClient();
            if (pc == null) throw new Fail("plantilla-sin-pppoe", "La MikroTik no tiene ningún pppoe-client en su configuración");
        }
        try {
            if (ssid != null) {
                if (profile != null && !profile.isEmpty() && key != null && !key.isEmpty()) {
                    // Solo la clave: el modo y el tipo de seguridad vienen de la plantilla del kit
                    cmd("/interface/wireless/security-profiles/set", "=numbers=" + profile,
                            "=wpa-pre-shared-key=" + key, "=wpa2-pre-shared-key=" + key);
                }
                List<String> set = new ArrayList<>();
                Collections.addAll(set, "/interface/wireless/set", "=.id=" + wlan, "=ssid=" + ssid);
                if (nv2Key != null && !nv2Key.isEmpty()) {
                    set.add("=nv2-security=enabled");
                    set.add("=nv2-preshared-key=" + nv2Key);
                    // Una antena fija en 802.11 no vería la torre NV2; "any" usa el protocolo de la torre
                    if (protocol != null && !protocol.contains("nv2") && !protocol.equals("any")) set.add("=wireless-protocol=any");
                }
                cmd(set.toArray(new String[0]));
            }
            if (pc != null) {
                cmd("/interface/pppoe-client/set", "=.id=" + pc.get(".id"), "=user=" + pppUser,
                        "=password=" + (pppPass == null ? "" : pppPass), "=disabled=no");
                if (deviceName != null && !deviceName.isEmpty()) {
                    try { cmd("/system/identity/set", "=name=" + deviceName); } catch (Exception ignored) { }
                    // Radio Name: con el que se ve el cliente en la torre. Si no acepta uno largo, va recortado
                    try { cmd("/interface/wireless/set", "=.id=" + wlan, "=radio-name=" + deviceName); }
                    catch (Exception longName) {
                        if (deviceName.length() > 15) try { cmd("/interface/wireless/set", "=.id=" + wlan, "=radio-name=" + deviceName.substring(0, 15)); } catch (Exception ignored) { }
                    }
                }
            }
        } catch (Fail f) {
            throw f;
        } catch (Exception e) {
            throw new Fail("configurar", "RouterOS rechazó el cambio: " + e.getMessage());
        }
    }

    @Override
    public Identity identity() throws Exception {
        Identity id = new Identity();
        Map<String, String> pc = pppoeClient();
        if (pc != null && !"true".equals(pc.get("disabled"))) {
            String u = pc.get("user");
            if (u != null && !u.trim().isEmpty()) id.pppoeUser = u.trim();
        }
        // Primero la del WiFi: /interface/print empieza por ether1 (LAN)
        for (Map<String, String> w : cmd("/interface/wireless/print")) {
            String mac = w.get("mac-address");
            if (!String.valueOf(wlan).equals(w.get(".id")) || mac == null || mac.isEmpty() || mac.startsWith("00:00:00")) continue;
            id.wifiMac = mac.toUpperCase(java.util.Locale.ROOT);
            id.macs.add(id.wifiMac);
        }
        for (Map<String, String> i : cmd("/interface/print")) {
            String mac = i.get("mac-address");
            if (mac == null || mac.isEmpty() || mac.startsWith("00:00:00")) continue;
            mac = mac.toUpperCase(java.util.Locale.ROOT);
            if (!id.macs.contains(mac)) id.macs.add(mac);
        }
        try {
            List<Map<String, String>> r = cmd("/system/resource/print");
            if (!r.isEmpty()) id.model = r.get(0).get("board-name");
        } catch (Exception ignored) { }
        return id;
    }

    /** El PPPoE y los nombres del equipo (lo que la app cambia además del sector). Null si RouterOS no muestra la clave. */
    @Override
    public String backup() throws Exception {
        Map<String, String> pc = pppoeClient();
        if (pc == null || !pc.containsKey("password")) return null;
        String identity = "", radio = "";
        try {
            List<Map<String, String>> i = cmd("/system/identity/print");
            if (!i.isEmpty()) identity = val(i.get(0), "name", "");
            for (Map<String, String> w : cmd("/interface/wireless/print")) if (String.valueOf(wlan).equals(w.get(".id"))) radio = val(w, "radio-name", "");
        } catch (Exception ignored) { }
        return pc.get(".id") + "\n" + val(pc, "user", "") + "\n" + pc.get("password") + "\n" + val(pc, "disabled", "false") + "\n" + identity + "\n" + radio;
    }

    @Override
    public void restore(String backup) throws Exception {
        if (backup == null) return;
        String[] p = backup.split("\n", -1);
        if (p.length < 4) return;
        try { link(); } catch (Exception e) { login(); }
        cmd("/interface/pppoe-client/set", "=.id=" + p[0], "=user=" + p[1], "=password=" + p[2],
                "=disabled=" + ("true".equals(p[3]) ? "yes" : "no"));
        if (p.length < 6) return;
        try { if (!p[4].isEmpty()) cmd("/system/identity/set", "=name=" + p[4]); } catch (Exception ignored) { }
        try { if (!p[5].isEmpty()) cmd("/interface/wireless/set", "=.id=" + wlan, "=radio-name=" + p[5]); } catch (Exception ignored) { }
    }
}
