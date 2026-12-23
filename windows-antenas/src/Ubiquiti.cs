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
                else if (t == 0x0B) a.Host = Encoding.UTF8.GetString(b, i, n).TrimEnd('\0');
                else if (t == 0x0C) shortName = Encoding.ASCII.GetString(b, i, n).TrimEnd('\0');
                else if (t == 0x14) full = Encoding.ASCII.GetString(b, i, n).TrimEnd('\0');
                i += n;
            }
            a.Model = full != "" ? full : shortName;
            return a.Mac == "" ? null : a;
        }
        /// <summary>Página de la antena, ya con la sesión abierta.</summary>
        public class Session
        {
            internal string Base, Status; internal CookieContainer Jar = new CookieContainer(); internal int Timeout;

            /// <summary>Sube system.cfg como «Upload configuration» de la página Sistema.</summary>
            public void Upload(string cfg)
            {
                string bnd = "----omni" + DateTime.Now.Ticks;
                byte[] d = Encoding.UTF8.GetBytes("--" + bnd + "\r\nContent-Disposition: form-data; name=\"cfgfile\"; filename=\"system.cfg\"\r\nContent-Type: application/octet-stream\r\n\r\n" + cfg +
                    "\r\n--" + bnd + "\r\nContent-Disposition: form-data; name=\"cfgupload\"\r\n\r\nUpload\r\n--" + bnd + "--\r\n");
                string go; Web(Base + "/system.cgi", Jar, d, "multipart/form-data; boundary=" + bnd, Math.Max(Timeout, 30000), out go);
            }
            /// <summary>airOS guarda y reinicia: es normal que corte la respuesta.</summary>
            public void Apply() { try { Web(Base + "/apply.cgi", Jar, null, 20000); } catch (WebException) { } catch (IOException) { } }
        }

        /// <summary>Entra con el usuario de fábrica; null si no se puede.</summary>
        public static Session Open(string host, int timeout)
        {
            foreach (string scheme in new[] { "https", "http" })
            {
                try
                {
                    var s = new Session { Base = scheme + "://" + host, Timeout = timeout }; string b = s.Base;
                    string go; Web(b + "/", s.Jar, null, timeout, out go);
                    int at = go.IndexOf("/cookiechecker"); if (at >= 0) Web(b + go.Substring(at), s.Jar, null, timeout);
                    Web(b + "/login.cgi?uri=/index.html", s.Jar, null, timeout);
                    Web(b + "/login.cgi", s.Jar, "username=ubnt&password=ubnt&uri=%2Fstatus.cgi&Submit=Login", timeout);
                    s.Status = Web(b + "/status.cgi", s.Jar, null, timeout);
                    if (s.Status.TrimStart().StartsWith("{")) return s;
                }
                catch (WebException) { }
                catch (IOException) { }
            }
            return null;
        }

        /// <summary>Lee la MAC del WiFi (ath0).</summary>
        public static bool ReadWifi(Antenna a, string host, int timeout)
        {
            var s = Open(host, timeout); string mac = s == null ? "" : WifiMac(s.Status);
            if (mac == "") return false;
            a.Mac = mac; a.Wifi = a.Entered = true; return true;
        }

        public static string WifiMac(string status)
        {
            var m = Regex.Match(status, "\"ifname\"\\s*:\\s*\"ath0\"[^{}]*?\"hwaddr\"\\s*:\\s*\"([0-9A-Fa-f:]{17})\"");
            string mac = m.Success ? m.Groups[1].Value.ToUpperInvariant() : "";
            return mac.StartsWith("00:00:00") ? "" : mac;
        }

        static string Web(string url, CookieContainer jar, string form, int timeout) { string go; return Web(url, jar, form, timeout, out go); }

        static string Web(string url, CookieContainer jar, string form, int timeout, out string location) { return Web(url, jar, form == null ? null : Encoding.ASCII.GetBytes(form), "application/x-www-form-urlencoded", timeout, out location); }

        static string Web(string url, CookieContainer jar, byte[] body, string type, int timeout, out string location)
        {
            location = "";
            var rq = (HttpWebRequest)WebRequest.Create(url);
            rq.Proxy = null; rq.Timeout = rq.ReadWriteTimeout = timeout; rq.AllowAutoRedirect = false; rq.KeepAlive = false; rq.CookieContainer = jar; rq.UserAgent = "Mozilla/5.0";
            rq.ServicePoint.Expect100Continue = false;
            rq.ServerCertificateValidationCallback = (o, c, ch, e) => true; // certificado propio de la antena, conectada directo al cable
            if (body != null)
            {
                byte[] d = body; rq.Method = "POST"; rq.ContentType = type; rq.ContentLength = d.Length;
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
