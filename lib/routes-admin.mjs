import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createHttpRouter } from './http-router.mjs';
import { json, readBody } from './proxy-http.mjs';
import { alignCustomProvidersWithUpstream, clearUpstreamModelMetaCache, inferModelEfforts } from './model-catalog.mjs';
import { isValidEffortName, normalizeEffortName } from './effort-policy.mjs';
import { createBtwService } from './btw-service.mjs';
import { createHooksAndSidecarsService } from './hooks-sidecars.mjs';
import { normalizeGiteeBaseUrl, verifyGiteeToken } from './gitee.mjs';
import {
  ensureWorkspaceAgentsMd,
  normalizeTranslateTargetLang,
  normalizeWorkspacePrefs,
} from './keystore-settings.mjs';
import {
  defaultKimiExe,
  getActiveHarnessId,
  getHarnessProfile,
} from './harness.mjs';
import {
  buildOptionalModulesSnapshot,
  isModuleEnabled,
  normalizeDisabledModules,
  syncExternalPluginHooks,
} from './optional-modules.mjs';
import { registerAdminPluginRoutes } from './routes-admin-plugins.mjs';
import { registerAdminAuthQuotaRoutes } from './routes-admin-auth.mjs';

function sameUrlOrigin(u1, u2) {
  try { return new URL(String(u1 || '').trim()).origin === new URL(String(u2 || '').trim()).origin; } catch { return false; }
}

export function createAdminRoutes(deps = {}) {
  const domains = deps?.domains || null;
  const cfg = domains?.config || deps;
  const sess = domains?.sessions || deps;
  const rt = domains?.runtime || deps;
  const led = domains?.ledger || deps;
  const ext = domains?.extensions || deps;
  const get = typeof deps?.get === 'function' ? deps.get.bind(deps) : null;

  const {
    DEFAULT_SETTINGS,
    DATA_DIR = '',
    validCwd,
    defaultAgyExe,
    log,
    detectAgyExeAvailable,
    normalizeGoogleAccounts,
    settings,
    saveSettings,
    publicSettings,
    formatAcpModes,
    formatAcpModels,
    VALID_EFFORTS,
    sanitizeEfforts,
    listCustomModels,
    resolveAllowedWorkspaceCwd,
    fetchProviderModels,
    bustModelCaches,
    resolveEffectiveAcpModels,
    clearAgyLocalCredentials = async () => {},
    syncAgyTokenStores = async () => false,
    detectGoogleAiEmail = () => '',
    triggerGracefulRestart = null,
    parseCustomModel = null,
  } = cfg;

  const {
    panelSessions,
    sessionTurnCount,
    visibleTurnCount,
    ensureSessionLoaded = null,
    sessionListSse = null,
    purgeAgyConversation = null,
  } = sess;

  const {
    agents,
    getAgent,
    restartAllAgents,
    bustWarmSessions = () => {},
    ensureCaps,
    skillRoots,
    scanSkills,
    invalidateSkillsCache = () => {},
    syncKimiRuntimeConfig = () => ({ changed: false }),
    prewarmUpstream = () => Promise.resolve(false),
    subagentPerms = null,
    resolveSessionHarness = null,
  } = rt;

  const {
    pendingAgyCliLogins,
    fetchGoogleQuota,
    fetchCustomProvidersQuota = async () => [],
    rawHttpJson = null,
    emptyUsageBucket,
    recordTokenUsage,
    buildGatewayUsageStats,
    buildTokenUsageRange,
    openUpstreamStream = null,
    resolveEffectiveProxyUrl = null,
  } = led;

  const {
    getBrowserCdpPort,
    localTranslate,
    translateService = null,
    stopAllScreencasts,
    extensionRegistry = null,
    btwService = null,
    hooksSidecarsService = null,
  } = ext;
  const btwSvc = btwService || createBtwService({
    DATA_DIR,
    settings,
    panelSessions,
    ensureSessionLoaded,
    getAgent,
    parseCustomModel,
    openUpstreamStream,
    resolveAllowedWorkspaceCwd,
    resolveSessionHarness,
    purgeAgyConversation,
    recordTokenUsage,
    subagentPerms,
    log,
  });
  const hooksSidecarsSvc = hooksSidecarsService || createHooksAndSidecarsService({
    resolveAllowedWorkspaceCwd,
    settings,
    saveSettings,
    onBuiltinHooksChanged: () => {
      try { syncKimiRuntimeConfig?.(); } catch { /* ignore */ }
      try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
    },
  });
  const isLoggedOut = () => Boolean(settings.account?.loggedOut) && !String(settings.activeGoogleAccountId || '').trim();
  const buildPublicSettingsWithShare = () => ({
    ...publicSettings(),
    ...(translateService?.getShareStatusSummary ? { translateShareStatus: translateService.getShareStatusSummary() } : {}),
  });
  const buildModulesPayload = () => {
    const lanKvmSvc = get?.('lanKvm') || extensionRegistry?.getInstance?.('lan-kvm') || null;
    const screenshotSvc = get?.('screenshot') || extensionRegistry?.getInstance?.('screenshot') || null;
    return buildOptionalModulesSnapshot(settings, {
      DATA_DIR,
      extensionStatuses: extensionRegistry?.listStatus?.() || [],
      lanKvmStatus: lanKvmSvc?.getStatus?.() || null,
      screenshotStatus: screenshotSvc?.getStatus?.() || null,
    });
  };

  async function probeActiveHarnessState({ forceModels = false } = {}) {
    const activeHarness = getActiveHarnessId(settings);
    const activeProfile = getHarnessProfile(activeHarness);
    let acpModels = [];
    let acpModes = formatAcpModes([]);
    let commands = [];
    let ready = false;
    let errMsg = null;
    let activeAgent = null;
    if (activeProfile.usesAgyLogin && isLoggedOut()) {
      errMsg = '当前未登录反重力 CLI 账号';
    } else {
      try {
        activeAgent = await getAgent(settings.cwd, activeHarness);
        const caps = await ensureCaps(activeAgent);
        if (caps.modes?.length) {
          acpModes = formatAcpModes(caps.modes, activeHarness);
        }
        commands = activeAgent.caps.commands || [];
        ready = true;
      } catch (e) {
        errMsg = e.message;
      }
    }
    acpModels = await resolveEffectiveAcpModels(activeAgent, { force: forceModels }).catch(() => (
      (activeProfile.usesAgyLogin && isLoggedOut())
        ? []
        : formatAcpModels(activeAgent?.caps?.models || [], { harness: activeHarness })
    ));
    return {
      harness: activeHarness,
      agyReady: ready,
      agyError: errMsg,
      harnessReady: ready,
      harnessError: errMsg,
      models: [...acpModels, ...listCustomModels()],
      modes: acpModes,
      commands,
    };
  }

  const probedPayload = (probed, extra = {}) => ({
    harness: probed.harness,
    agyReady: probed.agyReady,
    agyError: probed.agyError,
    harnessReady: probed.harnessReady,
    harnessError: probed.harnessError,
    models: probed.models,
    modes: probed.modes,
    commands: probed.commands,
    settings: publicSettings(),
    ...extra,
  });
  const router = createHttpRouter({
    prefix: '/api/',
    onError: (res, e) => {
      log?.('[http:err]', e?.message);
      const status = Number(e?.statusCode) >= 400 && Number(e?.statusCode) < 500 ? Number(e.statusCode) : 500;
      if (!res.headersSent) json(res, status, { error: e?.message });
      else try { res.end(); } catch { /* ignore */ }
    },
  });

  const handleProviderModelsRequest = async ({ res, body: b }) => {
    const baseUrl = String(b.baseUrl || '').trim();
    const type = String(b.type || 'openai');
    let apiKey = String(b.apiKey || '');
    if (apiKey.startsWith('••••') && b.id) {
      const savedProv = settings.customProviders.find((x) => x.id === b.id);
      apiKey = (savedProv && (!baseUrl || sameUrlOrigin(baseUrl, savedProv.baseUrl))) ? (savedProv.apiKey || '') : '';
    }
    if (baseUrl && !/^https?:\/\//i.test(baseUrl) && type !== 'vertexai') {
      return json(res, 400, { ok: false, kind: 'notFound', error: '请输入以 http:// 或 https:// 开头的 Base URL' });
    }
    const r = await fetchProviderModels({ baseUrl, type, apiKey, timeoutMs: 15000 });
    if (r.ok && Array.isArray(r.models)) {
      const provName = String(b.name || settings.customProviders.find((x) => x.id === b.id)?.name || '');
      r.models = r.models.map((m) => {
        const inf = inferModelEfforts(m.id, type, provName, m, baseUrl);
        return { ...m, supportEfforts: inf.supportEfforts, defaultEffort: inf.defaultEffort };
      });
    }
    return json(res, r.ok ? 200 : (r.status || 502), r);
  };

  router
    .jsonGet('/api/state', async ({ res }) => {
      const probed = await probeActiveHarnessState({ forceModels: false });
      const gatewayTotals = typeof buildGatewayUsageStats === 'function'
        ? buildGatewayUsageStats()
        : [...panelSessions.values()].reduce((acc, s) => {
            acc.sessions += 1;
            acc.turns += visibleTurnCount(s);
            acc.inputTokens += s.usageTotals?.inputTokens || 0;
            acc.outputTokens += s.usageTotals?.outputTokens || 0;
            return acc;
          }, { sessions: 0, turns: 0, inputTokens: 0, outputTokens: 0 });
      const ideasSvc = get?.('ideas') || extensionRegistry?.getInstance?.('ideas') || null;
      const ideasOpenCount = ideasSvc?.stats ? Math.max(0, Number(ideasSvc.stats()?.open || 0)) : 0;
      return json(res, 200, probedPayload(probed, {
        cwd: settings.cwd,
        agyExe: settings.agyExe,
        gatewayTotals,
        ideasOpenCount,
      }));
    })
    .jsonPost('/api/models/refresh', async ({ res, body }) => {
      const forceRestart = body.force !== false;
      clearUpstreamModelMetaCache();
      if (forceRestart) {
        await restartAllAgents();
      } else {
        bustModelCaches();
      }
      if (Array.isArray(settings.customProviders) && settings.customProviders.length) {
        await alignCustomProvidersWithUpstream(settings.customProviders, fetchProviderModels, {
          timeoutMs: 8000,
          forceRefresh: true,
          log,
        }).catch(() => {});
        saveSettings();
        bustModelCaches();
        syncKimiRuntimeConfig();
      }
      const probed = await probeActiveHarnessState({ forceModels: true });
      return json(res, 200, probedPayload(probed, { ok: true }));
    }, { silentBody: true })
    .jsonPost('/api/harness', async ({ res, body }) => {
      let changed = false;
      settings.harness = 'agy';
      if (body.agyExe !== undefined) {
        const v = String(body.agyExe || '').trim() || defaultAgyExe();
        if (v !== settings.agyExe) { settings.agyExe = v; changed = true; }
      }
      if (body.kimiExe !== undefined) {
        const v = String(body.kimiExe || '').trim() || defaultKimiExe();
        if (v !== settings.kimiExe) { settings.kimiExe = v; changed = true; }
      }
      saveSettings();
      try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
      invalidateSkillsCache();
      bustWarmSessions();
      syncKimiRuntimeConfig();
      if (changed || body.forceRestart !== false) {
        await restartAllAgents();
      }
      const probed = await probeActiveHarnessState({ forceModels: true });
      return json(res, 200, probedPayload(probed, { ok: true, settings: buildPublicSettingsWithShare() }));
    }, { silentBody: true })
    .jsonGet('/api/settings', async ({ res }) => {
      return json(res, 200, { settings: buildPublicSettingsWithShare() });
    })
    .jsonPost('/api/settings', async ({ res, body }) => {
      let needAgentRestart = false;

      if (body.cwd !== undefined) {
        const nextCwd = path.resolve(String(body.cwd));
        if (!validCwd(nextCwd)) return json(res, 400, { error: '工作目录不存在: ' + nextCwd });
        if (nextCwd !== settings.cwd) { settings.cwd = nextCwd; needAgentRestart = true; }
      }
      if (body.agyExe !== undefined && String(body.agyExe) !== settings.agyExe) {
        settings.agyExe = String(body.agyExe).trim() || defaultAgyExe();
        needAgentRestart = true;
      }
      if (body.kimiExe !== undefined && String(body.kimiExe) !== settings.kimiExe) {
        settings.kimiExe = String(body.kimiExe).trim() || defaultKimiExe();
        needAgentRestart = true;
        try { syncKimiRuntimeConfig?.(); } catch { /* ignore */ }
      }
      if (body.proxy !== undefined && String(body.proxy) !== settings.proxy) {
        settings.proxy = String(body.proxy).trim();
        needAgentRestart = true;
      }
      if (body.proxyScope !== undefined) {
        const nextScope = body.proxyScope === 'all' ? 'all' : 'overseas-only';
        if (nextScope !== settings.proxyScope) { settings.proxyScope = nextScope; needAgentRestart = true; }
      }
      if (body.defaultModel !== undefined) settings.defaultModel = body.defaultModel || null;
      if (body.defaultPermissionMode !== undefined) {
        const rawPm = String(body.defaultPermissionMode || 'default').trim().toLowerCase();
        settings.defaultPermissionMode = ['default', 'accept-edits', 'auto'].includes(rawPm) ? rawPm : 'default';
      }
      if (body.defaultThinking !== undefined) settings.defaultThinking = body.defaultThinking || null;
      if (body.subagentModel !== undefined) settings.subagentModel = String(body.subagentModel || '').trim();
      if (body.subagentThinking !== undefined) {
        const st = String(body.subagentThinking || '').trim().toLowerCase();
        settings.subagentThinking = isValidEffortName(st) ? st : '';
      }
      if (body.disabledModules !== undefined) {
        settings.disabledModules = normalizeDisabledModules(body.disabledModules);
        if (process.env.AGY_ACP_ISOLATED !== '1') {
          try { syncExternalPluginHooks({ DATA_DIR, settings, writeFileAtomicSync, log }); } catch { /* ignore */ }
        }
      }
      if (body.workspacePrefs && typeof body.workspacePrefs === 'object' && !Array.isArray(body.workspacePrefs)) {
        settings.workspacePrefs = normalizeWorkspacePrefs(body.workspacePrefs);
        bustWarmSessions();
      }
      if (body.defaultPlanMode !== undefined) settings.defaultPlanMode = Boolean(body.defaultPlanMode);
      if (body.autoSessionTitle !== undefined) settings.autoSessionTitle = Boolean(body.autoSessionTitle);
      if (typeof body.crossSessionEnabled === 'boolean' && body.crossSessionEnabled !== settings.crossSessionEnabled) {
        settings.crossSessionEnabled = body.crossSessionEnabled;
        needAgentRestart = true;
      }
      if (body.autoResumeOnRestart !== undefined) settings.autoResumeOnRestart = Boolean(body.autoResumeOnRestart);
      if (body.translateThinking !== undefined) settings.translateThinking = Boolean(body.translateThinking);
      if (body.translateEngine !== undefined) settings.translateEngine = body.translateEngine === 'argos' ? 'argos' : 'hunyuan';
      if (body.translateTargetLang !== undefined) settings.translateTargetLang = normalizeTranslateTargetLang(body.translateTargetLang);
      if (body.browser && typeof body.browser === 'object') {
        const prevHeadless = settings.browser?.headless !== false;
        const prevPort = getBrowserCdpPort();
        settings.browser = { ...settings.browser, ...body.browser };
        if (prevHeadless !== (settings.browser?.headless !== false) || prevPort !== getBrowserCdpPort()) {
          stopAllScreencasts(true).catch(() => {});
          needAgentRestart = true;
        }
      }
      if (body.account && typeof body.account === 'object') {
        const nextAcc = {
          ...DEFAULT_SETTINGS.account,
          ...(settings.account || {}),
          ...(body.account.name !== undefined ? { name: String(body.account.name || '').trim() || '用户' } : {}),
          ...(body.account.email !== undefined ? { email: String(body.account.email || '').trim(), loggedOut: false } : {}),
          ...(body.account.plan !== undefined ? { plan: String(body.account.plan || '').trim() || 'Google AI Pro' } : {}),
          ...(body.account.planUrl !== undefined ? { planUrl: String(body.account.planUrl || '').trim() || 'https://one.google.com/about/google-ai-plans/' } : {}),
          ...(body.account.loggedOut !== undefined ? { loggedOut: Boolean(body.account.loggedOut) } : {}),
        };
        if (body.account.avatar !== undefined) {
          const av = String(body.account.avatar || '');
          if (av === '' || (av.startsWith('data:image/') && av.length <= 500000)) {
            nextAcc.avatar = av;
          }
        }
        settings.account = nextAcc;
      }
      if (Array.isArray(body.workspaces)) {
        const prevKeys = new Set((settings.workspaces || []).map((w) => path.resolve(String(w || '')).toLowerCase()));
        const uniq = [];
        const seenW = new Set();
        for (const rawW of body.workspaces) {
          const pW = path.resolve(String(rawW || '').trim());
          if (!pW || seenW.has(pW.toLowerCase()) || !validCwd(pW)) continue;
          seenW.add(pW.toLowerCase());
          uniq.push(pW);
          if (!prevKeys.has(pW.toLowerCase())) ensureWorkspaceAgentsMd(pW, { log });
        }
        settings.workspaces = uniq;
      }
      if (body.workspaceNames && typeof body.workspaceNames === 'object' && !Array.isArray(body.workspaceNames)) {
        const cleanNames = {};
        for (const [k, v] of Object.entries(body.workspaceNames)) {
          const ck = String(k || '').trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
          const cv = String(v || '').trim();
          if (ck && cv) cleanNames[ck] = cv.slice(0, 80);
        }
        settings.workspaceNames = cleanNames;
      }
      if (Array.isArray(body.hiddenWorkspaces)) {
        settings.hiddenWorkspaces = [...new Set(
          body.hiddenWorkspaces
            .map((x) => String(x || '').trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase())
            .filter(Boolean)
        )];
      }
      if (Array.isArray(body.archivedWorkspaces)) {
        const seenArch = new Set();
        const nextArch = [];
        for (const item of body.archivedWorkspaces) {
          const rawCwd = typeof item === 'string' ? item : item?.cwd;
          const clean = String(rawCwd || '').trim();
          const key = clean.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
          if (!clean || !key || seenArch.has(key)) continue;
          seenArch.add(key);
          const archivedAt = typeof item === 'object' && item?.archivedAt ? String(item.archivedAt).trim() : '';
          nextArch.push({ cwd: clean, archivedAt: archivedAt || new Date().toISOString() });
        }
        settings.archivedWorkspaces = nextArch;
      }
      if (Array.isArray(body.hiddenSkills) || Array.isArray(body.disabledSkills)) {
        const nextDisabled = Array.isArray(body.disabledSkills)
          ? body.disabledSkills.map((x) => String(x || '').trim()).filter(Boolean)
          : (settings.disabledSkills || []);
        if (Array.isArray(body.hiddenSkills)) nextDisabled.push(...body.hiddenSkills.map((x) => String(x || '').trim()).filter(Boolean));
        settings.disabledSkills = [...new Set(nextDisabled)];
      }
      settings.hiddenSkills = [];
      if (Array.isArray(body.starredModels)) settings.starredModels = body.starredModels.map(String);
      if (Array.isArray(body.mcpServers)) {
        const SENSITIVE_ENV_RE = /KEY|TOKEN|SECRET|PASS|AUTH|CRED|COOKIE/i;
        const oldList = Array.isArray(settings.mcpServers) ? settings.mcpServers : [];
        const unmaskPairs = (pairs, oldPairs) => pairs.map((e) => {
          if (!e || typeof e !== 'object') return e;
          const val = String(e.value || '');
          if (SENSITIVE_ENV_RE.test(String(e.name || '')) && val.startsWith('••••')) {
            const prev = oldPairs.find((oe) => oe && oe.name === e.name);
            return { ...e, value: prev?.value || '' };
          }
          return e;
        });
        settings.mcpServers = body.mcpServers.map((nm) => {
          if (!nm || typeof nm !== 'object') return nm;
          const oldM = oldList.find((o) => o && ((nm.id && o.id === nm.id) || (nm.name && o.name === nm.name)));
          const next = { ...nm };
          if (Array.isArray(nm.env)) {
            next.env = unmaskPairs(nm.env, Array.isArray(oldM?.env) ? oldM.env : []);
          }
          if (Array.isArray(nm.headers)) {
            next.headers = unmaskPairs(nm.headers, Array.isArray(oldM?.headers) ? oldM.headers : []);
          }
          return next;
        });
        needAgentRestart = true;
      }
      let danglingModelRefs = [];
      let prevCustomProvidersRef = null;
      if (Array.isArray(body.customProviders)) {
        const prevCustomProviders = Array.isArray(settings.customProviders) ? settings.customProviders.slice() : [];
        prevCustomProvidersRef = prevCustomProviders;
        // Preserve existing apiKey only when masked placeholder is returned for the same origin; allow explicit '' to clear
        settings.customProviders = body.customProviders.filter((np) => np && typeof np === 'object').map((np) => {
          const old = prevCustomProviders.find((o) => o.id === np.id);
          const nextBaseUrl = String(np.baseUrl || '').trim().replace(/\/+$/, '');
          let key = '';
          if (np.apiKey !== undefined && np.apiKey !== null) {
            const rawKey = String(np.apiKey);
            if (rawKey.startsWith('••••')) {
              key = (old && sameUrlOrigin(nextBaseUrl, old.baseUrl)) ? (old.apiKey || '') : '';
            } else {
              key = rawKey.trim();
            }
          } else {
            key = (old && sameUrlOrigin(nextBaseUrl, old.baseUrl)) ? (old.apiKey || '') : '';
          }
          const cleanModels = Array.isArray(np.models)
            ? np.models.map((m) => {
              if (typeof m === 'string') return { id: m, model: m, maxContextSize: 0, displayName: '' };
              const mid = String(m.model || m.id || '').trim();
              const rawCtx = Number(m.maxContextSize || 0);
              const ctxSize = Number.isFinite(rawCtx) && rawCtx > 0 ? Math.round(rawCtx) : 0;
              const dname = String(m.displayName || m.name || '').trim();
              const explicit = sanitizeEfforts(m.supportEfforts);
              const defEff = m.defaultEffort && isValidEffortName(String(m.defaultEffort).toLowerCase())
                ? String(m.defaultEffort).toLowerCase()
                : '';
              const upstreamEfforts = sanitizeEfforts(m.upstreamEfforts);
              const thinkingType = ['only', 'optional'].includes(m.thinkingType) ? m.thinkingType : '';
              const upstreamDef = isValidEffortName(String(m.upstreamDefaultEffort || '').toLowerCase())
                ? String(m.upstreamDefaultEffort).toLowerCase()
                : '';
              // 自定义档位映射表：界面档位 → 上游档位字符串 / 参数对象（null 表示不发思考参数）
              const cleanEffortMap = (() => {
                if (!m.effortMap || typeof m.effortMap !== 'object' || Array.isArray(m.effortMap)) return null;
                const out = {};
                for (const [k, v] of Object.entries(m.effortMap)) {
                  const nk = normalizeEffortName(k);
                  if (!nk) continue;
                  if (v === null) out[nk] = null;
                  else if (typeof v === 'string' && v.trim()) out[nk] = v.trim();
                  else if (v && typeof v === 'object' && !Array.isArray(v)) out[nk] = v;
                }
                return Object.keys(out).length ? out : null;
              })();
              const cleanEffortBudgets = (() => {
                if (!m.effortBudgets || typeof m.effortBudgets !== 'object' || Array.isArray(m.effortBudgets)) return null;
                const out = {};
                for (const [k, v] of Object.entries(m.effortBudgets)) {
                  const nk = normalizeEffortName(k);
                  const num = Number(v);
                  if (nk && Number.isFinite(num) && num >= 256 && num <= 128000) out[nk] = Math.round(num);
                }
                return Object.keys(out).length ? out : null;
              })();
              return {
                id: mid,
                model: mid,
                maxContextSize: ctxSize,
                displayName: dname,
                ...(explicit !== null ? { supportEfforts: explicit } : {}),
                ...(defEff ? { defaultEffort: defEff } : {}),
                effortsSource: m.effortsSource === 'manual' ? 'manual' : 'auto',
                ...(cleanEffortMap ? { effortMap: cleanEffortMap } : {}),
                ...(cleanEffortBudgets ? { effortBudgets: cleanEffortBudgets } : {}),
                ...(upstreamEfforts?.length ? { upstreamEfforts } : {}),
                ...(thinkingType ? { thinkingType } : {}),
                ...(upstreamDef ? { upstreamDefaultEffort: upstreamDef } : {}),
                ...(typeof m.supportsReasoning === 'boolean' ? { supportsReasoning: m.supportsReasoning } : {}),
                ...(Number(m.maxOutputTokens) > 0 ? { maxOutputTokens: Math.round(Number(m.maxOutputTokens)) } : {}),
                ...(typeof m.supportsImageIn === 'boolean' ? { supportsImageIn: m.supportsImageIn } : {}),
                ...(typeof m.supportsVideoIn === 'boolean' ? { supportsVideoIn: m.supportsVideoIn } : {}),
                ...(typeof m.supportsDynamicTools === 'boolean' ? { supportsDynamicTools: m.supportsDynamicTools } : {}),
                ...(m.metaSource === 'upstream' ? { metaSource: 'upstream' } : {}),
                ...(Number(m.metaSyncedAt) > 0 ? { metaSyncedAt: Number(m.metaSyncedAt) } : {}),
              };
            }).filter((m) => m.model)
            : [];
          const cleanHeaders = (() => {
            const rawHdrs = (np.headers && typeof np.headers === 'object' && !Array.isArray(np.headers))
              ? np.headers
              : (old?.headers && typeof old.headers === 'object' && !Array.isArray(old.headers) ? old.headers : null);
            if (!rawHdrs) return null;
            const out = {};
            for (const [hk, hv] of Object.entries(rawHdrs)) {
              const k = String(hk || '').trim();
              if (!k || hv === undefined || hv === null) continue;
              const strVal = String(hv);
              // 前端原样回传脱敏占位值时保留原保存的明文请求头，防止改别的配置字段时清空令牌
              out[k] = strVal.startsWith('••••') && old?.headers && Object.prototype.hasOwnProperty.call(old.headers, k)
                ? String(old.headers[k])
                : strVal;
            }
            return Object.keys(out).length ? out : null;
          })();
          return {
            id: String(np.id || '').trim(),
            name: String(np.name || np.id || '').trim(),
            type: String(np.type || 'openai'),
            baseUrl: String(np.baseUrl || '').trim().replace(/\/+$/, ''),
            apiKey: key,
            ...(cleanHeaders ? { headers: cleanHeaders } : {}),
            models: cleanModels,
          };
        }).filter((p) => p.id && p.baseUrl);
      }
      if (body.gitee && typeof body.gitee === 'object') {
        const cur = settings.gitee || { token: '', baseUrl: 'https://gitee.com', username: '', name: '', avatarUrl: '', lastVerifiedAt: 0 };
        const rawTok = body.gitee.token !== undefined ? String(body.gitee.token || '').trim() : undefined;
        const nextTok = rawTok === undefined
          ? cur.token
          : (rawTok.startsWith('••••') ? cur.token : rawTok);
        const nextBase = body.gitee.baseUrl !== undefined
          ? normalizeGiteeBaseUrl(body.gitee.baseUrl)
          : normalizeGiteeBaseUrl(cur.baseUrl);
        if (!nextTok) {
          settings.gitee = { token: '', baseUrl: nextBase, username: '', name: '', avatarUrl: '', lastVerifiedAt: 0 };
        } else {
          const tokenChanged = nextTok !== cur.token || nextBase !== cur.baseUrl;
          settings.gitee = {
            token: nextTok,
            baseUrl: nextBase,
            username: tokenChanged ? '' : String(cur.username || ''),
            name: tokenChanged ? '' : String(cur.name || ''),
            avatarUrl: tokenChanged ? '' : String(cur.avatarUrl || ''),
            lastVerifiedAt: tokenChanged ? 0 : Number(cur.lastVerifiedAt || 0),
          };
        }
      }

      if (Array.isArray(body.customProviders) && prevCustomProvidersRef) {
        const nextProvIds = new Set((settings.customProviders || []).map((x) => String(x?.id || '')).filter(Boolean));
        const removedProvIds = prevCustomProvidersRef
          .map((x) => String(x?.id || ''))
          .filter((id) => id && !nextProvIds.has(id));
        if (removedProvIds.length) {
          const removedSet = new Set(removedProvIds);
          for (const field of ['defaultModel', 'subagentModel']) {
            const val = String(settings[field] || '').trim();
            if (!val.startsWith('custom:')) continue;
            const provId = val.split(':')[1] || '';
            if (provId && removedSet.has(provId)) {
              danglingModelRefs.push({ field, model: val, providerId: provId });
            }
          }
          if (danglingModelRefs.length) {
            log('[providers:dangling-refs]', JSON.stringify(danglingModelRefs));
          }
        }
      }
      const savedOk = saveSettings(); if (savedOk === false) return json(res, 503, { ok: false, error: '配置保存失败（配置文件可能处于只读保护状态），请检查磁盘或重启后再试' });
      try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
      invalidateSkillsCache();
      syncKimiRuntimeConfig();
      bustWarmSessions();
      if (Array.isArray(body.customProviders)) {
        for (const prov of (settings.customProviders || []).slice(0, 3)) {
          if (prov?.baseUrl) prewarmUpstream(prov.baseUrl).catch(() => {});
        }
        // 上游模型元数据对齐放在落盘返回之后异步执行，绝不阻塞保存设置响应（避免不可达供应商拖慢 N×8s）
        if ((settings.customProviders || []).length > 0) {
          const snapshotBefore = JSON.stringify(settings.customProviders);
          alignCustomProvidersWithUpstream(settings.customProviders, fetchProviderModels, {
            timeoutMs: 8000,
            log,
          }).then(() => {
            if (JSON.stringify(settings.customProviders) !== snapshotBefore) {
              saveSettings();
              bustModelCaches();
              syncKimiRuntimeConfig();
              bustWarmSessions();
            }
          }).catch((e) => log('[providers:align] async sync failed:', e?.message || e));
        }
      }
      if (needAgentRestart) await restartAllAgents();

      return json(res, 200, {
        ok: true,
        settings: buildPublicSettingsWithShare(),
        restartedAgents: needAgentRestart,
        ...(danglingModelRefs.length ? { danglingModelRefs } : {}),
      });
    })
    .jsonPost('/api/gitee/verify', async ({ res, body: b }) => {
      let token = String(b.token || '').trim();
      const baseUrl = normalizeGiteeBaseUrl(b.baseUrl || settings.gitee?.baseUrl);
      if (token.startsWith('••••')) {
        const savedBase = normalizeGiteeBaseUrl(settings.gitee?.baseUrl);
        token = sameUrlOrigin(baseUrl, savedBase) ? String(settings.gitee?.token || '').trim() : '';
      }
      const r = await verifyGiteeToken({ token, baseUrl });
      if (!r.ok) return json(res, r.status || 400, { ok: false, error: r.error || '验证失败' });
      settings.gitee = {
        token,
        baseUrl: r.baseUrl,
        username: r.user.login,
        name: r.user.name,
        avatarUrl: r.user.avatarUrl,
        lastVerifiedAt: Date.now(),
      };
      saveSettings();
      try {
        const syncSvc = get?.('giteeSync');
        syncSvc?.rescheduleTimers?.();
        syncSvc?.syncNow?.({ reason: 'gitee-verify' }).catch(() => {});
      } catch { /* ignore */ }
      return json(res, 200, { ok: true, user: r.user, settings: publicSettings() });
    })
    .jsonPost('/api/providers/models', handleProviderModelsRequest)
    .post('/api/translate', async ({ req, res }) => {
      if (!isModuleEnabled(settings, 'translate')) {
        return json(res, 403, { ok: false, error: '离线思考翻译扩展已在选配中心关闭' });
      }
      const isPeerHop = Boolean(req.headers['x-agy-translate-hop'] || req.headers['x-agy-translate-token']);
      if (isPeerHop && !translateService?.verifyTranslateShareToken?.(req)) {
        return json(res, 403, { ok: false, error: '共享口令无效或对方未开启翻译共享' });
      }
      const b = await readBody(req);
      const text = String(b.text || '').trim().slice(0, 24000);
      const rawTo = String(b.to || b.targetLang || '').trim().slice(0, 24);
      const normTo = rawTo ? normalizeTranslateTargetLang(rawTo) : 'zh-CN';
      const targetLang = normTo === 'auto' ? '' : normTo;
      if (!text) return json(res, 200, { ok: true, translated: '', targetLang: targetLang || 'zh-CN' });
      if (!targetLang) return json(res, 200, { ok: false, error: '不支持的目标语言，仅支持 zh-CN / en / ja / ko / fr / es / hi / id / ar' });
      // 跨设备共享请求仅调用本机混元，禁止再次转发形成循环；本机请求按配置自动使用本机或台式机共享混元。
      const reqEngine = isPeerHop ? 'hunyuan' : settings.translateEngine;
      if (reqEngine === 'argos' && targetLang !== 'zh-CN') {
        return json(res, 200, { ok: false, error: 'Argos 离线引擎仅支持译为中文，请切换为混元 HY 以支持多语种翻译' });
      }
      const local = await localTranslate(text, reqEngine, {
        ignoreThinkingToggle: true,
        localOnly: isPeerHop,
        targetLang,
        priority: 'high',
      });
      if (!local) {
        const reason = translateService?.getUnavailableReason?.(targetLang, reqEngine)
          || `本地翻译不可用（${reqEngine === 'argos' ? 'Argos' : '混元 HY'}）`;
        return json(res, 200, { ok: false, error: reason });
      }
      return json(res, 200, { ok: true, targetLang, ...local });
    })
    .jsonPost('/api/agents/restart', async ({ res }) => {
      await restartAllAgents();
      try {
        const a = await getAgent(settings.cwd);
        const caps = await ensureCaps(a);
        return json(res, 200, { ok: true, models: caps.models.length });
      } catch (e) {
        return json(res, 200, { ok: false, error: e.message });
      }
    }, { parseBody: false })
    .jsonGet('/api/token-usage', async ({ res, url }) => {
      const hasRangeParams = url.searchParams.has('start') || url.searchParams.has('end') || url.searchParams.has('workspace');
      if (!hasRangeParams) {
        return json(res, 200, { ok: true, gateway: buildGatewayUsageStats(), fetchedAt: Date.now() });
      }
      const range = buildTokenUsageRange(
        url.searchParams.get('start') || '',
        url.searchParams.get('end') || '',
        { workspace: url.searchParams.get('workspace') || '' },
      );
      if (!range) return json(res, 400, { error: '请选择有效的起止日期，开始日期不能晚于结束日期' });
      return json(res, 200, { ok: true, ...range });
    })
    .jsonPost('/api/admin/restart', async ({ res }) => {
      if (typeof triggerGracefulRestart !== 'function') {
        return json(res, 503, { ok: false, error: '当前运行模式不支持应用内重启' });
      }
      const simulated = process.env.AGY_ACP_ISOLATED === '1';
      log('[admin:restart] HTTP POST received, pid=', process.pid, 'simulated=', simulated);
      const accepted = simulated ? true : Boolean(triggerGracefulRestart({ reason: 'user-api' }));
      if (!accepted) log('[admin:restart] already restarting in progress, frontend will poll bootId');
      return json(res, 200, { ok: true, restarting: true, alreadyInProgress: !accepted, simulated, pid: process.pid });
    }, { parseBody: false })
    .jsonPost('/api/btw', async ({ req, res, body: b }) => {
      const question = String(b?.question || '').trim();
      if (!question) return json(res, 400, { ok: false, error: '请输入要快问的问题' });
      const sessionId = String(b?.sessionId || '').trim();
      const harness = String(b?.harness || '').trim();
      const model = String(b?.model || '').trim();
      const effort = String(b?.effort || '').trim();
      const cwd = String(b?.cwd || '').trim();

      let resolved = null;
      try {
        resolved = btwSvc.resolveBtwHarness({ sessionId, requestedModel: model, requestedHarness: harness });
      } catch (e) {
        return json(res, Number(e?.statusCode) || 400, { ok: false, error: e?.message || '旁路模型与当前对话内核不匹配', code: e?.code || 'BTW_HARNESS_MISMATCH' });
      }
      const targetModel = resolved.targetModel;
      if (resolved.harness === 'agy' && isLoggedOut()) {
        return json(res, 400, { ok: false, error: '当前已退出反重力账号，请先登录或切换 Kimi Code 第三方模型会话' });
      }

      const wantStream = b?.stream !== false && /text\/event-stream/i.test(String(req.headers.accept || ''));
      if (!wantStream) {
        try {
          const result = await btwSvc.askSideQuestion({ sessionId, harness: resolved.harness, cwd, question, model: targetModel, effort });
          return json(res, 200, result);
        } catch (e) {
          return json(res, Number(e?.statusCode) || 500, { ok: false, error: e?.message || '旁路失败' });
        }
      }

      const btwId = 'btw_' + crypto.randomUUID().slice(0, 8);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      const sendSse = (obj) => {
        if (res.writableEnded || res.destroyed) return;
        try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* ignore */ }
      };
      sendSse({ t: 'start', btwId, question, model: targetModel, harness: resolved.harness, ts: Date.now() });

      const ac = new AbortController();
      const onClose = () => { ac.abort(); };
      req.on('close', onClose);

      try {
        const result = await btwSvc.askSideQuestion({
          sessionId,
          harness: resolved.harness,
          cwd,
          question,
          model: targetModel,
          effort,
          btwId,
          signal: ac.signal,
          onChunk: (delta) => {
            if (!delta || ac.signal.aborted) return;
            sendSse({ t: 'chunk', btwId, text: delta });
          },
        });
        sendSse({
          t: 'done',
          btwId,
          text: String(result?.text || '').trim(),
          model: result?.model || targetModel,
          harness: result?.harness || resolved.harness,
          usedNativeFork: Boolean(result?.usedNativeFork),
          elapsedMs: Number(result?.elapsedMs || 0),
          cancelled: Boolean(result?.cancelled || ac.signal.aborted),
          ...(result?.usage ? { usage: result.usage } : {}),
        });
      } catch (e) {
        sendSse({ t: 'error', btwId, error: e?.message || '旁路失败' });
      } finally {
        req.off?.('close', onClose);
        if (!res.writableEnded) res.end();
      }
      return true;
    }, { silentBody: true })
    .jsonPost('/api/btw/cancel', async ({ res, body: b }) => {
      const cancelled = btwSvc.cancelBtw(b?.btwId || '');
      return json(res, 200, { ok: true, cancelled });
    }, { silentBody: true })
    .jsonGet('/api/hooks', async ({ res, url }) => {
      return json(res, 200, hooksSidecarsSvc.listHooks(url.searchParams.get('cwd') || ''));
    })
    .jsonGet('/api/sidecars', async ({ res }) => {
      return json(res, 200, hooksSidecarsSvc.listSidecars());
    })
    .jsonPost('/api/hooks/save', ({ res, body: b }) => {
      const scope = b?.scope === 'workspace' ? 'workspace' : 'global';
      const r = hooksSidecarsSvc.saveHook({ scope, cwd: b?.cwd || '', name: b?.name || '', prevName: b?.prevName || '', enabled: b?.enabled !== false, handlers: Array.isArray(b?.handlers) ? b.handlers : [] });
      return json(res, r.ok ? 200 : (r.status || 400), r);
    }, { silentBody: true })
    .jsonPost('/api/hooks/toggle', ({ res, body: b }) => {
      const scope = b?.scope === 'workspace' ? 'workspace' : 'global';
      const r = hooksSidecarsSvc.toggleHook({ scope, cwd: b?.cwd || '', name: b?.name || '', enabled: Boolean(b?.enabled) });
      return json(res, r.ok ? 200 : (r.status || 400), r);
    }, { silentBody: true })
    .jsonPost('/api/hooks/delete', ({ res, body: b }) => {
      const scope = b?.scope === 'workspace' ? 'workspace' : 'global';
      const r = hooksSidecarsSvc.deleteHook({ scope, cwd: b?.cwd || '', name: b?.name || '' });
      return json(res, r.ok ? 200 : (r.status || 400), r);
    }, { silentBody: true })
    .jsonPost('/api/sidecars/save', ({ res, body: b }) => {
      const r = hooksSidecarsSvc.saveSidecar({ id: b?.id || '', kind: b?.kind === 'command' ? 'command' : 'schedule', displayName: b?.displayName || '', description: b?.description || '', cron: b?.cron || '', timezone: b?.timezone || 'Asia/Shanghai', prompt: b?.prompt || '', command: b?.command || '', args: b?.args ?? [], restartPolicy: b?.restartPolicy || 'always' });
      return json(res, r.ok ? 200 : (r.status || 400), r);
    }, { silentBody: true })
    .jsonPost('/api/sidecars/delete', ({ res, body: b }) => {
      const r = hooksSidecarsSvc.deleteSidecar(b?.id || '');
      return json(res, r.ok ? 200 : (r.status || 400), r);
    }, { silentBody: true });

  registerAdminPluginRoutes(router, {
    DATA_DIR,
    settings,
    saveSettings,
    log,
    get,
    extensionRegistry,
    resolveAllowedWorkspaceCwd,
    scanSkills,
    skillRoots,
    invalidateSkillsCache,
    buildModulesPayload,
    buildPublicSettingsWithShare,
  });
  registerAdminAuthQuotaRoutes(router, {
    DEFAULT_SETTINGS,
    defaultAgyExe,
    settings,
    saveSettings,
    publicSettings,
    formatAcpModels,
    resolveEffectiveAcpModels,
    log,
    detectAgyExeAvailable,
    normalizeGoogleAccounts,
    bustModelCaches,
    bustWarmSessions,
    restartAllAgents,
    clearAgyLocalCredentials,
    syncAgyTokenStores,
    detectGoogleAiEmail,
    agents,
    getAgent,
    pendingAgyCliLogins,
    fetchGoogleQuota,
    fetchCustomProvidersQuota,
    rawHttpJson,
    openUpstreamStream,
    resolveEffectiveProxyUrl,
    emptyUsageBucket,
    buildGatewayUsageStats,
  });

  return {
    handleAdminRoute: router.handle,
  };
}
