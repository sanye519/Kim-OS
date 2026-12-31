/* ── Composer Draft Persistence (IndexedDB + localStorage) ── */
export const ACTIVE_SID_KEY = 'agy.activeSid.v1';
export const DRAFT_TXT_PREFIX = 'agy.draft.txt.v1.';
let draftDbPromise = null;
let draftSaveTimer = null;
let isRestoringDraft = false;
export const inFlightSendScopes = new Set();

export function serializeDraftImages(imagesList) {
  return (Array.isArray(imagesList) ? imagesList : [])
    .filter((im) => im && typeof im.data === 'string' && im.data.trim().length >= 16)
    .map((im, idx) => ({
      id: im.id,
      ordinal: im.ordinal || (idx + 1),
      label: im.label || `图片 ${idx + 1}`,
      name: im.name || `image-${idx + 1}.png`,
      mimeType: im.mimeType || 'image/png',
      size: im.size || estBase64Bytes(im.data),
      data: im.data,
      ...(im.url ? { url: im.url } : {}),
      ...(typeof im._railOrder === 'number' ? { _railOrder: im._railOrder } : {}),
    }));
}

export function writeDraftRecord(scopeKey, rec) {
  const key = scopeKey || currentDraftScope();
  const text = String(rec?.text || '');
  const images = serializeDraftImages(rec?.images);
  const files = (Array.isArray(rec?.files) ? rec.files : []).filter((f) => f && !f.uploading).map((f) => ({ ...f }));
  const workMode = rec?.workMode && rec.workMode !== 'plan' ? rec.workMode : null;
  const quote = (rec?.quote && typeof rec.quote === 'object' && rec.quote.text)
    ? { text: String(rec.quote.text), sourceMsgId: String(rec.quote.sourceMsgId || '') }
    : null;
  const now = Number(rec?.updatedAt || Date.now());
  try {
    localStorage.setItem(DRAFT_TXT_PREFIX + key, JSON.stringify({ text, workMode, quote, updatedAt: now }));
  } catch { /* ignore */ }
  idbSetDraft({ key, text, images, files, workMode, quote, updatedAt: now }).catch(() => {});
}

export function currentDraftScope() {
  return S.sid ? `s:${S.sid}` : 'draft:new';
}

export function openDraftDb() {
  if (draftDbPromise) return draftDbPromise;
  if (!window.indexedDB) return Promise.resolve(null);
  draftDbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open('agy-cli-drafts', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('drafts')) db.createObjectStore('drafts', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
  return draftDbPromise;
}

export async function idbGetDraft(key) {
  const db = await openDraftDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction('drafts', 'readonly');
      const req = tx.objectStore('drafts').get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

export async function idbSetDraft(record) {
  const db = await openDraftDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction('drafts', 'readwrite');
      tx.objectStore('drafts').put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch { resolve(); }
  });
}

export async function idbDeleteDraft(key) {
  const db = await openDraftDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction('drafts', 'readwrite');
      tx.objectStore('drafts').delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch { resolve(); }
  });
}

export function saveDraftTextSync(scopeKey) {
  const key = scopeKey || currentDraftScope();
  const text = $('input')?.value || '';
  const workMode = S.workMode && S.workMode !== 'plan' ? S.workMode : null;
  const quote = S.pendingQuote?.text ? { text: S.pendingQuote.text, sourceMsgId: S.pendingQuote.sourceMsgId || '' } : null;
  if (!text && !S.pendingImages.length && !S.pendingFiles.length && !workMode && !quote) {
    if (inFlightSendScopes.has(key)) return;
    try { localStorage.removeItem(DRAFT_TXT_PREFIX + key); } catch { /* ignore */ }
    return;
  }
  try {
    localStorage.setItem(DRAFT_TXT_PREFIX + key, JSON.stringify({ text, workMode, quote, updatedAt: Date.now() }));
  } catch { /* ignore */ }
}

let pendingDraftSnapshot = null;

function captureDraftSnapshot(scopeKey) {
  const key = scopeKey || currentDraftScope();
  const text = $('input')?.value || '';
  const images = serializeDraftImages(S.pendingImages);
  const files = S.pendingFiles.filter((f) => f && !f.uploading).map((f) => ({ ...f }));
  const workMode = S.workMode && S.workMode !== 'plan' ? S.workMode : null;
  const quote = S.pendingQuote?.text ? { text: S.pendingQuote.text, sourceMsgId: S.pendingQuote.sourceMsgId || '' } : null;
  const empty = !text && !images.length && !files.length && !workMode && !quote;
  return {
    key,
    empty,
    record: empty ? null : { text, images, files, workMode, quote, updatedAt: Date.now() },
  };
}

function flushPendingDraftSnapshot() {
  if (draftSaveTimer) { clearTimeout(draftSaveTimer); draftSaveTimer = null; }
  const snap = pendingDraftSnapshot;
  pendingDraftSnapshot = null;
  if (!snap) return;
  if (snap.empty) {
    if (inFlightSendScopes.has(snap.key)) return;
    try { localStorage.removeItem(DRAFT_TXT_PREFIX + snap.key); } catch { /* ignore */ }
    idbDeleteDraft(snap.key).catch(() => {});
    return;
  }
  writeDraftRecord(snap.key, snap.record);
}

export function saveDraftNow(scopeKey) {
  if (draftSaveTimer) { clearTimeout(draftSaveTimer); draftSaveTimer = null; }
  pendingDraftSnapshot = null;
  const snap = captureDraftSnapshot(scopeKey);
  if (snap.empty) {
    if (inFlightSendScopes.has(snap.key)) return;
    try { localStorage.removeItem(DRAFT_TXT_PREFIX + snap.key); } catch { /* ignore */ }
    idbDeleteDraft(snap.key).catch(() => {});
    return;
  }
  writeDraftRecord(snap.key, snap.record);
}

export function scheduleSaveDraft() {
  if (isRestoringDraft) return;
  const scope = currentDraftScope();
  saveDraftTextSync(scope);
  // 立即快照当前会话的草稿内容，防止 120ms 内快速切会话后闭包误读新输入框覆盖旧会话草稿
  pendingDraftSnapshot = captureDraftSnapshot(scope);
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    flushPendingDraftSnapshot();
  }, 120);
}

export function clearDraftScope(scopeKey) {
  const key = scopeKey || currentDraftScope();
  if (pendingDraftSnapshot?.key === key) {
    pendingDraftSnapshot = null;
    if (draftSaveTimer) { clearTimeout(draftSaveTimer); draftSaveTimer = null; }
  }
  try { localStorage.removeItem(DRAFT_TXT_PREFIX + key); } catch { /* ignore */ }
  idbDeleteDraft(key).catch(() => {});
}

export async function restoreDraftScope(scopeKey, force = false) {
  // 切到目标会话前先把上一个会话挂起的草稿快照立刻落盘，绝不丢稿也不串台
  flushPendingDraftSnapshot();
  const key = scopeKey || currentDraftScope();
  let lsRec = null;
  try {
    const raw = localStorage.getItem(DRAFT_TXT_PREFIX + key);
    if (raw) lsRec = JSON.parse(raw);
  } catch { /* ignore */ }
  const idbRec = await idbGetDraft(key);
  let rec = null;
  if (lsRec && idbRec) {
    rec = (Number(lsRec.updatedAt || 0) >= Number(idbRec.updatedAt || 0))
      ? {
          ...idbRec,
          text: lsRec.text ?? idbRec.text,
          workMode: lsRec.workMode ?? idbRec.workMode,
          quote: lsRec.quote ?? idbRec.quote,
          updatedAt: lsRec.updatedAt,
        }
      : idbRec;
  } else {
    rec = lsRec || idbRec;
  }
  if (!rec) return;
  if (!force && currentDraftScope() !== key) return;
  const inp = $('input');
  if (!inp) return;
  if (inp.value || S.pendingImages.length || S.pendingFiles.length || S.pendingQuote) return;

  isRestoringDraft = true;
  try {
    S.pendingImages = Array.isArray(rec.images)
      ? rec.images.filter((im) => im && typeof im.data === 'string' && im.data.trim().length >= 16 && im.mimeType).map((im, idx) => ({
        id: im.id || (nextAttId('att')),
        ordinal: idx + 1,
        label: im.label || `图片 ${idx + 1}`,
        name: im.name || `image-${idx + 1}.png`,
        mimeType: im.mimeType,
        size: im.size || estBase64Bytes(im.data),
        data: im.data,
        ...(im.url ? { url: im.url } : {}),
        ...(typeof im._railOrder === 'number' ? { _railOrder: im._railOrder } : {}),
      }))
      : [];
    S.pendingFiles = Array.isArray(rec.files) ? rec.files.slice() : [];
    S.pendingQuote = (rec.quote && rec.quote.text)
      ? { text: String(rec.quote.text), sourceMsgId: String(rec.quote.sourceMsgId || '') }
      : null;
    if (rec.workMode && S.workMode !== rec.workMode) {
      S.workMode = rec.workMode;
      renderWorkModeRow();
    }
    renderQuoteDock();
    renderAttChips();
    inp.value = String(rec.text || '');
    syncEditorTrailingSentinel(inp);
    syncEditorHeightAndScroll(inp);
    syncSendReady();
  } finally {
    isRestoringDraft = false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    try { saveDraftNow(currentDraftScope()); } catch { /* ignore */ }
  });
  window.addEventListener('beforeunload', () => {
    try { saveDraftNow(currentDraftScope()); } catch { /* ignore */ }
  });

  Object.defineProperty(window, 'isRestoringDraft', { get: () => isRestoringDraft, set: (v) => { isRestoringDraft = v; }, configurable: true });
  Object.assign(window, {
    ACTIVE_SID_KEY,
    DRAFT_TXT_PREFIX,
    inFlightSendScopes,
    serializeDraftImages,
    writeDraftRecord,
    currentDraftScope,
    openDraftDb,
    idbGetDraft,
    idbSetDraft,
    idbDeleteDraft,
    saveDraftTextSync,
    saveDraftNow,
    scheduleSaveDraft,
    clearDraftScope,
    restoreDraftScope,
  });
}
