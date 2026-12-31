'use strict';

(() => {
  /* ============================================================================
   * window.AgyResizable — Universal 8-Way (4 Edges + 4 Corners) Resize &
   *                       Double-Click Reset Engine for Modals & Bar Popovers
   * ============================================================================ */
  const RESIZE_STORAGE_KEY = 'agy.panelSizes.v1';
  const RESIZE_DIRS = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];
  const RESIZE_CURSORS = {
    n: 'ns-resize',
    s: 'ns-resize',
    e: 'ew-resize',
    w: 'ew-resize',
    nw: 'nwse-resize',
    se: 'nwse-resize',
    ne: 'nesw-resize',
    sw: 'nesw-resize',
  };
  const attachedPanels = new WeakMap();
  const registeredByKey = new Map();
  let swallowNextClick = false;
  let swallowTimer = 0;

  function armPostDragClickShield() {
    swallowNextClick = true;
    if (swallowTimer) clearTimeout(swallowTimer);
    swallowTimer = setTimeout(() => {
      swallowTimer = 0;
      swallowNextClick = false;
    }, 60);
  }

  function loadSizeStore() {
    try {
      const raw = localStorage.getItem(RESIZE_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveSizeStore(store) {
    try {
      localStorage.setItem(RESIZE_STORAGE_KEY, JSON.stringify(store));
    } catch { /* ignore quota/private mode */ }
  }

  function getSavedEntry(key) {
    if (!key) return null;
    const rec = loadSizeStore()[key];
    if (!rec || typeof rec !== 'object') return null;
    const w = Number(rec.w);
    const h = Number(rec.h);
    const hasW = Number.isFinite(w) && w > 0;
    const hasH = Number.isFinite(h) && h > 0;
    const fx = Number(rec.fx);
    const fy = Number(rec.fy);
    const detached = Boolean(rec.detached && Number.isFinite(fx) && Number.isFinite(fy));
    if (!hasW && !hasH && !detached) return null;
    return {
      w: hasW ? Math.round(w) : 0,
      h: hasH ? Math.round(h) : 0,
      dx: Number.isFinite(Number(rec.dx)) ? Math.round(Number(rec.dx)) : 0,
      dy: Number.isFinite(Number(rec.dy)) ? Math.round(Number(rec.dy)) : 0,
      detached,
      pinned: Boolean(detached && rec.pinned),
      fx: detached ? Math.round(fx) : null,
      fy: detached ? Math.round(fy) : null,
    };
  }

  function isPinned(el) {
    if (!el) return false;
    const cfg = attachedPanels.get(el);
    if (!cfg) return false;
    return Boolean(el.classList.contains('is-agy-detached') && el.classList.contains('is-agy-pinned'));
  }

  function syncPinUi(el, pinned) {
    if (!el) return;
    const on = Boolean(pinned && el.classList.contains('is-agy-detached'));
    el.classList.toggle('is-agy-pinned', on);
    const btn = el.querySelector(':scope > .agy-pop-pin-btn');
    if (btn) {
      btn.classList.toggle('is-pinned', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      const tip = on ? '取消置顶常驻' : '置顶常驻（点击空白处不自动关闭）';
      btn.title = tip;
      btn.setAttribute('aria-label', tip);
    }
  }

  function setPinned(el, nextPinned) {
    const cfg = el && attachedPanels.get(el);
    if (!cfg || !el.classList.contains('is-agy-detached')) return false;
    const rec = getSavedEntry(cfg.key);
    if (!rec || !rec.detached) return false;
    const on = Boolean(nextPinned);
    persistEntry(cfg.key, { ...rec, pinned: on });
    syncPinUi(el, on);
    return on;
  }

  function persistEntry(key, rec) {
    if (!key) return;
    const store = loadSizeStore();
    if (!rec) delete store[key];
    else store[key] = rec;
    saveSizeStore(store);
  }

  function setFixedViewportPos(el, vpLeft, vpTop) {
    const leftPx = Math.round(vpLeft);
    const topPx = Math.round(vpTop);
    el.style.left = `${leftPx}px`;
    el.style.top = `${topPx}px`;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    const actual = el.getBoundingClientRect();
    const errX = actual.left - leftPx;
    const errY = actual.top - topPx;
    if (Math.abs(errX) > 1 || Math.abs(errY) > 1) {
      el.style.left = `${Math.round(leftPx - errX)}px`;
      el.style.top = `${Math.round(topPx - errY)}px`;
    }
  }

  // Swallow only the single stray click synthesized synchronously after pointerup outside the dialog edge;
  // any new pointerdown or contextmenu immediately disarms it so fast subsequent clicks are never dropped.
  const disarmPostDragClickShield = () => {
    swallowNextClick = false;
    if (swallowTimer) { clearTimeout(swallowTimer); swallowTimer = 0; }
  };
  document.addEventListener('pointerdown', disarmPostDragClickShield, true);
  document.addEventListener('contextmenu', disarmPostDragClickShield, true);
  document.addEventListener('click', (e) => {
    if (swallowNextClick) {
      disarmPostDragClickShield();
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  function clampVal(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  let activePopCtxMenu = null;
  let popCtxOpenedAt = 0;
  let popCtxSuppressUntil = 0;
  function closePopoverContextMenu() {
    if (!activePopCtxMenu) return;
    const m = activePopCtxMenu;
    activePopCtxMenu = null;
    m.remove();
  }
  document.addEventListener('mousedown', (e) => {
    if (!activePopCtxMenu) return;
    const now = Date.now();
    if (now < popCtxSuppressUntil || now < (window.__agySuppressOutsideMenuUntil || 0) || (now - popCtxOpenedAt) < 350) return;
    if (!activePopCtxMenu.contains(e.target)) closePopoverContextMenu();
  }, true);
  document.addEventListener('touchstart', (e) => {
    if (!activePopCtxMenu) return;
    const now = Date.now();
    if (now < popCtxSuppressUntil || now < (window.__agySuppressOutsideMenuUntil || 0)) return;
    if (!activePopCtxMenu.contains(e.target)) {
      window.AgyTouch?.suppressNextClick?.(360);
      closePopoverContextMenu();
    }
  }, { capture: true, passive: true });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activePopCtxMenu) {
      e.preventDefault();
      e.stopPropagation();
      closePopoverContextMenu();
    }
  }, true);

  function openPopoverContextMenu(el, x, y, extraItems = [], opts = {}) {
    closePopoverContextMenu();
    const cfg = el && attachedPanels.get(el);
    if (!cfg) return null;
    if (typeof closeMenu === 'function') closeMenu();
    if (typeof closeSessionMenu === 'function') closeSessionMenu();
    popCtxOpenedAt = Date.now();
    const isTouchOpen = Boolean(
      opts?.fromTouch
      || (window.matchMedia?.('(pointer: coarse)')?.matches && window.innerWidth <= 640),
    );
    if (isTouchOpen) {
      popCtxSuppressUntil = Date.now() + 700;
      window.__agySuppressOutsideMenuUntil = Math.max(window.__agySuppressOutsideMenuUntil || 0, Date.now() + 700);
    }
    const menu = document.createElement('div');
    menu.className = 'ctx-menu agy-pop-ctx-menu';
    menu.setAttribute('role', 'menu');
    menu.dataset.zone = window.AgyUI ? window.AgyUI.resolveZone(el, 'purple') : 'purple';
    const appendEntry = (entry) => {
      if (!entry) return;
      if (entry.sep) {
        const sep = document.createElement('div');
        sep.className = 'ctx-sep';
        menu.appendChild(sep);
        return;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ctx-item' + (entry.danger ? ' danger' : '');
      btn.setAttribute('role', 'menuitem');
      if (entry.icon) {
        const ico = window.AgyUI ? window.AgyUI.makeIcon(entry.icon) : null;
        if (ico) btn.appendChild(ico);
      } else if (entry.svg) {
        const ico = document.createElement('span');
        ico.className = 'kicon';
        ico.innerHTML = entry.svg;
        btn.appendChild(ico);
      }
      const lbl = document.createElement('span');
      lbl.textContent = entry.label || '';
      btn.appendChild(lbl);
      btn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closePopoverContextMenu();
        if (typeof entry.onClick === 'function') entry.onClick(ev);
      });
      menu.appendChild(btn);
    };

    if (el.classList.contains('is-agy-detached')) {
      const pinnedNow = isPinned(el);
      appendEntry({
        icon: 'pin',
        label: pinnedNow ? '取消置顶常驻' : '置顶常驻',
        onClick: () => { setPinned(el, !pinnedNow); },
      });
    }
    appendEntry({
      icon: 'target',
      label: '恢复定位',
      onClick: () => {
        resetSize(el, { silent: true });
      },
    });
    appendEntry({
      icon: 'close',
      label: '关闭弹窗',
      onClick: () => {
        if (typeof cfg.onClose === 'function') cfg.onClose(el);
        else el.hidden = true;
      },
    });
    if (typeof cfg.onRefresh === 'function') {
      appendEntry({
        icon: 'refresh',
        label: '刷新弹窗',
        onClick: () => { cfg.onRefresh(el); },
      });
    }

    if (Array.isArray(extraItems) && extraItems.length) {
      appendEntry({ sep: true });
      for (const extra of extraItems) appendEntry(extra);
    }

    menu.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    document.body.appendChild(menu);
    window.AgyUI.positionFloatingMenu(menu, x, y, { defaultW: 152, defaultH: 112 });
    activePopCtxMenu = menu;
    return menu;
  }

  function applyCenteredModalSize(el, cfg, rec) {
    if (!el || !rec || window.innerWidth <= 640) return false;
    const pad = cfg.pad ?? 16;
    const maxW = Math.max(cfg.minW, window.innerWidth - pad);
    const maxH = Math.max(cfg.minH, window.innerHeight - pad);
    const w = rec.w ? clampVal(rec.w, cfg.minW, maxW) : 0;
    const h = rec.h ? clampVal(rec.h, cfg.minH, maxH) : 0;
    if (!w && !h) return false;
    if (w) {
      el.style.width = `${w}px`;
      el.style.maxWidth = 'none';
    }
    if (h) {
      el.style.height = `${h}px`;
      el.style.maxHeight = 'none';
    }
    el.classList.add('is-agy-resized');
    el.classList.toggle('is-agy-resized-h', Boolean(h));
    if (typeof cfg.onResize === 'function') {
      try { cfg.onResize(el, { w: w || el.offsetWidth, h: h || el.offsetHeight }); } catch { /* ignore */ }
    }
    return true;
  }

  function applyBarPopoverSize(el, { anchorLeftViewport = null, parentEl = null, autoWidth = null } = {}) {
    const cfg = el && attachedPanels.get(el);
    if (!cfg) return false;
    ensureHandles(el);
    if (window.innerWidth <= 640) {
      el.classList.remove('is-agy-detached');
      return false;
    }
    const rec = getSavedEntry(cfg.key);
    if (!rec) {
      if (el.classList.contains('is-agy-detached')) {
        el.classList.remove('is-agy-detached');
        el.style.top = '';
      }
      return false;
    }
    const pad = cfg.pad ?? 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxW = Math.max(cfg.minW, vw - pad * 2);
    const maxH = Math.max(cfg.minH, vh - pad * 2);
    const validAutoW = Number.isFinite(Number(autoWidth)) && Number(autoWidth) > 0 ? Number(autoWidth) : 0;

    if (rec.detached) {
      el.classList.add('is-agy-detached');
      const w = rec.w ? clampVal(rec.w, cfg.minW, maxW) : (validAutoW ? clampVal(validAutoW, cfg.minW, maxW) : 0);
      const h = rec.h ? clampVal(rec.h, cfg.minH, maxH) : 0;
      if (w) {
        el.style.width = `${w}px`;
        el.style.maxWidth = `${w}px`;
      }
      if (h) {
        el.style.height = `${h}px`;
        el.style.maxHeight = 'none';
      }
      const effW = w || el.offsetWidth || cfg.minW;
      const effH = h || el.offsetHeight || cfg.minH;
      const fx = clampVal(rec.fx, pad, Math.max(pad, vw - pad - effW));
      const fy = clampVal(rec.fy, pad, Math.max(pad, vh - pad - effH));
      setFixedViewportPos(el, fx, fy);
      syncPinUi(el, Boolean(rec.pinned));
      el.classList.toggle('is-agy-resized', Boolean(rec.w || rec.h));
      el.classList.toggle('is-agy-resized-h', Boolean(h));
      if (typeof cfg.onResize === 'function') {
        try { cfg.onResize(el, { w: effW, h: effH }); } catch { /* ignore */ }
      }
      return true;
    }

    el.classList.remove('is-agy-detached', 'is-agy-pinned');
    syncPinUi(el, false);
    el.style.top = '';
    // Adaptive width: when parked on the status bar, follow bar length whenever width wasn't
    // explicitly narrowed/locked, and expand automatically if the bar grew longer than saved width.
    const w = rec.w
      ? clampVal(validAutoW ? Math.max(rec.w, validAutoW) : rec.w, cfg.minW, maxW)
      : (validAutoW ? clampVal(validAutoW, Math.min(180, cfg.minW), maxW) : 0);
    const h = rec.h ? clampVal(rec.h, cfg.minH, maxH) : 0;
    const isFixed = getComputedStyle(el).position === 'fixed';
    if (w) {
      el.style.width = `${w}px`;
      el.style.maxWidth = `${w}px`;
    }
    if (h) {
      el.style.height = `${h}px`;
      el.style.maxHeight = 'none';
    }
    if (!isFixed && anchorLeftViewport != null && parentEl) {
      const effW = w || el.offsetWidth || cfg.minW;
      const targetLeftVp = clampVal(anchorLeftViewport + (rec.dx || 0), pad, Math.max(pad, vw - pad - effW));
      const pRect = parentEl.getBoundingClientRect();
      const relLeft = targetLeftVp - (pRect.left + (parentEl.clientLeft || 0));
      el.style.left = `${relLeft.toFixed(1)}px`;
      el.style.right = 'auto';
      if (rec.dy) {
        const defaultBottomPx = cfg.defaultBottomPx ?? 9;
        const baseBottomDist = (pRect.height || 0) + defaultBottomPx;
        const maxBottomUp = Math.max(0, pRect.bottom - pad - (h || el.offsetHeight || cfg.minH));
        const minBottomDown = -(Math.max(0, vh - pad - pRect.bottom));
        const nextBottom = clampVal(baseBottomDist + rec.dy, minBottomDown, Math.max(minBottomDown, maxBottomUp));
        el.style.bottom = `${nextBottom.toFixed(1)}px`;
      } else {
        el.style.bottom = '';
      }
    }
    el.classList.add('is-agy-resized');
    el.classList.toggle('is-agy-resized-h', Boolean(h));
    if (typeof cfg.onResize === 'function') {
      try { cfg.onResize(el, { w: w || el.offsetWidth, h: h || el.offsetHeight }); } catch { /* ignore */ }
    }
    return true;
  }

  function resetSize(el, { silent = false } = {}) {
    if (!el) return false;
    const cfg = attachedPanels.get(el);
    if (!cfg) return false;
    const hadCustom = Boolean(
      getSavedEntry(cfg.key)
      || el.classList.contains('is-agy-resized')
      || el.classList.contains('is-agy-detached')
    );
    persistEntry(cfg.key, null);
    el.style.width = '';
    el.style.height = '';
    el.style.maxWidth = '';
    el.style.maxHeight = '';
    el.style.transform = '';
    if (cfg.mode === 'bar-popover') {
      el.style.top = '';
      el.style.bottom = '';
      el.style.left = '';
      el.style.right = '';
    }
    el.classList.remove('is-agy-resized', 'is-agy-resized-h', 'is-agy-detached', 'is-agy-pinned', 'is-agy-dragging-now');
    syncPinUi(el, false);
    if (typeof cfg.onReset === 'function') {
      try { cfg.onReset(el); } catch { /* ignore */ }
    }
    return hadCustom;
  }

  function isDetached(el) {
    const cfg = el && attachedPanels.get(el);
    if (!cfg) return false;
    return Boolean(el.classList.contains('is-agy-detached') || getSavedEntry(cfg.key)?.detached);
  }

  function ensureDragBar(el, cfg) {
    if (!cfg.draggable) return;
    el.classList.add('agy-has-dragbar');
    if (el.querySelector(':scope > .agy-pop-dragbar')) return;
    const bar = document.createElement('div');
    bar.className = 'agy-pop-dragbar';
    bar.setAttribute('role', 'separator');
    bar.setAttribute('aria-label', '拖拽移动弹窗位置，双击恢复默认定位');
    const pill = document.createElement('span');
    pill.className = 'agy-pop-dragbar-pill';
    bar.appendChild(pill);

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'agy-pop-pin-btn';
    pinBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
    pinBtn.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); });
    pinBtn.addEventListener('mousedown', (ev) => { ev.stopPropagation(); });
    pinBtn.addEventListener('dblclick', (ev) => { ev.stopPropagation(); });
    pinBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      setPinned(el, !isPinned(el));
    });
    el.appendChild(pinBtn);
    syncPinUi(el, Boolean(getSavedEntry(cfg.key)?.pinned));

    if (!el.__agyDragTap) {
      el.__agyDragTap = { lastTapAt: 0, lastTapX: 0, lastTapY: 0, lastResetAt: 0 };
    }
    const tapState = el.__agyDragTap;
    const triggerBarReset = () => {
      const now = performance.now();
      if (now - tapState.lastResetAt < 320) return;
      tapState.lastResetAt = now;
      resetSize(el, { silent: true });
    };

    bar.addEventListener('mousedown', (ev) => {
      if (ev.button === 0) ev.stopPropagation();
    });
    bar.addEventListener('dblclick', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      tapState.lastTapAt = 0;
      triggerBarReset();
    });

    bar.addEventListener('pointerdown', (ev) => {
      if (window.innerWidth <= 640) return;
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();

      const startRect = el.getBoundingClientRect();
      if (!startRect.width || !startRect.height) return;

      const alreadyDetached = isDetached(el);
      const startMovePx = 2;
      const baseTransform = (!alreadyDetached && el.classList.contains('is-floating-fallback')) ? 'translateX(-50%) ' : '';
      const pad = cfg.pad ?? 12;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const minLeft = pad;
      const maxLeft = Math.max(pad, vw - pad - startRect.width);
      const minTop = pad;
      const maxTop = Math.max(pad, vh - pad - startRect.height);

      const anchorX = ev.clientX;
      const anchorY = ev.clientY;
      let lastX = ev.clientX;
      let lastY = ev.clientY;
      let moved = false;
      let captured = false;
      let curShiftX = 0;
      let curShiftY = 0;
      let rafId = 0;
      let dirty = false;

      const flushDrag = () => {
        rafId = 0;
        if (!dirty) return;
        dirty = false;
        const rawDx = lastX - anchorX;
        const rawDy = lastY - anchorY;
        const rawDist = Math.hypot(rawDx, rawDy);
        if (!moved) {
          if (rawDist < startMovePx) return;
          moved = true;
          if (!captured) {
            captured = true;
            try { bar.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
          }
          el.classList.add('is-agy-dragging-now');
          document.documentElement.classList.add('is-agy-resizing');
        }
        const targetLeft = clampVal(startRect.left + rawDx, minLeft, maxLeft);
        const targetTop = clampVal(startRect.top + rawDy, minTop, maxTop);
        curShiftX = targetLeft - startRect.left;
        curShiftY = targetTop - startRect.top;
        el.style.transform = `${baseTransform}translate3d(${curShiftX.toFixed(1)}px, ${curShiftY.toFixed(1)}px, 0)`;
      };

      const onMove = (mv) => {
        lastX = mv.clientX;
        lastY = mv.clientY;
        dirty = true;
        if (!rafId) rafId = requestAnimationFrame(flushDrag);
      };

      const onUp = () => {
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
        if (dirty) flushDrag();
        if (captured) {
          captured = false;
          try { if (bar.hasPointerCapture?.(ev.pointerId)) bar.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        el.classList.remove('is-agy-dragging-now');
        document.documentElement.classList.remove('is-agy-resizing');
        el.style.transform = '';

        if (moved) {
          tapState.lastTapAt = 0;
          armPostDragClickShield();
          const finalLeft = clampVal(startRect.left + curShiftX, minLeft, maxLeft);
          const finalTop = clampVal(startRect.top + curShiftY, minTop, maxTop);
          const prevRec = getSavedEntry(cfg.key) || {};
          const lockedW = prevRec.w || Math.round(startRect.width);
          el.classList.add('is-agy-detached');
          el.style.width = `${lockedW}px`;
          el.style.maxWidth = `${lockedW}px`;
          if (prevRec.h) {
            el.style.height = `${prevRec.h}px`;
            el.style.maxHeight = 'none';
          }
          setFixedViewportPos(el, finalLeft, finalTop);
          persistEntry(cfg.key, {
            w: lockedW,
            h: prevRec.h || 0,
            dx: 0,
            dy: 0,
            detached: true,
            pinned: Boolean(prevRec.pinned),
            fx: Math.round(finalLeft),
            fy: Math.round(finalTop),
          });
          syncPinUi(el, Boolean(prevRec.pinned));
        } else {
          const now = performance.now();
          if (tapState.lastTapAt > 0 && (now - tapState.lastTapAt) <= 440 && Math.hypot(lastX - tapState.lastTapX, lastY - tapState.lastTapY) <= 16) {
            tapState.lastTapAt = 0;
            triggerBarReset();
          } else {
            tapState.lastTapAt = now;
            tapState.lastTapX = lastX;
            tapState.lastTapY = lastY;
          }
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    el.appendChild(bar);
  }

  function ensureHandles(el) {
    if (!el || !attachedPanels.has(el)) return;
    const cfg = attachedPanels.get(el);
    ensureDragBar(el, cfg);
    if (el.querySelector(':scope > .agy-rh[data-rh="n"]')) return;
    const frag = document.createDocumentFragment();
    for (const dir of RESIZE_DIRS) {
      const h = document.createElement('div');
      h.className = 'agy-rh';
      h.dataset.rh = dir;
      h.title = '拖拽缩放，双击恢复默认大小';
      let lastTapAt = 0;

      h.addEventListener('mousedown', (ev) => {
        if (ev.button === 0) ev.stopPropagation();
      });

      h.addEventListener('dblclick', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        resetSize(el);
      });

      h.addEventListener('pointerdown', (ev) => {
        if (window.innerWidth <= 640) return;
        if (ev.pointerType === 'mouse' && ev.button !== 0) return;
        ev.preventDefault();
        ev.stopPropagation();

        // Touch double-tap reset (within 340ms)
        if (ev.pointerType !== 'mouse') {
          const nowTap = performance.now();
          if (nowTap - lastTapAt < 340) {
            lastTapAt = 0;
            resetSize(el);
            return;
          }
          lastTapAt = nowTap;
        }

        const startX = ev.clientX;
        const startY = ev.clientY;
        const startRect = el.getBoundingClientRect();
        if (!startRect.width || !startRect.height) return;

        const isModal = cfg.mode === 'centered-modal';
        const isDetachedNow = !isModal && isDetached(el);
        const cs = getComputedStyle(el);
        const isFixed = cs.position === 'fixed';
        const parentEl = el.offsetParent || el.parentElement;
        const pRect = parentEl ? parentEl.getBoundingClientRect() : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight };
        const pClientLeft = parentEl ? (parentEl.clientLeft || 0) : 0;
        const startRelLeft = startRect.left - (pRect.left + pClientLeft);
        const startBottomPx = isFixed
          ? (window.innerHeight - startRect.bottom)
          : (pRect.bottom - startRect.bottom);
        const defaultAnchorLeftVp = typeof cfg.getDefaultAnchorLeft === 'function'
          ? cfg.getDefaultAnchorLeft(el)
          : startRect.left;
        const defaultBottomDist = isFixed
          ? startBottomPx
          : ((pRect.height || 0) + (cfg.defaultBottomPx ?? 9));

        const hasE = dir.includes('e');
        const hasW = dir.includes('w');
        const hasN = dir.includes('n');
        const hasS = dir.includes('s');
        const pad = cfg.pad ?? (isModal ? 16 : 12);
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        let moved = false;
        let curW = Math.round(startRect.width);
        let curH = Math.round(startRect.height);
        let curLeftVp = startRect.left;
        let curTopVp = startRect.top;
        let curBottomPx = startBottomPx;
        let lastClientX = startX;
        let lastClientY = startY;
        let rafId = 0;
        let dirty = false;

        try { h.setPointerCapture(ev.pointerId); } catch { /* ignore */ }

        const flushResize = () => {
          rafId = 0;
          if (!dirty) return;
          dirty = false;
          const dx = lastClientX - startX;
          const canApplyS = hasS;
          const effectiveDy = lastClientY - startY;
          const hasAnyActiveAxis = (hasE || hasW || hasN || canApplyS);
          if (!hasAnyActiveAxis) return;
          if (!moved) {
            const activeDelta = (hasE || hasW)
              ? Math.hypot(dx, (hasN || canApplyS) ? effectiveDy : 0)
              : Math.abs(effectiveDy);
            if (activeDelta < 2) return;
            moved = true;
            lastTapAt = 0;
            h.classList.add('is-active');
            el.classList.add('is-agy-dragging-now');
            document.documentElement.classList.add('is-agy-resizing');
            document.documentElement.style.cursor = RESIZE_CURSORS[dir] || '';
          }

          if (isDetachedNow) {
            let posChanged = false;
            if (hasE) {
              const maxW = Math.max(cfg.minW, vw - pad - startRect.left);
              curW = Math.round(clampVal(startRect.width + dx, cfg.minW, maxW));
              curLeftVp = startRect.left;
              el.style.width = `${curW}px`;
              el.style.maxWidth = `${curW}px`;
            } else if (hasW) {
              const maxW = Math.max(cfg.minW, startRect.right - pad);
              curW = Math.round(clampVal(startRect.width - dx, cfg.minW, maxW));
              curLeftVp = startRect.right - curW;
              el.style.width = `${curW}px`;
              el.style.maxWidth = `${curW}px`;
              posChanged = true;
            }
            if (canApplyS) {
              const maxH = Math.max(cfg.minH, vh - pad - startRect.top);
              curH = Math.round(clampVal(startRect.height + effectiveDy, cfg.minH, maxH));
              curTopVp = startRect.top;
              el.style.height = `${curH}px`;
              el.style.maxHeight = 'none';
            } else if (hasN) {
              const maxH = Math.max(cfg.minH, startRect.bottom - pad);
              curH = Math.round(clampVal(startRect.height - effectiveDy, cfg.minH, maxH));
              curTopVp = startRect.bottom - curH;
              el.style.height = `${curH}px`;
              el.style.maxHeight = 'none';
              posChanged = true;
            }
            if (posChanged) setFixedViewportPos(el, curLeftVp, curTopVp);
          } else if (isModal || isFixed) {
            const maxW = Math.max(cfg.minW, vw - pad);
            const maxH = Math.max(cfg.minH, vh - pad);
            if (hasE || hasW) {
              const rawW = startRect.width + (hasE ? dx * 2 : 0) + (hasW ? -dx * 2 : 0);
              curW = Math.round(clampVal(rawW, cfg.minW, maxW));
              el.style.width = `${curW}px`;
              el.style.maxWidth = 'none';
            }
            if (hasN || canApplyS) {
              if (isModal) {
                const rawH = startRect.height + (canApplyS ? effectiveDy * 2 : 0) + (hasN ? -effectiveDy * 2 : 0);
                curH = Math.round(clampVal(rawH, cfg.minH, maxH));
                el.style.height = `${curH}px`;
                el.style.maxHeight = 'none';
              } else {
                // Fixed bottom-anchored floating fallback (e.g. ideasPopover on empty welcome screen)
                if (hasN) {
                  const maxUpH = Math.max(cfg.minH, startRect.bottom - pad);
                  curH = Math.round(clampVal(startRect.height - effectiveDy, cfg.minH, maxUpH));
                  el.style.height = `${curH}px`;
                  el.style.maxHeight = 'none';
                } else if (canApplyS) {
                  const maxDownH = Math.max(cfg.minH, vh - pad - startRect.top);
                  curH = Math.round(clampVal(startRect.height + effectiveDy, cfg.minH, maxDownH));
                  const appliedDH = curH - startRect.height;
                  curBottomPx = startBottomPx - appliedDH;
                  el.style.height = `${curH}px`;
                  el.style.maxHeight = 'none';
                  el.style.bottom = `${curBottomPx.toFixed(1)}px`;
                }
              }
            }
          } else {
            // Composer-bar absolute popover anchored above bar
            if (hasE) {
              const maxW = Math.max(cfg.minW, vw - pad - startRect.left);
              curW = Math.round(clampVal(startRect.width + dx, cfg.minW, maxW));
              curLeftVp = startRect.left;
              el.style.width = `${curW}px`;
              el.style.maxWidth = `${curW}px`;
            } else if (hasW) {
              const maxW = Math.max(cfg.minW, startRect.right - pad);
              curW = Math.round(clampVal(startRect.width - dx, cfg.minW, maxW));
              const appliedDW = curW - startRect.width;
              const nextRelLeft = startRelLeft - appliedDW;
              curLeftVp = startRect.left - appliedDW;
              el.style.width = `${curW}px`;
              el.style.maxWidth = `${curW}px`;
              el.style.left = `${nextRelLeft.toFixed(1)}px`;
              el.style.right = 'auto';
            }
            if (hasN) {
              const maxH = Math.max(cfg.minH, startRect.bottom - pad);
              curH = Math.round(clampVal(startRect.height - effectiveDy, cfg.minH, maxH));
              el.style.height = `${curH}px`;
              el.style.maxHeight = 'none';
            } else if (canApplyS) {
              const maxH = Math.max(cfg.minH, vh - pad - startRect.top);
              curH = Math.round(clampVal(startRect.height + effectiveDy, cfg.minH, maxH));
              const appliedDH = curH - startRect.height;
              curBottomPx = startBottomPx - appliedDH;
              el.style.height = `${curH}px`;
              el.style.maxHeight = 'none';
              el.style.bottom = `${curBottomPx.toFixed(1)}px`;
            }
          }

          el.classList.add('is-agy-resized');
          if (hasN || canApplyS) el.classList.add('is-agy-resized-h');
          if (typeof cfg.onResize === 'function') {
            try { cfg.onResize(el, { w: curW, h: curH }); } catch { /* ignore */ }
          }
        };

        const onMove = (mv) => {
          lastClientX = mv.clientX;
          lastClientY = mv.clientY;
          dirty = true;
          if (!rafId) rafId = requestAnimationFrame(flushResize);
        };

        const onUp = () => {
          if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
          if (dirty) flushResize();
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          h.classList.remove('is-holding', 'is-active');
          el.classList.remove('is-agy-dragging-now');
          document.documentElement.classList.remove('is-agy-resizing');
          document.documentElement.style.cursor = '';
          if (moved) {
            armPostDragClickShield();
            const prevRec = getSavedEntry(cfg.key) || {};
            if (isDetachedNow) {
              persistEntry(cfg.key, {
                w: (hasE || hasW) ? curW : (prevRec.w || Math.round(startRect.width)),
                h: (hasN || hasS) ? curH : (prevRec.h || 0),
                dx: 0,
                dy: 0,
                detached: true,
                pinned: Boolean(prevRec.pinned),
                fx: Math.round(curLeftVp),
                fy: Math.round(curTopVp),
              });
            } else {
              const nextRec = {
                w: (hasE || hasW) ? curW : (prevRec.w || 0),
                h: (hasN || hasS) ? curH : (prevRec.h || 0),
              };
              if (!isModal && !isFixed) {
                const dxOff = (hasE || hasW) ? Math.round(curLeftVp - defaultAnchorLeftVp) : (prevRec.dx || 0);
                const dyOff = (hasN || hasS) ? Math.round(curBottomPx - defaultBottomDist) : (prevRec.dy || 0);
                if (dxOff) nextRec.dx = dxOff;
                if (dyOff) nextRec.dy = dyOff;
              }
              persistEntry(cfg.key, nextRec);
            }
          }
        };

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });

      frag.appendChild(h);
    }
    el.appendChild(frag);
  }

  function attach(el, opts = {}) {
    if (!el || !opts.key) return el;
    const cfg = {
      key: String(opts.key),
      mode: opts.mode === 'bar-popover' ? 'bar-popover' : 'centered-modal',
      minW: Number(opts.minW) || 260,
      minH: Number(opts.minH) || 180,
      pad: opts.pad,
      defaultBottomPx: opts.defaultBottomPx ?? 9,
      draggable: Boolean(opts.draggable),
      contextMenu: Boolean(opts.contextMenu),
      contextMenuIgnoreSelector: opts.contextMenuIgnoreSelector || '',
      getContextMenuExtraItems: opts.getContextMenuExtraItems || null,
      onClose: opts.onClose || null,
      onRefresh: opts.onRefresh || null,
      getDefaultAnchorLeft: opts.getDefaultAnchorLeft || null,
      onResize: opts.onResize || null,
      onReset: opts.onReset || null,
    };
    const already = attachedPanels.has(el);
    attachedPanels.set(el, cfg);
    registeredByKey.set(cfg.key, el);
    el.classList.add('agy-resizable');
    if (cfg.mode === 'centered-modal') el.classList.add('agy-resizable-modal');
    ensureHandles(el);

    if (cfg.contextMenu && el.dataset.agyPopCtxBound !== '1') {
      el.dataset.agyPopCtxBound = '1';
      el.addEventListener('contextmenu', (e) => {
        const curCfg = attachedPanels.get(el);
        if (!curCfg?.contextMenu) return;
        if (window.AgyTouch?.isNativePassthrough?.()) return;
        const tgt = e.target && e.target.nodeType === 1 ? e.target : null;
        if (tgt && tgt.closest('input, textarea, [contenteditable="true"]')) return;
        const onDragBar = Boolean(tgt && tgt.closest('.agy-pop-dragbar'));
        if (!onDragBar && curCfg.contextMenuIgnoreSelector && tgt && tgt.closest(curCfg.contextMenuIgnoreSelector)) return;
        e.preventDefault();
        e.stopPropagation();
        const extra = typeof curCfg.getContextMenuExtraItems === 'function' ? (curCfg.getContextMenuExtraItems(el) || []) : [];
        const isTouchCtx = Boolean(e.pointerType === 'touch' || (window.matchMedia?.('(pointer: coarse)')?.matches && window.innerWidth <= 640));
        openPopoverContextMenu(el, e.clientX, e.clientY, extra, { fromTouch: isTouchCtx });
      });
      if (window.AgyTouch && typeof window.AgyTouch.attachLongPressMenu === 'function') {
        window.AgyTouch.attachLongPressMenu(el, {
          holdMs: 420,
          nativeHandoffMs: 1600,
          shouldStart: (tgt) => {
            const curCfg = attachedPanels.get(el);
            if (!curCfg?.contextMenu) return false;
            if (!tgt) return true;
            if (tgt.closest('input, textarea, [contenteditable="true"]')) return false;
            const onDragBar = Boolean(tgt.closest('.agy-pop-dragbar'));
            if (onDragBar) return true;
            if (curCfg.contextMenuIgnoreSelector && tgt.closest(curCfg.contextMenuIgnoreSelector)) return false;
            if (tgt.closest('button, a, .ideas-img-thumb')) return false;
            return true;
          },
          open: (x, y) => {
            const curCfg = attachedPanels.get(el);
            const extra = typeof curCfg?.getContextMenuExtraItems === 'function' ? (curCfg.getContextMenuExtraItems(el) || []) : [];
            openPopoverContextMenu(el, x, y, extra, { fromTouch: true });
          },
          getContainers: () => [activePopCtxMenu],
          itemSelector: '.ctx-item:not(:disabled)',
          close: closePopoverContextMenu,
        });
      }
    }

    if (cfg.mode === 'centered-modal') {
      const saved = getSavedEntry(cfg.key);
      if (saved) applyCenteredModalSize(el, cfg, saved);
    }
    return el;
  }

  function applySaved(el) {
    if (!el) return false;
    const cfg = attachedPanels.get(el);
    if (!cfg) return false;
    const saved = getSavedEntry(cfg.key);
    if (!saved) return false;
    if (cfg.mode === 'centered-modal') return applyCenteredModalSize(el, cfg, saved);
    return applyBarPopoverSize(el);
  }

  function hasCustomSize(el) {
    const cfg = el && attachedPanels.get(el);
    return Boolean(cfg && getSavedEntry(cfg.key));
  }

  window.addEventListener('resize', () => {
    for (const [, el] of registeredByKey) {
      if (!el || !el.isConnected) continue;
      const cfg = attachedPanels.get(el);
      if (!cfg) continue;
      if (cfg.mode === 'centered-modal') {
        const saved = getSavedEntry(cfg.key);
        if (saved) applyCenteredModalSize(el, cfg, saved);
      } else if (cfg.mode === 'bar-popover' && !el.hidden && isDetached(el)) {
        applyBarPopoverSize(el);
      }
    }
  }, { passive: true });

  window.AgyResizable = Object.freeze({
    attach,
    ensureHandles,
    applySaved,
    applyBarPopoverSize,
    hasCustomSize,
    isPinned,
    setPinned,
    openPopoverContextMenu,
  });
})();
