import crypto from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { extractAcpSessionCaps, getHarnessProfile, resolveHarnessAcpModeId, resolveHarnessForModelChoice } from './harness.mjs';
import { mergeTurnUsage, reportedInputTokens } from './token-ledger.mjs';
import { isValidEffortName, applyAcpSessionThought, extractAcpThoughtCapFromConfig } from './effort-policy.mjs';
import { spillToolOutputToDisk } from './compaction-engine.mjs';
import { getWorkspacePref, validCwd } from './keystore-settings.mjs';

export function createSubagentRuntime(deps = {}) {
  const domains = deps?.domains || null;
  const cfg = domains?.config || deps;
  const sess = domains?.sessions || deps;
  const rt = domains?.runtime || deps;
  const led = domains?.ledger || deps;
  const ext = domains?.extensions || deps;

  const {
    DATA_DIR = '',
    CFG,
    log,
    settings,
    listCustomModels,
    parseCustomModel,
  } = cfg;

  const {
    trimStoredToolText,
    compactStoredDiffs,
    trimToolText,
    ensureSessionLoaded,
    scheduleSaveSessions,
    emitTo,
    emitSession,
    notifySessionsListChanged,
  } = sess;

  const {
    buildUserNotes,
    hasChromeDevtoolsMcp,
    buildMcpServers,
    agents,
    getAgent,
    reportedGenerationTokens,
    requestSessionNew,
    countRunningSubagents,
    maybeDrainSessionQueue,
    subagentPerms,
  } = rt;

  const { recordTokenUsage } = led;
  const { ensureCdpBrowser } = ext;
  const subagentAborts = new Map();
  const subagentWaiters = new Map();
  const subSpillDir = DATA_DIR ? path.join(DATA_DIR, 'tool-spills') : '';

  function publicSubagentSummary(sub, { slim = false } = {}) {
    if (!sub) return null;
    return {
      id: sub.id,
      parentSessionId: String(sub.parentSessionId || ''),
      seq: Number(sub.seq || 1),
      source: sub.source || 'mcp',
      description: sub.description || '子代理任务',
      ...(slim ? {} : { prompt: sub.prompt || '' }),
      agentType: sub.agentType || '',
      model: sub.model || '',
      thought: sub.thought || '',
      background: Boolean(sub.background),
      status: sub.status || 'running',
      ...(sub.stopReason ? { stopReason: String(sub.stopReason) } : {}),
      startedAt: Number(sub.startedAt || 0),
      endedAt: Number(sub.endedAt || 0),
      lastActivityAt: Number(sub.lastActivityAt || sub.startedAt || 0),
      activityText: String(sub.activityText || ''),
      toolCount: Number(sub.toolCount || 0),
      stalled: Boolean(sub.stalled),
      ...(slim ? {} : { resultText: String(sub.resultText || '') }),
      error: sub.error || null,
      usage: sub.usage || null,
    };
  }

  function publicSubagentList(s) {
    return [...(s.subagents?.values() || [])].map(publicSubagentSummary);
  }

  function notifySubWaiters(sub) {
    const set = subagentWaiters.get(sub.id);
    if (!set) return;
    const pub = publicSubagentSummary(sub);
    for (const resolve of set) {
      try { resolve(pub); } catch { /* ignore */ }
    }
    set.clear();
    subagentWaiters.delete(sub.id);
  }

  function describeSubEventActivity(ev) {
    if (!ev || typeof ev !== 'object') return '';
    if (ev.t === 'thought') return '正在思考…';
    if (ev.t === 'chunk') return '正在输出结论…';
    if (ev.t === 'plan') return '正在规划步骤…';
    if (ev.t === 'tool') {
      const title = String(ev.title || '').trim().replace(/\s+/g, ' ').slice(0, 44);
      return title ? `正在执行：${title}` : '正在调用工具…';
    }
    if (ev.t === 'tool_update') {
      const st = String(ev.status || '').toLowerCase();
      if (st === 'completed' || st === 'ok') return '工具完成，继续分析…';
      if (st === 'failed' || st === 'error') return '工具返回异常，正在调整…';
    }
    return '';
  }

  function touchSubagentActivity(parentSession, sub, text = '', { forceEmit = false } = {}) {
    if (!sub) return;
    const now = Date.now();
    sub.lastActivityAt = now;
    const prev = sub.activityText || '';
    if (text) sub.activityText = String(text).slice(0, 80);
    if (parentSession && sub.status === 'running') {
      const changed = Boolean(text && text !== prev);
      const lastEmit = Number(sub._lastActivityEmitAt || 0);
      if (forceEmit || (changed && now - lastEmit >= 900)) {
        sub._lastActivityEmitAt = now;
        emitTo(parentSession, { t: 'subagent_update', subagent: publicSubagentSummary(sub, { slim: true }) });
      }
    }
  }

  function recordSubEvent(sub, ev) {
    const now = Date.now();
    if (ev && ['thought', 'chunk', 'tool', 'tool_update', 'plan', 'user'].includes(ev.t)) {
      sub.lastActivityAt = now;
      if (ev.t === 'tool') sub.toolCount = Number(sub.toolCount || 0) + 1;
      const act = describeSubEventActivity(ev);
      if (act) sub.activityText = act;
    }
    const list = sub.events;
    const last = list[list.length - 1];
    if (ev.t !== 'thought' && last && last.t === 'thought' && sub._activeThoughtStartPerf) {
      last.durationMs = Math.max(0, Math.round(performance.now() - sub._activeThoughtStartPerf));
      sub._activeThoughtStartPerf = 0;
    }
    if (ev.t === 'chunk' || ev.t === 'thought') {
      if (ev.t === 'chunk' && ev.text) sub.resultText = (sub.resultText || '') + ev.text;
      if (last && last.t === ev.t) {
        last.text += ev.text;
      } else {
        if (ev.t === 'thought') sub._activeThoughtStartPerf = performance.now();
        list.push({ t: ev.t, text: ev.text, ts: ev.ts || now });
      }
      return;
    }
    if (ev.t === 'tool_update') {
      const card = list.find((x) => x.t === 'tool' && x.id === ev.id);
      if (card) {
        if (ev.status) card.status = ev.status;
        if (ev.title) card.title = ev.title;
        if (ev.diffs?.length) card.diffs = compactStoredDiffs(ev.diffs);
        if (ev.rawOutput) card.rawOutput = trimStoredToolText(ev.rawOutput);
      }
      return;
    }
    if (ev.t === 'plan') {
      if (last && last.t === 'plan') last.entries = ev.entries;
      else list.push({ t: 'plan', entries: ev.entries });
      return;
    }
    if (['title', 'commands', 'config', 'mode', 'usage'].includes(ev.t)) return;
    let stored = ev;
    if (ev.t === 'tool') {
      stored = {
        ...ev,
        ...(ev.diffs?.length ? {
          diffs: ev.diffs.map((d) => ({
            path: d.path,
            oldText: trimToolText(d.oldText ?? ''),
            newText: trimToolText(d.newText ?? ''),
          })),
        } : {}),
        ...(ev.rawOutput ? { rawOutput: trimToolText(ev.rawOutput) } : {}),
      };
    }
    list.push(stored);
  }

  function emitSubEvent(parentSession, sub, ev) {
    const prevActivity = sub.activityText || '';
    recordSubEvent(sub, ev);
    emitTo(parentSession, { t: 'subagent_event', agentId: sub.id, ev });
    if (sub.status === 'running' && sub.activityText && sub.activityText !== prevActivity) {
      const now = Date.now();
      const force = ev?.t === 'tool' || ev?.t === 'chunk';
      if (force || now - Number(sub._lastActivityEmitAt || 0) >= 1000) {
        sub._lastActivityEmitAt = now;
        emitTo(parentSession, { t: 'subagent_update', subagent: publicSubagentSummary(sub, { slim: true }) });
      }
    }
    scheduleSaveSessions(parentSession.id);
  }

  async function releaseSubagentSession(sub) {
    const agent = sub?._agent;
    const sid = sub?._sid;
    const onExit = sub?._onAgentExit;
    sub._agent = null;
    sub._sid = null;
    sub._onAgentExit = null;
    if (agent && onExit) {
      try { agent.onExitListeners?.delete(onExit); } catch { /* ignore */ }
    }
    if (!agent || !sid) return;
    subagentPerms.delete(sid);
    try {
      await agent.conn.agent.request('session/close', { sessionId: sid }, { timeout: 5000 });
    } catch (e) {
      log('[subagent:close]', sub.id, e.message);
    }
  }

  function syncParentSubagentSummary(parentSession, sub) {
    const pub = publicSubagentSummary(sub);
    const storedEv = Array.isArray(parentSession?.events)
      ? parentSession.events.find((x) => x.t === 'subagent' && x.subagent?.id === sub.id)
      : null;
    if (storedEv) storedEv.subagent = pub;
    emitTo(parentSession, { t: 'subagent_update', subagent: pub });
    scheduleSaveSessions(parentSession.id);
    notifySessionsListChanged();
    return pub;
  }

  function stopSubagent(parentSession, subId, reason = '已停止', { forceSettle = false } = {}) {
    const sub = parentSession?.subagents?.get(String(subId || ''));
    if (!sub || sub.status !== 'running') return false;
    sub._cancelReason = reason;
    if (parentSession.customPerm?.size) {
      for (const [pid, doneFn] of [...parentSession.customPerm.entries()]) {
        if (doneFn?._subagentId === sub.id) {
          try { doneFn({ outcome: { outcome: 'cancelled' } }); } catch { /* ignore */ }
          parentSession.customPerm.delete(pid);
        }
      }
    }
    const ac = subagentAborts.get(sub.id);
    if (ac) ac.abort();
    if (sub._agent && sub._sid) {
      sub._agent.conn.agent.notify('session/cancel', { sessionId: sub._sid }).catch(() => {});
    }
    if (sub.source === 'native' || forceSettle || !ac) {
      sub.status = 'cancelled';
      sub.endedAt = Date.now();
      sub.error = reason || '已停止';
      emitSubEvent(parentSession, sub, { t: 'done', ts: sub.endedAt, stopReason: 'cancelled', usage: null });
      syncParentSubagentSummary(parentSession, sub);
      notifySubWaiters(sub);
    }
    return true;
  }

  function waitOneSubagent(sub) {
    if (!sub || sub.status !== 'running') return Promise.resolve(publicSubagentSummary(sub));
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve(publicSubagentSummary(sub));
      };
      let set = subagentWaiters.get(sub.id);
      if (!set) { set = new Set(); subagentWaiters.set(sub.id, set); }
      set.add(done);
      if (sub._promise && typeof sub._promise.then === 'function') {
        sub._promise.then(done, done);
      } else if (!sub._statusHookInstalled) {
        // 外部托管子代理（如原生 subagent 或测试桩）无内部 _promise 时，监听 status 变更并用微任务在同帧收尾后即刻唤醒
        sub._statusHookInstalled = true;
        let curStatus = sub.status;
        try {
          Object.defineProperty(sub, 'status', {
            configurable: true,
            enumerable: true,
            get() { return curStatus; },
            set(next) {
              curStatus = next;
              if (next !== 'running') queueMicrotask(() => notifySubWaiters(sub));
            },
          });
        } catch { /* non-configurable object */ }
      }
    });
  }

  // 等待当前会话所有运行中子代理完成，并做简洁的失活/总时长兜底，避免后台挂死。
  async function waitAllRunningSubagents(parentSession, {
    signal = null,
    checkIntervalMs = null,
    stallThresholdMs = null,
  } = {}) {
    const running = [...(parentSession?.subagents?.values() || [])].filter((sub) => sub && sub.status === 'running');
    const handedOffIds = [...(parentSession?._pendingHandoffSubagentIds || [])];
    if (!running.length && !handedOffIds.length) return { aborted: false, completed: [] };
    if (signal?.aborted) return { aborted: true, completed: [] };
    const trackedIds = new Set([...running.map((sub) => sub.id), ...handedOffIds]);
    if (!running.length) {
      for (const id of handedOffIds) parentSession?._pendingHandoffSubagentIds?.delete(id);
      return {
        aborted: false,
        completed: [...trackedIds].map((id) => publicSubagentSummary(parentSession?.subagents?.get(id))).filter(Boolean),
      };
    }

    const effectiveCheckMs = Number.isFinite(Number(checkIntervalMs)) && Number(checkIntervalMs) > 0
      ? Number(checkIntervalMs)
      : Math.max(10000, Number(process.env.AGY_SUBAGENT_CHECK_INTERVAL_MS || 180000));
    const effectiveStallMs = Number.isFinite(Number(stallThresholdMs)) && Number(stallThresholdMs) > 0
      ? Number(stallThresholdMs)
      : Math.max(10000, Number(process.env.AGY_SUBAGENT_STALL_MS || effectiveCheckMs));
    const effectiveMaxWallMs = Number.isFinite(Number(process.env.AGY_SUBAGENT_MAX_WALL_MS)) && Number(process.env.AGY_SUBAGENT_MAX_WALL_MS) > 0
      ? Number(process.env.AGY_SUBAGENT_MAX_WALL_MS)
      : 2 * 60 * 60 * 1000;

    let onAbort = null;
    const abortPromise = signal
      ? new Promise((resolve) => {
          onAbort = () => resolve({ aborted: true });
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;

    const watchdog = setInterval(() => {
      if (signal?.aborted) return;
      const now = Date.now();
      for (const sub of (parentSession?.subagents?.values() || [])) {
        if (!sub || sub.status !== 'running') continue;
        trackedIds.add(sub.id);
        const idleMs = Math.max(0, now - Number(sub.lastActivityAt || sub.startedAt || now));
        const wallMs = Math.max(0, now - Number(sub.startedAt || now));
        const deadAcp = Boolean(sub._agent && sub._agent.alive === false);
        const hasActiveTool = Boolean(sub._activeTools && sub._activeTools.size > 0);
        if (deadAcp || wallMs >= effectiveMaxWallMs || (!hasActiveTool && idleMs >= effectiveStallMs)) {
          sub.stalled = true;
          const reason = deadAcp
            ? '子代理内核进程已退出，已交由主模型接手'
            : (wallMs >= effectiveMaxWallMs
                ? '子代理已达总运行时长上限，已交由主模型接手'
                : '子代理长时间无进展，已交由主模型接手');
          log('[subagent:stall-takeover]', parentSession?.id, sub.id, `idleMs=${idleMs}`, reason);
          stopSubagent(parentSession, sub.id, reason, { forceSettle: true });
        }
      }
    }, effectiveCheckMs);
    watchdog.unref?.();

    try {
      const waitLoop = (async () => {
        while (!signal?.aborted) {
          const cur = [...(parentSession?.subagents?.values() || [])].filter((sub) => sub && sub.status === 'running');
          for (const sub of cur) trackedIds.add(sub.id);
          for (const id of (parentSession?._pendingHandoffSubagentIds || [])) trackedIds.add(id);
          if (!cur.length) return { aborted: false };
          await Promise.all(cur.map(waitOneSubagent));
        }
        return { aborted: true };
      })();
      const outcome = abortPromise ? await Promise.race([waitLoop, abortPromise]) : await waitLoop;
      for (const id of (parentSession?._pendingHandoffSubagentIds || [])) trackedIds.add(id);
      if (!outcome?.aborted && !signal?.aborted) {
        for (const id of trackedIds) parentSession?._pendingHandoffSubagentIds?.delete(id);
      }
      return {
        aborted: Boolean(outcome?.aborted || signal?.aborted),
        completed: [...trackedIds].map((id) => publicSubagentSummary(parentSession?.subagents?.get(id))).filter(Boolean),
      };
    } finally {
      clearInterval(watchdog);
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
    }
  }

  function formatCompletedSubagentsForModel(completed = [], { readToolName = 'read_file' } = {}) {
    const list = Array.isArray(completed) ? completed.filter(Boolean) : [];
    const hasStalled = list.some((sub) => sub.stalled);
    const lines = [
      hasStalled
        ? '[子代理 3 分钟巡检接手通知]'
        : '[子代理已全部完工，自动送回结果]',
      '以下为各子代理真实产出，请结合结果继续推进或整合最终答复（无需重复派发已完成任务）：',
    ];
    for (const sub of list) {
      const num = `#${String(sub.seq || 1).padStart(2, '0')}`;
      const statusLabel = sub.stalled
        ? '已停滞/需主模型接手'
        : (sub.status === 'completed' ? '已完成' : (sub.status === 'failed' ? '失败' : '已取消'));
      lines.push(`\n- 子代理 ${num}「${sub.description || '子代理任务'}」（状态：${statusLabel}${sub.model ? `，模型：${sub.model}` : ''}）`);
      if (sub.error) lines.push(`  原因/错误：${String(sub.error).slice(0, 600)}`);
      const body = String(sub.resultText || '').trim();
      if (body) {
        let capped = body;
        if (body.length > 6000) {
          const spillPath = subSpillDir
            ? spillToolOutputToDisk(body, {
                spillDir: subSpillDir,
                sessionId: sub.parentSessionId || 'subagents',
                toolCallId: sub.id,
                toolName: 'subagent_result',
              })
            : '';
          const pathHint = spillPath ? `；完整报告已落盘至 ${spillPath}，可用 ${readToolName} 按行读取` : '';
          capped = `${body.slice(0, 6000)}\n…[结果较长已截断，原文 ${body.length} 字${pathHint}]`;
        }
        lines.push(`  已产出结果：\n${capped}`);
      } else {
        lines.push(`  未产出可用文本结论${sub.error ? `（${String(sub.error).slice(0, 240)}）` : ''}，请由主会话直接补充处理。`);
      }
    }
    return lines.join('\n');
  }

  async function runSubagentTask(parentSession, sub) {
    sub.stalled = false;
    const ac = new AbortController();
    subagentAborts.set(sub.id, ac);
    const custom = parseCustomModel(sub.model);
    const roleGuard = '[子代理约束：你是独立子代理，请完成指定任务并在最后向主代理汇总改动路径、结果与依据。]\n\n';
    const subPrompt = roleGuard + (sub.prompt || sub.description);
    emitSubEvent(parentSession, sub, { t: 'user', text: sub.prompt || sub.description, ts: Date.now() });

    try {
      let usage = null;
      const effectiveCwd = sub.cwd || parentSession.cwd;
      const activeHarness = resolveHarnessForModelChoice(sub.model);
      const activeProfile = getHarnessProfile(activeHarness);
      if (activeProfile.usesAgyLogin && Boolean(settings.account?.loggedOut) && !String(settings.activeGoogleAccountId || '').trim()) {
        throw new Error('当前已退出反重力 CLI 账号，无法调用 Google 模型子代理（请先登录或切换子代理默认模型为自定义模型）');
      }

      touchSubagentActivity(parentSession, sub, '正在创建子会话…', { forceEmit: true });
      const agent = await getAgent(effectiveCwd, activeHarness);
      if (hasChromeDevtoolsMcp() && settings.browser?.liveStream !== false) {
        ensureCdpBrowser({ autoLaunch: true }).catch(() => {});
      }
      const mcpCaps = { http: Boolean(agent.supportsHttpMcp), sse: Boolean(agent.supportsSseMcp) };
      const mcps = buildMcpServers(parentSession.id, false, { isSubagent: true, cwd: effectiveCwd, harness: activeHarness, mcpCaps });
      const wsPref = getWorkspacePref(settings, parentSession.worktree?.originCwd || effectiveCwd);
      const subAddDirs = agent.supportsAdditionalDirs
        ? (Array.isArray(wsPref?.additionalDirs) ? wsPref.additionalDirs : [])
            .map((d) => String(d || '').trim())
            .filter((d) => d && validCwd(d) && path.resolve(d).toLowerCase() !== path.resolve(effectiveCwd).toLowerCase())
        : [];
      const created = await requestSessionNew(agent, mcps, 3, subAddDirs.length ? { additionalDirectories: subAddDirs } : {});
      const subSid = created.sessionId;
      sub._agent = agent;
      sub._sid = subSid;
      const onAgentExit = () => {
        if (sub.status !== 'running') return;
        sub.stalled = true;
        const reason = '子代理内核进程已退出，已交由主模型接手';
        log('[subagent:agent-exit-takeover]', parentSession?.id, sub.id, reason);
        stopSubagent(parentSession, sub.id, reason, { forceSettle: true });
      };
      sub._onAgentExit = onAgentExit;
      if (agent.alive === false) {
        onAgentExit();
      } else {
        agent.onExitListeners?.add(onAgentExit);
      }

      if (!agent.caps.models.length || !agent._hasConfigOptions) {
        const extracted = extractAcpSessionCaps(created, { harness: agent.harness || activeHarness });
        if (extracted.models.length) agent.caps.models = extracted.models;
        if (extracted.modes.length) agent.caps.modes = extracted.modes;
        if (extracted.hasConfigOptions) agent._hasConfigOptions = true;
        if (extracted.thoughtConfigId) agent._thoughtConfigId = extracted.thoughtConfigId;
        if (extracted.thoughtOptions?.length) agent._thoughtOptions = extracted.thoughtOptions;
      }

      const liveAcpModels = agent.caps.models.length
        ? agent.caps.models
        : (created?.models?.availableModels?.length ? created.models.availableModels : getAllCachedAcpModels());
      if (sub.model && !parseCustomModel(sub.model)) {
        const reResolved = resolveSubagentModelAlias(sub.model, sub.thought, liveAcpModels);
        if (reResolved && !parseCustomModel(reResolved) && reResolved !== sub.model) {
          sub.model = reResolved;
          emitTo(parentSession, { t: 'subagent_update', subagent: publicSubagentSummary(sub) });
        }
      }

      subagentPerms.set(subSid, {
        subagentId: sub.id,
        agentType: sub.agentType,
        parentMode: parentSession.mode || 'default',
        parentSessionId: parentSession.id,
        subagentTitle: sub.description || '',
      });

      const subActiveTools = new Set();
      sub._activeTools = subActiveTools;
      let subTextAfterLastTool = '';
      let onPostPromptStreamActivity = null;
      const onSubSink = (ev) => {
        if (ev.t === 'usage') return;
        const evStatusLc = String(ev.status || '').trim().toLowerCase();
        const isEvTerminal = ['completed', 'failed', 'error', 'cancelled', 'canceled'].includes(evStatusLc);
        if (ev.t === 'tool') {
          subTextAfterLastTool = '';
          if (ev.id && !isEvTerminal) {
            subActiveTools.add(ev.id);
          }
        } else if (ev.t === 'tool_update' && ev.id) {
          if (isEvTerminal) subActiveTools.delete(ev.id);
        } else if (ev.t === 'chunk' && ev.text) {
          subTextAfterLastTool += ev.text;
        }
        if (onPostPromptStreamActivity && ['chunk', 'thought', 'tool', 'tool_update'].includes(ev.t)) {
          onPostPromptStreamActivity();
        }
        emitSubEvent(parentSession, sub, ev);
      };
      if (!agent.updateSink.has(subSid)) agent.updateSink.set(subSid, new Set());
      agent.updateSink.get(subSid).add(onSubSink);

      try {
        const createdModeId = created?.modes?.currentModeId || '';
        const createdModelId = created?.models?.currentModelId
          || (created?.configOptions || []).find((c) => c.id === 'model')?.currentValue
          || '';
        let subModelConfigOptions = created?.configOptions || null;
        const subTargetMode = parentSession.mode || 'default';
        const subWireMode = resolveHarnessAcpModeId(agent.harness, subTargetMode, agent.caps?.modes);
        if (subWireMode && subWireMode !== createdModeId) {
          await agent.conn.agent.request('session/set_mode', { sessionId: subSid, modeId: subWireMode }, { timeout: 15000 })
            .catch((e) => log('[subagent:mode] skip', e.message));
        }
        const wireSubModel = (custom && activeProfile.toWireModel)
          ? activeProfile.toWireModel(sub.model, parseCustomModel)
          : sub.model;
        if (wireSubModel && wireSubModel !== createdModelId) {
          try {
            const r = await agent.conn.agent.request(
              'session/set_config_option',
              { sessionId: subSid, configId: 'model', value: wireSubModel },
              { timeout: 20000 },
            );
            subModelConfigOptions = Array.isArray(r?.configOptions) ? r.configOptions : subModelConfigOptions;
            const cur = (r?.configOptions || []).find((c) => c.id === 'model')?.currentValue;
            if (!custom && cur && cur !== sub.model) {
              sub.model = cur;
              emitTo(parentSession, { t: 'subagent_update', subagent: publicSubagentSummary(sub) });
            }
          } catch (e) {
            log('[subagent:model] failed', sub.model, e.message);
            throw new Error(`子代理模型「${sub.model}」切换失败，已中止以免错跑：${e?.message || e}`);
          }
        }
        const rawThought = sub.thought || parentSession.thought || settings.defaultThinking || '';
        if (rawThought) {
          let capHint = null;
          if (Array.isArray(subModelConfigOptions) && subModelConfigOptions.length) {
            const tc = extractAcpThoughtCapFromConfig(subModelConfigOptions, agent._thoughtConfigId || '');
            capHint = { present: tc.found, configId: tc.found ? tc.configId : agent._thoughtConfigId, options: tc.options };
          } else if (agent._thoughtConfigId || (Array.isArray(agent._thoughtOptions) && agent._thoughtOptions.length)) {
            capHint = { present: true, configId: agent._thoughtConfigId, options: agent._thoughtOptions || [] };
          }
          const tRes = await applyAcpSessionThought(agent.conn.agent, subSid, agent, rawThought, {
            harness: agent.harness || activeHarness,
            configId: capHint?.configId || undefined,
            options: capHint ? capHint.options : undefined,
            configPresent: capHint ? capHint.present : undefined,
          });
          const appliedSubThought = tRes.supported === false ? '' : (tRes.applied || rawThought);
          if (appliedSubThought !== sub.thought) {
            sub.thought = appliedSubThought;
            emitTo(parentSession, { t: 'subagent_update', subagent: publicSubagentSummary(sub) });
          }
        }

        touchSubagentActivity(parentSession, sub, '任务已送达，等待模型开始思考…', { forceEmit: true });
        const notes = buildUserNotes(false, { isSubagent: true, harness: activeHarness });
        const promptText = notes ? `${subPrompt}\n\n${notes}` : subPrompt;
        const hasSubWireUsage = Boolean(activeProfile.hasWireTelemetry && activeProfile.wire?.readUsageDelta);
        const kimiSubWireStart = hasSubWireUsage ? activeProfile.wire.getFileSize(DATA_DIR, subSid) : 0;
        const kimiLifecycleCursor = (activeProfile.ownsBackgroundTurns && activeProfile.wire?.waitLifecycle)
          ? { sid: subSid, offset: activeProfile.wire.getFileSize(DATA_DIR, subSid) }
          : null;

        try {
          const reqP = agent.conn.agent.request('session/prompt', {
            sessionId: subSid,
            prompt: [{ type: 'text', text: promptText }],
          }, { timeout: CFG.promptTimeoutMs });
          const r = await new Promise((resolve, reject) => {
            if (ac.signal.aborted) {
              const e = new Error(sub._cancelReason || '已取消');
              e.name = 'AbortError';
              return reject(e);
            }
            const onAbort = () => {
              const e = new Error(sub._cancelReason || '已取消');
              e.name = 'AbortError';
              reject(e);
            };
            ac.signal.addEventListener('abort', onAbort, { once: true });
            reqP.then(
              (val) => { ac.signal.removeEventListener('abort', onAbort); resolve(val); },
              (err) => { ac.signal.removeEventListener('abort', onAbort); reject(err); },
            );
          });
          if (r?.usage) usage = mergeTurnUsage(usage, r.usage);
          sub.stopReason = r?.stopReason || 'end_turn';
          if (kimiLifecycleCursor && sub.stopReason === 'end_turn' && !ac.signal.aborted && !sub._cancelReason) {
            const lcRes = await activeProfile.wire.waitLifecycle({
              dataDir: DATA_DIR,
              cursor: kimiLifecycleCursor,
              maxWaitMs: Math.min(1800000, Math.max(60000, Number(CFG.promptTimeoutMs || 1800000))),
              hadTools: Boolean(Number(sub.toolCount || 0) > 0),
              signal: ac.signal,
              isCancelled: () => Boolean(ac.signal.aborted || sub._cancelReason),
              hasActiveTools: () => Boolean(subActiveTools.size > 0),
              hasSubstantialFinalText: () => subTextAfterLastTool.trim().length >= 40,
              bindStreamActivity: (cb) => {
                onPostPromptStreamActivity = cb;
                return () => { if (onPostPromptStreamActivity === cb) onPostPromptStreamActivity = null; };
              },
              onProgress: ({ progressed }) => {
                if (progressed) sub.lastActivityAt = Date.now();
              },
              onWaitDetail: (detail, { pendingPromptIds, activeTurnIds, runningTaskIds }) => {
                log('[subagent:kimi-lifecycle-wait]', parentSession.id, sub.id, detail, `prompts=${pendingPromptIds.size}`, `turns=${activeTurnIds.size}`, `tasks=${runningTaskIds.size}`);
                touchSubagentActivity(parentSession, sub, detail, { forceEmit: true });
              },
              onStaleBreak: ({ pendingPromptIds, activeTurnIds, runningTaskIds, idleMs }) => {
                log('[subagent:kimi-lifecycle-stale-break]', parentSession.id, sub.id, `prompts=${pendingPromptIds.size}`, `turns=${activeTurnIds.size}`, `tasks=${runningTaskIds.size}`, `idleMs=${idleMs}`);
              },
            });
            subActiveTools.clear();
            if (ac.signal.aborted || sub._cancelReason) {
              const e = new Error(sub._cancelReason || '已取消');
              e.name = 'AbortError';
              throw e;
            }
            if (lcRes.waited) log('[subagent:kimi-lifecycle-done]', parentSession.id, sub.id);
          }
          if (hasSubWireUsage) {
            const wireDelta = activeProfile.wire.readUsageDelta(DATA_DIR, subSid, kimiSubWireStart);
            if (wireDelta?.usage) usage = wireDelta.usage;
            if (Array.isArray(wireDelta?.compactionUsages) && wireDelta.compactionUsages.length) {
              let cSeq = 0;
              for (const cItem of wireDelta.compactionUsages) {
                if (!cItem?.usage) continue;
                cSeq += 1;
                recordTokenUsage({
                  id: `subagent-compact:${parentSession.id}:${sub.id}:${Date.now()}:${cSeq}`,
                  sessionId: parentSession.id,
                  cwd: parentSession.worktree?.originCwd || parentSession.cwd || '',
                  source: 'compaction',
                  sourceId: sub.id,
                  model: sub.model,
                  ts: Date.now(),
                  usage: cItem.usage,
                });
              }
            }
          }
          // 优先取工具全部结束后的最后一段正文作为最终结论，避免把工具调用前的“我先看看目录…”开场旁白拼进总结
          if (subTextAfterLastTool.trim()) {
            sub.resultText = subTextAfterLastTool.trim();
          }
        } catch (subPromptErr) {
          if (hasSubWireUsage && subPromptErr && typeof subPromptErr === 'object' && !subPromptErr.partialUsage) {
            const delta = activeProfile.wire.readUsageDelta(DATA_DIR, subSid, kimiSubWireStart);
            if (delta.usage) subPromptErr.partialUsage = delta.usage;
          }
          throw subPromptErr;
        }
      } finally {
        subagentPerms.delete(subSid);
        const set = agent.updateSink.get(subSid);
        if (set) {
          set.delete(onSubSink);
          if (!set.size) agent.updateSink.delete(subSid);
        }
      }

      if (sub.status === 'running') {
        const finalStopReason = String(sub.stopReason || 'end_turn');
        const hasResultText = Boolean(String(sub.resultText || '').trim());
        if (ac.signal.aborted || sub._cancelReason || finalStopReason === 'cancelled') {
          sub.status = 'cancelled';
          sub.error = sub._cancelReason || '已取消';
          sub.activityText = '已取消';
        } else if (finalStopReason !== 'end_turn') {
          sub.status = 'failed';
          sub.error = `子代理异常中止（stopReason=${finalStopReason}）`;
          sub.activityText = sub.error;
        } else if (!hasResultText) {
          sub.status = 'failed';
          sub.error = '子代理已结束但未返回任何文本结论';
          sub.activityText = sub.error;
        } else {
          sub.status = 'completed';
          sub.activityText = '已完成并产出结论';
        }
        sub.endedAt = Date.now();
        sub.usage = usage;
        if (usage) {
          recordTokenUsage({
            id: `subagent:${parentSession.id}:${sub.id}:${sub.endedAt}`,
            sessionId: parentSession.id,
            cwd: parentSession.worktree?.originCwd || parentSession.cwd || '',
            source: 'subagent',
            sourceId: sub.id,
            model: sub.model,
            ts: sub.endedAt,
            usage,
          });
          parentSession.usageTotals.inputTokens += reportedInputTokens(usage);
          parentSession.usageTotals.outputTokens += reportedGenerationTokens(usage);
        }
        emitSubEvent(parentSession, sub, {
          t: 'done',
          ts: sub.endedAt,
          stopReason: sub.status === 'cancelled' ? 'cancelled' : (sub.status === 'failed' ? 'error' : 'end_turn'),
          usage,
        });
      }
    } catch (e) {
      if (sub.status === 'running') {
        const isCancel = e.name === 'AbortError' || ac.signal.aborted || Boolean(sub._cancelReason);
        sub.status = isCancel ? 'cancelled' : 'failed';
        sub.error = isCancel ? (sub._cancelReason || '已取消') : e.message;
        sub.endedAt = Date.now();
        const partialUsage = e?.partialUsage || null;
        if (partialUsage) {
          sub.usage = partialUsage;
          recordTokenUsage({
            id: `subagent:${parentSession.id}:${sub.id}:${sub.endedAt}`,
            sessionId: parentSession.id,
            cwd: parentSession.worktree?.originCwd || parentSession.cwd || '',
            source: 'subagent',
            sourceId: sub.id,
            model: sub.model,
            ts: sub.endedAt,
            usage: partialUsage,
          });
          if (!parentSession.usageTotals) parentSession.usageTotals = { inputTokens: 0, outputTokens: 0 };
          parentSession.usageTotals.inputTokens += reportedInputTokens(partialUsage);
          parentSession.usageTotals.outputTokens += reportedGenerationTokens(partialUsage);
        }
        if (!isCancel) emitSubEvent(parentSession, sub, { t: 'error', message: sub.error });
        emitSubEvent(parentSession, sub, { t: 'done', ts: sub.endedAt, stopReason: isCancel ? 'cancelled' : 'error', usage: partialUsage });
      }
    } finally {
      subagentAborts.delete(sub.id);
      await releaseSubagentSession(sub);
      syncParentSubagentSummary(parentSession, sub);
      notifySubWaiters(sub);
      if (sub.status !== 'cancelled' && !parentSession.busy && countRunningSubagents(parentSession) === 0 && parentSession.queue?.length > 0 && !parentSession._queueAutoPaused) {
        maybeDrainSessionQueue(parentSession);
      }
    }
  }

  function getAllCachedAcpModels() {
    const out = [];
    const seen = new Set();
    for (const ag of agents.values()) {
      for (const m of (ag?.caps?.models || [])) {
        const id = String(m?.modelId || '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(m);
      }
    }
    return out;
  }

  function resolveSubagentModelAlias(rawModel, preferredThought = '', acpModelsOverride = null, { strict = false } = {}) {
    const q = String(rawModel || '').trim();
    if (!q) return '';
    const parsedCustom = parseCustomModel(q);
    if (parsedCustom && (parsedCustom.modelMeta || !(parsedCustom.provider?.models?.length))) return q;

    const customList = listCustomModels();
    const acpList = Array.isArray(acpModelsOverride) && acpModelsOverride.length ? acpModelsOverride : getAllCachedAcpModels();
    const qLow = q.toLowerCase();

    for (const m of customList) {
      const rawId = m.id.split(':').slice(2).join(':');
      if (m.id.toLowerCase() === qLow || rawId.toLowerCase() === qLow || String(m.displayName || '').toLowerCase() === qLow) return m.id;
    }
    for (const m of acpList) {
      const mid = String(m.modelId || '');
      if (mid.toLowerCase() === qLow || String(m.name || '').toLowerCase() === qLow) return mid;
    }
    const effPref = (preferredThought && preferredThought !== 'off' && preferredThought !== 'max') ? preferredThought : 'high';
    const baseHit = acpList.find((m) => String(m.modelId || '').toLowerCase() === `${qLow}-${effPref}`)
      || acpList.find((m) => String(m.modelId || '').toLowerCase().startsWith(`${qLow}-`));
    if (baseHit) return String(baseHit.modelId);

    const fuzzyCustom = customList.find((m) => `${m.providerName || ''} ${m.displayName || ''} ${m.id || ''}`.toLowerCase().includes(qLow));
    if (fuzzyCustom) return fuzzyCustom.id;
    const fuzzyAcp = acpList.find((m) => `${m.modelId || ''} ${m.name || ''}`.toLowerCase().includes(qLow));
    if (fuzzyAcp) return String(fuzzyAcp.modelId);

    if (strict && (customList.length > 0 || acpList.length > 0 || q.startsWith('custom:'))) {
      const avail = [...customList.map((m) => m.id), ...acpList.map((m) => m.modelId)].filter(Boolean).join(', ');
      throw new Error(`未找到匹配的子代理模型「${q}」。当前可用模型：${avail || '暂无'}。请省略 model 参数使用默认子代理模型。`);
    }
    return q;
  }

  function resolveSubagentModelAndThought(parentSession, opts = {}) {
    const explicitModel = String(opts.model || '').trim();
    const explicitThought = String(opts.thought || '').trim().toLowerCase();
    const rawModel = explicitModel || settings.subagentModel || parentSession.model || settings.defaultModel || '';
    const subThoughtSetting = String(settings.subagentThinking || '').trim().toLowerCase();
    const hintThought = (explicitThought && isValidEffortName(explicitThought))
      ? explicitThought
      : (subThoughtSetting && isValidEffortName(subThoughtSetting)
          ? subThoughtSetting
          : (parentSession.thought || settings.defaultThinking || ''));
    const model = resolveSubagentModelAlias(rawModel, hintThought, null, { strict: Boolean(explicitModel) });
    let thought = '';
    if (explicitThought && isValidEffortName(explicitThought)) {
      thought = explicitThought;
    } else if (subThoughtSetting && isValidEffortName(subThoughtSetting) && !explicitModel) {
      thought = subThoughtSetting;
    } else {
      const customEntry = listCustomModels().find((m) => m.id === model);
      const suffix = model.toLowerCase().match(/-(off|low|medium|high|xhigh|max)$/);
      thought = customEntry?.defaultEffort || (suffix ? suffix[1] : (parentSession.thought || settings.defaultThinking || ''));
    }
    return { model: String(model || ''), thought: String(thought || '') };
  }

  function spawnSubagent(parentSession, opts = {}) {
    ensureSessionLoaded(parentSession);
    if (!parentSession.subagents) parentSession.subagents = new Map();
    parentSession.subagentSeq = Number(parentSession.subagentSeq || parentSession.subagents.size || 0) + 1;
    const { model, thought } = resolveSubagentModelAndThought(parentSession, opts);
    const agentType = String(opts.agentType || '').trim();
    const sub = {
      id: 'sub-' + crypto.randomUUID().slice(0, 8),
      parentSessionId: String(parentSession?.id || ''),
      seq: parentSession.subagentSeq,
      source: 'mcp',
      description: String(opts.description || '子代理任务').trim().slice(0, 80) || '子代理任务',
      prompt: String(opts.prompt || '').trim(),
      agentType,
      model,
      thought,
      background: Boolean(opts.runInBackground),
      cwd: String(opts.cwd || '').trim() || parentSession.cwd,
      status: 'running',
      startedAt: Date.now(),
      endedAt: 0,
      lastActivityAt: Date.now(),
      activityText: '正在启动…',
      toolCount: 0,
      stalled: false,
      events: [],
      resultText: '',
      error: null,
      usage: null,
    };
    parentSession.subagents.set(sub.id, sub);
    emitSession(parentSession, { t: 'subagent', subagent: publicSubagentSummary(sub), ts: sub.startedAt });
    notifySessionsListChanged();
    const promise = runSubagentTask(parentSession, sub);
    sub._promise = promise;
    return { sub, promise };
  }

  return {
    subagentPerms,
    publicSubagentSummary,
    publicSubagentList,
    notifySubWaiters,
    recordSubEvent,
    emitSubEvent,
    stopSubagent,
    waitAllRunningSubagents,
    formatCompletedSubagentsForModel,
    runSubagentTask,
    getAllCachedAcpModels,
    spawnSubagent,
  };
}
