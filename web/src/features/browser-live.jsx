import { useEffect, useRef, useState } from 'react';
import { renderReactHost } from '../shared/hosts.js';
import { browserToolCallOf, isBrowserToolEvent } from '../shared/browser-tool.js';

/**
 * CDP 浏览器自动化实时投屏、AI 指针覆层、远程鼠标键盘交互与右侧浏览器面板。
 * 从 gemini-browser.js 独立拆出，与 Gemini / Flow 内嵌弹窗解耦。
 */
function postBrowserLiveInput(payload, { silent = true } = {}) {
  const req = api('/api/browser/live/input', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...payload, session: browserLiveSessionKey() }),
  });
  return silent ? req.catch(() => {}) : req;
}
function extractBrowserImages(ev) {
  const imgs = [];
  if (Array.isArray(ev.images)) {
    for (const im of ev.images) {
      if (im?.data) imgs.push({ src: `data:${im.mimeType || 'image/png'};base64,${im.data}` });
    }
  }
  const rawOut = typeof ev.rawOutput === 'string' ? ev.rawOutput : '';
  const dataMatches = rawOut.match(/data:image\/[a-z0-9+.-]+;base64,[A-Za-z0-9+/=]+/gi) || [];
  for (const src of dataMatches) {
    if (!imgs.some((x) => x.src === src)) imgs.push({ src });
  }
  return imgs;
}

const prevStubBrowserLiveState = (typeof window !== 'undefined' && window.browserLiveState && typeof window.browserLiveState === 'object')
  ? window.browserLiveState
  : null;

const browserLiveState = {
  es: null,
  sessionKey: '',
  streaming: false,
  manualActive: Boolean(prevStubBrowserLiveState?.manualActive),
  targetId: '',
  url: '',
  title: '',
  lastFrameSrc: '',
  fallbackFrameSrc: '',
  meta: null,
  error: '',
};

let browserConnectWatchdog = 0;

function clearBrowserConnectWatchdog() {
  if (browserConnectWatchdog) {
    clearTimeout(browserConnectWatchdog);
    browserConnectWatchdog = 0;
  }
}

function armBrowserConnectWatchdog() {
  clearBrowserConnectWatchdog();
  browserConnectWatchdog = setTimeout(() => {
    browserConnectWatchdog = 0;
    const showLive = isBrowserTaskActive() || browserLiveState.manualActive;
    const hasSrc = Boolean(browserLiveState.lastFrameSrc || browserLiveState.fallbackFrameSrc);
    if (!showLive || hasSrc || browserLiveState.error) return;
    browserLiveState.streaming = false;
    browserLiveState.error = '浏览器画面连接超时，请检查本机 Chrome/Edge 或调试端口后重试';
    updateBrowserLiveDomInPlace();
  }, 12000);
}

const browserLiveListeners = new Set();
let browserLiveVersion = 0;
const browserDomRefs = {
  viewport: null,
  img: null,
  canvas: null,
  cursor: null,
};

function notifyBrowserLive() {
  browserLiveVersion += 1;
  for (const listener of browserLiveListeners) listener(browserLiveVersion);
}

function getBrowserLiveSnapshot() {
  const active = isBrowserTaskActive();
  const showLive = active || browserLiveState.manualActive;
  const src = showLive ? (browserLiveState.lastFrameSrc || browserLiveState.fallbackFrameSrc || '') : '';
  const url = browserLiveState.url || '';
  const curUrl = url && !url.startsWith('about:blank') ? url : '空白标签页';
  const errMsg = String(browserLiveState.error || '').trim();
  const isConnected = Boolean(showLive && !errMsg && browserLiveState.streaming && src);
  const isConnecting = Boolean(showLive && !errMsg && !isConnected);
  const dotTitle = errMsg
    ? `连接异常 · ${errMsg}`
    : isConnecting
      ? '正在连接浏览器画面…'
      : isConnected
        ? `${active ? '浏览器任务进行中 · ' : '实时画面已连接 · '}${curUrl}`
        : '浏览器画面未开启';
  return {
    ended: !showLive,
    src,
    dotOn: isConnected,
    dotConnecting: isConnecting,
    dotEnded: !isConnected && !isConnecting,
    dotTitle,
    urlValue: url && !url.startsWith('about:blank') ? url : '',
    urlTitle: url || '输入网址后按回车打开（如 example.com）',
    statusHidden: !(errMsg || (showLive && !src)),
    statusText: errMsg
      ? `画面异常：${errMsg}（可点上方“重连”）`
      : (showLive && !src ? '正在连接浏览器画面…' : ''),
    statusError: Boolean(errMsg),
  };
}

const browserPointerState = {
  visible: false,
  x: 0,
  y: 0,
  drawX: 0,
  drawY: 0,
  down: false,
  button: -1,
  buttons: 0,
  trail: [],
  clicks: [],
  lastEvent: null,
  lastEventAt: 0,
};
let browserPointerAnimation = 0;
let browserPointerLastFrameAt = 0;

function getBrowserDomElement(key, selector) {
  return browserDomRefs[key] || $('rpBody')?.querySelector(selector) || null;
}

function resetBrowserPointer() {
  browserPointerState.visible = false;
  browserPointerState.down = false;
  browserPointerState.trail = [];
  browserPointerState.clicks = [];
  browserPointerState.lastEvent = null;
  getBrowserDomElement('cursor', '.rp-remote-cursor')?.classList.add('is-hidden');
  const canvas = getBrowserDomElement('canvas', '.rp-remote-pointer-canvas');
  if (canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
}

function describeBrowserToolOp(ev) {
  const { name, args: inp } = browserToolCallOf(ev);
  const rules = [
    [/navigate_page|open_browser_url|(?:^|[_\s-])navigate(?:$|[_\s-])/i, '打开网页', () => inp.url || inp.type || ''],
    [/new_page/i, '新建标签页', () => inp.url || ''],
    [/select_page/i, '切换标签页', () => (inp.pageId != null ? `#${inp.pageId}` : '')],
    [/close_page/i, '关闭标签页', () => (inp.pageId != null ? `#${inp.pageId}` : '')],
    [/(?:^|[_\s-])drag(?:$|[_\s-])/i, '拖拽元素', () => ''],
    [/(?:^|[_\s-])hover(?:$|[_\s-])/i, '悬停元素', () => ''],
    [/(?:^|[_\s-])click(?:$|[_\s-])/i, '点击元素', () => inp.toolSummary || ''],
    [/fill_form/i, '填写表单', () => `${Array.isArray(inp.elements) ? inp.elements.length : 0} 项`],
    [/(?:^|[_\s-])fill(?:$|[_\s-])/i, '输入内容', () => String(inp.value || '').slice(0, 20)],
    [/type_text/i, '键入文本', () => String(inp.text || '').slice(0, 20)],
    [/press_key/i, '按键操作', () => String(inp.key || '')],
    [/take_screenshot|screenshot/i, '页面截图', () => ''],
    [/take_snapshot|snapshot/i, '读取结构', () => ''],
    [/evaluate_script/i, '执行脚本', () => ''],
    [/wait_for/i, '等待元素', () => (Array.isArray(inp.text) ? String(inp.text[0] || '').slice(0, 18) : '')],
    [/network_request/i, '网络检查', () => ''],
    [/console_message/i, '控制台日志', () => ''],
    [/resize_page|emulate/i, '视口调整', () => ''],
    [/scroll|wheel/i, '滚动页面', () => ''],
  ];
  for (const [re, label, getDetail] of rules) {
    if (re.test(name)) {
      const detail = String(getDetail() || '').trim();
      return { label, detail };
    }
  }
  return { label: name.replace(/^mcp_chrome-devtools_/, '') || '浏览器操作', detail: '' };
}

function handleBrowserPointerEvent(ev) {
  const p = browserPointerState;
  const now = performance.now();
  const x = Number(ev.x);
  const y = Number(ev.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (!p.visible) {
    p.drawX = x;
    p.drawY = y;
    p.trail.push({ x, y, at: now, dragging: false });
  }
  p.visible = true;
  p.x = x;
  p.y = y;
  p.button = Number(ev.button ?? p.button);
  p.buttons = Number(ev.buttons || 0);
  p.lastEvent = { ...ev };
  p.lastEventAt = Date.now();
  p.lastPerfAt = now;

  if (ev.type === 'move') {
    const previous = p.trail[p.trail.length - 1];
    if (!previous || Math.hypot(x - previous.x, y - previous.y) >= 2) {
      p.trail.push({ x, y, at: now, dragging: p.down || p.buttons > 0 });
    }
    p.down = p.buttons > 0;
  } else if (ev.type === 'down') {
    p.down = true;
    p.trail.push({ x, y, at: now, dragging: true });
    p.clicks.push({ x, y, at: now, button: Number(ev.button || 0), kind: 'click' });
    p.actionTag = Number(ev.button) === 2 ? '右键' : '点击';
    p.actionTagAt = now;
  } else if (ev.type === 'up') {
    p.down = false;
  } else if (ev.type === 'wheel') {
    p.clicks.push({ x, y, at: now, button: 1, kind: 'wheel', deltaY: Number(ev.deltaY || 0) });
    p.actionTag = '滚动';
    p.actionTagAt = now;
  } else if (ev.type === 'action') {
    const label = ev.actionKind === 'input' ? '输入' : '聚焦';
    p.clicks.push({ x, y, at: now, button: 0, kind: 'action', label });
    p.actionTag = label;
    p.actionTagAt = now;
  }
  if (p.trail.length > 320) p.trail.splice(0, p.trail.length - 320);
  if (p.clicks.length > 24) p.clicks.splice(0, p.clicks.length - 24);
  scheduleBrowserPointerAnimation();
}

function hasRunningBrowserOp() {
  const ops = Array.isArray(S.browserOps) ? S.browserOps : [];
  return ops.some((x) => {
    if (x.status !== 'running' && x.status !== 'in_progress') return false;
    if (x.subId) return S.subagents?.get?.(x.subId)?.status === 'running';
    return Boolean(S.busy);
  });
}

function isBrowserTaskActive() {
  if (hasRunningBrowserOp()) return true;
  if (S.busy && S.browserActiveInTurn) return true;
  return false;
}

function finishBrowserPhaseIfIdle(delayMs = 1000) {
  if (hasRunningBrowserOp()) return false;
  if (!S.browserActiveInTurn) return false;
  S.browserActiveInTurn = false;
  handleBrowserTaskEnded(delayMs);
  return true;
}

function settleBrowserOps({ subId = null, mainOnly = false, status = 'completed' } = {}) {
  const ops = Array.isArray(S.browserOps) ? S.browserOps : [];
  let changed = false;
  for (const op of ops) {
    if (op.status !== 'running' && op.status !== 'in_progress') continue;
    if (subId && op.subId !== subId) continue;
    if (mainOnly && op.subId) continue;
    op.status = status;
    changed = true;
  }
  return changed;
}

function autoOpenBrowserRightPanel() {
  if (window.AgyModules && !window.AgyModules.isEnabled('browser-live')) return false;
  if (S.serverSettings?.browser?.panelEnabled === false) return false;
  if (S.browserAutoOpenSuppressedInTurn) {
    if (S.rightTab === 'browser' && !$('rightPanel')?.hidden && !$('rightPanel')?.classList.contains('is-closing')) {
      ensureBrowserLiveStream(true);
      updateBrowserLiveDomInPlace();
      renderRpTabBar();
    }
    return false;
  }
  const rp = $('rightPanel');
  const isActuallyClosed = !rp || rp.hidden || rp.classList.contains('is-closing');
  const isPeeking = typeof rightPeekActive !== 'undefined' && Boolean(rightPeekActive);
  const isLauncherOnly = !isActuallyClosed && !S.rpTabs?.length && S.rightTab === 'launcher';
  // 已以浮窗或固定态处于浏览器标签页时，不再重复 openRightPanel 避免卸载重挂画面与重置状态
  if (!isActuallyClosed && !isLauncherOnly && S.rightTab === 'browser') {
    ensureBrowserLiveStream(true);
    updateBrowserLiveDomInPlace();
    renderRpTabBar();
    return true;
  }
  const isClosed = isActuallyClosed || isPeeking;
  if (isClosed || isLauncherOnly || S.rightTab !== 'browser') {
    if (isClosed || isLauncherOnly) {
      S.browserPanelAutoOpened = true;
      S.browserPrevTabId = null;
    } else if (S.rpActiveId && S.rightTab !== 'browser') {
      S.browserPrevTabId = S.rpActiveId;
    }
    if (!(S.rpTabs || []).some((t) => t.kind === 'browser')) S.browserAutoOpenedTab = true;
    const floatOpen = (isClosed || isLauncherOnly) && window.matchMedia('(min-width: 861px)').matches;
    openRightPanel('browser', { auto: true, peek: floatOpen });
    return true;
  }
  ensureBrowserLiveStream(true);
  updateBrowserLiveDomInPlace();
  renderRpTabBar();
  return true;
}

function notifyServerStopBrowserLive(sessionKey) {
  const key = String(sessionKey || '').trim();
  if (!key) return;
  fetch('/api/browser/live/stop', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: key }),
    keepalive: true,
  }).catch(() => {});
}

function resetBrowserLiveSessionState({ stopServer = false, closeBrowserTab = false } = {}) {
  const prevKey = browserLiveState.sessionKey || '';
  cancelBrowserPanelAutoClose();
  stopBrowserLiveStream();
  browserLiveState.sessionKey = '';
  browserLiveState.manualActive = false;
  browserLiveState.targetId = '';
  browserLiveState.url = '';
  browserLiveState.title = '';
  browserLiveState.lastFrameSrc = '';
  browserLiveState.fallbackFrameSrc = '';
  browserLiveState.meta = null;
  browserLiveState.error = '';
  S.browserOps = [];
  S.browserActiveInTurn = false;
  resetBrowserPointer();
  if (stopServer && prevKey) notifyServerStopBrowserLive(prevKey);
  if (closeBrowserTab) {
    const brTab = (S.rpTabs || []).find((t) => t.kind === 'browser');
    S.browserPanelAutoOpened = false;
    S.browserAutoOpenedTab = false;
    S.browserPrevTabId = null;
    if (brTab) {
      if (typeof closeRightPanelTab === 'function') closeRightPanelTab(brTab.id);
      if (!S.rpTabs.length && $('rightPanel') && !$('rightPanel').hidden) {
        $('rightPanel').hidden = true;
        syncRightPanelIcon();
      }
    }
  } else {
    updateBrowserLiveDomInPlace();
  }
  S.browserAutoOpenSuppressedInTurn = false;
}

function handleBrowserTaskEnded(closeDelayMs = 1200) {
  if (isBrowserTaskActive() || browserLiveState.manualActive) return;
  const prevKey = browserLiveState.sessionKey || browserLiveSessionKey();
  const hadLive = Boolean(
    browserLiveState.es
    || browserLiveState.streaming
    || browserLiveState.lastFrameSrc
    || browserLiveState.fallbackFrameSrc,
  );
  browserLiveState.lastFrameSrc = '';
  browserLiveState.fallbackFrameSrc = '';
  browserLiveState.meta = null;
  browserLiveState.error = '';
  resetBrowserPointer();
  stopBrowserLiveStream();
  if (hadLive && prevKey) notifyServerStopBrowserLive(prevKey);
  updateBrowserLiveDomInPlace();
  if (typeof renderRpTabBar === 'function') renderRpTabBar();
  scheduleBrowserPanelAutoClose(closeDelayMs);
}

function updateBrowserLiveDomInPlace() {
  notifyBrowserLive();
  scheduleBrowserPointerAnimation();
}

const desktopBrowserStream = window.AgyCore.streams.createBrowserLiveStream({
  onStatus(ev, sessionKey) {
    if (ev.session && ev.session !== sessionKey) return;
    if (ev.targetId && browserLiveState.targetId && ev.targetId !== browserLiveState.targetId) {
      browserLiveState.lastFrameSrc = '';
      browserLiveState.fallbackFrameSrc = '';
    }
    if (ev.targetId !== undefined) browserLiveState.targetId = ev.targetId || '';
    browserLiveState.streaming = Boolean(ev.streaming);
    if (ev.url) browserLiveState.url = ev.url;
    if (ev.title !== undefined) browserLiveState.title = ev.title || '';
    if (ev.streaming) browserLiveState.error = '';
    updateBrowserLiveDomInPlace();
  },
  onFrameClear() {
    browserLiveState.lastFrameSrc = '';
    browserLiveState.fallbackFrameSrc = '';
    updateBrowserLiveDomInPlace();
  },
  onFrame(ev) {
    if (!isBrowserTaskActive() && !browserLiveState.manualActive) return;
    clearBrowserConnectWatchdog();
    browserLiveState.streaming = true;
    browserLiveState.error = '';
    browserLiveState.lastFrameSrc = `data:${ev.mimeType || 'image/jpeg'};base64,${ev.data}`;
    if (ev.metadata) browserLiveState.meta = ev.metadata;
    if (ev.url) browserLiveState.url = ev.url;
    if (ev.title !== undefined) browserLiveState.title = ev.title || '';
    updateBrowserLiveDomInPlace();
  },
  onPointer(ev) {
    if (!isBrowserTaskActive() && !browserLiveState.manualActive) return;
    handleBrowserPointerEvent(ev);
  },
  onPointerNav() {
    browserPointerState.clicks = [];
    scheduleBrowserPointerAnimation();
  },
  onPointerReset() {
    resetBrowserPointer();
  },
  onError(ev) {
    clearBrowserConnectWatchdog();
    browserLiveState.streaming = false;
    browserLiveState.error = ev.message || '实时画面连接失败';
    updateBrowserLiveDomInPlace();
  },
  onTransportError(es) {
    browserLiveState.streaming = false;
    if (es?.readyState === EventSource.CLOSED && (isBrowserTaskActive() || browserLiveState.manualActive)) {
      clearBrowserConnectWatchdog();
      browserLiveState.error = '实时画面连接已断开';
    }
    updateBrowserLiveDomInPlace();
  },
});

function stopBrowserLiveStream() {
  clearBrowserConnectWatchdog();
  desktopBrowserStream.close();
  browserLiveState.es = null;
  browserLiveState.streaming = false;
}

function browserLiveSessionKey() {
  return S.sid || 'default';
}

function currentBrowserViewportBox() {
  const vp = getBrowserDomElement('viewport', '.rp-br-live-viewport') || $('rpBody');
  const rect = vp?.getBoundingClientRect?.();
  if (!rect || rect.width < 120 || rect.height < 120) return null;
  return { width: Math.round(rect.width), height: Math.round(rect.height) };
}

let browserResizeSyncTimer = 0;
function syncBrowserRemoteViewportSize() {
  if (browserResizeSyncTimer) clearTimeout(browserResizeSyncTimer);
  browserResizeSyncTimer = setTimeout(() => {
    browserResizeSyncTimer = 0;
    if (!isBrowserTaskActive() && !browserLiveState.manualActive) return;
    const box = currentBrowserViewportBox();
    if (!box) return;
    fetch('/api/browser/live/resize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: browserLiveSessionKey(), width: box.width, height: box.height }),
    }).catch(() => {});
  }, 160);
}

function ensureBrowserLiveStream(autoStart = true) {
  if (window.AgyModules && !window.AgyModules.isEnabled('browser-live')) return;
  if (S.serverSettings?.browser?.liveStream === false) return;
  const sessionKey = browserLiveSessionKey();
  if (browserLiveState.es && browserLiveState.sessionKey === sessionKey) return;
  stopBrowserLiveStream();
  browserLiveState.sessionKey = sessionKey;
  browserLiveState.error = '';
  const box = currentBrowserViewportBox();
  browserLiveState.es = desktopBrowserStream.connect({
    sessionKey,
    autoStart,
    vw: box?.width || 0,
    vh: box?.height || 0,
  });
  armBrowserConnectWatchdog();
}

let browserAutoCloseTimer = null;

function cancelBrowserPanelAutoClose() {
  if (browserAutoCloseTimer) {
    clearTimeout(browserAutoCloseTimer);
    browserAutoCloseTimer = null;
  }
}

function scheduleBrowserPanelAutoClose(delayMs = 450) {
  if (!S.browserPanelAutoOpened && !S.browserAutoOpenedTab) return;
  if (isBrowserTaskActive() || browserLiveState.manualActive) return;
  cancelBrowserPanelAutoClose();
  browserAutoCloseTimer = setTimeout(() => {
    browserAutoCloseTimer = null;
    if (isBrowserTaskActive() || browserLiveState.manualActive) return;
    if (!S.browserPanelAutoOpened && !S.browserAutoOpenedTab) return;
    const wasPanelAutoOpened = Boolean(S.browserPanelAutoOpened);
    const wasTabAutoOpened = Boolean(S.browserAutoOpenedTab);
    const prevTabId = S.browserPrevTabId || null;
    S.browserPanelAutoOpened = false;
    S.browserAutoOpenedTab = false;
    S.browserPrevTabId = null;

    const brTab = wasTabAutoOpened ? (S.rpTabs || []).find((t) => t.kind === 'browser') : null;
    if (wasPanelAutoOpened) {
      if (typeof closeRightPanel === 'function') {
        closeRightPanel();
      } else if ($('rightPanel') && !$('rightPanel').hidden) {
        $('rightPanel').hidden = true;
        stopBrowserLiveStream();
        syncRightPanelIcon();
      }
      if (brTab) {
        S.rpTabs = S.rpTabs.filter((t) => t.id !== brTab.id);
        if (S.rpActiveId === brTab.id) {
          const next = (prevTabId && S.rpTabs.find((t) => t.id === prevTabId)) || S.rpTabs[0] || null;
          S.rpActiveId = next ? next.id : null;
          S.rightTab = next ? next.kind : 'launcher';
        }
        renderRpTabBar();
      }
      return;
    }

    if (brTab && S.rightTab === 'browser') {
      stopBrowserLiveStream();
      S.rpTabs = S.rpTabs.filter((t) => t.id !== brTab.id);
      const next = (prevTabId && S.rpTabs.find((t) => t.id === prevTabId)) || S.rpTabs[0] || null;
      S.rpActiveId = next ? next.id : null;
      S.rightTab = next ? next.kind : 'launcher';
      if (!next && typeof closeRightPanel === 'function') closeRightPanel();
      else if (typeof renderRightPanel === 'function') renderRightPanel();
      if (typeof saveRightPanelState === 'function') saveRightPanelState();
    }
  }, delayMs);
}

function trackBrowserToolEvent(ev, isReplay, subId) {
  if (window.AgyModules && !window.AgyModules.isEnabled('browser-live')) return;
  if (!ev) return;
  const key = subId ? `${subId}:${ev.id}` : String(ev.id || '');
  let op = S.browserOps.find((x) => x.key === key);
  if (!op && !isBrowserToolEvent(ev)) return;

  const imgs = extractBrowserImages(ev);
  const desc = describeBrowserToolOp(ev);
  if (!op) {
    op = {
      key,
      subId: subId || '',
      label: desc.label,
      detail: desc.detail,
      status: ev.status || 'running',
      startedAt: Number(ev.ts || Date.now()),
    };
    S.browserOps.push(op);
    if (S.browserOps.length > 200) S.browserOps.shift();
  } else {
    if (subId && !op.subId) op.subId = subId;
    if (ev.status) op.status = ev.status;
    if (desc.label) op.label = desc.label;
    if (desc.detail) op.detail = desc.detail;
  }

  if (isReplay) return;

  S.browserActiveInTurn = true;
  if (imgs.length && isBrowserTaskActive()) browserLiveState.fallbackFrameSrc = imgs[imgs.length - 1].src;
  const isRunningOp = op.status === 'running' || op.status === 'in_progress';
  const allowPanel = S.serverSettings?.browser?.panelEnabled !== false;
  if (!allowPanel) return;
  if (isRunningOp) {
    browserLiveState.manualActive = false;
    if (/new_page/i.test(browserToolCallOf(ev).name)) {
      browserLiveState.lastFrameSrc = '';
      browserLiveState.fallbackFrameSrc = '';
    }
    cancelBrowserPanelAutoClose();
    autoOpenBrowserRightPanel();
  } else {
    // AI 显式关闭网页标签后且无其他运行中的浏览器操作时，立刻结束浏览器活跃态以便浮窗自动收回
    if (/close_page/i.test(browserToolCallOf(ev).name) && !hasRunningBrowserOp()) {
      S.browserActiveInTurn = false;
    }
    if (!isBrowserTaskActive()) {
      handleBrowserTaskEnded(800);
    } else {
      updateBrowserLiveDomInPlace();
      renderRpTabBar();
    }
  }
}

function browserViewportMetrics(imgEl) {
  const viewport = imgEl?.closest('.rp-br-live-viewport');
  const rect = viewport?.getBoundingClientRect() || imgEl?.getBoundingClientRect();
  if (!rect) return null;
  const natW = Number(browserLiveState.meta?.deviceWidth || imgEl.naturalWidth || 1280);
  const natH = Number(browserLiveState.meta?.deviceHeight || imgEl.naturalHeight || 800);
  const scale = Math.min(rect.width / natW, rect.height / natH) || 1;
  return {
    rect, natW, natH, scale,
    offX: (rect.width - natW * scale) / 2,
    offY: (rect.height - natH * scale) / 2,
  };
}

function scheduleBrowserPointerAnimation() {
  if (!browserPointerAnimation) browserPointerAnimation = requestAnimationFrame(renderBrowserPointerOverlay);
}

function renderBrowserPointerOverlay(now = performance.now()) {
  browserPointerAnimation = 0;
  if (S.rightTab !== 'browser' || $('rightPanel')?.hidden || document.hidden) return;
  const minGap = typeof window.__agyGetFrameIntervalMs === 'function' ? window.__agyGetFrameIntervalMs(now) : (1000 / 120);
  if (browserPointerLastFrameAt && (now - browserPointerLastFrameAt) < (minGap - 0.5)) {
    scheduleBrowserPointerAnimation();
    return;
  }
  const viewport = getBrowserDomElement('viewport', '.rp-br-live-viewport');
  const img = getBrowserDomElement('img', '.rp-br-live-img');
  const canvas = getBrowserDomElement('canvas', '.rp-remote-pointer-canvas');
  const cursor = getBrowserDomElement('cursor', '.rp-remote-cursor');
  const metrics = img ? browserViewportMetrics(img) : null;
  if (!viewport || !canvas || !cursor || !metrics) return;

  const p = browserPointerState;
  const dt = Math.min(80, Math.max(1, now - (browserPointerLastFrameAt || now - 16)));
  browserPointerLastFrameAt = now;
  const ease = 1 - Math.exp(-dt / 42);
  p.drawX += (p.x - p.drawX) * ease;
  p.drawY += (p.y - p.drawY) * ease;
  if (Math.abs(p.x - p.drawX) < 0.08) p.drawX = p.x;
  if (Math.abs(p.y - p.drawY) < 0.08) p.drawY = p.y;
  p.trail = [];

  const dpr = Math.min(1.5, window.devicePixelRatio || 1);
  const pixelW = Math.max(1, Math.round(metrics.rect.width * dpr));
  const pixelH = Math.max(1, Math.round(metrics.rect.height * dpr));
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, metrics.rect.width, metrics.rect.height);
  const point = (x, y) => ({
    x: metrics.offX + x * metrics.scale,
    y: metrics.offY + y * metrics.scale,
  });

  p.clicks = p.clicks.filter((click) => now - click.at < 700);
  for (const click of p.clicks) {
    const age = now - click.at;
    const progress = Math.min(1, age / 700);
    const alpha = Math.max(0, 1 - progress);
    const center = point(click.x, click.y);
    ctx.beginPath();
    ctx.arc(center.x, center.y, 5 + progress * 18, 0, Math.PI * 2);
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = `rgba(198, 255, 0, ${alpha * 0.85})`;
    ctx.stroke();
  }

  const current = point(p.drawX, p.drawY);
  const idleExpired = !isBrowserTaskActive() && p.lastPerfAt && (now - p.lastPerfAt > 5000);
  cursor.style.transform = `translate3d(${current.x - 4}px, ${current.y - 2}px, 0)`;
  cursor.classList.toggle('is-hidden', !p.visible || img.hidden || Boolean(idleExpired));
  cursor.classList.toggle('is-down', p.down);
  if (p.clicks.length > 0 || Math.abs(p.x - p.drawX) > 0.1 || Math.abs(p.y - p.drawY) > 0.1) {
    scheduleBrowserPointerAnimation();
  }
}

function mapCanvasPointToCdp(imgEl, clientX, clientY) {
  const rect = imgEl.getBoundingClientRect();
  const natW = Number(browserLiveState.meta?.deviceWidth || imgEl.naturalWidth || 1280);
  const natH = Number(browserLiveState.meta?.deviceHeight || imgEl.naturalHeight || 800);
  const scale = Math.min(rect.width / natW, rect.height / natH);
  const drawW = natW * scale;
  const drawH = natH * scale;
  const offX = (rect.width - drawW) / 2;
  const offY = (rect.height - drawH) / 2;
  const x = Math.max(0, Math.min(natW, Math.round((clientX - rect.left - offX) / (scale || 1))));
  const y = Math.max(0, Math.min(natH, Math.round((clientY - rect.top - offY) / (scale || 1))));
  return { x, y };
}

async function navigateBrowserLive(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return;
  browserLiveState.manualActive = true;
  try {
    const r = await api('/api/browser/live/input', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'navigate', url, session: browserLiveSessionKey() }),
    });
    if (r?.url) {
      browserLiveState.url = r.url;
      browserLiveState.error = '';
    }
    if (!browserLiveState.es || browserLiveState.sessionKey !== browserLiveSessionKey()) {
      ensureBrowserLiveStream(true);
    }
    updateBrowserLiveDomInPlace();
  } catch (e) {
    browserLiveState.error = e?.message || '打开网页失败';
    updateBrowserLiveDomInPlace();
  }
}

function reloadBrowserLivePage() {
  browserLiveState.manualActive = true;
  postBrowserLiveInput({ kind: 'reload' }, { silent: false }).catch((e) => {
    browserLiveState.error = e?.message || '刷新失败';
    updateBrowserLiveDomInPlace();
  });
}

function reconnectBrowserLiveStream() {
  browserLiveState.manualActive = true;
  stopBrowserLiveStream();
  browserLiveState.sessionKey = '';
  browserLiveState.lastFrameSrc = '';
  browserLiveState.fallbackFrameSrc = '';
  browserLiveState.error = '';
  ensureBrowserLiveStream(true);
  updateBrowserLiveDomInPlace();
}

function BrowserLiveView() {
  const [version, setVersion] = useState(0);
  const urlInputRef = useRef(null);
  const viewportRef = useRef(null);
  const imgRef = useRef(null);
  const canvasRef = useRef(null);
  const cursorRef = useRef(null);
  const snap = getBrowserLiveSnapshot();

  useEffect(() => {
    const listener = () => setVersion((v) => v + 1);
    browserLiveListeners.add(listener);
    listener();
    return () => { browserLiveListeners.delete(listener); };
  }, []);

  useEffect(() => {
    const input = urlInputRef.current;
    if (input && document.activeElement !== input) {
      input.value = snap.urlValue;
      input.title = snap.urlTitle;
    }
  }, [version, snap.urlValue, snap.urlTitle]);

  useEffect(() => {
    const viewportEl = viewportRef.current;
    browserDomRefs.viewport = viewportEl;
    browserDomRefs.img = imgRef.current;
    browserDomRefs.canvas = canvasRef.current;
    browserDomRefs.cursor = cursorRef.current;

    let ro = null;
    if (typeof ResizeObserver === 'function' && viewportEl) {
      ro = new ResizeObserver(() => syncBrowserRemoteViewportSize());
      ro.observe(viewportEl);
    }

    const onWheel = (e) => {
      const liveImg = imgRef.current;
      if (!browserLiveState.streaming || !liveImg || liveImg.hidden) return;
      e.preventDefault();
      const pt = mapCanvasPointToCdp(liveImg, e.clientX, e.clientY);
      postBrowserLiveInput({ kind: 'wheel', x: pt.x, y: pt.y, deltaX: e.deltaX, deltaY: e.deltaY });
    };
    viewportEl?.addEventListener('wheel', onWheel, { passive: false });

    if (isBrowserTaskActive() || browserLiveState.manualActive) {
      ensureBrowserLiveStream(true);
      syncBrowserRemoteViewportSize();
    }
    scheduleBrowserPointerAnimation();

    return () => {
      if (ro) ro.disconnect();
      viewportEl?.removeEventListener('wheel', onWheel);
      if (browserDomRefs.viewport === viewportEl) browserDomRefs.viewport = null;
      browserDomRefs.img = null;
      browserDomRefs.canvas = null;
      browserDomRefs.cursor = null;
    };
  }, []);

  const onUrlKeyDown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      navigateBrowserLive(e.currentTarget.value);
      e.currentTarget.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.currentTarget.blur();
    }
  };

  const onViewportClick = (e) => {
    e.currentTarget.focus();
    const liveImg = imgRef.current;
    if (!browserLiveState.streaming || !liveImg || liveImg.hidden) return;
    const pt = mapCanvasPointToCdp(liveImg, e.clientX, e.clientY);
    postBrowserLiveInput({ kind: 'mouse', type: 'click', x: pt.x, y: pt.y, button: 'left' });
  };

  const onViewportKeyDown = (e) => {
    const liveImg = imgRef.current;
    if (!browserLiveState.streaming || !liveImg || liveImg.hidden) return;
    if (['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      postBrowserLiveInput({ kind: 'key', key: e.key, code: e.code, keyCode: e.keyCode });
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      postBrowserLiveInput({ kind: 'text', text: e.key });
    }
  };

  return (
    <div className="rp-br-wrap">
      <div className="rp-br-urlbar">
        <input
          ref={urlInputRef}
          type="text"
          className="rp-br-url-input"
          spellCheck={false}
          placeholder="输入网址回车打开（如 example.com）"
          aria-label="浏览器地址栏"
          onKeyDown={onUrlKeyDown}
        />
        <button
          type="button"
          className="rp-br-url-btn primary"
          onClick={() => navigateBrowserLive(urlInputRef.current?.value)}
        >打开</button>
        <button type="button" className="rp-br-url-btn" title="重新加载当前网页" onClick={reloadBrowserLivePage}>刷新</button>
        <button type="button" className="rp-br-url-btn" title="重新连接浏览器实时画面" onClick={reconnectBrowserLiveStream}>重连</button>
      </div>
      <div className="rp-br-live-stage">
        <div
          ref={viewportRef}
          className={`rp-br-live-viewport${snap.ended ? ' is-ended' : ''}`}
          tabIndex={0}
          onClick={onViewportClick}
          onKeyDown={onViewportKeyDown}
        >
          <span
            className={`rp-br-live-dot${snap.dotOn ? ' on' : ''}${snap.dotConnecting ? ' connecting' : ''}${snap.dotEnded ? ' ended' : ''}`}
            title={snap.dotTitle}
          />
          <div className={`rp-br-status-tip${snap.statusError ? ' is-error' : ''}`} hidden={snap.statusHidden}>
            {snap.statusText}
          </div>
          <img
            ref={imgRef}
            className="rp-br-live-img"
            alt="浏览器实时画面"
            hidden={!snap.src}
            src={snap.src || undefined}
          />
          <canvas ref={canvasRef} className="rp-remote-pointer-canvas" aria-hidden="true" />
          <div ref={cursorRef} className="rp-remote-cursor is-hidden" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <path className="rp-remote-cursor-arrow" d="M4.2 2.2 L4.2 18.6 L8.3 14.7 L11.4 21.3 L14.1 20.0 L11.0 13.4 L16.8 13.0 Z" />
            </svg>
          </div>
        </div>
      </div>
    </div>
  );
}

function renderRightBrowserTab(tab, body) {
  if (!body) return;
  renderReactHost(body, <BrowserLiveView />);
}

if (typeof window !== 'undefined') {
  window.__agyBrowserLiveLoaded = true;
  Object.assign(window, {
    browserLiveState, isBrowserToolEvent, describeBrowserToolOp, isBrowserTaskActive,
    settleBrowserOps, finishBrowserPhaseIfIdle, autoOpenBrowserRightPanel, resetBrowserLiveSessionState,
    handleBrowserTaskEnded, updateBrowserLiveDomInPlace, stopBrowserLiveStream,
    ensureBrowserLiveStream, cancelBrowserPanelAutoClose, scheduleBrowserPanelAutoClose,
    trackBrowserToolEvent, renderRightBrowserTab,
  });
}
