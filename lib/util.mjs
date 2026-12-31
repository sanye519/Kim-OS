/**
 * 跨模块共用的小工具。
 *
 * 只放「逐字相同且语义一致」的实现；语义不同的同名函数（如各进程自己的
 * normWsKey / postInternal / parseArgs）一律保留在各自模块里，不要为了统一而改变行为。
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { json } from './proxy-http.mjs';

/** 从 `--port` 参数或 `AGY_ACP_PORT` 环境变量解析端口（独立钩子进程共用）。 */
export function parsePort(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port' && argv[i + 1]) return normalizePort(argv[i + 1]);
  }
  return normalizePort(process.env.AGY_ACP_PORT);
}

/** 端口范围校验：非数字 / 越界（<1 或 >65535）一律返回 0，由调用方回退默认值。 */
function normalizePort(raw) {
  const n = Math.trunc(Number(raw) || 0);
  return n >= 1 && n <= 65535 ? n : 0;
}

/** 本地日期键 YYYY-MM-DD（Token 账本统一使用的本地「天」口径）。 */
export function localUsageDateKey(ts) {
  const d = new Date(Number(ts));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 统一非负有限数值归一化：NaN / Infinity / 负数一律按 0 计（Token 账本、压缩统计与内核用量共用）。 */
export function finiteNonNeg(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 统一 JSON 响应并返回 true，方便扩展路由直接 `return sendJson(...)`。 */
export function sendJson(res, code, data) {
  json(res, code, data);
  return true;
}

/** 统一错误响应：优先用 `err.statusCode`，缺省用 `fallbackCode`。 */
export function sendError(res, err, { fallbackCode = 500, fallbackMessage = '处理失败' } = {}) {
  const code = Number(err?.statusCode) || fallbackCode;
  return sendJson(res, code, { ok: false, error: err?.message || fallbackMessage });
}

/** 解析 Windows .cmd/.bat 脚本真实路径（优先 node.exe 同级目录，再查 PATH），避免裸名被 cmd 引号嵌套错指到 cwd。 */
function resolveWindowsScriptPath(cmd) {
  const raw = String(cmd || '').trim();
  if (!raw || /[\\/]/.test(raw)) return raw;
  const names = /\.(?:cmd|bat)$/i.test(raw) ? [raw] : [`${raw}.cmd`, `${raw}.bat`];
  const dirs = [path.dirname(process.execPath), ...(process.env.PATH || '').split(path.delimiter)];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      try { if (fs.existsSync(full)) return full; } catch { /* ignore */ }
    }
  }
  return raw;
}

/** Windows 上为 .cmd/.bat 或 npm/npx 等脚本构造免 shell:true 的调用参数（消除 Node 24 DEP0190 并防 cmd 元字符注入）。 */
function escapeCmdArg(raw) {
  const s = String(raw ?? '');
  if (/[\r\n\0]/.test(s)) {
    throw new Error('命令行参数包含非法的换行或空字符');
  }
  if (!s) return '""';
  // 1. 按 Windows CommandLineToArgvW 规则，位于 " 或结尾闭合引号前的连续反斜杠需翻倍，防止 \" 吃掉闭合引号；
  // 2. 在 cmd /d /s /c call ... 下，双引号内部仍会展开 %VAR%，且内部双引号会直接破出引号执行 & / | 命令；
  //    将 " 拆为 "^""、% 拆为 "^%"、! 拆为 "^!"（无空格相邻段会被 cmd 合并为同一参数）。
  const doubled = s.replace(/(\\+)(?="|$)/g, '$1$1');
  return `"${doubled.replace(/["%!]/g, (ch) => `"^${ch}"`)}"`;
}

const CSC_CANDIDATES = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
];

/** 查找 Windows 内置 .NET 4.x csc.exe 编译器路径。 */
export function findCscCompiler() {
  if (process.platform !== 'win32') return '';
  const windir = process.env.WINDIR || 'C:\\Windows';
  for (const candidate of CSC_CANDIDATES) {
    const p = candidate.replace(/^C:\\Windows/i, windir);
    try {
      if (fs.existsSync(p)) return p;
    } catch { /* ignore */ }
  }
  return '';
}

/**
 * 按源码 SHA256 增量编译 Windows 内置 .NET 4.x C# 原生辅助进程（LAN KVM / 桌面截屏助手共用）。
 */
export async function compileCsharpAgentBinary({
  csSourcePath,
  agentExePath,
  agentHashPath,
  dataDir,
  target = 'exe',
  extraRefs = [],
  platformErrorMsg = '原生引擎仅支持 Windows 10/11',
  missingSourceMsg = '缺少原生引擎源码',
  compileErrorPrefix = '原生引擎编译失败',
  writeErrorPrefix = '写入引擎文件失败',
  force = false,
  onCompiling = null,
  beforeReplaceExe = null,
  onCompiled = null,
  onError = null,
}) {
  if (process.platform !== 'win32') throw new Error(platformErrorMsg);
  if (!fs.existsSync(csSourcePath)) throw new Error(missingSourceMsg);
  const csc = findCscCompiler();
  if (!csc) throw new Error('未检测到 Windows 内置 .NET 4.x 编译器 (csc.exe)');
  const extraRefFlags = (Array.isArray(extraRefs) ? extraRefs : [])
    .map((r) => String(r || '').trim())
    .filter(Boolean)
    .map((r) => (r.startsWith('/r:') ? r : `/r:${r}`));
  const hash = crypto.createHash('sha256').update(fs.readFileSync(csSourcePath)).update('\0cp65001');
  if (extraRefFlags.length) hash.update('\0refs\0' + extraRefFlags.join('\0'));
  const wantHash = hash.digest('hex');
  if (!force && fs.existsSync(agentExePath)) {
    try {
      if (fs.readFileSync(agentHashPath, 'utf8').trim() === wantHash) {
        onCompiled?.({ cached: true });
        return agentExePath;
      }
    } catch { /* recompile */ }
  }
  onCompiling?.();
  fs.mkdirSync(dataDir, { recursive: true });
  const tmpOut = `${agentExePath}.${process.pid}.tmp.exe`;
  const args = [
    '/nologo',
    '/codepage:65001',
    `/target:${target}`,
    '/optimize+',
    `/out:${tmpOut}`,
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    ...extraRefFlags,
    csSourcePath,
  ];
  return new Promise((resolve, reject) => {
    execFile(csc, args, { windowsHide: true, timeout: 30000, maxBuffer: 2 * 1024 * 1024 }, async (err, stdout, stderr) => {
      if (err) {
        try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch { /* ignore */ }
        const detail = String(stdout || stderr || err.message || '编译失败').trim().slice(0, 400);
        const msg = `${compileErrorPrefix}：${detail}`;
        onError?.(msg);
        reject(new Error(msg));
        return;
      }
      try {
        if (typeof beforeReplaceExe === 'function') await beforeReplaceExe();
        try { if (fs.existsSync(agentExePath)) fs.unlinkSync(agentExePath); } catch { /* ignore */ }
        fs.renameSync(tmpOut, agentExePath);
        fs.writeFileSync(agentHashPath, wantHash, 'utf8');
        onCompiled?.({ cached: false });
        resolve(agentExePath);
      } catch (moveErr) {
        try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch { /* ignore */ }
        const msg = `${writeErrorPrefix}：${moveErr.message}`;
        onError?.(msg);
        reject(new Error(msg));
      }
    });
  });
}

/** 查找 macOS 系统 Swift 编译器路径（Xcode Command Line Tools / Xcode）。 */
export function findSwiftCompiler() {
  if (process.platform !== 'darwin') return '';
  const candidates = [
    '/usr/bin/swiftc',
    '/Library/Developer/CommandLineTools/usr/bin/swiftc',
    '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc',
  ];
  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp)) return fp;
    } catch { /* ignore */ }
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const fp = path.join(dir, 'swiftc');
    try {
      if (fs.existsSync(fp)) return fp;
    } catch { /* ignore */ }
  }
  return '';
}

/**
 * 按源码 SHA256 增量编译 macOS 原生 Swift 辅助进程（桌面截屏助手 / Apple Vision 离线 OCR 共用）。
 */
export async function compileSwiftAgentBinary({
  swiftSourcePath,
  agentExePath,
  agentHashPath,
  dataDir,
  frameworks = [],
  platformErrorMsg = 'macOS 原生引擎仅支持 macOS',
  missingSourceMsg = '缺少 Swift 原生引擎源码',
  compileErrorPrefix = 'macOS 引擎编译失败',
  writeErrorPrefix = '写入引擎文件失败',
  force = false,
  onCompiling = null,
  beforeReplaceExe = null,
  onCompiled = null,
  onError = null,
}) {
  if (process.platform !== 'darwin') throw new Error(platformErrorMsg);
  if (!fs.existsSync(swiftSourcePath)) throw new Error(missingSourceMsg);
  const swiftc = findSwiftCompiler();
  if (!swiftc) throw new Error('未检测到 macOS Swift 编译器 (swiftc)，请先在终端运行 xcode-select --install');
  const fwList = (Array.isArray(frameworks) ? frameworks : [])
    .map((f) => String(f || '').trim())
    .filter(Boolean);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(swiftSourcePath)).update('\0swift5');
  if (fwList.length) hash.update('\0fw\0' + fwList.join('\0'));
  const wantHash = hash.digest('hex');
  if (!force && fs.existsSync(agentExePath)) {
    try {
      if (fs.readFileSync(agentHashPath, 'utf8').trim() === wantHash) {
        onCompiled?.({ cached: true });
        return agentExePath;
      }
    } catch { /* recompile */ }
  }
  onCompiling?.();
  fs.mkdirSync(dataDir, { recursive: true });
  const tmpOut = `${agentExePath}.${process.pid}.tmp`;
  const args = ['-O', '-swift-version', '5', swiftSourcePath, '-o', tmpOut];
  for (const fw of fwList) args.push('-framework', fw);
  return new Promise((resolve, reject) => {
    execFile(swiftc, args, { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }, async (err, stdout, stderr) => {
      if (err) {
        try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch { /* ignore */ }
        const detail = String(stderr || stdout || err.message || '编译失败').trim().slice(0, 400);
        const msg = `${compileErrorPrefix}：${detail}`;
        onError?.(msg);
        reject(new Error(msg));
        return;
      }
      try {
        if (typeof beforeReplaceExe === 'function') await beforeReplaceExe();
        try { fs.chmodSync(tmpOut, 0o755); } catch { /* ignore */ }
        try { if (fs.existsSync(agentExePath)) fs.unlinkSync(agentExePath); } catch { /* ignore */ }
        fs.renameSync(tmpOut, agentExePath);
        fs.writeFileSync(agentHashPath, wantHash, 'utf8');
        onCompiled?.({ cached: false });
        resolve(agentExePath);
      } catch (moveErr) {
        try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch { /* ignore */ }
        const msg = `${writeErrorPrefix}：${moveErr.message}`;
        onError?.(msg);
        reject(new Error(msg));
      }
    });
  });
}

/** 运行原生辅助进程 `--self-test` 并解析 JSON 结果。 */
export function runCsharpAgentSelfTest(exePath, parseErrorPrefix = '自检返回格式异常') {
  return new Promise((resolve, reject) => {
    execFile(exePath, ['--self-test'], { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(String(stderr || stdout || err.message || 'self-test failed').trim()));
        return;
      }
      try {
        resolve(JSON.parse(String(stdout || '').trim()));
      } catch (parseErr) {
        reject(new Error(`${parseErrorPrefix}：${parseErr.message}`));
      }
    });
  });
}
export const runNativeAgentSelfTest = runCsharpAgentSelfTest;

/** 跨平台判断路径是否属于另一类操作系统（如在 Windows 下识别 POSIX 绝对路径）。 */
export function isForeignAbsolutePath(s) {
  if (process.platform === 'win32') return s.startsWith('/') && !s.startsWith('//');
  return /^[A-Za-z]:[\\/]/.test(s);
}

/** 兼容 Windows 与 POSIX 分隔符提取路径末尾段。 */
export function pathBaseAny(s) {
  const clean = String(s || '').trim().replace(/[\\/]+$/, '');
  if (!clean) return '';
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : clean;
}

/** 轻量变更订阅器：多个后台存储服务共用同一套监听/通知骨架。 */
export function createChangeNotifier(defaultReason = 'update') {
  const listeners = new Set();
  return {
    listeners,
    add(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    notify(reason = defaultReason) {
      for (const fn of [...listeners]) {
        try { fn({ reason }); } catch { /* ignore */ }
      }
    },
  };
}

/** 统一底层 Git 命令执行（默认屏蔽交互提示、隐藏子窗口）。 */
export function execGitRaw(cwd, args, {
  timeout = 20000,
  maxBuffer = 8 * 1024 * 1024,
  encoding = 'utf8',
  env = null,
  quotePath = false,
} = {}) {
  const finalArgs = quotePath ? args : ['-c', 'core.quotepath=false', ...args];
  return new Promise((resolve) => {
    execFile('git', finalArgs, {
      cwd,
      timeout,
      maxBuffer,
      encoding,
      windowsHide: true,
      env: env || { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout, stderr) => {
      resolve({ err, stdout, stderr });
    });
  });
}

/** 将 Excel 列字母（如 A、Z、AA）转换为 1-based（默认）或 0-based 索引。 */
export function colLettersToIndex(letters, { zeroBased = false } = {}) {
  let idx = 0;
  for (const ch of String(letters || '').toUpperCase()) {
    if (ch < 'A' || ch > 'Z') continue;
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return zeroBased ? Math.max(0, idx - 1) : Math.max(1, idx);
}

export function resolveSpawnCommand(cmd, args = [], { matchBareTools = false } = {}) {
  const list = Array.isArray(args) ? args.map((a) => String(a ?? '')) : [];
  if (process.platform !== 'win32') return { command: cmd, args: list, windowsVerbatimArguments: false };
  const needsCmd = /\.(cmd|bat)$/i.test(cmd) || (matchBareTools && /^(?:npx|npm|pnpm|uvx|yarn)$/i.test(cmd));
  if (!needsCmd) return { command: cmd, args: list, windowsVerbatimArguments: false };
  // 关键：不要在外层再套一层双引号（cmd /s /c ""npx" ..." 会让批处理 %~dp0 错位到工作目录，
  // 进而去 <cwd>/node_modules/npm 找不存在的 npm-prefix.js 与 npx-cli.js 导致退出码 1）。
  // 统一用 `call "<完整 .cmd 路径>" ...` 作为 /c 后的命令行。
  const resolved = resolveWindowsScriptPath(cmd);
  const cmdPart = /[\\/]/.test(resolved) || /[\s"%!]/.test(resolved) ? escapeCmdArg(resolved) : resolved;
  const cmdLine = ['call', cmdPart, ...list.map(escapeCmdArg)].join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', cmdLine],
    windowsVerbatimArguments: true,
  };
}

const SESSION_TITLE_SYS_SUFFIX_RE = /(?:<system-reminder>|\[(?:模块索引同步|交互式提问卡片|进度汇报与收尾汇总|默认子代理路由|可用已启用技能|项目工程规范|收尾表达规范兜底|定时汇报提醒|系统提示[：:])[^\]]*\]?)[\s\S]*$/i;
const SESSION_TITLE_SYS_LEAD_RE = /^\[(?:本轮|早期|已回退|跨模型|系统|历史|回放|收尾表达规范|定时汇报提醒)/;

/** 清洗自动会话标题：剥离网关注入的系统后缀（如 [模块索引同步] 等），避免短指令把系统提示漏进标题。 */
export function sanitizeSessionTitle(raw, maxLen = 28) {
  let s = String(raw || '').trim();
  if (!s) return '';
  const curIdx = s.lastIndexOf('[当前用户输入]');
  if (curIdx >= 0) s = s.slice(curIdx + '[当前用户输入]'.length).trim();
  s = s.replace(SESSION_TITLE_SYS_SUFFIX_RE, '').replace(/\s+/g, ' ').trim();
  if (!s || SESSION_TITLE_SYS_LEAD_RE.test(s)) return '';
  return maxLen > 0 ? s.slice(0, maxLen).trim() : s;
}
