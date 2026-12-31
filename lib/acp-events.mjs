import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { sanitizeSessionTitle } from './util.mjs';
import { AGY_DATA_DIR, appendKernelCompactionRecord, compactStoredDiffs, computeCompactionStats, measureToolDiffsChars } from './session-store.mjs';
import { spillToolOutputToDisk } from './compaction-engine.mjs';
import { reportedGenerationTokens, resolveContextUsed } from './token-ledger.mjs';
import { humanizeAgyInternalModelError } from './model-catalog.mjs';
import { getHarnessProfile, normalizeWireModeToUiMode } from './harness.mjs';
import { isInitialZeroUsageNoise, isSessionCompactingState } from './contracts.mjs';
import { createFileChangeNotifier } from './kimi-config.mjs';
import { resolveAgyTranscriptPath } from './cli-context-ledger.mjs';
import {
  adjustSessionUserWait,
  MIN_SPEED_DECODE_MS,
  MIN_SPEED_STREAM_CHUNKS,
  MAX_REASONABLE_TPS,
  MAX_STREAM_GAP_MS,
  parseCompactionLocalChunkText,
  syncKnownKernelCompactionMarker,
  detectKernelCompactionEvent,
  computeAcpStepReading,
  recordAcpTurnUsageSample,
  consumeAcpStepUsageDelta,
  clearAcpStepFlags,
  findRepeatedOutputCycle,
  addMetricStep,
  buildDshStepMeta,
  buildDshTurnMeta,
  resetTurnMetrics,
} from './acp-telemetry.mjs';
import { createAcpPermissionHandlers } from './acp-permissions.mjs';

export {
  adjustSessionUserWait,
  MIN_SPEED_DECODE_MS,
  MIN_SPEED_STREAM_CHUNKS,
  MAX_REASONABLE_TPS,
  MAX_STREAM_GAP_MS,
  parseCompactionLocalChunkText,
  syncKnownKernelCompactionMarker,
  detectKernelCompactionEvent,
  computeAcpStepReading,
  recordAcpTurnUsageSample,
  consumeAcpStepUsageDelta,
  clearAcpStepFlags,
  findRepeatedOutputCycle,
};

export function createAcpEvents(deps = {}) {
  const domains = deps?.domains || null;
  const cfg = domains?.config || deps;
  const sess = domains?.sessions || deps;
  const rt = domains?.runtime || deps;
  const led = domains?.ledger || deps;
  const ext = domains?.extensions || deps;

  const {
    CFG,
    DATA_DIR: cfgDataDir = '',
    log,
    settings,
    resolveModelMaxContext,
    parseCustomModel,
  } = cfg;
  const {
    panelSessions,
    ensureSessionLoaded,
    scheduleSaveSessions,
    publicQueue,
    sessionListSse,
    notifySessionsListChanged,
    getSessionAwaitingKind,
  } = sess;
  const {
    countRunningSubagents,
    maybeDrainSessionQueue,
    subagentPerms,
    publicSubagentSummary,
    notifySubWaiters = null,
    emitSubEvent,
    turnCheckpoint = null,
  } = rt;
  const {
    recordTokenUsage = null,
  } = led;
  const { noteBrowserToolActivity } = ext;
  const MAX_STORED_TOOL_TEXT_CHARS = 16 * 1024;
  const MAX_CONTENT_IMAGE_BASE64_CHARS = 8 * 1024 * 1024;
  const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled']);
  const toolSpillDir = (() => {
    const dataDir = cfgDataDir || settings?.DATA_DIR || settings?.dataDir || '';
    return dataDir ? path.join(dataDir, 'tool-spills') : '';
  })();

  const resolveCompactDataDir = () => (
    cfgDataDir || settings?.DATA_DIR || settings?.dataDir || process.env.AGY_ACP_DATA_DIR || ''
  );

  const clearKernelCompactionVerify = (s) => {
    if (!s) return;
    if (s._kernelCompactVerifyTimer) {
      clearTimeout(s._kernelCompactVerifyTimer);
      s._kernelCompactVerifyTimer = null;
    }
    if (s._kernelCompactVerifyWatcher) {
      try { s._kernelCompactVerifyWatcher.close(); } catch { /* ignore */ }
      s._kernelCompactVerifyWatcher = null;
    }
  };

  const applyDetectedKernelCompaction = (s, compactEv, { emitUsage = false, resetStepClock = true } = {}) => {
    if (!s || !compactEv) return false;
    clearKernelCompactionVerify(s);
    const wasCompacting = Number(s._kernelCompactingAt || 0) > 0;
    s._kernelCompactingAt = 0;
    s._kernelCompactBeforeUsed = 0;
    if (wasCompacting) emitTo(s, { t: 'ctx_compacting', active: false, ts: Date.now() });
    emitSession(s, compactEv);
    if (Number(compactEv.after || 0) > 0) {
      s.lastCtxUsed = Number(compactEv.after);
      if (emitUsage) {
        emitSession(s, { t: 'usage', compactionId: compactEv.compactionId || '', raw: { used: Number(compactEv.after), size: Number(compactEv.size || resolveModelMaxContext(s.model)) } });
      }
    }
    if (resetStepClock && !s._acpStepFirstStreamPerf) {
      s._acpStepStartPerf = performance.now();
      s._acpStepClockExact = true;
      s._acpStepFirstPerf = 0;
      s._acpStepToolEmitPerf = 0;
      s._acpStepHasStream = false;
      s._acpStepHasToolEmit = false;
    } else {
      // 底层内核静默自动压缩（未提前发 compaction_update）且首字先于 usage_update 到达，或延迟落盘核验命中：
      // 当前步起点秒表已混入整段压缩耗时，明确标为不精确以避免产出几十秒假 TTFT（下一步自动恢复精准计时）
      s._acpStepClockExact = false;
    }
    scheduleSaveSessions(s.id);
    if (typeof maybeDrainSessionQueue === 'function') maybeDrainSessionQueue(s);
    return true;
  };

  // 底层 CLI 自动压缩时，ACP 事件（compaction_update / usage_update）常略早于磁盘日志（CHECKPOINT / context.apply_compaction）刷盘。
  // 用 fs.watch 监听对应磁盘日志写入即刻复检，附带单一截止时间与低频安全网，避免固定阶梯轮询。
  const scheduleKernelCompactionVerify = (s, { beforeUsed, afterUsed, size, confirmedByProtocol = false } = {}) => {
    if (!s || !s.sid) return;
    clearKernelCompactionVerify(s);
    const expectedSid = String(s.sid);
    const savedBefore = Math.max(Number(beforeUsed || 0), Number(s._kernelCompactBeforeUsed || 0));
    const savedAfter = Number(afterUsed || 0);
    const dataDir = resolveCompactDataDir();
    let attemptCount = 0;
    const runVerify = () => {
      if (String(s.sid || '') !== expectedSid) {
        clearKernelCompactionVerify(s);
        return true;
      }
      const curAfter = savedAfter > 0 && (savedBefore <= 0 || savedAfter < savedBefore)
        ? savedAfter
        : Number(s.lastCtxUsed || 0);
      const compactEv = detectKernelCompactionEvent(s, {
        beforeUsed: savedBefore,
        afterUsed: curAfter,
        size: Number(size || resolveModelMaxContext(s.model)),
        source: 'acp',
        dataDir,
        allowEqualOrLedgerAfter: confirmedByProtocol,
      });
      const firstTry = attemptCount === 0;
      attemptCount += 1;
      if (compactEv) {
        applyDetectedKernelCompaction(s, compactEv, { emitUsage: confirmedByProtocol, resetStepClock: firstTry });
        return true;
      }
      return false;
    };
    if (confirmedByProtocol && runVerify()) return;
    const harnessId = String(s._sessionHarness || s.agent?.harness || 'agy').toLowerCase();
    const profile = getHarnessProfile(harnessId);
    const watchPath = profile.hasWireTelemetry && profile.wire?.resolveFilePath
      ? profile.wire.resolveFilePath(dataDir, expectedSid)
      : resolveAgyTranscriptPath(AGY_DATA_DIR, expectedSid);
    const maxWaitMs = confirmedByProtocol ? 3600 : 2200;
    const fallbackMs = confirmedByProtocol ? 900 : 800;
    s._kernelCompactVerifyWatcher = createFileChangeNotifier(watchPath, () => {
      runVerify();
    }, { fallbackMs, debounceMs: 20 });
    s._kernelCompactVerifyTimer = setTimeout(() => {
      clearKernelCompactionVerify(s);
      runVerify();
      if (typeof maybeDrainSessionQueue === 'function') maybeDrainSessionQueue(s);
    }, maxWaitMs);
    s._kernelCompactVerifyTimer.unref?.();
  };

  function normalizeToolStatus(status) {
    const lc = String(status || '').trim().toLowerCase();
    return lc === 'canceled' ? 'cancelled' : lc;
  }

  function isTerminalToolStatus(status) {
    return TERMINAL_TOOL_STATUSES.has(normalizeToolStatus(status));
  }

  function formatStoredToolOutput(s, rawText, { toolCallId = '', toolName = 'tool' } = {}) {
    const raw = String(rawText || '');
    if (!raw || raw.length <= MAX_STORED_TOOL_TEXT_CHARS) return raw;
    const spillPath = toolSpillDir
      ? spillToolOutputToDisk(raw, {
        spillDir: toolSpillDir,
        sessionId: s?.sid || s?.id || '',
        toolCallId,
        toolName,
      })
      : '';
    const headLen = 8192;
    const tailLen = 4096;
    const omitted = Math.max(0, raw.length - headLen - tailLen);
    const pointer = spillPath
      ? `\n[完整工具输出（共 ${raw.length} 字符）已落盘：${spillPath}（可用 read_file 分段读取）]`
      : '';
    return `${raw.slice(0, headLen)}\n…[中间省略 ${omitted} 字符，保留头尾预览]…\n${raw.slice(-tailLen)}${pointer}`;
  }

  function getTurnToolStates(s, create = true) {
    if (!(s._turnToolStates instanceof Map)) {
      if (!create) return null;
      s._turnToolStates = new Map();
    }
    return s._turnToolStates;
  }

  function findCurrentTurnToolCard(s, id) {
    if (!id || !Array.isArray(s?.events)) return null;
    for (let i = s.events.length - 1; i >= 0; i -= 1) {
      const x = s.events[i];
      if (x?.t === 'user') break;
      if (x?.t === 'tool' && x.id === id) return x;
    }
    return null;
  }

  function applyToolFieldsToCard(s, card, ev) {
    if (!card) return;
    const nextStatus = ev.status ? String(ev.status) : '';
    if (nextStatus && !(isTerminalToolStatus(card.status) && !isTerminalToolStatus(nextStatus))) {
      card.status = nextStatus;
    } else if (!card.status && nextStatus) {
      card.status = nextStatus;
    }
    if (ev.title) card.title = ev.title;
    if (ev.kind) card.kind = ev.kind;
    if (ev.path) card.path = ev.path;
    if (ev.rawInput !== undefined && ev.rawInput !== null && ev.rawInput !== '') card.rawInput = ev.rawInput;
    if (ev.diffs?.length) {
      card.diffsChars = Math.max(Number(card.diffsChars || 0), measureToolDiffsChars(ev.diffs));
      card.diffs = compactStoredDiffs(ev.diffs);
    }
    if (ev.rawOutput) {
      const rawOutStr = String(ev.rawOutput);
      card.rawOutputChars = Math.max(Number(card.rawOutputChars || 0), rawOutStr.length);
      if (!card.rawOutput || rawOutStr.length >= card.rawOutput.length) {
        card.rawOutput = formatStoredToolOutput(s, rawOutStr, {
          toolCallId: card.id || '',
          toolName: card.title || card.kind || 'tool',
        });
      }
    }
    if (Array.isArray(ev.images) && ev.images.length) {
      card.images = ev.images;
    }
  }

  function readableToolPhaseLabel(title, kind) {
    const raw = String(title || '').trim();
    if (/read_file|view_file|读取/i.test(raw)) return '读取文件中';
    if (/edit_file|write_file|replace|写入|编辑|修改/i.test(raw)) return '编辑文件中';
    if (/run_command|execute|terminal|shell|命令/i.test(raw)) return '执行命令中';
    if (/search|grep|find|list_dir|检索|搜索/i.test(raw)) return '检索代码中';
    if (/browser|chrome|网页/i.test(raw)) return '操作浏览器中';
    if (/subagent|invoke_subagent|子代理/i.test(raw)) return '调度子代理中';
    if (kind === 'execute') return '执行命令中';
    if (kind === 'edit') return '编辑文件中';
    if (kind === 'read') return '读取检索中';
    return raw ? `${raw.slice(0, 14)}中` : '调用工具中';
  }

  function emitLivePhase(s, phase, detail = '', toolId = '') {
    if (!s || !phase) return;
    const det = String(detail || '');
    const tid = String(toolId || '');
    if (s._livePhase === phase && s._livePhaseDetail === det && s._livePhaseToolId === tid && s._livePhaseStartedAt > 0) {
      return;
    }
    s._livePhase = phase;
    s._livePhaseDetail = det;
    s._livePhaseToolId = tid;
    s._livePhaseStartedAt = Date.now();
    emitTo(s, {
      t: 'phase',
      phase,
      detail: det,
      toolId: tid,
      startedAt: s._livePhaseStartedAt,
      ts: s._livePhaseStartedAt,
    });
  }

  function updateSessionSteps(s, rawSteps) {
    if (!s || !Array.isArray(rawSteps)) return;
    const VALID_STEP = new Set(['pending', 'in_progress', 'done', 'skipped', 'failed']);
    const steps = rawSteps
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const title = String(item.title || item.content || '').trim().slice(0, 120);
        if (!title) return null;
        const stRaw = String(item.status || 'pending').toLowerCase();
        const status = VALID_STEP.has(stRaw) ? stRaw : (stRaw === 'completed' ? 'done' : 'pending');
        return { title, status };
      })
      .filter(Boolean)
      .slice(0, 20);
    s.steps = steps;
    emitSession(s, { t: 'steps', steps, ts: Date.now() });
  }

  function finalizeSessionStepsOnCleanDone(s, stopReason, turnEndedIncomplete) {
    if (!s || stopReason !== 'end_turn' || turnEndedIncomplete || !Array.isArray(s.steps) || !s.steps.length) return false;
    // 仍有后台子代理时，不能把“已派发”误报成“全部完成”。
    if (countRunningSubagents(s) > 0 || s._turnPendingNativeBg || s._turnPendingSchedule) return false;
    if (!s.steps.some((step) => step?.status === 'pending' || step?.status === 'in_progress')) return false;
    updateSessionSteps(s, s.steps.map((step) => (
      step?.status === 'pending' || step?.status === 'in_progress' ? { ...step, status: 'done' } : step
    )));
    return true;
  }

  function emitQueueState(s) {
    emitTo(s, { t: 'queue', queue: publicQueue(s), paused: Boolean(s._queueAutoPaused), waitingOn: getSessionWaitingOn(s) });
  }

  function syncBgTasksWithKimiWire(s, { resetCursor = false } = {}) {
    if (!s) return;
    const driver = getHarnessProfile(s._sessionHarness || s.agent?.harness);
    if (!driver.hasWireTelemetry || !driver.wire?.readLifecycleDelta) return;
    const DATA_DIR = cfgDataDir || settings?.DATA_DIR || settings?.dataDir || process.env.AGY_ACP_DATA_DIR || '';
    if (!DATA_DIR || !s.sid) return;
    if (!(s._wireOpenPromptIds instanceof Set)) s._wireOpenPromptIds = new Set();
    if (resetCursor || !Number.isFinite(Number(s._bgLifecycleOffset)) || s._bgLifecycleSid !== s.sid) {
      s._bgLifecycleSid = s.sid;
      s._bgLifecycleOffset = resetCursor ? Math.max(0, driver.wire.getFileSize(DATA_DIR, s.sid) - 262144) : driver.wire.getFileSize(DATA_DIR, s.sid);
      return;
    }
    const prevOffset = s._bgLifecycleOffset;
    const res = driver.wire.readLifecycleDelta(DATA_DIR, s.sid, prevOffset);
    s._bgLifecycleOffset = res.nextOffset;
    const wireProgressed = res.nextOffset > prevOffset
      || (res.startedPromptIds?.length > 0)
      || (res.endedPromptIds?.length > 0)
      || (res.terminatedTaskIds?.length > 0);
    if (wireProgressed) {
      s._wireLastGrowthAt = Date.now();
      if (s._unsolicitedBusy) s._unsolicitedLastActivityAt = s._wireLastGrowthAt;
    }
    for (const id of res.startedPromptIds || []) s._wireOpenPromptIds.add(String(id));
    for (const id of res.endedPromptIds || []) s._wireOpenPromptIds.delete(String(id));
    if (res.cancelled) s._wireOpenPromptIds.clear();

    if (!(s.bgTasks instanceof Map) || !res.terminatedTaskIds.length || s.bgTasks.size === 0) return;
    const terminated = new Set(res.terminatedTaskIds.map(String));
    let changed = false;
    for (const id of [...s.bgTasks.keys()]) {
      if (s.bgTasks.get(id)?.kind === 'command' && terminated.has(String(id))) {
        s.bgTasks.delete(id);
        changed = true;
      }
    }
    if (changed) {
      if (!s.bgTasks.size) s._turnPendingNativeBg = false;
      emitQueueState(s);
    }
  }

  function getSessionWaitingOn(s) {
    if (!s) return { runningSubagents: 0, subagentTitles: [], bgTasks: [] };
    const now = Date.now();
    syncBgTasksWithKimiWire(s);
    const runningSubs = [...(s.subagents?.values() || [])].filter((sub) => sub && sub.status === 'running');
    const bgTasks = [];
    if (s.bgTasks instanceof Map) {
      for (const [id, task] of [...s.bgTasks.entries()]) {
        if (!task || task.isDaemon) continue;
        if (task.kind === 'timer' && task.deadlineAt && task.deadlineAt <= now - 2000) {
          s.bgTasks.delete(id);
          continue;
        }
        bgTasks.push({
          id,
          kind: task.kind || 'task',
          title: String(task.title || '后台任务').slice(0, 80),
          startedAt: Number(task.startedAt || now),
          deadlineAt: Number(task.deadlineAt || 0),
        });
      }
    }
    return {
      runningSubagents: runningSubs.length,
      subagentTitles: runningSubs.slice(0, 4).map((x) => x.description || '子代理'),
      bgTasks: bgTasks.slice(0, 4),
    };
  }

  function isCommandExecToolCall(s, u) {
    const tid = String(u?.toolCallId || '');
    const card = tid ? findCurrentTurnToolCard(s, tid) : null;
    const kindLc = String(u?.kind || card?.kind || '').toLowerCase();
    const titleStr = String(u?.title || card?.title || '').trim();
    if (/\b(?:TaskList|TaskOutput|TaskStop|Listing background tasks|Reading output of task)\b/i.test(titleStr)) return false;
    return kindLc === 'execute'
      || kindLc === 'bash'
      || /^(?:running:|run_command\b|execute\b|bash\b|shell\b|terminal\b)/i.test(titleStr);
  }

  function hasTerminalTaskOutputMarker(outText) {
    return /(?:^|\n)\s*(?:ended_at|exit_code)\s*:/i.test(String(outText || ''));
  }

  function trackBgTaskFromTool(s, u, isDone, outText = '') {
    if (!s) return;
    if (!(s.bgTasks instanceof Map)) s.bgTasks = new Map();
    const tid = String(u?.toolCallId || '');
    if (!tid) return;
    const card = findCurrentTurnToolCard(s, tid);
    const titleStr = String(u?.title || card?.title || '');
    const rawIn = u?.rawInput && typeof u.rawInput === 'object' ? u.rawInput : null;

    if (/\bschedule\b/i.test(titleStr) && rawIn) {
      if (rawIn.IsDaemon) return;
      if (Number(rawIn.DurationSeconds) > 0) {
        const sec = Math.max(1, Number(rawIn.DurationSeconds));
        const mId = String(outText || '').match(/task[_-]?id[:=\s]+([a-zA-Z0-9_/-]+)/i)?.[1] || tid;
        s.bgTasks.set(mId, {
          kind: 'timer',
          title: String(rawIn.Prompt || '定时等待任务').slice(0, 50),
          startedAt: Date.now(),
          deadlineAt: Date.now() + sec * 1000,
          isDaemon: false,
        });
        emitQueueState(s);
      }
      return;
    }

    if (/\bmanage_task\b|\bTaskStop\b/i.test(titleStr) && (rawIn?.TaskId || rawIn?.task_id)) {
      const act = String(rawIn.Action || 'kill').toLowerCase();
      if (act === 'kill' || act === 'stop' || /\bTaskStop\b/i.test(titleStr)) {
        s.bgTasks.delete(String(rawIn.TaskId || rawIn.task_id));
        if (s._turnPendingNativeBg) s._turnPendingNativeBg = false;
        emitQueueState(s);
      }
      return;
    }

    if (/\bTaskList\b|Listing background tasks/i.test(titleStr)) return;
    if (/\bTaskOutput\b|Reading output of task/i.test(titleStr)) {
      const targetTaskId = String(
        rawIn?.task_id || rawIn?.TaskId
        || titleStr.match(/Reading output of task\s+([a-zA-Z0-9_-]+)/i)?.[1]
        || '',
      );
      if (targetTaskId && isDone && outText && (!/status:\s*running/i.test(outText) || hasTerminalTaskOutputMarker(outText))) {
        if (s.bgTasks.delete(targetTaskId)) emitQueueState(s);
      }
      return;
    }

    const isExecTool = isCommandExecToolCall(s, u);
    const wentBg = Boolean(
      isExecTool
      && outText
      && !hasTerminalTaskOutputMarker(outText)
      && /task_id\s*[:=]\s*[^\s]+[\s\S]{0,240}?status:\s*running|the task now runs in the background|still running in (?:the )?background|running in background|backgrounded as task/i.test(outText),
    );
    if (wentBg && !rawIn?.IsDaemon) {
      const taskId = String(outText.match(/task[_ ]id\s*[:=]\s*([a-zA-Z0-9_-]+)/i)?.[1] || '');
      if (taskId) {
        const existing = s.bgTasks.get(taskId);
        s.bgTasks.set(taskId, {
          kind: 'command',
          title: String(rawIn?.toolSummary || rawIn?.CommandLine || rawIn?.command || titleStr || existing?.title || '后台命令').slice(0, 50),
          startedAt: Number(existing?.startedAt || Date.now()),
          deadlineAt: 0,
          isDaemon: false,
        });
        s._turnPendingNativeBg = true;
        syncBgTasksWithKimiWire(s, { resetCursor: true });
      }
      emitQueueState(s);
    } else if (isDone && s.bgTasks.has(tid) && !wentBg) {
      s.bgTasks.delete(tid);
      emitQueueState(s);
    }
  }

  function syncNativeSubagentFromTool(s, u, isUpdate, outText = '') {
    if (!s || !u?.toolCallId) return;
    const kindRaw = String(u.kind || '').toLowerCase();
    // 只有非具体动作类（other/空）的原生长工具才映射为子代理卡片，避免命令行或检索文本误触发
    if (kindRaw && kindRaw !== 'other') return;
    const titleStr = String(u.title || '');
    const rawIn = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : null;
    const stRaw = String(u.status || '').toLowerCase();
    const isDone = stRaw === 'completed' || stRaw === 'failed' || stRaw === 'error' || stRaw === 'cancelled';
    const nativeId = 'acp-' + String(u.toolCallId);
    const existingSub = s.subagents?.get(nativeId) || null;

    if (existingSub || /\b(invoke_subagent|run_workflow)\b/i.test(titleStr)) {
      if (!s.subagents) s.subagents = new Map();
      const isWorkflow = existingSub ? existingSub.agentType === 'workflow' : /\brun_workflow\b/i.test(titleStr);
      let sub = existingSub;
      if (!sub && !isUpdate) {
        s.subagentSeq = Number(s.subagentSeq || s.subagents.size || 0) + 1;
        const desc = String(
          rawIn?.Role
          || rawIn?.Description
          || (isWorkflow ? '工作流并行任务' : (rawIn?.TypeName ? `${rawIn.TypeName} 子代理` : '官方原生子代理')),
        ).trim().slice(0, 80);
        sub = {
          id: nativeId,
          seq: s.subagentSeq,
          source: 'native',
          description: desc || '原生子代理',
          prompt: String(rawIn?.Prompt || rawIn?.Description || ''),
          agentType: String(rawIn?.TypeName || (isWorkflow ? 'workflow' : 'general')),
          model: String(rawIn?.Model && rawIn.Model !== 'inherit' ? rawIn.Model : (s.model || '')),
          thought: String(s.thought || ''),
          background: true,
          status: 'running',
          startedAt: Date.now(),
          endedAt: 0,
          events: [],
          resultText: '',
          error: null,
          usage: null,
        };
        s.subagents.set(sub.id, sub);
        emitSession(s, { t: 'subagent', subagent: publicSubagentSummary(sub), ts: sub.startedAt });
        notifySessionsListChanged();
      }
      const failed = stRaw === 'failed' || stRaw === 'error';
      const cancelled = stRaw === 'cancelled';
      if (sub && outText) {
        if (sub.resultText !== outText) {
          emitSubEvent(s, sub, { t: 'chunk', text: outText.slice(sub.resultText.length) || outText });
        }
      }
      if (sub && isDone) {
        sub.status = failed ? 'failed' : (cancelled ? 'cancelled' : 'completed');
        sub.endedAt = Date.now();
        if (failed && outText) sub.error = outText.slice(0, 400);
        emitSubEvent(s, sub, { t: 'done', ts: sub.endedAt, stopReason: failed ? 'error' : (cancelled ? 'cancelled' : 'end_turn') });
        const pub = publicSubagentSummary(sub);
        const storedEv = Array.isArray(s.events) ? s.events.find((x) => x.t === 'subagent' && x.subagent?.id === sub.id) : null;
        if (storedEv) storedEv.subagent = pub;
        emitTo(s, { t: 'subagent_update', subagent: pub });
        notifySessionsListChanged();
        if (typeof notifySubWaiters === 'function') notifySubWaiters(sub);
      }
      return;
    }
  }

  function markModelOutput(s, kind) {
    if (!s || !s.busy || s._bindingAcp) return;
    const now = performance.now();
    s._lastPromptActivityPerf = now;
    if (s._acpStepClockExact !== false && !s._acpStepStartPerf) {
      s._acpStepStartPerf = s.llmStartPerf || s.turnStartPerf || now;
    }
    if (!s._acpStepFirstPerf) s._acpStepFirstPerf = now;
    if (kind === 'thought') {
      if (s._acpStepLastStreamPerf > 0 && (now - s._acpStepLastStreamPerf) > MAX_STREAM_GAP_MS) {
        s._acpStepHasLongIdleGap = true;
      }
      s._acpStepHasStream = true;
      s._acpStepThoughtChunks = (s._acpStepThoughtChunks || 0) + 1;
      if (!s._acpStepFirstThoughtPerf) s._acpStepFirstThoughtPerf = now;
      s._acpStepLastThoughtPerf = now;
      if (!s._acpStepFirstStreamPerf) s._acpStepFirstStreamPerf = now;
      s._acpStepLastStreamPerf = now;
      if (!s.firstThoughtPerf) s.firstThoughtPerf = now;
      s.lastThoughtPerf = now;
    } else if (kind === 'chunk') {
      if (s._acpStepLastStreamPerf > 0 && (now - s._acpStepLastStreamPerf) > MAX_STREAM_GAP_MS) {
        s._acpStepHasLongIdleGap = true;
      }
      s._acpStepHasStream = true;
      s._acpStepChunkCount = (s._acpStepChunkCount || 0) + 1;
      if (!s._acpStepFirstChunkPerf) s._acpStepFirstChunkPerf = now;
      s._acpStepLastChunkPerf = now;
      if (!s._acpStepFirstStreamPerf) s._acpStepFirstStreamPerf = now;
      s._acpStepLastStreamPerf = now;
      if (!s.firstChunkPerf) s.firstChunkPerf = now;
    } else if (kind === 'tool') {
      s._acpStepHasToolEmit = true;
      s._acpStepToolEmitPerf = now;
    }
  }

  function findSessionsByAgentSid(agent, sid) {
    const out = [];
    for (const s of panelSessions.values()) {
      if (s.agent === agent && s.sid === sid) out.push(s);
    }
    return out;
  }

  const NON_STORED_META_EVENTS = new Set(['title', 'commands', 'config', 'mode']);

  function recordEvent(s, ev) {
    if (!ev || NON_STORED_META_EVENTS.has(ev.t)) return;
    ensureSessionLoaded(s);
    const now = Date.now();
    s.updatedAt = now;
    s._eventSeq = Number(s._eventSeq || 0) + 1;
    const list = s.events;
    const last = list[list.length - 1];
    if (ev.t !== 'thought' && last && last.t === 'thought' && s._activeThoughtStartPerf) {
      // 仅累加块内首分片到末分片的真实思考耗时，不把末尾之后的网络空闲等待计入思考
      const endP = s._activeThoughtLastPerf || s._activeThoughtStartPerf;
      const thoughtDur = Math.max(0, Math.round(endP - s._activeThoughtStartPerf));
      last.durationMs = thoughtDur;
      s._turnThoughtMs = Number(s._turnThoughtMs || 0) + thoughtDur;
      s._activeThoughtStartPerf = 0;
      s._activeThoughtLastPerf = 0;
    }
    if (ev.t === 'chunk' || ev.t === 'thought') {
      if (ev.t === 'chunk' && s.busy && ev.text) s._turnTextBuf = (s._turnTextBuf || '') + ev.text;
      if (ev.t === 'thought') s._activeThoughtLastPerf = performance.now();
      if (last && last.t === ev.t) {
        last.text += ev.text;
      } else {
        if (ev.t === 'thought') {
          const pNow = performance.now();
          s._activeThoughtStartPerf = pNow;
          s._activeThoughtLastPerf = pNow;
        }
        list.push({ t: ev.t, text: ev.text, ts: ev.ts || now });
      }
      scheduleSaveSessions(s.id);
      return;
    }
    if (ev.t === 'usage' && !ev.compactionId) {
      // 同轮内高频刷新的上下文水位心跳原地覆盖，只保留最新一条；
      // 遇 user / ctx_compacted / done 边界或压缩后带 compactionId 的锚点即停止回溯，确保撤回与压缩水位精确还原。
      let existing = null;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const item = list[i];
        if (!item) continue;
        if (item.t === 'user' || item.t === 'ctx_compacted' || item.t === 'done') break;
        if (item.t === 'usage' && !item.compactionId) {
          existing = item;
          break;
        }
      }
      if (existing) {
        existing.raw = ev.raw;
        existing.ts = ev.ts || now;
        scheduleSaveSessions(s.id);
        return existing;
      }
    }
    if (ev.t === 'tool_update') {
      let card = findCurrentTurnToolCard(s, ev.id) || list.find((x) => x.t === 'tool' && x.id === ev.id);
      let createdCard = false;
      if (!card && ev.id) {
        createdCard = true;
        card = {
          t: 'tool',
          id: ev.id,
          title: ev.title || '工具调用',
          kind: ev.kind || 'other',
          status: ev.status || 'in_progress',
          ts: ev.ts || now,
          ...(ev.path ? { path: ev.path } : {}),
        };
        list.push(card);
      }
      applyToolFieldsToCard(s, card, ev);
      if (ev.id) {
        const map = getTurnToolStates(s);
        const st = map.get(ev.id) || {};
        map.set(ev.id, { ...st, card, status: card?.status || st.status || '' });
      }
      scheduleSaveSessions(s.id);
      if (!card) return ev;
      if (createdCard) {
        return {
          t: 'tool',
          id: card.id,
          title: card.title,
          kind: card.kind,
          status: card.status,
          ts: card.ts,
          ...(card.path ? { path: card.path } : {}),
          ...(card.rawInput !== undefined ? { rawInput: card.rawInput } : {}),
          ...(card.diffs ? { diffs: card.diffs } : {}),
          ...(card.rawOutput ? { rawOutput: card.rawOutput } : {}),
          ...(card.images ? { images: card.images } : {}),
        };
      }
      const out = { ...ev, status: card.status };
      if (card.rawOutput) out.rawOutput = card.rawOutput;
      return out;
    }
    if (ev.t === 'plan_approval_update') {
      const target = list.find((x) => x.t === 'plan_approval' && x.approvalId === ev.approvalId);
      if (target) {
        target.status = ev.status || target.status;
        if (ev.feedback !== undefined) target.feedback = ev.feedback;
        if (ev.targetMode !== undefined) target.targetMode = ev.targetMode;
        if (ev.resolvedAt !== undefined) target.resolvedAt = ev.resolvedAt;
      }
      scheduleSaveSessions(s.id);
      return;
    }
    if (ev.t === 'plan') {
      if (last && last.t === 'plan') last.entries = ev.entries;
      else list.push({ t: 'plan', entries: ev.entries });
      scheduleSaveSessions(s.id);
      return;
    }
    if (ev.t === 'steps') {
      let lastUserIdx = -1;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i]?.t === 'user') { lastUserIdx = i; break; }
      }
      const existing = list.slice(lastUserIdx + 1).find((x) => x?.t === 'steps');
      if (existing) {
        existing.steps = ev.steps;
        existing.ts = ev.ts || now;
      } else {
        list.push({ t: 'steps', steps: ev.steps, ts: ev.ts || now });
      }
      scheduleSaveSessions(s.id);
      return;
    }
    let storedEv = ev;
    if (ev.t === 'tool') {
      const existingCard = ev.id ? findCurrentTurnToolCard(s, ev.id) : null;
      if (existingCard) {
        applyToolFieldsToCard(s, existingCard, ev);
        const map = getTurnToolStates(s);
        const st = map.get(ev.id) || {};
        map.set(ev.id, { ...st, card: existingCard, status: existingCard.status || st.status || '' });
        scheduleSaveSessions(s.id);
        const mergedRaw = typeof ev.rawOutput === 'string' && ev.rawOutput.length > String(existingCard.rawOutput || '').length
          ? ev.rawOutput
          : existingCard.rawOutput;
        const upd = {
          t: 'tool_update',
          id: ev.id,
          ts: ev.ts || now,
          status: existingCard.status,
          ...(ev.rawInput !== undefined ? { rawInput: existingCard.rawInput } : {}),
        };
        if (existingCard.title) upd.title = existingCard.title;
        if (existingCard.kind) upd.kind = existingCard.kind;
        if (existingCard.path) upd.path = existingCard.path;
        if (existingCard.diffs?.length) upd.diffs = existingCard.diffs;
        if (mergedRaw) {
          upd.rawOutput = existingCard.rawOutput || mergedRaw;
          upd.rawOutputChars = Math.max(Number(existingCard.rawOutputChars || 0), String(mergedRaw).length);
        }
        if (Array.isArray(ev.images) && ev.images.length) upd.images = ev.images;
        return upd;
      }
      const dChars = ev.diffs?.length ? measureToolDiffsChars(ev.diffs) : 0;
      const rawOutStr = ev.rawOutput != null ? String(ev.rawOutput) : '';
      const rawInLen = typeof ev.rawInput === 'string' ? ev.rawInput.length : 0;
      storedEv = {
        ...ev,
        ...(ev.status ? { status: String(ev.status) } : {}),
        ...(dChars > 0 ? { diffsChars: Math.max(Number(ev.diffsChars || 0), dChars), diffs: compactStoredDiffs(ev.diffs) } : {}),
        ...(rawOutStr ? { rawOutputChars: Math.max(Number(ev.rawOutputChars || 0), rawOutStr.length), rawOutput: formatStoredToolOutput(s, rawOutStr, { toolCallId: ev.id || '', toolName: ev.title || ev.kind || 'tool' }) } : {}),
        ...(rawInLen > 16384 ? { rawInputChars: Math.max(Number(ev.rawInputChars || 0), rawInLen) } : {}),
      };
      if (ev.id) {
        const map = getTurnToolStates(s);
        const st = map.get(ev.id) || {};
        map.set(ev.id, { ...st, card: storedEv, status: storedEv.status || '' });
      }
    }
    if (storedEv.t === 'user') s._turnsCount = Number(s._turnsCount || 0) + 1;
    list.push(storedEv);
    scheduleSaveSessions(s.id);
    return storedEv;
  }

  function sessionEventDigest(s) {
    const list = Array.isArray(s?.events) ? s.events : [];
    const last = list[list.length - 1];
    const lastLen = last
      ? (typeof last.text === 'string'
        ? last.text.length
        : (typeof last.rawOutput === 'string' ? last.rawOutput.length : String(last.status || last.t || '').length))
      : 0;
    return `${Number(s?._eventSeq || 0)}:${list.length}:${lastLen}`;
  }

  function stopRepeatedStream(s, detail) {
    if (!s || s._repetitionStopped) return;
    s._repetitionStopped = true;
    s._turnCancelMode = 'repetition';
    log('[stream:repetition-stop]', s.id, JSON.stringify(detail));
    const ac = s._abortCtrl;
    if (ac) {
      try { ac.abort(); } catch { /* ignore */ }
    }
    if (typeof s._onRepetitionStop === 'function') {
      try { s._onRepetitionStop(detail); } catch { /* ignore */ }
    }
    if (s.agent?.conn && s.sid) {
      try { s.agent.conn.agent.notify('session/cancel', { sessionId: s.sid }).catch(() => {}); } catch { /* ignore */ }
    }
    if (typeof s._onTurnCancelSignal === 'function') {
      try { s._onTurnCancelSignal('repetition'); } catch { /* ignore */ }
    }
  }

  function guardRepeatedStreamEvent(s, ev) {
    if (!s || !ev || (ev.t !== 'chunk' && ev.t !== 'thought') || typeof ev.text !== 'string') return ev;
    if (!s.busy || s._bindingAcp || (typeof s._onEmitSession === 'function' && !s.isSubagent)) return ev;
    if (s._repetitionStopped) return null;
    const key = ev.t === 'chunk' ? '_repetitionChunkText' : '_repetitionThoughtText';
    const previous = s[key] || '';
    const combined = previous + ev.text;
    const cycle = findRepeatedOutputCycle(combined, ev.t);
    if (!cycle) {
      s[key] = combined;
      return ev;
    }
    stopRepeatedStream(s, { kind: ev.t, ...cycle });
    if (ev.t === 'thought') {
      return null;
    }
    const safe = combined.slice(0, cycle.cutIndex);
    const allowed = safe.slice(previous.length);
    s[key] = safe;
    return allowed ? { ...ev, text: allowed } : null;
  }

  function emitTo(s, ev) {
    if (typeof s?._onEmitTo === 'function') { s._onEmitTo(ev); return; }
    for (const write of [...s.sse]) {
      try { write(ev); } catch { s.sse.delete(write); }
    }
  }

  function emitSession(s, ev) {
    const guarded = guardRepeatedStreamEvent(s, ev);
    if (!guarded) return;
    if (guarded.t === 'tool' || guarded.t === 'notify' || guarded.t === 'ask') {
      s._repetitionThoughtText = '';
      s._repetitionChunkText = '';
    }
    if (typeof s?._onEmitSession === 'function') { s._onEmitSession(guarded); return; }
    const prevSeq = Number(s._eventSeq || 0);
    const stored = recordEvent(s, guarded) || guarded;
    const bumpedSeq = Number(s._eventSeq || 0) > prevSeq;
    const out = bumpedSeq ? { ...stored, _seq: s._eventSeq } : stored;
    if (bumpedSeq) {
      s._liveEventBuf = (Array.isArray(s._liveEventBuf) ? [...s._liveEventBuf, out] : [out]).slice(-400);
    }
    emitTo(s, out);
  }

  // ───────────────────────── ACP 事件 ─────────────────────────
  function normalizeDiffs(content) {
    if (!Array.isArray(content)) return null;
    const out = [];
    for (const c of content) {
      if (c?.type === 'diff') {
        out.push({ path: c.path, oldText: c.oldText ?? '', newText: c.newText ?? '' });
      }
    }
    return out.length ? out : null;
  }

  function normalizeContentText(content) {
    if (!Array.isArray(content)) return null;
    const parts = [];
    for (const c of content) {
      if (c?.type === 'content' && c.content?.type === 'text' && c.content.text) {
        parts.push(c.content.text);
      }
    }
    return parts.length ? parts.join('\n') : null;
  }

  function normalizeContentImages(content) {
    if (!Array.isArray(content)) return null;
    const imgs = [];
    for (const c of content) {
      const im = (c?.type === 'content' && c.content?.type === 'image')
        ? c.content
        : (c?.type === 'image' ? c : (c?.content?.source?.type === 'base64' ? { data: c.content.source.data, mimeType: c.content.source.media_type } : (c?.source?.type === 'base64' ? { data: c.source.data, mimeType: c.source.media_type } : null)));
      if (im?.data && imgs.length < 2) {
        const data = String(im.data);
        if (data.length > MAX_CONTENT_IMAGE_BASE64_CHARS) continue;
        imgs.push({
          mimeType: String(im.mimeType || 'image/png'),
          data,
        });
      }
    }
    return imgs.length ? imgs : null;
  }

  function formatRawOutput(rawOutput, content) {
    if (rawOutput != null && rawOutput !== '') {
      if (typeof rawOutput === 'string') return rawOutput;
      try { return JSON.stringify(rawOutput, null, 2); } catch { return String(rawOutput); }
    }
    return normalizeContentText(content);
  }

  function clearUnsolicitedBusy(s) {
    if (!s) return;
    if (s._unsolicitedIdleTimer) {
      clearTimeout(s._unsolicitedIdleTimer);
      s._unsolicitedIdleTimer = null;
    }
    s._unsolicitedBusy = false;
  }

  function isSessionTurnActive(s) {
    if (!s) return false;
    syncBgTasksWithKimiWire(s);
    if (
      !s.busy
      && !s._unsolicitedBusy
      && !isSessionCompactingState(s)
      && s._wireOpenPromptIds instanceof Set
      && s._wireOpenPromptIds.size > 0
    ) {
      const lastWireAt = Number(s._wireLastGrowthAt || s._unsolicitedLastActivityAt || s._turnSettledAt || 0);
      if (!lastWireAt || (Date.now() - lastWireAt) >= 120000) {
        s._wireOpenPromptIds.clear();
      }
    }
    const wirePromptOpen = Boolean(s._wireOpenPromptIds && s._wireOpenPromptIds.size > 0);
    return Boolean(
      s.busy
      || s._unsolicitedBusy
      || wirePromptOpen
      || isSessionCompactingState(s)
      || (s.activeTools && s.activeTools.size > 0),
    );
  }

  function scheduleUnsolicitedSettle(s) {
    if (!s || s.busy || !s._unsolicitedBusy) return;
    if (s._unsolicitedIdleTimer) {
      clearTimeout(s._unsolicitedIdleTimer);
      s._unsolicitedIdleTimer = null;
    }
    if (!s._unsolicitedLastActivityAt) s._unsolicitedLastActivityAt = Date.now();
    s._unsolicitedIdleTimer = setTimeout(() => {
      s._unsolicitedIdleTimer = null;
      if (s.busy || !s._unsolicitedBusy) return;
      syncBgTasksWithKimiWire(s);
      const now = Date.now();
      if (isSessionCompactingState(s)) {
        s._unsolicitedLastActivityAt = now;
        scheduleUnsolicitedSettle(s);
        return;
      }
      const idleMs = now - Number(s._unsolicitedLastActivityAt || 0);
      const wireIdleMs = now - Number(s._wireLastGrowthAt || s._unsolicitedLastActivityAt || 0);
      const waitingUser = Boolean(s.waitingUserCount && s.waitingUserCount > 0);
      const hasRunningSub = countRunningSubagents(s) > 0;
      const hasBgCmd = s.bgTasks instanceof Map && [...s.bgTasks.values()].some((t) => t && !t.isDaemon && t.kind === 'command');
      const hasWireOpenPrompt = Boolean(s._wireOpenPromptIds && s._wireOpenPromptIds.size > 0);
      const hasActiveTool = Boolean(s.activeTools && s.activeTools.size > 0);
      const pendingNativeBg = Boolean(s._turnPendingNativeBg);
      // 超过 120 秒无任何 ACP/wire 进展且非等用户/子代理/后台命令时，连同未闭合 wire promptId 一并按幽灵清理，彻底防卡死
      const staleGhostBlock = Boolean(
        !waitingUser && !hasRunningSub && !hasBgCmd
        && (hasActiveTool || pendingNativeBg || (hasWireOpenPrompt && wireIdleMs >= 120000))
        && idleMs >= 120000,
      );
      const stillWorking = waitingUser || hasRunningSub || hasBgCmd || hasWireOpenPrompt
        || hasActiveTool || pendingNativeBg || idleMs < 6000;
      if (stillWorking && !staleGhostBlock) {
        scheduleUnsolicitedSettle(s);
        return;
      }
      if (staleGhostBlock) {
        if (s.activeTools) s.activeTools.clear();
        if (s._activeToolTouchAt) s._activeToolTouchAt.clear();
        if (s._wireOpenPromptIds) s._wireOpenPromptIds.clear();
        s._turnPendingNativeBg = false;
      }
      s._unsolicitedBusy = false;
      s._turnSettledAt = now;
      emitSession(s, { t: 'done', ts: now, stopReason: 'end_turn', usage: null, meta: null });
      notifySessionsListChanged();
      scheduleSaveSessions(s.id);
      if (countRunningSubagents(s) === 0 && s.queue?.length > 0 && !s._queueAutoPaused) {
        maybeDrainSessionQueue(s);
      }
    }, 6000);
  }

  function markUnsolicitedActivity(s, startsWork = true) {
    if (!s || s._bindingAcp) return;
    const now = Date.now();
    s._unsolicitedLastActivityAt = now;
    if (s.busy) return;
    if (!startsWork && !s._unsolicitedBusy) return;
    // 回合刚正常收口或被用户显式中止后的短尾包（缓冲刷盘/迟到事件），不再把侧栏重新拉成转圈
    if (!s._unsolicitedBusy) {
      if (s._lastTurnCancelAt && (now - s._lastTurnCancelAt) < 3000) return;
      if (s._turnSettledAt && (now - s._turnSettledAt) < 1800) return;
    }
    const wasIdle = !s._unsolicitedBusy;
    s._unsolicitedBusy = true;
    if (wasIdle) {
      emitTo(s, { t: 'phase', phase: 'waiting', ts: now });
      notifySessionsListChanged();
    }
    scheduleUnsolicitedSettle(s);
  }

  function handleUpdate(agent, { params }) {
    agent.lastUsedAt = Date.now();
    const sid = params.sessionId;
    const u = params.update || {};
    const allSessions = findSessionsByAgentSid(agent, sid);
    // Skip sessions currently inside session/load replay so historical replay never pollutes live SSE or turns.
    // Sessions in `_nativeCompacting` are excluded from chat history/SSE delivery while still delivering to updateSink.
    if (allSessions.length > 0 && allSessions.every((s) => s._bindingAcp)) return;
    const sessions = allSessions.filter((s) => !s._bindingAcp && !s._nativeCompacting);

    const deliverToSinks = (ev) => {
      const sent = new Set();
      const suppressedSseWriters = new Set();
      for (const s of allSessions) {
        if (!sessions.includes(s)) {
          for (const w of s.sse) suppressedSseWriters.add(w);
        }
      }
      const sink = agent.updateSink.get(sid);
      if (sink) {
        for (const emit of [...sink]) {
          if (suppressedSseWriters.has(emit)) continue;
          sent.add(emit);
          try { emit(ev); } catch { /* ignore */ }
        }
      }
      for (const s of sessions) {
        for (const w of [...s.sse]) {
          if (!sent.has(w) && !suppressedSseWriters.has(w)) {
            sent.add(w);
            try { w(ev); } catch { s.sse.delete(w); }
          }
        }
      }
    };

    const push = (ev, perSessionNormalized = false) => {
      if (!perSessionNormalized) {
        let seq = 0;
        let guardedEv = ev;
        let hasDeliverable = sessions.length === 0;
        for (const s of sessions) {
          if (s._bindingAcp) continue;
          const guarded = guardRepeatedStreamEvent(s, ev);
          if (!guarded) continue;
          hasDeliverable = true;
          guardedEv = guarded;
          const prevSeq = Number(s._eventSeq || 0);
          recordEvent(s, guarded);
          if (Number(s._eventSeq || 0) > prevSeq) seq = s._eventSeq;
        }
        if (!hasDeliverable) return;
        deliverToSinks(seq ? { ...guardedEv, _seq: seq } : guardedEv);
        return;
      }
      const delivered = new Set();
      const suppressedSseWriters = new Set();
      for (const s of allSessions) {
        if (!sessions.includes(s)) for (const w of s.sse) suppressedSseWriters.add(w);
      }
      let guardedEv = ev;
      let hasDeliverable = sessions.length === 0;
      for (const s of sessions) {
        if (s._bindingAcp) continue;
        const guarded = guardRepeatedStreamEvent(s, ev);
        if (!guarded) continue;
        hasDeliverable = true;
        const prevSeq = Number(s._eventSeq || 0);
        guardedEv = recordEvent(s, guarded) || guarded;
        const out = Number(s._eventSeq || 0) > prevSeq ? { ...guardedEv, _seq: s._eventSeq } : guardedEv;
        for (const w of [...s.sse]) {
          if (delivered.has(w)) continue;
          delivered.add(w);
          try { w(out); } catch { s.sse.delete(w); }
        }
      }
      if (!hasDeliverable) return;
      const sink = agent.updateSink.get(sid);
      if (sink) {
        for (const emit of [...sink]) {
          if (delivered.has(emit) || suppressedSseWriters.has(emit)) continue;
          delivered.add(emit);
          try { emit(guardedEv); } catch { /* ignore */ }
        }
      }
    };

    const settleAcpStep = (s, nowPerf, { nextClockExact = true } = {}) => {
      if (s._bindingAcp) return;
      const hadStepData = Boolean(s._acpStepFirstPerf || s._acpStepHasToolEmit);
      const clockExact = s._acpStepClockExact !== false;
      const startP = clockExact ? (s._acpStepStartPerf || 0) : 0;
      if (!hadStepData && !startP) return;
      // 同一 LLM 回合并行发出的多个工具会逐个推送并完成；前一个工具完结后若无新 thought/chunk/usage_update，
      // 后续兄弟工具不属于新一轮模型推理，只推进步起点时钟（让下一步从最后一个兄弟工具完结起算 TTFT），不产出假超短 step_meta。
      const isSiblingToolContinuation = !s._acpStepHasNewLlmSignal && Boolean(s.turnHadUsageUpdate);
      // 先按当前步的数据算出读数，再清空计时器（清空后就取不到这些字段了）
      const hasWireMetrics = Boolean(getHarnessProfile(s._sessionHarness || s.agent?.harness).hasWireTelemetry);
      const reading = (!hasWireMetrics && !isSiblingToolContinuation && !(clockExact && !startP))
        ? computeAcpStepReading(s)
        : null;
      s._acpStepStartPerf = nextClockExact ? (nowPerf || 0) : 0;
      s._acpStepClockExact = Boolean(nextClockExact);
      s._acpStepHasNewLlmSignal = false;
      clearAcpStepFlags(s);
      if (!reading) return;
      const settled = consumeAcpStepUsageDelta(s, reading);
      if (!settled) return;
      addMetricStep(s, settled);
      const meta = buildDshStepMeta({
        ttftMs: settled.ttftMs,
        decodeMs: settled.decodeMs,
        outputTokens: settled.decodeMeasurable ? settled.outputTokens : null,
      });
      if (meta) {
        s._turnStepIdx = Number(s._turnStepIdx || 0) + 1;
        const stepEv = { t: 'step_meta', ts: Date.now(), meta: { ...meta, stepIdx: s._turnStepIdx } };
        recordEvent(s, stepEv);
        deliverToSinks(s._eventSeq ? { ...stepEv, _seq: s._eventSeq } : stepEv);
      }
    };

    const maybeImplicitStepRollover = (s, nowPerf) => {
      if (!s || !s.busy || s._bindingAcp) return false;
      if (!s._acpStepHasToolEmit) return false;
      if (!s._stepBlockingTools || s._stepBlockingTools.size === 0) return false;
      if (s.waitingUserCount && s.waitingUserCount > 0) return false;
      const lastToolP = s._acpStepToolEmitPerf || 0;
      if (!lastToolP || (nowPerf - lastToolP) < 250) return false;
      s._stepBlockingTools.clear();
      settleAcpStep(s, 0, { nextClockExact: false });
      return true;
    };

    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const rawChunkText = u.content?.type === 'text' && typeof u.content.text === 'string' ? u.content.text : '';
        const localCompact = rawChunkText && !u.messageId && /^(?:Compacting conversation context|Compaction )/.test(rawChunkText)
          ? parseCompactionLocalChunkText(rawChunkText)
          : null;
        if (localCompact && sessions.length) {
          const nowTs = Date.now();
          const dataDirForCompact = cfgDataDir || settings?.DATA_DIR || settings?.dataDir || process.env.AGY_ACP_DATA_DIR || '';
          for (const s of sessions) {
            s._lastPromptActivityPerf = performance.now();
            if (localCompact.kind === 'start') {
              s._kernelCompactingAt = nowTs;
              s._unsolicitedLastActivityAt = nowTs;
              emitLivePhase(s, 'compacting', '正在自动压缩上下文…');
              emitTo(s, { t: 'ctx_compacting', active: true, source: 'auto', native: true, harness: 'kimi', ts: nowTs });
            } else {
              s._kernelCompactingAt = 0;
              s._unsolicitedLastActivityAt = nowTs;
              emitTo(s, { t: 'ctx_compacting', active: false, ts: nowTs });
              if (localCompact.kind === 'completed') {
                const before = localCompact.before || Number(s.lastCtxUsed || 0);
                const after = localCompact.after || before;
                syncKnownKernelCompactionMarker(s, { dataDir: dataDirForCompact });
                s._suppressNextAcpCompactNotice = false;
                const rec = appendKernelCompactionRecord(s, { beforeUsed: before, afterUsed: after });
                if (rec) {
                  rec.summary = '';
                  rec.nativeHarness = 'kimi';
                  if (localCompact.messagesCompacted > 0) rec.messagesCompacted = localCompact.messagesCompacted;
                }
                if (after > 0) s.lastCtxUsed = after;
                const modelCap = resolveModelMaxContext(s.model);
                emitSession(s, {
                  t: 'ctx_compacted',
                  compactionId: rec?.id || '',
                  before,
                  after,
                  size: modelCap,
                  source: 'acp',
                  method: 'kernel',
                  kernelTriggered: true,
                  verifiedByLedger: true,
                  nativeHarness: 'kimi',
                  undoable: false,
                  compactionCount: Array.isArray(s.compactions) ? s.compactions.length : 0,
                  compactionStats: computeCompactionStats(s.compactions),
                  ...(localCompact.messagesCompacted > 0 ? { messagesCompacted: localCompact.messagesCompacted } : {}),
                  ts: nowTs,
                });
                if (after > 0) {
                  emitSession(s, { t: 'usage', compactionId: rec?.id || '', raw: { used: after, size: modelCap } });
                }
                if (typeof maybeDrainSessionQueue === 'function') maybeDrainSessionQueue(s);
              } else if (localCompact.kind === 'failed') {
                emitSession(s, { t: 'notice', kind: 'warn', message: `上下文自动压缩未完成：${localCompact.reason}`, ts: nowTs });
                if (typeof maybeDrainSessionQueue === 'function') maybeDrainSessionQueue(s);
              }
            }
            if (s._unsolicitedBusy && typeof scheduleUnsolicitedSettle === 'function') scheduleUnsolicitedSettle(s);
          }
          scheduleSaveSessions();
          break;
        }
        if (u.content?.type === 'text' && u.content.text) {
          const chunkText = humanizeAgyInternalModelError(u.content.text);
          const nowPerf = performance.now();
          for (const s of sessions) {
            markUnsolicitedActivity(s);
            maybeImplicitStepRollover(s, nowPerf, 'chunk');
            s._acpStepHasNewLlmSignal = true;
            markModelOutput(s, 'chunk');
            emitLivePhase(s, 'generating', '回复生成中');
            if ((s._turnTextAfterLastTool || '').length < 4096) {
              s._turnTextAfterLastTool = (s._turnTextAfterLastTool || '') + chunkText;
            }
            // 模型已开始连续输出正文时，清理底层漏发完成通知、超过 20 秒未更新的幽灵 activeTools
            if (s.activeTools?.size && String(s._turnTextAfterLastTool || '').trim().length >= 40) {
              const nowTs = Date.now();
              for (const tid of [...s.activeTools]) {
                const touched = Number(s._activeToolTouchAt?.get?.(tid) || 0);
                if (touched && (nowTs - touched) >= 20000) {
                  s.activeTools.delete(tid);
                  s._activeToolTouchAt?.delete?.(tid);
                }
              }
            }
            if (typeof s._onUnsolicitedTurnActivity === 'function') s._onUnsolicitedTurnActivity('chunk');
          }
          push({ t: 'chunk', text: chunkText });
        }
        break;
      }
      case 'agent_thought_chunk':
        if (u.content?.type === 'text' && u.content.text) {
          const nowPerf = performance.now();
          for (const s of sessions) {
            markUnsolicitedActivity(s);
            maybeImplicitStepRollover(s, nowPerf, 'thought');
            s._acpStepHasNewLlmSignal = true;
            markModelOutput(s, 'thought');
            emitLivePhase(s, 'thinking', '思考中');
            if (typeof s._onUnsolicitedTurnActivity === 'function') s._onUnsolicitedTurnActivity('thought');
          }
          push({ t: 'thought', text: u.content.text });
        }
        break;
      case 'user_message_chunk':
        break;
      case 'tool_call': {
        const normStatus = normalizeToolStatus(u.status);
        const isImmediateDone = isTerminalToolStatus(normStatus);
        const titleStr = String(u.title || '');
        let rawIn = u.rawInput;
        if (typeof rawIn === 'string') {
          try { rawIn = JSON.parse(rawIn); } catch { rawIn = null; }
        }
        if (!rawIn || typeof rawIn !== 'object') rawIn = null;
        const isStepUpdateCall = /\bupdate_steps\b|更新步骤进度/i.test(titleStr);
        const isOneShotSchedule = Boolean(
          (/\bschedule\b/i.test(titleStr) || (rawIn && Number(rawIn.DurationSeconds) > 0))
          && !rawIn?.IsDaemon
          && !rawIn?.CronExpression,
        );
        const isNativeBgSpawn = /\b(invoke_subagent|run_workflow)\b/i.test(titleStr);
        const isManageKill = /\bmanage_task\b/i.test(titleStr) && String(rawIn?.Action || '').toLowerCase() === 'kill';
        const isMcpCall = /\bmcp_/i.test(titleStr);
        let rawInText = '';
        if (isMcpCall && !isImmediateDone && u.toolCallId) {
          try {
            rawInText = typeof u.rawInput === 'string' ? u.rawInput : JSON.stringify(u.rawInput || '');
          } catch { rawInText = ''; }
        }
        const kindLcEarly = String(u.kind || '').toLowerCase();
        const isBufferedWriteTool = (
          kindLcEarly === 'edit' || kindLcEarly === 'write' || kindLcEarly === 'create' || kindLcEarly === 'patch'
          || /^(?:write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|create_file|Write|WriteFile|Edit|MultiEdit|StrReplaceFile)\b/i.test(titleStr.trim())
        );
        for (const s of sessions) {
          const toolStates = getTurnToolStates(s);
          const prevToolState = u.toolCallId ? toolStates.get(u.toolCallId) : null;
          const wasSeenThisTurn = Boolean(prevToolState || findCurrentTurnToolCard(s, u.toolCallId));
          if (u.toolCallId && !isImmediateDone) {
            if (!s.activeTools) s.activeTools = new Set();
            if (!(prevToolState?.status && isTerminalToolStatus(prevToolState.status))) {
              s.activeTools.add(u.toolCallId);
              if (!s._activeToolTouchAt) s._activeToolTouchAt = new Map();
              s._activeToolTouchAt.set(u.toolCallId, Date.now());
              if (!s._stepBlockingTools) s._stepBlockingTools = new Set();
              s._stepBlockingTools.add(u.toolCallId);
            }
            if (isMcpCall) {
              if (!s._activeMcpCalls) s._activeMcpCalls = new Map();
              s._activeMcpCalls.set(u.toolCallId, {
                title: titleStr,
                rawInputText: rawInText.slice(0, 1000),
                ts: Date.now(),
              });
            }
          }
          if (isStepUpdateCall && u.toolCallId && !isImmediateDone) {
            if (!s._updateStepsToolIds) s._updateStepsToolIds = new Set();
            s._updateStepsToolIds.add(u.toolCallId);
          }
          markUnsolicitedActivity(s);
          if (isBufferedWriteTool && !s._acpStepHasStream) {
            s._acpStepBufferedToolPayload = true;
          }
          markModelOutput(s, 'tool');
          if (isStepUpdateCall && Array.isArray(rawIn?.steps)) {
            updateSessionSteps(s, rawIn.steps);
          }
          trackBgTaskFromTool(s, u, isImmediateDone, '');
          syncNativeSubagentFromTool(s, u, false, '');
          noteBrowserToolActivity(s, titleStr, rawIn);
          if (!isImmediateDone) {
            emitLivePhase(s, 'tool', readableToolPhaseLabel(titleStr, u.kind), u.toolCallId);
          }
          if (!wasSeenThisTurn) s.turnToolCount = (s.turnToolCount || 0) + 1;
          if (u.toolCallId) {
            toolStates.set(u.toolCallId, { ...(prevToolState || {}), status: u.status || prevToolState?.status || 'pending', seenAt: Date.now() });
          }
          s._turnTextAfterLastTool = '';
          if (isOneShotSchedule) {
            s._turnPendingSchedule = {
              durationSec: Math.max(1, Number(rawIn?.DurationSeconds || 10) || 10),
              timerCondition: String(rawIn?.TimerCondition || ''),
              ts: Date.now(),
            };
          } else if (isNativeBgSpawn) {
            s._turnPendingNativeBg = true;
          } else if (isManageKill) {
            const killedId = String(rawIn?.TaskId || '');
            if (s._turnPendingSchedule && (!s._turnPendingSchedule.timerCondition || s._turnPendingSchedule.timerCondition === killedId)) {
              s._turnPendingSchedule = null;
            }
          }
          if (typeof s._onUnsolicitedTurnActivity === 'function') s._onUnsolicitedTurnActivity('tool');
        }
        const images = normalizeContentImages(u.content);
        const toolDiffs = normalizeDiffs(u.content);
        if (turnCheckpoint) {
          const kindLc = String(u.kind || '').toLowerCase();
          const isMutatingKind = kindLc === 'edit' || kindLc === 'write' || kindLc === 'create' || kindLc === 'delete' || kindLc === 'move' || kindLc === 'rename' || kindLc === 'patch';
          const isExecKind = kindLc === 'execute' || /\b(?:run_command|bash|sh|shell|powershell|pwsh|cmd|terminal)\b/i.test(titleStr);
          const execCmd = isExecKind ? String(rawIn?.CommandLine || rawIn?.commandLine || rawIn?.command || rawIn?.Command || rawIn?.cmd || rawIn?.script || '') : '';
          const candPath = u.locations?.[0]?.path || rawIn?.Path || rawIn?.path || rawIn?.TargetFile || rawIn?.AbsolutePath || rawIn?.file_path || '';
          for (const s of sessions) {
            if (!s._activeCheckpoint) continue;
            if (isMutatingKind && candPath) {
              turnCheckpoint.recordExplicitTouch?.(s._activeCheckpoint, candPath);
              if (!isImmediateDone) turnCheckpoint.recordPreWrite?.(s._activeCheckpoint, candPath);
            } else if (execCmd) {
              turnCheckpoint.recordShellTouch?.(s._activeCheckpoint, execCmd);
            }
            if (Array.isArray(toolDiffs)) {
              for (const d of toolDiffs) {
                if (d?.path) turnCheckpoint.recordExplicitTouch?.(s._activeCheckpoint, d.path);
                if (d?.path && d.oldText != null) {
                  turnCheckpoint.recordPreText?.(s._activeCheckpoint, d.path, d.oldText, { kind: u.kind });
                }
              }
            }
          }
        }
        push({
          t: 'tool', id: u.toolCallId, title: u.title, kind: u.kind, status: u.status,
          path: u.locations?.[0]?.path || null,
          diffs: toolDiffs, rawInput: u.rawInput,
          ...(images ? { images } : {}),
        }, true);
        if (isImmediateDone) {
          const nowPerf = performance.now();
          for (const s of sessions) {
            if ((!s._stepBlockingTools || s._stepBlockingTools.size === 0) && (!s.waitingUserCount || s.waitingUserCount === 0)) {
              settleAcpStep(s, nowPerf, { nextClockExact: true });
            }
          }
        }
        break;
      }
      case 'tool_call_update': {
        const normUpdStatus = normalizeToolStatus(u.status);
        const isDoneUpdate = Boolean(u.toolCallId && isTerminalToolStatus(normUpdStatus));
        const outText = formatRawOutput(u.rawOutput, u.content);
        if (isDoneUpdate && outText) {
          for (const s of sessions) {
            if (!s.busy || s._bindingAcp) continue;
            s._turnToolOutputChars = Number(s._turnToolOutputChars || 0) + outText.length;
          }
        }
        const wentBackgroundRaw = Boolean(
          outText
          && !hasTerminalTaskOutputMarker(outText)
          && /still running in (?:the )?background|running in background|continue running in the background|backgrounded as task/i.test(outText),
        );
        let updRawIn = u.rawInput;
        if (typeof updRawIn === 'string') {
          try { updRawIn = JSON.parse(updRawIn); } catch { updRawIn = null; }
        }
        if (!updRawIn || typeof updRawIn !== 'object') updRawIn = null;
        const updTitleStr = String(u.title || '');
        const updPath = u.locations?.[0]?.path || updRawIn?.Path || updRawIn?.path || updRawIn?.TargetFile || updRawIn?.AbsolutePath || updRawIn?.file_path || '';
        const updKindLc = String(u.kind || '').toLowerCase();
        const isUpdMutating = updKindLc === 'edit' || updKindLc === 'write' || updKindLc === 'create' || updKindLc === 'delete' || updKindLc === 'move' || updKindLc === 'rename' || updKindLc === 'patch';
        const isUpdMcpCall = /\bmcp_/i.test(updTitleStr);
        let updRawInText = '';
        if (!isDoneUpdate && u.toolCallId && updRawIn) {
          try {
            updRawInText = typeof u.rawInput === 'string' ? u.rawInput : JSON.stringify(u.rawInput || '');
          } catch { updRawInText = ''; }
        }
        const stepReleasedSessions = [];
        for (const s of sessions) {
          const wentBackground = wentBackgroundRaw && isCommandExecToolCall(s, u);
          if (wentBackground) s._turnPendingNativeBg = true;
          const isUpdBufferedWrite = (
            updKindLc === 'edit' || updKindLc === 'write' || updKindLc === 'create' || updKindLc === 'patch'
            || /^(?:write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|create_file|Write|WriteFile|Edit|MultiEdit|StrReplaceFile)\b/i.test(updTitleStr.trim())
          );
          if (isUpdBufferedWrite && !s._acpStepHasStream) {
            s._acpStepBufferedToolPayload = true;
          }
          let wasOrphanTerminal = false;
          // Kimi Code 先发 pending 空 tool_call，再在 in_progress tool_call_update 里补全 rawInput / locations / diffs：
          // 在升级事件里补做活跃 MCP 登记、浏览器工具追踪、改前检查点快照与技能读取识别。
          if (u.toolCallId) {
            const toolStates = getTurnToolStates(s);
            const prevToolState = toolStates.get(u.toolCallId) || null;
            const priorCard = findCurrentTurnToolCard(s, u.toolCallId);
            const priorStatus = prevToolState?.status || priorCard?.status || '';
            if (priorStatus && isTerminalToolStatus(priorStatus)) {
              const effectiveStatus = isDoneUpdate ? u.status : priorStatus;
              toolStates.set(u.toolCallId, { ...prevToolState, status: effectiveStatus });
            } else {
              const nextStatus = u.status || priorStatus || (isDoneUpdate ? 'completed' : 'in_progress');
              toolStates.set(u.toolCallId, { ...(prevToolState || {}), status: nextStatus });
              if (!prevToolState && !priorCard) {
                s.turnToolCount = (s.turnToolCount || 0) + 1;
                if (isDoneUpdate) {
                  wasOrphanTerminal = true;
                  markModelOutput(s, 'tool');
                }
              }
              if (isDoneUpdate) {
                s.activeTools?.delete(u.toolCallId);
                s._activeToolTouchAt?.delete?.(u.toolCallId);
              } else {
                if (!s.activeTools) s.activeTools = new Set();
                s.activeTools.add(u.toolCallId);
                if (!s._activeToolTouchAt) s._activeToolTouchAt = new Map();
                s._activeToolTouchAt.set(u.toolCallId, Date.now());
              }
            }
          }
          if (!isDoneUpdate && u.toolCallId && (isUpdMcpCall || s._activeMcpCalls?.has(u.toolCallId)) && (updTitleStr || updRawInText)) {
            if (!s._activeMcpCalls) s._activeMcpCalls = new Map();
            const prevMcp = s._activeMcpCalls.get(u.toolCallId);
            s._activeMcpCalls.set(u.toolCallId, {
              title: updTitleStr || prevMcp?.title || '',
              rawInputText: (updRawInText || prevMcp?.rawInputText || '').slice(0, 1000),
              ts: prevMcp?.ts || Date.now(),
            });
          }
          if (!isDoneUpdate && (updTitleStr || updRawIn)) {
            noteBrowserToolActivity(s, updTitleStr, updRawIn);
          }
          if (turnCheckpoint && s._activeCheckpoint) {
            if (isUpdMutating && updPath) {
              turnCheckpoint.recordExplicitTouch?.(s._activeCheckpoint, updPath);
              if (!isDoneUpdate) turnCheckpoint.recordPreWrite?.(s._activeCheckpoint, updPath);
            } else {
              const updCmd = String(updRawIn?.CommandLine || updRawIn?.commandLine || updRawIn?.command || updRawIn?.Command || updRawIn?.cmd || updRawIn?.script || '');
              if (updCmd) turnCheckpoint.recordShellTouch?.(s._activeCheckpoint, updCmd);
            }
          }
          if (isDoneUpdate) {
            s.activeTools?.delete(u.toolCallId);
            s._activeToolTouchAt?.delete?.(u.toolCallId);
            s._activeMcpCalls?.delete(u.toolCallId);
          }
          if (u.toolCallId && (isDoneUpdate || wentBackground)) {
            if (s._stepBlockingTools?.delete(u.toolCallId) || (wasOrphanTerminal && (!s._stepBlockingTools || s._stepBlockingTools.size === 0))) {
              stepReleasedSessions.push(s);
            }
          }
          const isStepUpd = /\bupdate_steps\b|更新步骤进度/i.test(updTitleStr)
            || Boolean(u.toolCallId && s._updateStepsToolIds?.has(u.toolCallId));
          if (isStepUpd && Array.isArray(updRawIn?.steps)) {
            updateSessionSteps(s, updRawIn.steps);
          }
          if (isDoneUpdate && u.toolCallId) s._updateStepsToolIds?.delete(u.toolCallId);
          trackBgTaskFromTool(s, u, isDoneUpdate, outText);
          syncNativeSubagentFromTool(s, u, true, outText);
          if (isDoneUpdate && (!s.activeTools || s.activeTools.size === 0) && isSessionTurnActive(s)) {
            emitLivePhase(s, 'waiting', '思考下一步');
          }
          markUnsolicitedActivity(s, !isDoneUpdate);
          if (s.busy && !s._bindingAcp) s._lastPromptActivityPerf = performance.now();
          if (typeof s._onUnsolicitedTurnActivity === 'function') s._onUnsolicitedTurnActivity('tool_update');
        }
        const images = normalizeContentImages(u.content);
        const updDiffs = normalizeDiffs(u.content);
        if (turnCheckpoint && Array.isArray(updDiffs) && updDiffs.length) {
          for (const s of sessions) {
            if (!s._activeCheckpoint) continue;
            for (const d of updDiffs) {
              if (d?.path) turnCheckpoint.recordExplicitTouch?.(s._activeCheckpoint, d.path);
              if (d?.path && d.oldText != null) {
                turnCheckpoint.recordPreText?.(s._activeCheckpoint, d.path, d.oldText, { kind: u.kind });
              }
            }
          }
        }
        push({
          t: 'tool_update', id: u.toolCallId, status: u.status, title: u.title,
          ...(u.kind ? { kind: u.kind } : {}),
          ...(updPath ? { path: updPath } : {}),
          ...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}),
          diffs: updDiffs,
          rawOutput: outText,
          ...(images ? { images } : {}),
        }, true);
        if (stepReleasedSessions.length) {
          const nowPerf = performance.now();
          for (const s of stepReleasedSessions) {
            if ((!s._stepBlockingTools || s._stepBlockingTools.size === 0) && (!s.waitingUserCount || s.waitingUserCount === 0)) {
              settleAcpStep(s, nowPerf, { nextClockExact: true });
            }
          }
        }
        break;
      }
      case 'available_commands_update':
        agent.caps.commands = u.availableCommands || [];
        push({ t: 'commands', commands: agent.caps.commands });
        break;
      case 'session_info_update':
        if (u.title && settings.autoSessionTitle !== false) {
          const cleanTitle = sanitizeSessionTitle(u.title, 80);
          if (cleanTitle) {
            let changed = false;
            for (const s of sessions) {
              if (s.title !== cleanTitle) {
                s.title = cleanTitle;
                changed = true;
              }
            }
            if (changed) {
              scheduleSaveSessions();
              push({ t: 'title', title: cleanTitle });
            }
          }
        }
        break;
      case 'compaction_update': {
        const status = String(u.status || '').toLowerCase();
        const nowPerf = performance.now();
        const nowTs = Date.now();
        const harnessId = String(agent?.harness || 'agy').toLowerCase();
        for (const s of sessions) {
          if (s.busy && !s._bindingAcp) s._lastPromptActivityPerf = nowPerf;
          if (status === 'in_progress' || status === 'started' || status === 'running') {
            s._kernelCompactingAt = nowTs;
            s._kernelCompactBeforeUsed = Math.max(Number(s._kernelCompactBeforeUsed || 0), Number(s.lastCtxUsed || 0));
            emitLivePhase(s, 'compacting', '正在自动压缩上下文…');
            emitTo(s, { t: 'ctx_compacting', active: true, source: 'auto', native: true, harness: harnessId, ts: nowTs });
          } else if (status === 'completed' || status === 'done' || status === 'finished' || status === 'succeeded') {
            s._kernelCompactingAt = 0;
            emitTo(s, { t: 'ctx_compacting', active: false, ts: nowTs });
            if (!s._nativeCompacting) {
              const protoBefore = Number(u.tokensBefore ?? u.before ?? s._kernelCompactBeforeUsed ?? s.lastCtxUsed ?? 0);
              const protoAfter = Number(u.tokensAfter ?? u.after ?? 0);
              scheduleKernelCompactionVerify(s, {
                beforeUsed: protoBefore,
                afterUsed: protoAfter,
                size: resolveModelMaxContext(s.model),
                confirmedByProtocol: true,
              });
            }
          } else if (status === 'failed' || status === 'error' || status === 'cancelled') {
            clearKernelCompactionVerify(s);
            s._kernelCompactingAt = 0;
            s._kernelCompactBeforeUsed = 0;
            emitTo(s, { t: 'ctx_compacting', active: false, ts: nowTs });
            if (typeof maybeDrainSessionQueue === 'function') maybeDrainSessionQueue(s);
          }
        }
        break;
      }
      case 'current_mode_update': {
        let broadcastMode = '';
        for (const s of sessions) {
          const normMode = normalizeWireModeToUiMode(agent?.harness || 'agy', u.currentModeId, s.mode);
          s.mode = normMode || s.mode;
          if (!broadcastMode) broadcastMode = s.mode;
        }
        push({ t: 'mode', modeId: broadcastMode || normalizeWireModeToUiMode(agent?.harness || 'agy', u.currentModeId, '') });
        break;
      }
      case 'config_option_update': {
        const opts = u.configOptions || [];
        const modelVal = opts.find((c) => c.id === 'model' || c.category === 'model')?.currentValue;
        const thoughtId = String(agent?._thoughtConfigId || '').trim();
        const thoughtOpt = opts.find((c) => {
          if (!c) return false;
          if (thoughtId && c.id === thoughtId) return true;
          const cid = String(c.id || '').toLowerCase();
          const ccat = String(c.category || '').toLowerCase();
          return cid === 'thought_level' || ccat === 'thought_level' || cid === 'reasoning_effort' || ccat === 'reasoning_effort' || cid === 'thinking_level' || cid === 'variant';
        });
        const thoughtVal = thoughtOpt?.currentValue;
        const pushList = [];
        for (const s of sessions) {
          // 只有“用户从未主动选过模型”的会话才跟随内核默认值，
          // 否则自定义渠道（DeepSeek/Kimi）会话会被内核回执悄悄改回 gemini-4-hydrogen。
          const isCustomModelId = String(s.model || '').startsWith('custom:') || String(s.preferredModel || '').startsWith('custom:');
          const lockedByUser = Boolean(s.preferredModel) || isCustomModelId || Boolean(parseCustomModel(s.model));
          const allowModel = Boolean(modelVal && !lockedByUser);
          const allowThought = Boolean(thoughtVal && !s.preferredThought && !isCustomModelId && !parseCustomModel(s.model));
          if (allowModel) s.model = modelVal;
          if (allowThought) s.thought = thoughtVal;
          if (allowModel || allowThought) {
            pushList.push({ s, ev: { t: 'config', model: allowModel ? modelVal : null, thought: allowThought ? thoughtVal : null } });
          }
        }
        for (const { s, ev } of pushList) emitTo(s, ev);
        break;
      }
      case 'plan':
        for (const s of sessions) {
          markUnsolicitedActivity(s);
          markModelOutput(s, 'plan');
          if (Array.isArray(u.entries) && u.entries.length) updateSessionSteps(s, u.entries);
        }
        push({ t: 'plan', entries: u.entries || [] });
        break;
      case 'usage_update': {
        if (!sessions.length || allSessions.some((s) => s._nativeCompacting)) {
          deliverToSinks({ t: 'usage', raw: { ...u } });
        }
        for (const s of sessions) {
          if (s.busy && !s._bindingAcp) s._lastPromptActivityPerf = performance.now();
          s.turnHadUsageUpdate = true;
          s._acpStepHasNewLlmSignal = true;
          const modelCap = resolveModelMaxContext(s.model);
          const reported = Number(u?.size || 0);
          // 以内核真实上报的上下文窗口为第一真源，仅在未上报或 <= 0 时回退模型默认上限
          const size = (Number.isFinite(reported) && reported > 0) ? reported : modelCap;
          const used = Number(u?.used ?? resolveContextUsed(u));
          const prev = Number(s.lastCtxUsed || 0);
          // 新建或刚恢复的内核会话在首步推理完成前常先推送一条初始 `used=0`：已有上下文水位时忽略该归零包，避免圆环误闪 0 / 1M (0%)
          if (isInitialZeroUsageNoise(used, prev)) continue;
          const effectivePrev = Math.max(prev, Number(s._kernelCompactBeforeUsed || 0));
          const compactEv = detectKernelCompactionEvent(s, {
            beforeUsed: effectivePrev,
            afterUsed: used,
            size,
            source: 'acp',
            dataDir: resolveCompactDataDir(),
          });
          if (compactEv) {
            applyDetectedKernelCompaction(s, compactEv, { emitUsage: false });
          } else if (
            !s._nativeCompacting
            && used > 0
            && effectivePrev > 0
            && used < effectivePrev
            && (Number(s._kernelCompactingAt || 0) > 0 || ((effectivePrev - used) >= 15000 && used <= effectivePrev * 0.85))
          ) {
            scheduleKernelCompactionVerify(s, {
              beforeUsed: effectivePrev,
              afterUsed: used,
              size,
              confirmedByProtocol: false,
            });
          }
          if (Number.isFinite(used) && used >= 0) s.lastCtxUsed = used;
          const raw = { ...u, used, size };
          const turnUsage = u?._meta?.antigravity?.turnUsage;
          if (turnUsage && typeof turnUsage === 'object') {
            s._acpLiveTurnUsage = turnUsage;
            recordAcpTurnUsageSample(s, turnUsage);
          }
          if (turnUsage && typeof turnUsage === 'object' && s._activeTurnLedgerId && !s.isSubagent && typeof recordTokenUsage === 'function') {
            try {
              recordTokenUsage({
                id: s._activeTurnLedgerId,
                sessionId: s.id,
                cwd: s.worktree?.originCwd || s.cwd || '',
                model: s.model,
                source: 'main',
                ts: s._activeTurnLedgerTs || Date.now(),
                usage: turnUsage,
                upsert: true,
              });
            } catch (e) { log('[token-ledger:turn]', e?.message || e); }
          }
          const ev = { t: 'usage', raw };
          emitSession(s, ev);
        }
        break;
      }
      default:
        log('[update]', u.sessionUpdate);
    }
  }

  const {
    handlePermission,
    submitPlanApprovalInSession,
    resolvePlanApprovalInSession,
  } = createAcpPermissionHandlers({
    CFG,
    log,
    panelSessions,
    sessionListSse,
    subagentPerms,
    scheduleSaveSessions,
    notifySessionsListChanged,
    getSessionAwaitingKind,
    findSessionsByAgentSid,
    normalizeDiffs,
    recordEvent,
    emitTo,
    emitSession,
    isSessionTurnActive,
  });

  return {
    addMetricStep,
    buildDshStepMeta,
    reportedGenerationTokens,
    buildDshTurnMeta,
    resetTurnMetrics,
    readableToolPhaseLabel,
    emitLivePhase,
    updateSessionSteps,
    finalizeSessionStepsOnCleanDone,
    getSessionWaitingOn,
    markModelOutput,
    sessionEventDigest,
    emitTo,
    emitSession,
    clearUnsolicitedBusy,
    scheduleUnsolicitedSettle,
    isSessionTurnActive,
    handleUpdate,
    handlePermission,
    submitPlanApprovalInSession,
    resolvePlanApprovalInSession,
  };
}
