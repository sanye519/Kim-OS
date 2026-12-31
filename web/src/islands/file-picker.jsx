import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { renderReactHost } from '../shared/hosts.js';

const LAST_DIR_KEY = 'agy.filePicker.lastDir.v1';
const VIEW_KEY = 'agy.filePicker.view.v1';
const SORT_KEY = 'agy.filePicker.sort.v1';
const CACHE_TTL_MS = 20000;
const HOVER_PREWARM_MS = 120;
const NAV_DBLCLICK_GUARD_MS = 260;

const readPref = (k, fb) => { try { const v = localStorage.getItem(k); return v == null ? fb : v; } catch { return fb; } };
const writePref = (k, v) => { try { if (v == null || v === '') localStorage.removeItem(k); else localStorage.setItem(k, String(v)); } catch { /* ignore */ } };
const activeCwd = () => { try { return typeof S === 'object' && S ? String(S.currentCwd || S.draftCwd || S.serverSettings?.cwd || '').trim() : ''; } catch { return ''; } };
const normKey = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase();
const cacheKeyFor = (p, cwd) => `${normKey(p || '__default__')}|${normKey(cwd || '')}`;

function formatSize(bytes) {
  const b = Number(bytes || 0);
  if (!b || b < 0) return '0 B';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(b < 10 * 1024 ? 1 : 0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(ms) {
  if (!ms) return '';
  try {
    const d = new Date(ms); const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.getFullYear() === now.getFullYear()) return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  } catch { return ''; }
}

function estimateEntryTokens(entry) {
  if (!entry || entry.dir) return { tokens: 0, heavy: false };
  const size = Math.max(0, Number(entry.size || 0));
  const ext = String(entry.ext || '').replace(/^\./, '').toLowerCase();
  const kind = String(entry.kind || 'file');
  if (entry.isImage || kind === 'image') return { tokens: size > 4 * 1024 * 1024 ? 1600 : 1200, heavy: false };
  if (ext === 'pdf' || /^(docx?|xlsx?|pptx?|odt|ods|odp)$/.test(ext)) { const est = Math.max(200, Math.round(size / 12)); return { tokens: est, heavy: est >= 20000 }; }
  if (kind === 'video' || kind === 'audio' || kind === 'archive' || /^(zip|rar|7z|tar|gz|tgz|mp4|mov|mp3|wav)$/.test(ext)) {
    return { tokens: Math.min(2000, Math.max(120, Math.round(size / 200))), heavy: size >= 15 * 1024 * 1024 };
  }
  const est = Math.max(10, Math.round(size / 3));
  return { tokens: est, heavy: size >= 200 * 1024 || est >= 20000 };
}

function formatApproxTokens(n) {
  const v = Math.max(0, Math.round(Number(n || 0)));
  if (v >= 100000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k`;
  return String(v);
}

function fileBadgeMeta(entry) {
  const ext = String(entry.ext || '').replace(/^\./, '').toLowerCase();
  const kind = String(entry.kind || 'file');
  if (ext === 'pdf' || kind === 'pdf') return { label: 'PDF', color: '#e11d48', tint: 'rgba(225, 29, 72, .11)' };
  if (/^(docx?|rtf|odt)$/.test(ext)) return { label: ext === 'doc' ? 'DOC' : 'DOCX', color: '#2563eb', tint: 'rgba(37, 99, 235, .11)' };
  if (/^(xlsx?|csv|tsv|ods)$/.test(ext)) return { label: ext.toUpperCase().slice(0, 4), color: '#16a34a', tint: 'rgba(22, 163, 74, .11)' };
  if (/^(pptx?|odp)$/.test(ext)) return { label: ext.toUpperCase().slice(0, 4), color: '#ea580c', tint: 'rgba(234, 88, 12, .11)' };
  if (kind === 'archive' || /^(zip|rar|7z|tar|gz|tgz)$/.test(ext)) return { label: (ext || 'ZIP').toUpperCase().slice(0, 4), color: '#7c3aed', tint: 'rgba(124, 58, 237, .11)' };
  if (kind === 'video') return { label: (ext || 'VID').toUpperCase().slice(0, 4), color: '#db2777', tint: 'rgba(219, 39, 119, .11)' };
  if (kind === 'audio') return { label: (ext || 'AUD').toUpperCase().slice(0, 4), color: '#0d9488', tint: 'rgba(13, 148, 136, .11)' };
  if (kind === 'code') return { label: (ext || 'CODE').toUpperCase().slice(0, 4), color: '#4f46e5', tint: 'rgba(79, 70, 229, .11)' };
  if (ext === 'md' || ext === 'markdown') return { label: 'MD', color: '#0f172a', tint: 'rgba(15, 23, 42, .08)' };
  if (ext === 'txt' || ext === 'log') return { label: ext.toUpperCase(), color: '#475569', tint: 'rgba(71, 85, 105, .10)' };
  return { label: ext ? ext.toUpperCase().slice(0, 4) : 'FILE', color: '#52525b', tint: 'rgba(82, 82, 91, .10)' };
}

const PLACE_PATHS = {
  workspace: <><rect x="3" y="4" width="14" height="12" rx="2.5" /><path d="M7 9l2 2-2 2M11 13h2.5" /></>,
  desktop: <><rect x="2.5" y="3.5" width="15" height="10.5" rx="2" /><path d="M7.5 16.5h5M10 14v2.5" /></>,
  downloads: <path d="M10 3.5v9M6.5 9.5L10 13l3.5-3.5M4 15.5h12" />,
  documents: <><path d="M6 2.8h5.5L15.5 6.8v10.4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3.8a1 1 0 0 1 1-1z" /><path d="M11.2 2.8v4.2h4.3M7.5 10.5h5M7.5 13.5h3.5" /></>,
  pictures: <><rect x="3" y="3.5" width="14" height="13" rx="2.2" /><circle cx="7.5" cy="7.8" r="1.25" /><path d="M3.5 14l3.8-3.6a1 1 0 0 1 1.4 0l2.2 2.1 1.8-1.7a1 1 0 0 1 1.4 0L16.8 13.5" /></>,
  home: <><path d="M3.2 9.4L10 3.6l6.8 5.8" /><path d="M5.2 8.2v8a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1v-8" /></>,
  drive: <><rect x="3" y="5.5" width="14" height="9" rx="2.2" /><path d="M3.5 11.2h13" /><circle cx="14" cy="12.8" r=".8" fill="currentColor" stroke="none" /></>,
};

const PlaceIcon = ({ kind }) => (
  <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
    {PLACE_PATHS[kind] || PLACE_PATHS.home}
  </svg>
);

const EntryVisual = memo(function EntryVisual({ entry, isList }) {
  const [imgErr, setImgErr] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const cls = isList ? 'fp-list-ico' : 'fp-tile-visual';
  const chk = !entry.dir && !isList && (
    <span className="fp-check-dot" aria-hidden="true">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 8.3L6.6 11.4 12.6 5.2" /></svg>
    </span>
  );
  if (entry.dir) {
    return (
      <div className={`${cls} is-folder`}>
        <svg className="fp-folder-svg" viewBox="0 0 64 54" fill="none" aria-hidden="true">
          <path d="M5 12.5C5 9.46 7.46 7 10.5 7h14.4c1.66 0 3.22.76 4.25 2.06l2.35 2.94h22c3.04 0 5.5 2.46 5.5 5.5V41.5c0 3.04-2.46 5.5-5.5 5.5h-43C7.46 47 5 44.54 5 41.5V12.5z" fill="#f59e0b" />
          <path d="M5 17.5C5 15.01 7.01 13 9.5 13h45c2.49 0 4.5 2.01 4.5 4.5V41.5c0 3.04-2.46 5.5-5.5 5.5h-43C7.46 47 5 44.54 5 41.5V17.5z" fill="#fbbf24" />
          <path d="M9.5 14h45c1.93 0 3.5 1.57 3.5 3.5v1.2H6v-1.2C6 15.57 7.57 14 9.5 14z" fill="rgba(255,255,255,.32)" />
        </svg>
      </div>
    );
  }
  if (entry.isImage && entry.thumbUrl) {
    return (
      <div className={`${cls} is-image`}>
        <div className={`fp-thumb-frame${imgErr ? ' is-fallback' : ''}`}>
          {imgErr ? <PlaceIcon kind="pictures" /> : (
            <img
              className={`fp-thumb-img${loaded ? ' is-loaded' : ''}`}
              alt=""
              decoding="async"
              loading="lazy"
              src={entry.thumbUrl}
              onLoad={() => setLoaded(true)}
              onError={() => setImgErr(true)}
            />
          )}
        </div>
        {chk}
      </div>
    );
  }
  const meta = fileBadgeMeta(entry);
  return (
    <div className={`${cls} is-doc`}>
      <svg className="fp-doc-svg" viewBox="0 0 56 66" fill="none" aria-hidden="true">
        <path className="fp-doc-sheet" d="M8 6.5C8 4.01 10.01 2 12.5 2h22.2c1.2 0 2.35.48 3.2 1.33l8.77 8.77c.85.85 1.33 2 1.33 3.2V59.5c0 2.49-2.01 4.5-4.5 4.5h-31C10.01 64 8 61.99 8 59.5v-53z" />
        <path className="fp-doc-fold" d="M35 2.4V11c0 1.66 1.34 3 3 3h8.6" />
        <rect x="14.5" y="22" width="18" height="2.6" rx="1.3" className="fp-doc-line" />
        <rect x="14.5" y="28.5" width="26" height="2.6" rx="1.3" className="fp-doc-line" />
        <rect x="14.5" y="35" width="20" height="2.6" rx="1.3" className="fp-doc-line" />
      </svg>
      <span className="fp-doc-badge" style={{ '--fp-badge-color': meta.color, '--fp-badge-tint': meta.tint }}>{meta.label}</span>
      {chk}
    </div>
  );
});

/* ── Shared Store ── */
const state = {
  open: false,
  attaching: false,
  loadingSkeleton: false,
  errorText: '',
  currentPath: '',
  parentPath: null,
  breadcrumbs: [],
  places: [],
  drives: [],
  entries: [],
  filterText: '',
  viewMode: readPref(VIEW_KEY, 'grid') === 'list' ? 'list' : 'grid',
  sortMode: ['mtime', 'name', 'size'].includes(readPref(SORT_KEY, 'mtime')) ? readPref(SORT_KEY, 'mtime') : 'mtime',
  selected: new Map(),
  history: [],
  historyIdx: -1,
  navigatedAt: 0,
  reqSeq: 0,
  abortCtrl: null,
  prewarmTimer: 0,
  prewarmAbort: null,
  skeletonTimer: 0,
  cache: new Map(),
  version: 0,
  snapTick: 0,
};
const listeners = new Set();
const notify = () => { state.version += 1; for (const fn of listeners) fn(state.version); };

async function fetchBrowseData(targetPath, { fallback = false, signal = null, force = false } = {}) {
  const cwd = activeCwd();
  const key = cacheKeyFor(targetPath, cwd);
  const cached = state.cache.get(key);
  if (!force && cached && (Date.now() - cached.ts) < CACHE_TTL_MS) return cached.data;
  const qs = new URLSearchParams();
  if (targetPath) qs.set('path', targetPath);
  if (cwd) qs.set('cwd', cwd);
  if (fallback) qs.set('fallback', '1');
  const res = await fetch(`/api/fs/browse?${qs.toString()}`, { credentials: 'same-origin', signal: signal || undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) { const err = new Error(data.error || `无法读取目录 (${res.status})`); err.status = res.status; throw err; }
  state.cache.set(key, { ts: Date.now(), data });
  if (data.path) state.cache.set(cacheKeyFor(data.path, cwd), { ts: Date.now(), data });
  if (state.cache.size > 24) { const first = state.cache.keys().next().value; if (first) state.cache.delete(first); }
  return data;
}

function applyPayload(data, { pushHistory = true } = {}) {
  state.currentPath = data.path || '';
  state.parentPath = data.parent || null;
  state.breadcrumbs = Array.isArray(data.breadcrumbs) ? data.breadcrumbs : [];
  state.places = Array.isArray(data.places) ? data.places : [];
  state.drives = Array.isArray(data.drives) ? data.drives : [];
  state.entries = Array.isArray(data.entries) ? data.entries : [];
  state.loadingSkeleton = false;
  state.errorText = '';
  state.selected = new Map();
  state.filterText = '';
  if (state.currentPath) {
    writePref(LAST_DIR_KEY, state.currentPath);
    if (pushHistory && normKey(state.history[state.historyIdx]) !== normKey(state.currentPath)) {
      state.history = state.history.slice(0, state.historyIdx + 1);
      state.history.push(state.currentPath);
      state.historyIdx = state.history.length - 1;
    }
  }
  state.navigatedAt = Date.now();
  state.snapTick += 1;
  notify();
}

async function navigateTo(targetPath, { pushHistory = true, fallback = false, force = false } = {}) {
  if (state.abortCtrl) { try { state.abortCtrl.abort(); } catch { /* ignore */ } }
  clearTimeout(state.skeletonTimer);
  const seq = ++state.reqSeq;
  const ctrl = new AbortController();
  state.abortCtrl = ctrl;
  const cwd = activeCwd();
  const cached = state.cache.get(cacheKeyFor(targetPath, cwd));
  if (force || !cached || (Date.now() - cached.ts) >= CACHE_TTL_MS) {
    state.skeletonTimer = setTimeout(() => { if (state.open && state.reqSeq === seq) { state.loadingSkeleton = true; state.errorText = ''; notify(); } }, 150);
  }
  try {
    const data = await fetchBrowseData(targetPath, { fallback, signal: ctrl.signal, force });
    if (seq !== state.reqSeq) return;
    clearTimeout(state.skeletonTimer);
    applyPayload(data, { pushHistory });
  } catch (err) {
    if (err?.name === 'AbortError' || seq !== state.reqSeq) return;
    clearTimeout(state.skeletonTimer);
    state.loadingSkeleton = false;
    state.errorText = err?.message || '无法读取目录';
    notify();
  }
}

async function attachSelectedPaths(paths) {
  if (state.attaching || !Array.isArray(paths) || !paths.length) return;
  state.attaching = true;
  notify();
  try {
    const res = await fetch('/api/attachments/from-local', {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paths }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `附加文件失败 (${res.status})`);
    if (Array.isArray(data.warnings) && data.warnings.length && typeof toast === 'function') toast(data.warnings[0]);
    for (const it of (Array.isArray(data.files) ? data.files : [])) {
      if (typeof attachServerClipboardItem === 'function') await attachServerClipboardItem(it);
    }
    state.selected = new Map();
    state.attaching = false;
    closeFilePickerModal();
    requestAnimationFrame(() => window.focusIfDesktop?.($('input'), { preventScroll: true }));
  } catch (err) {
    state.attaching = false;
    notify();
    if (typeof toast === 'function') toast(err?.message || '附加文件失败');
  }
}

function getSortedFiltered() {
  const q = state.filterText.trim().toLowerCase();
  const list = q ? state.entries.filter((it) => String(it.name || '').toLowerCase().includes(q)) : state.entries.slice();
  return list.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    if (state.sortMode === 'name') return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
    if (state.sortMode === 'size') return (b.size - a.size) || a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
    return (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
  });
}

function FilePickerDialog() {
  const [, setVer] = useState(state.version);
  const [renderLimit, setRenderLimit] = useState(120);
  const [scrolled, setScrolled] = useState(false);
  const dialogRef = useRef(null);
  const sideScrollRef = useRef(null);
  const indRef = useRef(null);
  const crumbsRef = useRef(null);
  const viewportRef = useRef(null);
  const sentinelRef = useRef(null);
  const searchRef = useRef(null);

  useEffect(() => { listeners.add(setVer); return () => { listeners.delete(setVer); }; }, []);

  const updateInd = (instant) => {
    const ind = indRef.current; const sc = sideScrollRef.current;
    if (!ind || !sc) return;
    const active = sc.querySelector('.fp-side-item.is-active');
    if (!active) { ind.style.opacity = '0'; return; }
    const hr = sc.getBoundingClientRect(); const ir = active.getBoundingClientRect();
    if (!ir.height) return;
    if (instant) ind.style.transition = 'none';
    ind.style.opacity = '1';
    ind.style.width = `${Math.round(ir.width)}px`;
    ind.style.height = `${Math.round(ir.height)}px`;
    ind.style.transform = `translate3d(${Math.round(ir.left - hr.left + sc.scrollLeft)}px, ${Math.round(ir.top - hr.top + sc.scrollTop)}px, 0)`;
    if (instant) { void ind.offsetWidth; ind.style.transition = ''; }
  };

  useLayoutEffect(() => {
    if (!state.open) return;
    updateInd(false);
    if (crumbsRef.current) crumbsRef.current.scrollLeft = crumbsRef.current.scrollWidth;
  }, [state.open, state.currentPath, state.places, state.drives]);

  useEffect(() => {
    if (viewportRef.current) viewportRef.current.scrollTop = 0;
    setScrolled(false);
  }, [state.snapTick]);

  useEffect(() => {
    if (state.open) requestAnimationFrame(() => window.focusIfDesktop?.(dialogRef.current, { preventScroll: true }));
    const sc = sideScrollRef.current;
    if (!sc || typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(() => { if (state.open) updateInd(true); });
    ro.observe(sc);
    return () => ro.disconnect();
  }, [state.open]);

  const items = useMemo(() => getSortedFiltered(), [state.entries, state.filterText, state.sortMode]);
  useEffect(() => {
    setRenderLimit(120);
  }, [state.currentPath, state.filterText, state.sortMode]);

  useEffect(() => {
    if (items.length <= renderLimit) return undefined;
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver !== 'function') {
      setRenderLimit((n) => Math.min(items.length, n + 120));
      return undefined;
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((x) => x.isIntersecting)) setRenderLimit((n) => Math.min(items.length, n + 120));
    }, { root: viewportRef.current, rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [items.length, renderLimit, state.open]);

  const shownItems = items.length > renderLimit ? items.slice(0, renderLimit) : items;
  const curKey = normKey(state.currentPath);
  const isList = state.viewMode === 'list';
  const count = state.selected.size;
  const sortLabels = { mtime: '最新', name: '名称', size: '大小' };

  let totalTokens = 0, hasHeavy = false;
  for (const e of state.selected.values()) { const est = estimateEntryTokens(e); totalTokens += est.tokens; if (est.heavy) hasHeavy = true; }
  const isHeavy = hasHeavy || totalTokens >= 25000;

  const onKeyDown = (e) => {
    if (!state.open) return;
    const inSearch = document.activeElement === searchRef.current;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (state.filterText) { state.filterText = ''; notify(); return; }
      closeFilePickerModal();
    } else if (e.key === 'Enter' && !inSearch && state.selected.size > 0) {
      e.preventDefault(); attachSelectedPaths([...state.selected.keys()]);
    } else if (e.key === 'Backspace' && !inSearch && state.parentPath) {
      e.preventDefault(); navigateTo(state.parentPath);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && !inSearch) {
      e.preventDefault();
      const next = new Map(state.selected);
      for (const it of items) if (!it.dir) next.set(it.path, it);
      state.selected = next; notify();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault(); searchRef.current?.focus(); searchRef.current?.select();
    }
  };

  return (
    <section ref={dialogRef} className="fp-dialog" role="dialog" aria-modal="true" aria-label="选择文件" tabIndex={-1} onKeyDown={onKeyDown}>
      <aside className="fp-sidebar">
        <div ref={sideScrollRef} className="fp-side-scroll" onScroll={() => updateInd(true)}>
          <div ref={indRef} className="fp-side-indicator" aria-hidden="true" />
          <div className="fp-side-group">
            {state.places.map((pl) => (
              <button key={pl.path} type="button" className={`fp-side-item${normKey(pl.path) === curKey ? ' is-active' : ''}`} data-path={pl.path} onClick={() => navigateTo(pl.path)}>
                <span className="fp-side-ico"><PlaceIcon kind={pl.icon} /></span>
                <span className="fp-side-label">{pl.name}</span>
              </button>
            ))}
          </div>
          <div className="fp-side-group fp-drives-group" hidden={!state.drives.length}>
            {state.drives.map((dr) => (
              <button key={dr.path} type="button" className={`fp-side-item${normKey(dr.path) === curKey ? ' is-active' : ''}`} data-path={dr.path} onClick={() => navigateTo(dr.path)}>
                <span className="fp-side-ico"><PlaceIcon kind="drive" /></span>
                <span className="fp-side-label">{dr.name}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="fp-side-footer">
          <button type="button" className="fp-float-pill-btn fp-native-pill" title="打开本机原生文件选择框" onClick={() => { closeFilePickerModal(); $('imgPicker')?.click(); }}>本机弹窗</button>
        </div>
      </aside>
      <div className="fp-main">
        <header className={`fp-header${scrolled ? ' is-scrolled' : ''}`}>
          <div className="fp-head-left">
            <div className="fp-nav-group">
              <button type="button" className="fp-pill-seg fp-ico-seg" title="返回" aria-label="返回" disabled={state.historyIdx <= 0} onClick={() => {
                if (state.historyIdx <= 0) return;
                state.historyIdx -= 1;
                const prev = state.history[state.historyIdx];
                if (prev) navigateTo(prev, { pushHistory: false, fallback: true });
              }}>
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12.5 4.8L7.3 10l5.2 5.2" /></svg>
              </button>
              <button type="button" className="fp-pill-seg fp-ico-seg" title="上一级文件夹" aria-label="上一级文件夹" disabled={!state.parentPath} onClick={() => state.parentPath && navigateTo(state.parentPath)}>
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M10 15V5.2M5.5 9.5L10 5l4.5 4.5" /></svg>
              </button>
            </div>
            <nav ref={crumbsRef} className="fp-crumbs" aria-label="当前路径">
              {state.breadcrumbs.map((seg, idx) => {
                const isLast = idx === state.breadcrumbs.length - 1;
                return (
                  <span key={seg.path} style={{ display: 'contents' }}>
                    {idx > 0 && <span className="fp-crumb-sep">/</span>}
                    <button type="button" className={`fp-crumb-btn${isLast ? ' is-current' : ''}`} title={seg.path} onClick={() => !isLast && navigateTo(seg.path)}>{seg.name}</button>
                  </span>
                );
              })}
            </nav>
          </div>
          <div className="fp-head-center">
            <div className={`fp-search-pill${state.filterText ? ' has-value' : ''}`} onClick={(e) => { if (!e.target.classList?.contains('fp-search-clear')) searchRef.current?.focus(); }}>
              <svg className="fp-search-ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="9" cy="9" r="5.5" /><path d="M13.2 13.2L17 17" /></svg>
              <input ref={searchRef} type="search" className="fp-search-input" autoComplete="off" spellCheck={false} aria-label="筛选当前目录" value={state.filterText} onChange={(e) => { state.filterText = e.target.value; notify(); }} />
              <button type="button" className="fp-search-clear" hidden={!state.filterText} aria-label="清空筛选" onClick={() => { state.filterText = ''; notify(); searchRef.current?.focus(); }}>×</button>
            </div>
          </div>
          <div className="fp-head-right">
            <button type="button" className="fp-pill-seg fp-sort-seg" title="切换排序方式" onClick={() => {
              const order = ['mtime', 'name', 'size'];
              state.sortMode = order[(order.indexOf(state.sortMode) + 1) % order.length];
              writePref(SORT_KEY, state.sortMode); notify();
            }}>
              {sortLabels[state.sortMode] || '最新'}
            </button>
            <button type="button" className="fp-pill-seg fp-ico-seg fp-view-seg" aria-label="切换视图" title={state.viewMode === 'grid' ? '切换为列表视图' : '切换为大图标视图'} onClick={() => {
              state.viewMode = state.viewMode === 'grid' ? 'list' : 'grid';
              writePref(VIEW_KEY, state.viewMode); notify();
            }}>
              {state.viewMode === 'grid'
                ? <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"><path d="M4 5.5h12M4 10h12M4 14.5h12" /></svg>
                : <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"><rect x="3.5" y="3.5" width="5.2" height="5.2" rx="1.2" /><rect x="11.3" y="3.5" width="5.2" height="5.2" rx="1.2" /><rect x="3.5" y="11.3" width="5.2" height="5.2" rx="1.2" /><rect x="11.3" y="11.3" width="5.2" height="5.2" rx="1.2" /></svg>}
            </button>
            <button type="button" className="fp-close-btn" title="关闭 (Esc)" aria-label="关闭" onClick={closeFilePickerModal}>×</button>
          </div>
        </header>
        <div
          ref={viewportRef}
          className="fp-viewport"
          onScroll={(e) => { const next = e.currentTarget.scrollTop > 4; setScrolled((prev) => (prev === next ? prev : next)); }}
          onClick={(e) => { if ((e.target === e.currentTarget || e.target.classList?.contains('fp-entries')) && state.selected.size) { state.selected = new Map(); notify(); } }}
        >
          <div className={`fp-entries${state.errorText ? '' : (state.loadingSkeleton ? ' is-grid is-skeleton' : (isList ? ' is-list' : ' is-grid'))}`}>
            {state.errorText ? (
              <div className="fp-empty"><div className="fp-empty-title">{state.errorText}</div></div>
            ) : state.loadingSkeleton ? (
              Array.from({ length: 12 }, (_, i) => <div key={i} className="fp-sk-tile"><div className="fp-sk-ico" /><div className="fp-sk-pill" /></div>)
            ) : !items.length ? (
              <div className="fp-empty">
                <div className="fp-empty-ico"><PlaceIcon kind={state.filterText.trim() ? 'documents' : 'home'} /></div>
                <div className="fp-empty-title">{state.filterText.trim() ? '无匹配文件' : '空文件夹'}</div>
              </div>
            ) : shownItems.map((entry) => {
              const sel = !entry.dir && state.selected.has(entry.path);
              return (
                <button
                  key={entry.path}
                  type="button"
                  className={`${isList ? 'fp-list-row' : 'fp-tile'}${sel ? ' is-selected' : ''}`}
                  data-entry-path={entry.path}
                  data-is-dir={entry.dir ? '1' : '0'}
                  aria-selected={sel ? 'true' : 'false'}
                  title={entry.dir ? entry.name : `${entry.name}\n${formatSize(entry.size)}${entry.mtimeMs ? ` · ${formatDate(entry.mtimeMs)}` : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (Date.now() - state.navigatedAt < NAV_DBLCLICK_GUARD_MS) return;
                    if (entry.dir) { navigateTo(entry.path); return; }
                    const next = new Map(state.selected);
                    if (next.has(entry.path)) next.delete(entry.path); else next.set(entry.path, entry);
                    state.selected = next; notify();
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if (Date.now() - state.navigatedAt < NAV_DBLCLICK_GUARD_MS) return;
                    if (entry.dir) navigateTo(entry.path); else attachSelectedPaths([entry.path]);
                  }}
                >
                  <EntryVisual entry={entry} isList={isList} />
                  <span className="fp-name-pill"><span className="fp-name-text">{entry.name}</span></span>
                  {isList && <><span className="fp-list-meta fp-list-size">{entry.dir ? '—' : formatSize(entry.size)}</span><span className="fp-list-meta fp-list-date">{formatDate(entry.mtimeMs)}</span></>}
                </button>
              );
            })}
          </div>
          {!state.loadingSkeleton && items.length > renderLimit && <div ref={sentinelRef} className="fp-load-more-sentinel" aria-hidden="true" />}
        </div>
        <footer className="fp-footer">
          <div className="fp-footer-right">
            <span className={`fp-ctx-pill${isHeavy ? ' is-heavy' : ''}`} hidden={count === 0} title={isHeavy ? '所选文件预计占用较高上下文，建议只传关键文件或发路径让 AI 按需读取' : '已选文件预计占用的对话上下文量'}>
              {isHeavy && <span className="fp-ctx-dot" aria-hidden="true" />}
              {count > 0 ? (isHeavy ? `≈ ${formatApproxTokens(totalTokens)} · 偏大` : `≈ ${formatApproxTokens(totalTokens)} 上下文`) : ''}
            </span>
            <button type="button" className="fp-float-pill-btn fp-clear-btn" hidden={count === 0} onClick={() => { state.selected = new Map(); notify(); }}>取消选择</button>
            <button type="button" className="fp-primary-pill" disabled={state.attaching || count === 0} onClick={() => { const p = [...state.selected.keys()]; if (p.length) attachSelectedPaths(p); }}>
              {state.attaching ? '添加中…' : (count > 0 ? `添加 ${count} 个文件` : '添加文件')}
            </button>
          </div>
        </footer>
      </div>
    </section>
  );
}

function ensureMounted() {
  const modal = $('filePickerModal');
  if (!modal) return null;
  if (modal.dataset.fpStubOpen) delete modal.dataset.fpStubOpen;
  if (!modal.__agyFpBound) {
    modal.__agyFpBound = true;
    modal.innerHTML = '';
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) closeFilePickerModal(); });
    renderReactHost(modal, <FilePickerDialog />, { clearFirst: false });
  }
  return modal;
}

function prewarmFilePicker(opts = {}) {
  if (state.open) return;
  clearTimeout(state.prewarmTimer);
  const run = () => {
    state.prewarmTimer = 0;
    if (state.open) return;
    const rawLastDir = readPref(LAST_DIR_KEY, '');
    const p = rawLastDir === '__recent_screenshots__' ? '' : rawLastDir;
    const cached = state.cache.get(cacheKeyFor(p, activeCwd()));
    if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS) return;
    if (state.prewarmAbort) { try { state.prewarmAbort.abort(); } catch { /* ignore */ } }
    state.prewarmAbort = new AbortController();
    fetchBrowseData(p, { fallback: true, signal: state.prewarmAbort.signal }).catch(() => {});
  };
  if (opts && opts.immediate) {
    run();
    return;
  }
  state.prewarmTimer = setTimeout(run, HOVER_PREWARM_MS);
}

function cancelPrewarmFilePicker() { clearTimeout(state.prewarmTimer); state.prewarmTimer = 0; }

function openFilePickerModal() {
  const modal = ensureMounted();
  if (!modal) { $('imgPicker')?.click(); return; }
  cancelPrewarmFilePicker();
  window.cancelAnimatedClose?.(modal);
  window.closeMenu?.();
  window.closeUsagePopover?.();
  window.closeAcctPopover?.();
  state.open = true;
  state.selected = new Map();
  state.history = [];
  state.historyIdx = -1;
  const rawLastDir = readPref(LAST_DIR_KEY, '');
  const lastDir = rawLastDir === '__recent_screenshots__' ? '' : rawLastDir;
  if (rawLastDir === '__recent_screenshots__') writePref(LAST_DIR_KEY, '');
  const warm = state.cache.get(cacheKeyFor(lastDir, activeCwd()));
  if (warm && (Date.now() - warm.ts) < CACHE_TTL_MS) applyPayload(warm.data, { pushHistory: true });
  else { state.loadingSkeleton = true; state.errorText = ''; notify(); navigateTo(lastDir, { pushHistory: true, fallback: true }); }
  modal.hidden = false;
  modal.setAttribute('aria-hidden', 'false');
  window.AgyOverlayHistory?.push?.('filePickerModal', (opts) => closeFilePickerModal(opts));
}

function closeFilePickerModal(opts = {}) {
  window.AgyOverlayHistory?.remove?.('filePickerModal', { fromPopState: Boolean(opts?.fromPopState) });
  const modal = $('filePickerModal');
  if (!modal || modal.hidden || modal.classList.contains('is-closing')) return;
  state.open = false;
  clearTimeout(state.skeletonTimer);
  if (state.abortCtrl) { try { state.abortCtrl.abort(); } catch { /* ignore */ } state.abortCtrl = null; }
  modal.setAttribute('aria-hidden', 'true');
  if (typeof animateOutAndHide === 'function') animateOutAndHide(modal, 150);
  else modal.hidden = true;
  notify();
}

const isFilePickerModalOpen = () => Boolean($('filePickerModal') && !$('filePickerModal').hidden);

window.openFilePickerModal = openFilePickerModal;
window.closeFilePickerModal = closeFilePickerModal;
window.isFilePickerModalOpen = isFilePickerModalOpen;
window.AgyFilePicker = Object.freeze({ prewarm: prewarmFilePicker, cancelPrewarm: cancelPrewarmFilePicker });
