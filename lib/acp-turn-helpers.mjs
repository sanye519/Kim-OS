/**
 * ACP 回合执行器的纯函数工具集（由 lib/acp-turn-runner.mjs 拆出）。
 * 负责流式超时自适应、Token 账本残值计算、历史重放格式化、静默上游中断识别、
 * Goal 自动推进提示词拼装与附件落盘/引用整理；无进程状态，便于独立单测。
 */

import fs from 'node:fs';
import path from 'node:path';
import { AGY_DATA_DIR } from './session-store.mjs';
import { finiteNonNeg } from './util.mjs';
import {
  classifyAttachmentKind,
  formatAttachmentBytes,
  inspectSavedAttachment,
  isInsideRootPath,
} from './routes-fs-attachments.mjs';

/**
 * Resolve adaptive ACP stream-idle timeout so large-context prefill and
 * buffered tool-call JSON generation do not get falsely aborted at 90s.
 */
export function computeStreamIdleTimeoutMs(baseIdleMs, {
  ctxUsed = 0,
  hasStepStream = false,
  hadThought = false,
  turnToolCount = 0,
} = {}) {
  const base = Number(baseIdleMs || 0);
  if (!(base > 0)) return 0;
  if (base < 30000) return base;
  if (hasStepStream || hadThought || Number(ctxUsed || 0) >= 150000 || Number(turnToolCount || 0) > 0) {
    return Math.max(base, 180000);
  }
  return Math.max(base, 120000);
}

const LEDGER_USAGE_PARTS = ['inputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'outputTokens'];

export function sumLedgerParts(u) {
  return LEDGER_USAGE_PARTS.reduce((acc, k) => acc + finiteNonNeg(u?.[k]), 0);
}

export function computeResidualLedgerUsage(totalUsage, alreadyRecorded) {
  const out = { inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0 };
  for (const k of LEDGER_USAGE_PARTS) {
    out[k] = Math.max(0, Math.round(finiteNonNeg(totalUsage?.[k])) - Math.round(finiteNonNeg(alreadyRecorded?.[k])));
  }
  return out;
}

const REPLAY_NOISE_TOOL_RE = /(?:^|[_:])(?:notify_user|update_steps|subagent_status)\b/i;

export function truncatePreserveHeadTail(text, maxChars, headRatio = 0.65) {
  const raw = String(text || '');
  if (raw.length <= maxChars) return raw;
  const headLen = Math.max(200, Math.floor(maxChars * headRatio));
  const tailLen = Math.max(120, maxChars - headLen - 28);
  const omitted = Math.max(0, raw.length - headLen - tailLen);
  return `${raw.slice(0, headLen)}\n…[中间省略 ${omitted} 字符]…\n${raw.slice(-tailLen)}`;
}

export function summarizeReplayTurnTools(tools, maxItems = 12) {
  if (!Array.isArray(tools) || !tools.length) return [];
  const lines = [];
  for (const tl of tools) {
    if (!tl) continue;
    const title = String(tl.title || tl.toolName || tl.kind || 'tool').replace(/\s+/g, ' ').trim().slice(0, 90);
    if (!title || REPLAY_NOISE_TOOL_RE.test(title)) continue;
    const paths = [];
    if (tl.path) paths.push(String(tl.path));
    if (Array.isArray(tl.diffs)) {
      for (const d of tl.diffs) {
        if (d?.path && !paths.includes(String(d.path))) paths.push(String(d.path));
      }
    }
    const status = String(tl.status || 'completed').toLowerCase();
    const pathPart = paths.length ? ` (${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` 等${paths.length}个文件` : ''})` : '';
    const isErr = status === 'failed' || status === 'error';
    const errNote = isErr && tl.rawOutput
      ? ` — ${String(tl.rawOutput).replace(/\s+/g, ' ').trim().slice(0, 140)}`
      : '';
    lines.push(`- ${title}${pathPart} [${status}]${errNote}`);
  }
  return lines.slice(-maxItems);
}

function buildSingleReplayTurnLines(t, {
  isRecent = false,
  recentUserLimit = 6000,
  olderUserLimit = 2400,
  recentAssistantLimit = 7200,
  olderAssistantLimit = 1800,
  includeRecentTools = true,
  maxToolItems = 12,
} = {}) {
  const parts = [];
  if (!t) return parts;
  if (t.user) {
    parts.push(`User: ${truncatePreserveHeadTail(t.user, isRecent ? recentUserLimit : olderUserLimit, 0.7)}`);
  }
  if (includeRecentTools && isRecent && Array.isArray(t.tools) && t.tools.length) {
    const toolLines = summarizeReplayTurnTools(t.tools, maxToolItems);
    if (toolLines.length) {
      parts.push(`[本轮关键工具与文件记录]\n${toolLines.join('\n')}`);
    }
  }
  if (t.assistant) {
    parts.push(`Assistant: ${truncatePreserveHeadTail(t.assistant, isRecent ? recentAssistantLimit : olderAssistantLimit, 0.65)}`);
  }
  return parts;
}

/**
 * Format active history turns for ACP context replay / cross-model bridge so the
 * latest turns keep full task details, completion conclusions, and key file/tool traces.
 * When `maxContextTokens` or `maxChars` is provided, packs as many recent turns as fit
 * inside the target model's context budget instead of cutting at a hardcoded turn count.
 */
export function formatReplayTurnLines(turns, {
  recentFullTurns = 2,
  recentUserLimit = 6000,
  olderUserLimit = 2400,
  recentAssistantLimit = 7200,
  olderAssistantLimit = 1800,
  includeRecentTools = true,
  maxToolItems = 12,
  maxContextTokens = 0,
  maxChars = 0,
  budgetRatio = 0.25,
  maxTurns = 80,
} = {}) {
  const list = Array.isArray(turns) ? turns : [];
  if (!list.length) return [];
  const recentCutoff = Math.max(0, list.length - Math.max(0, Number(recentFullTurns) || 0));
  const explicitChars = Number(maxChars || 0);
  const ctxTokens = Number(maxContextTokens || 0);
  const ratio = Number(budgetRatio) > 0 ? Number(budgetRatio) : 0.25;
  const charBudget = explicitChars > 0
    ? explicitChars
    : (ctxTokens > 0
      ? Math.max(24000, Math.min(240000, Math.round(Math.max(16000, ctxTokens) * ratio * 3)))
      : 0);

  if (!(charBudget > 0)) {
    const parts = [];
    for (let i = 0; i < list.length; i += 1) {
      parts.push(...buildSingleReplayTurnLines(list[i], {
        isRecent: i >= recentCutoff,
        recentUserLimit,
        olderUserLimit,
        recentAssistantLimit,
        olderAssistantLimit,
        includeRecentTools,
        maxToolItems,
      }));
    }
    return parts;
  }

  const turnCap = Math.max(1, Number(maxTurns) || 80);
  const selectedReversed = [];
  let usedChars = 0;
  for (let i = list.length - 1; i >= 0 && selectedReversed.length < turnCap; i -= 1) {
    const lines = buildSingleReplayTurnLines(list[i], {
      isRecent: i >= recentCutoff,
      recentUserLimit,
      olderUserLimit,
      recentAssistantLimit,
      olderAssistantLimit,
      includeRecentTools,
      maxToolItems,
    });
    if (!lines.length) continue;
    const blockChars = lines.reduce((sum, line) => sum + line.length + 1, 0);
    if (selectedReversed.length > 0 && usedChars + blockChars > charBudget) break;
    selectedReversed.push(lines);
    usedChars += blockChars;
  }
  selectedReversed.reverse();
  return selectedReversed.flat();
}

export function detectSilentUpstreamAbort(resVal, {
  stepText = '',
  tailText = '',
  turnCancelMode = null,
  repetitionStopped = false,
} = {}) {
  if (turnCancelMode || repetitionStopped) return null;
  if (String(resVal?.stopReason || '') === 'cancelled') {
    return {
      reason: 'unexpected_cancel',
      message: '模型内核意外中断返回 cancelled（可能由上游断流/EOF引起）',
      detail: '上游断流中断，自动重连续跑',
      dropSid: true,
    };
  }
  const candidates = [tailText, stepText]
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  for (const cand of candidates) {
    if (
      cand.length <= 360
      && /^(?:⚠\s*)?(?:NOT_FOUND\s*\(\s*code\s*404\s*\)|Requested entity was not found\b)/i.test(cand)
    ) {
      return {
        reason: 'swallowed_404',
        message: cand.slice(0, 220),
        detail: '上游会话实体失效 (404)，自动重连续跑',
        dropSid: true,
      };
    }
    const lastLine = cand.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop() || '';
    if (
      lastLine.length <= 240
      && /^⚠\s*(?:NOT_FOUND\s*\(\s*code\s*404\s*\)|Requested entity was not found\b)/i.test(lastLine)
    ) {
      return {
        reason: 'swallowed_404',
        message: lastLine.slice(0, 220),
        detail: '上游会话实体失效 (404)，自动重连续跑',
        dropSid: true,
      };
    }
  }
  return null;
}

export function buildGoalStartPrompt(goal, userText) {
  const crit = goal.criteria ? `\n完成标准：${goal.criteria}` : '';
  return [
    `[Goal 状态机已启动 · 第 1/${goal.maxTurns} 轮]`,
    `目标：${goal.objective}${crit}`,
    `执行约定：请自主分步推进并验证。每轮结束时若全部标准已达成并验证，请在回复末尾输出 [[GOAL_DONE: 简明完成结论]]；若遇权限/外部依赖等卡点无法继续，请输出 [[GOAL_STUCK: 原因说明]]；若尚未完成请直接汇报本轮进度，系统会自动发起下一轮推进。`,
    userText ? `\n当前补充指令：\n${userText}` : '',
  ].filter(Boolean).join('\n');
}

export function buildGoalContinuePrompt(goal) {
  const nextTurn = (goal.turns || 0) + 1;
  const crit = goal.criteria ? `\n完成标准：${goal.criteria}` : '';
  return [
    `[Goal 自动推进 · 第 ${nextTurn}/${goal.maxTurns} 轮]`,
    `目标：${goal.objective}${crit}`,
    `请基于目前状态继续推进下一步并验证：若全部完成请总结并在末尾输出 [[GOAL_DONE: 简明结论]]；若受阻无法推进请输出 [[GOAL_STUCK: 原因说明]]；否则继续推进本轮步骤。`,
  ].join('\n');
}

export function buildNativeGoalPrompt(goal, userText = '', { isResume = false } = {}) {
  const obj = String(goal?.objective || '').trim();
  const crit = String(goal?.criteria || '').trim();
  const extra = String(userText || '').trim();
  const parts = [];
  if (isResume) {
    parts.push(`继续推进并完成目标：${obj || extra || '当前任务'}`);
  } else if (extra && obj && extra !== obj) {
    parts.push(obj, extra);
  } else {
    parts.push(obj || extra || '完成当前目标任务');
  }
  if (crit) parts.push(`完成标准：${crit}`);
  return `/goal ${parts.filter(Boolean).join('\n')}`.trim();
}

export function sanitizeAttachmentSegment(raw, fallback = 'att') {
  const clean = String(raw || '').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/^\.+/, '').trim();
  return clean.slice(0, 120) || fallback;
}

/**
 * Stage uploaded attachments inside the active ACP session's official scratch
 * directory when they live outside the current workspace, avoiding sandbox blocks
 * without polluting the user's project tree.
 */
export function stageAttachmentPathForAcp(savedPath, fileMeta, s, { log = () => {} } = {}) {
  const src = String(savedPath || '').trim();
  if (!src) return '';
  try {
    if (!fs.existsSync(src)) return src;
    const st = fs.statSync(src);
    if (!st.isFile()) return src;
    if (s?.cwd && isInsideRootPath(src, s.cwd)) return src;
    const sid = String(s?.sid || '').trim();
    if (!sid) return src;
    const brainRoot = path.join(AGY_DATA_DIR, 'brain', sanitizeAttachmentSegment(sid, 'session'));
    if (isInsideRootPath(src, brainRoot)) return src;
    const attKey = sanitizeAttachmentSegment(fileMeta?.id || path.basename(path.dirname(src)) || 'att', 'att');
    const fileName = sanitizeAttachmentSegment(fileMeta?.name || path.basename(src) || 'file', 'file');
    const destDir = path.join(brainRoot, 'scratch', 'attachments', attKey);
    const destPath = path.join(destDir, fileName);
    fs.mkdirSync(destDir, { recursive: true });
    try {
      if (fs.existsSync(destPath)) {
        const dstStat = fs.statSync(destPath);
        if (dstStat.size === st.size && ((st.ino > 0 && dstStat.ino === st.ino) || Math.abs(dstStat.mtimeMs - st.mtimeMs) < 10)) {
          return destPath;
        }
        fs.unlinkSync(destPath);
      }
    } catch { /* ignore */ }
    try {
      fs.linkSync(src, destPath);
      return destPath;
    } catch {
      fs.copyFileSync(src, destPath);
      return destPath;
    }
  } catch (err) {
    log('[att:stage-fail]', src, err?.message || err);
    return src;
  }
}

const AUDIO_MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};

export function extractInlineAudioBlocks(files, { maxBytes = 18 * 1024 * 1024, maxCount = 4 } = {}) {
  const audioBlocks = [];
  const inlinedIds = new Set();
  const skippedNotes = [];
  if (!Array.isArray(files) || !files.length) return { audioBlocks, inlinedIds, skippedNotes };
  for (let i = 0; i < files.length; i += 1) {
    const f = files[i];
    if (!f || typeof f !== 'object') continue;
    const name = String(f.name || '').trim();
    const ext = path.extname(name).toLowerCase();
    const rawMime = String(f.mimeType || '').split(';')[0].trim().toLowerCase();
    const kind = String(f.kind || classifyAttachmentKind(name, rawMime));
    if (kind !== 'audio' && !rawMime.startsWith('audio/') && !AUDIO_MIME_BY_EXT[ext]) continue;
    const mimeType = rawMime.startsWith('audio/') ? rawMime : (AUDIO_MIME_BY_EXT[ext] || 'audio/mpeg');
    const key = String(f.id || f.savedPath || name || `audio-${i}`);
    if (audioBlocks.length >= maxCount) {
      skippedNotes.push(`音频「${name || key}」超出单轮直传上限（最多 ${maxCount} 个），已保留本地路径供工具读取`);
      continue;
    }
    const savedPath = String(f.savedPath || '').trim();
    if (!savedPath || !fs.existsSync(savedPath)) continue;
    let st;
    try { st = fs.statSync(savedPath); } catch { continue; }
    if (!st.isFile() || st.size <= 0) continue;
    if (st.size > maxBytes) {
      skippedNotes.push(`音频「${name || path.basename(savedPath)}」(${formatAttachmentBytes(st.size)}) 超过直传大小上限 (${formatAttachmentBytes(maxBytes)})，已保留本地路径供工具读取`);
      continue;
    }
    try {
      const data = fs.readFileSync(savedPath).toString('base64');
      if (!data) continue;
      audioBlocks.push({ type: 'audio', data, mimeType });
      inlinedIds.add(key);
    } catch { /* ignore */ }
  }
  return { audioBlocks, inlinedIds, skippedNotes };
}

export function buildFileAttachmentBlock(files, s, { stageForAcp = false, inlinedAudioIds = null, log = () => {} } = {}) {
  if (!Array.isArray(files) || !files.length) return '';
  return files.map((f, idx) => {
    const name = String(f?.name || 'file').slice(0, 140);
    const size = Number(f?.size || 0);
    const sizeTxt = size ? formatAttachmentBytes(size) : '';
    const rawSavedPath = String(f?.savedPath || '').trim();
    const effectivePath = (stageForAcp && rawSavedPath) ? stageAttachmentPathForAcp(rawSavedPath, f, s, { log }) : rawSavedPath;
    const sourcePath = String(f?.sourcePath || '').trim();
    const kind = String(f?.kind || classifyAttachmentKind(name, f?.mimeType));
    const raw = typeof f?.content === 'string' ? f.content.slice(0, 200000) : '';
    const metaBits = [sizeTxt, f?.mimeType && f?.mimeType !== 'application/octet-stream' ? f?.mimeType : ''].filter(Boolean);
    const pathPart = effectivePath ? ` | 本地路径: ${effectivePath}` : (sourcePath ? ` | 原路径: ${sourcePath}` : '');
    const audioKey = String(f?.id || rawSavedPath || name || `audio-${idx}`);
    if (inlinedAudioIds instanceof Set && inlinedAudioIds.has(audioKey)) {
      return `[音频附件: ${name}${metaBits.length ? ` (${metaBits.join(', ')})` : ''}${pathPart}]\n该音频已通过原生音频通道直接传入模型，你可以直接收听分析；如需进一步处理也可访问上述本地路径。`;
    }
    const header = `[附件${kind === 'folder' ? '文件夹' : '文件'}: ${name}${metaBits.length ? ` (${metaBits.join(', ')})` : ''}${pathPart}]`;
    if (raw) {
      return `${header}\n\`\`\`\n${raw}\n\`\`\``;
    }
    const extraLines = [];
    if (Array.isArray(f?.archiveEntries) && f.archiveEntries.length) {
      const total = Number(f?.archiveTotal || f.archiveEntries.length);
      extraLines.push(`压缩包内含 ${total} 项（部分预览）：${f.archiveEntries.slice(0, 20).join(', ')}${total > 20 ? ' …' : ''}`);
    }
    if (effectivePath) {
      extraLines.push(kind === 'folder'
        ? '该文件夹位于上述本地路径，你可以直接读取或检索其中的文件。'
        : '该文件已真实保存到上述本地路径，你可以直接使用文件或终端工具读取、解压或处理它。');
    }
    return extraLines.length ? `${header}\n${extraLines.join('\n')}` : header;
  }).join('\n\n');
}

export function prepareTurnFileRefs(files, { uploadsDir = '' } = {}) {
  return files.map((f, idx) => {
    let resolvedSize = Number(f?.size || 0);
    const resolvedContent = !f?.url && typeof f?.content === 'string' && f.content ? f.content.slice(0, 200000) : '';
    const savedPath = String(f?.savedPath || '').trim();
    const isUploadedAtt = Boolean(savedPath && uploadsDir && String(f?.url || '').startsWith('/api/attachments/') && isInsideRootPath(savedPath, uploadsDir));
    if (isUploadedAtt && fs.existsSync(savedPath)) {
      try {
        const fresh = inspectSavedAttachment({
          id: String(f?.id || ''),
          name: String(f?.name || path.basename(savedPath)),
          mimeType: f?.mimeType,
          savedPath,
          sourcePath: f?.sourcePath || '',
          includeImageData: false,
        });
        resolvedSize = Number(fresh.size || resolvedSize);
        if (typeof fresh.content === 'string' && fresh.content) f.content = fresh.content;
      } catch { /* ignore */ }
    }
    if (resolvedSize) f.size = resolvedSize;
    return {
      id: String(f?.id || `file-${Date.now().toString(36)}-${idx + 1}`),
      name: String(f?.name || 'file').slice(0, 140),
      size: resolvedSize,
      mimeType: String(f?.mimeType || 'application/octet-stream').slice(0, 100),
      kind: String(f?.kind || classifyAttachmentKind(f?.name, f?.mimeType)),
      ...(savedPath ? { savedPath } : {}),
      ...(f?.sourcePath ? { sourcePath: String(f.sourcePath) } : {}),
      ...(f?.url ? { url: String(f.url) } : {}),
      ...(resolvedContent ? { content: resolvedContent } : {}),
      ...(Number(f?.archiveTotal || 0) > 0 ? { archiveTotal: Number(f.archiveTotal) } : {}),
    };
  });
}

export function normalizeGoalConfig(raw, fallbackObjective = '') {
  if (!raw || typeof raw !== 'object' || !raw.enabled) return null;
  const maxTurns = Math.max(1, Math.min(500, Number(raw.maxTurns || 100) || 100));
  const maxTokens = Math.max(20000, Math.min(50000000, Number(raw.maxTokens || 10000000) || 10000000));
  const objective = String(raw.objective || fallbackObjective || '').trim().slice(0, 300) || '完成当前目标任务';
  const criteria = String(raw.criteria || '').trim().slice(0, 400);
  return { enabled: true, objective, criteria, maxTurns, maxTokens };
}

export function hasPendingInteractiveCard(s) {
  if (!s || typeof s !== 'object') return false;
  if ((s.asks && s.asks.size > 0) || (s.planWaiters && s.planWaiters.size > 0)) return true;
  const evList = Array.isArray(s.events) ? s.events : [];
  if (!evList.length) return false;
  const lastUserIdx = evList.findLastIndex((x) => x?.t === 'user');
  const tail = lastUserIdx >= 0 ? evList.slice(lastUserIdx + 1) : evList;
  return tail.some((x) => (
    (x?.t === 'ask' && x.chosenAnswer == null)
    || (x?.t === 'plan_approval' && x.status === 'pending')
  ));
}
