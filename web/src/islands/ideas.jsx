import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import {
  copyIdeaToClipboard,
  handleIdeaEditorPaste,
  serializeIdeaFilesForApi,
} from './ideas-helpers.js';
import { STAR_FILLED_SVG } from '../shared/icons.jsx';
import {
  ICONS,
  MAX_IDEA_FILES,
  MAX_IDEA_IMAGES,
  NO_SPELL,
  byId,
  commitActiveEditorSilent,
  completeIdeasBatch,
  completeInsertedIdeas,
  createIdea,
  currentConversationSid,
  currentWorkspaceInfo,
  deleteIdeasBatch,
  dragEngine,
  emit,
  filterIdeasByQuery,
  flushDeferredRenderIfSafe,
  getActiveItems,
  getFreshIdea,
  getHistoryItems,
  handleBatchSend,
  hasActivePanelSelection,
  ideaWorkspaceTag,
  ideasHooks,
  insertIdeaToComposer,
  isIdeaInsertedAnywhere,
  launchIdeaNow,
  listeners,
  notify,
  permanentDeleteIdea,
  pruneSelectedIdeas,
  refreshIdeas,
  refreshIdeasIfStale,
  resolveIdeaBatch,
  softDeleteIdea,
  state,
  syncBadge,
  uiFlags,
  updateIdea,
} from './ideas-store.js';
import {
  ActiveIdeaRow,
  HistoryFilterPopover,
  HistoryIdeaRow,
  IdeaFileStrip,
  IdeaImageStrip,
  IdeasHeadActionBtn,
  InlineEditorRow,
  Svg,
  createIdeaUndoController,
  isImeComposingEvent,
} from './ideas-rows.jsx';

import { MOTION_OUT_MS, usePresence } from '../shared/hosts.js';

let ctxMenuRoot = null;
let ctxMenuHost = null;
let captureRoot = null;
let captureHost = null;
let captureKey = 0;
const panelRoots = new WeakMap();

function IdeasCtxRoot({ data }) {
  const pres = usePresence(data, MOTION_OUT_MS.pop);
  if (!pres.visible || !pres.value) return null;
  return <IdeasContextMenu key={pres.value.id} data={pres.value} closing={pres.closing} />;
}

function IdeasCaptureRoot({ data }) {
  const pres = usePresence(data, MOTION_OUT_MS.modal);
  if (!pres.visible || !pres.value) return null;
  return <QuickCaptureModal key={pres.value.key} data={pres.value} closing={pres.closing} />;
}

// ── Context Menu (React Portal Host) ──
function renderCtxMenu() {
  if (!state.ctxMenuState) {
    if (ctxMenuRoot) ctxMenuRoot.render(<IdeasCtxRoot data={null} />);
    return;
  }
  if (!ctxMenuHost) {
    ctxMenuHost = document.createElement('div');
    ctxMenuHost.id = 'agyIdeasCtxHost';
    document.body.appendChild(ctxMenuHost);
    ctxMenuRoot = createRoot(ctxMenuHost);
  }
  ctxMenuRoot.render(<IdeasCtxRoot data={state.ctxMenuState} />);
}

function closeContextMenu({ cancelSlide = true, flushDeferred = true } = {}) {
  if (!state.ctxMenuState) return;
  state.ctxMenuState = null;
  renderCtxMenu();
  if (cancelSlide) window.AgyTouch?.cancelActiveSlideSession?.();
  if (flushDeferred) {
    queueMicrotask(() => {
      if (state.ctxMenuState || state.longPressing || hasActivePanelSelection()) return;
      if (state.deferredBlurCommit && typeof state.pendingCommit === 'function') {
        if (!document.activeElement?.closest?.('.ideas-row.is-editing .ideas-inline-ta')) {
          state.deferredBlurCommit = false;
          const fn = state.pendingCommit;
          state.pendingCommit = null;
          fn();
          return;
        }
      }
      flushDeferredRenderIfSafe();
    });
  }
}

function openContextMenuAt(x, y, items, { fromTouch = false } = {}) {
  closeContextMenu({ cancelSlide: false, flushDeferred: false });
  if (!Array.isArray(items) || !items.length) return;
  if (fromTouch) try { window.getSelection?.()?.removeAllRanges?.(); } catch { /* ignore */ }
  state.ctxMenuState = { x, y, items: items.filter(Boolean), fromTouch, id: Date.now() + Math.random() };
  renderCtxMenu();
}

function IdeasContextMenu({ data, closing = false }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu || closing) return;
    window.AgyUI.positionFloatingMenu(menu, data.x, data.y, { defaultW: 156, defaultH: 140 });
    window.AgyTouch?.attachMenuSlideSelect?.(menu, {
      getContainers: () => (ref.current ? [ref.current] : []),
      itemSelector: '.ideas-ctx-item:not(:disabled)',
      requireMovePx: 8,
      close: closeContextMenu,
    });
  }, [data, closing]);
  return (
    <div
      ref={ref}
      className={`ideas-ctx-menu${data.fromTouch ? ' is-touch-open' : ''}${closing ? ' is-closing' : ''}`}
      role="menu"
      style={{ left: data.x, top: data.y }}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
    >
      {data.items.map((entry, idx) => entry.sep ? (
        <div key={`sep-${idx}`} className="ideas-ctx-sep" />
      ) : (
        <button
          key={`mi-${idx}`}
          type="button"
          role="menuitem"
          className={`ideas-ctx-item${entry.danger ? ' is-danger' : ''}`}
          onTouchStart={(e) => { e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 500; }}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onClick={(e) => {
            e.stopPropagation();
            uiFlags.suppressRowClickUntil = Date.now() + 320;
            state.deferredBlurCommit = false;
            closeContextMenu({ cancelSlide: true, flushDeferred: false });
            entry.onClick?.(e);
          }}
        >
          {entry.svg && <Svg html={entry.svg} className="ideas-ctx-ico" />}
          <span className="ideas-ctx-lbl">{entry.label}</span>
        </button>
      ))}
    </div>
  );
}

function openActiveRowMenuAt(x, y, item, { fromTouch = false } = {}) {
  const batchCount = resolveIdeaBatch(item).length;
  const batchSuffix = batchCount > 1 ? `（${batchCount} 条）` : '';
  openContextMenuAt(x, y, [
    { svg: ICONS.check, label: `标记已完成${batchSuffix}`, onClick: () => completeIdeasBatch(item.id) },
    { svg: ICONS.pin, label: item.pinned ? '取消置顶' : '置顶', onClick: async () => { await commitActiveEditorSilent(); const cur = getFreshIdea(item.id) || item; await updateIdea(cur.id, { pinned: !cur.pinned }, { silentRender: true }); emit({ force: true }); } },
    { svg: ICONS.edit, label: '编辑', onClick: async () => { if (state.editingId === item.id) { document.querySelector('.ideas-row.is-editing textarea')?.focus(); return; } state.editEpoch += 1; await commitActiveEditorSilent(); state.editingId = item.id; emit({ force: true }); } },
    { svg: ICONS.copy, label: '复制', onClick: async () => { await commitActiveEditorSilent(); copyIdeaToClipboard(getFreshIdea(item.id) || item); } },
    { svg: ICONS.send, label: `填入输入框${batchSuffix}`, onClick: async () => { await commitActiveEditorSilent(); await insertIdeaToComposer(item.id); } },
    { svg: ICONS.launch, label: `直接开工${batchSuffix}`, onClick: async () => { await commitActiveEditorSilent(); await launchIdeaNow(item.id); } },
    { sep: true },
    { svg: ICONS.trash, label: `删除${batchSuffix}`, danger: true, onClick: () => deleteIdeasBatch(item.id) },
  ], { fromTouch });
}

function openHistoryRowMenuAt(x, y, item, { fromTouch = false } = {}) {
  const wsTag = ideaWorkspaceTag(item);
  const entries = [
    { svg: ICONS.restore, label: '恢复收藏', onClick: () => updateIdea(item.id, { status: 'open' }) },
    { svg: ICONS.copy, label: '复制', onClick: () => copyIdeaToClipboard(item) },
    { svg: ICONS.send, label: '填入输入框', onClick: () => insertIdeaToComposer(item) },
    { svg: ICONS.launch, label: '直接开工', onClick: () => launchIdeaNow(item) },
    ...(wsTag ? [{ label: `筛选项目：${wsTag}`, onClick: () => { state.historyTags = new Set([wsTag]); state.view = 'history'; emit({ force: true }); } }] : []),
    { sep: true },
    ...(item.status === 'done' ? [{ svg: ICONS.trash, label: '移至已删除', onClick: () => softDeleteIdea(item.id) }, { sep: true }] : []),
    { svg: ICONS.trash, label: '彻底删除', danger: true, onClick: () => permanentDeleteIdea(item.id) },
  ];
  openContextMenuAt(x, y, entries, { fromTouch });
}

function buildBlankMenuEntries() {
  if (state.view === 'active') {
    return [
      { svg: ICONS.plus, label: '新建收藏', onClick: () => startInlineCreate() },
      { svg: ICONS.history, label: '历史记录', onClick: async () => { await commitActiveEditorSilent(); state.editingId = ''; state.view = 'history'; emit({ force: true }); } },
    ];
  }
  return [{ svg: ICONS.back, label: '返回收藏夹', onClick: () => { state.view = 'active'; emit({ force: true }); } }];
}

function openGuardedContextMenu(e, fn) {
  if (window.AgyTouch?.isNativePassthrough?.()) return;
  if (Date.now() < uiFlags.suppressIdeasCtxUntil || window.AgyTouch?.isGuardActive?.()) { e.preventDefault(); e.stopPropagation(); return; }
  e.preventDefault();
  e.stopPropagation();
  fn();
}

function bindIdeaRowLongPressMenu(row, openAtFn) {
  if (!row || row.dataset.agyIdeaLpBound === '1' || !window.AgyTouch?.attachLongPressMenu) return;
  row.dataset.agyIdeaLpBound = '1';
  window.AgyTouch.attachLongPressMenu(row, {
    holdMs: 400,
    nativeHandoffMs: () => (state.editingId ? 0 : 1100),
    shouldStart: (tgt) => !tgt.closest('button, textarea, input, [contenteditable="true"], .ideas-img-thumb, .ideas-check-btn, .ideas-row-ico-btn'),
    onHoldStart: () => { state.longPressing = true; },
    onHoldCancel: () => { state.longPressing = false; },
    open: (x, y) => { state.longPressing = false; uiFlags.suppressIdeasCtxUntil = Date.now() + 900; uiFlags.suppressRowClickUntil = Date.now() + 650; openAtFn(x, y); },
    close: closeContextMenu,
    getContainers: () => { const m = document.querySelector('.ideas-ctx-menu'); return m ? [m] : []; },
    itemSelector: '.ideas-ctx-item:not(:disabled)',
  });
}

async function startInlineCreate() {
  closeContextMenu({ cancelSlide: true, flushDeferred: false });
  if (state.editingId === '__new__') {
    const existingTa = document.querySelector('.ideas-row.is-creating .ideas-inline-ta');
    const existingRow = existingTa?.closest?.('.ideas-row.is-creating');
    const hasDraftContent = Boolean(
      String(existingTa?.value || '').trim()
      || existingRow?.querySelector?.('.ideas-img-thumb, .ideas-file-chip')
    );
    if (existingTa && !hasDraftContent) {
      document.querySelectorAll('.ideas-list').forEach((l) => { l.scrollTop = l.scrollHeight; });
      existingTa.focus();
      return;
    }
  }
  state.editEpoch += 1;
  const prevCommit = typeof state.pendingCommit === 'function' ? state.pendingCommit : null;
  state.pendingCommit = null;
  state.view = 'active';
  state.editingId = '__new__';
  state.newDraftSeq += 1;
  try {
    flushSync(() => emit({ force: true }));
  } catch {
    emit({ force: true });
  }
  const focusNewDraft = () => {
    document.querySelectorAll('.ideas-list').forEach((l) => { l.scrollTop = l.scrollHeight; });
    const ta = document.querySelector('.ideas-row.is-creating .ideas-inline-ta');
    if (ta) {
      ta.focus();
      try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* ignore */ }
    }
  };
  focusNewDraft();
  requestAnimationFrame(focusNewDraft);
  if (prevCommit) {
    try {
      await prevCommit({ skipRender: true });
      emit({ force: true });
      requestAnimationFrame(() => {
        document.querySelectorAll('.ideas-list').forEach((l) => { l.scrollTop = l.scrollHeight; });
      });
    } catch { /* ignore */ }
  }
}

// ── Main Panel Component ──
function IdeasPanel({ mode = 'popover' }) {
  const [, setRev] = useState(state.rev);
  const searchRef = useRef(null);
  const filterBtnRef = useRef(null);
  useEffect(() => {
    const fn = (r) => setRev(r);
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, []);
  useEffect(() => {
    if (mode === 'popover') syncPopoverViewportFit();
  });

  pruneSelectedIdeas();
  const isHistory = state.view === 'history';
  const selCount = state.selectedIds.size;
  const insertedCount = !isHistory ? getActiveItems().reduce((n, it) => n + (isIdeaInsertedAnywhere(it) ? 1 : 0), 0) : 0;
  const visible = isHistory ? filterIdeasByQuery(getHistoryItems()) : getActiveItems();
  const wsTags = isHistory
    ? [...new Set(getHistoryItems({ ignoreStatuses: true, ignoreTags: true }).map(ideaWorkspaceTag).filter(Boolean))]
    : [];
  if (isHistory && state.historyTags.size > 0) {
    const validTags = new Set(wsTags);
    for (const t of [...state.historyTags]) if (!validTags.has(t)) state.historyTags.delete(t);
  }
  const activeFilterCount = state.historyStatuses.size + state.historyTags.size;

  const toggleSearch = () => {
    state.searchOpen = !state.searchOpen;
    if (state.searchOpen) state.filterOpen = false;
    else state.searchQuery = '';
    emit({ force: true });
    if (state.searchOpen) requestAnimationFrame(() => searchRef.current?.focus());
  };
  const toggleFilter = () => {
    state.filterOpen = !state.filterOpen;
    emit({ force: true });
  };

  return (
    <div
      className={`ideas-panel is-${mode}${isHistory ? ' is-history-view' : ''}`}
      onMouseDown={(e) => {
        if (e.target?.closest?.('textarea, input, [contenteditable="true"]')) return;
        if (window.AgyTouch?.isNativePassthrough?.() || String(window.getSelection?.()?.toString() || '').trim()) return;
        if (state.ctxMenuState || state.longPressing) return;
        if (e.button === 0 && state.editingId && !e.target?.closest?.('.ideas-row, .ideas-big-add-btn, .ideas-batch-send-btn, .ideas-hist-btn, .ideas-search-btn, .ideas-check-btn, .ideas-row-ico-btn, .ideas-search-bar')) {
          if (typeof state.pendingCommit === 'function') { const fn = state.pendingCommit; state.pendingCommit = null; fn(); }
        }
        e.preventDefault();
      }}
      onContextMenu={(e) => {
        if (e.target?.closest?.('.ideas-row')) return;
        openGuardedContextMenu(e, () => {
          const entries = buildBlankMenuEntries();
          const isTouchCtx = Boolean(e.pointerType === 'touch' || (window.matchMedia?.('(pointer: coarse)')?.matches && window.innerWidth <= 640));
          if (mode === 'popover' && window.AgyResizable?.openPopoverContextMenu) {
            window.AgyResizable.openPopoverContextMenu(byId('ideasPopover'), e.clientX, e.clientY, entries, { fromTouch: isTouchCtx });
            return;
          }
          openContextMenuAt(e.clientX, e.clientY, entries, { fromTouch: isTouchCtx });
        });
      }}
    >
      <div className="ideas-head">
        {!isHistory ? (
          <>
            <div className="ideas-head-left">
              <Svg html={STAR_FILLED_SVG} className="ideas-head-star" />
              <span className="ideas-head-title">收藏夹</span>
            </div>
            <div className="ideas-head-acts">
              <IdeasHeadActionBtn
                className="ideas-batch-send-btn"
                hidden={selCount === 0 && !state.editingId}
                title={selCount > 0 ? `将选中的 ${selCount} 条收藏按顺序填入输入框` : '保存当前编辑并填入输入框'}
                ariaLabel="填入选中收藏"
                iconHtml={ICONS.send}
                onAction={() => handleBatchSend()}
              />
              <IdeasHeadActionBtn
                className="ideas-complete-inserted-btn"
                hidden={insertedCount === 0}
                title={`一键完成已填入的收藏（${insertedCount} 条）`}
                ariaLabel="一键完成已填入的收藏"
                iconHtml={ICONS.checkAll}
                count={insertedCount}
                onAction={() => { void completeInsertedIdeas(); }}
              />
              <button type="button" className="ideas-hist-btn" title="历史记录" aria-label="历史记录" onClick={async (e) => { e.stopPropagation(); await commitActiveEditorSilent(); state.editingId = ''; state.view = 'history'; emit({ force: true }); }}>
                <Svg html={ICONS.history} className="ideas-hist-ico" />
              </button>
            </div>
          </>
        ) : (
          <>
            <button type="button" className="ideas-back-btn" onClick={(e) => { e.stopPropagation(); state.view = 'active'; state.searchOpen = false; state.searchQuery = ''; state.filterOpen = false; emit({ force: true }); }}>
              <Svg html={ICONS.back} className="ideas-back-ico" />
              <span className="ideas-head-title">历史记录</span>
            </button>
            <div className="ideas-head-acts">
              <button type="button" className={`ideas-search-btn${state.searchOpen ? ' is-on' : ''}`} title="搜索历史" aria-label="搜索历史" aria-expanded={state.searchOpen ? 'true' : 'false'} onClick={(e) => { e.stopPropagation(); toggleSearch(); }}>
                <Svg html={ICONS.search} className="ideas-hist-ico" />
              </button>
              <button
                ref={filterBtnRef}
                type="button"
                className={`ideas-filter-btn${state.filterOpen || activeFilterCount > 0 ? ' is-on' : ''}`}
                title="筛选历史"
                aria-label="筛选历史"
                aria-expanded={state.filterOpen ? 'true' : 'false'}
                onClick={(e) => { e.stopPropagation(); toggleFilter(); }}
              >
                <Svg html={ICONS.filter} className="ideas-hist-ico" />
                {activeFilterCount > 0 && <span className="ideas-filter-cnt">{activeFilterCount}</span>}
              </button>
            </div>
          </>
        )}
      </div>

      <HistoryFilterHost
        open={isHistory && state.filterOpen}
        anchorRef={filterBtnRef}
        wsTags={wsTags}
        onClose={() => { if (state.filterOpen) { state.filterOpen = false; emit({ force: true }); } }}
      />

      {isHistory && state.searchOpen && (
        <div className="ideas-search-bar">
          <Svg html={ICONS.search} className="ideas-search-ico" />
          <input
            ref={searchRef} type="text" className="ideas-search-input" value={state.searchQuery}
            aria-label="搜索历史收藏" {...NO_SPELL}
            onChange={(e) => { state.searchQuery = e.target.value; emit({ force: true }); }}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); state.searchOpen = false; state.searchQuery = ''; emit({ force: true }); } }}
          />
          {state.searchQuery && (
            <button type="button" className="ideas-search-clear" title="清空搜索" aria-label="清空搜索" onClick={(e) => { e.stopPropagation(); state.searchQuery = ''; emit({ force: true }); requestAnimationFrame(() => searchRef.current?.focus()); }}>×</button>
          )}
        </div>
      )}

      <div className="ideas-list">
        {!isHistory ? (
          <>
            {visible.map((item) => state.editingId === item.id ? <InlineEditorRow key={`edit-${item.id}`} item={item} mode={mode} /> : <ActiveIdeaRow key={item.id} item={item} />)}
            {state.editingId === '__new__' && <InlineEditorRow key={`edit-__new__-${state.newDraftSeq}`} mode={mode} />}
          </>
        ) : visible.map((item) => <HistoryIdeaRow key={item.id} item={item} />)}
        {isHistory && !visible.length && (state.searchQuery.trim() || activeFilterCount > 0) && <div className="ideas-empty">无匹配收藏</div>}
      </div>

      {!isHistory && (
        <div className="ideas-add-footer">
          <button
            type="button"
            className="ideas-big-add-btn"
            title="新建收藏"
            aria-label="新建收藏"
            onTouchStart={(e) => { e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 900; }}
            onPointerDown={(e) => { e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 900; }}
            onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 900; }}
            onClick={(e) => { e.stopPropagation(); startInlineCreate(); }}
          >
            <Svg html={ICONS.plus} />
          </button>
        </div>
      )}
    </div>
  );
}

function HistoryFilterHost({ open, anchorRef, wsTags, onClose }) {
  const pres = usePresence(open, MOTION_OUT_MS.pop);
  if (!pres.visible) return null;
  return <HistoryFilterPopover anchorRef={anchorRef} wsTags={wsTags} closing={pres.closing} onClose={onClose} />;
}

// ── Quick Capture Modal ──
function QuickCaptureModal({ data, closing = false }) {
  const cardRef = useRef(null);
  const taRef = useRef(null);
  const composingRef = useRef(false);
  const lastCompEndAtRef = useRef(0);
  const initialNote = String(data.initialNote || '');
  const [quote, setQuote] = useState(String(data.quote || '').trim());
  const [images, setImages] = useState(() => (Array.isArray(data.initialImages) ? data.initialImages.filter(Boolean).slice(0, MAX_IDEA_IMAGES) : []));
  const [files, setFiles] = useState(() => (Array.isArray(data.initialFiles) ? data.initialFiles.filter(Boolean).slice(0, MAX_IDEA_FILES) : []));
  const [saving, setSaving] = useState(false);
  const imgsRef = useRef(images);
  const filesRef = useRef(files);
  const noteRef = useRef(initialNote);
  const pendingPasteRef = useRef(Promise.resolve());
  imgsRef.current = images;
  filesRef.current = files;
  const ctxInfo = useRef(currentWorkspaceInfo()).current;

  const setCapImagesRaw = (next) => { imgsRef.current = next; setImages(next); };
  const setCapFilesRaw = (next) => { filesRef.current = next; setFiles(next); };
  const undoRef = useRef(null);
  if (!undoRef.current) {
    undoRef.current = createIdeaUndoController({
      getTa: () => taRef.current,
      getNote: () => noteRef.current,
      setNote: (val) => { noteRef.current = val; },
      getImages: () => imgsRef.current,
      setImages: setCapImagesRaw,
      getFiles: () => filesRef.current,
      setFiles: setCapFilesRaw,
    });
  }
  const undoCtrl = undoRef.current;
  const setCapImages = (next) => {
    undoCtrl.record({ pinned: true });
    setCapImagesRaw(next);
    undoCtrl.record({ pinned: true });
  };
  const setCapFiles = (next) => {
    undoCtrl.record({ pinned: true });
    setCapFilesRaw(next);
    undoCtrl.record({ pinned: true });
  };

  useEffect(() => {
    if (cardRef.current) {
      cardRef.current._agyAddIdeaImages = (incomingList) => {
        const incoming = Array.isArray(incomingList) ? incomingList.filter(Boolean) : [];
        if (!incoming.length) return 0;
        const remain = Math.max(0, MAX_IDEA_IMAGES - imgsRef.current.length);
        if (remain <= 0) { notify(`最多附带 ${MAX_IDEA_IMAGES} 张图片`); return 0; }
        const added = incoming.slice(0, remain);
        setCapImages([...imgsRef.current, ...added]);
        return added.length;
      };
      cardRef.current._agyAddIdeaFiles = (incomingList) => {
        const incoming = Array.isArray(incomingList) ? incomingList.filter(Boolean) : [];
        if (!incoming.length) return 0;
        const remain = Math.max(0, MAX_IDEA_FILES - filesRef.current.length);
        if (remain <= 0) { notify(`最多附带 ${MAX_IDEA_FILES} 个文件`); return 0; }
        const added = incoming.slice(0, remain);
        setCapFiles([...filesRef.current, ...added]);
        return added.length;
      };
    }
    const hasPresetMedia = Boolean(String(data.quote || '').trim() || (Array.isArray(data.initialImages) && data.initialImages.length) || (Array.isArray(data.initialFiles) && data.initialFiles.length));
    requestAnimationFrame(() => {
      if (hasPresetMedia) window.focusIfDesktop?.(taRef.current);
      else taRef.current?.focus();
    });
  }, []);

  const doSave = async () => {
    if (saving) return;
    setSaving(true);
    await pendingPasteRef.current.catch(() => {});
    const noteText = (taRef.current?.value ?? initialNote).trim();
    if (!noteText && !quote && !imgsRef.current.length && !filesRef.current.length) { setSaving(false); closeQuickCapture(); return; }
    const created = await createIdea({ note: noteText, quote, images: imgsRef.current, files: serializeIdeaFilesForApi(filesRef.current), sourceMsgId: data.sourceMsgId, cwd: ctxInfo.cwd, workspaceName: ctxInfo.workspaceName });
    setSaving(false);
    if (created) closeQuickCapture();
  };

  return (
    <div className={`ideas-capture-backdrop${closing ? ' is-closing' : ''}`} data-zone="purple" onMouseDown={(e) => { if (e.target === e.currentTarget) closeQuickCapture(); }}>
      <div
        ref={cardRef}
        className="ideas-capture-card"
        role="dialog"
        aria-modal="true"
        aria-label={quote ? '收藏' : '新建收藏'}
        onKeyDown={(e) => {
          if (isImeComposingEvent(e, composingRef, lastCompEndAtRef)) return;
          undoCtrl.handleUndoKeyDown(e);
        }}
      >
        <div className="ideas-cap-hd">
          <div className="ideas-cap-title-wrap">
            <Svg html={STAR_FILLED_SVG} className="ideas-cap-star" />
            <span className="ideas-cap-title">{quote ? '收藏' : '新建收藏'}</span>
          </div>
          <button type="button" className="ideas-cap-close" title="关闭" onClick={closeQuickCapture}>×</button>
        </div>
        {quote && (
          <div className="ideas-cap-quote">
            <div className="ideas-cap-quote-txt">{quote}</div>
            <button type="button" className="ideas-cap-quote-x" title="移除摘录" onClick={() => setQuote('')}>×</button>
          </div>
        )}
        <textarea
          ref={taRef} className="ideas-cap-ta" rows={quote ? 3 : 4} defaultValue={initialNote} {...NO_SPELL}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            lastCompEndAtRef.current = performance.now();
            noteRef.current = e.target.value;
            undoCtrl.record({ pinned: true });
          }}
          onChange={(e) => {
            noteRef.current = e.target.value;
            if (composingRef.current) return;
            undoCtrl.record({ coalesceTyping: true });
          }}
          onPaste={(e) => {
            const p = handleIdeaEditorPaste(e.nativeEvent ? Object.assign(e, { currentTarget: e.currentTarget }) : e, {
              getImages: () => imgsRef.current, setImages: setCapImages,
              getFiles: () => filesRef.current, setFiles: setCapFiles,
              onChanged: () => {},
            });
            pendingPasteRef.current = pendingPasteRef.current.then(() => p).catch(() => {});
          }}
          onKeyDown={(e) => {
            if (isImeComposingEvent(e, composingRef, lastCompEndAtRef)) return;
            if (undoCtrl.handleUndoKeyDown(e)) return;
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSave(); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeQuickCapture(); }
          }}
        />
        <div className="ideas-cap-imgs" hidden={!images.length}>
          <IdeaImageStrip
            images={images} editable sourceIdeaId="__capture__"
            onRemove={(rmIdx) => setCapImages(imgsRef.current.filter((_, i) => i !== rmIdx))}
            onImageUpdated={(idx, nextIm) => { const next = imgsRef.current.slice(); next[idx] = nextIm; setCapImages(next); }}
          />
        </div>
        <div className="ideas-inline-files" hidden={!files.length}>
          <IdeaFileStrip
            files={files} editable
            onRemove={(rmIdx) => setCapFiles(filesRef.current.filter((_, i) => i !== rmIdx))}
          />
        </div>
        <div className="ideas-cap-foot">
          <div className="ideas-cap-acts">
            <button type="button" className="sval-sm" onClick={closeQuickCapture}>取消</button>
            <button type="button" className="sval-sm primary" title="确认 (Enter)" disabled={saving} onClick={doSave}>确认</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function blurActiveEditableOutside(container = null) {
  const ae = document.activeElement;
  if (!ae || ae === document.body) return;
  if (container && container.contains(ae)) return;
  if (typeof ae.blur === 'function') {
    try { ae.blur(); } catch { /* ignore */ }
  }
  try {
    const sel = window.getSelection?.();
    if (sel && sel.rangeCount > 0) {
      const anchor = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
      if (anchor?.closest?.('#input, input, textarea, [contenteditable="true"]')) {
        sel.removeAllRanges();
      }
    }
  } catch { /* ignore */ }
}

function renderPanel(host, { mode = 'popover' } = {}) {
  if (!host) return;
  if (mode !== 'popover') {
    blurActiveEditableOutside(host);
    if (!host.querySelector('.ideas-row.is-editing .ideas-inline-ta')) {
      state.editingId = '';
    }
  }
  let rec = panelRoots.get(host);
  if (!rec || !rec.mount?.isConnected || !host.contains(rec.mount)) {
    host.innerHTML = '';
    const mount = document.createElement('div');
    mount.className = 'agy-ideas-mount';
    mount.style.display = 'contents';
    host.appendChild(mount);
    window.AgyResizable?.ensureHandles?.(host);
    rec = { mount, root: createRoot(mount) };
    panelRoots.set(host, rec);
  }
  rec.root.render(<IdeasPanel mode={mode} />);
  if (mode === 'popover') syncPopoverViewportFit();
}

function closeQuickCapture(opts = {}) {
  window.AgyOverlayHistory?.remove?.('ideasQuickCapture', { fromPopState: Boolean(opts?.fromPopState) });
  if (!state.captureState) return;
  state.captureState = null;
  if (captureRoot) captureRoot.render(<IdeasCaptureRoot data={null} />);
}

function openQuickCapture({ quote = '', sourceMsgId = '', initialNote = '', initialImages = [] } = {}) {
  if (state.captureState) {
    window.AgyOverlayHistory?.remove?.('ideasQuickCapture', { fromPopState: false });
    state.captureState = null;
  }
  window.__agyClosePageContextMenu?.(true);
  if (!captureHost) {
    captureHost = document.createElement('div');
    captureHost.id = 'agyIdeasCaptureHost';
    document.body.appendChild(captureHost);
    captureRoot = createRoot(captureHost);
  }
  state.captureState = { key: ++captureKey, quote, sourceMsgId, initialNote, initialImages };
  captureRoot.render(<IdeasCaptureRoot data={state.captureState} />);
  window.AgyOverlayHistory?.push?.('ideasQuickCapture', (opts) => closeQuickCapture(opts));
}

// ── Popover Geometry & Lifecycle ──
let viewportFitRaf = 0;
function syncPopoverViewportFit() {
  const pop = byId('ideasPopover');
  if (!pop || pop.hidden) return;
  if (window.innerWidth > 640) {
    if (pop.dataset.vvFit === '1') { pop.style.maxHeight = ''; delete pop.dataset.vvFit; }
    return;
  }
  if (pop.classList.contains('is-agy-resized-h') || pop.classList.contains('is-agy-detached')) return;
  const vv = window.visualViewport;
  const viewTop = vv ? Math.max(0, vv.offsetTop) : 0;
  const viewBottom = vv ? (vv.offsetTop + vv.height) : window.innerHeight;
  const bar = byId('bgAgentsBar');
  let available = 0;
  if (!pop.classList.contains('is-floating-fallback') && bar && !bar.hidden) {
    available = Math.min(bar.getBoundingClientRect().top, viewBottom) - viewTop - 17;
  } else {
    const stageTop = byId('composerStage')?.getBoundingClientRect().top || 0;
    const bottomAnchor = (stageTop > viewTop + 100 && stageTop < viewBottom) ? stageTop : (viewBottom - 92);
    available = Math.min(bottomAnchor, viewBottom) - viewTop - 20;
  }
  pop.style.maxHeight = `${Math.max(128, Math.min(460, Math.floor(available)))}px`;
  pop.dataset.vvFit = '1';
}

function schedulePopoverViewportFit() {
  if (viewportFitRaf || !state.popOpen) return;
  viewportFitRaf = requestAnimationFrame(() => { viewportFitRaf = 0; if (state.popOpen) syncPopoverViewportFit(); });
}

function openPopover() {
  const pop = byId('ideasPopover');
  const btn = byId('ideasFab');
  if (!pop) return;
  window.cancelAnimatedClose?.(pop);
  window.closeMenu?.();
  window.closeSessionMenu?.();
  window.closeUsagePopover?.();
  window.closeAcctPopover?.();
  window.closeCtxPopover?.();
  if (window.S?.bgAgentsPopOpen) {
    window.S.bgAgentsPopOpen = false;
    byId('bgAgentsBtn')?.setAttribute('aria-expanded', 'false');
    window.renderBgAgentsBar?.();
  }
  const bar = byId('bgAgentsBar');
  const useFloating = Boolean(!bar || bar.hidden || byId('chatCol')?.classList.contains('is-empty'));
  if (useFloating) {
    if (pop.parentElement !== document.body) document.body.appendChild(pop);
    pop.classList.add('is-floating-fallback');
    pop.style.left = ''; pop.style.right = '';
    if (!window.AgyResizable?.hasCustomSize?.(pop)) { pop.style.width = ''; pop.style.maxWidth = ''; pop.style.height = ''; pop.style.maxHeight = ''; pop.style.bottom = ''; }
  } else {
    if (pop.parentElement !== bar) bar.appendChild(pop);
    pop.classList.remove('is-floating-fallback');
  }
  blurActiveEditableOutside();
  state.view = 'active';
  state.editingId = '';
  state.searchOpen = false;
  state.searchQuery = '';
  state.filterOpen = false;
  state.popOpen = true;
  pop.hidden = false;
  btn?.classList.add('open');
  btn?.setAttribute('aria-expanded', 'true');
  renderPanel(pop, { mode: 'popover' });
  if (useFloating) window.AgyResizable?.applySaved?.(pop);
  else if (typeof window.syncBarPopoversGeometry === 'function') { window.syncBarPopoversGeometry(); requestAnimationFrame(() => window.syncBarPopoversGeometry()); }
  syncPopoverViewportFit();
  if (typeof window.isMobile === 'function' && window.isMobile()) {
    window.AgyOverlayHistory?.push?.('ideasPopover', (opts) => closePopover(false, opts));
  }
  if (!state.loaded) refreshIdeas(true);
}

function closePopover(immediate = false, opts = {}) {
  window.AgyOverlayHistory?.remove?.('ideasPopover', { fromPopState: Boolean(opts?.fromPopState) });
  state.longPressing = false;
  state.deferredBlurCommit = false;
  closeContextMenu({ cancelSlide: true, flushDeferred: false });
  if (typeof state.pendingCommit === 'function') { const fn = state.pendingCommit; state.pendingCommit = null; fn({ skipRender: true }); }
  const pop = byId('ideasPopover');
  const btn = byId('ideasFab');
  if (!state.popOpen && (!pop || pop.hidden)) return;
  state.popOpen = false;
  state.editingId = '';
  state.filterOpen = false;
  if (pop) { delete pop.dataset.vvFit; if (!window.AgyResizable?.hasCustomSize?.(pop)) pop.style.maxHeight = ''; }
  btn?.classList.remove('open');
  btn?.setAttribute('aria-expanded', 'false');
  if (pop && !pop.hidden) {
    if (!immediate && typeof window.animateOutAndHide === 'function') window.animateOutAndHide(pop, MOTION_OUT_MS.pop);
    else pop.hidden = true;
  }
}

function togglePopover() {
  const pop = byId('ideasPopover');
  if (!pop?.classList.contains('is-closing') && state.popOpen && pop && !pop.hidden) closePopover();
  else openPopover();
}

const isPopoverOpen = () => { const pop = byId('ideasPopover'); return Boolean(state.popOpen && pop && !pop.hidden && !pop.classList.contains('is-closing')); };
const isCaptureOpen = () => Boolean(state.captureState);

Object.assign(ideasHooks, {
  closePopover,
  openPopover,
  isPopoverOpen,
  closeContextMenu,
  openActiveRowMenuAt,
  openHistoryRowMenuAt,
  openGuardedContextMenu,
  bindIdeaRowLongPressMenu,
});

// ── Global Listeners & Boot ──
document.addEventListener('pointerdown', (ev) => { uiFlags.lastDocPointerDownTarget = ev.target || null; uiFlags.lastDocPointerDownAt = Date.now(); }, { capture: true, passive: true });
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Tab') uiFlags.lastTabKeyAt = Date.now();
  if (ev.key === 'Escape' && state.ctxMenuState) { ev.preventDefault(); ev.stopPropagation(); closeContextMenu(); }
}, { capture: true });

if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', schedulePopoverViewportFit, { passive: true });
  window.visualViewport.addEventListener('scroll', schedulePopoverViewportFit, { passive: true });
}

const fab = byId('ideasFab');
if (fab) {
  const blurForFabOpen = () => {
    if (!isPopoverOpen()) blurActiveEditableOutside();
  };
  fab.addEventListener('pointerdown', blurForFabOpen, { passive: true });
  fab.addEventListener('touchstart', blurForFabOpen, { passive: true });
  fab.addEventListener('click', (e) => { e.stopPropagation(); togglePopover(); });
}

function handleOutsideDismiss(e, { isTouch = false } = {}) {
  if (!isTouch && Date.now() < (window.__agySuppressOutsideMenuUntil || 0)) return;
  if (isTouch && state.longPressing) return;
  if (state.ctxMenuState) {
    if (e.target?.closest?.('.ideas-ctx-menu')) return;
    uiFlags.suppressRowClickUntil = Date.now() + 380;
    closeContextMenu();
    return;
  }
  if (!isPopoverOpen()) return;
  const pop = byId('ideasPopover');
  if (window.AgyResizable?.isPinned?.(pop)) return;
  if (pop?.contains(e.target) || byId('ideasFab')?.contains(e.target) || e.target?.closest?.('.agy-pop-ctx-menu')) return;
  if (isTouch) window.AgyTouch?.suppressNextClick?.(360);
  closePopover();
}
document.addEventListener('touchstart', (e) => handleOutsideDismiss(e, { isTouch: true }), { capture: true, passive: true });
document.addEventListener('mousedown', (e) => handleOutsideDismiss(e, { isTouch: false }), true);

window.AgyIdeas = Object.freeze({
  STAR_FILLED_SVG,
  MAX_IDEA_FILES,
  MAX_IDEA_IMAGES,
  refresh: refreshIdeas,
  refreshIfStale: refreshIdeasIfStale,
  syncBadge,
  create: createIdea,
  openQuickCapture,
  closeQuickCapture,
  openPopover,
  closePopover,
  togglePopover,
  syncPopoverViewportFit,
  isPopoverOpen,
  isCaptureOpen,
  getPopoverBlankMenuEntries: buildBlankMenuEntries,
  renderPanel,
  resolveDropTarget: dragEngine.resolveDropTarget,
  highlightDropTarget: dragEngine.highlightDropTarget,
  clearDropTarget: dragEngine.clearDropTarget,
  dropImagesAt: dragEngine.dropImagesAt,
  attachImageLongPressDrag: dragEngine.attachImageLongPressDrag,
});

setTimeout(() => { if (!state.loaded && !state.loading) refreshIdeas(true); }, 450);
window.addEventListener('agy:session-change', () => {
  if (state.draftInsertedIds.size) currentConversationSid();
});
