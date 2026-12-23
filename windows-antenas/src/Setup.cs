using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Renci.SshNet;
using Renci.SshNet.Common;

namespace Omnisync
{
    /// <summary>Falló la configuración. Message es para el técnico; Detail, para el administrador.</summary>
    public class SetupError : Exception
    {
        public readonly string Code, Detail;
        public SetupError(string code, string msg, string detail) : base(msg) { Code = code; Detail = detail; }
    }

    /// <summary>
    /// Deja la antena con la configuración estándar. Pasos: 0 entrar, 1 copiar, 2 reiniciar, 3 comprobar.
    /// </summary>
    public class Setup
    {
        /// <summary>Pasos que ve el técnico; con firmware son dos más.</summary>
        public static string[] Steps(string firmware)
        {
            var l = new List<string> { "Entrar a la antena", "Copiar la configuración", "Reiniciar la antena", "Comprobar que quedó bien" };
            if (firmware != "") l.InsertRange(1, new[] { "Copiar el firmware", "Pasar a la versión " + firmware });
            return l.ToArray();
        }

        readonly Antenna ant; readonly string config; string key; readonly Action<int> raw; int plus;
        /// <summary>Firmware aprobado que hay que instalar antes de configurar; null si no hace falta.</summary>
        public SetupFile Firmware; public byte[] FirmwareData;
        void step(int n) { raw(n == 0 ? 0 : n + plus); }
        /// <summary>Vuelve a leer el cable: al reiniciar la antena cambian las IP del computador.</summary>
        internal Func<Port> Cable; internal Func<Port, List<Antenna>> Ask = Finder.Ask;
        internal int BootWait = 240, UbntWait = 180, FirmwareWait = 480, SshPort = 22;

        public Setup(Antenna a, byte[] cfg, string typedKey, Func<Port> cable, Action<int> onStep)
        {
            ant = a; key = typedKey; Cable = cable; raw = onStep;
            config = Encoding.UTF8.GetString(cfg).TrimStart('\uFEFF').Replace("\r\n", "\n").Replace("\r", "\n").TrimEnd() + "\n";
        }

        public void Run() { plus = Firmware != null ? 2 : 0; if (ant.Brand == "ubiquiti") Ubnt(); else Mikro(); }

        // ── MikroTik ──
        const string File_ = "omnisync-cfg", Done = "omnisync-ok";
        static readonly byte[] None = new byte[0];

        void Mikro()
        {
            step(0);
            string dir, main;
            if (Firmware != null) Downgrade();
            var port = Cable(); if (port == null) throw Lost();
            using (var t = Door(port, "admin", key))
            {
                var r = t.Ask(new[] { Put("V", "[/system resource get version]"), Put("D", "[:len [/file find where name=\"flash\"]]") }, 8000);
                string v; if (!r.TryGetValue("V", out v)) throw new SetupError("MK-LEER", "La antena dejó de responder. Desconéctala, vuelve a conectarla e intenta de nuevo.", "la consola no devolvió la versión");
                if (!v.StartsWith("6.")) throw new SetupError("MK-VERSION", "Esta antena tiene la versión " + v.Split(' ')[0] + ". La configuración es para la versión 6.", "versión " + v);
                dir = r.ContainsKey("D") && r["D"] != "0" ? "flash/" : ""; // en los equipos con carpeta flash, lo demás se borra al reiniciar

                step(1);
                string full = (Regex.IsMatch(config, @"^\s*:delay", RegexOptions.Multiline) ? "" : ":delay 15s\n") + config + "/file print file=\"" + dir + Done + "\"\n";
                main = dir + File_ + ".rsc";
                if (!CopyByMac(t, dir, full))
                {
                    byte[] data = Encoding.UTF8.GetBytes(full.Replace("\n", "\r\n"));
                    Copy(t, port, main, data);
                    if (Size(t, main) != data.Length) throw new SetupError("MK-COPIA", "La configuración no se copió completa. Intenta de nuevo.", "tamaño distinto después de copiar por FTP");
                }

                step(2);
                if (!t.Confirm("/system reset-configuration no-defaults=yes skip-backup=yes run-after-reset=\"" + main + "\"")) throw new SetupError("MK-RESET", "La antena no aceptó el reinicio. Resetéala con el botón e intenta de nuevo.", "reset-configuration no pidió confirmación");
            }
            Check(dir);
        }

        /// <summary>
        /// Pasa la antena de la versión 7 a la 6. La 6 trae el WiFi en el paquete principal, así que los
        /// paquetes sueltos de la 7 se quitan en el mismo reinicio: si quedan, no deja cambiar de versión.
        /// </summary>
        void Downgrade()
        {
            string want = Firmware.Version, old = ant.Version, up = Regex.Replace(Path.GetFileName(Firmware.Name), @"[^A-Za-z0-9._-]", "");
            var port = Cable(); if (port == null) throw Lost();
            using (var t = Door(port, "admin", key))
            {
                var r = t.Ask(new[] { Put("V", "[/system resource get version]"), Put("F", "[/system resource get factory-software]") }, 8000); string v, f;
                if (!r.TryGetValue("V", out v)) throw new SetupError("MK-LEER", "La antena dejó de responder. Desconéctala, vuelve a conectarla e intenta de nuevo.", "la consola no devolvió la versión");
                if (v.StartsWith("6.")) return; // ya había quedado en la 6 en un intento anterior
                if (r.TryGetValue("F", out f) && Omnisync.Check.Compare(f, want) > 0) throw new SetupError("MK-FW-FABRICA", "Esta antena no se puede pasar a la versión " + want + ". Comunícate con tu administrador o segundo nivel.", "salió de fábrica con la " + f);

                raw(1);
                t.Ask(new[] { "/file remove [find where name~\"npk\"]" }, 8000);
                try { Copy(t, port, up, FirmwareData); }
                catch (SetupError e)
                {
                    r = t.Ask(new[] { Put("H", "[/system resource get free-hdd-space]"), Put("M", "[/system resource get free-memory]") }, 8000);
                    throw new SetupError("MK-FW-COPIA", "No se pudo copiar el firmware a la antena. Intenta de nuevo.", e.Detail + (r.ContainsKey("H") ? ". Espacio libre " + r["H"] + ", memoria " + r["M"] : ""));
                }
                for (int i = 0; i < 15; i++) // tarda unos segundos en aparecer en la lista de archivos
                {
                    r = t.Ask(new[] { Put("S", "[/file get [find where name=\"" + up + "\"] size]") }, 8000);
                    if (r.ContainsKey("S") && r["S"] == FirmwareData.Length.ToString()) break;
                    Thread.Sleep(2000);
                }
                if (!r.ContainsKey("S") || r["S"] != FirmwareData.Length.ToString()) throw new SetupError("MK-FW-COPIA", "El firmware no se copió completo. Intenta de nuevo.", "llegaron " + (r.ContainsKey("S") ? r["S"] : "0") + " de " + FirmwareData.Length + " bytes");

                raw(2);
                t.Ask(new[] { ":foreach i in=[/system package find where name!=\"routeros\"] do={:do {/system package uninstall $i} on-error={}}" }, 8000);
                if (!t.Confirm("/system package downgrade")) throw new SetupError("MK-FW-ORDEN", "La antena no aceptó el cambio de versión. Avísale a tu administrador.", "no pidió confirmar «package downgrade»");
            }

            var sw = Stopwatch.StartNew(); Thread.Sleep(12000); double since = -1; string now = "";
            while (sw.Elapsed.TotalSeconds < FirmwareWait)
            {
                var p = Cable(); var a = p == null ? null : Ask(p).FirstOrDefault(x => x.Mac == ant.CableMac);
                if (a == null) { Thread.Sleep(1500); continue; }
                now = a.Version; if (since < 0) since = sw.Elapsed.TotalSeconds;
                if (now.StartsWith("6.")) { ant.Version = now; Enter(p); return; }
                if (sw.Elapsed.TotalSeconds - since > 45) throw new SetupError("MK-FW-VERSION", "La antena no cambió de versión. Avísale a tu administrador.", "sigue en la " + now + " (tenía " + old + "). " + Why(p));
                Thread.Sleep(3000);
            }
            throw new SetupError("MK-FW-NO-VUELVE", "La antena no volvió a encender después del cambio de versión. Déjala conectada 5 minutos y revísala otra vez. Si no aparece, avísale a tu administrador.", "sin anuncio después de «package downgrade»; puede necesitar Netinstall");
        }

        /// <summary>La consola tarda en abrir después de encender. La clave se puede perder al cambiar de versión.</summary>
        void Enter(Port p)
        {
            var sw = Stopwatch.StartNew();
            while (sw.Elapsed.TotalSeconds < 60)
            {
                foreach (string k in new[] { key, "" }.Distinct())
                    try { using (Door(p, "admin", k)) { key = k; return; } } catch (SetupError) { }
                Thread.Sleep(3000);
            }
            throw new SetupError("MK-CLAVE", "La antena ya quedó en la versión 6, pero no me deja entrar. Resetéala con el botón e intenta de nuevo.", "ingreso rechazado después de cambiar de versión");
        }

        /// <summary>Lo que dejó escrito la antena sobre los paquetes.</summary>
        string Why(Port p)
        {
            try
            {
                using (var t = Door(p, "admin", key))
                {
                    var r = t.Ask(new[] { ":global omni \"\"", ":foreach i in=[/log find where message~\"package|install|downgrade|upgrade|allowed|npk\"] do={:set omni ($omni.[/log get $i message].\"; \")}", Put("L", "$omni"), ":set omni", "/file remove [find where name~\"npk\"]" }, 8000);
                    return r.ContainsKey("L") && r["L"] != "" ? "Registro: " + r["L"] : "El registro no dice por qué";
                }
            }
            catch (SetupError e) { return e.Detail; }
        }

        static string Put(string k, string what) { return ":put (\"@@\".\"" + k + "=\"." + what + ".\"@@\")"; }
        static SetupError Lost() { return new SetupError("CABLE", "Se perdió la conexión con la antena. Revisa el cable e intenta de nuevo.", "sin cable de red"); }

        MacTelnet Door(Port p, string user, string pass)
        {
            foreach (var ip in p.Usable())
            {
                MacTelnet t = null;
                try
                {
                    t = new MacTelnet(ip, p.Mac, ant.CableMac.Split(':').Select(x => Convert.ToByte(x, 16)).ToArray());
                    var l = t.Open(user, pass);
                    if (l == Login.Ok) return t;
                    t.Dispose();
                    if (l == Login.Rejected) throw new SetupError("MK-CLAVE", "La antena no aceptó la clave. Escríbela otra vez o resetéala.", "ingreso rechazado por MAC");
                }
                catch (SocketException) { if (t != null) t.Dispose(); }
            }
            throw new SetupError("MK-MAC", "No pude entrar a la antena por la MAC, y así se configura. Resetéala con el botón e intenta de nuevo.", "sin respuesta por MAC");
        }

        static int Size(MacTelnet t, string name)
        {
            var r = t.Ask(new[] { Put("Z", "[:len [/file get [find where name=\"" + name + "\"] contents]]") }, 8000); string v; int n;
            if (r.TryGetValue("Z", out v) && int.TryParse(v, out n) && n > 0) return n;
            r = t.Ask(new[] { Put("Y", "[/file get [find where name=\"" + name + "\"] size]") }, 8000); // en archivos grandes no deja leer el contenido
            return r.TryGetValue("Y", out v) && int.TryParse(v, out n) ? n : -1;
        }

        /// <summary>Parte la plantilla en trozos que quepan en un archivo escrito por consola (4 KB en la versión 6), sin cortar líneas ni perder el menú.</summary>
        internal static List<string> Split(string full, int max)
        {
            var l = new List<string>(); var one = new StringBuilder(); string menu = "";
            foreach (string line in Regex.Replace(full, @"\\\n\s*", "").Split('\n'))
            {
                if (line.Trim() == "" || line.TrimStart().StartsWith("#")) continue;
                if (one.Length > 0 && Encoding.UTF8.GetByteCount(one.ToString()) + Encoding.UTF8.GetByteCount(line) + 2 > max) { l.Add(one.ToString()); one.Length = 0; if (menu != "" && !line.StartsWith("/")) one.Append(menu + "\r\n"); }
                if (Regex.IsMatch(line, @"^/[a-z0-9 -]+$")) menu = line;
                one.Append(line + "\r\n");
            }
            l.Add(one.ToString()); return l;
        }

        /// <summary>Texto entre comillas de RouterOS. Lo raro va en hexadecimal: en la consola, un «?» suelto abre la ayuda.</summary>
        static string Quote(byte[] b, int at, int n)
        {
            var q = new StringBuilder();
            for (int i = at; i < at + n; i++) { char c = (char)b[i]; if (c < 128 && (char.IsLetterOrDigit(c) || " /=-_.,:;[]()<>+*!@#%&|'~^{}".IndexOf(c) >= 0)) q.Append(c); else q.Append('\\').Append(b[i].ToString("X2")); }
            return q.ToString();
        }

        /// <summary>Escribe la plantilla por la consola: no necesita IP. false si a la antena no le cabe o no quedó igual.</summary>
        bool CopyByMac(MacTelnet t, string dir, string full)
        {
            var parts = Split(full, 3700); if (parts.Count > 9) return false;
            for (int k = 0; k < parts.Count; k++) if (k + 1 < parts.Count) parts[k] += "/import file-name=\"" + dir + File_ + (k + 2) + ".rsc\"\r\n";
            for (int k = 0; k < parts.Count; k++)
            {
                string name = dir + File_ + (k == 0 ? "" : (k + 1).ToString()); byte[] b = Encoding.UTF8.GetBytes(parts[k]); if (b.Length > 4000) return false;
                var lines = new List<string> { ":global omni \"\"", "/system identity export file=\"" + name + "\"" /* crea un .rsc, el único que acepta el reinicio */ };
                for (int i = 0; i < b.Length; i += 90) lines.Add(":set omni ($omni.\"" + Quote(b, i, Math.Min(90, b.Length - i)) + "\")");
                lines.Add(":delay 1s"); lines.Add("/file set [find where name=\"" + name + ".rsc\"] contents=$omni"); lines.Add(":set omni"); lines.Add(":delay 1s");
                t.Ask(lines, 6000);
                if (Size(t, name + ".rsc") != b.Length) return false;
            }
            return true;
        }

        /// <summary>El archivo se copia por FTP. Lo que se prende o agrega aquí se borra con el reinicio.</summary>
        void Copy(MacTelnet t, Port port, string name, byte[] data)
        {
            t.Ask(new[] { "/ip service set ftp disabled=no port=21 address=\"\"" }, 6000);
            // Un router de fábrica bloquea su puerto WAN: se deja pasar a este computador solo mientras se copia
            t.Ask(new[] { "/ip firewall filter add chain=input action=accept protocol=tcp src-address=192.168.88.5 comment=omnisync-cfg", ":do {/ip firewall filter move [find where comment=\"omnisync-cfg\"] destination=([find where !dynamic]->0)} on-error={}" }, 6000);
            string ip = ant.Ip != "" && ant.Ip != "0.0.0.0" && Finder.Opened(ant.Ip, 21) ? ant.Ip : "";
            if (ip == "")
            {
                // Sin IP que alcance este computador: se le pone la de fábrica en el puerto del cable (o en su bridge)
                t.Ask(new[]
                {
                    ":global omni [/interface ethernet get [find where default-name=\"ether1\"] name]",
                    ":if ([:len [/interface bridge port find where interface=$omni]] > 0) do={:set omni [/interface bridge port get [find where interface=$omni] bridge]}",
                    "/ip address add address=192.168.88.1/24 interface=$omni",
                }, 6000);
                for (int i = 0; i < 6 && ip == ""; i++) { if (Finder.Opened("192.168.88.1", 21)) ip = "192.168.88.1"; else Thread.Sleep(700); }
            }
            if (ip == "") throw new SetupError("MK-FTP", "La antena no me deja copiar la configuración. Resetéala con el botón e intenta de nuevo.", "FTP cerrado en " + (ant.Ip == "" ? "192.168.88.1" : ant.Ip + " y 192.168.88.1"));
            try
            {
                var rq = (FtpWebRequest)WebRequest.Create("ftp://" + ip + "/" + name);
                rq.Method = WebRequestMethods.Ftp.UploadFile; rq.Credentials = new NetworkCredential("admin", key); rq.UseBinary = true; rq.UsePassive = true; rq.KeepAlive = false; rq.Proxy = null; rq.Timeout = rq.ReadWriteTimeout = 60000;
                using (var o = rq.GetRequestStream()) o.Write(data, 0, data.Length);
                using (rq.GetResponse()) { }
            }
            catch (WebException e) { throw new SetupError("MK-FTP", "No se pudo copiar la configuración. Intenta de nuevo.", "FTP: " + e.Message); }
            finally { t.Ask(new[] { "/ip firewall filter remove [find where comment=\"omnisync-cfg\"]" }, 6000); }
        }

        /// <summary>Usuarios con los que puede quedar la antena: los que ponga la plantilla, sin clave o la de la etiqueta.</summary>
        internal static List<KeyValuePair<string, string>> Users(string cfg, string key)
        {
            var l = new List<KeyValuePair<string, string>>();
            string s = Regex.Replace(cfg, @"\\\n\s*", ""), menu = "";
            foreach (string raw in s.Split('\n'))
            {
                string x = raw.Trim(); if (x.StartsWith("/")) menu = x;
                if (!Regex.IsMatch(menu, @"^/user(\s|$)") || Regex.IsMatch(menu, @"^/user\s+(group|aaa|ssh)")) continue;
                var p = Regex.Match(x, "password=(\"(?<a>[^\"]*)\"|(?<a>\\S+))"); if (!p.Success) continue;
                var n = Regex.Match(x, @"\bname=""?(?<a>[^""\s\]]+)");
                l.Add(new KeyValuePair<string, string>(n.Success ? n.Groups["a"].Value : "admin", p.Groups["a"].Value));
            }
            l.Add(new KeyValuePair<string, string>("admin", "")); if (key != "") l.Add(new KeyValuePair<string, string>("admin", key));
            return l.Distinct().ToList();
        }

        void Check(string dir)
        {
            var sw = Stopwatch.StartNew(); Thread.Sleep(12000); // termina de apagarse: antes de eso todavía contesta la vieja
            bool seen = false, last = false; string log = ""; double since = 0;
            while (sw.Elapsed.TotalSeconds < BootWait && !last)
            {
                var p = Cable();
                if (p == null || !Ask(p).Any(x => x.Mac == ant.CableMac)) { Thread.Sleep(1500); continue; }
                if (!seen) { seen = true; since = sw.Elapsed.TotalSeconds; step(3); }
                last = log != "" || sw.Elapsed.TotalSeconds - since > 90; // ya dijo qué falló, o tuvo tiempo de sobra
                foreach (var u in Users(config, key))
                {
                    try
                    {
                        using (var t = Door(p, u.Key, u.Value))
                        {
                            var r = t.Ask(new[] { Put("K", "[:len [/file find where name~\"" + Done + "\"]]"), Put("L", "[/log get ([/log find where message~\"run-after-reset\"]->0) message]") }, 8000);
                            if (r.ContainsKey("L")) log = r["L"];
                            bool ok = r.ContainsKey("K") && r["K"] != "0";
                            if (ok || last) t.Ask(new[] { "/file remove [find where name~\"omnisync-\"]" }, 6000); // la copia lleva claves
                            if (ok) return;
                        }
                        break; // entró, pero la plantilla sigue cargando
                    }
                    catch (SetupError e) { if (e.Code == "MK-MAC") break; } // si rechaza la clave, se prueba la siguiente
                }
                Thread.Sleep(4000);
            }
            throw seen
                ? new SetupError("MK-PLANTILLA", "La antena reinició, pero la configuración no terminó de cargar. Avísale a tu administrador.", log == "" ? "no apareció la marca final de la plantilla" : "registro de la antena: " + log)
                : new SetupError("MK-NO-VUELVE", "La antena no volvió a encender. Desconéctala 10 segundos, conéctala y revísala otra vez.", "sin anuncio después del reinicio");
        }

        // ── Ubiquiti ──
        static string Cfg(string cfg, string name) { var m = Regex.Match(cfg, "^" + Regex.Escape(name) + "=(.*)$", RegexOptions.Multiline); return m.Success ? m.Groups[1].Value.Trim() : ""; }

        /// <summary>Carga el firmware por SSH, con el mismo programa que usa la antena para actualizarse. Ella revisa la firma antes de escribirlo.</summary>
        void Upgrade(string at)
        {
            raw(1); string want = Firmware.Version, ip = at.Split(':')[0];
            Func<ConnectionInfo> door = () => new ConnectionInfo(ip, SshPort, "ubnt", new PasswordAuthenticationMethod("ubnt", "ubnt")) { Timeout = TimeSpan.FromSeconds(15) };
            string said = ""; int code = 0;
            try
            {
                using (var c = new ScpClient(door())) using (var m = new MemoryStream(FirmwareData)) { c.OperationTimeout = TimeSpan.FromSeconds(120); c.Connect(); c.Upload(m, "/tmp/fwupdate.bin"); }
                using (var c = new SshClient(door()))
                {
                    c.Connect(); string n = c.RunCommand("wc -c < /tmp/fwupdate.bin").Result.Trim();
                    if (n != FirmwareData.Length.ToString()) throw new SetupError("UB-FW-COPIA", "El firmware no se copió completo. Intenta de nuevo.", "llegaron " + n + " de " + FirmwareData.Length + " bytes");
                    raw(2);
                    using (var k = c.CreateCommand("/sbin/fwupdate.real -m /tmp/fwupdate.bin 2>&1"))
                    {
                        k.CommandTimeout = TimeSpan.FromSeconds(300);
                        try { said = k.Execute(); code = k.ExitStatus; } // si todo va bien, reinicia y corta la conexión
                        catch (SshException) { } catch (SocketException) { }
                    }
                }
            }
            catch (SshException e) { throw new SetupError("UB-FW-COPIA", "No se pudo copiar el firmware a la antena. Resetéala con el botón e intenta de nuevo.", "SSH: " + e.Message); }
            catch (SocketException e) { throw new SetupError("UB-FW-COPIA", "No se pudo copiar el firmware a la antena. Resetéala con el botón e intenta de nuevo.", "SSH: " + e.Message); }
            if (code != 0) throw new SetupError("UB-FW-RECHAZO", "La antena no aceptó el firmware. Avísale a tu administrador.", "fwupdate " + code + ": " + Regex.Replace(said, @"\s+", " ").Trim());

            var sw = Stopwatch.StartNew(); double since = -1; string now = "";
            while (sw.Elapsed.TotalSeconds < FirmwareWait)
            {
                Thread.Sleep(Math.Min(4000, FirmwareWait * 100));
                var p = Cable(); var a = p == null ? null : Ask(p).FirstOrDefault(x => x.Mac == ant.CableMac);
                if (a == null) { since = -1; continue; }
                now = a.Version; if (now == want) { ant.Version = now; if (a.Ip != "" && a.Ip != "0.0.0.0") ant.Ip = at.Contains(":") ? at : a.Ip; return; }
                if (since < 0) since = sw.Elapsed.TotalSeconds;
                if (sw.Elapsed.TotalSeconds - since > FirmwareWait / 2) break; // encendida todo este rato con la versión vieja
            }
            throw now != "" && since >= 0
                ? new SetupError("UB-FW-VERSION", "La antena no cambió de versión. Avísale a tu administrador.", "sigue en la " + now + ". " + Regex.Replace(said, @"\s+", " ").Trim())
                : new SetupError("UB-FW-NO-VUELVE", "La antena no volvió a encender después del firmware. Déjala conectada 5 minutos y revísala otra vez. Si no aparece, avísale a tu administrador.", "sin respuesta después de fwupdate; puede necesitar TFTP");
        }

        void Ubnt()
        {
            step(0);
            string at = ant.Ip != "" ? ant.Ip : "192.168.1.20";
            var s = Ubiquiti.Open(at, 8000);
            if (s != null && Firmware != null) { Upgrade(at); s = null; for (int i = 0; i < 20 && s == null; i++) { s = Ubiquiti.Open(at, 8000); if (s == null) Thread.Sleep(3000); } }
            if (s == null) throw new SetupError("UB-CLAVE", "No pude entrar a la antena con la clave de fábrica. Resetéala con el botón e intenta de nuevo.", "login.cgi rechazado o sin respuesta");
            step(1);
            try { s.Upload(config); }
            catch (WebException e) { throw new SetupError("UB-COPIA", "La antena no aceptó la configuración. Intenta de nuevo.", "system.cgi: " + e.Message); }
            step(2);
            s.Apply();
            var sw = Stopwatch.StartNew(); Thread.Sleep(Math.Min(12000, UbntWait * 100)); bool seen = false;
            string host = Cfg(config, "resolv.host.1.name"), was = "";
            while (sw.Elapsed.TotalSeconds < UbntWait)
            {
                var p = Cable(); var a = p == null ? null : Ask(p).FirstOrDefault(x => x.Mac == ant.CableMac);
                if (a != null)
                {
                    if (!seen) { seen = true; step(3); }
                    was = a.Host; if (host == "" || a.Host == host) return;
                }
                Thread.Sleep(2500);
            }
            throw seen
                ? new SetupError("UB-PLANTILLA", "La antena reinició, pero no quedó con la configuración. Avísale a tu administrador.", "nombre esperado «" + host + "», tiene «" + was + "»")
                : new SetupError("UB-NO-VUELVE", "La antena no volvió a responder. Desconéctala 10 segundos, conéctala y revísala otra vez.", "sin respuesta después de aplicar");
        }
    }
}
