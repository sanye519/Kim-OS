'use strict';

import { $, S } from '../engine/core.js';
import { makeAttachmentPill, renderRichUserText } from '../features/turn-render.jsx';

/* ── image & file attachments + rich @mention pills + preview/lightbox (Kimi Code 1:1) ── */
let attSeq = 0;
function nextAttId(prefix = 'att') {
  const nonce = nextAttId._nonce || (nextAttId._nonce = Math.random().toString(36).slice(2, 6));
  return `${prefix}-${nonce}-${++attSeq}`;
}

function fmtFileBytes(n) {
  return window.AgyCore.fmt.bytes(n);
}

function estBase64Bytes(b64) {
  const s = String(b64 || '');
  return Math.max(0, Math.floor((s.length * 3) / 4));
}

function pillTokenText(pill) {
  return '@' + (pill?.dataset?.attLabel || pill?.dataset?.attName || 'image');
}

function isSentinelBr(node, parent) {
  if (!node || node.nodeName !== 'BR') return false;
  if (node.dataset?.sentinel === '1') return true;
  return node === parent.lastChild && !node.previousSibling;
}

function syncEditorTrailingSentinel(editor) {
  if (!editor) return;
  editor.querySelectorAll('br[data-sentinel="1"]').forEach((br) => {
    if (br.parentNode !== editor || br !== editor.lastChild) br.remove();
  });
  // Clean trailing empty text nodes (e.g. left behind when Range.insertNode splits a Text node at its end)
  const sel = window.getSelection();
  const activeRange = (sel && sel.rangeCount > 0) ? sel.getRangeAt(0) : null;
  let last = editor.lastChild;
  while (last && last.nodeType === 3 && !last.nodeValue) {
    const toRm = last;
    last = last.previousSibling;
    const caretInside = activeRange && (activeRange.startContainer === toRm || activeRange.endContainer === toRm);
    if (caretInside) break;
    toRm.remove();
  }
  if (!last) return;
  const isTrailingSentinel = last.nodeName === 'BR' && last.dataset?.sentinel === '1';
  let prev = isTrailingSentinel ? last.previousSibling : last;
  while (prev && prev.nodeType === 3 && !prev.nodeValue) {
    const toRm = prev;
    prev = prev.previousSibling;
    const caretInside = activeRange && (activeRange.startContainer === toRm || activeRange.endContainer === toRm);
    if (!caretInside) toRm.remove();
  }
  const nodeEndsWithNewline = (n) => {
    if (!n) return false;
    if (n.nodeType === 3) return Boolean(n.nodeValue && n.nodeValue.endsWith('\n'));
    if (n.nodeName === 'BR') return true;
    if (n.nodeType === 1 && (n.nodeName === 'DIV' || n.nodeName === 'P')) {
      let c = n.lastChild;
      while (c && c.nodeType === 3 && !c.nodeValue) c = c.previousSibling;
      return nodeEndsWithNewline(c);
    }
    return false;
  };
  const endsWithNewline = nodeEndsWithNewline(prev);
  if (endsWithNewline && !isTrailingSentinel) {
    const br = document.createElement('br');
    br.dataset.sentinel = '1';
    editor.appendChild(br);
  } else if (!endsWithNewline && isTrailingSentinel) {
    last.remove();
  }
}

function isCaretAtEditorEnd(editor) {
  const r = getSelectionRangeIn(editor);
  if (!r || !r.collapsed) return false;
  const totalLen = serializeEditorValue(editor).length;
  const caretPos = measureEditorPointOffset(editor, r.endContainer, r.endOffset);
  return caretPos >= totalLen;
}

function ensureEditorCaretVisible(editor) {
  if (!editor) return;
  const maxScroll = editor.scrollHeight - editor.clientHeight;
  if (maxScroll <= 1) return;
  const r = getSelectionRangeIn(editor);
  if (!r) return;
  if (isCaretAtEditorEnd(editor)) {
    editor.scrollTop = maxScroll;
    return;
  }
  const cr = r.cloneRange();
  cr.collapse(false);
  let rect = cr.getClientRects?.()[0] || cr.getBoundingClientRect();
  if (!rect || rect.height === 0 || (rect.top === 0 && rect.bottom === 0)) {
    // Measure without mutating DOM so active IME composition is never aborted
    const endNode = r.endContainer;
    const endOff = r.endOffset;
    if (endNode.nodeType === 3 && endOff > 0) {
      const mr = document.createRange();
      mr.setStart(endNode, endOff - 1);
      mr.setEnd(endNode, endOff);
      rect = mr.getClientRects?.()[0] || mr.getBoundingClientRect();
    } else if (endNode === editor && endOff > 0) {
      const prevEl = editor.childNodes[endOff - 1];
      if (prevEl?.nodeType === 1) rect = prevEl.getBoundingClientRect();
      else if (prevEl?.nodeType === 3 && (prevEl.nodeValue || '').length > 0) {
        const mr = document.createRange();
        const len = prevEl.nodeValue.length;
        mr.setStart(prevEl, len - 1);
        mr.setEnd(prevEl, len);
        rect = mr.getClientRects?.()[0] || mr.getBoundingClientRect();
      }
    }
  }
  if (!rect || (rect.top === 0 && rect.bottom === 0)) return;
  const edRect = editor.getBoundingClientRect();
  const pad = 10;
  if (rect.bottom > edRect.bottom - 4) {
    editor.scrollTop += (rect.bottom - edRect.bottom + pad);
  } else if (rect.top < edRect.top + 4) {
    editor.scrollTop -= (edRect.top - rect.top + pad);
  }
}

function syncEditorHeightAndScroll(editor) {
  if (!editor) return;
  const prevScroll = editor.scrollTop;
  const curH = editor.clientHeight;
  const needShrinkOrGrow = curH < 210 || editor.scrollHeight <= 210;
  if (needShrinkOrGrow) {
    editor.style.height = 'auto';
    const nextH = Math.min(editor.scrollHeight, 210);
    editor.style.height = nextH + 'px';
    editor.style.overflowY = editor.scrollHeight > 210 ? 'auto' : 'hidden';
    editor.scrollTop = prevScroll;
  } else {
    editor.style.height = '210px';
    editor.style.overflowY = 'auto';
  }
  ensureEditorCaretVisible(editor);
}

function serializeEditorNode(node, parent) {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue || '';
  if (node.nodeType !== 1) return '';
  if (node.classList?.contains('attachment-pill')) return pillTokenText(node);
  if (node.nodeName === 'BR') return isSentinelBr(node, parent) ? '' : '\n';
  let out = '';
  const isBlock = node.nodeName === 'DIV' || node.nodeName === 'P';
  if (isBlock && node.previousSibling) out += '\n';
  for (const ch of node.childNodes) out += serializeEditorNode(ch, node);
  return out;
}

function serializeEditorValue(editor) {
  if (!editor) return '';
  let out = '';
  for (const ch of editor.childNodes) out += serializeEditorNode(ch, editor);
  return out;
}

function cleanupEmptyEditor(editor) {
  if (!editor) return;
  if (!editor.querySelector('.attachment-pill') && !serializeEditorValue(editor)) {
    if (editor.childNodes.length) editor.innerHTML = '';
  }
}

function getSelectionRangeIn(editor) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const r = sel.getRangeAt(0);
  if (!editor.contains(r.startContainer) || !editor.contains(r.endContainer)) return null;
  return r;
}

function saveEditorSelection(editor) {
  if (!editor) return null;
  const r = getSelectionRangeIn(editor);
  if (!r) return null;
  const start = measureEditorPointOffset(editor, r.startContainer, r.startOffset);
  const end = measureEditorPointOffset(editor, r.endContainer, r.endOffset);
  editor._savedSelection = { start, end };
  return editor._savedSelection;
}

function getSavedSelectionRangeIn(editor) {
  if (!editor || !editor._savedSelection) return null;
  const totalLen = serializeEditorValue(editor).length;
  const start = Math.max(0, Math.min(totalLen, Number(editor._savedSelection.start) || 0));
  const end = Math.max(start, Math.min(totalLen, Number(editor._savedSelection.end) || start));
  const a = resolveEditorCharOffset(editor, start);
  const b = resolveEditorCharOffset(editor, end);
  if (!a || !b) return null;
  const range = document.createRange();
  try {
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    return range;
  } catch {
    return null;
  }
}

function measureEditorPointOffset(editor, targetNode, targetOffset) {
  let off = 0;
  let found = false;
  const walk = (parent) => {
    if (found) return;
    if (parent === targetNode) {
      const lim = Math.min(targetOffset, parent.childNodes.length);
      for (let i = 0; i < lim; i++) off += serializeEditorNode(parent.childNodes[i], parent).length;
      found = true;
      return;
    }
    for (const ch of parent.childNodes) {
      if (found) return;
      if (ch === targetNode) {
        if (ch.nodeType === 3) {
          off += Math.min(targetOffset, (ch.nodeValue || '').length);
        } else {
          const lim = Math.min(targetOffset, ch.childNodes.length);
          for (let i = 0; i < lim; i++) off += serializeEditorNode(ch.childNodes[i], ch).length;
        }
        found = true;
        return;
      }
      if (ch.nodeType === 1 && ch.contains(targetNode)) {
        if (ch.classList?.contains('attachment-pill')) {
          off += pillTokenText(ch).length;
          found = true;
          return;
        }
        walk(ch);
        return;
      }
      off += serializeEditorNode(ch, parent).length;
    }
  };
  walk(editor);
  return off;
}

function resolveEditorCharOffset(editor, charOffset) {
  const target = Math.max(0, Number(charOffset) || 0);
  let pos = 0;
  const walk = (parent) => {
    const kids = [...parent.childNodes];
    for (let i = 0; i < kids.length; i++) {
      const ch = kids[i];
      if (ch.nodeType === 3) {
        const len = (ch.nodeValue || '').length;
        if (target <= pos + len) return { node: ch, offset: target - pos };
        pos += len;
      } else if (ch.nodeType === 1) {
        if (ch.classList?.contains('attachment-pill')) {
          const len = pillTokenText(ch).length;
          if (target <= pos) return { node: parent, offset: i };
          if (target <= pos + len) return { node: parent, offset: i + 1 };
          pos += len;
        } else if (ch.nodeName === 'BR') {
          const len = isSentinelBr(ch, parent) ? 0 : 1;
          if (target <= pos) return { node: parent, offset: i };
          if (target <= pos + len) return { node: parent, offset: i + 1 };
          pos += len;
        } else {
          const isBlock = ch.nodeName === 'DIV' || ch.nodeName === 'P';
          if (isBlock && ch.previousSibling) {
            if (target <= pos) return { node: parent, offset: i };
            pos += 1;
          }
          const inner = walk(ch);
          if (inner) return inner;
        }
      }
    }
    return null;
  };
  return walk(editor) || { node: editor, offset: editor.childNodes.length };
}

function computeEditorSnapSig(editor) {
  let sig = editor ? editor.innerHTML : '';
  if (editor?.id === 'input') {
    const imgs = Array.isArray(S.pendingImages) ? S.pendingImages : [];
    const files = Array.isArray(S.pendingFiles) ? S.pendingFiles : [];
    if (imgs.length || files.length) {
      const imgKey = imgs.map((im) => `${im?.id || ''}:${im?.name || ''}:${im?.size || 0}`).join(',');
      const fileKey = files.map((f) => `${f?.id || ''}:${f?.name || ''}:${f?.size || 0}:${f?.uploading ? 'u' : ''}`).join(',');
      sig += `\u0000I:${imgKey}\u0000F:${fileKey}`;
    }
  }
  return sig;
}

function captureEditorSnap(editor, pinned = false) {
  let selStart = 0;
  let selEnd = 0;
  try {
    selStart = editor.selectionStart ?? 0;
    selEnd = editor.selectionEnd ?? selStart;
  } catch { /* ignore */ }
  const nodes = [...editor.childNodes].map((n) => n.cloneNode(true));
  const snap = {
    nodes,
    selStart,
    selEnd,
    sig: computeEditorSnapSig(editor),
    pinned: Boolean(pinned),
    ts: Date.now(),
  };
  if (editor.id === 'input') {
    snap.pendingImages = S.pendingImages.slice();
    snap.pendingFiles = S.pendingFiles.slice();
  }
  return snap;
}

function resetEditorUndo(editor) {
  if (!editor) return;
  editor._undo = {
    stack: [captureEditorSnap(editor, true)],
    index: 0,
    restoring: false,
    skipNextInputRecord: false,
  };
}

function recordEditorSnap(editor, opts = {}) {
  if (!editor) return;
  if (!editor._undo) {
    resetEditorUndo(editor);
    return;
  }
  const u = editor._undo;
  if (u.restoring) return;
  const pinned = Boolean(opts.pinned);
  const coalesceTyping = Boolean(opts.coalesceTyping);
  if (u.index < u.stack.length - 1) u.stack.length = u.index + 1;
  const snap = captureEditorSnap(editor, pinned);
  const top = u.stack[u.index];
  if (top && top.sig === snap.sig) return;
  const shouldBreakCoalesce = Boolean(opts.breakCoalesce);
  if (coalesceTyping && !shouldBreakCoalesce && top && !top.pinned && (snap.ts - top.ts) < 600) {
    u.stack[u.index] = snap;
    return;
  }
  u.stack.push(snap);
  if (u.stack.length > 80) u.stack.shift();
  u.index = u.stack.length - 1;
}

function performEditorUndo(editor, isRedo = false) {
  const u = editor?._undo;
  if (!u || u.restoring) return false;
  if (!isRedo) {
    const curSig = computeEditorSnapSig(editor);
    const top = u.stack[u.index];
    if (!top || top.sig !== curSig) {
      recordEditorSnap(editor, { pinned: true });
    }
  }
  const nextIdx = isRedo ? u.index + 1 : u.index - 1;
  if (nextIdx < 0 || nextIdx >= u.stack.length) return false;
  const snap = u.stack[nextIdx];
  u.index = nextIdx;
  u.restoring = true;
  try {
    editor.replaceChildren(...snap.nodes.map((n) => n.cloneNode(true)));
    if (editor.id === 'input') {
      let attChanged = false;
      if (Array.isArray(snap.pendingImages)) {
        const cur = S.pendingImages;
        if (cur.length !== snap.pendingImages.length || !cur.every((it, i) => it === snap.pendingImages[i])) {
          S.pendingImages = snap.pendingImages.slice();
          attChanged = true;
        }
      }
      if (Array.isArray(snap.pendingFiles)) {
        const cur = S.pendingFiles;
        if (cur.length !== snap.pendingFiles.length || !cur.every((it, i) => it === snap.pendingFiles[i])) {
          S.pendingFiles = snap.pendingFiles.slice();
          attChanged = true;
        }
      }
      if (attChanged) renderAttChips();
    }
    editor.focus();
    editor.setSelectionRange(snap.selStart, snap.selEnd);
    hideSlash();
    editor.dispatchEvent(new Event('input'));
  } finally {
    u.restoring = false;
  }
  requestAnimationFrame(() => ensureEditorCaretVisible(editor));
  return true;
}


function setEditorDomValue(editor, val) {
  const str = String(val ?? '');
  editor.innerHTML = '';
  if (str) {
    const images = S.pendingImages.map((im, idx) => ({
      ...im,
      ordinal: im.ordinal || (idx + 1),
      label: im.label || `图片 ${idx + 1}`,
      src: `data:${im.mimeType};base64,${im.data}`,
    }));
    renderRichUserText(editor, str, images);
    editor.querySelectorAll('.attachment-pill').forEach((p) => { p.dataset.attState = '待发送'; });
  }
  if (!editor._undo?.restoring) {
    if (isRestoringDraft || !str) resetEditorUndo(editor);
    else recordEditorSnap(editor, { pinned: true });
  }
  if (editor.id === 'input') {
    $('composer')?.classList.toggle('has-content', Boolean(str.trim() || S.pendingImages.length || S.pendingFiles.length || S.pendingQuote));
  }
}

function initComposerEditor(editor) {
  if (!editor || editor._shimReady) return;
  editor._shimReady = true;
  Object.defineProperty(editor, 'value', {
    configurable: true,
    get() { return serializeEditorValue(editor); },
    set(v) {
      editor._savedSelection = null;
      setEditorDomValue(editor, v);
    },
  });
  Object.defineProperty(editor, 'placeholder', {
    configurable: true,
    get() { return editor.dataset.placeholder || ''; },
    set(v) { editor.dataset.placeholder = String(v || ''); },
  });
  Object.defineProperty(editor, 'selectionStart', {
    configurable: true,
    get() {
      const r = getSelectionRangeIn(editor);
      if (!r) return serializeEditorValue(editor).length;
      return measureEditorPointOffset(editor, r.startContainer, r.startOffset);
    },
  });
  Object.defineProperty(editor, 'selectionEnd', {
    configurable: true,
    get() {
      const r = getSelectionRangeIn(editor);
      if (!r) return serializeEditorValue(editor).length;
      return measureEditorPointOffset(editor, r.endContainer, r.endOffset);
    },
  });
  editor.setSelectionRange = (start, end) => {
    const a = resolveEditorCharOffset(editor, start);
    const b = resolveEditorCharOffset(editor, end ?? start);
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    sel.removeAllRanges();
    sel.addRange(range);
    saveEditorSelection(editor);
  };
  resetEditorUndo(editor);
  if (editor.id === 'input' && !editor._srefBound) {
    editor._srefBound = true;
    const rememberCaret = () => saveEditorSelection(editor);
    editor.addEventListener('input', rememberCaret);
    editor.addEventListener('keyup', rememberCaret);
    editor.addEventListener('mouseup', rememberCaret);
    editor.addEventListener('focus', rememberCaret);
    editor.addEventListener('copy', handleComposerSelectionCopy);
    editor.addEventListener('cut', handleComposerSelectionCut);
    editor.addEventListener('paste', () => setTimeout(rememberCaret, 0));
    document.addEventListener('selectionchange', () => {
      if (document.activeElement === editor) rememberCaret();
    });
  }
}

function insertNodesInEditor(nodes, rangeToReplace) {
  const editor = $('input');
  if (!editor) return;
  recordEditorSnap(editor, { pinned: true });
  // Capture live or previously saved caret BEFORE editor.focus(), because focusing an unfocused
  // contenteditable resets the browser caret to offset 0 (the beginning).
  const isAlreadyFocused = document.activeElement === editor;
  let r = rangeToReplace
    || (isAlreadyFocused ? getSelectionRangeIn(editor) : null)
    || getSavedSelectionRangeIn(editor)
    || getSelectionRangeIn(editor);
  editor.focus();
  const sel = window.getSelection();
  if (!r) {
    r = document.createRange();
    r.selectNodeContents(editor);
    r.collapse(false);
  }
  const sentinel = editor.querySelector('br[data-sentinel="1"]');
  if (sentinel && sentinel.parentNode === editor && r.collapsed && r.startContainer === editor) {
    const sIdx = [...editor.childNodes].indexOf(sentinel);
    if (sIdx >= 0 && r.startOffset > sIdx) {
      r = r.cloneRange();
      r.setStart(editor, sIdx);
      r.collapse(true);
    }
  }
  r.deleteContents();
  let lastInserted = null;
  for (const n of nodes) {
    r.insertNode(n);
    r.setStartAfter(n);
    r.collapse(true);
    lastInserted = n;
  }
  // Remove empty split-remnant text nodes adjacent to lastInserted so trailing-newline detection always sees '\n' immediately
  if (lastInserted && lastInserted.parentNode) {
    let nextSib = lastInserted.nextSibling;
    while (nextSib && nextSib.nodeType === 3 && !nextSib.nodeValue) {
      const rm = nextSib;
      nextSib = nextSib.nextSibling;
      rm.remove();
    }
    let prevSib = lastInserted.previousSibling;
    while (prevSib && prevSib.nodeType === 3 && !prevSib.nodeValue) {
      const rm = prevSib;
      prevSib = prevSib.previousSibling;
      rm.remove();
    }
  }
  cleanupEmptyEditor(editor);
  syncEditorTrailingSentinel(editor);
  if (sel && lastInserted && lastInserted.isConnected) {
    const nr = document.createRange();
    nr.setStartAfter(lastInserted);
    nr.collapse(true);
    sel.removeAllRanges();
    sel.addRange(nr);
    saveEditorSelection(editor);
  }
  recordEditorSnap(editor, { pinned: true });
  if (editor._undo) editor._undo.skipNextInputRecord = true;
  editor.dispatchEvent(new Event('input'));
  requestAnimationFrame(() => ensureEditorCaretVisible(editor));
}

function getAdjacentAttachmentPill(editor, dir) {
  const r = getSelectionRangeIn(editor);
  if (!r || !r.collapsed) return null;
  const { startContainer: node, startOffset: off } = r;
  const direct = node.nodeType === 1 ? node.closest?.('.attachment-pill') : node.parentElement?.closest?.('.attachment-pill');
  if (direct && editor.contains(direct)) return direct;

  if (dir === 'back') {
    let prev = null;
    if (node.nodeType === 3) {
      if (off > 0) return null;
      prev = node.previousSibling;
    } else if (node === editor && off > 0) {
      prev = editor.childNodes[off - 1];
    }
    while (prev && prev.nodeType === 3 && !prev.nodeValue) prev = prev.previousSibling;
    return prev?.nodeType === 1 && prev.classList?.contains('attachment-pill') ? prev : null;
  }

  let next = null;
  if (node.nodeType === 3) {
    if (off < (node.nodeValue || '').length) return null;
    next = node.nextSibling;
  } else if (node === editor && off < editor.childNodes.length) {
    next = editor.childNodes[off];
  }
  while (next && next.nodeType === 3 && !next.nodeValue) next = next.nextSibling;
  return next?.nodeType === 1 && next.classList?.contains('attachment-pill') ? next : null;
}

function handleAtomicPillDelete(e) {
  if (e.key !== 'Backspace' && e.key !== 'Delete') return false;
  const editor = $('input');
  if (!editor) return false;
  const pill = getAdjacentAttachmentPill(editor, e.key === 'Backspace' ? 'back' : 'forward');
  if (!pill) return false;
  e.preventDefault();
  recordEditorSnap(editor, { pinned: true });
  const attId = String(pill.dataset.attId || '');
  const attKind = String(pill.dataset.attKind || '');
  const parent = pill.parentNode;
  const idx = [...parent.childNodes].indexOf(pill);
  pill.remove();
  if (attId && !editor.querySelector(`.attachment-pill[data-att-id="${CSS.escape(attId)}"]`)) {
    if (attKind === 'image' || S.pendingImages.some((im) => String(im.id) === attId)) {
      S.pendingImages = S.pendingImages.filter((im) => String(im.id) !== attId);
      renderAttChips();
    } else if (S.pendingFiles.some((f) => String(f.id) === attId)) {
      S.pendingFiles = S.pendingFiles.filter((f) => String(f.id) !== attId);
      renderAttChips();
    }
  }
  const sel = window.getSelection();
  if (sel && parent) {
    const r = document.createRange();
    r.setStart(parent, Math.min(idx, parent.childNodes.length));
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  }
  cleanupEmptyEditor(editor);
  recordEditorSnap(editor, { pinned: true });
  if (editor._undo) editor._undo.skipNextInputRecord = true;
  editor.dispatchEvent(new Event('input'));
  return true;
}

function syncPendingImageOrdinals() {
  const inp = $('input');
  S.pendingImages.forEach((im, idx) => {
    im.ordinal = idx + 1;
    im.label = `图片 ${im.ordinal}`;
    const src = `data:${im.mimeType};base64,${im.data}`;
    if (inp) {
      inp.querySelectorAll(`.attachment-pill[data-att-id="${im.id}"]`).forEach((pill) => {
        pill.dataset.attOrdinal = String(im.ordinal);
        pill.dataset.attLabel = im.label;
        pill.dataset.attName = im.name || `image-${im.ordinal}.png`;
        if (im.size) pill.dataset.attSize = String(im.size);
        pill.dataset.attSrc = src;
        const nm = pill.querySelector('.attachment-pill-name');
        if (nm) nm.textContent = im.label;
      });
    }
  });
}

function insertImageMentionPill(im) {
  if (!im) return;
  const inp = $('input');
  const cur = inp ? inp.value : '';
  const needSpaceBefore = cur && !/[\s\n]$/.test(cur) && !getSelectionRangeIn(inp);
  const pill = makeAttachmentPill({
    ...im,
    src: `data:${im.mimeType};base64,${im.data}`,
  }, { kind: 'image', state: '待发送' });
  const nodes = [];
  if (needSpaceBefore) nodes.push(document.createTextNode(' '));
  nodes.push(pill, document.createTextNode(' '));
  insertNodesInEditor(nodes);
}

function insertFileMentionPill(f) {
  if (!f) return;
  const inp = $('input');
  const cur = inp ? inp.value : '';
  const needSpaceBefore = cur && !/[\s\n]$/.test(cur) && !getSelectionRangeIn(inp);
  const pill = makeAttachmentPill({
    id: f.id,
    label: f.name,
    name: f.name,
    size: f.size,
  }, { kind: 'file', state: '待发送' });
  const nodes = [];
  if (needSpaceBefore) nodes.push(document.createTextNode(' '));
  nodes.push(pill, document.createTextNode(' '));
  insertNodesInEditor(nodes);
}

function insertSubagentMentionPill(info) {
  if (!info || !info.id) return;
  const inp = $('input');
  if (!inp) return;
  const cur = inp.value || '';
  const needSpaceBefore = cur && !/[\s\n]$/.test(cur) && !getSelectionRangeIn(inp);
  const label = `子代理「${info.label || info.id}」`;
  const pill = makeAttachmentPill({
    id: info.id,
    label,
    name: label,
  }, { kind: 'file', state: '子代理引用' });
  const nodes = [];
  if (needSpaceBefore) nodes.push(document.createTextNode(' '));
  nodes.push(pill, document.createTextNode(' '));
  insertNodesInEditor(nodes);
}

function getAttSeq() { return attSeq; }
function setAttSeq(v) { attSeq = v; }

export {
  getAttSeq, setAttSeq, nextAttId, fmtFileBytes, estBase64Bytes, pillTokenText, isSentinelBr,
  syncEditorTrailingSentinel, isCaretAtEditorEnd, ensureEditorCaretVisible, syncEditorHeightAndScroll,
  serializeEditorNode, serializeEditorValue, cleanupEmptyEditor,
  getSelectionRangeIn, saveEditorSelection, getSavedSelectionRangeIn,
  measureEditorPointOffset, resolveEditorCharOffset,
  captureEditorSnap, resetEditorUndo, recordEditorSnap, performEditorUndo,
  setEditorDomValue, initComposerEditor, insertNodesInEditor,
  getAdjacentAttachmentPill, handleAtomicPillDelete,
  syncPendingImageOrdinals, insertImageMentionPill, insertFileMentionPill, insertSubagentMentionPill,
};
