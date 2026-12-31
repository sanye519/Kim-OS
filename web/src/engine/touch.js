'use strict';

(() => {
  /* ============================================================================
   * window.AgyTouch — Unified Global Long-Press, 2s Native Selection Handoff
   *                   & Slide-to-Select-on-Release Interaction Engine
   * ============================================================================ */
  const NATIVE_HANDOFF_MS = 2000;
  const TRIGGER_HOLD_MS = 220;
  const LONG_PRESS_MS = 400;
  const IDLE_JITTER_PX = 6;
  const DEFAULT_ITEM_SEL = [
    '.page-ctx-item:not(:disabled)',
    '.ctx-item:not(:disabled)',
    '.kmenu-model-row',
    '.kmenu-row:not(:disabled)',
    '.mi:not(:disabled)',
    '.am-row:not(:disabled)',
    '.agy-menu-row:not(:disabled)',
    '.mm-row:not(:disabled)',
    '.cmd:not(.at-loading)',
    '.acct-menu-item:not(:disabled)',
    '.acct-harness-opt:not(:disabled)',
  ].join(',');

  let guardCount = 0;
  let exclusiveGestureCount = 0;
  let gestureEpoch = 0;
  let suppressEdgeSwipeUntil = 0;
  let suppressCtxUntil = 0;
  let suppressClickUntil = 0;
  let nativePassthroughUntil = 0;
  let activeSlideSession = null;

  function suppressNextClick(ms = 360) {
    suppressClickUntil = Math.max(suppressClickUntil, Date.now() + Math.max(0, Number(ms) || 0));
  }

  document.addEventListener('click', (e) => {
    if (Date.now() < suppressClickUntil) {
      suppressClickUntil = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  function syncGuardClass() {
    document.documentElement.classList.toggle('agy-lp-guard', guardCount > 0);
  }

  function acquireGuard() {
    guardCount += 1;
    syncGuardClass();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      guardCount = Math.max(0, guardCount - 1);
      syncGuardClass();
    };
  }

  function forceReleaseAllGuards() {
    guardCount = 0;
    exclusiveGestureCount = 0;
    gestureEpoch += 1;
    syncGuardClass();
  }

  function cancelSidebarSwipe(cooldownMs = 220) {
    gestureEpoch += 1;
    if (cooldownMs > 0) {
      suppressEdgeSwipeUntil = Math.max(suppressEdgeSwipeUntil, Date.now() + cooldownMs);
    }
  }

  function claimExclusiveGesture() {
    exclusiveGestureCount += 1;
    gestureEpoch += 1;
    let released = false;
    return (cooldownMs = 240) => {
      if (released) return;
      released = true;
      exclusiveGestureCount = Math.max(0, exclusiveGestureCount - 1);
      gestureEpoch += 1;
      if (cooldownMs > 0) {
        suppressEdgeSwipeUntil = Math.max(suppressEdgeSwipeUntil, Date.now() + cooldownMs);
      }
    };
  }

  function getGestureEpoch() {
    return gestureEpoch;
  }

  function isExclusiveGestureActive() {
    return exclusiveGestureCount > 0
      || Boolean(activeSlideSession)
      || Date.now() < suppressEdgeSwipeUntil
      || Boolean(window.__agyMobileMenuSliding)
      || Boolean(window.__agyMobilePanelResizing);
  }

  function suppressContextMenu(ms = 600) {
    suppressCtxUntil = Math.max(suppressCtxUntil, Date.now() + ms);
  }

  function clearContextMenuSuppression() {
    suppressCtxUntil = 0;
  }

  function isGuardActive() {
    return guardCount > 0 || Date.now() < suppressCtxUntil;
  }

  function isNativePassthrough() {
    return Date.now() < nativePassthroughUntil;
  }

  function setNativePassthrough(ms = 1800) {
    if (ms <= 0) {
      nativePassthroughUntil = 0;
      return;
    }
    nativePassthroughUntil = Math.max(nativePassthroughUntil, Date.now() + ms);
  }

  document.addEventListener('contextmenu', (e) => {
    if (Date.now() < nativePassthroughUntil) return;
    if (guardCount > 0 || Date.now() < suppressCtxUntil) {
      e.preventDefault();
    }
  }, true);

  window.addEventListener('blur', () => {
    forceReleaseAllGuards();
    if (activeSlideSession) activeSlideSession.cancel();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      forceReleaseAllGuards();
      if (activeSlideSession) activeSlideSession.cancel();
    }
  });

  function isSelectableTextHost(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest('button, select, .ctx-menu, .ideas-ctx-menu, .kmenu, .menu, .mobile-resize-hud, .topbar, .toast, [hidden]')) {
      return false;
    }
    try {
      const cs = window.getComputedStyle(el);
      if (cs.userSelect === 'none' || cs.webkitUserSelect === 'none') return false;
      if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    } catch { /* ignore */ }
    return true;
  }

  function caretAtPoint(x, y) {
    try {
      if (typeof document.caretPositionFromPoint === 'function') {
        const pos = document.caretPositionFromPoint(x, y);
        if (pos && pos.offsetNode) return { node: pos.offsetNode, offset: pos.offset || 0 };
      }
    } catch { /* ignore */ }
    try {
      if (typeof document.caretRangeFromPoint === 'function') {
        const range = document.caretRangeFromPoint(x, y);
        if (range && range.startContainer) return { node: range.startContainer, offset: range.startOffset || 0 };
      }
    } catch { /* ignore */ }
    return null;
  }

  function expandWordBounds(text, rawOffset) {
    const str = String(text || '');
    const len = str.length;
    if (!len) return null;
    let idx = Math.max(0, Math.min(len - 1, rawOffset >= len ? len - 1 : rawOffset));
    if (/\s/.test(str[idx])) {
      let l = idx - 1;
      let r = idx + 1;
      while (l >= 0 || r < len) {
        if (r < len && !/\s/.test(str[r])) { idx = r; break; }
        if (l >= 0 && !/\s/.test(str[l])) { idx = l; break; }
        l -= 1;
        r += 1;
      }
      if (/\s/.test(str[idx])) return null;
    }
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      try {
        const seg = new Intl.Segmenter(undefined, { granularity: 'word' });
        for (const part of seg.segment(str)) {
          const s = part.index;
          const e = s + part.segment.length;
          if (idx >= s && idx < e && part.segment.trim()) {
            return [s, e];
          }
        }
      } catch { /* fallback below */ }
    }
    const isWordCh = (ch) => /[\w\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af-]/.test(ch);
    let start = idx;
    let end = idx + 1;
    if (isWordCh(str[idx])) {
      const isAsciiWord = /[\w-]/.test(str[idx]);
      if (isAsciiWord) {
        while (start > 0 && /[\w-]/.test(str[start - 1])) start -= 1;
        while (end < len && /[\w-]/.test(str[end])) end += 1;
      } else {
        // CJK fallback: select a small readable chunk (up to 4 chars) around tap point
        const maxLeft = Math.max(0, idx - 1);
        const maxRight = Math.min(len, idx + 3);
        while (start > maxLeft && isWordCh(str[start - 1]) && !/[\w-]/.test(str[start - 1])) start -= 1;
        while (end < maxRight && isWordCh(str[end]) && !/[\w-]/.test(str[end])) end += 1;
      }
    }
    return start < end ? [start, end] : null;
  }

  function findFirstTextNode(root) {
    if (!root) return null;
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(n) {
          if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_SKIP;
          return isSelectableTextHost(n.parentElement) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        },
      });
      return walker.nextNode();
    } catch {
      return null;
    }
  }

  function handoffToNativeSelection(x, y, originTarget) {
    forceReleaseAllGuards();
    clearContextMenuSuppression();
    setNativePassthrough(1800);
    // Force style recalculation so user-select is immediately restored before creating Selection
    void document.documentElement.offsetHeight;

    if (typeof window.__agyHaptic === 'function') window.__agyHaptic('handoff');
    else try { navigator.vibrate?.([8, 36, 8]); } catch { /* ignore */ }

    // If user held on an editable input/textarea/contenteditable, focus it for native edit menu
    const editable = originTarget?.nodeType === 1
      ? originTarget.closest('input, textarea, [contenteditable="true"]')
      : null;
    if (editable && editable.isConnected) {
      try { editable.focus(); } catch { /* ignore */ }
    }

    const probes = [
      [0, 0], [-14, 0], [14, 0], [0, -14], [0, 14],
      [-28, 0], [28, 0], [0, -28], [0, 28], [-44, 0], [44, 0],
    ];
    let hitText = null;
    let hitOffset = 0;

    for (const [dx, dy] of probes) {
      const px = Math.max(2, Math.min(window.innerWidth - 2, x + dx));
      const py = Math.max(2, Math.min(window.innerHeight - 2, y + dy));
      const c = caretAtPoint(px, py);
      if (!c) continue;
      if (c.node.nodeType === 3 && c.node.nodeValue && c.node.nodeValue.trim() && isSelectableTextHost(c.node.parentElement)) {
        hitText = c.node;
        hitOffset = c.offset;
        break;
      }
      if (c.node.nodeType === 1 && isSelectableTextHost(c.node)) {
        const tn = findFirstTextNode(c.node);
        if (tn) {
          hitText = tn;
          hitOffset = 0;
          break;
        }
      }
    }

    if (!hitText && originTarget?.nodeType === 1 && isSelectableTextHost(originTarget)) {
      const tn = findFirstTextNode(originTarget);
      if (tn) {
        hitText = tn;
        hitOffset = 0;
      }
    }

    if (!hitText) return false;
    const bounds = expandWordBounds(hitText.nodeValue, hitOffset);
    if (!bounds) return false;
    try {
      const range = document.createRange();
      range.setStart(hitText, bounds[0]);
      range.setEnd(hitText, bounds[1]);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  function placeSubmenu(subEl, parentMenuEl, rowEl) {
    if (!subEl || !parentMenuEl || !rowEl) return;
    const mr = parentMenuEl.getBoundingClientRect();
    const rr = rowEl.getBoundingClientRect();
    const sw = subEl.offsetWidth || 136;
    const sh = subEl.offsetHeight || 120;
    const vp = window.AgyUI?.getVisualViewportRect?.() || {
      left: 0,
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
    };
    const pad = 8;
    let left;
    if (mr.right + 6 + sw <= vp.right - pad) {
      left = mr.right + 6;
    } else if (mr.left - sw - 6 >= vp.left + pad) {
      left = mr.left - sw - 6;
    } else {
      const roomRight = vp.right - mr.right;
      const roomLeft = mr.left - vp.left;
      left = roomRight >= roomLeft ? Math.max(vp.left + pad, vp.right - sw - pad) : (vp.left + pad);
    }
    const top = Math.max(vp.top + pad, Math.min(rr.top - 4, vp.bottom - sh - pad));
    subEl.style.left = Math.round(left) + 'px';
    subEl.style.top = Math.round(top) + 'px';
  }

  // 在主菜单与子菜单之间的悬空缝隙铺一层透明悬停桥，避免斜向/慢速移动时触发 mouseleave 误关子菜单
  function placeSubmenuWithBridge(subEl, parentMenuEl, rowEl, bridgeEl) {
    if (!subEl || !parentMenuEl || !rowEl) return;
    placeSubmenu(subEl, parentMenuEl, rowEl);
    if (!bridgeEl) return;
    const mr = parentMenuEl.getBoundingClientRect();
    const rr = rowEl.getBoundingClientRect();
    const sr = subEl.getBoundingClientRect();
    if (sr.left >= mr.right - 1) {
      bridgeEl.style.left = `${Math.round(mr.right)}px`;
      bridgeEl.style.width = `${Math.max(6, Math.round(sr.left - mr.right))}px`;
    } else if (sr.right <= mr.left + 1) {
      bridgeEl.style.left = `${Math.round(sr.right)}px`;
      bridgeEl.style.width = `${Math.max(6, Math.round(mr.left - sr.right))}px`;
    } else {
      bridgeEl.style.width = '0px';
      bridgeEl.style.height = '0px';
      return;
    }
    const y1 = Math.max(mr.top, Math.min(rr.top, sr.top));
    const y2 = Math.min(mr.bottom, Math.max(rr.bottom, sr.bottom));
    bridgeEl.style.top = `${Math.round(y1)}px`;
    bridgeEl.style.height = `${Math.max(24, Math.round(y2 - y1))}px`;
  }

  function findScrollableParent(node, stopEl) {
    let cur = node;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.scrollHeight > cur.clientHeight + 2) {
        try {
          const ov = window.getComputedStyle(cur).overflowY;
          if (ov === 'auto' || ov === 'scroll' || ov === 'overlay') return cur;
        } catch { /* ignore */ }
      }
      if (cur === stopEl) break;
      cur = cur.parentElement;
    }
    return null;
  }

  function defaultActivateSlideItem(itemEl) {
    if (!itemEl || !itemEl.isConnected) return;
    if (typeof itemEl._agySlideActivate === 'function') {
      itemEl._agySlideActivate();
      return;
    }
    if (itemEl.classList.contains('kmenu-model-row')) {
      const pick = itemEl.querySelector('.km-model-pick');
      if (pick) { pick.click(); return; }
    }
    itemEl.click();
  }

  function startSlideSession({
    inputKind = 'touch',
    startX = 0,
    startY = 0,
    originTarget = null,
    getContainers,
    itemSelector = DEFAULT_ITEM_SEL,
    requireMovePx = 6,
    nativeHandoffMs = 0,
    onNativeHandoff = null,
    onHoverItem = null,
    onSelect = null,
    onReleaseOutside = null,
    onCancel = null,
    onEnd = null,
    drillDwellMs = 420,
    subOpenDwellMs = 110,
    alreadyMoved = false,
    fallbackClickOnUnmoved = false,
  } = {}) {
    if (activeSlideSession) activeSlideSession.cancel();

    const releaseGuard = acquireGuard();
    const releaseExclusive = claimExclusiveGesture();
    window.__agyMobileMenuSliding = true;

    const OUTSIDE_CANCEL_PX = 18;
    let ended = false;
    let moved = Boolean(alreadyMoved);
    let hoverEl = null;
    let dwellTimer = null;
    let idleTimer = null;
    let scrollRaf = 0;
    let lastX = startX;
    let lastY = startY;
    let anchorX = startX;
    let anchorY = startY;
    let idleAnchorX = startX;
    let idleAnchorY = startY;
    let maxMoveDist = 0;

    const getAllContainers = () => {
      try {
        const list = typeof getContainers === 'function' ? getContainers() : [];
        return (Array.isArray(list) ? list : [list]).filter((n) => n && n.isConnected && !n.hidden);
      } catch {
        return [];
      }
    };

    const isPointInContainers = (x, y) => {
      const containers = getAllContainers();
      if (!containers.length) return false;
      for (let i = 0; i < containers.length; i += 1) {
        const r = containers[i].getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          return true;
        }
      }
      return false;
    };

    let enteredContainer = isPointInContainers(startX, startY);

    const clearDwell = () => {
      if (dwellTimer) { clearTimeout(dwellTimer); dwellTimer = null; }
    };

    const clearIdle = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };

    const stopAutoScroll = () => {
      if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
    };

    const clearHover = () => {
      clearDwell();
      if (hoverEl) {
        hoverEl.classList.remove('is-slide-hover');
        hoverEl = null;
      }
    };

    const armIdleHandoff = () => {
      clearIdle();
      if (!nativeHandoffMs || nativeHandoffMs <= 0 || inputKind !== 'touch') return;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (ended) return;
        if (!getAllContainers().length) {
          cleanup(true);
          return;
        }
        const hx = lastX;
        const hy = lastY;
        const tgt = originTarget;
        cleanup(false);
        if (typeof onNativeHandoff === 'function') {
          onNativeHandoff(hx, hy, tgt);
        } else {
          handoffToNativeSelection(hx, hy, tgt);
        }
      }, nativeHandoffMs);
    };

    const setHover = (nextEl, { openSubNow = false } = {}) => {
      if (nextEl === hoverEl) {
        if (openSubNow && hoverEl && typeof hoverEl._agyOpenSub === 'function') {
          clearDwell();
          try { hoverEl._agyOpenSub(); } catch { /* ignore */ }
        }
        return;
      }
      const prev = hoverEl;
      clearHover();
      if (!nextEl) {
        if (typeof onHoverItem === 'function') onHoverItem(null, prev);
        return;
      }
      hoverEl = nextEl;
      hoverEl.classList.add('is-slide-hover');
      if (inputKind === 'touch') {
        if (typeof window.__agyHaptic === 'function') window.__agyHaptic('step');
        else try { navigator.vibrate?.(6); } catch { /* ignore */ }
      }
      if (typeof onHoverItem === 'function') {
        onHoverItem(hoverEl, prev);
      }
      // Cascading submenu support (e.g. model thinking efforts)
      if (typeof hoverEl._agyOpenSub === 'function') {
        const targetRow = hoverEl;
        if (openSubNow) {
          try { targetRow._agyOpenSub(); } catch { /* ignore */ }
        } else {
          dwellTimer = setTimeout(() => {
            dwellTimer = null;
            if (ended || hoverEl !== targetRow || !targetRow.isConnected) return;
            try { targetRow._agyOpenSub(); } catch { /* ignore */ }
          }, subOpenDwellMs);
        }
      } else if (hoverEl.dataset?.agyCloseSub === '1' && typeof hoverEl._agyCloseSub === 'function') {
        try { hoverEl._agyCloseSub(); } catch { /* ignore */ }
      } else if (hoverEl.classList.contains('has-sub') || hoverEl.classList.contains('page-ctx-back')) {
        // Drill-down mobile submenu (e.g. blank page context menu)
        const targetRow = hoverEl;
        dwellTimer = setTimeout(() => {
          dwellTimer = null;
          if (ended || hoverEl !== targetRow || !targetRow.isConnected) return;
          clearHover();
          moved = false;
          anchorX = lastX;
          anchorY = lastY;
          targetRow.click();
          if (inputKind === 'touch') {
            if (typeof window.__agyHaptic === 'function') window.__agyHaptic('select');
            else try { navigator.vibrate?.(10); } catch { /* ignore */ }
          }
        }, drillDwellMs);
      }
    };

    const hitTestPoint = (x, y) => {
      const containers = getAllContainers();
      if (!containers.length) return null;
      const hit = document.elementFromPoint(x, y);
      if (!hit) return null;
      // Prefer submenu container if both overlap
      for (let i = containers.length - 1; i >= 0; i -= 1) {
        const c = containers[i];
        if (!c.contains(hit)) continue;
        const item = hit.closest(itemSelector);
        if (item && c.contains(item)) return item;
        return null;
      }
      return null;
    };

    const tickAutoScroll = () => {
      scrollRaf = 0;
      if (ended) return;
      const containers = getAllContainers();
      let scrolled = false;
      for (let i = containers.length - 1; i >= 0; i -= 1) {
        const c = containers[i];
        const sc = findScrollableParent(c.querySelector('.kmenu-list, .agy-menu-list, .mm-list') || c, c) || (c.scrollHeight > c.clientHeight + 2 ? c : null);
        if (!sc) continue;
        const r = sc.getBoundingClientRect();
        if (lastX < r.left - 24 || lastX > r.right + 24) continue;
        const edge = 28;
        let dy = 0;
        if (lastY >= r.top - 16 && lastY < r.top + edge && sc.scrollTop > 0) {
          dy = -Math.max(2, Math.round(((r.top + edge - lastY) / edge) * 7));
        } else if (lastY <= r.bottom + 16 && lastY > r.bottom - edge && sc.scrollTop + sc.clientHeight < sc.scrollHeight) {
          dy = Math.max(2, Math.round(((lastY - (r.bottom - edge)) / edge) * 7));
        }
        if (dy !== 0) {
          sc.scrollTop += dy;
          scrolled = true;
          const item = hitTestPoint(lastX, lastY);
          if (item !== hoverEl) setHover(item);
          break;
        }
      }
      if (scrolled) {
        scrollRaf = requestAnimationFrame(tickAutoScroll);
      }
    };

    const onMovePoint = (x, y, ev) => {
      if (ended) return;
      if (!getAllContainers().length) {
        cleanup(true);
        return;
      }
      if (ev && ev.cancelable) ev.preventDefault();
      lastX = x;
      lastY = y;
      const dist = Math.hypot(x - anchorX, y - anchorY);
      if (dist > maxMoveDist) maxMoveDist = dist;
      if (!moved && dist >= requireMovePx) {
        moved = true;
      }
      if (!enteredContainer && isPointInContainers(x, y)) {
        enteredContainer = true;
      }
      if (nativeHandoffMs > 0 && Math.hypot(x - idleAnchorX, y - idleAnchorY) >= IDLE_JITTER_PX) {
        idleAnchorX = x;
        idleAnchorY = y;
        armIdleHandoff();
      }
      if (moved) {
        const item = hitTestPoint(x, y);
        setHover(item);
        if (!scrollRaf) scrollRaf = requestAnimationFrame(tickAutoScroll);
      }
    };

    const onTouchMove = (e) => {
      if (!e.touches.length) return;
      const t = e.touches[0];
      onMovePoint(t.clientX, t.clientY, e);
    };

    const onMouseMove = (e) => {
      if ((e.buttons & 1) === 0) {
        finishRelease(e);
        return;
      }
      onMovePoint(e.clientX, e.clientY, e);
    };

    const finishRelease = (ev) => {
      if (ended) return;
      if (ev) {
        const pt = inputKind === 'touch' ? (ev.changedTouches?.[0] || null) : ev;
        if (pt && Number.isFinite(pt.clientX) && Number.isFinite(pt.clientY)) {
          lastX = pt.clientX;
          lastY = pt.clientY;
          const dist = Math.hypot(lastX - anchorX, lastY - anchorY);
          if (dist > maxMoveDist) maxMoveDist = dist;
          if (!moved && dist >= requireMovePx) moved = true;
          if (!enteredContainer && isPointInContainers(lastX, lastY)) {
            enteredContainer = true;
          }
          if (moved) {
            const item = hitTestPoint(lastX, lastY);
            if (item !== hoverEl) setHover(item);
          }
        }
      }
      const chosen = moved ? hoverEl : (fallbackClickOnUnmoved ? hitTestPoint(lastX, lastY) : null);
      const insideOnRelease = isPointInContainers(lastX, lastY);
      const shouldCancelOutside = !chosen
        && typeof onReleaseOutside === 'function'
        && !insideOnRelease
        && (
          (enteredContainer && (moved || alreadyMoved))
          || maxMoveDist >= OUTSIDE_CANCEL_PX
        );
      if (inputKind === 'touch') {
        if (ev && ev.cancelable) ev.preventDefault();
        suppressContextMenu(380);
      }
      cleanup(false);
      if (chosen && chosen.isConnected) {
        if (typeof onSelect === 'function') onSelect(chosen);
        else defaultActivateSlideItem(chosen);
      } else if (shouldCancelOutside) {
        try { onReleaseOutside(); } catch { /* ignore */ }
      }
    };

    const onTouchCancel = () => {
      if (ended) return;
      cleanup(true);
    };

    const cleanup = (wasCancelled) => {
      if (ended) return;
      ended = true;
      clearIdle();
      clearDwell();
      stopAutoScroll();
      clearHover();
      window.__agyMobileMenuSliding = false;
      if (activeSlideSession === api) activeSlideSession = null;
      if (inputKind === 'touch') {
        document.removeEventListener('touchmove', onTouchMove, true);
        document.removeEventListener('touchend', finishRelease, true);
        document.removeEventListener('touchcancel', onTouchCancel, true);
      } else {
        document.removeEventListener('mousemove', onMouseMove, true);
        document.removeEventListener('mouseup', finishRelease, true);
      }
      releaseGuard();
      releaseExclusive(260);
      if (wasCancelled && typeof onCancel === 'function') onCancel();
      if (typeof onEnd === 'function') onEnd();
    };

    if (inputKind === 'touch') {
      document.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
      document.addEventListener('touchend', finishRelease, { capture: true, passive: false });
      document.addEventListener('touchcancel', onTouchCancel, { capture: true, passive: true });
    } else {
      document.addEventListener('mousemove', onMouseMove, true);
      document.addEventListener('mouseup', finishRelease, true);
    }

    armIdleHandoff();

    const syncPoint = (x, y, opts) => {
      if (ended) return;
      lastX = x;
      lastY = y;
      const item = hitTestPoint(x, y);
      setHover(item, opts);
    };

    const api = {
      cancel: () => cleanup(true),
      end: () => cleanup(false),
      isActive: () => !ended,
      syncPoint,
    };
    activeSlideSession = api;
    return api;
  }

  /**
   * Bind press-and-hold -> open menu -> slide -> release-to-select on any trigger button.
   * Works seamlessly for both touch and desktop mouse while preserving normal short click/tap.
   */
  function bindTriggerSlideMenu(triggerEl, {
    open,
    close = null,
    isOpen,
    getContainers,
    itemSelector = DEFAULT_ITEM_SEL,
    holdMs = TRIGGER_HOLD_MS,
    allowImmediateMouseDrag = false,
  } = {}) {
    if (!triggerEl || triggerEl.dataset.agySlideTriggerBound === '1') return;
    triggerEl.dataset.agySlideTriggerBound = '1';

    triggerEl.addEventListener('click', (ev) => {
      if (Date.now() < (triggerEl._agySuppressClickUntil || 0)) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    }, true);

    // Touch press-hold-slide-release
    let tTimer = 0;
    let tX = 0;
    let tY = 0;
    let tReleaseGuard = null;
    const clearTouchHold = () => {
      if (tTimer) { clearTimeout(tTimer); tTimer = 0; }
      if (tReleaseGuard) { tReleaseGuard(); tReleaseGuard = null; }
    };

    triggerEl.addEventListener('touchstart', (e) => {
      clearTouchHold();
      if (triggerEl.disabled || e.touches.length !== 1) return;
      const t = e.touches[0];
      tX = t.clientX;
      tY = t.clientY;
      tReleaseGuard = acquireGuard();
      tTimer = setTimeout(() => {
        tTimer = 0;
        const releaseHoldGuard = tReleaseGuard;
        tReleaseGuard = null;
        if (!triggerEl.isConnected || triggerEl.disabled) {
          releaseHoldGuard?.();
          return;
        }
        triggerEl._agySuppressClickUntil = Date.now() + 550;
        suppressContextMenu(550);
        if (typeof isOpen !== 'function' || !isOpen()) {
          try { open?.(); } catch { /* ignore */ }
        }
        if (typeof window.__agyHaptic === 'function') window.__agyHaptic('select');
        else try { navigator.vibrate?.(10); } catch { /* ignore */ }
        const session = startSlideSession({
          inputKind: 'touch',
          startX: tX,
          startY: tY,
          originTarget: triggerEl,
          getContainers,
          itemSelector,
          requireMovePx: 6,
          nativeHandoffMs: 0,
          onReleaseOutside: close,
          onEnd: () => {
            triggerEl._agySuppressClickUntil = Math.max(triggerEl._agySuppressClickUntil || 0, Date.now() + 550);
            releaseHoldGuard?.();
          },
        });
        if (!session) releaseHoldGuard?.();
      }, holdMs);
    }, { passive: true });

    triggerEl.addEventListener('touchmove', (e) => {
      if (!tTimer || !e.touches.length) return;
      const t = e.touches[0];
      if (Math.hypot(t.clientX - tX, t.clientY - tY) > 10) clearTouchHold();
    }, { passive: true });
    triggerEl.addEventListener('touchend', clearTouchHold, { passive: true });
    triggerEl.addEventListener('touchcancel', clearTouchHold, { passive: true });

    // Desktop mouse press-hold-slide-release
    let mTimer = 0;
    let mX = 0;
    let mY = 0;
    let mDown = false;
    const clearMouseHold = () => {
      mDown = false;
      if (mTimer) { clearTimeout(mTimer); mTimer = 0; }
      document.removeEventListener('mousemove', onMousePreMove, true);
      document.removeEventListener('mouseup', clearMouseHold, true);
    };
    const triggerMouseSlide = (curX, curY) => {
      clearMouseHold();
      if (!triggerEl.isConnected || triggerEl.disabled) return;
      triggerEl._agySuppressClickUntil = Date.now() + 500;
      if (typeof isOpen !== 'function' || !isOpen()) {
        try { open?.(); } catch { /* ignore */ }
      }
      startSlideSession({
        inputKind: 'mouse',
        startX: curX,
        startY: curY,
        originTarget: triggerEl,
        getContainers,
        itemSelector,
        requireMovePx: 6,
        nativeHandoffMs: 0,
        onReleaseOutside: close,
        onEnd: () => {
          triggerEl._agySuppressClickUntil = Math.max(triggerEl._agySuppressClickUntil || 0, Date.now() + 550);
        },
      });
    };
    const onMousePreMove = (e) => {
      if (!mDown) return;
      const dist = Math.hypot(e.clientX - mX, e.clientY - mY);
      if (dist > 6) {
        if (allowImmediateMouseDrag) triggerMouseSlide(e.clientX, e.clientY);
        else clearMouseHold();
      }
    };
    triggerEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || triggerEl.disabled) return;
      clearMouseHold();
      mDown = true;
      mX = e.clientX;
      mY = e.clientY;
      document.addEventListener('mousemove', onMousePreMove, true);
      document.addEventListener('mouseup', clearMouseHold, true);
      mTimer = setTimeout(() => {
        if (mDown) triggerMouseSlide(mX, mY);
      }, holdMs);
    });
  }

  /**
   * Enable press-and-hold slide-to-select INSIDE an already-open menu/list container.
   * Preserves quick tap (click) and quick swipe (scroll).
   */
  function attachMenuSlideSelect(menuEl, {
    getContainers,
    itemSelector = DEFAULT_ITEM_SEL,
    holdMs = 190,
    ignoreSelector = 'input, textarea, .km-star, .mm-star',
    requireMovePx = 0,
    nativeHandoffMs = 0,
    onNativeHandoff = null,
    onSelect = null,
    close = null,
  } = {}) {
    if (!menuEl || menuEl.dataset.agySlideMenuBound === '1' || menuEl.querySelector('.agy-menu-list.is-sortable')) return;
    menuEl.dataset.agySlideMenuBound = '1';
    const resolveContainers = typeof getContainers === 'function' ? getContainers : () => [menuEl];
    const minMovePx = Math.max(0, Number(requireMovePx) || 0);

    let tTimer = 0;
    let tStartX = 0;
    let tStartY = 0;
    let tX = 0;
    let tY = 0;
    let tTarget = null;
    const clearTouch = () => {
      if (tTimer) { clearTimeout(tTimer); tTimer = 0; }
    };

    menuEl.addEventListener('touchstart', (e) => {
      clearTouch();
      if (activeSlideSession || e.touches.length !== 1) return;
      const tgt = e.target && e.target.nodeType === 1 ? e.target : null;
      if (!tgt || (ignoreSelector && tgt.closest(ignoreSelector))) return;
      const t = e.touches[0];
      tStartX = t.clientX;
      tStartY = t.clientY;
      tX = tStartX;
      tY = tStartY;
      tTarget = tgt;
      tTimer = setTimeout(() => {
        tTimer = 0;
        if (!menuEl.isConnected || menuEl.hidden || activeSlideSession) return;
        suppressContextMenu(500);
        if (typeof window.__agyHaptic === 'function') window.__agyHaptic('tap');
        else try { navigator.vibrate?.(8); } catch { /* ignore */ }
        const session = startSlideSession({
          inputKind: 'touch',
          startX: tX,
          startY: tY,
          originTarget: tTarget,
          getContainers: resolveContainers,
          itemSelector,
          requireMovePx: minMovePx,
          alreadyMoved: minMovePx <= 0,
          fallbackClickOnUnmoved: true,
          nativeHandoffMs,
          onNativeHandoff,
          onSelect,
          onReleaseOutside: close,
        });
        // Immediately highlight item under finger only when no initial movement threshold is required
        if (session && minMovePx <= 0) {
          session.syncPoint(tX, tY, { openSubNow: true });
        }
      }, holdMs);
    }, { passive: true });

    menuEl.addEventListener('touchmove', (e) => {
      if (!tTimer || !e.touches.length) return;
      const t = e.touches[0];
      tX = t.clientX;
      tY = t.clientY;
      if (Math.hypot(tX - tStartX, tY - tStartY) > 10) clearTouch();
    }, { passive: true });
    menuEl.addEventListener('touchend', clearTouch, { passive: true });
    menuEl.addEventListener('touchcancel', clearTouch, { passive: true });

    // Desktop mouse press-and-drag inside already-open menu
    let mTimer = 0;
    let mX = 0;
    let mY = 0;
    let mDown = false;
    const clearMouse = () => {
      mDown = false;
      if (mTimer) { clearTimeout(mTimer); mTimer = 0; }
      document.removeEventListener('mousemove', onMousePre, true);
      document.removeEventListener('mouseup', clearMouse, true);
    };
    const onMousePre = (e) => {
      if (!mDown) return;
      if (Math.hypot(e.clientX - mX, e.clientY - mY) > 8) {
        const sx = e.clientX;
        const sy = e.clientY;
        clearMouse();
        if (!menuEl.isConnected || menuEl.hidden || activeSlideSession) return;
        startSlideSession({
          inputKind: 'mouse',
          startX: sx,
          startY: sy,
          originTarget: e.target,
          getContainers: resolveContainers,
          itemSelector,
          requireMovePx: 0,
          alreadyMoved: true,
          nativeHandoffMs: 0,
          onSelect,
          onReleaseOutside: close,
        });
      }
    };
    menuEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || activeSlideSession) return;
      const tgt = e.target && e.target.nodeType === 1 ? e.target : null;
      if (!tgt || (ignoreSelector && tgt.closest(ignoreSelector))) return;
      clearMouse();
      mDown = true;
      mX = e.clientX;
      mY = e.clientY;
      document.addEventListener('mousemove', onMousePre, true);
      document.addEventListener('mouseup', clearMouse, true);
      mTimer = setTimeout(() => {
        if (!mDown) return;
        clearMouse();
        if (!menuEl.isConnected || menuEl.hidden || activeSlideSession) return;
        const session = startSlideSession({
          inputKind: 'mouse',
          startX: mX,
          startY: mY,
          originTarget: tgt,
          getContainers: resolveContainers,
          itemSelector,
          requireMovePx: 0,
          alreadyMoved: true,
          nativeHandoffMs: 0,
          onSelect,
          onReleaseOutside: close,
        });
        session?.syncPoint(mX, mY);
      }, holdMs);
    });
  }

  /**
   * Bind mobile long-press -> custom popup + slide-to-select + 2s idle native handoff.
   */
  function attachLongPressMenu(targetEl, {
    holdMs = LONG_PRESS_MS,
    nativeHandoffMs = NATIVE_HANDOFF_MS,
    shouldStart = null,
    onHoldStart = null,
    onHoldCancel = null,
    open,
    close,
    getContainers,
    itemSelector = DEFAULT_ITEM_SEL,
    onSelect = null,
  } = {}) {
    if (!targetEl || targetEl.dataset.agyLpMenuBound === '1') return;
    targetEl.dataset.agyLpMenuBound = '1';

    targetEl.addEventListener('click', (ev) => {
      if (Date.now() < (targetEl._suppressClickUntil || 0)) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    }, true);

    let timer = 0;
    let sx = 0;
    let sy = 0;
    let curX = 0;
    let curY = 0;
    let startTgt = null;
    let releaseHoldGuard = null;
    let docListening = false;

    const onDocTouchMove = (e) => {
      if (!timer || !e.touches.length) return;
      const t = e.touches[0];
      curX = t.clientX;
      curY = t.clientY;
      if (Math.hypot(curX - sx, curY - sy) > 10) clearHold(true);
    };
    const onDocTouchEnd = () => clearHold(true);

    const detachDocHold = () => {
      if (!docListening) return;
      docListening = false;
      document.removeEventListener('touchmove', onDocTouchMove, true);
      document.removeEventListener('touchend', onDocTouchEnd, true);
      document.removeEventListener('touchcancel', onDocTouchEnd, true);
    };

    const clearHold = (notifyCancel = false) => {
      const wasPending = Boolean(timer || releaseHoldGuard);
      if (timer) { clearTimeout(timer); timer = 0; }
      detachDocHold();
      if (releaseHoldGuard) { releaseHoldGuard(); releaseHoldGuard = null; }
      if (notifyCancel && wasPending && typeof onHoldCancel === 'function') {
        try { onHoldCancel(); } catch { /* ignore */ }
      }
    };

    targetEl.addEventListener('touchstart', (e) => {
      clearHold(false);
      if (isNativePassthrough() || e.touches.length !== 1) return;
      const tgt = e.target && e.target.nodeType === 1 ? e.target : targetEl;
      if (typeof shouldStart === 'function' && !shouldStart(tgt, e)) return;
      const t = e.touches[0];
      sx = t.clientX;
      sy = t.clientY;
      curX = sx;
      curY = sy;
      startTgt = tgt;
      releaseHoldGuard = acquireGuard();
      if (typeof onHoldStart === 'function') {
        try { onHoldStart(tgt, e); } catch { /* ignore */ }
      }
      if (!docListening) {
        docListening = true;
        document.addEventListener('touchmove', onDocTouchMove, { capture: true, passive: true });
        document.addEventListener('touchend', onDocTouchEnd, { capture: true, passive: true });
        document.addEventListener('touchcancel', onDocTouchEnd, { capture: true, passive: true });
      }
      timer = setTimeout(() => {
        timer = 0;
        detachDocHold();
        const rel = releaseHoldGuard;
        releaseHoldGuard = null;
        if (!targetEl.isConnected || isNativePassthrough()) {
          rel?.();
          if (typeof onHoldCancel === 'function') {
            try { onHoldCancel(); } catch { /* ignore */ }
          }
          return;
        }
        if (typeof shouldStart === 'function' && !shouldStart(startTgt, e)) {
          rel?.();
          if (typeof onHoldCancel === 'function') {
            try { onHoldCancel(); } catch { /* ignore */ }
          }
          return;
        }
        targetEl._suppressClickUntil = Date.now() + 950;
        window.__agySuppressOutsideMenuUntil = Date.now() + 800;
        suppressContextMenu(1400);
        if (typeof window.__agyHaptic === 'function') window.__agyHaptic('longpress');
        else try { navigator.vibrate?.(12); } catch { /* ignore */ }
        try { open?.(curX, curY, startTgt); } catch { /* ignore */ }
        const resolvedHandoffMs = typeof nativeHandoffMs === 'function'
          ? Math.max(0, Number(nativeHandoffMs(startTgt) || 0))
          : Math.max(0, Number(nativeHandoffMs || 0));
        startSlideSession({
          inputKind: 'touch',
          startX: curX,
          startY: curY,
          originTarget: startTgt,
          getContainers,
          itemSelector,
          requireMovePx: 8,
          nativeHandoffMs: resolvedHandoffMs,
          onNativeHandoff: (hx, hy, orig) => {
            try { close?.(); } catch { /* ignore */ }
            rel?.();
            handoffToNativeSelection(hx, hy, orig);
          },
          onSelect,
          onReleaseOutside: close,
          onEnd: () => {
            targetEl._suppressClickUntil = Math.max(targetEl._suppressClickUntil || 0, Date.now() + 550);
            window.__agySuppressOutsideMenuUntil = Math.max(window.__agySuppressOutsideMenuUntil || 0, Date.now() + 480);
            rel?.();
            if (typeof onHoldCancel === 'function') {
              try { onHoldCancel(); } catch { /* ignore */ }
            }
          },
        });
      }, holdMs);
    }, { passive: true });
  }

  /**
   * Enable press-and-slide selection across horizontal segmented buttons (.seg).
   */
  function attachSegmentedSlide(segEl) {
    if (!segEl || segEl.dataset.agySegSlideBound === '1') return;
    segEl.dataset.agySegSlideBound = '1';

    let tracking = false;
    let active = false;
    let sx = 0;
    let sy = 0;
    let hoverBtn = null;
    let holdTimer = 0;
    let releaseGuard = null;
    let releaseExclusive = null;

    const clearHover = () => {
      if (hoverBtn) { hoverBtn.classList.remove('is-slide-hover'); hoverBtn = null; }
    };
    const cleanup = () => {
      tracking = false;
      active = false;
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; }
      clearHover();
      if (releaseGuard) { releaseGuard(); releaseGuard = null; }
      if (releaseExclusive) { releaseExclusive(240); releaseExclusive = null; }
      document.removeEventListener('touchmove', onTouchMove, true);
      document.removeEventListener('touchend', onTouchEnd, true);
      document.removeEventListener('touchcancel', cleanup, true);
    };
    const updateHit = (x, y) => {
      const hit = document.elementFromPoint(x, y);
      const btn = hit && segEl.contains(hit) ? hit.closest('button:not(:disabled)') : null;
      if (btn !== hoverBtn) {
        clearHover();
        if (btn) {
          hoverBtn = btn;
          hoverBtn.classList.add('is-slide-hover');
          segEl._agyPreviewThumb?.(btn);
          if (typeof window.__agyHaptic === 'function') window.__agyHaptic('step');
          else try { navigator.vibrate?.(5); } catch { /* ignore */ }
        }
      }
    };
    const onTouchMove = (e) => {
      if (!tracking || !e.touches.length) return;
      const t = e.touches[0];
      const dx = t.clientX - sx;
      const dy = t.clientY - sy;
      if (!active) {
        if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
          cleanup();
          return;
        }
        if (Math.abs(dx) >= 8 && Math.abs(dx) >= Math.abs(dy)) {
          active = true;
          if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; }
          if (!releaseGuard) releaseGuard = acquireGuard();
          if (!releaseExclusive) releaseExclusive = claimExclusiveGesture();
        } else {
          return;
        }
      }
      if (e.cancelable) e.preventDefault();
      updateHit(t.clientX, t.clientY);
    };
    const onTouchEnd = (e) => {
      const chosen = active ? hoverBtn : null;
      if (chosen && chosen.isConnected && e?.cancelable) e.preventDefault();
      cleanup();
      if (chosen && chosen.isConnected) {
        chosen.click();
        segEl._agySyncThumb?.(false);
      } else {
        segEl._agySyncThumb?.(false);
      }
    };
    segEl.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      sx = t.clientX;
      sy = t.clientY;
      tracking = true;
      active = false;
      holdTimer = setTimeout(() => {
        holdTimer = 0;
        if (!tracking) return;
        active = true;
        releaseGuard = acquireGuard();
        if (!releaseExclusive) releaseExclusive = claimExclusiveGesture();
        updateHit(sx, sy);
      }, 180);
      document.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
      document.addEventListener('touchend', onTouchEnd, { capture: true, passive: false });
      document.addEventListener('touchcancel', cleanup, { capture: true, passive: true });
    }, { passive: true });
  }

  function cancelActiveSlideSession() {
    if (activeSlideSession) {
      const s = activeSlideSession;
      activeSlideSession = null;
      try { s.cancel(); } catch { /* ignore */ }
    }
  }

  window.AgyTouch = Object.freeze({
    NATIVE_HANDOFF_MS,
    TRIGGER_HOLD_MS,
    LONG_PRESS_MS,
    IDLE_JITTER_PX,
    DEFAULT_ITEM_SEL,
    acquireGuard,
    forceReleaseAllGuards,
    claimExclusiveGesture,
    cancelSidebarSwipe,
    cancelActiveSlideSession,
    getGestureEpoch,
    isExclusiveGestureActive,
    suppressContextMenu,
    suppressNextClick,
    clearContextMenuSuppression,
    isGuardActive,
    isNativePassthrough,
    setNativePassthrough,
    handoffToNativeSelection,
    placeSubmenu,
    placeSubmenuWithBridge,
    startSlideSession,
    bindTriggerSlideMenu,
    attachMenuSlideSelect,
    attachLongPressMenu,
    attachSegmentedSlide,
  });
})();
