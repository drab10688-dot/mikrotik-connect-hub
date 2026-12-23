using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;

namespace Omnisync
{
    public class Port
    {
        public byte[] Mac = new byte[6];
        /// <summary>IP desde las que se puede hablar por este cable: las suyas y las temporales.</summary>
        public IEnumerable<IPAddress> Usable() { return HasGateway ? Ips : Ips.Concat(new[] { IPAddress.Parse("192.168.88.5"), IPAddress.Parse("192.168.1.22") }).Distinct(); }
        public int Index; public string Name; public List<IPAddress> Ips = new List<IPAddress>(); public bool HasGateway;
    }

    /// <summary>
    /// Puerto de red del computador. Le agrega IP temporales para alcanzar una antena
    /// nueva: Windows las olvida al desconectar el cable o reiniciar, y no tocan la IP
    /// ni el DHCP que ya tenía.
    /// </summary>
    public class Cable : IDisposable
    {
        [DllImport("iphlpapi.dll")] static extern int AddIPAddress(uint ip, uint mask, int ifIndex, out uint context, out uint instance);
        [DllImport("iphlpapi.dll")] static extern int DeleteIPAddress(uint context);

        static readonly string[] Virtual = { "virtual", "hyper-v", "vmware", "tap-", "wireguard", "wintun", "vpn", "bluetooth", "loopback", "docker" };
        readonly Dictionary<string, uint> added = new Dictionary<string, uint>();

        /// <summary>Puertos de cable conectados (sin WiFi ni adaptadores virtuales).</summary>
        public static List<Port> Ports()
        {
            var l = new List<Port>();
            foreach (var n in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (n.OperationalStatus != OperationalStatus.Up) continue;
                if (n.NetworkInterfaceType != NetworkInterfaceType.Ethernet && n.NetworkInterfaceType != NetworkInterfaceType.GigabitEthernet) continue;
                string d = n.Description.ToLowerInvariant(); if (Virtual.Any(v => d.Contains(v))) continue;
                try
                {
                    var p = n.GetIPProperties(); var v4 = p.GetIPv4Properties(); if (v4 == null) continue;
                    var port = new Port { Index = v4.Index, Name = n.Name, Mac = n.GetPhysicalAddress().GetAddressBytes() };
                    foreach (var u in p.UnicastAddresses) if (u.Address.AddressFamily == AddressFamily.InterNetwork) port.Ips.Add(u.Address);
                    port.HasGateway = p.GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork && !g.Address.Equals(IPAddress.Any));
                    l.Add(port);
                }
                catch (NetworkInformationException) { }
            }
            return l;
        }

        /// <summary>Un cable que ya tiene salida a internet no se toca.</summary>
        public void Reach(Port p)
        {
            if (p.HasGateway) return;
            // Rangos de 8 direcciones: así no estorban aunque el WiFi use la misma red 192.168.1.x
            Add(p, "192.168.1.22", "255.255.255.248");  // Ubiquiti nueva: 192.168.1.20
            Add(p, "192.168.88.5", "255.255.255.248");  // MikroTik nueva: 192.168.88.1
        }

        void Add(Port p, string ip, string mask)
        {
            string key = p.Index + "|" + ip;
            var a = IPAddress.Parse(ip);
            if (p.Ips.Any(x => x.Equals(a))) return;
            uint ctx, inst;
            if (added.ContainsKey(key)) added.Remove(key); // se había desconectado el cable
            if (AddIPAddress(BitConverter.ToUInt32(a.GetAddressBytes(), 0), BitConverter.ToUInt32(IPAddress.Parse(mask).GetAddressBytes(), 0), p.Index, out ctx, out inst) == 0) added[key] = ctx;
        }

        public void Dispose() { foreach (uint c in added.Values) DeleteIPAddress(c); added.Clear(); }
    }
}
