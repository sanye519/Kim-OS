import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHttpRouter } from './http-router.mjs';
import { json, readBody } from './proxy-http.mjs';
import { writeFileAtomicSync } from './session-store.mjs';
import { ensureWorkspaceAgentsMd } from './keystore-settings.mjs';

import {
  MAX_UPLOAD_BYTES,
  IMAGE_EXT_RE,
  createSensitivePathChecker,
  sanitizeAttachmentName,
  guessMimeFromName,
  classifyAttachmentKind,
  peekZipEntriesFromFile,
  inspectSavedAttachment,
  readWindowsClipboardFiles,
  formatAttachmentBytes,
  isInsideRootPath,
  parseLocalPathInput,
  canonicalLocalPath,
  buildSafeFileHeaders,
  serveFileWithRange,
} from './fs-attachment-utils.mjs';

export {
  MAX_UPLOAD_BYTES,
  IMAGE_EXT_RE,
  createSensitivePathChecker,
  guessMimeFromName,
  classifyAttachmentKind,
  peekZipEntriesFromFile,
  inspectSavedAttachment,
  formatAttachmentBytes,
  isInsideRootPath,
  parseLocalPathInput,
  canonicalLocalPath,
  serveFileWithRange,
};

export function createFsAttachmentRoutes({
  DATA_DIR,
  UPLOADS_DIR,
  validCwd,
  log,
  settings,
  saveSettings,
  publicSettings,
  panelSessions,
  isLoopbackReq,
  buildAttachmentPreviewData,
  updateAttachmentContent,
  readZipEntryBuffer,
  previewZipEntry,
}) {
  function collectAllowedWorkspaceRoots() {
    const fallback = path.resolve(validCwd(settings.cwd) ? settings.cwd : os.homedir());
    const roots = new Set([fallback]);
    for (const w of (settings.workspaces || [])) {
      if (w && validCwd(w)) roots.add(path.resolve(w));
    }
    for (const a of (settings.archivedWorkspaces || [])) {
      const w = typeof a === 'string' ? a : a?.cwd;
      if (w && validCwd(w)) roots.add(path.resolve(w));
    }
    for (const s of panelSessions.values()) {
      if (s?.cwd && validCwd(s.cwd)) roots.add(path.resolve(s.cwd));
      if (s?.worktree?.originCwd && validCwd(s.worktree.originCwd)) roots.add(path.resolve(s.worktree.originCwd));
      if (Array.isArray(s?.additionalDirs)) {
        for (const d of s.additionalDirs) {
          if (d && validCwd(d)) roots.add(path.resolve(d));
        }
      }
    }
    return { fallback, roots };
  }

  function resolveAllowedWorkspaceCwd(rawCwd) {
    const { fallback, roots } = collectAllowedWorkspaceRoots();
    if (!rawCwd) return fallback;
    const candidate = path.resolve(String(rawCwd));
    if (!validCwd(candidate)) return null;
    const candLow = candidate.toLowerCase();
    for (const r of roots) {
      const rLow = r.toLowerCase();
      if (candLow === rLow || candLow.startsWith(rLow + path.sep.toLowerCase())) {
        return candidate;
      }
    }
    const realCand = canonicalLocalPath(candidate) || candidate;
    for (const r of roots) {
      const realRoot = canonicalLocalPath(r) || path.resolve(r);
      if (isInsideRootPath(realCand, realRoot)) {
        return candidate;
      }
    }
    return null;
  }

  function isInsideAllowedWorkspace(realTarget) {
    const { roots } = collectAllowedWorkspaceRoots();
    for (const r of roots) {
      const realRoot = canonicalLocalPath(r) || path.resolve(r);
      if (isInsideRootPath(realTarget, realRoot)) return true;
    }
    return false;
  }

  function normalizeLocalFilePath(rawInput) {
    return canonicalLocalPath(parseLocalPathInput(rawInput));
  }

  // 唯一一份敏感名单：只接受 canonicalLocalPath 的结果（别名写法已被收敛为真实路径）
  const isSensitiveLocalPath = createSensitivePathChecker(DATA_DIR);

  // 工作区内相对文件 → 真实路径；越界、别名写法或命中敏感名单时返回 error
  function resolveWorkspaceFile(base, rel) {
    const realBase = canonicalLocalPath(base) || path.resolve(base);
    const target = canonicalLocalPath(path.resolve(base, String(rel || '')));
    if (!target || !isInsideRootPath(target, realBase)) return { error: '禁止越界访问' };
    if (isSensitiveLocalPath(target)) return { error: '禁止访问敏感凭据文件' };
    return { target };
  }

  function writeTextFileAtomic(realTarget, content) {
    const str = String(content);
    const bytes = Buffer.byteLength(str, 'utf8');
    if (bytes > 4 * 1024 * 1024) {
      const err = new Error('文本内容超过 4MB 编辑上限');
      err.statusCode = 413;
      throw err;
    }
    writeFileAtomicSync(realTarget, str);
    const st = fs.statSync(realTarget);
    return { size: st.size, mtimeMs: st.mtimeMs };
  }

  const WORKSPACE_SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.next', 'dist', '__pycache__', '.venv', 'venv']);

  // 附件路径解析（附件子路由共用）：解码文件名 → 落盘路径 → 校验不越界且存在
  function resolveAttachmentTarget(attId, rawFilePart, { requireFile = false } = {}) {
    let filePart = rawFilePart;
    try { filePart = decodeURIComponent(rawFilePart); } catch { /* ignore */ }
    const baseName = path.basename(filePart);
    const attDir = path.resolve(UPLOADS_DIR, attId);
    const uploadsRoot = path.resolve(UPLOADS_DIR) + path.sep;
    if (!attDir.startsWith(uploadsRoot)) return null;
    const directPath = path.resolve(attDir, baseName);
    if (directPath.startsWith(uploadsRoot) && fs.existsSync(directPath)) {
      if (requireFile && !fs.statSync(directPath).isFile()) return null;
      return { baseName, targetPath: directPath };
    }
    // 兼容旧附件 URL 编码或文件名归一化差异：若独立 attId 目录中仅存单个真实文件，直接回退定位该文件避免误报 404
    if (fs.existsSync(attDir) && fs.statSync(attDir).isDirectory()) {
      const files = fs.readdirSync(attDir, { withFileTypes: true }).filter((d) => d.isFile());
      if (files.length === 1) {
        const realName = files[0].name;
        const realPath = path.resolve(attDir, realName);
        if (realPath.startsWith(uploadsRoot)) return { baseName: realName, targetPath: realPath };
      }
    }
    return null;
  }

  const copyLocalPathsToUploads = async (rawPaths, maxCount = 20) => {
    const items = [];
    const warnings = [];
    const list = Array.isArray(rawPaths) ? rawPaths.slice(0, maxCount) : [];
    for (const rawItem of list) {
      const srcPath = normalizeLocalFilePath(rawItem);
      if (!srcPath || !fs.existsSync(srcPath)) continue;
      let st;
      try { st = fs.statSync(srcPath); } catch { continue; }
      if (st.isDirectory()) {
        if (isSensitiveLocalPath(srcPath)) continue;
        const dirName = path.basename(srcPath) || srcPath;
        let listing = '';
        try {
          const ents = fs.readdirSync(srcPath, { withFileTypes: true }).slice(0, 40);
          listing = ents.map((d) => `${d.isDirectory() ? '[目录] ' : ''}${d.name}`).join('\n');
        } catch { /* ignore */ }
        items.push({
          id: 'dir-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
          name: dirName,
          size: 0,
          mimeType: 'inode/directory',
          kind: 'folder',
          isImage: false,
          savedPath: srcPath,
          sourcePath: srcPath,
          content: listing ? `[文件夹目录预览]\n${listing}` : '',
        });
        continue;
      }
      if (!st.isFile()) continue;
      const fileName = path.basename(srcPath) || 'file';
      if (st.size > MAX_UPLOAD_BYTES) {
        warnings.push(`文件「${fileName}」超过 200MB 上限`);
        continue;
      }
      if (isSensitiveLocalPath(srcPath)) {
        warnings.push(`已跳过敏感文件「${fileName}」`);
        continue;
      }
      const safeName = sanitizeAttachmentName(fileName, 'file');
      const attId = 'att-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
      const attDir = path.join(UPLOADS_DIR, attId);
      try {
        fs.mkdirSync(attDir, { recursive: true });
        const savedPath = path.join(attDir, safeName);
        await fs.promises.copyFile(srcPath, savedPath);
        const att = inspectSavedAttachment({
          id: attId,
          name: safeName,
          mimeType: guessMimeFromName(safeName),
          savedPath,
          sourcePath: srcPath,
          includeImageData: st.size <= 20 * 1024 * 1024,
        });
        items.push(att);
      } catch (copyErr) {
        try { fs.rmSync(attDir, { recursive: true, force: true }); } catch { /* ignore */ }
        const locked = copyErr?.code === 'EBUSY' || copyErr?.code === 'EACCES' || copyErr?.code === 'EPERM';
        warnings.push(locked
          ? `文件「${fileName}」正被其他程序占用，请关闭或保存后再试`
          : `文件「${fileName}」读取失败：${copyErr?.message || '读取出错'}`);
      }
    }
    return { items, warnings };
  };

  const router = createHttpRouter({
    prefix: '/api/',
    defaultErrorStatus: 500,
    onError: (res, err, code) => {
      json(res, Number(err?.statusCode) || code, { error: err?.message || '操作失败' });
    },
  });

  async function uploadAttachmentStream({ req, res }) {
    const rawNameHeader = String(req.headers['x-file-name'] || '').trim();
    let decodedName = 'file';
    try { decodedName = decodeURIComponent(rawNameHeader || 'file'); } catch { decodedName = rawNameHeader || 'file'; }
    const safeName = sanitizeAttachmentName(decodedName, 'file');
    const reqMime = String(req.headers['x-file-mime'] || req.headers['content-type'] || '').split(';')[0].trim();
    const attId = 'att-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
    const attDir = path.join(UPLOADS_DIR, attId);
    fs.mkdirSync(attDir, { recursive: true });
    const savedPath = path.join(attDir, safeName);
    try {
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(savedPath);
        let total = 0;
        let failed = false;
        const fail = (err) => {
          if (failed) return;
          failed = true;
          try { ws.destroy(); } catch { /* ignore */ }
          try { fs.rmSync(attDir, { recursive: true, force: true }); } catch { /* ignore */ }
          reject(err);
        };
        req.on('data', (chunk) => {
          if (failed) return;
          total += chunk.length;
          if (total > MAX_UPLOAD_BYTES) {
            req.pause();
            const err = new Error('单个文件超过 200MB 上限');
            err.statusCode = 413;
            fail(err);
            return;
          }
          if (!ws.write(chunk)) {
            req.pause();
            ws.once('drain', () => req.resume());
          }
        });
        req.on('end', () => {
          if (!failed) ws.end();
        });
        req.on('error', fail);
        ws.on('error', fail);
        ws.on('finish', () => { if (!failed) resolve(); });
      });
      const attachment = inspectSavedAttachment({
        id: attId,
        name: safeName,
        mimeType: reqMime || guessMimeFromName(safeName),
        savedPath,
        includeImageData: false,
      });
      return json(res, 200, { ok: true, attachment });
    } catch (e) {
      const code = Number(e?.statusCode) || 400;
      res.setHeader?.('connection', 'close');
      return json(res, code, { error: e?.message || '上传失败' });
    }
  }

  const ATT_ID_RE = '([a-zA-Z0-9_-]{4,64})';

  router
    // ── 真实文件附件上传（支持图片、压缩包、文档、代码等任意文件，最大 200MB） ──
    .post('/api/attachments/upload', uploadAttachmentStream)
    // 注意正则顺序：具体后缀路由必须先于 /api/attachments/:id/:name 兜底匹配
    .on('PUT', new RegExp(`^/api/attachments/${ATT_ID_RE}/(.+)/content$`), async ({ req, res, match }) => {
      const [, attId, rawFilePart] = match;
      const target = resolveAttachmentTarget(attId, rawFilePart, { requireFile: true });
      if (!target) return json(res, 404, { error: '附件不存在' });
      const { baseName, targetPath } = target;
      try {
        const body = await readBody(req);
        await updateAttachmentContent(attId, targetPath, baseName, body);
        const attachment = inspectSavedAttachment({
          id: attId,
          name: baseName,
          mimeType: guessMimeFromName(baseName),
          savedPath: targetPath,
          includeImageData: false,
        });
        return json(res, 200, { ok: true, savedAt: Date.now(), attachment });
      } catch (e) {
        return json(res, 400, { ok: false, error: e?.message || '保存附件失败' });
      }
    })
    .get(new RegExp(`^/api/attachments/${ATT_ID_RE}/(.+)/zip-entry$`), async ({ res, url, match }) => {
      const [, attId, rawFilePart] = match;
      const target = resolveAttachmentTarget(attId, rawFilePart);
      if (!target) return json(res, 404, { error: '附件不存在' });
      const { baseName, targetPath } = target;
      const entry = String(url.searchParams.get('entry') || '').trim();
      if (!entry) return json(res, 400, { error: '缺少压缩包内文件路径' });
      try {
        const rawUrl = `/api/attachments/${attId}/${encodeURIComponent(baseName)}/zip-raw?entry=${encodeURIComponent(entry)}`;
        const data = await previewZipEntry(targetPath, entry, rawUrl);
        return json(res, 200, data);
      } catch (e) {
        return json(res, e?.statusCode || 500, { error: e?.message || '解析压缩包条目失败' });
      }
    })
    .get(new RegExp(`^/api/attachments/${ATT_ID_RE}/(.+)/zip-raw$`), async ({ res, url, match }) => {
      const [, attId, rawFilePart] = match;
      const target = resolveAttachmentTarget(attId, rawFilePart);
      if (!target) return json(res, 404, { error: '附件不存在' });
      const { targetPath } = target;
      const entry = String(url.searchParams.get('entry') || '').trim();
      if (!entry) return json(res, 400, { error: '缺少压缩包内文件路径' });
      try {
        const fileObj = await readZipEntryBuffer(targetPath, entry);
        const forceDownload = url.searchParams.get('download') === '1';
        res.writeHead(200, buildSafeFileHeaders(fileObj.mimeType, fileObj.buffer.length, fileObj.name, {
          forceDownload,
          cacheControl: 'private, max-age=300',
        }));
        res.end(fileObj.buffer);
        return true;
      } catch (e) {
        return json(res, e?.statusCode || 500, { error: e?.message || '读取压缩包条目失败' });
      }
    })
    .get(new RegExp(`^/api/attachments/${ATT_ID_RE}/(.+)/preview$`), async ({ res, match }) => {
      const [, attId, rawFilePart] = match;
      const target = resolveAttachmentTarget(attId, rawFilePart);
      if (!target) return json(res, 404, { error: '附件不存在' });
      const { baseName, targetPath } = target;
      try {
        const urlPath = `/api/attachments/${attId}/${encodeURIComponent(baseName)}`;
        const data = await buildAttachmentPreviewData(targetPath, baseName, urlPath, {
          zipEntryApiUrl: `${urlPath}/zip-entry?entry=`,
          zipRawApiUrl: `${urlPath}/zip-raw?entry=`,
        });
        return json(res, 200, data);
      } catch (e) {
        return json(res, 500, { error: e?.message || '解析预览失败' });
      }
    })
    .get(new RegExp(`^/api/attachments/${ATT_ID_RE}/(.+)$`), ({ req, res, match }) => {
      const [, attId, rawFilePart] = match;
      const target = resolveAttachmentTarget(attId, rawFilePart);
      if (!target) return json(res, 404, { error: '附件不存在' });
      const { baseName, targetPath } = target;
      try {
        if (!serveFileWithRange(req, res, targetPath, baseName, { cacheControl: 'private, max-age=31536000' })) {
          return json(res, 404, { error: '附件不存在' });
        }
      } catch {
        json(res, 500, { error: '读取附件失败' });
      }
      return true;
    })
    // ── 从宿主路径直接附加文件（供内置反重力文件弹窗调用，受网关鉴权与敏感文件名单保护） ──
    .jsonPost('/api/attachments/from-local', async ({ res, body: reqBody }) => {
      try {
        const rawPaths = Array.isArray(reqBody?.paths)
          ? reqBody.paths.map((x) => String(x || '').trim()).filter(Boolean)
          : [];
        if (!rawPaths.length) {
          return json(res, 400, { error: '请选择要附加的文件' });
        }
        const { items, warnings } = await copyLocalPathsToUploads(rawPaths, 30);
        return json(res, 200, { ok: true, files: items, ...(warnings.length ? { warnings } : {}) });
      } catch (e) {
        return json(res, 500, { error: e?.message || '附加本地文件失败' });
      }
    }, { silentBody: true })
    // ── 读取本机 Windows 剪贴板复制的文件 / 图片 / 压缩包 / 文件夹 ──
    .jsonPost('/api/clipboard/files', async ({ req, res, body: reqBody }) => {
      if (!isLoopbackReq(req)) {
        return json(res, 403, { error: '仅本机访问允许读取系统剪贴板文件' });
      }
      try {
        let rawPaths = await readWindowsClipboardFiles();
        if (!rawPaths.length && Array.isArray(reqBody?.paths)) {
          rawPaths = reqBody.paths
            .map((x) => String(x || '').trim())
            .filter(Boolean)
            .slice(0, 20);
        }
        const { items, warnings } = await copyLocalPathsToUploads(rawPaths, 20);
        return json(res, 200, { ok: true, files: items, ...(warnings.length ? { warnings } : {}) });
      } catch (e) {
        return json(res, 500, { error: e?.message || '读取剪贴板文件失败' });
      }
    }, { silentBody: true });

  let drivesCache = null;
  let drivesCacheAt = 0;

  function resolveReadableLocalFile(res, rawPath, missingMsg = '缺少有效文件路径', denyMsg = '禁止读取敏感凭据文件') {
    const realTarget = normalizeLocalFilePath(rawPath);
    if (!realTarget) { json(res, 400, { error: missingMsg }); return null; }
    if (!fs.existsSync(realTarget) || !fs.statSync(realTarget).isFile()) { json(res, 404, { error: '文件不存在或已移动' }); return null; }
    if (isSensitiveLocalPath(realTarget)) { json(res, 403, { error: denyMsg }); return null; }
    return realTarget;
  }

  async function serveLocalZip({ res, url, isEntry }) {
    const realTarget = resolveReadableLocalFile(res, url.searchParams.get('path'), '缺少文件路径');
    if (!realTarget) return true;
    const entry = String(url.searchParams.get('entry') || '').trim();
    if (!entry) return json(res, 400, { error: '缺少压缩包内文件路径' });
    try {
      if (isEntry) {
        const rawUrl = `/api/fs/local-zip-raw?path=${encodeURIComponent(realTarget)}&entry=${encodeURIComponent(entry)}`;
        const data = await previewZipEntry(realTarget, entry, rawUrl);
        return json(res, 200, data);
      }
      const fileObj = await readZipEntryBuffer(realTarget, entry);
      const forceDownload = url.searchParams.get('download') === '1';
      res.writeHead(200, buildSafeFileHeaders(fileObj.mimeType, fileObj.buffer.length, fileObj.name, {
        forceDownload,
        cacheControl: 'private, max-age=300',
      }));
      res.end(fileObj.buffer);
      return true;
    } catch (e) {
      return json(res, e?.statusCode || 500, { error: e?.message || '读取压缩包条目失败' });
    }
  }

  router
    // ── 目录与文件浏览（供反重力内置文件选择弹窗使用，受网关鉴权与敏感文件名单保护） ──
    .jsonGet('/api/fs/browse', async ({ res, url }) => {
      const homeDir = os.homedir();
      const resolveKnownDir = (candidates) => {
        for (const rel of candidates) {
          const full = path.join(homeDir, rel);
          try {
            if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
              return canonicalLocalPath(full) || path.resolve(full);
            }
          } catch { /* ignore */ }
        }
        return '';
      };
      const desktopDir = resolveKnownDir(['Desktop', path.join('OneDrive', 'Desktop')]);
      const downloadsDir = resolveKnownDir(['Downloads', path.join('OneDrive', 'Downloads')]);
      const documentsDir = resolveKnownDir(['Documents', path.join('OneDrive', 'Documents')]);
      const picturesDir = resolveKnownDir(['Pictures', path.join('OneDrive', 'Pictures')]);
      const canonicalHome = canonicalLocalPath(homeDir) || path.resolve(homeDir);
      const defaultPath = desktopDir || canonicalHome;

      const rawReqPath = String(url.searchParams.get('path') || '').trim();
      let target = defaultPath;
      if (rawReqPath && rawReqPath !== '__recent_screenshots__') {
        const normalized = canonicalLocalPath(rawReqPath);
        if (!normalized) return json(res, 400, { error: '不支持的路径写法' });
        if (!validCwd(normalized)) {
          // 记忆的上次目录可能已被移动或删除，允许带 fallback=1 时平滑回落到桌面
          if (url.searchParams.get('fallback') === '1') {
            target = defaultPath;
          } else {
            return json(res, 404, { error: '目录不存在或已移动' });
          }
        } else {
          target = normalized;
        }
      }

      const showHidden = url.searchParams.get('showHidden') === '1';
      const SYSTEM_JUNK = new Set([
        'desktop.ini', 'thumbs.db', '.ds_store', '.localized', 'ntuser.dat', 'ntuser.ini', 'ntuser.pol',
        'bootmgr', 'bootnxt', 'pagefile.sys', 'hiberfil.sys', 'swapfile.sys',
        'dumpstack.log.tmp', 'system volume information', 'recovery', 'config.msi',
      ]);

      const entries = [];
      let total = 0;
      let truncated = false;
      try {
        const dirents = await fs.promises.readdir(target, { withFileTypes: true });
        const maxEntries = 2000;
        const candidates = [];
        for (const ent of dirents) {
          const name = ent.name;
          if (!name) continue;
          const lower = name.toLowerCase();
          if (!showHidden) {
            if (name.startsWith('.') || name.startsWith('$') || SYSTEM_JUNK.has(lower) || lower.startsWith('ntuser.dat')) {
              continue;
            }
          }
          const full = path.join(target, name);
          const realFull = ent.isSymbolicLink() ? (canonicalLocalPath(full) || full) : full;
          if (!realFull || isSensitiveLocalPath(realFull)) continue;
          candidates.push({ name, realFull });
        }
        const BATCH_SIZE = 32;
        for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
          const slice = candidates.slice(i, i + BATCH_SIZE);
          const stats = await Promise.all(slice.map(async (c) => {
            try {
              const st = await fs.promises.stat(c.realFull);
              return { ...c, st };
            } catch {
              return null;
            }
          }));
          for (const item of stats) {
            if (!item) continue;
            const { name, realFull, st } = item;
            const isDir = st.isDirectory();
            if (!isDir && !st.isFile()) continue;
            total++;
            if (entries.length >= maxEntries) {
              truncated = true;
              continue;
            }
            const ext = isDir ? '' : path.extname(name).toLowerCase();
            const mime = isDir ? 'inode/directory' : guessMimeFromName(name);
            const kind = isDir ? 'folder' : classifyAttachmentKind(name, mime);
            const isImage = !isDir && kind === 'image' && st.size > 0 && st.size <= 25 * 1024 * 1024;
            entries.push({
              name,
              path: realFull,
              dir: isDir,
              size: isDir ? 0 : Number(st.size || 0),
              mtimeMs: Number(st.mtimeMs || 0),
              ext,
              kind,
              isImage,
              ...(isImage ? { thumbUrl: `/api/fs/local-file?path=${encodeURIComponent(realFull)}&thumb=1` } : {}),
            });
          }
        }
      } catch (e) {
        return json(res, 403, { error: '无法读取目录: ' + (e?.message || '权限不足') });
      }

      entries.sort((a, b) => Number(b.dir) - Number(a.dir) || b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name, 'zh-CN'));

      const wsCwdRaw = String(url.searchParams.get('cwd') || '').trim();
      const wsCwd = wsCwdRaw ? resolveAllowedWorkspaceCwd(wsCwdRaw) : (settings.cwd && validCwd(settings.cwd) ? path.resolve(settings.cwd) : '');
      const places = [];
      const seenPlace = new Set();
      const pushPlace = (id, name, dirPath, icon) => {
        if (!dirPath) return;
        const key = dirPath.replace(/[\\/]+$/, '').toLowerCase();
        if (seenPlace.has(key)) return;
        seenPlace.add(key);
        places.push({ id, name, path: dirPath, icon });
      };
      if (wsCwd) pushPlace('workspace', '当前工作区', canonicalLocalPath(wsCwd) || wsCwd, 'workspace');
      if (desktopDir) pushPlace('desktop', '桌面', desktopDir, 'desktop');
      if (downloadsDir) pushPlace('downloads', '下载', downloadsDir, 'downloads');
      if (documentsDir) pushPlace('documents', '文档', documentsDir, 'documents');
      if (picturesDir) pushPlace('pictures', '图片', picturesDir, 'pictures');
      pushPlace('home', '主文件夹', canonicalHome, 'home');

      const knownLabels = new Map();
      const addLabel = (pStr, label) => {
        if (pStr) knownLabels.set(pStr.replace(/[\\/]+$/, '').toLowerCase(), label);
      };
      addLabel(desktopDir, '桌面');
      addLabel(downloadsDir, '下载');
      addLabel(documentsDir, '文档');
      addLabel(picturesDir, '图片');

      const breadcrumbs = [];
      const parsed = path.parse(target);
      const rootPath = parsed.root || path.sep;
      const rootLabel = process.platform === 'win32' ? rootPath.replace(/[\\/]+$/, '') : '/';
      breadcrumbs.push({ name: rootLabel, path: rootPath });
      const relFromRoot = target.slice(rootPath.length);
      const segs = relFromRoot.split(/[\\/]+/).filter(Boolean);
      let acc = rootPath;
      for (const seg of segs) {
        acc = path.join(acc, seg);
        const key = acc.replace(/[\\/]+$/, '').toLowerCase();
        breadcrumbs.push({ name: knownLabels.get(key) || seg, path: acc });
      }

      let drives = [];
      if (process.platform === 'win32') {
        const now = Date.now();
        if (!drivesCache || now - drivesCacheAt > 60000) {
          const letters = Array.from({ length: 24 }, (_, i) => String.fromCharCode(67 + i));
          const probeDrive = (letter) => new Promise((resolve) => {
            const root = `${letter}:\\`;
            let done = false;
            const finish = (val) => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              resolve(val);
            };
            const timer = setTimeout(() => finish(null), 350);
            fs.promises.access(root, fs.constants.R_OK)
              .then(() => finish({ name: `磁盘 ${letter}:`, short: `${letter}:`, path: root }))
              .catch(() => finish(null));
          });
          const checks = await Promise.all(letters.map(probeDrive));
          drivesCache = checks.filter(Boolean);
          drivesCacheAt = now;
        }
        drives = drivesCache;
      } else if (process.platform === 'darwin') {
        const now = Date.now();
        if (!drivesCache || now - drivesCacheAt > 30000) {
          const vols = [];
          try {
            const ents = await fs.promises.readdir('/Volumes', { withFileTypes: true });
            for (const ent of ents) {
              if (!ent.name || ent.name.startsWith('.')) continue;
              const vp = path.join('/Volumes', ent.name);
              try {
                const st = await fs.promises.stat(vp);
                if (st.isDirectory()) {
                  vols.push({ name: ent.name, short: ent.name.slice(0, 14), path: canonicalLocalPath(vp) || vp });
                }
              } catch { /* ignore unreadable volume */ }
            }
          } catch { /* ignore */ }
          drivesCache = vols;
          drivesCacheAt = now;
        }
        drives = drivesCache;
      }

      const parent = path.dirname(target);
      return {
        ok: true,
        path: target,
        parent: parent !== target ? parent : null,
        defaultPath,
        breadcrumbs,
        places,
        drives,
        entries,
        total,
        truncated,
      };
    })
    // ── 本地文件夹浏览 / 系统原生目录选择 / 新建项目目录（对齐 Kimi Code 项目管理） ──
    .jsonGet('/api/fs/dirs', ({ res, url }) => {
      const reqPath = url.searchParams.get('path');
      const fallback = settings.cwd && validCwd(settings.cwd) ? settings.cwd : os.homedir();
      const target = reqPath ? canonicalLocalPath(reqPath) : fallback;
      if (!target) return json(res, 400, { error: '不支持的路径写法' });
      if (!validCwd(target)) return json(res, 400, { error: '目录不存在: ' + target });
      let dirs = [];
      try {
        const entries = fs.readdirSync(target, { withFileTypes: true });
        dirs = entries
          .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
          .map((d) => ({ name: d.name, path: path.join(target, d.name) }))
          .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
          .slice(0, 120);
      } catch (e) {
        return json(res, 403, { error: '无法读取目录: ' + e.message });
      }
      const parent = path.dirname(target);
      return { path: target, parent: parent !== target ? parent : null, dirs };
    })
    .post('/api/workspaces/pick', async ({ req, res, body: b }) => {
      if (!isLoopbackReq(req)) return json(res, 403, { error: '仅本机桌面访问允许弹出系统文件夹选择框' });
      if (process.platform !== 'win32' && process.platform !== 'darwin') {
        return json(res, 400, { error: '当前系统暂不支持原生文件夹选择器，请直接浏览或输入目录路径' });
      }
      const initDir = b.initial && validCwd(String(b.initial)) ? String(b.initial) : (settings.cwd || os.homedir());
      const picked = await new Promise((resolve) => {
        let proc;
        if (process.platform === 'win32') {
          const psScript = [
            'Add-Type -AssemblyName System.Windows.Forms',
            '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
            "$d.Description = '选择要打开的项目文件夹'",
            '$d.ShowNewFolderButton = $true',
            'if ($env:AGY_PICK_INIT_DIR) { $d.SelectedPath = $env:AGY_PICK_INIT_DIR }',
            "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }",
          ].join('; ');
          proc = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
            windowsHide: false,
            env: { ...process.env, AGY_PICK_INIT_DIR: initDir },
          });
        } else {
          const appleScript = [
            'set initPath to system attribute "AGY_PICK_INIT_DIR"',
            'try',
            '  if initPath is not "" then',
            '    set pickedFolder to choose folder with prompt "选择要打开的项目文件夹" default location (POSIX file initPath)',
            '  else',
            '    set pickedFolder to choose folder with prompt "选择要打开的项目文件夹"',
            '  end if',
            '  return POSIX path of pickedFolder',
            'on error number -128',
            '  return ""',
            'end try',
          ].join('\n');
          proc = spawn('/usr/bin/osascript', ['-e', appleScript], {
            env: { ...process.env, AGY_PICK_INIT_DIR: initDir },
          });
        }
        let out = '';
        let done = false;
        const finishPick = (val) => {
          if (done) return;
          done = true;
          resolve(val);
        };
        const timer = setTimeout(() => { try { proc.kill(); } catch {} finishPick(''); }, 60000);
        proc.stdout.on('data', (c) => { out += c.toString('utf8'); });
        proc.on('close', () => { clearTimeout(timer); finishPick(out.trim()); });
        proc.on('error', () => { clearTimeout(timer); finishPick(''); });
      });
      if (!picked || !validCwd(picked)) return json(res, 200, { cancelled: true, path: '' });
      const resolved = path.resolve(picked);
      const normKey = resolved.replace(/[\\/]+$/, '').toLowerCase();
      if (!(settings.workspaces || []).some((w) => path.resolve(w).toLowerCase() === resolved.toLowerCase())) {
        settings.workspaces = [...(settings.workspaces || []), resolved];
      }
      const agentsMd = ensureWorkspaceAgentsMd(resolved, { log });
      settings.hiddenWorkspaces = (settings.hiddenWorkspaces || []).filter((h) => String(h).toLowerCase() !== normKey);
      settings.archivedWorkspaces = (settings.archivedWorkspaces || []).filter((a) => {
        const c = typeof a === 'string' ? a : a?.cwd;
        return c && path.resolve(String(c)).replace(/[\\/]+$/, '').toLowerCase() !== normKey;
      });
      saveSettings();
      return json(res, 200, { cancelled: false, path: resolved, agentsMdCreated: Boolean(agentsMd.created), settings: publicSettings() });
    }, { parseBody: true, silentBody: true })
    .jsonPost('/api/workspaces/create', ({ res, body: b }) => {
      const parentRaw = String(b.parentDir || '').trim() || (settings.cwd ? path.dirname(settings.cwd) : os.homedir());
      const nameRaw = String(b.name || '').trim();
      if (!nameRaw || nameRaw.length > 200 || /[<>:"/\\|?*\x00-\x1f]/.test(nameRaw) || nameRaw === '.' || nameRaw === '..') {
        return json(res, 400, { error: '请输入合法的项目文件夹名称' });
      }
      const parentDir = canonicalLocalPath(parentRaw);
      if (!parentDir || !validCwd(parentDir)) return json(res, 400, { error: '父目录不存在: ' + parentRaw });
      const nextDir = path.join(parentDir, nameRaw);
      // 只能新建：已存在的目录不得借“新建”被认领成工作区（打开已有目录请走系统选择框）
      try {
        fs.mkdirSync(nextDir);
      } catch (e) {
        if (e?.code === 'EEXIST') return json(res, 409, { error: '同名文件夹已存在，请换一个名称' });
        return json(res, 500, { error: '创建文件夹失败: ' + e.message });
      }
      const normKey = path.resolve(nextDir).replace(/[\\/]+$/, '').toLowerCase();
      if (!(settings.workspaces || []).some((w) => path.resolve(w).toLowerCase() === nextDir.toLowerCase())) {
        settings.workspaces = [...(settings.workspaces || []), nextDir];
      }
      const agentsMd = ensureWorkspaceAgentsMd(nextDir, { log });
      settings.hiddenWorkspaces = (settings.hiddenWorkspaces || []).filter((h) => String(h).toLowerCase() !== normKey);
      settings.archivedWorkspaces = (settings.archivedWorkspaces || []).filter((a) => {
        const c = typeof a === 'string' ? a : a?.cwd;
        return c && path.resolve(String(c)).replace(/[\\/]+$/, '').toLowerCase() !== normKey;
      });
      saveSettings();
      return { path: nextDir, agentsMdCreated: Boolean(agentsMd.created), settings: publicSettings() };
    })
    // ── 工作区文件树与读取 (严格受限在已注册工作区 cwd 内) ──
    .jsonGet('/api/fs/list', ({ res, url }) => {
      const base = resolveAllowedWorkspaceCwd(url.searchParams.get('cwd'));
      if (!base) return json(res, 403, { error: '禁止访问未注册工作区以外的目录' });
      let realBase = base;
      try { realBase = fs.realpathSync(base); } catch { /* ignore */ }
      const sub = String(url.searchParams.get('sub') || '').replace(/^[\\/]+/, '');
      const target = path.resolve(base, sub);
      if (!isInsideRootPath(target, base)) return json(res, 403, { error: '禁止越界访问' });
      let realTarget = target;
      try { realTarget = fs.realpathSync(target); } catch { return json(res, 404, { error: '目录不存在' }); }
      if (!isInsideRootPath(realTarget, realBase)) return json(res, 403, { error: '禁止越界访问符号链接' });
      const entries = fs.readdirSync(realTarget, { withFileTypes: true })
        .filter((e) => !WORKSPACE_SKIP_DIR_NAMES.has(e.name))
        .filter((e) => {
          if (!e.isSymbolicLink()) return true;
          try {
            const rp = fs.realpathSync(path.join(realTarget, e.name));
            return isInsideRootPath(rp, realBase);
          } catch {
            return false;
          }
        })
        .slice(0, 200)
        .map((e) => ({
          name: e.name,
          dir: e.isDirectory(),
          rel: path.relative(base, path.join(target, e.name)).replace(/\\/g, '/'),
        }))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
      return { cwd: base, sub: path.relative(base, target).replace(/\\/g, '/'), entries };
    })
    .jsonGet('/api/fs/read', ({ res, url }) => {
      const base = resolveAllowedWorkspaceCwd(url.searchParams.get('cwd'));
      if (!base) return json(res, 403, { error: '禁止访问未注册工作区以外的目录' });
      const file = String(url.searchParams.get('file') || '');
      const resolvedFile = resolveWorkspaceFile(base, file);
      if (resolvedFile.error) return json(res, 403, { error: resolvedFile.error });
      const realTarget = resolvedFile.target;
      if (!fs.existsSync(realTarget) || !fs.statSync(realTarget).isFile()) return json(res, 404, { error: '文件不存在' });
      const stat = fs.statSync(realTarget);
      const ext = path.extname(realTarget).toLowerCase();
      if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico'].includes(ext) && stat.size <= 4 * 1024 * 1024) {
        const mime = ext === '.svg' ? 'image/svg+xml'
          : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
          : ext === '.webp' ? 'image/webp'
          : ext === '.gif' ? 'image/gif'
          : ext === '.ico' ? 'image/x-icon'
          : 'image/png';
        const dataUrl = `data:${mime};base64,${fs.readFileSync(realTarget).toString('base64')}`;
        return { file, size: stat.size, isImage: true, dataUrl, content: '' };
      }
      const truncated = stat.size > 256 * 1024;
      let content;
      if (truncated) {
        // 大文件只读开头一段（按 UTF-8 最坏 3 字节/字符估算），不再整文件读进内存
        const head = Buffer.alloc(360000);
        const fd = fs.openSync(realTarget, 'r');
        let n = 0;
        try { n = fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
        content = head.subarray(0, n).toString('utf8').slice(0, 120000) + '\n\n... [文件较大，已截断]';
      } else {
        content = fs.readFileSync(realTarget, 'utf8');
      }
      const isMarkdown = /\.(md|markdown)$/i.test(realTarget);
      return { file, size: stat.size, mtimeMs: stat.mtimeMs, isImage: false, isMarkdown, truncated, content };
    })
    .on('PUT', '/api/fs/write', async ({ res, url, body: b }) => {
      const base = resolveAllowedWorkspaceCwd(b.cwd || url.searchParams.get('cwd'));
      if (!base) return json(res, 403, { error: '禁止写入未注册工作区以外的目录' });
      const file = String(b.file || '').trim();
      if (!file) return json(res, 400, { error: '缺少文件路径' });
      if (typeof b.content !== 'string') return json(res, 400, { error: '缺少文件内容' });
      const resolvedFile = resolveWorkspaceFile(base, file);
      if (resolvedFile.error) return json(res, 403, { error: resolvedFile.error });
      const realTarget = resolvedFile.target;
      if (!fs.existsSync(realTarget) || !fs.statSync(realTarget).isFile()) return json(res, 404, { error: '目标文件不存在' });
      const expectedMtimeMs = b.expectedMtimeMs !== undefined && b.expectedMtimeMs !== null && b.expectedMtimeMs !== ''
        ? Number(b.expectedMtimeMs)
        : NaN;
      if (b.force !== true && Number.isFinite(expectedMtimeMs)) {
        const curStat = fs.statSync(realTarget);
        if (Math.abs(curStat.mtimeMs - expectedMtimeMs) > 2) {
          return json(res, 409, {
            ok: false,
            conflict: true,
            error: '文件已被其他程序或 AI 修改，已暂停自动保存以防覆盖',
            currentMtimeMs: curStat.mtimeMs,
          });
        }
      }
      try {
        const saved = writeTextFileAtomic(realTarget, b.content);
        return json(res, 200, { ok: true, file, size: saved.size, mtimeMs: saved.mtimeMs });
      } catch (e) {
        return json(res, e?.statusCode || 500, { error: e?.message || '保存失败' });
      }
    }, { parseBody: true, silentBody: true })
    .jsonGet('/api/fs/tree', ({ res, url }) => {
      const base = resolveAllowedWorkspaceCwd(url.searchParams.get('cwd'));
      if (!base) return json(res, 403, { error: '禁止访问未注册工作区以外的目录' });
      let realBase = base;
      try { realBase = fs.realpathSync(base); } catch { /* ignore */ }
      const realDataDir = DATA_DIR ? (canonicalLocalPath(DATA_DIR) || path.resolve(DATA_DIR)) : '';
      const query = String(url.searchParams.get('q') || '').trim().toLowerCase();
      const maxEntries = query ? 500 : 3000;
      const maxScanned = query ? 40000 : 12000;
      const maxDepth = 8;
      const skipNames = WORKSPACE_SKIP_DIR_NAMES;
      const shouldSkipRuntimeDir = (realChild) => {
        if (isSensitiveLocalPath(realChild)) return true;
        if (realDataDir && isInsideRootPath(realChild, realDataDir)) {
          const relData = path.relative(realDataDir, realChild);
          if (/^(?:browser-profile|gemini-web-profile|sessions|gitee-sync|kimi-home|cache|uploads|attachments)(?:[\\/]|$)/i.test(relData)) {
            return true;
          }
        }
        return false;
      };

      const childrenByParent = new Map();
      const matchedNodes = [];
      const visitedDirs = new Set([realBase.toLowerCase()]);
      const queue = [{ dir: base, parentRel: '', depth: 0 }];
      let collected = 0;
      let scanned = 0;
      let truncated = false;

      // 广度优先扫描：确保顶层目录与根目录文件优先完整收录，不被单个深目录吃光配额
      while (queue.length && collected < maxEntries && scanned < maxScanned) {
        const cur = queue.shift();
        if (cur.depth > maxDepth) {
          truncated = true;
          continue;
        }
        let dirents = [];
        try { dirents = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch { continue; }
        dirents.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        for (const ent of dirents) {
          if (collected >= maxEntries || scanned >= maxScanned) {
            truncated = true;
            break;
          }
          if (skipNames.has(ent.name)) continue;
          const full = path.join(cur.dir, ent.name);
          let realChild = full;
          if (ent.isSymbolicLink() || ent.isDirectory()) {
            try {
              realChild = fs.realpathSync(full);
              if (!isInsideRootPath(realChild, realBase)) continue;
            } catch {
              continue;
            }
          }
          const isDir = ent.isDirectory();
          if (isDir && shouldSkipRuntimeDir(realChild)) continue;
          scanned += 1;
          const rel = path.relative(base, full).replace(/\\/g, '/');
          const node = { name: ent.name, rel, dir: isDir, depth: cur.depth };
          if (query) {
            if (rel.toLowerCase().includes(query) || ent.name.toLowerCase().includes(query)) {
              matchedNodes.push(node);
              collected += 1;
            }
          } else {
            let bucket = childrenByParent.get(cur.parentRel);
            if (!bucket) { bucket = []; childrenByParent.set(cur.parentRel, bucket); }
            bucket.push(node);
            collected += 1;
          }
          if (isDir) {
            if (cur.depth < maxDepth) {
              const key = realChild.toLowerCase();
              if (!visitedDirs.has(key)) {
                visitedDirs.add(key);
                queue.push({ dir: full, parentRel: rel, depth: cur.depth + 1 });
              }
            } else {
              truncated = true;
            }
          }
        }
      }
      if (queue.length && (collected >= maxEntries || scanned >= maxScanned)) truncated = true;

      if (query) return { cwd: base, nodes: matchedNodes, truncated };
      // 按前端扁平树渲染需要的深度优先前序输出（同层目录在前、按名称排序）
      const nodes = [];
      const emitPreOrder = (parentRel) => {
        const list = childrenByParent.get(parentRel);
        if (!list) return;
        for (const item of list) {
          nodes.push(item);
          if (item.dir) emitPreOrder(item.rel);
        }
      };
      emitPreOrder('');
      return { cwd: base, nodes, truncated };
    })
    .jsonGet('/api/fs/local-preview', async ({ res, url }) => {
      const realTarget = resolveReadableLocalFile(res, url.searchParams.get('path'));
      if (!realTarget) return true;
      try {
        const baseName = path.basename(realTarget);
        const rawUrl = `/api/fs/local-file?path=${encodeURIComponent(realTarget)}`;
        const data = await buildAttachmentPreviewData(realTarget, baseName, rawUrl, {
          zipEntryApiUrl: `/api/fs/local-zip-entry?path=${encodeURIComponent(realTarget)}&entry=`,
          zipRawApiUrl: `/api/fs/local-zip-raw?path=${encodeURIComponent(realTarget)}&entry=`,
        });
        return json(res, 200, data);
      } catch (e) {
        return json(res, 500, { error: e?.message || '解析预览失败' });
      }
    })
    .get('/api/fs/local-zip-entry', (ctx) => serveLocalZip({ ...ctx, isEntry: true }))
    .get('/api/fs/local-zip-raw', (ctx) => serveLocalZip({ ...ctx, isEntry: false }))
    .on('PUT', '/api/fs/local-content', async ({ req, res, url, body: b }) => {
      const realTarget = resolveReadableLocalFile(res, b.path || url.searchParams.get('path'), '缺少文件路径', '禁止修改敏感凭据文件');
      if (!realTarget) return true;
      if (!isLoopbackReq(req) && !isInsideAllowedWorkspace(realTarget)) {
        return json(res, 403, { error: '仅本机访问允许修改工作区以外的本地文件' });
      }
      const structuredEdit = b.kind && b.kind !== 'text';
      if (!structuredEdit && typeof b.content !== 'string') return json(res, 400, { error: '缺少文件内容' });
      const expectedMtimeMs = b.expectedMtimeMs !== undefined && b.expectedMtimeMs !== null && b.expectedMtimeMs !== ''
        ? Number(b.expectedMtimeMs)
        : NaN;
      if (b.force !== true && Number.isFinite(expectedMtimeMs)) {
        const curStat = fs.statSync(realTarget);
        if (Math.abs(curStat.mtimeMs - expectedMtimeMs) > 2) {
          return json(res, 409, {
            ok: false,
            conflict: true,
            error: '文件已被其他程序或 AI 修改，已暂停自动保存以防覆盖',
            currentMtimeMs: curStat.mtimeMs,
          });
        }
      }
      try {
        const baseName = path.basename(realTarget);
        let saved;
        if (structuredEdit) {
          // 表格单元格 / Word 段落：按结构改写，绝不能把文本内容直接覆盖到二进制文档上
          await updateAttachmentContent('local:' + realTarget, realTarget, baseName, b);
          saved = fs.statSync(realTarget);
        } else {
          if (/\.(xlsx|xlsm|docx)$/i.test(baseName)) {
            return json(res, 400, { error: '文件类型与保存内容不匹配' });
          }
          saved = writeTextFileAtomic(realTarget, b.content);
        }
        const rawUrl = `/api/fs/local-file?path=${encodeURIComponent(realTarget)}`;
        const data = await buildAttachmentPreviewData(realTarget, baseName, rawUrl);
        return json(res, 200, { ok: true, size: saved.size, mtimeMs: saved.mtimeMs, data });
      } catch (e) {
        return json(res, e?.statusCode || 500, { error: e?.message || '保存失败' });
      }
    }, { parseBody: true, silentBody: true })
    .get('/api/fs/local-file', ({ req, res, url }) => {
      const realTarget = resolveReadableLocalFile(res, url.searchParams.get('path'));
      if (!realTarget) return true;
      try {
        const baseName = path.basename(realTarget);
        const isThumb = url.searchParams.get('thumb') === '1';
        if (!serveFileWithRange(req, res, realTarget, baseName, {
          ...(isThumb ? { cacheControl: 'private, max-age=120' } : {}),
        })) {
          return json(res, 404, { error: '文件不存在' });
        }
      } catch {
        json(res, 500, { error: '读取文件失败' });
      }
      return true;
    })
    .jsonPost('/api/fs/open', async ({ req, res, body: b }) => {
      if (!isLoopbackReq(req)) {
        return json(res, 403, { error: '仅本机访问允许直接打开本地文件' });
      }
      const rawPath = parseLocalPathInput(b.path);
      if (!rawPath) return json(res, 400, { error: '缺少文件路径' });
      const target = path.resolve(rawPath);
      if (!fs.existsSync(target)) {
        return json(res, 404, { error: '本机文件不存在或已移动' });
      }
      try {
        const isWin = process.platform === 'win32';
        const isExecExt = /\.(exe|msi|bat|cmd|ps1|vbs|vbe|js|jse|wsf|wsh|scr|com|pif|hta|lnk|url|jar|py|pyw|chm|reg|msc|cpl|msix|application|appref-ms|docm|xlsm|pptm)$/i.test(target);
        if (isWin) {
          if (isExecExt && fs.statSync(target).isFile()) {
            const child = spawn('explorer.exe', ['/select,' + target], { detached: true, stdio: 'ignore', windowsHide: true });
            child.unref();
          } else {
            const child = spawn(
              'powershell.exe',
              ['-NoProfile', '-Command', 'Start-Process -LiteralPath $env:AGY_OPEN_PATH'],
              {
                env: { ...process.env, AGY_OPEN_PATH: target },
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
              },
            );
            child.unref();
          }
        } else if (process.platform === 'darwin') {
          const isMacExec = /\.(app|command|sh|zsh|bash|pkg|mpkg|dmg|scpt|applescript|workflow|action|jar|py|rb|pl|tool)$/i.test(target);
          let hasExecBit = false;
          try {
            const st = fs.statSync(target);
            hasExecBit = st.isFile() && Boolean(st.mode & 0o111);
          } catch { /* ignore */ }
          const args = (isMacExec || hasExecBit) ? ['-R', target] : [target];
          const child = spawn('open', args, { detached: true, stdio: 'ignore' });
          child.unref();
        } else {
          const child = spawn('xdg-open', [target], { detached: true, stdio: 'ignore' });
          child.unref();
        }
        return json(res, 200, { ok: true, path: target, name: path.basename(target) });
      } catch (e) {
        return json(res, 500, { error: e?.message || '打开失败' });
      }
    }, { silentBody: true });

  const handleFsAttachmentRoute = router.handle;

  const UPLOAD_DIR_REF_RE = /\batt-[a-z0-9_-]{6,48}\b/gi;

  function collectUploadRefsFromText(text, outSet) {
    if (!text) return;
    let m;
    UPLOAD_DIR_REF_RE.lastIndex = 0;
    while ((m = UPLOAD_DIR_REF_RE.exec(text)) !== null) {
      outSet.add(m[0].toLowerCase());
    }
  }

  async function collectReferencedUploadDirs() {
    const refs = new Set();
    const dataRoot = DATA_DIR || (UPLOADS_DIR ? path.dirname(UPLOADS_DIR) : '');
    // 1. 扫描内存中已加载的会话与排队消息
    if (panelSessions && typeof panelSessions.values === 'function') {
      for (const s of panelSessions.values()) {
        if (!s || s._deleted) continue;
        if (Array.isArray(s.events) && s.events.length) {
          try { collectUploadRefsFromText(JSON.stringify(s.events), refs); } catch { /* ignore */ }
        }
        if (Array.isArray(s.queue) && s.queue.length) {
          try { collectUploadRefsFromText(JSON.stringify(s.queue), refs); } catch { /* ignore */ }
        }
      }
    }
    if (!dataRoot) return refs;
    // 2. 扫描磁盘上全部已落盘会话文件（含未懒加载或已归档会话），确保历史附件永不被误删
    const sessionsDir = path.join(dataRoot, 'sessions');
    const sessFiles = await fs.promises.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
    for (const ent of sessFiles) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const raw = await fs.promises.readFile(path.join(sessionsDir, ent.name), 'utf8').catch(() => '');
      collectUploadRefsFromText(raw, refs);
    }
    // 3. 扫描收藏夹与草稿文件，保护其中引用的附件目录
    for (const fname of ['ideas.json', 'relay-drafts.json']) {
      const raw = await fs.promises.readFile(path.join(dataRoot, fname), 'utf8').catch(() => '');
      collectUploadRefsFromText(raw, refs);
    }
    return refs;
  }

  async function pruneUploadsDir({ maxAgeDays = 30, maxTotalBytes = 300 * 1024 * 1024 } = {}) {
    if (!UPLOADS_DIR) return { removedDirs: 0, reclaimedBytes: 0 };
    try {
      const referencedDirs = await collectReferencedUploadDirs();
      const dirents = await fs.promises.readdir(UPLOADS_DIR, { withFileTypes: true }).catch(() => []);
      const entries = [];
      for (const d of dirents) {
        if (!d.isDirectory() || !d.name.startsWith('att-')) continue;
        if (referencedDirs.has(d.name.toLowerCase())) continue;
        const dirPath = path.join(UPLOADS_DIR, d.name);
        let size = 0;
        let newestMs = 0;
        try {
          const st = await fs.promises.stat(dirPath);
          newestMs = st.mtimeMs;
          const files = await fs.promises.readdir(dirPath, { withFileTypes: true }).catch(() => []);
          for (const f of files) {
            if (!f.isFile()) continue;
            const fst = await fs.promises.stat(path.join(dirPath, f.name)).catch(() => null);
            if (!fst) continue;
            size += fst.size;
            if (fst.mtimeMs > newestMs) newestMs = fst.mtimeMs;
          }
        } catch {
          continue;
        }
        entries.push({ dirPath, size, newestMs });
      }
      entries.sort((a, b) => a.newestMs - b.newestMs);
      const cutoffMs = Date.now() - Math.max(1, maxAgeDays) * 24 * 60 * 60 * 1000;
      let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
      let removedDirs = 0;
      let reclaimedBytes = 0;
      for (const e of entries) {
        if (e.newestMs >= cutoffMs && totalBytes <= maxTotalBytes) break;
        try {
          await fs.promises.rm(e.dirPath, { recursive: true, force: true });
          totalBytes = Math.max(0, totalBytes - e.size);
          removedDirs += 1;
          reclaimedBytes += e.size;
        } catch { /* ignore locked file */ }
      }
      if (removedDirs > 0) {
        log('[uploads:prune]', `removed=${removedDirs}`, `reclaimed=${(reclaimedBytes / (1024 * 1024)).toFixed(1)}MB`);
      }
      return { removedDirs, reclaimedBytes };
    } catch {
      return { removedDirs: 0, reclaimedBytes: 0 };
    }
  }

  return {
    resolveAllowedWorkspaceCwd,
    handleFsAttachmentRoute,
    pruneUploadsDir,
  };
}
