using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Linq;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Omnisync
{
    public class MainForm : Form
    {
        static readonly Color Navy = Color.FromArgb(15, 23, 42), Teal = Color.FromArgb(31, 111, 139), Ink = Color.FromArgb(30, 41, 59), Soft = Color.FromArgb(100, 116, 139),
            Back = Color.FromArgb(241, 245, 249), Green = Color.FromArgb(22, 128, 61), Amber = Color.FromArgb(180, 83, 9), Red = Color.FromArgb(185, 28, 28);

        readonly Api api; readonly Store store; readonly Finder finder;
        readonly Panel login = new Panel(), main = new Panel();
        readonly TextBox user = new TextBox(), pass = new TextBox();
        readonly Label loginMsg = new Label(), who = new Label(), org = new Label(), sync = new Label(), title = new Label(), detail = new Label(), facts = new Label();
        readonly Button enter, syncBtn, exit;
        readonly Panel card = new Panel(), bar = new Panel(), head = new Panel();
        readonly RoundLogo big = new RoundLogo(), small = new RoundLogo(); readonly byte[] own;
        readonly TextBox keyBox = new TextBox(); readonly Button keyBtn, resetBtn;
        readonly CableView cables = new CableView();
        readonly Timer timer = new Timer { Interval = 2500 };
        bool looking, syncing; string lastMac = ""; DateTime lastSync = DateTime.MinValue;

        public MainForm(Api a, Store s, Finder f)
        {
            api = a; store = s; finder = f;
            AutoScaleDimensions = new SizeF(96F, 96F); AutoScaleMode = AutoScaleMode.Dpi;
            Text = "Omnisync Antenas"; ClientSize = new Size(620, 560); MinimumSize = Size; StartPosition = FormStartPosition.CenterScreen;
            BackColor = Back; Font = new Font("Segoe UI", 10.5F); Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);

            using (var st = Assembly.GetExecutingAssembly().GetManifestResourceStream("logo.png")) if (st != null) own = ReadAll(st);
            head.Dock = DockStyle.Top; head.Height = 76; head.BackColor = Navy; head.Visible = false;
            small.SetBounds(20, 10, 56, 56); head.Controls.Add(small);
            Set(org, 90, 12, 500, 30, 14F, true, Color.White); org.AutoEllipsis = true; head.Controls.Add(org);
            Set(who, 91, 42, 500, 22, 9.5F, false, Color.FromArgb(148, 163, 184)); head.Controls.Add(who);
            var foot = L("Creado por Omnisync  ·  versión " + Program.Version, 0, 0, 100, 30, 8.5F, false, Soft);
            foot.Dock = DockStyle.Bottom; foot.TextAlign = ContentAlignment.MiddleCenter;

            // ── Entrar ──
            login.Dock = DockStyle.Fill;
            big.SetBounds(250, 28, 120, 120); login.Controls.Add(big);
            var hi = L("Entra con tu usuario de técnico", 80, 160, 460, 32, 14F, true, Ink); hi.TextAlign = ContentAlignment.MiddleCenter; login.Controls.Add(hi);
            login.Controls.Add(L("Usuario", 130, 204, 200, 24, 10F, false, Soft));
            user.SetBounds(130, 230, 360, 30); login.Controls.Add(user);
            login.Controls.Add(L("Contraseña", 130, 270, 200, 24, 10F, false, Soft));
            pass.SetBounds(130, 296, 360, 30); pass.UseSystemPasswordChar = true; login.Controls.Add(pass);
            enter = B("Entrar", 130, 346, 360, Teal, Color.White); login.Controls.Add(enter);
            Set(loginMsg, 130, 400, 360, 70, 10F, false, Red); login.Controls.Add(loginMsg);
            enter.Click += async (o, e) => await SignIn();
            AcceptButton = enter;

            // ── Antena ──
            main.Dock = DockStyle.Fill; main.Visible = false;
            Set(sync, 24, 14, 572, 44, 9.5F, false, Soft); main.Controls.Add(sync);
            card.SetBounds(24, 64, 572, 290); card.BackColor = Color.White;
            bar.SetBounds(0, 0, 8, 290); card.Controls.Add(bar);
            Set(title, 32, 24, 515, 60, 16F, true, Ink); card.Controls.Add(title);
            Set(detail, 32, 88, 515, 72, 10.5F, false, Ink); card.Controls.Add(detail);
            Set(facts, 32, 166, 515, 116, 10F, false, Soft); card.Controls.Add(facts);
            keyBox.SetBounds(34, 240, 190, 30); keyBox.Visible = false; card.Controls.Add(keyBox); keyBox.BringToFront();
            keyBtn = B("Probar clave", 232, 236, 130, Teal, Color.White); keyBtn.Height = 36; keyBtn.Visible = false; card.Controls.Add(keyBtn); keyBtn.BringToFront();
            resetBtn = B("¿Cómo la reseteo?", 370, 236, 178, Color.FromArgb(226, 232, 240), Ink); resetBtn.Height = 36; resetBtn.Visible = false; card.Controls.Add(resetBtn); resetBtn.BringToFront();
            keyBtn.Click += async (o, e) => { if (keyBox.Text == "") { keyBox.Focus(); return; } finder.UseKey(keyBox.Text); Show(Teal, "Probando la clave…", "Espera un momento y no la desconectes.", ""); lastMac = ""; await Look(); };
            keyBox.KeyDown += (o, e) => { if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; keyBtn.PerformClick(); } };
            resetBtn.Click += (o, e) => MessageBox.Show(this, ResetHelp, "Resetear la antena MikroTik", MessageBoxButtons.OK, MessageBoxIcon.Information);
            cables.SetBounds(32, 146, 515, 136); cables.Visible = false; card.Controls.Add(cables); cables.BringToFront();
            main.Controls.Add(card);
            syncBtn = B("Sincronizar", 24, 374, 180, Teal, Color.White); main.Controls.Add(syncBtn);
            exit = B("Cerrar sesión", 416, 374, 180, Color.FromArgb(226, 232, 240), Ink); main.Controls.Add(exit);
            syncBtn.Click += async (o, e) => await Sync();
            exit.Click += (o, e) => Leave_();

            Center(login, 620, 454); Center(main, 620, 454); Center(head, 620, 76);
            Controls.Add(main); Controls.Add(login); Controls.Add(head); Controls.Add(foot);
            store.LoadLast(); user.Text = store.User; Logos();
            timer.Tick += async (o, e) => await Look();
            Shown += async (o, e) => { if (store.LoadSession(api)) await Open(); else Focus_(); };
            FormClosed += (o, e) => timer.Stop();
        }

        /// <summary>Pasa el contenido a una caja de tamaño fijo que se mantiene centrada al agrandar la ventana.</summary>
        static void Center(Panel p, int w, int h)
        {
            var box = new Panel { Size = new Size(w, h), BackColor = Color.Transparent };
            foreach (Control c in p.Controls.Cast<Control>().ToArray()) box.Controls.Add(c);
            p.Controls.Add(box);
            EventHandler fit = (o, e) => box.Location = new Point(Math.Max(0, (p.ClientSize.Width - box.Width) / 2), Math.Max(0, (p.ClientSize.Height - box.Height) / 2));
            p.Resize += fit; box.SizeChanged += fit; fit(null, null);
        }

        const string ResetHelp = "1. Desconecta la antena del inyector.\r\n\r\n2. Mantén hundido el botón de reset y vuelve a conectarla, sin soltarlo.\r\n\r\n3. Suéltalo apenas una luz empiece a titilar, más o menos a los 5 segundos. Si lo dejas más tiempo, entra en otro modo y hay que repetir.\r\n\r\n4. Espera uno o dos minutos. El programa la detecta solo.\r\n\r\nEl reset borra toda la configuración: hazlo solo si la antena no está en uso.";

        static byte[] ReadAll(System.IO.Stream s) { using (var m = new System.IO.MemoryStream()) { s.CopyTo(m); return m.ToArray(); } }
        static Label L(string t, int x, int y, int w, int h, float size, bool bold, Color c) { var l = new Label { Text = t }; Set(l, x, y, w, h, size, bold, c); return l; }
        static void Set(Label l, int x, int y, int w, int h, float size, bool bold, Color c)
        { l.SetBounds(x, y, w, h); l.Font = new Font("Segoe UI", size, bold ? FontStyle.Bold : FontStyle.Regular); l.ForeColor = c; l.BackColor = Color.Transparent; l.UseMnemonic = false; }
        static Button B(string t, int x, int y, int w, Color back, Color fore)
        {
            var b = new Button { Text = t, FlatStyle = FlatStyle.Flat, BackColor = back, ForeColor = fore, Font = new Font("Segoe UI", 10.5F, FontStyle.Bold), Cursor = Cursors.Hand };
            b.FlatAppearance.BorderSize = 0; b.SetBounds(x, y, w, 42); return b;
        }

        async Task SignIn()
        {
            string u = user.Text.Trim(), p = pass.Text;
            if (u == "" || p == "") { loginMsg.Text = "Escribe tu usuario y tu contraseña."; return; }
            enter.Enabled = false; enter.Text = "Entrando…"; loginMsg.Text = "";
            try
            {
                var d = await Task.Run(() => { api.Token = ""; return api.Call("POST", "/login", new Dictionary<string, object> { { "username", u }, { "password", p } }); });
                api.Token = Api.Str(d, "token"); store.SaveUser(u.ToLowerInvariant()); store.SaveSession(api); pass.Text = "";
                await Open();
            }
            catch (AppError e) { loginMsg.Text = e.Message; }
            finally { enter.Enabled = true; enter.Text = "Entrar"; }
        }

        async Task Open()
        {
            login.Visible = false; main.Visible = head.Visible = true; AcceptButton = null; lastMac = "";
            Greet(); waiting = DateTime.MinValue; Wait_(false);
            await Sync();
            if (main.Visible) { timer.Start(); await Look(); }
        }

        void Focus_() { if (user.Text == "") user.Focus(); else pass.Focus(); }

        void Greet() { org.Text = store.Isp != "" ? store.Isp : store.TechName; who.Text = store.Isp != "" ? store.TechName : ""; Logos(); }

        /// <summary>El logo del técnico; si no tiene o no se puede leer, el de Omnisync.</summary>
        void Logos()
        {
            if (!big.Load_(store.Logo)) big.Load_(own);
            if (!small.Load_(store.Logo)) small.Load_(own);
        }

        void Leave_()
        {
            if (syncing) return;
            timer.Stop(); store.Clear(); api.Token = ""; main.Visible = head.Visible = false; login.Visible = true; AcceptButton = enter; loginMsg.Text = ""; Focus_();
        }

        async Task Sync()
        {
            if (syncing) return;
            syncing = true; syncBtn.Enabled = exit.Enabled = false; sync.ForeColor = Soft; sync.Text = "Sincronizando con el panel…";
            try
            {
                int n = await Task.Run(() => { int k = store.Sync(api, t => { if (IsHandleCreated) BeginInvoke((Action)(() => sync.Text = t)); }); store.Flush(api); return k; });
                lastSync = DateTime.Now; Greet(); sync.ForeColor = Green;
                sync.Text = "✔ Al día, " + lastSync.ToString("h:mm") + (n > 0 ? ". Bajó " + n + (n == 1 ? " archivo nuevo." : " archivos nuevos.") : ".") + " Puedes trabajar sin internet.";
                if (store.NewVersion != "" && store.NewVersion != Program.Version) { sync.ForeColor = Amber; sync.Text += "\r\nHay una versión nueva del programa: descárgala del enlace de tu administrador."; }
                lastMac = ""; // con archivos nuevos el resultado puede cambiar
            }
            catch (AppError e)
            {
                if (e.Session) { syncing = false; Leave_(); loginMsg.Text = e.Message; return; }
                sync.ForeColor = Amber; sync.Text = e.Message + (store.Files.Count > 0 ? "\r\nSigues con lo que ya bajaste." : "");
            }
            catch (System.IO.IOException) { sync.ForeColor = Red; sync.Text = "No pude guardar los archivos. Revisa que el disco tenga espacio."; }
            finally { syncing = false; syncBtn.Enabled = exit.Enabled = true; }
        }

        async Task Look()
        {
            if (looking || syncing) return;
            looking = true;
            try
            {
                Found f = await Task.Run(() => finder.Look());
                if (!main.Visible || IsDisposed) return;
                if (f.Antenna == null)
                {
                    lastMac = ""; keyBox.Text = "";
                    if (f.Many) Show(Amber, "Hay más de una antena", "Deja conectada solo la que vas a revisar.", "");
                    else if (f.InternetCable) Show(Amber, "Ese cable es el de tu internet", "Usa el WiFi para el internet y conecta la antena al puerto de red.", "");
                    else Wait_(f.Plugged);
                    return;
                }
                waiting = DateTime.MinValue; var a = f.Antenna;
                if (a.Reading) { Show(Teal, "Antena encontrada, leyendo sus datos…", "Espera un momento y no la desconectes.", ""); return; }
                var v = Check.Run(a, store.Files);
                string brand = a.Brand == "mikrotik" ? "MikroTik" : "Ubiquiti";
                Show(v.Level == Level.Ok ? Green : v.Level == Level.Warn ? Amber : Red, (v.Level == Level.Ok ? "✔  " : v.Level == Level.Warn ? "!  " : "✖  ") + v.Title, v.Detail,
                    "Equipo:  " + brand + " " + a.Model + "\r\n" + (a.Wifi ? "MAC del WiFi:  " : "MAC del cable:  ") + a.Mac + (a.Wifi ? "" : "   (no pude leer la del WiFi)") + (a.Version == "" ? "" : "\r\nVersión:  " + a.Version + (a.Factory == "" ? "" : "   (de fábrica " + a.Factory + ")")) + (a.Serial == "" ? "" : "\r\nSerie:  " + a.Serial));
                bool help = a.Brand == "mikrotik" && !a.NotAntenna && !a.Entered;
                keyBox.Visible = keyBtn.Visible = help && a.Locked; resetBtn.Visible = help; if (help) facts.Height = resetBtn.Top - facts.Top - 4;
                if (help && a.Locked && a.BadKey) keyBox.SelectAll();
                if (!a.NotAntenna && a.Mac + v.Status != lastMac) { lastMac = a.Mac + v.Status; await Report(a, v); }
            }
            catch (System.Net.NetworkInformation.NetworkInformationException) { }
            finally { looking = false; }
        }

        // Segundos antes de avisar: sin cable, y con cable pero sin respuesta (una antena tarda cerca de un minuto en encender)
        internal int PlugWait = 30, AntennaWait = 75;
        DateTime waiting = DateTime.MinValue; bool hadCable;

        void Wait_(bool plugged)
        {
            if (waiting == DateTime.MinValue || plugged != hadCable) { waiting = DateTime.Now; hadCable = plugged; }
            bool late = (DateTime.Now - waiting).TotalSeconds > (plugged ? AntennaWait : PlugWait);
            if (!plugged && !late) Show(Teal, "Esperando que conectes la antena…", "Conecta los cables como en el dibujo.", "", true);
            else if (!plugged) Show(Amber, "Antena no detectada", "Por favor, conéctala. Este computador no tiene ningún cable de red conectado.", "", true);
            else if (!late) Show(Teal, "Buscando la antena…", "El cable ya está conectado. La antena tarda cerca de un minuto en encender.", "", true);
            else Show(Amber, "Antena no detectada", "El cable está conectado, pero la antena no responde. Revisa que el inyector tenga luz y que la antena esté en el puerto PoE, no en el LAN.", "", true);
            cables.Plugged = plugged;
        }

        async Task Report(Antenna a, Verdict v)
        {
            await Task.Run(() =>
            {
                store.Queue(new Dictionary<string, object> { { "mac", a.Mac }, { "mac_kind", a.Wifi ? "wifi" : "cable" }, { "brand", a.Brand }, { "model", a.Model }, { "serial", a.Serial }, { "version", a.Version }, { "factory_version", a.Factory }, { "status", v.Status }, { "detail", v.Title + ". " + v.Detail } });
                try { store.Flush(api); } catch (AppError) { } // sin internet: se envía al sincronizar
            });
        }

        void Show(Color c, string t, string d, string f) { Show(c, t, d, f, false); }
        void Show(Color c, string t, string d, string f, bool drawing) { facts.Visible = !drawing; facts.Height = card.Height - facts.Top - 6; keyBox.Visible = keyBtn.Visible = resetBtn.Visible = false; cables.Visible = drawing; bar.BackColor = c; title.ForeColor = c == Teal ? Ink : c; title.Text = t; detail.Text = d; facts.Text = f; }
    }

    /// <summary>Logo dentro de un círculo blanco.</summary>
    class RoundLogo : Control
    {
        Image img; byte[] src;
        public RoundLogo() { SetStyle(ControlStyles.SupportsTransparentBackColor | ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true); BackColor = Color.Transparent; TabStop = false; }

        public bool Load_(byte[] b)
        {
            if (b == null || b.Length == 0) return false;
            if (b == src) return true;
            try
            {
                Image n; using (var m = new System.IO.MemoryStream(b)) using (var t = Image.FromStream(m)) n = new Bitmap(t);
                if (img != null) img.Dispose();
                img = n; src = b; Invalidate(); return true;
            }
            catch (ArgumentException) { return false; } // formato que Windows no abre
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics; g.SmoothingMode = SmoothingMode.AntiAlias; g.InterpolationMode = InterpolationMode.HighQualityBicubic; g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            var r = new RectangleF(2, 2, Width - 4, Height - 4);
            g.FillEllipse(Brushes.White, r);
            if (img != null) using (var p = new GraphicsPath())
            {
                p.AddEllipse(r); g.SetClip(p);
                float k = Math.Min(r.Width / img.Width, r.Height / img.Height) * (Math.Max(img.Width, img.Height) > 1.25F * Math.Min(img.Width, img.Height) ? 0.88F : 1F); // un logo alargado necesita margen
                g.DrawImage(img, r.X + (r.Width - img.Width * k) / 2, r.Y + (r.Height - img.Height * k) / 2, img.Width * k, img.Height * k);
                g.ResetClip();
            }
            using (var pen = new Pen(Color.FromArgb(203, 213, 225), 2F)) g.DrawEllipse(pen, r);
        }
        protected override void Dispose(bool d) { if (d && img != null) img.Dispose(); base.Dispose(d); }
    }
}
