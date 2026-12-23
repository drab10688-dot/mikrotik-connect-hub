using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Renci.SshNet;
using Renci.SshNet.Common;

namespace Omnisync
{
    public static class MikroTik
    {
        // Equipos que se usan como antena de cliente o de torre
        static readonly Regex Radio = new Regex(@"SXT|LHG|LDF|DISC|QRT|Dynadish|SEXTANT|BaseBox|NetBox|NetMetal|Metal|Groove|mANTBox|OmniTIK|wAP|RBSXT|RBLHG|RBLDF|RB911|RB912|RB921|RB922", RegexOptions.IgnoreCase);

        /// <summary>Anuncio que envían los MikroTik (el mismo que usa WinBox para la lista de vecinos).</summary>
        public static Antenna ParseMndp(byte[] b, int len)
        {
            if (len < 8) return null;
            var a = new Antenna { Brand = "mikrotik" };
            string board = "", platform = "";
            int i = 4;
            while (i + 4 <= len)
            {
                int t = b[i] << 8 | b[i + 1], n = b[i + 2] << 8 | b[i + 3]; i += 4;
                if (i + n > len) return null;
                if (t == 1 && n == 6) a.Mac = BitConverter.ToString(b, i, 6).Replace('-', ':');
                else if (t == 5) a.Host = Encoding.UTF8.GetString(b, i, n);
                else if (t == 7) a.Version = Encoding.ASCII.GetString(b, i, n).Split(' ')[0];
                else if (t == 8) platform = Encoding.ASCII.GetString(b, i, n);
                else if (t == 12) board = Encoding.ASCII.GetString(b, i, n);
                else if (t == 17 && n == 4) a.Ip = new IPAddress(new[] { b[i], b[i + 1], b[i + 2], b[i + 3] }).ToString();
                i += n;
            }
            if (a.Mac == "" || !platform.StartsWith("MikroTik", StringComparison.OrdinalIgnoreCase)) return null;
            a.Model = board; a.NotAntenna = board != "" && !Radio.IsMatch(board);
            return a;
        }

        // Con :parse, un menú que no existe en esa versión da error y ya: escrito directo, la versión 7 se queda esperando
        static string Q(string key, string what) { return ":do {:put (\"@@\".\"" + key + "=\".[[:parse \":return [" + what + "]\"]].\"@@\")} on-error={}"; }

        // Solo preguntas: ninguna cambia algo en la antena. Las que no apliquen a esa versión dan error y se ignoran.
        static readonly string[] Lines =
        {
            Q("V", "/system resource get version"), Q("F", "/system resource get factory-software"), Q("A", "/system resource get architecture-name"), Q("B", "/system resource get board-name"),
            Q("M", "/system routerboard get model"), Q("S", "/system routerboard get serial-number"),
            Q("WA", "/interface wireless get ([find]->0) mac-address"), Q("WB", "/interface wifi get ([find]->0) mac-address"), Q("WC", "/interface wifiwave2 get ([find]->0) mac-address"),
        };

        static bool Fill(Antenna a, Dictionary<string, string> r)
        {
            Func<string, string> g = k => { string v; return r.TryGetValue(k, out v) ? v : ""; };
            if (g("V") == "") return false;
            a.Version = g("V").Split(' ')[0]; a.Factory = g("F").Split(' ')[0]; a.Arch = g("A"); a.Serial = g("S");
            string model = g("M") != "" ? g("M") : g("B"); if (model != "") a.Model = model;
            a.NotAntenna = a.Model != "" && !Radio.IsMatch(a.Model) && !Radio.IsMatch(g("B"));
            string mac = new[] { g("WA"), g("WB"), g("WC") }.FirstOrDefault(x => Regex.IsMatch(x, "^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$") && !x.StartsWith("00:00:00"));
            if (mac != null) { a.Mac = mac.ToUpperInvariant(); a.Wifi = true; }
            a.Entered = true; a.Locked = false;
            return true;
        }

        /// <summary>Entra por la MAC: no necesita que la antena tenga IP ni la API encendida.</summary>
        public static Login ReadMac(Antenna a, Port p, string pass)
        {
            var it = Bytes(a.Mac);
            foreach (var ip in p.Usable())
            {
                try
                {
                    using (var t = new MacTelnet(ip, p.Mac, it))
                    {
                        var l = t.Open("admin", pass);
                        if (l == Login.Ok) return Fill(a, t.Ask(Lines, 5000)) ? Login.Ok : Login.NoAnswer;
                        if (l == Login.Rejected) { a.Locked = true; return l; }
                    }
                }
                catch (SocketException) { } // esa IP todavía no está lista
                catch (IOException) { }
            }
            return Login.NoAnswer;
        }
        static byte[] Bytes(string mac) { return mac.Split(':').Select(x => Convert.ToByte(x, 16)).ToArray(); }

        /// <summary>Último recurso, cuando no responde la MAC ni la API.</summary>
        public static Login ReadSsh(Antenna a, string ip, int port, string pass)
        {
            var info = new ConnectionInfo(ip, port, "admin", new PasswordAuthenticationMethod("admin", pass)) { Timeout = TimeSpan.FromSeconds(4) };
            try
            {
                using (var c = new SshClient(info))
                {
                    c.Connect(); var sb = new StringBuilder();
                    foreach (string l in Lines) using (var k = c.CreateCommand(l)) { k.CommandTimeout = TimeSpan.FromSeconds(5); sb.Append(k.Execute()); }
                    return Fill(a, MacTelnet.Marks(sb.ToString())) ? Login.Ok : Login.NoAnswer;
                }
            }
            catch (SshAuthenticationException) { a.Locked = true; return Login.Rejected; }
            catch (SshException) { return Login.NoAnswer; }
            catch (SocketException) { return Login.NoAnswer; }
        }

        /// <summary>Entra por la API y lee modelo, serie y versión de fábrica.</summary>
        public static bool Read(Antenna a, string ip, int port, int timeout) { return Read(a, ip, port, timeout, ""); }
        public static bool Read(Antenna a, string ip, int port, int timeout, string pass)
        {
            using (var c = new TcpClient())
            {
                var w = c.BeginConnect(ip, port, null, null);
                if (!w.AsyncWaitHandle.WaitOne(timeout)) return false;
                try { c.EndConnect(w); } catch (SocketException) { return false; }
                c.ReceiveTimeout = c.SendTimeout = 5000;
                var s = c.GetStream();
                try
                {
                    var r = Talk(s, "/login", "=name=admin", "=password=" + pass);
                    string ch = r.Select(x => Val(x, "ret")).FirstOrDefault(x => x != "");
                    if (!string.IsNullOrEmpty(ch)) r = Talk(s, "/login", "=name=admin", "=response=00" + Md5(pass, ch)); // RouterOS anterior a 6.43
                    if (r.Any(x => x[0] == "!trap" || x[0] == "!fatal")) { a.Locked = true; a.Ip = ip; return true; }
                    a.Ip = ip; a.Locked = false; a.Entered = true;
                    var res = Row(Talk(s, "/system/resource/print"));
                    a.Version = Val(res, "version").Split(' ')[0]; a.Arch = Val(res, "architecture-name"); a.Factory = Val(res, "factory-software").Split(' ')[0];
                    string board = Val(res, "board-name");
                    var rb = Row(Talk(s, "/system/routerboard/print"));
                    a.Serial = Val(rb, "serial-number");
                    string model = Val(rb, "model"); if (model != "") a.Model = model; else if (board != "") a.Model = board;
                    a.NotAntenna = a.Model != "" && !Radio.IsMatch(a.Model) && !Radio.IsMatch(board);
                    // La MAC que interesa es la del WiFi: es la que se ve en la torre
                    string mac = "";
                    foreach (string menu in new[] { "wireless", "wifi", "wifiwave2" }) // el menú cambia según el paquete de WiFi
                        if (mac == "") mac = Val(Row(Talk(s, "/interface/" + menu + "/print")), "mac-address");
                    if (mac.StartsWith("00:00:00")) mac = "";
                    a.Wifi = mac != "";
                    if (mac == "") mac = Val(Row(Talk(s, "/interface/ethernet/print")), "mac-address");
                    if (mac != "") a.Mac = mac.ToUpperInvariant();
                    return a.Mac != "";
                }
                catch (IOException) { return false; }
            }
        }

        static string Md5(string pass, string hex)
        {
            var b = new List<byte> { 0 }; b.AddRange(Encoding.UTF8.GetBytes(pass));
            for (int i = 0; i + 1 < hex.Length; i += 2) b.Add(Convert.ToByte(hex.Substring(i, 2), 16));
            using (var m = MD5.Create()) return BitConverter.ToString(m.ComputeHash(b.ToArray())).Replace("-", "").ToLowerInvariant();
        }
        static List<string> Row(List<List<string>> r) { return r.FirstOrDefault(x => x[0] == "!re") ?? new List<string>(); }
        static string Val(List<string> r, string k) { string p = "=" + k + "="; string x = r.FirstOrDefault(y => y.StartsWith(p)); return x == null ? "" : x.Substring(p.Length); }

        static List<List<string>> Talk(Stream s, params string[] words)
        {
            var m = new MemoryStream();
            foreach (string w in words) { byte[] b = Encoding.UTF8.GetBytes(w); Len(m, b.Length); m.Write(b, 0, b.Length); }
            m.WriteByte(0); byte[] o = m.ToArray(); s.Write(o, 0, o.Length);
            var all = new List<List<string>>();
            while (all.Count < 200)
            {
                var one = new List<string>();
                for (string w = Word(s); w != ""; w = Word(s)) one.Add(w);
                if (one.Count == 0) continue;
                all.Add(one);
                if (one[0] == "!done" || one[0] == "!fatal") return all;
            }
            throw new IOException("respuesta demasiado larga");
        }
        static void Len(Stream m, int n) { if (n < 0x80) m.WriteByte((byte)n); else { m.WriteByte((byte)(n >> 8 | 0x80)); m.WriteByte((byte)n); } }
        static int Byte(Stream s) { int b = s.ReadByte(); if (b < 0) throw new IOException("cerrado"); return b; }
        static string Word(Stream s)
        {
            int n = Byte(s);
            if ((n & 0x80) != 0)
            {
                int extra = (n & 0xC0) == 0x80 ? 1 : (n & 0xE0) == 0xC0 ? 2 : (n & 0xF0) == 0xE0 ? 3 : 4;
                n = extra == 1 ? n & 0x3F : extra == 2 ? n & 0x1F : extra == 3 ? n & 0x0F : 0;
                for (int i = 0; i < extra; i++) n = n << 8 | Byte(s);
            }
            if (n < 0 || n > 65536) throw new IOException("respuesta inválida");
            var b = new byte[n]; int got = 0;
            while (got < n) { int k = s.Read(b, got, n - got); if (k <= 0) throw new IOException("cerrado"); got += k; }
            return Encoding.UTF8.GetString(b);
        }
    }
}
