using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace Omnisync
{
    public class SetupFile { public string Id, Kind, Brand, Name, Arch, Version, Sha; }

    /// <summary>Lo que se guarda en el computador: sesión y archivos, cifrados para este usuario de Windows.</summary>
    public class Store
    {
        readonly string dir;
        readonly object gate = new object();
        static readonly string[] Last = { "usuario", "logo", "logo-ver" };
        public string TechName = "", Isp = "", User = "";
        public byte[] Logo; // el del técnico; null = todavía no tiene
        public List<SetupFile> Files = new List<SetupFile>();
        public string NewVersion = "", NewUrl = "";
        public bool HasSession { get { return File.Exists(P("sesion")); } }

        public Store(string folder) { dir = folder; Directory.CreateDirectory(dir); }
        string P(string n) { return Path.Combine(dir, n + ".dat"); }

        void Put(string n, byte[] b)
        {
            string tmp = P(n) + ".tmp";
            File.WriteAllBytes(tmp, ProtectedData.Protect(b, null, DataProtectionScope.CurrentUser));
            if (File.Exists(P(n))) File.Delete(P(n));
            File.Move(tmp, P(n));
        }
        byte[] Get(string n)
        {
            try { return ProtectedData.Unprotect(File.ReadAllBytes(P(n)), null, DataProtectionScope.CurrentUser); }
            catch (Exception) { return null; }
        }
        static string Sha(byte[] b) { using (var h = SHA256.Create()) return BitConverter.ToString(h.ComputeHash(b)).Replace("-", "").ToLowerInvariant(); }

        public byte[] Config(string brand) { lock (gate) { var f = Files.FirstOrDefault(x => x.Kind == "config" && x.Brand == brand); return f == null ? null : Get(f.Id); } }

        public byte[] Data(SetupFile f) { lock (gate) return Get(f.Id); }

        public void SaveSession(Api api) { Put("sesion", Encoding.UTF8.GetBytes(Api.Text(new Dictionary<string, object> { { "server", api.Server }, { "token", api.Token } }))); }

        public bool LoadSession(Api api)
        {
            byte[] b = Get("sesion"); if (b == null) return false;
            var d = Api.Parse(Encoding.UTF8.GetString(b));
            api.Token = Api.Str(d, "token");
            string sv = Api.Str(d, "server"); if (sv != "") api.Server = sv;
            byte[] m = Get("lista"); if (m != null) Read(Api.Parse(Encoding.UTF8.GetString(m)));
            return api.Token != "";
        }

        /// <summary>Quién usó este computador la última vez: su usuario y su logo salen en la entrada.</summary>
        public void LoadLast()
        {
            byte[] u = Get("usuario"); if (u != null) User = Encoding.UTF8.GetString(u);
            byte[] l = Get("logo"); if (l != null && l.Length > 0) Logo = l;
        }
        public void SaveUser(string u) { if (u != User) { Logo = null; if (File.Exists(P("logo"))) File.Delete(P("logo")); if (File.Exists(P("logo-ver"))) File.Delete(P("logo-ver")); } User = u; Put("usuario", Encoding.UTF8.GetBytes(u)); }

        /// <summary>Cerrar sesión: borra la sesión, las configuraciones y el firmware. Solo quedan el usuario y su logo.</summary>
        public void Clear()
        {
            foreach (string f in Directory.GetFiles(dir, "*.dat").Concat(Directory.GetFiles(dir, "*.tmp")))
                if (!Last.Contains(Path.GetFileNameWithoutExtension(f))) File.Delete(f);
            Files.Clear(); TechName = ""; Isp = "";
        }

        void Read(Dictionary<string, object> m)
        {
            TechName = Api.Str(m, "name"); Isp = Api.Str(m, "isp");
            var l = new List<SetupFile>();
            object fs; if (m.TryGetValue("files", out fs) && fs is object[]) foreach (Dictionary<string, object> f in (object[])fs)
                l.Add(new SetupFile { Id = Api.Str(f, "id"), Kind = Api.Str(f, "kind"), Brand = Api.Str(f, "brand"), Name = Api.Str(f, "name"), Arch = Api.Str(f, "arch"), Version = Api.Str(f, "version"), Sha = Api.Str(f, "sha256") });
            Files = l;
            object ap; if (m.TryGetValue("app", out ap) && ap is Dictionary<string, object>) { NewVersion = Api.Str((Dictionary<string, object>)ap, "version"); NewUrl = Api.Str((Dictionary<string, object>)ap, "url"); }
        }

        /// <summary>Baja solo lo que cambió y borra lo que ya no le corresponde. Devuelve cuántos archivos bajó.</summary>
        public int Sync(Api api, Action<string> say) { lock (gate) return SyncNow(api, say); }

        int SyncNow(Api api, Action<string> say)
        {
            var m = api.Call("GET", "/manifest", null);
            Guid g; // el id se usa como nombre de archivo
            Read(m);
            Files = Files.Where(f => Guid.TryParse(f.Id, out g)).ToList();
            int n = 0;
            foreach (var f in Files)
            {
                byte[] have = Get(f.Id);
                if (have != null && Sha(have) == f.Sha) continue;
                say("Bajando " + (f.Kind == "firmware" ? "firmware " + f.Arch + " " + f.Version : "configuración") + "…");
                byte[] b = api.Raw("GET", "/files/" + f.Id, null, 120000);
                if (Sha(b) != f.Sha) throw new AppError("Un archivo llegó dañado. Intenta sincronizar de nuevo.");
                Put(f.Id, b); n++;
            }
            var keep = new HashSet<string>(Files.Select(f => f.Id).Concat(Last)) { "sesion", "lista", "pendientes" };
            foreach (string p in Directory.GetFiles(dir, "*.dat")) if (!keep.Contains(Path.GetFileNameWithoutExtension(p))) File.Delete(p);
            Put("lista", Encoding.UTF8.GetBytes(Api.Text(m)));
            SyncLogo(api, Api.Str(m, "logo"));
            string next = Api.Str(m, "next_server");
            if (next.StartsWith("https://") && next != api.Server) { api.Server = next; SaveSession(api); }
            return n;
        }

        void SyncLogo(Api api, string ver)
        {
            byte[] v = Get("logo-ver");
            if (v != null && Encoding.UTF8.GetString(v) == ver) return;
            byte[] b = new byte[0];
            if (ver != "") try { b = api.Raw("GET", "/logo", null, 20000); } catch (AppError) { return; } // sin logo se puede trabajar
            Put("logo", b); Put("logo-ver", Encoding.UTF8.GetBytes(ver)); Logo = b.Length > 0 ? b : null;
        }

        // Antenas vistas sin internet: se envían en la siguiente sincronización
        public void Queue(Dictionary<string, object> a)
        {
            lock (gate)
            {
                var l = Pending(); l.Add(a); if (l.Count > 200) l.RemoveAt(0);
                Put("pendientes", Encoding.UTF8.GetBytes(Api.Text(l)));
            }
        }
        List<object> Pending()
        {
            byte[] b = Get("pendientes"); if (b == null) return new List<object>();
            var d = Api.Parse("{\"l\":" + Encoding.UTF8.GetString(b) + "}"); return new List<object>((object[])d["l"]);
        }
        public void Flush(Api api) { lock (gate) FlushNow(api); }

        void FlushNow(Api api)
        {
            var l = Pending();
            while (l.Count > 0)
            {
                api.Call("POST", "/antennas", l[0]);
                l.RemoveAt(0); Put("pendientes", Encoding.UTF8.GetBytes(Api.Text(l)));
            }
        }
    }
}
