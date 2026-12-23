using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace Omnisync
{
    /// <summary>Dibujo de cómo se conecta la antena, con los mismos colores y números de la app. Los cables se mueven mientras busca.</summary>
    class CableView : Control
    {
        static readonly Color C1 = Color.FromArgb(249, 115, 22), C2 = Color.FromArgb(37, 99, 235), C3 = Color.FromArgb(22, 163, 74), Ink = Color.FromArgb(30, 41, 59), Soft = Color.FromArgb(100, 116, 139);
        readonly Timer tick = new Timer { Interval = 60 };
        float phase; bool plugged;

        public CableView()
        {
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
            BackColor = Color.White; TabStop = false;
            tick.Tick += (o, e) => { phase = (phase + 0.35F) % 7F; Invalidate(); };
        }

        /// <summary>El cable del computador sale con un chulo cuando ya está conectado.</summary>
        public bool Plugged { set { if (plugged != value) { plugged = value; Invalidate(); } } }

        protected override void OnVisibleChanged(EventArgs e) { base.OnVisibleChanged(e); tick.Enabled = Visible; }
        protected override void Dispose(bool d) { if (d) tick.Dispose(); base.Dispose(d); }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics; g.SmoothingMode = SmoothingMode.AntiAlias; g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            float k = Math.Min(Width / 515F, Height / 136F); g.ScaleTransform(k, k);

            // Cables primero: los equipos quedan encima
            Cable(g, C1, 72, 46, 130, 46, 140, 62, 196, 62, "1", false);
            Cable(g, C2, 284, 62, 330, 62, 340, 56, 398, 56, "2", plugged);
            Cable(g, C3, 240, 84, 240, 116, 270, 118, 316, 118, "3", false);

            // Antena
            using (var b = new SolidBrush(Color.FromArgb(203, 213, 225))) g.FillEllipse(b, 16, 14, 60, 60);
            using (var b = new SolidBrush(Color.FromArgb(241, 245, 249))) g.FillEllipse(b, 22, 20, 48, 48);
            using (var b = new SolidBrush(Soft)) Round(g, b, 39, 35, 14, 18, 6);
            Label(g, "Antena", 46, 88, 9.5F, Ink, true);

            // Inyector PoE
            using (var b = new SolidBrush(Color.FromArgb(39, 39, 42))) Round(g, b, 188, 40, 104, 46, 9);
            Port(g, 208, 66, C1); Port(g, 272, 66, C2);
            Label(g, "PoE", 208, 50, 8.5F, Color.White, true); Label(g, "LAN", 272, 50, 8.5F, Color.White, true);
            Label(g, "Inyector", 240, 28, 9.5F, Ink, true);

            // Computador
            using (var b = new SolidBrush(Ink)) Round(g, b, 398, 20, 92, 58, 6);
            using (var b = new SolidBrush(Color.FromArgb(224, 242, 254))) g.FillRectangle(b, 404, 26, 80, 46);
            using (var b = new SolidBrush(Soft)) Round(g, b, 386, 80, 116, 8, 4);
            Label(g, "Este computador", 444, 102, 9.5F, Ink, true);

            // Corriente
            using (var b = new SolidBrush(Color.FromArgb(226, 232, 240))) Round(g, b, 314, 106, 26, 24, 5);
            using (var b = new SolidBrush(Ink)) { g.FillEllipse(b, 320, 115, 4, 5); g.FillEllipse(b, 330, 115, 4, 5); }
            Label(g, "A la pared", 374, 119, 8.5F, Soft, false);
        }

        void Cable(Graphics g, Color c, float x1, float y1, float x2, float y2, float x3, float y3, float x4, float y4, string n, bool ok)
        {
            using (var back = new Pen(Color.FromArgb(ok ? 255 : 70, c), 5F)) { back.StartCap = back.EndCap = LineCap.Round; g.DrawBezier(back, x1, y1, x2, y2, x3, y3, x4, y4); }
            if (!ok) using (var p = new Pen(c, 5F)) { p.DashPattern = new[] { 3F, 4F }; p.DashOffset = 7F - phase; g.DrawBezier(p, x1, y1, x2, y2, x3, y3, x4, y4); }
            float mx = (x1 + 3 * x2 + 3 * x3 + x4) / 8, my = (y1 + 3 * y2 + 3 * y3 + y4) / 8;
            using (var b = new SolidBrush(ok ? C3 : c)) g.FillEllipse(b, mx - 11, my - 11, 22, 22);
            Label(g, ok ? "✔" : n, mx, my, 9.5F, Color.White, true);
        }

        static void Port(Graphics g, float x, float y, Color c)
        {
            using (var b = new SolidBrush(Color.FromArgb(228, 228, 231))) Round(g, b, x - 11, y - 8, 22, 16, 3);
            using (var p = new Pen(c, 2.5F)) g.DrawRectangle(p, x - 11, y - 8, 22, 16);
        }

        static void Label(Graphics g, string t, float x, float y, float size, Color c, bool bold)
        {
            using (var f = new Font("Segoe UI", size * 96F / 72F, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel)) // en píxeles: ya se escala con el dibujo
            using (var b = new SolidBrush(c)) using (var s = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center }) g.DrawString(t, f, b, x, y, s);
        }

        static void Round(Graphics g, Brush b, float x, float y, float w, float h, float r)
        {
            using (var p = new GraphicsPath())
            {
                r *= 2; p.AddArc(x, y, r, r, 180, 90); p.AddArc(x + w - r, y, r, r, 270, 90); p.AddArc(x + w - r, y + h - r, r, r, 0, 90); p.AddArc(x, y + h - r, r, r, 90, 90); p.CloseFigure();
                g.FillPath(b, p);
            }
        }
    }
}
