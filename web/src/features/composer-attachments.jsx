import { useEffect, useRef, useState } from 'react';
import { renderReactHost, unmountReactHost } from '../shared/hosts.js';
import { KimiIcon } from '../shared/icons.jsx';
import { $, S, toast, api } from '../engine/core.js';
import { UI } from '../engine/prefs-layout.js';
import {
  nextAttId, fmtFileBytes, estBase64Bytes,
  cleanupEmptyEditor, recordEditorSnap,
  syncPendingImageOrdinals, insertImageMentionPill, insertFileMentionPill,
} from '../engine/composer-editor.js';
import { fileBadgeInfo } from './turn-render.jsx';
import {
  attachImageThumbReorder,
  attachImageThumbTouchMenu,
  isThumbClickSuppressed,
} from './composer-att-drag.js';
import { createComposerClipboardHelpers } from './composer-att-clipboard.js';

function resolvePillMediaContext(pill) {
  if (!pill) return null;
  const attId = pill.dataset.attId || '';
  const inp = $('input');
  if (inp && inp.contains(pill)) {
    const gallery = S.pendingImages.map((im, idx) => ({
      id: im.id,
      ordinal: im.ordinal || (idx + 1),
      label: im.label || `图片 ${idx + 1}`,
      name: im.name || `image-${idx + 1}.png`,
      mimeType: im.mimeType || 'image/png',
      size: im.size || estBase64Bytes(im.data),
      src: `data:${im.mimeType};base64,${im.data}`,
      state: '待发送',
    }));
    const idx = Math.max(0, gallery.findIndex((g) => g.id === attId || g.label === pill.dataset.attLabel));
    const item = gallery[idx] || (pill.dataset.attSrc ? {
      id: attId,
      label: pill.dataset.attLabel || '图片',
      name: pill.dataset.attName || 'image.png',
      size: Number(pill.dataset.attSize || 0),
      src: pill.dataset.attSrc,
      state: '待发送',
    } : null);
    if (!item || !item.src) return null;
    return { item, gallery: gallery.length ? gallery : [item], index: idx };
  }

  const turn = pill.closest('.u-turn');
  let gallery = [];
  if (turn && Array.isArray(turn._turnImages) && turn._turnImages.length) {
    gallery = turn._turnImages.map((im, idx) => ({
      id: im.id || `turn-${idx + 1}`,
      ordinal: im.ordinal || (idx + 1),
      label: im.label || `图片 ${idx + 1}`,
      name: im.name || `image-${idx + 1}.png`,
      size: im.size || 0,
      src: im.src || im.url || (im.data && im.mimeType ? `data:${im.mimeType};base64,${im.data}` : ''),
      state: '已发送',
    })).filter((g) => g.src);
  }
  if (!gallery.length && turn) {
    const seen = new Set();
    turn.querySelectorAll('.attachment-pill.attachment-image[data-att-src]').forEach((node) => {
      const s = node.dataset.attSrc;
      const key = (node.dataset.attId || '') + '|' + s;
      if (!s || seen.has(key)) return;
      seen.add(key);
      gallery.push({
        id: node.dataset.attId || '',
        ordinal: Number(node.dataset.attOrdinal || gallery.length + 1),
        label: node.dataset.attLabel || '图片',
        name: node.dataset.attName || 'image.png',
        size: Number(node.dataset.attSize || 0),
        src: s,
        state: '已发送',
      });
    });
  }
  const idx = Math.max(0, gallery.findIndex((g) => (
    (attId && g.id === attId)
    || (pill.dataset.attSrc && g.src === pill.dataset.attSrc)
    || (pill.dataset.attOrdinal && Number(g.ordinal) === Number(pill.dataset.attOrdinal))
    || (pill.dataset.attLabel && g.label === pill.dataset.attLabel)
  )));
  const item = gallery[idx] || (pill.dataset.attSrc ? {
    id: attId,
    label: pill.dataset.attLabel || '图片',
    name: pill.dataset.attName || 'image.png',
    size: Number(pill.dataset.attSize || 0),
    src: pill.dataset.attSrc,
    state: '已发送',
  } : null);
  if (!item || !item.src) return null;
  return { item, gallery: gallery.length ? gallery : [item], index: idx };
}

function resolvePillFileContext(pill) {
  if (!pill) return null;
  const attId = String(pill.dataset.attId || '');
  const attName = String(pill.dataset.attName || pill.dataset.attLabel || '');
  const inp = $('input');
  if (inp && inp.contains(pill)) {
    return S.pendingFiles.find((f) => (attId && String(f.id) === attId) || (attName && f.name === attName)) || null;
  }
  const turn = pill.closest('.u-turn');
  if (turn && Array.isArray(turn._turnFiles)) {
    return turn._turnFiles.find((f) => (attId && String(f.id) === attId) || (attName && f.name === attName)) || null;
  }
  return null;
}

let railOrderSeq = 0;

function ensurePendingRailOrders(images, files) {
  for (const im of (images || [])) {
    if (im && typeof im._railOrder !== 'number') im._railOrder = ++railOrderSeq;
  }
  for (const f of (files || [])) {
    if (f && typeof f._railOrder !== 'number') f._railOrder = ++railOrderSeq;
  }
}

function getMergedRailEntries(images, files) {
  ensurePendingRailOrders(images, files);
  const entries = [
    ...(images || []).map((item) => ({ kind: 'image', item, order: item._railOrder })),
    ...(files || []).map((item) => ({ kind: 'file', item, order: item._railOrder })),
  ];
  entries.sort((a, b) => a.order - b.order);
  return entries;
}

function syncArraysFromRailEntries(entries, images, files) {
  entries.forEach((en, i) => {
    en.order = i + 1;
    en.item._railOrder = i + 1;
  });
  railOrderSeq = Math.max(railOrderSeq, entries.length);
  const nextImgs = entries.filter((e) => e.kind === 'image').map((e) => e.item);
  const nextFiles = entries.filter((e) => e.kind === 'file').map((e) => e.item);
  images.splice(0, images.length, ...nextImgs);
  files.splice(0, files.length, ...nextFiles);
}

function MediaThumbCard({ entry, railIdx, total, boxEl, gallery, reorderOpts }) {
  const im = entry.item;
  const thumbRef = useRef(null);
  const primarySrc = (im.data && im.mimeType) ? `data:${im.mimeType};base64,${im.data}` : (im.url || '');
  const [imgSrc, setImgSrc] = useState(primarySrc);
  const [fallbackTried, setFallbackTried] = useState(false);
  const [broken, setBroken] = useState(false);
  const callbacksRef = useRef(null);

  const imgIdx = S.pendingImages.indexOf(im);
  const removeImage = () => {
    const inp = $('input');
    if (inp) recordEditorSnap(inp, { pinned: true });
    const curI = S.pendingImages.indexOf(im);
    const removed = curI >= 0 ? S.pendingImages.splice(curI, 1)[0] : null;
    if (inp && removed?.id) {
      inp.querySelectorAll(`.attachment-pill[data-att-id="${removed.id}"]`).forEach((p) => p.remove());
      cleanupEmptyEditor(inp);
    }
    renderAttChips();
    if (inp) recordEditorSnap(inp, { pinned: true });
  };

  callbacksRef.current = {
    railIdx,
    box: boxEl,
    imageItem: im,
    getEntries: reorderOpts?.getEntries,
    getItems: reorderOpts?.getItems,
    onEntriesReordered: reorderOpts?.onEntriesReordered,
    onOrderChange: reorderOpts?.onOrderChange || (() => syncPendingImageOrdinals()),
    onFinish: reorderOpts?.onFinish || (() => renderAttChips()),
    onMention: () => insertImageMentionPill(im),
    onDelete: removeImage,
  };

  useEffect(() => {
    const thumb = thumbRef.current;
    if (!thumb) return undefined;
    thumb._agyReorderCtx = callbacksRef.current;
    thumb._agyTouchMenuCtx = callbacksRef.current;
    const detachReorder = attachImageThumbReorder(thumb, callbacksRef.current.railIdx, boxEl || thumb.parentNode, callbacksRef.current);
    const detachTouchMenu = attachImageThumbTouchMenu(thumb, callbacksRef.current);
    return () => {
      detachReorder?.();
      detachTouchMenu?.();
      delete thumb._agyReorderCtx;
      delete thumb._agyTouchMenuCtx;
    };
  }, [boxEl]);

  const label = im.label || `图片 ${imgIdx + 1}`;
  const handleImgError = () => {
    if (im.url && !fallbackTried && imgSrc !== im.url) {
      setFallbackTried(true);
      setImgSrc(im.url);
      return;
    }
    setBroken(true);
  };

  return (
    <div
      ref={thumbRef}
      className={'media-thumb' + (broken ? ' is-broken' : '')}
      title={total > 1 ? '点击全屏查看，长按或拖拽可调序或拖入收藏夹' : '点击全屏查看，长按可拖入收藏夹'}
      onClick={() => {
        if (isThumbClickSuppressed()) return;
        openMediaLightbox(gallery, Math.max(0, imgIdx));
      }}
    >
      <img src={imgSrc} alt={im.name || `image-${imgIdx + 1}.png`} onError={handleImgError} />
      {broken ? (
        <div className="media-thumb-fallback">
          <span className="mtf-title">预览失败</span>
          <span className="mtf-name">{im.name || `图片 ${imgIdx + 1}`}</span>
        </div>
      ) : null}
      <span className="media-thumb-ordinal">{String(railIdx + 1)}</span>
      <div className="media-thumb-actions">
        <button
          type="button"
          className="media-thumb-act"
          title={`在输入框引用 @${label}`}
          onClick={(e) => { e.stopPropagation(); insertImageMentionPill(im); }}
        >
          <KimiIcon name="at" fallback="@" />
        </button>
        <button
          type="button"
          className="media-thumb-act del"
          title="移除图片"
          onClick={(e) => { e.stopPropagation(); removeImage(); }}
        >
          <KimiIcon name="trash" fallback="×" />
        </button>
      </div>
    </div>
  );
}

function FileThumbCard({ entry, railIdx, total, boxEl, reorderOpts }) {
  const f = entry.item;
  const cardRef = useRef(null);
  const callbacksRef = useRef(null);
  const bi = fileBadgeInfo(f);
  const ordinal = railIdx + 1;

  const removeFile = () => {
    const inp = $('input');
    if (inp) recordEditorSnap(inp, { pinned: true });
    const curF = S.pendingFiles.indexOf(f);
    const removed = curF >= 0 ? S.pendingFiles.splice(curF, 1)[0] : null;
    if (inp && removed?.id) {
      inp.querySelectorAll(`.attachment-pill[data-att-id="${removed.id}"]`).forEach((p) => p.remove());
      cleanupEmptyEditor(inp);
    }
    renderAttChips();
    if (inp) recordEditorSnap(inp, { pinned: true });
  };

  callbacksRef.current = {
    railIdx,
    box: boxEl,
    getEntries: reorderOpts?.getEntries,
    getItems: reorderOpts?.getItems,
    onEntriesReordered: reorderOpts?.onEntriesReordered,
    onOrderChange: reorderOpts?.onOrderChange || (() => syncPendingImageOrdinals()),
    onFinish: reorderOpts?.onFinish || (() => renderAttChips()),
  };

  useEffect(() => {
    const card = cardRef.current;
    if (!card) return undefined;
    card._agyReorderCtx = callbacksRef.current;
    const detachReorder = attachImageThumbReorder(card, callbacksRef.current.railIdx, boxEl || card.parentNode, callbacksRef.current);
    return () => {
      detachReorder?.();
      delete card._agyReorderCtx;
    };
  }, [boxEl]);

  const subParts = [];
  if (f.uploading) subParts.push('上传中…');
  else {
    if (f.size) subParts.push(fmtFileBytes(f.size));
    else if (bi.kind === 'folder') subParts.push('文件夹');
    if (Number(f.archiveTotal || 0) > 0) subParts.push(`${f.archiveTotal} 项`);
  }

  return (
    <div
      ref={cardRef}
      className={'file-thumb' + (f.uploading ? ' is-uploading' : '')}
      title={f.savedPath
        ? `${f.name}\n点击预览与编辑${total > 1 ? '，长按拖动可调整顺序' : ''}`
        : `${f.name || '文件'}${total > 1 ? '\n长按拖动可调整顺序' : ''}`}
      onClick={() => {
        if (isThumbClickSuppressed()) return;
        if (!f.uploading) openDocPreviewModal(f);
      }}
    >
      <div className="file-thumb-top">
        <span className={`file-thumb-badge kind-${bi.kind}`}>{bi.label}</span>
        <span className="file-thumb-ordinal">{'#' + ordinal}</span>
      </div>
      <div className="file-thumb-name">{f.name}</div>
      <div className="file-thumb-size">{subParts.join(' · ') || '已附加'}</div>
      <div className="media-thumb-actions">
        <button
          type="button"
          className="media-thumb-act"
          title={`在输入框插入 @${f.name}`}
          onClick={(e) => { e.stopPropagation(); insertFileMentionPill(f); }}
        >
          <KimiIcon name="at" fallback="@" />
        </button>
        <button
          type="button"
          className="media-thumb-act del"
          title="移除文件"
          onClick={(e) => { e.stopPropagation(); removeFile(); }}
        >
          <KimiIcon name="trash" fallback="×" />
        </button>
      </div>
    </div>
  );
}

function AttChipsRailView({ entries, gallery, reorderOpts, boxEl }) {
  const total = entries.length;
  return (
    <>
      {entries.map((entry, railIdx) => {
        const key = entry.item.id || `${entry.kind}-${railIdx}`;
        if (entry.kind === 'image') {
          return (
            <MediaThumbCard
              key={key}
              entry={entry}
              railIdx={railIdx}
              total={total}
              boxEl={boxEl}
              gallery={gallery}
              reorderOpts={reorderOpts}
            />
          );
        }
        return (
          <FileThumbCard
            key={key}
            entry={entry}
            railIdx={railIdx}
            total={total}
            boxEl={boxEl}
            reorderOpts={reorderOpts}
          />
        );
      })}
    </>
  );
}

function renderAttChips() {
  const entries = getMergedRailEntries(S.pendingImages, S.pendingFiles);
  syncArraysFromRailEntries(entries, S.pendingImages, S.pendingFiles);
  syncPendingImageOrdinals();
  const box = $('attChips');
  if (!box) return;
  const total = entries.length;
  if (!total) {
    unmountReactHost(box);
    box.hidden = true;
  } else {
    const gallery = S.pendingImages.map((item, i) => ({
      id: item.id,
      ordinal: i + 1,
      label: item.label || `图片 ${i + 1}`,
      name: item.name || `image-${i + 1}.png`,
      size: item.size || estBase64Bytes(item.data),
      src: `data:${item.mimeType};base64,${item.data}`,
    }));
    const reorderOpts = {
      getEntries: () => entries,
      onEntriesReordered: (nextEntries) => {
        syncArraysFromRailEntries(nextEntries, S.pendingImages, S.pendingFiles);
      },
      onOrderChange: () => syncPendingImageOrdinals(),
      onFinish: () => renderAttChips(),
    };
    renderReactHost(
      box,
      <AttChipsRailView entries={entries} gallery={gallery} reorderOpts={reorderOpts} boxEl={box} />,
    );
    box.hidden = false;
  }
  syncSendReady();
  if (!isRestoringDraft) saveDraftNow(currentDraftScope());
}

const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

function isImageLikeFile(file) {
  if (!file) return false;
  const mime = String(file.type || '').toLowerCase();
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return true;
  if (!mime && IMAGE_FILE_EXT_RE.test(String(file.name || ''))) return true;
  return false;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve) => {
    if (!file) { resolve(''); return; }
    try {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    } catch {
      resolve('');
    }
  });
}

function loadImageElement(src, timeoutMs = 6000) {
  return new Promise((resolve) => {
    if (!src) { resolve(null); return; }
    let settled = false;
    const finish = (img) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(img);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const probe = new Image();
    probe.onload = () => finish(probe.naturalWidth > 0 && probe.naturalHeight > 0 ? probe : null);
    probe.onerror = () => finish(null);
    probe.src = src;
  });
}

function verifyDecodableImageUrl(src) {
  return loadImageElement(src, 5000).then(Boolean);
}

function canvasHasTransparency(img, w, h) {
  try {
    const sw = Math.max(1, Math.min(64, w));
    const sh = Math.max(1, Math.min(64, h));
    const c = document.createElement('canvas');
    c.width = sw;
    c.height = sh;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.clearRect(0, 0, sw, sh);
    ctx.drawImage(img, 0, 0, sw, sh);
    const px = ctx.getImageData(0, 0, sw, sh).data;
    for (let i = 3; i < px.length; i += 4) {
      if (px[i] < 250) return true;
    }
  } catch { /* ignore */ }
  return false;
}

function swapImageFileExt(name, mimeType) {
  const extMap = { 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png', 'image/gif': 'gif' };
  const ext = extMap[String(mimeType || '').toLowerCase()];
  const raw = String(name || '').trim();
  if (!ext) return raw || 'image.png';
  if (!raw) return `image.${ext}`;
  if (/\.[a-z0-9]{2,5}$/i.test(raw)) return raw.replace(/\.[a-z0-9]{2,5}$/i, `.${ext}`);
  return `${raw}.${ext}`;
}

async function compressComposerImageData({ data, mimeType, name, size } = {}, opts = {}) {
  const rawData = String(data || '').trim();
  const rawMime = String(mimeType || 'image/png').toLowerCase().split(';')[0].trim() || 'image/png';
  if (!rawData || rawData.length < 16) return null;
  const origBytes = Number(size || 0) || estBase64Bytes(rawData);
  const src = `data:${rawMime};base64,${rawData}`;
  const img = await loadImageElement(src, 6000);
  if (!img) return null;

  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const baseResult = {
    data: rawData,
    mimeType: rawMime,
    name: name || 'image.png',
    size: origBytes,
    originalSize: origBytes,
    width: w,
    height: h,
    compressed: false,
  };

  // 保留 GIF 动图帧，不经过 Canvas 重编码
  if (rawMime === 'image/gif') return baseResult;

  const MAX_EDGE = Math.max(256, Number(opts.maxEdge) || 2048);
  const MAX_PIXELS = MAX_EDGE * MAX_EDGE;
  const MIN_COMPRESS_BYTES = Number.isFinite(Number(opts.minBytes)) ? Math.max(0, Number(opts.minBytes)) : 140 * 1024;
  const TARGET_BYTES = Math.max(64 * 1024, Number(opts.targetBytes) || 900 * 1024);

  let scale = 1;
  const longEdge = Math.max(w, h);
  if (longEdge > MAX_EDGE) scale = Math.min(scale, MAX_EDGE / longEdge);
  if (w * h * scale * scale > MAX_PIXELS) scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (w * h)));
  const tw = Math.max(1, Math.round(w * scale));
  const th = Math.max(1, Math.round(h * scale));

  if (tw === w && th === h && origBytes <= MIN_COMPRESS_BYTES) {
    return baseResult;
  }

  try {
    const canAlpha = rawMime === 'image/png' || rawMime === 'image/webp' || rawMime === 'image/avif';
    const hasAlpha = canAlpha ? canvasHasTransparency(img, w, h) : false;

    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) return baseResult;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (!hasAlpha) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, tw, th);
    } else {
      ctx.clearRect(0, 0, tw, th);
    }
    ctx.drawImage(img, 0, 0, tw, th);

    const encode = (mime, quality) => {
      try {
        const outUrl = quality != null ? canvas.toDataURL(mime, quality) : canvas.toDataURL(mime);
        const comma = outUrl.indexOf(',');
        if (comma < 0) return null;
        const actualMime = (/^data:([^;]+);base64,/.exec(outUrl)?.[1] || mime).toLowerCase();
        if (actualMime !== mime) return null;
        const b64 = outUrl.slice(comma + 1).trim();
        if (!b64 || b64.length < 16) return null;
        return { data: b64, mimeType: actualMime, bytes: estBase64Bytes(b64) };
      } catch {
        return null;
      }
    };

    let best = null;
    if (!hasAlpha) {
      for (const q of [0.86, 0.80, 0.75]) {
        const cand = encode('image/jpeg', q);
        if (!cand) break;
        best = cand;
        if (cand.bytes <= TARGET_BYTES) break;
      }
    } else {
      for (const q of [0.88, 0.82]) {
        const cand = encode('image/webp', q);
        if (!cand) break;
        best = cand;
        if (cand.bytes <= TARGET_BYTES) break;
      }
      if (!best) {
        best = encode('image/png');
      }
    }

    if (best && best.bytes > 0 && (best.bytes < origBytes * 0.92 || (tw < w && best.bytes <= origBytes))) {
      return {
        data: best.data,
        mimeType: best.mimeType,
        name: swapImageFileExt(name || 'image.png', best.mimeType),
        size: best.bytes,
        originalSize: origBytes,
        width: tw,
        height: th,
        compressed: true,
      };
    }
  } catch { /* fallback to original */ }
  return baseResult;
}
window.compressComposerImageData = compressComposerImageData;

async function attachImageDataToComposer(rawImg, opts = {}) {
  if (!rawImg || typeof rawImg !== 'object') return false;
  const processed = await compressComposerImageData({
    data: rawImg.data,
    mimeType: rawImg.mimeType,
    name: rawImg.name,
    size: rawImg.size,
  });
  if (!processed) {
    if (!opts.silent) toast('图片数据不完整，请重新复制');
    return false;
  }
  const ordinal = S.pendingImages.length + 1;
  const item = {
    id: rawImg.id || nextAttId('att'),
    ordinal,
    label: `图片 ${ordinal}`,
    name: processed.name || `image-${ordinal}.png`,
    mimeType: processed.mimeType,
    size: processed.size,
    ...(processed.compressed ? { originalSize: processed.originalSize } : {}),
    data: processed.data,
    ...(rawImg.url && !processed.compressed ? { url: rawImg.url } : {}),
  };
  const inp = $('input');
  if (inp) recordEditorSnap(inp, { pinned: true });
  S.pendingImages.push(item);
  renderAttChips();
  if (Boolean(UI.pasteImageAutoMention) && opts.autoMention !== false) {
    insertImageMentionPill(item);
  } else if (inp) {
    recordEditorSnap(inp, { pinned: true });
  }
  return item;
}
window.attachComposerImageData = attachImageDataToComposer;

async function attachImageFile(file, opts = {}) {
  if (!file || !isImageLikeFile(file)) return false;
  const res = (typeof opts.dataUrl === 'string' && opts.dataUrl)
    ? opts.dataUrl
    : await readFileAsDataUrl(file);
  const comma = res.indexOf(',');
  if (comma < 0) {
    toast('图片读取失败，请重新复制或选择');
    return false;
  }
  const data = res.slice(comma + 1).trim();
  const mimeFromDataUrl = /^data:([^;]+);base64,/.exec(res)?.[1] || '';
  const mimeType = (file.type && file.type.startsWith('image/')) ? file.type : (mimeFromDataUrl || 'image/png');
  if (!data || data.length < 16) {
    toast('剪贴板图片已失效，请重新复制');
    return false;
  }
  const added = await attachImageDataToComposer({
    name: file.name || `image-${S.pendingImages.length + 1}.png`,
    mimeType,
    size: file.size || estBase64Bytes(data),
    data,
  });
  return Boolean(added);
}

async function uploadAttachmentToServer(file) {
  const res = await fetch('/api/attachments/upload', {
    method: 'POST',
    headers: {
      'x-file-name': encodeURIComponent(file.name || 'file'),
      'x-file-mime': file.type || 'application/octet-stream',
      'content-type': 'application/octet-stream',
    },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok || !data.attachment) {
    throw new Error(data.error || `上传失败 (${res.status})`);
  }
  return data.attachment;
}

async function attachAnyFile(file, opts = {}) {
  if (!file) return false;
  const targetFile = (opts && opts.bufferedFile instanceof File) ? opts.bufferedFile : file;
  const name = targetFile.name || file.name || `file-${S.pendingFiles.length + 1}`;
  const expectedSize = Number(opts?.expectedSize || file.size || 0);
  if (targetFile.size > 200 * 1024 * 1024) {
    toast(`文件「${name}」超过 200MB 上限`);
    return false;
  }
  if (isImageLikeFile(targetFile) && targetFile.size <= 20 * 1024 * 1024) {
    return attachImageFile(targetFile, opts);
  }
  if (expectedSize > 0 && targetFile.size === 0) {
    toast(`文件「${name}」内容为空`);
    return false;
  }
  const bi = fileBadgeInfo({ name });
  const item = {
    id: nextAttId('file'),
    name,
    size: targetFile.size || 0,
    mimeType: targetFile.type || 'application/octet-stream',
    kind: bi.kind,
    content: '',
    uploading: true,
  };
  const inp = $('input');
  if (inp) recordEditorSnap(inp, { pinned: true });
  S.pendingFiles.push(item);
  renderAttChips();

  try {
    const uploaded = await uploadAttachmentToServer(targetFile);
    Object.assign(item, {
      id: uploaded.id || item.id,
      name: uploaded.name || item.name,
      size: uploaded.size ?? item.size,
      mimeType: uploaded.mimeType || item.mimeType,
      kind: uploaded.kind || item.kind,
      savedPath: uploaded.savedPath || '',
      url: uploaded.url || '',
      content: uploaded.content || '',
      archiveEntries: uploaded.archiveEntries || undefined,
      archiveTotal: uploaded.archiveTotal || undefined,
      uploading: false,
    });
    renderAttChips();
    if (Boolean(UI.pasteImageAutoMention) && opts.autoMention !== false) {
      insertFileMentionPill(item);
    } else if (inp) {
      recordEditorSnap(inp, { pinned: true });
    }
    return true;
  } catch (err) {
    // Fallback to text reading for small plain text files if upload endpoint unavailable
    if (targetFile.size <= 250 * 1024 && bi.kind !== 'archive' && bi.kind !== 'pdf' && bi.kind !== 'audio' && bi.kind !== 'video') {
      try {
        const txt = await targetFile.text();
        if (!txt.includes('\u0000')) {
          item.content = txt.slice(0, 200000);
          item.uploading = false;
          renderAttChips();
          if (inp) recordEditorSnap(inp, { pinned: true });
          return true;
        }
      } catch { /* ignore */ }
    }
    const idx = S.pendingFiles.indexOf(item);
    if (idx >= 0) S.pendingFiles.splice(idx, 1);
    renderAttChips();
    toast(`附加「${name}」失败：${err?.message || '上传出错'}`);
    return false;
  }
}

async function attachServerClipboardItem(it) {
  if (!it) return false;
  if (it.isImage && typeof it.data === 'string' && it.data.trim().length >= 16) {
    const added = await attachImageDataToComposer({
      id: it.id,
      name: it.name || `image-${S.pendingImages.length + 1}.png`,
      mimeType: it.mimeType || 'image/png',
      size: it.size || estBase64Bytes(it.data),
      data: it.data,
      url: it.url || '',
    });
    return Boolean(added);
  }
  const item = {
    id: it.id || (nextAttId('file')),
    name: it.name || 'file',
    size: Number(it.size || 0),
    mimeType: it.mimeType || 'application/octet-stream',
    kind: it.kind || fileBadgeInfo(it).kind,
    savedPath: it.savedPath || '',
    sourcePath: it.sourcePath || '',
    url: it.url || '',
    content: it.content || '',
    archiveEntries: it.archiveEntries || undefined,
    archiveTotal: it.archiveTotal || undefined,
    uploading: false,
  };
  const inp = $('input');
  if (inp) recordEditorSnap(inp, { pinned: true });
  S.pendingFiles.push(item);
  renderAttChips();
  if (Boolean(UI.pasteImageAutoMention)) insertFileMentionPill(item);
  else if (inp) recordEditorSnap(inp, { pinned: true });
  return true;
}

async function fetchWindowsClipboardFiles(fallbackPaths = []) {
  try {
    const host = String(location.hostname || '').toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return [];
    const payload = Array.isArray(fallbackPaths) && fallbackPaths.length ? { paths: fallbackPaths } : {};
    const r = await api('/api/clipboard/files', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (Array.isArray(r?.warnings) && r.warnings.length) {
      toast(r.warnings[0]);
    }
    return Array.isArray(r?.files) ? r.files : [];
  } catch {
    return [];
  }
}

const {
  copyComposerRichContent,
  applyComposerCutSelection,
  handleComposerSelectionCopy,
  handleComposerSelectionCut,
  hasInlineComposerImages,
  pasteInlineImagesFromHtml,
} = createComposerClipboardHelpers({
  renderAttChips,
  readFileAsDataUrl,
  compressComposerImageData,
  attachImageDataToComposer,
  uploadAttachmentToServer,
});

export {
  resolvePillMediaContext, resolvePillFileContext,
  ensurePendingRailOrders, getMergedRailEntries, syncArraysFromRailEntries,
  renderAttChips, isImageLikeFile, readFileAsDataUrl, compressComposerImageData,
  attachImageDataToComposer, attachImageFile, uploadAttachmentToServer,
  attachAnyFile, attachServerClipboardItem, fetchWindowsClipboardFiles,
  copyComposerRichContent, applyComposerCutSelection,
  handleComposerSelectionCopy, handleComposerSelectionCut,
  hasInlineComposerImages, pasteInlineImagesFromHtml,
};
