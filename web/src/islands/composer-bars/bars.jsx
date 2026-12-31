import { useEffect, useRef } from 'react';
import { renderReactHost as renderAt } from '../../shared/hosts.js';
import { KimiIcon } from '../../shared/icons.jsx';

export const WORK_MODE_META = {
  goal: window.AgyCore.meta.WORK_MODE_META.goal,
  plan: window.AgyCore.meta.WORK_MODE_META.plan,
};

const QB_MAIL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m3.5 7 8.5 6 8.5-6"/></svg>';
const QB_UP_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>';
const QB_DOWN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>';
const QB_GRIP_SVG = '<svg viewBox="0 0 16 16" fill="currentColor"><circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/><circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/><circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/></svg>';
const STEP_ICO = { done: '✓', in_progress: '●', pending: '○', skipped: '⊘', failed: '✕' };
const GOAL_STATUS = { running: '进行中', paused: '已暂停', stuck: '卡住', completed: '已完成', cancelled: '已取消' };

/* ── Work Mode Row ── */
function WorkModeView({ wm }) {
  const capRef = useRef(null);
  const info = WORK_MODE_META[wm];
  const openCapPicker = () => {
    if (!capRef.current) return;
    openPicker(capRef.current, [10, 30, 50, 100, 200, 500].map((n) => ({ value: n, label: `最多自动 ${n} 轮` })), S.goalDraft.maxTurns || 100, (v) => {
      S.goalDraft.maxTurns = Number(v) || 100; renderWorkModeRow();
    });
  };
  useEffect(() => {
    if (wm !== 'goal' || !capRef.current) return;
    window.AgyTouch?.bindTriggerSlideMenu?.(capRef.current, {
      open: openCapPicker,
      close: () => closeMenu?.(),
      isOpen: () => Boolean(typeof openMenu !== 'undefined' && openMenu && openMenu.__btn === capRef.current),
      getContainers: () => (typeof openMenu !== 'undefined' && openMenu ? [openMenu] : []),
      itemSelector: '.mi:not(:disabled)',
      allowImmediateMouseDrag: true,
    });
  }, [wm, S.goalDraft.maxTurns]);

  return (
    <>
      <span className="wm-pill" data-work-mode={wm}>
        <span className="wm-icon"><KimiIcon name={info.icon} /></span>
        <span>{info.label}</span>
        <button type="button" className="wm-x" title={info.dismiss} aria-label={info.dismiss} onClick={(e) => {
          e.stopPropagation(); if (wm === 'plan') togglePlanWorkMode(false); else setWorkMode(null);
        }}><KimiIcon name="close" fallback="×" /></button>
      </span>
      {wm === 'goal' && (
        <div className="wm-goal-extra">
          <input className="wm-goal-inp" placeholder="完成标准（可选，如：测试全部通过）" defaultValue={S.goalDraft.criteria || ''} onChange={(e) => { S.goalDraft.criteria = e.target.value; }} />
          <button ref={capRef} type="button" className="wm-goal-cap" title="连续自动推进轮次硬性封顶" onClick={(e) => { e.stopPropagation(); openCapPicker(); }}>{`上限 ${S.goalDraft.maxTurns || 100} 轮 ▾`}</button>
          <span className="wm-goal-warn">自动推进持续耗额度</span>
        </div>
      )}
    </>
  );
}

export function renderWorkModeRow() {
  const row = $('workModeRow'), inp = $('input');
  if (inp) inp.placeholder = '';
  if (!row) return;
  const wm = S.workMode && WORK_MODE_META[S.workMode] ? S.workMode : null;
  row.hidden = !wm;
  renderAt(row, wm ? <WorkModeView key={wm} wm={wm} /> : null);
}

export function setWorkMode(mode) {
  const next = S.workMode === mode ? null : mode;
  if (S.modeId === 'plan' && next !== 'plan') togglePlanWorkMode(false);
  S.workMode = next; renderWorkModeRow(); scheduleSaveDraft(); window.focusIfDesktop?.($('input'));
}

export function togglePlanWorkMode(forceOn) {
  const wantOn = typeof forceOn === 'boolean' ? forceOn : (S.workMode !== 'plan' && S.modeId !== 'plan');
  const eff = typeof getEffectivePermissionModeId === 'function' ? getEffectivePermissionModeId() : ((S.modeId && modeKeyNorm(S.modeId) !== 'plan') ? S.modeId : (S._prePlanModeId || 'default'));
  let syncPromise = Promise.resolve();
  const syncMode = (nextId) => {
    S.modeId = nextId; DEF.modeId = nextId; saveDEF(); paintMode();
    if (S.sid) {
      syncPromise = api('/api/session/' + S.sid + '/mode', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modeId: nextId }) }).catch(() => {});
    }
  };
  if (wantOn) {
    if (eff && modeKeyNorm(eff) !== 'plan') { S._prePlanModeId = eff; DEF.permissionModeId = eff; }
    S.workMode = 'plan';
    syncMode(S.modes.find((x) => x.id === 'plan' || /plan/i.test(x.id))?.id || 'plan');
  } else {
    if (S.workMode === 'plan') S.workMode = null;
    if (S.modeId === 'plan') { const nextId = (eff && modeKeyNorm(eff) !== 'plan') ? eff : 'default'; S._prePlanModeId = nextId; DEF.permissionModeId = nextId; syncMode(nextId); }
  }
  renderWorkModeRow(); window.focusIfDesktop?.($('input'));
  return syncPromise;
}

/* ── Queue Bar ── */
let queueCountdownTimer = null;
const postQueue = (action, extra = {}) => S.sid && api('/api/session/' + S.sid + '/queue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...extra }) }).catch((e) => toast(e.message));

export function fmtTimerCountdown(deadlineAt) {
  const left = Math.max(0, Math.ceil((Number(deadlineAt) - Date.now()) / 1000));
  const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60), s = left % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export function formatQueueWaitingText() {
  const wo = S.waitingOn || {}, parts = [];
  const subCnt = Number(wo.runningSubagents || 0);
  if (subCnt > 0) parts.push(`${subCnt} 个子代理${wo.subagentTitles?.length ? `(${wo.subagentTitles.slice(0, 2).join('、')}${subCnt > 2 ? '…' : ''})` : ''}`);
  for (const t of (wo.bgTasks || []).slice(0, 2)) parts.push(t.kind === 'timer' && t.deadlineAt ? `定时「${t.title}」剩余 ${fmtTimerCountdown(t.deadlineAt)}` : `后台「${t.title}」`);
  return parts.length ? `等待 ${parts.join(' · ')} 后自动发送` : '';
}

export function syncQueueCountdownTimer() {
  const hasTimer = Boolean((S.queue || []).length && (S.waitingOn?.bgTasks || []).some((t) => t.kind === 'timer' && t.deadlineAt > Date.now()));
  if (hasTimer && !queueCountdownTimer) {
    queueCountdownTimer = setInterval(() => {
      if (!(S.queue || []).length) { clearInterval(queueCountdownTimer); queueCountdownTimer = null; return; }
      renderQueueBar();
    }, 1000);
  } else if (!hasTimer && queueCountdownTimer) { clearInterval(queueCountdownTimer); queueCountdownTimer = null; }
}

async function recallQueueItem(item, btn) {
  const targetSid = S.sid;
  if (!targetSid || item.pending || btn.disabled) return;
  const targetScope = `s:${targetSid}`;
  btn.disabled = true;
  try {
    const r = await api('/api/session/' + targetSid + '/queue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'recall', itemId: item.id }) });
    const picked = r.item || item, recalledText = String(picked.text || '');
    const recalledImages = (Array.isArray(picked.images) ? picked.images : []).filter((im) => im?.data && im?.mimeType).map((im, i) => ({
      id: nextAttId('att'), ordinal: i + 1, label: im.label || `图片 ${i + 1}`, name: im.name || `image-${i + 1}.png`, mimeType: im.mimeType, size: im.size || estBase64Bytes(im.data), data: im.data,
    }));
    const recalledFiles = Array.isArray(picked.files) ? picked.files.map((f) => ({ ...f })) : [];
    const recalledQuote = picked.quote?.text ? { text: String(picked.quote.text), sourceMsgId: String(picked.quote.sourceMsgId || '') } : null;
    if (S.sid !== targetSid) {
      let prevRec = null;
      try { prevRec = JSON.parse(localStorage.getItem(DRAFT_TXT_PREFIX + targetScope) || 'null'); } catch { /* ignore */ }
      const idbPrev = await idbGetDraft(targetScope).catch(() => null);
      const base = (prevRec && idbPrev) ? (Number(prevRec.updatedAt || 0) >= Number(idbPrev.updatedAt || 0) ? { ...idbPrev, ...prevRec } : idbPrev) : (prevRec || idbPrev || {});
      const prevText = String(base.text || '');
      writeDraftRecord(targetScope, {
        text: prevText && recalledText ? `${prevText}\n${recalledText}` : (recalledText || prevText),
        images: [...(base.images || []), ...recalledImages], files: [...(base.files || []), ...recalledFiles],
        quote: base.quote || recalledQuote, workMode: base.workMode || null, updatedAt: Date.now(),
      });
      toast('已撤回并保存到原会话草稿'); return;
    }
    if (Array.isArray(r.queue)) { S.queue = [...r.queue, ...(S.queue || []).filter((x) => x?.pending)]; renderQueueBar(); }
    const inp = $('input');
    if (inp) {
      if (typeof isCurrentComposerHidden === 'function' && isCurrentComposerHidden()) toggleComposerHidden?.();
      const existing = String(inp.value || '');
      for (const im of recalledImages) { im.ordinal = S.pendingImages.length + 1; im.label = im.label || `图片 ${im.ordinal}`; S.pendingImages.push(im); }
      for (const f of recalledFiles) S.pendingFiles.push(f);
      if (recalledQuote && !S.pendingQuote) S.pendingQuote = recalledQuote;
      isRestoringDraft = true;
      try { renderQuoteDock(); renderAttChips(); inp.value = existing && recalledText ? `${existing}\n${recalledText}` : (recalledText || existing); syncEditorTrailingSentinel(inp); syncEditorHeightAndScroll(inp); syncSendReady(); }
      finally { isRestoringDraft = false; }
      saveDraftNow(targetScope); window.focusIfDesktop?.(inp);
    }
  } catch (e) { btn.disabled = false; toast(e.message); }
}

function startQueueDrag(e, q, idx, listEl) {
  if (e.button !== 0 || q.length <= 1) return;
  e.preventDefault();
  const release = window.AgyTouch?.claimExclusiveGesture?.() || null;
  const pill = e.currentTarget.closest('.qb-pill');
  let targetIdx = idx;
  pill?.classList.add('is-dragging');
  const rows = () => [...(listEl?.querySelectorAll('.qb-row') || [])];
  const onMove = (mv) => {
    const rList = rows(); let next = idx;
    for (let i = 0; i < rList.length; i++) {
      const box = rList[i].getBoundingClientRect();
      if (mv.clientY >= box.top - 10 && mv.clientY <= box.bottom + 10) {
        const midX = box.left + box.width / 2;
        if ((i < idx && mv.clientX < midX) || (i > idx && mv.clientX > midX)) next = i;
      }
    }
    rList.forEach((n, i) => n.querySelector('.qb-pill')?.classList.toggle('is-drag-target', i === next && i !== idx));
    targetIdx = next;
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp);
    release?.(240); pill?.classList.remove('is-dragging');
    rows().forEach((n) => n.querySelector('.qb-pill')?.classList.remove('is-drag-target'));
    if (targetIdx !== idx) {
      const nextQ = q.slice(); const [moved] = nextQ.splice(idx, 1); nextQ.splice(targetIdx, 0, moved);
      S.queue = nextQ; renderQueueBar();
      postQueue('reorder', { itemIds: nextQ.map((x) => x.id) });
    }
  };
  window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp); window.addEventListener('pointercancel', onUp);
}

function QueueBarView({ q }) {
  const listRef = useRef(null);
  const paused = Boolean(!isSessionWorking() && (S.queuePaused || q.length > 0));
  const waitInfo = formatQueueWaitingText();
  return (
    <>
      <div className="qb-head">
        <span className="qb-mail-ico" dangerouslySetInnerHTML={{ __html: QB_MAIL_SVG }} />
        <span>{paused ? '队列已暂停 · ' : '队列 · '}</span>
        <span className="qb-count-accent">{`${q.length} 个任务等待发送`}</span>
        {waitInfo && <span className="qb-wait-tag" title={waitInfo}>{waitInfo}</span>}
        {paused && <button type="button" className="qb-resume-link" onClick={() => postQueue('flush')}>继续发送</button>}
        {q.length > 1 && <button type="button" className="qb-clear-link" onClick={() => { if (!S.sid) { S.queue = []; renderQueueBar(); } else postQueue('clear'); }}>清空</button>}
      </div>
      <div className="qb-list" ref={listRef}>
        {q.map((item, idx) => {
          const txt = item.text || (item.filesCount ? `[附带 ${item.filesCount} 个文件]` : '[图片]');
          const badges = [item.pending ? '加入中…' : '', item.imagesCount ? `${item.imagesCount}图` : '', item.filesCount && item.text ? `${item.filesCount}文件` : ''].filter(Boolean);
          return (
            <div key={item.id || idx} className={'qb-row' + (item.pending ? ' is-pending' : '')}>
              <button type="button" className="qb-send-now" disabled={Boolean(item.pending)} title={item.pending ? '正在加入排队…' : (S.busy ? '打断当前生成并立即发送此任务' : '立即发送此任务')} dangerouslySetInnerHTML={{ __html: QB_UP_SVG }} onClick={() => { if (!item.pending) postQueue('steer', { itemId: item.id }); }} />
              <div className={'qb-pill' + (item.pending ? ' is-pending' : '')}>
                <span className="qb-grip" title={q.length > 1 ? '按住拖动可调整发送顺序' : '等待发送'} dangerouslySetInnerHTML={{ __html: QB_GRIP_SVG }} onPointerDown={(e) => startQueueDrag(e, q, idx, listRef.current)} />
                <span className="qb-txt" title={txt}>{txt}</span>
                {badges.length > 0 && <span className="qb-meta">{badges.join('·')}</span>}
                <button type="button" className="qb-recall" disabled={Boolean(item.pending)} title={item.pending ? '正在加入排队…' : '撤回到输入框重新编辑'} dangerouslySetInnerHTML={{ __html: QB_DOWN_SVG }} onClick={(e) => recallQueueItem(item, e.currentTarget)} />
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

export function renderQueueBar() {
  const bar = $('queueBar'); if (!bar) return;
  const raw = Array.isArray(S.queue) ? S.queue : [];
  const q = isSessionWorking() ? raw.filter((item) => !item?.hidden) : raw;
  bar.hidden = !q.length;
  applyFloatingComposer?.();
  renderAt(bar, q.length ? <QueueBarView q={q} /> : null);
  if (q.length) syncQueueCountdownTimer();
}

/* ── Goal Bar ── */
export function openGoalReplaceModal(curGoal) {
  openWorkspaceFormDialog({
    title: '替换当前目标', nameValue: curGoal?.objective || '', showPath: false, confirmText: '替换并重启目标模式',
    onSave: async ({ name }) => {
      if (!name) { toast('请输入目标内容'); return false; }
      const crit = prompt('完成标准（可选，留空则沿用默认）', curGoal?.criteria || '') ?? (curGoal?.criteria || '');
      const r = await api('/api/session/' + S.sid + '/goal', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'replace', objective: name, criteria: crit }) });
      if (r.goal) { S.goal = r.goal; renderGoalBar(); }
    },
  });
}

export function renderGoalBar() {
  const bar = $('goalBar'); if (!bar) return;
  const g = S.goal; bar.hidden = !g;
  if (!g) { renderAt(bar, null); return; }
  const postGoal = (action) => {
    if (action === 'pause' || action === 'cancel') markLocalTurnStopped(action === 'pause' ? 'pause' : 'user');
    else if (action === 'resume') { S.userStoppedAt = 0; S.userStoppedSid = null; S.userStoppedMode = null; }
    return api('/api/session/' + S.sid + '/goal', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) })
      .then((r) => { S.goal = r.goal ?? null; renderGoalBar(); }).catch((e) => toast(e.message));
  };
  const subParts = [g.criteria ? `标准：${g.criteria}` : '', g.conclusion ? `结论：${g.conclusion}` : (g.lastReason || '')].filter(Boolean);
  renderAt(bar, (
    <>
      <span className={'gb-badge ' + (g.status || 'paused')}>{`目标模式 · ${GOAL_STATUS[g.status] || g.status}`}</span>
      <div className="gb-main">
        <div className="gb-obj">{g.objective || '自动目标'}</div>
        {subParts.length > 0 && <div className="gb-sub">{subParts.join(' · ')}</div>}
      </div>
      <span className="gb-stats">{`第 ${g.turns || 0}/${g.maxTurns || 100} 轮${g.tokens > 0 ? ` · ${fmtCount(g.tokens)} tok` : ''}`}</span>
      <div className="gb-acts">
        {g.status === 'running' && (<><button type="button" className="sval-sm" onClick={() => postGoal('pause')}>暂停</button><button type="button" className="sval-sm danger" onClick={() => postGoal('cancel')}>取消</button></>)}
        {(g.status === 'paused' || g.status === 'stuck') && (<><button type="button" className="sval-sm primary" onClick={() => postGoal('resume')}>继续</button><button type="button" className="sval-sm" onClick={() => openGoalReplaceModal(g)}>替换</button><button type="button" className="sval-sm danger" onClick={() => postGoal('cancel')}>取消</button></>)}
        {!['running', 'paused', 'stuck'].includes(g.status) && <button type="button" className="sval-sm" onClick={() => postGoal('dismiss')}>收起</button>}
      </div>
    </>
  ));
}

/* ── Steps Dock ── */
let stepsHideTimer = null, stepsCloseTimer = null;
export function closeStepsDock(immediate = false) {
  const dock = $('stepsDock'); S.stepsExpanded = false;
  if (stepsCloseTimer) { clearTimeout(stepsCloseTimer); stepsCloseTimer = null; }
  if (!dock) return;
  dock.querySelector('.steps-head')?.setAttribute('aria-expanded', 'false');
  if (immediate || !dock.classList.contains('open')) { dock.classList.remove('open', 'is-closing'); return; }
  dock.classList.remove('open'); dock.classList.add('is-closing');
  stepsCloseTimer = setTimeout(() => { stepsCloseTimer = null; dock.classList.remove('is-closing'); }, 135);
}

function StepsDockView({ steps, expanded }) {
  const listRef = useRef(null);
  const doneCnt = steps.filter((x) => x.status === 'done').length;
  const skipCnt = steps.filter((x) => x.status === 'skipped').length;
  const failCnt = steps.filter((x) => x.status === 'failed').length;
  const title = `当前进度 ${doneCnt}/${steps.length}，点击查看执行步骤`;
  useEffect(() => {
    const list = listRef.current; if (!list) return;
    window.AgyResizable?.attach?.(list, {
      key: 'stepsList', mode: 'bar-popover', minW: 220, minH: 120, draggable: true, contextMenu: true,
      onClose: () => closeStepsDock(),
      onRefresh: async () => { if (S.sid && typeof syncActiveSessionSnapshot === 'function') await syncActiveSessionSnapshot(S.sid).catch(() => {}); renderStepsDock(); },
      getDefaultAnchorLeft: () => $('bgAgentsBar')?.getBoundingClientRect().left || $('stepsDock')?.getBoundingClientRect().left || 12,
      onReset: () => syncBarPopoversGeometry?.(),
    });
    if (expanded) { syncBarPopoversGeometry?.(); requestAnimationFrame(() => syncBarPopoversGeometry?.()); }
  }, [steps, expanded]);

  return (
    <>
      <button type="button" className="steps-head" title={title} aria-label={title} aria-expanded={expanded ? 'true' : 'false'} aria-controls="stepsList" onClick={(e) => {
        e.stopPropagation();
        if (S.stepsExpanded) { closeStepsDock(); return; }
        if (stepsCloseTimer) { clearTimeout(stepsCloseTimer); stepsCloseTimer = null; }
        const dock = $('stepsDock'); dock?.classList.remove('is-closing');
        S.stepsExpanded = true; closeUsagePopover();
        if (S.bgAgentsPopOpen) { S.bgAgentsPopOpen = false; $('bgAgentsBtn')?.setAttribute('aria-expanded', 'false'); renderBgAgentsBar(); }
        dock?.classList.add('open'); e.currentTarget.setAttribute('aria-expanded', 'true');
        syncBarPopoversGeometry?.(); requestAnimationFrame(() => syncBarPopoversGeometry?.());
      }}>
        <span className="steps-title">进度</span>
        <span className="steps-progress">{`${doneCnt}/${steps.length}`}</span>
        {(skipCnt > 0 || failCnt > 0) && (
          <span className="steps-badges">
            {skipCnt > 0 && <span className="steps-pill">{`跳过 ${skipCnt}`}</span>}
            {failCnt > 0 && <span className="steps-pill err">{`失败 ${failCnt}`}</span>}
          </span>
        )}
        <span className="steps-chev"><KimiIcon name="chevron-right" fallback="›" /></span>
      </button>
      <div className="steps-list" id="stepsList" ref={listRef}>
        <div className="steps-scroll">
          {steps.map((st, i) => (
            <div key={i} className="step-row" data-s={st.status || 'pending'}>
              <span className="step-ico">{STEP_ICO[st.status] || '○'}</span>
              <span>{st.title || ''}</span>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

export function renderStepsDock() {
  const dock = $('stepsDock'); if (!dock) return;
  if (stepsHideTimer) { clearTimeout(stepsHideTimer); stepsHideTimer = null; }
  if (stepsCloseTimer) { clearTimeout(stepsCloseTimer); stepsCloseTimer = null; }
  dock.classList.remove('is-closing');
  const enabled = typeof getComposerBarFieldEnabled === 'function' ? getComposerBarFieldEnabled('steps') : true;
  const steps = Array.isArray(S.steps) ? S.steps : [];
  if (!enabled || !steps.length) {
    if (!enabled) S.stepsExpanded = false;
    dock.hidden = true; dock.classList.remove('open'); renderAt(dock, null);
    syncStatusPillsBarVisibility?.(); return;
  }
  const activeCnt = steps.filter((x) => x.status === 'in_progress' || x.status === 'pending').length;
  dock.hidden = false; dock.classList.toggle('open', Boolean(S.stepsExpanded));
  syncStatusPillsBarVisibility?.();
  renderAt(dock, <StepsDockView steps={steps} expanded={Boolean(S.stepsExpanded)} />);
  if (activeCnt === 0 && !S.busy) {
    stepsHideTimer = setTimeout(() => {
      if (Array.isArray(S.steps) && S.steps.every((x) => x.status !== 'pending' && x.status !== 'in_progress') && !S.busy) {
        dock.hidden = true; syncStatusPillsBarVisibility?.();
      }
    }, 3800);
  }
}
