'use strict';

/* ── sidebar toggle (desktop + mobile drawer + hover peek) ── */
function isMobile() { return window.matchMedia('(max-width: 860px)').matches; }
let mobileDrawerCloseTimer = null;
function openMobileDrawer() {
  const app = $('app');
  if (!app) return;
  if (mobileDrawerCloseTimer) {
    clearTimeout(mobileDrawerCloseTimer);
    mobileDrawerCloseTimer = null;
  }
  app.classList.remove('mobile-closing');
  app.classList.add('mobile-open');
  window.AgyOverlayHistory?.push?.('mobileLeftDrawer', (opts) => closeMobileDrawer(opts));
  scheduleLeftDrawerPrewarm();
}
function closeMobileDrawer(opts = {}) {
  window.AgyOverlayHistory?.remove?.('mobileLeftDrawer', { fromPopState: Boolean(opts?.fromPopState) });
  const app = $('app');
  if (!app) return;
  if (mobileDrawerCloseTimer) {
    clearTimeout(mobileDrawerCloseTimer);
    mobileDrawerCloseTimer = null;
  }
  if (!app.classList.contains('mobile-open')) {
    app.classList.remove('mobile-closing');
    return;
  }
  app.classList.remove('mobile-open');
  if (opts && opts.immediate) {
    app.classList.remove('mobile-closing');
    return;
  }
  app.classList.add('mobile-closing');
  mobileDrawerCloseTimer = setTimeout(() => {
    mobileDrawerCloseTimer = null;
    app.classList.remove('mobile-closing');
  }, 170);
}

let sidePeekExitAnimTimer = null;
let sideCollapseAnimTimer = null;
let rightPeekActive = false;
let rightAutoPinnedFromPeek = false;
let rightAutoPinReturnMode = 'peek';
let sidePeekSuppressedUntilLeave = false;
let sideTempPinned = false;
let rightPeekSuppressedUntilLeave = false;
let leftPrewarmTimer = null;
let rightPrewarmTimer = null;

function isDrawerPrewarmAllowed() {
  return true;
}

function scheduleLeftDrawerPrewarm() {
  if (!isDrawerPrewarmAllowed()) return;
  if (leftPrewarmTimer) clearTimeout(leftPrewarmTimer);
  leftPrewarmTimer = setTimeout(() => {
    leftPrewarmTimer = null;
    if (!isDrawerPrewarmAllowed()) return;
    if (typeof prewarmAcctPopover === 'function') {
      prewarmAcctPopover({ fetchQuota: true });
    }
    if (typeof settingsCtrl === 'undefined' || !settingsCtrl) {
      if (typeof ensureSettingsController === 'function') {
        ensureSettingsController().catch(() => {});
      } else if (window.AgyLazy && !window.AgyLazy.isLoaded('settings')) {
        window.AgyLazy.load('settings').catch(() => {});
      }
    }
  }, 60);
}

function scheduleRightDrawerPrewarm() {
  if (!isDrawerPrewarmAllowed()) return;
  if (rightPrewarmTimer) clearTimeout(rightPrewarmTimer);
  rightPrewarmTimer = setTimeout(() => {
    rightPrewarmTimer = null;
    if (!isDrawerPrewarmAllowed()) return;
    window.AgyIdeas?.refreshIfStale?.(15000);
    if (typeof prewarmWorkspaceFileTree === 'function') {
      prewarmWorkspaceFileTree(30000);
    }
  }, 60);
}

function getLeftPeekCoverageW() {
  return clampSidebarWidth(UI.sidebarWidth);
}

function getLeftPeekOpenTriggerW() {
  return Math.max(1, Math.round(getLeftPeekCoverageW() / 3));
}

function getLeftPeekLeaveLimitX() {
  const leftW = getLeftPeekCoverageW();
  const rect = $('side')?.getBoundingClientRect();
  const baseRight = Math.max((rect && rect.width > 0) ? rect.right : 0, leftW);
  return baseRight + Math.round(leftW / 3) + 5;
}

function getRightPeekCoverageW() {
  return Math.max(getRightPanelMinW(), Math.min(getRightPanelMaxW(), Number(UI.rightWidth) || getDefaultRightPanelW()));
}

function getRightPeekOpenTriggerW() {
  return Math.max(1, Math.round(getRightPeekCoverageW() / 3));
}

function getRightPeekLeaveLimitX() {
  const rightW = getRightPeekCoverageW();
  const rect = $('rightPanel')?.getBoundingClientRect();
  const baseLeft = Math.min((rect && rect.width > 0) ? rect.left : window.innerWidth, window.innerWidth - rightW);
  return Math.max(0, baseLeft - Math.round(rightW / 3) - 5);
}

function isSidebarPinned() {
  return Boolean(!isMobile() && (sideTempPinned || UI.sidebarAutoHide === false));
}

function syncSidePinBtn() {
  const btn = $('sidePinBtn');
  if (!btn) return;
  const pinned = isSidebarPinned();
  btn.classList.toggle('is-pinned', pinned);
  btn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
  const hk = (typeof shortcuts !== 'undefined' && shortcuts?.toggleSidebarPin) ? ` (${shortcuts.toggleSidebarPin})` : '';
  const baseLabel = window.AgyI18n
    ? window.AgyI18n.t(pinned ? 'nav.unpinSidebar' : 'nav.pinSidebar', pinned ? '取消临时固定侧边栏' : '临时固定侧边栏')
    : (pinned ? '取消临时固定侧边栏' : '临时固定侧边栏');
  const label = baseLabel + hk;
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

function setSidebarTempPin(nextPinned, { closeOnUnpin = true } = {}) {
  const app = $('app');
  if (!app || isMobile()) return;
  const wantPinned = Boolean(nextPinned);
  // 若当前被旧配置/同步设为了常驻固定（sidebarAutoHide === false），点图钉取消固定时一键恢复自动隐藏并收起
  if (!wantPinned && UI.sidebarAutoHide === false) {
    sideTempPinned = false;
    UI.sidebarAutoHide = true;
    if (typeof saveUI === 'function') {
      saveUI({ userAction: true, immediate: true, changedKeys: ['sidebarAutoHide'] });
    }
    sidePeekSuppressedUntilLeave = true;
    if (typeof applySidebarAutoHide === 'function') applySidebarAutoHide();
    else {
      app.dataset.sidebarAutohide = '1';
      app.classList.add('collapsed');
      app.classList.remove('side-peek', 'side-peek-closing', 'side-closing', 'side-opening');
      syncSidePinBtn();
    }
    return;
  }
  sideTempPinned = wantPinned;
  if (sideTempPinned) {
    sidePeekSuppressedUntilLeave = false;
    openSidePeek();
    app.classList.remove('side-peek-closing');
  } else if (closeOnUnpin) {
    sidePeekSuppressedUntilLeave = true;
    closeSidePeekWithAnim();
  }
  syncSidePinBtn();
}

function toggleSidebarTempPin() {
  setSidebarTempPin(!isSidebarPinned(), { closeOnUnpin: true });
}

if ($('sidePinBtn')) {
  $('sidePinBtn').addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggleSidebarTempPin();
  });
}

function isRightPanelPinned() {
  const rp = $('rightPanel');
  return Boolean(rp && !rp.hidden && !rp.classList.contains('is-closing') && !rightPeekActive && !isMobile());
}

function syncRightPinBtn() {
  const btn = $('rightPinBtn');
  if (!btn) return;
  const pinned = isRightPanelPinned();
  btn.classList.toggle('is-pinned', pinned);
  btn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
  const label = pinned
    ? (rightAutoPinnedFromPeek ? '取消临时固定右侧边栏' : '取消固定右侧边栏')
    : '固定右侧边栏';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

function setRightPanelPinned(nextPinned) {
  const app = $('app');
  const rp = $('rightPanel');
  if (!app || !rp || isMobile()) return;
  if (nextPinned) {
    rightPeekActive = false;
    rightAutoPinnedFromPeek = false;
    rightAutoPinReturnMode = 'peek';
    rightPeekSuppressedUntilLeave = false;
    app.classList.remove('right-peek');
    if (rp.hidden || rp.classList.contains('is-closing')) {
      openRightPanel(null, { peek: false, manualPin: true });
    } else {
      syncRightPinBtn();
      saveRightPanelState();
    }
  } else {
    rightAutoPinnedFromPeek = false;
    rightAutoPinReturnMode = 'peek';
    closeRightPanel({ manual: true });
    syncRightPinBtn();
  }
}

function toggleRightPanelPin() {
  setRightPanelPinned(!isRightPanelPinned());
}

if ($('rightPinBtn')) {
  $('rightPinBtn').addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggleRightPanelPin();
  });
}

function clearSidePeekImmediate() {
  sideTempPinned = false;
  clearTimeout(sidePeekExitAnimTimer);
  clearTimeout(sideCollapseAnimTimer);
  sidePeekExitAnimTimer = null;
  sideCollapseAnimTimer = null;
  syncSidePinBtn();
  const app = $('app');
  if (app) app.classList.remove('side-peek', 'side-peek-closing', 'side-closing', 'side-opening');
}

function openSidePeek() {
  const app = $('app');
  if (!app || isMobile() || UI.sidebarAutoHide === false || !app.classList.contains('collapsed')) return;
  clearTimeout(sidePeekExitAnimTimer);
  sidePeekExitAnimTimer = null;
  if (app.classList.contains('side-peek')) {
    app.classList.remove('side-peek-closing');
    return;
  }
  applySidebarWidth(UI.sidebarWidth);
  app.classList.remove('side-peek-closing');
  app.classList.add('side-peek');
  if (typeof applyPinnedHeight === 'function') applyPinnedHeight(UI.pinnedHeight);
  if (typeof restoreSidebarScroll === 'function') restoreSidebarScroll();
  scheduleLeftDrawerPrewarm();
}

function closeSidePeekWithAnim() {
  const app = $('app');
  sideTempPinned = false;
  if (!app || !app.classList.contains('side-peek')) { syncSidePinBtn(); return; }
  clearTimeout(sidePeekExitAnimTimer);
  app.classList.remove('side-peek');
  app.classList.add('side-peek-closing');
  sidePeekExitAnimTimer = setTimeout(() => {
    sidePeekExitAnimTimer = null;
    app.classList.remove('side-peek-closing');
  }, 170);
  syncSidePinBtn();
}

function isSidePeekPinnedByInteraction() {
  if (isSidebarPinned()) return true;
  if ($('sideResizer')?.classList.contains('dragging')) return true;
  if ($('sideSplitResizer')?.classList.contains('dragging')) return true;
  if (openCtxEl && openCtxEl.isConnected) return true;
  if ($('acctPopover') && !$('acctPopover').hidden) return true;
  return false;
}

function isRightPeekPinnedByInteraction() {
  if ($('rightResizer')?.classList.contains('dragging')) return true;
  const rp = $('rightPanel');
  if (!rp) return false;
  if (hasVisibleMatchingOverlay(rp, '.rp-gear-pop:not([hidden]):not(.is-closing)')) return true;
  if (hasVisibleMatchingOverlay(document, '.kmenu:not([hidden]):not(.is-closing)')) return true;
  if (document.activeElement && rp.contains(document.activeElement)) return true;
  const activeTab = typeof getActiveRightTabObj === 'function' ? getActiveRightTabObj() : null;
  if (activeTab?.kind === 'files' && activeTab.gearOpen) return true;
  if (activeTab?.kind === 'browser' && (S.browserPanelAutoOpened || (typeof isBrowserTaskActive === 'function' && isBrowserTaskActive()))) return true;
  return false;
}

function openRightPeek() {
  if (isMobile()) return;
  const rp = $('rightPanel');
  if (!rp || (!rp.hidden && !rp.classList.contains('is-closing'))) return;
  if (!rp.hidden && rp.classList.contains('is-closing')) {
    cancelAnimatedClose(rp);
    rightPeekActive = true;
    $('app')?.classList.add('right-peek');
    syncRightPanelIcon();
    return;
  }
  applyRightWidth(UI.rightWidth);
  openRightPanel(null, { peek: true });
  scheduleRightDrawerPrewarm();
}

function toggleSidebar() {
  const app = $('app');
  if (!app) return;
  if (isMobile()) {
    clearSidePeekImmediate();
    if (app.classList.contains('mobile-open')) {
      closeMobileDrawer();
    } else {
      closeRightPanel();
      openMobileDrawer();
    }
    return;
  }
  if (UI.sidebarAutoHide === false) {
    clearSidePeekImmediate();
    const willExpand = app.classList.contains('collapsed');
    if (willExpand) {
      app.classList.remove('collapsed', 'side-closing');
      app.classList.add('side-opening');
      sideCollapseAnimTimer = setTimeout(() => {
        sideCollapseAnimTimer = null;
        app.classList.remove('side-opening');
      }, 220);
      applySidebarWidth(UI.sidebarWidth);
      if (typeof applyPinnedHeight === 'function') applyPinnedHeight(UI.pinnedHeight);
      if (typeof restoreSidebarScroll === 'function') restoreSidebarScroll();
    } else {
      app.classList.remove('side-opening');
      app.classList.add('side-closing');
      sideCollapseAnimTimer = setTimeout(() => {
        sideCollapseAnimTimer = null;
        app.classList.remove('side-closing');
        app.classList.add('collapsed');
      }, 170);
    }
    return;
  }
  app.classList.add('collapsed');
  if (app.classList.contains('side-peek')) {
    syncSidePinBtn();
    sidePeekSuppressedUntilLeave = true;
    closeSidePeekWithAnim();
  } else {
    sidePeekSuppressedUntilLeave = false;
    openSidePeek();
  }
}

function isWithinViewportY(y) {
  return !Number.isFinite(y) || (y >= 0 && y <= window.innerHeight);
}

if ($('side')) {
  $('side').addEventListener('mouseleave', (e) => {
    const app = $('app');
    if (!app || UI.sidebarAutoHide === false || !app.classList.contains('side-peek') || isMobile()) return;
    if (isSidePeekPinnedByInteraction()) return;
    const rt = e.relatedTarget;
    if (rt && ($('side')?.contains(rt) || rt === $('sideResizer'))) return;
    // 鼠标留在左侧悬浮安全区（含 8px 贴边外边距或触及屏幕最左边缘）时不收起，避免回滑边缘触发关闭再重开
    if (Number.isFinite(e.clientX) && e.clientX <= getLeftPeekLeaveLimitX() && isWithinViewportY(e.clientY)) return;
    closeSidePeekWithAnim();
  });
}
if ($('rightPanel')) {
  $('rightPanel').addEventListener('mouseleave', (e) => {
    if (!rightPeekActive || isMobile()) return;
    if (isRightPeekPinnedByInteraction()) return;
    const rt = e.relatedTarget;
    if (rt && ($('rightPanel')?.contains(rt) || rt === $('rightResizer'))) return;
    // 鼠标留在右侧悬浮安全区（含 8px 贴边外边距或触及屏幕最右边缘）时不收起，避免回滑边缘触发关闭再重绘
    if (Number.isFinite(e.clientX) && e.clientX >= getRightPeekLeaveLimitX() && isWithinViewportY(e.clientY)) return;
    closeRightPanel();
  });
}
function isPointerInsideConvToc(e) {
  if (e?.target?.closest?.('#convToc, .toc-directory')) return true;
  const toc = $('convToc');
  if (!toc || toc.hidden) return false;
  const x = Number(e?.clientX);
  const y = Number(e?.clientY);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const inBox = (node, pad = 0) => {
    if (!node) return false;
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0
      && x >= r.left - pad && x <= r.right + pad
      && y >= r.top - pad && y <= r.bottom + pad;
  };
  if (inBox(toc, 2)) return true;
  const dir = toc.querySelector('.toc-directory');
  if (dir && (dir.classList.contains('open') || toc.classList.contains('is-dir-open') || toc.matches(':hover'))) {
    if (inBox(dir, 0)) return true;
    const tr = toc.getBoundingClientRect();
    const dr = dir.getBoundingClientRect();
    if (tr.width > 0 && dr.width > 0) {
      const gapL = Math.min(tr.right, dr.right) - 2;
      const gapR = Math.max(tr.left, dr.left) + 2;
      const gapT = Math.min(tr.top, dr.top) - 4;
      const gapB = Math.max(tr.bottom, dr.bottom) + 4;
      if (x >= gapL && x <= gapR && y >= gapT && y <= gapB) return true;
    }
  }
  return false;
}

const SIDEBAR_FLOATING_OVERLAY_SEL = [
  '.kmenu',
  '.ctx-menu',
  '.menu',
  '.emoji-pop',
  '.confirm-backdrop',
  '.global-search-modal',
  '.sel-translate-pop',
  '.media-lightbox',
  '.ideas-capture-backdrop',
  '.ideas-ctx-menu',
  '.rp-gear-pop',
  '.office-backdrop',
  '.office-picker-backdrop',
  '.capsule-backdrop',
  '.pm-quick-editor',
  '.rev-pop',
].map((sel) => `${sel}:not([hidden]):not(.is-closing)`).join(', ');

const MOBILE_SWIPE_BLOCK_TARGET_SEL = [
  '.seg',
  '.qb-grip',
  '.queue-bar',
  '.att-rail',
  '.media-thumb',
  '.file-thumb',
  '.ask-dock',
  '.conv-search-bar',
  '.conv-search-list',
  '.quote-float-bar',
  '.quote-float-btn',
  '.rev-pop',
  '.preview-sel-bar',
  '.mm-tabs',
  '.rp-tab-list',
  '.token-heat-scroll',
  'input[type="range"]',
].join(', ');

function isVisibleFloatingNode(node) {
  if (!node || !node.isConnected) return false;
  if (node.hidden || node.classList?.contains('is-closing')) return false;
  if (node.closest?.('[hidden]')) return false;
  let display = '';
  try {
    const cs = getComputedStyle(node);
    display = cs.display || '';
    if (display === 'none' || cs.visibility === 'hidden') return false;
  } catch { /* ignore */ }
  if (display !== 'contents' && typeof node.getClientRects === 'function') {
    return node.getClientRects().length > 0;
  }
  return true;
}

function hasVisibleMatchingOverlay(root, selector) {
  if (!root || typeof root.querySelectorAll !== 'function') return false;
  for (const node of root.querySelectorAll(selector)) {
    if (isVisibleFloatingNode(node)) return true;
  }
  return false;
}

function isVisibleOverlayEl(id) {
  return isVisibleFloatingNode($(id));
}

function hasBlockingSidebarOverlay() {
  if (isVisibleOverlayEl('settings')) return true;
  if (typeof isGeminiModalOpen === 'function' && isGeminiModalOpen()) return true;
  if (typeof isFlowModalOpen === 'function' && isFlowModalOpen()) return true;
  if (typeof isFilePickerModalOpen === 'function' && isFilePickerModalOpen()) return true;
  if (typeof isDocPreviewOpen === 'function' && isDocPreviewOpen()) return true;
  if (typeof isRightCenterModalOpen === 'function' && isRightCenterModalOpen()) return true;
  if (window.AgyOffice?.isOpen?.()) return true;
  if (isVisibleOverlayEl('worktreeModal')) return true;
  if (typeof lightboxState !== 'undefined' && lightboxState) return true;
  if (isVisibleOverlayEl('usagePopover')) return true;
  if (isVisibleOverlayEl('ideasPopover')) return true;
  if (isVisibleOverlayEl('promptsPopover')) return true;
  if (isVisibleOverlayEl('acctPopover')) return true;
  if (isVisibleOverlayEl('bgAgentsPopover')) return true;
  if (isVisibleOverlayEl('ctxPopover')) return true;
  if (isVisibleOverlayEl('slash')) return true;
  if (isVisibleOverlayEl('convSearchList')) return true;
  if (hasVisibleMatchingOverlay(document, SIDEBAR_FLOATING_OVERLAY_SEL)) return true;
  return false;
}

document.addEventListener('pointermove', (e) => {
  if (isMobile()) return;
  const app = $('app');
  if (!app) return;
  const modalOpen = hasBlockingSidebarOverlay()
    || Boolean(window.AgyTouch?.isExclusiveGestureActive?.())
    || document.documentElement.classList.contains('is-composer-opacity-dragging')
    || document.body.classList.contains('is-media-dragging');
  const inConvToc = isPointerInsideConvToc(e);

  if (UI.sidebarAutoHide !== false) {
    const leftOpenW = getLeftPeekOpenTriggerW();
    if (!inConvToc && e.clientX > leftOpenW) sidePeekSuppressedUntilLeave = false;

    if (app.classList.contains('collapsed')) {
      if (!app.classList.contains('side-peek')) {
        if (!inConvToc && e.clientX <= leftOpenW && !modalOpen && e.buttons === 0 && !sidePeekSuppressedUntilLeave) {
          openSidePeek();
        }
      } else if (!isSidePeekPinnedByInteraction()) {
        const sideEl = $('side');
        const resizerEl = $('sideResizer');
        const t = e.target;
        const insideLeft = (sideEl && sideEl.contains(t)) || t === resizerEl;
        if (e.clientX > getLeftPeekLeaveLimitX() && !insideLeft) {
          closeSidePeekWithAnim();
        }
      }
    }
  }

  const rp = $('rightPanel');
  if (rp) {
    const rightOpenW = getRightPeekOpenTriggerW();
    const inRightX = e.clientX >= window.innerWidth - rightOpenW;
    if (!inRightX) rightPeekSuppressedUntilLeave = false;

    if (rp.hidden || rp.classList.contains('is-closing')) {
      if (!inConvToc && inRightX && !modalOpen && e.buttons === 0 && !rightPeekSuppressedUntilLeave) {
        openRightPeek();
      }
    } else if (rightPeekActive && !isRightPeekPinnedByInteraction()) {
      const t = e.target;
      const insideRight = rp.contains(t) || t === $('rightResizer');
      if (e.clientX < getRightPeekLeaveLimitX() && !insideRight) {
        closeRightPanel();
      }
    }
  }
}, { passive: true });
document.addEventListener('mouseleave', (e) => {
  const x = Number(e?.clientX);
  const y = Number(e?.clientY);
  const inY = isWithinViewportY(y);
  if (UI.sidebarAutoHide !== false && $('app')?.classList.contains('side-peek') && !isSidePeekPinnedByInteraction()) {
    // 指针紧贴屏幕最左侧边界离开视口时保持展开，不误关重开；从其他方向离开视口才收起
    const stayLeftEdge = Number.isFinite(x) && x <= getLeftPeekLeaveLimitX() && inY;
    if (!stayLeftEdge) closeSidePeekWithAnim();
  }
  if (rightPeekActive && !isRightPeekPinnedByInteraction()) {
    const stayRightEdge = Number.isFinite(x) && x >= getRightPeekLeaveLimitX() && inY;
    if (!stayRightEdge) closeRightPanel();
  }
});
window.addEventListener('blur', () => {
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'IFRAME') return;
  if (UI.sidebarAutoHide !== false && $('app')?.classList.contains('side-peek') && !isSidePeekPinnedByInteraction()) {
    closeSidePeekWithAnim();
  }
  if (rightPeekActive && !isRightPeekPinnedByInteraction()) {
    closeRightPanel();
  }
});
let mobileResizeSuppressClickUntil = 0;

$('sideBackdrop').addEventListener('click', () => {
  if (Date.now() < mobileResizeSuppressClickUntil || window.__agyMobilePanelResizing) return;
  closeMobileDrawer();
  if (isMobile()) closeRightPanel();
});

(() => {
  let sx = 0;
  let sy = 0;
  let st = 0;
  let startEpoch = 0;
  let tracking = false;
  const HORIZ_SCROLL_HINT_SEL = 'pre, table, .tbl-wrap, .md-table-wrap, .rp-tab-list, .token-heat-scroll, .att-rail, .qb-list, .mm-tabs, .set-tabs';
  const HORIZ_SCROLL_IGNORE_SEL = '#scroll, .scroll, .thread, .chat-col, .main, #app';
  const canScrollX = (node) => {
    let cur = node && node.nodeType === 1 ? node : node?.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const tag = cur.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || cur.isContentEditable) return true;
      if (!cur.matches?.(HORIZ_SCROLL_IGNORE_SEL)) {
        // 只有“确实能横向滚一段”才算拦截。原来用 +4px：真机上字体/亚像素差异很容易
        // 让 scrollWidth 比 clientWidth 大几个像素，整块区域的手势就被判成滚动而失效。
        const minOverflow = cur.matches?.(HORIZ_SCROLL_HINT_SEL) ? 8 : 24;
        if (cur.scrollWidth - cur.clientWidth >= minOverflow) {
          const ovx = getComputedStyle(cur).overflowX;
          if (ovx === 'auto' || ovx === 'scroll') return true;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  };
  const isMobileSwipeBlockedNow = (target) => {
    if (window.AgyTouch?.isExclusiveGestureActive?.()) return true;
    if (window.AgyTouch?.isNativePassthrough?.()) return true;
    if (window.__agyMobilePanelResizing || window.__agyMobileMenuSliding) return true;
    if (document.documentElement.classList.contains('is-composer-opacity-dragging')) return true;
    if (document.body.classList.contains('is-media-dragging')) return true;
    if (hasBlockingSidebarOverlay()) return true;
    const el = target && target.nodeType === 1 ? target : target?.parentElement;
    if (el && el.closest(MOBILE_SWIPE_BLOCK_TARGET_SEL)) return true;
    return false;
  };
  const SWIPE_MIN_DX = 36;
  const SWIPE_RATIO = 1.15;
  const swipeHit = (dx, dy, dt) => {
    if (Math.abs(dx) < SWIPE_MIN_DX) return false;
    if (Math.abs(dx) <= Math.abs(dy) * SWIPE_RATIO) return false;
    if (dt > 900 && Math.abs(dx) < 64) return false;
    return true;
  };
  const applySwipe = (dx) => {
    const app = $('app');
    const rp = $('rightPanel');
    const leftOpen = Boolean(app?.classList.contains('mobile-open'));
    const rightOpen = Boolean(rp && !rp.hidden && !rp.classList.contains('is-closing'));
    if (leftOpen) {
      if (dx < 0) closeMobileDrawer();
    } else if (rightOpen) {
      if (dx > 0) closeRightPanel();
    } else if (dx > 0) {
      clearSidePeekImmediate();
      openMobileDrawer();
    } else {
      openRightPanel();
    }
  };
  document.addEventListener('selectionchange', () => {
    if (!tracking) return;
    try {
      const sel = window.getSelection?.();
      if (sel && String(sel.toString() || '').trim()) tracking = false;
    } catch { /* ignore */ }
  });
  const canFinishSwipe = (e) => {
    if (!tracking || !isMobile()) return false;
    const curEpoch = window.AgyTouch?.getGestureEpoch?.() || 0;
    if (curEpoch !== startEpoch) return false;
    if (isMobileSwipeBlockedNow(e?.target)) return false;
    return true;
  };
  const SYS_EDGE_DEADZONE_PX = 24;
  document.addEventListener('touchstart', (e) => {
    tracking = false;
    if (!isMobile() || e.touches.length !== 1) return;
    if (isMobileSwipeBlockedNow(e.target)) return;
    if (canScrollX(e.target)) return;
    const t = e.touches[0];
    if (t.clientX < SYS_EDGE_DEADZONE_PX || t.clientX > window.innerWidth - SYS_EDGE_DEADZONE_PX) return;
    sx = t.clientX;
    sy = t.clientY;
    st = Date.now();
    startEpoch = window.AgyTouch?.getGestureEpoch?.() || 0;
    tracking = true;
  }, { passive: true });
  document.addEventListener('touchcancel', () => {
    tracking = false;
  }, { passive: true });
  document.addEventListener('touchend', (e) => {
    const ok = canFinishSwipe(e);
    tracking = false;
    if (!ok) return;
    const t = e.changedTouches?.[0];
    if (!t) return;
    const dx = t.clientX - sx;
    const dy = t.clientY - sy;
    const dt = Date.now() - st;
    if (!swipeHit(dx, dy, dt)) return;
    applySwipe(dx);
  }, { passive: true });
})();

/* ── Mobile long-press blank area (or backdrop) to drag-resize left/right drawers ── */
(() => {
  const HOLD_MS = 340;
  const MOVE_CANCEL_PX = 10;
  const NATIVE_HANDOFF_MS = 2000;
  const IDLE_JITTER_PX = 6;
  const LEFT_BLOCK_SEL = 'button, a, input, textarea, select, label, [contenteditable="true"], .session, .pin-card, .proj-hd, .acct-popover, .acct-ava-trigger, .acct-plan-chip, .side-split-resizer';
  const RIGHT_BLOCK_SEL = 'button, a, input, textarea, select, label, [contenteditable="true"], iframe, video, canvas, .rp-tab-pill, .rp-file-item, .sw-member-row, .sub-row, .quota-card, .token-heat-cell, .md, .rp-file-md, .rp-file-bar, .rp-file-body, .rp-btw-body, pre, code';

  let holdTimer = null;
  let idleTimer = null;
  let activeSide = ''; // 'left' | 'right' | ''
  let pendingSide = '';
  let startX = 0;
  let startY = 0;
  let lastTouchX = 0;
  let lastTouchY = 0;
  let idleAnchorX = 0;
  let idleAnchorY = 0;
  let startTarget = null;
  let startW = 0;
  let lastW = 0;
  let hasResized = false;
  let handedOff = false;
  let releaseHoldGuard = null;
  let releaseResizeExclusive = null;
  let hudEl = null;

  const ensureHud = () => {
    if (hudEl && hudEl.isConnected) return hudEl;
    hudEl = document.createElement('div');
    hudEl.className = 'mobile-resize-hud';
    hudEl.hidden = true;
    document.body.appendChild(hudEl);
    return hudEl;
  };

  const updateHud = (sideKind, widthPx) => {
    const hud = ensureHud();
    cancelAnimatedClose(hud);
    const vw = Math.max(320, window.innerWidth || 390);
    const pct = Math.round((widthPx / vw) * 100);
    hud.textContent = `${sideKind === 'left' ? '左侧栏' : '右侧面板'} ${widthPx}px (${pct}%) · 左右滑动调节`;
    hud.hidden = false;
  };

  const getOpenMobileSide = () => {
    const app = $('app');
    const rp = $('rightPanel');
    if (app?.classList.contains('mobile-open')) return 'left';
    if (app?.classList.contains('mobile-right-open') || (rp && !rp.hidden && !rp.classList.contains('is-closing'))) return 'right';
    return '';
  };

  const isEligibleBlankTarget = (target, sideKind) => {
    if (!target || target.nodeType !== 1) return false;
    if (target.id === 'sideBackdrop' || target.classList.contains('side-backdrop')) return true;
    if (sideKind === 'left') {
      const side = $('side');
      if (!side || !side.contains(target)) return false;
      return !target.closest(LEFT_BLOCK_SEL);
    }
    if (sideKind === 'right') {
      const rp = $('rightPanel');
      if (!rp || !rp.contains(target)) return false;
      return !target.closest(RIGHT_BLOCK_SEL);
    }
    return false;
  };

  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const releaseGuardNow = () => {
    if (releaseHoldGuard) {
      releaseHoldGuard();
      releaseHoldGuard = null;
    }
  };

  const clearHold = () => {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    clearIdle();
    pendingSide = '';
    if (!activeSide) releaseGuardNow();
  };

  const armIdleHandoff = () => {
    clearIdle();
    if (!activeSide) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!activeSide) return;
      const hx = lastTouchX;
      const hy = lastTouchY;
      const orig = startTarget;
      const shouldCommit = hasResized;
      handedOff = true;
      endResize(shouldCommit, { forNativeHandoff: true });
      if (window.AgyTouch && typeof window.AgyTouch.handoffToNativeSelection === 'function') {
        window.AgyTouch.handoffToNativeSelection(hx, hy, orig);
      }
    }, NATIVE_HANDOFF_MS);
  };

  const endResize = (commit, { forNativeHandoff = false } = {}) => {
    clearIdle();
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    pendingSide = '';
    if (!activeSide) {
      releaseGuardNow();
      return;
    }
    const finishedSide = activeSide;
    activeSide = '';
    window.__agyMobilePanelResizing = false;
    if (releaseResizeExclusive) {
      releaseResizeExclusive(260);
      releaseResizeExclusive = null;
    }
    $('side')?.classList.remove('is-mobile-resizing');
    $('rightPanel')?.classList.remove('is-mobile-resizing');
    if (hudEl && !hudEl.hidden) animateOutAndHide(hudEl, 135);
    releaseGuardNow();
    if (forNativeHandoff) {
      mobileResizeSuppressClickUntil = 0;
      window.AgyTouch?.clearContextMenuSuppression?.();
    } else {
      mobileResizeSuppressClickUntil = Date.now() + 380;
    }
    if (commit && lastW > 0) {
      if (finishedSide === 'left') {
        UI.mobileSidebarWidth = lastW;
        if (typeof applyMobileSidebarWidth === 'function') applyMobileSidebarWidth(lastW);
        if (typeof syncAcctPopoverSize === 'function') syncAcctPopoverSize();
      } else {
        UI.mobileRightWidth = lastW;
        if (typeof applyMobileRightWidth === 'function') applyMobileRightWidth(lastW);
      }
      saveUI();
    }
    lastW = 0;
    hasResized = false;
  };

  document.addEventListener('touchstart', (e) => {
    clearHold();
    handedOff = false;
    if (!isMobile() || e.touches.length !== 1) return;
    if (window.AgyTouch?.isNativePassthrough?.()) return;
    if (hasBlockingSidebarOverlay()) return;
    const sideKind = getOpenMobileSide();
    if (!sideKind) return;
    if (!isEligibleBlankTarget(e.target, sideKind)) return;
    const panel = sideKind === 'left' ? $('side') : $('rightPanel');
    if (!panel) return;
    const t = e.touches[0];
    pendingSide = sideKind;
    startX = t.clientX;
    startY = t.clientY;
    lastTouchX = t.clientX;
    lastTouchY = t.clientY;
    idleAnchorX = t.clientX;
    idleAnchorY = t.clientY;
    startTarget = e.target && e.target.nodeType === 1 ? e.target : null;
    startW = Math.round(panel.getBoundingClientRect().width) || Math.max(108, Math.round((window.innerWidth || 390) / 3));
    lastW = startW;
    hasResized = false;
    releaseHoldGuard = window.AgyTouch?.acquireGuard ? window.AgyTouch.acquireGuard() : null;
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (!pendingSide || !isMobile() || getOpenMobileSide() !== pendingSide || window.AgyTouch?.isNativePassthrough?.()) {
        pendingSide = '';
        releaseGuardNow();
        return;
      }
      activeSide = pendingSide;
      pendingSide = '';
      window.__agyMobilePanelResizing = true;
      if (!releaseResizeExclusive && window.AgyTouch?.claimExclusiveGesture) {
        releaseResizeExclusive = window.AgyTouch.claimExclusiveGesture();
      }
      panel.classList.add('is-mobile-resizing');
      updateHud(activeSide, startW);
      armIdleHandoff();
      try { navigator.vibrate?.(12); } catch { /* ignore */ }
    }, HOLD_MS);
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (handedOff || !e.touches.length) return;
    const t = e.touches[0];
    lastTouchX = t.clientX;
    lastTouchY = t.clientY;
    if (pendingSide && !activeSide) {
      const dist = Math.hypot(t.clientX - startX, t.clientY - startY);
      if (dist > MOVE_CANCEL_PX) clearHold();
      return;
    }
    if (!activeSide) return;
    if (e.cancelable) e.preventDefault();
    if (Math.hypot(t.clientX - idleAnchorX, t.clientY - idleAnchorY) >= IDLE_JITTER_PX) {
      idleAnchorX = t.clientX;
      idleAnchorY = t.clientY;
      armIdleHandoff();
    }
    const dx = t.clientX - startX;
    if (Math.abs(dx) >= 4) hasResized = true;
    if (activeSide === 'left') {
      lastW = typeof applyMobileSidebarWidth === 'function'
        ? applyMobileSidebarWidth(startW + dx)
        : Math.max(108, Math.min(Math.round(window.innerWidth * 0.94), Math.round(startW + dx)));
      if (typeof syncAcctPopoverSize === 'function') syncAcctPopoverSize();
    } else {
      lastW = typeof applyMobileRightWidth === 'function'
        ? applyMobileRightWidth(startW - dx)
        : Math.max(108, Math.min(Math.round(window.innerWidth * 0.94), Math.round(startW - dx)));
    }
    updateHud(activeSide, lastW);
  }, { passive: false });

  document.addEventListener('touchend', () => {
    if (handedOff) { handedOff = false; return; }
    if (activeSide) endResize(hasResized);
    else clearHold();
  }, { passive: true });

  document.addEventListener('touchcancel', () => {
    if (handedOff) { handedOff = false; return; }
    if (activeSide) endResize(false);
    else clearHold();
  }, { passive: true });

  document.addEventListener('contextmenu', (e) => {
    if (window.AgyTouch?.isNativePassthrough?.()) return;
    if (window.__agyMobilePanelResizing || Date.now() < mobileResizeSuppressClickUntil) {
      e.preventDefault();
    }
  });

  window.addEventListener('resize', () => {
    if (!isMobile()) {
      if (activeSide) endResize(false);
      return;
    }
    if (UI.mobileSidebarWidth && typeof applyMobileSidebarWidth === 'function') applyMobileSidebarWidth(UI.mobileSidebarWidth);
    if (UI.mobileRightWidth && typeof applyMobileRightWidth === 'function') applyMobileRightWidth(UI.mobileRightWidth);
  });
})();

function closeRightPanel(opts = {}) {
  window.AgyOverlayHistory?.remove?.('mobileRightPanel', { fromPopState: Boolean(opts?.fromPopState) });
  if (typeof window.__agyHidePreviewSelectionBar === 'function') window.__agyHidePreviewSelectionBar();
  const rp = $('rightPanel');
  const app = $('app');
  if (opts && opts.manual) {
    rightPeekSuppressedUntilLeave = true;
    if ((S.busy || (typeof hasRunningBgSubagents === 'function' && hasRunningBgSubagents()) || (typeof isBrowserTaskActive === 'function' && isBrowserTaskActive()) || S.browserActiveInTurn)
      && (S.rightTab === 'browser' || S.browserPanelAutoOpened || S.browserAutoOpenedTab)) {
      S.browserAutoOpenSuppressedInTurn = true;
    }
    S.browserPanelAutoOpened = false;
    S.browserAutoOpenedTab = false;
    S.browserPrevTabId = null;
    if (typeof cancelBrowserPanelAutoClose === 'function') cancelBrowserPanelAutoClose();
  }
  if (!rp || rp.hidden) {
    rightPeekActive = false;
    rightAutoPinnedFromPeek = false;
    rightAutoPinReturnMode = 'peek';
    app?.classList.remove('right-peek', 'mobile-right-open');
    saveRightPanelState();
    return;
  }
  const wasPeek = rightPeekActive;
  const wasMobileRight = Boolean(app?.classList.contains('mobile-right-open'));
  rightPeekActive = false;
  rightAutoPinnedFromPeek = false;
  rightAutoPinReturnMode = 'peek';
  app?.classList.remove('mobile-right-open');
  if (wasMobileRight) app?.classList.add('mobile-right-closing');
  for (const [, node] of S.subagentNodes) node.classList.remove('active');
  animateOutAndHide(rp, 170, () => {
    if (!rightPeekActive) app?.classList.remove('right-peek', 'mobile-right-closing');
    if (typeof browserLiveState !== 'undefined') browserLiveState.manualActive = false;
    stopBrowserLiveStream();
    syncRightPanelIcon();
    if (!wasPeek || opts?.manual) saveRightPanelState();
  });
  if (!wasPeek || opts?.manual) {
    try {
      const prev = readJson(RIGHT_PANEL_STATE_KEY);
      if (prev && prev.open) localStorage.setItem(RIGHT_PANEL_STATE_KEY, JSON.stringify({ ...prev, open: false }));
    } catch { /* ignore */ }
  }
}
if ($('bgAgentsBtn')) {
  $('bgAgentsBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    S.bgAgentsPopOpen = !S.bgAgentsPopOpen;
    if (S.bgAgentsPopOpen) {
      closeUsagePopover();
      window.AgyIdeas?.closePopover?.();
      if (S.stepsExpanded) {
        if (typeof closeStepsDock === 'function') closeStepsDock();
        else { S.stepsExpanded = false; renderStepsDock(); }
      }
    }
    $('bgAgentsBtn').setAttribute('aria-expanded', S.bgAgentsPopOpen ? 'true' : 'false');
    renderBgAgentsBar();
    if (S.bgAgentsPopOpen) {
      clampBarPopoverPosition($('bgAgentsPopover'));
      requestAnimationFrame(() => clampBarPopoverPosition($('bgAgentsPopover')));
    }
  });
  document.addEventListener('click', (e) => {
    if (e.target && e.target.closest?.('.agy-pop-ctx-menu')) return;
    const bar = $('bgAgentsBar');
    if (bar && !e.composedPath().includes(bar)) {
      if (S.bgAgentsPopOpen && !window.AgyResizable?.isPinned?.($('bgAgentsPopover'))) {
        S.bgAgentsPopOpen = false;
        $('bgAgentsBtn')?.setAttribute('aria-expanded', 'false');
        renderBgAgentsBar();
      }
      if (S.stepsExpanded) {
        if (typeof closeStepsDock === 'function') closeStepsDock();
        else { S.stepsExpanded = false; renderStepsDock(); }
      }
    }
  });
}

/* ── sidebar resizer (Kimi Code 1:1) ── */
if ($('sideResizer')) {
  const resizer = $('sideResizer');
  resizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || isMobile()) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = $('side') ? $('side').getBoundingClientRect().width : (Number(UI.sidebarWidth) || 256);
    resizer.classList.add('dragging');
    const onMove = (mv) => {
      const nextW = clampSidebarWidth(startW + (mv.clientX - startX));
      UI.sidebarWidth = nextW;
      applySidebarWidth(nextW);
    };
    const onUp = (up) => {
      resizer.classList.remove('dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      saveUI();
      if ($('app')?.classList.contains('side-peek') && !isSidePeekPinnedByInteraction() && up && Number.isFinite(up.clientX)) {
        if (up.clientX > getLeftPeekLeaveLimitX()) closeSidePeekWithAnim();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  resizer.addEventListener('dblclick', () => {
    UI.sidebarWidth = 256;
    applySidebarWidth(256);
    saveUI();
  });
}

if ($('sideSplitResizer')) {
  const splitResizer = $('sideSplitResizer');
  splitResizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const pinnedList = $('pinnedList');
    if (!pinnedList || $('pinnedWrap')?.hidden) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = pinnedList.getBoundingClientRect().height;
    splitResizer.classList.add('dragging');
    $('side')?.classList.add('is-resizing-split');
    const onMove = (mv) => {
      const { minH, maxH } = getPinnedListHeightBounds();
      const nextH = Math.max(minH, Math.min(maxH, Math.round(startH + (mv.clientY - startY))));
      UI.pinnedHeight = nextH;
      applyPinnedHeight(nextH);
    };
    const onUp = () => {
      splitResizer.classList.remove('dragging');
      $('side')?.classList.remove('is-resizing-split');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      saveUI();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  splitResizer.addEventListener('dblclick', () => {
    UI.pinnedHeight = null;
    applyPinnedHeight(null);
    saveUI();
  });
  window.addEventListener('resize', () => {
    if (UI.pinnedHeight) applyPinnedHeight(UI.pinnedHeight);
  });
}

if ($('rightResizer')) {
  const resizer = $('rightResizer');
  resizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || isMobile()) return;
    e.preventDefault();
    const startX = e.clientX;
    const panel = $('rightPanel');
    const startW = panel ? panel.getBoundingClientRect().width : (Number(UI.rightWidth) || 380);
    resizer.classList.add('dragging');
    const onMove = (mv) => {
      const maxW = getRightPanelMaxW();
      const minW = getRightPanelMinW();
      const nextW = Math.max(minW, Math.min(maxW, Math.round(startW - (mv.clientX - startX))));
      UI.rightWidth = nextW;
      applyRightWidth(nextW);
    };
    const onUp = (up) => {
      resizer.classList.remove('dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      saveUI();
      if (rightPeekActive && !isRightPeekPinnedByInteraction() && up && Number.isFinite(up.clientX)) {
        if (up.clientX < getRightPeekLeaveLimitX()) closeRightPanel();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  resizer.addEventListener('dblclick', () => {
    const defW = getDefaultRightPanelW();
    UI.rightWidth = defW;
    applyRightWidth(defW);
    saveUI();
  });
  window.addEventListener('resize', () => {
    if (!isMobile()) applyRightWidth(UI.rightWidth);
  });
}

(() => {
  let wasMobileViewport = isMobile();
  window.addEventListener('resize', () => {
    const mobileNow = isMobile();
    const app = $('app');
    if (!mobileNow && (wasMobileViewport || app?.classList.contains('mobile-open') || app?.classList.contains('mobile-right-open'))) {
      if (app) app.classList.remove('mobile-open', 'mobile-right-open');
      if (typeof applySidebarAutoHide === 'function') applySidebarAutoHide();
      if (typeof syncRightPanelIcon === 'function') syncRightPanelIcon();
    }
    wasMobileViewport = mobileNow;
  });

  // Wire universal 8-way (4 edges + 4 corners) drag-resize & double-click reset for all large modals & composer-bar popovers
  const R = window.AgyResizable;
  if (R && typeof R.attach === 'function') {
    const modalSpecs = [
      ['#geminiModal .gemini-modal-dialog', 'geminiModal', 460, 340],
      ['#flowModal .flow-modal-dialog', 'flowModal', 460, 340],
      ['#settings .set-wrap', 'settingsModal', 540, 380],
      ['#docPreviewModal .docprev-shell', 'docPreviewModal', 440, 320],
      ['#worktreeModal .wt-modal-shell', 'worktreeModal', 480, 320],
    ];
    for (const [sel, key, minW, minH] of modalSpecs) {
      const el = document.querySelector(sel);
      if (el) R.attach(el, { key, mode: 'centered-modal', minW, minH });
    }

    const barAnchorLeft = () => {
      const bar = $('bgAgentsBar');
      return bar ? bar.getBoundingClientRect().left : 12;
    };
    const syncBarPopoverFlags = (el, { w }) => {
      if (!el || !w) return;
      el.classList.toggle('is-narrow', w < 460);
      el.classList.toggle('is-compact', w < 340);
    };
    const onBarReset = () => {
      if (typeof syncBarPopoversGeometry === 'function') syncBarPopoversGeometry();
    };
    for (const [id, key, minW, minH, extra] of [
      ['usagePopover', 'usagePopover', 260, 200, {
        draggable: true,
        contextMenu: true,
        onClose: () => { if (typeof closeUsagePopover === 'function') closeUsagePopover(); },
        onRefresh: () => {
          if (typeof refreshQuota === 'function') refreshQuota(true);
        },
      }],
      ['bgAgentsPopover', 'bgAgentsPopover', 280, 180, {
        draggable: true,
        contextMenu: true,
        onClose: () => {
          S.bgAgentsPopOpen = false;
          $('bgAgentsBtn')?.setAttribute('aria-expanded', 'false');
          if (typeof renderBgAgentsBar === 'function') renderBgAgentsBar();
        },
        onRefresh: async () => {
          if (S.sid && typeof syncActiveSessionSnapshot === 'function') {
            await syncActiveSessionSnapshot(S.sid).catch(() => {});
          }
          if (typeof renderBgAgentsBar === 'function') renderBgAgentsBar();
        },
      }],
      ['ideasPopover', 'ideasPopover', 260, 180, {
        draggable: true,
        contextMenu: true,
        contextMenuIgnoreSelector: '.ideas-row',
        getContextMenuExtraItems: () => window.AgyIdeas?.getPopoverBlankMenuEntries?.() || [],
        onClose: () => window.AgyIdeas?.closePopover?.(),
        onRefresh: () => {
          window.AgyIdeas?.refresh?.(true);
        },
      }],
    ]) {
      const el = $(id);
      if (el) {
        R.attach(el, {
          key,
          mode: 'bar-popover',
          minW,
          minH,
          ...(extra || {}),
          getDefaultAnchorLeft: barAnchorLeft,
          onResize: syncBarPopoverFlags,
          onReset: onBarReset,
        });
      }
    }

    const ctxPop = $('ctxPopover');
    if (ctxPop) {
      R.attach(ctxPop, {
        key: 'ctxPopover',
        mode: 'bar-popover',
        minW: 240,
        minH: 170,
        defaultBottomPx: 9,
        draggable: true,
        contextMenu: true,
        onClose: () => { if (typeof closeCtxPopover === 'function') closeCtxPopover(); },
        onRefresh: async () => {
          if (typeof invalidateCtxPrewarmCache === 'function') invalidateCtxPrewarmCache();
          if (typeof loadCtxPopoverData === 'function') {
            await loadCtxPopoverData({ preferCache: false }).catch(() => {});
          }
        },
        getDefaultAnchorLeft: () => $('bgAgentsBar')?.getBoundingClientRect().left || $('composer')?.getBoundingClientRect().left || 12,
        onResize: (el, { w }) => { if (w) el.classList.toggle('is-compact', w < 280); },
        onReset: () => { if (typeof syncCtxPopoverGeometry === 'function') syncCtxPopoverGeometry(); },
      });
    }
  }
})();

if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'sideTempPinned', { get: () => sideTempPinned, set: (v) => { sideTempPinned = Boolean(v); syncSidePinBtn(); }, configurable: true });
  Object.defineProperty(window, 'rightPeekActive', { get: () => rightPeekActive, set: (v) => { rightPeekActive = v; }, configurable: true });
  Object.defineProperty(window, 'rightAutoPinnedFromPeek', { get: () => rightAutoPinnedFromPeek, set: (v) => { rightAutoPinnedFromPeek = v; }, configurable: true });
  Object.defineProperty(window, 'rightAutoPinReturnMode', { get: () => rightAutoPinReturnMode, set: (v) => { rightAutoPinReturnMode = v; }, configurable: true });
  Object.assign(window, { isMobile, closeMobileDrawer, scheduleRightDrawerPrewarm, syncSidePinBtn, setSidebarTempPin, toggleSidebarTempPin, isRightPanelPinned, syncRightPinBtn, clearSidePeekImmediate, toggleSidebar, closeRightPanel });
}
