import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diffLineStats } from './line-diff.mjs';
import { resolveRealPath } from './fs-attachment-utils.mjs';
import { writeFileAtomicSync } from './session-store.mjs';
import { execGitRaw } from './util.mjs';
import {
  isInsideBase,
  isReadOnlyShellCommand,
  extractShellMutatedPaths,
  analyzeTurnToolEvents,
} from './turn-checkpoint-analyzer.mjs';
export { isReadOnlyShellCommand, extractShellMutatedPaths, analyzeTurnToolEvents };

const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB per restorable checkpoint snapshot
const MAX_DIFF_BYTES = 4 * 1024 * 1024; // 4 MB max text file size for line diffing
const MAX_CHECKPOINT_FILES = 120; // cap persisted restore snapshots per turn
const MAX_STAT_FILES = 500; // cap individual file rows in SSE payload (totals stay uncapped)
const MAX_PRE_DIRTY_BYTES = 48 * 1024 * 1024; // RAM cap for cached pre-dirty buffers
const GIT_CAT_BATCH_BYTES = 16 * 1024 * 1024; // max blob payload per git cat-file --batch chunk

const PEER_WRITE_TTL_MS = 30 * 60 * 1000;
const PEER_WRITE_CLOCK_SKEW_MS = 250;

async function runGit(cwd, args, { timeout = 5000, maxBuffer = 16 * 1024 * 1024, encoding = 'utf8' } = {}) {
  const { err, stdout } = await execGitRaw(cwd, args, { timeout, maxBuffer, encoding });
  return err ? { ok: false, out: null, err } : { ok: true, out: stdout };
}

function runGitWithStdin(cwd, args, inputBuf, { timeout = 8000, allowExitCodes = [0] } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const chunks = [];
    let totalBytes = 0;
    const maxBytes = 32 * 1024 * 1024;
    let proc;
    try {
      proc = spawn('git', ['-c', 'core.quotepath=false', ...args], {
        cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (err) {
      resolve({ ok: false, out: null, code: -1, err });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch { /* ignore */ }
      resolve({ ok: false, out: null, code: -1, err: new Error('git timeout') });
    }, timeout);
    proc.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes <= maxBytes) chunks.push(chunk);
    });
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, out: null, code: -1, err });
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const ok = totalBytes <= maxBytes && allowExitCodes.includes(Number(code));
      resolve({ ok, out: ok ? Buffer.concat(chunks, totalBytes) : null, code });
    });
    try {
      proc.stdin.on('error', () => { /* ignore EPIPE */ });
      proc.stdin.end(inputBuf);
    } catch { /* ignore */ }
  });
}

async function gitCatFileBatch(baseDir, headSha, relPaths) {
  const result = new Map();
  if (!headSha || !relPaths.length) return result;
  const safePaths = [];
  const fallbackPaths = [];
  for (const rel of relPaths) {
    if (!rel || rel.includes('\n') || rel.includes('\r')) fallbackPaths.push(rel);
    else safePaths.push(rel);
  }

  if (safePaths.length) {
    const checkInput = Buffer.from(safePaths.map((rel) => `${headSha}:${rel}\n`).join(''), 'utf8');
    const checkRes = await runGitWithStdin(baseDir, ['cat-file', '--batch-check'], checkInput);
    if (checkRes.ok && Buffer.isBuffer(checkRes.out)) {
      const lines = checkRes.out.toString('utf8').split('\n');
      const toFetch = [];
      for (let i = 0; i < safePaths.length && i < lines.length; i += 1) {
        const rel = safePaths[i];
        const line = lines[i].replace(/\r$/, '');
        if (!line || line.endsWith(' missing') || line.endsWith(' ambiguous')) {
          result.set(rel, { exists: false, buf: null, oversized: false, size: 0 });
          continue;
        }
        const sp2 = line.lastIndexOf(' ');
        const sp1 = sp2 > 0 ? line.lastIndexOf(' ', sp2 - 1) : -1;
        const objType = sp1 >= 0 ? line.slice(sp1 + 1, sp2) : '';
        const size = sp2 >= 0 ? Number(line.slice(sp2 + 1)) : NaN;
        if (objType !== 'blob' || !Number.isFinite(size) || size < 0) {
          result.set(rel, { exists: false, buf: null, oversized: false, size: 0 });
          continue;
        }
        if (size > MAX_DIFF_BYTES) {
          result.set(rel, { exists: true, buf: null, oversized: true, size });
          continue;
        }
        toFetch.push({ rel, size });
      }

      // Fetch blobs in bounded chunks so stdout never exceeds maxBytes
      let chunk = [];
      let chunkBytes = 0;
      const flushChunk = async () => {
        if (!chunk.length) return;
        const batchPaths = chunk;
        chunk = [];
        chunkBytes = 0;
        const input = Buffer.from(batchPaths.map((x) => `${headSha}:${x.rel}\n`).join(''), 'utf8');
        const res = await runGitWithStdin(baseDir, ['cat-file', '--batch'], input);
        if (!res.ok || !Buffer.isBuffer(res.out)) {
          for (const x of batchPaths) fallbackPaths.push(x.rel);
          return;
        }
        const outBuf = res.out;
        let pos = 0;
        for (const item of batchPaths) {
          if (pos >= outBuf.length) {
            fallbackPaths.push(item.rel);
            continue;
          }
          const nl = outBuf.indexOf(0x0a, pos);
          if (nl < 0) {
            fallbackPaths.push(item.rel);
            continue;
          }
          const header = outBuf.subarray(pos, nl).toString('utf8').replace(/\r$/, '');
          pos = nl + 1;
          if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
            result.set(item.rel, { exists: false, buf: null, oversized: false, size: 0 });
            continue;
          }
          const sp2 = header.lastIndexOf(' ');
          const sp1 = sp2 > 0 ? header.lastIndexOf(' ', sp2 - 1) : -1;
          const objType = sp1 >= 0 ? header.slice(sp1 + 1, sp2) : '';
          const size = sp2 >= 0 ? Number(header.slice(sp2 + 1)) : NaN;
          if (objType !== 'blob' || !Number.isFinite(size) || size < 0 || pos + size > outBuf.length) {
            fallbackPaths.push(item.rel);
            break;
          }
          result.set(item.rel, {
            exists: true,
            buf: Buffer.from(outBuf.subarray(pos, pos + size)),
            oversized: false,
            size,
          });
          pos += size;
          if (pos < outBuf.length && outBuf[pos] === 0x0a) pos += 1;
        }
      };

      for (const item of toFetch) {
        if (chunk.length && chunkBytes + item.size > GIT_CAT_BATCH_BYTES) {
          await flushChunk();
        }
        chunk.push(item);
        chunkBytes += item.size;
      }
      await flushChunk();
    } else {
      for (const rel of safePaths) fallbackPaths.push(rel);
    }
  }

  for (const rel of fallbackPaths) {
    if (!rel || result.has(rel)) continue;
    const show = await runGit(baseDir, ['show', `${headSha}:${rel}`], { encoding: 'buffer', maxBuffer: MAX_DIFF_BYTES + 4096 });
    if (show.ok && Buffer.isBuffer(show.out)) {
      if (show.out.length <= MAX_DIFF_BYTES) {
        result.set(rel, { exists: true, buf: show.out, oversized: false, size: show.out.length });
      } else {
        result.set(rel, { exists: true, buf: null, oversized: true, size: show.out.length });
      }
    } else {
      result.set(rel, { exists: false, buf: null, oversized: false, size: 0 });
    }
  }
  return result;
}

async function gitCheckIgnoreBatch(baseDir, relPaths) {
  const ignored = new Set();
  if (!relPaths.length) return ignored;
  const input = Buffer.from(relPaths.join('\0'), 'utf8');
  const res = await runGitWithStdin(baseDir, ['check-ignore', '--stdin', '-z'], input, { allowExitCodes: [0, 1] });
  if (res.ok && Buffer.isBuffer(res.out) && res.out.length) {
    for (const raw of res.out.toString('utf8').split('\0')) {
      if (raw) ignored.add(raw.replace(/\\/g, '/'));
    }
    return ignored;
  }
  // Fallback if batch stdin fails
  for (const rel of relPaths) {
    const one = await runGit(baseDir, ['check-ignore', '-q', '--', rel]);
    if (one.ok) ignored.add(rel);
  }
  return ignored;
}

function parsePorcelainZ(raw) {
  const entries = [];
  if (!raw) return entries;
  const parts = String(raw).split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const item = parts[i];
    if (!item || item.length < 4) continue;
    const xy = item.slice(0, 2);
    const filePath = item.slice(3);
    if (!filePath) continue;
    entries.push({ xy, path: filePath.replace(/\\/g, '/') });
    // Renames/copies in -z format have a second NUL-terminated path
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const origPath = parts[i + 1];
      if (origPath) {
        entries.push({ xy: 'D ', path: origPath.replace(/\\/g, '/') });
        i += 1;
      }
    }
  }
  return entries;
}

function checkpointSeqFromId(id) {
  const m = /^cp-[a-z0-9]+-([a-z0-9]+)-[a-z0-9]+$/i.exec(String(id || ''));
  return m ? parseInt(m[1], 36) : null;
}

function detectUtf16Bom(buf) {
  if (!buf || buf.length < 2) return '';
  if (buf[0] === 0xff && buf[1] === 0xfe) return 'utf16le';
  if (buf[0] === 0xfe && buf[1] === 0xff) return 'utf16be';
  return '';
}

function isBinaryBuffer(buf) {
  if (!buf || !buf.length) return false;
  if (detectUtf16Bom(buf)) return false;
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function decodeTextBuffer(buf) {
  if (!buf || !buf.length) return '';
  const bom = detectUtf16Bom(buf);
  if (bom === 'utf16le') return buf.subarray(2).toString('utf16le');
  if (bom === 'utf16be') {
    const body = buf.subarray(2);
    const swapped = Buffer.allocUnsafe(body.length - (body.length % 2));
    for (let i = 0; i < swapped.length; i += 2) {
      swapped[i] = body[i + 1];
      swapped[i + 1] = body[i];
    }
    return swapped.toString('utf16le');
  }
  return buf.toString('utf8');
}

function normalizeTextForGitDiff(text) {
  const s = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return s && !s.endsWith('\n') ? `${s}\n` : s;
}

async function exactGitNumstatDiff(oldText, newText) {
  const tmpDir = os.tmpdir();
  const tag = `agy-diff-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const tmpA = path.join(tmpDir, `${tag}-a.txt`);
  const tmpB = path.join(tmpDir, `${tag}-b.txt`);
  try {
    fs.writeFileSync(tmpA, normalizeTextForGitDiff(oldText), 'utf8');
    fs.writeFileSync(tmpB, normalizeTextForGitDiff(newText), 'utf8');
    const { stdout } = await execGitRaw(tmpDir, ['diff', '--no-index', '--numstat', '--', tmpA, tmpB], {
      timeout: 8000,
      maxBuffer: 2 * 1024 * 1024,
      quotePath: true,
    });
    const m = /^(\d+)\t(\d+)\t/m.exec(String(stdout || ''));
    if (!m) return null;
    return { added: Number(m[1]), removed: Number(m[2]) };
  } catch {
    return null;
  } finally {
    try { fs.unlinkSync(tmpA); } catch { /* ignore */ }
    try { fs.unlinkSync(tmpB); } catch { /* ignore */ }
  }
}

function encodeBuf(buf) {
  if (!buf) return null;
  const needsBase64 = isBinaryBuffer(buf) || Boolean(detectUtf16Bom(buf));
  return needsBase64
    ? { encoding: 'base64', content: buf.toString('base64') }
    : { encoding: 'utf8', content: buf.toString('utf8') };
}

function decodeEntry(entry) {
  if (!entry || entry.existed === false) return null;
  if (entry.encoding === 'base64') return Buffer.from(String(entry.content || ''), 'base64');
  return Buffer.from(String(entry.content || ''), 'utf8');
}

function normalizeRelPath(baseDir, rawPath) {
  if (!rawPath) return '';
  const cleaned = String(rawPath).trim();
  if (!cleaned) return '';
  const realBase = resolveRealPath(baseDir);
  const abs = path.isAbsolute(cleaned) ? resolveRealPath(cleaned) : resolveRealPath(path.resolve(realBase, cleaned));
  if (!isInsideBase(abs, realBase)) return '';
  return path.relative(realBase, abs).replace(/\\/g, '/');
}

function snapshotDiskFile(absPath, { maxBytes = MAX_DIFF_BYTES, allowRead = true } = {}) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return { isFile: false, existed: false, buf: null, size: 0, mtimeMs: 0, oversized: false };
    if (!allowRead || st.size > maxBytes) {
      return { isFile: true, existed: true, buf: null, size: st.size, mtimeMs: st.mtimeMs, oversized: true };
    }
    const buf = fs.readFileSync(absPath);
    return { isFile: true, existed: true, buf, size: st.size, mtimeMs: st.mtimeMs, oversized: false };
  } catch (e) {
    // 只有明确 ENOENT 才视作文件不存在；EBUSY/EPERM/EACCES 等读错一律按「已存在但不可读」保守处理，严禁撤回误删
    if (e && e.code === 'ENOENT') {
      return { isFile: true, existed: false, buf: null, size: 0, mtimeMs: 0, oversized: false };
    }
    return { isFile: true, existed: true, readError: true, buf: null, size: 0, mtimeMs: 0, oversized: true };
  }
}

export function createTurnCheckpointStore({ DATA_DIR, log = () => {} }) {
  const CHECKPOINTS_ROOT = path.join(DATA_DIR, 'checkpoints');
  let checkpointSeq = 0;
  // Cross-session explicit write ownership registry per workspace root:
  // baseDirKey -> Map<relKey, Array<{ sessionId, ts }>>
  // Plus active in-flight turn handles so sibling turns cannot steal files being edited concurrently.
  const peerWriteRegistry = new Map();
  const activeHandles = new Map(); // handle.id -> { sessionId, baseDirKey, ownedKeys: Set }

  const normalizeKey = (p) => (process.platform === 'win32'
    ? String(p || '').replace(/\\/g, '/').toLowerCase()
    : String(p || '').replace(/\\/g, '/'));

  function recordExplicitOwnership(baseDir, rel, sessionId, ts = Date.now(), handle = null) {
    if (!baseDir || !rel || !sessionId) return;
    const dirKey = normalizeKey(path.resolve(baseDir));
    const relKey = normalizeKey(rel);
    if (handle?.id) {
      const act = activeHandles.get(handle.id);
      if (act) act.ownedKeys.add(relKey);
    }
    let dirMap = peerWriteRegistry.get(dirKey);
    if (!dirMap) {
      dirMap = new Map();
      peerWriteRegistry.set(dirKey, dirMap);
    }
    const cutoff = ts - PEER_WRITE_TTL_MS;
    const list = (dirMap.get(relKey) || []).filter((e) => e.ts >= cutoff);
    list.push({ sessionId: String(sessionId), ts });
    dirMap.set(relKey, list.slice(-16));
    if (dirMap.size > 1024) {
      for (const [k, v] of dirMap.entries()) {
        if (!v.some((e) => e.ts >= cutoff)) dirMap.delete(k);
      }
    }
  }

  function isClaimedByPeerDuringTurn(baseDir, rel, sessionId, startedAt, finishedAt) {
    if (!baseDir || !rel || !sessionId) return false;
    const dirKey = normalizeKey(path.resolve(baseDir));
    const relKey = normalizeKey(rel);
    const selfId = String(sessionId);
    for (const act of activeHandles.values()) {
      if (act.sessionId !== selfId && act.baseDirKey === dirKey && act.ownedKeys.has(relKey)) {
        return true;
      }
    }
    const dirMap = peerWriteRegistry.get(dirKey);
    if (!dirMap) return false;
    const list = dirMap.get(relKey);
    if (!list || !list.length) return false;
    const winStart = Math.max(0, Number(startedAt || 0) - PEER_WRITE_CLOCK_SKEW_MS);
    const winEnd = Number(finishedAt || Date.now()) + PEER_WRITE_CLOCK_SKEW_MS;
    return list.some((e) => e.sessionId !== selfId && e.ts >= winStart && e.ts <= winEnd);
  }

  function sessionDir(sessionId) {
    const safeId = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return safeId ? path.join(CHECKPOINTS_ROOT, safeId) : '';
  }

  async function beginTurnCheckpoint({ sessionId, cwd, turnMsgId = '' }) {
    if (!sessionId || !cwd || !fs.existsSync(cwd)) return null;
    const resolvedCwd = resolveRealPath(cwd);
    const handle = {
      id: `cp-${Date.now().toString(36)}-${(checkpointSeq++).toString(36)}-${crypto.randomUUID().slice(0, 6)}`,
      sessionId: String(sessionId),
      turnMsgId: String(turnMsgId || ''),
      cwd: resolvedCwd,
      baseDir: resolvedCwd,
      isGit: false,
      headSha: '',
      preDirtyMap: new Map(), // relPath -> { existed, buf, size, mtimeMs, oversized }
      preWriteMap: new Map(), // explicit tool pre-write snapshots (helps non-git & gitignored edits)
      startedAt: Date.now(),
    };

    try {
      const top = await runGit(resolvedCwd, ['rev-parse', '--show-toplevel']);
      if (top.ok && top.out && String(top.out).trim()) {
        handle.isGit = true;
        handle.baseDir = resolveRealPath(String(top.out).trim());
        const head = await runGit(handle.baseDir, ['rev-parse', '--verify', 'HEAD']);
        if (head.ok && head.out) handle.headSha = String(head.out).trim();
        const st = await runGit(handle.baseDir, ['status', '--porcelain', '-uall', '-z'], { maxBuffer: 32 * 1024 * 1024 });
        if (st.ok && st.out) {
          let cachedBytes = 0;
          for (const item of parsePorcelainZ(st.out)) {
            if (handle.preDirtyMap.has(item.path)) continue;
            const abs = path.resolve(handle.baseDir, item.path);
            if (!isInsideBase(abs, handle.baseDir)) continue;
            const allowRead = cachedBytes < MAX_PRE_DIRTY_BYTES;
            const snap = snapshotDiskFile(abs, { maxBytes: MAX_DIFF_BYTES, allowRead });
            if (!snap.isFile) continue;
            if (snap.buf) cachedBytes += snap.buf.length;
            handle.preDirtyMap.set(item.path, snap);
          }
        }
      }
    } catch (e) {
      log('[checkpoint:begin-err]', e?.message || e);
    }

    activeHandles.set(handle.id, {
      sessionId: handle.sessionId,
      baseDirKey: normalizeKey(path.resolve(handle.baseDir)),
      ownedKeys: new Set(),
    });
    return handle;
  }

  function releaseTurnCheckpoint(handle) {
    if (handle?.id) activeHandles.delete(handle.id);
  }

  /** Record cross-session ownership on any mutating tool start/update/diff without altering preWriteMap. */
  function recordExplicitTouch(handle, absPath) {
    if (!handle || !absPath) return;
    const rel = normalizeRelPath(handle.baseDir, absPath);
    if (!rel) return;
    recordExplicitOwnership(handle.baseDir, rel, handle.sessionId, Date.now(), handle);
  }

  /** Claim workspace file paths referenced by a mutating shell command immediately on tool start. */
  function recordShellTouch(handle, rawCommand) {
    if (!handle || !rawCommand) return;
    const touched = extractShellMutatedPaths(rawCommand, handle.baseDir);
    const now = Date.now();
    for (const abs of touched) {
      const rel = normalizeRelPath(handle.baseDir, abs);
      if (rel) recordExplicitOwnership(handle.baseDir, rel, handle.sessionId, now, handle);
    }
  }

  /** Snapshot a file right before a tool edits/writes/deletes it (helps non-Git workspaces & gitignored files). */
  function recordPreWrite(handle, absPath) {
    if (!handle || !absPath) return;
    const rel = normalizeRelPath(handle.baseDir, absPath);
    if (!rel) return;
    recordExplicitOwnership(handle.baseDir, rel, handle.sessionId, Date.now(), handle);
    if (handle.preWriteMap.has(rel)) return;
    const abs = path.resolve(handle.baseDir, rel);
    const snap = snapshotDiskFile(abs, { maxBytes: MAX_DIFF_BYTES, allowRead: true });
    if (!snap.isFile) return;
    handle.preWriteMap.set(rel, {
      existed: Boolean(snap.existed),
      buf: snap.buf,
      size: snap.size,
      mtimeMs: snap.mtimeMs,
      oversized: Boolean(snap.oversized),
      ...(snap.readError ? { readError: true } : {}),
    });
  }

  /** Fallback for non-Git ACP tool diffs when the tool emitted oldText before we could snapshot disk. */
  function recordPreText(handle, absPath, oldText, { kind = '' } = {}) {
    if (!handle || !absPath || oldText == null) return;
    const rel = normalizeRelPath(handle.baseDir, absPath);
    if (!rel) return;
    recordExplicitOwnership(handle.baseDir, rel, handle.sessionId, Date.now(), handle);
    if (handle.isGit || handle.preWriteMap.has(rel)) return;
    const text = String(oldText);
    const kindLc = String(kind || '').toLowerCase();
    // 绝不凭 oldText === '' && kind === 'write' 猜测原文件不存在（会误删既有 0 字节空文件）；
    // 仅在显式 create 且 lstat 明确返回 ENOENT 时记为 existed:false。
    const abs = path.resolve(handle.baseDir, rel);
    if (kindLc === 'create') {
      let confirmedMissing = false;
      try { fs.lstatSync(abs); } catch (e) { if (e && e.code === 'ENOENT') confirmedMissing = true; }
      if (confirmedMissing) {
        handle.preWriteMap.set(rel, { existed: false, buf: null, size: 0, mtimeMs: 0, oversized: false });
        return;
      }
    }
    const buf = Buffer.from(text, 'utf8');
    handle.preWriteMap.set(rel, {
      existed: true,
      buf: buf.length <= MAX_DIFF_BYTES ? buf : null,
      size: buf.length,
      mtimeMs: 0,
      oversized: buf.length > MAX_DIFF_BYTES,
    });
  }

  async function finalizeTurnCheckpoint(handle, { toolFiles = [], scanWorkspace = true } = {}) {
    if (!handle || !handle.sessionId) return null;
    try {
    const finalizedAt = Date.now();
    const candidateRelPaths = new Set();
    const ownExplicitKeys = new Set();

    for (const raw of (Array.isArray(toolFiles) ? toolFiles : [])) {
      const rel = normalizeRelPath(handle.baseDir, raw);
      if (rel) {
        candidateRelPaths.add(rel);
        ownExplicitKeys.add(normalizeKey(rel));
        recordExplicitOwnership(handle.baseDir, rel, handle.sessionId, finalizedAt, handle);
      }
    }
    for (const rel of handle.preWriteMap.keys()) {
      candidateRelPaths.add(rel);
      ownExplicitKeys.add(normalizeKey(rel));
      recordExplicitOwnership(handle.baseDir, rel, handle.sessionId, finalizedAt, handle);
    }

    // Only sweep the whole repository when this turn ran unscoped mutating tools (shell/MCP).
    // Read-only or pathed-edit turns must not absorb concurrent edits from other sessions
    // sharing the same working directory into their diff stats or restorable snapshots.
    if (handle.isGit && scanWorkspace) {
      const addScannedPath = (rel) => {
        if (!rel) return;
        if (!ownExplicitKeys.has(normalizeKey(rel))
          && isClaimedByPeerDuringTurn(handle.baseDir, rel, handle.sessionId, handle.startedAt, finalizedAt)) {
          return;
        }
        candidateRelPaths.add(rel);
      };
      try {
        const stAfter = await runGit(handle.baseDir, ['status', '--porcelain', '-uall', '-z'], { maxBuffer: 32 * 1024 * 1024 });
        if (stAfter.ok && stAfter.out) {
          for (const item of parsePorcelainZ(stAfter.out)) {
            addScannedPath(item.path);
          }
        }
        if (handle.headSha) {
          const headAfter = await runGit(handle.baseDir, ['rev-parse', '--verify', 'HEAD']);
          const afterSha = headAfter.ok && headAfter.out ? String(headAfter.out).trim() : '';
          if (afterSha && afterSha !== handle.headSha) {
            const diffNames = await runGit(handle.baseDir, ['diff', '--no-renames', '--name-only', '-z', handle.headSha, afterSha], { maxBuffer: 32 * 1024 * 1024 });
            if (diffNames.ok && diffNames.out) {
              for (const rel of String(diffNames.out).split('\0').filter(Boolean)) {
                addScannedPath(rel.replace(/\\/g, '/'));
              }
            }
          }
        }
      } catch (e) {
        log('[checkpoint:git-scan-err]', e?.message || e);
      }
      // Also check files that were dirty before turn (in case the turn reverted/deleted/edited them)
      for (const rel of handle.preDirtyMap.keys()) {
        addScannedPath(rel);
      }
    }

    if (!candidateRelPaths.size) return null;

    const sortedCandidates = [...candidateRelPaths].sort();

    // Batch-fetch pre-turn HEAD blobs for Git candidates not already in preWriteMap or preDirtyMap
    let headBlobs = new Map();
    let ignoredSet = new Set();
    if (handle.isGit) {
      const needHeadLookup = sortedCandidates.filter((rel) => !handle.preWriteMap.has(rel) && !handle.preDirtyMap.has(rel));
      if (needHeadLookup.length) {
        if (handle.headSha) {
          headBlobs = await gitCatFileBatch(handle.baseDir, handle.headSha, needHeadLookup);
        }
        const needIgnoreCheck = needHeadLookup.filter((rel) => {
          const blob = headBlobs.get(rel);
          return !blob || !blob.exists;
        });
        if (needIgnoreCheck.length) {
          ignoredSet = await gitCheckIgnoreBatch(handle.baseDir, needIgnoreCheck);
        }
      }
    }

    const entries = [];
    const fileStats = [];
    let totalAdded = 0;
    let totalRemoved = 0;

    for (const rel of sortedCandidates) {
      const abs = path.resolve(handle.baseDir, rel);
      if (!isInsideBase(abs, handle.baseDir)) continue;

      const curSnap = snapshotDiskFile(abs, { maxBytes: MAX_DIFF_BYTES, allowRead: true });
      if (!curSnap.isFile || curSnap.readError) continue;

      // Determine exact pre-turn state of this file
      let preKnown = false;
      let preExisted = false;
      let preBuf = null;
      let preOversized = false;
      let preSize = 0;
      let preMtimeMs = 0;

      if (handle.isGit && handle.preDirtyMap.has(rel)) {
        const rec = handle.preDirtyMap.get(rel);
        preKnown = true;
        preExisted = Boolean(rec?.existed);
        preBuf = rec?.buf || null;
        preOversized = Boolean(rec?.oversized);
        preSize = Number(rec?.size || 0);
        preMtimeMs = Number(rec?.mtimeMs || 0);
      } else if (handle.preWriteMap.has(rel)) {
        const rec = handle.preWriteMap.get(rel);
        if (rec.readError) continue;
        preKnown = true;
        preExisted = Boolean(rec.existed);
        preBuf = rec.buf || null;
        preOversized = Boolean(rec.oversized);
        preSize = Number(rec.size || 0);
        preMtimeMs = Number(rec.mtimeMs || 0);
      } else if (handle.isGit) {
        const blob = headBlobs.get(rel);
        if (blob && blob.exists) {
          preKnown = true;
          preExisted = true;
          preBuf = blob.buf || null;
          preOversized = Boolean(blob.oversized);
          preSize = Number(blob.size || 0);
        } else {
          // 不在 preWriteMap/preDirtyMap/HEAD 里的 gitignored 文件无法区分是本轮新建还是早已存在，禁止误判为 created 防还原误删
          if (ignoredSet.has(rel)) continue;
          // Did not exist in HEAD and wasn't in preDirtyMap -> newly created during this turn
          preKnown = true;
          preExisted = false;
          preBuf = null;
        }
      }

      if (!preKnown) continue;

      // Skip truly unchanged files
      if (!preExisted && !curSnap.existed) continue;
      if (preExisted && curSnap.existed) {
        if (preBuf && curSnap.buf && preBuf.equals(curSnap.buf)) continue;
        if (preOversized && curSnap.oversized && preSize === curSnap.size && preMtimeMs > 0 && preMtimeMs === curSnap.mtimeMs) continue;
        if (preOversized && !preBuf && preSize === curSnap.size && preMtimeMs > 0 && preMtimeMs === curSnap.mtimeMs) continue;
      }

      const action = !preExisted ? 'created' : (!curSnap.existed ? 'deleted' : 'modified');
      if (preExisted && !preBuf && !preOversized) continue;
      const isOversized = Boolean(preOversized || curSnap.oversized);
      const isBinary = Boolean(
        !isOversized && (
          (preBuf && isBinaryBuffer(preBuf))
          || (curSnap.buf && isBinaryBuffer(curSnap.buf))
        ),
      );

      let added = 0;
      let removed = 0;
      let approximate = false;
      if (!isBinary && !isOversized) {
        const oldText = preExisted && preBuf ? decodeTextBuffer(preBuf) : '';
        const newText = curSnap.existed && curSnap.buf ? decodeTextBuffer(curSnap.buf) : '';
        const st = diffLineStats(oldText, newText);
        added = st.added;
        removed = st.removed;
        approximate = Boolean(st.approximate);
        if (approximate) {
          const exactGit = await exactGitNumstatDiff(oldText, newText);
          if (exactGit) {
            added = exactGit.added;
            removed = exactGit.removed;
            approximate = false;
          }
        }
      }

      // Persist restorable snapshot up to MAX_CHECKPOINT_FILES & MAX_FILE_BYTES
      const postExisted = Boolean(curSnap.existed);
      const postHash = (postExisted && curSnap.buf)
        ? crypto.createHash('sha1').update(curSnap.buf).digest('hex')
        : null;
      const postSize = postExisted ? Number(curSnap.size || curSnap.buf?.length || 0) : 0;
      const postMtimeMs = postExisted ? Number(curSnap.mtimeMs || 0) : 0;
      let restorable = false;
      let unrestorableReason = '';
      if (entries.length < MAX_CHECKPOINT_FILES) {
        if (preExisted && preBuf && preBuf.length <= MAX_FILE_BYTES) {
          const enc = encodeBuf(preBuf);
          entries.push({
            path: rel,
            existed: true,
            action,
            encoding: enc.encoding,
            content: enc.content,
            postExisted,
            ...(postHash ? { postHash } : {}),
            ...(postExisted && !postHash ? { postSize, postMtimeMs } : {}),
          });
          restorable = true;
        } else if (!preExisted && curSnap.existed) {
          // 撤回新建文件只需删除，不需在检查点里保存正文，任何体积均完全可恢复。
          entries.push({
            path: rel,
            existed: false,
            action: 'created',
            postExisted,
            ...(postHash ? { postHash } : {}),
            ...(postExisted && !postHash ? { postSize, postMtimeMs } : {}),
          });
          restorable = true;
        } else {
          unrestorableReason = 'too_large';
        }
      } else {
        unrestorableReason = 'limit_exceeded';
      }

      totalAdded += added;
      totalRemoved += removed;
      recordExplicitOwnership(handle.baseDir, rel, handle.sessionId, finalizedAt, handle);
      fileStats.push({
        path: rel,
        action,
        added,
        removed,
        ...(!restorable ? { restorable: false } : {}),
        ...(unrestorableReason ? { unrestorableReason } : {}),
        ...(isOversized ? { oversized: true } : {}),
        ...(isBinary ? { binary: true } : {}),
        ...(approximate ? { approximate: true } : {}),
      });
    }

    if (!fileStats.length && !entries.length) return null;
    for (const fsRow of fileStats) {
      if (fsRow?.path) recordExplicitOwnership(handle.baseDir, fsRow.path, handle.sessionId, finalizedAt, handle);
    }

    const unrestorableFiles = fileStats
      .filter((f) => f.restorable === false)
      .map((f) => ({
        path: f.path,
        reason: f.unrestorableReason === 'too_large'
          ? '文件超过 2MB 未备份快照'
          : (f.unrestorableReason === 'limit_exceeded' ? '超出单轮快照文件数上限未备份' : '未备份快照'),
      }));
    const unrestorableCount = unrestorableFiles.length;
    // 二进制 / 超大 / 退化近似文件不计算精确行数，必须算作「未统计」，
    // 否则卡片会把「没算」显示成「没改」。
    const unmeasuredCount = fileStats.filter((f) => f.binary || f.oversized || f.approximate).length;
    const linesExact = unmeasuredCount === 0 && fileStats.length <= MAX_STAT_FILES;
    const allRestorable = unrestorableCount === 0;
    const incomplete = !allRestorable || !linesExact;

    const createdAt = Date.now();
    let savedId = null;
    if (entries.length || unrestorableFiles.length) {
      const dir = sessionDir(handle.sessionId);
      if (dir) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          const record = {
            id: handle.id,
            sessionId: handle.sessionId,
            turnMsgId: handle.turnMsgId,
            cwd: handle.cwd,
            baseDir: handle.baseDir,
            isGit: handle.isGit,
            createdAt,
            restoredAt: null,
            files: entries,
            ...(unrestorableFiles.length ? { unrestorableFiles } : {}),
          };
          const filePath = path.join(dir, `${handle.id}.json`);
          writeFileAtomicSync(filePath, JSON.stringify(record));
          savedId = handle.id;
        } catch (e) {
          log('[checkpoint:save-err]', e?.message || e);
        }
      }
    }

    for (const st of fileStats) {
      if (st?.path) recordExplicitOwnership(handle.baseDir, st.path, handle.sessionId, finalizedAt, handle);
    }

    return {
      id: savedId,
      turnMsgId: handle.turnMsgId,
      baseDir: handle.baseDir,
      createdAt,
      count: entries.length,
      totalFiles: fileStats.length,
      totalAdded,
      totalRemoved,
      exact: !incomplete,
      linesExact,
      restorable: allRestorable,
      unrestorableCount,
      unmeasuredCount,
      ...(incomplete ? { incomplete: true } : {}),
      isGit: handle.isGit,
      scope: (handle.isGit && scanWorkspace) ? 'workspace' : 'tool_only',
      files: fileStats.slice(0, MAX_STAT_FILES),
    };
    } finally {
      activeHandles.delete(handle.id);
    }
  }

  function loadCheckpoint(sessionId, checkpointId) {
    const dir = sessionDir(sessionId);
    const safeCp = String(checkpointId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!dir || !safeCp) return null;
    const filePath = path.join(dir, `${safeCp}.json`);
    if (!fs.existsSync(filePath)) return null;
    try {
      return { filePath, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) };
    } catch {
      return null;
    }
  }

  function detectPostTurnConflict(entry, abs) {
    if (!entry || typeof entry !== 'object') return '';
    if (entry.postHash) {
      if (!fs.existsSync(abs)) return '该文件在回合结束后已被手动删除或移动';
      try {
        const curBuf = fs.readFileSync(abs);
        const curHash = crypto.createHash('sha1').update(curBuf).digest('hex');
        if (curHash !== entry.postHash) return '该文件在回合结束后被手动修改过';
      } catch {
        return '无法读取当前文件以校验回合后改动';
      }
      return '';
    }
    if (entry.postExisted === true && Number(entry.postSize) > 0) {
      if (!fs.existsSync(abs)) return '该文件在回合结束后已被手动删除或移动';
      try {
        const st = fs.statSync(abs);
        if (Number(st.size) !== Number(entry.postSize)) return '该文件在回合结束后被手动修改过';
        if (Number(entry.postMtimeMs) > 0 && Math.abs(Number(st.mtimeMs) - Number(entry.postMtimeMs)) > 1500) {
          return '该文件在回合结束后被手动修改过';
        }
      } catch {
        return '无法读取当前文件以校验回合后改动';
      }
      return '';
    }
    if (entry.postExisted === false && fs.existsSync(abs)) {
      return '该文件在回合结束后被手动重新创建';
    }
    return '';
  }

  function prevalidateCheckpointPlan(loadedList, { force = false } = {}) {
    const skipped = [];
    const conflicts = [];
    const plans = [];
    const checkedAbsKeys = new Set();

    for (const item of loadedList) {
      if (!item?.loaded?.data) {
        skipped.push({ checkpointId: item?.checkpointId || '', reason: '未找到该回合的检查点快照（可能已被清理）' });
        continue;
      }
      const { filePath, data } = item.loaded;
      const baseDir = path.resolve(String(data.baseDir || data.cwd || ''));
      if (!baseDir || !fs.existsSync(baseDir)) {
        skipped.push({ checkpointId: data.id || item.checkpointId, reason: '原工作区目录已不存在，无法还原' });
        continue;
      }
      for (const u of (Array.isArray(data.unrestorableFiles) ? data.unrestorableFiles : [])) {
        if (u?.path) skipped.push({ path: String(u.path), reason: String(u.reason || '未备份快照') });
      }
      const ops = [];
      for (const entry of (Array.isArray(data.files) ? data.files : [])) {
        const rel = String(entry.path || '').replace(/\\/g, '/');
        const abs = path.resolve(baseDir, rel);
        if (!rel || !isInsideBase(abs, baseDir)) {
          skipped.push({ path: rel, reason: '路径越界' });
          continue;
        }
        const absKey = process.platform === 'win32' ? abs.toLowerCase() : abs;
        if (!force && !checkedAbsKeys.has(absKey)) {
          checkedAbsKeys.add(absKey);
          const conflictReason = detectPostTurnConflict(entry, abs);
          if (conflictReason) {
            conflicts.push({ path: rel, reason: conflictReason });
            continue;
          }
        }
        let buf = null;
        if (entry.existed) {
          try {
            buf = decodeEntry(entry);
          } catch (e) {
            skipped.push({ path: rel, reason: e?.message || '快照解码失败' });
            continue;
          }
        }
        ops.push({ entry, rel, abs, buf });
      }
      plans.push({ filePath, data, baseDir, ops });
    }
    return { plans, skipped, conflicts };
  }

  function applyValidatedCheckpointPlan(plan) {
    const { filePath, data, baseDir, ops } = plan;
    const restored = [];
    const removed = [];
    const skipped = [];
    for (const { entry, rel, abs, buf } of ops) {
      try {
        if (entry.existed) {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          writeFileAtomicSync(abs, buf);
          restored.push(rel);
        } else if (fs.existsSync(abs)) {
          fs.unlinkSync(abs);
          removed.push(rel);
          let parent = path.dirname(abs);
          while (parent && isInsideBase(parent, baseDir)) {
            try {
              if (fs.readdirSync(parent).length === 0) {
                fs.rmdirSync(parent);
                parent = path.dirname(parent);
              } else {
                break;
              }
            } catch { break; }
          }
        }
      } catch (e) {
        skipped.push({ path: rel, reason: e?.message || '写入失败' });
      }
    }
    try {
      data.restoredAt = Date.now();
      fs.writeFileSync(filePath, JSON.stringify(data), 'utf8');
    } catch { /* ignore */ }
    return { restored, removed, skipped, restoredAt: data.restoredAt, checkpointId: data.id };
  }

  function restoreTurnCheckpoint({ sessionId, checkpointId, force = false }) {
    const loaded = loadCheckpoint(sessionId, checkpointId);
    if (!loaded || !loaded.data) {
      return { ok: false, error: '未找到该回合的检查点快照（可能已被清理）' };
    }
    // 原子预检：先校验全部文件（含 >2MB 未备份项、越界路径与回合后手动改动冲突），确认通过后再统一写盘
    const { plans, skipped: preSkipped, conflicts } = prevalidateCheckpointPlan(
      [{ checkpointId, loaded }],
      { force: Boolean(force) },
    );
    if (conflicts.length > 0 && !force) {
      return {
        ok: false,
        partial: false,
        conflict: true,
        conflicts,
        skipped: conflicts,
        checkpointId: loaded.data.id,
        restored: [],
        removed: [],
        error: `检测到 ${conflicts.length} 个文件在回合结束后被手动修改，已中止撤回以免覆盖：${conflicts.slice(0, 3).map((x) => x.path).join('、')}`,
      };
    }
    if (preSkipped.length > 0) {
      return {
        ok: false,
        partial: false,
        checkpointId: loaded.data.id,
        restored: [],
        removed: [],
        skipped: preSkipped,
        error: `有 ${preSkipped.length} 个文件无法还原，未修改任何磁盘文件：${preSkipped.slice(0, 3).map((x) => `${x.path || x.checkpointId}(${x.reason})`).join('、')}`,
      };
    }
    const applied = applyValidatedCheckpointPlan(plans[0]);
    const hasSkipped = applied.skipped.length > 0;
    return {
      ok: !hasSkipped,
      ...(hasSkipped ? {
        partial: (applied.restored.length + applied.removed.length) > 0,
        error: `有 ${applied.skipped.length} 个文件还原失败：${applied.skipped.slice(0, 3).map((x) => `${x.path}(${x.reason})`).join('、')}`,
      } : {}),
      checkpointId: applied.checkpointId,
      restored: applied.restored,
      removed: applied.removed,
      skipped: applied.skipped,
      restoredAt: applied.restoredAt,
    };
  }

  function restoreTurnCheckpoints({ sessionId, checkpointIds, force = false }) {
    const ids = [];
    const seen = new Set();
    for (const rawId of (Array.isArray(checkpointIds) ? checkpointIds : [])) {
      const id = String(rawId || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    const loadedById = new Map();
    const orderInfo = new Map(ids.map((id, idx) => {
      const loaded = loadCheckpoint(sessionId, id);
      loadedById.set(id, loaded);
      const createdAt = Number(loaded?.data?.createdAt);
      const hasTs = Number.isFinite(createdAt) && createdAt > 0;
      return [id, { idx, createdAt: hasTs ? createdAt : null, seq: hasTs ? checkpointSeqFromId(loaded.data.id || id) : null }];
    }));
    const orderedIds = [...ids].sort((a, b) => {
      const ia = orderInfo.get(a);
      const ib = orderInfo.get(b);
      if (ia.createdAt !== null && ib.createdAt !== null && ia.createdAt !== ib.createdAt) {
        return ib.createdAt - ia.createdAt;
      }
      if (ia.createdAt === null || ib.createdAt === null) return ib.idx - ia.idx;
      if (ia.seq !== null && ib.seq !== null && ia.seq !== ib.seq) return ib.seq - ia.seq;
      return ib.idx - ia.idx;
    });

    const loadedList = orderedIds.map((id) => ({ checkpointId: id, loaded: loadedById.get(id) }));
    const { plans, skipped: preSkipped, conflicts } = prevalidateCheckpointPlan(loadedList, { force: Boolean(force) });
    if (conflicts.length > 0 && !force) {
      return {
        ok: false,
        partial: false,
        conflict: true,
        conflicts,
        skipped: conflicts,
        restoredCheckpoints: 0,
        restored: [],
        removed: [],
        count: 0,
        error: `检测到 ${conflicts.length} 个文件在回合结束后被手动修改，已中止撤回以免覆盖：${conflicts.slice(0, 3).map((x) => x.path).join('、')}`,
      };
    }
    const realPreSkipped = preSkipped.filter((sk) => sk && (sk.path || !/未找到该回合的检查点快照/.test(String(sk.reason || ''))));
    if (realPreSkipped.length > 0) {
      return {
        ok: false,
        partial: false,
        restoredCheckpoints: 0,
        restored: [],
        removed: [],
        skipped: preSkipped,
        count: 0,
        error: `有 ${realPreSkipped.length} 个文件无法还原，未修改任何磁盘文件：${realPreSkipped.slice(0, 3).map((x) => `${x.path || x.checkpointId}(${x.reason})`).join('、')}`,
      };
    }
    if (preSkipped.length > 0 && plans.length === 0) {
      return {
        ok: false,
        partial: false,
        restoredCheckpoints: 0,
        restored: [],
        removed: [],
        skipped: preSkipped,
        count: 0,
        error: `有 ${preSkipped.length} 项文件还原失败，已保留检查点以便重试`,
      };
    }

    const restoredSet = new Set();
    const removedSet = new Set();
    const skipped = [...preSkipped];
    let restoredCheckpoints = 0;
    for (const plan of plans) {
      const r = applyValidatedCheckpointPlan(plan);
      for (const p of r.restored) {
        removedSet.delete(p);
        restoredSet.add(p);
      }
      for (const p of r.removed) {
        restoredSet.delete(p);
        removedSet.add(p);
      }
      if (r.skipped.length) {
        for (const sk of r.skipped) skipped.push(sk);
      } else {
        restoredCheckpoints += 1;
      }
    }
    const allOk = skipped.length === 0 && (restoredCheckpoints > 0 || ids.length === 0);
    return {
      ok: allOk,
      ...(allOk ? {} : {
        partial: (restoredSet.size + removedSet.size) > 0,
        error: `有 ${skipped.length} 项文件还原失败，已保留检查点以便重试`,
      }),
      restoredCheckpoints,
      restored: [...restoredSet],
      removed: [...removedSet],
      skipped,
      count: restoredSet.size + removedSet.size,
    };
  }

  function deleteCheckpoints({ sessionId, checkpointIds }) {
    const dir = sessionDir(sessionId);
    if (!dir || !fs.existsSync(dir)) return;
    for (const rawId of (Array.isArray(checkpointIds) ? checkpointIds : [])) {
      const safeCp = String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!safeCp) continue;
      try {
        const fp = path.join(dir, `${safeCp}.json`);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch { /* ignore */ }
    }
  }

  function deleteSessionCheckpoints(sessionId) {
    const dir = sessionDir(sessionId);
    if (!dir || !fs.existsSync(dir)) return;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  return {
    CHECKPOINTS_ROOT,
    beginTurnCheckpoint,
    releaseTurnCheckpoint,
    recordExplicitTouch,
    recordShellTouch,
    recordPreWrite,
    recordPreText,
    finalizeTurnCheckpoint,
    loadCheckpoint,
    restoreTurnCheckpoint,
    restoreTurnCheckpoints,
    deleteCheckpoints,
    deleteSessionCheckpoints,
  };
}
