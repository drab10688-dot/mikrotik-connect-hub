using System;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Omnisync Antenas")]
[assembly: AssemblyProduct("Omnisync Antenas")]
[assembly: AssemblyVersion("0.3.0.0")]

namespace Omnisync
{
    public static class Program
    {
        public const string Version = "0.3.0"; // igual a PC_VERSION en vps-stack/api/src/routes/antenna-setup.ts

        // La librería de SSH va dentro del .exe para que siga siendo un solo archivo
        static Assembly Inside(object o, ResolveEventArgs e)
        {
            if (!e.Name.StartsWith("Renci.SshNet,")) return null;
            using (var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("Renci.SshNet.dll")) { var b = new byte[s.Length]; int n = 0; while (n < b.Length) n += s.Read(b, n, b.Length - n); return Assembly.Load(b); }
        }

        [STAThread]
        public static void Main()
        {
            AppDomain.CurrentDomain.AssemblyResolve += Inside;
            bool first;
            using (new Mutex(true, "OmnisyncAntenas", out first))
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                if (!first) { MessageBox.Show("El programa ya está abierto.", "Omnisync Antenas"); return; }
                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Omnisync Antenas");
                using (var finder = new Finder()) Application.Run(new MainForm(new Api("https://omnisync.ddns.net"), new Store(dir), finder));
            }
        }
    }
}
