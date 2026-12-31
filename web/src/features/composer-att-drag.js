import { el, S } from '../engine/core.js';
import { syncPendingImageOrdinals } from '../engine/composer-editor.js';

let suppressThumbClickUntil = 0;

export function isThumbClickSuppressed() {
  return Date.now() < suppressThumbClickUntil;
}

export function attachImageThumbReorder(thumb, idx, box, opts = {}) {
  if (!thumb) return;
  const initialIdx = idx;
  const hostBox = box;
  const initialOpts = opts;
  const initialGetEntries = typeof opts.getEntries === 'function' ? opts.getEntries : null;
  const initialListLen = initialGetEntries ? initialGetEntries().length : S.pendingImages.length;
  if (!thumb._agyReorderCtx && initialListLen < 2 && !(opts.imageItem && window.AgyIdeas?.dropImagesAt)) return;

  const onPointerDown = (e) => {
    const liveCtx = thumb._agyReorderCtx || null;
    const curInitialIdx = liveCtx && Number.isInteger(liveCtx.railIdx) ? liveCtx.railIdx : initialIdx;
    const curBox = (liveCtx && liveCtx.box) || hostBox;
    const curOpts = liveCtx || initialOpts;
    const getEntries = typeof curOpts.getEntries === 'function' ? curOpts.getEntries : null;
    const getItems = typeof curOpts.getItems === 'function' ? curOpts.getItems : () => S.pendingImages;
    const onOrderChange = typeof curOpts.onOrderChange === 'function' ? curOpts.onOrderChange : () => syncPendingImageOrdinals();
    const onFinish = typeof curOpts.onFinish === 'function' ? curOpts.onFinish : () => {};
    const listLen = getEntries ? getEntries().length : (Array.isArray(getItems()) ? getItems().length : 0);
    const canDragToIdeas = Boolean(curOpts.imageItem && window.AgyIdeas?.dropImagesAt);
    if (listLen < 2 && !canDragToIdeas) return;
    if (e.button !== 0) return;
    if (e.target.closest?.('.media-thumb-act')) return;
    if (e.pointerType !== 'mouse' && (thumb.classList.contains('media-thumb') || thumb.classList.contains('file-thumb'))) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;
    let curIdx = curInitialIdx;
    let holdTimer = null;
    let ghost = null;
    let origRect = null;
    let lastClientX = startX;
    let lastClientY = startY;
    let releaseReorderExclusive = null;

    const thumbEls = () => [...curBox.querySelectorAll(':scope > .media-thumb, :scope > .file-thumb')];

    const createFloatingGhost = () => {
      origRect = thumb.getBoundingClientRect();
      const isFileCard = thumb.classList.contains('file-thumb');
      const g = document.createElement('div');
      g.className = 'media-drag-ghost' + (isFileCard ? ' is-file-ghost' : '');
      g.style.left = origRect.left + 'px';
      g.style.top = origRect.top + 'px';
      g.style.width = origRect.width + 'px';
      g.style.height = origRect.height + 'px';
      if (isFileCard) {
        const clone = thumb.cloneNode(true);
        clone.querySelectorAll('.media-thumb-actions').forEach((n) => n.remove());
        while (clone.firstChild) g.appendChild(clone.firstChild);
      } else {
        const srcImg = thumb.querySelector('img');
        if (srcImg) {
          const cloneImg = document.createElement('img');
          cloneImg.src = srcImg.src;
          cloneImg.alt = srcImg.alt || '';
          g.appendChild(cloneImg);
        }
        const ord = el('span', 'media-thumb-ordinal', String(curIdx + 1));
        g.appendChild(ord);
      }
      g.style.transform = 'translate3d(0px, 0px, 0) scale(1.06)';
      document.body.appendChild(g);
      return g;
    };

    const syncLiveOrdinals = () => {
      thumbEls().forEach((n, nIdx) => {
        const ordEl = n.querySelector('.media-thumb-ordinal');
        if (ordEl) ordEl.textContent = String(nIdx + 1);
        const fOrdEl = n.querySelector('.file-thumb-ordinal');
        if (fOrdEl) fOrdEl.textContent = '#' + (nIdx + 1);
      });
      if (ghost) {
        const gOrd = ghost.querySelector('.media-thumb-ordinal');
        if (gOrd) gOrd.textContent = String(curIdx + 1);
        const gfOrd = ghost.querySelector('.file-thumb-ordinal');
        if (gfOrd) gfOrd.textContent = '#' + (curIdx + 1);
      }
    };

    const beginDrag = () => {
      if (active) return;
      active = true;
      if (!releaseReorderExclusive && window.AgyTouch?.claimExclusiveGesture) {
        releaseReorderExclusive = window.AgyTouch.claimExclusiveGesture();
      }
      ghost = createFloatingGhost();
      curBox.classList.add('is-reordering');
      document.body.classList.add('is-media-dragging');
      thumb.classList.add('is-drag-placeholder');
      try { thumb.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      updateDragPosition(lastClientX, lastClientY);
    };

    const updateDragPosition = (clientX, clientY) => {
      if (!ghost || !origRect) return;
      const dx = clientX - startX;
      const dy = clientY - startY;
      ghost.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.06)`;

      if (canDragToIdeas) {
        const ideaTarget = window.AgyIdeas.highlightDropTarget(clientX, clientY, { allowComposer: false });
        if (ideaTarget) return;
      }
      if (listLen < 2) return;

      const ghostCx = origRect.left + origRect.width / 2 + dx;
      const ghostCy = origRect.top + origRect.height / 2 + dy;
      const list = thumbEls();
      let bestIdx = curIdx;
      let bestDist = Infinity;
      for (let i = 0; i < list.length; i++) {
        const r = list[i].getBoundingClientRect();
        const slotCx = r.left + r.width / 2;
        const slotCy = r.top + r.height / 2;
        const dist = Math.hypot(ghostCx - slotCx, ghostCy - slotCy);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      if (bestIdx !== curIdx) {
        if (getEntries) {
          const arr = getEntries();
          const [movedEntry] = arr.splice(curIdx, 1);
          arr.splice(bestIdx, 0, movedEntry);
          if (typeof curOpts.onEntriesReordered === 'function') curOpts.onEntriesReordered(arr);
        } else {
          const arr = getItems();
          const [movedImg] = arr.splice(curIdx, 1);
          arr.splice(bestIdx, 0, movedImg);
        }
        const kids = thumbEls();
        const movedEl = kids[curIdx];
        const refEl = bestIdx > curIdx ? kids[bestIdx].nextSibling : kids[bestIdx];
        if (movedEl && movedEl.parentNode === curBox) {
          curBox.insertBefore(movedEl, refEl);
        }
        curIdx = bestIdx;
        onOrderChange();
        syncLiveOrdinals();
      }
    };

    holdTimer = setTimeout(beginDrag, 150);

    const onMove = (mv) => {
      lastClientX = mv.clientX;
      lastClientY = mv.clientY;
      const dx = mv.clientX - startX;
      const dy = mv.clientY - startY;
      if (!active) {
        if (Math.hypot(dx, dy) < 6) return;
        clearTimeout(holdTimer);
        beginDrag();
        return;
      }
      updateDragPosition(mv.clientX, mv.clientY);
    };

    const onEnd = (upEv) => {
      clearTimeout(holdTimer);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      try { if (thumb.hasPointerCapture?.(e.pointerId)) thumb.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      document.body.classList.remove('is-media-dragging');
      if (releaseReorderExclusive) {
        releaseReorderExclusive(240);
        releaseReorderExclusive = null;
      }

      if (!active) {
        curBox.classList.remove('is-reordering');
        thumb.classList.remove('is-drag-placeholder');
        if (ghost) { ghost.remove(); ghost = null; }
        return;
      }

      suppressThumbClickUntil = Date.now() + 260;
      const ideaDropHit = (canDragToIdeas && upEv?.type !== 'pointercancel')
        ? window.AgyIdeas.resolveDropTarget(lastClientX, lastClientY, { allowComposer: false })
        : null;
      if (ideaDropHit) {
        if (ghost) { ghost.remove(); ghost = null; }
        curBox.classList.remove('is-reordering');
        thumb.classList.remove('is-drag-placeholder');
        window.AgyIdeas.dropImagesAt(lastClientX, lastClientY, [curOpts.imageItem], { allowComposer: false }).catch(() => {});
        return;
      }
      if (canDragToIdeas) window.AgyIdeas.clearDropTarget();
      const targetRect = thumb.getBoundingClientRect();
      const finalize = () => {
        if (ghost) { ghost.remove(); ghost = null; }
        curBox.classList.remove('is-reordering');
        thumb.classList.remove('is-drag-placeholder');
        onFinish();
      };

      if (ghost && origRect && upEv?.type !== 'pointercancel') {
        const settleDx = targetRect.left - origRect.left;
        const settleDy = targetRect.top - origRect.top;
        ghost.style.transition = 'transform 180ms cubic-bezier(.22, 1, .36, 1), box-shadow 180ms ease';
        ghost.style.boxShadow = '0 4px 12px rgba(0, 0, 0, .14)';
        ghost.style.transform = `translate3d(${settleDx}px, ${settleDy}px, 0) scale(1)`;
        setTimeout(finalize, 185);
      } else {
        finalize();
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };
  thumb.addEventListener('pointerdown', onPointerDown);
  return () => thumb.removeEventListener('pointerdown', onPointerDown);
}

export function attachImageThumbTouchMenu(thumb, { onMention, onDelete } = {}) {
  if (!thumb) return;
  const initialCallbacks = { onMention, onDelete };
  const onContextMenu = (e) => {
    if (window.matchMedia?.('(hover: none), (pointer: coarse)')?.matches || thumb.classList.contains('is-touch-pressing')) {
      e.preventDefault();
    }
  };
  thumb.addEventListener('contextmenu', onContextMenu);

  const onPointerDown = (e) => {
    const ctx = thumb._agyTouchMenuCtx || initialCallbacks;
    if (e.pointerType === 'mouse' || e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const pointerId = e.pointerId;
    let opened = false;
    let holdTimer = null;
    let menuEl = null;
    let atActEl = null;
    let delActEl = null;
    let activeAction = null;
    let releaseExclusive = null;

    const hitTestAction = (x, y) => {
      const pad = 8;
      const candidates = [
        { act: 'mention', node: atActEl },
        { act: 'delete', node: delActEl },
      ];
      let bestAct = null;
      let bestDist = Infinity;
      for (const c of candidates) {
        if (!c.node) continue;
        const r = c.node.getBoundingClientRect();
        if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad) {
          const d = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2));
          if (d < bestDist) {
            bestDist = d;
            bestAct = c.act;
          }
        }
      }
      return bestAct;
    };

    const syncHighlight = (nextAct) => {
      if (nextAct === activeAction) return;
      activeAction = nextAct;
      atActEl?.classList.toggle('is-hovered', activeAction === 'mention');
      delActEl?.classList.toggle('is-hovered', activeAction === 'delete');
      if (activeAction) {
        try { navigator.vibrate?.(8); } catch { /* ignore */ }
      }
    };

    const openMenu = () => {
      if (opened) return;
      opened = true;
      suppressThumbClickUntil = Date.now() + 500;
      if (!releaseExclusive && window.AgyTouch?.claimExclusiveGesture) {
        releaseExclusive = window.AgyTouch.claimExclusiveGesture();
      }
      try { thumb.setPointerCapture?.(pointerId); } catch { /* ignore */ }
      try { navigator.vibrate?.(12); } catch { /* ignore */ }
      thumb.classList.add('is-touch-pressing');

      menuEl = el('div', 'media-touch-radial');
      menuEl.setAttribute('role', 'menu');
      menuEl.setAttribute('aria-label', '图片快捷操作');

      atActEl = el('div', 'media-touch-act mention');
      atActEl.dataset.act = 'mention';
      if (window.kimiIcon) atActEl.appendChild(window.kimiIcon('at'));
      else atActEl.textContent = '@';
      menuEl.appendChild(atActEl);

      delActEl = el('div', 'media-touch-act del');
      delActEl.dataset.act = 'delete';
      if (window.kimiIcon) delActEl.appendChild(window.kimiIcon('trash'));
      else delActEl.textContent = '×';
      menuEl.appendChild(delActEl);

      document.body.appendChild(menuEl);
      const tr = thumb.getBoundingClientRect();
      const mr = menuEl.getBoundingClientRect();
      const margin = 10;
      let left = tr.left + (tr.width - mr.width) / 2;
      left = Math.max(margin, Math.min(left, window.innerWidth - mr.width - margin));
      let top = tr.top - mr.height - 10;
      let placedBelow = false;
      if (top < margin) {
        top = tr.bottom + 10;
        placedBelow = true;
      }
      menuEl.style.left = `${left.toFixed(1)}px`;
      menuEl.style.top = `${top.toFixed(1)}px`;
      if (placedBelow) menuEl.classList.add('is-below');
      requestAnimationFrame(() => menuEl?.classList.add('is-open'));
    };

    const cleanup = () => {
      clearTimeout(holdTimer);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      try { if (thumb.hasPointerCapture?.(pointerId)) thumb.releasePointerCapture(pointerId); } catch { /* ignore */ }
      thumb.classList.remove('is-touch-pressing');
      if (menuEl) {
        menuEl.remove();
        menuEl = null;
      }
      atActEl = null;
      delActEl = null;
      if (releaseExclusive) {
        releaseExclusive(240);
        releaseExclusive = null;
      }
    };

    const onMove = (mv) => {
      if (mv.pointerId !== pointerId) return;
      if (!opened) {
        if (Math.hypot(mv.clientX - startX, mv.clientY - startY) > 12) {
          cleanup();
        }
        return;
      }
      syncHighlight(hitTestAction(mv.clientX, mv.clientY));
    };

    const onEnd = (upEv) => {
      if (upEv.pointerId !== pointerId) return;
      const finalAct = (opened && upEv.type !== 'pointercancel')
        ? hitTestAction(upEv.clientX, upEv.clientY)
        : null;
      const wasOpened = opened;
      cleanup();
      if (!wasOpened) return;
      suppressThumbClickUntil = Date.now() + 360;
      if (finalAct === 'mention') ctx.onMention?.();
      else if (finalAct === 'delete') ctx.onDelete?.();
    };

    holdTimer = setTimeout(openMenu, 260);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };
  thumb.addEventListener('pointerdown', onPointerDown);
  return () => {
    thumb.removeEventListener('contextmenu', onContextMenu);
    thumb.removeEventListener('pointerdown', onPointerDown);
  };
}
