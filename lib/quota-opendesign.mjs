import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_OPEN_DESIGN_API_URL = 'https://amr-api.open-design.ai';
const PLAN_LABELS = { free: 'Free', go: 'Go', plus: 'Go Plus', pro: 'Go Pro', max: 'Go Max', ultra: 'Go Ultra' };
const WALLET_KIND_LABELS = {
  signup_gift: '注册赠金',
  plan_grant: '会员赠送额度',
  recharge: '充值余额',
  retained_recharge: '历史充值余额',
  bonus: '活动赠金',
  promo: '活动赠金',
};

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function readAmrConfig(env = process.env) {
  const rawHome = str(env.AMR_HOME);
  const amrHome = !rawHome ? path.join(os.homedir(), '.amr')
    : (rawHome === '~' ? os.homedir()
      : (/^~[\\/]/.test(rawHome) ? path.join(os.homedir(), rawHome.slice(2)) : rawHome));
  const cfgPath = path.join(amrHome, 'config.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return { profiles: parsed?.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {}, path: cfgPath };
  } catch {
    return { profiles: {}, path: cfgPath };
  }
}

export function resolveOpenDesignControlContext(env = process.env, prov = null, savedAuth = null) {
  const profile = str(env.VELA_PROFILE || env.OPEN_DESIGN_AMR_PROFILE) || 'prod';
  const cfg = readAmrConfig(env);
  const stored = cfg.profiles[profile] || cfg.profiles.prod || Object.values(cfg.profiles)[0] || null;
  const provKey = str(prov?.apiKey);
  return {
    profile,
    apiUrl: (str(env.VELA_API_URL) || str(stored?.apiUrl) || DEFAULT_OPEN_DESIGN_API_URL).replace(/\/+$/, ''),
    controlKey: str(env.VELA_CONTROL_KEY) || str(stored?.controlKey) || str(savedAuth?.controlKey) || (provKey.startsWith('vela_') ? provKey : ''),
    workspaceId: str(env.VELA_WORKSPACE_ID || env.OPEN_DESIGN_WORKSPACE_ID),
    userEmail: str(stored?.user?.email) || str(savedAuth?.email),
    configPath: cfg.path,
  };
}

export function parseOpenDesignBillingSnapshot(snapshot, summary = null, meta = {}) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const rawBalance = snapshot.wallet?.balanceUsd ?? snapshot.balanceUsd ?? summary?.balanceUsd;
  const walletRaw = snapshot.wallet && typeof snapshot.wallet === 'object'
    ? snapshot.wallet
    : (rawBalance != null ? { balanceUsd: rawBalance } : null);
  if (!walletRaw) return null;

  const planRaw = snapshot.plan || {};
  const billingRaw = snapshot.billing || {};
  const tierRaw = (str(planRaw.tier) || str(billingRaw.planId) || str(summary?.membershipTier) || str(meta.personalMembershipTier)).toLowerCase();
  const tierLabel = PLAN_LABELS[tierRaw] || (tierRaw ? tierRaw.replace(/(^|[\s_-])\S/g, (s) => s.toUpperCase()) : 'Open Design');
  const rawInt = str(planRaw.interval || summary?.billingInterval).toLowerCase();
  const interval = /^month/.test(rawInt) ? 'monthly' : (/^(year|annual)/.test(rawInt) ? 'yearly' : rawInt);

  const rawWindows = Array.isArray(snapshot.designPlanWindows)
    ? snapshot.designPlanWindows
    : (Array.isArray(snapshot.codingPlan?.windows) ? snapshot.codingPlan.windows : []);
  const windows = rawWindows
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const duration = Number(item.durationSeconds);
      const kind = item.kind === '5h' || item.kind === '7d' ? item.kind : (duration > 0 ? (duration <= 86400 ? '5h' : '7d') : '');
      const limitCredits = Number(item.limitCredits);
      const remainingRaw = item.remainingCredits != null
        ? Number(item.remainingCredits)
        : (Number.isFinite(limitCredits) && Number.isFinite(Number(item.usedCredits)) ? limitCredits - Number(item.usedCredits) : NaN);
      if (!kind || !Number.isFinite(limitCredits) || limitCredits <= 0 || !Number.isFinite(remainingRaw)) return null;
      const remainingCredits = Math.max(0, Math.min(limitCredits, remainingRaw));
      const usedCredits = Math.max(0, limitCredits - remainingCredits);
      return {
        key: kind === '5h' ? 'limit5h' : 'limit7d',
        kind,
        label: kind === '5h' ? '5 小时限额' : '每周限额',
        durationSeconds: duration > 0 ? duration : (kind === '5h' ? 18000 : 604800),
        remainingCredits,
        limitCredits,
        usedCredits,
        usedRatio: Math.max(0, Math.min(1, usedCredits / limitCredits)),
        remainingPct: Math.round((remainingCredits / limitCredits) * 1000) / 10,
        windowStart: str(item.windowStart),
        resetAt: str(item.resetsAt),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.durationSeconds - b.durationSeconds);

  const breakdown = (Array.isArray(snapshot.walletBreakdown) ? snapshot.walletBreakdown : [])
    .filter((b) => b && typeof b === 'object' && (str(b.kind) || Number.isFinite(Number(b.amountUsd))))
    .map((b) => ({
      kind: str(b.kind),
      label: WALLET_KIND_LABELS[str(b.kind)] || str(b.kind) || '其他',
      amountUsd: num(b.amountUsd),
      expiresAt: str(b.expiresAt),
    }));

  const apiWalletRaw = snapshot.apiWallet && typeof snapshot.apiWallet === 'object' ? snapshot.apiWallet : null;
  return {
    quotaKind: 'opendesign',
    supported: true,
    configured: true,
    connected: true,
    needsLogin: false,
    plan: {
      tier: tierRaw,
      label: tierLabel,
      interval,
      intervalLabel: interval === 'monthly' ? '月付' : (interval === 'yearly' ? '年付' : ''),
      status: str(planRaw.status) || str(billingRaw.billingState) || str(summary?.subscriptionStatus),
      billingState: str(billingRaw.billingState),
      currentPeriodEnd: str(planRaw.currentPeriodEnd) || str(summary?.subscriptionCurrentPeriodEnd),
    },
    windows,
    wallet: {
      balanceUsd: num(walletRaw.balanceUsd),
      expiresAt: str(walletRaw.expiresAt),
      updatedAt: str(walletRaw.updatedAt),
      breakdown,
    },
    apiWallet: apiWalletRaw ? {
      enabled: apiWalletRaw.enabled === true,
      balanceUsd: num(apiWalletRaw.balanceUsd),
      memberGrantBalanceUsd: num(apiWalletRaw.memberGrantBalanceUsd),
      keyFundingStatus: str(apiWalletRaw.keyFundingStatus),
    } : null,
    summary: summary && typeof summary === 'object' ? {
      membershipTier: str(summary.membershipTier),
      billingInterval: str(summary.billingInterval),
      todayConsumedUsd: num(summary.todayConsumedUsd),
      totalConsumedUsd: num(summary.totalConsumedUsd),
      creditsPerUsd: Number(summary.creditsPerUsd) > 0 ? Number(summary.creditsPerUsd) : null,
    } : null,
    workspace: {
      id: str(snapshot.workspaceId) || str(meta.workspaceId),
      name: str(meta.workspaceName),
      role: str(meta.role),
    },
    account: { email: str(meta.userEmail) },
    updatedAt: str(walletRaw.updatedAt) || str(summary?.updatedAt) || new Date().toISOString(),
    error: null,
  };
}

export function createOpenDesignQuotaFetcher({ rawHttpJson, log = () => {}, getSavedAuth = null } = {}) {
  const workspaceCache = new Map();
  const apiKeyProbeCache = new Map();
  const TTL_MS = 5 * 60 * 1000;
  const budgetMs = (deadlineAt, cap) => (deadlineAt ? Math.max(600, Math.min(cap, deadlineAt - Date.now())) : cap);
  const getJson = (url, headers, timeoutMs = 4500) => rawHttpJson(url, { method: 'GET', headers, timeoutMs, useProxy: true });
  const authErr = () => Object.assign(new Error('OpenDesign 控制台授权已失效，请在额度面板重新授权'), { needsLogin: true });

  async function probeInferenceKey(prov = {}, deadlineAt = 0) {
    const key = str(prov?.apiKey);
    if (!key) return { state: 'missing' };
    const baseUrl = (str(prov?.baseUrl) || 'https://amr-link.open-design.ai/v1').replace(/\/+$/, '');
    const cacheKey = `${baseUrl}|${key.slice(-10)}`;
    const hit = apiKeyProbeCache.get(cacheKey);
    if (hit && (Date.now() - hit.at) < hit.ttl) return hit.result;
    let result;
    try {
      const res = await getJson(`${baseUrl}/models`, { Authorization: `Bearer ${key}`, Accept: 'application/json' }, budgetMs(deadlineAt, 4000));
      result = (res.status >= 200 && res.status < 300) ? { state: 'ok' }
        : ((res.status === 401 || res.status === 403) ? { state: 'invalid' } : { state: 'error', message: `OpenDesign 模型接口返回 HTTP ${res.status}` });
    } catch (e) {
      result = { state: 'error', message: e?.message || 'OpenDesign 网络连接失败' };
    }
    apiKeyProbeCache.set(cacheKey, { at: Date.now(), ttl: result.state === 'error' ? 30000 : TTL_MS, result });
    return result;
  }

  async function resolveWorkspace(ctx, deadlineAt = 0) {
    if (ctx.workspaceId) return { workspaceId: ctx.workspaceId, workspaceName: '', role: '', personalMembershipTier: '' };
    const cacheKey = `${ctx.apiUrl}|${ctx.controlKey.slice(-12)}`;
    const cached = workspaceCache.get(cacheKey);
    if (cached && (Date.now() - cached.at) < TTL_MS) return cached.workspace;

    const headers = { Authorization: `Bearer ${ctx.controlKey}`, Accept: 'application/json' };
    const cur = await getJson(`${ctx.apiUrl}/api/v1/workspaces/current`, headers, budgetMs(deadlineAt, 3500));
    if (cur?.status === 401 || cur?.status === 403) throw authErr();
    const curId = str(cur?.data?.activeWorkspaceId || cur?.data?.workspaceId);
    if (cur?.status === 200 && curId) {
      const workspace = { workspaceId: curId, workspaceName: str(cur.data?.workspaceName), role: str(cur.data?.role), personalMembershipTier: str(cur.data?.personalMembershipTier) };
      workspaceCache.set(cacheKey, { at: Date.now(), workspace });
      return workspace;
    }

    const listRes = await getJson(`${ctx.apiUrl}/api/v1/workspaces`, headers, budgetMs(deadlineAt, 3500));
    if (listRes.status === 401 || listRes.status === 403) throw authErr();
    const items = Array.isArray(listRes.data?.items) ? listRes.data.items : [];
    const chosen = items.find((w) => w?.workspaceId && (!w.memberStatus || w.memberStatus === 'active') && w.isDefault === true)
      || items.find((w) => w?.workspaceId && (!w.memberStatus || w.memberStatus === 'active'))
      || items[0];
    if (!chosen?.workspaceId) throw new Error(listRes.status >= 400 ? `OpenDesign 工作空间列表返回 HTTP ${listRes.status}` : '未找到可用的 OpenDesign 工作空间');
    const workspace = { workspaceId: String(chosen.workspaceId), workspaceName: str(chosen.workspaceName), role: str(chosen.role), personalMembershipTier: '' };
    workspaceCache.set(cacheKey, { at: Date.now(), workspace });
    return workspace;
  }

  return async function fetchOpenDesignProviderQuota(prov = {}, opts = {}) {
    const ctx = resolveOpenDesignControlContext(process.env, prov, typeof getSavedAuth === 'function' ? getSavedAuth() : null);
    const outer = Number(opts?.timeoutMs);
    const deadlineAt = Date.now() + (Number.isFinite(outer) && outer > 0 ? Math.max(1000, outer - 250) : 6800);
    const baseMeta = { quotaKind: 'opendesign', supported: true, configured: Boolean(ctx.controlKey || str(prov?.apiKey)), connected: false, needsLogin: false };

    if (!ctx.controlKey) {
      const probe = await probeInferenceKey(prov, deadlineAt);
      if (probe.state === 'ok') {
        return { ...baseMeta, connected: true, needsConsoleAuth: true, windows: [], plan: null, wallet: null, apiWallet: null, note: '模型 API 连接正常；一键授权 Open Design 账号即可查看 5 小时 / 每周限额与钱包余额', error: null };
      }
      if (probe.state === 'invalid') return { ...baseMeta, error: 'OpenDesign API Key 无效或已过期，请在模型供应商设置中检查 API Key' };
      if (probe.state === 'error') { log('[quota:opendesign]', probe.message); return { ...baseMeta, error: probe.message }; }
      return { ...baseMeta, needsLogin: true, error: '尚未配置 OpenDesign API Key' };
    }

    try {
      const workspace = await resolveWorkspace(ctx, deadlineAt);
      const authHeaders = { Authorization: `Bearer ${ctx.controlKey}`, Accept: 'application/json' };
      const wsHeaders = { ...authHeaders, 'x-vela-workspace-id': workspace.workspaceId };
      const wsPath = `${ctx.apiUrl}/api/v1/workspaces/${encodeURIComponent(workspace.workspaceId)}`;
      const snapPromise = getJson(`${wsPath}/billing/snapshot`, wsHeaders, budgetMs(deadlineAt, 5000))
        .then((r) => (r.status === 404 && Date.now() < deadlineAt - 300 ? getJson(`${wsPath}/billing/preflight`, wsHeaders, budgetMs(deadlineAt, 5000)) : r));
      const sumPromise = getJson(`${ctx.apiUrl}/api/v1/billing/summary`, authHeaders, budgetMs(deadlineAt, 5000)).catch(() => null);
      const [snapRes, sumRes] = await Promise.all([snapPromise, sumPromise]);

      if (snapRes.status === 401 || snapRes.status === 403) {
        workspaceCache.delete(`${ctx.apiUrl}|${ctx.controlKey.slice(-12)}`);
        return { ...baseMeta, needsLogin: true, error: 'OpenDesign 控制台授权已失效，请在额度面板重新授权' };
      }
      if (snapRes.status >= 400 || !snapRes.data) return { ...baseMeta, error: `OpenDesign 额度接口返回 HTTP ${snapRes.status}` };
      const parsed = parseOpenDesignBillingSnapshot(snapRes.data, sumRes?.status < 400 ? sumRes.data : null, { ...workspace, userEmail: ctx.userEmail });
      return parsed ? { ...parsed, configured: true } : { ...baseMeta, error: 'OpenDesign 额度数据格式异常' };
    } catch (e) {
      if (e?.needsLogin) return { ...baseMeta, needsLogin: true, error: e.message };
      log('[quota:opendesign]', e?.message || String(e));
      return { ...baseMeta, error: e?.message || 'OpenDesign 额度查询失败' };
    }
  };
}

export async function startOpenDesignDeviceAuthorization(rawHttpJson) {
  const res = await rawHttpJson(`${DEFAULT_OPEN_DESIGN_API_URL}/api/v1/cli/device-authorizations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ cliVersion: '0.1.4', host: os.hostname() || 'kim-os', profile: 'prod' }),
    timeoutMs: 6000,
    useProxy: true,
  });
  const d = res.data;
  if (res.status >= 400 || !d?.deviceId || !d?.deviceSecret) throw new Error(`OpenDesign 授权发起失败（HTTP ${res.status}）`);
  return {
    deviceId: String(d.deviceId),
    deviceSecret: String(d.deviceSecret),
    userCode: str(d.userCode),
    activationUrl: str(d.activationUrl),
    pollIntervalSeconds: Number(d.pollIntervalSeconds) > 0 ? Number(d.pollIntervalSeconds) : 2,
    expiresAt: str(d.expiresAt),
  };
}

export async function pollOpenDesignDeviceAuthorization(rawHttpJson, { deviceId, deviceSecret } = {}) {
  const res = await rawHttpJson(`${DEFAULT_OPEN_DESIGN_API_URL}/api/v1/cli/device-authorizations/${encodeURIComponent(deviceId)}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ deviceSecret }),
    timeoutMs: 6000,
    useProxy: true,
  });
  const d = res.data || {};
  if (str(d.controlKey)) {
    return { status: 'approved', controlKey: str(d.controlKey), runtimeKey: str(d.runtimeKey), email: str(d.user?.email), userId: str(d.user?.id || d.user?.appUserId) };
  }
  const st = str(d.status).toLowerCase();
  if (res.status === 404 || res.status === 401 || ['expired', 'canceled', 'cancelled', 'denied', 'rejected'].includes(st)) {
    return { status: 'expired', error: res.status === 401 ? '授权会话已失效，请重新发起' : '授权已过期或被拒绝，请重新发起' };
  }
  return { status: 'pending' };
}
