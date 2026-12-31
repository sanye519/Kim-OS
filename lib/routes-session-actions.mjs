import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { json, readBody } from './proxy-http.mjs';
import { createHttpRouter } from './http-router.mjs';
import { getHarnessProfile, normalizeUiModeId, resolveHarnessAcpModeId, resolveHarnessForModelChoice } from './harness.mjs';
import {
  sessionTurnCount,
  computeCompactionStats,
  normalizeReviewAnnotation,
  normalizeReviewAnnotationsList,
  normalizeReviewPack,
  buildReviewRejectionPrompt,
} from './session-store.mjs';
import { isSessionCompactingState } from './contracts.mjs';
import { normalizeGoalConfig } from './acp-turn-helpers.mjs';
import {
  pruneCompactionsAfterRevert,
  recoverSurvivingPreTurnCompactionEvents,
  resolvePostRevertCtxUsed,
  createSessionRevertHandler,
} from './session-revert.mjs';
export { pruneCompactionsAfterRevert, recoverSurvivingPreTurnCompactionEvents, resolvePostRevertCtxUsed };

const MAX_TURN_ATTACHMENTS = 200;

function parseTurnItem(body, maxFiles = MAX_TURN_ATTACHMENTS) {
  const reviewPack = normalizeReviewPack(body.reviewPack);
  const rawText = String(body.text || '').trim();
  const text = rawText || (reviewPack ? buildReviewRejectionPrompt(reviewPack) : '');
  const images = Array.isArray(body.images) ? body.images.slice(0, MAX_TURN_ATTACHMENTS) : [];
  const files = Array.isArray(body.files) ? body.files.slice(0, maxFiles) : [];
  const modelDirective = String(body.modelDirective || '').trim();
  const quote = (body.quote && typeof body.quote === 'object' && body.quote.text)
    ? {
        text: String(body.quote.text),
        sourceMsgId: String(body.quote.sourceMsgId || '').slice(0, 64),
      }
    : null;
  const goalConfig = normalizeGoalConfig(body.goalConfig, text);
  if (!text && !images.length && !files.length) return null;
  return {
    id: crypto.randomUUID().slice(0, 8),
    text,
    images,
    files,
    modelDirective,
    ...(quote ? { quote } : {}),
    ...(goalConfig ? { goalConfig } : {}),
    ...(reviewPack ? { reviewPack } : {}),
    queuedAt: Date.now(),
  };
}

export function createSessionActionRoutes(deps = {}) {
  const domains = deps?.domains || null;
  const cfg = domains?.config || deps;
  const sess = domains?.sessions || deps;
  const rt = domains?.runtime || deps;
  const comp = domains?.compaction || deps;
  const led = domains?.ledger || deps;

  const {
    SESSIONS_DIR,
    validCwd,
    log,
    settings,
    saveSettings = null,
    publicSettings = null,
    parseCustomModel,
  } = cfg;
  const {
    panelSessions,
    ensureSessionLoaded,
    dirtySessionIds,
    deletedSessionIds,
    scheduleSaveSessions,
    emitTo,
    emitSession,
    createPanelSession,
    publicQueue,
    getSessionAwaitingKind,
    summary,
    notifySessionsListChanged,
    purgeAgyConversation = null,
    evictSessionEventsIfIdle = () => false,
    markSessionDeleted = null,
  } = sess;
  const {
    isSessionTurnActive,
    prewarmUpstream = () => Promise.resolve(false),
    applySessionModel,
    abortActiveTurn,
    isSessionTaskBusy,
    steerSessionTurn,
    buildGoalStartPrompt,
    buildGoalContinuePrompt,
    buildNativeGoalPrompt = null,
    launchSessionTurn,
    forkNativeSession = null,
    buildUserNotes,
    gitWorktree,
    buildEnabledSkillsNote,
    resolvePlanApprovalInSession,
    stopSubagent = null,
    turnCheckpoint = null,
  } = rt;
  const {
    compactSessionNativeAsync = null,
    inspectSessionContext,
  } = comp;
  const { tokenLedger = null } = led;
  async function syncWireMode(s, modeId, { throwOnError = false } = {}) {
    if (!s.agent || !s.sid) return true;
    const wireMode = resolveHarnessAcpModeId(s.agent.harness, modeId, s.agent.caps?.modes);
    if (!wireMode) return true;
    try {
      await s.agent.conn.agent.request('session/set_mode', { sessionId: s.sid, modeId: wireMode }, { timeout: 15000 });
      return true;
    } catch (err) {
      log('[mode:set] fail', s.agent?.harness, wireMode, err?.message || err);
      if (throwOnError) throw err;
      return false;
    }
  }

  const sessionByReq = new WeakMap();
  const router = createHttpRouter({
    onError: (res, err) => {
      log?.('[http:err]', err?.message);
      const rawStatus = Number(err?.statusCode);
      const status = rawStatus >= 400 && rawStatus < 500 ? rawStatus : 500;
      if (!res.headersSent) json(res, status, { error: err?.message });
      else { try { res.end(); } catch { /* ignore */ } }
    },
  });

  router
    .post('prompt', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      const item = parseTurnItem(body, MAX_TURN_ATTACHMENTS);
      if (!item) return json(res, 400, { error: '空消息' });
      if (isSessionCompactingState(s)) {
        return json(res, 409, { error: '正在压缩上下文，已暂停发送，请等压缩完成后再发', code: 'COMPACT_IN_PROGRESS', compacting: true });
      }
      const reqMode = String(body.mode || 'normal');
      const targetModel = String(s.preferredModel || s.model || settings.defaultModel || '').trim();
      const isLoggedOut = Boolean(settings.account?.loggedOut) && !String(settings.activeGoogleAccountId || '').trim();
      if (isLoggedOut && !parseCustomModel(targetModel)) {
        return json(res, 400, {
          error: '当前已退出反重力 CLI 账号，请先登录后再使用 Google 模型（或切换到其他自定义模型）',
          needAgyLogin: true,
        });
      }

      const clearSessionReviewDraftIfNeeded = () => {
        if (!item.reviewPack || body.clearAnnotations === false) return;
        ensureSessionLoaded(s);
        if ((Array.isArray(s.reviewAnnotations) && s.reviewAnnotations.length) || s.reviewSummary) {
          s.reviewAnnotations = [];
          s.reviewSummary = '';
          emitTo(s, { t: 'review_annotations', annotations: [], summary: '' });
          scheduleSaveSessions(s.id);
        }
      };

      if (reqMode === 'steer') {
        clearSessionReviewDraftIfNeeded();
        const r = await steerSessionTurn(s, item);
        return json(res, 200, { ok: true, steered: true, native: Boolean(r?.native), itemId: item.id, goal: s.goal || null, queue: publicQueue(s) });
      }

      if (isSessionTaskBusy(s)) {
        if (reqMode === 'queue' || body.autoQueueIfBusy) {
          if (!Array.isArray(s.queue)) s.queue = [];
          s.queue.push(item);
          clearSessionReviewDraftIfNeeded();
          emitTo(s, { t: 'queue', queue: publicQueue(s), paused: Boolean(s._queueAutoPaused) });
          scheduleSaveSessions(s.id);
          return json(res, 200, { ok: true, queued: true, itemId: item.id, queue: publicQueue(s) });
        }
        return json(res, 409, { error: '当前回合正在进行中', busy: true, queue: publicQueue(s) });
      }

      clearSessionReviewDraftIfNeeded();

      launchSessionTurn(s, item);
      return json(res, 200, { ok: true, title: s.title, goal: s.goal || null });
    }, { parseBody: true })
    .post('queue', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      const qAct = String(body.action || 'add');
      if (!Array.isArray(s.queue)) s.queue = [];
      if (qAct !== 'remove' && isSessionCompactingState(s)) {
        return json(res, 409, { error: '正在压缩上下文，暂不能添加或立即发送队列消息', code: 'COMPACT_IN_PROGRESS', compacting: true });
      }
      if (qAct === 'remove') {
        const itemId = String(body.itemId || '');
        s.queue = s.queue.filter((x) => x.id !== itemId);
        emitTo(s, { t: 'queue', queue: publicQueue(s) });
        scheduleSaveSessions(s.id);
        return json(res, 200, { ok: true, queue: publicQueue(s) });
      }
      if (qAct === 'recall') {
        const itemId = String(body.itemId || '');
        const idx = s.queue.findIndex((x) => x.id === itemId);
        if (idx < 0) return json(res, 404, { error: '队列消息不存在' });
        const [picked] = s.queue.splice(idx, 1);
        emitTo(s, { t: 'queue', queue: publicQueue(s) });
        scheduleSaveSessions(s.id);
        return json(res, 200, { ok: true, item: picked, queue: publicQueue(s) });
      }
      if (qAct === 'clear') {
        s.queue = [];
        s._queueAutoPaused = false;
        emitTo(s, { t: 'queue', queue: [], paused: false });
        scheduleSaveSessions(s.id);
        return json(res, 200, { ok: true, queue: [] });
      }
      if (qAct === 'reorder') {
        const itemIds = Array.isArray(body.itemIds) ? body.itemIds.map(String) : null;
        if (itemIds && itemIds.length) {
          const byId = new Map(s.queue.map((x) => [x.id, x]));
          const next = [];
          const seen = new Set();
          for (const id of itemIds) {
            const hit = byId.get(id);
            if (hit && !seen.has(id)) { next.push(hit); seen.add(id); }
          }
          for (const x of s.queue) {
            if (!seen.has(x.id)) next.push(x);
          }
          s.queue = next;
        } else if (Number.isInteger(body.fromIndex) && Number.isInteger(body.toIndex)) {
          const from = Math.max(0, Math.min(s.queue.length - 1, body.fromIndex));
          const to = Math.max(0, Math.min(s.queue.length - 1, body.toIndex));
          if (from !== to && s.queue.length > 1) {
            const [moved] = s.queue.splice(from, 1);
            s.queue.splice(to, 0, moved);
          }
        }
        emitTo(s, { t: 'queue', queue: publicQueue(s) });
        scheduleSaveSessions(s.id);
        return json(res, 200, { ok: true, queue: publicQueue(s) });
      }
      if (qAct === 'steer') {
        const itemId = String(body.itemId || '');
        const idx = s.queue.findIndex((x) => x.id === itemId);
        if (idx < 0) return json(res, 404, { error: '队列消息不存在' });
        const [picked] = s.queue.splice(idx, 1);
        s._queueAutoPaused = false;
        const r = await steerSessionTurn(s, picked);
        emitTo(s, { t: 'queue', queue: publicQueue(s), paused: Boolean(s._queueAutoPaused) });
        scheduleSaveSessions(s.id);
        return json(res, 200, { ok: true, native: Boolean(r?.native), queue: publicQueue(s) });
      }
      if (qAct === 'flush') {
        s._queueAutoPaused = false;
        if (!isSessionTaskBusy(s) && s.queue.length > 0) {
          const nextItem = s.queue.shift();
          emitTo(s, { t: 'queue', queue: publicQueue(s), paused: false });
          scheduleSaveSessions(s.id);
          launchSessionTurn(s, nextItem);
        } else {
          emitTo(s, { t: 'queue', queue: publicQueue(s), paused: false });
          scheduleSaveSessions(s.id);
        }
        return json(res, 200, { ok: true, queue: publicQueue(s) });
      }
      const item = parseTurnItem(body, MAX_TURN_ATTACHMENTS);
      if (!item) return json(res, 400, { error: '空消息' });
      if (!isSessionTaskBusy(s) && s.queue.length === 0) {
        s._queueAutoPaused = false;
        launchSessionTurn(s, item);
        return json(res, 200, { ok: true, queued: false, launched: true, itemId: item.id, userEvent: s._lastUserEvent || null, goal: s.goal || null, queue: [] });
      }
      s.queue.push(item);
      emitTo(s, { t: 'queue', queue: publicQueue(s), paused: Boolean(s._queueAutoPaused) });
      scheduleSaveSessions(s.id);
      return json(res, 200, { ok: true, queued: true, itemId: item.id, queue: publicQueue(s) });
    }, { parseBody: true })
    .post('steer', async ({ req, res }) => {
      const s = sessionByReq.get(req);
      if (isSessionCompactingState(s)) {
        return json(res, 409, { error: '正在压缩上下文，请等压缩完成后再发送', code: 'COMPACT_IN_PROGRESS', compacting: true });
      }
      const body = await readBody(req);
      const item = parseTurnItem(body, MAX_TURN_ATTACHMENTS);
      if (!item) return json(res, 400, { error: '空消息' });
      s._queueAutoPaused = false;
      const r = await steerSessionTurn(s, item);
      return json(res, 200, { ok: true, steered: true, native: Boolean(r?.native), goal: s.goal || null, queue: publicQueue(s) });
    })
    .post('compact', async ({ req, res }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      if (isSessionCompactingState(s)) {
        return json(res, 409, { error: '正在压缩上下文中，请勿重复触发', code: 'COMPACT_IN_PROGRESS', compacting: true });
      }
      if (isSessionTaskBusy(s)) {
        return json(res, 409, { error: '当前会话正在执行任务，请待本轮结束后再手动压缩上下文' });
      }
      if (typeof compactSessionNativeAsync !== 'function') {
        return json(res, 500, { ok: false, compacted: false, error: '上下文压缩服务未就绪，原始历史未改动' });
      }
      let rec = null;
      try {
        rec = await compactSessionNativeAsync(s, { source: 'manual' });
      } catch (compactErr) {
        return json(res, 502, { ok: false, compacted: false, error: String(compactErr?.message || compactErr || '原生压缩执行失败') });
      }
      if (!rec || rec.unsupported) {
        const msg = rec?.reason === 'no_live_kernel_session' || rec?.reason === 'session_not_live'
          ? '当前会话尚未连接到活跃内核，发送一轮对话后即可使用 CLI 原生 /compact'
          : '当前可压缩的早期内容过少，无需压缩（原始历史未改动）';
        return json(res, 200, { ok: true, compacted: false, message: msg });
      }
      scheduleSaveSessions(s.id);
      return json(res, 200, {
        ok: true,
        compacted: true,
        method: rec.method || '',
        nativeHarness: rec.nativeHarness || '',
        modelUsed: rec.modelUsed || '',
        record: rec,
      });
    })
    .get('context', ({ req, url, res }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      const qModel = url.searchParams.get('model') || '';
      return json(res, 200, inspectSessionContext(s, { buildUserNotes, buildEnabledSkillsNote, model: qModel }));
    })
    .jsonPost('collapse', ({ req }) => {
      const s = sessionByReq.get(req);
      const evicted = evictSessionEventsIfIdle(s);
      return { ok: true, evicted };
    }, { parseBody: false })
    .jsonPost('cancel', ({ req }) => {
      const s = sessionByReq.get(req);
      abortActiveTurn(s, 'user');
      if (s.goal && s.goal.status === 'running') {
        s.goal.status = 'paused';
        s.goal.lastReason = '已手动停止，可点击继续或取消';
        s.goal.updatedAt = Date.now();
        emitTo(s, { t: 'goal', goal: s.goal });
        scheduleSaveSessions();
      }
      return { ok: true };
    }, { parseBody: false });

  router
    .post('goal', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      const gAct = String(body.action || '');
      if (gAct === 'dismiss') {
        s.goal = null;
        emitTo(s, { t: 'goal', goal: null });
        scheduleSaveSessions();
        return json(res, 200, { ok: true, goal: null });
      }
      if (gAct === 'cancel' || gAct === 'pause') {
        if (s.goal) {
          s.goal.status = gAct === 'cancel' ? 'cancelled' : 'paused';
          s.goal.lastReason = gAct === 'cancel' ? '已取消目标' : '用户手动暂停';
          s.goal.updatedAt = Date.now();
          emitTo(s, { t: 'goal', goal: s.goal });
          scheduleSaveSessions();
        }
        if (s.busy) abortActiveTurn(s, 'pause');
        return json(res, 200, { ok: true, goal: s.goal });
      }
      if (gAct === 'replace') {
        const obj = String(body.objective || '').trim();
        if (!obj) return json(res, 400, { error: '请输入新的目标内容' });
        const gMax = Math.max(1, Math.min(500, Number(body.maxTurns || s.goal?.maxTurns || 100) || 100));
        const gHarness = resolveHarnessForModelChoice(s.preferredModel || s.model || settings.defaultModel);
        const gNative = Boolean(getHarnessProfile(gHarness)?.nativeGoalSlash);
        s.goal = {
          id: crypto.randomUUID().slice(0, 8),
          objective: obj.slice(0, 300),
          criteria: String(body.criteria || '').trim().slice(0, 400),
          status: 'running',
          native: gNative,
          nativeHarness: gHarness,
          turns: 0,
          maxTurns: gMax,
          tokens: 0,
          maxTokens: Number(s.goal?.maxTokens || 10000000),
          maxDurationMs: 6 * 60 * 60 * 1000,
          startedAt: Date.now(),
          startTurnIndex: sessionTurnCount(s),
          updatedAt: Date.now(),
          lastReason: '',
          conclusion: '',
        };
        emitTo(s, { t: 'goal', goal: s.goal });
        scheduleSaveSessions();
        if (!s.busy) {
          const startText = (gNative && typeof buildNativeGoalPrompt === 'function')
            ? buildNativeGoalPrompt(s.goal)
            : buildGoalStartPrompt(s.goal);
          launchSessionTurn(s, {
            id: crypto.randomUUID().slice(0, 8),
            text: startText,
            images: [],
            files: [],
            modelDirective: '',
            isGoalAuto: true,
          });
        }
        return json(res, 200, { ok: true, goal: s.goal });
      }
      if (gAct === 'resume') {
        if (!s.goal) return json(res, 404, { error: '当前会话无活动目标' });
        if (s.goal.turns >= s.goal.maxTurns) {
          s.goal.maxTurns = Math.min(500, s.goal.turns + 50);
        }
        if (s.goal.tokens >= s.goal.maxTokens) {
          s.goal.maxTokens += 5000000;
        }
        s.goal.startedAt = Date.now() - Math.min(s.goal.maxDurationMs - 60000, Date.now() - s.goal.startedAt);
        s.goal.status = 'running';
        s.goal.lastReason = '';
        s.goal.updatedAt = Date.now();
        emitTo(s, { t: 'goal', goal: s.goal });
        scheduleSaveSessions();
        if (!s.busy) {
          const resumeText = (s.goal.native && typeof buildNativeGoalPrompt === 'function')
            ? buildNativeGoalPrompt(s.goal, '', { isResume: true })
            : buildGoalContinuePrompt(s.goal);
          launchSessionTurn(s, {
            id: crypto.randomUUID().slice(0, 8),
            text: resumeText,
            images: [],
            files: [],
            modelDirective: '',
            isGoalAuto: true,
          });
        }
        return json(res, 200, { ok: true, goal: s.goal });
      }
      return json(res, 400, { error: '不支持的 Goal 操作' });
    }, { parseBody: true })
    .post('answer', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      const rawEntry = s.agent?.perm.get(body.permId);
      const agentEntryValid = Boolean(rawEntry && !(rawEntry?.sid && s.sid && rawEntry.sid !== s.sid));
      const resolve = (agentEntryValid ? (typeof rawEntry === 'function' ? rawEntry : rawEntry?.done) : null) || s.customPerm?.get(body.permId);
      if (!resolve) return json(res, 404, { error: '该授权请求已失效' });
      if (agentEntryValid) s.agent?.perm?.delete(body.permId);
      s.customPerm?.delete(body.permId);
      const stored = s.events.find((x) => x.t === 'perm' && x.permId === body.permId);
      if (stored) stored.chosenOptionId = body.optionId || null;
      scheduleSaveSessions(s.id);
      emitTo(s, { t: 'perm_update', permId: body.permId, optionId: body.optionId || null });
      emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind(s) });
      notifySessionsListChanged();
      resolve(body.optionId
        ? { outcome: { outcome: 'selected', optionId: body.optionId } }
        : { outcome: { outcome: 'cancelled' } });
      return json(res, 200, { ok: true });
    }, { parseBody: true })
    .post('ask_answer', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      const submitted = Array.isArray(body.answers) && body.answers.length
        ? body.answers.slice(0, 16)
        : [{
            askId: body.askId,
            answer: body.answer,
            question: body.question,
            header: body.header,
          }];
      const followupParts = [];
      const answeredBroadcastItems = [];
      let liveCount = 0;
      let answeredCount = 0;
      let alreadyAnswered = false;

      const buildAnsweredBroadcastItem = (askId, answer, stored, item) => ({
        askId,
        chosenAnswer: answer,
        question: stored?.question || String(item.question || ''),
        header: stored?.header || String(item.header || ''),
        ...(stored?.body !== undefined ? { body: stored.body } : {}),
        ...(Array.isArray(stored?.options) ? { options: stored.options } : {}),
        ...(stored?.batchId ? { batchId: stored.batchId } : {}),
      });
      for (const item of submitted) {
        const askId = String(item.askId || '');
        const answer = String(item.answer || '').slice(0, 800);
        const stored = s.events.find((x) => x.t === 'ask' && x.askId === askId);
        const done = s.asks.get(askId);
        const isLiveWaiter = Boolean(
          done
          && isSessionTurnActive(s)
          && (!done.liveDeadline || Date.now() < done.liveDeadline),
        );
        if (isLiveWaiter) {
          if (stored) stored.chosenAnswer = answer;
          answeredBroadcastItems.push(buildAnsweredBroadcastItem(askId, answer, stored, item));
          liveCount += 1;
          answeredCount += 1;
          done(answer);
          continue;
        }
        const canAnswerStored = Boolean(stored && (stored.chosenAnswer == null || (answer && stored.chosenAnswer === '')));
        if (canAnswerStored || (!stored && answer && item.question)) {
          if (stored) stored.chosenAnswer = answer;
          answeredBroadcastItems.push(buildAnsweredBroadcastItem(askId, answer, stored, item));
          answeredCount += 1;
          if (answer) {
            const qText = stored?.question || String(item.question || '');
            const qLabel = stored?.header || String(item.header || qText || '待确认事项');
            followupParts.push(`[之前提问「${qLabel}」]\n原问题：${qText || qLabel}\n我的选择/回答：${answer}`);
          }
        } else if (stored?.chosenAnswer) {
          alreadyAnswered = true;
        }
      }

      scheduleSaveSessions(s.id);
      if (answeredBroadcastItems.length) {
        emitTo(s, { t: 'ask_answered', items: answeredBroadcastItems, awaitingKind: getSessionAwaitingKind(s), ts: Date.now() });
      }
      emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind(s) });
      notifySessionsListChanged();
      if (followupParts.length) {
        const followText = followupParts.length > 1
          ? `[继续之前的 ${followupParts.length} 个提问，以下答案已一次收齐]\n\n${followupParts.join('\n\n')}`
          : `[继续之前提问]\n${followupParts[0]}`;
        if (!isSessionTurnActive(s)) {
          launchSessionTurn(s, {
            id: crypto.randomUUID().slice(0, 8),
            text: followText,
            images: [],
            files: [],
            modelDirective: '',
            hidden: true,
          });
          return json(res, 200, { ok: true, mode: 'followup', answeredCount });
        }
        const queuedItem = {
          id: crypto.randomUUID().slice(0, 8),
          text: followText,
          images: [],
          files: [],
          modelDirective: '',
          ts: Date.now(),
          hidden: true,
        };
        const lastUserIndex = s.events.findLastIndex((x) => x.t === 'user');
        const belongsToActiveTurn = submitted.some((item) => {
          const storedIndex = s.events.findIndex((x) => x.t === 'ask' && x.askId === String(item.askId || ''));
          return storedIndex >= 0 && storedIndex > lastUserIndex;
        });
        if (belongsToActiveTurn) {
          await steerSessionTurn(s, queuedItem);
          return json(res, 200, { ok: true, mode: 'steered', answeredCount });
        }
        if (!Array.isArray(s.queue)) s.queue = [];
        s.queue.push(queuedItem);
        emitTo(s, { t: 'queue', queue: publicQueue(s), paused: Boolean(s._queueAutoPaused) });
        scheduleSaveSessions(s.id);
        notifySessionsListChanged();
        return json(res, 200, { ok: true, mode: 'queued', answeredCount });
      }
      if (liveCount) return json(res, 200, { ok: true, mode: 'live', answeredCount });
      if (answeredCount) return json(res, 200, { ok: true, mode: 'dismissed', answeredCount });
      if (alreadyAnswered) return json(res, 200, { ok: true, mode: 'already_answered' });
      return json(res, 404, { error: '该提问已失效' });
    }, { parseBody: true })
    .post('model', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      if (isSessionTurnActive(s) || s?.busy || s?._nativeCompacting || s?._compactionInFlight) {
        return json(res, 409, { error: '当前会话正在回复或压缩上下文中，请等待完成或停止后再切换模型', busy: true });
      }
      let applied = null;
      try {
        applied = await applySessionModel(s, body.model, body.level ?? body.thought);
        const cm = parseCustomModel(s.model);
        if (cm?.provider?.baseUrl) prewarmUpstream(cm.provider.baseUrl).catch(() => {});
      } catch (e) { return json(res, e?.statusCode || 500, { error: e.message }); }
      const activeHarness = resolveHarnessForModelChoice(s.preferredModel || s.model || '');
      return json(res, 200, {
        ok: true,
        model: s.model,
        thought: s.thought,
        ...(activeHarness ? { activeHarness } : {}),
        ...(applied?.warning ? { warning: applied.warning } : {}),
      });
    }, { parseBody: true })
    .post('mode', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      const rawMode = String(body.modeId || '').trim();
      const normalized = normalizeUiModeId(rawMode);
      if (!rawMode || !['default', 'accept-edits', 'auto', 'plan'].includes(normalized)) {
        return json(res, 400, { error: `不支持的权限模式：${rawMode || '(空)'}` });
      }
      const prevMode = s.mode;
      const prevPrePlanMode = s._prePlanMode;
      try {
        if (normalized === 'plan' && s.mode && s.mode !== 'plan') {
          s._prePlanMode = s.mode;
        }
        // 先写入目标 UI 模式再同步内核，避免 Kimi 在 set_mode('default') 返回前抢发 current_mode_update('default') 时按旧模式把界面弹回绝对安全
        s.mode = normalized;
        await syncWireMode(s, normalized, { throwOnError: true });
        emitTo(s, { t: 'mode', modeId: s.mode });
        scheduleSaveSessions(s.id);
      } catch (e) {
        s.mode = prevMode;
        s._prePlanMode = prevPrePlanMode;
        emitTo(s, { t: 'mode', modeId: s.mode });
        return json(res, 502, { error: `内核切换模式失败：${e?.message || e}` });
      }
      return json(res, 200, { ok: true, mode: s.mode });
    }, { parseBody: true })
    .post('plan_decision', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      const decision = String(body.decision || 'approve');
      const feedback = String(body.feedback || '').trim();
      const reqApprovalId = String(body.approvalId || '').trim();
      // 先核验待审批卡片是否真实存在且处于 pending，再切换会话模式与同步内核，避免无效/过期审批误退出计划模式
      const evList = Array.isArray(s.events) ? s.events : [];
      const matchedApproval = reqApprovalId
        ? evList.find((x) => x?.t === 'plan_approval' && x.approvalId === reqApprovalId && x.status === 'pending')
        : [...evList].reverse().find((x) => x?.t === 'plan_approval' && x.status === 'pending');
      if (!matchedApproval) {
        return json(res, 404, { error: '未找到待处理的计划审批' });
      }
      let nextMode = s.mode;
      if (decision === 'approve' || (decision === 'cancel' && body.exitPlan)) {
        const candidate = normalizeUiModeId(String(body.targetMode || s._prePlanMode || settings.defaultPermissionMode || 'default'));
        nextMode = candidate && candidate !== 'plan' ? candidate : 'default';
        const prevMode = s.mode;
        s.mode = nextMode;
        const synced = await syncWireMode(s, nextMode);
        if (!synced) {
          s.mode = prevMode;
          log('[mode:plan-decision] syncWireMode failed', s.id, `from=${prevMode}`, `to=${nextMode}`);
          return json(res, 502, { error: `内核切换模式失败，已保持计划模式：${s.mode}` });
        }
        scheduleSaveSessions(s.id);
        emitSession(s, { t: 'mode', modeId: nextMode });
      }
      const resPlan = resolvePlanApprovalInSession(s, {
        approvalId: matchedApproval.approvalId,
        decision,
        feedback,
        targetMode: nextMode,
      });
      if (!resPlan.ok) return json(res, 404, { error: resPlan.error || '未找到待审批计划' });
      if (resPlan.live) {
        return json(res, 200, { ok: true, mode: 'live', sessionMode: s.mode });
      }
      if (decision === 'approve' || decision === 'revise') {
        const promptText = decision === 'approve'
          ? `[计划已批准] 已退出计划模式并切换为执行模式（${nextMode}）。请严格按照刚才批准的实施方案开始执行并验证。${feedback ? `\n补充说明：${feedback}` : ''}`
          : `[计划修改意见] 请继续保持在计划模式下，根据以下意见修改方案并重新提交确认：\n${feedback || '请调整方案细节'}`;
        if (!isSessionTurnActive(s)) {
          launchSessionTurn(s, { id: crypto.randomUUID().slice(0, 8), text: promptText, images: [], files: [], modelDirective: '' });
          return json(res, 200, { ok: true, mode: 'followup', sessionMode: s.mode });
        }
        await steerSessionTurn(s, { id: crypto.randomUUID().slice(0, 8), text: promptText, images: [], files: [], modelDirective: '', ts: Date.now() });
        return json(res, 200, { ok: true, mode: 'steered', sessionMode: s.mode });
      }
      return json(res, 200, { ok: true, mode: 'cancelled', sessionMode: s.mode });
    }, { parseBody: true });

  const handleRevertAction = createSessionRevertHandler({
    SESSIONS_DIR,
    log,
    panelSessions,
    deletedSessionIds,
    dirtySessionIds,
    markSessionDeleted,
    purgeAgyConversation,
    ensureSessionLoaded,
    summary,
    scheduleSaveSessions,
    notifySessionsListChanged,
    emitTo,
    abortActiveTurn,
    stopSubagent,
    turnCheckpoint,
    gitWorktree,
    tokenLedger,
  });

  router
    .post('rename', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      s.title = String(body.title || s.title).slice(0, 80);
      s.updatedAt = Date.now();
      scheduleSaveSessions();
      emitTo(s, { t: 'title', title: s.title });
      notifySessionsListChanged();
      return json(res, 200, { ok: true, title: s.title });
    }, { parseBody: true })
    .post('pin', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      const nextPinned = Boolean(body.pinned);
      s.pinned = nextPinned;
      if (nextPinned) {
        if (!Number.isFinite(Number(s.pinOrder))) {
          let maxOrder = 0;
          for (const x of panelSessions.values()) {
            if (x.pinned && x.id !== s.id && Number.isFinite(Number(x.pinOrder))) {
              maxOrder = Math.max(maxOrder, Number(x.pinOrder));
            }
          }
          s.pinOrder = maxOrder + 1;
        }
      } else {
        s.pinOrder = null;
      }
      scheduleSaveSessions();
      notifySessionsListChanged();
      return json(res, 200, { ok: true, pinned: s.pinned, pinOrder: s.pinOrder });
    }, { parseBody: true })
    .post('done', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      s.done = Boolean(body.done);
      s.updatedAt = Date.now();
      scheduleSaveSessions();
      return json(res, 200, { ok: true, done: s.done });
    }, { parseBody: true })
    .post('emoji', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      s.emoji = String(body.emoji || '').trim().slice(0, 12);
      scheduleSaveSessions();
      return json(res, 200, { ok: true, emoji: s.emoji });
    }, { parseBody: true })
    .post('unread', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      s.unread = Boolean(body.unread);
      scheduleSaveSessions();
      return json(res, 200, { ok: true, unread: s.unread });
    }, { parseBody: true })
    .post('archive', async ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      s.archived = Boolean(body.archived);
      s.archivedAt = s.archived ? new Date().toISOString() : null;
      s.updatedAt = Date.now();
      dirtySessionIds?.add?.(s.id);
      if (s.archived) {
        if (typeof abortActiveTurn === 'function') {
          try { abortActiveTurn(s, 'user'); } catch { /* ignore */ }
        }
        if (s._activeTurnPromise) {
          await Promise.race([
            s._activeTurnPromise.catch(() => {}),
            new Promise((r) => setTimeout(r, 2000)),
          ]);
        }
        if (typeof stopSubagent === 'function' && s.subagents instanceof Map && s.subagents.size > 0) {
          for (const sub of [...s.subagents.values()]) {
            if (sub && sub.status === 'running') {
              stopSubagent(s, sub.id, '会话已归档');
            }
          }
        }
        if (s.agent && s.sid) {
          const oldSid = s.sid;
          const oldAgent = s.agent;
          try { oldAgent.updateSink?.delete(oldSid); } catch { /* ignore */ }
          oldAgent.conn?.agent?.request('session/close', { sessionId: oldSid }, { timeout: 3000 }).catch(() => {});
          s.sid = null;
          s._appliedModel = null;
          s._appliedWireModel = null;
          s._appliedThought = null;
          s._needsContextReplay = true;
        }
      }
      let unarchivedWorkspace = false;
      if (!s.archived) {
        const wsOrigin = s.worktree?.originCwd || s.cwd || '';
        const wsKey = wsOrigin ? path.resolve(String(wsOrigin)).replace(/[\\/]+$/, '').toLowerCase() : '';
        if (wsKey && Array.isArray(settings.archivedWorkspaces) && settings.archivedWorkspaces.length) {
          const nextArch = settings.archivedWorkspaces.filter((a) => {
            const c = typeof a === 'string' ? a : a?.cwd;
            return c && path.resolve(String(c)).replace(/[\\/]+$/, '').toLowerCase() !== wsKey;
          });
          if (nextArch.length !== settings.archivedWorkspaces.length) {
            settings.archivedWorkspaces = nextArch;
            settings.hiddenWorkspaces = (settings.hiddenWorkspaces || []).filter(
              (h) => !h || path.resolve(String(h)).replace(/[\\/]+$/, '').toLowerCase() !== wsKey,
            );
            const resolvedWs = path.resolve(String(wsOrigin));
            if (validCwd(resolvedWs) && !(settings.workspaces || []).some((w) => path.resolve(String(w)).replace(/[\\/]+$/, '').toLowerCase() === wsKey)) {
              settings.workspaces = [...(settings.workspaces || []), resolvedWs];
            }
            saveSettings?.();
            unarchivedWorkspace = true;
          }
        }
      }
      scheduleSaveSessions();
      notifySessionsListChanged?.();
      return json(res, 200, {
        ok: true,
        archived: s.archived,
        archivedAt: s.archivedAt,
        ...(unarchivedWorkspace ? {
          unarchivedWorkspace: true,
          settings: typeof publicSettings === 'function' ? publicSettings() : undefined,
        } : {}),
      });
    }, { parseBody: true })
    .post('fork', async ({ req, res }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      const body = await readBody(req).catch(() => ({}));
      let forkCwd = s.cwd;
      let forkWorktree = null;
      if (body?.useWorktree && gitWorktree) {
        const baseRepoCwd = s.worktree?.originCwd || s.cwd;
        try {
          forkWorktree = await gitWorktree.createSessionWorktree({
            repoCwd: baseRepoCwd,
            branchName: String(body.branchName || '').trim(),
            baseRef: String(body.baseRef || '').trim(),
          });
          forkCwd = forkWorktree.path;
        } catch (e) {
          return json(res, e?.statusCode || 400, { error: e?.message || '创建分支工作树失败' });
        }
      }
      let forked = null;
      try {
        const nativeFork = (typeof forkNativeSession === 'function' && s.sid && Array.isArray(s.events) && s.events.length > 0)
          ? await forkNativeSession(s, { cwd: forkCwd }).catch(() => null)
          : null;
        forked = await createPanelSession({
          cwd: forkCwd,
          worktree: forkWorktree,
          model: s.model,
          level: s.thought,
          modeId: s.mode,
          deferBind: Boolean(forkWorktree || nativeFork?.sid),
        });
        forked.title = (s.title + (forkWorktree ? ` (${forkWorktree.branch})` : ' (分支)')).slice(0, 80);
        try {
          forked.events = structuredClone(s.events || []);
        } catch {
          forked.events = JSON.parse(JSON.stringify(s.events || []));
        }
        // 分叉会话独立演进，清空复制自父会话的旧轮次撤回快照引用，避免删/撤分叉时误删原会话底层快照
        for (const ev of forked.events) {
          if (ev && ev.revertSnapshot) delete ev.revertSnapshot;
        }
        const srcMedia = path.join(SESSIONS_DIR, `${s.id}.media`);
        if (fs.existsSync(srcMedia)) {
          try {
            const dstMedia = path.join(SESSIONS_DIR, `${forked.id}.media`);
            fs.cpSync(srcMedia, dstMedia, { recursive: true });
            for (const ev of forked.events) {
              if (ev?.t === 'user' && Array.isArray(ev.images)) {
                ev.images = ev.images.map((im) => ({
                  ...im,
                  url: typeof im.url === 'string'
                    ? im.url.replace(`/api/session/${s.id}/media/`, `/api/session/${forked.id}/media/`)
                    : im.url,
                }));
              }
            }
          } catch { /* ignore */ }
        }
        forked.userLog = [...(s.userLog || [])];
        forked._turnsCount = forked.userLog.length;
        try {
          forked.compactions = structuredClone(s.compactions || []);
        } catch {
          forked.compactions = JSON.parse(JSON.stringify(s.compactions || []));
        }
        if (nativeFork?.sid) {
          forked.sid = nativeFork.sid;
          forked._sessionHarness = nativeFork.harness;
          forked.lastCtxUsed = Number(s.lastCtxUsed || 0);
          forked._needsContextReplay = false;
        } else {
          forked._needsContextReplay = forked.events.length > 0;
        }
        scheduleSaveSessions(forked.id);
        notifySessionsListChanged();
        return json(res, 200, { session: summary(forked), nativeForked: Boolean(nativeFork?.sid) });
      } catch (e) {
        if (forked?.id) {
          panelSessions.delete(forked.id);
          dirtySessionIds.delete(forked.id);
        }
        if (forkWorktree && gitWorktree) {
          await gitWorktree.removeSessionWorktree(forkWorktree, { deleteBranch: true, force: true }).catch(() => {});
        }
        return json(res, e?.statusCode || 500, { error: e?.message || '分叉到独立分支失败' });
      }
    })
    .get('worktree', async ({ req, res }) => {
      const s = sessionByReq.get(req);
      if (!s.worktree || !gitWorktree) {
        return json(res, 200, { active: false, worktree: null });
      }
      try {
        const st = await gitWorktree.getWorktreeStatus(s.worktree);
        return json(res, 200, { active: true, worktree: s.worktree, status: st });
      } catch (e) {
        return json(res, 500, { error: e?.message || '读取分支工作树状态失败' });
      }
    })
    .post('worktree_merge', async ({ req, res }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      if (!s.worktree || !gitWorktree) return json(res, 404, { error: '当前会话未启用独立分支隔离' });
      if (isSessionTaskBusy(s)) return json(res, 409, { error: '请等待当前回合完成后再合并分支' });
      const body = await readBody(req).catch(() => ({}));
      const cleanup = body.cleanup !== false;
      try {
        const result = await gitWorktree.mergeWorktreeBack(s.worktree, {
          commitMessage: String(body.commitMessage || '').trim(),
          cleanup,
        });
        if (result.merged && cleanup) {
          const origin = s.worktree.originCwd;
          if (origin && validCwd(origin)) s.cwd = origin;
          s.worktree = null;
          if (s.agent && s.sid) {
            try { await s.agent.conn.agent.request('session/close', { sessionId: s.sid }, { timeout: 5000 }); } catch { /* ignore */ }
            s.sid = null;
            s.agent = null;
            s._needsContextReplay = s.events.length > 0;
          }
          scheduleSaveSessions(s.id);
          notifySessionsListChanged();
        }
        return json(res, 200, { ...result, session: summary(s) });
      } catch (e) {
        return json(res, e?.statusCode || 500, { error: e?.message || '合并分支失败', conflictFiles: e?.conflictFiles || [] });
      }
    })
    .post('worktree_discard', async ({ req, res }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      if (!s.worktree || !gitWorktree) return json(res, 404, { error: '当前会话未启用独立分支隔离' });
      if (isSessionTaskBusy(s)) return json(res, 409, { error: '请等待当前回合停止后再清理分支' });
      const origin = s.worktree.originCwd;
      if (s.agent && s.sid) {
        try { await s.agent.conn.agent.request('session/close', { sessionId: s.sid }, { timeout: 5000 }); } catch { /* ignore */ }
        s.sid = null;
        s.agent = null;
      }
      await gitWorktree.removeSessionWorktree(s.worktree, { deleteBranch: true, force: true });
      if (origin && validCwd(origin)) s.cwd = origin;
      s.worktree = null;
      s._needsContextReplay = s.events.length > 0;
      scheduleSaveSessions(s.id);
      notifySessionsListChanged();
      return json(res, 200, { ok: true, session: summary(s) });
    })
    .post('revert', ({ req, res }) => handleRevertAction(req, res, sessionByReq.get(req)))
    .get('annotations', ({ req, res }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      return json(res, 200, {
        ok: true,
        annotations: Array.isArray(s.reviewAnnotations) ? s.reviewAnnotations : [],
        summary: String(s.reviewSummary || ''),
      });
    })
    .post('annotations', ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      const list = normalizeReviewAnnotationsList(s.reviewAnnotations);
      const existingIdx = body?.id ? list.findIndex((x) => x.id === String(body.id).trim()) : -1;
      const base = existingIdx >= 0 ? list[existingIdx] : null;
      const merged = normalizeReviewAnnotation({
        ...(base || {}),
        ...(body || {}),
        id: base ? base.id : body?.id,
        createdAt: base ? base.createdAt : Date.now(),
        updatedAt: Date.now(),
      });
      if (!merged) return json(res, 400, { error: '批注原文与意见均不能为空' });
      if (existingIdx >= 0) {
        list[existingIdx] = merged;
      } else {
        if (list.length >= 50) return json(res, 400, { error: '单次会话最多保留 50 条待打回批注' });
        list.push(merged);
      }
      s.reviewAnnotations = list;
      if (body && Object.prototype.hasOwnProperty.call(body, 'summary')) {
        s.reviewSummary = String(body.summary || '').trim();
      }
      emitTo(s, { t: 'review_annotations', annotations: s.reviewAnnotations, summary: String(s.reviewSummary || '') });
      scheduleSaveSessions(s.id);
      return json(res, 200, {
        ok: true,
        annotation: merged,
        annotations: s.reviewAnnotations,
        summary: String(s.reviewSummary || ''),
      });
    }, { parseBody: true })
    .patch('annotations', ({ req, res, body }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      if (Array.isArray(body?.annotations)) {
        s.reviewAnnotations = normalizeReviewAnnotationsList(body.annotations);
      }
      if (body && Object.prototype.hasOwnProperty.call(body, 'summary')) {
        s.reviewSummary = String(body.summary || '').trim();
      }
      emitTo(s, { t: 'review_annotations', annotations: s.reviewAnnotations || [], summary: String(s.reviewSummary || '') });
      scheduleSaveSessions(s.id);
      return json(res, 200, {
        ok: true,
        annotations: Array.isArray(s.reviewAnnotations) ? s.reviewAnnotations : [],
        summary: String(s.reviewSummary || ''),
      });
    }, { parseBody: true })
    .delete('annotations', ({ req, res, url, body }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      const id = String(url.searchParams.get('id') || body?.id || '').trim();
      const clearAll = url.searchParams.get('all') === '1' || !id;
      if (clearAll) {
        s.reviewAnnotations = [];
        s.reviewSummary = '';
      } else {
        s.reviewAnnotations = normalizeReviewAnnotationsList(s.reviewAnnotations).filter((x) => x.id !== id);
        if (!s.reviewAnnotations.length) s.reviewSummary = '';
      }
      emitTo(s, { t: 'review_annotations', annotations: s.reviewAnnotations, summary: String(s.reviewSummary || '') });
      scheduleSaveSessions(s.id);
      return json(res, 200, {
        ok: true,
        annotations: s.reviewAnnotations,
        summary: String(s.reviewSummary || ''),
      });
    }, { parseBody: true, silentBody: true })
    .get('export', ({ req, res }) => {
      const s = sessionByReq.get(req);
      ensureSessionLoaded(s);
      const mdLines = [`# ${s.title}`, '', `- 工作目录: \`${s.cwd}\``, `- 模型: ${s.model || '-'}`, ''];
      let inAssistantSection = false;
      for (const ev of s.events) {
        if (!ev || typeof ev !== 'object') continue;
        if (ev.t === 'user') {
          const rawTxt = String(ev.rawText !== undefined ? ev.rawText : (ev.text || '')).trim();
          if (ev.hidden || ev.isAutoResume || /^\[系统提示：服务刚发生重启/.test(rawTxt)) continue;
          inAssistantSection = false;
          const attNames = [
            ...(Array.isArray(ev.images) ? ev.images.map((im, i) => im?.name || `图片${i + 1}`) : []),
            ...(Array.isArray(ev.files) ? ev.files.map((f) => f?.name || '文件') : []),
          ].filter(Boolean);
          mdLines.push(`## 用户\n\n${rawTxt || ev.text || ''}${attNames.length ? `\n\n- 附件: ${attNames.join('、')}` : ''}\n`);
        } else if (ev.t === 'chunk') {
          if (!inAssistantSection) {
            mdLines.push('## 助手\n');
            inAssistantSection = true;
          }
          mdLines.push(`${ev.text || ''}\n`);
        } else if (ev.t === 'notify') {
          if (!inAssistantSection) {
            mdLines.push('## 助手\n');
            inAssistantSection = true;
          }
          const title = String(ev.title || '阶段进展').trim();
          const msg = String(ev.message || '').trim();
          mdLines.push(`> **阶段汇报 · ${title}**${msg ? `\n> ${msg.replace(/\n/g, '\n> ')}` : ''}\n`);
        } else if (ev.t === 'ask') {
          const q = String(ev.question || ev.header || '提问').trim();
          const ans = ev.chosenAnswer ? `（用户答复：${ev.chosenAnswer}）` : '（待回答）';
          mdLines.push(`> **交互提问**：${q} ${ans}\n`);
        } else if (ev.t === 'subagent' && ev.subagent) {
          const sub = ev.subagent;
          const concl = String(sub.resultText || sub.error || '').trim();
          mdLines.push(`> **子代理「${sub.description || sub.id}」** (${sub.status || 'done'})${concl ? `\n> ${concl.slice(0, 1200).replace(/\n/g, '\n> ')}` : ''}\n`);
        } else if (ev.t === 'tool') {
          mdLines.push(`> 工具 \`${ev.title || ev.kind}\` (${ev.status || ''})\n`);
        }
      }
      const content = mdLines.join('\n');
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename="session-${s.id.slice(0, 8)}.md"`,
        'content-length': Buffer.byteLength(content),
      });
      res.end(content);
      return true;
    });

  async function handleSessionAction(req, res, url, s, action) {
    sessionByReq.set(req, s);
    try {
      const p = String(action || '');
      return await router.handle(req, res, url, p) || Boolean(res.writableEnded || res.headersSent);
    } finally {
      sessionByReq.delete(req);
    }
  }

  return { handleSessionAction };
}
