/* Pure formatting, error-mapping, filtering, and normalization helpers for quota & token dashboard. */

export const TOKEN_WS_MIN_DISPLAY_TOKENS = 50_000_000;
export const TOKEN_HEATMAP_DAYS = 365;
export const QUOTA_AUTO_INTERVAL_MS = 5 * 60 * 1000;
export const AGY_PENDING_LOGIN_KEY = 'agy.cliPendingLogin.v1';
export const QUOTA_TAB_KEY = 'agy_acp_quota_tab';
export const QUOTA_PIN_KEY = 'agy_acp_quota_pinned_row';

export function friendlyErrorText(err, fallback = '操作失败，请稍后重试') {
  const raw = String(err?.message || err || '').trim();
  if (!raw) return fallback;
  if (/^HTTP\s*[45]\d{2}\b/i.test(raw)) return fallback;
  if (!/[\u4e00-\u9fa5]/.test(raw)) return fallback;
  const cleaned = raw.replace(/\b(Antigravity|Google|Kimi|Code|MiniMax|DeepSeek|OpenRouter|Gitee|CLI|ACP|API|Key|Token|URL)\b/gi, ' ');
  if (/\b(error|failed|exception|enoent|spawn|invalid|mismatch|unauthorized|forbidden|timeout|timed|socket|refused|network|eof|status)\b/i.test(cleaned)
    || /[a-zA-Z]{4,}(?:\s+[a-zA-Z]{2,}){1,}/.test(cleaned)) {
    return fallback;
  }
  return raw;
}

export function agyErrorMessage(err, fallback = '内核连接异常，请稍后重试') {
  const raw = String(err?.message || err || '').trim();
  if (!raw) return fallback;
  if (/当前未登录反重力/i.test(raw)) return '当前未登录反重力 CLI 账号';
  if (/启动\s*Kimi\s*Code\s*失败|spawn.*\bkimi\b/i.test(raw)) return '未检测到 Kimi Code CLI，请先执行 npm i -g @moonshot-ai/kimi-code@latest 安装';
  if (/本机未找到\s*agy|ENOENT|spawn.*agy/i.test(raw)) return '未检测到 Antigravity CLI，请先安装后再试';
  if (/Authentication required|unauthorized|401|未完成登录|登录凭据已失效/i.test(raw)) return '登录已过期，请重新登录对应内核账号';
  if (/EOF|timeout|timed out|ECONN|ENOTFOUND|network|proxy|socket|连接|超时/i.test(raw)) return '网络连接异常，请检查网络或代理后重试';
  return friendlyErrorText(raw, fallback);
}

export function quotaErrorMessage(err, kind = 'google') {
  const raw = String(err?.message || err || '').trim();
  if (!raw) return '暂未获取到额度数据，请稍后重试';
  if (/OpenDesign|vela login|控制台授权/i.test(raw)) {
    if (/API Key 无效|api key.*invalid/i.test(raw)) return 'OpenDesign API Key 无效或已过期，请在模型供应商设置中检查';
    if (/登录已过期|未登录|无权访问|vela login|授权已失效|重新授权|401|403|unauthenticated/i.test(raw)) {
      return 'OpenDesign 控制台未授权或授权已过期，点击「一键授权查看额度」即可恢复';
    }
    return raw;
  }
  if (/已退出反重力\s*CLI/i.test(raw)) return '已退出反重力 CLI 账号，请重新登录';
  if (/Authentication required|401|已过期|已失效|尚未完成登录|尚未检测到反重力\s*CLI\s*登录凭据|缺少\s*Google\s*OAuth/i.test(raw)) {
    return kind === 'google' ? '登录已过期，请重新登录反重力 CLI' : 'API Key 无效或登录已过期，请检查配置';
  }
  if (/未检测到\s*agy\s*CLI|本机未检测到\s*agy\s*CLI/i.test(raw)) return '未检测到 Antigravity CLI，请先安装后再试';
  if (/地区\/代理限制|unsupported.*region|location/i.test(raw)) return '当前代理地区暂不支持，请切换至美国、日本或新加坡节点后重试';
  if (/GEMINI_API_KEY\s*直连模式/i.test(raw)) return '当前为 API Key 直连模式，无 Google 订阅配额';
  if (/未在无头模式启用|未包含可解析的配额百分比|无输出|未返回配额桶信息|ACP\s*不下发配额百分比/i.test(raw)) {
    return '暂未获取到额度数据，请稍后重试';
  }
  if (/尚未填写\s*API\s*Key|未配置\s*API\s*Key/i.test(raw)) return '尚未填写 API Key';
  if (/未检测到本机.*server\.token/i.test(raw)) return '未检测到本机 Kimi Code 登录凭据';
  if (/429|rate\s*limit|too many requests/i.test(raw)) return '请求过于频繁，请稍后重试';
  if (/403|forbidden|unauthorized|invalid.*key|incorrect.*key/i.test(raw)) return 'API Key 无效或无权限，请在设置中检查';
  if (/ECONN|ENOTFOUND|ETIMEDOUT|EOF|socket|Failed to fetch|fetch failed|NetworkError|timeout|timed out|无法连接|网络|代理/i.test(raw)) {
    return kind === 'google' ? '网络无法连接 Google，请检查代理后重试' : '网络连接失败，请检查网络或代理后重试';
  }
  if (/OAuth|Cloud Code|CLI \/usage|HTTP\s*[45]\d{2}/i.test(raw)) return '暂未获取到额度数据，请稍后重试';
  return friendlyErrorText(raw, '暂未获取到额度数据，请稍后重试');
}

export function agyCliLoginErrorMessage(error) {
  const raw = String(error?.message || error || '').trim();
  const netRe = /EOF|timeout|timed?\s*out|deadline exceeded|ECONN|ENOTFOUND|wsarecv|wsasend|connectex|no such host|connection reset|connection refused|proxyconnect|malformed HTTP response|tls:|x509:|socket|network|proxy|连接|超时/i;
  if (/token exchange failed|oauth2\.googleapis\.com\/token/i.test(raw) && netRe.test(raw)) {
    return 'Google 授权令牌交换失败：本机代理无法连通 Google（若开着 TUN 或纯 SOCKS5 端口，请检查代理配置），请重新发起登录获取新授权码';
  }
  if (/invalid_grant/i.test(raw)) return '授权码已过期、已被使用或与当前授权页不匹配，请重新发起登录获取新授权码';
  if (/state\s*mismatch/i.test(raw)) return '授权状态不匹配（可能粘贴了旧标签页的授权码），请重新发起登录并在新打开的页面中完成授权';
  if (/access_denied/i.test(raw)) return 'Google 授权被取消或拒绝，请重新发起登录并允许授权';
  if (/redirect_uri_mismatch/i.test(raw)) return '授权回调地址不匹配，请重新发起登录后再试';
  if (/failed to save|failed to store|keyring/i.test(raw)) return 'Google 授权已通过，但本机写入凭据失败，请检查系统凭据管理器或目录权限后重试';
  if (/本机未找到\s*agy/i.test(raw)) return '未检测到 Antigravity CLI，请先安装后再试';
  if (/该\s*CLI\s*登录会话已失效|会话不存在|login.*not\s*found/i.test(raw)) return '登录会话已失效，请点击「登录反重力 CLI」重新发起';
  if (/未识别到授权码/i.test(raw)) return '未识别到授权码，请粘贴 4/ 开头的授权码或完整回调链接';
  if (/超时|timed?\s*out|timeout|deadline exceeded/i.test(raw)) return '登录验证超时，请检查代理网络后重新发起登录';
  if (netRe.test(raw)) return '无法连接 Google 登录服务，请检查网络或代理后重试';
  // 未命中已知映射时保留底层精简原始报错，避免吞掉真实根因导致无法排查
  const brief = raw.replace(/^couldn't log in:\s*/i, '').replace(/\s+/g, ' ').slice(0, 120);
  if (brief && !/^HTTP\s*[45]\d{2}\b/i.test(brief)) {
    return /[\u4e00-\u9fa5]/.test(brief) ? brief : `登录验证失败（${brief}），请重新发起登录后再试`;
  }
  return '登录验证失败，请重新发起登录后再试';
}

export function fmtTokenExact(value) {
  return `${Math.max(0, Number(value || 0)).toLocaleString('zh-CN')} tokens`;
}

export function fmtTokenM(value) {
  const n = Math.max(0, Number(value || 0));
  const m = n / 1e6;
  if (n <= 0) return '0M';
  if (m < 1) return `${m < 0.005 ? m.toFixed(3) : m.toFixed(2)}M`;
  return fmtCount(n);
}

export function calcCacheHitRate(inputTokens, cachedReadTokens, cachedWriteTokens = 0) {
  const read = Math.max(0, Number(cachedReadTokens || 0));
  const write = Math.max(0, Number(cachedWriteTokens || 0));
  const plain = Math.max(0, Number(inputTokens || 0));
  const denom = plain + read + write;
  if (denom <= 0) return null;
  return Math.min(100, Math.max(0, (read / denom) * 100));
}

export function fmtCacheHitRate(pct) {
  if (pct == null || !Number.isFinite(pct)) return '-';
  const rounded = Math.round(pct * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

export function fmtExactDateTime(isoOrMs, withYear = false) {
  let input = isoOrMs;
  if (typeof input === 'number' || (typeof input === 'string' && /^\d{10}$/.test(input.trim()))) {
    const n = Number(input);
    if (Number.isFinite(n) && n >= 1e9 && n < 1e12) input = n * 1000;
  }
  return window.AgyCore.fmt.exactDateTime(input, withYear);
}

export function fmtQuotaUsd(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '$--';
  if (n !== 0 && Math.abs(n) < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

export function fmtQuotaDate(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function fmtShortDate(key) {
  const parts = String(key || '').split('-');
  if (parts.length !== 3) return String(key || '');
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

export function normWsMatchKey(cwd) {
  return String(cwd || '').trim().replace(/[\\/]+$/, '').toLowerCase();
}

export function workspaceMatchId(ws) {
  if (!ws) return '';
  if (ws.key) return String(ws.key).trim().toLowerCase();
  return normWsMatchKey(ws.cwd || ws.name || '');
}

export function filterVisibleTokenWorkspaces(workspaces, minTokens = TOKEN_WS_MIN_DISPLAY_TOKENS) {
  return (Array.isArray(workspaces) ? workspaces : []).filter(
    (w) => w && Number(w.totalTokens || 0) >= minTokens,
  );
}

export function findWorkspaceUsageEntry(gw, targetCwd) {
  const list = Array.isArray(gw?.byWorkspace) ? gw.byWorkspace : [];
  if (!targetCwd || targetCwd === 'all') return null;
  if (targetCwd === '__unassigned__') return list.find((w) => w.key === '__unassigned__') || null;
  const rawLow = String(targetCwd).trim().toLowerCase();
  if (rawLow.startsWith('name:')) return list.find((w) => String(w.key || '').toLowerCase() === rawLow) || null;
  const k = normWsMatchKey(targetCwd);
  return list.find((w) => w.key === k || normWsMatchKey(w.cwd) === k) || null;
}

export function tokenCalendarDateKey(year, month, day) {
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function shiftLocalDateKey(key, delta) {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(y, m - 1, d, 12);
  date.setDate(date.getDate() + delta);
  return tokenCalendarDateKey(date.getFullYear(), date.getMonth(), date.getDate());
}

export function resolveTokenPresetBounds(preset, todayKey) {
  if (preset === 'today') return { start: todayKey, end: todayKey };
  if (preset === 'yesterday') {
    const y = shiftLocalDateKey(todayKey, -1);
    return { start: y, end: y };
  }
  const n = Number(preset);
  if (n === 7 || n === 30) return { start: shiftLocalDateKey(todayKey, -(n - 1)), end: todayKey };
  return null;
}

export function emptyTokenDay(date) {
  return { date, turns: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, antigravityTokens: 0, kimiTokens: 0, otherTokens: 0 };
}

export function tokenHeatmapThresholds(days) {
  const vals = days.map((d) => Number(d.totalTokens || 0)).filter((v) => v > 0).sort((a, b) => a - b);
  if (!vals.length) return [];
  const pick = (ratio) => vals[Math.min(vals.length - 1, Math.floor(ratio * vals.length))];
  return [pick(0.25), pick(0.5), pick(0.75)];
}

export function tokenHeatmapLevel(value, thresholds) {
  const v = Number(value || 0);
  if (v <= 0 || !thresholds.length) return 0;
  let level = 1;
  for (const t of thresholds) {
    if (v > t) level += 1;
  }
  return Math.min(4, level);
}

export function tokenHeatmapDayText(day) {
  if (!day) return '无记录';
  const cached = Number(day.cachedReadTokens || 0) + Number(day.cachedWriteTokens || 0);
  const parts = [
    day.date,
    `总量 ${fmtTokenExact(day.totalTokens)}`,
    `普通输入 ${fmtTokenExact(day.inputTokens)}`,
    `缓存 ${fmtTokenExact(cached)}`,
    `输出 ${fmtTokenExact(day.outputTokens)}`,
    `${Number(day.turns || 0)} 轮`,
  ];
  const channels = [
    ['Antigravity', day.antigravityTokens],
    ['Kimi', day.kimiTokens],
    ['其他', day.otherTokens],
  ].filter(([, v]) => Number(v || 0) > 0).map(([name, v]) => `${name} ${fmtTokenM(Number(v))}`);
  if (channels.length) parts.push(`渠道 ${channels.join(' / ')}`);
  return parts.join(' · ');
}

export function getTokenModelCatalogRank() {
  const rank = new Map();
  const bases = typeof S !== 'undefined' && Array.isArray(S.bases) ? S.bases : [];
  bases.forEach((g, idx) => {
    const keys = [g?.base, g?.name, ...(Array.isArray(g?.efforts) ? g.efforts.map((e) => e?.id) : [])];
    for (const k of keys) {
      const key = String(k || '').trim().toLowerCase();
      if (key && !rank.has(key)) rank.set(key, idx);
    }
  });
  return rank;
}

export function tokenModelRowHitPct(m, rangeMode) {
  const cacheIn = rangeMode ? (m.rangeInputTokens ?? m.inputTokens) : m.todayInputTokens;
  const cacheRead = rangeMode ? (m.rangeCachedReadTokens ?? m.cachedReadTokens) : m.todayCachedReadTokens;
  const cacheWrite = rangeMode ? (m.rangeCachedWriteTokens ?? m.cachedWriteTokens) : m.todayCachedWriteTokens;
  return calcCacheHitRate(cacheIn, cacheRead, cacheWrite);
}

export function sortTokenModelRows(models, mode, rangeMode, catalogRank) {
  const usageOf = (m) => Number(rangeMode ? m.rangeTokens : m.todayTokens) || 0;
  const totalOf = (m) => Number(m.totalTokens) || 0;
  const nameOf = (m) => String(m.displayName || m.rawModel || formatSubModelLabel(m.model) || '');
  const catalogIdx = (m) => {
    for (const k of [m.model, m.rawModel, m.rawId, m.displayName]) {
      const key = String(k || '').trim().toLowerCase();
      if (key && catalogRank.has(key)) return catalogRank.get(key);
    }
    return Number.MAX_SAFE_INTEGER;
  };
  const fallbackUsage = (a, b) => (rangeMode
    ? (Number(b.rangeTokens || 0) - Number(a.rangeTokens || 0) || totalOf(b) - totalOf(a))
    : (totalOf(b) - totalOf(a) || usageOf(b) - usageOf(a)));
  const arr = models.slice();
  if (mode === 'default') return arr.sort((a, b) => catalogIdx(a) - catalogIdx(b) || nameOf(a).localeCompare(nameOf(b), 'zh-CN'));
  if (mode === 'cache') return arr.sort((a, b) => (tokenModelRowHitPct(b, rangeMode) ?? -1) - (tokenModelRowHitPct(a, rangeMode) ?? -1) || fallbackUsage(a, b));
  if (mode === 'total') return arr.sort((a, b) => totalOf(b) - totalOf(a) || usageOf(b) - usageOf(a));
  return arr.sort((a, b) => usageOf(b) - usageOf(a) || totalOf(b) - totalOf(a));
}

export function normalizeKimiUsages(usages) {
  return window.AgyCore.normalize.kimiUsages(usages);
}

export function extractGoogleGroupUsedPct(group) {
  return window.AgyCore.normalize.extractGoogleGroupUsedPct(group);
}

export function resolveGoogleQuotaGroup(groups, modelId) {
  return window.AgyCore.normalize.resolveGoogleQuotaGroup(groups, modelId, S.models);
}

export function getQuotaProvidersList(d) {
  return window.AgyCore.normalize.getQuotaProvidersList(d, S.serverSettings);
}

export function getProviderIconName(prov) {
  const vInfo = window.modelVendorInfo
    ? window.modelVendorInfo({ name: prov?.name, provider: prov?.id, baseUrl: prov?.baseUrl, protocol: prov?.type })
    : null;
  if (vInfo && vInfo.key !== 'other' && vInfo.icon) return vInfo.icon;
  const v = String(prov?.vendor || '').toLowerCase();
  if (v && v !== 'other' && v !== 'custom' && v !== 'openrouter') return `vendor-${v}`;
  return '';
}

export function resolvePinnedQuotaMetric(d, sel) {
  if (!sel || typeof sel !== 'object') return null;
  const fmtRem = (remRaw) => {
    const r = Math.max(0, Math.min(100, Math.round(Number(remRaw) * 10) / 10));
    return { remRaw: r, text: `${Number.isInteger(r) ? r : r.toFixed(1)}%` };
  };
  if (sel.kind === 'google') {
    const groups = Array.isArray(d?.googleQuota?.groups) ? d.googleQuota.groups : [];
    const grp = groups.find((g) => (g.label || '') === sel.groupLabel);
    if (!grp) return null;
    const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];
    const bucket = buckets.find((b) => (b.window || b.label || '') === sel.windowKey)
      || (buckets.length === 1 ? buckets[0] : null);
    if (!bucket) return null;
    const raw = Number(bucket.remainingPct);
    if (bucket.disabled === true || bucket.unavailable === true || !Number.isFinite(raw)) {
      return { unavailable: true, remRaw: null, text: '--' };
    }
    return { unavailable: false, remRaw: raw, text: `${Math.round(raw)}%` };
  }
  if (sel.kind === 'provider') {
    const prov = getQuotaProvidersList(d || {}).find((p) => String(p?.id || '') === String(sel.id || ''));
    if (!prov) return Array.isArray(d?.providers) ? null : { unavailable: true, remRaw: null, text: '--' };
    if (!prov.quota) return { unavailable: true, remRaw: null, text: '--' };
    const q = prov.quota;
    if (sel.subKind === 'opendesign') {
      if (!q.connected || !Array.isArray(q.windows)) return { unavailable: true, remRaw: null, text: '--' };
      const w = q.windows.find((x) => String(x.kind || x.key || x.label || '') === sel.windowKey);
      if (!w) return null;
      return { unavailable: false, ...fmtRem(w.remainingPct != null ? w.remainingPct : (100 - Number(w.usedRatio || 0) * 100)) };
    }
    if (sel.subKind === 'modelRemains') {
      const mName = String(sel.windowKey || '').slice(3);
      const mr = (Array.isArray(q.modelRemains) ? q.modelRemains : []).find((x) => String(x?.model || '') === mName);
      if (!mr) return null;
      const pct = mr.pct != null
        ? Number(mr.pct || 0)
        : Math.round(Math.max(0, Math.min(1, Number(mr.usedRatio || 0))) * 1000) / 10;
      return { unavailable: false, ...fmtRem(100 - pct) };
    }
    if (!q.connected || (q.quotaKind !== 'kimi' && q.quotaKind !== 'minimax')) return { unavailable: true, remRaw: null, text: '--' };
    const wins = normalizeKimiUsages(q.usages);
    const w = wins.find((x) => x.key === sel.windowKey);
    if (!w) return null;
    return { unavailable: false, ...fmtRem(100 - Number(w.pct || 0)) };
  }
  return null;
}

export function clearShadowAgyHostCookies() {
  const host = String(location.hostname || '').trim();
  const isHttps = location.protocol === 'https:';
  const paths = new Set(['/']);
  const segs = String(location.pathname || '/').split('/').filter(Boolean);
  let curPath = '';
  for (const seg of segs) {
    curPath += '/' + seg;
    paths.add(curPath);
    paths.add(curPath + '/');
  }
  const domains = [''];
  if (host && !/^\d+(?:\.\d+){3}$/.test(host) && !host.includes(':')) {
    const parts = host.split('.');
    for (let i = 0; i <= parts.length - 2; i += 1) {
      const dom = parts.slice(i).join('.');
      domains.push(dom, '.' + dom);
    }
  }
  const exp = 'Thu, 01 Jan 1970 00:00:00 GMT';
  for (const p of paths) {
    for (const d of domains) {
      const dAttr = d ? `; domain=${d}` : '';
      document.cookie = `agyhost=; expires=${exp}; max-age=0; path=${p}${dAttr}; SameSite=Lax`;
      if (isHttps) document.cookie = `agyhost=; expires=${exp}; max-age=0; path=${p}${dAttr}; SameSite=Lax; Secure`;
    }
  }
}

export function writeCleanAgyHostCookie(nextVal) {
  const clean = nextVal === 'b' ? 'b' : 'a';
  clearShadowAgyHostCookies();
  const sec = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `agyhost=${clean}; path=/; max-age=31536000; SameSite=Lax${sec}`;
}

export function detectDeviceSwitcherKind(node) {
  if (!node || node.nodeType !== 1) return '';
  if (node.closest('[data-agy-acct-part="head"], [data-agy-acct-part="harness"], [data-agy-acct-part="warn"]')) return '';
  const text = String(node.textContent || '').trim();
  if (!text || text.length > 36) return '';
  if (/笔记本|laptop|notebook|macbook|ultrabook/i.test(text)) return 'laptop';
  if (/台式|主机|桌面电脑|desktop|workstation/i.test(text)) return 'desktop';
  return '';
}

export function isReusableBoltOrGenericIcon(iconHost) {
  if (!iconHost) return false;
  const html = String(iconHost.innerHTML || '');
  const txt = String(iconHost.textContent || '').trim();
  if (txt === '⚡') return true;
  if (/M13\s+9h8L11\s+24v-9H4l9-15/i.test(html)) return true;
  if (/M13\s*2\s*L3\s*14|polygon[^>]*13\s+2\s+3\s+14/i.test(html)) return true;
  return Boolean(iconHost.dataset?.icon === 'bolt' || iconHost.classList?.contains('kicon-bolt'));
}
