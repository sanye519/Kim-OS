import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
export const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|ico|svg)$/i;

export function createSensitivePathChecker(dataDir = '') {
  const realDataDir = dataDir ? (canonicalLocalPath(dataDir) || resolveRealPath(dataDir)) : '';
  return function isSensitiveLocalPath(realTarget) {
    if (!realTarget) return true;
    // 剥离 Windows NTFS Alternate Data Stream 后缀（如 .internal-token::$DATA），防止绕过文件名匹配
    const cleanTarget = String(realTarget).replace(/:[^\\/]+$/, '');
    const resolvedTarget = resolveRealPath(cleanTarget);
    if (realDataDir && isInsideRootPath(resolvedTarget, realDataDir)) {
      const rel = path.relative(realDataDir, resolvedTarget);
      if (/^(?:settings\.json.*|\.keystore(?:\.[^\\/]+)?|\.internal-token|board\.db.*|token-usage\.json.*|office-token\.key|\.quota-cooldowns\.json)$|^(?:browser-profile|gemini-web-profile|sessions|gitee-sync|kimi-home|checkpoints)(?:[\\/]|$)/i.test(rel)) return true;
    }
    return /([\\/]\.ssh[\\/]|[\\/]\.gnupg[\\/]|[\\/]\.aws[\\/]|[\\/]\.kimi(?:-code)?[\\/](?:credentials(?:[\\/]|$)|config\.toml$)|antigravity-oauth-token$|oauth_creds\.json$|id_rsa|id_ed25519|\.git-credentials$|\.npmrc$|[\\/]\.env(?:\.[^\\/]+)?$|[\\/]kimi-home[\\/]config\.toml$)/i.test(resolvedTarget);
  };
}
const ARCHIVE_EXT_RE = /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|cab|iso)$/i;
const DOC_EXT_RE = /\.(docx?|xlsx?|pptx?|csv|tsv|rtf|odt|ods|odp|txt|md|markdown)$/i;
const CODE_EXT_RE = /\.(js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|cc|cpp|h|hpp|cs|php|swift|sh|bash|ps1|bat|cmd|sql|json|jsonl|ya?ml|toml|xml|html?|css|scss|less|vue|svelte|ini|conf|env|log)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a|flac|aac|opus)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|mkv|webm|avi|wmv|m4v)$/i;

export function sanitizeAttachmentName(rawName, fallback = 'file') {
  const base = path.basename(String(rawName || '').trim() || fallback);
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 140);
  return cleaned || fallback;
}

export function guessMimeFromName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  const map = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.avif': 'image/avif',
    '.zip': 'application/zip',
    '.rar': 'application/vnd.rar',
    '.7z': 'application/x-7z-compressed',
    '.tar': 'application/x-tar',
    '.gz': 'application/gzip',
    '.tgz': 'application/gzip',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.ts': 'text/typescript; charset=utf-8',
    '.py': 'text/x-python; charset=utf-8',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.flac': 'audio/flac',
    '.aac': 'audio/aac',
    '.opus': 'audio/ogg',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.ogv': 'video/ogg',
  };
  return map[ext] || 'application/octet-stream';
}

export function classifyAttachmentKind(name, mimeType = '') {
  const m = String(mimeType || '').toLowerCase();
  const n = String(name || '');
  if (m.startsWith('image/') || IMAGE_EXT_RE.test(n)) return 'image';
  if (ARCHIVE_EXT_RE.test(n) || /zip|rar|7z|tar|gzip|compressed|archive/.test(m)) return 'archive';
  if (/\.pdf$/i.test(n) || m === 'application/pdf') return 'pdf';
  if (AUDIO_EXT_RE.test(n) || m.startsWith('audio/')) return 'audio';
  if (VIDEO_EXT_RE.test(n) || m.startsWith('video/')) return 'video';
  if (CODE_EXT_RE.test(n)) return 'code';
  if (DOC_EXT_RE.test(n) || m.startsWith('text/')) return 'doc';
  return 'file';
}

export function peekZipEntriesFromFile(filePath, fileSize, maxEntries = 24) {
  try {
    if (!fileSize || fileSize < 22) return null;
    const fd = fs.openSync(filePath, 'r');
    try {
      const tailLen = Math.min(fileSize, 65557);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      fs.readSync(fd, tailBuf, 0, tailLen, fileSize - tailLen);
      let eocdPos = -1;
      for (let i = tailLen - 22; i >= 0; i--) {
        if (tailBuf.readUInt32LE(i) === 0x06054b50) {
          eocdPos = i;
          break;
        }
      }
      if (eocdPos < 0) return null;
      const totalEntries = tailBuf.readUInt16LE(eocdPos + 10);
      const cdSize = tailBuf.readUInt32LE(eocdPos + 12);
      const cdOffset = tailBuf.readUInt32LE(eocdPos + 16);
      if (cdOffset === 0xffffffff || cdSize === 0xffffffff || cdSize <= 0 || cdSize > 16 * 1024 * 1024) {
        return { total: totalEntries, entries: [] };
      }
      const readCdLen = Math.min(cdSize, Math.max(0, fileSize - cdOffset));
      if (readCdLen < 46) return { total: totalEntries, entries: [] };
      const cdBuf = Buffer.allocUnsafe(readCdLen);
      fs.readSync(fd, cdBuf, 0, readCdLen, cdOffset);
      const entries = [];
      let off = 0;
      let count = 0;
      while (off + 46 <= cdBuf.length && count < 2000) {
        if (cdBuf.readUInt32LE(off) !== 0x02014b50) break;
        const nameLen = cdBuf.readUInt16LE(off + 28);
        const extraLen = cdBuf.readUInt16LE(off + 30);
        const commentLen = cdBuf.readUInt16LE(off + 32);
        const nextOff = off + 46 + nameLen + extraLen + commentLen;
        if (nextOff > cdBuf.length) break;
        const nameSlice = cdBuf.subarray(off + 46, off + 46 + nameLen);
        const entryName = nameSlice.toString('utf8');
        if (entryName && entries.length < maxEntries) entries.push(entryName);
        count++;
        off = nextOff;
      }
      return { total: Math.max(totalEntries, count), entries };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function inspectSavedAttachment({ id, name, mimeType, savedPath, sourcePath = '', includeImageData = false }) {
  const st = fs.statSync(savedPath);
  const size = Number(st.size || 0);
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase() || guessMimeFromName(name).split(';')[0];
  const kind = classifyAttachmentKind(name, cleanMime);
  const safeUrlName = encodeURIComponent(path.basename(savedPath));
  const url = `/api/attachments/${id}/${safeUrlName}`;
  const isImage = kind === 'image' && !/\.svg$/i.test(name);

  let content = '';
  let archiveEntries = null;
  let archiveTotal = 0;
  let imageData = '';

  if (isImage && includeImageData && size > 0 && size <= 20 * 1024 * 1024) {
    try {
      imageData = fs.readFileSync(savedPath).toString('base64');
    } catch { /* ignore */ }
  }

  if (/\.zip$/i.test(name) || cleanMime === 'application/zip' || cleanMime === 'application/x-zip-compressed') {
    const zipInfo = peekZipEntriesFromFile(savedPath, size, 24);
    if (zipInfo) {
      archiveEntries = zipInfo.entries;
      archiveTotal = zipInfo.total;
    }
  }

  const mayBeText = !isImage && kind !== 'archive' && kind !== 'pdf' && kind !== 'audio' && kind !== 'video'
    && !/\.(docx?|xlsx?|pptx?|exe|dll|bin|so|dylib|class|pyc|wasm|db|sqlite)$/i.test(name)
    && size > 0 && size <= 512 * 1024;
  if (mayBeText) {
    try {
      const buf = fs.readFileSync(savedPath);
      const probeLen = Math.min(buf.length, 8192);
      let hasNull = false;
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) { hasNull = true; break; }
      }
      if (!hasNull) {
        content = buf.toString('utf8').slice(0, 200000);
      }
    } catch { /* ignore */ }
  }

  return {
    id,
    name,
    size,
    mimeType: cleanMime || 'application/octet-stream',
    kind,
    isImage,
    savedPath,
    ...(sourcePath ? { sourcePath } : {}),
    url,
    ...(content ? { content } : {}),
    ...(archiveEntries && archiveEntries.length ? { archiveEntries, archiveTotal } : {}),
    ...(imageData ? { data: imageData } : {}),
  };
}

export function readSystemClipboardFiles({ platform = process.platform, execFileImpl = execFile } = {}) {
  if (platform === 'win32') {
    return new Promise((resolve) => {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        '$OutputEncoding = [System.Text.Encoding]::UTF8',
        '$list = [System.Windows.Forms.Clipboard]::GetFileDropList()',
        'if ($list -and $list.Count -gt 0) { $list | ForEach-Object { $_ } }',
      ].join('; ');
      execFileImpl(
        'powershell.exe',
        ['-NoProfile', '-Sta', '-Command', ps],
        { encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout) => {
          if (err || !stdout) return resolve([]);
          const paths = String(stdout)
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(0, 20);
          resolve(paths);
        },
      );
    });
  }
  if (platform === 'darwin') {
    return new Promise((resolve) => {
      // 通过 macOS 原生 JXA 读取 NSPasteboard 文件 URL，支持 Finder 多选文件与文件夹复制
      const jxa = [
        'ObjC.import("AppKit");',
        'const pb = $.NSPasteboard.generalPasteboard;',
        'const items = pb.pasteboardItems;',
        'const out = [];',
        'if (items) {',
        '  const n = items.count;',
        '  for (let i = 0; i < n && out.length < 20; i++) {',
        '    const raw = items.objectAtIndex(i).stringForType($.NSPasteboardTypeFileURL);',
        '    if (!raw) continue;',
        '    const u = $.NSURL.URLWithString(raw);',
        '    if (u && u.isFileURL) {',
        '      const fu = u.filePathURL;',
        '      const p = fu ? ObjC.unwrap(fu.path) : ObjC.unwrap(u.path);',
        '      if (p) out.push(String(p));',
        '    }',
        '  }',
        '}',
        'JSON.stringify(out);',
      ].join('\n');
      execFileImpl(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', jxa],
        { encoding: 'utf8', timeout: 8000, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout) => {
          if (err || !stdout) return resolve([]);
          try {
            const arr = JSON.parse(String(stdout).trim());
            resolve(Array.isArray(arr) ? arr.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20) : []);
          } catch {
            resolve([]);
          }
        },
      );
    });
  }
  return Promise.resolve([]);
}

export const readWindowsClipboardFiles = readSystemClipboardFiles;

export function formatAttachmentBytes(bytes) {
  const n = Number(bytes);
  const b = Number.isFinite(n) && n > 0 ? n : 0;
  if (b < 1024) return `${b}B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)}KB`;
  return `${(b / (1024 * 1024)).toFixed(1)}MB`;
}

export function isInsideRootPath(targetPath, rootPath) {
  const t = path.resolve(targetPath);
  const r = path.resolve(rootPath);
  const suffix = r.endsWith(path.sep) ? '' : path.sep;
  if (process.platform === 'win32') {
    const tl = t.toLowerCase();
    const rl = r.toLowerCase();
    return tl === rl || tl.startsWith(rl + suffix);
  }
  return t === r || t.startsWith(r + suffix);
}

// 识别本地路径输入：file:// 链接、#锚点、/C:/ 前缀（仅用于“任意本地路径”类接口）
export function parseLocalPathInput(rawInput) {
  let rawPath = String(rawInput || '').trim();
  if (/^file:\/\//i.test(rawPath)) {
    rawPath = rawPath.replace(/^file:\/+/i, '');
    try { rawPath = decodeURIComponent(rawPath); } catch { /* ignore */ }
  }
  rawPath = rawPath.replace(/#.*$/, '');
  if (/^\/[A-Za-z]:[\\/]/.test(rawPath)) rawPath = rawPath.slice(1);
  return rawPath;
}

// 展开 Windows 8.3 短路径（如 RUNNER~1）与 macOS/POSIX 符号链接（如 /var -> /private/var）；
// 目标文件尚未创建或已删除时，向上找到最近的真实父目录再拼接剩余路径段，避免存在/不存在路径出现口径分裂。
export function resolveRealPath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const tail = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.push(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync.native(cur);
        return path.join(realParent, ...tail.reverse());
      } catch { /* keep walking up */ }
    }
  }
}

// 统一路径守卫：拒绝 UNC / 设备路径（\\?\、\\.\）、NTFS 备用数据流（::$DATA）、段末尾点或空格等别名写法，
// 再取系统真实路径（展开 8.3 短名、符号链接与大小写）。读、写、预览、删除都只拿这个结果做包含与敏感判断；拒绝时返回 ''
export function canonicalLocalPath(rawPath) {
  const raw = String(rawPath || '');
  if (!raw || !raw.trim() || /^[\\/]{2}/.test(raw)) return '';
  if (process.platform === 'win32') {
    if (raw.replace(/^[A-Za-z]:/, '').includes(':')) return '';
    // Reject trailing dots/spaces in ANY segment (incl. the final segment) before trimming or resolving:
    // Win32 silently strips them when opening files, turning "settings.json " into an alias for settings.json.
    if (raw.split(/[\\/]/).some((seg) => seg !== '.' && seg !== '..' && /[. ]$/.test(seg))) return '';
  }
  return resolveRealPath(raw);
}

const UNSAFE_INLINE_MIME_RE = /^(?:text\/html|application\/xhtml\+xml|text\/xml|application\/xml|text\/javascript|application\/javascript)$/i;
export function buildSafeFileHeaders(mime, size, fileName, { forceDownload = false, cacheControl = '' } = {}) {
  const cleanMime = String(mime || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const isUnsafeActive = UNSAFE_INLINE_MIME_RE.test(cleanMime);
  const inline = !forceDownload && !isUnsafeActive && (
    cleanMime.startsWith('image/')
    || cleanMime === 'application/pdf'
    || cleanMime.startsWith('text/')
    || cleanMime.startsWith('audio/')
    || cleanMime.startsWith('video/')
  );
  return {
    'content-type': mime,
    'content-length': size,
    'accept-ranges': 'bytes',
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    ...(cacheControl ? { 'cache-control': cacheControl } : {}),
  };
}

export function serveFileWithRange(req, res, targetPath, baseName, opts = {}) {
  const st = fs.statSync(targetPath);
  if (!st.isFile()) return false;
  const total = st.size;
  const mime = guessMimeFromName(baseName);
  const baseHeaders = {
    ...buildSafeFileHeaders(mime, total, baseName, opts),
    ...(res?._corsOrigin ? { 'access-control-allow-origin': res._corsOrigin, vary: 'Origin' } : {}),
  };
  const rangeHeader = String(req?.headers?.range || '').trim();

  if (rangeHeader && rangeHeader.startsWith('bytes=') && total > 0) {
    const [startRaw, endRaw] = rangeHeader.slice(6).split(',')[0].split('-', 2);
    let start = startRaw ? Number.parseInt(startRaw, 10) : 0;
    let end = endRaw ? Number.parseInt(endRaw, 10) : total - 1;
    if (!startRaw && endRaw) {
      const suffixLen = Number.parseInt(endRaw, 10);
      start = Number.isFinite(suffixLen) ? Math.max(0, total - suffixLen) : 0;
      end = total - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end >= total || start > end) {
      res.writeHead(416, { ...baseHeaders, 'content-length': 0, 'content-range': `bytes */${total}` });
      res.end();
      return true;
    }
    res.writeHead(206, {
      ...baseHeaders,
      'content-range': `bytes ${start}-${end}/${total}`,
      'content-length': end - start + 1,
    });
    if (req.method === 'HEAD') { res.end(); return true; }
    fs.createReadStream(targetPath, { start, end }).pipe(res);
    return true;
  }

  res.writeHead(200, baseHeaders);
  if (req?.method === 'HEAD') { res.end(); return true; }
  fs.createReadStream(targetPath).pipe(res);
  return true;
}
