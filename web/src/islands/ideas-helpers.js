// Pure media, clipboard paste, and long-press drag-drop helpers for Ideas React island.

export const MAX_IDEA_IMAGES = 12;
export const MAX_IDEA_FILES = 8;
export const MAX_IDEA_FILE_BYTES = 20 * 1024 * 1024;

export const ideaImageSrc = (im) => (!im ? '' : im.url || (im.data && im.mimeType ? `data:${im.mimeType};base64,${im.data}` : ''));
export const ideaImageSignature = (images) => (!Array.isArray(images) || !images.length ? '' : images.map((im) => im?.file || im?.id || `${im?.name || ''}:${im?.data?.length || 0}`).join('|'));
export const ideaFileSignature = (files) => (!Array.isArray(files) || !files.length ? '' : files.map((f) => f?.file || f?.id || `${f?.name || ''}:${f?.size || f?.data?.length || 0}`).join('|'));

export function formatIdeaFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return n > 0 ? `${n} B` : '';
}

export function serializeIdeaImagesForApi(images) {
  if (!Array.isArray(images) || !images.length) return [];
  const out = [];
  for (const im of images) {
    if (!im || typeof im !== 'object') continue;
    if (im.file) {
      out.push({ id: im.id, name: im.name, mimeType: im.mimeType, size: im.size, file: im.file, url: im.url });
    } else if (im.data && String(im.data).trim().length >= 16) {
      out.push({ name: im.name || 'image.png', mimeType: im.mimeType || 'image/png', size: im.size || 0, data: im.data });
    }
    if (out.length >= MAX_IDEA_IMAGES) break;
  }
  return out;
}

export function serializeIdeaFilesForApi(files) {
  if (!Array.isArray(files) || !files.length) return [];
  const out = [];
  for (const f of files) {
    if (!f || typeof f !== 'object') continue;
    if (f.file) {
      out.push({ id: f.id, name: f.name, mimeType: f.mimeType, size: f.size, file: f.file, url: f.url });
    } else if (f.data && String(f.data).trim().length > 0) {
      out.push({ name: f.name || 'document', mimeType: f.mimeType || 'application/octet-stream', size: f.size || 0, data: f.data });
    }
    if (out.length >= MAX_IDEA_FILES) break;
  }
  return out;
}

const randId = (prefix) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
const estBytes = (b64) => (typeof window.estBase64Bytes === 'function' ? window.estBase64Bytes(b64) : Math.floor(String(b64 || '').length * 0.75));
const isImgFile = (f) => {
  if (typeof window.isImageLikeFile === 'function') return window.isImageLikeFile(f);
  const mime = String(f?.type || '').toLowerCase();
  return (mime.startsWith('image/') && mime !== 'image/svg+xml') || (!mime && /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(f?.name || ''));
};

export function localReadBlobAsDataUrl(blob) {
  if (typeof window.readFileAsDataUrl === 'function') return window.readFileAsDataUrl(blob);
  return new Promise((resolve) => {
    if (!blob) { resolve(''); return; }
    try {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    } catch {
      resolve('');
    }
  });
}

export function localVerifyImageUrl(src) {
  return new Promise((resolve) => {
    if (!src) { resolve(false); return; }
    const img = new Image();
    const timer = setTimeout(() => resolve(false), 5000);
    img.onload = () => { clearTimeout(timer); resolve(img.naturalWidth > 0 && img.naturalHeight > 0); };
    img.onerror = () => { clearTimeout(timer); resolve(false); };
    img.src = src;
  });
}

export async function resolveIdeaImageToBase64(im) {
  if (!im) return null;
  if (typeof im.data === 'string' && im.data.trim().length >= 16) {
    return {
      name: im.name || 'image.png',
      mimeType: im.mimeType || 'image/png',
      size: im.size || estBytes(im.data),
      data: im.data.trim(),
      url: im.url || '',
    };
  }
  if (!im.url) return null;
  try {
    const resp = await fetch(im.url);
    if (!resp.ok) return null;
    const blob = await resp.blob();
    const dataUrl = await localReadBlobAsDataUrl(blob);
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    const data = dataUrl.slice(comma + 1).trim();
    if (!data || data.length < 16) return null;
    const mimeFromUrl = /^data:([^;]+);base64,/.exec(dataUrl)?.[1] || '';
    return {
      name: im.name || 'image.png',
      mimeType: im.mimeType || blob.type || mimeFromUrl || 'image/png',
      size: im.size || blob.size || estBytes(data),
      data,
      url: im.url,
    };
  } catch {
    return null;
  }
}

export function buildIdeaComposerSnippet(item) {
  const parts = [];
  if (item?.quote) parts.push(String(item.quote).split(/\r?\n/).map((line) => `> ${line}`).join('\n'));
  if (item?.note) parts.push(String(item.note).trim());
  return parts.filter(Boolean).join('\n\n');
}

export function buildIdeaBatchInsertPlan(entries, { includeImageMentions = true, trailingSpaceAfterLastPill = true } = {}) {
  const plan = [];
  const pushText = (value) => {
    if (!value) return;
    const prev = plan[plan.length - 1];
    if (prev && prev.type === 'text') prev.value += value;
    else plan.push({ type: 'text', value });
  };

  const list = (Array.isArray(entries) ? entries : []).filter((it) => {
    if (!it) return false;
    const hasText = Boolean(String(it.snippet || '').trim());
    const hasImgs = includeImageMentions && Array.isArray(it.images) && it.images.length > 0;
    return hasText || hasImgs;
  });

  list.forEach((it, entryIdx) => {
    if (entryIdx > 0) pushText('\n\n');
    const snippet = String(it.snippet || '');
    const imgs = includeImageMentions && Array.isArray(it.images) ? it.images.filter(Boolean) : [];
    if (snippet) pushText(snippet);
    if (imgs.length) {
      if (snippet && !/[\s\n]$/.test(snippet)) pushText(' ');
      imgs.forEach((im, imgIdx) => {
        if (imgIdx > 0) pushText(' ');
        plan.push({ type: 'image-pill', image: im });
      });
    }
  });

  if (trailingSpaceAfterLastPill && plan.length > 0 && plan[plan.length - 1].type === 'image-pill') {
    pushText(' ');
  }
  return plan;
}

export function serializeIdeaBatchInsertPlan(plan) {
  return (Array.isArray(plan) ? plan : []).map((part) => {
    if (part?.type === 'text') return part.value || '';
    if (part?.type === 'image-pill') {
      const label = part.image?.label || (part.image?.ordinal ? `图片 ${part.image.ordinal}` : (part.image?.name || '图片'));
      return `@${label}`;
    }
    return '';
  }).join('');
}

export async function copyIdeaToClipboard(item) {
  if (!item) return;
  const text = buildIdeaComposerSnippet(item);
  const imgs = Array.isArray(item.images) ? item.images : [];
  const files = Array.isArray(item.files) ? item.files : [];
  const imgTags = [];
  const fileTags = [];
  const imgMarkers = [];
  const fileMarkers = [];
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  for (const im of imgs) {
    const resolved = await resolveIdeaImageToBase64(im);
    if (!resolved?.data) continue;
    const rawMime = String(resolved.mimeType || 'image/png');
    const mime = /^image\/[a-z0-9.+-]+$/i.test(rawMime) ? rawMime : 'image/png';
    const idx = imgTags.length + 1;
    const label = im.label || im.name || `图片 ${idx}`;
    imgMarkers.push(`[图片 ${idx}]`);
    imgTags.push(`<img data-agy-att="1" data-att-name="${esc(label)}" alt="图片 ${idx}" src="data:${mime};base64,${resolved.data}" style="max-width:240px;max-height:180px;vertical-align:middle;" />`);
  }
  for (const f of files) {
    const fHtml = typeof window.buildClipboardFileHtml === 'function'
      ? window.buildClipboardFileHtml(f, { inline: false })
      : '';
    if (!fHtml) continue;
    fileMarkers.push(`@${f.name || '文件'}`);
    fileTags.push(fHtml);
  }
  const plain = [text, imgMarkers.join(' '), fileMarkers.join('\n')].filter(Boolean).join('\n\n');
  const tailHtml = [...imgTags, ...fileTags].join('<br>');
  const html = tailHtml
    ? `${text ? `${esc(text).replace(/\r?\n/g, '<br>')}<br data-agy-trailing-sep="1">` : ''}${tailHtml}`
    : '';
  const ok = typeof window.copyRichClipboardPayload === 'function'
    ? (await window.copyRichClipboardPayload({ plain, html })).ok
    : (typeof window.copyTextSafe === 'function' ? await window.copyTextSafe(plain) : false);
  const attSummary = [];
  if (imgTags.length) attSummary.push(`${imgTags.length} 张图片`);
  if (fileTags.length) attSummary.push(`${fileTags.length} 个文件`);
  window.toast?.(ok ? (attSummary.length ? `已复制收藏内容（含 ${attSummary.join('、')}）` : '已复制收藏内容') : '复制失败', ok ? {} : { tone: 'err' });
}

export async function processPickedIdeaFiles(fileList, { getImages, setImages, getFiles, setFiles, onChanged }) {
  const picked = Array.from(fileList || []).filter(Boolean);
  if (!picked.length) return;
  const curImgs = Array.isArray(getImages()) ? getImages().slice() : [];
  const curFiles = Array.isArray(getFiles()) ? getFiles().slice() : [];
  let addedImgs = 0;
  let addedDocs = 0;
  for (const f of picked) {
    if (Number(f.size || 0) > MAX_IDEA_FILE_BYTES) {
      window.toast?.(`「${f.name || '文件'}」超过 20MB，已跳过`);
      continue;
    }
    const mime = String(f.type || '').toLowerCase();
    const dataUrl = await localReadBlobAsDataUrl(f);
    const comma = dataUrl.indexOf(',');
    if (comma < 0) continue;
    const b64 = dataUrl.slice(comma + 1).trim();
    const mimeFromUrl = /^data:([^;]*);base64,/.exec(dataUrl)?.[1] || '';
    if (!b64) continue;
    if (isImgFile(f)) {
      if (curImgs.length >= MAX_IDEA_IMAGES) { window.toast?.(`最多附带 ${MAX_IDEA_IMAGES} 张图片`); continue; }
      const imgMime = (mime && mime.startsWith('image/')) ? mime : (mimeFromUrl || 'image/png');
      if (!(await localVerifyImageUrl(`data:${imgMime};base64,${b64}`))) continue;
      curImgs.push({ id: randId('tmp'), name: f.name || 'image.png', mimeType: imgMime, size: Number(f.size || 0), data: b64 });
      addedImgs += 1;
    } else {
      if (curFiles.length >= MAX_IDEA_FILES) { window.toast?.(`最多附带 ${MAX_IDEA_FILES} 个文件`); continue; }
      curFiles.push({ id: randId('tmpf'), name: f.name || 'document', mimeType: mime || mimeFromUrl || 'application/octet-stream', size: Number(f.size || 0), data: b64 });
      addedDocs += 1;
    }
  }
  if (addedImgs > 0 || addedDocs > 0) {
    setImages(curImgs);
    setFiles(curFiles);
    onChanged?.();
  }
}

export function collectClipboardAllFiles(cd) {
  const out = [];
  const seen = new Set();
  const pushFile = (f) => {
    if (!f) return;
    const key = `${f.name || ''}|${f.size || 0}|${f.type || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(f);
  };
  for (const it of cd?.items || []) if (it.kind === 'file') pushFile(it.getAsFile());
  if (!out.length) for (const f of cd?.files || []) pushFile(f);
  return out;
}

export function collectHtmlAttachmentImages(htmlText, plainText) {
  const src = String(htmlText || '');
  if (!src || !/<img\b/i.test(src)) return [];
  try {
    const doc = new DOMParser().parseFromString(src, 'text/html');
    let nodes = [...doc.querySelectorAll('img[data-agy-att]')];
    if (!nodes.length && String(plainText || '').includes('[图片')) {
      nodes = [...doc.querySelectorAll('img[src]')].filter((im) => /^data:image\//i.test(im.getAttribute('src') || ''));
    }
    const out = [];
    const seen = new Set();
    for (const im of nodes) {
      const url = String(im.getAttribute('src') || '').trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push({ url, name: String(im.getAttribute('data-att-name') || '').trim() });
    }
    return out;
  } catch {
    return [];
  }
}

export function collectHtmlAttachmentFiles(htmlText) {
  const src = String(htmlText || '');
  if (!src || !/data-agy-file-att/i.test(src)) return [];
  try {
    const doc = new DOMParser().parseFromString(src, 'text/html');
    const out = [];
    const seen = new Set();
    for (const node of doc.querySelectorAll('[data-agy-file-att]')) {
      const meta = typeof window.parseClipboardFileMeta === 'function'
        ? window.parseClipboardFileMeta(node)
        : null;
      if (!meta) continue;
      const key = meta.savedPath || meta.url || meta.sourcePath || `${meta.name}|${meta.size}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(meta);
    }
    return out;
  } catch {
    return [];
  }
}

async function resolveFileMetaToIdeaEntry(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const name = String(meta.name || 'document').trim() || 'document';
  if (meta.kind === 'folder') {
    window.toast?.(`收藏夹暂不支持文件夹「${name}」，已跳过`);
    return null;
  }
  if (Number(meta.size || 0) > MAX_IDEA_FILE_BYTES) {
    window.toast?.(`「${name}」超过收藏夹 20MB 上限，已跳过`);
    return null;
  }
  const fetchUrl = meta.url
    || (meta.savedPath ? `/api/fs/local-file?path=${encodeURIComponent(meta.savedPath)}` : '')
    || (meta.sourcePath ? `/api/fs/local-file?path=${encodeURIComponent(meta.sourcePath)}` : '');
  if (!fetchUrl) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const resp = await fetch(fetchUrl, { credentials: 'same-origin', signal: ctrl.signal });
      if (!resp.ok) return null;
      const blob = await resp.blob();
      if (blob.size <= 0) return null;
      if (blob.size > MAX_IDEA_FILE_BYTES) {
        window.toast?.(`「${name}」超过收藏夹 20MB 上限，已跳过`);
        return null;
      }
      const dataUrl = await localReadBlobAsDataUrl(blob);
      const comma = dataUrl.indexOf(',');
      if (comma < 0) return null;
      const b64 = dataUrl.slice(comma + 1).trim();
      const mimeFromUrl = /^data:([^;]*);base64,/.exec(dataUrl)?.[1] || '';
      if (!b64) return null;
      return {
        id: randId('tmpf'),
        name,
        mimeType: meta.mimeType || blob.type || mimeFromUrl || 'application/octet-stream',
        size: Number(blob.size || meta.size || 0),
        data: b64,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function htmlImageSourceToEntry(item) {
  try {
    const dataMatch = /^data:(image\/[\w.+-]+);base64,([\s\S]+)$/i.exec(item.url);
    if (dataMatch) {
      const mimeType = dataMatch[1].toLowerCase();
      const data = dataMatch[2].replace(/\s+/g, '');
      if (data.length < 16 || !(await localVerifyImageUrl(`data:${mimeType};base64,${data}`))) return null;
      return { id: randId('tmp'), name: item.name || `image.${mimeType.split('/')[1] || 'png'}`, mimeType, size: Math.floor(data.length * 0.75), data };
    }
    if (!/^(?:https?:|blob:)/i.test(item.url) && !item.url.startsWith('/')) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const resp = await fetch(item.url, { credentials: 'same-origin', signal: ctrl.signal });
      if (!resp.ok) return null;
      const blob = await resp.blob();
      const url2 = await localReadBlobAsDataUrl(blob);
      const m2 = /^data:([^;]+);base64,([\s\S]+)$/.exec(String(url2 || ''));
      if (!m2 || !(await localVerifyImageUrl(`data:${m2[1]};base64,${m2[2]}`))) return null;
      return { id: randId('tmp'), name: item.name || `image.${String(m2[1]).split('/')[1] || 'png'}`, mimeType: m2[1], size: Number(blob.size || 0), data: m2[2] };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

export async function handleIdeaEditorPaste(e, { getImages, setImages, getFiles, setFiles, onChanged }) {
  const cd = e.clipboardData;
  if (!cd) return false;
  const targetTa = e.currentTarget && typeof e.currentTarget.setRangeText === 'function' ? e.currentTarget : null;
  const canAttachFiles = typeof getFiles === 'function' && typeof setFiles === 'function';
  const allFiles = collectClipboardAllFiles(cd);
  const imgFiles = allFiles.filter((f) => isImgFile(f));
  const docFiles = canAttachFiles ? allFiles.filter((f) => !isImgFile(f)) : [];
  const plain = cd.getData('text/plain') || '';
  const htmlText = cd.getData('text/html') || '';
  const hasHtml = Boolean(htmlText);
  const hasFilesType = Array.from(cd.types || []).includes('Files');
  const htmlImgs = imgFiles.length ? [] : collectHtmlAttachmentImages(htmlText, plain);
  const htmlFiles = (canAttachFiles && !docFiles.length) ? collectHtmlAttachmentFiles(htmlText) : [];

  if (plain && !hasFilesType && hasHtml && imgFiles.length > 0 && !docFiles.length && !htmlImgs.length && !htmlFiles.length) return false;
  if (!imgFiles.length && !docFiles.length && !hasFilesType && !htmlImgs.length && !htmlFiles.length) return false;

  const preImgReads = imgFiles
    .filter((f) => Number(f?.size || 0) <= MAX_IDEA_FILE_BYTES)
    .map((f) => ({ file: f, promise: localReadBlobAsDataUrl(f) }));
  const preDocReads = [];
  for (const f of docFiles) {
    if (Number(f?.size || 0) > MAX_IDEA_FILE_BYTES) {
      window.toast?.(`「${f.name || '文件'}」超过收藏夹 20MB 上限，已跳过`);
      continue;
    }
    preDocReads.push({ file: f, promise: localReadBlobAsDataUrl(f) });
  }
  const htmlImgPromises = htmlImgs.map((item) => htmlImageSourceToEntry(item));
  const htmlFilePromises = htmlFiles.map((meta) => resolveFileMetaToIdeaEntry(meta));

  if (imgFiles.length || docFiles.length || htmlImgs.length || htmlFiles.length || (!plain && hasFilesType)) {
    e.preventDefault();
    e.stopPropagation();
    e._agyHandled = true;
    if (e.nativeEvent) e.nativeEvent._agyHandled = true;
  }

  const addedImgs = [];
  const addedDocs = [];
  if (hasFilesType && typeof window.fetchWindowsClipboardFiles === 'function') {
    const winItems = await window.fetchWindowsClipboardFiles([]);
    for (const it of winItems) {
      if (it?.isImage && typeof it.data === 'string' && it.data.trim().length >= 16) {
        addedImgs.push({ id: randId('tmp'), name: it.name || 'image.png', mimeType: it.mimeType || 'image/png', size: Number(it.size || 0), data: it.data });
      } else if (canAttachFiles && it && !it.isImage) {
        const entry = await resolveFileMetaToIdeaEntry(it);
        if (entry) addedDocs.push(entry);
      }
    }
  }
  if (!addedImgs.length && preImgReads.length) {
    for (const entry of preImgReads) {
      const res = await entry.promise;
      const comma = res.indexOf(',');
      if (comma < 0) continue;
      const data = res.slice(comma + 1).trim();
      const mimeFromUrl = /^data:([^;]+);base64,/.exec(res)?.[1] || '';
      const mimeType = (entry.file.type && entry.file.type.startsWith('image/')) ? entry.file.type : (mimeFromUrl || 'image/png');
      if (!data || data.length < 16 || !(await localVerifyImageUrl(`data:${mimeType};base64,${data}`))) continue;
      addedImgs.push({ id: randId('tmp'), name: entry.file.name || 'image.png', mimeType, size: Number(entry.file.size || 0), data });
    }
  }
  if (!addedDocs.length && preDocReads.length) {
    for (const entry of preDocReads) {
      const res = await entry.promise;
      const comma = res.indexOf(',');
      if (comma < 0) continue;
      const data = res.slice(comma + 1).trim();
      const mimeFromUrl = /^data:([^;]*);base64,/.exec(res)?.[1] || '';
      if (!data) continue;
      addedDocs.push({
        id: randId('tmpf'),
        name: entry.file.name || 'document',
        mimeType: entry.file.type || mimeFromUrl || 'application/octet-stream',
        size: Number(entry.file.size || 0),
        data,
      });
    }
  }
  if (htmlImgPromises.length) {
    for (const pr of htmlImgPromises) {
      const entry = await pr;
      if (entry) addedImgs.push(entry);
    }
  }
  if (htmlFilePromises.length) {
    for (const pr of htmlFilePromises) {
      const entry = await pr;
      if (entry) addedDocs.push(entry);
    }
  }

  if (!addedImgs.length && !addedDocs.length) {
    if ((htmlImgs.length || htmlFiles.length) && targetTa && plain) {
      const sPos = targetTa.selectionStart ?? targetTa.value.length;
      const ePos = targetTa.selectionEnd ?? targetTa.value.length;
      targetTa.setRangeText(plain, sPos, ePos, 'end');
      targetTa.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (imgFiles.length || htmlImgs.length) window.toast?.('图片读取失败，请重新复制');
    return false;
  }

  let changed = false;
  if (addedImgs.length) {
    const curImgs = Array.isArray(getImages()) ? getImages().slice() : [];
    const remainImgs = Math.max(0, MAX_IDEA_IMAGES - curImgs.length);
    if (remainImgs <= 0) {
      window.toast?.(`最多附带 ${MAX_IDEA_IMAGES} 张图片`);
    } else {
      setImages([...curImgs, ...addedImgs.slice(0, remainImgs)]);
      changed = true;
    }
  }
  if (addedDocs.length && canAttachFiles) {
    const curFiles = Array.isArray(getFiles()) ? getFiles().slice() : [];
    const remainFiles = Math.max(0, MAX_IDEA_FILES - curFiles.length);
    if (remainFiles <= 0) {
      window.toast?.(`最多附带 ${MAX_IDEA_FILES} 个文件`);
    } else {
      setFiles([...curFiles, ...addedDocs.slice(0, remainFiles)]);
      changed = true;
    }
  }
  if ((htmlImgs.length || htmlFiles.length) && targetTa) {
    let cleanText = plain.replace(/\[图片\s*\d+\]/g, '');
    for (const meta of htmlFiles) {
      if (meta?.name) {
        const escName = meta.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        cleanText = cleanText.replace(new RegExp(`@${escName}(?=$|\\s)`, 'g'), '');
      }
    }
    cleanText = cleanText.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (cleanText) {
      const sPos = targetTa.selectionStart ?? targetTa.value.length;
      const ePos = targetTa.selectionEnd ?? targetTa.value.length;
      targetTa.setRangeText(cleanText, sPos, ePos, 'end');
      targetTa.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  if (changed) onChanged?.();
  return true;
}

export function createIdeasDragEngine({ getItems, updateIdea, createIdea, openPopover, isPopoverOpen }) {
  let activeDropEl = null;
  let fabHoverOpenTimer = 0;
  let suppressIdeaImgClickUntil = 0;

  function clearDropTarget() {
    if (fabHoverOpenTimer) { clearTimeout(fabHoverOpenTimer); fabHoverOpenTimer = 0; }
    if (activeDropEl) { activeDropEl.classList.remove('is-idea-drop-hover'); activeDropEl = null; }
  }

  function resolveDropTarget(clientX, clientY, { allowComposer = false, sourceIdeaId = '' } = {}) {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    let stack = [];
    try {
      stack = typeof document.elementsFromPoint === 'function'
        ? document.elementsFromPoint(clientX, clientY)
        : [document.elementFromPoint(clientX, clientY)].filter(Boolean);
    } catch { stack = []; }
    const clean = stack.filter((n) => n && n.nodeType === 1 && !n.closest('.media-drag-ghost'));
    const findMatch = (sel) => {
      for (const n of clean) {
        const hit = n.closest(sel);
        if (hit && !hit.hidden) return hit;
      }
      return null;
    };
    const capCard = findMatch('.ideas-capture-card');
    if (capCard && sourceIdeaId !== '__capture__') return { kind: 'capture', el: capCard };
    const editRow = findMatch('.ideas-row.is-editing');
    if (editRow) {
      const eid = editRow.dataset.ideaId || '__new__';
      if (!sourceIdeaId || eid !== sourceIdeaId) return { kind: 'edit-row', el: editRow, ideaId: eid };
    }
    const activeRow = findMatch('.ideas-row:not(.is-history)');
    if (activeRow) {
      const rid = activeRow.dataset.ideaId || '';
      if (rid && rid !== sourceIdeaId) return { kind: 'row', el: activeRow, ideaId: rid };
    }
    const addBtn = findMatch('.ideas-big-add-btn');
    if (addBtn) return { kind: 'new', el: addBtn };
    const panel = findMatch('.ideas-panel');
    if (panel && !panel.classList.contains('is-history-view')) return { kind: 'new', el: panel };
    const fabBtn = findMatch('#ideasFab');
    if (fabBtn) return { kind: 'fab', el: fabBtn };
    if (allowComposer) {
      const comp = findMatch('#composer');
      if (comp) return { kind: 'composer', el: comp };
    }
    return null;
  }

  function highlightDropTarget(clientX, clientY, opts = {}) {
    const target = resolveDropTarget(clientX, clientY, opts);
    const nextEl = target ? target.el : null;
    if (nextEl !== activeDropEl) {
      if (activeDropEl) activeDropEl.classList.remove('is-idea-drop-hover');
      activeDropEl = nextEl;
      if (activeDropEl) activeDropEl.classList.add('is-idea-drop-hover');
      if (fabHoverOpenTimer) { clearTimeout(fabHoverOpenTimer); fabHoverOpenTimer = 0; }
      if (target?.kind === 'fab' && !isPopoverOpen()) {
        fabHoverOpenTimer = setTimeout(() => {
          fabHoverOpenTimer = 0;
          if (activeDropEl === document.getElementById('ideasFab') && !isPopoverOpen()) openPopover();
        }, 420);
      }
    }
    return target;
  }

  async function normalizeIncomingDropImage(raw) {
    if (!raw) return null;
    if (raw instanceof Blob || raw instanceof File) {
      const name = String(raw.name || 'image.png');
      if (!isImgFile(raw) || Number(raw.size || 0) > MAX_IDEA_FILE_BYTES) return null;
      const dataUrl = await localReadBlobAsDataUrl(raw);
      const comma = dataUrl.indexOf(',');
      if (comma < 0) return null;
      const data = dataUrl.slice(comma + 1).trim();
      const mimeFromUrl = /^data:([^;]+);base64,/.exec(dataUrl)?.[1] || '';
      const finalMime = (raw.type && raw.type.startsWith('image/')) ? raw.type : (mimeFromUrl || 'image/png');
      if (!data || data.length < 16 || !(await localVerifyImageUrl(`data:${finalMime};base64,${data}`))) return null;
      return { id: randId('tmp'), name, mimeType: finalMime, size: Number(raw.size || 0) || estBytes(data), data };
    }
    if (typeof raw === 'object') {
      if (raw.file && raw.url) return { id: raw.id || '', name: raw.name || 'image.png', mimeType: raw.mimeType || 'image/png', size: Number(raw.size || 0), file: raw.file, url: raw.url };
      if (typeof raw.data === 'string' && raw.data.trim().length >= 16) {
        return { id: randId('tmp'), name: raw.name || 'image.png', mimeType: raw.mimeType || 'image/png', size: Number(raw.size || 0) || estBytes(raw.data), data: raw.data.trim() };
      }
      const srcStr = String(raw.src || raw.url || '').trim();
      if (srcStr.startsWith('data:')) {
        const comma = srcStr.indexOf(',');
        if (comma > 0) {
          const data = srcStr.slice(comma + 1).trim();
          const mimeFromUrl = /^data:([^;]+);base64,/.exec(srcStr)?.[1] || 'image/png';
          if (data.length >= 16) return { id: randId('tmp'), name: raw.name || 'image.png', mimeType: raw.mimeType || mimeFromUrl, size: Number(raw.size || 0) || estBytes(data), data };
        }
      }
      if (srcStr) {
        const resolved = await resolveIdeaImageToBase64({ url: srcStr, name: raw.name || 'image.png', mimeType: raw.mimeType || '', size: raw.size || 0 });
        if (resolved) return { id: randId('tmp'), name: resolved.name, mimeType: resolved.mimeType, size: resolved.size, data: resolved.data };
      }
    }
    return null;
  }

  async function normalizeIncomingDropFile(raw) {
    if (!raw || !(raw instanceof Blob || raw instanceof File)) return null;
    if (isImgFile(raw)) return null;
    const name = String(raw.name || 'document');
    const size = Number(raw.size || 0);
    if (size > MAX_IDEA_FILE_BYTES) {
      window.toast?.(`文件「${name}」超过 20 MB，已跳过`, { tone: 'warn' });
      return null;
    }
    const dataUrl = await localReadBlobAsDataUrl(raw);
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    const data = dataUrl.slice(comma + 1).trim();
    if (!data) return null;
    const mimeFromUrl = /^data:([^;]+);base64,/.exec(dataUrl)?.[1] || '';
    return {
      id: randId('f'),
      name,
      mimeType: raw.type || mimeFromUrl || 'application/octet-stream',
      size: size || estBytes(data),
      data,
    };
  }

  async function dropImagesAt(clientX, clientY, rawList, opts = {}) {
    const target = resolveDropTarget(clientX, clientY, opts);
    clearDropTarget();
    if (!target) return false;
    const imgs = [];
    const files = [];
    for (const raw of (Array.isArray(rawList) ? rawList : [rawList])) {
      if (imgs.length < MAX_IDEA_IMAGES) {
        const normImg = await normalizeIncomingDropImage(raw);
        if (normImg) { imgs.push(normImg); continue; }
      }
      if (files.length < MAX_IDEA_FILES) {
        const normFile = await normalizeIncomingDropFile(raw);
        if (normFile) files.push(normFile);
      }
      if (imgs.length >= MAX_IDEA_IMAGES && files.length >= MAX_IDEA_FILES) break;
    }
    if (!imgs.length && !files.length) return false;

    if (target.kind === 'composer') {
      let added = 0;
      for (const im of imgs) {
        const resolved = await resolveIdeaImageToBase64(im);
        if (resolved && typeof window.attachComposerImageData === 'function' && await window.attachComposerImageData(resolved)) added += 1;
      }
      if (added > 0) { window.__agyHaptic?.('select'); return true; }
      return false;
    }
    if (target.kind === 'capture' || target.kind === 'edit-row') {
      let addedImgs = 0;
      let addedFiles = 0;
      if (imgs.length && typeof target.el._agyAddIdeaImages === 'function') addedImgs = target.el._agyAddIdeaImages(imgs) || 0;
      if (files.length && typeof target.el._agyAddIdeaFiles === 'function') addedFiles = target.el._agyAddIdeaFiles(files) || 0;
      if (addedImgs > 0 || addedFiles > 0) {
        window.__agyHaptic?.('select');
        window.toast?.(addedImgs && addedFiles ? '已添加图片与文件' : (addedFiles ? '已添加文件' : '已添加图片'));
        return true;
      }
      return false;
    }
    if (target.kind === 'row' && target.ideaId) {
      const existing = getItems().find((x) => x && x.id === target.ideaId);
      if (existing) {
        const patch = {};
        let addedImgs = 0;
        let addedFiles = 0;
        if (imgs.length) {
          const curImgs = Array.isArray(existing.images) ? existing.images.slice() : [];
          const remain = Math.max(0, MAX_IDEA_IMAGES - curImgs.length);
          if (remain <= 0 && !files.length) { window.toast?.(`最多附带 ${MAX_IDEA_IMAGES} 张图片`); return true; }
          if (remain > 0) {
            addedImgs = Math.min(imgs.length, remain);
            patch.images = serializeIdeaImagesForApi([...curImgs, ...imgs.slice(0, remain)]);
          }
        }
        if (files.length) {
          const curFiles = Array.isArray(existing.files) ? existing.files.slice() : [];
          const remainF = Math.max(0, MAX_IDEA_FILES - curFiles.length);
          if (remainF <= 0 && !addedImgs) { window.toast?.(`最多附带 ${MAX_IDEA_FILES} 个文件`); return true; }
          if (remainF > 0) {
            addedFiles = Math.min(files.length, remainF);
            patch.files = serializeIdeaFilesForApi([...curFiles, ...files.slice(0, remainF)]);
          }
        }
        if (addedImgs > 0 || addedFiles > 0) {
          const updated = await updateIdea(existing.id, patch);
          if (updated) {
            window.__agyHaptic?.('select');
            const label = addedImgs && addedFiles
              ? `已添加 ${addedImgs} 张图片、${addedFiles} 个文件`
              : (addedFiles ? `已添加 ${addedFiles} 个文件` : `已添加 ${addedImgs} 张图片`);
            window.toast?.(label);
            return true;
          }
        }
        return false;
      }
    }
    const created = await createIdea({
      images: imgs,
      files: serializeIdeaFilesForApi(files),
      silentToast: true,
    });
    if (created) { window.__agyHaptic?.('select'); window.toast?.('已拖入收藏夹'); return true; }
    return false;
  }

  function attachImageLongPressDrag(node, getImgData, { sourceIdeaId = '', allowComposer = false, ignoreSelector = '', holdMs = 240 } = {}) {
    if (!node || node.dataset.agyIdeaImgDragBound === '1') return;
    node.dataset.agyIdeaImgDragBound = '1';
    node.addEventListener('click', (ev) => {
      if (Date.now() < suppressIdeaImgClickUntil) { ev.preventDefault(); ev.stopPropagation(); }
    }, true);
    node.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (ignoreSelector && e.target?.closest?.(ignoreSelector)) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const isTouch = e.pointerType === 'touch';
      let active = false;
      let ghost = null;
      let holdTimer = 0;
      let releaseExclusive = null;
      let lastX = startX;
      let lastY = startY;

      const beginDrag = () => {
        if (active || !node.isConnected) return;
        active = true;
        suppressIdeaImgClickUntil = Date.now() + 600;
        window.AgyTouch?.suppressContextMenu?.(900);
        if (!releaseExclusive && window.AgyTouch?.claimExclusiveGesture) releaseExclusive = window.AgyTouch.claimExclusiveGesture();
        window.__agyHaptic?.('longpress');
        const origRect = node.getBoundingClientRect();
        const imgEl = node.querySelector('img') || (node.tagName === 'IMG' ? node : null);
        ghost = document.createElement('div');
        ghost.className = 'media-drag-ghost is-idea-img-ghost';
        const gw = Math.max(48, Math.min(80, Math.round(origRect.width || 60)));
        const gh = Math.max(48, Math.min(80, Math.round(origRect.height || 60)));
        Object.assign(ghost.style, {
          width: `${gw}px`,
          height: `${gh}px`,
          left: `${Math.round(lastX - gw / 2)}px`,
          top: `${Math.round(lastY - gh / 2)}px`,
          transform: 'translate3d(0px, 0px, 0) scale(1.08)',
        });
        if (imgEl?.src) {
          const clone = document.createElement('img');
          clone.src = imgEl.src;
          clone.alt = imgEl.alt || '';
          ghost.appendChild(clone);
        }
        document.body.appendChild(ghost);
        node.classList.add('is-idea-img-dragging');
        document.body.classList.add('is-media-dragging');
        try { node.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        highlightDropTarget(lastX, lastY, { allowComposer, sourceIdeaId });
      };

      const onMove = (mv) => {
        lastX = mv.clientX;
        lastY = mv.clientY;
        const dist = Math.hypot(lastX - startX, lastY - startY);
        if (!active) {
          if (isTouch) { if (dist > 10) { clearTimeout(holdTimer); cleanup(false); } }
          else if (dist >= 8) { clearTimeout(holdTimer); beginDrag(); }
          return;
        }
        if (mv.cancelable) mv.preventDefault();
        if (ghost) {
          ghost.style.left = `${Math.round(lastX - (ghost.offsetWidth || 60) / 2)}px`;
          ghost.style.top = `${Math.round(lastY - (ghost.offsetHeight || 60) / 2)}px`;
        }
        highlightDropTarget(lastX, lastY, { allowComposer, sourceIdeaId });
      };

      const cleanup = (tryDrop) => {
        clearTimeout(holdTimer);
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onCancel, true);
        try { if (node.hasPointerCapture?.(e.pointerId)) node.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        node.classList.remove('is-idea-img-dragging');
        document.body.classList.remove('is-media-dragging');
        if (ghost) { ghost.remove(); ghost = null; }
        if (releaseExclusive) { releaseExclusive(240); releaseExclusive = null; }
        if (active) suppressIdeaImgClickUntil = Date.now() + 360;
        if (tryDrop && active) {
          const descriptor = typeof getImgData === 'function' ? getImgData() : getImgData;
          dropImagesAt(lastX, lastY, [descriptor], { allowComposer, sourceIdeaId }).catch(() => {});
        } else clearDropTarget();
      };

      const onUp = (up) => {
        if (Number.isFinite(up?.clientX) && Number.isFinite(up?.clientY)) { lastX = up.clientX; lastY = up.clientY; }
        cleanup(true);
      };
      const onCancel = () => cleanup(false);

      holdTimer = setTimeout(beginDrag, isTouch ? holdMs : Math.min(200, holdMs));
      window.addEventListener('pointermove', onMove, { capture: true, passive: false });
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onCancel, true);
    });
  }

  return {
    clearDropTarget,
    resolveDropTarget,
    highlightDropTarget,
    normalizeIncomingDropImage,
    dropImagesAt,
    attachImageLongPressDrag,
    isIdeaImgClickSuppressed: () => Date.now() < suppressIdeaImgClickUntil,
  };
}
