/* Scroll memory, path resolution, conflict-safe auto-save queue, and archive tree helpers for doc preview. */

export const DOC_SCROLL_STORAGE_KEY = 'agy_docprev_scroll_v1';
export const EDITABLE_LOCAL_KINDS = new Set(['text', 'xlsx', 'docx']);

let docScrollMemory = null;
let docScrollSaveTimer = 0;

export function loadDocScrollMemory() {
  if (docScrollMemory) return docScrollMemory;
  docScrollMemory = new Map();
  try {
    const parsed = JSON.parse(localStorage.getItem(DOC_SCROLL_STORAGE_KEY) || 'null');
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item[0] === 'string' && item[1] && typeof item[1] === 'object') docScrollMemory.set(item[0], item[1]);
      }
    }
  } catch { /* ignore */ }
  return docScrollMemory;
}

export function flushDocScrollStorage() {
  if (!docScrollMemory) return;
  try { localStorage.setItem(DOC_SCROLL_STORAGE_KEY, JSON.stringify([...docScrollMemory.entries()].slice(-120))); } catch { /* ignore */ }
}

export function scheduleDocScrollStorage() {
  clearTimeout(docScrollSaveTimer);
  docScrollSaveTimer = setTimeout(flushDocScrollStorage, 250);
}

export function resolveDocScrollKey(fileItem) {
  if (!fileItem) return '';
  const p = String(fileItem.savedPath || fileItem.sourcePath || fileItem.localPath || '').trim();
  if (p) return 'path:' + p.replace(/\\/g, '/').toLowerCase();
  const prevUrl = String(fileItem.previewUrl || '').trim();
  if (prevUrl) return 'url:' + prevUrl;
  const u = String(fileItem.url || '').trim();
  if (u) return 'url:' + u;
  const id = String(fileItem.id || '').trim();
  if (id) return 'id:' + id;
  const name = String(fileItem.name || '').trim();
  return name ? 'name:' + name : '';
}

export function captureScrollSnapshot(activeKey, sheetIdx, immediate = false) {
  if (!activeKey) return;
  const body = $('docprevBody');
  if (!body) return;
  const wrap = body.querySelector('.docprev-table-wrap');
  const editor = body.querySelector('.docprev-text-editor');
  const mem = loadDocScrollMemory();
  const prev = mem.get(activeKey) || {};
  const snap = {
    bodyTop: Math.round(body.scrollTop || 0),
    bodyLeft: Math.round(body.scrollLeft || 0),
    wrapTop: wrap ? Math.round(wrap.scrollTop || 0) : 0,
    wrapLeft: wrap ? Math.round(wrap.scrollLeft || 0) : 0,
    editorTop: editor ? Math.round(editor.scrollTop || 0) : 0,
    editorLeft: editor ? Math.round(editor.scrollLeft || 0) : 0,
  };
  mem.delete(activeKey);
  mem.set(activeKey, { ...prev, ...snap, sheetIndex: sheetIdx, sheets: { ...(prev.sheets || {}), [String(sheetIdx)]: snap }, at: Date.now() });
  while (mem.size > 120) { const oldest = mem.keys().next().value; if (oldest) mem.delete(oldest); else break; }
  if (immediate) flushDocScrollStorage();
  else scheduleDocScrollStorage();
}

export function restoreScrollSnapshot(key, sheetIdx, getActiveKey) {
  if (!key) return;
  const saved = loadDocScrollMemory().get(key);
  if (!saved) return;
  const target = (saved.sheets && saved.sheets[String(sheetIdx)]) || saved;
  const apply = () => {
    const body = $('docprevBody');
    if (!body || getActiveKey() !== key) return;
    const wrap = body.querySelector('.docprev-table-wrap');
    const editor = body.querySelector('.docprev-text-editor');
    if (Number.isFinite(target.bodyTop)) body.scrollTop = target.bodyTop;
    if (Number.isFinite(target.bodyLeft)) body.scrollLeft = target.bodyLeft;
    if (wrap) {
      if (Number.isFinite(target.wrapTop)) wrap.scrollTop = target.wrapTop;
      if (Number.isFinite(target.wrapLeft)) wrap.scrollLeft = target.wrapLeft;
    }
    if (editor) {
      if (Number.isFinite(target.editorTop)) editor.scrollTop = target.editorTop;
      if (Number.isFinite(target.editorLeft)) editor.scrollLeft = target.editorLeft;
    }
  };
  requestAnimationFrame(() => requestAnimationFrame(apply));
}

export function resolveLocalContentPath(fileItem, data) {
  const fromUrl = (raw) => {
    const u = String(raw || '');
    if (!u.startsWith('/api/fs/local-file')) return '';
    try { return String(new URL(u, window.location.origin).searchParams.get('path') || '').trim(); } catch { return ''; }
  };
  return String(
    fileItem?._resolvedLocalPath
    || fileItem?.localPath
    || fileItem?.savedPath
    || fileItem?.sourcePath
    || fromUrl(fileItem?.url)
    || fromUrl(data?.url)
    || '',
  ).trim();
}

export function attachmentContentApi(fileItem, data) {
  const url = String(fileItem?.url || '');
  if (url.startsWith('/api/attachments/')) return url + '/content';
  const localPath = resolveLocalContentPath(fileItem, data);
  if (localPath && (!data || EDITABLE_LOCAL_KINDS.has(data.kind))) return '/api/fs/local-content';
  return '';
}

export function resolveFilePreviewUrl(fileItem) {
  if (fileItem?.previewUrl) return String(fileItem.previewUrl);
  const url = String(fileItem?.url || '');
  if (url.startsWith('/api/attachments/')) return url + '/preview';
  const localPath = String(fileItem?.savedPath || fileItem?.sourcePath || fileItem?.localPath || '');
  if (localPath && fileItem?.kind !== 'folder') return '/api/fs/local-preview?path=' + encodeURIComponent(localPath);
  return '';
}

export function computeDocPreviewRelPath(fileItem, data) {
  const localPath = resolveLocalContentPath(fileItem, data);
  const name = String(fileItem?.name || data?.name || '').trim();
  if (localPath) {
    const normPath = localPath.replace(/\\/g, '/');
    const wsCwd = typeof activeWorkspaceCwd === 'function' ? String(activeWorkspaceCwd() || '') : '';
    const normWs = wsCwd.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normWs && normPath.toLowerCase().startsWith(normWs.toLowerCase() + '/')) return normPath.slice(normWs.length + 1);
    return name || normPath;
  }
  return name;
}

export function colIndexToLetters(idx) {
  let n = idx + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s || 'A';
}

export function setDocPreviewSaveState(text, state = '') {
  const node = $('docprevSaveState');
  if (!node) return;
  node.onclick = null;
  node.textContent = text || '';
  node.dataset.state = state;
}

export function setDocPreviewConflictState(onReload, onForceSave) {
  const node = $('docprevSaveState');
  if (!node) return;
  node.onclick = null;
  node.dataset.state = 'error';
  node.textContent = '文件已在外部更新';
  const mk = (lbl, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = lbl;
    b.style.cssText = 'cursor:pointer;text-decoration:underline;margin-left:6px;background:none;border:0;color:inherit;font:inherit;padding:0;';
    b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); });
    return b;
  };
  node.append(mk('重新加载', onReload), mk('覆盖保存', onForceSave));
}

export function handlePlainTextPaste(e, node, singleLine = false) {
  e.preventDefault();
  let text = e.clipboardData?.getData('text/plain') || '';
  if (singleLine) text = text.replace(/[\r\n]+/g, ' ');
  if (document.queryCommandSupported?.('insertText')) { document.execCommand('insertText', false, text); return; }
  const sel = window.getSelection();
  if (!sel?.rangeCount) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const tn = document.createTextNode(text);
  range.insertNode(tn);
  range.setStartAfter(tn);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  node.dispatchEvent(new Event('input', { bubbles: true }));
}

export function buildArchiveTree(rawItems) {
  const rootNode = { name: '', path: '', dir: true, children: new Map() };
  const ensureDir = (parts) => {
    let cur = rootNode;
    let acc = '';
    for (const seg of parts) {
      acc = acc ? `${acc}/${seg}` : seg;
      if (!cur.children.has(seg)) cur.children.set(seg, { name: seg, path: acc, dir: true, children: new Map() });
      cur = cur.children.get(seg);
    }
    return cur;
  };
  const fileItems = [];
  for (const it of rawItems) {
    const parts = String(it.path || '').split('/').filter(Boolean);
    if (!parts.length) continue;
    if (it.dir) ensureDir(parts);
    else {
      const parent = ensureDir(parts.slice(0, -1));
      const fname = parts[parts.length - 1];
      const fNode = { name: fname, path: parts.join('/'), dir: false, size: Number(it.size || 0) };
      parent.children.set(fname, fNode);
      fileItems.push(fNode);
    }
  }
  return { rootNode, fileItems };
}

export function nodeMatchesQuery(node, q) {
  if (!q || node.path.toLowerCase().includes(q)) return true;
  if (node.dir) {
    for (const ch of node.children.values()) if (nodeMatchesQuery(ch, q)) return true;
  }
  return false;
}
