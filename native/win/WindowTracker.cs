using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Panefall.Native
{
    class Program
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MONITORINFO
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
        }

        private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        private const int DWMWA_CLOAKED = 14;
        private const uint MONITOR_DEFAULTTONEAREST = 2;

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
        private static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetThreadDesktop(IntPtr hDesktop);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
        private static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll")]
        private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SystemParametersInfo(uint uAction, uint uParam, string lpvParam, uint fuWinIni);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

        [DllImport("user32.dll")]
        private static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

        [DllImport("user32.dll")]
        private static extern IntPtr GetParent(IntPtr hWnd);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string className, string windowName);

        private const int GWL_STYLE = -16;
        private const int GWL_EXSTYLE = -20;
        private const int WS_CHILD = 0x40000000;
        private const int WS_POPUP = unchecked((int)0x80000000);
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int WS_EX_TRANSPARENT = 0x00000020;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int WS_EX_APPWINDOW = 0x00040000;
        private const uint SWP_NOACTIVATE = 0x0010;
        private const uint SWP_SHOWWINDOW = 0x0040;
        private const uint SMTO_ABORTIFHUNG = 0x0002;

        private static readonly object OutputLock = new object();

        private static void WriteLine(string text)
        {
            lock (OutputLock)
            {
                Console.WriteLine(text);
                Console.Out.Flush();
            }
        }

        private static IntPtr FindExistingWallpaperHost(IntPtr progman)
        {
            IntPtr defView = FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (defView != IntPtr.Zero)
            {
                // Windows 11 24H2+: WorkerW is a visible child of Progman beside SHELLDLL_DefView.
                IntPtr inner = FindWindowEx(progman, IntPtr.Zero, "WorkerW", null);
                if (inner != IntPtr.Zero && IsWindowVisible(inner)) return inner;
            }
            // Windows 10 and older Windows 11: top-level WorkerW right after the icon host.
            IntPtr classic = IntPtr.Zero;
            EnumWindows((h, l) =>
            {
                if (IsWindowVisible(h) && FindWindowEx(h, IntPtr.Zero, "SHELLDLL_DefView", null) != IntPtr.Zero)
                {
                    classic = FindWindowEx(IntPtr.Zero, h, "WorkerW", null);
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return classic;
        }

        /** The window above the wallpaper and below the desktop icons (Windows 10/11, 24H2+ layout). */
        private static IntPtr FindWallpaperHost()
        {
            IntPtr progman = FindWindow("Progman", null);
            if (progman == IntPtr.Zero) return IntPtr.Zero;
            IntPtr host = FindExistingWallpaperHost(progman);
            if (host != IntPtr.Zero) return host;
            // Only ask Explorer to create the wallpaper layer when it is missing; sending this
            // message when it already exists can make the desktop repaint or hide its icons.
            IntPtr ignored;
            SendMessageTimeout(progman, 0x052C, new IntPtr(0xD), new IntPtr(1), SMTO_ABORTIFHUNG, 800, out ignored);
            return FindExistingWallpaperHost(progman);
        }

        private static void AttachCloud(IntPtr hwnd, int x, int y, int w, int h)
        {
            bool ok = false;
            try
            {
                IntPtr host = FindWallpaperHost();
                if (host != IntPtr.Zero && hwnd != IntPtr.Zero && IsWindow(hwnd))
                {
                    int style = GetWindowLong(hwnd, GWL_STYLE);
                    style = (style | WS_CHILD) & ~WS_POPUP;
                    SetWindowLong(hwnd, GWL_STYLE, style);
                    SetParent(hwnd, host);
                    if (GetParent(hwnd) == host)
                    {
                        POINT origin = new POINT();
                        ClientToScreen(host, ref origin);
                        // Keep it hidden until Electron shows it, so Electron's visibility state stays in sync.
                        ok = SetWindowPos(hwnd, IntPtr.Zero, x - origin.X, y - origin.Y, w, h, SWP_NOACTIVATE);
                    }
                }
            }
            catch
            {
                ok = false;
            }
            WriteLine(string.Format("cloud:{0}:{1}", hwnd.ToInt64(), ok ? 1 : 0));
        }

        private static readonly object OverlayLock = new object();
        private static readonly HashSet<IntPtr> OverlayHwnds = new HashSet<IntPtr>();

        private const byte VK_MEDIA_NEXT_TRACK = 0xB0;
        private const byte VK_MEDIA_PREV_TRACK = 0xB1;
        private const byte VK_MEDIA_STOP = 0xB2;
        private const byte VK_MEDIA_PLAY_PAUSE = 0xB3;
        private const uint KEYEVENTF_KEYUP = 0x0002;

        private const uint SPI_SETDESKWALLPAPER = 0x0014;
        private const uint SPIF_UPDATEINIFILE = 0x01;
        private const uint SPIF_SENDCHANGE = 0x02;

        private static readonly HashSet<string> IgnoredClasses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "Progman",
            "WorkerW",
            "Shell_TrayWnd",
            "Shell_SecondaryTrayWnd",
            "Windows.UI.Core.CoreWindow",
            "ForegroundStaging",
            "EdgeUiInputTopWndClass"
        };

        private static uint excludePid = 0;

        private static bool IsExcludedProcess(uint pid)
        {
            // Skip only Panefall's own process (its overlay, panel and Control Center windows).
            // Other Electron apps are normal windows and should collect weather too.
            return pid == 0 || pid == excludePid;
        }

        static void Main(string[] args)
        {
            try
            {
                IntPtr hDesk = OpenDesktop("default", 0, false, 0x01FF);
                if (hDesk != IntPtr.Zero) SetThreadDesktop(hDesk);
            }
            catch
            {
            }

            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--exclude-pid" && i + 1 < args.Length)
                {
                    uint.TryParse(args[i + 1], out excludePid);
                }
            }

            Thread inputThread = new Thread(ReadCommands)
            {
                IsBackground = true
            };
            inputThread.Start();

            string lastJson = null;
            DateTime burstUntil = DateTime.MinValue;
            DateTime nextHeartbeat = DateTime.MinValue;
            DateTime keyActiveUntil = DateTime.MinValue;

            while (true)
            {
                try
                {
                    // Check if mouse button is down (active window drag)
                    bool mouseDragging = (GetAsyncKeyState(1) & 0x8000) != 0;
                    DateTime now = DateTime.UtcNow;

                    if (IsAnyKeyDown())
                    {
                        keyActiveUntil = now.AddSeconds(1.2);
                    }
                    bool keyActive = (now < keyActiveUntil);

                    string json = Snapshot(keyActive);
                    bool changed = (json != lastJson);

                    if (changed || now >= nextHeartbeat)
                    {
                        lastJson = json;
                        WriteLine(json);
                        nextHeartbeat = now.AddSeconds(1.0);

                        if (changed)
                        {
                            // A window moved or key state changed: trigger fast burst updates for 1.2s
                            burstUntil = now.AddSeconds(1.2);
                        }
                    }

                    int sleepMs = (mouseDragging || now < burstUntil) ? 12 : 55;
                    Thread.Sleep(sleepMs);
                }
                catch
                {
                    Thread.Sleep(50);
                }
            }
        }

        private static bool IsAnyKeyDown()
        {
            // Check standard typing/navigation keys (backspace, enter, space, 0-9, A-Z, numpad, punctuation)
            for (int vk = 0x08; vk <= 0xDF; vk++)
            {
                if (vk >= 0x10 && vk <= 0x12) continue; // ignore standalone Shift/Ctrl/Alt modifiers
                if (vk >= 0xA0 && vk <= 0xA5) continue; // ignore L/R Shift/Ctrl/Alt
                if ((GetAsyncKeyState(vk) & 0x8000) != 0) return true;
            }
            return false;
        }

        private static void AddDockIfVisible(List<string> docks, IntPtr hWnd, RECT rect)
        {
            // An auto-hidden taskbar moves off its monitor and leaves only a thin strip.
            // Ignore any rect that is not fully inside its own monitor. The full virtual
            // screen is wrong here because another monitor can sit beyond that edge.
            IntPtr hMon = MonitorFromWindow(hWnd, MONITOR_DEFAULTTONEAREST);
            MONITORINFO mi = new MONITORINFO();
            mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
            if (hMon == IntPtr.Zero || !GetMonitorInfo(hMon, ref mi)) return;
            if (rect.Left < mi.rcMonitor.Left || rect.Top < mi.rcMonitor.Top ||
                rect.Right > mi.rcMonitor.Right || rect.Bottom > mi.rcMonitor.Bottom) return;
            docks.Add(string.Format("[{0},{1},{2},{3}]", rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top));
        }

        private static string Snapshot(bool keyActive)
        {
            List<string> wins = new List<string>(32);
            List<string> docks = new List<string>(4);

            // Find primary taskbar
            IntPtr hTray = FindWindow("Shell_TrayWnd", null);
            if (hTray != IntPtr.Zero && IsWindowVisible(hTray))
            {
                RECT trayRect;
                if (GetWindowRect(hTray, out trayRect))
                {
                    AddDockIfVisible(docks, hTray, trayRect);
                }
            }

            EnumWindows((hWnd, lParam) =>
            {
                if (!IsWindowVisible(hWnd) || IsIconic(hWnd))
                    return true;

                StringBuilder className = new StringBuilder(256);
                GetClassName(hWnd, className, className.Capacity);
                string cls = className.ToString();

                // Check for secondary taskbars
                if (cls == "Shell_SecondaryTrayWnd")
                {
                    RECT secRect;
                    if (GetWindowRect(hWnd, out secRect))
                    {
                        AddDockIfVisible(docks, hWnd, secRect);
                    }
                    return true;
                }

                lock (OverlayLock)
                {
                    if (OverlayHwnds.Contains(hWnd))
                        return true;
                }

                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (IsExcludedProcess(pid))
                    return true;

                int cloaked = 0;
                DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, sizeof(int));
                if (cloaked != 0)
                    return true;

                int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);
                if ((exStyle & WS_EX_TOOLWINDOW) != 0)
                    return true;

                if (IgnoredClasses.Contains(cls))
                    return true;

                RECT rect;
                int hr = DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT)));
                if (hr != 0)
                {
                    if (!GetWindowRect(hWnd, out rect))
                        return true;
                }

                int w = rect.Right - rect.Left;
                int h = rect.Bottom - rect.Top;

                if (w >= 80 && h >= 40)
                {
                    wins.Add(string.Format("[{0},{1},{2},{3},{4}]", hWnd.ToInt64(), rect.Left, rect.Top, w, h));
                }

                return true;
            }, IntPtr.Zero);

            string dockJson = "null";
            if (docks.Count == 1)
            {
                dockJson = docks[0];
            }
            else if (docks.Count > 1)
            {
                dockJson = "[" + string.Join(",", docks.ToArray()) + "]";
            }

            return string.Format("{{\"w\":[{0}],\"m\":[],\"d\":{1},\"k\":{2},\"ax\":true}}", string.Join(",", wins.ToArray()), dockJson, keyActive ? "1" : "0");
        }

        private static void ReadCommands()
        {
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                line = line.Trim();
                if (line.StartsWith("media "))
                {
                    string action = line.Substring(6).Trim();
                    byte vk = 0;
                    if (action == "playpause") vk = VK_MEDIA_PLAY_PAUSE;
                    else if (action == "next") vk = VK_MEDIA_NEXT_TRACK;
                    else if (action == "previous") vk = VK_MEDIA_PREV_TRACK;

                    if (vk != 0)
                    {
                        keybd_event(vk, 0, 0, UIntPtr.Zero);
                        keybd_event(vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                    }
                }
                else if (line.StartsWith("wallpaper "))
                {
                    string path = line.Substring(10).Trim();
                    if (File.Exists(path))
                    {
                        SystemParametersInfo(SPI_SETDESKWALLPAPER, 0, path, SPIF_UPDATEINIFILE | SPIF_SENDCHANGE);
                    }
                }
                else if (line.StartsWith("cloud "))
                {
                    // cloud <hwnd> <x> <y> <w> <h>: put the cloud window behind desktop icons
                    string[] p = line.Split(' ');
                    long hVal;
                    int x, y, w, h;
                    if (p.Length >= 6 && long.TryParse(p[1], out hVal) &&
                        int.TryParse(p[2], out x) && int.TryParse(p[3], out y) &&
                        int.TryParse(p[4], out w) && int.TryParse(p[5], out h))
                    {
                        AttachCloud(new IntPtr(hVal), x, y, w, h);
                    }
                }
                else if (line.StartsWith("overlay "))
                {
                    long hVal;
                    if (long.TryParse(line.Substring(8).Trim(), out hVal))
                    {
                        IntPtr hOverlay = new IntPtr(hVal);
                        lock (OverlayLock)
                        {
                            OverlayHwnds.Add(hOverlay);
                        }
                        try
                        {
                            int ex = GetWindowLong(hOverlay, GWL_EXSTYLE);
                            ex |= (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT);
                            ex &= ~WS_EX_APPWINDOW;
                            SetWindowLong(hOverlay, GWL_EXSTYLE, ex);
                        }
                        catch
                        {
                        }
                    }
                }
                else if (line.StartsWith("unoverlay "))
                {
                    long hVal;
                    if (long.TryParse(line.Substring(10).Trim(), out hVal))
                    {
                        lock (OverlayLock)
                        {
                            OverlayHwnds.Remove(new IntPtr(hVal));
                        }
                    }
                }
            }
        }
    }
}
