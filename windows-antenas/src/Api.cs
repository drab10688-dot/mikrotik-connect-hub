using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Web.Script.Serialization;

namespace Omnisync
{
    /// <summary>Error con un mensaje que el técnico puede leer.</summary>
    public class AppError : Exception
    {
        public readonly bool Session; // hay que volver a entrar
        public AppError(string msg, bool session) : base(msg) { Session = session; }
        public AppError(string msg) : this(msg, false) { }
    }

    /// <summary>Habla con el panel (solo HTTPS).</summary>
    public class Api
    {
        public string Server;
        public string Token = "";
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };

        public Api(string server) { Server = server; ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12; }

        public static Dictionary<string, object> Parse(string s) { return Json.DeserializeObject(s) as Dictionary<string, object>; }
        public static string Text(object o) { return Json.Serialize(o); }
        public static string Str(IDictionary<string, object> d, string k) { object v; return d != null && d.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : ""; }

        public Dictionary<string, object> Call(string method, string path, object body)
        {
            string text = Encoding.UTF8.GetString(Raw(method, path, body, 20000));
            Dictionary<string, object> r;
            try { r = Parse(text); } catch (Exception) { r = null; }
            object data;
            if (r == null || !r.TryGetValue("data", out data)) throw new AppError("El panel respondió algo que no entiendo. Intenta de nuevo.");
            return data as Dictionary<string, object>;
        }

        public byte[] Raw(string method, string path, object body, int timeout)
        {
            var rq = (HttpWebRequest)WebRequest.Create(Server + "/api/public/pc" + path);
            rq.Method = method; rq.Timeout = timeout; rq.ReadWriteTimeout = timeout; rq.AllowAutoRedirect = false; rq.UserAgent = "OmnisyncAntenas/" + Program.Version;
            if (Token != "") rq.Headers["Authorization"] = "Bearer " + Token;
            try
            {
                if (body != null)
                {
                    byte[] b = Encoding.UTF8.GetBytes(Text(body));
                    rq.ContentType = "application/json"; rq.ContentLength = b.Length;
                    using (var o = rq.GetRequestStream()) o.Write(b, 0, b.Length);
                }
                using (var rs = (HttpWebResponse)rq.GetResponse())
                {
                    if ((int)rs.StatusCode != 200) throw new AppError("El panel no está disponible. Intenta más tarde.");
                    return ReadAll(rs.GetResponseStream());
                }
            }
            catch (WebException e)
            {
                var rs = e.Response as HttpWebResponse;
                if (rs == null) throw new AppError("No hay conexión con el panel. Revisa tu internet.");
                string msg = "";
                using (rs)
                {
                    try { msg = Str(Parse(Encoding.UTF8.GetString(ReadAll(rs.GetResponseStream()))), "error"); } catch (Exception) { }
                    throw new AppError(msg != "" ? msg : "El panel no está disponible. Intenta más tarde.", rs.StatusCode == HttpStatusCode.Unauthorized);
                }
            }
            catch (IOException) { throw new AppError("Se cortó la conexión con el panel. Intenta de nuevo."); }
        }

        static byte[] ReadAll(Stream s) { using (var m = new MemoryStream()) { s.CopyTo(m); return m.ToArray(); } }
    }
}
