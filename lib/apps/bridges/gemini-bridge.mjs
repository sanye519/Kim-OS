import { json, readBody } from '../../proxy-http.mjs';
import { createBridgeCore, createBridgeJobRunner, createInternalBridgeRouteHandler, embedVersionAtLeast, parseBoolFlag } from './bridge-core.mjs';

const DEFAULT_INSPECT_TIMEOUT_MS = 25000;
const DEFAULT_IDLE_NO_PROGRESS_MS = 10 * 60 * 1000;
const SYNC_HANDOFF_MS = 145000;
const MAX_STATUS_WAIT_MS = 145000;
const SSE_DISCONNECT_GRACE_MS = 90000;
const MAX_JOB_HISTORY = 30;
const MAX_RESPONSE_TEXT_CHARS = 120000;
const MAX_PARTIAL_TEXT_CHARS = 4000;
const REQUIRED_GEMINI_EMBED_V = 1;
const REQUIRED_EMBED_VERSION = '1.9.0';
const CAPTURE_EMBED_VERSION = '1.9.4';

export function normalizeGeminiMode(raw, fallback = 'chat') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'chat' || s === 'dialogue' || s === '对话' || s === '聊天') return 'chat';
  if (s === 'task' || s === 'tasks' || s === '任务') return 'task';
  if (s === 'agent' || s === '智能体') return 'agent';
  return '';
}

export function isSafeGeminiWebUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return false;
    if (u.hostname.toLowerCase() !== 'gemini.google.com') return false;
    return true;
  } catch {
    return false;
  }
}

export function createGeminiBridgeService({
  historyFile = '',
  idleTimeoutMs = DEFAULT_IDLE_NO_PROGRESS_MS,
  log = () => {},
} = {}) {
  const effectiveIdleTimeoutMs = Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0
    ? Math.max(50, Math.round(Number(idleTimeoutMs)))
    : 0;

  let runner;
  const failureExtras = (job) => ({
    ...(job.conversationUrl ? { conversationUrl: job.conversationUrl } : {}),
    ...(job.partialText ? { partialText: job.partialText } : {}),
  });

  const core = createBridgeCore({
    historyFile,
    maxJobHistory: MAX_JOB_HISTORY,
    sseDisconnectGraceMs: SSE_DISCONNECT_GRACE_MS,
    clientIdPrefix: 'gc',
    embedVField: 'geminiEmbedV',
    requiredEmbedV: REQUIRED_GEMINI_EMBED_V,
    mountField: 'geminiMounted',
    urlField: 'geminiUrl',
    disconnectError: '执行 Gemini 网页任务的桌面端网页标签页已关闭或刷新',
    buildPublicState: () => runner ? runner.buildPublicState() : { busy: false, activeCount: 0, activeJobs: [], primaryJob: null },
    buildDisconnectFailure: failureExtras,
    log,
  });
  const { jobs, broadcastState, closeAll } = core;

  runner = createBridgeJobRunner(core, {
    logPrefix: '[gemini-bridge]',
    serviceLabel: 'Gemini 网页版',
    statusTool: 'gemini_status',
    jobPrefix: 'gem',
    primaryAction: 'run',
    requiredEmbedVersion: REQUIRED_EMBED_VERSION,
    embedVField: 'geminiEmbedV',
    requiredEmbedV: REQUIRED_GEMINI_EMBED_V,
    mountField: 'geminiMounted',
    urlField: 'geminiUrl',
    inspectStage: '正在检测 Gemini 网页版状态',
    runStage: ({ mode }) => (mode === 'chat' ? '正在后台启动 Gemini 聊天' : '正在后台启动 Gemini 任务/Agent'),
    buttonHint: '右侧栏 Gemini 网页版按钮',
    readyHint: 'Gemini 网页版桥接已就绪，可直接后台调用自选模型执行聊天、任务或 Agent。',
    defaultInspectTimeoutMs: DEFAULT_INSPECT_TIMEOUT_MS,
    idleTimeoutMs: effectiveIdleTimeoutMs,
    syncHandoffMs: SYNC_HANDOFF_MS,
    maxStatusWaitMs: MAX_STATUS_WAIT_MS,
    minRunTimeoutMs: 10000,
    buildHistoryEntry: (job, result) => {
      const entry = {
        ...result,
        jobId: job.jobId,
        mode: job.mode || 'chat',
        requestedModel: job.model || '',
        requestedThinking: job.thinking || '',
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
      mode: h.selectedMode || h.mode || 'chat',
      selectedModel: h.selectedModel || h.requestedModel || '',
      conversationUrl: h.conversationUrl || '',
      finishedAt: h.finishedAt,
      elapsedSec: h.elapsedSec,
      ...(h.responseText ? { responsePreview: String(h.responseText).slice(0, 200) } : {}),
      ...(h.error ? { error: h.error } : {}),
    }),
    formatActiveJob: (j) => ({ model: j.selectedModel || j.model || '' }),
    buildJobFields: ({ mode = 'chat', model = '', thinking = '', conversationUrl = '', prompt = '' }) => ({
      mode,
      model,
      thinking,
      selectedMode: '',
      selectedModel: '',
      selectedThinking: '',
      conversationUrl: conversationUrl || '',
      prompt,
      partialText: '',
    }),
    buildJobPayload: ({ mode, prompt, model, thinking, newChat, conversationUrl, scale }) => ({
      mode,
      prompt,
      model,
      thinking,
      newChat: Boolean(newChat),
      conversationUrl,
      scale: Number(scale) || 2,
    }),
    buildSnapshotFields: (job) => ({
      mode: job.selectedMode || job.mode || 'chat',
      selectedModel: job.selectedModel || job.model || '',
      ...(job.selectedThinking || job.thinking ? { selectedThinking: job.selectedThinking || job.thinking } : {}),
      conversationUrl: job.conversationUrl || '',
      ...(job.partialText ? { partialText: job.partialText } : {}),
    }),
    buildFailureExtras: failureExtras,
    buildDispatchLogArgs: ({ mode, model }) => [mode || '-', model || 'default'],
    buildWaitVerb: () => '执行中',
    buildSubmitHint: (job, { mode }) => `已提交 Gemini 网页版后台${mode === 'chat' ? '聊天' : '任务/Agent'}请求（后台不限时长持续等待直至完成）。请调用 gemini_status({ job_id: "${job.jobId}", wait: true }) 等待并取回结果。`,
    buildHandoffHint: (job, { mode }, elapsedSec) => `Gemini 网页版${mode === 'chat' ? '回复' : '任务/Agent'}仍在后台运行中（已等待 ${elapsedSec}s，未中断、未取消）。请调用 gemini_status({ job_id: "${job.jobId}", wait: true }) 继续等待取回。`,
    log,
  });

  const { getStatus, getJobStatus, startDispatchedJob, runPrimaryJob } = runner;

  async function inspectGemini({ showWindow = false, probe = false, timeoutMs = DEFAULT_INSPECT_TIMEOUT_MS, signal = null } = {}) {
    const started = startDispatchedJob({
      action: 'inspect',
      showWindow: Boolean(showWindow),
      probe: Boolean(probe),
      timeoutMs,
      signal,
    });
    return started.immediate || started.job.donePromise;
  }

  async function captureGemini({ scale = 2, showWindow = true, timeoutMs = 60000, signal = null } = {}) {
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

  async function runGemini({
    prompt = '',
    mode = 'chat',
    model = '',
    thinking = '',
    newChat = undefined,
    conversationUrl = '',
    showWindow = false,
    wait = true,
    waitTimeoutMs = 0,
    timeoutMs = 0,
    signal = null,
    waitSignal = null,
  } = {}) {
    const cleanMode = normalizeGeminiMode(mode, 'chat');
    if (!cleanMode) {
      return { ok: false, status: 'invalid_args', error: 'mode 必须为 "chat"、"task" 或 "agent"' };
    }
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      return { ok: false, status: 'invalid_args', error: 'prompt 不能为空' };
    }
    const cleanConvUrl = String(conversationUrl || '').trim();
    if (cleanConvUrl && !isSafeGeminiWebUrl(cleanConvUrl)) {
      return { ok: false, status: 'invalid_args', error: 'conversation_url 必须为合法的 https://gemini.google.com/... 链接' };
    }
    const effNewChat = cleanConvUrl
      ? false
      : (newChat === undefined || newChat === null || newChat === '' ? true : parseBoolFlag(newChat, true));

    return runPrimaryJob({
      mode: cleanMode,
      prompt: cleanPrompt,
      model: String(model || '').trim(),
      thinking: String(thinking || '').trim(),
      newChat: effNewChat,
      conversationUrl: cleanConvUrl,
      showWindow: Boolean(showWindow),
      timeoutMs,
    }, { wait, waitTimeoutMs, signal, waitSignal });
  }

  const handleInternalGeminiRoute = createInternalBridgeRouteHandler({
    prefix: 'gemini',
    primaryRoute: 'run',
    getStatus,
    getJobStatus,
    onInspect: (b, signal) => inspectGemini({
      showWindow: Boolean(b.showWindow ?? b.show_window),
      probe: Boolean(b.probe),
      timeoutMs: b.timeoutMs ?? b.timeout_ms,
      signal,
    }),
    onPrimary: (b, waitSignal) => runGemini({
      prompt: b.prompt || '',
      mode: b.mode || 'chat',
      model: b.model || '',
      thinking: b.thinking ?? b.thinking_level ?? b.thinkingLevel ?? '',
      newChat: b.newChat ?? b.new_chat,
      conversationUrl: b.conversationUrl ?? b.conversation_url ?? '',
      showWindow: parseBoolFlag(b.showWindow ?? b.show_window, false),
      wait: parseBoolFlag(b.wait, true),
      waitTimeoutMs: b.waitTimeoutMs ?? b.wait_timeout_ms ?? 0,
      timeoutMs: b.timeoutMs ?? b.timeout_ms,
      waitSignal,
    }),
    onCapture: (b, signal) => captureGemini({
      scale: b.scale,
      showWindow: parseBoolFlag(b.showWindow ?? b.show_window, true),
      timeoutMs: b.timeoutMs ?? b.timeout_ms,
      signal,
    }),
  });

  async function handleApiGeminiRoute(req, res, _url, p) {
    const progMatch = p.match(/^\/api\/gemini\/bridge\/progress\/([a-zA-Z0-9_-]+)$/);
    if (progMatch && req.method === 'POST') {
      const job = jobs.get(progMatch[1]);
      if (!job) return json(res, 404, { ok: false, error: 'job not active' });
      const b = await readBody(req).catch(() => ({}));
      if (b.stage) job.stage = String(b.stage).slice(0, 120);
      if (b.detail !== undefined) job.detail = String(b.detail || '').slice(0, 300);
      if (b.selectedMode) job.selectedMode = String(b.selectedMode).slice(0, 40);
      if (b.selectedModel) job.selectedModel = String(b.selectedModel).slice(0, 120);
      if (b.selectedThinking) job.selectedThinking = String(b.selectedThinking).slice(0, 80);
      if (b.conversationUrl && isSafeGeminiWebUrl(b.conversationUrl)) {
        job.conversationUrl = String(b.conversationUrl).slice(0, 500);
      }
      if (typeof b.partialText === 'string' && b.partialText) {
        job.partialText = b.partialText.slice(-MAX_PARTIAL_TEXT_CHARS);
      }
      job.bumpTimer();
      broadcastState();
      return json(res, 200, { ok: true });
    }

    const resMatch = p.match(/^\/api\/gemini\/bridge\/result\/([a-zA-Z0-9_-]+)$/);
    if (resMatch && req.method === 'POST') {
      const job = jobs.get(resMatch[1]);
      if (!job) return json(res, 404, { ok: false, error: 'job not active' });
      const b = await readBody(req).catch(() => ({}));
      const convUrl = isSafeGeminiWebUrl(b.conversationUrl || b.geminiUrl)
        ? String(b.conversationUrl || b.geminiUrl).slice(0, 500)
        : (job.conversationUrl || '');
      const rawRespText = typeof b.responseText === 'string' ? b.responseText : '';
      const responseText = rawRespText.length > MAX_RESPONSE_TEXT_CHARS
        ? `${rawRespText.slice(0, MAX_RESPONSE_TEXT_CHARS)}\n\n[已截断：原始回复共 ${rawRespText.length} 字符]`
        : rawRespText;

      job.finish({
        ok: Boolean(b.ok),
        status: String(b.status || (b.ok ? 'completed' : 'failed')),
        jobId: job.jobId,
        mode: job.mode || 'chat',
        ...(b.selectedMode ? { selectedMode: String(b.selectedMode).slice(0, 40) } : (job.selectedMode ? { selectedMode: job.selectedMode } : {})),
        ...(b.selectedModel ? { selectedModel: String(b.selectedModel).slice(0, 120) } : (job.selectedModel ? { selectedModel: job.selectedModel } : {})),
        ...(b.selectedThinking ? { selectedThinking: String(b.selectedThinking).slice(0, 80) } : (job.selectedThinking ? { selectedThinking: job.selectedThinking } : {})),
        ...(Array.isArray(b.availableModels) && b.availableModels.length ? { availableModels: b.availableModels.slice(0, 30) } : {}),
        ...(Array.isArray(b.availableThinkingLevels) && b.availableThinkingLevels.length ? { availableThinkingLevels: b.availableThinkingLevels.slice(0, 20) } : {}),
        ...(convUrl ? { conversationUrl: convUrl } : {}),
        ...(responseText ? { responseText } : {}),
        ...(b.thoughtSummary ? { thoughtSummary: String(b.thoughtSummary).slice(0, 16000) } : {}),
        ...(Array.isArray(b.taskSteps) && b.taskSteps.length ? { taskSteps: b.taskSteps.slice(0, 50) } : {}),
        message: String(b.message || ''),
        ...(b.error ? { error: String(b.error) } : {}),
        ...(b.needsUserAction ? { needsUserAction: String(b.needsUserAction) } : {}),
        ...(b.dom ? { dom: b.dom } : {}),
        ...(b.probe ? { probe: b.probe } : {}),
        ...(b.meta ? { meta: b.meta } : {}),
        ...(b.bytesBase64 ? {
          mimeType: String(b.mimeType || 'image/png'),
          bytesBase64: String(b.bytesBase64),
          width: Number(b.width) || 0,
          height: Number(b.height) || 0,
        } : {}),
      });
      return json(res, 200, { ok: true });
    }

    return false;
  }

  return {
    core,
    getStatus,
    getJobStatus,
    inspectGemini,
    runGemini,
    captureGemini,
    handleInternalGeminiRoute,
    handleApiGeminiRoute,
    closeAll,
  };
}
