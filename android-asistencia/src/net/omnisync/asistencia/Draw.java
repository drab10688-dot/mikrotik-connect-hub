package net.omnisync.asistencia;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PathMeasure;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.view.View;

/**
 * Dibujos y animaciones de la instalación guiada, hechos a mano con Canvas
 * (sin imágenes ni librerías): cables de cada PoE, montaje, WiFi, radar
 * hacia la torre, medidor de señal, escaneo, barra de pasos y "¡listo!".
 */
final class Draw {
    static final int BLUE = Color.parseColor("#1f6f8b");
    static final int TEAL = Color.parseColor("#14b8a6");
    static final int C1 = Color.parseColor("#f97316");   // cable antena ↔ PoE
    static final int C2 = Color.parseColor("#2563eb");   // cable PoE ↔ router
    static final int C3 = Color.parseColor("#16a34a");   // corriente
    static final int INK = Color.parseColor("#1e293b");
    static final int SOFT = Color.parseColor("#94a3b8");

    private Draw() { }

    /** Base: densidad, pinceles y animación continua. */
    abstract static class Base extends View {
        final float d;
        final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
        final Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
        final Paint txt = new Paint(Paint.ANTI_ALIAS_FLAG);
        float t = 0;          // segundos desde que se mostró
        private long start = 0;
        private final int heightDp;

        Base(Context c, int heightDp) {
            super(c);
            this.heightDp = heightDp;
            d = c.getResources().getDisplayMetrics().density;
            line.setStyle(Paint.Style.STROKE);
            line.setStrokeCap(Paint.Cap.ROUND);
            line.setStrokeJoin(Paint.Join.ROUND);
            txt.setTextAlign(Paint.Align.CENTER);
            txt.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
        }

        @Override
        protected void onMeasure(int w, int h) {
            setMeasuredDimension(MeasureSpec.getSize(w), (int) (heightDp * d));
        }

        @Override
        protected final void onDraw(Canvas c) {
            long now = System.currentTimeMillis();
            if (start == 0) start = now;
            t = (now - start) / 1000f;
            paint(c, getWidth(), getHeight());
            if (animated()) postInvalidateOnAnimation();
        }

        boolean animated() { return true; }

        abstract void paint(Canvas c, float w, float h);

        void label(Canvas c, String s, float x, float y, float sp, int color) {
            txt.setColor(color);
            txt.setTextSize(sp * d);
            c.drawText(s, x, y, txt);
        }

        void rrect(Canvas c, float l, float tp, float r, float b, float rad, int color) {
            fill.setStyle(Paint.Style.FILL);
            fill.setColor(color);
            c.drawRoundRect(new RectF(l, tp, r, b), rad, rad, fill);
        }

        void stroke(Canvas c, float l, float tp, float r, float b, float rad, int color, float width) {
            line.setPathEffect(null);
            line.setColor(color);
            line.setStrokeWidth(width);
            c.drawRoundRect(new RectF(l, tp, r, b), rad, rad, line);
        }

        /** Cable con "corriente" animada a lo largo. */
        void cable(Canvas c, Path p, int color) {
            line.setColor(color);
            line.setStrokeWidth(5 * d);
            line.setPathEffect(null);
            line.setAlpha(110);
            c.drawPath(p, line);
            line.setAlpha(255);
            line.setPathEffect(new DashPathEffect(new float[]{10 * d, 14 * d}, -t * 40 * d));
            c.drawPath(p, line);
            line.setPathEffect(null);
        }

        void badge(Canvas c, Path p, String n, int color) {
            PathMeasure pm = new PathMeasure(p, false);
            float[] pos = new float[2];
            pm.getPosTan(pm.getLength() / 2, pos, null);
            fill.setColor(Color.WHITE);
            c.drawCircle(pos[0], pos[1], 13 * d, fill);
            fill.setColor(color);
            c.drawCircle(pos[0], pos[1], 11 * d, fill);
            label(c, n, pos[0], pos[1] + 5 * d, 14, Color.WHITE);
        }

        /** Puerto RJ45 visto de frente. */
        void port(Canvas c, float cx, float cy, int ring) {
            float s = 13 * d;
            rrect(c, cx - s, cy - s * 0.8f, cx + s, cy + s * 0.8f, 3 * d, Color.parseColor("#e5e7eb"));
            rrect(c, cx - s * 0.7f, cy - s * 0.5f, cx + s * 0.7f, cy + s * 0.55f, 2 * d, Color.parseColor("#374151"));
            if (ring != 0) stroke(c, cx - s - 3 * d, cy - s * 0.8f - 3 * d, cx + s + 3 * d, cy + s * 0.8f + 3 * d, 5 * d, ring, 3 * d);
        }

        void antenna(Canvas c, float cx, float cy, float s) {
            // Plato con la "radio" detrás, como una LiteBeam / LDF
            fill.setColor(Color.parseColor("#cbd5e1"));
            c.drawOval(new RectF(cx - s, cy - s * 0.9f, cx + s, cy + s * 0.9f), fill);
            fill.setColor(Color.parseColor("#f1f5f9"));
            c.drawOval(new RectF(cx - s * 0.75f, cy - s * 0.68f, cx + s * 0.75f, cy + s * 0.68f), fill);
            rrect(c, cx - s * 0.22f, cy - s * 0.3f, cx + s * 0.22f, cy + s * 0.3f, 4 * d, Color.parseColor("#64748b"));
        }

        void router(Canvas c, float cx, float cy, float w, int wanRing) {
            float h = w * 0.28f;
            line.setColor(INK); line.setStrokeWidth(3 * d); line.setPathEffect(null);
            c.drawLine(cx - w * 0.3f, cy - h / 2, cx - w * 0.36f, cy - h * 1.5f, line);
            c.drawLine(cx + w * 0.3f, cy - h / 2, cx + w * 0.36f, cy - h * 1.5f, line);
            rrect(c, cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, 8 * d, INK);
            port(c, cx - w * 0.28f, cy, wanRing);
            port(c, cx + w * 0.02f, cy, 0);
            port(c, cx + w * 0.28f, cy, 0);
            label(c, "WAN / Internet", cx - w * 0.28f, cy + h / 2 + 16 * d, 11, wanRing != 0 ? wanRing : SOFT);
            label(c, "Router", cx + w * 0.2f, cy + h / 2 + 16 * d, 11, SOFT);
        }

        void outlet(Canvas c, float cx, float cy) {
            float s = 16 * d;
            rrect(c, cx - s, cy - s, cx + s, cy + s, 6 * d, Color.parseColor("#f8fafc"));
            stroke(c, cx - s, cy - s, cx + s, cy + s, 6 * d, SOFT, 2 * d);
            rrect(c, cx - 7 * d, cy - 7 * d, cx - 4 * d, cy + 4 * d, d, INK);
            rrect(c, cx + 4 * d, cy - 7 * d, cx + 7 * d, cy + 4 * d, d, INK);
            label(c, "Enchufe", cx, cy + s + 14 * d, 11, SOFT);
        }
    }

    /** Diagrama de cables del kit, según la marca. */
    static final class Cables extends Base {
        private final boolean ubnt;

        Cables(Context c, boolean ubnt) { super(c, 330); this.ubnt = ubnt; }

        @Override
        void paint(Canvas c, float w, float h) {
            float ax = w * 0.22f, ay = h * 0.13f;
            antenna(c, ax, ay, 30 * d);
            label(c, "Antena", ax, ay + 44 * d, 12, INK);
            float rx = w * 0.5f, ry = h * 0.84f;
            router(c, rx, ry, Math.min(w * 0.6f, 230 * d), C2);

            if (ubnt) {
                // PoE Ubiquiti: caja negra con LAN (izq.) y POE (der.)
                float bx = w * 0.5f, by = h * 0.47f, bw = Math.min(w * 0.42f, 170 * d), bh = 62 * d;
                rrect(c, bx - bw / 2, by - bh / 2, bx + bw / 2, by + bh / 2, 10 * d, Color.parseColor("#27272a"));
                float lanX = bx - bw * 0.22f, poeX = bx + bw * 0.22f;
                port(c, lanX, by + 6 * d, C2);
                port(c, poeX, by + 6 * d, C1);
                label(c, "LAN", lanX, by - 16 * d, 12, Color.WHITE);
                label(c, "POE", poeX, by - 16 * d, 12, Color.WHITE);
                label(c, "Adaptador PoE", bx, by + bh / 2 + 16 * d, 11, SOFT);

                Path p1 = new Path();
                p1.moveTo(ax + 30 * d, ay);
                p1.cubicTo(ax + 90 * d, ay, poeX, by - 80 * d, poeX, by - 2 * d);
                cable(c, p1, C1); badge(c, p1, "1", C1);
                rrect(c, poeX - 20 * d, by - 30 * d, poeX + 20 * d, by - 11 * d, 4 * d, Color.parseColor("#27272a"));
                label(c, "POE", poeX, by - 16 * d, 12, Color.WHITE);

                Path p2 = new Path();
                p2.moveTo(lanX, by + 14 * d);
                p2.cubicTo(lanX, ry - 70 * d, rx - Math.min(w * 0.6f, 230 * d) * 0.28f, ry - 80 * d, rx - Math.min(w * 0.6f, 230 * d) * 0.28f, ry - 8 * d);
                cable(c, p2, C2); badge(c, p2, "2", C2);

                float ox = w * 0.88f, oy = by;
                outlet(c, ox, oy);
                Path p3 = new Path();
                p3.moveTo(bx + bw / 2, by + 20 * d);
                p3.cubicTo(bx + bw / 2 + 30 * d, by + 30 * d, ox - 40 * d, oy, ox - 16 * d, oy);
                cable(c, p3, C3); badge(c, p3, "3", C3);
            } else {
                // Inyector MikroTik: "Data+Power" (hembra), conector macho al router y entrada de la fuente
                float bx = w * 0.42f, by = h * 0.47f, bw = 70 * d, bh = 34 * d;
                rrect(c, bx - bw / 2, by - bh / 2, bx + bw / 2, by + bh / 2, 8 * d, Color.parseColor("#f1f5f9"));
                stroke(c, bx - bw / 2, by - bh / 2, bx + bw / 2, by + bh / 2, 8 * d, SOFT, 2 * d);
                port(c, bx - bw / 2 + 16 * d, by, C1);
                label(c, "Data+Power", bx - 8 * d, by - bh / 2 - 8 * d, 11, C1);
                label(c, "Inyector", bx - bw / 2 - 34 * d, by + 5 * d, 11, SOFT);
                // Entrada redonda de corriente
                fill.setColor(INK);
                c.drawCircle(bx + bw / 2 + 10 * d, by, 7 * d, fill);

                Path p1 = new Path();
                p1.moveTo(ax + 30 * d, ay);
                p1.cubicTo(ax + 80 * d, ay, bx - bw / 2 + 16 * d, by - 70 * d, bx - bw / 2 + 16 * d, by - 10 * d);
                cable(c, p1, C1); badge(c, p1, "1", C1);

                float wanX = rx - Math.min(w * 0.6f, 230 * d) * 0.28f;
                Path p2 = new Path();
                p2.moveTo(bx, by + bh / 2);
                p2.cubicTo(bx, ry - 60 * d, wanX, ry - 70 * d, wanX, ry - 8 * d);
                cable(c, p2, C2); badge(c, p2, "2", C2);

                // Fuente (adaptador) enchufada
                float fx = w * 0.84f, fy = by;
                rrect(c, fx - 22 * d, fy - 18 * d, fx + 22 * d, fy + 18 * d, 6 * d, INK);
                label(c, "Fuente", fx, fy + 4 * d, 11, Color.WHITE);
                label(c, "a la pared", fx, fy + 32 * d, 11, SOFT);
                Path p3 = new Path();
                p3.moveTo(fx - 22 * d, fy);
                p3.cubicTo(fx - 50 * d, fy + 20 * d, bx + bw / 2 + 40 * d, by + 10 * d, bx + bw / 2 + 16 * d, by);
                cable(c, p3, C3); badge(c, p3, "3", C3);
            }
        }
    }

    /** Montaje: bien (alta, con vista a la torre) y mal (árbol en medio). */
    static final class Mount extends Base {
        Mount(Context c) { super(c, 190); }

        @Override boolean animated() { return true; }

        private void scene(Canvas c, float l, float r, float h, boolean ok) {
            float g = h * 0.86f;
            fill.setColor(Color.parseColor("#ecfdf5"));
            c.drawRect(l, g, r, h, fill);
            float w = r - l;
            // Casa
            float hx = l + w * 0.22f;
            rrect(c, hx - 26 * d, g - 44 * d, hx + 26 * d, g, 3 * d, Color.parseColor("#e2e8f0"));
            Path roof = new Path();
            roof.moveTo(hx - 34 * d, g - 44 * d); roof.lineTo(hx, g - 70 * d); roof.lineTo(hx + 34 * d, g - 44 * d); roof.close();
            fill.setColor(Color.parseColor("#94a3b8")); c.drawPath(roof, fill);
            // Mástil y antena
            line.setPathEffect(null); line.setColor(INK); line.setStrokeWidth(3 * d);
            float mastTop = g - 118 * d;
            c.drawLine(hx + 14 * d, g - 52 * d, hx + 14 * d, mastTop, line);
            antenna(c, hx + 24 * d, mastTop + 4 * d, 11 * d);
            // Torre
            float tx = r - w * 0.14f;
            line.setColor(Color.parseColor("#475569")); line.setStrokeWidth(2.5f * d);
            c.drawLine(tx - 14 * d, g, tx, g - 140 * d, line);
            c.drawLine(tx + 14 * d, g, tx, g - 140 * d, line);
            for (int i = 1; i < 5; i++) {
                float y = g - i * 28 * d, k = 14 * d * (1 - i / 5f);
                c.drawLine(tx - k, y, tx + k, y, line);
            }
            // Obstáculo
            if (!ok) {
                float ox = l + w * 0.58f;
                fill.setColor(Color.parseColor("#854d0e")); c.drawRect(ox - 4 * d, g - 40 * d, ox + 4 * d, g, fill);
                fill.setColor(Color.parseColor("#16a34a")); c.drawCircle(ox, g - 70 * d, 34 * d, fill);
            }
            // Línea de vista animada
            Path p = new Path();
            p.moveTo(hx + 30 * d, mastTop + 4 * d);
            p.lineTo(tx, g - 130 * d);
            line.setStrokeWidth(3 * d);
            line.setColor(ok ? C3 : Color.parseColor("#dc2626"));
            line.setPathEffect(new DashPathEffect(new float[]{8 * d, 8 * d}, -t * 30 * d));
            c.drawPath(p, line);
            line.setPathEffect(null);
            label(c, ok ? "✓ Alta y sin obstáculos" : "✗ Árbol o casa en medio", (l + r) / 2, 16 * d, 12, ok ? C3 : Color.parseColor("#dc2626"));
        }

        @Override
        void paint(Canvas c, float w, float h) {
            scene(c, 0, w / 2 - 6 * d, h, true);
            scene(c, w / 2 + 6 * d, w, h, false);
        }
    }

    /** Celular conectándose al WiFi del router (ondas animadas). */
    static final class Wifi extends Base {
        Wifi(Context c) { super(c, 150); }

        @Override
        void paint(Canvas c, float w, float h) {
            float rx = w * 0.3f, ry = h * 0.6f;
            router(c, rx, ry, Math.min(w * 0.42f, 160 * d), 0);
            // Celular
            float px = w * 0.78f, py = h * 0.5f;
            rrect(c, px - 22 * d, py - 40 * d, px + 22 * d, py + 40 * d, 8 * d, INK);
            rrect(c, px - 18 * d, py - 32 * d, px + 18 * d, py + 30 * d, 4 * d, Color.parseColor("#e0f2fe"));
            // Ondas
            line.setPathEffect(null); line.setStrokeWidth(3 * d);
            for (int i = 0; i < 3; i++) {
                float ph = (t * 0.8f + i / 3f) % 1f;
                line.setColor(BLUE);
                line.setAlpha((int) (255 * (1 - ph)));
                float r = (20 + ph * 60) * d;
                c.drawArc(new RectF(rx + 30 * d - r, ry - 40 * d - r, rx + 30 * d + r, ry - 40 * d + r), -45, 70, false, line);
            }
            line.setAlpha(255);
            label(c, "WiFi del router", (rx + px) / 2, 16 * d, 12, BLUE);
        }
    }

    /** Radar hacia la torre (tipo Starlink): la torre es un punto que gira con el celular. */
    static final class Radar extends Base {
        float heading = Float.NaN, bearing = Float.NaN;
        String distance = "";

        Radar(Context c) { super(c, 260); }

        boolean aligned() {
            if (Float.isNaN(heading) || Float.isNaN(bearing)) return false;
            float dlt = Math.abs(((bearing - heading) % 360 + 540) % 360 - 180);
            return dlt < 12;
        }

        @Override
        void paint(Canvas c, float w, float h) {
            float cx = w / 2, cy = h / 2, r = Math.min(w, h) / 2 - 14 * d;
            fill.setColor(Color.parseColor("#f0f9ff"));
            c.drawCircle(cx, cy, r, fill);
            line.setPathEffect(null); line.setStrokeWidth(1.5f * d); line.setColor(Color.parseColor("#bae6fd"));
            for (int i = 1; i <= 3; i++) c.drawCircle(cx, cy, r * i / 3, line);
            c.drawLine(cx - r, cy, cx + r, cy, line);
            c.drawLine(cx, cy - r, cx, cy + r, line);

            boolean noLoc = Float.isNaN(bearing);
            if (noLoc) {
                // Barrido mientras busca la ubicación
                float a = (t * 120) % 360;
                fill.setColor(Color.parseColor("#7dd3fc"));
                fill.setAlpha(90);
                c.drawArc(new RectF(cx - r, cy - r, cx + r, cy + r), a - 40, 40, true, fill);
                fill.setAlpha(255);
                label(c, "Buscando tu ubicación…", cx, cy + 5 * d, 13, BLUE);
                return;
            }
            float hd = Float.isNaN(heading) ? 0 : heading;
            // Norte
            double na = Math.toRadians(-hd - 90);
            label(c, "N", cx + (float) Math.cos(na) * (r - 12 * d), cy + (float) Math.sin(na) * (r - 12 * d) + 5 * d, 13, Color.parseColor("#dc2626"));
            // Hacia dónde mira el celular (arriba)
            Path tri = new Path();
            tri.moveTo(cx, cy - r - 10 * d); tri.lineTo(cx - 9 * d, cy - r + 6 * d); tri.lineTo(cx + 9 * d, cy - r + 6 * d); tri.close();
            fill.setColor(INK); c.drawPath(tri, fill);
            // Torre
            double ta = Math.toRadians(bearing - hd - 90);
            float tx = cx + (float) Math.cos(ta) * r * 0.72f, ty = cy + (float) Math.sin(ta) * r * 0.72f;
            boolean ok = aligned();
            int col = ok ? C3 : C1;
            if (ok) {
                float pulse = (t * 1.5f) % 1f;
                fill.setColor(C3); fill.setAlpha((int) (120 * (1 - pulse)));
                c.drawCircle(tx, ty, (14 + pulse * 30) * d, fill);
                fill.setAlpha(255);
            }
            line.setStrokeWidth(3 * d); line.setColor(col);
            line.setPathEffect(new DashPathEffect(new float[]{6 * d, 6 * d}, -t * 20 * d));
            c.drawLine(cx, cy, tx, ty, line);
            line.setPathEffect(null);
            fill.setColor(col); c.drawCircle(tx, ty, 13 * d, fill);
            label(c, "📡", tx, ty + 6 * d, 13, Color.WHITE);
            // Centro: tú
            fill.setColor(BLUE); c.drawCircle(cx, cy, 8 * d, fill);
            label(c, distance, cx, cy + 30 * d, 14, INK);
            label(c, ok ? "¡Apuntando a la torre!" : "Gira hasta que la torre quede arriba", cx, h - 2 * d, 13, ok ? C3 : SOFT);
        }
    }

    /** Medidor de señal tipo velocímetro (-90 a -45 dBm). */
    static final class Gauge extends Base {
        Integer target = null;
        float shown = -92;

        Gauge(Context c) { super(c, 210); }

        private float angle(float dbm) {
            float q = Math.max(0, Math.min(1, (dbm + 90) / 45f));
            return 180 + q * 180;
        }

        @Override
        void paint(Canvas c, float w, float h) {
            float cx = w / 2, cy = h * 0.8f, r = Math.min(w / 2 - 20 * d, h * 0.72f);
            RectF arc = new RectF(cx - r, cy - r, cx + r, cy + r);
            line.setPathEffect(null);
            line.setStrokeCap(Paint.Cap.BUTT);
            line.setStrokeWidth(22 * d);
            int[][] seg = {{-90, -78, Color.parseColor("#ef4444")}, {-78, -72, Color.parseColor("#f59e0b")},
                    {-72, -65, Color.parseColor("#84cc16")}, {-65, -45, Color.parseColor("#16a34a")}};
            for (int[] s : seg) {
                line.setColor(s[2]);
                c.drawArc(arc, angle(s[0]), angle(s[1]) - angle(s[0]), false, line);
            }
            line.setStrokeCap(Paint.Cap.ROUND);
            float goal = target == null ? -92 : target;
            shown += (goal - shown) * 0.12f;
            double a = Math.toRadians(angle(shown));
            line.setColor(INK); line.setStrokeWidth(5 * d);
            c.drawLine(cx, cy, cx + (float) Math.cos(a) * (r - 18 * d), cy + (float) Math.sin(a) * (r - 18 * d), line);
            fill.setColor(INK); c.drawCircle(cx, cy, 9 * d, fill);
            label(c, target == null ? "—" : target + " dBm", cx, cy - r * 0.35f, 30, target == null ? SOFT : INK);
            label(c, "débil", cx - r + 10 * d, cy + 22 * d, 11, SOFT);
            label(c, "excelente", cx + r - 16 * d, cy + 22 * d, 11, SOFT);
        }
    }

    /** Antena escaneando: ondas que salen. */
    static final class Scan extends Base {
        Scan(Context c) { super(c, 170); }

        @Override
        void paint(Canvas c, float w, float h) {
            float cx = w * 0.3f, cy = h / 2;
            line.setPathEffect(null); line.setStrokeWidth(4 * d);
            for (int i = 0; i < 4; i++) {
                float ph = (t * 0.7f + i / 4f) % 1f;
                line.setColor(TEAL);
                line.setAlpha((int) (255 * (1 - ph)));
                float r = (30 + ph * (w * 0.55f / d)) * d;
                c.drawArc(new RectF(cx - r, cy - r, cx + r, cy + r), -30, 60, false, line);
            }
            line.setAlpha(255);
            antenna(c, cx, cy, 30 * d);
        }
    }

    /** Barra de pasos arriba. */
    static final class Steps extends Base {
        private final int n, current;

        Steps(Context c, int n, int current) { super(c, 26); this.n = n; this.current = current; }

        @Override boolean animated() { return false; }

        @Override
        void paint(Canvas c, float w, float h) {
            float gap = 6 * d, seg = (w - gap * (n - 1)) / n;
            for (int i = 0; i < n; i++) {
                float l = i * (seg + gap);
                rrect(c, l, h / 2 - 3 * d, l + seg, h / 2 + 3 * d, 3 * d, i < current ? TEAL : Color.parseColor("#e2e8f0"));
            }
        }
    }

    /** ✓ grande que se dibuja solo. */
    static final class Done extends Base {
        Done(Context c) { super(c, 170); }

        @Override boolean animated() { return t < 2f; }

        @Override
        void paint(Canvas c, float w, float h) {
            float cx = w / 2, cy = h / 2, r = 60 * d;
            float k = Math.min(1, t / 0.5f);
            fill.setColor(C3);
            c.drawCircle(cx, cy, r * (0.6f + 0.4f * k), fill);
            Path p = new Path();
            p.moveTo(cx - 28 * d, cy);
            p.lineTo(cx - 8 * d, cy + 20 * d);
            p.lineTo(cx + 30 * d, cy - 22 * d);
            PathMeasure pm = new PathMeasure(p, false);
            Path part = new Path();
            pm.getSegment(0, pm.getLength() * Math.max(0, Math.min(1, (t - 0.3f) / 0.6f)), part, true);
            line.setPathEffect(null); line.setColor(Color.WHITE); line.setStrokeWidth(10 * d);
            c.drawPath(part, line);
        }
    }
}
