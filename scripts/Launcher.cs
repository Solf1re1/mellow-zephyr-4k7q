using System;
using System.Diagnostics;
using System.IO;

namespace Panefall.Launcher
{
    class Program
    {
        static string FindCsc()
        {
            string chosen = Environment.GetEnvironmentVariable("CSC");
            if (!string.IsNullOrEmpty(chosen) && File.Exists(chosen)) return chosen;

            string winDir = Environment.GetEnvironmentVariable("WINDIR");
            if (string.IsNullOrEmpty(winDir)) winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            foreach (string edition in new string[] { "Framework64", "Framework" })
            {
                string baseDir = Path.Combine(winDir, "Microsoft.NET", edition);
                if (!Directory.Exists(baseDir)) continue;
                string[] versions = Directory.GetDirectories(baseDir);
                Array.Sort(versions);
                Array.Reverse(versions);
                foreach (string version in versions)
                {
                    string csc = Path.Combine(version, "csc.exe");
                    if (File.Exists(csc)) return csc;
                }
            }
            return null;
        }

        static void Main(string[] args)
        {
            string rootDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            string trackerExe = Path.Combine(rootDir, "build", "bin", "panefall-window-tracker.exe");
            string trackerSrc = Path.Combine(rootDir, "native", "win", "WindowTracker.cs");

            // Build tracker if missing
            if (!File.Exists(trackerExe) && File.Exists(trackerSrc))
            {
                try
                {
                    string csc = FindCsc();
                    if (!string.IsNullOrEmpty(csc))
                    {
                        Directory.CreateDirectory(Path.Combine(rootDir, "build", "bin"));
                        Process p = Process.Start(new ProcessStartInfo
                        {
                            FileName = csc,
                            Arguments = string.Format("/target:winexe /optimize+ /out:\"{0}\" \"{1}\"", trackerExe, trackerSrc),
                            CreateNoWindow = true,
                            UseShellExecute = false,
                            WindowStyle = ProcessWindowStyle.Hidden
                        });
                        if (p != null) p.WaitForExit();
                    }
                }
                catch
                {
                }
            }

            // Path to Electron
            string electronExe = Path.Combine(rootDir, "node_modules", "electron", "dist", "electron.exe");
            if (!File.Exists(electronExe))
            {
                electronExe = "electron.exe";
            }

            string arguments = string.Format("\"{0}\"", rootDir);
            if (args != null && args.Length > 0)
            {
                arguments += " " + string.Join(" ", args);
            }

            Environment.SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", null);

            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = electronExe,
                Arguments = arguments,
                WorkingDirectory = rootDir,
                CreateNoWindow = true,
                UseShellExecute = false,
                WindowStyle = ProcessWindowStyle.Hidden
            };

            try
            {
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                System.Windows.Forms.MessageBox.Show(
                    "Failed to start Panefall:\n" + ex.Message,
                    "Panefall",
                    System.Windows.Forms.MessageBoxButtons.OK,
                    System.Windows.Forms.MessageBoxIcon.Error
                );
            }
        }
    }
}
