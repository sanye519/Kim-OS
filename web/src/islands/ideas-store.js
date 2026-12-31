import {
  MAX_IDEA_FILES,
  MAX_IDEA_IMAGES,
  buildIdeaBatchInsertPlan,
  buildIdeaComposerSnippet,
  createIdeasDragEngine,
  resolveIdeaImageToBase64,
  serializeIdeaBatchInsertPlan,
  serializeIdeaFilesForApi,
  serializeIdeaImagesForApi,
} from './ideas-helpers.js';

export const ICONS = {
  pin: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
  check: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  checkAll: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/></svg>',
  plus: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  search: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>',
  filter: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>',
  history: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>',
  back: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
  restore: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>',
  trash: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>',
  send: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>',
  launch: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
  edit: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  attach: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
  doc: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  copy: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
};

export const byId = (id) => document.getElementById(id);
export const notify = (msg, opts) => window.toast?.(msg, opts);
export const NO_SPELL = { spellCheck: false, autoCorrect: 'off', autoCapitalize: 'off', 'data-gramm': 'false', 'data-gramm_editor': 'false', 'data-enable-grammarly': 'false' };

// ── Shared Store ──
export const listeners = new Set();
export const state = {
  items: [],
  loaded: false,
  loading: false,
  lastLoadedAt: 0,
  view: 'active',
  historyStatuses: new Set(),
  historyTags: new Set(),
  filterOpen: false,
  searchOpen: false,
  searchQuery: '',
  editingId: '',
  newDraftSeq: 0,
  editEpoch: 0,
  longPressing: false,
  deferredRender: false,
  deferredBlurCommit: false,
  popOpen: false,
  ctxMenuState: null,
  captureState: null,
  pendingCommit: null,
  inFlightCommit: null,
  draftInsertedIds: new Set(),
  selectedIds: new Set(),
  lastObservedSid: '',
  rev: 0,
};

export const uiFlags = {
  suppressRowClickUntil: 0,
  suppressBlurCommitUntil: 0,
  suppressIdeasCtxUntil: 0,
  lastDocPointerDownTarget: null,
  lastDocPointerDownAt: 0,
  lastTabKeyAt: 0,
};

// Late-bound UI lifecycle hooks registered by ideas.jsx
export const ideasHooks = {
  closePopover: () => {},
  openPopover: () => {},
  isPopoverOpen: () => false,
  closeContextMenu: () => {},
  openActiveRowMenuAt: () => {},
  openHistoryRowMenuAt: () => {},
  openGuardedContextMenu: () => {},
  bindIdeaRowLongPressMenu: () => {},
};

let lastIdeaFill = null;

export const emit = ({ force = false } = {}) => {
  syncBadge();
  if (!force && (state.ctxMenuState || state.longPressing || isLiveEditingDom() || hasActivePanelSelection())) {
    state.deferredRender = true;
    return;
  }
  state.deferredRender = false;
  state.rev += 1;
  for (const fn of [...listeners]) { try { fn(state.rev); } catch { /* ignore */ } }
  if (state.popOpen && !byId('ideasPopover')?.hidden && typeof window.syncBarPopoversGeometry === 'function') {
    window.syncBarPopoversGeometry();
  }
};

function canContinueConsecutiveIdeaFill(inp) {
  if (!inp || !lastIdeaFill || lastIdeaFill.sid !== (window.S?.sid || '')) return false;
  const node = lastIdeaFill.node;
  if (!node?.isConnected || node.nodeType !== 3 || (inp.value || '') !== lastIdeaFill.valueAfter) return false;
  if (typeof window.measureEditorPointOffset !== 'function') return false;
  const expected = window.measureEditorPointOffset(inp, node, node.nodeValue ? node.nodeValue.length : 0);
  if (document.activeElement === inp && typeof window.getSelectionRangeIn === 'function') {
    const r = window.getSelectionRangeIn(inp);
    if (r?.collapsed) return window.measureEditorPointOffset(inp, r.startContainer, r.startOffset) === expected;
  }
  const saved = inp._savedSelection;
  return Boolean(saved && saved.start === expected && saved.end === expected);
}

const blankLinePrefixAfter = (tail) => (!tail || tail.endsWith('\n\n') ? '' : (tail.endsWith('\n') ? '\n' : '\n\n'));

export function currentWorkspaceInfo() {
  const S = window.S;
  const cwd = typeof window.activeWorkspaceCwd === 'function' ? window.activeWorkspaceCwd() : (S?.draftCwd || S?.serverSettings?.cwd || '');
  const name = cwd
    ? (typeof window.getWorkspaceDisplayName === 'function'
      ? window.getWorkspaceDisplayName(cwd)
      : (window.AgyCore?.fmt?.workspaceDisplayName?.(cwd, S?.serverSettings?.workspaceNames) || cwd))
    : '';
  return { cwd: String(cwd || '').trim(), workspaceName: String(name || '').trim(), sessionId: String(S?.sid || '').trim(), sessionTitle: String(S?.currentTitle || '').trim() };
}

function flushDraftInsertedForSession(sid) {
  const cleanSid = String(sid || '').trim();
  if (!cleanSid || !state.draftInsertedIds.size) return;
  const ids = [...state.draftInsertedIds];
  state.draftInsertedIds.clear();
  const tasks = ids.map((id) => {
    const inState = state.items.find((x) => x?.id === id);
    if (inState) {
      const list = Array.isArray(inState.insertedSessions) ? inState.insertedSessions : [];
      if (!list.includes(cleanSid)) inState.insertedSessions = [...list, cleanSid].slice(-50);
    }
    return updateIdea(id, { markInsertedSession: cleanSid }, { silentRender: true, silentToast: false });
  });
  Promise.all(tasks).then(() => { if (state.popOpen) emit(); }).catch(() => {});
}

export function currentConversationSid() {
  const sid = String(window.S?.sid || '').trim();
  if (sid !== state.lastObservedSid) {
    state.lastObservedSid = sid;
    if (sid) flushDraftInsertedForSession(sid);
    else state.draftInsertedIds.clear();
  }
  return sid;
}

export const isIdeaInsertedAnywhere = (item) => {
  if (!item?.id) return false;
  currentConversationSid();
  return (Array.isArray(item.insertedSessions) && item.insertedSessions.length > 0) || state.draftInsertedIds.has(item.id);
};

export function markIdeaInsertedLocally(item) {
  if (!item?.id) return '';
  const sid = currentConversationSid();
  if (sid) {
    const list = Array.isArray(item.insertedSessions) ? item.insertedSessions : [];
    if (!list.includes(sid)) item.insertedSessions = [...list, sid].slice(-50);
    const inState = state.items.find((x) => x?.id === item.id);
    if (inState && inState !== item) {
      const sList = Array.isArray(inState.insertedSessions) ? inState.insertedSessions : [];
      if (!sList.includes(sid)) inState.insertedSessions = [...sList, sid].slice(-50);
    }
    return sid;
  }
  state.draftInsertedIds.add(item.id);
  return '';
}

export const getActiveItems = () => [...state.items.filter((it) => it && it.status === 'open')].sort((a, b) => (Boolean(a.pinned) !== Boolean(b.pinned) ? (a.pinned ? -1 : 1) : Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0)));
export const ideaWorkspaceTag = (it) => String(it?.workspaceName || '').trim();

export const getHistoryItems = ({ ignoreStatuses = false, ignoreTags = false } = {}) => [...state.items.filter((it) => {
  if (!it || it.status === 'open') return false;
  if (!ignoreStatuses && state.historyStatuses.size > 0 && !state.historyStatuses.has(it.status)) return false;
  if (!ignoreTags && state.historyTags.size > 0 && !state.historyTags.has(ideaWorkspaceTag(it))) return false;
  return true;
})].sort((a, b) => Number(b.deletedAt || b.completedAt || b.updatedAt || b.createdAt || 0) - Number(a.deletedAt || a.completedAt || a.updatedAt || a.createdAt || 0));

export const filterIdeasByQuery = (list) => {
  const q = String(state.searchQuery || '').trim().toLowerCase();
  if (!q) return list;
  return list.filter((it) => [
    it.note, it.quote, it.workspaceName, it.sessionTitle,
    (Array.isArray(it.tags) ? it.tags : []).join(' '),
    (Array.isArray(it.files) ? it.files : []).map((f) => f?.name || '').join(' '),
  ].join('\n').toLowerCase().includes(q));
};

export const pruneSelectedIdeas = () => {
  if (!state.selectedIds.size) return;
  const valid = new Set(state.items.map((it) => it?.id).filter(Boolean));
  for (const id of [...state.selectedIds]) if (!valid.has(id)) state.selectedIds.delete(id);
};

export function isLiveEditingDom() {
  if (!state.editingId) return false;
  return Boolean(document.querySelector('.ideas-panel .ideas-row.is-editing .ideas-inline-ta'));
}

export function hasActivePanelSelection() {
  if (window.AgyTouch?.isNativePassthrough?.()) return true;
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !String(sel.toString() || '').trim()) return false;
  const anchor = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
  return Boolean(anchor?.closest?.('.ideas-panel'));
}

export function flushDeferredRenderIfSafe() {
  if (!state.deferredRender || state.ctxMenuState || state.longPressing || isLiveEditingDom() || hasActivePanelSelection()) return;
  emit();
}

export function syncBadge() {
  const btn = byId('ideasFab');
  const cnt = byId('ideasFabCount');
  if (!btn) return;
  const enabled = typeof window.getComposerBarFieldEnabled === 'function' ? window.getComposerBarFieldEnabled('ideas') : true;
  btn.hidden = !enabled;
  const openCount = state.items.filter((it) => it && it.status === 'open').length;
  if (cnt) { cnt.textContent = openCount > 0 ? String(openCount) : ''; cnt.hidden = openCount <= 0; }
  btn.classList.toggle('has-items', openCount > 0);
  const hk = window.shortcuts?.toggleIdeas ? `（${window.shortcuts.toggleIdeas}）` : '（Shift+1）';
  btn.title = `收藏夹${hk}${openCount > 0 ? ` · ${openCount}` : ''}`;
  btn.setAttribute('aria-label', btn.title || btn.getAttribute('data-agytip') || '');
  window.syncStatusPillsBarVisibility?.();
}

// ── API Actions ──
export async function refreshIdeas(silent = true) {
  if (state.loading) return;
  state.loading = true;
  try {
    const r = await window.api('/api/ideas');
    if (Array.isArray(r?.items)) { state.items = r.items; state.loaded = true; state.lastLoadedAt = Date.now(); }
    emit();
  } catch (e) {
    if (!silent) notify(e?.message || '读取收藏夹失败');
  } finally { state.loading = false; }
}

export function refreshIdeasIfStale(maxAgeMs = 15000) {
  if (state.loading) return Promise.resolve();
  if (state.loaded && state.lastLoadedAt > 0 && (Date.now() - state.lastLoadedAt) < maxAgeMs) return Promise.resolve();
  return refreshIdeas(true);
}

export async function createIdea({ note = '', quote = '', images = [], files = [], sourceMsgId = '', cwd = undefined, workspaceName = undefined, silentRender = false } = {}) {
  const ctxInfo = currentWorkspaceInfo();
  const payload = {
    note: String(note || '').trim(), quote: String(quote || '').trim(),
    images: serializeIdeaImagesForApi(images), files: serializeIdeaFilesForApi(files),
    cwd: cwd !== undefined ? cwd : ctxInfo.cwd,
    workspaceName: workspaceName !== undefined ? workspaceName : ctxInfo.workspaceName,
    sessionId: ctxInfo.sessionId, sessionTitle: ctxInfo.sessionTitle,
    sourceMsgId: String(sourceMsgId || '').trim(),
  };
  if (!payload.note && !payload.quote && !payload.images.length && !payload.files.length) return null;
  try {
    const r = await window.api('/api/ideas', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    if (!r?.ok || !r.item) throw new Error(r?.error || '保存失败');
    state.items.unshift(r.item);
    state.loaded = true;
    state.view = 'active';
    if (silentRender) syncBadge(); else emit();
    return r.item;
  } catch (e) { notify(e?.message || '保存收藏失败'); return null; }
}

export async function updateIdea(id, patch, { silentRender = false, silentToast = false } = {}) {
  try {
    const r = await window.api(`/api/ideas/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch || {}) });
    if (!r?.ok || !r.item) throw new Error(r?.error || '更新失败');
    const idx = state.items.findIndex((x) => x.id === id);
    if (idx >= 0) state.items[idx] = r.item; else state.items.unshift(r.item);
    if (silentRender) syncBadge(); else emit();
    return r.item;
  } catch (e) { if (!silentToast) notify(e?.message || '更新收藏失败'); return null; }
}

export async function softDeleteIdea(id) {
  if (state.editingId === id) state.editingId = '';
  state.selectedIds.delete(id);
  return Boolean(await updateIdea(id, { status: 'deleted', pinned: false }));
}

export async function permanentDeleteIdea(id) {
  try {
    const r = await window.api(`/api/ideas/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!r?.ok) throw new Error(r?.error || '删除失败');
    state.items = state.items.filter((x) => x.id !== id);
    state.selectedIds.delete(id);
    if (state.editingId === id) state.editingId = '';
    emit();
    return true;
  } catch (e) { notify(e?.message || '删除收藏失败'); return false; }
}

export const getFreshIdea = (id) => (id ? (state.items.find((x) => x?.id === id) || null) : null);

export function resolveIdeaBatch(anchorItem = null) {
  const visible = state.view === 'active' ? getActiveItems() : filterIdeasByQuery(getHistoryItems());
  const anchorId = typeof anchorItem === 'string' ? anchorItem : anchorItem?.id;
  const freshAnchor = anchorId ? (getFreshIdea(anchorId) || (typeof anchorItem === 'object' ? anchorItem : null)) : null;
  if (freshAnchor && !state.selectedIds.has(freshAnchor.id)) return [freshAnchor];
  const visibleById = new Map(visible.map((it) => [it.id, it]));
  const picked = [];
  for (const id of state.selectedIds) {
    const item = visibleById.get(id);
    if (item) picked.push(item);
  }
  return picked.length ? picked : (freshAnchor ? [freshAnchor] : []);
}

export async function completeIdeasByIds(ids, { silentSuccess = false } = {}) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
  if (!cleanIds.length) {
    emit({ force: true });
    return 0;
  }
  const results = await Promise.all(
    cleanIds.map((id) => updateIdea(id, { status: 'done' }, { silentRender: true, silentToast: cleanIds.length > 1 || silentSuccess })),
  );
  let okCount = 0;
  results.forEach((updated, idx) => {
    if (!updated) return;
    okCount += 1;
    const id = cleanIds[idx];
    state.selectedIds.delete(id);
    if (state.editingId === id) state.editingId = '';
  });
  emit({ force: true });
  if (silentSuccess) {
    if (okCount === 0) notify('完成收藏失败，请重试', { tone: 'err' });
  } else if (okCount > 0) {
    notify(okCount > 1 ? `已完成 ${okCount} 条收藏` : '已标记完成');
  } else if (cleanIds.length > 1) {
    notify('批量完成失败，请重试', { tone: 'err' });
  }
  return okCount;
}

export async function completeIdeasBatch(anchorItem = null) {
  await commitActiveEditorSilent();
  const batch = resolveIdeaBatch(anchorItem);
  return completeIdeasByIds(batch.map((it) => it?.id).filter(Boolean));
}

export async function completeInsertedIdeas() {
  await commitActiveEditorSilent();
  const ids = getActiveItems().filter((it) => isIdeaInsertedAnywhere(it)).map((it) => it.id);
  return completeIdeasByIds(ids, { silentSuccess: true });
}

export async function deleteIdeasBatch(anchorItem = null) {
  await commitActiveEditorSilent();
  const batch = resolveIdeaBatch(anchorItem);
  const ids = batch.map((it) => it?.id).filter(Boolean);
  if (!ids.length) {
    emit({ force: true });
    return 0;
  }
  const results = await Promise.all(
    ids.map((id) => updateIdea(id, { status: 'deleted', pinned: false }, { silentRender: true, silentToast: ids.length > 1 })),
  );
  let okCount = 0;
  results.forEach((updated, idx) => {
    if (!updated) return;
    okCount += 1;
    const id = ids[idx];
    state.selectedIds.delete(id);
    if (state.editingId === id) state.editingId = '';
  });
  emit({ force: true });
  if (okCount > 0) notify(okCount > 1 ? `已删除 ${okCount} 条收藏` : '已移至历史已删除');
  else if (ids.length > 1) notify('批量删除失败，请重试', { tone: 'err' });
  return okCount;
}

async function compressAndAppendPendingImages(loadedImgs) {
  const S = window.S;
  if (!loadedImgs.length || !Array.isArray(S?.pendingImages)) return [];
  const added = [];
  for (const im of loadedImgs) {
    const compressed = typeof window.compressComposerImageData === 'function'
      ? await window.compressComposerImageData({ data: im.data, mimeType: im.mimeType, name: im.name, size: im.size })
      : null;
    const finalImg = compressed || im;
    const ordinal = S.pendingImages.length + 1;
    const item = {
      id: typeof window.nextAttId === 'function' ? window.nextAttId('att') : (`att_${Date.now().toString(36)}_${ordinal}`),
      ordinal, label: `图片 ${ordinal}`, name: finalImg.name || `image-${ordinal}.png`,
      mimeType: finalImg.mimeType || 'image/png',
      size: finalImg.size || (typeof window.estBase64Bytes === 'function' ? window.estBase64Bytes(finalImg.data) : 0),
      ...(compressed?.compressed ? { originalSize: compressed.originalSize } : {}),
      data: finalImg.data,
      ...(im.url && !compressed?.compressed ? { url: im.url } : {}),
    };
    S.pendingImages.push(item);
    added.push(item);
  }
  return added;
}

async function uploadIdeaFilesToComposer(allFiles) {
  let count = 0;
  if (!allFiles.length || typeof window.attachAnyFile !== 'function') return 0;
  for (const f of allFiles) {
    try {
      const resp = await fetch(f.url);
      if (!resp.ok) continue;
      const blob = await resp.blob();
      const ok = await window.attachAnyFile(new File([blob], f.name || 'document', { type: f.mimeType || blob.type || 'application/octet-stream' }), { autoMention: false });
      if (ok !== false) count += 1;
    } catch { /* ignore */ }
  }
  return count;
}

async function loadBatchEntries(batch) {
  const entries = [];
  for (const entry of batch) {
    const snippet = buildIdeaComposerSnippet(entry);
    const rawImages = [];
    if (Array.isArray(entry.images)) {
      for (const im of entry.images) {
        const resolved = await resolveIdeaImageToBase64(im);
        if (resolved) rawImages.push(resolved);
      }
    }
    const rawFiles = Array.isArray(entry.files) ? entry.files.filter((f) => f?.url) : [];
    entries.push({ entry, snippet, rawImages, rawFiles });
  }
  return entries;
}

async function prepareBatchEntries(loadedEntries) {
  const prepared = [];
  const newlyAdded = [];
  for (const item of loadedEntries) {
    const images = item.rawImages.length ? await compressAndAppendPendingImages(item.rawImages) : [];
    newlyAdded.push(...images);
    prepared.push({ ...item, images });
  }
  return { prepared, newlyAdded };
}

export async function insertIdeasToComposer(items) {
  const batch = (Array.isArray(items) ? items : [items]).filter(Boolean);
  if (!batch.length) return;
  if (window.isCurrentComposerHidden?.()) window.toggleComposerHidden?.();
  const inp = byId('input');
  if (inp) window.recordEditorSnap?.(inp, { pinned: true });
  const isFocused = Boolean(inp && document.activeElement === inp);
  const savedCaretRange = inp
    ? ((isFocused ? window.getSelectionRangeIn?.(inp) : null) || window.getSavedSelectionRangeIn?.(inp) || window.getSelectionRangeIn?.(inp))
    : null;
  const loadedEntries = await loadBatchEntries(batch);
  const { prepared, newlyAdded } = await prepareBatchEntries(loadedEntries);
  if (newlyAdded.length) window.renderAttChips?.();

  const autoMention = Boolean(
    window.UI?.pasteImageAutoMention
    && typeof window.makeAttachmentPill === 'function'
    && typeof window.insertNodesInEditor === 'function',
  );
  const plan = buildIdeaBatchInsertPlan(prepared, {
    includeImageMentions: autoMention,
    trailingSpaceAfterLastPill: true,
  });

  if (inp && plan.length) {
    if (typeof window.insertNodesInEditor === 'function') {
      const canChain = canContinueConsecutiveIdeaFill(inp);
      let range = savedCaretRange;
      let prefix = '';
      if (canChain) {
        prefix = blankLinePrefixAfter(lastIdeaFill.node.nodeValue || '');
        range = document.createRange();
        if (lastIdeaFill.node.nodeValue === ' ' && lastIdeaFill.node.previousSibling?.classList?.contains?.('attachment-pill')) {
          range.setStart(lastIdeaFill.node, 0);
          range.setEnd(lastIdeaFill.node, 1);
        } else {
          range.setStart(lastIdeaFill.node, (lastIdeaFill.node.nodeValue || '').length);
          range.collapse(true);
        }
      } else if (plan[0].type === 'image-pill') {
        let textBefore = inp.value || '';
        if (range && typeof window.measureEditorPointOffset === 'function') {
          const pos = window.measureEditorPointOffset(inp, range.startContainer, range.startOffset);
          textBefore = textBefore.slice(0, pos);
        }
        if (textBefore && !/[\s\n]$/.test(textBefore)) prefix = ' ';
      }

      const nodes = [];
      if (prefix) {
        if (plan[0].type === 'text') nodes.push(document.createTextNode(prefix + plan[0].value));
        else nodes.push(document.createTextNode(prefix));
      }
      const startIdx = (prefix && plan[0].type === 'text') ? 1 : 0;
      for (let i = startIdx; i < plan.length; i += 1) {
        const part = plan[i];
        if (part.type === 'text') {
          nodes.push(document.createTextNode(part.value));
        } else if (part.type === 'image-pill') {
          const pImg = part.image;
          nodes.push(window.makeAttachmentPill(
            { ...pImg, src: `data:${pImg.mimeType};base64,${pImg.data}` },
            { kind: 'image', state: '待发送' },
          ));
        }
      }
      if (nodes.length) {
        window.insertNodesInEditor(nodes, range);
        const lastNode = nodes[nodes.length - 1];
        lastIdeaFill = lastNode?.nodeType === 3
          ? { sid: window.S?.sid || '', node: lastNode, valueAfter: inp.value || '' }
          : null;
      }
    } else {
      const plainText = serializeIdeaBatchInsertPlan(plan);
      if (typeof window.insertText === 'function') {
        const cur = inp.value || '';
        window.insertText((cur ? blankLinePrefixAfter(cur) : '') + plainText);
        lastIdeaFill = null;
      } else {
        const cur = inp.value || '';
        inp.value = cur + (cur ? blankLinePrefixAfter(cur) : '') + plainText;
        inp.dispatchEvent(new Event('input'));
        inp.focus();
        lastIdeaFill = null;
      }
    }
  }

  const attachedFileCount = await uploadIdeaFilesToComposer(loadedEntries.flatMap((e) => e.rawFiles));
  state.selectedIds.clear();
  for (const entry of batch) {
    const persistedSid = markIdeaInsertedLocally(entry);
    if (persistedSid && entry.id) updateIdea(entry.id, { markInsertedSession: persistedSid }, { silentRender: true, silentToast: true });
  }
  if (state.view === 'active' && getActiveItems().some((it) => !isIdeaInsertedAnywhere(it))) emit({ force: true });
  else ideasHooks.closePopover();
  const attParts = [];
  if (newlyAdded.length > 0) attParts.push(`${newlyAdded.length} 张图片`);
  if (attachedFileCount > 0) attParts.push(`${attachedFileCount} 个文档`);
  const head = batch.length > 1 ? `已按顺序填入 ${batch.length} 条收藏` : '已填入输入框';
  notify(attParts.length ? `${head}（含 ${attParts.join('、')}）` : head);
}

export const insertIdeaToComposer = (item) => insertIdeasToComposer(resolveIdeaBatch(item));

export async function handleBatchSend() {
  const editingBefore = state.editingId;
  const committed = await commitActiveEditorSilent();
  let batch = resolveIdeaBatch();
  if (!batch.length) {
    const fallbackItem = committed || (editingBefore && !editingBefore.startsWith('__') ? getFreshIdea(editingBefore) : null);
    if (fallbackItem) batch = [fallbackItem];
  }
  if (!batch.length) {
    emit({ force: true });
    notify('暂无内容可填入');
    return;
  }
  await insertIdeasToComposer(batch);
}

export async function launchIdeaNow(item) {
  if (!item) return;
  const S = window.S;
  if (S?._sending) { notify('上一条消息发送中，请稍候'); return; }
  if (window.isCurrentComposerHidden?.()) window.toggleComposerHidden?.();
  const batch = resolveIdeaBatch(item);
  const loadedEntries = await loadBatchEntries(batch);
  const hasAnyText = loadedEntries.some((e) => Boolean(e.snippet));
  const hasAnyImages = loadedEntries.some((e) => e.rawImages.length > 0);
  const itemFiles = loadedEntries.flatMap((e) => e.rawFiles);
  if (!hasAnyText && !hasAnyImages && !itemFiles.length) { notify('这条收藏暂无内容可发送'); return; }
  const inp = byId('input');
  if (!inp || typeof window.send !== 'function') { await insertIdeaToComposer(item); return; }

  const prevText = inp.value || '';
  const prevImages = Array.isArray(S?.pendingImages) ? S.pendingImages.slice() : [];
  const prevFiles = Array.isArray(S?.pendingFiles) ? S.pendingFiles.slice() : [];
  const prevQuote = S?.pendingQuote ? { ...S.pendingQuote } : null;
  const hasPrevDraft = Boolean(prevText.trim() || prevImages.length || prevFiles.length || prevQuote);
  ideasHooks.closePopover();
  const wasBusy = Boolean(window.isSessionWorking?.() && S?.sid);
  try {
    if (Array.isArray(S?.pendingImages)) S.pendingImages = [];
    if (Array.isArray(S?.pendingFiles)) S.pendingFiles = [];
    if (S) S.pendingQuote = null;
    const { prepared } = await prepareBatchEntries(loadedEntries);
    const plan = buildIdeaBatchInsertPlan(prepared, {
      includeImageMentions: Boolean(window.UI?.pasteImageAutoMention),
      trailingSpaceAfterLastPill: false,
    });
    inp.value = serializeIdeaBatchInsertPlan(plan).trim();
    await uploadIdeaFilesToComposer(itemFiles);
    state.selectedIds.clear();
    for (const entry of batch) {
      const persistedSid = markIdeaInsertedLocally(entry);
      if (persistedSid && entry.id) updateIdea(entry.id, { markInsertedSession: persistedSid }, { silentRender: true, silentToast: true });
    }
    emit();
    await window.send('queue');
    if (wasBusy) notify('任务运行中，已加入排队');
  } catch (e) {
    notify(`直接开工失败：${e?.message || e}`, { tone: 'err' });
  } finally {
    if (hasPrevDraft && !inp.value && !S.pendingImages.length && !S.pendingFiles.length && !S.pendingQuote) {
      inp.value = prevText;
      if (Array.isArray(S?.pendingImages)) S.pendingImages = prevImages;
      if (Array.isArray(S?.pendingFiles)) S.pendingFiles = prevFiles;
      if (S) S.pendingQuote = prevQuote;
      window.renderQuoteDock?.();
      window.renderAttChips?.();
      window.syncSendReady?.();
      window.scheduleSaveDraft?.();
    }
  }
}

export async function commitActiveEditorSilent() {
  if (typeof state.pendingCommit === 'function') {
    const fn = state.pendingCommit;
    state.pendingCommit = null;
    return await fn({ skipRender: true });
  }
  if (state.inFlightCommit) {
    return await state.inFlightCommit;
  }
  return null;
}

export const dragEngine = createIdeasDragEngine({
  getItems: () => state.items,
  updateIdea,
  createIdea,
  openPopover: () => ideasHooks.openPopover(),
  isPopoverOpen: () => ideasHooks.isPopoverOpen(),
});

export { MAX_IDEA_FILES, MAX_IDEA_IMAGES };
