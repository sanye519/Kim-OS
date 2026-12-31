import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderReactHost } from '../../shared/hosts.js';
import {
  AGY_PENDING_LOGIN_KEY,
  QUOTA_AUTO_INTERVAL_MS,
  QUOTA_PIN_KEY,
  QUOTA_TAB_KEY,
  agyCliLoginErrorMessage,
  agyErrorMessage,
  detectDeviceSwitcherKind,
  extractGoogleGroupUsedPct,
  findWorkspaceUsageEntry,
  fmtCacheHitRate,
  fmtExactDateTime,
  fmtQuotaDate,
  fmtQuotaUsd,
  fmtTokenExact,
  fmtTokenM,
  friendlyErrorText,
  getProviderIconName,
  getQuotaProvidersList,
  isReusableBoltOrGenericIcon,
  normalizeKimiUsages,
  quotaErrorMessage,
  resolveGoogleQuotaGroup,
  resolvePinnedQuotaMetric,
  writeCleanAgyHostCookie,
  clearShadowAgyHostCookies,
  calcCacheHitRate,
} from './helpers.js';
import { QuotaContentView } from './quota-cards.jsx';

function LazyTokenDashboard({ data }) {
  const [mod, setMod] = useState(() => window.AgyTokenDashboard || null);
  useEffect(() => {
    if (mod) return undefined;
    let alive = true;
    window.AgyLazy?.load?.('tokenDashboard')
      .then(() => { if (alive && window.AgyTokenDashboard) setMod(window.AgyTokenDashboard); })
      .catch(() => {});
    return () => { alive = false; };
  }, [mod]);
  if (!mod?.DailyTokenDashboard) {
    return <div className="token-dash-loading" style={{ padding: '18px 12px', opacity: 0.65, fontSize: 13 }}>正在加载消耗账本…</div>;
  }
  const Comp = mod.DailyTokenDashboard;
  return <Comp data={data} />;
}

function setTokenWorkspaceFromPopoverLazy(wsId) {
  if (window.AgyTokenDashboard?.setTokenWorkspaceFromPopover) {
    window.AgyTokenDashboard.setTokenWorkspaceFromPopover(wsId);
    return;
  }
  window.__agyPendingTokenWsId = wsId;
  window.AgyLazy?.load?.('tokenDashboard')?.catch?.(() => {});
}

/* ── Account CLI Login & State ── */
let pendingCliLogin = null;
let agyAuthError = '';
let logoutInFlight = false;
let acctResizeObserver = null;
let acctAvatarInput = null;
let acctNameEditing = false;

try {
  const savedLogin = JSON.parse(localStorage.getItem(AGY_PENDING_LOGIN_KEY) || 'null');
  if (savedLogin?.loginId && savedLogin?.authUrl) pendingCliLogin = savedLogin;
} catch { /* ignore */ }

function setPendingCliLogin(login) {
  pendingCliLogin = login || null;
  try {
    if (pendingCliLogin) localStorage.setItem(AGY_PENDING_LOGIN_KEY, JSON.stringify(pendingCliLogin));
    else localStorage.removeItem(AGY_PENDING_LOGIN_KEY);
  } catch { /* ignore */ }
}

function getAgyAuthError() { return agyAuthError; }
function setAgyAuthError(msg) { agyAuthError = String(msg || '').trim(); }

function syncAcctPopoverSize(allowHidden = false) {
  const pop = $('acctPopover');
  if (!pop || (!allowHidden && pop.hidden)) return;
  const side = document.querySelector('.side') || $('acct');
  if (side && side.closest('.app.collapsed:not(.side-peek)')) return;
  const rawW = side ? (side.offsetWidth || side.getBoundingClientRect().width) : (pop.offsetWidth || pop.getBoundingClientRect().width);
  const w = Math.round(rawW || 0);
  if (w < 80) return;
  pop.classList.toggle('is-narrow', w < 252);
  pop.classList.toggle('is-compact', w < 224);
  pop.classList.toggle('is-ultra-compact', w < 156);
  pop.classList.remove('is-detached-narrow');
}

function ensureAcctResizeObserver() {
  if (acctResizeObserver) return;
  const side = document.querySelector('.side') || $('acct');
  if (typeof ResizeObserver === 'function' && side) {
    acctResizeObserver = new ResizeObserver(() => syncAcctPopoverSize());
    acctResizeObserver.observe(side);
  }
  window.addEventListener('resize', syncAcctPopoverSize);
}

let accountModelsRefreshInflight = null;
async function refreshAccountModelsAndState(opts = {}) {
  if (accountModelsRefreshInflight) return accountModelsRefreshInflight;
  const p = refreshAccountModelsAndStateInner(opts);
  accountModelsRefreshInflight = p;
  try { return await p; } finally {
    if (accountModelsRefreshInflight === p) accountModelsRefreshInflight = null;
  }
}

async function refreshAccountModelsAndStateInner(opts = {}) {
  const forceRestart = opts.forceRestart !== false;
  const silent = opts.silent !== false;
  const sidAtStart = S.sid || '';
  const selectedModel = S.modelId || '';
  const selectedEffort = S.effort || null;
  try {
    const r = await api('/api/models/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: forceRestart }),
    });
    if (Array.isArray(r?.models)) S.models = r.models;
    if (Array.isArray(r?.modes) && r.modes.length) S.modes = r.modes;
    if (Array.isArray(r?.commands)) S.commands = r.commands;
    if (r?.settings) S.serverSettings = r.settings;
    S.agyReady = Boolean(r?.agyReady);
    S.agyError = r?.agyError || null;
    rebuildModelGroups();
    renderCtxRingVisual();

    const stillHasBase = S.bases.some((b) => b.base === S.base);
    const shouldDropLoggedOutAcp = Boolean(opts.clearLoggedOutAcp) && Boolean(S.serverSettings?.account?.loggedOut) && selectedModel && !String(selectedModel).startsWith('custom:');
    const contextUnchanged = S.sid === sidAtStart && S.modelId === selectedModel && (S.effort || null) === selectedEffort && !S._modelSyncInFlight;
    const allowModelRewrite = contextUnchanged || shouldDropLoggedOutAcp;
    if (allowModelRewrite && selectedModel && !shouldDropLoggedOutAcp) {
      syncModelFromId(selectedModel, selectedEffort);
    } else if (allowModelRewrite && (!stillHasBase || shouldDropLoggedOutAcp) && S.bases.length) {
      const prefHit = S.serverSettings?.defaultModel ? S.models.find((x) => x.id === S.serverSettings.defaultModel) : null;
      const pickBase = (prefHit ? S.bases.find((b) => b.base === splitModel(prefHit).base) : null) || S.bases.find((b) => b.base === DEF.base) || S.bases[0];
      if (pickBase) {
        S.base = pickBase.base;
        const pick = pickBase.efforts.find((e) => e.effort === S.effort) || pickBase.efforts.find((e) => e.effort === 'medium') || pickBase.efforts[0];
        S.effort = pick.effort;
        S.modelId = pick.id;
        DEF.base = S.base;
        DEF.effort = S.effort;
        saveDEF();
      }
    } else if (allowModelRewrite && shouldDropLoggedOutAcp && !S.bases.length) {
      S.base = ''; S.effort = null; S.modelId = '';
    }
    paintPickers();
    paintMode();
    paintAccount();
    if (!silent) toast(r?.agyReady === false && r?.agyError ? `内核未就绪：${agyErrorMessage(r.agyError)}` : `已同步 ${S.bases.length} 个模型组`);
    return r;
  } catch (e) {
    if (!silent) toast(agyErrorMessage(e, '刷新账号模型失败'));
    return null;
  }
}

function openAgyAuthPopup(winName = 'agyGoogleAuth', loadingTitle = '正在连接 Google 授权页，请稍候…') {
  if (typeof window.__agyPreopenAuthPopup === 'function') return window.__agyPreopenAuthPopup(winName, loadingTitle);
  try {
    const w = window.open('about:blank', winName, 'width=540,height=680');
    if (w && w.document) {
      w.document.title = loadingTitle;
      w.document.body.innerHTML = `<div style="font-family:system-ui,-apple-system,sans-serif;padding:40px 24px;text-align:center;color:#334155;font-size:14px">${loadingTitle}</div>`;
    }
    return w || null;
  } catch {
    return null;
  }
}

function closeAgyAuthPopup(popup) {
  if (popup && !popup.closed) {
    try { popup.close(); } catch {}
  }
}

function navigateAgyAuthPopup(prePopup, url, winName = 'agyGoogleAuth') {
  if (prePopup && !prePopup.closed) {
    try {
      prePopup.opener = null;
      prePopup.location.replace(url);
      prePopup.focus();
      return prePopup;
    } catch {
      closeAgyAuthPopup(prePopup);
    }
  }
  return window.open(url, winName, 'width=540,height=680,noopener,noreferrer');
}

let agyLoginStartInFlight = null;
async function triggerAgyCliLogin(options = {}) {
  if (agyLoginStartInFlight && !options?.force) return agyLoginStartInFlight;
  const run = triggerAgyCliLoginInner(options);
  agyLoginStartInFlight = run;
  try { return await run; } finally {
    if (agyLoginStartInFlight === run) agyLoginStartInFlight = null;
  }
}

async function triggerAgyCliLoginInner(options = {}) {
  // 在任何 await 之前同步预开弹窗，保留浏览器用户手势令牌，避免异步返回后被拦截
  const prePopup = (options?.prePopup && !options.prePopup.closed) ? options.prePopup : openAgyAuthPopup();
  if (options?.force) setPendingCliLogin(null);
  if (!options?.force && pendingCliLogin?.authUrl && /^https:\/\//i.test(String(pendingCliLogin.authUrl))) {
    let alive = false;
    try {
      const probe = await api(`/api/google-account/agy-login/session?loginId=${encodeURIComponent(String(pendingCliLogin.loginId || ''))}`);
      alive = Boolean(probe?.alive);
    } catch { alive = false; }
    if (!alive) {
      setPendingCliLogin(null);
    } else {
      const popup = navigateAgyAuthPopup(prePopup, pendingCliLogin.authUrl);
      if (popup) { setAgyAuthError(''); toast('授权页已重新打开，授权后粘贴授权码'); }
      else { setAgyAuthError('浏览器拦截了登录弹窗，请允许弹窗或点击下方链接打开确认页'); toast('请允许弹窗，或在卡片内打开授权页'); }
      if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
      return { ok: true, ...pendingCliLogin, needsCode: true, reused: true };
    }
  }
  setAgyAuthError('');
  try {
    const r = await api('/api/google-account/agy-login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'cli-url' }),
    });
    if (r?.settings) S.serverSettings = r.settings;
    if (r?.completed) {
      closeAgyAuthPopup(prePopup);
      setPendingCliLogin(null); setAgyAuthError(''); paintAccount();
      await Promise.all([refreshAccountModelsAndState({ forceRestart: true, silent: true }), refreshQuota(true)]);
      if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
      toast('反重力账号登录成功');
      return r;
    }
    if (r?.authUrl && /^https:\/\//i.test(String(r.authUrl))) {
      const popup = navigateAgyAuthPopup(prePopup, r.authUrl);
      setAgyAuthError(popup ? '' : '浏览器拦截了登录弹窗，请允许弹窗或点击下方链接打开确认页');
      if (r.needsCode && r.loginId) {
        setPendingCliLogin({ loginId: r.loginId, authUrl: r.authUrl, createdAt: Date.now(), callbackLooping: Boolean(r.callbackLooping) });
        renderAcctPopover();
        if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
        toast(popup ? '授权页已打开，授权后粘贴验证码' : '请点击链接打开授权页并粘贴验证码');
      } else {
        if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
        toast(popup ? 'Google 登录页已打开' : '请允许弹窗，或在卡片内打开授权页');
      }
      return r;
    }
    closeAgyAuthPopup(prePopup);
    setAgyAuthError('未能发起登录，请稍后重试');
    if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
    toast('未能发起登录，请稍后重试');
  } catch (e) {
    closeAgyAuthPopup(prePopup);
    const msg = agyCliLoginErrorMessage(e);
    setAgyAuthError(msg);
    if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
    toast(msg);
  }
  return null;
}

async function submitAgyCliCode(code) {
  const c = String(code || '').replace(/\s+/g, '');
  if (!pendingCliLogin?.loginId) {
    const msg = '当前没有待验证的 CLI 登录会话，请重新发起';
    setAgyAuthError(msg);
    if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
    toast(msg);
    return false;
  }
  if (!c) {
    const msg = '请输入浏览器确认页返回的授权码';
    setAgyAuthError(msg);
    if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
    toast(msg);
    return false;
  }
  setAgyAuthError('');
  try {
    const r = await api('/api/google-account/agy-login/code', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ loginId: pendingCliLogin.loginId, code: c }),
    });
    if (r?.settings) S.serverSettings = r.settings;
    setPendingCliLogin(null); setAgyAuthError(''); paintAccount();
    await Promise.all([refreshAccountModelsAndState({ forceRestart: true, silent: true }), refreshQuota(true)]);
    if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
    toast('反重力账号登录成功');
    return true;
  } catch (e) {
    const raw = String(e?.message || '');
    // 后端 agy 进程一旦退出即销毁该 loginId（返回 sessionClosed: true 或 404），前端必须同步清理失效会话，
    // 避免用户继续点击已作废的「直接打开授权页」或反复提交死会话
    if (e?.status === 404 || e?.data?.sessionClosed || /会话已失效|会话不存在|not\s*found/i.test(raw)) {
      setPendingCliLogin(null);
    }
    const msg = agyCliLoginErrorMessage(e);
    setAgyAuthError(msg);
    if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
    toast(msg);
    return false;
  }
}

async function startAgyCliLoginFlow(options = {}) {
  const prePopup = (options?.prePopup && !options.prePopup.closed) ? options.prePopup : openAgyAuthPopup();
  closeAcctPopover();
  closeUsagePopover();
  if (typeof closeMobileDrawer === 'function') closeMobileDrawer();
  if (typeof openSettings === 'function') openSettings('account');
  return triggerAgyCliLogin({ ...options, prePopup });
}

async function logoutGoogleAccount(opts = {}) {
  if (logoutInFlight) return;
  logoutInFlight = true;
  try {
    if (!opts.skipConfirm) {
      const ok = await openConfirmDialog({ title: '退出 Antigravity CLI', message: '退出后需重新完成 Google 授权，才能使用官方内核模型。确定退出吗？', confirmText: '退出', cancelText: '取消', danger: true });
      if (!ok) return;
    }
    toast('正在退出账号…');
    try {
      const r = await api('/api/google-account/logout', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clearLocalCreds: true, removeSaved: Boolean(opts.removeSaved) }),
      });
      if (r?.settings) S.serverSettings = r.settings;
      setPendingCliLogin(null); setAgyAuthError(''); paintAccount();
      await Promise.all([refreshAccountModelsAndState({ forceRestart: true, silent: true, clearLoggedOutAcp: true }), refreshQuota(true)]);
      if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
      toast('已退出账号');
    } catch (e) {
      toast(friendlyErrorText(e, '退出失败，请稍后重试'));
    }
  } finally { logoutInFlight = false; }
}

/* ── Account Popover (preserves external #agyHostMenuItem DOM node) ── */
function closeAcctPopover(opts = {}) {
  window.AgyOverlayHistory?.remove?.('acctPopover', { fromPopState: Boolean(opts?.fromPopState) });
  acctNameEditing = false;
  const pop = $('acctPopover');
  const btn = $('acctMenuBtn');
  animateOutAndHide(pop, 135);
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function prewarmAcctPopover({ fetchQuota = false } = {}) {
  const pop = $('acctPopover');
  if (!pop) return;
  ensureAcctResizeObserver();
  syncAcctPopoverSize(true);
  pop.dataset.prewarmed = '1';
  const hasStaleEditor = Boolean(pop.querySelector('.acct-name-inline-inp'));
  const hasOwnedHead = Boolean(pop.querySelector(':scope > [data-agy-acct-part="head"]'));
  if (!hasStaleEditor) renderAcctPopover(!hasOwnedHead);
  if (fetchQuota && !quotaLoading && (!S.quotaData || (Date.now() - quotaLastFetchedAt) > 15000)) {
    refreshQuota(false).catch(() => {});
  }
}

function openAcctPopover() {
  const pop = $('acctPopover');
  const btn = $('acctMenuBtn');
  if (!pop || !btn) return;
  cancelAnimatedClose(pop);
  closeMenu();
  closeSessionMenu();
  closeUsagePopover();
  ensureAcctResizeObserver();
  syncAcctPopoverSize(true);
  pop.dataset.prewarmed = '1';
  const hasStaleEditor = Boolean(pop.querySelector('.acct-name-inline-inp'));
  const hasOwnedHead = Boolean(pop.querySelector(':scope > [data-agy-acct-part="head"]'));
  renderAcctPopover(hasStaleEditor || !hasOwnedHead);
  pop.hidden = false;
  window.AgyOverlayHistory?.push?.('acctPopover', (opts) => closeAcctPopover(opts));
  btn.setAttribute('aria-expanded', 'true');
  window.AgyTouch?.attachMenuSlideSelect?.(pop, {
    getContainers: () => [pop], itemSelector: '.acct-pop-item:not(:disabled)', close: closeAcctPopover,
  });
  if (!S.quotaData || (Date.now() - quotaLastFetchedAt) > 15000) refreshQuota(false);
}

function toggleAcctPopover() {
  const pop = $('acctPopover');
  if (pop && !pop.hidden) closeAcctPopover();
  else openAcctPopover();
}

async function updateQuickAccount(patch) {
  const previous = { ...(S.serverSettings?.account || {}) };
  if (!S.serverSettings) S.serverSettings = {};
  S.serverSettings.account = { ...previous, ...patch };
  paintAccount();
  try {
    const r = await api('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: patch }) });
    if (r?.settings) S.serverSettings = r.settings;
    paintAccount();
  } catch (e) {
    S.serverSettings.account = previous;
    paintAccount();
    toast(friendlyErrorText(e, '操作失败，请稍后重试'));
  }
}

function chooseAccountAvatar() {
  if (!acctAvatarInput) {
    acctAvatarInput = document.createElement('input');
    acctAvatarInput.type = 'file';
    acctAvatarInput.accept = 'image/*';
    acctAvatarInput.hidden = true;
    document.body.appendChild(acctAvatarInput);
    acctAvatarInput.addEventListener('change', async () => {
      const file = acctAvatarInput.files?.[0];
      acctAvatarInput.value = '';
      if (!file) return;
      try { await updateQuickAccount({ avatar: await compressAvatarImage(file) }); }
      catch (e) { toast(friendlyErrorText(e, '操作失败，请稍后重试')); }
    });
  }
  acctAvatarInput.click();
}

function upsertAcctPopoverPart(pop, partName, nextNode, afterPartName = '') {
  const prev = pop.querySelector(`:scope > [data-agy-acct-part="${partName}"]`);
  if (!nextNode) { prev?.remove(); return null; }
  nextNode.dataset.agyAcctPart = partName;
  if (prev) { prev.replaceWith(nextNode); return nextNode; }
  const anchor = afterPartName ? pop.querySelector(`:scope > [data-agy-acct-part="${afterPartName}"]`) : null;
  if (anchor) { anchor.after(nextNode); return nextNode; }
  const firstForeign = [...pop.children].find((ch) => !ch.dataset?.agyAcctPart);
  if (firstForeign) pop.insertBefore(nextNode, firstForeign);
  else pop.appendChild(nextNode);
  return nextNode;
}

function upgradeDeviceSwitcherIcons(pop) {
  if (!pop || !window.kimiIcon) return;
  for (const elNode of pop.querySelectorAll('button, a, [role="menuitem"]')) {
    const kind = detectDeviceSwitcherKind(elNode);
    if (!kind) continue;
    if (elNode.dataset.agyDeviceIcon === kind && elNode.querySelector(`.kicon[data-agy-dev-ico="${kind}"]`)) continue;
    const isExternalNode = !elNode.closest('[data-agy-acct-part]');
    const existingKicon = elNode.querySelector('.kicon');
    const existingSvg = !existingKicon ? elNode.querySelector('svg') : null;
    const host = existingKicon || existingSvg;
    if (!isExternalNode && host && !isReusableBoltOrGenericIcon(existingKicon || host.parentElement || host)) {
      const svgMarkup = existingSvg ? String(existingSvg.outerHTML || '') : '';
      if (!/M13\s+9h8L11\s+24v-9H4l9-15|M13\s*2\s*L3\s*14|M13\s+10V3L4\s+14|polygon[^>]*13\s+2/i.test(svgMarkup)) continue;
    }
    const nextIco = window.kimiIcon(kind);
    nextIco.dataset.agyDevIco = kind;
    if (existingKicon) existingKicon.replaceWith(nextIco);
    else if (existingSvg) {
      const cls = existingSvg.getAttribute('class') || '';
      if (cls) nextIco.className = `${nextIco.className} ${cls}`.trim();
      existingSvg.replaceWith(nextIco);
    } else {
      const boltSpan = [...elNode.children].find((c) => String(c.textContent || '').trim() === '⚡');
      if (boltSpan) boltSpan.replaceWith(nextIco);
    }
    elNode.dataset.agyDeviceIcon = kind;
  }
}

function ensureAcctPopoverDeviceIconObserver(pop) {
  if (!pop || pop._agyDeviceIconObserver || typeof MutationObserver !== 'function') return;
  let scheduled = false;
  const obs = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; upgradeDeviceSwitcherIcons(pop); });
  });
  obs.observe(pop, { childList: true, subtree: true });
  pop._agyDeviceIconObserver = obs;
}

if (!window.__agyHostSwitchGuardBound) {
  window.__agyHostSwitchGuardBound = true;
  try {
    const hits = [...String(document.cookie || '').matchAll(/(?:^|;\s*)agyhost=([^;]*)/g)].map((m) => m[1]);
    if (hits.length > 1) writeCleanAgyHostCookie(hits[hits.length - 1] === 'b' ? 'b' : 'a');
  } catch { /* ignore */ }
}

function renderAcctPopover(force = false) {
  const pop = $('acctPopover');
  if (!pop || (acctNameEditing && pop.querySelector('.acct-name-inline-inp'))) return;
  ensureAcctPopoverDeviceIconObserver(pop);
  const acc = accountDisplay();
  const renderKey = JSON.stringify([acc.loggedOut ? 1 : 0, acc.name || '', acc.email || '', acc.avatar || '', S.agyReady ? 1 : 0, S.agyError ? String(S.agyError).slice(0, 120) : '']);
  const hasOwnedHead = Boolean(pop.querySelector(':scope > [data-agy-acct-part="head"]'));
  if (!force && hasOwnedHead && pop.dataset.renderKey === renderKey) {
    syncAcctPopoverSize(pop.dataset.prewarmed === '1');
    return;
  }
  pop.dataset.renderKey = renderKey;
  const headKey = JSON.stringify([acc.loggedOut ? 1 : 0, acc.name || '', acc.email || '', acc.avatar || '']);
  const warnText = (!acc.loggedOut && S.agyReady === false && S.agyError) ? agyErrorMessage(S.agyError) : '';
  const menuKey = JSON.stringify([acc.loggedOut ? 1 : 0]);

  const prevHead = pop.querySelector(':scope > [data-agy-acct-part="head"]');
  const loggedOutFlag = acc.loggedOut ? '1' : '0';
  if (!force && prevHead && prevHead.dataset.agyAcctPartKey !== headKey && prevHead.dataset.agyAcctLoggedOut === loggedOutFlag) {
    prevHead.dataset.agyAcctPartKey = headKey;
    const prevAva = prevHead.querySelector('.acct-pop-avatar .ava');
    if (prevAva) renderAvatarEl(prevAva, acc.avatar, acc.name);
    const prevName = prevHead.querySelector('.acct-pop-name');
    if (prevName) prevName.textContent = acc.name;
    const prevMeta = prevHead.querySelector('.acct-pop-meta');
    if (prevMeta) {
      let emailEl = prevMeta.querySelector('.acct-pop-email');
      if (acc.email) {
        if (!emailEl) { emailEl = el('div', 'acct-pop-email', acc.email); prevMeta.appendChild(emailEl); }
        else if (emailEl.textContent !== acc.email) emailEl.textContent = acc.email;
      } else if (emailEl) emailEl.remove();
    }
  } else if (force || !prevHead || prevHead.dataset.agyAcctPartKey !== headKey) {
    const head = el('div', 'acct-pop-head acct-pop-profile');
    head.dataset.agyAcctPartKey = headKey;
    head.dataset.agyAcctLoggedOut = loggedOutFlag;
    const avaBtn = el('button', 'acct-pop-avatar');
    avaBtn.type = 'button';
    avaBtn.title = acc.loggedOut ? '点击登录反重力 CLI 账号' : '更换头像';
    avaBtn.setAttribute('aria-label', acc.loggedOut ? '登录反重力 CLI 账号' : '更换头像');
    const ava = el('div', 'ava');
    renderAvatarEl(ava, acc.avatar, acc.name);
    avaBtn.appendChild(ava);
    avaBtn.addEventListener('click', (e) => { e.stopPropagation(); if (acc.loggedOut) startAgyCliLoginFlow(); else chooseAccountAvatar(); });
    const meta = el('div', 'acct-pop-meta');
    const nRow = el('div', 'acct-pop-name-row');
    const nameWrap = el('span', 'acct-name-edit-wrap');
    nameWrap.title = acc.loggedOut ? '点击登录反重力 CLI 账号' : '点击编辑昵称';
    nameWrap.appendChild(el('span', acc.loggedOut ? 'badge warn acct-pop-login-badge' : 'acct-pop-name set-label', acc.loggedOut ? '未登录（点击登录）' : acc.name));
    if (acc.loggedOut) {
      nameWrap.style.cursor = 'pointer';
      nameWrap.addEventListener('click', (e) => { e.stopPropagation(); startAgyCliLoginFlow(); });
    } else {
      const pen = el('button', 'acct-name-pencil');
      pen.type = 'button'; pen.title = '编辑昵称'; pen.setAttribute('aria-label', '编辑昵称');
      if (window.kimiIcon) pen.appendChild(window.kimiIcon('pencil')); else pen.textContent = '✎';
      nameWrap.appendChild(pen);
      const startEdit = (e) => {
        e.stopPropagation();
        if (acctNameEditing) return;
        acctNameEditing = true;
        nRow.innerHTML = '';
        const input = el('input', 'acct-name-inline-inp');
        input.type = 'text'; input.maxLength = 40; input.value = acc.name; input.setAttribute('aria-label', '昵称');
        nRow.appendChild(input);
        input.addEventListener('click', (ev) => ev.stopPropagation());
        let settled = false;
        const cancel = () => { if (settled) return; settled = true; acctNameEditing = false; renderAcctPopover(true); };
        const save = async () => {
          if (settled) return; settled = true;
          const name = input.value.trim();
          if (!name) { toast('昵称不能为空', { tone: 'info' }); cancel(); return; }
          if (name !== acc.name) await updateQuickAccount({ name });
          acctNameEditing = false; renderAcctPopover(true);
        };
        input.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); save(); }
          else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel(); }
        });
        input.addEventListener('blur', save);
        input.focus(); input.select();
      };
      nameWrap.addEventListener('click', startEdit);
      pen.addEventListener('click', startEdit);
    }
    nRow.appendChild(nameWrap);
    meta.appendChild(nRow);
    if (acc.email) meta.appendChild(el('div', 'acct-pop-email', acc.email));
    head.append(avaBtn, meta);
    upsertAcctPopoverPart(pop, 'head', head);
  }

  pop.querySelector(':scope > [data-agy-acct-part="harness"]')?.remove();
  const prevWarn = pop.querySelector(':scope > [data-agy-acct-part="warn"]');
  if (warnText) {
    if (force || !prevWarn || prevWarn.dataset.agyAcctPartKey !== warnText) {
      const warnEl = el('div', 'acct-pop-warn', warnText);
      warnEl.dataset.agyAcctPartKey = warnText;
      upsertAcctPopoverPart(pop, 'warn', warnEl, 'head');
    }
  } else prevWarn?.remove();

  let menu = pop.querySelector(':scope > [data-agy-acct-part="menu"]');
  if (!menu) {
    menu = el('div', 'acct-pop-menu');
    upsertAcctPopoverPart(pop, 'menu', menu, warnText ? 'warn' : 'head');
  }
  if (force || menu.dataset.agyAcctPartKey !== menuKey) {
    menu.dataset.agyAcctPartKey = menuKey;
    const mk = (key, iconName, label, subText, cls, onClick) => {
      const btn = el('button', 'acct-pop-item' + (cls ? ' ' + cls : ''));
      btn.type = 'button'; btn.dataset.agyAcctItem = '1'; btn.dataset.agyAcctKey = key;
      btn.dataset.agyAcctSig = JSON.stringify([iconName || '', label || '', subText || '', cls || '']);
      btn._agyOnClick = onClick;
      if (iconName && window.kimiIcon) btn.appendChild(window.kimiIcon(iconName));
      btn.appendChild(el('span', null, label));
      if (subText) btn.appendChild(el('span', 'acct-pop-item-sub', subText));
      btn.addEventListener('click', (e) => { e.stopPropagation(); btn._agyOnClick?.(); });
      return btn;
    };
    const desired = [];
    if (acc.loggedOut) desired.push(mk('login', 'switch-account', '登录反重力 CLI', '', 'upgrade', () => startAgyCliLoginFlow()));
    desired.push(mk('quota', 'bolt', '额度面板', '', '', () => { closeAcctPopover(); openUsagePopover(); }));
    desired.push(mk('settings', 'settings', '设置', '', '', () => { closeAcctPopover(); closeMobileDrawer(); openSettings('account'); }));
    if (!acc.loggedOut) {
      const sep = el('div', 'acct-pop-sep'); sep.dataset.agyAcctItem = '1'; sep.dataset.agyAcctKey = 'sep';
      desired.push(sep);
      desired.push(mk('logout', 'logout', '退出登录', '', 'danger', () => logoutGoogleAccount({ removeSaved: false })));
    }

    const ownByKey = new Map();
    for (const ch of [...menu.children]) {
      if (!ch.dataset?.agyAcctItem) continue;
      const k = ch.dataset.agyAcctKey || '';
      if (k && !ownByKey.has(k)) ownByKey.set(k, ch); else ch.remove();
    }
    const usedKeys = new Set();
    const placeItem = (nextNode, refNode) => {
      const key = nextNode.dataset.agyAcctKey; usedKeys.add(key);
      const prevNode = ownByKey.get(key);
      const node = prevNode || nextNode;
      if (prevNode) {
        node._agyOnClick = nextNode._agyOnClick;
        if (prevNode.dataset.agyAcctSig !== nextNode.dataset.agyAcctSig) {
          prevNode.className = nextNode.className;
          prevNode.dataset.agyAcctSig = nextNode.dataset.agyAcctSig;
          prevNode.replaceChildren(...nextNode.childNodes);
        }
      }
      if (refNode === undefined) { if (!prevNode) menu.appendChild(node); }
      else if (refNode !== node) menu.insertBefore(node, refNode);
    };
    desired.filter((n) => !n.classList.contains('danger')).forEach((n, idx) => placeItem(n, menu.children[idx] || null));
    desired.filter((n) => n.classList.contains('danger')).forEach((n) => placeItem(n, undefined));
    for (const [key, node] of ownByKey) if (!usedKeys.has(key)) node.remove();
  }
  upgradeDeviceSwitcherIcons(pop);
  syncAcctPopoverSize(pop.dataset.prewarmed === '1');
}

/* ── Quota Panel & Polling ── */
let quotaAutoTimer = null;
let quotaLoading = false;
let quotaError = '';
let quotaLastFetchedAt = 0;
let quotaReqSeq = 0;
let localTokenUsageCache = { gateway: null, fetchedAt: 0 };
let localTokenFetchInFlight = false;
let localTokenFetchAgain = false;
let openDesignAuthPollTimer = null;
let openDesignAuthState = null;

let quotaFilterTab = (() => {
  try {
    const saved = localStorage.getItem(QUOTA_TAB_KEY);
    return (saved === 'gateway' || (saved && saved.startsWith('prov:'))) ? saved : 'gateway';
  } catch { return 'gateway'; }
})();
const saveQuotaTab = (tabId) => { try { localStorage.setItem(QUOTA_TAB_KEY, tabId); } catch { /* ignore */ } };

let pinnedQuotaRow = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem(QUOTA_PIN_KEY) || 'null');
    return raw && raw.key && raw.sel ? raw : null;
  } catch { return null; }
})();

function getQuotaLoadState() { return { loading: quotaLoading, error: quotaError }; }

function savePinnedQuotaRow(entry) {
  pinnedQuotaRow = entry && entry.key ? { key: entry.key, sel: entry.sel } : null;
  try {
    if (pinnedQuotaRow) localStorage.setItem(QUOTA_PIN_KEY, JSON.stringify(pinnedQuotaRow));
    else localStorage.removeItem(QUOTA_PIN_KEY);
  } catch { /* ignore */ }
  updateUsageFabBadge(S.quotaData);
}

function togglePinnedQuotaRow(entry) {
  const willPin = !pinnedQuotaRow || pinnedQuotaRow.key !== entry.key;
  savePinnedQuotaRow(willPin ? entry : null);
  const pop = $('usagePopover');
  if (pop && !pop.hidden) {
    renderQuotaContent(pop, S.quotaData);
    if (typeof clampBarPopoverPosition === 'function') clampBarPopoverPosition(pop, '--usage-pop-shift');
  }
  if (typeof settingsCtrl !== 'undefined' && settingsCtrl) settingsCtrl.refreshIfOpen('account');
}

function updateUsageFabBadge(data) {
  const dot = $('usageFabDot');
  const lbl = $('usageFabLabel');
  const btn = $('usageFab');
  if (!dot || !lbl) return;
  const d = data || S.quotaData || {};
  if (pinnedQuotaRow && pinnedQuotaRow.sel) {
    const pm = resolvePinnedQuotaMetric(d, pinnedQuotaRow.sel);
    if (pm) {
      const labelPrefix = `${pinnedQuotaRow.sel.groupLabelText ? pinnedQuotaRow.sel.groupLabelText + ' · ' : ''}${pinnedQuotaRow.sel.titleText || ''}`;
      if (pm.unavailable || !Number.isFinite(Number(pm.remRaw))) {
        dot.dataset.state = 'local'; lbl.textContent = '--';
        if (btn) btn.title = `已固定：${labelPrefix} 暂不可用（在额度面板再次点击该行可取消固定）`;
      } else {
        const r1 = Math.round(Number(pm.remRaw) * 10) / 10;
        dot.dataset.state = r1 <= 15 ? 'danger' : r1 <= 40 ? 'warn' : 'ok';
        lbl.textContent = pm.text;
        if (btn) btn.title = `已固定：${labelPrefix} 剩余 ${pm.text}（在额度面板再次点击该行可取消固定）`;
      }
      return;
    }
  }
  const gq = d.googleQuota || {};
  const gw = d.gateway || S.gatewayTotals || {};
  const provList = getQuotaProvidersList(d);
  const selectedProv = quotaFilterTab.startsWith('prov:') ? provList.find((p) => `prov:${p.id}` === quotaFilterTab) : null;
  if (selectedProv) {
    const q = selectedProv.quota || {};
    const pName = selectedProv.name || selectedProv.id;
    const pTok = Number(selectedProv.tokenUsage?.totalTokens || 0);
    if ((q.quotaKind === 'kimi' || q.quotaKind === 'minimax') && q.connected) {
      const wins = normalizeKimiUsages(q.usages);
      if (wins.length) {
        const m = Math.max(...wins.map((w) => w.pct));
        const remPct = Math.max(0, Math.round((100 - m) * 10) / 10);
        dot.dataset.state = remPct <= 15 ? 'danger' : remPct <= 40 ? 'warn' : 'ok';
        lbl.textContent = `${remPct}%`;
        if (btn) btn.title = `${pName}: 剩余 ${remPct}%（已用 ${m}%） · 本机 ${fmtCount(pTok)} tok`;
        return;
      }
    } else if (q.quotaKind === 'opendesign' && q.connected) {
      const wins = Array.isArray(q.windows) ? q.windows : [];
      if (wins.length) {
        const minRem = Math.min(...wins.map((w) => Math.max(0, Math.min(100, Number(w.remainingPct != null ? w.remainingPct : (100 - Number(w.usedRatio || 0) * 100))))));
        const remPct = Math.max(0, Math.round(minRem * 10) / 10);
        const usedPct = Math.max(0, Math.round((100 - minRem) * 10) / 10);
        dot.dataset.state = remPct <= 15 ? 'danger' : remPct <= 40 ? 'warn' : 'ok';
        lbl.textContent = Number.isInteger(remPct) ? `${remPct}%` : `${remPct.toFixed(1)}%`;
        const planLabel = q.plan?.label ? ` (${q.plan.label})` : '';
        const walletText = q.wallet && Number.isFinite(Number(q.wallet.balanceUsd)) ? ` · 钱包 ${fmtQuotaUsd(q.wallet.balanceUsd)}` : '';
        if (btn) btn.title = `${pName}${planLabel}: 剩余 ${remPct}%（已用 ${usedPct}%）${walletText} · 本机 ${fmtCount(pTok)} tok`;
        return;
      }
      if (q.needsConsoleAuth) {
        dot.dataset.state = 'ok'; lbl.textContent = pTok > 0 ? fmtCount(pTok) : 'API';
        if (btn) btn.title = `${pName}: 模型 API 已连接 · 打开额度面板一键授权查看 5h / 每周限额`;
        return;
      }
    } else if (q.quotaKind === 'credits' && q.connected && Number(q.totalCredits || 0) > 0) {
      const remPct = Math.max(0, Math.round((1 - Number(q.usedRatio || 0)) * 1000) / 10);
      dot.dataset.state = remPct <= 15 ? 'danger' : remPct <= 40 ? 'warn' : 'ok';
      lbl.textContent = `${remPct}%`;
      if (btn) btn.title = `${pName}: 剩余 $${Number(q.remainingCredits || 0).toFixed(2)} / $${Number(q.totalCredits || 0).toFixed(2)}`;
      return;
    } else if (q.quotaKind === 'balance' && q.connected && Array.isArray(q.balances) && q.balances.length) {
      const b0 = q.balances[0];
      const sym = b0.currency === 'USD' ? '$' : (b0.currency === 'CNY' ? '¥' : `${b0.currency} `);
      dot.dataset.state = q.available !== false ? 'ok' : 'danger';
      lbl.textContent = `${sym}${Number(b0.total || 0).toFixed(2)}`;
      if (btn) btn.title = `${pName}: 余额 ${sym}${b0.total} · 本机 ${fmtCount(pTok)} tok`;
      return;
    }
    dot.dataset.state = 'local'; lbl.textContent = pTok > 0 ? fmtCount(pTok) : '--';
    if (btn) btn.title = `${pName} · 本机 ${fmtCount(pTok)} tok`;
    return;
  }
  const grp = gq.connected ? resolveGoogleQuotaGroup(gq.groups, S.modelId) : null;
  const usedPct = extractGoogleGroupUsedPct(grp);
  if (usedPct != null) {
    const remPct = Math.max(0, Math.round((100 - usedPct) * 10) / 10);
    dot.dataset.state = remPct <= 15 ? 'danger' : remPct <= 40 ? 'warn' : 'ok';
    lbl.textContent = `${remPct}%`;
    if (btn) btn.title = `Antigravity (${grp.label}): 剩余 ${remPct}%（已用 ${usedPct}%） · 本机 ${fmtCount(gw.totalTokens || 0)} tok`;
    return;
  }
  dot.dataset.state = 'local';
  const tok = Number(gw.totalTokens || 0);
  lbl.textContent = tok > 0 ? fmtCount(tok) : '--';
  if (btn) btn.title = '查看实时额度（每5分钟自动刷新）';
}

/* ── Open Design Device Auth ── */
function stopOpenDesignAuthPoll() {
  if (openDesignAuthPollTimer) { clearTimeout(openDesignAuthPollTimer); openDesignAuthPollTimer = null; }
}
function rerenderOpenDesignAuthViews() {
  const pop = $('usagePopover');
  if (pop && !pop.hidden) renderQuotaContent(pop, S.quotaData);
  if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
}
function cancelOpenDesignDeviceAuth() {
  const loginId = openDesignAuthState?.loginId;
  stopOpenDesignAuthPoll();
  openDesignAuthState = null;
  if (loginId) api('/api/quota/opendesign/device/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ loginId }) }).catch(() => {});
  rerenderOpenDesignAuthViews();
}
async function startOpenDesignDeviceAuth(options = {}) {
  const prePopup = (options?.prePopup && !options.prePopup.closed)
    ? options.prePopup
    : openAgyAuthPopup('agyOpenDesignAuth', '正在打开 Open Design 授权页…');
  stopOpenDesignAuthPoll();
  openDesignAuthState = { status: 'starting' };
  rerenderOpenDesignAuthViews();
  try {
    const r = await api('/api/quota/opendesign/device/start', { method: 'POST' });
    if (!r?.ok || !r.loginId || !r.activationUrl) throw new Error(r?.error || '授权发起失败');
    const loginId = r.loginId;
    openDesignAuthState = { status: 'waiting', loginId, userCode: r.userCode || '', intervalMs: Math.max(1500, (Number(r.pollIntervalSeconds) || 2) * 1000) };
    if (!navigateAgyAuthPopup(prePopup, r.activationUrl, 'agyOpenDesignAuth')) toast('浏览器拦截了授权页，请允许弹窗后重试');
    rerenderOpenDesignAuthViews();
    const poll = async () => {
      if (!openDesignAuthState || openDesignAuthState.loginId !== loginId) return;
      try {
        const st = await api(`/api/quota/opendesign/device/status?loginId=${encodeURIComponent(loginId)}`);
        if (!openDesignAuthState || openDesignAuthState.loginId !== loginId) return;
        if (st?.status === 'approved') {
          openDesignAuthState = null;
          if (S.serverSettings) S.serverSettings.openDesignAuth = { ...(S.serverSettings.openDesignAuth || {}), connected: true, email: st.email || S.serverSettings.openDesignAuth?.email || '', updatedAt: Date.now() };
          toast(`Open Design 授权成功${st.email ? `（${st.email}）` : ''}`, { tone: 'ok' });
          await refreshQuota(true);
          return;
        }
        if (st && st.ok === false && st.status === 'expired') {
          openDesignAuthState = { status: 'error', error: st.error || '授权已过期，请重试' };
          rerenderOpenDesignAuthViews();
          return;
        }
      } catch { /* ignore transient */ }
      if (openDesignAuthState?.loginId === loginId) openDesignAuthPollTimer = setTimeout(poll, openDesignAuthState.intervalMs || 2000);
    };
    openDesignAuthPollTimer = setTimeout(poll, 1200);
  } catch (e) {
    closeAgyAuthPopup(prePopup);
    openDesignAuthState = { status: 'error', error: e?.message || '授权发起失败，请稍后重试' };
    rerenderOpenDesignAuthViews();
  }
}

async function switchOpenDesignAccount() {
  const prePopup = openAgyAuthPopup('agyOpenDesignAuth', '正在打开 Open Design 授权页…');
  await api('/api/quota/opendesign/disconnect', { method: 'POST' }).catch(() => {});
  if (S.serverSettings?.openDesignAuth) S.serverSettings.openDesignAuth = { connected: false, email: '', updatedAt: Date.now() };
  startOpenDesignDeviceAuth({ prePopup });
}

/* ── React Root Management ── */
const quotaRoots = new WeakMap();

function bindPopoverSwipe(container) {
  if (!container || container._quotaSwipeBound) return;
  container._quotaSwipeBound = true;
  let swStartX = 0, swStartY = 0, swActive = false, swLockedX = false;
  container.addEventListener('click', (ev) => {
    if (Date.now() < (container._quotaSuppressClickUntil || 0)) { ev.preventDefault(); ev.stopPropagation(); }
  }, true);
  const stepQuotaTab = (step, { haptic = false } = {}) => {
    const tabIds = container._quotaTabIds || [];
    if (tabIds.length < 2) return false;
    const curIdx = tabIds.indexOf(quotaFilterTab);
    const nextIdx = curIdx + step;
    if (curIdx < 0 || nextIdx < 0 || nextIdx >= tabIds.length) return false;
    quotaFilterTab = tabIds[nextIdx];
    saveQuotaTab(quotaFilterTab);
    const latestData = container._quotaLatestData || S.quotaData;
    renderQuotaContent(container, latestData, { ...(container._quotaLatestOpts || {}), _swipeDir: step > 0 ? 'next' : 'prev' });
    updateUsageFabBadge(latestData);
    if (haptic) { try { window.AgyTouch?.haptic?.(8); } catch { /* ignore */ } }
    return true;
  };
  const isHorizScrollableChild = (target) => {
    let cur = target?.nodeType === 1 ? target : target?.parentElement;
    while (cur && cur !== container) {
      if (cur.matches?.('input, textarea, select, [contenteditable="true"]')) return true;
      const ovx = getComputedStyle(cur).overflowX;
      if ((ovx === 'auto' || ovx === 'scroll') && cur.scrollWidth > cur.clientWidth + 4) return true;
      cur = cur.parentElement;
    }
    return false;
  };
  container.addEventListener('touchstart', (ev) => {
    swActive = false; swLockedX = false;
    if (ev.touches.length !== 1 || !Array.isArray(container._quotaTabIds) || container._quotaTabIds.length < 2 || isHorizScrollableChild(ev.target)) return;
    swStartX = ev.touches[0].clientX; swStartY = ev.touches[0].clientY; swActive = true;
  }, { passive: true });
  container.addEventListener('touchmove', (ev) => {
    if (!swActive || ev.touches.length !== 1) return;
    const dx = ev.touches[0].clientX - swStartX;
    const dy = ev.touches[0].clientY - swStartY;
    if (!swLockedX) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.25) swLockedX = true;
      else { swActive = false; return; }
    }
    if (ev.cancelable) ev.preventDefault();
    ev.stopPropagation();
  }, { passive: false });
  container.addEventListener('touchend', (ev) => {
    if (!swActive) return;
    const wasLocked = swLockedX; swActive = false; swLockedX = false;
    const t = ev.changedTouches?.[0];
    if (!t) return;
    const dx = t.clientX - swStartX; const dy = t.clientY - swStartY;
    if ((!wasLocked && Math.abs(dx) <= Math.abs(dy) * 1.25) || Math.abs(dx) < 36) return;
    if (stepQuotaTab(dx < 0 ? 1 : -1, { haptic: true })) container._quotaSuppressClickUntil = Date.now() + 260;
  }, { passive: true });
  container.addEventListener('touchcancel', () => { swActive = false; swLockedX = false; }, { passive: true });

  let whAccX = 0, whLastTs = 0, whLocked = false, whLockedAt = 0, whLastDir = 0, whPeak = 0, whMin = 0, whDecayed = false;
  container.addEventListener('wheel', (ev) => {
    if (ev.ctrlKey || !Array.isArray(container._quotaTabIds) || container._quotaTabIds.length < 2) return;
    const scale = ev.deltaMode === 1 ? 16 : (ev.deltaMode === 2 ? 120 : 1);
    const dx = ev.deltaX * scale, dy = ev.deltaY * scale;
    const absX = Math.abs(dx), absY = Math.abs(dy);
    if (absX < 2 || absX <= absY * 1.35 || isHorizScrollableChild(ev.target)) return;
    if (ev.cancelable) ev.preventDefault();
    const now = Date.now();
    if (now - whLastTs > 100) { whAccX = 0; whLocked = false; whDecayed = false; }
    whLastTs = now;
    const dir = dx > 0 ? 1 : -1;
    if (whLocked) {
      const elapsed = now - whLockedAt;
      if (dir !== whLastDir && elapsed >= 90 && absX >= 4) { whLocked = false; whDecayed = false; whAccX = 0; }
      else if (dir === whLastDir) {
        if (absX > whPeak && !whDecayed) whPeak = absX;
        if (absX < whMin) whMin = absX;
        if (absX <= Math.max(6, whPeak * 0.45)) whDecayed = true;
        if (whDecayed && elapsed >= 150 && absX >= Math.max(12, whMin * 2.2)) { whLocked = false; whDecayed = false; whAccX = 0; }
        else return;
      } else return;
    }
    if (whAccX !== 0 && (whAccX > 0 ? 1 : -1) !== dir) whAccX = 0;
    whAccX += dx;
    if (Math.abs(whAccX) >= 42) {
      const step = whAccX > 0 ? 1 : -1;
      whAccX = 0;
      if (stepQuotaTab(step)) { whLocked = true; whLastDir = step; whLockedAt = now; whPeak = absX; whMin = absX; whDecayed = false; }
    }
  }, { passive: false });
}

function renderQuotaContent(container, data, opts = {}) {
  if (!container) return;
  const d = data || S.quotaData || {};
  const gw = localTokenUsageCache.gateway || d.gateway || S.gatewayTotals || { sessions: 0, turns: 0, todayTurns: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, todayTokens: 0, byModel: [] };
  const gq = d.googleQuota || { connected: false, groups: [] };
  const provList = getQuotaProvidersList(d);
  const tabs = [['gateway', 'Antigravity', 'vendor-google'], ...provList.map((p) => [`prov:${p.id}`, p.name || p.id, getProviderIconName(p)])];

  if (!opts.inSettings) {
    if (!tabs.some((t) => t[0] === quotaFilterTab)) {
      const kimiProv = quotaFilterTab === 'kimi' ? provList.find((p) => p.vendor === 'kimi') : null;
      quotaFilterTab = kimiProv ? `prov:${kimiProv.id}` : tabs[0][0];
      saveQuotaTab(quotaFilterTab);
    }
    container._quotaTabIds = tabs.map((t) => t[0]);
    container._quotaLatestData = d;
    container._quotaLatestOpts = opts;
    bindPopoverSwipe(container);
  }

  let entry = quotaRoots.get(container);
  if (!entry || !entry.mount.isConnected) {
    const mount = document.createElement('div');
    mount.dataset.quotaReactHost = '1';
    mount.style.display = 'contents';
    if (opts.inSettings) container.replaceChildren(mount);
    else {
      for (const ch of [...container.children]) {
        if (!ch.classList?.contains('agy-pop-dragbar') && !ch.classList?.contains('agy-pop-pin-btn') && !ch.classList?.contains('agy-rh')) ch.remove();
      }
      container.appendChild(mount);
    }
    entry = { mount, root: createRoot(mount), scrollEl: null, lastTab: '' };
    quotaRoots.set(container, entry);
  }

  const activeTab = opts.inSettings ? 'all' : quotaFilterTab;
  const sameTab = entry.lastTab === activeTab;
  const prevScrollTop = (!opts.inSettings && sameTab && entry.scrollEl) ? entry.scrollEl.scrollTop : 0;
  entry.lastTab = activeTab;

  const curWsCwd = typeof activeWorkspaceCwd === 'function' ? activeWorkspaceCwd() : (S.draftCwd || S.serverSettings?.cwd || '');
  entry.root.render(
    <QuotaContentView
      inSettings={Boolean(opts.inSettings)}
      tabs={tabs}
      activeTab={activeTab}
      swipeDir={opts._swipeDir || ''}
      scrollRef={(node) => { entry.scrollEl = node; }}
      hasQuotaData={Boolean(data || S.quotaData)}
      quotaLoading={quotaLoading}
      quotaError={quotaError}
      gq={gq}
      gw={gw}
      provList={provList}
      localGateway={localTokenUsageCache.gateway}
      curWsCwd={curWsCwd}
      pinnedKey={pinnedQuotaRow?.key || ''}
      authState={openDesignAuthState}
      onSelectTab={(id) => {
        quotaFilterTab = id;
        saveQuotaTab(id);
        renderQuotaContent(container, container._quotaLatestData || S.quotaData, container._quotaLatestOpts || {});
        updateUsageFabBadge(container._quotaLatestData || S.quotaData);
      }}
      onTogglePin={togglePinnedQuotaRow}
      onRetry={() => refreshQuota(true)}
      onLogin={() => startAgyCliLoginFlow()}
      onStartOdAuth={startOpenDesignDeviceAuth}
      onCancelOdAuth={cancelOpenDesignDeviceAuth}
      onSwitchOdAccount={switchOpenDesignAccount}
      onOpenProviders={() => { closeUsagePopover(); closeAcctPopover(); if (typeof closeMenu === 'function') closeMenu(); openSettings('providers'); }}
      onOpenWorkspaceStats={(wsId) => { setTokenWorkspaceFromPopoverLazy(wsId); closeUsagePopover(); if (typeof openSettings === 'function') openSettings('account'); }}
    />,
  );

  if (!opts.inSettings) {
    requestAnimationFrame(() => {
      const sc = entry.scrollEl;
      if (!sc) return;
      sc.classList.remove('is-swipe-next', 'is-swipe-prev');
      if (opts._swipeDir === 'next' || opts._swipeDir === 'prev') {
        void sc.offsetWidth;
        sc.classList.add(opts._swipeDir === 'next' ? 'is-swipe-next' : 'is-swipe-prev');
      }
      sc.scrollTop = prevScrollTop > 0 ? prevScrollTop : 0;
    });
  }
}

function renderDailyTokenDashboard(container, data) {
  if (!container) return;
  renderReactHost(container, <LazyTokenDashboard data={data} />);
}

async function refreshLocalTokenUsage() {
  if (localTokenFetchInFlight) { localTokenFetchAgain = true; return; }
  localTokenFetchInFlight = true;
  try {
    const r = await api('/api/token-usage');
    if (r?.gateway) {
      localTokenUsageCache = { gateway: r.gateway, fetchedAt: Number(r.fetchedAt || Date.now()) };
      S.gatewayTotals = r.gateway;
      if (S.quotaData) S.quotaData = { ...S.quotaData, gateway: r.gateway };
      const pop = $('usagePopover');
      if (pop && !pop.hidden) {
        renderQuotaContent(pop, { ...(S.quotaData || {}), gateway: r.gateway });
        if (typeof clampBarPopoverPosition === 'function') clampBarPopoverPosition(pop, '--usage-pop-shift');
      }
    }
  } catch { /* ignore */ } finally {
    localTokenFetchInFlight = false;
    if (localTokenFetchAgain) { localTokenFetchAgain = false; refreshLocalTokenUsage().catch(() => {}); }
  }
}

async function refreshQuota(showSpinner = false) {
  if (quotaLoading && !showSpinner) return S.quotaData;
  const reqSeq = ++quotaReqSeq;
  quotaLoading = true;
  quotaError = '';
  const pop = $('usagePopover');
  if (pop && !pop.hidden) {
    renderQuotaContent(pop, S.quotaData);
    clampBarPopoverPosition(pop, '--usage-pop-shift');
  }
  Promise.resolve().then(() => { if (quotaLoading && settingsCtrl) settingsCtrl.refreshIfOpen('account'); });
  let modelsOutOfSync = false;
  try {
    const r = await api('/api/quota' + (showSpinner ? '?refresh=1' : ''));
    if (reqSeq !== quotaReqSeq) return S.quotaData;
    S.quotaData = r;
    quotaLastFetchedAt = Date.now();
    quotaError = '';
    if (r.gateway) { S.gatewayTotals = r.gateway; localTokenUsageCache = { gateway: r.gateway, fetchedAt: Date.now() }; }
    const nextPlan = r.googleQuota?.plan || r.google?.plan;
    const nextEmail = r.googleQuota?.email || r.google?.email;
    if ((r.account || nextPlan || nextEmail) && S.serverSettings) {
      S.serverSettings.account = {
        ...(S.serverSettings.account || {}),
        ...(r.account || {}),
        ...(nextPlan ? { plan: nextPlan } : {}),
        ...(nextEmail && !r.activeGoogleAccountId && !r.account?.loggedOut ? { email: nextEmail } : {}),
      };
      paintAccount();
    }
    if (Array.isArray(r.acpModels) && r.acpModels.length) {
      const curIds = new Set((S.models || []).filter((m) => Boolean(m) && !m.custom && !String(m?.id || '').startsWith('custom:')).map((m) => m.id));
      modelsOutOfSync = r.acpModels.some((m) => !curIds.has(m.id)) || curIds.size !== r.acpModels.length;
    }
    const provListNow = getQuotaProvidersList(r);
    if (pinnedQuotaRow?.sel) {
      const ps = pinnedQuotaRow.sel;
      if (ps.kind === 'kimi' || (ps.kind === 'provider' && Array.isArray(r.providers) && !provListNow.some((p) => String(p?.id || '') === String(ps.id || '')))) savePinnedQuotaRow(null);
    }
    if (quotaFilterTab.startsWith('prov:') && !provListNow.some((p) => `prov:${p.id}` === quotaFilterTab)) {
      quotaFilterTab = 'gateway'; saveQuotaTab('gateway');
    } else if (quotaFilterTab === 'kimi') {
      const kimiProv = provListNow.find((p) => p.vendor === 'kimi');
      quotaFilterTab = kimiProv ? `prov:${kimiProv.id}` : 'gateway'; saveQuotaTab(quotaFilterTab);
    }
    updateUsageFabBadge(r);
  } catch (e) {
    if (reqSeq !== quotaReqSeq) return S.quotaData;
    quotaError = quotaErrorMessage(e, 'generic');
  } finally {
    if (reqSeq === quotaReqSeq) quotaLoading = false;
  }
  if (reqSeq !== quotaReqSeq) return S.quotaData;
  if (modelsOutOfSync) refreshAccountModelsAndState({ forceRestart: false, silent: true }).catch(() => {});
  if (pop && !pop.hidden) { renderQuotaContent(pop, S.quotaData); clampBarPopoverPosition(pop, '--usage-pop-shift'); }
  const acctPop = $('acctPopover');
  if (acctPop && (!acctPop.hidden || acctPop.dataset.prewarmed === '1')) renderAcctPopover();
  if (settingsCtrl) settingsCtrl.refreshIfOpen('account');
  return S.quotaData;
}

function closeUsagePopover(opts = {}) {
  window.AgyOverlayHistory?.remove?.('usagePopover', { fromPopState: Boolean(opts?.fromPopState) });
  const pop = $('usagePopover');
  const fab = $('usageFab');
  animateOutAndHide(pop, 135, () => { if (typeof syncStatusPillsBarVisibility === 'function') syncStatusPillsBarVisibility(); });
  if (fab) { fab.classList.remove('open'); fab.setAttribute('aria-expanded', 'false'); }
}

function openUsagePopover() {
  if (typeof isGeminiModalOpen === 'function' && isGeminiModalOpen()) return;
  if (typeof isFlowModalOpen === 'function' && isFlowModalOpen()) return;
  if ($('chatCol')?.classList.contains('is-empty')) {
    if (typeof openSettings === 'function') openSettings('account');
    return;
  }
  const pop = $('usagePopover');
  const fab = $('usageFab');
  if (!pop || !fab) return;
  cancelAnimatedClose(pop);
  closeMenu(); closeSessionMenu(); closeAcctPopover();
  window.AgyIdeas?.closePopover?.();
  if (S.bgAgentsPopOpen) { S.bgAgentsPopOpen = false; $('bgAgentsBtn')?.setAttribute('aria-expanded', 'false'); renderBgAgentsBar(); }
  if (S.stepsExpanded) { S.stepsExpanded = false; renderStepsDock(); }
  pop.hidden = false;
  window.AgyOverlayHistory?.push?.('usagePopover', (opts) => closeUsagePopover(opts));
  if ($('bgAgentsBar')) $('bgAgentsBar').hidden = false;
  const barRect = $('bgAgentsBar')?.getBoundingClientRect?.();
  pop.style.maxHeight = barRect && barRect.top > 0 ? `${Math.max(220, Math.min(560, Math.floor(barRect.top - 18)))}px` : '';
  fab.classList.add('open');
  fab.setAttribute('aria-expanded', 'true');
  renderQuotaContent(pop, S.quotaData);
  clampBarPopoverPosition(pop, '--usage-pop-shift');
  refreshLocalTokenUsage().catch(() => {});
  refreshQuota(true);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  const pop = $('usagePopover');
  if (pop && !pop.hidden) {
    refreshLocalTokenUsage().catch(() => {});
    refreshQuota(false).catch(() => {});
  }
});

if ($('usageFab')) {
  $('usageFab').addEventListener('click', (e) => {
    e.stopPropagation();
    const pop = $('usagePopover');
    if (pop && !pop.hidden) closeUsagePopover();
    else openUsagePopover();
  });
}

/* ── Global Contracts (backward compatible with shell & tests) ── */
window.__agyQuotaLoaded = true;
Object.defineProperty(window, 'pendingCliLogin', { get: () => pendingCliLogin, set: (v) => setPendingCliLogin(v), configurable: true });
Object.defineProperty(window, 'quotaAutoTimer', { get: () => quotaAutoTimer, set: (v) => { quotaAutoTimer = v; }, configurable: true });
window.QUOTA_AUTO_INTERVAL_MS = QUOTA_AUTO_INTERVAL_MS;
Object.assign(window, {
  syncAcctPopoverSize,
  friendlyErrorText,
  agyErrorMessage,
  quotaErrorMessage,
  agyCliLoginErrorMessage,
  fmtTokenExact,
  fmtTokenM,
  calcCacheHitRate,
  fmtCacheHitRate,
  fmtExactDateTime,
  fmtQuotaUsd,
  fmtQuotaDate,
  findWorkspaceUsageEntry,
  normalizeKimiUsages,
  extractGoogleGroupUsedPct,
  resolveGoogleQuotaGroup,
  getQuotaProvidersList,
  getProviderIconName,
  getAgyAuthError,
  setAgyAuthError,
  getQuotaLoadState,
  refreshAccountModelsAndState,
  triggerAgyCliLogin,
  submitAgyCliCode,
  startAgyCliLoginFlow,
  logoutGoogleAccount,
  openAcctPopover,
  closeAcctPopover,
  toggleAcctPopover,
  prewarmAcctPopover,
  renderAcctPopover,
  clearShadowAgyHostCookies,
  writeCleanAgyHostCookie,
  updateUsageFabBadge,
  renderQuotaContent,
  renderDailyTokenDashboard,
  refreshLocalTokenUsage,
  refreshQuota,
  stopQuotaPolling,
  openUsagePopover,
  closeUsagePopover,
  startOpenDesignDeviceAuth,
  cancelOpenDesignDeviceAuth,
});
if (typeof window.settingsCtrl?.refreshIfOpen === 'function') {
  window.settingsCtrl.refreshIfOpen('account');
}
