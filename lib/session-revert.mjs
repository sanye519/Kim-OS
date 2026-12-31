import fs from 'node:fs';
import path from 'node:path';
import { json, readBody } from './proxy-http.mjs';
import { getHarnessProfile, resolveHarnessForModelChoice } from './harness.mjs';
import { normalizeReviewPack } from './session-store.mjs';
import { analyzeTurnToolEvents } from './turn-checkpoint.mjs';
import { collectAgyRevertSnapshotSids, normalizeRevertSnapshot, isSessionCompactingState } from './contracts.mjs';

/**
 * 撤回消息后过滤压缩记录：
 * `beforeTurnIndex` 是 0-based 保留起点（代表下标 < beforeTurnIndex 的轮次已压缩，不含该下标本身）。
 * 因此撤回后剩余 `nextLogLen` 轮（0..nextLogLen-1）时，所有 `beforeTurnIndex <= nextLogLen` 的压缩
 * 都仅压缩了被保留的早期轮次（含刚完成但尚未发送当前轮的轮前自动压缩与此前手动全量压缩），必须完整保留。
 */
export function pruneCompactionsAfterRevert(compactions, nextLogLen, survivingEvents = []) {
  if (!Array.isArray(compactions) || !compactions.length || Number(nextLogLen || 0) <= 0) return [];
  const limit = Number(nextLogLen);
  const survivingMsgIds = new Set(
    (Array.isArray(survivingEvents) ? survivingEvents : [])
      .filter((ev) => ev?.t === 'user' && ev.msgId)
      .map((ev) => String(ev.msgId)),
  );
  const kept = [];
  for (const c of compactions) {
    if (!c || typeof c !== 'object') continue;
    const bIdx = Number(c.beforeTurnIndex || 0);
    if (bIdx > limit) continue;
    if (c.beforeMsgId && !survivingMsgIds.has(String(c.beforeMsgId))) {
      const next = { ...c };
      delete next.beforeMsgId;
      kept.push(next);
    } else {
      kept.push(c);
    }
  }
  return kept;
}

/**
 * 兼容旧会话或边缘路径：若属于「撤回后仍存活的压缩记录」的 `ctx_compacted`（及紧随其后的压后 `usage`）
 * 曾落在被撤回消息之后，撤回时将其救回并保留在 `s.events` 末尾，避免压缩卡片与压后水位一并丢失。
 */
export function recoverSurvivingPreTurnCompactionEvents(droppedEvents, survivingCompactions, existingEvents = []) {
  const dropped = Array.isArray(droppedEvents) ? droppedEvents : [];
  const comps = Array.isArray(survivingCompactions) ? survivingCompactions : [];
  if (!dropped.length || !comps.length) return [];
  const survivingIds = new Set(comps.map((c) => String(c?.id || '')).filter(Boolean));
  if (!survivingIds.size) return [];
  const existingIds = new Set(
    (Array.isArray(existingEvents) ? existingEvents : [])
      .filter((ev) => ev?.t === 'ctx_compacted' && ev.compactionId)
      .map((ev) => String(ev.compactionId)),
  );
  const rescued = [];
  for (let i = 0; i < dropped.length; i += 1) {
    const ev = dropped[i];
    if (ev?.t !== 'ctx_compacted' || ev.undone) continue;
    const cid = String(ev.compactionId || '');
    if (!cid || !survivingIds.has(cid) || existingIds.has(cid)) continue;
    rescued.push(ev);
    existingIds.add(cid);
    const nextEv = dropped[i + 1];
    if (nextEv?.t === 'usage' && (!nextEv.compactionId || String(nextEv.compactionId) === cid)) {
      rescued.push(nextEv);
      i += 1;
    }
  }
  return rescued;
}

/**
 * 撤回后精准计算上下文水位：从存活事件尾部倒扫，优先取最近一条正值 `usage` 或未撤销的 `ctx_compacted.after`，
 * 避免压缩后撤回时错误回退到压缩前的旧水位而引发下轮重复压缩。
 */
export function resolvePostRevertCtxUsed(events, compactions = []) {
  const list = Array.isArray(events) ? events : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    if (ev.t === 'usage' && ev.raw) {
      const used = Number(ev.raw.used ?? ev.raw.inputTokens ?? 0);
      if (used > 0) return used;
    } else if (ev.t === 'ctx_compacted' && !ev.undone) {
      const after = Number(ev.after ?? ev.afterUsed ?? 0);
      if (after > 0) return after;
    }
  }
  const comps = Array.isArray(compactions) ? compactions : [];
  const lastComp = comps.length ? comps[comps.length - 1] : null;
  const fallbackAfter = Number(lastComp?.afterUsed || 0);
  return fallbackAfter > 0 ? fallbackAfter : 0;
}

export function createSessionRevertHandler({
  SESSIONS_DIR,
  log,
  panelSessions,
  deletedSessionIds,
  dirtySessionIds,
  markSessionDeleted = null,
  purgeAgyConversation = null,
  ensureSessionLoaded,
  summary,
  scheduleSaveSessions,
  notifySessionsListChanged,
  emitTo,
  abortActiveTurn,
  stopSubagent = null,
  turnCheckpoint = null,
  gitWorktree = null,
  tokenLedger = null,
} = {}) {
  async function handleRevertAction(req, res, s) {
    ensureSessionLoaded(s);
    if (isSessionCompactingState(s)) {
      return json(res, 409, { error: '正在压缩上下文，请等压缩完成后再撤回消息', code: 'COMPACT_IN_PROGRESS', compacting: true });
    }
    const body = await readBody(req);
    const turnIdx = Number(body.turnIndex);
    const fromEndIndex = Number(body.fromEndIndex);
    const reqMsgId = String(body.msgId || '').trim();
    const reqTs = Number(body.ts || 0);
    const reqText = String(body.text || '').trim();
    const restoreFiles = Boolean(body.restoreFiles);
    if (!reqMsgId && !reqText && (!Number.isInteger(turnIdx) || turnIdx < 0) && (!Number.isInteger(fromEndIndex) || fromEndIndex < 0)) {
      return json(res, 400, { error: '无效的撤回消息索引' });
    }
    const resolveRevertTarget = () => {
      const userPositions = [];
      for (let i = 0; i < s.events.length; i++) {
        if (s.events[i]?.t === 'user') userPositions.push(i);
      }
      const matchesText = (ev) => {
        if (!reqText) return true;
        const a = String(ev?.rawText !== undefined ? ev.rawText : (ev?.text || '')).trim();
        const b = String(ev?.text || '').trim();
        return a === reqText || b === reqText;
      };
      let cutAt = -1;
      let matchedUserOrder = -1;
      if (reqMsgId) {
        for (let u = userPositions.length - 1; u >= 0; u--) {
          const ev = s.events[userPositions[u]];
          if (ev?.msgId && String(ev.msgId) === reqMsgId) {
            cutAt = userPositions[u];
            matchedUserOrder = u;
            break;
          }
        }
      }
      if (cutAt < 0 && reqTs > 0) {
        for (let u = userPositions.length - 1; u >= 0; u--) {
          const ev = s.events[userPositions[u]];
          const evTs = Number(ev?.ts || 0);
          if (evTs > 0 && Math.abs(evTs - reqTs) <= 3000 && matchesText(ev)) {
            cutAt = userPositions[u];
            matchedUserOrder = u;
            break;
          }
        }
      }
      if (cutAt < 0 && Number.isInteger(fromEndIndex) && fromEndIndex >= 0 && fromEndIndex < userPositions.length) {
        const candOrder = userPositions.length - 1 - fromEndIndex;
        const candEv = s.events[userPositions[candOrder]];
        if (matchesText(candEv)) {
          cutAt = userPositions[candOrder];
          matchedUserOrder = candOrder;
        }
      }
      if (cutAt < 0 && reqText) {
        for (let u = userPositions.length - 1; u >= 0; u--) {
          if (matchesText(s.events[userPositions[u]])) {
            cutAt = userPositions[u];
            matchedUserOrder = u;
            break;
          }
        }
      }
      const hasIdentityHint = Boolean(reqMsgId || reqTs > 0 || reqText);
      if (cutAt < 0 && !hasIdentityHint) {
        if (Number.isInteger(turnIdx) && turnIdx >= 0 && turnIdx < userPositions.length) {
          cutAt = userPositions[turnIdx];
          matchedUserOrder = turnIdx;
        } else if (Number.isInteger(fromEndIndex) && fromEndIndex >= 0 && fromEndIndex < userPositions.length) {
          matchedUserOrder = userPositions.length - 1 - fromEndIndex;
          cutAt = userPositions[matchedUserOrder];
        }
      }
      return { userPositions, cutAt, matchedUserOrder, hasIdentityHint };
    };

    // P1-28 & P0-13：先严格校验目标消息是否精确存在，再中止正在跑的回合或关闭会话
    const preCheck = resolveRevertTarget();
    if (preCheck.cutAt < 0) {
      return json(
        res,
        preCheck.hasIdentityHint ? 409 : 404,
        preCheck.hasIdentityHint
          ? { error: '未能在当前会话精确匹配到要撤回的消息（对话可能已变化），已拒绝撤回以防误删', code: 'REVERT_TARGET_MISMATCH' }
          : { error: '未找到要撤回的消息' },
      );
    }

    const activeP = s._activeTurnPromise;
    const activeCpHandle = s._activeCheckpoint || null;
    const activeTurnMsgId = String(s._activeTurnUserMsgId || '');
    const activeTurnPromptSent = Boolean(s._activeTurnPromptSent);
    abortActiveTurn(s, 'revert');
    if (activeP) {
      let settled = false;
      const tracked = activeP.then(() => { settled = true; }, () => { settled = true; });
      await Promise.race([tracked, new Promise((r) => setTimeout(r, 2500))]);
      if (!settled) {
        return json(res, 409, {
          error: '上一轮任务仍在停止中，请稍候再撤回以避免状态串台',
          code: 'TURN_STOPPING',
        });
      }
    }
    const resolvedAfterAbort = resolveRevertTarget();
    if (resolvedAfterAbort.cutAt < 0) {
      return json(res, 409, { error: '等待回合停止后目标消息已变化，已取消撤回以防误删', code: 'REVERT_TARGET_MISMATCH' });
    }
    const { userPositions, cutAt, matchedUserOrder } = resolvedAfterAbort;
    const removedFromTail = userPositions.length - matchedUserOrder;
    const targetEv = s.events[cutAt];
    const closingSid = s.sid || '';
    const closingHarness = String(s.agent?.harness || s._sessionHarness || '');
    const targetHarness = resolveHarnessForModelChoice(s.preferredModel || s.model || '');
    const snap = normalizeRevertSnapshot(targetEv?.revertSnapshot);
    const canRestoreSnapshot = Boolean(snap && snap.harness === targetHarness);
    const canKeepPreDispatchSid = Boolean(
      !canRestoreSnapshot
      && closingSid
      && closingHarness === targetHarness
      && removedFromTail === 1
      && targetEv?.msgId
      && String(targetEv.msgId) === activeTurnMsgId
      && !activeTurnPromptSent,
    );
    const restoredImages = [];
    const mediaDir = path.join(SESSIONS_DIR, `${s.id}.media`);
    if (Array.isArray(targetEv.images) && targetEv.images.length) {
      let filesInDir = [];
      try { if (fs.existsSync(mediaDir)) filesInDir = fs.readdirSync(mediaDir); } catch { /* ignore */ }
      targetEv.images.forEach((im, idx) => {
        if (!im?.id) return;
        const hit = filesInDir.find((fn) => fn.startsWith(`${im.id}.`));
        if (!hit) return;
        try {
          const buf = fs.readFileSync(path.join(mediaDir, hit));
          const ordinal = Number(im.ordinal) || (idx + 1);
          restoredImages.push({
            id: im.id,
            ordinal,
            label: String(im.label || `图片 ${ordinal}`),
            name: String(im.name || `image-${ordinal}.png`),
            mimeType: String(im.mimeType || 'image/png'),
            size: Number(im.size) || buf.length,
            data: buf.toString('base64'),
          });
        } catch { /* ignore */ }
      });
    }
    const restoredFiles = Array.isArray(targetEv.files)
      ? targetEv.files.map((f) => ({ ...f }))
      : [];
    const restoredReviewPack = normalizeReviewPack(targetEv?.reviewPack);
    let restoredText = restoredReviewPack
      ? ''
      : (targetEv.rawText !== undefined ? String(targetEv.rawText) : String(targetEv.text || ''));
    if (targetEv.rawText === undefined && restoredText === '[图片]' && restoredImages.length) {
      restoredText = '';
    }
    if (targetEv.rawText === undefined && /^\[附带 \d+ 个文件\]$/.test(restoredText) && restoredFiles.length) {
      restoredText = '';
    }
    const discardedEvents = s.events.slice(cutAt);
    const discardedCpIds = [];
    for (const ev of discardedEvents) {
      if (ev?.t === 'done' && ev.checkpoint?.id) discardedCpIds.push(ev.checkpoint.id);
    }
    let fileRestore = null;
    if (restoreFiles && turnCheckpoint) {
      const cpIdsToRestore = [...discardedCpIds];
      if (activeCpHandle) {
        const activeActivity = analyzeTurnToolEvents(discardedEvents);
        const activeCpSummary = await turnCheckpoint.finalizeTurnCheckpoint(activeCpHandle, {
          toolFiles: activeActivity.files,
          scanWorkspace: activeActivity.needsWorkspaceScan,
        }).catch(() => null);
        if (activeCpSummary?.id) {
          cpIdsToRestore.push(activeCpSummary.id);
          discardedCpIds.push(activeCpSummary.id);
        }
      }
      if (cpIdsToRestore.length) {
        fileRestore = turnCheckpoint.restoreTurnCheckpoints({
          sessionId: s.id,
          checkpointIds: [...cpIdsToRestore].reverse(),
          force: Boolean(body?.force),
        });
        if (!fileRestore.ok && fileRestore.conflict) {
          return json(res, 409, {
            ok: false,
            conflict: true,
            conflicts: fileRestore.conflicts || [],
            error: fileRestore.error || '检测到回合后手动改动，已中止撤回以免覆盖磁盘文件',
            fileRestore,
          });
        }
        const realFailures = Array.isArray(fileRestore.skipped)
          ? fileRestore.skipped.filter((sk) => sk && (sk.path || !/未找到该回合的检查点快照/.test(String(sk.reason || ''))))
          : [];
        if (!fileRestore.ok && realFailures.length > 0) {
          return json(res, 409, {
            ok: false,
            error: fileRestore.error || `有 ${realFailures.length} 个文件还原失败，已保留对话与检查点`,
            fileRestore,
          });
        }
        if (!fileRestore.ok && realFailures.length === 0) {
          // 超过单会话保留上限（20 份）而被自然清理的早期检查点，允许退化为仅撤回对话并告知调用方
          fileRestore = { ...fileRestore, ok: true, prunedFallback: true };
        }
      } else {
        fileRestore = { ok: true, restoredCheckpoints: 0, restored: [], removed: [], skipped: [], count: 0 };
      }
    }
    s.queue = [];
    s._queueAutoPaused = false;
    emitTo(s, { t: 'queue', queue: [], paused: false });
    if (s.agent && closingSid && !canKeepPreDispatchSid) {
      try { s.agent.updateSink?.delete(closingSid); } catch { /* ignore */ }
      // 异步释放旧内核会话，不阻塞撤回接口响应（避免前端点击撤回卡住 4 秒）
      s.agent.conn?.agent?.request('session/close', { sessionId: closingSid }, { timeout: 4000 }).catch(() => {});
      s.sid = null;
      s._appliedModel = null;
      s._appliedWireModel = null;
      s._appliedThought = null;
      s._skipWarmOnce = true;
    }
    s.busy = false;
    const nextLogLen = Math.max(0, s.userLog.length - removedFromTail);
    const remainingSlice = s.events.slice(0, cutAt);
    const hasRemainingUser = remainingSlice.some((ev) => ev?.t === 'user' && !ev.hidden && !ev.isAutoResume);
    const willClearSession = nextLogLen === 0 || !hasRemainingUser;
    if (willClearSession) {
      if (s.agent && closingSid && canKeepPreDispatchSid) {
        try { s.agent.updateSink?.delete(closingSid); } catch { /* ignore */ }
        s.agent.conn?.agent?.request('session/close', { sessionId: closingSid }, { timeout: 4000 }).catch(() => {});
      }
      const clearedAgySnapSids = collectAgyRevertSnapshotSids(s.events, { excludeSids: [closingSid] });
      s.events.length = 0;
      s.userLog.length = 0;
      s.compactions = [];
      s.lastCtxUsed = 0;
      s.goal = null;
      s._needsContextReplay = false;
      s._turnsCount = 0;
      try { tokenLedger?.assignWorkspaceCwdToSessions?.([s.id], s.worktree?.originCwd || s.cwd || ''); } catch { /* ignore */ }
      panelSessions.delete(s.id);
      if (typeof markSessionDeleted === 'function') markSessionDeleted(s.id, { sid: closingSid });
      else {
        deletedSessionIds.add(s.id);
        dirtySessionIds.delete(s.id);
      }
      for (const [, done] of s.asks) done('');
      s.asks.clear();
      if (typeof stopSubagent === 'function') {
        for (const [, sub] of (s.subagents || [])) {
          if (sub.status === 'running') {
            stopSubagent(s, sub.id, '会话已清空');
          }
        }
      }
      if (s.worktree && gitWorktree) {
        await gitWorktree.removeSessionWorktree(s.worktree, { deleteBranch: true, force: true }).catch(() => {});
      }
      for (const w of s.sse) try { w({ t: 'closed' }); } catch { /* ignore */ }
      try { if (fs.existsSync(mediaDir)) fs.rmSync(mediaDir, { recursive: true, force: true }); } catch { /* ignore */ }
      if (typeof purgeAgyConversation === 'function') {
        for (const snapSid of clearedAgySnapSids) {
          try { purgeAgyConversation(snapSid); } catch { /* ignore */ }
        }
      }
      try { turnCheckpoint?.deleteSessionCheckpoints?.(s.id); } catch { /* ignore */ }
      scheduleSaveSessions();
      notifySessionsListChanged();
      return json(res, 200, {
        ok: true,
        deleted: true,
        restoredText,
        restoredImages,
        restoredFiles,
        ...(fileRestore ? { fileRestore } : {}),
        events: [],
        session: null,
      });
    }
    const droppedEvents = s.events.slice(cutAt);
    s.events.splice(cutAt);
    s.userLog.splice(nextLogLen);
    s.compactions = pruneCompactionsAfterRevert(s.compactions, nextLogLen, s.events);
    const rescuedCompEvents = recoverSurvivingPreTurnCompactionEvents(droppedEvents, s.compactions, s.events);
    if (rescuedCompEvents.length) {
      s.events.push(...rescuedCompEvents);
    }
    s.lastCtxUsed = resolvePostRevertCtxUsed(s.events, s.compactions);
    if (s.goal) {
      if (nextLogLen <= (s.goal.startTurnIndex ?? 0)) {
        s.goal = null;
      } else if (s.goal.status === 'running') {
        s.goal.status = 'paused';
        s.goal.lastReason = '撤回消息后已自动暂停';
        s.goal.updatedAt = Date.now();
      }
      if (s.userLog.length > 0 || s.events.length > 0) {
        emitTo(s, { t: 'goal', goal: s.goal || null });
      }
    }
    // 优先使用被撤回轮次在执行前拍下的原生 `session/fork` 无损快照（若刚做过轮前原生压缩，快照已含压缩成果）：
    // 下一轮 `bindAcpSession` 会直接 `session/load(snap.sid)` 恢复 100% 完整内核上下文，无需降级重放。
    // 若撤回发生在「轮前原生压缩刚完成、本轮尚未真正派发给内核」的窗口，当前 `closingSid` 本身就是无损压缩后快照（且未误发 session/close）
    const losslessRevert = canRestoreSnapshot || canKeepPreDispatchSid;
    if (canRestoreSnapshot || canKeepPreDispatchSid) {
      const targetSid = canRestoreSnapshot ? snap.sid : closingSid;
      const targetHarness = canRestoreSnapshot ? snap.harness : closingHarness;
      s.sid = String(targetSid);
      if (!Array.isArray(s.knownSids)) s.knownSids = [];
      if (!s.knownSids.includes(s.sid)) s.knownSids.push(s.sid);
      s._sessionHarness = targetHarness;
      s.agent = null;
      s._appliedModel = null;
      s._appliedWireModel = null;
      s._appliedThought = null;
      s._kimiWireSid = null;
      s._kimiWireOffset = null;
      s._needsContextReplay = false;
      s._replayReason = null;
      log(canRestoreSnapshot ? '[revert:snapshot-restore]' : '[revert:pre-dispatch-keep]', s.id, targetHarness, `sid=${targetSid}`, `ctx=${s.lastCtxUsed}`);
    } else {
      s._needsContextReplay = s.events.length > 0;
    }
    const keepSid = canRestoreSnapshot ? snap.sid : (canKeepPreDispatchSid ? closingSid : '');
    const seenDropSnaps = new Set([keepSid, s.sid].filter(Boolean));
    for (const ev of droppedEvents) {
      const droppedSnap = normalizeRevertSnapshot(ev?.revertSnapshot);
      if (!droppedSnap || seenDropSnaps.has(droppedSnap.sid)) continue;
      seenDropSnaps.add(droppedSnap.sid);
      try {
        getHarnessProfile(droppedSnap.harness)?.deleteSnapshot?.({
          agent: s.agent,
          sid: droppedSnap.sid,
          currentSid: s.sid,
          purgeAgyConversation,
        });
      } catch { /* ignore */ }
    }
    s._turnsCount = s.userLog.length;
    if (discardedCpIds.length) {
      try { turnCheckpoint?.deleteCheckpoints?.({ sessionId: s.id, checkpointIds: discardedCpIds }); } catch { /* ignore */ }
    }
    s._eventSeq = Number(s._eventSeq || 0) + 1;
    s.updatedAt = Date.now();
    if (restoredReviewPack) {
      s.reviewAnnotations = restoredReviewPack.items;
      s.reviewSummary = restoredReviewPack.summary || '';
      emitTo(s, { t: 'review_annotations', annotations: s.reviewAnnotations, summary: s.reviewSummary });
    }
    scheduleSaveSessions(s.id);
    return json(res, 200, {
      ok: true,
      deleted: false,
      losslessRevert,
      restoredText,
      restoredImages,
      restoredFiles,
      ...(restoredReviewPack ? { restoredReviewPack } : {}),
      ...(fileRestore ? { fileRestore } : {}),
      events: s.events,
      session: summary(s),
    });
  }
  return handleRevertAction;
}
