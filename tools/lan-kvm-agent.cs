// Kim OS LAN KVM Native Agent (Win32 WH_MOUSE_LL / WH_KEYBOARD_LL + SendInput + Clipboard + AES-256/HMAC-SHA256)
// Strictly C# 5.0 compatible with built-in .NET Framework 4.x csc.exe (zero third-party dependencies).
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace AgyLanKvm
{
    internal static class Native
    {
        public const int WH_KEYBOARD_LL = 13;
        public const int WH_MOUSE_LL = 14;

        public const int WM_MOUSEMOVE = 0x0200;
        public const int WM_LBUTTONDOWN = 0x0201;
        public const int WM_LBUTTONUP = 0x0202;
        public const int WM_RBUTTONDOWN = 0x0204;
        public const int WM_RBUTTONUP = 0x0205;
        public const int WM_MBUTTONDOWN = 0x0207;
        public const int WM_MBUTTONUP = 0x0208;
        public const int WM_MOUSEWHEEL = 0x020A;
        public const int WM_XBUTTONDOWN = 0x020B;
        public const int WM_XBUTTONUP = 0x020C;
        public const int WM_MOUSEHWHEEL = 0x020E;

        public const int WM_KEYDOWN = 0x0100;
        public const int WM_KEYUP = 0x0101;
        public const int WM_SYSKEYDOWN = 0x0104;
        public const int WM_SYSKEYUP = 0x0105;

        public const int WM_CLIPBOARDUPDATE = 0x031D;

        public const uint LLKHF_EXTENDED = 0x01;
        public const uint LLKHF_INJECTED = 0x10;
        public const uint LLMHF_INJECTED = 0x01;

        public const int SM_CXSCREEN = 0;
        public const int SM_CYSCREEN = 1;
        public const int SM_XVIRTUALSCREEN = 76;
        public const int SM_YVIRTUALSCREEN = 77;
        public const int SM_CXVIRTUALSCREEN = 78;
        public const int SM_CYVIRTUALSCREEN = 79;

        public const int SW_SHOWNOACTIVATE = 4;
        public const int SW_HIDE = 0;

        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int WS_EX_TOPMOST = 0x00000008;
        public const int WS_EX_NOACTIVATE = 0x08000000;

        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;

        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_XDOWN = 0x0080;
        public const uint MOUSEEVENTF_XUP = 0x0100;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_HWHEEL = 0x1000;
        public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_KEYUP = 0x0002;

        public static readonly IntPtr INJECTED_MAGIC = new IntPtr(0x4147594B); // "AGYK"
        public static readonly int INPUT_SIZE = Marshal.SizeOf(typeof(INPUT));

        public delegate IntPtr LowLevelHookProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int x;
            public int y;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MSLLHOOKSTRUCT
        {
            public POINT pt;
            public uint mouseData;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT
        {
            public uint type;
            public InputUnion U;
        }

        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion
        {
            [FieldOffset(0)]
            public MOUSEINPUT mi;
            [FieldOffset(0)]
            public KEYBDINPUT ki;
            [FieldOffset(0)]
            public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelHookProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll")]
        public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        public static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetCursorPos(int X, int Y);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        public static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool AddClipboardFormatListener(IntPtr hwnd);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool RemoveClipboardFormatListener(IntPtr hwnd);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool DestroyIcon(IntPtr handle);

        [DllImport("winmm.dll", EntryPoint = "timeBeginPeriod")]
        public static extern uint TimeBeginPeriod(uint uMilliseconds);

        [DllImport("winmm.dll", EntryPoint = "timeEndPeriod")]
        public static extern uint TimeEndPeriod(uint uMilliseconds);

        [DllImport("iphlpapi.dll", ExactSpelling = true)]
        public static extern int GetIpNetTable(IntPtr pIpNetTable, ref int pdwSize, bool bOrder);

        [DllImport("iphlpapi.dll", ExactSpelling = true)]
        public static extern int GetTcpTable(IntPtr pTcpTable, ref int pdwSize, bool bOrder);

        public static void EnableDpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (IntPtr)(-4)
                SetProcessDpiAwarenessContext(new IntPtr(-4));
                return;
            }
            catch { }
            try
            {
                SetProcessDPIAware();
            }
            catch { }
        }

        public static Rectangle GetVirtualBounds()
        {
            int x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int w = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            int h = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if (w <= 0) w = Screen.PrimaryScreen.Bounds.Width;
            if (h <= 0) h = Screen.PrimaryScreen.Bounds.Height;
            return new Rectangle(x, y, w, h);
        }

        public static void GetPrimaryCenter(Rectangle vb, out int cx, out int cy)
        {
            int pw = GetSystemMetrics(SM_CXSCREEN);
            int ph = GetSystemMetrics(SM_CYSCREEN);
            if (pw >= 320 && ph >= 240)
            {
                cx = pw / 2;
                cy = ph / 2;
            }
            else
            {
                cx = vb.Left + vb.Width / 2;
                cy = vb.Top + vb.Height / 2;
            }
            // Clamp strictly inside virtual bounds with margin from every edge
            int marginX = Math.Min(64, Math.Max(8, vb.Width / 4));
            int marginY = Math.Min(64, Math.Max(8, vb.Height / 4));
            if (cx < vb.Left + marginX) cx = vb.Left + marginX;
            if (cx > vb.Right - 1 - marginX) cx = vb.Right - 1 - marginX;
            if (cy < vb.Top + marginY) cy = vb.Top + marginY;
            if (cy > vb.Bottom - 1 - marginY) cy = vb.Bottom - 1 - marginY;
        }

        public static bool IsKeyDown(int vk)
        {
            return (GetAsyncKeyState(vk) & 0x8000) != 0;
        }
    }

    internal static class MiniJson
    {
        public static string Escape(string s)
        {
            if (s == null) return "";
            StringBuilder sb = new StringBuilder(s.Length + 8);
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
                            sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else
                            sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }

        public static string Serialize(object obj)
        {
            StringBuilder sb = new StringBuilder();
            WriteVal(sb, obj);
            return sb.ToString();
        }

        private static void WriteVal(StringBuilder sb, object obj)
        {
            if (obj == null) { sb.Append("null"); return; }
            if (obj is bool) { sb.Append(((bool)obj) ? "true" : "false"); return; }
            if (obj is string) { sb.Append('"').Append(Escape((string)obj)).Append('"'); return; }
            if (obj is int || obj is long || obj is uint || obj is ulong || obj is short || obj is byte)
            {
                sb.Append(Convert.ToString(obj, System.Globalization.CultureInfo.InvariantCulture));
                return;
            }
            if (obj is double || obj is float || obj is decimal)
            {
                sb.Append(Convert.ToString(obj, System.Globalization.CultureInfo.InvariantCulture));
                return;
            }
            IDictionary<string, object> dict = obj as IDictionary<string, object>;
            if (dict != null)
            {
                sb.Append('{');
                bool first = true;
                foreach (KeyValuePair<string, object> kv in dict)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    sb.Append('"').Append(Escape(kv.Key)).Append("\":");
                    WriteVal(sb, kv.Value);
                }
                sb.Append('}');
                return;
            }
            System.Collections.IEnumerable arr = obj as System.Collections.IEnumerable;
            if (arr != null)
            {
                sb.Append('[');
                bool first = true;
                foreach (object item in arr)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteVal(sb, item);
                }
                sb.Append(']');
                return;
            }
            sb.Append('"').Append(Escape(obj.ToString())).Append('"');
        }

        public static object Parse(string json)
        {
            if (string.IsNullOrEmpty(json)) return null;
            int idx = 0;
            return ParseValue(json, ref idx);
        }

        private static void SkipWs(string s, ref int idx)
        {
            while (idx < s.Length && char.IsWhiteSpace(s[idx])) idx++;
        }

        private static object ParseValue(string s, ref int idx)
        {
            SkipWs(s, ref idx);
            if (idx >= s.Length) return null;
            char c = s[idx];
            if (c == '{') return ParseObject(s, ref idx);
            if (c == '[') return ParseArray(s, ref idx);
            if (c == '"') return ParseString(s, ref idx);
            if (c == 't' && idx + 4 <= s.Length && s.Substring(idx, 4) == "true") { idx += 4; return true; }
            if (c == 'f' && idx + 5 <= s.Length && s.Substring(idx, 5) == "false") { idx += 5; return false; }
            if (c == 'n' && idx + 4 <= s.Length && s.Substring(idx, 4) == "null") { idx += 4; return null; }
            return ParseNumber(s, ref idx);
        }

        private static Dictionary<string, object> ParseObject(string s, ref int idx)
        {
            Dictionary<string, object> dict = new Dictionary<string, object>(StringComparer.Ordinal);
            idx++; // '{'
            while (idx < s.Length)
            {
                SkipWs(s, ref idx);
                if (idx >= s.Length) break;
                if (s[idx] == '}') { idx++; break; }
                string key = ParseString(s, ref idx);
                SkipWs(s, ref idx);
                if (idx < s.Length && s[idx] == ':') idx++;
                object val = ParseValue(s, ref idx);
                if (key != null) dict[key] = val;
                SkipWs(s, ref idx);
                if (idx < s.Length && s[idx] == ',') idx++;
            }
            return dict;
        }

        private static List<object> ParseArray(string s, ref int idx)
        {
            List<object> list = new List<object>();
            idx++; // '['
            while (idx < s.Length)
            {
                SkipWs(s, ref idx);
                if (idx >= s.Length) break;
                if (s[idx] == ']') { idx++; break; }
                list.Add(ParseValue(s, ref idx));
                SkipWs(s, ref idx);
                if (idx < s.Length && s[idx] == ',') idx++;
            }
            return list;
        }

        private static string ParseString(string s, ref int idx)
        {
            if (idx >= s.Length || s[idx] != '"') return null;
            idx++;
            StringBuilder sb = new StringBuilder();
            while (idx < s.Length)
            {
                char c = s[idx++];
                if (c == '"') return sb.ToString();
                if (c == '\\' && idx < s.Length)
                {
                    char e = s[idx++];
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
                            if (idx + 4 <= s.Length)
                            {
                                int code;
                                if (int.TryParse(s.Substring(idx, 4), System.Globalization.NumberStyles.HexNumber, null, out code))
                                    sb.Append((char)code);
                                idx += 4;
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

        private static object ParseNumber(string s, ref int idx)
        {
            int start = idx;
            while (idx < s.Length && (char.IsDigit(s[idx]) || s[idx] == '-' || s[idx] == '+' || s[idx] == '.' || s[idx] == 'e' || s[idx] == 'E'))
                idx++;
            string tok = s.Substring(start, idx - start);
            long lv;
            if (long.TryParse(tok, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out lv))
                return lv;
            double dv;
            if (double.TryParse(tok, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out dv))
                return dv;
            return 0L;
        }

        public static string GetStr(Dictionary<string, object> d, string k, string def)
        {
            object v;
            if (d != null && d.TryGetValue(k, out v) && v != null) return Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture);
            return def;
        }

        public static bool GetBool(Dictionary<string, object> d, string k, bool def)
        {
            object v;
            if (d != null && d.TryGetValue(k, out v) && v != null)
            {
                if (v is bool) return (bool)v;
                string s = Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture).Trim().ToLowerInvariant();
                if (s == "true" || s == "1") return true;
                if (s == "false" || s == "0") return false;
            }
            return def;
        }

        public static int GetInt(Dictionary<string, object> d, string k, int def)
        {
            object v;
            if (d != null && d.TryGetValue(k, out v) && v != null)
            {
                try { return Convert.ToInt32(v, System.Globalization.CultureInfo.InvariantCulture); } catch { }
            }
            return def;
        }

        public static long GetLong(Dictionary<string, object> d, string k, long def)
        {
            object v;
            if (d != null && d.TryGetValue(k, out v) && v != null)
            {
                try { return Convert.ToInt64(v, System.Globalization.CultureInfo.InvariantCulture); } catch { }
            }
            return def;
        }

        public static List<string> GetStrList(Dictionary<string, object> d, string k)
        {
            List<string> res = new List<string>();
            object v;
            if (d != null && d.TryGetValue(k, out v) && v is List<object>)
            {
                foreach (object item in (List<object>)v)
                {
                    if (item != null)
                    {
                        string s = Convert.ToString(item, System.Globalization.CultureInfo.InvariantCulture).Trim();
                        if (s.Length > 0) res.Add(s);
                    }
                }
            }
            return res;
        }
    }

    internal static class CryptoBox
    {
        private static readonly byte[] KdfSalt = Encoding.UTF8.GetBytes("FreedomAntigravity.LanKvm.v1.Salt");

        public class KeyMaterial
        {
            public byte[] EncKey;
            public byte[] MacKey;
            public byte[] FingerprintBytes;
            public string FingerprintHex;
            public string RawKey;
        }

        public static KeyMaterial Derive(string secretKey)
        {
            string norm = (secretKey ?? "").Trim();
            if (norm.Length == 0) return null;
            KeyMaterial km = new KeyMaterial();
            km.RawKey = norm;
            using (Rfc2898DeriveBytes kdf = new Rfc2898DeriveBytes(norm, KdfSalt, 10000))
            {
                km.EncKey = kdf.GetBytes(32);
                km.MacKey = kdf.GetBytes(32);
            }
            using (SHA256 sha = SHA256.Create())
            {
                byte[] fp = sha.ComputeHash(Encoding.UTF8.GetBytes("agy-lan-kvm-fp:" + norm));
                km.FingerprintBytes = new byte[16];
                Buffer.BlockCopy(fp, 0, km.FingerprintBytes, 0, 16);
                StringBuilder sb = new StringBuilder(32);
                for (int i = 0; i < 16; i++) sb.Append(fp[i].ToString("x2"));
                km.FingerprintHex = sb.ToString();
            }
            return km;
        }

        public static string GenerateRandomPairKey()
        {
            byte[] buf = new byte[32];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(buf);
            }
            return Convert.ToBase64String(buf);
        }

        public static RSACryptoServiceProvider CreateEphemeralRsa(out string publicXml)
        {
            RSACryptoServiceProvider rsa = new RSACryptoServiceProvider(2048);
            rsa.PersistKeyInCsp = false;
            publicXml = rsa.ToXmlString(false);
            return rsa;
        }

        public static byte[] RsaEncrypt(string publicXml, byte[] plain)
        {
            using (RSACryptoServiceProvider rsa = new RSACryptoServiceProvider())
            {
                rsa.PersistKeyInCsp = false;
                rsa.FromXmlString(publicXml);
                return rsa.Encrypt(plain, true);
            }
        }

        public static byte[] RsaDecrypt(RSACryptoServiceProvider rsa, byte[] cipher)
        {
            return rsa.Decrypt(cipher, true);
        }

        private sealed class ThreadCryptoState
        {
            public RNGCryptoServiceProvider Rng;
            public AesCryptoServiceProvider Aes;
            public HMACSHA256 Hmac;
            public byte[] BoundEncKey;
            public byte[] BoundMacKey;
            public byte[] IvBuf;
        }

        [ThreadStatic]
        private static ThreadCryptoState _tls;

        private static ThreadCryptoState GetThreadCrypto(KeyMaterial km)
        {
            ThreadCryptoState st = _tls;
            if (st == null)
            {
                st = new ThreadCryptoState();
                st.Rng = new RNGCryptoServiceProvider();
                st.IvBuf = new byte[16];
                _tls = st;
            }
            if (st.Aes == null || !ReferenceEquals(st.BoundEncKey, km.EncKey))
            {
                if (st.Aes != null) { try { st.Aes.Dispose(); } catch { } }
                AesCryptoServiceProvider aes = new AesCryptoServiceProvider();
                aes.KeySize = 256;
                aes.Mode = CipherMode.CBC;
                aes.Padding = PaddingMode.PKCS7;
                aes.Key = km.EncKey;
                st.Aes = aes;
                st.BoundEncKey = km.EncKey;
            }
            if (st.Hmac == null || !ReferenceEquals(st.BoundMacKey, km.MacKey))
            {
                if (st.Hmac != null) { try { st.Hmac.Dispose(); } catch { } }
                st.Hmac = new HMACSHA256(km.MacKey);
                st.BoundMacKey = km.MacKey;
            }
            return st;
        }

        public static byte[] EncryptFrame(KeyMaterial km, byte[] plain)
        {
            if (km == null) throw new InvalidOperationException("No secret key configured");
            ThreadCryptoState st = GetThreadCrypto(km);
            st.Rng.GetBytes(st.IvBuf);

            byte[] cipher;
            using (ICryptoTransform enc = st.Aes.CreateEncryptor(km.EncKey, st.IvBuf))
            {
                cipher = enc.TransformFinalBlock(plain, 0, plain.Length);
            }

            int ivCipherLen = 16 + cipher.Length;
            int totalLen = ivCipherLen + 32;
            byte[] frame = new byte[4 + totalLen];
            frame[0] = (byte)((totalLen >> 24) & 0xFF);
            frame[1] = (byte)((totalLen >> 16) & 0xFF);
            frame[2] = (byte)((totalLen >> 8) & 0xFF);
            frame[3] = (byte)(totalLen & 0xFF);
            Buffer.BlockCopy(st.IvBuf, 0, frame, 4, 16);
            Buffer.BlockCopy(cipher, 0, frame, 20, cipher.Length);
            byte[] mac = st.Hmac.ComputeHash(frame, 4, ivCipherLen);
            Buffer.BlockCopy(mac, 0, frame, 4 + ivCipherLen, 32);
            return frame;
        }

        public static byte[] DecryptFramePayload(KeyMaterial km, byte[] body)
        {
            return DecryptFramePayload(km, body, body == null ? 0 : body.Length);
        }

        public static byte[] DecryptFramePayload(KeyMaterial km, byte[] body, int bodyLen)
        {
            if (km == null || body == null || bodyLen < 16 + 16 + 32 || bodyLen > body.Length) return null;
            int ivCipherLen = bodyLen - 32;
            ThreadCryptoState st = GetThreadCrypto(km);
            byte[] expectedMac = st.Hmac.ComputeHash(body, 0, ivCipherLen);
            int diff = 0;
            for (int i = 0; i < 32; i++) diff |= (expectedMac[i] ^ body[ivCipherLen + i]);
            if (diff != 0) return null;

            Buffer.BlockCopy(body, 0, st.IvBuf, 0, 16);
            try
            {
                using (ICryptoTransform dec = st.Aes.CreateDecryptor(km.EncKey, st.IvBuf))
                {
                    return dec.TransformFinalBlock(body, 16, ivCipherLen - 16);
                }
            }
            catch
            {
                return null;
            }
        }

        public static byte[] Sha256(byte[] data)
        {
            using (SHA256 sha = SHA256.Create())
            {
                return sha.ComputeHash(data);
            }
        }

        public static string ToHex(byte[] data)
        {
            StringBuilder sb = new StringBuilder(data.Length * 2);
            for (int i = 0; i < data.Length; i++) sb.Append(data[i].ToString("x2"));
            return sb.ToString();
        }
    }

    internal static class MsgType
    {
        public const byte HELLO = 0x01;
        public const byte HELLO_ACK = 0x02;
        public const byte PING = 0x03;
        public const byte PONG = 0x04;
        public const byte ENTER = 0x10;
        public const byte LEAVE = 0x11;
        public const byte HANDOFF = 0x12;
        public const byte RELEASE_KEYS = 0x13;
        public const byte MOUSE_MOVE = 0x20;
        public const byte MOUSE_BTN = 0x21;
        public const byte MOUSE_WHEEL = 0x22;
        public const byte KEY_EVENT = 0x23;
        public const byte CLIP_TEXT = 0x30;
        public const byte CLIP_IMAGE = 0x31;
        public const byte CLIP_FILES = 0x32;
        public const byte LAYOUT_SYNC = 0x40;
    }

    internal static class Side
    {
        public const byte LEFT = 0;
        public const byte RIGHT = 1;
        public const byte TOP = 2;
        public const byte BOTTOM = 3;

        public static byte Opposite(byte s)
        {
            if (s == LEFT) return RIGHT;
            if (s == RIGHT) return LEFT;
            if (s == TOP) return BOTTOM;
            return TOP;
        }
    }

    internal class ManualPeerSpec
    {
        public string Host;
        public int Port;
    }

    internal class TrustedPeerEntry
    {
        public string DeviceId = "";
        public string DeviceName = "";
        public string Ip = "";
        public int Port = 24800;
        public string PairKey = "";
        public long PairedAt = 0;
        public CryptoBox.KeyMaterial KeyMaterial;
    }

    internal class DiscoveredDevice
    {
        public string DeviceId = "";
        public string DeviceName = "";
        public string Ip = "";
        public int Port = 24800;
        public int ScreenW = 1920;
        public int ScreenH = 1080;
        public long LastSeenMs = 0;
    }

    internal class PendingPairRequest
    {
        public string RequestId = "";
        public string DeviceId = "";
        public string DeviceName = "";
        public string RemoteIp = "";
        public int RemotePort = 24800;
        public int ScreenW = 1920;
        public int ScreenH = 1080;
        public string RsaPubXml = "";
        public long CreatedAtMs = 0;
        public TcpClient Client;
        public NetworkStream Stream;
        public ManualResetEventSlim DecisionEvent = new ManualResetEventSlim(false);
        public volatile int Decision = 0; // 0 = pending, 1 = accepted, -1 = rejected, -2 = timeout
        public Form DialogForm;
    }

    internal class AgentConfig
    {
        public string DeviceId = "";
        public string DeviceName = Environment.MachineName;
        public int Port = 24800;
        public string EdgeMode = "horizontal"; // "horizontal" or "vertical"
        public bool WrapAround = false;
        public bool ClipboardText = true;
        public bool ClipboardImage = true;
        public bool ClipboardFiles = true;
        public int MaxFileMb = 50;
        public List<string> Layout = new List<string>();
        public long LayoutUpdatedAt = 0;
        public List<ManualPeerSpec> ManualPeers = new List<ManualPeerSpec>();
        public List<ManualPeerSpec> RecentPeers = new List<ManualPeerSpec>();
    }

    internal struct OutgoingInputEvent
    {
        public byte Type; // ENTER, RELEASE_KEYS, MOUSE_BTN, MOUSE_WHEEL, KEY_EVENT
        public string TargetId;
        public byte[] RawPayload;
        public uint A;
        public uint B;
        public int C;
    }

    internal class PeerConnection
    {
        public string DeviceId = "";
        public string ExpectedDeviceId = "";
        public string DeviceName = "";
        public string RemoteIp = "";
        public string DialedHost = "";
        public int RemotePort = 0;
        public int ScreenW = 1920;
        public int ScreenH = 1080;
        public CryptoBox.KeyMaterial KeyMaterial;
        public TcpClient Client;
        public NetworkStream Stream;
        public readonly object WriteLock = new object();
        public volatile bool Authenticated = false;
        public volatile bool Closed = false;
        public long ConnectedAtMs = 0;
        public long LastSeenMs = 0;
        public long LastPingSentMs = 0;
        public int PingInFlight = 0;
        public int RttMs = 0;
        public string ExpectedNonce = "";

        public void SendEncrypted(byte[] plain)
        {
            SendEncrypted(KeyMaterial, plain);
        }

        public void SendEncrypted(CryptoBox.KeyMaterial km, byte[] plain)
        {
            if (Closed || km == null || Stream == null) return;
            try
            {
                byte[] frame = CryptoBox.EncryptFrame(km, plain);
                lock (WriteLock)
                {
                    if (Closed || Stream == null) return;
                    Stream.Write(frame, 0, frame.Length);
                }
            }
            catch
            {
                Close();
            }
        }

        public void Close()
        {
            if (Closed) return;
            Closed = true;
            try { if (Stream != null) Stream.Close(); } catch { }
            try { if (Client != null) Client.Close(); } catch { }
        }
    }

    /// <summary>
    /// Pre-authentication guard for inbound peer connections (does NOT change the wire protocol).
    /// Before a peer proves it holds the pairing key (HELLO/HELLO_ACK nonce echo), only small frames are
    /// accepted, the connection must authenticate within a fixed deadline, and the number of concurrent
    /// unauthenticated inbound connections is capped globally and per source IP.
    /// </summary>
    internal sealed class PreAuthGate
    {
        public const int MaxPreAuthFrameBytes = 64 * 1024;          // HELLO/HELLO_ACK are a few hundred bytes
        public const int MaxAuthFrameBytes = 128 * 1024 * 1024;     // unchanged limit for authenticated peers (file clipboard)
        public const int PreAuthDeadlineMs = 10000;
        public const int MaxPendingTotal = 16;
        public const int MaxPendingPerIp = 4;

        private readonly object _lock = new object();
        private readonly Dictionary<string, int> _perIp = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        private int _total;

        public bool TryEnter(string ip)
        {
            ip = ip ?? "";
            lock (_lock)
            {
                int cur;
                _perIp.TryGetValue(ip, out cur);
                if (_total >= MaxPendingTotal || cur >= MaxPendingPerIp) return false;
                _perIp[ip] = cur + 1;
                _total++;
                return true;
            }
        }

        public void Leave(string ip)
        {
            ip = ip ?? "";
            lock (_lock)
            {
                int cur;
                if (!_perIp.TryGetValue(ip, out cur) || cur <= 0) return;
                if (cur == 1) _perIp.Remove(ip); else _perIp[ip] = cur - 1;
                if (_total > 0) _total--;
            }
        }

        public int Pending
        {
            get { lock (_lock) { return _total; } }
        }

        public static int MaxFrameBytes(bool authenticated)
        {
            return authenticated ? MaxAuthFrameBytes : MaxPreAuthFrameBytes;
        }
    }

    internal sealed class LocalIpv4Iface
    {
        public IPAddress Address;
        public IPAddress Mask;
        public IPAddress Broadcast;
        public bool IsPhysicalLan;
        public bool HasGateway;
        public string Name;
    }

    internal static class NetworkDiscoveryHelper
    {
        public static readonly IPAddress MulticastGroup = IPAddress.Parse("239.255.75.86");
        private const int SIO_UDP_CONNRESET = -1744830452; // 0x9800000C

        private static readonly string[] VirtualKeywords = new[]
        {
            "vethernet", "wsl", "hyper-v", "vmware", "virtualbox", "vbox", "docker",
            "tailscale", "zerotier", "wireguard", "wintun", "tap-", "clash", "mihomo",
            "sing-box", "openvpn", "sangfor", "anyconnect", "fortinet", "bluetooth",
            "npcap", "virtual", "pseudo", "loopback", "teredo", "isatap"
        };

        public static void DisableUdpConnReset(Socket sock)
        {
            if (sock == null) return;
            try
            {
                sock.IOControl((IOControlCode)SIO_UDP_CONNRESET, new byte[] { 0, 0, 0, 0 }, null);
            }
            catch { }
        }

        public static bool IsPrivateRfc1918(IPAddress ip)
        {
            if (ip == null || ip.AddressFamily != AddressFamily.InterNetwork) return false;
            byte[] b = ip.GetAddressBytes();
            if (b[0] == 10) return true;
            if (b[0] == 172 && b[1] >= 16 && b[1] <= 31) return true;
            if (b[0] == 192 && b[1] == 168) return true;
            return false;
        }

        public static bool IsLikelyVirtualAdapter(string name, string description, NetworkInterfaceType type)
        {
            if (type == NetworkInterfaceType.Loopback || type == NetworkInterfaceType.Tunnel) return true;
            string combined = ((name ?? "") + " " + (description ?? "")).ToLowerInvariant();
            for (int i = 0; i < VirtualKeywords.Length; i++)
            {
                if (combined.IndexOf(VirtualKeywords[i], StringComparison.Ordinal) >= 0) return true;
            }
            return false;
        }

        public static List<LocalIpv4Iface> GetActiveIpv4Interfaces()
        {
            List<LocalIpv4Iface> list = new List<LocalIpv4Iface>();
            HashSet<string> seenIps = new HashSet<string>(StringComparer.Ordinal);
            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    IPInterfaceProperties props;
                    try { props = ni.GetIPProperties(); } catch { continue; }
                    bool hasGw = false;
                    try
                    {
                        foreach (GatewayIPAddressInformation gw in props.GatewayAddresses)
                        {
                            if (gw != null && gw.Address != null && gw.Address.AddressFamily == AddressFamily.InterNetwork && !IPAddress.Any.Equals(gw.Address))
                            {
                                hasGw = true;
                                break;
                            }
                        }
                    }
                    catch { }

                    bool isVirtual = IsLikelyVirtualAdapter(ni.Name, ni.Description, ni.NetworkInterfaceType);
                    foreach (UnicastIPAddressInformation ua in props.UnicastAddresses)
                    {
                        if (ua == null || ua.Address == null || ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        if (ua.IPv4Mask == null) continue;
                        byte[] ipBytes = ua.Address.GetAddressBytes();
                        byte[] maskBytes = ua.IPv4Mask.GetAddressBytes();
                        if (ipBytes[0] == 127 || (ipBytes[0] == 169 && ipBytes[1] == 254)) continue;
                        string ipKey = ua.Address.ToString();
                        if (!seenIps.Add(ipKey)) continue;
                        byte[] bcast = new byte[4];
                        for (int i = 0; i < 4; i++) bcast[i] = (byte)(ipBytes[i] | (~maskBytes[i] & 0xFF));

                        list.Add(new LocalIpv4Iface
                        {
                            Address = ua.Address,
                            Mask = ua.IPv4Mask,
                            Broadcast = new IPAddress(bcast),
                            HasGateway = hasGw,
                            IsPhysicalLan = IsPrivateRfc1918(ua.Address) && !isVirtual,
                            Name = ni.Name ?? "",
                        });
                    }
                }
            }
            catch { }

            list.Sort(delegate(LocalIpv4Iface a, LocalIpv4Iface b)
            {
                int sa = (a.IsPhysicalLan ? 4 : 0) + (a.HasGateway ? 2 : 0) + (IsPrivateRfc1918(a.Address) ? 1 : 0);
                int sb = (b.IsPhysicalLan ? 4 : 0) + (b.HasGateway ? 2 : 0) + (IsPrivateRfc1918(b.Address) ? 1 : 0);
                if (sa != sb) return sb.CompareTo(sa);
                return string.CompareOrdinal(a.Address.ToString(), b.Address.ToString());
            });
            return list;
        }

        public static List<IPAddress> BuildLocalSweepTargets(IPAddress localIp, IPAddress mask)
        {
            List<IPAddress> targets = new List<IPAddress>();
            if (localIp == null || mask == null) return targets;
            byte[] ipB = localIp.GetAddressBytes();
            byte[] maskB = mask.GetAddressBytes();
            if (ipB.Length != 4 || maskB.Length != 4) return targets;

            uint ipU = ((uint)ipB[0] << 24) | ((uint)ipB[1] << 16) | ((uint)ipB[2] << 8) | ipB[3];
            uint maskU = ((uint)maskB[0] << 24) | ((uint)maskB[1] << 16) | ((uint)maskB[2] << 8) | maskB[3];
            // Cap sweep window to the local /24 block so /16 or /22 LANs never generate a large scan.
            uint effectiveMask = maskU < 0xFFFFFF00u ? 0xFFFFFF00u : maskU;
            uint netU = ipU & effectiveMask;
            uint bcastU = netU | (~effectiveMask);
            if (bcastU <= netU + 1) return targets;

            for (uint cur = netU + 1; cur < bcastU && targets.Count < 254; cur++)
            {
                if (cur == ipU) continue;
                targets.Add(new IPAddress(new byte[]
                {
                    (byte)((cur >> 24) & 0xFF),
                    (byte)((cur >> 16) & 0xFF),
                    (byte)((cur >> 8) & 0xFF),
                    (byte)(cur & 0xFF),
                }));
            }
            return targets;
        }

        public static List<IPAddress> GetArpNeighbors(HashSet<string> localIpSet)
        {
            List<IPAddress> results = new List<IPAddress>();
            HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
            IntPtr buf = IntPtr.Zero;
            try
            {
                int size = 0;
                Native.GetIpNetTable(IntPtr.Zero, ref size, false);
                if (size <= 4 || size > 4 * 1024 * 1024) return results;
                size += 4096;
                buf = Marshal.AllocHGlobal(size);
                int rc = Native.GetIpNetTable(buf, ref size, false);
                if (rc != 0) return results;

                int count = Marshal.ReadInt32(buf);
                // MIB_IPNETROW is 24 bytes: dwIndex(4), dwPhysAddrLen(4), bPhysAddr(8), dwAddr(4), dwType(4)
                const int rowSize = 24;
                int maxRows = Math.Min(count, Math.Max(0, (size - 4) / rowSize));
                for (int i = 0; i < maxRows; i++)
                {
                    IntPtr rowPtr = new IntPtr(buf.ToInt64() + 4 + (long)i * rowSize);
                    int dwType = Marshal.ReadInt32(rowPtr, 20);
                    // 3 = MIB_IPNET_TYPE_DYNAMIC, 4 = MIB_IPNET_TYPE_STATIC
                    if (dwType != 3 && dwType != 4) continue;
                    int dwAddr = Marshal.ReadInt32(rowPtr, 16);
                    byte[] b = BitConverter.GetBytes(dwAddr);
                    if (b.Length != 4) continue;
                    if (b[3] == 0 || b[3] == 255) continue;
                    IPAddress ip = new IPAddress(b);
                    if (!IsPrivateRfc1918(ip)) continue;
                    string s = ip.ToString();
                    if ((localIpSet != null && localIpSet.Contains(s)) || !seen.Add(s)) continue;
                    results.Add(ip);
                    if (results.Count >= 128) break;
                }
            }
            catch { }
            finally
            {
                if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
            }
            return results;
        }

        public static List<IPAddress> GetActivePrivateTcpPeers(HashSet<string> localIpSet)
        {
            List<IPAddress> results = new List<IPAddress>();
            HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
            IntPtr buf = IntPtr.Zero;
            try
            {
                int size = 0;
                Native.GetTcpTable(IntPtr.Zero, ref size, false);
                if (size <= 4 || size > 4 * 1024 * 1024) return results;
                size += 4096;
                buf = Marshal.AllocHGlobal(size);
                int rc = Native.GetTcpTable(buf, ref size, false);
                if (rc != 0) return results;

                int count = Marshal.ReadInt32(buf);
                // MIB_TCPROW is 20 bytes: dwState(0), dwLocalAddr(4), dwLocalPort(8), dwRemoteAddr(12), dwRemotePort(16)
                const int rowSize = 20;
                int maxRows = Math.Min(count, Math.Max(0, (size - 4) / rowSize));
                for (int i = 0; i < maxRows; i++)
                {
                    IntPtr rowPtr = new IntPtr(buf.ToInt64() + 4 + (long)i * rowSize);
                    int state = Marshal.ReadInt32(rowPtr, 0);
                    // 3..11 = active/closing TCP states (SYN_SENT..TIME_WAIT, including ESTAB & FIN_WAIT_2)
                    if (state < 3 || state > 11) continue;
                    int remoteAddr = Marshal.ReadInt32(rowPtr, 12);
                    if (remoteAddr == 0) continue;
                    byte[] b = BitConverter.GetBytes(remoteAddr);
                    if (b.Length != 4 || b[0] == 127 || b[3] == 0 || b[3] == 255) continue;
                    IPAddress ip = new IPAddress(b);
                    if (!IsPrivateRfc1918(ip)) continue;
                    string s = ip.ToString();
                    if ((localIpSet != null && localIpSet.Contains(s)) || !seen.Add(s)) continue;
                    results.Add(ip);
                    if (results.Count >= 64) break;
                }
            }
            catch { }
            finally
            {
                if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
            }
            return results;
        }
    }

    internal static class PacketCodec
    {
        public static byte[] BuildJson(byte msgType, object payloadObj)
        {
            byte[] utf8 = Encoding.UTF8.GetBytes(MiniJson.Serialize(payloadObj));
            byte[] buf = new byte[1 + utf8.Length];
            buf[0] = msgType;
            Buffer.BlockCopy(utf8, 0, buf, 1, utf8.Length);
            return buf;
        }

        public static byte[] BuildInt64(byte msgType, long v)
        {
            byte[] buf = new byte[9];
            buf[0] = msgType;
            WriteInt64BE(buf, 1, v);
            return buf;
        }

        public static byte[] BuildMouseMove(int dx, int dy)
        {
            byte[] buf = new byte[9];
            buf[0] = MsgType.MOUSE_MOVE;
            WriteInt32BE(buf, 1, dx);
            WriteInt32BE(buf, 5, dy);
            return buf;
        }

        public static byte[] BuildMouseBtn(byte btnId, bool isDown)
        {
            return new byte[] { MsgType.MOUSE_BTN, btnId, (byte)(isDown ? 1 : 0) };
        }

        public static byte[] BuildMouseWheel(bool isHorizontal, int delta)
        {
            byte[] buf = new byte[6];
            buf[0] = MsgType.MOUSE_WHEEL;
            buf[1] = (byte)(isHorizontal ? 1 : 0);
            WriteInt32BE(buf, 2, delta);
            return buf;
        }

        public static byte[] BuildKeyEvent(uint vk, uint scan, bool isUp, bool isExt)
        {
            byte[] buf = new byte[10];
            buf[0] = MsgType.KEY_EVENT;
            WriteInt32BE(buf, 1, (int)vk);
            WriteInt32BE(buf, 5, (int)scan);
            buf[9] = (byte)((isUp ? 1 : 0) | (isExt ? 2 : 0));
            return buf;
        }

        public static byte[] BuildEnterOrLeave(byte msgType, byte side, float ratio)
        {
            byte[] buf = new byte[6];
            buf[0] = msgType;
            buf[1] = side;
            byte[] fb = BitConverter.GetBytes(ratio);
            if (!BitConverter.IsLittleEndian) Array.Reverse(fb);
            Buffer.BlockCopy(fb, 0, buf, 2, 4);
            return buf;
        }

        public static byte[] BuildHandoff(byte exitSide, float ratio, string targetDeviceId)
        {
            byte[] idBytes = Encoding.UTF8.GetBytes(targetDeviceId ?? "");
            byte[] buf = new byte[6 + idBytes.Length];
            buf[0] = MsgType.HANDOFF;
            buf[1] = exitSide;
            byte[] fb = BitConverter.GetBytes(ratio);
            if (!BitConverter.IsLittleEndian) Array.Reverse(fb);
            Buffer.BlockCopy(fb, 0, buf, 2, 4);
            Buffer.BlockCopy(idBytes, 0, buf, 6, idBytes.Length);
            return buf;
        }

        public static byte[] BuildClipText(byte[] hash32, string text)
        {
            byte[] tb = Encoding.UTF8.GetBytes(text ?? "");
            byte[] buf = new byte[1 + 32 + tb.Length];
            buf[0] = MsgType.CLIP_TEXT;
            Buffer.BlockCopy(hash32, 0, buf, 1, 32);
            Buffer.BlockCopy(tb, 0, buf, 33, tb.Length);
            return buf;
        }

        public static byte[] BuildClipImage(byte[] hash32, byte[] pngBytes)
        {
            byte[] buf = new byte[1 + 32 + pngBytes.Length];
            buf[0] = MsgType.CLIP_IMAGE;
            Buffer.BlockCopy(hash32, 0, buf, 1, 32);
            Buffer.BlockCopy(pngBytes, 0, buf, 33, pngBytes.Length);
            return buf;
        }

        public static byte[] BuildClipFiles(byte[] hash32, List<KeyValuePair<string, byte[]>> files)
        {
            using (MemoryStream ms = new MemoryStream())
            {
                ms.WriteByte(MsgType.CLIP_FILES);
                ms.Write(hash32, 0, 32);
                byte[] cnt = new byte[4];
                WriteInt32BE(cnt, 0, files.Count);
                ms.Write(cnt, 0, 4);
                foreach (KeyValuePair<string, byte[]> f in files)
                {
                    string safeName = SanitizeFileName(f.Key);
                    byte[] nb = Encoding.UTF8.GetBytes(safeName);
                    byte[] nl = new byte[2];
                    nl[0] = (byte)((nb.Length >> 8) & 0xFF);
                    nl[1] = (byte)(nb.Length & 0xFF);
                    ms.Write(nl, 0, 2);
                    ms.Write(nb, 0, nb.Length);
                    byte[] dl = new byte[4];
                    WriteInt32BE(dl, 0, f.Value.Length);
                    ms.Write(dl, 0, 4);
                    ms.Write(f.Value, 0, f.Value.Length);
                }
                return ms.ToArray();
            }
        }

        public static List<KeyValuePair<string, byte[]>> ParseClipFiles(byte[] payload, int offset, int maxFiles, long maxTotalBytes)
        {
            List<KeyValuePair<string, byte[]>> outList = new List<KeyValuePair<string, byte[]>>();
            if (payload.Length < offset + 4) return outList;
            int count = ReadInt32BE(payload, offset);
            int pos = offset + 4;
            if (count <= 0 || count > maxFiles) return outList;
            long total = 0;
            for (int i = 0; i < count; i++)
            {
                if (pos + 2 > payload.Length) return new List<KeyValuePair<string, byte[]>>();
                int nameLen = (payload[pos] << 8) | payload[pos + 1];
                pos += 2;
                if (nameLen <= 0 || nameLen > 512 || pos + nameLen + 4 > payload.Length)
                    return new List<KeyValuePair<string, byte[]>>();
                string rawName = Encoding.UTF8.GetString(payload, pos, nameLen);
                pos += nameLen;
                int dataLen = ReadInt32BE(payload, pos);
                pos += 4;
                if (dataLen < 0 || pos + dataLen > payload.Length)
                    return new List<KeyValuePair<string, byte[]>>();
                total += dataLen;
                if (total > maxTotalBytes)
                    return new List<KeyValuePair<string, byte[]>>();
                byte[] data = new byte[dataLen];
                Buffer.BlockCopy(payload, pos, data, 0, dataLen);
                pos += dataLen;
                outList.Add(new KeyValuePair<string, byte[]>(SanitizeFileName(rawName), data));
            }
            return outList;
        }

        public static string SanitizeFileName(string name)
        {
            string baseName = Path.GetFileName((name ?? "").Replace('\\', '/'));
            if (string.IsNullOrEmpty(baseName)) baseName = "file.bin";
            char[] invalid = Path.GetInvalidFileNameChars();
            StringBuilder sb = new StringBuilder(baseName.Length);
            for (int i = 0; i < baseName.Length; i++)
            {
                char c = baseName[i];
                if (Array.IndexOf(invalid, c) >= 0 || c == '/' || c == '\\') sb.Append('_');
                else sb.Append(c);
            }
            string res = sb.ToString().Trim();
            if (res.Length == 0 || res == "." || res == "..") res = "file.bin";
            return res;
        }

        public static void WriteInt32BE(byte[] b, int o, int v)
        {
            b[o] = (byte)((v >> 24) & 0xFF);
            b[o + 1] = (byte)((v >> 16) & 0xFF);
            b[o + 2] = (byte)((v >> 8) & 0xFF);
            b[o + 3] = (byte)(v & 0xFF);
        }

        public static int ReadInt32BE(byte[] b, int o)
        {
            return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
        }

        public static void WriteInt64BE(byte[] b, int o, long v)
        {
            for (int i = 7; i >= 0; i--)
            {
                b[o + i] = (byte)(v & 0xFF);
                v >>= 8;
            }
        }

        public static long ReadInt64BE(byte[] b, int o)
        {
            long v = 0;
            for (int i = 0; i < 8; i++) v = (v << 8) | b[o + i];
            return v;
        }

        public static float ReadFloatLE(byte[] b, int o)
        {
            byte[] fb = new byte[4];
            Buffer.BlockCopy(b, o, fb, 0, 4);
            if (!BitConverter.IsLittleEndian) Array.Reverse(fb);
            return BitConverter.ToSingle(fb, 0);
        }

        public static bool ReadExact(Stream s, byte[] buf, int count)
        {
            return ReadExact(s, buf, count, null);
        }

        public static bool ReadExact(Stream s, byte[] buf, int count, Action onProgress)
        {
            int got = 0;
            while (got < count)
            {
                int n = s.Read(buf, got, count - got);
                if (n <= 0) return false;
                got += n;
                if (onProgress != null && count > 65536) onProgress();
            }
            return true;
        }
    }

    internal static class LayoutResolver
    {
        public static List<string> NormalizeLayout(List<string> preferred, string selfId, IEnumerable<string> connectedIds)
        {
            List<string> connected = new List<string>();
            HashSet<string> valid = new HashSet<string>(StringComparer.Ordinal);
            if (!string.IsNullOrEmpty(selfId)) valid.Add(selfId);
            if (connectedIds != null)
            {
                foreach (string id in connectedIds)
                {
                    if (!string.IsNullOrEmpty(id))
                    {
                        valid.Add(id);
                        connected.Add(id);
                    }
                }
            }
            List<string> result = new List<string>();
            HashSet<string> added = new HashSet<string>(StringComparer.Ordinal);
            bool hasPreferred = false;
            if (preferred != null)
            {
                foreach (string id in preferred)
                {
                    if (!string.IsNullOrEmpty(id) && valid.Contains(id) && added.Add(id))
                    {
                        result.Add(id);
                        hasPreferred = true;
                    }
                }
            }
            if (!hasPreferred)
            {
                // Deterministic order across all peers when no custom layout is configured yet
                List<string> all = new List<string>(valid);
                all.Sort(StringComparer.Ordinal);
                return all;
            }
            if (!string.IsNullOrEmpty(selfId) && added.Add(selfId)) result.Add(selfId);
            connected.Sort(StringComparer.Ordinal);
            foreach (string id in connected)
            {
                if (added.Add(id)) result.Add(id);
            }
            return result;
        }

        public static string FindNeighbor(List<string> layout, string currentId, byte exitSide, string edgeMode, bool wrapAround)
        {
            if (layout == null || layout.Count < 2) return null;
            int idx = layout.IndexOf(currentId);
            if (idx < 0) return null;

            bool isVert = string.Equals(edgeMode, "vertical", StringComparison.OrdinalIgnoreCase);
            int delta = 0;
            if (!isVert)
            {
                if (exitSide == Side.LEFT) delta = -1;
                else if (exitSide == Side.RIGHT) delta = 1;
                else return null;
            }
            else
            {
                if (exitSide == Side.TOP) delta = -1;
                else if (exitSide == Side.BOTTOM) delta = 1;
                else return null;
            }

            int next = idx + delta;
            if (next < 0)
            {
                if (wrapAround) next = layout.Count - 1;
                else return null;
            }
            else if (next >= layout.Count)
            {
                if (wrapAround) next = 0;
                else return null;
            }
            if (next == idx) return null;
            return layout[next];
        }
    }

    internal class CursorTrapForm : Form
    {
        private readonly Action _onClipboardUpdate;
        private Cursor _blankCursor;
        private IntPtr _blankIconHandle = IntPtr.Zero;

        public CursorTrapForm(Action onClipboardUpdate)
        {
            _onClipboardUpdate = onClipboardUpdate;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            Size = new Size(32, 32);
            Location = new Point(-32000, -32000);
            BackColor = Color.Black;
            Opacity = 0.01;
            _blankCursor = CreateBlankCursor(out _blankIconHandle);
            Cursor = _blankCursor;
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= Native.WS_EX_TOOLWINDOW | Native.WS_EX_TOPMOST | Native.WS_EX_NOACTIVATE;
                return cp;
            }
        }

        private static Cursor CreateBlankCursor(out IntPtr iconHandle)
        {
            using (Bitmap bmp = new Bitmap(16, 16, PixelFormat.Format32bppArgb))
            {
                iconHandle = bmp.GetHicon();
                return new Cursor(iconHandle);
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Native.AddClipboardFormatListener(Handle);
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            try { Native.RemoveClipboardFormatListener(Handle); } catch { }
            base.OnHandleDestroyed(e);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == Native.WM_CLIPBOARDUPDATE)
            {
                if (_onClipboardUpdate != null) _onClipboardUpdate();
            }
            base.WndProc(ref m);
        }

        public void ParkAt(int anchorX, int anchorY)
        {
            Location = new Point(anchorX - 16, anchorY - 16);
            Size = new Size(32, 32);
            Native.ShowWindow(Handle, Native.SW_SHOWNOACTIVATE);
        }

        public void Unpark()
        {
            Native.ShowWindow(Handle, Native.SW_HIDE);
            Location = new Point(-32000, -32000);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (_blankCursor != null) { _blankCursor.Dispose(); _blankCursor = null; }
            }
            if (_blankIconHandle != IntPtr.Zero)
            {
                Native.DestroyIcon(_blankIconHandle);
                _blankIconHandle = IntPtr.Zero;
            }
            base.Dispose(disposing);
        }
    }

    internal class PairApprovalForm : Form
    {
        private readonly Action<bool> _onDecision;
        private bool _decided = false;
        private System.Windows.Forms.Timer _countdownTimer;
        private int _remainSec = 30;
        private Label _subLabel;

        public PairApprovalForm(string deviceName, string ip, int screenW, int screenH, Action<bool> onDecision)
        {
            _onDecision = onDecision;
            Text = "无界键鼠连接请求";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = true;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.White;
            Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular);
            ClientSize = new Size(360, 148);

            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            Location = new Point(Math.Max(wa.Left + 16, wa.Right - Width - 20), Math.Max(wa.Top + 16, wa.Bottom - Height - 20));

            Label title = new Label();
            title.Text = (string.IsNullOrEmpty(deviceName) ? ip : deviceName) + " 请求连接无界键鼠";
            title.Font = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(24, 24, 27);
            title.Location = new Point(18, 16);
            title.Size = new Size(324, 26);
            title.AutoEllipsis = true;
            Controls.Add(title);

            string dims = (screenW > 0 && screenH > 0) ? (" · " + screenW + "×" + screenH) : "";
            _subLabel = new Label();
            _subLabel.Text = ip + dims + "（30 秒后自动取消）";
            _subLabel.ForeColor = Color.FromArgb(113, 113, 122);
            _subLabel.Location = new Point(18, 46);
            _subLabel.Size = new Size(324, 24);
            Controls.Add(_subLabel);

            Button btnReject = new Button();
            btnReject.Text = "拒绝";
            btnReject.FlatStyle = FlatStyle.Flat;
            btnReject.FlatAppearance.BorderColor = Color.FromArgb(212, 212, 216);
            btnReject.BackColor = Color.FromArgb(244, 244, 245);
            btnReject.ForeColor = Color.FromArgb(39, 39, 42);
            btnReject.Size = new Size(104, 34);
            btnReject.Location = new Point(126, 94);
            btnReject.Click += delegate { Decide(false); };
            Controls.Add(btnReject);

            Button btnAccept = new Button();
            btnAccept.Text = "同意连接";
            btnAccept.FlatStyle = FlatStyle.Flat;
            btnAccept.FlatAppearance.BorderSize = 0;
            btnAccept.BackColor = Color.FromArgb(37, 99, 235);
            btnAccept.ForeColor = Color.White;
            btnAccept.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
            btnAccept.Size = new Size(104, 34);
            btnAccept.Location = new Point(238, 94);
            btnAccept.Click += delegate { Decide(true); };
            Controls.Add(btnAccept);

            AcceptButton = btnAccept;
            CancelButton = btnReject;

            _countdownTimer = new System.Windows.Forms.Timer();
            _countdownTimer.Interval = 1000;
            _countdownTimer.Tick += delegate
            {
                _remainSec--;
                if (_remainSec <= 0)
                {
                    Decide(false);
                    return;
                }
                _subLabel.Text = ip + dims + "（" + _remainSec + " 秒后自动取消）";
            };
            _countdownTimer.Start();
        }

        private void Decide(bool accept)
        {
            if (_decided) return;
            _decided = true;
            try { if (_countdownTimer != null) _countdownTimer.Stop(); } catch { }
            try { if (_onDecision != null) _onDecision(accept); } catch { }
            try { Close(); } catch { }
        }

        public void CloseSilently()
        {
            _decided = true;
            try { if (_countdownTimer != null) _countdownTimer.Stop(); } catch { }
            try { if (!IsDisposed) Close(); } catch { }
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            try { if (_countdownTimer != null) { _countdownTimer.Stop(); _countdownTimer.Dispose(); } } catch { }
            if (!_decided)
            {
                _decided = true;
                try { if (_onDecision != null) _onDecision(false); } catch { }
            }
            base.OnFormClosed(e);
        }
    }

    internal class KvmEngine
    {
        private const byte WIRE_MODE_ENCRYPTED = 0x01;
        private const byte WIRE_MODE_PAIR = 0x02;
        private const int PAIR_TIMEOUT_MS = 32000;

        private readonly object _outLock = new object();
        private readonly object _cfgLock = new object();
        private readonly object _peersLock = new object();
        private readonly object _trustLock = new object();
        private readonly object _discoveryLock = new object();
        private readonly object _pairReqLock = new object();

        private AgentConfig _cfg = new AgentConfig();
        private readonly Dictionary<string, TrustedPeerEntry> _trustedById = new Dictionary<string, TrustedPeerEntry>(StringComparer.Ordinal);
        private readonly Dictionary<string, TrustedPeerEntry> _trustedByFp = new Dictionary<string, TrustedPeerEntry>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, DiscoveredDevice> _discoveredDevices = new Dictionary<string, DiscoveredDevice>(StringComparer.Ordinal);
        private readonly Dictionary<string, PendingPairRequest> _pendingPairRequests = new Dictionary<string, PendingPairRequest>(StringComparer.Ordinal);
        private readonly Dictionary<string, PeerConnection> _peers = new Dictionary<string, PeerConnection>(StringComparer.Ordinal);
        private readonly Dictionary<string, long> _discoveredAt = new Dictionary<string, long>(StringComparer.Ordinal);
        private readonly Dictionary<string, long> _lastReplySentAt = new Dictionary<string, long>(StringComparer.Ordinal);
        private readonly HashSet<string> _pendingFallbackDials = new HashSet<string>(StringComparer.Ordinal);
        private readonly HashSet<string> _dialing = new HashSet<string>(StringComparer.Ordinal);
        private readonly HashSet<string> _joinedMcastIps = new HashSet<string>(StringComparer.Ordinal);
        private readonly object _udpSendLock = new object();
        private Dictionary<string, object> _pendingOutboundPair = null;

        private CursorTrapForm _form;
        private IntPtr _mouseHook = IntPtr.Zero;
        private IntPtr _kbdHook = IntPtr.Zero;
        private Native.LowLevelHookProc _mouseProcRef;
        private Native.LowLevelHookProc _kbdProcRef;

        private sealed class HookSnapshot
        {
            public Rectangle VirtualBounds;
            public int AnchorX;
            public int AnchorY;
            public bool IsVertical;
            public bool HasPeers;
            public string NeighborLeft;
            public string NeighborRight;
            public string NeighborTop;
            public string NeighborBottom;
        }

        private volatile HookSnapshot _hookSnap = new HookSnapshot
        {
            VirtualBounds = new Rectangle(0, 0, 1920, 1080),
            AnchorX = 960,
            AnchorY = 540,
        };

        // Remote control state (local PC acting as master controlling a remote peer)
        private volatile string _remoteTargetId = null;
        private volatile int _anchorX = 0;
        private volatile int _anchorY = 0;
        private int _pendingDx = 0;
        private int _pendingDy = 0;
        private readonly ConcurrentQueue<OutgoingInputEvent> _outEvents = new ConcurrentQueue<OutgoingInputEvent>();
        private readonly AutoResetEvent _sendSignal = new AutoResetEvent(false);
        private long _reentryCooldownUntilMs = 0;
        private long _enterGraceUntilMs = 0;
        private int _anchorFaultCount = 0;
        private int _lastLocalX = int.MinValue;
        private int _lastLocalY = int.MinValue;
        private int _highResTimerActive = 0;

        // Slave injection state (remote master controlling this PC)
        private volatile string _controlledById = null;
        private readonly object _slaveLock = new object();
        private double _slaveCursorX = 0;
        private double _slaveCursorY = 0;
        private byte _enteredFromSide = Side.LEFT;
        private long _slaveCooldownUntilMs = 0;
        private readonly HashSet<uint> _injectedDownKeys = new HashSet<uint>();

        [ThreadStatic]
        private static Native.INPUT[] _tlsInput;

        // Clipboard sync state
        private string _lastAppliedClipHash = "";
        private long _suppressClipboardUntilMs = 0;
        private System.Windows.Forms.Timer _clipDebounceTimer;
        private readonly string _clipTempRoot = Path.Combine(Path.GetTempPath(), "agy-lan-kvm-clip");

        // Networking threads
        private volatile bool _running = true;
        private int _listeningPort = 0;
        private TcpListener _tcpListener;
        private readonly PreAuthGate _preAuthGate = new PreAuthGate();
        private UdpClient _udpReceiver;
        private Thread _tcpAcceptThread;
        private Thread _udpRecvThread;
        private Thread _discoveryThread;
        private Thread _senderThread;
        private Thread _heartbeatThread;
        private Thread _stdinThread;
        private string _listenError = "";
        private string _dialError = "";

        private string CurrentError()
        {
            return !string.IsNullOrEmpty(_listenError) ? _listenError : _dialError;
        }

        public void Run()
        {
            Native.EnableDpiAwareness();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            _form = new CursorTrapForm(OnLocalClipboardEvent);
            // Force handle creation on STA thread without showing window
            IntPtr h = _form.Handle;
            if (h == IntPtr.Zero) throw new InvalidOperationException("Failed to create message window");

            _clipDebounceTimer = new System.Windows.Forms.Timer();
            _clipDebounceTimer.Interval = 90;
            _clipDebounceTimer.Tick += delegate
            {
                _clipDebounceTimer.Stop();
                CaptureAndBroadcastClipboard();
            };

            RefreshHookSnapshot();
            InstallHooks();

            _senderThread = new Thread(SenderLoop) { IsBackground = true, Priority = ThreadPriority.AboveNormal };
            _senderThread.Start();

            _discoveryThread = new Thread(DiscoveryLoop) { IsBackground = true };
            _discoveryThread.Start();

            _heartbeatThread = new Thread(HeartbeatLoop) { IsBackground = true };
            _heartbeatThread.Start();

            _stdinThread = new Thread(StdinLoop) { IsBackground = true };
            _stdinThread.Start();

            Emit(new Dictionary<string, object>
            {
                { "type", "ready" },
                { "pid", Process.GetCurrentProcess().Id },
                { "screenW", Native.GetVirtualBounds().Width },
                { "screenH", Native.GetVirtualBounds().Height },
            });

            Application.Run();
            Shutdown();
        }

        private void Shutdown()
        {
            _running = false;
            SetHighResTimer(false);
            try { _sendSignal.Set(); } catch { }
            UninstallHooks();
            ReleaseAllInjectedKeys();
            StopNetwork();
            try { if (_form != null && !_form.IsDisposed) _form.Dispose(); } catch { }
        }

        private void SetHighResTimer(bool enable)
        {
            try
            {
                if (enable)
                {
                    if (Interlocked.CompareExchange(ref _highResTimerActive, 1, 0) == 0)
                        Native.TimeBeginPeriod(1);
                }
                else
                {
                    if (Interlocked.CompareExchange(ref _highResTimerActive, 0, 1) == 1)
                        Native.TimeEndPeriod(1);
                }
            }
            catch { }
        }

        private void RefreshHookSnapshot()
        {
            try
            {
                Rectangle vb = Native.GetVirtualBounds();
                int ax, ay;
                Native.GetPrimaryCenter(vb, out ax, out ay);

                List<string> connectedIds = new List<string>();
                lock (_peersLock)
                {
                    foreach (KeyValuePair<string, PeerConnection> kv in _peers)
                    {
                        if (kv.Value.Authenticated && !kv.Value.Closed) connectedIds.Add(kv.Key);
                    }
                }

                string myId, edgeMode;
                bool wrap;
                List<string> layout;
                lock (_cfgLock)
                {
                    myId = _cfg.DeviceId;
                    edgeMode = _cfg.EdgeMode;
                    wrap = _cfg.WrapAround;
                    layout = LayoutResolver.NormalizeLayout(_cfg.Layout, myId, connectedIds);
                }

                bool isVert = string.Equals(edgeMode, "vertical", StringComparison.OrdinalIgnoreCase);
                HookSnapshot snap = new HookSnapshot();
                snap.VirtualBounds = vb;
                snap.AnchorX = ax;
                snap.AnchorY = ay;
                snap.IsVertical = isVert;
                snap.HasPeers = connectedIds.Count > 0;
                if (snap.HasPeers)
                {
                    if (!isVert)
                    {
                        snap.NeighborLeft = LayoutResolver.FindNeighbor(layout, myId, Side.LEFT, edgeMode, wrap);
                        snap.NeighborRight = LayoutResolver.FindNeighbor(layout, myId, Side.RIGHT, edgeMode, wrap);
                    }
                    else
                    {
                        snap.NeighborTop = LayoutResolver.FindNeighbor(layout, myId, Side.TOP, edgeMode, wrap);
                        snap.NeighborBottom = LayoutResolver.FindNeighbor(layout, myId, Side.BOTTOM, edgeMode, wrap);
                    }
                }
                _hookSnap = snap;
            }
            catch { }
        }

        private void Emit(Dictionary<string, object> obj)
        {
            string line = MiniJson.Serialize(obj);
            lock (_outLock)
            {
                try
                {
                    Console.Out.WriteLine(line);
                    Console.Out.Flush();
                }
                catch { }
            }
        }

        private static long NowMs()
        {
            return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }

        private void InstallHooks()
        {
            _mouseProcRef = MouseHookCallback;
            _kbdProcRef = KeyboardHookCallback;
            using (Process cur = Process.GetCurrentProcess())
            using (ProcessModule mod = cur.MainModule)
            {
                IntPtr hMod = Native.GetModuleHandle(mod.ModuleName);
                _mouseHook = Native.SetWindowsHookEx(Native.WH_MOUSE_LL, _mouseProcRef, hMod, 0);
                _kbdHook = Native.SetWindowsHookEx(Native.WH_KEYBOARD_LL, _kbdProcRef, hMod, 0);
            }
        }

        private void UninstallHooks()
        {
            if (_mouseHook != IntPtr.Zero) { Native.UnhookWindowsHookEx(_mouseHook); _mouseHook = IntPtr.Zero; }
            if (_kbdHook != IntPtr.Zero) { Native.UnhookWindowsHookEx(_kbdHook); _kbdHook = IntPtr.Zero; }
        }

        private void StdinLoop()
        {
            try
            {
                string line;
                while (_running && (line = Console.In.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    try
                    {
                        Dictionary<string, object> msg = MiniJson.Parse(line) as Dictionary<string, object>;
                        if (msg != null) HandleCommand(msg);
                    }
                    catch (Exception ex)
                    {
                        EmitError("stdin-parse: " + ex.Message);
                    }
                }
            }
            catch { }
            // Parent closed stdin -> immediately unhook and exit so hooks never orphan
            _running = false;
            try
            {
                if (_form != null && _form.IsHandleCreated)
                    _form.BeginInvoke((Action)delegate { ReturnToLocal(false); Application.Exit(); });
            }
            catch { }
            Thread.Sleep(100);
            Environment.Exit(0);
        }

        private void HandleCommand(Dictionary<string, object> msg)
        {
            string type = MiniJson.GetStr(msg, "type", "");
            if (type == "config")
            {
                ApplyConfig(msg);
            }
            else if (type == "layout")
            {
                List<string> newLayout = MiniJson.GetStrList(msg, "layout");
                string edgeMode = MiniJson.GetStr(msg, "edgeMode", "");
                bool wrap = MiniJson.GetBool(msg, "wrapAround", _cfg.WrapAround);
                long updatedAt = MiniJson.GetLong(msg, "layoutUpdatedAt", NowMs());
                lock (_cfgLock)
                {
                    if (newLayout.Count > 0) _cfg.Layout = newLayout;
                    if (edgeMode == "horizontal" || edgeMode == "vertical") _cfg.EdgeMode = edgeMode;
                    _cfg.WrapAround = wrap;
                    _cfg.LayoutUpdatedAt = updatedAt;
                }
                BroadcastLayout();
                RefreshHookSnapshot();
                EmitStatus();
            }
            else if (type == "connect" || type == "pair")
            {
                string host = MiniJson.GetStr(msg, "host", "").Trim();
                int port = MiniJson.GetInt(msg, "port", _cfg.Port);
                string targetDeviceId = MiniJson.GetStr(msg, "deviceId", "").Trim();
                string targetName = MiniJson.GetStr(msg, "deviceName", "").Trim();
                if (host.Length > 0 && port > 0 && port <= 65535)
                {
                    _dialError = "";
                    EmitStatus();
                    ThreadPool.QueueUserWorkItem(delegate { ConnectOrPairTarget(host, port, targetDeviceId, targetName, true); });
                }
            }
            else if (type == "pairRespond")
            {
                string reqId = MiniJson.GetStr(msg, "requestId", "").Trim();
                bool accept = MiniJson.GetBool(msg, "accept", false);
                if (reqId.Length > 0) ResolvePairRequest(reqId, accept);
            }
            else if (type == "unpair")
            {
                string devId = MiniJson.GetStr(msg, "deviceId", "").Trim();
                if (devId.Length > 0) UnpairTrustedPeer(devId);
            }
            else if (type == "scan")
            {
                ThreadPool.QueueUserWorkItem(delegate { TriggerImmediateScan(); });
            }
            else if (type == "release")
            {
                InvokeOnUi(delegate { ReturnToLocal(true); });
            }
            else if (type == "status")
            {
                EmitStatus();
            }
            else if (type == "quit")
            {
                _running = false;
                InvokeOnUi(delegate { ReturnToLocal(true); Application.Exit(); });
            }
        }

        private void ApplyConfig(Dictionary<string, object> msg)
        {
            bool needRestartNet = false;
            lock (_cfgLock)
            {
                string devId = MiniJson.GetStr(msg, "deviceId", _cfg.DeviceId).Trim();
                if (devId.Length > 0) _cfg.DeviceId = devId;
                else if (_cfg.DeviceId.Length == 0) _cfg.DeviceId = Guid.NewGuid().ToString("N").Substring(0, 12);

                string devName = MiniJson.GetStr(msg, "deviceName", _cfg.DeviceName).Trim();
                if (devName.Length > 0) _cfg.DeviceName = devName;

                int newPort = MiniJson.GetInt(msg, "port", _cfg.Port);
                if (newPort < 1024 || newPort > 65535) newPort = 24800;
                if (newPort != _cfg.Port || _listeningPort != newPort)
                {
                    _cfg.Port = newPort;
                    needRestartNet = true;
                }

                string edgeMode = MiniJson.GetStr(msg, "edgeMode", _cfg.EdgeMode);
                if (edgeMode == "horizontal" || edgeMode == "vertical") _cfg.EdgeMode = edgeMode;
                _cfg.WrapAround = MiniJson.GetBool(msg, "wrapAround", _cfg.WrapAround);
                _cfg.ClipboardText = MiniJson.GetBool(msg, "clipboardText", _cfg.ClipboardText);
                _cfg.ClipboardImage = MiniJson.GetBool(msg, "clipboardImage", _cfg.ClipboardImage);
                _cfg.ClipboardFiles = MiniJson.GetBool(msg, "clipboardFiles", _cfg.ClipboardFiles);
                int maxMb = MiniJson.GetInt(msg, "maxFileMb", _cfg.MaxFileMb);
                _cfg.MaxFileMb = Math.Max(1, Math.Min(200, maxMb));

                List<string> layout = MiniJson.GetStrList(msg, "layout");
                long upd = MiniJson.GetLong(msg, "layoutUpdatedAt", _cfg.LayoutUpdatedAt);
                if (layout.Count > 0 && upd >= _cfg.LayoutUpdatedAt)
                {
                    _cfg.Layout = layout;
                    _cfg.LayoutUpdatedAt = upd;
                }

                List<ManualPeerSpec> manuals = new List<ManualPeerSpec>();
                object mpObj;
                if (msg.TryGetValue("manualPeers", out mpObj) && mpObj is List<object>)
                {
                    foreach (object item in (List<object>)mpObj)
                    {
                        Dictionary<string, object> md = item as Dictionary<string, object>;
                        if (md != null)
                        {
                            string h = MiniJson.GetStr(md, "host", "").Trim();
                            int p = MiniJson.GetInt(md, "port", _cfg.Port);
                            if (h.Length > 0) manuals.Add(new ManualPeerSpec { Host = h, Port = p > 0 ? p : _cfg.Port });
                        }
                    }
                }
                _cfg.ManualPeers = manuals;

                List<ManualPeerSpec> recents = new List<ManualPeerSpec>();
                object rpObj;
                if (msg.TryGetValue("recentPeers", out rpObj) && rpObj is List<object>)
                {
                    foreach (object item in (List<object>)rpObj)
                    {
                        Dictionary<string, object> rd = item as Dictionary<string, object>;
                        if (rd != null)
                        {
                            string h = MiniJson.GetStr(rd, "host", "").Trim();
                            int p = MiniJson.GetInt(rd, "port", _cfg.Port);
                            if (h.Length > 0) recents.Add(new ManualPeerSpec { Host = h, Port = p > 0 ? p : _cfg.Port });
                        }
                    }
                }
                _cfg.RecentPeers = recents;
            }

            // Sync trusted peers (preserving existing derived KeyMaterials when pairKey is unchanged)
            object tpObj;
            if (msg.TryGetValue("trustedPeers", out tpObj) && tpObj is List<object>)
            {
                List<string> removedIds = new List<string>();
                lock (_trustLock)
                {
                    HashSet<string> incomingIds = new HashSet<string>(StringComparer.Ordinal);
                    foreach (object item in (List<object>)tpObj)
                    {
                        Dictionary<string, object> td = item as Dictionary<string, object>;
                        if (td == null) continue;
                        string id = MiniJson.GetStr(td, "deviceId", "").Trim();
                        string pairKey = MiniJson.GetStr(td, "pairKey", "").Trim();
                        if (id.Length == 0 || pairKey.Length == 0) continue;
                        incomingIds.Add(id);
                        TrustedPeerEntry existing;
                        if (_trustedById.TryGetValue(id, out existing) && string.Equals(existing.PairKey, pairKey, StringComparison.Ordinal))
                        {
                            string dn = MiniJson.GetStr(td, "deviceName", existing.DeviceName).Trim();
                            string ip = MiniJson.GetStr(td, "ip", existing.Ip).Trim();
                            int pr = MiniJson.GetInt(td, "port", existing.Port);
                            if (dn.Length > 0) existing.DeviceName = dn;
                            if (ip.Length > 0) existing.Ip = ip;
                            if (pr >= 1024 && pr <= 65535) existing.Port = pr;
                            continue;
                        }
                        if (existing != null && existing.KeyMaterial != null)
                        {
                            _trustedByFp.Remove(existing.KeyMaterial.FingerprintHex);
                        }
                        CryptoBox.KeyMaterial km = CryptoBox.Derive(pairKey);
                        if (km == null) continue;
                        TrustedPeerEntry entry = new TrustedPeerEntry
                        {
                            DeviceId = id,
                            DeviceName = MiniJson.GetStr(td, "deviceName", id).Trim(),
                            Ip = MiniJson.GetStr(td, "ip", "").Trim(),
                            Port = MiniJson.GetInt(td, "port", _cfg.Port),
                            PairKey = pairKey,
                            PairedAt = MiniJson.GetLong(td, "pairedAt", NowMs()),
                            KeyMaterial = km,
                        };
                        _trustedById[id] = entry;
                        _trustedByFp[km.FingerprintHex] = entry;
                    }
                    foreach (string oldId in new List<string>(_trustedById.Keys))
                    {
                        if (!incomingIds.Contains(oldId))
                        {
                            TrustedPeerEntry rem = _trustedById[oldId];
                            _trustedById.Remove(oldId);
                            if (rem != null && rem.KeyMaterial != null) _trustedByFp.Remove(rem.KeyMaterial.FingerprintHex);
                            removedIds.Add(oldId);
                        }
                    }
                }
                foreach (string rid in removedIds)
                {
                    PeerConnection active = GetPeer(rid);
                    if (active != null) active.Close();
                }
            }

            if (needRestartNet || _tcpListener == null)
            {
                RestartNetwork();
            }
            RefreshHookSnapshot();
            bool skipManualDial = MiniJson.GetBool(msg, "skipManualDial", false);
            if (!skipManualDial)
            {
                // Proactively reconnect to already trusted peers that have a known IP
                foreach (TrustedPeerEntry tp in SnapshotTrustedPeers())
                {
                    if (!string.IsNullOrEmpty(tp.Ip) && GetPeer(tp.DeviceId) == null)
                    {
                        TrustedPeerEntry target = tp;
                        ThreadPool.QueueUserWorkItem(delegate { DialTrustedPeer(target.Ip, target.Port, target, false); });
                    }
                }
            }
            EmitStatus();
        }

        private List<TrustedPeerEntry> SnapshotTrustedPeers()
        {
            lock (_trustLock) { return new List<TrustedPeerEntry>(_trustedById.Values); }
        }

        private TrustedPeerEntry GetTrustedById(string deviceId)
        {
            if (string.IsNullOrEmpty(deviceId)) return null;
            lock (_trustLock)
            {
                TrustedPeerEntry e;
                return _trustedById.TryGetValue(deviceId, out e) ? e : null;
            }
        }

        private TrustedPeerEntry GetTrustedByIp(string host)
        {
            if (string.IsNullOrEmpty(host)) return null;
            lock (_trustLock)
            {
                foreach (TrustedPeerEntry e in _trustedById.Values)
                {
                    if (string.Equals(e.Ip, host, StringComparison.OrdinalIgnoreCase)) return e;
                }
            }
            return null;
        }

        private TrustedPeerEntry GetTrustedByFp(string fpHex)
        {
            if (string.IsNullOrEmpty(fpHex)) return null;
            lock (_trustLock)
            {
                TrustedPeerEntry e;
                return _trustedByFp.TryGetValue(fpHex, out e) ? e : null;
            }
        }

        private TrustedPeerEntry RegisterTrustedPeer(string deviceId, string deviceName, string ip, int port, string pairKey)
        {
            CryptoBox.KeyMaterial km = CryptoBox.Derive(pairKey);
            if (km == null || string.IsNullOrEmpty(deviceId)) return null;
            long now = NowMs();
            TrustedPeerEntry entry = new TrustedPeerEntry
            {
                DeviceId = deviceId,
                DeviceName = string.IsNullOrEmpty(deviceName) ? deviceId : deviceName,
                Ip = ip ?? "",
                Port = (port >= 1024 && port <= 65535) ? port : _cfg.Port,
                PairKey = pairKey,
                PairedAt = now,
                KeyMaterial = km,
            };
            lock (_trustLock)
            {
                TrustedPeerEntry prev;
                if (_trustedById.TryGetValue(deviceId, out prev) && prev.KeyMaterial != null)
                {
                    _trustedByFp.Remove(prev.KeyMaterial.FingerprintHex);
                }
                _trustedById[deviceId] = entry;
                _trustedByFp[km.FingerprintHex] = entry;
            }
            Emit(new Dictionary<string, object>
            {
                { "type", "trustedPeerAdded" },
                { "deviceId", entry.DeviceId },
                { "deviceName", entry.DeviceName },
                { "ip", entry.Ip },
                { "port", entry.Port },
                { "pairKey", entry.PairKey },
                { "pairedAt", entry.PairedAt },
            });
            return entry;
        }

        private void UnpairTrustedPeer(string deviceId)
        {
            lock (_trustLock)
            {
                TrustedPeerEntry prev;
                if (_trustedById.TryGetValue(deviceId, out prev))
                {
                    _trustedById.Remove(deviceId);
                    if (prev.KeyMaterial != null) _trustedByFp.Remove(prev.KeyMaterial.FingerprintHex);
                }
            }
            PeerConnection active = GetPeer(deviceId);
            if (active != null) active.Close();
            EmitStatus();
        }

        private void CloseAllPeers()
        {
            List<PeerConnection> copy;
            lock (_peersLock)
            {
                copy = new List<PeerConnection>(_peers.Values);
                _peers.Clear();
            }
            foreach (PeerConnection p in copy) p.Close();
        }

        private void StopNetwork()
        {
            try { if (_tcpListener != null) _tcpListener.Stop(); } catch { }
            _tcpListener = null;
            try { if (_udpReceiver != null) _udpReceiver.Close(); } catch { }
            _udpReceiver = null;
            lock (_joinedMcastIps) { _joinedMcastIps.Clear(); }
            _listeningPort = 0;
            CloseAllPeers();
        }

        private void EnsureMulticastMemberships(UdpClient udp, List<LocalIpv4Iface> ifaces)
        {
            if (udp == null) return;
            lock (_joinedMcastIps)
            {
                if (ifaces != null)
                {
                    foreach (LocalIpv4Iface iface in ifaces)
                    {
                        string key = iface.Address.ToString();
                        if (_joinedMcastIps.Contains(key)) continue;
                        try
                        {
                            udp.JoinMulticastGroup(NetworkDiscoveryHelper.MulticastGroup, iface.Address);
                            _joinedMcastIps.Add(key);
                        }
                        catch { }
                    }
                }
                if (_joinedMcastIps.Count == 0)
                {
                    try
                    {
                        udp.JoinMulticastGroup(NetworkDiscoveryHelper.MulticastGroup);
                        _joinedMcastIps.Add("*");
                    }
                    catch { }
                }
            }
        }

        private void RestartNetwork()
        {
            StopNetwork();
            int port;
            lock (_cfgLock) { port = _cfg.Port; }
            try
            {
                _tcpListener = new TcpListener(IPAddress.Any, port);
                _tcpListener.Server.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
                _tcpListener.Start();
                _listeningPort = port;
                _listenError = "";

                _tcpAcceptThread = new Thread(TcpAcceptLoop) { IsBackground = true };
                _tcpAcceptThread.Start();
            }
            catch (Exception ex)
            {
                _listenError = "TCP监听端口 " + port + " 失败: " + ex.Message;
                EmitError(_listenError);
            }

            try
            {
                UdpClient udp = new UdpClient();
                udp.ExclusiveAddressUse = false;
                udp.Client.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
                NetworkDiscoveryHelper.DisableUdpConnReset(udp.Client);
                udp.Client.Bind(new IPEndPoint(IPAddress.Any, port));
                udp.EnableBroadcast = true;
                try { udp.MulticastLoopback = false; } catch { }
                try { udp.Client.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastTimeToLive, 4); } catch { }
                EnsureMulticastMemberships(udp, NetworkDiscoveryHelper.GetActiveIpv4Interfaces());
                _udpReceiver = udp;

                _udpRecvThread = new Thread(UdpReceiveLoop) { IsBackground = true };
                _udpRecvThread.Start();
            }
            catch (Exception ex)
            {
                // UDP discovery failure is non-fatal (manual IP still works)
                EmitError("UDP局域网发现绑定失败(仍可手动输入IP连接): " + ex.Message);
            }
        }

        private void TcpAcceptLoop()
        {
            TcpListener listener = _tcpListener;
            while (_running && listener != null)
            {
                try
                {
                    TcpClient client = listener.AcceptTcpClient();
                    string remoteIp = "";
                    try
                    {
                        IPEndPoint rep = client.Client.RemoteEndPoint as IPEndPoint;
                        if (rep != null) remoteIp = rep.Address.ToString();
                    }
                    catch { }
                    // Cap concurrent unauthenticated inbound connections (global + per source IP)
                    if (!_preAuthGate.TryEnter(remoteIp))
                    {
                        try { client.Close(); } catch { }
                        continue;
                    }
                    string gateIp = remoteIp;
                    Thread t = new Thread((ThreadStart)delegate { HandleInboundConnection(client, gateIp); }) { IsBackground = true, Priority = ThreadPriority.AboveNormal };
                    try { t.Start(); }
                    catch
                    {
                        _preAuthGate.Leave(gateIp);
                        try { client.Close(); } catch { }
                        throw;
                    }
                }
                catch
                {
                    if (!_running || listener != _tcpListener) break;
                    Thread.Sleep(200);
                }
            }
        }

        private void ConnectOrPairTarget(string host, int port, string targetDeviceId, string targetName, bool forceLog)
        {
            TrustedPeerEntry trusted = !string.IsNullOrEmpty(targetDeviceId)
                ? GetTrustedById(targetDeviceId)
                : GetTrustedByIp(host);
            if (trusted != null && trusted.KeyMaterial != null)
            {
                // Already trusted -> try direct encrypted connection; if remote unpaired us, fall through to interactive pairing
                if (DialTrustedPeerSync(host, port, trusted, false)) return;
            }
            InitiateInteractivePair(host, port, targetDeviceId, targetName, forceLog);
        }

        private void DialTrustedPeer(string host, int port, TrustedPeerEntry trusted, bool forceLog)
        {
            DialTrustedPeerSync(host, port, trusted, forceLog);
        }

        private bool DialTrustedPeerSync(string host, int port, TrustedPeerEntry trusted, bool forceLog)
        {
            if (trusted == null || trusted.KeyMaterial == null) return false;
            string key = "enc:" + host + ":" + port;
            lock (_dialing)
            {
                if (_dialing.Contains(key)) return false;
                _dialing.Add(key);
            }
            try
            {
                TcpClient client = new TcpClient();
                IAsyncResult ar = client.BeginConnect(host, port, null, null);
                if (!ar.AsyncWaitHandle.WaitOne(2200))
                {
                    try { client.Close(); } catch { }
                    if (forceLog)
                    {
                        _dialError = "连接 " + host + ":" + port + " 超时（请确认对方已开启无界键鼠且防火墙放行端口 " + port + "）";
                        EmitError(_dialError);
                        EmitStatus();
                    }
                    return false;
                }
                client.EndConnect(ar);
                NetworkStream ns = client.GetStream();
                byte[] header = new byte[1 + 16];
                header[0] = WIRE_MODE_ENCRYPTED;
                Buffer.BlockCopy(trusted.KeyMaterial.FingerprintBytes, 0, header, 1, 16);
                ns.Write(header, 0, header.Length);
                string dialedHost = host;
                bool reportErr = forceLog;
                TrustedPeerEntry trustRef = trusted;
                ManualResetEventSlim authDone = new ManualResetEventSlim(false);
                bool[] authResult = new bool[1];
                Thread t = new Thread((ThreadStart)delegate
                {
                    HandleEncryptedConnection(client, true, null, reportErr, dialedHost, trustRef, authDone, authResult);
                }) { IsBackground = true, Priority = ThreadPriority.AboveNormal };
                t.Start();
                authDone.Wait(2800);
                return authResult[0];
            }
            catch (Exception ex)
            {
                if (forceLog)
                {
                    _dialError = "连接 " + host + ":" + port + " 失败: " + ex.Message;
                    EmitError(_dialError);
                    EmitStatus();
                }
                return false;
            }
            finally
            {
                lock (_dialing) { _dialing.Remove(key); }
            }
        }

        private static void WritePlainJsonFrame(Stream s, object obj)
        {
            byte[] utf8 = Encoding.UTF8.GetBytes(MiniJson.Serialize(obj));
            byte[] lenBuf = new byte[4];
            PacketCodec.WriteInt32BE(lenBuf, 0, utf8.Length);
            s.Write(lenBuf, 0, 4);
            s.Write(utf8, 0, utf8.Length);
            s.Flush();
        }

        private static Dictionary<string, object> ReadPlainJsonFrame(Stream s, int maxBytes)
        {
            byte[] lenBuf = new byte[4];
            if (!PacketCodec.ReadExact(s, lenBuf, 4)) return null;
            int len = PacketCodec.ReadInt32BE(lenBuf, 0);
            if (len <= 0 || len > maxBytes) return null;
            byte[] buf = new byte[len];
            if (!PacketCodec.ReadExact(s, buf, len)) return null;
            return MiniJson.Parse(Encoding.UTF8.GetString(buf)) as Dictionary<string, object>;
        }

        private void InitiateInteractivePair(string host, int port, string targetDeviceId, string targetName, bool forceLog)
        {
            string key = "pair:" + host + ":" + port;
            lock (_dialing)
            {
                if (_dialing.Contains(key)) return;
                _dialing.Add(key);
            }
            TcpClient client = null;
            RSACryptoServiceProvider rsa = null;
            try
            {
                _pendingOutboundPair = new Dictionary<string, object>
                {
                    { "host", host },
                    { "port", port },
                    { "deviceId", targetDeviceId ?? "" },
                    { "deviceName", string.IsNullOrEmpty(targetName) ? host : targetName },
                };
                _dialError = "";
                EmitStatus();

                client = new TcpClient();
                IAsyncResult ar = client.BeginConnect(host, port, null, null);
                if (!ar.AsyncWaitHandle.WaitOne(2500))
                {
                    try { client.Close(); } catch { }
                    if (forceLog)
                    {
                        _dialError = "连接 " + host + ":" + port + " 超时（请确认对方已开启无界键鼠且防火墙放行端口 " + port + "）";
                        EmitError(_dialError);
                    }
                    return;
                }
                client.EndConnect(ar);
                client.NoDelay = true;
                client.ReceiveTimeout = PAIR_TIMEOUT_MS + 3000;
                client.SendTimeout = 4000;

                string pubXml;
                rsa = CryptoBox.CreateEphemeralRsa(out pubXml);
                string myId, myName;
                int myPort;
                lock (_cfgLock) { myId = _cfg.DeviceId; myName = _cfg.DeviceName; myPort = _cfg.Port; }
                Rectangle vb = Native.GetVirtualBounds();

                NetworkStream ns = client.GetStream();
                ns.WriteByte(WIRE_MODE_PAIR);
                WritePlainJsonFrame(ns, new Dictionary<string, object>
                {
                    { "deviceId", myId },
                    { "deviceName", myName },
                    { "port", myPort },
                    { "screenW", vb.Width },
                    { "screenH", vb.Height },
                    { "rsaPubXml", pubXml },
                });

                Dictionary<string, object> resp = ReadPlainJsonFrame(ns, PreAuthGate.MaxPreAuthFrameBytes);
                if (resp == null)
                {
                    if (forceLog)
                    {
                        _dialError = "对方关闭了连接请求（请确认对方已更新到新版无界键鼠）";
                        EmitError(_dialError);
                    }
                    return;
                }
                bool ok = MiniJson.GetBool(resp, "ok", false);
                if (!ok)
                {
                    string reason = MiniJson.GetStr(resp, "reason", "rejected");
                    if (forceLog)
                    {
                        _dialError = reason == "timeout" ? "等待对方同意超时" : "对方已拒绝连接请求";
                        EmitError(_dialError);
                    }
                    return;
                }

                string remoteId = MiniJson.GetStr(resp, "deviceId", "").Trim();
                string remoteName = MiniJson.GetStr(resp, "deviceName", remoteId).Trim();
                int remotePort = MiniJson.GetInt(resp, "port", port);
                string encKeyB64 = MiniJson.GetStr(resp, "encryptedKey", "").Trim();
                if (remoteId.Length == 0 || encKeyB64.Length == 0)
                {
                    if (forceLog) { _dialError = "配对协商返回数据无效"; EmitError(_dialError); }
                    return;
                }
                byte[] decKeyBytes = CryptoBox.RsaDecrypt(rsa, Convert.FromBase64String(encKeyB64));
                string pairKey = Encoding.UTF8.GetString(decKeyBytes).Trim();
                TrustedPeerEntry trusted = RegisterTrustedPeer(remoteId, remoteName, host, remotePort > 0 ? remotePort : port, pairKey);
                try { client.Close(); } catch { }
                client = null;
                _pendingOutboundPair = null;
                EmitStatus();
                if (trusted != null)
                {
                    DialTrustedPeerSync(host, trusted.Port, trusted, forceLog);
                }
            }
            catch (Exception ex)
            {
                if (forceLog)
                {
                    _dialError = "向 " + host + ":" + port + " 发起连接失败: " + ex.Message;
                    EmitError(_dialError);
                }
            }
            finally
            {
                _pendingOutboundPair = null;
                try { if (rsa != null) rsa.Dispose(); } catch { }
                try { if (client != null) client.Close(); } catch { }
                lock (_dialing) { _dialing.Remove(key); }
                EmitStatus();
            }
        }

        private void HandleInboundConnection(TcpClient client, string gateIp)
        {
            int gateHeld = gateIp != null ? 1 : 0;
            Action releaseGate = delegate
            {
                if (Interlocked.Exchange(ref gateHeld, 0) == 1) _preAuthGate.Leave(gateIp);
            };
            try
            {
                client.NoDelay = true;
                client.ReceiveTimeout = 5000;
                client.SendTimeout = 4000;
                NetworkStream ns = client.GetStream();
                int mode = ns.ReadByte();
                if (mode == WIRE_MODE_ENCRYPTED)
                {
                    byte[] fpBytes = new byte[16];
                    if (!PacketCodec.ReadExact(ns, fpBytes, 16)) { client.Close(); return; }
                    string fpHex = CryptoBox.ToHex(fpBytes);
                    TrustedPeerEntry trusted = GetTrustedByFp(fpHex);
                    if (trusted == null || trusted.KeyMaterial == null) { client.Close(); return; }
                    client.ReceiveTimeout = 0;
                    // Hand gate ownership to HandleEncryptedConnection
                    int transferred = Interlocked.Exchange(ref gateHeld, 0);
                    HandleEncryptedConnection(client, false, transferred == 1 ? gateIp : null, false, null, trusted, null, null);
                    return;
                }
                if (mode == WIRE_MODE_PAIR)
                {
                    HandleInboundPairRequest(client, ns);
                    return;
                }
                client.Close();
            }
            catch
            {
                try { client.Close(); } catch { }
            }
            finally
            {
                releaseGate();
            }
        }

        private void HandleInboundPairRequest(TcpClient client, NetworkStream ns)
        {
            PendingPairRequest req = null;
            try
            {
                Dictionary<string, object> doc = ReadPlainJsonFrame(ns, PreAuthGate.MaxPreAuthFrameBytes);
                if (doc == null) { client.Close(); return; }

                string remoteId = MiniJson.GetStr(doc, "deviceId", "").Trim();
                string remoteName = MiniJson.GetStr(doc, "deviceName", remoteId).Trim();
                int remotePort = MiniJson.GetInt(doc, "port", _cfg.Port);
                int screenW = MiniJson.GetInt(doc, "screenW", 1920);
                int screenH = MiniJson.GetInt(doc, "screenH", 1080);
                string rsaPubXml = MiniJson.GetStr(doc, "rsaPubXml", "").Trim();

                string myId;
                lock (_cfgLock) { myId = _cfg.DeviceId; }
                if (remoteId.Length == 0 || string.Equals(remoteId, myId, StringComparison.Ordinal) || rsaPubXml.Length < 100 || rsaPubXml.Length > 4096)
                {
                    client.Close();
                    return;
                }

                IPEndPoint ep = client.Client.RemoteEndPoint as IPEndPoint;
                string remoteIp = ep != null ? ep.Address.ToString() : "";
                req = new PendingPairRequest
                {
                    RequestId = "pr_" + Guid.NewGuid().ToString("N").Substring(0, 12),
                    DeviceId = remoteId,
                    DeviceName = string.IsNullOrEmpty(remoteName) ? remoteIp : remoteName,
                    RemoteIp = remoteIp,
                    RemotePort = (remotePort >= 1024 && remotePort <= 65535) ? remotePort : _cfg.Port,
                    ScreenW = screenW,
                    ScreenH = screenH,
                    RsaPubXml = rsaPubXml,
                    CreatedAtMs = NowMs(),
                    Client = client,
                    Stream = ns,
                };

                lock (_pairReqLock)
                {
                    if (_pendingPairRequests.Count >= 4)
                    {
                        WritePlainJsonFrame(ns, new Dictionary<string, object> { { "ok", false }, { "reason", "busy" } });
                        client.Close();
                        req = null;
                        return;
                    }
                    foreach (PendingPairRequest existing in _pendingPairRequests.Values)
                    {
                        if (string.Equals(existing.DeviceId, remoteId, StringComparison.Ordinal))
                        {
                            WritePlainJsonFrame(ns, new Dictionary<string, object> { { "ok", false }, { "reason", "busy" } });
                            client.Close();
                            req = null;
                            return;
                        }
                    }
                    _pendingPairRequests[req.RequestId] = req;
                }

                // Notify web UI (for floating web prompt + settings banner) AND show Windows desktop approval dialog
                Emit(new Dictionary<string, object>
                {
                    { "type", "pairRequest" },
                    { "requestId", req.RequestId },
                    { "deviceId", req.DeviceId },
                    { "deviceName", req.DeviceName },
                    { "ip", req.RemoteIp },
                    { "port", req.RemotePort },
                    { "screenW", req.ScreenW },
                    { "screenH", req.ScreenH },
                    { "createdAt", req.CreatedAtMs },
                });
                EmitStatus();

                PendingPairRequest dialogReq = req;
                InvokeOnUi(delegate
                {
                    if (!_running || dialogReq.Decision != 0) return;
                    PairApprovalForm dlg = new PairApprovalForm(
                        dialogReq.DeviceName,
                        dialogReq.RemoteIp,
                        dialogReq.ScreenW,
                        dialogReq.ScreenH,
                        delegate(bool accepted) { ResolvePairRequest(dialogReq.RequestId, accepted); }
                    );
                    dialogReq.DialogForm = dlg;
                    dlg.Show();
                });

                bool signaled = req.DecisionEvent.Wait(PAIR_TIMEOUT_MS);
                if (!signaled && req.Decision == 0)
                {
                    req.Decision = -2;
                }

                if (req.Decision == 1 && _running)
                {
                    string pairKey = CryptoBox.GenerateRandomPairKey();
                    byte[] encKey = CryptoBox.RsaEncrypt(req.RsaPubXml, Encoding.UTF8.GetBytes(pairKey));
                    string myName;
                    int myPort;
                    lock (_cfgLock) { myName = _cfg.DeviceName; myPort = _cfg.Port; }
                    Rectangle vb = Native.GetVirtualBounds();

                    RegisterTrustedPeer(req.DeviceId, req.DeviceName, req.RemoteIp, req.RemotePort, pairKey);
                    WritePlainJsonFrame(ns, new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "deviceId", myId },
                        { "deviceName", myName },
                        { "port", myPort },
                        { "screenW", vb.Width },
                        { "screenH", vb.Height },
                        { "encryptedKey", Convert.ToBase64String(encKey) },
                    });
                }
                else
                {
                    string reason = req.Decision == -2 ? "timeout" : "rejected";
                    try { WritePlainJsonFrame(ns, new Dictionary<string, object> { { "ok", false }, { "reason", reason } }); } catch { }
                }
            }
            catch { }
            finally
            {
                if (req != null)
                {
                    lock (_pairReqLock) { _pendingPairRequests.Remove(req.RequestId); }
                    PendingPairRequest closeReq = req;
                    InvokeOnUi(delegate
                    {
                        PairApprovalForm dlg = closeReq.DialogForm as PairApprovalForm;
                        if (dlg != null) dlg.CloseSilently();
                    });
                    Emit(new Dictionary<string, object>
                    {
                        { "type", "pairRequestClosed" },
                        { "requestId", req.RequestId },
                    });
                    try { req.DecisionEvent.Dispose(); } catch { }
                    EmitStatus();
                }
                try { client.Close(); } catch { }
            }
        }

        private void ResolvePairRequest(string requestId, bool accept)
        {
            PendingPairRequest req = null;
            lock (_pairReqLock)
            {
                _pendingPairRequests.TryGetValue(requestId, out req);
            }
            if (req == null) return;
            if (req.Decision == 0)
            {
                req.Decision = accept ? 1 : -1;
                try { req.DecisionEvent.Set(); } catch { }
            }
            InvokeOnUi(delegate
            {
                PairApprovalForm dlg = req.DialogForm as PairApprovalForm;
                if (dlg != null) dlg.CloseSilently();
            });
        }

        private void HandleEncryptedConnection(TcpClient client, bool outbound, string gateIp, bool reportError, string dialedHost, TrustedPeerEntry trusted, ManualResetEventSlim authDone, bool[] authResult)
        {
            PeerConnection peer = new PeerConnection();
            peer.DialedHost = dialedHost ?? "";
            peer.KeyMaterial = trusted != null ? trusted.KeyMaterial : null;
            peer.ExpectedDeviceId = trusted != null ? trusted.DeviceId : "";
            bool preAuthMacError = false;
            // gateIp != null means this inbound connection holds a PreAuthGate slot until it authenticates or ends
            int gateHeld = gateIp != null ? 1 : 0;
            Action releaseGate = delegate
            {
                if (Interlocked.Exchange(ref gateHeld, 0) == 1) _preAuthGate.Leave(gateIp);
            };
            // Absolute deadline: a connection that has not authenticated within PreAuthDeadlineMs is dropped,
            // even if it keeps trickling bytes. Authenticated peers rely on the existing heartbeat timeout instead.
            System.Threading.Timer authDeadline = new System.Threading.Timer(delegate
            {
                if (!peer.Authenticated) peer.Close();
            }, null, PreAuthGate.PreAuthDeadlineMs, Timeout.Infinite);
            try
            {
                client.NoDelay = true;
                client.SendTimeout = 4000;
                client.ReceiveBufferSize = 64 * 1024;
                client.SendBufferSize = 64 * 1024;
                IPEndPoint ep = client.Client.RemoteEndPoint as IPEndPoint;
                peer.Client = client;
                peer.Stream = client.GetStream();
                peer.Stream.WriteTimeout = 4000;
                peer.RemoteIp = ep != null ? ep.Address.ToString() : "";
                peer.RemotePort = ep != null ? ep.Port : 0;
                peer.ConnectedAtMs = NowMs();
                peer.LastSeenMs = peer.ConnectedAtMs;
                peer.ExpectedNonce = Guid.NewGuid().ToString("N");

                string myId, myName, edgeMode;
                List<string> layout;
                long layoutUpd;
                bool wrap;
                lock (_cfgLock)
                {
                    myId = _cfg.DeviceId;
                    myName = _cfg.DeviceName;
                    edgeMode = _cfg.EdgeMode;
                    layout = new List<string>(_cfg.Layout);
                    layoutUpd = _cfg.LayoutUpdatedAt;
                    wrap = _cfg.WrapAround;
                }
                if (peer.KeyMaterial == null) { peer.Close(); return; }

                Rectangle vb = Native.GetVirtualBounds();
                Dictionary<string, object> hello = new Dictionary<string, object>
                {
                    { "deviceId", myId },
                    { "deviceName", myName },
                    { "screenW", vb.Width },
                    { "screenH", vb.Height },
                    { "edgeMode", edgeMode },
                    { "wrapAround", wrap },
                    { "layout", layout },
                    { "layoutUpdatedAt", layoutUpd },
                    { "nonce", peer.ExpectedNonce },
                };
                peer.SendEncrypted(PacketCodec.BuildJson(MsgType.HELLO, hello));

                byte[] lenBuf = new byte[4];
                byte[] smallBody = new byte[4096];
                Action touchPeer = delegate { peer.LastSeenMs = NowMs(); };
                using (BufferedStream readStream = new BufferedStream(peer.Stream, 16 * 1024))
                {
                    while (_running && !peer.Closed)
                    {
                        if (!PacketCodec.ReadExact(readStream, lenBuf, 4)) break;
                        int bodyLen = PacketCodec.ReadInt32BE(lenBuf, 0);
                        // Before authentication only small handshake frames are allowed, so an unauthenticated
                        // peer can no longer make us allocate up to 128MB per connection.
                        if (bodyLen < 64 || bodyLen > PreAuthGate.MaxFrameBytes(peer.Authenticated)) break;
                        byte[] body = bodyLen <= smallBody.Length ? smallBody : new byte[bodyLen];
                        if (!PacketCodec.ReadExact(readStream, body, bodyLen, touchPeer)) break;

                        byte[] plain = CryptoBox.DecryptFramePayload(peer.KeyMaterial, body, bodyLen);
                        if (plain == null || plain.Length < 1)
                        {
                            if (!peer.Authenticated) preAuthMacError = true;
                            break; // Bad MAC or wrong key!
                        }

                        peer.LastSeenMs = NowMs();
                        ProcessPeerFrame(peer, plain);
                        if (peer.Authenticated && authDeadline != null)
                        {
                            try { authDeadline.Dispose(); } catch { }
                            authDeadline = null;
                            releaseGate();
                            if (authResult != null) authResult[0] = true;
                            if (authDone != null) { try { authDone.Set(); } catch { } }
                        }
                    }
                }
            }
            catch { }
            finally
            {
                if (authDeadline != null) { try { authDeadline.Dispose(); } catch { } }
                if (authDone != null) { try { authDone.Set(); } catch { } }
                releaseGate();
                bool wasRemoved = false;
                lock (_peersLock)
                {
                    PeerConnection existing;
                    if (!string.IsNullOrEmpty(peer.DeviceId) && _peers.TryGetValue(peer.DeviceId, out existing) && existing == peer)
                    {
                        _peers.Remove(peer.DeviceId);
                        wasRemoved = true;
                    }
                }
                peer.Close();
                if (outbound && reportError && !peer.Authenticated && _running)
                {
                    string targetLabel = !string.IsNullOrEmpty(peer.DialedHost) ? peer.DialedHost : peer.RemoteIp;
                    _dialError = preAuthMacError
                        ? ("连接 " + targetLabel + " 失败：信任密钥已失效，请重新发起配对")
                        : ("连接 " + targetLabel + " 握手失败");
                    EmitError(_dialError);
                    EmitStatus();
                }
                if (wasRemoved)
                {
                    lock (_discoveredAt) { _discoveredAt.Remove(peer.DeviceId); }
                    RefreshHookSnapshot();
                    if (string.Equals(_remoteTargetId, peer.DeviceId, StringComparison.Ordinal))
                    {
                        _remoteTargetId = null;
                        InvokeOnUi(delegate { ReturnToLocal(false); });
                    }
                    if (string.Equals(_controlledById, peer.DeviceId, StringComparison.Ordinal))
                    {
                        _controlledById = null;
                        ReleaseAllInjectedKeys();
                    }
                    EmitStatus();
                }
            }
        }

        private void ProcessPeerFrame(PeerConnection peer, byte[] plain)
        {
            byte msgType = plain[0];
            if (msgType == MsgType.HELLO || msgType == MsgType.HELLO_ACK)
            {
                string json = Encoding.UTF8.GetString(plain, 1, plain.Length - 1);
                Dictionary<string, object> d = MiniJson.Parse(json) as Dictionary<string, object>;
                if (d == null) { peer.Close(); return; }
                string remoteId = MiniJson.GetStr(d, "deviceId", "").Trim();
                string myId;
                lock (_cfgLock) { myId = _cfg.DeviceId; }
                if (remoteId.Length == 0 || string.Equals(remoteId, myId, StringComparison.Ordinal))
                {
                    peer.Close();
                    return;
                }
                if (!string.IsNullOrEmpty(peer.ExpectedDeviceId) && !string.Equals(remoteId, peer.ExpectedDeviceId, StringComparison.Ordinal))
                {
                    peer.Close();
                    return;
                }
                peer.DeviceId = remoteId;
                peer.DeviceName = MiniJson.GetStr(d, "deviceName", remoteId);
                peer.ScreenW = Math.Max(320, MiniJson.GetInt(d, "screenW", 1920));
                peer.ScreenH = Math.Max(240, MiniJson.GetInt(d, "screenH", 1080));

                if (msgType == MsgType.HELLO)
                {
                    string theirNonce = MiniJson.GetStr(d, "nonce", "");
                    Dictionary<string, object> ack;
                    Rectangle vb = Native.GetVirtualBounds();
                    lock (_cfgLock)
                    {
                        ack = new Dictionary<string, object>
                        {
                            { "deviceId", _cfg.DeviceId },
                            { "deviceName", _cfg.DeviceName },
                            { "screenW", vb.Width },
                            { "screenH", vb.Height },
                            { "edgeMode", _cfg.EdgeMode },
                            { "wrapAround", _cfg.WrapAround },
                            { "layout", _cfg.Layout },
                            { "layoutUpdatedAt", _cfg.LayoutUpdatedAt },
                            { "echoNonce", theirNonce },
                        };
                    }
                    peer.SendEncrypted(PacketCodec.BuildJson(MsgType.HELLO_ACK, ack));
                }
                else
                {
                    string echo = MiniJson.GetStr(d, "echoNonce", "");
                    if (!string.Equals(echo, peer.ExpectedNonce, StringComparison.Ordinal))
                    {
                        peer.Close();
                        return;
                    }
                    if (!peer.Authenticated)
                    {
                        peer.Authenticated = true;
                        RegisterAuthenticatedPeer(peer, d);
                    }
                }
                return;
            }

            if (!peer.Authenticated)
            {
                peer.Close();
                return;
            }

            switch (msgType)
            {
                case MsgType.PING:
                    if (plain.Length >= 9)
                    {
                        long ts = PacketCodec.ReadInt64BE(plain, 1);
                        PeerConnection pongPeer = peer;
                        byte[] pongPkt = PacketCodec.BuildInt64(MsgType.PONG, ts);
                        ThreadPool.QueueUserWorkItem(delegate { pongPeer.SendEncrypted(pongPkt); });
                    }
                    break;
                case MsgType.PONG:
                    if (plain.Length >= 9)
                    {
                        long ts = PacketCodec.ReadInt64BE(plain, 1);
                        int rtt = (int)Math.Max(0, Math.Min(9999, NowMs() - ts));
                        peer.RttMs = rtt;
                    }
                    break;
                case MsgType.ENTER:
                    if (plain.Length >= 6)
                    {
                        byte fromSide = plain[1];
                        float ratio = PacketCodec.ReadFloatLE(plain, 2);
                        HandleRemoteEnter(peer, fromSide, ratio);
                    }
                    break;
                case MsgType.LEAVE:
                    if (plain.Length >= 6)
                    {
                        byte exitSide = plain[1];
                        float ratio = PacketCodec.ReadFloatLE(plain, 2);
                        HandleRemoteLeave(peer, exitSide, ratio);
                    }
                    break;
                case MsgType.HANDOFF:
                    if (plain.Length >= 7)
                    {
                        byte exitSide = plain[1];
                        float ratio = PacketCodec.ReadFloatLE(plain, 2);
                        string nextTarget = Encoding.UTF8.GetString(plain, 6, plain.Length - 6);
                        HandleRemoteHandoff(peer, exitSide, ratio, nextTarget);
                    }
                    break;
                case MsgType.RELEASE_KEYS:
                    if (string.Equals(_controlledById, peer.DeviceId, StringComparison.Ordinal))
                        _controlledById = null;
                    ReleaseAllInjectedKeys();
                    break;
                case MsgType.MOUSE_MOVE:
                    if (plain.Length >= 9 && string.Equals(_controlledById, peer.DeviceId, StringComparison.Ordinal))
                    {
                        int dx = PacketCodec.ReadInt32BE(plain, 1);
                        int dy = PacketCodec.ReadInt32BE(plain, 5);
                        InjectMouseMove(peer, dx, dy);
                    }
                    break;
                case MsgType.MOUSE_BTN:
                    if (plain.Length >= 3 && string.Equals(_controlledById, peer.DeviceId, StringComparison.Ordinal))
                    {
                        InjectMouseButton(plain[1], plain[2] != 0);
                    }
                    break;
                case MsgType.MOUSE_WHEEL:
                    if (plain.Length >= 6 && string.Equals(_controlledById, peer.DeviceId, StringComparison.Ordinal))
                    {
                        bool horiz = plain[1] != 0;
                        int delta = PacketCodec.ReadInt32BE(plain, 2);
                        InjectMouseWheel(horiz, delta);
                    }
                    break;
                case MsgType.KEY_EVENT:
                    if (plain.Length >= 10 && string.Equals(_controlledById, peer.DeviceId, StringComparison.Ordinal))
                    {
                        uint vk = (uint)PacketCodec.ReadInt32BE(plain, 1);
                        uint scan = (uint)PacketCodec.ReadInt32BE(plain, 5);
                        byte fl = plain[9];
                        InjectKey(vk, scan, (fl & 1) != 0, (fl & 2) != 0);
                    }
                    break;
                case MsgType.CLIP_TEXT:
                    if (plain.Length >= 33)
                    {
                        byte[] h = new byte[32];
                        Buffer.BlockCopy(plain, 1, h, 0, 32);
                        string txt = Encoding.UTF8.GetString(plain, 33, plain.Length - 33);
                        ApplyRemoteClipText(peer, CryptoBox.ToHex(h), txt);
                    }
                    break;
                case MsgType.CLIP_IMAGE:
                    if (plain.Length > 33)
                    {
                        byte[] h = new byte[32];
                        Buffer.BlockCopy(plain, 1, h, 0, 32);
                        byte[] png = new byte[plain.Length - 33];
                        Buffer.BlockCopy(plain, 33, png, 0, png.Length);
                        ApplyRemoteClipImage(peer, CryptoBox.ToHex(h), png);
                    }
                    break;
                case MsgType.CLIP_FILES:
                    if (plain.Length > 37)
                    {
                        byte[] h = new byte[32];
                        Buffer.BlockCopy(plain, 1, h, 0, 32);
                        ApplyRemoteClipFiles(peer, CryptoBox.ToHex(h), plain, 33);
                    }
                    break;
                case MsgType.LAYOUT_SYNC:
                    {
                        string json = Encoding.UTF8.GetString(plain, 1, plain.Length - 1);
                        Dictionary<string, object> d = MiniJson.Parse(json) as Dictionary<string, object>;
                        if (d != null) ApplyIncomingLayout(d);
                    }
                    break;
            }
        }

        private void RegisterAuthenticatedPeer(PeerConnection peer, Dictionary<string, object> helloDoc)
        {
            PeerConnection replaced = null;
            lock (_peersLock)
            {
                if (_peers.TryGetValue(peer.DeviceId, out replaced) && replaced != peer)
                {
                    _peers[peer.DeviceId] = peer;
                }
                else
                {
                    replaced = null;
                    _peers[peer.DeviceId] = peer;
                }
            }
            if (replaced != null) replaced.Close();
            _dialError = "";
            ApplyIncomingLayout(helloDoc);
            RefreshHookSnapshot();
            EmitStatus();
        }

        private void ApplyIncomingLayout(Dictionary<string, object> doc)
        {
            if (doc == null) return;
            long remoteUpd = MiniJson.GetLong(doc, "layoutUpdatedAt", 0);
            List<string> remoteLayout = MiniJson.GetStrList(doc, "layout");
            string remoteEdge = MiniJson.GetStr(doc, "edgeMode", "");
            bool remoteWrap = MiniJson.GetBool(doc, "wrapAround", _cfg.WrapAround);
            bool changed = false;
            lock (_cfgLock)
            {
                if (remoteLayout.Count > 0 && remoteUpd > _cfg.LayoutUpdatedAt)
                {
                    _cfg.Layout = remoteLayout;
                    if (remoteEdge == "horizontal" || remoteEdge == "vertical") _cfg.EdgeMode = remoteEdge;
                    _cfg.WrapAround = remoteWrap;
                    _cfg.LayoutUpdatedAt = remoteUpd;
                    changed = true;
                }
            }
            if (changed)
            {
                RefreshHookSnapshot();
                Emit(new Dictionary<string, object>
                {
                    { "type", "layoutSync" },
                    { "layout", _cfg.Layout },
                    { "edgeMode", _cfg.EdgeMode },
                    { "wrapAround", _cfg.WrapAround },
                    { "layoutUpdatedAt", _cfg.LayoutUpdatedAt },
                });
                EmitStatus();
            }
        }

        private void BroadcastLayout()
        {
            byte[] payload;
            lock (_cfgLock)
            {
                payload = PacketCodec.BuildJson(MsgType.LAYOUT_SYNC, new Dictionary<string, object>
                {
                    { "layout", _cfg.Layout },
                    { "edgeMode", _cfg.EdgeMode },
                    { "wrapAround", _cfg.WrapAround },
                    { "layoutUpdatedAt", _cfg.LayoutUpdatedAt },
                });
            }
            foreach (PeerConnection p in SnapshotPeers())
            {
                if (p.Authenticated) p.SendEncrypted(payload);
            }
        }

        private List<PeerConnection> SnapshotPeers()
        {
            lock (_peersLock)
            {
                return new List<PeerConnection>(_peers.Values);
            }
        }

        private PeerConnection GetPeer(string id)
        {
            if (string.IsNullOrEmpty(id)) return null;
            lock (_peersLock)
            {
                PeerConnection p;
                return _peers.TryGetValue(id, out p) ? p : null;
            }
        }

        private List<string> GetEffectiveLayout()
        {
            List<string> connectedIds = new List<string>();
            lock (_peersLock)
            {
                foreach (KeyValuePair<string, PeerConnection> kv in _peers)
                {
                    if (kv.Value.Authenticated) connectedIds.Add(kv.Key);
                }
            }
            lock (_cfgLock)
            {
                return LayoutResolver.NormalizeLayout(_cfg.Layout, _cfg.DeviceId, connectedIds);
            }
        }

        private bool HasAuthenticatedPeers()
        {
            lock (_peersLock)
            {
                foreach (PeerConnection p in _peers.Values)
                {
                    if (p.Authenticated && !p.Closed) return true;
                }
            }
            return false;
        }

        private byte[] BuildDiscoveryBeacon(bool isReply)
        {
            string myId, myName;
            int port;
            lock (_cfgLock)
            {
                myId = _cfg.DeviceId;
                myName = _cfg.DeviceName;
                port = _cfg.Port;
            }
            if (string.IsNullOrEmpty(myId) || _listeningPort != port) return null;
            Rectangle vb = Native.GetVirtualBounds();
            string beacon = "AGYKVM2|" + myId + "|" + port + "|" + vb.Width + "|" + vb.Height + "|" + Convert.ToBase64String(Encoding.UTF8.GetBytes(myName)) + (isReply ? "|R" : "");
            return Encoding.UTF8.GetBytes(beacon);
        }

        private void TriggerImmediateScan()
        {
            int port;
            List<ManualPeerSpec> recents;
            lock (_cfgLock)
            {
                port = _cfg.Port;
                recents = new List<ManualPeerSpec>(_cfg.RecentPeers);
            }
            byte[] data = BuildDiscoveryBeacon(false);
            if (data == null || _listeningPort != port) return;
            List<LocalIpv4Iface> ifaces = NetworkDiscoveryHelper.GetActiveIpv4Interfaces();
            EnsureMulticastMemberships(_udpReceiver, ifaces);
            SendDiscoveryBeacons(data, port, ifaces);
            List<ManualPeerSpec> extra = new List<ManualPeerSpec>(recents);
            foreach (TrustedPeerEntry tp in SnapshotTrustedPeers())
            {
                if (!string.IsNullOrEmpty(tp.Ip)) extra.Add(new ManualPeerSpec { Host = tp.Ip, Port = tp.Port });
            }
            RunUnicastFallbackSweep(data, port, ifaces, extra, true);
            EmitStatus();
        }

        private void SendViaReceiver(byte[] data, IPEndPoint ep)
        {
            UdpClient udp = _udpReceiver;
            if (udp == null || data == null || ep == null) return;
            lock (_udpSendLock)
            {
                try { udp.Send(data, data.Length, ep); } catch { }
            }
        }

        private void DiscoveryLoop()
        {
            long lastUnicastSweepMs = 0;
            int ticks = 0;
            while (_running)
            {
                try
                {
                    string myId;
                    int port;
                    List<ManualPeerSpec> recents;
                    lock (_cfgLock)
                    {
                        myId = _cfg.DeviceId;
                        port = _cfg.Port;
                        recents = new List<ManualPeerSpec>(_cfg.RecentPeers);
                    }
                    if (myId.Length > 0 && _listeningPort == port)
                    {
                        byte[] data = BuildDiscoveryBeacon(false);
                        List<LocalIpv4Iface> ifaces = NetworkDiscoveryHelper.GetActiveIpv4Interfaces();
                        EnsureMulticastMemberships(_udpReceiver, ifaces);
                        if (data != null)
                        {
                            SendDiscoveryBeacons(data, port, ifaces);

                            ticks++;
                            long now = NowMs();
                            // Run gentle unicast sweep (trusted + recent + active TCP + ARP + local /24)
                            // every 10s when no peer is paired yet so cross-subnet & AP-isolated devices show up quickly.
                            if (!HasAuthenticatedPeers() && (ticks == 1 || (now - lastUnicastSweepMs) >= 10000))
                            {
                                lastUnicastSweepMs = now;
                                byte[] sweepData = data;
                                int sweepPort = port;
                                List<LocalIpv4Iface> sweepIfaces = ifaces;
                                List<ManualPeerSpec> sweepRecents = new List<ManualPeerSpec>(recents);
                                foreach (TrustedPeerEntry tp in SnapshotTrustedPeers())
                                {
                                    if (!string.IsNullOrEmpty(tp.Ip)) sweepRecents.Add(new ManualPeerSpec { Host = tp.Ip, Port = tp.Port });
                                }
                                ThreadPool.QueueUserWorkItem(delegate { RunUnicastFallbackSweep(sweepData, sweepPort, sweepIfaces, sweepRecents, false); });
                            }
                        }

                        // Periodically reconnect offline trusted peers directly over TCP
                        foreach (TrustedPeerEntry tp in SnapshotTrustedPeers())
                        {
                            if (!string.IsNullOrEmpty(tp.Ip) && GetPeer(tp.DeviceId) == null)
                            {
                                TrustedPeerEntry target = tp;
                                ThreadPool.QueueUserWorkItem(delegate { DialTrustedPeer(target.Ip, target.Port, target, false); });
                            }
                        }

                        // Prune stale discovered devices not seen for >25s
                        bool pruned = false;
                        long cutoff = NowMs() - 25000;
                        lock (_discoveryLock)
                        {
                            foreach (string k in new List<string>(_discoveredDevices.Keys))
                            {
                                if (_discoveredDevices[k].LastSeenMs < cutoff)
                                {
                                    _discoveredDevices.Remove(k);
                                    pruned = true;
                                }
                            }
                        }
                        if (pruned) EmitStatus();
                    }
                }
                catch { }
                for (int i = 0; i < 25 && _running; i++) Thread.Sleep(100);
            }
        }

        private void SendDiscoveryBeacons(byte[] data, int port, List<LocalIpv4Iface> ifaces)
        {
            // 1. Send via _udpReceiver (bound to port) so stateful firewalls accept direct replies to our port.
            SendViaReceiver(data, new IPEndPoint(IPAddress.Broadcast, port));
            SendViaReceiver(data, new IPEndPoint(NetworkDiscoveryHelper.MulticastGroup, port));
            HashSet<string> sentBcasts = new HashSet<string>(StringComparer.Ordinal);
            if (ifaces != null)
            {
                foreach (LocalIpv4Iface iface in ifaces)
                {
                    string bKey = iface.Broadcast.ToString();
                    if (sentBcasts.Add(bKey))
                    {
                        SendViaReceiver(data, new IPEndPoint(iface.Broadcast, port));
                    }
                }
            }

            // 2. Also send per-interface bound broadcast & multicast so multi-NIC / Ethernet+Wi-Fi / VPN hosts
            // emit discovery packets out EVERY active physical interface rather than only the default metric route.
            if (ifaces != null)
            {
                foreach (LocalIpv4Iface iface in ifaces)
                {
                    try
                    {
                        using (UdpClient sender = new UdpClient(new IPEndPoint(iface.Address, 0)))
                        {
                            NetworkDiscoveryHelper.DisableUdpConnReset(sender.Client);
                            sender.EnableBroadcast = true;
                            try { sender.Client.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastTimeToLive, 4); } catch { }
                            try { sender.Send(data, data.Length, new IPEndPoint(iface.Broadcast, port)); } catch { }
                            try { sender.Send(data, data.Length, new IPEndPoint(IPAddress.Broadcast, port)); } catch { }
                            try { sender.Send(data, data.Length, new IPEndPoint(NetworkDiscoveryHelper.MulticastGroup, port)); } catch { }
                        }
                    }
                    catch { }
                }
            }
        }

        private void RunUnicastFallbackSweep(byte[] data, int port, List<LocalIpv4Iface> ifaces, List<ManualPeerSpec> recentPeers, bool forcedScan)
        {
            if (data == null || ifaces == null || ifaces.Count == 0) return;
            HashSet<string> localIpSet = new HashSet<string>(StringComparer.Ordinal);
            foreach (LocalIpv4Iface iface in ifaces) localIpSet.Add(iface.Address.ToString());

            List<IPEndPoint> targets = new List<IPEndPoint>();
            HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);

            // 1. Previously paired / trusted peers first (fast cross-subnet reconnect across restarts)
            if (recentPeers != null)
            {
                foreach (ManualPeerSpec rp in recentPeers)
                {
                    IPAddress rpIp;
                    if (rp != null && IPAddress.TryParse(rp.Host, out rpIp) && !localIpSet.Contains(rpIp.ToString()))
                    {
                        int rpPort = (rp.Port >= 1024 && rp.Port <= 65535) ? rp.Port : port;
                        string epKey = rpIp.ToString() + ":" + rpPort;
                        if (seen.Add(epKey)) targets.Add(new IPEndPoint(rpIp, rpPort));
                    }
                }
            }

            // 2. Active private RFC1918 TCP peers currently communicating with this PC (catches cross-subnet
            // Ethernet <-> Wi-Fi VLAN peers, e.g. 172.19.x.x <-> 172.20.x.x, when accessing LAN web/files)
            foreach (IPAddress tcpIp in NetworkDiscoveryHelper.GetActivePrivateTcpPeers(localIpSet))
            {
                string epKey = tcpIp.ToString() + ":" + port;
                if (seen.Add(epKey)) targets.Add(new IPEndPoint(tcpIp, port));
            }

            // 3. ARP neighbors (fast, also catches active peers in other /24s of a /16 or /22 LAN)
            foreach (IPAddress arpIp in NetworkDiscoveryHelper.GetArpNeighbors(localIpSet))
            {
                string epKey = arpIp.ToString() + ":" + port;
                if (seen.Add(epKey)) targets.Add(new IPEndPoint(arpIp, port));
            }

            // 4. Local /24 unicast targets on up to 2 highest-priority physical LAN/Wi-Fi interfaces
            int sweptIfaces = 0;
            foreach (LocalIpv4Iface iface in ifaces)
            {
                if (!iface.IsPhysicalLan) continue;
                foreach (IPAddress ip in NetworkDiscoveryHelper.BuildLocalSweepTargets(iface.Address, iface.Mask))
                {
                    string epKey = ip.ToString() + ":" + port;
                    if (seen.Add(epKey)) targets.Add(new IPEndPoint(ip, port));
                }
                sweptIfaces++;
                if (sweptIfaces >= 2) break;
            }

            int batch = 0;
            for (int i = 0; i < targets.Count; i++)
            {
                if (!_running || (!forcedScan && HasAuthenticatedPeers())) return;
                SendViaReceiver(data, targets[i]);
                batch++;
                if (batch >= 16)
                {
                    batch = 0;
                    Thread.Sleep(20);
                }
            }
        }

        private void ScheduleFallbackDial(string peerId, string ip, int port, TrustedPeerEntry trusted)
        {
            lock (_pendingFallbackDials)
            {
                if (!_pendingFallbackDials.Add(peerId)) return;
            }
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    for (int i = 0; i < 25 && _running; i++)
                    {
                        if (GetPeer(peerId) != null) return;
                        Thread.Sleep(100);
                    }
                    if (_running && GetPeer(peerId) == null)
                    {
                        DialTrustedPeer(ip, port, trusted, false);
                    }
                }
                finally
                {
                    lock (_pendingFallbackDials) { _pendingFallbackDials.Remove(peerId); }
                }
            });
        }

        private void UdpReceiveLoop()
        {
            UdpClient udp = _udpReceiver;
            while (_running && udp != null)
            {
                try
                {
                    IPEndPoint remote = new IPEndPoint(IPAddress.Any, 0);
                    byte[] data = udp.Receive(ref remote);
                    if (data == null || data.Length < 12) continue;
                    string txt = Encoding.UTF8.GetString(data);
                    string[] parts = txt.Split('|');
                    if (parts.Length < 6 || parts[0] != "AGYKVM2") continue;

                    string peerId = parts[1].Trim();
                    int peerPort;
                    if (peerId.Length == 0 || !int.TryParse(parts[2], out peerPort) || peerPort < 1024 || peerPort > 65535) continue;
                    int sw = 1920, sh = 1080;
                    int.TryParse(parts[3], out sw);
                    int.TryParse(parts[4], out sh);
                    string peerName = peerId;
                    try { peerName = Encoding.UTF8.GetString(Convert.FromBase64String(parts[5])); } catch { }
                    bool isReply = parts.Length >= 7 && string.Equals(parts[6], "R", StringComparison.Ordinal);

                    string myId;
                    lock (_cfgLock) { myId = _cfg.DeviceId; }
                    if (string.Equals(peerId, myId, StringComparison.Ordinal)) continue;

                    long now = NowMs();
                    string ip = remote.Address.ToString();
                    bool listChanged = false;
                    lock (_discoveryLock)
                    {
                        DiscoveredDevice dev;
                        if (!_discoveredDevices.TryGetValue(peerId, out dev))
                        {
                            dev = new DiscoveredDevice { DeviceId = peerId };
                            _discoveredDevices[peerId] = dev;
                            listChanged = true;
                        }
                        if (!string.Equals(dev.DeviceName, peerName, StringComparison.Ordinal)
                            || !string.Equals(dev.Ip, ip, StringComparison.Ordinal)
                            || dev.Port != peerPort)
                        {
                            listChanged = true;
                        }
                        dev.DeviceName = string.IsNullOrEmpty(peerName) ? peerId : peerName;
                        dev.Ip = ip;
                        dev.Port = peerPort;
                        dev.ScreenW = Math.Max(320, sw);
                        dev.ScreenH = Math.Max(240, sh);
                        dev.LastSeenMs = now;
                    }
                    if (listChanged) EmitStatus();

                    if (!isReply)
                    {
                        bool shouldReply = false;
                        lock (_lastReplySentAt)
                        {
                            long prev;
                            if (!_lastReplySentAt.TryGetValue(peerId, out prev) || (now - prev) >= 1200)
                            {
                                _lastReplySentAt[peerId] = now;
                                shouldReply = true;
                            }
                        }
                        if (shouldReply)
                        {
                            byte[] replyData = BuildDiscoveryBeacon(true);
                            if (replyData != null)
                            {
                                // Reply to exact remote source IP:port (traverses stateful firewall pinhole)
                                SendViaReceiver(replyData, remote);
                                if (remote.Port != peerPort)
                                {
                                    SendViaReceiver(replyData, new IPEndPoint(remote.Address, peerPort));
                                }
                            }
                        }
                    }

                    // Only auto-connect if this device is already in our trusted list; otherwise wait for user click + approval
                    TrustedPeerEntry trusted = GetTrustedById(peerId);
                    if (trusted == null || trusted.KeyMaterial == null) continue;
                    trusted.Ip = ip;
                    trusted.Port = peerPort;
                    if (GetPeer(peerId) != null) continue;

                    long firstSeen;
                    lock (_discoveredAt)
                    {
                        if (!_discoveredAt.TryGetValue(peerId, out firstSeen))
                        {
                            firstSeen = now;
                            _discoveredAt[peerId] = now;
                        }
                    }

                    int pPort = peerPort;
                    bool shouldDial = string.CompareOrdinal(myId, peerId) < 0 || (now - firstSeen) >= 2500;
                    if (shouldDial)
                    {
                        ThreadPool.QueueUserWorkItem(delegate { DialTrustedPeer(ip, pPort, trusted, false); });
                    }
                    else
                    {
                        ScheduleFallbackDial(peerId, ip, pPort, trusted);
                    }
                }
                catch
                {
                    if (!_running || udp != _udpReceiver) break;
                    Thread.Sleep(200);
                }
            }
        }

        private void HeartbeatLoop()
        {
            while (_running)
            {
                for (int i = 0; i < 10 && _running; i++) Thread.Sleep(100);
                if (!_running) break;
                RefreshHookSnapshot();

                long now = NowMs();

                // Safety guard: if _remoteTargetId points to a peer that no longer exists, unlock immediately
                string curRemote = _remoteTargetId;
                if (!string.IsNullOrEmpty(curRemote))
                {
                    PeerConnection activePeer = GetPeer(curRemote);
                    if (activePeer == null || activePeer.Closed || !activePeer.Authenticated)
                    {
                        _remoteTargetId = null;
                        InvokeOnUi(delegate { ReturnToLocal(false); });
                    }
                }

                foreach (PeerConnection p in SnapshotPeers())
                {
                    if (!p.Authenticated) continue;
                    // Safety auto-release FIRST so slow/blocked sockets can never keep local mouse trapped
                    if (string.Equals(_remoteTargetId, p.DeviceId, StringComparison.Ordinal) && (now - p.LastSeenMs > 2500))
                    {
                        _remoteTargetId = null;
                        InvokeOnUi(delegate { ReturnToLocal(false); });
                    }
                    // Disconnect stale peer if silent > 6s
                    if (now - p.LastSeenMs > 6000)
                    {
                        p.Close();
                        continue;
                    }
                    // Dispatch PING asynchronously so HeartbeatLoop can NEVER block on WriteLock
                    if (Interlocked.CompareExchange(ref p.PingInFlight, 1, 0) == 0)
                    {
                        PeerConnection targetPeer = p;
                        long pingTs = now;
                        targetPeer.LastPingSentMs = pingTs;
                        ThreadPool.QueueUserWorkItem(delegate
                        {
                            try
                            {
                                targetPeer.SendEncrypted(PacketCodec.BuildInt64(MsgType.PING, pingTs));
                            }
                            finally
                            {
                                Interlocked.Exchange(ref targetPeer.PingInFlight, 0);
                            }
                        });
                    }
                }
            }
        }

        private void SenderLoop()
        {
            // Leading-edge mouse coalescing: first move fires at 0ms; continuous motion caps at ~250Hz (4ms)
            // so high-polling mice don't flood Wi-Fi while clicks/keys always flush pending motion immediately.
            long moveIntervalTicks = (long)(Stopwatch.Frequency * 0.004);
            long lastMoveTicks = 0;

            while (_running)
            {
                bool didWork = false;
                OutgoingInputEvent ev;
                while (_outEvents.TryDequeue(out ev))
                {
                    didWork = true;

                    if (ev.Type == MsgType.RELEASE_KEYS)
                    {
                        PeerConnection relPeer = GetPeer(ev.TargetId);
                        if (relPeer != null && relPeer.Authenticated && ev.RawPayload != null)
                        {
                            relPeer.SendEncrypted(ev.RawPayload);
                        }
                        continue;
                    }

                    string curTarget = _remoteTargetId;
                    if (string.IsNullOrEmpty(curTarget) || !string.Equals(ev.TargetId, curTarget, StringComparison.Ordinal))
                    {
                        continue;
                    }

                    PeerConnection peer = GetPeer(curTarget);
                    if (peer == null || !peer.Authenticated) continue;

                    if (ev.Type == MsgType.ENTER)
                    {
                        if (ev.RawPayload != null) peer.SendEncrypted(ev.RawPayload);
                        lastMoveTicks = 0; // Let first real mouse move fire with 0ms delay
                        continue;
                    }

                    // Flush any accumulated cursor delta BEFORE button/wheel/key so clicks land at exact spot
                    int preDx = Interlocked.Exchange(ref _pendingDx, 0);
                    int preDy = Interlocked.Exchange(ref _pendingDy, 0);
                    if (preDx != 0 || preDy != 0)
                    {
                        peer.SendEncrypted(PacketCodec.BuildMouseMove(preDx, preDy));
                        lastMoveTicks = Stopwatch.GetTimestamp();
                    }

                    if (ev.Type == MsgType.MOUSE_BTN)
                        peer.SendEncrypted(PacketCodec.BuildMouseBtn((byte)ev.A, ev.B != 0));
                    else if (ev.Type == MsgType.MOUSE_WHEEL)
                        peer.SendEncrypted(PacketCodec.BuildMouseWheel(ev.A != 0, ev.C));
                    else if (ev.Type == MsgType.KEY_EVENT)
                        peer.SendEncrypted(PacketCodec.BuildKeyEvent(ev.A, ev.B, (ev.C & 1) != 0, (ev.C & 2) != 0));
                }

                string targetId = _remoteTargetId;
                if (string.IsNullOrEmpty(targetId))
                {
                    Interlocked.Exchange(ref _pendingDx, 0);
                    Interlocked.Exchange(ref _pendingDy, 0);
                    lastMoveTicks = 0;
                    if (!didWork) _sendSignal.WaitOne(25);
                    continue;
                }

                int peekDx = Thread.VolatileRead(ref _pendingDx);
                int peekDy = Thread.VolatileRead(ref _pendingDy);
                if (peekDx != 0 || peekDy != 0)
                {
                    long nowTicks = Stopwatch.GetTimestamp();
                    long elapsed = lastMoveTicks == 0 ? moveIntervalTicks : (nowTicks - lastMoveTicks);
                    if (elapsed >= moveIntervalTicks)
                    {
                        PeerConnection peer = GetPeer(targetId);
                        if (peer != null && peer.Authenticated)
                        {
                            int dx = Interlocked.Exchange(ref _pendingDx, 0);
                            int dy = Interlocked.Exchange(ref _pendingDy, 0);
                            if (dx != 0 || dy != 0)
                            {
                                peer.SendEncrypted(PacketCodec.BuildMouseMove(dx, dy));
                                lastMoveTicks = Stopwatch.GetTimestamp();
                                didWork = true;
                            }
                        }
                    }
                    else
                    {
                        double remainMs = (moveIntervalTicks - elapsed) * 1000.0 / Stopwatch.Frequency;
                        int waitMs = Math.Max(1, Math.Min(4, (int)Math.Ceiling(remainMs)));
                        _sendSignal.WaitOne(waitMs);
                        continue;
                    }
                }

                if (!didWork)
                {
                    _sendSignal.WaitOne(25);
                }
            }
        }

        // ───────────────────────── Low-Level Hooks (MUST be ultra-fast <0.05ms, ZERO locks/UI/IO) ─────────────────────────
        private IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                Native.MSLLHOOKSTRUCT info = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                if ((info.flags & Native.LLMHF_INJECTED) != 0 || info.dwExtraInfo == Native.INJECTED_MAGIC)
                {
                    return Native.CallNextHookEx(_mouseHook, nCode, wParam, lParam);
                }

                int msg = wParam.ToInt32();
                string target = _remoteTargetId;

                if (target == null)
                {
                    // Local mode: lock-free edge crossing detection using cached HookSnapshot
                    if (msg == Native.WM_MOUSEMOVE)
                    {
                        int x = info.pt.x;
                        int y = info.pt.y;
                        int prevX = _lastLocalX;
                        int prevY = _lastLocalY;
                        _lastLocalX = x;
                        _lastLocalY = y;

                        HookSnapshot snap = _hookSnap;
                        if (snap != null && snap.HasPeers && prevX != int.MinValue && NowMs() >= _reentryCooldownUntilMs)
                        {
                            Rectangle vb = snap.VirtualBounds;
                            byte? hitSide = null;
                            string neighbor = null;
                            float ratio = 0.5f;

                            if (!snap.IsVertical)
                            {
                                if (x <= vb.Left && x <= prevX && snap.NeighborLeft != null)
                                {
                                    hitSide = Side.LEFT;
                                    neighbor = snap.NeighborLeft;
                                    ratio = Clamp01((float)(y - vb.Top) / Math.Max(1, vb.Height));
                                }
                                else if (x >= vb.Right - 1 && x >= prevX && snap.NeighborRight != null)
                                {
                                    hitSide = Side.RIGHT;
                                    neighbor = snap.NeighborRight;
                                    ratio = Clamp01((float)(y - vb.Top) / Math.Max(1, vb.Height));
                                }
                            }
                            else
                            {
                                if (y <= vb.Top && y <= prevY && snap.NeighborTop != null)
                                {
                                    hitSide = Side.TOP;
                                    neighbor = snap.NeighborTop;
                                    ratio = Clamp01((float)(x - vb.Left) / Math.Max(1, vb.Width));
                                }
                                else if (y >= vb.Bottom - 1 && y >= prevY && snap.NeighborBottom != null)
                                {
                                    hitSide = Side.BOTTOM;
                                    neighbor = snap.NeighborBottom;
                                    ratio = Clamp01((float)(x - vb.Left) / Math.Max(1, vb.Width));
                                }
                            }

                            if (hitSide.HasValue && neighbor != null)
                            {
                                if (TryBeginRemoteFromHook(neighbor, Side.Opposite(hitSide.Value), ratio, snap))
                                {
                                    return new IntPtr(1);
                                }
                            }
                        }
                    }
                    return Native.CallNextHookEx(_mouseHook, nCode, wParam, lParam);
                }
                else
                {
                    // Remote control mode: swallow mouse and stream deltas/clicks/wheel
                    if (msg == Native.WM_MOUSEMOVE)
                    {
                        int dx = info.pt.x - _anchorX;
                        int dy = info.pt.y - _anchorY;
                        if (dx != 0 || dy != 0)
                        {
                            bool huge = (dx > 280 || dx < -280 || dy > 280 || dy < -280);
                            if (huge)
                            {
                                if (NowMs() < _enterGraceUntilMs)
                                {
                                    // Suppress stale pre-warp boundary event right after SetCursorPos
                                    Native.SetCursorPos(_anchorX, _anchorY);
                                    return new IntPtr(1);
                                }
                                Native.POINT cur;
                                if (Native.GetCursorPos(out cur) && (Math.Abs(cur.x - _anchorX) > 24 || Math.Abs(cur.y - _anchorY) > 24))
                                {
                                    // Cursor drifted off anchor (e.g. touchscreen tap or UIPI elevated window)
                                    Native.SetCursorPos(_anchorX, _anchorY);
                                    Native.POINT verify;
                                    if (!Native.GetCursorPos(out verify) || Math.Abs(verify.x - _anchorX) > 24 || Math.Abs(verify.y - _anchorY) > 24)
                                    {
                                        _anchorFaultCount++;
                                        if (_anchorFaultCount >= 3)
                                        {
                                            // Self-heal: never stay frozen at boundary if OS blocks cursor anchoring
                                            string prev = _remoteTargetId;
                                            _remoteTargetId = null;
                                            _reentryCooldownUntilMs = NowMs() + 450;
                                            if (!string.IsNullOrEmpty(prev))
                                            {
                                                _outEvents.Enqueue(new OutgoingInputEvent { Type = MsgType.RELEASE_KEYS, TargetId = prev, RawPayload = new byte[] { MsgType.RELEASE_KEYS } });
                                                _sendSignal.Set();
                                            }
                                            InvokeOnUi(delegate { ReturnToLocal(false); });
                                            return Native.CallNextHookEx(_mouseHook, nCode, wParam, lParam);
                                        }
                                    }
                                    else
                                    {
                                        _anchorFaultCount = 0;
                                    }
                                    return new IntPtr(1);
                                }
                            }
                            _anchorFaultCount = 0;
                            Interlocked.Add(ref _pendingDx, dx);
                            Interlocked.Add(ref _pendingDy, dy);
                            _sendSignal.Set();
                        }
                        return new IntPtr(1);
                    }
                    else if (msg == Native.WM_LBUTTONDOWN) { EnqueueMouseBtn(target, 0, true); return new IntPtr(1); }
                    else if (msg == Native.WM_LBUTTONUP) { EnqueueMouseBtn(target, 0, false); return new IntPtr(1); }
                    else if (msg == Native.WM_RBUTTONDOWN) { EnqueueMouseBtn(target, 1, true); return new IntPtr(1); }
                    else if (msg == Native.WM_RBUTTONUP) { EnqueueMouseBtn(target, 1, false); return new IntPtr(1); }
                    else if (msg == Native.WM_MBUTTONDOWN) { EnqueueMouseBtn(target, 2, true); return new IntPtr(1); }
                    else if (msg == Native.WM_MBUTTONUP) { EnqueueMouseBtn(target, 2, false); return new IntPtr(1); }
                    else if (msg == Native.WM_XBUTTONDOWN)
                    {
                        int xbtn = (int)((info.mouseData >> 16) & 0xFFFF);
                        EnqueueMouseBtn(target, (byte)(xbtn == 2 ? 4 : 3), true);
                        return new IntPtr(1);
                    }
                    else if (msg == Native.WM_XBUTTONUP)
                    {
                        int xbtn = (int)((info.mouseData >> 16) & 0xFFFF);
                        EnqueueMouseBtn(target, (byte)(xbtn == 2 ? 4 : 3), false);
                        return new IntPtr(1);
                    }
                    else if (msg == Native.WM_MOUSEWHEEL)
                    {
                        short delta = (short)((info.mouseData >> 16) & 0xFFFF);
                        _outEvents.Enqueue(new OutgoingInputEvent { Type = MsgType.MOUSE_WHEEL, TargetId = target, A = 0, C = delta });
                        _sendSignal.Set();
                        return new IntPtr(1);
                    }
                    else if (msg == Native.WM_MOUSEHWHEEL)
                    {
                        short delta = (short)((info.mouseData >> 16) & 0xFFFF);
                        _outEvents.Enqueue(new OutgoingInputEvent { Type = MsgType.MOUSE_WHEEL, TargetId = target, A = 1, C = delta });
                        _sendSignal.Set();
                        return new IntPtr(1);
                    }
                }
            }
            return Native.CallNextHookEx(_mouseHook, nCode, wParam, lParam);
        }

        private void EnqueueMouseBtn(string targetId, byte btn, bool down)
        {
            _outEvents.Enqueue(new OutgoingInputEvent { Type = MsgType.MOUSE_BTN, TargetId = targetId, A = btn, B = (uint)(down ? 1 : 0) });
            _sendSignal.Set();
        }

        private IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                Native.KBDLLHOOKSTRUCT info = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                if ((info.flags & Native.LLKHF_INJECTED) != 0 || info.dwExtraInfo == Native.INJECTED_MAGIC)
                {
                    return Native.CallNextHookEx(_kbdHook, nCode, wParam, lParam);
                }

                string target = _remoteTargetId;
                if (target != null)
                {
                    int msg = wParam.ToInt32();
                    bool isUp = (msg == Native.WM_KEYUP || msg == Native.WM_SYSKEYUP);
                    bool isExt = (info.flags & Native.LLKHF_EXTENDED) != 0;

                    // Emergency anti-lockout escape: Ctrl + Alt + Shift + Esc (lock-free instant unlock)
                    if (!isUp && info.vkCode == 0x1B && Native.IsKeyDown(0x11) && Native.IsKeyDown(0x12) && Native.IsKeyDown(0x10))
                    {
                        _remoteTargetId = null;
                        _reentryCooldownUntilMs = NowMs() + 400;
                        _outEvents.Enqueue(new OutgoingInputEvent { Type = MsgType.RELEASE_KEYS, TargetId = target, RawPayload = new byte[] { MsgType.RELEASE_KEYS } });
                        _sendSignal.Set();
                        InvokeOnUi(delegate { ReturnToLocal(false); });
                        return new IntPtr(1);
                    }

                    _outEvents.Enqueue(new OutgoingInputEvent
                    {
                        Type = MsgType.KEY_EVENT,
                        TargetId = target,
                        A = info.vkCode,
                        B = info.scanCode,
                        C = (isUp ? 1 : 0) | (isExt ? 2 : 0),
                    });
                    _sendSignal.Set();
                    return new IntPtr(1);
                }
            }
            return Native.CallNextHookEx(_kbdHook, nCode, wParam, lParam);
        }

        private bool TryBeginRemoteFromHook(string targetId, byte enterFromSide, float ratio, HookSnapshot snap)
        {
            int ax = snap.AnchorX;
            int ay = snap.AnchorY;

            // Verify SetCursorPos actually moves cursor away from boundary (guards against UIPI/elevated windows)
            Native.SetCursorPos(ax, ay);
            Native.POINT actual;
            bool ok = Native.GetCursorPos(out actual) && Math.Abs(actual.x - ax) <= 16 && Math.Abs(actual.y - ay) <= 16;
            if (!ok)
            {
                Native.SetCursorPos(ax, ay);
                ok = Native.GetCursorPos(out actual) && Math.Abs(actual.x - ax) <= 16 && Math.Abs(actual.y - ay) <= 16;
            }
            if (!ok)
            {
                // OS blocked cursor anchoring (e.g. elevated window in foreground) - refuse to trap cursor
                _reentryCooldownUntilMs = NowMs() + 450;
                return false;
            }

            _anchorX = ax;
            _anchorY = ay;
            _anchorFaultCount = 0;
            _enterGraceUntilMs = NowMs() + 35;

            // Prevent mutual control deadlock if this PC was previously controlled by a remote master
            if (_controlledById != null)
            {
                _controlledById = null;
                ThreadPool.QueueUserWorkItem(delegate { ReleaseAllInjectedKeys(); });
            }

            // Enqueue ENTER BEFORE setting _remoteTargetId so SenderLoop guarantees ENTER arrives before any MOUSE_MOVE
            Interlocked.Exchange(ref _pendingDx, 0);
            Interlocked.Exchange(ref _pendingDy, 0);
            byte[] enterPkt = PacketCodec.BuildEnterOrLeave(MsgType.ENTER, enterFromSide, ratio);
            _outEvents.Enqueue(new OutgoingInputEvent { Type = MsgType.ENTER, TargetId = targetId, RawPayload = enterPkt });
            _remoteTargetId = targetId;
            _sendSignal.Set();

            // Offload WinForms parking, 1ms timer boost, and JSON status stdout flush OFF the hook thread
            string uiTarget = targetId;
            InvokeOnUi(delegate { OnEnteredRemoteUi(uiTarget, ax, ay); });
            return true;
        }

        private void OnEnteredRemoteUi(string expectedTargetId, int ax, int ay)
        {
            if (!string.Equals(_remoteTargetId, expectedTargetId, StringComparison.Ordinal)) return;
            SetHighResTimer(true);
            _form.ParkAt(ax, ay);
            Native.SetCursorPos(ax, ay);
            EmitStatus();
        }

        private void ReturnToLocal(bool sendReleaseToRemote)
        {
            ReturnToLocalAt(sendReleaseToRemote, null, 0.5f, true);
        }

        private void ReturnToLocalAt(bool sendReleaseToRemote, byte? reenterEdge, float ratio)
        {
            ReturnToLocalAt(sendReleaseToRemote, reenterEdge, ratio, false);
        }

        private void ReturnToLocalAt(bool sendReleaseToRemote, byte? reenterEdge, float ratio, bool forceEmitStatus)
        {
            string prevTarget = _remoteTargetId;
            _remoteTargetId = null;
            _anchorFaultCount = 0;
            SetHighResTimer(false);
            Interlocked.Exchange(ref _pendingDx, 0);
            Interlocked.Exchange(ref _pendingDy, 0);
            _reentryCooldownUntilMs = NowMs() + 260;

            if (sendReleaseToRemote && !string.IsNullOrEmpty(prevTarget))
            {
                _outEvents.Enqueue(new OutgoingInputEvent
                {
                    Type = MsgType.RELEASE_KEYS,
                    TargetId = prevTarget,
                    RawPayload = new byte[] { MsgType.RELEASE_KEYS },
                });
                _sendSignal.Set();
            }

            _form.Unpark();

            if (reenterEdge.HasValue)
            {
                Rectangle vb = Native.GetVirtualBounds();
                int x = vb.Left + vb.Width / 2;
                int y = vb.Top + vb.Height / 2;
                if (reenterEdge.Value == Side.LEFT) { x = vb.Left + 14; y = vb.Top + (int)(Clamp01(ratio) * Math.Max(1, vb.Height - 1)); }
                else if (reenterEdge.Value == Side.RIGHT) { x = vb.Right - 15; y = vb.Top + (int)(Clamp01(ratio) * Math.Max(1, vb.Height - 1)); }
                else if (reenterEdge.Value == Side.TOP) { x = vb.Left + (int)(Clamp01(ratio) * Math.Max(1, vb.Width - 1)); y = vb.Top + 14; }
                else if (reenterEdge.Value == Side.BOTTOM) { x = vb.Left + (int)(Clamp01(ratio) * Math.Max(1, vb.Width - 1)); y = vb.Bottom - 15; }
                _lastLocalX = x;
                _lastLocalY = y;
                Native.SetCursorPos(x, y);
            }

            if (prevTarget != null || forceEmitStatus) EmitStatus();
        }

        // ───────────────────────── Slave Input Injection ─────────────────────────
        private static Native.INPUT[] GetTlsInput()
        {
            Native.INPUT[] arr = _tlsInput;
            if (arr == null)
            {
                arr = new Native.INPUT[1];
                _tlsInput = arr;
            }
            arr[0] = new Native.INPUT();
            return arr;
        }

        private void HandleRemoteEnter(PeerConnection master, byte fromSide, float ratio)
        {
            // Prevent mutual lockout: if we were controlling a remote PC when ENTER arrives, release local lock immediately
            if (_remoteTargetId != null)
            {
                _remoteTargetId = null;
                InvokeOnUi(delegate { ReturnToLocal(false); });
            }

            Rectangle vb = Native.GetVirtualBounds();
            double x = vb.Left + vb.Width / 2.0;
            double y = vb.Top + vb.Height / 2.0;
            if (fromSide == Side.LEFT) { x = vb.Left + 12; y = vb.Top + Clamp01(ratio) * Math.Max(1, vb.Height - 1); }
            else if (fromSide == Side.RIGHT) { x = vb.Right - 13; y = vb.Top + Clamp01(ratio) * Math.Max(1, vb.Height - 1); }
            else if (fromSide == Side.TOP) { x = vb.Left + Clamp01(ratio) * Math.Max(1, vb.Width - 1); y = vb.Top + 12; }
            else if (fromSide == Side.BOTTOM) { x = vb.Left + Clamp01(ratio) * Math.Max(1, vb.Width - 1); y = vb.Bottom - 13; }

            lock (_slaveLock)
            {
                _controlledById = master.DeviceId;
                _slaveCursorX = x;
                _slaveCursorY = y;
                _enteredFromSide = fromSide;
                _slaveCooldownUntilMs = NowMs() + 220;
            }
            SendAbsoluteMouseMove((int)Math.Round(x), (int)Math.Round(y), vb);
            ThreadPool.QueueUserWorkItem(delegate { EmitStatus(); });
        }

        private void HandleRemoteLeave(PeerConnection fromPeer, byte exitSide, float ratio)
        {
            if (!string.Equals(_remoteTargetId, fromPeer.DeviceId, StringComparison.Ordinal)) return;
            byte reenterEdge = Side.Opposite(exitSide);
            InvokeOnUi(delegate { ReturnToLocalAt(false, reenterEdge, ratio); });
        }

        private void HandleRemoteHandoff(PeerConnection fromPeer, byte exitSide, float ratio, string nextTargetId)
        {
            if (!string.Equals(_remoteTargetId, fromPeer.DeviceId, StringComparison.Ordinal)) return;
            string myId;
            lock (_cfgLock) { myId = _cfg.DeviceId; }
            if (string.Equals(nextTargetId, myId, StringComparison.Ordinal))
            {
                HandleRemoteLeave(fromPeer, exitSide, ratio);
                return;
            }
            PeerConnection nextPeer = GetPeer(nextTargetId);
            if (nextPeer == null || !nextPeer.Authenticated)
            {
                InvokeOnUi(delegate { ReturnToLocalAt(true, Side.Opposite(exitSide), ratio); });
                return;
            }
            Interlocked.Exchange(ref _pendingDx, 0);
            Interlocked.Exchange(ref _pendingDy, 0);
            _outEvents.Enqueue(new OutgoingInputEvent { Type = MsgType.RELEASE_KEYS, TargetId = fromPeer.DeviceId, RawPayload = new byte[] { MsgType.RELEASE_KEYS } });
            _outEvents.Enqueue(new OutgoingInputEvent { Type = MsgType.ENTER, TargetId = nextTargetId, RawPayload = PacketCodec.BuildEnterOrLeave(MsgType.ENTER, Side.Opposite(exitSide), ratio) });
            _remoteTargetId = nextTargetId;
            _sendSignal.Set();
            ThreadPool.QueueUserWorkItem(delegate { EmitStatus(); });
        }

        private void InjectMouseMove(PeerConnection master, int dx, int dy)
        {
            HookSnapshot snap = _hookSnap;
            Rectangle vb = snap != null ? snap.VirtualBounds : Native.GetVirtualBounds();
            bool isVert = snap != null && snap.IsVertical;

            byte? exitSide = null;
            float ratio = 0.5f;
            int targetX, targetY;
            byte enteredSide;

            lock (_slaveLock)
            {
                if (!string.Equals(_controlledById, master.DeviceId, StringComparison.Ordinal)) return;
                enteredSide = _enteredFromSide;
                double nx = _slaveCursorX + dx;
                double ny = _slaveCursorY + dy;

                if (NowMs() >= _slaveCooldownUntilMs)
                {
                    if (!isVert)
                    {
                        if (nx < vb.Left && dx < 0)
                        {
                            exitSide = Side.LEFT;
                            ratio = Clamp01((float)(ny - vb.Top) / Math.Max(1, vb.Height));
                        }
                        else if (nx > vb.Right - 1 && dx > 0)
                        {
                            exitSide = Side.RIGHT;
                            ratio = Clamp01((float)(ny - vb.Top) / Math.Max(1, vb.Height));
                        }
                    }
                    else
                    {
                        if (ny < vb.Top && dy < 0)
                        {
                            exitSide = Side.TOP;
                            ratio = Clamp01((float)(nx - vb.Left) / Math.Max(1, vb.Width));
                        }
                        else if (ny > vb.Bottom - 1 && dy > 0)
                        {
                            exitSide = Side.BOTTOM;
                            ratio = Clamp01((float)(nx - vb.Left) / Math.Max(1, vb.Width));
                        }
                    }
                }

                if (exitSide.HasValue)
                {
                    string neighbor = null;
                    if (snap != null)
                    {
                        if (exitSide.Value == Side.LEFT) neighbor = snap.NeighborLeft;
                        else if (exitSide.Value == Side.RIGHT) neighbor = snap.NeighborRight;
                        else if (exitSide.Value == Side.TOP) neighbor = snap.NeighborTop;
                        else if (exitSide.Value == Side.BOTTOM) neighbor = snap.NeighborBottom;
                    }
                    // Safety fallback: always allow returning back through the entry boundary even if layout temporarily disagreed
                    if (neighbor == null && exitSide.Value == enteredSide)
                    {
                        neighbor = master.DeviceId;
                    }
                    if (neighbor != null)
                    {
                        _controlledById = null;
                        ReleaseAllInjectedKeys();
                        if (string.Equals(neighbor, master.DeviceId, StringComparison.Ordinal))
                            master.SendEncrypted(PacketCodec.BuildEnterOrLeave(MsgType.LEAVE, exitSide.Value, ratio));
                        else
                            master.SendEncrypted(PacketCodec.BuildHandoff(exitSide.Value, ratio, neighbor));
                        ThreadPool.QueueUserWorkItem(delegate { EmitStatus(); });
                        return;
                    }
                }

                _slaveCursorX = Math.Max(vb.Left, Math.Min(vb.Right - 1, nx));
                _slaveCursorY = Math.Max(vb.Top, Math.Min(vb.Bottom - 1, ny));
                targetX = (int)Math.Round(_slaveCursorX);
                targetY = (int)Math.Round(_slaveCursorY);
            }

            SendAbsoluteMouseMove(targetX, targetY, vb);
        }

        private static void SendAbsoluteMouseMove(int x, int y, Rectangle vb)
        {
            int normX = (int)Math.Round((x - vb.Left) * 65535.0 / Math.Max(1, vb.Width - 1));
            int normY = (int)Math.Round((y - vb.Top) * 65535.0 / Math.Max(1, vb.Height - 1));
            Native.INPUT[] inp = GetTlsInput();
            inp[0].type = Native.INPUT_MOUSE;
            inp[0].U.mi.dx = normX;
            inp[0].U.mi.dy = normY;
            inp[0].U.mi.dwFlags = Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK;
            inp[0].U.mi.dwExtraInfo = Native.INJECTED_MAGIC;
            Native.SendInput(1, inp, Native.INPUT_SIZE);
        }

        private static void InjectMouseButton(byte btnId, bool isDown)
        {
            uint flags = 0;
            uint data = 0;
            if (btnId == 0) flags = isDown ? Native.MOUSEEVENTF_LEFTDOWN : Native.MOUSEEVENTF_LEFTUP;
            else if (btnId == 1) flags = isDown ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_RIGHTUP;
            else if (btnId == 2) flags = isDown ? Native.MOUSEEVENTF_MIDDLEDOWN : Native.MOUSEEVENTF_MIDDLEUP;
            else if (btnId == 3) { flags = isDown ? Native.MOUSEEVENTF_XDOWN : Native.MOUSEEVENTF_XUP; data = 1; }
            else if (btnId == 4) { flags = isDown ? Native.MOUSEEVENTF_XDOWN : Native.MOUSEEVENTF_XUP; data = 2; }
            if (flags == 0) return;

            Native.INPUT[] inp = GetTlsInput();
            inp[0].type = Native.INPUT_MOUSE;
            inp[0].U.mi.mouseData = data;
            inp[0].U.mi.dwFlags = flags;
            inp[0].U.mi.dwExtraInfo = Native.INJECTED_MAGIC;
            Native.SendInput(1, inp, Native.INPUT_SIZE);
        }

        private static void InjectMouseWheel(bool isHorizontal, int delta)
        {
            Native.INPUT[] inp = GetTlsInput();
            inp[0].type = Native.INPUT_MOUSE;
            inp[0].U.mi.mouseData = unchecked((uint)delta);
            inp[0].U.mi.dwFlags = isHorizontal ? Native.MOUSEEVENTF_HWHEEL : Native.MOUSEEVENTF_WHEEL;
            inp[0].U.mi.dwExtraInfo = Native.INJECTED_MAGIC;
            Native.SendInput(1, inp, Native.INPUT_SIZE);
        }

        private void InjectKey(uint vk, uint scan, bool isUp, bool isExt)
        {
            lock (_slaveLock)
            {
                if (isUp) _injectedDownKeys.Remove(vk);
                else _injectedDownKeys.Add(vk);
            }
            Native.INPUT[] inp = GetTlsInput();
            inp[0].type = Native.INPUT_KEYBOARD;
            inp[0].U.ki.wVk = (ushort)vk;
            inp[0].U.ki.wScan = (ushort)scan;
            inp[0].U.ki.dwFlags = (isUp ? Native.KEYEVENTF_KEYUP : 0u) | (isExt ? Native.KEYEVENTF_EXTENDEDKEY : 0u);
            inp[0].U.ki.dwExtraInfo = Native.INJECTED_MAGIC;
            Native.SendInput(1, inp, Native.INPUT_SIZE);
        }

        private void ReleaseAllInjectedKeys()
        {
            List<uint> keys;
            lock (_slaveLock)
            {
                if (_injectedDownKeys.Count == 0) return;
                keys = new List<uint>(_injectedDownKeys);
                _injectedDownKeys.Clear();
            }
            Native.INPUT[] inp = GetTlsInput();
            foreach (uint vk in keys)
            {
                inp[0] = new Native.INPUT();
                inp[0].type = Native.INPUT_KEYBOARD;
                inp[0].U.ki.wVk = (ushort)vk;
                inp[0].U.ki.dwFlags = Native.KEYEVENTF_KEYUP;
                inp[0].U.ki.dwExtraInfo = Native.INJECTED_MAGIC;
                Native.SendInput(1, inp, Native.INPUT_SIZE);
            }
        }

        // ───────────────────────── Clipboard Sync (Text + Image + Small Files) ─────────────────────────
        private void OnLocalClipboardEvent()
        {
            if (NowMs() < _suppressClipboardUntilMs) return;
            _clipDebounceTimer.Stop();
            _clipDebounceTimer.Start();
        }

        private void CaptureAndBroadcastClipboard()
        {
            if (NowMs() < _suppressClipboardUntilMs) return;
            List<PeerConnection> peers = SnapshotPeers().Where(p => p.Authenticated).ToList();
            if (peers.Count == 0) return;

            bool allowText, allowImg, allowFiles;
            int maxFileMb;
            lock (_cfgLock)
            {
                allowText = _cfg.ClipboardText;
                allowImg = _cfg.ClipboardImage;
                allowFiles = _cfg.ClipboardFiles;
                maxFileMb = _cfg.MaxFileMb;
            }

            try
            {
                // 1. Files (CF_HDROP)
                if (allowFiles && Clipboard.ContainsFileDropList())
                {
                    StringCollection sc = Clipboard.GetFileDropList();
                    if (sc != null && sc.Count > 0 && sc.Count <= 50)
                    {
                        long maxBytes = (long)maxFileMb * 1024L * 1024L;
                        List<string> filePaths = new List<string>();
                        long totalBytes = 0;
                        bool valid = true;
                        foreach (string p in sc)
                        {
                            if (!File.Exists(p)) { valid = false; break; }
                            FileInfo fi = new FileInfo(p);
                            totalBytes += fi.Length;
                            if (totalBytes > maxBytes) { valid = false; break; }
                            filePaths.Add(p);
                        }
                        if (valid && filePaths.Count > 0)
                        {
                            ThreadPool.QueueUserWorkItem(delegate { ReadAndSendClipFiles(peers, filePaths, totalBytes); });
                            return;
                        }
                    }
                }

                // 2. Image / Screenshot
                if (allowImg && Clipboard.ContainsImage())
                {
                    Image img = Clipboard.GetImage();
                    if (img != null)
                    {
                        using (img)
                        using (MemoryStream ms = new MemoryStream())
                        {
                            int imgW = img.Width;
                            int imgH = img.Height;
                            img.Save(ms, ImageFormat.Png);
                            byte[] png = ms.ToArray();
                            if (png.Length > 0 && png.Length <= 25 * 1024 * 1024)
                            {
                                byte[] hash = CryptoBox.Sha256(png);
                                string hex = CryptoBox.ToHex(hash);
                                if (!string.Equals(hex, _lastAppliedClipHash, StringComparison.Ordinal))
                                {
                                    _lastAppliedClipHash = hex;
                                    byte[] pkt = PacketCodec.BuildClipImage(hash, png);
                                    string dims = imgW + "x" + imgH;
                                    ThreadPool.QueueUserWorkItem(delegate
                                    {
                                        foreach (PeerConnection p in peers) p.SendEncrypted(pkt);
                                        EmitClipboardEvent("sent", "image", png.Length, dims, "");
                                    });
                                }
                            }
                        }
                        return;
                    }
                }

                // 3. Text
                if (allowText && Clipboard.ContainsText())
                {
                    string text = Clipboard.GetText(TextDataFormat.UnicodeText);
                    if (!string.IsNullOrEmpty(text) && text.Length <= 2 * 1024 * 1024)
                    {
                        byte[] raw = Encoding.UTF8.GetBytes(text);
                        byte[] hash = CryptoBox.Sha256(raw);
                        string hex = CryptoBox.ToHex(hash);
                        if (!string.Equals(hex, _lastAppliedClipHash, StringComparison.Ordinal))
                        {
                            _lastAppliedClipHash = hex;
                            byte[] pkt = PacketCodec.BuildClipText(hash, text);
                            string preview = text.Replace("\r", "").Replace("\n", " ").Trim();
                            if (preview.Length > 36) preview = preview.Substring(0, 36) + "…";
                            ThreadPool.QueueUserWorkItem(delegate
                            {
                                foreach (PeerConnection p in peers) p.SendEncrypted(pkt);
                                EmitClipboardEvent("sent", "text", raw.Length, preview, "");
                            });
                        }
                    }
                }
            }
            catch { }
        }

        private void ReadAndSendClipFiles(List<PeerConnection> peers, List<string> paths, long totalBytes)
        {
            try
            {
                List<KeyValuePair<string, byte[]>> files = new List<KeyValuePair<string, byte[]>>();
                using (MemoryStream hashInput = new MemoryStream())
                {
                    foreach (string p in paths)
                    {
                        byte[] data = File.ReadAllBytes(p);
                        string name = Path.GetFileName(p);
                        byte[] nb = Encoding.UTF8.GetBytes(name);
                        hashInput.Write(nb, 0, nb.Length);
                        hashInput.Write(data, 0, data.Length);
                        files.Add(new KeyValuePair<string, byte[]>(name, data));
                    }
                    byte[] hash = CryptoBox.Sha256(hashInput.ToArray());
                    string hex = CryptoBox.ToHex(hash);
                    if (string.Equals(hex, _lastAppliedClipHash, StringComparison.Ordinal)) return;
                    _lastAppliedClipHash = hex;

                    byte[] pkt = PacketCodec.BuildClipFiles(hash, files);
                    foreach (PeerConnection peer in peers) peer.SendEncrypted(pkt);
                    string summary = files.Count == 1 ? files[0].Key : (files[0].Key + " 等 " + files.Count + " 个文件");
                    EmitClipboardEvent("sent", "files", totalBytes, summary, "");
                }
            }
            catch { }
        }

        private void ApplyRemoteClipText(PeerConnection peer, string hexHash, string text)
        {
            bool allow;
            lock (_cfgLock) { allow = _cfg.ClipboardText; }
            if (!allow || string.IsNullOrEmpty(text)) return;
            if (string.Equals(hexHash, _lastAppliedClipHash, StringComparison.Ordinal)) return;
            InvokeOnUi(delegate
            {
                _lastAppliedClipHash = hexHash;
                _suppressClipboardUntilMs = NowMs() + 900;
                RetryClipboard(delegate { Clipboard.SetText(text, TextDataFormat.UnicodeText); });
                string preview = text.Replace("\r", "").Replace("\n", " ").Trim();
                if (preview.Length > 36) preview = preview.Substring(0, 36) + "…";
                EmitClipboardEvent("received", "text", Encoding.UTF8.GetByteCount(text), preview, peer.DeviceName);
            });
        }

        private void ApplyRemoteClipImage(PeerConnection peer, string hexHash, byte[] png)
        {
            bool allow;
            lock (_cfgLock) { allow = _cfg.ClipboardImage; }
            if (!allow || png == null || png.Length == 0) return;
            if (string.Equals(hexHash, _lastAppliedClipHash, StringComparison.Ordinal)) return;
            InvokeOnUi(delegate
            {
                try
                {
                    using (MemoryStream ms = new MemoryStream(png))
                    using (Image img = Image.FromStream(ms))
                    using (Bitmap bmp = new Bitmap(img))
                    {
                        _lastAppliedClipHash = hexHash;
                        _suppressClipboardUntilMs = NowMs() + 900;
                        RetryClipboard(delegate { Clipboard.SetImage(bmp); });
                        EmitClipboardEvent("received", "image", png.Length, bmp.Width + "x" + bmp.Height, peer.DeviceName);
                    }
                }
                catch { }
            });
        }

        private void ApplyRemoteClipFiles(PeerConnection peer, string hexHash, byte[] payload, int offset)
        {
            bool allow;
            int maxMb;
            lock (_cfgLock) { allow = _cfg.ClipboardFiles; maxMb = _cfg.MaxFileMb; }
            if (!allow) return;
            if (string.Equals(hexHash, _lastAppliedClipHash, StringComparison.Ordinal)) return;

            long maxBytes = (long)maxMb * 1024L * 1024L;
            List<KeyValuePair<string, byte[]>> files = PacketCodec.ParseClipFiles(payload, offset, 50, maxBytes);
            if (files.Count == 0) return;

            try
            {
                CleanupOldClipBatches();
                string batchDir = Path.Combine(_clipTempRoot, DateTime.UtcNow.ToString("yyyyMMdd-HHmmss-") + Guid.NewGuid().ToString("N").Substring(0, 6));
                Directory.CreateDirectory(batchDir);
                StringCollection paths = new StringCollection();
                long total = 0;
                foreach (KeyValuePair<string, byte[]> f in files)
                {
                    string outPath = Path.Combine(batchDir, f.Key);
                    int suffix = 1;
                    while (File.Exists(outPath))
                    {
                        string stem = Path.GetFileNameWithoutExtension(f.Key);
                        string ext = Path.GetExtension(f.Key);
                        outPath = Path.Combine(batchDir, stem + "_" + (suffix++) + ext);
                    }
                    File.WriteAllBytes(outPath, f.Value);
                    paths.Add(outPath);
                    total += f.Value.Length;
                }
                string summary = files.Count == 1 ? files[0].Key : (files[0].Key + " 等 " + files.Count + " 个文件");
                InvokeOnUi(delegate
                {
                    _lastAppliedClipHash = hexHash;
                    _suppressClipboardUntilMs = NowMs() + 1000;
                    RetryClipboard(delegate { Clipboard.SetFileDropList(paths); });
                    EmitClipboardEvent("received", "files", total, summary, peer.DeviceName);
                });
            }
            catch { }
        }

        private void CleanupOldClipBatches()
        {
            try
            {
                if (!Directory.Exists(_clipTempRoot)) return;
                DirectoryInfo di = new DirectoryInfo(_clipTempRoot);
                DirectoryInfo[] dirs = di.GetDirectories().OrderByDescending(d => d.CreationTimeUtc).ToArray();
                DateTime cutoff = DateTime.UtcNow.AddHours(-2);
                for (int i = 0; i < dirs.Length; i++)
                {
                    if (i >= 5 || dirs[i].CreationTimeUtc < cutoff)
                    {
                        try { dirs[i].Delete(true); } catch { }
                    }
                }
            }
            catch { }
        }

        private static void RetryClipboard(Action act)
        {
            for (int i = 0; i < 6; i++)
            {
                try { act(); return; }
                catch { Thread.Sleep(35); }
            }
        }

        private void EmitClipboardEvent(string direction, string kind, long bytes, string summary, string peerName)
        {
            Emit(new Dictionary<string, object>
            {
                { "type", "clipboard" },
                { "direction", direction },
                { "kind", kind },
                { "bytes", bytes },
                { "summary", summary ?? "" },
                { "peerName", peerName ?? "" },
                { "ts", NowMs() },
            });
        }

        private void EmitError(string message)
        {
            Emit(new Dictionary<string, object>
            {
                { "type", "error" },
                { "message", message ?? "" },
                { "ts", NowMs() },
            });
        }

        private void EmitStatus()
        {
            Rectangle vb = Native.GetVirtualBounds();
            List<object> peerList = new List<object>();
            foreach (PeerConnection p in SnapshotPeers())
            {
                if (!p.Authenticated) continue;
                peerList.Add(new Dictionary<string, object>
                {
                    { "deviceId", p.DeviceId },
                    { "deviceName", p.DeviceName },
                    { "ip", p.RemoteIp },
                    { "screenW", p.ScreenW },
                    { "screenH", p.ScreenH },
                    { "rttMs", p.RttMs },
                    { "connectedAt", p.ConnectedAtMs },
                });
            }
            List<object> discoveredList = new List<object>();
            lock (_discoveryLock)
            {
                foreach (DiscoveredDevice d in _discoveredDevices.Values)
                {
                    discoveredList.Add(new Dictionary<string, object>
                    {
                        { "deviceId", d.DeviceId },
                        { "deviceName", d.DeviceName },
                        { "ip", d.Ip },
                        { "port", d.Port },
                        { "screenW", d.ScreenW },
                        { "screenH", d.ScreenH },
                        { "lastSeenMs", d.LastSeenMs },
                    });
                }
            }
            List<object> pendingReqList = new List<object>();
            lock (_pairReqLock)
            {
                foreach (PendingPairRequest r in _pendingPairRequests.Values)
                {
                    pendingReqList.Add(new Dictionary<string, object>
                    {
                        { "requestId", r.RequestId },
                        { "deviceId", r.DeviceId },
                        { "deviceName", r.DeviceName },
                        { "ip", r.RemoteIp },
                        { "port", r.RemotePort },
                        { "screenW", r.ScreenW },
                        { "screenH", r.ScreenH },
                        { "createdAt", r.CreatedAtMs },
                    });
                }
            }
            string myId, myName, edgeMode;
            bool wrap;
            int port;
            long layoutUpd;
            lock (_cfgLock)
            {
                myId = _cfg.DeviceId;
                myName = _cfg.DeviceName;
                edgeMode = _cfg.EdgeMode;
                wrap = _cfg.WrapAround;
                port = _cfg.Port;
                layoutUpd = _cfg.LayoutUpdatedAt;
            }
            Emit(new Dictionary<string, object>
            {
                { "type", "status" },
                { "deviceId", myId },
                { "deviceName", myName },
                { "listeningPort", _listeningPort },
                { "configuredPort", port },
                { "screenW", vb.Width },
                { "screenH", vb.Height },
                { "edgeMode", edgeMode },
                { "wrapAround", wrap },
                { "layout", GetEffectiveLayout() },
                { "layoutUpdatedAt", layoutUpd },
                { "activeTargetId", _remoteTargetId ?? "" },
                { "controlledById", _controlledById ?? "" },
                { "peers", peerList },
                { "discoveredPeers", discoveredList },
                { "pendingRequests", pendingReqList },
                { "pendingOutbound", _pendingOutboundPair },
                { "lastError", CurrentError() },
            });
        }

        private void InvokeOnUi(Action act)
        {
            try
            {
                if (_form != null && _form.IsHandleCreated && !_form.IsDisposed)
                {
                    if (_form.InvokeRequired) _form.BeginInvoke(act);
                    else act();
                }
            }
            catch { }
        }

        private static float Clamp01(float v)
        {
            if (v < 0f) return 0f;
            if (v > 1f) return 1f;
            return v;
        }
    }

    internal static class SelfTest
    {
        public static int Run()
        {
            // 1. Crypto round-trip, wrong key rejection, HMAC tamper detection
            CryptoBox.KeyMaterial km1 = CryptoBox.Derive("AGY-TEST-KEY-2026");
            CryptoBox.KeyMaterial km2 = CryptoBox.Derive("AGY-TEST-KEY-2026");
            CryptoBox.KeyMaterial kmBad = CryptoBox.Derive("WRONG-KEY-9999");
            if (km1.FingerprintHex != km2.FingerprintHex || km1.FingerprintHex == kmBad.FingerprintHex)
                throw new Exception("Key fingerprint mismatch");

            byte[] sample = PacketCodec.BuildMouseMove(-42, 137);
            byte[] wire = CryptoBox.EncryptFrame(km1, sample);
            int payloadLen = PacketCodec.ReadInt32BE(wire, 0);
            byte[] body = new byte[payloadLen];
            Buffer.BlockCopy(wire, 4, body, 0, payloadLen);

            byte[] dec = CryptoBox.DecryptFramePayload(km2, body);
            if (dec == null || dec.Length != sample.Length || PacketCodec.ReadInt32BE(dec, 1) != -42 || PacketCodec.ReadInt32BE(dec, 5) != 137)
                throw new Exception("Crypto decrypt mismatch");
            if (CryptoBox.DecryptFramePayload(kmBad, body) != null)
                throw new Exception("Wrong key should be rejected");
            byte[] tampered = (byte[])body.Clone();
            tampered[20] ^= 0xFF;
            if (CryptoBox.DecryptFramePayload(km2, tampered) != null)
                throw new Exception("Tampered frame should be rejected");

            // 2. Layout neighbor resolution (horizontal + vertical + wrapAround)
            List<string> layout = LayoutResolver.NormalizeLayout(new List<string> { "pc-a", "pc-b", "pc-c" }, "pc-b", new[] { "pc-a", "pc-c" });
            if (LayoutResolver.FindNeighbor(layout, "pc-b", Side.LEFT, "horizontal", false) != "pc-a") throw new Exception("Left neighbor failed");
            if (LayoutResolver.FindNeighbor(layout, "pc-b", Side.RIGHT, "horizontal", false) != "pc-c") throw new Exception("Right neighbor failed");
            if (LayoutResolver.FindNeighbor(layout, "pc-a", Side.LEFT, "horizontal", false) != null) throw new Exception("Boundary check failed");
            if (LayoutResolver.FindNeighbor(layout, "pc-a", Side.LEFT, "horizontal", true) != "pc-c") throw new Exception("WrapAround failed");
            if (LayoutResolver.FindNeighbor(layout, "pc-b", Side.TOP, "vertical", false) != "pc-a") throw new Exception("Vertical top failed");
            if (LayoutResolver.FindNeighbor(layout, "pc-b", Side.BOTTOM, "vertical", false) != "pc-c") throw new Exception("Vertical bottom failed");

            // 3. Clipboard files framing + path traversal sanitization
            List<KeyValuePair<string, byte[]>> files = new List<KeyValuePair<string, byte[]>>
            {
                new KeyValuePair<string, byte[]>("..\\..\\evil\\hello.txt", Encoding.UTF8.GetBytes("hello lan kvm")),
                new KeyValuePair<string, byte[]>("photo.png", new byte[] { 137, 80, 78, 71, 1, 2, 3, 4 }),
            };
            byte[] fHash = CryptoBox.Sha256(Encoding.UTF8.GetBytes("files-test"));
            byte[] fPkt = PacketCodec.BuildClipFiles(fHash, files);
            List<KeyValuePair<string, byte[]>> parsed = PacketCodec.ParseClipFiles(fPkt, 33, 50, 50 * 1024 * 1024);
            if (parsed.Count != 2 || parsed[0].Key != "hello.txt" || Encoding.UTF8.GetString(parsed[0].Value) != "hello lan kvm")
                throw new Exception("Clip files round-trip failed");

            // 4. Loopback encrypted TCP frame exchange
            TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;
            byte[] receivedPlain = null;
            Thread srv = new Thread((ThreadStart)delegate
            {
                using (TcpClient c = listener.AcceptTcpClient())
                using (NetworkStream ns = c.GetStream())
                {
                    byte[] lb = new byte[4];
                    if (PacketCodec.ReadExact(ns, lb, 4))
                    {
                        int n = PacketCodec.ReadInt32BE(lb, 0);
                        byte[] b = new byte[n];
                        if (PacketCodec.ReadExact(ns, b, n))
                            receivedPlain = CryptoBox.DecryptFramePayload(km2, b);
                    }
                }
            }) { IsBackground = true };
            srv.Start();
            using (TcpClient cli = new TcpClient())
            {
                cli.NoDelay = true;
                cli.Connect(IPAddress.Loopback, port);
                byte[] outFrame = CryptoBox.EncryptFrame(km1, PacketCodec.BuildClipText(fHash, "跨电脑复制测试"));
                cli.GetStream().Write(outFrame, 0, outFrame.Length);
            }
            srv.Join(3000);
            listener.Stop();
            if (receivedPlain == null || receivedPlain[0] != MsgType.CLIP_TEXT || Encoding.UTF8.GetString(receivedPlain, 33, receivedPlain.Length - 33) != "跨电脑复制测试")
                throw new Exception("Loopback encrypted TCP exchange failed");

            // 5. MiniJson round-trip
            Dictionary<string, object> obj = new Dictionary<string, object>
            {
                { "type", "config" },
                { "port", 24800 },
                { "ok", true },
                { "layout", new List<object> { "a", "b" } },
            };
            Dictionary<string, object> reparsed = MiniJson.Parse(MiniJson.Serialize(obj)) as Dictionary<string, object>;
            if (MiniJson.GetStr(reparsed, "type", "") != "config" || MiniJson.GetInt(reparsed, "port", 0) != 24800 || MiniJson.GetStrList(reparsed, "layout").Count != 2)
                throw new Exception("MiniJson round-trip failed");

            // 6. Deterministic default layout agreement across peers + high-rate TLS crypto reuse
            List<string> defA = LayoutResolver.NormalizeLayout(null, "pc-a", new[] { "pc-b" });
            List<string> defB = LayoutResolver.NormalizeLayout(null, "pc-b", new[] { "pc-a" });
            if (defA.Count != 2 || defB.Count != 2 || defA[0] != defB[0] || defA[1] != defB[1])
                throw new Exception("Default layout order must agree across peers");

            byte[] scratchBody = new byte[4096];
            byte[] prevIv = null;
            for (int i = 0; i < 200; i++)
            {
                byte[] mv = PacketCodec.BuildMouseMove(i - 100, 50 - i);
                byte[] wf = CryptoBox.EncryptFrame(km1, mv);
                int bLen = PacketCodec.ReadInt32BE(wf, 0);
                Buffer.BlockCopy(wf, 4, scratchBody, 0, bLen);
                if (prevIv != null)
                {
                    bool sameIv = true;
                    for (int k = 0; k < 16; k++) { if (prevIv[k] != scratchBody[k]) { sameIv = false; break; } }
                    if (sameIv) throw new Exception("Duplicate IV in reused TLS crypto state");
                }
                prevIv = new byte[16];
                Buffer.BlockCopy(scratchBody, 0, prevIv, 0, 16);
                byte[] dp = CryptoBox.DecryptFramePayload(km2, scratchBody, bLen);
                if (dp == null || PacketCodec.ReadInt32BE(dp, 1) != (i - 100) || PacketCodec.ReadInt32BE(dp, 5) != (50 - i))
                    throw new Exception("TLS crypto reuse decrypt mismatch at iter " + i);
            }

            // 7. Pre-auth gate: per-IP cap, global cap, slot release, small pre-auth frame limit
            PreAuthGate gate = new PreAuthGate();
            for (int i = 0; i < PreAuthGate.MaxPendingPerIp; i++)
                if (!gate.TryEnter("10.0.0.1")) throw new Exception("Pre-auth gate rejected within per-IP cap");
            if (gate.TryEnter("10.0.0.1")) throw new Exception("Pre-auth gate must enforce per-IP cap");
            gate.Leave("10.0.0.1");
            if (!gate.TryEnter("10.0.0.1")) throw new Exception("Pre-auth gate must release per-IP slot");
            int ipIdx = 2;
            while (gate.Pending < PreAuthGate.MaxPendingTotal)
            {
                if (!gate.TryEnter("10.0.0." + ipIdx)) ipIdx++;
            }
            if (gate.TryEnter("10.0.9.9")) throw new Exception("Pre-auth gate must enforce global cap");
            gate.Leave("10.0.0.1");
            gate.Leave("10.0.0.250"); // never entered: must not corrupt counters
            if (gate.Pending != PreAuthGate.MaxPendingTotal - 1 || !gate.TryEnter("10.0.9.9"))
                throw new Exception("Pre-auth gate slot accounting failed");
            byte[] helloProbe = CryptoBox.EncryptFrame(km1, PacketCodec.BuildJson(MsgType.HELLO, new Dictionary<string, object>
            {
                { "deviceId", Guid.NewGuid().ToString("N") },
                { "deviceName", "测试电脑-DESKTOP-0000" },
                { "layout", new List<string> { Guid.NewGuid().ToString("N"), Guid.NewGuid().ToString("N"), Guid.NewGuid().ToString("N"), Guid.NewGuid().ToString("N") } },
                { "nonce", Guid.NewGuid().ToString("N") },
            }));
            if (PacketCodec.ReadInt32BE(helloProbe, 0) > PreAuthGate.MaxFrameBytes(false))
                throw new Exception("Normal HELLO must fit within pre-auth frame limit");
            if (PreAuthGate.MaxFrameBytes(false) >= PreAuthGate.MaxFrameBytes(true) || PreAuthGate.MaxFrameBytes(true) != 128 * 1024 * 1024)
                throw new Exception("Pre-auth frame limit must be smaller than authenticated limit");

            // 8. Discovery helper: RFC1918 classification, virtual NIC filter, capped /24 & narrow subnet sweep
            if (!NetworkDiscoveryHelper.IsPrivateRfc1918(IPAddress.Parse("172.19.65.38"))
                || !NetworkDiscoveryHelper.IsPrivateRfc1918(IPAddress.Parse("192.168.1.10"))
                || !NetworkDiscoveryHelper.IsPrivateRfc1918(IPAddress.Parse("10.0.0.5"))
                || NetworkDiscoveryHelper.IsPrivateRfc1918(IPAddress.Parse("198.18.0.1"))
                || NetworkDiscoveryHelper.IsPrivateRfc1918(IPAddress.Parse("100.64.0.1"))
                || NetworkDiscoveryHelper.IsPrivateRfc1918(IPAddress.Parse("172.32.0.1")))
                throw new Exception("RFC1918 classification failed");
            if (!NetworkDiscoveryHelper.IsLikelyVirtualAdapter("vEthernet (WSL)", "Hyper-V Virtual Ethernet Adapter", NetworkInterfaceType.Ethernet)
                || !NetworkDiscoveryHelper.IsLikelyVirtualAdapter("Mihomo", "Wintun Userspace Tunnel", NetworkInterfaceType.Ethernet)
                || NetworkDiscoveryHelper.IsLikelyVirtualAdapter("以太网", "Intel(R) Ethernet Controller I226-V", NetworkInterfaceType.Ethernet)
                || NetworkDiscoveryHelper.IsLikelyVirtualAdapter("WLAN", "Realtek 8852CE WiFi 6E PCI-E NIC", NetworkInterfaceType.Wireless80211))
                throw new Exception("Virtual NIC classification failed");
            List<IPAddress> sweep24 = NetworkDiscoveryHelper.BuildLocalSweepTargets(IPAddress.Parse("172.19.65.38"), IPAddress.Parse("255.255.255.0"));
            if (sweep24.Count != 253 || sweep24.Contains(IPAddress.Parse("172.19.65.38")) || !sweep24.Contains(IPAddress.Parse("172.19.65.1")) || !sweep24.Contains(IPAddress.Parse("172.19.65.254")))
                throw new Exception("/24 sweep target generation failed: " + sweep24.Count);
            List<IPAddress> sweep16 = NetworkDiscoveryHelper.BuildLocalSweepTargets(IPAddress.Parse("172.19.65.38"), IPAddress.Parse("255.255.0.0"));
            if (sweep16.Count != 253 || !sweep16.Contains(IPAddress.Parse("172.19.65.254")) || sweep16.Contains(IPAddress.Parse("172.19.66.1")))
                throw new Exception("/16 sweep must cap to local /24");
            List<IPAddress> sweep26 = NetworkDiscoveryHelper.BuildLocalSweepTargets(IPAddress.Parse("192.168.1.70"), IPAddress.Parse("255.255.255.192"));
            if (sweep26.Count != 61 || !sweep26.Contains(IPAddress.Parse("192.168.1.65")) || !sweep26.Contains(IPAddress.Parse("192.168.1.126")) || sweep26.Contains(IPAddress.Parse("192.168.1.64")))
                throw new Exception("/26 narrow subnet sweep failed: " + sweep26.Count);
            // Smoke-check GetActivePrivateTcpPeers returns cleanly without throwing or including loopback
            List<IPAddress> tcpPeers = NetworkDiscoveryHelper.GetActivePrivateTcpPeers(new HashSet<string>(StringComparer.Ordinal));
            foreach (IPAddress tp in tcpPeers)
            {
                if (!NetworkDiscoveryHelper.IsPrivateRfc1918(tp))
                    throw new Exception("GetActivePrivateTcpPeers returned non-RFC1918 IP: " + tp);
            }

            // 9. RSA-2048 OAEP pair-key exchange + FingerprintBytes lookup for keyless pairing
            string rsaPub;
            using (RSACryptoServiceProvider rsaPair = CryptoBox.CreateEphemeralRsa(out rsaPub))
            {
                string randKey = CryptoBox.GenerateRandomPairKey();
                if (string.IsNullOrEmpty(randKey) || randKey.Length < 32)
                    throw new Exception("Random pair key generation failed");
                byte[] rsaCipher = CryptoBox.RsaEncrypt(rsaPub, Encoding.UTF8.GetBytes(randKey));
                string decRandKey = Encoding.UTF8.GetString(CryptoBox.RsaDecrypt(rsaPair, rsaCipher));
                if (!string.Equals(decRandKey, randKey, StringComparison.Ordinal))
                    throw new Exception("RSA-2048 OAEP pair key round-trip mismatch");
                CryptoBox.KeyMaterial kmPair = CryptoBox.Derive(decRandKey);
                if (kmPair == null || kmPair.FingerprintBytes == null || kmPair.FingerprintBytes.Length != 16 || CryptoBox.ToHex(kmPair.FingerprintBytes) != kmPair.FingerprintHex)
                    throw new Exception("Pair key FingerprintBytes mismatch");
            }

            Console.Out.WriteLine("{\"ok\":true,\"tests\":9}");
            return 0;
        }
    }

    internal static class Program
    {
        [STAThread]
        public static int Main(string[] args)
        {
            try { Console.InputEncoding = new UTF8Encoding(false); } catch { }
            try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
            if (args != null && args.Length > 0 && string.Equals(args[0], "--self-test", StringComparison.OrdinalIgnoreCase))
            {
                try
                {
                    return SelfTest.Run();
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine(ex.ToString());
                    return 1;
                }
            }
            KvmEngine engine = new KvmEngine();
            engine.Run();
            return 0;
        }
    }
}
