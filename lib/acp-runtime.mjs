import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getWorkspacePref, validCwd } from './keystore-settings.mjs';
import { extractAcpSessionCaps, getHarnessProfile, normalizeHarnessId, resolveHarnessAcpModeId, resolveHarnessForModelChoice } from './harness.mjs';
import { MODEL_REJECT_MAX_ATTEMPTS, formatModelListEmptyError, formatModelRejectedError, isModelUnavailableError, inferModelEfforts } from './model-catalog.mjs';
import { applyAcpSessionThought, extractAcpThoughtCapFromConfig, pickNearestEffort, effortDisplayLabel, resolveModelEffortSupport } from './effort-policy.mjs';
import { AGY_DATA_DIR, computeCompactionStats, estimateTextTokens } from './session-store.mjs';
import { syncKnownKernelCompactionMarker } from './acp-events.mjs';
import { inspectCliContextLedger, resolveAgyTranscriptPath } from './cli-context-ledger.mjs';
import { createFileChangeNotifier } from './kimi-config.mjs';
import {
  isAcpAuthError,
  isAcpSessionLockError,
  isTransientPromptError,
  readAcpTextFile,
  createAcpProcessPool,
} from './acp-process-pool.mjs';

import {
  computeStreamIdleTimeoutMs,
  createAcpTurnRunner,
  detectSilentUpstreamAbort,
  formatReplayTurnLines,
} from './acp-turn-runner.mjs';

export {
  computeStreamIdleTimeoutMs,
  detectSilentUpstreamAbort,
  formatReplayTurnLines,
  isAcpAuthError,
  isAcpSessionLockError,
  isTransientPromptError,
  readAcpTextFile,
};

export function createAcpRuntime(deps = {}) {
  const domains = deps?.domains || null;
  const cfg = domains?.config || deps;
  const sess = domains?.sessions || deps;
  const rt = domains?.runtime || deps;
  const comp = domains?.compaction || deps;
  const led = domains?.ledger || deps;
  const ext = domains?.extensions || deps;

  const {
    ROOT_DIR = '',
    DATA_DIR = '',
    CFG,
    log,
    settings,
    syncAgyTokenStores,
    resolveModelMaxContext,
    listCustomModels,
    parseCustomModel,
    bustModelCaches,
  } = cfg;

  const {
    panelSessions,
    ensureSessionLoaded,
    scheduleSaveSessions,
    emitTo,
    emitSession,
    notifySessionsListChanged,
    coalesceHistoryTurns,
    deletedSessionIds = null,
  } = sess;

  const {
    hasChromeDevtoolsMcp,
    hasExtraMcps,
    buildMcpServers,
    buildSessionSystemPromptNotes = null,
    clearUnsolicitedBusy,
    handleUpdate,
    handlePermission,
    subagentPerms,
    bindWarmSlot,
  } = rt;

  const { recordTokenUsage, resolveEffectiveProxyUrl = null } = led;
  const { ensureCdpBrowser } = ext;
  const {
    agents,
    pendingAgents,
    agentMapKey,
    getSessionAppliedState,
    setSessionAppliedState,
    deleteSessionAppliedState,
    resetAppliedModelState,
    maybeRecycleStaleKimiAgent,
    getAgent,
    isAgentInUse,
    evictAgents,
    restartAgentForCwd,
    releaseAgentsForWorkspace,
    isRecoverableStartError,
    shutdownAllAgents,
    restartAllAgents,
    createAgent,
    bustWarmSessions,
    syncKimiRuntimeConfig,
  } = createAcpProcessPool({
    ROOT_DIR,
    DATA_DIR,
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
    checkSessionTaskBusy: (s) => isSessionTaskBusy(s),
    getSessionHarness: (s) => resolveSessionHarness(s),
    resolveEffectiveProxyUrl,
  });

  function applyExtractedCaps(agent, r, harness) {
    const extracted = extractAcpSessionCaps(r, { harness });
    if (extracted.models.length) agent.caps.models = preserveHydratedModelEfforts(extracted.models, agent.caps.models);
    if (extracted.modes.length) agent.caps.modes = extracted.modes;
    if (extracted.hasConfigOptions) agent._hasConfigOptions = true;
    if (extracted.thoughtConfigId) agent._thoughtConfigId = extracted.thoughtConfigId;
    if (extracted.thoughtOptions?.length) agent._thoughtOptions = extracted.thoughtOptions;
    return extracted;
  }

  function applyThoughtWithCapHint(agent, sessionId, harness, level, { capHint = null, timeoutMs } = {}) {
    return applyAcpSessionThought(agent.conn.agent, sessionId, agent, level, {
      harness,
      configId: capHint?.configId || undefined,
      options: capHint ? capHint.options : undefined,
      configPresent: capHint ? capHint.present : undefined,
      defaultLevel: capHint?.defaultLevel || '',
      defaultEffort: capHint?.defaultLevel || '',
      ...(timeoutMs ? { timeoutMs } : {}),
    });
  }

  function resolveAdditionalDirectories(cwd, extraDirs = null) {
    const primary = validCwd(cwd) ? path.resolve(String(cwd)) : '';
    const primaryKey = primary ? primary.toLowerCase() : '';
    const wsPref = getWorkspacePref(settings, primary || cwd);
    const rawList = [
      ...(Array.isArray(wsPref?.additionalDirs) ? wsPref.additionalDirs : []),
      ...(Array.isArray(extraDirs) ? extraDirs : []),
    ];
    const out = [];
    const seen = new Set(primaryKey ? [primaryKey] : []);
    for (const raw of rawList) {
      const clean = String(raw || '').trim();
      if (!clean) continue;
      const resolved = path.resolve(clean);
      const key = resolved.toLowerCase();
      if (!key || seen.has(key) || !validCwd(resolved)) continue;
      seen.add(key);
      out.push(resolved);
      if (out.length >= 12) break;
    }
    return out;
  }

  function buildNativeSystemPromptInfo(agent, cwd, harness) {
    if (!agent?.supportsSystemPromptAppend || typeof buildSessionSystemPromptNotes !== 'function') {
      return { hash: '', meta: null };
    }
    const text = buildSessionSystemPromptNotes(true, {
      cwd,
      harness,
      includeSkillsHint: true,
      excludeNativeCliSkills: true,
      mcpCaps: { http: Boolean(agent.supportsHttpMcp), sse: Boolean(agent.supportsSseMcp) },
    });
    if (!text) return { hash: '', meta: null };
    const hash = crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
    return {
      hash,
      meta: { antigravity: { systemPrompt: { append: text } } },
    };
  }

  function warmNextSession(agent) {
    const profile = getHarnessProfile(agent?.harness);
    if (!profile.supportsWarmSession) return;
    if (!agent?.alive || agent.warmPromise || agent.warmSession) return;
    const warmSlot = 'slot_' + crypto.randomUUID().slice(0, 8);
    const addDirs = agent.supportsAdditionalDirs ? resolveAdditionalDirectories(agent.cwd) : [];
    const addDirsSig = addDirs.join('|');
    const sysInfo = buildNativeSystemPromptInfo(agent, agent.cwd, agent.harness);
    const warmMcps = buildMcpServers('', true, {
      warmSlot,
      harness: agent.harness,
      cwd: agent.cwd,
      mcpCaps: { http: Boolean(agent.supportsHttpMcp), sse: Boolean(agent.supportsSseMcp) },
    });
    agent.warmPromise = agent.conn.agent.request('session/new', {
      cwd: agent.cwd,
      mcpServers: warmMcps,
      ...(addDirs.length ? { additionalDirectories: addDirs } : {}),
      ...(sysInfo.meta ? { _meta: sysInfo.meta } : {}),
    }, { timeout: 60000 })
      .then(async (r) => {
        if (!agent.alive || !r?.sessionId) return null;
        const extracted = applyExtractedCaps(agent, r, agent.harness);
        r.__warmSlot = warmSlot;
        r.__warmAddDirsSig = addDirsSig;
        r.__warmSysPromptHash = sysInfo.hash;
        const targetMode = settings.defaultPlanMode ? 'plan' : settings.defaultPermissionMode;
        const wireTargetMode = resolveHarnessAcpModeId(agent.harness, targetMode, agent.caps.modes);
        if (wireTargetMode && wireTargetMode !== extracted.currentModeId) {
          try {
            await agent.conn.agent.request('session/set_mode', { sessionId: r.sessionId, modeId: wireTargetMode }, { timeout: 15000 });
            r.__warmMode = wireTargetMode;
          } catch (e) { log('[warm:set-mode]', e?.message || e); }
        } else if (extracted.currentModeId) {
          r.__warmMode = extracted.currentModeId;
        }
        const idleNow = [...panelSessions.values()].every((x) => !x.busy);
        const defModel = settings.defaultModel || null;
        const defMatchesHarness = defModel && profile.matchesConfigModel?.(defModel, parseCustomModel);
        const wireDefModel = defMatchesHarness
          ? profile.toWireModel?.(defModel, parseCustomModel) || defModel
          : null;
        const defThought = settings.defaultThinking || null;
        if (idleNow && wireDefModel && agent.alive) {
          try {
            const mr = await agent.conn.agent.request(
              'session/set_config_option',
              { sessionId: r.sessionId, configId: 'model', value: wireDefModel },
              { timeout: 15000 },
            );
            const curM = (mr?.configOptions || []).find((c) => c.id === 'model')?.currentValue;
            r.__warmModel = curM || wireDefModel;
            agent._activeModel = r.__warmModel;
            if (Array.isArray(mr?.configOptions)) {
              const tc = extractAcpThoughtCapFromConfig(mr.configOptions, agent._thoughtConfigId || '');
              if (tc.found) {
                agent._thoughtConfigId = tc.configId;
                agent._thoughtOptions = tc.options;
              }
              cacheModelThoughtCap(agent, r.__warmModel, { present: tc.found, configId: tc.found ? tc.configId : agent._thoughtConfigId, options: tc.options, defaultLevel: tc.currentValue });
            }
            if (defThought && agent.alive) {
              const tRes = await applyAcpSessionThought(agent.conn.agent, r.sessionId, agent, defThought, {
                harness: agent.harness || 'agy',
                defaultLevel: defThought,
              }).catch(() => null);
              if (tRes && tRes.supported !== false && tRes.ok) {
                r.__warmThought = tRes.applied || defThought;
                agent._activeThought = r.__warmThought;
              }
            }
          } catch { /* ignore */ }
        }
        if (!agent.alive) return null;
        agent.warmSession = r;
        agent.warmCreatedAt = Date.now();
        return r;
      })
      .catch(() => null)
      .finally(() => { agent.warmPromise = null; });
  }

  async function ensureCaps(agent) {
    if (agent.caps.models.length) {
      return agent.caps;
    }
    const profile = getHarnessProfile(agent?.harness);
    const createdTemp = !agent.warmSession;
    const r = agent.warmSession || await agent.conn.agent.request('session/new', { cwd: agent.cwd, mcpServers: profile.supportsMcpServers ? buildMcpServers('', true, { harness: agent.harness }) : [] }, { timeout: 120000 });
    let keepWarm = false;
    try {
      applyExtractedCaps(agent, r, agent.harness);
      if (createdTemp && profile.supportsWarmSession && !hasExtraMcps()) {
        agent.warmSession = r;
        agent.warmCreatedAt = Date.now();
        keepWarm = true;
      }
    } finally {
      if (createdTemp && !keepWarm && r?.sessionId) {
        agent.conn.agent.request('session/close', { sessionId: r.sessionId }, { timeout: 4000 }).catch(() => {});
      }
    }
    log('[caps]', agent.harness || 'agy', agent.cwd, 'models=' + agent.caps.models.length, 'modes=' + agent.caps.modes.length);
    return agent.caps;
  }

  // 覆盖 caps.models 时保留已通过逐模型探测补全的 supportEfforts / defaultEffort，避免新会话回执把真实档位列表冲掉
  function preserveHydratedModelEfforts(nextModels = [], prevModels = []) {
    const prevById = new Map((prevModels || []).map((m) => [String(m?.modelId || m?.id || ''), m]));
    return (nextModels || []).map((m) => {
      const prev = prevById.get(String(m?.modelId || m?.id || ''));
      if (!prev) return m;
      const next = { ...m };
      if ((!Array.isArray(next.supportEfforts) || !next.supportEfforts.length) && Array.isArray(prev.supportEfforts) && prev.supportEfforts.length) {
        next.supportEfforts = [...prev.supportEfforts];
      }
      if (!next.defaultEffort && prev.defaultEffort) next.defaultEffort = prev.defaultEffort;
      return next;
    });
  }

  function cacheModelThoughtCap(agent, modelId, cap) {
    if (!agent || !modelId) return;
    if (!agent._thoughtCapsByModel) agent._thoughtCapsByModel = Object.create(null);
    const key = String(modelId).trim();
    agent._thoughtCapsByModel[key] = {
      present: Boolean(cap?.present),
      configId: cap?.configId || agent._thoughtConfigId || '',
      options: Array.isArray(cap?.options) ? [...cap.options] : [],
      defaultLevel: cap?.defaultLevel || '',
    };
  }

  function getModelThoughtCap(agent, modelId, harness) {
    if (!agent) return null;
    const exactKey = String(modelId || '').trim();
    if (agent._thoughtCapsByModel) {
      if (agent._thoughtCapsByModel[exactKey]) return agent._thoughtCapsByModel[exactKey];
      const base = normalizeModelBaseId(exactKey);
      if (agent._thoughtCapsByModel[base]) return agent._thoughtCapsByModel[base];
    }
    // agy 的 availableModels 带 -low/-high 等后缀时，按基础模型名匹配同族已探测的档位表
    const base = normalizeModelBaseId(exactKey);
    if (base && agent._thoughtCapsByModel) {
      for (const [k, v] of Object.entries(agent._thoughtCapsByModel)) {
        if (normalizeModelBaseId(k) === base) return v;
      }
    }
    if (!agent._thoughtConfigId && !(Array.isArray(agent._thoughtOptions) && agent._thoughtOptions.length)) return null;
    return {
      present: Boolean(agent._thoughtConfigId || (Array.isArray(agent._thoughtOptions) && agent._thoughtOptions.length)),
      configId: agent._thoughtConfigId || getHarnessProfile(harness).defaultThoughtConfigId || '',
      options: Array.isArray(agent._thoughtOptions) ? agent._thoughtOptions : [],
      defaultLevel: '',
    };
  }

  function normalizeModelBaseId(val) {
    return String(val || '').trim().replace(/-(?:off|low|medium|high|xhigh|max)$/i, '');
  }

  function modelDisplayLabel(agent, modelId) {
    const id = String(modelId || '').trim();
    if (!id) return '';
    const models = Array.isArray(agent?.caps?.models) ? agent.caps.models : [];
    const hit = models.find((m) => String(m?.modelId || m?.id || '').trim() === id)
      || models.find((m) => {
        const mid = String(m?.modelId || m?.id || '').trim();
        return mid && (mid.startsWith(id + '-') || id.startsWith(mid + '-'));
      });
    return String(hit?.name || hit?.displayName || id).trim() || id;
  }

  async function applySessionModel(s, model, level) {
    const prevBinding = s ? s._bindingAcp : undefined;
    if (s) s._bindingAcp = true;
    try {
      return await applySessionModelInner(s, model, level);
    } finally {
      if (s) s._bindingAcp = prevBinding;
    }
  }

  async function applySessionModelInner(s, model, level) {
    if (model) s.preferredModel = model;
    if (level !== undefined && level !== null && level !== '') s.preferredThought = level;
    else if (model && level === '') s.preferredThought = null;
    let warning = '';

    const effectiveModel = model || s.model || '';
    const targetHarness = resolveHarnessForModelChoice(effectiveModel);
    const customParsed = effectiveModel ? parseCustomModel(effectiveModel) : null;

    // 跨内核无感切模型（反重力 <-> Kimi Code）：解绑旧内核会话，下一轮自动在目标内核无缝接棒回放上下文
    if (s.agent && s.agent.harness && s.agent.harness !== targetHarness) {
      const oldAgent = s.agent;
      const oldSid = s.sid;
      if (oldAgent.alive && oldSid) {
        try { oldAgent.updateSink?.delete(oldSid); } catch { /* ignore */ }
        deleteSessionAppliedState(oldAgent, oldSid);
        oldAgent.conn?.agent?.request('session/close', { sessionId: oldSid }, { timeout: 4000 }).catch(() => {});
      }
      s.agent = null;
      s.sid = null;
      resetAppliedModelState(s);
      if (s.events?.some((e) => e?.t === 'user' || e?.t === 'chunk') || Number(s._turnsCount || 0) > 0) {
        s._needsContextReplay = true;
      }
    }

    if (!s.agent || !s.sid) {
      if (customParsed) {
        const sup = resolveModelEffortSupport(customParsed.modelMeta, customParsed.model, customParsed.provider.type || 'openai', customParsed.provider.name || '', customParsed.provider.baseUrl || '', inferModelEfforts);
        const rawLv = String(level ?? '').trim().toLowerCase();
        let resolvedCustomLevel = rawLv || sup.defaultEffort || '';
        if (rawLv && sup.supportEfforts.length && !sup.supportEfforts.includes(rawLv)) {
          resolvedCustomLevel = pickNearestEffort(rawLv, sup.supportEfforts, sup.defaultEffort);
          warning = resolvedCustomLevel
            ? `模型「${customParsed.model}」不支持「${effortDisplayLabel(rawLv)}」档，已自动改用「${effortDisplayLabel(resolvedCustomLevel)}」档`
            : `模型「${customParsed.model}」不支持所选思考档位`;
        }
        s.model = effectiveModel;
        s.thought = resolvedCustomLevel || null;
        scheduleSaveSessions();
        return { model: s.model, thought: s.thought, ...(warning ? { warning } : {}) };
      }
      if (model) s.model = model;
      if (level) s.thought = level;
      scheduleSaveSessions();
      return { model: s.model, thought: s.thought };
    }

    // ACP config writes share session state. Apply model and thought sequentially so
    // a thought/mode response cannot overwrite the model selected by the user.
    const harness = normalizeHarnessId(s.agent?.harness || targetHarness);
    const driver = getHarnessProfile(harness);
    const wireRequestedModel = (customParsed && driver.toWireModel)
      ? driver.toWireModel(effectiveModel, parseCustomModel)
      : effectiveModel;
    let resolvedModel = wireRequestedModel;
    let resolvedLevel = level;
    let modelRespConfigOptions = null;
    let passthroughCandidate = false;
    const capsModelsEmpty = Array.isArray(s.agent?.caps?.models) && s.agent.caps.models.length === 0;
    const remapped = driver.mapModelForCaps?.(resolvedModel, s.agent?.caps?.models, {
      preferredThought: level || s.thought || '',
    });
    if (remapped) {
      if (remapped.incompatible) {
        passthroughCandidate = true;
      } else if (remapped.mapped && remapped.modelId) {
        log('[model:remap]', harness, `${resolvedModel} -> ${remapped.modelId}`);
        resolvedModel = remapped.modelId;
        if (!resolvedLevel && remapped.effort) resolvedLevel = remapped.effort;
      }
    }
    const normalizeModelBase = (val) => String(val || '').trim().replace(/-(?:off|minimal|low|medium|high|xhigh|max)$/i, '');
    const sessApplied = getSessionAppliedState(s.agent, s.sid) || {};
    const sessionModel = sessApplied.model || '';
    const appliedWireModel = s._appliedWireModel || s._appliedModel;
    const effectiveSessionModel = sessionModel || appliedWireModel || '';
    const alreadyOnSameModelBase = Boolean(
      resolvedModel
      && effectiveSessionModel
      && (effectiveSessionModel === resolvedModel || (driver.mapModelForCaps && normalizeModelBase(effectiveSessionModel) === normalizeModelBase(resolvedModel) && (resolvedLevel || s.thought))),
    );
    if (resolvedModel && !alreadyOnSameModelBase && effectiveSessionModel !== resolvedModel) {
      let cur = null;
      let lastErr = null;
      let attemptsUsed = 0;
      const isDriverModelReject = (err) => Boolean(driver.isInternalModelReject?.(err));
      for (let attempt = 1; attempt <= MODEL_REJECT_MAX_ATTEMPTS; attempt += 1) {
        attemptsUsed = attempt;
        try {
          const r = await s.agent.conn.agent.request(
            'session/set_config_option',
            { sessionId: s.sid, configId: 'model', value: resolvedModel },
            { timeout: 20000 },
          );
          modelRespConfigOptions = Array.isArray(r?.configOptions) ? r.configOptions : null;
          cur = (r?.configOptions || []).find((c) => c.id === 'model')?.currentValue;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          log('[model:bind] reject', harness, `${resolvedModel} (${attempt}/${MODEL_REJECT_MAX_ATTEMPTS})`, err?.message || err);
          if (isDriverModelReject(err)) break;
          if (driver.mapModelForCaps && capsModelsEmpty) {
            const base = normalizeModelBase(resolvedModel);
            if (base && base !== resolvedModel) resolvedModel = base;
          }
          if (attempt < MODEL_REJECT_MAX_ATTEMPTS) {
            await new Promise((resWait) => setTimeout(resWait, 200 * attempt));
          }
        }
      }
      if (lastErr) {
        const requestedId = resolvedModel || model || '';
        const label = customParsed?.model || modelDisplayLabel(s.agent, requestedId) || requestedId;
        log('[model:unsupported]', harness, `${requestedId} failed after ${attemptsUsed} attempts: ${lastErr?.message || lastErr}`);
        if (isModelUnavailableError(lastErr) || isDriverModelReject(lastErr)) {
          if (capsModelsEmpty) {
            const emptyErr = new Error(formatModelListEmptyError(harness));
            emptyErr.code = 'MODEL_LIST_EMPTY';
            emptyErr.statusCode = 400;
            throw emptyErr;
          }
          const rejectErr = new Error(formatModelRejectedError(label, attemptsUsed, harness));
          rejectErr.code = 'MODEL_REJECTED';
          rejectErr.statusCode = 400;
          throw rejectErr;
        }
        throw lastErr;
      }
      if (passthroughCandidate) {
        log('[model:passthrough]', harness, `${resolvedModel} accepted by ACP`);
        if (Array.isArray(s.agent?.caps?.models) && !s.agent.caps.models.some((m) => (m.modelId || m.id) === resolvedModel)) {
          s.agent.caps.models.push({ modelId: resolvedModel, name: resolvedModel });
        }
      }
      const nextWire = cur || resolvedModel;
      // 第三方模型对外保持 `custom:<providerId>:<model>` 规范 ID，便于界面、账本与压缩线保持一致
      s.model = customParsed ? effectiveModel : nextWire;
      s.preferredModel = s.model;
      s._appliedModel = s.model;
      s._appliedWireModel = nextWire;
      setSessionAppliedState(s.agent, s.sid, { model: nextWire, wireModel: nextWire });
    } else if (resolvedModel && effectiveSessionModel) {
      s._appliedWireModel = effectiveSessionModel;
      if (!s._appliedModel) s._appliedModel = customParsed ? effectiveModel : (s.model || effectiveSessionModel);
    }

    // 用切模型时内核返回的真实 thought 配置更新当前模型的档位能力缓存
    const targetModelIdForCap = s._appliedWireModel || s.model || resolvedModel || model || '';
    if (modelRespConfigOptions) {
      const tc = extractAcpThoughtCapFromConfig(modelRespConfigOptions, s.agent._thoughtConfigId || '');
      cacheModelThoughtCap(s.agent, targetModelIdForCap, {
        present: tc.found,
        configId: tc.found ? tc.configId : s.agent._thoughtConfigId,
        options: tc.options,
        defaultLevel: tc.currentValue,
      });
      if (tc.found) {
        s.agent._thoughtConfigId = tc.configId;
        s.agent._thoughtOptions = tc.options;
      }
    }

    const wantLevel = (resolvedLevel !== undefined && resolvedLevel !== null && resolvedLevel !== '')
      ? String(resolvedLevel).trim()
      : '';
    const curSessionThought = sessApplied.thought !== undefined ? sessApplied.thought : (s._appliedThought || '');
    if (wantLevel && (curSessionThought !== wantLevel || modelRespConfigOptions)) {
      const capHint = getModelThoughtCap(s.agent, targetModelIdForCap, harness);
      const tRes = await applyThoughtWithCapHint(s.agent, s.sid, harness, wantLevel, { capHint });
      cacheModelThoughtCap(s.agent, targetModelIdForCap, {
        present: tRes.supported !== false,
        configId: tRes.configId || capHint?.configId || s.agent._thoughtConfigId,
        options: tRes.options || capHint?.options || [],
        defaultLevel: capHint?.defaultLevel || '',
      });
      const nextThought = tRes.supported === false ? null : (tRes.applied || wantLevel);
      s.thought = nextThought;
      s.preferredThought = nextThought;
      s._appliedThought = nextThought;
      setSessionAppliedState(s.agent, s.sid, { thought: nextThought || '' });
      s.agent._activeThought = nextThought || '';
      if (tRes.warning) {
        warning = warning ? `${warning}；${tRes.warning}` : tRes.warning;
        log('[thought_level] adjusted', harness, `${wantLevel} -> ${nextThought || '(default)'}`, tRes.warning);
        if (typeof emitSession === 'function') {
          emitSession(s, { t: 'notice', kind: 'info', message: tRes.warning, ts: Date.now() });
        }
      }
      if (typeof emitTo === 'function') {
        try { emitTo(s, { t: 'config', model: s.model, thought: s.thought, ts: Date.now() }); } catch { /* ignore */ }
      }
    }
    scheduleSaveSessions();
    return { model: s.model, thought: s.thought, ...(warning ? { warning } : {}) };
  }

  async function requestSessionNew(agent, mcps, attempts = 4, extraParams = {}) {
    for (let i = 0; i < attempts; i += 1) {
      try {
        return await agent.conn.agent.request(
          'session/new',
          { cwd: agent.cwd, mcpServers: mcps, ...extraParams },
          { timeout: 120000 },
        );
      } catch (e) {
        const msg = String(e?.message || e);
        if (isAcpAuthError(e)) {
          e.statusCode = 401;
          throw e;
        }
        // Concurrent `agy acp` processes briefly contend on ~/.gemini/antigravity-cli/installation_id;
        // back off with jitter instead of failing immediately or leaving a blank unbound session.
        const isLockConflict = isAcpSessionLockError(e);
        const retryable = isLockConflict
          || /initialized by another opener|Failed to start Antigravity conversation|Failed to create conversation|language server failed to start/i.test(msg);
        if (i === attempts - 1 || !retryable) throw e;
        const waitMs = isLockConflict ? 300 * (2 ** i) + Math.floor(Math.random() * 150) : 350 * (i + 1);
        log('[session:new] retry', i + 1, isLockConflict ? 'lock-conflict' : '', msg.slice(0, 160));
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    return null;
  }

  function resolveSessionHarness(s) {
    const model = String(s?.preferredModel || s?.model || settings?.defaultModel || '').trim();
    return resolveHarnessForModelChoice(model);
  }

  async function bindAcpSession(s, opts = {}) {
    const activeHarness = normalizeHarnessId(opts.dedicatedAgent?.harness || resolveSessionHarness(s));
    const profile = getHarnessProfile(activeHarness);
    if (profile.syncConfig) {
      syncKimiRuntimeConfig();
    }
    const agent = opts.dedicatedAgent || await getAgent(s.cwd, activeHarness);
    if (!opts.dedicatedAgent) s.agent = agent;
    if (hasChromeDevtoolsMcp() && settings.browser?.liveStream !== false) {
      // Launch headless browser in background so it does not block the first prompt
      ensureCdpBrowser({ autoLaunch: true }).catch(() => {});
    }
    const mcpCaps = { http: Boolean(agent.supportsHttpMcp), sse: Boolean(agent.supportsSseMcp) };
    const mcps = profile.supportsMcpServers ? buildMcpServers(s.id, false, { cwd: s.cwd, harness: activeHarness, mcpCaps }) : [];
    const originCwd = s.worktree?.originCwd || s.cwd;
    const addDirs = agent.supportsAdditionalDirs ? resolveAdditionalDirectories(originCwd, s.additionalDirs) : [];
    const addDirsSig = addDirs.join('|');
    const sysInfo = buildNativeSystemPromptInfo(agent, s.cwd, activeHarness);
    const skipWarm = Boolean(opts.skipWarm || s._skipWarmOnce || !profile.supportsWarmSession);
    s._skipWarmOnce = false;
    const warmFresh = Boolean(agent.warmSession && (!agent.warmCreatedAt || (Date.now() - agent.warmCreatedAt) < 180000));
    if (agent.warmSession && !warmFresh) {
      agent.warmSession = null;
      agent.warmCreatedAt = 0;
    }
    const warmMatches = (warm) => Boolean(
      warm
      && (warm.__warmAddDirsSig || '') === addDirsSig
      && (!agent.supportsSystemPromptAppend || (warm.__warmSysPromptHash || '') === sysInfo.hash),
    );
    const canUseWarm = !skipWarm
      && [...panelSessions.values()].filter((x) => x.busy && x.id !== s.id).length === 0;
    let r = null;
    let fromWarm = false;
    let loadedExisting = false;
    const hasHistory = Boolean(s.events?.some((ev) => ev?.t === 'user' || ev?.t === 'chunk') || Number(s._turnsCount || 0) > 0);
    // Always restore an existing persisted session via session/load BEFORE touching any blank warmSession.
    // Otherwise a freshly warmed empty session hijacks the existing conversation after restart, wiping context
    // and triggering a false ctx_compacted event.
    if (s.sid && profile.supportsSessionLoad) {
      const prevBinding = s._bindingAcp;
      s._bindingAcp = true;
      try {
        const lr = await agent.conn.agent.request(
          'session/load',
          {
            sessionId: s.sid,
            cwd: agent.cwd,
            mcpServers: mcps,
            ...(addDirs.length ? { additionalDirectories: addDirs } : {}),
          },
          { timeout: 120000 },
        );
        if (lr && typeof lr === 'object') {
          r = { ...lr, sessionId: s.sid };
          s._needsContextReplay = false;
          loadedExisting = true;
          log('[session:load] restored', s.id, s.sid);
        }
      } catch (e) {
        log('[session:load] fallback to new', s.id, e?.message || e);
        s.sid = null;
        if (hasHistory) s._needsContextReplay = true;
      } finally {
        s._bindingAcp = prevBinding;
      }
    } else if (s.sid && !profile.supportsSessionLoad) {
      s.sid = null;
      if (hasHistory) s._needsContextReplay = true;
    }
    if (!r && canUseWarm && warmMatches(agent.warmSession)) {
      r = agent.warmSession;
      agent.warmSession = null;
      agent.warmCreatedAt = 0;
      fromWarm = true;
    } else if (!r && canUseWarm && agent.warmPromise) {
      try { await agent.warmPromise; } catch { /* ignore */ }
      if (agent.warmSession && (!agent.warmCreatedAt || (Date.now() - agent.warmCreatedAt) < 180000) && warmMatches(agent.warmSession)) {
        r = agent.warmSession;
        agent.warmSession = null;
        agent.warmCreatedAt = 0;
        fromWarm = true;
      }
    }
    if (!r) {
      const newExtra = {
        ...(addDirs.length ? { additionalDirectories: addDirs } : {}),
        ...(sysInfo.meta ? { _meta: sysInfo.meta } : {}),
      };
      r = await requestSessionNew(agent, mcps, 3, newExtra);
      fromWarm = false;
    }
    const extracted = applyExtractedCaps(agent, r, activeHarness);
    s.agent = agent;
    s.sid = r.sessionId;
    if (r.sessionId) {
      if (!Array.isArray(s.knownSids)) s.knownSids = [];
      if (!s.knownSids.includes(r.sessionId)) {
        s.knownSids.push(r.sessionId);
        if (s.knownSids.length > 32) s.knownSids = s.knownSids.slice(-32);
      }
    }
    s._sessionHarness = activeHarness;
    if (loadedExisting) {
      // 恢复历史底层会话时同步已落盘的真实压缩游标，避免把历史 CHECKPOINT/apply_compaction 重复当成新压缩
      syncKnownKernelCompactionMarker(s, { dataDir: DATA_DIR, agyDataDir: AGY_DATA_DIR });
    } else {
      s._knownKernelCompactionSid = r.sessionId || '';
      s._knownKernelCompactionMarker = '';
    }
    if (!loadedExisting) {
      if (agent.supportsSystemPromptAppend && sysInfo.hash) {
        s._nativeSystemPromptSid = r.sessionId;
        s._nativeSystemPromptHash = sysInfo.hash;
      } else {
        s._nativeSystemPromptSid = null;
        s._nativeSystemPromptHash = '';
      }
    } else if (s._nativeSystemPromptHash) {
      s._nativeSystemPromptSid = r.sessionId;
    }
    if (fromWarm && r.__warmSlot && typeof bindWarmSlot === 'function') {
      bindWarmSlot(r.__warmSlot, s.id);
    }
    scheduleSaveSessions(s.id);
    // Re-attach existing SSE listeners to the new agent's updateSink
    if (s.sse.size) {
      if (!agent.updateSink.has(s.sid)) agent.updateSink.set(s.sid, new Set());
      const set = agent.updateSink.get(s.sid);
      for (const w of s.sse) set.add(w);
    }
    const targetMode = s.mode || (settings.defaultPlanMode ? 'plan' : settings.defaultPermissionMode);
    const wireMode = resolveHarnessAcpModeId(activeHarness, targetMode, agent.caps.modes);
    const currentKnownMode = fromWarm ? (r.__warmMode || extracted.currentModeId) : extracted.currentModeId;
    if (wireMode && wireMode !== currentKnownMode) {
      try {
        await agent.conn.agent.request('session/set_mode', { sessionId: s.sid, modeId: wireMode }, { timeout: 15000 });
        s.mode = targetMode;
      } catch (e) {
        log('[mode] fail', e.message);
        const realMode = currentKnownMode || 'default';
        s.mode = realMode;
        emitTo(s, {
          t: 'notice',
          kind: 'warn',
          message: `未能切换到「${targetMode}」模式（${e?.message || e}），当前实际仍处于「${realMode}」模式。`,
          ts: Date.now(),
        });
      }
    } else if (targetMode) {
      s.mode = targetMode;
    }
    if (fromWarm && r.__warmModel) {
      s._appliedWireModel = r.__warmModel;
      if (!profile.preferConfigOptionModel) s._appliedModel = r.__warmModel;
      setSessionAppliedState(agent, s.sid, { model: r.__warmModel });
      if (r.__warmThought) {
        s._appliedThought = r.__warmThought;
        setSessionAppliedState(agent, s.sid, { thought: r.__warmThought });
        agent._activeThought = r.__warmThought;
      }
    } else if (s.sid) {
      const initWireModel = r.models?.currentModelId || (r.configOptions || []).find((c) => c.id === 'model')?.currentValue || '';
      const initThought = (r.configOptions || []).find((c) => c.id === (agent._thoughtConfigId || 'thought_level'))?.currentValue || '';
      setSessionAppliedState(agent, s.sid, { ...(initWireModel ? { model: initWireModel } : {}), ...(initThought ? { thought: initThought } : {}) });
    }
    if (s.model) {
      const capsEmpty = Array.isArray(s.agent?.caps?.models) && s.agent.caps.models.length === 0;
      if (profile.mapModelForCaps && capsEmpty && !s._explicitModel) {
        const cfgModel = (r.configOptions || []).find((c) => c.id === 'model')?.currentValue;
        s.model = r.models?.currentModelId || cfgModel || s.model;
      } else {
        await applySessionModel(s, s.model, s.thought);
      }
    }
    setTimeout(() => warmNextSession(agent), 30);
    return r;
  }

  /**
   * 尝试通过底层 CLI 原生 `session/fork` 创建无损上下文分支快照：
   * - 同目录分叉：Antigravity 与 Kimi Code 均支持原生无损分叉；
   * - Worktree 跨目录分叉：Kimi 原生 fork 固定继承原 cwd，跨目录时返回 null 由调用方回退文本重放；Antigravity 支持传入新 cwd。
   */
  async function forkNativeSession(s, { cwd } = {}) {
    if (!s || !s.sid || !Array.isArray(s.events) || !s.events.length) return null;
    const srcHarness = String(s._sessionHarness || s.harness || resolveSessionHarness(s) || 'agy');
    const targetCwd = String(cwd || s.cwd || '').trim();
    const srcCwd = String(s.cwd || '').trim();
    const cwdChanged = Boolean(
      targetCwd && srcCwd && path.resolve(targetCwd).toLowerCase() !== path.resolve(srcCwd).toLowerCase(),
    );
    if (cwdChanged && srcHarness === 'kimi') return null;

    let agent = (s.agent?.alive && s.agent.harness === srcHarness) ? s.agent : null;
    if (!agent) {
      const baseCwd = validCwd(srcCwd) ? srcCwd : (validCwd(targetCwd) ? targetCwd : settings.cwd);
      try {
        agent = await getAgent(baseCwd, srcHarness);
      } catch (err) {
        log('[fork:native-agent-skip]', s.id, srcHarness, err?.message || err);
        return null;
      }
    }
    if (!agent?.alive || !agent.conn?.agent?.request) return null;

    try {
      const forkAddDirs = agent.supportsAdditionalDirs
        ? resolveAdditionalDirectories(s.worktree?.originCwd || targetCwd || srcCwd, s.additionalDirs)
        : [];
      const res = await agent.conn.agent.request(
        'session/fork',
        {
          sessionId: s.sid,
          cwd: targetCwd || agent.cwd || srcCwd,
          mcpServers: [],
          ...(forkAddDirs.length ? { additionalDirectories: forkAddDirs } : {}),
        },
        { timeout: 10000 },
      );
      const forkSid = String(res?.sessionId || '').trim();
      if (!forkSid || forkSid === s.sid) return null;
      // 立即释放空闲句柄（会话已落盘），待分叉会话首次发消息时由 session/load 无损挂载
      agent.conn.agent.request('session/close', { sessionId: forkSid }, { timeout: 4000 }).catch(() => {});
      log('[fork:native-ok]', s.id, srcHarness, `src=${s.sid}`, `fork=${forkSid}`);
      return { sid: forkSid, harness: srcHarness };
    } catch (err) {
      log('[fork:native-fallback]', s.id, srcHarness, err?.message || err);
      return null;
    }
  }

  async function createPanelSession(opts = {}) {
    const id = crypto.randomUUID();
    const cwd = path.resolve(validCwd(opts.cwd) ? opts.cwd : settings.cwd);
    const wsPref = getWorkspacePref(settings, opts.worktree?.originCwd || cwd);
    const targetModel = opts.model || wsPref?.model || settings.defaultModel || null;
    const explicitModel = Boolean(opts.model || wsPref?.model || settings.defaultModel);
    const targetLevel = opts.level || wsPref?.thinking || settings.defaultThinking || null;
    const targetMode = opts.modeId || (settings.defaultPlanMode ? 'plan' : settings.defaultPermissionMode) || 'default';

    const s = {
      id, sid: null, agent: null, cwd,
      worktree: opts.worktree || null,
      title: '新会话',
      model: targetModel,
      thought: targetLevel,
      preferredModel: targetModel,
      preferredThought: targetLevel,
      _explicitModel: explicitModel,
      mode: targetMode,
      pinned: false,
      done: false,
      emoji: '',
      unread: false,
      archived: false,
      archivedAt: null,
      sse: new Set(),
      events: [],
      userLog: [],
      _turnsCount: 0,
      _eventsLoaded: true,
      busy: false,
      turnStart: 0,
      asks: new Map(),
      usageTotals: { inputTokens: 0, outputTokens: 0 },
      lastCtxUsed: 0,
      compactions: [],
      steps: [],
      bgTasks: new Map(),
      subagents: new Map(),
      subagentSeq: 0,
      queue: [],
      goal: null,
      _activeTurnPromise: null,
      _turnCancelMode: null,
      _turnTextBuf: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    panelSessions.set(id, s);

    if (!opts.deferBind && !parseCustomModel(targetModel) && !settings.account?.loggedOut) {
      try {
        const r = await bindAcpSession(s);
        if (!s.model) {
          const cfgModel = (r.configOptions || []).find((c) => c.id === 'model')?.currentValue;
          s.model = r.models?.currentModelId || cfgModel || null;
        }
      } catch (e) {
        if (isAcpAuthError(e)) {
          panelSessions.delete(id);
          deletedSessionIds?.add(id);
          const authErr = new Error('反重力 CLI 登录已过期，请先在设置页重新登录反重力账号后再新建对话');
          authErr.statusCode = 401;
          scheduleSaveSessions();
          throw authErr;
        }
        if (e?.code === 'MODEL_REJECTED' || e?.code === 'MODEL_LIST_EMPTY' || isAcpSessionLockError(e) || !listCustomModels().length) {
          panelSessions.delete(id);
          deletedSessionIds?.add(id);
          scheduleSaveSessions();
          throw e;
        }
        log('[session:acp-fallback]', e.message);
        emitSession(s, {
          t: 'notice',
          kind: 'warn',
          message: `官方内核暂未连接（${String(e?.message || e).slice(0, 100)}）。可切换自定义模型继续，或稍后重试。`,
          ts: Date.now(),
        });
      }
    }

    scheduleSaveSessions(id);
    return s;
  }
  /**
   * 路由到内核原生 `/compact`（Kimi Code 与 Antigravity 通用）：
   * - 直接在当前活跃内核会话与当前模型上原地改写上下文，保留 `s.sid` 与 Prompt Cache，不切模型、不销毁重建、不丢工具细节；
   * - 若当前会话尚无活跃内核会话（如刚跨内核切换或未绑定），返回 `{ unsupported: true }` 交由调用方回退。
   */
  async function compactSessionNativeAsync(s, {
    source = 'manual',
    timeoutMs = 180000,
    endEventExclusive = null,
    preTurn = false,
    insertBeforeMsgId = '',
  } = {}) {
    ensureSessionLoaded(s);
    if (s._compactionInFlight) {
      if (source === 'manual') throw new Error('当前会话正在执行上下文压缩，请稍候再试');
      return null;
    }
    const activeHarness = resolveSessionHarness(s);
    if (!s.sid || s._needsContextReplay) {
      return { unsupported: true, reason: 'no_live_kernel_session' };
    }
    s._compactionInFlight = true;
    const emitLiveOnly = typeof emitTo === 'function' ? emitTo : emitSession;
    let agent = s.agent;
    let compactSink = null;
    let origModel = s.model || '';
    let origPreferredModel = s.preferredModel || '';
    let origWireModel = '';
    let origThought = s.thought || '';
    let origPreferredThought = s.preferredThought || '';
    let origAppliedThought = s._appliedThought || '';
    let emittedStart = false;

    try {
      if (!s.agent || !s.agent.alive || s.agent.harness !== activeHarness) {
        try {
          await bindAcpSession(s);
        } catch (e) {
          log('[compact:native-bind-err]', s.id, activeHarness, e?.message || e);
          return { unsupported: true, reason: 'bind_failed' };
        }
      }
      if (!s.sid || !s.agent?.alive || s.agent.harness !== activeHarness || s._needsContextReplay) {
        return { unsupported: true, reason: 'session_not_live' };
      }

      agent = s.agent;
      const driver = getHarnessProfile(activeHarness);
      origModel = s.model || '';
      origPreferredModel = s.preferredModel || '';
      origWireModel = s._appliedWireModel || (parseCustomModel(origModel) ? driver.toWireModel?.(origModel, parseCustomModel) : origModel) || origModel;
      origThought = s.thought || '';
      origPreferredThought = s.preferredThought || '';
      origAppliedThought = s._appliedThought || '';
      const effectiveModelUsed = origModel || activeHarness;

      const startedAt = Date.now();
      const hasBoundary = Number.isInteger(endEventExclusive) && endEventExclusive >= 0 && endEventExclusive <= (s.events?.length || 0);
      const historySlice = hasBoundary ? s.events.slice(0, endEventExclusive) : s.events;
      const allTurns = coalesceHistoryTurns(historySlice);
      const beforeUsed = Math.max(0, Number(s.lastCtxUsed || 0));
      const modelCap = resolveModelMaxContext(origModel);

      const capturedChunks = [];
      let lastUsageRaw = null;
      let lastReducedUsed = 0;

      s._nativeCompacting = true;
      emittedStart = true;
      emitLiveOnly(s, {
        t: 'ctx_compacting',
        active: true,
        source,
        native: true,
        harness: activeHarness,
        modelUsed: effectiveModelUsed,
        ts: startedAt,
      });

      let wakeCompactWait = null;
      // 挂载临时 updateSink，拦截 `/compact` 输出的文本与 usage，避免污染对话面板
      compactSink = (ev) => {
        if (!ev || typeof ev !== 'object') return;
        if (ev.t === 'chunk' && typeof ev.text === 'string' && ev.text) {
          capturedChunks.push(ev.text);
          if (typeof wakeCompactWait === 'function') wakeCompactWait();
        } else if (ev.t === 'usage' && ev.raw && typeof ev.raw === 'object') {
          lastUsageRaw = ev.raw;
          const uNum = Number(ev.raw.used ?? 0);
          // Antigravity `/compact` 期间推送的 usage_update 通常是总结模型自身的压前输入量（例如 422k→335k），
          // 绝不能误当成压后上下文；只有真正显著缩减（<= 压前 45%）才作为辅助参考。
          const reductionCap = driver.hasWireTelemetry ? 0.85 : 0.45;
          if (Number.isFinite(uNum) && uNum > 0 && beforeUsed > 0 && uNum <= beforeUsed * reductionCap) {
            lastReducedUsed = uNum;
          }
        }
      };
      if (!agent.updateSink.has(s.sid)) agent.updateSink.set(s.sid, new Set());
      agent.updateSink.get(s.sid).add(compactSink);

      let summaryText = '';
      let compactUsage = null;
      let beforeDisplay = beforeUsed;
      let afterDisplay = 0;
      let estimatedAfter = false;
      let messagesCompacted = 0;

      if (driver.hasWireTelemetry && driver.wire?.readCompactionDelta) {
        let wireOffset = driver.wire.getFileSize(DATA_DIR, s.sid);
        const deadline = Date.now() + Math.max(15000, timeoutMs);
        const promptRes = await agent.conn.agent.request(
          'session/prompt',
          { sessionId: s.sid, prompt: [{ type: 'text', text: '/compact' }] },
          { timeout: Math.max(15000, deadline - Date.now()) },
        );
        const stopR = String(promptRes?.stopReason || '');
        if (stopR === 'cancelled' || stopR === 'error' || stopR === 'refusal') {
          throw new Error(`${driver.shortName} 原生压缩中止（${stopR}）`);
        }

        let begun = false;
        let completed = false;
        let failedMsg = '';
        let completedAt = 0;
        let noOpChecked = false;
        const waitStartedAt = Date.now();
        let pendingWake = false;
        const wirePath = driver.wire?.resolveFilePath ? driver.wire.resolveFilePath(DATA_DIR, s.sid) : '';
        const triggerKimiWake = () => {
          if (typeof wakeCompactWait === 'function') wakeCompactWait();
          else pendingWake = true;
        };
        const wireWatcher = wirePath
          ? createFileChangeNotifier(wirePath, triggerKimiWake, { fallbackMs: 0, debounceMs: 15 })
          : null;

        try {
          while (Date.now() < deadline) {
            const delta = driver.wire.readCompactionDelta(DATA_DIR, s.sid, wireOffset);
            wireOffset = delta.nextOffset;
            if (delta.begun) begun = true;
            if (delta.summary) summaryText = delta.summary;
            if (delta.usage) {
              compactUsage = compactUsage
                ? {
                    inputTokens: compactUsage.inputTokens + delta.usage.inputTokens,
                    outputTokens: compactUsage.outputTokens + delta.usage.outputTokens,
                    cachedReadTokens: compactUsage.cachedReadTokens + delta.usage.cachedReadTokens,
                    cachedWriteTokens: compactUsage.cachedWriteTokens + delta.usage.cachedWriteTokens,
                    totalTokens: compactUsage.totalTokens + delta.usage.totalTokens,
                  }
                : delta.usage;
            }
            if (delta.failed) {
              failedMsg = delta.failed;
              break;
            }
            if (delta.completed && !completed) {
              completed = true;
              completedAt = Date.now();
            }

            const joinedChunks = capturedChunks.join('\n');
            if (/Compaction failed|failed to compact|error compacting/i.test(joinedChunks)) {
              failedMsg = joinedChunks.trim().slice(0, 300);
              break;
            }
            const hasChunkDone = /Compaction completed\b/i.test(joinedChunks);
            if (hasChunkDone && !completed) {
              completed = true;
              completedAt = Date.now();
            }
            const nowLoop = Date.now();
            if (!begun && !completed && !noOpChecked && (nowLoop - waitStartedAt) >= 1200) {
              noOpChecked = true;
              if (/nothing to compact|no messages|already compact|too short|empty context/i.test(joinedChunks)
                || (!/started|background/i.test(joinedChunks) && joinedChunks.trim().length > 0)) {
                log('[compact:native-kimi-noop]', s.id, joinedChunks.trim().slice(0, 160));
                return null;
              }
            }
            if (completed && (hasChunkDone || (nowLoop - completedAt) >= 600)) {
              break;
            }
            if (pendingWake) {
              pendingWake = false;
              continue;
            }
            const remainTotal = Math.max(20, deadline - nowLoop);
            let sleepMs = wireWatcher?.watching ? Math.min(remainTotal, 3000) : Math.min(remainTotal, 250);
            if (!begun && !completed && !noOpChecked) {
              sleepMs = Math.min(sleepMs, Math.max(20, 1200 - (nowLoop - waitStartedAt)));
            }
            if (completed) {
              sleepMs = Math.min(sleepMs, Math.max(20, 600 - (nowLoop - completedAt)));
            }
            await new Promise((resWait) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                if (wakeCompactWait === finish) wakeCompactWait = null;
                clearTimeout(t);
                resWait();
              };
              wakeCompactWait = finish;
              const t = setTimeout(finish, sleepMs);
            });
          }
        } finally {
          wakeCompactWait = null;
          wireWatcher?.close();
        }

        // 推进主会话 Kimi wire 偏移量，避免原生压缩的 usage.record 在下一轮被重复计入 main:...:residual 账本
        s._kimiWireSid = s.sid;
        s._kimiWireOffset = Math.max(Number(s._kimiWireOffset || 0), wireOffset);

        if (failedMsg) {
          throw new Error(`Kimi Code 原生压缩失败：${failedMsg}`);
        }
        if (!completed) {
          throw new Error(`Kimi Code 原生压缩超时（${Math.round(timeoutMs / 1000)}s）`);
        }

        const finalText = capturedChunks.join('\n');
        const mBefore = finalText.match(/Tokens before:\s*([\d,]+)/i);
        const mAfter = finalText.match(/Tokens after:\s*([\d,]+)/i);
        const mMsgs = finalText.match(/Messages compacted:\s*([\d,]+)/i);
        if (mBefore) beforeDisplay = Number(mBefore[1].replace(/,/g, '')) || beforeDisplay;
        if (mAfter) afterDisplay = Number(mAfter[1].replace(/,/g, '')) || 0;
        if (mMsgs) messagesCompacted = Number(mMsgs[1].replace(/,/g, '')) || 0;
        if (!afterDisplay) {
          const kimiLedger = inspectCliContextLedger({
            harness: 'kimi',
            cliSessionId: s.sid,
            dataDir: DATA_DIR,
            estimateTokens: estimateTextTokens,
          });
          if (kimiLedger?.reportedUsed > 0) {
            afterDisplay = kimiLedger.reportedUsed;
            estimatedAfter = false;
          }
        }
        if (!afterDisplay && beforeDisplay > 0) {
          afterDisplay = Math.max(1500, Math.round(beforeDisplay * 0.35));
          estimatedAfter = true;
        }
      } else {
        // Antigravity (`agy`) 原生 `/compact`：同步执行
        const promptRes = await agent.conn.agent.request(
          'session/prompt',
          { sessionId: s.sid, prompt: [{ type: 'text', text: '/compact' }] },
          { timeout: Math.max(30000, timeoutMs) },
        );
        const joinedText = capturedChunks.join('').trim();
        const stopR = String(promptRes?.stopReason || '');
        if (/^⚠/.test(joinedText) || stopR === 'error' || stopR === 'cancelled' || stopR === 'refusal') {
          throw new Error(`Antigravity 原生压缩失败：${joinedText.slice(0, 240) || stopR}`);
        }
        const turnUsage = lastUsageRaw?._meta?.antigravity?.turnUsage || null;
        compactUsage = (promptRes?.usage && typeof promptRes.usage === 'object')
          ? promptRes.usage
          : (turnUsage && typeof turnUsage === 'object' ? turnUsage : null);
        if (joinedText && !/^compact(ion)?\s+(done|completed|started)/i.test(joinedText)) {
          summaryText = joinedText.slice(0, 5200);
        }
        if (!beforeDisplay) {
          beforeDisplay = Number(compactUsage?.inputTokens || lastUsageRaw?.used || 0);
        }
        // 优先读取反重力 CLI 刚落盘的 CHECKPOINT 账本计算压后基线；
        // `/compact` 返回瞬间 transcript_full.jsonl 的 CHECKPOINT 行可能尚未刷盘，用 fs.watch 监听落盘（至多等 2000ms），
        // 并与上下文圆环弹层使用同一 `reportedUsed` / 全项汇总口径，避免卡片与圆环读数不一致。
        const readAgyPostLedger = () => inspectCliContextLedger({
          harness: 'agy',
          cliSessionId: s.sid,
          agyDataDir: AGY_DATA_DIR,
          estimateTokens: estimateTextTokens,
        });
        let agyLedger = readAgyPostLedger();
        if (!(agyLedger?.hasCompaction && agyLedger?.isPostCompactionNoStepYet)) {
          const agyTranscriptPath = resolveAgyTranscriptPath(AGY_DATA_DIR, s.sid);
          const agyWaitDeadline = Date.now() + 2000;
          let agyWake = null;
          let agyPending = false;
          const agyWatcher = agyTranscriptPath
            ? createFileChangeNotifier(agyTranscriptPath, () => {
                if (typeof agyWake === 'function') agyWake();
                else agyPending = true;
              }, { fallbackMs: 0, debounceMs: 15 })
            : null;
          try {
            while (Date.now() < agyWaitDeadline && !(agyLedger?.hasCompaction && agyLedger?.isPostCompactionNoStepYet)) {
              if (agyPending) {
                agyPending = false;
              } else {
                const remain = Math.max(20, agyWaitDeadline - Date.now());
                const stepMs = agyWatcher?.watching ? Math.min(remain, 800) : Math.min(remain, 200);
                await new Promise((resWait) => {
                  let done = false;
                  const finish = () => {
                    if (done) return;
                    done = true;
                    if (agyWake === finish) agyWake = null;
                    clearTimeout(t);
                    resWait();
                  };
                  agyWake = finish;
                  const t = setTimeout(finish, stepMs);
                });
              }
              agyLedger = readAgyPostLedger();
            }
          } finally {
            agyWake = null;
            agyWatcher?.close();
          }
        }
        const ledgerPostCompactSum = agyLedger?.hasCompaction
          ? (
              Number(agyLedger.kernelTokens || 0)
              + Number(agyLedger.compactionTokens || 0)
              + Number(agyLedger.userTokens || 0)
              + Number(agyLedger.assistantTokens || 0)
              + Number(agyLedger.toolsTokens || 0)
              + Number(agyLedger.attachmentsTokens || 0)
              + Number(agyLedger.sysMsgTokens || 0)
            )
          : 0;
        const ledgerPostCompactUsed = agyLedger?.hasCompaction
          ? Math.max(Number(agyLedger.reportedUsed || 0), ledgerPostCompactSum)
          : 0;
        if (agyLedger?.hasCompaction && agyLedger.isPostCompactionNoStepYet && ledgerPostCompactUsed > 0) {
          afterDisplay = ledgerPostCompactUsed;
          estimatedAfter = true;
        } else if (ledgerPostCompactUsed > 0) {
          afterDisplay = ledgerPostCompactUsed;
          estimatedAfter = true;
        } else if (lastReducedUsed > 0) {
          afterDisplay = lastReducedUsed;
          estimatedAfter = false;
        } else {
          const outTok = Number(compactUsage?.outputTokens || 0);
          afterDisplay = beforeDisplay > 0
            ? Math.max(1500, Math.min(Math.round(beforeDisplay * 0.35), Math.max(2000, outTok + 6000)))
            : Math.max(1500, outTok + 3000);
          estimatedAfter = true;
        }
      }

      const ts = Date.now();
      const durationMs = Math.max(0, ts - startedAt);
      const compactionId = 'cmp_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10);
      const compactions = Array.isArray(s.compactions) ? s.compactions : (s.compactions = []);
      const rec = {
        id: compactionId,
        beforeTurnIndex: allTurns.length,
        summary: summaryText,
        beforeUsed: beforeDisplay,
        afterUsed: afterDisplay,
        estimatedAfter,
        method: 'native',
        nativeHarness: activeHarness,
        undoable: false,
        source,
        modelUsed: effectiveModelUsed,
        durationMs,
        compactedTurns: allTurns.length,
        keptTurns: 0,
        ...(messagesCompacted > 0 ? { messagesCompacted } : {}),
        ts,
      };
      compactions.push(rec);
      if (afterDisplay > 0) s.lastCtxUsed = afterDisplay;
      const prevKnownMarker = String(s._knownKernelCompactionMarker || '');
      const syncedMarker = syncKnownKernelCompactionMarker(s, { dataDir: DATA_DIR, agyDataDir: AGY_DATA_DIR });
      s._suppressNextAcpCompactNotice = !(syncedMarker && syncedMarker !== prevKnownMarker);

      if (compactUsage && effectiveModelUsed && typeof recordTokenUsage === 'function') {
        try {
          recordTokenUsage({
            id: `compact:${s.id}:${compactionId}`,
            sessionId: s.id,
            cwd: s.worktree?.originCwd || s.cwd || '',
            source: 'compaction',
            sourceId: compactionId,
            model: effectiveModelUsed,
            ts,
            usage: compactUsage,
          });
        } catch (e) { log('[token-ledger:compact]', e?.message || e); }
      }

      emitSession(s, {
        t: 'ctx_compacted',
        compactionId,
        before: rec.beforeUsed,
        after: rec.afterUsed,
        estimated: estimatedAfter,
        size: modelCap,
        source,
        method: 'native',
        nativeHarness: activeHarness,
        undoable: false,
        compactionCount: compactions.length,
        compactionStats: computeCompactionStats(compactions),
        modelUsed: effectiveModelUsed,
        durationMs,
        beforeTurnIndex: rec.beforeTurnIndex,
        compactedTurns: rec.compactedTurns,
        keptTurns: 0,
        ...(messagesCompacted > 0 ? { messagesCompacted } : {}),
        ...(preTurn ? { preTurn: true } : {}),
        ...(insertBeforeMsgId ? { insertBeforeMsgId: String(insertBeforeMsgId) } : {}),
        summary: summaryText,
        ts,
      });
      if (afterDisplay > 0) {
        emitSession(s, {
          t: 'usage',
          compactionId,
          raw: { used: afterDisplay, size: modelCap, estimated: estimatedAfter },
        });
      }
      scheduleSaveSessions(s.id);
      log(
        '[compact:native-done]',
        s.id,
        `harness=${activeHarness}`,
        `source=${source}`,
        `model=${effectiveModelUsed}`,
        `${beforeDisplay}->${afterDisplay}`,
        `${durationMs}ms`,
      );
      return rec;
    } finally {
      if (compactSink && agent?.updateSink && s.sid) {
        const set = agent.updateSink.get(s.sid);
        if (set) {
          set.delete(compactSink);
          if (!set.size) agent.updateSink.delete(s.sid);
        }
      }
      const userChangedModel = String(s.model || '') !== String(origModel || '')
        || String(s.preferredModel || '') !== String(origPreferredModel || '');
      const userChangedThought = String(s.thought || '') !== String(origThought || '')
        || String(s.preferredThought || '') !== String(origPreferredThought || '');
      if (!userChangedModel) {
        s.model = origModel;
        s.preferredModel = origPreferredModel;
      }
      if (!userChangedThought) {
        s.thought = origThought;
        s.preferredThought = origPreferredThought;
      }
      if (userChangedModel || userChangedThought) {
        log('[compact:native-user-model-kept]', s.id, `model=${s.model || ''}`, `thought=${s.thought || ''}`);
        resetAppliedModelState(s);
        if (agent) {
          setSessionAppliedState(agent, s.sid, { model: '', thought: '' });
          agent._activeThought = '';
        }
      } else {
        s._appliedModel = origModel;
        s._appliedWireModel = origWireModel;
        s._appliedThought = origAppliedThought;
        if (agent) {
          setSessionAppliedState(agent, s.sid, { model: origWireModel || '', thought: origThought || '' });
          agent._activeThought = origThought || '';
        }
      }
      s._nativeCompacting = false;
      s._compactionInFlight = false;
      if (emittedStart) {
        emitLiveOnly(s, { t: 'ctx_compacting', active: false, source, native: true, harness: activeHarness, ts: Date.now() });
      }
      if (typeof turnRunner?.maybeDrainSessionQueue === 'function') {
        turnRunner.maybeDrainSessionQueue(s);
      }
    }
  }

  const turnRunnerOverrides = {
    compactSessionNativeAsync,
    evictAgents,
    restartAgentForCwd,
    isRecoverableStartError,
    isTransientPromptError,
    createAgent,
    applySessionModel,
    resolveSessionHarness,
    bindAcpSession,
    maybeRecycleStaleKimiAgent,
  };
  const turnRunner = createAcpTurnRunner(
    typeof deps?.withOverrides === 'function'
      ? deps.withOverrides(turnRunnerOverrides)
      : { ...deps, ...turnRunnerOverrides },
  );

  function isSessionTaskBusy(s) {
    return turnRunner.isSessionTaskBusy(s);
  }

  return {
    agents,
    pendingAgents,
    getAgent,
    isAgentInUse,
    evictAgents,
    restartAgentForCwd,
    isTransientPromptError,
    releaseAgentsForWorkspace,
    restartAllAgents,
    shutdownAllAgents,
    bustWarmSessions,
    syncKimiRuntimeConfig,
    warmNextSession,
    ensureCaps,
    applySessionModel,
    requestSessionNew,
    bindAcpSession,
    compactSessionNativeAsync,
    forkNativeSession,
    createPanelSession,
    ...turnRunner,
  };
}
