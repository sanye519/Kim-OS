import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MOTION_OUT_MS, usePresence } from '../shared/hosts.js';

/**
 * AI 回复划词批注与批量打回模块（window.AgyReview）：
 * - 从收藏夹解耦，专职当前会话内对 AI 输出内容做行内批注与一键打回重做
 * - 后端按会话持久化（/api/session/:id/annotations）并通过 SSE 跨端实时同步
 * - 发给模型时直接内联结构化批注文本（零额外工具调用与空转），前端展示为折叠打回卡片
 */

const state = {
  sid: '',
  annotations: [],
  summary: '',
  composer: null, // { mode: 'create'|'edit', id?, quote, prefix, suffix, turnIndex, msgTextHash, initialNote, anchorRect }
  panelOpen: false,
  panelFocusSummary: false,
  panelAnchorRect: null,
  submitting: false,
  rev: 0,
};

const listeners = new Set();
let overlayHost = null;
let overlayRoot = null;
let threadDelegated = false;
let summarySaveTimer = null;

function emit() {
  state.rev += 1;
  for (const fn of [...listeners]) {
    try { fn(state.rev); } catch { /* ignore */ }
  }
}

function hashText(str) {
  const norm = String(str || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i += 1) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function buildReviewRejectionPrompt(reviewPack) {
  const items = Array.isArray(reviewPack?.items) ? reviewPack.items.filter((x) => x?.quote && x?.note) : [];
  if (!items.length) return '';
  const summary = String(reviewPack?.summary || '').trim();
  const lines = [`[用户对以上回复做了 ${items.length} 处批注并打回修改，请逐条核实并重新回复]`];
  if (summary) lines.push(`总体要求：${summary}`);
  items.forEach((ann, idx) => {
    const quoted = String(ann.quote).trim().replace(/\r?\n/g, '\n> ');
    lines.push('', `批注 ${idx + 1}：`, `> ${quoted}`, `意见：${String(ann.note).trim()}`);
  });
  return lines.join('\n');
}

function collectCleanTextNodes(root) {
  const nodes = [];
  if (!root) return nodes;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (!n.nodeValue) return NodeFilter.FILTER_REJECT;
      const p = n.parentElement;
      if (!p || p.closest('script, style, textarea, input, .rev-hl-badge, .a-msg-ft')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  return nodes;
}

const REV_BLOCK_SEL = 'p, li, div, h1, h2, h3, h4, h5, h6, pre, blockquote, tr, td, th, section, article';

function blockContainerOf(node, root) {
  let p = node.parentElement;
  while (p && p !== root) {
    if (p.matches?.(REV_BLOCK_SEL)) return p;
    p = p.parentElement;
  }
  return root;
}

// Build clean text together with source text-node ranges so multi-paragraph/list quotes match and wrap consistently
function buildCleanTextLayout(msgEl) {
  const chunks = [];
  let fullText = '';
  let prevNode = null;
  for (const node of collectCleanTextNodes(msgEl)) {
    const val = node.nodeValue || '';
    if (!val) continue;
    const blockChanged = prevNode ? blockContainerOf(prevNode, msgEl) !== blockContainerOf(node, msgEl) : false;
    if (blockChanged && !val.trim()) continue;
    if (prevNode) {
      let hasBr = false;
      if (!blockChanged && (prevNode.nextSibling !== node || prevNode.parentElement !== node.parentElement)) {
        try {
          const r = document.createRange();
          r.setStartAfter(prevNode);
          r.setEndBefore(node);
          hasBr = Boolean(r.cloneContents().querySelector('br'));
        } catch { /* ignore */ }
      }
      if (blockChanged || hasBr) {
        const s = fullText.length;
        fullText += '\n';
        chunks.push({ node: null, start: s, end: fullText.length });
      }
    }
    const s = fullText.length;
    fullText += val;
    chunks.push({ node, start: s, end: fullText.length });
    prevNode = node;
  }
  return { text: fullText, chunks };
}

function getCleanMsgText(msgEl) {
  return buildCleanTextLayout(msgEl).text;
}

function computeMsgTurnIndex(msgWrap) {
  const thr = $('thread');
  if (!thr || !msgWrap) return -1;
  let cur = msgWrap;
  while (cur && cur.parentElement !== thr) cur = cur.parentElement;
  if (!cur) return -1;
  let turnBefore = -1;
  for (const ch of thr.children) {
    if (ch.classList?.contains('u-turn') && !ch.classList.contains('is-hidden-sys')) {
      turnBefore += 1;
    }
    if (ch === cur) break;
  }
  if (turnBefore < 0) return -1;
  return turnBefore + Number(window.S?.omittedUserTurns || 0);
}

function extractSelectionContext(msgEl, range, quote) {
  const fullText = getCleanMsgText(msgEl);
  let prefix = '';
  let suffix = '';
  if (msgEl && range) {
    try {
      const pre = document.createRange();
      pre.selectNodeContents(msgEl);
      pre.setEnd(range.startContainer, range.startOffset);
      prefix = pre.toString().slice(-40);
      const post = document.createRange();
      post.selectNodeContents(msgEl);
      post.setStart(range.endContainer, range.endOffset);
      suffix = post.toString().slice(0, 40);
    } catch { /* fallback below */ }
  }
  if (!prefix && !suffix && fullText && quote) {
    const idx = fullText.indexOf(quote);
    if (idx >= 0) {
      prefix = fullText.slice(Math.max(0, idx - 40), idx);
      suffix = fullText.slice(idx + quote.length, idx + quote.length + 40);
    }
  }
  return {
    prefix: String(prefix || '').slice(-40),
    suffix: String(suffix || '').slice(0, 40),
    msgTextHash: hashText(fullText),
  };
}

function scoreContextMatch(fullText, startIdx, endIdx, prefix, suffix) {
  let score = 0;
  if (prefix) {
    const before = fullText.slice(Math.max(0, startIdx - prefix.length), startIdx);
    const tail = prefix.slice(-before.length);
    for (let i = 1; i <= Math.min(before.length, tail.length); i += 1) {
      if (before[before.length - i] === tail[tail.length - i]) score += 2;
      else break;
    }
  }
  if (suffix) {
    const after = fullText.slice(endIdx, endIdx + suffix.length);
    for (let i = 0; i < Math.min(after.length, suffix.length); i += 1) {
      if (after[i] === suffix[i]) score += 2;
      else break;
    }
  }
  return score;
}

function findQuoteSpanInText(fullText, quote, prefix = '', suffix = '') {
  if (!fullText || !quote) return null;
  const exactHits = [];
  let pos = 0;
  while (exactHits.length < 30) {
    const idx = fullText.indexOf(quote, pos);
    if (idx < 0) break;
    exactHits.push([idx, idx + quote.length]);
    pos = idx + Math.max(1, quote.length);
  }
  if (exactHits.length === 1) return { start: exactHits[0][0], end: exactHits[0][1] };
  if (exactHits.length > 1) {
    let best = exactHits[0];
    let bestScore = -1;
    for (const hit of exactHits) {
      const sc = scoreContextMatch(fullText, hit[0], hit[1], prefix, suffix);
      if (sc > bestScore) { bestScore = sc; best = hit; }
    }
    return { start: best[0], end: best[1] };
  }

  // Fallback: whitespace-normalized match mapped back to raw indices
  const normChars = [];
  const rawIndexMap = [];
  let lastSpace = false;
  for (let i = 0; i < fullText.length; i += 1) {
    const ch = fullText[i];
    if (/\s/.test(ch)) {
      if (!lastSpace && normChars.length > 0) {
        normChars.push(' ');
        rawIndexMap.push(i);
        lastSpace = true;
      }
    } else {
      normChars.push(ch);
      rawIndexMap.push(i);
      lastSpace = false;
    }
  }
  const normText = normChars.join('');
  const normQuote = String(quote).replace(/\s+/g, ' ').trim();
  if (!normQuote) return null;
  const nIdx = normText.indexOf(normQuote);
  if (nIdx < 0) return null;
  const rawStart = rawIndexMap[nIdx];
  const rawEndLast = rawIndexMap[Math.min(rawIndexMap.length - 1, nIdx + normQuote.length - 1)];
  if (rawStart == null || rawEndLast == null) return null;
  return { start: rawStart, end: rawEndLast + 1 };
}

function unwrapAllReviewMarks(root) {
  if (!root) return;
  const touched = new Set();
  root.querySelectorAll('.rev-hl-badge').forEach((b) => {
    if (b.parentNode) touched.add(b.parentNode);
    b.remove();
  });
  root.querySelectorAll('mark.rev-hl').forEach((mk) => {
    const parent = mk.parentNode;
    if (!parent) return;
    while (mk.firstChild) parent.insertBefore(mk.firstChild, mk);
    mk.remove();
    touched.add(parent);
  });
  for (const p of touched) {
    try { p.normalize(); } catch { /* ignore */ }
  }
}

function wrapSpanInMsgEl(msgEl, start, end, ann, num) {
  const { chunks } = buildCleanTextLayout(msgEl);
  const segs = [];
  for (const c of chunks) {
    if (!c.node || c.end <= start || c.start >= end) continue;
    const len = c.node.nodeValue.length;
    const localStart = Math.max(0, start - c.start);
    const localEnd = Math.min(len, end - c.start);
    if (localEnd > localStart) segs.push({ node: c.node, localStart, localEnd });
  }
  if (!segs.length) return false;
  const marks = new Array(segs.length);
  // Iterate backwards so splitText does not shift earlier offsets
  for (let i = segs.length - 1; i >= 0; i -= 1) {
    const seg = segs[i];
    let targetNode = seg.node;
    if (seg.localStart > 0) targetNode = targetNode.splitText(seg.localStart);
    const keepLen = seg.localEnd - seg.localStart;
    if (keepLen < targetNode.nodeValue.length) targetNode.splitText(keepLen);
    const mk = document.createElement('mark');
    mk.className = 'rev-hl';
    mk.dataset.annId = ann.id;
    mk.dataset.annNum = String(num);
    mk.title = `批注 #${num}：${ann.note.slice(0, 80)}`;
    targetNode.parentNode.insertBefore(mk, targetNode);
    mk.appendChild(targetNode);
    marks[i] = mk;
  }
  const firstMark = marks[0];
  if (firstMark?.parentNode) {
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'rev-hl-badge';
    badge.dataset.annId = ann.id;
    badge.setAttribute('aria-label', `批注 ${num}，点击查看或编辑`);
    badge.textContent = String(num);
    badge.title = `批注 #${num}：${ann.note.slice(0, 80)}（点击查看/编辑）`;
    firstMark.parentNode.insertBefore(badge, firstMark);
  }
  return Boolean(firstMark);
}

function findBestTargetWrapForAnn(wraps, ann) {
  if (!wraps.length || !ann?.quote) return null;
  const activeStreamEl = window.S?.busy ? window.S?.ai?.el : null;
  const candidates = wraps
    .map((wrap) => {
      const msgEl = wrap.querySelector('.msg-ai');
      if (!msgEl || msgEl === activeStreamEl) return null;
      const fullText = getCleanMsgText(msgEl);
      if (!fullText) return null;
      const span = findQuoteSpanInText(fullText, ann.quote, ann.prefix, ann.suffix);
      if (!span) return null;
      const hashMatch = Boolean(ann.msgTextHash && hashText(fullText) === ann.msgTextHash);
      const turnMatch = Boolean(Number.isFinite(ann.turnIndex) && ann.turnIndex >= 0 && computeMsgTurnIndex(wrap) === ann.turnIndex);
      return { wrap, msgEl, span, hashMatch, turnMatch };
    })
    .filter(Boolean);
  if (!candidates.length) return null;
  const byHash = candidates.find((c) => c.hashMatch);
  if (byHash) return byHash;
  const byTurn = candidates.find((c) => c.turnMatch);
  if (byTurn) return byTurn;
  return candidates[candidates.length - 1];
}

let syncGuard = false;
let syncTimer = null;

function scheduleSyncDom() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    if (syncGuard || !state.annotations.length) return;
    const thr = $('thread');
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && thr?.contains(sel.anchorNode)) return;
    syncDom();
  }, 140);
}

function syncDom() {
  const thr = $('thread');
  if (!thr) return;
  syncGuard = true;
  try {
    unwrapAllReviewMarks(thr);
    thr.querySelectorAll('.rev-ft-group').forEach((g) => g.remove());

    const list = state.annotations;
    if (list.length) {
      const wraps = [...thr.querySelectorAll('.a-msg-wrap')].filter((w) => w.querySelector('.msg-ai'));
      let lastMatchedWrap = null;
      list.forEach((ann, idx) => {
        const hit = findBestTargetWrapForAnn(wraps, ann);
        if (hit) {
          wrapSpanInMsgEl(hit.msgEl, hit.span.start, hit.span.end, ann, idx + 1);
          lastMatchedWrap = hit.wrap;
        }
      });

      // Anchor footer action group right after copy button in `.a-msg-ft`
      const targetWrap = (lastMatchedWrap && lastMatchedWrap.querySelector('.a-msg-ft'))
        ? lastMatchedWrap
        : [...wraps].reverse().find((w) => w.querySelector('.a-msg-ft'));
      const ft = targetWrap?.querySelector('.a-msg-ft');
      if (ft) {
        const group = document.createElement('span');
        group.className = 'rev-ft-group';

        const listBtn = document.createElement('button');
        listBtn.type = 'button';
        listBtn.className = 'rev-ft-pill rev-ft-count' + (state.panelOpen ? ' is-open' : '');
        listBtn.title = '查看和管理全部待打回批注';
        listBtn.textContent = `✎ ${list.length} 条批注`;
        listBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          toggleReviewPanel(listBtn, false);
        });

        const rejectBtn = document.createElement('button');
        rejectBtn.type = 'button';
        rejectBtn.className = 'rev-ft-pill rev-ft-reject';
        rejectBtn.title = '汇总批注并打回给 AI 重新处理';
        rejectBtn.textContent = '↩ 打回';
        rejectBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openReviewPanel(rejectBtn, true);
        });

        group.appendChild(listBtn);
        group.appendChild(rejectBtn);

        // Place immediately to the right of the copy button (first action button in `.a-msg-ft`)
        const firstChild = ft.firstElementChild;
        if (firstChild && firstChild.nextSibling) ft.insertBefore(group, firstChild.nextSibling);
        else ft.appendChild(group);
      }
    }
  } finally {
    queueMicrotask(() => { syncGuard = false; });
  }
}

const REV_EDIT_ICON_SVG = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
  </svg>
);

function ensureOverlayMounted() {
  if (!threadDelegated) {
    threadDelegated = true;
    document.addEventListener('click', (e) => {
      const target = e.target?.closest?.('.rev-hl-badge, mark.rev-hl');
      if (!target || !$('thread')?.contains(target)) return;
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed && String(sel.toString() || '').trim().length >= 2) return;
      const annId = target.dataset.annId;
      const ann = state.annotations.find((x) => x.id === annId);
      if (!ann) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = target.getBoundingClientRect();
      if (window.S?.sid) state.sid = window.S.sid;
      state.panelOpen = false;
      state.composer = {
        mode: 'edit',
        id: ann.id,
        quote: ann.quote,
        prefix: ann.prefix || '',
        suffix: ann.suffix || '',
        turnIndex: ann.turnIndex ?? -1,
        msgTextHash: ann.msgTextHash || '',
        initialNote: ann.note,
        anchorRect: { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right, width: rect.width, height: rect.height },
      };
      emit();
      syncDom();
    }, true);
  }
  if (!overlayHost || !overlayHost.isConnected) {
    overlayHost = document.createElement('div');
    overlayHost.id = 'reviewAnnotationsOverlayHost';
    overlayHost.dataset.zone = 'purple';
    document.body.appendChild(overlayHost);
    overlayRoot = createRoot(overlayHost);
    overlayRoot.render(<ReviewOverlayRoot />);
  }
}

function clampPopoverPos(popEl, anchorRect, preferAbove = false) {
  if (!popEl) return;
  const vv = window.visualViewport;
  const vLeft = vv ? (vv.offsetLeft || 0) : 0;
  const vTop = vv ? (vv.offsetTop || 0) : 0;
  const vw = vv ? vv.width : (window.innerWidth || 360);
  const vh = vv ? vv.height : (window.innerHeight || 600);
  const isNarrow = vw <= 680;
  if (isNarrow) {
    popEl.style.left = `${Math.round(vLeft + 10)}px`;
    popEl.style.right = '10px';
    popEl.style.width = `${Math.max(260, Math.round(vw - 20))}px`;
    const ph = popEl.offsetHeight || 220;
    const top = Math.max(vTop + 12, Math.min(vTop + vh - ph - 12, Math.round(vTop + (vh - ph) * 0.22)));
    popEl.style.top = `${top}px`;
    return;
  }
  popEl.style.right = '';
  popEl.style.width = '';
  const pw = popEl.offsetWidth || 340;
  const ph = popEl.offsetHeight || 220;
  const r = anchorRect || { left: vw / 2 - 40, top: vh / 2 - 20, bottom: vh / 2 + 20, width: 80, height: 40 };
  const pad = 12;
  const left = Math.min(Math.max(vLeft + pad, vLeft + vw - pw - pad), Math.max(vLeft + pad, Math.round(r.left + (r.width || 0) / 2 - pw / 2)));
  let top = preferAbove ? Math.round(r.top - ph - 10) : Math.round((r.bottom ?? (r.top + 24)) + 8);
  if (preferAbove && top < vTop + pad) top = Math.round((r.bottom ?? (r.top + 24)) + 8);
  if (!preferAbove && top + ph > vTop + vh - pad) {
    const above = Math.round(r.top - ph - 10);
    if (above >= vTop + pad) top = above;
  }
  top = Math.min(Math.max(vTop + pad, vTop + vh - ph - pad), Math.max(vTop + pad, top));
  popEl.style.left = `${left}px`;
  popEl.style.top = `${top}px`;
}

function toggleReviewPanel(anchorEl, focusSummary = false) {
  if (state.panelOpen && !focusSummary) {
    state.panelOpen = false;
    emit();
    syncDom();
    return;
  }
  openReviewPanel(anchorEl, focusSummary);
}

function openReviewPanel(anchorEl, focusSummary = false) {
  ensureOverlayMounted();
  if (window.S?.sid) state.sid = window.S.sid;
  const rect = anchorEl?.getBoundingClientRect?.();
  state.composer = null;
  state.panelOpen = true;
  state.panelFocusSummary = Boolean(focusSummary);
  state.panelAnchorRect = rect
    ? { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right, width: rect.width, height: rect.height }
    : null;
  emit();
  syncDom();
}

async function persistAnnotation(payload) {
  const sid = window.S?.sid;
  if (!sid) {
    window.toast?.('请先在有效会话中批注', { tone: 'warn' });
    return null;
  }
  const r = await api(`/api/session/${sid}/annotations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (window.S?.sid === sid && Array.isArray(r?.annotations)) {
    state.sid = sid;
    state.annotations = r.annotations;
    if (typeof r.summary === 'string') state.summary = r.summary;
    emit();
    syncDom();
  }
  return r?.annotation || null;
}

async function deleteAnnotation(id) {
  const sid = window.S?.sid;
  if (!sid) return;
  const qs = id ? `id=${encodeURIComponent(id)}` : 'all=1';
  const r = await api(`/api/session/${sid}/annotations?${qs}`, { method: 'DELETE' });
  if (window.S?.sid === sid && Array.isArray(r?.annotations)) {
    state.sid = sid;
    state.annotations = r.annotations;
    state.summary = typeof r.summary === 'string' ? r.summary : '';
    if (!state.annotations.length) state.panelOpen = false;
    emit();
    syncDom();
  }
}

function isImeComposingEvent(e, composingRef, lastCompEndAtRef) {
  const ne = e?.nativeEvent || e;
  if (composingRef?.current) return true;
  if (ne?.isComposing || e?.isComposing || ne?.keyCode === 229 || e?.keyCode === 229) return true;
  if (lastCompEndAtRef?.current && (performance.now() - lastCompEndAtRef.current) < 40) return true;
  return false;
}

function scheduleSaveSummary(nextSummary, { skipPersist = false } = {}) {
  state.summary = nextSummary;
  clearTimeout(summarySaveTimer);
  summarySaveTimer = null;
  if (skipPersist) return;
  const sid = window.S?.sid;
  if (!sid) return;
  summarySaveTimer = setTimeout(() => {
    summarySaveTimer = null;
    if (window.S?.sid !== sid) return;
    api(`/api/session/${sid}/annotations`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summary: state.summary }),
    }).catch(() => {});
  }, 420);
}

function focusAnnotationInThread(annId) {
  const thr = $('thread');
  if (!thr) return;
  const mk = thr.querySelector(`mark.rev-hl[data-ann-id="${CSS.escape(String(annId))}"]`);
  if (!mk) {
    window.toast?.('该条批注对应的原文不在当前已加载视野内', { tone: 'info' });
    return;
  }
  mk.scrollIntoView({ behavior: 'smooth', block: 'center' });
  mk.classList.remove('rev-hl-flash');
  void mk.offsetWidth;
  mk.classList.add('rev-hl-flash');
  setTimeout(() => mk.classList.remove('rev-hl-flash'), 1600);
}

async function triggerSubmitRejection() {
  if (state.submitting) return;
  if (!state.annotations.length) {
    window.toast?.('还没有批注内容', { tone: 'info' });
    return;
  }
  clearTimeout(summarySaveTimer);
  summarySaveTimer = null;
  const liveSummary = document.querySelector('.rev-summary-ta')?.value;
  const finalSummary = String(liveSummary !== undefined ? liveSummary : (state.summary || '')).trim();
  state.summary = finalSummary;
  const reviewPack = {
    ...(finalSummary ? { summary: finalSummary } : {}),
    items: state.annotations.map((x) => ({ ...x })),
  };
  state.submitting = true;
  emit();
  try {
    if (typeof window.sendReviewRejection !== 'function') {
      throw new Error('发送通道未就绪');
    }
    const res = await window.sendReviewRejection(reviewPack);
    if (res?.ok) {
      state.panelOpen = false;
      state.composer = null;
      state.annotations = [];
      state.summary = '';
      emit();
      syncDom();
    }
  } catch (err) {
    window.toast?.(err?.message || '打回发送失败', { tone: 'err' });
  } finally {
    state.submitting = false;
    emit();
  }
}

/* ── React Overlay Components ── */
function ReviewComposerPopover({ composer, closing = false, onClose }) {
  const popRef = useRef(null);
  const taRef = useRef(null);
  const onCloseRef = useRef(onClose);
  const composingRef = useRef(false);
  const lastCompEndAtRef = useRef(0);
  onCloseRef.current = onClose;
  const [hasText, setHasText] = useState(() => Boolean(String(composer.initialNote || '').trim()));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const initVal = composer.initialNote || '';
    if (taRef.current) taRef.current.value = initVal;
    setHasText(Boolean(initVal.trim()));
    composingRef.current = false;
    lastCompEndAtRef.current = 0;
    const t = setTimeout(() => {
      taRef.current?.focus();
      const len = initVal.length;
      try { taRef.current?.setSelectionRange(len, len); } catch { /* ignore */ }
    }, 10);
    return () => clearTimeout(t);
  }, [composer]);

  useLayoutEffect(() => {
    const syncPos = () => clampPopoverPos(popRef.current, composer.anchorRect, false);
    syncPos();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', syncPos, { passive: true });
    vv?.addEventListener('scroll', syncPos, { passive: true });
    return () => {
      vv?.removeEventListener('resize', syncPos);
      vv?.removeEventListener('scroll', syncPos);
    };
  }, [composer]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (isImeComposingEvent(e, composingRef, lastCompEndAtRef)) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  const handleSave = async () => {
    const trimmed = String(taRef.current?.value || '').trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      await persistAnnotation({
        ...(composer.id ? { id: composer.id } : {}),
        quote: composer.quote,
        note: trimmed,
        prefix: composer.prefix,
        suffix: composer.suffix,
        turnIndex: composer.turnIndex,
        msgTextHash: composer.msgTextHash,
      });
      onCloseRef.current();
    } catch (err) {
      window.toast?.(err?.message || '保存批注失败', { tone: 'err' });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!composer.id || saving) return;
    setSaving(true);
    try {
      await deleteAnnotation(composer.id);
      onCloseRef.current();
    } catch (err) {
      window.toast?.(err?.message || '删除批注失败', { tone: 'err' });
    } finally {
      setSaving(false);
    }
  };

  const editNum = composer.id ? (state.annotations.findIndex((x) => x.id === composer.id) + 1) : 0;

  return (
    <div ref={popRef} className={`rev-pop rev-composer-pop${closing ? ' is-closing' : ''}`} role="dialog" aria-label="批注回复内容">
      <div className="rev-pop-head">
        <span className="rev-pop-title">
          <span className="rev-pop-ico">{REV_EDIT_ICON_SVG}</span>
          <span>{composer.mode === 'edit' ? `编辑批注 #${editNum || ''}` : `添加批注 #${state.annotations.length + 1}`}</span>
        </span>
        <button type="button" className="rev-pop-close" title="关闭 (Esc)" onClick={onClose}>×</button>
      </div>
      <div className="rev-pop-quote">{composer.quote}</div>
      <textarea
        ref={taRef}
        className="rev-pop-ta"
        rows={3}
        defaultValue={composer.initialNote || ''}
        spellCheck={false}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          lastCompEndAtRef.current = performance.now();
          setHasText(Boolean(e.target.value.trim()));
        }}
        onChange={(e) => {
          const nextHas = Boolean(e.target.value.trim());
          setHasText((prev) => (prev === nextHas ? prev : nextHas));
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            if (isImeComposingEvent(e, composingRef, lastCompEndAtRef)) return;
            e.preventDefault();
            handleSave();
          }
        }}
      />
      <div className="rev-pop-foot">
        <div className="rev-pop-acts">
          {composer.mode === 'edit' && (
            <button type="button" className="rev-btn danger" disabled={saving} onClick={handleDelete}>删除</button>
          )}
          <button type="button" className="rev-btn primary" disabled={saving || !hasText} onClick={handleSave}>
            {saving ? '保存中…' : '保存批注'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ReviewListPopover({ annotations, summary, anchorRect, focusSummary, submitting, closing = false, onClose }) {
  const popRef = useRef(null);
  const sumRef = useRef(null);
  const onCloseRef = useRef(onClose);
  const composingRef = useRef(false);
  const lastCompEndAtRef = useRef(0);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const syncPos = () => clampPopoverPos(popRef.current, anchorRect, true);
    syncPos();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', syncPos, { passive: true });
    vv?.addEventListener('scroll', syncPos, { passive: true });
    return () => {
      vv?.removeEventListener('resize', syncPos);
      vv?.removeEventListener('scroll', syncPos);
    };
  }, [anchorRect, annotations.length]);

  useEffect(() => {
    const elTa = sumRef.current;
    if (!elTa) return;
    if (document.activeElement === elTa || composingRef.current || summarySaveTimer) return;
    if (elTa.value !== summary) elTa.value = summary;
  }, [summary]);

  useEffect(() => {
    if (focusSummary) {
      const t = setTimeout(() => sumRef.current?.focus(), 20);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [focusSummary]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (isImeComposingEvent(e, composingRef, lastCompEndAtRef)) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  const handleEditItem = (ann) => {
    const mk = $('thread')?.querySelector(`mark.rev-hl[data-ann-id="${CSS.escape(ann.id)}"]`);
    const r = mk?.getBoundingClientRect?.() || anchorRect;
    state.panelOpen = false;
    state.composer = {
      mode: 'edit',
      id: ann.id,
      quote: ann.quote,
      prefix: ann.prefix || '',
      suffix: ann.suffix || '',
      turnIndex: ann.turnIndex ?? -1,
      msgTextHash: ann.msgTextHash || '',
      initialNote: ann.note,
      anchorRect: r ? { left: r.left, top: r.top, bottom: r.bottom, right: r.right, width: r.width, height: r.height } : null,
    };
    emit();
    syncDom();
  };

  return (
    <div ref={popRef} className={`rev-pop rev-list-pop${closing ? ' is-closing' : ''}`} role="dialog" aria-label="批注打回清单">
      <div className="rev-pop-head">
        <span className="rev-pop-title">{`待打回批注 · ${annotations.length} 条`}</span>
        <div className="rev-pop-head-acts">
          <button
            type="button"
            className="rev-btn-link danger"
            disabled={submitting}
            onClick={() => deleteAnnotation('')}
          >清空</button>
          <button type="button" className="rev-pop-close" title="关闭 (Esc)" onClick={onClose}>×</button>
        </div>
      </div>

      <div className="rev-list-body">
        {annotations.map((ann, idx) => (
          <div key={ann.id} className="rev-list-item">
            <div className="rev-list-item-main">
              <button
                type="button"
                className="rev-list-quote"
                title="点击定位原文"
                onClick={() => focusAnnotationInThread(ann.id)}
              >
                <span className="rev-list-num">{idx + 1}</span>
                <span className="rev-list-quote-txt">{ann.quote}</span>
              </button>
              <div className="rev-list-note">{ann.note}</div>
            </div>
            <div className="rev-list-item-acts">
              <button type="button" className="rev-mini-btn" title="编辑批注" onClick={() => handleEditItem(ann)}>编辑</button>
              <button type="button" className="rev-mini-btn danger" title="删除批注" onClick={() => deleteAnnotation(ann.id)}>删除</button>
            </div>
          </div>
        ))}
      </div>

      <div className="rev-list-foot">
        <textarea
          ref={sumRef}
          className="rev-summary-ta"
          rows={2}
          placeholder="总体说明（选填）"
          defaultValue={summary}
          spellCheck={false}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            lastCompEndAtRef.current = performance.now();
            scheduleSaveSummary(e.target.value);
          }}
          onChange={(e) => scheduleSaveSummary(e.target.value, { skipPersist: composingRef.current })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              if (isImeComposingEvent(e, composingRef, lastCompEndAtRef)) return;
              e.preventDefault();
              triggerSubmitRejection();
            }
          }}
        />
        <div className="rev-list-foot-bar">
          <button
            type="button"
            className="rev-btn primary reject"
            disabled={submitting || !annotations.length}
            onClick={triggerSubmitRejection}
          >
            {submitting ? '正在打回…' : `↩ 确认打回 (${annotations.length})`}
          </button>
        </div>
      </div>
    </div>
  );
}

function ReviewOverlayRoot() {
  const [, setRev] = useState(0);
  useEffect(() => {
    const fn = (r) => setRev(r);
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, []);

  const composerPres = usePresence(state.composer, MOTION_OUT_MS.pop);
  const listData = (!state.composer && state.panelOpen && state.annotations.length > 0)
    ? {
        annotations: state.annotations,
        summary: state.summary,
        anchorRect: state.panelAnchorRect,
        focusSummary: state.panelFocusSummary,
        submitting: state.submitting,
      }
    : null;
  const listPres = usePresence(listData, MOTION_OUT_MS.pop);

  if (!composerPres.visible && !listPres.visible) return null;
  return (
    <>
      {composerPres.visible && composerPres.value && (
        <ReviewComposerPopover
          key={`${composerPres.value.mode}-${composerPres.value.id || ''}-${composerPres.value.anchorRect?.left ?? ''}-${composerPres.value.anchorRect?.top ?? ''}-${composerPres.value.quote.slice(0, 24)}`}
          composer={composerPres.value}
          closing={composerPres.closing}
          onClose={() => { state.composer = null; emit(); syncDom(); }}
        />
      )}
      {listPres.visible && listPres.value && (
        <ReviewListPopover
          annotations={listPres.value.annotations}
          summary={listPres.value.summary}
          anchorRect={listPres.value.anchorRect}
          focusSummary={listPres.value.focusSummary}
          submitting={listPres.value.submitting}
          closing={listPres.closing}
          onClose={() => { state.panelOpen = false; emit(); syncDom(); }}
        />
      )}
    </>
  );
}

/* ── Public API ── */
const AgyReview = {
  buildRejectionPrompt: buildReviewRejectionPrompt,

  getState() {
    return {
      sid: state.sid,
      annotations: state.annotations.slice(),
      summary: state.summary,
    };
  },

  setSessionState(sid, annotations, summary = '') {
    ensureOverlayMounted();
    const nextSid = String(sid || '');
    const sidChanged = Boolean(state.sid && nextSid !== state.sid);
    state.sid = nextSid;
    state.annotations = Array.isArray(annotations) ? annotations.filter((x) => x?.id && x?.quote && x?.note) : [];
    const editingSummaryLocally = !sidChanged
      && (Boolean(summarySaveTimer) || Boolean(document.activeElement?.classList?.contains('rev-summary-ta')));
    if (!editingSummaryLocally) state.summary = String(summary || '');
    if (sidChanged || !state.annotations.length) {
      state.panelOpen = false;
      if (sidChanged) state.composer = null;
    }
    emit();
    requestAnimationFrame(() => syncDom());
  },

  clearLocal() {
    clearTimeout(summarySaveTimer);
    summarySaveTimer = null;
    state.sid = '';
    state.annotations = [];
    state.summary = '';
    state.composer = null;
    state.panelOpen = false;
    emit();
    syncDom();
  },

  refreshDom() {
    ensureOverlayMounted();
    syncDom();
  },

  scheduleRefresh() {
    if (!state.annotations.length) return;
    ensureOverlayMounted();
    scheduleSyncDom();
  },

  openComposerFromSelection({ quote, range, msgBox, rect }) {
    ensureOverlayMounted();
    if (!window.S?.sid) {
      window.toast?.('请先发送消息建立会话后再批注', { tone: 'info' });
      return;
    }
    const cleanQuote = String(quote || '').trim();
    if (!cleanQuote) return;
    if (window.S?.sid) state.sid = window.S.sid;
    const msgWrap = msgBox?.closest?.('.a-msg-wrap') || null;
    const ctx = extractSelectionContext(msgBox, range, cleanQuote);
    const turnIndex = computeMsgTurnIndex(msgWrap);
    state.panelOpen = false;
    state.composer = {
      mode: 'create',
      id: '',
      quote: cleanQuote,
      prefix: ctx.prefix,
      suffix: ctx.suffix,
      turnIndex,
      msgTextHash: ctx.msgTextHash,
      initialNote: '',
      anchorRect: rect
        ? { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right, width: rect.width, height: rect.height }
        : null,
    };
    emit();
  },

  focusAnnotation: focusAnnotationInThread,
};

if (typeof window !== 'undefined') {
  window.AgyReview = AgyReview;
}

export default AgyReview;
