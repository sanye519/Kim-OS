import { useEffect, useRef, useState } from 'react';
import { renderReactHost, unmountReactHost } from '../shared/hosts.js';
import { KimiIcon } from '../shared/icons.jsx';
import { $, el, S, toast, api, scrollBottom, fmtMsgTime } from '../engine/core.js';
import { appendToThreadHost, keepLiveStatusAtBottom } from './composer.jsx';
import { breakAi } from './turn-render.jsx';
import { setStatus, syncSidebarSessionStatus, syncSendReady, hasRunningBgSubagents } from './session-controller.js';

/* ── Kimi Code 1:1 Docked Question Card (#askDock) — Declarative React Host ── */
const askQueue = [];
const planQueue = [];
const askUiDrafts = new Map();
const askBatchAnswers = new Map();
const askBatchProgress = new Map();
let activeAskCtrl = null;
let askRenderPending = false;

function askGroupKey(ev) {
  return ev?.batchId ? `batch:${ev.batchId}` : `ask:${ev?.askId || ''}`;
}

function askGroupFor(ev) {
  const key = askGroupKey(ev);
  return askQueue.filter((q) => askGroupKey(q) === key && q.chosenAnswer == null);
}

function scheduleAskDockRender() {
  if (askRenderPending) return;
  askRenderPending = true;
  setTimeout(() => {
    askRenderPending = false;
    renderActiveAskDock();
  }, 32);
}

function currentAwaitingKindFromUi() {
  if (askQueue.some((q) => q && q.chosenAnswer == null)) return 'answer';
  if (planQueue.some((p) => p && p.status === 'pending')) return 'approve';
  if (document.querySelector('#thread .perm .pa button:not(:disabled), #thread .perm .perm-acts button:not(:disabled)')) return 'approve';
  return null;
}

function clearAskDock() {
  askQueue.length = 0;
  planQueue.length = 0;
  askUiDrafts.clear();
  askBatchAnswers.clear();
  askBatchProgress.clear();
  activeAskCtrl = null;
  const dock = $('askDock');
  if (dock) {
    unmountReactHost(dock);
    dock.hidden = true;
  }
}

function reconcileAskDock(events, authoritative = null) {
  const askSource = (authoritative && Array.isArray(authoritative.pendingAsks))
    ? authoritative.pendingAsks
    : (events || []);
  const pending = new Map(askSource
    .filter((ev) => ev?.t === 'ask' && ev?.askId && ev.chosenAnswer == null)
    .map((ev) => [ev.askId, ev]));
  let changed = false;
  for (let i = askQueue.length - 1; i >= 0; i -= 1) {
    const current = pending.get(askQueue[i].askId);
    if (!current) {
      askQueue.splice(i, 1);
      changed = true;
    } else {
      Object.assign(askQueue[i], current);
    }
  }
  for (const ev of pending.values()) {
    if (!askQueue.some((q) => q.askId === ev.askId)) {
      askQueue.push(ev);
      changed = true;
    }
  }
  const planSource = (authoritative && Array.isArray(authoritative.pendingPlanApprovals))
    ? authoritative.pendingPlanApprovals
    : (events || []);
  const pendingPlans = new Map(planSource
    .filter((ev) => ev?.t === 'plan_approval' && ev?.approvalId && ev.status === 'pending')
    .map((ev) => [ev.approvalId, ev]));
  for (let i = planQueue.length - 1; i >= 0; i -= 1) {
    const current = pendingPlans.get(planQueue[i].approvalId);
    if (!current) {
      planQueue.splice(i, 1);
      changed = true;
    } else {
      Object.assign(planQueue[i], current);
    }
  }
  for (const ev of pendingPlans.values()) {
    if (!planQueue.some((p) => p.approvalId === ev.approvalId)) {
      planQueue.push(ev);
      changed = true;
    }
  }
  if (changed) scheduleAskDockRender();
}

function renderSettledPlanApproval(ev) {
  breakAi();
  const row = el('div', 'ask-settled');
  const st = String(ev?.status || '');
  if (st === 'cancelled') row.classList.add('dismissed');
  const left = el('div', 'as-left');
  if (window.kimiIcon) left.appendChild(window.kimiIcon('list'));
  left.appendChild(el('span', 'as-q', ev?.title || '实施计划审批'));
  row.appendChild(left);
  const label = st === 'approved'
    ? '已批准并开始执行'
    : (st === 'revised'
      ? `已提修改意见${ev?.feedback ? `：${String(ev.feedback).slice(0, 60)}` : ''}`
      : '暂不执行');
  row.appendChild(el('span', 'as-ans', label));
  appendSettledAskRow(row);
  scrollBottom();
}

function appendSettledAskRow(row) {
  const host = threadHost();
  if (!host || !row) return;
  const beforeEl = (!S._replayHost && host === $('thread') && liveStatusEl && liveStatusEl.parentElement === host)
    ? liveStatusEl
    : null;
  const prev = beforeEl ? beforeEl.previousElementSibling : host.lastElementChild;
  if (prev?.classList?.contains('ask-settled-group')) {
    prev.appendChild(row);
    return;
  }
  if (prev?.classList?.contains('ask-settled')) {
    const grp = el('div', 'ask-settled-group');
    host.insertBefore(grp, prev);
    grp.appendChild(prev);
    grp.appendChild(row);
    return;
  }
  appendToThreadHost(row);
}

function renderPlanApprovalEvent(ev, isReplay) {
  if (!ev) return;
  if (ev.status && ev.status !== 'pending') {
    renderSettledPlanApproval(ev);
    return;
  }
  const exists = planQueue.find((x) => x.approvalId === ev.approvalId);
  if (exists) {
    Object.assign(exists, ev);
    scheduleAskDockRender();
  } else {
    planQueue.push(ev);
    scheduleAskDockRender();
  }
  if (!isReplay && S.busy) keepLiveStatusAtBottom();
}

function handlePlanApprovalUpdate(ev) {
  if (!ev?.approvalId) return;
  const idx = planQueue.findIndex((x) => x.approvalId === ev.approvalId);
  if (ev.status && ev.status !== 'pending') {
    const item = idx >= 0 ? planQueue.splice(idx, 1)[0] : { approvalId: ev.approvalId, title: ev.title };
    Object.assign(item, ev);
    renderSettledPlanApproval(item);
    scheduleAskDockRender();
  } else if (idx >= 0) {
    Object.assign(planQueue[idx], ev);
    scheduleAskDockRender();
  } else if (ev.status === 'pending') {
    planQueue.push({ ...ev });
    scheduleAskDockRender();
  }
}

function PlanApprovalDockCard({ ev, dock }) {
  const [submitting, setSubmitting] = useState(false);
  const [minimized, setMinimizedState] = useState(false);
  const [revising, setRevising] = useState(false);
  const [reviseText, setReviseText] = useState('');
  const submittingRef = useRef(false);
  const reviseInputRef = useRef(null);

  useEffect(() => {
    if (revising) {
      requestAnimationFrame(() => reviseInputRef.current?.focus());
    }
  }, [revising]);

  const setMinimized = (next) => {
    setMinimizedState(Boolean(next));
  };

  const sendDecision = async (decision, feedback = '') => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const targetSid = S.sid;
      const preMode = typeof getEffectivePermissionModeId === 'function'
        ? getEffectivePermissionModeId()
        : (S._prePlanModeId && S._prePlanModeId !== 'plan' ? S._prePlanModeId : '');
      const res = await api('/api/session/' + targetSid + '/plan_decision', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          approvalId: ev.approvalId,
          decision,
          feedback,
          targetMode: (preMode && preMode !== 'plan') ? preMode : undefined,
        }),
      });
      if (targetSid && S.sid !== targetSid) return;
      const idx = planQueue.findIndex((x) => x.approvalId === ev.approvalId);
      if (idx >= 0) planQueue.splice(idx, 1);
      const stMap = { approve: 'approved', revise: 'revised', cancel: 'cancelled' };
      renderSettledPlanApproval({ ...ev, status: stMap[decision] || 'cancelled', feedback });
      if (res?.sessionMode) {
        S.modeId = res.sessionMode;
        if (res.sessionMode !== 'plan' && S.workMode === 'plan') S.workMode = null;
        if (typeof paintMode === 'function') paintMode();
        if (typeof renderWorkModeRow === 'function') renderWorkModeRow();
      }
      if (!askQueue.length && !planQueue.length && S.sid) {
        syncSidebarSessionStatus(S.sid, { awaitingKind: null });
      }
      renderActiveAskDock();
      if ((res?.mode === 'followup' || res?.mode === 'steered') && targetSid && S.sid === targetSid) {
        if (!S.sseConnected || !S.es || S.es.readyState !== EventSource.OPEN) {
          connectStream(targetSid, { isReconnect: true }).catch(() => {});
        }
        setTimeout(() => {
          if (S.sid === targetSid) syncActiveSessionSnapshot(targetSid).catch(() => {});
        }, 700);
      }
    } catch (err) {
      submittingRef.current = false;
      setSubmitting(false);
      toast(err.message);
    }
  };

  useEffect(() => {
    const ctrl = {
      isMinimized: () => minimized,
      setMinimized,
      handleKey: () => false,
    };
    activeAskCtrl = ctrl;
    return () => {
      if (activeAskCtrl === ctrl) activeAskCtrl = null;
    };
  }, [minimized]);

  useEffect(() => {
    scrollBottom();
  }, []);

  return (
    <div
      className={`qcard is-plan${minimized ? ' minimized' : ''}`}
      data-approval-id={ev.approvalId}
    >
      <div
        className="qh"
        onClick={(e) => {
          if (!minimized) return;
          if (e.target && e.target.closest('button')) return;
          setMinimized(false);
        }}
      >
        <span className="qh-ico"><KimiIcon name="list" fallback="☰" /></span>
        <span className="qh-chip">计划审批</span>
        <button
          type="button"
          className="qmin"
          title="收起 / 展开"
          style={{ marginLeft: 'auto' }}
          onClick={(e) => {
            e.stopPropagation();
            setMinimized(!minimized);
          }}
        >{minimized ? '+' : '—'}</button>
        <button
          type="button"
          className="qclose"
          title="暂不执行"
          onClick={(e) => {
            e.stopPropagation();
            sendDecision('cancel');
          }}
        >×</button>
      </div>
      <div className="qbody">
        {ev.plan && String(ev.plan).trim() ? (
          <div
            className="plan-approval-md md"
            dangerouslySetInnerHTML={{ __html: md(String(ev.plan)) }}
          />
        ) : null}
        {revising && (
          <div className="qopt other-row">
            <input
              ref={reviseInputRef}
              type="text"
              className="other-input"
              placeholder="输入修改意见，让 AI 调整方案后重新提交…"
              disabled={submitting}
              value={reviseText}
              onChange={(e) => setReviseText(e.target.value)}
              onKeyDown={(e) => {
                if (e.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && reviseText.trim()) {
                  e.preventDefault();
                  sendDecision('revise', reviseText.trim());
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setRevising(false);
                }
              }}
            />
          </div>
        )}
        <div className="qfoot">
          <div className="qbtns">
            {revising ? (
              <>
                <button
                  type="button"
                  className="qbtn-dismiss"
                  disabled={submitting}
                  onClick={() => setRevising(false)}
                >返回</button>
                <button
                  type="button"
                  className="qbtn-submit"
                  disabled={submitting || !reviseText.trim()}
                  onClick={() => sendDecision('revise', reviseText.trim())}
                >提交修改意见</button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="qbtn-dismiss"
                  disabled={submitting}
                  onClick={() => sendDecision('cancel')}
                >暂不执行</button>
                <button
                  type="button"
                  className="qbtn-dismiss"
                  disabled={submitting}
                  onClick={() => setRevising(true)}
                >提修改意见</button>
                <button
                  type="button"
                  className="qbtn-submit"
                  disabled={submitting}
                  onClick={() => sendDecision('approve')}
                >批准并开始执行</button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function renderSettledAsk(ev) {
  const askIdStr = String(ev?.askId || '');
  const answerStr = String(ev?.chosenAnswer || '');
  if (askIdStr) {
    for (const old of document.querySelectorAll('.ask-settled[data-ask-id]')) {
      if (old.dataset.askId !== askIdStr) continue;
      if (old.__chosenAnswer === answerStr) return;
      const parentGrp = old.parentElement?.classList?.contains('ask-settled-group') ? old.parentElement : null;
      old.remove();
      if (parentGrp) {
        const rem = parentGrp.querySelectorAll(':scope > .ask-settled');
        if (rem.length === 1) {
          parentGrp.parentElement?.insertBefore(rem[0], parentGrp);
          parentGrp.remove();
        } else if (rem.length === 0) {
          parentGrp.remove();
        }
      }
    }
  }
  breakAi();
  const row = el('div', 'ask-settled is-expandable');
  if (askIdStr) {
    row.dataset.askId = askIdStr;
    row.__chosenAnswer = answerStr;
  }
  const ans = String(ev.chosenAnswer || '').trim();
  if (!ans) row.classList.add('dismissed');
  const head = el('div', 'as-head');
  head.setAttribute('role', 'button');
  head.tabIndex = 0;
  head.setAttribute('aria-expanded', 'false');
  head.title = '展开查看问题与选项';
  const left = el('div', 'as-left');
  if (window.kimiIcon) left.appendChild(window.kimiIcon('shield-question'));
  left.appendChild(el('span', 'as-q', ev.header || ev.question || '确认'));
  head.appendChild(left);
  head.appendChild(el('span', 'as-ans', ans ? `已选择：${ans}` : '已放弃'));
  const caret = el('span', 'as-caret');
  caret.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>';
  head.appendChild(caret);
  row.appendChild(head);

  let detail = null;
  const buildDetail = () => {
    const box = el('div', 'as-detail');
    const addSection = (label, build) => {
      const sec = el('div', 'as-sec');
      if (label) sec.appendChild(el('div', 'as-sec-label', label));
      const body = el('div', 'as-sec-body');
      build(body);
      sec.appendChild(body);
      box.appendChild(sec);
    };

    const qText = String(ev.question || '').trim();
    const hText = String(ev.header || '').trim();
    if (qText || hText) {
      addSection('问题', (b) => {
        if (hText && hText !== qText) b.appendChild(el('div', 'as-dh', hText));
        if (qText) b.appendChild(el('div', 'as-dq', qText));
      });
    }
    if (ev.body) addSection('说明', (b) => b.appendChild(el('div', 'as-dnote', String(ev.body))));

    const opts = Array.isArray(ev.options) ? ev.options : [];
    const pickedParts = ans ? ans.split('、').map((s) => s.trim()).filter(Boolean) : [];
    const optLabels = opts.map((o, i) => String(o?.label || `选项 ${i + 1}`));
    const isPicked = (label) => ans === label || pickedParts.includes(label);
    if (opts.length) {
      addSection(`选项 · ${opts.length}`, (b) => {
        const list = el('div', 'as-dopts');
        opts.forEach((o, i) => {
          const label = optLabels[i];
          const picked = isPicked(label);
          const item = el('div', 'as-dopt' + (picked ? ' picked' : ''));
          const main = el('div', 'as-dmain');
          main.appendChild(el('span', 'as-dlabel', label));
          if (o?.description) main.appendChild(el('span', 'as-ddesc', String(o.description)));
          item.appendChild(main);
          list.appendChild(item);
        });
        b.appendChild(list);
      });
    }
    const custom = ans && !optLabels.some((l) => l === ans)
      ? pickedParts.filter((p) => !optLabels.includes(p)).join('、')
      : '';
    if (custom) {
      addSection(opts.length ? '其他' : '回答', (b) => b.appendChild(el('div', 'as-dctext', custom)));
    }
    if (!ans) addSection('', (b) => b.appendChild(el('div', 'as-dempty', '这道题已放弃，没有提交答案。')));
    return box;
  };
  const toggle = () => {
    const open = !row.classList.contains('open');
    if (open && !detail) {
      detail = buildDetail();
      row.appendChild(detail);
    }
    row.classList.toggle('open', open);
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
    head.title = open ? '收起' : '展开查看问题与选项';
  };
  head.addEventListener('click', (e) => {
    try {
      const sel = window.getSelection?.();
      if (sel && String(sel.toString() || '').trim() && row.contains(sel.anchorNode)) return;
    } catch { /* ignore */ }
    e.stopPropagation();
    toggle();
  });
  head.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggle();
    }
  });
  appendSettledAskRow(row);
  scrollBottom();
}

function ActiveAskDockCard({ ev, group, groupKey, progress, groupAnswers, dock }) {
  const opts = Array.isArray(ev.options) ? ev.options : [];
  const otherKey = opts.length + 1;
  const savedDraft = askUiDrafts.get(ev.askId) || {};
  const [picked, setPicked] = useState(() => new Set(savedDraft.picked || []));
  const [focusedIdx, setFocusedIdx] = useState(() => Number.isInteger(savedDraft.focusedIdx) ? savedDraft.focusedIdx : 0);
  const [otherPicked, setOtherPicked] = useState(() => savedDraft.otherPicked !== undefined ? Boolean(savedDraft.otherPicked) : (opts.length === 0));
  const [minimized, setMinimizedState] = useState(() => Boolean(savedDraft.minimized));
  const [otherText, setOtherText] = useState(() => String(savedDraft.otherText || ''));
  const [keyboardNav, setKeyboardNav] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const cardRef = useRef(null);
  const otherInpRef = useRef(null);
  const stateRef = useRef(null);
  const submittingRef = useRef(false);
  const keyHandlerRef = useRef(null);

  const hasCustom = otherPicked && Boolean(otherText.trim());
  const cnt = picked.size + (hasCustom ? 1 : 0);
  const isNext = group.length > 1 && progress < group.length - 1;
  const submitLabel = isNext ? '下一题' : (cnt > 1 ? `确认 (${cnt})` : (group.length > 1 ? '全部提交' : '确认'));
  const footText = cnt > 0
    ? (group.length > 1 ? `已选 ${cnt} 项（答案暂存）` : `已选 ${cnt} 项`)
    : (opts.length ? '点击选项选择（可多选）' : '输入你的回答后提交');
  const canSubmit = !submitting && cnt > 0;

  stateRef.current = { picked, focusedIdx, otherPicked, minimized, otherText, submitting };

  const persistDraft = (patch = {}) => {
    const s = stateRef.current;
    askUiDrafts.set(ev.askId, {
      picked: [...s.picked],
      focusedIdx: s.focusedIdx,
      otherPicked: s.otherPicked,
      otherText: s.otherText,
      minimized: s.minimized,
      ...patch,
    });
  };

  useEffect(() => {
    persistDraft();
  }, [picked, focusedIdx, otherPicked, minimized, otherText]);

  const setMinimized = (next) => {
    const target = Boolean(next);
    setMinimizedState(target);
    persistDraft({ minimized: target });
  };

  const selectOptionAt = (idx, fromKeyboard = false) => {
    if (idx < 0 || idx >= opts.length) return;
    setKeyboardNav(Boolean(fromKeyboard));
    setFocusedIdx(idx);
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const submitAnswer = async (ansText) => {
    if (submittingRef.current) return;
    groupAnswers.set(ev.askId, String(ansText || ''));
    if (progress < group.length - 1) {
      askBatchProgress.set(groupKey, progress + 1);
      renderActiveAskDock();
      return;
    }
    const missingIndex = group.findIndex((q) => !groupAnswers.has(q.askId));
    if (missingIndex >= 0) {
      askBatchProgress.set(groupKey, missingIndex);
      renderActiveAskDock();
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const targetSid = S.sid;
      const payload = group.length > 1
        ? {
          batchId: ev.batchId || '',
          answers: group.map((q) => ({
            askId: q.askId,
            answer: groupAnswers.get(q.askId) || '',
            question: q.question || '',
            header: q.header || '',
          })),
        }
        : {
          askId: ev.askId,
          answer: ansText,
          question: ev.question || '',
          header: ev.header || '',
        };
      const res = await api('/api/session/' + targetSid + '/ask_answer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (targetSid && S.sid !== targetSid) return;
      const answered = group.map((q) => ({ ...q, chosenAnswer: groupAnswers.get(q.askId) || '' }));
      const answeredIds = new Set(answered.map((q) => q.askId));
      for (let i = askQueue.length - 1; i >= 0; i -= 1) {
        if (answeredIds.has(askQueue[i].askId)) askQueue.splice(i, 1);
      }
      activeAskCtrl = null;
      for (const q of answered) {
        renderSettledAsk(q);
        askUiDrafts.delete(q.askId);
      }
      askBatchAnswers.delete(groupKey);
      askBatchProgress.delete(groupKey);
      if (!askQueue.length && S.sid) {
        syncSidebarSessionStatus(S.sid, { awaitingKind: null });
      }
      renderActiveAskDock();
      if (res?.mode === 'followup' && targetSid && S.sid === targetSid) {
        if (!S.sseConnected || !S.es || S.es.readyState !== EventSource.OPEN) {
          connectStream(targetSid, { isReconnect: true }).catch(() => {});
        }
        setTimeout(() => {
          if (S.sid === targetSid) syncActiveSessionSnapshot(targetSid).catch(() => {});
        }, 700);
      }
    } catch (err) {
      submittingRef.current = false;
      setSubmitting(false);
      toast(err.message);
    }
  };

  const submitPicked = () => {
    const s = stateRef.current;
    const labels = [...s.picked].sort((a, b) => a - b).map((i) => opts[i]?.label || ('选项' + (i + 1)));
    const customText = s.otherText.trim();
    if (s.otherPicked && customText) labels.push(customText);
    if (!labels.length) return;
    submitAnswer(labels.join('、'));
  };

  keyHandlerRef.current = (e) => {
    const s = stateRef.current;
    if (s.submitting || !dock || dock.hidden || s.minimized) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      submitAnswer('');
      return true;
    }
    if (e.target === otherInpRef.current) return false;
    const t = e.target;
    const cardEl = cardRef.current;
    const typingElsewhere = t && cardEl && t !== cardEl && !cardEl.contains(t)
      && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    if (typingElsewhere) return false;

    if (e.key === ' ' && s.focusedIdx >= 0 && s.focusedIdx < opts.length) {
      e.preventDefault();
      selectOptionAt(s.focusedIdx, true);
      return true;
    }
    if (/^[1-9]$/.test(e.key)) {
      const num = Number(e.key);
      if (num >= 1 && num <= opts.length) {
        e.preventDefault();
        selectOptionAt(num - 1, true);
        return true;
      }
      if (num === otherKey) {
        e.preventDefault();
        setOtherPicked(true);
        setFocusedIdx(opts.length);
        otherInpRef.current?.focus();
        return true;
      }
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setKeyboardNav(true);
      const total = opts.length + 1;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const nextFocus = (s.focusedIdx + step + total) % total;
      setFocusedIdx(nextFocus);
      if (nextFocus >= opts.length) {
        setOtherPicked(true);
        otherInpRef.current?.focus();
      }
      return true;
    }
    if (e.key === 'Enter' && !e.isComposing && canSubmit) {
      e.preventDefault();
      submitPicked();
      return true;
    }
    return false;
  };

  useEffect(() => {
    const ctrl = {
      isMinimized: () => Boolean(stateRef.current?.minimized),
      setMinimized,
      capture() {
        persistDraft();
      },
      handleKey(e) {
        return keyHandlerRef.current ? keyHandlerRef.current(e) : false;
      },
    };
    activeAskCtrl = ctrl;
    scrollBottom();
    return () => {
      if (activeAskCtrl === ctrl) activeAskCtrl = null;
    };
  }, []);

  return (
    <div
      ref={cardRef}
      className={`qcard is-multi${minimized ? ' minimized' : ''}`}
      data-ask-id={ev.askId}
      data-batch-id={ev.batchId || undefined}
      data-multi="1"
    >
      <div
        className="qh"
        onClick={(e) => {
          if (!minimized) return;
          if (e.target && e.target.closest('button')) return;
          setMinimized(false);
        }}
      >
        <span className="qh-ico"><KimiIcon name="shield-question" /></span>
        <span className="qh-chip">{group.length > 1 ? `${progress + 1}/${group.length}` : (ev.header || '确认')}</span>
        <span className="qtitle">{ev.question || ev.header || '需要确认'}</span>
        <button
          type="button"
          className="qmin"
          title="收起 / 展开"
          onClick={(e) => {
            e.stopPropagation();
            setMinimized(!minimized);
          }}
        >{minimized ? '□' : '—'}</button>
        <button
          type="button"
          className="qclose"
          title="放弃 (Esc)"
          onClick={() => submitAnswer('')}
        >×</button>
      </div>

      {ev.body ? <div className="qbody-note">{ev.body}</div> : null}

      <div className="qbody">
        <div className="qopts">
          {opts.map((o, idx) => {
            const isPickedOpt = picked.has(idx);
            const isFocusedOpt = keyboardNav && idx === focusedIdx && !otherPicked;
            return (
              <button
                key={`${ev.askId}-${idx}`}
                type="button"
                className={`qopt${isPickedOpt ? ' selected picked' : ''}${isFocusedOpt ? ' active focused' : ''}${submitting ? ' disabled' : ''}`}
                onClick={() => {
                  if (submittingRef.current) return;
                  selectOptionAt(idx);
                }}
              >
                <span className="qopt-main">
                  <span className="qopt-label">{o.label || ('选项 ' + (idx + 1))}</span>
                  {o.description ? <span className="qopt-desc">{o.description}</span> : null}
                </span>
                <span className="qopt-key">{idx + 1}</span>
              </button>
            );
          })}
          <div
            className={`qopt qother other-row${otherPicked ? ' selected' : ''}${keyboardNav && otherPicked ? ' active' : ''}`}
            onClick={(e) => {
              if (submittingRef.current) return;
              const inp = otherInpRef.current;
              if (e.target === inp) return;
              const lbl = e.currentTarget.querySelector('.other-label');
              if (e.target === lbl) {
                const nextPicked = !otherPicked;
                setOtherPicked(nextPicked);
                setFocusedIdx(opts.length);
                if (nextPicked) inp?.focus();
                return;
              }
              setOtherPicked(true);
              setFocusedIdx(opts.length);
              inp?.focus();
            }}
          >
            <span className="other-label">{opts.length ? '其他' : '回答'}</span>
            <input
              ref={otherInpRef}
              type="text"
              className="other-input qother-input"
              value={otherText}
              disabled={submitting}
              placeholder={opts.length ? '说说你的想法…' : '输入你的回答…'}
              onFocus={() => {
                if (submittingRef.current) return;
                setOtherPicked(true);
                setFocusedIdx(opts.length);
              }}
              onChange={(e) => {
                if (submittingRef.current) return;
                const val = e.target.value;
                setOtherText(val);
                setOtherPicked(Boolean(val.trim()));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.isComposing && !submittingRef.current) {
                  e.preventDefault();
                  e.stopPropagation();
                  submitPicked();
                } else if (e.key === 'Escape' && !e.isComposing && !submittingRef.current) {
                  e.preventDefault();
                  e.stopPropagation();
                  submitAnswer('');
                }
              }}
            />
            <span className="qopt-key">{otherKey}</span>
          </div>
        </div>

        <div className="qfoot">
          <span className="qfoot-tag">{footText}</span>
          <div className="qbtns">
            {group.length > 1 && progress > 0 ? (
              <button
                type="button"
                className="qbtn-dismiss"
                disabled={submitting}
                onClick={() => {
                  if (submittingRef.current || progress <= 0) return;
                  askBatchProgress.set(groupKey, progress - 1);
                  renderActiveAskDock();
                }}
              >上一题</button>
            ) : null}
            <button
              type="button"
              className="qbtn-dismiss"
              disabled={submitting}
              onClick={() => submitAnswer('')}
            >放弃<kbd>Esc</kbd></button>
            <button
              type="button"
              className="qbtn-submit"
              disabled={!canSubmit}
              onClick={submitPicked}
            >{submitLabel}<span className="qkey-hint">↵</span></button>
          </div>
        </div>
      </div>
    </div>
  );
}

function renderActiveAskDock() {
  const dock = $('askDock');
  if (!dock) return;
  if (activeAskCtrl?.capture) activeAskCtrl.capture();
  activeAskCtrl = null;
  if (!askQueue.length && !planQueue.length) {
    unmountReactHost(dock);
    dock.hidden = true;
    return;
  }
  if (!askQueue.length && planQueue.length) {
    dock.hidden = false;
    dock.__askOpenedAt = Date.now();
    renderReactHost(dock, <PlanApprovalDockCard ev={planQueue[0]} dock={dock} />);
    return;
  }

  const first = askQueue[0];
  const group = askGroupFor(first);
  if (!group.length) {
    unmountReactHost(dock);
    dock.hidden = true;
    return;
  }
  const groupKey = askGroupKey(first);
  const groupAnswers = askBatchAnswers.get(groupKey) || new Map();
  askBatchAnswers.set(groupKey, groupAnswers);
  const progress = Math.max(0, Math.min(Number(askBatchProgress.get(groupKey) || 0), group.length - 1));
  askBatchProgress.set(groupKey, progress);
  const ev = group[progress];
  dock.hidden = false;
  dock.__askOpenedAt = Date.now();
  renderReactHost(
    dock,
    <ActiveAskDockCard
      key={`${ev.askId}:${progress}`}
      ev={ev}
      group={group}
      groupKey={groupKey}
      progress={progress}
      groupAnswers={groupAnswers}
      dock={dock}
    />,
  );
}

function initAskDockOutsideDismiss() {
  if (window.__agyAskOutsideBound) return;
  window.__agyAskOutsideBound = true;
  document.addEventListener('click', (e) => {
    const dock = $('askDock');
    if (!dock || dock.hidden || !activeAskCtrl) return;
    if (typeof activeAskCtrl.isMinimized === 'function' && activeAskCtrl.isMinimized()) return;
    if (dock.__askOpenedAt && (Date.now() - dock.__askOpenedAt) < 240) return;
    const tgt = e.target;
    if (!tgt || tgt.nodeType !== 1) return;
    if (dock.contains(tgt)) return;
    if (tgt.closest('.kmenu, .menu, .ctx-menu, .settings, .confirm-backdrop, .agy-modal-backdrop, .toast, .usage-popover, .acct-popover, .ctx-popover, .bg-agents-pop')) return;
    try {
      const sel = window.getSelection?.();
      if (sel && String(sel.toString() || '').trim()) return;
    } catch { /* ignore */ }
    if (typeof activeAskCtrl.setMinimized === 'function') {
      activeAskCtrl.setMinimized(true);
    }
  });
}
initAskDockOutsideDismiss();

function handleAskAnsweredUpdate(ev) {
  const items = Array.isArray(ev?.items) ? ev.items : [];
  if (!items.length) return;
  const ids = new Set(items.map((it) => String(it?.askId || '')).filter(Boolean));
  if (!ids.size) return;
  const groupKeys = new Set();
  const fromQueue = new Map();
  for (const q of askQueue) {
    if (ids.has(q.askId)) {
      fromQueue.set(q.askId, q);
      groupKeys.add(askGroupKey(q));
    }
  }
  for (let i = askQueue.length - 1; i >= 0; i -= 1) {
    if (ids.has(askQueue[i].askId)) askQueue.splice(i, 1);
  }
  for (const id of ids) askUiDrafts.delete(id);
  for (const gk of groupKeys) {
    askBatchProgress.delete(gk);
    askBatchAnswers.delete(gk);
  }
  renderActiveAskDock();
  for (const it of items) {
    const id = String(it?.askId || '');
    if (!id) continue;
    const merged = { ...(fromQueue.get(id) || {}), ...it, askId: id };
    if (merged.chosenAnswer === undefined || merged.chosenAnswer === null) merged.chosenAnswer = '';
    renderSettledAsk(merged);
  }
  if (S.sid) {
    const nextAwaiting = ev.awaitingKind !== undefined ? (ev.awaitingKind || null) : currentAwaitingKindFromUi();
    syncSidebarSessionStatus(S.sid, { awaitingKind: nextAwaiting });
  }
}

function renderAsk(ev, isReplay) {
  if (ev.chosenAnswer != null) {
    const idx = askQueue.findIndex((x) => x.askId === ev.askId);
    if (idx >= 0) {
      askQueue.splice(idx, 1);
      askUiDrafts.delete(ev.askId);
      renderActiveAskDock();
    }
    renderSettledAsk(ev);
    return;
  }
  const exists = askQueue.find((x) => x.askId === ev.askId);
  if (exists) {
    Object.assign(exists, ev);
    scheduleAskDockRender();
  } else {
    askQueue.push(ev);
    scheduleAskDockRender();
  }
  if (!isReplay && S.busy) keepLiveStatusAtBottom();
}

function getActiveAskCtrl() { return activeAskCtrl; }
function setActiveAskCtrl(v) { activeAskCtrl = v; }

export {
  askQueue, planQueue, askUiDrafts, askBatchAnswers, askBatchProgress,
  getActiveAskCtrl, setActiveAskCtrl, askGroupKey, currentAwaitingKindFromUi,
  clearAskDock, reconcileAskDock, renderPlanApprovalEvent, handlePlanApprovalUpdate,
  renderActiveAskDock, handleAskAnsweredUpdate, renderAsk,
};
