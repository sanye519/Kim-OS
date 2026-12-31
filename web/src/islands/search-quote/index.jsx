import { useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import {
  closeOfflineTranslatePop,
  hidePreviewSelectionBar,
  hideQuoteFloatBtn,
  initSelectToQuote,
  jumpToQuotedPassage,
  renderQuoteDock,
} from './selection.jsx';

const CONV_SEARCH_KIND_LABELS = { user: '提问', ai: '回复', thought: '思考', tool: '工具', notify: '进展', ask: '确认', error: '提示' };
const convSearch = {
  open: false, listOpen: false, searching: false, query: '', matches: [], total: 0, truncated: false,
  activeIdx: -1, jumpedIdx: -1, reqGen: 0, jumpGen: 0, debounceTimer: null, abortCtrl: null, marks: [], inited: false,
};
let convSearchListRoot = null;

function HighlightedSnippet({ text, start, len }) {
  const s = String(text || '');
  const ms = Math.max(0, Math.min(s.length, Number(start || 0)));
  const ml = Math.max(0, Math.min(s.length - ms, Number(len || 0)));
  if (!ml || ms + ml > s.length) return s;
  return <>{ms > 0 ? s.slice(0, ms) : null}<mark>{s.slice(ms, ms + ml)}</mark>{ms + ml < s.length ? s.slice(ms + ml) : null}</>;
}

function clearSessionSearchMarks() {
  const touched = new Set();
  for (const mk of convSearch.marks) {
    if (!mk?.isConnected || !mk.parentNode) continue;
    mk.parentNode.replaceChild(document.createTextNode(mk.textContent || ''), mk);
    touched.add(mk.parentNode);
  }
  for (const p of touched) try { p.normalize(); } catch { /* ignore */ }
  convSearch.marks = [];
}

const isSearchMatchUnloaded = (m) => Boolean(m && Number(S.historyOffset || 0) > 0 && Number(m.turnEventIndex ?? m.eventIndex ?? 0) < Number(S.historyOffset || 0));

function searchLoadedThreadFallback(rawQuery) {
  const query = String(rawQuery || '').trim(), thr = $('thread');
  if (!query || !thr) return { query: '', total: 0, truncated: false, matches: [] };
  const needle = query.toLowerCase(), qLen = needle.length, step = Math.max(1, qLen);
  const offsetBase = Number(S.historyOffset || 0), omitted = Math.max(0, Number(S.omittedUserTurns || 0));
  const slices = [];
  let cur = { turnIndex: -1, turnMsgId: '', ts: 0, blocks: [] };
  for (const ch of thr.children) {
    if (ch.id === 'liveTurnStatus' || ch.classList?.contains('history-more-bar')) continue;
    if (ch.classList?.contains('u-turn')) {
      if (cur.blocks.length) slices.push(cur);
      cur = { turnIndex: slices.filter((x) => x.turnIndex >= 0).length + omitted, turnMsgId: ch.dataset.msgId || '', ts: Number(ch.dataset.ts || 0), blocks: ch.classList.contains('is-hidden-sys') ? [] : [{ kind: 'user', node: ch }] };
    } else cur.blocks.push({ kind: 'resp', node: ch });
  }
  if (cur.blocks.length) slices.push(cur);

  const KIND_MAP = [['msg-ai', 'ai'], ['think', 'thought'], ['tool-line', 'tool'], ['notify-card', 'notify'], ['ask-settled', 'ask'], ['turn-notice', 'error']];
  const SEL = '.msg-ai, .think, .tool-line, .notify-card, .ask-settled, .turn-notice';
  const norm = (s) => String(s || '').replace(/\s+/g, ' ');
  const matches = [];
  let total = 0, truncated = false;
  for (const sl of slices) {
    const perTurnOcc = { user: 0, ai: 0, thought: 0, notify: 0, ask: 0, error: 0 };
    const collect = [];
    for (const b of sl.blocks) {
      if (b.kind === 'user') { collect.push({ kind: 'user', toolId: '', text: b.node.dataset.text || b.node.innerText || '' }); continue; }
      const n = b.node;
      const items = n.classList?.contains('a-msg-wrap') ? [...n.querySelectorAll('.msg-ai, .notify-card')]
        : KIND_MAP.some(([cls]) => n.classList?.contains(cls)) ? [n] : [...n.querySelectorAll(SEL)];
      for (const elNode of items) {
        const pair = KIND_MAP.find(([cls]) => elNode.classList.contains(cls));
        if (!pair) continue;
        const kind = pair[1];
        if (kind === 'tool') {
          const ev = elNode._ev || {};
          const diffPaths = Array.isArray(ev.diffs) ? ev.diffs.map((d) => d?.path).filter(Boolean) : [];
          collect.push({ kind, toolId: elNode.dataset.id || String(ev.id || ''), text: [ev.title, ...diffPaths, String(ev.rawOutput || '')].filter(Boolean).join('\n') });
        } else {
          collect.push({ kind, toolId: '', text: kind === 'thought' ? (elNode.querySelector('.think-text')?.textContent || '') : (elNode.innerText || elNode.textContent || '') });
        }
      }
    }
    for (const blk of collect) {
      if (!blk.text) continue;
      const low = blk.text.toLowerCase();
      let pos = 0, hits = 0;
      while (hits < 50) {
        const idx = low.indexOf(needle, pos);
        if (idx < 0) break;
        pos = idx + step; hits += 1; total += 1;
        const occInKind = blk.kind === 'tool' ? (hits - 1) : (perTurnOcc[blk.kind] || 0);
        if (blk.kind !== 'tool') perTurnOcc[blk.kind] = occInKind + 1;
        if (matches.length < 500) {
          const ws = Math.max(0, idx - 32), we = Math.min(blk.text.length, idx + qLen + 48);
          const before = (ws > 0 ? '…' : '') + norm(blk.text.slice(ws, idx)).replace(/^ +/, '');
          const hit = norm(blk.text.slice(idx, idx + qLen));
          const after = norm(blk.text.slice(idx + qLen, we)).replace(/ +$/, '') + (we < blk.text.length ? '…' : '');
          matches.push({ matchIndex: matches.length, turnIndex: sl.turnIndex, turnEventIndex: offsetBase, turnMsgId: sl.turnMsgId, eventIndex: offsetBase, kind: blk.kind, toolId: blk.toolId, occInKind, snippet: before + hit + after, matchStart: before.length, matchLen: hit.length, ts: sl.ts });
        } else truncated = true;
      }
    }
  }
  return { query, total, truncated, matches };
}

function SessionSearchList({ matches, activeIdx, truncated, total }) {
  const activeRef = useRef(null);
  useEffect(() => { activeRef.current?.scrollIntoView({ block: 'nearest' }); }, [activeIdx, matches.length]);
  return (
    <>
      {matches.map((m, idx) => (
        <button key={idx} ref={idx === activeIdx ? activeRef : null} type="button" className={'cs-item' + (idx === activeIdx ? ' active' : '')} data-idx={String(idx)} onClick={() => jumpToSessionSearchMatch(idx, { allowBackfill: true })}>
          <div className="cs-item-meta">
            <span>{m.turnIndex >= 0 ? `第 ${m.turnIndex + 1} 轮` : '对话前段'}</span>
            <span className="cs-tag">{CONV_SEARCH_KIND_LABELS[m.kind] || '内容'}</span>
            {isSearchMatchUnloaded(m) && <span className="cs-tag-hist">更早历史</span>}
          </div>
          <div className="cs-item-snip"><HighlightedSnippet text={m.snippet} start={m.matchStart} len={m.matchLen} /></div>
        </button>
      ))}
      {truncated && <div className="cs-list-more">{`仅展示前 ${matches.length} 条（共 ${total} 处匹配）`}</div>}
    </>
  );
}

function renderSessionSearchUI(opts = {}) {
  const countEl = $('convSearchCount'), prevBtn = $('convSearchPrev'), nextBtn = $('convSearchNext'), listEl = $('convSearchList');
  const len = convSearch.matches.length;
  if (countEl) {
    countEl.classList.remove('is-empty');
    if (opts.loadingHistory) countEl.textContent = '加载中…';
    else if (!convSearch.query) countEl.textContent = '';
    else if (convSearch.searching) countEl.textContent = '搜索中…';
    else if (!len) { countEl.textContent = '0/0'; countEl.classList.add('is-empty'); }
    else countEl.textContent = `${convSearch.activeIdx >= 0 ? convSearch.activeIdx + 1 : 0}/${len}${convSearch.truncated ? '+' : ''}`;
  }
  if (prevBtn) prevBtn.disabled = len === 0;
  if (nextBtn) nextBtn.disabled = len === 0;
  if (!listEl) return;
  if (!convSearch.open || !convSearch.listOpen || !len) { listEl.hidden = true; convSearchListRoot?.render(null); return; }
  listEl.hidden = false;
  if (!convSearchListRoot) convSearchListRoot = createRoot(listEl);
  convSearchListRoot.render(<SessionSearchList matches={convSearch.matches} activeIdx={convSearch.activeIdx} truncated={convSearch.truncated} total={convSearch.total} />);
}

function collectTurnSliceElements(turnIndex, turnMsgId, ts) {
  const thr = $('thread'); if (!thr) return { turnNode: null, nodes: [] };
  if (turnIndex < 0) {
    const nodes = [];
    for (const ch of thr.children) { if (ch.classList?.contains('u-turn')) break; if (ch.id !== 'liveTurnStatus' && !ch.classList?.contains('history-more-bar')) nodes.push(ch); }
    return { turnNode: null, nodes };
  }
  const turnNode = findOutlineTurnNode({ msgId: turnMsgId, ts }, turnIndex);
  if (!turnNode) return { turnNode: null, nodes: [] };
  const nodes = [];
  for (let cur = turnNode.nextElementSibling; cur && !cur.classList?.contains('u-turn'); cur = cur.nextElementSibling) {
    if (cur.id !== 'liveTurnStatus') nodes.push(cur);
  }
  return { turnNode, nodes };
}

function collectSearchKindRoots(slice, kind, toolId) {
  const roots = [];
  if (kind === 'user') { if (slice.turnNode) roots.push(slice.turnNode); return roots; }
  const pick = (sel) => { for (const n of slice.nodes) { if (n.matches?.(sel)) roots.push(n); else if (n.querySelectorAll) roots.push(...n.querySelectorAll(sel)); } };
  if (kind === 'tool') {
    if (toolId) pick(`.tool-line[data-id="${CSS.escape(String(toolId))}"]`);
    if (!roots.length) pick('.tool-line');
    for (const line of roots) if (line._bodyDirty) populateToolBody?.(line, line.querySelector('.tl-body'));
    return roots;
  }
  const SEL = { ai: '.msg-ai', thought: '.think', notify: '.notify-card', ask: '.ask-settled', error: '.turn-notice' };
  if (SEL[kind]) pick(SEL[kind]);
  return roots;
}

function wrapQueryInRoots(roots, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return [];
  const qLen = needle.length, step = Math.max(1, qLen), textNodes = [], seen = new Set();
  for (const root of roots) {
    if (!root) continue;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (!n.nodeValue || n.nodeValue.length < qLen || !n.parentElement || n.parentElement.closest('script, style, textarea, input, .u-meta, .a-meta, .msg-meta-pop, .thinking-hdr, .tl-chev')) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    for (let n = w.nextNode(); n; n = w.nextNode()) if (!seen.has(n)) { seen.add(n); textNodes.push(n); }
  }
  const marks = [];
  for (const tn of textNodes) {
    const raw = tn.nodeValue || '', low = raw.toLowerCase(), spans = [];
    for (let pos = 0; spans.length < 40;) { const idx = low.indexOf(needle, pos); if (idx < 0) break; spans.push([idx, idx + qLen]); pos = idx + step; }
    if (!spans.length) continue;
    const frag = document.createDocumentFragment(); let cursor = 0;
    for (const [s, e] of spans) {
      if (s > cursor) frag.appendChild(document.createTextNode(raw.slice(cursor, s)));
      const mk = document.createElement('mark'); mk.className = 'conv-search-hit'; mk.textContent = raw.slice(s, e);
      frag.appendChild(mk); marks.push(mk); cursor = e;
    }
    if (cursor < raw.length) frag.appendChild(document.createTextNode(raw.slice(cursor)));
    tn.parentNode?.replaceChild(frag, tn);
  }
  return marks;
}

function expandCollapsedAncestors(node) {
  const thr = $('thread');
  for (let cur = node?.nodeType === 1 ? node : node?.parentElement; cur && cur !== thr; cur = cur.parentElement) {
    if (cur.tagName === 'DETAILS') cur.open = true;
    else if (cur.classList?.contains('think') && !cur.classList.contains('open')) { cur.classList.add('open'); cur.querySelector('.think-head')?.setAttribute('aria-expanded', 'true'); const bd = cur.querySelector('.think-body'); if (bd) bd.inert = false; }
    else if (cur.classList?.contains('tool-line')) { if (cur._bodyDirty) populateToolBody?.(cur, cur.querySelector('.tl-body')); cur.classList.add('open'); }
    else if (cur.classList?.contains('notify-card') && !cur.classList.contains('open')) { if (typeof setNotifyCardOpen === 'function') setNotifyCardOpen(cur, true); else cur.classList.add('open'); }
    else if (cur.classList?.contains('tsm-panel')) { const sum = cur.closest('.turn-summary'); if (sum) setTurnSummaryTab?.(sum, cur.dataset.panel || 'notify', { expandIfCollapsed: true }); }
  }
}

async function jumpToSessionSearchMatch(idx, opts = {}) {
  const m = convSearch.matches[idx];
  if (!m || !S.sid) return;
  const targetSid = S.sid, myGen = S._openGen || 0, myJumpGen = ++convSearch.jumpGen;
  convSearch.activeIdx = idx;
  const needBackfill = isSearchMatchUnloaded(m);
  if (needBackfill && opts.allowBackfill === false) { convSearch.jumpedIdx = -1; renderSessionSearchUI(); return; }
  renderSessionSearchUI({ loadingHistory: needBackfill });
  if (needBackfill) {
    try { await prependHistoryBatch(targetSid, myGen, false, { targetEventIndex: Math.max(0, Number(m.turnEventIndex ?? m.eventIndex ?? 0)), preserveScroll: false }); }
    catch (e) { toast(e?.message || '加载历史记录失败'); renderSessionSearchUI(); return; }
    if (S.sid !== targetSid || (S._openGen || 0) !== myGen || convSearch.jumpGen !== myJumpGen || !convSearch.open) return;
  }
  const domTurnCnt = $('thread')?.querySelectorAll('.u-turn').length || 0;
  const totalTurns = Math.max(Number(S.omittedUserTurns || 0) + domTurnCnt, Array.isArray(S.turnOutline) ? S.turnOutline.length : 0);
  const keepRecent = typeof DEFAULT_RECENT_TURNS === 'number' ? DEFAULT_RECENT_TURNS : 4;
  if (typeof touchHistoryInteraction === 'function' && (needBackfill || (totalTurns > keepRecent && Number(m.turnIndex) < totalTurns - keepRecent))) touchHistoryInteraction(true);
  clearSessionSearchMarks(); renderSessionSearchUI();
  const slice = collectTurnSliceElements(m.turnIndex, m.turnMsgId, m.ts);
  const roots = collectSearchKindRoots(slice, m.kind, m.toolId);
  let marks = wrapQueryInRoots(roots, convSearch.query);
  if (!marks.length) {
    const broad = [slice.turnNode, ...slice.nodes].filter(Boolean);
    for (const r of broad) for (const tl of (r.classList?.contains('tool-line') ? [r] : [...(r.querySelectorAll?.('.tool-line') || [])])) if (tl._bodyDirty) populateToolBody?.(tl, tl.querySelector('.tl-body'));
    marks = wrapQueryInRoots(broad, convSearch.query);
  }
  convSearch.marks = marks;
  const scrollTarget = marks.length ? marks[Math.min(Math.max(0, Number(m.occInKind || 0)), marks.length - 1)] : (roots[0] || slice.turnNode || slice.nodes[0] || null);
  if (marks.length) scrollTarget.classList.add('is-active');
  if (scrollTarget) expandCollapsedAncestors(scrollTarget);
  convSearch.jumpedIdx = idx;
  if (scrollTarget?.isConnected) {
    const sc = $('scroll');
    if (sc) { sc._pinBottom = false; sc._programmaticScrollAt = performance.now(); }
    requestAnimationFrame(() => {
      if (S.sid !== targetSid || (S._openGen || 0) !== myGen || convSearch.jumpGen !== myJumpGen || !scrollTarget.isConnected) return;
      if (sc) { sc._pinBottom = false; sc._programmaticScrollAt = performance.now(); }
      scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (!marks.length) highlightJumpTurn(scrollTarget);
      if (m.turnIndex >= 0) syncActiveTocTick(m.turnIndex);
    });
  }
}

async function runSessionSearch(rawQuery, opts = {}) {
  const q = String(rawQuery || '').trim();
  convSearch.query = q; convSearch.reqGen += 1;
  const myReqGen = convSearch.reqGen;
  try { convSearch.abortCtrl?.abort(); } catch { /* ignore */ }
  convSearch.abortCtrl = null; clearSessionSearchMarks(); convSearch.jumpedIdx = -1;
  if (!q || !S.sid) {
    Object.assign(convSearch, { searching: false, matches: [], total: 0, truncated: false, activeIdx: -1, listOpen: false });
    renderSessionSearchUI(); return;
  }
  const targetSid = S.sid, ac = new AbortController();
  Object.assign(convSearch, { abortCtrl: ac, searching: true, listOpen: true }); renderSessionSearchUI();
  try {
    let data;
    try { data = await api(`/api/session/${targetSid}/search?q=${encodeURIComponent(q)}&limit=500`, { signal: ac.signal }); }
    catch (err) {
      if (err?.name === 'AbortError' || ac.signal.aborted) return;
      if (/404|not found/i.test(String(err?.message || ''))) data = searchLoadedThreadFallback(q);
      else throw err;
    }
    if (convSearch.reqGen !== myReqGen || S.sid !== targetSid || !convSearch.open) return;
    convSearch.searching = false;
    convSearch.matches = Array.isArray(data?.matches) ? data.matches : [];
    convSearch.total = Number(data?.total || convSearch.matches.length || 0);
    convSearch.truncated = Boolean(data?.truncated);
    convSearch.listOpen = convSearch.matches.length > 0;
    if (!convSearch.matches.length) { convSearch.activeIdx = -1; renderSessionSearchUI(); return; }
    const loadedIdx = convSearch.matches.findIndex((it) => !isSearchMatchUnloaded(it));
    if (loadedIdx >= 0) await jumpToSessionSearchMatch(loadedIdx, { allowBackfill: false });
    else if (opts.autoJumpUnloaded) await jumpToSessionSearchMatch(0, { allowBackfill: true });
    else { convSearch.activeIdx = 0; convSearch.jumpedIdx = -1; renderSessionSearchUI(); }
  } catch (err) {
    if (err?.name === 'AbortError' || ac.signal.aborted || convSearch.reqGen !== myReqGen) return;
    convSearch.searching = false; toast(err?.message || '搜索对话失败'); renderSessionSearchUI();
  }
}

function stepSessionSearch(delta) {
  const len = convSearch.matches.length; if (!len) return;
  const nextIdx = convSearch.jumpedIdx === -1 ? (delta >= 0 ? Math.max(0, convSearch.activeIdx) : len - 1) : ((Math.max(0, convSearch.activeIdx) + delta + len) % len);
  jumpToSessionSearchMatch(nextIdx, { allowBackfill: true });
}

function openSessionSearch() {
  if (!S.sid || $('chatCol')?.classList.contains('is-empty')) return;
  const bar = $('convSearchBar'), inp = $('convSearchInput'); if (!bar || !inp) return;
  cancelAnimatedClose?.(bar); convSearch.open = true; if (convSearch.matches.length) convSearch.listOpen = true;
  bar.hidden = false; renderSessionSearchUI();
  requestAnimationFrame(() => { if (convSearch.open && inp.isConnected) { inp.focus({ preventScroll: true }); inp.select(); } });
}

function closeSessionSearch(opts = {}) {
  if (convSearch.debounceTimer) { clearTimeout(convSearch.debounceTimer); convSearch.debounceTimer = null; }
  try { convSearch.abortCtrl?.abort(); } catch { /* ignore */ }
  Object.assign(convSearch, { abortCtrl: null, open: false, listOpen: false, searching: false });
  convSearch.reqGen += 1; convSearch.jumpGen += 1; clearSessionSearchMarks();
  if (opts.resetQuery) { Object.assign(convSearch, { query: '', matches: [], total: 0, truncated: false, activeIdx: -1, jumpedIdx: -1 }); if ($('convSearchInput')) $('convSearchInput').value = ''; }
  const bar = $('convSearchBar'), inp = $('convSearchInput');
  if (inp && document.activeElement === inp) inp.blur();
  if (bar) { if (typeof animateOutAndHide === 'function') animateOutAndHide(bar, 135); else bar.hidden = true; }
  renderSessionSearchUI();
}

function initSessionSearch() {
  if (convSearch.inited) return; convSearch.inited = true;
  const bar = $('convSearchBar'), inp = $('convSearchInput');
  $('convSearchPrev')?.addEventListener('click', () => stepSessionSearch(-1));
  $('convSearchNext')?.addEventListener('click', () => stepSessionSearch(1));
  $('convSearchClose')?.addEventListener('click', () => closeSessionSearch({ resetQuery: true }));
  inp?.addEventListener('input', () => { clearTimeout(convSearch.debounceTimer); const v = inp.value; convSearch.debounceTimer = setTimeout(() => { convSearch.debounceTimer = null; runSessionSearch(v); }, 200); });
  inp?.addEventListener('focus', () => { if (convSearch.open && convSearch.matches.length && !convSearch.listOpen) { convSearch.listOpen = true; renderSessionSearchUI(); } });
  inp?.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSessionSearch(); return; }
    if (e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      if (convSearch.debounceTimer) { clearTimeout(convSearch.debounceTimer); convSearch.debounceTimer = null; runSessionSearch(inp.value, { autoJumpUnloaded: true }); return; }
      if (inp.value.trim() !== convSearch.query) { runSessionSearch(inp.value, { autoJumpUnloaded: true }); return; }
      stepSessionSearch(e.shiftKey ? -1 : 1); return;
    }
    if (e.key === 'ArrowDown' && convSearch.matches.length) { e.preventDefault(); stepSessionSearch(1); }
    else if (e.key === 'ArrowUp' && convSearch.matches.length) { e.preventDefault(); stepSessionSearch(-1); }
  });
  document.addEventListener('mousedown', (e) => { if (convSearch.open && convSearch.listOpen && !bar?.contains(e.target)) { convSearch.listOpen = false; renderSessionSearchUI(); } });
}

/* ── Cross-Session Global Full-Text Search (default Alt+F) ── */
const globalSearchState = { open: false, query: '', includeArchived: false, searching: false, reqGen: 0, debounceTimer: null, abortCtrl: null, groups: [], flatItems: [], activeIdx: -1, totalSessions: 0, totalMatches: 0, truncated: false, modal: null };
let globalSearchRoot = null;
const isGlobalSearchOpen = () => Boolean(globalSearchState.open && globalSearchState.modal && !globalSearchState.modal.hidden);

function GlobalSearchModalView({ state, inputRef, onQueryChange, onArchiveToggle, onClose, onStep, onJump, onHover }) {
  const listRef = useRef(null), activeRowRef = useRef(null);
  const icoRef = useRef(null), closeIcoRef = useRef(null);
  useEffect(() => {
    if (icoRef.current) { icoRef.current.innerHTML = ''; if (window.kimiIcon) icoRef.current.appendChild(window.kimiIcon('search')); else icoRef.current.textContent = '⌕'; }
    if (closeIcoRef.current) { closeIcoRef.current.innerHTML = ''; if (window.kimiIcon) closeIcoRef.current.appendChild(window.kimiIcon('close')); else closeIcoRef.current.textContent = '×'; }
  }, []);
  useEffect(() => {
    const lr = listRef.current?.getBoundingClientRect(), ar = activeRowRef.current?.getBoundingClientRect();
    if (lr && ar) { if (ar.top < lr.top) listRef.current.scrollTop += ar.top - lr.top - 6; else if (ar.bottom > lr.bottom) listRef.current.scrollTop += ar.bottom - lr.bottom + 6; }
  }, [state.activeIdx]);
  const gsHk = (typeof shortcuts !== 'undefined' && shortcuts?.globalSearch) ? shortcuts.globalSearch : 'Alt+F';
  const metaText = !state.query ? `输入关键词，跨全部历史会话快速定位提问、回复与工具记录（${gsHk}）`
    : state.searching ? `正在全库搜索 “${state.query}”…`
      : !state.groups.length ? `未在历史会话中找到 “${state.query}”`
        : `命中 ${state.totalSessions} 个会话 · 共 ${state.totalMatches}${state.truncated ? '+' : ''} 处匹配`;
  let cursor = 0;
  return (
    <div className="gs-card">
      <div className="gs-head">
        <span className="gs-ico" ref={icoRef} />
        <input ref={inputRef} id="globalSearchInput" className="gs-input" type="search" defaultValue={state.query} placeholder="搜索全部历史会话内容、提问、回复与工具输出…" autoComplete="off" spellCheck={false}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.preventDefault(); onClose(); }
            else if (e.key === 'ArrowDown') { e.preventDefault(); onStep(1); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); onStep(-1); }
            else if (e.key === 'Enter') {
              e.preventDefault();
              const target = state.flatItems[state.activeIdx >= 0 ? state.activeIdx : 0];
              if (target) onJump(target.group, target.match);
              else if (e.currentTarget.value.trim()) runGlobalSearch(e.currentTarget.value);
            }
          }} />
        <label className="gs-arch-toggle">
          <input type="checkbox" id="globalSearchArchived" checked={Boolean(state.includeArchived)} onChange={(e) => onArchiveToggle(e.target.checked)} />
          <span>含归档</span>
        </label>
        <button type="button" className="gs-close" title="关闭 (Esc)" aria-label="关闭全局搜索" onClick={onClose}><span ref={closeIcoRef} style={{ display: 'contents' }} /></button>
      </div>
      <div className="gs-meta" id="globalSearchMeta">{metaText}</div>
      <div className="gs-list" id="globalSearchList" ref={listRef}>
        {state.query && !state.searching && !state.groups.length && <div className="gs-empty">试试更短的关键词，或勾选右上角「含归档」</div>}
        {state.query && !state.searching && state.groups.map((g) => {
          const rel = window.AgyCore?.fmt?.relTime ? window.AgyCore.fmt.relTime(g.updatedAt) : '';
          const hits = g.matches?.length ? g.matches : [{ kind: 'title', snippet: g.title || '新会话', matchStart: 0, matchLen: 0, turnIndex: -1 }];
          return (
            <div key={g.sessionId} className="gs-group">
              <button type="button" className="gs-group-head" onClick={() => onJump(g, g.matches?.[0] || null)}>
                <span className="gs-group-title">
                  {g.emoji && <span className="gs-group-emoji">{g.emoji}</span>}
                  <span className="gs-group-name">{g.title || '新会话'}</span>
                  {g.archived && <span className="gs-group-tag">已归档</span>}
                </span>
                <span className="gs-group-meta">{[rel, `${g.total} 处`].filter(Boolean).join(' · ')}</span>
              </button>
              {hits.map((m, hi) => {
                const myIdx = cursor++;
                return (
                  <button key={hi} ref={myIdx === state.activeIdx ? activeRowRef : null} type="button" className={'gs-hit' + (myIdx === state.activeIdx ? ' active' : '')}
                    onMouseEnter={() => onHover(myIdx)} onClick={() => onJump(g, m.kind === 'title' ? null : m)}>
                    <span className="gs-hit-tag">{m.kind === 'title' ? '标题' : (CONV_SEARCH_KIND_LABELS[m.kind] || '内容')}</span>
                    <span className="gs-hit-snip"><HighlightedSnippet text={m.snippet} start={m.matchStart} len={m.matchLen} /></span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
      <div className="gs-foot"><span>↑↓ 选择</span><span>Enter 跳转定位</span><span>Esc 关闭</span></div>
    </div>
  );
}

const gsInputRef = { current: null };
function renderGlobalSearchModal() {
  if (!globalSearchState.modal?.isConnected) {
    const backdrop = el('div', 'global-search-modal');
    backdrop.id = 'globalSearchModal'; backdrop.hidden = true;
    backdrop.setAttribute('role', 'dialog'); backdrop.setAttribute('aria-modal', 'true'); backdrop.setAttribute('aria-label', '全局历史会话搜索');
    backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) closeGlobalSearch(); });
    document.body.appendChild(backdrop);
    globalSearchState.modal = backdrop; globalSearchRoot = createRoot(backdrop);
  }
  const flatItems = [];
  for (const g of globalSearchState.groups || []) {
    const hits = g.matches?.length ? g.matches : [{ kind: 'title' }];
    for (const m of hits) flatItems.push({ group: g, match: m.kind === 'title' ? null : m });
  }
  globalSearchState.flatItems = flatItems;
  globalSearchRoot?.render(
    <GlobalSearchModalView
      state={{ ...globalSearchState }}
      inputRef={gsInputRef}
      onClose={closeGlobalSearch}
      onStep={(d) => { const len = globalSearchState.flatItems.length; if (!len) return; globalSearchState.activeIdx = ((globalSearchState.activeIdx < 0 ? 0 : globalSearchState.activeIdx) + d + len) % len; renderGlobalSearchModal(); }}
      onHover={(i) => { globalSearchState.activeIdx = i; renderGlobalSearchModal(); }}
      onJump={jumpToGlobalSearchHit}
      onArchiveToggle={(v) => { globalSearchState.includeArchived = v; if (globalSearchState.query) runGlobalSearch(globalSearchState.query); else renderGlobalSearchModal(); }}
      onQueryChange={(q) => { clearTimeout(globalSearchState.debounceTimer); globalSearchState.debounceTimer = setTimeout(() => { globalSearchState.debounceTimer = null; runGlobalSearch(q); }, 200); }}
    />,
  );
}

async function runGlobalSearch(rawQuery) {
  const q = String(rawQuery || '').trim();
  globalSearchState.query = q; globalSearchState.reqGen += 1;
  const myGen = globalSearchState.reqGen;
  try { globalSearchState.abortCtrl?.abort(); } catch { /* ignore */ }
  globalSearchState.abortCtrl = null;
  if (!q) { Object.assign(globalSearchState, { searching: false, groups: [], activeIdx: -1 }); renderGlobalSearchModal(); return; }
  const ac = new AbortController();
  Object.assign(globalSearchState, { abortCtrl: ac, searching: true }); renderGlobalSearchModal();
  try {
    const data = await api(`/api/sessions/search?q=${encodeURIComponent(q)}&limit=60&perSession=10&includeArchived=${globalSearchState.includeArchived ? '1' : '0'}`, { signal: ac.signal });
    if (globalSearchState.reqGen !== myGen) return;
    globalSearchState.searching = false;
    globalSearchState.groups = Array.isArray(data?.groups) ? data.groups : [];
    globalSearchState.totalSessions = Number(data?.totalSessions || globalSearchState.groups.length || 0);
    globalSearchState.totalMatches = Number(data?.totalMatches || 0);
    globalSearchState.truncated = Boolean(data?.truncated);
    globalSearchState.activeIdx = globalSearchState.groups.length ? 0 : -1;
    renderGlobalSearchModal();
  } catch (err) {
    if (err?.name === 'AbortError' || ac.signal.aborted || globalSearchState.reqGen !== myGen) return;
    globalSearchState.searching = false; toast(err?.message || '全局搜索失败'); renderGlobalSearchModal();
  }
}

async function jumpToGlobalSearchHit(group, match) {
  if (!group?.sessionId) return;
  const query = globalSearchState.query; closeGlobalSearch();
  try {
    if (S.sid !== group.sessionId && typeof openSession === 'function') await openSession(group.sessionId, group.title || '新会话');
    if (!query || !match) return;
    openSessionSearch();
    const inp = $('convSearchInput'); if (inp) inp.value = query;
    await runSessionSearch(query, { autoJumpUnloaded: true });
    if (convSearch.matches.length) {
      const exact = convSearch.matches.findIndex((it) => Number(it.eventIndex) === Number(match.eventIndex) && it.kind === match.kind && Number(it.occInKind || 0) === Number(match.occInKind || 0));
      const idx = exact >= 0 ? exact : convSearch.matches.findIndex((it) => Number(it.turnIndex) === Number(match.turnIndex));
      if (idx >= 0) await jumpToSessionSearchMatch(idx, { allowBackfill: true });
    }
  } catch (err) { toast(err?.message || '跳转到历史会话失败'); }
}

function openGlobalSearch(initialQuery = '') {
  renderGlobalSearchModal();
  const modal = globalSearchState.modal;
  cancelAnimatedClose?.(modal); globalSearchState.open = true; modal.hidden = false;
  window.AgyOverlayHistory?.push?.('globalSearchModal', (opts) => closeGlobalSearch(opts));
  setTimeout(() => {
    const inp = gsInputRef.current || $('globalSearchInput');
    if (inp) { if (initialQuery) inp.value = initialQuery; inp.focus(); inp.select(); if (inp.value.trim()) runGlobalSearch(inp.value); else renderGlobalSearchModal(); }
  }, 10);
}

function closeGlobalSearch(opts = {}) {
  window.AgyOverlayHistory?.remove?.('globalSearchModal', { fromPopState: Boolean(opts?.fromPopState) });
  globalSearchState.open = false;
  if (globalSearchState.debounceTimer) { clearTimeout(globalSearchState.debounceTimer); globalSearchState.debounceTimer = null; }
  try { globalSearchState.abortCtrl?.abort(); } catch { /* ignore */ }
  globalSearchState.abortCtrl = null;
  if (globalSearchState.modal) { if (typeof animateOutAndHide === 'function') animateOutAndHide(globalSearchState.modal, 150); else globalSearchState.modal.hidden = true; }
}

window.__agySearchQuoteLoaded = true;
Object.defineProperty(window, 'convSearch', { get: () => convSearch, configurable: true });
Object.assign(window, {
  clearSessionSearchMarks, runSessionSearch, stepSessionSearch, openSessionSearch, closeSessionSearch, initSessionSearch,
  closeOfflineTranslatePop, hidePreviewSelectionBar, hideQuoteFloatBtn, renderQuoteDock, jumpToQuotedPassage, initSelectToQuote,
  isGlobalSearchOpen, openGlobalSearch, closeGlobalSearch,
});
if (window.__agyWantInitSessionSearch) {
  window.__agyWantInitSessionSearch = false;
  initSessionSearch();
}
if (window.__agyWantInitSelectToQuote) {
  window.__agyWantInitSelectToQuote = false;
  initSelectToQuote();
}
