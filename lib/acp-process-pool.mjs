import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import { validCwd } from './keystore-settings.mjs';
import { getActiveHarnessId, getHarnessProfile, normalizeHarnessId, resolveHarnessExe } from './harness.mjs';
import { isInsideRootPath } from './routes-fs-attachments.mjs';
import { resolveSpawnCommand } from './util.mjs';
import { applyChildProxyEnv } from './proxy-http.mjs';
import { prependPwshShimToEnv, resolvePwshExe } from './pwsh-shell.mjs';
import { writeFileAtomicSync } from './session-store.mjs';

export function acpRequest(connAgent, method, params, options = {}) {
  const rawReq = connAgent?._rawRequest || connAgent?.request;
  if (typeof rawReq !== 'function') {
    return Promise.reject(new Error(`ACP agent unavailable for ${method}`));
  }
  const opts = options && typeof options === 'object' ? options : {};
  const timeoutMs = Number(opts.timeoutMs ?? opts.timeout ?? 0);
  const outerSignal = opts.cancellationSignal || opts.signal || null;
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0) && !outerSignal) {
    return rawReq.call(connAgent, method, params, opts);
  }
  const ac = new AbortController();
  let timer = null;
  let timedOut = false;
  const onOuterAbort = () => ac.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted) ac.abort(outerSignal.reason);
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`ACP ${method} timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  }
  const sdkOpts = { ...opts };
  delete sdkOpts.timeout;
  delete sdkOpts.timeoutMs;
  delete sdkOpts.signal;
  sdkOpts.cancellationSignal = ac.signal;
  if (sdkOpts.stopWaitingOnCancel === undefined) sdkOpts.stopWaitingOnCancel = true;
  return Promise.resolve(rawReq.call(connAgent, method, params, sdkOpts))
    .catch((err) => {
      if (timedOut) {
        const timeoutErr = new Error(`ACP ${method} timeout after ${timeoutMs}ms`);
        timeoutErr.code = 'ACP_TIMEOUT';
        timeoutErr.cause = err;
        throw timeoutErr;
      }
      throw err;
    })
    .finally(() => {
      if (timer) clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
    });
}

export function installAcpRequestTimeout(connAgent) {
  if (!connAgent || typeof connAgent.request !== 'function' || connAgent._timeoutWrapped) return connAgent;
  const rawRequest = connAgent.request.bind(connAgent);
  connAgent._rawRequest = rawRequest;
  connAgent._timeoutWrapped = true;
  connAgent.request = (method, params, options) => acpRequest(connAgent, method, params, options);
  return connAgent;
}

export function isAcpAuthError(err) {
  return /Authentication required|not logged into Antigravity|unauthorized|\b401\b/i.test(String(err?.message || err || ''));
}

export function isAcpSessionLockError(err) {
  return /installation_id|EACCES|EPERM|Access is denied|already in use|locked by another process|resource temporarily unavailable/i.test(String(err?.message || err || ''));
}

export function isTransientPromptError(err) {
  const msg = String(err?.message || err || '');
  if (!msg) return false;
  if (/Authentication required|invalid_api_key|exceeded_current_quota|insufficient_quota|permission_denied|\b(?:400|401|403|429)\b|Too Many Requests|rate.?limit/i.test(msg)) {
    return false;
  }
  return /API error.*EOF|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENETUNREACH|socket hang up|network socket disconnected|Connection error|connection reset|connection closed|fetch failed|stream ended before interaction\.completed|Premature close|UND_ERR_|connection terminated|stream terminated|other side closed|upstream connect error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|\b50[234]\b/i.test(msg);
}

function detectTextEncoding(buf) {
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return 'utf-8-bom';
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return 'utf-16le';
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) return 'utf-16be';
  return 'auto';
}

function decodeTextBuffer(buf) {
  const enc = detectTextEncoding(buf);
  if (enc === 'utf-8-bom') return { text: buf.subarray(3).toString('utf8'), encoding: enc };
  if (enc === 'utf-16le') return { text: buf.subarray(2).toString('utf16le'), encoding: enc };
  if (enc === 'utf-16be') {
    const body = Buffer.from(buf.subarray(2));
    if (body.length % 2 === 1) return { text: null, encoding: 'binary' };
    body.swap16();
    return { text: body.toString('utf16le'), encoding: enc };
  }
  const probe = buf.length > 8192 ? buf.subarray(0, 8192) : buf;
  if (probe.includes(0)) return { text: null, encoding: 'binary' };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' };
  } catch {
    try {
      return { text: new TextDecoder('gb18030', { fatal: true }).decode(buf), encoding: 'gb18030' };
    } catch {
      return { text: null, encoding: 'binary' };
    }
  }
}

export async function readAcpTextFile(params, { baseCwd = '' } = {}) {
  const rawPath = String(params?.path || '');
  if (!rawPath || rawPath.includes('\0')) {
    throw acp.RequestError.invalidParams(null, '无效的文件路径');
  }
  const filePath = path.isAbsolute(rawPath)
    ? rawPath
    : (baseCwd ? path.resolve(baseCwd, rawPath) : path.resolve(rawPath));
  // 整文件读取绝不返回掐头去尾的截断内容：调用方（如编辑器）会把返回值原样写回，中间占位符会真实损毁文件。
  const MAX_WHOLE_READ_CHARS = 128000;
  const isWholeRead = params?.line == null && params?.limit == null;
  let stat = null;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') throw acp.RequestError.resourceNotFound(filePath);
    throw err;
  }
  if (stat.isDirectory()) {
    throw acp.RequestError.invalidParams(null, `路径是目录而非文件：${filePath}`);
  }
  if (isWholeRead && stat.size > MAX_WHOLE_READ_CHARS * 4) {
    throw new Error(`文件过大（${Math.round(stat.size / 1024)} KB），为避免撑爆上下文请使用 line/limit 参数按行分段读取`);
  }
  let buf;
  try {
    buf = await fs.promises.readFile(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') throw acp.RequestError.resourceNotFound(filePath);
    if (err?.code === 'EISDIR') throw acp.RequestError.invalidParams(null, `路径是目录而非文件：${filePath}`);
    throw err;
  }
  const decoded = decodeTextBuffer(buf);
  if (decoded.encoding === 'binary' || decoded.text === null) {
    throw acp.RequestError.invalidParams(null, `不支持读取二进制文件或无法识别的文件编码：${filePath}`);
  }
  const raw = decoded.text;
  if (isWholeRead) {
    if (raw.length > MAX_WHOLE_READ_CHARS) {
      throw new Error(`文件过大（${raw.length} 字符），整文件读取已拒绝以避免截断内容被误写回，请使用 line/limit 参数按行分段读取`);
    }
    return { content: raw };
  }
  const lines = raw.split(/\r?\n/);
  const start = Math.max(0, (Number(params.line) || 1) - 1);
  const limit = params.limit != null ? Math.max(0, Number(params.limit)) : lines.length;
  const sliced = lines.slice(start, start + limit).join('\n');
  if (sliced.length > MAX_WHOLE_READ_CHARS) {
    return { content: `${sliced.slice(0, MAX_WHOLE_READ_CHARS)}\n…[本段超长已截断至 ${MAX_WHOLE_READ_CHARS} 字符，请缩小 limit 重读]` };
  }
  return { content: sliced };
}

export function createAcpProcessPool({
  ROOT_DIR = '',
  DATA_DIR = '',
  CFG,
  log,
  settings,
  syncAgyTokenStores,
  bustModelCaches,
  panelSessions,
  emitTo,
  emitSession,
  notifySessionsListChanged,
  clearUnsolicitedBusy,
  handleUpdate,
  handlePermission,
  subagentPerms,
  checkSessionTaskBusy,
  getSessionHarness,
  resolveEffectiveProxyUrl = null,
}) {
  const agents = new Map();
  const pendingAgents = new Map();

  function agentMapKey(cwd, harnessId = null) {
    const h = normalizeHarnessId(harnessId || getActiveHarnessId(settings));
    const resolved = path.resolve(validCwd(cwd) ? cwd : settings.cwd);
    return `${h}:${resolved}`;
  }

  function findAgentEntryByKey(map, key) {
    if (map.has(key)) return [key, map.get(key)];
    if (process.platform === 'win32') {
      const low = key.toLowerCase();
      for (const [k, v] of map.entries()) {
        if (String(k).toLowerCase() === low) return [k, v];
      }
    }
    return null;
  }

  function getSessionAppliedState(agent, sid) {
    if (!agent || !sid) return null;
    if (!(agent._sessionStates instanceof Map)) return null;
    return agent._sessionStates.get(sid) || null;
  }

  function setSessionAppliedState(agent, sid, patch = {}) {
    if (!agent || !sid) return null;
    if (!(agent._sessionStates instanceof Map)) agent._sessionStates = new Map();
    const prev = agent._sessionStates.get(sid) || {};
    const next = { ...prev, ...patch };
    agent._sessionStates.set(sid, next);
    return next;
  }

  function deleteSessionAppliedState(agent, sid) {
    if (!agent || !sid || !(agent._sessionStates instanceof Map)) return false;
    return agent._sessionStates.delete(sid);
  }

  function resetAppliedModelState(s) {
    if (!s) return;
    if (s.agent && s.sid) deleteSessionAppliedState(s.agent, s.sid);
    s._appliedModel = null;
    s._appliedWireModel = null;
    s._appliedThought = null;
  }

  function killProcessTreeSync(proc) {
    if (!proc) return;
    const pid = Number(proc.pid || 0);
    if (process.platform === 'win32' && pid > 0) {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 1500,
          stdio: 'ignore',
        });
      } catch { /* ignore */ }
    }
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
  }

  function recycleAgentNow(agent, keyOverride = '') {
    if (!agent) return false;
    const key = keyOverride || agentMapKey(agent.cwd, agent.harness);
    if (agents.get(key) === agent) agents.delete(key);
    agent.warmSession = null;
    agent.warmCreatedAt = 0;
    try { agent.alive = false; killProcessTreeSync(agent.proc); } catch { /* ignore */ }
    for (const s of panelSessions.values()) {
      if (s.agent === agent) {
        s.agent = null;
        resetAppliedModelState(s);
      }
    }
    return true;
  }

  function isAgentInUse(agent) {
    if (!agent) return false;
    for (const s of panelSessions.values()) {
      if (s.agent === agent && checkSessionTaskBusy(s)) return true;
      for (const sub of (s.subagents?.values() || [])) {
        if (sub && sub.status === 'running' && sub._agent === agent) return true;
      }
    }
    return false;
  }

  function maybeRecycleStaleKimiAgent(agent) {
    if (!agent || !getHarnessProfile(agent.harness).syncConfig || !agent._kimiConfigStale) return false;
    if (isAgentInUse(agent)) return false;
    agent._kimiConfigStale = false;
    log('[agent] recycling stale', agent.harness, 'agent', agent.cwd);
    return recycleAgentNow(agent);
  }

  function evictAgents(protectedKey = '') {
    const maxCap = Math.max(1, Math.floor(Number(CFG.maxAgents) || 8));
    if (agents.size <= maxCap) return;
    const sorted = [...agents.entries()].sort((x, y) => x[1].lastUsedAt - y[1].lastUsedAt);
    const defaultKeys = new Set([
      agentMapKey(settings.cwd, 'agy'),
      agentMapKey(settings.cwd, 'kimi'),
    ]);
    const safeProtected = protectedKey ? String(protectedKey) : '';
    while (agents.size > maxCap && sorted.length) {
      const [k, a] = sorted.shift();
      if (defaultKeys.has(k) || k === safeProtected || pendingAgents.has(k) || isAgentInUse(a)) continue;
      agents.delete(k);
      try { a.alive = false; killProcessTreeSync(a.proc); } catch { /* ignore */ }
      log('[agent] evicted', k);
    }
  }

  function restartAgentForCwd(cwd, harnessId = null) {
    const key = agentMapKey(cwd, harnessId);
    const a = agents.get(key);
    if (!a) return false;
    agents.delete(key);
    try { a.alive = false; killProcessTreeSync(a.proc); } catch { /* ignore */ }
    log('[agent] recovery restart', key);
    return true;
  }

  function releaseAgentsForWorkspace(targetDir) {
    const resolvedTarget = path.resolve(String(targetDir || ''));
    if (!resolvedTarget) return 0;
    let released = 0;
    for (const [key, a] of [...agents.entries()]) {
      const aCwd = a?.cwd ? path.resolve(String(a.cwd)) : '';
      if (aCwd && isInsideRootPath(aCwd, resolvedTarget)) {
        agents.delete(key);
        pendingAgents.delete(key);
        try { a.alive = false; killProcessTreeSync(a.proc); } catch { /* ignore */ }
        released += 1;
      }
    }
    if (released > 0) log('[agent] released for workspace delete:', resolvedTarget, 'count=', released);
    return released;
  }

  function isRecoverableStartError(err) {
    const msg = String(err?.message || err || '');
    return /Failed to start Antigravity conversation|not logged into Antigravity|session.*not found|conversation.*not found|Failed to create conversation|ACP connection closed|initialized by another opener/i.test(msg);
  }

  function shutdownAllAgents() {
    for (const [, a] of agents) {
      killProcessTreeSync(a?.proc);
    }
    agents.clear();
    pendingAgents.clear();
  }

  async function restartAllAgents({ resetSessions = false } = {}) {
    try { await syncAgyTokenStores(); } catch { /* ignore */ }
    bustModelCaches();
    for (const [, a] of agents) {
      killProcessTreeSync(a?.proc);
    }
    agents.clear();
    pendingAgents.clear();
    for (const s of panelSessions.values()) {
      const prevHarness = s.agent?.harness || s._sessionHarness || getSessionHarness(s);
      const keepSid = Boolean(!resetSessions && s.sid && getHarnessProfile(prevHarness).supportsSessionLoad);
      s.agent = null;
      resetAppliedModelState(s);
      if (!keepSid) {
        s.sid = null;
        if (s.events?.some((e) => e?.t === 'user' || e?.t === 'chunk') || Number(s._turnsCount || 0) > 0) {
          s._needsContextReplay = true;
        }
      }
    }
  }

  function handleReadTextFile(agent, { params }) {
    return readAcpTextFile(params, { baseCwd: agent?.cwd || '' });
  }

  async function handleWriteTextFile(agent, { params }) {
    const rawPath = String(params?.path || '');
    if (!rawPath || rawPath.includes('\0')) {
      throw acp.RequestError.invalidParams(null, '无效的文件路径');
    }
    const reqSid = String(params?.sessionId || '').trim();
    if (reqSid) {
      for (const s of panelSessions.values()) {
        if (s.sid === reqSid && (s._deleted || s._turnCancelMode)) {
          throw new Error('该会话回合已取消或已删除，已拒绝迟到的文件写入');
        }
      }
      const subRule = typeof subagentPerms?.get === 'function' ? subagentPerms.get(reqSid) : null;
      const liveSubParentMode = (subRule?.parentSessionId && panelSessions.get(subRule.parentSessionId)?.mode) || subRule?.parentMode;
      let readOnlyBlocked = Boolean(subRule?.denyAll || liveSubParentMode === 'plan');
      if (!readOnlyBlocked) {
        for (const s of panelSessions.values()) {
          if (s.sid === reqSid && s.mode === 'plan') {
            readOnlyBlocked = true;
            break;
          }
          if (s.subagents) {
            for (const sub of s.subagents.values()) {
              if (sub && (sub.sid === reqSid || sub._sid === reqSid) && s.mode === 'plan') {
                readOnlyBlocked = true;
                break;
              }
            }
          }
          if (readOnlyBlocked) break;
        }
      }
      if (readOnlyBlocked) {
        throw new Error('当前处于计划模式，已禁止写入文件');
      }
    }
    const filePath = path.isAbsolute(rawPath)
      ? rawPath
      : (agent?.cwd ? path.resolve(agent.cwd, rawPath) : path.resolve(rawPath));
    const text = String(params?.content ?? '');
    let outPayload = text;
    if (fs.existsSync(filePath)) {
      const stat = await fs.promises.stat(filePath);
      if (stat.isDirectory()) {
        throw acp.RequestError.invalidParams(null, `路径是目录而非文件：${filePath}`);
      }
      const existing = await fs.promises.readFile(filePath);
      const enc = detectTextEncoding(existing);
      if (enc === 'utf-8-bom') {
        outPayload = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')]);
      } else if (enc === 'utf-16le') {
        outPayload = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]);
      } else if (enc === 'utf-16be') {
        const body = Buffer.from(text, 'utf16le');
        body.swap16();
        outPayload = Buffer.concat([Buffer.from([0xFE, 0xFF]), body]);
      } else {
        const decoded = decodeTextBuffer(existing);
        if (decoded.encoding === 'gb18030' || decoded.encoding === 'binary') {
          throw new Error(`原文件为 ${decoded.encoding} 编码，直接按 UTF-8 覆盖会损毁中文或二进制内容，请改用脚本显式转换`);
        }
      }
    }
    writeFileAtomicSync(filePath, outPayload);
    return {};
  }

  async function createAgent(cwd, targetHarness = null) {
    const harness = normalizeHarnessId(targetHarness || getActiveHarnessId(settings));
    const profile = getHarnessProfile(harness);

    const t0 = Date.now();
    const exe = resolveHarnessExe(harness, settings);
    const spawnArgs = Array.isArray(profile.spawnArgs)
      ? [...profile.spawnArgs]
      : ['acp', '--stdio'];
    const env = { ...process.env };
    delete env.AGY_INTERNAL_TOKEN;
    delete env.AGY_ACCESS_PASSCODE;
    delete env.AGY_AUTH_SECRET;
    const driverMeta = profile.prepareSpawn?.({ env, DATA_DIR, ROOT_DIR, CFG, settings, log }) || {};
    if (process.platform === 'win32') {
      env.NO_COLOR = '1';
      const pwshExe = resolvePwshExe();
      if (pwshExe) env.AGY_PWSH_SHIM_TARGET = pwshExe;
      prependPwshShimToEnv(env);
    }
    if (CFG?.port && !env.AGY_ACP_PORT) env.AGY_ACP_PORT = String(CFG.port);
    const effectiveProxy = typeof resolveEffectiveProxyUrl === 'function'
      ? await resolveEffectiveProxyUrl()
      : settings.proxy;
    applyChildProxyEnv(env, effectiveProxy, settings.proxyScope);

    const spec = resolveSpawnCommand(exe, spawnArgs);
    const proc = spawn(spec.command, spec.args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    const mapKey = agentMapKey(cwd, harness);
    const agent = {
      harness,
      cwd, proc, conn: null, lastUsedAt: Date.now(),
      caps: { models: [], modes: [], commands: [] },
      steeringSupported: false,
      updateSink: new Map(),
      perm: new Map(),
      onExitListeners: new Set(),
      _sessionStates: new Map(),
      alive: true,
      ...driverMeta,
    };

    const spawnErrPromise = new Promise((_, reject) => {
      proc.once('error', (err) => {
        agent.alive = false;
        log(`[${harness}:spawn-err]`, cwd, err.message);
        reject(new Error(`启动 ${profile.name} 失败 (${exe}): ${err.message}`));
      });
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => {
      const t = d.trim();
      if (t) {
        log(`[${harness}:err]`, cwd, t.slice(0, 300));
        if (/attempt\s*\d+|EOF|retrying|429|timeout|reset|ECONN|socket hang up/i.test(t)) {
          for (const s of panelSessions.values()) {
            if (s.agent === agent && s.busy) {
              emitTo(s, { t: 'phase', phase: 'retrying', detail: t.slice(0, 120), ts: Date.now() });
            }
          }
        }
      }
    });

    proc.on('exit', (code) => {
      agent.alive = false;
      if (agents.get(mapKey) === agent) agents.delete(mapKey);
      log(`[${harness}:exit]`, cwd, code);
      for (const fn of [...(agent.onExitListeners || [])]) {
        try { fn(code); } catch { /* ignore */ }
      }
      agent.onExitListeners?.clear();
      for (const [, entry] of agent.perm) {
        const fn = typeof entry === 'function' ? entry : entry?.done;
        if (typeof fn === 'function') fn({ outcome: { outcome: 'cancelled' } });
      }
      agent.perm.clear();
      for (const s of panelSessions.values()) {
        if (s.subagents && s.subagents.size > 0) {
          for (const sub of s.subagents.values()) {
            if (sub && sub._agent === agent) {
              sub._agent = null;
              sub._sid = null;
            }
          }
        }
        if (s.agent !== agent) continue;
        s.agent = null;
        resetAppliedModelState(s);
        const canNativeReload = Boolean(s.sid && getHarnessProfile(agent.harness).supportsSessionLoad);
        if (!canNativeReload) {
          s.sid = null;
          if (s.events?.some((e) => e?.t === 'user' || e?.t === 'chunk') || Number(s._turnsCount || 0) > 0) {
            s._needsContextReplay = true;
          }
        }
        for (const [, done] of s.asks) done('');
        s.asks.clear();
        clearUnsolicitedBusy(s);
        if (s.activeTools) s.activeTools.clear();
        if (s._stepBlockingTools) s._stepBlockingTools.clear();
        if (s.busy && !s._activeTurnPromise) {
          s.busy = false;
          emitSession(s, { t: 'error', message: `${profile.name} 进程已退出` });
          emitSession(s, { t: 'done', stopReason: 'error', usage: null });
        }
        notifySessionsListChanged();
      }
    });

    const app = acp.client({ name: 'agy-acp-panel' })
      .onRequest('session/request_permission', (ctx) => handlePermission(agent, ctx))
      .onRequest('fs/read_text_file', (ctx) => handleReadTextFile(agent, ctx))
      .onRequest('fs/write_text_file', (ctx) => handleWriteTextFile(agent, ctx))
      .onNotification('session/update', (ctx) => handleUpdate(agent, ctx));

    const stream = acp.ndJsonStream(Writable.toWeb(proc.stdin), Readable.toWeb(proc.stdout));
    const conn = app.connect(stream);
    installAcpRequestTimeout(conn.agent);
    agent.conn = conn;

    try {
      const initRes = await Promise.race([
        conn.agent.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
        }, { timeout: 60000 }),
        spawnErrPromise,
      ]);
      agent.caps.authMethods = Array.isArray(initRes?.authMethods) ? initRes.authMethods : [];
      const agentCaps = initRes?.agentCapabilities || {};
      const sessCaps = agentCaps.sessionCapabilities || agentCaps.session_capabilities || {};
      const mcpCaps = agentCaps.mcpCapabilities || agentCaps.mcp_capabilities || {};
      const promptCaps = agentCaps.promptCapabilities || agentCaps.prompt_capabilities || {};
      agent.supportsAdditionalDirs = Boolean(sessCaps.additionalDirectories);
      agent.supportsHttpMcp = Boolean(mcpCaps.http);
      agent.supportsSseMcp = Boolean(mcpCaps.sse);
      agent.supportsAudioPrompt = Boolean(promptCaps.audio);
      agent.supportsSystemPromptAppend = Boolean(agentCaps._meta?.antigravity?.systemPrompt?.append);
      agent.steeringSupported = Boolean(
        initRes?._meta?.steering?.supported
        ?? agentCaps?._meta?.steering?.supported
        ?? agentCaps?.steering?.supported,
      );
    } catch (err) {
      agent.alive = false;
      try { proc.kill(); } catch { /* ignore */ }
      throw err;
    }

    log('[agent] ready', harness, cwd, `${Date.now() - t0}ms`);
    return agent;
  }

  async function getAgent(cwd, targetHarness = null) {
    const h = normalizeHarnessId(targetHarness || getActiveHarnessId(settings));
    const resolvedCwd = path.resolve(validCwd(cwd) ? cwd : settings.cwd);
    const key = agentMapKey(resolvedCwd, h);
    const existingHit = findAgentEntryByKey(agents, key);
    const existingKey = existingHit ? existingHit[0] : key;
    const existing = existingHit ? existingHit[1] : null;
    if (existing && existing.alive) {
      if (existing._kimiConfigStale && !isAgentInUse(existing)) {
        maybeRecycleStaleKimiAgent(existing);
      } else {
        existing.lastUsedAt = Date.now();
        return existing;
      }
    }
    if (existing && !existing.alive) agents.delete(existingKey);
    const pendingHit = findAgentEntryByKey(pendingAgents, key);
    if (pendingHit) return pendingHit[1];

    const p = createAgent(resolvedCwd, h).then((a) => {
      a.lastUsedAt = Date.now();
      agents.set(key, a);
      pendingAgents.delete(key);
      evictAgents(key);
      return a;
    }, (err) => {
      pendingAgents.delete(key);
      throw err;
    });
    pendingAgents.set(key, p);
    return p;
  }

  function bustWarmSessions() {
    for (const a of agents.values()) {
      a.warmSession = null;
      a.warmCreatedAt = 0;
    }
  }

  function syncKimiRuntimeConfig() {
    if (!DATA_DIR) return { changed: false, modelCount: 0 };
    const driver = getHarnessProfile('kimi');
    const synced = driver.syncConfig?.({ DATA_DIR, ROOT_DIR, CFG, settings, log }) || { changed: false, modelCount: 0 };
    if (!synced.changed) return synced;
    for (const [key, a] of [...agents.entries()]) {
      if (!getHarnessProfile(a?.harness).syncConfig) continue;
      if (isAgentInUse(a)) {
        a._kimiConfigStale = true;
        continue;
      }
      recycleAgentNow(a, key);
    }
    return synced;
  }

  return {
    agents,
    pendingAgents,
    agentMapKey,
    getSessionAppliedState,
    setSessionAppliedState,
    deleteSessionAppliedState,
    resetAppliedModelState,
    recycleAgentNow,
    maybeRecycleStaleKimiAgent,
    getAgent,
    isAgentInUse,
    evictAgents,
    restartAgentForCwd,
    releaseAgentsForWorkspace,
    isRecoverableStartError,
    killProcessTreeSync,
    shutdownAllAgents,
    restartAllAgents,
    createAgent,
    bustWarmSessions,
    syncKimiRuntimeConfig,
  };
}
