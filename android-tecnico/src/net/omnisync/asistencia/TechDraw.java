package net.omnisync.asistencia;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Shader;

/** Dibujos propios de la app del técnico. */
final class TechDraw {
    private TechDraw() { }

    /**
     * "Registrando": ficha de un cliente que una línea recorre de arriba a
     * abajo, con ondas que salen hacia afuera. No dice qué se está haciendo.
     */
    static final class Ficha extends Draw.Base {
        private static final int BLUE = Color.parseColor("#1f6f8b");
        private static final int CYAN = Color.parseColor("#22d3ee");
        private static final int TEAL = Color.parseColor("#2dd4bf");
        private static final int[] WAVES = {CYAN, TEAL, BLUE};
        private final Paint scan = new Paint(Paint.ANTI_ALIAS_FLAG);

        Ficha(Context c) { super(c, 240); }

        @Override
        void paint(Canvas c, float w, float h) {
            float cx = w / 2, cy = h / 2;
            float R = Math.min(w, h) * 0.46f;

            // Ondas: 3 aros que crecen y se desvanecen, desfasados
            line.setPathEffect(null);
            line.setStrokeWidth(3 * d);
            for (int i = 0; i < 3; i++) {
                float p = ((t + i * 0.8f) % 2.4f) / 2.4f;          // 0..1
                int col = WAVES[i];
                line.setColor(Color.argb((int) (230 * (1 - p)), Color.red(col), Color.green(col), Color.blue(col)));
                c.drawCircle(cx, cy, R * (0.45f + 0.8f * p), line);
            }

            // Ficha
            float fw = R * 0.78f, fh = R * 0.9f, rad = 12 * d;
            RectF card = new RectF(cx - fw / 2, cy - fh / 2, cx + fw / 2, cy + fh / 2);
            fill.setShader(null);
            fill.setStyle(Paint.Style.FILL);
            fill.setColor(Color.WHITE);
            c.drawRoundRect(card, rad, rad, fill);
            line.setColor(BLUE);
            line.setStrokeWidth(2.5f * d);
            c.drawRoundRect(card, rad, rad, line);

            // Persona
            fill.setColor(BLUE);
            c.drawCircle(cx, card.top + fh * 0.34f, fh * 0.14f, fill);
            c.drawArc(new RectF(cx - fw * 0.3f, card.top + fh * 0.55f, cx + fw * 0.3f, card.top + fh * 1.0f), 180, 180, true, fill);

            // Línea de escaneo que sube y baja dentro de la ficha
            double s = (Math.sin(t * Math.PI / 2 * 1.5) + 1) / 2;           // 0..1 suave
            float y = card.top + 6 * d + (float) s * (fh - 12 * d);
            c.save();
            c.clipRect(card);
            scan.setShader(new LinearGradient(0, y - 16 * d, 0, y, Color.argb(0, 34, 211, 238), Color.argb(90, 34, 211, 238), Shader.TileMode.CLAMP));
            c.drawRect(card.left, y - 16 * d, card.right, y, scan);
            scan.setShader(null);
            scan.setColor(CYAN);
            c.drawRect(card.left, y - 1.5f * d, card.right, y + 1.5f * d, scan);
            c.restore();
        }
    }
}
