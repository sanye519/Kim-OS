import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createChangeNotifier, isForeignAbsolutePath, pathBaseAny } from '../../util.mjs';

/**
 * 收藏夹与划词批注收藏存储服务（支持文本、摘录与粘贴图片）。
 * 结构预留 boardRef / tags 字段，方便后续与外部项目看板联动。
 */
export function createIdeasService({
  DATA_DIR,
  writeFileAtomicSync,
  settings = {},
  log = () => {},
}) {
  const IDEAS_FILE = path.join(DATA_DIR, 'ideas.json');
  const IDEAS_BAK_FILE = `${IDEAS_FILE}.bak`;
  const IDEAS_MEDIA_DIR = path.join(DATA_DIR, 'ideas-media');
  const VERSION = 1;
  const MAX_IMAGES_PER_IDEA = 12;
  const MAX_FILES_PER_IDEA = 8;
  const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
  const MAX_FILE_BYTES = 20 * 1024 * 1024;
  const VALID_MEDIA_FILE_RE = /^iimg_[A-Za-z0-9_-]{6,40}\.(png|jpg|jpeg|webp|gif|bmp|avif)$/i;
  const VALID_DOC_FILE_RE = /^ifile_[A-Za-z0-9_-]{6,40}\.[a-z0-9]{1,12}$/i;
  const VALID_ANY_MEDIA_RE = /^(?:iimg_[A-Za-z0-9_-]{6,40}\.(?:png|jpg|jpeg|webp|gif|bmp|avif)|ifile_[A-Za-z0-9_-]{6,40}\.[a-z0-9]{1,12})$/i;
  const DOC_EXT_TO_MIME = {
    pdf: 'application/pdf',
    txt: 'text/plain; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    markdown: 'text/markdown; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    json: 'application/json; charset=utf-8',
    xml: 'application/xml; charset=utf-8',
    yaml: 'text/plain; charset=utf-8',
    yml: 'text/plain; charset=utf-8',
    log: 'text/plain; charset=utf-8',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    '7z': 'application/x-7z-compressed',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    m4v: 'video/x-m4v',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    flac: 'audio/flac',
    aac: 'audio/aac',
  };
  const MAX_TOMBSTONES = 2000;
  const TOMBSTONE_TTL_MS = 180 * 24 * 60 * 60 * 1000;
  const MIME_TO_EXT = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'image/avif': 'avif',
  };
  const EXT_TO_MIME = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    avif: 'image/avif',
  };
  let loaded = false;
  let state = { version: VERSION, items: [], tombstones: {} };
  const notifier = createChangeNotifier('update');
  const notifyChanged = (reason = 'update') => notifier.notify(reason);
  const addChangeListener = (fn) => notifier.add(fn);

  function normalizeCwd(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (isForeignAbsolutePath(s)) {
      return s.replace(/[\\/]+$/, '') || s;
    }
    try {
      const resolved = path.resolve(s);
      return resolved.replace(/[\\/]+$/, '') || resolved;
    } catch {
      return s.replace(/[\\/]+$/, '') || s;
    }
  }

  function cwdKey(raw) {
    const norm = normalizeCwd(raw);
    if (!norm) return '';
    return (process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(norm)) ? norm.toLowerCase() : norm;
  }

  function resolveWorkspaceName(cwd, fallbackName = '') {
    const cleanFallback = String(fallbackName || '').trim();
    const norm = normalizeCwd(cwd);
    if (!norm) return cleanFallback || '';
    const names = settings?.workspaceNames && typeof settings.workspaceNames === 'object' ? settings.workspaceNames : {};
    if (names[norm]) return String(names[norm]).trim();
    const target = cwdKey(norm);
    for (const [k, v] of Object.entries(names)) {
      if (v && cwdKey(k) === target) return String(v).trim();
    }
    return cleanFallback || pathBaseAny(norm) || norm;
  }

  function resolveLocalWorkspaceCwdByName(workspaceName) {
    const target = String(workspaceName || '').trim().toLowerCase();
    if (!target) return '';
    const candidates = [];
    const seen = new Set();
    const push = (w) => {
      const n = normalizeCwd(w);
      if (!n || isForeignAbsolutePath(n)) return;
      const k = cwdKey(n);
      if (!k || seen.has(k)) return;
      seen.add(k);
      candidates.push(n);
    };
    if (settings?.cwd) push(settings.cwd);
    for (const w of Array.isArray(settings?.workspaces) ? settings.workspaces : []) push(w);
    const names = settings?.workspaceNames && typeof settings.workspaceNames === 'object' ? settings.workspaceNames : {};
    for (const [k, v] of Object.entries(names)) {
      if (String(v || '').trim().toLowerCase() === target) {
        const match = candidates.find((c) => cwdKey(c) === cwdKey(k));
        if (match) return match;
        const normK = normalizeCwd(k);
        if (normK && !isForeignAbsolutePath(normK)) return normK;
      }
    }
    for (const c of candidates) {
      if (resolveWorkspaceName(c).toLowerCase() === target) return c;
      if (pathBaseAny(c).toLowerCase() === target) return c;
    }
    return '';
  }

  function normalizeTombstones(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    const cutoff = Date.now() - TOMBSTONE_TTL_MS;
    const pairs = [];
    for (const [id, ts] of Object.entries(raw)) {
      const cleanId = String(id || '').trim();
      const num = Number(ts);
      if (!cleanId || !Number.isFinite(num) || num <= 0 || num < cutoff) continue;
      pairs.push([cleanId, Math.floor(num)]);
    }
    pairs.sort((a, b) => b[1] - a[1]);
    for (const [id, ts] of pairs.slice(0, MAX_TOMBSTONES)) out[id] = ts;
    return out;
  }

  function normalizeTags(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const t = String(item || '').trim().slice(0, 24);
      if (!t || seen.has(t.toLowerCase())) continue;
      seen.add(t.toLowerCase());
      out.push(t);
      if (out.length >= 12) break;
    }
    return out;
  }


  function normalizeInsertedSessions(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const sid = String(item || '').trim().slice(0, 80);
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      out.push(sid);
    }
    return out.length > 50 ? out.slice(-50) : out;
  }

  const VALID_STATUSES = new Set(['open', 'done', 'deleted', 'archived']);

  function normalizeStatus(raw) {
    const s = String(raw || '').trim().toLowerCase();
    return VALID_STATUSES.has(s) ? s : 'open';
  }

  function normalizeStoredImages(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const file = String(item.file || '').trim();
      if (!VALID_MEDIA_FILE_RE.test(file) || seen.has(file)) continue;
      seen.add(file);
      const ext = path.extname(file).slice(1).toLowerCase();
      const mimeType = EXT_TO_MIME[ext] || 'image/png';
      const id = String(item.id || file.replace(/\.[^.]+$/, '')).trim().slice(0, 64);
      const name = String(item.name || `image.${ext}`).trim().slice(0, 140) || `image.${ext}`;
      const size = Math.max(0, Number(item.size) || 0);
      out.push({
        id,
        name,
        mimeType: MIME_TO_EXT[String(item.mimeType || '').toLowerCase()] ? String(item.mimeType).toLowerCase() : mimeType,
        size,
        file,
        url: `/api/ideas/media/${file}`,
      });
      if (out.length >= MAX_IMAGES_PER_IDEA) break;
    }
    return out;
  }

  function persistIncomingImages(raw) {
    if (!Array.isArray(raw)) return [];
    const seenFiles = new Set();
    const out = [];
    try {
      for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const existingFile = String(entry.file || '').trim();
      if (existingFile && VALID_MEDIA_FILE_RE.test(existingFile) && !seenFiles.has(existingFile)) {
        const abs = path.join(IDEAS_MEDIA_DIR, existingFile);
        if (fs.existsSync(abs)) {
          seenFiles.add(existingFile);
          const ext = path.extname(existingFile).slice(1).toLowerCase();
          let fileSize = Math.max(0, Number(entry.size) || 0);
          if (!fileSize) {
            try { fileSize = fs.statSync(abs).size; } catch { /* ignore */ }
          }
          out.push({
            id: String(entry.id || existingFile.replace(/\.[^.]+$/, '')).trim().slice(0, 64),
            name: String(entry.name || `image.${ext}`).trim().slice(0, 140) || `image.${ext}`,
            mimeType: MIME_TO_EXT[String(entry.mimeType || '').toLowerCase()] ? String(entry.mimeType).toLowerCase() : (EXT_TO_MIME[ext] || 'image/png'),
            size: fileSize,
            file: existingFile,
            url: `/api/ideas/media/${existingFile}`,
          });
          if (out.length >= MAX_IMAGES_PER_IDEA) break;
          continue;
        }
      }
      let rawData = String(entry.data || '').trim();
      let mime = String(entry.mimeType || '').split(';')[0].trim().toLowerCase();
      const dataUrlMatch = /^data:([^;]+);base64,(.+)$/i.exec(rawData);
      if (dataUrlMatch) {
        if (!mime) mime = dataUrlMatch[1].trim().toLowerCase();
        rawData = dataUrlMatch[2].trim();
      }
      if (!rawData || rawData.length < 16) continue;
      const ext = MIME_TO_EXT[mime] || 'png';
      const safeMime = EXT_TO_MIME[ext] || 'image/png';
      let buf;
      try {
        buf = Buffer.from(rawData, 'base64');
      } catch {
        continue;
      }
      if (!buf || buf.length < 16) continue;
      if (buf.length > MAX_IMAGE_BYTES) {
        throw new Error(`图片「${String(entry.name || 'image.png')}」超过 20MB 上限，未保存`);
      }
      const id = 'iimg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
      const fileName = `${id}.${ext}`;
      try {
        fs.mkdirSync(IDEAS_MEDIA_DIR, { recursive: true });
        fs.writeFileSync(path.join(IDEAS_MEDIA_DIR, fileName), buf);
      } catch (e) {
        log('[ideas:media-write]', e?.message || e);
        throw new Error(`图片「${String(entry.name || 'image.png')}」写入失败：${e?.message || e}`);
      }
      seenFiles.add(fileName);
      out.push({
        id,
        name: String(entry.name || `image.${ext}`).trim().slice(0, 140) || `image.${ext}`,
        mimeType: safeMime,
        size: buf.length,
        file: fileName,
        url: `/api/ideas/media/${fileName}`,
      });
        if (out.length >= MAX_IMAGES_PER_IDEA) break;
      }
    } catch (e) {
      cleanupOrphanMediaFiles(out.map((x) => x.file));
      throw e;
    }
    return out;
  }

  function safeDocExt(name = '', mime = '') {
    const extM = /\.([a-z0-9]{1,12})$/i.exec(String(name || '').trim());
    if (extM) return extM[1].toLowerCase();
    const m = String(mime || '').toLowerCase();
    if (m.includes('pdf')) return 'pdf';
    if (m.includes('markdown')) return 'md';
    if (m.includes('json')) return 'json';
    if (m.includes('csv')) return 'csv';
    if (m.includes('plain')) return 'txt';
    if (m.includes('wordprocessingml')) return 'docx';
    if (m.includes('spreadsheetml')) return 'xlsx';
    if (m.includes('presentationml')) return 'pptx';
    if (m.includes('zip')) return 'zip';
    return 'bin';
  }

  function normalizeStoredFiles(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const file = String(item.file || '').trim();
      if (!VALID_DOC_FILE_RE.test(file) || seen.has(file)) continue;
      seen.add(file);
      const ext = path.extname(file).slice(1).toLowerCase();
      const id = String(item.id || file.replace(/\.[^.]+$/, '')).trim().slice(0, 64);
      const name = String(item.name || `file.${ext}`).trim().slice(0, 160) || `file.${ext}`;
      const size = Math.max(0, Number(item.size) || 0);
      const mimeType = String(item.mimeType || DOC_EXT_TO_MIME[ext] || 'application/octet-stream').trim().slice(0, 120);
      out.push({
        id,
        name,
        mimeType,
        size,
        file,
        url: `/api/ideas/media/${file}`,
      });
      if (out.length >= MAX_FILES_PER_IDEA) break;
    }
    return out;
  }

  function persistIncomingFiles(raw) {
    if (!Array.isArray(raw)) return [];
    const seenFiles = new Set();
    const out = [];
    try {
      for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const existingFile = String(entry.file || '').trim();
      if (existingFile && VALID_DOC_FILE_RE.test(existingFile) && !seenFiles.has(existingFile)) {
        const abs = path.join(IDEAS_MEDIA_DIR, existingFile);
        if (fs.existsSync(abs)) {
          seenFiles.add(existingFile);
          const ext = path.extname(existingFile).slice(1).toLowerCase();
          let fileSize = Math.max(0, Number(entry.size) || 0);
          if (!fileSize) {
            try { fileSize = fs.statSync(abs).size; } catch { /* ignore */ }
          }
          out.push({
            id: String(entry.id || existingFile.replace(/\.[^.]+$/, '')).trim().slice(0, 64),
            name: String(entry.name || `file.${ext}`).trim().slice(0, 160) || `file.${ext}`,
            mimeType: String(entry.mimeType || DOC_EXT_TO_MIME[ext] || 'application/octet-stream').trim().slice(0, 120),
            size: fileSize,
            file: existingFile,
            url: `/api/ideas/media/${existingFile}`,
          });
          if (out.length >= MAX_FILES_PER_IDEA) break;
          continue;
        }
      }
      let rawData = String(entry.data || '').trim();
      let mime = String(entry.mimeType || '').split(';')[0].trim().toLowerCase();
      const dataUrlMatch = /^data:([^;]*);base64,(.+)$/i.exec(rawData);
      if (dataUrlMatch) {
        if (!mime && dataUrlMatch[1]) mime = dataUrlMatch[1].trim().toLowerCase();
        rawData = dataUrlMatch[2].trim();
      }
      if (!rawData) continue;
      let buf;
      try {
        buf = Buffer.from(rawData, 'base64');
      } catch {
        continue;
      }
      if (!buf || buf.length === 0) continue;
      const origName = String(entry.name || 'document').trim().slice(0, 160) || 'document';
      if (buf.length > MAX_FILE_BYTES) {
        throw new Error(`文档「${origName}」超过 20MB 上限，未保存`);
      }
      const ext = safeDocExt(origName, mime);
      const safeMime = mime || DOC_EXT_TO_MIME[ext] || 'application/octet-stream';
      const id = 'ifile_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
      const fileName = `${id}.${ext}`;
      try {
        fs.mkdirSync(IDEAS_MEDIA_DIR, { recursive: true });
        fs.writeFileSync(path.join(IDEAS_MEDIA_DIR, fileName), buf);
      } catch (e) {
        log('[ideas:file-write]', e?.message || e);
        throw new Error(`文档「${origName}」写入失败：${e?.message || e}`);
      }
      seenFiles.add(fileName);
      out.push({
        id,
        name: origName,
        mimeType: safeMime,
        size: buf.length,
        file: fileName,
        url: `/api/ideas/media/${fileName}`,
      });
        if (out.length >= MAX_FILES_PER_IDEA) break;
      }
    } catch (e) {
      cleanupOrphanMediaFiles(out.map((x) => x.file));
      throw e;
    }
    return out;
  }

  function cleanupOrphanMediaFiles(candidateFiles) {
    if (!Array.isArray(candidateFiles) || !candidateFiles.length) return;
    const stillUsed = new Set();
    for (const it of state.items) {
      if (Array.isArray(it?.images)) {
        for (const img of it.images) {
          if (img?.file) stillUsed.add(img.file);
        }
      }
      if (Array.isArray(it?.files)) {
        for (const f of it.files) {
          if (f?.file) stillUsed.add(f.file);
        }
      }
    }
    for (const f of candidateFiles) {
      if (!f || stillUsed.has(f) || !VALID_ANY_MEDIA_RE.test(f)) continue;
      try {
        const abs = path.join(IDEAS_MEDIA_DIR, f);
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } catch { /* ignore */ }
    }
  }

  function resolveMediaFile(fileName) {
    const clean = String(fileName || '').trim();
    if (!VALID_ANY_MEDIA_RE.test(clean)) return null;
    const absPath = path.join(IDEAS_MEDIA_DIR, clean);
    try {
      const st = fs.statSync(absPath);
      if (!st.isFile()) return null;
      const ext = path.extname(clean).slice(1).toLowerCase();
      const isDocument = VALID_DOC_FILE_RE.test(clean);
      return {
        fileName: clean,
        absPath,
        size: st.size,
        isDocument,
        mimeType: (isDocument ? DOC_EXT_TO_MIME[ext] : EXT_TO_MIME[ext]) || 'application/octet-stream',
      };
    } catch {
      return null;
    }
  }

  function normalizeIdea(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.id || '').trim();
    if (!id) return null;
    const cwd = normalizeCwd(raw.cwd || '');
    const status = normalizeStatus(raw.status);
    const createdAt = Number(raw.createdAt) > 0 ? Number(raw.createdAt) : Date.now();
    const updatedAt = Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : createdAt;
    const completedAt = status === 'done'
      ? (Number(raw.completedAt) > 0 ? Number(raw.completedAt) : updatedAt)
      : 0;
    const deletedAt = status === 'deleted'
      ? (Number(raw.deletedAt) > 0 ? Number(raw.deletedAt) : updatedAt)
      : 0;
    return {
      id,
      cwd,
      workspaceName: resolveWorkspaceName(cwd, raw.workspaceName),
      sessionId: String(raw.sessionId || '').trim().slice(0, 80),
      sessionTitle: String(raw.sessionTitle || '').trim().slice(0, 120),
      sourceMsgId: String(raw.sourceMsgId || '').trim().slice(0, 120),
      quote: String(raw.quote || '').trim(),
      note: String(raw.note || '').trim(),
      images: normalizeStoredImages(raw.images),
      files: normalizeStoredFiles(raw.files),
      status,
      pinned: status === 'open' ? Boolean(raw.pinned) : false,
      tags: normalizeTags(raw.tags),
      insertedSessions: normalizeInsertedSessions(raw.insertedSessions),
      boardRef: raw.boardRef && typeof raw.boardRef === 'object' ? { ...raw.boardRef } : null,
      createdAt,
      updatedAt,
      completedAt,
      deletedAt,
    };
  }

  function applyParsedSnapshot(parsed) {
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
      throw new Error('ideas.json 结构无效（缺少 items 数组）');
    }
    const list = parsed.items.map(normalizeIdea).filter(Boolean);
    const tombstones = normalizeTombstones(parsed.tombstones);
    state = { version: VERSION, items: list, tombstones };
  }

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    if (!fs.existsSync(IDEAS_FILE)) {
      state = { version: VERSION, items: [], tombstones: {} };
      return;
    }
    try {
      applyParsedSnapshot(JSON.parse(fs.readFileSync(IDEAS_FILE, 'utf8')));
      return;
    } catch (e) {
      const keep = `${IDEAS_FILE}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(IDEAS_FILE, keep); } catch { /* ignore */ }
      log('[ideas:load] ideas.json 已损坏，原文件已保留为', path.basename(keep), '-', e?.message || e);
    }
    try {
      applyParsedSnapshot(JSON.parse(fs.readFileSync(IDEAS_BAK_FILE, 'utf8')));
      log('[ideas:load] 已从 ideas.json.bak 恢复');
    } catch {
      log('[ideas:load] 没有可用备份，本次使用空收藏启动（不会覆盖损坏原件）');
      state = { version: VERSION, items: [], tombstones: {} };
    }
  }

  function persist() {
    const content = JSON.stringify(state, null, 2);
    try {
      if (fs.existsSync(IDEAS_FILE)) {
        const prev = fs.readFileSync(IDEAS_FILE, 'utf8');
        // 只有可解析且结构完整的上一版才留作备份，避免损坏内容覆盖 .bak
        const prevParsed = JSON.parse(prev);
        if (prevParsed && Array.isArray(prevParsed.items)) {
          fs.writeFileSync(IDEAS_BAK_FILE, prev, { mode: 0o600 });
        }
      }
    } catch { /* ignore：主文件不存在或已损坏时保留现有 .bak */ }
    try {
      if (typeof writeFileAtomicSync === 'function') {
        writeFileAtomicSync(IDEAS_FILE, content, { mode: 0o600 });
      } else {
        fs.mkdirSync(path.dirname(IDEAS_FILE), { recursive: true });
        fs.writeFileSync(IDEAS_FILE, content, { mode: 0o600 });
      }
    } catch (e) {
      log('[ideas:save]', e?.message || e);
      const err = new Error(`写入收藏文件失败：${e?.message || e}`);
      err.code = 'persist_failed';
      throw err;
    }
  }

  function sortItems(items) {
    const rank = (s) => (s === 'open' ? 0 : (s === 'done' ? 1 : (s === 'deleted' ? 2 : 3)));
    return [...items].sort((a, b) => {
      const ra = rank(a.status);
      const rb = rank(b.status);
      if (ra !== rb) return ra - rb;
      if (a.status === 'open' && Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0);
    });
  }

  function listIdeas({ cwd = '', status = '', q = '' } = {}) {
    ensureLoaded();
    const filterKey = cwd && cwd !== 'all' ? cwdKey(cwd) : '';
    const filterStatus = String(status || '').trim().toLowerCase();
    const query = String(q || '').trim().toLowerCase();
    let list = state.items.map((it) => ({
      ...it,
      workspaceName: resolveWorkspaceName(it.cwd, it.workspaceName),
    }));
    if (filterKey) {
      list = list.filter((it) => cwdKey(it.cwd) === filterKey);
    }
    if (filterStatus && filterStatus !== 'all') {
      if (filterStatus === 'history') {
        list = list.filter((it) => it.status === 'done' || it.status === 'deleted' || it.status === 'archived');
      } else {
        list = list.filter((it) => it.status === filterStatus);
      }
    }
    if (query) {
      list = list.filter((it) => (
        `${it.note}\n${it.quote}\n${it.workspaceName}\n${it.sessionTitle}\n${(it.tags || []).join(' ')}`
          .toLowerCase()
          .includes(query)
      ));
    }
    return sortItems(list);
  }

  function createIdea(payload = {}) {
    ensureLoaded();
    const quote = String(payload.quote || '').trim();
    const note = String(payload.note || '').trim();
    let images = [];
    let files = [];
    try {
      images = persistIncomingImages(payload.images);
      files = persistIncomingFiles(payload.files);
    } catch (e) {
      cleanupOrphanMediaFiles([...images, ...files].map((x) => x?.file).filter(Boolean));
      return { ok: false, error: e?.message || '附件保存失败' };
    }
    if (!quote && !note && !images.length && !files.length) {
      return { ok: false, error: '收藏内容、摘录和附件不能同时为空' };
    }
    const now = Date.now();
    const cwd = normalizeCwd(payload.cwd || '');
    const item = normalizeIdea({
      id: 'idea_' + crypto.randomUUID().slice(0, 12),
      cwd,
      workspaceName: resolveWorkspaceName(cwd, payload.workspaceName),
      sessionId: payload.sessionId || '',
      sessionTitle: payload.sessionTitle || '',
      sourceMsgId: payload.sourceMsgId || '',
      quote,
      note,
      images,
      files,
      status: 'open',
      pinned: Boolean(payload.pinned),
      tags: payload.tags,
      insertedSessions: normalizeInsertedSessions(payload.insertedSessions),
      boardRef: payload.boardRef || null,
      createdAt: now,
      updatedAt: now,
    });
    const prevItems = state.items;
    const nextItems = [item, ...prevItems];
    state.items = nextItems;
    if (state.tombstones && state.tombstones[item.id]) delete state.tombstones[item.id];
    try {
      persist();
    } catch (e) {
      state.items = prevItems;
      cleanupOrphanMediaFiles([...images, ...files].map((x) => x?.file).filter(Boolean));
      return { ok: false, code: 'persist_failed', error: e?.message || '保存收藏失败' };
    }
    notifyChanged('create');
    return { ok: true, item };
  }

  function updateIdea(id, patch = {}) {
    ensureLoaded();
    const targetId = String(id || '').trim();
    const idx = state.items.findIndex((it) => it.id === targetId);
    if (idx < 0) return { ok: false, error: '收藏不存在' };
    const cur = state.items[idx];
    const prevFiles = [
      ...(Array.isArray(cur.images) ? cur.images.map((im) => im?.file).filter(Boolean) : []),
      ...(Array.isArray(cur.files) ? cur.files.map((f) => f?.file).filter(Boolean) : []),
    ];
    const next = { ...cur };
    try {
      if (patch.note !== undefined) next.note = String(patch.note || '').trim();
      if (patch.quote !== undefined) next.quote = String(patch.quote || '').trim();
      if (patch.images !== undefined) next.images = persistIncomingImages(patch.images);
      if (patch.files !== undefined) next.files = persistIncomingFiles(patch.files);
    } catch (e) {
      const prevSet = new Set(prevFiles);
      const addedFiles = [
        ...(Array.isArray(next.images) ? next.images.map((im) => im?.file).filter(Boolean) : []),
        ...(Array.isArray(next.files) ? next.files.map((f) => f?.file).filter(Boolean) : []),
      ].filter((f) => !prevSet.has(f));
      cleanupOrphanMediaFiles(addedFiles);
      return { ok: false, error: e?.message || '附件保存失败' };
    }
    const hasImages = Array.isArray(next.images) && next.images.length > 0;
    const hasFiles = Array.isArray(next.files) && next.files.length > 0;
    if (!next.note && !next.quote && !hasImages && !hasFiles) {
      return { ok: false, error: '收藏内容、摘录和附件不能同时为空' };
    }
    const now = Date.now();
    if (patch.status !== undefined) {
      next.status = normalizeStatus(patch.status);
      if (next.status === 'done') {
        next.completedAt = now;
        next.deletedAt = 0;
        next.pinned = false;
      } else if (next.status === 'deleted') {
        next.deletedAt = now;
        next.pinned = false;
      } else if (next.status === 'open') {
        next.completedAt = 0;
        next.deletedAt = 0;
      }
    }
    if (patch.pinned !== undefined) next.pinned = next.status === 'open' ? Boolean(patch.pinned) : false;
    if (patch.cwd !== undefined) {
      next.cwd = normalizeCwd(patch.cwd);
      next.workspaceName = resolveWorkspaceName(next.cwd, patch.workspaceName);
    }
    if (patch.tags !== undefined) next.tags = normalizeTags(patch.tags);
    if (patch.insertedSessions !== undefined) {
      next.insertedSessions = normalizeInsertedSessions(patch.insertedSessions);
    }
    let onlyMarkedInserted = false;
    if (patch.markInsertedSession !== undefined) {
      const sid = String(patch.markInsertedSession || '').trim().slice(0, 80);
      const list = normalizeInsertedSessions(next.insertedSessions);
      if (sid && !list.includes(sid)) {
        list.push(sid);
        next.insertedSessions = list.length > 50 ? list.slice(-50) : list;
      }
      const patchKeys = Object.keys(patch).filter((k) => patch[k] !== undefined);
      onlyMarkedInserted = patchKeys.length === 1 && patchKeys[0] === 'markInsertedSession';
    }
    if (patch.boardRef !== undefined) {
      next.boardRef = patch.boardRef && typeof patch.boardRef === 'object' ? { ...patch.boardRef } : null;
    }
    // 仅记录“已插入某对话”时不改动 updatedAt，避免连续插入多条收藏时列表突然跳序
    if (!onlyMarkedInserted) next.updatedAt = now;
    state.items[idx] = next;
    try {
      persist();
    } catch (e) {
      state.items[idx] = cur;
      const prevSet = new Set(prevFiles);
      const addedFiles = [
        ...(Array.isArray(next.images) ? next.images.map((im) => im?.file).filter(Boolean) : []),
        ...(Array.isArray(next.files) ? next.files.map((f) => f?.file).filter(Boolean) : []),
      ].filter((f) => !prevSet.has(f));
      cleanupOrphanMediaFiles(addedFiles);
      return { ok: false, code: 'persist_failed', error: e?.message || '更新收藏失败' };
    }
    if ((patch.images !== undefined || patch.files !== undefined) && prevFiles.length) {
      cleanupOrphanMediaFiles(prevFiles);
    }
    if (!onlyMarkedInserted) notifyChanged('update');
    return { ok: true, item: next };
  }

  function getIdea(id) {
    ensureLoaded();
    const item = state.items.find((it) => it.id === String(id || '').trim());
    return item ? { ...item } : null;
  }

  function deleteIdea(id) {
    ensureLoaded();
    const targetId = String(id || '').trim();
    const target = state.items.find((it) => it.id === targetId);
    const removedFiles = [
      ...(Array.isArray(target?.images) ? target.images.map((im) => im?.file).filter(Boolean) : []),
      ...(Array.isArray(target?.files) ? target.files.map((f) => f?.file).filter(Boolean) : []),
    ];
    const prevItems = state.items;
    const prevTombstones = state.tombstones;
    const nextItems = prevItems.filter((it) => it.id !== targetId);
    if (nextItems.length === prevItems.length) return { ok: false, error: '收藏不存在' };
    state.items = nextItems;
    state.tombstones = normalizeTombstones({ ...(state.tombstones || {}), [targetId]: Date.now() });
    try {
      persist();
    } catch (e) {
      state.items = prevItems;
      state.tombstones = prevTombstones;
      return { ok: false, code: 'persist_failed', error: e?.message || '删除收藏失败' };
    }
    if (removedFiles.length) cleanupOrphanMediaFiles(removedFiles);
    notifyChanged('delete');
    return { ok: true, id: targetId };
  }

  function exportSyncSnapshot() {
    ensureLoaded();
    return {
      version: VERSION,
      exportedAt: Date.now(),
      items: state.items.map((it) => ({
        ...it,
        workspaceName: resolveWorkspaceName(it.cwd, it.workspaceName),
      })),
      tombstones: normalizeTombstones(state.tombstones),
    };
  }

  function copyMissingMediaFromResolver(mediaList, mediaResolver) {
    const res = { copied: 0, missing: 0 };
    if (typeof mediaResolver !== 'function' || !Array.isArray(mediaList) || !mediaList.length) return res;
    for (const img of mediaList) {
      const fileName = String(img?.file || '').trim();
      if (!VALID_ANY_MEDIA_RE.test(fileName)) continue;
      const dest = path.join(IDEAS_MEDIA_DIR, fileName);
      if (fs.existsSync(dest)) continue;
      try {
        const srcPath = mediaResolver(fileName);
        if (!srcPath || !fs.existsSync(srcPath)) {
          res.missing += 1;
          continue;
        }
        const st = fs.statSync(srcPath);
        if (!st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_BYTES) {
          res.missing += 1;
          continue;
        }
        fs.mkdirSync(IDEAS_MEDIA_DIR, { recursive: true });
        fs.copyFileSync(srcPath, dest);
        res.copied += 1;
      } catch (e) {
        res.missing += 1;
        log('[ideas:sync-media]', fileName, e?.message || e);
      }
    }
    return res;
  }

  function isRegisteredLocalWorkspace(rawCwd) {
    const k = cwdKey(rawCwd);
    if (!k) return false;
    if (settings?.cwd && cwdKey(settings.cwd) === k) return true;
    for (const w of Array.isArray(settings?.workspaces) ? settings.workspaces : []) {
      if (cwdKey(w) === k) return true;
    }
    return false;
  }

  function remapRemoteItemCwd(item, preferLocalCwd = '') {
    const curCwd = String(item?.cwd || '').trim();
    const wsName = String(item?.workspaceName || '').trim();
    if (curCwd && !isForeignAbsolutePath(curCwd) && isRegisteredLocalWorkspace(curCwd)) {
      return { ...item, cwd: normalizeCwd(curCwd), workspaceName: resolveWorkspaceName(curCwd, wsName) };
    }
    if (preferLocalCwd && !isForeignAbsolutePath(preferLocalCwd)) {
      const prefName = resolveWorkspaceName(preferLocalCwd);
      if (!wsName || prefName.toLowerCase() === wsName.toLowerCase()) {
        return { ...item, cwd: normalizeCwd(preferLocalCwd), workspaceName: prefName || wsName };
      }
    }
    const mapped = resolveLocalWorkspaceCwdByName(wsName);
    if (mapped) {
      return { ...item, cwd: mapped, workspaceName: resolveWorkspaceName(mapped, wsName) };
    }
    return { ...item, workspaceName: wsName || resolveWorkspaceName(curCwd) };
  }

  function mergeExternalSnapshot({ items = [], tombstones = {}, mediaResolver = null } = {}) {
    ensureLoaded();
    let changed = false;
    let added = 0;
    let updated = 0;
    let removed = 0;
    let copiedMedia = 0;
    let missingMedia = 0;
    const copyMedia = (list, resolver) => {
      const r = copyMissingMediaFromResolver(list, resolver);
      copiedMedia += r.copied;
      missingMedia += r.missing;
    };

    const mergedTombstones = { ...(state.tombstones || {}) };
    if (tombstones && typeof tombstones === 'object' && !Array.isArray(tombstones)) {
      for (const [id, rawTs] of Object.entries(tombstones)) {
        const cleanId = String(id || '').trim();
        const ts = Math.floor(Number(rawTs) || 0);
        if (!cleanId || ts <= 0) continue;
        if (!mergedTombstones[cleanId] || ts > mergedTombstones[cleanId]) {
          mergedTombstones[cleanId] = ts;
          changed = true;
        }
      }
    }

    const byId = new Map();
    const orphanCandidates = [];
    for (const local of state.items) {
      const tombTs = Number(mergedTombstones[local.id] || 0);
      const localTs = Number(local.updatedAt || local.createdAt || 0);
      if (tombTs > 0 && tombTs >= localTs) {
        for (const im of Array.isArray(local.images) ? local.images : []) {
          if (im?.file) orphanCandidates.push(im.file);
        }
        for (const f of Array.isArray(local.files) ? local.files : []) {
          if (f?.file) orphanCandidates.push(f.file);
        }
        removed += 1;
        changed = true;
        continue;
      }
      byId.set(local.id, local);
    }

    for (const rawRemote of Array.isArray(items) ? items : []) {
      const remote = normalizeIdea(rawRemote);
      if (!remote) continue;
      const tombTs = Number(mergedTombstones[remote.id] || 0);
      const remoteTs = Number(remote.updatedAt || remote.createdAt || 0);
      if (tombTs > 0 && tombTs >= remoteTs) continue;

      const local = byId.get(remote.id);
      if (!local) {
        const remapped = remapRemoteItemCwd(remote);
        copyMedia([...(remapped.images || []), ...(remapped.files || [])], mediaResolver);
        byId.set(remapped.id, remapped);
        added += 1;
        changed = true;
      } else {
        const localTs = Number(local.updatedAt || local.createdAt || 0);
        const unionInserted = normalizeInsertedSessions([
          ...(local.insertedSessions || []),
          ...(remote.insertedSessions || []),
        ]);
        if (remoteTs > localTs) {
          for (const im of Array.isArray(local.images) ? local.images : []) {
            if (im?.file) orphanCandidates.push(im.file);
          }
          for (const f of Array.isArray(local.files) ? local.files : []) {
            if (f?.file) orphanCandidates.push(f.file);
          }
          const remapped = remapRemoteItemCwd({ ...remote, insertedSessions: unionInserted }, local.cwd);
          copyMedia([...(remapped.images || []), ...(remapped.files || [])], mediaResolver);
          byId.set(remapped.id, remapped);
          updated += 1;
          changed = true;
        } else {
          copyMedia([...(local.images || []), ...(local.files || [])], mediaResolver);
          if (unionInserted.length !== (local.insertedSessions || []).length) {
            byId.set(local.id, { ...local, insertedSessions: unionInserted });
            changed = true;
          }
        }
      }
    }

    if (changed) {
      const prevItems = state.items;
      const prevTombstones = state.tombstones;
      state.items = sortItems([...byId.values()]);
      state.tombstones = normalizeTombstones(mergedTombstones);
      try {
        persist();
      } catch (e) {
        state.items = prevItems;
        state.tombstones = prevTombstones;
        return { changed: false, added: 0, updated: 0, removed: 0, copiedMedia: 0, missingMedia, error: e?.message || e, total: state.items.length };
      }
      if (orphanCandidates.length) cleanupOrphanMediaFiles(orphanCandidates);
    }

    return { changed, added, updated, removed, copiedMedia, missingMedia, total: state.items.length };
  }

  function stats() {
    ensureLoaded();
    let open = 0;
    let done = 0;
    let deleted = 0;
    for (const it of state.items) {
      if (it.status === 'open') open += 1;
      else if (it.status === 'done') done += 1;
      else if (it.status === 'deleted') deleted += 1;
    }
    return { total: state.items.length, open, done, deleted };
  }

  return {
    IDEAS_FILE,
    IDEAS_MEDIA_DIR,
    listIdeas,
    createIdea,
    updateIdea,
    getIdea,
    deleteIdea,
    resolveMediaFile,
    exportSyncSnapshot,
    mergeExternalSnapshot,
    addChangeListener,
    stats,
  };
}
