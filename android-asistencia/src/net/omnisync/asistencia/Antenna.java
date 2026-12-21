package net.omnisync.asistencia;

import java.util.ArrayList;
import java.util.List;

/** Lo que la app necesita de la antena del cliente, sea Ubiquiti o MikroTik. */
interface Antenna {
    /** Entra a la antena. Lanza {@link Fail} con el motivo si no puede. */
    void login() throws Exception;

    /** Enlace actual con el sector. */
    Link link() throws Exception;

    /** Escaneo de redes que ve la antena (puede cortar el enlace unos segundos). */
    List<Seen> scan() throws Exception;

    /**
     * Cambia la antena en un solo paso: sector (SSID y clave WiFi) y/o PPPoE.
     * ssid null = no tocar el radio; pppUser null = no tocar el PPPoE.
     */
    void configure(String ssid, String key, String pppUser, String pppPass) throws Exception;

    /** Usuario PPPoE configurado y MACs de la antena (para reconocer al cliente). */
    Identity identity() throws Exception;

    /** Copia de la configuración actual para devolverla si algo sale mal (null si no se puede). */
    String backup() throws Exception;

    void restore(String backup) throws Exception;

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

    final class Identity {
        String pppoeUser;
        String model;     // modelo de la antena (si la antena lo dice)
        String wifiMac;   // la del radio (por ahí sale el PPPoE); va de primera en macs
        final List<String> macs = new ArrayList<>();
    }

    /**
     * Falla con motivo (ver REASONS en el servidor). El mensaje es técnico y solo
     * va al panel; al cliente se le muestra un texto simple y un código de referencia.
     */
    final class Fail extends Exception {
        final String reason;
        Fail(String reason, String detail) { super(detail); this.reason = reason; }
    }
}
