import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getHarnessProfile } from './harness.mjs';
import { analyzeTurnToolEvents } from './turn-checkpoint.mjs';
import { reportedInputTokens } from './token-ledger.mjs';
import { detectKernelCompactionEvent } from './acp-events.mjs';
import { detectPhantomAskCardClaim } from './session-ask.mjs';
import { isInsideRootPath } from './routes-fs-attachments.mjs';
import { buildGoalContinuePrompt, hasPendingInteractiveCard } from './acp-turn-helpers.mjs';

export function createTurnFinalizeHelpers({
  DATA_DIR = '',
  UPLOADS_DIR,
  log,
  resolveModelMaxContext,
  scheduleSaveSessions,
  emitTo,
  emitSession,
  publicQueue,
  notifySessionsListChanged,
  getSessionAwaitingKind,
  reportedGenerationTokens,
  resetTurnMetrics,
  clearUnsolicitedBusy,
  scheduleUnsolicitedSettle,
  countRunningSubagents,
  submitPlanApprovalInSession,
  stopSubagent,
  turnCheckpoint,
  evictAgents,
  maybeRecycleStaleKimiAgent,
  updateGoalAfterTurn,
  maybeDrainSessionQueue,
  launchSessionTurn,
}) {
  function abortActiveTurn(s, mode = 'user') {
    s._turnCancelMode = mode;
    if (mode === 'user' || mode === 'revert') {
      s._lastTurnCancelAt = Date.now();
    }
    clearUnsolicitedBusy(s);
    if (mode === 'user' || mode === 'revert') {
      s._turnPendingNativeBg = false;
      s._turnPendingSchedule = null;
      if (s.bgTasks instanceof Map) {
        for (const [id, task] of [...s.bgTasks.entries()]) {
          if (!task?.isDaemon) s.bgTasks.delete(id);
        }
      }
    }
    if (s.activeTools) s.activeTools.clear();
    if (s._activeToolTouchAt) s._activeToolTouchAt.clear();
    if (s._stepBlockingTools) s._stepBlockingTools.clear();
    if (s._wireOpenPromptIds) s._wireOpenPromptIds.clear();
    if (s._turnBgWaitAbort) {
      try { s._turnBgWaitAbort.abort(); } catch { /* ignore */ }
      s._turnBgWaitAbort = null;
    }
    for (const [askId, done] of s.asks) {
      if (mode === 'user' || mode === 'revert' || mode === 'steer') {
        const stored = Array.isArray(s.events) ? s.events.find((x) => x.t === 'ask' && x.askId === askId) : null;
        if (stored && stored.chosenAnswer == null) stored.chosenAnswer = '';
        emitTo(s, { t: 'ask_dismiss', askId });
      }
      done('');
    }
    s.asks.clear();
    if (s.customPerm) {
      for (const [, done] of [...s.customPerm]) done({ outcome: { outcome: 'cancelled' } });
      s.customPerm.clear();
    }
    if (s.agent?.perm && s.sid) {
      for (const [permId, entry] of [...s.agent.perm]) {
        if (typeof entry === 'function' || entry?.sid === s.sid) {
          const fn = typeof entry === 'function' ? entry : entry.done;
          s.agent.perm.delete(permId);
          if (typeof fn === 'function') fn({ outcome: { outcome: 'cancelled' } });
        }
      }
    }
    for (const [, sub] of (s.subagents || [])) {
      if (sub.status === 'running' && (mode === 'user' || mode === 'revert' || !sub.background)) {
        stopSubagent(s, sub.id, mode === 'user' ? '主会话已取消' : '主会话已重置');
      }
    }
    if (s._pendingHandoffSubagentIds) s._pendingHandoffSubagentIds.clear();
    if (s.agent && s.sid) {
      s.agent.conn.agent.notify('session/cancel', { sessionId: s.sid }).catch(() => {});
    }
    if (typeof s._onTurnCancelSignal === 'function') {
      try { s._onTurnCancelSignal(mode); } catch { /* ignore */ }
    }
    emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind?.(s) ?? null });
    notifySessionsListChanged();
  }

  function collectTurnToolActivity(s, turnEventStartIdx) {
    const slice = Array.isArray(s.events) ? s.events.slice(turnEventStartIdx) : [];
    const hydrated = [];
    const seenSubIds = new Set();
    for (const ev of slice) {
      hydrated.push(ev);
      if (ev?.t === 'subagent' && ev.subagent?.id && !Array.isArray(ev.subagent.events)) {
        const sid = String(ev.subagent.id);
        if (!seenSubIds.has(sid)) {
          seenSubIds.add(sid);
          const liveSub = s.subagents instanceof Map ? s.subagents.get(sid) : null;
          if (Array.isArray(liveSub?.events) && liveSub.events.length) {
            hydrated.push({ t: 'subagent', subagent: { events: liveSub.events } });
          }
        }
      }
    }
    return analyzeTurnToolEvents(hydrated);
  }

  function applyCompletedTurnUsage(s, { usage }) {
    if (!usage) return;
    const inTok = reportedInputTokens(usage);
    const outTok = reportedGenerationTokens(usage);
    s.usageTotals.inputTokens += inTok;
    s.usageTotals.outputTokens += outTok;
    if (!s.turnHadUsageUpdate && (s.turnToolCount || 0) === 0 && !s._kimiWireHasStepCtx) {
      const postUsed = inTok > 0 ? (inTok + outTok) : outTok;
      const modelCap = resolveModelMaxContext(s.model);
      const prev = Number(s.lastCtxUsed || 0);
      const compactEv = detectKernelCompactionEvent(s, {
        beforeUsed: prev,
        afterUsed: postUsed,
        size: modelCap,
        source: 'turn',
        dataDir: DATA_DIR,
      });
      if (compactEv) {
        emitSession(s, compactEv);
      }
      if (postUsed > 0 && (postUsed < prev * 0.85 || Math.abs(postUsed - prev) > 2000 || !prev)) {
        s.lastCtxUsed = postUsed;
        emitSession(s, { t: 'usage', raw: { used: postUsed, size: modelCap } });
      }
    }
  }

  function finalizeTurnCleanupAndQueue(s, { stopReason, usage, errCaught, turnEndedIncomplete, handedOffToKernel = false, turnToken = null }) {
    if (turnToken && s._activeTurnToken !== turnToken) return;
    if (s._activeCheckpoint && turnCheckpoint) {
      try { turnCheckpoint.releaseTurnCheckpoint?.(s._activeCheckpoint); } catch { /* ignore */ }
    }
    s._activeCheckpoint = null;
    s._activeTurnLedgerId = null;
    const cancelMode = s._turnCancelMode;
    const turnText = s._turnTextBuf || '';
    s._turnCancelMode = null;
    if (handedOffToKernel) {
      s._unsolicitedBusy = true;
    } else {
      clearUnsolicitedBusy(s);
      if (s.activeTools) s.activeTools.clear();
      if (s._activeToolTouchAt) s._activeToolTouchAt.clear();
      if (s._stepBlockingTools) s._stepBlockingTools.clear();
      if (s._wireOpenPromptIds) s._wireOpenPromptIds.clear();
      const wireProfile = getHarnessProfile(s._sessionHarness || s.agent?.harness);
      if (wireProfile.hasWireTelemetry && wireProfile.wire?.getFileSize && DATA_DIR && s.sid) {
        s._bgLifecycleSid = s.sid;
        s._bgLifecycleOffset = wireProfile.wire.getFileSize(DATA_DIR, s.sid);
      }
      if ((cancelMode === 'user' || cancelMode === 'revert' || s._staleBgBreak) && s.bgTasks instanceof Map) {
        for (const [id, task] of [...s.bgTasks.entries()]) {
          if (!task?.isDaemon) s.bgTasks.delete(id);
        }
      }
      s._staleBgBreak = false;
      s._turnPendingNativeBg = false;
      s._turnSettledAt = Date.now();
    }
    s.busy = false;
    s._activeTurnPromise = null;
    s._activeTurnToken = null;
    try { maybeRecycleStaleKimiAgent?.(s.agent); } catch { /* ignore */ }
    if (!handedOffToKernel) {
      s.interruptedTurn = null;
      s._hasInterruptedTurn = false;
      s._interruptedTurnConsumed = true;
    }
    if (s.asks && s.asks.size > 0) {
      for (const [, done] of [...s.asks]) {
        try { done(''); } catch { /* ignore */ }
      }
      s.asks.clear();
      s.waitingUserCount = 0;
      emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind?.(s) ?? null });
    }
    if (s.planWaiters && s.planWaiters.size > 0) {
      for (const [aid, done] of [...s.planWaiters]) {
        try { done({ ok: true, approvalId: aid, decision: 'pending_post_turn' }); } catch { /* ignore */ }
      }
      s.planWaiters.clear();
    }
    resetTurnMetrics(s);
    notifySessionsListChanged();

    if (handedOffToKernel) {
      emitTo(s, { t: 'phase', phase: 'waiting', detail: '后台任务仍在继续执行，完成后自动汇总…', ts: Date.now() });
      if (typeof scheduleUnsolicitedSettle === 'function') scheduleUnsolicitedSettle(s);
      evictAgents();
      return;
    }

    if (cancelMode !== 'revert' && s.goal && s.goal.status === 'running' && cancelMode !== 'steer') {
      updateGoalAfterTurn(s, { turnText, stopReason, usage, cancelMode });
    }
    scheduleSaveSessions(s.id);

    const isSteer = cancelMode === 'steer';
    const isExplicitCancel = cancelMode === 'revert' || cancelMode === 'user' || cancelMode === 'pause';
    const turnFinishedCleanly = Boolean(
      !errCaught
      && !isExplicitCancel
      && stopReason === 'end_turn'
      && !turnEndedIncomplete,
    );
    if (turnFinishedCleanly && s.mode === 'plan' && !s.isSubagent && !s._turnPlanApprovalEmitted && turnText.trim().length >= 40) {
      const evList = Array.isArray(s.events) ? s.events : [];
      const lastUserIdx = evList.findLastIndex((x) => x?.t === 'user');
      const hasPendingAsk = evList.slice(lastUserIdx + 1).some((x) => x?.t === 'ask' && x.chosenAnswer == null);
      if (!hasPendingAsk && typeof submitPlanApprovalInSession === 'function') {
        submitPlanApprovalInSession(s, { title: '实施方案待批准', plan: '', wait: false }).catch(() => {});
      }
    }
    if (isSteer) {
      s._queueAutoPaused = false;
      maybeDrainSessionQueue(s, { forceSteer: true });
    } else if (turnFinishedCleanly) {
      const evListNow = Array.isArray(s.events) ? s.events : [];
      const lastUserIdxNow = evListNow.findLastIndex((x) => x?.t === 'user');
      const hasTurnAskEvent = evListNow.slice(lastUserIdxNow + 1).some((x) => x?.t === 'ask');
      const shouldAutoRepairPhantomAsk = Boolean(
        !s.isSubagent
        && s.mode !== 'plan'
        && !s._askMissingAutoRetried
        && !hasTurnAskEvent
        && (!s.queue || s.queue.length === 0)
        && countRunningSubagents(s) === 0
        && detectPhantomAskCardClaim(turnText),
      );
      if (shouldAutoRepairPhantomAsk) {
        s._askMissingAutoRetried = true;
        log('[ask] detected phantom ask-card claim without ask event, auto-nudging model to emit ask_user:', s.id);
        launchSessionTurn(s, {
          id: crypto.randomUUID().slice(0, 8),
          text: '[系统自动纠偏] 你刚才在回复结尾提示用户在卡片里选择/确认，但本回合实际并未调用 ask_user 工具，网页端目前没有任何提问卡片。请立刻调用 agy-ask MCP 的 ask_user 工具把刚才要问的问题与选项真实弹出来（不要重复输出刚才的正文）。',
          images: [],
          files: [],
          modelDirective: '',
          _isAutoResume: true,
          _isAskRepair: true,
        });
      } else {
        const hasPendingCard = hasPendingInteractiveCard(s);
        const willGoalContinue = Boolean(s.goal && s.goal.status === 'running' && !s.goal.native && countRunningSubagents(s) === 0 && !hasPendingCard);
        if (s.queue && s.queue.length > 0) {
          if (countRunningSubagents(s) === 0) maybeDrainSessionQueue(s);
        } else if (willGoalContinue) {
          launchSessionTurn(s, {
            id: crypto.randomUUID().slice(0, 8),
            text: buildGoalContinuePrompt(s.goal),
            images: [],
            files: [],
            modelDirective: '',
            isGoalAuto: true,
          });
        }
      }
    } else if (s.queue && s.queue.length > 0 && cancelMode !== 'revert') {
      s._queueAutoPaused = true;
      emitTo(s, { t: 'queue', queue: publicQueue(s), paused: true });
      scheduleSaveSessions(s.id);
    }
    evictAgents();
  }

  // 图片附件兜底：跨设备草稿接力或附件恢复时可能只带本地 URL / savedPath 而缺 base64，
  // 发送前从受信任的本地目录补读，避免静默丢图导致模型只看见「@图片 1」文字。
  function hydrateTurnImages(rawImages, s) {
    const list = Array.isArray(rawImages) ? rawImages.slice(0, 20) : [];
    if (!list.length) return [];
    const dataDir = path.dirname(String(UPLOADS_DIR || path.join(process.cwd(), 'data', 'uploads')));
    const sessionsRoot = path.join(dataDir, 'sessions');
    const mimeByExt = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif' };
    const tryRead = (fp) => {
      try {
        if (!fp || !fs.existsSync(fp)) return null;
        const st = fs.statSync(fp);
        if (!st.isFile() || st.size <= 0 || st.size > 20 * 1024 * 1024) return null;
        return { data: fs.readFileSync(fp).toString('base64'), size: st.size };
      } catch { return null; }
    };
    const out = [];
    let dropped = 0;
    list.forEach((rawIm, idx) => {
      if (!rawIm || typeof rawIm !== 'object') { dropped += 1; return; }
      const ordinal = Number(rawIm.ordinal) || (idx + 1);
      let mimeType = String(rawIm.mimeType || '').split(';')[0].trim().toLowerCase();
      if (typeof rawIm.data === 'string' && rawIm.data.trim().length >= 16) {
        out.push({ ...rawIm, ordinal, label: rawIm.label || `图片 ${ordinal}`, mimeType: mimeType || 'image/png' });
        return;
      }
      const candidates = [];
      const savedPath = String(rawIm.savedPath || '').trim();
      if (savedPath) {
        const sp = path.resolve(savedPath);
        if (isInsideRootPath(sp, UPLOADS_DIR) || isInsideRootPath(sp, sessionsRoot) || (s?.cwd && isInsideRootPath(sp, s.cwd))) {
          candidates.push(sp);
        }
      }
      const url = String(rawIm.url || '').trim();
      let m;
      if ((m = url.match(/^\/api\/session\/([A-Za-z0-9_-]{4,64})\/media\/([A-Za-z0-9_-]{4,64})\/?$/))) {
        const mediaDir = path.join(sessionsRoot, `${m[1]}.media`);
        if (isInsideRootPath(mediaDir, sessionsRoot)) {
          try {
            const hit = fs.readdirSync(mediaDir).find((fn) => fn.startsWith(`${m[2]}.`));
            if (hit) {
              candidates.push(path.join(mediaDir, hit));
              if (!mimeType) mimeType = mimeByExt[path.extname(hit).slice(1).toLowerCase()] || '';
            }
          } catch { /* ignore */ }
        }
      } else if ((m = url.match(/^\/api\/attachments\/([A-Za-z0-9_-]{4,64})\/([^/?#]+)$/))) {
        const attRoot = path.resolve(UPLOADS_DIR, m[1]);
        if (isInsideRootPath(attRoot, UPLOADS_DIR)) candidates.push(path.join(attRoot, path.basename(decodeURIComponent(m[2]))));
      }
      for (const cand of candidates) {
        const got = tryRead(cand);
        if (!got) continue;
        out.push({
          id: String(rawIm.id || `recovered-${Date.now().toString(36)}-${idx}`),
          ordinal,
          label: String(rawIm.label || `图片 ${ordinal}`),
          name: String(rawIm.name || path.basename(cand)),
          mimeType: mimeType || 'image/png',
          size: Number(rawIm.size) || got.size,
          data: got.data,
        });
        return;
      }
      dropped += 1;
      log('[image:missing-data]', s?.id || '', String(rawIm.id || rawIm.name || url || savedPath || '').slice(0, 120));
    });
    if (dropped > 0) s._lastDroppedImageCount = dropped;
    return out;
  }

  return {
    abortActiveTurn,
    collectTurnToolActivity,
    applyCompletedTurnUsage,
    finalizeTurnCleanupAndQueue,
    hydrateTurnImages,
  };
}
