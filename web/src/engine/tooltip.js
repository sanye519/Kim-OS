'use strict';

/* ============================================================================
 * Unified mouse-hover tooltip (global)
 * - Migrates native `title` attributes into `data-agytip` (via MutationObserver
 *   so runtime `el.title = ...` assignments are also intercepted automatically)
 *   so the OS native tooltip never pops up with inconsistent fonts/styles.
 * - Also renders existing `[data-tip]` through the same single bubble element.
 * - Uses pointerType='mouse'/'pen' only: touch taps never trigger hover tooltips.
 * ========================================================================== */
(function initUnifiedHoverTooltip() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if (window.__agyUnifiedHoverTipInit) return;
  window.__agyUnifiedHoverTipInit = true;

  const ATTR = 'data-agytip';
  const MAX_LEN = 1200;
  const SHOW_DELAY_MS = 180;
  const SKIP_TAGS = new Set(['html', 'head', 'link', 'meta', 'style', 'script', 'title']);

  let tipEl = null;
  let activeTarget = null;
  let pendingTarget = null;
  let showTimer = null;
  let currentText = '';

  function isMigratableEl(el) {
    if (!el || el.nodeType !== 1 || !el.hasAttribute) return false;
    return !SKIP_TAGS.has(String(el.tagName || '').toLowerCase());
  }

  function migrateTitleAttr(el) {
    if (!isMigratableEl(el) || !el.hasAttribute('title')) return;
    const val = String(el.getAttribute('title') || '').trim();
    if (val) {
      el.setAttribute(ATTR, val.length > MAX_LEN ? `${val.slice(0, MAX_LEN - 1)}…` : val);
    } else {
      el.removeAttribute(ATTR);
    }
    el.removeAttribute('title');
  }

  function migrateTree(root) {
    if (!root || root.nodeType !== 1) return;
    migrateTitleAttr(root);
    if (!root.querySelectorAll) return;
    const nodes = root.querySelectorAll('[title]');
    for (let i = 0; i < nodes.length; i += 1) migrateTitleAttr(nodes[i]);
  }

  function getTipText(el) {
    if (!el || !el.getAttribute) return '';
    const dt = String(el.getAttribute('data-tip') || '').trim();
    if (dt) return dt;
    return String(el.getAttribute(ATTR) || '').trim();
  }

  function getTipFoot(el) {
    if (!el || !el.getAttribute) return '';
    return String(el.getAttribute('data-tip-foot') || '').trim();
  }

  function renderTipContent(el, text, foot) {
    if (foot) {
      el.classList.add('has-foot');
      el.textContent = '';
      const bodyEl = document.createElement('div');
      bodyEl.className = 'agy-hover-tip-body';
      bodyEl.textContent = text;
      const footEl = document.createElement('div');
      footEl.className = 'agy-hover-tip-foot';
      footEl.textContent = foot;
      el.appendChild(bodyEl);
      el.appendChild(footEl);
    } else {
      el.classList.remove('has-foot');
      el.textContent = text;
    }
  }

  function findTipHost(node) {
    let el = node && node.nodeType === 1 ? node : node?.parentElement;
    let hops = 0;
    while (el && hops < 8) {
      if (getTipText(el)) return el;
      el = el.parentElement;
      hops += 1;
    }
    return null;
  }

  function ensureTipEl() {
    if (tipEl && tipEl.isConnected) return tipEl;
    tipEl = document.createElement('div');
    tipEl.className = 'agy-hover-tip';
    tipEl.setAttribute('role', 'tooltip');
    tipEl.hidden = true;
    (document.body || document.documentElement).appendChild(tipEl);
    return tipEl;
  }

  function positionTip(target) {
    const el = ensureTipEl();
    const r = target.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) return false;
    const tw = el.offsetWidth || 160;
    const th = el.offsetHeight || 32;
    let left = Math.round(r.left + r.width / 2 - tw / 2);
    left = Math.max(10, Math.min(left, window.innerWidth - tw - 10));
    let top = Math.round(r.bottom + 7);
    if (top + th > window.innerHeight - 8) {
      const above = Math.round(r.top - th - 7);
      top = above >= 8 ? above : Math.max(8, Math.min(top, window.innerHeight - th - 8));
    }
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    return true;
  }

  function clearShowTimer() {
    if (showTimer) { clearTimeout(showTimer); showTimer = null; }
    pendingTarget = null;
  }

  function hideTip() {
    clearShowTimer();
    activeTarget = null;
    currentText = '';
    if (tipEl) {
      tipEl.classList.remove('is-visible');
      tipEl.hidden = true;
    }
  }

  function showTipNow(target) {
    pendingTarget = null;
    if (!target || !target.isConnected) { hideTip(); return; }
    if (document.hidden) { hideTip(); return; }
    if (target.getAttribute?.('aria-expanded') === 'true' || target.classList?.contains('open')) { hideTip(); return; }
    const text = getTipText(target);
    if (!text) { hideTip(); return; }
    const foot = getTipFoot(target);
    const visibleLabel = String(target.innerText || target.textContent || '').trim();
    if (visibleLabel && visibleLabel === text && !text.includes('\n') && !foot) { hideTip(); return; }
    const el = ensureTipEl();
    currentText = foot ? `${text}\u0000${foot}` : text;
    renderTipContent(el, text, foot);
    el.hidden = false;
    if (!positionTip(target)) { hideTip(); return; }
    activeTarget = target;
    void el.offsetWidth;
    el.classList.add('is-visible');
  }

  function scheduleShow(target) {
    if (!target) return;
    if (activeTarget === target && !tipEl?.hidden) return;
    if (pendingTarget === target && showTimer) return;
    clearShowTimer();
    pendingTarget = target;
    showTimer = setTimeout(() => {
      showTimer = null;
      showTipNow(target);
    }, SHOW_DELAY_MS);
  }

  document.addEventListener('pointerover', (ev) => {
    if (ev.pointerType && ev.pointerType !== 'mouse' && ev.pointerType !== 'pen') return;
    const host = findTipHost(ev.target);
    if (!host) {
      if (activeTarget && (!ev.relatedTarget || !activeTarget.contains(ev.relatedTarget))) hideTip();
      return;
    }
    scheduleShow(host);
  }, true);

  document.addEventListener('pointerout', (ev) => {
    if (ev.pointerType && ev.pointerType !== 'mouse' && ev.pointerType !== 'pen') return;
    const watch = pendingTarget || activeTarget;
    if (!watch) return;
    if (ev.relatedTarget && watch.contains(ev.relatedTarget)) return;
    // Moving into another element inside the same tip host: findTipHost in pointerover keeps it alive
    hideTip();
  }, true);

  document.addEventListener('focusin', (ev) => {
    const el = ev.target;
    if (!isMigratableEl(el)) return;
    try { if (el.matches(':focus-visible') && el.hasAttribute(ATTR)) scheduleShow(el); } catch { /* ignore */ }
  });
  document.addEventListener('focusout', hideTip, true);
  document.addEventListener('mousedown', hideTip, true);
  document.addEventListener('click', hideTip, true);
  document.addEventListener('contextmenu', hideTip, true);
  document.addEventListener('keydown', hideTip, true);
  document.addEventListener('touchstart', hideTip, { passive: true, capture: true });
  window.addEventListener('scroll', hideTip, true);
  window.addEventListener('resize', hideTip);
  window.addEventListener('blur', hideTip);

  const mo = new MutationObserver((records) => {
    for (const rec of records) {
      if (rec.type === 'attributes') {
        migrateTitleAttr(rec.target);
        if (activeTarget && rec.target === activeTarget) {
          const nt = getTipText(activeTarget);
          const nf = getTipFoot(activeTarget);
          const sig = nf ? `${nt}\u0000${nf}` : nt;
          if (!nt) hideTip();
          else if (sig !== currentText && tipEl && !tipEl.hidden) {
            currentText = sig;
            renderTipContent(tipEl, nt, nf);
            positionTip(activeTarget);
          }
        }
      } else if (rec.type === 'childList' && rec.addedNodes) {
        for (const n of rec.addedNodes) migrateTree(n);
      }
    }
  });

  function startObserve() {
    if (document.documentElement) {
      mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['title', 'data-tip-foot'] });
      migrateTree(document.documentElement);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startObserve, { once: true });
  else startObserve();
})();

