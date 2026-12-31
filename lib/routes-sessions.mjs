import fs from 'node:fs';
import path from 'node:path';
import { createHttpRouter } from './http-router.mjs';
import { json } from './proxy-http.mjs';
import { ensureWorkspaceAgentsMd } from './keystore-settings.mjs';
import { formatAcpModes, formatAcpModels } from './model-catalog.mjs';
import { getHarnessProfile, resolveHarnessForModelChoice } from './harness.mjs';
import { createInternalRoutes } from './routes-internal.mjs';
import { createSessionActionRoutes } from './routes-session-actions.mjs';
import { createWorkspaceRoutes, getProtectedWorkspaceDeleteReason } from './routes-workspaces.mjs';
import { collectAgyRevertSnapshotSids } from './contracts.mjs';
import {
  comparePanelSessions,
  searchSessionEvents,
  sliceSessionHistoryBefore,
  sliceSessionTailEvents,
} from './session-store.mjs';

export { getProtectedWorkspaceDeleteReason };

export function createSessionRoutes(deps = {}) {
  const domains = deps?.domains || null;
  const cfg = domains?.config || deps;
  const sess = domains?.sessions || deps;
  const rt = domains?.runtime || deps;
  const comp = domains?.compaction || deps;
  const led = domains?.ledger || deps;

  const {
    BOOT_ID,
    SESSIONS_DIR,
    validCwd,
    log,
    settings,
    saveSettings,
    isLoopbackReq = () => true,
    listCustomModels,
    parseCustomModel,
  } = cfg;

  const {
    panelSessions,
    ensureSessionLoaded,
    dirtySessionIds,
    deletedSessionIds,
    scheduleSaveSessions,
    getSessionWaitingOn,
    sessionEventDigest,
    emitTo,
    emitSession,
    createPanelSession,
    publicQueue,
    getSessionPermIds,
    getSessionAwaitingKind,
    summary,
    sessionListSse,
    notifySessionsListChanged,
    purgeAgyConversation,
    markSessionDeleted = null,
    searchAllSessions = null,
  } = sess;

  const {
    isSessionTurnActive,
    abortActiveTurn = null,
    prewarmUpstream = () => Promise.resolve(false),
    applySessionModel,
    countRunningSubagents,
    isSessionTaskBusy,
    buildUserNotes,
    gitWorktree,
    buildEnabledSkillsNote,
    publicSubagentSummary,
    publicSubagentList,
    stopSubagent,
    turnCheckpoint = null,
  } = rt;

  const { inspectSessionContext } = comp;
  const { tokenLedger = null } = led;

  const appCtx = deps?.appCtx || null;

  const { handleInternalRoute } = createInternalRoutes(deps);
  const { handleWorkspaceRoute } = createWorkspaceRoutes(deps);
  const { handleSessionAction } = createSessionActionRoutes(deps);

  function initSseStream(req, res) {
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    res.socket?.setNoDelay?.(true);
    res.socket?.setKeepAlive?.(true, 15000);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...(res._corsOrigin ? { 'access-control-allow-origin': res._corsOrigin, vary: 'Origin' } : {}),
    });
    res.write('retry: 1000\n: connected\n\n');
  }

  const router = createHttpRouter({ prefix: '/api/' });

  router
    .jsonGet('/api/sessions', ({ url }) => {
      const includeArchived = url.searchParams.get('archived') === '1';
      const list = [...panelSessions.values()]
        .filter((s) => (includeArchived ? true : !s.archived))
        .sort(comparePanelSessions)
        .map(summary);
      return { data: list };
    })
    .jsonPost('/api/sessions/reorder-pinned', ({ body }) => {
      const ids = Array.isArray(body?.ids) ? body.ids.map(String) : [];
      const orderMap = new Map();
      let seq = 1;
      for (const id of ids) {
        const target = panelSessions.get(id);
        if (target && target.pinned && !orderMap.has(id)) {
          orderMap.set(id, seq++);
        }
      }
      const remaining = [...panelSessions.values()]
        .filter((x) => x.pinned && !orderMap.has(x.id))
        .sort(comparePanelSessions);
      for (const x of remaining) {
        orderMap.set(x.id, seq++);
      }
      for (const [id, ord] of orderMap.entries()) {
        const target = panelSessions.get(id);
        if (target) target.pinOrder = ord;
      }
      scheduleSaveSessions();
      notifySessionsListChanged();
      return { ok: true };
    })
    .get('/api/sessions/stream', ({ req, res }) => {
      initSseStream(req, res);
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        sessionListSse.delete(writeRaw);
      };
      const writeRaw = (chunk) => {
        if (closed || res.writableEnded || res.destroyed || res.socket?.destroyed) {
          cleanup();
          return;
        }
        try { res.write(chunk); } catch { cleanup(); }
      };
      const buildSnapshotPayload = () => {
        const list = [...panelSessions.values()]
          .filter((x) => !x.archived)
          .sort(comparePanelSessions)
          .map(summary);
        return `data: ${JSON.stringify({ t: 'sessions', bootId: BOOT_ID, data: list })}\n\n`;
      };
      sessionListSse.add(writeRaw);
      writeRaw(buildSnapshotPayload());
      // 状态变更由 notifySessionsListChanged 主动推送；定时器仅发极轻 ping 维持长连接与前端探活，不再忙碌时每 8s 重发整份列表
      const ping = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed || res.socket?.destroyed) {
          cleanup();
          return;
        }
        try {
          writeRaw(`data: ${JSON.stringify({ t: 'ping', ts: Date.now() })}\n\n`);
        } catch { cleanup(); }
      }, 12000);
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      return true;
    })
    .jsonGet('/api/sessions/search', ({ url }) => {
      const q = String(url.searchParams.get('q') || '').trim();
      const limit = Number(url.searchParams.get('limit') || 60);
      const perSession = Number(url.searchParams.get('perSession') || 10);
      const includeArchived = url.searchParams.get('includeArchived') === '1' || url.searchParams.get('includeArchived') === 'true';
      if (!q || typeof searchAllSessions !== 'function') {
        return { query: q, totalSessions: 0, totalMatches: 0, truncated: false, groups: [] };
      }
      return searchAllSessions(q, { limit, perSession, includeArchived });
    })
    .jsonGet('/api/context/preview', ({ url }) => {
      const qCwd = url.searchParams.get('cwd') || '';
      const qModel = url.searchParams.get('model') || '';
      return inspectSessionContext(null, {
        buildUserNotes,
        buildEnabledSkillsNote,
        cwd: qCwd,
        model: qModel,
      });
    })
    .post('/api/session', async ({ res, body }) => {
      // 显式传入的目录不存在时直接报错，不再静默换到默认目录
      if (body.cwd !== undefined && body.cwd !== null && body.cwd !== '' && !validCwd(String(body.cwd))) {
        return json(res, 400, { error: '工作目录不存在: ' + String(body.cwd).slice(0, 300) });
      }
      const reqCwd = body.cwd || settings.cwd;
      if (body.cwd && validCwd(String(reqCwd))) {
        ensureWorkspaceAgentsMd(String(reqCwd), { log });
      }
      const reqKey = path.resolve(String(reqCwd || '')).replace(/[\\/]+$/, '').toLowerCase();
      let wsSettingsDirty = false;
      if (body.cwd && (settings.hiddenWorkspaces || []).some((h) => String(h).toLowerCase() === reqKey)) {
        settings.hiddenWorkspaces = (settings.hiddenWorkspaces || []).filter((h) => String(h).toLowerCase() !== reqKey);
        wsSettingsDirty = true;
      }
      if (body.cwd && Array.isArray(settings.archivedWorkspaces) && settings.archivedWorkspaces.length) {
        const nextArch = settings.archivedWorkspaces.filter((a) => {
          const c = typeof a === 'string' ? a : a?.cwd;
          return c && path.resolve(String(c)).replace(/[\\/]+$/, '').toLowerCase() !== reqKey;
        });
        if (nextArch.length !== settings.archivedWorkspaces.length) {
          settings.archivedWorkspaces = nextArch;
          wsSettingsDirty = true;
        }
      }
      if (wsSettingsDirty) saveSettings();
      let effectiveCwd = reqCwd;
      let worktree = null;
      if (body.useWorktree && gitWorktree) {
        try {
          worktree = await gitWorktree.createSessionWorktree({
            repoCwd: reqCwd,
            branchName: String(body.branchName || '').trim(),
            baseRef: String(body.baseRef || '').trim(),
          });
          effectiveCwd = worktree.path;
        } catch (e) {
          return json(res, e?.statusCode || 400, { error: e?.message || '创建分支工作树失败' });
        }
      }
      let s = null;
      try {
        s = await createPanelSession({
          cwd: effectiveCwd,
          worktree,
          model: body.model,
          level: body.level ?? body.thought,
          modeId: body.modeId,
          deferBind: Boolean(worktree),
        });
      } catch (e) {
        if (worktree && gitWorktree) {
          await gitWorktree.removeSessionWorktree(worktree, { deleteBranch: true, force: true }).catch(() => {});
        }
        return json(res, e?.statusCode || 500, { error: e?.message || '创建会话失败' });
      }
      if (worktree && body.title) s.title = String(body.title).slice(0, 80);
      else if (worktree) s.title = `分支 ${worktree.branch}`.slice(0, 80);
      scheduleSaveSessions(s.id);
      notifySessionsListChanged();
      const resHarness = s.agent?.harness || resolveHarnessForModelChoice(s.preferredModel || s.model || '');
      const resDriver = getHarnessProfile(resHarness);
      return json(res, 200, {
        session: summary(s),
        models: [...formatAcpModels(s.agent?.caps.models || [], {
          harness: resHarness,
          thoughtOptions: resDriver.usesGlobalThoughtOptions ? (s.agent?._thoughtOptions || []) : [],
          defaultThought: resDriver.usesGlobalThoughtOptions ? (s.agent?._activeThought || settings.defaultThinking || '') : '',
        }), ...listCustomModels()],
        modes: formatAcpModes(s.agent?.caps.modes || [], resHarness),
      });
    }, { parseBody: true })
    .get(/^\/api\/session\/([0-9a-f-]{36})\/history$/, ({ res, url, match }) => {
      const s = panelSessions.get(match[1]);
      if (!s) return json(res, 404, { error: '会话不存在' });
      ensureSessionLoaded(s);
      const beforeParam = Number(url.searchParams.get('before') || 0);
      const limitParam = Number(url.searchParams.get('limit') || 250);
      const turnsParam = Math.max(0, Math.min(50, Number(url.searchParams.get('turns') || 0)));
      const toRaw = url.searchParams.get('to');
      const toParam = (toRaw !== null && toRaw !== '' && Number.isFinite(Number(toRaw))) ? Number(toRaw) : null;
      return json(res, 200, sliceSessionHistoryBefore(s.events, beforeParam, limitParam, toParam, turnsParam));
    })
    .get(/^\/api\/session\/([0-9a-f-]{36})\/search$/, ({ res, url, match }) => {
      const s = panelSessions.get(match[1]);
      if (!s) return json(res, 404, { error: '会话不存在' });
      ensureSessionLoaded(s);
      const qParam = String(url.searchParams.get('q') || '');
      const limitParam = Number(url.searchParams.get('limit') || 500);
      return json(res, 200, searchSessionEvents(s.events, qParam, { limit: limitParam }));
    })
    .get(/^\/api\/session\/([0-9a-f-]{36})$/, ({ res, url, match }) => {
      const s = panelSessions.get(match[1]);
      if (!s) return json(res, 404, { error: '会话不存在' });
      ensureSessionLoaded(s);
      const tailParam = Number(url.searchParams.get('tail') || 0);
      const tailTurnsParam = Number(url.searchParams.get('tailTurns') || 0);
      const sliced = sliceSessionTailEvents(s.events, tailParam, tailTurnsParam);
      const evList = Array.isArray(s.events) ? s.events : [];
      const lastUserIdx = evList.findLastIndex((ev) => ev?.t === 'user');
      const turnTail = lastUserIdx >= 0 ? evList.slice(lastUserIdx + 1) : evList;
      return json(res, 200, {
        session: summary(s),
        events: sliced.events,
        eventsOffset: sliced.eventsOffset,
        hasMoreHistory: sliced.hasMoreHistory,
        totalEvents: sliced.totalEvents,
        totalUserTurns: sliced.totalUserTurns,
        omittedUserTurns: sliced.omittedUserTurns,
        lastDoneEv: sliced.lastDoneEv,
        metricTurns: sliced.metricTurns,
        turnOutline: sliced.turnOutline,
        queue: publicQueue(s),
        queuePaused: Boolean(s._queueAutoPaused),
        waitingOn: getSessionWaitingOn(s),
        livePhase: s._livePhase ? { phase: s._livePhase, detail: s._livePhaseDetail || '', startedAt: s._livePhaseStartedAt || 0 } : null,
        steps: Array.isArray(s.steps) ? s.steps : [],
        goal: s.goal || null,
        pendingAskIds: [...s.asks.keys()],
        pendingAsks: turnTail.filter((ev) => ev?.t === 'ask' && ev.chosenAnswer == null),
        pendingPlanApprovals: turnTail.filter((ev) => ev?.t === 'plan_approval' && ev.status === 'pending'),
        pendingPermIds: getSessionPermIds(s),
        reviewAnnotations: Array.isArray(s.reviewAnnotations) ? s.reviewAnnotations : [],
        reviewSummary: String(s.reviewSummary || ''),
        subagents: publicSubagentList(s),
      });
    })
    .delete(/^\/api\/session\/([0-9a-f-]{36})$/, async ({ res, match, url }) => {
      const id = match[1];
      const s = panelSessions.get(id);
      if (!s) return json(res, 404, { error: '会话不存在' });
      const forceDelete = url?.searchParams?.get('force') === '1' || url?.searchParams?.get('force') === 'true';
      if (s.worktree && gitWorktree && !forceDelete) {
        const wtSt = await gitWorktree.getWorktreeStatus(s.worktree).catch(() => null);
        if (wtSt?.exists && !wtSt.clean) {
          return json(res, 409, {
            ok: false,
            dirtyWorktree: true,
            uncommittedCount: wtSt.uncommittedCount,
            aheadCount: wtSt.aheadCount,
            error: `隔离分支仍有未提交（${wtSt.uncommittedCount} 个文件）或未合并（${wtSt.aheadCount} 次提交）的改动，请先合并或强制删除`,
          });
        }
      }
      s._deleted = true;
      if (typeof abortActiveTurn === 'function') {
        try { abortActiveTurn(s, 'user'); } catch { /* ignore */ }
      }
      if (s._activeTurnPromise) {
        await Promise.race([
          s._activeTurnPromise.catch(() => {}),
          new Promise((r) => setTimeout(r, 2500)),
        ]);
      }
      try { tokenLedger?.assignWorkspaceCwdToSessions?.([id], s.worktree?.originCwd || s.cwd || ''); } catch { /* ignore */ }
      const oldSid = s.sid || '';
      const agySnapSids = collectAgyRevertSnapshotSids(s.events, { excludeSids: [oldSid] });
      panelSessions.delete(id);
      if (typeof markSessionDeleted === 'function') markSessionDeleted(id, { sid: oldSid });
      else {
        deletedSessionIds.add(id);
        dirtySessionIds.delete(id);
      }
      for (const [, done] of s.asks) done('');
      s.asks.clear();
      for (const [, sub] of (s.subagents || [])) {
        if (sub?.status === 'running') {
          stopSubagent?.(s, sub.id, '会话已删除');
          if (sub._promise) {
            await Promise.race([sub._promise.catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
          }
        }
      }
      if (s.agent && s.sid) {
        try { await s.agent.conn.agent.request('session/close', { sessionId: s.sid }, { timeout: 8000 }); } catch { /* ignore */ }
      }
      // 关闭会话后再删磁盘文件，避免 agy 还握着文件句柄
      if (s.sid) {
        await new Promise((r) => setTimeout(r, 300));
        purgeAgyConversation(s.sid);
      }
      for (const snapSid of agySnapSids) {
        try { purgeAgyConversation(snapSid); } catch { /* ignore */ }
      }
      if (s.worktree && gitWorktree) {
        await gitWorktree.removeSessionWorktree(s.worktree, { deleteBranch: true, force: forceDelete }).catch(() => {});
      }
      turnCheckpoint?.deleteSessionCheckpoints(id);
      for (const w of s.sse) try { w({ t: 'closed' }); } catch { /* ignore */ }
      scheduleSaveSessions();
      notifySessionsListChanged();
      return json(res, 200, { ok: true, purged: Boolean(s.sid) });
    })
    .on(['GET', 'POST'], /^\/api\/session\/([0-9a-f-]{36})\/subagent\/([a-zA-Z0-9_-]+)(?:\/(stop))?$/, ({ req, res, match }) => {
      const [, id, subId, subAction] = match;
      const s = panelSessions.get(id);
      if (!s) return json(res, 404, { error: '会话不存在' });
      ensureSessionLoaded(s);
      const sub = s.subagents?.get(subId);
      if (!sub) return json(res, 404, { error: '子代理不存在' });
      if (!subAction && req.method === 'GET') {
        return json(res, 200, {
          subagent: publicSubagentSummary(sub),
          events: sub.events || [],
        });
      }
      if (subAction === 'stop' && req.method === 'POST') {
        const stopped = stopSubagent(s, subId, '用户手动停止');
        return json(res, 200, { ok: stopped, subagent: publicSubagentSummary(sub) });
      }
      return false;
    })
    .get(/^\/api\/session\/([0-9a-f-]{36})\/media\/([a-zA-Z0-9_-]+)$/, ({ res, match }) => {
      const [, sid, attId] = match;
      const mediaDir = path.join(SESSIONS_DIR, `${sid}.media`);
      try {
        const hit = fs.existsSync(mediaDir)
          ? fs.readdirSync(mediaDir).find((fn) => fn.startsWith(`${attId}.`))
          : null;
        if (!hit) return json(res, 404, { error: '媒体文件不存在' });
        const ext = path.extname(hit).toLowerCase();
        const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
          : ext === '.webp' ? 'image/webp'
            : ext === '.gif' ? 'image/gif'
              : ext === '.bmp' ? 'image/bmp' : ext === '.avif' ? 'image/avif'
                : 'image/png';
        res.writeHead(200, {
          'content-type': mime,
          'cache-control': 'private, max-age=31536000',
        });
        fs.createReadStream(path.join(mediaDir, hit)).pipe(res);
      } catch {
        json(res, 404, { error: '媒体文件读取失败' });
      }
      return true;
    })
    .get(/^\/api\/session\/([0-9a-f-]{36})\/stream$/, ({ req, res, url, match }) => {
      const s = panelSessions.get(match[1]);
      if (!s) return json(res, 404, { error: '会话不存在' });
      initSseStream(req, res);
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        s.sse.delete(write);
        if (s.agent && s.sid) {
          const set = s.agent.updateSink.get(s.sid);
          if (set) {
            set.delete(write);
            if (!set.size) s.agent.updateSink.delete(s.sid);
          }
        }
      };
      const write = (ev) => {
        if (closed || res.writableEnded || res.destroyed || res.socket?.destroyed) {
          cleanup();
          return;
        }
        try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch { cleanup(); }
      };
      s.sse.add(write);
      if (s.agent && s.sid) {
        if (!s.agent.updateSink.has(s.sid)) s.agent.updateSink.set(s.sid, new Set());
        s.agent.updateSink.get(s.sid).add(write);
      }

      const sinceSeq = Math.max(0, Math.floor(Number(url.searchParams.get('sinceSeq') || 0) || 0));
      const buildSyncPayload = (type) => {
        const runningSubagents = countRunningSubagents(s);
        const turnBusy = isSessionTurnActive(s);
        const canReplaySinceSeq = sinceSeq > 0 && Array.isArray(s._liveEventBuf) && s._liveEventBuf.length > 0
          && Number(s._liveEventBuf[0]?._seq || 0) <= sinceSeq + 1;
        return {
          t: type,
          bootId: BOOT_ID,
          turnBusy,
          busy: Boolean(turnBusy || runningSubagents > 0),
          runningSubagents,
          queue: publicQueue(s),
          queuePaused: Boolean(s._queueAutoPaused),
          waitingOn: getSessionWaitingOn(s),
          livePhase: s._livePhase ? { phase: s._livePhase, detail: s._livePhaseDetail || '', startedAt: s._livePhaseStartedAt || 0 } : null,
          eventCount: Array.isArray(s.events) ? s.events.length : 0,
          eventSeq: Number(s._eventSeq || 0),
          eventDigest: sessionEventDigest(s),
          awaitingKind: getSessionAwaitingKind(s),
          replayedSinceSeq: Boolean(type === 'sync' && canReplaySinceSeq),
        };
      };
      write(buildSyncPayload('sync'));
      if (sinceSeq > 0 && Array.isArray(s._liveEventBuf) && s._liveEventBuf.length
        && Number(s._liveEventBuf[0]?._seq || 0) <= sinceSeq + 1) {
        for (const bev of s._liveEventBuf) {
          if (Number(bev?._seq || 0) > sinceSeq) write(bev);
        }
      }

      // 仅发极轻 O(1) ping 帧供前端探活与检测事件序号/忙闲漂移，避免每 5s 重算整套队列与事件摘要
      const ping = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed || res.socket?.destroyed) {
          cleanup();
          return;
        }
        write({
          t: 'ping',
          ts: Date.now(),
          bootId: BOOT_ID,
          eventSeq: Number(s._eventSeq || 0),
          turnBusy: Boolean(s.busy || s._unsolicitedBusy),
        });
      }, 5000);
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      return true;
    });

  async function handleSessionRoute(req, res, url, p) {
    if (await handleWorkspaceRoute(req, res, url, p) || res.writableEnded || res.headersSent) return true;
    if (await router.handle(req, res, url, p) || res.writableEnded || res.headersSent) return true;

    const m = p.match(/^\/api\/session\/([0-9a-f-]{36})\/(\w+)$/);
    if (m) {
      const [, id, action] = m;
      const s = panelSessions.get(id);
      if (!s) return json(res, 404, { error: '会话不存在' });
      if (await handleSessionAction(req, res, url, s, action) || res.writableEnded || res.headersSent) return true;
    }

    return false;
  }

  return {
    handleInternalRoute,
    handleSessionRoute,
  };
}
