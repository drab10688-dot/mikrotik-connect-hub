using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;

namespace Omnisync
{
    public class Antenna
    {
        public string Brand, Mac = "", Model = "", Version = "", Arch = "", Serial = "", Factory = "", Ip = "";
        public bool Locked;     // MikroTik que ya no tiene el usuario de fábrica
        public bool NotAntenna; // es otro equipo (un router, por ejemplo)
        public bool Wifi;       // Mac es la del WiFi (la que se ve en la torre); si no, la del cable
        public bool Entered;    // se pudo entrar con la clave de fábrica o la de la etiqueta
        public bool BadKey;     // la clave que escribió el técnico no sirvió
        public string CableMac = "", Host = ""; // MAC con la que se anuncia por el cable, y el nombre del equipo
        public Port Port;       // cable por el que se vio
        public bool Reading;    // todavía se está intentando entrar a leerla
    }

    public enum Level { Ok, Warn, Bad }

    public class Verdict { public Level Level; public string Title, Detail; public string Status { get { return Level == Level.Bad ? "blocked" : "seen"; } } }

    /// <summary>Decide si la antena sirve para la red. Solo mira: no cambia nada.</summary>
    public static class Check
    {
        /// <summary>¿Se puede configurar ya? La MikroTik en versión 7 primero tiene que pasar a la 6.</summary>
        public static bool CanSetUp(Antenna a, List<SetupFile> files)
        {
            if (a.NotAntenna || a.CableMac == "" || !files.Any(f => f.Kind == "config" && f.Brand == a.Brand)) return false;
            return a.Brand == "mikrotik" ? a.Entered && (Major(a.Version) == 6 || Firmware(a, files) != null) : a.Wifi;
        }

        /// <summary>Firmware aprobado que hay que instalarle antes de configurarla; null si no hace falta o no se puede.</summary>
        public static SetupFile Firmware(Antenna a, List<SetupFile> files)
        {
            var fw = Approved(a, files); if (fw == null) return null;
            if (a.Brand == "ubiquiti") return a.Wifi && a.Version != "" && Compare(a.Version, fw.Version) < 0 ? fw : null; // nunca la baja de versión
            return Major(a.Version) >= 7 && Major(a.Factory) == 6 && Compare(a.Factory, fw.Version) <= 0 ? fw : null;
        }

        static SetupFile Approved(Antenna a, List<SetupFile> files)
        {
            return files.FirstOrDefault(f => f.Kind == "firmware" && f.Brand == a.Brand && string.Equals(f.Arch, a.Arch, StringComparison.OrdinalIgnoreCase)
                && (a.Brand != "mikrotik" || Major(f.Version) == 6)); // los AP de la red necesitan la 6
        }

        public static int Compare(string a, string b)
        {
            Func<string, int[]> n = v => Regex.Matches((v ?? "").Split(' ')[0], @"\d+").Cast<Match>().Select(m => int.Parse(m.Value)).Concat(new int[4]).Take(4).ToArray();
            int[] x = n(a), y = n(b); for (int i = 0; i < 4; i++) if (x[i] != y[i]) return x[i].CompareTo(y[i]); return 0;
        }

        static int Major(string v) { var m = Regex.Match(v ?? "", @"^\s*(\d+)\."); return m.Success ? int.Parse(m.Groups[1].Value) : 0; }
        static Verdict V(Level l, string t, string d) { return new Verdict { Level = l, Title = t, Detail = d }; }

        public static Verdict Run(Antenna a, List<SetupFile> files)
        {
            if (a.NotAntenna) return V(Level.Bad, "Este equipo no es una antena", "Encontré un " + a.Model + ". Conecta la antena directamente al computador.");
            bool config = files.Any(f => f.Kind == "config" && f.Brand == a.Brand);
            if (!config) return V(Level.Warn, "Te falta la configuración", "No tienes asignada la configuración de " + (a.Brand == "mikrotik" ? "MikroTik" : "Ubiquiti") + ". Pídesela a tu administrador.");
            var fw = Approved(a, files);

            if (a.Brand == "ubiquiti")
            {
                if (Firmware(a, files) != null) return V(Level.Ok, "Esta antena sirve", "Primero se actualiza a la versión aprobada, " + fw.Version + ", y luego se configura.");
                return V(Level.Ok, "Esta antena sirve", "Lista para la configuración estándar.");
            }
            if (!a.Entered && a.Locked) return a.BadKey
                ? V(Level.Warn, "Esa clave no es", "Revisa la etiqueta de la antena y escríbela igual, con mayúsculas y minúsculas. Si ya se la cambiaron, resetéala.")
                : V(Level.Warn, "Esta antena pide clave", "Escribe la que trae en la etiqueta. Si no la tiene o ya se la cambiaron, resetéala.");
            if (!a.Entered) return V(Level.Warn, "No pude entrar a la antena", "La veo, pero no me deja entrar por la MAC, por la API ni por SSH. Resetéala para dejarla como viene de fábrica.");
            int now = Major(a.Version), born = Major(a.Factory);
            if (now == 6) return V(Level.Ok, "Esta antena sirve", "Lista para la configuración estándar.");
            if (now < 7) return V(Level.Warn, "No pude leer la versión", "Desconecta y conecta la antena para revisarla otra vez.");
            if (born >= 7) return V(Level.Bad, "Esta antena no es compatible con la red", "Salió de fábrica con la versión 7 y no se puede pasar a la 6. Comunícate con tu administrador o segundo nivel.");
            if (born == 6 && fw != null && Firmware(a, files) == null) return V(Level.Warn, "Falta un firmware más nuevo", "Salió de fábrica con la " + a.Factory + " y el aprobado es el " + fw.Version + ". Pídele a tu administrador uno más nuevo de la versión 6.");
            if (born == 6) return fw != null
                ? V(Level.Ok, "Esta antena sirve", "Tiene la versión 7: primero se pasa a la " + fw.Version + " y luego se configura.")
                : V(Level.Warn, "Falta el firmware", "Se puede pasar a la versión 6, pero tu administrador debe subir el firmware para " + a.Arch + ".");
            return V(Level.Warn, "Tiene la versión 7", "No pude saber con qué versión salió de fábrica. Consulta con tu administrador.");
        }
    }
}
