package net.omnisync.asistencia;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * Deja que la cámara escriba la foto a tamaño completo en un archivo privado
 * de la app (content://<paquete>.files/<nombre>.jpg), sin androidx. El paquete
 * cambia en las apps con nombre e ícono propio de cada técnico.
 */
public class TechFiles extends ContentProvider {
    static Uri uri(android.content.Context c, String name) { return Uri.parse("content://" + c.getPackageName() + ".files/" + name); }

    static File file(android.content.Context c, String name) {
        File dir = new File(c.getCacheDir(), "fotos");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return new File(dir, name.replaceAll("[^a-z0-9_.]", ""));
    }

    @Override public boolean onCreate() { return true; }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = file(getContext(), uri.getLastPathSegment() == null ? "x.jpg" : uri.getLastPathSegment());
        int m = mode.contains("w")
                ? ParcelFileDescriptor.MODE_READ_WRITE | ParcelFileDescriptor.MODE_CREATE | ParcelFileDescriptor.MODE_TRUNCATE
                : ParcelFileDescriptor.MODE_READ_ONLY;
        return ParcelFileDescriptor.open(f, m);
    }

    @Override public String getType(Uri uri) { return String.valueOf(uri.getLastPathSegment()).endsWith(".pdf") ? "application/pdf" : "image/jpeg"; }
    @Override public Cursor query(Uri u, String[] p, String s, String[] a, String o) { return null; }
    @Override public Uri insert(Uri u, ContentValues v) { return null; }
    @Override public int delete(Uri u, String s, String[] a) { return 0; }
    @Override public int update(Uri u, ContentValues v, String s, String[] a) { return 0; }
}
