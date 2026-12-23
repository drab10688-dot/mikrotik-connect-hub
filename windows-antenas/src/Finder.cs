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
                foreach (var a in Ask(p)) if (!all.Any(x => x.Mac == a.Mac)) all.Add(a);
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
            else if (!r.Antenna.Wifi && !r.Antenna.NotAntenna) r.Antenna = Details(r.Antenna);
            if (r.Antenna == null) { seen = null; tries = 0; }
            return r;
        }

        // Se entra a la antena una sola vez, no en cada vuelta: varios ingresos fallidos seguidos la pueden bloquear
        string seenMac = ""; Antenna seen; int tries;
        const int Tries = 3;

        /// <summary>Completa lo que no viene en el anuncio, sobre todo la MAC del WiFi.</summary>
        protected Antenna Details(Antenna a)
        {
            if (a.Mac != seenMac) { seenMac = a.Mac; seen = null; tries = 0; }
            if (seen != null) return seen;
            tries++;
            if (Enter(a) || tries >= Tries) { a.Reading = false; seen = a; } else a.Reading = true; // puede estar encendiendo
            return a;
        }

        protected virtual bool Enter(Antenna a)
        {
            string cable = a.Mac, ip = a.Ip != "" && a.Ip != "0.0.0.0" ? a.Ip : a.Brand == "mikrotik" ? "192.168.88.1" : "192.168.1.20";
            if (a.Brand == "ubiquiti") return Ubiquiti.ReadWifi(a, ip, 5000);
            bool ok = MikroTik.Read(a, ip, 8728, 1500) || (ip != "192.168.88.1" && MikroTik.Read(a, "192.168.88.1", 8728, 1500));
            if (a.Mac == "") a.Mac = cable;
            return ok;
        }

        static List<Antenna> Ask(Port p)
        {
            var l = new List<Antenna>();
            var socks = new List<Socket>();
            try
            {
                Socket mk = null;
                try
                {
                    mk = Udp(new IPEndPoint(IPAddress.Any, 5678)); socks.Add(mk);
                    mk.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.PacketInformation, true);
                }
                catch (SocketException) { mk = null; } // otro programa (WinBox) tiene el puerto: queda la prueba directa
                foreach (var ip in p.Ips.Concat(Extra(p)).Distinct())
                {
                    try
                    {
                        var u = Udp(new IPEndPoint(ip, 0)); socks.Add(u);
                        u.SendTo(Ubiquiti.Ask, new IPEndPoint(IPAddress.Broadcast, 10001));
                        u.SendTo(new byte[4], new IPEndPoint(IPAddress.Broadcast, 5678));
                    }
                    catch (SocketException) { } // la IP temporal tarda un momento en quedar lista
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
                            EndPoint from = new IPEndPoint(IPAddress.Any, 0); Antenna a;
                            if (s == mk)
                            {
                                var fl = SocketFlags.None; IPPacketInformation info;
                                int n = s.ReceiveMessageFrom(buf, 0, buf.Length, ref fl, ref from, out info);
                                if (info.Interface != p.Index) continue; // llegó por el WiFi u otro cable
                                a = MikroTik.ParseMndp(buf, n);
                            }
                            else a = Ubiquiti.Parse(buf, s.ReceiveFrom(buf, ref from));
                            if (a != null && !l.Any(x => x.Mac == a.Mac)) l.Add(a);
                        }
                        catch (SocketException) { }
                    }
                }
            }
            finally { foreach (var s in socks) s.Close(); }
            return l;
        }

        static IEnumerable<IPAddress> Extra(Port p)
        {
            if (p.HasGateway) return new IPAddress[0];
            return new[] { IPAddress.Parse("192.168.1.22"), IPAddress.Parse("192.168.88.5") };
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
