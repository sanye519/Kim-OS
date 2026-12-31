import { useEffect, useRef, useState } from 'react';
import { renderReactHost, unmountReactHost } from '../shared/hosts.js';

export function createFlowBrowserController({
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
} = {}) {
  function FlowEmbedView({ initialUrl, extReady }) {
    const hostRef = useRef(null);
    const [url] = useState(() => initialUrl || DEFAULT_FLOW_WEB_URL);
    const [nonce] = useState(() => String(Date.now()));
    const [fallbackVisible, setFallbackVisible] = useState(false);

    useEffect(() => {
      if (!extReady) return undefined;
      document.dispatchEvent(new Event('agy-flow-mount-request'));
      const timer = setTimeout(() => {
        flowEmbedTimeoutTimer = 0;
        if (!flowEmbedHealthy) setFallbackVisible(true);
      }, 10000);
      flowEmbedTimeoutTimer = timer;
      return () => {
        clearTimeout(timer);
        if (flowEmbedTimeoutTimer === timer) flowEmbedTimeoutTimer = 0;
      };
    }, [extReady]);

    if (!extReady) {
      const needsUpgrade = hasLegacyGeminiExtOnly();
      return (
        <div className="flow-web-shell">
          <EmbedSetupBox
            title={needsUpgrade ? '刷新一次扩展，即可直接打开 Google Flow' : '启用一次扩展，即可直接在这里使用 Google Flow'}
            text={needsUpgrade ? '' : '使用现有 Gemini 扩展和浏览器登录状态，收起窗口后可快速恢复。'}
            steps={needsUpgrade
              ? [
                '点击下方“打开扩展管理页”，找到“Kim OS · Gemini & Flow 内嵌”。',
                '点击扩展卡片上的“刷新”图标升级到 1.9.8。',
                '回到这里点击“重新检测”，Google Flow 就会直接显示。',
              ]
              : [
                '点击下方“打开扩展安装页”，开启“开发人员模式”。',
                '点击“加载解压缩的扩展”，选择下方显示的 gemini-embed 文件夹。',
                '回到这里点击“重新检测”，Google Flow 与 Gemini 都会直接生效。',
              ]}
            needsUpgrade={needsUpgrade}
          />
        </div>
      );
    }

    return (
      <div className="flow-web-shell">
        <div
          ref={hostRef}
          className="flow-embed-host"
          data-agy-flow-embed-host="true"
          data-agy-flow-url={url}
          data-agy-flow-embed-nonce={nonce}
        />
        <div className="gemini-embed-fallback" hidden={!fallbackVisible}>
          <span className="gemini-embed-fallback-txt">页面响应较慢或受限？</span>
          <button type="button" className="gemini-embed-action" onClick={() => openFlowAuthPopup()}>切换账号</button>
          <button type="button" className="gemini-embed-action primary" onClick={() => reloadFlowModal()}>重试</button>
        </div>
      </div>
    );
  }

  /* Gemini opens via browser extension embed locally, or directly in a browser window/tab. */

  /* ── Standalone Native Google Flow Modal (On-Demand Mount + Lid-Close Offscreen Freeze / Instant Resume) ── */
  const DEFAULT_FLOW_WEB_URL = 'https://flow.google.com/';
  const FLOW_ACCOUNT_CHOOSER_URL = `https://accounts.google.com/AccountChooser?continue=${encodeURIComponent(DEFAULT_FLOW_WEB_URL)}`;
  const FLOW_LAST_URL_KEY = 'agy_flow_last_url';
  let flowModalMounted = false;
  let flowEmbedHealthy = false;
  let flowEmbedTimeoutTimer = 0;
  let flowLastUrl = DEFAULT_FLOW_WEB_URL;
  let flowAuthPopupWin = null;
  let flowAuthPopupPollTimer = 0;
  let flowAuthBlockedLastAt = 0;
  const flowBridgeState = {
    clientId: `fc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    es: null, reconnectTimer: 0, localActiveJobs: new Set(), serverBusy: false,
    stage: '', detail: '', readyWaiters: [],
  };

  const isFlowBridgeExtReady = () => document.documentElement.dataset.agyFlowEmbed === '1'
    && Number(document.documentElement.dataset.agyFlowEmbedV || 0) >= 3;
  const isFlowBridgeBusy = () => flowBridgeState.localActiveJobs.size > 0 || Boolean(flowBridgeState.serverBusy);
  const resolveFlowFrameReadyWaiters = () => resolveEmbedWaiters(flowBridgeState.readyWaiters);
  const waitForFlowFrameReady = (timeoutMs = 15000) => waitForEmbedFrameReady({
    waiters: flowBridgeState.readyWaiters,
    isReady: () => Boolean(flowEmbedHealthy && getFlowModalFrame()),
    ping: () => postFlowModalMessage('ping'),
    timeoutMs,
  });

  function isSafeFlowWebUrl(raw) {
    try {
      const u = new URL(String(raw || '').trim());
      if (u.protocol !== 'https:') return false;
      if (u.hostname === 'flow.google.com' || u.hostname === 'flow.google') return true;
      return u.hostname === 'labs.google' && !/^\/fx\/api\/auth\b/i.test(u.pathname) && /^\/fx\/tools\/flow\b/i.test(u.pathname);
    } catch { return false; }
  }

  function getSavedFlowWebUrl() {
    try {
      const saved = localStorage.getItem(FLOW_LAST_URL_KEY);
      if (isSafeFlowWebUrl(saved)) {
        const u = new URL(saved);
        return (u.hostname === 'labs.google' && /^\/fx\/tools\/flow\/?$/i.test(u.pathname)) ? DEFAULT_FLOW_WEB_URL : saved;
      }
    } catch { /* ignore */ }
    return DEFAULT_FLOW_WEB_URL;
  }

  function rememberFlowWebUrl(rawUrl) {
    if (!isSafeFlowWebUrl(rawUrl)) return;
    flowLastUrl = rawUrl;
    try { localStorage.setItem(FLOW_LAST_URL_KEY, rawUrl); } catch { /* ignore */ }
  }

  const isFlowEmbedExtReady = () => document.documentElement.dataset.agyFlowEmbed === '1'
    && Number(document.documentElement.dataset.agyFlowEmbedV || 0) >= 2;
  const hasLegacyGeminiExtOnly = () => document.documentElement.dataset.agyGeminiEmbed === '1' && !isFlowEmbedExtReady();
  const getFlowModalFrame = () => $('flowModalBody')?.querySelector('iframe[data-agy-flow-frame="true"]') || null;

  let flowLastTrustedOrigin = 'https://flow.google.com';
  function getFlowTargetOrigin(frame) {
    if (flowLastTrustedOrigin) return flowLastTrustedOrigin;
    try {
      const u = new URL(frame?.src || 'https://flow.google.com/');
      if (['https://flow.google.com', 'https://labs.google', 'https://flow.google'].includes(u.origin)) return u.origin;
    } catch { /* ignore */ }
    return 'https://flow.google.com';
  }

  function postFlowModalMessage(action) {
    const frame = getFlowModalFrame();
    if (!frame?.contentWindow) return false;
    try { frame.contentWindow.postMessage({ source: 'agy-flow-embed', action }, getFlowTargetOrigin(frame)); return true; }
    catch { return false; }
  }

  const isFlowModalOpen = () => isEmbedModalVisible('flowModal', 'is-keepalive-frozen');

  function syncFlowToggleBtn() {
    const btn = $('rpFlowLauncherBtn');
    if (!btn) return;
    const opened = isFlowModalOpen();
    const running = isFlowBridgeBusy();
    const frozenBg = !opened && !running && flowModalMounted;
    const flowHk = (typeof shortcuts !== 'undefined' && shortcuts?.toggleFlow) ? `（${shortcuts.toggleFlow}）` : '';
    const stageText = flowBridgeState.stage
      ? `${flowBridgeState.stage}${flowBridgeState.detail ? ` · ${flowBridgeState.detail}` : ''}`
      : '后台生成中';
    btn.classList.toggle('on', opened);
    btn.classList.toggle('is-running', running);
    btn.classList.toggle('is-frozen', frozenBg);
    btn.setAttribute('aria-expanded', opened ? 'true' : 'false');
    btn.title = running
      ? `Google Flow 后台运行中：${stageText}（点击可${opened ? '收起到后台继续' : '展开查看'}）`
      : (opened ? `关闭 Google Flow${flowHk}（合盖冷冻保活）`
        : (frozenBg ? `唤醒 Google Flow${flowHk}（后台已冷冻保活 · 右键可刷新或释放内存）` : `打开 Google Flow${flowHk}（右键可刷新）`));
    btn.setAttribute('aria-label', running ? 'Google Flow 后台运行中' : (opened ? `关闭 Google Flow${flowHk}` : `打开 Google Flow${flowHk}`));
  }

  let flowRenderKey = 0;
  function renderFlowModalContent(body, { forceReload = false } = {}) {
    if (!body || (flowModalMounted && !forceReload && getFlowModalFrame())) return;
    if (flowEmbedTimeoutTimer) { clearTimeout(flowEmbedTimeoutTimer); flowEmbedTimeoutTimer = 0; }
    const extReady = isFlowEmbedExtReady();
    if (!extReady) {
      flowModalMounted = false;
      flowEmbedHealthy = false;
    } else {
      flowLastUrl = isSafeFlowWebUrl(flowLastUrl) ? flowLastUrl : getSavedFlowWebUrl();
      flowModalMounted = true;
      flowEmbedHealthy = false;
    }
    if (forceReload) flowRenderKey += 1;
    renderReactHost(body, <FlowEmbedView key={flowRenderKey} initialUrl={flowLastUrl} extReady={extReady} />);
    syncFlowToggleBtn();
  }

  function ensureFlowMountedInBackground({ forceReload = false } = {}) {
    const modal = $('flowModal');
    const body = $('flowModalBody');
    if (!modal || !body) return false;
    if (forceReload || !flowModalMounted || !getFlowModalFrame()) renderFlowModalContent(body, { forceReload: true });
    if (!isFlowModalOpen()) {
      modal.classList.remove('is-keepalive-frozen', 'is-closing');
      modal.classList.add('is-bg-running');
      modal.setAttribute('aria-hidden', 'true');
      modal.inert = false;
      modal.hidden = true;
    }
    postFlowModalMessage('unfreeze');
    syncFlowToggleBtn();
    sendFlowBridgeHeartbeat();
    return Boolean(getFlowModalFrame());
  }

  function settleFlowBackgroundState() {
    const modal = $('flowModal');
    if (!modal || isFlowModalOpen() || isFlowBridgeBusy()) { syncFlowToggleBtn(); return; }
    modal.classList.remove('is-bg-running', 'is-bg-click-stage');
    if (flowModalMounted && getFlowModalFrame()) {
      modal.classList.add('is-keepalive-frozen');
      modal.hidden = true;
      modal.inert = true;
      modal.setAttribute('aria-hidden', 'true');
      postFlowModalMessage('freeze');
    }
    syncFlowToggleBtn();
  }

  function openFlowModal() {
    const modal = $('flowModal');
    const body = $('flowModalBody');
    if (!modal || !body) return;
    cancelAnimatedClose(modal);
    dismissPeerPopovers({ closeGemini: true, closeVideo: true });
    if (!flowModalMounted || !getFlowModalFrame()) renderFlowModalContent(body, { forceReload: false });
    modal.classList.remove('is-keepalive-frozen', 'is-bg-running', 'is-bg-click-stage');
    modal.setAttribute('aria-hidden', 'false');
    modal.inert = false;
    modal.hidden = false;
    window.AgyOverlayHistory?.push?.('flowModal', (opts) => closeFlowModal(opts));
    if (flowModalMounted) { postFlowModalMessage('unfreeze'); postFlowModalMessage('ping'); syncEmbedShortcuts(); }
    syncFlowToggleBtn();
    sendFlowBridgeHeartbeat();
    requestAnimationFrame(() => {
      if (!isFlowModalOpen()) return;
      window.focusIfDesktop?.(modal.querySelector('.flow-modal-dialog'), { preventScroll: true });
      syncEmbedShortcuts();
    });
  }

  function closeFlowModal(opts = {}) {
    window.AgyOverlayHistory?.remove?.('flowModal', { fromPopState: Boolean(opts?.fromPopState) });
    closeEmbedModalCommon({
      modalId: 'flowModal',
      clearTimer: () => { if (flowEmbedTimeoutTimer) { clearTimeout(flowEmbedTimeoutTimer); flowEmbedTimeoutTimer = 0; } },
      hasLiveFrame: () => flowModalMounted && getFlowModalFrame(),
      isBusy: isFlowBridgeBusy,
      keepaliveCls: 'is-keepalive-frozen',
      onKeepalive: () => postFlowModalMessage('freeze'),
      onDone: () => { syncFlowToggleBtn(); sendFlowBridgeHeartbeat(); },
    });
  }

  const toggleFlowModal = () => (isFlowModalOpen() ? closeFlowModal() : openFlowModal());
  function reloadFlowModal() {
    const body = $('flowModalBody');
    if (!body) return;
    renderFlowModalContent(body, { forceReload: true });
    if (!isFlowModalOpen()) openFlowModal();
  }

  function releaseFlowModal() {
    if (flowEmbedTimeoutTimer) { clearTimeout(flowEmbedTimeoutTimer); flowEmbedTimeoutTimer = 0; }
    const modal = $('flowModal');
    const body = $('flowModalBody');
    unmountReactHost(body);
    flowModalMounted = false;
    flowEmbedHealthy = false;
    if (modal) {
      modal.classList.remove('is-keepalive-frozen', 'is-bg-running', 'is-bg-click-stage');
      modal.setAttribute('aria-hidden', 'true');
      modal.inert = true;
      modal.hidden = true;
    }
    syncFlowToggleBtn();
    sendFlowBridgeHeartbeat();
    toast('已释放后台内存，下次将回到上次项目');
  }

  function openFlowAuthPopup(rawUrl = '') {
    let targetUrl = FLOW_ACCOUNT_CHOOSER_URL;
    try {
      const u = new URL(String(rawUrl || '').trim());
      const h = u.hostname.toLowerCase();
      if (u.protocol === 'https:' && ['accounts.google.com', 'flow.google.com', 'flow.google', 'labs.google', 'myaccount.google.com'].includes(h)) {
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
      if (flowAuthPopupWin && !flowAuthPopupWin.closed) {
        flowAuthPopupWin.location.href = targetUrl;
        flowAuthPopupWin.focus();
      } else {
        flowAuthPopupWin = window.open(targetUrl, 'agyFlowGoogleAuth', features);
        flowAuthPopupWin?.focus?.();
      }
    } catch {
      flowAuthPopupWin = window.open(targetUrl, '_blank', 'noopener,noreferrer');
    }

    if (!flowAuthPopupWin) {
      toast('浏览器拦截了账号切换弹窗，请允许本页弹窗后重试', { tone: 'err' });
      return false;
    }

    if (flowAuthPopupPollTimer) clearInterval(flowAuthPopupPollTimer);
    const startedAt = Date.now();
    flowAuthPopupPollTimer = setInterval(() => {
      const expired = (Date.now() - startedAt) > 10 * 60 * 1000;
      const closed = !flowAuthPopupWin || flowAuthPopupWin.closed;
      if (!closed && !expired) return;
      clearInterval(flowAuthPopupPollTimer);
      flowAuthPopupPollTimer = 0;
      flowAuthPopupWin = null;
      if (closed && flowModalMounted) {
        flowLastUrl = DEFAULT_FLOW_WEB_URL;
        reloadFlowModal();
      }
    }, 500);
    return true;
  }

  function openFlowButtonContextMenu(anchor) {
    if (!anchor || !window.AgyUI?.openActionMenu) return;
    const items = [
      { label: isFlowModalOpen() ? '收起并冷冻 Flow' : (flowModalMounted ? '秒唤醒 Google Flow' : '打开 Google Flow'), onClick: () => toggleFlowModal() },
      { label: '刷新 Google Flow', onClick: () => reloadFlowModal() },
      { label: '切换 Google 账号', onClick: () => openFlowAuthPopup() },
      { label: '独立窗口打开 Flow', onClick: () => window.open(flowLastUrl || DEFAULT_FLOW_WEB_URL, '_blank', 'noopener,noreferrer') },
      ...(flowModalMounted ? [{ separator: true }, { label: '释放后台内存', danger: true, onClick: () => releaseFlowModal() }] : []),
    ];
    window.AgyUI.openActionMenu({ anchor, title: 'Google Flow', items });
  }

  $('flowModal')?.addEventListener('click', (e) => { if (e.target === $('flowModal')) closeFlowModal(); });

  function getFlowBridgeCaps() {
    return {
      clientId: flowBridgeState.clientId,
      extReady: isFlowEmbedExtReady(),
      flowEmbedV: Number(document.documentElement.dataset.agyFlowEmbedV || 0) || 0,
      extVersion: String(document.documentElement.dataset.agyEmbedVersion || ''),
      flowMounted: Boolean(flowModalMounted && getFlowModalFrame()),
      modalOpen: isFlowModalOpen(),
      visible: document.visibilityState !== 'hidden',
      flowUrl: flowLastUrl || DEFAULT_FLOW_WEB_URL,
    };
  }

  const sendFlowBridgeHeartbeat = () => sendBridgeMuxHeartbeat();
  const postFlowBridgeResult = (jobId, result) => postEmbedBridgeResult(`/api/flow/bridge/result/${encodeURIComponent(jobId)}`, result);

  function handleIncomingFlowBridgeJob(msg) {
    return runIncomingEmbedBridgeJob({
      state: flowBridgeState, msg,
      isExtReady: isFlowBridgeExtReady,
      outdatedError: () => `当前浏览器扩展版本为 ${document.documentElement.dataset.agyEmbedVersion || '未启用'}，需要刷新扩展至 1.9.8 并重载工作台页面。`,
      timeoutError: '内嵌 Google Flow 页面加载超时，未能建立 iframe 通信。请检查浏览器代理是否已开启、能否直接打开 flow.google.com，然后重试。',
      postFailLabel: '向 Flow iframe 派发指令失败',
      inspectStage: '正在探测 Flow 状态', runStage: '正在后台唤醒 Google Flow',
      mountAndOpen: (m) => (m.showWindow ? openFlowModal() : ensureFlowMountedInBackground()),
      waitReady: waitForFlowFrameReady,
      retryMount: () => ensureFlowMountedInBackground({ forceReload: true }),
      getFrame: getFlowModalFrame, postResult: postFlowBridgeResult,
      settleBg: settleFlowBackgroundState, syncBtn: syncFlowToggleBtn,
      source: 'agy-flow-embed', getOrigin: getFlowTargetOrigin,
    });
  }

  const handleFlowBridgeMessage = (msg) => dispatchEmbedBridgeMessage({
    state: flowBridgeState, msg,
    onJob: handleIncomingFlowBridgeJob,
    onCancel: (jobId) => {
      const frame = getFlowModalFrame();
      try { frame?.contentWindow?.postMessage({ source: 'agy-flow-embed', action: 'bridge-cancel', jobId }, getFlowTargetOrigin(frame)); } catch { /* ignore */ }
    },
    settleBg: settleFlowBackgroundState, syncBtn: syncFlowToggleBtn,
  });

  function connectFlowBridge() { ensureBridgeMuxConnected(); }

  const FLOW_MESSAGE_ORIGINS = new Set(['https://flow.google.com', 'https://labs.google', 'https://flow.google']);
  const FLOW_AUTH_MESSAGE_ORIGINS = new Set(['https://accounts.google.com', 'https://ogs.google.com', 'https://myaccount.google.com']);

  window.addEventListener('message', (e) => {
    if (e.source === window) return;
    const data = e.data;
    if (!data || data.source !== 'agy-flow-embed') return;

    // Handle account-switch / 403 recovery events from Flow itself or nested Google OneBar / accounts subframes
    if ((data.action === 'open-auth-popup' || data.action === 'auth-blocked')
      && (FLOW_MESSAGE_ORIGINS.has(e.origin) || FLOW_AUTH_MESSAGE_ORIGINS.has(e.origin))) {
      if (!flowModalMounted) return;
      if (data.action === 'auth-blocked') {
        const now = Date.now();
        if (now - flowAuthBlockedLastAt < 2500) return;
        flowAuthBlockedLastAt = now;
        flowLastUrl = DEFAULT_FLOW_WEB_URL;
        reloadFlowModal();
        openFlowAuthPopup(data.url || FLOW_ACCOUNT_CHOOSER_URL);
        toast('Google 账号切换需要在独立窗口完成，切换完关闭窗口后会自动刷新 Flow');
        return;
      }
      openFlowAuthPopup(data.url || FLOW_ACCOUNT_CHOOSER_URL);
      return;
    }

    if (!FLOW_MESSAGE_ORIGINS.has(e.origin)) return;
    const mountedFlowFrame = getFlowModalFrame();
    if (!mountedFlowFrame?.contentWindow || e.source !== mountedFlowFrame.contentWindow) return;
    flowLastTrustedOrigin = e.origin;
    if (data.url) rememberFlowWebUrl(data.url);
    if (data.action === 'ready') {
      flowEmbedHealthy = true;
      if (flowEmbedTimeoutTimer) { clearTimeout(flowEmbedTimeoutTimer); flowEmbedTimeoutTimer = 0; }
      const fb = document.querySelector('#flowModal .gemini-embed-fallback');
      if (fb) fb.hidden = true;
      resolveFlowFrameReadyWaiters();
      syncEmbedShortcuts();
      sendFlowBridgeHeartbeat();
      if (!isFlowModalOpen() && !isFlowBridgeBusy()) postFlowModalMessage('freeze');
    } else if (data.action === 'url') sendFlowBridgeHeartbeat();
    else if (data.action === 'bridge-progress') {
      const jobId = String(data.jobId || '');
      flowBridgeState.stage = String(data.stage || '');
      flowBridgeState.detail = String(data.detail || '');
      syncFlowToggleBtn();
      if (jobId) {
        fetch(`/api/flow/bridge/progress/${encodeURIComponent(jobId)}`, {
          method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ stage: flowBridgeState.stage, detail: flowBridgeState.detail }),
        }).catch(() => {});
      }
    } else if (data.action === 'bridge-media') {
      const jobId = String(data.jobId || '');
      const reqId = String(data.reqId || '');
      const mimeType = String(data.mimeType || 'application/octet-stream');
      const fileName = String(data.fileName || 'flow-output');
      const buf = data.buffer;
      const frameWin = e.source;
      (async () => {
        let lastErr = '';
        for (const delay of [0, 1000, 2500]) {
          if (delay) await new Promise((r) => setTimeout(r, delay));
          try {
            const resp = await fetch(`/api/flow/bridge/upload/${encodeURIComponent(jobId)}`, {
              method: 'POST', credentials: 'same-origin',
              headers: { 'content-type': mimeType, 'x-file-mime': mimeType, 'x-file-name': encodeURIComponent(fileName) },
              body: buf,
            });
            const j = await resp.json().catch(() => ({ ok: resp.ok }));
            if (resp.ok && j?.ok !== false) {
              frameWin?.postMessage?.({ source: 'agy-flow-embed', action: 'bridge-media-ack', reqId, ok: true, file: j?.file }, e.origin);
              return;
            }
            lastErr = j?.error || `HTTP ${resp.status}`;
            if (resp.status >= 400 && resp.status < 500) break;
          } catch (err) { lastErr = err?.message || String(err); }
        }
        frameWin?.postMessage?.({ source: 'agy-flow-embed', action: 'bridge-media-ack', reqId, ok: false, error: lastErr || 'upload failed' }, e.origin);
      })();
    } else if (data.action === 'bridge-click-stage') {
      replyEmbedClickStage({
        modalId: 'flowModal', isOpenFn: isFlowModalOpen, getFrameFn: getFlowModalFrame,
        frameWin: e.source, origin: e.origin, source: 'agy-flow-embed',
        reqId: String(data.reqId || ''), stage: Boolean(data.stage),
      });
    } else if (data.action === 'bridge-result') {
      const jobId = String(data.jobId || '');
      const result = data.result || {};
      if (result.needsUserAction) { openFlowModal(); toast(result.message || 'Google Flow 需要你在窗口中手动确认'); }
      flowBridgeState.localActiveJobs.delete(jobId);
      void postFlowBridgeResult(jobId, result).finally(() => settleFlowBackgroundState());
    } else if (data.action === 'toggle') toggleFlowModal();
    else if (data.action === 'close') closeFlowModal();
    else if (data.action === 'usage') { closeFlowModal(); openUsagePopover(); }
    else if (data.action === 'theme-toggle') runShortcutAction('toggleTheme');
  });

  if (typeof MutationObserver === 'function') {
    new MutationObserver(() => {
      sendFlowBridgeHeartbeat();
      if (isFlowEmbedExtReady() && isFlowModalOpen() && !flowModalMounted) {
        renderFlowModalContent($('flowModalBody'), { forceReload: false });
      }
    }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-agy-flow-embed', 'data-agy-flow-embed-v', 'data-agy-embed-version'],
    });
  }

  return {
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
  };
}
