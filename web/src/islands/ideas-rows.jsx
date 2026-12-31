import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  formatIdeaFileSize,
  handleIdeaEditorPaste,
  ideaFileSignature,
  ideaImageSignature,
  ideaImageSrc,
  processPickedIdeaFiles,
  serializeIdeaFilesForApi,
  serializeIdeaImagesForApi,
} from './ideas-helpers.js';
import {
  ICONS,
  MAX_IDEA_FILES,
  MAX_IDEA_IMAGES,
  NO_SPELL,
  commitActiveEditorSilent,
  createIdea,
  dragEngine,
  emit,
  flushDeferredRenderIfSafe,
  getFreshIdea,
  ideaWorkspaceTag,
  ideasHooks,
  isIdeaInsertedAnywhere,
  notify,
  permanentDeleteIdea,
  state,
  uiFlags,
  updateIdea,
} from './ideas-store.js';

export const Svg = ({ html, className }) => <span className={className} dangerouslySetInnerHTML={{ __html: html }} />;

// ── Reusable Attachment Strips ──
export function IdeaThumb({ im, idx, gallery, editable, sourceIdeaId, onRemove }) {
  const ref = useRef(null);
  const src = ideaImageSrc(im);
  useEffect(() => {
    if (!ref.current || !src) return;
    dragEngine.attachImageLongPressDrag(ref.current, () => ({ ...im, src }), { sourceIdeaId, allowComposer: true, ignoreSelector: '.ideas-img-del' });
  }, [im, src, sourceIdeaId]);
  if (!src) return null;
  return (
    <div
      ref={ref}
      className="ideas-img-thumb"
      title="点击查看大图，长按可拖拽到其他收藏或输入框"
      onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onClick={(e) => {
        e.stopPropagation();
        if (dragEngine.isIdeaImgClickSuppressed()) return;
        if (typeof window.openMediaLightbox === 'function' && gallery.length) window.openMediaLightbox(gallery, Math.min(idx, gallery.length - 1));
      }}
    >
      <img src={src} alt={im.name || `图片 ${idx + 1}`} loading="lazy" draggable={false} />
      {editable && onRemove && (
        <button
          type="button" className="ideas-img-del" title="移除图片" aria-label="移除图片"
          onTouchStart={(e) => { e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 450; }}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 450; }}
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 250; onRemove(idx, im); }}
        >×</button>
      )}
    </div>
  );
}

export function IdeaImageStrip({ images, editable = false, maxVisible = 12, onRemove = null, sourceIdeaId = '', onImageUpdated = null }) {
  if (!Array.isArray(images) || !images.length) return null;
  const gallery = images.map((im, i) => ({
    id: im.id || `idea-img-${i}`, ordinal: i + 1, label: `图片 ${i + 1}`, name: im.name || `image-${i + 1}.png`, size: im.size || 0, src: ideaImageSrc(im),
    onSave: async (dataUrl) => {
      const b64 = String(dataUrl || '').split(',')[1] || '';
      if (!b64) return dataUrl;
      const nextName = /\.png$/i.test(im.name || '') ? (im.name || `image-${i + 1}.png`) : `${(im.name || `image-${i + 1}`).replace(/\.[^.]+$/, '')}.png`;
      if (sourceIdeaId && !String(sourceIdeaId).startsWith('__')) {
        const item = state.items.find((x) => x.id === sourceIdeaId);
        const baseImgs = Array.isArray(item?.images) && item.images.length ? item.images : images;
        const payload = baseImgs.map((entry, idx) => (idx !== i ? { ...entry } : { name: nextName, mimeType: 'image/png', data: b64 }));
        const updated = await updateIdea(sourceIdeaId, { images: payload }, { silentRender: true, silentToast: true });
        const savedIm = updated?.images?.[i];
        if (savedIm) { onImageUpdated?.(i, savedIm); return ideaImageSrc(savedIm); }
      }
      const nextIm = { ...im, name: nextName, mimeType: 'image/png', data: b64, file: '', url: '', size: Math.floor(b64.length * 0.75) };
      onImageUpdated?.(i, nextIm);
      return dataUrl;
    },
  })).filter((g) => g.src);
  const shown = editable ? images : images.slice(0, maxVisible);
  const overflow = editable ? 0 : Math.max(0, images.length - maxVisible);
  return (
    <div className={`ideas-img-strip${editable ? ' is-editable' : ''}`}>
      {shown.map((im, idx) => (
        <IdeaThumb key={im.id || im.file || idx} im={im} idx={idx} gallery={gallery} editable={editable} sourceIdeaId={sourceIdeaId} onRemove={onRemove} />
      ))}
      {overflow > 0 && (
        <span
          className="ideas-img-more" title={`共 ${images.length} 张图片`}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onClick={(e) => { e.stopPropagation(); if (typeof window.openMediaLightbox === 'function' && gallery.length) window.openMediaLightbox(gallery, Math.min(maxVisible, gallery.length - 1)); }}
        >+{overflow}</span>
      )}
    </div>
  );
}

export function IdeaFileStrip({ files, editable = false, onRemove = null }) {
  if (!Array.isArray(files) || !files.length) return null;
  return (
    <div className={`ideas-file-strip${editable ? ' is-editable' : ''}`}>
      {files.map((f, idx) => {
        const sizeText = formatIdeaFileSize(f.size);
        return (
          <div
            key={f.id || f.file || idx} className="ideas-file-chip"
            title={sizeText ? `${f.name || '文档'} (${sizeText})` : (f.name || '文档')}
            onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
            onClick={(e) => {
              e.stopPropagation();
              if (!f.url) return;
              const name = String(f.name || f.file || '文档');
              const fullUrl = `${f.url}${f.name ? `?name=${encodeURIComponent(f.name)}` : ''}`;
              if (/\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(name) && typeof window.openMediaLightbox === 'function') {
                window.openMediaLightbox([{ src: fullUrl, name }], 0);
                return;
              }
              if (typeof window.openDocPreviewModal === 'function') {
                if (/\.(mp4|webm|mov|m4v|ogv|mkv|avi|wmv)$/i.test(name)) {
                  window.openDocPreviewModal({ name, size: f.size, previewData: { ok: true, kind: 'video', url: fullUrl, externalUrl: fullUrl, name } });
                  return;
                }
                if (/\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)$/i.test(name)) {
                  window.openDocPreviewModal({ name, size: f.size, previewData: { ok: true, kind: 'audio', url: fullUrl, externalUrl: fullUrl, name } });
                  return;
                }
                if (/\.pdf$/i.test(name)) {
                  window.openDocPreviewModal({ name, size: f.size, previewData: { ok: true, kind: 'pdf', url: fullUrl, externalUrl: fullUrl, name } });
                  return;
                }
              }
              window.open(fullUrl, '_blank', 'noopener');
            }}
          >
            <Svg html={ICONS.doc} className="ideas-file-ico" />
            <span className="ideas-file-name">{f.name || '文档'}</span>
            {sizeText && <span className="ideas-file-size">{sizeText}</span>}
            {editable && onRemove && (
              <button
                type="button" className="ideas-file-del" title="移除文档" aria-label="移除文档"
                onTouchStart={(e) => { e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 450; }}
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 450; }}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 250; onRemove(idx, f); }}
              >×</button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function autoResizeTextarea(ta) {
  if (!ta) return;
  const scroller = ta.closest('.ideas-list');
  const prevListTop = scroller ? scroller.scrollTop : 0;
  const prevTaTop = ta.scrollTop;
  const prevH = parseFloat(ta.style.height) || ta.offsetHeight || 0;
  ta.style.overflowY = 'hidden';
  ta.style.height = '0px';
  const rawH = ta.scrollHeight;
  const nextH = Math.min(180, Math.max(24, rawH));
  ta.style.height = `${nextH}px`;
  ta.style.overflowY = rawH > 180 ? 'auto' : 'hidden';
  if (scroller && scroller.scrollTop !== prevListTop) scroller.scrollTop = prevListTop;
  if (rawH > 180 && ta.scrollTop !== prevTaTop) ta.scrollTop = prevTaTop;
  if (scroller && nextH > prevH) {
    const lr = scroller.getBoundingClientRect();
    const tr = ta.getBoundingClientRect();
    if (tr.bottom > lr.bottom - 8) scroller.scrollTop += Math.ceil(tr.bottom - lr.bottom + 12);
  }
}

export function isImeComposingEvent(e, composingRef, lastCompEndAtRef) {
  const ne = e?.nativeEvent || e;
  if (composingRef?.current) return true;
  if (ne?.isComposing || e?.isComposing || ne?.keyCode === 229 || e?.keyCode === 229) return true;
  if (lastCompEndAtRef?.current && (performance.now() - lastCompEndAtRef.current) < 40) return true;
  return false;
}

// ── Shared Idea Editor Undo/Redo (text + images + files) ──
export function createIdeaUndoController({ getTa, getNote, setNote, getImages, setImages, getFiles, setFiles, onApplied }) {
  const makeSnap = (pinned = false) => {
    const ta = getTa();
    const note = ta ? String(ta.value ?? '') : String(getNote() ?? '');
    const imgs = Array.isArray(getImages()) ? getImages().slice() : [];
    const fls = Array.isArray(getFiles()) ? getFiles().slice() : [];
    let selStart = note.length;
    let selEnd = note.length;
    if (ta) {
      try {
        selStart = typeof ta.selectionStart === 'number' ? ta.selectionStart : note.length;
        selEnd = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : selStart;
      } catch { /* ignore */ }
    }
    return {
      note,
      images: imgs,
      files: fls,
      selStart,
      selEnd,
      sig: `${note}\u0000I:${ideaImageSignature(imgs)}\u0000F:${ideaFileSignature(fls)}`,
      pinned: Boolean(pinned),
      ts: Date.now(),
    };
  };

  const stateObj = {
    stack: [makeSnap(true)],
    index: 0,
    restoring: false,
  };

  const record = ({ pinned = false, coalesceTyping = false } = {}) => {
    if (stateObj.restoring) return;
    if (stateObj.index < stateObj.stack.length - 1) stateObj.stack.length = stateObj.index + 1;
    const snap = makeSnap(pinned);
    const top = stateObj.stack[stateObj.index];
    if (top && top.sig === snap.sig) return;
    if (coalesceTyping && top && !top.pinned && (snap.ts - top.ts) < 600) {
      stateObj.stack[stateObj.index] = snap;
      return;
    }
    stateObj.stack.push(snap);
    if (stateObj.stack.length > 80) stateObj.stack.shift();
    stateObj.index = stateObj.stack.length - 1;
  };

  const syncLatestMedia = (nextImages, nextFiles) => {
    const cur = stateObj.stack[stateObj.index];
    if (!cur) return;
    if (Array.isArray(nextImages)) cur.images = nextImages.slice();
    if (Array.isArray(nextFiles)) cur.files = nextFiles.slice();
    cur.sig = `${cur.note}\u0000I:${ideaImageSignature(cur.images)}\u0000F:${ideaFileSignature(cur.files)}`;
  };

  const apply = (isRedo = false) => {
    if (stateObj.restoring) return false;
    if (!isRedo) {
      const curSnap = makeSnap(true);
      const top = stateObj.stack[stateObj.index];
      if (!top || top.sig !== curSnap.sig) record({ pinned: true });
    }
    const nextIdx = isRedo ? stateObj.index + 1 : stateObj.index - 1;
    if (nextIdx < 0 || nextIdx >= stateObj.stack.length) return false;
    const snap = stateObj.stack[nextIdx];
    stateObj.index = nextIdx;
    stateObj.restoring = true;
    try {
      const ta = getTa();
      setNote?.(snap.note);
      if (ta) {
        ta.value = snap.note;
        autoResizeTextarea(ta);
        try {
          ta.focus();
          ta.setSelectionRange(snap.selStart, snap.selEnd);
        } catch { /* ignore */ }
      }
      setImages(snap.images.slice());
      setFiles(snap.files.slice());
      onApplied?.(snap);
    } finally {
      stateObj.restoring = false;
    }
    return true;
  };

  const handleUndoKeyDown = (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
    const k = String(e.key || '').toLowerCase();
    if (k === 'z') {
      e.preventDefault();
      e.stopPropagation();
      apply(Boolean(e.shiftKey));
      return true;
    }
    if (k === 'y' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      apply(true);
      return true;
    }
    return false;
  };

  return { record, syncLatestMedia, apply, handleUndoKeyDown };
}

// ── Inline Editor Row ──
export function InlineEditorRow({ item = null, mode }) {
  const isNew = !item;
  const rowRef = useRef(null);
  const taRef = useRef(null);
  const fileRef = useRef(null);
  const composingRef = useRef(false);
  const lastCompEndAtRef = useRef(0);
  const [images, setImages] = useState(() => (Array.isArray(item?.images) ? item.images.map((im) => ({ ...im })) : []));
  const [files, setFiles] = useState(() => (Array.isArray(item?.files) ? item.files.map((f) => ({ ...f })) : []));
  const [saveFailed, setSaveFailed] = useState(false);

  const metaRef = useRef(null);
  if (!metaRef.current) {
    metaRef.current = {
      currentItem: item,
      myEpoch: ++state.editEpoch,
      lastSavedNote: isNew ? '' : String(item.note || '').trim(),
      lastSavedImgSig: ideaImageSignature(images),
      lastSavedFileSig: ideaFileSignature(files),
      draftNote: isNew ? '' : (item.note || ''),
      draftImages: images,
      draftFiles: files,
      saveTimer: null, saveRetryTimer: null, saveFailures: 0,
      inFlightSave: null, commitPromise: null, pendingPaste: Promise.resolve(),
      pickingAttachment: false, needsResave: false, finished: false,
      undo: null,
    };
  }
  const m = metaRef.current;

  const setDraftImagesRaw = (next) => { m.draftImages = next; setImages(next); };
  const setDraftFilesRaw = (next) => { m.draftFiles = next; setFiles(next); };
  if (!m.undo) {
    m.undo = createIdeaUndoController({
      getTa: () => taRef.current,
      getNote: () => m.draftNote,
      setNote: (val) => { m.draftNote = val; },
      getImages: () => m.draftImages,
      setImages: setDraftImagesRaw,
      getFiles: () => m.draftFiles,
      setFiles: setDraftFilesRaw,
      onApplied: () => { if (!m.finished) flushAutoSave(); },
    });
  }
  const setDraftImages = (next, { fromServer = false } = {}) => {
    if (fromServer) {
      setDraftImagesRaw(next);
      m.undo.syncLatestMedia(next, null);
      return;
    }
    m.undo.record({ pinned: true });
    setDraftImagesRaw(next);
    m.undo.record({ pinned: true });
  };
  const setDraftFiles = (next, { fromServer = false } = {}) => {
    if (fromServer) {
      setDraftFilesRaw(next);
      m.undo.syncLatestMedia(null, next);
      return;
    }
    m.undo.record({ pinned: true });
    setDraftFilesRaw(next);
    m.undo.record({ pinned: true });
  };

  const hasUnsavedChanges = () => {
    const val = (taRef.current?.value ?? m.draftNote).trim();
    const dirty = val !== m.lastSavedNote || ideaImageSignature(m.draftImages) !== m.lastSavedImgSig || ideaFileSignature(m.draftFiles) !== m.lastSavedFileSig;
    if (!dirty) return false;
    return !m.currentItem ? Boolean(val || m.draftImages.length || m.draftFiles.length) : Boolean(val || m.currentItem.quote || m.draftImages.length || m.draftFiles.length);
  };

  const scheduleSaveRetry = () => {
    if (m.saveRetryTimer) return;
    setSaveFailed(true);
    const delay = Math.min(15000, 1000 * (2 ** Math.min(4, Math.max(0, m.saveFailures - 1))));
    m.saveRetryTimer = setTimeout(() => { m.saveRetryTimer = null; flushAutoSave().catch(() => {}); }, delay);
  };

  const flushAutoSave = async () => {
    if (m.saveTimer) { clearTimeout(m.saveTimer); m.saveTimer = null; }
    if (m.inFlightSave) { m.needsResave = true; await m.inFlightSave; if (!m.needsResave) return m.saveFailures === 0; }
    const runOnce = async () => {
      m.needsResave = false;
      const val = (taRef.current?.value ?? m.draftNote).trim();
      const curImgSig = ideaImageSignature(m.draftImages);
      const curFileSig = ideaFileSignature(m.draftFiles);
      if (val === m.lastSavedNote && curImgSig === m.lastSavedImgSig && curFileSig === m.lastSavedFileSig) return true;
      const imgsPayload = serializeIdeaImagesForApi(m.draftImages);
      const filesPayload = serializeIdeaFilesForApi(m.draftFiles);
      if (!m.currentItem) {
        if (!val && !imgsPayload.length && !filesPayload.length) return true;
        const created = await createIdea({ note: val, images: imgsPayload, files: filesPayload, silentRender: true });
        if (!created) return false;
        m.currentItem = created;
        m.lastSavedNote = val;
        if (Array.isArray(created.images) && ideaImageSignature(m.draftImages) === curImgSig) setDraftImages(created.images.map((im) => ({ ...im })), { fromServer: true });
        if (Array.isArray(created.files) && ideaFileSignature(m.draftFiles) === curFileSig) setDraftFiles(created.files.map((f) => ({ ...f })), { fromServer: true });
        m.lastSavedImgSig = ideaImageSignature(created.images || []);
        m.lastSavedFileSig = ideaFileSignature(created.files || []);
        if (rowRef.current) { rowRef.current.dataset.ideaId = created.id; rowRef.current.classList.remove('is-creating'); }
        if (m.myEpoch === state.editEpoch && state.editingId === '__new__') state.editingId = created.id;
        return true;
      }
      if (!val && !m.currentItem.quote && !imgsPayload.length && !filesPayload.length) return true;
      const patch = { note: val };
      if (curImgSig !== m.lastSavedImgSig) patch.images = imgsPayload;
      if (curFileSig !== m.lastSavedFileSig) patch.files = filesPayload;
      const updated = await updateIdea(m.currentItem.id, patch, { silentRender: true, silentToast: m.saveFailures > 0 });
      if (!updated) return false;
      m.currentItem = updated;
      m.lastSavedNote = val;
      if (patch.images !== undefined && Array.isArray(updated.images) && ideaImageSignature(m.draftImages) === curImgSig) setDraftImages(updated.images.map((im) => ({ ...im })), { fromServer: true });
      if (patch.files !== undefined && Array.isArray(updated.files) && ideaFileSignature(m.draftFiles) === curFileSig) setDraftFiles(updated.files.map((f) => ({ ...f })), { fromServer: true });
      m.lastSavedImgSig = ideaImageSignature(updated.images || []);
      m.lastSavedFileSig = ideaFileSignature(updated.files || []);
      return true;
    };
    m.inFlightSave = runOnce().then((ok) => {
      if (ok) { m.saveFailures = 0; setSaveFailed(false); if (m.saveRetryTimer) { clearTimeout(m.saveRetryTimer); m.saveRetryTimer = null; } }
      else { m.saveFailures += 1; scheduleSaveRetry(); }
      return ok;
    }).finally(() => { m.inFlightSave = null; });
    const ok = await m.inFlightSave;
    return ok && m.needsResave ? flushAutoSave() : ok;
  };

  const resolveCommittedItem = () => (m.currentItem ? (getFreshIdea(m.currentItem.id) || m.currentItem) : null);

  const commit = async ({ skipRender = false } = {}) => {
    if (m.commitPromise) return m.commitPromise;
    if (m.finished) return resolveCommittedItem();
    m.finished = true;
    state.deferredBlurCommit = false;
    if (m.saveTimer) { clearTimeout(m.saveTimer); m.saveTimer = null; }
    if (m.saveRetryTimer) { clearTimeout(m.saveRetryTimer); m.saveRetryTimer = null; }
    if (state.pendingCommit === commit) state.pendingCommit = null;
    const run = (async () => {
      await m.pendingPaste.catch(() => {});
      await flushAutoSave();
      if (!m.finished) return resolveCommittedItem();
      if (hasUnsavedChanges()) {
        m.saveFailures = Math.max(1, m.saveFailures);
        scheduleSaveRetry();
        if (m.myEpoch === state.editEpoch && !skipRender) {
          m.finished = false;
          m.commitPromise = null;
          state.pendingCommit = commit;
          try { taRef.current?.focus(); } catch { /* ignore */ }
          return resolveCommittedItem();
        }
      }
      if (m.myEpoch !== state.editEpoch) return resolveCommittedItem();
      const activeIdNow = m.currentItem?.id || '__new__';
      if (state.editingId === activeIdNow || state.editingId === '__new__') state.editingId = '';
      if (!skipRender) {
        if (state.ctxMenuState || state.longPressing) {
          state.deferredRender = true;
        } else {
          emit({ force: true });
          flushDeferredRenderIfSafe();
        }
      }
      return resolveCommittedItem();
    })();
    m.commitPromise = run;
    state.inFlightCommit = run;
    run.finally(() => {
      if (state.inFlightCommit === run) state.inFlightCommit = null;
    });
    return run;
  };

  useEffect(() => {
    state.pendingCommit = commit;
    if (rowRef.current) {
      rowRef.current._agyAddIdeaImages = (incomingList) => {
        const incoming = Array.isArray(incomingList) ? incomingList.filter(Boolean) : [];
        if (!incoming.length) return 0;
        const remain = Math.max(0, MAX_IDEA_IMAGES - m.draftImages.length);
        if (remain <= 0) { notify(`最多附带 ${MAX_IDEA_IMAGES} 张图片`); return 0; }
        const added = incoming.slice(0, remain);
        setDraftImages([...m.draftImages, ...added]);
        if (!m.finished) flushAutoSave();
        return added.length;
      };
      rowRef.current._agyAddIdeaFiles = (incomingList) => {
        const incoming = Array.isArray(incomingList) ? incomingList.filter(Boolean) : [];
        if (!incoming.length) return 0;
        const remain = Math.max(0, MAX_IDEA_FILES - m.draftFiles.length);
        if (remain <= 0) { notify(`最多附带 ${MAX_IDEA_FILES} 个文件`); return 0; }
        const added = incoming.slice(0, remain);
        setDraftFiles([...m.draftFiles, ...added]);
        if (!m.finished) flushAutoSave();
        return added.length;
      };
    }
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      autoResizeTextarea(ta);
      ta.focus();
      try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* ignore */ }
    });
    return () => {
      if (m.saveTimer) clearTimeout(m.saveTimer);
      if (m.saveRetryTimer) clearTimeout(m.saveRetryTimer);
      if (state.pendingCommit === commit) state.pendingCommit = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const endPickingGuard = () => {
    if (!m.pickingAttachment) return;
    setTimeout(() => {
      m.pickingAttachment = false;
      if (!m.finished && taRef.current?.isConnected) {
        uiFlags.suppressBlurCommitUntil = Date.now() + 350;
        try { taRef.current.focus(); } catch { /* ignore */ }
      }
    }, 220);
  };

  const curItem = m.currentItem || item;
  const activeId = curItem?.id || '__new__';

  return (
    <div
      ref={rowRef}
      className={`ideas-row is-editing${!curItem ? ' is-creating' : ''}${curItem?.pinned ? ' is-pinned' : ''}`}
      data-idea-id={curItem?.id || undefined}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (isImeComposingEvent(e, composingRef, lastCompEndAtRef)) return;
        m.undo.handleUndoKeyDown(e);
      }}
      onContextMenu={curItem ? (e) => ideasHooks.openGuardedContextMenu(e, () => ideasHooks.openActiveRowMenuAt(e.clientX, e.clientY, curItem)) : undefined}
    >
      <div className="ideas-inline-body">
        {curItem?.quote && (
          <div
            className={`ideas-row-quote${curItem.sessionId && curItem.sessionId === window.S?.sid ? ' is-jumpable' : ''}`}
            title={curItem.sessionId && curItem.sessionId === window.S?.sid ? '定位原文' : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              if (curItem.sessionId && curItem.sessionId === window.S?.sid && typeof window.jumpToQuotedPassage === 'function') {
                e.stopPropagation();
                window.jumpToQuotedPassage({ text: curItem.quote, sourceMsgId: curItem.sourceMsgId });
                if (mode === 'popover') ideasHooks.closePopover();
              }
            }}
          >{curItem.quote}</div>
        )}
        <div className="ideas-inline-edit-row">
          <textarea
            ref={taRef}
            className="ideas-inline-ta"
            rows={1}
            defaultValue={m.draftNote}
            aria-label={isNew ? '新建收藏' : '编辑收藏'}
            {...NO_SPELL}
            onCompositionStart={() => {
              composingRef.current = true;
              if (m.saveTimer) { clearTimeout(m.saveTimer); m.saveTimer = null; }
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              lastCompEndAtRef.current = performance.now();
              m.draftNote = e.target.value;
              autoResizeTextarea(e.target);
              m.undo.record({ pinned: true });
              if (m.saveTimer) clearTimeout(m.saveTimer);
              m.saveTimer = setTimeout(() => { m.saveTimer = null; if (!m.finished) flushAutoSave(); }, 320);
            }}
            onChange={(e) => {
              m.draftNote = e.target.value;
              autoResizeTextarea(e.target);
              if (composingRef.current) return;
              m.undo.record({ coalesceTyping: true });
              if (m.saveTimer) clearTimeout(m.saveTimer);
              m.saveTimer = setTimeout(() => { m.saveTimer = null; if (!m.finished) flushAutoSave(); }, 320);
            }}
            onPaste={(e) => {
              const p = handleIdeaEditorPaste(e.nativeEvent ? Object.assign(e, { currentTarget: e.currentTarget }) : e, {
                getImages: () => m.draftImages,
                setImages: setDraftImages,
                getFiles: () => m.draftFiles,
                setFiles: setDraftFiles,
                onChanged: () => { if (!m.finished) flushAutoSave(); },
              });
              m.pendingPaste = m.pendingPaste.then(() => p).catch(() => {});
            }}
            onKeyDown={(e) => {
              if (isImeComposingEvent(e, composingRef, lastCompEndAtRef)) return;
              if (m.undo.handleUndoKeyDown(e)) return;
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commit(); }
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commit(); }
            }}
            onBlur={() => {
              setTimeout(() => {
                const ta = taRef.current;
                if (m.finished || !ta?.isConnected) return;
                if (m.pickingAttachment || Date.now() < uiFlags.suppressBlurCommitUntil || !document.hasFocus() || document.activeElement === ta || (document.activeElement && rowRef.current?.contains(document.activeElement))) {
                  flushAutoSave();
                  return;
                }
                const now = Date.now();
                const clickedOutside = (now - uiFlags.lastDocPointerDownAt) < 400 && Boolean(uiFlags.lastDocPointerDownTarget) && !rowRef.current?.contains(uiFlags.lastDocPointerDownTarget);
                if (!clickedOutside && (now - uiFlags.lastTabKeyAt) >= 250) { flushAutoSave(); return; }
                if (state.ctxMenuState || state.longPressing) { state.deferredBlurCommit = true; flushAutoSave(); return; }
                commit();
              }, 0);
            }}
          />
          <button
            type="button" className="ideas-inline-attach-btn" title="上传图片或文档" aria-label="上传图片或文档"
            onTouchStart={(e) => { e.stopPropagation(); m.pickingAttachment = true; uiFlags.suppressBlurCommitUntil = Date.now() + 5000; }}
            onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); m.pickingAttachment = true; uiFlags.suppressBlurCommitUntil = Date.now() + 5000; }}
            onClick={(e) => {
              e.preventDefault(); e.stopPropagation();
              m.pickingAttachment = true; uiFlags.suppressBlurCommitUntil = Date.now() + 10000;
              if (fileRef.current) { fileRef.current.value = ''; window.addEventListener('focus', endPickingGuard, { once: true }); fileRef.current.click(); }
            }}
          ><Svg html={ICONS.attach} /></button>
          <input
            ref={fileRef} type="file" multiple hidden aria-hidden="true"
            onChange={(e) => {
              const p = processPickedIdeaFiles(e.target.files, {
                getImages: () => m.draftImages, setImages: setDraftImages,
                getFiles: () => m.draftFiles, setFiles: setDraftFiles,
                onChanged: () => { if (!m.finished) flushAutoSave(); },
              }).finally(endPickingGuard);
              m.pendingPaste = m.pendingPaste.then(() => p).catch(() => {});
            }}
          />
        </div>
        {saveFailed && <span className="ideas-inline-save-state">保存失败，将自动重试</span>}
        <div className="ideas-inline-imgs" hidden={!images.length}>
          <IdeaImageStrip
            images={images} editable sourceIdeaId={activeId}
            onRemove={(rmIdx) => { setDraftImages(m.draftImages.filter((_, i) => i !== rmIdx)); if (!m.finished) { flushAutoSave(); window.focusIfDesktop?.(taRef.current); } }}
            onImageUpdated={(idx, nextIm) => { const next = m.draftImages.slice(); next[idx] = nextIm; setDraftImages(next); }}
          />
        </div>
        <div className="ideas-inline-files" hidden={!files.length}>
          <IdeaFileStrip
            files={files} editable
            onRemove={(rmIdx) => { setDraftFiles(m.draftFiles.filter((_, i) => i !== rmIdx)); if (!m.finished) { flushAutoSave(); window.focusIfDesktop?.(taRef.current); } }}
          />
        </div>
      </div>
    </div>
  );
}

// ── Active & History Row Components ──
export function ActiveIdeaRow({ item }) {
  const rowRef = useRef(null);
  const insertedHere = isIdeaInsertedAnywhere(item);
  const isSelected = state.selectedIds.has(item.id);
  useEffect(() => {
    ideasHooks.bindIdeaRowLongPressMenu(rowRef.current, (x, y) => ideasHooks.openActiveRowMenuAt(x, y, item, { fromTouch: true }));
  });
  return (
    <div
      ref={rowRef}
      className={`ideas-row${item.pinned ? ' is-pinned' : ''}${insertedHere ? ' is-inserted-cur' : ''}${isSelected ? ' is-selected' : ''}`}
      data-idea-id={item.id}
      onContextMenu={(e) => ideasHooks.openGuardedContextMenu(e, () => ideasHooks.openActiveRowMenuAt(e.clientX, e.clientY, item))}
    >
      <div className="ideas-row-lead">
        <button
          type="button" className={`ideas-check-btn${isSelected ? ' is-on' : ''}`}
          title={isSelected ? '取消选中' : '选中收藏（可多选）'} aria-label={isSelected ? '取消选中' : '选中收藏（可多选）'}
          aria-pressed={isSelected ? 'true' : 'false'}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onClick={(e) => {
            e.stopPropagation();
            if (state.selectedIds.has(item.id)) state.selectedIds.delete(item.id);
            else state.selectedIds.add(item.id);
            e.currentTarget?.blur?.();
            emit({ force: true });
          }}
        ><Svg html={ICONS.check} /></button>
      </div>
      <div
        className="ideas-row-main"
        onClick={async (e) => {
          if (Date.now() < uiFlags.suppressRowClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
          if (window.AgyTouch?.isNativePassthrough?.() || String(window.getSelection?.()?.toString() || '').trim()) return;
          e.stopPropagation();
          ideasHooks.closeContextMenu({ cancelSlide: true, flushDeferred: false });
          state.editEpoch += 1;
          await commitActiveEditorSilent();
          state.editingId = item.id;
          emit({ force: true });
        }}
      >
        {(item.note || item.quote) && <div className="ideas-row-text">{item.note || item.quote}</div>}
        {item.note && item.quote && <div className="ideas-row-subquote">{item.quote}</div>}
        <IdeaImageStrip images={item.images} maxVisible={4} sourceIdeaId={item.id} />
        <IdeaFileStrip files={item.files} />
      </div>
      {insertedHere && <span className="ideas-inserted-dot" title="已填入过对话" aria-label="已填入过对话" />}
      {item.pinned && <span className="ideas-row-pin" title="已置顶"><Svg html={ICONS.pin} /></span>}
    </div>
  );
}

export function HistoryIdeaRow({ item }) {
  const rowRef = useRef(null);
  const isDeleted = item.status === 'deleted';
  const wsTag = ideaWorkspaceTag(item);
  const histText = item.note || item.quote || '';
  useEffect(() => {
    ideasHooks.bindIdeaRowLongPressMenu(rowRef.current, (x, y) => ideasHooks.openHistoryRowMenuAt(x, y, item, { fromTouch: true }));
  });
  return (
    <div
      ref={rowRef}
      className={`ideas-row is-history ${isDeleted ? 'is-deleted' : 'is-done'}`}
      data-idea-id={item.id} data-status={item.status}
      onContextMenu={(e) => ideasHooks.openGuardedContextMenu(e, () => ideasHooks.openHistoryRowMenuAt(e.clientX, e.clientY, item))}
    >
      <span className={`ideas-hist-dot ${isDeleted ? 'is-deleted' : 'is-done'}`} title={isDeleted ? '已删除' : '已完成'}>
        {!isDeleted && <Svg html={ICONS.check} />}
      </span>
      <div className="ideas-row-main">
        {histText && <div className="ideas-row-text">{histText}</div>}
        {item.note && item.quote && <div className="ideas-row-subquote">{item.quote}</div>}
        {wsTag && (
          <button
            type="button" className={`ideas-ws-tag${state.historyTags.has(wsTag) ? ' is-on' : ''}`} title={`项目（工作区）标签：${wsTag}，点击筛选`}
            onClick={(e) => {
              e.stopPropagation();
              if (state.historyTags.has(wsTag)) state.historyTags.delete(wsTag);
              else state.historyTags.add(wsTag);
              state.view = 'history';
              emit({ force: true });
            }}
          >{wsTag}</button>
        )}
        <IdeaImageStrip images={item.images} maxVisible={4} sourceIdeaId={item.id} />
        <IdeaFileStrip files={item.files} />
      </div>
      <div className="ideas-hist-acts">
        <button type="button" className="ideas-row-ico-btn" title="恢复收藏" aria-label="恢复收藏" onClick={(e) => { e.stopPropagation(); updateIdea(item.id, { status: 'open' }); }}><Svg html={ICONS.restore} /></button>
        <button type="button" className="ideas-row-ico-btn is-danger" title="彻底删除" aria-label="彻底删除" onClick={(e) => { e.stopPropagation(); permanentDeleteIdea(item.id); }}><Svg html={ICONS.trash} /></button>
      </div>
    </div>
  );
}

export function IdeasHeadActionBtn({ className, hidden, title, ariaLabel, iconHtml, count = 0, onAction }) {
  const btnRef = useRef(null);
  const actionRef = useRef(onAction);
  actionRef.current = onAction;
  const tapGuardRef = useRef(0);

  useEffect(() => {
    const el = btnRef.current;
    if (!el) return undefined;
    let startX = 0;
    let startY = 0;
    let tracking = false;
    const onTouchStart = (e) => {
      if (e.touches.length !== 1) { tracking = false; return; }
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      uiFlags.suppressBlurCommitUntil = Date.now() + 1200;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      tracking = true;
    };
    const onTouchMove = (e) => {
      if (!tracking || !e.touches.length) return;
      if (Math.hypot(e.touches[0].clientX - startX, e.touches[0].clientY - startY) > 16) tracking = false;
    };
    const onTouchCancel = () => { tracking = false; };
    const onTouchEnd = (e) => {
      e.stopPropagation();
      const ok = tracking;
      tracking = false;
      if (!ok) return;
      const t = e.changedTouches?.[0];
      if (t && Math.hypot(t.clientX - startX, t.clientY - startY) > 16) return;
      if (e.cancelable) e.preventDefault();
      tapGuardRef.current = Date.now();
      uiFlags.suppressBlurCommitUntil = Date.now() + 1200;
      actionRef.current?.();
    };
    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchcancel', onTouchCancel, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: false });
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchcancel', onTouchCancel);
      el.removeEventListener('touchend', onTouchEnd);
    };
  }, []);

  return (
    <button
      ref={btnRef}
      type="button"
      className={className}
      hidden={hidden}
      title={title}
      aria-label={ariaLabel}
      onPointerDown={(e) => { e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 1200; }}
      onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); uiFlags.suppressBlurCommitUntil = Date.now() + 1200; }}
      onClick={(e) => {
        e.stopPropagation();
        if (Date.now() - tapGuardRef.current < 500) return;
        actionRef.current?.();
      }}
    >
      <Svg html={iconHtml} />
      {count > 0 && <span className="ideas-btn-cnt">{count}</span>}
    </button>
  );
}

export function HistoryFilterPopover({ anchorRef, wsTags, closing = false, onClose }) {
  const menuRef = useRef(null);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const anchor = anchorRef.current;
    if (!menu || !anchor) return;
    const pad = 8;
    const vv = window.visualViewport;
    const viewLeft = vv ? Math.max(0, Math.round(vv.offsetLeft)) : 0;
    const viewTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
    const viewW = Math.min(window.innerWidth || 0, vv ? Math.round(vv.width) : (window.innerWidth || 0)) || window.innerWidth;
    const viewH = Math.min(window.innerHeight || 0, vv ? Math.round(vv.height) : (window.innerHeight || 0)) || window.innerHeight;
    const rect = anchor.getBoundingClientRect();
    const w = menu.offsetWidth || 184;
    const h = menu.offsetHeight || 160;
    let left = rect.right - w;
    left = Math.max(viewLeft + pad, Math.min(left, viewLeft + viewW - w - pad));
    let top = rect.bottom + 6;
    if (top + h + pad > viewTop + viewH) {
      const above = rect.top - h - 6;
      top = above >= viewTop + pad ? above : Math.max(viewTop + pad, viewTop + viewH - h - pad);
    }
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  });

  useEffect(() => {
    const onPointerDown = (e) => {
      if (menuRef.current?.contains(e.target) || anchorRef.current?.contains(e.target)) return;
      onClose();
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [anchorRef, onClose]);

  const toggleStatus = (val) => {
    if (state.historyStatuses.has(val)) state.historyStatuses.delete(val);
    else state.historyStatuses.add(val);
    emit({ force: true });
  };
  const toggleTag = (tag) => {
    if (state.historyTags.has(tag)) state.historyTags.delete(tag);
    else state.historyTags.add(tag);
    emit({ force: true });
  };
  const clearAll = () => {
    state.historyStatuses.clear();
    state.historyTags.clear();
    emit({ force: true });
  };
  const hasAny = state.historyStatuses.size > 0 || state.historyTags.size > 0;

  return createPortal(
    <div
      ref={menuRef}
      className={`ideas-ctx-menu ideas-filter-menu${closing ? ' is-closing' : ''}`}
      role="dialog"
      aria-label="历史记录筛选"
      onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="ideas-flt-sec">
        {[['done', '已完成'], ['deleted', '已删除']].map(([val, lbl]) => {
          const on = state.historyStatuses.has(val);
          return (
            <button
              key={val}
              type="button"
              data-filter-status={val}
              className={`ideas-ctx-item ideas-flt-item${on ? ' is-on' : ''}`}
              aria-pressed={on ? 'true' : 'false'}
              onClick={() => toggleStatus(val)}
            >
              <span className={`ideas-flt-chk${on ? ' is-on' : ''}`}>{on && <Svg html={ICONS.check} />}</span>
              <span className="ideas-ctx-lbl">{lbl}</span>
            </button>
          );
        })}
      </div>
      {wsTags.length > 0 && (
        <>
          <div className="ideas-ctx-sep" />
          <div className="ideas-flt-sec ideas-flt-scroll">
            {wsTags.map((tag) => {
              const on = state.historyTags.has(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  data-filter-tag={tag}
                  className={`ideas-ctx-item ideas-flt-item${on ? ' is-on' : ''}`}
                  aria-pressed={on ? 'true' : 'false'}
                  onClick={() => toggleTag(tag)}
                >
                  <span className={`ideas-flt-chk${on ? ' is-on' : ''}`}>{on && <Svg html={ICONS.check} />}</span>
                  <span className="ideas-ctx-lbl ideas-flt-lbl-ellipsis">{tag}</span>
                </button>
              );
            })}
          </div>
        </>
      )}
      {hasAny && (
        <>
          <div className="ideas-ctx-sep" />
          <button type="button" className="ideas-ctx-item ideas-flt-clear" onClick={clearAll}>
            <span className="ideas-ctx-lbl">清空筛选</span>
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
