using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using Windows.Foundation;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

public static class ScreenshotOcrTool
{
    private static OcrEngine _cachedZhEngine;
    private static OcrEngine _cachedEnEngine;
    private static OcrEngine _cachedFallbackEngine;
    private static bool _enginesInited = false;

    private static T Wait<T>(IAsyncOperation<T> op)
    {
        if (op.Status == AsyncStatus.Started)
        {
            using (ManualResetEventSlim ev = new ManualResetEventSlim(false))
            {
                op.Completed = delegate(IAsyncOperation<T> info, AsyncStatus status)
                {
                    try { ev.Set(); } catch { }
                };
                if (op.Status == AsyncStatus.Started)
                {
                    if (!ev.Wait(15000))
                        throw new TimeoutException("OCR operation timed out");
                }
            }
        }
        return op.GetResults();
    }

    private static void EnsureEngines()
    {
        if (_enginesInited) return;
        _cachedZhEngine = FindEngine("zh");
        _cachedEnEngine = FindEngine("en");
        _cachedFallbackEngine = OcrEngine.TryCreateFromUserProfileLanguages();
        _enginesInited = true;
    }

    private static OcrEngine FindEngine(string langPrefix)
    {
        if (string.IsNullOrEmpty(langPrefix)) return null;
        var lang = OcrEngine.AvailableRecognizerLanguages.FirstOrDefault(
            x => x.LanguageTag.StartsWith(langPrefix, StringComparison.OrdinalIgnoreCase));
        return lang != null ? OcrEngine.TryCreateFromLanguage(lang) : null;
    }

    private static string RunEngine(OcrEngine engine, SoftwareBitmap bmp)
    {
        var res = Wait(engine.RecognizeAsync(bmp));
        return string.Join("\n", res.Lines.Select(l => l.Text));
    }

    private static int CountCjk(string text)
    {
        int n = 0;
        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            if (ch >= '\u3400' && ch <= '\u9fff') n++;
        }
        return n;
    }

    private static int CountLatin(string text)
    {
        int n = 0;
        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) n++;
        }
        return n;
    }

    private static int CountWordChars(string text)
    {
        int n = 0;
        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || (ch >= '\u3400' && ch <= '\u9fff')) n++;
        }
        return n;
    }

    private static bool DetectDarkBackground(Bitmap src)
    {
        int w = src.Width;
        int h = src.Height;
        if (w < 8 || h < 8) return false;
        int stepX = Math.Max(1, w / 28);
        int stepY = Math.Max(1, h / 28);
        long lumSum = 0;
        int darkCount = 0;
        int total = 0;
        for (int y = 0; y < h; y += stepY)
        {
            for (int x = 0; x < w; x += stepX)
            {
                Color c = src.GetPixel(x, y);
                int lum = (c.R * 299 + c.G * 587 + c.B * 114) / 1000;
                lumSum += lum;
                if (lum < 110) darkCount++;
                total++;
            }
        }
        if (total == 0) return false;
        double avgLum = (double)lumSum / total;
        double darkRatio = (double)darkCount / total;
        return avgLum < 112.0 && darkRatio > 0.55;
    }

    private static byte[] PrepareBmpBytesForOcr(string filePath)
    {
        using (Image raw = Image.FromFile(filePath))
        using (Bitmap src = new Bitmap(raw))
        {
            int sw = src.Width;
            int sh = src.Height;
            float scale = 1.0f;
            if (sw < 200 || sh < 96) scale = 2.0f;
            else if (sw < 480 && sh < 180) scale = 1.5f;

            int maxDim = 2500;
            if (sw * scale > maxDim) scale = (float)maxDim / Math.Max(1, sw);
            if (sh * scale > maxDim) scale = Math.Min(scale, (float)maxDim / Math.Max(1, sh));
            if (scale < 1.0f) scale = 1.0f;

            int pad = 16;
            int dw = Math.Max(1, (int)Math.Round(sw * scale));
            int dh = Math.Max(1, (int)Math.Round(sh * scale));
            bool darkMode = DetectDarkBackground(src);

            using (Bitmap prep = new Bitmap(dw + pad * 2, dh + pad * 2, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(prep))
                {
                    g.Clear(Color.White);
                    if (scale > 1.01f)
                    {
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.SmoothingMode = SmoothingMode.HighQuality;
                        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    }
                    else
                    {
                        g.InterpolationMode = InterpolationMode.NearestNeighbor;
                        g.PixelOffsetMode = PixelOffsetMode.Half;
                    }

                    if (darkMode)
                    {
                        // 暗色背景反色并轻度拉高对比度，显著提升 WinRT OCR 对深色界面/终端截图的识别率
                        float c = 1.15f;
                        float t = 1.0f + (1.0f - c) * 0.5f;
                        ColorMatrix cm = new ColorMatrix(new float[][]
                        {
                            new float[] { -c,  0,  0, 0, 0 },
                            new float[] {  0, -c,  0, 0, 0 },
                            new float[] {  0,  0, -c, 0, 0 },
                            new float[] {  0,  0,  0, 1, 0 },
                            new float[] {  t,  t,  t, 0, 1 }
                        });
                        using (ImageAttributes attr = new ImageAttributes())
                        {
                            attr.SetColorMatrix(cm);
                            g.DrawImage(src, new Rectangle(pad, pad, dw, dh), 0, 0, sw, sh, GraphicsUnit.Pixel, attr);
                        }
                    }
                    else
                    {
                        g.DrawImage(src, new Rectangle(pad, pad, dw, dh), 0, 0, sw, sh, GraphicsUnit.Pixel);
                    }
                }
                using (MemoryStream ms = new MemoryStream())
                {
                    prep.Save(ms, ImageFormat.Bmp);
                    return ms.ToArray();
                }
            }
        }
    }

    private static string Recognize(string filePath, string preferLang)
    {
        EnsureEngines();
        byte[] bmpBytes = PrepareBmpBytesForOcr(filePath);
        using (InMemoryRandomAccessStream ras = new InMemoryRandomAccessStream())
        {
            using (DataWriter writer = new DataWriter(ras.GetOutputStreamAt(0)))
            {
                writer.WriteBytes(bmpBytes);
                Wait(writer.StoreAsync());
                writer.DetachStream();
            }
            ras.Seek(0);
            var dec = Wait(BitmapDecoder.CreateAsync(ras));
            var bmp = Wait(dec.GetSoftwareBitmapAsync());

            if (preferLang.StartsWith("zh", StringComparison.OrdinalIgnoreCase))
            {
                OcrEngine zhOnly = _cachedZhEngine ?? _cachedFallbackEngine;
                if (zhOnly == null) throw new Exception("系统没有可用的 OCR 语言包");
                return RunEngine(zhOnly, bmp);
            }
            if (preferLang.StartsWith("en", StringComparison.OrdinalIgnoreCase))
            {
                OcrEngine enOnly = _cachedEnEngine ?? _cachedFallbackEngine;
                if (enOnly == null) throw new Exception("系统没有可用的 OCR 语言包");
                return RunEngine(enOnly, bmp);
            }

            if (_cachedZhEngine != null)
            {
                string zhText = RunEngine(_cachedZhEngine, bmp);
                int cjk = CountCjk(zhText);
                int latin = CountLatin(zhText);
                if (cjk >= 4 && latin <= cjk * 4) return zhText;
                if (_cachedEnEngine != null)
                {
                    string enText = RunEngine(_cachedEnEngine, bmp);
                    if (string.IsNullOrWhiteSpace(zhText)) return enText;
                    if (cjk < 3 && !string.IsNullOrWhiteSpace(enText)) return enText;
                    if (CountLatin(enText) > latin + 6 && cjk < 4 && CountWordChars(enText) >= CountWordChars(zhText)) return enText;
                }
                return zhText;
            }

            if (_cachedFallbackEngine == null) throw new Exception("系统没有可用的 OCR 语言包");
            return RunEngine(_cachedFallbackEngine, bmp);
        }
    }

    private static string EscapeJson(string s)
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
                    if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }

    private static Dictionary<string, string> ParseFlatJson(string json)
    {
        Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (string.IsNullOrEmpty(json)) return map;
        int i = 0, n = json.Length;
        while (i < n && char.IsWhiteSpace(json[i])) i++;
        if (i >= n || json[i] != '{') return map;
        i++;
        while (i < n)
        {
            while (i < n && (char.IsWhiteSpace(json[i]) || json[i] == ',')) i++;
            if (i >= n || json[i] == '}') break;
            string key = ReadJsonStr(json, ref i);
            if (key == null) break;
            while (i < n && char.IsWhiteSpace(json[i])) i++;
            if (i >= n || json[i] != ':') break;
            i++;
            while (i < n && char.IsWhiteSpace(json[i])) i++;
            string val = (i < n && json[i] == '"') ? ReadJsonStr(json, ref i) : ReadJsonBare(json, ref i);
            map[key] = val ?? "";
        }
        return map;
    }

    private static string ReadJsonStr(string s, ref int i)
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
            else sb.Append(c);
        }
        return sb.ToString();
    }

    private static string ReadJsonBare(string s, ref int i)
    {
        int start = i;
        while (i < s.Length && s[i] != ',' && s[i] != '}' && !char.IsWhiteSpace(s[i])) i++;
        return s.Substring(start, i - start);
    }

    private static int RunDaemon()
    {
        EnsureEngines();
        Console.Out.WriteLine("{\"type\":\"ready\"}");
        Console.Out.Flush();
        using (StreamReader sr = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
        {
            string line;
            while ((line = sr.ReadLine()) != null)
            {
                line = line.Trim();
                if (string.IsNullOrEmpty(line)) continue;
                Dictionary<string, string> msg = ParseFlatJson(line);
                string type = msg.ContainsKey("type") ? msg["type"] : "ocr";
                if (type == "shutdown") break;
                string reqId = msg.ContainsKey("reqId") ? msg["reqId"] : "";
                string rawFile = msg.ContainsKey("file") ? msg["file"] : "";
                string lang = msg.ContainsKey("lang") && !string.IsNullOrEmpty(msg["lang"]) ? msg["lang"] : "auto";
                try
                {
                    string filePath = Path.GetFullPath(rawFile);
                    if (!File.Exists(filePath))
                        throw new FileNotFoundException("图片文件不存在");
                    string text = Recognize(filePath, lang);
                    Console.Out.WriteLine(string.Format(
                        "{{\"reqId\":\"{0}\",\"ok\":true,\"text\":\"{1}\",\"error\":\"\"}}",
                        EscapeJson(reqId),
                        EscapeJson(text)));
                }
                catch (Exception ex)
                {
                    string err = ex.GetBaseException() != null ? ex.GetBaseException().Message : ex.Message;
                    Console.Out.WriteLine(string.Format(
                        "{{\"reqId\":\"{0}\",\"ok\":false,\"text\":\"\",\"error\":\"{1}\"}}",
                        EscapeJson(reqId),
                        EscapeJson(err)));
                }
                Console.Out.Flush();
            }
        }
        return 0;
    }

    private static int RunSelfTest()
    {
        var langs = OcrEngine.AvailableRecognizerLanguages
            .Select(l => "\"" + EscapeJson(l.LanguageTag) + "\"")
            .ToArray();
        Console.Out.WriteLine(string.Format(
            "{{\"ok\":true,\"platform\":\"win32\",\"engine\":\"winrt-ocr\",\"languages\":[{0}]}}",
            string.Join(",", langs)));
        return 0;
    }

    public static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args != null && args.Length > 0 && args[0] == "--self-test")
        {
            try { return RunSelfTest(); }
            catch (Exception ex)
            {
                Console.Error.Write(ex.GetBaseException() != null ? ex.GetBaseException().Message : ex.Message);
                return 1;
            }
        }
        if (args != null && args.Length > 0 && args[0] == "--daemon")
        {
            try { return RunDaemon(); }
            catch (Exception ex)
            {
                Console.Error.Write(ex.Message);
                return 1;
            }
        }
        if (args == null || args.Length < 1)
        {
            Console.Error.Write("缺少待识别图片路径");
            return 2;
        }
        string filePath;
        try { filePath = Path.GetFullPath(args[0]); }
        catch (Exception ex)
        {
            Console.Error.Write("图片路径无效：" + ex.Message);
            return 2;
        }
        if (!File.Exists(filePath))
        {
            Console.Error.Write("图片文件不存在");
            return 2;
        }
        string preferLang = args.Length > 1 ? args[1] : "auto";
        try
        {
            Console.Out.Write(Recognize(filePath, preferLang));
            return 0;
        }
        catch (Exception ex)
        {
            string msg = ex.GetBaseException() != null ? ex.GetBaseException().Message : ex.Message;
            Console.Error.Write(msg);
            return 1;
        }
    }
}
