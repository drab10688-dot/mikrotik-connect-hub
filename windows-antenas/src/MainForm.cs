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
        readonly Label loginMsg = new Label(), who = new Label(), sync = new Label(), title = new Label(), detail = new Label(), facts = new Label();
        readonly Button enter, syncBtn, exit;
        readonly Panel card = new Panel(), bar = new Panel();
        readonly Timer timer = new Timer { Interval = 2500 };
        bool looking, syncing; string lastMac = ""; DateTime lastSync = DateTime.MinValue;

        public MainForm(Api a, Store s, Finder f)
        {
            api = a; store = s; finder = f;
            AutoScaleDimensions = new SizeF(96F, 96F); AutoScaleMode = AutoScaleMode.Dpi;
            Text = "Omnisync Antenas"; ClientSize = new Size(620, 560); MinimumSize = Size; StartPosition = FormStartPosition.CenterScreen;
            BackColor = Back; Font = new Font("Segoe UI", 10.5F); Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);

            var head = new Panel { Dock = DockStyle.Top, Height = 76, BackColor = Navy };
            var pic = new PictureBox { Bounds = new Rectangle(20, 12, 52, 52), SizeMode = PictureBoxSizeMode.Zoom };
            using (var st = Assembly.GetExecutingAssembly().GetManifestResourceStream("logo.png")) if (st != null) pic.Image = Image.FromStream(new System.IO.MemoryStream(ReadAll(st)));
            head.Controls.Add(pic);
            head.Controls.Add(L("Omnisync Antenas", 84, 12, 380, 30, 15F, true, Color.White));
            head.Controls.Add(L("Versión " + Program.Version, 86, 42, 300, 22, 9F, false, Color.FromArgb(148, 163, 184)));

            // ── Entrar ──
            login.Dock = DockStyle.Fill;
            login.Controls.Add(L("Entra con tu usuario de técnico", 130, 40, 360, 32, 14F, true, Ink));
            login.Controls.Add(L("Usuario", 130, 92, 200, 24, 10F, false, Soft));
            user.SetBounds(130, 118, 360, 30); login.Controls.Add(user);
            login.Controls.Add(L("Contraseña", 130, 162, 200, 24, 10F, false, Soft));
            pass.SetBounds(130, 188, 360, 30); pass.UseSystemPasswordChar = true; login.Controls.Add(pass);
            enter = B("Entrar", 130, 242, 360, Teal, Color.White); login.Controls.Add(enter);
            Set(loginMsg, 130, 300, 360, 70, 10F, false, Red); login.Controls.Add(loginMsg);
            enter.Click += async (o, e) => await SignIn();
            AcceptButton = enter;

            // ── Antena ──
            main.Dock = DockStyle.Fill; main.Visible = false;
            Set(who, 24, 16, 572, 26, 11.5F, true, Ink); main.Controls.Add(who);
            Set(sync, 24, 44, 572, 44, 9.5F, false, Soft); main.Controls.Add(sync);
            card.SetBounds(24, 96, 572, 290); card.BackColor = Color.White;
            bar.SetBounds(0, 0, 8, 290); card.Controls.Add(bar);
            Set(title, 32, 24, 515, 60, 16F, true, Ink); card.Controls.Add(title);
            Set(detail, 32, 88, 515, 72, 10.5F, false, Ink); card.Controls.Add(detail);
            Set(facts, 32, 166, 515, 116, 10F, false, Soft); card.Controls.Add(facts);
            main.Controls.Add(card);
            syncBtn = B("Sincronizar", 24, 404, 180, Teal, Color.White); main.Controls.Add(syncBtn);
            exit = B("Cerrar sesión", 416, 404, 180, Color.FromArgb(226, 232, 240), Ink); main.Controls.Add(exit);
            syncBtn.Click += async (o, e) => await Sync();
            exit.Click += (o, e) => Leave_();

            Controls.Add(main); Controls.Add(login); Controls.Add(head);
            timer.Tick += async (o, e) => await Look();
            Shown += async (o, e) => { if (store.LoadSession(api)) await Open(); else user.Focus(); };
            FormClosed += (o, e) => timer.Stop();
        }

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
                api.Token = Api.Str(d, "token"); store.SaveSession(api); pass.Text = "";
                await Open();
            }
            catch (AppError e) { loginMsg.Text = e.Message; }
            finally { enter.Enabled = true; enter.Text = "Entrar"; }
        }

        async Task Open()
        {
            login.Visible = false; main.Visible = true; AcceptButton = null; lastMac = "";
            Greet(); Show(Teal, "Conecta la antena", "Une la antena, el inyector PoE y este computador con cables de red.", "");
            await Sync();
            if (main.Visible) { timer.Start(); await Look(); }
        }

        void Greet() { who.Text = store.TechName == "" ? "" : store.TechName + (store.Isp == "" ? "" : "  ·  " + store.Isp); }

        void Leave_()
        {
            if (syncing) return;
            timer.Stop(); store.Clear(); api.Token = ""; main.Visible = false; login.Visible = true; AcceptButton = enter; loginMsg.Text = ""; user.Focus();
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
                    lastMac = "";
                    if (f.Many) Show(Amber, "Hay más de una antena", "Deja conectada solo la que vas a revisar.", "");
                    else if (!f.Plugged) Show(Teal, "Conecta la antena", "Une la antena, el inyector PoE y este computador con cables de red.", "• El cable de la antena va en el puerto PoE del inyector.\r\n• El del computador va en el puerto LAN.\r\n• El inyector debe tener la luz encendida.");
                    else if (f.InternetCable) Show(Amber, "Ese cable es el de tu internet", "Usa el WiFi para el internet y conecta la antena al puerto de red.", "");
                    else Show(Teal, "Buscando la antena…", "Hay un cable conectado, pero la antena todavía no responde. Espera un minuto a que encienda.", "Si no aparece, revisa que el cable esté en el puerto PoE y que el inyector tenga luz.");
                    return;
                }
                var a = f.Antenna; var v = Check.Run(a, store.Files);
                string brand = a.Brand == "mikrotik" ? "MikroTik" : "Ubiquiti";
                Show(v.Level == Level.Ok ? Green : v.Level == Level.Warn ? Amber : Red, (v.Level == Level.Ok ? "✔  " : v.Level == Level.Warn ? "!  " : "✖  ") + v.Title, v.Detail,
                    "Equipo:  " + brand + " " + a.Model + "\r\nMAC:  " + a.Mac + (a.Version == "" ? "" : "\r\nVersión:  " + a.Version + (a.Factory == "" ? "" : "   (de fábrica " + a.Factory + ")")) + (a.Serial == "" ? "" : "\r\nSerie:  " + a.Serial));
                if (!a.NotAntenna && a.Mac + v.Status != lastMac) { lastMac = a.Mac + v.Status; await Report(a, v); }
            }
            catch (System.Net.NetworkInformation.NetworkInformationException) { }
            finally { looking = false; }
        }

        async Task Report(Antenna a, Verdict v)
        {
            await Task.Run(() =>
            {
                store.Queue(new Dictionary<string, object> { { "mac", a.Mac }, { "brand", a.Brand }, { "model", a.Model }, { "serial", a.Serial }, { "version", a.Version }, { "factory_version", a.Factory }, { "status", v.Status }, { "detail", v.Title + ". " + v.Detail } });
                try { store.Flush(api); } catch (AppError) { } // sin internet: se envía al sincronizar
            });
        }

        void Show(Color c, string t, string d, string f) { bar.BackColor = c; title.ForeColor = c == Teal ? Ink : c; title.Text = t; detail.Text = d; facts.Text = f; }
    }
}
