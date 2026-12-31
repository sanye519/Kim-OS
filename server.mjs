/**
 * agy-acp —— Antigravity ACP 网关 + Web 前端
 *
 * 通过统一 AppContext 装配核心域服务，通过 ExtensionRegistry 管理重功能扩展边界，
 * 为自适应 Web 工作台与双 ACP 执行内核（Antigravity + Kimi Code）提供 HTTP 与 SSE 网关。
 */

import './lib/load-env.mjs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createProxyHttpClient,
  json,
  readStreamText,
} from './lib/proxy-http.mjs';
import { createSkillsService } from './lib/skills.mjs';
import { createDocumentPreviewService } from './lib/document-preview.mjs';
import { createGitWorktreeService } from './lib/git-worktree.mjs';
import { createBuiltinMcpRegistry } from './lib/mcp-builtin-tools.mjs';
import { createQuotaService } from './lib/quota.mjs';
import { createTokenLedger } from './lib/token-ledger.mjs';
import {
  AGY_TOKEN_FILE,
  DEFAULT_SETTINGS,
  createKeystoreSettings,
  defaultAgyExe,
  detectGoogleAiEmail,
  getWorkspacePref,
  normalizeGoogleAccounts,
  validCwd,
} from './lib/keystore-settings.mjs';
import { createSessionAskService } from './lib/session-ask.mjs';
import { createSubagentRuntime } from './lib/subagent-runtime.mjs';
import {
  IMAGE_EXT_RE,
  createFsAttachmentRoutes,
  guessMimeFromName,
  peekZipEntriesFromFile,
} from './lib/routes-fs-attachments.mjs';
import { createAdminRoutes } from './lib/routes-admin.mjs';
import { APP_DOMAIN_KEYS } from './lib/contracts.mjs';
import { createPromptMcpBuilder } from './lib/prompt-mcp-builder.mjs';
import { createStaticServer, isAllowedHostHeader, isCrossSiteRequest, isLoopbackReq, resolveAllowedCorsOrigin } from './lib/static-server.mjs';
import {
  VALID_EFFORTS,
  createModelCatalog,
  formatAcpModes,
  formatAcpModels,
  inferModelEfforts,
  isDeepSeekReasoningModel,
  isForcedThinkingModel,
  resolveCustomModelEfforts,
  sanitizeEfforts,
} from './lib/model-catalog.mjs';
import {
  broadcastSessionListEvent,
  coalesceHistoryTurns,
  compactStoredDiffs,
  createSessionStore,
  estimateTextTokens,
  sessionTurnCount,
  visibleTurnCount,
  trimStoredToolText,
  trimToolText,
  writeFileAtomicSync,
} from './lib/session-store.mjs';
import { createCompactionEngine } from './lib/compaction-engine.mjs';
import { createAcpEvents } from './lib/acp-events.mjs';
import { createAcpRuntime } from './lib/acp-runtime.mjs';
import { getActiveHarnessId } from './lib/harness.mjs';
import { createSessionRoutes } from './lib/routes-sessions.mjs';
import { createAppContext, createAssetVersionInjector, createAsyncLogger, createVirtualAssetBundler } from './lib/app-context.mjs';
import { createExtensionRegistry } from './lib/extension-registry.mjs';
import { registerBuiltinExtensions } from './lib/extensions/index.mjs';
import { createRuntimeRegistry } from './lib/runtime-adapter.mjs';
import { createTurnCheckpointStore } from './lib/turn-checkpoint.mjs';

const ROOT_DIR = import.meta.dirname || '.';
const PACKAGE_META = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
const APP_VERSION = String(PACKAGE_META.version || '0.0.0');
const ACP_SDK_VERSION = String(PACKAGE_META.dependencies?.['@agentclientprotocol/sdk'] || 'unknown');
const BOOT_ID = crypto.randomUUID().slice(0, 12);
const DATA_DIR = process.env.AGY_ACP_DATA_DIR ? path.resolve(process.env.AGY_ACP_DATA_DIR) : path.resolve(ROOT_DIR, 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const SESSIONS_INDEX_FILE = path.join(DATA_DIR, 'sessions-index.json');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const TOKEN_USAGE_FILE = path.join(DATA_DIR, 'token-usage.json');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

const CFG = {
  port: Number(process.env.AGY_ACP_PORT || 7791),
  host: process.env.AGY_ACP_HOST || '127.0.0.1',
  maxAgents: Math.max(1, Math.floor(Number(process.env.AGY_ACP_MAX_AGENTS || 8)) || 8),
  promptTimeoutMs: Number(process.env.AGY_ACP_TIMEOUT || 1800000),
  streamIdleTimeoutMs: Number(process.env.AGY_ACP_STREAM_IDLE_MS ?? 90000),
  permTimeoutMs: Number(process.env.AGY_ACP_PERM_TIMEOUT || 600000),
  askTimeoutMs: Number(process.env.AGY_ACP_ASK_TIMEOUT || 0),
  publicDir: path.resolve(ROOT_DIR, 'public'),
  logDir: process.env.AGY_ACP_ISOLATED === '1'
    ? path.join(DATA_DIR, 'logs')
    : path.resolve(ROOT_DIR, 'logs'),
};

fs.mkdirSync(CFG.logDir, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const INTERNAL_TOKEN = String(process.env.AGY_INTERNAL_TOKEN || '').trim() || crypto.randomBytes(32).toString('hex');
process.env.AGY_INTERNAL_TOKEN = INTERNAL_TOKEN;
const INTERNAL_TOKEN_FILE = path.join(DATA_DIR, '.internal-token');
function persistInternalTokenFile() {
  try {
    writeFileAtomicSync(INTERNAL_TOKEN_FILE, INTERNAL_TOKEN, { mode: 0o600 });
  } catch (err) {
    console.error(`[fatal] 写入网关内部通行证失败 (${INTERNAL_TOKEN_FILE}):`, err?.message || err);
    throw err;
  }
}

function hasValidInternalToken(req) {
  const provided = String(req.headers['x-agy-internal-token'] || '').trim();
  if (!provided) return false;
  try {
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(INTERNAL_TOKEN, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

const log = createAsyncLogger({
  logDir: CFG.logDir,
  prefix: 'gw',
  verbose: !!process.env.AGY_ACP_VERBOSE,
});
const LOG_FILE = log.getLogFile();
const assetVersionInjector = createAssetVersionInjector(CFG.publicDir);
const virtualAssetBundler = createVirtualAssetBundler(CFG.publicDir);

const subagentPerms = new Map();
const pendingAgyCliLogins = new Map();

// ───────────────────────── 应用上下文与基础服务装配 ─────────────────────────
const appCtx = createAppContext({
  ROOT_DIR,
  APP_VERSION,
  ACP_SDK_VERSION,
  BOOT_ID,
  DATA_DIR,
  SETTINGS_FILE,
  SESSIONS_FILE,
  SESSIONS_INDEX_FILE,
  SESSIONS_DIR,
  TOKEN_USAGE_FILE,
  UPLOADS_DIR,
  LOG_FILE,
  CFG,
  log,
  assetVersionInjector,
  virtualAssetBundler,
  subagentPerms,
  pendingAgyCliLogins,
  AGY_TOKEN_FILE,
  DEFAULT_SETTINGS,
  VALID_EFFORTS,
  IMAGE_EXT_RE,
  defaultAgyExe,
  detectGoogleAiEmail,
  getWorkspacePref,
  normalizeGoogleAccounts,
  validCwd,
  isLoopbackReq,
  isDeepSeekReasoningModel,
  formatAcpModes,
  formatAcpModels,
  inferModelEfforts,
  isForcedThinkingModel,
  resolveCustomModelEfforts,
  sanitizeEfforts,
  coalesceHistoryTurns,
  compactStoredDiffs,
  estimateTextTokens,
  sessionTurnCount,
  visibleTurnCount,
  trimStoredToolText,
  trimToolText,
  writeFileAtomicSync,
  guessMimeFromName,
  peekZipEntriesFromFile,
  readStreamText,
});
appCtx.register('appCtx', appCtx);
appCtx.defineDomains(APP_DOMAIN_KEYS);

// 预绑定存在前向依赖的延迟代理函数，服务就绪后自动切到真实实现
for (const fnName of [
  'sessionEventDigest',
  'emitSession',
  'isSessionTurnActive',
  'maybeDrainSessionQueue',
  'publicSubagentSummary',
  'notifySubWaiters',
  'emitSubEvent',
  'getAgent',
  'compactSessionNativeAsync',
  'stopSubagent',
  'waitAllRunningSubagents',
  'formatCompletedSubagentsForModel',
  'spawnSubagent',
  'openUpstreamStream',
  'normalizeGooglePlanName',
  'scanSkills',
]) {
  appCtx.register(fnName, appCtx.lazyFn(fnName));
}

// 1. 凭据、设置、模型目录与会话存储
const keystoreSvc = createKeystoreSettings(appCtx.withOverrides({
  getOpenUpstreamStream: () => appCtx.openUpstreamStream,
}));
appCtx.provide(keystoreSvc);
appCtx.provide(createModelCatalog(appCtx));
appCtx.register('isCustomModel', (m) => Boolean(appCtx.parseCustomModel(m)));

const sessionStore = createSessionStore(appCtx);
appCtx.provide(sessionStore);
appCtx.register('store', sessionStore);

// 2. Prompt/MCP、鉴权、静态托管、网络代理、技能、配额、账本、预览与工作树
const promptMcp = createPromptMcpBuilder(appCtx.withOverrides({
  getScanSkills: () => appCtx.scanSkills,
}));
appCtx.provide(promptMcp);

const staticSvc = createStaticServer(appCtx);
const proxySvc = createProxyHttpClient(appCtx);
appCtx.provide(proxySvc);
appCtx.register('proxy', proxySvc);

appCtx.provide(createSkillsService(appCtx));
appCtx.provide(createQuotaService(appCtx));
const tokenLedger = createTokenLedger(appCtx);
appCtx.provide(tokenLedger);
let tokenUsagePushTimer = null;
tokenLedger.addTokenChangeListener?.(() => {
  if (tokenUsagePushTimer) return;
  tokenUsagePushTimer = setTimeout(() => {
    tokenUsagePushTimer = null;
    try { broadcastSessionListEvent(appCtx.sessionListSse, { t: 'token_usage', ts: Date.now() }); } catch { /* ignore */ }
  }, 250);
  tokenUsagePushTimer.unref?.();
});
appCtx.provide(createDocumentPreviewService(appCtx));

const gitWorktree = createGitWorktreeService(appCtx);
const builtinMcp = createBuiltinMcpRegistry();
const turnCheckpoint = createTurnCheckpointStore(appCtx);
appCtx.provide({
  gitWorktree,
  worktree: gitWorktree,
  builtinMcp,
  turnCheckpoint,
  hasAnyEnabledMcp: () => Boolean(promptMcp.hasExtraMcps() || builtinMcp.hasEnabledTools()),
});

// 3. 重功能扩展注册与初始化（离线翻译、Gemini/Flow 内嵌、AI 托管浏览器投屏、Gitee 等）
const extensionRegistry = registerBuiltinExtensions(createExtensionRegistry({ ctx: appCtx, log }));
extensionRegistry.initAll();
const translateExt = extensionRegistry.getInstance('translate');
const flowBrowserExt = extensionRegistry.getInstance('flow-browser');
const getCdpBrowser = () => extensionRegistry.getInstance('browser-live')?.cdpBrowser || null;
appCtx.provide({
  extensionRegistry,
  localTranslate: translateExt?.localTranslate || null,
  translateService: translateExt || null,
  flowBridge: flowBrowserExt?.flowBridge || null,
  geminiBridge: flowBrowserExt?.geminiBridge || null,
  ensureCdpBrowser: (...a) => getCdpBrowser()?.ensureCdpBrowser?.(...a) ?? Promise.resolve(false),
  noteBrowserToolActivity: (...a) => getCdpBrowser()?.noteBrowserToolActivity?.(...a),
  stopAllScreencasts: (...a) => getCdpBrowser()?.stopAllScreencasts?.(...a) ?? Promise.resolve(),
});

// 4. 优雅重启协调
let _gracefulRestarting = false;
function triggerGracefulRestart({ reason = 'user-api' } = {}) {
  if (_gracefulRestarting) return false;
  _gracefulRestarting = true;
  log('[admin:restart] graceful restart requested:', reason);
  const payload = { t: 'server_restarting', reason, ts: Date.now() };
  broadcastSessionListEvent(appCtx.sessionListSse, payload);
  for (const s of appCtx.panelSessions.values()) {
    for (const w of [...(s.sse || [])]) {
      try { w(payload); } catch { /* ignore */ }
    }
  }
  setTimeout(() => {
    try { appCtx.persistSessionsSync(); } catch { /* ignore */ }
    try { log.flushSync(); } catch { /* ignore */ }
    try {
      if (process.platform === 'win32') {
        const runPs1 = path.join(ROOT_DIR, 'run.ps1');
        if (fs.existsSync(runPs1)) {
          const sup = spawn(
            'powershell.exe',
            ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', runPs1],
            { cwd: ROOT_DIR, detached: true, stdio: 'ignore', windowsHide: true },
          );
          sup.unref();
        }
      } else {
        const runSh = path.join(ROOT_DIR, 'run.sh');
        if (fs.existsSync(runSh)) {
          const sup = spawn('bash', [runSh, '--daemon'], { cwd: ROOT_DIR, detached: true, stdio: 'ignore' });
          sup.unref();
        }
      }
    } catch (e) {
      log('[admin:restart] supervisor spawn err:', e?.message || e);
    }
    try { server.close(); } catch { /* ignore */ }
    try { log.close(); } catch { /* ignore */ }
    setTimeout(() => process.exit(0), 120);
  }, 350);
  return true;
}
appCtx.register('triggerGracefulRestart', triggerGracefulRestart);

// 5. 事件管道、上下文压缩、交互提问、双 ACP（Antigravity + Kimi Code）执行器与子代理调度
appCtx.provide(createAcpEvents(appCtx));
const compactionEngine = createCompactionEngine(appCtx);
appCtx.register('compactionEngine', compactionEngine);
appCtx.provide(createSessionAskService(appCtx));
appCtx.provide(createAcpRuntime(appCtx));
appCtx.provide(createSubagentRuntime(appCtx));

const runtimeRegistry = createRuntimeRegistry(appCtx);
appCtx.provide({ runtimeRegistry, runtime: runtimeRegistry });

// 6. 扩展按需 MCP 工具注册 + 核心 HTTP 路由
extensionRegistry.registerMcpAll();
const fsAttachmentRoutes = createFsAttachmentRoutes(appCtx);
appCtx.provide(fsAttachmentRoutes);
const adminRoutes = createAdminRoutes(appCtx);
const sessionRoutes = createSessionRoutes(appCtx);

// ───────────────────────── HTTP / SSE 主网关 ─────────────────────────
const server = http.createServer(async (req, res) => {
  const ae = String(req.headers['accept-encoding'] || '');
  res._acceptGzip = /\bgzip\b/i.test(ae);
  res._acceptBrotli = /\bbr\b/i.test(ae);
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || `${CFG.host}:${CFG.port}`}`);
  } catch {
    return json(res, 400, { error: '请求地址或 Host 无效' });
  }
  const p = url.pathname;
  let decodedPath = p;
  try {
    decodedPath = decodeURIComponent(p);
  } catch {
    return json(res, 400, { error: '请求路径编码无效' });
  }
  const normDecodedPath = path.posix.normalize(decodedPath.replace(/\\/g, '/'));
  const isInternalPath = p.startsWith('/_internal/')
    || normDecodedPath.startsWith('/_internal/')
    || normDecodedPath === '/_internal';
  const isApiPath = p.startsWith('/api/')
    || normDecodedPath.startsWith('/api/')
    || normDecodedPath === '/api';
  const isTranslateShareReq = p === '/api/translate'
    && Boolean(translateExt?.verifyTranslateShareToken?.(req));
  const isPeerSyncReq = (p === '/api/sync/peer-push' || p.startsWith('/api/sync/peer-media/'))
    && Boolean(appCtx.get?.('giteeSync')?.verifyPeerSyncRequest?.(req));

  // 只接受本机 / IP / 登记过的 Host（含已保存的公网域名）
  if (!isAllowedHostHeader(req.headers.host, appCtx.settings?.observedPublicOrigins) && !isTranslateShareReq && !isPeerSyncReq) {
    return json(res, 421, { error: '未登记的访问域名：请把该域名加入 AGY_ALLOWED_HOSTS' });
  }
  const allowedOrigin = resolveAllowedCorsOrigin(req);
  res._corsOrigin = allowedOrigin;
  if (allowedOrigin) {
    res.setHeader('access-control-allow-origin', allowedOrigin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-headers', 'content-type, x-file-name, x-file-mime, x-frame-title');
    res.setHeader('access-control-allow-methods', 'GET,POST,PUT,DELETE,OPTIONS');
  }
  if (req.method === 'OPTIONS') { res.writeHead(allowedOrigin ? 204 : 403); return res.end(); }
  if (isApiPath && isCrossSiteRequest(req)) {
    return json(res, 403, { error: '已拒绝来自其他网站的请求' });
  }

  if (isInternalPath) {
    if (!isLoopbackReq(req) || req.headers.origin || req.headers.referer || !hasValidInternalToken(req)) {
      return json(res, 403, { error: '仅本机内部进程允许访问' });
    }
  }

  try {
    if (p === '/health') {
      return json(res, 200, {
        ok: true,
        bootId: BOOT_ID,
        agents: appCtx.agents.size,
        sessions: appCtx.panelSessions.size,
        ask: promptMcp.askOn(),
        harness: getActiveHarnessId(appCtx.settings),
        runtime: runtimeRegistry.healthSummary(),
        extensions: extensionRegistry.listStatus(),
        defaultCwd: appCtx.settings.cwd,
        pid: process.pid,
        node: process.version,
        sdk: ACP_SDK_VERSION,
        appVersion: APP_VERSION,
        uptime: Math.round(process.uptime()),
      });
    }

    if (await extensionRegistry.handleInternalRoute(req, res, url, p) || res.writableEnded || res.headersSent) return;
    if (await sessionRoutes.handleInternalRoute(req, res, url, p) || res.writableEnded || res.headersSent) return;

    if (!isTranslateShareReq && !isPeerSyncReq && !req.headers['x-agy-translate-hop']) {
      const trustProxy = process.env.AGY_TRUST_PROXY === '1';
      const rawHost = String((trustProxy ? req.headers['x-forwarded-host'] : '') || req.headers.host || '').split(',')[0].trim();
      if (rawHost && /^[a-z0-9.:[\]-]+$/i.test(rawHost) && isAllowedHostHeader(rawHost, appCtx.settings?.observedPublicOrigins)) {
        const fwdProto = trustProxy ? String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() : '';
        const proto = (fwdProto === 'https' || fwdProto === 'http') ? fwdProto : (req.socket?.encrypted ? 'https' : 'http');
        translateExt?.recordObservedOrigin?.(`${proto}://${rawHost}`);
      }
    }

    if (await extensionRegistry.handleApiRoute(req, res, url, p) || res.writableEnded || res.headersSent) return;
    if (await fsAttachmentRoutes.handleFsAttachmentRoute(req, res, url, p) || res.writableEnded || res.headersSent) return;
    if (await adminRoutes.handleAdminRoute(req, res, url, p) || res.writableEnded || res.headersSent) return;
    if (await sessionRoutes.handleSessionRoute(req, res, url, p) || res.writableEnded || res.headersSent) return;

    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if (isRead && (p === '/' || p === '/dsh.html')) {
      if (staticSvc.serveDashboard(req, res, 'dsh.html', url)) return;
    }
    if (isRead && p.startsWith('/bundle/')) {
      if (staticSvc.serveVirtualBundle(req, res, p.slice('/bundle/'.length))) return;
    }
    if (isRead && p !== '/') {
      if (staticSvc.serveStatic(req, res, p.replace(/^\/+/, ''))) return;
    }
    if (!isRead && !isApiPath && !isInternalPath) return json(res, 405, { error: 'method not allowed' });

    json(res, 404, { error: 'not found' });
  } catch (e) {
    log('[http:err]', e.message);
    const status = Number(e?.statusCode) >= 400 && Number(e?.statusCode) < 500 ? Number(e.statusCode) : 500;
    if (!res.headersSent) json(res, status, { error: e.message });
    else try { res.end(); } catch { /* ignore */ }
  }
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
// 只约束「请求体接收」时长；SSE 等长响应不受影响
server.requestTimeout = 10 * 60 * 1000;

let serverListening = false;

function startListening(host) {
  server.listen(CFG.port, host, async () => {
    // 只有真正成功绑住端口后才写内部通行证、恢复会话与迁移账本，避免端口冲突退出的第二实例破坏在跑实例的共享文件
    persistInternalTokenFile();
    appCtx.restoreSessions();
    appCtx.importHistoricalTokenUsage();
    serverListening = true;
    log(`[boot] agy-acp on http://${host}:${CFG.port}  cwd=${appCtx.settings.cwd} ask=${promptMcp.askOn()}`);
    if (process.env.AGY_ACP_ISOLATED === '1') return;
    promptMcp.ensureDefaultHooksInstalled();
    await proxySvc.autoAdaptProxyPort().catch(() => {});
    appCtx.syncAgyTokenStores().then((ok) => log('[agy:cred] sync ' + (ok ? 'ok' : 'skipped'))).catch(() => {});
    await extensionRegistry.bootAll();
    fsAttachmentRoutes.pruneUploadsDir().catch(() => {});
    // 扩展初始化与端口绑定均已就绪，下一事件循环立即触发断点续跑（不阻塞后续内核预热）
    setImmediate(() => {
      try {
        appCtx.resumeInterruptedSessionsOnBoot();
      } catch (e) {
        log('[boot:auto-resume]', e?.message || e);
      }
    });
    const warmProviders = (appCtx.settings.customProviders || []).slice(0, 3);
    for (const prov of warmProviders) {
      if (prov?.baseUrl) proxySvc.prewarmUpstream(prov.baseUrl).catch(() => {});
    }
    try {
      const a = await appCtx.getAgent(appCtx.settings.cwd, 'agy');
      appCtx.warmNextSession(a);
      log('[boot] agy ready, models=' + a.caps.models.length);
    } catch (e) {
      log('[boot] agy warmup failed: ' + e.message);
    }
    if ((appCtx.settings.customProviders || []).length > 0) {
      appCtx.getAgent(appCtx.settings.cwd, 'kimi')
        .then((ka) => {
          appCtx.warmNextSession(ka);
          log('[boot] kimi ready, models=' + ka.caps.models.length);
        })
        .catch((e) => log('[boot] kimi warmup skipped: ' + e.message));
    }
  });
}

let shutdownDone = false;
function shutdownResources() {
  if (shutdownDone) return;
  shutdownDone = true;
  try { extensionRegistry.disposeAll(); } catch { /* ignore */ }
  try { appCtx.shutdownAllAgents?.(); } catch { /* ignore */ }
  if (serverListening) {
    try { appCtx.persistSessionsSync(); } catch { /* ignore */ }
    try { appCtx.persistTokenUsageLedger?.(); } catch { /* ignore */ }
  }
  try { log.close(); } catch { /* ignore */ }
}

// 端口被占用时必须明确退出：否则进程会挂着不退出，外部看门狗会以为服务还活着
server.on('error', (e) => {
  if (e?.code === 'EADDRINUSE') {
    log(`[boot:fail] 端口 ${CFG.port} 已被占用，请先关闭占用该端口的进程，或改用 AGY_ACP_PORT 指定其他端口`);
    try { log.flushSync(); } catch { /* ignore */ }
    process.exit(1);
  }
  log('[server:error]', e?.stack || String(e));
  try { log.flushSync(); } catch { /* ignore */ }
});
startListening(CFG.host);

process.on('exit', shutdownResources);
process.on('SIGINT', () => {
  try { shutdownResources(); } catch { /* ignore */ }
  process.exit(0);
});
process.on('SIGTERM', () => {
  try { shutdownResources(); } catch { /* ignore */ }
  process.exit(0);
});
process.on('uncaughtException', (e) => { log('[fatal]', e?.stack || String(e)); log.flushSync(); });
process.on('unhandledRejection', (e) => { log('[fatal:rej]', e?.stack || String(e)); log.flushSync(); });
const clientErrorLogState = { lastLogAt: 0, suppressed: 0 };
server.on('clientError', (e, sock) => {
  const msg = String(e?.message || e || 'client error');
  const now = Date.now();
  if (now - clientErrorLogState.lastLogAt < 60000) {
    clientErrorLogState.suppressed += 1;
  } else {
    const extra = clientErrorLogState.suppressed > 0 ? `（上分钟另有 ${clientErrorLogState.suppressed} 次同类连接中断）` : '';
    clientErrorLogState.lastLogAt = now;
    clientErrorLogState.suppressed = 0;
    log('[clientError]', `${msg}${extra}`);
  }
  try { sock.destroy(); } catch { /* ignore */ }
});
