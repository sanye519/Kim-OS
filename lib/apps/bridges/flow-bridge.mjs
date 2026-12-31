import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { json, readBody } from '../../proxy-http.mjs';
import { createBridgeCore, createBridgeJobRunner, createInternalBridgeRouteHandler, embedVersionAtLeast, parseBoolFlag } from './bridge-core.mjs';

const MAX_UPLOAD_BYTES = 150 * 1024 * 1024; // 150 MB for Veo videos
const MAX_REF_IMAGES = 4;
const MAX_REF_IMAGE_BYTES = 12 * 1024 * 1024; // 12 MB per reference image
const DEFAULT_INSPECT_TIMEOUT_MS = 25000;
const DEFAULT_IDLE_NO_PROGRESS_MS = 10 * 60 * 1000;
const SYNC_HANDOFF_MS = 145000;
const MAX_STATUS_WAIT_MS = 145000;
const SSE_DISCONNECT_GRACE_MS = 90000;
const MAX_JOB_HISTORY = 30;
const REQUIRED_FLOW_EMBED_V = 3;
const CAPTURE_EMBED_VERSION = '1.9.4';

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
};

const EXT_TO_IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

export function sanitizeFlowSlug(raw, fallback = 'asset') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 36);
  return cleaned || fallback;
}

export function resolveFlowOutputDir(baseCwd, rawOutputDir = 'flow-outputs') {
  const root = path.resolve(String(baseCwd || process.cwd()));
  const sub = String(rawOutputDir || 'flow-outputs').trim() || 'flow-outputs';
  const target = path.isAbsolute(sub) ? path.resolve(sub) : path.resolve(root, sub);
  const rel = path.relative(root, target);
  const escapesRoot = rel.startsWith('..') || path.isAbsolute(rel);
  if (escapesRoot) {
    throw new Error('output_dir 必须位于当前工作区内');
  }
  return target;
}

function formatCompactTimestamp(ts = Date.now()) {
  const d = new Date(ts);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}

const SAFE_FLOW_MEDIA_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.mp4', '.webm', '.mov', '.mp3', '.wav']);
function inferExtension(mimeType = '', fileName = '', kind = 'image') {
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (MIME_TO_EXT[cleanMime]) return MIME_TO_EXT[cleanMime];
  const extFromName = path.extname(String(fileName || '')).toLowerCase();
  if (extFromName && SAFE_FLOW_MEDIA_EXTS.has(extFromName)) return extFromName;
  return kind === 'video' ? '.mp4' : '.png';
}

function readImageDimensions(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    if (n < 24) return null;
    // PNG
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    // WebP (RIFF....WEBP)
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8 ' && n >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === 'VP8L' && n >= 25) {
        const b0 = buf[21];
        const b1 = buf[22];
        const b2 = buf[23];
        const b3 = buf[24];
        return {
          width: 1 + (((b1 & 0x3f) << 8) | b0),
          height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
        };
      }
      if (chunk === 'VP8X' && n >= 30) {
        return {
          width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
          height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
        };
      }
    }
    // JPEG
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2;
      while (off + 9 < n) {
        if (buf[off] !== 0xff) break;
        const marker = buf[off + 1];
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          off += 2;
          continue;
        }
        const len = buf.readUInt16BE(off + 2);
        if (len < 2) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
        }
        off += 2 + len;
      }
    }
  } catch { /* ignore */ }
  return null;
}

function loadReferenceImages(baseCwd, rawPaths = []) {
  const list = Array.isArray(rawPaths) ? rawPaths : [];
  if (!list.length) return [];
  const root = path.resolve(String(baseCwd || process.cwd()));
  const out = [];
  for (const raw of list.slice(0, MAX_REF_IMAGES)) {
    const pStr = String(raw || '').trim();
    if (!pStr) continue;
    const full = path.isAbsolute(pStr) ? path.resolve(pStr) : path.resolve(root, pStr);
    if (!fs.existsSync(full)) {
      throw new Error(`参考图片不存在: ${pStr}`);
    }
    const st = fs.statSync(full);
    if (!st.isFile()) {
      throw new Error(`参考图片不是有效文件: ${pStr}`);
    }
    if (st.size <= 0 || st.size > MAX_REF_IMAGE_BYTES) {
      throw new Error(`参考图片大小超出限制 (1B - 12MB): ${path.basename(full)}`);
    }
    const ext = path.extname(full).toLowerCase();
    const mimeType = EXT_TO_IMAGE_MIME[ext];
    if (!mimeType) {
      throw new Error(`不支持的参考图片格式 (${ext || 'unknown'}): ${path.basename(full)}`);
    }
    const buf = fs.readFileSync(full);
    out.push({
      name: path.basename(full),
      mimeType,
      bytes: buf.length,
      dataBase64: buf.toString('base64'),
    });
  }
  return out;
}

function writeRawBodyToFile(req, destPath, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
    const ws = fs.createWriteStream(tmpPath);
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { ws.destroy(); } catch { /* ignore */ }
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        fail(new Error(`上传媒体超过上限 (${Math.round(maxBytes / 1024 / 1024)}MB)`));
        return;
      }
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => { if (!settled) req.resume(); });
      }
    });

    req.on('error', fail);
    req.on('aborted', () => fail(new Error('上传连接中断')));
    ws.on('error', fail);
    req.on('end', () => {
      if (settled) return;
      ws.end();
    });
    ws.on('finish', () => {
      if (settled) return;
      if (total <= 0) {
        return fail(new Error('上传的媒体内容为空'));
      }
      try {
        fs.renameSync(tmpPath, destPath);
        settled = true;
        resolve(total);
      } catch (e) {
        fail(e);
      }
    });
  });
}

export function createFlowBridgeService({
  validCwd,
  settings,
  resolveInternalSession = null,
  historyFile = '',
  idleTimeoutMs = DEFAULT_IDLE_NO_PROGRESS_MS,
  log = () => {},
} = {}) {
  const effectiveIdleTimeoutMs = Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0
    ? Math.max(50, Math.round(Number(idleTimeoutMs)))
    : 0;

  let runner;
  const core = createBridgeCore({
    historyFile,
    maxJobHistory: MAX_JOB_HISTORY,
    sseDisconnectGraceMs: SSE_DISCONNECT_GRACE_MS,
    clientIdPrefix: 'fc',
    embedVField: 'flowEmbedV',
    requiredEmbedV: REQUIRED_FLOW_EMBED_V,
    mountField: 'flowMounted',
    urlField: 'flowUrl',
    disconnectError: '执行 Flow 任务的桌面端网页标签页已关闭或刷新',
    buildPublicState: () => runner ? runner.buildPublicState() : { busy: false, activeCount: 0, activeJobs: [], primaryJob: null },
    buildDisconnectFailure: (job) => ({ savedFiles: job.savedFiles }),
    log,
  });
  const { jobs, broadcastState, closeAll } = core;

  function resolveEffectiveCwd(rawCwd, sessionObj = null) {
    const candidates = [rawCwd, sessionObj?.cwd, settings?.cwd, process.cwd()];
    for (const c of candidates) {
      const s = String(c || '').trim();
      if (!s) continue;
      if (typeof validCwd === 'function' ? validCwd(s) : fs.existsSync(s)) {
        return path.resolve(s);
      }
    }
    return path.resolve(process.cwd());
  }

  runner = createBridgeJobRunner(core, {
    logPrefix: '[flow-bridge]',
    serviceLabel: 'Google Flow',
    statusTool: 'flow_status',
    jobPrefix: 'flw',
    primaryAction: 'generate',
    requiredEmbedVersion: '1.7.0',
    embedVField: 'flowEmbedV',
    requiredEmbedV: REQUIRED_FLOW_EMBED_V,
    mountField: 'flowMounted',
    urlField: 'flowUrl',
    inspectStage: '正在检测 Flow 页面状态',
    runStage: ({ mode }) => (mode === 'video' ? '正在后台启动 Flow 视频生成' : '正在后台启动 Flow 图片生成'),
    buttonHint: '右上角 Flow 按钮',
    readyHint: 'Google Flow 桥接已就绪，可直接后台调用生图或生视频。',
    defaultInspectTimeoutMs: DEFAULT_INSPECT_TIMEOUT_MS,
    idleTimeoutMs: effectiveIdleTimeoutMs,
    syncHandoffMs: SYNC_HANDOFF_MS,
    maxStatusWaitMs: MAX_STATUS_WAIT_MS,
    minRunTimeoutMs: 8000,
    buildHistoryEntry: (job, result) => {
      const entry = {
        ...result,
        jobId: job.jobId,
        mode: job.mode || '',
        count: job.count || 1,
        outputDir: job.outputDir || '',
        outputName: job.outputName || '',
        startedAt: job.startedAt,
        finishedAt: Date.now(),
        elapsedSec: Math.max(0, Math.round((Date.now() - job.startedAt) / 1000)),
      };
      delete entry.bytesBase64;
      return entry;
    },
    formatRecentJob: (h) => ({
      jobId: h.jobId,
      ok: Boolean(h.ok),
      status: h.status || '',
      mode: h.mode || '',
      count: h.count || 1,
      outputName: h.outputName || '',
      finishedAt: h.finishedAt,
      elapsedSec: h.elapsedSec,
      ...(h.savedFiles?.length ? { savedFiles: h.savedFiles } : {}),
      ...(h.error ? { error: h.error } : {}),
    }),
    formatActiveJob: (j) => ({ count: j.count || 0 }),
    buildJobFields: ({ mode = '', count = 0, prompt = '', cwd = '', outputDir = '', outputName = '' }) => ({
      mode,
      count: Number(count) || 0,
      prompt,
      cwd,
      outputDir,
      outputName,
      savedFiles: [],
    }),
    buildJobPayload: ({ mode, prompt, aspectRatio, resolution, model, count, referenceImages, scale }) => ({
      mode,
      prompt,
      aspectRatio,
      resolution,
      model,
      count: Number(count) || 0,
      referenceImages,
      scale: Number(scale) || 2,
    }),
    buildSnapshotFields: (job) => ({
      mode: job.mode || '',
      count: job.count || 1,
      outputDir: job.outputDir || '',
      outputName: job.outputName || '',
      ...(job.savedFiles?.length ? { savedFiles: [...job.savedFiles] } : {}),
    }),
    buildFailureExtras: (job) => ({ savedFiles: job.savedFiles }),
    buildDispatchLogArgs: ({ mode, count }) => [mode || '-', count ? `x${count}` : ''],
    buildWaitVerb: () => '生成中',
    buildSubmitHint: (job, { mode, count }) => `已提交 Google Flow 后台${mode === 'video' ? '视频' : '图片'}生成任务（数量 x${count}，后台不限时长持续等待直至出片并自动落盘）。请调用 flow_status({ job_id: "${job.jobId}", wait: true }) 等待并取回文件。`,
    buildHandoffHint: (job, { mode }, elapsedSec) => `Google Flow ${mode === 'video' ? '视频' : '图片'}仍在后台生成中（已等待 ${elapsedSec}s，未中断、未取消，后台将持续等待直至出片并自动落盘）。请调用 flow_status({ job_id: "${job.jobId}", wait: true }) 继续等待取回。`,
    log,
  });

  const { getStatus, getJobStatus, startDispatchedJob, runPrimaryJob } = runner;

  async function inspectFlow({ cwd = '', showWindow = false, probe = false, timeoutMs = DEFAULT_INSPECT_TIMEOUT_MS, signal = null } = {}) {
    const started = startDispatchedJob({
      action: 'inspect',
      cwd: resolveEffectiveCwd(cwd),
      showWindow: Boolean(showWindow),
      probe: Boolean(probe),
      timeoutMs,
      signal,
    });
    return started.immediate || started.job.donePromise;
  }

  async function captureFlow({ scale = 2, showWindow = true, timeoutMs = 60000, signal = null } = {}) {
    const state = getStatus();
    const ready = (state.clients || []).some((c) => c.ready && embedVersionAtLeast(c.extVersion, CAPTURE_EMBED_VERSION));
    if (!ready) {
      return {
        ok: false,
        status: 'extension_outdated',
        error: `面板截屏需要内嵌扩展 ≥ ${CAPTURE_EMBED_VERSION}。请在浏览器扩展页刷新「Kim OS · Gemini & Flow 内嵌」并刷新工作台页面后重试。`,
      };
    }
    const started = startDispatchedJob({
      action: 'capture',
      scale: Number(scale) || 2,
      showWindow: Boolean(showWindow),
      timeoutMs,
      signal,
    });
    return started.immediate || started.job.donePromise;
  }

  async function generateFlow({
    mode = 'image',
    prompt = '',
    aspectRatio = '',
    resolution = '',
    model = '',
    count = undefined,
    referenceImages = [],
    outputDir = 'flow-outputs',
    outputName = '',
    cwd = '',
    showWindow = false,
    wait = true,
    waitTimeoutMs = 0,
    timeoutMs = 0,
    signal = null,
    waitSignal = null,
  } = {}) {
    const cleanMode = String(mode || 'image').trim().toLowerCase();
    if (cleanMode !== 'image' && cleanMode !== 'video') {
      return { ok: false, status: 'invalid_args', error: 'mode 必须为 "image" 或 "video"' };
    }
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      return { ok: false, status: 'invalid_args', error: 'prompt 不能为空' };
    }
    const rawCount = count === undefined || count === null || count === '' ? 1 : Number(count);
    const effCount = Number.isFinite(rawCount) ? Math.max(1, Math.min(4, Math.round(rawCount))) : 1;
    const effCwd = resolveEffectiveCwd(cwd);
    let resolvedOutDir;
    let loadedRefs = [];
    try {
      resolvedOutDir = resolveFlowOutputDir(effCwd, outputDir);
      loadedRefs = loadReferenceImages(effCwd, referenceImages);
    } catch (err) {
      return { ok: false, status: 'invalid_args', error: err.message || String(err) };
    }

    return runPrimaryJob({
      mode: cleanMode,
      prompt: cleanPrompt,
      aspectRatio: String(aspectRatio || '').trim(),
      resolution: String(resolution || '').trim().toLowerCase(),
      model: String(model || '').trim(),
      count: effCount,
      referenceImages: loadedRefs,
      outputDir: resolvedOutDir,
      outputName: String(outputName || '').trim(),
      cwd: effCwd,
      showWindow: Boolean(showWindow),
      timeoutMs,
    }, { wait, waitTimeoutMs, signal, waitSignal });
  }

  const handleInternalFlowRoute = createInternalBridgeRouteHandler({
    prefix: 'flow',
    primaryRoute: 'generate',
    getStatus,
    getJobStatus,
    onInspect: (b, signal) => {
      const s = typeof resolveInternalSession === 'function' ? resolveInternalSession(b) : null;
      return inspectFlow({
        cwd: resolveEffectiveCwd(b.cwd, s),
        showWindow: Boolean(b.showWindow ?? b.show_window),
        probe: Boolean(b.probe),
        timeoutMs: b.timeoutMs ?? b.timeout_ms,
        signal,
      });
    },
    onCapture: (b, signal) => captureFlow({
      scale: b.scale,
      showWindow: parseBoolFlag(b.showWindow ?? b.show_window, true),
      timeoutMs: b.timeoutMs ?? b.timeout_ms,
      signal,
    }),
    onPrimary: (b, waitSignal) => {
      const s = typeof resolveInternalSession === 'function' ? resolveInternalSession(b) : null;
      return generateFlow({
        mode: b.mode || 'image',
        prompt: b.prompt || '',
        aspectRatio: b.aspectRatio ?? b.aspect_ratio ?? '',
        resolution: b.resolution ?? '',
        model: b.model || '',
        count: b.count,
        referenceImages: b.referenceImages ?? b.reference_images ?? [],
        outputDir: b.outputDir ?? b.output_dir ?? 'flow-outputs',
        outputName: b.outputName ?? b.output_name ?? '',
        cwd: resolveEffectiveCwd(b.cwd, s),
        showWindow: parseBoolFlag(b.showWindow ?? b.show_window, false),
        wait: parseBoolFlag(b.wait, true),
        waitTimeoutMs: b.waitTimeoutMs ?? b.wait_timeout_ms ?? 0,
        timeoutMs: b.timeoutMs ?? b.timeout_ms,
        waitSignal,
      });
    },
  });

  function buildFlowMediaDest(job, rawMime, rawName, seq) {
    const mimeType = String(rawMime || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const kind = mimeType.startsWith('video/') || job.mode === 'video' ? 'video' : 'image';
    const ext = inferExtension(mimeType, rawName, kind);
    const baseSlug = sanitizeFlowSlug(job.outputName || job.prompt, kind);
    const suffix = seq > 1 ? `-${seq}` : '';
    const fileName = job.outputName
      ? `${baseSlug}${suffix}${ext}`
      : `${formatCompactTimestamp()}-${kind}-${baseSlug}${suffix}${ext}`;
    const destDir = job.outputDir || path.join(job.cwd || process.cwd(), 'flow-outputs');
    const destPath = path.join(destDir, fileName);
    const relPath = job.cwd ? path.relative(job.cwd, destPath).replace(/\\/g, '/') : destPath;
    return { mimeType, kind, fileName, destDir, destPath, relPath };
  }

  async function handleApiFlowRoute(req, res, url, p) {
    const progMatch = p.match(/^\/api\/flow\/bridge\/progress\/([a-zA-Z0-9_-]+)$/);
    if (progMatch && req.method === 'POST') {
      const job = jobs.get(progMatch[1]);
      if (!job) return json(res, 404, { ok: false, error: 'job not active' });
      const b = await readBody(req).catch(() => ({}));
      if (b.stage) job.stage = String(b.stage).slice(0, 120);
      if (b.detail !== undefined) job.detail = String(b.detail || '').slice(0, 300);
      job.bumpTimer();
      broadcastState();
      return json(res, 200, { ok: true });
    }

    const upMatch = p.match(/^\/api\/flow\/bridge\/upload\/([a-zA-Z0-9_-]+)$/);
    if (upMatch && req.method === 'POST') {
      req.setTimeout?.(0);
      const job = jobs.get(upMatch[1]);
      if (!job) return json(res, 404, { ok: false, error: 'job not active' });
      let rawName = String(req.headers['x-file-name'] || '').trim();
      try { rawName = decodeURIComponent(rawName).trim(); } catch { /* ignore */ }
      const plan = buildFlowMediaDest(job, req.headers['x-file-mime'] || req.headers['content-type'], rawName, job.savedFiles.length + 1);
      try {
        const bytes = await writeRawBodyToFile(req, plan.destPath, MAX_UPLOAD_BYTES);
        const dims = plan.kind === 'image' ? readImageDimensions(plan.destPath) : null;
        const item = {
          path: plan.destPath,
          relativePath: plan.relPath,
          fileName: plan.fileName,
          bytes,
          mimeType: plan.mimeType,
          kind: plan.kind,
          ...(dims ? { width: dims.width, height: dims.height } : {}),
        };
        job.savedFiles.push(item);
        job.bumpTimer();
        log('[flow-bridge] saved media', job.jobId, plan.destPath, bytes);
        return json(res, 200, { ok: true, file: item });
      } catch (err) {
        return json(res, 400, { ok: false, error: err?.message || '保存媒体失败' });
      }
    }

    const resMatch = p.match(/^\/api\/flow\/bridge\/result\/([a-zA-Z0-9_-]+)$/);
    if (resMatch && req.method === 'POST') {
      const job = jobs.get(resMatch[1]);
      if (!job) return json(res, 404, { ok: false, error: 'job not active' });
      const b = await readBody(req).catch(() => ({}));
      const savedFiles = [...job.savedFiles];

      // Optional inline base64 artifacts fallback (for small images when streaming upload wasn't used)
      if (Array.isArray(b.inlineArtifacts) && b.inlineArtifacts.length) {
        for (const art of b.inlineArtifacts.slice(0, 6)) {
          if (!art?.dataBase64) continue;
          try {
            const buf = Buffer.from(String(art.dataBase64), 'base64');
            if (!buf.length || buf.length > MAX_UPLOAD_BYTES) continue;
            const plan = buildFlowMediaDest(job, art.mimeType || 'image/png', art.fileName || '', savedFiles.length + 1);
            fs.mkdirSync(plan.destDir, { recursive: true });
            fs.writeFileSync(plan.destPath, buf);
            savedFiles.push({
              path: plan.destPath,
              relativePath: plan.relPath,
              fileName: plan.fileName,
              bytes: buf.length,
              mimeType: plan.mimeType,
              kind: plan.kind,
            });
          } catch (e) {
            log('[flow-bridge] inline save failed', e?.message || e);
          }
        }
      }

      const payload = {
        ok: Boolean(b.ok),
        status: String(b.status || (b.ok ? 'completed' : 'failed')),
        jobId: job.jobId,
        flowUrl: String(b.flowUrl || ''),
        message: String(b.message || ''),
        ...(b.error ? { error: String(b.error) } : {}),
        ...(b.needsUserAction ? { needsUserAction: String(b.needsUserAction) } : {}),
        ...(b.dom ? { dom: b.dom } : {}),
        ...(b.probe ? { probe: b.probe } : {}),
        ...(b.meta ? { meta: b.meta } : {}),
        ...(savedFiles.length ? { savedFiles } : {}),
        ...(b.bytesBase64 ? {
          mimeType: String(b.mimeType || 'image/png'),
          bytesBase64: String(b.bytesBase64),
          width: Number(b.width) || 0,
          height: Number(b.height) || 0,
        } : {}),
      };
      job.finish(payload);
      return json(res, 200, { ok: true });
    }

    return false;
  }

  return {
    core,
    getStatus,
    getJobStatus,
    inspectFlow,
    generateFlow,
    captureFlow,
    handleInternalFlowRoute,
    handleApiFlowRoute,
    closeAll,
  };
}
