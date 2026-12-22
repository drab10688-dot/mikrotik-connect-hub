package net.omnisync.asistencia;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Datos que quedan en el celular (sesión y sectores del técnico, kit del cliente)
 * cifrados con AES-GCM. La llave vive en el Android Keystore: no sale del celular ni la app la ve.
 */
final class Safe {
    private static final String ALIAS = "omnisync_tecnico";
    private Safe() {}

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("tech", Context.MODE_PRIVATE); }

    private static synchronized SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        SecretKey k = (SecretKey) ks.getKey(ALIAS, null);
        if (k != null) return k;
        KeyGenerator g = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        g.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());
        return g.generateKey();
    }

    /** Guarda cifrado. Si el celular no puede cifrar, no guarda nada. */
    static void put(Context c, String name, String value) { put(prefs(c), name, value); }

    static void put(SharedPreferences p, String name, String value) {
        SharedPreferences.Editor e = p.edit().remove(name);
        try {
            Cipher x = Cipher.getInstance("AES/GCM/NoPadding");
            x.init(Cipher.ENCRYPT_MODE, key());
            byte[] iv = x.getIV(), d = x.doFinal(value.getBytes(StandardCharsets.UTF_8));
            e.putString(name + "_c", Base64.encodeToString(iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(d, Base64.NO_WRAP));
        } catch (Exception ex) {
            e.remove(name + "_c");
        }
        e.apply();
    }

    static String get(Context c, String name) { return get(prefs(c), name); }

    static String get(SharedPreferences p, String name) {
        String plain = p.getString(name, null);
        if (plain != null) { put(p, name, plain); return plain; }   // versiones anteriores lo guardaban sin cifrar
        String v = p.getString(name + "_c", null);
        if (v == null) return null;
        try {
            int i = v.indexOf(':');
            Cipher x = Cipher.getInstance("AES/GCM/NoPadding");
            x.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(v.substring(0, i), Base64.NO_WRAP)));
            return new String(x.doFinal(Base64.decode(v.substring(i + 1), Base64.NO_WRAP)), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null;
        }
    }

    /** Cerrar sesión: se va el acceso y también los sectores y claves guardados. */
    static void clear(Context c) {
        prefs(c).edit().remove("token").remove("token_c").remove("me").remove("me_c").remove("errors").remove("errors_c").apply();
    }
}
