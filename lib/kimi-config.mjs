import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isForcedThinkingModel, resolveCustomModelEfforts, resolveModelMaxContext } from './model-catalog.mjs';
import { endsWithVersionSegment } from './proxy-http.mjs';
import { writeFileAtomicSync } from './session-store.mjs';
import { finiteNonNeg as finiteNonNegNum } from './util.mjs';

const SUPPORTED_KIMI_PROVIDER_TYPES = new Set([
  'anthropic',
  'openai',
  'openai_responses',
  'google-genai',
  'kimi',
]);

export const KIMI_MCP_TOOL_TIMEOUT_MS = 5 * 60 * 1000;

function escapeTomlString(val) {
  return JSON.stringify(String(val ?? '')).replace(/\x7f/g, '\\u007f');
}

function escapeTomlKey(key) {
  const s = String(key || '');
  if (/^[A-Za-z0-9_-]+$/.test(s)) return s;
  return JSON.stringify(s);
}

function isKimiOfficialHost(baseUrl = '') {
  return /(?:^|\/\/)(?:api\.kimi\.(?:com|ai)\/coding|api\.moonshot\.(?:cn|ai))(?:\/|$)/i.test(String(baseUrl || '').trim());
}

function isKimiOpenPlatformHost(baseUrl = '') {
  return /(?:^|\/\/)api\.moonshot\.(?:cn|ai)(?:\/|$)/i.test(String(baseUrl || '').trim());
}

function inferKimiOpenPlatformOutputCap(modelId, maxContextSize) {
  const id = String(modelId || '').toLowerCase();
  const ctx = Math.max(4096, Math.round(Number(maxContextSize) || 0));
  if (/kimi-k3|\bk3(?:\.\d+)?\b/i.test(id)) return 0;
  if (/kimi-k2-thinking/i.test(id)) return Math.min(ctx, 32768);
  if (/kimi-k2\.5|kimi-k2\.6/i.test(id)) return Math.min(ctx, 16384);
  if (/moonshot-v1|kimi-k2|kimi-latest/i.test(id)) return Math.min(Math.max(4096, Math.floor(ctx / 2)), 16384);
  return 0;
}

function normalizeKimiProviderType(rawType, baseUrl = '') {
  const t = String(rawType || 'openai').trim().toLowerCase();
  const normalized = SUPPORTED_KIMI_PROVIDER_TYPES.has(t)
    ? t
    : (t === 'openai_legacy'
      ? 'openai'
      : ((t === 'google_genai' || t === 'gemini')
        ? 'google-genai'
        : (/api\.kimi\.(?:com|ai)\/coding/i.test(String(baseUrl || '')) ? 'anthropic' : 'openai')));
  // 官方 Kimi / Moonshot 走 OpenAI / Responses 协议时升级为原生 kimi 供应商类型，
  // 从而自动启用 KimiCLI 全套请求头、原生 thinking 参数、文件/视频上传与配额错误识别。
  if ((normalized === 'openai' || normalized === 'openai_responses') && isKimiOfficialHost(baseUrl)) {
    return 'kimi';
  }
  return normalized;
}

function normalizeKimiProviderBaseUrl(pType, rawBaseUrl = '') {
  const clean = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (pType === 'openai' || pType === 'openai_responses' || pType === 'kimi') {
    if (endsWithVersionSegment(clean) || /\/v\d+(?:beta|alpha)?\/openai$/i.test(clean)) return clean;
    return `${clean}/v1`;
  }
  return clean;
}

export function sanitizeKimiProviderSlug(providerId) {
  const raw = String(providerId || 'custom').trim();
  const clean = raw
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  // 附带短确定性哈希：对中文/符号/长前缀 ID 永不碰撞，且 buildKimiConfigToml 与 toKimiModelAlias 共用同一纯函数
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
  return `p_${clean || 'custom'}_${hash}`;
}

const KIMI_PROVIDER_SLUG_RE = /^p_([A-Za-z0-9_-]+)_([0-9a-f]{8})$/i;

/**
 * 将工作台自定义模型 ID（`custom:<providerId>:<model>`）映射为 Kimi Code config.toml 里的模型别名。
 */
export function toKimiModelAlias(customModelId) {
  const raw = String(customModelId || '').trim();
  if (!raw.startsWith('custom:')) return raw;
  const [, providerId, ...rest] = raw.split(':');
  const model = rest.join(':').trim();
  if (!providerId || !model) return '';
  return `${sanitizeKimiProviderSlug(providerId)}/${model}`;
}

/**
 * 将 Kimi Code config.toml 模型别名（`p_<providerSlug>_<hash>/<model>`）反向还原为
 * 工作台标准自定义模型 ID（`custom:<providerId>:<model>`）。非 Kimi 别名原样返回。
 */
export function fromKimiModelAlias(alias, customProviders = []) {
  const raw = String(alias || '').trim();
  if (!raw || raw.startsWith('custom:')) return raw;
  const slashIdx = raw.indexOf('/');
  if (slashIdx <= 0) return raw;
  const slug = raw.slice(0, slashIdx).trim();
  const model = raw.slice(slashIdx + 1).trim();
  if (!slug || !model) return raw;
  const m = slug.match(KIMI_PROVIDER_SLUG_RE);
  if (!m) return raw;
  const list = Array.isArray(customProviders) ? customProviders : [];
  for (const p of list) {
    if (!p || typeof p !== 'object' || !p.id) continue;
    if (sanitizeKimiProviderSlug(p.id) === slug) {
      return `custom:${p.id}:${model}`;
    }
  }
  const fallbackId = m[1];
  if (sanitizeKimiProviderSlug(fallbackId) === slug) {
    return `custom:${fallbackId}:${model}`;
  }
  return raw;
}

export function resolveKimiHomeDir(DATA_DIR) {
  return path.join(path.resolve(String(DATA_DIR || 'data')), 'kimi-home');
}

function formatHookCmd(nodeExe, scriptPath, extraArgs = []) {
  const quote = (s) => {
    const str = String(s ?? '');
    return /[\s\u0080-\uffff]/.test(str) ? `"${str.replace(/"/g, '\\"')}"` : str;
  };
  return [quote(nodeExe), quote(scriptPath), ...extraArgs.map(quote)].join(' ');
}

/**
 * 根据工作台的 `settings.customProviders` 生成隔离的 Kimi Code `config.toml`：
 * - 统一托管在 `<DATA_DIR>/kimi-home/config.toml`（通过 `KIMI_CODE_HOME` 环境变量隔离，不污染用户全局 `~/.kimi-code`）
 * - 自动映射 OpenAI / OpenAI Responses / Anthropic / Google GenAI / Kimi 五种协议及上下文/思考档位
 * - 注入与反重力对齐的钩子（前端改前自动抓拍、提交前防漏密钥、模块索引同步与技能提醒）
 * - 禁止 Kimi Code 原生 `AskUserQuestion`，统一由工作台 `agy-ask` 交互卡片承接
 */
export function buildKimiConfigToml({
  ROOT_DIR = '',
  CFG = {},
  settings = {},
  nodeExe = process.execPath,
} = {}) {
  const providers = Array.isArray(settings?.customProviders) ? settings.customProviders : [];
  const lines = [];
  const modelEntries = [];
  const providerBlocks = [];
  const seenProviderSlugs = new Set();
  const seenModelAliases = new Set();

  for (const p of providers) {
    if (!p || typeof p !== 'object' || !p.id || !p.baseUrl) continue;
    const slug = sanitizeKimiProviderSlug(p.id);
    if (seenProviderSlugs.has(slug)) continue;
    seenProviderSlugs.add(slug);

    const rawTypeLower = String(p.type || 'openai').trim().toLowerCase();
    const pType = normalizeKimiProviderType(p.type, p.baseUrl);
    const baseUrl = normalizeKimiProviderBaseUrl(pType, p.baseUrl);
    const apiKey = String(p.apiKey || '').trim();
    const modelProtocolOverride = pType === 'kimi' && rawTypeLower === 'openai_responses' ? 'openai_responses' : '';

    const pLines = [
      `[providers.${escapeTomlKey(slug)}]`,
      `type = ${escapeTomlString(pType)}`,
      `base_url = ${escapeTomlString(baseUrl)}`,
      `api_key = ${escapeTomlString(apiKey || 'sk-empty')}`,
    ];
    const hdrPairs = (p.headers && typeof p.headers === 'object' && !Array.isArray(p.headers))
      ? Object.entries(p.headers).filter(([k, v]) => String(k || '').trim() && v !== undefined && v !== null)
      : [];
    // Kimi Coding 端点走 anthropic 协议时不会自动附加 KimiCLI 头，缺 User-Agent 会被上游拦截，此处自动补全
    if (pType === 'anthropic' && /api\.kimi\.(?:com|ai)\/coding/i.test(baseUrl)
      && !hdrPairs.some(([k]) => String(k).toLowerCase() === 'user-agent')) {
      hdrPairs.push(['User-Agent', 'KimiCLI/1.28.0']);
    }
    if (hdrPairs.length) {
      pLines.push(`[providers.${escapeTomlKey(slug)}.custom_headers]`);
      for (const [k, v] of hdrPairs) {
        pLines.push(`${escapeTomlKey(k)} = ${escapeTomlString(v)}`);
      }
    }
    providerBlocks.push(pLines.join('\n'));

    for (const m of (Array.isArray(p.models) ? p.models : [])) {
      const mid = String(typeof m === 'string' ? m : (m?.model || m?.id || '')).trim();
      if (!mid) continue;
      const alias = `${slug}/${mid}`;
      if (seenModelAliases.has(alias)) continue;
      seenModelAliases.add(alias);

      const meta = (typeof m === 'object' && m) ? m : null;
      const customId = `custom:${p.id}:${mid}`;
      const displayName = String(meta?.displayName || meta?.name || mid).trim();
      const maxCtx = resolveModelMaxContext(customId, meta?.maxContextSize || 0, providers);
      const resolvedMaxCtx = Math.max(4096, Math.round(Number(maxCtx) || 200000));
      const rawMaxOut = Number(meta?.maxOutputTokens || 0);
      const inferredMaxOut = rawMaxOut > 0
        ? Math.min(resolvedMaxCtx, Math.round(rawMaxOut))
        : (pType === 'kimi' && isKimiOpenPlatformHost(baseUrl) ? inferKimiOpenPlatformOutputCap(mid, resolvedMaxCtx) : 0);
      const effInfo = resolveCustomModelEfforts(meta, mid, p.type || 'openai', p.name || '', baseUrl);
      const explicitEfforts = Array.isArray(meta?.supportEfforts)
        ? meta.supportEfforts.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
        : [];
      const effectiveEfforts = (effInfo.supportEfforts && effInfo.supportEfforts.length)
        ? effInfo.supportEfforts
        : explicitEfforts;
      const forcedThink = isForcedThinkingModel(mid, meta) || meta?.thinkingType === 'only';
      const nonOffEfforts = effectiveEfforts.filter((e) => e && e !== 'off');
      // kimi-k2.5 等二元开关思考模型有 thinking 能力但无 effort 档位：写入 capabilities=["thinking"] 且不写 support_efforts，
      // Kimi CLI 会发标准的 thinking:{type:"enabled"|"disabled"}，不会塞入开放平台不认的 effort 字段。
      const isBinaryToggleThink = /kimi-k2\.5/i.test(mid) || meta?.thinkingType === 'optional';
      const hasThinking = nonOffEfforts.length > 0 || forcedThink || meta?.supportsReasoning === true || isBinaryToggleThink;
      const caps = ['tool_use'];
      if (hasThinking) caps.push('thinking');
      // 仅当真正强制思考（或确有非空思考档位且明确不可关）时写 always_thinking，绝不因空数组误标导致档位塌缩
      if (forcedThink || (nonOffEfforts.length > 0 && !effInfo.canDisableThinking && !effectiveEfforts.includes('off'))) {
        caps.push('always_thinking');
      }
      // 保守声明识图能力：仅当显式 supportsImageIn === true 时声明 image_in，避免纯文本模型被误标识图
      if (meta?.supportsImageIn === true) caps.push('image_in');
      if (meta?.supportsVideoIn === true) caps.push('video_in');

      const mLines = [
        `[models.${escapeTomlKey(alias)}]`,
        `provider = ${escapeTomlString(slug)}`,
        `model = ${escapeTomlString(mid)}`,
        ...(modelProtocolOverride ? [`protocol = ${escapeTomlString(modelProtocolOverride)}`] : []),
        `max_context_size = ${resolvedMaxCtx}`,
        ...(inferredMaxOut > 0 ? [`max_output_size = ${inferredMaxOut}`] : []),
        `display_name = ${escapeTomlString(displayName)}`,
        `capabilities = [${caps.map(escapeTomlString).join(', ')}]`,
      ];
      const canDisable = !caps.includes('always_thinking')
        && (effInfo.canDisableThinking || effectiveEfforts.includes('off'));
      if (nonOffEfforts.length) {
        mLines.push(`support_efforts = [${nonOffEfforts.map(escapeTomlString).join(', ')}]`);
        const defCand = effInfo.defaultEffort || String(meta?.defaultEffort || '').trim().toLowerCase();
        const defEff = nonOffEfforts.includes(defCand) ? defCand : nonOffEfforts[0];
        if (defEff) mLines.push(`default_effort = ${escapeTomlString(defEff)}`);
        if (canDisable && (pType === 'openai' || pType === 'openai_responses')) {
          const customOff = meta?.effortMap?.off;
          const mappedOff = typeof customOff === 'string'
            ? customOff.trim().toLowerCase()
            : (typeof customOff?.reasoning_effort === 'string'
              ? customOff.reasoning_effort.trim().toLowerCase()
              : '');
          mLines.push(`off_effort = ${escapeTomlString(mappedOff || 'none')}`);
        }
      }
      modelEntries.push({ alias, text: mLines.join('\n') });
    }
  }

  // 默认模型：优先命中 settings.defaultModel（若是自定义模型），否则取首个已配置自定义模型
  let defaultAlias = '';
  if (settings?.defaultModel && String(settings.defaultModel).startsWith('custom:')) {
    const candidate = toKimiModelAlias(settings.defaultModel);
    if (candidate && seenModelAliases.has(candidate)) defaultAlias = candidate;
  }
  if (!defaultAlias && modelEntries.length) defaultAlias = modelEntries[0].alias;

  lines.push('# Managed automatically by Kim OS — do not edit manually.');
  if (defaultAlias) lines.push(`default_model = ${escapeTomlString(defaultAlias)}`);
  lines.push('telemetry = false');
  lines.push('');

  // 拉长 Kimi MCP 单次工具调用超时到 5 分钟（300000ms），替代默认 60s 上限，防止慢任务被提前掐断
  lines.push('[mcp]');
  lines.push(`tool_timeout_ms = ${KIMI_MCP_TOOL_TIMEOUT_MS}`);
  lines.push('');

  // 从源头摘除 Kimi Code 与工作台 agy-ask 重叠的原生交互/子代理/计划审批工具，并保留 deny 规则防线
  const deniedNativeTools = ['AskUserQuestion', 'Agent', 'AgentSwarm', 'NotifyUser', 'ExitPlanMode'];
  lines.push('[tools]');
  lines.push(`disabled = [${deniedNativeTools.map(escapeTomlString).join(', ')}]`);
  lines.push('');
  for (const deniedTool of deniedNativeTools) {
    lines.push('[[permission.rules]]');
    lines.push('decision = "deny"');
    lines.push(`pattern = ${escapeTomlString(deniedTool)}`);
    lines.push('');
  }

  // 对齐反重力的工程纪律钩子（受 settings.disabledBuiltinHooks 统一开关控制）：注意 Kimi Code 使用 JS `new RegExp(matcher)`（不支持 `(?i)` 修饰符）
  const disabledBuiltinHooks = new Set(Array.isArray(settings?.disabledBuiltinHooks) ? settings.disabledBuiltinHooks : []);
  if (ROOT_DIR && process.env.AGY_ACP_ISOLATED !== '1') {
    const port = Number(CFG?.port || 7791);
    const uiHookPath = path.join(ROOT_DIR, 'tools', 'ui-visual-diff-hook.mjs');
    const skillHookPath = path.join(ROOT_DIR, 'tools', 'agy-skill-hooks.mjs');
    const editMatcher = '^(Write|Edit|MultiEdit|NotebookEdit|write_file|edit_file|replace_file_content|multi_replace_file_content)$';
    const shellMatcher = '^(Bash|Shell|Terminal|run_command)$';
    if (fs.existsSync(uiHookPath) && !disabledBuiltinHooks.has('agy-ui-visual-diff')) {
      lines.push('[[hooks]]');
      lines.push('event = "PreToolUse"');
      lines.push(`matcher = ${escapeTomlString(editMatcher)}`);
      lines.push(`command = ${escapeTomlString(formatHookCmd(nodeExe, uiHookPath, ['--kimi', '--port', String(port)]))}`);
      lines.push('timeout = 18');
      lines.push('');
    }
    if (fs.existsSync(skillHookPath)) {
      if (!disabledBuiltinHooks.has('agy-secret-guard')) {
        lines.push('[[hooks]]');
        lines.push('event = "PreToolUse"');
        lines.push(`matcher = ${escapeTomlString(shellMatcher)}`);
        lines.push(`command = ${escapeTomlString(formatHookCmd(nodeExe, skillHookPath, ['--kimi', '--mode', 'secret-guard']))}`);
        lines.push('timeout = 10');
        lines.push('');
      }

      if (!disabledBuiltinHooks.has('agy-skill-nudge')) {
        lines.push('[[hooks]]');
        lines.push('event = "PreToolUse"');
        lines.push(`matcher = ${escapeTomlString(editMatcher)}`);
        lines.push(`command = ${escapeTomlString(formatHookCmd(nodeExe, skillHookPath, ['--kimi', '--mode', 'skill-nudge']))}`);
        lines.push('timeout = 5');
        lines.push('');
      }

      if (!disabledBuiltinHooks.has('agy-module-index-check')) {
        lines.push('[[hooks]]');
        lines.push('event = "Stop"');
        lines.push(`command = ${escapeTomlString(formatHookCmd(nodeExe, skillHookPath, ['--kimi', '--mode', 'module-index']))}`);
        lines.push('timeout = 8');
        lines.push('');
      }

      if (!disabledBuiltinHooks.has('agy-reply-skill-check')) {
        lines.push('[[hooks]]');
        lines.push('event = "Stop"');
        lines.push(`command = ${escapeTomlString(formatHookCmd(nodeExe, skillHookPath, ['--kimi', '--mode', 'reply-skill', '--port', String(port)]))}`);
        lines.push('timeout = 6');
        lines.push('');
      }
    }
  }

  for (const blk of providerBlocks) {
    lines.push(blk);
    lines.push('');
  }
  for (const entry of modelEntries) {
    lines.push(entry.text);
    lines.push('');
  }

  const content = lines.join('\n').trimEnd() + '\n';
  const hash = crypto.createHash('sha1').update(content).digest('hex').slice(0, 16);
  return { content, hash, modelCount: modelEntries.length, defaultAlias };
}

/**
 * 将工作台自定义供应商配置同步写入 `<DATA_DIR>/kimi-home/config.toml`。
 * 仅在内容哈希变化时落盘，返回 `{ homeDir, configPath, hash, changed, modelCount }`。
 */
export function syncKimiHomeConfig({
  DATA_DIR,
  ROOT_DIR = '',
  CFG = {},
  settings = {},
  log = () => {},
} = {}) {
  const homeDir = resolveKimiHomeDir(DATA_DIR);
  const configPath = path.join(homeDir, 'config.toml');
  const built = buildKimiConfigToml({ ROOT_DIR, CFG, settings });
  fs.mkdirSync(homeDir, { recursive: true });
  let prevHash = '';
  try {
    if (fs.existsSync(configPath)) {
      const prev = fs.readFileSync(configPath, 'utf8');
      prevHash = crypto.createHash('sha1').update(prev).digest('hex').slice(0, 16);
    }
  } catch { /* ignore */ }
  const changed = prevHash !== built.hash;
  if (changed) {
    writeFileAtomicSync(configPath, built.content, { mode: 0o600 });
    log(`[kimi:config] synced ${built.modelCount} custom model(s) -> ${configPath}`);
  }
  return {
    homeDir,
    configPath,
    hash: built.hash,
    changed,
    modelCount: built.modelCount,
    defaultAlias: built.defaultAlias,
  };
}

/**
 * 从 Kimi Code 隔离会话目录的 `wire.jsonl` 读取该会话截至当前的累计 Token 用量。
 * 由于 `kimi acp` 的 `session/prompt` 仅返回 `stopReason` 并通过 `usage_update` 推上下文水位，
 * 网关在每轮前后读取累计快照做差值，即可把精准的输入/输出/缓存读写 Token 记入全局账本。
 */
const kimiWirePathCache = new Map(); // `${DATA_DIR}|${sid}` -> wirePath

export function resolveKimiWireFilePath(DATA_DIR, kimiSessionId) {
  const sid = String(kimiSessionId || '').trim();
  if (!DATA_DIR || !sid) return '';
  const cacheKey = `${DATA_DIR}|${sid}`;
  const cached = kimiWirePathCache.get(cacheKey);
  if (cached && fs.existsSync(cached)) return cached;

  const homeDir = resolveKimiHomeDir(DATA_DIR);
  // 优先走 session_index.jsonl 直接定位会话目录，避免每轮全目录 readdir 扫描
  const indexFile = path.join(homeDir, 'session_index.jsonl');
  try {
    if (fs.existsSync(indexFile)) {
      const rawIdx = fs.readFileSync(indexFile, 'utf8');
      const lines = rawIdx.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const ln = lines[i].trim();
        if (!ln || !ln.includes(sid)) continue;
        try {
          const obj = JSON.parse(ln);
          const idMatch = String(obj?.sessionId || obj?.session_id || obj?.id || '').trim();
          const dir = String(obj?.sessionDir || obj?.session_dir || '').trim();
          if (idMatch === sid && dir) {
            const cand = path.join(dir, 'agents', 'main', 'wire.jsonl');
            if (fs.existsSync(cand)) {
              kimiWirePathCache.set(cacheKey, cand);
              return cand;
            }
          }
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }

  const sessionsRoot = path.join(homeDir, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return '';
  try {
    for (const wdEnt of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!wdEnt.isDirectory() || wdEnt.name.startsWith('.')) continue;
      const cand = path.join(sessionsRoot, wdEnt.name, sid, 'agents', 'main', 'wire.jsonl');
      if (fs.existsSync(cand)) {
        kimiWirePathCache.set(cacheKey, cand);
        return cand;
      }
    }
  } catch { /* ignore */ }
  return '';
}

function parseKimiWireUsageLines(text, opts = {}) {
  const splitSessionCompaction = opts.splitSessionCompaction !== false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let seen = false;
  const compactionUsages = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('usage')) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    // 跳过预判/预测作用域的内部用量，仅统计真实对话推理消耗
    const scope = String(obj?.usageScope || obj?.usage_scope || obj?.payload?.usageScope || '').trim().toLowerCase();
    if (scope === 'prediction') continue;
    const u = obj?.usage || obj?.payload?.usage || obj?.data?.usage || obj?.message?.usage || null;
    if (!u || typeof u !== 'object') continue;
    const inOther = finiteNonNegNum(u.inputOther ?? u.input_other ?? u.inputTokens ?? u.input_tokens);
    const outTok = finiteNonNegNum(u.output ?? u.outputTokens ?? u.output_tokens);
    const cRead = finiteNonNegNum(u.inputCacheRead ?? u.input_cache_read ?? u.cachedReadTokens ?? u.cache_read_input_tokens);
    const cWrite = finiteNonNegNum(u.inputCacheCreation ?? u.input_cache_creation ?? u.cachedWriteTokens ?? u.cache_creation_input_tokens);
    if (inOther > 0 || outTok > 0 || cRead > 0 || cWrite > 0) {
      const lineUsage = {
        inputTokens: inOther,
        outputTokens: outTok,
        cachedReadTokens: cRead,
        cachedWriteTokens: cWrite,
        totalTokens: inOther + outTok + cRead + cWrite,
      };
      if (splitSessionCompaction && scope === 'session') {
        compactionUsages.push({
          model: String(obj?.model || obj?.payload?.model || obj?.usageModel || ''),
          usage: lineUsage,
        });
        continue;
      }
      seen = true;
      inputTokens += inOther;
      outputTokens += outTok;
      cachedReadTokens += cRead;
      cachedWriteTokens += cWrite;
    }
  }
  const usage = !seen ? null : {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    totalTokens: inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens,
  };
  return { usage, compactionUsages };
}

/**
 * 按字节偏移增量读取 Kimi Code `wire.jsonl` 的新增 Token 用量（半行安全、O(新增字节)、过滤 prediction）。
 * 返回 `{ usage, nextOffset }`；文件被重建/截断时自动从 0 读取新文件。
 */
export function readKimiUsageDeltaFromOffset(DATA_DIR, kimiSessionId, offsetBytes = 0, opts = {}) {
  const safeOffset = Math.max(0, Math.floor(Number(offsetBytes) || 0));
  const wirePath = resolveKimiWireFilePath(DATA_DIR, kimiSessionId);
  if (!wirePath) return { usage: null, nextOffset: safeOffset, compactionUsages: [] };
  try {
    const st = fs.statSync(wirePath);
    const fileSize = Number(st.size || 0);
    let start = safeOffset;
    if (fileSize < start) start = 0;
    if (fileSize <= start) return { usage: null, nextOffset: start, compactionUsages: [] };

    const len = fileSize - start;
    const buf = Buffer.allocUnsafe(len);
    const fd = fs.openSync(wirePath, 'r');
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buf, 0, len, start);
    } finally {
      fs.closeSync(fd);
    }
    if (bytesRead <= 0) return { usage: null, nextOffset: start, compactionUsages: [] };
    const slice = buf.subarray(0, bytesRead);
    // 仅解析最后一个 0x0A（换行字节）前的完整行，防半行 JSON 写入与 UTF-8 截断
    const lastNl = slice.lastIndexOf(0x0a);
    let completeSlice = slice;
    let nextOffset = start + bytesRead;
    if (lastNl >= 0) {
      completeSlice = slice.subarray(0, lastNl + 1);
      nextOffset = start + lastNl + 1;
    } else {
      // 文件尾单行无换行时尝试解析；若半行则不推进游标等下一次补全
      const rawTail = slice.toString('utf8').trim();
      if (!rawTail) return { usage: null, nextOffset, compactionUsages: [] };
      try { JSON.parse(rawTail); } catch { return { usage: null, nextOffset: start, compactionUsages: [] }; }
    }
    const { usage, compactionUsages } = parseKimiWireUsageLines(completeSlice.toString('utf8'), opts);
    return { usage, nextOffset, compactionUsages };
  } catch {
    return { usage: null, nextOffset: safeOffset, compactionUsages: [] };
  }
}

export function getKimiWireFileSize(DATA_DIR, kimiSessionId) {
  const wirePath = resolveKimiWireFilePath(DATA_DIR, kimiSessionId);
  if (!wirePath) return 0;
  let fd = -1;
  try {
    const fileSize = Math.max(0, Number(fs.statSync(wirePath).size || 0));
    if (fileSize <= 0) return 0;
    // 确保起始偏移落在完整换行边界（0x0A 之后），防止恰好落在半行中间导致后续增量读吞掉整条记录
    fd = fs.openSync(wirePath, 'r');
    const tailLen = Math.min(fileSize, 65536);
    const tailStart = fileSize - tailLen;
    const buf = Buffer.allocUnsafe(tailLen);
    const n = fs.readSync(fd, buf, 0, tailLen, tailStart);
    if (n <= 0) return 0;
    if (buf[n - 1] === 0x0a) return fileSize;
    const lastNl = buf.subarray(0, n).lastIndexOf(0x0a);
    if (lastNl >= 0) return tailStart + lastNl + 1;
    return tailStart === 0 ? 0 : fileSize;
  } catch {
    return 0;
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/**
 * 增量读取 Kimi Code `wire.jsonl` 中新完成的 `step.end` 记录。
 * 每条包含上游精确的单步输出 token、输入/缓存 token（合计即该步后的真实上下文水位）、
 * `llmFirstTokenLatencyMs` 与 `llmStreamDurationMs` 解码耗时。
 */
export function readKimiStepEndDeltaFromOffset(DATA_DIR, kimiSessionId, offsetBytes = 0) {
  const safeOffset = Math.max(0, Math.floor(Number(offsetBytes) || 0));
  const wirePath = resolveKimiWireFilePath(DATA_DIR, kimiSessionId);
  if (!wirePath) return { steps: [], nextOffset: safeOffset };
  try {
    const fileSize = Math.max(0, Number(fs.statSync(wirePath).size || 0));
    let start = safeOffset;
    if (fileSize < start) start = 0;
    if (fileSize <= start) return { steps: [], nextOffset: start };
    const len = fileSize - start;
    const buf = Buffer.allocUnsafe(len);
    const fd = fs.openSync(wirePath, 'r');
    let bytesRead = 0;
    try { bytesRead = fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
    if (bytesRead <= 0) return { steps: [], nextOffset: start };
    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);
    let completeSlice = slice;
    let nextOffset = start + bytesRead;
    if (lastNl >= 0) {
      completeSlice = slice.subarray(0, lastNl + 1);
      nextOffset = start + lastNl + 1;
    } else {
      const tail = slice.toString('utf8').trim();
      if (tail) {
        try { JSON.parse(tail); } catch { return { steps: [], nextOffset: start }; }
      }
    }
    const steps = [];
    for (const line of completeSlice.toString('utf8').split(/\r?\n/)) {
      if (!line || !line.includes('context.append_loop_event') || !line.includes('"step.end"')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const ev = obj?.type === 'context.append_loop_event' ? obj.event : (obj?.event?.type === 'step.end' ? obj.event : null);
      if (!ev || ev.type !== 'step.end') continue;
      const u = ev.usage || {};
      const inOther = finiteNonNegNum(u.inputOther ?? u.input_other ?? u.inputTokens ?? u.input_tokens);
      const cRead = finiteNonNegNum(u.inputCacheRead ?? u.input_cache_read ?? u.cachedReadTokens ?? u.cache_read_input_tokens);
      const cWrite = finiteNonNegNum(u.inputCacheCreation ?? u.input_cache_creation ?? u.cachedWriteTokens ?? u.cache_creation_input_tokens);
      const outTok = finiteNonNegNum(u.output ?? u.outputTokens ?? u.output_tokens);
      const rawTtft = Number(ev.llmFirstTokenLatencyMs ?? ev.llmServerFirstTokenMs);
      const rawDec = Number(ev.llmStreamDurationMs ?? ev.llmServerDecodeMs);
      steps.push({
        id: String(ev.uuid || ''),
        time: Number(obj.time || 0),
        inputTokens: inOther,
        outputTokens: outTok,
        cachedReadTokens: cRead,
        cachedWriteTokens: cWrite,
        contextUsed: inOther + cRead + cWrite + outTok,
        ttftMs: Number.isFinite(rawTtft) && rawTtft >= 0 ? Math.round(rawTtft) : null,
        decodeMs: Number.isFinite(rawDec) && rawDec >= 0 ? Math.round(rawDec) : null,
      });
    }
    return { steps, nextOffset };
  } catch {
    return { steps: [], nextOffset: safeOffset };
  }
}

export function readKimiLifecycleDeltaFromOffset(DATA_DIR, kimiSessionId, offsetBytes = 0) {
  const wirePath = resolveKimiWireFilePath(DATA_DIR, kimiSessionId);
  const safeOffset = Math.max(0, Math.floor(Number(offsetBytes) || 0));
  const empty = {
    startedPromptIds: [],
    endedPromptIds: [],
    startedTurnIds: [],
    endedTurnIds: [],
    startedTaskIds: [],
    terminatedTaskIds: [],
    terminatedDetachedTaskIds: [],
    turnContinuation: false,
    cancelled: false,
    nextOffset: safeOffset,
  };
  if (!wirePath) return empty;
  try {
    const fileSize = Math.max(0, Number(fs.statSync(wirePath).size || 0));
    let start = safeOffset;
    if (fileSize < start) start = 0;
    if (fileSize <= start) return { ...empty, nextOffset: start };
    const buf = Buffer.allocUnsafe(fileSize - start);
    const fd = fs.openSync(wirePath, 'r');
    let bytesRead = 0;
    try { bytesRead = fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    if (bytesRead <= 0) return { ...empty, nextOffset: start };
    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);
    let completeSlice = slice;
    let nextOffset = start + bytesRead;
    if (lastNl >= 0) {
      completeSlice = slice.subarray(0, lastNl + 1);
      nextOffset = start + lastNl + 1;
    } else {
      const tail = slice.toString('utf8').trim();
      if (tail) {
        try { JSON.parse(tail); } catch { return { ...empty, nextOffset: start }; }
      }
    }
    const startedPromptIds = [];
    const endedPromptIds = [];
    const startedTurnIds = [];
    const endedTurnIds = [];
    const startedTaskIds = [];
    const terminatedTaskIds = [];
    const terminatedDetachedTaskIds = [];
    let turnContinuation = false;
    let cancelled = false;
    for (const line of completeSlice.toString('utf8').split(/\r?\n/)) {
      if (!line) continue;
      if (line.includes('"task.started"')) {
        try {
          const obj = JSON.parse(line);
          // 前台命令超时自动转后台时，task.started 初始为 detached:false 且不会补发第二条 task.started，
          // 因此记录所有 running 态任务，由对应的 task.terminated 统一消账。
          if (obj?.type === 'task.started' && obj.info?.taskId && obj.info.status === 'running') {
            startedTaskIds.push(String(obj.info.taskId));
          }
        } catch { /* ignore */ }
      } else if (line.includes('"task.terminated"')) {
        try {
          const obj = JSON.parse(line);
          if (obj?.type === 'task.terminated' && obj.info?.taskId) {
            const tid = String(obj.info.taskId);
            terminatedTaskIds.push(tid);
            if (obj.info.detached !== false) terminatedDetachedTaskIds.push(tid);
          }
        } catch { /* ignore */ }
      } else if (line.includes('"turn.prompt"')) {
        try {
          const obj = JSON.parse(line);
          if (obj?.type === 'turn.prompt' && obj.promptId != null) startedPromptIds.push(String(obj.promptId));
        } catch { /* ignore */ }
      } else if (line.includes('"prompt.completed"') || line.includes('"prompt.cancelled"') || line.includes('"prompt.failed"') || line.includes('"prompt.aborted"')) {
        try {
          const obj = JSON.parse(line);
          if (/^prompt\.(completed|cancelled|failed|aborted)$/.test(String(obj?.type || '')) && obj.promptId != null) {
            endedPromptIds.push(String(obj.promptId));
          }
        } catch { /* ignore */ }
      } else if (line.includes('"prompt.steered"')) {
        try {
          const obj = JSON.parse(line);
          if (obj?.type === 'prompt.steered') turnContinuation = true;
        } catch { /* ignore */ }
      } else if (line.includes('"agent.turn.started"') || (line.includes('"context.append_loop_event"') && line.includes('"step.begin"'))) {
        try {
          const obj = JSON.parse(line);
          if (obj?.type === 'agent.turn.started' && obj.turnId != null) {
            startedTurnIds.push(String(obj.turnId));
          } else if (obj?.type === 'context.append_loop_event' && obj.event?.type === 'step.begin' && obj.event.turnId != null) {
            startedTurnIds.push(String(obj.event.turnId));
          }
        } catch { /* ignore */ }
      } else if (line.includes('"turn.ended"') || line.includes('"agent.turn.ended"')) {
        try {
          const obj = JSON.parse(line);
          if ((obj?.type === 'turn.ended' || obj?.type === 'agent.turn.ended') && obj.turnId != null) {
            endedTurnIds.push(String(obj.turnId));
            if (obj.continuation === 'turn' && obj.reason !== 'cancelled') {
              turnContinuation = true;
            }
          }
        } catch { /* ignore */ }
      } else if (line.includes('"turn.cancel"')) {
        try {
          const obj = JSON.parse(line);
          if (obj?.type === 'turn.cancel') cancelled = true;
        } catch { /* ignore */ }
      }
    }
    return {
      startedPromptIds,
      endedPromptIds,
      startedTurnIds,
      endedTurnIds,
      startedTaskIds,
      terminatedTaskIds,
      terminatedDetachedTaskIds,
      turnContinuation,
      cancelled,
      nextOffset,
    };
  } catch {
    return empty;
  }
}

/**
 * 监听单个日志/线文件追加与重建（监听父目录以兼容文件尚未创建及 Windows 原子重命名），
 * 命中后经极短防抖立刻回调，并配低频 fallbackMs 兜底应对 Windows fs.watch 偶发漏事件。
 */
export function createFileChangeNotifier(filePath, onChange, { fallbackMs = 5000, debounceMs = 15 } = {}) {
  const target = String(filePath || '').trim();
  const dir = target ? path.dirname(target) : '';
  const baseLower = target ? path.basename(target).toLowerCase() : '';
  let closed = false;
  let watcher = null;
  let debounceTimer = null;
  let fallbackTimer = null;

  const fire = () => {
    if (closed) return;
    try { onChange?.(); } catch { /* ignore */ }
  };

  const schedule = () => {
    if (closed) return;
    if (debounceMs <= 0) {
      fire();
      return;
    }
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      fire();
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const tryBindWatcher = () => {
    if (closed || watcher || !dir) return Boolean(watcher);
    try {
      if (!fs.existsSync(dir)) return false;
      watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
        if (closed) return;
        if (filename && String(filename).toLowerCase() !== baseLower) return;
        schedule();
      });
      watcher.on('error', () => {
        try { watcher?.close(); } catch { /* ignore */ }
        watcher = null;
      });
      return true;
    } catch {
      watcher = null;
      return false;
    }
  };

  const bound = tryBindWatcher();
  if (Number(fallbackMs) > 0) {
    fallbackTimer = setInterval(() => {
      if (closed) return;
      if (!watcher && dir) tryBindWatcher();
      fire();
    }, Math.max(50, Number(fallbackMs)));
    fallbackTimer.unref?.();
  }

  return {
    get watching() { return Boolean(watcher); },
    bound,
    close() {
      if (closed) return;
      closed = true;
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
      if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; }
      if (watcher) {
        try { watcher.close(); } catch { /* ignore */ }
        watcher = null;
      }
    },
  };
}

/**
 * 等待 Kimi Code 内核完成自身原生后台生命周期（后台命令、prompt.steered / continuation=turn 触发的自动续跑回合、内核压缩）。
 * 主会话（acp-turn-runner）与子代理（subagent-runtime）共用同一套状态机，绝不抢等网关托管的 subagent_run。
 */
export async function waitForKimiWireLifecycle({
  dataDir = '',
  cursor = null,
  maxWaitMs = 1800000,
  pollIntervalMs = 500,
  wirePollMinMs = 200,
  settleWindowMs = 1200,
  staleOpenPromptMs = 120000,
  staleBgAfterFinalMs = 15000,
  hadTools = false,
  signal = null,
  isCancelled = () => false,
  isCompacting = () => false,
  hasActiveTools = () => false,
  hasSubstantialFinalText = () => false,
  bindStreamActivity = null,
  onProgress = null,
  onWaitDetail = null,
  onStaleBreak = null,
  getSleepAbort = null,
  cleanupSleepAbort = null,
} = {}) {
  const runningTaskIds = new Set();
  if (!cursor?.sid || isCancelled() || signal?.aborted) {
    return { waited: false, staleBreak: false, runningTaskIds };
  }
  const pendingPromptIds = new Set();
  const activeTurnIds = new Set();
  const startedAt = Date.now();
  const deadlineAt = startedAt + Math.min(1800000, Math.max(1000, Number(maxWaitMs) || 1800000));
  const safePollMs = Math.max(20, Number(pollIntervalMs) || 500);
  const safeWirePollMinMs = Math.max(0, Number(wirePollMinMs) || 0);
  const safeSettleMs = Math.max(0, Number(settleWindowMs) || 0);
  // 前台 prompt.completed 异步刷盘宽限：在此窗口内若无任何真实后台任务/续跑，仅静默快轮询，不误报“后台通知唤醒”
  const FLUSH_GRACE_MS = 500;
  // 本轮调用过工具/启动过任务时，在关闭会话前留极短确认窗，接住 prompt.completed 后 6~50ms 才落盘的 turn 1 续跑
  const TOOL_CONTINUATION_MICRO_SETTLE_MS = 180;
  let quietSince = 0;
  let lastWirePollAt = 0;
  let sawBgOrContinuation = false;
  let sawAnyTask = false;
  let lastStreamActivityAt = 0;
  let lastWireProgressAt = startedAt;
  let lastDetail = '';
  let staleBreak = false;
  let wakeCurrentSleep = null;
  let pendingFileWake = false;

  const wirePath = resolveKimiWireFilePath(dataDir, cursor.sid);
  const wireNotifier = wirePath
    ? createFileChangeNotifier(wirePath, () => {
        if (typeof wakeCurrentSleep === 'function') wakeCurrentSleep();
        else pendingFileWake = true;
      }, { fallbackMs: 0, debounceMs: 12 })
    : null;

  const unbindStream = typeof bindStreamActivity === 'function'
    ? bindStreamActivity(() => {
        const nowCb = Date.now();
        lastStreamActivityAt = nowCb;
        lastWireProgressAt = nowCb;
        sawBgOrContinuation = true;
        quietSince = 0;
        if (typeof wakeCurrentSleep === 'function') wakeCurrentSleep();
      })
    : null;

  const pollLifecycle = (force = false) => {
    const nowMs = Date.now();
    if (!force && safeWirePollMinMs > 0 && nowMs - lastWirePollAt < safeWirePollMinMs) return false;
    lastWirePollAt = nowMs;
    const prevOffset = cursor.offset;
    const delta = readKimiLifecycleDeltaFromOffset(dataDir, cursor.sid, cursor.offset);
    const progressed = Boolean(
      delta.nextOffset > prevOffset
      || delta.startedPromptIds.length
      || delta.endedPromptIds.length
      || delta.startedTurnIds.length
      || delta.endedTurnIds.length
      || delta.startedTaskIds.length
      || delta.terminatedTaskIds.length
      || delta.turnContinuation,
    );
    cursor.offset = delta.nextOffset;
    for (const id of delta.startedPromptIds) pendingPromptIds.add(id);
    for (const id of delta.endedPromptIds) pendingPromptIds.delete(id);
    for (const id of delta.startedTurnIds) activeTurnIds.add(id);
    for (const id of delta.endedTurnIds) activeTurnIds.delete(id);
    for (const id of delta.startedTaskIds) runningTaskIds.add(id);
    for (const id of delta.terminatedTaskIds) runningTaskIds.delete(id);
    if (delta.startedTaskIds.length > 0 || delta.terminatedTaskIds.length > 0) {
      sawAnyTask = true;
    }
    if (delta.terminatedDetachedTaskIds.length > 0 || runningTaskIds.size > 0 || delta.turnContinuation) {
      sawBgOrContinuation = true;
    }
    if (delta.cancelled) {
      pendingPromptIds.clear();
      activeTurnIds.clear();
    }
    if (typeof onProgress === 'function') {
      onProgress({ delta, progressed, pendingPromptIds, activeTurnIds, runningTaskIds });
    }
    if (progressed) lastWireProgressAt = nowMs;
    return progressed;
  };

  try {
    pollLifecycle(true);
    while (!isCancelled() && !signal?.aborted && Date.now() < deadlineAt) {
      const nowLoop = Date.now();
      const hasOpenPrompts = pendingPromptIds.size > 0 || activeTurnIds.size > 0;
      const hasBgCommands = runningTaskIds.size > 0;
      const hasRecentStream = Boolean(lastStreamActivityAt && (nowLoop - lastStreamActivityAt) < 1200);
      const activeToolBusy = Boolean((hasOpenPrompts || hasRecentStream) && hasActiveTools());
      const kernelCompacting = Boolean(isCompacting());
      const inInitialFlushGrace = Boolean(
        !sawBgOrContinuation
        && !hasBgCommands
        && !kernelCompacting
        && !hasRecentStream
        && (nowLoop - startedAt) < FLUSH_GRACE_MS,
      );
      const staleOpenPromptOnly = Boolean(
        hasOpenPrompts
        && !kernelCompacting
        && !hasBgCommands
        && !hasRecentStream
        && (nowLoop - lastWireProgressAt) >= staleOpenPromptMs,
      );
      const staleBgAfterFinalReply = Boolean(
        hasBgCommands
        && !kernelCompacting
        && Boolean(hasSubstantialFinalText())
        && !hasOpenPrompts
        && !hasRecentStream
        && (nowLoop - lastWireProgressAt) >= staleBgAfterFinalMs,
      );
      if (staleOpenPromptOnly || staleBgAfterFinalReply) {
        staleBreak = true;
        if (typeof onStaleBreak === 'function') {
          onStaleBreak({
            pendingPromptIds,
            activeTurnIds,
            runningTaskIds,
            idleMs: nowLoop - lastWireProgressAt,
          });
        }
        break;
      }
      const stillBusy = hasOpenPrompts || hasBgCommands || activeToolBusy || hasRecentStream || kernelCompacting;
      // 有 fs.watch 实时事件唤醒时，长等待阶段用低频安全网（至多 5 秒）替代 500ms 高频扫盘，
      // 同时不延后 stale/deadline 边界，并在文件落盘后 12ms 内立刻唤醒。
      const watchingWire = Boolean(wireNotifier?.watching);
      const nextStaleLimitMs = hasOpenPrompts
        ? Math.max(50, staleOpenPromptMs - (nowLoop - lastWireProgressAt))
        : (hasBgCommands && hasSubstantialFinalText()
          ? Math.max(50, staleBgAfterFinalMs - (nowLoop - lastWireProgressAt))
          : 5000);
      let stepSleepMs = watchingWire
        ? Math.max(safePollMs, Math.min(5000, nextStaleLimitMs, Math.max(50, deadlineAt - nowLoop)))
        : safePollMs;
      if (!stillBusy) {
        if (!quietSince) quietSince = nowLoop;
        // 仅在真正观察到后台任务/续跑/流式续写时启用完整静默确认窗；
        // 普通无后台回合若调用过工具/命令仅留 180ms 微确认窗以接住 prompt.completed 后瞬发的 turn 1，否则 0ms 立刻结束。
        const settleMs = (lastDetail || sawBgOrContinuation)
          ? safeSettleMs
          : ((hadTools || sawAnyTask) ? Math.min(safeSettleMs, TOOL_CONTINUATION_MICRO_SETTLE_MS) : 0);
        if (nowLoop - quietSince >= settleMs) break;
        const remainSettleMs = Math.max(15, settleMs - (nowLoop - quietSince));
        stepSleepMs = (!lastDetail && !sawBgOrContinuation)
          ? Math.min(watchingWire ? remainSettleMs : 35, remainSettleMs)
          : Math.min(watchingWire ? remainSettleMs : safePollMs, remainSettleMs);
      } else {
        quietSince = 0;
        if (inInitialFlushGrace) {
          // 刚拿到 session/prompt 返回、仅等待 wire 异步刷出 prompt.completed：事件唤醒为主，快宽限不误报后台唤醒
          const remainGraceMs = Math.max(15, FLUSH_GRACE_MS - (nowLoop - startedAt));
          stepSleepMs = watchingWire ? remainGraceMs : Math.min(45, remainGraceMs);
        } else {
          sawBgOrContinuation = true;
          const detail = hasBgCommands
            ? `等待 ${runningTaskIds.size} 个后台任务完成后继续汇总…`
            : '后台通知已唤醒模型，正在继续执行…';
          if (detail !== lastDetail) {
            lastDetail = detail;
            if (typeof onWaitDetail === 'function') {
              onWaitDetail(detail, { pendingPromptIds, activeTurnIds, runningTaskIds });
            }
          }
        }
      }
      let wokeByEvent = false;
      if (pendingFileWake) {
        pendingFileWake = false;
        wokeByEvent = true;
      } else {
        await new Promise((resWait) => {
          const ac = typeof getSleepAbort === 'function' ? getSleepAbort() : null;
          const signals = [ac?.signal, signal].filter(Boolean);
          if (signals.some((sig) => sig.aborted)) return resWait();
          let done = false;
          const finish = (fromEvent = false) => {
            if (done) return;
            done = true;
            if (fromEvent) wokeByEvent = true;
            if (wakeCurrentSleep === wakeFn) wakeCurrentSleep = null;
            clearTimeout(timer);
            for (const sig of signals) {
              try { sig.removeEventListener('abort', onAbort); } catch { /* ignore */ }
            }
            resWait();
          };
          const wakeFn = () => finish(true);
          const onAbort = () => finish(false);
          wakeCurrentSleep = wakeFn;
          const timer = setTimeout(() => finish(false), stepSleepMs);
          for (const sig of signals) sig.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (isCancelled() || signal?.aborted) break;
      pollLifecycle(wokeByEvent || stepSleepMs < safeWirePollMinMs);
    }
  } finally {
    wakeCurrentSleep = null;
    if (wireNotifier) {
      try { wireNotifier.close(); } catch { /* ignore */ }
    }
    if (typeof unbindStream === 'function') {
      try { unbindStream(); } catch { /* ignore */ }
    }
    if (typeof cleanupSleepAbort === 'function') {
      try { cleanupSleepAbort(); } catch { /* ignore */ }
    }
  }
  return { waited: Boolean(lastDetail), staleBreak, runningTaskIds };
}

export function readKimiCompactionDeltaFromOffset(DATA_DIR, kimiSessionId, offsetBytes = 0) {
  const wirePath = resolveKimiWireFilePath(DATA_DIR, kimiSessionId);
  const safeOffset = Math.max(0, Math.floor(Number(offsetBytes) || 0));
  const empty = {
    begun: false,
    completed: false,
    applied: false,
    failed: '',
    summary: '',
    tokensAfter: 0,
    usage: null,
    usageModel: '',
    nextOffset: safeOffset,
  };
  if (!wirePath) return empty;
  try {
    const fileSize = Math.max(0, Number(fs.statSync(wirePath).size || 0));
    let start = safeOffset;
    if (fileSize < start) start = 0;
    if (fileSize <= start) return { ...empty, nextOffset: start };
    const buf = Buffer.allocUnsafe(fileSize - start);
    const fd = fs.openSync(wirePath, 'r');
    let bytesRead = 0;
    try { bytesRead = fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    if (bytesRead <= 0) return { ...empty, nextOffset: start };
    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);
    let completeSlice = slice;
    let nextOffset = start + bytesRead;
    if (lastNl >= 0) {
      completeSlice = slice.subarray(0, lastNl + 1);
      nextOffset = start + lastNl + 1;
    } else {
      const tail = slice.toString('utf8').trim();
      if (tail) {
        try { JSON.parse(tail); } catch { return { ...empty, nextOffset: start }; }
      }
    }
    let begun = false;
    let completed = false;
    let applied = false;
    let failed = '';
    let summary = '';
    let tokensAfter = 0;
    let usage = null;
    let usageModel = '';
    for (const line of completeSlice.toString('utf8').split(/\r?\n/)) {
      if (!line) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const t = String(obj?.type || '');
      if (t === 'full_compaction.begin') {
        begun = true;
      } else if (t === 'full_compaction.complete') {
        completed = true;
      } else if (t === 'full_compaction.cancel') {
        failed = String(obj?.reason || obj?.error || obj?.message || '已取消上下文压缩').trim();
      } else if (t === 'context.apply_compaction') {
        applied = true;
        const sTxt = String(obj?.summary || obj?.contextSummary || '').trim();
        if (sTxt) summary = sTxt;
        const ta = finiteNonNegNum(obj?.tokensAfter);
        if (ta > 0) tokensAfter = ta;
      } else if (t === 'usage.record' && obj?.usage && typeof obj.usage === 'object') {
        const scope = String(obj?.usageScope || obj?.usage_scope || '').trim().toLowerCase();
        if (scope === 'prediction') continue;
        const u = obj.usage;
        const inOther = finiteNonNegNum(u.inputOther ?? u.input_other ?? u.inputTokens ?? u.input_tokens);
        const outTok = finiteNonNegNum(u.output ?? u.outputTokens ?? u.output_tokens);
        const cRead = finiteNonNegNum(u.inputCacheRead ?? u.input_cache_read ?? u.cachedReadTokens ?? u.cache_read_input_tokens);
        const cWrite = finiteNonNegNum(u.inputCacheCreation ?? u.input_cache_creation ?? u.cachedWriteTokens ?? u.cache_creation_input_tokens);
        const total = inOther + outTok + cRead + cWrite;
        if (total > 0) {
          usage = {
            inputTokens: (usage?.inputTokens || 0) + inOther,
            outputTokens: (usage?.outputTokens || 0) + outTok,
            cachedReadTokens: (usage?.cachedReadTokens || 0) + cRead,
            cachedWriteTokens: (usage?.cachedWriteTokens || 0) + cWrite,
            totalTokens: (usage?.totalTokens || 0) + total,
          };
          if (obj.model) usageModel = String(obj.model);
        }
      }
    }
    return { begun, completed, applied, failed, summary, tokensAfter, usage, usageModel, nextOffset };
  } catch {
    return empty;
  }
}

export function readKimiSessionCumulativeUsage(DATA_DIR, kimiSessionId) {
  const wirePath = resolveKimiWireFilePath(DATA_DIR, kimiSessionId);
  if (!wirePath) return null;
  let fd = -1;
  try {
    const fileSize = Math.max(0, Number(fs.statSync(wirePath).size || 0));
    if (fileSize <= 0) return null;
    // 分块 256KB 流式扫描并仅过滤含 usage 字段的行，避免 50MB 级 wire.jsonl 整文件 readFileSync 阻塞主线程
    const CHUNK = 256 * 1024;
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, fileSize));
    const usageLines = [];
    let pos = 0;
    let carry = Buffer.alloc(0);
    fd = fs.openSync(wirePath, 'r');
    while (pos < fileSize) {
      const toRead = Math.min(buf.length, fileSize - pos);
      const n = fs.readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;
      pos += n;
      const slice = buf.subarray(0, n);
      const combined = carry.length ? Buffer.concat([carry, slice]) : slice;
      let start = 0;
      let nl = combined.indexOf(0x0a, start);
      while (nl !== -1) {
        if (nl > start) {
          const end = combined[nl - 1] === 0x0d ? nl - 1 : nl;
          if (end > start) {
            const lineBuf = combined.subarray(start, end);
            if (lineBuf.indexOf('usage') !== -1) {
              usageLines.push(lineBuf.toString('utf8'));
            }
          }
        }
        start = nl + 1;
        nl = combined.indexOf(0x0a, start);
      }
      carry = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    }
    if (carry.length > 0 && carry.indexOf('usage') !== -1) {
      usageLines.push(carry.toString('utf8'));
    }
    if (!usageLines.length) return null;
    return parseKimiWireUsageLines(usageLines.join('\n'), { splitSessionCompaction: false }).usage;
  } catch {
    return null;
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

export function diffCumulativeUsage(before, after) {
  if (!after || typeof after !== 'object') return null;
  const b = before && typeof before === 'object' ? before : {};
  const inputTokens = Math.max(0, finiteNonNegNum(after.inputTokens) - finiteNonNegNum(b.inputTokens));
  const outputTokens = Math.max(0, finiteNonNegNum(after.outputTokens) - finiteNonNegNum(b.outputTokens));
  const cachedReadTokens = Math.max(0, finiteNonNegNum(after.cachedReadTokens) - finiteNonNegNum(b.cachedReadTokens));
  const cachedWriteTokens = Math.max(0, finiteNonNegNum(after.cachedWriteTokens) - finiteNonNegNum(b.cachedWriteTokens));
  const totalTokens = inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens;
  if (totalTokens <= 0) return null;
  return { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, totalTokens };
}
