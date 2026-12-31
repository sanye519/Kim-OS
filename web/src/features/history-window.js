'use strict';

/* ── Progressive Echelon History Window & 10-Min Auto-Collapse ── */

function renderHistoryMoreBar() {
  const thr = $('thread');
  if (!thr) return;
  thr.querySelector('.history-more-bar')?.remove();
}

const ECHELON_LOOKAHEAD_TURNS = 2; // 翻到倒数第 3 条 -> 渲染第 5 条；翻到倒数第 4 条 -> 渲染第 6 条
let lastAutoHistoryLoadAt = 0;
let lastUpwardScrollTouchAt = 0;
let lastTouchEndAt = 0;

function getTopmostVisibleTurnIndex(sc, visibleTurns) {
  if (!sc || !Array.isArray(visibleTurns) || !visibleTurns.length) return -1;
  const scRect = sc.getBoundingClientRect();
  const count = visibleTurns.length;
  const tops = new Array(count);
  for (let i = 0; i < count; i++) {
    tops[i] = visibleTurns[i].getBoundingClientRect().top - scRect.top;
  }
  const bottomLimit = Math.max(scRect.height, sc.scrollHeight - sc.scrollTop);
  for (let i = 0; i < count; i++) {
    const botY = (i + 1 < count) ? tops[i + 1] : Math.max(tops[i] + 1, bottomLimit);
    if (botY > 12) return i;
  }
  return count - 1;
}

function computeNeededEchelonTurns(sc, trigger = 'scroll') {
  const thr = $('thread');
  if (!sc || !thr) return 0;
  const visibleTurns = [...thr.querySelectorAll('.u-turn:not(.is-hidden-sys)')];
  const renderedCount = visibleTurns.length;
  if (!renderedCount) return 0;

  // Short thread where all currently rendered turns fit inside the viewport:
  // load exactly 1 earlier turn per upward wheel/touch pull at the top.
  const noOverflow = sc.scrollHeight <= sc.clientHeight + 24;
  if (noOverflow) {
    return (trigger === 'wheel' || trigger === 'touch') ? 1 : 0;
  }

  const firstVisibleIdx = getTopmostVisibleTurnIndex(sc, visibleTurns);
  if (firstVisibleIdx < 0) return 0;
  const rankFromNewest = renderedCount - firstVisibleIdx; // 1=最新, 2=第2条, 3=第3条...
  const targetRendered = Math.max(DEFAULT_RECENT_TURNS, rankFromNewest + ECHELON_LOOKAHEAD_TURNS);
  const needed = targetRendered - renderedCount;
  if (needed <= 0) return 0;
  return Math.min(needed, 4);
}

function maybeTouchUpwardHistoryScroll(sc) {
  if (!S.sid || !sc) return;
  const now = performance.now();
  if ((now - lastUpwardScrollTouchAt) < 1800) return;
  const thr = $('thread');
  if (!thr) return;
  const visibleTurns = [...thr.querySelectorAll('.u-turn:not(.is-hidden-sys)')];
  if (visibleTurns.length <= DEFAULT_RECENT_TURNS) return;
  lastUpwardScrollTouchAt = now;
  touchHistoryInteraction(true);
}

function maybeAutoLoadEarlierHistory(trigger = 'scroll') {
  if (!S.sid || S._replaying || S._reverting || S._historyLoadPromise) return;
  if (Number(S.historyOffset || 0) <= 0) return;
  const sc = $('scroll');
  if (!sc) return;
  const now = performance.now();
  if (trigger === 'scroll' && (sc._touchActive || (lastTouchEndAt && (now - lastTouchEndAt) < 350))) return;
  if (trigger !== 'post-load' && (now - (sc._programmaticScrollAt || 0)) < 220) return;
  if (trigger !== 'post-load' && (now - lastAutoHistoryLoadAt) < 140) return;
  const neededTurns = computeNeededEchelonTurns(sc, trigger);
  if (neededTurns <= 0) return;
  lastAutoHistoryLoadAt = now;
  const targetSid = S.sid;
  const myGen = S._openGen || 0;
  prependHistoryBatch(targetSid, myGen, false, {
    preserveScroll: true,
    turns: neededTurns,
    echelon: true,
  }).catch(() => {});
}

if (typeof document !== 'undefined' && $('scroll') && !$('scroll').dataset.autoHistBound) {
  const scEl = $('scroll');
  scEl.dataset.autoHistBound = '1';
  let prevAutoScrollTop = scEl.scrollTop || 0;
  let touchPullStartY = 0;
  scEl.addEventListener('scroll', () => {
    const curTop = scEl.scrollTop;
    const movingUp = curTop < prevAutoScrollTop - 1;
    prevAutoScrollTop = curTop;
    if ((performance.now() - (scEl._programmaticScrollAt || 0)) < 220) return;
    if (movingUp) {
      maybeTouchUpwardHistoryScroll(scEl);
      maybeAutoLoadEarlierHistory('scroll');
    }
  }, { passive: true });
  scEl.addEventListener('wheel', (e) => {
    if (e.deltaY < 0) {
      maybeTouchUpwardHistoryScroll(scEl);
      maybeAutoLoadEarlierHistory('wheel');
    }
  }, { passive: true });
  scEl.addEventListener('touchstart', (e) => {
    touchPullStartY = e.touches?.[0]?.clientY || 0;
  }, { passive: true });
  const markTouchSettling = () => { lastTouchEndAt = performance.now(); };
  scEl.addEventListener('touchend', markTouchSettling, { passive: true });
  scEl.addEventListener('touchcancel', markTouchSettling, { passive: true });
  scEl.addEventListener('touchmove', (e) => {
    const curY = e.touches?.[0]?.clientY || 0;
    if (curY > touchPullStartY + 24) {
      maybeTouchUpwardHistoryScroll(scEl);
      // 有溢出滚动时由 scroll 驱动阶梯加载，避免手指拖拽过程中触发 prepend 与触控滚动打架
      if (scEl.scrollHeight <= scEl.clientHeight + 24) {
        maybeAutoLoadEarlierHistory('touch');
      }
    }
  }, { passive: true });
}

async function prependHistoryBatch(id, myGen, loadAll = false, opts = {}) {
  if (opts?.echelon && S._historyLoadPromise) return;
  while (S._historyLoadPromise) {
    try { await S._historyLoadPromise; } catch { /* ignore */ }
    if (S.sid !== id || S._openGen !== myGen || S.historyOffset <= 0) return;
    const tIdx = (opts?.targetEventIndex != null && Number.isFinite(Number(opts.targetEventIndex)))
      ? Math.max(0, Math.floor(Number(opts.targetEventIndex)))
      : null;
    if (!loadAll && tIdx !== null && S.historyOffset <= tIdx) return;
  }
  const runPromise = (async () => {
  if (S.sid !== id || S._openGen !== myGen || S.historyOffset <= 0) return;
  const sc = $('scroll');
  const thr = $('thread');
  if (!thr) return;
  const targetEventIndex = (opts?.targetEventIndex != null && Number.isFinite(Number(opts.targetEventIndex)))
    ? Math.max(0, Math.floor(Number(opts.targetEventIndex)))
    : null;
  const requestedTurns = (!loadAll && targetEventIndex === null && Number(opts?.turns) > 0)
    ? Math.max(1, Math.min(20, Math.floor(Number(opts.turns))))
    : 0;
  const preserveScroll = opts?.preserveScroll !== false;
  const pinGenAtStart = sc ? (sc._pinBottomGen || 0) : 0;

  let keepFetching = true;
  while (keepFetching && S.historyOffset > 0 && S.sid === id && S._openGen === myGen) {
    const batchLimit = (loadAll || targetEventIndex !== null) ? 600 : 250;
    const histQuery = requestedTurns > 0
      ? `before=${S.historyOffset}&turns=${requestedTurns}`
      : `before=${S.historyOffset}&limit=${batchLimit}${targetEventIndex !== null ? `&to=${targetEventIndex}` : ''}`;
    const batch = await api(`/api/session/${id}/history?${histQuery}`);
    if (S.sid !== id || S._openGen !== myGen) return;
    const evList = Array.isArray(batch.events) ? batch.events : [];
    const prevOffset = S.historyOffset;
    S.historyOffset = Number(batch.eventsOffset || 0);
    S.omittedUserTurns = Number(batch.omittedUserTurns || 0);

    if (evList.length) {
      // 在同步回放片段之前捕获实时状态（避免跨 await 覆盖新到的流式气泡/思考/折叠锚点）
      const savedAi = S.ai;
      const savedLastAiEl = S.lastAiEl;
      const savedThought = S.thought;
      const savedReplayLastTs = S._replayLastTs || 0;
      const savedLastDoneEv = S.lastDoneEv;
      const savedDoneUsage = S.doneUsage;
      const savedSteps = S.steps;
      const savedGoal = S.goal;
      const savedQueue = S.queue;
      const savedPhaseFoldAnchor = S.phaseFoldAnchor;
      const savedTools = new Map(S.tools);
      const frag = document.createDocumentFragment();
      S.ai = null;
      S.lastAiEl = null;
      S.thought = null;
      S.phaseFoldAnchor = null;
      S._replayLastTs = 0;
      S._replaying = true;
      S._replayHost = frag;
      try {
        for (let i = 0; i < evList.length; i++) {
          let ev = evList[i];
          if (ev?.t === 'thought' && !ev.durationMs && ev.ts && evList[i + 1]?.ts && evList[i + 1]?.t !== 'user') {
            const d = Number(evList[i + 1].ts) - Number(ev.ts);
            if (d > 0 && d < 120000) ev = { ...ev, durationMs: d };
          }
          onEvent(ev, true, { skipMetricPush: true });
        }
        breakAi(true);
      } finally {
        S._replayHost = null;
        S._replaying = false;
        S.ai = savedAi;
        S.lastAiEl = savedLastAiEl;
        S.thought = savedThought;
        S._replayLastTs = savedReplayLastTs;
        S.lastDoneEv = savedLastDoneEv;
        S.doneUsage = savedDoneUsage;
        S.steps = savedSteps;
        S.goal = savedGoal;
        S.queue = savedQueue;
        S.phaseFoldAnchor = savedPhaseFoldAnchor;
        S.tools.clear();
        for (const [k, v] of savedTools.entries()) S.tools.set(k, v);
      }
      // 手机端手指仍在拖拽时暂缓往顶部插节点，待抬手后再锚定插入，避免与触控惯性滚动打架跳屏
      if (sc && sc._touchActive && preserveScroll) {
        await new Promise((resolve) => {
          let settled = false;
          const finishWait = () => {
            if (settled) return;
            settled = true;
            sc.removeEventListener('touchend', finishWait);
            sc.removeEventListener('touchcancel', finishWait);
            resolve();
          };
          sc.addEventListener('touchend', finishWait, { once: true, passive: true });
          sc.addEventListener('touchcancel', finishWait, { once: true, passive: true });
          setTimeout(finishWait, 600);
        });
        if (S.sid !== id || S._openGen !== myGen) return;
      }
      const userPinnedBottomNow = Boolean(sc && (sc._pinBottomGen || 0) !== pinGenAtStart && sc._pinBottom === true);
      const insertFrag = () => {
        const existingBar = thr.querySelector('.history-more-bar');
        if (existingBar && existingBar.nextSibling) thr.insertBefore(frag, existingBar.nextSibling);
        else if (existingBar) thr.appendChild(frag);
        else thr.prepend(frag);
      };
      if (sc && !userPinnedBottomNow && preserveScroll && typeof preserveScrollAnchor === 'function') {
        sc._pinBottom = false;
        preserveScrollAnchor(sc, insertFrag, { host: thr });
      } else {
        const beforeHeight = sc ? sc.scrollHeight : 0;
        const beforeTop = sc ? sc.scrollTop : 0;
        insertFrag();
        if (sc) {
          if (userPinnedBottomNow) {
            sc._programmaticScrollAt = performance.now();
            sc.scrollTop = sc.scrollHeight;
            sc._lastScrollTop = sc.scrollTop;
            sc._lastScrollHeight = sc.scrollHeight;
            sc._lastClientHeight = sc.clientHeight;
          } else if (preserveScroll) {
            sc._pinBottom = false;
            sc._programmaticScrollAt = performance.now();
            sc.scrollTop = Math.max(0, beforeTop + (sc.scrollHeight - beforeHeight));
            sc._lastScrollTop = sc.scrollTop;
            sc._lastScrollHeight = sc.scrollHeight;
            sc._lastClientHeight = sc.clientHeight;
          }
        }
      }
    }

    const needMoreForTarget = targetEventIndex !== null && S.historyOffset > targetEventIndex;
    keepFetching = Boolean((loadAll || needMoreForTarget) && batch.hasMoreHistory && S.historyOffset > 0 && S.historyOffset < prevOffset);
    if (!evList.length) break;
    if (keepFetching) await new Promise((r) => requestAnimationFrame(r));
  }

  const userPinnedBottomFinal = Boolean(sc && (sc._pinBottomGen || 0) !== pinGenAtStart && sc._pinBottom === true);
  const barBeforeHeight = sc ? sc.scrollHeight : 0;
  const barBeforeTop = sc ? sc.scrollTop : 0;
  renderHistoryMoreBar(id, myGen);
  if (sc) {
    if (userPinnedBottomFinal) {
      sc._programmaticScrollAt = performance.now();
      sc.scrollTop = sc.scrollHeight;
      sc._lastScrollTop = sc.scrollTop;
      sc._lastScrollHeight = sc.scrollHeight;
      sc._lastClientHeight = sc.clientHeight;
    } else {
      sc._pinBottom = false;
      if (preserveScroll) {
        const barDelta = sc.scrollHeight - barBeforeHeight;
        if (barDelta !== 0) {
          sc._programmaticScrollAt = performance.now();
          sc.scrollTop = Math.max(0, barBeforeTop + barDelta);
        }
        sc._lastScrollTop = sc.scrollTop;
        sc._lastScrollHeight = sc.scrollHeight;
        sc._lastClientHeight = sc.clientHeight;
      }
    }
  }
  updateTurnOutline();
  queueHistoryThinkTranslations();
  window.AgyReview?.scheduleRefresh?.();
  })();
  S._historyLoadPromise = runPromise;
  try {
    const res = await runPromise;
    if (S.sid === id && S._openGen === myGen && ($('thread')?.querySelectorAll('.u-turn:not(.is-hidden-sys)').length || 0) > DEFAULT_RECENT_TURNS) {
      touchHistoryInteraction(true);
    }
    return res;
  } finally {
    if (S._historyLoadPromise === runPromise) S._historyLoadPromise = null;
    if (opts?.echelon && S.sid === id && S._openGen === myGen && Number(S.historyOffset || 0) > 0) {
      requestAnimationFrame(() => maybeAutoLoadEarlierHistory('post-load'));
    }
  }
}

const DEFAULT_RECENT_TURNS = 4;
const HISTORY_AUTO_COLLAPSE_MS = 10 * 60 * 1000;
let historyAutoCollapseTimer = 0;
let historyCollapseDeadline = 0;

function getHistoryCollapseTimeoutMs() {
  return HISTORY_AUTO_COLLAPSE_MS;
}

function clearHistoryAutoCollapseTimer() {
  if (historyAutoCollapseTimer) {
    clearTimeout(historyAutoCollapseTimer);
    historyAutoCollapseTimer = 0;
  }
  historyCollapseDeadline = 0;
}

function checkHistoryAutoCollapseDue() {
  if (!S.sid || !historyCollapseDeadline) return false;
  if (Date.now() < historyCollapseDeadline) return false;
  collapseToRecentTwoTurns({ auto: true });
  return true;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkHistoryAutoCollapseDue();
  });
  window.addEventListener('focus', () => {
    checkHistoryAutoCollapseDue();
  });
}

function touchHistoryInteraction(forceArm = false, opts = {}) {
  if (!S.sid) return;
  const domTurnCount = $('thread')?.querySelectorAll('.u-turn:not(.is-hidden-sys)').length || 0;
  if (!forceArm && !S._historyExpanded && domTurnCount <= DEFAULT_RECENT_TURNS) return;
  if (opts?.onlyIfUnarmed && historyAutoCollapseTimer) return;
  S._historyExpanded = true;
  clearHistoryAutoCollapseTimer();
  const armedSid = S.sid;
  const armedGen = S._openGen || 0;
  const delayMs = getHistoryCollapseTimeoutMs();
  historyCollapseDeadline = Date.now() + delayMs;
  historyAutoCollapseTimer = setTimeout(() => {
    historyAutoCollapseTimer = 0;
    historyCollapseDeadline = 0;
    if (S.sid !== armedSid || (S._openGen || 0) !== armedGen) return;
    collapseToRecentTwoTurns({ auto: true });
  }, delayMs);
}

function collapseToRecentTwoTurns(opts = {}) {
  if (opts?.auto && S.busy) {
    // Wait until the active turn finishes streaming before trimming older DOM turns
    clearHistoryAutoCollapseTimer();
    const armedSid = S.sid;
    const armedGen = S._openGen || 0;
    historyCollapseDeadline = Date.now() + 15000;
    historyAutoCollapseTimer = setTimeout(() => {
      historyAutoCollapseTimer = 0;
      historyCollapseDeadline = 0;
      if (S.sid !== armedSid || (S._openGen || 0) !== armedGen) return;
      collapseToRecentTwoTurns({ auto: true });
    }, 15000);
    return false;
  }
  clearHistoryAutoCollapseTimer();
  S._historyExpanded = false;
  if (!S.sid) return false;
  const thr = $('thread');
  if (!thr) return false;
  const domTurns = [...thr.querySelectorAll('.u-turn')];
  const visibleTurns = domTurns.filter((n) => !n.classList.contains('is-hidden-sys'));
  if (visibleTurns.length <= DEFAULT_RECENT_TURNS) {
    updateTurnOutline();
    return false;
  }
  const cutoffTurn = visibleTurns[visibleTurns.length - DEFAULT_RECENT_TURNS];
  const keepFromIdx = Math.max(0, domTurns.indexOf(cutoffTurn));
  const sc = $('scroll');
  const cutoffTopBefore = cutoffTurn.offsetTop;
  const wasViewingOlder = Boolean(sc && sc.scrollTop < Math.max(0, cutoffTopBefore - 40));
  if (opts?.auto && wasViewingOlder) {
    // 用户正在翻看早先历史时（例如手机锁屏/切回），绝不突然删掉眼前的旧对话；顺延计时器即可
    touchHistoryInteraction(true);
    return false;
  }
  const offsetFromCutoff = sc ? (sc.scrollTop - cutoffTopBefore) : 0;

  if (typeof clearSessionSearchMarks === 'function') clearSessionSearchMarks();

  let cur = thr.firstChild;
  while (cur && cur !== cutoffTurn) {
    const next = cur.nextSibling;
    cur.remove();
    cur = next;
  }

  const nextOmitted = Math.max(0, Number(S.omittedUserTurns || 0)) + keepFromIdx;
  S.omittedUserTurns = nextOmitted;

  const outline = Array.isArray(S.turnOutline) ? S.turnOutline : [];
  const cutoffMsgId = cutoffTurn.dataset.msgId || '';
  const cutoffTs = Number(cutoffTurn.dataset.ts || 0);
  let match = outline[nextOmitted] || null;
  if (match && ((cutoffMsgId && match.msgId !== cutoffMsgId) || (!cutoffMsgId && cutoffTs && Math.abs(Number(match.ts || 0) - cutoffTs) > 2000))) {
    match = null;
  }
  if (!match && (cutoffMsgId || cutoffTs)) {
    match = outline.find((it) => (cutoffMsgId && it?.msgId === cutoffMsgId) || (cutoffTs && Math.abs(Number(it?.ts || 0) - cutoffTs) <= 2000)) || null;
  }

  const targetSid = S.sid;
  const myGen = S._openGen || 0;
  if (match && match.eventIndex != null) {
    S.historyOffset = Number(match.eventIndex);
  } else {
    S.historyOffset = Math.max(1, Number(S.historyOffset || 0) + keepFromIdx);
    api(`/api/session/${targetSid}?tailTurns=${DEFAULT_RECENT_TURNS}`).then((detail) => {
      if (S.sid !== targetSid || (S._openGen || 0) !== myGen || S._historyExpanded) return;
      S.historyOffset = Number(detail.eventsOffset || S.historyOffset || 0);
      S.omittedUserTurns = Number(detail.omittedUserTurns ?? S.omittedUserTurns ?? 0);
      S.lastServerEventCount = Number(detail.totalEvents ?? S.lastServerEventCount ?? 0);
      if (Array.isArray(detail.turnOutline)) S.turnOutline = detail.turnOutline.slice();
      renderHistoryMoreBar(targetSid, myGen);
      updateTurnOutline();
    }).catch(() => {});
  }

  renderHistoryMoreBar(targetSid, myGen);

  if (sc) {
    sc._programmaticScrollAt = performance.now();
    if (!wasViewingOlder && offsetFromCutoff >= -40) {
      sc.scrollTop = Math.max(0, cutoffTurn.offsetTop + offsetFromCutoff);
      sc._pinBottom = (sc.scrollHeight - sc.scrollTop - sc.clientHeight) < 80;
    } else {
      // 用户正在翻看将被收起的旧内容：停在保留下来的最早一条附近，不强行拽到最新底部
      sc.scrollTop = Math.max(0, cutoffTurn.offsetTop - 12);
      sc._pinBottom = (sc.scrollHeight - sc.scrollTop - sc.clientHeight) < 80;
    }
    sc._lastScrollTop = sc.scrollTop;
    sc._lastScrollHeight = sc.scrollHeight;
    sc._lastClientHeight = sc.clientHeight;
  }
  updateTurnOutline();
  window.AgyReview?.scheduleRefresh?.();
  if (opts?.auto && !opts?.silent) toast(`已自动收起早先历史记录，当前只展示最近 ${DEFAULT_RECENT_TURNS} 轮对话`);
  return true;
}

async function backfillSessionMetricTurns(id, myGen, beforeOffset) {
  let cursor = Number(beforeOffset || 0);
  const olderMetas = [];
  while (cursor > 0 && S.sid === id && S._openGen === myGen && !S.serverMetricTurnsLoaded) {
    const batch = await api(`/api/session/${id}/history?before=${cursor}&limit=1000`);
    if (S.sid !== id || S._openGen !== myGen || S.serverMetricTurnsLoaded) return;
    const list = Array.isArray(batch?.events) ? batch.events : [];
    const chunkMetas = [];
    for (const ev of list) {
      if (ev?.t === 'done' && ev.meta && (ev.meta.ttftMs != null || ev.meta.decodeTokens > 0 || ev.meta.outTokens > 0)) {
        chunkMetas.push(ev.meta);
      }
    }
    if (chunkMetas.length) olderMetas.unshift(...chunkMetas);
    const nextOffset = Number(batch?.eventsOffset || 0);
    if (!batch?.hasMoreHistory || nextOffset <= 0 || nextOffset >= cursor) break;
    cursor = nextOffset;
  }
  if (S.sid !== id || S._openGen !== myGen || S.serverMetricTurnsLoaded) return;
  if (olderMetas.length) {
    S.metricTurns = [...olderMetas, ...(Array.isArray(S.metricTurns) ? S.metricTurns : [])];
  }
  S.serverMetricTurnsLoaded = true;
  renderStatsLine();
}

export {
  DEFAULT_RECENT_TURNS,
  ECHELON_LOOKAHEAD_TURNS,
  HISTORY_AUTO_COLLAPSE_MS,
  renderHistoryMoreBar,
  getTopmostVisibleTurnIndex,
  computeNeededEchelonTurns,
  maybeTouchUpwardHistoryScroll,
  maybeAutoLoadEarlierHistory,
  prependHistoryBatch,
  getHistoryCollapseTimeoutMs,
  clearHistoryAutoCollapseTimer,
  checkHistoryAutoCollapseDue,
  touchHistoryInteraction,
  collapseToRecentTwoTurns,
  backfillSessionMetricTurns,
};
