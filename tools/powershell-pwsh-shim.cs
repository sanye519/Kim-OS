using System;
using System.Diagnostics;
using System.IO;
using System.Text;

// Minimal forwarder named powershell.exe that transparently delegates to PowerShell 7 (pwsh.exe).
// Placed in its own directory prepended to child process PATH so AI CLIs hardcoded to invoke
// "powershell.exe" run under PowerShell 7 instead of Windows PowerShell 5.1.
static class PowerShellPwshShim {
    static string ResolveTarget() {
        string fromEnv = Environment.GetEnvironmentVariable("AGY_PWSH_SHIM_TARGET");
        if (!String.IsNullOrWhiteSpace(fromEnv)) return fromEnv;

        // 优先交给 CreateProcess 按名解析 pwsh.exe（天然兼容商店版 AppExecLink 别名与版本升级，
        // 且本转发器文件名为 powershell.exe，不会与 pwsh.exe 发生自递归）。
        // 若 MSI 安装在非 PATH 场景也可通过 AGY_PWSH_SHIM_TARGET 指定完整路径。
        string programFiles = Environment.GetEnvironmentVariable("ProgramFiles");
        if (!String.IsNullOrEmpty(programFiles)) {
            string msiPath = Path.Combine(programFiles, "PowerShell", "7", "pwsh.exe");
            if (File.Exists(msiPath)) return msiPath;
        }
        return "pwsh.exe";
    }

    static string QuoteArg(string a) {
        if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '\n', '"' }) < 0) return a;
        var sb = new StringBuilder();
        sb.Append('"');
        int slashes = 0;
        foreach (char c in a) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') {
                sb.Append('\\', slashes * 2 + 1);
                sb.Append('"');
            } else {
                sb.Append('\\', slashes);
                sb.Append(c);
            }
            slashes = 0;
        }
        sb.Append('\\', slashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    static int Main(string[] args) {
        string target = ResolveTarget();
        var psi = new ProcessStartInfo();
        psi.FileName = target;
        var sb = new StringBuilder();
        for (int i = 0; i < args.Length; i++) {
            if (i > 0) sb.Append(' ');
            sb.Append(QuoteArg(args[i]));
        }
        psi.Arguments = sb.ToString();
        psi.UseShellExecute = false;
        psi.EnvironmentVariables["NO_COLOR"] = "1";
        psi.EnvironmentVariables["POWERSHELL_TELEMETRY_OPTOUT"] = "1";

        Process p = null;
        ConsoleCancelEventHandler handler = null;
        try {
            p = new Process();
            p.StartInfo = psi;
            handler = (s, e) => {
                e.Cancel = true;
                try { if (!p.HasExited) p.Kill(); } catch {}
            };
            Console.CancelKeyPress += handler;
            p.Start();
            p.WaitForExit();
            Console.CancelKeyPress -= handler;
            return p.ExitCode;
        } catch (Exception ex) {
            try { Console.Error.WriteLine("powershell->pwsh shim error: " + ex.Message); } catch {}
            return 1;
        }
    }
}
