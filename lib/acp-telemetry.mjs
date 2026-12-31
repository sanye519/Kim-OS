import { performance } from 'node:perf_hooks';
import { AGY_DATA_DIR, computeCompactionStats, appendKernelCompactionRecord, estimateTextTokens } from './session-store.mjs';
import { readCliCompactionMarker } from './cli-context-ledger.mjs';
import { reportedGenerationTokens } from './token-ledger.mjs';

export function adjustSessionUserWait(s, delta) {
  if (!s || !delta) return;
  const prev = Math.max(0, Number(s.waitingUserCount || 0));
  const next = Math.max(0, prev + delta);
  s.waitingUserCount = next;
  if (prev === 0 && next > 0) {
    if (!s._turnUserWaitStartPerf) s._turnUserWaitStartPerf = performance.now();
  } else if (prev > 0 && next === 0 && s._turnUserWaitStartPerf) {
    s._turnUserWaitMs = Number(s._turnUserWaitMs || 0) + Math.max(0, performance.now() - s._turnUserWaitStartPerf);
    s._turnUserWaitStartPerf = 0;
  }
}

export const MIN_SPEED_DECODE_MS = 500;
export const MIN_SPEED_STREAM_CHUNKS = 3;
export const MAX_REASONABLE_TPS = 2500;
export const MAX_STREAM_GAP_MS = 20000;

function resolveSessionLedgerHarness(s) {
  const raw = String(s?._sessionHarness || s?.agent?.harness || s?.harness || '').trim().toLowerCase();
  if (raw) return raw;
  const sid = String(s?.sid || '').trim();
  if (sid.startsWith('session_')) return 'kimi';
  if (sid && !String(s?.model || '').startsWith('custom:')) return 'agy';
  return '';
}

export function parseCompactionLocalChunkText(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 8000) return null;
  if (/^Compacting conversation context(?:…|\.{3})$/.test(t) || (!t.includes('\n') && t.length <= 320 && t.startsWith('Compacting conversation context with instruction: '))) {
    return { kind: 'start' };
  }
  const doneMatch = t.match(/^Compaction completed\.\s*- Messages compacted:\s*([\d,]+)\s*-\s*Tokens before:\s*([\d,]+)\s*-\s*Tokens after:\s*([\d,]+)$/);
  if (doneMatch) {
    return {
      kind: 'completed',
      messagesCompacted: Number(doneMatch[1].replace(/,/g, '')) || 0,
      before: Number(doneMatch[2].replace(/,/g, '')) || 0,
      after: Number(doneMatch[3].replace(/,/g, '')) || 0,
    };
  }
  if (/^Compaction cancelled\.?$/.test(t)) return { kind: 'cancelled' };
  const failMatch = t.match(/^Compaction failed:\s*([\s\S]{1,300})$/);
  if (failMatch) return { kind: 'failed', reason: failMatch[1].trim().slice(0, 160) || '未知原因' };
  return null;
}

/**
 * 同步并记录当前底层 CLI 日志里已存在的最新真实压缩游标（如会话加载恢复或网关主动触发压缩后），
 * 防止历史压缩或网关已发过通知的压缩被再次汇报。
 */
export function syncKnownKernelCompactionMarker(s, {
  dataDir = '',
  agyDataDir = AGY_DATA_DIR,
  readLedgerMarker = null,
} = {}) {
  if (!s) return '';
  const sid = String(s.sid || '').trim();
  s._knownKernelCompactionSid = sid;
  if (!sid) {
    s._knownKernelCompactionMarker = '';
    return '';
  }
  const harness = resolveSessionLedgerHarness(s);
  const info = typeof readLedgerMarker === 'function'
    ? readLedgerMarker({ harness, cliSessionId: sid, dataDir, agyDataDir })
    : readCliCompactionMarker({ harness, cliSessionId: sid, dataDir, agyDataDir, estimateTokens: estimateTextTokens });
  const marker = String(info?.marker || '');
  s._knownKernelCompactionMarker = marker;
  return marker;
}

/**
 * 强关联核验底层 CLI 内核是否真实写入了新的压缩记录（agy `CHECKPOINT` / kimi `context.apply_compaction`）。
 * 彻底废弃“靠猜 token 暴跌幅度”的做法：无论读数跌多少，只要底层日志没有真实新增压缩记录，绝不误报。
 */
export function detectKernelCompactionEvent(s, {
  beforeUsed,
  afterUsed,
  size,
  source = 'acp',
  dataDir = '',
  agyDataDir = AGY_DATA_DIR,
  readLedgerMarker = null,
  allowEqualOrLedgerAfter = false,
} = {}) {
  const sid = String(s?.sid || '').trim();
  const before = Number(beforeUsed || 0);
  const rawAfter = Number(afterUsed || 0);
  if (!s || !sid) return null;
  if (!allowEqualOrLedgerAfter && (!(rawAfter > 0) || !(rawAfter < before))) {
    return null;
  }

  const harness = resolveSessionLedgerHarness(s);
  if (!harness) return null;
  const info = typeof readLedgerMarker === 'function'
    ? readLedgerMarker({ harness, cliSessionId: sid, dataDir, agyDataDir })
    : readCliCompactionMarker({ harness, cliSessionId: sid, dataDir, agyDataDir, estimateTokens: estimateTextTokens });
  const marker = String(info?.marker || '');

  if (!marker) {
    if (s._suppressNextAcpCompactNotice) s._suppressNextAcpCompactNotice = false;
    return null;
  }

  if (s._suppressNextAcpCompactNotice) {
    s._suppressNextAcpCompactNotice = false;
    s._knownKernelCompactionSid = sid;
    s._knownKernelCompactionMarker = marker;
    return null;
  }

  if (s._knownKernelCompactionSid === sid && s._knownKernelCompactionMarker === marker) {
    return null;
  }

  const ledgerAfter = Number(info?.reportedUsed || 0) || Number(info?.compactionTokens || 0);
  const after = (rawAfter > 0 && (before <= 0 || rawAfter < before))
    ? rawAfter
    : (ledgerAfter > 0 && (before <= 0 || ledgerAfter < before) ? ledgerAfter : 0);
  if (!(after > 0) || (before > 0 && !(after < before))) {
    return null;
  }

  s._knownKernelCompactionSid = sid;
  s._knownKernelCompactionMarker = marker;
  const kernelRec = appendKernelCompactionRecord(s, { beforeUsed: before, afterUsed: after });
  return {
    t: 'ctx_compacted',
    compactionId: kernelRec?.id || '',
    before,
    after,
    size,
    source,
    method: 'kernel',
    verifiedByLedger: true,
    modelUsed: String(s?.model || ''),
    nativeHarness: kernelRec?.nativeHarness || harness,
    undoable: false,
    compactionCount: Array.isArray(s?.compactions) ? s.compactions.length : 0,
    compactionStats: computeCompactionStats(s?.compactions),
    ts: kernelRec?.ts || Date.now(),
  };
}

/**
 * 单步指标读数（TTFT / 解码时长 / 是否可测解码）的唯一实现。
 */
export function computeAcpStepReading(s) {
  const clockExact = s._acpStepClockExact !== false;
  const startP = clockExact ? (s._acpStepStartPerf || 0) : 0;
  const hasStream = Boolean(s._acpStepHasStream && s._acpStepFirstStreamPerf);
  const hasToolEmit = Boolean(s._acpStepHasToolEmit);
  const firstStreamP = s._acpStepFirstStreamPerf || 0;
  const lastStreamP = s._acpStepLastStreamPerf || firstStreamP;
  const toolEmitP = s._acpStepToolEmitPerf || 0;
  const firstOutputP = (firstStreamP && toolEmitP)
    ? Math.min(firstStreamP, toolEmitP)
    : (firstStreamP || toolEmitP);
  if (!firstOutputP) return null;
  // 纯大载荷工具调用步（如无思考流直接 write_file 600 行代码）下，ACP 需等整段参数 JSON 生成完毕才推送 tool_call，
  // 此时 toolEmitP - startP 混入了整段代码生成耗时，绝不是首 token TTFT，不应记为假超长 TTFT。
  const bufferedToolOnly = Boolean(!hasStream && hasToolEmit && s._acpStepBufferedToolPayload);
  const measurableTtftP = bufferedToolOnly ? 0 : firstOutputP;
  const decodeMs = hasStream
    ? Math.max(0, lastStreamP - firstStreamP)
    : 0;
  const firstChunkP = s._acpStepFirstChunkPerf || 0;
  const lastChunkP = s._acpStepLastChunkPerf || firstChunkP;
  const chunkSpanMs = firstChunkP ? Math.max(0, lastChunkP - firstChunkP) : 0;
  const chunkCount = Number(s._acpStepChunkCount || 0);
  const thoughtChunks = Number(s._acpStepThoughtChunks || 0);
  const streamChunks = thoughtChunks + chunkCount;
  const firstThoughtP = s._acpStepFirstThoughtPerf || 0;
  const lastThoughtP = s._acpStepLastThoughtPerf || firstThoughtP;
  const thoughtSpanMs = firstThoughtP ? Math.max(0, lastThoughtP - firstThoughtP) : 0;
  const singleBufferedThought = Boolean(thoughtChunks === 1 && thoughtSpanMs === 0);
  const hasLongIdleGap = Boolean(s._acpStepHasLongIdleGap);
  const shortDecodeWindow = Boolean(
    hasStream && !hasToolEmit && !hasLongIdleGap
    && (decodeMs <= 0 || decodeMs < MIN_SPEED_DECODE_MS || (streamChunks > 0 && streamChunks < MIN_SPEED_STREAM_CHUNKS)),
  );
  const decodeMeasurable = Boolean(
    hasStream && !hasToolEmit && !hasLongIdleGap
    && decodeMs >= MIN_SPEED_DECODE_MS
    && (streamChunks === 0 || streamChunks >= MIN_SPEED_STREAM_CHUNKS),
  );
  return {
    ttftMs: (clockExact && startP && measurableTtftP) ? Math.max(0, measurableTtftP - startP) : null,
    decodeMs,
    decodeMeasurable,
    shortDecodeWindow: Boolean(decodeMs > 0 && shortDecodeWindow),
    idleGapInStep: Boolean(hasStream && !hasToolEmit && hasLongIdleGap),
    chunkSpanMs,
    chunkCount,
    streamChunks,
    singleBufferedThought,
  };
}

export function recordAcpTurnUsageSample(s, usage) {
  if (!s || !usage || typeof usage !== 'object') return;
  const rawOut = reportedGenerationTokens(usage);
  const rawThought = Math.max(0, Number(usage.thoughtTokens || 0));
  const prevRawOut = Number(s._acpLastRawTurnUsageOut || 0);
  const prevRawTh = Number(s._acpLastRawTurnUsageThought || 0);
  if (rawOut > 0) {
    const deltaOut = rawOut >= prevRawOut ? (rawOut - prevRawOut) : rawOut;
    s._acpTurnUsageOut = Number(s._acpTurnUsageOut || 0) + deltaOut;
    s._acpLastRawTurnUsageOut = rawOut;
  }
  if (rawThought > 0) {
    const deltaTh = rawThought >= prevRawTh ? (rawThought - prevRawTh) : rawThought;
    s._acpTurnUsageThought = Number(s._acpTurnUsageThought || 0) + deltaTh;
    s._acpLastRawTurnUsageThought = rawThought;
  }
}

export function consumeAcpStepUsageDelta(s, reading, finalUsage = null) {
  if (finalUsage) recordAcpTurnUsageSample(s, finalUsage);
  const curOut = Number(s?._acpTurnUsageOut || 0);
  const prevOut = Number(s?._acpStepSettledUsageOut || 0);
  const stepOut = curOut > prevOut ? (curOut - prevOut) : null;
  if (s) s._acpStepSettledUsageOut = Math.max(prevOut, curOut);

  const curTh = Number(s?._acpTurnUsageThought || 0);
  const prevTh = Number(s?._acpStepSettledUsageThought || 0);
  const stepThought = curTh > prevTh ? (curTh - prevTh) : 0;
  if (s) s._acpStepSettledUsageThought = Math.max(prevTh, curTh);

  if (!reading) return null;
  if (reading.decodeMeasurable && stepOut != null && stepOut > 0) {
    if (reading.singleBufferedThought && reading.chunkSpanMs > 0 && stepThought > 0 && stepOut > stepThought) {
      const textChunks = Number(reading.chunkCount || 0);
      const textWindowValid = reading.chunkSpanMs >= MIN_SPEED_DECODE_MS
        && (textChunks === 0 || textChunks >= MIN_SPEED_STREAM_CHUNKS);
      return {
        ttftMs: reading.ttftMs,
        decodeMs: reading.chunkSpanMs,
        decodeMeasurable: textWindowValid,
        ...(textWindowValid ? {} : { shortDecodeWindow: true }),
        outputTokens: stepOut - stepThought,
      };
    }
    if (reading.decodeMs < MIN_SPEED_DECODE_MS) {
      return {
        ttftMs: reading.ttftMs,
        decodeMs: reading.decodeMs,
        decodeMeasurable: false,
        shortDecodeWindow: true,
        outputTokens: stepOut,
      };
    }
    return {
      ttftMs: reading.ttftMs,
      decodeMs: reading.decodeMs,
      decodeMeasurable: true,
      outputTokens: stepOut,
    };
  }
  return {
    ttftMs: reading.ttftMs,
    decodeMs: reading.decodeMs,
    decodeMeasurable: Boolean(reading.decodeMeasurable),
    ...(reading.shortDecodeWindow ? { shortDecodeWindow: true } : {}),
    ...(reading.idleGapInStep ? { idleGapInStep: true } : {}),
    outputTokens: stepOut,
  };
}

export function clearAcpStepFlags(s) {
  s._acpStepFirstPerf = 0;
  s._acpStepFirstStreamPerf = 0;
  s._acpStepLastStreamPerf = 0;
  s._acpStepFirstThoughtPerf = 0;
  s._acpStepLastThoughtPerf = 0;
  s._acpStepThoughtChunks = 0;
  s._acpStepFirstChunkPerf = 0;
  s._acpStepLastChunkPerf = 0;
  s._acpStepChunkCount = 0;
  s._acpStepToolEmitPerf = 0;
  s._acpStepHasStream = false;
  s._acpStepHasToolEmit = false;
  s._acpStepBufferedToolPayload = false;
  s._acpStepHasLongIdleGap = false;
}

const THOUGHT_HEARTBEAT_LINE_RE = /^(?:still\s+(?:working|writing|generating|building|editing|updating|checking|reading|searching|running|processing|thinking|analyzing|preparing|compiling|rendering|formatting)\b(?:[^\n]{0,45}|[^\n]{0,80}(?:\.\.\.|…))|(?:writing|generating|updating|working\s+on|processing|building|compiling|formatting)\s+[^\n]{1,60}(?:\.\.\.|…)|(?:正在|仍在|继续)[^\n]{1,36}(?:\.\.\.|…))$/i;

function stripThoughtHeartbeats(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !THOUGHT_HEARTBEAT_LINE_RE.test(line.trim()))
    .join('\n');
}

function isStructuredRepeatingBlock(block) {
  const lines = String(block || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  if (lines.every((l) => /^\|.*\|$/.test(l))) return true;
  if (lines.every((l) => /^"?[A-Za-z0-9_.-]+"?\s*[:=]\s*[\s\S]*[,;]?$/.test(l) || /^[{}[\],]+$/.test(l))) return true;
  return false;
}

export function findRepeatedOutputCycle(text, kind = 'chunk') {
  const raw = String(text || '');
  const value = kind === 'thought' ? stripThoughtHeartbeats(raw) : raw;
  const len = value.length;
  const minLen = kind === 'thought' ? 900 : 120;
  if (len < minLen) return null;

  if (kind !== 'thought') {
    for (let p = 1; p < 40; p += 1) {
      const needCount = p <= 4 ? 40 : 12;
      const needChars = p <= 4 ? 60 : 120;
      if (len < Math.max(p * needCount, needChars)) continue;
      const unit = value.slice(len - p);
      if (!/[^\s]/.test(unit)) continue;
      let count = 1;
      let firstStart = len - p;
      while (firstStart >= p && value.slice(firstStart - p, firstStart) === unit) {
        count += 1;
        firstStart -= p;
      }
      if (count >= needCount && p * count >= needChars && !isStructuredRepeatingBlock(unit)) {
        return { cutIndex: firstStart + p, period: p, count };
      }
    }
  }

  if (len < (kind === 'thought' ? 900 : 320)) return null;
  const anchorLen = Math.min(96, Math.max(48, Math.floor(len / 8)));
  const anchor = value.slice(-anchorLen);
  if (!/[\p{L}\p{N}]/u.test(anchor)) return null;
  let previous = value.lastIndexOf(anchor, len - anchorLen - 1);
  let checked = 0;
  while (previous >= 0 && checked < 8) {
    checked += 1;
    const period = len - anchorLen - previous;
    if (period >= 40 && period <= 12000 && len >= period * 2) {
      const currentStart = len - period;
      const current = value.slice(currentStart);
      if (kind !== 'thought' && isStructuredRepeatingBlock(current)) {
        previous = value.lastIndexOf(anchor, previous - 1);
        continue;
      }
      let count = 1;
      let firstStart = currentStart;
      while (firstStart >= period && value.slice(firstStart - period, firstStart) === current) {
        count += 1;
        firstStart -= period;
      }
      const repeatedChars = period * count;
      if (kind === 'thought') {
        if ((period >= 120 && count >= 6 && repeatedChars >= 900)
          || (period >= 40 && count >= 10 && repeatedChars >= 600)) {
          return { cutIndex: firstStart + period, period, count };
        }
      } else if ((period >= 80 && count >= 4 && repeatedChars >= 320)
        || (period >= 40 && count >= 6 && repeatedChars >= 280)) {
        return { cutIndex: firstStart + period, period, count };
      }
    }
    previous = value.lastIndexOf(anchor, previous - 1);
  }
  return null;
}

function metricStepList(s) {
  if (!Array.isArray(s._metricSteps)) s._metricSteps = [];
  return s._metricSteps;
}

export function addMetricStep(s, reading) {
  if (!reading) return;
  const ttftMs = Number.isFinite(reading.ttftMs) ? Math.max(0, reading.ttftMs) : null;
  const decodeMs = Number.isFinite(reading.decodeMs) ? Math.max(0, reading.decodeMs) : null;
  const outputTokens = (typeof reading.outputTokens === 'number' && Number.isFinite(reading.outputTokens) && reading.outputTokens >= 0)
    ? reading.outputTokens
    : null;
  const decodeMeasurable = reading.decodeMeasurable !== false;
  if (ttftMs == null && decodeMs == null) return;
  if (ttftMs != null && s._firstStepTtftMs == null) s._firstStepTtftMs = ttftMs;
  const list = metricStepList(s);
  list.push({
    ttftMs,
    decodeMs,
    outputTokens,
    decodeMeasurable,
    ...(reading.shortDecodeWindow ? { shortDecodeWindow: true } : {}),
    ...(reading.idleGapInStep ? { idleGapInStep: true } : {}),
  });
  if (list.length > 400) list.splice(0, list.length - 400);
}

export function buildDshStepMeta(reading) {
  const ttftMs = reading?.ttftMs ?? null;
  const decodeMs = reading?.decodeMs ?? null;
  const outputTokens = reading?.outputTokens ?? null;
  if (ttftMs == null && decodeMs == null) return null;
  const sampled = decodeMs != null && decodeMs >= MIN_SPEED_DECODE_MS && outputTokens != null && outputTokens > 0;
  const rawTps = sampled ? Number((outputTokens / (decodeMs / 1000)).toFixed(1)) : null;
  const tps = (rawTps != null && rawTps > 0 && rawTps <= MAX_REASONABLE_TPS) ? rawTps : null;
  return {
    ttftMs: ttftMs != null ? Math.round(ttftMs) : null,
    tps,
    streamMs: decodeMs != null ? Math.round(decodeMs) : null,
    ...(outputTokens != null ? { outTokens: outputTokens } : {}),
  };
}

export function buildDshTurnMeta(s, usage, opts = {}) {
  const steps = Array.isArray(s._metricSteps) ? s._metricSteps : [];
  let ttftSumMs = 0;
  let ttftSteps = 0;
  let allDecodeMs = 0;
  let sampledDecodeMs = 0;
  let sampledTokens = 0;
  let hasUntimedToolStep = false;
  let hasShortDecodeWindow = false;
  let hasIdleGapInStep = false;
  for (const r of steps) {
    if (r.ttftMs != null) { ttftSumMs += r.ttftMs; ttftSteps += 1; }
    if (r.decodeMeasurable === false) {
      if (r.shortDecodeWindow) hasShortDecodeWindow = true;
      else if (r.idleGapInStep) hasIdleGapInStep = true;
      else hasUntimedToolStep = true;
    } else if (r.decodeMs != null) {
      if (r.decodeMs > 0 && r.decodeMs < MIN_SPEED_DECODE_MS) {
        hasShortDecodeWindow = true;
      } else {
        allDecodeMs += r.decodeMs;
        if (r.outputTokens != null && r.decodeMs >= MIN_SPEED_DECODE_MS) {
          sampledDecodeMs += r.decodeMs;
          sampledTokens += r.outputTokens;
        }
      }
    }
  }
  let decodeMs = sampledDecodeMs;
  let decodeTokens = sampledTokens;
  const turnOutputTokens = Number(opts.turnOutputTokens || 0);
  let tpsSkipped = '';
  if (decodeTokens <= 0 && turnOutputTokens > 0) {
    if (hasUntimedToolStep) {
      tpsSkipped = 'has_untimed_tool_step';
    } else if (hasIdleGapInStep) {
      tpsSkipped = 'idle_gap_in_step';
    } else if (hasShortDecodeWindow) {
      tpsSkipped = 'short_decode_window';
    } else if (allDecodeMs >= MIN_SPEED_DECODE_MS) {
      decodeMs = allDecodeMs;
      decodeTokens = turnOutputTokens;
    } else if (allDecodeMs > 0) {
      tpsSkipped = 'short_decode_window';
    }
  }
  const firstStep = steps.find((r) => r.ttftMs != null) || null;
  const rawFirstTtft = s._firstStepTtftMs != null ? s._firstStepTtftMs : (firstStep ? firstStep.ttftMs : null);
  const firstStepTtftMs = rawFirstTtft != null ? Math.round(rawFirstTtft) : null;
  const ttftMs = ttftSteps > 0 ? Math.round(ttftSumMs / ttftSteps) : firstStepTtftMs;
  const rawTps = (decodeTokens > 0 && decodeMs >= MIN_SPEED_DECODE_MS)
    ? Number((decodeTokens / (decodeMs / 1000)).toFixed(1))
    : null;
  const tps = (rawTps != null && rawTps > 0 && rawTps <= MAX_REASONABLE_TPS) ? rawTps : null;
  if (tps == null && !tpsSkipped && decodeMs > 0 && decodeMs < MIN_SPEED_DECODE_MS) {
    tpsSkipped = 'short_decode_window';
  }
  const openUserWaitMs = s._turnUserWaitStartPerf
    ? Math.max(0, performance.now() - s._turnUserWaitStartPerf)
    : 0;
  const totalUserWaitMs = Math.max(0, Math.round(Number(s._turnUserWaitMs || 0) + openUserWaitMs));
  const rawWallMs = s.turnStartPerf
    ? Math.max(0, Math.round(performance.now() - s.turnStartPerf))
    : (s.turnStart ? Math.max(0, Date.now() - s.turnStart) : null);
  const wallMs = rawWallMs != null ? Math.max(0, rawWallMs - totalUserWaitMs) : null;
  if (ttftMs == null && tps == null && wallMs == null) return null;
  const decodeSamplePct = (turnOutputTokens > 0 && decodeTokens > 0)
    ? Math.max(1, Math.min(100, Math.round((decodeTokens / turnOutputTokens) * 100)))
    : 0;
  return {
    ttftMs,
    ...(firstStepTtftMs != null ? { firstStepTtftMs } : {}),
    tps,
    ...(tpsSkipped ? { tpsSkipped } : {}),
    ...(decodeSamplePct > 0 && decodeSamplePct < 100 ? { decodeSamplePct } : {}),
    streamMs: Math.round(allDecodeMs || decodeMs),
    decodeMs: Math.round(decodeMs),
    decodeTokens,
    ttftSteps,
    ttftSumMs: Math.round(ttftSumMs),
    ...(turnOutputTokens > 0 ? { outTokens: turnOutputTokens } : {}),
    ...(wallMs != null ? { turnDurationMs: wallMs } : {}),
    prepMs: opts.prepMs || 0,
    ...(opts.thoughtMs ? { thoughtMs: opts.thoughtMs } : {}),
  };
}

export function resetTurnMetrics(s) {
  s._firstStepTtftMs = null;
  s.turnStart = 0;
  s._metricSteps = [];
  s.turnStartPerf = 0;
  s.llmStartPerf = 0;
  s.prepMs = 0;
  s.firstChunkPerf = 0;
  s.firstThoughtPerf = 0;
  s.lastThoughtPerf = 0;
  s.activeTools = new Set();
  s._stepBlockingTools = new Set();
  s._activeMcpCalls = new Map();
  s._updateStepsToolIds = new Set();
  if (s._pendingSkillReads instanceof Map) s._pendingSkillReads.clear();
  if (s._kernelCompactVerifyTimer) {
    clearTimeout(s._kernelCompactVerifyTimer);
    s._kernelCompactVerifyTimer = null;
  }
  s._kernelCompactingAt = 0;
  s._kernelCompactBeforeUsed = 0;
  s._acpStepUpstreamPerf = 0;
  s.waitingUserCount = 0;
  s._turnUserWaitStartPerf = 0;
  s._turnUserWaitMs = 0;
  s._acpLiveTurnUsage = null;
  s.turnHadUsageUpdate = false;
  s.turnToolCount = 0;
  s._turnStepIdx = 0;
  s._turnToolStates = new Map();
  s._activeThoughtStartPerf = 0;
  s._activeThoughtLastPerf = 0;
  s._turnThoughtMs = 0;
  s._turnTextBuf = '';
  s._repetitionChunkText = '';
  s._repetitionThoughtText = '';
  s._repetitionStopped = false;
  s._acpStepStartPerf = 0;
  s._acpStepClockExact = true;
  s._acpStepFirstPerf = 0;
  s._acpStepFirstStreamPerf = 0;
  s._acpStepLastStreamPerf = 0;
  s._acpStepFirstThoughtPerf = 0;
  s._acpStepLastThoughtPerf = 0;
  s._acpStepThoughtChunks = 0;
  s._acpStepFirstChunkPerf = 0;
  s._acpStepLastChunkPerf = 0;
  s._acpStepChunkCount = 0;
  s._acpStepToolEmitPerf = 0;
  s._acpStepHasStream = false;
  s._acpStepHasToolEmit = false;
  s._acpStepBufferedToolPayload = false;
  s._acpStepHasLongIdleGap = false;
  s._acpStepHasNewLlmSignal = true;
  s._acpTurnUsageOut = 0;
  s._acpTurnUsageThought = 0;
  s._acpLastRawTurnUsageOut = 0;
  s._acpLastRawTurnUsageThought = 0;
  s._acpStepSettledUsageOut = 0;
  s._acpStepSettledUsageThought = 0;
  s._bindingAcp = false;
  s._turnTextAfterLastTool = '';
  s._kimiWireHasStepCtx = false;
  s._turnPendingSchedule = null;
  s._turnPendingNativeBg = false;
  s._turnBgWaitAbort = null;
  s._onUnsolicitedTurnActivity = null;
  s._livePhase = '';
  s._livePhaseDetail = '';
  s._livePhaseStartedAt = 0;
  s._livePhaseToolId = '';
}
