/**
 * 思考强度统一策略模块（ACP 内核档位透传与 Kimi config.toml 档位配置共用唯一真相来源）。
 * 职责：
 * 1. 档位名规范化、排序与最近可用档计算；
 * 2. 关闭思考能力判定与模型支持档位列表解析；
 * 3. ACP 内核会话思考档位下发与真实回执读回（不支持时自动降级并提示）。
 */

import {
  inferModelEfforts as defaultInferModelEfforts,
  isForcedThinkingModel,
  canModelDisableThinking,
} from './model-catalog.mjs';

export { isForcedThinkingModel, canModelDisableThinking };

export const EFFORT_LADDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const EFFORT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export function normalizeEffortName(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'auto' || !EFFORT_NAME_RE.test(s)) return '';
  return s;
}

function normalizeEffortCompareKey(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return (s === 'none' || s === 'disabled') ? 'off' : s;
}

export function isValidEffortName(raw) {
  return Boolean(normalizeEffortName(raw));
}

export function effortRank(level) {
  const idx = EFFORT_LADDER.indexOf(String(level || '').trim().toLowerCase());
  return idx >= 0 ? idx : 50;
}

export function sortEfforts(list = []) {
  return list
    .map((item, i) => ({ item, i, rank: effortRank(item) }))
    .sort((a, b) => (a.rank - b.rank) || (a.i - b.i))
    .map((x) => x.item);
}

export function sanitizeEfforts(arr) {
  if (!Array.isArray(arr)) return null;
  const clean = [...new Set(arr.map(normalizeEffortName).filter(Boolean))];
  return sortEfforts(clean);
}

export function effortDisplayLabel(level) {
  const v = String(level || '').trim();
  const map = {
    off: '关闭思考',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
    default: '默认档位',
    none: '关闭思考（none）',
  };
  return map[v.toLowerCase()] || v || '模型默认';
}

/**
 * 统一解析自定义模型对外展示的档位列表与默认档位。
 * 优先级：手动 supportEfforts（或 effortMap 键） > 上游 upstreamEfforts > 内置规则。
 * off 只有在 canModelDisableThinking 为真时才会保留。
 */
export function resolveModelEffortSupport(modelMeta = null, modelId = '', protocol = 'openai', providerName = '', baseUrl = '', inferFn = defaultInferModelEfforts) {
  const entry = modelMeta && typeof modelMeta === 'object' ? modelMeta : null;
  const mid = String(modelId || entry?.model || entry?.id || '');
  const customMap = entry?.effortMap && typeof entry.effortMap === 'object' && !Array.isArray(entry.effortMap)
    ? entry.effortMap
    : null;
  const mapKeys = customMap ? Object.keys(customMap).map(normalizeEffortName).filter(Boolean) : [];
  const canOff = canModelDisableThinking(mid, entry, protocol, baseUrl);

  const infer = typeof inferFn === 'function' ? inferFn(mid, protocol, providerName, entry, baseUrl) : null;
  const inferredList = sanitizeEfforts(infer?.supportEfforts || []) || [];
  const inferredDef = normalizeEffortName(infer?.defaultEffort || '') || '';

  const upstreamList = sanitizeEfforts(entry?.upstreamEfforts) || [];
  const allowUpstreamOff = canOff;
  const upstreamClean = upstreamList.filter((x) => x !== 'off' || allowUpstreamOff);

  const canOffAuto = canOff;
  const canOffManual = !isForcedThinkingModel(mid, entry) && !/deepseek-reasoner|\br1\b/i.test(mid);

  let rawList = [];
  let source = 'inferred';
  let isManual = false;
  if (entry?.effortsSource === 'manual' && Array.isArray(entry.supportEfforts) && entry.supportEfforts.length) {
    rawList = sanitizeEfforts(entry.supportEfforts) || [];
    for (const k of mapKeys) if (!rawList.includes(k)) rawList.push(k);
    source = 'manual';
    isManual = true;
  } else if (upstreamClean.length) {
    rawList = [...upstreamClean];
    source = 'upstream';
  } else {
    rawList = [...inferredList];
    source = infer?.source || 'inferred';
  }

  const allowOff = isManual ? canOffManual : canOffAuto;
  const supportEfforts = [...new Set(rawList)].filter((x) => x !== 'off' || allowOff);
  if (!canOffAuto && customMap && Object.prototype.hasOwnProperty.call(customMap, 'off') && !supportEfforts.includes('off')) {
    supportEfforts.push('off');
  }
  const ordered = [...new Set(sortEfforts(supportEfforts))];

  const savedDef = normalizeEffortName(entry?.defaultEffort);
  const metaDef = normalizeEffortName(entry?.upstreamDefaultEffort);
  let defaultEffort = '';
  for (const cand of [savedDef, metaDef, inferredDef]) {
    if (cand && ordered.includes(cand)) { defaultEffort = cand; break; }
  }
  if (!defaultEffort) defaultEffort = ordered.find((x) => x !== 'off') || ordered[0] || '';

  // 若自定义映射表里声明了不在原始列表中的键（非 manual 模式下），也并入展示列表，保证用户配置的映射一定可见可选
  let finalOrdered = ordered;
  if (source !== 'manual' && mapKeys.length) {
    for (const k of mapKeys) {
      if (k === 'off' && !canOffAuto) continue;
      if (!finalOrdered.includes(k)) finalOrdered.push(k);
    }
    finalOrdered = sortEfforts(finalOrdered);
  }

  return { supportEfforts: finalOrdered, defaultEffort, source, canDisableThinking: canOffAuto };
}

/**
 * 在受支持的档位列表中为不支持的档位挑最近可用档。
 * - off 不支持时不偷偷映射成「最低思考」，而是回退到模型默认思考档；
 * - 非 off 思考档（如 minimal）不支持时，只要列表里有其他思考档，绝不降级成 off（关闭思考）。
 */
export function pickNearestEffort(target, supportedList = [], defaultEffort = '') {
  const list = [...new Set((Array.isArray(supportedList) ? supportedList : []).map(normalizeEffortName).filter(Boolean))];
  if (!list.length) return '';
  const t = normalizeEffortName(target);
  const def = normalizeEffortName(defaultEffort);
  if (t && list.includes(t)) return t;
  if (!t || t === 'off') {
    if (def && list.includes(def)) return def;
    const nonOff = list.filter((x) => x !== 'off').sort((a, b) => effortRank(a) - effortRank(b));
    return nonOff[0] || list[0];
  }
  const nonOffList = list.filter((x) => x !== 'off');
  const pool = nonOffList.length ? nonOffList : list;
  const tRank = effortRank(t);
  if (tRank >= 50) {
    if (def && pool.includes(def)) return def;
  }
  const scored = pool.map((c) => {
    const cr = effortRank(c);
    const dist = (tRank >= 50 || cr >= 50) ? (cr >= 50 && tRank >= 50 ? 0 : 100) : Math.abs(cr - tRank);
    return { c, dist };
  });
  scored.sort((a, b) => {
    if (a.dist !== b.dist) return a.dist - b.dist;
    if ((a.c === def) !== (b.c === def)) return a.c === def ? -1 : 1;
    return effortRank(b.c) - effortRank(a.c);
  });
  return scored[0].c;
}

/* ── ACP 内核思考档位：以内核当前模型实时返回的 configOptions 为准，并读回真实生效值 ── */

export function extractAcpThoughtCapFromConfig(configOptions, preferredId = '') {
  const list = Array.isArray(configOptions) ? configOptions : [];
  const pid = String(preferredId || '').trim();
  let tc = pid ? list.find((c) => c && String(c.id || '') === pid) : null;
  if (!tc) {
    tc = list.find((c) => {
      if (!c || typeof c !== 'object') return false;
      const cid = String(c.id || '').toLowerCase();
      const cat = String(c.category || '').toLowerCase();
      return cid === 'thought_level' || cat === 'thought_level'
        || cid === 'reasoning_effort' || cat === 'reasoning_effort'
        || cid === 'effort' || cid === 'thinking_level' || cid === 'thinking' || cid === 'variant';
    });
  }
  if (!tc) {
    return { found: false, hasConfigOptions: Array.isArray(configOptions), configId: '', options: [], currentValue: '' };
  }
  const options = [];
  for (const o of (Array.isArray(tc.options) ? tc.options : [])) {
    const v = o && typeof o === 'object' ? (o.value ?? o.id) : o;
    if (v !== undefined && v !== null && String(v).trim()) options.push(String(v).trim());
  }
  return {
    found: true,
    hasConfigOptions: true,
    configId: String(tc.id || pid || 'thought_level'),
    options: [...new Set(options)],
    currentValue: tc.currentValue !== undefined && tc.currentValue !== null ? String(tc.currentValue) : '',
  };
}

function normalizeThoughtOptionStrings(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const out = [];
  for (const o of rawOptions) {
    const v = o && typeof o === 'object' ? (o.value ?? o.id) : o;
    if (v !== undefined && v !== null && String(v).trim()) out.push(String(v).trim());
  }
  return [...new Set(out)];
}

export function resolveAcpThoughtCandidate(harnessId, uiLevel, thoughtConfigId, rawOptions) {
  const hid = String(harnessId || '').trim().toLowerCase();
  const raw = normalizeEffortName(uiLevel) || String(uiLevel || '').trim().toLowerCase();
  if (!raw) return null;
  const opts = normalizeThoughtOptionStrings(rawOptions);
  const pid = String(thoughtConfigId || '').trim();
  const advertisedId = pid || (hid === 'agy' ? 'thought_level' : '');
  if (!advertisedId) return null;
  if (!opts.length) return { configId: advertisedId, value: raw };

  const aliasMap = {
    off: ['none', 'disabled'],
    minimal: ['low'],
    low: ['minimal'],
    medium: ['med', 'default', 'normal'],
    high: [],
    xhigh: ['max', 'high'],
    max: ['xhigh', 'high'],
  };
  const candidates = [raw, ...(aliasMap[raw] || [])];
  for (const cand of candidates) {
    const hit = opts.find((o) => o.toLowerCase() === cand.toLowerCase());
    if (hit) return { configId: advertisedId, value: hit };
  }
  const nearest = pickNearestEffort(raw, opts, '');
  return { configId: advertisedId, value: nearest || opts[0] };
}

/**
 * 在指定 ACP 会话上下发思考档位，并读取内核返回的真实 currentValue。
 * 不支持关闭/档位不被模型支持时自动降级到最近可用档，绝不静默忽略，返回 warning 供调用方展示并同步界面。
 */
export async function applyAcpSessionThought(connAgent, sessionId, agent, requestedLevel, opts = {}) {
  const reqLevel = normalizeEffortName(requestedLevel) || String(requestedLevel || '').trim().toLowerCase();
  const harness = String(opts.harness || agent?.harness || 'agy');
  const preferredConfigId = String(opts.configId !== undefined ? opts.configId : (agent?._thoughtConfigId || '')).trim();
  const optionSource = opts.options !== undefined ? opts.options : agent?._thoughtOptions;
  const options = normalizeThoughtOptionStrings(optionSource);
  const configPresent = opts.configPresent !== undefined
    ? Boolean(opts.configPresent)
    : Boolean(preferredConfigId || options.length || agent?._hasConfigOptions);

  if (!configPresent) {
    return {
      ok: true,
      supported: false,
      requested: reqLevel,
      target: '',
      applied: '',
      configId: '',
      options: [],
      fellBack: Boolean(reqLevel),
      warning: reqLevel ? `当前模型不支持切换思考档位，无法使用「${effortDisplayLabel(reqLevel)}」档，将按模型默认方式运行` : '',
    };
  }

  const effectiveConfigId = preferredConfigId || (harness === 'agy' ? 'thought_level' : '');
  if (!effectiveConfigId) {
    return {
      ok: true,
      supported: false,
      requested: reqLevel,
      target: '',
      applied: '',
      configId: '',
      options,
      fellBack: Boolean(reqLevel),
      warning: reqLevel ? '当前内核会话未提供思考档位开关，已按模型默认方式运行' : '',
    };
  }

  const levelToTry = reqLevel || normalizeEffortName(opts.defaultLevel || '') || options[0] || 'high';
  let candidate = resolveAcpThoughtCandidate(harness, levelToTry, effectiveConfigId, options.length ? options : null);
  if (!candidate) {
    return { ok: true, supported: false, requested: reqLevel, target: '', applied: '', configId: effectiveConfigId, options, fellBack: false, warning: '' };
  }

  const timeoutMs = Number(opts.timeoutMs || 20000);
  const triedValues = [];
  let lastErr = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const val = candidate.value;
    triedValues.push(String(val).toLowerCase());
    try {
      const r = await connAgent.request(
        'session/set_config_option',
        { sessionId, configId: candidate.configId, value: val },
        { timeout: timeoutMs },
      );
      const tc = extractAcpThoughtCapFromConfig(r?.configOptions, candidate.configId);
      let applied = tc.found && tc.currentValue ? tc.currentValue : val;
      let finalOptions = options;
      let configId = candidate.configId;
      if (tc.found) {
        configId = tc.configId || configId;
        if (tc.options.length) {
          finalOptions = tc.options;
          agent._thoughtOptions = tc.options;
        }
        agent._thoughtConfigId = configId;
      }
      // 若内核在响应里改回了别的档位，且归一化后仍不等同于请求档位（排除 off/none/disabled 等同义别名），以回执 currentValue 为准
      const fellBack = Boolean(reqLevel && normalizeEffortCompareKey(applied) !== normalizeEffortCompareKey(reqLevel));
      const warning = fellBack
        ? (options.length || finalOptions.length
          ? `当前模型不支持思考档位「${effortDisplayLabel(reqLevel)}」，已自动改用「${effortDisplayLabel(applied)}」档`
          : `思考档位「${effortDisplayLabel(reqLevel)}」未生效，内核当前档位为「${effortDisplayLabel(applied)}」`)
        : '';
      return {
        ok: true,
        supported: true,
        requested: reqLevel,
        target: val,
        applied,
        configId,
        options: finalOptions.length ? finalOptions : options,
        fellBack,
        warning,
      };
    } catch (e) {
      lastErr = e;
      const remaining = options.filter((o) => !triedValues.includes(o.toLowerCase()));
      const nextVal = remaining.length ? pickNearestEffort(val, remaining, opts.defaultLevel || '') : '';
      if (!nextVal || remaining.some((o) => o.toLowerCase() === nextVal.toLowerCase()) === false && triedValues.includes(nextVal.toLowerCase())) {
        if (!nextVal) break;
      }
      candidate = { configId: candidate.configId, value: nextVal };
    }
  }

  return {
    ok: false,
    supported: true,
    requested: reqLevel,
    target: candidate.value,
    applied: '',
    configId: effectiveConfigId,
    options,
    fellBack: true,
    warning: `设置思考档位「${effortDisplayLabel(reqLevel)}」未成功（${String(lastErr?.message || lastErr || '内核拒绝').slice(0, 80)}），请确认当前模型支持的档位`,
  };
}
