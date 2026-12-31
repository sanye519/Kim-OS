import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

export const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');
export const PORT = Number(process.env.AGY_SMOKE_PORT || (20000 + Math.floor(Math.random() * 20000)));
export const BASE_URL = `http://127.0.0.1:${PORT}`;
export const SMOKE_INTERNAL_TOKEN = 'smoke-internal-token-0123456789abcdef0123456789abcdef';

// 仍供 VM 沙箱单测读取的前端源码映射表（只保留实际有调用方的 4 项）
const REACT_SOURCE_MAP = {
  'dsh-core.js': [
    'web/src/engine/core.js',
    'web/src/engine/prefs-layout.js',
    'web/src/engine/prefs-sync.js',
    'web/src/engine/tooltip.js',
    'web/src/engine/clipboard.js',
    'web/src/engine/feedback.js',
  ],
  'dsh-sidebar.js': [
    'web/src/features/sidebar.jsx',
    'web/src/features/history-window.js',
    'web/src/features/session-controller.js',
  ],
  'dsh-turn-render.js': [
    'web/src/features/turn-render.jsx',
    'web/src/features/turn-render-user.jsx',
    'web/src/features/turn-summary.jsx',
  ],
  'dsh-tools-ask.js': [
    'web/src/features/tools-render.jsx',
    'web/src/features/tools-ask.jsx',
    'web/src/features/turn-metrics.js',
  ],
};

export function readPublicFiles(...relPaths) {
  const chunks = [];
  for (const rel of relPaths) {
    const key = String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
    const mapped = REACT_SOURCE_MAP[key];
    if (mapped) {
      for (const srcRel of mapped) {
        chunks.push(fs.readFileSync(path.join(ROOT_DIR, ...srcRel.split('/')), 'utf8'));
      }
    } else {
      chunks.push(fs.readFileSync(path.join(ROOT_DIR, 'public', ...key.split('/')), 'utf8'));
    }
  }
  return chunks.join('\n');
}

export function readSourceGroup(relDir, files) {
  const base = path.join(ROOT_DIR, ...String(relDir).split('/'));
  return files.map((f) => fs.readFileSync(path.join(base, f), 'utf8')).join('\n');
}

export async function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), String(prefix || 'agy-test-')));
  try {
    return await fn(dir);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function waitForCondition(predicate, { timeoutMs = 5000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 5000);
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await predicate();
      if (val) return val;
      lastErr = null;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, Math.max(5, Number(intervalMs) || 20)));
  }
  throw new Error(`waitForCondition timeout (${timeoutMs}ms): ${label}${lastErr ? ` (${lastErr.message})` : ''}`);
}

export function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export function makeFakeAcpAgent(overrides = {}) {
  return {
    harness: 'agy',
    cwd: os.tmpdir(),
    alive: true,
    caps: { models: [], modes: [{ id: 'default' }, { id: 'auto' }, { id: 'plan' }], commands: [] },
    updateSink: new Map(),
    perm: new Map(),
    onExitListeners: new Set(),
    _sessionStates: new Map(),
    conn: {
      agent: {
        request: async () => ({ stopReason: 'end_turn' }),
        notify: async () => {},
      },
    },
    ...overrides,
  };
}

export function makeAcpEventsDeps(overrides = {}) {
  return {
    CFG: {},
    log: () => {},
    settings: {},
    panelSessions: new Map(),
    ensureSessionLoaded: () => {},
    scheduleSaveSessions: () => {},
    resolveModelMaxContext: () => 200000,
    parseCustomModel: () => null,
    publicQueue: () => [],
    countRunningSubagents: () => 0,
    sessionListSse: new Set(),
    notifySessionsListChanged: () => {},
    maybeDrainSessionQueue: () => {},
    noteBrowserToolActivity: () => {},
    subagentPerms: new Map(),
    publicSubagentSummary: () => ({}),
    notifySubWaiters: () => {},
    emitSubEvent: () => {},
    getSessionAwaitingKind: () => null,
    ...overrides,
  };
}

export function makeTokenLedgerDeps(filePath, overrides = {}) {
  return {
    TOKEN_USAGE_FILE: filePath,
    panelSessions: new Map(),
    ensureSessionLoaded: () => {},
    parseCustomModel: () => null,
    settings: { customProviders: [] },
    writeFileAtomicSync: (fp, str) => fs.writeFileSync(fp, str, 'utf8'),
    log: () => {},
    ...overrides,
  };
}

export function makeSessionActionRoutesDeps(overrides = {}) {
  return {
    SESSIONS_DIR: os.tmpdir(),
    validCwd: (p) => Boolean(p),
    log: () => {},
    settings: { customProviders: [] },
    parseCustomModel: () => null,
    publicSettings: () => ({}),
    panelSessions: new Map(),
    ensureSessionLoaded: () => {},
    dirtySessionIds: new Set(),
    deletedSessionIds: new Set(),
    scheduleSaveSessions: () => {},
    emitTo: () => {},
    emitSession: () => {},
    createPanelSession: () => null,
    publicQueue: (s) => s?.queue || [],
    getSessionAwaitingKind: () => null,
    summary: (s) => ({ id: s?.id, lastCtxUsed: s?.lastCtxUsed || 0 }),
    notifySessionsListChanged: () => {},
    purgeAgyConversation: () => {},
    isSessionTurnActive: (s) => Boolean(s?.busy),
    applySessionModel: async () => {},
    abortActiveTurn: () => {},
    isSessionTaskBusy: (s) => Boolean(s?.busy),
    steerSessionTurn: async () => ({ native: false }),
    launchSessionTurn: () => {},
    buildGoalStartPrompt: (x) => String(x || ''),
    buildGoalContinuePrompt: () => '',
    inspectSessionContext: () => ({}),
    buildUserNotes: () => '',
    gitWorktree: null,
    buildEnabledSkillsNote: () => '',
    resolvePlanApprovalInSession: () => null,
    ...overrides,
  };
}

export function makeSessionStoreDeps(baseDir, overrides = {}) {
  const dir = baseDir || os.tmpdir();
  return {
    BOOT_ID: 'test-boot',
    SESSIONS_FILE: path.join(dir, 'sessions.json'),
    SESSIONS_INDEX_FILE: path.join(dir, 'sessions-index.json'),
    SESSIONS_DIR: path.join(dir, 'sessions'),
    CFG: {},
    log: () => {},
    settings: { cwd: dir, workspaces: [dir] },
    validCwd: (p) => Boolean(p),
    resolveModelMaxContext: () => 256000,
    parseCustomModel: () => null,
    listCustomModels: () => [],
    sessionEventDigest: () => ({}),
    emitSession: () => {},
    isSessionTaskBusy: (s) => Boolean(s?.busy),
    isSessionTurnActive: (s) => Boolean(s?.busy),
    isCustomModel: (m) => String(m || '').startsWith('custom:'),
    getSessionWaitingOn: () => null,
    publicSwarm: () => null,
    ...overrides,
  };
}

export function makeSubagentRuntimeDeps(overrides = {}) {
  return {
    DATA_DIR: os.tmpdir(),
    CFG: { promptTimeoutMs: 60000 },
    log: () => {},
    settings: { cwd: os.tmpdir(), customProviders: [] },
    trimStoredToolText: (s) => s,
    compactStoredDiffs: (d) => d,
    trimToolText: (s) => s,
    buildUserNotes: () => '',
    hasChromeDevtoolsMcp: () => false,
    buildMcpServers: () => [],
    agents: new Map(),
    ensureSessionLoaded: () => {},
    scheduleSaveSessions: () => {},
    getAgent: async () => null,
    addMetricStep: () => {},
    reportedGenerationTokens: () => 0,
    buildDshTurnMeta: () => null,
    emitTo: () => {},
    emitSession: () => {},
    VALID_EFFORTS: new Set(['off', 'low', 'medium', 'high', 'xhigh', 'max']),
    listCustomModels: () => [],
    parseCustomModel: () => null,
    requestSessionNew: async () => ({ sessionId: 'sub-sid-1', modes: { availableModes: [{ id: 'auto' }] }, configOptions: [] }),
    countRunningSubagents: () => 0,
    summary: () => ({}),
    notifySessionsListChanged: () => {},
    maybeDrainSessionQueue: () => {},
    recordTokenUsage: () => {},
    ensureCdpBrowser: async () => {},
    subagentPerms: new Map(),
    ...overrides,
  };
}

export function makeTurnRunnerDeps(overrides = {}) {
  return {
    DATA_DIR: os.tmpdir(),
    UPLOADS_DIR: os.tmpdir(),
    CFG: { promptTimeoutMs: 15000, streamIdleTimeoutMs: 0 },
    log: () => {},
    settings: { cwd: os.tmpdir(), crossSessionEnabled: false, autoSessionTitle: false },
    syncAgyTokenStores: async () => {},
    buildUserNotes: () => '',
    panelSessions: new Map(),
    ensureSessionLoaded: () => {},
    scheduleSaveSessions: () => {},
    addMetricStep: () => {},
    reportedGenerationTokens: () => 0,
    buildDshTurnMeta: () => null,
    resetTurnMetrics: () => {},
    finalizeSessionStepsOnCleanDone: () => {},
    emitTo: () => {},
    emitSession: () => {},
    clearUnsolicitedBusy: (s) => { if (s) s._unsolicitedBusy = false; },
    scheduleUnsolicitedSettle: () => {},
    isSessionTurnActive: (s) => Boolean(s && (s.busy || s._unsolicitedBusy)),
    resolveModelMaxContext: () => 256000,
    parseCustomModel: () => null,
    publicQueue: () => [],
    countRunningSubagents: () => 0,
    waitAllRunningSubagents: async () => ({ aborted: false, completed: [] }),
    formatCompletedSubagentsForModel: () => '',
    notifySessionsListChanged: () => {},
    submitPlanApprovalInSession: async () => ({ ok: true }),
    saveSessionImages: () => [],
    coalesceHistoryTurns: () => [],
    buildReferencedSessionsContext: () => '',
    recordTokenUsage: () => {},
    stopSubagent: () => {},
    evictAgents: () => {},
    restartAgentForCwd: () => {},
    isRecoverableStartError: () => false,
    isTransientPromptError: () => false,
    createAgent: async () => makeFakeAcpAgent(),
    applySessionModel: async () => {},
    resolveSessionHarness: () => 'agy',
    bindAcpSession: async () => {},
    getSessionAwaitingKind: () => null,
    ...overrides,
  };
}

/**
 * 公共真实子进程 NDJSON JSON-RPC ACP 仿真二进制（供 e2e-live、runtime-harness 与 browser-dual 共用）。
 * 支持：真实流式 thought/chunk/tool/usage、/_internal/ask 提问卡、session/cancel 中止、hang 超时、crash 退出。
 */
export function writeMockAcpBinary(dir, {
  serverPort = 0,
  internalToken = '',
  answerOutFile = '',
  modelValue = 'mock-model',
  agentName = 'mock-acp',
} = {}) {
  const scriptPath = path.join(dir, `${agentName}.mjs`);
  const scriptSrc = `
import fs from 'node:fs';
import readline from 'node:readline';

const BASE = ${serverPort ? JSON.stringify(`http://127.0.0.1:${serverPort}`) : "''"};
const TOKEN = ${JSON.stringify(String(internalToken || ''))};
const OUT_FILE = ${JSON.stringify(String(answerOutFile || ''))};
const MODEL_VAL = ${JSON.stringify(String(modelValue || 'mock-model'))};
let sidSeq = 0;
const activeCancels = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: ${JSON.stringify(agentName)}, version: '2.11.0' },
      },
    });
  }
  if (method === 'session/new') {
    sidSeq += 1;
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: '${agentName}-sid-' + sidSeq,
        modes: {
          currentModeId: 'auto',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'yolo', name: 'YOLO' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: MODEL_VAL,
            options: [{ value: MODEL_VAL, name: 'Mock Model' }],
          },
          {
            id: 'thinking',
            category: 'thought_level',
            currentValue: 'high',
            options: [{ value: 'low' }, { value: 'high' }],
          },
        ],
      },
    });
  }
  if (method === 'session/set_config_option') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: MODEL_VAL, options: [{ value: MODEL_VAL, name: 'Mock Model' }] },
          { id: 'thinking', category: 'thought_level', currentValue: params?.value || 'high', options: [{ value: 'low' }, { value: 'high' }] },
        ],
      },
    });
  }
  if (method === 'session/set_mode' || method === 'session/close') {
    if (id !== undefined) return send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/cancel') {
    const fn = activeCancels.get(params?.sessionId);
    if (typeof fn === 'function') fn();
    if (id !== undefined) return send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const sessionId = params?.sessionId || '';
    const promptArr = Array.isArray(params?.prompt) ? params.prompt : [];
    const promptText = promptArr.map((p) => p?.text || '').join('\\n');
    const sessMatch = promptText.match(/sessionId['":\\s]+([0-9a-f-]{36})/i);

    if (promptText.includes('__MOCK_CRASH__')) {
      process.exit(42);
      return;
    }
    if (promptText.includes('__MOCK_HANG__')) {
      // Never resolves unless cancelled or caller times out
      activeCancels.set(sessionId, () => {
        activeCancels.delete(sessionId);
        send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
      });
      return;
    }
    if (promptText.includes('__MOCK_STREAM_ABORT__')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在分析长任务…' } } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段流式正文…' } } },
      });
      let finished = false;
      const done = (stopReason) => {
        if (finished) return;
        finished = true;
        activeCancels.delete(sessionId);
        send({ jsonrpc: '2.0', id, result: { stopReason } });
      };
      activeCancels.set(sessionId, () => done('cancelled'));
      setTimeout(() => done('end_turn'), 15000);
      return;
    }
    if (promptText.includes('触发双端提问卡') && BASE) {
      const r = await fetch(BASE + '/_internal/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agy-internal-token': TOKEN },
        body: JSON.stringify({
          session: sessMatch?.[1] || '',
          question: '双端同步验证：请选择一个选项',
          header: '双端同步',
          multiSelect: false,
          options: [{ label: '选项甲' }, { label: '选项乙' }],
        }),
      });
      const askRes = await r.json().catch(() => ({}));
      if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify(askRes), 'utf8');
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '双端提问已完成，收到答案：' + (askRes.answer || '') } },
        },
      });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (promptText.includes('__MOCK_FULL_STREAM__')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先检查目标文件内容。' } } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_mock_1', title: 'Read sample.csv', kind: 'read', status: 'in_progress' } },
      });
      await new Promise((r) => setTimeout(r, 25));
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_mock_1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'alpha,100' } }] } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '真实流式端到端回复：已核对 alpha=100。' } } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'usage_update', used: 1450, size: 200000 } },
      });
      return send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 250, cachedReadTokens: 0, cachedWriteTokens: 0 } },
      });
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } },
    });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
  if (id !== undefined) {
    return send({ jsonrpc: '2.0', id, result: {} });
  }
});
`;
  fs.writeFileSync(scriptPath, scriptSrc, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${agentName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(dir, `${agentName}.sh`);
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

export function postLocalHttpJson(port, apiPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(bodyObj ?? {}), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: apiPath,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': payload.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = {};
        try { body = JSON.parse(text || '{}'); } catch { /* ignore */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

export function postLocalBinary(port, apiPath, buffer, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: apiPath,
      method: 'POST',
      headers: { 'content-length': payload.length, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = {};
        try { body = JSON.parse(text || '{}'); } catch { /* ignore */ }
        resolve({ status: res.statusCode, body, text });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

export function openLocalSse(port, apiPath, onEvent) {
  let req = null;
  const ready = new Promise((resolve, reject) => {
    req = http.get({ hostname: '127.0.0.1', port, path: apiPath }, (res) => {
      assert.equal(res.statusCode, 200, `SSE ${apiPath} status 200`);
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
          if (!dataLine) continue;
          try {
            const msg = JSON.parse(dataLine.slice(5).trim());
            onEvent?.(msg, { resolve });
          } catch { /* ignore */ }
        }
      });
    });
    req.on('error', reject);
  });
  return { req, ready, close: () => { try { req?.destroy(); } catch { /* ignore */ } } };
}

export async function invokeRouteHandler(handler, {
  method = 'GET',
  url = '/',
  body = undefined,
  headers = {},
  remoteAddress = '127.0.0.1',
  extraArgs = [],
} = {}) {
  const payload = body === undefined
    ? Buffer.alloc(0)
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  const req = Readable.from(payload.length ? [payload] : []);
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json', ...headers };
  req.socket = { remoteAddress };
  let status = 200;
  let resHeaders = {};
  const chunks = [];
  const res = {
    writableEnded: false,
    headersSent: false,
    writeHead(code, hdrs = {}) {
      status = code;
      resHeaders = { ...resHeaders, ...hdrs };
      this.headersSent = true;
    },
    setHeader(k, v) { resHeaders[String(k).toLowerCase()] = v; },
    getHeader(k) { return resHeaders[String(k).toLowerCase()]; },
    write(c) { if (c != null) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); return true; },
    end(c = '') {
      if (c != null && c !== '') chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      this.writableEnded = true;
      this.headersSent = true;
    },
  };
  const handled = await handler(req, res, ...extraArgs);
  const text = Buffer.concat(chunks).toString('utf8');
  let parsed = null;
  try { parsed = JSON.parse(text || 'null'); } catch { /* ignore */ }
  return { handled, status, headers: resHeaders, text, body: parsed };
}

export function initTestGitRepo(dir, { bare = false, initialCommit = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const run = (args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', windowsHide: true });
  if (bare) {
    run(['init', '--bare']);
    return;
  }
  run(['init']);
  run(['config', 'user.email', 'smoke@example.com']);
  run(['config', 'user.name', 'Smoke Test']);
  if (initialCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
    run(['add', '.']);
    run(['commit', '-m', 'init']);
  }
}

export function makeSseCaptureSet(events) {
  const sink = (chunk) => {
    assert.equal(typeof chunk, 'string', 'SSE sink expects string frame');
    if (chunk.startsWith('data: ')) {
      try { events.push(JSON.parse(chunk.slice(6).trim())); } catch { /* ignore */ }
    }
  };
  sink.write = sink;
  return new Set([sink]);
}

export function makeAcpRuntimeDeps(overrides = {}) {
  return {
    log: () => {},
    logWarn: () => {},
    logErr: () => {},
    sessions: new Map(),
    getClient: () => null,
    getHarnessForSession: () => 'agy',
    getHarnessLabel: () => 'Antigravity',
    isKimiSession: () => false,
    isAgyModeEnabled: () => true,
    isAgyAuthRequiredError: () => false,
    isSessionIdUnsupportedError: () => false,
    getLiveSettings: () => ({}),
    getSessionCwd: () => process.cwd(),
    getSessionModeId: () => 'auto',
    getSessionModelId: () => '',
    getSessionEffort: () => '',
    getDefaultModeId: () => 'auto',
    setSessionModeId: () => {},
    setSessionModelId: () => {},
    setSessionEffort: () => {},
    normalizeModeIdForHarness: (_h, m) => m || 'auto',
    normalizeModelIdForHarness: (_h, m) => m || '',
    isExplicitModelForHarness: () => false,
    isModelAvailableForHarness: () => true,
    resolveAcpModelAlias: (_h, m) => m || '',
    resolveDisplayModel: (_h, m) => m || '',
    rememberSessionCwd: () => {},
    buildSystemPrompt: () => '',
    buildUserNotes: () => '',
    getAcpMcpServers: () => [],
    getSessionEnv: () => ({}),
    saveSession: () => {},
    touchSessionIndex: () => {},
    emitTo: () => {},
    emitSession: () => {},
    broadcastSessions: () => {},
    resetTurnMetrics: () => {},
    updateTurnMetrics: () => {},
    recordTurnUsage: () => {},
    finalizeTurnMetrics: () => ({}),
    ensureTurnCheckpointBaseline: () => {},
    recordTurnFileChange: () => {},
    finalizeTurnChanges: () => {},
    clearTurnPendingAsks: () => {},
    clearTurnPendingPermissions: () => {},
    pruneTurnEvents: () => {},
    coalesceHistoryTurns: () => {},
    scheduleSessionAutoTitle: () => {},
    shouldAutoRenameSession: () => false,
    isSessionBusy: () => false,
    streamIdleTimeoutMs: 60000,
    ...overrides,
  };
}

export function collectStaticCheckTargets() {
  const targets = [
    'server.mjs',
    'ask-mcp.mjs',
    'tests/smoke.mjs',
  ].map((rel) => path.join(ROOT_DIR, rel));

  const walkJs = (dir, extRe) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkJs(full, extRe);
      else if (entry.isFile() && extRe.test(entry.name)) targets.push(full);
    }
  };
  walkJs(path.join(ROOT_DIR, 'lib'), /\.(?:mjs|js)$/);
  walkJs(path.join(ROOT_DIR, 'public'), /\.js$/);
  walkJs(path.join(ROOT_DIR, 'web', 'src'), /\.js$/);
  walkJs(path.join(ROOT_DIR, 'extensions', 'gemini-embed'), /\.js$/);
  walkJs(path.join(ROOT_DIR, 'tools'), /\.mjs$/);
  walkJs(path.join(ROOT_DIR, '.agents', 'skills'), /\.(?:mjs|js)$/);
  walkJs(path.join(ROOT_DIR, 'tests', 'suites'), /\.mjs$/);
  return targets.filter((fp) => fs.existsSync(fp));
}

export function buildTempFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-smoke-'));
  const dataDir = path.join(root, 'data');
  const sessionsDir = path.join(dataDir, 'sessions');
  const wsDir = path.join(root, 'workspace');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  fs.writeFileSync(
    path.join(wsDir, 'sample.csv'),
    'name,score\nalpha,100\nbeta,95\n',
    'utf8',
  );

  fs.writeFileSync(
    path.join(dataDir, 'settings.json'),
    JSON.stringify({
      cwd: wsDir,
      workspaces: [wsDir],
      agyExe: 'nonexistent-agy-smoke-bin',
      translateThinking: false,
      autoApproveTools: true,
      customProviders: [{
        id: 'smoke',
        name: 'Smoke Provider',
        baseUrl: 'https://example.invalid/v1',
        models: [{ model: 'offline-placeholder', maxContextSize: 128000 }],
      }],
    }, null, 2),
    'utf8',
  );

  const sid = '11111111-2222-4333-8444-555555555555';
  const events = [];
  const baseTs = Date.now() - 3600 * 1000;
  for (let turn = 0; turn < 15; turn++) {
    const ts = baseTs + turn * 60000;
    const isFirst = turn === 0;
    const isLast = turn === 14;
    const userText = isFirst
      ? 'EARLY_SMOKE_KEYWORD check initial setup'
      : (isLast ? 'LATEST_SMOKE_KEYWORD verify final view' : `Turn ${turn + 1} routine message`);
    events.push({
      t: 'user',
      ts,
      msgId: `u-${turn + 1}`,
      text: userText,
      rawText: userText,
    });
    for (let j = 0; j < 18; j++) {
      events.push({
        t: 'tool',
        ts: ts + j * 100 + 10,
        id: `tool-${turn}-${j}`,
        kind: 'read',
        title: (isFirst && j === 0) ? 'Run notify_user hidden tool' : `Read sample file step ${j}`,
        status: 'completed',
        rawOutput: (isFirst && j === 1) ? 'EARLY_TOOL_MARKER output payload' : `ok step ${j}`,
      });
    }
    if (isFirst) {
      events.push({ t: 'thought', ts: ts + 2000, text: 'EARLY_THOUGHT_MARKER reasoning trace' });
      events.push({ t: 'ask', ts: ts + 2200, askId: 'ask-1', question: 'Confirm launch mode?', header: 'HIDDEN_HEADER_ONLY', chosenAnswer: 'Standard' });
    }
    events.push({
      t: 'chunk',
      ts: ts + 2500,
      text: isLast ? 'Final reply LATEST_CHUNK_MARKER completed.' : `Assistant reply for turn ${turn + 1}.`,
    });
    events.push({
      t: 'done',
      ts: ts + 3000,
      usage: { inputTokens: 120, outputTokens: 45 },
      meta: { ttftMs: 320, decodeTokens: 45, outTokens: 45 },
    });
  }

  fs.writeFileSync(
    path.join(sessionsDir, `${sid}.json`),
    JSON.stringify({ id: sid, events }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dataDir, 'sessions-index.json'),
    JSON.stringify([{
      id: sid,
      cwd: wsDir,
      title: 'Smoke Fixture Session',
      model: 'gemini-4-hydrogen',
      mode: 'auto',
      archived: false,
      createdAt: baseTs,
      updatedAt: baseTs + 900000,
      turns: 15,
    }], null, 2),
    'utf8',
  );

  return { root, dataDir, wsDir, sid, sampleCsv: path.join(wsDir, 'sample.csv') };
}

export async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE_URL}/health`);
      if (r.ok) return await r.json();
    } catch (e) {
      lastErr = e;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${BASE_URL}/health: ${lastErr?.message || 'unknown error'}`);
}

export async function fetchJson(reqPath, opts = {}) {
  const { omitInternalToken = false, ...restOpts } = opts;
  const headers = { ...(restOpts.headers || {}) };
  if (reqPath.startsWith('/_internal/') && !omitInternalToken && !headers['x-agy-internal-token']) {
    headers['x-agy-internal-token'] = SMOKE_INTERNAL_TOKEN;
  }
  const r = await fetch(`${BASE_URL}${reqPath}`, { ...restOpts, headers });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, ok: r.ok, body, text };
}

export async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    // Windows 下 child.kill 只终止主进程，浏览器/服务子进程仍占用临时目录；taskkill /T /F 同步结束整棵进程树
    try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
  } else {
    child.kill();
    const waited = await Promise.race([
      new Promise((resolve) => child.once('exit', () => resolve(true))),
      new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
    if (!waited && child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
      return;
    }
  }
  if (child.exitCode === null) {
    await Promise.race([
      new Promise((resolve) => child.once('exit', () => resolve(true))),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  }
}
