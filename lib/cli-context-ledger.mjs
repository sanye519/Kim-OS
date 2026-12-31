import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveKimiWireFilePath } from './kimi-config.mjs';
import { finiteNonNeg as finiteNonNegBase } from './util.mjs';

function hashShort(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 12);
}

const DEFAULT_AGY_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const READ_CHUNK_BYTES = 256 * 1024;
const BACKSCAN_CHUNK_BYTES = 512 * 1024;
const KIMI_HEAD_SCAN_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 32;
// Fresh Antigravity kernel + system prompt + tool definitions never exceed ~64k tokens.
// Larger step-0 inputs come from forked/continued sessions carrying prior history before line 1.
const MAX_PLAUSIBLE_AGY_KERNEL_BASELINE = 64000;
const FALLBACK_AGY_KERNEL_BASELINE = 24000;

const agyLedgerCache = new Map();
const kimiLedgerCache = new Map();

const KIMI_RESET_MARKERS = [
  Buffer.from('"type":"context.apply_compaction"', 'utf8'),
  Buffer.from('"type": "context.apply_compaction"', 'utf8'),
  Buffer.from('"type":"context.clear"', 'utf8'),
  Buffer.from('"type": "context.clear"', 'utf8'),
];

const finiteNonNeg = (v) => Math.floor(finiteNonNegBase(v));

function setLru(map, key, val) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

export function clearCliContextLedgerCache() {
  agyLedgerCache.clear();
  kimiLedgerCache.clear();
}

/**
 * 严格按换行字节 `0x0a` 切分，避免 UTF-8 多字节字符在 chunk 边界被截断，同时对正在写入的半行天然安全。
 */
function streamCompleteLines(fd, startOffset, endOffset, onLine) {
  let pos = startOffset;
  let carry = Buffer.alloc(0);
  let committedOffset = startOffset;
  const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);

  while (pos < endOffset) {
    const toRead = Math.min(buf.length, endOffset - pos);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
    if (bytesRead <= 0) break;
    pos += bytesRead;

    const slice = buf.subarray(0, bytesRead);
    const combined = carry.length ? Buffer.concat([carry, slice]) : slice;
    let lineStart = 0;
    let nlIdx = combined.indexOf(0x0a, lineStart);
    while (nlIdx !== -1) {
      const lineStartAbs = committedOffset;
      if (nlIdx > lineStart) {
        const lineEnd = (nlIdx > lineStart && combined[nlIdx - 1] === 0x0d) ? nlIdx - 1 : nlIdx;
        if (lineEnd > lineStart) {
          onLine(combined.subarray(lineStart, lineEnd).toString('utf8'), lineStartAbs);
        }
      }
      committedOffset += (nlIdx + 1 - lineStart);
      lineStart = nlIdx + 1;
      nlIdx = combined.indexOf(0x0a, lineStart);
    }
    carry = lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
  }

  // 若文件末尾无换行但看起来已是完整 JSON 行（对象闭合），不移动 committedOffset，仅临时处理以免遗漏最新一条
  if (carry.length > 0 && carry[0] === 0x7b) {
    const trimmed = carry.toString('utf8').trim();
    if (trimmed.endsWith('}')) {
      onLine(trimmed, committedOffset);
      committedOffset = endOffset;
    }
  }
  return committedOffset;
}

function isRealKimiResetLineAt(fd, lineStart, fileSize) {
  // 只需读行首最多 512 字节即可判定顶层 "type"（context.apply_compaction / context.clear 均在对象开头）
  const probeLen = Math.min(512, fileSize - lineStart);
  if (probeLen <= 0) return false;
  const buf = Buffer.allocUnsafe(probeLen);
  const n = fs.readSync(fd, buf, 0, probeLen, lineStart);
  if (n <= 0) return false;
  const head = buf.subarray(0, n).toString('utf8').trimStart();
  return /^\{\s*"type"\s*:\s*"(?:context\.apply_compaction|context\.clear)"/.test(head);
}

function findLineStartBackward(fd, absPos) {
  let scanPos = absPos;
  const lineBackBuf = Buffer.allocUnsafe(64 * 1024);
  while (scanPos > 0) {
    const bStart = Math.max(0, scanPos - lineBackBuf.length);
    const bLen = scanPos - bStart;
    const n = fs.readSync(fd, lineBackBuf, 0, bLen, bStart);
    if (n <= 0) return 0;
    const nl = lineBackBuf.subarray(0, n).lastIndexOf(0x0a);
    if (nl !== -1) return bStart + nl + 1;
    scanPos = bStart;
  }
  return 0;
}

function findLastKimiResetLineOffset(fd, fileSize) {
  if (fileSize <= 0) return 0;
  const overlap = 96;
  let end = fileSize;
  const chunkBuf = Buffer.allocUnsafe(BACKSCAN_CHUNK_BYTES + overlap);

  while (end > 0) {
    const start = Math.max(0, end - BACKSCAN_CHUNK_BYTES);
    const readEnd = Math.min(fileSize, end + overlap);
    const len = readEnd - start;
    const bytesRead = fs.readSync(fd, chunkBuf, 0, len, start);
    if (bytesRead <= 0) break;
    const view = chunkBuf.subarray(0, bytesRead);

    let searchEnd = bytesRead;
    while (searchEnd > 0) {
      let bestLocal = -1;
      for (const marker of KIMI_RESET_MARKERS) {
        const idx = view.lastIndexOf(marker, searchEnd - 1);
        if (idx > bestLocal) bestLocal = idx;
      }
      if (bestLocal === -1) break;
      const lineStart = findLineStartBackward(fd, start + bestLocal);
      if (isRealKimiResetLineAt(fd, lineStart, fileSize)) return lineStart;
      searchEnd = bestLocal;
    }
    end = start;
  }
  return 0;
}

/* ── Antigravity CLI (`transcript_full.jsonl` / `transcript.jsonl`) ── */

export function resolveAgyTranscriptPath(agyDataDir, cliSessionId) {
  const sid = String(cliSessionId || '').trim();
  if (!sid || sid.includes('..') || sid.includes('/') || sid.includes('\\')) return '';
  const root = path.join(agyDataDir || DEFAULT_AGY_DATA_DIR, 'brain', sid, '.system_generated', 'logs');
  const fullPath = path.join(root, 'transcript_full.jsonl');
  if (fs.existsSync(fullPath)) return fullPath;
  const compactPath = path.join(root, 'transcript.jsonl');
  if (fs.existsSync(compactPath)) return compactPath;
  return '';
}

const ATTACHED_FILE_TAG_RE = /\[(?:附件(?:文件|文件夹)|音频附件):\s*[^\]]+\]/g;

function countAttachedFileTags(text) {
  if (!text || !text.includes('[')) return 0;
  const m = text.match(ATTACHED_FILE_TAG_RE);
  return m ? m.length : 0;
}

function createAgyState() {
  return {
    records: 0,
    step0FirstInput: 0,
    kernelBaselineTokens: 0,
    kernelBaselineEstimated: false,
    hasCompaction: false,
    compactionCount: 0,
    lastCompactionMarker: '',
    compactionTokens: 0,
    isPostCompactionNoStepYet: false,
    activeTurns: 0,
    userTokens: 0,
    assistantTokens: 0,
    thoughtTokens: 0,
    sysMsgTokens: 0,
    toolCallsCount: 0,
    toolsTokens: 0,
    imageCount: 0,
    fileCount: 0,
    hasInjectedNotes: false,
    prevTotalUsed: 0,
    pending: { user: 0, tools: 0, attachments: 0, sys: 0 },
    lastReportedUsed: 0,
    lastStepUsage: null,
  };
}

function allocateDeltaToBuckets(st, delta, pending) {
  const weights = [
    ['userTokens', pending.user],
    ['toolsTokens', pending.tools],
    ['attachmentsTokens', pending.attachments],
    ['sysMsgTokens', pending.sys],
  ].filter(([, w]) => w > 0);
  if (!weights.length) return 0;
  const totalW = weights.reduce((acc, [, w]) => acc + w, 0);
  let distributed = 0;
  for (let i = 0; i < weights.length; i += 1) {
    const [field, w] = weights[i];
    const share = (i === weights.length - 1)
      ? Math.max(0, delta - distributed)
      : Math.round((delta * w) / totalW);
    if (field === 'attachmentsTokens') st.exactAttachmentsTokens = (st.exactAttachmentsTokens || 0) + share;
    else st[field] += share;
    distributed += share;
  }
  return distributed;
}

function feedAgyLine(st, line, est) {
  if (!line || line[0] !== '{') return;
  let obj;
  try { obj = JSON.parse(line); } catch { return; }
  if (!obj || typeof obj !== 'object') return;
  const type = String(obj.type || '');
  if (!type) return;
  st.records += 1;

  if (type === 'CHECKPOINT') {
    st.hasCompaction = true;
    st.compactionCount += 1;
    st.lastCompactionMarker = `agy:${st.compactionCount}:${hashShort(obj.content || '')}`;
    st.compactionTokens = est(obj.content || '');
    st.isPostCompactionNoStepYet = true;
    st.activeTurns = 0;
    st.userTokens = 0;
    st.assistantTokens = 0;
    st.thoughtTokens = 0;
    st.sysMsgTokens = 0;
    st.toolCallsCount = 0;
    st.toolsTokens = 0;
    st.imageCount = 0;
    st.fileCount = 0;
    st.exactAttachmentsTokens = 0;
    st.hasInjectedNotes = false;
    st.prevTotalUsed = 0;
    st.pending = { user: 0, tools: 0, attachments: 0, sys: 0 };
    st.lastReportedUsed = 0;
    return;
  }

  if (type === 'USER_INPUT') {
    const content = String(obj.content || '');
    const isBareCompact = /<USER_REQUEST>\s*\/compact\s*<\/USER_REQUEST>/i.test(content);
    if (!isBareCompact) {
      st.activeTurns += 1;
      // 跨轮切入新用户提问时清零上一轮思考计数（未留存进下轮 Prompt 的思考不跨轮叠加）
      st.thoughtTokens = 0;
    }
    const tok = est(content);
    st.pending.user += tok;
    const imgCnt = Array.isArray(obj.media) ? obj.media.length : 0;
    if (imgCnt > 0) {
      st.imageCount += imgCnt;
      st.pending.attachments += imgCnt * 1024;
    }
    const fileCnt = countAttachedFileTags(content);
    if (fileCnt > 0) st.fileCount += fileCnt;
    if (content.includes('[项目工程规范') || content.includes('[可用已启用技能]') || content.includes('[模块索引同步]')) {
      st.hasInjectedNotes = true;
    }
    return;
  }

  if (type === 'PLANNER_RESPONSE') {
    const estAssistant = obj.content ? est(obj.content) : 0;
    const estThinkSummary = obj.thinking ? est(obj.thinking) : 0;
    let estToolCalls = 0;
    if (Array.isArray(obj.tool_calls) && obj.tool_calls.length) {
      st.toolCallsCount += obj.tool_calls.length;
      for (const tc of obj.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const argsStr = typeof tc.args === 'string'
          ? tc.args
          : (tc.args ? JSON.stringify(tc.args) : '');
        estToolCalls += est(tc.name || '') + est(argsStr);
      }
    }
    const inTok = finiteNonNeg(obj.input_tokens);
    const cacheTok = finiteNonNeg(obj.cache_read_tokens);
    const outTok = finiteNonNeg(obj.output_tokens);
    const curIn = inTok + cacheTok;

    if (curIn > 0) {
      if (!st.step0FirstInput) {
        // 会话第一步：从真实输入总数扣去首条用户/附件/系统消息估算，锁定真实的内核+系统提示基线。
        // 若日志从分叉/续接会话半路起笔导致首步输入异常偏大（>64k），超出部分属于继承历史对话而非永久内核基线。
        st.step0FirstInput = curIn;
        const step0Known = st.pending.user + st.pending.tools + st.pending.attachments + st.pending.sys;
        const rawBaseline = Math.max(0, curIn - step0Known);
        if (rawBaseline > MAX_PLAUSIBLE_AGY_KERNEL_BASELINE) {
          st.kernelBaselineTokens = FALLBACK_AGY_KERNEL_BASELINE;
          st.kernelBaselineEstimated = true;
          st.userTokens += st.pending.user + (rawBaseline - FALLBACK_AGY_KERNEL_BASELINE);
        } else {
          st.kernelBaselineTokens = rawBaseline;
          st.kernelBaselineEstimated = false;
          st.userTokens += st.pending.user;
        }
        st.toolsTokens += st.pending.tools;
        st.exactAttachmentsTokens = (st.exactAttachmentsTokens || 0) + st.pending.attachments;
        st.sysMsgTokens += st.pending.sys;
      } else if (st.prevTotalUsed === 0 && st.isPostCompactionNoStepYet) {
        // CHECKPOINT 后的第一步：真实输入 = 内核基线 + 压缩摘要(+携带媒体) + 首条新消息。
        // 内核固定基线不可能高于「压后真实输入 - 压缩摘要 - 本步新增」；若此前基线偏高或为半路粗估，立即按实测自校准。
        const pendingSum = st.pending.user + st.pending.tools + st.pending.attachments + st.pending.sys;
        const maxPossibleKernel = Math.max(0, curIn - st.compactionTokens - pendingSum);
        if (st.kernelBaselineEstimated || st.kernelBaselineTokens > maxPossibleKernel) {
          st.kernelBaselineTokens = maxPossibleKernel;
          st.kernelBaselineEstimated = false;
        }
        const postCpPayload = Math.max(0, curIn - st.kernelBaselineTokens);
        if (postCpPayload >= pendingSum + st.compactionTokens) {
          st.userTokens += st.pending.user;
          st.toolsTokens += st.pending.tools;
          st.exactAttachmentsTokens = (st.exactAttachmentsTokens || 0) + st.pending.attachments;
          st.sysMsgTokens += st.pending.sys;
          // CHECKPOINT 除摘要文本外常随上下文携带先前图片/结构块，归入压缩延续部分
          st.compactionTokens = Math.max(st.compactionTokens, postCpPayload - pendingSum);
        } else {
          // 压后真实输入比估算还紧：按比例切分压缩摘要与本步消息
          const totalW = st.compactionTokens + pendingSum;
          if (totalW > 0) {
            const compShare = Math.round((postCpPayload * st.compactionTokens) / totalW);
            st.compactionTokens = compShare;
            allocateDeltaToBuckets(st, Math.max(0, postCpPayload - compShare), st.pending);
          }
        }
      } else if (st.prevTotalUsed > 0) {
        // 常规后续步骤：用相邻两步真实输入差值精准归因本步新增的工具输出/用户消息/图片，彻底消除字符粗估误差
        const stepDelta = curIn - st.prevTotalUsed;
        const pendingSum = st.pending.user + st.pending.tools + st.pending.attachments + st.pending.sys;
        if (stepDelta > 0 && pendingSum > 0) {
          allocateDeltaToBuckets(st, stepDelta, st.pending);
        } else if (pendingSum > 0) {
          st.userTokens += st.pending.user;
          st.toolsTokens += st.pending.tools;
          st.exactAttachmentsTokens = (st.exactAttachmentsTokens || 0) + st.pending.attachments;
          st.sysMsgTokens += st.pending.sys;
        }
      }
      st.pending = { user: 0, tools: 0, attachments: 0, sys: 0 };

      // 用真实 output_tokens 精准归因模型本步输出（包含完整未摘要的内部思考 token + 工具调用参数 + 正文回复）
      if (outTok > 0) {
        const knownOut = estToolCalls + estAssistant;
        if (outTok >= knownOut) {
          st.toolsTokens += estToolCalls;
          st.assistantTokens += estAssistant;
          st.thoughtTokens += Math.max(0, outTok - knownOut);
        } else if (knownOut > 0) {
          const tcShare = Math.round((outTok * estToolCalls) / knownOut);
          st.toolsTokens += tcShare;
          st.assistantTokens += Math.max(0, outTok - tcShare);
        } else {
          st.thoughtTokens += outTok;
        }
      } else {
        st.toolsTokens += estToolCalls;
        st.assistantTokens += estAssistant;
        st.thoughtTokens += estThinkSummary;
      }

      const retainedOut = outTok > 0
        ? Math.min(outTok, estToolCalls + estAssistant)
        : (estToolCalls + estAssistant);
      st.isPostCompactionNoStepYet = false;
      // prevTotalUsed 仅保留会进入下轮 Prompt 的工具调用/正文输出，防止未留存思考让下步 stepDelta 变负；
      // lastReportedUsed 仍保留本步完整 input + cache + output，与实时 usage_update.used 口径对齐。
      st.prevTotalUsed = curIn + retainedOut;
      st.lastReportedUsed = curIn + outTok;
      st.lastStepUsage = {
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        cacheWriteTokens: 0,
        outputTokens: outTok,
      };
    } else {
      st.toolsTokens += estToolCalls;
      st.assistantTokens += estAssistant;
      st.thoughtTokens += estThinkSummary;
    }
    return;
  }

  if (type === 'GENERIC') {
    if (obj.content) st.pending.tools += est(obj.content);
    return;
  }

  if (type === 'SYSTEM_MESSAGE') {
    const content = String(obj.content || '');
    const tok = est(content);
    if (/Task id\s+"/i.test(content)) st.pending.tools += tok;
    else st.pending.sys += tok;
  }
}

function buildAgySnapshot(filePath, st) {
  if (!st || st.records <= 0) return null;
  const fallbackPostCompactUsed = st.isPostCompactionNoStepYet
    ? (st.kernelBaselineTokens + st.compactionTokens)
    : 0;
  // 若尚未产生任何 PLANNER_RESPONSE（极早期状态），回退到 pending 估算
  const noPlannerYet = st.lastReportedUsed <= 0 && !st.isPostCompactionNoStepYet;
  const userTokens = st.userTokens + (noPlannerYet ? st.pending.user : 0);
  const toolsTokens = st.toolsTokens + (noPlannerYet ? st.pending.tools : 0);
  const sysMsgTokens = st.sysMsgTokens + (noPlannerYet ? st.pending.sys : 0);
  const attachmentsTokens = (st.exactAttachmentsTokens || 0) + (noPlannerYet ? st.pending.attachments : 0);

  return {
    source: 'agy-transcript',
    filePath,
    hasData: true,
    isPostCompactionNoStepYet: st.isPostCompactionNoStepYet,
    reportedUsed: st.lastReportedUsed > 0 ? st.lastReportedUsed : fallbackPostCompactUsed,
    kernelTokens: st.kernelBaselineTokens,
    hasCompaction: st.hasCompaction,
    compactionCount: st.compactionCount,
    lastCompactionMarker: st.lastCompactionMarker,
    compactionTokens: st.compactionTokens,
    compactionDetail: '',
    userTokens,
    assistantTokens: st.assistantTokens,
    thoughtTokens: st.thoughtTokens,
    sysMsgTokens,
    hasInjectedNotes: st.hasInjectedNotes,
    activeTurns: st.activeTurns,
    toolsTokens,
    toolCallsCount: st.toolCallsCount,
    imageCount: st.imageCount,
    fileCount: st.fileCount,
    attachmentsTokens,
    lastStepUsage: st.lastStepUsage,
  };
}

export function readAgyContextLedger({ cliSessionId, agyDataDir, estimateTokens }) {
  const filePath = resolveAgyTranscriptPath(agyDataDir, cliSessionId);
  if (!filePath) return null;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }
  if (!stat.isFile() || stat.size <= 0) return null;

  const cached = agyLedgerCache.get(filePath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.snapshot;
  }

  const incremental = Boolean(cached && stat.size >= cached.offset && cached.offset > 0);
  const st = incremental ? cached.state : createAgyState();
  const startOffset = incremental ? cached.offset : 0;

  let fd = -1;
  try {
    fd = fs.openSync(filePath, 'r');
    const nextOffset = streamCompleteLines(fd, startOffset, stat.size, (line) => {
      feedAgyLine(st, line, estimateTokens);
    });
    const snapshot = buildAgySnapshot(filePath, st);
    setLru(agyLedgerCache, filePath, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      offset: nextOffset,
      state: st,
      snapshot,
    });
    return snapshot;
  } catch {
    return null;
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/* ── Kimi Code CLI (`wire.jsonl`) ── */

function createKimiState() {
  return {
    records: 0,
    systemPromptTokens: 0,
    toolDefsTokens: 0,
    hasExactToolsSnapshot: false,
    hasCompaction: false,
    compactionCount: 0,
    lastResetOffset: 0,
    lastCompactionMarker: '',
    compactionSummaryTokens: 0,
    compactionTokensAfter: 0,
    keptUserMessageCount: 0,
    isPostCompactionNoStepYet: false,
    firstPostCompactInput: 0,
    firstPostCompactTurnTokens: 0,
    activeTurns: 0,
    userTokens: 0,
    assistantTokens: 0,
    currentTurnThinkTokens: 0,
    sawThinking: false,
    sysMsgTokens: 0,
    toolCallsCount: 0,
    toolsTokens: 0,
    imageCount: 0,
    fileCount: 0,
    hasInjectedNotes: false,
    lastReportedUsed: 0,
    lastStepUsage: null,
  };
}

function feedKimiMetaLine(st, line, est) {
  if (!line || line[0] !== '{') return;
  if (!line.includes('"profile.bind"')
    && !line.includes('"llm.tools_snapshot"')
    && !line.includes('"tools.settled"')
    && !line.includes('"mcp.tools_discovered"')) {
    return;
  }
  let obj;
  try { obj = JSON.parse(line); } catch { return; }
  if (!obj || typeof obj !== 'object') return;
  if (obj.type === 'profile.bind' && typeof obj.systemPrompt === 'string') {
    st.systemPromptTokens = est(obj.systemPrompt);
  } else if (obj.type === 'llm.tools_snapshot' && Array.isArray(obj.tools)) {
    st.toolDefsTokens = est(JSON.stringify(obj.tools));
    st.hasExactToolsSnapshot = true;
  } else if (obj.type === 'tools.settled' && Array.isArray(obj.tools) && !st.hasExactToolsSnapshot) {
    st.toolDefsTokens = est(JSON.stringify(obj.tools));
  } else if (obj.type === 'mcp.tools_discovered' && Array.isArray(obj.tools) && !st.hasExactToolsSnapshot && st.toolDefsTokens === 0) {
    st.toolDefsTokens = est(JSON.stringify(obj.tools));
  }
}

function feedKimiLine(st, line, est, lineOffset = -1) {
  if (!line || line[0] !== '{') return;
  // 快速跳过无关 bookkeeping 行，避免大文件冗余 JSON.parse
  if (!line.includes('"context.')
    && !line.includes('"usage.record"')
    && !line.includes('"profile.bind"')
    && !line.includes('"llm.tools_snapshot"')
    && !line.includes('"tools.settled"')
    && !line.includes('"mcp.tools_discovered"')) {
    return;
  }
  let obj;
  try { obj = JSON.parse(line); } catch { return; }
  if (!obj || typeof obj !== 'object') return;
  const type = String(obj.type || '');
  if (!type) return;

  if (type === 'profile.bind' || type === 'llm.tools_snapshot' || type === 'tools.settled' || type === 'mcp.tools_discovered') {
    st.records += 1;
    if (type === 'profile.bind' && typeof obj.systemPrompt === 'string') {
      st.systemPromptTokens = est(obj.systemPrompt);
    } else if (type === 'llm.tools_snapshot' && Array.isArray(obj.tools)) {
      st.toolDefsTokens = est(JSON.stringify(obj.tools));
      st.hasExactToolsSnapshot = true;
    } else if (type === 'tools.settled' && Array.isArray(obj.tools) && !st.hasExactToolsSnapshot) {
      st.toolDefsTokens = est(JSON.stringify(obj.tools));
    } else if (type === 'mcp.tools_discovered' && Array.isArray(obj.tools) && !st.hasExactToolsSnapshot && st.toolDefsTokens === 0) {
      st.toolDefsTokens = est(JSON.stringify(obj.tools));
    }
    return;
  }

  if (type === 'context.clear') {
    st.records += 1;
    st.hasCompaction = false;
    st.lastCompactionMarker = '';
    st.compactionSummaryTokens = 0;
    st.compactionTokensAfter = 0;
    st.keptUserMessageCount = 0;
    st.isPostCompactionNoStepYet = false;
    st.firstPostCompactInput = 0;
    st.firstPostCompactTurnTokens = 0;
    st.activeTurns = 0;
    st.userTokens = 0;
    st.assistantTokens = 0;
    st.currentTurnThinkTokens = 0;
    st.sawThinking = false;
    st.sysMsgTokens = 0;
    st.toolCallsCount = 0;
    st.toolsTokens = 0;
    st.imageCount = 0;
    st.fileCount = 0;
    st.hasInjectedNotes = false;
    st.lastReportedUsed = 0;
    st.lastStepUsage = null;
    return;
  }

  if (type === 'context.apply_compaction') {
    st.records += 1;
    const summaryStr = String(obj.contextSummary || obj.summary || '');
    st.hasCompaction = true;
    st.compactionCount += 1;
    st.compactionSummaryTokens = est(summaryStr);
    st.compactionTokensAfter = finiteNonNeg(obj.tokensAfter);
    // 用当前压缩行的绝对文件字节偏移量作为游标，确保增量读与缓存淘汰/重启后的冷读生成完全一致的指纹
    const markerOffset = lineOffset >= 0 ? lineOffset : st.lastResetOffset;
    st.lastCompactionMarker = `kimi:${markerOffset}:${st.compactionTokensAfter}:${hashShort(summaryStr)}`;
    st.keptUserMessageCount = finiteNonNeg(obj.keptUserMessageCount);
    st.isPostCompactionNoStepYet = true;
    st.firstPostCompactInput = 0;
    st.firstPostCompactTurnTokens = 0;
    st.activeTurns = 0;
    st.userTokens = 0;
    st.assistantTokens = 0;
    st.currentTurnThinkTokens = 0;
    st.sawThinking = false;
    st.sysMsgTokens = 0;
    st.toolCallsCount = 0;
    st.toolsTokens = 0;
    st.imageCount = 0;
    st.fileCount = 0;
    st.hasInjectedNotes = false;
    st.lastReportedUsed = st.compactionTokensAfter;
    st.lastStepUsage = null;
    return;
  }

  if (type === 'context.append_message') {
    st.records += 1;
    const msg = obj.message;
    if (!msg || typeof msg !== 'object') return;
    const role = String(msg.role || '');
    const parts = Array.isArray(msg.content)
      ? msg.content
      : (typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : []);
    let textBuf = '';
    let imgs = 0;
    for (const p of parts) {
      if (!p) continue;
      if (typeof p === 'string') {
        textBuf += p;
      } else if (p.type === 'text' && typeof p.text === 'string') {
        textBuf += p.text;
      } else if (p.type === 'image' || p.type === 'image_url' || String(p.mime_type || p.mimeType || '').startsWith('image/')) {
        imgs += 1;
      }
    }
    const trimmed = textBuf.trim();
    const isSystemReminder = trimmed.startsWith('<system-reminder>');
    const tok = est(textBuf);
    if (role === 'user') {
      if (isSystemReminder) {
        st.sysMsgTokens += tok;
      } else {
        st.activeTurns += 1;
        // Kimi 跨轮通常会丢弃上一轮的中间思考块，切入新用户回合时重置本轮思考计数
        st.currentTurnThinkTokens = 0;
        st.userTokens += tok;
        const fileCnt = countAttachedFileTags(textBuf);
        if (fileCnt > 0) st.fileCount += fileCnt;
        if (textBuf.includes('[项目工程规范') || textBuf.includes('[可用已启用技能]') || textBuf.includes('[模块索引同步]')) {
          st.hasInjectedNotes = true;
        }
      }
      st.imageCount += imgs;
      if (st.isPostCompactionNoStepYet) {
        st.firstPostCompactTurnTokens += tok + (imgs * 1024);
      }
    } else if (role === 'assistant') {
      st.assistantTokens += tok;
    } else {
      st.sysMsgTokens += tok;
    }
    return;
  }

  if (type === 'context.append_loop_event') {
    const ev = obj.event;
    if (!ev || typeof ev !== 'object') return;
    st.records += 1;
    const evType = String(ev.type || '');
    if (evType === 'content.part') {
      const part = ev.part;
      if (!part || typeof part !== 'object') return;
      if (part.type === 'think' && part.think) {
        st.currentTurnThinkTokens += est(part.think);
        st.sawThinking = true;
      } else if (part.type === 'text' && part.text) {
        st.assistantTokens += est(part.text);
      }
      return;
    }
    if (evType === 'tool.call') {
      st.toolCallsCount += 1;
      const argsStr = typeof ev.args === 'string'
        ? ev.args
        : (ev.args ? JSON.stringify(ev.args) : '');
      st.toolsTokens += est(ev.name || '') + est(argsStr);
      return;
    }
    if (evType === 'tool.result') {
      const res = ev.result;
      const outStr = typeof res === 'string'
        ? res
        : (res && typeof res.output === 'string' ? res.output : (res ? JSON.stringify(res) : ''));
      if (outStr) st.toolsTokens += est(outStr);
      return;
    }
    if (evType === 'step.end' && ev.usage && typeof ev.usage === 'object') {
      applyKimiStepUsage(st, ev.usage);
    }
    return;
  }

  if (type === 'usage.record' && obj.usage && typeof obj.usage === 'object') {
    const scope = String(obj.usageScope || obj.usage_scope || '').trim().toLowerCase();
    if (scope === 'prediction' || scope === 'session') return;
    st.records += 1;
    applyKimiStepUsage(st, obj.usage);
  }
}

function applyKimiStepUsage(st, u) {
  const inOther = finiteNonNeg(u.inputOther ?? u.input_other ?? u.inputTokens ?? u.input_tokens);
  const cRead = finiteNonNeg(u.inputCacheRead ?? u.input_cache_read ?? u.cachedReadTokens ?? u.cache_read_input_tokens);
  const cWrite = finiteNonNeg(u.inputCacheCreation ?? u.input_cache_creation ?? u.cachedWriteTokens ?? u.cache_creation_input_tokens);
  const outTok = finiteNonNeg(u.output ?? u.outputTokens ?? u.output_tokens);
  const totalIn = inOther + cRead + cWrite;
  if (totalIn <= 0) return;
  if (st.isPostCompactionNoStepYet) {
    st.firstPostCompactInput = totalIn;
    st.isPostCompactionNoStepYet = false;
  }
  st.lastReportedUsed = totalIn + outTok;
  st.lastStepUsage = {
    inputTokens: inOther,
    cacheReadTokens: cRead,
    cacheWriteTokens: cWrite,
    outputTokens: outTok,
  };
}

function buildKimiSnapshot(filePath, st) {
  if (!st || st.records <= 0) return null;
  const kernelTokens = st.systemPromptTokens + st.toolDefsTokens;
  let compactionCarry = 0;
  if (st.hasCompaction) {
    if (st.isPostCompactionNoStepYet && st.compactionTokensAfter > 0) {
      compactionCarry = Math.max(0, st.compactionTokensAfter - kernelTokens - st.compactionSummaryTokens);
    } else if (st.firstPostCompactInput > 0 && st.keptUserMessageCount > 0) {
      compactionCarry = Math.max(0, st.firstPostCompactInput - kernelTokens - st.compactionSummaryTokens - st.firstPostCompactTurnTokens);
    }
  }
  const compactionTokens = st.hasCompaction ? (st.compactionSummaryTokens + compactionCarry) : 0;
  const compactionDetail = (st.hasCompaction && st.keptUserMessageCount > 0)
    ? `含保留 ${st.keptUserMessageCount} 条消息`
    : '';

  return {
    source: 'kimi-wire',
    filePath,
    hasData: true,
    isPostCompactionNoStepYet: st.isPostCompactionNoStepYet,
    reportedUsed: st.lastReportedUsed,
    kernelTokens,
    hasCompaction: st.hasCompaction,
    compactionCount: st.compactionCount,
    lastCompactionMarker: st.lastCompactionMarker,
    compactionTokens,
    compactionDetail,
    userTokens: st.userTokens,
    assistantTokens: st.assistantTokens,
    thoughtTokens: st.currentTurnThinkTokens,
    sawThinking: st.sawThinking,
    sysMsgTokens: st.sysMsgTokens,
    hasInjectedNotes: st.hasInjectedNotes,
    activeTurns: st.activeTurns,
    toolsTokens: st.toolsTokens,
    toolCallsCount: st.toolCallsCount,
    imageCount: st.imageCount,
    fileCount: st.fileCount,
    attachmentsTokens: st.imageCount * 1024,
    lastStepUsage: st.lastStepUsage,
  };
}

export function readKimiContextLedger({ cliSessionId, dataDir, estimateTokens }) {
  const filePath = resolveKimiWireFilePath(dataDir, cliSessionId);
  if (!filePath) return null;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }
  if (!stat.isFile() || stat.size <= 0) return null;

  const cached = kimiLedgerCache.get(filePath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.snapshot;
  }

  const incremental = Boolean(cached && stat.size >= cached.offset && cached.offset > 0);
  const st = incremental ? cached.state : createKimiState();

  let fd = -1;
  try {
    fd = fs.openSync(filePath, 'r');
    let startOffset = incremental ? cached.offset : 0;
    if (!incremental) {
      const resetOffset = findLastKimiResetLineOffset(fd, stat.size);
      if (resetOffset > 0) {
        st.lastResetOffset = resetOffset;
        // 跳过旧历史前，先扫文件头部提取真实 systemPrompt 与工具定义快照
        const headEnd = Math.min(resetOffset, KIMI_HEAD_SCAN_BYTES);
        streamCompleteLines(fd, 0, headEnd, (line) => {
          feedKimiMetaLine(st, line, estimateTokens);
        });
        startOffset = resetOffset;
      }
    }
    const nextOffset = streamCompleteLines(fd, startOffset, stat.size, (line, lineOffset) => {
      feedKimiLine(st, line, estimateTokens, lineOffset);
    });
    const snapshot = buildKimiSnapshot(filePath, st);
    setLru(kimiLedgerCache, filePath, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      offset: nextOffset,
      state: st,
      snapshot,
    });
    return snapshot;
  } catch {
    return null;
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/**
 * 统一入口：根据会话所属 CLI 内核读取其真实本地上下文账本（带字节偏移增量缓存）。
 * 无对应本地文件或尚无有效记录时返回 null，由调用方平滑回退至网关事件统计。
 */
export function inspectCliContextLedger({
  harness,
  cliSessionId,
  dataDir = '',
  agyDataDir = DEFAULT_AGY_DATA_DIR,
  estimateTokens,
} = {}) {
  const sid = String(cliSessionId || '').trim();
  if (!sid || typeof estimateTokens !== 'function') return null;
  const h = String(harness || '').trim().toLowerCase();
  if (h === 'kimi' || sid.startsWith('session_')) {
    if (!dataDir) return null;
    return readKimiContextLedger({ cliSessionId: sid, dataDir, estimateTokens });
  }
  if (h === 'agy') {
    return readAgyContextLedger({ cliSessionId: sid, agyDataDir, estimateTokens });
  }
  return null;
}

/**
 * 读取底层 CLI 会话日志里最新一条真实压缩记录（agy `CHECKPOINT` / kimi `context.apply_compaction`）的精确游标。
 * 供 `acp-events` 强关联核验是否真实发生过底层内核压缩，彻底替代基于 token 跌幅的猜测。
 */
export function readCliCompactionMarker({
  harness,
  cliSessionId,
  dataDir = '',
  agyDataDir = DEFAULT_AGY_DATA_DIR,
  estimateTokens = (t) => Math.ceil(String(t || '').length / 3),
} = {}) {
  const snap = inspectCliContextLedger({ harness, cliSessionId, dataDir, agyDataDir, estimateTokens });
  if (!snap) return null;
  return {
    hasCompaction: Boolean(snap.hasCompaction),
    compactionCount: Number(snap.compactionCount || 0),
    marker: String(snap.lastCompactionMarker || ''),
    reportedUsed: Number(snap.reportedUsed || 0),
    compactionTokens: Number(snap.compactionTokens || 0),
  };
}
