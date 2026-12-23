using System;
using System.IO;
using System.Net;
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
        /// <summary>Entra a la página de la antena con el usuario de fábrica y lee la MAC del WiFi (ath0).</summary>
        public static bool ReadWifi(Antenna a, string host, int timeout)
        {
            foreach (string scheme in new[] { "https", "http" })
            {
                try
                {
                    var jar = new CookieContainer(); string b = scheme + "://" + host;
                    string go; Web(b + "/", jar, null, timeout, out go);
                    int at = go.IndexOf("/cookiechecker"); if (at >= 0) Web(b + go.Substring(at), jar, null, timeout);
                    Web(b + "/login.cgi?uri=/index.html", jar, null, timeout);
                    Web(b + "/login.cgi", jar, "username=ubnt&password=ubnt&uri=%2Fstatus.cgi&Submit=Login", timeout);
                    string mac = WifiMac(Web(b + "/status.cgi", jar, null, timeout));
                    if (mac != "") { a.Mac = mac; a.Wifi = true; return true; }
                }
                catch (WebException) { }
                catch (IOException) { }
            }
            return false;
        }

        public static string WifiMac(string status)
        {
            var m = Regex.Match(status, "\"ifname\"\\s*:\\s*\"ath0\"[^{}]*?\"hwaddr\"\\s*:\\s*\"([0-9A-Fa-f:]{17})\"");
            string mac = m.Success ? m.Groups[1].Value.ToUpperInvariant() : "";
            return mac.StartsWith("00:00:00") ? "" : mac;
        }

        static string Web(string url, CookieContainer jar, string form, int timeout) { string go; return Web(url, jar, form, timeout, out go); }

        static string Web(string url, CookieContainer jar, string form, int timeout, out string location)
        {
            location = "";
            var rq = (HttpWebRequest)WebRequest.Create(url);
            rq.Proxy = null; rq.Timeout = rq.ReadWriteTimeout = timeout; rq.AllowAutoRedirect = false; rq.KeepAlive = false; rq.CookieContainer = jar; rq.UserAgent = "Mozilla/5.0";
            rq.ServicePoint.Expect100Continue = false;
            rq.ServerCertificateValidationCallback = (o, c, ch, e) => true; // certificado propio de la antena, conectada directo al cable
            if (form != null)
            {
                byte[] d = Encoding.ASCII.GetBytes(form); rq.Method = "POST"; rq.ContentType = "application/x-www-form-urlencoded"; rq.ContentLength = d.Length;
                rq.Referer = url + "?uri=/index.html";
                using (var o = rq.GetRequestStream()) o.Write(d, 0, d.Length);
            }
            using (var rs = rq.GetResponse()) using (var r = new StreamReader(rs.GetResponseStream(), Encoding.UTF8))
            {
                location = rs.Headers["Location"] ?? "";
                var t = new char[262144]; int n = r.ReadBlock(t, 0, t.Length); return new string(t, 0, n);
            }
        }

        static string Mac(byte[] b, int i) { return BitConverter.ToString(b, i, 6).Replace('-', ':'); }
    }
}
