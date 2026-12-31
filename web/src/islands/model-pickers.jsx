import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { unmountLater } from '../shared/hosts.js';
import { DomIcon, KIcon, VIcon } from '../shared/icons.jsx';

const EFFORT_ORDER = window.AgyCore.meta.EFFORT_ORDER;
const EFFORT_LABEL = window.AgyCore.meta.EFFORT_LABEL;
const MODE_META = window.AgyCore.meta.MODE_META;

const splitModel = (m) => window.AgyCore.catalog.splitModel(m);
const fmtCtxShort = (tokens) => window.AgyCore.fmt.ctxShort(tokens);
const modelCapabilities = (group) => window.AgyCore.catalog.modelCapabilities(group);
const modelMetaSummary = (group) => window.AgyCore.catalog.modelMetaSummary(group, S.models);
const modeKeyNorm = (id) => window.AgyCore.meta.modeKeyNorm(id);
const modeDisplayName = (mOrId) => window.AgyCore.meta.modeDisplayName(mOrId);
const modeIconName = (id) => window.AgyCore.meta.modeIconName(id);
const tt = (key, fallback, vars) => (window.AgyI18n ? window.AgyI18n.t(key, fallback, vars) : String(fallback ?? key));

function toggleStarredModel(baseKey, onDone) {
  const cur = new Set((S.serverSettings && S.serverSettings.starredModels) || []);
  if (cur.has(baseKey)) cur.delete(baseKey);
  else cur.add(baseKey);
  const next = [...cur];
  if (S.serverSettings) S.serverSettings.starredModels = next;
  rebuildModelGroups();
  onDone?.();
  api('/api/settings', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ starredModels: next }),
  }).catch(() => {});
}

let openMenu = null;
let openSubMenu = null;
let openMenuRoot = null;
let openSubRoot = null;
let subCloseTimer = null;

function closeSubMenu(immediate = false) {
  if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; }
  if (openSubMenu) {
    const closingSub = openSubMenu;
    const r = openSubRoot;
    openSubMenu = null;
    openSubRoot = null;
    if (immediate) { try { r?.unmount(); } catch { /* ignore */ } closingSub.remove(); }
    else { animateOutAndRemove(closingSub, 135); unmountLater(r); }
  }
  if (openMenu) openMenu.querySelectorAll('.sub-open').forEach((n) => n.classList.remove('sub-open'));
}

function onMenuKeyDown(e) {
  if (!openMenu || e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  closeMenu();
}

function closeMenu() {
  closeSubMenu();
  if (!openMenu) return;
  const closing = openMenu;
  const r = openMenuRoot;
  openMenu = null;
  openMenuRoot = null;
  document.removeEventListener('mousedown', onOutside, true);
  window.removeEventListener('keydown', onMenuKeyDown, true);
  animateOutAndRemove(closing, 135);
  unmountLater(r);
}

function onOutside(e) {
  if (!openMenu) return;
  if (Date.now() < (window.__agySuppressOutsideMenuUntil || 0)) return;
  if (openMenu.__openedAt && (Date.now() - openMenu.__openedAt) < 280 && e.type === 'mousedown') return;
  if (openMenu.contains(e.target) || openSubMenu?.contains(e.target) || openMenu.__btn?.contains(e.target)) return;
  closeMenu();
}

function placeSubmenuEl(sub, menu, rowEl, topOffset = -4) {
  if (window.AgyTouch && typeof window.AgyTouch.placeSubmenu === 'function') {
    window.AgyTouch.placeSubmenu(sub, menu, rowEl);
    return;
  }
  const mr = menu.getBoundingClientRect();
  const rr = rowEl.getBoundingClientRect();
  const sw = sub.offsetWidth;
  const sh = sub.offsetHeight;
  const right = mr.right + 6;
  sub.style.left = (right + sw <= window.innerWidth - 8 ? right : Math.max(8, mr.left - sw - 6)) + 'px';
  sub.style.top = Math.max(8, Math.min(rr.top + topOffset, window.innerHeight - sh - 8)) + 'px';
}

function placeMenuEl(menu, btn, { extraCls = '', isModelMenu = false } = {}) {
  const r = btn.getBoundingClientRect();
  if (extraCls.includes('composer-bar-ctx-menu')) {
    const pad = 12;
    const targetW = Math.max(180, Math.min(r.width, window.innerWidth - pad * 2));
    menu.style.width = `${targetW.toFixed(1)}px`;
    menu.style.maxWidth = `${targetW.toFixed(1)}px`;
    menu.style.left = `${Math.max(pad, Math.min(r.left, window.innerWidth - pad - targetW)).toFixed(1)}px`;
    menu.style.right = 'auto';
    menu.style.bottom = `${(window.innerHeight - r.top + 9).toFixed(1)}px`;
    menu.style.top = 'auto';
    menu.style.maxHeight = `${Math.max(160, Math.min(460, r.top - 16)).toFixed(1)}px`;
    return;
  }
  if (isModelMenu) menu.style.width = Math.min(216, window.innerWidth - 16) + 'px';
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const isLeftAlignedModel = extraCls.includes('model-menu-left');
  const isDropBelowRight = extraCls.includes('drop-below-right');
  if (isDropBelowRight) menu.style.left = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8)) + 'px';
  else if (isModelMenu && !isLeftAlignedModel) menu.style.left = Math.max(8, Math.min(r.left + r.width / 2 - mw / 2, window.innerWidth - mw - 8)) + 'px';
  else menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8)) + 'px';
  const spaceAbove = r.top - 12;
  const spaceBelow = window.innerHeight - r.bottom - 12;
  const openBelow = isDropBelowRight ? (spaceBelow >= mh || spaceBelow >= spaceAbove) : !(spaceAbove >= mh || spaceAbove >= spaceBelow);
  if (!openBelow) {
    menu.style.maxHeight = Math.max(140, Math.min(isModelMenu ? 520 : 400, spaceAbove)) + 'px';
    menu.style.bottom = (window.innerHeight - r.top + 8) + 'px';
  } else {
    menu.style.maxHeight = Math.max(140, Math.min(isModelMenu ? 520 : 400, spaceBelow)) + 'px';
    menu.style.top = (r.bottom + 6) + 'px';
  }
}

function mountSubMenu(rowEl, menu, cls, jsx, topOffset = -4) {
  if (openSubMenu && openSubMenu.__parentRow === rowEl && openSubMenu.isConnected && !openSubMenu.classList.contains('is-closing')) return;
  closeSubMenu(Boolean(openSubMenu));
  rowEl.classList.add('sub-open');
  const sub = document.createElement('div');
  sub.className = cls;
  sub.__parentRow = rowEl;
  sub.addEventListener('mouseenter', () => { if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; } });
  sub.addEventListener('mouseleave', () => { subCloseTimer = setTimeout(closeSubMenu, 160); });
  document.body.appendChild(sub);
  const r = createRoot(sub);
  r.render(jsx);
  openSubMenu = sub;
  openSubRoot = r;
  requestAnimationFrame(() => { if (openSubMenu === sub) placeSubmenuEl(sub, menu, rowEl, topOffset); });
}

function openPicker(btn, items, current, onPick) {
  const same = openMenu && openMenu.__btn === btn;
  closeMenu();
  if (same) return;
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.__btn = btn;
  document.body.appendChild(menu);

  const showSub = (rowEl, it) => {
    if (!Array.isArray(it.subItems) || !it.subItems.length) { closeSubMenu(); return; }
    mountSubMenu(rowEl, menu, 'menu menu-sub', (
      <>
        {it.subTitle && <div className="menu-sub-title">{it.subTitle}</div>}
        {it.subItems.map((si, idx) => (
          <button key={idx} type="button" className={`mi${si.active ? ' on' : ''}`} onClick={(ev) => { ev.stopPropagation(); closeMenu(); onPick(it.value, it, si); }}>
            <span className="mi-lbl">{si.label}</span>
            {si.active && (window.kimiIcon ? <KIcon name="check" cls="mi-chk" /> : <span className="mi-chk">✓</span>)}
          </button>
        ))}
      </>
    ), -4);
  };

  const root = createRoot(menu);
  root.render(
    <>
      {items.map((it, idx) => {
        const hasSub = Array.isArray(it.subItems) && it.subItems.length > 0;
        const active = it.value === current;
        return (
          <button
            key={idx}
            type="button"
            className={`mi${active ? ' on' : ''}`}
            data-agy-close-sub={!hasSub ? '1' : undefined}
            ref={(node) => {
              if (!node) return;
              if (hasSub) node._agyOpenSub = () => { if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; } showSub(node, it); };
              else node._agyCloseSub = closeSubMenu;
            }}
            onMouseEnter={(e) => {
              if (hasSub) { if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; } showSub(e.currentTarget, it); }
              else closeSubMenu();
            }}
            onMouseLeave={() => { if (hasSub) subCloseTimer = setTimeout(closeSubMenu, 160); }}
            onClick={() => { closeMenu(); onPick(it.value, it, null); }}
          >
            {it.vendorModel && window.vendorIconEl ? <VIcon model={it.vendorModel} cls="mi-vico" />
              : it.icon && window.kimiIcon ? <KIcon name={it.icon} cls="mi-vico" /> : null}
            <span className="mi-lbl">{it.label}</span>
            {it.hint && !hasSub && <span className="mh">{it.hint}</span>}
            {active && !hasSub && (window.kimiIcon ? <KIcon name="check" cls="mi-chk" /> : <span className="mi-chk">✓</span>)}
            {hasSub && (
              <span
                style={{ display: 'contents' }}
                onClick={(ev) => { ev.stopPropagation(); if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; } showSub(ev.currentTarget.parentElement, it); }}
              >
                {window.kimiIcon ? <KIcon name="chevron-right" cls="mi-chev" /> : <span className="mi-chev">›</span>}
              </span>
            )}
          </button>
        );
      })}
    </>,
  );

  openMenu = menu;
  openMenuRoot = root;
  requestAnimationFrame(() => {
    if (openMenu !== menu) return;
    const r = btn.getBoundingClientRect();
    if (r.width >= 150) menu.style.minWidth = Math.min(320, Math.round(r.width)) + 'px';
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8)) + 'px';
    const spaceAbove = r.top - 12;
    const spaceBelow = window.innerHeight - r.bottom - 12;
    if (spaceAbove >= mh || spaceAbove >= spaceBelow) {
      menu.style.maxHeight = Math.max(120, Math.min(320, spaceAbove)) + 'px';
      menu.style.bottom = (window.innerHeight - r.top + 8) + 'px';
    } else {
      menu.style.maxHeight = Math.max(120, Math.min(320, spaceBelow)) + 'px';
      menu.style.top = (r.bottom + 6) + 'px';
    }
    menu.querySelector('.mi.on')?.scrollIntoView?.({ block: 'nearest' });
    window.AgyTouch?.attachMenuSlideSelect?.(menu, { getContainers: () => [openMenu, openSubMenu], itemSelector: '.mi:not(:disabled)', close: closeMenu });
  });
  window.addEventListener('keydown', onMenuKeyDown, true);
  setTimeout(() => document.addEventListener('mousedown', onOutside, true), 0);
}

function rebuildModelGroups() {
  const starred = (S.serverSettings && S.serverSettings.starredModels) || [];
  S.bases = window.AgyCore.catalog.buildModelGroups(Array.isArray(S.models) ? S.models : [], starred);
  window.AgyBtw?.syncModelUI?.();
}

function selectModelGroup(group, chosenEffort = null) {
  if (!group) return;
  const efforts = Array.isArray(group.efforts) ? group.efforts : [];
  const chosenObj = (chosenEffort ? efforts.find((e) => e.effort === chosenEffort) : null)
    || (S.base === group.base ? efforts.find((e) => e.effort === S.effort) : null)
    || (group.defaultEffort ? efforts.find((e) => e.effort === group.defaultEffort) : null)
    || efforts.find((e) => e.effort === 'medium')
    || efforts[0];
  S.base = group.base;
  S.effort = chosenObj ? (chosenObj.effort || null) : null;
  applyModel();
}

function paintPickers() {
  const g = S.bases.find((x) => x.base === S.base);
  if ($('modelLogo')) { $('modelLogo').innerHTML = ''; if (g && window.vendorIconEl) $('modelLogo').appendChild(window.vendorIconEl(g)); }
  if ($('modelLabel')) $('modelLabel').textContent = g ? g.name : tt('composer.model', '模型');
  const eff = g && g.efforts.find((e) => e.effort === S.effort);
  if ($('effortBadge')) $('effortBadge').textContent = eff && eff.effort ? (EFFORT_LABEL[eff.effort] || eff.effort) : '';
  if ($('modelBtn')) $('modelBtn').title = tt('composer.modelTitle', '切换模型');
  window.AgyBtw?.syncModelUI?.();
}

function getEffectivePermissionModeId() {
  if (S.modeId && modeKeyNorm(S.modeId) !== 'plan') return S.modeId;
  if (S._prePlanModeId && modeKeyNorm(S._prePlanModeId) !== 'plan') {
    const found = S.modes.find((x) => x.id === S._prePlanModeId);
    if (found) return found.id;
  }
  const savedPerm = DEF?.permissionModeId || S.serverSettings?.defaultPermissionMode;
  if (savedPerm && modeKeyNorm(savedPerm) !== 'plan') {
    const found = S.modes.find((x) => x.id === savedPerm);
    if (found) return found.id;
  }
  const fallback = S.modes.find((x) => x.id === 'default' || x.id === 'auto') || S.modes.find((x) => modeKeyNorm(x.id) !== 'plan');
  return fallback ? fallback.id : 'default';
}

function paintMode() {
  const permId = getEffectivePermissionModeId();
  if (permId && modeKeyNorm(permId) !== 'plan') S._prePlanModeId = permId;
  const m = S.modes.find((x) => x.id === permId);
  if ($('modeLabel')) $('modeLabel').textContent = modeDisplayName(m || permId);
  if ($('modeBtn')) $('modeBtn').dataset.mode = modeKeyNorm(permId);
  if ($('modeIco') && window.kimiIcon) { $('modeIco').innerHTML = ''; $('modeIco').appendChild(window.kimiIcon(modeIconName(permId))); }
  if (S.modeId === 'plan' && S.workMode !== 'plan') { S.workMode = 'plan'; renderWorkModeRow(); }
  else if (S.modeId && S.modeId !== 'plan' && S.workMode === 'plan') { S.workMode = null; renderWorkModeRow(); }
}

function syncModelFromId(modelId, explicitThought) {
  if (!modelId) return;
  const found = S.models.find((m) => m.id === modelId);
  if (!found) {
    const idStr = String(modelId);
    const effMatch = idStr.match(/-(off|minimal|low|medium|high|xhigh|max)$/i);
    const bareTarget = effMatch ? idStr.slice(0, -effMatch[0].length) : idStr;
    const normCode = (v) => String(v || '')
      .replace(/^(gemini-)(?:\d+(?:\.\d+)?-)?(helium|hydrogen|neon|argon|carbon|lithium|boron|oxygen)$/i, '$1$2')
      .toLowerCase();
    const bareCode = normCode(bareTarget);
    const grp = S.bases.find((b) => b.base === idStr || b.base === bareTarget || (bareCode && normCode(b.base) === bareCode))
      || S.bases.find((b) => (b.efforts || []).some((e) => e.id === idStr || (bareTarget && e.id.startsWith(bareTarget + '-'))));
    if (grp) {
      const effs = Array.isArray(grp.efforts) ? grp.efforts : [];
      const wantEff = explicitThought || (effMatch ? effMatch[1].toLowerCase() : '') || grp.defaultEffort || '';
      const pick = (wantEff && effs.find((e) => e.effort === wantEff))
        || (wantEff === 'high' && effs.find((e) => e.effort === 'medium'))
        || effs.find((e) => e.effort === 'medium')
        || effs[0];
      S.base = grp.base;
      S.effort = pick?.effort || explicitThought || null;
      S.modelId = pick?.id || (effs[0]?.id) || idStr;
      paintPickers();
      setCtxUsage(S.ctxUsage ? { used: S.ctxUsage.used, size: resolveModelMaxContext(S.modelId) } : null);
      if (S.quotaData) updateUsageFabBadge(S.quotaData);
      return;
    }
    S.modelId = modelId;
    S.base = modelId;
    S.effort = explicitThought || null;
    if ($('modelLogo')) $('modelLogo').innerHTML = '';
    if ($('modelLabel')) $('modelLabel').textContent = String(modelId).split(':').pop() || modelId;
    if ($('effortBadge')) $('effortBadge').textContent = S.effort ? (EFFORT_LABEL[S.effort] || S.effort) : '';
    setCtxUsage(S.ctxUsage ? { used: S.ctxUsage.used, size: resolveModelMaxContext(S.modelId) } : null);
    return;
  }
  const p = splitModel(found);
  S.base = p.base;
  const grp = S.bases.find((x) => x.base === p.base);
  const desiredEffort = explicitThought || p.effort;
  if (grp && grp.efforts.length) {
    if (desiredEffort && grp.efforts.some((e) => e.effort === desiredEffort)) S.effort = desiredEffort;
    else if (grp.defaultEffort && grp.efforts.some((e) => e.effort === grp.defaultEffort)) S.effort = grp.defaultEffort;
    else if (!grp.efforts.some((e) => e.effort === S.effort)) S.effort = (grp.efforts.find((e) => e.effort === 'medium') || grp.efforts[0]).effort;
    const matched = grp.efforts.find((e) => e.effort === S.effort);
    S.modelId = matched ? matched.id : p.id;
  } else {
    S.effort = desiredEffort || null;
    S.modelId = p.id;
  }
  paintPickers();
  setCtxUsage(S.ctxUsage ? { used: S.ctxUsage.used, size: resolveModelMaxContext(S.modelId) } : null);
  if (S.quotaData) updateUsageFabBadge(S.quotaData);
}

let modelSyncSeq = 0;
function applyModel() {
  const g = S.bases.find((x) => x.base === S.base);
  if (!g) return Promise.resolve();
  const eff = g.efforts.find((e) => e.effort === S.effort) || g.efforts[0];
  if (!eff) return Promise.resolve();
  S.modelId = eff.id; S.effort = eff.effort;
  DEF.base = S.base; DEF.effort = S.effort; saveDEF();
  paintPickers();
  setCtxUsage(S.ctxUsage ? { used: S.ctxUsage.used, size: resolveModelMaxContext(S.modelId) } : null);
  if (S.quotaData) updateUsageFabBadge(S.quotaData);
  if (!S.sid) return Promise.resolve();
  const seq = ++modelSyncSeq; const targetSid = S.sid; S._modelSyncInFlight = true;
  return api('/api/session/' + targetSid + '/model', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: eff.id, level: eff.effort || '' }),
  }).then((res) => {
    if (seq !== modelSyncSeq || !res || S.sid !== targetSid) return res;
    if (res.warning && typeof toast === 'function') toast(res.warning, { tone: 'info' });
    if (res.model && (res.model !== eff.id || (res.thought || '') !== S.effort)) syncModelFromId(res.model, res.thought || '');
    return res;
  }).catch((err) => { if (seq === modelSyncSeq) setStatus(err.message, true); })
    .finally(() => { if (seq === modelSyncSeq) S._modelSyncInFlight = false; });
}

function openKimiPopup(anchorBtn, buildFn, extraCls) {
  if (openMenu && openMenu.__btn === anchorBtn) {
    if (openMenu.__fromLongPress && openMenu.__openedAt && (Date.now() - openMenu.__openedAt) < 1100) return;
    closeMenu(); return;
  }
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'kmenu' + (extraCls ? ' ' + extraCls : '');
  menu.__btn = anchorBtn;
  menu.__openedAt = Date.now();
  buildFn(menu, closeMenu);
  document.body.appendChild(menu);
  placeMenuEl(menu, anchorBtn, { extraCls: extraCls || '', isModelMenu: Boolean(extraCls && extraCls.includes('model-menu')) });
  openMenu = menu;
  window.AgyTouch?.attachMenuSlideSelect?.(menu, { getContainers: () => [openMenu, openSubMenu], close: closeMenu });
  setTimeout(() => document.addEventListener('mousedown', onOutside, true), 0);
}

function ModelSwitchModalBody({ opts, onClose }) {
  const getSel = typeof opts.getSelection === 'function' ? opts.getSelection : () => ({ base: S.base, effort: S.effort });
  const pickGroup = typeof opts.onPick === 'function' ? opts.onPick : (group) => selectModelGroup(group);
  const allLabel = tt('model.all', '全部');
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState(allLabel);
  const [, setStarTick] = useState(0);
  const [kbdIdx, setKbdIdx] = useState(() => {
    const curBase = (getSel() || {}).base || '';
    const idx = S.bases.findIndex((b) => b.base === curBase);
    return idx >= 0 ? idx : 0;
  });
  const inpRef = useRef(null);
  const listRef = useRef(null);

  useEffect(() => {
    requestAnimationFrame(() => window.focusIfDesktop?.(inpRef.current));
    if (listRef.current) window.AgyTouch?.attachMenuSlideSelect?.(listRef.current, { getContainers: () => [listRef.current], itemSelector: '.mm-row:not(:disabled)' });
  }, []);

  const baseList = typeof opts.filterGroup === 'function' ? S.bases.filter(opts.filterGroup) : S.bases;
  const provs = [allLabel];
  for (const b of baseList) { const p = b.providerName || 'Antigravity'; if (!provs.includes(p)) provs.push(p); }
  const curTab = provs.includes(activeTab) ? activeTab : allLabel;
  const q = query.trim().toLowerCase();
  const visible = baseList.filter((b) => {
    const prov = b.providerName || 'Antigravity';
    if (curTab !== allLabel && prov !== curTab) return false;
    if (!q) return true;
    return `${b.name} ${b.base} ${prov} ${modelMetaSummary(b)}`.toLowerCase().includes(q);
  });
  const safeKbd = visible.length ? Math.max(0, Math.min(visible.length - 1, kbdIdx)) : -1;
  const curBase = (getSel() || {}).base || '';

  useEffect(() => {
    if (safeKbd >= 0) listRef.current?.querySelectorAll('.mm-row')?.[safeKbd]?.scrollIntoView({ block: 'nearest' });
  }, [safeKbd]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
      else if (e.key === 'ArrowDown' && visible.length) { e.preventDefault(); setKbdIdx((safeKbd + 1) % visible.length); }
      else if (e.key === 'ArrowUp' && visible.length) { e.preventDefault(); setKbdIdx((safeKbd - 1 + visible.length) % visible.length); }
      else if (e.key === 'Enter' && visible.length) { e.preventDefault(); pickGroup(visible[safeKbd] || visible[0], null); onClose(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [visible, safeKbd]);

  return (
    <div className="confirm-dialog model-modal-dlg">
      <div className="mm-hd">
        <div className="mm-hd-left"><h3 className="mm-title">{opts.title || tt('model.title', '切换模型')}</h3></div>
        <button type="button" className="confirm-close" title={tt('common.close', '关闭')} onClick={onClose}>
          {window.kimiIcon ? <KIcon name="close" /> : '×'}
        </button>
      </div>
      <div className="mm-search-wrap">
        <input ref={inpRef} type="text" className="mm-search-inp" placeholder={tt('model.searchPh', '搜索模型或提供商...')} value={query} onChange={(e) => { setQuery(e.target.value); setKbdIdx(0); }} />
        <button type="button" className="mm-clear" title={tt('model.clearSearch', '清空搜索')} hidden={!q} onClick={() => { setQuery(''); setKbdIdx(0); inpRef.current?.focus(); }}>×</button>
      </div>
      <div className="mm-tabs">
        {provs.map((p) => (
          <button key={p} type="button" className={`mm-tab${curTab === p ? ' on' : ''}`} onClick={() => { setActiveTab(p); setKbdIdx(0); }}>{p}</button>
        ))}
        <button type="button" className="mm-tab mm-cfg-btn" onClick={() => { onClose(); openSettings('providers'); }}>
          <KIcon name="bolt" /><span>{tt('model.providers', '模型供应商')}</span>
        </button>
      </div>
      <div ref={listRef} className="mm-list">
        {!visible.length ? <div className="mm-empty">{tt('model.empty', '没有匹配的模型')}</div> : visible.map((b, idx) => {
          const isCur = b.base === curBase;
          return (
            <button
              key={b.base}
              type="button"
              className={`mm-row${isCur ? ' on' : ''}${idx === safeKbd ? ' kbd' : ''}`}
              onMouseEnter={() => setKbdIdx(idx)}
              onClick={() => { pickGroup(b, null); onClose(); }}
            >
              <VIcon model={b} cls="mm-vendor-ico" />
              <span className="mm-main"><span className="mm-name">{b.name}</span><span className="mm-meta">{modelMetaSummary(b)}</span></span>
              <span className="mm-acts">
                {isCur && window.kimiIcon && <span className="mm-chk"><KIcon name="check" /></span>}
                {window.kimiIcon && (
                  <button type="button" className={`mm-star${b.starred ? ' on' : ''}`} title={b.starred ? '取消星标' : '设为星标模型'} onClick={(ev) => { ev.stopPropagation(); toggleStarredModel(b.base, () => setStarTick((n) => n + 1)); }}>
                    <KIcon name={b.starred ? 'star' : 'star-outline'} />
                  </button>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function openModelSwitchModal(opts = {}) {
  if (!S.bases.length) return;
  const bd = document.createElement('div');
  bd.className = 'confirm-backdrop';
  bd.setAttribute('role', 'dialog');
  bd.setAttribute('aria-modal', 'true');
  document.body.appendChild(bd);
  const root = createRoot(bd);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (typeof animateOutAndRemove === 'function') animateOutAndRemove(bd, 150);
    else bd.remove();
    unmountLater(root);
  };
  bd.addEventListener('click', (e) => { if (e.target === bd) close(); });
  root.render(<ModelSwitchModalBody opts={opts} onClose={close} />);
}

function openModelEffortMenu(anchorBtn, opts = {}) {
  if (!S.bases.length && Array.isArray(S.models) && S.models.length) rebuildModelGroups();
  if (!anchorBtn || !S.bases.length) return;
  const getSel = typeof opts.getSelection === 'function' ? opts.getSelection : () => ({ base: S.base, effort: S.effort });
  const pickGroup = typeof opts.onPick === 'function' ? opts.onPick : (group, effort) => selectModelGroup(group, effort);
  const onMoreModels = typeof opts.onMoreModels === 'function' ? opts.onMoreModels : () => openModelSwitchModal();
  const getVisibleBases = () => (typeof opts.filterGroup === 'function' ? S.bases.filter(opts.filterGroup) : S.bases);

  openKimiPopup(anchorBtn, (menu, done) => {
    if (typeof opts.leadingRows === 'function') opts.leadingRows(menu, done);

    const listHost = document.createElement('div');
    listHost.className = 'kmenu-list';
    menu.appendChild(listHost);
    const listRoot = createRoot(listHost);

    const showEfforts = (row, group) => {
      const efforts = (group.efforts || []).filter((e) => e.effort);
      if (!efforts.length) { closeSubMenu(); return; }
      const selNow = getSel() || {};
      mountSubMenu(row, menu, 'kmenu model-effort-sub', (
        <>
          {efforts.map((effort) => {
            const active = Boolean(group.base === selNow.base && selNow.effort === effort.effort);
            return (
              <button key={effort.effort} type="button" className={`kmenu-row${active ? ' on' : ''}`} onClick={(ev) => { ev.stopPropagation(); pickGroup(group, effort.effort); done(); }}>
                {EFFORT_LABEL[effort.effort] || effort.effort}
                {active && <KIcon name="check" cls="km-active-chk" />}
              </button>
            );
          })}
        </>
      ), -5);
    };

    const renderList = () => {
      closeSubMenu();
      const curSel = getSel() || {};
      const visibleBases = getVisibleBases();
      listRoot.render(
        <>
          {visibleBases.map((group) => {
            const active = group.base === curSel.base;
            const hasEfforts = (group.efforts || []).some((e) => e.effort);
            const hoverOk = () => !window.__agyMobileMenuSliding && (!window.matchMedia || window.matchMedia('(hover: hover)').matches);
            return (
              <div
                key={group.base}
                role="menuitem"
                tabIndex={0}
                className={`kmenu-row kmenu-model-row${active ? ' on' : ''}`}
                data-agy-close-sub={!hasEfforts ? '1' : undefined}
                ref={(node) => {
                  if (!node) return;
                  if (hasEfforts) node._agyOpenSub = () => { if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; } showEfforts(node, group); };
                  else node._agyCloseSub = closeSubMenu;
                }}
                onMouseEnter={(e) => { if (!hoverOk()) return; if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; } showEfforts(e.currentTarget, group); }}
                onMouseLeave={() => { if (!hoverOk()) return; subCloseTimer = setTimeout(closeSubMenu, 160); }}
                onFocus={(e) => { if (!hoverOk()) return; try { if (!e.currentTarget.matches(':focus-visible')) return; } catch { /* ignore */ } showEfforts(e.currentTarget, group); }}
                onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pickGroup(group, null); done(); } }}
              >
                <button type="button" className="km-model-pick" onClick={() => { pickGroup(group, null); done(); }}>
                  {window.vendorIconEl ? <VIcon model={group} /> : <KIcon name="model" />}
                  <span className="km-main"><span className="km-title">{group.name}</span></span>
                  {active && window.kimiIcon && <span style={{ display: 'contents', color: 'var(--accent)' }}><KIcon name="check" cls="km-active-chk" /></span>}
                  {hasEfforts && window.kimiIcon && (
                    <span style={{ display: 'contents' }} onClick={(ev) => { ev.stopPropagation(); if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; } showEfforts(ev.currentTarget.closest('.kmenu-model-row'), group); }}>
                      <KIcon name="chevron-right" cls="km-effort-chev" />
                    </span>
                  )}
                </button>
                {window.kimiIcon && (
                  <button
                    type="button"
                    className={`km-star${group.starred ? ' on' : ''}`}
                    title={group.starred ? tt('model.unstar', '取消星标') : tt('model.star', '设为星标模型')}
                    aria-label={group.starred ? tt('model.unstar', '取消星标') : tt('model.star', '设为星标模型')}
                    onClick={(ev) => { ev.stopPropagation(); toggleStarredModel(group.base, renderList); }}
                  >
                    <KIcon name={group.starred ? 'star' : 'star-outline'} />
                  </button>
                )}
              </div>
            );
          })}
        </>,
      );
    };
    renderList();

    menu.appendChild(el('div', 'kmenu-sep'));
    const moreBtn = el('button', 'kmenu-row kmenu-more');
    moreBtn.type = 'button';
    const moreMain = el('span', 'km-main');
    moreMain.appendChild(el('span', 'km-title', tt('model.more', '更多模型')));
    moreBtn.appendChild(moreMain);
    if (window.kimiIcon) moreBtn.appendChild(window.kimiIcon('chevron-right', 'km-caret'));
    moreBtn.addEventListener('click', () => { done(); onMoreModels(); });
    menu.appendChild(moreBtn);
  }, 'model-menu');
}

const openComposerModelMenu = () => openModelEffortMenu($('modelBtn'));

let modeSyncSeq = 0;
function openComposerModeMenu() {
  openKimiPopup($('modeBtn'), (menu, done) => {
    const root = createRoot(menu);
    const render = () => {
      const activePermId = getEffectivePermissionModeId();
      const Row = ({ icon, title, active, onClick }) => (
        <button type="button" className={`kmenu-row${active ? ' on' : ''}`} onClick={(ev) => { ev.stopPropagation(); onClick(); render(); }}>
          <KIcon name={icon} />
          <span className="km-main"><span className="km-title">{title}</span></span>
          {active && window.kimiIcon && <span style={{ display: 'contents', color: 'var(--accent)' }}><KIcon name="check" /></span>}
        </button>
      );
      root.render(
        <>
          <Row icon="target" title="目标模式" active={S.workMode === 'goal'} onClick={() => setWorkMode('goal')} />
          <Row icon="file-edit" title="计划模式" active={S.workMode === 'plan' || S.modeId === 'plan'} onClick={() => togglePlanWorkMode()} />
          <div className="kmenu-sep" />
          {S.modes.filter((m) => modeKeyNorm(m.id) !== 'plan').map((m) => {
            const mKey = modeKeyNorm(m.id);
            const meta = MODE_META[mKey] || {};
            return (
              <Row
                key={m.id}
                icon={meta.icon || 'shield-question'}
                title={modeDisplayName(m)}
                active={m.id === activePermId}
                onClick={() => {
                  S._prePlanModeId = m.id; DEF.permissionModeId = m.id;
                  if (S.serverSettings) S.serverSettings.defaultPermissionMode = m.id;
                  api('/api/settings', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ defaultPermissionMode: m.id }),
                  }).then((r) => { if (r?.settings) S.serverSettings = r.settings; }).catch(() => {});
                  if (S.workMode === 'plan' || modeKeyNorm(S.modeId) === 'plan') { saveDEF(); paintMode(); return; }
                  S.modeId = m.id; DEF.modeId = m.id; saveDEF(); paintMode();
                  if (!S.sid) return;
                  const seq = ++modeSyncSeq;
                  api('/api/session/' + S.sid + '/mode', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modeId: m.id }) })
                    .catch((err) => { if (seq === modeSyncSeq) setStatus(err.message, true); });
                }}
              />
            );
          })}
        </>,
      );
      void done;
    };
    render();
  });
}

Object.defineProperty(window, 'openMenu', { get: () => openMenu, set: (v) => { openMenu = v; }, configurable: true });
Object.defineProperty(window, 'openSubMenu', { get: () => openSubMenu, set: (v) => { openSubMenu = v; }, configurable: true });
Object.assign(window, {
  EFFORT_ORDER,
  EFFORT_LABEL,
  MODE_META,
  splitModel,
  fmtCtxShort,
  modelCapabilities,
  modelMetaSummary,
  toggleStarredModel,
  closeSubMenu,
  closeMenu,
  openPicker,
  rebuildModelGroups,
  modeKeyNorm,
  modeDisplayName,
  modeIconName,
  selectModelGroup,
  paintPickers,
  getEffectivePermissionModeId,
  paintMode,
  syncModelFromId,
  applyModel,
  openKimiPopup,
  openModelSwitchModal,
  openModelEffortMenu,
  openComposerModelMenu,
  openComposerModeMenu,
});
