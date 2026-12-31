import { renderReactHost, unmountReactHost } from '../../shared/hosts.js';
import { RightFilesTab, RightLauncher, RpTabBar } from './components.jsx';

const RIGHT_PANEL_STATE_KEY = 'agy.rightPanelState.v1';
const SIMPLE_TAB_TITLES = { browser: '浏览器', ideas: '收藏夹', btw: '旁路' };
const CENTER_ICONS = { files: 'folder-closed', ideas: 'ideas', btw: 'chat-bubble' };
let rpSeq = 0;

function copyFileTabState(src = {}, target = {}) {
  target.selectedFile = src.selectedFile || '';
  target.fileCwd = src.fileCwd || '';
  target.fileData = src.fileData || null;
  target.fileLoading = Boolean(src.fileLoading);
  target.fileError = src.fileError || null;
  target.mdMode = src.mdMode || 'preview';
  target.filter = src.filter || '';
  target.expandedDirs = src.expandedDirs instanceof Set ? src.expandedDirs : new Set();
  if (src.nodes !== undefined) { target.nodes = src.nodes || null; target.nodesCwd = src.nodesCwd || ''; }
  target.fileScrollMap = src.fileScrollMap instanceof Map ? src.fileScrollMap : new Map();
  return target;
}

function saveRightPanelState() {
  if (S._rpRestoring) return;
  const rp = $('rightPanel');
  const isDockedOpen = Boolean(rp && !rp.hidden && !rp.classList.contains('is-closing') && !rightPeekActive && !rightAutoPinnedFromPeek && !S.browserPanelAutoOpened && !isMobile());
  const tabs = [];
  let activeIndex = -1;
  for (const t of (S.rpTabs || [])) {
    if (!t || (t.kind !== 'files' && t.kind !== 'ideas')) continue;
    if (t.id === S.rpActiveId) activeIndex = tabs.length;
    tabs.push(t.kind === 'files'
      ? { kind: 'files', title: t.title || '文件', selectedFile: t.selectedFile || '', mdMode: t.mdMode === 'edit' ? 'edit' : 'preview', filter: t.filter || '', expandedDirs: t.expandedDirs instanceof Set ? [...t.expandedDirs] : [] }
      : { kind: 'ideas', title: t.title || '收藏夹' });
  }
  try { localStorage.setItem(RIGHT_PANEL_STATE_KEY, JSON.stringify({ open: isDockedOpen, activeIndex, activeKind: S.rightTab || 'launcher', tabs })); } catch { /* ignore */ }
}

function restoreRightPanelState() {
  if (isMobile()) return;
  const saved = readJson(RIGHT_PANEL_STATE_KEY);
  if (!saved || saved.open !== true) return;
  S._rpRestoring = true;
  try {
    S.rpTabs = []; S.rpActiveId = null;
    for (const item of (Array.isArray(saved.tabs) ? saved.tabs : [])) {
      if (item?.kind === 'files') {
        const tab = activateOrCreateRightTab('files');
        if (tab) Object.assign(tab, { selectedFile: String(item.selectedFile || ''), mdMode: item.mdMode === 'edit' ? 'edit' : 'preview', filter: String(item.filter || ''), expandedDirs: new Set(Array.isArray(item.expandedDirs) ? item.expandedDirs : []) });
      } else if (item?.kind === 'ideas') activateOrCreateRightTab('ideas');
    }
    if (S.rpTabs.length) {
      const idx = Number(saved.activeIndex);
      const target = (Number.isInteger(idx) && idx >= 0 && idx < S.rpTabs.length) ? S.rpTabs[idx] : S.rpTabs[0];
      S.rpActiveId = target.id; S.rightTab = target.kind;
    } else { S.rpActiveId = null; S.rightTab = 'launcher'; }
    openRightPanel(null, { peek: false, manualPin: true });
  } finally { S._rpRestoring = false; }
  saveRightPanelState();
}

function getActiveRightTabObj() {
  return S.rpActiveId ? (S.rpTabs.find((t) => t.id === S.rpActiveId) || null) : null;
}

function activateOrCreateRightTab(kind, options = {}) {
  let tab = null;
  if (kind === 'files') {
    tab = S.rpTabs.find((t) => t.kind === 'files') || { id: 'files-' + (++rpSeq), kind: 'files', title: '文件', selectedFile: '', fileData: null, filter: '', expandedDirs: new Set(), nodes: null, gearOpen: false };
  } else if (kind in SIMPLE_TAB_TITLES) {
    tab = S.rpTabs.find((t) => t.kind === kind) || { id: `${kind}-${++rpSeq}`, kind, title: SIMPLE_TAB_TITLES[kind] };
    if (kind === 'browser' && typeof browserLiveState !== 'undefined' && !options?.auto) browserLiveState.manualActive = true;
  } else if (kind === 'doc') {
    const title = String($('docprevTitle')?.textContent || '文档预览').trim() || '文档预览';
    tab = S.rpTabs.find((t) => t.kind === 'doc') || { id: 'doc-' + (++rpSeq), kind: 'doc', title };
    tab.title = title;
  } else if (kind === 'agent' && S.activeSubagentId) {
    const sub = S.subagents.get(S.activeSubagentId), id = 'agent-' + S.activeSubagentId;
    tab = S.rpTabs.find((t) => t.id === id) || { id, kind: 'agent', title: sub?.description || '子代理', agentId: S.activeSubagentId };
    if (sub?.description) tab.title = sub.description;
  } else return null;
  if (!S.rpTabs.includes(tab)) S.rpTabs.push(tab);
  S.rpActiveId = tab.id; S.rightTab = kind;
  return tab;
}

function closeRightPanelTab(tabId, opts = {}) {
  const idx = S.rpTabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return;
  const [removed] = S.rpTabs.splice(idx, 1);
  let closedAutoBrowserPanel = false;
  if (removed?.kind === 'browser') {
    if (typeof browserLiveState !== 'undefined') browserLiveState.manualActive = false;
    const inActiveTurn = Boolean(
      S.busy
      || (typeof hasRunningBgSubagents === 'function' && hasRunningBgSubagents())
      || isBrowserTaskActive?.()
      || S.browserActiveInTurn,
    );
    if (inActiveTurn) S.browserAutoOpenSuppressedInTurn = true;
    closedAutoBrowserPanel = Boolean(S.browserPanelAutoOpened || rightPeekActive);
    S.browserPanelAutoOpened = false; S.browserAutoOpenedTab = false; S.browserPrevTabId = null;
    cancelBrowserPanelAutoClose?.(); stopBrowserLiveStream();
  }
  if (removed?.kind === 'doc' && window.isDocPreviewDocked?.()) window.finalizeDockedDocPreview?.();
  if (removed?.kind === 'btw' && !opts?.preserveBtw) window.AgyBtw?.cancel?.();
  if (removed?.kind === 'agent') {
    for (const [, node] of S.subagentNodes) node.classList.remove('active');
    if (S.activeSubagentId === removed.agentId) S.activeSubagentId = null;
  }
  if (S.rpActiveId === tabId) {
    const next = S.rpTabs[idx] || S.rpTabs[idx - 1] || null;
    S.rpActiveId = next ? next.id : null; S.rightTab = next ? next.kind : 'launcher';
    if (next?.kind === 'agent') {
      S.activeSubagentId = next.agentId;
      for (const [id, node] of S.subagentNodes) node.classList.toggle('active', id === next.agentId);
    }
  }
  if (!S.rpTabs.length && closedAutoBrowserPanel) {
    closeRightPanel({ manual: true });
    syncRightPanelIcon();
    saveRightPanelState();
    return;
  }
  if (!S.rpTabs.length && rightAutoPinnedFromPeek && !isMobile()) {
    const returnMode = rightAutoPinReturnMode;
    rightAutoPinnedFromPeek = false; rightAutoPinReturnMode = 'peek';
    if (returnMode === 'close') { closeRightPanel(); syncRightPanelIcon(); saveRightPanelState(); return; }
    rightPeekActive = true;
    $('app')?.classList.add('right-peek');
    try { const rp = $('rightPanel'); if (rp && document.activeElement && rp.contains(document.activeElement)) document.activeElement.blur(); } catch { /* ignore */ }
    syncRightPanelIcon();
  }
  renderRightPanel(); saveRightPanelState();
}

function renderRpTabBar() {
  $('rightPanel')?.classList.toggle('is-empty-tabs', !S.rpTabs?.length);
  const list = $('rpTabList');
  if (list) {
    renderReactHost(list, <RpTabBar tabs={S.rpTabs} activeId={S.rpActiveId} onClose={(id) => closeRightPanelTab(id)} onSelect={(t) => {
      if (S.rightTab === 'browser' && t.kind !== 'browser' && (S.busy || isBrowserTaskActive?.() || S.browserActiveInTurn)) {
        S.browserAutoOpenSuppressedInTurn = true; S.browserPanelAutoOpened = false; S.browserAutoOpenedTab = false; S.browserPrevTabId = null;
        cancelBrowserPanelAutoClose?.();
      }
      const switchingToTab = S.rpActiveId !== t.id;
      S.rpActiveId = t.id; S.rightTab = t.kind;
      // 仅主动从别的标签切到浏览器时标记为手动接管；重复轻点当前已自动打开的浏览器标签不锁死自动收回
      if (t.kind === 'browser' && switchingToTab && typeof browserLiveState !== 'undefined') browserLiveState.manualActive = true;
      if (t.kind === 'agent') {
        S.activeSubagentId = t.agentId;
        for (const [id, node] of S.subagentNodes) node.classList.toggle('active', id === t.agentId);
      }
      renderRightPanel(); saveRightPanelState();
    }} />);
  }
  const expBtn = $('rightExpandBtn');
  if (expBtn) { const active = getActiveRightTabObj(); expBtn.hidden = !Boolean(!isMobile() && active && ['files', 'doc', 'ideas', 'agent'].includes(active.kind)); }
}

function openRightPanel(kind, options = {}) {
  const app = $('app'), rp = $('rightPanel');
  if (!rp) return;
  const wasPeek = Boolean(rightPeekActive), wasClosed = Boolean(rp.hidden || rp.classList.contains('is-closing'));
  const wasManuallyPinned = !wasClosed && !wasPeek && !rightAutoPinnedFromPeek;
  if (kind) activateOrCreateRightTab(kind, options);
  else if (!getActiveRightTabObj() && S.rpTabs.length) { S.rpActiveId = S.rpTabs[0].id; S.rightTab = S.rpTabs[0].kind; }
  else if (!S.rpTabs.length) { S.rpActiveId = null; S.rightTab = 'launcher'; }
  cancelAnimatedClose(rp);
  if (isMobile()) {
    closeMobileDrawer({ immediate: true });
    app?.classList.remove('right-peek', 'mobile-right-closing');
    rightPeekActive = false; rightAutoPinnedFromPeek = false; rightAutoPinReturnMode = 'peek';
    scheduleRightDrawerPrewarm?.();
    window.AgyOverlayHistory?.push?.('mobileRightPanel', (opts) => closeRightPanel({ fromPopState: Boolean(opts?.fromPopState) }));
  } else if (options.peek) {
    rightPeekActive = true; rightAutoPinnedFromPeek = false; rightAutoPinReturnMode = 'peek';
    app?.classList.add('right-peek');
  } else {
    if (options.manualPin) { rightAutoPinnedFromPeek = false; rightAutoPinReturnMode = 'peek'; }
    else if (kind && !wasManuallyPinned) { rightAutoPinnedFromPeek = true; rightAutoPinReturnMode = wasPeek ? 'peek' : (wasClosed ? 'close' : rightAutoPinReturnMode); }
    else if (!rightAutoPinnedFromPeek) { rightAutoPinnedFromPeek = false; rightAutoPinReturnMode = 'peek'; }
    rightPeekActive = false; app?.classList.remove('right-peek');
  }
  rp.hidden = false; syncRightPanelIcon(); renderRightPanel();
  if (!options.peek) saveRightPanelState();
}

function prewarmWorkspaceFileTree(maxAgeMs = 30000) {
  const cwd = activeWorkspaceCwd();
  if (!cwd || (S._prewarmedFsTree?.cwd === cwd && (Date.now() - S._prewarmedFsTree.ts) < maxAgeMs) || S._prewarmFsInFlight === cwd) return;
  S._prewarmFsInFlight = cwd;
  api('/api/fs/tree?cwd=' + encodeURIComponent(cwd))
    .then((r) => { if (Array.isArray(r?.nodes)) S._prewarmedFsTree = { cwd, nodes: r.nodes, ts: Date.now() }; })
    .catch(() => {})
    .finally(() => { if (S._prewarmFsInFlight === cwd) S._prewarmFsInFlight = ''; });
}

function renderForeignView(body, kind, owner, agentId, isStillVisible) {
  if (kind === 'ideas') {
    const ae = document.activeElement;
    if (ae && ae !== document.body && !body.contains(ae) && typeof ae.blur === 'function') {
      try { ae.blur(); } catch { /* ignore */ }
    }
    if (window.AgyIdeas?.renderPanel) {
      window.AgyIdeas.renderPanel(body, { mode: 'right-panel' });
      if (window.AgyIdeas.refreshIfStale) window.AgyIdeas.refreshIfStale(5000);
      else window.AgyIdeas.refresh?.(true);
    } else body.appendChild(el('div', 'uload', '收藏夹模块加载中…'));
    return;
  }
  if (kind === 'btw') {
    if (window.AgyBtw?.renderPanel) window.AgyBtw.renderPanel(body, { focusInput: true });
    else body.appendChild(el('div', 'uload', '旁路加载中…'));
    return;
  }
  if (kind === 'agent') {
    S.activeSubagentId = agentId;
    renderRightSubagentInspector(body);
    const curSub = S.subagents.get(agentId), nowTs = Date.now();
    if (!S.sid || !curSub || curSub.events?.length || nowTs - Number(owner._lastHydrateAt || 0) <= 1500) return;
    owner._lastHydrateAt = nowTs;
    const targetSid = S.sid;
    api('/api/session/' + targetSid + '/subagent/' + encodeURIComponent(agentId)).then((r) => {
      if (!r?.subagent || S.sid !== targetSid) return;
      const prevSub = S.subagents.get(agentId), prevLen = prevSub?.events?.length || 0;
      const nextEvents = Array.isArray(r.events) ? r.events : (Array.isArray(r.subagent.events) ? r.subagent.events : []);
      const statusChanged = prevSub && prevSub.status !== r.subagent.status;
      upsertSubagentRecord({ ...r.subagent, events: nextEvents });
      updateSubagentCard(r.subagent); renderBgAgentsBar();
      if (isStillVisible() && (nextEvents.length > prevLen || statusChanged)) { body.innerHTML = ''; subRightLiveCtx = null; renderRightSubagentInspector(body); }
    }).catch(() => {});
  }
}

let lastRpRenderKey = '';
async function renderRightPanel() {
  window.__agyHidePreviewSelectionBar?.();
  renderRpTabBar();
  const body = $('rpBody');
  if (!body) return;
  const active = getActiveRightTabObj();
  const nextRpKey = active ? `${active.id}:${active.kind}` : 'launcher';
  if (lastRpRenderKey && nextRpKey !== lastRpRenderKey) { body.classList.remove('is-tab-entering'); void body.offsetWidth; body.classList.add('is-tab-entering'); }
  lastRpRenderKey = nextRpKey;
  if (body.querySelector('.docprev-shell')) window.parkDocPreviewShellInModal?.();
  if (!isRightCenterModalOpen('agent')) subRightLiveCtx = null;
  if (!active || active.kind !== 'browser') {
    if (typeof browserLiveState !== 'undefined') browserLiveState.manualActive = false;
    stopBrowserLiveStream();
  }
  if (!active) {
    S.rightTab = 'launcher';
    renderReactHost(body, <RightLauncher onOpenPanel={(k) => openRightPanel(k)} onOpenBtw={() => {
      if (typeof closeRightPanel === 'function' && (!S.rpTabs.length || rightPeekActive)) closeRightPanel({ immediate: true });
      if (window.AgyBtw?.open) window.AgyBtw.open(); else openRightCenterModal('btw');
    }} />);
    return;
  }
  S.rightTab = active.kind;
  if (active.kind === 'files') {
    renderReactHost(body, <RightFilesTab key={active.id} tab={active} inCenterModal={false} activeCwd={activeWorkspaceCwd()} onSaveState={saveRightPanelState} />);
    return;
  }
  unmountReactHost(body);
  if (active.kind === 'btw') {
    if (window.AgyBtw?.renderPanel) { if (!body.querySelector('.rp-btw-input')) { body.innerHTML = ''; window.AgyBtw.renderPanel(body, { focusInput: true }); } }
    else { closeRightPanelTab(active.id, { preserveBtw: true }); openRightCenterModal('btw'); }
    return;
  }
  body.innerHTML = '';
  if (active.kind === 'doc') { window.mountDockedDocPreview?.(body); return; }
  if (active.kind === 'browser') { renderRightBrowserTab(active, body); return; }
  renderForeignView(body, active.kind, active, active.agentId, () => S.rightTab === 'agent' && S.activeSubagentId === active.agentId && !$('rightPanel')?.hidden);
}

/* ── Center Modal <-> Right Sidebar Free-Dock Switcher (#rpCenterModal) ── */
let rpCenterState = null, rpCenterBound = false;
function isRightCenterModalOpen(kind = '', agentId = '') {
  const m = $('rpCenterModal');
  if (!m || m.hidden || m.classList.contains('is-closing') || !rpCenterState) return false;
  return (!kind || rpCenterState.kind === kind) && (!agentId || rpCenterState.agentId === agentId);
}
function bindRightCenterModalEvents() {
  if (rpCenterBound) return;
  rpCenterBound = true;
  const m = $('rpCenterModal');
  m?.addEventListener('click', (e) => { if (e.target === m) closeRightCenterModal(); });
  $('rpCenterClose')?.addEventListener('click', () => closeRightCenterModal());
  $('rpCenterDockBtn')?.addEventListener('click', () => dockCenterModalToRight());
  $('rightExpandBtn')?.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); expandActiveRightTabToCenter(); });
}
function syncCenterModalHeader() {
  const isBtw = rpCenterState?.kind === 'btw';
  $('rpCenterModal')?.classList.toggle('is-btw', isBtw);
  const dockBtn = $('rpCenterDockBtn');
  if (dockBtn) {
    dockBtn.hidden = isMobile() || rpCenterState?.kind === 'files';
    dockBtn.classList.toggle('is-text', isBtw);
    if (isBtw) { dockBtn.textContent = '侧边'; dockBtn.title = '暂时固定到右侧边栏'; dockBtn.setAttribute('aria-label', '暂时固定到右侧边栏'); }
    else if (dockBtn.textContent === '侧边' || !dockBtn.querySelector('svg')) {
      dockBtn.innerHTML = ''; if (window.kimiIcon) dockBtn.appendChild(window.kimiIcon('dock-right'));
      dockBtn.title = '固定到右侧边栏'; dockBtn.setAttribute('aria-label', '固定到右侧边栏');
    }
  }
  if (!rpCenterState) return;
  const icoEl = $('rpCenterIco'), titleEl = $('rpCenterTitle');
  if (icoEl) {
    icoEl.innerHTML = rpCenterState.kind === 'agent' ? SUB_BOT_SVG : '';
    if (CENTER_ICONS[rpCenterState.kind] && window.kimiIcon) icoEl.appendChild(window.kimiIcon(CENTER_ICONS[rpCenterState.kind]));
  }
  if (titleEl) {
    const rel = String(rpCenterState.tab?.selectedFile || '').trim();
    const t = rpCenterState.kind === 'files' ? (rel ? rel.split(/[\\/]/).pop() : '文件')
      : rpCenterState.kind === 'agent' ? (S.subagents.get(rpCenterState.agentId || S.activeSubagentId)?.description || rpCenterState.title || '子代理')
        : SIMPLE_TAB_TITLES[rpCenterState.kind] || '';
    titleEl.textContent = t;
    titleEl.title = rpCenterState.kind === 'files' ? (rel || '工作区文件') : t;
  }
}
async function renderRightCenterModal() {
  const body = $('rpCenterBody');
  if (!$('rpCenterModal') || !body || !rpCenterState) return;
  syncCenterModalHeader(); window.__agyHidePreviewSelectionBar?.();
  if (rpCenterState.kind === 'files') {
    renderReactHost(body, <RightFilesTab key={rpCenterState.tab.id} tab={rpCenterState.tab} inCenterModal={true} activeCwd={activeWorkspaceCwd()} onSyncCenterHeader={syncCenterModalHeader} onDockCenter={dockCenterModalToRight} />);
    return;
  }
  unmountReactHost(body); body.innerHTML = '';
  const targetAgentId = rpCenterState.agentId || S.activeSubagentId;
  renderForeignView(body, rpCenterState.kind, rpCenterState, targetAgentId, () => isRightCenterModalOpen('agent', targetAgentId));
}
function openRightCenterModal(kind, opts = {}) {
  bindRightCenterModalEvents();
  const m = $('rpCenterModal'); if (!m) return;
  if (rpCenterState?.kind === 'files') try { rpCenterState.tab?._flushSave?.(); } catch { /* ignore */ }
  if (isDocPreviewOpen?.()) closeDocPreviewModal();
  if (kind === 'files') {
    const src = opts.tab || {};
    const tab = copyFileTabState(src, { id: src.id || ('center-files-' + (++rpSeq)), kind: 'files', title: src.title || '文件', gearOpen: false, centerTreeHidden: opts.centerTreeHidden !== undefined ? Boolean(opts.centerTreeHidden) : Boolean(src.selectedFile) });
    rpCenterState = { kind: 'files', tab };
  } else if (kind === 'ideas' || kind === 'btw') rpCenterState = { kind };
  else if (kind === 'agent') { const agentId = opts.agentId || S.activeSubagentId; if (!agentId) return; rpCenterState = { kind: 'agent', agentId, title: opts.title || '' }; }
  else return;
  cancelAnimatedClose(m); m.hidden = false; renderRightCenterModal();
  window.AgyOverlayHistory?.push?.('rpCenterModal', (opts) => closeRightCenterModal(opts));
}
if (typeof window !== 'undefined' && !window.__agyRpFlushUnloadBound) {
  window.__agyRpFlushUnloadBound = true;
  const flushRpOnLeave = () => {
    for (const tab of (S.rpTabs || [])) {
      if (tab?.kind === 'files' && typeof tab._flushSave === 'function') {
        try { tab._flushSave(); } catch { /* ignore */ }
      }
    }
    if (rpCenterState?.kind === 'files' && typeof rpCenterState.tab?._flushSave === 'function') {
      try { rpCenterState.tab._flushSave(); } catch { /* ignore */ }
    }
  };
  window.addEventListener('pagehide', flushRpOnLeave);
  window.addEventListener('beforeunload', flushRpOnLeave);
}

function fetchFileIntoTab(cwd, rel, target, isCurrent, rerender) {
  api('/api/fs/read?file=' + encodeURIComponent(rel) + '&cwd=' + encodeURIComponent(cwd))
    .then((r) => { if (!isCurrent()) return; target.fileData = r; target.fileLoading = false; rerender(); })
    .catch((err) => { if (!isCurrent()) return; target.fileError = err.message || '读取失败'; target.fileLoading = false; rerender(); });
}
function openFileInCenterModal(cwd, rel) {
  openRightCenterModal('files', { tab: { selectedFile: rel, fileCwd: cwd, fileLoading: true, fileError: null, fileData: null }, centerTreeHidden: true });
  const st = rpCenterState, tab = st?.tab;
  if (tab) fetchFileIntoTab(cwd, rel, tab, () => rpCenterState === st && tab.selectedFile === rel, renderRightCenterModal);
}
function closeRightCenterModal(opts = {}) {
  window.AgyOverlayHistory?.remove?.('rpCenterModal', { fromPopState: Boolean(opts?.fromPopState) });
  const m = $('rpCenterModal');
  window.__agyHidePreviewSelectionBar?.();
  const prev = rpCenterState;
  if (prev?.kind === 'files') try { prev.tab?._flushSave?.(); } catch { /* ignore */ }
  rpCenterState = null;
  if (prev?.kind === 'agent') { subRightLiveCtx = null; if (S.rightTab === 'agent' && !$('rightPanel')?.hidden) renderRightPanel(); }
  if (!m || m.hidden) return;
  const clearBody = () => { const b = $('rpCenterBody'); if (b) { unmountReactHost(b); b.innerHTML = ''; } };
  if (opts?.immediate) { cancelAnimatedClose(m); m.hidden = true; clearBody(); return; }
  animateOutAndHide(m, 150, () => { if (!rpCenterState) clearBody(); });
}
function dockCenterModalToRight() {
  if (isMobile() || !rpCenterState) return;
  const st = rpCenterState;
  if (st.kind === 'files') {
    const src = st.tab;
    try { src?._flushSave?.(); } catch { /* ignore */ }
    const hadFilesTab = S.rpTabs?.some((t) => t?.kind === 'files');
    const rpEl = $('rightPanel'), wasClosed = !rpEl || rpEl.hidden || rpEl.classList.contains('is-closing');
    closeRightCenterModal({ immediate: true }); openRightPanel('files');
    const tab = getActiveRightTabObj();
    if (tab?.kind === 'files' && src) {
      if ((!hadFilesTab || wasClosed) && src.selectedFile) tab._autoOpenedForFile = true;
      copyFileTabState(src, tab);
      renderRightPanel(); saveRightPanelState();
      if (tab.fileLoading && tab.selectedFile && !tab.fileData) {
        fetchFileIntoTab(tab.fileCwd || activeWorkspaceCwd(), tab.selectedFile, tab, () => tab.selectedFile === src.selectedFile, renderRightPanel);
      }
    }
    return;
  }
  if (st.kind === 'ideas' || st.kind === 'btw') { closeRightCenterModal({ immediate: true }); openRightPanel(st.kind); return; }
  if (st.kind === 'agent') { const id = st.agentId || S.activeSubagentId; closeRightCenterModal({ immediate: true }); if (id) { S.activeSubagentId = id; openRightPanel('agent'); } }
}
function expandActiveRightTabToCenter() {
  if (isMobile()) return;
  const active = getActiveRightTabObj();
  if (!active) return;
  if (active.kind === 'doc') { window.undockDocPreviewToModal?.(); return; }
  if (active.kind === 'btw') { closeRightPanelTab(active.id, { preserveBtw: true }); openRightCenterModal('btw'); return; }
  if (active.kind === 'files') {
    try { active._flushSave?.(); } catch { /* ignore */ }
    const snapshot = copyFileTabState(active, {});
    const showTree = !active.selectedFile || !UI.rpFileTreeHidden;
    closeRightPanelTab(active.id); openRightCenterModal('files', { tab: snapshot, centerTreeHidden: !showTree });
    return;
  }
  if (active.kind === 'ideas') { closeRightPanelTab(active.id); openRightCenterModal('ideas'); return; }
  if (active.kind === 'agent') { const agentId = active.agentId || S.activeSubagentId, title = active.title || ''; closeRightPanelTab(active.id); openRightCenterModal('agent', { agentId, title }); }
}

bindRightCenterModalEvents();
window.__agyRightPanelLoaded = true;
Object.defineProperty(window, 'rpCenterState', { get: () => rpCenterState, set: (v) => { rpCenterState = v; }, configurable: true });
Object.assign(window, {
  RIGHT_PANEL_STATE_KEY,
  saveRightPanelState, restoreRightPanelState, getActiveRightTabObj,
  activateOrCreateRightTab, closeRightPanelTab, renderRpTabBar, openRightPanel, prewarmWorkspaceFileTree,
  renderRightPanel, isRightCenterModalOpen, openRightCenterModal, openFileInCenterModal, closeRightCenterModal,
  dockCenterModalToRight, expandActiveRightTabToCenter,
});
