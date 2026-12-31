let barPopoverObserver = null;
let barPopoverResizeBound = false;

function syncSingleBarPopover(pop) {
  const bar = $('bgAgentsBar');
  if (!pop || !bar || bar.hidden) return;
  const barRect = bar.getBoundingClientRect();
  if (!barRect.width) return;
  const pad = 12;
  const maxVpW = Math.max(240, window.innerWidth - pad * 2);
  const baseMinW = pop.id === 'usagePopover' ? 430 : 340;
  const comfortMinW = Math.min(baseMinW, maxVpW);
  const targetWidth = Math.max(comfortMinW, Math.min(barRect.width, maxVpW));
  const rawLeft = barRect.width < targetWidth
    ? (barRect.left + barRect.width / 2 - targetWidth / 2)
    : barRect.left;
  const targetLeftViewport = Math.max(pad, Math.min(rawLeft, window.innerWidth - pad - targetWidth));
  const parentEl = pop.offsetParent || pop.parentElement || bar;
  window.AgyResizable?.ensureHandles?.(pop);
  if (window.AgyResizable?.applyBarPopoverSize?.(pop, {
    anchorLeftViewport: targetLeftViewport,
    parentEl,
    autoWidth: targetWidth,
  })) {
    return;
  }
  const parentRect = parentEl.getBoundingClientRect();
  const relLeft = targetLeftViewport - (parentRect.left + (parentEl.clientLeft || 0));
  pop.style.left = `${relLeft.toFixed(1)}px`;
  pop.style.right = 'auto';
  pop.style.width = `${targetWidth.toFixed(1)}px`;
  pop.style.maxWidth = `${targetWidth.toFixed(1)}px`;
  pop.classList.toggle('is-narrow', targetWidth < 460);
  pop.classList.toggle('is-compact', targetWidth < 340);
}

function syncBarPopoversGeometry() {
  const usagePop = $('usagePopover');
  if (usagePop && !usagePop.hidden) syncSingleBarPopover(usagePop);
  const ideasPop = $('ideasPopover');
  if (ideasPop && !ideasPop.hidden && !ideasPop.classList.contains('is-floating-fallback')) {
    syncSingleBarPopover(ideasPop);
  }
  if (ideasPop && !ideasPop.hidden) window.AgyIdeas?.syncPopoverViewportFit?.();
  const bgaPop = $('bgAgentsPopover');
  if (bgaPop && !bgaPop.hidden) syncSingleBarPopover(bgaPop);
  const ctxPop = $('ctxPopover');
  if (ctxPop && !ctxPop.hidden && ctxPop.parentElement === $('bgAgentsBar')) syncSingleBarPopover(ctxPop);
  const promptsPop = $('promptsPopover');
  if (promptsPop && !promptsPop.hidden && promptsPop.parentElement === $('bgAgentsBar')) syncSingleBarPopover(promptsPop);
  const pmEditPop = document.querySelector('.pm-quick-editor:not([hidden])');
  if (pmEditPop && pmEditPop.parentElement === $('bgAgentsBar')) syncSingleBarPopover(pmEditPop);
  const fieldMenu = document.querySelector('.kmenu.composer-bar-ctx-menu');
  const bar = $('bgAgentsBar');
  if (fieldMenu && bar && !bar.hidden) {
    const barRect = bar.getBoundingClientRect();
    if (barRect.width) {
      const pad = 12;
      const targetW = Math.max(180, Math.min(barRect.width, window.innerWidth - pad * 2));
      const targetLeft = Math.max(pad, Math.min(barRect.left, window.innerWidth - pad - targetW));
      fieldMenu.style.width = `${targetW.toFixed(1)}px`;
      fieldMenu.style.maxWidth = `${targetW.toFixed(1)}px`;
      fieldMenu.style.left = `${targetLeft.toFixed(1)}px`;
      fieldMenu.style.right = 'auto';
      fieldMenu.style.bottom = `${(window.innerHeight - barRect.top + 9).toFixed(1)}px`;
      fieldMenu.style.top = 'auto';
    }
  }
  const dock = $('stepsDock');
  const stepsList = $('stepsList');
  if (dock && !dock.hidden && dock.classList.contains('open') && stepsList) {
    const pad = 12;
    const barRect = (bar && !bar.hidden) ? bar.getBoundingClientRect() : null;
    const dockRect = dock.getBoundingClientRect();
    const anchorRect = (barRect && barRect.width > 0) ? barRect : dockRect;
    const targetWidth = Math.max(220, Math.min(anchorRect.width, window.innerWidth - pad * 2));
    const targetLeftViewport = Math.max(pad, Math.min(anchorRect.left, window.innerWidth - pad - targetWidth));
    const parentEl = stepsList.offsetParent || dock;
    if (window.AgyResizable?.applyBarPopoverSize?.(stepsList, {
      anchorLeftViewport: targetLeftViewport,
      parentEl,
      autoWidth: targetWidth,
    })) {
      return;
    }
    stepsList.style.width = `${targetWidth.toFixed(1)}px`;
    stepsList.style.maxWidth = `${targetWidth.toFixed(1)}px`;
    stepsList.style.right = 'auto';
    const parentRect = parentEl.getBoundingClientRect();
    stepsList.style.left = `${(targetLeftViewport - (parentRect.left + (parentEl.clientLeft || 0))).toFixed(1)}px`;
  }
}

function ensureBarPopoverObserver() {
  const bar = $('bgAgentsBar');
  if (!bar) return;
  if (!barPopoverObserver && typeof ResizeObserver === 'function') {
    barPopoverObserver = new ResizeObserver(() => {
      syncBarPopoversGeometry();
    });
    barPopoverObserver.observe(bar);
  }
  if (!barPopoverResizeBound) {
    barPopoverResizeBound = true;
    window.addEventListener('resize', () => {
      syncBarPopoversGeometry();
    }, { passive: true });
  }
}

function clampBarPopoverPosition(pop) {
  ensureBarPopoverObserver();
  if (!pop) {
    syncBarPopoversGeometry();
    return;
  }
  syncSingleBarPopover(pop);
}

function getComposerBarFieldNodes(bar) {
  const map = new Map();
  const steps = $('stepsDock');
  if (steps) {
    steps.dataset.barField = 'steps';
    map.set('steps', steps);
  }
  const stats = $('statsLine');
  if (stats && !stats.hidden) {
    for (const seg of stats.querySelectorAll('.stats-seg[data-bar-field]')) {
      const k = seg.dataset.barField;
      if (k) map.set(k, seg);
    }
  }
  const bga = $('bgAgentsBtn');
  if (bga) {
    bga.dataset.barField = 'subagents';
    map.set('subagents', bga);
  }
  const ideas = $('ideasFab');
  if (ideas) {
    ideas.dataset.barField = 'ideas';
    map.set('ideas', ideas);
  }
  const prompts = $('promptsFab');
  if (prompts) {
    prompts.dataset.barField = 'prompts';
    map.set('prompts', prompts);
  }
  const quota = $('usageFabWrap');
  if (quota) {
    quota.dataset.barField = 'quota';
    map.set('quota', quota);
  }
  return map;
}

function getComposerBarLiveItemMeta(key) {
  const liveStats = (S.composerBarLiveLabels && typeof S.composerBarLiveLabels === 'object')
    ? S.composerBarLiveLabels
    : {};
  if (key === 'steps') {
    const steps = Array.isArray(S.steps) ? S.steps : [];
    if (steps.length > 0) {
      const doneCnt = steps.filter((x) => x && x.status === 'done').length;
      return { key, label: `执行进度 ${doneCnt}/${steps.length}` };
    }
    return { key, label: '执行进度' };
  }
  if (key === 'turns') {
    return { key, label: liveStats.turns || '对话轮次' };
  }
  if (key === 'ttft') {
    return { key, label: liveStats.ttft || '首字耗时' };
  }
  if (key === 'tps') {
    return { key, label: liveStats.tps || '生成速度' };
  }
  if (key === 'compactions') {
    const cnt = Math.max(0, Number(S.compactionStats?.count || 0));
    return { key, label: cnt > 0 ? `压缩 ${cnt} 次` : '压缩次数' };
  }
  if (key === 'subagents') {
    const cnt = S.subagents instanceof Map ? S.subagents.size : 0;
    return { key, label: cnt > 0 ? `子代理 ${cnt}` : '子代理' };
  }
  if (key === 'ideas') {
    const cntText = $('ideasFabCount')?.textContent?.trim() || '';
    const starWrap = document.createElement('span');
    starWrap.className = 'bar-menu-star';
    starWrap.innerHTML = window.AgyIdeas?.STAR_FILLED_SVG || '';
    return {
      key,
      label: cntText ? `收藏夹 ${cntText}` : '收藏夹',
      prefixNode: starWrap,
    };
  }
  if (key === 'prompts') {
    return {
      key,
      label: '提示词',
    };
  }
  if (key === 'quota') {
    const lblText = $('usageFabLabel')?.textContent?.trim() || '';
    const dotEl = $('usageFabDot');
    let prefixNode = null;
    if (lblText && dotEl) {
      const dot = document.createElement('span');
      dot.className = 'usage-fab-dot';
      dot.dataset.state = dotEl.dataset.state || 'local';
      prefixNode = dot;
    }
    return {
      key,
      label: lblText || '实时额度',
      prefixNode,
    };
  }
  return { key, label: key };
}

function findNearestBarDropTarget(dragKey, center, entries) {
  if (!Array.isArray(entries) || !center) return '';
  const cx = Number(center.x);
  const cy = Number(center.y);
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return '';
  let bestKey = '';
  let bestDist = Infinity;
  for (const entry of entries) {
    if (!entry || !entry.key || entry.key === dragKey) continue;
    const ex = Number(entry.cx);
    const ey = Number(entry.cy);
    if (!Number.isFinite(ex) || !Number.isFinite(ey)) continue;
    const dist = Math.hypot(cx - ex, cy - ey);
    if (dist < bestDist - 0.001) {
      bestDist = dist;
      bestKey = entry.key;
    }
  }
  return bestKey;
}

function buildComposerBarDropOrder(order, dragKey, targetKey, insertBefore = true) {
  const source = Array.isArray(order) ? order : [];
  if (!dragKey || !targetKey || dragKey === targetKey) return [...source];
  if (!source.includes(dragKey) || !source.includes(targetKey)) return [...source];
  const next = source.filter((k) => k !== dragKey);
  const targetIdx = next.indexOf(targetKey);
  next.splice(insertBefore ? targetIdx : targetIdx + 1, 0, dragKey);
  return next;
}

function initComposerBarContextMenu({ onRenderBgAgentsBar } = {}) {
  const bar = $('bgAgentsBar');
  if (!bar || bar.dataset.ctxBound === '1') return;
  bar.dataset.ctxBound = '1';

  const triggerBgAgentsBar = () => {
    if (typeof onRenderBgAgentsBar === 'function') onRenderBgAgentsBar();
    else if (typeof renderBgAgentsBar === 'function') renderBgAgentsBar();
  };

  const openBarMenuAt = (_x, _y, { fromLongPress = false } = {}) => {
    if (typeof openKimiPopup !== 'function') return;
    if (typeof closeUsagePopover === 'function') closeUsagePopover();
    window.AgyIdeas?.closePopover?.();
    if (S.bgAgentsPopOpen) {
      S.bgAgentsPopOpen = false;
      $('bgAgentsBtn')?.setAttribute('aria-expanded', 'false');
      triggerBgAgentsBar();
    }
    const order = typeof getComposerBarOrder === 'function'
      ? getComposerBarOrder()
      : ['steps', 'turns', 'ttft', 'tps', 'compactions', 'subagents', 'ideas', 'prompts', 'quota'];
    const items = order.map((key) => {
      const meta = getComposerBarLiveItemMeta(key);
      return {
        key,
        label: meta.label,
        prefixNode: meta.prefixNode || null,
        checked: () => (typeof getComposerBarFieldEnabled === 'function' ? getComposerBarFieldEnabled(key) : true),
        onToggle: (next) => {
          if (!UI.composerBarFields || typeof UI.composerBarFields !== 'object') {
            UI.composerBarFields = { ...DEFAULT_COMPOSER_BAR_FIELDS };
          }
          UI.composerBarFields[key] = next;
          if (typeof saveUI === 'function') {
            saveUI({ userAction: true, immediate: true, changedKeys: ['composerBarFields'] });
          }
          if (typeof renderStepsDock === 'function') renderStepsDock();
          if (typeof renderStatsLine === 'function') renderStatsLine();
          triggerBgAgentsBar();
          window.AgyIdeas?.syncBadge?.();
          if (typeof syncStatusPillsBarVisibility === 'function') syncStatusPillsBarVisibility();
          requestAnimationFrame(() => {
            if (typeof syncBarPopoversGeometry === 'function') syncBarPopoversGeometry();
          });
        },
      };
    });
    if (window.AgyUI && typeof window.AgyUI.openSwitchMenu === 'function') {
      ensureBarPopoverObserver();
      window.AgyUI.openSwitchMenu({
        anchor: bar,
        zone: 'purple',
        className: 'composer-bar-ctx-menu',
        sortable: true,
        onReorder: (nextKeys, { live } = {}) => {
          if (typeof setComposerBarOrder === 'function') {
            setComposerBarOrder(nextKeys, { persist: !live });
          }
        },
        items,
      });
      if (fromLongPress && typeof openMenu !== 'undefined' && openMenu) {
        openMenu.__fromLongPress = true;
        window.__agySuppressOutsideMenuUntil = Math.max(window.__agySuppressOutsideMenuUntil || 0, Date.now() + 750);
        bar._suppressClickUntil = Math.max(bar._suppressClickUntil || 0, Date.now() + 750);
      }
    }
  };

  const POPOVER_IGNORE_SEL = '#bgAgentsPopover, #usagePopover, #ideasPopover, #ctxPopover, #promptsPopover, .pm-quick-editor, #stepsList, .kmenu, .agy-rh, .agy-pop-dragbar, .bar-drag-ghost';
  let activeSession = null;

  bar.addEventListener('contextmenu', (e) => {
    if (window.AgyTouch?.isNativePassthrough?.()) return;
    if (e.target && e.target.closest(POPOVER_IGNORE_SEL)) return;
    e.preventDefault();
    e.stopPropagation();
    if (bar._blockDragActive) return;
    if (e.pointerType !== 'mouse' && Date.now() < (bar._blockDragCtxSuppressUntil || 0)) return;
    const isTouchCtx = Boolean(
      e.pointerType === 'touch'
      || (window.matchMedia?.('(pointer: coarse)')?.matches && window.innerWidth <= 640),
    );
    openBarMenuAt(e.clientX, e.clientY, { fromLongPress: isTouchCtx });
  });

  bar.addEventListener('dragstart', (e) => {
    if (e.target && !e.target.closest(POPOVER_IGNORE_SEL)) e.preventDefault();
  });
  bar.addEventListener('click', (e) => {
    if (bar._suppressClickUntil && Date.now() < bar._suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  bar.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activeSession) return;
    bar._suppressClickUntil = 0;
    if (e.target && e.target.closest(POPOVER_IGNORE_SEL)) return;
    const itemEl = e.target && e.target.closest('[data-bar-field]');
    if (!itemEl || !bar.contains(itemEl)) return;
    const dragKey = itemEl.dataset.barField;
    if (!dragKey || itemEl.hidden || itemEl.getBoundingClientRect().width <= 0) return;

    const pointerId = e.pointerId;
    const isMouse = e.pointerType === 'mouse';
    const startX = e.clientX;
    const startY = e.clientY;
    const origRect = (() => {
      const r = itemEl.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })();
    const sessionId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const sess = {
      id: sessionId,
      pointerId,
      dragKey,
      active: false,
      dragArmed: false,
      done: false,
      lastX: startX,
      lastY: startY,
      curDx: 0,
      curDy: 0,
      dropTargetKey: '',
      insertBefore: true,
      hoverNode: null,
      ghost: null,
      caret: null,
      holdTimer: 0,
      menuTimer: 0,
      settleTimer: 0,
      releaseExclusive: null,
    };
    activeSession = sess;

    const clearHoverTarget = () => {
      if (sess.hoverNode) sess.hoverNode.classList.remove('is-bar-drop-target');
      sess.hoverNode = null;
      bar.querySelectorAll('.is-bar-drop-target').forEach((n) => n.classList.remove('is-bar-drop-target'));
    };

    const getVisibleSiblingEntries = () => {
      const curOrder = typeof getComposerBarOrder === 'function'
        ? getComposerBarOrder()
        : ['steps', 'turns', 'ttft', 'tps', 'compactions', 'subagents', 'ideas', 'prompts', 'quota'];
      const nodeMap = getComposerBarFieldNodes(bar);
      const statsBox = $('statsLine');
      const out = [];
      for (const key of curOrder) {
        const node = nodeMap.get(key);
        if (!node || key === dragKey || node.hidden) continue;
        if (node.classList.contains('stats-seg') && statsBox?.hidden) continue;
        const r = node.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        out.push({ key, node, left: r.left, right: r.right, top: r.top, bottom: r.bottom, cx: r.left + r.width / 2, cy: r.top + r.height / 2 });
      }
      out.sort((a, b) => a.left - b.left);
      return out;
    };

    const updateDropPreview = () => {
      if (!sess.active || !sess.caret) return;
      const entries = getVisibleSiblingEntries();
      const gcx = origRect.left + sess.curDx + origRect.width / 2;
      const gcy = origRect.top + sess.curDy + origRect.height / 2;
      const targetKey = findNearestBarDropTarget(dragKey, { x: gcx, y: gcy }, entries);
      const target = entries.find((x) => x.key === targetKey) || null;
      clearHoverTarget();
      sess.dropTargetKey = target ? target.key : '';
      if (!target) {
        sess.caret.style.display = 'none';
        return;
      }
      const isRtl = window.getComputedStyle(bar).direction === 'rtl';
      const visuallyBefore = gcx < target.cx;
      sess.insertBefore = isRtl ? !visuallyBefore : visuallyBefore;
      if (target.node.isConnected) {
        target.node.classList.add('is-bar-drop-target');
        sess.hoverNode = target.node;
      }
      const caretX = visuallyBefore ? target.left : target.right;
      const caretH = Math.max(14, Math.round((target.bottom - target.top) * 0.62));
      const caretTop = target.top + Math.round((target.bottom - target.top - caretH) / 2);
      sess.caret.style.display = '';
      sess.caret.style.left = `${(caretX - 1.5).toFixed(1)}px`;
      sess.caret.style.top = `${caretTop.toFixed(1)}px`;
      sess.caret.style.height = `${caretH}px`;
    };

    const moveGhostTo = (clientX, clientY) => {
      if (!sess.ghost) return;
      sess.curDx = clientX - startX;
      sess.curDy = clientY - startY;
      sess.ghost.style.transform = `translate3d(${sess.curDx.toFixed(1)}px, ${sess.curDy.toFixed(1)}px, 0) scale(1.04)`;
    };

    const closeOpenOverlays = () => {
      try { if (typeof closeUsagePopover === 'function') closeUsagePopover(); } catch { /* ignore */ }
      try { window.AgyIdeas?.closePopover?.(true); } catch { /* ignore */ }
      try { window.AgyPrompts?.closePopover?.(); } catch { /* ignore */ }
      try { if (typeof closeCtxPopover === 'function') closeCtxPopover(); } catch { /* ignore */ }
      try { if (typeof closeStepsDock === 'function' && S.stepsExpanded) closeStepsDock(); } catch { /* ignore */ }
      try { if (typeof closeMenu === 'function') closeMenu(); } catch { /* ignore */ }
      if (S.bgAgentsPopOpen) {
        S.bgAgentsPopOpen = false;
        const bgaPop = $('bgAgentsPopover');
        if (bgaPop) bgaPop.hidden = true;
        $('bgAgentsBtn')?.setAttribute('aria-expanded', 'false');
      }
    };

    const removeSessionListeners = () => {
      if (sess.holdTimer) { clearTimeout(sess.holdTimer); sess.holdTimer = 0; }
      if (sess.menuTimer) { clearTimeout(sess.menuTimer); sess.menuTimer = 0; }
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onWindowBlur);
    };

    const installClickShield = (ms) => {
      const disarm = () => {
        document.removeEventListener('click', shield, true);
        document.removeEventListener('pointerdown', disarm, true);
        if (timer) clearTimeout(timer);
      };
      const shield = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      };
      const timer = setTimeout(disarm, ms);
      document.addEventListener('click', shield, true);
      document.addEventListener('pointerdown', disarm, true);
    };

    const finishSession = (commit) => {
      if (sess.done) return;
      sess.done = true;
      removeSessionListeners();
      clearHoverTarget();
      if (sess.caret) { sess.caret.remove(); sess.caret = null; }
      bar.classList.remove('is-reordering');
      bar._blockDragActive = false;
      if (activeSession === sess) activeSession = null;

      if (!sess.active) return;

      bar._suppressClickUntil = Date.now() + 520;
      bar._blockDragCtxSuppressUntil = Date.now() + (isMouse ? 120 : 700);
      window.AgyTouch?.suppressContextMenu?.(700);
      if (typeof sess.releaseExclusive === 'function') {
        try { sess.releaseExclusive(280); } catch { /* ignore */ }
        sess.releaseExclusive = null;
      }
      installClickShield(450);

      if (commit && sess.dropTargetKey && typeof setComposerBarOrder === 'function') {
        const curOrder = getComposerBarOrder();
        const nextOrder = buildComposerBarDropOrder(curOrder, dragKey, sess.dropTargetKey, sess.insertBefore);
        setComposerBarOrder(nextOrder, { persist: true });
      }

      const cleanupDom = () => {
        bar.querySelectorAll('.is-bar-drag-source').forEach((n) => {
          if (n._barDragSessionId === sessionId) {
            n.classList.remove('is-bar-drag-source');
            delete n._barDragSessionId;
          }
        });
        if (sess.ghost) { sess.ghost.remove(); sess.ghost = null; }
      };

      const reducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
      if (sess.ghost && !reducedMotion) {
        let targetLeft = origRect.left;
        let targetTop = origRect.top;
        if (commit) {
          const liveNode = getComposerBarFieldNodes(bar).get(dragKey);
          if (liveNode && liveNode.isConnected && !liveNode.hidden) {
            const r = liveNode.getBoundingClientRect();
            if (r.width > 0) { targetLeft = r.left; targetTop = r.top; }
          }
          if (liveNode && liveNode !== itemEl) {
            liveNode.classList.add('is-bar-drag-source');
            liveNode._barDragSessionId = sessionId;
          }
        }
        const settleDx = targetLeft - origRect.left;
        const settleDy = targetTop - origRect.top;
        sess.ghost.style.transition = 'transform 180ms cubic-bezier(.22, 1, .36, 1), box-shadow 180ms ease';
        sess.ghost.style.boxShadow = '0 4px 14px rgba(0, 0, 0, .12)';
        sess.ghost.style.transform = `translate3d(${settleDx.toFixed(1)}px, ${settleDy.toFixed(1)}px, 0) scale(1)`;
        sess.settleTimer = setTimeout(cleanupDom, 195);
      } else {
        cleanupDom();
      }
    };

    function onKeyDown(ke) {
      if (ke.key !== 'Escape' || !sess.active || sess.done) return;
      ke.preventDefault();
      ke.stopPropagation();
      finishSession(false);
    }

    function onWindowBlur() {
      finishSession(false);
    }

    const activateDrag = () => {
      if (sess.active || sess.done || !itemEl.isConnected) return;
      sess.active = true;
      if (sess.holdTimer) { clearTimeout(sess.holdTimer); sess.holdTimer = 0; }
      closeOpenOverlays();

      window.AgyTouch?.suppressContextMenu?.(1800);
      if (window.AgyTouch?.claimExclusiveGesture) {
        try { sess.releaseExclusive = window.AgyTouch.claimExclusiveGesture(); } catch { /* ignore */ }
      }
      bar._blockDragActive = true;
      bar.classList.add('is-reordering');
      bar._suppressClickUntil = Date.now() + 600;

      const ghost = document.createElement('div');
      ghost.className = 'bar-drag-ghost is-bar-dragging';
      ghost.dataset.barDragGhost = dragKey;
      ghost.setAttribute('aria-hidden', 'true');
      ghost.style.left = `${origRect.left.toFixed(1)}px`;
      ghost.style.top = `${origRect.top.toFixed(1)}px`;
      ghost.style.width = `${origRect.width.toFixed(1)}px`;
      ghost.style.height = `${origRect.height.toFixed(1)}px`;
      const clone = itemEl.cloneNode(true);
      clone.removeAttribute('style');
      clone.classList?.remove('is-bar-drag-source', 'is-bar-dragging', 'is-bar-drop-target');
      const stripIds = (root) => {
        root.removeAttribute('id');
        root.removeAttribute('data-bar-field');
        root.querySelectorAll?.('[id], [data-bar-field]').forEach((n) => {
          n.removeAttribute('id');
          n.removeAttribute('data-bar-field');
        });
      };
      stripIds(clone);
      ghost.appendChild(clone);
      document.body.appendChild(ghost);
      sess.ghost = ghost;

      itemEl.classList.add('is-bar-drag-source');
      itemEl._barDragSessionId = sessionId;

      const caret = document.createElement('div');
      caret.className = 'bar-drop-caret';
      caret.setAttribute('aria-hidden', 'true');
      document.body.appendChild(caret);
      sess.caret = caret;

      try { navigator.vibrate?.(8); } catch { /* ignore */ }
      moveGhostTo(sess.lastX, sess.lastY);
      updateDropPreview();
    };

    function onMove(mv) {
      if (sess.done) return;
      if (typeof mv.pointerId === 'number' && mv.pointerId !== pointerId) return;
      sess.lastX = mv.clientX;
      sess.lastY = mv.clientY;
      if (!sess.active) {
        const dx = mv.clientX - startX;
        const dy = mv.clientY - startY;
        const dist = Math.hypot(dx, dy);
        if (isMouse && dist >= 8) activateDrag();
        else if (!isMouse && sess.dragArmed && dist >= 7) {
          if (sess.menuTimer) { clearTimeout(sess.menuTimer); sess.menuTimer = 0; }
          activateDrag();
        } else if (!isMouse && dist > 10) {
          finishSession(false);
        }
        return;
      }
      if (mv.cancelable) mv.preventDefault();
      moveGhostTo(mv.clientX, mv.clientY);
      updateDropPreview();
    }

    function onUp(upEv) {
      if (sess.done) return;
      if (typeof upEv.pointerId === 'number' && upEv.pointerId !== pointerId) return;
      if (typeof upEv.clientX === 'number' && Number.isFinite(upEv.clientX)) {
        sess.lastX = upEv.clientX;
        sess.lastY = upEv.clientY;
        if (sess.active) {
          moveGhostTo(sess.lastX, sess.lastY);
          updateDropPreview();
        }
      }
      finishSession(upEv?.type !== 'pointercancel');
    }

    function onCancel() {
      finishSession(false);
    }

    if (isMouse) {
      sess.holdTimer = setTimeout(activateDrag, 220);
    } else {
      sess.holdTimer = setTimeout(() => {
        sess.holdTimer = 0;
        if (!sess.done && !sess.active) sess.dragArmed = true;
      }, 180);
      sess.menuTimer = setTimeout(() => {
        sess.menuTimer = 0;
        if (sess.done || sess.active) return;
        finishSession(false);
        window.AgyTouch?.suppressContextMenu?.(600);
        openBarMenuAt(sess.lastX, sess.lastY, { fromLongPress: true });
      }, 480);
    }
    window.addEventListener('pointermove', onMove, { capture: true, passive: false });
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onWindowBlur);
  });
}

function syncStatusPillsBarVisibility() {
  const bar = $('bgAgentsBar');
  if (!bar) return;
  ensureBarPopoverObserver();
  const usageWrap = $('usageFabWrap');
  const usagePop = $('usagePopover');
  const ideasBtn = $('ideasFab');
  const ideasPop = $('ideasPopover');
  const promptsBtn = $('promptsFab');
  const promptsEnabled = typeof getComposerBarFieldEnabled === 'function' ? getComposerBarFieldEnabled('prompts') : true;
  if (promptsBtn) promptsBtn.hidden = !promptsEnabled;
  if (!promptsEnabled) window.AgyPrompts?.closePopover?.();
  const hasConversation = !$('chatCol')?.classList.contains('is-empty');
  if (!hasConversation) {
    if (usagePop && !usagePop.hidden) {
      usagePop.hidden = true;
      $('usageFab')?.classList.remove('open');
      $('usageFab')?.setAttribute('aria-expanded', 'false');
    }
    if (ideasPop && !ideasPop.hidden && !ideasPop.classList.contains('is-floating-fallback')) {
      window.AgyIdeas?.closePopover?.(true);
    }
    window.AgyPrompts?.closePopover?.();
    if (usageWrap) usageWrap.hidden = true;
    if (ideasBtn) ideasBtn.hidden = true;
    if (promptsBtn) promptsBtn.hidden = true;
    bar.hidden = true;
    return;
  }
  const usagePopOpen = Boolean(usagePop && !usagePop.hidden);
  const ideasPopDockedOpen = Boolean(ideasPop && !ideasPop.hidden && !ideasPop.classList.contains('is-floating-fallback'));
  const quotaEnabled = typeof getComposerBarFieldEnabled === 'function' ? getComposerBarFieldEnabled('quota') : true;
  const ideasEnabled = typeof getComposerBarFieldEnabled === 'function' ? getComposerBarFieldEnabled('ideas') : true;
  if (usageWrap) {
    usageWrap.hidden = !quotaEnabled;
  }
  if (ideasBtn) {
    ideasBtn.hidden = !ideasEnabled;
  }
  const order = typeof getComposerBarOrder === 'function'
    ? getComposerBarOrder()
    : ['steps', 'turns', 'ttft', 'tps', 'compactions', 'subagents', 'ideas', 'prompts', 'quota'];
  const nodeMap = getComposerBarFieldNodes(bar);
  const orderedSegs = [];
  order.forEach((key, idx) => {
    const node = nodeMap.get(key);
    if (!node) return;
    node.style.order = String(idx * 10);
    orderedSegs.push(node);
  });
  const customNodes = [...bar.querySelectorAll('.composer-bar-custom-item')];
  customNodes.forEach((node, idx) => {
    node.style.order = String(order.length * 10 + idx);
    orderedSegs.push(node);
  });
  const statsBox = $('statsLine');
  const visible = orderedSegs.filter((node) => {
    if (node.hidden) return false;
    if (node.classList.contains('stats-seg') && statsBox?.hidden) return false;
    return true;
  });
  for (const node of orderedSegs) {
    node.classList.remove('seg-first', 'seg-last', 'seg-has-prev');
  }
  if (statsBox) statsBox.classList.remove('seg-first', 'seg-last', 'seg-has-prev');
  visible.forEach((node, idx) => {
    if (idx === 0) node.classList.add('seg-first');
    if (idx === visible.length - 1) node.classList.add('seg-last');
    if (idx > 0) node.classList.add('seg-has-prev');
  });
  bar.hidden = visible.length === 0 && !usagePopOpen && !ideasPopDockedOpen;
  syncBarPopoversGeometry();
  requestAnimationFrame(() => syncBarPopoversGeometry());
}

export {
  syncSingleBarPopover,
  syncBarPopoversGeometry,
  clampBarPopoverPosition,
  getComposerBarFieldNodes,
  getComposerBarLiveItemMeta,
  findNearestBarDropTarget,
  buildComposerBarDropOrder,
  initComposerBarContextMenu,
  syncStatusPillsBarVisibility,
};
