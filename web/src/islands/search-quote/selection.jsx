import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

/* ── Shared helpers ── */
const THREAD_SELECTABLE_SEL = '.msg-ai, .msg-user';
const resolveOfflineEngineLabel = (engineVal) => {
  const e = String(engineVal || S.serverSettings?.translateEngine || UI.translateEngine || 'hunyuan').toLowerCase();
  return e === 'hunyuan-remote' ? '混元 HY (共享)' : (e === 'argos' ? 'Argos' : '混元 HY');
};
const BTW_ICON_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1.5px;margin-right:3px" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>旁路';

function clampFloatPosition(bar, rect, useViewport = false) {
  const bw = bar.offsetWidth || 240, bh = bar.offsetHeight || 34;
  const vv = useViewport ? window.visualViewport : null;
  const vLeft = vv ? (vv.offsetLeft || 0) : 0, vTop = vv ? (vv.offsetTop || 0) : 0;
  const vw = vv ? vv.width : (window.innerWidth || 360), vh = vv ? vv.height : (window.innerHeight || 600);
  const pad = useViewport ? 8 : 10;
  const left = Math.min(Math.max(vLeft + pad, vLeft + vw - bw - pad), Math.max(vLeft + pad, Math.round(rect.left + rect.width / 2 - bw / 2)));
  let top = Math.round(rect.top - bh - 8);
  const rBottom = Number.isFinite(rect.bottom) ? rect.bottom : (rect.top + (rect.height || 20));
  if (top < vTop + 10) top = Math.min(Math.max(vTop + 10, vTop + vh - bh - 10), Math.round(rBottom + 8));
  else if (top + bh > vTop + vh - 10) top = Math.max(vTop + 10, vTop + vh - bh - 10);
  bar.style.left = `${left}px`;
  bar.style.top = `${top}px`;
}

async function collectSelectionImageEntries(rangeSnapshot) {
  if (!rangeSnapshot || typeof collectImagesFromRichRoot !== 'function') return [];
  try { return await collectImagesFromRichRoot(rangeSnapshot.cloneContents(), Number(window.AgyIdeas?.MAX_IDEA_IMAGES) || 12); }
  catch { return []; }
}

function makeSelectionCopyButton(getText, onCopied, btnClass = 'quote-float-btn quote-copy-btn', getRich = null) {
  const copyBtn = el('button', btnClass, '复制');
  copyBtn.type = 'button';
  copyBtn.title = '复制选中文本（含图片时一并复制）';
  copyBtn.addEventListener('mousedown', (e) => e.preventDefault());
  copyBtn.addEventListener('click', async (e) => {
    e.preventDefault(); e.stopPropagation();
    let ok = false;
    if (typeof getRich === 'function') {
      try {
        const payload = await getRich();
        if (payload?.html && typeof copyRichClipboardPayload === 'function') ok = Boolean((await copyRichClipboardPayload(payload))?.ok);
      } catch { /* fall back to plain text */ }
    }
    if (!ok) {
      ok = typeof copyTextSafe === 'function'
        ? await copyTextSafe(getText())
        : await navigator.clipboard?.writeText?.(getText()).then(() => true).catch(() => false);
    }
    if (!ok) { toast?.('复制失败，请长按使用系统复制', { tone: 'err' }); return; }
    copyBtn.textContent = '✓ 已复制';
    try { window.getSelection?.()?.removeAllRanges?.(); } catch { /* ignore */ }
    setTimeout(() => onCopied?.(), 260);
  });
  return copyBtn;
}

/* Unified selection toolbar for both preview panes and chat thread bubbles */
function buildSelectionBar({ className, btnClass, copyClass, text, rect, rangeSnapshot, sourceMsgId, isAiMsg, msgBox, quoteLabel, onQuote, onDismiss, extraZ, useViewport }) {
  const bar = el('div', className);
  if (extraZ) { bar.style.position = 'fixed'; bar.style.zIndex = String(extraZ); }
  bar.addEventListener('mousedown', (e) => e.preventDefault());
  bar.addEventListener('mouseup', (e) => e.stopPropagation());
  if (useViewport) {
    bar.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); });
    bar.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
    bar.addEventListener('touchend', (e) => e.stopPropagation(), { passive: true });
  }
  const addBtn = (cls, label, title, onClick, isHtml = false) => {
    const b = el('button', cls);
    b.type = 'button';
    if (title) b.title = title;
    if (isHtml) b.innerHTML = label;
    else if (label === '★ 收藏') b.append(el('span', 'idea-star-glyph', '★'), document.createTextNode(' 收藏'));
    else b.textContent = label;
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick(); });
    bar.appendChild(b);
  };
  bar.appendChild(makeSelectionCopyButton(() => text, onDismiss, copyClass, rangeSnapshot ? () => richFragmentToClipboardPayload(rangeSnapshot.cloneContents()) : null));
  if (quoteLabel && typeof onQuote === 'function') addBtn(btnClass, quoteLabel, '', onQuote);
  if (window.AgyIdeas) {
    const saveCls = useViewport ? `${btnClass} quote-idea-btn` : btnClass;
    const basePayload = sourceMsgId ? { quote: text, sourceMsgId } : { quote: text };
    addBtn(saveCls, '★ 收藏', '收藏到收藏夹（可备注或直接确认）', async () => {
      const snap = rangeSnapshot?.cloneRange?.() || null; onDismiss();
      window.AgyIdeas.openQuickCapture({ ...basePayload, initialImages: await collectSelectionImageEntries(snap) });
    });
    if (isAiMsg && window.AgyReview?.openComposerFromSelection) {
      addBtn(`${btnClass} quote-review-btn`, '✎ 批注', '批注这段 AI 回复（支持多处汇总一键打回）', () => {
        const snap = rangeSnapshot?.cloneRange?.() || null;
        const r = rect ? { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right, width: rect.width, height: rect.height } : null;
        onDismiss();
        window.AgyReview.openComposerFromSelection({ quote: text, range: snap, msgBox, rect: r });
      });
    }
  } else if (isAiMsg && window.AgyReview?.openComposerFromSelection) {
    addBtn(`${btnClass} quote-review-btn`, '✎ 批注', '批注这段 AI 回复（支持多处汇总一键打回）', () => {
      const snap = rangeSnapshot?.cloneRange?.() || null;
      const r = rect ? { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right, width: rect.width, height: rect.height } : null;
      onDismiss();
      window.AgyReview.openComposerFromSelection({ quote: text, range: snap, msgBox, rect: r });
    });
  }
  if (window.AgyBtw?.openWithQuote) {
    addBtn(useViewport ? `${btnClass} quote-btw-btn` : btnClass, BTW_ICON_SVG, '在旁路中提问（不打断主对话）', () => {
      onDismiss(); window.AgyBtw.openWithQuote(text);
    }, true);
  }
  document.body.appendChild(bar);
  clampFloatPosition(bar, rect, useViewport);
  return bar;
}

/* ── Offline Translation Popover ── */
let selTranslatePop = null, selTranslateSeq = 0, selTranslateAbortCtrl = null, selTranslateBound = false;
let selTranslateRoot = null;

function positionTranslatePop(pop, anchorRect) {
  if (!pop?.isConnected) return;
  const pw = pop.offsetWidth || 340, ph = pop.offsetHeight || 130;
  const r = anchorRect && Number.isFinite(anchorRect.left) ? anchorRect
    : { left: Math.round(window.innerWidth / 2 - pw / 2), top: Math.round(window.innerHeight / 2 - 40), bottom: Math.round(window.innerHeight / 2), width: 120, height: 24 };
  const left = Math.min(window.innerWidth - pw - 12, Math.max(12, Math.round(r.left)));
  const rBottom = Number.isFinite(r.bottom) ? r.bottom : (r.top + (r.height || 0));
  let top = Math.round(rBottom + 8);
  if (top + ph > window.innerHeight - 12) { const above = Math.round((r.top || 0) - ph - 8); top = above >= 12 ? above : Math.max(12, window.innerHeight - ph - 12); }
  pop.style.left = `${left}px`; pop.style.top = `${top}px`;
}

export function closeOfflineTranslatePop() {
  selTranslateSeq += 1;
  try { selTranslateAbortCtrl?.abort(); } catch { /* ignore */ }
  selTranslateAbortCtrl = null;
  if (selTranslatePop) {
    const closing = selTranslatePop, root = selTranslateRoot;
    selTranslatePop = null; selTranslateRoot = null;
    const cleanup = () => { try { root?.unmount(); } catch { /* ignore */ } closing.remove(); };
    if (typeof animateOutAndRemove === 'function') { animateOutAndRemove(closing, 135); setTimeout(() => { try { root?.unmount(); } catch { /* ignore */ } }, 155); }
    else cleanup();
  }
}

function TranslatePopoverView({ title, body, isError, translatedText, onClose }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <div className="sel-tr-head">
        <span className="sel-tr-title">{title}</span>
        <div className="sel-tr-acts">
          <button type="button" className="sel-tr-copy" disabled={!translatedText} title="复制译文" onClick={async (e) => {
            e.preventDefault(); e.stopPropagation();
            if (!translatedText) return;
            if (typeof copyTextSafe === 'function' && await copyTextSafe(translatedText)) { setCopied(true); setTimeout(() => setCopied(false), 1200); }
            else toast('复制失败，请手动复制', { tone: 'err' });
          }}>{copied ? '已复制' : '复制'}</button>
          <button type="button" className="sel-tr-close" title="关闭 (Esc)" onClick={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); }}>×</button>
        </div>
      </div>
      <div className={'sel-tr-body' + (isError ? ' is-error' : '')}>{body}</div>
    </>
  );
}

window.__agyShowOfflineTranslate = async function (rawText, anchorRect) {
  const cleanText = String(rawText || '').trim();
  if (!cleanText) return;
  if (!selTranslateBound) {
    selTranslateBound = true;
    document.addEventListener('mousedown', (e) => { if (selTranslatePop && !selTranslatePop.contains(e.target)) closeOfflineTranslatePop(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && selTranslatePop?.isConnected) { e.preventDefault(); e.stopPropagation(); closeOfflineTranslatePop(); } }, true);
  }
  const mySeq = ++selTranslateSeq;
  try { selTranslateAbortCtrl?.abort(); } catch { /* ignore */ }
  const ac = new AbortController(); selTranslateAbortCtrl = ac;
  if (!selTranslatePop?.isConnected) {
    selTranslatePop = el('div', 'sel-translate-pop');
    selTranslatePop.style.position = 'fixed'; selTranslatePop.style.zIndex = '9600';
    document.body.appendChild(selTranslatePop);
    selTranslateRoot = createRoot(selTranslatePop);
  }
  const paint = (props) => {
    selTranslateRoot?.render(<TranslatePopoverView {...props} onClose={closeOfflineTranslatePop} />);
    requestAnimationFrame(() => positionTranslatePop(selTranslatePop, anchorRect));
  };
  paint({ title: `离线翻译 · ${resolveOfflineEngineLabel()}`, body: '正在离线翻译…', isError: false, translatedText: '' });
  try {
    const r = await api('/api/translate', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: ac.signal, body: JSON.stringify({ text: cleanText.slice(0, 4000) }) });
    if (mySeq !== selTranslateSeq || !selTranslatePop?.isConnected) return;
    if (r?.ok && typeof r.translated === 'string' && r.translated.trim()) paint({ title: `离线翻译 · ${resolveOfflineEngineLabel(r.engine)}`, body: r.translated.trim(), isError: false, translatedText: r.translated.trim() });
    else paint({ title: `离线翻译 · ${resolveOfflineEngineLabel()}`, body: r?.error || '离线翻译失败，请确认本地翻译模型已启动', isError: true, translatedText: '' });
  } catch (err) {
    if (err?.name === 'AbortError' || ac.signal.aborted || mySeq !== selTranslateSeq || !selTranslatePop?.isConnected) return;
    paint({ title: `离线翻译 · ${resolveOfflineEngineLabel()}`, body: err?.message || '离线翻译请求失败', isError: true, translatedText: '' });
  } finally { if (selTranslateAbortCtrl === ac) selTranslateAbortCtrl = null; }
};

/* ── Shared Preview Selection Bar (Right Panel & Doc Modal) ── */
let previewSelBar = null, previewSelContainer = null, previewSelGlobalBound = false;
export function hidePreviewSelectionBar(immediate = false) {
  const bar = previewSelBar;
  previewSelBar = null;
  previewSelContainer = null;
  if (!bar) return;
  if (!immediate && typeof animateOutAndRemove === 'function') animateOutAndRemove(bar, 135);
  else bar.remove();
}
window.__agyHidePreviewSelectionBar = hidePreviewSelectionBar;

function computePreSelectionLines(containerEl, range) {
  const anc = range?.commonAncestorContainer?.nodeType === 1 ? range.commonAncestorContainer : range?.commonAncestorContainer?.parentElement;
  const pre = containerEl?.tagName === 'PRE' ? containerEl : (anc?.closest?.('pre') && containerEl?.contains(anc.closest('pre')) ? anc.closest('pre') : null);
  if (!pre) return null;
  try {
    const rS = document.createRange(); rS.setStart(pre, 0); rS.setEnd(range.startContainer, range.startOffset);
    const startLine = (rS.toString().match(/\n/g) || []).length + 1;
    const rE = document.createRange(); rE.setStart(pre, 0); rE.setEnd(range.endContainer, range.endOffset);
    let endLine = (rE.toString().match(/\n/g) || []).length + 1;
    if (endLine > startLine && range.toString().endsWith('\n')) endLine -= 1;
    return { startLine, endLine: Math.max(startLine, endLine) };
  } catch { return null; }
}

function getPreviewSelectionSnapshot(containerEl, lastMousePt) {
  if (!containerEl?.isConnected) return null;
  const active = document.activeElement;
  if (active?.tagName === 'TEXTAREA' && containerEl.contains(active)) {
    const st = active.selectionStart ?? 0, ed = active.selectionEnd ?? 0;
    if (ed <= st) return null;
    const rawSel = active.value.slice(st, ed), text = rawSel.trim();
    if (text.length < 2) return null;
    const startLine = (active.value.slice(0, st).match(/\n/g) || []).length + 1;
    let endLine = (active.value.slice(0, ed).match(/\n/g) || []).length + 1;
    if (endLine > startLine && rawSel.endsWith('\n')) endLine -= 1;
    const tr = active.getBoundingClientRect();
    const rect = lastMousePt && (Date.now() - lastMousePt.at) < 400
      ? { left: Math.max(tr.left, Math.min(tr.right, lastMousePt.x - 30)), top: Math.max(tr.top, Math.min(tr.bottom, lastMousePt.y - 14)), bottom: Math.max(tr.top, Math.min(tr.bottom, lastMousePt.y + 10)), width: 60, height: 24 }
      : { left: tr.left + tr.width / 2 - 40, top: tr.top + 18, bottom: tr.top + 42, width: 80, height: 24 };
    return { text, rect, lineRange: { startLine, endLine: Math.max(startLine, endLine) }, textarea: active };
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  if (!containerEl.contains(range.startContainer) || !containerEl.contains(range.endContainer)) return null;
  const text = String(sel.toString() || '').trim();
  if (text.length < 2) return null;
  let rect = range.getBoundingClientRect();
  if (!rect || (!rect.width && !rect.height)) rect = range.getClientRects?.()[0];
  if (!rect || (!rect.width && !rect.height)) return null;
  return { text, rect, range: range.cloneRange(), lineRange: computePreSelectionLines(containerEl, range) };
}

window.__agyBindPreviewSelectionBar = function (containerEl, getMetaFn) {
  if (!containerEl) return;
  containerEl._agySelMetaFn = typeof getMetaFn === 'function' ? getMetaFn : () => ({});
  if (containerEl._agySelBarBound) return;
  containerEl._agySelBarBound = true;
  if (!previewSelGlobalBound) {
    previewSelGlobalBound = true;
    document.addEventListener('mousedown', (e) => { if (previewSelBar && !previewSelBar.contains(e.target)) hidePreviewSelectionBar(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && previewSelBar) { e.preventDefault(); e.stopPropagation(); hidePreviewSelectionBar(); } }, true);
    document.addEventListener('selectionchange', () => {
      if (!previewSelBar || !previewSelContainer) return;
      if (!previewSelContainer.isConnected) { hidePreviewSelectionBar(); return; }
      const active = document.activeElement;
      if (active?.tagName === 'TEXTAREA' && previewSelContainer.contains(active)) { if ((active.selectionEnd ?? 0) - (active.selectionStart ?? 0) < 2) hidePreviewSelectionBar(); return; }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) { hidePreviewSelectionBar(); return; }
      const r = sel.getRangeAt(0);
      if (!previewSelContainer.contains(r.startContainer) || !previewSelContainer.contains(r.endContainer) || String(sel.toString() || '').trim().length < 2) hidePreviewSelectionBar();
    });
    window.addEventListener('resize', hidePreviewSelectionBar, { passive: true });
  }
  let lastMousePt = null, timer = null;
  const showBar = () => {
    const snap = getPreviewSelectionSnapshot(containerEl, lastMousePt);
    if (!snap) { if (previewSelContainer === containerEl) hidePreviewSelectionBar(); return; }
    const meta = containerEl._agySelMetaFn?.() || {};
    const relPath = String(meta.relPath || '').replace(/\\/g, '/').trim();
    const lr = snap.lineRange;
    const lineTag = lr ? (lr.endLine > lr.startLine ? `#L${lr.startLine}-L${lr.endLine}` : `#L${lr.startLine}`) : '';
    const refHeader = relPath ? `@${relPath}${lineTag}` : '';
    const body = snap.text.split(/\r?\n/).map((line) => `> ${line}`).join('\n');
    const snippet = refHeader ? `${refHeader}\n${body}\n` : `${body}\n`;
    const clearCurSel = () => {
      try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
      if (snap.textarea) try { snap.textarea.setSelectionRange(snap.textarea.selectionEnd, snap.textarea.selectionEnd); } catch { /* ignore */ }
    };
    hidePreviewSelectionBar(true);
    previewSelBar = buildSelectionBar({
      className: 'sel-float-bar', btnClass: 'sel-float-btn', copyClass: 'sel-float-btn sel-copy-btn',
      text: snap.text, rect: snap.rect, rangeSnapshot: snap.range || null, sourceMsgId: '', quoteLabel: '引用到输入框', extraZ: 9550, useViewport: false,
      onDismiss: (keepSel) => { hidePreviewSelectionBar(); if (!keepSel) clearCurSel(); },
      onQuote: () => {
        hidePreviewSelectionBar(); clearCurSel();
        if (meta.isModal) closeDocPreviewModal?.();
        if (typeof isCurrentComposerHidden === 'function' && isCurrentComposerHidden()) toggleComposerHidden?.();
        const inp = $('input');
        if (inp) {
          const cur = inp.value || '', prefix = cur && !/\n$/.test(cur) ? '\n' : '';
          inp.focus();
          if (typeof insertText === 'function') insertText(prefix + snippet);
          else { inp.value = cur + prefix + snippet; inp.dispatchEvent(new Event('input')); }
          inp.focus();
        }
      },
    });
    previewSelContainer = containerEl;
  };
  const scheduleShow = () => { clearTimeout(timer); timer = setTimeout(showBar, 12); };
  containerEl.addEventListener('mouseup', (e) => { lastMousePt = { x: e.clientX, y: e.clientY, at: Date.now() }; scheduleShow(); });
  containerEl.addEventListener('touchend', scheduleShow, { passive: true });
  containerEl.addEventListener('keyup', scheduleShow);
  containerEl.addEventListener('scroll', () => { if (previewSelContainer === containerEl) hidePreviewSelectionBar(); }, { passive: true });
};

/* ── Select-Text-to-Quote & Jump Back ── */
let quoteFloatBtn = null, quoteDockRoot = null;
export function hideQuoteFloatBtn(immediate = false) {
  const bar = quoteFloatBtn;
  quoteFloatBtn = null;
  if (!bar) return;
  if (!immediate && typeof animateOutAndRemove === 'function') animateOutAndRemove(bar, 135);
  else bar.remove();
}

export function renderQuoteDock() {
  const dock = $('quoteDock');
  if (!dock) return;
  const q = S.pendingQuote;
  if (!q?.text) { dock.hidden = true; quoteDockRoot?.render(null); syncSendReady(); return; }
  dock.hidden = false;
  if (!quoteDockRoot) quoteDockRoot = createRoot(dock);
  quoteDockRoot.render(
    <>
      <span className="quote-dock-txt">{`引用：${q.text}`}</span>
      <button type="button" className="quote-dock-x" title="取消引用" onClick={() => { S.pendingQuote = null; renderQuoteDock(); }}>×</button>
    </>,
  );
  syncSendReady();
}

export function jumpToQuotedPassage(quote) {
  const thread = $('thread');
  if (!quote || !thread) return;
  let target = null;
  if (quote.sourceMsgId) {
    const escId = CSS.escape(String(quote.sourceMsgId));
    target = thread.querySelector(`.a-msg-wrap[data-ai-msg-id="${escId}"]`) || thread.querySelector(`.u-turn[data-msg-id="${escId}"]`);
  }
  if (!target && quote.text) {
    const snippet = String(quote.text).trim().slice(0, 40);
    target = [...thread.querySelectorAll('.a-msg-wrap, .u-turn:not(.is-hidden-sys)')].find((n) => (n.textContent || '').includes(snippet)) || null;
  }
  if (!target) { toast('未在当前已加载内容中找到原文'); return; }
  const domTurns = [...thread.querySelectorAll('.u-turn:not(.is-hidden-sys)')];
  const keepRecent = typeof DEFAULT_RECENT_TURNS === 'number' ? DEFAULT_RECENT_TURNS : 4;
  if (domTurns.length > keepRecent && typeof touchHistoryInteraction === 'function') {
    let cur = target.closest('.u-turn');
    if (!cur) {
      let top = target; while (top && top.parentElement !== thread) top = top.parentElement;
      while (top && !top.classList?.contains('u-turn')) top = top.previousElementSibling;
      cur = top;
    }
    const idx = cur ? domTurns.indexOf(cur) : -1;
    if (idx >= 0 && idx < domTurns.length - keepRecent) touchHistoryInteraction(true);
  }
  const flash = target.classList?.contains('u-turn') ? (target.querySelector('.msg-user') || target) : target;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  flash.classList.remove('quote-highlight-flash'); void flash.offsetWidth; flash.classList.add('quote-highlight-flash');
  setTimeout(() => flash.classList.remove('quote-highlight-flash'), 1900);
}

export function initSelectToQuote() {
  document.addEventListener('copy', (e) => {
    if (e.defaultPrevented || !e.clipboardData || e.target?.closest?.('input, textarea, [contenteditable="true"]')) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const anc = range.commonAncestorContainer?.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer?.parentElement;
    const inThread = Boolean(anc?.closest?.(THREAD_SELECTABLE_SEL) && $('thread')?.contains(anc));
    const inPreview = Boolean(previewSelContainer?.isConnected && previewSelContainer.contains(range.startContainer) && previewSelContainer.contains(range.endContainer));
    if (!inThread && !inPreview) return;
    try {
      const payload = richFragmentToClipboardPayload(range.cloneContents());
      if (!payload.images || !payload.html) return;
      e.preventDefault(); e.clipboardData.setData('text/plain', payload.plain); e.clipboardData.setData('text/html', payload.html);
    } catch { /* keep native copy */ }
  });

  const showForSelection = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) { hideQuoteFloatBtn(); return; }
    const text = String(sel.toString() || '').trim();
    if (text.length < 2) { hideQuoteFloatBtn(); return; }
    const range = sel.getRangeAt(0);
    const anc = range.commonAncestorContainer?.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer?.parentElement;
    const msgBox = anc?.closest?.(THREAD_SELECTABLE_SEL);
    if (!msgBox || !$('thread')?.contains(msgBox)) { hideQuoteFloatBtn(); return; }
    const rect = range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) { hideQuoteFloatBtn(); return; }
    hideQuoteFloatBtn(true);
    const sourceMsgId = msgBox.closest('.a-msg-wrap')?.dataset?.aiMsgId || msgBox.closest('.u-turn')?.dataset?.msgId || '';
    const isAiMsg = msgBox.classList.contains('msg-ai');
    const dismiss = (keepSel) => { if (!keepSel) try { sel.removeAllRanges(); } catch { /* ignore */ } hideQuoteFloatBtn(); };
    quoteFloatBtn = buildSelectionBar({
      className: 'quote-float-bar', btnClass: 'quote-float-btn', copyClass: 'quote-float-btn quote-copy-btn',
      text, rect, rangeSnapshot: range.cloneRange(), sourceMsgId, isAiMsg, msgBox, extraZ: 0, useViewport: true,
      onDismiss: dismiss,
    });
  };

  const isCoarsePointer = () => Boolean(window.matchMedia?.('(pointer: coarse)')?.matches || (typeof isMobile === 'function' && isMobile()));
  let selDebounce = null;
  const schedule = (delay = 80) => { clearTimeout(selDebounce); selDebounce = setTimeout(showForSelection, delay); };
  document.addEventListener('mouseup', () => setTimeout(showForSelection, 10));
  document.addEventListener('touchend', () => { if (isCoarsePointer()) schedule(70); }, { passive: true });
  document.addEventListener('selectionchange', () => {
    if (!isCoarsePointer()) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !String(sel.toString() || '').trim()) { if (quoteFloatBtn) hideQuoteFloatBtn(); return; }
    schedule(160);
  });
  document.addEventListener('contextmenu', (e) => {
    if (!isCoarsePointer()) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !String(sel.toString() || '').trim()) return;
    const r = sel.getRangeAt(0);
    const anc = r.commonAncestorContainer?.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer?.parentElement;
    if (!anc?.closest?.(THREAD_SELECTABLE_SEL) || !$('thread')?.contains(anc)) return;
    e.preventDefault(); e.stopPropagation(); window.AgyTouch?.suppressContextMenu?.(400); schedule(30);
  }, true);
  const dismissIfOutsideQuoteBar = (e) => { if (quoteFloatBtn && !quoteFloatBtn.contains(e.target) && !e.target?.closest?.('#thread .msg-ai, #thread .msg-user')) hideQuoteFloatBtn(); };
  document.addEventListener('mousedown', dismissIfOutsideQuoteBar);
  document.addEventListener('touchstart', dismissIfOutsideQuoteBar, { passive: true });
  $('scroll')?.addEventListener('scroll', hideQuoteFloatBtn, { passive: true });
}
