import { $, S, api } from '../engine/core.js';
import {
  nextAttId, estBase64Bytes, pillTokenText, isSentinelBr,
  syncEditorTrailingSentinel, syncEditorHeightAndScroll,
  serializeEditorValue, cleanupEmptyEditor, getSelectionRangeIn,
  measureEditorPointOffset, recordEditorSnap, insertNodesInEditor,
  syncPendingImageOrdinals,
} from '../engine/composer-editor.js';
import { fileBadgeInfo, makeAttachmentPill } from './turn-render.jsx';

export function createComposerClipboardHelpers({
  renderAttChips,
  readFileAsDataUrl,
  compressComposerImageData,
  attachImageDataToComposer,
  uploadAttachmentToServer,
}) {
  function getComposerInlineImages() {
    const list = Array.isArray(S.pendingImages) ? S.pendingImages : [];
    const byId = new Map(list.map((im, idx) => [String(im.id || ''), { ...im, ordinal: im.ordinal || (idx + 1) }]));
    const editor = $('input');
    const used = new Set();
    const ordered = [];
    if (editor) {
      editor.querySelectorAll('.attachment-pill[data-att-id]').forEach((pill) => {
        const id = String(pill.dataset.attId || '');
        const hit = byId.get(id);
        if (hit && !used.has(id)) { used.add(id); ordered.push(hit); }
      });
    }
    list.forEach((im, idx) => {
      const id = String(im.id || '');
      if (!used.has(id)) ordered.push({ ...im, ordinal: im.ordinal || (idx + 1) });
    });
    return ordered;
  }

  function getComposerInlineFiles() {
    const list = Array.isArray(S.pendingFiles) ? S.pendingFiles : [];
    const byId = new Map(list.map((f) => [String(f.id || ''), f]));
    const editor = $('input');
    const used = new Set();
    const ordered = [];
    if (editor) {
      editor.querySelectorAll('.attachment-pill[data-att-id]').forEach((pill) => {
        const id = String(pill.dataset.attId || '');
        const hit = byId.get(id);
        if (hit && !used.has(id)) { used.add(id); ordered.push(hit); }
      });
    }
    list.forEach((f) => {
      const id = String(f.id || '');
      if (!used.has(id)) ordered.push(f);
    });
    return ordered;
  }

  function escapeComposerHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function resolveComposerImageDataUrl(im) {
    if (im?.data) return `data:${im.mimeType || 'image/png'};base64,${im.data}`;
    const src = im?.url || im?.src || '';
    if (!src) return '';
    if (/^data:image\//i.test(src)) return src;
    if (src.startsWith('/api/') || (typeof location !== 'undefined' && src.startsWith(location.origin + '/api/'))) {
      try {
        const res = await fetch(src);
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 0 && blob.size <= 20 * 1024 * 1024 && blob.type.startsWith('image/')) {
            return await readFileAsDataUrl(blob);
          }
        }
      } catch { /* fall back to raw src */ }
    }
    return src;
  }

  function isNodeSelectedInRange(node, range) {
    if (!range || !node) return false;
    const nr = node.ownerDocument.createRange();
    if (node.nodeType === 1) nr.selectNode(node);
    else nr.selectNodeContents(node);
    return nr.compareBoundaryPoints(Range.END_TO_START, range) < 0
      && nr.compareBoundaryPoints(Range.START_TO_END, range) > 0;
  }

  function isEditorRangeFullSelection(editor, range) {
    if (!editor || !range) return false;
    const start = measureEditorPointOffset(editor, range.startContainer, range.startOffset);
    const end = measureEditorPointOffset(editor, range.endContainer, range.endOffset);
    return start === 0 && end >= serializeEditorValue(editor).length;
  }

  function getComposerRichCopyPayload(imageSrcById = null, range = null, opts = {}) {
    const editor = $('input');
    const imgById = new Map((S.pendingImages || []).map((im, idx) => [String(im.id || ''), { ...im, ordinal: im.ordinal || (idx + 1) }]));
    const fileById = new Map((S.pendingFiles || []).map((f) => [String(f.id || ''), f]));
    const images = getComposerInlineImages();
    const files = getComposerInlineFiles();
    const resolveSrc = (im, pill) => {
      const key = String(im?.id || '');
      if (imageSrcById && key && imageSrcById.has(key)) return imageSrcById.get(key);
      return im?.data ? `data:${im.mimeType || 'image/png'};base64,${im.data}` : (im?.url || pill?.dataset?.attSrc || '');
    };
    const isFullSelection = !range || (opts.fullSelection ?? isEditorRangeFullSelection(editor, range));
    let imgIdx = 0;
    const usedImages = [];
    const usedImgIds = new Set();
    const usedFiles = [];
    const usedFileIds = new Set();
    const walk = (node, out) => {
      if (!node) return;
      if (range && !isNodeSelectedInRange(node, range)) return;
      if (node.nodeType === 3) {
        const raw = node.nodeValue || '';
        const from = range && node === range.startContainer ? range.startOffset : 0;
        const to = range && node === range.endContainer ? range.endOffset : raw.length;
        const txt = raw.slice(from, to);
        if (!txt) return;
        out.plain += txt;
        out.html += escapeComposerHtml(txt).replace(/\n/g, '<br>');
        return;
      }
      if (node.nodeType !== 1) return;
      if (node.classList?.contains('attachment-pill')) {
        const id = String(node.dataset.attId || '');
        const imgHit = imgById.get(id);
        if (imgHit) {
          imgIdx += 1;
          usedImages.push(imgHit);
          if (id) usedImgIds.add(id);
          const marker = `[图片 ${imgIdx}]`;
          out.plain += marker;
          const src = resolveSrc(imgHit, node);
          if (src) {
            out.html += `<img data-agy-att="1" data-att-name="${escapeComposerHtml(imgHit.name || marker)}" alt="${marker}" src="${escapeComposerHtml(src)}" style="max-width:240px;max-height:180px;vertical-align:middle;" />`;
          } else {
            out.html += escapeComposerHtml(marker);
          }
          return;
        }
        const fileHit = fileById.get(id);
        if (fileHit) {
          const token = `@${fileHit.name || '文件'}`;
          const fHtml = typeof window.buildClipboardFileHtml === 'function'
            ? window.buildClipboardFileHtml(fileHit, { inline: true })
            : '';
          out.plain += token;
          if (fHtml) {
            usedFiles.push(fileHit);
            if (id) usedFileIds.add(id);
            out.html += fHtml;
          } else {
            out.html += escapeComposerHtml(token);
          }
          return;
        }
        const token = pillTokenText(node);
        out.plain += token;
        out.html += escapeComposerHtml(token);
        return;
      }
      if (node.nodeName === 'BR') {
        if (!isSentinelBr(node, editor)) {
          out.plain += '\n';
          out.html += '<br>';
        }
        return;
      }
      if ((node.nodeName === 'DIV' || node.nodeName === 'P') && node.previousSibling && (!range || isNodeSelectedInRange(node.previousSibling, range))) {
        out.plain += '\n';
        out.html += '<br>';
      }
      for (const ch of node.childNodes) walk(ch, out);
    };
    const out = { plain: '', html: '' };
    const quoteMeta = (isFullSelection && typeof window.serializeClipboardQuoteMeta === 'function')
      ? window.serializeClipboardQuoteMeta(S.pendingQuote)
      : null;
    if (editor) {
      for (const ch of editor.childNodes) walk(ch, out);
    }
    const hasBodyTextOrInline = Boolean(out.html);
    if (quoteMeta) {
      const qHtml = window.buildClipboardQuoteHtml(quoteMeta);
      const qPlain = `> ${quoteMeta.text.replace(/\r?\n/g, '\n> ')}`;
      out.html = qHtml + out.html;
      out.plain = out.plain ? `${qPlain}\n\n${out.plain}` : qPlain;
    }
    if (isFullSelection) {
      const restImgs = images.filter((im) => !usedImgIds.has(String(im.id || '')));
      const restFiles = files.filter((f) => !usedFileIds.has(String(f.id || '')));
      let sepAdded = false;
      const ensureSep = () => {
        if (!sepAdded && hasBodyTextOrInline) {
          out.html += '<br data-agy-trailing-sep="1">';
          sepAdded = true;
        }
      };
      for (const im of restImgs) {
        imgIdx += 1;
        usedImages.push(im);
        const marker = `[图片 ${imgIdx}]`;
        out.plain += `${out.plain ? '\n' : ''}${marker}`;
        const src = resolveSrc(im, null);
        if (src) {
          ensureSep();
          out.html += `<img data-agy-att="1" data-att-name="${escapeComposerHtml(im.name || marker)}" alt="${marker}" src="${escapeComposerHtml(src)}" style="max-width:240px;max-height:180px;vertical-align:middle;" />`;
        } else {
          out.html += `${out.html ? '<br>' : ''}${escapeComposerHtml(marker)}`;
        }
      }
      for (const f of restFiles) {
        const fHtml = typeof window.buildClipboardFileHtml === 'function'
          ? window.buildClipboardFileHtml(f, { inline: false })
          : '';
        const token = `@${f.name || '文件'}`;
        out.plain += `${out.plain ? '\n' : ''}${token}`;
        if (fHtml) {
          usedFiles.push(f);
          ensureSep();
          out.html += fHtml;
        } else {
          out.html += `${out.html ? '<br>' : ''}${escapeComposerHtml(token)}`;
        }
      }
    }
    const plain = range ? out.plain : out.plain.trim();
    const html = out.html;
    let markdown = plain;
    if (images.length) {
      const manifest = images.map((im, i) => {
        const src = resolveSrc(im, null);
        return src ? `![图片 ${i + 1}](${src})` : '';
      }).filter(Boolean);
      if (manifest.length) markdown = `${markdown}\n\n${manifest.join('\n')}`;
    }
    return { plain, html, markdown, images, files, usedImages, usedFiles, hasQuote: Boolean(quoteMeta) };
  }

  async function copyComposerRichContent(range = null) {
    const activeRange = range && !range.collapsed ? range : null;
    const initial = getComposerRichCopyPayload(null, activeRange);
    const count = initial.usedImages.length;
    const fileCount = initial.usedFiles.length;
    const hasQuote = Boolean(initial.hasQuote);
    const hasRich = count > 0 || fileCount > 0 || hasQuote;
    if (!initial.plain && !hasRich) return { ok: false, rich: false, count: 0, fileCount: 0, hasQuote: false };
    if (hasRich) {
      let srcMap = null;
      const buildPayload = (map) => getComposerRichCopyPayload(map, activeRange);
      const writeRich = async (map) => {
        const { plain, html } = buildPayload(map);
        await navigator.clipboard.write([new ClipboardItem({
          'text/plain': new Blob([plain], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        })]);
      };
      try {
        srcMap = new Map();
        for (const im of initial.usedImages) {
          if (im?.id) srcMap.set(String(im.id), await resolveComposerImageDataUrl(im));
        }
        if (window.isSecureContext && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
          try {
            await writeRich(srcMap);
            return { ok: true, rich: true, count, fileCount, hasQuote };
          } catch {
            if (count > 0) {
              const smallMap = new Map();
              for (const im of initial.usedImages) {
                const raw = srcMap.get(String(im.id || '')) || '';
                const m = /^data:([^;]+);base64,(.+)$/i.exec(raw);
                if (!m) { smallMap.set(String(im.id || ''), raw); continue; }
                const shrunk = await compressComposerImageData({ data: m[2], mimeType: m[1], name: im.name, size: estBase64Bytes(m[2]) }, { maxEdge: 1024, minBytes: 350 * 1024, targetBytes: 350 * 1024 });
                smallMap.set(String(im.id || ''), shrunk?.data ? `data:${shrunk.mimeType};base64,${shrunk.data}` : raw);
              }
              try { await writeRich(smallMap); return { ok: true, rich: true, count, fileCount, hasQuote }; }
              catch { srcMap = smallMap; }
            }
          }
        }
        const richPayload = buildPayload(srcMap);
        const res = await window.copyRichClipboardPayload?.({ plain: richPayload.plain, html: richPayload.html });
        if (res?.ok && res.rich) return { ok: true, rich: true, count, fileCount, hasQuote };
      } catch { /* fall back to clean plain text below */ }
    }
    const ok = await window.copyTextSafe?.(initial.plain);
    return { ok: Boolean(ok), rich: false, count, fileCount, hasQuote };
  }

  function handleComposerSelectionCopy(e) {
    const editor = $('input');
    if (!editor || !e.clipboardData) return;
    const range = getSelectionRangeIn(editor);
    if (!range || range.collapsed) return;
    const fullSelection = isEditorRangeFullSelection(editor, range);
    const hasAttPill = [...editor.querySelectorAll('.attachment-pill[data-att-id]')]
      .some((pill) => pill.dataset.attId && isNodeSelectedInRange(pill, range));
    const hasExtraOnFull = fullSelection && (
      S.pendingImages.length > 0
      || S.pendingFiles.length > 0
      || Boolean(S.pendingQuote?.text)
    );
    if (!hasAttPill && !hasExtraOnFull) return;
    const { plain, html } = getComposerRichCopyPayload(null, range, { fullSelection });
    e.preventDefault();
    e.clipboardData.setData('text/plain', plain);
    if (html) e.clipboardData.setData('text/html', html);
  }

  function applyComposerCutSelection(range, opts = {}) {
    const editor = $('input');
    if (!editor) return false;
    const cutAll = Boolean(opts.cutAll);
    if (!cutAll && (!range || range.collapsed)) return false;
    const fullSelection = cutAll || isEditorRangeFullSelection(editor, range);
    const cutPills = cutAll
      ? [...editor.querySelectorAll('.attachment-pill[data-att-id]')]
      : [...editor.querySelectorAll('.attachment-pill[data-att-id]')]
        .filter((pill) => pill.dataset.attId && isNodeSelectedInRange(pill, range));
    const cutIds = new Set(cutPills.map((p) => String(p.dataset.attId)));

    recordEditorSnap(editor, { pinned: true });
    if (cutAll) {
      editor.innerHTML = '';
    } else {
      range.deleteContents();
    }
    const remainingIds = new Set([...editor.querySelectorAll('.attachment-pill[data-att-id]')].map((p) => String(p.dataset.attId)));
    S.pendingImages = S.pendingImages.filter((im) => {
      const id = String(im.id || '');
      if (fullSelection) return false;
      return !cutIds.has(id) || remainingIds.has(id);
    });
    S.pendingFiles = S.pendingFiles.filter((f) => {
      const id = String(f.id || '');
      if (fullSelection) return false;
      return !cutIds.has(id) || remainingIds.has(id);
    });
    if (fullSelection && S.pendingQuote) {
      S.pendingQuote = null;
      if (typeof window.renderQuoteDock === 'function') window.renderQuoteDock();
    }
    cleanupEmptyEditor(editor);
    syncEditorTrailingSentinel(editor);
    syncPendingImageOrdinals();
    renderAttChips();
    syncEditorHeightAndScroll(editor);
    recordEditorSnap(editor, { pinned: true });
    if (editor._undo) editor._undo.skipNextInputRecord = true;
    editor.dispatchEvent(new Event('input'));
    if (typeof window.scheduleSaveDraft === 'function') window.scheduleSaveDraft();
    return true;
  }

  function handleComposerSelectionCut(e) {
    const editor = $('input');
    if (!editor || !e.clipboardData) return;
    const range = getSelectionRangeIn(editor);
    if (!range || range.collapsed) return;
    const fullSelection = isEditorRangeFullSelection(editor, range);
    const cutPills = [...editor.querySelectorAll('.attachment-pill[data-att-id]')]
      .filter((pill) => pill.dataset.attId && isNodeSelectedInRange(pill, range));
    const cutIds = new Set(cutPills.map((p) => String(p.dataset.attId)));
    const hasExtraOnFull = fullSelection && (
      S.pendingImages.length > 0
      || S.pendingFiles.length > 0
      || Boolean(S.pendingQuote?.text)
    );
    if (!cutIds.size && !hasExtraOnFull) return;

    const { plain, html } = getComposerRichCopyPayload(null, range, { fullSelection });
    e.preventDefault();
    e.clipboardData.setData('text/plain', plain);
    if (html) e.clipboardData.setData('text/html', html);
    applyComposerCutSelection(range);
  }

  function hasInlineComposerImages(html) {
    const s = String(html || '');
    if (!s || s.length > 40 * 1024 * 1024) return false;
    return /<img\b[^>]*(?:\bdata-agy-att=|\bsrc\s*=\s*["'](?:data:image\/|\/api\/|blob:|https?:\/\/[^"']+\/api\/))|\bdata-agy-file-att=|\bdata-agy-quote=/i.test(s);
  }

  async function attachRestoredFileMetaToComposer(meta) {
    if (!meta || typeof meta !== 'object') return null;
    const name = String(meta.name || 'file').trim() || 'file';
    if (meta.savedPath) {
      const existing = S.pendingFiles.find((f) => f && f.savedPath === meta.savedPath);
      if (existing) return existing;
      const item = {
        id: nextAttId('file'),
        name,
        size: Number(meta.size || 0),
        mimeType: meta.mimeType || 'application/octet-stream',
        kind: meta.kind || fileBadgeInfo(meta).kind,
        savedPath: meta.savedPath,
        sourcePath: meta.sourcePath || '',
        url: meta.url || '',
        content: '',
        archiveEntries: Array.isArray(meta.archiveEntries) ? meta.archiveEntries : undefined,
        archiveTotal: Number(meta.archiveTotal || 0) || undefined,
        uploading: false,
      };
      S.pendingFiles.push(item);
      return item;
    }
    if (meta.kind === 'folder' && meta.sourcePath) {
      const existing = S.pendingFiles.find((f) => f && f.kind === 'folder' && f.sourcePath === meta.sourcePath);
      if (existing) return existing;
      const item = {
        id: nextAttId('file'),
        name,
        size: 0,
        mimeType: 'inode/directory',
        kind: 'folder',
        savedPath: meta.sourcePath,
        sourcePath: meta.sourcePath,
        url: '',
        content: '',
        uploading: false,
      };
      S.pendingFiles.push(item);
      return item;
    }
    if (meta.sourcePath) {
      try {
        const r = await api('/api/attachments/from-local', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ paths: [meta.sourcePath] }),
        });
        const first = Array.isArray(r?.files) ? r.files[0] : null;
        if (first) {
          const item = {
            id: first.id || nextAttId('file'),
            name: first.name || name,
            size: Number(first.size || meta.size || 0),
            mimeType: first.mimeType || meta.mimeType || 'application/octet-stream',
            kind: first.kind || meta.kind || fileBadgeInfo(first).kind,
            savedPath: first.savedPath || '',
            sourcePath: first.sourcePath || meta.sourcePath,
            url: first.url || '',
            content: first.content || '',
            archiveEntries: first.archiveEntries || undefined,
            archiveTotal: first.archiveTotal || undefined,
            uploading: false,
          };
          S.pendingFiles.push(item);
          return item;
        }
      } catch { /* fall through to url fetch */ }
    }
    if (meta.url) {
      try {
        const resp = await fetch(meta.url, { credentials: 'same-origin' });
        if (!resp.ok) return null;
        const blob = await resp.blob();
        if (blob.size > 200 * 1024 * 1024) return null;
        const uploaded = await uploadAttachmentToServer(new File([blob], name, { type: meta.mimeType || blob.type || 'application/octet-stream' }));
        const item = {
          id: uploaded.id || nextAttId('file'),
          name: uploaded.name || name,
          size: uploaded.size ?? blob.size,
          mimeType: uploaded.mimeType || meta.mimeType || blob.type || 'application/octet-stream',
          kind: uploaded.kind || meta.kind || fileBadgeInfo({ name }).kind,
          savedPath: uploaded.savedPath || '',
          sourcePath: meta.sourcePath || '',
          url: uploaded.url || '',
          content: uploaded.content || '',
          archiveEntries: uploaded.archiveEntries || undefined,
          archiveTotal: uploaded.archiveTotal || undefined,
          uploading: false,
        };
        S.pendingFiles.push(item);
        return item;
      } catch { return null; }
    }
    return null;
  }

  async function pasteInlineImagesFromHtml(html, rangeToReplace = null) {
    if (!hasInlineComposerImages(html)) return false;
    const doc = new DOMParser().parseFromString(String(html), 'text/html');
    if (!doc?.body) return false;

    const resolveImg = async (imgEl) => {
      const src = imgEl.getAttribute('src') || '';
      const isAgyAtt = imgEl.hasAttribute('data-agy-att');
      if (typeof window.isMeaningfulClipboardImg === 'function' && !window.isMeaningfulClipboardImg(imgEl)) return null;
      const rawName = imgEl.getAttribute('data-att-name') || imgEl.getAttribute('alt') || '';
      const name = /^\[图片 \d+\]$/.test(rawName) ? '' : rawName;
      const m = /^data:([^;]+);base64,([\s\S]+)$/i.exec(src);
      if (m && m[1].toLowerCase().startsWith('image/') && m[1].toLowerCase() !== 'image/svg+xml') {
        const b64 = m[2].replace(/\s+/g, '');
        if (b64.length >= 16 && (isAgyAtt || b64.length >= 128)) return { name, mimeType: m[1].toLowerCase(), data: b64, size: estBase64Bytes(b64) };
        return null;
      }
      if (/^(?:\/api\/|blob:|https?:\/\/)/i.test(src)) {
        try {
          const res = await fetch(src, { credentials: 'same-origin' });
          if (!res.ok) return null;
          const blob = await res.blob();
          if (!blob.type.startsWith('image/') || blob.size <= 0 || blob.size > 20 * 1024 * 1024) return null;
          const dataUrl = await readFileAsDataUrl(blob);
          const dm = /^data:([^;]+);base64,([\s\S]+)$/i.exec(dataUrl);
          if (!dm) return null;
          return { name, mimeType: dm[1].toLowerCase(), data: dm[2], size: blob.size };
        } catch { return null; }
      }
      return null;
    };

    const segments = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = (node.nodeValue || '').replace(/\u00a0/g, ' ');
        if (t) segments.push({ type: 'text', text: t });
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.nodeName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'HEAD' || tag === 'META' || tag === 'LINK' || tag === 'NOSCRIPT') return;
      if (node.hasAttribute?.('data-agy-quote')) {
        segments.push({ type: 'quote', el: node });
        return;
      }
      if (node.hasAttribute?.('data-agy-file-att')) {
        segments.push({ type: 'file', el: node, inline: node.getAttribute('data-agy-file-inline') !== '0' });
        return;
      }
      if (tag === 'IMG') {
        segments.push({ type: 'image', el: node });
        return;
      }
      if (tag === 'BR') {
        if (node.hasAttribute?.('data-agy-trailing-sep')) {
          segments.push({ type: 'trailing-sep' });
        } else {
          segments.push({ type: 'text', text: '\n' });
        }
        return;
      }
      const isBlock = /^(DIV|P|LI|H[1-6]|TR|BLOCKQUOTE|PRE|SECTION|ARTICLE)$/i.test(tag);
      if (isBlock && segments.length) segments.push({ type: 'text', text: '\n' });
      if (tag === 'LI') segments.push({ type: 'text', text: '• ' });
      for (const ch of node.childNodes) walk(ch);
      if (/^(TR|LI|H[1-6])$/i.test(tag)) segments.push({ type: 'text', text: '\n' });
      if (tag === 'TD' || tag === 'TH') segments.push({ type: 'text', text: '\t' });
    };
    for (const ch of doc.body.childNodes) walk(ch);

    const imgPayloads = new Map();
    const filePayloads = new Map();
    const quotePayloads = new Map();
    let resolvedCount = 0;
    for (const seg of segments) {
      if (seg.type === 'image' && !imgPayloads.has(seg.el)) {
        const payload = await resolveImg(seg.el);
        imgPayloads.set(seg.el, payload);
        if (payload) resolvedCount++;
      } else if (seg.type === 'file' && !filePayloads.has(seg.el)) {
        const meta = typeof window.parseClipboardFileMeta === 'function' ? window.parseClipboardFileMeta(seg.el) : null;
        filePayloads.set(seg.el, meta);
        if (meta) resolvedCount++;
      } else if (seg.type === 'quote' && !quotePayloads.has(seg.el)) {
        const qMeta = typeof window.parseClipboardQuoteMeta === 'function' ? window.parseClipboardQuoteMeta(seg.el) : null;
        quotePayloads.set(seg.el, qMeta);
        if (qMeta) resolvedCount++;
      }
    }
    if (!resolvedCount) return false;

    const addedImages = [];
    const addedFiles = [];
    let restoredQuote = false;
    const nodes = [];
    let pendingText = '';
    const flushText = () => {
      if (!pendingText) return;
      nodes.push(document.createTextNode(pendingText));
      pendingText = '';
    };
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.type === 'trailing-sep') {
        const hasInlineAfter = segments.slice(i + 1).some((s) => (
          s.type === 'text' || s.type === 'image' || (s.type === 'file' && s.inline)
        ));
        if (hasInlineAfter) pendingText += '\n';
        continue;
      }
      if (seg.type === 'text') {
        pendingText += seg.text;
        continue;
      }
      if (seg.type === 'quote') {
        const qMeta = quotePayloads.get(seg.el);
        if (!qMeta) continue;
        if (!S.pendingQuote) {
          S.pendingQuote = qMeta;
          restoredQuote = true;
          if (typeof window.renderQuoteDock === 'function') window.renderQuoteDock();
        } else {
          pendingText += `> ${qMeta.text.replace(/\r?\n/g, '\n> ')}\n\n`;
        }
        continue;
      }
      if (seg.type === 'file') {
        const meta = filePayloads.get(seg.el);
        if (!meta) {
          const fallbackTxt = seg.el.textContent || '';
          if (fallbackTxt) pendingText += fallbackTxt;
          continue;
        }
        const item = await attachRestoredFileMetaToComposer(meta);
        if (!item) {
          const fallbackTxt = seg.el.textContent || `@${meta.name}`;
          if (fallbackTxt) pendingText += fallbackTxt;
          continue;
        }
        addedFiles.push(item);
        if (seg.inline) {
          flushText();
          nodes.push(makeAttachmentPill(item, { kind: 'file', state: '待发送' }));
        }
        continue;
      }
      const payload = imgPayloads.get(seg.el);
      if (!payload) {
        const alt = seg.el.getAttribute('alt') || '';
        if (alt && !/^\[图片 \d+\]$/.test(alt)) pendingText += alt;
        continue;
      }
      flushText();
      const item = await attachImageDataToComposer({
        ...(payload.name ? { name: payload.name } : {}),
        mimeType: payload.mimeType,
        size: payload.size,
        data: payload.data,
      }, { autoMention: false, silent: true });
      if (!item) continue;
      addedImages.push(item);
      nodes.push(makeAttachmentPill({
        ...item,
        src: `data:${item.mimeType};base64,${item.data}`,
      }, { kind: 'image', state: '待发送' }));
    }
    flushText();
    if (!addedImages.length && !addedFiles.length && !restoredQuote) return false;
    if (nodes.length) insertNodesInEditor(nodes, rangeToReplace);
    syncPendingImageOrdinals();
    renderAttChips();
    if (typeof window.scheduleSaveDraft === 'function') window.scheduleSaveDraft();
    return true;
  }

  return {
    copyComposerRichContent,
    applyComposerCutSelection,
    handleComposerSelectionCopy,
    handleComposerSelectionCut,
    hasInlineComposerImages,
    pasteInlineImagesFromHtml,
  };
}
