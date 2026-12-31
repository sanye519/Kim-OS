// Kim OS Native Windows Screenshot Agent (Win32 RegisterHotKey + Multi-Monitor DPI-Aware Freeze + Annotate + Collect)
// Strictly C# 5.0 compatible with built-in .NET Framework 4.x csc.exe (zero third-party dependencies).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;

namespace AgyScreenshot
{
    internal static class Native
    {
        public const int WM_HOTKEY = 0x0312;
        public const int WM_KEYDOWN = 0x0100;
        public const int WM_SYSKEYDOWN = 0x0104;
        public const int WH_KEYBOARD_LL = 13;
        public const uint LLKHF_ALTDOWN = 0x20;
        public const int VK_SHIFT = 0x10;
        public const int VK_CONTROL = 0x11;
        public const int VK_MENU = 0x12;
        public const int VK_LWIN = 0x5B;
        public const int VK_RWIN = 0x5C;

        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int WS_EX_NOACTIVATE = 0x08000000;
        public const int GWL_EXSTYLE = -20;
        public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        public const int DWMWA_CLOAKED = 14;
        public const int SW_SHOW = 5;
        public const uint SWP_SHOWWINDOW = 0x0040;
        public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
        }

        public const uint MOD_ALT = 0x0001;
        public const uint MOD_CONTROL = 0x0002;
        public const uint MOD_SHIFT = 0x0004;
        public const uint MOD_WIN = 0x0008;
        public const uint MOD_NOREPEAT = 0x4000;

        public const int SM_XVIRTUALSCREEN = 76;
        public const int SM_YVIRTUALSCREEN = 77;
        public const int SM_CXVIRTUALSCREEN = 78;
        public const int SM_CYVIRTUALSCREEN = 79;

        public const int ERROR_HOTKEY_ALREADY_REGISTERED = 1409;
        public const int EM_LINESCROLL = 0x00B6;
        public const int EM_GETLINECOUNT = 0x00BA;
        public const int EM_GETFIRSTVISIBLELINE = 0x00CE;
        public const int WM_VSCROLL = 0x0115;
        public const int WM_MOUSEWHEEL = 0x020A;

        public delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public UIntPtr dwExtraInfo;
        }

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll")]
        public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern short GetAsyncKeyState(int vKey);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("user32.dll", EntryPoint = "SendMessageW")]
        public static extern int SendMessageInt(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("user32.dll")]
        public static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hWnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

        [DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hWnd, int dwAttribute, out int pvAttribute, int cbAttribute);

        public static bool IsWindowCloaked(IntPtr hWnd)
        {
            try
            {
                int cloaked = 0;
                if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, Marshal.SizeOf(typeof(int))) == 0)
                    return cloaked != 0;
            }
            catch { }
            return false;
        }

        public static bool GetPreciseWindowRect(IntPtr hWnd, out Rectangle rect)
        {
            rect = Rectangle.Empty;
            try
            {
                RECT r;
                if (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(RECT))) == 0)
                {
                    int w = r.Right - r.Left;
                    int h = r.Bottom - r.Top;
                    if (w > 0 && h > 0)
                    {
                        rect = new Rectangle(r.Left, r.Top, w, h);
                        return true;
                    }
                }
            }
            catch { }
            RECT wr;
            if (GetWindowRect(hWnd, out wr))
            {
                int w = wr.Right - wr.Left;
                int h = wr.Bottom - wr.Top;
                if (w > 0 && h > 0)
                {
                    rect = new Rectangle(wr.Left, wr.Top, w, h);
                    return true;
                }
            }
            return false;
        }

        public static bool GetClientScreenRect(IntPtr hWnd, out Rectangle rect)
        {
            rect = Rectangle.Empty;
            RECT cr;
            if (!GetClientRect(hWnd, out cr)) return false;
            int w = cr.Right - cr.Left;
            int h = cr.Bottom - cr.Top;
            if (w <= 0 || h <= 0) return false;
            POINT tl = new POINT { X = cr.Left, Y = cr.Top };
            if (!ClientToScreen(hWnd, ref tl)) return false;
            rect = new Rectangle(tl.X, tl.Y, w, h);
            return true;
        }

        public static void ForceForegroundTopMost(IntPtr hWnd, Rectangle bounds)
        {
            try
            {
                SetWindowPos(hWnd, HWND_TOPMOST, bounds.Left, bounds.Top, bounds.Width, bounds.Height, SWP_SHOWWINDOW);
                ShowWindow(hWnd, SW_SHOW);
                IntPtr fg = GetForegroundWindow();
                uint fgPid;
                uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
                uint curTid = GetCurrentThreadId();
                bool attached = false;
                if (fgTid != 0 && fgTid != curTid)
                {
                    attached = AttachThreadInput(fgTid, curTid, true);
                }
                try
                {
                    BringWindowToTop(hWnd);
                    SetForegroundWindow(hWnd);
                }
                finally
                {
                    if (attached) AttachThreadInput(fgTid, curTid, false);
                }
            }
            catch { }
        }

        public static void EnableDpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
                if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
            }
            catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        public static Rectangle GetVirtualScreenRect()
        {
            int x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int w = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            int h = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if (w <= 0 || h <= 0)
            {
                Rectangle fb = SystemInformation.VirtualScreen;
                return fb.Width > 0 && fb.Height > 0 ? fb : new Rectangle(0, 0, 1920, 1080);
            }
            return new Rectangle(x, y, w, h);
        }
    }

    internal sealed class SnapWindowInfo
    {
        public IntPtr Hwnd;
        public Rectangle Bounds;
        public Rectangle ClientBounds;
        public List<Rectangle> Elements = new List<Rectangle>();
    }

    internal sealed class SnapSnapshot
    {
        public readonly object SyncRoot = new object();
        public readonly List<SnapWindowInfo> Windows = new List<SnapWindowInfo>();
        public readonly List<Rectangle> Monitors = new List<Rectangle>();
        public volatile bool Cancelled = false;
    }

    internal static class RegionSnapEngine
    {
        private static Rectangle ToLocalClipped(Rectangle screenRect, Rectangle virtualRect)
        {
            Rectangle inter = Rectangle.Intersect(screenRect, virtualRect);
            if (inter.Width < 12 || inter.Height < 12) return Rectangle.Empty;
            return new Rectangle(inter.Left - virtualRect.Left, inter.Top - virtualRect.Top, inter.Width, inter.Height);
        }

        private static bool IsNearDuplicate(Rectangle a, Rectangle b, int tol)
        {
            return Math.Abs(a.Left - b.Left) <= tol
                && Math.Abs(a.Top - b.Top) <= tol
                && Math.Abs(a.Right - b.Right) <= tol
                && Math.Abs(a.Bottom - b.Bottom) <= tol;
        }

        private static bool IsShellBackgroundClass(string cls)
        {
            if (string.IsNullOrEmpty(cls)) return false;
            return cls == "Progman"
                || cls == "WorkerW"
                || cls == "EdgeUiInputTopWndClass"
                || cls == "Shell_LightDismissOverlay"
                || cls == "MultitaskingViewFrame";
        }

        public static SnapSnapshot CaptureSync(Rectangle virtualRect)
        {
            SnapSnapshot snap = new SnapSnapshot();
            uint selfPid = (uint)Process.GetCurrentProcess().Id;
            StringBuilder clsBuf = new StringBuilder(128);

            try
            {
                Screen[] screens = Screen.AllScreens;
                for (int i = 0; i < screens.Length; i++)
                {
                    Rectangle mr = ToLocalClipped(screens[i].Bounds, virtualRect);
                    if (!mr.IsEmpty) snap.Monitors.Add(mr);
                }
            }
            catch { }
            if (snap.Monitors.Count == 0 && virtualRect.Width > 0 && virtualRect.Height > 0)
            {
                snap.Monitors.Add(new Rectangle(0, 0, virtualRect.Width, virtualRect.Height));
            }

            try
            {
                Native.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
                {
                    if (hWnd == IntPtr.Zero) return true;
                    if (!Native.IsWindowVisible(hWnd) || Native.IsIconic(hWnd)) return true;
                    uint pid = 0;
                    Native.GetWindowThreadProcessId(hWnd, out pid);
                    if (pid == selfPid) return true;
                    if (Native.IsWindowCloaked(hWnd)) return true;

                    int exStyle = Native.GetWindowLong(hWnd, Native.GWL_EXSTYLE);
                    if ((exStyle & Native.WS_EX_TOOLWINDOW) != 0 && (exStyle & Native.WS_EX_NOACTIVATE) != 0) return true;

                    clsBuf.Length = 0;
                    Native.GetClassName(hWnd, clsBuf, clsBuf.Capacity);
                    string cls = clsBuf.ToString();
                    if (IsShellBackgroundClass(cls)) return true;

                    Rectangle screenRect;
                    if (!Native.GetPreciseWindowRect(hWnd, out screenRect)) return true;
                    Rectangle localBounds = ToLocalClipped(screenRect, virtualRect);
                    if (localBounds.Width < 20 || localBounds.Height < 20) return true;

                    Rectangle clientLocal = Rectangle.Empty;
                    Rectangle clientScreen;
                    if (Native.GetClientScreenRect(hWnd, out clientScreen))
                    {
                        Rectangle cl = ToLocalClipped(clientScreen, virtualRect);
                        cl = Rectangle.Intersect(cl, localBounds);
                        if (cl.Width >= 20 && cl.Height >= 20 && !IsNearDuplicate(cl, localBounds, 4))
                            clientLocal = cl;
                    }

                    snap.Windows.Add(new SnapWindowInfo
                    {
                        Hwnd = hWnd,
                        Bounds = localBounds,
                        ClientBounds = clientLocal,
                    });
                    return snap.Windows.Count < 48;
                }, IntPtr.Zero);
            }
            catch { }

            return snap;
        }

        public static void StartAsyncElementScan(SnapSnapshot snap, Rectangle virtualRect, Point initialCursorClient, Action onUpdated)
        {
            if (snap == null || snap.Windows.Count == 0) return;

            // 优先扫描当前光标下最顶层窗口及屏幕最前景的 2 个窗口，兼顾秒开与多窗并排体验
            List<SnapWindowInfo> targets = new List<SnapWindowInfo>();
            for (int i = 0; i < snap.Windows.Count; i++)
            {
                if (snap.Windows[i].Bounds.Contains(initialCursorClient))
                {
                    targets.Add(snap.Windows[i]);
                    break;
                }
            }
            for (int i = 0; i < snap.Windows.Count && targets.Count < 3; i++)
            {
                if (!targets.Contains(snap.Windows[i])) targets.Add(snap.Windows[i]);
            }
            if (targets.Count == 0) return;

            Thread worker = new Thread(delegate()
            {
                for (int t = 0; t < targets.Count; t++)
                {
                    if (snap.Cancelled) return;
                    SnapWindowInfo win = targets[t];
                    List<Rectangle> collected = CollectWindowElements(win, virtualRect, snap, 180, 240);
                    if (snap.Cancelled) return;
                    if (collected.Count > 0)
                    {
                        lock (snap.SyncRoot)
                        {
                            win.Elements = collected;
                        }
                        if (onUpdated != null)
                        {
                            try { onUpdated(); } catch { }
                        }
                    }
                }
            });
            worker.IsBackground = true;
            try { worker.SetApartmentState(ApartmentState.MTA); } catch { }
            worker.Start();
        }

        private sealed class UiaQueueItem
        {
            public AutomationElement Element;
            public int Depth;
        }

        private static List<Rectangle> CollectWindowElements(SnapWindowInfo win, Rectangle virtualRect, SnapSnapshot snap, int budgetMs, int maxNodes)
        {
            List<Rectangle> rects = new List<Rectangle>();
            if (win == null || win.Hwnd == IntPtr.Zero) return rects;
            Stopwatch sw = Stopwatch.StartNew();
            try
            {
                AutomationElement root = AutomationElement.FromHandle(win.Hwnd);
                if (root == null) return rects;

                TreeWalker walker = TreeWalker.ControlViewWalker;
                Queue<UiaQueueItem> queue = new Queue<UiaQueueItem>();
                queue.Enqueue(new UiaQueueItem { Element = root, Depth = 0 });
                int visited = 0;

                while (queue.Count > 0 && visited < maxNodes && sw.ElapsedMilliseconds < budgetMs)
                {
                    if (snap.Cancelled) break;
                    UiaQueueItem cur = queue.Dequeue();
                    visited++;

                    try
                    {
                        if (cur.Depth > 0)
                        {
                            System.Windows.Rect br = cur.Element.Current.BoundingRectangle;
                            if (!br.IsEmpty && !double.IsInfinity(br.Width) && !double.IsInfinity(br.Height)
                                && !double.IsNaN(br.X) && !double.IsNaN(br.Y) && br.Width >= 14 && br.Height >= 14)
                            {
                                Rectangle raw = new Rectangle(
                                    (int)Math.Round(br.X) - virtualRect.Left,
                                    (int)Math.Round(br.Y) - virtualRect.Top,
                                    (int)Math.Round(br.Width),
                                    (int)Math.Round(br.Height));
                                Rectangle clipped = Rectangle.Intersect(raw, win.Bounds);
                                if (clipped.Width >= 14 && clipped.Height >= 14
                                    && !IsNearDuplicate(clipped, win.Bounds, 4)
                                    && (win.ClientBounds.IsEmpty || !IsNearDuplicate(clipped, win.ClientBounds, 4)))
                                {
                                    bool dup = false;
                                    for (int k = rects.Count - 1; k >= Math.Max(0, rects.Count - 24); k--)
                                    {
                                        if (IsNearDuplicate(rects[k], clipped, 3)) { dup = true; break; }
                                    }
                                    if (!dup) rects.Add(clipped);
                                }
                            }
                        }
                    }
                    catch { }

                    if (cur.Depth >= 9) continue;
                    try
                    {
                        AutomationElement child = walker.GetFirstChild(cur.Element);
                        int childGuard = 0;
                        while (child != null && childGuard < 64 && sw.ElapsedMilliseconds < budgetMs && !snap.Cancelled)
                        {
                            queue.Enqueue(new UiaQueueItem { Element = child, Depth = cur.Depth + 1 });
                            childGuard++;
                            child = walker.GetNextSibling(child);
                        }
                    }
                    catch { }
                }
            }
            catch { }
            return rects;
        }

        public static List<Rectangle> HitTestCandidates(SnapSnapshot snap, Point pt)
        {
            List<Rectangle> hits = new List<Rectangle>();
            if (snap == null) return hits;

            SnapWindowInfo topWin = null;
            for (int i = 0; i < snap.Windows.Count; i++)
            {
                if (snap.Windows[i].Bounds.Contains(pt))
                {
                    topWin = snap.Windows[i];
                    break;
                }
            }

            if (topWin != null)
            {
                List<Rectangle> elems = null;
                lock (snap.SyncRoot)
                {
                    elems = topWin.Elements;
                }
                if (elems != null)
                {
                    for (int i = 0; i < elems.Count; i++)
                    {
                        if (elems[i].Contains(pt)) AddUnique(hits, elems[i]);
                    }
                }
                if (!topWin.ClientBounds.IsEmpty && topWin.ClientBounds.Contains(pt))
                    AddUnique(hits, topWin.ClientBounds);
                AddUnique(hits, topWin.Bounds);
            }

            for (int i = 0; i < snap.Monitors.Count; i++)
            {
                if (snap.Monitors[i].Contains(pt))
                {
                    AddUnique(hits, snap.Monitors[i]);
                    break;
                }
            }

            hits.Sort(delegate(Rectangle a, Rectangle b)
            {
                long areaA = (long)a.Width * a.Height;
                long areaB = (long)b.Width * b.Height;
                return areaA.CompareTo(areaB);
            });
            return hits;
        }

        private static void AddUnique(List<Rectangle> list, Rectangle r)
        {
            if (r.Width < 12 || r.Height < 12) return;
            for (int i = 0; i < list.Count; i++)
            {
                if (IsNearDuplicate(list[i], r, 4)) return;
            }
            list.Add(r);
        }
    }

    internal static class JsonMini
    {
        public static string Escape(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            StringBuilder sb = new StringBuilder(s.Length + 16);
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                switch (c)
                {
                    case '\\': sb.Append("\\\\"); break;
                    case '"': sb.Append("\\\""); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20)
                            sb.AppendFormat("\\u{0:x4}", (int)c);
                        else
                            sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }

        public static Dictionary<string, string> ParseFlatObject(string json)
        {
            Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(json)) return map;
            int i = 0;
            int n = json.Length;
            SkipWs(json, ref i);
            if (i >= n || json[i] != '{') return map;
            i++;
            while (i < n)
            {
                SkipWs(json, ref i);
                if (i >= n || json[i] == '}') break;
                if (json[i] == ',') { i++; continue; }
                string key = ReadString(json, ref i);
                if (key == null) break;
                SkipWs(json, ref i);
                if (i >= n || json[i] != ':') break;
                i++;
                SkipWs(json, ref i);
                string val = ReadValueAsString(json, ref i);
                map[key] = val ?? "";
            }
            return map;
        }

        private static void SkipWs(string s, ref int i)
        {
            while (i < s.Length && char.IsWhiteSpace(s[i])) i++;
        }

        private static string ReadString(string s, ref int i)
        {
            if (i >= s.Length || s[i] != '"') return null;
            i++;
            StringBuilder sb = new StringBuilder();
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == '"') return sb.ToString();
                if (c == '\\' && i < s.Length)
                {
                    char e = s[i++];
                    switch (e)
                    {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'u':
                            if (i + 4 <= s.Length)
                            {
                                int code;
                                if (int.TryParse(s.Substring(i, 4), System.Globalization.NumberStyles.HexNumber, null, out code))
                                    sb.Append((char)code);
                                i += 4;
                            }
                            break;
                        default: sb.Append(e); break;
                    }
                }
                else
                {
                    sb.Append(c);
                }
            }
            return sb.ToString();
        }

        private static string ReadValueAsString(string s, ref int i)
        {
            if (i >= s.Length) return "";
            if (s[i] == '"') return ReadString(s, ref i);
            int start = i;
            while (i < s.Length && s[i] != ',' && s[i] != '}' && !char.IsWhiteSpace(s[i])) i++;
            return s.Substring(start, i - start);
        }
    }

    internal sealed class HotkeySpec
    {
        public uint Modifiers;
        public uint Vk;
        public string Normalized;

        public static bool TryParse(string raw, out HotkeySpec spec, out string error)
        {
            spec = null;
            error = "";
            string clean = (raw ?? "").Trim();
            if (string.IsNullOrEmpty(clean))
            {
                error = "快捷键不能为空";
                return false;
            }
            string[] parts = clean.Split(new char[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
            uint mods = 0;
            uint vk = 0;
            string keyLabel = "";
            List<string> modLabels = new List<string>();
            for (int i = 0; i < parts.Length; i++)
            {
                string tok = parts[i].Trim();
                if (string.IsNullOrEmpty(tok)) continue;
                string low = tok.ToLowerInvariant();
                if (low == "alt")
                {
                    if ((mods & Native.MOD_ALT) == 0) { mods |= Native.MOD_ALT; modLabels.Add("Alt"); }
                }
                else if (low == "ctrl" || low == "control")
                {
                    if ((mods & Native.MOD_CONTROL) == 0) { mods |= Native.MOD_CONTROL; modLabels.Add("Ctrl"); }
                }
                else if (low == "shift")
                {
                    if ((mods & Native.MOD_SHIFT) == 0) { mods |= Native.MOD_SHIFT; modLabels.Add("Shift"); }
                }
                else if (low == "win" || low == "meta" || low == "super")
                {
                    if ((mods & Native.MOD_WIN) == 0) { mods |= Native.MOD_WIN; modLabels.Add("Win"); }
                }
                else
                {
                    if (vk != 0)
                    {
                        error = "快捷键只能包含一个主键";
                        return false;
                    }
                    if (!TryParseKey(tok, out vk, out keyLabel))
                    {
                        error = "不支持的按键：" + tok;
                        return false;
                    }
                }
            }
            if (vk == 0)
            {
                error = "请包含至少一个主键（例如 Alt+A）";
                return false;
            }
            bool isFnOrPrt = (vk >= 0x70 && vk <= 0x7B) || vk == 0x2C;
            if (mods == 0 && !isFnOrPrt)
            {
                error = "普通按键必须搭配 Alt / Ctrl / Shift 修饰键";
                return false;
            }
            string norm = modLabels.Count > 0 ? (string.Join("+", modLabels.ToArray()) + "+" + keyLabel) : keyLabel;
            spec = new HotkeySpec { Modifiers = mods, Vk = vk, Normalized = norm };
            return true;
        }

        private static bool TryParseKey(string tok, out uint vk, out string label)
        {
            vk = 0;
            label = "";
            string up = tok.Trim().ToUpperInvariant();
            if (up.Length == 1)
            {
                char c = up[0];
                if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))
                {
                    vk = (uint)c;
                    label = up;
                    return true;
                }
            }
            if (up.StartsWith("F") && up.Length >= 2 && up.Length <= 3)
            {
                int fn;
                if (int.TryParse(up.Substring(1), out fn) && fn >= 1 && fn <= 12)
                {
                    vk = (uint)(0x70 + (fn - 1));
                    label = "F" + fn;
                    return true;
                }
            }
            if (up == "PRINTSCREEN" || up == "PRTSC" || up == "SNAPSHOT")
            {
                vk = 0x2C;
                label = "PrintScreen";
                return true;
            }
            return false;
        }
    }

    internal enum AnnotKind { None, Rect, Arrow, Pen, Mosaic, Text }

    internal sealed class AnnotShape
    {
        public AnnotKind Kind;
        public Point Start;
        public Point End;
        public List<Point> Points;
        public Color Color = Color.FromArgb(239, 68, 68);
        public float StrokeWidth = 3.5f;
        public int MosaicBlockSize = 10;
        public string Text = "";
        public float FontSize = 20f;
    }

    internal static class AnnotRenderer
    {
        public static Bitmap BuildMosaicBitmap(Bitmap src, int blockSize)
        {
            if (src == null) return null;
            int bs = Math.Max(4, Math.Min(48, blockSize));
            int sw = Math.Max(1, (src.Width + bs - 1) / bs);
            int sh = Math.Max(1, (src.Height + bs - 1) / bs);
            Bitmap mosaic = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb);
            using (Bitmap small = new Bitmap(sw, sh, PixelFormat.Format32bppArgb))
            {
                using (Graphics gs = Graphics.FromImage(small))
                {
                    gs.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    gs.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    gs.DrawImage(src, new Rectangle(0, 0, sw, sh), new Rectangle(0, 0, src.Width, src.Height), GraphicsUnit.Pixel);
                }
                using (Graphics gm = Graphics.FromImage(mosaic))
                {
                    gm.InterpolationMode = InterpolationMode.NearestNeighbor;
                    gm.PixelOffsetMode = PixelOffsetMode.Half;
                    gm.DrawImage(small, new Rectangle(0, 0, src.Width, src.Height), new Rectangle(0, 0, sw, sh), GraphicsUnit.Pixel);
                }
            }
            return mosaic;
        }

        public static void DrawShape(Graphics g, AnnotShape s, int offsetX, int offsetY)
        {
            DrawShape(g, s, offsetX, offsetY, null);
        }

        public static void DrawShape(Graphics g, AnnotShape s, int offsetX, int offsetY, Func<int, Bitmap> getMosaicBmp)
        {
            if (s == null) return;
            Color color = s.Color.A > 0 ? s.Color : Color.FromArgb(239, 68, 68);
            float width = s.StrokeWidth > 0.5f ? s.StrokeWidth : 3.5f;

            if (s.Kind == AnnotKind.Mosaic)
            {
                if (s.Points == null || s.Points.Count == 0 || getMosaicBmp == null) return;
                Bitmap mosaicBmp = getMosaicBmp(s.MosaicBlockSize > 0 ? s.MosaicBlockSize : 10);
                if (mosaicBmp == null) return;
                using (TextureBrush tb = new TextureBrush(mosaicBmp, WrapMode.Clamp))
                {
                    if (offsetX != 0 || offsetY != 0) tb.TranslateTransform(-offsetX, -offsetY);
                    if (s.Points.Count == 1)
                    {
                        Point p0 = new Point(s.Points[0].X - offsetX, s.Points[0].Y - offsetY);
                        g.FillEllipse(tb, p0.X - width / 2f, p0.Y - width / 2f, width, width);
                        return;
                    }
                    Point[] mpts = new Point[s.Points.Count];
                    for (int i = 0; i < s.Points.Count; i++)
                        mpts[i] = new Point(s.Points[i].X - offsetX, s.Points[i].Y - offsetY);
                    using (Pen mpen = new Pen(tb, width))
                    {
                        mpen.LineJoin = LineJoin.Round;
                        mpen.StartCap = LineCap.Round;
                        mpen.EndCap = LineCap.Round;
                        g.DrawLines(mpen, mpts);
                    }
                }
                return;
            }

            if (s.Kind == AnnotKind.Text)
            {
                if (string.IsNullOrEmpty(s.Text)) return;
                float fontPx = s.FontSize > 6f ? s.FontSize : 20f;
                float tx = s.Start.X - offsetX;
                float ty = s.Start.Y - offsetY;
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                using (Font f = new Font("Microsoft YaHei UI", fontPx, FontStyle.Bold, GraphicsUnit.Pixel))
                using (StringFormat sf = StringFormat.GenericTypographic)
                {
                    bool darkText = (color.R * 299 + color.G * 587 + color.B * 114) / 1000 < 90;
                    Color shadowCol = darkText ? Color.FromArgb(140, 255, 255, 255) : Color.FromArgb(150, 0, 0, 0);
                    using (SolidBrush shadow = new SolidBrush(shadowCol))
                    using (SolidBrush fg = new SolidBrush(color))
                    {
                        g.DrawString(s.Text, f, shadow, tx + 1f, ty + 1f, sf);
                        g.DrawString(s.Text, f, fg, tx, ty, sf);
                    }
                }
                return;
            }

            if (s.Kind == AnnotKind.Pen)
            {
                if (s.Points == null || s.Points.Count == 0) return;
                if (s.Points.Count == 1)
                {
                    Point p0 = new Point(s.Points[0].X - offsetX, s.Points[0].Y - offsetY);
                    using (SolidBrush br = new SolidBrush(color))
                        g.FillEllipse(br, p0.X - width / 2f, p0.Y - width / 2f, width, width);
                    return;
                }
                Point[] pts = new Point[s.Points.Count];
                for (int i = 0; i < s.Points.Count; i++)
                    pts[i] = new Point(s.Points[i].X - offsetX, s.Points[i].Y - offsetY);
                using (Pen pen = new Pen(color, width))
                {
                    pen.LineJoin = LineJoin.Round;
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    g.DrawLines(pen, pts);
                }
                return;
            }

            Point a = new Point(s.Start.X - offsetX, s.Start.Y - offsetY);
            Point b = new Point(s.End.X - offsetX, s.End.Y - offsetY);
            using (Pen pen = new Pen(color, width))
            {
                pen.LineJoin = LineJoin.Round;
                pen.StartCap = LineCap.Round;
                pen.EndCap = LineCap.Round;
                if (s.Kind == AnnotKind.Rect)
                {
                    Rectangle r = MakeRect(a, b);
                    if (r.Width > 1 && r.Height > 1)
                        g.DrawRectangle(pen, r);
                }
                else if (s.Kind == AnnotKind.Arrow)
                {
                    double dx = b.X - a.X;
                    double dy = b.Y - a.Y;
                    double len = Math.Sqrt(dx * dx + dy * dy);
                    if (len < 3) return;
                    g.DrawLine(pen, a, b);
                    double ang = Math.Atan2(dy, dx);
                    double headLen = Math.Min(28.0, Math.Max(10.0 + width * 1.5, len * 0.26));
                    double spread = 0.45;
                    PointF p1 = new PointF(
                        (float)(b.X - headLen * Math.Cos(ang - spread)),
                        (float)(b.Y - headLen * Math.Sin(ang - spread)));
                    PointF p2 = new PointF(
                        (float)(b.X - headLen * Math.Cos(ang + spread)),
                        (float)(b.Y - headLen * Math.Sin(ang + spread)));
                    g.DrawLine(pen, b, p1);
                    g.DrawLine(pen, b, p2);
                }
            }
        }

        public static Rectangle MakeRect(Point a, Point b)
        {
            int x1 = Math.Min(a.X, b.X);
            int y1 = Math.Min(a.Y, b.Y);
            int x2 = Math.Max(a.X, b.X);
            int y2 = Math.Max(a.Y, b.Y);
            return new Rectangle(x1, y1, x2 - x1, y2 - y1);
        }
    }

    internal enum ToolIconKind { Rect, Arrow, Pen, Mosaic, Text, Undo, Ocr, Translate, Save, CollectStar, CancelX, CopyCheck }

    // 对齐 Kim OS 极简双主题规范（浅色纯雪白通底配轻投影；深色纯真黑配中性炭黑与极细白边，零蓝灰偏色）
    internal static class KimTheme
    {
        public static bool IsDark { get; private set; }

        public static void SetDark(bool dark)
        {
            IsDark = dark;
        }

        public static Color Surface { get { return IsDark ? Color.FromArgb(17, 17, 17) : Color.White; } }
        public static Color SurfaceSubtle { get { return IsDark ? Color.FromArgb(10, 10, 10) : Color.FromArgb(250, 250, 250); } }
        public static Color SurfaceTintBlue { get { return IsDark ? Color.FromArgb(14, 22, 32) : Color.FromArgb(247, 251, 255); } }
        public static Color Hairline { get { return IsDark ? Color.FromArgb(28, 255, 255, 255) : Color.FromArgb(22, 15, 23, 42); } }
        public static Color Divider { get { return IsDark ? Color.FromArgb(38, 38, 38) : Color.FromArgb(228, 228, 231); } }
        public static Color InputBorder { get { return IsDark ? Color.FromArgb(42, 42, 42) : Color.FromArgb(229, 231, 235); } }
        public static Color InputBorderHover { get { return IsDark ? Color.FromArgb(68, 68, 68) : Color.FromArgb(203, 213, 225); } }
        public static Color Ink { get { return IsDark ? Color.FromArgb(245, 245, 245) : Color.FromArgb(15, 23, 42); } }
        public static Color Ink2 { get { return IsDark ? Color.FromArgb(176, 176, 176) : Color.FromArgb(51, 65, 85); } }
        public static Color Muted { get { return IsDark ? Color.FromArgb(120, 120, 120) : Color.FromArgb(100, 116, 139); } }
        public static Color DisabledBg { get { return IsDark ? Color.FromArgb(22, 22, 22) : Color.FromArgb(248, 250, 252); } }
        public static Color DisabledFg { get { return IsDark ? Color.FromArgb(88, 88, 88) : Color.FromArgb(148, 163, 184); } }
        public static Color PressedOverlay { get { return IsDark ? Color.FromArgb(24, 255, 255, 255) : Color.FromArgb(14, 15, 23, 42); } }
        public static Color BrandBlue { get { return IsDark ? Color.FromArgb(50, 152, 255) : Color.FromArgb(23, 131, 255); } }
        public static Color BtnBlueBg { get { return IsDark ? Color.FromArgb(18, 39, 61) : Color.FromArgb(234, 243, 255); } }
        public static Color BtnBlueBgHover { get { return IsDark ? Color.FromArgb(24, 52, 82) : Color.FromArgb(219, 234, 254); } }
        public static Color BtnBlueFg { get { return IsDark ? Color.FromArgb(104, 184, 255) : Color.FromArgb(18, 116, 235); } }
        public static Color BtnBlueBorder { get { return IsDark ? Color.FromArgb(35, 74, 117) : Color.FromArgb(199, 224, 255); } }
        public static Color BtnGreenBg { get { return IsDark ? Color.FromArgb(14, 42, 31) : Color.FromArgb(231, 247, 238); } }
        public static Color BtnGreenBgHover { get { return IsDark ? Color.FromArgb(20, 58, 43) : Color.FromArgb(209, 241, 223); } }
        public static Color BtnGreenFg { get { return IsDark ? Color.FromArgb(52, 211, 153) : Color.FromArgb(16, 138, 76); } }
        public static Color BtnGreenBorder { get { return IsDark ? Color.FromArgb(30, 84, 62) : Color.FromArgb(177, 230, 200); } }
        public static Color BrandYellow { get { return Color.FromArgb(250, 204, 21); } }
        public static Color OkGreen { get { return IsDark ? Color.FromArgb(52, 211, 153) : Color.FromArgb(16, 138, 76); } }
        public static Color WarnAmber { get { return IsDark ? Color.FromArgb(251, 191, 36) : Color.FromArgb(180, 83, 9); } }
        public static Color DangerRed { get { return IsDark ? Color.FromArgb(248, 113, 113) : Color.FromArgb(220, 38, 38); } }
        public static Color DangerRedHover { get { return IsDark ? Color.FromArgb(252, 165, 165) : Color.FromArgb(185, 28, 28); } }
        public static Color ScrollThumb { get { return IsDark ? Color.FromArgb(56, 255, 255, 255) : Color.FromArgb(72, 100, 116, 139); } }
        public static Color ScrollThumbHover { get { return IsDark ? Color.FromArgb(105, 255, 255, 255) : Color.FromArgb(135, 100, 116, 139); } }
        public static Color SwatchEdge { get { return IsDark ? Color.FromArgb(72, 72, 72) : Color.FromArgb(203, 213, 225); } }
        public static Color TextEditDarkBg { get { return Color.FromArgb(20, 20, 20); } }
        public static Color DimBadgeBg { get { return IsDark ? Color.FromArgb(238, 10, 10, 10) : Color.FromArgb(228, 17, 17, 17); } }
        public static Color DimBadgeBorder { get { return IsDark ? Color.FromArgb(36, 255, 255, 255) : Color.FromArgb(28, 255, 255, 255); } }
    }

    internal static class UiDraw
    {
        public static GraphicsPath CreateRoundedRectPath(RectangleF bounds, float radius)
        {
            GraphicsPath path = new GraphicsPath();
            float r = Math.Max(0f, Math.Min(radius, Math.Min(bounds.Width, bounds.Height) / 2f));
            if (r <= 0.5f)
            {
                path.AddRectangle(bounds);
                return path;
            }
            float d = r * 2f;
            path.AddArc(bounds.X, bounds.Y, d, d, 180f, 90f);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270f, 90f);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0f, 90f);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90f, 90f);
            path.CloseFigure();
            return path;
        }

        public static void FillAndDrawRoundedRect(Graphics g, RectangleF bounds, float radius, Color fill, Color border, float borderWidth)
        {
            using (GraphicsPath path = CreateRoundedRectPath(bounds, radius))
            {
                if (fill.A > 0)
                {
                    using (SolidBrush br = new SolidBrush(fill))
                        g.FillPath(br, path);
                }
                if (border.A > 0 && borderWidth > 0f)
                {
                    using (Pen pen = new Pen(border, borderWidth))
                    {
                        pen.Alignment = PenAlignment.Inset;
                        g.DrawPath(pen, path);
                    }
                }
            }
        }

        public static void DrawSoftCardShadow(Graphics g, RectangleF cardRect, float radius, float scale)
        {
            // 三层克制柔影，浅色贴合 --shadow-popover，深色加深纯黑投影配极细白边
            float[] spreads = new float[] { 4.2f * scale, 2.4f * scale, 1.0f * scale };
            float[] offsetY = new float[] { 4.2f * scale, 2.2f * scale, 0.9f * scale };
            int[] alphas = KimTheme.IsDark ? new int[] { 24, 36, 48 } : new int[] { 10, 14, 16 };
            for (int i = 0; i < spreads.Length; i++)
            {
                RectangleF sr = new RectangleF(
                    cardRect.X - spreads[i] * 0.55f,
                    cardRect.Y + offsetY[i] - spreads[i] * 0.25f,
                    cardRect.Width + spreads[i] * 1.1f,
                    cardRect.Height + spreads[i] * 0.85f);
                FillAndDrawRoundedRect(g, sr, radius + spreads[i] * 0.4f, Color.FromArgb(alphas[i], 0, 0, 0), Color.Transparent, 0f);
            }
        }

        // 与工作台收藏夹（ideasFab / CARTOON_STAR_PATH）完全一致的 10 段圆角卡通五角星（viewBox 0..24）
        private static readonly float[] IdeasStarQuads = new float[]
        {
            // p0x, p0y, qx, qy, p2x, p2y
            10.22f,  4.54f, 12.00f,  1.80f, 13.78f,  4.54f,
            14.07f,  4.99f, 15.70f,  7.50f, 18.59f,  8.28f,
            19.12f,  8.42f, 22.27f,  9.26f, 20.22f, 11.80f,
            19.87f, 12.22f, 17.99f, 14.55f, 18.15f, 17.53f,
            18.18f, 18.08f, 18.35f, 21.34f, 15.30f, 20.17f,
            14.79f, 19.97f, 12.00f, 18.90f,  9.21f, 19.97f,
             8.70f, 20.17f,  5.65f, 21.34f,  5.82f, 18.08f,
             5.85f, 17.53f,  6.01f, 14.55f,  4.13f, 12.22f,
             3.78f, 11.80f,  1.73f,  9.26f,  4.88f,  8.42f,
             5.41f,  8.28f,  8.30f,  7.50f,  9.93f,  4.99f,
        };

        public static void DrawIdeasStar(Graphics g, RectangleF box)
        {
            // 严格复刻工作台收藏夹（ideasFab）圆角卡通五角星形状与纯实心主色 #FACC15（无暗色描边）
            float sx = box.Width / 24f;
            float sy = box.Height / 24f;
            float ox = box.X;
            float oy = box.Y;
            using (GraphicsPath path = new GraphicsPath())
            {
                for (int i = 0; i < IdeasStarQuads.Length; i += 6)
                {
                    float x0 = ox + IdeasStarQuads[i] * sx;
                    float y0 = oy + IdeasStarQuads[i + 1] * sy;
                    float qx = ox + IdeasStarQuads[i + 2] * sx;
                    float qy = oy + IdeasStarQuads[i + 3] * sy;
                    float x2 = ox + IdeasStarQuads[i + 4] * sx;
                    float y2 = oy + IdeasStarQuads[i + 5] * sy;
                    if (i > 0)
                    {
                        float px = ox + IdeasStarQuads[i - 2] * sx;
                        float py = oy + IdeasStarQuads[i - 1] * sy;
                        path.AddLine(px, py, x0, y0);
                    }
                    float c1x = x0 + (2f / 3f) * (qx - x0);
                    float c1y = y0 + (2f / 3f) * (qy - y0);
                    float c2x = x2 + (2f / 3f) * (qx - x2);
                    float c2y = y2 + (2f / 3f) * (qy - y2);
                    path.AddBezier(x0, y0, c1x, c1y, c2x, c2y, x2, y2);
                }
                path.CloseFigure();
                using (SolidBrush fill = new SolidBrush(KimTheme.BrandYellow))
                {
                    g.FillPath(fill, path);
                }
            }
        }

        public static void DrawToolIcon(Graphics g, ToolIconKind kind, RectangleF box, bool active, float scale)
        {
            DrawToolIcon(g, kind, box, active, false, scale);
        }

        public static void DrawToolIcon(Graphics g, ToolIconKind kind, RectangleF box, bool active, bool hovered, float scale)
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            float cx = box.X + box.Width / 2f;
            float cy = box.Y + box.Height / 2f;
            float s = scale;
            float stroke = Math.Max(1.55f, 1.65f * s);
            Color ink = (active || hovered) ? KimTheme.BrandBlue : KimTheme.Ink2;

            if (kind == ToolIconKind.Rect)
            {
                RectangleF r = new RectangleF(cx - 6.8f * s, cy - 5.4f * s, 13.6f * s, 10.8f * s);
                using (GraphicsPath p = CreateRoundedRectPath(r, 2.6f * s))
                using (Pen pen = new Pen(ink, stroke))
                    g.DrawPath(pen, p);
                return;
            }

            if (kind == ToolIconKind.Arrow)
            {
                PointF a = new PointF(cx - 5.6f * s, cy + 5.6f * s);
                PointF b = new PointF(cx + 5.6f * s, cy - 5.6f * s);
                using (Pen pen = new Pen(ink, stroke))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    g.DrawLine(pen, a, b);
                    g.DrawLines(pen, new PointF[]
                    {
                        new PointF(b.X - 6.0f * s, b.Y),
                        b,
                        new PointF(b.X, b.Y + 6.0f * s)
                    });
                }
                return;
            }

            if (kind == ToolIconKind.Pen)
            {
                // 对齐 Kim OS Lucide pencil 线性画笔
                using (Pen pen = new Pen(ink, stroke))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    PointF[] body = new PointF[]
                    {
                        new PointF(cx - 6.2f * s, cy + 6.2f * s),
                        new PointF(cx - 5.2f * s, cy + 2.2f * s),
                        new PointF(cx + 3.0f * s, cy - 6.0f * s),
                        new PointF(cx + 6.0f * s, cy - 3.0f * s),
                        new PointF(cx - 2.2f * s, cy + 5.2f * s),
                        new PointF(cx - 6.2f * s, cy + 6.2f * s)
                    };
                    g.DrawLines(pen, body);
                    g.DrawLine(pen, new PointF(cx + 1.0f * s, cy - 4.0f * s), new PointF(cx + 4.0f * s, cy - 1.0f * s));
                }
                return;
            }

            if (kind == ToolIconKind.Mosaic)
            {
                // 3x3 棋盘像素块图标（马赛克）
                float cell = 4.0f * s;
                float gap = 0.8f * s;
                float total = cell * 3f + gap * 2f;
                float x0 = cx - total / 2f;
                float y0 = cy - total / 2f;
                using (SolidBrush brFull = new SolidBrush(ink))
                using (SolidBrush brSoft = new SolidBrush(Color.FromArgb(active ? 82 : (hovered ? 70 : 52), ink)))
                {
                    for (int row = 0; row < 3; row++)
                    {
                        for (int col = 0; col < 3; col++)
                        {
                            RectangleF cr = new RectangleF(x0 + col * (cell + gap), y0 + row * (cell + gap), cell, cell);
                            bool filled = ((row + col) % 2) == 0;
                            using (GraphicsPath cp = CreateRoundedRectPath(cr, 0.9f * s))
                                g.FillPath(filled ? brFull : brSoft, cp);
                        }
                    }
                }
                return;
            }

            if (kind == ToolIconKind.Text)
            {
                // 几何矢量 T（Lucide type 风格，高分屏绝对锐利）
                using (Pen pen = new Pen(ink, stroke))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    g.DrawLine(pen, cx - 5.6f * s, cy - 5.6f * s, cx + 5.6f * s, cy - 5.6f * s);
                    g.DrawLine(pen, cx - 5.6f * s, cy - 5.6f * s, cx - 5.6f * s, cy - 3.6f * s);
                    g.DrawLine(pen, cx + 5.6f * s, cy - 5.6f * s, cx + 5.6f * s, cy - 3.6f * s);
                    g.DrawLine(pen, cx, cy - 5.6f * s, cx, cy + 5.8f * s);
                    g.DrawLine(pen, cx - 2.6f * s, cy + 5.8f * s, cx + 2.6f * s, cy + 5.8f * s);
                }
                return;
            }

            if (kind == ToolIconKind.Undo)
            {
                // Lucide undo-2 风格回退箭头
                using (Pen pen = new Pen(ink, stroke))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    PointF head = new PointF(cx - 5.8f * s, cy - 1.6f * s);
                    g.DrawLines(pen, new PointF[]
                    {
                        new PointF(head.X + 3.4f * s, head.Y - 3.2f * s),
                        head,
                        new PointF(head.X + 3.4f * s, head.Y + 3.2f * s)
                    });
                    g.DrawLine(pen, head, new PointF(cx + 1.8f * s, cy - 1.6f * s));
                    g.DrawArc(pen, cx - 2.0f * s, cy - 1.6f * s, 8.2f * s, 7.6f * s, -90f, 180f);
                    g.DrawLine(pen, new PointF(cx + 1.8f * s, cy + 6.0f * s), new PointF(cx - 2.0f * s, cy + 6.0f * s));
                }
                return;
            }

            if (kind == ToolIconKind.Ocr)
            {
                // Lucide scan-text 风格：四角取景框 + 居中三条文字扫描线
                float r = 6.6f * s;
                float arm = 3.1f * s;
                using (Pen pen = new Pen(ink, stroke))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    g.DrawLines(pen, new PointF[] { new PointF(cx - r, cy - r + arm), new PointF(cx - r, cy - r), new PointF(cx - r + arm, cy - r) });
                    g.DrawLines(pen, new PointF[] { new PointF(cx + r - arm, cy - r), new PointF(cx + r, cy - r), new PointF(cx + r, cy - r + arm) });
                    g.DrawLines(pen, new PointF[] { new PointF(cx - r, cy + r - arm), new PointF(cx - r, cy + r), new PointF(cx - r + arm, cy + r) });
                    g.DrawLines(pen, new PointF[] { new PointF(cx + r - arm, cy + r), new PointF(cx + r, cy + r), new PointF(cx + r, cy + r - arm) });
                    g.DrawLine(pen, cx - 3.2f * s, cy - 2.3f * s, cx + 3.2f * s, cy - 2.3f * s);
                    g.DrawLine(pen, cx - 3.2f * s, cy + 0.1f * s, cx + 3.2f * s, cy + 0.1f * s);
                    g.DrawLine(pen, cx - 3.2f * s, cy + 2.5f * s, cx + 1.0f * s, cy + 2.5f * s);
                }
                return;
            }

            if (kind == ToolIconKind.Translate)
            {
                // 1:1 复刻 Kim OS icons-catalog.js 的纯矢量「文 / A」翻译图标，避免高分屏字体双倍缩放
                float u = 0.84f * s;
                float ox = cx - 12.5f * u;
                float oy = cy - 12.0f * u;
                using (Pen pen = new Pen(ink, Math.Max(1.45f, 1.56f * s)))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    // 左侧「文」字矢量路径：M5 8h9, M9.5 5v3, M12 8c-.6 3.2-2.6 6-5.5 7.8, M7.5 11.5c1.1 1.6 2.6 3.1 4.5 4.2
                    g.DrawLine(pen, ox + 5.0f * u, oy + 8.0f * u, ox + 14.0f * u, oy + 8.0f * u);
                    g.DrawLine(pen, ox + 9.5f * u, oy + 5.0f * u, ox + 9.5f * u, oy + 8.0f * u);
                    g.DrawBezier(pen,
                        ox + 12.0f * u, oy + 8.0f * u,
                        ox + 11.4f * u, oy + 11.2f * u,
                        ox + 9.4f * u, oy + 14.0f * u,
                        ox + 6.5f * u, oy + 15.8f * u);
                    g.DrawBezier(pen,
                        ox + 7.5f * u, oy + 11.5f * u,
                        ox + 8.6f * u, oy + 13.1f * u,
                        ox + 10.1f * u, oy + 14.6f * u,
                        ox + 12.0f * u, oy + 15.7f * u);
                    // 右下「A」矢量路径：M13 19l3.5-8 3.5 8, M14.2 16.5h4.6
                    g.DrawLines(pen, new PointF[]
                    {
                        new PointF(ox + 13.0f * u, oy + 19.0f * u),
                        new PointF(ox + 16.5f * u, oy + 11.0f * u),
                        new PointF(ox + 20.0f * u, oy + 19.0f * u)
                    });
                    g.DrawLine(pen, ox + 14.2f * u, oy + 16.5f * u, ox + 18.8f * u, oy + 16.5f * u);
                }
                return;
            }

            if (kind == ToolIconKind.Save)
            {
                // 对齐 Kim OS download 图标：向下箭头 + 圆角底托
                using (Pen pen = new Pen(ink, stroke))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    g.DrawLine(pen, cx, cy - 6.0f * s, cx, cy + 2.0f * s);
                    g.DrawLines(pen, new PointF[]
                    {
                        new PointF(cx - 3.4f * s, cy - 1.1f * s),
                        new PointF(cx, cy + 2.3f * s),
                        new PointF(cx + 3.4f * s, cy - 1.1f * s)
                    });
                    g.DrawLines(pen, new PointF[]
                    {
                        new PointF(cx - 6.2f * s, cy + 2.5f * s),
                        new PointF(cx - 6.2f * s, cy + 5.4f * s),
                        new PointF(cx + 6.2f * s, cy + 5.4f * s),
                        new PointF(cx + 6.2f * s, cy + 2.5f * s)
                    });
                }
                return;
            }

            if (kind == ToolIconKind.CollectStar)
            {
                float sz = (hovered ? 19.6f : 18.2f) * s;
                DrawIdeasStar(g, new RectangleF(cx - sz / 2f, cy - sz / 2f, sz, sz));
                return;
            }

            if (kind == ToolIconKind.CancelX)
            {
                // 常驻克制语义红叉，悬停进一步加重（无灰底块）
                float d = 4.9f * s;
                Color c = hovered ? KimTheme.DangerRedHover : KimTheme.DangerRed;
                using (Pen pen = new Pen(c, Math.Max(1.75f, 1.85f * s)))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    g.DrawLine(pen, cx - d, cy - d, cx + d, cy + d);
                    g.DrawLine(pen, cx + d, cy - d, cx - d, cy + d);
                }
                return;
            }

            if (kind == ToolIconKind.CopyCheck)
            {
                // Kim OS 柔和浅绿胶囊 + 语义绿对勾（保留绿色复制直觉，告别高饱和实心色块）
                float w = Math.Max(box.Width - 2f, 24f * s);
                float h = Math.Max(box.Height - 2f, 24f * s);
                RectangleF pill = new RectangleF(cx - w / 2f, cy - h / 2f, w, h);
                Color fill = hovered ? KimTheme.BtnGreenBgHover : KimTheme.BtnGreenBg;
                FillAndDrawRoundedRect(g, pill, h / 2f, fill, KimTheme.BtnGreenBorder, 1f);
                using (Pen pen = new Pen(KimTheme.BtnGreenFg, Math.Max(1.9f, 2.0f * s)))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    PointF[] chk = new PointF[]
                    {
                        new PointF(cx - 4.4f * s, cy + 0.2f * s),
                        new PointF(cx - 1.2f * s, cy + 3.4f * s),
                        new PointF(cx + 4.8f * s, cy - 3.2f * s)
                    };
                    g.DrawLines(pen, chk);
                }
            }
        }
    }

    internal sealed class RoundedCardPanel : Panel
    {
        private Color _fillColor = KimTheme.Surface;
        private float _cornerRadius = 14f;
        public Color BorderColor = KimTheme.Hairline;
        public int ShadowPadX = 0;
        public int ShadowPadTop = 0;
        public int ShadowPadBottom = 0;
        public float ShadowScale = 1f;

        public float CornerRadius
        {
            get { return _cornerRadius; }
            set { if (_cornerRadius != value) { _cornerRadius = value; Invalidate(); } }
        }

        public Color FillColor
        {
            get { return _fillColor; }
            set { if (_fillColor != value) { _fillColor = value; BackColor = value; Invalidate(true); } }
        }

        public RoundedCardPanel()
        {
            DoubleBuffered = true;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            BackColor = KimTheme.Surface;
        }

        public void EnableSoftShadow(float scale)
        {
            ShadowScale = scale;
            ShadowPadX = (int)Math.Round(7f * scale);
            ShadowPadTop = (int)Math.Round(3f * scale);
            ShadowPadBottom = (int)Math.Round(9f * scale);
        }

        protected override void OnPaintBackground(PaintEventArgs e)
        {
            // Drawn atomically inside OnPaint on the double buffer (no Region clipping, no default solid fill).
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            CaptureOverlayForm form = Parent as CaptureOverlayForm;
            if (form != null)
            {
                Point childScreen = PointToScreen(Point.Empty);
                Point formScreen = form.PointToScreen(Point.Empty);
                int dx = formScreen.X - childScreen.X;
                int dy = formScreen.Y - childScreen.Y;
                g.TranslateTransform(dx, dy);
                form.DrawDesktopLayer(g);
                g.ResetTransform();
            }
            else if (Parent is RoundedCardPanel)
            {
                g.Clear(((RoundedCardPanel)Parent).FillColor);
            }
            else
            {
                g.Clear(BackColor);
            }

            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            RectangleF cardRect = new RectangleF(
                ShadowPadX + 0.5f,
                ShadowPadTop + 0.5f,
                Math.Max(4f, Width - ShadowPadX * 2 - 1f),
                Math.Max(4f, Height - ShadowPadTop - ShadowPadBottom - 1f));
            if (ShadowPadX > 0 || ShadowPadBottom > 0)
            {
                UiDraw.DrawSoftCardShadow(g, cardRect, CornerRadius, ShadowScale);
            }
            UiDraw.FillAndDrawRoundedRect(g, cardRect, CornerRadius, FillColor, BorderColor, 1f);
        }
    }

    internal sealed class IconToolButton : Control
    {
        public ToolIconKind IconKind;
        public float ScaleFactor = 1f;
        public bool IsPrimaryCapsule = false;

        private bool _hovered = false;
        private bool _pressed = false;
        private bool _active = false;

        public bool IsActive
        {
            get { return _active; }
            set { if (_active != value) { _active = value; Invalidate(); } }
        }

        public IconToolButton(ToolIconKind kind, float scale)
        {
            IconKind = kind;
            ScaleFactor = scale;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
            BackColor = KimTheme.Surface;
            Cursor = Cursors.Hand;
            TabStop = false;
        }

        protected override void OnMouseEnter(EventArgs e) { _hovered = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { _hovered = false; _pressed = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnMouseDown(MouseEventArgs e) { if (e.Button == MouseButtons.Left) { _pressed = true; Invalidate(); } base.OnMouseDown(e); }
        protected override void OnMouseUp(MouseEventArgs e) { if (_pressed) { _pressed = false; Invalidate(); } base.OnMouseUp(e); }

        protected override void OnPaintBackground(PaintEventArgs e)
        {
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            Color cardBg = (Parent is RoundedCardPanel) ? ((RoundedCardPanel)Parent).FillColor : KimTheme.Surface;
            g.Clear(cardBg);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            RectangleF bg = new RectangleF(1f, 1f, Width - 2f, Height - 2f);
            float rad = bg.Height / 2f;

            // 遵循 Kim OS「次按钮无底座加黑悬停、激活态柔和色调蓝」规范
            if (!IsPrimaryCapsule)
            {
                if (_active)
                {
                    UiDraw.FillAndDrawRoundedRect(g, bg, rad, KimTheme.BtnBlueBg, KimTheme.BtnBlueBorder, 1f);
                }
                else if (_pressed)
                {
                    UiDraw.FillAndDrawRoundedRect(g, bg, rad, KimTheme.PressedOverlay, Color.Transparent, 0f);
                }
            }
            UiDraw.DrawToolIcon(g, IconKind, bg, _active, _hovered || _pressed, ScaleFactor);
        }
    }

    internal sealed class PillButton : Control
    {
        public Color NormalBg = KimTheme.Surface;
        public Color HoverBg = KimTheme.Surface;
        public Color BorderColor = Color.Transparent;
        public Color HoverBorderColor = Color.Transparent;
        public Color TextColor = KimTheme.Ink2;
        public Color HoverTextColor = KimTheme.Ink;
        public float CornerRadius = 999f;
        public float ScaleFactor = 1f;
        public bool ShowIdeasStar = false;
        public bool ShowCloseCross = false;
        private bool _hovered = false;
        private bool _pressed = false;

        public PillButton(string text, Color normalBg, Color hoverBg, Color textColor, Font font, float radius)
        {
            Text = text;
            NormalBg = normalBg;
            HoverBg = hoverBg;
            TextColor = textColor;
            HoverTextColor = textColor;
            Font = font;
            CornerRadius = radius;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
            BackColor = KimTheme.Surface;
            Cursor = Cursors.Hand;
            TabStop = false;
        }

        protected override void OnMouseEnter(EventArgs e) { _hovered = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { _hovered = false; _pressed = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnMouseDown(MouseEventArgs e) { if (e.Button == MouseButtons.Left) { _pressed = true; Invalidate(); } base.OnMouseDown(e); }
        protected override void OnMouseUp(MouseEventArgs e) { if (_pressed) { _pressed = false; Invalidate(); } base.OnMouseUp(e); }

        protected override void OnPaintBackground(PaintEventArgs e)
        {
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            Color cardBg = (Parent is RoundedCardPanel) ? ((RoundedCardPanel)Parent).FillColor : KimTheme.Surface;
            g.Clear(cardBg);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            Color fill = Enabled ? (_hovered ? HoverBg : NormalBg) : KimTheme.DisabledBg;
            if (_pressed && Enabled && fill.A > 0)
            {
                int delta = KimTheme.IsDark ? 10 : -10;
                fill = Color.FromArgb(
                    fill.A,
                    Math.Max(0, Math.Min(255, fill.R + delta)),
                    Math.Max(0, Math.Min(255, fill.G + delta)),
                    Math.Max(0, Math.Min(255, fill.B + delta)));
            }
            Color edge = Enabled ? (_hovered && HoverBorderColor.A > 0 ? HoverBorderColor : BorderColor) : KimTheme.InputBorder;
            float edgeW = edge.A > 0 ? 1f : 0f;
            float rad = CornerRadius > Height / 2f ? (Height - 1f) / 2f : CornerRadius;
            UiDraw.FillAndDrawRoundedRect(g, new RectangleF(0.5f, 0.5f, Width - 1f, Height - 1f), rad, fill, edge, edgeW);
            Color fg = Enabled ? (_hovered ? HoverTextColor : TextColor) : KimTheme.DisabledFg;

            if (ShowCloseCross)
            {
                float cx = Width / 2f;
                float cy = Height / 2f;
                float d = 4.3f * ScaleFactor;
                using (Pen p = new Pen(fg, Math.Max(1.5f, 1.55f * ScaleFactor)))
                {
                    p.StartCap = LineCap.Round;
                    p.EndCap = LineCap.Round;
                    g.DrawLine(p, cx - d, cy - d, cx + d, cy + d);
                    g.DrawLine(p, cx + d, cy - d, cx - d, cy + d);
                }
                return;
            }

            if (ShowIdeasStar)
            {
                float iconSz = 13.5f * ScaleFactor;
                float gap = 5f * ScaleFactor;
                SizeF textSz = g.MeasureString(Text, Font);
                float totalW = iconSz + gap + textSz.Width;
                float sx = Math.Max(6f * ScaleFactor, (Width - totalW) / 2f);
                float sy = (Height - iconSz) / 2f;
                UiDraw.DrawIdeasStar(g, new RectangleF(sx, sy, iconSz, iconSz));
                using (SolidBrush br = new SolidBrush(fg))
                using (StringFormat sf = new StringFormat { Alignment = StringAlignment.Near, LineAlignment = StringAlignment.Center })
                {
                    g.DrawString(Text, Font, br, new RectangleF(sx + iconSz + gap - 1f, 0, Width - (sx + iconSz + gap), Height), sf);
                }
                return;
            }

            using (SolidBrush br = new SolidBrush(fg))
            using (StringFormat sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
            {
                g.DrawString(Text, Font, br, new RectangleF(0, 0, Width, Height), sf);
            }
        }
    }

    internal sealed class KimScrollTextBox : Control
    {
        private sealed class InnerEdit : TextBox
        {
            public event EventHandler ScrollMetricsChanged;

            private void NotifyScroll()
            {
                EventHandler h = ScrollMetricsChanged;
                if (h != null) h(this, EventArgs.Empty);
            }

            protected override void OnKeyDown(KeyEventArgs e)
            {
                if (e.Control && e.KeyCode == Keys.A)
                {
                    SelectAll();
                    e.SuppressKeyPress = true;
                    return;
                }
                base.OnKeyDown(e);
            }

            protected override void OnTextChanged(EventArgs e) { base.OnTextChanged(e); NotifyScroll(); }
            protected override void OnKeyUp(KeyEventArgs e) { base.OnKeyUp(e); NotifyScroll(); }
            protected override void OnMouseUp(MouseEventArgs e) { base.OnMouseUp(e); NotifyScroll(); }
            protected override void OnResize(EventArgs e) { base.OnResize(e); NotifyScroll(); }

            protected override void WndProc(ref Message m)
            {
                if (m.Msg == Native.WM_MOUSEWHEEL)
                {
                    int delta = (short)((m.WParam.ToInt64() >> 16) & 0xFFFF);
                    int step = delta > 0 ? -3 : 3;
                    Native.SendMessageInt(Handle, Native.EM_LINESCROLL, IntPtr.Zero, new IntPtr(step));
                    NotifyScroll();
                    return;
                }
                base.WndProc(ref m);
                if (m.Msg == Native.WM_VSCROLL) NotifyScroll();
            }
        }

        private readonly InnerEdit _tb;
        private readonly float _scale;
        public Color FillColor = KimTheme.SurfaceSubtle;
        public Color BorderColor = KimTheme.InputBorder;
        public Color FocusBorderColor = KimTheme.BrandBlue;
        public float CornerRadius = 11f;

        private bool _focused = false;
        private bool _hoverThumb = false;
        private bool _draggingThumb = false;
        private int _dragStartY = 0;
        private int _dragStartLine = 0;
        private RectangleF _thumbRect = RectangleF.Empty;
        private int _cachedTotalLines = 1;
        private int _cachedVisibleLines = 1;
        private int _cachedFirstLine = 0;

        public TextBox Inner { get { return _tb; } }

        public override string Text
        {
            get { return _tb.Text; }
            set { _tb.Text = value ?? ""; SyncScrollMetrics(); }
        }

        public KimScrollTextBox(Color fill, Color border, Color focusBorder, Font font, float scale)
        {
            _scale = scale;
            FillColor = fill;
            BorderColor = border;
            FocusBorderColor = focusBorder;
            CornerRadius = 11f * scale;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            BackColor = fill;

            _tb = new InnerEdit();
            _tb.Multiline = true;
            _tb.WordWrap = true;
            _tb.ScrollBars = ScrollBars.None;
            _tb.BorderStyle = BorderStyle.None;
            _tb.BackColor = fill;
            _tb.ForeColor = KimTheme.Ink;
            _tb.Font = font;
            _tb.GotFocus += delegate { _focused = true; Invalidate(); };
            _tb.LostFocus += delegate { _focused = false; Invalidate(); };
            _tb.ScrollMetricsChanged += delegate { SyncScrollMetrics(); };
            Controls.Add(_tb);
            LayoutInner();
        }

        private int S(int px) { return (int)Math.Round(px * _scale); }

        private void LayoutInner()
        {
            int padLeft = S(11);
            int padRight = S(14);
            int padY = S(9);
            _tb.Left = padLeft;
            _tb.Top = padY;
            _tb.Width = Math.Max(20, Width - padLeft - padRight);
            _tb.Height = Math.Max(20, Height - padY * 2);
            SyncScrollMetrics();
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            LayoutInner();
        }

        public void SyncScrollMetrics()
        {
            if (!_tb.IsHandleCreated)
            {
                _thumbRect = RectangleF.Empty;
                Invalidate();
                return;
            }
            int total = Math.Max(1, Native.SendMessageInt(_tb.Handle, Native.EM_GETLINECOUNT, IntPtr.Zero, IntPtr.Zero));
            int first = Math.Max(0, Native.SendMessageInt(_tb.Handle, Native.EM_GETFIRSTVISIBLELINE, IntPtr.Zero, IntPtr.Zero));
            int lineH = Math.Max(12, _tb.Font.Height);
            int vis = Math.Max(1, _tb.Height / lineH);
            _cachedTotalLines = total;
            _cachedVisibleLines = vis;
            _cachedFirstLine = first;

            if (total <= vis)
            {
                _thumbRect = RectangleF.Empty;
            }
            else
            {
                float trackTop = S(8);
                float trackH = Math.Max(16f, Height - S(16));
                float thumbW = Math.Max(4f, 4.5f * _scale);
                float thumbX = Width - thumbW - S(4);
                float ratio = (float)vis / (float)total;
                float thumbH = Math.Max(S(24), Math.Min(trackH, trackH * ratio));
                int maxFirst = Math.Max(1, total - vis);
                float frac = Math.Max(0f, Math.Min(1f, (float)first / (float)maxFirst));
                float thumbY = trackTop + frac * (trackH - thumbH);
                _thumbRect = new RectangleF(thumbX, thumbY, thumbW, thumbH);
            }
            Invalidate();
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            if (_draggingThumb && _cachedTotalLines > _cachedVisibleLines)
            {
                float trackH = Math.Max(16f, Height - S(16));
                float usable = Math.Max(1f, trackH - _thumbRect.Height);
                int maxFirst = Math.Max(1, _cachedTotalLines - _cachedVisibleLines);
                int dy = e.Y - _dragStartY;
                int targetLine = Math.Max(0, Math.Min(maxFirst, _dragStartLine + (int)Math.Round(dy / usable * maxFirst)));
                int curFirst = Math.Max(0, Native.SendMessageInt(_tb.Handle, Native.EM_GETFIRSTVISIBLELINE, IntPtr.Zero, IntPtr.Zero));
                int delta = targetLine - curFirst;
                if (delta != 0)
                {
                    Native.SendMessageInt(_tb.Handle, Native.EM_LINESCROLL, IntPtr.Zero, new IntPtr(delta));
                    SyncScrollMetrics();
                }
                return;
            }
            RectangleF hit = _thumbRect.IsEmpty ? RectangleF.Empty : RectangleF.Inflate(_thumbRect, S(4), S(2));
            bool over = !hit.IsEmpty && hit.Contains(e.Location);
            if (over != _hoverThumb)
            {
                _hoverThumb = over;
                Cursor = over ? Cursors.Hand : Cursors.IBeam;
                Invalidate();
            }
            base.OnMouseMove(e);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left && !_thumbRect.IsEmpty)
            {
                RectangleF hit = RectangleF.Inflate(_thumbRect, S(4), S(2));
                if (hit.Contains(e.Location))
                {
                    _draggingThumb = true;
                    _dragStartY = e.Y;
                    _dragStartLine = _cachedFirstLine;
                    Capture = true;
                    Invalidate();
                    return;
                }
                if (e.X >= Width - S(14))
                {
                    int step = e.Y < _thumbRect.Top ? -Math.Max(2, _cachedVisibleLines - 1) : Math.Max(2, _cachedVisibleLines - 1);
                    Native.SendMessageInt(_tb.Handle, Native.EM_LINESCROLL, IntPtr.Zero, new IntPtr(step));
                    SyncScrollMetrics();
                    return;
                }
            }
            _tb.Focus();
            base.OnMouseDown(e);
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            if (_draggingThumb)
            {
                _draggingThumb = false;
                Capture = false;
                Invalidate();
            }
            base.OnMouseUp(e);
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            if (_hoverThumb && !_draggingThumb)
            {
                _hoverThumb = false;
                Cursor = Cursors.Default;
                Invalidate();
            }
            base.OnMouseLeave(e);
        }

        protected override void OnPaintBackground(PaintEventArgs e)
        {
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            Color parentBg = (Parent is RoundedCardPanel) ? ((RoundedCardPanel)Parent).FillColor : KimTheme.Surface;
            g.Clear(parentBg);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            Color edge = _focused ? FocusBorderColor : BorderColor;
            UiDraw.FillAndDrawRoundedRect(
                g,
                new RectangleF(0.5f, 0.5f, Width - 1f, Height - 1f),
                CornerRadius,
                FillColor,
                edge,
                1f);

            if (!_thumbRect.IsEmpty)
            {
                Color thumbColor = (_draggingThumb || _hoverThumb)
                    ? KimTheme.ScrollThumbHover
                    : KimTheme.ScrollThumb;
                UiDraw.FillAndDrawRoundedRect(g, _thumbRect, _thumbRect.Width / 2f, thumbColor, Color.Transparent, 0f);
            }
        }
    }

    internal sealed class SingleLinePlainRichEdit : RichTextBox
    {
        private const int WM_PASTE = 0x0302;
        public event EventHandler SubmitRequested;
        public event EventHandler CancelRequested;

        public SingleLinePlainRichEdit()
        {
            Multiline = false;
            WordWrap = false;
            ScrollBars = RichTextBoxScrollBars.None;
            BorderStyle = BorderStyle.None;
            DetectUrls = false;
            ShortcutsEnabled = true;
            HideSelection = false;
            AcceptsTab = false;
            LanguageOption = RichTextBoxLanguageOptions.AutoFont;
        }

        private void PastePlainSingleLine()
        {
            try
            {
                if (!Clipboard.ContainsText()) return;
                string raw = Clipboard.GetText() ?? "";
                string clean = raw.Replace("\r\n", " ").Replace("\r", " ").Replace("\n", " ");
                SelectedText = clean;
            }
            catch { }
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Enter)
            {
                e.SuppressKeyPress = true;
                EventHandler h = SubmitRequested;
                if (h != null) h(this, EventArgs.Empty);
                return;
            }
            if (e.KeyCode == Keys.Escape)
            {
                e.SuppressKeyPress = true;
                EventHandler h = CancelRequested;
                if (h != null) h(this, EventArgs.Empty);
                return;
            }
            if (e.Control && e.KeyCode == Keys.V)
            {
                e.SuppressKeyPress = true;
                PastePlainSingleLine();
                return;
            }
            if (e.Control && e.KeyCode == Keys.A)
            {
                SelectAll();
                e.SuppressKeyPress = true;
                return;
            }
            base.OnKeyDown(e);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_PASTE)
            {
                PastePlainSingleLine();
                return;
            }
            base.WndProc(ref m);
        }
    }

    internal sealed class OptionDotButton : Control
    {
        public float DotRadius = 4f;
        public Color DotColor = Color.FromArgb(239, 68, 68);
        public bool IsColorSwatch = false;
        public float ScaleFactor = 1f;
        private bool _active = false;
        private bool _hovered = false;

        public bool IsActive
        {
            get { return _active; }
            set { if (_active != value) { _active = value; Invalidate(); } }
        }

        public OptionDotButton(float dotRadius, Color color, bool isColorSwatch, float scale)
        {
            DotRadius = dotRadius;
            DotColor = color;
            IsColorSwatch = isColorSwatch;
            ScaleFactor = scale;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
            BackColor = KimTheme.Surface;
            Cursor = Cursors.Hand;
            TabStop = false;
        }

        protected override void OnMouseEnter(EventArgs e) { _hovered = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { _hovered = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnPaintBackground(PaintEventArgs e) { }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            Color cardBg = (Parent is RoundedCardPanel) ? ((RoundedCardPanel)Parent).FillColor : KimTheme.Surface;
            g.Clear(cardBg);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            float cx = Width / 2f;
            float cy = Height / 2f;

            if (!IsColorSwatch)
            {
                RectangleF bg = new RectangleF(1f, 1f, Width - 2f, Height - 2f);
                if (_active)
                    UiDraw.FillAndDrawRoundedRect(g, bg, bg.Height / 2f, KimTheme.BtnBlueBg, KimTheme.BtnBlueBorder, 1f);
                bool lowContrast = (!KimTheme.IsDark && DotColor.R > 225 && DotColor.G > 225 && DotColor.B > 225)
                    || (KimTheme.IsDark && DotColor.R < 45 && DotColor.G < 45 && DotColor.B < 45);
                Color drawCol = (_active || _hovered) ? KimTheme.BrandBlue : (lowContrast ? KimTheme.Ink2 : DotColor);
                float r = DotRadius * ScaleFactor;
                using (SolidBrush br = new SolidBrush(drawCol))
                    g.FillEllipse(br, cx - r, cy - r, r * 2f, r * 2f);
            }
            else
            {
                float r = DotRadius * ScaleFactor;
                if (_active)
                {
                    using (Pen ring = new Pen(KimTheme.BrandBlue, Math.Max(1.6f, 1.8f * ScaleFactor)))
                        g.DrawEllipse(ring, cx - r - 2.4f * ScaleFactor, cy - r - 2.4f * ScaleFactor, (r + 2.4f * ScaleFactor) * 2f, (r + 2.4f * ScaleFactor) * 2f);
                }
                else if (_hovered)
                {
                    using (Pen ring = new Pen(Color.FromArgb(165, KimTheme.BrandBlue), Math.Max(1.2f, 1.3f * ScaleFactor)))
                        g.DrawEllipse(ring, cx - r - 2.0f * ScaleFactor, cy - r - 2.0f * ScaleFactor, (r + 2.0f * ScaleFactor) * 2f, (r + 2.0f * ScaleFactor) * 2f);
                }
                using (SolidBrush br = new SolidBrush(DotColor))
                    g.FillEllipse(br, cx - r, cy - r, r * 2f, r * 2f);
                bool needEdge = (!KimTheme.IsDark && DotColor.R > 235 && DotColor.G > 235 && DotColor.B > 235)
                    || (KimTheme.IsDark && DotColor.R < 45 && DotColor.G < 45 && DotColor.B < 45);
                if (needEdge)
                {
                    using (Pen edge = new Pen(KimTheme.SwatchEdge, 1f))
                        g.DrawEllipse(edge, cx - r, cy - r, r * 2f, r * 2f);
                }
            }
        }
    }

    internal sealed class CaptureResult
    {
        public string Action; // "collect" | "open_web" | "copy" | "save" | "cancel"
        public string FilePath;
        public string SavedPath;
        public int Width;
        public int Height;
        public string Note;
        public bool Copied;
    }

    internal sealed class CaptureOverlayForm : Form
    {
        private readonly Bitmap _screenBmp;
        private readonly Dictionary<int, Bitmap> _mosaicCache = new Dictionary<int, Bitmap>();
        private readonly Rectangle _virtualRect;
        private readonly SnapSnapshot _snap;
        private readonly string _inboxDir;
        private readonly bool _copyOnCollect;
        private readonly float _scale;

        private Rectangle _sel = Rectangle.Empty;
        private Rectangle _hoverRect = Rectangle.Empty;
        private List<Rectangle> _hoverCandidates = new List<Rectangle>();
        private int _hoverIndex = 0;
        private Point _lastHoverPoint = new Point(-9999, -9999);
        private bool _pendingSnapClick = false;
        private Rectangle _pendingSnapRect = Rectangle.Empty;
        private bool _draggingNew = false;
        private bool _draggingMove = false;
        private int _resizeHandle = -1; // 0..7 corners/edges
        private Point _dragOrigin = Point.Empty;
        private Rectangle _dragStartRect = Rectangle.Empty;

        private AnnotKind _annotTool = AnnotKind.None;
        private int _annotSizeIdx = 1; // 0=细/小, 1=中, 2=粗/大
        private Color _annotColor = Color.FromArgb(239, 68, 68);
        private static readonly float[] StrokeWidths = new float[] { 2.0f, 3.8f, 6.4f };
        private static readonly float[] MosaicBrushWidths = new float[] { 16f, 28f, 44f };
        private static readonly int[] MosaicBlockSizes = new int[] { 7, 11, 16 };
        private static readonly float[] TextFontSizes = new float[] { 14f, 20f, 28f };
        private static readonly Color[] AnnotPalette = new Color[]
        {
            Color.FromArgb(239, 68, 68),
            Color.FromArgb(250, 204, 21),
            Color.FromArgb(16, 138, 76),
            Color.FromArgb(23, 131, 255),
            Color.White,
            Color.FromArgb(15, 23, 42)
        };
        private bool _drawingAnnot = false;
        private AnnotShape _activeAnnot = null;
        private readonly List<AnnotShape> _annots = new List<AnnotShape>();
        private Point _brushCursorPos = new Point(-9999, -9999);
        private bool _showBrushCursor = false;

        private ToolTip _tips;
        private RoundedCardPanel _toolbar;
        private IconToolButton _btnRect;
        private IconToolButton _btnArrow;
        private IconToolButton _btnPen;
        private IconToolButton _btnMosaic;
        private IconToolButton _btnText;
        private IconToolButton _btnUndo;
        private IconToolButton _btnOcr;
        private IconToolButton _btnTranslate;
        private IconToolButton _btnSave;
        private IconToolButton _btnCollect;
        private IconToolButton _btnCancel;
        private IconToolButton _btnCopy;

        private RoundedCardPanel _annotOptsBar;
        private Panel _annotOptsSep;
        private int _annotOptsFullWidth;
        private int _annotOptsCompactWidth;
        private OptionDotButton[] _sizeBtns;
        private OptionDotButton[] _colorBtns;

        private Panel _textAnnotWrap;
        private TextBox _textAnnotInput;
        private Point _textAnnotAnchor = Point.Empty;

        private RoundedCardPanel _noteBar;
        private SingleLinePlainRichEdit _noteInput;
        private PillButton _btnNoteSave;

        private RoundedCardPanel _resultCard;
        private Label _resTitle;
        private Label _resStatus;
        private PillButton _btnResClose;
        private Label _lblSrc;
        private KimScrollTextBox _srcWrap;
        private TextBox _txtSrc;
        private Label _lblDst;
        private KimScrollTextBox _dstWrap;
        private TextBox _txtDst;
        private PillButton _btnResPrimary;
        private PillButton _btnResSecondary;
        private PillButton _btnResToggleLang;
        private PillButton _btnResCollect;

        private bool _resultTranslateMode = false;
        private string _activeOcrReqId = "";
        private string _lastTargetLang = "zh-CN";
        private bool _ocrBusy = false;

        public CaptureResult Result { get; private set; }

        private int S(int px)
        {
            return (int)Math.Round(px * _scale);
        }

        private static float DetectDpiScale()
        {
            try
            {
                using (Graphics g = Graphics.FromHwnd(IntPtr.Zero))
                {
                    float sc = g.DpiX / 96f;
                    if (sc < 1.0f) return 1.0f;
                    if (sc > 2.25f) return 2.25f;
                    return sc;
                }
            }
            catch
            {
                return 1.0f;
            }
        }

        public CaptureOverlayForm(Bitmap screenBmp, Rectangle virtualRect, SnapSnapshot snap, string inboxDir, bool copyOnCollect)
        {
            _screenBmp = screenBmp;
            _virtualRect = virtualRect;
            _snap = snap;
            _inboxDir = inboxDir;
            _copyOnCollect = copyOnCollect;
            _scale = DetectDpiScale();
            Result = new CaptureResult { Action = "cancel" };

            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Bounds = virtualRect;
            TopMost = true;
            ShowInTaskbar = false;
            DoubleBuffered = true;
            KeyPreview = true;
            Cursor = Cursors.Cross;
            BackColor = Color.Black;

            _tips = new ToolTip();
            _tips.InitialDelay = 280;
            _tips.ReshowDelay = 100;
            _tips.AutoPopDelay = 4000;

            BuildToolbar();
            BuildAnnotOptsBar();
            BuildTextAnnotEditor();
            BuildNoteBar();
            BuildResultCard();
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Bounds = _virtualRect;
            Native.ForceForegroundTopMost(Handle, _virtualRect);
            Activate();
            RefreshHoverFromCursor();
        }

        public void RefreshHoverFromCursor()
        {
            if (IsDisposed || _sel.Width > 0 || _draggingNew || _draggingMove || _resizeHandle >= 0) return;
            Point clientPt = PointToClient(Cursor.Position);
            if (clientPt.X >= 0 && clientPt.Y >= 0 && clientPt.X < ClientSize.Width && clientPt.Y < ClientSize.Height)
            {
                UpdateHoverAt(clientPt, true);
            }
        }

        private void UpdateHoverAt(Point pt, bool keepIndex)
        {
            if (_snap == null) return;
            _lastHoverPoint = pt;
            List<Rectangle> cands = RegionSnapEngine.HitTestCandidates(_snap, pt);
            _hoverCandidates = cands;
            if (cands.Count == 0)
            {
                _hoverIndex = 0;
                if (!_hoverRect.IsEmpty)
                {
                    _hoverRect = Rectangle.Empty;
                    Invalidate();
                }
                return;
            }
            if (!keepIndex) _hoverIndex = 0;
            else if (_hoverIndex >= cands.Count) _hoverIndex = cands.Count - 1;
            if (_hoverIndex < 0) _hoverIndex = 0;
            Rectangle next = cands[_hoverIndex];
            if (next != _hoverRect)
            {
                _hoverRect = next;
                Invalidate();
            }
        }

        private void StepHoverCandidate(int delta)
        {
            if (_sel.Width > 0 || _hoverCandidates == null || _hoverCandidates.Count <= 1) return;
            int nextIdx = (_hoverIndex + delta) % _hoverCandidates.Count;
            if (nextIdx < 0) nextIdx += _hoverCandidates.Count;
            _hoverIndex = nextIdx;
            _hoverRect = _hoverCandidates[_hoverIndex];
            Invalidate();
        }

        protected override void OnMouseWheel(MouseEventArgs e)
        {
            if (_sel.IsEmpty && !_draggingNew && _hoverCandidates != null && _hoverCandidates.Count > 1)
            {
                StepHoverCandidate(e.Delta > 0 ? 1 : -1);
                return;
            }
            base.OnMouseWheel(e);
        }

        private Bitmap GetMosaicBitmap(int blockSize)
        {
            int bs = Math.Max(4, Math.Min(48, blockSize));
            Bitmap cached;
            if (_mosaicCache.TryGetValue(bs, out cached)) return cached;
            cached = AnnotRenderer.BuildMosaicBitmap(_screenBmp, bs);
            if (cached != null) _mosaicCache[bs] = cached;
            return cached;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                foreach (KeyValuePair<int, Bitmap> kv in _mosaicCache)
                {
                    try { kv.Value.Dispose(); } catch { }
                }
                _mosaicCache.Clear();
            }
            base.Dispose(disposing);
        }

        private Panel MakeDivider()
        {
            Panel sep = new Panel();
            sep.Width = Math.Max(1, S(1));
            sep.Height = S(16);
            sep.BackColor = KimTheme.Divider;
            return sep;
        }

        private void BuildToolbar()
        {
            _toolbar = new RoundedCardPanel();
            _toolbar.Visible = false;
            _toolbar.EnableSoftShadow(_scale);
            int innerH = S(42);
            _toolbar.CornerRadius = innerH / 2f;
            _toolbar.Height = innerH + _toolbar.ShadowPadTop + _toolbar.ShadowPadBottom;

            int btnW = S(32);
            int btnH = S(30);
            int top = _toolbar.ShadowPadTop + (int)((innerH - btnH) / 2);

            _btnRect = new IconToolButton(ToolIconKind.Rect, _scale);
            _btnRect.Size = new Size(btnW, btnH);
            _btnRect.Click += delegate { ToggleAnnotTool(AnnotKind.Rect); };
            _tips.SetToolTip(_btnRect, "画框标注");

            _btnArrow = new IconToolButton(ToolIconKind.Arrow, _scale);
            _btnArrow.Size = new Size(btnW, btnH);
            _btnArrow.Click += delegate { ToggleAnnotTool(AnnotKind.Arrow); };
            _tips.SetToolTip(_btnArrow, "箭头标注");

            _btnPen = new IconToolButton(ToolIconKind.Pen, _scale);
            _btnPen.Size = new Size(btnW, btnH);
            _btnPen.Click += delegate { ToggleAnnotTool(AnnotKind.Pen); };
            _tips.SetToolTip(_btnPen, "画笔标注");

            _btnMosaic = new IconToolButton(ToolIconKind.Mosaic, _scale);
            _btnMosaic.Size = new Size(btnW, btnH);
            _btnMosaic.Click += delegate { ToggleAnnotTool(AnnotKind.Mosaic); };
            _tips.SetToolTip(_btnMosaic, "马赛克打码");

            _btnText = new IconToolButton(ToolIconKind.Text, _scale);
            _btnText.Size = new Size(btnW, btnH);
            _btnText.Click += delegate { ToggleAnnotTool(AnnotKind.Text); };
            _tips.SetToolTip(_btnText, "文字标注");

            _btnUndo = new IconToolButton(ToolIconKind.Undo, _scale);
            _btnUndo.Size = new Size(btnW, btnH);
            _btnUndo.Click += delegate
            {
                if (_textAnnotWrap != null && _textAnnotWrap.Visible)
                {
                    CancelTextAnnot();
                    return;
                }
                if (_annots.Count > 0)
                {
                    _annots.RemoveAt(_annots.Count - 1);
                    Invalidate();
                }
            };
            _tips.SetToolTip(_btnUndo, "撤销标注 (Ctrl+Z)");

            _btnOcr = new IconToolButton(ToolIconKind.Ocr, _scale);
            _btnOcr.Size = new Size(btnW, btnH);
            _btnOcr.Click += delegate { StartOcrFlow(false); };
            _tips.SetToolTip(_btnOcr, "文字识别 (OCR)");

            _btnTranslate = new IconToolButton(ToolIconKind.Translate, _scale);
            _btnTranslate.Size = new Size(btnW, btnH);
            _btnTranslate.Click += delegate { StartOcrFlow(true); };
            _tips.SetToolTip(_btnTranslate, "截图翻译");

            _btnSave = new IconToolButton(ToolIconKind.Save, _scale);
            _btnSave.Size = new Size(btnW, btnH);
            _btnSave.Click += delegate { SaveCaptureToDisk(); };
            _tips.SetToolTip(_btnSave, "保存图片 (Ctrl+S)");

            _btnCollect = new IconToolButton(ToolIconKind.CollectStar, _scale);
            _btnCollect.Size = new Size(btnW, btnH);
            _btnCollect.Click += delegate { ShowNoteBar(); };
            _tips.SetToolTip(_btnCollect, "放入收藏夹 (Enter)");

            _btnCancel = new IconToolButton(ToolIconKind.CancelX, _scale);
            _btnCancel.Size = new Size(S(30), btnH);
            _btnCancel.Click += delegate { CancelCapture(); };
            _tips.SetToolTip(_btnCancel, "取消截图 (Esc)");

            _btnCopy = new IconToolButton(ToolIconKind.CopyCheck, _scale);
            _btnCopy.IsPrimaryCapsule = true;
            _btnCopy.Size = new Size(S(38), btnH);
            _btnCopy.Click += delegate { FinalizeCapture("copy", ""); };
            _tips.SetToolTip(_btnCopy, "复制到剪贴板 (双击选区)");

            int x = _toolbar.ShadowPadX + S(8);
            int gap = S(2);
            Control[] items = new Control[]
            {
                _btnRect, _btnArrow, _btnPen, _btnMosaic, _btnText, _btnUndo,
                MakeDivider(),
                _btnOcr, _btnTranslate,
                MakeDivider(),
                _btnSave, _btnCollect, _btnCancel, _btnCopy
            };
            for (int i = 0; i < items.Length; i++)
            {
                Control c = items[i];
                if (c is Panel)
                {
                    x += S(4);
                    c.Left = x;
                    c.Top = _toolbar.ShadowPadTop + (int)((innerH - c.Height) / 2);
                    x += c.Width + S(5);
                }
                else
                {
                    if (c == _btnCopy) x += S(2);
                    c.Left = x;
                    c.Top = top;
                    x += c.Width + gap;
                }
                _toolbar.Controls.Add(c);
            }
            _toolbar.Width = x + S(6) + _toolbar.ShadowPadX;
            Controls.Add(_toolbar);
        }

        private void BuildAnnotOptsBar()
        {
            _annotOptsBar = new RoundedCardPanel();
            _annotOptsBar.Visible = false;
            _annotOptsBar.EnableSoftShadow(_scale);
            int innerH = S(36);
            _annotOptsBar.CornerRadius = innerH / 2f;
            _annotOptsBar.Height = innerH + _annotOptsBar.ShadowPadTop + _annotOptsBar.ShadowPadBottom;

            float[] radii = new float[] { 2.6f, 4.4f, 6.2f };
            string[] sizeTips = new string[] { "细 / 小", "中", "粗 / 大" };
            _sizeBtns = new OptionDotButton[3];
            int x = _annotOptsBar.ShadowPadX + S(8);
            int btnSz = S(26);
            int top = _annotOptsBar.ShadowPadTop + (int)((innerH - btnSz) / 2);

            for (int i = 0; i < 3; i++)
            {
                int idx = i;
                OptionDotButton b = new OptionDotButton(radii[i], KimTheme.Ink2, false, _scale);
                b.Size = new Size(btnSz, btnSz);
                b.Left = x;
                b.Top = top;
                b.IsActive = (i == _annotSizeIdx);
                b.Click += delegate { SelectAnnotSize(idx); };
                _tips.SetToolTip(b, sizeTips[i]);
                _sizeBtns[i] = b;
                _annotOptsBar.Controls.Add(b);
                x += btnSz + S(2);
            }
            _annotOptsCompactWidth = x + S(6) + _annotOptsBar.ShadowPadX;

            _annotOptsSep = MakeDivider();
            _annotOptsSep.Height = S(15);
            _annotOptsSep.Left = x + S(4);
            _annotOptsSep.Top = _annotOptsBar.ShadowPadTop + (int)((innerH - _annotOptsSep.Height) / 2);
            _annotOptsBar.Controls.Add(_annotOptsSep);
            x = _annotOptsSep.Right + S(6);

            _colorBtns = new OptionDotButton[AnnotPalette.Length];
            int swSz = S(24);
            int swTop = _annotOptsBar.ShadowPadTop + (int)((innerH - swSz) / 2);
            for (int i = 0; i < AnnotPalette.Length; i++)
            {
                Color col = AnnotPalette[i];
                OptionDotButton cb = new OptionDotButton(6.8f, col, true, _scale);
                cb.Size = new Size(swSz, swSz);
                cb.Left = x;
                cb.Top = swTop;
                cb.IsActive = (col.ToArgb() == _annotColor.ToArgb());
                cb.Click += delegate { SelectAnnotColor(col); };
                _colorBtns[i] = cb;
                _annotOptsBar.Controls.Add(cb);
                x += swSz + S(2);
            }
            _annotOptsFullWidth = x + S(6) + _annotOptsBar.ShadowPadX;
            _annotOptsBar.Width = _annotOptsFullWidth;
            Controls.Add(_annotOptsBar);
        }

        private void SelectAnnotSize(int idx)
        {
            if (idx < 0 || idx >= StrokeWidths.Length) return;
            _annotSizeIdx = idx;
            for (int i = 0; i < _sizeBtns.Length; i++) _sizeBtns[i].IsActive = (i == idx);
            SyncActiveTextAnnotStyle();
        }

        private void SelectAnnotColor(Color col)
        {
            _annotColor = col;
            for (int i = 0; i < _colorBtns.Length; i++)
                _colorBtns[i].IsActive = (_colorBtns[i].DotColor.ToArgb() == col.ToArgb());
            for (int i = 0; i < _sizeBtns.Length; i++)
            {
                _sizeBtns[i].DotColor = col;
                _sizeBtns[i].Invalidate();
            }
            SyncActiveTextAnnotStyle();
        }

        private void BuildTextAnnotEditor()
        {
            _textAnnotWrap = new Panel();
            _textAnnotWrap.Visible = false;
            _textAnnotWrap.Padding = new Padding(2);
            _textAnnotWrap.BackColor = KimTheme.Surface;
            _textAnnotWrap.Paint += delegate(object sender, PaintEventArgs pe)
            {
                using (Pen p = new Pen(KimTheme.BrandBlue, 1.2f))
                {
                    p.DashStyle = DashStyle.Dash;
                    pe.Graphics.DrawRectangle(p, 0, 0, _textAnnotWrap.Width - 1, _textAnnotWrap.Height - 1);
                }
            };

            _textAnnotInput = new TextBox();
            _textAnnotInput.Multiline = true;
            _textAnnotInput.WordWrap = false;
            _textAnnotInput.BorderStyle = BorderStyle.None;
            _textAnnotInput.BackColor = KimTheme.Surface;
            _textAnnotInput.ForeColor = _annotColor;
            _textAnnotInput.Location = new Point(4, 3);
            _textAnnotInput.TextChanged += delegate { ResizeTextAnnotBox(); };
            _textAnnotInput.KeyDown += delegate(object sender, KeyEventArgs ke)
            {
                if (ke.KeyCode == Keys.Enter && !ke.Shift)
                {
                    ke.SuppressKeyPress = true;
                    CommitTextAnnot();
                }
                else if (ke.KeyCode == Keys.Escape)
                {
                    ke.SuppressKeyPress = true;
                    CancelTextAnnot();
                }
            };
            _textAnnotWrap.Controls.Add(_textAnnotInput);
            Controls.Add(_textAnnotWrap);
        }

        private float CurrentTextFontPx()
        {
            return TextFontSizes[_annotSizeIdx] * _scale;
        }

        private void SyncActiveTextAnnotStyle()
        {
            if (_textAnnotInput == null) return;
            float px = CurrentTextFontPx();
            Font old = _textAnnotInput.Font;
            _textAnnotInput.Font = new Font("Microsoft YaHei UI", px, FontStyle.Bold, GraphicsUnit.Pixel);
            if (old != null) { try { old.Dispose(); } catch { } }
            bool isWhite = _annotColor.R > 235 && _annotColor.G > 235 && _annotColor.B > 235;
            bool isDarkInk = _annotColor.R < 45 && _annotColor.G < 45 && _annotColor.B < 45;
            Color bg = isWhite ? KimTheme.TextEditDarkBg : (isDarkInk ? Color.White : KimTheme.Surface);
            _textAnnotWrap.BackColor = bg;
            _textAnnotInput.BackColor = bg;
            _textAnnotInput.ForeColor = _annotColor;
            if (_textAnnotWrap.Visible) ResizeTextAnnotBox();
        }

        private void ResizeTextAnnotBox()
        {
            if (_textAnnotWrap == null || !_textAnnotWrap.Visible || _sel.IsEmpty) return;
            string txt = _textAnnotInput.Text;
            if (string.IsNullOrEmpty(txt)) txt = "输入文字";
            Size measured = TextRenderer.MeasureText(txt + "  ", _textAnnotInput.Font, new Size(Math.Max(80, _sel.Right - _textAnnotAnchor.X), Math.Max(40, _sel.Bottom - _textAnnotAnchor.Y)), TextFormatFlags.NoPadding);
            int maxW = Math.Max(S(64), _sel.Right - _textAnnotAnchor.X - 2);
            int maxH = Math.Max(S(28), _sel.Bottom - _textAnnotAnchor.Y - 2);
            int w = Math.Min(maxW, Math.Max(S(96), measured.Width + S(18)));
            int h = Math.Min(maxH, Math.Max(_textAnnotInput.Font.Height + S(10), measured.Height + S(10)));
            _textAnnotWrap.Location = _textAnnotAnchor;
            _textAnnotWrap.Size = new Size(w, h);
            _textAnnotInput.Size = new Size(Math.Max(20, w - 8), Math.Max(16, h - 6));
            _textAnnotWrap.Invalidate();
        }

        private void BeginTextAnnotAt(Point pt)
        {
            CommitTextAnnot();
            int ax = Math.Max(_sel.Left + 2, Math.Min(pt.X, Math.Max(_sel.Left + 2, _sel.Right - S(80))));
            int ay = Math.Max(_sel.Top + 2, Math.Min(pt.Y, Math.Max(_sel.Top + 2, _sel.Bottom - S(32))));
            _textAnnotAnchor = new Point(ax, ay);
            _textAnnotInput.Text = "";
            SyncActiveTextAnnotStyle();
            _textAnnotWrap.Visible = true;
            ResizeTextAnnotBox();
            _textAnnotWrap.BringToFront();
            _textAnnotInput.Focus();
        }

        private void CommitTextAnnot()
        {
            if (_textAnnotWrap == null || !_textAnnotWrap.Visible) return;
            string txt = (_textAnnotInput.Text ?? "").TrimEnd('\r', '\n');
            _textAnnotWrap.Visible = false;
            _textAnnotInput.Text = "";
            if (!string.IsNullOrEmpty(txt.Trim()))
            {
                _annots.Add(new AnnotShape
                {
                    Kind = AnnotKind.Text,
                    Start = new Point(_textAnnotAnchor.X + 4, _textAnnotAnchor.Y + 3),
                    End = _textAnnotAnchor,
                    Color = _annotColor,
                    FontSize = CurrentTextFontPx(),
                    Text = txt
                });
                Invalidate();
            }
            Focus();
        }

        private void CancelTextAnnot()
        {
            if (_textAnnotWrap == null || !_textAnnotWrap.Visible) return;
            _textAnnotWrap.Visible = false;
            _textAnnotInput.Text = "";
            Focus();
        }

        private void BuildNoteBar()
        {
            _noteBar = new RoundedCardPanel();
            _noteBar.Visible = false;
            _noteBar.EnableSoftShadow(_scale);
            int innerH = S(46);
            _noteBar.CornerRadius = innerH / 2f;
            _noteBar.Height = innerH + _noteBar.ShadowPadTop + _noteBar.ShadowPadBottom;
            _noteBar.Width = S(374) + _noteBar.ShadowPadX * 2;

            RoundedCardPanel inputWrap = new RoundedCardPanel();
            inputWrap.CornerRadius = S(16);
            inputWrap.FillColor = KimTheme.Surface;
            inputWrap.BorderColor = KimTheme.InputBorder;
            inputWrap.Left = _noteBar.ShadowPadX + S(8);
            inputWrap.Top = _noteBar.ShadowPadTop + S(7);
            inputWrap.Width = S(264);
            inputWrap.Height = S(32);

            _noteInput = new SingleLinePlainRichEdit();
            _noteInput.BackColor = KimTheme.Surface;
            _noteInput.ForeColor = KimTheme.Ink;
            _noteInput.Font = new Font("Microsoft YaHei UI", 9.2f, FontStyle.Regular);
            _noteInput.Left = S(12);
            int noteEditH = Math.Max(S(20), Math.Min(inputWrap.Height - S(4), _noteInput.Font.Height + S(4)));
            _noteInput.Height = noteEditH;
            _noteInput.Top = Math.Max(2, (inputWrap.Height - noteEditH) / 2);
            _noteInput.Width = inputWrap.Width - S(24);
            _noteInput.GotFocus += delegate { inputWrap.BorderColor = KimTheme.BrandBlue; inputWrap.Invalidate(); };
            _noteInput.LostFocus += delegate { inputWrap.BorderColor = KimTheme.InputBorder; inputWrap.Invalidate(); };
            _noteInput.SubmitRequested += delegate { FinalizeCapture("collect", _noteInput.Text.Trim()); };
            _noteInput.CancelRequested += delegate
            {
                _noteBar.Visible = false;
                Focus();
            };
            inputWrap.Controls.Add(_noteInput);

            Font btnFontBold = new Font("Microsoft YaHei UI", 8.8f, FontStyle.Bold);

            _btnNoteSave = new PillButton("存入收藏", KimTheme.BtnBlueBg, KimTheme.BtnBlueBgHover, KimTheme.BtnBlueFg, btnFontBold, 999f);
            _btnNoteSave.BorderColor = KimTheme.BtnBlueBorder;
            _btnNoteSave.HoverTextColor = KimTheme.BtnBlueFg;
            _btnNoteSave.Left = inputWrap.Right + S(8);
            _btnNoteSave.Top = _noteBar.ShadowPadTop + S(7);
            _btnNoteSave.Size = new Size(S(84), S(32));
            _btnNoteSave.Click += delegate { FinalizeCapture("collect", _noteInput.Text.Trim()); };

            _noteBar.Controls.Add(inputWrap);
            _noteBar.Controls.Add(_btnNoteSave);
            Controls.Add(_noteBar);
        }

        private void BuildResultCard()
        {
            _resultCard = new RoundedCardPanel();
            _resultCard.Visible = false;
            _resultCard.EnableSoftShadow(_scale);
            _resultCard.CornerRadius = 18f * _scale;
            _resultCard.FillColor = KimTheme.Surface;
            _resultCard.BorderColor = KimTheme.Hairline;
            int cardInnerW = S(478);
            _resultCard.Width = cardInnerW + _resultCard.ShadowPadX * 2;
            _resultCard.Height = S(286) + _resultCard.ShadowPadTop + _resultCard.ShadowPadBottom;
            int ox = _resultCard.ShadowPadX;
            int oy = _resultCard.ShadowPadTop;

            Font titleFont = new Font("Microsoft YaHei UI", 9.8f, FontStyle.Bold);
            Font subFont = new Font("Microsoft YaHei UI", 8.4f, FontStyle.Regular);
            Font secFont = new Font("Microsoft YaHei UI", 8.2f, FontStyle.Bold);
            Font bodyFont = new Font("Microsoft YaHei UI", 9.4f, FontStyle.Regular);
            Font btnBold = new Font("Microsoft YaHei UI", 8.7f, FontStyle.Bold);
            Font btnReg = new Font("Microsoft YaHei UI", 8.7f, FontStyle.Regular);

            _resTitle = new Label();
            _resTitle.Text = "文字识别 (OCR)";
            _resTitle.Font = titleFont;
            _resTitle.ForeColor = KimTheme.Ink;
            _resTitle.BackColor = KimTheme.Surface;
            _resTitle.AutoSize = true;
            _resTitle.Left = ox + S(18);
            _resTitle.Top = oy + S(15);

            _resStatus = new Label();
            _resStatus.Text = "";
            _resStatus.Font = subFont;
            _resStatus.ForeColor = KimTheme.Muted;
            _resStatus.BackColor = KimTheme.Surface;
            _resStatus.AutoSize = false;
            _resStatus.Left = ox + S(138);
            _resStatus.Top = oy + S(17);
            _resStatus.Width = S(288);
            _resStatus.Height = S(18);

            _btnResClose = new PillButton("", KimTheme.Surface, KimTheme.Surface, KimTheme.Muted, btnReg, 999f);
            _btnResClose.HoverTextColor = KimTheme.Ink;
            _btnResClose.ShowCloseCross = true;
            _btnResClose.ScaleFactor = _scale;
            _btnResClose.Size = new Size(S(28), S(28));
            _btnResClose.Left = ox + cardInnerW - S(42);
            _btnResClose.Top = oy + S(10);
            _btnResClose.Click += delegate { HideResultCard(); };

            _lblSrc = new Label();
            _lblSrc.Text = "原文";
            _lblSrc.Font = secFont;
            _lblSrc.ForeColor = KimTheme.Muted;
            _lblSrc.BackColor = KimTheme.Surface;
            _lblSrc.AutoSize = true;
            _lblSrc.Left = ox + S(18);

            _srcWrap = new KimScrollTextBox(
                KimTheme.SurfaceSubtle,
                KimTheme.InputBorder,
                KimTheme.BrandBlue,
                bodyFont,
                _scale);
            _srcWrap.Left = ox + S(16);
            _srcWrap.Width = cardInnerW - S(32);
            _txtSrc = _srcWrap.Inner;

            _lblDst = new Label();
            _lblDst.Text = "译文";
            _lblDst.Font = secFont;
            _lblDst.ForeColor = KimTheme.BtnBlueFg;
            _lblDst.BackColor = KimTheme.Surface;
            _lblDst.AutoSize = true;
            _lblDst.Left = ox + S(18);

            _dstWrap = new KimScrollTextBox(
                KimTheme.SurfaceTintBlue,
                KimTheme.BtnBlueBorder,
                KimTheme.BrandBlue,
                bodyFont,
                _scale);
            _dstWrap.Left = ox + S(16);
            _dstWrap.Width = cardInnerW - S(32);
            _txtDst = _dstWrap.Inner;

            // Kim OS 柔和主蓝胶囊 + 纯白/炭黑无底座悬停加黑次按钮 + 金星收藏胶囊
            _btnResPrimary = new PillButton("复制文字", KimTheme.BtnBlueBg, KimTheme.BtnBlueBgHover, KimTheme.BtnBlueFg, btnBold, 999f);
            _btnResPrimary.BorderColor = KimTheme.BtnBlueBorder;
            _btnResPrimary.HoverTextColor = KimTheme.BtnBlueFg;
            _btnResPrimary.ScaleFactor = _scale;
            _btnResPrimary.Size = new Size(S(88), S(32));
            _btnResPrimary.Click += delegate { OnResultPrimaryClick(); };

            _btnResSecondary = new PillButton("翻译", KimTheme.Surface, KimTheme.Surface, KimTheme.Ink2, btnReg, 999f);
            _btnResSecondary.BorderColor = KimTheme.InputBorder;
            _btnResSecondary.HoverBorderColor = KimTheme.InputBorderHover;
            _btnResSecondary.HoverTextColor = KimTheme.Ink;
            _btnResSecondary.ScaleFactor = _scale;
            _btnResSecondary.Size = new Size(S(80), S(32));
            _btnResSecondary.Click += delegate { OnResultSecondaryClick(); };

            _btnResToggleLang = new PillButton("中⇄英", KimTheme.Surface, KimTheme.Surface, KimTheme.Ink2, btnReg, 999f);
            _btnResToggleLang.BorderColor = KimTheme.InputBorder;
            _btnResToggleLang.HoverBorderColor = KimTheme.InputBorderHover;
            _btnResToggleLang.HoverTextColor = KimTheme.Ink;
            _btnResToggleLang.ScaleFactor = _scale;
            _btnResToggleLang.Size = new Size(S(70), S(32));
            _btnResToggleLang.Click += delegate { OnResultToggleLangClick(); };

            _btnResCollect = new PillButton("存收藏夹", KimTheme.Surface, KimTheme.Surface, KimTheme.Ink2, btnBold, 999f);
            _btnResCollect.BorderColor = KimTheme.InputBorder;
            _btnResCollect.HoverBorderColor = KimTheme.BrandYellow;
            _btnResCollect.HoverTextColor = KimTheme.Ink;
            _btnResCollect.ShowIdeasStar = true;
            _btnResCollect.ScaleFactor = _scale;
            _btnResCollect.Size = new Size(S(98), S(32));
            _btnResCollect.Click += delegate { OnResultCollectClick(); };

            _resultCard.Controls.Add(_resTitle);
            _resultCard.Controls.Add(_resStatus);
            _resultCard.Controls.Add(_btnResClose);
            _resultCard.Controls.Add(_lblSrc);
            _resultCard.Controls.Add(_srcWrap);
            _resultCard.Controls.Add(_lblDst);
            _resultCard.Controls.Add(_dstWrap);
            _resultCard.Controls.Add(_btnResPrimary);
            _resultCard.Controls.Add(_btnResSecondary);
            _resultCard.Controls.Add(_btnResToggleLang);
            _resultCard.Controls.Add(_btnResCollect);
            Controls.Add(_resultCard);
            LayoutResultCard(false);
        }

        private void LayoutResultCard(bool translateMode)
        {
            _resultTranslateMode = translateMode;
            _btnOcr.IsActive = _resultCard.Visible && !translateMode;
            _btnTranslate.IsActive = _resultCard.Visible && translateMode;
            int ox = _resultCard.ShadowPadX;
            int oy = _resultCard.ShadowPadTop;
            int cardInnerW = _resultCard.Width - _resultCard.ShadowPadX * 2;
            int innerH;

            if (!translateMode)
            {
                innerH = S(264);
                _resultCard.Height = innerH + _resultCard.ShadowPadTop + _resultCard.ShadowPadBottom;
                _resTitle.Text = "文字识别 (OCR)";
                _resStatus.Left = ox + S(138);
                _resStatus.Width = cardInnerW - S(186);
                _lblSrc.Visible = false;
                _lblDst.Visible = false;
                _dstWrap.Visible = false;
                _srcWrap.Visible = true;
                _srcWrap.Top = oy + S(46);
                _srcWrap.Height = S(158);
                _srcWrap.SyncScrollMetrics();
                _btnResPrimary.Text = "复制文字";
                _btnResSecondary.Text = "翻译文字";
                _btnResToggleLang.Visible = false;
            }
            else
            {
                innerH = S(338);
                _resultCard.Height = innerH + _resultCard.ShadowPadTop + _resultCard.ShadowPadBottom;
                _resTitle.Text = "截图翻译";
                _resStatus.Left = ox + S(98);
                _resStatus.Width = cardInnerW - S(146);
                _lblSrc.Visible = true;
                _lblSrc.Top = oy + S(44);
                _srcWrap.Visible = true;
                _srcWrap.Top = oy + S(63);
                _srcWrap.Height = S(92);
                _srcWrap.SyncScrollMetrics();
                _lblDst.Visible = true;
                _lblDst.Top = oy + S(163);
                _dstWrap.Visible = true;
                _dstWrap.Top = oy + S(182);
                _dstWrap.Height = S(96);
                _dstWrap.SyncScrollMetrics();
                _btnResPrimary.Text = "复制译文";
                _btnResSecondary.Text = "复制原文";
                _btnResToggleLang.Visible = true;
                _btnResToggleLang.Text = (_lastTargetLang == "en") ? "切中文" : "切英文";
            }

            int btnY = oy + innerH - S(46);
            int x = ox + S(16);
            _btnResPrimary.Left = x;
            _btnResPrimary.Top = btnY;
            x += _btnResPrimary.Width + S(8);

            _btnResSecondary.Left = x;
            _btnResSecondary.Top = btnY;
            x += _btnResSecondary.Width + S(8);

            if (_btnResToggleLang.Visible)
            {
                _btnResToggleLang.Left = x;
                _btnResToggleLang.Top = btnY;
            }

            _btnResCollect.Left = ox + cardInnerW - _btnResCollect.Width - S(16);
            _btnResCollect.Top = btnY;
        }

        private void HideResultCard()
        {
            _resultCard.Visible = false;
            _activeOcrReqId = "";
            _ocrBusy = false;
            _btnOcr.IsActive = false;
            _btnTranslate.IsActive = false;
            Focus();
        }

        private void OnResultPrimaryClick()
        {
            string val = _resultTranslateMode ? _txtDst.Text.Trim() : _txtSrc.Text.Trim();
            if (string.IsNullOrEmpty(val)) return;
            try
            {
                Clipboard.SetText(val);
                _resStatus.Text = _resultTranslateMode ? "已复制译文" : "已复制识别文字";
                _resStatus.ForeColor = KimTheme.OkGreen;
            }
            catch { }
        }

        private void OnResultSecondaryClick()
        {
            if (!_resultTranslateMode)
            {
                string src = _txtSrc.Text.Trim();
                if (string.IsNullOrEmpty(src))
                {
                    StartOcrFlow(true);
                    return;
                }
                RequestTranslateExistingText(src, "");
            }
            else
            {
                string src = _txtSrc.Text.Trim();
                if (string.IsNullOrEmpty(src)) return;
                try
                {
                    Clipboard.SetText(src);
                    _resStatus.Text = "已复制原文";
                    _resStatus.ForeColor = KimTheme.OkGreen;
                }
                catch { }
            }
        }

        private void OnResultToggleLangClick()
        {
            string src = _txtSrc.Text.Trim();
            if (string.IsNullOrEmpty(src) || _ocrBusy) return;
            string nextLang = (_lastTargetLang == "en") ? "zh-CN" : "en";
            RequestTranslateExistingText(src, nextLang);
        }

        private void OnResultCollectClick()
        {
            string src = _txtSrc.Text.Trim();
            string dst = _txtDst.Text.Trim();
            string note = src;
            if (_resultTranslateMode && !string.IsNullOrEmpty(dst))
            {
                note = string.IsNullOrEmpty(src) ? dst : (src + "\n\n【译文】\n" + dst);
            }
            FinalizeCapture("collect", note);
        }

        private void RequestTranslateExistingText(string text, string targetLang)
        {
            _ocrBusy = true;
            _activeOcrReqId = "tr_" + Guid.NewGuid().ToString("N").Substring(0, 10);
            LayoutResultCard(true);
            _resultCard.Visible = true;
            _resStatus.Text = "正在翻译…";
            _resStatus.ForeColor = KimTheme.BrandBlue;
            _txtDst.Text = "";
            PositionBars();
            Program.EmitJson(string.Format(
                "{{\"type\":\"translate_text\",\"reqId\":\"{0}\",\"text\":\"{1}\",\"targetLang\":\"{2}\"}}",
                JsonMini.Escape(_activeOcrReqId),
                JsonMini.Escape(text),
                JsonMini.Escape(targetLang ?? "")));
        }

        private void StartOcrFlow(bool translate)
        {
            CommitTextAnnot();
            Rectangle clip = Rectangle.Intersect(_sel, new Rectangle(0, 0, _screenBmp.Width, _screenBmp.Height));
            if (clip.Width < 4 || clip.Height < 4) return;
            _annotTool = AnnotKind.None;
            UpdateToolHighlight();
            _noteBar.Visible = false;

            string tempPath = "";
            try
            {
                Directory.CreateDirectory(_inboxDir);
                // 保持原始像素（由常驻 OCR 服务统一做智能放大/白边/暗底反色预处理），导出更快且不失真
                using (Bitmap cropped = new Bitmap(clip.Width, clip.Height, PixelFormat.Format32bppArgb))
                {
                    using (Graphics g = Graphics.FromImage(cropped))
                    {
                        g.DrawImage(_screenBmp, new Rectangle(0, 0, clip.Width, clip.Height), clip, GraphicsUnit.Pixel);
                    }
                    string fileName = string.Format("ocr_{0}_{1}.png", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), Guid.NewGuid().ToString("N").Substring(0, 8));
                    tempPath = Path.Combine(_inboxDir, fileName);
                    cropped.Save(tempPath, ImageFormat.Png);
                }
            }
            catch (Exception ex)
            {
                _resultCard.Visible = true;
                LayoutResultCard(translate);
                _resStatus.Text = "导出识别区域失败：" + ex.Message;
                _resStatus.ForeColor = KimTheme.DangerRed;
                PositionBars();
                return;
            }

            _ocrBusy = true;
            _activeOcrReqId = "ocr_" + Guid.NewGuid().ToString("N").Substring(0, 10);
            _resultCard.Visible = true;
            LayoutResultCard(translate);
            _resStatus.Text = translate ? "正在识别文字…" : "正在识别文字…";
            _resStatus.ForeColor = KimTheme.BrandBlue;
            _txtSrc.Text = "";
            _txtDst.Text = "";
            PositionBars();

            Program.EmitJson(string.Format(
                "{{\"type\":\"ocr_request\",\"reqId\":\"{0}\",\"file\":\"{1}\",\"translate\":{2},\"targetLang\":\"\"}}",
                JsonMini.Escape(_activeOcrReqId),
                JsonMini.Escape(tempPath),
                translate ? "true" : "false"));
        }

        public void ApplyOcrPartial(string reqId, string text, string targetLang)
        {
            if (IsDisposed || string.IsNullOrEmpty(_activeOcrReqId) || reqId != _activeOcrReqId) return;
            if (!string.IsNullOrEmpty(targetLang)) _lastTargetLang = targetLang;
            if (_resultTranslateMode)
                _btnResToggleLang.Text = (_lastTargetLang == "en") ? "切中文" : "切英文";
            _txtSrc.Text = text ?? "";
            _srcWrap.SyncScrollMetrics();
            if (_resultTranslateMode && !string.IsNullOrEmpty((text ?? "").Trim()))
            {
                _resStatus.Text = "识别完成 · 正在翻译…";
                _resStatus.ForeColor = KimTheme.BrandBlue;
            }
        }

        public void ApplyOcrResult(string reqId, bool ok, string text, string translated, string targetLang, string error, string translateError)
        {
            if (IsDisposed || string.IsNullOrEmpty(_activeOcrReqId) || reqId != _activeOcrReqId) return;
            _ocrBusy = false;
            if (!string.IsNullOrEmpty(targetLang)) _lastTargetLang = targetLang;
            if (_resultTranslateMode)
                _btnResToggleLang.Text = (_lastTargetLang == "en") ? "切中文" : "切英文";

            if (!ok)
            {
                _resStatus.Text = string.IsNullOrEmpty(error) ? "识别失败" : error;
                _resStatus.ForeColor = KimTheme.DangerRed;
                return;
            }

            _txtSrc.Text = text ?? "";
            _srcWrap.SyncScrollMetrics();
            if (string.IsNullOrEmpty((text ?? "").Trim()))
            {
                _resStatus.Text = "未识别到清晰文字";
                _resStatus.ForeColor = KimTheme.WarnAmber;
                _txtDst.Text = "";
                _dstWrap.SyncScrollMetrics();
                return;
            }

            if (_resultTranslateMode)
            {
                _txtDst.Text = translated ?? "";
                _dstWrap.SyncScrollMetrics();
                if (!string.IsNullOrEmpty(translateError))
                {
                    _resStatus.Text = translateError;
                    _resStatus.ForeColor = KimTheme.DangerRed;
                }
                else
                {
                    _resStatus.Text = (_lastTargetLang == "en") ? "翻译完成（→ 英文）" : "翻译完成（→ 中文）";
                    _resStatus.ForeColor = KimTheme.OkGreen;
                }
            }
            else
            {
                _resStatus.Text = string.Format("识别完成 · {0} 字", text.Trim().Length);
                _resStatus.ForeColor = KimTheme.OkGreen;
            }
        }

        private void ToggleAnnotTool(AnnotKind kind)
        {
            CommitTextAnnot();
            _annotTool = (_annotTool == kind) ? AnnotKind.None : kind;
            _noteBar.Visible = false;
            if (_annotTool != AnnotKind.None) HideResultCard();
            UpdateToolHighlight();
            PositionBars();
        }

        private void UpdateToolHighlight()
        {
            _btnRect.IsActive = (_annotTool == AnnotKind.Rect);
            _btnArrow.IsActive = (_annotTool == AnnotKind.Arrow);
            _btnPen.IsActive = (_annotTool == AnnotKind.Pen);
            _btnMosaic.IsActive = (_annotTool == AnnotKind.Mosaic);
            _btnText.IsActive = (_annotTool == AnnotKind.Text);
            if (_annotTool != AnnotKind.Mosaic && _showBrushCursor)
            {
                _showBrushCursor = false;
                Invalidate();
            }
            if (_annotOptsBar != null)
            {
                bool isMosaic = (_annotTool == AnnotKind.Mosaic);
                if (_sizeBtns != null)
                {
                    Color dotCol = isMosaic ? KimTheme.Ink2 : _annotColor;
                    for (int i = 0; i < _sizeBtns.Length; i++)
                    {
                        _sizeBtns[i].DotColor = dotCol;
                        _sizeBtns[i].Invalidate();
                    }
                }
                if (_annotOptsSep != null) _annotOptsSep.Visible = !isMosaic;
                if (_colorBtns != null)
                {
                    for (int i = 0; i < _colorBtns.Length; i++) _colorBtns[i].Visible = !isMosaic;
                }
                _annotOptsBar.Width = isMosaic ? _annotOptsCompactWidth : _annotOptsFullWidth;
                _annotOptsBar.Visible = (_annotTool != AnnotKind.None && _sel.Width >= 6 && _sel.Height >= 6);
                _annotOptsBar.Invalidate();
            }
        }

        private void ShowNoteBar()
        {
            CommitTextAnnot();
            _annotTool = AnnotKind.None;
            UpdateToolHighlight();
            if (_resultCard.Visible) HideResultCard();
            _noteBar.Visible = true;
            PositionBars();
            _noteInput.Focus();
        }

        private void PositionBars()
        {
            if (_sel.Width < 6 || _sel.Height < 6)
            {
                _toolbar.Visible = false;
                if (_annotOptsBar != null) _annotOptsBar.Visible = false;
                _noteBar.Visible = false;
                _resultCard.Visible = false;
                return;
            }
            _toolbar.Visible = true;
            bool showAnnotOpts = (_annotOptsBar != null && _annotTool != AnnotKind.None && !_noteBar.Visible && !_resultCard.Visible);
            if (_annotOptsBar != null) _annotOptsBar.Visible = showAnnotOpts;

            int pad = S(8);
            int gap = S(6);
            int extraH = _noteBar.Visible
                ? (_noteBar.Height + gap)
                : (_resultCard.Visible
                    ? (_resultCard.Height + gap)
                    : (showAnnotOpts ? (_annotOptsBar.Height + gap) : 0));

            int tx = Math.Max(pad, Math.Min(_sel.Right - _toolbar.Width, ClientSize.Width - _toolbar.Width - pad));
            int ty = _sel.Bottom + pad;
            bool above = false;
            if (ty + _toolbar.Height + extraH > ClientSize.Height - pad)
            {
                int tryAbove = _sel.Top - _toolbar.Height - pad;
                if (tryAbove >= pad)
                {
                    ty = tryAbove;
                    above = true;
                }
                else
                {
                    ty = Math.Max(pad, ClientSize.Height - _toolbar.Height - pad);
                }
            }
            _toolbar.Left = tx;
            _toolbar.Top = ty;
            _toolbar.BringToFront();

            if (showAnnotOpts)
            {
                int ox = Math.Max(pad, Math.Min(_toolbar.Left, ClientSize.Width - _annotOptsBar.Width - pad));
                int oy = above
                    ? Math.Max(pad, ty - _annotOptsBar.Height - gap)
                    : Math.Min(ClientSize.Height - _annotOptsBar.Height - pad, ty + _toolbar.Height + gap);
                _annotOptsBar.Left = ox;
                _annotOptsBar.Top = oy;
                _annotOptsBar.BringToFront();
            }

            if (_noteBar.Visible)
            {
                int nx = Math.Max(pad, Math.Min(_sel.Right - _noteBar.Width, ClientSize.Width - _noteBar.Width - pad));
                int ny = above
                    ? Math.Max(pad, ty - _noteBar.Height - gap)
                    : Math.Min(ClientSize.Height - _noteBar.Height - pad, ty + _toolbar.Height + gap);
                _noteBar.Left = nx;
                _noteBar.Top = ny;
                _noteBar.BringToFront();
            }

            if (_resultCard.Visible)
            {
                int rx = Math.Max(pad, Math.Min(_sel.Right - _resultCard.Width, ClientSize.Width - _resultCard.Width - pad));
                int ry = above
                    ? Math.Max(pad, ty - _resultCard.Height - gap)
                    : Math.Min(ClientSize.Height - _resultCard.Height - pad, ty + _toolbar.Height + gap);
                if (ry < pad) ry = pad;
                if (ry + _resultCard.Height > ClientSize.Height - pad)
                    ry = Math.Max(pad, ClientSize.Height - _resultCard.Height - pad);
                _resultCard.Left = rx;
                _resultCard.Top = ry;
                _resultCard.BringToFront();
            }
        }

        private void CancelCapture()
        {
            CancelTextAnnot();
            Result = new CaptureResult { Action = "cancel" };
            DialogResult = DialogResult.Cancel;
            Close();
        }

        private Bitmap RenderCroppedBitmap(Rectangle clip)
        {
            Bitmap cropped = new Bitmap(clip.Width, clip.Height, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(cropped))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.DrawImage(_screenBmp, new Rectangle(0, 0, clip.Width, clip.Height), clip, GraphicsUnit.Pixel);
                for (int i = 0; i < _annots.Count; i++)
                    AnnotRenderer.DrawShape(g, _annots[i], clip.X, clip.Y, GetMosaicBitmap);
            }
            return cropped;
        }

        private static string ResolveDefaultSaveDirectory()
        {
            if (!string.IsNullOrEmpty(HostWindow.LastSaveDir) && Directory.Exists(HostWindow.LastSaveDir))
                return HostWindow.LastSaveDir;
            try
            {
                string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                if (!string.IsNullOrEmpty(profile))
                {
                    string dl = Path.Combine(profile, "Downloads");
                    if (Directory.Exists(dl)) return dl;
                }
            }
            catch { }
            string pics = Environment.GetFolderPath(Environment.SpecialFolder.MyPictures);
            if (!string.IsNullOrEmpty(pics) && Directory.Exists(pics)) return pics;
            return Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        }

        private static void SaveBitmapByPath(Bitmap bmp, string targetPath)
        {
            string ext = (Path.GetExtension(targetPath) ?? "").ToLowerInvariant();
            if (ext == ".jpg" || ext == ".jpeg")
            {
                ImageCodecInfo jpegCodec = null;
                ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
                for (int i = 0; i < codecs.Length; i++)
                {
                    if (string.Equals(codecs[i].MimeType, "image/jpeg", StringComparison.OrdinalIgnoreCase))
                    {
                        jpegCodec = codecs[i];
                        break;
                    }
                }
                if (jpegCodec != null)
                {
                    using (EncoderParameters eps = new EncoderParameters(1))
                    {
                        eps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 92L);
                        bmp.Save(targetPath, jpegCodec, eps);
                    }
                    return;
                }
                bmp.Save(targetPath, ImageFormat.Jpeg);
                return;
            }
            bmp.Save(targetPath, ImageFormat.Png);
        }

        private void SaveCaptureToDisk()
        {
            CommitTextAnnot();
            Rectangle clip = Rectangle.Intersect(_sel, new Rectangle(0, 0, _screenBmp.Width, _screenBmp.Height));
            if (clip.Width < 4 || clip.Height < 4) return;

            bool prevToolbar = _toolbar.Visible;
            bool prevOpts = _annotOptsBar != null && _annotOptsBar.Visible;
            bool prevNote = _noteBar.Visible;
            bool prevRes = _resultCard.Visible;

            _toolbar.Visible = false;
            if (_annotOptsBar != null) _annotOptsBar.Visible = false;
            _noteBar.Visible = false;
            _resultCard.Visible = false;

            string chosenPath = "";
            TopMost = false;
            try
            {
                using (SaveFileDialog sfd = new SaveFileDialog())
                {
                    sfd.Title = "保存截图";
                    sfd.Filter = "PNG 图片 (*.png)|*.png|JPEG 图片 (*.jpg)|*.jpg";
                    sfd.DefaultExt = "png";
                    sfd.AddExtension = true;
                    sfd.OverwritePrompt = true;
                    sfd.InitialDirectory = ResolveDefaultSaveDirectory();
                    sfd.FileName = string.Format("KimOS_Screenshot_{0}.png", DateTime.Now.ToString("yyyyMMdd_HHmmss"));
                    if (sfd.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(sfd.FileName))
                    {
                        chosenPath = sfd.FileName;
                    }
                }
            }
            catch { }

            if (string.IsNullOrEmpty(chosenPath))
            {
                TopMost = true;
                Native.ForceForegroundTopMost(Handle, _virtualRect);
                Activate();
                _toolbar.Visible = prevToolbar;
                if (_annotOptsBar != null) _annotOptsBar.Visible = prevOpts;
                _noteBar.Visible = prevNote;
                _resultCard.Visible = prevRes;
                PositionBars();
                Invalidate();
                return;
            }

            try
            {
                string dir = Path.GetDirectoryName(chosenPath);
                if (!string.IsNullOrEmpty(dir))
                {
                    Directory.CreateDirectory(dir);
                    HostWindow.LastSaveDir = dir;
                }
                using (Bitmap cropped = RenderCroppedBitmap(clip))
                {
                    SaveBitmapByPath(cropped, chosenPath);
                }
                Result = new CaptureResult
                {
                    Action = "save",
                    FilePath = chosenPath,
                    SavedPath = chosenPath,
                    Width = clip.Width,
                    Height = clip.Height,
                    Note = "",
                    Copied = false
                };
                DialogResult = DialogResult.OK;
                Close();
            }
            catch (Exception ex)
            {
                Program.EmitJson(string.Format(
                    "{{\"type\":\"error\",\"message\":\"保存截图失败：{0}\"}}",
                    JsonMini.Escape(ex.Message)));
                try { MessageBox.Show(this, "保存截图失败：" + ex.Message, "保存失败", MessageBoxButtons.OK, MessageBoxIcon.Warning); } catch { }
                TopMost = true;
                Native.ForceForegroundTopMost(Handle, _virtualRect);
                Activate();
                _toolbar.Visible = prevToolbar;
                if (_annotOptsBar != null) _annotOptsBar.Visible = prevOpts;
                _noteBar.Visible = prevNote;
                _resultCard.Visible = prevRes;
                PositionBars();
                Invalidate();
            }
        }

        private void FinalizeCapture(string action, string note)
        {
            CommitTextAnnot();
            Rectangle clip = Rectangle.Intersect(_sel, new Rectangle(0, 0, _screenBmp.Width, _screenBmp.Height));
            if (clip.Width < 4 || clip.Height < 4)
            {
                CancelCapture();
                return;
            }
            Bitmap cropped = RenderCroppedBitmap(clip);
            try
            {
                bool copied = false;
                if (action == "copy" || _copyOnCollect)
                {
                    try
                    {
                        Clipboard.SetImage(cropped);
                        copied = true;
                    }
                    catch { }
                }

                Directory.CreateDirectory(_inboxDir);
                string fileName = string.Format("shot_{0}_{1}.png", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), Guid.NewGuid().ToString("N").Substring(0, 8));
                string fullPath = Path.Combine(_inboxDir, fileName);
                cropped.Save(fullPath, ImageFormat.Png);

                Result = new CaptureResult
                {
                    Action = action,
                    FilePath = fullPath,
                    SavedPath = "",
                    Width = clip.Width,
                    Height = clip.Height,
                    Note = note ?? "",
                    Copied = copied
                };
                DialogResult = DialogResult.OK;
                Close();
            }
            finally
            {
                cropped.Dispose();
            }
        }

        private Rectangle[] GetHandles(Rectangle r)
        {
            int s = S(8);
            int hs = s / 2;
            int mx = r.Left + r.Width / 2;
            int my = r.Top + r.Height / 2;
            return new Rectangle[]
            {
                new Rectangle(r.Left - hs, r.Top - hs, s, s),       // 0 TL
                new Rectangle(mx - hs, r.Top - hs, s, s),           // 1 T
                new Rectangle(r.Right - hs, r.Top - hs, s, s),      // 2 TR
                new Rectangle(r.Right - hs, my - hs, s, s),         // 3 R
                new Rectangle(r.Right - hs, r.Bottom - hs, s, s),   // 4 BR
                new Rectangle(mx - hs, r.Bottom - hs, s, s),        // 5 B
                new Rectangle(r.Left - hs, r.Bottom - hs, s, s),    // 6 BL
                new Rectangle(r.Left - hs, my - hs, s, s),          // 7 L
            };
        }

        private int HitTestHandle(Point p)
        {
            if (_sel.Width < 8 || _sel.Height < 8) return -1;
            Rectangle[] hs = GetHandles(_sel);
            int pad = S(4);
            for (int i = 0; i < hs.Length; i++)
            {
                Rectangle hit = Rectangle.Inflate(hs[i], pad, pad);
                if (hit.Contains(p)) return i;
            }
            return -1;
        }

        private bool IsAnyTextInputFocused()
        {
            return (_noteInput != null && _noteInput.Focused)
                || (_textAnnotInput != null && _textAnnotInput.Focused)
                || (_txtSrc != null && _txtSrc.Focused)
                || (_txtDst != null && _txtDst.Focused);
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Escape)
            {
                if (_textAnnotWrap != null && _textAnnotWrap.Visible)
                {
                    CancelTextAnnot();
                }
                else if (_resultCard.Visible)
                {
                    HideResultCard();
                }
                else if (_noteBar.Visible)
                {
                    _noteBar.Visible = false;
                    Focus();
                }
                else
                {
                    CancelCapture();
                }
                e.Handled = true;
                return;
            }
            if (e.Control && e.KeyCode == Keys.Z && _annots.Count > 0 && !IsAnyTextInputFocused())
            {
                _annots.RemoveAt(_annots.Count - 1);
                Invalidate();
                e.Handled = true;
                return;
            }
            if (e.Control && e.KeyCode == Keys.S && !IsAnyTextInputFocused() && _sel.Width >= 6 && _sel.Height >= 6)
            {
                SaveCaptureToDisk();
                e.Handled = true;
                return;
            }
            if (e.KeyCode == Keys.Tab && _sel.IsEmpty && !IsAnyTextInputFocused() && _hoverCandidates != null && _hoverCandidates.Count > 1)
            {
                StepHoverCandidate(e.Shift ? -1 : 1);
                e.Handled = true;
                return;
            }
            if (e.KeyCode == Keys.Enter && !IsAnyTextInputFocused() && _sel.Width >= 6 && _sel.Height >= 6)
            {
                ShowNoteBar();
                e.Handled = true;
                return;
            }
            base.OnKeyDown(e);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Right)
            {
                if (_textAnnotWrap != null && _textAnnotWrap.Visible)
                {
                    CancelTextAnnot();
                    return;
                }
                if (_resultCard.Visible)
                {
                    HideResultCard();
                    return;
                }
                if (_sel.Width > 0)
                {
                    _sel = Rectangle.Empty;
                    _annots.Clear();
                    _annotTool = AnnotKind.None;
                    UpdateToolHighlight();
                    _toolbar.Visible = false;
                    if (_annotOptsBar != null) _annotOptsBar.Visible = false;
                    _noteBar.Visible = false;
                    _resultCard.Visible = false;
                    UpdateHoverAt(e.Location, false);
                    Invalidate();
                }
                else
                {
                    CancelCapture();
                }
                return;
            }
            if (e.Button != MouseButtons.Left) return;

            if (_annotTool == AnnotKind.Text && _sel.Contains(e.Location))
            {
                BeginTextAnnotAt(e.Location);
                return;
            }

            if (_textAnnotWrap != null && _textAnnotWrap.Visible)
            {
                CommitTextAnnot();
            }

            if (_annotTool != AnnotKind.None && _sel.Contains(e.Location))
            {
                _drawingAnnot = true;
                bool isMosaic = (_annotTool == AnnotKind.Mosaic);
                _activeAnnot = new AnnotShape
                {
                    Kind = _annotTool,
                    Start = e.Location,
                    End = e.Location,
                    Color = _annotColor,
                    StrokeWidth = isMosaic ? (MosaicBrushWidths[_annotSizeIdx] * _scale) : StrokeWidths[_annotSizeIdx],
                    MosaicBlockSize = isMosaic ? (int)Math.Round(MosaicBlockSizes[_annotSizeIdx] * _scale) : 10,
                    Points = (_annotTool == AnnotKind.Pen || isMosaic) ? new List<Point> { e.Location } : null
                };
                Invalidate();
                return;
            }

            int h = HitTestHandle(e.Location);
            if (h >= 0)
            {
                _resizeHandle = h;
                _dragOrigin = e.Location;
                _dragStartRect = _sel;
                _toolbar.Visible = false;
                if (_annotOptsBar != null) _annotOptsBar.Visible = false;
                _noteBar.Visible = false;
                _resultCard.Visible = false;
                return;
            }

            if (_sel.Width > 0 && _sel.Contains(e.Location))
            {
                _draggingMove = true;
                _dragOrigin = e.Location;
                _dragStartRect = _sel;
                _toolbar.Visible = false;
                if (_annotOptsBar != null) _annotOptsBar.Visible = false;
                _noteBar.Visible = false;
                _resultCard.Visible = false;
                return;
            }

            _draggingNew = true;
            _dragOrigin = e.Location;
            _pendingSnapClick = _sel.IsEmpty && !_hoverRect.IsEmpty && _hoverRect.Contains(e.Location);
            _pendingSnapRect = _pendingSnapClick ? _hoverRect : Rectangle.Empty;
            _sel = new Rectangle(e.Location.X, e.Location.Y, 0, 0);
            _annots.Clear();
            _annotTool = AnnotKind.None;
            UpdateToolHighlight();
            _toolbar.Visible = false;
            if (_annotOptsBar != null) _annotOptsBar.Visible = false;
            _noteBar.Visible = false;
            _resultCard.Visible = false;
            Invalidate();
        }

        private Rectangle BrushCursorDirtyRect(Point center)
        {
            int r = (int)Math.Ceiling((MosaicBrushWidths[_annotSizeIdx] * _scale) / 2f) + 6;
            return new Rectangle(center.X - r, center.Y - r, r * 2, r * 2);
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            if (_showBrushCursor)
            {
                Rectangle oldDirty = BrushCursorDirtyRect(_brushCursorPos);
                _showBrushCursor = false;
                Invalidate(oldDirty);
            }
            base.OnMouseLeave(e);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            if (_drawingAnnot && _activeAnnot != null)
            {
                Point clamped = new Point(
                    Math.Max(_sel.Left, Math.Min(e.X, _sel.Right)),
                    Math.Max(_sel.Top, Math.Min(e.Y, _sel.Bottom)));
                _activeAnnot.End = clamped;
                if (_activeAnnot.Kind == AnnotKind.Mosaic)
                {
                    _brushCursorPos = clamped;
                    _showBrushCursor = true;
                }
                if ((_activeAnnot.Kind == AnnotKind.Pen || _activeAnnot.Kind == AnnotKind.Mosaic) && _activeAnnot.Points != null)
                {
                    Point last = _activeAnnot.Points[_activeAnnot.Points.Count - 1];
                    if (Math.Abs(clamped.X - last.X) >= 2 || Math.Abs(clamped.Y - last.Y) >= 2)
                        _activeAnnot.Points.Add(clamped);
                }
                Invalidate();
                return;
            }
            if (_draggingNew)
            {
                if (_pendingSnapClick)
                {
                    if (Math.Abs(e.X - _dragOrigin.X) < 5 && Math.Abs(e.Y - _dragOrigin.Y) < 5)
                        return;
                    _pendingSnapClick = false;
                    _pendingSnapRect = Rectangle.Empty;
                    _hoverRect = Rectangle.Empty;
                }
                _sel = AnnotRenderer.MakeRect(_dragOrigin, e.Location);
                Invalidate();
                return;
            }
            if (_draggingMove)
            {
                int dx = e.X - _dragOrigin.X;
                int dy = e.Y - _dragOrigin.Y;
                int nx = Math.Max(0, Math.Min(_dragStartRect.X + dx, ClientSize.Width - _dragStartRect.Width));
                int ny = Math.Max(0, Math.Min(_dragStartRect.Y + dy, ClientSize.Height - _dragStartRect.Height));
                _sel = new Rectangle(nx, ny, _dragStartRect.Width, _dragStartRect.Height);
                Invalidate();
                return;
            }
            if (_resizeHandle >= 0)
            {
                int l = _dragStartRect.Left;
                int t = _dragStartRect.Top;
                int r = _dragStartRect.Right;
                int b = _dragStartRect.Bottom;
                int dx = e.X - _dragOrigin.X;
                int dy = e.Y - _dragOrigin.Y;
                if (_resizeHandle == 0 || _resizeHandle == 6 || _resizeHandle == 7) l += dx;
                if (_resizeHandle == 2 || _resizeHandle == 3 || _resizeHandle == 4) r += dx;
                if (_resizeHandle == 0 || _resizeHandle == 1 || _resizeHandle == 2) t += dy;
                if (_resizeHandle == 4 || _resizeHandle == 5 || _resizeHandle == 6) b += dy;
                _sel = AnnotRenderer.MakeRect(new Point(l, t), new Point(r, b));
                Invalidate();
                return;
            }

            if (_annotTool != AnnotKind.None && _sel.Contains(e.Location))
            {
                Cursor = (_annotTool == AnnotKind.Text) ? Cursors.IBeam : Cursors.Cross;
                if (_annotTool == AnnotKind.Mosaic)
                {
                    Rectangle oldDirty = _showBrushCursor ? BrushCursorDirtyRect(_brushCursorPos) : Rectangle.Empty;
                    _brushCursorPos = e.Location;
                    _showBrushCursor = true;
                    Rectangle newDirty = BrushCursorDirtyRect(_brushCursorPos);
                    Invalidate(oldDirty.IsEmpty ? newDirty : Rectangle.Union(oldDirty, newDirty));
                }
                return;
            }
            if (_showBrushCursor)
            {
                Rectangle oldDirty = BrushCursorDirtyRect(_brushCursorPos);
                _showBrushCursor = false;
                Invalidate(oldDirty);
            }
            int h = HitTestHandle(e.Location);
            if (h == 0 || h == 4) Cursor = Cursors.SizeNWSE;
            else if (h == 2 || h == 6) Cursor = Cursors.SizeNESW;
            else if (h == 1 || h == 5) Cursor = Cursors.SizeNS;
            else if (h == 3 || h == 7) Cursor = Cursors.SizeWE;
            else if (_sel.Width > 0 && _sel.Contains(e.Location)) Cursor = Cursors.SizeAll;
            else
            {
                Cursor = Cursors.Cross;
                if (_sel.IsEmpty && (Math.Abs(e.X - _lastHoverPoint.X) >= 2 || Math.Abs(e.Y - _lastHoverPoint.Y) >= 2))
                {
                    UpdateHoverAt(e.Location, false);
                }
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            if (_drawingAnnot)
            {
                _drawingAnnot = false;
                if (_activeAnnot != null)
                {
                    _annots.Add(_activeAnnot);
                    _activeAnnot = null;
                }
                Invalidate();
                return;
            }
            bool wasSnapClick = _draggingNew && _pendingSnapClick && !_pendingSnapRect.IsEmpty;
            Rectangle snapRect = _pendingSnapRect;
            _pendingSnapClick = false;
            _pendingSnapRect = Rectangle.Empty;

            bool wasAdjusting = _draggingNew || _draggingMove || _resizeHandle >= 0;
            _draggingNew = false;
            _draggingMove = false;
            _resizeHandle = -1;
            if (wasSnapClick)
            {
                _sel = snapRect;
                _hoverRect = Rectangle.Empty;
                PositionBars();
                Invalidate();
                return;
            }
            if (wasAdjusting)
            {
                if (_sel.Width >= 8 && _sel.Height >= 8)
                {
                    _hoverRect = Rectangle.Empty;
                    PositionBars();
                }
                else
                {
                    _sel = Rectangle.Empty;
                    UpdateHoverAt(e.Location, false);
                }
                Invalidate();
            }
        }

        protected override void OnMouseDoubleClick(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left && _annotTool == AnnotKind.None && !_resultCard.Visible && _sel.Width >= 8 && _sel.Height >= 8 && _sel.Contains(e.Location))
            {
                FinalizeCapture("copy", "");
            }
        }

        public void DrawDesktopLayer(Graphics g)
        {
            g.DrawImageUnscaled(_screenBmp, 0, 0);
            Rectangle activeRect = (_sel.Width > 0 && _sel.Height > 0)
                ? _sel
                : (_pendingSnapClick && !_pendingSnapRect.IsEmpty ? _pendingSnapRect : _hoverRect);
            // 中性纯黑遮罩（无蓝灰偏色）
            using (SolidBrush scrim = new SolidBrush(Color.FromArgb(115, 0, 0, 0)))
            {
                if (activeRect.Width > 0 && activeRect.Height > 0)
                {
                    using (Region dim = new Region(new Rectangle(0, 0, ClientSize.Width, ClientSize.Height)))
                    {
                        dim.Exclude(activeRect);
                        g.FillRegion(scrim, dim);
                    }
                }
                else
                {
                    g.FillRectangle(scrim, 0, 0, ClientSize.Width, ClientSize.Height);
                }
            }
        }

        protected override void OnPaintBackground(PaintEventArgs e)
        {
            DrawDesktopLayer(e.Graphics);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            bool hasSelection = _sel.Width > 0 && _sel.Height > 0;
            Rectangle boxRect = hasSelection
                ? _sel
                : (_pendingSnapClick && !_pendingSnapRect.IsEmpty ? _pendingSnapRect : _hoverRect);
            if (boxRect.Width <= 0 || boxRect.Height <= 0) return;

            if (hasSelection)
            {
                GraphicsState saved = g.Save();
                g.SetClip(_sel);
                for (int i = 0; i < _annots.Count; i++)
                    AnnotRenderer.DrawShape(g, _annots[i], 0, 0, GetMosaicBitmap);
                if (_activeAnnot != null)
                    AnnotRenderer.DrawShape(g, _activeAnnot, 0, 0, GetMosaicBitmap);
                if (_annotTool == AnnotKind.Mosaic && _showBrushCursor && _sel.Contains(_brushCursorPos))
                {
                    float diam = MosaicBrushWidths[_annotSizeIdx] * _scale;
                    RectangleF outer = new RectangleF(_brushCursorPos.X - diam / 2f, _brushCursorPos.Y - diam / 2f, diam, diam);
                    RectangleF inner = RectangleF.Inflate(outer, -1.0f, -1.0f);
                    using (Pen darkRing = new Pen(Color.FromArgb(155, 0, 0, 0), 1.6f))
                    using (Pen lightRing = new Pen(Color.FromArgb(235, 255, 255, 255), 1.2f))
                    {
                        g.DrawEllipse(darkRing, outer);
                        if (inner.Width > 2f && inner.Height > 2f)
                            g.DrawEllipse(lightRing, inner);
                    }
                }
                g.Restore(saved);
            }

            using (Pen border = new Pen(KimTheme.BrandBlue, Math.Max(1.6f, (hasSelection ? 1.8f : 2.0f) * _scale)))
            {
                g.DrawRectangle(border, boxRect);
            }

            if (hasSelection)
            {
                Rectangle[] hs = GetHandles(_sel);
                using (SolidBrush hFill = new SolidBrush(Color.White))
                using (Pen hEdge = new Pen(KimTheme.BrandBlue, Math.Max(1.5f, 1.5f * _scale)))
                {
                    for (int i = 0; i < hs.Length; i++)
                    {
                        g.FillEllipse(hFill, hs[i]);
                        g.DrawEllipse(hEdge, hs[i]);
                    }
                }
            }

            string dimText = string.Format("{0} × {1}", boxRect.Width, boxRect.Height);
            using (Font f = new Font("Segoe UI", 8.4f, FontStyle.Bold))
            {
                SizeF sz = g.MeasureString(dimText, f);
                int bw = (int)Math.Ceiling(sz.Width) + S(16);
                int bh = (int)Math.Ceiling(sz.Height) + S(6);
                int bx = boxRect.Left;
                int by = boxRect.Top - bh - S(8);
                if (by < S(6)) by = boxRect.Top + S(8);
                UiDraw.FillAndDrawRoundedRect(
                    g,
                    new RectangleF(bx, by, bw, bh),
                    bh / 2f,
                    KimTheme.DimBadgeBg,
                    KimTheme.DimBadgeBorder,
                    1f);
                using (SolidBrush fg = new SolidBrush(Color.White))
                    g.DrawString(dimText, f, fg, bx + S(8), by + S(3));
            }
        }
    }

    internal sealed class HostWindow : Form
    {
        public static string LastSaveDir = "";
        private const int HOTKEY_ID = 0x5101;
        private bool _hotkeyRegistered = false;
        private string _currentHotkey = "Alt+A";
        private HotkeySpec _activeSpec = null;
        private string _inboxDir = Path.GetTempPath();
        private bool _copyOnCollect = true;
        private bool _darkTheme = false;
        private bool _capturing = false;
        private long _lastTriggerTicks = 0;
        private CaptureOverlayForm _activeOverlay = null;

        private IntPtr _kbdHook = IntPtr.Zero;
        private Native.LowLevelKeyboardProc _kbdProcRef;

        public HostWindow()
        {
            ShowInTaskbar = false;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-32000, -32000);
            Size = new Size(1, 1);
            _kbdProcRef = new Native.LowLevelKeyboardProc(KeyboardHookCallback);
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= Native.WS_EX_TOOLWINDOW | Native.WS_EX_NOACTIVATE;
                return cp;
            }
        }

        public void EnsureKeyboardHookInstalled()
        {
            if (_kbdHook != IntPtr.Zero) return;
            try
            {
                IntPtr hMod = IntPtr.Zero;
                using (Process cur = Process.GetCurrentProcess())
                using (ProcessModule mod = cur.MainModule)
                {
                    if (mod != null) hMod = Native.GetModuleHandle(mod.ModuleName);
                }
                _kbdHook = Native.SetWindowsHookEx(Native.WH_KEYBOARD_LL, _kbdProcRef, hMod, 0);
            }
            catch
            {
                _kbdHook = IntPtr.Zero;
            }
        }

        public void UninstallKeyboardHook()
        {
            if (_kbdHook != IntPtr.Zero)
            {
                try { Native.UnhookWindowsHookEx(_kbdHook); } catch { }
                _kbdHook = IntPtr.Zero;
            }
        }

        public static bool MatchesHotkey(HotkeySpec spec, uint vkCode, bool altDown, bool ctrlDown, bool shiftDown, bool winDown)
        {
            if (spec == null || vkCode != spec.Vk) return false;
            bool wantAlt = (spec.Modifiers & Native.MOD_ALT) != 0;
            bool wantCtrl = (spec.Modifiers & Native.MOD_CONTROL) != 0;
            bool wantShift = (spec.Modifiers & Native.MOD_SHIFT) != 0;
            bool wantWin = (spec.Modifiers & Native.MOD_WIN) != 0;
            return altDown == wantAlt && ctrlDown == wantCtrl && shiftDown == wantShift && winDown == wantWin;
        }

        private IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && _activeSpec != null && !_capturing)
            {
                int msg = wParam.ToInt32();
                if (msg == Native.WM_KEYDOWN || msg == Native.WM_SYSKEYDOWN)
                {
                    Native.KBDLLHOOKSTRUCT info = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                    if (info.vkCode == _activeSpec.Vk)
                    {
                        bool altDown = ((info.flags & Native.LLKHF_ALTDOWN) != 0) || ((Native.GetAsyncKeyState(Native.VK_MENU) & 0x8000) != 0);
                        bool ctrlDown = (Native.GetAsyncKeyState(Native.VK_CONTROL) & 0x8000) != 0;
                        bool shiftDown = (Native.GetAsyncKeyState(Native.VK_SHIFT) & 0x8000) != 0;
                        bool winDown = (((Native.GetAsyncKeyState(Native.VK_LWIN) | Native.GetAsyncKeyState(Native.VK_RWIN)) & 0x8000) != 0);
                        if (MatchesHotkey(_activeSpec, info.vkCode, altDown, ctrlDown, shiftDown, winDown))
                        {
                            ScheduleCaptureFromHotkey();
                            return (IntPtr)1;
                        }
                    }
                }
            }
            return Native.CallNextHookEx(_kbdHook, nCode, wParam, lParam);
        }

        private void ScheduleCaptureFromHotkey()
        {
            long nowMs = Stopwatch.GetTimestamp() * 1000L / Stopwatch.Frequency;
            if (_capturing || (nowMs - _lastTriggerTicks) < 350) return;
            _lastTriggerTicks = nowMs;
            try { BeginInvoke((MethodInvoker)delegate { TriggerCapture(); }); } catch { }
        }

        public void ApplyTheme(string theme)
        {
            _darkTheme = string.Equals(theme, "dark", StringComparison.OrdinalIgnoreCase);
            KimTheme.SetDark(_darkTheme);
        }

        public void ApplyConfig(string hotkey, string inboxDir, bool copyOnCollect, string theme)
        {
            if (!string.IsNullOrEmpty(inboxDir)) _inboxDir = inboxDir;
            _copyOnCollect = copyOnCollect;
            if (!string.IsNullOrEmpty(theme)) ApplyTheme(theme);
            if (!string.IsNullOrEmpty(hotkey)) _currentHotkey = hotkey;

            UnregisterCurrentHotkey();
            _activeSpec = null;

            HotkeySpec spec;
            string parseErr;
            if (!HotkeySpec.TryParse(_currentHotkey, out spec, out parseErr))
            {
                Program.EmitJson(string.Format(
                    "{{\"type\":\"hotkeyStatus\",\"registered\":false,\"hotkey\":\"{0}\",\"conflict\":false,\"error\":\"{1}\"}}",
                    JsonMini.Escape(_currentHotkey),
                    JsonMini.Escape(parseErr)));
                return;
            }

            _currentHotkey = spec.Normalized;
            _activeSpec = spec;
            EnsureKeyboardHookInstalled();

            bool regOk = Native.RegisterHotKey(Handle, HOTKEY_ID, spec.Modifiers | Native.MOD_NOREPEAT, spec.Vk);
            _hotkeyRegistered = regOk;
            bool hookOk = (_kbdHook != IntPtr.Zero);

            if (hookOk || regOk)
            {
                Program.EmitJson(string.Format(
                    "{{\"type\":\"hotkeyStatus\",\"registered\":true,\"hotkey\":\"{0}\",\"conflict\":false,\"error\":\"\"}}",
                    JsonMini.Escape(_currentHotkey)));
            }
            else
            {
                int errCode = Marshal.GetLastWin32Error();
                bool conflict = (errCode == Native.ERROR_HOTKEY_ALREADY_REGISTERED);
                string msg = conflict
                    ? string.Format("热键 {0} 已被其他程序占用，请更换热键", _currentHotkey)
                    : string.Format("注册全局热键 {0} 失败（Win32 错误 {1}）", _currentHotkey, errCode);
                Program.EmitJson(string.Format(
                    "{{\"type\":\"hotkeyStatus\",\"registered\":false,\"hotkey\":\"{0}\",\"conflict\":{1},\"error\":\"{2}\"}}",
                    JsonMini.Escape(_currentHotkey),
                    conflict ? "true" : "false",
                    JsonMini.Escape(msg)));
            }
        }

        public void UnregisterCurrentHotkey()
        {
            if (_hotkeyRegistered)
            {
                try { Native.UnregisterHotKey(Handle, HOTKEY_ID); } catch { }
                _hotkeyRegistered = false;
            }
        }

        public void TriggerCapture()
        {
            if (_capturing) return;
            _capturing = true;
            try
            {
                Rectangle vr = Native.GetVirtualScreenRect();
                SnapSnapshot snap = RegionSnapEngine.CaptureSync(vr);
                Point initCurScreen = Cursor.Position;
                Point initCurClient = new Point(initCurScreen.X - vr.Left, initCurScreen.Y - vr.Top);
                using (Bitmap screenBmp = new Bitmap(vr.Width, vr.Height, PixelFormat.Format32bppArgb))
                {
                    using (Graphics g = Graphics.FromImage(screenBmp))
                    {
                        g.CopyFromScreen(vr.Left, vr.Top, 0, 0, vr.Size, CopyPixelOperation.SourceCopy);
                    }
                    KimTheme.SetDark(_darkTheme);
                    using (CaptureOverlayForm overlay = new CaptureOverlayForm(screenBmp, vr, snap, _inboxDir, _copyOnCollect))
                    {
                        _activeOverlay = overlay;
                        RegionSnapEngine.StartAsyncElementScan(snap, vr, initCurClient, delegate()
                        {
                            try
                            {
                                if (!overlay.IsDisposed && overlay.IsHandleCreated)
                                {
                                    overlay.BeginInvoke((MethodInvoker)delegate { overlay.RefreshHoverFromCursor(); });
                                }
                            }
                            catch { }
                        });
                        try
                        {
                            overlay.ShowDialog();
                        }
                        finally
                        {
                            snap.Cancelled = true;
                            _activeOverlay = null;
                        }
                        CaptureResult res = overlay.Result;
                        if (res != null && res.Action != "cancel" && !string.IsNullOrEmpty(res.FilePath))
                        {
                            Program.EmitJson(string.Format(
                                "{{\"type\":\"captured\",\"action\":\"{0}\",\"file\":\"{1}\",\"savedPath\":\"{2}\",\"width\":{3},\"height\":{4},\"note\":\"{5}\",\"copied\":{6}}}",
                                JsonMini.Escape(res.Action),
                                JsonMini.Escape(res.FilePath),
                                JsonMini.Escape(res.SavedPath ?? ""),
                                res.Width,
                                res.Height,
                                JsonMini.Escape(res.Note),
                                res.Copied ? "true" : "false"));
                        }
                        else
                        {
                            Program.EmitJson("{\"type\":\"cancelled\"}");
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                Program.EmitJson(string.Format(
                    "{{\"type\":\"error\",\"message\":\"{0}\"}}",
                    JsonMini.Escape(ex.Message)));
            }
            finally
            {
                _capturing = false;
            }
        }

        public void DispatchOcrPartial(string reqId, string text, string targetLang)
        {
            CaptureOverlayForm ov = _activeOverlay;
            if (ov != null && !ov.IsDisposed)
            {
                try { ov.ApplyOcrPartial(reqId, text, targetLang); } catch { }
            }
        }

        public void DispatchOcrResult(string reqId, bool ok, string text, string translated, string targetLang, string error, string translateError)
        {
            CaptureOverlayForm ov = _activeOverlay;
            if (ov != null && !ov.IsDisposed)
            {
                try { ov.ApplyOcrResult(reqId, ok, text, translated, targetLang, error, translateError); } catch { }
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == Native.WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID)
            {
                ScheduleCaptureFromHotkey();
                return;
            }
            base.WndProc(ref m);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                UninstallKeyboardHook();
                UnregisterCurrentHotkey();
            }
            base.Dispose(disposing);
        }
    }

    internal static class Program
    {
        private static readonly object StdoutLock = new object();
        private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);
        private static StreamWriter _stdout;
        private static StreamWriter _stderr;

        private static StreamWriter GetStdout()
        {
            if (_stdout == null)
                _stdout = new StreamWriter(Console.OpenStandardOutput(), Utf8NoBom) { AutoFlush = true };
            return _stdout;
        }

        private static StreamWriter GetStderr()
        {
            if (_stderr == null)
                _stderr = new StreamWriter(Console.OpenStandardError(), Utf8NoBom) { AutoFlush = true };
            return _stderr;
        }

        public static void EmitJson(string line)
        {
            lock (StdoutLock)
            {
                try
                {
                    GetStdout().WriteLine(line);
                }
                catch { }
            }
        }

        private static int RunSelfTest()
        {
            int passed = 0;

            // 1) Hotkey parser + matcher tests
            HotkeySpec sp;
            string err;
            if (!HotkeySpec.TryParse("alt+a", out sp, out err) || sp.Normalized != "Alt+A" || sp.Modifiers != Native.MOD_ALT || sp.Vk != (uint)'A')
                throw new Exception("Alt+A hotkey parse failed");
            if (!HostWindow.MatchesHotkey(sp, (uint)'A', true, false, false, false))
                throw new Exception("Alt+A matcher should match Alt+A");
            if (HostWindow.MatchesHotkey(sp, (uint)'A', true, true, false, false))
                throw new Exception("Alt+A matcher must reject Ctrl+Alt+A");
            if (!HotkeySpec.TryParse("Ctrl+Shift+S", out sp, out err) || sp.Normalized != "Ctrl+Shift+S")
                throw new Exception("Ctrl+Shift+S hotkey parse failed");
            if (HotkeySpec.TryParse("A", out sp, out err))
                throw new Exception("bare key A must be rejected");
            passed++;

            // 2) Virtual screen bounds test
            Rectangle vr = Native.GetVirtualScreenRect();
            if (vr.Width <= 0 || vr.Height <= 0)
                throw new Exception("virtual screen rect invalid");
            passed++;

            // 3) Annotation (including Mosaic pixelation) & all 12 Kim OS vector toolbar icons + PNG encoding test
            using (Bitmap srcPattern = new Bitmap(420, 120, PixelFormat.Format32bppArgb))
            using (Bitmap bmp = new Bitmap(420, 120, PixelFormat.Format32bppArgb))
            using (Graphics g = Graphics.FromImage(bmp))
            using (MemoryStream ms = new MemoryStream())
            {
                using (Graphics gp = Graphics.FromImage(srcPattern))
                {
                    gp.Clear(Color.White);
                    using (SolidBrush brDark = new SolidBrush(Color.FromArgb(15, 23, 42)))
                        gp.FillRectangle(brDark, 230, 10, 40, 40);
                }
                using (Bitmap mosaicBmp = AnnotRenderer.BuildMosaicBitmap(srcPattern, 8))
                {
                    g.Clear(Color.White);
                    AnnotRenderer.DrawShape(g, new AnnotShape { Kind = AnnotKind.Rect, Start = new Point(10, 10), End = new Point(60, 50), StrokeWidth = 2f, Color = Color.Red }, 0, 0);
                    AnnotRenderer.DrawShape(g, new AnnotShape { Kind = AnnotKind.Arrow, Start = new Point(70, 60), End = new Point(110, 20), StrokeWidth = 6f, Color = Color.Blue }, 0, 0);
                    AnnotRenderer.DrawShape(g, new AnnotShape { Kind = AnnotKind.Pen, Points = new List<Point> { new Point(120, 20), new Point(140, 35), new Point(165, 18) }, StrokeWidth = 4f, Color = Color.Green }, 0, 0);
                    AnnotRenderer.DrawShape(g, new AnnotShape { Kind = AnnotKind.Mosaic, Points = new List<Point> { new Point(235, 20), new Point(265, 42) }, StrokeWidth = 20f, MosaicBlockSize = 8 }, 0, 0, delegate(int bs) { return mosaicBmp; });
                    AnnotRenderer.DrawShape(g, new AnnotShape { Kind = AnnotKind.Text, Start = new Point(290, 15), Text = "Hello 标注", FontSize = 18f, Color = Color.Black }, 0, 0);
                    Color mPix = bmp.GetPixel(248, 30);
                    if (mPix.R > 240 && mPix.G > 240 && mPix.B > 240)
                        throw new Exception("Mosaic brush stroke did not paint pixelated source region");
                }
                ToolIconKind[] icons = new ToolIconKind[]
                {
                    ToolIconKind.Rect, ToolIconKind.Arrow, ToolIconKind.Pen, ToolIconKind.Mosaic, ToolIconKind.Text, ToolIconKind.Undo,
                    ToolIconKind.Ocr, ToolIconKind.Translate,
                    ToolIconKind.Save, ToolIconKind.CollectStar, ToolIconKind.CancelX, ToolIconKind.CopyCheck
                };
                KimTheme.SetDark(false);
                if (KimTheme.IsDark || KimTheme.Surface.ToArgb() != Color.White.ToArgb())
                    throw new Exception("KimTheme light mode reset failed");
                for (int i = 0; i < icons.Length; i++)
                    UiDraw.DrawToolIcon(g, icons[i], new RectangleF(8 + i * 33, 62, 30, 30), i == 0, i == 1, 1.0f);
                KimTheme.SetDark(true);
                if (!KimTheme.IsDark || KimTheme.Surface.R != 17 || KimTheme.Surface.G != 17 || KimTheme.Surface.B != 17)
                    throw new Exception("KimTheme dark mode switch failed");
                using (SolidBrush darkStrip = new SolidBrush(KimTheme.Surface))
                    g.FillRectangle(darkStrip, 4, 92, 412, 28);
                for (int i = 0; i < icons.Length; i++)
                    UiDraw.DrawToolIcon(g, icons[i], new RectangleF(8 + i * 33, 92, 30, 26), i == 0, i == 1, 1.0f);
                KimTheme.SetDark(false);
                bmp.Save(ms, ImageFormat.Png);
                byte[] bytes = ms.ToArray();
                if (bytes.Length < 100 || bytes[0] != 0x89 || bytes[1] != 0x50 || bytes[2] != 0x4E || bytes[3] != 0x47)
                    throw new Exception("PNG encode header invalid");
            }
            using (SingleLinePlainRichEdit probeEdit = new SingleLinePlainRichEdit())
            {
                if (probeEdit.Multiline || probeEdit.WordWrap)
                    throw new Exception("SingleLinePlainRichEdit must stay single-line without word wrap");
            }
            passed++;

            // 4) JSON round-trip test (including ocr_result payload)
            string rawNote = "中文备注 \"带引号\" \\ 换行\n完成";
            string jsonLine = "{\"type\":\"ocr_result\",\"reqId\":\"ocr_1\",\"ok\":true,\"text\":\"" + JsonMini.Escape(rawNote) + "\",\"translated\":\"Done\"}";
            Dictionary<string, string> parsed = JsonMini.ParseFlatObject(jsonLine);
            if (!parsed.ContainsKey("text") || parsed["text"] != rawNote || parsed["translated"] != "Done")
                throw new Exception("JSON round-trip mismatch");
            passed++;

            // 5) Smart window/region snap snapshot + hit-test
            SnapSnapshot snap = RegionSnapEngine.CaptureSync(vr);
            if (snap == null || snap.Monitors.Count < 1)
                throw new Exception("region snap monitor capture failed");
            List<Rectangle> hits = RegionSnapEngine.HitTestCandidates(snap, new Point(Math.Max(1, vr.Width / 2), Math.Max(1, vr.Height / 2)));
            if (hits == null || hits.Count < 1)
                throw new Exception("region snap hit-test returned no fallback monitor rect");
            passed++;

            EmitJson(string.Format(
                "{{\"ok\":true,\"tests\":{0},\"virtualW\":{1},\"virtualH\":{2}}}",
                passed, vr.Width, vr.Height));
            return 0;
        }

        [STAThread]
        public static int Main(string[] args)
        {
            Native.EnableDpiAwareness();

            if (args != null && args.Length > 0 && args[0] == "--self-test")
            {
                try { return RunSelfTest(); }
                catch (Exception ex)
                {
                    try { GetStderr().WriteLine(ex.Message); } catch { }
                    return 1;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            HostWindow host = new HostWindow();
            IntPtr h = host.Handle;
            if (h == IntPtr.Zero) throw new InvalidOperationException("Failed to create message window");
            host.EnsureKeyboardHookInstalled();

            Thread stdinThread = new Thread(delegate()
            {
                try
                {
                    using (StreamReader sr = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
                    {
                        string line;
                        while ((line = sr.ReadLine()) != null)
                        {
                            line = line.Trim();
                            if (string.IsNullOrEmpty(line)) continue;
                            Dictionary<string, string> msg = JsonMini.ParseFlatObject(line);
                            string type = msg.ContainsKey("type") ? msg["type"] : "";
                            if (type == "config")
                            {
                                string hk = msg.ContainsKey("hotkey") ? msg["hotkey"] : "Alt+A";
                                string dir = msg.ContainsKey("inboxDir") ? msg["inboxDir"] : "";
                                bool copyCol = !msg.ContainsKey("copyToClipboardOnCollect") || msg["copyToClipboardOnCollect"] != "false";
                                string th = msg.ContainsKey("theme") ? msg["theme"] : "";
                                try { host.BeginInvoke((MethodInvoker)delegate { host.ApplyConfig(hk, dir, copyCol, th); }); } catch { }
                            }
                            else if (type == "theme")
                            {
                                string th = msg.ContainsKey("theme") ? msg["theme"] : "light";
                                try { host.BeginInvoke((MethodInvoker)delegate { host.ApplyTheme(th); }); } catch { }
                            }
                            else if (type == "trigger")
                            {
                                try { host.BeginInvoke((MethodInvoker)delegate { host.TriggerCapture(); }); } catch { }
                            }
                            else if (type == "ocr_partial")
                            {
                                string reqId = msg.ContainsKey("reqId") ? msg["reqId"] : "";
                                string txt = msg.ContainsKey("text") ? msg["text"] : "";
                                string tl = msg.ContainsKey("targetLang") ? msg["targetLang"] : "";
                                try { host.BeginInvoke((MethodInvoker)delegate { host.DispatchOcrPartial(reqId, txt, tl); }); } catch { }
                            }
                            else if (type == "ocr_result")
                            {
                                string reqId = msg.ContainsKey("reqId") ? msg["reqId"] : "";
                                bool ok = msg.ContainsKey("ok") && msg["ok"] == "true";
                                string txt = msg.ContainsKey("text") ? msg["text"] : "";
                                string tr = msg.ContainsKey("translated") ? msg["translated"] : "";
                                string tl = msg.ContainsKey("targetLang") ? msg["targetLang"] : "";
                                string er = msg.ContainsKey("error") ? msg["error"] : "";
                                string tre = msg.ContainsKey("translateError") ? msg["translateError"] : "";
                                try { host.BeginInvoke((MethodInvoker)delegate { host.DispatchOcrResult(reqId, ok, txt, tr, tl, er, tre); }); } catch { }
                            }
                            else if (type == "shutdown")
                            {
                                try { host.BeginInvoke((MethodInvoker)delegate { Application.ExitThread(); }); } catch { }
                                break;
                            }
                        }
                    }
                }
                catch { }
                try { host.BeginInvoke((MethodInvoker)delegate { Application.ExitThread(); }); } catch { }
            });
            stdinThread.IsBackground = true;
            stdinThread.Start();

            Program.EmitJson(string.Format(
                "{{\"type\":\"ready\",\"pid\":{0}}}",
                Process.GetCurrentProcess().Id));

            Application.Run();
            try { host.Dispose(); } catch { }
            return 0;
        }
    }
}
