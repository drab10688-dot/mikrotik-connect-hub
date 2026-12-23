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
        public bool Reading;    // todavía se está intentando entrar a leerla
    }

    public enum Level { Ok, Warn, Bad }

    public class Verdict { public Level Level; public string Title, Detail; public string Status { get { return Level == Level.Bad ? "blocked" : "seen"; } } }

    /// <summary>Decide si la antena sirve para la red. Solo mira: no cambia nada.</summary>
    public static class Check
    {
        static int Major(string v) { var m = Regex.Match(v ?? "", @"^\s*(\d+)\."); return m.Success ? int.Parse(m.Groups[1].Value) : 0; }
        static Verdict V(Level l, string t, string d) { return new Verdict { Level = l, Title = t, Detail = d }; }

        public static Verdict Run(Antenna a, List<SetupFile> files)
        {
            if (a.NotAntenna) return V(Level.Bad, "Este equipo no es una antena", "Encontré un " + a.Model + ". Conecta la antena directamente al computador.");
            bool config = files.Any(f => f.Kind == "config" && f.Brand == a.Brand);
            if (!config) return V(Level.Warn, "Te falta la configuración", "No tienes asignada la configuración de " + (a.Brand == "mikrotik" ? "MikroTik" : "Ubiquiti") + ". Pídesela a tu administrador.");
            var fw = files.FirstOrDefault(f => f.Kind == "firmware" && f.Brand == a.Brand && string.Equals(f.Arch, a.Arch, StringComparison.OrdinalIgnoreCase)
                && (a.Brand != "mikrotik" || Major(f.Version) == 6)); // los AP de la red necesitan la 6

            if (a.Brand == "ubiquiti")
            {
                if (fw != null && fw.Version != a.Version) return V(Level.Ok, "Esta antena sirve", "Se puede dejar en la versión aprobada, " + fw.Version + ".");
                return V(Level.Ok, "Esta antena sirve", "Lista para la configuración estándar.");
            }
            int now = Major(a.Version), born = Major(a.Factory);
            if (now == 6) return V(Level.Ok, "Esta antena sirve", a.Locked ? "Ya tiene clave: parece que alguien la configuró antes." : "Lista para la configuración estándar.");
            if (now < 7) return V(Level.Warn, "No pude leer la versión", "Desconecta y conecta la antena para revisarla otra vez.");
            if (a.Locked) return V(Level.Warn, "Tiene la versión 7 y ya tiene clave", "Reiníciala de fábrica con el botón de reset para poder revisarla.");
            if (born >= 7) return V(Level.Bad, "Esta antena no es compatible con la red", "Salió de fábrica con la versión 7 y no se puede pasar a la 6. Comunícate con tu administrador o segundo nivel.");
            if (born == 6) return fw != null
                ? V(Level.Ok, "Esta antena sirve", "Tiene la versión 7 y se puede pasar a la " + fw.Version + ".")
                : V(Level.Warn, "Falta el firmware", "Se puede pasar a la versión 6, pero tu administrador debe subir el firmware para " + a.Arch + ".");
            return V(Level.Warn, "Tiene la versión 7", "No pude saber con qué versión salió de fábrica. Consulta con tu administrador.");
        }
    }
}
