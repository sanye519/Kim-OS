import { spawn } from 'node:child_process';
import { getActiveHarnessId, normalizeHarnessId } from './harness.mjs';
import { applyChildProxyEnv } from './proxy-http.mjs';
import { resolveSpawnCommand } from './util.mjs';

function clampQuotaPct(n) {
  return Math.max(0, Math.min(100, Math.round(Number(n) * 10) / 10));
}

function detectAgyPlanFromText(text) {
  if (/ultra/i.test(text) && /20x/i.test(text)) return 'Ultra 20x';
  if (/ultra/i.test(text) && /5x/i.test(text)) return 'Ultra 5x';
  if (/Google AI Ultra/i.test(text)) return 'Ultra';
  if (/Google AI Pro|AI Pro/i.test(text)) return 'AI Pro';
  if (/Gemini Enterprise/i.test(text)) return 'Enterprise';
  return '';
}

function extractAgyStructuredQuotaGroups(payload) {
  const rawGroups = payload?.command?.data?.groups || payload?.data?.groups || payload?.groups;
  if (!Array.isArray(rawGroups) || !rawGroups.length) return null;
  const groups = [];
  const seen = new Set();
  for (const g of rawGroups) {
    if (!g || typeof g !== 'object') continue;
    const label = String(g.name || g.label || g.displayName || g.id || '').trim();
    if (!label || seen.has(label.toLowerCase())) continue;
    const description = typeof g.description === 'string' ? g.description.trim() : '';
    const models = [];
    const pushModel = (rawName) => {
      const name = String(rawName || '').replace(/[.。]+$/, '').trim();
      if (name && !models.some((x) => x.toLowerCase() === name.toLowerCase())) models.push(name);
    };
    const modelsMatch = description.match(/Models within this group:\s*([^\r\n]+)/i);
    if (modelsMatch) {
      for (const item of modelsMatch[1].split(/[,，]/)) pushModel(item);
    }
    if (Array.isArray(g.models)) {
      for (const item of g.models) {
        if (typeof item === 'string') pushModel(item);
        else if (item && typeof item === 'object') pushModel(item.name || item.label || item.displayName || item.id);
      }
    }
    const buckets = [];
    for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
      if (!b || typeof b !== 'object') continue;
      const isDisabled = b.disabled === true || b.unavailable === true;
      const frac = b.remaining_fraction ?? b.remainingFraction;
      if (!isDisabled && (frac == null || frac === '' || !Number.isFinite(Number(frac)))) continue;
      const remainingPct = isDisabled ? null : clampQuotaPct(Number(frac) * 100);
      const usedPct = isDisabled ? null : clampQuotaPct(100 - remainingPct);
      const rawWin = String(b.window || '').trim().toLowerCase();
      const rawId = String(b.id || b.bucketId || '').trim();
      const rawLbl = String(b.name || b.label || b.displayName || rawId || '').trim();
      const winHint = `${rawWin} ${rawId} ${rawLbl}`;
      const win = /weekly|week|7d/i.test(winHint)
        ? 'weekly'
        : (/5h|five\s*hour|5[-_ ]?hour/i.test(winHint) ? '5h' : '');
      buckets.push({
        id: rawId,
        label: rawLbl,
        window: win,
        description: String(b.description || '').trim(),
        ...(isDisabled
          ? { disabled: true, unavailable: true, remainingFraction: null, remainingPct: null, usedPct: null }
          : { remainingFraction: Number(frac), remainingPct, usedPct }),
        resetAt: String(b.reset_time || b.resetTime || b.resetAt || '').trim(),
      });
    }
    if (!buckets.length) continue;
    const activeBuckets = buckets.filter((b) => !b.disabled && !b.unavailable && b.remainingPct != null);
    const primary = activeBuckets.find((b) => b.window === 'weekly')
      || activeBuckets.find((b) => b.window === '5h')
      || activeBuckets[0]
      || buckets[0];
    seen.add(label.toLowerCase());
    const groupId = String(g.id || '').trim();
    groups.push({
      ...(groupId ? { id: groupId } : {}),
      name: label,
      label,
      description,
      models,
      buckets,
      remainingPct: primary.remainingPct,
      usedPct: primary.usedPct,
      resetAt: primary.resetAt,
      detail: description,
    });
  }
  return groups.length ? groups : null;
}

function extractLastJsonObjectFromText(rawText) {
  const text = String(rawText || '');
  let lastObject = null;
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) continue;
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (parsed && typeof parsed === 'object') {
        lastObject = parsed;
        start = end;
      }
    } catch { /* keep scanning for a later valid object */ }
  }
  return lastObject;
}

// Pure parser for `agy usage --json` stdout (tolerates log lines before/after the JSON payload).
export function parseAgyUsageJsonPayload(rawText) {
  const txt = String(rawText || '').trim();
  if (!txt) return { ok: false, structured: false, groups: [], error: 'agy usage --json 无输出' };

  let payload = null;
  try {
    const parsed = JSON.parse(txt);
    if (parsed && typeof parsed === 'object') payload = parsed;
  } catch { /* stdout may wrap the JSON with extra log lines */ }
  if (!payload) payload = extractLastJsonObjectFromText(txt);
  if (!payload) {
    return { ok: false, structured: false, groups: [], error: 'agy usage --json 输出不是有效 JSON', rawPreview: txt.slice(0, 240) };
  }

  const statusStr = String(payload.status || '').trim().toUpperCase();
  const responseText = typeof payload.response === 'string' ? payload.response.trim() : '';
  const description = String(payload?.command?.data?.description || payload?.data?.description || payload?.description || '').trim();
  const groups = extractAgyStructuredQuotaGroups(payload);
  if (groups && groups.length) {
    return {
      ok: true,
      structured: true,
      source: 'agy-usage-json',
      groups,
      description,
      plan: String(payload.plan || payload.tier || detectAgyPlanFromText(`${responseText} ${description}`) || '').trim(),
      credits: payload.credits ?? payload.availableCredits ?? null,
    };
  }

  const rawErr = String(payload.error || responseText || '').trim();
  if (/eligibility check failed|not currently available in your location/i.test(rawErr)) {
    return {
      ok: false,
      structured: false,
      groups: [],
      error: `地区/代理限制（${rawErr}）：请确认代理出口地区为美国/日本/新加坡等 Antigravity 支持区域（香港与部分地区不可用）`,
    };
  }
  if (statusStr === 'AUTH_REQUIRED' || /authentication required|not logged in|please sign in|login required/i.test(rawErr)) {
    return { ok: false, structured: false, groups: [], needsLogin: true, error: 'agy CLI 尚未完成登录认证（Authentication required）' };
  }
  if (payload.error || (statusStr && statusStr !== 'SUCCESS')) {
    return {
      ok: false,
      structured: false,
      groups: [],
      error: String(payload.error || `agy usage --json 返回 ${statusStr || 'ERROR'}`).trim(),
      rawPreview: rawErr.slice(0, 240),
    };
  }
  return {
    ok: false,
    structured: false,
    groups: [],
    error: 'agy usage --json 未包含可解析的配额分组',
    rawPreview: (responseText || txt).slice(0, 240),
  };
}

export function createGoogleQuotaHelpers({
  DEFAULT_SETTINGS,
  defaultAgyExe,
  detectAgyExeAvailable,
  detectGoogleAiEmail,
  formatAcpModels,
  log,
  normalizeGoogleAccounts,
  readAgyKeyringToken,
  readAgyTokenFile,
  resolveEffectiveProxyUrl = null,
  saveSettings,
  settings,
}) {
  let cachedAgyUsage = null;
  let agyCliAuthBlocked = false;
  let agyCliEligibilityBlockedUntil = 0;

  function normalizeGooglePlanName(raw) {
    const s = String(raw || '').trim();
    if (!s) return 'Google AI';
    if (/ultra/i.test(s) && /20x/i.test(s)) return 'AI Ultra 20x';
    if (/ultra/i.test(s) && /5x/i.test(s)) return 'AI Ultra 5x';
    if (/^google\s*ai\s*ultra$/i.test(s) || /^ai\s*ultra$/i.test(s) || /^ultra$/i.test(s)) return 'AI Ultra';
    if (/^google\s*ai\s*pro$/i.test(s) || /^ai\s*pro$/i.test(s)) return 'AI Pro';
    if (/^google\s*ai\s*plus$/i.test(s) || /^ai\s*plus$/i.test(s) || /^plus$/i.test(s)) return 'AI Plus';
    if (/^google\s*ai\s*free$/i.test(s) || /^ai\s*free$/i.test(s)) return 'AI Free';
    if (/^gemini\s*enterprise$/i.test(s)) return 'Enterprise';
    return s;
  }

  function bustModelCaches() {
    cachedAgyUsage = null;
    agyCliAuthBlocked = false;
    agyCliEligibilityBlockedUntil = 0;
  }

  async function fetchAgyCliQuota(force = false, opts = {}) {
    if (!detectAgyExeAvailable()) return { ok: false, skipped: true, groups: [] };
    const accountEmail = String(opts.accountEmail || detectGoogleAiEmail() || '').trim();
    const emailKey = accountEmail.toLowerCase();
    const cachedEmailKey = String(cachedAgyUsage?.accountEmail || '').trim().toLowerCase();
    const cacheMatches = !emailKey || !cachedEmailKey || cachedEmailKey === emailKey;
    if (!force && cachedAgyUsage && cacheMatches && (Date.now() - cachedAgyUsage.fetchedAt) < 60000) {
      return cachedAgyUsage;
    }

    const hasNativeCred = Boolean((await readAgyKeyringToken().catch(() => null)) || readAgyTokenFile());
    if (!hasNativeCred) {
      return {
        ok: false,
        skipped: true,
        needsLogin: true,
        groups: [],
        error: '尚未检测到反重力 CLI 登录凭据，请先完成登录后再查询套餐额度',
      };
    }
    if (agyCliEligibilityBlockedUntil > Date.now() && !force) {
      return (cacheMatches && cachedAgyUsage) || {
        ok: false,
        skipped: true,
        groups: [],
        error: '地区/代理限制：请确认代理出口地区为美国/日本/新加坡等 Antigravity 支持区域',
      };
    }
    if (agyCliAuthBlocked && !force) {
      return {
        ok: false,
        skipped: true,
        needsLogin: true,
        groups: [],
        error: '反重力 CLI 登录凭据已失效（Authentication required），请重新登录后再试',
      };
    }

    const exe = settings.agyExe || defaultAgyExe();
    const env = {
      ...process.env,
      NO_BROWSER: '1',
      BROWSER: 'none',
      SSH_CONNECTION: process.env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
    };
    const effectiveProxy = typeof resolveEffectiveProxyUrl === 'function'
      ? await resolveEffectiveProxyUrl()
      : settings.proxy;
    applyChildProxyEnv(env, effectiveProxy, settings.proxyScope, { includeAllProxy: true });

    const { stdoutText, stderrText } = await new Promise((resolve) => {
      const spec = resolveSpawnCommand(exe, ['usage', '--json']);
      let child = null;
      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({ stdoutText: stdoutBuf.trim(), stderrText: stderrBuf.trim() });
      };
      try {
        child = spawn(spec.command, spec.args, {
          cwd: settings.cwd,
          env,
          windowsHide: true,
          ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        return resolve({ stdoutText: '', stderrText: String(e?.message || e || '') });
      }
      const checkAuthPrompt = (chunkStr) => {
        if (/authentication required|waiting for authentication/i.test(chunkStr)) {
          agyCliAuthBlocked = true;
          try { child.kill(); } catch { /* ignore */ }
          finish();
        }
      };
      child.stdout?.on('data', (chunk) => {
        if (settled) return;
        const s = chunk.toString('utf8');
        stdoutBuf += s;
        if (stdoutBuf.length > 512 * 1024) stdoutBuf = stdoutBuf.slice(-512 * 1024);
        checkAuthPrompt(s);
      });
      child.stderr?.on('data', (chunk) => {
        if (settled) return;
        const s = chunk.toString('utf8');
        stderrBuf += s;
        if (stderrBuf.length > 128 * 1024) stderrBuf = stderrBuf.slice(-128 * 1024);
        checkAuthPrompt(s);
      });
      child.on('error', (e) => { stderrBuf += `\n${e?.message || e}`; finish(); });
      child.on('close', finish);
      timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish();
      }, 15000);
    });

    const parsedFromStdout = stdoutText ? parseAgyUsageJsonPayload(stdoutText) : null;
    const parsed = (parsedFromStdout && parsedFromStdout.ok)
      ? parsedFromStdout
      : parseAgyUsageJsonPayload([stdoutText, stderrText].filter(Boolean).join('\n'));
    if (parsed.ok) {
      agyCliAuthBlocked = false;
      agyCliEligibilityBlockedUntil = 0;
      cachedAgyUsage = { ...parsed, accountEmail, fetchedAt: Date.now() };
      return cachedAgyUsage;
    }
    if (parsed.needsLogin) agyCliAuthBlocked = true;
    else if (/地区\/代理限制|eligibility/i.test(parsed.error || '')) agyCliEligibilityBlockedUntil = Date.now() + 10 * 60 * 1000;
    log?.('[quota:agy-usage]', parsed.error || 'failed');
    return { ...parsed, accountEmail, fetchedAt: Date.now() };
  }

  async function fetchGoogleQuota(acpModels, opts = {}) {
    const force = Boolean(opts.force);
    const activeGoogle = normalizeGoogleAccounts(settings.googleAccounts).find((g) => g.id === settings.activeGoogleAccountId) || null;
    const loggedOut = Boolean(settings.account?.loggedOut) && !activeGoogle;
    const detectedEmail = loggedOut ? '' : detectGoogleAiEmail();
    const email = activeGoogle?.email || (loggedOut ? '' : (settings.account?.email || detectedEmail || ''));
    const agyInstalled = detectAgyExeAvailable();

    if (loggedOut) {
      return {
        connected: false,
        loggedOut: true,
        agyInstalled,
        source: 'logged-out',
        email: '',
        groups: [],
        note: '已退出反重力 CLI 账号，请点击登录或切换谷歌账号以同步套餐与额度。',
      };
    }

    let cliError = '';
    let cliNeedsLogin = false;
    if (agyInstalled) {
      const usage = await fetchAgyCliQuota(force, { accountEmail: email || detectedEmail }).catch((e) => ({
        ok: false,
        groups: [],
        error: e?.message || 'agy usage --json 执行失败',
      }));
      if (usage?.ok && Array.isArray(usage.groups) && usage.groups.length) {
        const resolvedEmail = String(usage.accountEmail || detectedEmail || email || '').trim();
        const nextPlan = usage.plan ? normalizeGooglePlanName(usage.plan) : '';
        if (nextPlan && settings.account?.plan !== nextPlan) {
          settings.account = { ...DEFAULT_SETTINGS.account, ...(settings.account || {}), plan: nextPlan };
          saveSettings?.();
        }
        return {
          connected: true,
          agyInstalled,
          source: 'agy-usage-json',
          email: resolvedEmail || email,
          plan: nextPlan || normalizeGooglePlanName(settings.account?.plan || 'Google AI'),
          credits: usage.credits ?? null,
          description: usage.description || '',
          groups: usage.groups,
        };
      }
      cliError = String(usage?.error || '');
      cliNeedsLogin = Boolean(usage?.needsLogin);
    }

    // Fallback: ACP caps.models quotaInfo if agy exposes it directly
    const acpGroups = [];
    for (const m of acpModels || []) {
      const qi = m?.quotaInfo;
      if (qi && (qi.remainingFraction != null || qi.usedPct != null)) {
        const rem = qi.remainingFraction != null ? Number(qi.remainingFraction) : (1 - Number(qi.usedPct) / 100);
        if (!Number.isFinite(rem)) continue;
        const remPct = clampQuotaPct(rem * 100);
        acpGroups.push({
          label: m.displayName || m.name || m.id,
          remainingPct: remPct,
          usedPct: clampQuotaPct(100 - remPct),
          resetAt: qi.resetTime || qi.resetAt || '',
          detail: '',
        });
      }
    }
    if (acpGroups.length) {
      return {
        connected: true,
        agyInstalled,
        source: 'acp',
        email,
        plan: normalizeGooglePlanName(settings.account?.plan || 'Google AI'),
        groups: acpGroups,
      };
    }

    return {
      connected: false,
      ...(cliNeedsLogin ? { loggedOut: true } : {}),
      agyInstalled,
      source: 'agy-usage-json',
      email,
      plan: normalizeGooglePlanName(settings.account?.plan || 'Google AI'),
      groups: [],
      error: cliError || (agyInstalled ? '暂未获取到反重力实时额度' : '本机未检测到反重力 CLI（agy）'),
    };
  }

  async function resolveEffectiveAcpModels(agent) {
    const activeHarness = normalizeHarnessId(agent?.harness || getActiveHarnessId(settings));
    if (activeHarness !== 'agy') {
      return formatAcpModels(agent?.caps?.models || [], {
        harness: activeHarness,
        thoughtOptions: agent?._thoughtOptions || [],
        defaultThought: agent?._activeThought || settings.defaultThinking || '',
      });
    }
    const loggedOut = Boolean(settings.account?.loggedOut) && !String(settings.activeGoogleAccountId || '').trim();
    if (loggedOut) return [];
    return formatAcpModels(agent?.caps?.models || [], { harness: 'agy' });
  }

  return {
    fetchGoogleQuota,
    normalizeGooglePlanName,
    bustModelCaches,
    resolveEffectiveAcpModels,
  };
}
