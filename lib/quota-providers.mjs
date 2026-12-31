import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOpenDesignQuotaFetcher } from './quota-opendesign.mjs';

export function detectProviderVendor(prov) {
  const name = String(prov?.name || '').toLowerCase();
  const baseUrl = String(prov?.baseUrl || '').trim().toLowerCase();
  if (/open-design\.ai/i.test(baseUrl) || /open[\s_-]*design/i.test(name)) return 'opendesign';
  if (/(?:^|\/\/|\.)(?:kimi\.com|kimi\.ai|moonshot\.cn)(?:[/:]|$)/i.test(baseUrl) || (/\bkimi\b/.test(name) && /coding/i.test(baseUrl))) return 'kimi';
  if (/(?:^|\/\/|\.)(?:minimaxi\.com|minimax\.io)(?:[/:]|$)/i.test(baseUrl) || (!baseUrl && /\bminimax\b/i.test(name))) return 'minimax';
  if (/api\.deepseek\.com/i.test(baseUrl)) return 'deepseek';
  if (/openrouter\.ai/i.test(baseUrl)) return 'openrouter';
  if (/bigmodel\.cn|z\.ai/i.test(baseUrl) || /智谱|zhipu|\bglm\b/i.test(name)) return 'zhipu';
  if (/opencode\.ai/i.test(baseUrl) || /opencode/i.test(name)) return 'opencode';
  if (/anthropic\.com/i.test(baseUrl) || String(prov?.type || '') === 'anthropic') return 'anthropic';
  if (/generativelanguage\.googleapis\.com/i.test(baseUrl) || String(prov?.type || '') === 'google-genai') return 'google';
  if (/api\.openai\.com/i.test(baseUrl)) return 'openai';
  return 'custom';
}

function parseFiniteNum(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toIsoTimestamp(val) {
  if (val === undefined || val === null || val === '') return '';
  if (typeof val === 'string') {
    const t = val.trim();
    if (!t) return '';
    return /^\d{9,13}$/.test(t) ? toIsoTimestamp(Number(t)) : t;
  }
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

export function resolveMiniMaxResetAt(resetRaw, remainsDurationMs = 0, nowMs = Date.now()) {
  const direct = toIsoTimestamp(resetRaw);
  if (direct) return direct;
  const ms = Number(remainsDurationMs);
  if (Number.isFinite(ms) && ms > 0) {
    // MiniMax coding_plan/remains & token_plan/remains always report remains_time in milliseconds
    // (0..18_000_000 for 5h window, 0..604_800_000 for 7d window); never multiply sub-1e7 values by 1000.
    return new Date(nowMs + ms).toISOString();
  }
  return '';
}

export function createProviderQuotaHelpers({ log, rawHttpOnce, resolveEffectiveProxyUrl = null, settings = null, DATA_DIR = '' }) {
  function resolveKimiBaseUrl(acc) {
    if (acc.region === 'global') return 'https://api.kimi.ai/coding/v1';
    if (acc.region === 'custom' && acc.baseUrl) return acc.baseUrl.replace(/\/+$/, '');
    return 'https://api.kimi.com/coding/v1';
  }

  function parseKimiUsageEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const limit = parseFiniteNum(entry.limit ?? entry.total ?? entry.quota ?? entry.max);
    const used = parseFiniteNum(entry.used ?? entry.consumed ?? entry.usage);
    const remaining = parseFiniteNum(entry.remaining ?? entry.left ?? entry.available);
    let ratio = parseFiniteNum(entry.used_ratio ?? entry.usedRatio ?? entry.ratio);
    if (ratio === null && limit !== null && limit > 0) {
      if (used !== null) ratio = used / limit;
      else if (remaining !== null) ratio = (limit - remaining) / limit;
    }
    if (ratio === null && parseFiniteNum(entry.usedPercent ?? entry.usagePercent ?? entry.pct) !== null) {
      ratio = parseFiniteNum(entry.usedPercent ?? entry.usagePercent ?? entry.pct) / 100;
    }
    if (ratio === null) return null;
    const resetRaw = entry.reset_time ?? entry.resetTime ?? entry.resetAt ?? entry.reset_at ?? entry.expire_time ?? entry.expireTime ?? '';
    return {
      usedRatio: Math.max(0, Math.min(1, ratio)),
      used: used !== null ? used : (limit !== null && remaining !== null ? Math.max(0, limit - remaining) : null),
      limit,
      remaining: remaining !== null ? remaining : (limit !== null && used !== null ? Math.max(0, limit - used) : null),
      unit: String(entry.unit || entry.Unit || '').trim() || '',
      resetAt: toIsoTimestamp(resetRaw),
    };
  }

  function parseKimiMembership(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    const mem = parsed?.user?.membership || parsed?.membership || parsed?.subscription || parsed?.plan || {};
    const levelRaw = String(mem.level || mem.tier || mem.name || mem.plan || parsed?.membershipLevel || parsed?.plan || '').trim();
    const levelMap = {
      LEVEL_BASIC: 'Basic',
      LEVEL_INTERMEDIATE: 'Plus / Intermediate',
      LEVEL_ADVANCED: 'Pro / Advanced',
      LEVEL_PRO: 'Pro',
      LEVEL_MAX: 'Max',
      LEVEL_ULTRA: 'Ultra',
    };
    const level = levelMap[levelRaw.toUpperCase()] || levelRaw || '';
    const expRaw = mem.expiredAt ?? mem.expireAt ?? mem.expireTime ?? mem.expired_at ?? mem.expire_at
      ?? mem.expire_time ?? mem.validUntil ?? mem.valid_until ?? mem.endTime ?? mem.end_time
      ?? parsed?.user?.expiredAt ?? parsed?.user?.expireTime ?? parsed?.expiredAt ?? parsed?.expireTime ?? parsed?.validUntil ?? '';
    const expiresAt = toIsoTimestamp(expRaw);
    const status = String(mem.status || mem.state || '').trim();
    if (!level && !expiresAt && !status) return null;
    return { level, expiresAt, status };
  }

  function parseKimiBoosterWallet(w) {
    if (!w || typeof w !== 'object') return null;
    const bal = w.balance;
    if (!bal || bal.type !== 'BOOSTER') return null;
    const rawAmt = Number(bal.amount);
    const rawLeft = Number(bal.amountLeft);
    if (!Number.isFinite(rawAmt) || rawAmt <= 0) return null;
    const toCents = (n) => {
      const c = n / 1e6;
      return c > 0 && c < 1 ? 1 : Math.round(c);
    };
    const limitObj = w.monthlyChargeLimit && Number.isFinite(Number(w.monthlyChargeLimit.priceInCents))
      ? { cents: Math.trunc(Number(w.monthlyChargeLimit.priceInCents)), currency: String(w.monthlyChargeLimit.currency || '') }
      : null;
    const usedObj = w.monthlyUsed && Number.isFinite(Number(w.monthlyUsed.priceInCents))
      ? { cents: Math.trunc(Number(w.monthlyUsed.priceInCents)), currency: String(w.monthlyUsed.currency || '') }
      : null;
    let expiresAt = toIsoTimestamp(bal.expireTime ?? bal.expireAt ?? bal.expiredAt ?? bal.validUntil ?? w.expireTime ?? w.expireAt ?? '');
    if (expiresAt) {
      const yr = new Date(expiresAt).getUTCFullYear();
      if (!Number.isFinite(yr) || yr >= 2090) expiresAt = '';
    }
    return {
      balanceCents: Number.isFinite(rawLeft) ? toCents(rawLeft) : 0,
      totalCents: toCents(rawAmt),
      expiresAt,
      monthlyChargeLimitEnabled: w.monthlyChargeLimitEnabled === true,
      monthlyChargeLimitCents: limitObj?.cents ?? 0,
      monthlyUsedCents: usedObj?.cents ?? 0,
      currency: limitObj?.currency || usedObj?.currency || 'USD',
    };
  }

  const readRespUtf8 = (resp, maxBytes = 512 * 1024) => new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let failed = false;
    resp.on('data', (c) => {
      if (failed) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      bytes += buf.length;
      if (bytes > maxBytes) {
        failed = true;
        try { resp.destroy(); } catch { /* ignore */ }
        reject(new Error(`响应体超过上限 (${Math.round(maxBytes / 1024)}KB)`));
        return;
      }
      chunks.push(buf);
    });
    resp.on('end', () => { if (!failed) resolve(Buffer.concat(chunks, bytes).toString('utf8')); });
    resp.on('error', (err) => { if (!failed) { failed = true; reject(err); } });
  });

  async function fetchKimiCodeQuota(acc) {
    if (acc.region === 'local') {
      const baseMeta = {
        id: acc.id,
        label: acc.label,
        region: 'local',
        baseUrl: 'http://127.0.0.1:58627',
        configured: true,
        connected: false,
      };
      try {
        const tokPath = path.join(os.homedir(), '.kimi-code', 'server.token');
        const localTok = String(acc.apiKey || (fs.existsSync(tokPath) ? fs.readFileSync(tokPath, 'utf8') : '')).trim();
        if (!localTok) return { ...baseMeta, configured: false, error: '未检测到本机 ~/.kimi-code/server.token' };
        const resp = await rawHttpOnce('http://127.0.0.1:58627/api/v1/oauth/usage', {
          method: 'GET',
          headers: { Authorization: `Bearer ${localTok}`, Accept: 'application/json' },
          timeoutMs: 4000,
          useProxy: false,
        });
        const raw = await readRespUtf8(resp, 512 * 1024);
        if ((resp.statusCode || 500) >= 400) return { ...baseMeta, error: `本机 Kimi Code HTTP ${resp.statusCode}` };
        const j = JSON.parse(raw);
        const q = j?.data?.quota || {};
        const u = q.usages || {};
        const usages = {};
        // Kimi Coding 已取消周限：仅保留 5h 与每月限额（与官方 Kimi Code CLI 口径一致）
        for (const [dst, src] of [['limit5h', u.limit5h || u.limit_5h], ['monthTotal', u.monthTotal || u.limit_month_total], ['monthCode', u.monthCode || u.limit_month_code]]) {
          const parsedEntry = parseKimiUsageEntry(src);
          if (parsedEntry) usages[dst] = parsedEntry;
        }
        return {
          ...baseMeta,
          connected: true,
          usages,
          membership: parseKimiMembership(j?.data || j),
          extraUsage: q.extraUsage || null,
          error: null,
        };
      } catch (e) {
        return { ...baseMeta, error: e?.message || '无法连接本机 Kimi Code :58627' };
      }
    }

    const baseUrl = resolveKimiBaseUrl(acc);
    const token = String(acc.apiKey || '').trim();
    const baseMeta = {
      id: acc.id,
      label: acc.label,
      region: acc.region,
      baseUrl,
      configured: Boolean(token),
      connected: false,
    };
    if (!token) return { ...baseMeta, error: '未配置 API Key' };
    const endpoint = `${baseUrl}/usages`;
    try {
      const resp = await rawHttpOnce(endpoint, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        timeoutMs: 8000,
        useProxy: true,
      });
      const raw = await readRespUtf8(resp, 512 * 1024);
      const status = resp.statusCode || 500;
      if (status >= 400) {
        let msg = `HTTP ${status}`;
        try {
          const j = JSON.parse(raw);
          msg = j?.error?.message || j?.message || msg;
        } catch { /* ignore */ }
        if (status === 401) msg = '认证失败 (401)，请检查 Kimi Code API Key / Token';
        else if (status === 404) msg = '接口不可用 (404)，请确认接入点为 Kimi Coding';
        return { ...baseMeta, status, error: msg };
      }
      const parsed = JSON.parse(raw);
      const u = parsed?.usages || parsed || {};
      const usages = {};
      const l5 = parseKimiUsageEntry(u.limit_5h ?? u.limit5h);
      const mt = parseKimiUsageEntry(u.limit_month_total ?? u.monthTotal ?? u.limit_month ?? u.month_total ?? u.monthly);
      const mc = parseKimiUsageEntry(u.limit_month_code ?? u.monthCode);
      if (l5) usages.limit5h = l5;
      if (mt) usages.monthTotal = mt;
      if (mc) usages.monthCode = mc;

      // Also parse newer Kimi Coding CLI schema: limits[] (only 5h and monthly windows; weekly is retired)
      if (Array.isArray(parsed?.limits)) {
        for (const item of parsed.limits) {
          const detail = parseKimiUsageEntry(item?.detail || item);
          if (!detail) continue;
          const unit = String(item?.window?.timeUnit || item?.timeUnit || '').toUpperCase();
          const dur = Number(item?.window?.duration || item?.duration || 0);
          const mins = unit.includes('DAY') ? dur * 1440 : (unit.includes('HOUR') ? dur * 60 : dur);
          if (mins > 0 && mins <= 360 && !usages.limit5h) usages.limit5h = detail;
          else if (mins > 11520 && !usages.monthTotal) usages.monthTotal = detail;
        }
      }
      // Kimi Coding 已取消周限：官方 usages 仅返回 limit_5h / limit_month_total / limit_month_code。
      // 顶层遗留 usage 字段（常显 limit=100/remaining=100）并非周限，官方 CLI 同样忽略，切勿再映射为 limit7d。

      const extraUsage = parsed?.extraUsage || parseKimiBoosterWallet(parsed?.boosterWallet || parsed?.booster_wallet) || null;
      const membership = parseKimiMembership(parsed);
      return {
        ...baseMeta,
        connected: true,
        usages,
        membership,
        extraUsage,
        error: null,
      };
    } catch (e) {
      return { ...baseMeta, error: e?.message || 'Kimi Code 额度请求失败' };
    }
  }

  async function rawHttpJson(urlStr, opts = {}) {
    const useProxy = opts.useProxy !== false;
    const proxyUrl = useProxy && typeof resolveEffectiveProxyUrl === 'function'
      ? await resolveEffectiveProxyUrl()
      : undefined;
    let resp;
    try {
      resp = await rawHttpOnce(urlStr, proxyUrl !== undefined ? { ...opts, useProxy: Boolean(proxyUrl), proxyUrl } : { ...opts, useProxy });
    } catch (e) {
      // 本地代理软件未运行/端口不可达时回退直连；远端超时或断开不盲目重试，避免总耗时翻倍
      if (useProxy && e?.__proxyLocalErr && e?.name !== 'AbortError') {
        resp = await rawHttpOnce(urlStr, { ...opts, useProxy: false });
      } else {
        throw e;
      }
    }
    const raw = await readRespUtf8(resp, 512 * 1024);
    let data = null;
    try { data = JSON.parse(raw); } catch { data = null; }
    return { status: resp.statusCode || 500, data, raw };
  }

  const customProviderQuotaCache = new Map();
  const CUSTOM_PROVIDER_QUOTA_TTL_MS = 45 * 1000;
  const OPEN_DESIGN_QUOTA_TTL_MS = 10 * 1000;
  const fetchOpenDesignProviderQuota = createOpenDesignQuotaFetcher({
    rawHttpJson,
    log,
    getSavedAuth: () => settings?.openDesignAuth,
  });

  function resolveUrlOrigin(rawUrl, fallback = '') {
    try {
      return new URL(String(rawUrl || '').trim()).origin;
    } catch {
      return fallback;
    }
  }

  function buildMiniMaxUsageEntry(totalRaw, remainsRaw, resetRaw, remainsDurationMs = 0, pctOpts = {}) {
    const parseNum = (v) => {
      if (v === undefined || v === null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const total = parseNum(totalRaw);
    const remaining = parseNum(remainsRaw);
    const remPctRaw = parseNum(pctOpts.remainingPercent);
    const usedPctRaw = parseNum(pctOpts.usedPercent);
    const remRatioRaw = parseNum(pctOpts.remainingRatio);
    const usedRatioRaw = parseNum(pctOpts.usedRatio);

    const resetAt = resolveMiniMaxResetAt(resetRaw, remainsDurationMs);

    if (total !== null && total > 0 && remaining !== null && remaining >= 0) {
      const clampedRem = Math.min(total, Math.max(0, remaining));
      const used = Math.max(0, total - clampedRem);
      const usedRatio = Math.max(0, Math.min(1, used / total));
      return {
        usedRatio,
        used,
        limit: total,
        remaining: clampedRem,
        unit: '次',
        resetAt,
      };
    }

    // Newer MiniMax M-Plan / Token Plan tiers (e.g. M4) may return total=0 and report
    // percentage-only remaining/used fields such as current_interval_remaining_percent.
    let usedRatio = null;
    if (remPctRaw !== null && remPctRaw >= 0 && remPctRaw <= 100) {
      usedRatio = Math.max(0, Math.min(1, (100 - remPctRaw) / 100));
    } else if (usedPctRaw !== null && usedPctRaw >= 0 && usedPctRaw <= 100) {
      usedRatio = Math.max(0, Math.min(1, usedPctRaw / 100));
    } else if (remRatioRaw !== null && remRatioRaw >= 0 && remRatioRaw <= 1) {
      usedRatio = Math.max(0, Math.min(1, 1 - remRatioRaw));
    } else if (usedRatioRaw !== null && usedRatioRaw >= 0 && usedRatioRaw <= 1) {
      usedRatio = Math.max(0, Math.min(1, usedRatioRaw));
    }
    if (usedRatio === null) return null;
    return {
      usedRatio,
      used: null,
      limit: null,
      remaining: null,
      unit: '%',
      resetAt,
    };
  }

  const cooldownFile = DATA_DIR ? path.join(DATA_DIR, '.quota-cooldowns.json') : '';
  const minimaxAuthCooldownByKey = new Map();
  const minimaxFailLoggedByKey = new Map();
  if (cooldownFile) {
    try {
      if (fs.existsSync(cooldownFile)) {
        const saved = JSON.parse(fs.readFileSync(cooldownFile, 'utf8'));
        const now = Date.now();
        for (const [k, exp] of Object.entries(saved && typeof saved === 'object' ? saved : {})) {
          if (Number(exp) > now) minimaxAuthCooldownByKey.set(k, Number(exp));
        }
      }
    } catch { /* ignore corrupt cooldown cache */ }
  }
  const persistMinimaxCooldowns = () => {
    if (!cooldownFile) return;
    try {
      const now = Date.now();
      const obj = {};
      for (const [k, exp] of minimaxAuthCooldownByKey.entries()) {
        if (Number(exp) > now) obj[k] = Number(exp);
        else minimaxAuthCooldownByKey.delete(k);
      }
      fs.writeFileSync(cooldownFile, JSON.stringify(obj), { mode: 0o600 });
    } catch { /* ignore */ }
  };

  async function fetchMiniMaxProviderQuota(prov) {
    const token = String(prov?.apiKey || '').trim();
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
    const cooldownKey = `${String(prov?.id || 'minimax')}|${tokenHash}`;
    const baseUrl = String(prov?.baseUrl || '').trim();
    const isGlobal = /minimax\.io/i.test(baseUrl);
    const configuredOrigin = resolveUrlOrigin(baseUrl, '');
    const candidateOrigins = [];
    const pushOrigin = (o) => {
      const clean = String(o || '').trim().replace(/\/+$/, '');
      if (clean && !candidateOrigins.includes(clean)) candidateOrigins.push(clean);
    };
    if (isGlobal) {
      pushOrigin('https://api.minimax.io');
      pushOrigin('https://www.minimax.io');
      if (configuredOrigin) pushOrigin(configuredOrigin);
    } else {
      pushOrigin('https://www.minimaxi.com');
      pushOrigin('https://api.minimaxi.com');
      if (configuredOrigin) pushOrigin(configuredOrigin);
      pushOrigin('https://api.minimax.io');
    }

    const endpoints = [];
    for (const orig of candidateOrigins) {
      endpoints.push(`${orig}/v1/api/openplatform/coding_plan/remains`);
      endpoints.push(`${orig}/v1/token_plan/remains`);
    }

    const baseMeta = {
      quotaKind: 'minimax',
      supported: true,
      configured: Boolean(token),
      connected: false,
      endpoint: configuredOrigin || candidateOrigins[0] || 'https://www.minimaxi.com',
    };
    if (!token) return { ...baseMeta, error: '尚未填写 API Key' };
    if (Date.now() < Number(minimaxAuthCooldownByKey.get(cooldownKey) || 0)) {
      return { ...baseMeta, error: 'MiniMax 认证状态异常（已暂停频繁重试，可在渠道设置中检查 Key 或重新登录后刷新）' };
    }

    const configuredModelIds = (Array.isArray(prov?.models) ? prov.models : [])
      .map((m) => String(typeof m === 'string' ? m : (m?.model || m?.id || '')).trim().toLowerCase())
      .filter(Boolean);

    const extractEntry5h = (obj, fallback = null) => buildMiniMaxUsageEntry(
      obj?.current_interval_total_count ?? obj?.interval_total_count ?? obj?.total ?? fallback?.current_interval_total_count,
      obj?.current_interval_usage_count ?? obj?.interval_usage_count ?? obj?.remains ?? obj?.remaining ?? fallback?.current_interval_usage_count,
      obj?.end_time ?? obj?.current_interval_reset_time ?? obj?.interval_reset_time ?? fallback?.current_interval_reset_time,
      obj?.remains_time ?? obj?.interval_remains_time ?? fallback?.remains_time,
      {
        remainingPercent: obj?.current_interval_remaining_percent ?? obj?.interval_remaining_percent ?? obj?.remaining_percent ?? fallback?.current_interval_remaining_percent,
        usedPercent: obj?.current_interval_used_percent ?? obj?.current_interval_usage_percent ?? obj?.used_percent ?? obj?.usage_percent ?? fallback?.current_interval_used_percent,
        remainingRatio: obj?.current_interval_remaining_ratio ?? obj?.remaining_ratio ?? fallback?.current_interval_remaining_ratio,
        usedRatio: obj?.current_interval_used_ratio ?? obj?.used_ratio ?? fallback?.current_interval_used_ratio,
      },
    );

    const extractEntry7d = (obj, fallback = null) => buildMiniMaxUsageEntry(
      obj?.current_weekly_total_count ?? obj?.weekly_total_count ?? fallback?.current_weekly_total_count,
      obj?.current_weekly_usage_count ?? obj?.weekly_usage_count ?? obj?.weekly_remains ?? fallback?.current_weekly_usage_count,
      obj?.weekly_end_time ?? obj?.current_weekly_reset_time ?? obj?.weekly_reset_time ?? fallback?.current_weekly_reset_time,
      obj?.weekly_remains_time ?? fallback?.weekly_remains_time,
      {
        remainingPercent: obj?.current_weekly_remaining_percent ?? obj?.weekly_remaining_percent ?? fallback?.current_weekly_remaining_percent,
        usedPercent: obj?.current_weekly_used_percent ?? obj?.weekly_used_percent ?? obj?.weekly_usage_percent ?? fallback?.current_weekly_used_percent,
        remainingRatio: obj?.current_weekly_remaining_ratio ?? obj?.weekly_remaining_ratio ?? fallback?.current_weekly_remaining_ratio,
        usedRatio: obj?.current_weekly_used_ratio ?? obj?.weekly_used_ratio ?? fallback?.current_weekly_used_ratio,
      },
    );

    const probeEndpoint = async (ep) => {
      try {
        const res = await rawHttpJson(ep, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          timeoutMs: 5500,
          useProxy: /minimax\.io/i.test(ep),
        });
        if (res.status === 404) return { ok: false };
        if (res.status === 401 || res.status === 403) {
          return { ok: false, authErr: `认证失败 (${res.status})，请检查 MiniMax API Key` };
        }
        if (res.status >= 400 || !res.data || typeof res.data !== 'object') {
          return { ok: false, err: res.data?.base_resp?.status_msg || res.data?.error?.message || res.data?.message || `HTTP ${res.status}` };
        }
        const br = res.data.base_resp;
        if (br && Number(br.status_code) !== 0) {
          const msg = String(br.status_msg || `状态码 ${br.status_code}`);
          if (/plan|coding|subscribe|套餐|not found|permission|invalid|cookie/i.test(msg)) {
            return { ok: false, note: msg };
          }
          return { ok: false, err: msg };
        }
        const data = (res.data.data && typeof res.data.data === 'object') ? res.data.data : res.data;
        const rawList = Array.isArray(data.model_remains) ? data.model_remains
          : (Array.isArray(res.data.model_remains) ? res.data.model_remains : []);
        const usages = {};
        const modelRemains = [];

        const parsedList = [];
        for (const mr of rawList) {
          if (!mr || typeof mr !== 'object') continue;
          const mName = String(mr.model_name || mr.model || 'MiniMax').trim();
          const m5 = extractEntry5h(mr, null);
          const m7 = extractEntry7d(mr, null);
          if (m5 || m7) {
            parsedList.push({ mr, mName, m5, m7 });
          }
          if (m5) {
            modelRemains.push({
              model: mName,
              ...m5,
            });
          }
        }

        const pickPrimary = () => {
          if (parsedList.length) {
            const byCfg = parsedList.find((x) => {
              const low = x.mName.toLowerCase();
              return configuredModelIds.some((cid) => cid === low || low.includes(cid) || cid.includes(low.replace(/\*+$/, '')));
            });
            if (byCfg) return byCfg;
            const byTextModel = parsedList.find((x) => /minimax-m/i.test(x.mName));
            if (byTextModel) return byTextModel;
            return parsedList[0];
          }
          return null;
        };

        const picked = pickPrimary();
        const l5 = picked?.m5 || extractEntry5h(rawList[0] || data, data);
        const l7 = picked?.m7 || extractEntry7d(rawList[0] || data, data);
        if (l5) usages.limit5h = l5;
        if (l7) usages.limit7d = l7;

        if (!usages.limit5h && !usages.limit7d && !modelRemains.length) {
          return { ok: false, note: '当前 Key 未开通 MiniMax Coding Plan / M-Plan 套餐配额（按量计费账号仅展示本机 Token 用量）' };
        }
        return {
          ok: true,
          value: {
            ...baseMeta,
            endpoint: resolveUrlOrigin(ep, baseMeta.endpoint),
            connected: true,
            usages,
            modelRemains,
            planName: String(data.plan_name || data.plan || 'Coding Plan').trim(),
            error: null,
          },
        };
      } catch (e) {
        return { ok: false, err: e?.message || 'MiniMax 额度请求失败' };
      }
    };

    // 并发探测候选端点，首个成功即返回，避免 8 端点串行等待超出外层 7.5s 总预算
    const probeWinner = await new Promise((resolve) => {
      if (!endpoints.length) return resolve({ ok: false, outcomes: [] });
      let pending = endpoints.length;
      let done = false;
      const outcomes = new Array(endpoints.length);
      endpoints.forEach((ep, idx) => {
        probeEndpoint(ep).then((r) => {
          outcomes[idx] = r;
          if (!done && r?.ok && r.value) {
            done = true;
            return resolve({ ok: true, value: r.value });
          }
          pending -= 1;
          if (!done && pending <= 0) {
            done = true;
            resolve({ ok: false, outcomes });
          }
        });
      });
    });
    if (probeWinner.ok) return probeWinner.value;

    let lastErr = '';
    let lastNote = '';
    let authErr = '';
    for (const r of (probeWinner.outcomes || [])) {
      if (!r) continue;
      if (r.note && !lastNote) lastNote = r.note;
      if (r.authErr) authErr = r.authErr;
      if (r.err) lastErr = r.err;
    }
    const failMsg = lastNote || authErr || lastErr || 'empty';
    // 认证失败或 Cookie 失效属于需人工处理的稳定状态：Cookie 缺失冷却 60 分钟，其余认证异常冷却 15 分钟并持久化防重启刷屏
    const isCookieMissing = /cookie/i.test(failMsg);
    const isAuthLike = Boolean(authErr || isCookieMissing || /认证失败|401|403/i.test(failMsg));
    const cooldownMs = isCookieMissing ? 60 * 60 * 1000 : (isAuthLike ? 15 * 60 * 1000 : 60000);
    const now = Date.now();
    if (now >= Number(minimaxFailLoggedByKey.get(cooldownKey) || 0)) {
      minimaxFailLoggedByKey.set(cooldownKey, now + cooldownMs);
      log('[quota:minimax]', `failed prov=${prov?.id || 'minimax'}`, failMsg, isAuthLike ? `（${Math.round(cooldownMs / 60000)} 分钟内不再重试刷日志）` : '');
    }
    if (isAuthLike) {
      minimaxAuthCooldownByKey.set(cooldownKey, now + cooldownMs);
      persistMinimaxCooldowns();
    }
    if (lastNote) return { ...baseMeta, note: lastNote };
    return { ...baseMeta, error: authErr || lastErr || '未获取到 MiniMax 套餐额度' };
  }

  async function fetchBearerJsonQuota(prov, { quotaKind, url, useProxy = true, fallbackError, parseData }) {
    const token = String(prov?.apiKey || '').trim();
    const baseMeta = { quotaKind, supported: true, configured: Boolean(token), connected: false };
    if (!token) return { ...baseMeta, error: '尚未填写 API Key' };
    try {
      const res = await rawHttpJson(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        timeoutMs: 6000,
        useProxy,
      });
      const parsed = res.status < 400 ? parseData(res.data) : null;
      if (!parsed) return { ...baseMeta, error: res.data?.error?.message || `HTTP ${res.status}` };
      return { ...baseMeta, connected: true, ...parsed, error: null };
    } catch (e) {
      return { ...baseMeta, error: e?.message || fallbackError };
    }
  }

  const fetchDeepSeekProviderQuota = (prov) => fetchBearerJsonQuota(prov, {
    quotaKind: 'balance',
    url: 'https://api.deepseek.com/user/balance',
    useProxy: false,
    fallbackError: 'DeepSeek 余额查询失败',
    parseData: (data) => (data ? {
      available: Boolean(data.is_available),
      balances: (Array.isArray(data.balance_infos) ? data.balance_infos : []).map((b) => ({
        currency: String(b.currency || 'CNY'),
        total: String(b.total_balance ?? '0'),
        granted: String(b.granted_balance ?? '0'),
        toppedUp: String(b.topped_up_balance ?? '0'),
      })),
    } : null),
  });

  const fetchOpenRouterProviderQuota = (prov) => fetchBearerJsonQuota(prov, {
    quotaKind: 'credits',
    url: 'https://openrouter.ai/api/v1/credits',
    useProxy: true,
    fallbackError: 'OpenRouter 额度查询失败',
    parseData: (data) => {
      if (!data?.data) return null;
      const total = Number(data.data.total_credits || 0);
      const used = Number(data.data.total_usage || 0);
      return {
        totalCredits: total,
        usedCredits: used,
        remainingCredits: Math.max(0, total - used),
        usedRatio: total > 0 ? Math.max(0, Math.min(1, used / total)) : 0,
      };
    },
  });

  async function fetchSingleCustomProviderQuota(prov, opts = {}) {
    const vendor = detectProviderVendor(prov);
    const cacheKey = `${prov.id}|${vendor}|${prov.baseUrl}|${String(prov.apiKey || '').slice(-8)}`;
    const cached = customProviderQuotaCache.get(cacheKey);
    const ttlMs = vendor === 'opendesign' ? OPEN_DESIGN_QUOTA_TTL_MS : CUSTOM_PROVIDER_QUOTA_TTL_MS;
    if (!opts.force && cached && (Date.now() - cached.fetchedAt) < ttlMs) {
      return cached.result;
    }

    let result;
    if (vendor === 'kimi') {
      const baseLow = String(prov.baseUrl || '').toLowerCase();
      const region = baseLow.includes('kimi.ai') ? 'global' : (baseLow.includes('kimi.com') ? 'cn' : 'custom');
      const kRes = await fetchKimiCodeQuota({
        id: prov.id,
        label: prov.name || 'Kimi Code',
        region,
        baseUrl: prov.baseUrl || '',
        apiKey: prov.apiKey || '',
      });
      result = {
        quotaKind: 'kimi',
        supported: true,
        configured: Boolean(kRes.configured),
        connected: Boolean(kRes.connected),
        usages: kRes.usages || {},
        membership: kRes.membership || null,
        extraUsage: kRes.extraUsage || null,
        error: kRes.error || null,
      };
    } else if (vendor === 'minimax') {
      result = await fetchMiniMaxProviderQuota(prov);
    } else if (vendor === 'deepseek') {
      result = await fetchDeepSeekProviderQuota(prov);
    } else if (vendor === 'openrouter') {
      result = await fetchOpenRouterProviderQuota(prov);
    } else if (vendor === 'opendesign') {
      result = await fetchOpenDesignProviderQuota(prov, opts);
    } else {
      result = {
        quotaKind: 'ledger',
        supported: false,
        configured: Boolean(String(prov?.apiKey || '').trim()),
        connected: Boolean(String(prov?.apiKey || '').trim()),
        note: '该供应商未提供额度查询接口，面板自动统计本机真实 Token 用量',
        error: null,
      };
    }

    customProviderQuotaCache.set(cacheKey, { fetchedAt: Date.now(), result });
    return result;
  }

  async function fetchCustomProvidersQuota(customProviders = [], opts = {}) {
    const list = Array.isArray(customProviders) ? customProviders.filter((p) => p && p.id) : [];
    const perProviderTimeoutMs = Math.max(1000, Number(opts.timeoutMs || 7500));
    return Promise.all(list.map(async (prov) => {
      const vendor = detectProviderVendor(prov);
      let timer = null;
      let quota;
      try {
        quota = await Promise.race([
          fetchSingleCustomProviderQuota(prov, opts),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve({
              quotaKind: vendor === 'opendesign' ? 'opendesign' : 'unknown',
              supported: vendor !== 'custom',
              configured: Boolean(String(prov.apiKey || '').trim()),
              connected: false,
              error: opts.timeoutText || `额度查询超时（${Math.round(perProviderTimeoutMs / 1000)} 秒），请稍后重试`,
            }), perProviderTimeoutMs);
          }),
        ]);
      } catch (e) {
        quota = {
          quotaKind: vendor === 'opendesign' ? 'opendesign' : 'unknown',
          supported: vendor !== 'custom',
          configured: Boolean(String(prov.apiKey || '').trim()),
          connected: false,
          error: e?.message || '额度查询失败',
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
      return {
        id: prov.id,
        name: prov.name || prov.id,
        type: prov.type || 'openai',
        baseUrl: prov.baseUrl || '',
        vendor,
        modelCount: Array.isArray(prov.models) ? prov.models.length : 0,
        models: (Array.isArray(prov.models) ? prov.models : []).map((m) => ({
          id: m.model || m.id || '',
          displayName: m.displayName || m.name || m.model || m.id || '',
        })).filter((m) => m.id),
        quota,
      };
    }));
  }

  return {
    rawHttpJson,
    fetchKimiCodeQuota,
    fetchCustomProvidersQuota,
  };
}
