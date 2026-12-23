using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Net;
using System.Net.Sockets;

namespace Omnisync
{
    public class Found { public bool Plugged, InternetCable, Many; public Antenna Antenna; }

    /// <summary>Busca una antena en el cable de red.</summary>
    public class Finder : IDisposable
    {
        readonly Cable cable = new Cable();

        public virtual Found Look()
        {
            var r = new Found();
            var ports = Cable.Ports();
            r.Plugged = ports.Count > 0;
            var all = new List<Antenna>();
            foreach (var p in ports)
            {
                cable.Reach(p);
                foreach (var a in Ask(p)) if (!all.Any(x => x.Mac == a.Mac)) { a.Port = p; a.CableMac = a.Mac; all.Add(a); }
                if (!p.HasGateway && all.Count == 0)
                {
                    // El firewall puede tapar el anuncio: se prueba directo en la IP de fábrica
                    var m = new Antenna { Brand = "mikrotik" };
                    if (MikroTik.Read(m, "192.168.88.1", 8728, 1200) && m.Mac != "") all.Add(m);
                }
            }
            // Por el cable de internet puede aparecer el router de la oficina: solo cuentan las antenas
            var radios = all.Where(a => !a.NotAntenna).ToList();
            if (radios.Count > 1) { r.Many = true; return r; }
            r.Antenna = radios.Count == 1 ? radios[0] : ports.Any(p => !p.HasGateway) ? all.FirstOrDefault() : null;
            if (r.Antenna == null) r.InternetCable = r.Plugged && ports.All(p => p.HasGateway);
            else if (!r.Antenna.Entered && !r.Antenna.NotAntenna) r.Antenna = Details(r.Antenna);
            if (r.Antenna == null) { seen = null; tries = 0; }
            return r;
        }

        // Se entra a la antena una sola vez, no en cada vuelta: varios ingresos fallidos seguidos la pueden bloquear
        string seenMac = ""; Antenna seen; int tries;
        const int Tries = 3;

        /// <summary>Completa lo que no viene en el anuncio, sobre todo la MAC del WiFi.</summary>
        protected Antenna Details(Antenna a)
        {
            if (a.Mac != seenMac) { seenMac = a.Mac; seen = null; tries = 0; key = ""; }
            if (seen != null) return seen;
            tries++;
            if (Enter(a) || a.Locked || tries >= Tries) { a.Reading = false; seen = a; } else a.Reading = true; // puede estar encendiendo
            return a;
        }

        protected virtual bool Enter(Antenna a)
        {
            string cable = a.Mac, ip = a.Ip != "" && a.Ip != "0.0.0.0" ? a.Ip : a.Brand == "mikrotik" ? "192.168.88.1" : "192.168.1.20";
            if (a.Brand == "ubiquiti") return Ubiquiti.ReadWifi(a, ip, 5000);
            // Por la MAC primero; la API y SSH quedan de respaldo. Sin clave, como viene de fábrica, o con la que escribió el técnico
            bool ok = false; string typed = key;
            Login l = a.Port == null ? Login.NoAnswer : MikroTik.ReadMac(a, a.Port, typed);
            ok = l == Login.Ok;
            if (l == Login.NoAnswer) foreach (string at in new[] { ip, "192.168.88.1" }.Distinct())
            {
                ok = MikroTik.Read(a, at, 8728, 1500, typed) && a.Entered;
                if (!ok && !a.Locked && Opened(at, 22)) ok = MikroTik.ReadSsh(a, at, 22, typed) == Login.Ok;
                if (ok || a.Locked) break; // si respondió, por otro camino la clave es la misma
            }
            a.BadKey = !ok && a.Locked && typed != "";
            if (a.Mac == "") a.Mac = cable;
            return ok;
        }

        string key = ""; public string Key { get { return key; } }
        /// <summary>El mismo cable, con las IP que tiene ahora; null si se desconectó.</summary>
        public Port Again(Port p) { var n = Cable.Ports().FirstOrDefault(x => x.Index == p.Index); if (n != null) cable.Reach(n); return n; }
        public void Forget() { seen = null; seenMac = ""; tries = 0; }
        /// <summary>Clave de la etiqueta que escribe el técnico. Solo vive mientras el programa está abierto.</summary>
        public void UseKey(string k) { key = k; seen = null; tries = 0; }

        internal static bool Opened(string ip, int port)
        {
            using (var c = new TcpClient())
            {
                try { var w = c.BeginConnect(ip, port, null, null); if (!w.AsyncWaitHandle.WaitOne(1200)) return false; c.EndConnect(w); return true; }
                catch (SocketException) { return false; }
            }
        }

        internal static List<Antenna> Ask(Port p)
        {
            var l = new List<Antenna>();
            var socks = new List<Socket>();
            try
            {
                // Se pregunta desde el mismo puerto en el que contesta la MikroTik: así el firewall de Windows deja pasar la respuesta
                var mks = new List<Socket>();
                foreach (var ip in p.Usable())
                {
                    try { var u = Udp(new IPEndPoint(ip, 0)); socks.Add(u); u.SendTo(Ubiquiti.Ask, new IPEndPoint(IPAddress.Broadcast, 10001)); }
                    catch (SocketException) { continue; } // la IP temporal tarda un momento en quedar lista
                    try { var m = Udp(new IPEndPoint(ip, 5678)); socks.Add(m); mks.Add(m); m.SendTo(new byte[4], new IPEndPoint(IPAddress.Broadcast, 5678)); }
                    catch (SocketException) { } // otro programa (WinBox) tiene el puerto: queda la prueba directa
                }
                var sw = Stopwatch.StartNew(); var buf = new byte[2048];
                while (sw.ElapsedMilliseconds < 1500 && socks.Count > 0)
                {
                    var ready = new List<Socket>(socks);
                    Socket.Select(ready, null, null, 200000);
                    foreach (var s in ready)
                    {
                        try
                        {
                            EndPoint from = new IPEndPoint(IPAddress.Any, 0);
                            int n = s.ReceiveFrom(buf, ref from);
                            var a = mks.Contains(s) ? MikroTik.ParseMndp(buf, n) : Ubiquiti.Parse(buf, n);
                            if (a != null && !l.Any(x => x.Mac == a.Mac)) l.Add(a);
                        }
                        catch (SocketException) { }
                    }
                }
            }
            finally { foreach (var s in socks) s.Close(); }
            return l;
        }

        static Socket Udp(IPEndPoint local)
        {
            var s = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
            try
            {
                s.EnableBroadcast = true; s.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
                s.Bind(local); return s;
            }
            catch (SocketException) { s.Close(); throw; }
        }
        public void Dispose() { cable.Dispose(); }
    }
}
