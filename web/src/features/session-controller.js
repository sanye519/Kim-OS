'use strict';

import { getSessionsList, setSessionsList, sessionsListStore } from '../shared/stores.js';
import {
  normWsKey,
  getWorkspaceDisplayName,
  renderSessions,
} from './sidebar.jsx';
import {
  DEFAULT_RECENT_TURNS,
  renderHistoryMoreBar,
  clearHistoryAutoCollapseTimer,
  touchHistoryInteraction,
  collapseToRecentTwoTurns,
  backfillSessionMetricTurns,
} from './history-window.js';

/* ── Session Lifecycle, SSE Stream, Snapshot Sync & Pinned Navigation Controller ── */

function isLocalStopHeld(id = S.sid, nowPerf = performance.now()) {
  return Boolean(
    id && S.userStoppedSid === id && S.userStoppedAt
    && (nowPerf - S.userStoppedAt) < 5000
    && (!S.tSend || S.tSend <= S.userStoppedAt),
  );
}

function localStopHeldState() {
  const keepBgBusy = S.userStoppedMode === 'pause' && hasRunningBgSubagents();
  const heldSubCnt = S.userStoppedMode === 'pause'
    ? [...S.subagents.values()].filter((x) => x.status === 'running' && x.background).length
    : 0;
  return { keepBgBusy, heldSubCnt };
}

function markLocalTurnStopped(mode = 'user') {
  if (!S.sid) return;
  S.userStoppedAt = performance.now();
  S.userStoppedSid = S.sid;
  S.userStoppedMode = mode;
  S.lastLiveEventAt = 0;
  S.tSend = 0;
  S.tPromptSent = 0;
  S.firstAt = 0;
  clearLiveTurnMetric();
  finishThoughtPhase(false);
  setBusy(false);
  const { keepBgBusy, heldSubCnt } = localStopHeldState();
  syncSidebarSessionStatus(S.sid, {
    busy: keepBgBusy,
    turnBusy: false,
    runningSubagents: heldSubCnt,
    awaitingKind: null,
  });
  if (keepBgBusy) setLiveStatusPhase('bg_subagent');
  else finishLiveStatusIdle();
  syncSendReady();
}

function applySessionsListSnapshot(list) {
  const incoming = Array.isArray(list) ? list : [];
  const curSessions = getSessionsList();
  const prevMap = new Map((Array.isArray(curSessions) ? curSessions : []).map((r) => [r.id, r]));
  const wasHydrated = Boolean(S._sessionsHydrated);
  // Protect active session's optimistic busy state during the brief window before POST /prompt reaches server
  // or while live streaming events were just received.
  const nowPerf = performance.now();
  const stopHold = isLocalStopHeld(S.sid, nowPerf);
  const inGraceWindow = Boolean(
    S.sid && S.busy && !stopHold && (
      (S.tSend && (nowPerf - S.tSend) < 5000)
      || (S.lastLiveEventAt && (nowPerf - S.lastLiveEventAt) < 6000)
    ),
  );
  let needActiveSync = false;
  const nextSessions = incoming.map((row) => {
    if (wasHydrated && row.id && row.id !== S.sid) {
      const prev = prevMap.get(row.id);
      if (prev) {
        const title = row.title || prev.title || '会话';
        const rowBrand = String(row.model || prev.model || '').startsWith('custom:') ? 'Kimi Code' : '反重力';
        if (row.awaitingKind && row.awaitingKind !== prev.awaitingKind) {
          const heading = row.awaitingKind === 'approve' ? `${rowBrand} · 等待审批` : `${rowBrand} · 待回答`;
          sendSystemNotify(heading, title, { sessionId: row.id, sessionTitle: title });
        } else if (prev.busy && !row.busy && !row.awaitingKind) {
          sendSystemNotify(`${rowBrand} · 回复完成`, title, { sessionId: row.id, sessionTitle: title });
        }
      }
    }
    if (row.id === S.sid) {
      if (stopHold) {
        const { keepBgBusy } = localStopHeldState();
        if (row.busy !== keepBgBusy || row.turnBusy || row.awaitingKind) {
          return { ...row, busy: keepBgBusy, turnBusy: false, awaitingKind: null };
        }
        return row;
      }
      if (inGraceWindow && !row.busy) {
        return { ...row, busy: true };
      }
      if (row.turnBusy && !S.busy) {
        needActiveSync = true;
      } else if (!row.turnBusy && S.busy && !inGraceWindow) {
        // Double check with server if sidebar says idle while frontend thinks busy
        needActiveSync = true;
      }
    }
    return row;
  });
  S._sessionsHydrated = true;
  setSessionsList(nextSessions);
  sessionsListStore.setState({ hydrated: true });
  renderSessions(nextSessions);
  if (S.sid && typeof setCtxCompacting === 'function') {
    const curRow = nextSessions.find((x) => x && x.id === S.sid);
    if (curRow) setCtxCompacting(curRow.compacting === true);
  }
  if (needActiveSync && S.sid) {
    syncActiveSessionSnapshot(S.sid).catch(() => {});
  }
}

async function refreshSessions() {
  let r = null;
  if (window.__agyEarlyFetch?.sessions) {
    const early = window.__agyEarlyFetch.sessions;
    window.__agyEarlyFetch.sessions = null;
    try { r = await early; } catch { r = null; }
  }
  if (!r) r = await api('/api/sessions');
  applySessionsListSnapshot(r.data || []);
}

let listSseWatchdogTimer = 0;
let sessionSseWatchdogTimer = 0;
let degradedSnapshotTimer = 0;

function armListSseWatchdog() {
  if (listSseWatchdogTimer) clearTimeout(listSseWatchdogTimer);
  listSseWatchdogTimer = setTimeout(() => {
    listSseWatchdogTimer = 0;
    if (!S.listEs) return;
    connectSessionsStream();
    refreshSessions().catch(() => {});
  }, 25000);
}

function clearSessionSseWatchdogs() {
  if (sessionSseWatchdogTimer) { clearTimeout(sessionSseWatchdogTimer); sessionSseWatchdogTimer = 0; }
  if (degradedSnapshotTimer) { clearTimeout(degradedSnapshotTimer); degradedSnapshotTimer = 0; }
}

function armSessionSseWatchdog(id) {
  if (sessionSseWatchdogTimer) { clearTimeout(sessionSseWatchdogTimer); sessionSseWatchdogTimer = 0; }
  if (!id || S.sid !== id) return;
  sessionSseWatchdogTimer = setTimeout(() => {
    sessionSseWatchdogTimer = 0;
    if (S.sid !== id) return;
    connectStream(id, { isReconnect: true }).catch(() => {});
    syncActiveSessionSnapshot(id).catch(() => {});
  }, 13000);
}

function armDegradedSnapshotTimer(id) {
  if (degradedSnapshotTimer) { clearTimeout(degradedSnapshotTimer); degradedSnapshotTimer = 0; }
  if (!id || S.sid !== id || S.sseConnected) return;
  if (!S.busy && !hasRunningBgSubagents()) return;
  degradedSnapshotTimer = setTimeout(() => {
    degradedSnapshotTimer = 0;
    if (S.sid !== id || S.sseConnected) return;
    if (S.busy || hasRunningBgSubagents()) {
      syncActiveSessionSnapshot(id).catch(() => {});
      armDegradedSnapshotTimer(id);
    }
  }, 7500);
}

function notifyActiveSessionChanged(sid) {
  try {
    window.dispatchEvent(new CustomEvent('agy:session-change', { detail: { sid: String(sid || '') } }));
  } catch { /* ignore */ }
}

const desktopSessionsStream = window.AgyCore.streams.createSessionsStream({
  onActivity() {
    S.lastListSseAt = performance.now();
    armListSseWatchdog();
  },
  onOpen({ recovered }) {
    S.lastListSseAt = performance.now();
    armListSseWatchdog();
    if (recovered) refreshSessions().catch(() => {});
  },
  onReconnect() {
    refreshSessions().catch(() => {});
  },
  onBootIdChange(newBootId) {
    S.bootId = newBootId;
    window.__agyNotifyGatewayBootChanged?.(newBootId);
    loadState({ preserveModel: true }).catch(() => {});
    if (S.sid) syncActiveSessionSnapshot(S.sid).catch(() => {});
  },
  onSessions(list, ev) {
    S.lastListSseAt = performance.now();
    if (ev?.bootId && !S.bootId) S.bootId = ev.bootId;
    applySessionsListSnapshot(list);
  },
  onSyncUpdated(ev) {
    if (!ev?.localMutated) return;
    if (ev.ideasMutated !== false) {
      try { window.AgyIdeas?.refresh?.(true); } catch { /* ignore */ }
    }
    if (ev.tokensMutated !== false) {
      try { if (typeof refreshQuota === 'function') refreshQuota(true); } catch { /* ignore */ }
    }
    if (ev.clientPrefsMutated) {
      try { if (typeof syncClientPrefsWithServer === 'function') syncClientPrefsWithServer({ initial: false }); } catch { /* ignore */ }
    }
    if (ev.serverSettingsMutated || ev.pluginsMutated) {
      try { if (typeof loadState === 'function') loadState({ preserveModel: true }).catch(() => {}); } catch { /* ignore */ }
      try { settingsCtrl?.invalidateModulesAndSkills?.(); } catch { /* ignore */ }
    }
  },
  onTokenUsage() {
    if (typeof refreshLocalTokenUsage === 'function') refreshLocalTokenUsage().catch(() => {});
  },
  onScreenshotCaptured(ev) {
    try { window.AgyScreenshot?.handleServerEvent?.(ev); } catch { /* ignore */ }
  },
  onLanKvmPairRequest(ev) {
    try { window.AgyLanKvm?.handleServerEvent?.(ev); } catch { /* ignore */ }
  },
});

function connectSessionsStream() {
  if (S.listReconnectTimer) { clearTimeout(S.listReconnectTimer); S.listReconnectTimer = null; }
  S.listEs = desktopSessionsStream.connect();
  S.lastListSseAt = desktopSessionsStream.getLastEventAt();
  if (S.listEs) armListSseWatchdog();
}

function isSessionWorking() {
  return Boolean(S.busy || hasRunningBgSubagents());
}

function syncSendReady() {
  const btn = $('send');
  const stopBtn = $('stop');
  const hasPayload = Boolean(($('input')?.value || '').trim() || S.pendingImages.length || S.pendingFiles.length || S.pendingQuote);
  $('composer')?.classList.toggle('has-content', hasPayload);
  const compactLocked = typeof isSessionCompactingUI === 'function' ? isSessionCompactingUI() : (typeof ctxCompactInFlight !== 'undefined' && Boolean(ctxCompactInFlight));
  if (stopBtn) stopBtn.hidden = !S.busy;
  if (btn) {
    btn.hidden = Boolean(S.busy);
    btn.classList.toggle('ready', hasPayload && !compactLocked);
    btn.classList.toggle('is-compact-locked', compactLocked);
    btn.disabled = !hasPayload || compactLocked;
    btn.setAttribute('aria-disabled', compactLocked ? 'true' : 'false');
    btn.title = compactLocked
      ? '正在压缩上下文，发送已暂时锁定（草稿已保留）'
      : (isSessionWorking()
        ? (UI.steerOnSend ? '立即打断并发送 (Enter)' : '加入排队 (Enter) · Alt+Enter 立即插入')
        : '发送 (Enter)');
  }
  renderCtxRingVisual();
}

function setStatus(text, isErr) {
  if (isErr && text) toast(text);
}

function syncSidebarSessionStatus(id, patch) {
  const curSessions = getSessionsList();
  if (!id || !Array.isArray(curSessions)) return;
  const row = curSessions.find((x) => x.id === id);
  if (!row) return;
  let changed = false;
  for (const [k, v] of Object.entries(patch || {})) {
    if (row[k] !== v) {
      row[k] = v;
      changed = true;
    }
  }
  if (changed) {
    sessionsListStore.notify();
    renderSessions(curSessions);
  }
}

function setBusy(on) {
  S.busy = Boolean(on);
  if ($('stop')) $('stop').hidden = !S.busy;
  if ($('send')) $('send').hidden = S.busy;
  if (S.sid) {
    const keepBgSpin = !S.busy && hasRunningBgSubagents();
    syncSidebarSessionStatus(S.sid, (S.busy || keepBgSpin) ? { busy: true } : { busy: false });
    if (S.busy) {
      if (!liveStatusEl || !liveStatusEl.isConnected || liveStatusEl.classList.contains('idle')) {
        startLiveStatus(liveStatusState?.phase || 'waiting');
      } else {
        keepLiveStatusAtBottom();
      }
      if (!S.sseConnected) armDegradedSnapshotTimer(S.sid);
    } else if (keepBgSpin) {
      if (!liveStatusEl || !liveStatusEl.isConnected || liveStatusEl.classList.contains('idle')) {
        setLiveStatusPhase('bg_subagent');
      } else {
        keepLiveStatusAtBottom();
      }
      if (!S.sseConnected) armDegradedSnapshotTimer(S.sid);
    }
  }
  syncSendReady();
  if (Array.isArray(S.queue) && S.queue.length > 0) renderQueueBar();
  if (typeof syncCtxCompactBtnState === 'function') syncCtxCompactBtnState();
}

async function createBackendSession(targetCwd, keepThread) {
  let targetMode = S.modeId;
  if (S.serverSettings?.defaultPlanMode) {
    const planMode = S.modes.find((x) => x.id === 'plan' || /plan/i.test(x.id));
    if (planMode) targetMode = planMode.id;
  }
  const cwd = targetCwd || S.draftCwd || S.serverSettings?.cwd || undefined;
  const r = await api('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cwd, model: S.modelId, level: S.effort || undefined, modeId: targetMode }),
  });
  await openSession(r.session.id, r.session.title, true, keepThread);
  if (r.session.model) syncModelFromId(r.session.model, r.session.thought);
  if (r.session.mode) { S.modeId = r.session.mode; paintMode(); }
  if (!keepThread) refreshSessions().catch(() => {});
  return r.session;
}

function healConnectionsOnWake() {
  const now = performance.now();
  if (!S.listEs || S.listEs.readyState === EventSource.CLOSED || (S.lastListSseAt && (now - S.lastListSseAt) > 15000)) {
    connectSessionsStream();
  }
  refreshSessions().catch(() => {});
  if (S.sid) {
    const stale = !S.es || S.es.readyState !== EventSource.OPEN || (S.lastSseMsgAt && (now - S.lastSseMsgAt) > 9000);
    if (stale) connectStream(S.sid, { isReconnect: true }).catch(() => {});
    syncActiveSessionSnapshot(S.sid).catch(() => {});
  }
}

window.AgyCore.streams.createConnectionHealer({
  onHidden: () => saveDraftNow(currentDraftScope()),
  onWake: () => healConnectionsOnWake(),
});

async function newSession(targetCwd) {
  // 如果当前已经在“未发送消息的新会话草稿/空白页”上，不重复创建第二个新会话（与 Kimi Code 1:1 一致）
  const isAlreadyEmpty = !S.sid || ($('thread').children.length === 0 && !S.busy);
  if (isAlreadyEmpty && !targetCwd) {
    focusIfDesktop($('input'));
    return;
  }
  saveDraftNow(currentDraftScope());
  if (!S.sid && targetCwd) {
    S.draftCwd = targetCwd;
    setWsName('新会话', targetCwd);
    applyWorkspacePrefToComposer(targetCwd);
    focusIfDesktop($('input'));
    return;
  }
  // 切换到一个干净的空白新建草稿页；真正发送首条消息时才在后端落库，避免侧边栏出现一排空白“新会话”
  reset(targetCwd);
  await restoreDraftScope('draft:new');
  focusIfDesktop($('input'));
}

function reset(targetCwd) {
  desktopSessionStream.close();
  clearStreamTimers();
  S.es = null;
  S.sseConnected = false;
  S.lastSseMsgAt = 0;
  S.lastServerEventSeq = 0;
  S.lastServerEventCount = 0;
  S.lastServerEventDigest = '';
  S.sid = null;
  notifyActiveSessionChanged('');
  try { localStorage.removeItem(ACTIVE_SID_KEY); } catch { /* ignore */ }
  S.draftCwd = targetCwd || S.draftCwd || S.serverSettings?.cwd || '';
  applyWorkspacePrefToComposer(S.draftCwd);
  S.tools.clear();
  S.ai = null;
  S.lastAiEl = null;
  S.thought = null;
  clearLiveStatus();
  clearAskDock();
  resetSubagentsState();
  if (typeof resetBrowserLiveSessionState === 'function') {
    resetBrowserLiveSessionState({ stopServer: true, closeBrowserTab: true });
  }
  clearMascotFall();
  hiddenComposerScopes.delete('__new__');
  syncComposerHiddenState();
  setBusy(false);
  setCtxUsage(null);
  S.currentWorktree = null;
  if (typeof updateWorktreeChip === 'function') updateWorktreeChip(null);
  S.queue = [];
  S.queuePaused = false;
  S.waitingOn = { runningSubagents: 0, subagentTitles: [], bgTasks: [] };
  S.steps = [];
  S.stepsExpanded = false;
  S.pendingQuote = null;
  S.goal = null;
  S.workMode = null;
  if (typeof modeKeyNorm === 'function' && modeKeyNorm(S.modeId) === 'plan' && !S.serverSettings?.defaultPlanMode) {
    const fallbackPerm = (S.modes || []).find((x) => x.id === (S.serverSettings?.defaultPermissionMode || S._prePlanModeId || DEF.permissionModeId) && modeKeyNorm(x.id) !== 'plan')
      || (S.modes || []).find((x) => modeKeyNorm(x.id) !== 'plan');
    if (fallbackPerm) {
      S.modeId = fallbackPerm.id;
      S._prePlanModeId = fallbackPerm.id;
    }
  }
  if (typeof closeSessionSearch === 'function') closeSessionSearch({ resetQuery: true });
  renderStepsDock();
  if (typeof renderQuoteDock === 'function') renderQuoteDock();
  if (typeof renderWorkModeRow === 'function') renderWorkModeRow();
  if (typeof paintMode === 'function') paintMode();
  isRestoringDraft = true;
  try {
    S.pendingImages = [];
    S.pendingFiles = [];
    if ($('input')) {
      $('input').value = '';
      $('input').style.height = 'auto';
    }
    renderAttChips();
  } finally {
    isRestoringDraft = false;
  }
  S.metricTurns = [];
  S.compactionStats = { count: 0, auto: 0, manual: 0, last: null };
  S.turnOutline = [];
  S._jumpingOutline = false;
  S._historyExpanded = false;
  clearHistoryAutoCollapseTimer();
  S.historyOffset = 0;
  S.omittedUserTurns = 0;
  S.serverMetricTurnsLoaded = false;
  clearLiveTurnMetric();
  closeUsagePopover();
  window.AgyReview?.clearLocal?.();
  renderStatsLine();
  renderQueueBar();
  renderGoalBar();
  $('thread').innerHTML = '';
  showThread(false);
  updateTurnOutline();
  setWsName('新会话', S.draftCwd);
  setStatus('就绪');
  document.querySelectorAll('.session, .pin-card').forEach((n) => n.classList.remove('on'));
}

function hasRunningBgSubagents() {
  for (const x of S.subagents.values()) {
    if (x && x.background && x.status === 'running') return true;
  }
  return false;
}

async function syncActiveSessionSnapshot(id) {
  if (!id || S.sid !== id || S._syncingSnapshot || S._reverting || S._sending) return;
  S._syncingSnapshot = true;
  try {
    const expanded = Boolean(S._historyExpanded);
    const tailQuery = expanded
      ? `tail=${Math.max(1, Number(S.lastServerEventCount || 0) - Number(S.historyOffset || 0) + 50)}`
      : `tailTurns=${DEFAULT_RECENT_TURNS}`;
    const detail = await api(`/api/session/${id}?${tailQuery}`);
    if (S.sid !== id || S._reverting || S._sending) return;
    const ses = detail.session || {};
    if (typeof setCtxCompacting === 'function' && ses.compacting !== undefined) {
      setCtxCompacting(Boolean(ses.compacting));
    }
    // Reconcile the model even when no chat events were missed. Otherwise a
    // restart-time catalog refresh can leave the open session on the default.
    const curBase = String(S.base || '');
    const sesModelStr = String(ses.model || '');
    const thoughtSame = String(ses.thought || '') === String(S.effort || '');
    // 后端原生模型存基础 ID（如 gemini-4-neon），前端 S.modelId 带档位后缀（gemini-4-neon-high），
    // 基础 ID 与档位已一致时视为同一选择，避免每次快照同步都重写选择器；本地切换模型请求进行中不覆盖。
    const sameModelChoice = Boolean(sesModelStr && (sesModelStr === S.modelId || (curBase && sesModelStr === curBase))) && thoughtSame;
    if (ses.model && !S._modelSyncInFlight && !sameModelChoice) {
      syncModelFromId(ses.model, ses.thought);
    }
    const evList = Array.isArray(detail.events) ? detail.events : [];
    const serverSeq = Number(ses.eventSeq || 0);
    const localSeq = Number(S.lastServerEventSeq || 0);
    const serverEvCount = Number(detail.totalEvents ?? evList.length);
    const localEvCount = Number(S.lastServerEventCount || 0);
    const serverDigest = String(ses.eventDigest || '');
    const localDigest = String(S.lastServerEventDigest || '');
    const domUserCount = $('thread')?.querySelectorAll('.u-turn').length || 0;
    const effectiveDomUsers = domUserCount + Number(S.omittedUserTurns || 0);
    const serverUserCount = Number(detail.totalUserTurns ?? evList.filter((e) => e?.t === 'user').length);
    const hasUnrenderedAskOrPerm = Boolean(
      (detail.pendingAskIds || []).some((aid) => !askQueue.some((q) => q.askId === aid))
      || (detail.pendingPermIds || []).some((pid) => !document.querySelector(`.perm[data-perm-id="${CSS.escape(String(pid))}"]`)),
    );
    const hasSubagentDrift = Array.isArray(detail.subagents) && detail.subagents.some((sub) => {
      if (!sub?.id) return false;
      const cur = S.subagents.get(sub.id);
      return !cur || cur.status !== sub.status || String(cur.resultText || '').length !== String(sub.resultText || '').length;
    });
    const isBusyNow = Boolean(ses.turnBusy ?? ses.busy);
    const seqAuthoritative = serverSeq > 0 && localSeq > 0;
    const missedEvents = Boolean(
      (serverSeq > 0 && serverSeq > localSeq)
      || (serverUserCount > effectiveDomUsers)
      || (!seqAuthoritative && serverEvCount > localEvCount)
      || (serverDigest && localDigest && serverDigest !== localDigest && !S.sseConnected && (!seqAuthoritative || serverSeq !== localSeq))
      || (!isBusyNow && S.busy && evList.length > 0),
    );
    // If reconnect/heartbeat/poll detected ANY missed server events (or new perm/ask/subagent updates), seamlessly re-render thread without losing draft
    if (hasUnrenderedAskOrPerm || missedEvents) {
      const sc = $('scroll');
      const nearBottom = !sc || sc._pinBottom === true || (sc.scrollHeight - sc.scrollTop - sc.clientHeight) < 24;
      const savedScrollTop = sc ? sc.scrollTop : 0;
      const savedReadingPos = (!nearBottom && sc && typeof captureThreadReadingPosition === 'function')
        ? captureThreadReadingPosition(sc)
        : null;
      const preserveTail = S._historyExpanded ? Math.max(1, serverEvCount - Number(S.historyOffset || 0)) : null;
      await openSession(id, ses.title || S.currentTitle, false, false, {
        preserveDraft: true,
        preserveScroll: !nearBottom,
        savedScrollTop,
        savedReadingPos,
        ...(preserveTail !== null ? { tailLimit: preserveTail, preserveHistoryExpanded: true } : { tailTurns: DEFAULT_RECENT_TURNS }),
        reuseStreamIfOpen: Boolean(S.es && S.es.readyState === EventSource.OPEN && S.sseConnected),
      });
      return;
    }
    reconcileAskDock(evList, { pendingAsks: detail.pendingAsks, pendingPlanApprovals: detail.pendingPlanApprovals });
    if (Array.isArray(detail.reviewAnnotations)) {
      window.AgyReview?.setSessionState?.(id, detail.reviewAnnotations, detail.reviewSummary || '');
    }
    if (serverSeq > localSeq) S.lastServerEventSeq = serverSeq;
    S.lastServerEventCount = serverEvCount;
    if (serverDigest) S.lastServerEventDigest = serverDigest;
    if (Array.isArray(detail.subagents)) {
      for (const sub of detail.subagents) {
        if (sub?.id) {
          upsertSubagentRecord(sub);
          if (hasSubagentDrift) updateSubagentCard(sub);
        }
      }
      renderBgAgentsBar();
    }
    S.queue = Array.isArray(detail.queue) ? detail.queue : [];
    S.queuePaused = Boolean(detail.queuePaused);
    if (detail.waitingOn) S.waitingOn = detail.waitingOn;
    if (Array.isArray(detail.steps)) S.steps = detail.steps;
    renderQueueBar();
    renderStepsDock();
    S.goal = detail.goal || ses.goal || null;
    renderGoalBar();
    if (Array.isArray(detail.turnOutline)) {
      S.turnOutline = detail.turnOutline.slice();
      updateTurnOutline();
    }
    if (Array.isArray(detail.metricTurns)) {
      S.metricTurns = detail.metricTurns.slice();
      S.serverMetricTurnsLoaded = true;
      renderStatsLine();
    }
    const stopHold = isLocalStopHeld(id);
    const { keepBgBusy, heldSubCnt } = stopHold ? localStopHeldState() : { keepBgBusy: false, heldSubCnt: 0 };
    const effectiveBusy = stopHold ? false : isBusyNow;
    setBusy(effectiveBusy);
    syncSidebarSessionStatus(id, {
      busy: stopHold ? keepBgBusy : Boolean(ses.busy),
      runningSubagents: stopHold ? heldSubCnt : Number(ses.runningSubagents || 0),
      awaitingKind: stopHold ? null : (ses.awaitingKind || null),
    });
    if (effectiveBusy) {
      if (detail.livePhase?.phase) setLiveStatusPhase(detail.livePhase.phase, detail.livePhase.detail || '', detail.livePhase.startedAt);
      else startLiveStatus('waiting');
    }
    else if (hasRunningBgSubagents()) setLiveStatusPhase('bg_subagent');
    else if (liveStatusEl && !liveStatusEl.classList.contains('idle')) finishLiveStatusIdle();
  } catch { /* ignore */ }
  finally { S._syncingSnapshot = false; }
}

const desktopSessionStream = window.AgyCore.streams.createSessionStream({
  staleNoticeDelayMs: 5000,
  getSinceSeq: () => Number(S.lastServerEventSeq || 0),
  onOpen({ id }) {
    if (S.sid !== id) return;
    S.es = desktopSessionStream.getEventSource();
    S.sseConnected = true;
    S.lastSseMsgAt = performance.now();
    if (degradedSnapshotTimer) { clearTimeout(degradedSnapshotTimer); degradedSnapshotTimer = 0; }
    armSessionSseWatchdog(id);
    setStatus(S.busy ? '运行中…' : '已连接');
  },
  onEvent(ev, id) {
    if (S.sid !== id) return;
    S.es = desktopSessionStream.getEventSource();
    S.sseConnected = true;
    S.lastSseMsgAt = performance.now();
    if (degradedSnapshotTimer) { clearTimeout(degradedSnapshotTimer); degradedSnapshotTimer = 0; }
    armSessionSseWatchdog(id);
    if (Array.isArray(S._reuseReplayBuf)) {
      S._reuseReplayBuf.push(ev);
      return;
    }
    onEvent(ev, false);
  },
  onError(id) {
    if (S.sid !== id) return;
    S.sseConnected = false;
    armDegradedSnapshotTimer(id);
  },
  onNeedSnapshotSync(id) {
    if (S.sid === id) syncActiveSessionSnapshot(id).catch(() => {});
  },
  onDisconnectedStale(id) {
    if (S.sid === id && !desktopSessionStream.isConnected()) {
      S.sseConnected = false;
      armDegradedSnapshotTimer(id);
      setStatus('连接波动，正在自动重连并同步进度…', true);
    }
  },
});

function clearStreamTimers() {
  clearSessionSseWatchdogs();
  desktopSessionStream.clearTimers();
  if (S.sseReconnectTimer) { clearTimeout(S.sseReconnectTimer); S.sseReconnectTimer = null; }
  if (S.sseDisconnectToastTimer) { clearTimeout(S.sseDisconnectToastTimer); S.sseDisconnectToastTimer = null; }
}

function connectStream(id, opts = {}) {
  const p = desktopSessionStream.connect(id, opts);
  S.es = desktopSessionStream.getEventSource();
  S.sseConnected = desktopSessionStream.isConnected();
  S.lastSseMsgAt = desktopSessionStream.getLastMsgAt();
  if (id && S.sid === id) armSessionSseWatchdog(id);
  return p;
}

let sessionGhostTimer = 0;
let sessionEnterAnimTimer = 0;

function clearSessionLeaveGhost() {
  if (sessionGhostTimer) { clearTimeout(sessionGhostTimer); sessionGhostTimer = 0; }
  document.getElementById('sessionLeaveGhost')?.remove();
}

function clearSessionEnterAnim() {
  if (sessionEnterAnimTimer) { clearTimeout(sessionEnterAnimTimer); sessionEnterAnimTimer = 0; }
  $('thread')?.classList.remove('is-switch-waiting', 'is-switching', 'is-switching-up', 'is-switching-down');
  $('welcome')?.classList.remove('is-switch-waiting', 'is-switching', 'is-switching-up', 'is-switching-down');
}

function inferSidebarSwitchDir(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return null;
  const rows = [...document.querySelectorAll('#sessions .pin-card[data-id], #sessions .session[data-id]')];
  if (rows.length) {
    const fromIdx = rows.findIndex((n) => n.dataset.id === fromId);
    const toIdx = rows.findIndex((n) => n.dataset.id === toId);
    if (fromIdx !== -1 && toIdx !== -1 && fromIdx !== toIdx) {
      return toIdx > fromIdx ? 'down' : 'up';
    }
  }
  const pinned = getPinnedSessions();
  const pFrom = pinned.findIndex((x) => x.id === fromId);
  const pTo = pinned.findIndex((x) => x.id === toId);
  if (pFrom !== -1 && pTo !== -1 && pFrom !== pTo) {
    return pTo > pFrom ? 'down' : 'up';
  }
  return null;
}

function captureSessionLeaveGhost(switchDir) {
  clearSessionLeaveGhost();
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const col = $('chatCol');
  const sc = $('scroll');
  if (!col || !sc) return;
  const wasEmpty = col.classList.contains('is-empty');
  const th = $('thread');
  const wel = $('welcome');
  const source = wasEmpty ? wel : th;
  if (!source || source.classList.contains('hide')) return;
  if (!wasEmpty && !source.children.length) return;

  const colRect = col.getBoundingClientRect();
  const targetRect = (wasEmpty ? source : sc).getBoundingClientRect();
  if (targetRect.width <= 0 || targetRect.height <= 0) return;

  const ghost = document.createElement('div');
  ghost.id = 'sessionLeaveGhost';
  ghost.className = 'session-leave-ghost' + (wasEmpty ? ' is-empty-ghost' : '');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.style.top = `${Math.max(0, targetRect.top - colRect.top)}px`;
  ghost.style.height = `${targetRect.height}px`;

  const viewport = document.createElement('div');
  viewport.className = 'slg-viewport';
  const clone = source.cloneNode(true);
  clone.removeAttribute('id');
  clone.classList.remove('is-switching', 'is-switching-up', 'is-switching-down', 'is-switch-waiting');
  clone.querySelectorAll('[id]').forEach((elNode) => elNode.removeAttribute('id'));
  if (!wasEmpty) {
    clone.style.transform = `translate3d(0, ${-Math.round(sc.scrollTop || 0)}px, 0)`;
  }
  viewport.appendChild(clone);
  ghost.appendChild(viewport);
  col.appendChild(ghost);

  void ghost.offsetWidth;
  const leaveCls = switchDir === 'down'
    ? 'is-leaving-up'
    : (switchDir === 'up' ? 'is-leaving-down' : 'is-leaving');
  ghost.classList.add(leaveCls);

  const done = () => {
    if (ghost.isConnected) ghost.remove();
    if (sessionGhostTimer) { clearTimeout(sessionGhostTimer); sessionGhostTimer = 0; }
  };
  ghost.addEventListener('animationend', done, { once: true });
  sessionGhostTimer = setTimeout(done, 320);
}

function triggerSessionEnterAnim(targetEl, switchDir) {
  clearSessionEnterAnim();
  if (!targetEl) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const cls = switchDir === 'up'
    ? 'is-switching-up'
    : (switchDir === 'down' ? 'is-switching-down' : 'is-switching');
  void targetEl.offsetWidth;
  targetEl.classList.add(cls);
  const cleanup = () => {
    targetEl.classList.remove(cls);
    if (sessionEnterAnimTimer) { clearTimeout(sessionEnterAnimTimer); sessionEnterAnimTimer = 0; }
  };
  targetEl.addEventListener('animationend', cleanup, { once: true });
  sessionEnterAnimTimer = setTimeout(cleanup, 360);
}

async function openSession(id, title, skipHistory, keepThread, opts = {}) {
  const prevSid = S.sid;
  const isSameSession = prevSid === id;
  const preserveDraft = Boolean(opts?.preserveDraft);
  const reuseStreamIfOpen = Boolean(opts?.reuseStreamIfOpen && isSameSession && S.es && S.es.readyState === EventSource.OPEN);
  const switchAnimDir = !isSameSession && !keepThread
    ? (opts?.switchDir || inferSidebarSwitchDir(prevSid, id))
    : null;
  const myGen = (S._openGen = (S._openGen || 0) + 1);
  if (!keepThread && S.sid && S.sid !== id) {
    window.AgyBtw?.onSessionSwitch?.();
    saveDraftNow(currentDraftScope());
    collapseToRecentTwoTurns({ auto: false, silent: true });
    S._historyExpanded = false;
    clearHistoryAutoCollapseTimer();
    try {
      fetch(`/api/session/${encodeURIComponent(S.sid)}/collapse`, { method: 'POST', keepalive: true }).catch(() => {});
    } catch { /* ignore */ }
  }
  if (!reuseStreamIfOpen) {
    desktopSessionStream.close();
    clearStreamTimers();
    S.es = null;
    S.sseConnected = false;
  }
  if (typeof closeSessionSearch === 'function') {
    if (!isSameSession) closeSessionSearch({ resetQuery: true });
    else if (!keepThread) clearSessionSearchMarks();
  }
  S.sid = id;
  notifyActiveSessionChanged(id);
  if (!isSameSession && typeof resetCtxCompactUiForSessionSwitch === 'function') resetCtxCompactUiForSessionSwitch();
  else if (!isSameSession && typeof setCtxCompacting === 'function') setCtxCompacting(false);
  // 切换会话时彻底清理上一个会话的浏览器实时画面与通道，防止串台
  if (!isSameSession && typeof resetBrowserLiveSessionState === 'function') {
    resetBrowserLiveSessionState({ stopServer: true, closeBrowserTab: true });
  } else if (isSameSession && typeof browserLiveState !== 'undefined' && browserLiveState.es) {
    ensureBrowserLiveStream(true);
  }
  if (skipHistory) {
    S.lastServerEventSeq = 0;
    S.lastServerEventCount = 0;
    S.lastServerEventDigest = '';
    S.historyOffset = 0;
    S.omittedUserTurns = 0;
    S.turnOutline = [];
  }
  try { localStorage.setItem(ACTIVE_SID_KEY, id); } catch { /* ignore */ }
  S.tools.clear();
  S.ai = null;
  S.lastAiEl = null;
  cancelActiveThoughtTimer();
  S.thought = null;
  const deferThreadClear = Boolean(isSameSession && !keepThread && !skipHistory);
  if (!keepThread) {
    clearLiveStatus();
    // Keep the live question card mounted during same-session background refreshes.
    // Clearing it here caused a visible flash and discarded an in-progress selection.
    if (!isSameSession) {
      clearAskDock();
      S.stepsExpanded = false;
    }
    resetSubagentsState();
    S.browserOps = [];
      clearMascotFall();
    syncComposerHiddenState();
    // Do NOT wipe sidebar spinner before backend snapshot responds; only reset local turn flag
    S.busy = false;
    S.lastLiveEventAt = 0;
    if ($('stop')) $('stop').hidden = true;
    if ($('send')) $('send').hidden = false;
    syncSendReady();
    setCtxUsage(null);
    if (!preserveDraft) {
      isRestoringDraft = true;
      try {
        S.pendingImages = [];
        S.pendingFiles = [];
        if (!isSameSession) {
          S.workMode = null;
          if (typeof renderWorkModeRow === 'function') renderWorkModeRow();
        }
        if ($('input')) {
          $('input').value = '';
          $('input').style.height = 'auto';
        }
        renderAttChips();
      } finally {
        isRestoringDraft = false;
      }
    }
    if (!deferThreadClear) {
      if (!isSameSession && !skipHistory) {
        captureSessionLeaveGhost(switchAnimDir);
      }
      clearSessionEnterAnim();
      $('thread').innerHTML = '';
      if (!isSameSession && !skipHistory) {
        $('thread').classList.add('is-switch-waiting');
        $('welcome')?.classList.add('is-switch-waiting');
      }
      updateTurnOutline();
      if ($('scroll')) {
        const sc = $('scroll');
        initElPinBottom(sc);
        sc._programmaticScrollAt = performance.now();
        sc._pinBottom = true;
        sc.scrollTop = 0;
        sc._lastScrollTop = 0;
        sc._lastScrollHeight = sc.scrollHeight;
      }
    }
  }
  if (skipHistory || !$('chatCol')?.classList.contains('is-empty')) {
    showThread(true);
  }
  setWsName(title || '新会话');
  setStatus('连接中…');
  document.querySelectorAll('.session, .pin-card').forEach((n) => n.classList.toggle('on', n.dataset.id === id));
  const curSessions = getSessionsList();
  const curRow = curSessions.find((x) => x.id === id);
  S.metricTurns = [];
  S.compactionStats = { count: 0, auto: 0, manual: 0, last: null };
  S.turnOutline = [];
  S._jumpingOutline = false;
  if (!isSameSession || !opts?.preserveHistoryExpanded) {
    clearHistoryAutoCollapseTimer();
    S._historyExpanded = false;
  }
  S.serverMetricTurnsLoaded = Boolean(skipHistory);
  clearLiveTurnMetric();
  renderStatsLine();
  if (curRow && curRow.unread) {
    curRow.unread = false;
    sessionsListStore.notify();
    renderSessions(curSessions);
    api('/api/session/' + id + '/unread', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unread: false }),
    }).catch(() => {});
  }

  if (!skipHistory) {
    S._reuseReplayBuf = reuseStreamIfOpen ? [] : null;
    try {
      const reqTurns = Number(opts?.tailTurns ?? DEFAULT_RECENT_TURNS);
      const reqQuery = opts?.tailLimit != null
        ? `tail=${Number(opts.tailLimit)}`
        : `tailTurns=${reqTurns}`;
      let detail = null;
      if (
        opts?.tailLimit == null
        && reqTurns === 4
        && window.__agyEarlyFetch?.session
        && window.__agyEarlyFetch.sessionId === id
      ) {
        const earlySes = window.__agyEarlyFetch.session;
        window.__agyEarlyFetch.session = null;
        window.__agyEarlyFetch.sessionId = '';
        try { detail = await earlySes; } catch { detail = null; }
        if (detail?.__notFound) {
          const e = new Error('会话不存在');
          e.status = 404;
          throw e;
        }
      }
      if (!detail) detail = await api(`/api/session/${id}?${reqQuery}`);
      if (S.sid !== id || S._openGen !== myGen || S._reverting) return;
      const ses = detail.session || {};
      if (typeof setCtxCompacting === 'function' && ses.compacting !== undefined) {
        setCtxCompacting(Boolean(ses.compacting));
      }
      if (ses.compactionStats && typeof ses.compactionStats === 'object') {
        S.compactionStats = ses.compactionStats;
      } else if (ses.compactionCount != null) {
        S.compactionStats = { count: Math.max(0, Number(ses.compactionCount) || 0), auto: 0, manual: 0, last: null };
      }
      renderStatsLine();
      const evList = detail.events || [];
      S.lastServerEventSeq = Number(ses.eventSeq || 0);
      S.lastServerEventCount = Number(detail.totalEvents ?? evList.length);
      S.lastServerEventDigest = String(ses.eventDigest || '');
      S.historyOffset = Number(detail.eventsOffset || 0);
      S.omittedUserTurns = Number(detail.omittedUserTurns || 0);
      S.turnOutline = Array.isArray(detail.turnOutline) ? detail.turnOutline.slice() : [];
      if (Array.isArray(detail.metricTurns)) {
        S.metricTurns = detail.metricTurns.slice();
        S.serverMetricTurnsLoaded = true;
        renderStatsLine();
      }
      S.queue = Array.isArray(detail.queue) ? detail.queue : [];
      S.queuePaused = Boolean(detail.queuePaused);
      S.waitingOn = detail.waitingOn || { runningSubagents: 0, subagentTitles: [], bgTasks: [] };
      S.steps = Array.isArray(detail.steps) ? detail.steps : [];
      S.goal = detail.goal || ses.goal || null;
      S.pendingPermIds = new Set(Array.isArray(detail.pendingPermIds) ? detail.pendingPermIds : []);
      renderQueueBar();
      renderStepsDock();
      renderGoalBar();
      paintPickers();
      if (ses.title || ses.cwd) setWsName(ses.title || title || '新会话', ses.worktree?.originCwd || ses.cwd);
      S.currentWorktree = ses.worktree || null;
      if (typeof updateWorktreeChip === 'function') updateWorktreeChip(S.currentWorktree);
      if (ses.model) syncModelFromId(ses.model, ses.thought);
      if (ses.mode) { S.modeId = ses.mode; paintMode(); }
      if (Array.isArray(detail.subagents)) {
        for (const sub of detail.subagents) {
          if (sub?.id) {
            S.subagents.set(sub.id, sub);
            if (Array.isArray(sub.events)) {
              for (const sev of sub.events) {
                if (sev?.t === 'tool' || sev?.t === 'tool_update') {
                  trackBrowserToolEvent(sev, true, sub.id);
                }
              }
            }
          }
        }
      }
      const frag = document.createDocumentFragment();
      const isTurnBusy = Boolean(ses.turnBusy ?? ses.busy);
      S._replaying = true;
      S._replayHost = frag;
      S._replayLastTs = 0;
      try {
        for (let i = 0; i < evList.length; i++) {
          let ev = evList[i];
          if (ev?.t === 'thought' && !ev.durationMs && ev.ts && evList[i + 1]?.ts && evList[i + 1]?.t !== 'user') {
            const d = Number(evList[i + 1].ts) - Number(ev.ts);
            if (d > 0 && d < 120000) ev = { ...ev, durationMs: d };
          }
          onEvent(ev, true);
        }
        if (deferThreadClear) $('thread').innerHTML = '';
        $('thread').appendChild(frag);
      } finally {
        S._replayHost = null;
        S._replaying = false;
        S._replayLastTs = 0;
      }
      if (ses.compactionStats && typeof ses.compactionStats === 'object') S.compactionStats = ses.compactionStats;
      renderStatsLine();
      if (detail.hasMoreHistory && S.historyOffset > 0) {
        renderHistoryMoreBar(id, myGen);
      }
      const hasVisibleThread = evList.length > 0 || S.historyOffset > 0;
      showThread(hasVisibleThread);
      reconcileAskDock(evList, { pendingAsks: detail.pendingAsks, pendingPlanApprovals: detail.pendingPlanApprovals });
      window.AgyReview?.setSessionState?.(id, detail.reviewAnnotations || [], detail.reviewSummary || '');
      if (Array.isArray(S._reuseReplayBuf)) {
        const buf = S._reuseReplayBuf;
        S._reuseReplayBuf = null;
        const baseSeq = Number(ses.eventSeq || 0);
        let maxBufferedSeq = baseSeq;
        const toReplay = [];
        for (const bev of buf) {
          const bseq = Number(bev?._seq);
          if (Number.isFinite(bseq) && bseq > 0) {
            if (bseq > maxBufferedSeq) maxBufferedSeq = bseq;
            if (bseq > baseSeq) toReplay.push(bev);
          } else {
            toReplay.push(bev);
          }
        }
        S.lastServerEventSeq = Math.max(baseSeq, Number(S.lastServerEventSeq || 0));
        for (const bev of toReplay) onEvent(bev, false);
        S.lastServerEventSeq = Math.max(S.lastServerEventSeq, maxBufferedSeq);
      }
      setBusy(isTurnBusy);
      if (isTurnBusy) {
        beginLiveTurnMetric();
        let lastUserIdx = -1;
        for (let i = evList.length - 1; i >= 0; i--) {
          if (evList[i]?.t === 'user') { lastUserIdx = i; break; }
        }
        if (lastUserIdx >= 0) {
          for (let i = lastUserIdx + 1; i < evList.length; i++) {
            const cev = evList[i];
            if (cev?.t === 'step_meta' && cev.meta) recordLiveStepMeta(cev.meta);
          }
        }
      }
      if (!S.serverMetricTurnsLoaded && detail.hasMoreHistory && S.historyOffset > 0) {
        backfillSessionMetricTurns(id, myGen, S.historyOffset).catch(() => {});
      }
      if (Number(ses.lastCtxUsed || 0) > 0 && (!S.ctxUsage || S.ctxUsage.used !== Number(ses.lastCtxUsed))) {
        setCtxUsage({ used: Number(ses.lastCtxUsed), size: resolveModelMaxContext(S.modelId) });
      }
      syncSidebarSessionStatus(id, {
        busy: Boolean(ses.busy),
        runningSubagents: Number(ses.runningSubagents || 0),
        awaitingKind: ses.awaitingKind || null,
      });
      if (!isTurnBusy && S.lastAiEl && !S.lastAiEl.querySelector('.a-msg-ft')) {
        const doneEv = S.lastDoneEv || detail.lastDoneEv || [...evList].reverse().find((e) => e?.t === 'done');
        if (doneEv) attachMeta(doneEv);
      }
      if (isTurnBusy) {
        if (detail.livePhase?.phase) setLiveStatusPhase(detail.livePhase.phase, detail.livePhase.detail || '', detail.livePhase.startedAt);
        else startLiveStatus('waiting');
      }
      else if (hasRunningBgSubagents()) setLiveStatusPhase('bg_subagent');
      else if (evList.some((e) => e?.t === 'chunk' || e?.t === 'done' || e?.t === 'tool' || e?.t === 'thought')) {
        clearLiveStatus();
      }
      if (evList.some((e) => e?.t === 'steps') || Array.isArray(detail.steps)) {
        if (Array.isArray(detail.steps)) S.steps = detail.steps;
        renderStepsDock();
      }
      renderBgAgentsBar();
      if (!isSameSession && typeof isBrowserTaskActive === 'function' && isBrowserTaskActive()) {
        if (typeof autoOpenBrowserRightPanel === 'function') autoOpenBrowserRightPanel();
      }
      if (opts?.preserveScroll && $('scroll')) {
        const sc = $('scroll');
        if (typeof restoreThreadReadingPosition === 'function') {
          restoreThreadReadingPosition(sc, opts.savedReadingPos, opts.savedScrollTop);
        } else {
          initElPinBottom(sc);
          sc._programmaticScrollAt = performance.now();
          sc._pinBottom = false;
          sc.scrollTop = Number(opts.savedScrollTop || 0);
          sc._lastScrollTop = sc.scrollTop;
          sc._lastScrollHeight = sc.scrollHeight;
          sc._lastClientHeight = sc.clientHeight;
        }
      } else if ($('scroll')) {
        const sc = $('scroll');
        // Pin to bottom immediately after appending history, then re-pin on frame & image settle.
        sc._openPinSeq = (sc._openPinSeq || 0) + 1;
        const pinSeq = sc._openPinSeq;
        scrollBottom(true);
        requestAnimationFrame(() => {
          if (S.sid === id && S._openGen === myGen && sc._openPinSeq === pinSeq && sc._pinBottom !== false) {
            scrollBottom(true);
          }
        });
        const imgs = $('thread')?.querySelectorAll?.('img');
        if (imgs?.length) {
          for (const img of imgs) {
            if (img.complete) continue;
            img.addEventListener('load', () => {
              if (S.sid === id && S._openGen === myGen && sc._openPinSeq === pinSeq && sc._pinBottom !== false) {
                scrollBottom(false);
              }
            }, { once: true });
          }
        }
      }
      updateTurnOutline();
      queueHistoryThinkTranslations();
      if (($('thread')?.querySelectorAll('.u-turn:not(.is-hidden-sys)').length || 0) > DEFAULT_RECENT_TURNS) {
        touchHistoryInteraction(true);
      }
      if (!keepThread && !deferThreadClear && !isSameSession) {
        const enterTarget = (evList.length > 0 || S.historyOffset > 0) ? $('thread') : $('welcome');
        triggerSessionEnterAnim(enterTarget, switchAnimDir);
      } else {
        clearSessionEnterAnim();
      }
    } catch (err) {
      clearSessionEnterAnim();
      const isMissing = Number(err?.status) === 404 || /会话不存在|session not found/i.test(String(err?.message || ''));
      if (isMissing) {
        try {
          if (localStorage.getItem(ACTIVE_SID_KEY) === id) localStorage.removeItem(ACTIVE_SID_KEY);
        } catch { /* ignore */ }
        if (opts?.silentNotFound) {
          if (S.sid === id) reset();
          return false;
        }
        setStatus(err.message, true);
        return false;
      }
      setStatus(err.message, true);
    } finally {
      S._reuseReplayBuf = null;
    }
  }

  if (S.sid !== id || S._openGen !== myGen) return;
  if (!reuseStreamIfOpen) await connectStream(id).catch(() => {});
  if (!keepThread && !preserveDraft && S.sid === id && S._openGen === myGen) {
    await restoreDraftScope(`s:${id}`);
    if (!opts?.preserveScroll && $('scroll')?._pinBottom !== false) {
      requestAnimationFrame(() => {
        if (S.sid === id && S._openGen === myGen && $('scroll')?._pinBottom !== false) {
          scrollBottom(true);
        }
      });
    }
  }
  if (window.__agyBootSettled && S.sid === id && S._openGen === myGen && typeof scheduleGeminiBackgroundPreload === 'function') {
    scheduleGeminiBackgroundPreload(2500);
  }
}

function getPinnedSessions() {
  return getSessionsList().filter((s) => s.pinned);
}

let pinnedSwitchToastTimer = null;
function showPinnedSwitchBanner(target, index1, total, dir) {
  let pill = $('pinnedSwitchPill');
  if (!pill) {
    pill = document.createElement('div');
    pill.id = 'pinnedSwitchPill';
    pill.className = 'pinned-switch-pill';
    const host = $('chatCol') || document.body;
    host.appendChild(pill);
  }
  const arrow = dir === 'up' ? '↑' : (dir === 'down' ? '↓' : '●');
  const title = target?.title || '新会话';
  pill.innerHTML = `<span class="psp-dir">${arrow}</span><span class="psp-idx">${index1}/${total}</span><span class="psp-title">${esc(title)}</span>`;
  pill.classList.add('is-show');
  if (pinnedSwitchToastTimer) clearTimeout(pinnedSwitchToastTimer);
  pinnedSwitchToastTimer = setTimeout(() => {
    pill.classList.remove('is-show');
  }, 1350);
}

function getAdjacentPinnedSession(step) {
  const pinned = getPinnedSessions();
  if (!pinned.length) return { error: '暂无置顶会话', pinned, curIdx: -1, targetIdx: -1, target: null };
  const curIdx = pinned.findIndex((x) => x.id === S.sid);
  let targetIdx;
  if (curIdx === -1) {
    targetIdx = step > 0 ? 0 : pinned.length - 1;
  } else {
    targetIdx = curIdx + step;
    if (targetIdx < 0) return { error: '已是第一个置顶会话', pinned, curIdx, targetIdx: -1, target: null };
    if (targetIdx >= pinned.length) return { error: '已是最后一个置顶会话', pinned, curIdx, targetIdx: -1, target: null };
  }
  return { error: null, pinned, curIdx, targetIdx, target: pinned[targetIdx] };
}

function switchPinnedSession(step) {
  const dir = step > 0 ? 'down' : 'up';
  const res = getAdjacentPinnedSession(step);
  if (!res.target) {
    toast(res.error || '暂无可切换的置顶会话');
    return false;
  }
  showPinnedSwitchBanner(res.target, res.targetIdx + 1, res.pinned.length, dir);
  openSession(res.target.id, res.target.title || '新会话', false, false, { switchDir: dir });
  return true;
}

export {
  isLocalStopHeld,
  localStopHeldState,
  markLocalTurnStopped,
  applySessionsListSnapshot,
  refreshSessions,
  connectSessionsStream,
  isSessionWorking,
  syncSendReady,
  setStatus,
  syncSidebarSessionStatus,
  setBusy,
  createBackendSession,
  healConnectionsOnWake,
  newSession,
  reset,
  hasRunningBgSubagents,
  syncActiveSessionSnapshot,
  clearStreamTimers,
  connectStream,
  openSession,
  getPinnedSessions,
  switchPinnedSession,
};
