(() => {
  'use strict';

  const host = typeof window !== 'undefined' ? window : globalThis;
  const root = host.AgyCore || (host.AgyCore = {});
  if (typeof globalThis !== 'undefined') globalThis.AgyCore = root;

  function fmtCount(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return String(n ?? '-');
    if (v >= 999950000) {
      const b = v / 1e9;
      return `${Math.abs(b - Math.round(b)) < 0.05 ? Math.round(b) : b.toFixed(1)}B`;
    }
    if (v >= 999950) {
      const m = v / 1e6;
      return `${Math.abs(m - Math.round(m)) < 0.05 ? Math.round(m) : m.toFixed(1)}M`;
    }
    if (v >= 1e3) {
      const k = v / 1e3;
      return Math.abs(k - Math.round(k)) < 0.05 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
    }
    return String(Math.round(v));
  }

  function fmtBytes(n) {
    const b = Number(n || 0);
    if (!Number.isFinite(b) || b <= 0) return '0 B';
    if (b < 1024) return `${Math.round(b)} B`;
    if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / 1048576).toFixed(1)} MB`;
  }

  function fmtMsgTime(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    const d = new Date(n);
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    if (d.toDateString() === now.toDateString()) return `${hh}:${mm}`;
    const yest = new Date(now.getTime() - 86400000);
    if (d.toDateString() === yest.toDateString()) return `昨天 ${hh}:${mm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }

  function fmtRelTime(ts, style = 'compact') {
    const t = Number(ts);
    if (!Number.isFinite(t) || t <= 0) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (diffSec < 60) return '刚刚';
    const m = Math.floor(diffSec / 60);
    if (style === 'zh') {
      if (m < 60) return `${m}分前`;
      const h = Math.floor(m / 60);
      if (h < 24) return `${h}小时前`;
      const d = new Date(t);
      return `${d.getMonth() + 1}/${d.getDate()}`;
    }
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h`;
    const d = Math.floor(h / 24);
    if (d < 30) return `${d}d`;
    return `${Math.floor(d / 30)}mo`;
  }

  function fmtExactDateTime(isoOrMs, withYear = false) {
    if (!isoOrMs) return '';
    const t = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
    if (!Number.isFinite(t)) return '';
    const d = new Date(t);
    const pad = (n) => String(n).padStart(2, '0');
    const yr = withYear ? `${d.getFullYear()}-` : '';
    return `${yr}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtCtxShort(tokens) {
    const n = Number(tokens || 0);
    if (!n) return '';
    if (n >= 1000000) {
      const m = n / 1000000;
      return `${Math.abs(m - Math.round(m)) < 0.05 ? Math.round(m) : m.toFixed(1)}M ctx`;
    }
    if (n >= 1000) return `${Math.round(n / 1000)}k ctx`;
    return `${n} ctx`;
  }

  function normWsKey(p) {
    return String(p || '').trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  }

  function folderBaseName(p, emptyLabel = '工作区') {
    const clean = String(p || '').replace(/[\\/]+$/, '');
    if (!clean) return emptyLabel;
    const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
    return idx >= 0 ? (clean.slice(idx + 1) || clean) : clean;
  }

  function getWorkspaceDisplayName(p, workspaceNames, emptyLabel = '工作区') {
    const map = workspaceNames && typeof workspaceNames === 'object' ? workspaceNames : null;
    if (map) {
      const k = normWsKey(p);
      if (k && map[k]) return map[k];
      if (p && map[p]) return map[p];
    }
    return folderBaseName(p, emptyLabel);
  }

  const HARNESS_META = {
    agy: { id: 'agy', name: 'Antigravity CLI', shortName: 'Antigravity', compactName: 'AGY', protocol: 'ACP' },
    kimi: { id: 'kimi', name: 'Kimi Code CLI', shortName: 'Kimi Code', compactName: 'Kimi', protocol: 'ACP' },
  };

  function normalizeHarnessId(raw) {
    const id = String(raw || '').trim().toLowerCase();
    if (id === 'kimi' || id === 'kimi-code' || id === 'kimicode' || id === 'kimi-cli') return 'kimi';
    return 'agy';
  }

  const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const EFFORT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
  const EFFORT_SUFFIX_RE = /-(?:off|minimal|low|medium|high|xhigh|max)$/i;

  function stripEffortSuffix(raw) {
    return String(raw || '').trim().replace(EFFORT_SUFFIX_RE, '');
  }

  function normalizeEffortName(raw) {
    const s = String(raw ?? '').trim().toLowerCase();
    if (!s || s === 'auto' || !EFFORT_NAME_RE.test(s)) return '';
    return s;
  }

  function effortRank(level) {
    const idx = EFFORT_ORDER.indexOf(String(level || '').trim().toLowerCase());
    return idx >= 0 ? idx : 50;
  }

  function sortEfforts(list) {
    return (Array.isArray(list) ? list : [])
      .map((item, i) => ({ item, i, rank: effortRank(item) }))
      .sort((a, b) => (a.rank - b.rank) || (a.i - b.i))
      .map((x) => x.item);
  }

  function sanitizeEfforts(arr) {
    if (!Array.isArray(arr)) return null;
    const clean = [...new Set(arr.map(normalizeEffortName).filter(Boolean))];
    return sortEfforts(clean);
  }

  function isForcedThinkingModel(modelId, modelMeta) {
    if (modelMeta?.thinkingType === 'only') return true;
    if (modelMeta?.thinkingType === 'optional') return false;
    const id = String(modelId || '');
    return /kimi-k3|(?:^|[/\-_\W])k3(?:\.\d+)?(?:-|$|[_\W])|\bk31\b|kimi-for-coding|kimi-k2-thinking|minimax-m4|minimax-m3\.1/i.test(id);
  }

  function isKimiTarget(baseUrl, model) {
    return /kimi|moonshot/i.test(String(baseUrl || ''))
      || /^(?:k3(?:\.\d+)?(?:-|$)|kimi-)/i.test(String(model || ''));
  }

  function isMiniMaxOfficialTarget(baseUrl) {
    return /minimaxi?\.com/i.test(String(baseUrl || ''));
  }

  function isBigModelOfficialTarget(baseUrl) {
    return /bigmodel\.cn|zhipuai|zhipu/i.test(String(baseUrl || ''));
  }

  function canModelDisableThinking(model, modelMeta, protocol = 'openai', baseUrl = '') {
    if (modelMeta?.effortMap && Object.prototype.hasOwnProperty.call(modelMeta.effortMap, 'off')) return true;
    if (isForcedThinkingModel(model, modelMeta)) return false;
    if (modelMeta?.thinkingType === 'optional') return true;
    const upEff = Array.isArray(modelMeta?.upstreamEfforts) ? modelMeta.upstreamEfforts : null;
    if (upEff && upEff.length) {
      return upEff.includes('off') || upEff.includes('none');
    }
    const proto = String(protocol || 'openai');
    const m = String(model || '');
    if (/kimi-k2\.5/i.test(m)) return true;
    if (proto === 'anthropic') {
      if (isKimiTarget(baseUrl, m)) return false;
      if (isMiniMaxOfficialTarget(baseUrl)) return /deepseek-flash/i.test(m);
      return true;
    }
    if (proto === 'google-genai') {
      return /2\.5-flash|2\.5-flash-lite/i.test(m) && !/pro/i.test(m);
    }
    if (proto === 'openai_responses') {
      return false;
    }
    if (/deepseek-reasoner|\br1\b/i.test(m)) return false;
    if (/deepseek/i.test(m) || /deepseek/i.test(baseUrl)) return true;
    if (/glm-4\.5|glm-4\.6|glm-5/i.test(m)) return isBigModelOfficialTarget(baseUrl);
    if (/minimax-m3(?!\.1)/i.test(m)) return isMiniMaxOfficialTarget(baseUrl);
    return false;
  }

  // 前后端唯一真相来源：根据上游元信息与模型名推断支持的思考档位与默认档位
  function inferModelEfforts(modelId, protocol = '', providerName = '', modelMeta = null, baseUrl = '') {
    const upstreamList = sanitizeEfforts(modelMeta?.upstreamEfforts);
    if (upstreamList && upstreamList.length) {
      const allowOff = !isForcedThinkingModel(modelId, modelMeta) && modelMeta?.thinkingType !== 'only';
      const list = allowOff ? upstreamList : upstreamList.filter((x) => x !== 'off');
      const metaDef = String(modelMeta?.upstreamDefaultEffort || '').toLowerCase();
      const defaultEffort = list.includes(metaDef)
        ? metaDef
        : (list.includes('high') ? 'high' : (list[0] || ''));
      return { supportEfforts: list, defaultEffort, source: 'upstream' };
    }
    if (modelMeta?.supportsReasoning === false) {
      return { supportEfforts: [], defaultEffort: '', source: 'upstream' };
    }
    const hay = `${modelId || ''} ${providerName || ''}`.toLowerCase();
    if (/deepseek-reasoner|deepseek-r1|\br1\b|deepseek-v4|deepseek-flash|deepseek-v3\.2|deepseek-thinking/i.test(hay)) {
      const canToggle = /deepseek-flash|deepseek-v4(?:\.1)?-flash|deepseek-v4|deepseek-v3\.2|deepseek-thinking/i.test(hay);
      const hasXhigh = /deepseek-flash|deepseek-v4\.1-flash/i.test(hay);
      return {
        supportEfforts: [
          ...(canToggle ? ['off'] : []),
          'low', 'medium', 'high',
          ...(hasXhigh ? ['xhigh'] : []),
          'max',
        ],
        defaultEffort: 'high',
      };
    }
    if (/deepseek-chat|deepseek-v3|\bdeepseek\b/i.test(hay)) {
      return { supportEfforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'off' };
    }
    if (/kimi-k3|(?:^|[/\-_\W])k3(?:\.\d+)?(?:-|$|[_\W])|\bk31\b|kimi-k2-thinking/i.test(hay)) {
      return { supportEfforts: ['low', 'high', 'max'], defaultEffort: 'high' };
    }
    if (/kimi-for-coding/i.test(hay)) {
      return { supportEfforts: ['low', 'high', 'max'], defaultEffort: 'max' };
    }
    // Kimi 开放平台（api.moonshot.cn）的 moonshot-v1-* / kimi-k2-0905-preview 等为非思考模型，
    // kimi-k2.5 为二元开关思考（仅接受 thinking.type=enabled/disabled，不接受 effort 档位），
    // 不能按 \bkimi\b|moonshot 一刀切强塞 supportEfforts；若上游 /models 返回了 think_efforts 会在前面 upstream 分支直接采纳。
    if (/minimax-m4|minimax-m3\.1/i.test(hay)) {
      return { supportEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'max' };
    }
    if (/claude-(3-7|sonnet-4|opus-4|haiku-4)|\bclaude\b/i.test(hay) || protocol === 'anthropic') {
      const canOff = canModelDisableThinking(modelId, modelMeta, protocol, baseUrl);
      return { supportEfforts: canOff ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high'], defaultEffort: 'medium' };
    }
    if (/\b(o1|o3|o4|gpt-5)\b/i.test(hay)) {
      return { supportEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' };
    }
    if (/gemini-(2\.5|3|4)|thinking|reason/i.test(hay) || protocol === 'google-genai') {
      const canOff = protocol === 'google-genai' && canModelDisableThinking(modelId, modelMeta, protocol, baseUrl);
      if (protocol === 'google-genai') {
        return { supportEfforts: canOff ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high'], defaultEffort: 'high' };
      }
      return { supportEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' };
    }
    if (/glm-4\.5|glm-4\.6|glm-5|minimax-m1|qwen3/i.test(hay)) {
      const canOff = canModelDisableThinking(modelId, modelMeta, protocol, baseUrl);
      return { supportEfforts: canOff ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high'], defaultEffort: 'medium' };
    }
    return { supportEfforts: [], defaultEffort: '' };
  }
  const EFFORT_LABEL = {
    off: '关闭',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
    default: '默认',
    none: '关闭(none)',
  };

  const MODE_META = {
    default: { icon: 'shield-question', label: '绝对安全', desc: '修改文件或执行命令前先询问' },
    'accept-edits': { icon: 'hand', label: '半自动', desc: '自动修改文件，执行命令前仍询问' },
    auto: { icon: 'full-access', label: '全自动', desc: '自动修改文件并执行命令，不再逐项询问' },
    plan: { icon: 'list', label: '计划模式', desc: '先制定并确认计划，不直接修改代码' },
  };

  const WORK_MODE_META = {
    normal: { label: '普通', shortLabel: '普通', icon: 'sparkles', desc: '单次对话和工具执行', dismiss: '', placeholder: '......' },
    plan: { label: '计划模式', shortLabel: '计划', icon: 'file-edit', desc: '只读分析，生成可确认的计划', dismiss: '退出计划模式', placeholder: '让智能体先规划什么？' },
    goal: { label: '目标模式', shortLabel: '目标', icon: 'target', desc: '自动连续执行，直到达成目标', dismiss: '退出目标模式', placeholder: '让智能体完成什么目标？' },
  };

  function modeKeyNorm(id) {
    const low = String(id || '').trim().toLowerCase();
    if (low === 'acceptedits' || low === 'accept-edits' || low === 'accept_edits' || low === 'yolo') return 'accept-edits';
    if (low === 'full-auto' || low === 'auto' || low === 'auto_approve' || low === 'auto-approve' || low === 'bypasspermissions' || low === 'bypass-permissions' || low === 'agent-full-access' || low === 'full-access') return 'auto';
    if (low === 'plan') return 'plan';
    return 'default';
  }

  function modeDisplayName(mOrId) {
    const id = typeof mOrId === 'string' ? mOrId : (mOrId?.id || '');
    const key = modeKeyNorm(id);
    const meta = MODE_META[key];
    const fallback = meta?.label || (typeof mOrId === 'object' && mOrId?.name) || id || '绝对安全';
    return (typeof window !== 'undefined' && window.AgyI18n) ? window.AgyI18n.t('modeName.' + key, fallback) : fallback;
  }

  function modeIconName(id) {
    return (MODE_META[modeKeyNorm(id)] && MODE_META[modeKeyNorm(id)].icon) || 'shield-question';
  }

  function isGoogleOfficialModel(modelId, foundModel) {
    const id = String(modelId || '');
    const isCustom = id.startsWith('custom:') || Boolean(foundModel?.custom);
    const low = id.toLowerCase();
    return !isCustom && /gemini|orchestrator|helium|hydrogen|neon|argon|carbon|claude|gpt-oss/.test(low);
  }

  function inferKnownNativeMaxContext(modelId, foundOrIsCustom) {
    const id = String(modelId || '');
    const isCustom = typeof foundOrIsCustom === 'boolean'
      ? (foundOrIsCustom || id.startsWith('custom:'))
      : (id.startsWith('custom:') || Boolean(foundOrIsCustom?.custom));
    const raw = id.toLowerCase();
    const low = isCustom && raw.startsWith('custom:')
      ? raw.slice(raw.indexOf(':', 7) + 1)
      : raw;
    if (!isCustom && /\[1m\]|-1m\b/.test(low)) return 1000000;
    if (!isCustom && /gemini|orchestrator|helium|hydrogen|neon|argon|carbon/.test(low)) return 1000000;
    if (/256k|highspeed/.test(low)) return 262144;
    if (/k3\.?1|k3\.?2|\bk3\b|kimi-k3|kimi-for-coding|gpt-4\.1|deepseek-v4/.test(low)) return 1048576;
    if (/gemini/.test(low)) return 1000000;
    if (/kimi|moonshot/.test(low)) return low.includes('128k') ? 128000 : 256000;
    if (/minimax/.test(low)) return 256000;
    if (/deepseek|glm-|gpt-4o|gpt-oss/.test(low)) return 128000;
    if (/claude/.test(low)) return 200000;
    return 0;
  }

  // 用户在设置里配置的自定义供应商清单（密钥已由后端脱敏）。
  // S 是 dsh-core.js 的全局词法绑定（不是 window.S），且本文件可能先于它加载，所以必须 try/catch 兜住 TDZ。
  function getCustomProviders() {
    try {
      const st = (typeof S !== 'undefined') ? S : null;
      const list = st && st.serverSettings && Array.isArray(st.serverSettings.customProviders)
        ? st.serverSettings.customProviders
        : [];
      return list;
    } catch { return []; }
  }

  // 与后端 lib/model-catalog.mjs 的 getConfiguredCustomLimit 保持同一语义：
  // 先精确匹配模型名，再剥离 effort 后缀匹配，否则 custom:供应商:模型-high 找不到用户配置的上限。
  function getConfiguredCustomLimit(modelId, customProviders) {
    const id = String(modelId || '');
    if (!id.startsWith('custom:')) return 0;
    const [, providerId, ...rest] = id.split(':');
    const rawModel = rest.join(':');
    const provider = (customProviders || []).find((p) => p && p.id === providerId);
    const models = provider?.models || [];
    const nameOf = (m) => (typeof m === 'string' ? m : (m?.model || m?.id));
    const bareModel = stripEffortSuffix(rawModel);
    const hit = models.find((m) => nameOf(m) === rawModel)
      || models.find((m) => nameOf(m) === bareModel);
    const sz = Number(typeof hit === 'object' && hit ? hit.maxContextSize : 0);
    return (Number.isFinite(sz) && sz > 0) ? sz : 0;
  }

  // 与后端 lib/model-catalog.mjs 的 resolveModelMaxContext 保持同一语义（改动任意一侧都要同步另一侧）。
  function resolveModelMaxContext(modelId, models, explicitLimit) {
    const id = String(modelId || '');
    const list = Array.isArray(models) ? models : [];
    const found = list.find((m) => m && m.id === id);
    const isCustom = id.startsWith('custom:') || Boolean(found?.custom);
    const knownNative = inferKnownNativeMaxContext(id, found);
    if (isCustom) {
      const cfgLimit = getConfiguredCustomLimit(id, getCustomProviders());
      // 用户显式配置的上限优先：否则上下文圆环分母会显示成原生上限，与实际压缩线不一致
      if (cfgLimit > 0) return cfgLimit;
    }
    const exp = Number(explicitLimit || found?.maxContextSize || found?.contextLimit || 0);
    if (Number.isFinite(exp) && exp > 0) return exp;
    return knownNative || 200000;
  }

  function getServerAutoCompactTokens() {
    try {
      const st = (typeof S !== 'undefined') ? S : null;
      return Number(st && st.serverSettings ? st.serverSettings.autoCompactTokens : 0) || 0;
    } catch { return 0; }
  }

  // 与后端 lib/model-catalog.mjs 的 resolveModelCompactLimit 保持同一语义（改动任意一侧都要同步另一侧）。
  function resolveModelCompactLimit(modelId, models, explicitLimit, autoCompactTokens) {
    const maxCtx = resolveModelMaxContext(modelId, models, explicitLimit);
    if (maxCtx <= 0) return 0;
    const rawUser = autoCompactTokens !== undefined && autoCompactTokens !== null
      ? Number(autoCompactTokens)
      : getServerAutoCompactTokens();
    const userLimit = Math.round(Number(rawUser) || 0);
    if (userLimit > 0) {
      const clampedUser = Math.max(Math.min(10000, Math.floor(maxCtx * 0.5)), userLimit);
      const userReserve = Math.min(32000, Math.max(24000, Math.round(maxCtx * 0.1)));
      const userCap = Math.max(Math.floor(maxCtx * 0.5), maxCtx - userReserve);
      return Math.min(clampedUser, userCap);
    }
    return Math.max(Math.floor(maxCtx * 0.5), Math.min(Math.floor(maxCtx * 0.85), maxCtx - 24000));
  }

  function splitModel(m) {
    const baseTitle = m?.displayName && m?.custom
      ? String(m.displayName)
      : String(m?.name || m?.id || '');
    const rawId = String(m?.id || '');
    for (const e of EFFORT_ORDER) {
      if (rawId.endsWith(`-${e}`)) {
        return {
          base: rawId.slice(0, -(e.length + 1)),
          name: baseTitle.replace(/\s*\([^)]*\)\s*$/, ''),
          effort: e,
          id: rawId,
        };
      }
    }
    return { base: rawId, name: baseTitle, effort: null, id: rawId };
  }

  function buildModelGroups(models, starredModels) {
    const list = Array.isArray(models) ? models : [];
    const starred = new Set(Array.isArray(starredModels) ? starredModels : []);
    const groups = new Map();
    for (const m of list) {
      if (!m || !m.id) continue;
      const p = splitModel(m);
      if (!groups.has(p.base)) {
        groups.set(p.base, {
          base: p.base,
          name: p.name,
          starred: starred.has(p.base),
          provider: m.provider || (m.custom ? 'custom' : 'antigravity'),
          providerName: m.providerName || (m.custom ? '自定义模型' : 'Antigravity'),
          custom: Boolean(m.custom),
          protocol: m.protocol || '',
          supportsImageIn: m.custom ? Boolean(m.supportsImageIn === true) : (m.supportsImageIn !== false),
          maxContextSize: resolveModelMaxContext(m.id, list),
          defaultEffort: m.defaultEffort || '',
          efforts: [],
        });
      }
      const g = groups.get(p.base);
      if (m.custom && m.supportsImageIn === true) g.supportsImageIn = true;
      g.maxContextSize = Math.max(g.maxContextSize || 0, resolveModelMaxContext(m.id, list));
      if (Array.isArray(m.supportEfforts) && m.supportEfforts.length) {
        for (const eff of m.supportEfforts) {
          if (!g.efforts.some((e) => e.effort === eff)) {
            g.efforts.push({ effort: eff, id: m.id, name: m.name });
          }
        }
      } else if (!g.efforts.some((e) => e.effort === p.effort)) {
        g.efforts.push({ effort: p.effort, id: p.id, name: m.name });
      }
    }
    const order = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };
    const starredRank = new Map();
    (Array.isArray(starredModels) ? starredModels : []).forEach((key, idx) => {
      if (!starredRank.has(key)) starredRank.set(key, idx);
    });
    const bases = [...groups.values()].sort((a, b) => {
      const diff = Number(b.starred) - Number(a.starred);
      if (diff !== 0) return diff;
      if (a.starred) return (starredRank.get(a.base) ?? 0) - (starredRank.get(b.base) ?? 0);
      return 0;
    });
    for (const g of bases) {
      g.efforts.sort((a, b) => (order[a.effort] ?? 50) - (order[b.effort] ?? 50));
    }
    return bases;
  }

  function modelCapabilities(group) {
    const caps = [];
    const hasThinking = (group?.efforts || []).some((e) => Boolean(e.effort && e.effort !== 'off'));
    if (hasThinking) caps.push('思考');
    const supportsImg = group?.custom ? group?.supportsImageIn === true : group?.supportsImageIn !== false;
    if (supportsImg && (!group?.custom || ['openai', 'anthropic', 'google-genai', 'openai_responses'].includes(group?.protocol || 'openai'))) {
      caps.push('图片输入');
    }
    caps.push('工具调用');
    return caps;
  }

  function modelMetaSummary(group, models) {
    const parts = [group?.providerName || 'Antigravity'];
    const ctx = fmtCtxShort(group?.maxContextSize || resolveModelMaxContext(group?.efforts?.[0]?.id || group?.base, models));
    if (ctx) parts.push(ctx);
    parts.push(...modelCapabilities(group));
    return parts.join(' · ');
  }

  root.fmt = {
    count: fmtCount,
    bytes: fmtBytes,
    msgTime: fmtMsgTime,
    relTime: fmtRelTime,
    exactDateTime: fmtExactDateTime,
    ctxShort: fmtCtxShort,
    normWsKey,
    folderBaseName,
    workspaceDisplayName: getWorkspaceDisplayName,
  };

  root.meta = {
    HARNESS_META,
    normalizeHarnessId,
    EFFORT_ORDER,
    EFFORT_LABEL,
    MODE_META,
    WORK_MODE_META,
    modeKeyNorm,
    modeDisplayName,
    modeIconName,
  };

  root.catalog = {
    EFFORT_SUFFIX_RE,
    stripEffortSuffix,
    sortEfforts,
    sanitizeEfforts,
    isForcedThinkingModel,
    isKimiTarget,
    canModelDisableThinking,
    inferModelEfforts,
    inferKnownNativeMaxContext,
    getConfiguredCustomLimit,
    isGoogleOfficialModel,
    resolveModelMaxContext,
    resolveModelCompactLimit,
    splitModel,
    buildModelGroups,
    modelCapabilities,
    modelMetaSummary,
  };
})();
