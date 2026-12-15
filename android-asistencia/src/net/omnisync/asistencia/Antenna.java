package net.omnisync.asistencia;

import java.util.List;

/** Lo que la app necesita de la antena del kit, sea Ubiquiti o MikroTik. */
interface Antenna {
    /** Entra a la antena. Lanza excepción con un mensaje para el cliente si no puede. */
    void login() throws Exception;

    /** Enlace actual con el sector. */
    Link link() throws Exception;

    /** Escaneo de redes que ve la antena (puede cortar el enlace unos segundos). */
    List<Seen> scan() throws Exception;

    /** Conecta la antena a ese sector (SSID y clave WiFi). */
    void setSector(String ssid, String key) throws Exception;

    final class Link {
        boolean connected;
        String ssid = "";
        Integer signal;   // dBm
        Integer ccq;      // %
    }

    final class Seen {
        String ssid;
        String mac;
        int signal;       // dBm
        Seen(String ssid, String mac, int signal) { this.ssid = ssid; this.mac = mac; this.signal = signal; }
    }
}
