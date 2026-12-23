using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Omnisync
{
    public enum Login { Ok, Rejected, NoAnswer }

    /// <summary>
    /// Consola de un MikroTik por su MAC, como la entrada por MAC de WinBox: sirve aunque
    /// la antena no tenga IP. El ingreso (EC-SRP5) sigue la descripción publicada por
    /// Margin Research en github.com/MarginResearch/mikrotik_authentication (Apache 2.0).
    /// </summary>
    public class MacTelnet : IDisposable
    {
        const byte Start = 0, Data = 1, Ack = 2, End = 255;
        static readonly byte[] Magic = { 0x56, 0x34, 0x12, 0xFF };
        static readonly IPEndPoint All = new IPEndPoint(IPAddress.Broadcast, 20561);

        readonly Socket sock; readonly byte[] me, it; readonly ushort session;
        uint sent, got; bool closed;
        readonly StringBuilder text = new StringBuilder();
        byte[] key; int asked; // veces que la consola preguntó dónde está el cursor

        public MacTelnet(IPAddress local, byte[] myMac, byte[] mac)
        {
            me = myMac; it = mac;
            var r = new byte[2]; Random(r); session = (ushort)(r[0] << 8 | r[1]);
            sock = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp) { EnableBroadcast = true };
            try { sock.Bind(new IPEndPoint(local, 0)); } catch (SocketException) { sock.Close(); throw; }
        }

        static void Random(byte[] b) { using (var g = RandomNumberGenerator.Create()) g.GetBytes(b); }

        /// <summary>Entra y deja la consola lista para recibir órdenes.</summary>
        public Login Open(string user, string pass)
        {
            if (!Send(Start, new byte[0], 2500)) return Login.NoAnswer;
            var priv = new byte[32]; Random(priv);
            bool odd; byte[] pub = Curve.Public(priv, out odd);
            byte[] u = Encoding.UTF8.GetBytes(user + "+ct200w50h"); // consola sin colores y sin preguntarle nada a la terminal
            if (!Send(Data, Join(Part(0, new byte[0]), Part(1, Join(u, new byte[] { 0 }, pub, new[] { (byte)(odd ? 1 : 0) }))), 2500)) return Login.NoAnswer;
            if (!Until(() => key != null || closed, 4000) || key == null) return Login.NoAnswer;
            byte[] proof;
            if (key.Length == 49) proof = Curve.Proof(user, pass, priv, pub, key.Take(32).ToArray(), key[32] != 0, key.Skip(33).ToArray());
            else if (key.Length == 16) using (var m = MD5.Create()) proof = Join(new byte[] { 0 }, m.ComputeHash(Join(new byte[] { 0 }, Encoding.UTF8.GetBytes(pass), key))); // RouterOS anterior a 6.43
            else return Login.Rejected;
            if (!Send(Data, Join(Part(2, proof), Part(3, u), Part(4, Encoding.ASCII.GetBytes("vt102")), Part(5, new byte[] { 200, 0 }), Part(6, new byte[] { 50, 0 })), 2500)) return Login.NoAnswer;

            // Primera entrada: puede ofrecer la licencia, pedir clave nueva o mostrar un aviso. No se acepta ni se cambia nada.
            int seen = 0;
            for (int i = 0; i < 12; i++)
            {
                if (!Until(() => closed || Ready(seen) || Asks(seen) != null, 6000)) return Login.NoAnswer;
                string now = Clean().Substring(seen);
                if (now.IndexOf("Login failed", StringComparison.OrdinalIgnoreCase) >= 0 || now.IndexOf("incorrect username", StringComparison.OrdinalIgnoreCase) >= 0) return Login.Rejected;
                string a = Asks(seen);
                if (a == null) return closed ? Login.Rejected : Login.Ok;
                seen = Clean().Length;
                if (!Send(Data, Encoding.ASCII.GetBytes(a), 2500)) return Login.NoAnswer;
            }
            return Login.NoAnswer;
        }

        bool Ready(int from) { string c = Clean(); return from <= c.Length && Regex.IsMatch(c.Substring(from), @"\[[^\]\r\n]+@[^\]\r\n]*\] [^\r\n]*>\s*$"); }

        string Asks(int from)
        {
            string c = Clean(); if (from > c.Length) return null; c = c.Substring(from);
            if (Regex.IsMatch(c, @"\[Y/n\][:\s]*$", RegexOptions.IgnoreCase)) return "n";
            if (Regex.IsMatch(c, @"new password>\s*$", RegexOptions.IgnoreCase)) return "\u0003"; // Ctrl+C: deja la clave como está
            if (Regex.IsMatch(c, @"(login failed|incorrect username)", RegexOptions.IgnoreCase)) return "";
            if (Regex.IsMatch(c, @"(any (other )?key|press \[?enter)[^\r\n]*\s*$", RegexOptions.IgnoreCase)) return "\r";
            return null;
        }

        /// <summary>Texto recibido sin los códigos de color y de cursor.</summary>
        string Clean() { return Regex.Replace(Regex.Replace(text.ToString(), @"\x1B(\[[0-9;?]*[A-Za-z]|[()][A-Z0-9]|[=>A-Z78])", ""), "[\u0000\u0007]", ""); }

        /// <summary>Escribe una orden y devuelve lo que imprime entre marcas @@…@@.</summary>
        public Dictionary<string, string> Ask(IEnumerable<string> lines, int wait)
        {
            var all = new StringBuilder(); // la consola repite cada letra: se guarda aparte lo de cada orden
            foreach (string l in lines)
            {
                text.Length = 0; // cada orden espera a que termine la anterior
                Func<string, bool> ends = x => { return Regex.IsMatch(Clean(), @"\n[^\n]*" + x + @"\s*$"); };
                const string prompt = @"\[[^\]\r\n]+@[^\]\r\n]*\] [^\r\n]*>", more = @"\bin:";
                if (!Send(Data, Encoding.ASCII.GetBytes(l + "\r"), 2500) || !Until(() => closed || ends(prompt) || ends(more), wait)) break;
                // Si no conoce el menú se queda en «in:» esperando más texto: un Enter la devuelve
                if (ends(more) && (!Send(Data, new byte[] { 13 }, 2500) || !Until(() => closed || ends(prompt), wait))) break;
                all.Append(Clean());
            }
            text.Length = 0;
            Send(Data, Encoding.ASCII.GetBytes(":put (\"@@\".\"FIN=1\".\"@@\")\r"), 2500);
            Until(() => closed || Clean().Contains("@@FIN=1@@"), wait);
            return Marks(all.Append(Clean()).ToString());
        }

        /// <summary>Orden que pide confirmación [y/N]. Devuelve true si la pidió y se le contestó que sí.</summary>
        public bool Confirm(string line)
        {
            text.Length = 0;
            if (!Send(Data, Encoding.ASCII.GetBytes(line + "\r"), 2500) || !Until(() => closed || Regex.IsMatch(Clean(), @"\[y/N\]\s*:?\s*$", RegexOptions.IgnoreCase), 8000) || closed) return false;
            Send(Data, new[] { (byte)'y' }, 1500); Until(() => closed, 3000);
            return true;
        }

        public static Dictionary<string, string> Marks(string t)
        {
            var r = new Dictionary<string, string>();
            foreach (Match m in Regex.Matches(t, "@@([A-Z]+)=(.*?)@@", RegexOptions.Singleline)) r[m.Groups[1].Value] = Regex.Replace(m.Groups[2].Value, "[\r\n]", "").Trim();
            return r;
        }

        // ── Paquetes ──
        static byte[] Join(params byte[][] p) { return p.SelectMany(x => x).ToArray(); }
        static byte[] Be(uint n) { return new[] { (byte)(n >> 24), (byte)(n >> 16), (byte)(n >> 8), (byte)n }; }
        static byte[] Part(byte t, byte[] d) { return Join(Magic, new[] { t }, Be((uint)d.Length), d); }
        byte[] Pack(byte type, uint count, byte[] d) { return Join(new byte[] { 1, type }, me, it, new[] { (byte)(session >> 8), (byte)session, (byte)0, (byte)0x15 }, Be(count), d); }

        /// <summary>Envía y repite hasta que la antena confirme.</summary>
        bool Send(byte type, byte[] d, int wait)
        {
            byte[] p = Pack(type, sent, d); uint want = sent + (uint)d.Length; bool ok = false;
            var sw = Stopwatch.StartNew();
            while (!ok && !closed && sw.ElapsedMilliseconds < wait)
            {
                Put(p);
                var one = Stopwatch.StartNew();
                while (!ok && !closed && one.ElapsedMilliseconds < 400) ok = Read(100, want);
            }
            sent = want; return ok;
        }
        void Put(byte[] p) { try { sock.SendTo(p, All); } catch (SocketException) { } }

        bool Until(Func<bool> done, int wait)
        {
            var sw = Stopwatch.StartNew();
            while (!done()) { if (sw.ElapsedMilliseconds > wait) return false; Read(100, uint.MaxValue); if (asked > 0) { asked = 0; Send(Data, Encoding.ASCII.GetBytes("\u001B[1;1R"), 2500); } }
            return true;
        }

        /// <summary>Recibe un paquete. Devuelve true si confirma hasta «want».</summary>
        bool Read(int wait, uint want)
        {
            if (!sock.Poll(wait * 1000, SelectMode.SelectRead)) return false;
            var b = new byte[2048]; int n; EndPoint from = new IPEndPoint(IPAddress.Any, 0);
            try { n = sock.ReceiveFrom(b, ref from); } catch (SocketException) { return false; }
            if (n < 22 || b[0] != 1 || !Same(b, 2, it) || !Same(b, 8, me) || (b[16] << 8 | b[17]) != session) return false;
            uint c = (uint)(b[18] << 24 | b[19] << 16 | b[20] << 8 | b[21]);
            if (b[1] == Ack) return c == want;
            if (b[1] == End) { closed = true; return false; }
            if (b[1] != Data) return false;
            Put(Pack(Ack, c + (uint)(n - 22), new byte[0]));
            if (c != got) return false; // repetido o fuera de orden: lo vuelve a enviar
            got += (uint)(n - 22);
            int i = 22;
            while (i < n)
            {
                if (i + 9 <= n && Same(b, i, Magic))
                {
                    int len = b[i + 5] << 24 | b[i + 6] << 16 | b[i + 7] << 8 | b[i + 8];
                    if (len < 0 || i + 9 + len > n) break;
                    if (b[i + 4] == 1) key = b.Skip(i + 9).Take(len).ToArray();
                    i += 9 + len;
                }
                else { string t = Encoding.UTF8.GetString(b, i, n - i); if (t.Contains("\u001B[6n")) asked++; text.Append(t); break; }
            }
            if (text.Length > 200000) text.Remove(0, 100000);
            return false;
        }
        static bool Same(byte[] b, int at, byte[] x) { for (int i = 0; i < x.Length; i++) if (b[at + i] != x[i]) return false; return true; }

        public void Dispose() { if (!closed) Put(Pack(End, sent, new byte[0])); sock.Close(); }

        /// <summary>Curva 25519 en coordenadas (x, y) completas, como la usa el ingreso de MikroTik.</summary>
        static class Curve
        {
            static readonly BigInteger P = BigInteger.Pow(2, 255) - 19, R = BigInteger.Pow(2, 252) + BigInteger.Parse("27742317777372353535851937790883648493"), A = 486662;
            struct Pt { public BigInteger X, Y; public bool Inf; }

            static BigInteger M(BigInteger n) { n %= P; return n.Sign < 0 ? n + P : n; }
            static BigInteger Inv(BigInteger n) { return BigInteger.ModPow(M(n), P - 2, P); }
            static BigInteger Num(byte[] be) { return new BigInteger(be.Reverse().Concat(new byte[] { 0 }).ToArray()); }
            static byte[] Bytes(BigInteger n) { var b = n.ToByteArray(); Array.Resize(ref b, 32); Array.Reverse(b); return b; }
            static byte[] Sha(byte[] b) { using (var h = SHA256.Create()) return h.ComputeHash(b); }

            static bool Lift(BigInteger x, bool odd, out Pt p)
            {
                x = M(x); BigInteger v = M(x * x * x + A * x * x + x);
                BigInteger y = BigInteger.ModPow(v, (P + 3) / 8, P);
                if (M(y * y) != v) y = M(y * BigInteger.ModPow(2, (P - 1) / 4, P));
                p = new Pt { X = x, Y = y };
                if (M(y * y) != v) return false;
                if (!y.IsEven != odd) p.Y = M(-y);
                return true;
            }
            static Pt Add(Pt a, Pt b)
            {
                if (a.Inf) return b; if (b.Inf) return a;
                BigInteger l;
                if (a.X == b.X)
                {
                    if (M(a.Y + b.Y).IsZero) return new Pt { Inf = true };
                    l = M((3 * a.X * a.X + 2 * A * a.X + 1) * Inv(2 * a.Y));
                }
                else l = M((b.Y - a.Y) * Inv(b.X - a.X));
                var x = M(l * l - A - a.X - b.X); return new Pt { X = x, Y = M(l * (a.X - x) - a.Y) };
            }
            static Pt Mul(BigInteger k, Pt p)
            {
                var r = new Pt { Inf = true };
                for (; !k.IsZero; k >>= 1) { if (!k.IsEven) r = Add(r, p); p = Add(p, p); }
                return r;
            }
            static Pt G() { Pt g; Lift(9, false, out g); return g; }

            public static byte[] Public(byte[] priv, out bool odd) { var p = Mul(Num(priv) % R, G()); odd = !p.Y.IsEven; return Bytes(p.X); }

            public static byte[] Proof(string user, string pass, byte[] priv, byte[] pub, byte[] server, bool serverOdd, byte[] salt)
            {
                byte[] v = Sha(Join(salt, Sha(Encoding.UTF8.GetBytes(user + ":" + pass))));
                bool o; byte[] x = Sha(Public(v, out o)); Pt gamma, w;
                while (!Lift(Num(Sha(x)), true, out gamma)) x = Bytes(Num(x) + 1);
                if (!Lift(Num(server), serverOdd, out w)) throw new IOException("clave de la antena inválida");
                byte[] j = Sha(Join(pub, server));
                var z = Mul((Num(v) * Num(j) + Num(priv)) % R, Add(w, gamma));
                return Sha(Join(j, Bytes(z.X)));
            }
        }
    }
}
