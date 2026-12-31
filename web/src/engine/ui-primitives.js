'use strict';

/* ============================================================================
 * dsh-ui.js — Kim OS Unified Frontend UI Primitives (window.AgyUI)
 * ----------------------------------------------------------------------------
 * Provides zone-aware, reusable UI building blocks so every new panel, popover,
 * switch menu, chromeless icon button, or modal stays visually & behaviorally
 * consistent with the workspace design system (00-tokens.css + 01-primitives.css).
 * ============================================================================ */

(() => {
  function resolveZone(node, fallback = 'purple') {
    if (node && typeof node === 'string') {
      return node === 'blue' ? 'blue' : 'purple';
    }
    try {
      const target = node && node.nodeType === 1 ? node : null;
      const zoned = target?.closest?.('[data-zone], .side, .settings, .acct-popover, .chat-col, .right-panel, .composer');
      if (zoned) {
        const attr = zoned.getAttribute?.('data-zone');
        if (attr === 'blue' || attr === 'purple') return attr;
        if (zoned.classList?.contains('side') || zoned.classList?.contains('settings') || zoned.classList?.contains('acct-popover')) {
          return 'blue';
        }
        return 'purple';
      }
    } catch { /* ignore */ }
    return fallback === 'blue' ? 'blue' : 'purple';
  }

  function makeIcon(icon) {
    if (!icon) return null;
    if (icon instanceof Node) return icon;
    if (typeof icon === 'string' && typeof window.kimiIcon === 'function') {
      return window.kimiIcon(icon);
    }
    return null;
  }

  // 菜单标题行（操作菜单与开关菜单共用）
  function appendMenuHead(menu, title) {
    if (!title) return;
    const hd = document.createElement('div');
    hd.className = 'agy-menu-head';
    hd.textContent = title;
    menu.appendChild(hd);
  }

  // 菜单行主体：前缀节点或图标 + 标题 + 描述（操作菜单与开关菜单共用）
  function createMenuRowMain(item) {
    const main = document.createElement('span');
    main.className = 'agy-menu-row-main';
    if (item.prefixNode instanceof Node) {
      const pre = document.createElement('span');
      pre.className = 'agy-menu-row-prefix';
      pre.appendChild(item.prefixNode);
      main.appendChild(pre);
    } else {
      const icoNode = makeIcon(item.icon);
      if (icoNode) {
        const icoWrap = document.createElement('span');
        icoWrap.className = 'agy-menu-row-ico';
        icoWrap.appendChild(icoNode);
        main.appendChild(icoWrap);
      }
    }
    const txt = document.createElement('span');
    txt.className = 'agy-menu-row-text';
    const lbl = document.createElement('span');
    lbl.className = 'agy-menu-row-label';
    lbl.textContent = item.label || '';
    txt.appendChild(lbl);
    if (item.desc) {
      const desc = document.createElement('span');
      desc.className = 'agy-menu-row-desc';
      desc.textContent = item.desc;
      txt.appendChild(desc);
    }
    main.appendChild(txt);
    return main;
  }

  const DRAG_GRIP_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/><circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/><circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/></svg>';

  function openSwitchMenu({
    anchor,
    title = '',
    items = [],
    zone = 'auto',
    className = '',
    sortable = false,
    onReorder = null,
  } = {}) {
    if (typeof openKimiPopup !== 'function' || !anchor) return;
    const resolvedZone = zone === 'auto' ? resolveZone(anchor, 'purple') : resolveZone(zone, 'purple');
    const extraCls = ['agy-menu', className].filter(Boolean).join(' ');
    openKimiPopup(anchor, (menu) => {
      menu.setAttribute('data-zone', resolvedZone);
      appendMenuHead(menu, title);
      const list = document.createElement('div');
      list.className = 'agy-menu-list' + (sortable ? ' is-sortable' : '');

      const emitOrder = (live) => {
        if (typeof onReorder !== 'function') return;
        const keys = [...list.querySelectorAll('.agy-menu-row[data-switch-key]')]
          .map((el) => el.dataset.switchKey)
          .filter(Boolean);
        onReorder(keys, { live });
      };

      for (const item of items) {
        if (!item) continue;
        if (item.separator) {
          const sep = document.createElement('div');
          sep.className = 'agy-menu-sep';
          list.appendChild(sep);
          continue;
        }
        const readChecked = () => (typeof item.checked === 'function' ? Boolean(item.checked()) : Boolean(item.checked));
        const on = readChecked();
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'agy-menu-row is-switch' + (on ? ' is-on' : '') + (sortable ? ' is-sortable-row' : '');
        row.setAttribute('role', 'switch');
        row.setAttribute('aria-checked', on ? 'true' : 'false');
        if (item.key) row.dataset.switchKey = String(item.key);

        if (sortable) {
          const grip = document.createElement('span');
          grip.className = 'agy-menu-drag-handle';
          grip.title = '拖动排序';
          grip.innerHTML = DRAG_GRIP_SVG;
          row.appendChild(grip);
        }

        const main = createMenuRowMain(item);

        const sw = document.createElement('span');
        sw.className = 'agy-switch agy-switch--sm' + (on ? ' is-on' : '');
        sw.setAttribute('aria-hidden', 'true');
        sw.appendChild(document.createElement('i'));

        row.appendChild(main);
        row.appendChild(sw);

        if (sortable && item.key) {
          row.addEventListener('pointerdown', (ev) => {
            if (ev.pointerType === 'mouse' && ev.button !== 0) return;
            if (ev.target && ev.target.closest('.agy-switch')) return;
            const fromHandle = Boolean(ev.target && ev.target.closest('.agy-menu-drag-handle'));
            const startY = ev.clientY;
            const threshold = fromHandle ? 3 : 6;
            let dragging = false;
            let orderChanged = false;
            if (fromHandle) ev.preventDefault();

            const onMove = (mv) => {
              if (!dragging) {
                if (Math.abs(mv.clientY - startY) < threshold) return;
                dragging = true;
                row._suppressSwitchClick = true;
                row.classList.add('is-dragging');
                list.classList.add('is-dragging-list');
              }
              mv.preventDefault();
              const siblings = [...list.querySelectorAll('.agy-menu-row[data-switch-key]')];
              const curIdx = siblings.indexOf(row);
              if (curIdx < 0) return;
              for (let i = 0; i < siblings.length; i += 1) {
                const sib = siblings[i];
                if (sib === row) continue;
                const rect = sib.getBoundingClientRect();
                const mid = rect.top + rect.height / 2;
                if (i < curIdx && mv.clientY < mid) {
                  list.insertBefore(row, sib);
                  orderChanged = true;
                  emitOrder(true);
                  break;
                }
                if (i > curIdx && mv.clientY > mid) {
                  list.insertBefore(row, sib.nextSibling);
                  orderChanged = true;
                  emitOrder(true);
                  break;
                }
              }
            };

            const finish = () => {
              window.removeEventListener('pointermove', onMove, true);
              window.removeEventListener('pointerup', finish, true);
              window.removeEventListener('pointercancel', finish, true);
              if (dragging) {
                row.classList.remove('is-dragging');
                list.classList.remove('is-dragging-list');
                if (orderChanged) emitOrder(false);
                setTimeout(() => { row._suppressSwitchClick = false; }, 220);
              }
            };

            window.addEventListener('pointermove', onMove, true);
            window.addEventListener('pointerup', finish, true);
            window.addEventListener('pointercancel', finish, true);
          });
        }

        row.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (row._suppressSwitchClick) {
            row._suppressSwitchClick = false;
            return;
          }
          if (sortable && ev.target && ev.target.closest('.agy-menu-drag-handle')) return;
          const next = !readChecked();
          if (typeof item.onToggle === 'function') item.onToggle(next, ev);
          const synced = typeof item.checked === 'function' ? Boolean(item.checked()) : next;
          row.classList.toggle('is-on', synced);
          row.setAttribute('aria-checked', synced ? 'true' : 'false');
          sw.classList.toggle('is-on', synced);
        });
        list.appendChild(row);
      }
      menu.appendChild(list);
    }, extraCls);
  }

  function openActionMenu({
    anchor,
    title = '',
    items = [],
    zone = 'auto',
    className = '',
  } = {}) {
    if (typeof openKimiPopup !== 'function' || !anchor) return;
    const resolvedZone = zone === 'auto' ? resolveZone(anchor, 'purple') : resolveZone(zone, 'purple');
    const extraCls = ['agy-menu', className].filter(Boolean).join(' ');
    openKimiPopup(anchor, (menu, done) => {
      menu.setAttribute('data-zone', resolvedZone);
      appendMenuHead(menu, title);
      const list = document.createElement('div');
      list.className = 'agy-menu-list';
      for (const item of items) {
        if (!item) continue;
        if (item.separator) {
          const sep = document.createElement('div');
          sep.className = 'agy-menu-sep';
          list.appendChild(sep);
          continue;
        }
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'agy-menu-row' + (item.danger ? ' is-danger' : '');
        if (item.disabled) row.disabled = true;
        const main = createMenuRowMain(item);
        row.appendChild(main);
        row.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (item.keepOpen !== true && typeof done === 'function') done();
          if (typeof item.onClick === 'function') item.onClick(ev);
        });
        list.appendChild(row);
      }
      menu.appendChild(list);
    }, extraCls);
  }

  const maxViewportHeightByWidth = new Map();
  let lastObservedViewportH = 0;
  let kbDismissedFocusEl = null;

  function getVisualViewportRect() {
    const vv = window.visualViewport;
    const winW = window.innerWidth || document.documentElement.clientWidth || 0;
    const winH = window.innerHeight || document.documentElement.clientHeight || 0;
    const left = vv ? Math.max(0, Math.round(vv.offsetLeft || 0)) : 0;
    const top = vv ? Math.max(0, Math.round(vv.offsetTop || 0)) : 0;
    const width = Math.min(winW || Infinity, vv ? Math.round(vv.width) : winW) || winW;
    const height = Math.min(winH || Infinity, vv ? Math.round(vv.height) : winH) || winH;
    return { left, top, width, height, right: left + width, bottom: top + height };
  }

  function recordViewportBaseline(rect = getVisualViewportRect()) {
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const bucket = Math.round(rect.width / 20) * 20;
    const prevMax = maxViewportHeightByWidth.get(bucket) || 0;
    if (rect.height > prevMax) maxViewportHeightByWidth.set(bucket, rect.height);
    if (lastObservedViewportH > 0) {
      if ((rect.height - lastObservedViewportH) > 100) {
        kbDismissedFocusEl = document.activeElement || null;
      } else if ((lastObservedViewportH - rect.height) > 100) {
        kbDismissedFocusEl = null;
      }
    }
    lastObservedViewportH = rect.height;
  }

  function isEditableElement(node) {
    if (!node || node === document.body || node === document.documentElement) return false;
    if (node.isContentEditable) return true;
    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      return !/^(button|checkbox|radio|submit|reset|file|range|color|image|hidden)$/i.test(node.type || 'text');
    }
    return false;
  }

  function isSoftKeyboardOpen() {
    const isMobileLike = Boolean(
      (typeof window.isTouchSoftKeyboardDevice === 'function' && window.isTouchSoftKeyboardDevice())
      || window.innerWidth <= 860
      || window.matchMedia?.('(pointer: coarse)')?.matches,
    );
    if (!isMobileLike) return false;
    const vv = window.visualViewport;
    if (vv && window.innerHeight > 0 && (window.innerHeight - vv.height) > 100) {
      return true;
    }
    const rect = getVisualViewportRect();
    const bucket = Math.round(rect.width / 20) * 20;
    const baselineH = maxViewportHeightByWidth.get(bucket) || 0;
    if (baselineH > 0 && (baselineH - rect.height) > 100) {
      return true;
    }
    const ae = document.activeElement;
    if (ae && ae !== kbDismissedFocusEl && isEditableElement(ae)) {
      return true;
    }
    return false;
  }

  function positionFloatingMenu(node, x, y, {
    padX = 8,
    padTop = 8,
    padBottom = 12,
    preferUp = 'auto',
    defaultW = 210,
    defaultH = 200,
    maxCssHeight = 0,
  } = {}) {
    if (!node || !node.isConnected) return null;
    const vp = getVisualViewportRect();
    const availH = Math.max(120, vp.height - padTop - padBottom);
    const effectiveMaxH = maxCssHeight > 0 ? Math.min(maxCssHeight, availH) : availH;
    const maxW = Math.max(160, vp.width - padX * 2);
    node.style.maxHeight = `${effectiveMaxH}px`;
    node.style.maxWidth = `${maxW}px`;

    // 优先使用未受入场缩放动画影响的布局尺寸（offsetWidth/offsetHeight）
    const layoutW = node.offsetWidth;
    const layoutH = node.offsetHeight;
    const rect = (!layoutW || !layoutH) ? node.getBoundingClientRect() : null;
    const w = Math.min(maxW, Math.ceil(layoutW || rect?.width || defaultW));
    const h = Math.min(effectiveMaxH, Math.ceil(layoutH || rect?.height || defaultH));

    const minLeft = vp.left + padX;
    const maxLeft = Math.max(minLeft, vp.right - w - padX);
    const left = Math.max(minLeft, Math.min(Math.round(x), maxLeft));

    const minTop = vp.top + padTop;
    const maxTop = Math.max(minTop, vp.bottom - h - padBottom);
    const shouldPreferUp = preferUp === 'auto' ? isSoftKeyboardOpen() : Boolean(preferUp);

    let top;
    let openedUp = false;
    if (shouldPreferUp) {
      top = Math.max(minTop, Math.min(Math.round(y - h), maxTop));
      openedUp = true;
    } else {
      top = Math.round(y);
      if (top + h + padBottom > vp.bottom) {
        const flipped = Math.round(y - h);
        if (flipped >= minTop) {
          top = flipped;
          openedUp = true;
        } else {
          const spaceAbove = y - minTop;
          const spaceBelow = (vp.bottom - padBottom) - y;
          openedUp = spaceAbove > spaceBelow;
          top = openedUp ? minTop : maxTop;
        }
      }
      top = Math.max(minTop, Math.min(top, maxTop));
    }

    node.style.left = `${left}px`;
    node.style.top = `${top}px`;
    node.style.transformOrigin = openedUp ? 'bottom center' : 'top center';
    return { left, top, width: w, height: h, openedUp, viewport: vp };
  }

  function initVisualViewportSync() {
    document.addEventListener('focusin', () => { kbDismissedFocusEl = null; }, true);
    recordViewportBaseline();
    const vv = window.visualViewport;
    if (!vv) return;
    let rafId = 0;
    const clearVars = () => {
      const rootStyle = document.documentElement.style;
      rootStyle.removeProperty('--agy-vvh');
      rootStyle.removeProperty('--agy-vv-top');
      rootStyle.removeProperty('--composer-pop-max-h');
    };
    const apply = () => {
      rafId = 0;
      recordViewportBaseline();
      const isNarrow = window.innerWidth <= 860;
      const isCoarseKb = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches) && vv.height < window.innerHeight * 0.9;
      if (!isNarrow && !isCoarseKb) {
        clearVars();
        return;
      }
      const rootStyle = document.documentElement.style;
      const vvTop = Math.max(0, Math.round(vv.offsetTop || 0));
      const vvH = Math.max(200, Math.round(vv.height));
      const viewBottom = vvTop + vvH;
      rootStyle.setProperty('--agy-vv-top', `${vvTop}px`);
      rootStyle.setProperty('--agy-vvh', `${vvH}px`);

      const bar = document.getElementById('bgAgentsBar');
      const stage = document.getElementById('composerStage');
      let available = vvH - 180;
      if (bar && !bar.hidden && bar.offsetHeight > 0) {
        const anchorTop = bar.getBoundingClientRect().top;
        if (anchorTop > vvTop + 60) available = Math.min(anchorTop, viewBottom) - vvTop - 17;
      } else if (stage) {
        const stageTop = stage.getBoundingClientRect().top;
        const bottomAnchor = (stageTop > vvTop + 100 && stageTop < viewBottom) ? stageTop : (viewBottom - 92);
        available = Math.min(bottomAnchor, viewBottom) - vvTop - 20;
      }
      const popMaxH = Math.max(128, Math.min(460, Math.floor(available)));
      rootStyle.setProperty('--composer-pop-max-h', `${popMaxH}px`);
    };
    const schedule = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(apply);
    };
    vv.addEventListener('resize', schedule, { passive: true });
    vv.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    window.addEventListener('orientationchange', schedule, { passive: true });
    schedule();
  }
  initVisualViewportSync();

  /* ── Unified Overlay Back-Gesture / Browser History Stack ── */
  const overlayStack = [];
  let overlaySeq = 0;
  let pendingBackTimer = 0;
  let pendingProgrammaticBacks = 0;
  let programmaticResetTimer = 0;

  function scheduleProgrammaticBack() {
    if (pendingBackTimer) clearTimeout(pendingBackTimer);
    pendingBackTimer = setTimeout(() => {
      pendingBackTimer = 0;
      if (!window.history?.state?.agyOverlay) return;
      pendingProgrammaticBacks += 1;
      clearTimeout(programmaticResetTimer);
      programmaticResetTimer = setTimeout(() => { pendingProgrammaticBacks = 0; }, 350);
      try { window.history.back(); } catch { pendingProgrammaticBacks = Math.max(0, pendingProgrammaticBacks - 1); }
    }, 30);
  }

  function pushOverlayHistory(id, onClose) {
    const key = String(id || '').trim();
    if (!key || typeof onClose !== 'function') return;
    const existing = overlayStack.find((it) => it.id === key);
    if (existing) {
      existing.onClose = onClose;
      return;
    }
    const seq = ++overlaySeq;
    overlayStack.push({ id: key, onClose, seq });
    try {
      if (pendingBackTimer) {
        clearTimeout(pendingBackTimer);
        pendingBackTimer = 0;
        window.history.replaceState({ agyOverlay: true, id: key, seq }, '');
      } else {
        window.history.pushState({ agyOverlay: true, id: key, seq }, '');
      }
    } catch { /* ignore */ }
  }

  function removeOverlayHistory(id, { fromPopState = false } = {}) {
    const key = String(id || '').trim();
    if (!key) return;
    const idx = overlayStack.findIndex((it) => it.id === key);
    if (idx < 0) return;
    const wasTop = idx === overlayStack.length - 1;
    const [entry] = overlayStack.splice(idx, 1);
    if (fromPopState || !wasTop) return;
    const st = window.history?.state;
    if (st?.agyOverlay && st.seq === entry.seq) {
      scheduleProgrammaticBack();
    }
  }

  function hasOverlayHistory(id) {
    if (!id) return overlayStack.length > 0;
    return overlayStack.some((it) => it.id === String(id));
  }

  window.addEventListener('popstate', () => {
    if (pendingProgrammaticBacks > 0) {
      pendingProgrammaticBacks -= 1;
      return;
    }
    if (overlayStack.length) {
      const top = overlayStack.pop();
      if (top && typeof top.onClose === 'function') {
        top.onClose({ fromPopState: true });
      }
    }
  });

  window.AgyOverlayHistory = Object.freeze({
    push: pushOverlayHistory,
    remove: removeOverlayHistory,
    has: hasOverlayHistory,
  });

  let confirmOverlaySeq = 0;
  function createConfirmShell({
    zone = 'purple',
    dialogClass = '',
    title = '',
    ariaLabel = '',
    message = '',
    isBusy = null,
    bindEscape = false,
    onDismiss = null,
  } = {}) {
    const bd = document.createElement('div');
    bd.className = 'confirm-backdrop';
    if (zone) bd.dataset.zone = resolveZone(zone);
    const dlg = document.createElement('div');
    dlg.className = dialogClass ? `confirm-dialog ${dialogClass}` : 'confirm-dialog';
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    if (ariaLabel) dlg.setAttribute('aria-label', ariaLabel);

    const hd = document.createElement('div');
    hd.className = 'confirm-hd';
    const titleEl = document.createElement('h3');
    titleEl.className = 'confirm-title';
    titleEl.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'confirm-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', '关闭');
    hd.append(titleEl, closeBtn);
    dlg.appendChild(hd);

    if (message) {
      const msgEl = document.createElement('div');
      msgEl.className = 'confirm-msg';
      msgEl.textContent = message;
      dlg.appendChild(msgEl);
    }

    bd.appendChild(dlg);
    const overlayId = `confirm-shell-${++confirmOverlaySeq}`;
    let closed = false;
    let onKey = null;
    const close = (opts = {}) => {
      if (closed || (typeof isBusy === 'function' && isBusy())) return;
      closed = true;
      removeOverlayHistory(overlayId, { fromPopState: Boolean(opts?.fromPopState) });
      if (onKey) document.removeEventListener('keydown', onKey, true);
      if (typeof animateOutAndRemove === 'function') animateOutAndRemove(bd, 150);
      else bd.remove();
      if (typeof onDismiss === 'function') onDismiss();
    };
    pushOverlayHistory(overlayId, (opts) => close(opts));
    if (bindEscape) {
      onKey = (ev) => {
        if (ev.key === 'Escape') { ev.stopPropagation(); close(); }
      };
      document.addEventListener('keydown', onKey, true);
      bd.addEventListener('mousedown', (ev) => { if (ev.target === bd) close(); });
      closeBtn.addEventListener('click', () => close());
    }
    return { bd, dlg, hd, closeBtn, close };
  }

  function openConfirmDialog({ title = '确认', message = '', confirmText = '确认', cancelText = '取消', danger = false, zone = '' } = {}) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        resolve(Boolean(val));
      };
      const { bd, dlg, close } = createConfirmShell({
        zone,
        title: title || '确认',
        message: message || '',
        bindEscape: true,
        onDismiss: () => done(false),
      });
      const acts = document.createElement('div');
      acts.className = 'confirm-acts';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'confirm-cancel';
      cancelBtn.textContent = cancelText;
      cancelBtn.addEventListener('click', () => close());
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = danger ? 'confirm-danger' : 'confirm-primary';
      okBtn.textContent = confirmText;
      okBtn.addEventListener('click', () => { done(true); close(); });
      acts.append(cancelBtn, okBtn);
      dlg.appendChild(acts);
      document.body.appendChild(bd);
    });
  }

  window.openConfirmDialog = openConfirmDialog;
  window.AgyUI = Object.freeze({
    resolveZone,
    makeIcon,
    getVisualViewportRect,
    isSoftKeyboardOpen,
    positionFloatingMenu,
    openSwitchMenu,
    openActionMenu,
    createConfirmShell,
    openConfirmDialog,
  });
})();
