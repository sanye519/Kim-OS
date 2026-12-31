import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveHarnessForModelChoice } from './harness.mjs';
import {
  normalizeReviewAnnotation,
  normalizeReviewAnnotationsList,
  normalizeReviewPack,
  buildReviewRejectionPrompt,
  searchSessionEvents,
  createSessionGlobalSearch,
} from './session-search.mjs';
import {
  AGY_DATA_DIR,
  trimStoredToolText,
  compactStoredDiffEntry,
  measureToolDiffsChars,
  compactStoredDiffs,
  compactToolEventInPlace,
  sliceSessionTailEvents,
  sliceSessionHistoryBefore,
  trimToolText,
  sessionTurnCount,
  countVisibleUserTurns,
  visibleTurnCount,
  estimateTextTokens,
  coalesceHistoryTurns,
  resolveCompactionStartTurnIndex,
  computeCompactionStats,
  appendKernelCompactionRecord,
  pruneRetainedTailToolOutputs,
  createSessionContextInspector,
} from './session-history.mjs';

export {
  AGY_DATA_DIR,
  normalizeReviewAnnotation,
  normalizeReviewAnnotationsList,
  normalizeReviewPack,
  buildReviewRejectionPrompt,
  trimStoredToolText,
  compactStoredDiffEntry,
  measureToolDiffsChars,
  compactStoredDiffs,
  compactToolEventInPlace,
  sliceSessionTailEvents,
  sliceSessionHistoryBefore,
  searchSessionEvents,
  trimToolText,
  sessionTurnCount,
  visibleTurnCount,
  estimateTextTokens,
  coalesceHistoryTurns,
  resolveCompactionStartTurnIndex,
  computeCompactionStats,
  appendKernelCompactionRecord,
  pruneRetainedTailToolOutputs,
};

export function comparePanelSessions(a, b) {
  const ap = Boolean(a?.pinned);
  const bp = Boolean(b?.pinned);
  if (ap !== bp) return bp ? 1 : -1;
  if (ap && bp) {
    const ao = Number.isFinite(Number(a?.pinOrder)) ? Number(a.pinOrder) : Number.MAX_SAFE_INTEGER;
    const bo = Number.isFinite(Number(b?.pinOrder)) ? Number(b.pinOrder) : Number.MAX_SAFE_INTEGER;
    if (ao !== bo) return ao - bo;
    return ((a?.createdAt || 0) - (b?.createdAt || 0)) || String(a?.id || '').localeCompare(String(b?.id || ''));
  }
  return (b?.updatedAt || b?.createdAt || 0) - (a?.updatedAt || a?.createdAt || 0);
}

/** Broadcast an event to all `/api/sessions/stream` SSE clients using the wire `data: ...\n\n` frame format. */
export function broadcastSessionListEvent(sessionListSse, ev) {
  if (!sessionListSse || !sessionListSse.size || ev == null) return 0;
  const chunk = typeof ev === 'string' ? ev : `data: ${JSON.stringify(ev)}\n\n`;
  let sent = 0;
  for (const w of [...sessionListSse]) {
    try { w(chunk); sent += 1; } catch { /* ignore */ }
  }
  return sent;
}

export function writeFileAtomicSync(targetPath, content, { mode } = {}) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  if (Buffer.isBuffer(content)) {
    fs.writeFileSync(tmpPath, content, mode ? { mode } : undefined);
  } else {
    fs.writeFileSync(tmpPath, content, mode ? { encoding: 'utf8', mode } : 'utf8');
  }
  // Windows 上目标文件被杀毒 / 索引 / 编辑器短暂占用时 rename 会报 EPERM/EBUSY，短暂退避重试
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (e) {
      if (attempt >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
    }
  }
}

export function createSessionStore({
  BOOT_ID,
  DATA_DIR = '',
  SESSIONS_FILE,
  SESSIONS_INDEX_FILE,
  SESSIONS_DIR,
  CFG,
  log,
  settings,
  validCwd,
  resolveModelMaxContext,
  sessionEventDigest,
  emitSession,
  isSessionTurnActive,
  isCustomModel = (m) => String(m || '').startsWith('custom:'),
}) {
  const effectiveDataDir = DATA_DIR || (SESSIONS_DIR ? path.dirname(SESSIONS_DIR) : '');
  const panelSessions = new Map();

  function computeTurnDayCounts(events) {
    const out = {};
    for (const ev of (Array.isArray(events) ? events : [])) {
      if (ev?.t !== 'user') continue;
      const ts = Number(ev.ts || 0);
      if (!Number.isFinite(ts) || ts < 946684800000) continue;
      const d = new Date(ts);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      out[key] = (out[key] || 0) + 1;
    }
    return Object.keys(out).length ? out : null;
  }

  function makeSessionIndexRecord(s) {
    const turnDayCounts = s._eventsLoaded !== false
      ? computeTurnDayCounts(s.events)
      : (s._turnDayCounts && typeof s._turnDayCounts === 'object' ? s._turnDayCounts : null);
    return {
      id: s.id,
      sid: s.sid,
      cwd: s.cwd,
      title: s.title,
      model: s.model,
      thought: s.thought,
      preferredModel: s.preferredModel || (String(s.model || '').startsWith('custom:') ? s.model : null),
      preferredThought: s.preferredThought || (String(s.model || '').startsWith('custom:') ? (s.thought || null) : null),
      mode: s.mode,
      pinned: Boolean(s.pinned),
      pinOrder: s.pinned && Number.isFinite(Number(s.pinOrder)) ? Number(s.pinOrder) : null,
      done: Boolean(s.done),
      emoji: s.emoji || '',
      unread: Boolean(s.unread),
      archived: Boolean(s.archived),
      archivedAt: s.archivedAt || null,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt || s.createdAt,
      turns: sessionTurnCount(s),
      visibleTurns: visibleTurnCount(s),
      ...(turnDayCounts ? { turnDayCounts } : {}),
      usageTotals: s.usageTotals || { inputTokens: 0, outputTokens: 0 },
      lastCtxUsed: Number(s.lastCtxUsed || 0),
      goal: s.goal || null,
      hasInterruptedTurn: Boolean(s.interruptedTurn || (s._eventsLoaded === false && s._hasInterruptedTurn)),
      worktree: s.worktree || null,
      ...(Array.isArray(s.knownSids) && s.knownSids.length ? { knownSids: s.knownSids.slice(-32) } : {}),
      ...(s._nativeSystemPromptHash ? { nativeSystemPromptHash: String(s._nativeSystemPromptHash) } : {}),
    };
  }

  function normalizeStoredSubagent(raw) {
    if (!raw || !raw.id) return null;
    return {
      id: String(raw.id),
      seq: Number(raw.seq || 1),
      source: String(raw.source || 'mcp'),
      description: String(raw.description || '子代理任务'),
      prompt: String(raw.prompt || ''),
      agentType: String(raw.agentType || ''),
      model: String(raw.model || ''),
      thought: String(raw.thought || ''),
      background: Boolean(raw.background),
      status: raw.status === 'running' ? 'cancelled' : String(raw.status || 'completed'),
      startedAt: Number(raw.startedAt || Date.now()),
      endedAt: Number(raw.endedAt || Date.now()),
      events: Array.isArray(raw.events) ? raw.events : [],
      resultText: String(raw.resultText || ''),
      error: raw.status === 'running' ? '服务重启后已停止' : (raw.error || null),
      usage: raw.usage || null,
      toolCount: Math.max(0, Number(raw.toolCount) || 0),
      stalled: Boolean(raw.stalled),
    };
  }

  function serializeStoredSubagentEvents(events) {
    if (!Array.isArray(events)) return [];
    const merged = [];
    for (const sev of events) {
      if (!sev || typeof sev !== 'object') continue;
      if (sev.t === 'tool_update') {
        const cid = sev.id || sev.callId;
        const hit = cid
          ? merged.findLast((x) => x?.t === 'tool' && (x.id === cid || x.callId === cid))
          : null;
        if (hit) {
          if (sev.status) hit.status = sev.status;
          if (sev.title) hit.title = sev.title;
          if (sev.kind) hit.kind = sev.kind;
          if (sev.path) hit.path = sev.path;
          if (Array.isArray(sev.diffs) && sev.diffs.length) hit.diffs = compactStoredDiffs(sev.diffs);
          if (typeof sev.rawOutput === 'string') hit.rawOutput = trimStoredToolText(sev.rawOutput);
          continue;
        }
      }
      if (sev.t === 'tool' || sev.t === 'tool_update') {
        merged.push({
          t: 'tool',
          id: sev.id || sev.callId,
          callId: sev.callId || sev.id,
          kind: sev.kind,
          title: sev.title,
          status: sev.status,
          ...(sev.path ? { path: sev.path } : {}),
          ...(Array.isArray(sev.diffs) && sev.diffs.length ? { diffs: compactStoredDiffs(sev.diffs) } : {}),
          ...(sev.rawInput !== undefined
            ? { rawInput: typeof sev.rawInput === 'string' ? trimStoredToolText(sev.rawInput) : sev.rawInput }
            : {}),
          ...(typeof sev.rawOutput === 'string' ? { rawOutput: trimStoredToolText(sev.rawOutput) } : {}),
          ts: sev.ts,
        });
        continue;
      }
      merged.push(sev);
    }
    return merged;
  }

  function makeSessionBodyRecord(s) {
    const reviewAnnotations = normalizeReviewAnnotationsList(s.reviewAnnotations);
    const reviewSummary = String(s.reviewSummary || '').trim();
    return {
      id: s.id,
      sid: s.sid || null,
      compactions: Array.isArray(s.compactions) ? s.compactions : [],
      steps: Array.isArray(s.steps) ? s.steps : [],
      queue: Array.isArray(s.queue) ? s.queue : [],
      queuePaused: Boolean(s._queueAutoPaused),
      interruptedTurn: s.interruptedTurn || null,
      ...(reviewAnnotations.length ? { reviewAnnotations } : {}),
      ...(reviewSummary ? { reviewSummary } : {}),
      events: Array.isArray(s.events) ? s.events : [],
      subagents: [...(s.subagents?.values() || [])].map((sub) => ({
        id: sub.id,
        seq: sub.seq,
        source: sub.source || 'mcp',
        description: sub.description,
        prompt: sub.prompt,
        agentType: sub.agentType,
        model: sub.model,
        thought: sub.thought || '',
        background: Boolean(sub.background),
        status: sub.status,
        ...(sub.stopReason ? { stopReason: String(sub.stopReason) } : {}),
        startedAt: sub.startedAt,
        endedAt: sub.endedAt,
        events: serializeStoredSubagentEvents(sub.events),
        resultText: sub.resultText,
        error: sub.error,
        usage: sub.usage,
        toolCount: Math.max(0, Number(sub.toolCount) || 0),
        stalled: Boolean(sub.stalled),
      })),
    };
  }

  function buildRuntimeSession(item, loadedBody) {
    const evs = Array.isArray(loadedBody?.events)
      ? loadedBody.events
      : (Array.isArray(item.events) ? item.events : []);
    const comps = Array.isArray(loadedBody?.compactions)
      ? loadedBody.compactions
      : (Array.isArray(item.compactions) ? item.compactions : []);
    const subMap = new Map();
    const rawSubs = Array.isArray(loadedBody?.subagents) ? loadedBody.subagents : [];
    for (const rs of rawSubs) {
      const norm = normalizeStoredSubagent(rs);
      if (norm) subMap.set(norm.id, norm);
    }
    const hasInlineEvents = Boolean(loadedBody) || Array.isArray(item.events);
    const initialSid = item.sid || loadedBody?.sid || null;
    const knownSids = [...new Set([
      ...(Array.isArray(item.knownSids) ? item.knownSids : []),
      ...(Array.isArray(loadedBody?.knownSids) ? loadedBody.knownSids : []),
      ...(initialSid ? [String(initialSid)] : []),
    ].map((x) => String(x || '').trim()).filter(Boolean))].slice(-32);
    return {
      id: item.id,
      sid: initialSid, // stale ACP process is gone after restart; session/load first
      knownSids,
      agent: null,
      cwd: validCwd(item.cwd) ? item.cwd : (validCwd(item.worktree?.originCwd) ? item.worktree.originCwd : settings.cwd),
      worktree: item.worktree && item.worktree.path ? item.worktree : null,
      title: item.title || '新会话',
      model: item.model || null,
      thought: item.thought || null,
      preferredModel: item.preferredModel || (String(item.model || '').startsWith('custom:') ? item.model : null),
      preferredThought: item.preferredThought || (String(item.model || '').startsWith('custom:') ? (item.thought || null) : null),
      mode: item.mode || settings.defaultPermissionMode || 'default',
      pinned: Boolean(item.pinned),
      pinOrder: item.pinned && Number.isFinite(Number(item.pinOrder)) ? Number(item.pinOrder) : null,
      done: Boolean(item.done),
      emoji: item.emoji || '',
      unread: Boolean(item.unread),
      archived: Boolean(item.archived),
      archivedAt: item.archivedAt || null,
      sse: new Set(),
      events: evs,
      userLog: evs.filter((e) => e.t === 'user').map((e) => e.text || ''),
      _turnsCount: Number(item.turns ?? evs.filter((e) => e.t === 'user').length ?? 0),
      _visibleTurnsCount: Number(item.visibleTurns ?? countVisibleUserTurns(evs)),
      _turnDayCounts: hasInlineEvents
        ? computeTurnDayCounts(evs)
        : (item.turnDayCounts && typeof item.turnDayCounts === 'object' ? item.turnDayCounts : null),
      _eventsLoaded: hasInlineEvents,
      busy: false,
      turnStart: 0,
      asks: new Map(),
      usageTotals: item.usageTotals || { inputTokens: 0, outputTokens: 0 },
      lastCtxUsed: Number(item.lastCtxUsed || 0),
      compactions: comps,
      steps: Array.isArray(loadedBody?.steps) ? loadedBody.steps : [],
      bgTasks: new Map(),
      subagents: subMap,
      subagentSeq: subMap.size,
      queue: Array.isArray(loadedBody?.queue) ? loadedBody.queue : [],
      _queueAutoPaused: Boolean(loadedBody?.queuePaused),
      reviewAnnotations: normalizeReviewAnnotationsList(loadedBody?.reviewAnnotations),
      reviewSummary: String(loadedBody?.reviewSummary || '').trim(),
      goal: item.goal
        ? (item.goal.status === 'running'
          ? { ...item.goal, status: 'paused', lastReason: '服务重启后已自动暂停，可点击继续' }
          : item.goal)
        : null,
      _activeTurnPromise: null,
      _turnCancelMode: null,
      _turnTextBuf: '',
      interruptedTurn: loadedBody?.interruptedTurn || null,
      _hasInterruptedTurn: Boolean(item.hasInterruptedTurn || loadedBody?.interruptedTurn),
      _nativeSystemPromptHash: String(item.nativeSystemPromptHash || ''),
      _nativeSystemPromptSid: item.nativeSystemPromptHash ? (item.sid || loadedBody?.sid || null) : null,
      _interruptedTurnConsumed: false,
      _needsContextReplay: !(item.sid || loadedBody?.sid) && evs.some((e) => e?.t === 'user' || e?.t === 'chunk'),
      createdAt: item.createdAt || Date.now(),
      updatedAt: item.updatedAt || item.createdAt || Date.now(),
    };
  }

  function ensureSessionLoaded(s) {
    if (!s || s._eventsLoaded) return s;
    const f = path.join(SESSIONS_DIR, `${s.id}.json`);
    try {
      if (fs.existsSync(f)) {
        const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
        // 会话文件损坏时可能混入 null / 非对象事件，加载时统一过滤，下游函数无需各自防御
        const evs = (Array.isArray(parsed?.events) ? parsed.events : []).filter((e) => e && typeof e === 'object');
        let compacted = false;
        for (const ev of evs) {
          if (compactToolEventInPlace(ev)) compacted = true;
        }
        s.events = evs;
        s.userLog = evs.filter((e) => e.t === 'user').map((e) => e.text || '');
        s._turnsCount = s.userLog.length;
        s._visibleTurnsCount = countVisibleUserTurns(evs);
        s._turnDayCounts = computeTurnDayCounts(evs);
        if (compacted) scheduleSaveSessions(s.id);
        s.compactions = Array.isArray(parsed?.compactions) ? parsed.compactions : [];
        if (Array.isArray(parsed?.steps)) s.steps = parsed.steps;
        if (Array.isArray(parsed?.queue) && (!Array.isArray(s.queue) || s.queue.length === 0)) {
          s.queue = parsed.queue;
          if (typeof parsed?.queuePaused === 'boolean' && s.queue.length > 0) s._queueAutoPaused = parsed.queuePaused;
        }
        s.reviewAnnotations = normalizeReviewAnnotationsList(parsed?.reviewAnnotations);
        s.reviewSummary = String(parsed?.reviewSummary || '').trim();
        if (!s.sid && parsed?.sid) s.sid = String(parsed.sid);
        if (s.sid) {
          if (!Array.isArray(s.knownSids)) s.knownSids = [];
          if (!s.knownSids.includes(s.sid)) s.knownSids.push(s.sid);
        }
        if (!s.sid && !s._needsContextReplay) {
          s._needsContextReplay = evs.some((e) => e?.t === 'user' || e?.t === 'chunk');
        }
        if (parsed?.interruptedTurn && !s._interruptedTurnConsumed && !s.interruptedTurn) {
          s.interruptedTurn = parsed.interruptedTurn;
          s._hasInterruptedTurn = true;
        } else if (!parsed?.interruptedTurn) {
          s._hasInterruptedTurn = false;
        }
        if (Array.isArray(parsed?.subagents)) {
          if (!s.subagents) s.subagents = new Map();
          for (const rs of parsed.subagents) {
            const norm = normalizeStoredSubagent(rs);
            if (norm && !s.subagents.has(norm.id)) s.subagents.set(norm.id, norm);
          }
          s.subagentSeq = Math.max(s.subagentSeq || 0, s.subagents.size);
        }
      }
      delete s._loadError;
      s._eventsLoaded = true;
    } catch (e) {
      // 读取失败绝不置 _eventsLoaded=true，避免后续保存把完整磁盘记录覆写成空数组
      s._loadError = String(e?.message || e);
      log('[sessions:lazy-load]', s.id, s._loadError);
    }
    s._lastAccessAt = Date.now();
    trimInactiveLoadedSessions(s.id);
    return s;
  }

  function evictSessionEventsIfIdle(s) {
    if (!s || !s._eventsLoaded || !Array.isArray(s.events)) return false;
    if (dirtySessionIds.has(s.id)) return false;
    if (s.busy || isSessionTurnActive(s)) return false;
    if (s.asks?.size || (s.sse && s.sse.size > 0)) return false;
    if (countRunningSubagents(s) > 0) return false;
    if (s.events.length <= 120) return false;
    s._turnsCount = Array.isArray(s.userLog) ? s.userLog.length : (s._turnsCount || 0);
    s._visibleTurnsCount = countVisibleUserTurns(s.events);
    s._turnDayCounts = computeTurnDayCounts(s.events);
    s.events = [];
    s.userLog = [];
    s._eventsLoaded = false;
    return true;
  }

  function trimInactiveLoadedSessions(keepSid) {
    const loaded = [];
    for (const item of panelSessions.values()) {
      if (!item || item.id === keepSid || !item._eventsLoaded) continue;
      if (item.events?.length > 120) loaded.push(item);
    }
    if (loaded.length <= 4) return;
    loaded.sort((a, b) => Number(a._lastAccessAt || a.updatedAt || 0) - Number(b._lastAccessAt || b.updatedAt || 0));
    const overflow = loaded.length - 4;
    for (let i = 0; i < overflow; i++) {
      evictSessionEventsIfIdle(loaded[i]);
    }
  }

  let saveTimer = null;
  let indexDirty = false;
  let indexLocked = false;
  const dirtySessionIds = new Set();
  const deletedSessionIds = new Set();
  const dataRootDir = path.dirname(SESSIONS_DIR);
  const TOMBSTONES_FILE = path.join(dataRootDir, 'session-tombstones.json');
  const deletedTombstones = new Map(); // panelId -> { id, sid, ts }

  function loadTombstonesFromDisk() {
    try {
      if (!fs.existsSync(TOMBSTONES_FILE)) return;
      const arr = JSON.parse(fs.readFileSync(TOMBSTONES_FILE, 'utf8'));
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        const id = String(item?.id || '').trim();
        if (!id) continue;
        deletedTombstones.set(id, {
          id,
          sid: String(item?.sid || '').trim(),
          ts: Number(item?.ts || Date.now()),
        });
      }
    } catch { /* ignore */ }
  }

  function saveTombstonesToDisk() {
    try {
      if (deletedTombstones.size === 0) {
        if (fs.existsSync(TOMBSTONES_FILE)) fs.unlinkSync(TOMBSTONES_FILE);
        return;
      }
      writeFileAtomicSync(TOMBSTONES_FILE, JSON.stringify([...deletedTombstones.values()]));
    } catch (e) { log?.('[sessions:tombstones]', e?.message || e); }
  }

  function purgeKimiSessionArtifacts(sid) {
    const clean = String(sid || '').trim();
    if (!clean || !/^[A-Za-z0-9_-]{8,80}$/.test(clean)) return 0;
    const kimiSessionsRoot = path.join(dataRootDir, 'kimi-home', 'sessions');
    if (!fs.existsSync(kimiSessionsRoot)) return 0;
    let removed = 0;
    try {
      for (const hashEnt of fs.readdirSync(kimiSessionsRoot, { withFileTypes: true })) {
        if (!hashEnt.isDirectory()) continue;
        const target = path.join(kimiSessionsRoot, hashEnt.name, clean);
        if (fs.existsSync(target)) {
          fs.rmSync(target, { recursive: true, force: true });
          removed += 1;
        }
      }
    } catch (e) {
      log('[purge:kimi]', e?.message || e);
    }
    return removed;
  }

  function markSessionDeleted(panelId, { sid = '' } = {}) {
    const id = String(panelId || '').trim();
    if (!id) return;
    deletedSessionIds.add(id);
    dirtySessionIds.delete(id);
    const prev = deletedTombstones.get(id);
    deletedTombstones.set(id, {
      id,
      sid: String(sid || prev?.sid || '').trim(),
      ts: Date.now(),
    });
    saveTombstonesToDisk();
  }

  function drainSessionTombstones() {
    const spillsRoot = path.join(dataRootDir, 'tool-spills');
    const checkpointsRoot = path.join(dataRootDir, 'checkpoints');
    for (const delId of deletedSessionIds) {
      if (!deletedTombstones.has(delId)) {
        deletedTombstones.set(delId, { id: delId, sid: '', ts: Date.now() });
      }
    }
    deletedSessionIds.clear();
    if (!deletedTombstones.size) return;

    const removePathChecked = (p, recursive = false) => {
      if (!fs.existsSync(p)) return true;
      try {
        if (recursive) fs.rmSync(p, { recursive: true, force: true });
        else fs.unlinkSync(p);
      } catch { /* retry next pass */ }
      return !fs.existsSync(p);
    };

    for (const [delId, entry] of [...deletedTombstones.entries()]) {
      // 如果该会话已通过记忆胶囊恢复回活列表，跳过清理并移除墓碑
      if (panelSessions.has(delId)) {
        deletedTombstones.delete(delId);
        continue;
      }
      let allGone = true;
      if (!removePathChecked(path.join(SESSIONS_DIR, `${delId}.json`), false)) allGone = false;
      if (!removePathChecked(path.join(SESSIONS_DIR, `${delId}.media`), true)) allGone = false;
      const safeSeg = String(delId || '').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^\.+/, '').slice(0, 48);
      if (safeSeg) {
        if (!removePathChecked(path.join(spillsRoot, safeSeg), true)) allGone = false;
        if (!removePathChecked(path.join(checkpointsRoot, safeSeg), true)) allGone = false;
      }
      if (entry.sid) {
        purgeAgyConversation(entry.sid);
        purgeKimiSessionArtifacts(entry.sid);
      }
      // 超过 7 天的极端锁定条目不再无限重试
      if (allGone || (Date.now() - Number(entry.ts || 0)) > 7 * 86400 * 1000) {
        deletedTombstones.delete(delId);
      }
    }
    saveTombstonesToDisk();
  }

  function scheduleSaveSessions(sessionId) {
    indexDirty = true;
    if (sessionId) dirtySessionIds.add(sessionId);
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persistSessionsSync();
    }, 500);
  }

  function persistSessionsSync({ rethrow = false } = {}) {
    try {
      for (const sid of dirtySessionIds) {
        const s = panelSessions.get(sid);
        if (!s || s._eventsLoaded === false || s._loadError) continue;
        const bodyFile = path.join(SESSIONS_DIR, `${sid}.json`);
        writeFileAtomicSync(bodyFile, JSON.stringify(makeSessionBodyRecord(s)));
      }
      for (const s of panelSessions.values()) {
        if (s._eventsLoaded !== false && !s._loadError && s.interruptedTurn && !dirtySessionIds.has(s.id)) {
          const bodyFile = path.join(SESSIONS_DIR, `${s.id}.json`);
          writeFileAtomicSync(bodyFile, JSON.stringify(makeSessionBodyRecord(s)));
          indexDirty = true;
        }
      }
      dirtySessionIds.clear();

      // 索引损坏处于只读保护时拒绝覆盖磁盘索引，避免清空会话列表
      if (indexLocked) {
        log('[sessions:save] 跳过索引覆盖：sessions-index.json 已损坏并处于保护模式');
      } else if (indexDirty || !fs.existsSync(SESSIONS_INDEX_FILE)) {
        const indexArr = [...panelSessions.values()].map(makeSessionIndexRecord);
        writeFileAtomicSync(SESSIONS_INDEX_FILE, JSON.stringify(indexArr));
        indexDirty = false;
      }

      // 先原子写入新索引，再清理墓碑文件，防止崩溃导致已删会话复活成空壳
      drainSessionTombstones();
    } catch (e) {
      log('[sessions:save]', e.message);
      if (rethrow) throw e;
    }
  }

  function ensureLegacyPinnedOrders() {
    let maxOrder = 0;
    const missing = [];
    for (const s of panelSessions.values()) {
      if (!s.pinned) continue;
      if (Number.isFinite(Number(s.pinOrder))) {
        maxOrder = Math.max(maxOrder, Number(s.pinOrder));
      } else {
        missing.push(s);
      }
    }
    if (!missing.length) return;
    missing.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    for (const s of missing) {
      maxOrder += 1;
      s.pinOrder = maxOrder;
    }
    indexDirty = true;
  }

  function restoreSessions() {
    loadTombstonesFromDisk();
    try {
      if (fs.existsSync(SESSIONS_INDEX_FILE)) {
        const raw = fs.readFileSync(SESSIONS_INDEX_FILE, 'utf8');
        let arr;
        try {
          arr = JSON.parse(raw);
          if (!Array.isArray(arr)) throw new Error('sessions-index.json 不是数组');
        } catch (parseErr) {
          indexLocked = true;
          try { fs.copyFileSync(SESSIONS_INDEX_FILE, `${SESSIONS_INDEX_FILE}.corrupt-${Date.now()}`); } catch { /* ignore */ }
          log('[sessions:load-corrupt] 已备份损坏索引并进入只读保护模式:', parseErr?.message || parseErr);
          return;
        }
        for (const item of arr) {
          if (!item?.id) continue;
          panelSessions.set(item.id, buildRuntimeSession(item, null));
        }
        ensureLegacyPinnedOrders();
        drainSessionTombstones();
        return;
      }
      // 自动兼容迁移旧版单文件 data/sessions.json -> sessions-index.json + data/sessions/<id>.json
      if (!fs.existsSync(SESSIONS_FILE)) return;
      const arr = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        if (!item?.id) continue;
        const s = buildRuntimeSession(item, item);
        panelSessions.set(s.id, s);
        dirtySessionIds.add(s.id);
      }
      ensureLegacyPinnedOrders();
      indexDirty = true;
      persistSessionsSync();
      try { fs.unlinkSync(SESSIONS_FILE); } catch { /* ignore */ }
      log('[sessions:migrated]', panelSessions.size, 'session(s) to split storage');
    } catch (e) { log('[sessions:load]', e.message); }
  }

  function publicQueue(s) {
    return (s.queue || []).map((q) => ({
      id: q.id,
      text: q.hidden ? '继续处理刚才的提问回答' : (q.text || ''),
      ...(q.hidden ? { hidden: true } : {}),
      imagesCount: q.images?.length || 0,
      filesCount: q.files?.length || 0,
      queuedAt: q.queuedAt || Date.now(),
    }));
  }

  function countRunningSubagents(s) {
    if (!s?.subagents || !s.subagents.size) return 0;
    let n = 0;
    for (const sub of s.subagents.values()) {
      if (sub && sub.status === 'running') n += 1;
    }
    return n;
  }

  function getSessionPermIds(s) {
    const ids = [];
    if (s?.agent?.perm && s.sid) {
      for (const [permId, entry] of s.agent.perm) {
        if (typeof entry === 'function' || entry?.sid === s.sid) ids.push(permId);
      }
    }
    if (s?.customPerm) {
      for (const permId of s.customPerm.keys()) ids.push(permId);
    }
    return ids;
  }

  function getSessionAwaitingKind(s) {
    if (!s) return null;
    if (s.asks?.size) return 'answer';
    if (getSessionPermIds(s).length > 0) return 'approve';
    if (s.planWaiters?.size) return 'approve';
    if (Array.isArray(s.events) && s.events.length > 0) {
      const lastUserIdx = s.events.findLastIndex((e) => e?.t === 'user');
      const tail = lastUserIdx >= 0 ? s.events.slice(lastUserIdx + 1) : s.events;
      if (tail.some((e) => e?.t === 'ask' && e.chosenAnswer == null)) return 'answer';
      if (tail.some((e) => e?.t === 'plan_approval' && e.status === 'pending')) return 'approve';
    }
    return null;
  }

  function summary(s) {
    const runningSubagents = countRunningSubagents(s);
    const turnBusy = isSessionTurnActive(s);
    return {
      id: s.id, sid: s.sid, cwd: s.cwd, title: s.title,
      worktree: s.worktree || null,
      model: s.model, thought: s.thought, mode: s.mode,
      activeHarness: resolveHarnessForModelChoice(s.preferredModel || s.model || ''),
      pinned: Boolean(s.pinned),
      pinOrder: s.pinned && Number.isFinite(Number(s.pinOrder)) ? Number(s.pinOrder) : null,
      done: Boolean(s.done),
      emoji: s.emoji || '', unread: Boolean(s.unread),
      archived: Boolean(s.archived), archivedAt: s.archivedAt || null,
      busy: Boolean(turnBusy || runningSubagents > 0),
      compacting: Boolean(s._nativeCompacting || s._compactionInFlight || Number(s._kernelCompactingAt || 0) > 0),
      turnBusy,
      runningSubagents,
      turns: sessionTurnCount(s),
      visibleTurns: visibleTurnCount(s),
      awaitingKind: getSessionAwaitingKind(s),
      usageTotals: s.usageTotals || { inputTokens: 0, outputTokens: 0 },
      lastCtxUsed: Number(s.lastCtxUsed || 0),
      compactionCount: Array.isArray(s.compactions) ? s.compactions.length : 0,
      compactionStats: computeCompactionStats(s.compactions),
      goal: s.goal || null,
      queueCount: (s.queue || []).length,
      eventCount: Array.isArray(s.events) ? s.events.length : 0,
      eventSeq: Number(s._eventSeq || 0),
      eventDigest: sessionEventDigest(s),
      createdAt: s.createdAt, updatedAt: s.updatedAt || s.createdAt,
    };
  }

  const sessionListSse = new Set();
  let sessionsBroadcastTimer = null;

  function broadcastSessionsNow() {
    sessionsBroadcastTimer = null;
    if (!sessionListSse.size) return;
    const list = [...panelSessions.values()]
      .filter((s) => !s.archived)
      .sort(comparePanelSessions)
      .map(summary);
    broadcastSessionListEvent(sessionListSse, { t: 'sessions', bootId: BOOT_ID, data: list });
  }

  function notifySessionsListChanged() {
    if (!sessionListSse.size || sessionsBroadcastTimer) return;
    sessionsBroadcastTimer = setTimeout(broadcastSessionsNow, 120);
  }

  function purgeAgyConversation(conversationId) {
    const id = String(conversationId || '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      if (id) log('[purge] skip, bad id', id.slice(0, 40));
      return 0;
    }
    let removed = 0;
    const brain = path.join(AGY_DATA_DIR, 'brain', id);
    try {
      if (fs.existsSync(brain)) { fs.rmSync(brain, { recursive: true, force: true }); removed++; }
    } catch (e) { log('[purge:brain]', e.message); }
    for (const suffix of ['.db', '.db-wal', '.db-shm']) {
      const p = path.join(AGY_DATA_DIR, 'conversations', id + suffix);
      try {
        if (fs.existsSync(p)) { fs.rmSync(p, { force: true }); removed++; }
      } catch (e) { log('[purge:conv]', e.message); }
    }
    if (removed) log('[purge] removed', removed, 'artifact(s) for', id.slice(0, 8));
    return removed;
  }

  function saveSessionImages(sessionId, images) {
    if (!sessionId || !Array.isArray(images) || !images.length) return [];
    const mediaDir = path.join(SESSIONS_DIR, `${sessionId}.media`);
    const extMap = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/bmp': 'bmp',
      'image/avif': 'avif',
    };
    const refs = [];
    try { fs.mkdirSync(mediaDir, { recursive: true }); } catch { return refs; }
    images.forEach((im, idx) => {
      if (!im?.data || !im?.mimeType) return;
      // Always mint a unique server-side media ID so counters from different devices/reloads can never overwrite earlier images.
      const id = `img-${Date.now().toString(36)}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const mimeType = String(im.mimeType || 'image/png').split(';')[0].trim().toLowerCase();
      const ext = extMap[mimeType] || 'png';
      try {
        const buf = Buffer.from(String(im.data), 'base64');
        fs.writeFileSync(path.join(mediaDir, `${id}.${ext}`), buf);
        const ordinal = Number(im.ordinal) || (idx + 1);
        refs.push({
          id,
          ordinal,
          label: String(im.label || `图片 ${ordinal}`),
          name: String(im.name || `image-${ordinal}.${ext}`),
          mimeType,
          size: Number(im.size) || buf.length,
          url: `/api/session/${sessionId}/media/${id}`,
        });
      } catch { /* ignore broken base64 */ }
    });
    return refs;
  }

  const warmSlotToPanel = new Map();

  function bindWarmSlot(slotId, panelId) {
    const k = String(slotId || '').trim().toLowerCase();
    const v = String(panelId || '').trim();
    if (!k || !v) return;
    warmSlotToPanel.delete(k);
    warmSlotToPanel.set(k, v);
    while (warmSlotToPanel.size > 200) {
      const oldest = warmSlotToPanel.keys().next().value;
      if (oldest) warmSlotToPanel.delete(oldest);
      else break;
    }
  }

  function findSessionByRef(refId) {
    const clean = String(refId || '').trim().toLowerCase();
    if (!clean) return null;
    const mappedId = warmSlotToPanel.get(clean);
    if (mappedId && panelSessions.has(mappedId)) return panelSessions.get(mappedId);
    const exact = panelSessions.get(clean)
      || [...panelSessions.values()].find((x) => String(x.id || '').toLowerCase() === clean || String(x.sid || '').toLowerCase() === clean);
    if (exact) return exact;
    if (clean.length >= 8) {
      return [...panelSessions.values()].find((x) =>
        String(x.id || '').toLowerCase().startsWith(clean) || String(x.sid || '').toLowerCase().startsWith(clean)
      ) || null;
    }
    return null;
  }

  function scoreActiveMcpMatch(sessionObj, body) {
    const calls = sessionObj?._activeMcpCalls;
    if (!(calls instanceof Map) || calls.size === 0) return { score: 0, latestTs: 0 };
    const needles = [
      body?.title,
      body?.message,
      body?.question,
      Array.isArray(body?.questions) ? body.questions[0]?.question : '',
      body?.description,
      body?.prompt,
      body?.plan,
      body?.tool,
      body?.server,
    ]
      .map((v) => String(v || '').trim())
      .filter((v) => v.length >= 2);
    let bestScore = 0;
    let latestTs = 0;
    for (const entry of calls.values()) {
      if (!entry) continue;
      if (entry.ts > latestTs) latestTs = entry.ts;
      let sc = 1;
      const hay = `${entry.title || ''} ${entry.rawInputText || ''}`;
      for (const n of needles) {
        if (hay.includes(n.slice(0, 64))) sc += 10;
      }
      if (sc > bestScore) bestScore = sc;
    }
    return { score: bestScore, latestTs };
  }

  function resolveInternalSession(body = {}, opts = {}) {
    const b = body && typeof body === 'object' ? body : {};
    if (b.session) {
      // 显式指定了 session 时严格匹配，找不到直接返回 null 绝不兜底串台到其他活跃会话
      return findSessionByRef(b.session) || null;
    }
    const agentId = String(opts.agentId || b.agentId || b.agent_id || '').trim();
    if (agentId) {
      const bySub = [...panelSessions.values()].find((x) => x.subagents?.has(agentId));
      if (bySub) return bySub;
    }
    const reqPpid = Number(b.ppid || 0);
    const reqCwd = b.cwd && validCwd(b.cwd) ? path.resolve(String(b.cwd)).toLowerCase() : '';
    // 双 ACP 架构下 Antigravity 与 Kimi Code（custom:*）均通过同一套 MCP 回调接入，全部纳入活跃会话候选
    const activeAcp = [...panelSessions.values()].filter((x) => isSessionTurnActive(x));

    let pool = activeAcp;
    if (reqPpid > 0) {
      const byPid = pool.filter((x) => x.agent?.proc?.pid === reqPpid);
      if (byPid.length) pool = byPid;
    }
    if (reqCwd && pool.length > 0) {
      const byCwd = pool.filter((x) => x.cwd && path.resolve(String(x.cwd)).toLowerCase() === reqCwd);
      if (byCwd.length) pool = byCwd;
    }

    if (pool.length === 1) return pool[0];
    if (pool.length > 1) {
      let best = null;
      let bestKey = [-1, -1];
      for (const s of pool) {
        const { score, latestTs } = scoreActiveMcpMatch(s, b);
        if (score > bestKey[0] || (score === bestKey[0] && latestTs > bestKey[1])) {
          best = s;
          bestKey = [score, latestTs];
        }
      }
      if (best && bestKey[0] > 0) return best;
      return pool.slice().sort((a, z) => Number(z.updatedAt || 0) - Number(a.updatedAt || 0))[0] || null;
    }

    if (opts.allowIdleFallback) {
      const all = [...panelSessions.values()];
      const byPid = reqPpid > 0 ? all.filter((x) => x.agent?.proc?.pid === reqPpid) : [];
      if (byPid.length) return byPid.sort((a, z) => Number(z.updatedAt || 0) - Number(a.updatedAt || 0))[0];
      const byCwd = reqCwd ? all.filter((x) => x.cwd && path.resolve(String(x.cwd)).toLowerCase() === reqCwd) : [];
      if (byCwd.length) return byCwd.sort((a, z) => Number(z.updatedAt || 0) - Number(a.updatedAt || 0))[0];
      const anyActive = all.find((x) => isSessionTurnActive(x));
      if (anyActive) return anyActive;
    }
    return null;
  }

  function readSessionContext(refId, opts = {}) {
    const target = findSessionByRef(refId);
    if (!target) {
      return { ok: false, error: `未找到 Session ID 为 ${String(refId || '').trim()} 的历史会话（可能已被删除）` };
    }
    ensureSessionLoaded(target);
    if (target._loadError) {
      return { ok: false, error: `会话文件读取失败或已损坏：${target._loadError}` };
    }
    const allTurns = coalesceHistoryTurns(target.events);
    const query = String(opts.query || '').trim().toLowerCase();
    const maxTurns = Math.max(1, Math.min(60, Number(opts.maxTurns || opts.max_turns || 20) || 20));
    const maxChars = Math.max(1000, Math.min(40000, Number(opts.maxChars || 20000) || 20000));

    let selected = allTurns;
    if (query) {
      selected = allTurns.filter((t) =>
        String(t.user || '').toLowerCase().includes(query) || String(t.assistant || '').toLowerCase().includes(query)
      );
    }
    const hasFrom = opts.fromTurn !== undefined && opts.fromTurn !== null && opts.fromTurn !== '';
    if (hasFrom) {
      const startIdx = Math.max(0, Number(opts.fromTurn) || 0);
      selected = selected.slice(startIdx, startIdx + maxTurns);
    } else {
      selected = selected.slice(-maxTurns);
    }

    const perUserCap = selected.length > 8 ? 900 : 1800;
    const perAsstCap = selected.length > 8 ? 1400 : 2800;
    const turnsOut = [];
    let usedChars = 0;
    for (const t of selected) {
      const uTxt = String(t.user || '').trim().slice(0, perUserCap);
      const aTxt = String(t.assistant || '').trim().slice(0, perAsstCap);
      const addLen = uTxt.length + aTxt.length + 32;
      if (usedChars + addLen > maxChars && turnsOut.length > 0) break;
      usedChars += addLen;
      turnsOut.push({
        turn: t.turnIndex + 1,
        user: uTxt,
        assistant: aTxt,
        tools: (t.tools || []).slice(-12).map((tool) => ({
          title: String(tool.title || tool.toolName || '工具').slice(0, 160),
          status: tool.status || 'completed',
          output: String(tool.rawOutput || '').slice(0, 500),
        })),
      });
    }
    const compactions = Array.isArray(target.compactions) ? target.compactions : [];
    const latestComp = compactions[compactions.length - 1] || null;

    return {
      ok: true,
      session: {
        id: target.id,
        title: target.title || '新会话',
        cwd: target.cwd || '',
        model: target.model || '',
        archived: Boolean(target.archived),
        createdAt: target.createdAt || null,
        updatedAt: target.updatedAt || null,
      },
      totalTurns: allTurns.length,
      returnedTurns: turnsOut.length,
      compactionSummary: latestComp?.summary ? String(latestComp.summary).slice(0, 3000) : '',
      turns: turnsOut,
    };
  }

  function buildReferencedSessionsContext(currentSession, rawText) {
    const text = String(rawText || '');
    if (!text) return '';
    const matches = text.match(/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\bsession_[A-Za-z0-9_-]{8,64}\b)/gi);
    if (!matches || !matches.length) return '';
    const seen = new Set();
    const blocks = [];
    for (const rawId of matches) {
      const key = rawId.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (currentSession && (String(currentSession.id || '').toLowerCase() === key || String(currentSession.sid || '').toLowerCase() === key)) {
        continue;
      }
      const target = findSessionByRef(key);
      if (!target) continue;
      if (currentSession && target.id === currentSession.id) continue;
      const data = readSessionContext(target.id, { maxTurns: 16, maxChars: 14000 });
      if (!data.ok) continue;
      const lines = [
        `[系统已自动读取用户引用的历史会话（Session ID: ${data.session.id}）]`,
        `标题：${data.session.title}｜工作区：${data.session.cwd || '默认'}｜总回合数：${data.totalTurns}${data.session.archived ? '｜状态：已归档' : ''}`,
      ];
      if (data.compactionSummary) {
        lines.push(`早期对话摘要：\n${data.compactionSummary}`);
      }
      if (data.turns.length) {
        lines.push(`最近 ${data.turns.length} 个回合内容：`);
        for (const t of data.turns) {
          if (t.user) lines.push(`用户#${t.turn}: ${t.user}`);
          if (t.assistant) lines.push(`助手#${t.turn}: ${t.assistant}`);
        }
      } else {
        lines.push('（该会话暂无历史消息内容）');
      }
      if (data.totalTurns > data.turns.length) {
        lines.push(`（以上展示最近 ${data.turns.length}/${data.totalTurns} 个回合，如需查看更早回合或按关键词检索，请调用 read_session 工具）`);
      }
      blocks.push(lines.join('\n'));
      if (blocks.length >= 3) break;
    }
    if (!blocks.length) return '';
    return `${blocks.join('\n\n')}\n\n[当前用户输入]\n`;
  }

  const inspectSessionContext = createSessionContextInspector({
    settings,
    validCwd,
    resolveModelMaxContext,
    ensureSessionLoaded,
    effectiveDataDir,
  });

  const searchAllSessions = createSessionGlobalSearch({
    panelSessions,
    SESSIONS_DIR,
  });

  return {
    panelSessions,
    dirtySessionIds,
    deletedSessionIds,
    sessionListSse,
    ensureSessionLoaded,
    scheduleSaveSessions,
    persistSessionsSync,
    restoreSessions,
    publicQueue,
    countRunningSubagents,
    getSessionPermIds,
    getSessionAwaitingKind,
    summary,
    broadcastSessionsNow,
    notifySessionsListChanged,
    purgeAgyConversation,
    purgeKimiSessionArtifacts,
    markSessionDeleted,
    saveSessionImages,
    bindWarmSlot,
    findSessionByRef,
    resolveInternalSession,
    readSessionContext,
    buildReferencedSessionsContext,
    inspectSessionContext,
    searchAllSessions,
    evictSessionEventsIfIdle,
    serializeSessionBody: makeSessionBodyRecord,
    adoptStoredSession(item, loadedBody) {
      if (!item?.id || panelSessions.has(item.id)) return null;
      const runtime = buildRuntimeSession({ ...item, sid: null }, { ...loadedBody, sid: null });
      runtime.sid = null;
      runtime.agent = null;
      runtime._needsContextReplay = runtime.events.length > 0;
      panelSessions.set(runtime.id, runtime);
      deletedSessionIds.delete(runtime.id);
      if (deletedTombstones.delete(runtime.id)) {
        saveTombstonesToDisk();
      }
      dirtySessionIds.add(runtime.id);
      indexDirty = true;
      try {
        persistSessionsSync({ rethrow: true });
      } catch (e) {
        panelSessions.delete(runtime.id);
        dirtySessionIds.delete(runtime.id);
        throw e;
      }
      notifySessionsListChanged();
      return runtime;
    },
  };
}
