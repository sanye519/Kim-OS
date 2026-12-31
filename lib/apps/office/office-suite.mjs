/**
 * Office 套件核心服务（OnlyOffice Document Server 集成）：
 * - 管理 OnlyOffice 服务地址、JWT 密钥与默认保存目录
 * - 基于官方中文空白模板创建 docx / xlsx / pptx
 * - 签发编辑器配置（HS256 JWT）与文件下载/保存回调令牌
 * - 处理 OnlyOffice 保存回调（防 SSRF、原子写盘、EBUSY 重试、强制保存）
 * - 提供结构化批量修改执行器（弹窗 AI 与内置 MCP 工具共用）
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { resolveRealPath } from '../../fs-attachment-utils.mjs';
import { colLettersToIndex } from '../../util.mjs';

export const OFFICE_DOC_KINDS = {
  xlsx: { ext: 'xlsx', documentType: 'cell', label: 'Excel 表格', defaultName: '新建表格', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  docx: { ext: 'docx', documentType: 'word', label: 'Word 文档', defaultName: '新建文档', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  pptx: { ext: 'pptx', documentType: 'slide', label: 'PPT 演示', defaultName: '新建演示', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
};

const DEFAULT_OFFICE_SETTINGS = {
  serverUrl: 'http://127.0.0.1',
  jwtSecret: '',
  defaultSaveDir: '',
};

// ONLYOFFICE DocumentServer v10.0.0 Windows x64 installer (official GitHub release SHA256)
const ONLYOFFICE_WIN_INSTALLER = {
  version: '10.0.0',
  url: 'https://download.onlyoffice.com/install/documentserver/windows/onlyoffice-documentserver.exe',
  fallbackUrl: 'https://github.com/ONLYOFFICE/DocumentServer/releases/download/v10.0.0/onlyoffice-documentserver.exe',
  sha256: '5106656fe128828f17d636bd784c2a24ae1be5d95563635df7fcce1e531d1cc5',
  bytes: 917 * 1024 * 1024,
};

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return Buffer.from(s + pad, 'base64');
}

export function signOnlyOfficeJwt(payload, secret) {
  const key = String(secret || '');
  if (!key) return '';
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const sig = base64UrlEncode(crypto.createHmac('sha256', key).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

export function verifyOnlyOfficeJwt(token, secret) {
  const key = String(secret || '');
  const parts = String(token || '').split('.');
  if (!key || parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = base64UrlEncode(crypto.createHmac('sha256', key).update(`${header}.${body}`).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(body).toString('utf8'));
    if (payload?.exp && Number(payload.exp) * 1000 < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function normalizeOfficeServerUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return DEFAULT_OFFICE_SETTINGS.serverUrl;
  // 拒绝非 http/https 协议（如 javascript:、file:、data:），仅允许显式 http(s) 或纯主机:端口
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https?:\/\//i.test(s)) {
    return DEFAULT_OFFICE_SETTINGS.serverUrl;
  }
  const candidate = /^https?:\/\//i.test(s) ? s : `http://${s}`;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return DEFAULT_OFFICE_SETTINGS.serverUrl;
    return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''));
  } catch {
    return DEFAULT_OFFICE_SETTINGS.serverUrl;
  }
}

export function isProtectedSystemPath(targetPath, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const raw = pathMod.resolve(String(targetPath || ''));
  const p = platform === 'win32' ? raw.toLowerCase() : raw;
  if (!p || p === '/' || /^[a-z]:\\?$/i.test(p)) return true;
  // Scratch/temp workspace (e.g. C:\Windows\Temp or /tmp / /var/folders) is safe for documents
  if (platform === process.platform) {
    const sep = platform === 'win32' ? '\\' : '/';
    const tmpCandidates = [pathMod.resolve(os.tmpdir()), resolveRealPath(os.tmpdir())];
    for (const tmpRaw of tmpCandidates) {
      const tmpDir = platform === 'win32' ? tmpRaw.toLowerCase() : tmpRaw;
      if (p === tmpDir || p.startsWith(tmpDir + sep)) return false;
    }
  }
  if (platform === 'win32') {
    const winDir = String(process.env.WINDIR || 'C:\\Windows').toLowerCase();
    const sysRoots = [
      winDir,
      String(process.env.ProgramFiles || 'C:\\Program Files').toLowerCase(),
      String(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)').toLowerCase(),
      String(process.env.ProgramData || 'C:\\ProgramData').toLowerCase(),
    ];
    return sysRoots.some((root) => p === root || p.startsWith(root + '\\'));
  }
  const posixRoots = ['/System', '/Library', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/var/root', '/boot', '/proc', '/sys'];
  return posixRoots.some((root) => p === root || p.startsWith(root + '/'));
}

export function findDockerExecutable(platform = process.platform) {
  if (process.env.AGY_DOCKER_BIN && fs.existsSync(process.env.AGY_DOCKER_BIN)) {
    return process.env.AGY_DOCKER_BIN;
  }
  const home = os.homedir();
  const candidates = platform === 'darwin'
    ? [
        path.join(home, '.orbstack', 'bin', 'docker'),
        '/Applications/OrbStack.app/Contents/MacOS/xbin/docker',
        '/opt/homebrew/bin/docker',
        '/usr/local/bin/docker',
        '/Applications/Docker.app/Contents/Resources/bin/docker',
      ]
    : (platform === 'win32' ? [] : ['/usr/bin/docker', '/usr/local/bin/docker', '/snap/bin/docker']);
  for (const fp of candidates) {
    try {
      if (fp && fs.existsSync(fp)) return fp;
    } catch { /* ignore */ }
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const binName = platform === 'win32' ? 'docker.exe' : 'docker';
  for (const dir of pathDirs) {
    const fp = path.join(dir, binName);
    try {
      if (fs.existsSync(fp)) return fp;
    } catch { /* ignore */ }
  }
  return '';
}

function safeFileStem(raw, fallback) {
  const clean = String(raw || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim().replace(/\.+$/g, '');
  return (clean || fallback).slice(0, 80);
}

function parseCellRef(ref, fallbackRow = 1, fallbackCol = 1) {
  const m = /^([A-Za-z]+)?(\d+)?$/.exec(String(ref || '').trim());
  if (!m) return { row: fallbackRow, col: fallbackCol };
  return {
    col: m[1] ? colLettersToIndex(m[1]) : fallbackCol,
    row: m[2] ? Math.max(1, Number(m[2])) : fallbackRow,
  };
}

function escapeXml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function unescapeXml(value) {
  return String(value ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d) || 0))
    .replace(/&amp;/g, '&');
}

export function createOfficeSuiteService({
  ROOT_DIR,
  DATA_DIR,
  settings,
  saveSettings,
  log = () => {},
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  installerMeta = ONLYOFFICE_WIN_INSTALLER,
  platform = process.platform,
  findDockerExeImpl = findDockerExecutable,
} = {}) {
  const templatesDir = path.join(ROOT_DIR, 'presets', 'office-templates');
  const cacheDir = path.join(DATA_DIR, 'cache');
  const tokenKeyFile = path.join(DATA_DIR, 'office-token.key');
  let installJob = null;

  function getTokenKey() {
    try {
      if (fs.existsSync(tokenKeyFile)) {
        const k = fs.readFileSync(tokenKeyFile, 'utf8').trim();
        if (k.length >= 32) return k;
      }
      const k = crypto.randomBytes(32).toString('hex');
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(tokenKeyFile, k, { encoding: 'utf8', mode: 0o600 });
      return k;
    } catch (err) {
      const secret = String(settings.authSecret || '').trim();
      if (secret.length >= 16) return secret;
      throw new Error(`无法读写 Office 令牌密钥 (${tokenKeyFile}): ${err?.message || err}`);
    }
  }

  function getConfig() {
    const raw = settings.office && typeof settings.office === 'object' ? settings.office : {};
    return {
      ...DEFAULT_OFFICE_SETTINGS,
      ...raw,
      serverUrl: normalizeOfficeServerUrl(raw.serverUrl),
      jwtSecret: String(raw.jwtSecret || '').trim(),
      defaultSaveDir: String(raw.defaultSaveDir || '').trim(),
    };
  }

  function resolveSaveDir(requestedDir = '') {
    const cfg = getConfig();
    const baseCwd = String(settings.cwd || os.homedir());
    const candidate = String(requestedDir || cfg.defaultSaveDir || '').trim();
    const dir = path.resolve(candidate || path.join(baseCwd, 'documents'));
    if (isProtectedSystemPath(dir)) {
      throw Object.assign(new Error('不能把系统目录作为文档保存位置'), { statusCode: 400 });
    }
    return dir;
  }

  function updateConfig(patch = {}) {
    const prev = getConfig();
    let nextServerUrl = prev.serverUrl;
    if (patch.serverUrl !== undefined) {
      const rawUrl = String(patch.serverUrl || '').trim();
      if (rawUrl && /^[a-z][a-z0-9+.-]*:/i.test(rawUrl) && !/^https?:\/\//i.test(rawUrl)) {
        throw Object.assign(new Error('服务地址仅支持 http:// 或 https:// 协议'), { statusCode: 400 });
      }
      nextServerUrl = normalizeOfficeServerUrl(rawUrl);
    }
    const next = {
      serverUrl: nextServerUrl,
      jwtSecret: patch.jwtSecret !== undefined ? String(patch.jwtSecret || '').trim().slice(0, 256) : prev.jwtSecret,
      defaultSaveDir: patch.defaultSaveDir !== undefined
        ? (String(patch.defaultSaveDir || '').trim() ? resolveSaveDir(String(patch.defaultSaveDir).trim()) : '')
        : prev.defaultSaveDir,
    };
    settings.office = next;
    saveSettings?.();
    return next;
  }

  function assertEditableOfficePath(filePath) {
    const abs = path.resolve(String(filePath || ''));
    const ext = path.extname(abs).toLowerCase().replace(/^\./, '');
    if (!OFFICE_DOC_KINDS[ext]) {
      throw Object.assign(new Error('仅支持 .docx / .xlsx / .pptx 文档'), { statusCode: 400 });
    }
    if (isProtectedSystemPath(abs)) {
      throw Object.assign(new Error('不允许修改系统目录中的文件'), { statusCode: 403 });
    }
    return { abs, ext, kind: OFFICE_DOC_KINDS[ext] };
  }

  function createDocument({ kind = 'xlsx', name = '', dir = '' } = {}) {
    const spec = OFFICE_DOC_KINDS[kind];
    if (!spec) throw Object.assign(new Error('不支持的文档类型'), { statusCode: 400 });
    const tpl = path.join(templatesDir, `new.${spec.ext}`);
    if (!fs.existsSync(tpl)) throw new Error(`缺少空白模板：${spec.ext}`);
    const targetDir = resolveSaveDir(dir);
    fs.mkdirSync(targetDir, { recursive: true });
    const stem = safeFileStem(name, spec.defaultName);
    let target = path.join(targetDir, `${stem}.${spec.ext}`);
    let seq = 2;
    while (fs.existsSync(target)) {
      target = path.join(targetDir, `${stem} ${seq++}.${spec.ext}`);
    }
    fs.copyFileSync(tpl, target);
    log('[office] created', target);
    return { ok: true, filePath: target, dir: targetDir, name: path.basename(target), kind };
  }

  function saveAsDocument({ filePath, dir } = {}) {
    const { abs, ext } = assertEditableOfficePath(filePath);
    if (!fs.existsSync(abs)) throw Object.assign(new Error('源文档不存在'), { statusCode: 404 });
    const targetDir = resolveSaveDir(dir);
    fs.mkdirSync(targetDir, { recursive: true });
    const stem = safeFileStem(path.basename(abs, '.' + ext), OFFICE_DOC_KINDS[ext].defaultName);
    let target = path.join(targetDir, `${stem}.${ext}`);
    if (path.resolve(target) === path.resolve(abs)) {
      return { ok: true, filePath: abs, dir: targetDir, name: path.basename(abs), kind: ext, unchanged: true };
    }
    let seq = 2;
    while (fs.existsSync(target)) {
      target = path.join(targetDir, `${stem} ${seq++}.${ext}`);
    }
    fs.copyFileSync(abs, target);
    return { ok: true, filePath: target, dir: targetDir, name: path.basename(target), kind: ext };
  }

  function createFolder({ parentDir, name } = {}) {
    const base = resolveSaveDir(parentDir);
    const stem = safeFileStem(name, '');
    if (!stem) throw Object.assign(new Error('请输入文件夹名称'), { statusCode: 400 });
    const target = path.join(base, stem);
    if (isProtectedSystemPath(target)) throw Object.assign(new Error('不允许在系统目录下新建文件夹'), { statusCode: 403 });
    fs.mkdirSync(target, { recursive: true });
    return { ok: true, path: target, name: stem };
  }

  function listDocuments({ dir = '' } = {}) {    const targetDir = resolveSaveDir(dir);
    if (!fs.existsSync(targetDir)) return { ok: true, dir: targetDir, items: [] };
    const items = fs.readdirSync(targetDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.') && !e.name.endsWith('.bak'))
      .map((e) => {
        const full = path.join(targetDir, e.name);
        const ext = path.extname(e.name).toLowerCase().replace(/^\./, '');
        if (!OFFICE_DOC_KINDS[ext] && !/^(csv|txt|md|pdf)$/i.test(ext)) return null;
        const st = fs.statSync(full);
        return { name: e.name, filePath: full, ext, size: st.size, mtimeMs: st.mtimeMs };
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 100);
    return { ok: true, dir: targetDir, items };
  }

  function createFileToken(filePath, ttlMs = 24 * 3600 * 1000) {
    const { abs } = assertEditableOfficePath(filePath);
    const payload = base64UrlEncode(JSON.stringify({ p: abs, exp: Date.now() + ttlMs }));
    const sig = base64UrlEncode(crypto.createHmac('sha256', getTokenKey()).update(payload).digest());
    return `${payload}.${sig}`;
  }

  function verifyFileToken(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const expected = base64UrlEncode(crypto.createHmac('sha256', getTokenKey()).update(payload).digest());
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const data = JSON.parse(base64UrlDecode(payload).toString('utf8'));
      if (!data?.p || Number(data.exp) < Date.now()) return null;
      const { abs, ext, kind } = assertEditableOfficePath(data.p);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
      return { filePath: abs, ext, kind };
    } catch {
      return null;
    }
  }

  async function probeServer(serverUrlOverride = '') {
    ensureLocalAutoConfigured();
    const cfg = getConfig();
    const serverUrl = normalizeOfficeServerUrl(serverUrlOverride || cfg.serverUrl);
    const t0 = Date.now();
    try {
      const healthRes = await fetchImpl(`${serverUrl}/healthcheck`, { signal: AbortSignal.timeout(4000) });
      const healthText = (await healthRes.text()).trim().toLowerCase();
      if (!healthRes.ok || healthText !== 'true') {
        return { ok: false, serverUrl, error: `健康检查未通过 (${healthRes.status})` };
      }
      const apiRes = await fetchImpl(`${serverUrl}/web-apps/apps/api/documents/api.js`, { signal: AbortSignal.timeout(5000) });
      const apiJs = apiRes.ok ? await apiRes.text() : '';
      if (!apiRes.ok || !apiJs.includes('DocsAPI')) {
        return { ok: false, serverUrl, error: '编辑器 api.js 不可用' };
      }
      const verMatch = / DocsAPI\.version\s*=\s*["']([^"']+)["']|version["']?\s*[:=]\s*["'](\d+\.\d+\.\d+)/i.exec(apiJs);
      const version = verMatch ? (verMatch[1] || verMatch[2]) : '';
      return { ok: true, serverUrl, version, latencyMs: Date.now() - t0, jwtEnabled: Boolean(cfg.jwtSecret) };
    } catch (e) {
      return { ok: false, serverUrl, error: e?.name === 'TimeoutError' ? '连接超时' : (e?.message || '无法连接 OnlyOffice 服务') };
    }
  }

  function buildEditorConfig({ filePath, gatewayOrigin, userName = '用户', theme = 'light' } = {}) {
    const { abs, ext, kind } = assertEditableOfficePath(filePath);
    if (!fs.existsSync(abs)) throw Object.assign(new Error('文档不存在'), { statusCode: 404 });
    const cfg = getConfig();
    const origin = String(gatewayOrigin || 'http://127.0.0.1:7791').replace(/\/+$/, '');
    const st = fs.statSync(abs);
    const key = crypto.createHash('sha256').update(`${abs}:${st.mtimeMs}:${st.size}`).digest('hex').slice(0, 24);
    const token = createFileToken(abs);
    const payload = {
      documentType: kind.documentType,
      width: '100%',
      height: '100%',
      title: path.basename(abs),
      document: {
        fileType: ext,
        key,
        title: path.basename(abs),
        url: `${origin}/api/office/file/${token}`,
        permissions: { edit: true, download: true, print: true, rename: true, copy: true },
      },
      editorConfig: {
        callbackUrl: `${origin}/api/office/callback/${token}`,
        lang: 'zh-CN',
        mode: 'edit',
        user: { id: 'agy-local-user', name: String(userName || '用户') },
        customization: {
          autosave: true,
          forcesave: true,
          compactHeader: false,
          compactToolbar: false,
          toolbarNoTabs: false,
          uiTheme: theme === 'dark' ? 'theme-dark' : 'theme-light',
        },
      },
    };
    if (cfg.jwtSecret) payload.token = signOnlyOfficeJwt(payload, cfg.jwtSecret);
    return { ok: true, serverUrl: cfg.serverUrl, key, filePath: abs, name: path.basename(abs), kind: ext, config: payload };
  }

  async function replaceFileAtomic(tmpPath, targetPath) {
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fs.promises.rename(tmpPath, targetPath);
        return;
      } catch (err) {
        lastErr = err;
        const code = err?.code || '';
        if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw err;
        await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
      }
    }
    throw Object.assign(new Error('文件正被其他程序占用，请关闭后重试'), { statusCode: 423, cause: lastErr });
  }

  async function downloadAndStoreEditedFile(downloadUrl, targetPath) {
    const cfg = getConfig();
    const expectedOrigin = new URL(cfg.serverUrl).origin;
    const parsed = new URL(String(downloadUrl || ''));
    if (parsed.origin !== expectedOrigin) {
      throw Object.assign(new Error('已拦截非 OnlyOffice 服务源的回调下载地址'), { statusCode: 403 });
    }
    const res = await fetchImpl(parsed.href, {
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
    });
    if (res.status >= 300 && res.status < 400) {
      throw Object.assign(new Error('已拦截 OnlyOffice 回调下载重定向'), { statusCode: 403 });
    }
    if (!res.ok) throw new Error(`下载编辑结果失败 (${res.status})`);
    const contentLen = Number(res.headers?.get?.('content-length') || 0);
    if (contentLen > 200 * 1024 * 1024) {
      throw Object.assign(new Error('编辑结果文件超过 200MB 上限'), { statusCode: 413 });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 200 * 1024 * 1024 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
      throw new Error('OnlyOffice 返回的文件内容无效');
    }
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fs.promises.writeFile(tmpPath, buf);
      if (fs.existsSync(targetPath)) {
        try { await fs.promises.copyFile(targetPath, `${targetPath}.bak`); } catch { /* ignore backup failure */ }
      }
      await replaceFileAtomic(tmpPath, targetPath);
    } finally {
      try { await fs.promises.rm(tmpPath, { force: true }); } catch { /* ignore */ }
    }
    return buf.length;
  }

  async function handleSaveCallback({ token, body = {}, authorization = '' } = {}) {
    const verified = verifyFileToken(token);
    if (!verified) return { error: 1, statusCode: 403, message: 'invalid file token' };
    const cfg = getConfig();
    let payload = body;
    if (!cfg.jwtSecret) {
      return { error: 1, statusCode: 403, message: 'office jwt secret not configured' };
    }
    const rawJwt = String(authorization || '').replace(/^Bearer\s+/i, '').trim() || String(body?.token || '');
    const decoded = verifyOnlyOfficeJwt(rawJwt, cfg.jwtSecret);
    if (!decoded) return { error: 1, statusCode: 403, message: 'invalid callback jwt' };
    if (decoded.payload && typeof decoded.payload === 'object') payload = decoded.payload;
    const status = Number(payload?.status || 0);
    if ((status === 2 || status === 6) && payload?.url) {
      try {
        const bytes = await downloadAndStoreEditedFile(payload.url, verified.filePath);
        log('[office] saved from callback', verified.filePath, `status=${status}`, `${bytes}B`);
        return { error: 0, saved: true, bytes };
      } catch (e) {
        log('[office] callback save failed', verified.filePath, e?.message || e);
        return { error: 1, statusCode: e?.statusCode || 500, message: e?.message || 'save failed' };
      }
    }
    return { error: 0, saved: false, status };
  }

  async function forceSave(filePath) {
    const { abs } = assertEditableOfficePath(filePath);
    const cfg = getConfig();
    const st = fs.statSync(abs);
    const key = crypto.createHash('sha256').update(`${abs}:${st.mtimeMs}:${st.size}`).digest('hex').slice(0, 24);
    const cmd = { c: 'forcesave', key, userdata: abs };
    const body = cfg.jwtSecret ? { token: signOnlyOfficeJwt(cmd, cfg.jwtSecret) } : cmd;
    const endpoints = [
      `${cfg.serverUrl}/command?shardkey=${encodeURIComponent(key)}`,
      `${cfg.serverUrl}/coauthoring/CommandService.ashx`,
    ];
    let lastErr = null;
    for (const ep of endpoints) {
      try {
        const res = await fetchImpl(ep, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
        if (res.status === 404) continue;
        const data = await res.json().catch(() => ({}));
        // error 0 = saved; error 4 = no pending changes (already saved)
        if (data?.error === 0 || data?.error === 4) return { ok: true, unchanged: data?.error === 4, key };
        lastErr = new Error(`强制保存返回错误码 ${data?.error ?? res.status}`);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('强制保存失败');
  }

  /* ── Structured batch operations (shared by modal AI & built-in MCP tool) ── */

  async function applyXlsxOperations(abs, ops) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(abs);
    const getSheet = (op) => {
      const name = String(op.sheet || '');
      if (!name) return wb.worksheets[0];
      const found = wb.getWorksheet(name);
      if (found) return found;
      throw new Error(`工作表不存在：${name}（现有：${wb.worksheets.map((s) => s.name).join('、')}）`);
    };
    for (const op of ops) {
      if (op.op === 'add_sheet') {
        if (!wb.getWorksheet(String(op.name || ''))) wb.addWorksheet(String(op.name || `Sheet${wb.worksheets.length + 1}`).slice(0, 31));
      } else if (op.op === 'set_cell') {
        const ws = getSheet(op);
        const { row, col } = op.ref ? parseCellRef(op.ref) : { row: Number(op.row) || 1, col: Number(op.col) || 1 };
        const cell = ws.getCell(row, col);
        cell.value = op.formula ? { formula: String(op.formula).replace(/^=/, '') } : (op.value ?? null);
      } else if (op.op === 'set_range') {
        const ws = getSheet(op);
        const start = parseCellRef(op.startRef || 'A1');
        const values = Array.isArray(op.values) ? op.values : [];
        values.forEach((r, ri) => {
          if (!Array.isArray(r)) return;
          r.forEach((v, ci) => { ws.getCell(start.row + ri, start.col + ci).value = v ?? null; });
        });
      } else if (op.op === 'append_rows') {
        const ws = getSheet(op);
        for (const r of (Array.isArray(op.rows) ? op.rows : [])) {
          if (Array.isArray(r)) ws.addRow(r);
        }
      } else if (op.op === 'set_style') {
        const ws = getSheet(op);
        const m = /^([A-Za-z]+\d+)(?::([A-Za-z]+\d+))?$/.exec(String(op.range || 'A1'));
        if (!m) continue;
        const a = parseCellRef(m[1]);
        const b = parseCellRef(m[2] || m[1]);
        ws.getCell(a.row, a.col);
        const range = ws.getCell(a.row, a.col).address + ':' + ws.getCell(b.row, b.col).address;
        const target = ws.getRange ? ws.getRange(range) : null;
        const applyToCell = (cell) => {
          if (op.bold !== undefined || op.fontSize || op.color) {
            cell.font = { ...(cell.font || {}), ...(op.bold !== undefined ? { bold: Boolean(op.bold) } : {}), ...(op.fontSize ? { size: Number(op.fontSize) } : {}), ...(op.color ? { color: { argb: 'FF' + String(op.color).replace(/^#/, '').toUpperCase() } } : {}) };
          }
          if (op.bgColor) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + String(op.bgColor).replace(/^#/, '').toUpperCase() } };
          if (op.align) cell.alignment = { ...(cell.alignment || {}), horizontal: op.align };
          if (op.numFmt) cell.numFmt = String(op.numFmt);
        };
        if (target?.eachCell) target.eachCell({ includeEmpty: true }, applyToCell);
        else {
          for (let r = a.row; r <= b.row; r++) for (let c = a.col; c <= b.col; c++) applyToCell(ws.getCell(r, c));
        }
      } else if (op.op === 'auto_width') {
        const ws = getSheet(op);
        ws.columns.forEach((col) => {
          let max = 10;
          col.eachCell?.({ includeEmpty: false }, (cell) => {
            const len = String(cell.text || '').replace(/[^\x00-\xff]/g, 'xx').length;
            if (len > max) max = Math.min(60, len + 2);
          });
          col.width = max;
        });
      }
    }
    await wb.xlsx.writeFile(abs);
  }

  function replaceTextInXml(xml, search, replace) {
    const needle = String(search || '');
    if (!needle) return xml;
    const repStr = String(replace ?? '');
    // 严格只在 <w:t> / <a:t> 文本节点内替换，绝不在原始 XML 字符串上直接 split/join，避免把标签与属性写坏
    return xml.replace(/(<(?:w|a):p\b[^>]*>)([\s\S]*?)(<\/(?:w|a):p>)/g, (whole, open, inner, close) => {
      const texts = [];
      let singleRunHit = false;
      const re = /<((?:w|a):t)\b[^>]*>([\s\S]*?)<\/\1>/g;
      let m;
      while ((m = re.exec(inner)) !== null) {
        const txt = unescapeXml(m[2]);
        if (txt.includes(needle)) singleRunHit = true;
        texts.push(txt);
      }
      if (singleRunHit) {
        // 优先保留各 run 原有字体格式，仅替换命中的单个 <w:t>/<a:t> 节点文本
        const replaced = inner.replace(/(<((?:w|a):t)\b[^>]*>)([\s\S]*?)(<\/\2>)/g, (tWhole, tOpen, tag, tBody, tClose) => {
          const decoded = unescapeXml(tBody);
          if (!decoded.includes(needle)) return tWhole;
          const next = decoded.split(needle).join(repStr);
          const preserveOpen = /\bxml:space\s*=/.test(tOpen) ? tOpen : tOpen.replace(/>$/, ' xml:space="preserve">');
          return preserveOpen + escapeXml(next) + tClose;
        });
        return open + replaced + close;
      }
      const joined = texts.join('');
      if (!joined.includes(needle)) return whole;
      const nextText = joined.split(needle).join(repStr);
      let used = false;
      const rebuilt = inner.replace(/<((?:w|a):t)\b[^>]*>([\s\S]*?)<\/\1>/g, (tWhole, tag) => {
        if (used) return `<${tag}></${tag}>`;
        used = true;
        return `<${tag} xml:space="preserve">${escapeXml(nextText)}</${tag}>`;
      });
      return open + rebuilt + close;
    });
  }

  async function applyDocxOperations(abs, ops) {
    const zip = await JSZip.loadAsync(await fs.promises.readFile(abs));
    const docFile = zip.file('word/document.xml');
    if (!docFile) throw new Error('DOCX 缺少 word/document.xml');
    let xml = await docFile.async('string');
    for (const op of ops) {
      if (op.op === 'replace_text') {
        xml = replaceTextInXml(xml, op.search, op.replace ?? '');
      } else if (op.op === 'append_paragraph') {
        const style = /^(Heading[1-3]|Title|Subtitle)$/.test(String(op.style || '')) ? String(op.style) : '';
        const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
        const rPr = op.bold ? '<w:rPr><w:b/></w:rPr>' : '';
        const lines = String(op.text ?? '').split(/\r?\n/);
        const runs = lines.map((ln) => `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(ln)}</w:t></w:r>`).join('<w:r><w:br/></w:r>');
        xml = xml.replace(/<\/w:body>/i, `<w:p>${pPr}${runs}</w:p></w:body>`);
      } else if (op.op === 'append_table') {
        const rows = Array.isArray(op.rows) ? op.rows : [];
        const tblRows = rows.map((r) => '<w:tr>' + (Array.isArray(r) ? r : [r]).map((c) => `<w:tc><w:p><w:r><w:t xml:space="preserve">${escapeXml(c)}</w:t></w:r></w:p></w:tc>`).join('') + '</w:tr>').join('');
        xml = xml.replace(/<\/w:body>/i, `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tblBorders></w:tblPr>${tblRows}</w:tbl></w:body>`);
      }
    }
    zip.file('word/document.xml', xml);
    await fs.promises.writeFile(abs, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  }

  async function applyPptxOperations(abs, ops) {
    const zip = await JSZip.loadAsync(await fs.promises.readFile(abs));
    let presXml = await zip.file('ppt/presentation.xml')?.async('string');
    let presRels = await zip.file('ppt/_rels/presentation.xml.rels')?.async('string');
    let ctXml = await zip.file('[Content_Types].xml')?.async('string');
    if (!presXml || !presRels || !ctXml) throw new Error('PPTX 结构不完整');

    const existingSlideNums = Object.keys(zip.files)
      .map((n) => /^ppt\/slides\/slide(\d+)\.xml$/.exec(n)?.[1])
      .filter(Boolean)
      .map(Number);
    let maxSlideNum = Math.max(0, ...existingSlideNums);
    let maxRid = Math.max(0, ...[...presRels.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1])));
    let maxSldId = Math.max(255, ...[...presXml.matchAll(/<p:sldId\b[^>]*\bid="(\d+)"/g)].map((m) => Number(m[1])));

    for (const op of ops) {
      if (op.op === 'replace_text') {
        for (const name of Object.keys(zip.files)) {
          if (/^ppt\/slides\/slide\d+\.xml$/.test(name)) {
            zip.file(name, replaceTextInXml(await zip.file(name).async('string'), op.search, op.replace ?? ''));
          }
        }
      } else if (op.op === 'add_slide') {
        const tplName = existingSlideNums.length ? `ppt/slides/slide${existingSlideNums[0]}.xml` : null;
        if (!tplName) throw new Error('PPTX 中没有可复制的幻灯片版式');
        let slideXml = await zip.file(tplName).async('string');
        const title = String(op.title ?? '');
        const bullets = Array.isArray(op.bullets) ? op.bullets.map((b) => String(b)) : (op.text ? [String(op.text)] : []);
        const hasTitlePlaceholder = /<p:ph\b[^>]*type="(?:title|ctrTitle)"/.test(slideXml);
        const bodyParas = [];
        if (title && !hasTitlePlaceholder) bodyParas.push(`<a:p><a:pPr lvl="0"/><a:r><a:rPr lang="zh-CN" b="1" sz="3200"/><a:t>${escapeXml(title)}</a:t></a:r></a:p>`);
        for (const b of bullets) bodyParas.push(`<a:p><a:pPr lvl="0" buChar="•"/><a:r><a:rPr lang="zh-CN" sz="2000"/><a:t>${escapeXml(b)}</a:t></a:r></a:p>`);
        if (!bodyParas.length) bodyParas.push('<a:p/>');
        let shapeIdx = 0;
        slideXml = slideXml.replace(/<p:sp>[\s\S]*?<\/p:sp>/g, (sp) => {
          shapeIdx += 1;
          const isTitle = /<p:ph\b[^>]*type="title"|<p:ph\b[^>]*type="ctrTitle"/.test(sp);
          if (isTitle) {
            const tPara = title ? `<a:p><a:r><a:rPr lang="zh-CN"/><a:t>${escapeXml(title)}</a:t></a:r></a:p>` : '<a:p/>';
            return sp.replace(/<p:txBody>([\s\S]*?)<\/p:txBody>/, (tb, inner) => {
              const bodyPr = /<a:bodyPr\b[^>]*(?:\/>|>[\s\S]*?<\/a:bodyPr>)/.exec(inner)?.[0] || '<a:bodyPr/>';
              const lstStyle = /<a:lstStyle\b[^>]*(?:\/>|>[\s\S]*?<\/a:lstStyle>)/.exec(inner)?.[0] || '<a:lstStyle/>';
              return `<p:txBody>${bodyPr}${lstStyle}${tPara}</p:txBody>`;
            });
          }
          if (shapeIdx >= 2 || /<p:ph\b[^>]*type="body"/.test(sp)) {
            return sp.replace(/<p:txBody>([\s\S]*?)<\/p:txBody>/, (tb, inner) => {
              const bodyPr = /<a:bodyPr\b[^>]*(?:\/>|>[\s\S]*?<\/a:bodyPr>)/.exec(inner)?.[0] || '<a:bodyPr/>';
              const lstStyle = /<a:lstStyle\b[^>]*(?:\/>|>[\s\S]*?<\/a:lstStyle>)/.exec(inner)?.[0] || '<a:lstStyle/>';
              return `<p:txBody>${bodyPr}${lstStyle}${bodyParas.join('')}</p:txBody>`;
            });
          }
          return sp;
        });
        maxSlideNum += 1;
        maxRid += 1;
        maxSldId += 1;
        const slidePath = `ppt/slides/slide${maxSlideNum}.xml`;
        zip.file(slidePath, slideXml);
        const tplRels = zip.file(`ppt/slides/_rels/slide${existingSlideNums[0]}.xml.rels`);
        if (tplRels) zip.file(`ppt/slides/_rels/slide${maxSlideNum}.xml.rels`, await tplRels.async('string'));
        presRels = presRels.replace(/<\/Relationships>/i, `<Relationship Id="rId${maxRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${maxSlideNum}.xml"/></Relationships>`);
        presXml = presXml.replace(/<\/p:sldIdLst>/i, `<p:sldId id="${maxSldId}" r:id="rId${maxRid}"/></p:sldIdLst>`);
        ctXml = ctXml.replace(/<\/Types>/i, `<Override PartName="/ppt/slides/slide${maxSlideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`);
      }
    }
    zip.file('ppt/presentation.xml', presXml);
    zip.file('ppt/_rels/presentation.xml.rels', presRels);
    zip.file('[Content_Types].xml', ctXml);
    await fs.promises.writeFile(abs, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  }

  async function applyBatchOperations(filePath, operations = []) {
    const { abs, ext } = assertEditableOfficePath(filePath);
    if (!fs.existsSync(abs)) throw Object.assign(new Error('文档不存在'), { statusCode: 404 });
    const ops = Array.isArray(operations) ? operations.slice(0, 200) : [];
    if (!ops.length) throw Object.assign(new Error('批量修改列表为空'), { statusCode: 400 });
    const bak = `${abs}.bak`;
    await fs.promises.copyFile(abs, bak);
    try {
      if (ext === 'xlsx') await applyXlsxOperations(abs, ops);
      else if (ext === 'docx') await applyDocxOperations(abs, ops);
      else if (ext === 'pptx') await applyPptxOperations(abs, ops);
    } catch (e) {
      try { await fs.promises.copyFile(bak, abs); } catch { /* ignore rollback failure */ }
      throw e;
    }
    return { ok: true, filePath: abs, applied: ops.length };
  }

  /* ── Local Windows OnlyOffice installation & config sync ── */

  function getLocalConfigPath() {
    if (process.env.AGY_OFFICE_LOCAL_CONFIG) return process.env.AGY_OFFICE_LOCAL_CONFIG;
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    return path.join(pf, 'ONLYOFFICE', 'DocumentServer', 'config', 'local.json');
  }

  function syncLocalServerConfig({ restartServices = true } = {}) {
    const localPath = getLocalConfigPath();
    if (!fs.existsSync(localPath)) {
      return { ok: false, installed: false, error: '未检测到本机 OnlyOffice 配置文件' };
    }
    const raw = JSON.parse(fs.readFileSync(localPath, 'utf8'));
    const co = raw?.services?.CoAuthoring || {};
    const inbox = String(co?.secret?.inbox?.string || '').trim();
    if (inbox && inbox !== 'developer-only-not-a-real-secret' && inbox !== getConfig().jwtSecret) {
      updateConfig({ jwtSecret: inbox });
    }
    co['request-filtering-agent'] = co['request-filtering-agent'] || {};
    raw.services = raw.services || {};
    raw.services.CoAuthoring = co;
    const filter = co['request-filtering-agent'];
    const needsFilterFix = filter.allowLoopbackIPAddress !== true || filter.allowPrivateIPAddress !== true;
    let filterUpdated = false;
    let filterSkipped = '';
    if (needsFilterFix) {
      filter.allowLoopbackIPAddress = true;
      filter.allowPrivateIPAddress = true;
      const tmp = `${localPath}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8');
        fs.renameSync(tmp, localPath);
        filterUpdated = true;
      } catch (e) {
        // 配置目录默认只有管理员可写；密钥已在上方导入，回环放通写不进去时不影响使用，只记录原因。
        filterSkipped = e?.message || String(e);
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      }
      if (filterUpdated && restartServices && process.platform === 'win32') {
        try {
          spawn('powershell.exe', [
            '-NoProfile', '-Command',
            "Restart-Service -Name 'DsConverterSvc','DsDocServiceSvc' -Force -ErrorAction SilentlyContinue",
          ], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
        } catch { /* ignore */ }
      }
    }
    return {
      ok: true,
      installed: true,
      jwtConfigured: Boolean(getConfig().jwtSecret),
      filterUpdated,
      ...(filterSkipped ? { filterSkipped } : {}),
    };
  }

  let autoConfigureAttempted = false;
  function ensureLocalAutoConfigured({ restartServices = true } = {}) {
    if (autoConfigureAttempted) return { ok: true, skipped: true };
    autoConfigureAttempted = true;
    try {
      if (process.platform === 'win32' && !getConfig().jwtSecret && fs.existsSync(getLocalConfigPath())) {
        const result = syncLocalServerConfig({ restartServices });
        if (result?.jwtConfigured) {
          log(result?.filterSkipped
            ? '[office] 已自动导入本机 OnlyOffice 密钥（回环配置无写入权限，已跳过）'
            : '[office] 已自动同步本机 OnlyOffice 密钥与回环访问配置');
        }
        return result;
      }
    } catch (e) {
      log('[office] 自动同步本机配置跳过:', e?.message || String(e));
    }
    return { ok: true, skipped: true };
  }

  function getInstallProgress() {
    if (!installJob) return { running: false, stage: 'idle', percent: 0 };
    return { ...installJob, timer: undefined };
  }

  function hashFileSha256(filePath) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const rs = fs.createReadStream(filePath);
      rs.on('data', (c) => hash.update(c));
      rs.on('end', () => resolve(hash.digest('hex')));
      rs.on('error', reject);
    });
  }

  function closeWriteStream(ws, { destroy = false } = {}) {
    if (!ws || ws.closed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (err && !destroy) reject(err);
        else resolve();
      };
      ws.once('close', () => done());
      ws.once('error', (err) => done(err));
      if (destroy) ws.destroy();
      else ws.end();
    });
  }

  function formatInstallerFailure(code, stderrText = '') {
    const clean = String(stderrText || '').replace(/\r?\n+/g, ' ').trim();
    if (/canceled by the user|已取消|操作已被用户取消|error\s*1223/i.test(clean)) {
      return '已取消管理员授权，安装未启动';
    }
    if (/being used by another process|另一个程序正在使用此文件/i.test(clean)) {
      return '安装包正被旧进程占用，请强制重启服务后重试';
    }
    return clean ? `安装程序退出码 ${code}：${clean.slice(0, 180)}` : `安装程序退出码 ${code}`;
  }

  function runDockerCmd(dockerBin, args, { timeoutMs = 600000, onData = null } = {}) {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = (code, errMsg = '') => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok: code === 0 && !errMsg, code, stdout: stdout.trim(), stderr: (errMsg || stderr).trim() });
      };
      let proc;
      try {
        proc = spawnImpl(dockerBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        finish(-1, e?.message || String(e));
        return;
      }
      const timer = setTimeout(() => {
        try { proc.kill(); } catch { /* ignore */ }
        finish(-1, 'Docker 命令执行超时');
      }, timeoutMs);
      proc.stdout?.on?.('data', (c) => {
        const s = String(c);
        if (stdout.length < 8192) stdout += s;
        onData?.(s);
      });
      proc.stderr?.on?.('data', (c) => {
        const s = String(c);
        if (stderr.length < 8192) stderr += s;
        onData?.(s);
      });
      proc.on('error', (e) => finish(-1, e?.message || String(e)));
      proc.on('exit', (code) => finish(Number(code ?? -1)));
    });
  }

  async function startDockerLocalInstall() {
    if (installJob?.running) return getInstallProgress();
    const dockerBin = findDockerExeImpl(platform);
    if (!dockerBin) {
      throw Object.assign(
        new Error(platform === 'darwin'
          ? '未检测到 Docker / OrbStack，请先安装并启动 OrbStack 或 Docker Desktop 后再一键部署 OnlyOffice'
          : '未检测到 Docker，请先安装并启动 Docker 后再一键部署 OnlyOffice'),
        { statusCode: 400 },
      );
    }
    const infoRes = await runDockerCmd(dockerBin, ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 8000 });
    if (!infoRes.ok) {
      throw Object.assign(
        new Error(platform === 'darwin'
          ? '检测到 Docker 但引擎未运行，请先打开 OrbStack 或 Docker Desktop 后重试'
          : `Docker 服务未就绪：${infoRes.stderr || '请先启动 Docker 守护进程'}`),
        { statusCode: 400 },
      );
    }

    const dockerPort = Math.max(1024, Math.min(65535, Number(process.env.AGY_OFFICE_DOCKER_PORT || 8088) || 8088));
    const serverUrl = `http://127.0.0.1:${dockerPort}`;
    const jwtSecret = getConfig().jwtSecret || crypto.randomBytes(24).toString('hex');
    const containerName = 'kim-os-onlyoffice';
    const imageName = String(process.env.AGY_OFFICE_DOCKER_IMAGE || 'onlyoffice/documentserver').trim() || 'onlyoffice/documentserver';

    installJob = { running: true, stage: 'downloading', percent: 10, bytes: 0, total: 100, error: '', mode: 'docker' };
    (async () => {
      try {
        let pullTicks = 0;
        const pullRes = await runDockerCmd(dockerBin, ['pull', imageName], {
          timeoutMs: 15 * 60 * 1000,
          onData: () => {
            pullTicks += 1;
            if (installJob) installJob.percent = Math.min(72, 12 + Math.floor(pullTicks / 2));
          },
        });
        if (!pullRes.ok) {
          throw new Error(`拉取 OnlyOffice 镜像失败：${(pullRes.stderr || pullRes.stdout || '请检查网络或 Docker 镜像源').slice(0, 220)}`);
        }

        installJob.stage = 'installing';
        installJob.percent = 78;
        await runDockerCmd(dockerBin, ['rm', '-f', containerName], { timeoutMs: 15000 });

        const runArgs = [
          'run', '-d',
          '--name', containerName,
          '--restart', 'unless-stopped',
          '-p', `127.0.0.1:${dockerPort}:80`,
          '-e', 'JWT_ENABLED=true',
          '-e', `JWT_SECRET=${jwtSecret}`,
          '-e', 'ALLOW_PRIVATE_IP_ADDRESS=true',
          '-e', 'ALLOW_META_IP_ADDRESS=false',
          '--add-host=host.docker.internal:host-gateway',
          imageName,
        ];
        const runRes = await runDockerCmd(dockerBin, runArgs, { timeoutMs: 30000 });
        if (!runRes.ok) {
          throw new Error(`启动 OnlyOffice 容器失败：${(runRes.stderr || runRes.stdout || `端口 ${dockerPort} 可能被占用`).slice(0, 220)}`);
        }

        installJob.stage = 'configuring';
        installJob.percent = 88;
        updateConfig({ serverUrl, jwtSecret });

        let ready = false;
        for (let i = 0; i < 45; i += 1) {
          const probe = await probeServer(serverUrl);
          if (probe.ok) {
            ready = true;
            break;
          }
          installJob.percent = Math.min(98, 88 + Math.floor(i / 4));
          await new Promise((r) => setTimeout(r, 2000));
        }
        if (!ready) {
          throw new Error(`OnlyOffice 容器已启动，但 ${serverUrl} 在 90 秒内尚未就绪；请稍候点「重新检测」`);
        }

        installJob.running = false;
        installJob.stage = 'done';
        installJob.percent = 100;
        log('[office:docker] OnlyOffice container ready at', serverUrl);
      } catch (e) {
        installJob.running = false;
        installJob.stage = 'error';
        installJob.error = e?.message || String(e);
        log('[office:docker] deploy failed:', installJob.error);
      }
    })();
    return getInstallProgress();
  }

  async function startLocalInstall() {
    if (platform !== 'win32') {
      return startDockerLocalInstall();
    }
    if (installJob?.running) return getInstallProgress();
    fs.mkdirSync(cacheDir, { recursive: true });
    const installerPath = path.join(cacheDir, 'onlyoffice-documentserver.exe');
    installJob = { running: true, stage: 'downloading', percent: 0, bytes: 0, total: installerMeta.bytes, error: '', installerPath };
    (async () => {
      try {
        let needDownload = true;
        if (fs.existsSync(installerPath)) {
          const hash = await hashFileSha256(installerPath);
          if (hash === installerMeta.sha256) needDownload = false;
        }
        if (needDownload) {
          // 仅对响应头设 20s 超时；917MB 安装包后台慢速下载不能被套用总时长超时
          const fetchInstaller = async (url, headers = {}) => {
            const ctrl = new AbortController();
            const headerTimer = setTimeout(() => ctrl.abort(), 20000);
            try {
              return await fetchImpl(url, { headers, signal: ctrl.signal });
            } finally {
              clearTimeout(headerTimer);
            }
          };
          const tmp = `${installerPath}.part`;
          let offset = 0;
          try {
            if (fs.existsSync(tmp)) {
              const sz = fs.statSync(tmp).size;
              if (sz > 0 && sz < installerMeta.bytes) offset = sz;
              else if (sz >= installerMeta.bytes) await fs.promises.rm(tmp, { force: true });
            }
          } catch { offset = 0; }

          let res = await fetchInstaller(installerMeta.url, offset > 0 ? { Range: `bytes=${offset}-` } : {}).catch(() => null);
          if (!res?.ok || !res.body) {
            offset = 0;
            res = await fetchInstaller(installerMeta.fallbackUrl);
          }
          if (!res.ok || !res.body) throw new Error(`安装包下载失败 (${res.status})`);
          const resumed = offset > 0 && res.status === 206;
          if (!resumed) offset = 0;
          const total = (Number(res.headers.get('content-length')) || (installerMeta.bytes - offset)) + offset;
          installJob.total = total;
          const hash = crypto.createHash('sha256');
          if (resumed) {
            await new Promise((resolve, reject) => {
              const rs = fs.createReadStream(tmp);
              rs.on('data', (c) => hash.update(c));
              rs.on('end', resolve);
              rs.on('error', reject);
            });
          }
          installJob.bytes = offset;
          installJob.percent = Math.min(99, Math.round((offset / total) * 100));
          const out = fs.createWriteStream(tmp, { flags: resumed ? 'a' : 'w' });
          let received = offset;
          const it = res.body[Symbol.asyncIterator]();
          try {
            while (true) {
              const { value, done } = await new Promise((resolve, reject) => {
                const stallTimer = setTimeout(() => reject(new Error('安装包下载中断（60 秒无新数据）')), 60000);
                it.next().then(
                  (v) => { clearTimeout(stallTimer); resolve(v); },
                  (e) => { clearTimeout(stallTimer); reject(e); },
                );
              });
              if (done) break;
              const buf = Buffer.from(value);
              hash.update(buf);
              received += buf.length;
              installJob.bytes = received;
              installJob.percent = Math.min(99, Math.round((received / total) * 100));
              if (!out.write(buf)) await new Promise((r) => out.once('drain', r));
            }
            // 必须等待 close（而非仅 finish），确保 Windows 释放写句柄后再重命名并执行
            await closeWriteStream(out);
          } catch (e) {
            try { await it.return?.(); } catch { /* ignore */ }
            await closeWriteStream(out, { destroy: true }).catch(() => {});
            throw e;
          }
          if (hash.digest('hex') !== installerMeta.sha256) {
            await fs.promises.rm(tmp, { force: true });
            throw new Error('安装包 SHA256 校验失败，已删除损坏文件');
          }
          await fs.promises.rename(tmp, installerPath);
        }
        installJob.stage = 'installing';
        installJob.percent = 100;
        // Launch official setup wizard elevated; it auto-installs PostgreSQL/RabbitMQ/nginx services
        const psQuotedPath = `'${String(installerPath).replace(/'/g, "''")}'`;
        const psScript = [
          '$ErrorActionPreference = "Stop"',
          'try {',
          `  $p = Start-Process -FilePath ${psQuotedPath} -Verb RunAs -Wait -PassThru`,
          '  if ($null -eq $p) { exit 1 }',
          '  exit $p.ExitCode',
          '} catch {',
          '  [Console]::Error.WriteLine($_.Exception.Message)',
          '  exit 1',
          '}',
        ].join('; ');
        const ps = spawnImpl('powershell.exe', [
          '-NoProfile', '-Command',
          psScript,
        ], { windowsHide: true });
        let psStderr = '';
        ps.stderr?.on?.('data', (chunk) => {
          if (psStderr.length < 4096) psStderr += String(chunk);
        });
        await new Promise((resolve, reject) => {
          ps.on('error', reject);
          ps.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(formatInstallerFailure(code, psStderr)))));
        });
        installJob.stage = 'configuring';
        await new Promise((r) => setTimeout(r, 3000));
        syncLocalServerConfig({ restartServices: true });
        installJob.running = false;
        installJob.stage = 'done';
      } catch (e) {
        installJob.running = false;
        installJob.stage = 'error';
        installJob.error = e?.message || String(e);
        log('[office] install failed', installJob.error);
      }
    })();
    return getInstallProgress();
  }

  return {
    getConfig,
    updateConfig,
    resolveSaveDir,
    createDocument,
    saveAsDocument,
    createFolder,
    listDocuments,
    probeServer,
    buildEditorConfig,
    createFileToken,
    verifyFileToken,
    handleSaveCallback,
    forceSave,
    applyBatchOperations,
    syncLocalServerConfig,
    ensureLocalAutoConfigured,
    getInstallProgress,
    startLocalInstall,
    getStatus() {
      const cfg = getConfig();
      return {
        configured: Boolean(cfg.serverUrl),
        defaultSaveDir: resolveSaveDir(''),
        installRunning: Boolean(installJob?.running),
      };
    },
  };
}
