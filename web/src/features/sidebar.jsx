import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { renderReactHost } from '../shared/hosts.js';
import { KimiIcon } from '../shared/icons.jsx';
import { getSessionsList, setSessionsList } from '../shared/stores.js';

/* ── sessions sidebar (Kimi Code 1:1 Pinned + Projects + Context Menu) ── */
const COLLAPSED_PROJECTS_KEY = 'agy.collapsedProjects.v1';
const WORKSPACE_SNAPSHOT_KEY = 'agy.workspaceSnapshot.v1';
const SIDEBAR_SCROLL_KEY = 'agy.sidebarScroll.v1';
let collapsedProjects = new Set(readJson(COLLAPSED_PROJECTS_KEY)?.ids || []);
let sidebarScrollCache = (() => {
  const raw = readJson(SIDEBAR_SCROLL_KEY);
  return {
    pinnedTop: Math.max(0, Math.round(Number(raw?.pinnedTop) || 0)),
    sessionsTop: Math.max(0, Math.round(Number(raw?.sessionsTop) || 0)),
  };
})();
let sidebarScrollSaveTimer = null;

function saveSidebarScrollNow() {
  const pinnedList = $('pinnedList');
  const box = $('sessions');
  const side = $('side');
  const sideVisible = Boolean(side && side.getBoundingClientRect().height > 0);
  if (!sideVisible) return;
  sidebarScrollCache = {
    pinnedTop: pinnedList ? Math.max(0, Math.round(pinnedList.scrollTop || 0)) : sidebarScrollCache.pinnedTop,
    sessionsTop: box ? Math.max(0, Math.round(box.scrollTop || 0)) : sidebarScrollCache.sessionsTop,
  };
  try { localStorage.setItem(SIDEBAR_SCROLL_KEY, JSON.stringify(sidebarScrollCache)); } catch { /* ignore */ }
}

function scheduleSaveSidebarScroll() {
  clearTimeout(sidebarScrollSaveTimer);
  sidebarScrollSaveTimer = setTimeout(() => {
    sidebarScrollSaveTimer = null;
    saveSidebarScrollNow();
  }, 120);
}

function restoreSidebarScroll() {
  const pinnedList = $('pinnedList');
  const box = $('sessions');
  const side = $('side');
  if (!side || side.getBoundingClientRect().height <= 0) return;
  if (pinnedList && sidebarScrollCache.pinnedTop > 0) {
    pinnedList.scrollTop = sidebarScrollCache.pinnedTop;
  }
  if (box && sidebarScrollCache.sessionsTop > 0) {
    box.scrollTop = sidebarScrollCache.sessionsTop;
  }
}

function bindSidebarScrollPersistence() {
  const pinnedList = $('pinnedList');
  const box = $('sessions');
  if (pinnedList && !pinnedList.dataset.scrollBound) {
    pinnedList.dataset.scrollBound = '1';
    pinnedList.addEventListener('scroll', scheduleSaveSidebarScroll, { passive: true });
  }
  if (box && !box.dataset.scrollBound) {
    box.dataset.scrollBound = '1';
    box.addEventListener('scroll', scheduleSaveSidebarScroll, { passive: true });
  }
}

function serializeSessionForCache(s) {
  return {
    id: String(s?.id || ''),
    cwd: String(s?.cwd || ''),
    ...(s?.worktree?.originCwd ? { worktree: { originCwd: String(s.worktree.originCwd), branch: String(s.worktree.branch || '') } } : {}),
    title: String(s?.title || '新会话'),
    emoji: String(s?.emoji || ''),
    pinned: Boolean(s?.pinned),
    pinOrder: s?.pinned && Number.isFinite(Number(s?.pinOrder)) ? Number(s.pinOrder) : null,
    done: Boolean(s?.done),
    unread: Boolean(s?.unread),
    awaitingKind: s?.awaitingKind || null,
    createdAt: Number(s?.createdAt || 0),
    updatedAt: Number(s?.updatedAt || s?.createdAt || 0),
  };
}

function saveWorkspaceSnapshot(settings, list = []) {
  if (!settings) return;
  const workspaces = Array.isArray(settings.workspaces) ? [...settings.workspaces] : [];
  const keys = new Set(workspaces.map(normWsKey));
  for (const s of Array.isArray(list) ? list : []) {
    const cwd = String(s?.worktree?.originCwd || s?.cwd || '').trim();
    const key = normWsKey(cwd);
    if (cwd && key && !keys.has(key)) {
      workspaces.push(cwd);
      keys.add(key);
    }
  }
  const prev = readJson(WORKSPACE_SNAPSHOT_KEY);
  const cachedSessions = S._sessionsHydrated
    ? (Array.isArray(list) ? list.filter((x) => x && x.id).map(serializeSessionForCache) : [])
    : (Array.isArray(prev.sessions) ? prev.sessions : []);
  try {
    localStorage.setItem(WORKSPACE_SNAPSHOT_KEY, JSON.stringify({
      cwd: settings.cwd || '',
      workspaces,
      workspaceNames: settings.workspaceNames || {},
      hiddenWorkspaces: Array.isArray(settings.hiddenWorkspaces) ? settings.hiddenWorkspaces : [],
      archivedWorkspaces: Array.isArray(settings.archivedWorkspaces) ? settings.archivedWorkspaces : [],
      sessions: cachedSessions,
    }));
  } catch { /* ignore */ }
}

function restoreWorkspaceSnapshot() {
  const stored = readJson(WORKSPACE_SNAPSHOT_KEY);
  const cached = Array.isArray(stored.workspaces) && stored.workspaces.length
    ? stored
    : (window.__workspaceBootstrapData || {});
  const hasWorkspaces = Array.isArray(cached.workspaces) && cached.workspaces.length > 0;
  const hasSessions = Array.isArray(stored.sessions) && stored.sessions.length > 0;
  if (!hasWorkspaces && !hasSessions) return false;
  const savedAcct = typeof ACCOUNT_SNAPSHOT_KEY === 'string' ? readJson(ACCOUNT_SNAPSHOT_KEY) : {};
  S.serverSettings = {
    cwd: cached.cwd || '',
    workspaces: hasWorkspaces ? cached.workspaces : [],
    workspaceNames: cached.workspaceNames || {},
    hiddenWorkspaces: Array.isArray(cached.hiddenWorkspaces) ? cached.hiddenWorkspaces : [],
    archivedWorkspaces: Array.isArray(cached.archivedWorkspaces) ? cached.archivedWorkspaces : [],
    ...(savedAcct && typeof savedAcct === 'object' && Object.keys(savedAcct).length ? { account: savedAcct } : {}),
  };
  if (!S._sessionsHydrated && !getSessionsList().length && hasSessions) {
    setSessionsList(stored.sessions.map((s) => ({
      ...s,
      busy: false,
      turnBusy: false,
      runningSubagents: 0,
    })));
  }
  if (!S.draftCwd && S.serverSettings.cwd) S.draftCwd = S.serverSettings.cwd;
  setWsName(S.currentTitle || '新会话', S.draftCwd);
  renderSessions(getSessionsList());
  if (typeof paintAccount === 'function') paintAccount();
  return true;
}

function saveCollapsedProjects() {
  try { localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify({ ids: [...collapsedProjects] })); } catch { /* ignore */ }
}

function normWsKey(p) {
  return window.AgyCore.fmt.normWsKey(p);
}

function folderBaseName(p) {
  return window.AgyCore.fmt.folderBaseName(p, '工作区');
}

function getWorkspaceDisplayName(p) {
  return window.AgyCore.fmt.workspaceDisplayName(p, S.serverSettings?.workspaceNames, '工作区');
}

function fmtRelTime(ts) {
  return window.AgyCore.fmt.relTime(ts, 'compact');
}


/* (Emoji picker, confirm/text/workspace dialogs & context menus live in dsh-sidebar-dialogs.js) */


let suppressSessionContextMenuUntil = 0;

const longPressBoundNodes = new WeakSet();

function bindLongPressOnce(node, options) {
  if (!node || longPressBoundNodes.has(node)) return;
  if (!window.AgyTouch || typeof window.AgyTouch.attachLongPressMenu !== 'function') return;
  longPressBoundNodes.add(node);
  window.AgyTouch.attachLongPressMenu(node, options);
}

function SessionEmoji({ s, title }) {
  if (s.emoji) return <span className="s-emoji">{s.emoji}</span>;
  const ch = Array.from(String(title || '新会话').trim())[0] || '💬';
  return <span className="s-emoji s-emoji-fallback">{ch}</span>;
}

function SpinRing() {
  const elRef = useRef(null);
  // 将所有转圈动画的 startTime 统一钉死在时间轴原点 0，消除不同挂载帧带来的相位偏差
  useLayoutEffect(() => {
    const sync = () => {
      const el = elRef.current;
      if (!el || typeof el.getAnimations !== 'function') return;
      for (const anim of el.getAnimations()) {
        if (anim.startTime !== 0) anim.startTime = 0;
      }
    };
    sync();
    const id = requestAnimationFrame(sync);
    return () => cancelAnimationFrame(id);
  }, []);
  return <span ref={elRef} className="s-spin-ring" title="进行中" aria-label="进行中" />;
}

function SessionStatusBadge({ s }) {
  if (s.awaitingKind === 'answer' || s.awaitingKind === 'approve') {
    return <span className="s-wait-pill">{s.awaitingKind === 'approve' ? '待审批' : '待回答'}</span>;
  }
  if (s.busy) {
    return <SpinRing />;
  }
  return <span className="s-time">{fmtRelTime(s.updatedAt || s.createdAt)}</span>;
}

let draggingPinnedId = null;

function reorderPinnedLocally(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return null;
  const curList = getSessionsList();
  const pinned = curList.filter((x) => x.pinned);
  const fromIdx = pinned.findIndex((x) => x.id === fromId);
  const toIdx = pinned.findIndex((x) => x.id === toId);
  if (fromIdx === -1 || toIdx === -1) return null;
  const [moved] = pinned.splice(fromIdx, 1);
  pinned.splice(toIdx, 0, moved);
  const orderMap = new Map();
  pinned.forEach((item, i) => {
    item.pinOrder = i + 1;
    orderMap.set(item.id, i + 1);
  });
  const unpinned = curList.filter((x) => !x.pinned);
  const nextList = [...pinned, ...unpinned];
  setSessionsList(nextList);
  renderSessions(nextList);
  return pinned.map((x) => x.id);
}

function getDisplayActiveSid() {
  if (S.sid) return S.sid;
  if (S._sessionsHydrated) return '';
  try { return localStorage.getItem('agy.activeSid.v1') || ''; } catch { return ''; }
}

function useSessionRowInteractions(s, title) {
  const ref = useRef(null);
  const latestRef = useRef({ s, title });
  latestRef.current = { s, title };

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    bindLongPressOnce(node, {
      holdMs: 400,
      nativeHandoffMs: 2000,
      open: (x, y) => {
        suppressSessionContextMenuUntil = Date.now() + 750;
        openSessionMenu(latestRef.current.s, x, y);
      },
      close: closeSessionMenu,
      getContainers: () => [openCtxEl],
      itemSelector: '.ctx-item:not(:disabled)',
    });
  }, []);

  const onClick = (e) => {
    const node = e.currentTarget;
    if (Date.now() < (node._suppressClickUntil || 0)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    closeMobileDrawer();
    openSession(s.id, title);
  };

  const onContextMenu = (e) => {
    if (window.AgyTouch?.isNativePassthrough?.()) return;
    e.preventDefault();
    e.stopPropagation();
    if (Date.now() < suppressSessionContextMenuUntil) return;
    openSessionMenu(s, e.clientX, e.clientY);
  };

  return { ref, onClick, onContextMenu };
}

function PinnedCard({ s, idx = 0 }) {
  const title = s.title || '新会话';
  const interactions = useSessionRowInteractions(s, title);
  const cardRef = interactions.ref;
  const [isDragging, setIsDragging] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const mobileNow = typeof isMobile === 'function' ? isMobile() : window.matchMedia?.('(max-width: 860px)')?.matches;
  const className = 'pin-card'
    + (s.id === getDisplayActiveSid() ? ' on' : '')
    + (isDragging ? ' is-dragging' : '')
    + (isDragOver ? ' drag-over' : '');

  const clearDragVisuals = () => {
    document.querySelectorAll('.pin-card.is-dragging, .pin-card.drag-over').forEach((n) => {
      n.classList.remove('is-dragging', 'drag-over');
    });
  };

  return (
    <div
      ref={cardRef}
      className={className}
      draggable={!mobileNow}
      data-id={s.id}
      title={title}
      onClick={interactions.onClick}
      onContextMenu={interactions.onContextMenu}
      onDragStart={(e) => {
        if (typeof isMobile === 'function' && isMobile()) {
          e.preventDefault();
          return;
        }
        draggingPinnedId = s.id;
        setIsDragging(true);
        try {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', s.id);
        } catch { /* ignore */ }
      }}
      onDragEnd={() => {
        draggingPinnedId = null;
        setIsDragging(false);
        setIsDragOver(false);
        clearDragVisuals();
      }}
      onDragOver={(e) => {
        if (!draggingPinnedId || draggingPinnedId === s.id) return;
        e.preventDefault();
        try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
        setIsDragOver(true);
      }}
      onDragLeave={() => {
        setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOver(false);
        cardRef.current?.classList.remove('drag-over');
        const fromId = draggingPinnedId;
        draggingPinnedId = null;
        if (!fromId || fromId === s.id) return;
        const ids = reorderPinnedLocally(fromId, s.id);
        if (ids?.length) {
          api('/api/sessions/reorder-pinned', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ids }),
          }).catch(() => refreshSessions());
        }
      }}
    >
      <div className="pin-top">
        <span className="pin-idx">{String(idx + 1)}</span>
        <SessionEmoji s={s} title={title} />
        {s.unread ? <span className="s-unread" /> : null}
        <span className="s-title">{title}</span>
        <SessionStatusBadge s={s} />
      </div>
      <div className="pin-sub">
        <KimiIcon name="folder-closed" />
        <span className="pin-sub-name">{getWorkspaceDisplayName(s.worktree?.originCwd || s.cwd)}</span>
      </div>
    </div>
  );
}

function SessionRow({ s }) {
  const title = s.title || '新会话';
  const interactions = useSessionRowInteractions(s, title);
  return (
    <div
      ref={interactions.ref}
      className={'session' + (s.id === getDisplayActiveSid() ? ' on' : '')}
      data-id={s.id}
      title={title}
      onClick={interactions.onClick}
      onContextMenu={interactions.onContextMenu}
    >
      <SessionEmoji s={s} title={title} />
      {s.unread ? <span className="s-unread" /> : null}
      {s.done ? <span className="done-dot">✓</span> : null}
      {s.worktree?.branch ? (
        <span className="s-wt-badge" title={`独立分支：${s.worktree.branch}`}>⎇</span>
      ) : null}
      <span className="s-title">{title}</span>
      <SessionStatusBadge s={s} />
    </div>
  );
}

function PinnedSessionsView({ items }) {
  return items.map((s, idx) => <PinnedCard key={s.id} s={s} idx={idx} />);
}

function archivedWorkspaceKeySet(settings = S.serverSettings) {
  return new Set(
    (Array.isArray(settings?.archivedWorkspaces) ? settings.archivedWorkspaces : [])
      .map((a) => normWsKey(typeof a === 'string' ? a : a?.cwd))
      .filter(Boolean)
  );
}

function buildPinnedRenderSignature(list) {
  const archivedWs = [...archivedWorkspaceKeySet()].sort().join(',');
  const names = JSON.stringify(S.serverSettings?.workspaceNames || {});
  const rows = (Array.isArray(list) ? list : [])
    .filter((s) => s.pinned)
    .map((s) => [
      s.id,
      normWsKey(s.worktree?.originCwd || s.cwd),
      s.worktree?.branch || '',
      s.title || '',
      s.emoji || '',
      s.pinOrder ?? '',
      s.unread ? 1 : 0,
      s.busy ? 1 : 0,
      s.awaitingKind || '',
      Number(s.runningSubagents || 0),
      s.busy || s.awaitingKind ? '' : fmtRelTime(s.updatedAt || s.createdAt),
    ].join('\x1f')).join('\x1e');
  return `${getDisplayActiveSid()}|${UI.pinnedHeight || ''}|${archivedWs}|${names}|${rows}`;
}

function buildWorkspaceGroupsRenderSignature(list) {
  const hidden = (S.serverSettings?.hiddenWorkspaces || []).map(normWsKey).sort().join(',');
  const archivedWs = [...archivedWorkspaceKeySet()].sort().join(',');
  const names = JSON.stringify(S.serverSettings?.workspaceNames || {});
  const ws = [S.serverSettings?.cwd || '', ...(S.serverSettings?.workspaces || [])].map(normWsKey).join(',');
  const col = [...collapsedProjects].sort().join(',');
  const rows = (Array.isArray(list) ? list : []).map((s) => [
    s.id,
    normWsKey(s.worktree?.originCwd || s.cwd),
    s.worktree?.branch || '',
    s.title || '',
    s.emoji || '',
    s.pinned ? 1 : 0,
    s.done ? 1 : 0,
    s.unread ? 1 : 0,
    s.busy ? 1 : 0,
    s.awaitingKind || '',
    Number(s.runningSubagents || 0),
    s.busy || s.awaitingKind ? '' : fmtRelTime(s.updatedAt || s.createdAt),
  ].join('\x1f')).join('\x1e');
  return `${getDisplayActiveSid()}|${normWsKey(S.draftCwd || S.currentCwd)}|${ws}|${hidden}|${archivedWs}|${names}|${col}|${rows}`;
}

function WorkspaceGroup({ groupKey, entry }) {
  const cwd = entry.cwd;
  const dispName = getWorkspaceDisplayName(cwd);
  const isCol = collapsedProjects.has(groupKey) || collapsedProjects.has(cwd);
  const activeSid = getDisplayActiveSid();
  const isActiveWs = activeSid
    ? entry.all.some((s) => s.id === activeSid)
    : (Boolean(groupKey) && groupKey === normWsKey(S.draftCwd || S.currentCwd));
  const [expanding, setExpanding] = useState(false);
  const expandTimerRef = useRef(null);
  const hdRef = useRef(null);
  const latestRef = useRef({ cwd, hd: null });
  latestRef.current.cwd = cwd;
  latestRef.current.hd = hdRef.current;

  useEffect(() => () => {
    if (expandTimerRef.current) clearTimeout(expandTimerRef.current);
  }, []);

  useEffect(() => {
    const hd = hdRef.current;
    if (!hd) return;
    bindLongPressOnce(hd, {
      holdMs: 400,
      nativeHandoffMs: 2000,
      shouldStart: (tgt) => !tgt.closest('button'),
      open: (x, y) => {
        suppressSessionContextMenuUntil = Date.now() + 750;
        openWorkspaceMenu(latestRef.current.cwd, hd, x, y);
      },
      close: closeSessionMenu,
      getContainers: () => [openCtxEl],
      itemSelector: '.ctx-item:not(:disabled)',
    });
  }, []);

  return (
    <div className={'proj-group' + (isCol ? ' collapsed' : '') + (isActiveWs ? ' is-active-ws' : '') + (expanding ? ' is-expanding' : '')}>
      <div
        ref={hdRef}
        className="proj-hd"
        title={cwd}
        onContextMenu={(e) => {
          if (window.AgyTouch?.isNativePassthrough?.()) return;
          e.preventDefault();
          e.stopPropagation();
          openWorkspaceMenu(cwd, e.currentTarget, e.clientX, e.clientY);
        }}
        onClick={(e) => {
          const hd = e.currentTarget;
          if (Date.now() < (hd._suppressClickUntil || 0)) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          const willExpand = collapsedProjects.has(groupKey) || collapsedProjects.has(cwd);
          if (willExpand) {
            collapsedProjects.delete(groupKey);
            collapsedProjects.delete(cwd);
            if (expandTimerRef.current) clearTimeout(expandTimerRef.current);
            setExpanding(true);
            expandTimerRef.current = setTimeout(() => {
              expandTimerRef.current = null;
              setExpanding(false);
            }, 220);
          } else {
            collapsedProjects.add(groupKey);
            if (expandTimerRef.current) { clearTimeout(expandTimerRef.current); expandTimerRef.current = null; }
            setExpanding(false);
          }
          saveCollapsedProjects();
          renderSessions(getSessionsList());
        }}
      >
        <span className="p-ico">
          <KimiIcon name={isCol ? 'folder-closed' : 'folder'} />
        </span>
        <span className="p-name">{dispName}</span>
        <button
          type="button"
          className="p-act"
          title={`在「${dispName}」新建会话`}
          onClick={(e) => {
            e.stopPropagation();
            closeMobileDrawer();
            newSession(cwd).catch((err) => setStatus(err.message, true));
          }}
        >
          <KimiIcon name="plus" fallback="+" />
        </button>
      </div>
      <div className="proj-body">
        {entry.unpinned.length > 0
          ? entry.unpinned.map((s) => <SessionRow key={s.id} s={s} />)
          : (entry.all.length > 0
            ? <div className="proj-empty">{`有 ${entry.all.length} 条对话被置顶`}</div>
            : <div className="proj-empty">暂无对话</div>)}
      </div>
    </div>
  );
}

function WorkspaceGroupsView({ groups }) {
  return groups.map(([k, entry]) => <WorkspaceGroup key={k} groupKey={k} entry={entry} />);
}

function renderSessions(list, opts = {}) {
  const items = Array.isArray(list) ? list : [];
  const box = $('sessions');
  const pinnedWrap = $('pinnedWrap');
  const pinnedList = $('pinnedList');
  if (!box || !pinnedWrap || !pinnedList) return;
  bindSidebarScrollPersistence();
  if (!opts.skipSnapshot) saveWorkspaceSnapshot(S.serverSettings, items);

  const fromShell = box.dataset.workspaceShell === '1';
  const pinnedSig = buildPinnedRenderSignature(items);
  const groupsSig = buildWorkspaceGroupsRenderSignature(items);
  const needPinned = fromShell || pinnedList.dataset.renderSig !== pinnedSig;
  const needGroups = fromShell || box.dataset.renderSig !== groupsSig;
  if (!needPinned && !needGroups) return;

  const sideVisible = Boolean($('side') && $('side').getBoundingClientRect().height > 0);
  const prevBoxScroll = sideVisible ? box.scrollTop : sidebarScrollCache.sessionsTop;
  const prevPinScroll = sideVisible ? pinnedList.scrollTop : sidebarScrollCache.pinnedTop;
  box.dataset.workspaceShell = '';

  const archivedWsSet = archivedWorkspaceKeySet();

  if (needPinned) {
    pinnedList.dataset.renderSig = pinnedSig;
    const pinnedItems = items.filter((s) => s.pinned && !archivedWsSet.has(normWsKey(s.worktree?.originCwd || s.cwd)));
    const hidePinned = pinnedItems.length === 0;
    if (pinnedWrap.hidden !== hidePinned) pinnedWrap.hidden = hidePinned;
    const splitResizer = $('sideSplitResizer');
    if (splitResizer && splitResizer.hidden !== hidePinned) splitResizer.hidden = hidePinned;
    renderReactHost(pinnedList, <PinnedSessionsView items={pinnedItems} />);
    if (typeof applyPinnedHeight === 'function') applyPinnedHeight(UI.pinnedHeight);
    pinnedList.scrollTop = prevPinScroll;
  }

  if (needGroups) {
    box.dataset.renderSig = groupsSig;
    const hiddenSet = new Set((S.serverSettings?.hiddenWorkspaces || []).map(normWsKey));
    // Normalize path keys on Windows so drive casing/slashes never split the same project
    const projectMap = new Map();
    const addCwd = (c) => {
      const clean = String(c || '').trim();
      const k = normWsKey(clean);
      if (!clean || !k || hiddenSet.has(k) || archivedWsSet.has(k) || projectMap.has(k)) return;
      projectMap.set(k, { cwd: clean, all: [], unpinned: [] });
    };
    if (S.serverSettings?.cwd) addCwd(S.serverSettings.cwd);
    for (const w of (S.serverSettings?.workspaces || [])) addCwd(w);
    for (const s of items) addCwd(s.worktree?.originCwd || s.cwd);
    for (const s of items) {
      const entry = projectMap.get(normWsKey(s.worktree?.originCwd || s.cwd));
      if (!entry) continue;
      entry.all.push(s);
      if (!s.pinned) entry.unpinned.push(s);
    }
    renderReactHost(box, <WorkspaceGroupsView groups={[...projectMap.entries()]} />);
    box.scrollTop = prevBoxScroll;
  }
}

function refreshSidebarRelTimes() {
  if (document.hidden || draggingPinnedId) return;
  const items = getSessionsList();
  if (!items.length) return;
  renderSessions(items, { skipSnapshot: true });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  setInterval(refreshSidebarRelTimes, 30000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshSidebarRelTimes();
  });
}

export {
  saveSidebarScrollNow,
  scheduleSaveSidebarScroll,
  restoreSidebarScroll,
  restoreWorkspaceSnapshot,
  saveWorkspaceSnapshot,
  normWsKey,
  folderBaseName,
  getWorkspaceDisplayName,
  fmtRelTime,
  archivedWorkspaceKeySet,
  renderSessions,
};
