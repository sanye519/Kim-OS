/**
 * 内嵌网页桥接（Google Flow / Gemini 网页版）的公共骨架。
 *
 * 两个桥接服务原本各自实现了一遍完全相同的「客户端注册表 + 任务表 + 历史落盘 +
 * SSE 建连/断开宽限 + 心跳 + 状态广播」框架，本模块把它收成一处。
 * 各服务只保留自己的领域逻辑：任务字段、状态快照、结果载荷与内部路由。
 *
 * 配置项差异只有三处：内嵌版本字段名与要求版本、挂载字段名、页面地址字段名。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { json, readBody } from '../../proxy-http.mjs';

export function parseBoolFlag(v, fallback = false) {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  return Boolean(v);
}

function parseVerTuple(v) {
  return String(v || '').split('.').map((n) => Number.parseInt(n, 10) || 0);
}

function compareVer(a, b) {
  const pa = parseVerTuple(a);
  const pb = parseVerTuple(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function embedVersionAtLeast(raw, min) {
  return compareVer(raw, min) >= 0;
}

export function createBridgeCore({
  historyFile = '',
  maxJobHistory = 30,
  sseDisconnectGraceMs = 90000,
  clientIdPrefix = 'bc',
  embedVField = 'embedV',
  requiredEmbedV = 1,
  mountField = 'mounted',
  urlField = 'url',
  disconnectError = '执行任务的桌面端网页标签页已关闭或刷新',
  buildPublicState = () => ({ busy: false, activeJobs: [] }),
  buildDisconnectFailure = () => ({}),
  log = () => {},
} = {}) {
  /** @type {Map<string, any>} */
  const clients = new Map();
  /** @type {Map<string, any>} */
  const jobs = new Map();
  /** @type {Map<string, any>} */
  const jobHistory = new Map();
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const disconnectTimers = new Map();

  if (historyFile) {
    try {
      if (fs.existsSync(historyFile)) {
        const parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
        if (Array.isArray(parsed)) {
          for (const item of parsed.slice(-maxJobHistory)) {
            if (item && typeof item.jobId === 'string' && item.jobId) {
              jobHistory.set(item.jobId, item);
            }
          }
        }
      }
    } catch { /* ignore corrupt history */ }
  }

  function persistJobHistory() {
    if (!historyFile) return;
    try {
      fs.mkdirSync(path.dirname(historyFile), { recursive: true });
      const tmp = `${historyFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify([...jobHistory.values()].slice(-maxJobHistory), null, 2), 'utf8');
      fs.renameSync(tmp, historyFile);
    } catch { /* ignore persistence errors */ }
  }

  /** 写入一条历史并按上限裁剪、落盘（各服务自行构造 entry）。 */
  function pushJobHistory(entry) {
    if (!entry || !entry.jobId) return;
    jobHistory.delete(entry.jobId);
    jobHistory.set(entry.jobId, entry);
    while (jobHistory.size > maxJobHistory) {
      const oldestKey = jobHistory.keys().next().value;
      if (oldestKey === undefined) break;
      jobHistory.delete(oldestKey);
    }
    persistJobHistory();
  }

  function clearClientDisconnectGrace(clientId) {
    const t = disconnectTimers.get(clientId);
    if (t) {
      clearTimeout(t);
      disconnectTimers.delete(clientId);
    }
  }

  function clientIsBridgeReady(c) {
    return Boolean(c && c.extReady && Number(c[embedVField] || 0) >= requiredEmbedV);
  }

  function pickBestClient() {
    const list = [...clients.values()];
    if (!list.length) return null;
    list.sort((a, b) => {
      const readyDiff = Number(clientIsBridgeReady(b)) - Number(clientIsBridgeReady(a));
      if (readyDiff) return readyDiff;
      const verDiff = compareVer(b.extVersion, a.extVersion);
      if (verDiff) return verDiff;
      const extDiff = Number(Boolean(b.extReady)) - Number(Boolean(a.extReady));
      if (extDiff) return extDiff;
      const mountDiff = Number(Boolean(b[mountField])) - Number(Boolean(a[mountField]));
      if (mountDiff) return mountDiff;
      const visDiff = Number(Boolean(b.visible)) - Number(Boolean(a.visible));
      if (visDiff) return visDiff;
      return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
    });
    return list[0] || null;
  }

  function broadcastState() {
    const payload = `data: ${JSON.stringify({ type: 'state', ...buildPublicState() })}\n\n`;
    for (const c of clients.values()) {
      try { c.write(payload); } catch { /* ignore */ }
    }
  }

  function waitWithBudget(job, budgetMs, waitSignal = null) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (waitSignal && onWaitAbort) waitSignal.removeEventListener('abort', onWaitAbort);
        resolve(val);
      };
      const onWaitAbort = () => finish({ handedOff: true, detached: true });
      if (waitSignal) {
        if (waitSignal.aborted) return finish({ handedOff: true, detached: true });
        waitSignal.addEventListener('abort', onWaitAbort, { once: true });
      }
      const timer = setTimeout(() => finish({ handedOff: true }), budgetMs);
      job.donePromise.then((res) => finish({ completed: true, result: res }));
    });
  }

  function failJobsOfClient(clientId) {
    for (const job of [...jobs.values()]) {
      if (job.clientId !== clientId) continue;
      job.finish({
        ok: false,
        status: 'client_disconnected',
        jobId: job.jobId,
        error: disconnectError,
        ...buildDisconnectFailure(job),
      });
    }
  }

  function closeAll() {
    for (const t of disconnectTimers.values()) clearTimeout(t);
    disconnectTimers.clear();
    for (const job of [...jobs.values()]) {
      job.finish({ ok: false, status: 'server_shutdown', jobId: job.jobId, error: '网关服务已停止' });
    }
    for (const c of [...clients.values()]) {
      try { c.close?.(); } catch { /* ignore */ }
    }
    clients.clear();
  }

  function readClientCaps(searchParams, prefix = '') {
    const pick = (base) => {
      if (!prefix) return searchParams.get(base);
      const pKey = `${prefix}${base.charAt(0).toUpperCase()}${base.slice(1)}`;
      return searchParams.get(pKey) ?? searchParams.get(base);
    };
    return {
      clientId: pick('clientId'),
      extReady: searchParams.get('extReady') === '1',
      [embedVField]: Number(searchParams.get(embedVField) || 0) || 0,
      extVersion: String(searchParams.get('extVersion') || '').slice(0, 32),
      [mountField]: searchParams.get(mountField) === '1',
      modalOpen: pick('modalOpen') === '1',
      visible: searchParams.get('visible') !== '0',
      [urlField]: String(searchParams.get(urlField) || '').slice(0, 500),
    };
  }

  function registerClient(caps, write, close) {
    const clientId = String(caps?.clientId || '').trim().slice(0, 64)
      || `${clientIdPrefix}_${crypto.randomUUID().slice(0, 10)}`;
    const entry = {
      clientId,
      extReady: Boolean(caps?.extReady),
      [embedVField]: Number(caps?.[embedVField] || 0) || 0,
      extVersion: String(caps?.extVersion || '').slice(0, 32),
      [mountField]: Boolean(caps?.[mountField]),
      modalOpen: Boolean(caps?.modalOpen),
      visible: caps?.visible !== false,
      [urlField]: String(caps?.[urlField] || '').slice(0, 500),
      connectedAt: Date.now(),
      lastSeenAt: Date.now(),
      write,
      close,
      closed: false,
    };

    clearClientDisconnectGrace(clientId);
    const prev = clients.get(clientId);
    if (prev && prev.close) {
      try { prev.close(); } catch { /* ignore */ }
    }
    clients.set(clientId, entry);
    return entry;
  }

  function scheduleClientDisconnectGrace(clientId, delayMs = sseDisconnectGraceMs) {
    clearClientDisconnectGrace(clientId);
    const waitMs = Math.max(1000, Number(delayMs) || sseDisconnectGraceMs);
    const t = setTimeout(() => {
      disconnectTimers.delete(clientId);
      if (clients.has(clientId)) return;
      const now = Date.now();
      let nextDelayMs = 0;
      for (const job of [...jobs.values()]) {
        if (job.clientId !== clientId) continue;
        const idleMs = Math.max(0, now - Number(job.lastActivityAt || 0));
        if (idleMs >= sseDisconnectGraceMs - 1000) {
          job.finish({
            ok: false,
            status: 'client_disconnected',
            jobId: job.jobId,
            error: disconnectError,
            ...buildDisconnectFailure(job),
          });
        } else {
          const remain = Math.max(1000, sseDisconnectGraceMs - idleMs);
          if (!nextDelayMs || remain < nextDelayMs) nextDelayMs = remain;
        }
      }
      if (nextDelayMs > 0) scheduleClientDisconnectGrace(clientId, nextDelayMs);
    }, waitMs);
    t.unref?.();
    disconnectTimers.set(clientId, t);
  }

  function unregisterClient(entry) {
    if (!entry || entry.closed) return;
    entry.closed = true;
    const { clientId } = entry;
    if (clients.get(clientId) === entry) {
      clients.delete(clientId);
      // 给代理/网络抖动导致的 SSE 重连留合理宽限期；若期间仍有 HTTP 进度回报则顺延，否则超时即干净收口
      const pinnedJobs = [...jobs.values()].filter((j) => j.clientId === clientId);
      if (pinnedJobs.length) {
        scheduleClientDisconnectGrace(clientId, sseDisconnectGraceMs);
      }
    }
  }

  function disconnectClient(rawClientId) {
    const clientId = String(rawClientId || '').trim();
    if (!clientId) return;
    clearClientDisconnectGrace(clientId);
    const existing = clients.get(clientId);
    if (existing) {
      clients.delete(clientId);
      try { existing.close?.(); } catch { /* ignore */ }
    }
    failJobsOfClient(clientId);
  }

  function applyHeartbeat(b) {
    const clientId = String(b?.clientId || '').trim();
    const entry = clients.get(clientId);
    if (!entry) return null;
    if (b.extReady !== undefined) entry.extReady = Boolean(b.extReady);
    if (b[embedVField] !== undefined) entry[embedVField] = Number(b[embedVField]) || 0;
    if (b.extVersion !== undefined) entry.extVersion = String(b.extVersion || '').slice(0, 32);
    if (b[mountField] !== undefined) entry[mountField] = Boolean(b[mountField]);
    if (b.modalOpen !== undefined) entry.modalOpen = Boolean(b.modalOpen);
    if (b.visible !== undefined) entry.visible = Boolean(b.visible);
    if (b[urlField] !== undefined) entry[urlField] = String(b[urlField] || '').slice(0, 500);
    entry.lastSeenAt = Date.now();
    return { clientId, ...buildPublicState() };
  }

  return {
    clients,
    jobs,
    jobHistory,
    disconnectTimers,
    persistJobHistory,
    pushJobHistory,
    clearClientDisconnectGrace,
    clientIsBridgeReady,
    pickBestClient,
    broadcastState,
    readClientCaps,
    registerClient,
    unregisterClient,
    disconnectClient,
    applyHeartbeat,
    buildPublicState,
    waitWithBudget,
    failJobsOfClient,
    closeAll,
  };
}

/**
 * 将同一扩展内的多个桥接（如 Flow + Gemini）复用到一条 SSE 长连接与一次心跳上，
 * 避免每个桥接各占一条浏览器 HTTP/1.1 常驻连接（单域名上限 6 条）。
 * 下行消息在原有载荷上附加 bridge 字段（'flow' | 'gemini'）供前端分发。
 */
export function createBridgeMuxHandler(channels = []) {
  const list = channels.filter((c) => c?.key && c?.core);

  function writeMuxEvent(write, key, msg) {
    write(`data: ${JSON.stringify({ ...msg, bridge: key })}\n\n`);
  }

  function handleStream(req, res, url) {
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    res.socket?.setNoDelay?.(true);
    res.socket?.setKeepAlive?.(true, 15000);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...(res._corsOrigin ? { 'access-control-allow-origin': res._corsOrigin, vary: 'Origin' } : {}),
    });
    res.write('retry: 1500\n: connected\n\n');

    let closed = false;
    const entries = [];
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      for (const { core, entry } of entries) core.unregisterClient(entry);
    };
    const write = (chunk) => {
      if (closed || res.writableEnded || res.destroyed || res.socket?.destroyed) {
        cleanup();
        return;
      }
      try { res.write(chunk); } catch { cleanup(); }
    };
    const ping = setInterval(() => {
      write(`data: ${JSON.stringify({ type: 'ping', ts: Date.now() })}\n\n`);
    }, 15000);

    for (const { key, core } of list) {
      const entry = core.registerClient(core.readClientCaps(url.searchParams, key), (chunk) => {
        const raw = String(chunk || '');
        const line = raw.startsWith('data: ') ? raw.slice(6).trim() : '';
        if (!line) return;
        try { writeMuxEvent(write, key, JSON.parse(line)); } catch { /* ignore malformed frame */ }
      }, () => {
        core.unregisterClient(entry);
      });
      entries.push({ core, entry });
      writeMuxEvent(write, key, { type: 'hello', clientId: entry.clientId, ...core.buildPublicState() });
    }

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    return true;
  }

  async function handleHeartbeat(req, res) {
    const b = await readBody(req).catch(() => ({}));
    const states = {};
    for (const { key, core } of list) {
      const sub = b?.[key] || (b?.clientId ? b : null);
      if (!sub) continue;
      const st = core.applyHeartbeat(sub);
      if (st) states[key] = st;
    }
    if (!Object.keys(states).length) {
      return json(res, 404, { ok: false, error: 'client not connected' });
    }
    return json(res, 200, { ok: true, ...states });
  }

  async function handleBye(req, res, url) {
    const b = await readBody(req).catch(() => ({}));
    for (const { key, core } of list) {
      const id = url.searchParams.get(`${key}ClientId`) || b?.[`${key}ClientId`] || b?.clientId;
      if (id) core.disconnectClient(id);
    }
    return json(res, 200, { ok: true });
  }

  async function handleApiRoute(req, res, url, p) {
    if (p === '/api/bridges/stream' && req.method === 'GET') return handleStream(req, res, url);
    if (p === '/api/bridges/heartbeat' && req.method === 'POST') return handleHeartbeat(req, res);
    if (p === '/api/bridges/bye' && req.method === 'POST') return handleBye(req, res, url);
    return false;
  }

  return { handleApiRoute };
}

/**
 * 复用双桥接（Gemini / Flow）完全一致的任务调度骨架：
 * 单槽位排队、下发 envelope、空闲/总时长超时、取消与断开宽限、状态查询与同步等待移交。
 * 各服务只提供自己的字段、文案与领域校验逻辑。
 */
export function createBridgeJobRunner(core, {
  logPrefix = '[bridge]',
  serviceLabel = '桥接',
  statusTool = 'bridge_status',
  jobPrefix = 'job',
  primaryAction = 'run',
  requiredEmbedVersion = '1.7.0',
  embedVField = 'embedV',
  requiredEmbedV = 1,
  mountField = 'mounted',
  urlField = 'url',
  inspectStage = '正在检测页面状态',
  runStage = () => '正在后台启动任务',
  buttonHint = '右侧栏对应按钮',
  readyHint = '桥接已就绪，可直接调用。',
  defaultInspectTimeoutMs = 25000,
  idleTimeoutMs = 0,
  syncHandoffMs = 145000,
  maxStatusWaitMs = 145000,
  minRunTimeoutMs = 10000,
  buildHistoryEntry = (job, result) => ({ ...result, jobId: job.jobId, startedAt: job.startedAt, finishedAt: Date.now() }),
  formatRecentJob = (h) => h,
  formatActiveJob = (j) => ({ jobId: j.jobId, action: j.action, stage: j.stage || 'running' }),
  buildJobFields = () => ({}),
  buildJobPayload = () => ({}),
  buildSnapshotFields = () => ({}),
  buildFailureExtras = () => ({}),
  buildDispatchLogArgs = () => [],
  buildRunningVerb = () => '任务',
  buildWaitVerb = () => '执行中',
  buildSubmitHint = () => '',
  buildHandoffHint = () => '',
  log = () => {},
} = {}) {
  const {
    clients, jobs, jobHistory,
    clearClientDisconnectGrace, clientIsBridgeReady, pickBestClient,
    broadcastState, waitWithBudget, pushJobHistory,
  } = core;

  let activePrimaryJobId = '';
  const slotWaiters = [];

  function recordJobHistory(job, result) {
    if (!job || job.action !== primaryAction) return;
    pushJobHistory(buildHistoryEntry(job, result));
  }

  function listRecentJobs(limit = 5) {
    return [...jobHistory.values()]
      .slice(-Math.max(1, limit))
      .reverse()
      .map(formatRecentJob);
  }

  function buildPublicState() {
    const activeJobs = [...jobs.values()].map((j) => ({
      jobId: j.jobId,
      action: j.action,
      mode: j.mode || '',
      stage: j.stage || 'running',
      detail: j.detail || '',
      showWindow: Boolean(j.showWindow),
      startedAt: j.startedAt,
      elapsedSec: Math.max(0, Math.round((Date.now() - j.startedAt) / 1000)),
      ...formatActiveJob(j),
    }));
    return {
      busy: activeJobs.length > 0,
      activeCount: activeJobs.length,
      activeJobs,
      primaryJob: activeJobs[0] || null,
    };
  }

  function getStatus() {
    const all = [...clients.values()];
    const ready = all.filter(clientIsBridgeReady);
    const best = pickBestClient();
    const state = buildPublicState();
    let hint = '';
    if (!all.length) {
      hint = '未检测到已连接的桌面端网页标签页。请在 Chrome/Edge 中打开 Kim OS 页面（http://127.0.0.1:7791）。';
    } else if (!ready.length) {
      const ver = best?.extVersion || '未安装/旧版';
      hint = `已连上桌面端网页，但内嵌扩展版本为 ${ver}（需要 ${requiredEmbedVersion}+ 且 ${embedVField}>=${requiredEmbedV}）。请在浏览器扩展管理页点击刷新「Kim OS · Gemini & Flow 内嵌」扩展，然后刷新当前工作台页面。`;
    } else if (state.busy) {
      hint = `${serviceLabel}桥接已就绪，当前正在后台执行任务（${state.primaryJob?.stage || 'running'}）。`;
    } else {
      hint = readyHint;
    }
    return {
      ok: true,
      canInvoke: ready.length > 0,
      connectedClients: all.length,
      readyClients: ready.length,
      requiredEmbedVersion,
      extVersion: best?.extVersion || '',
      [embedVField]: Number(best?.[embedVField] || 0),
      [mountField]: Boolean(best?.[mountField]),
      [urlField]: best?.[urlField] || '',
      modalOpen: Boolean(best?.modalOpen),
      busy: state.busy,
      activeJobs: state.activeJobs,
      recentJobs: listRecentJobs(5),
      clients: all.map((c) => ({
        extVersion: c.extVersion || '',
        ready: clientIsBridgeReady(c),
        visible: Boolean(c.visible),
        [mountField]: Boolean(c[mountField]),
      })),
      hint,
    };
  }

  function buildRunningSnapshot(job, extraMessage = '') {
    const elapsedSec = Math.max(0, Math.round((Date.now() - job.startedAt) / 1000));
    return {
      ok: true,
      status: 'running',
      jobId: job.jobId,
      ...buildSnapshotFields(job),
      stage: job.stage || 'running',
      detail: job.detail || '',
      elapsedSec,
      timeoutSec: job.effectiveTimeout > 0 ? Math.round(job.effectiveTimeout / 1000) : 0,
      ...(idleTimeoutMs > 0 && job.action !== 'inspect'
        ? { idleTimeoutSec: idleTimeoutMs >= 1000 ? Math.round(idleTimeoutMs / 1000) : Number((idleTimeoutMs / 1000).toFixed(2)) }
        : {}),
      message: extraMessage || `${serviceLabel}后台任务运行中（已等待 ${elapsedSec}s，阶段：${job.stage || 'running'}），可调用 ${statusTool}({ job_id: "${job.jobId}", wait: true }) 等待并取回结果。`,
    };
  }

  async function getJobStatus({ jobId = '', wait = false, cancel = false, timeoutMs = 120000, signal = null } = {}) {
    const cleanId = String(jobId || '').trim();
    if (!cleanId) return getStatus();
    const job = jobs.get(cleanId);
    if (cancel) {
      if (!job) {
        const hist = jobHistory.get(cleanId);
        if (hist) return { ...hist };
        return {
          ok: false,
          status: 'not_found',
          jobId: cleanId,
          error: `未找到运行中的${serviceLabel}任务 ${cleanId}。`,
          recentJobs: listRecentJobs(5),
        };
      }
      job.cancel('manual_cancel');
      return job.donePromise;
    }
    const hist = jobHistory.get(cleanId);
    if (hist) return { ...hist };
    if (!job) {
      return {
        ok: false,
        status: 'not_found',
        jobId: cleanId,
        error: `未找到${serviceLabel}任务 ${cleanId}（可能已过期或网关服务已重启）。`,
        recentJobs: listRecentJobs(5),
      };
    }
    if (!wait) return buildRunningSnapshot(job);
    const waitBudget = Math.max(1000, Math.min(maxStatusWaitMs, Number(timeoutMs) || 120000));
    const outcome = await waitWithBudget(job, waitBudget, signal);
    if (outcome.completed) return outcome.result;
    if (jobHistory.has(cleanId)) return { ...jobHistory.get(cleanId) };
    return buildRunningSnapshot(
      job,
      `${serviceLabel}后台任务仍在${buildWaitVerb(job)}（已运行 ${Math.max(0, Math.round((Date.now() - job.startedAt) / 1000))}s，阶段：${job.stage}${job.detail ? ` - ${job.detail}` : ''}，未中断）。请再次调用 ${statusTool}({ job_id: "${job.jobId}", wait: true }) 继续等待取回，或传 cancel: true 手动取消。`,
    );
  }

  function acquireSlot(signal = null) {
    if (!activePrimaryJobId) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      const onAbort = () => {
        const idx = slotWaiters.indexOf(entry);
        if (idx >= 0) slotWaiters.splice(idx, 1);
        reject(new Error(`${serviceLabel}任务已取消`));
      };
      if (signal) {
        if (signal.aborted) return reject(new Error(`${serviceLabel}任务已取消`));
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      slotWaiters.push(entry);
    });
  }

  function releaseSlot(jobId) {
    if (activePrimaryJobId === jobId) {
      activePrimaryJobId = '';
      const next = slotWaiters.shift();
      if (next) {
        try { next.cleanup?.(); } catch { /* ignore */ }
        next.resolve();
      }
    }
  }

  function startDispatchedJob(params = {}) {
    const { action, showWindow = false, probe = false, timeoutMs = 0, signal = null } = params;
    const best = pickBestClient();
    if (!best) {
      return {
        immediate: {
          ok: false,
          status: 'no_client',
          error: `未检测到打开的 Kim OS 桌面端网页，无法调用内嵌${serviceLabel}。请先在浏览器中打开工作台页面。`,
        },
      };
    }
    if (!clientIsBridgeReady(best)) {
      return {
        immediate: {
          ok: false,
          status: 'extension_outdated',
          extVersion: best.extVersion || '',
          error: `内嵌扩展尚未升级到 ${requiredEmbedVersion}（当前：${best.extVersion || '未启用'}）。请在浏览器扩展页刷新「Kim OS · Gemini & Flow 内嵌」扩展并刷新工作台页面后重试。`,
        },
      };
    }

    const jobId = `${jobPrefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const rawTimeout = Number(timeoutMs);
    const effectiveTimeout = action === 'inspect'
      ? Math.max(5000, Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : defaultInspectTimeoutMs)
      : (Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.max(minRunTimeoutMs, rawTimeout) : 0);

    let resolveDone;
    const donePromise = new Promise((resolve) => { resolveDone = resolve; });
    let settled = false;
    const sendCancelToClient = (reason) => {
      const targetClient = clients.get(best.clientId) || best;
      try {
        targetClient.write(`data: ${JSON.stringify({ type: 'cancel', jobId, reason })}\n\n`);
      } catch { /* ignore */ }
    };

    const job = {
      jobId,
      action,
      ...buildJobFields(params),
      clientId: best.clientId,
      showWindow: Boolean(showWindow),
      effectiveTimeout,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      stage: action === 'inspect' ? inspectStage : runStage(params),
      detail: '',
      timer: null,
      idleTimer: null,
      donePromise,
      cancel(reason = 'cancelled') {
        sendCancelToClient(reason);
        job.finish({
          ok: false,
          status: 'cancelled',
          jobId,
          error: `${serviceLabel}任务已取消`,
          ...buildFailureExtras(job),
        });
      },
      finish(result) {
        if (settled) return;
        settled = true;
        if (job.timer) clearTimeout(job.timer);
        if (job.idleTimer) {
          clearTimeout(job.idleTimer);
          job.idleTimer = null;
        }
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        jobs.delete(jobId);
        recordJobHistory(job, result);
        releaseSlot(jobId);
        broadcastState();
        resolveDone(result);
      },
      bumpTimer() {
        job.lastActivityAt = Date.now();
        clearClientDisconnectGrace(job.clientId);
        scheduleIdleTimer();
      },
    };

    const scheduleIdleTimer = () => {
      if (settled || action === 'inspect' || !(idleTimeoutMs > 0)) return;
      if (job.idleTimer) clearTimeout(job.idleTimer);
      job.idleTimer = setTimeout(() => {
        if (settled) return;
        log(logPrefix, 'job idle timeout', jobId, action, params.mode);
        sendCancelToClient('idle_timeout');
        const waitDesc = idleTimeoutMs >= 60000
          ? `${Math.round(idleTimeoutMs / 60000)} 分钟`
          : `${Math.round(idleTimeoutMs)}ms`;
        job.finish({
          ok: false,
          status: 'idle_timeout',
          jobId,
          error: `${serviceLabel}任务连续 ${waitDesc}无进展，已自动超时释放（当前阶段：${job.stage}${job.detail ? ` - ${job.detail}` : ''}）。可点击${buttonHint}查看页面实时状态。`,
          ...buildFailureExtras(job),
        });
      }, idleTimeoutMs);
      job.idleTimer.unref?.();
    };

    const onAbort = () => job.cancel('aborted');
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return { job };
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    jobs.set(jobId, job);
    if (action === primaryAction) activePrimaryJobId = jobId;
    scheduleIdleTimer();
    if (effectiveTimeout > 0) {
      job.timer = setTimeout(() => {
        log(logPrefix, 'job timeout', jobId, action, params.mode);
        sendCancelToClient('timeout');
        job.finish({
          ok: false,
          status: 'timeout',
          jobId,
          error: `${serviceLabel}执行超时（${Math.round(effectiveTimeout / 1000)}s），当前阶段：${job.stage}${job.detail ? `（${job.detail}）` : ''}。可点击${buttonHint}查看页面实时状态。`,
          ...buildFailureExtras(job),
        });
      }, effectiveTimeout);
    }
    broadcastState();

    const envelope = {
      type: 'job',
      jobId,
      action,
      showWindow: Boolean(showWindow),
      timeoutMs: effectiveTimeout,
      payload: action === 'inspect'
        ? { showWindow: Boolean(showWindow), probe: Boolean(probe) }
        : { ...buildJobPayload(params), showWindow: Boolean(showWindow), timeoutMs: effectiveTimeout },
    };
    try {
      best.write(`data: ${JSON.stringify(envelope)}\n\n`);
      log(logPrefix, 'dispatched', jobId, action, ...buildDispatchLogArgs(params), 'client=', best.clientId);
    } catch (err) {
      job.finish({
        ok: false,
        status: 'dispatch_failed',
        jobId,
        error: `向桌面端网页下发${serviceLabel}指令失败: ${err?.message || err}`,
      });
    }
    return { job };
  }

  async function runPrimaryJob(params, { wait = true, waitTimeoutMs = 0, signal = null, waitSignal = null } = {}) {
    if (!wait && activePrimaryJobId) {
      const running = jobs.get(activePrimaryJobId);
      return {
        ok: false,
        status: 'busy',
        activeJobId: activePrimaryJobId,
        error: `当前已有${serviceLabel}任务正在后台执行（${activePrimaryJobId}，阶段：${running?.stage || 'running'}）。请先用 ${statusTool}({ job_id: "${activePrimaryJobId}", wait: true }) 等待其完成。`,
      };
    }
    try {
      await acquireSlot(waitSignal || signal);
    } catch (err) {
      return { ok: false, status: 'cancelled', error: err.message || '任务已取消' };
    }
    const started = startDispatchedJob({ action: primaryAction, ...params, signal });
    if (started.immediate) return started.immediate;
    const { job } = started;
    if (!wait) {
      return buildRunningSnapshot(job, buildSubmitHint(job, params));
    }
    const explicitWaitCap = Number(waitTimeoutMs) > 0
      ? Math.max(5000, Math.min(maxStatusWaitMs, Number(waitTimeoutMs)))
      : 0;
    const syncCap = explicitWaitCap || (job.effectiveTimeout === 0 || job.effectiveTimeout > syncHandoffMs ? syncHandoffMs : 0);
    if (!syncCap && !waitSignal) return job.donePromise;
    const budget = syncCap || (job.effectiveTimeout + 20000);
    const outcome = await waitWithBudget(job, budget, waitSignal);
    if (outcome.completed) return outcome.result;
    if (jobHistory.has(job.jobId)) return { ...jobHistory.get(job.jobId) };
    const elapsedSec = Math.max(0, Math.round((Date.now() - job.startedAt) / 1000));
    return {
      ...buildRunningSnapshot(job, buildHandoffHint(job, params, elapsedSec) || `${serviceLabel}${buildRunningVerb(params)}仍在后台运行中（已等待 ${elapsedSec}s，未中断）。`),
      handedOff: true,
    };
  }

  return {
    buildPublicState,
    getStatus,
    getJobStatus,
    startDispatchedJob,
    runPrimaryJob,
    listRecentJobs,
  };
}

/**
 * 统一 Gemini / Flow 两个内嵌桥接的 `/_internal/<prefix>/(status|inspect|<primary>)` POST 路由样板：
 * 禁用长连接超时、挂接断开中断信号、解析 JSON body 并在连接仍存活时回写结果。
 */
export function createInternalBridgeRouteHandler({
  prefix,
  primaryRoute,
  getStatus,
  getJobStatus,
  onInspect,
  onPrimary,
  onCapture = null,
}) {
  const statusPath = `/_internal/${prefix}/status`;
  const inspectPath = `/_internal/${prefix}/inspect`;
  const primaryPath = `/_internal/${prefix}/${primaryRoute}`;
  const capturePath = `/_internal/${prefix}/capture`;

  const runLongPost = async (req, res, fn) => {
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    const b = await readBody(req).catch(() => ({}));
    const ac = new AbortController();
    res.once('close', () => { if (!res.writableFinished) ac.abort(); });
    const r = await fn(b, ac.signal);
    if (res.writableEnded || res.destroyed) return true;
    return json(res, 200, r);
  };

  return async function handleInternalRoute(req, res, _url, p) {
    if (req.method !== 'POST') return false;
    if (p === statusPath) {
      return runLongPost(req, res, (b, signal) => {
        const jobId = String(b.jobId ?? b.job_id ?? '').trim();
        if (!jobId) return getStatus();
        return getJobStatus({
          jobId,
          wait: parseBoolFlag(b.wait, false),
          cancel: parseBoolFlag(b.cancel, false),
          timeoutMs: b.timeoutMs ?? b.timeout_ms,
          signal,
        });
      });
    }
    if (p === inspectPath) {
      return runLongPost(req, res, (b, signal) => onInspect(b, signal));
    }
    if (p === primaryPath) {
      // Detach caller on HTTP disconnect WITHOUT cancelling the background browser task
      return runLongPost(req, res, (b, waitSignal) => onPrimary(b, waitSignal));
    }
    if (onCapture && p === capturePath) {
      return runLongPost(req, res, (b, signal) => onCapture(b, signal));
    }
    return false;
  };
}
