import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { diffLineOps, diffLineStats, formatUnifiedDiffHunks } from './line-diff.mjs';
import { resolveModelCompactLimit } from './model-catalog.mjs';
import { resolveHarnessForModelChoice } from './harness.mjs';
import { inspectCliContextLedger } from './cli-context-ledger.mjs';

const MAX_TOOL_TEXT_CHARS = 128 * 1024;
const MAX_STORED_TOOL_TEXT_CHARS = 16 * 1024;

// 删除会话时把 agy 自己存的会话文件一并清掉（brain 目录 + conversations 数据库）
export const AGY_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');

export function trimStoredToolText(val) {
  if (typeof val !== 'string' || val.length <= MAX_STORED_TOOL_TEXT_CHARS) return val;
  const omitted = val.length - MAX_STORED_TOOL_TEXT_CHARS;
  return val.slice(0, MAX_STORED_TOOL_TEXT_CHARS) + `\n…[历史记录已省略 ${omitted} 字符，完整内容请查看工作目录]`;
}

export function compactStoredDiffEntry(d) {
  if (!d || typeof d !== 'object') return d;
  if (d.diff != null && d.oldText == null && d.newText == null) {
    return {
      path: d.path,
      diff: trimStoredToolText(String(d.diff)),
      ...(d.added != null ? { added: Number(d.added) } : {}),
      ...(d.removed != null ? { removed: Number(d.removed) } : {}),
    };
  }
  const oldStr = String(d.oldText ?? '');
  const newStr = String(d.newText ?? '');
  if (oldStr.length + newStr.length <= 4096) {
    return { path: d.path, oldText: oldStr, newText: newStr };
  }
  const { added, removed } = diffLineStats(oldStr, newStr);
  const ops = diffLineOps(oldStr, newStr);
  const unified = formatUnifiedDiffHunks(ops, 3);
  return {
    path: d.path,
    diff: trimStoredToolText(unified),
    added,
    removed,
  };
}

export function measureToolDiffsChars(diffs) {
  if (!Array.isArray(diffs) || !diffs.length) return 0;
  let total = 0;
  for (const d of diffs) {
    if (!d || typeof d !== 'object') continue;
    total += String(d.path || '').length;
    if (d.diff != null) total += String(d.diff).length;
    else total += String(d.oldText ?? '').length + String(d.newText ?? '').length;
  }
  return total;
}

export function compactStoredDiffs(diffs) {
  if (!Array.isArray(diffs) || !diffs.length) return undefined;
  return diffs.map(compactStoredDiffEntry);
}

export function compactToolEventInPlace(ev) {
  if (!ev || ev.t !== 'tool') return false;
  let changed = false;
  if (Array.isArray(ev.diffs) && ev.diffs.length) {
    const rawDiffChars = measureToolDiffsChars(ev.diffs);
    if (rawDiffChars > Number(ev.diffsChars || 0)) ev.diffsChars = rawDiffChars;
    const needsDiffCompact = ev.diffs.some((d) => (d?.oldText != null || d?.newText != null)
      && (String(d.oldText || '').length + String(d.newText || '').length > 4096));
    if (needsDiffCompact) {
      ev.diffs = compactStoredDiffs(ev.diffs);
      changed = true;
    }
  }
  if (typeof ev.rawOutput === 'string' && ev.rawOutput.length > MAX_STORED_TOOL_TEXT_CHARS) {
    if (ev.rawOutput.length > Number(ev.rawOutputChars || 0)) ev.rawOutputChars = ev.rawOutput.length;
    ev.rawOutput = trimStoredToolText(ev.rawOutput);
    changed = true;
  }
  if (typeof ev.rawInput === 'string' && ev.rawInput.length > MAX_STORED_TOOL_TEXT_CHARS) {
    if (ev.rawInput.length > Number(ev.rawInputChars || 0)) ev.rawInputChars = ev.rawInput.length;
    ev.rawInput = trimStoredToolText(ev.rawInput);
    changed = true;
  }
  return changed;
}

function findTurnBoundaryStart(events, targetIdx, maxBackwardSpan = 160) {
  if (targetIdx <= 0) return 0;
  const floor = Math.max(0, targetIdx - maxBackwardSpan);
  for (let i = targetIdx; i >= floor; i--) {
    if (events[i]?.t === 'user') return i;
  }
  for (let i = targetIdx; i < events.length; i++) {
    if (events[i]?.t === 'user') return i;
  }
  return targetIdx;
}

function findTurnBoundaryBeforeOrAt(events, idx) {
  for (let i = Math.min(idx, events.length - 1); i >= 0; i--) {
    if (events[i]?.t === 'user') return i;
  }
  return 0;
}

function isHiddenSystemUserEvent(ev) {
  if (!ev || ev.t !== 'user') return false;
  if (ev.hidden || ev.isAutoResume) return true;
  const rawLabel = ev.rawText !== undefined ? ev.rawText : (ev.text || '');
  const text = String(rawLabel || '').trim().replace(/\s+/g, ' ').slice(0, 140);
  return /^\[系统提示：服务刚发生重启/.test(text);
}

// Strip internal prompt-only replay payload before serving stored history to browser snapshots/pagination.
function toClientHistoryEvent(ev) {
  if (!ev || typeof ev !== 'object' || ev.modelOutput === undefined) return ev;
  const { modelOutput: _promptOnlyModelOutput, ...pubEv } = ev;
  return pubEv;
}

export function sliceSessionTailEvents(events, tailLimit, tailTurns = 0) {
  const list = Array.isArray(events) ? events.map(toClientHistoryEvent) : [];
  const totalEvents = list.length;
  let totalUserTurns = 0;
  let lastDoneEv = null;
  const metricTurns = [];
  const turnOutline = [];
  for (let i = 0; i < totalEvents; i++) {
    const ev = list[i];
    if (ev?.t === 'user') {
      const rawLabel = ev.rawText !== undefined ? ev.rawText : (ev.text || '');
      const text = String(rawLabel || '').trim().replace(/\s+/g, ' ').slice(0, 140);
      const isHiddenSys = isHiddenSystemUserEvent(ev);
      turnOutline.push({
        turnIndex: totalUserTurns,
        eventIndex: i,
        msgId: ev.msgId ? String(ev.msgId) : '',
        ts: Number(ev.ts || 0),
        text,
        ...(isHiddenSys ? { hidden: true } : {}),
      });
      totalUserTurns++;
    } else if (ev?.t === 'done') {
      lastDoneEv = ev;
      if (ev.meta && (ev.meta.ttftMs != null || ev.meta.decodeTokens > 0 || ev.meta.outTokens > 0)) {
        metricTurns.push(ev.meta);
      }
    }
  }
  const keepTurns = Math.max(0, Math.floor(Number(tailTurns) || 0));
  if (keepTurns > 0 && (!tailLimit || tailLimit <= 0)) {
    const visibleIndices = [];
    for (let k = 0; k < turnOutline.length; k++) {
      if (!turnOutline[k].hidden) visibleIndices.push(k);
    }
    if (visibleIndices.length <= keepTurns) {
      return {
        events: list,
        eventsOffset: 0,
        hasMoreHistory: false,
        totalEvents,
        totalUserTurns,
        omittedUserTurns: 0,
        lastDoneEv,
        metricTurns,
        turnOutline,
      };
    }
    const keepFromIdx = visibleIndices[visibleIndices.length - keepTurns];
    const startIdx = Math.max(0, Number(turnOutline[keepFromIdx]?.eventIndex ?? 0));
    return {
      events: list.slice(startIdx),
      eventsOffset: startIdx,
      hasMoreHistory: startIdx > 0,
      totalEvents,
      totalUserTurns,
      omittedUserTurns: startIdx > 0 ? keepFromIdx : 0,
      lastDoneEv,
      metricTurns,
      turnOutline,
    };
  }
  if (!tailLimit || tailLimit <= 0 || totalEvents <= tailLimit) {
    return {
      events: list,
      eventsOffset: 0,
      hasMoreHistory: false,
      totalEvents,
      totalUserTurns,
      omittedUserTurns: 0,
      lastDoneEv,
      metricTurns,
      turnOutline,
    };
  }
  const rawStart = Math.max(0, totalEvents - tailLimit);
  const startIdx = findTurnBoundaryStart(list, rawStart, Math.min(600, tailLimit * 3));
  let omittedUserTurns = 0;
  for (let i = 0; i < startIdx; i++) {
    if (list[i]?.t === 'user') omittedUserTurns++;
  }
  return {
    events: list.slice(startIdx),
    eventsOffset: startIdx,
    hasMoreHistory: startIdx > 0,
    totalEvents,
    totalUserTurns,
    omittedUserTurns,
    lastDoneEv,
    metricTurns,
    turnOutline,
  };
}

export function sliceSessionHistoryBefore(events, beforeIdx, limit, targetIdx = null, turns = 0) {
  const list = Array.isArray(events) ? events.map(toClientHistoryEvent) : [];
  const endIdx = Math.max(0, Math.min(list.length, Number(beforeIdx) || 0));
  const batchSize = Math.max(50, Math.min(1000, Number(limit) || 250));
  const requestedTurns = Math.max(0, Math.min(50, Math.floor(Number(turns) || 0)));
  if (endIdx <= 0) {
    return { events: [], eventsOffset: 0, hasMoreHistory: false, omittedUserTurns: 0 };
  }
  const target = (targetIdx != null && Number.isFinite(Number(targetIdx)))
    ? Math.max(0, Math.floor(Number(targetIdx)))
    : null;
  let startIdx = 0;
  if (requestedTurns > 0 && target === null) {
    let visibleFound = 0;
    let foundIdx = -1;
    for (let i = endIdx - 1; i >= 0; i--) {
      const ev = list[i];
      if (ev?.t === 'user' && !isHiddenSystemUserEvent(ev)) {
        visibleFound += 1;
        if (visibleFound >= requestedTurns) {
          foundIdx = i;
          break;
        }
      }
    }
    if (foundIdx <= 0) {
      startIdx = 0;
    } else {
      // Avoid leaving a non-zero offset when only hidden/preamble events remain before foundIdx
      let hasEarlierVisible = false;
      for (let i = foundIdx - 1; i >= 0; i--) {
        if (list[i]?.t === 'user' && !isHiddenSystemUserEvent(list[i])) {
          hasEarlierVisible = true;
          break;
        }
      }
      startIdx = hasEarlierVisible ? foundIdx : 0;
    }
  } else if (target !== null && target < endIdx && (endIdx - target) <= 1000) {
    startIdx = target <= 24 ? 0 : findTurnBoundaryBeforeOrAt(list, target);
  } else {
    const effectiveSpan = (target !== null && target < endIdx) ? 1000 : batchSize;
    const rawStart = Math.max(0, endIdx - effectiveSpan);
    if (rawStart <= 24) {
      startIdx = 0;
    } else {
      const span = Math.min(180, effectiveSpan);
      const floor = Math.max(0, rawStart - span);
      let found = -1;
      for (let i = rawStart; i >= floor; i--) {
        if (list[i]?.t === 'user') { found = i; break; }
      }
      if (found < 0) {
        for (let i = rawStart + 1; i < endIdx; i++) {
          if (list[i]?.t === 'user') { found = i; break; }
        }
      }
      if (found < 0) {
        found = floor > 0 ? findTurnBoundaryBeforeOrAt(list, floor - 1) : 0;
      }
      startIdx = found;
    }
  }
  if (startIdx >= endIdx) startIdx = Math.max(0, endIdx - 1);
  let omittedUserTurns = 0;
  for (let i = 0; i < startIdx; i++) {
    if (list[i]?.t === 'user') omittedUserTurns++;
  }
  return {
    events: list.slice(startIdx, endIdx),
    eventsOffset: startIdx,
    hasMoreHistory: startIdx > 0,
    omittedUserTurns,
  };
}

export function trimToolText(val) {
  if (typeof val !== 'string' || val.length <= MAX_TOOL_TEXT_CHARS) return val;
  return val.slice(0, MAX_TOOL_TEXT_CHARS) + '\n…[已截断超长输出，完整内容未全量落盘]';
}

export function sessionTurnCount(s) {
  return s._eventsLoaded ? s.userLog.length : Number(s._turnsCount ?? s.userLog.length ?? 0);
}

// 用户看得见的轮次数：隐藏的自动续跑轮不计入。
// 注意 goal.startTurnIndex 等内部边界仍必须用 sessionTurnCount（与 userLog.length 同单位），不可混用。
export function countVisibleUserTurns(events) {
  if (!Array.isArray(events)) return 0;
  let n = 0;
  for (const ev of events) {
    if (ev?.t === 'user' && !isHiddenSystemUserEvent(ev)) n += 1;
  }
  return n;
}

export function visibleTurnCount(s) {
  if (!s) return 0;
  if (s._eventsLoaded && Array.isArray(s.events)) return countVisibleUserTurns(s.events);
  return Number(s._visibleTurnsCount ?? s._turnsCount ?? (Array.isArray(s.userLog) ? s.userLog.length : 0));
}

const PSEUDO_TOOL_LINE_RE = /(^|\n)\s*\[工具[:：]\s*(?:运行命令|读取|编辑|写入|创建|列出目录|搜索|桌面|run_command|read_file|write_file|edit_file|list_dir|search_files)[^\n]*/gi;
function stripPseudoToolLines(text) {
  return String(text || '').replace(PSEUDO_TOOL_LINE_RE, '$1').replace(/\n{3,}/g, '\n\n').trim();
}

// 全项目唯一的 token 估算口径（按字符类别）：ASCII 约 4 字符/token，其他拼音文字与符号约 2 字符/token，
// 中日韩文字与全角符号约 1 token/字，emoji 等辅助平面字符约 2 token/个
export function estimateTextTokens(str) {
  const s = String(str || '');
  if (!s) return 0;
  let ascii = 0;
  let narrow = 0;
  let wide = 0;
  let astral = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 0x80) ascii += 1;
    else if (c >= 0xd800 && c <= 0xdbff) { astral += 1; i += 1; }
    else if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) wide += 1;
    else narrow += 1;
  }
  return Math.ceil(ascii / 4 + narrow / 2 + wide + astral * 2);
}

export function coalesceHistoryTurns(events, maxLen = null) {
  const slice = typeof maxLen === 'number' ? events.slice(0, maxLen) : events;
  const turns = [];
  let cur = null;
  for (const ev of slice) {
    if (ev.t === 'user') {
      cur = { turnIndex: turns.length, msgId: ev.msgId ? String(ev.msgId) : '', user: String(ev.text || ''), assistant: '', tools: [] };
      turns.push(cur);
    } else if (ev.t === 'chunk' && ev.text) {
      if (!cur) {
        cur = { turnIndex: 0, msgId: '', user: '', assistant: '', tools: [] };
        turns.push(cur);
      }
      cur.assistant += ev.text;
    } else if (ev.t === 'tool' && cur) {
      cur.tools.push(ev);
    }
  }
  for (const turn of turns) turn.assistant = stripPseudoToolLines(turn.assistant);
  return turns;
}

/**
 * 解析压缩记录在当前轮次数组中的起始下标：优先按稳定的 `beforeMsgId` 定位，
 * 防止历史事件超过 3000 条头部裁剪后 `beforeTurnIndex` 漂移错位；无 `beforeMsgId` 时回退 `beforeTurnIndex`。
 */
export function resolveCompactionStartTurnIndex(allTurns, compaction) {
  if (!compaction) return 0;
  const list = Array.isArray(allTurns) ? allTurns : [];
  const targetMsgId = String(compaction.beforeMsgId || '').trim();
  if (targetMsgId) {
    const hit = list.find((t) => t && t.msgId && String(t.msgId) === targetMsgId);
    if (hit) return Number(hit.turnIndex || 0);
  }
  return Math.max(0, Number(compaction.beforeTurnIndex || 0));
}

export function computeCompactionStats(compactions) {
  const list = Array.isArray(compactions) ? compactions : [];
  let manual = 0;
  for (const c of list) {
    if (c?.source === 'manual') manual += 1;
  }
  const latest = list.length ? list[list.length - 1] : null;
  return {
    count: list.length,
    auto: Math.max(0, list.length - manual),
    manual,
    last: latest ? {
      ts: Number(latest.ts || 0),
      source: latest.source || 'auto',
      method: latest.method || '',
      modelUsed: String(latest.modelUsed || ''),
      nativeHarness: String(latest.nativeHarness || ''),
      beforeUsed: Number(latest.beforeUsed || 0),
      afterUsed: Number(latest.afterUsed || 0),
      ...(latest.estimatedAfter ? { estimatedAfter: true } : {}),
    } : null,
  };
}

// 内核自发压缩（非网关发起）记入 s.compactions 时，完整继承上一条网关压缩的 summary / 截断游标，
// 保证 resolveCompactionStartTurnIndex 与上下文回放内容不受计数条目影响；undoable=false 表示内核已原地改写不可由网关撤销。
export function appendKernelCompactionRecord(s, { beforeUsed = 0, afterUsed = 0 } = {}) {
  if (!s) return null;
  const compactions = Array.isArray(s.compactions) ? s.compactions : (s.compactions = []);
  const prev = compactions.length ? compactions[compactions.length - 1] : null;
  const rec = {
    id: 'cmp_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10),
    beforeTurnIndex: Number(prev?.beforeTurnIndex || 0),
    ...(prev?.beforeMsgId ? { beforeMsgId: prev.beforeMsgId } : {}),
    summary: String(prev?.summary || ''),
    ...(prev?.tailPruned ? { tailPruned: true } : {}),
    beforeUsed: Math.max(0, Number(beforeUsed || 0)),
    afterUsed: Math.max(0, Number(afterUsed || 0)),
    estimatedAfter: false,
    method: 'kernel',
    source: 'auto',
    kernelTriggered: true,
    nativeHarness: String(s._sessionHarness || s.harness || ''),
    undoable: false,
    modelUsed: String(s.model || ''),
    durationMs: 0,
    compactedTurns: Number(prev?.compactedTurns || 0),
    keptTurns: Number(prev?.keptTurns || 0),
    ts: Date.now(),
  };
  compactions.push(rec);
  return rec;
}

function extractToolFilePath(tl) {
  const rawPath = tl?.path
    || (tl?.rawInput && typeof tl.rawInput === 'object' ? (tl.rawInput.path || tl.rawInput.file_path) : '')
    || (Array.isArray(tl?.diffs) && tl.diffs[0]?.path) || '';
  return typeof rawPath === 'string' ? rawPath.trim() : '';
}

function slimArchivedToolInput(rawInput) {
  if (!rawInput || typeof rawInput !== 'object') {
    const str = typeof rawInput === 'string' ? rawInput : '';
    return str.length > 400 ? { _archived: true, preview: str.slice(0, 120) } : rawInput;
  }
  const slim = {};
  for (const key of ['path', 'file_path', 'pattern', 'query', 'agent_id', 'session_id', 'job_id']) {
    if (typeof rawInput[key] === 'string' && rawInput[key].length <= 240) slim[key] = rawInput[key];
  }
  if (typeof rawInput.command === 'string') slim.command = rawInput.command.slice(0, 120);
  const rawLen = JSON.stringify(rawInput).length;
  slim._archived = true;
  slim._archivedChars = rawLen;
  return slim;
}

/**
 * Tool Observation Masking (Manus / Claude Code Microcompact style):
 * Keeps the most recent `keepRecentTools` tool results verbatim for working memory, and archives
 * older bulky tool outputs, large tool inputs (write/edit payloads) and diffs into compact stubs.
 * Never mutates persisted session events, so UI timelines and undo remain lossless.
 */
export function pruneRetainedTailToolOutputs(turns, {
  keepRecentTools = 4,
  minCharsToPrune = 600,
  recentMaxChars = 5000,
  tailChars = 400,
} = {}) {
  const list = Array.isArray(turns) ? turns : [];
  const allTools = [];
  for (const t of list) {
    for (const tl of (Array.isArray(t?.tools) ? t.tools : [])) {
      if (tl && typeof tl === 'object') allTools.push(tl);
    }
  }
  const protectedSet = new Set(allTools.slice(-Math.max(1, Number(keepRecentTools) || 4)));
  let prunedCount = 0;
  const nextTurns = list.map((t) => {
    if (!Array.isArray(t?.tools) || !t.tools.length) return t;
    let turnChanged = false;
    const nextTools = t.tools.map((tl) => {
      if (!tl) return tl;
      const raw = typeof tl.rawOutput === 'string' ? tl.rawOutput : '';
      const filePath = extractToolFilePath(tl);
      const label = String(tl.toolName || tl.title || 'tool').replace(/\s+/g, ' ').trim().slice(0, 80);

      if (protectedSet.has(tl)) {
        if (raw.length > recentMaxChars && !raw.includes('[近期大输出头尾保留]')) {
          const headLen = 1800;
          const tailLen = 1200;
          const nextOutput = `${raw.slice(0, headLen)}\n\n…[近期大输出头尾保留：原 ${raw.length} 字符，已省略中段 ${raw.length - headLen - tailLen} 字符${filePath ? `；完整内容可重新读取 ${filePath}` : ''}]…\n\n${raw.slice(-tailLen)}`;
          prunedCount += 1;
          turnChanged = true;
          return { ...tl, rawOutput: nextOutput, rawOutputChars: nextOutput.length };
        }
        return tl;
      }
      if (tl.observationMasked) return tl;

      const isErr = ['failed', 'error'].includes(String(tl.status || '').toLowerCase());

      let nextOutput = raw;
      if (isErr && raw.length > tailChars + 160) {
        nextOutput = `[旧工具报错已归档 · ${label}${filePath ? ` ${filePath}` : ''} · 原 ${raw.length} 字符]\n…${raw.slice(-tailChars)}`;
      } else if (!isErr && raw.length >= minCharsToPrune && !raw.includes('[上下文压缩剪枝')) {
        const pointer = filePath
          ? `；文件 ${filePath} 已在工作区，如需原文细节请重新读取`
          : '；关键结论见对话与交接摘要';
        nextOutput = `[旧工具输出已归档] ${label}${filePath ? ` (${filePath})` : ''} → 已完成（原 ${raw.length} 字符）${pointer}。`;
      }

      let nextInput = tl.rawInput;
      if (tl.rawInput && JSON.stringify(tl.rawInput).length > 400) {
        nextInput = slimArchivedToolInput(tl.rawInput);
      }
      const nextDiffs = Array.isArray(tl.diffs) && tl.diffs.length
        ? tl.diffs.map((d) => ({ path: String(d?.path || '') })).filter((d) => d.path)
        : tl.diffs;
      const nextDetail = typeof tl.detail === 'string' && tl.detail.length > 200 ? tl.detail.slice(0, 120) : tl.detail;

      const outputChanged = nextOutput !== raw;
      const inputChanged = nextInput !== tl.rawInput;
      const diffsChanged = nextDiffs !== tl.diffs;
      const detailChanged = nextDetail !== tl.detail;
      if (!outputChanged && !inputChanged && !diffsChanged && !detailChanged) return tl;

      prunedCount += 1;
      turnChanged = true;
      return {
        ...tl,
        rawOutput: nextOutput,
        rawOutputChars: outputChanged ? nextOutput.length : Number(tl.rawOutputChars || raw.length),
        ...(inputChanged ? { rawInput: nextInput, rawInputChars: JSON.stringify(nextInput).length } : {}),
        ...(diffsChanged ? { diffs: nextDiffs, diffsChars: 0 } : {}),
        ...(detailChanged ? { detail: nextDetail } : {}),
        observationMasked: true,
      };
    });
    return turnChanged ? { ...t, tools: nextTools } : t;
  });
  return { turns: prunedCount > 0 ? nextTurns : list, prunedCount };
}

/** Estimate token usage breakdown across context categories for UI inspection. */
export function createSessionContextInspector({
  settings,
  validCwd,
  resolveModelMaxContext,
  ensureSessionLoaded,
  effectiveDataDir,
}) {
  return function inspectSessionContext(s, { buildUserNotes, buildEnabledSkillsNote, cwd: overrideCwd, model: overrideModel, dataDir: overrideDataDir, agyDataDir: overrideAgyDataDir } = {}) {
    if (s) ensureSessionLoaded(s);
    const targetCwd = s?.cwd || (validCwd(overrideCwd) ? overrideCwd : settings.cwd);
    const targetModel = overrideModel || s?.model || settings.defaultModel || '';
    const maxContext = resolveModelMaxContext(targetModel);
    const autoCompactTokens = resolveModelCompactLimit(targetModel, maxContext, settings?.customProviders || []);

    const activeHarness = resolveHarnessForModelChoice(targetModel);
    const rulesText = typeof buildUserNotes === 'function'
      ? buildUserNotes(true, {
        sessionId: s?.id || null,
        cwd: targetCwd,
        harness: activeHarness,
        planMode: s?.mode === 'plan',
      })
      : '';
    const skillsText = typeof buildEnabledSkillsNote === 'function'
      ? buildEnabledSkillsNote(targetCwd, { excludeNativeCli: true, harness: activeHarness })
      : '';

    const rulesTokens = estimateTextTokens(rulesText);
    const skillsTokens = estimateTextTokens(skillsText);

    const compactions = Array.isArray(s?.compactions) ? s.compactions : [];
    const latestComp = compactions[compactions.length - 1] || null;
    const events = Array.isArray(s?.events) ? s.events : [];
    const allTurns = coalesceHistoryTurns(events);
    const startIdx = resolveCompactionStartTurnIndex(allTurns, latestComp);
    const rawActiveTurns = allTurns.filter((t) => t.turnIndex >= startIdx);

    const scaleSubset = (parts, budget) => {
      const sum = parts.reduce((acc, v) => acc + v, 0);
      if (!(budget >= 0 && sum > budget && sum > 0)) return parts.slice();
      if (budget === 0) return new Array(parts.length).fill(0);
      const scale = budget / sum;
      const exact = parts.map((v, idx) => {
        const val = v * scale;
        const fl = Math.floor(val);
        return { idx, fl, rem: val - fl };
      });
      let deficit = budget - exact.reduce((acc, x) => acc + x.fl, 0);
      exact.sort((a, b) => b.rem - a.rem || a.idx - b.idx);
      for (let i = 0; i < exact.length && deficit > 0; i += 1) {
        exact[i].fl += 1;
        deficit -= 1;
      }
      const out = new Array(parts.length).fill(0);
      for (const x of exact) out[x.idx] = x.fl;
      return out;
    };

    const distributeParts = (rawParts, ceiling, fixedCount = 2) => {
      const sum = rawParts.reduce((acc, v) => acc + v, 0);
      if (!(ceiling > 0 && sum > ceiling && sum > 0)) return rawParts.slice();
      // 固定系统提示项（rules / skills）按真实测量值锁定，仅对剩余动态历史估算项做最大余数法缩放，避免聊得越长规则显示反而缩水
      const fixedSlice = rawParts.slice(0, fixedCount);
      const dynSlice = rawParts.slice(fixedCount);
      const fixedSum = fixedSlice.reduce((acc, v) => acc + v, 0);
      if (fixedSum >= ceiling) {
        return [...scaleSubset(fixedSlice, ceiling), ...new Array(dynSlice.length).fill(0)];
      }
      return [...fixedSlice, ...scaleSubset(dynSlice, ceiling - fixedSum)];
    };

    const finalizeResponse = ({
      reportedUsed,
      estimatedPartsTotal,
      activeTurnsCount,
      rawItems,
      ledgerSource,
      lastStepUsage = null,
    }) => {
      const totalTokens = reportedUsed > 0 ? reportedUsed : estimatedPartsTotal;
      const sumForPct = rawItems.reduce((acc, it) => acc + it.tokens, 0) || 1;
      const items = rawItems.map((it) => ({
        ...it,
        pctOfUsed: Number(((it.tokens / sumForPct) * 100).toFixed(1)),
        pctOfWindow: maxContext > 0 ? Number(((it.tokens / maxContext) * 100).toFixed(1)) : 0,
      }));
      return {
        sessionId: s?.id || null,
        model: targetModel,
        maxContext,
        autoCompactTokens,
        reportedUsed,
        estimatedTotal: estimatedPartsTotal,
        totalTokens,
        activeTurns: activeTurnsCount,
        totalTurns: Math.max(allTurns.length, activeTurnsCount),
        canCompact: activeTurnsCount > 0 || rawActiveTurns.length > 0,
        activeHarness,
        ledgerSource,
        lastStepUsage,
        compactionCount: compactions.length,
        compactionStats: computeCompactionStats(compactions),
        latestCompaction: latestComp ? {
          id: latestComp.id || '',
          ts: Number(latestComp.ts || 0),
          method: latestComp.method || 'heuristic',
          modelUsed: latestComp.modelUsed || '',
          compactedTurns: Number(latestComp.compactedTurns || 0),
          keptTurns: Number(latestComp.keptTurns || 0),
        } : null,
        items,
      };
    };

    // 优先读取对应 CLI（反重力 transcript_full.jsonl / Kimi wire.jsonl）的真实本地账本
    const cliSid = String(s?.sid || '').trim();
    const sessionHarness = cliSid.startsWith('session_')
      ? 'kimi'
      : String(s?._sessionHarness || s?.harness || activeHarness);
    const sameHarness = !overrideModel || sessionHarness === activeHarness;
    const cliLedger = (s && cliSid && sameHarness)
      ? inspectCliContextLedger({
        harness: sessionHarness,
        cliSessionId: cliSid,
        dataDir: overrideDataDir || effectiveDataDir,
        agyDataDir: overrideAgyDataDir || AGY_DATA_DIR,
        estimateTokens: estimateTextTokens,
      })
      : null;

    if (cliLedger && cliLedger.hasData) {
      const liveUsed = Number(s?.lastCtxUsed || 0);
      const ledgerUsed = Number(cliLedger.reportedUsed || 0);
      let reportedUsed = 0;
      if (cliLedger.isPostCompactionNoStepYet) {
        reportedUsed = ledgerUsed > 0 ? ledgerUsed : liveUsed;
      } else if (s?.busy && liveUsed > 0) {
        reportedUsed = liveUsed;
      } else {
        reportedUsed = ledgerUsed > 0 ? ledgerUsed : liveUsed;
      }
      if (reportedUsed > 0 && !s?.busy && liveUsed <= 0) {
        s.lastCtxUsed = reportedUsed;
      }

      // 避免把已注入用户消息或内核基线中的 rules/skills 重复计入
      const injectedNotesSum = rulesTokens + skillsTokens;
      let netUserTokens = cliLedger.userTokens;
      let netKernelTokens = cliLedger.kernelTokens;
      if (cliLedger.hasInjectedNotes) {
        netUserTokens = Math.max(0, netUserTokens - injectedNotesSum);
      } else if (netKernelTokens > injectedNotesSum) {
        netKernelTokens -= injectedNotesSum;
      }

      const ledgerMsgsTokens = netUserTokens + cliLedger.assistantTokens + cliLedger.thoughtTokens + cliLedger.sysMsgTokens;
      const ledgerParts = [
        rulesTokens,
        skillsTokens,
        cliLedger.compactionTokens,
        ledgerMsgsTokens,
        cliLedger.toolsTokens,
        cliLedger.attachmentsTokens,
        netKernelTokens,
      ];
      const estimatedPartsTotal = ledgerParts.reduce((acc, v) => acc + v, 0);
      const [sRules, sSkills, sComp, sMsgs, sTools, sAtt, sKernel] = distributeParts(ledgerParts, reportedUsed);
      const scaledSum = sRules + sSkills + sComp + sMsgs + sTools + sAtt + sKernel;
      const unattributedTokens = reportedUsed > scaledSum ? (reportedUsed - scaledSum) : 0;
      const hasThought = cliLedger.thoughtTokens > 0 || Boolean(cliLedger.sawThinking);
      let activeSessionFileCount = 0;
      let turnCursor = 0;
      for (const ev of events) {
        if (!ev || typeof ev !== 'object') continue;
        if (ev.t === 'user' && !ev.hidden && !ev.isAutoResume) {
          const curIdx = turnCursor++;
          if (curIdx >= startIdx && Array.isArray(ev.files)) {
            activeSessionFileCount += ev.files.length;
          }
        }
      }
      const effectiveFileCount = Math.max(Number(cliLedger.fileCount || 0), activeSessionFileCount);

      const rawItems = [
        { id: 'rules', label: '系统规则与工作区约定', tokens: sRules, color: 'rules' },
        { id: 'skills', label: '已启用技能列表', tokens: sSkills, color: 'skills' },
        { id: 'compaction', label: '历史压缩摘要', tokens: sComp, color: 'compaction', ...(cliLedger.compactionDetail ? { detail: cliLedger.compactionDetail } : {}) },
        { id: 'messages', label: hasThought ? '近期对话与思考' : '近期对话文本', tokens: sMsgs, color: 'messages', detail: `${cliLedger.activeTurns} 轮` },
        { id: 'tools', label: '工具读写结果', tokens: sTools, color: 'tools', detail: cliLedger.toolCallsCount ? `${cliLedger.toolCallsCount} 次` : '' },
        { id: 'attachments', label: '图片与文件引用', tokens: sAtt, color: 'attachments', detail: [effectiveFileCount ? `${effectiveFileCount} 文件` : '', cliLedger.imageCount ? `${cliLedger.imageCount} 图` : ''].filter(Boolean).join(' · ') },
        { id: 'overhead', label: '系统固定底座', tokens: sKernel, color: 'overhead' },
        ...(unattributedTokens > 0 ? [{ id: 'unattributed', label: '其余差额', tokens: unattributedTokens, color: 'misc' }] : []),
      ];

      return finalizeResponse({
        reportedUsed,
        estimatedPartsTotal,
        activeTurnsCount: cliLedger.activeTurns,
        rawItems,
        ledgerSource: cliLedger.source,
        lastStepUsage: cliLedger.lastStepUsage || null,
      });
    }

    const compactionTokens = estimateTextTokens(latestComp?.summary || '');
    const activeTurns = latestComp?.tailPruned
      ? pruneRetainedTailToolOutputs(rawActiveTurns).turns
      : rawActiveTurns;

    const estimateToolEventTokens = (tool) => {
      if (!tool || typeof tool !== 'object') return 0;
      const rawInStr = typeof tool.rawInput === 'string'
        ? tool.rawInput
        : (tool.rawInput ? JSON.stringify(tool.rawInput) : '');
      const rawInChars = Math.max(rawInStr.length, Number(tool.rawInputChars || 0));
      const rawOutStr = String(tool.rawOutput ?? tool.output ?? '');
      const rawOutChars = Math.max(rawOutStr.length, Number(tool.rawOutputChars || 0));
      const diffsChars = Math.max(measureToolDiffsChars(tool.diffs), Number(tool.diffsChars || 0));
      return estimateTextTokens(tool.title)
        + estimateTextTokens(tool.detail)
        + estimateTextTokens(rawInStr) + Math.ceil((rawInChars - rawInStr.length) / 3)
        + estimateTextTokens(rawOutStr) + Math.ceil((rawOutChars - rawOutStr.length) / 3)
        + Math.ceil(diffsChars / 3);
    };

    let messagesTokens = 0;
    let toolsTokens = 0;
    let toolCallsCount = 0;
    for (const turn of activeTurns) {
      messagesTokens += estimateTextTokens(turn.user) + estimateTextTokens(turn.assistant);
      for (const tool of (turn.tools || [])) {
        toolCallsCount += 1;
        toolsTokens += estimateToolEventTokens(tool);
      }
    }

    const estimateFileRefTokens = (f) => {
      if (!f || typeof f !== 'object') return 0;
      const metaPath = String(f.savedPath || f.sourcePath || f.path || '');
      const contentTokens = typeof f.content === 'string' && f.content
        ? estimateTextTokens(f.content.slice(0, 200000))
        : 0;
      return estimateTextTokens(`${f.name || ''}${metaPath}`) + 15 + contentTokens;
    };
    let seenTurns = 0;
    let thoughtTokens = 0;
    let quoteTokens = 0;
    let imageCount = 0;
    let fileCount = 0;
    let fileTokens = 0;
    let firstUsageTokens = 0;
    let preUsageUserTokens = 0;
    let preUsageImgCount = 0;
    let preUsageFileTokens = 0;
    let preUsageDoneToolTokens = 0;
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.t === 'user') seenTurns += 1;
      if (!firstUsageTokens) {
        if (ev.t === 'usage') {
          const u = Number(ev.raw?.used ?? ev.raw?.inputTokens ?? 0);
          if (Number.isFinite(u) && u > 0) firstUsageTokens = u;
        } else if (ev.t === 'user') {
          preUsageUserTokens += estimateTextTokens(ev.text) + estimateTextTokens(ev.quote?.text);
        } else if (ev.t === 'chunk') {
          preUsageUserTokens += estimateTextTokens(ev.text);
        } else if (ev.t === 'tool' && (ev.status === 'completed' || ev.status === 'failed' || ev.status === 'error')) {
          preUsageDoneToolTokens += estimateToolEventTokens(ev);
        }
        if (ev.t !== 'usage') {
          if (Array.isArray(ev.images) && ev.images.length) preUsageImgCount += ev.images.length;
          if (Array.isArray(ev.files) && ev.files.length) {
            for (const f of ev.files) preUsageFileTokens += estimateFileRefTokens(f);
          }
        }
      }
      if (seenTurns - 1 < startIdx) continue;
      if (ev.t === 'thought' && ev.text) thoughtTokens += estimateTextTokens(ev.text);
      if (ev.t === 'user' && ev.quote?.text) quoteTokens += estimateTextTokens(ev.quote.text);
      if (Array.isArray(ev.images) && ev.images.length) imageCount += ev.images.length;
      if (Array.isArray(ev.files) && ev.files.length) {
        fileCount += ev.files.length;
        for (const f of ev.files) fileTokens += estimateFileRefTokens(f);
      }
    }
    const allMessagesTokens = messagesTokens + thoughtTokens + quoteTokens;
    const attachmentsTokens = (imageCount * 1024) + fileTokens;

    const estimatedPartsTotal = rulesTokens + skillsTokens + compactionTokens + allMessagesTokens + toolsTokens + attachmentsTokens;
    const reportedUsed = Number(s?.lastCtxUsed || 0);
    const rawParts = [rulesTokens, skillsTokens, compactionTokens, allMessagesTokens, toolsTokens, attachmentsTokens];
    const [sRules, sSkills, sComp, sMsgs, sTools, sAtt] = distributeParts(rawParts, reportedUsed);
    const scaledSum = sRules + sSkills + sComp + sMsgs + sTools + sAtt;

    const remainder = reportedUsed > scaledSum ? (reportedUsed - scaledSum) : 0;
    const preUsageAttTokens = (preUsageImgCount * 1024) + preUsageFileTokens;
    const preUsageKnown = rulesTokens + skillsTokens + preUsageUserTokens + preUsageDoneToolTokens + preUsageAttTokens;
    const rawKernelBaseline = firstUsageTokens > 0 ? Math.max(0, firstUsageTokens - preUsageKnown) : 0;
    const overheadTokens = remainder > 0 && rawKernelBaseline > 0
      ? Math.min(remainder, rawKernelBaseline)
      : 0;
    const unattributedTokens = remainder > overheadTokens ? (remainder - overheadTokens) : 0;

    const rawItems = [
      { id: 'rules', label: '系统规则与工作区约定', tokens: sRules, color: 'rules' },
      { id: 'skills', label: '已启用技能列表', tokens: sSkills, color: 'skills' },
      { id: 'compaction', label: '历史压缩摘要', tokens: sComp, color: 'compaction' },
      { id: 'messages', label: thoughtTokens > 0 ? '近期对话与思考' : '近期对话文本', tokens: sMsgs, color: 'messages', detail: `${activeTurns.length} 轮` },
      { id: 'tools', label: '工具读写结果', tokens: sTools, color: 'tools', detail: toolCallsCount ? `${toolCallsCount} 次` : '' },
      { id: 'attachments', label: '图片与文件引用', tokens: sAtt, color: 'attachments', detail: [fileCount ? `${fileCount} 文件` : '', imageCount ? `${imageCount} 图` : ''].filter(Boolean).join(' · ') },
      { id: 'overhead', label: '系统固定底座', tokens: overheadTokens, color: 'overhead' },
      ...(unattributedTokens > 0 ? [{ id: 'unattributed', label: '其余差额', tokens: unattributedTokens, color: 'misc' }] : []),
    ];

    return finalizeResponse({
      reportedUsed,
      estimatedPartsTotal,
      activeTurnsCount: activeTurns.length,
      rawItems,
      ledgerSource: 'gateway',
      lastStepUsage: null,
    });
  };
}
