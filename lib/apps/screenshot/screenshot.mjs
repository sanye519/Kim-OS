/**
 * 桌面截屏助手服务（Screenshot Assistant）。
 * - Windows：依托内置 .NET 4.x csc.exe 按需将 tools/screenshot-agent.cs / screenshot-ocr.cs 编译为轻量原生引擎；
 * - macOS：依托系统 swiftc 按需将 tools/screenshot-agent.swift / screenshot-ocr.swift 编译为 AppKit + Apple Vision 原生引擎；
 * 支持全局快捷键（默认 Alt+A / Option+A）框选截屏、基础标注、马赛克、下载保存、离线 OCR 与一键存入收藏夹。
 */

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileCsharpAgentBinary,
  compileSwiftAgentBinary,
  findCscCompiler,
  findSwiftCompiler,
  runCsharpAgentSelfTest,
} from '../../util.mjs';

const VALID_CAPTURE_ID_RE = /^cap_[a-z0-9]{6,24}$/i;
const MAX_PENDING_CAPTURES = 10;
const CAPTURE_TTL_MS = 30 * 60 * 1000;
const OCR_TIMEOUT_MS = 20000;

export function findScreenshotUiAutomationRefs() {
  const csc = findCscCompiler();
  if (!csc) return [];
  const wpfDir = path.join(path.dirname(csc), 'WPF');
  return ['UIAutomationClient.dll', 'UIAutomationTypes.dll', 'WindowsBase.dll']
    .map((name) => path.join(wpfDir, name))
    .filter((p) => fs.existsSync(p));
}

const BUILTIN_OCR_WINMDS = [
  'Windows.Foundation.winmd',
  'Windows.Globalization.winmd',
  'Windows.Graphics.winmd',
  'Windows.Media.winmd',
  'Windows.Storage.winmd',
];

export function findScreenshotOcrExtraRefs({
  windir = process.env.WINDIR || 'C:\\Windows',
  pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
  cscPath = findCscCompiler(),
  existsSync = fs.existsSync,
  readdirSync = fs.readdirSync,
} = {}) {
  const winPath = path.win32;
  // 优先使用每台纯净 Windows 10/11 系统自带的 .NET 4.x + System32\WinMetadata，彻底摆脱 Visual Studio / Windows SDK 依赖
  const netDir = cscPath ? winPath.dirname(cscPath) : winPath.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const builtinRuntime = winPath.join(netDir, 'System.Runtime.dll');
  const builtinWinrt = winPath.join(netDir, 'System.Runtime.WindowsRuntime.dll');
  const winMetaDir = winPath.join(windir, 'System32', 'WinMetadata');
  const builtinWinmds = BUILTIN_OCR_WINMDS.map((name) => winPath.join(winMetaDir, name));
  if (existsSync(builtinRuntime) && existsSync(builtinWinrt) && builtinWinmds.every((p) => existsSync(p))) {
    return [builtinRuntime, builtinWinrt, ...builtinWinmds];
  }

  // 回退：老旧环境如装有 Windows SDK UnionMetadata 与 .NET Reference Assemblies 时继续兼容
  const facadeVersions = ['v4.8', 'v4.7.2', 'v4.6.2', 'v4.5.2', 'v4.5'];
  let sysRuntime = '';
  for (const v of facadeVersions) {
    const p = winPath.join(pf86, 'Reference Assemblies', 'Microsoft', 'Framework', '.NETFramework', v, 'Facades', 'System.Runtime.dll');
    if (existsSync(p)) { sysRuntime = p; break; }
  }
  const sdkRoot = winPath.join(pf86, 'Windows Kits', '10', 'UnionMetadata');
  const winmdCandidates = [];
  try {
    for (const entry of readdirSync(sdkRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d+\.\d+\.\d+\.\d+$/.test(entry.name)) continue;
      const p = winPath.join(sdkRoot, entry.name, 'Windows.winmd');
      if (existsSync(p)) winmdCandidates.push({ key: entry.name.split('.').map(Number), p });
    }
    winmdCandidates.sort((a, b) => {
      for (let i = 0; i < 4; i += 1) {
        if (a.key[i] !== b.key[i]) return b.key[i] - a.key[i];
      }
      return 0;
    });
  } catch { /* ignore */ }
  const facadeWinmd = winPath.join(sdkRoot, 'Facade', 'Windows.WinMD');
  const winmdPath = winmdCandidates[0]?.p || (existsSync(facadeWinmd) ? facadeWinmd : '');
  if (sysRuntime && winmdPath) {
    return [sysRuntime, winmdPath];
  }

  throw new Error('未找到 Windows 系统内置 WinRT 元数据（System32\\WinMetadata）或 Windows SDK，无法编译 OCR 组件');
}

export function cleanWindowsOcrText(raw) {
  const str = String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!str.trim()) return '';
  // Windows WinRT 中文 OCR 会在相邻汉字和中文标点之间插入多余空格，逐行清理并保留英文词间空格
  return str
    .split('\n')
    .map((line) => line
      .replace(/([\u3400-\u9fff\u3000-\u303f\uff00-\uffef])[ \t]+(?=[\u3400-\u9fff\u3000-\u303f\uff00-\uffef])/g, '$1')
      .replace(/([\u3400-\u9fff])[ \t]+([，。！？；：、）】》」』])/g, '$1$2')
      .replace(/([（【《「『])[ \t]+([\u3400-\u9fff])/g, '$1$2')
      .trim())
    .filter(Boolean)
    .join('\n');
}

export function reflowOcrTextForTranslation(raw) {
  const lines = String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').map((l) => l.trim());
  if (lines.length <= 1) return lines.join('').trim();
  const out = [];
  const SENTENCE_END_RE = /[。！？.!?;；:：…）」』】\]>]$|^\s*$/;
  const LIST_OR_HEADING_RE = /^(?:[-*•·▪▸►]|\d+[.)、]|[A-Za-z][.)]|#{1,6}\s|【|\[)/;
  const visualLen = (s) => {
    let n = 0;
    for (const ch of s) n += /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 2 : 1;
    return n;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const cur = lines[i];
    if (!cur) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      continue;
    }
    if (!out.length || out[out.length - 1] === '') {
      out.push(cur);
      continue;
    }
    const prev = out[out.length - 1];
    // 极短按钮/标签（双行视觉宽度均 < 12）、列表项或已完整收尾的句子保持换行，仅合并明显的视觉折行碎句
    const shouldBreak = SENTENCE_END_RE.test(prev)
      || LIST_OR_HEADING_RE.test(cur)
      || (visualLen(prev) < 12 && visualLen(cur) < 12);
    if (shouldBreak) {
      out.push(cur);
    } else {
      const endsCjk = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]$/.test(prev);
      const startsCjk = /^[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/.test(cur);
      out[out.length - 1] = (endsCjk && startsCjk) ? `${prev}${cur}` : `${prev} ${cur}`;
    }
  }
  return out.join('\n').trim();
}

export function detectScreenshotTranslateTarget(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u3400-\u9fff]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  if (cjk >= 2 && cjk >= latin * 0.4) return 'en';
  return 'zh-CN';
}

export function runWindowsOcrFile(filePath, { timeoutMs = OCR_TIMEOUT_MS, exePath = '', preferLang = 'auto' } = {}) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
      resolve({ ok: false, text: '', error: '系统内置 OCR 仅支持 Windows 与 macOS' });
      return;
    }
    const cleanPath = String(filePath || '').trim();
    if (!cleanPath || !fs.existsSync(cleanPath)) {
      resolve({ ok: false, text: '', error: '待识别截图文件不存在' });
      return;
    }
    if (!exePath || !fs.existsSync(exePath)) {
      resolve({ ok: false, text: '', error: 'OCR 识别组件尚未就绪' });
      return;
    }
    execFile(
      exePath,
      [path.resolve(cleanPath), String(preferLang || 'auto')],
      { windowsHide: true, timeout: Math.max(3000, Number(timeoutMs) || OCR_TIMEOUT_MS), maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || '').trim() || (err.killed ? '文字识别超时，请重试' : (err.message || '文字识别失败'));
          resolve({ ok: false, text: '', error: `文字识别失败：${msg.slice(0, 200)}` });
          return;
        }
        resolve({ ok: true, text: cleanWindowsOcrText(stdout), error: '' });
      },
    );
  });
}

export function normalizeScreenshotHotkey(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Alt+A';
  const parts = s.split('+').map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return 'Alt+A';
  const mods = [];
  let key = '';
  for (const part of parts) {
    const low = part.toLowerCase();
    if (low === 'alt') { if (!mods.includes('Alt')) mods.push('Alt'); }
    else if (low === 'ctrl' || low === 'control') { if (!mods.includes('Ctrl')) mods.push('Ctrl'); }
    else if (low === 'shift') { if (!mods.includes('Shift')) mods.push('Shift'); }
    else if (low === 'win' || low === 'meta') { if (!mods.includes('Win')) mods.push('Win'); }
    else if (!key) {
      const up = part.toUpperCase();
      if (/^[A-Z0-9]$/.test(up) || /^F([1-9]|1[0-2])$/.test(up)) key = up;
      else if (up === 'PRINTSCREEN' || up === 'PRTSC') key = 'PrintScreen';
    }
  }
  if (!key) return 'Alt+A';
  const isFnOrPrt = /^F([1-9]|1[0-2])$/.test(key) || key === 'PrintScreen';
  if (!mods.length && !isFnOrPrt) return 'Alt+A';
  return mods.length ? `${mods.join('+')}+${key}` : key;
}

export function normalizeScreenshotConfig(raw, existing = null) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const prev = (existing && typeof existing === 'object' && !Array.isArray(existing)) ? existing : {};
  return {
    enabled: Boolean(src.enabled !== undefined ? src.enabled : prev.enabled),
    hotkey: normalizeScreenshotHotkey(src.hotkey !== undefined ? src.hotkey : (prev.hotkey || 'Alt+A')),
    promptCollectOnCopy: true,
    copyToClipboardOnCollect: true,
  };
}

export function createScreenshotService({
  ROOT_DIR,
  DATA_DIR,
  settings,
  saveSettings,
  getIdeasService = () => null,
  getTranslateService = () => null,
  getUiTheme = () => 'light',
  broadcastEvent = () => {},
  log = () => {},
} = {}) {
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const csSourcePath = path.join(ROOT_DIR, 'tools', 'screenshot-agent.cs');
  const swiftSourcePath = path.join(ROOT_DIR, 'tools', 'screenshot-agent.swift');
  const agentExePath = path.join(DATA_DIR, isWin ? 'screenshot-agent.exe' : 'screenshot-agent');
  const agentHashPath = path.join(DATA_DIR, 'screenshot-agent.sha256');
  const ocrCsSourcePath = path.join(ROOT_DIR, 'tools', 'screenshot-ocr.cs');
  const ocrSwiftSourcePath = path.join(ROOT_DIR, 'tools', 'screenshot-ocr.swift');
  const ocrExePath = path.join(DATA_DIR, isWin ? 'screenshot-ocr.exe' : 'screenshot-ocr');
  const ocrHashPath = path.join(DATA_DIR, 'screenshot-ocr.sha256');
  const inboxDir = path.join(DATA_DIR, 'screenshot-inbox');

  settings.screenshot = normalizeScreenshotConfig(settings.screenshot, null);

  let child = null;
  let childReady = false;
  let lastPushedTheme = '';
  let stdoutBuf = '';
  let compilingPromise = null;
  let ocrCompilingPromise = null;
  let ocrDaemon = null;
  let ocrDaemonReady = false;
  let ocrDaemonStarting = null;
  let ocrDaemonBuf = '';
  let ocrPrewarmTimer = null;
  const ocrPendingReqs = new Map();
  let stopping = false;
  let restartTimer = null;
  let crashCount = 0;

  const pendingCaptures = new Map(); // captureId -> { id, filePath, width, height, note, copied, createdAt }

  const runtime = {
    state: 'stopped', // 'stopped' | 'compiling' | 'starting' | 'running' | 'error'
    pid: 0,
    hotkeyRegistered: false,
    hotkeyConflict: false,
    activeHotkey: '',
    lastError: '',
    lastCaptureAt: 0,
    binarySizeBytes: 0,
  };

  function getConfig() {
    settings.screenshot = normalizeScreenshotConfig(settings.screenshot, settings.screenshot);
    return settings.screenshot;
  }

  function refreshBinaryMeta() {
    try {
      runtime.binarySizeBytes = fs.existsSync(agentExePath) ? fs.statSync(agentExePath).size : 0;
    } catch {
      runtime.binarySizeBytes = 0;
    }
  }
  refreshBinaryMeta();

  function removeFileSafe(absPath) {
    if (!absPath) return;
    try { if (fs.existsSync(absPath)) fs.unlinkSync(absPath); } catch { /* ignore */ }
  }

  function prunePendingCaptures() {
    const now = Date.now();
    for (const [id, rec] of [...pendingCaptures.entries()]) {
      if ((now - rec.createdAt) > CAPTURE_TTL_MS || !fs.existsSync(rec.filePath)) {
        pendingCaptures.delete(id);
        removeFileSafe(rec.filePath);
      }
    }
    while (pendingCaptures.size > MAX_PENDING_CAPTURES) {
      const oldestKey = pendingCaptures.keys().next().value;
      const oldest = pendingCaptures.get(oldestKey);
      pendingCaptures.delete(oldestKey);
      removeFileSafe(oldest?.filePath);
    }
  }

  function registerPendingCapture({ filePath, width = 0, height = 0, note = '', copied = false }) {
    prunePendingCaptures();
    const id = `cap_${crypto.randomBytes(6).toString('hex')}`;
    const rec = {
      id,
      filePath,
      width: Number(width || 0),
      height: Number(height || 0),
      note: String(note || ''),
      copied: Boolean(copied),
      createdAt: Date.now(),
    };
    pendingCaptures.set(id, rec);
    return rec;
  }

  function getCaptureFile(captureId) {
    const clean = String(captureId || '').trim();
    if (!VALID_CAPTURE_ID_RE.test(clean)) return null;
    prunePendingCaptures();
    const rec = pendingCaptures.get(clean);
    if (!rec || !fs.existsSync(rec.filePath)) return null;
    return rec;
  }

  function dismissCapture(captureId) {
    const clean = String(captureId || '').trim();
    if (!VALID_CAPTURE_ID_RE.test(clean)) return false;
    const rec = pendingCaptures.get(clean);
    if (!rec) return false;
    pendingCaptures.delete(clean);
    removeFileSafe(rec.filePath);
    return true;
  }

  function collectCaptureToIdeas(captureId, { note = '', cwd = '', workspaceName = '' } = {}) {
    const rec = getCaptureFile(captureId);
    if (!rec) return { ok: false, error: '该截图已过期或不存在' };
    const ideasSvc = getIdeasService?.();
    if (!ideasSvc?.createIdea) return { ok: false, error: '收藏夹服务未启用' };
    const b64 = fs.readFileSync(rec.filePath).toString('base64');
    const finalNote = String(note !== undefined ? note : rec.note || '').trim();
    const created = ideasSvc.createIdea({
      note: finalNote,
      images: [{ name: `screenshot-${rec.id}.png`, mimeType: 'image/png', data: b64 }],
      cwd: cwd || settings?.cwd || '',
      workspaceName,
    });
    if (!created?.ok) return created || { ok: false, error: '存入收藏夹失败' };
    pendingCaptures.delete(rec.id);
    removeFileSafe(rec.filePath);
    broadcastEvent({
      t: 'sync_updated',
      localMutated: true,
      ideasMutated: true,
      tokensMutated: false,
      ts: Date.now(),
    });
    return { ok: true, item: created.item };
  }

  async function ensureAgentBinary({ force = false } = {}) {
    if (!compilingPromise) {
      if (isMac) {
        compilingPromise = compileSwiftAgentBinary({
          swiftSourcePath,
          agentExePath,
          agentHashPath,
          dataDir: DATA_DIR,
          frameworks: ['Cocoa', 'Carbon', 'CoreGraphics', 'ImageIO'],
          platformErrorMsg: '桌面截屏原生引擎仅支持 Windows 与 macOS',
          missingSourceMsg: '缺少 macOS 截屏引擎源码 tools/screenshot-agent.swift',
          compileErrorPrefix: 'macOS 截屏引擎编译失败',
          writeErrorPrefix: '写入截屏引擎失败',
          force,
          onCompiling: () => { runtime.state = 'compiling'; runtime.lastError = ''; },
          beforeReplaceExe: async () => { if (child) await stopAgentAndWait(); },
          onCompiled: ({ cached }) => {
            refreshBinaryMeta();
            if (!cached) log(`[screenshot] compiled macOS native agent (${runtime.binarySizeBytes} bytes)`);
          },
          onError: (msg) => { runtime.state = 'error'; runtime.lastError = msg; },
        }).finally(() => { compilingPromise = null; });
      } else {
        compilingPromise = compileCsharpAgentBinary({
          csSourcePath,
          agentExePath,
          agentHashPath,
          dataDir: DATA_DIR,
          target: 'winexe',
          extraRefs: findScreenshotUiAutomationRefs(),
          platformErrorMsg: '桌面截屏原生引擎仅支持 Windows 与 macOS',
          missingSourceMsg: '缺少截屏引擎源码 tools/screenshot-agent.cs',
          compileErrorPrefix: '截屏引擎编译失败',
          writeErrorPrefix: '写入截屏引擎失败',
          force,
          onCompiling: () => { runtime.state = 'compiling'; runtime.lastError = ''; },
          beforeReplaceExe: async () => { if (child) await stopAgentAndWait(); },
          onCompiled: ({ cached }) => {
            refreshBinaryMeta();
            if (!cached) log(`[screenshot] compiled native agent (${runtime.binarySizeBytes} bytes)`);
          },
          onError: (msg) => { runtime.state = 'error'; runtime.lastError = msg; },
        }).finally(() => { compilingPromise = null; });
      }
    }
    return compilingPromise;
  }

  async function runSelfTest() {
    const exe = await ensureAgentBinary();
    return runCsharpAgentSelfTest(exe, '截屏引擎自检返回异常');
  }

  function failAllPendingOcrReqs(errMsg) {
    for (const [id, entry] of ocrPendingReqs.entries()) {
      clearTimeout(entry.timer);
      ocrPendingReqs.delete(id);
      entry.resolve({ ok: false, text: '', error: errMsg });
    }
  }

  function stopOcrDaemonAndWait() {
    if (ocrPrewarmTimer) { clearTimeout(ocrPrewarmTimer); ocrPrewarmTimer = null; }
    const proc = ocrDaemon;
    ocrDaemon = null;
    ocrDaemonReady = false;
    ocrDaemonBuf = '';
    failAllPendingOcrReqs('OCR 常驻进程已重启');
    if (!proc) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      proc.once('exit', finish);
      try { proc.stdin?.write('{"type":"shutdown"}\n', 'utf8'); } catch { /* ignore */ }
      setTimeout(() => {
        try { proc.kill(); } catch { /* ignore */ }
        finish();
      }, 600);
    });
  }

  async function ensureOcrBinary({ force = false } = {}) {
    if (!ocrCompilingPromise) {
      if (isMac) {
        ocrCompilingPromise = compileSwiftAgentBinary({
          swiftSourcePath: ocrSwiftSourcePath,
          agentExePath: ocrExePath,
          agentHashPath: ocrHashPath,
          dataDir: DATA_DIR,
          frameworks: ['Foundation', 'Vision', 'ImageIO', 'CoreGraphics'],
          platformErrorMsg: '桌面截屏 OCR 仅支持 Windows 与 macOS',
          missingSourceMsg: '缺少 macOS OCR 源码 tools/screenshot-ocr.swift',
          compileErrorPrefix: 'macOS OCR 引擎编译失败',
          writeErrorPrefix: '写入 OCR 引擎失败',
          force,
          beforeReplaceExe: async () => { if (ocrDaemon) await stopOcrDaemonAndWait(); },
        }).finally(() => { ocrCompilingPromise = null; });
      } else {
        ocrCompilingPromise = compileCsharpAgentBinary({
          csSourcePath: ocrCsSourcePath,
          agentExePath: ocrExePath,
          agentHashPath: ocrHashPath,
          dataDir: DATA_DIR,
          target: 'exe',
          extraRefs: findScreenshotOcrExtraRefs(),
          platformErrorMsg: '桌面截屏 OCR 仅支持 Windows 与 macOS',
          missingSourceMsg: '缺少 OCR 源码 tools/screenshot-ocr.cs',
          compileErrorPrefix: 'OCR 引擎编译失败',
          writeErrorPrefix: '写入 OCR 引擎失败',
          force,
          beforeReplaceExe: async () => { if (ocrDaemon) await stopOcrDaemonAndWait(); },
        }).finally(() => { ocrCompilingPromise = null; });
      }
    }
    return ocrCompilingPromise;
  }

  async function ensureOcrDaemon() {
    if ((!isWin && !isMac) || stopping) return false;
    if (ocrDaemon && ocrDaemonReady && !ocrDaemon.killed && ocrDaemon.exitCode === null) return true;
    if (ocrDaemonStarting) return ocrDaemonStarting;
    ocrDaemonStarting = (async () => {
      const exe = await ensureOcrBinary();
      if (stopping) return false;
      return new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => { if (!settled) { settled = true; resolve(ok); } };
        const proc = spawn(exe, ['--daemon'], {
          cwd: DATA_DIR,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        proc.unref?.();
        proc.stdin?.unref?.();
        proc.stdout?.unref?.();
        proc.stderr?.unref?.();
        ocrDaemon = proc;
        ocrDaemonReady = false;
        ocrDaemonBuf = '';
        const readyTimer = setTimeout(() => finish(false), 6000);

        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (chunk) => {
          ocrDaemonBuf += chunk;
          let idx = ocrDaemonBuf.indexOf('\n');
          while (idx !== -1) {
            const line = ocrDaemonBuf.slice(0, idx).trim();
            ocrDaemonBuf = ocrDaemonBuf.slice(idx + 1);
            if (line) {
              try {
                const msg = JSON.parse(line);
                if (msg.type === 'ready') {
                  ocrDaemonReady = true;
                  clearTimeout(readyTimer);
                  finish(true);
                } else if (msg.reqId && ocrPendingReqs.has(msg.reqId)) {
                  const entry = ocrPendingReqs.get(msg.reqId);
                  ocrPendingReqs.delete(msg.reqId);
                  clearTimeout(entry.timer);
                  entry.resolve(msg.ok
                    ? { ok: true, text: cleanWindowsOcrText(msg.text || ''), error: '' }
                    : { ok: false, text: '', error: `文字识别失败：${String(msg.error || '识别异常').slice(0, 200)}` });
                }
              } catch { /* ignore */ }
            }
            idx = ocrDaemonBuf.indexOf('\n');
          }
        });
        proc.on('exit', () => {
          clearTimeout(readyTimer);
          if (ocrDaemon === proc) {
            ocrDaemon = null;
            ocrDaemonReady = false;
          }
          failAllPendingOcrReqs('OCR 常驻进程意外退出');
          finish(false);
        });
        proc.on('error', () => {
          clearTimeout(readyTimer);
          finish(false);
        });
      });
    })().finally(() => { ocrDaemonStarting = null; });
    return ocrDaemonStarting;
  }

  async function runFastOcrFile(filePath, { preferLang = 'auto', timeoutMs = OCR_TIMEOUT_MS } = {}) {
    const cleanPath = String(filePath || '').trim();
    if (!cleanPath || !fs.existsSync(cleanPath)) {
      return { ok: false, text: '', error: '待识别截图文件不存在' };
    }
    const daemonOk = await ensureOcrDaemon().catch(() => false);
    if (daemonOk && ocrDaemon && ocrDaemonReady && ocrDaemon.stdin && !ocrDaemon.stdin.destroyed) {
      const reqId = `docr_${crypto.randomBytes(6).toString('hex')}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          ocrPendingReqs.delete(reqId);
          resolve({ ok: false, text: '', error: '文字识别超时，请重试' });
        }, Math.max(3000, Number(timeoutMs) || OCR_TIMEOUT_MS));
        ocrPendingReqs.set(reqId, { resolve, timer });
        try {
          ocrDaemon.stdin.write(JSON.stringify({ reqId, file: path.resolve(cleanPath), lang: String(preferLang || 'auto') }) + '\n', 'utf8');
        } catch {
          clearTimeout(timer);
          ocrPendingReqs.delete(reqId);
          resolve(runWindowsOcrFile(cleanPath, { exePath: ocrExePath, preferLang, timeoutMs }));
        }
      });
    }
    await ensureOcrBinary();
    return runWindowsOcrFile(cleanPath, { exePath: ocrExePath, preferLang, timeoutMs });
  }

  function sendCommand(obj) {
    if (!child || !child.stdin || child.stdin.destroyed) return false;
    try {
      child.stdin.write(JSON.stringify(obj) + '\n', 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  function resolveUiTheme() {
    try {
      return String(getUiTheme?.() || '').trim().toLowerCase() === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  }

  function pushConfigToAgent() {
    const cfg = getConfig();
    const theme = resolveUiTheme();
    fs.mkdirSync(inboxDir, { recursive: true });
    const ok = sendCommand({
      type: 'config',
      hotkey: cfg.hotkey,
      inboxDir,
      copyToClipboardOnCollect: cfg.copyToClipboardOnCollect,
      theme,
    });
    if (ok) lastPushedTheme = theme;
    return ok;
  }

  function syncTheme(explicitTheme = '') {
    const next = explicitTheme
      ? (String(explicitTheme).trim().toLowerCase() === 'dark' ? 'dark' : 'light')
      : resolveUiTheme();
    if (!child || !childReady || next === lastPushedTheme) return false;
    const ok = sendCommand({ type: 'theme', theme: next });
    if (ok) lastPushedTheme = next;
    return ok;
  }

  function handleCapturedFromAgent(msg) {
    const action = String(msg.action || 'copy');
    const width = Number(msg.width || 0);
    const height = Number(msg.height || 0);
    const note = String(msg.note || '');
    const copied = Boolean(msg.copied);
    runtime.lastCaptureAt = Date.now();

    if (action === 'save') {
      const savedPath = String(msg.savedPath || msg.file || '').trim();
      broadcastEvent({
        t: 'screenshot_captured',
        action: 'saved_file',
        savedPath,
        fileName: savedPath ? path.basename(savedPath) : '',
        width,
        height,
        copied,
        ts: Date.now(),
      });
      return;
    }

    const rawFile = String(msg.file || '').trim();
    if (!rawFile || !fs.existsSync(rawFile)) return;
    const resolved = path.resolve(rawFile);
    const resolvedInbox = path.resolve(inboxDir);
    if (!resolved.startsWith(resolvedInbox + path.sep)) return;

    const cfg = getConfig();

    if (action === 'collect') {
      const ideasSvc = getIdeasService?.();
      if (ideasSvc?.createIdea) {
        try {
          const b64 = fs.readFileSync(resolved).toString('base64');
          const res = ideasSvc.createIdea({
            note: note.trim(),
            images: [{ name: path.basename(resolved), mimeType: 'image/png', data: b64 }],
            cwd: settings?.cwd || '',
          });
          if (res?.ok) {
            removeFileSafe(resolved);
            broadcastEvent({
              t: 'screenshot_captured',
              action: 'saved',
              ideaId: res.item?.id || '',
              note: note.trim(),
              width,
              height,
              copied,
              ts: Date.now(),
            });
            broadcastEvent({
              t: 'sync_updated',
              localMutated: true,
              ideasMutated: true,
              tokensMutated: false,
              ts: Date.now(),
            });
            return;
          }
        } catch (e) {
          log('[screenshot:collect-err]', e?.message || e);
        }
      }
      // 收藏服务未就绪时转入网页弹窗处理
    }

    if (action === 'open_web') {
      const rec = registerPendingCapture({ filePath: resolved, width, height, note, copied });
      broadcastEvent({
        t: 'screenshot_captured',
        action: 'open_web',
        captureId: rec.id,
        url: `/api/screenshot/capture/${rec.id}`,
        width,
        height,
        note,
        copied,
        ts: Date.now(),
      });
      return;
    }

    if (action === 'copy') {
      if (cfg.promptCollectOnCopy) {
        const rec = registerPendingCapture({ filePath: resolved, width, height, note: '', copied });
        broadcastEvent({
          t: 'screenshot_captured',
          action: 'prompt',
          captureId: rec.id,
          url: `/api/screenshot/capture/${rec.id}`,
          width,
          height,
          copied,
          ts: Date.now(),
        });
      } else {
        removeFileSafe(resolved);
      }
    }
  }

  async function translateOcrText(text, targetLang = '') {
    const clean = String(text || '').trim();
    if (!clean) return { ok: false, translated: '', targetLang: '', error: '没有可翻译的文字' };
    const to = String(targetLang || '').trim() || detectScreenshotTranslateTarget(clean);
    const trSvc = getTranslateService?.();
    if (!trSvc?.localTranslate) {
      return { ok: false, translated: '', targetLang: to, error: '离线翻译服务未启用，请先在选配中心开启「离线翻译」' };
    }
    try {
      const retryOpts = { ignoreThinkingToggle: true, targetLang: to, priority: 'high', maxBusyRetries: 12, busyRetryDelayMs: 600, timeoutMs: 30000 };
      let res = await trSvc.localTranslate(clean, undefined, retryOpts);
      if (res && typeof res.translated === 'string' && res.translated.trim()) {
        return {
          ok: true,
          translated: res.translated.trim(),
          targetLang: res.targetLang || to,
          engine: res.engine || '',
          error: '',
        };
      }
      // 中译英/其他目标若主引擎持续不可用，且目标是中文（英文原文）时回退 Argos 本地模型
      if (to === 'zh-CN') {
        const argosRes = await trSvc.localTranslate(clean, 'argos', {
          ignoreThinkingToggle: true,
          targetLang: 'zh-CN',
          priority: 'high',
          localOnly: true,
          timeoutMs: 30000,
        });
        if (argosRes && typeof argosRes.translated === 'string' && argosRes.translated.trim()) {
          return {
            ok: true,
            translated: argosRes.translated.trim(),
            targetLang: argosRes.targetLang || 'zh-CN',
            engine: argosRes.engine || 'argos',
            error: '',
          };
        }
      }
      return {
        ok: false,
        translated: '',
        targetLang: to,
        error: trSvc.getUnavailableReason?.(to)
          || '离线翻译暂不可用（请先安装本机混元 MT-7B / Argos 离线模型，或通过 Gitee 同步共用局域网已装模型的主机）',
      };
    } catch (e) {
      log('[screenshot:translate-err]', e?.message || e);
      return { ok: false, translated: '', targetLang: to, error: `翻译失败：${e?.message || e}` };
    }
  }

  async function ocrAndTranslateFile(filePath, { translate = false, targetLang = '', onOcrDone = null } = {}) {
    const ocrRes = await runFastOcrFile(filePath);
    if (!ocrRes.ok) {
      return { ok: false, text: '', translated: '', targetLang: '', error: ocrRes.error || '文字识别失败', translateError: '' };
    }
    const text = ocrRes.text || '';
    const detectedTarget = String(targetLang || '').trim() || detectScreenshotTranslateTarget(text);
    if (!text) {
      return { ok: true, text: '', translated: '', targetLang: '', error: '', translateError: '' };
    }
    if (!translate) {
      return { ok: true, text, translated: '', targetLang: detectedTarget, error: '', translateError: '' };
    }
    if (typeof onOcrDone === 'function') {
      try { onOcrDone({ text, targetLang: detectedTarget }); } catch { /* ignore */ }
    }
    const reflowed = reflowOcrTextForTranslation(text) || text;
    const tr = await translateOcrText(reflowed, targetLang);
    return {
      ok: true,
      text,
      translated: tr.translated || '',
      targetLang: tr.targetLang || detectedTarget,
      engine: tr.engine || '',
      error: '',
      translateError: tr.ok ? '' : (tr.error || '翻译失败'),
    };
  }

  async function ocrCaptureById(captureId, { translate = false, targetLang = '' } = {}) {
    const rec = getCaptureFile(captureId);
    if (!rec) return { ok: false, error: '该截图已过期或不存在' };
    return ocrAndTranslateFile(rec.filePath, { translate, targetLang });
  }

  async function handleOcrRequestFromAgent(msg) {
    const reqId = String(msg.reqId || '').trim();
    if (!reqId) return;
    const rawFile = String(msg.file || '').trim();
    const wantTranslate = msg.translate === true || msg.translate === 'true';
    const targetLang = String(msg.targetLang || '').trim();
    if (!rawFile || !fs.existsSync(rawFile)) {
      sendCommand({ type: 'ocr_result', reqId, ok: false, text: '', translated: '', targetLang: '', error: '临时截图文件不存在', translateError: '' });
      return;
    }
    const resolved = path.resolve(rawFile);
    const resolvedInbox = path.resolve(inboxDir);
    if (!resolved.startsWith(resolvedInbox + path.sep)) {
      sendCommand({ type: 'ocr_result', reqId, ok: false, text: '', translated: '', targetLang: '', error: '非法的截图路径', translateError: '' });
      return;
    }
    try {
      const r = await ocrAndTranslateFile(resolved, {
        translate: wantTranslate,
        targetLang,
        onOcrDone: wantTranslate
          ? ({ text, targetLang: tl }) => {
              sendCommand({ type: 'ocr_partial', reqId, text, targetLang: tl });
            }
          : null,
      });
      sendCommand({
        type: 'ocr_result',
        reqId,
        ok: Boolean(r.ok),
        text: r.text || '',
        translated: r.translated || '',
        targetLang: r.targetLang || '',
        error: r.error || '',
        translateError: r.translateError || '',
      });
    } finally {
      removeFileSafe(resolved);
    }
  }

  async function handleTranslateTextFromAgent(msg) {
    const reqId = String(msg.reqId || '').trim();
    if (!reqId) return;
    const text = String(msg.text || '').trim();
    const targetLang = String(msg.targetLang || '').trim();
    const reflowed = reflowOcrTextForTranslation(text) || text;
    const tr = await translateOcrText(reflowed, targetLang);
    sendCommand({
      type: 'ocr_result',
      reqId,
      ok: true,
      text,
      translated: tr.translated || '',
      targetLang: tr.targetLang || detectScreenshotTranslateTarget(text),
      error: '',
      translateError: tr.ok ? '' : (tr.error || '翻译失败'),
    });
  }

  function handleAgentMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      childReady = true;
      crashCount = 0;
      runtime.state = 'running';
      runtime.pid = Number(msg.pid || child?.pid || 0);
      pushConfigToAgent();
      return;
    }
    if (msg.type === 'hotkeyStatus') {
      runtime.hotkeyRegistered = Boolean(msg.registered);
      runtime.hotkeyConflict = Boolean(msg.conflict);
      runtime.activeHotkey = String(msg.hotkey || getConfig().hotkey);
      runtime.lastError = msg.registered ? '' : String(msg.error || '');
      return;
    }
    if (msg.type === 'captured') {
      handleCapturedFromAgent(msg);
      return;
    }
    if (msg.type === 'ocr_request') {
      void handleOcrRequestFromAgent(msg);
      return;
    }
    if (msg.type === 'translate_text') {
      void handleTranslateTextFromAgent(msg);
      return;
    }
    if (msg.type === 'error') {
      runtime.lastError = String(msg.message || '截屏引擎运行异常');
      log('[screenshot] agent error:', runtime.lastError);
    }
  }

  function clearRestartTimer() {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  }

  async function startAgent() {
    clearRestartTimer();
    const cfg = getConfig();
    if (!cfg.enabled) return getStatus();
    if (child && !child.killed) {
      if (childReady) pushConfigToAgent();
      return getStatus();
    }
    if (!isWin && !isMac) {
      runtime.state = 'error';
      runtime.lastError = '桌面截屏原生引擎仅支持 Windows 与 macOS';
      return getStatus();
    }
    let exe;
    try {
      exe = await ensureAgentBinary();
    } catch (e) {
      runtime.state = 'error';
      runtime.lastError = e?.message || '编译失败';
      return getStatus();
    }
    stopping = false;
    childReady = false;
    lastPushedTheme = '';
    stdoutBuf = '';
    runtime.state = 'starting';
    runtime.lastError = '';
    fs.mkdirSync(inboxDir, { recursive: true });

    const proc = spawn(exe, [], {
      cwd: DATA_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = proc;
    runtime.pid = proc.pid || 0;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx = stdoutBuf.indexOf('\n');
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line) {
          try { handleAgentMessage(JSON.parse(line)); } catch { /* ignore */ }
        }
        idx = stdoutBuf.indexOf('\n');
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => {
      const t = String(d || '').trim();
      if (t) log('[screenshot:stderr]', t.slice(0, 300));
    });
    proc.on('exit', (code) => {
      if (child === proc) {
        child = null;
        childReady = false;
        lastPushedTheme = '';
        runtime.pid = 0;
        runtime.hotkeyRegistered = false;
      }
      if (stopping || !getConfig().enabled) {
        runtime.state = 'stopped';
        return;
      }
      crashCount += 1;
      runtime.state = 'error';
      runtime.lastError = `截屏引擎意外退出 (code=${code ?? -1})`;
      if (crashCount <= 3) {
        restartTimer = setTimeout(() => { startAgent().catch(() => {}); }, Math.min(8000, crashCount * 1500));
      }
    });

    // Wait briefly so status reflects hotkey registration
    await new Promise((r) => setTimeout(r, 260));
    return getStatus();
  }

  function stopAgentAndWait() {
    clearRestartTimer();
    stopping = true;
    const proc = child;
    if (!proc) {
      runtime.state = 'stopped';
      runtime.pid = 0;
      runtime.hotkeyRegistered = false;
      runtime.hotkeyConflict = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (child === proc) child = null;
        childReady = false;
        lastPushedTheme = '';
        runtime.state = 'stopped';
        runtime.pid = 0;
        runtime.hotkeyRegistered = false;
        runtime.hotkeyConflict = false;
        resolve();
      };
      proc.once('exit', finish);
      sendCommand({ type: 'shutdown' });
      setTimeout(() => {
        try { proc.kill(); } catch { /* ignore */ }
        finish();
      }, 1000);
    });
  }

  async function updateConfig(patch = {}) {
    const prev = getConfig();
    const next = normalizeScreenshotConfig(patch, prev);
    settings.screenshot = next;
    try { saveSettings?.(); } catch (e) { log('[screenshot:save-settings]', e?.message || e); }
    if (!next.enabled) {
      await stopAgentAndWait();
      runtime.lastError = '';
      return getStatus();
    }
    if (!child) {
      return startAgent();
    }
    pushConfigToAgent();
    await new Promise((r) => setTimeout(r, 180));
    return getStatus();
  }

  async function triggerCapture() {
    if (!isWin && !isMac) {
      throw new Error('桌面截屏助手仅支持 Windows 与 macOS');
    }
    const cfg = getConfig();
    if (!cfg.enabled) {
      throw new Error('请先在设置 → 选配中心启用「桌面截屏助手」');
    }
    if (!child || !childReady) {
      await startAgent();
    }
    if (!child || !sendCommand({ type: 'trigger' })) {
      throw new Error(runtime.lastError || '桌面截屏引擎尚未就绪');
    }
    return { ok: true, triggered: true };
  }

  function getStatus() {
    const cfg = getConfig();
    const supported = isWin || isMac;
    const compilerReady = isWin ? Boolean(findCscCompiler()) : (isMac ? Boolean(findSwiftCompiler()) : false);
    return {
      ok: true,
      supported,
      platform: process.platform,
      compilerReady,
      running: Boolean(child && childReady && runtime.state === 'running'),
      state: runtime.state,
      pid: runtime.pid,
      hotkeyRegistered: runtime.hotkeyRegistered,
      hotkeyConflict: runtime.hotkeyConflict,
      activeHotkey: runtime.activeHotkey || cfg.hotkey,
      lastError: runtime.lastError,
      lastCaptureAt: runtime.lastCaptureAt,
      binarySizeBytes: runtime.binarySizeBytes,
      config: cfg,
    };
  }

  async function boot() {
    if (!isWin && !isMac) return;
    // 启动时清理上次残留的过期暂存截图
    try {
      if (fs.existsSync(inboxDir)) {
        for (const f of fs.readdirSync(inboxDir)) {
          if (/^(?:shot|ocr)_\d+_[a-f0-9]+\.png$/i.test(f)) removeFileSafe(path.join(inboxDir, f));
        }
      }
    } catch { /* ignore */ }
    if (getConfig().enabled) {
      await startAgent().catch((e) => log('[screenshot:boot]', e?.message || e));
      // 延迟预热常驻 OCR 引擎，让首次点击 OCR/翻译也能秒出结果
      ocrPrewarmTimer = setTimeout(() => {
        ocrPrewarmTimer = null;
        if (!stopping && getConfig().enabled) ensureOcrDaemon().catch(() => {});
      }, 1800);
      if (ocrPrewarmTimer.unref) ocrPrewarmTimer.unref();
    }
  }

  function dispose() {
    clearRestartTimer();
    if (ocrPrewarmTimer) { clearTimeout(ocrPrewarmTimer); ocrPrewarmTimer = null; }
    stopping = true;
    failAllPendingOcrReqs('截屏服务已停止');
    if (ocrDaemon) {
      try { ocrDaemon.stdin?.write('{"type":"shutdown"}\n', 'utf8'); } catch { /* ignore */ }
      try { ocrDaemon.kill(); } catch { /* ignore */ }
      ocrDaemon = null;
      ocrDaemonReady = false;
    }
    for (const rec of pendingCaptures.values()) removeFileSafe(rec.filePath);
    pendingCaptures.clear();
    if (child) {
      sendCommand({ type: 'shutdown' });
      try { child.kill(); } catch { /* ignore */ }
      child = null;
    }
  }

  return {
    getConfig,
    getStatus,
    updateConfig,
    syncTheme,
    triggerCapture,
    getCaptureFile,
    dismissCapture,
    collectCaptureToIdeas,
    ocrCaptureById,
    ocrAndTranslateFile,
    registerPendingCapture,
    ensureAgentBinary,
    ensureOcrBinary,
    runSelfTest,
    boot,
    dispose,
  };
}
