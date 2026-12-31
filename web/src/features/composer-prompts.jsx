import { useEffect, useRef, useState } from 'react';
import { renderReactHost, unmountReactHost } from '../shared/hosts.js';
import { KimiIcon } from '../shared/icons.jsx';

let composerPromptCard = null;
let composerPromptCardAbort = null;
let composerPromptCardContentBox = null;
let promptSuppressClickUntil = 0;
let promptsPopoverAbort = null;
let promptEditorShell = null;
let promptSlideSelectGuard = () => false;

export function setPromptSlideSelectGuard(fn) {
  promptSlideSelectGuard = typeof fn === 'function' ? fn : () => false;
}

export function isPromptClickSuppressed() {
  return Date.now() < promptSuppressClickUntil;
}

export function closeComposerPromptCard() {
  promptSuppressClickUntil = 0;
  const contentBox = composerPromptCardContentBox || (promptEditorShell ? promptEditorShell.querySelector(':scope > .pm-qe-content') : null);
  if (contentBox) unmountReactHost(contentBox);
  composerPromptCardContentBox = null;
  if (!composerPromptCard) return;
  try { composerPromptCardAbort?.abort(); } catch { /* ignore */ }
  composerPromptCard.hidden = true;
  composerPromptCard = null;
  composerPromptCardAbort = null;
  if (window.__agyPmQuickEditKeydown) delete window.__agyPmQuickEditKeydown;
}

function promptDockGeometry(el, { preferWidth = 0 } = {}) {
  if (!el) return;
  const bar = $('bgAgentsBar');
  const barVisible = Boolean(bar && !bar.hidden && bar.getBoundingClientRect().width);
  if (barVisible) {
    if (el.parentElement !== bar) bar.appendChild(el);
    el.classList.remove('is-pm-fixed');
    el.style.position = 'absolute';
    el.style.bottom = 'calc(100% + 9px)';
    el.style.top = 'auto';
    if (typeof syncSingleBarPopover === 'function') {
      syncSingleBarPopover(el);
    } else {
      const r = bar.getBoundingClientRect();
      el.style.left = '0px';
      el.style.width = `${Math.min(bar.parentElement?.clientWidth || r.width || 380, preferWidth || r.width || 380)}px`;
    }
  } else {
    if (el.parentElement !== document.body) document.body.appendChild(el);
    const comp = $('composer');
    const cRect = comp?.getBoundingClientRect();
    const width = Math.min(preferWidth || 380, cRect?.width || 380, window.innerWidth - 24);
    el.style.position = 'fixed';
    el.style.width = `${Math.max(260, width)}px`;
    el.style.maxWidth = `${Math.max(260, window.innerWidth - 24)}px`;
    el.style.left = `${Math.max(12, Math.min(cRect ? cRect.left : (window.innerWidth - width) / 2, window.innerWidth - Math.max(260, width) - 12))}px`;
    el.style.bottom = `${Math.max(12, window.innerHeight - (cRect?.top || window.innerHeight - 120) + 9)}px`;
    el.style.top = 'auto';
  }
}

function bindPromptItemContextEdit(btn, openCtx) {
  if (!btn || typeof openCtx !== 'function' || btn.__pmCtxBound) return;
  btn.__pmCtxBound = true;
  let lpTimer = 0;
  let sx = 0;
  let sy = 0;
  let mTimer = 0;
  let mx = 0;
  let my = 0;
  const isSlideSelectGestureActive = () => Boolean(window.__agyMobileMenuSliding) || Boolean(promptSlideSelectGuard());
  const clearLp = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = 0; } };
  const clearMp = () => { if (mTimer) { clearTimeout(mTimer); mTimer = 0; } };
  btn.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    clearMp();
    clearLp();
    if (isSlideSelectGestureActive()) return;
    if (Date.now() < promptSuppressClickUntil) return;
    openCtx(ev.clientX, ev.clientY);
  });
  btn.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0 || isSlideSelectGestureActive()) return;
    mx = ev.clientX;
    my = ev.clientY;
    clearMp();
    mTimer = setTimeout(() => {
      mTimer = 0;
      if (isSlideSelectGestureActive()) return;
      promptSuppressClickUntil = Date.now() + 700;
      openCtx(0, 0);
    }, 450);
  });
  btn.addEventListener('mousemove', (ev) => {
    if (!mTimer) return;
    if (Math.hypot(ev.clientX - mx, ev.clientY - my) > 10) clearMp();
  });
  btn.addEventListener('mouseup', clearMp);
  btn.addEventListener('mouseleave', clearMp);
  btn.addEventListener('touchstart', (ev) => {
    if (ev.touches.length !== 1 || isSlideSelectGestureActive()) { clearLp(); return; }
    sx = ev.touches[0].clientX;
    sy = ev.touches[0].clientY;
    clearLp();
    lpTimer = setTimeout(() => {
      lpTimer = 0;
      if (isSlideSelectGestureActive()) return;
      promptSuppressClickUntil = Date.now() + 700;
      try { navigator.vibrate?.(8); } catch { /* ignore */ }
      openCtx(0, 0);
    }, 450);
  }, { passive: true });
  btn.addEventListener('touchmove', (ev) => {
    if (!lpTimer || !ev.touches.length) return;
    const t = ev.touches[0];
    if (Math.hypot(t.clientX - sx, t.clientY - sy) > 10) clearLp();
  }, { passive: true });
  btn.addEventListener('touchend', clearLp, { passive: true });
  btn.addEventListener('touchcancel', clearLp, { passive: true });
}

export function ContextEditBinder({ openCtx, children }) {
  const ref = useRef(null);
  const cbRef = useRef(openCtx);
  cbRef.current = openCtx;
  useEffect(() => {
    const btn = ref.current;
    if (!btn || btn.__pmCtxBound) return undefined;
    bindPromptItemContextEdit(btn, (...args) => cbRef.current?.(...args));
    return undefined;
  }, []);
  return children(ref);
}

export function ComposerPromptFoot({ fromPanel = false } = {}) {
  return (
    <div className="pm-ctx-foot">
      <button
        type="button"
        className="ctx-item page-ctx-item pm-ctx-add-btn"
        title="新增一条快捷提示词；在上方任意提示词上右击或长按可修改、删除"
        onClick={(ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          openComposerPromptCard({ idx: -1, fromPanel: Boolean(fromPanel) });
        }}
      >
        <KimiIcon name="plus" className="page-ctx-ico" />
        <span className="page-ctx-lbl">新增提示词</span>
      </button>
    </div>
  );
}

function PromptsPopoverView({ items = [] }) {
  return (
    <>
      <div className="prompts-pop-list">
        {!items.length ? <div className="prompts-pop-empty">暂无提示词，点击下方 ＋ 新增</div> : null}
        {items.map((it, idx) => {
          const firstLine = String(it.body || '').split(/\r?\n/)[0].trim();
          const short = firstLine.length > 30 ? firstLine.slice(0, 30) + '…' : firstLine;
          return (
            <ContextEditBinder key={`${idx}:${short}:${it.hk || ''}`} openCtx={() => openComposerPromptCard({ idx, fromPanel: true })}>
              {(rowRef) => (
                <button
                  ref={rowRef}
                  type="button"
                  className="ctx-item page-ctx-item prompts-pop-row"
                  title={String(it.body || '')}
                  data-tip-foot="点击插入到输入框 · 右击或长按可修改或删除"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    if (Date.now() < promptSuppressClickUntil) return;
                    if (typeof insertText === 'function') insertText(it.body);
                    closePromptsPopover();
                    window.focusIfDesktop?.($('input'));
                  }}
                >
                  <span className="page-ctx-lbl">{short || '未命名提示词'}</span>
                  {it.hk && <span className="page-ctx-hint">{it.hk}</span>}
                </button>
              )}
            </ContextEditBinder>
          );
        })}
      </div>
      <ComposerPromptFoot fromPanel />
    </>
  );
}

function ComposerPromptCard({ editing = false, idx = -1, initialBody = '', initialHk = '', reopenPanel = false, cardEl = null, onClose }) {
  const [body, setBody] = useState(initialBody);
  const [hk, setHk] = useState(initialHk);
  const [recording, setRecording] = useState(false);
  const [delArmed, setDelArmed] = useState(false);
  const [err, setErr] = useState('');

  const taRef = useRef(null);
  const hkBtnRef = useRef(null);
  const stateRef = useRef(null);
  const closedRef = useRef(false);
  const returnToPanelRef = useRef(reopenPanel);
  const closeCardRef = useRef(null);
  stateRef.current = { body, hk, recording, delArmed, err };

  const closeCard = (focusInput = true) => {
    if (closedRef.current) return;
    closedRef.current = true;
    promptSuppressClickUntil = 0;
    const box = composerPromptCardContentBox;
    composerPromptCardContentBox = null;
    if (composerPromptCard === cardEl) composerPromptCard = null;
    if (composerPromptCardAbort) {
      try { composerPromptCardAbort.abort(); } catch { /* ignore */ }
      composerPromptCardAbort = null;
    }
    if (window.__agyPmQuickEditKeydown) delete window.__agyPmQuickEditKeydown;
    if (typeof onClose === 'function') onClose();
    const cleanup = () => {
      if (box && (!cardEl || cardEl.hidden)) unmountReactHost(box);
    };
    if (cardEl && !cardEl.hidden) {
      if (returnToPanelRef.current) {
        window.cancelAnimatedClose?.(cardEl);
        cardEl.hidden = true;
        queueMicrotask(cleanup);
      } else if (typeof window.animateOutAndHide === 'function') {
        window.animateOutAndHide(cardEl, 135, cleanup);
      } else {
        cardEl.hidden = true;
        queueMicrotask(cleanup);
      }
    } else {
      queueMicrotask(cleanup);
    }
    if (returnToPanelRef.current) openPromptsPopover();
    else if (focusInput) window.focusIfDesktop?.($('input'));
  };
  closeCardRef.current = closeCard;

  const findConflict = (combo) => {
    if (!combo) return '';
    const low = combo.toLowerCase();
    const sc = typeof shortcuts !== 'undefined' && shortcuts ? shortcuts : {};
    const gm = (typeof SHORTCUT_META !== 'undefined' ? SHORTCUT_META : []).find((m) => sc[m.id] && String(sc[m.id]).toLowerCase() === low);
    if (gm) return `快捷键 ${combo} 已被「${gm.label}」占用`;
    const curList = typeof pmItems !== 'undefined' && Array.isArray(pmItems) ? pmItems : [];
    const pmConflict = curList.find((it, i) => i !== idx && it.hk && String(it.hk).toLowerCase() === low);
    if (pmConflict) {
      const preview = String(pmConflict.body || '').replace(/\s+/g, ' ').trim().slice(0, 14);
      return `快捷键 ${combo} 已被提示词「${preview || '未命名'}」占用`;
    }
    return '';
  };

  const save = () => {
    const s = stateRef.current;
    const bodyVal = String(s.body || '').trim();
    if (!bodyVal) {
      setErr('请先填写提示词内容');
      taRef.current?.focus();
      return;
    }
    const conflict = findConflict(s.hk);
    if (conflict) { setErr(conflict); return; }
    const curList = typeof pmItems !== 'undefined' && Array.isArray(pmItems) ? pmItems : null;
    if (!curList) return;
    const item = { hk: s.hk, body: bodyVal };
    if (editing && idx < curList.length) curList[idx] = item;
    else curList.push(item);
    if (typeof pmSave === 'function') pmSave();
    closeCard(true);
    toast(editing ? '已保存快捷提示词' : '已添加快捷提示词');
  };

  const keyHandlerRef = useRef(null);
  keyHandlerRef.current = (ev) => {
    const card = cardEl;
    if (closedRef.current || !card || card.hidden) return false;
    const s = stateRef.current;
    if (s.recording) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.key === 'Escape') {
        setRecording(false);
        taRef.current?.focus();
        return true;
      }
      if (ev.repeat) return true;
      const combo = (typeof comboFromEvent === 'function') ? comboFromEvent(ev) : '';
      if (!combo) return true;
      const conflict = findConflict(combo);
      if (conflict) { setErr(conflict); return true; }
      setHk(combo);
      setRecording(false);
      setErr('');
      taRef.current?.focus();
      return true;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeCard(true);
      return true;
    }
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && card.contains(ev.target)) {
      ev.preventDefault();
      ev.stopPropagation();
      save();
      return true;
    }
    if (card.contains(ev.target) || card.contains(document.activeElement)) return true;
    return false;
  };

  useEffect(() => {
    window.__agyPmQuickEditKeydown = (ev) => keyHandlerRef.current ? keyHandlerRef.current(ev) : false;
    const onPointerDown = (ev) => {
      const card = cardEl;
      if (card && !card.contains(ev.target)) {
        returnToPanelRef.current = false;
        const st = stateRef.current;
        const bodyVal = String(st?.body || '').trim();
        const curList = typeof pmItems !== 'undefined' && Array.isArray(pmItems) ? pmItems : null;
        if (bodyVal && curList && !findConflict(st?.hk || '')) {
          const item = { hk: st?.hk || '', body: bodyVal };
          if (editing && idx >= 0 && idx < curList.length) curList[idx] = item;
          else if (!editing) curList.push(item);
          if (typeof pmSave === 'function') pmSave();
        }
        closeCardRef.current?.(false);
      }
    };
    const onResize = () => {
      returnToPanelRef.current = false;
      closeCardRef.current?.(false);
    };
    document.addEventListener('pointerdown', onPointerDown, { capture: true });
    window.addEventListener('resize', onResize);
    return () => {
      closedRef.current = true;
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
      if (window.__agyPmQuickEditKeydown) delete window.__agyPmQuickEditKeydown;
    };
  }, []);

  return (
    <>
      <div className="pm-qe-title">{editing ? '修改快捷提示词' : '新增快捷提示词'}</div>

      <div className="pm-qe-label">提示词内容</div>
      <textarea
        ref={taRef}
        className="pm-qe-body"
        rows={3}
        aria-label="提示词内容"
        spellCheck={false}
        value={body}
        onChange={(ev) => setBody(ev.target.value)}
      />

      <div className="pm-qe-label">快捷键</div>
      <div className="pm-qe-hk-row">
        <button
          ref={hkBtnRef}
          type="button"
          className={`pm-qe-hk-btn${recording ? ' is-recording' : ''}`}
          onClick={() => {
            const next = !recording;
            setRecording(next);
            if (next) setErr('');
            hkBtnRef.current?.focus();
          }}
        >{recording ? '按下组合键…' : (hk || '点击录制')}</button>
        <button
          type="button"
          className="pm-qe-hk-clear"
          title="清除快捷键"
          aria-label="清除快捷键"
          hidden={recording || !hk}
          onClick={() => {
            setHk('');
            setRecording(false);
            setErr('');
            hkBtnRef.current?.focus();
          }}
        >×</button>
      </div>

      <div className="pm-qe-err">{err}</div>

      <div className="pm-qe-actions">
        {editing ? (
          <button
            type="button"
            className={`pm-qe-btn pm-qe-del${delArmed ? ' is-armed' : ''}`}
            onClick={() => {
              if (!delArmed) { setDelArmed(true); return; }
              const curList = typeof pmItems !== 'undefined' && Array.isArray(pmItems) ? pmItems : null;
              if (curList && idx < curList.length) {
                curList.splice(idx, 1);
                if (typeof pmSave === 'function') pmSave();
              }
              closeCard(reopenPanel);
              toast('已删除快捷提示词');
            }}
          >{delArmed ? '确认删除' : '删除'}</button>
        ) : null}
        <button type="button" className="pm-qe-btn" onClick={() => closeCard(!reopenPanel)}>取消</button>
        <button type="button" className="pm-qe-btn pm-qe-save" onClick={save}>保存</button>
      </div>
    </>
  );
}

export function openPromptsPopover() {
  const pop = $('promptsPopover');
  const btn = $('promptsFab');
  if (!pop || !btn || pop.dataset.promptEnabled === '0') return;
  if (btn.hidden) return;
  if (typeof closeUsagePopover === 'function') closeUsagePopover();
  window.AgyIdeas?.closePopover?.();
  if (typeof closeCtxPopover === 'function') closeCtxPopover();
  if (typeof closeAcctPopover === 'function') closeAcctPopover();
  window.closeComposerContextMenu?.();
  if (!pop.dataset.pmResizableBound) {
    pop.dataset.pmResizableBound = '1';
    window.AgyResizable?.attach?.(pop, {
      key: 'promptsPopover',
      mode: 'bar-popover',
      minW: 220,
      minH: 150,
      draggable: true,
      contextMenu: false,
      onReset: () => promptDockGeometry(pop),
    });
  }
  window.cancelAnimatedClose?.(pop);
  pop.hidden = false;
  btn.classList.add('open');
  btn.setAttribute('aria-expanded', 'true');
  renderPromptsPopoverContent();
  promptDockGeometry(pop);
  if (typeof syncBarPopoversGeometry === 'function') syncBarPopoversGeometry();
  requestAnimationFrame(() => {
    if (!pop.hidden) promptDockGeometry(pop);
  });
  const ac = new AbortController();
  promptsPopoverAbort = ac;
  document.addEventListener('pointerdown', (ev) => {
    if (pop.hidden) return;
    const t = ev.target;
    if (pop.contains(t) || btn.contains(t) || t?.closest?.('.pm-quick-editor')) return;
    closePromptsPopover();
  }, { capture: true, signal: ac.signal });
  window.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || pop.hidden) return;
    if (document.querySelector('.pm-quick-editor:not([hidden])')) return;
    ev.preventDefault();
    closePromptsPopover();
  }, { capture: true, signal: ac.signal });
}

export function closePromptsPopover(opts = {}) {
  const pop = $('promptsPopover');
  const immediate = Boolean(opts?.immediate);
  if (pop && !pop.hidden) {
    const cleanup = () => {
      if (!pop.hidden) return;
      const inner = pop.querySelector(':scope > .prompts-pop-inner');
      if (inner) unmountReactHost(inner);
    };
    if (!immediate && typeof window.animateOutAndHide === 'function') window.animateOutAndHide(pop, 135, cleanup);
    else {
      window.cancelAnimatedClose?.(pop);
      pop.hidden = true;
      cleanup();
    }
  }
  const btn = $('promptsFab');
  btn?.classList.remove('open');
  btn?.setAttribute('aria-expanded', 'false');
  if (promptsPopoverAbort) {
    try { promptsPopoverAbort.abort(); } catch { /* ignore */ }
    promptsPopoverAbort = null;
  }
}

export function renderPromptsPopoverContent() {
  const pop = $('promptsPopover');
  if (!pop || pop.hidden) return;
  let inner = pop.querySelector(':scope > .prompts-pop-inner');
  if (!inner) {
    inner = el('div', 'prompts-pop-inner');
    pop.appendChild(inner);
  }
  const items = (typeof pmItems !== 'undefined' && Array.isArray(pmItems)) ? pmItems : [];
  renderReactHost(inner, <PromptsPopoverView items={items} />);
}

export function togglePromptsPopover() {
  const pop = $('promptsPopover');
  if (pop && !pop.hidden && !pop.classList.contains('is-closing')) closePromptsPopover();
  else openPromptsPopover();
}

export function openComposerPromptCard(opts = {}) {
  const { idx = -1, fromPanel = false } = opts;
  window.closeComposerContextMenu?.();
  const reopenPanel = Boolean(fromPanel);
  if (reopenPanel) closePromptsPopover({ immediate: true });
  const list = typeof pmItems !== 'undefined' && Array.isArray(pmItems) ? pmItems : [];
  const editing = idx >= 0 && idx < list.length;
  const initialHk = editing ? String(list[idx].hk || '') : '';
  const initialBody = editing ? String(list[idx].body || '') : '';
  const ac = new AbortController();

  if (!promptEditorShell) {
    promptEditorShell = el('div', 'pm-quick-editor');
    promptEditorShell.hidden = true;
    promptEditorShell.setAttribute('role', 'dialog');
    window.AgyResizable?.attach?.(promptEditorShell, {
      key: 'pmQuickEditor',
      mode: 'bar-popover',
      minW: 260,
      minH: 180,
      draggable: true,
      contextMenu: false,
      onReset: () => promptDockGeometry(promptEditorShell),
    });
  }
  const card = promptEditorShell;
  card.setAttribute('aria-label', editing ? '修改快捷提示词' : '新增快捷提示词');
  let contentBox = card.querySelector(':scope > .pm-qe-content');
  if (!contentBox) {
    contentBox = el('div', 'pm-qe-content');
    card.appendChild(contentBox);
  }

  window.cancelAnimatedClose?.(card);
  card.hidden = false;
  composerPromptCard = card;
  composerPromptCardAbort = ac;
  composerPromptCardContentBox = contentBox;
  promptSuppressClickUntil = 0;
  renderReactHost(
    contentBox,
    <ComposerPromptCard
      key={`${idx}:${Date.now()}`}
      editing={editing}
      idx={idx}
      initialBody={initialBody}
      initialHk={initialHk}
      reopenPanel={reopenPanel}
      cardEl={card}
      onClose={() => {
        if (composerPromptCardContentBox === contentBox) composerPromptCardContentBox = null;
      }}
    />,
  );
  promptDockGeometry(card, { preferWidth: 380 });
  if (typeof syncBarPopoversGeometry === 'function') syncBarPopoversGeometry();
  requestAnimationFrame(() => {
    if (composerPromptCard !== card || card.hidden) return;
    promptDockGeometry(card, { preferWidth: 380 });
    const ta = contentBox.querySelector('.pm-qe-body');
    if (!ta) return;
    ta.focus();
    if (editing) {
      const len = ta.value.length;
      try { ta.setSelectionRange(len, len); } catch { /* ignore */ }
    }
  });
}
