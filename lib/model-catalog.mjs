import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  sanitizeEfforts as sanitizeEffortNames,
  isValidEffortName,
  resolveModelEffortSupport,
} from './effort-policy.mjs';

const SHARED_CATALOG_URL = new URL('../public/shared/00-format-catalog.js', import.meta.url);
const sharedCatalogCtx = vm.createContext({ globalThis: {} });
vm.runInContext(fs.readFileSync(SHARED_CATALOG_URL, 'utf8'), sharedCatalogCtx, { filename: '00-format-catalog.js' });
const sharedCatalog = sharedCatalogCtx.globalThis.AgyCore.catalog;
export const EFFORT_SUFFIX_RE = sharedCatalog.EFFORT_SUFFIX_RE;
export const stripEffortSuffix = (val) => sharedCatalog.stripEffortSuffix(val);

const MODE_DISPLAY_MAP = {
  default: '绝对安全',
  'accept-edits': '半自动',
  acceptedits: '半自动',
  yolo: '半自动',
  auto: '全自动',
  'full-auto': '全自动',
  plan: '计划模式',
};

const HARNESS_MODE_DISPLAY_MAP = {
  kimi: {
    default: '绝对安全',
    yolo: '半自动',
    auto: '全自动',
    plan: '计划模式',
  },
};

export function isPlanMode(modeId) {
  return String(modeId || '').trim().toLowerCase() === 'plan';
}

export function isAutoApproveMode(modeId) {
  const low = String(modeId || '').trim().toLowerCase();
  return low === 'auto'
    || low === 'full-auto'
    || low === 'bypasspermissions'
    || low === 'bypass-permissions'
    || low === 'agent-full-access'
    || low === 'full-access';
}

export function isAcceptEditsMode(modeId) {
  const low = String(modeId || '').trim().toLowerCase();
  return low === 'accept-edits'
    || low === 'acceptedits'
    || low === 'yolo';
}

export function formatAcpModes(modes, harness = '') {
  const list = Array.isArray(modes) && modes.length
    ? modes
    : [
        { id: 'default', name: '绝对安全' },
        { id: 'accept-edits', name: '半自动' },
        { id: 'auto', name: '全自动' },
        { id: 'plan', name: '计划模式' },
      ];
  const harnessMap = HARNESS_MODE_DISPLAY_MAP[String(harness || '').trim().toLowerCase()] || null;
  return list.map((m) => {
    const id = String(m.id || '').trim();
    const key = id.toLowerCase();
    const mapped = (harnessMap && harnessMap[key]) || MODE_DISPLAY_MAP[key];
    return { ...m, id, name: mapped || m.name || id };
  });
}

const inferKnownNativeMaxContext = (modelId, isCustom = false) => sharedCatalog.inferKnownNativeMaxContext(modelId, Boolean(isCustom));
const getConfiguredCustomLimit = (modelId, customProviders = []) => sharedCatalog.getConfiguredCustomLimit(modelId, customProviders);

export function resolveModelMaxContext(modelId, explicitLimit, customProviders = []) {
  const id = String(modelId || '');
  const isCustom = id.startsWith('custom:');
  const knownNative = inferKnownNativeMaxContext(id, isCustom);
  if (isCustom) {
    const cfgLimit = getConfiguredCustomLimit(id, customProviders);
    // 用户显式配置的上限优先：否则上下文圆环分母会显示成原生上限，与实际压缩线不一致
    if (cfgLimit > 0) return cfgLimit;
  }
  const exp = Number(explicitLimit);
  if (Number.isFinite(exp) && exp > 0) return exp;
  return knownNative || 200000;
}

// 自动压缩触发线：
// - 用户显式设定 autoCompactTokens 时，按模型窗口自动预留 24k~32k 安全缓冲（极小窗口保留至少 50%），防止小窗口模型贴顶撞 400；
// - 留空（0，跟随模型上限）时自动预留输出与工具缓冲空间（85% 与 留 24k 取更保守值），防长回合撞 400。
export function resolveModelCompactLimit(modelId, explicitLimit, customProviders = [], autoCompactTokens = 0) {
  const maxCtx = resolveModelMaxContext(modelId, explicitLimit, customProviders);
  if (maxCtx <= 0) return 0;
  const userLimit = Math.round(Number(autoCompactTokens) || 0);
  if (userLimit > 0) {
    const clampedUser = Math.max(Math.min(10000, Math.floor(maxCtx * 0.5)), userLimit);
    const userReserve = Math.min(32000, Math.max(24000, Math.round(maxCtx * 0.1)));
    const userCap = Math.max(Math.floor(maxCtx * 0.5), maxCtx - userReserve);
    return Math.min(clampedUser, userCap);
  }
  return Math.max(Math.floor(maxCtx * 0.5), Math.min(Math.floor(maxCtx * 0.85), maxCtx - 24000));
}

export function formatAcpModels(models, opts = {}) {
  const defaultHarness = String(opts?.harness || 'agy').trim() || 'agy';
  const defaultProvider = defaultHarness === 'agy' ? 'antigravity' : defaultHarness;
  const harnessProviderNames = {
    kimi: 'Kimi Code',
  };
  const defaultProviderName = opts?.providerName || harnessProviderNames[defaultHarness] || 'Antigravity';
  const harnessThoughtOptions = Array.isArray(opts?.thoughtOptions)
    ? (sanitizeEfforts(opts.thoughtOptions) || []).filter((x) => x !== 'default')
    : null;
  return (models || []).map((m) => {
    const id = String(m.modelId || m.id || '').trim();
    const harness = String(m.harness || defaultHarness);
    const provider = String(m.provider || defaultProvider);
    const providerName = String(m.providerName || defaultProviderName);
    const displayName = String(m.displayName || m.name || id);
    const name = String(m.name || displayName);
    const rawLimit = m.maxContextSize || m.contextWindow || m.contextLimit || m.inputTokenLimit;
    const maxContextSize = harness === 'agy'
      ? resolveModelMaxContext(id, rawLimit)
      : (Number.isFinite(Number(rawLimit)) && Number(rawLimit) > 0
        ? Number(rawLimit)
        : resolveModelMaxContext(id));
    let supportEfforts = Array.isArray(m.supportEfforts) && m.supportEfforts.length ? m.supportEfforts : null;
    let defaultEffort = m.defaultEffort || '';
    if (!supportEfforts && harnessThoughtOptions && harnessThoughtOptions.length) {
      supportEfforts = harnessThoughtOptions;
      defaultEffort = defaultEffort || String(opts?.defaultThought || '').trim().toLowerCase();
    }
    return {
      id,
      name,
      displayName,
      provider,
      providerName,
      harness,
      ...(supportEfforts && supportEfforts.length ? { supportEfforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      quotaInfo: m.quotaInfo || m.quota || null,
      maxContextSize,
    };
  }).filter((m) => m.id);
}

// 兼容旧调用方保留导出；运行时校验请统一使用 isValidEffortName（不再限定固定词表）
export const VALID_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function splitBareModelSlug(rawId) {
  const s = String(rawId || '').trim();
  if (!s) return { providerPrefix: '', bareBase: '', effort: '' };
  const slash = s.indexOf('/');
  const providerPrefix = slash > 0 ? s.slice(0, slash).trim().toLowerCase() : '';
  const tail = (slash > 0 ? s.slice(slash + 1) : s).trim();
  const m = tail.match(/^(.*)-(off|minimal|low|medium|high|xhigh|max)$/i);
  if (m && m[1]) {
    return { providerPrefix, bareBase: m[1].toLowerCase(), effort: m[2].toLowerCase() };
  }
  return { providerPrefix, bareBase: tail.toLowerCase(), effort: '' };
}

function normalizeGoogleCodenameBase(base) {
  const m = String(base || '').trim().toLowerCase().match(/^gemini-(?:\d+(?:\.\d+)?-)?(helium|hydrogen|neon|argon|carbon|lithium|boron|oxygen)$/);
  return m ? `gemini-${m[1]}` : '';
}

/**
 * Normalize a saved Antigravity model ID across versioned and unversioned Google codenames
 * (e.g. `gemini-helium-high` <-> `gemini-4-helium-high`) or legacy prefixed IDs.
 */
export function mapModelIdForHarness(targetModelId, availableModels = [], { preferredThought = '' } = {}) {
  const target = String(targetModelId || '').trim();
  const prefEff = String(preferredThought || '').trim().toLowerCase();
  const list = Array.isArray(availableModels) ? availableModels : [];
  if (!target || !list.length) {
    return { modelId: target, effort: prefEff, mapped: false, incompatible: false };
  }
  const candidates = list
    .map((m) => {
      const cid = String(m?.modelId || m?.id || '').trim();
      if (!cid) return null;
      const slug = splitBareModelSlug(cid);
      return { cid, ...slug, codenameBase: normalizeGoogleCodenameBase(slug.bareBase) };
    })
    .filter(Boolean);
  if (!candidates.length) {
    return { modelId: target, effort: prefEff, mapped: false, incompatible: false };
  }

  const exact = candidates.find((c) => c.cid === target);
  if (exact) {
    return { modelId: exact.cid, effort: prefEff || exact.effort, mapped: false, incompatible: false };
  }

  const parsed = splitBareModelSlug(target);
  const parsedCodename = normalizeGoogleCodenameBase(parsed.bareBase);
  const desiredEff = prefEff || parsed.effort;
  let sameBase = candidates.filter((c) => c.bareBase && c.bareBase === parsed.bareBase);
  if (!sameBase.length && parsedCodename) {
    sameBase = candidates.filter((c) => c.codenameBase && c.codenameBase === parsedCodename);
  }
  if (sameBase.length) {
    const score = (c) => {
      let sc = 0;
      if (desiredEff && c.effort === desiredEff) sc += 100;
      else if (!c.effort) sc += 60;
      else if (c.effort === 'high') sc += 30;
      if (c.providerPrefix === 'google-ai-plan' || c.providerPrefix === 'google-ai-ultra') sc += 10;
      return sc;
    };
    sameBase.sort((a, b) => score(b) - score(a));
    return {
      modelId: sameBase[0].cid,
      effort: desiredEff || sameBase[0].effort,
      mapped: sameBase[0].cid !== target,
      incompatible: false,
    };
  }

  return { modelId: '', effort: desiredEff, mapped: false, incompatible: true };
}

/**
 * 识别上游 ACP / 内核「模型不存在或不再可用」类报错（例如 agy 刷新可用模型列表后拒绝旧模型 ID）。
 */
export function isModelUnavailableError(errLike) {
  const msg = String(errLike?.message || errLike || '');
  return /unknown model id|unknown model key|model not found|model not supported|模型.*(?:不存在|不可用|不支持)/i.test(msg);
}

export const MODEL_REJECT_MAX_ATTEMPTS = 3;

/**
 * 模型绑定被拒后的错误提示：不自动切换其他模型，连续尝试 3 次失败后直接提示用户重新选择。
 */
export function formatModelRejectedError(requestedModel, attempts = MODEL_REJECT_MAX_ATTEMPTS, harness = 'agy') {
  const raw = String(requestedModel || '').trim() || '当前模型';
  const label = /^MODEL_PLACEHOLDER_/i.test(raw)
    ? '当前选择的模型'
    : humanizeAgyInternalModelError(raw);
  const n = Math.max(1, Number(attempts) || MODEL_REJECT_MAX_ATTEMPTS);
  const hName = String(harness || 'agy').trim() || 'agy';
  return `模型「${label}」被本机 ${hName} 内核拒绝，已连续尝试 ${n} 次仍未成功；请点底部模型选择器重新选择可用模型后重试。`;
}

/**
 * 内核一个可用模型都没报上来时的提示：此时不是「模型选错了」，而是本机内核没给出模型列表
 * （多半是尚未登录或内核版本变更），继续提示「重新选择模型」会误导用户。
 */
export function formatModelListEmptyError(harness = 'agy') {
  const name = String(harness || 'agy').trim() || 'agy';
  return `本机 ${name} 内核没有返回任何可用模型（通常是尚未登录或内核版本变更）；请先完成登录 / 刷新模型列表后重试。`;
}
/**
 * 将 agy 偶尔直接推到正文里的内部占位模型报错（MODEL_PLACEHOLDER_xxx / failed to construct executor）
 * 翻译成可理解的提示，并确保内部占位名不会泄漏到界面或会话记录。
 */
export function humanizeAgyInternalModelError(text) {
  const raw = String(text ?? '');
  if (!raw || !/MODEL_PLACEHOLDER_|failed to construct executor|unknown model key/i.test(raw)) return raw;
  const friendly = '当前选中的模型刚刚在本机 agy 内核里失效（模型列表已刷新或该模型暂不可用），请点底部模型选择器改选可用模型后重试。';
  const stripped = raw
    .replace(/⚠️?\s*failed to construct executor:\s*unknown model key\s*:?\s+MODEL_PLACEHOLDER_[A-Za-z0-9_]+(?::\s*model not found)?/gi, friendly)
    .replace(/failed to construct executor:\s*unknown model key\s*:?\s+MODEL_PLACEHOLDER_[A-Za-z0-9_]+(?::\s*model not found)?/gi, friendly)
    .replace(/unknown model key\s*:?\s+MODEL_PLACEHOLDER_[A-Za-z0-9_]+(?::\s*model not found)?/gi, friendly)
    .replace(/⚠️?\s*failed to construct executor:\s*plan model not specified[^\n]*/gi, '请先在底部模型选择器里选择模型后再发送。')
    .replace(/MODEL_PLACEHOLDER_[A-Za-z0-9_]+/gi, '内部模型编号');
  return stripped || friendly;
}

export function sanitizeEfforts(arr) {
  return sanitizeEffortNames(arr);
}

/**
 * 从上游 /models 返回的单条模型信息里提取官方自报的推理能力。
 * 例如 Kimi Code 会返回 think_efforts.valid_efforts = ["low","high","max"]、
 * reasoning.effort.valid = ["low","high","max"]、supports_thinking_type = "only"。
 */
export function extractUpstreamEffortMeta(item = {}) {
  const rawValid = item.think_efforts?.valid_efforts
    ?? item.reasoning?.effort?.valid
    ?? item.supported_reasoning_efforts
    ?? item.reasoning_efforts;
  const valid = Array.isArray(rawValid)
    ? sanitizeEfforts(rawValid)
    : null;
  const rawType = String(item.supports_thinking_type ?? item.reasoning?.type ?? '').trim().toLowerCase();
  const thinkingType = ['only', 'required', 'forced', 'always'].includes(rawType)
    ? 'only'
    : (['optional', 'toggle', 'switchable', 'auto', 'adaptive'].includes(rawType) ? 'optional' : '');
  const rawDef = String(item.think_efforts?.default_effort ?? item.reasoning?.effort?.default ?? '').trim().toLowerCase();
  const upstreamDefaultEffort = isValidEffortName(rawDef) ? rawDef : '';
  const hasReasoningParam = Array.isArray(item.supported_parameters) && item.supported_parameters.includes('reasoning');
  const supportsReasoning = typeof item.supports_reasoning === 'boolean'
    ? item.supports_reasoning
    : ((valid && valid.length) || hasReasoningParam ? true : undefined);
  return {
    ...(valid && valid.length ? { upstreamEfforts: valid } : {}),
    ...(thinkingType ? { thinkingType } : {}),
    ...(upstreamDefaultEffort ? { upstreamDefaultEffort } : {}),
    ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
  };
}

// 与前端共享 public/shared/00-format-catalog.js 唯一规则源
export function isForcedThinkingModel(modelId = '', modelMeta = null) {
  return sharedCatalog.isForcedThinkingModel(modelId, modelMeta);
}
export function canModelDisableThinking(model = '', modelMeta = null, protocol = 'openai', baseUrl = '') {
  return sharedCatalog.canModelDisableThinking(model, modelMeta, protocol, baseUrl);
}
export function inferModelEfforts(modelId, protocol = '', providerName = '', modelMeta = null, baseUrl = '') {
  const res = sharedCatalog.inferModelEfforts(modelId, protocol, providerName, modelMeta, baseUrl);
  return {
    ...res,
    supportEfforts: Array.from(res?.supportEfforts || []),
  };
}

export function isDeepSeekReasoningModel(modelId = '') {
  return /deepseek-reasoner|deepseek-r1|\br1\b|deepseek-v4|deepseek-v3\.2|deepseek-thinking/i.test(String(modelId));
}

/**
 * 自定义模型档位解析优先级：
 * 1. 用户在前端手动勾选过档位（effortsSource === 'manual'）→ 尊重手动列表；
 * 2. 拉取模型时上游 /models 自报的 upstreamEfforts；
 * 3. 内置最新规则推断。未手动指定的模型不冻结旧猜测列表，自动跟随上游与规则更新。
 */
export function resolveCustomModelEfforts(modelEntry, modelId = '', protocol = '', providerName = '', baseUrl = '') {
  return resolveModelEffortSupport(modelEntry, modelId, protocol, providerName, baseUrl, inferModelEfforts);
}

export { isValidEffortName };

const UPSTREAM_MODEL_META_CACHE = new Map();
const UPSTREAM_META_COPY_KEYS = [
  'upstreamEfforts', 'thinkingType', 'upstreamDefaultEffort', 'supportsReasoning',
  'maxOutputTokens', 'supportsImageIn', 'supportsVideoIn', 'supportsDynamicTools',
];

/**
 * 用上游 /models 返回的单模型元数据合并本地条目：
 * - 上游给出 context_length 时以真实上游值为准，不靠手填；
 * - 思考档位遵循 effortsSource==='manual' 的手动指定，其余自动采用上游档位与规则推断；
 * - 图片/视频/动态工具/最大输出 token 等能力一并同步，供运行时与模型选择器直接使用。
 */
export function mergeUpstreamModelCapabilities(entry, remote, { protocol = 'openai', providerName = '', baseUrl = '' } = {}) {
  const base = (entry && typeof entry === 'object') ? { ...entry } : { model: String(entry || '') };
  const mid = String(base.model || base.id || '').trim();
  if (!mid) return base;
  if (!remote || typeof remote !== 'object') return base;

  const ctx = Number(remote.maxContextSize || 0);
  if (Number.isFinite(ctx) && ctx > 0) base.maxContextSize = Math.round(ctx);
  if (!String(base.displayName || '').trim() && remote.name && remote.name !== remote.id) {
    base.displayName = String(remote.name);
  }
  for (const k of UPSTREAM_META_COPY_KEYS) {
    const v = remote[k];
    if (v !== undefined && (!Array.isArray(v) || v.length)) {
      base[k] = Array.isArray(v) ? [...v] : v;
    }
  }
  if (base.effortsSource !== 'manual') {
    const inf = inferModelEfforts(mid, protocol, providerName, remote, baseUrl);
    if (inf.supportEfforts.length || base.effortsSource !== 'manual') {
      base.supportEfforts = [...inf.supportEfforts];
      base.defaultEffort = inf.defaultEffort;
    }
  } else {
    const keep = Array.isArray(base.supportEfforts) ? base.supportEfforts.filter((x) => x !== 'off' || !isForcedThinkingModel(mid, base)) : [];
    if (keep.length) base.supportEfforts = keep;
  }
  base.metaSource = 'upstream';
  base.metaSyncedAt = Date.now();
  return base;
}

/**
 * 拉取供应商 /models 并把返回的真实上下文/档位/能力对齐到 customProviders 的模型列表。
 * 带短时缓存（默认 60s）避免保存设置时重复打上游；拉取失败保留本地已有参数不清空。
 */
export async function alignCustomProvidersWithUpstream(customProviders, fetchModels, {
  timeoutMs = 8000,
  cacheTtlMs = 60000,
  forceRefresh = false,
  log = null,
} = {}) {
  if (!Array.isArray(customProviders) || typeof fetchModels !== 'function') return customProviders;
  const now = Date.now();
  for (const p of customProviders) {
    if (!p || typeof p !== 'object' || !p.baseUrl || !Array.isArray(p.models) || !p.models.length) continue;
    const type = p.type || 'openai';
    const keyHash = p.apiKey ? crypto.createHash('sha1').update(String(p.apiKey)).digest('hex').slice(0, 12) : 'nokey';
    const key = `${type}|${p.baseUrl}|${keyHash}`;
    const cached = UPSTREAM_MODEL_META_CACHE.get(key);
    let promise = cached && !forceRefresh && (now - cached.at < cacheTtlMs)
      ? cached.promise
      : null;
    if (!promise) {
      promise = Promise.resolve()
        .then(() => fetchModels({ baseUrl: p.baseUrl, type, apiKey: p.apiKey || '', timeoutMs }))
        .catch((e) => ({ ok: false, error: e?.message || String(e) }));
      UPSTREAM_MODEL_META_CACHE.set(key, { at: now, promise });
    }
    const r = await promise;
    if (!r?.ok || !Array.isArray(r.models) || !r.models.length) {
      // 失败或空列表不缓存，确保下次重试立即重新拉取上游
      if (UPSTREAM_MODEL_META_CACHE.get(key)?.promise === promise) {
        UPSTREAM_MODEL_META_CACHE.delete(key);
      }
      if (log) log('[providers:align] skip provider', p.id || p.baseUrl, r?.error || 'empty model list');
      continue;
    }
    const byId = new Map(r.models.map((m) => [String(m.id || ''), m]));
    p.models = p.models.map((m) => {
      const mid = String(typeof m === 'string' ? m : (m?.model || m?.id || '')).trim();
      if (!mid) return m;
      const bare = stripEffortSuffix(mid);
      const hit = byId.get(mid) || byId.get(bare) || null;
      const normalizedEntry = typeof m === 'string'
        ? { id: m, model: m, maxContextSize: 0, displayName: '', effortsSource: 'auto' }
        : { effortsSource: 'auto', ...m };
      return mergeUpstreamModelCapabilities(normalizedEntry, hit, { protocol: type, providerName: p.name || p.id || '', baseUrl: p.baseUrl || '' });
    });
  }
  return customProviders;
}

export function clearUpstreamModelMetaCache() {
  UPSTREAM_MODEL_META_CACHE.clear();
}

export function createModelCatalog({ settings }) {
  const resolveConfiguredModelMaxContext = (modelId, explicitLimit) => resolveModelMaxContext(modelId, explicitLimit, settings.customProviders);
  const resolveConfiguredModelCompactLimit = (modelId, explicitLimit) => resolveModelCompactLimit(modelId, explicitLimit, settings.customProviders, settings.autoCompactTokens);

  function listCustomModels() {
    const out = [];
    for (const p of settings.customProviders) {
      if (!p?.id || !p.baseUrl) continue;
      const provLabel = p.name || p.id;
      for (const m of p.models || []) {
        const mid = typeof m === 'string' ? m : (m.model || m.id);
        const mname = typeof m === 'string' ? m : (m.displayName || m.name || mid);
        if (!mid) continue;
        const ctxSz = resolveConfiguredModelMaxContext(`custom:${p.id}:${mid}`, typeof m === 'object' ? m.maxContextSize : 0);
        const compactSz = resolveConfiguredModelCompactLimit(`custom:${p.id}:${mid}`, typeof m === 'object' ? m.maxContextSize : 0);
        const resolved = resolveCustomModelEfforts(m, mid, p.type, p.name, p.baseUrl || '');
        const modelMeta = typeof m === 'object' ? m : null;
        out.push({
          id: `custom:${p.id}:${mid}`,
          name: `${mname} (${provLabel})`,
          displayName: mname,
          provider: p.id,
          providerName: provLabel,
          protocol: p.type || 'openai',
          maxContextSize: ctxSz,
          compactContextSize: compactSz,
          supportEfforts: resolved.supportEfforts,
          defaultEffort: resolved.defaultEffort,
          effortsSource: resolved.source,
          ...(modelMeta?.maxOutputTokens ? { maxOutputTokens: modelMeta.maxOutputTokens } : {}),
          ...(typeof modelMeta?.supportsImageIn === 'boolean' ? { supportsImageIn: modelMeta.supportsImageIn } : {}),
          ...(isForcedThinkingModel(mid, modelMeta) ? { forcedThinking: true } : {}),
          custom: true,
        });
      }
    }
    return out;
  }

  function parseCustomModel(modelId) {
    if (!modelId || !String(modelId).startsWith('custom:')) return null;
    const [, providerId, ...rest] = String(modelId).split(':');
    const rawModel = rest.join(':');
    if (!rawModel) return null;
    const modelKeyOf = (m) => String(typeof m === 'string' ? m : (m?.model || m?.id || '')).trim();
    const provider = settings.customProviders.find((p) => p.id === providerId) || null;
    if (!provider) return null;
    // 严格按指定 providerId 匹配：先精确匹配模型 ID，再剥离思考档位后缀匹配，绝不跨供应商偷借 modelMeta
    const list = provider.models || [];
    const bareModel = stripEffortSuffix(rawModel);
    const modelMeta = list.find((m) => modelKeyOf(m) === rawModel)
      || (bareModel !== rawModel ? list.find((m) => modelKeyOf(m) === bareModel) : null)
      || null;
    if (!modelMeta) return null;
    const matchedModel = modelKeyOf(modelMeta) || rawModel;
    return { provider, model: matchedModel, modelMeta };
  }

  return {
    resolveModelMaxContext: resolveConfiguredModelMaxContext,
    resolveModelCompactLimit: resolveConfiguredModelCompactLimit,
    listCustomModels,
    parseCustomModel,
  };
}
