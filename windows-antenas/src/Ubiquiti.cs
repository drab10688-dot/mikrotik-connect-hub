using System;
using System.Text;
using System.Text.RegularExpressions;

namespace Omnisync
{
    public static class Ubiquiti
    {
        public static readonly byte[] Ask = { 1, 0, 0, 0 };

        /// <summary>Respuesta de descubrimiento de airOS. No necesita usuario ni clave.</summary>
        public static Antenna Parse(byte[] b, int len)
        {
            if (len < 8 || (b[0] != 1 && b[0] != 2)) return null;
            var a = new Antenna { Brand = "ubiquiti" };
            string shortName = "", full = "";
            int i = 4;
            while (i + 3 <= len)
            {
                int t = b[i], n = b[i + 1] << 8 | b[i + 2]; i += 3;
                if (i + n > len) break;
                if (t == 1 && n == 6 && a.Mac == "") a.Mac = Mac(b, i);
                else if (t == 2 && n == 10)
                {
                    a.Mac = Mac(b, i);
                    string ip = b[i + 6] + "." + b[i + 7] + "." + b[i + 8] + "." + b[i + 9];
                    if (a.Ip == "" || ip.StartsWith("192.168.")) a.Ip = ip;
                }
                else if (t == 3)
                {
                    string v = Encoding.ASCII.GetString(b, i, n); // XW.ar934x.v6.3.11.33396…
                    a.Arch = v.Split('.')[0];
                    var m = Regex.Match(v, @"v(\d+\.\d+(?:\.\d+)?)"); if (m.Success) a.Version = m.Groups[1].Value;
                }
                else if (t == 0x0C) shortName = Encoding.ASCII.GetString(b, i, n).TrimEnd('\0');
                else if (t == 0x14) full = Encoding.ASCII.GetString(b, i, n).TrimEnd('\0');
                i += n;
            }
            a.Model = full != "" ? full : shortName;
            return a.Mac == "" ? null : a;
        }
        static string Mac(byte[] b, int i) { return BitConverter.ToString(b, i, 6).Replace('-', ':'); }
    }
}
