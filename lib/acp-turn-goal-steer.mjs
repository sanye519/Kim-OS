import crypto from 'node:crypto';
import { sanitizeSessionTitle } from './util.mjs';
import { getHarnessProfile, resolveHarnessForModelChoice } from './harness.mjs';
import { sessionTurnCount } from './session-store.mjs';
import { reportedTotalTokens } from './token-ledger.mjs';
import { isSessionCompactingState } from './contracts.mjs';
import {
  buildGoalStartPrompt,
  buildNativeGoalPrompt,
  hasPendingInteractiveCard,
  normalizeGoalConfig,
} from './acp-turn-helpers.mjs';

export const REPORT_NUDGE_INTERVAL_MS = 3 * 60 * 1000;
export const PROGRESS_REPORT_NUDGE_TEXT = '<system-reminder>[定时汇报提醒] 请立即调用 notify_user 发一张简短进度卡片（title 一句话说明当前进展，message 用 2~3 条要点写清已完成什么、正在做什么、下一步是什么），发完继续原任务不要中断。</system-reminder>';

export function createTurnGoalSteerHelpers({
  log,
  settings,
  ensureSessionLoaded,
  scheduleSaveSessions,
  emitTo,
  emitSession,
  publicQueue,
  notifySessionsListChanged,
  saveSessionImages,
  getSessionAwaitingKind,
  isSessionTurnActive,
  countRunningSubagents,
  scheduleUnsolicitedSettle,
  resolveSessionHarness,
  buildFileAttachmentBlock,
  prepareTurnFileRefs,
  hydrateTurnImages,
  abortActiveTurn,
  launchSessionTurn,
}) {
  function isSessionTaskBusy(s) {
    return Boolean(s && (isSessionTurnActive(s) || countRunningSubagents(s) > 0));
  }

  function isTurnAlreadyInProgressError(err) {
    const msg = String(err?.message || err?.data?.message || '');
    return /another turn is already in progress/i.test(msg);
  }

  function maybeDrainSessionQueue(s, { forceSteer = false } = {}) {
    if (!s || !Array.isArray(s.queue) || s.queue.length === 0) return false;
    if (!forceSteer && isSessionTaskBusy(s)) return false;
    if (!forceSteer && s._queueAutoPaused) return false;
    if (!forceSteer && isSessionCompactingState(s)) return false;
    const nextItem = s.queue.shift();
    s._queueAutoPaused = false;
    emitTo(s, { t: 'queue', queue: publicQueue(s), paused: false });
    scheduleSaveSessions(s.id);
    launchSessionTurn(s, nextItem);
    return true;
  }

  function shouldContinueTurnForBgWait(s, r) {
    if (!s || s._turnCancelMode) return false;
    const sr = r?.stopReason || 'end_turn';
    if (sr !== 'end_turn') return false;
    const tailText = String(s._turnTextAfterLastTool || '').trim();
    if (s._turnPendingSchedule && tailText.length < 24) return true;
    if (s._turnPendingNativeBg && tailText.length === 0) return true;
    return false;
  }

  function waitForBgTurnWindow(s, waitMs) {
    return new Promise((resolve) => {
      const ac = new AbortController();
      s._turnBgWaitAbort = ac;
      let settled = false;
      let sawActivity = false;
      let mainTimer = null;
      let quietTimer = null;
      const finish = (aborted) => {
        if (settled) return;
        settled = true;
        if (mainTimer) clearTimeout(mainTimer);
        if (quietTimer) clearTimeout(quietTimer);
        if (s._turnBgWaitAbort === ac) s._turnBgWaitAbort = null;
        s._onUnsolicitedTurnActivity = null;
        resolve({ aborted: Boolean(aborted), sawActivity });
      };
      const scheduleQuietSettle = () => {
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => {
          if (s.activeTools && s.activeTools.size > 0) {
            scheduleQuietSettle();
            return;
          }
          finish(false);
        }, 3200);
      };
      s._onUnsolicitedTurnActivity = () => {
        sawActivity = true;
        if (mainTimer) { clearTimeout(mainTimer); mainTimer = null; }
        scheduleQuietSettle();
      };
      ac.signal.addEventListener('abort', () => finish(true), { once: true });
      mainTimer = setTimeout(() => finish(false), Math.max(1500, Number(waitMs) || 5000));
    });
  }

  function fallbackSteerViaAbort(s, item) {
    if (!Array.isArray(s.queue)) s.queue = [];
    s._queueAutoPaused = false;
    s.queue.unshift(item);
    emitTo(s, { t: 'queue', queue: publicQueue(s), paused: false });
    scheduleSaveSessions(s.id);
    const hadLocalTurn = s.busy;
    abortActiveTurn(s, 'steer');
    if (!hadLocalTurn) {
      s._unsolicitedBusy = true;
      scheduleUnsolicitedSettle?.(s);
    }
  }

  function canNativeSteerSession(s) {
    return Boolean(
      s
      && !s._turnCancelMode
      && !isSessionCompactingState(s)
      && !s.isSubagent
      && s.agent?.alive
      && s.sid
      && getHarnessProfile(s.agent.harness).supportsNativeSteer
      && s.agent.steeringSupported
      && s.agent.conn?.agent?.request,
    );
  }

  async function sendProgressReportNudge(s) {
    if (!s?.busy || !canNativeSteerSession(s) || getSessionAwaitingKind?.(s)) {
      return { sent: false, reason: 'skipped' };
    }
    const targetSid = s.sid;
    try {
      const res = await s.agent.conn.agent.request('_session/steering', {
        sessionId: targetSid,
        prompt: [{ type: 'text', text: PROGRESS_REPORT_NUDGE_TEXT }],
      }, { timeout: 12000 });
      if (res?.outcome === 'injected' && s.busy && s.sid === targetSid) {
        log('[turn:report-nudge]', s.id, 'progress reminder injected');
        return { sent: true };
      }
      log('[turn:report-nudge-miss]', s.id, String(res?.outcome || 'unknown'));
      return { sent: false, outcome: res?.outcome || 'unknown' };
    } catch (err) {
      log('[turn:report-nudge-err]', s.id, err?.message || err);
      return { sent: false, error: String(err?.message || err) };
    }
  }

  function activateGoalFromItem(s, item) {
    const gc = normalizeGoalConfig(item?.goalConfig, item?.text || '');
    if (!gc) return false;
    ensureSessionLoaded(s);
    const targetHarness = typeof resolveSessionHarness === 'function'
      ? resolveSessionHarness(s)
      : resolveHarnessForModelChoice(s.preferredModel || s.model || settings.defaultModel);
    const nativeGoal = Boolean(getHarnessProfile(targetHarness)?.nativeGoalSlash);
    s.goal = {
      id: crypto.randomUUID().slice(0, 8),
      objective: gc.objective,
      criteria: gc.criteria,
      status: 'running',
      native: nativeGoal,
      nativeHarness: targetHarness,
      turns: 0,
      maxTurns: gc.maxTurns,
      tokens: 0,
      maxTokens: gc.maxTokens,
      maxDurationMs: 6 * 60 * 60 * 1000,
      startedAt: Date.now(),
      startTurnIndex: sessionTurnCount(s),
      updatedAt: Date.now(),
      lastReason: '',
      conclusion: '',
    };
    emitSession(s, { t: 'goal', goal: s.goal });
    scheduleSaveSessions(s.id);
    return true;
  }

  async function steerSessionTurn(s, item) {
    if (!s || !item) return { native: false, skipped: true };
    s._queueAutoPaused = false;
    const text = String(item?.text || '').trim();
    if (canNativeSteerSession(s)) {
      const targetSid = s.sid;
      const files = Array.isArray(item?.files) ? item.files.slice(0, 20) : [];
      const images = hydrateTurnImages(item?.images, s);
      const fileAttachmentBlock = buildFileAttachmentBlock(files, s, { stageForAcp: false });
      const droppedImgNote = s._lastDroppedImageCount
        ? `[系统提示：有 ${s._lastDroppedImageCount} 张图片附件数据读取失败未能送达，请告知用户重新粘贴发送]`
        : '';
      s._lastDroppedImageCount = 0;
      const steerGoalPreview = normalizeGoalConfig(item?.goalConfig, text);
      const steerNativeGoal = Boolean(getHarnessProfile(s.agent?.harness)?.nativeGoalSlash);
      const steerBodyText = steerGoalPreview
        ? (steerNativeGoal ? buildNativeGoalPrompt(steerGoalPreview, text) : buildGoalStartPrompt(steerGoalPreview, text))
        : text;
      const promptText = [String(item?.modelDirective || '').trim(), steerBodyText, fileAttachmentBlock, droppedImgNote].filter(Boolean).join('\n\n');
      const blocks = [];
      if (promptText) blocks.push({ type: 'text', text: promptText });
      for (const im of images) {
        if (im?.data && im?.mimeType) blocks.push({ type: 'image', data: im.data, mimeType: im.mimeType });
      }

      if (blocks.length) {
        try {
          const res = await s.agent.conn.agent.request('_session/steering', {
            sessionId: targetSid,
            prompt: blocks,
          }, { timeout: 15000 });
          if (s._turnCancelMode) return { native: false, cancelled: true };
          if (res?.outcome === 'injected' && s.sid === targetSid && s.agent?.alive) {
            activateGoalFromItem(s, item);
            const displaySummary = text || (files.length ? `[附带 ${files.length} 个文件]` : '[图片]');
            s.userLog.push(displaySummary);
            if (!item?.hidden && s.title === '新会话' && settings.autoSessionTitle !== false) {
              const cleanTitle = sanitizeSessionTitle(text || files[0]?.name || '图片对话', 28);
              if (cleanTitle) {
                s.title = cleanTitle;
                emitTo(s, { t: 'title', title: s.title });
              }
            }
            const imageRefs = saveSessionImages(s.id, images);
            const fileRefs = prepareTurnFileRefs(files);
            const userEv = {
              t: 'user',
              msgId: String(item?.id || crypto.randomUUID().slice(0, 8)),
              text: displaySummary,
              ...(text !== displaySummary ? { rawText: text } : {}),
              ...(item?.quote ? { quote: item.quote } : {}),
              ...(item?.reviewPack ? { reviewPack: item.reviewPack } : {}),
              ts: Date.now(),
              ...(item?.hidden ? { hidden: true } : {}),
              nativeSteer: true,
              imagesCount: images.length || undefined,
              images: imageRefs.length ? imageRefs : undefined,
              filesCount: files.length || undefined,
              files: fileRefs.length ? fileRefs : undefined,
            };
            emitSession(s, userEv);
            emitTo(s, { t: 'queue', queue: publicQueue(s), paused: Boolean(s._queueAutoPaused) });
            emitTo(s, { t: 'phase', phase: 'generating', detail: '已插入补充指令，当前回合继续执行', ts: Date.now() });
            scheduleSaveSessions(s.id);
            notifySessionsListChanged();
            log('[turn:native-steer]', s.id, String(text || displaySummary).slice(0, 60));
            return { native: true, userEvent: userEv };
          }
          log('[turn:native-steer-miss]', s.id, String(res?.outcome || 'unknown'), String(res?.reason || ''));
          if (res?.outcome === 'promptRequired' || res?.reason === 'noRunningTurn') {
            if (!s.busy) {
              launchSessionTurn(s, item);
              return { native: false, launchedNewTurn: true };
            }
            fallbackSteerViaAbort(s, item);
            return { native: false, fallbackAbort: true };
          }
        } catch (err) {
          log('[turn:native-steer-err]', s.id, err?.message || err);
        }
      }
    }
    if (s._turnCancelMode) return { native: false, cancelled: true };
    if (!isSessionTurnActive(s)) {
      launchSessionTurn(s, item);
      return { native: false, launchedNewTurn: true };
    }
    fallbackSteerViaAbort(s, item);
    return { native: false, fallbackAbort: true };
  }

  function updateGoalAfterTurn(s, { turnText, stopReason, usage, cancelMode }) {
    const g = s.goal;
    if (!g || g.status !== 'running') return;
    g.turns = Number(g.turns || 0) + 1;
    const turnTok = reportedTotalTokens(usage);
    g.tokens = Number(g.tokens || 0) + turnTok;
    g.updatedAt = Date.now();

    const txt = String(turnText || '');
    const doneMatch = txt.match(/\[\[GOAL_DONE(?::\s*([^\]]*))?\]\]/i) || txt.match(/(?:^|\n)\s*GOAL_DONE\s*(?::\s*(.+))?$/);
    const stuckMatch = txt.match(/\[\[GOAL_STUCK(?::\s*([^\]]*))?\]\]/i);

    if (doneMatch) {
      g.status = 'completed';
      g.conclusion = String(doneMatch[1] || '目标已完成并验证').trim().slice(0, 400);
      g.lastReason = g.conclusion;
      emitTo(s, { t: 'goal', goal: g });
      return;
    }
    if (stuckMatch) {
      g.status = 'stuck';
      g.lastReason = String(stuckMatch[1] || '执行受阻，等待人工介入').trim().slice(0, 300);
      emitTo(s, { t: 'goal', goal: g });
      return;
    }
    if (cancelMode === 'user' || cancelMode === 'pause' || stopReason === 'cancelled' || stopReason === 'error' || stopReason === 'repetition') {
      g.status = 'paused';
      g.lastReason = stopReason === 'repetition'
        ? '检测到重复输出已自动中止，可点击继续推进'
        : (stopReason === 'error' ? '回合执行异常，已自动暂停' : '已暂停，可点击继续推进');
      emitTo(s, { t: 'goal', goal: g });
      return;
    }
    if (g.native && stopReason === 'end_turn' && !hasPendingInteractiveCard(s)) {
      g.status = 'completed';
      g.conclusion = '已通过 Antigravity 原生 /goal 完成';
      g.lastReason = g.conclusion;
      emitTo(s, { t: 'goal', goal: g });
      return;
    }
    if (g.turns >= g.maxTurns) {
      g.status = 'paused';
      g.lastReason = `已达到最大轮次上限 (${g.maxTurns} 轮)，自动暂停以控制额度`;
      emitTo(s, { t: 'goal', goal: g });
      return;
    }
    if (g.tokens >= g.maxTokens) {
      g.status = 'paused';
      g.lastReason = `已达到 Token 上限 (${Math.round(g.tokens / 1000)}k)，自动暂停以控制额度`;
      emitTo(s, { t: 'goal', goal: g });
      return;
    }
    if (Date.now() - g.startedAt >= g.maxDurationMs) {
      g.status = 'paused';
      g.lastReason = '已达到运行时长上限，自动暂停以控制额度';
      emitTo(s, { t: 'goal', goal: g });
      return;
    }
    emitTo(s, { t: 'goal', goal: g });
  }

  return {
    isSessionTaskBusy,
    isTurnAlreadyInProgressError,
    maybeDrainSessionQueue,
    shouldContinueTurnForBgWait,
    waitForBgTurnWindow,
    fallbackSteerViaAbort,
    canNativeSteerSession,
    sendProgressReportNudge,
    activateGoalFromItem,
    steerSessionTurn,
    updateGoalAfterTurn,
  };
}
