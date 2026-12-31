'use strict';

/* ── Gateway Force Restart, Global Shortcuts & Side-Blank Wheel Switcher ── */
let _gatewayRestartPending = false;
let _gatewayRestartAttempt = 0;
let _gatewayRestartTimer = 0;
let _gatewayRestartPrevBootId = '';
const RESTART_DONE_KEY = 'agy.justRestarted.v1';

function syncGatewayRestartUI(state, detail = '') {
  const btns = document.querySelectorAll('[data-restart-btn="1"]');
  const notes = document.querySelectorAll('[data-restart-status="1"]');
  for (const b of btns) {
    b.disabled = state === 'pending' || state === 'reloading';
    b.textContent = state === 'pending'
      ? '正在强制重启…'
      : (state === 'reloading' ? '已重启，刷新中…' : '强制重启');
  }
  for (const n of notes) {
    n.hidden = !detail;
    n.textContent = detail;
    n.classList.remove('ok', 'warn', 'err');
    if (state === 'ok' || state === 'reloading') n.classList.add('ok');
    else if (state === 'err') n.classList.add('err');
    else if (state === 'pending') n.classList.add('warn');
  }
}

function hardReloadPage() {
  try {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 3000) : null;
    fetch(location.href, {
      cache: 'reload',
      credentials: 'same-origin',
      ...(ctrl ? { signal: ctrl.signal } : {}),
    })
      .catch(() => {})
      .finally(() => {
        if (timer) clearTimeout(timer);
        location.reload();
      });
  } catch {
    location.reload();
  }
}

async function probeGatewayHealth(timeoutMs = 3500) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`/health?_r=${Date.now()}`, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (!res.ok) return { reachable: false, ok: false, data: null };
    const data = await res.json().catch(() => null);
    return { reachable: true, ok: Boolean(data?.ok), data };
  } catch {
    return { reachable: false, ok: false, data: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function finishGatewayRestart(pid = null) {
  if (!_gatewayRestartPending) return;
  _gatewayRestartPending = false;
  _gatewayRestartAttempt += 1;
  if (_gatewayRestartTimer) {
    clearTimeout(_gatewayRestartTimer);
    _gatewayRestartTimer = 0;
  }
  try {
    sessionStorage.setItem(RESTART_DONE_KEY, JSON.stringify({ at: Date.now(), pid: pid || null }));
  } catch { /* ignore */ }
  syncGatewayRestartUI('reloading', '强制重启完成，正在强制刷新页面…');
  setTimeout(() => hardReloadPage(), 650);
}

function notifyGatewayBootChanged(newBootId) {
  const nextId = String(newBootId || '').trim();
  if (!nextId) return;
  if (!_gatewayRestartPending) return;
  if (!_gatewayRestartPrevBootId || nextId !== _gatewayRestartPrevBootId) {
    finishGatewayRestart(null);
  }
}

async function triggerGatewayRestart() {
  if (_gatewayRestartPending) return;
  _gatewayRestartPending = true;
  const attemptId = ++_gatewayRestartAttempt;
  if (_gatewayRestartTimer) {
    clearTimeout(_gatewayRestartTimer);
    _gatewayRestartTimer = 0;
  }
  syncGatewayRestartUI('pending', '正在强制重启服务…');
  try {
    await Promise.race([
      Promise.resolve(window.__agyFlushClientPrefsPush?.({ keepalive: true })),
      new Promise((r) => setTimeout(r, 1200)),
    ]);
  } catch { /* 偏好同步失败或超时绝不阻塞强制重启 */ }
  let prevPid = S.health?.pid || null;
  let prevBootId = S.bootId || S.health?.bootId || null;
  let prevUptime = typeof S.health?.uptime === 'number' ? S.health.uptime : null;
  try {
    const pre = await probeGatewayHealth(2500);
    if (pre.ok && pre.data) {
      if (pre.data.pid) prevPid = pre.data.pid;
      if (pre.data.bootId) prevBootId = pre.data.bootId;
      if (typeof pre.data.uptime === 'number') prevUptime = pre.data.uptime;
    }
  } catch { /* ignore */ }
  _gatewayRestartPrevBootId = String(prevBootId || '');
  toast('正在强制重启服务…', { sticky: true });
  let restartRes = null;
  let restartPostFailed = null;
  try {
    restartRes = await api('/api/admin/restart', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      body: JSON.stringify({}),
    });
    if (restartRes?.pid && !prevPid) prevPid = restartRes.pid;
    if (restartRes?.simulated) {
      _gatewayRestartPending = false;
      syncGatewayRestartUI('ok', '模拟强制重启完成');
      toast('测试隔离模式：已模拟强制重启', { duration: 3000, tone: 'ok' });
      return;
    }
    if (restartRes && restartRes.ok === false) {
      throw new Error(restartRes.error || '服务端拒绝重启请求');
    }
  } catch (e) {
    restartPostFailed = e;
    // 网络断流/超时时服务端可能已经退出并正在重启：先交给下方健康轮询按 bootId/pid 变化判定，
    // 只有明确的 4xx/业务拒绝才立即报错返回。
    const status = Number(e?.status || 0);
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      _gatewayRestartPending = false;
      const msg = e?.message || '请稍后重试';
      syncGatewayRestartUI('err', `强制重启失败：${msg}`);
      toast(`强制重启失败：${msg}`, { duration: 4800, tone: 'err' });
      return;
    }
  }
  const startAt = Date.now();
  let sawDown = false;
  const poll = async () => {
    if (!_gatewayRestartPending || attemptId !== _gatewayRestartAttempt) return;
    const elapsed = Date.now() - startAt;
    if (elapsed > 45000) {
      _gatewayRestartPending = false;
      _gatewayRestartTimer = 0;
      syncGatewayRestartUI('err', '强制重启超时，服务未恢复');
      toast('强制重启超时，请检查进程或手动重启', { duration: 5200, tone: 'err' });
      return;
    }
    const probed = await probeGatewayHealth(3500);
    if (!_gatewayRestartPending || attemptId !== _gatewayRestartAttempt) return;
    if (probed.ok) {
      const data = probed.data || {};
      const pidChanged = Boolean(prevPid && data.pid && data.pid !== prevPid);
      const bootChanged = Boolean(prevBootId && data.bootId && data.bootId !== prevBootId);
      const uptimeReset = prevUptime !== null && typeof data.uptime === 'number' && data.uptime < prevUptime;
      if (pidChanged || bootChanged || uptimeReset || sawDown) {
        finishGatewayRestart(data.pid || null);
        return;
      }
      if (elapsed > 15000) {
        _gatewayRestartPending = false;
        _gatewayRestartTimer = 0;
        const why = restartPostFailed?.message || '服务进程未重新拉起';
        syncGatewayRestartUI('err', `强制重启未生效（${why}）`);
        toast(`重启未生效：${why}，请手动重启`, { duration: 4800, tone: 'err' });
        return;
      }
    } else {
      sawDown = true;
    }
    _gatewayRestartTimer = setTimeout(poll, 550);
  };
  _gatewayRestartTimer = setTimeout(poll, 600);
}
window.triggerGatewayRestart = triggerGatewayRestart;
window.__agyIsGatewayRestartPending = () => _gatewayRestartPending;
window.__agyNotifyGatewayBootChanged = notifyGatewayBootChanged;

function runShortcutAction(id) {
  playUiSound('shortcut');
  if (id === 'newSession') newSession().catch((e) => setStatus(e.message, true));
  else if (id === 'globalSearch') {
    if (typeof isGlobalSearchOpen === 'function' && isGlobalSearchOpen()) closeGlobalSearch();
    else if (typeof openGlobalSearch === 'function') openGlobalSearch();
  }
  else if (id === 'openSettings') {
    if (typeof isSettingsOpenOrOpening === 'function' ? isSettingsOpenOrOpening() : !$('settings').hidden) closeSettings();
    else openSettings();
  } else if (id === 'toggleSidebar') toggleSidebar();
  else if (id === 'toggleSidebarPin') {
    if (typeof toggleSidebarTempPin === 'function') toggleSidebarTempPin();
  }
  else if (id === 'toggleRightPanel') {
    S.browserPanelAutoOpened = false;
    cancelBrowserPanelAutoClose();
    const rp = $('rightPanel');
    if (rp && !rp.hidden && !rp.classList.contains('is-closing')) closeRightPanel({ manual: true });
    else openRightPanel(null, { peek: false, manualPin: true });
  }
  else if (id === 'toggleGemini') {
    if (window.AgyModules && !window.AgyModules.isEnabled('flow-browser')) return;
    toggleGeminiModal();
  }
  else if (id === 'toggleFlow') {
    if (window.AgyModules && !window.AgyModules.isEnabled('flow-browser')) return;
    toggleFlowModal();
  }
  else if (id === 'toggleUsage') {
    if (isGeminiModalOpen()) closeGeminiModal();
    if (typeof isFlowModalOpen === 'function' && isFlowModalOpen()) closeFlowModal();
    const pop = $('usagePopover');
    if (pop && !pop.hidden && !pop.classList.contains('is-closing')) closeUsagePopover();
    else {
      if (isCurrentComposerHidden()) toggleComposerHidden();
      openUsagePopover();
    }
  }
  else if (id === 'toggleIdeas') {
    if (window.AgyModules && !window.AgyModules.isEnabled('ideas')) return;
    if (isGeminiModalOpen()) closeGeminiModal();
    if (typeof isFlowModalOpen === 'function' && isFlowModalOpen()) closeFlowModal();
    window.AgyIdeas?.togglePopover?.();
  }
  else if (id === 'toggleTheme') {
    toggleThemeDirect();
  } else if (id === 'increaseComposerTransparency' || id === 'decreaseComposerTransparency') {
    const delta = id === 'increaseComposerTransparency' ? 0.05 : -0.05;
    const value = adjustComposerTransparency(delta);
    toast(`透光度 ${Math.round(value * 100)}%`, { duration: 1200 });
  } else if (id === 'toggleComposer') {
    if ($('settings') && !$('settings').hidden) return;
    toggleComposerHidden();
  } else if (id === 'manualCompact') {
    if ($('settings') && !$('settings').hidden) return;
    if (typeof triggerManualContextCompact === 'function') triggerManualContextCompact();
    else toast('上下文压缩功能尚未就绪');
  } else if (id === 'prevPinnedSession') {
    if (typeof switchPinnedSession === 'function') switchPinnedSession(-1);
  } else if (id === 'nextPinnedSession') {
    if (typeof switchPinnedSession === 'function') switchPinnedSession(1);
  } else if (id === 'restartGateway') {
    triggerGatewayRestart();
  }
}

document.addEventListener('beforeinput', (e) => {
  if (settingsCtrl && settingsCtrl.handleBeforeInputRecord?.(e)) return;
}, true);

document.addEventListener('pointerdown', (e) => {
  if (e.target?.closest?.('input, textarea, [contenteditable="true"]')) settingsCtrl?.clearPromptRecordGuard?.();
}, true);

document.addEventListener('keydown', (e) => {
  if (settingsCtrl && settingsCtrl.handleKeyRecord(e)) return;
}, true);

document.addEventListener('keydown', (e) => {
  if (typeof window.__agyPmQuickEditKeydown === 'function' && window.__agyPmQuickEditKeydown(e)) return;
  if (lightboxState) {
    if (e.key === 'Escape') { e.preventDefault(); lightboxState.close(); return; }
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = String(e.key || '').toLowerCase();
      if (k === 'z') {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) lightboxState.redo?.();
        else lightboxState.undo?.();
        return;
      }
      if (k === 'y' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        lightboxState.redo?.();
        return;
      }
    }
    if (e.target?.closest?.('input, textarea, [contenteditable="true"]')) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); lightboxState.step(-1); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); lightboxState.step(1); return; }
    if (e.key === '+' || e.key === '=') { e.preventDefault(); lightboxState.zoomIn?.(); return; }
    if (e.key === '-') { e.preventDefault(); lightboxState.zoomOut?.(); return; }
    if (e.key === '0') { e.preventDefault(); lightboxState.resetView?.(); return; }
  }
  if (activeAskCtrl && $('settings').hidden) {
    if (activeAskCtrl.handleKey(e)) return;
  }
  if (e.key === 'Escape') {
    if (typeof isFilePickerModalOpen === 'function' && isFilePickerModalOpen()) {
      e.preventDefault();
      closeFilePickerModal();
      return;
    }
    if (window.AgyIdeas?.isCaptureOpen?.()) {
      e.preventDefault();
      window.AgyIdeas.closeQuickCapture();
      return;
    }
    if (typeof isFlowModalOpen === 'function' && isFlowModalOpen()) {
      e.preventDefault();
      closeFlowModal();
      return;
    }
    if (isGeminiModalOpen()) { e.preventDefault(); closeGeminiModal(); return; }
    if (typeof isRightCenterModalOpen === 'function' && isRightCenterModalOpen()) { e.preventDefault(); closeRightCenterModal(); return; }
    if (isDocPreviewOpen()) { closeDocPreviewModal(); return; }
    if (!$('settings').hidden) {
      if (settingsCtrl?.handleEscape?.()) {
        e.preventDefault();
        return;
      }
      closeSettings();
    }
    if ($('settings').hidden && $('convSearchBar') && !$('convSearchBar').hidden) {
      e.preventDefault();
      closeSessionSearch();
      return;
    }
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('.ideas-row.is-editing')) {
      return;
    }
    closeUsagePopover();
    window.AgyIdeas?.closePopover?.();
    closeAcctPopover();
    closeCtxPopover();
    closeMenu();
    closeSessionMenu();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.shiftKey && String(e.key || '').toLowerCase() === 'f') {
    if (typeof openGlobalSearch === 'function') {
      e.preventDefault();
      e.stopPropagation();
      if (typeof isGlobalSearchOpen === 'function' && isGlobalSearchOpen()) closeGlobalSearch();
      else openGlobalSearch();
      return;
    }
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 'f') {
    if ($('settings') && !$('settings').hidden
      && !(typeof isDocPreviewOpen === 'function' && isDocPreviewOpen())
      && !(typeof isGeminiModalOpen === 'function' && isGeminiModalOpen())
      && !(typeof isFlowModalOpen === 'function' && isFlowModalOpen())
      && !lightboxState) {
      e.preventDefault();
      e.stopPropagation();
      settingsCtrl?.focusSearch?.();
      return;
    }
    const modalBlocking = ($('settings') && !$('settings').hidden)
      || (typeof isDocPreviewOpen === 'function' && isDocPreviewOpen())
      || (typeof isGeminiModalOpen === 'function' && isGeminiModalOpen())
      || (typeof isFlowModalOpen === 'function' && isFlowModalOpen())
      || Boolean(lightboxState);
    const inRightPanel = Boolean(e.target?.closest?.('#rightPanel'));
    const searchBar = $('convSearchBar');
    const searchAlreadyOpen = Boolean((typeof convSearch !== 'undefined' && convSearch.open) || (searchBar && !searchBar.hidden));
    const inSearchInput = e.target === $('convSearchInput');
    const canSearchSession = Boolean(S.sid && $('chatCol') && !$('chatCol').classList.contains('is-empty'));
    if (!modalBlocking && !inRightPanel && (searchAlreadyOpen || inSearchInput) && typeof closeSessionSearch === 'function') {
      // 第二次按 Ctrl+F 交还给浏览器原生搜索，同时自动关闭站内搜索栏避免双框叠加
      closeSessionSearch();
      return;
    }
    if (!modalBlocking && !inRightPanel && !searchAlreadyOpen && !inSearchInput && canSearchSession && typeof openSessionSearch === 'function') {
      e.preventDefault();
      e.stopPropagation();
      openSessionSearch();
      return;
    }
  }
  const t = e.target;
  const activeEl = document.activeElement;
  const isEditableNode = (node) => Boolean(node && (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.tagName === 'SELECT' || node.isContentEditable));
  const typing = isEditableNode(t) || isEditableNode(activeEl);
  const hasBlockingQuickTapOverlay = ({ includePopovers = true } = {}) => {
    if (($('settings') && !$('settings').hidden)
      || ($('worktreeModal') && !$('worktreeModal').hidden)
      || ($('askDock') && !$('askDock').hidden)
      || ($('convSearchBar') && !$('convSearchBar').hidden)
      || (typeof isDocPreviewOpen === 'function' && isDocPreviewOpen())
      || (typeof isGeminiModalOpen === 'function' && isGeminiModalOpen())
      || (typeof isFlowModalOpen === 'function' && isFlowModalOpen())
      || (typeof isOfficeModalOpen === 'function' && isOfficeModalOpen())
      || Boolean(window.AgyOffice?.isOpen?.())
      || Boolean(lightboxState)) {
      return true;
    }
    const overlayMenuSel = '.kmenu, .ctx-menu, .page-ctx-menu, .emoji-pop, .confirm-backdrop, .agy-modal-backdrop, .global-search-modal';
    const hasVisibleMenuOrModal = Array.from(document.querySelectorAll(overlayMenuSel)).some((node) => (
      Boolean(node)
      && !node.hidden
      && !node.classList.contains('is-closing')
      && node.getClientRects().length > 0
    ));
    if (hasVisibleMenuOrModal) {
      return true;
    }
    if (includePopovers) {
      for (const pid of ['usagePopover', 'ideasPopover', 'acctPopover', 'ctxPopover', 'bgAgentsPopover']) {
        const p = $(pid);
        if (p && !p.hidden) return true;
      }
    }
    return false;
  };
  const popoverFocusSel = '#usagePopover, #ideasPopover, #acctPopover, #ctxPopover, #bgAgentsPopover';
  const closeLightPopovers = () => {
    if (typeof closeUsagePopover === 'function') closeUsagePopover();
    window.AgyIdeas?.closePopover?.();
    if (typeof closeAcctPopover === 'function') closeAcctPopover();
    if (typeof closeCtxPopover === 'function') closeCtxPopover();
    if (S.bgAgentsPopOpen) {
      S.bgAgentsPopOpen = false;
      $('bgAgentsBtn')?.setAttribute('aria-expanded', 'false');
      if (typeof renderBgAgentsBar === 'function') renderBgAgentsBar();
    }
  };
  const scrollMainPanelToBottom = () => {
    const scroller = $('scroll');
    if (!scroller) return;
    if (typeof scrollElBottom === 'function') {
      scrollElBottom(scroller, true);
    } else {
      scroller._pinBottom = true;
      scroller.scrollTop = scroller.scrollHeight;
    }
  };
  const focusComposerAtBottom = () => {
    const mainInp = $('input');
    if (!mainInp) return false;
    closeLightPopovers();
    const wasHidden = typeof isCurrentComposerHidden === 'function' && isCurrentComposerHidden();
    if (wasHidden && typeof toggleComposerHidden === 'function') {
      toggleComposerHidden();
    }
    const placeCaretAtEnd = () => {
      if (!mainInp.isConnected) return;
      if (typeof isCurrentComposerHidden === 'function' && isCurrentComposerHidden()) return;
      mainInp.focus({ preventScroll: true });
      try {
        const len = String(mainInp.value || '').length;
        if (typeof mainInp.setSelectionRange === 'function') {
          mainInp.setSelectionRange(len, len);
        } else {
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(mainInp);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      } catch { /* ignore */ }
      mainInp.scrollTop = mainInp.scrollHeight;
    };
    placeCaretAtEnd();
    scrollMainPanelToBottom();
    requestAnimationFrame(() => {
      placeCaretAtEnd();
      scrollMainPanelToBottom();
    });
    return true;
  };
  if (e.key !== 'Enter' || typing) {
    window.__agyEnterTap = 0;
  }
  if (!typing && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && !e.repeat
    && !e.isComposing && e.keyCode !== 229 && e.key === 'Enter') {
    const inPopover = Boolean(
      t?.closest?.(popoverFocusSel)
      || (activeEl && activeEl !== document.body && activeEl.closest?.(popoverFocusSel)),
    );
    const interactiveSel = 'button, a[href], summary, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="link"]';
    const triggerSel = '#usageFab, #ideasFab, #acct, #bgAgentsBtn, #ctxBtn';
    const focusNode = activeEl && activeEl !== document.body ? activeEl : t;
    const anyPopOpen = ['usagePopover', 'ideasPopover', 'acctPopover', 'ctxPopover', 'bgAgentsPopover'].some((pid) => {
      const p = $(pid);
      return Boolean(p && !p.hidden);
    });
    // 普通按钮/链接聚焦时保留 Enter 激活语义不抢焦点；仅浮窗触发按钮在浮窗展开时允许双击回到输入框
    const onProtectedControl = Boolean(
      focusNode?.closest?.(interactiveSel)
      && !(anyPopOpen && focusNode.closest?.(triggerSel)),
    );
    if (!inPopover && !onProtectedControl && !hasBlockingQuickTapOverlay({ includePopovers: false })) {
      const now = performance.now();
      const prevAt = Number(window.__agyEnterTap || 0);
      if (prevAt > 0 && (now - prevAt) <= 450) {
        window.__agyEnterTap = 0;
        e.preventDefault();
        e.stopPropagation();
        playUiSound('shortcut');
        if (activeEl && activeEl !== document.body && activeEl.tagName === 'BUTTON') activeEl.blur();
        focusComposerAtBottom();
        return;
      }
      window.__agyEnterTap = now;
    } else {
      window.__agyEnterTap = 0;
    }
  }
  // 双击 ↑ 定位上方最近一条用户消息，双击 ↓ 定位下方最近一条用户消息（输入框内外均可，首次按键保留原行为）
  // 必须放在 `if (!combo) return` 之前：无 Ctrl/Alt/Shift 修饰键时 comboFromEvent 返回空字符串。
  const mainInputEarly = $('input');
  const inMainInputEarly = Boolean(mainInputEarly && (t === mainInputEarly || mainInputEarly.contains(t)));
  const isPlainArrowTapKey = (e.key === 'ArrowUp' || e.key === 'ArrowDown')
    && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && !e.repeat
    && !e.isComposing && e.keyCode !== 229;
  if (isPlainArrowTapKey
    && (!typing || inMainInputEarly)
    && ($('settings')?.hidden !== false)
    && !hasBlockingQuickTapOverlay({ includePopovers: true })) {
    const dir = e.key === 'ArrowUp' ? -1 : 1;
    const now = performance.now();
    const prev = window.__agyUserJumpTap || { dir: 0, at: 0 };
    if (prev.dir === dir && prev.at > 0 && (now - prev.at) >= 25 && (now - prev.at) <= 420) {
      window.__agyUserJumpTap = { dir: 0, at: 0 };
      e.preventDefault();
      e.stopPropagation();
      const runJump = typeof jumpAdjacentUserTurn === 'function'
        ? jumpAdjacentUserTurn
        : window.jumpAdjacentUserTurn;
      if (typeof runJump === 'function') Promise.resolve(runJump(dir)).catch(() => {});
      return;
    }
    window.__agyUserJumpTap = { dir, at: now };
  } else if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) {
    window.__agyUserJumpTap = { dir: 0, at: 0 };
  }

  const combo = comboFromEvent(e);
  if (!combo) return;
  const mainInput = $('input');
  const inMainInput = Boolean(mainInput && (t === mainInput || mainInput.contains(t)));
  const comboLow = combo.toLowerCase();
  const isShiftOnly = Boolean(e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey);

  for (const m of SHORTCUT_META) {
    if (shortcuts[m.id] && shortcuts[m.id].toLowerCase() === comboLow) {
      if ((m.id === 'prevPinnedSession' || m.id === 'nextPinnedSession' || m.id === 'restartGateway') && typing) continue;
      if (m.id === 'toggleIdeas' && typing) continue;
      if ((m.id === 'prevPinnedSession' || m.id === 'nextPinnedSession')
        && (window.__agyRevertConfirmOpen || document.querySelector('.confirm-backdrop') || ($('settings') && !$('settings').hidden) || isDocPreviewOpen() || isGeminiModalOpen() || (typeof isFlowModalOpen === 'function' && isFlowModalOpen()) || Boolean(lightboxState))) {
        continue;
      }
      if (typing && !inMainInput && isShiftOnly && !(m.id === 'toggleFlow' && typeof isFlowModalOpen === 'function' && isFlowModalOpen())) continue;
      if (m.id === 'toggleComposer' && typing && !inMainInput) continue;
      if (m.id === 'toggleComposer' && $('settings') && !$('settings').hidden) continue;
      e.preventDefault();
      e.stopPropagation();
      suppressComposerInputUntil = performance.now() + 180;
      const allowRepeat = m.id === 'increaseComposerTransparency'
        || m.id === 'decreaseComposerTransparency';
      if (e.repeat && !allowRepeat) return;
      if (['toggleUsage', 'toggleIdeas', 'toggleGemini', 'toggleFlow', 'openSettings'].includes(m.id)) {
        suppressComposerRefocusUntil = performance.now() + 260;
      }
      const needAbortIme = inMainInput && (e.isComposing || e.keyCode === 229) && !/^Arrow/.test(e.code || '');
      const savedPos = needAbortIme ? [mainInput.selectionStart, mainInput.selectionEnd] : null;
      if (needAbortIme) mainInput.blur();
      runShortcutAction(m.id);
      if (savedPos && !['toggleComposer', 'openSettings', 'newSession', 'toggleUsage', 'toggleIdeas', 'toggleGemini', 'toggleFlow', 'prevPinnedSession', 'nextPinnedSession'].includes(m.id)) {
        setTimeout(() => {
          if (!mainInput.isConnected || isCurrentComposerHidden()) return;
          if (!$('settings')?.hidden || isGeminiModalOpen() || (typeof isFlowModalOpen === 'function' && isFlowModalOpen())) return;
          if ($('usagePopover') && !$('usagePopover').hidden) return;
          mainInput.focus({ preventScroll: true });
          try { mainInput.setSelectionRange(savedPos[0], savedPos[1]); } catch { /* ignore */ }
        }, 0);
      }
      return;
    }
  }

  const hit = pmItems.find((it) => String(it.hk || '').toLowerCase() === comboLow);
  if (hit && (!typing || inMainInput) && $('settings')?.hidden !== false) {
    e.preventDefault();
    e.stopPropagation();
    suppressComposerInputUntil = performance.now() + 180;
    if (!e.repeat) {
      playUiSound('shortcut');
      const savedPos = inMainInput ? [mainInput.selectionStart, mainInput.selectionEnd] : null;
      if (inMainInput) {
        mainInput.blur();
        setTimeout(() => {
          if (!mainInput.isConnected || isCurrentComposerHidden()) return;
          mainInput.focus({ preventScroll: true });
          if (savedPos) { try { mainInput.setSelectionRange(savedPos[0], savedPos[1]); } catch { /* ignore */ } }
          insertText(hit.body || '');
        }, 0);
      } else {
        insertText(hit.body || '');
      }
    }
    return;
  }

  if ((e.isComposing || e.keyCode === 229) && !e.ctrlKey && !e.altKey && !e.metaKey) return;
}, true);

if (typeof window !== 'undefined') {
  Object.assign(window, {
    RESTART_DONE_KEY, syncGatewayRestartUI, hardReloadPage, probeGatewayHealth,
    finishGatewayRestart, notifyGatewayBootChanged, triggerGatewayRestart,
    runShortcutAction,
  });
}
