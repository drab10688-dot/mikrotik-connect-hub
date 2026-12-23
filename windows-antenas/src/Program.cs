using System;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Omnisync Antenas")]
[assembly: AssemblyProduct("Omnisync Antenas")]
[assembly: AssemblyVersion("0.1.0.0")]

namespace Omnisync
{
    public static class Program
    {
        public const string Version = "0.1.0"; // igual a PC_VERSION en vps-stack/api/src/routes/antenna-setup.ts

        [STAThread]
        public static void Main()
        {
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
