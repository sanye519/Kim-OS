import { useEffect, useRef, useState } from 'react';
import { renderReactHost, unmountReactHost } from '../shared/hosts.js';
import { createFlowBrowserController } from './flow-browser.jsx';

function EmbedSetupBox({ title, text, steps, needsUpgrade = false, extraBtnLabel = '', onExtraBtn = null }) {
  const [extensionDir, setExtensionDir] = useState('正在读取扩展位置…');
  useEffect(() => {
    if (needsUpgrade) return undefined;
    let cancelled = false;
    api('/api/gemini/embed')
      .then((info) => { if (!cancelled && info?.extensionDir) setExtensionDir(info.extensionDir); })
      .catch(() => { if (!cancelled) setExtensionDir('项目目录下的 extensions\\gemini-embed'); });
    return () => { cancelled = true; };
  }, [needsUpgrade]);

  const renderPostBtn = (label, cls, action, okMsg, errMsg) => (
    <button
      type="button"
      className={`gemini-embed-action${cls ? ` ${cls}` : ''}`}
      onClick={() => {
        api('/api/gemini/embed', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action }),
        })
          .then(() => toast(okMsg))
          .catch((e) => toast(e?.message || errMsg));
      }}
    >
      {label}
    </button>
  );

  return (
    <div className="gemini-embed-setup">
      <div className="gemini-embed-setup-title">{title}</div>
      {text ? <div className="gemini-embed-setup-text">{text}</div> : null}
      <ol className="gemini-embed-steps">
        {steps.map((s, idx) => <li key={`${idx}:${s}`}>{s}</li>)}
      </ol>
      {!needsUpgrade && <code className="gemini-embed-path">{extensionDir}</code>}
      <div className="gemini-embed-actions">
        {renderPostBtn(
          needsUpgrade ? '1. 打开扩展管理页' : '1. 打开扩展安装页',
          'primary',
          'open-install-page',
          needsUpgrade ? '扩展页已打开，请点击卡片上的刷新按钮' : '扩展页已打开，请开启「开发者模式」',
          '请手动打开浏览器扩展管理页',
        )}
        {!needsUpgrade && renderPostBtn('2. 打开扩展文件夹', '', 'open-folder', '文件夹已打开，请选择此文件夹安装', '打开文件夹失败')}
        <button type="button" className="gemini-embed-action" onClick={() => window.location.reload()}>
          {needsUpgrade ? '2. 刷新本页检测' : '3. 我装好了，重新检测'}
        </button>
        {extraBtnLabel && typeof onExtraBtn === 'function' && (
          <button type="button" className="gemini-embed-action" onClick={onExtraBtn}>{extraBtnLabel}</button>
        )}
      </div>
    </div>
  );
}

function GeminiEmbedView({ url }) {
  const hostRef = useRef(null);
  const [nonce, setNonce] = useState(() => String(Date.now()));
  const [fallbackVisible, setFallbackVisible] = useState(false);
  const showSetup = document.documentElement.dataset.agyGeminiEmbed !== '1';

  useEffect(() => {
    geminiEmbedHealthy = false;
    document.dispatchEvent(new Event('agy-gemini-mount-request'));
    if (document.documentElement.dataset.agyGeminiEmbed !== '1') return undefined;
    if (geminiEmbedTimeoutTimer) clearTimeout(geminiEmbedTimeoutTimer);
    const timer = setTimeout(() => {
      geminiEmbedTimeoutTimer = 0;
      if (!geminiEmbedHealthy) setFallbackVisible(true);
    }, 9000);
    geminiEmbedTimeoutTimer = timer;
    return () => {
      clearTimeout(timer);
      if (geminiEmbedTimeoutTimer === timer) geminiEmbedTimeoutTimer = 0;
    };
  }, [nonce]);

  const handleRetry = () => {
    setFallbackVisible(false);
    geminiEmbedHealthy = false;
    setNonce(String(Date.now()));
  };

  return (
    <div className="gemini-web-shell">
      <div
        ref={hostRef}
        className="gemini-embed-host"
        data-agy-gemini-embed-host="true"
        data-agy-gemini-url={url}
        data-agy-gemini-embed-nonce={nonce}
      />
      <div className="gemini-embed-fallback" hidden={!fallbackVisible}>
        <span className="gemini-embed-fallback-txt">页面响应较慢或受限？</span>
        <button type="button" className="gemini-embed-action" onClick={() => openGeminiAuthPopup()}>切换账号</button>
        <button type="button" className="gemini-embed-action" onClick={handleRetry}>重试</button>
        <button
          type="button"
          className="gemini-embed-action primary"
          onClick={() => { closeGeminiModal(); openGeminiWebDirect(); }}
        >
          新窗口打开
        </button>
      </div>
      {showSetup && (
        <EmbedSetupBox
          title="启用一次，之后直接在这里使用 Gemini"
          text="这是浏览器要求的一次性安装。完成后会复用浏览器里的 Google 登录状态，不需要远程画面或独立浏览器。"
          steps={[
            '点击下方“打开扩展安装页”，开启“开发人员模式”。',
            '点击“加载解压缩的扩展”，选择下方显示的 gemini-embed 文件夹。',
            '回到这里点击“重新检测”，Gemini 就会显示在弹窗中。',
          ]}
          extraBtnLabel="直接新窗口打开 Gemini"
          onExtraBtn={() => { closeGeminiModal(); openGeminiWebDirect(); }}
        />
      )}
    </div>
  );
}

function buildGeminiWebUrl() {
  // Gemini 官网跟随浏览器当前登录账号，不强迫使用 CLI 的授权账号。
  return 'https://gemini.google.com/app';
}

function isLocalBrowserHost() {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(window.location.hostname || '').toLowerCase());
}

function openGeminiWebWindow() {
  const url = buildGeminiWebUrl();
  const availW = Number(window.screen?.availWidth || window.innerWidth || 1440);
  const availH = Number(window.screen?.availHeight || window.innerHeight || 900);
  const width = Math.min(500, Math.max(400, Math.round(availW * 0.30)));
  const height = Math.min(860, Math.max(620, Math.round(availH * 0.86)));
  const left = Math.max(0, Number(window.screen?.availLeft || 0) + availW - width - 16);
  const top = Number(window.screen?.availTop || 0) + 48;
  const features = `popup=yes,width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes,noopener,noreferrer`;
  let win = window.open(url, 'agy_gemini_web_companion', features);
  if (!win) {
    win = window.open(url, '_blank', 'noopener,noreferrer');
  }
  if (!win) {
    toast('弹窗被拦截，请允许本站弹窗后重试');
    return false;
  }
  try { win.focus(); } catch { /* browser controlled */ }
  return true;
}

function openGeminiWebDirect() {
  const url = buildGeminiWebUrl();
  if (window.innerWidth <= 860) {
    const win = window.open(url, '_blank', 'noopener,noreferrer');
    if (!win) {
      toast('弹窗被拦截，请允许本站弹窗后重试');
      return false;
    }
    try { win.focus(); } catch { /* browser controlled */ }
    return true;
  }
  return openGeminiWebWindow();
}

// ── Shared Embed Modal & Multiplexed Bridge Primitives (Gemini + Flow) ──
function resolveEmbedWaiters(waiters) {
  if (!waiters.length) return;
  for (const fn of waiters.splice(0, waiters.length)) {
    try { fn(true); } catch { /* ignore */ }
  }
}

function waitForEmbedFrameReady({ waiters, isReady, ping, timeoutMs = 15000 }) {
  if (isReady()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(pinger);
      const idx = waiters.indexOf(finish);
      if (idx >= 0) waiters.splice(idx, 1);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(Boolean(isReady())), timeoutMs);
    const pinger = setInterval(() => { if (isReady()) return finish(true); ping(); }, 800);
    waiters.push(finish);
    ping();
  });
}

async function postEmbedBridgeResult(url, result) {
  const payload = JSON.stringify(result || { ok: false, error: 'empty result' });
  for (const delay of [0, 1000, 2500]) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    try {
      const resp = await fetch(url, {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: payload,
      });
      if (resp.ok || (resp.status >= 400 && resp.status < 500)) return;
    } catch { /* retry transient network error */ }
  }
}

function replyEmbedClickStage({ modalId, isOpenFn, getFrameFn, frameWin, origin, source, reqId, stage }) {
  const modal = $(modalId);
  if (modal) modal.classList.toggle('is-bg-click-stage', Boolean(stage && !isOpenFn()));
  const reply = () => {
    const fr = getFrameFn()?.getBoundingClientRect?.() || null;
    try {
      frameWin?.postMessage?.({
        source, action: 'bridge-click-stage-ack', reqId,
        ok: Boolean(fr && fr.width > 10 && fr.height > 10),
        rect: fr ? { left: fr.left, top: fr.top, width: fr.width, height: fr.height } : null,
        vw: window.innerWidth, vh: window.innerHeight,
      }, origin);
    } catch { /* ignore */ }
  };
  if (stage) requestAnimationFrame(() => requestAnimationFrame(reply));
  else reply();
}

function isEmbedModalVisible(modalId, keepaliveCls) {
  const modal = $(modalId);
  return Boolean(
    modal && !modal.hidden
    && !modal.classList.contains('is-closing')
    && !modal.classList.contains(keepaliveCls)
    && !modal.classList.contains('is-bg-running'),
  );
}

function closeEmbedModalCommon({ modalId, clearTimer, hasLiveFrame, isBusy, keepaliveCls, onKeepalive, onDone }) {
  const modal = $(modalId);
  if (!modal || modal.hidden || modal.classList.contains('is-closing')) return;
  clearTimer();
  const live = Boolean(hasLiveFrame());
  const runningBg = isBusy();
  modal.setAttribute('aria-hidden', 'true');
  modal.inert = !(live && runningBg);
  animateOutAndHide(modal, 150, () => {
    if (live) {
      modal.classList.toggle('is-bg-running', runningBg);
      modal.classList.toggle(keepaliveCls, !runningBg);
      if (!runningBg) onKeepalive?.();
    } else {
      modal.classList.remove(keepaliveCls, 'is-bg-running', 'is-bg-click-stage');
    }
    onDone?.();
  });
}

async function runIncomingEmbedBridgeJob({
  state, msg, isExtReady, outdatedError, timeoutError, postFailLabel,
  inspectStage, runStage, mountAndOpen, waitReady, retryMount, getFrame,
  postResult, settleBg, syncBtn, source, getOrigin,
}) {
  const jobId = String(msg?.jobId || '');
  const jobAction = String(msg?.action || '');
  if (!jobId || !jobAction) return;
  state.localActiveJobs.add(jobId);
  state.stage = jobAction === 'inspect' ? inspectStage : runStage;
  state.detail = '';
  syncBtn();
  const fail = async (status, error) => {
    state.localActiveJobs.delete(jobId);
    settleBg();
    await postResult(jobId, { ok: false, status, error });
  };
  if (!isExtReady()) return fail('extension_outdated', outdatedError());
  mountAndOpen(msg);
  let frameReady = await waitReady(10000);
  if (!frameReady || !getFrame()) {
    retryMount(msg);
    frameReady = await waitReady(11000);
  }
  const frame = getFrame();
  if (!frameReady || !frame?.contentWindow) return fail('frame_not_ready', timeoutError);
  try {
    frame.contentWindow.postMessage({ source, action: 'bridge-job', jobId, jobAction, payload: msg.payload || {} }, getOrigin(frame));
  } catch (err) {
    await fail('post_failed', `${postFailLabel}：${err?.message || err}`);
  }
}

function dispatchEmbedBridgeMessage({ state, msg, onJob, onCancel, settleBg, syncBtn }) {
  if (msg.type === 'hello' || msg.type === 'state') {
    state.serverBusy = Boolean(msg.busy);
    state.stage = String(msg.primaryJob?.stage || '');
    state.detail = String(msg.primaryJob?.detail || '');
    if (!state.serverBusy && !state.localActiveJobs.size) settleBg();
    else syncBtn();
  } else if (msg.type === 'job') {
    void onJob(msg);
  } else if (msg.type === 'cancel') {
    const jobId = String(msg.jobId || '');
    if (jobId) onCancel(jobId);
    state.localActiveJobs.delete(jobId);
    settleBg();
  }
}

function dismissPeerPopovers({ closeGemini = false, closeFlow = false } = {}) {
  if (closeGemini && typeof isGeminiModalOpen === 'function' && isGeminiModalOpen()) closeGeminiModal();
  if (closeFlow && typeof isFlowModalOpen === 'function' && isFlowModalOpen()) closeFlowModal();
  if (typeof closeUsagePopover === 'function') closeUsagePopover();
  if (typeof closeAcctPopover === 'function') closeAcctPopover();
  if (typeof closeMenu === 'function') closeMenu();
}

let geminiModalReady = false;
let geminiEmbedHealthy = false;
let geminiEmbedTimeoutTimer = 0;
let geminiPreloadTimer = 0;
let geminiCacheEvictTimer = 0;
const GEMINI_CACHE_TTL_MS = 30 * 60 * 1000;
const geminiBridgeState = {
  clientId: `gc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
  es: null, reconnectTimer: 0, localActiveJobs: new Set(), serverBusy: false,
  stage: '', detail: '', lastUrl: 'https://gemini.google.com/app', readyWaiters: [],
};

const isGeminiBridgeExtReady = () => document.documentElement.dataset.agyGeminiEmbed === '1'
  && Number(document.documentElement.dataset.agyGeminiEmbedV || 0) >= 1;
const isGeminiBridgeBusy = () => geminiBridgeState.localActiveJobs.size > 0 || Boolean(geminiBridgeState.serverBusy);
const getGeminiModalFrame = () => $('geminiModalBody')?.querySelector('iframe[data-agy-gemini-frame="true"]') || $('geminiModalBody')?.querySelector('iframe') || null;
function isSafeGeminiWebUrlClient(raw) {
  try { const u = new URL(String(raw || '').trim()); return u.protocol === 'https:' && u.hostname.toLowerCase() === 'gemini.google.com'; }
  catch { return false; }
}
const resolveGeminiFrameReadyWaiters = () => resolveEmbedWaiters(geminiBridgeState.readyWaiters);
function postGeminiModalMessage(payload) {
  const frame = getGeminiModalFrame();
  if (!frame?.contentWindow) return false;
  try { frame.contentWindow.postMessage({ source: 'agy-gemini-embed', ...payload }, 'https://gemini.google.com'); return true; }
  catch { return false; }
}
const waitForGeminiFrameReady = (timeoutMs = 15000) => waitForEmbedFrameReady({
  waiters: geminiBridgeState.readyWaiters,
  isReady: () => Boolean(geminiEmbedHealthy && getGeminiModalFrame()),
  ping: () => postGeminiModalMessage({ action: 'ping' }),
  timeoutMs,
});

function syncGeminiToggleBtn() {
  const btn = $('rpGeminiLauncherBtn');
  if (!btn) return;
  const opened = isGeminiModalOpen();
  const running = isGeminiBridgeBusy();
  const stageText = geminiBridgeState.stage
    ? `${geminiBridgeState.stage}${geminiBridgeState.detail ? ` · ${geminiBridgeState.detail}` : ''}`
    : '后台运行中';
  btn.classList.toggle('on', opened);
  btn.classList.toggle('is-running', running);
  btn.setAttribute('aria-expanded', opened ? 'true' : 'false');
  btn.title = running
    ? `Gemini 网页版后台运行中：${stageText}（点击可${opened ? '收起到后台继续' : '展开查看'}）`
    : (opened ? '关闭 Gemini 网页版' : '打开 Gemini 网页版');
}

function clearGeminiCacheEvictTimer() {
  if (geminiCacheEvictTimer) { clearTimeout(geminiCacheEvictTimer); geminiCacheEvictTimer = 0; }
}

function scheduleGeminiCacheEviction() {
  clearGeminiCacheEvictTimer();
  if (isGeminiBridgeBusy()) return;
  geminiCacheEvictTimer = setTimeout(() => {
    geminiCacheEvictTimer = 0;
    if (isGeminiModalOpen() || isGeminiBridgeBusy()) return;
    const body = $('geminiModalBody');
    const modal = $('geminiModal');
    unmountReactHost(body);
    if (modal) modal.classList.remove('is-keepalive', 'is-bg-running', 'is-bg-click-stage');
    geminiModalReady = false;
    geminiEmbedHealthy = false;
    sendGeminiBridgeHeartbeat();
  }, GEMINI_CACHE_TTL_MS);
}

let geminiMountKey = 0;
function mountGeminiFrameInto(body, url) {
  if (!body) return;
  geminiEmbedHealthy = false;
  if (geminiEmbedTimeoutTimer) { clearTimeout(geminiEmbedTimeoutTimer); geminiEmbedTimeoutTimer = 0; }
  geminiMountKey += 1;
  renderReactHost(body, <GeminiEmbedView key={geminiMountKey} url={url || buildGeminiWebUrl()} />);
  geminiModalReady = true;
}

function ensureGeminiMountedInBackground({ targetUrl = '', forceRemount = false } = {}) {
  const modal = $('geminiModal');
  const body = $('geminiModalBody');
  if (!modal || !body) return false;
  clearGeminiCacheEvictTimer();
  const wantUrl = isSafeGeminiWebUrlClient(targetUrl) ? targetUrl : '';
  const curUrl = geminiBridgeState.lastUrl || body.querySelector('.gemini-embed-host')?.dataset?.agyGeminiMountedUrl || '';
  if (forceRemount || !geminiModalReady || !getGeminiModalFrame() || Boolean(wantUrl && curUrl && wantUrl !== curUrl)) {
    const mountUrl = wantUrl || buildGeminiWebUrl();
    geminiBridgeState.lastUrl = mountUrl;
    geminiEmbedHealthy = false;
    mountGeminiFrameInto(body, mountUrl);
  }
  if (!isGeminiModalOpen()) {
    modal.classList.remove('is-keepalive', 'is-closing');
    modal.classList.add('is-bg-running');
    modal.setAttribute('aria-hidden', 'true');
    modal.inert = false;
    modal.hidden = true;
  }
  syncGeminiToggleBtn();
  sendGeminiBridgeHeartbeat();
  return Boolean(getGeminiModalFrame());
}

function settleGeminiBackgroundState() {
  const modal = $('geminiModal');
  if (!modal || isGeminiModalOpen() || isGeminiBridgeBusy()) { syncGeminiToggleBtn(); return; }
  modal.classList.remove('is-bg-running', 'is-bg-click-stage');
  if (geminiModalReady && getGeminiModalFrame()) {
    modal.classList.add('is-keepalive');
    modal.hidden = true;
    modal.inert = true;
    modal.setAttribute('aria-hidden', 'true');
    scheduleGeminiCacheEviction();
  }
  syncGeminiToggleBtn();
}

function preloadGeminiModalInBackground() {
  if (document.documentElement.dataset.agyGeminiEmbed !== '1' || isGeminiBridgeBusy()) return;
  const modal = $('geminiModal');
  const body = $('geminiModalBody');
  if (!modal || !body || (geminiModalReady && body.querySelector('iframe'))) return;
  clearGeminiCacheEvictTimer();
  mountGeminiFrameInto(body, buildGeminiWebUrl());
  modal.classList.add('is-keepalive');
  modal.setAttribute('aria-hidden', 'true');
  modal.inert = true;
  modal.hidden = true;
  scheduleGeminiCacheEviction();
}

function scheduleGeminiBackgroundPreload(delayMs = 200) {
  if (geminiModalReady && $('geminiModalBody')?.querySelector('iframe')) return;
  if (geminiPreloadTimer) clearTimeout(geminiPreloadTimer);
  geminiPreloadTimer = setTimeout(() => {
    geminiPreloadTimer = 0;
    if (document.documentElement.dataset.agyGeminiEmbed === '1') preloadGeminiModalInBackground();
  }, delayMs);
}

if (typeof MutationObserver === 'function') {
  new MutationObserver(() => {
    sendGeminiBridgeHeartbeat();
    if (document.documentElement.dataset.agyGeminiEmbed !== '1' || !window.__agyBootSettled) return;
    scheduleGeminiBackgroundPreload(2500);
  }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-agy-gemini-embed', 'data-agy-gemini-embed-v', 'data-agy-embed-version'],
  });
}

const isGeminiModalOpen = () => isEmbedModalVisible('geminiModal', 'is-keepalive');

function openGeminiModal() {
  if (document.documentElement.dataset.agyGeminiEmbed !== '1' && !isLocalBrowserHost()) {
    openGeminiWebDirect();
    return;
  }
  const modal = $('geminiModal');
  const body = $('geminiModalBody');
  if (!modal || !body) return;
  clearGeminiCacheEvictTimer();
  cancelAnimatedClose(modal);
  dismissPeerPopovers({ closeFlow: true });
  if (!geminiModalReady) mountGeminiFrameInto(body, buildGeminiWebUrl());
  modal.classList.remove('is-keepalive', 'is-bg-running', 'is-bg-click-stage');
  modal.setAttribute('aria-hidden', 'false');
  modal.inert = false;
  modal.hidden = false;
  window.AgyOverlayHistory?.push?.('geminiModal', (opts) => closeGeminiModal(opts));
  syncRightPanelIcon();
  sendGeminiBridgeHeartbeat();
  requestAnimationFrame(() => {
    if (!isGeminiModalOpen()) return;
    const frame = body.querySelector('iframe');
    window.focusIfDesktop?.(frame || modal.querySelector('.gemini-modal-dialog'), { preventScroll: true });
  });
}

function closeGeminiModal(opts = {}) {
  window.AgyOverlayHistory?.remove?.('geminiModal', { fromPopState: Boolean(opts?.fromPopState) });
  closeEmbedModalCommon({
    modalId: 'geminiModal',
    clearTimer: () => { if (geminiEmbedTimeoutTimer) { clearTimeout(geminiEmbedTimeoutTimer); geminiEmbedTimeoutTimer = 0; } },
    hasLiveFrame: () => geminiModalReady && $('geminiModal')?.querySelector('iframe'),
    isBusy: isGeminiBridgeBusy,
    keepaliveCls: 'is-keepalive',
    onKeepalive: scheduleGeminiCacheEviction,
    onDone: () => { syncRightPanelIcon(); sendGeminiBridgeHeartbeat(); },
  });
}

const GEMINI_ACCOUNT_CHOOSER_URL = `https://accounts.google.com/AccountChooser?continue=${encodeURIComponent('https://gemini.google.com/app')}`;
const GEMINI_AUTH_MESSAGE_ORIGINS = new Set([
  'https://gemini.google.com',
  'https://accounts.google.com',
  'https://ogs.google.com',
  'https://myaccount.google.com',
]);
let geminiAuthPopupWin = null;
let geminiAuthPopupPollTimer = 0;
let geminiAuthBlockedLastAt = 0;

function reloadGeminiModal() {
  const body = $('geminiModalBody');
  if (!body) return;
  mountGeminiFrameInto(body, buildGeminiWebUrl());
  if (!isGeminiModalOpen()) openGeminiModal();
}

function openGeminiAuthPopup(rawUrl = '') {
  let targetUrl = GEMINI_ACCOUNT_CHOOSER_URL;
  try {
    const u = new URL(String(rawUrl || '').trim());
    const h = u.hostname.toLowerCase();
    if (u.protocol === 'https:' && ['accounts.google.com', 'gemini.google.com', 'myaccount.google.com'].includes(h)) {
      targetUrl = u.href;
    }
  } catch { /* fallback to AccountChooser */ }

  const availW = Number(window.screen?.availWidth || window.innerWidth || 1440);
  const availH = Number(window.screen?.availHeight || window.innerHeight || 900);
  const w = Math.min(560, Math.max(420, Math.round(availW * 0.4)));
  const h = Math.min(760, Math.max(580, Math.round(availH * 0.82)));
  const left = Math.max(0, Math.round((availW - w) / 2));
  const top = Math.max(0, Math.round((availH - h) / 2));
  const features = `popup=yes,noopener=no,width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`;

  try {
    if (geminiAuthPopupWin && !geminiAuthPopupWin.closed) {
      geminiAuthPopupWin.location.href = targetUrl;
      geminiAuthPopupWin.focus();
    } else {
      geminiAuthPopupWin = window.open(targetUrl, 'agyGeminiGoogleAuth', features);
      geminiAuthPopupWin?.focus?.();
    }
  } catch {
    geminiAuthPopupWin = window.open(targetUrl, '_blank', 'noopener,noreferrer');
  }

  if (!geminiAuthPopupWin) {
    toast('浏览器拦截了账号切换弹窗，请允许本页弹窗后重试', { tone: 'err' });
    return false;
  }

  if (geminiAuthPopupPollTimer) clearInterval(geminiAuthPopupPollTimer);
  const startedAt = Date.now();
  geminiAuthPopupPollTimer = setInterval(() => {
    const expired = (Date.now() - startedAt) > 10 * 60 * 1000;
    const closed = !geminiAuthPopupWin || geminiAuthPopupWin.closed;
    if (!closed && !expired) return;
    clearInterval(geminiAuthPopupPollTimer);
    geminiAuthPopupPollTimer = 0;
    geminiAuthPopupWin = null;
    if (closed && geminiModalReady) {
      geminiBridgeState.lastUrl = buildGeminiWebUrl();
      reloadGeminiModal();
    }
  }, 500);
  return true;
}

function openGeminiButtonContextMenu(anchor) {
  if (!anchor || !window.AgyUI?.openActionMenu) return;
  const items = [
    { label: isGeminiModalOpen() ? '收起 Gemini 网页版' : '打开 Gemini 网页版', onClick: () => toggleGeminiModal() },
    { label: '刷新 Gemini 网页版', onClick: () => reloadGeminiModal() },
    { label: '切换 Google 账号', onClick: () => openGeminiAuthPopup() },
    { separator: true },
    { label: '独立小窗打开 Gemini', onClick: () => openGeminiWebWindow() },
    { label: '新标签页打开 Gemini', onClick: () => { if (!window.open(buildGeminiWebUrl(), '_blank', 'noopener,noreferrer')) toast('弹窗被拦截，请允许本站弹窗后重试'); } },
  ];
  window.AgyUI.openActionMenu({ anchor, title: 'Gemini 网页版', items });
}

const toggleGeminiModal = () => (isGeminiModalOpen() ? closeGeminiModal() : openGeminiModal());
$('geminiModal')?.addEventListener('click', (e) => { if (e.target === $('geminiModal')) closeGeminiModal(); });

function syncEmbedShortcuts() {
  if (typeof shortcuts !== 'object' || !shortcuts) return;
  const payload = {
    toggleFlow: String(shortcuts.toggleFlow || ''),
    toggleGemini: String(shortcuts.toggleGemini || ''),
    toggleUsage: String(shortcuts.toggleUsage || ''),
    toggleTheme: String(shortcuts.toggleTheme || ''),
  };
  try { document.querySelector('#geminiModal iframe')?.contentWindow?.postMessage({ source: 'agy-gemini-embed', action: 'shortcuts', shortcuts: payload }, 'https://gemini.google.com'); } catch { /* ignore */ }
  try {
    const fFrame = getFlowModalFrame();
    fFrame?.contentWindow?.postMessage({ source: 'agy-flow-embed', action: 'shortcuts', shortcuts: payload }, getFlowTargetOrigin(fFrame));
  } catch { /* ignore */ }
}
window.syncEmbedShortcuts = syncEmbedShortcuts;

function getGeminiBridgeCaps() {
  return {
    clientId: geminiBridgeState.clientId,
    extReady: isGeminiBridgeExtReady(),
    geminiEmbedV: Number(document.documentElement.dataset.agyGeminiEmbedV || 0) || 0,
    extVersion: String(document.documentElement.dataset.agyEmbedVersion || ''),
    geminiMounted: Boolean(geminiModalReady && getGeminiModalFrame()),
    modalOpen: isGeminiModalOpen(),
    visible: document.visibilityState !== 'hidden',
    geminiUrl: geminiBridgeState.lastUrl || buildGeminiWebUrl(),
  };
}

// Flow 与 Gemini 桥接共用一条 SSE 长连接，避免占满浏览器单域名 6 条 HTTP/1.1 连接上限。
const bridgeMuxState = {
  es: null,
  reconnectTimer: 0,
  reconnectDelayMs: 3000,
  heartbeatTimer: 0,
  heartbeatInflight: false,
  heartbeatDirty: false,
};

function flushBridgeMuxHeartbeat() {
  if (!bridgeMuxState.es || bridgeMuxState.es.readyState !== EventSource.OPEN) return;
  if (bridgeMuxState.heartbeatInflight) {
    bridgeMuxState.heartbeatDirty = true;
    return;
  }
  bridgeMuxState.heartbeatInflight = true;
  bridgeMuxState.heartbeatDirty = false;
  fetch('/api/bridges/heartbeat', {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ gemini: getGeminiBridgeCaps(), flow: getFlowBridgeCaps() }),
  }).catch(() => {}).finally(() => {
    bridgeMuxState.heartbeatInflight = false;
    if (bridgeMuxState.heartbeatDirty) {
      bridgeMuxState.heartbeatDirty = false;
      sendBridgeMuxHeartbeat();
    }
  });
}

function sendBridgeMuxHeartbeat({ immediate = false } = {}) {
  if (!bridgeMuxState.es || bridgeMuxState.es.readyState !== EventSource.OPEN) return;
  if (immediate) {
    if (bridgeMuxState.heartbeatTimer) { clearTimeout(bridgeMuxState.heartbeatTimer); bridgeMuxState.heartbeatTimer = 0; }
    flushBridgeMuxHeartbeat();
    return;
  }
  if (bridgeMuxState.heartbeatTimer) clearTimeout(bridgeMuxState.heartbeatTimer);
  bridgeMuxState.heartbeatTimer = setTimeout(() => {
    bridgeMuxState.heartbeatTimer = 0;
    flushBridgeMuxHeartbeat();
  }, 150);
}

const sendGeminiBridgeHeartbeat = () => sendBridgeMuxHeartbeat();
const postGeminiBridgeResult = (jobId, result) => postEmbedBridgeResult(`/api/gemini/bridge/result/${encodeURIComponent(jobId)}`, result);

function handleIncomingGeminiBridgeJob(msg) {
  const targetUrl = String(msg?.payload?.conversationUrl || '').trim();
  return runIncomingEmbedBridgeJob({
    state: geminiBridgeState, msg,
    isExtReady: isGeminiBridgeExtReady,
    outdatedError: () => `当前浏览器扩展版本为 ${document.documentElement.dataset.agyEmbedVersion || '未启用'}，需要刷新扩展至 1.9.0 并重载工作台页面。`,
    timeoutError: '内嵌 Gemini 网页版加载超时，未能建立 iframe 通信。请检查浏览器代理是否已开启、能否直接打开 gemini.google.com，然后重试。',
    postFailLabel: '向 Gemini iframe 派发指令失败',
    inspectStage: '正在探测 Gemini 网页版', runStage: '正在后台唤醒 Gemini 网页版',
    mountAndOpen: (m) => {
      if (m.showWindow) {
        if (targetUrl && isSafeGeminiWebUrlClient(targetUrl)) ensureGeminiMountedInBackground({ targetUrl });
        openGeminiModal();
      } else ensureGeminiMountedInBackground({ targetUrl });
    },
    waitReady: waitForGeminiFrameReady,
    retryMount: () => { geminiModalReady = false; geminiEmbedHealthy = false; ensureGeminiMountedInBackground({ targetUrl, forceRemount: true }); },
    getFrame: getGeminiModalFrame, postResult: postGeminiBridgeResult,
    settleBg: settleGeminiBackgroundState, syncBtn: syncGeminiToggleBtn,
    source: 'agy-gemini-embed', getOrigin: () => 'https://gemini.google.com',
  });
}

const handleGeminiBridgeMessage = (msg) => dispatchEmbedBridgeMessage({
  state: geminiBridgeState, msg,
  onJob: handleIncomingGeminiBridgeJob,
  onCancel: (jobId) => postGeminiModalMessage({ action: 'bridge-cancel', jobId }),
  settleBg: settleGeminiBackgroundState, syncBtn: syncGeminiToggleBtn,
});

function ensureBridgeMuxConnected() {
  if (bridgeMuxState.es && bridgeMuxState.es.readyState !== EventSource.CLOSED) return;
  if (bridgeMuxState.reconnectTimer) { clearTimeout(bridgeMuxState.reconnectTimer); bridgeMuxState.reconnectTimer = 0; }
  const g = getGeminiBridgeCaps();
  const f = getFlowBridgeCaps();
  const qs = new URLSearchParams({
    extReady: (g.extReady || f.extReady) ? '1' : '0', extVersion: g.extVersion || f.extVersion, visible: g.visible ? '1' : '0',
    geminiClientId: g.clientId, geminiEmbedV: String(g.geminiEmbedV), geminiMounted: g.geminiMounted ? '1' : '0', geminiModalOpen: g.modalOpen ? '1' : '0', geminiUrl: g.geminiUrl,
    flowClientId: f.clientId, flowEmbedV: String(f.flowEmbedV), flowMounted: f.flowMounted ? '1' : '0', flowModalOpen: f.modalOpen ? '1' : '0', flowUrl: f.flowUrl,
  });
  const es = new EventSource(`/api/bridges/stream?${qs.toString()}`);
  bridgeMuxState.es = geminiBridgeState.es = flowBridgeState.es = es;
  es.onopen = () => {
    bridgeMuxState.reconnectDelayMs = 3000;
    sendBridgeMuxHeartbeat({ immediate: true });
  };
  es.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg?.bridge === 'gemini') handleGeminiBridgeMessage(msg);
    else if (msg?.bridge === 'flow') handleFlowBridgeMessage(msg);
  };
  es.onerror = () => {
    try { es.close(); } catch { /* ignore */ }
    if (bridgeMuxState.es === es) bridgeMuxState.es = geminiBridgeState.es = flowBridgeState.es = null;
    if (!bridgeMuxState.reconnectTimer) {
      const waitMs = Math.min(15000, Math.max(3000, Number(bridgeMuxState.reconnectDelayMs || 3000)));
      bridgeMuxState.reconnectDelayMs = Math.min(15000, Math.round(waitMs * 1.5));
      bridgeMuxState.reconnectTimer = setTimeout(() => { bridgeMuxState.reconnectTimer = 0; ensureBridgeMuxConnected(); }, waitMs);
    }
  };
}

function connectGeminiBridge() { ensureBridgeMuxConnected(); }

document.addEventListener('visibilitychange', () => sendBridgeMuxHeartbeat());
window.addEventListener('pagehide', () => {
  if (!bridgeMuxState.es) return;
  try {
    const qs = new URLSearchParams({
      geminiClientId: geminiBridgeState.clientId,
      flowClientId: flowBridgeState.clientId,
    });
    navigator.sendBeacon?.(`/api/bridges/bye?${qs.toString()}`, '');
  } catch { /* ignore */ }
});

window.addEventListener('message', (e) => {
  if (e.source === window) return;
  const data = e.data;
  if (!data || data.source !== 'agy-gemini-embed') return;

  // Handle account-switch / 403 recovery events from Gemini itself or nested Google OneBar / accounts subframes
  if ((data.action === 'open-auth-popup' || data.action === 'auth-blocked')
    && GEMINI_AUTH_MESSAGE_ORIGINS.has(e.origin)) {
    if (!geminiModalReady && !isGeminiModalOpen()) return;
    if (data.action === 'auth-blocked') {
      const now = Date.now();
      if (now - geminiAuthBlockedLastAt < 2500) return;
      geminiAuthBlockedLastAt = now;
      geminiBridgeState.lastUrl = buildGeminiWebUrl();
      reloadGeminiModal();
      openGeminiAuthPopup(data.url || GEMINI_ACCOUNT_CHOOSER_URL);
      toast('Google 账号切换需要在独立窗口完成，切换完关闭窗口后会自动刷新 Gemini');
      return;
    }
    openGeminiAuthPopup(data.url || GEMINI_ACCOUNT_CHOOSER_URL);
    return;
  }

  if (e.origin !== 'https://gemini.google.com') return;
  const gFrame = getGeminiModalFrame();
  if (!gFrame?.contentWindow || e.source !== gFrame.contentWindow) return;
  if (data.url && isSafeGeminiWebUrlClient(data.url)) geminiBridgeState.lastUrl = data.url;
  if (data.action === 'toggle') toggleGeminiModal();
  else if (data.action === 'flow-toggle') toggleFlowModal();
  else if (data.action === 'close') closeGeminiModal();
  else if (data.action === 'usage') { closeGeminiModal(); openUsagePopover(); }
  else if (data.action === 'theme-toggle') runShortcutAction('toggleTheme');
  else if (data.action === 'url') sendGeminiBridgeHeartbeat();
  else if (data.action === 'ready') {
    geminiEmbedHealthy = true;
    if (geminiEmbedTimeoutTimer) { clearTimeout(geminiEmbedTimeoutTimer); geminiEmbedTimeoutTimer = 0; }
    const fb = document.querySelector('#geminiModal .gemini-embed-fallback');
    if (fb) fb.hidden = true;
    resolveGeminiFrameReadyWaiters();
    syncGeminiTheme();
    syncEmbedShortcuts();
    sendGeminiBridgeHeartbeat();
  } else if (data.action === 'bridge-progress') {
    const jobId = String(data.jobId || '');
    geminiBridgeState.stage = String(data.stage || '');
    geminiBridgeState.detail = String(data.detail || '');
    syncGeminiToggleBtn();
    if (jobId) {
      fetch(`/api/gemini/bridge/progress/${encodeURIComponent(jobId)}`, {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          stage: geminiBridgeState.stage, detail: geminiBridgeState.detail,
          selectedMode: data.selectedMode || '', selectedModel: data.selectedModel || '',
          selectedThinking: data.selectedThinking || '', conversationUrl: data.conversationUrl || '', partialText: data.partialText || '',
        }),
      }).catch(() => {});
    }
  } else if (data.action === 'bridge-click-stage') {
    replyEmbedClickStage({
      modalId: 'geminiModal', isOpenFn: isGeminiModalOpen, getFrameFn: getGeminiModalFrame,
      frameWin: e.source, origin: 'https://gemini.google.com', source: 'agy-gemini-embed',
      reqId: String(data.reqId || ''), stage: Boolean(data.stage),
    });
  } else if (data.action === 'bridge-result') {
    const jobId = String(data.jobId || '');
    const result = data.result || {};
    if (result.needsUserAction) { openGeminiModal(); toast(result.message || 'Gemini 网页版需要你在窗口中手动确认'); }
    geminiBridgeState.localActiveJobs.delete(jobId);
    void postGeminiBridgeResult(jobId, result).finally(() => settleGeminiBackgroundState());
  }
});

const {
  flowBridgeState,
  getFlowModalFrame,
  getFlowTargetOrigin,
  getFlowBridgeCaps,
  handleFlowBridgeMessage,
  isFlowModalOpen,
  syncFlowToggleBtn,
  closeFlowModal,
  toggleFlowModal,
  openFlowButtonContextMenu,
  connectFlowBridge,
} = createFlowBrowserController({
  EmbedSetupBox,
  isLocalBrowserHost,
  resolveEmbedWaiters,
  waitForEmbedFrameReady,
  postEmbedBridgeResult,
  replyEmbedClickStage,
  isEmbedModalVisible,
  closeEmbedModalCommon,
  runIncomingEmbedBridgeJob,
  dispatchEmbedBridgeMessage,
  dismissPeerPopovers,
  syncEmbedShortcuts,
  ensureBridgeMuxConnected,
  sendBridgeMuxHeartbeat,
});

if (typeof window !== 'undefined') {
  Object.assign(window, {
    buildGeminiWebUrl, openGeminiWebWindow, syncGeminiToggleBtn, scheduleGeminiBackgroundPreload,
    isGeminiModalOpen, openGeminiModal, closeGeminiModal, toggleGeminiModal, connectGeminiBridge,
    openGeminiAuthPopup, reloadGeminiModal, openGeminiButtonContextMenu,
    isFlowModalOpen, syncFlowToggleBtn, closeFlowModal, toggleFlowModal, openFlowButtonContextMenu,
    connectFlowBridge,
  });
}
