import crypto from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import * as acp from '@agentclientprotocol/sdk';
import { validCwd } from './keystore-settings.mjs';
import { sanitizeSessionTitle } from './util.mjs';
import { getHarnessProfile } from './harness.mjs';
import { pruneRetainedTailToolOutputs, resolveCompactionStartTurnIndex } from './session-store.mjs';
import { mergeTurnUsage, reportedInputTokens } from './token-ledger.mjs';
import { createFileChangeNotifier, fromKimiModelAlias } from './kimi-config.mjs';
import { humanizeAgyInternalModelError } from './model-catalog.mjs';
import {
  clearAcpStepFlags,
  computeAcpStepReading,
  consumeAcpStepUsageDelta,
  detectKernelCompactionEvent,
  MAX_REASONABLE_TPS,
  MIN_SPEED_DECODE_MS,
} from './acp-events.mjs';
import { isSessionCompactingState } from './contracts.mjs';
import {
  createTurnGoalSteerHelpers,
  PROGRESS_REPORT_NUDGE_TEXT,
  REPORT_NUDGE_INTERVAL_MS,
} from './acp-turn-goal-steer.mjs';
import { createTurnFinalizeHelpers } from './acp-turn-finalize.mjs';
import {
  buildFileAttachmentBlock as buildFileAttachmentBlockHelper,
  buildGoalContinuePrompt,
  buildGoalStartPrompt,
  buildNativeGoalPrompt,
  computeResidualLedgerUsage,
  computeStreamIdleTimeoutMs,
  detectSilentUpstreamAbort,
  extractInlineAudioBlocks,
  formatReplayTurnLines,
  prepareTurnFileRefs as prepareTurnFileRefsHelper,
  sumLedgerParts,
} from './acp-turn-helpers.mjs';

export const AUTO_RESUME_EXPIRE_MS = 12 * 3600 * 1000;

export {
  computeStreamIdleTimeoutMs,
  detectSilentUpstreamAbort,
  formatReplayTurnLines,
  PROGRESS_REPORT_NUDGE_TEXT,
  REPORT_NUDGE_INTERVAL_MS,
};

export function createAcpTurnRunner(deps = {}) {
  const domains = deps?.domains || null;
  const cfg = domains?.config || deps;
  const sess = domains?.sessions || deps;
  const rt = domains?.runtime || deps;
  const comp = domains?.compaction || deps;
  const led = domains?.ledger || deps;

  const {
    DATA_DIR = '',
    UPLOADS_DIR,
    CFG,
    log,
    settings,
    syncAgyTokenStores,
    resolveModelMaxContext,
    parseCustomModel,
  } = cfg;

  const {
    panelSessions,
    ensureSessionLoaded,
    scheduleSaveSessions,
    emitTo,
    emitSession,
    publicQueue,
    notifySessionsListChanged,
    purgeAgyConversation = null,
    saveSessionImages,
    coalesceHistoryTurns,
    buildReferencedSessionsContext,
    getSessionAwaitingKind = null,
  } = sess;

  const {
    buildUserNotes,
    buildSessionSystemPromptNotes = null,
    buildTurnDynamicNotes = null,
    addMetricStep,
    buildDshStepMeta = null,
    reportedGenerationTokens,
    buildDshTurnMeta,
    resetTurnMetrics,
    finalizeSessionStepsOnCleanDone,
    clearUnsolicitedBusy,
    scheduleUnsolicitedSettle = null,
    isSessionTurnActive,
    countRunningSubagents,
    submitPlanApprovalInSession,
    stopSubagent,
    waitAllRunningSubagents = null,
    formatCompletedSubagentsForModel = null,
    turnCheckpoint = null,
    evictAgents,
    restartAgentForCwd,
    isRecoverableStartError,
    isTransientPromptError,
    createAgent,
    applySessionModel,
    resolveSessionHarness,
    bindAcpSession,
    maybeRecycleStaleKimiAgent = null,
  } = rt;

  const {
    compactSessionNativeAsync = null,
    compactionEngine = null,
  } = comp;

  const { recordTokenUsage } = led;
  const buildFileAttachmentBlock = (files, s, opts = {}) => buildFileAttachmentBlockHelper(files, s, { ...opts, log });
  const prepareTurnFileRefs = (files) => prepareTurnFileRefsHelper(files, { uploadsDir: UPLOADS_DIR });

  let abortActiveTurnRef = null;
  let hydrateTurnImagesRef = null;
  const {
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
  } = createTurnGoalSteerHelpers({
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
    hydrateTurnImages: (rawImages, s) => hydrateTurnImagesRef(rawImages, s),
    abortActiveTurn: (s, mode) => abortActiveTurnRef(s, mode),
    launchSessionTurn: (s, item) => launchSessionTurn(s, item),
  });

  const {
    abortActiveTurn,
    collectTurnToolActivity,
    applyCompletedTurnUsage,
    finalizeTurnCleanupAndQueue,
    hydrateTurnImages,
  } = createTurnFinalizeHelpers({
    DATA_DIR,
    UPLOADS_DIR,
    log,
    resolveModelMaxContext,
    scheduleSaveSessions,
    emitTo,
    emitSession,
    publicQueue,
    notifySessionsListChanged,
    getSessionAwaitingKind,
    reportedGenerationTokens,
    resetTurnMetrics,
    clearUnsolicitedBusy,
    scheduleUnsolicitedSettle,
    countRunningSubagents,
    submitPlanApprovalInSession,
    stopSubagent,
    turnCheckpoint,
    evictAgents,
    maybeRecycleStaleKimiAgent,
    updateGoalAfterTurn,
    maybeDrainSessionQueue,
    launchSessionTurn: (s, item) => launchSessionTurn(s, item),
  });
  abortActiveTurnRef = abortActiveTurn;
  hydrateTurnImagesRef = hydrateTurnImages;

  function launchSessionTurn(s, item) {
    ensureSessionLoaded(s);
    if (isSessionCompactingState(s) && !item?._allowDuringCompaction) {
      // 物理隔离兜底：压缩进行中不进入回合、不生成失败用户气泡，统一退回待发送队列等压缩完成
      if (!Array.isArray(s.queue)) s.queue = [];
      const dupId = item?.id || item?.msgId || '';
      if (!dupId || !s.queue.some((x) => x && (x.id === dupId || x.msgId === dupId))) {
        s.queue.unshift(item);
        emitTo(s, { t: 'queue', queue: publicQueue(s), paused: Boolean(s._queueAutoPaused) });
        scheduleSaveSessions(s.id);
      }
      maybeDrainSessionQueue(s);
      return Promise.resolve();
    }
    if (item?.goalConfig?.enabled) {
      activateGoalFromItem(s, item);
    }
    s._activeTurnLedgerId = `main:${s.id}:${item?.id || item?.msgId || Date.now()}`;
    s._activeTurnLedgerTs = Date.now();
    const text = String(item?.text || '').trim();
    const images = hydrateTurnImages(item?.images, s);
    const files = Array.isArray(item?.files) ? item.files.slice(0, 20) : [];
    const modelDirective = String(item?.modelDirective || '').trim();
    const isGoalAuto = Boolean(item?.isGoalAuto);
    const isAutoResume = Boolean(item?._isAutoResume);

    const fileRefs = prepareTurnFileRefs(files);

    const fileAttachmentBlock = buildFileAttachmentBlock(files, s, { stageForAcp: false });

    const effectiveText = (!isGoalAuto && s.goal && s.goal.status === 'running' && s.goal.turns === 0)
      ? (s.goal.native ? buildNativeGoalPrompt(s.goal, text) : buildGoalStartPrompt(s.goal, text))
      : text;

    const droppedImgNote = s._lastDroppedImageCount
      ? `[系统提示：有 ${s._lastDroppedImageCount} 张图片附件数据读取失败未能送达，请告知用户重新粘贴发送]`
      : '';
    s._lastDroppedImageCount = 0;
    const modelInputText = [
      modelDirective,
      effectiveText,
      fileAttachmentBlock,
      droppedImgNote,
    ].filter(Boolean).join('\n\n');

    const displaySummary = isGoalAuto
      ? `目标自动推进 · 第 ${(s.goal?.turns || 0) + 1}/${s.goal?.maxTurns || 10} 轮`
      : (text || (files.length ? `[附带 ${files.length} 个文件]` : '[图片]'));

    s.userLog.push(displaySummary);
    if (!isGoalAuto && !isAutoResume && !item?.hidden && s.title === '新会话' && settings.autoSessionTitle !== false) {
      const usableTitle = sanitizeSessionTitle(text || files[0]?.name || '图片对话', 28);
      s.title = usableTitle || '新会话';
      if (s.title !== '新会话') emitTo(s, { t: 'title', title: s.title });
    }
    resetTurnMetrics(s);
    clearUnsolicitedBusy(s);
    const myTurnToken = crypto.randomUUID();
    s._activeTurnToken = myTurnToken;
    s.busy = true;
    s._queueAutoPaused = false;
    s._turnCancelMode = null;
    s._turnPlanApprovalEmitted = false;
    if (!item?._isAskRepair) s._askMissingAutoRetried = false;
    s._turnToolOutputChars = 0;
    if (!item?._isAutoResume && !s.isSubagent) {
      s.interruptedTurn = {
        startedAt: Date.now(),
        text: text.slice(0, 1200),
        isGoalAuto: Boolean(isGoalAuto),
        goalWasRunning: Boolean(s.goal && s.goal.status === 'running'),
      };
      s._hasInterruptedTurn = true;
      s._interruptedTurnConsumed = false;
    } else {
      s.interruptedTurn = null;
      s._hasInterruptedTurn = false;
      s._interruptedTurnConsumed = true;
    }
    scheduleSaveSessions(s.id);
    notifySessionsListChanged();
    const imageRefs = saveSessionImages(s.id, images);
    s.turnStart = Date.now();
    s.turnStartPerf = performance.now();
    const userEv = {
      t: 'user',
      msgId: String(item?.id || crypto.randomUUID().slice(0, 8)),
      text: displaySummary,
      ...(text !== displaySummary ? { rawText: text } : {}),
      ...(item?.quote ? { quote: item.quote } : {}),
      ...(item?.reviewPack ? { reviewPack: item.reviewPack } : {}),
      ts: s.turnStart,
      ...(isGoalAuto ? { isGoalAuto: true, goalTurn: (s.goal?.turns || 0) + 1 } : {}),
      ...(isAutoResume ? { isAutoResume: true, hidden: true } : (item?.hidden ? { hidden: true } : {})),
      imagesCount: images.length || undefined,
      images: imageRefs.length ? imageRefs : undefined,
      filesCount: files.length || undefined,
      files: fileRefs.length ? fileRefs : undefined,
    };
    s._lastUserEvent = userEv;
    emitSession(s, userEv);

    const activeHarness = resolveSessionHarness(s);
    s._turnLiveLedgerUsage = { inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0 };
    s._sessionHarness = activeHarness;
    const activeProfile = getHarnessProfile(activeHarness);
    const hasWireStepTelemetry = Boolean(activeProfile.hasWireTelemetry && activeProfile.wire?.readStepEndDelta);
    const isPlanActive = s.mode === 'plan';
    const acpEffectiveInputText = modelInputText;

    const refSessionPrefix = settings.crossSessionEnabled !== false
      ? buildReferencedSessionsContext(s, acpEffectiveInputText)
      : '';
    const custom = parseCustomModel(s.model);
    let turnEventStartIdx = Math.max(0, (s.events?.length || 1) - 1);
    const collectTurnToolActivityForTurn = () => {
      const liveIdx = Array.isArray(s.events) ? s.events.indexOf(userEv) : -1;
      return collectTurnToolActivity(s, liveIdx >= 0 ? liveIdx : turnEventStartIdx);
    };
    s._activeTurnUserMsgId = userEv.msgId;
    s._activeTurnPromptSent = false;
    const p = (async () => {
      let stopReason = 'end_turn';
      let usage = null;
      let errCaught = null;
      let handedOffToKernel = false;
      let lastPromptBlocks = null;
      let turnEndedIncomplete = false;
      let checkpointHandle = null;
      let checkpointSummary = null;
      let checkpointFinalized = false;
      let checkpointBaseDir = '';
      let checkpointIsGit = false;
      const recordFinalTurnLedger = (ts, turnUsageObj) => {
        const liveRecorded = s._turnLiveLedgerUsage || { inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0 };
        if (hasWireStepTelemetry && sumLedgerParts(liveRecorded) > 0) {
          const residual = computeResidualLedgerUsage(turnUsageObj, liveRecorded);
          if (sumLedgerParts(residual) > 0) {
            recordTokenUsage({
              id: `main:${s.id}:${ts}:residual`, turnId: s._activeTurnLedgerId || '',
              sessionId: s.id, cwd: s.worktree?.originCwd || s.cwd || '', model: s.model, ts, usage: residual,
            });
          }
          return;
        }
        recordTokenUsage({
          id: s._activeTurnLedgerId || `main:${s.id}:${ts}`,
          sessionId: s.id, cwd: s.worktree?.originCwd || s.cwd || '', model: s.model,
          ts: s._activeTurnLedgerTs || ts, usage: turnUsageObj, upsert: Boolean(s._activeTurnLedgerId),
        });
      };
      const finalizeTurnCheckpointNow = async () => {
        if (!checkpointHandle || !turnCheckpoint) return false;
        let scannedWorkspace = false;
        try {
          const activity = collectTurnToolActivityForTurn();
          scannedWorkspace = Boolean(activity.needsWorkspaceScan);
          checkpointSummary = await turnCheckpoint.finalizeTurnCheckpoint(checkpointHandle, {
            toolFiles: activity.files,
            scanWorkspace: activity.needsWorkspaceScan,
          });
          checkpointFinalized = true;
        } catch {
          checkpointSummary = null;
        }
        checkpointHandle = null;
        return scannedWorkspace;
      };
      if (turnCheckpoint && !s.isSubagent && validCwd(s.cwd)) {
        checkpointHandle = await turnCheckpoint.beginTurnCheckpoint({
          sessionId: s.id,
          cwd: s.cwd,
          turnMsgId: userEv.msgId,
        }).catch(() => null);
        s._activeCheckpoint = checkpointHandle;
        if (checkpointHandle) {
          checkpointBaseDir = checkpointHandle.baseDir || '';
          checkpointIsGit = Boolean(checkpointHandle.isGit);
        }
      }
      const quotaRefreshTimer = setInterval(() => {
        if (!s.busy) return;
        emitTo(s, { t: 'quota_hint', ts: Date.now() });
      }, 45000);
      s._turnReportClockAt = Date.now();
      const reportNudgeTimer = setInterval(() => {
        if (s._reportNudgeInFlight) return;
        s._reportNudgeInFlight = true;
        sendProgressReportNudge(s).finally(() => { s._reportNudgeInFlight = false; });
      }, REPORT_NUDGE_INTERVAL_MS);
      reportNudgeTimer.unref?.();
      try {
        let r;
        {
          if (activeProfile.usesAgyLogin && Boolean(settings.account?.loggedOut) && !String(settings.activeGoogleAccountId || '').trim()) {
            throw new Error('当前已退出反重力 CLI 账号，请先登录后再使用 Google 模型（或切换到其他自定义模型）');
          }
          if (s.agent && s.agent.harness && s.agent.harness !== activeHarness) {
            s.agent = null;
            s.sid = null;
            s._appliedModel = null;
            s._appliedWireModel = null;
            s._appliedThought = null;
            if (s.events?.length > 1 || Number(s._turnsCount || 0) > 0) {
              s._needsContextReplay = true;
            }
          }
          // 压缩完全交给底层 CLI 原生处理，不再由工作台在轮前插手自动压缩或旁路剪枝
          const initialNeedsReplay = Boolean(s._needsContextReplay);
          const initialNeedsCustomBridge = Boolean(s._needsCustomBridgeReplay && !initialNeedsReplay);
          const canInlineAudio = Boolean(activeProfile.supportsAudioPrompt && s.agent?.supportsAudioPrompt !== false);
          const audioExtract = (canInlineAudio && files.length)
            ? extractInlineAudioBlocks(files)
            : {
                audioBlocks: [],
                inlinedIds: null,
                skippedNotes: files
                  .filter((f) => String(f?.kind || '') === 'audio' || String(f?.mimeType || '').toLowerCase().startsWith('audio/') || /\.(?:mp3|wav|ogg|m4a|flac|aac|opus)$/i.test(String(f?.name || '')))
                  .map((f) => `当前模型内核暂不支持音频直传，已跳过「${String(f?.name || '音频').slice(0, 60)}」的语音内联（仍保留本地文件路径供工具处理）`),
              };
          const buildAcpTurnInputText = () => {
            const stagedAttBlock = files.length
              ? buildFileAttachmentBlock(files, s, {
                  stageForAcp: activeProfile.stagesAttachmentsToAgyBrain,
                  inlinedAudioIds: audioExtract.inlinedIds,
                })
              : '';
            const audioSkipNote = audioExtract.skippedNotes.length
              ? `[音频附件说明：${audioExtract.skippedNotes.join('；')}]`
              : '';
            return [
              modelDirective,
              effectiveText,
              stagedAttBlock,
              droppedImgNote,
              audioSkipNote,
            ].filter(Boolean).join('\n\n');
          };
          const resolveReplayContextTokens = () => {
            const raw = typeof resolveModelMaxContext === 'function'
              ? Number(resolveModelMaxContext(s.preferredModel || s.model || settings.defaultModel || '') || 0)
              : 0;
            return raw > 0 ? raw : 200000;
          };
          const buildPromptBlocks = (withReplay, withCustomBridge) => {
            let ctxPrefix = '';
            const replayCtxTokens = (withReplay || withCustomBridge) ? resolveReplayContextTokens() : 0;
            if (withReplay) {
              const compactions = Array.isArray(s.compactions) ? s.compactions : [];
              const latestComp = compactions[compactions.length - 1] || null;
              const allTurns = coalesceHistoryTurns(s.events, Math.max(0, s.events.length - 1));
              const compStartIdx = resolveCompactionStartTurnIndex(allTurns, latestComp);
              const pruneOpts = s._pruneReplayFallback
                ? { keepRecentTools: 2, minCharsToPrune: 200, recentMaxChars: 2000, tailChars: 200 }
                : undefined;
              const activeTurns = pruneRetainedTailToolOutputs(allTurns
                .filter((t) => !latestComp || t.turnIndex >= compStartIdx), pruneOpts).turns;
              const replayParts = [];
              if (latestComp?.summary) replayParts.push(`[早期上下文摘要]\n${latestComp.summary}`);
              replayParts.push(...formatReplayTurnLines(activeTurns, {
                maxContextTokens: replayCtxTokens,
                ...(s._pruneReplayFallback
                  ? {
                      maxChars: Math.max(16000, Math.min(48000, Math.round(Math.max(16000, replayCtxTokens) * 0.12 * 3))),
                      recentFullTurns: 2,
                      recentUserLimit: 6000,
                      olderUserLimit: 2000,
                      recentAssistantLimit: 7200,
                      olderAssistantLimit: 900,
                    }
                  : {
                      budgetRatio: 0.25,
                      recentFullTurns: 2,
                      recentUserLimit: 12000,
                      olderUserLimit: 4000,
                      recentAssistantLimit: 16000,
                      olderAssistantLimit: 4000,
                    }),
                includeRecentTools: true,
              }));
              if (replayParts.length) {
                const replayHeader = s._replayReason === 'compaction'
                  ? '[上下文已旁路压缩交接，以下为早期交接摘要与近期保留对话（已按轮次精确切分，无重复历史）]'
                  : s._replayReason === 'prune_fallback'
                    ? '[上下文已超线精简，以下为已摘要历史与精简后的近期工具记录（完整原文仍在本地会话记录）]'
                    : '[已回退并恢复的上下文历史]';
                ctxPrefix = `${replayHeader}\n${replayParts.join('\n')}\n\n[当前用户输入]\n`;
              }
            } else if (withCustomBridge) {
              const allTurns = coalesceHistoryTurns(s.events, Math.max(0, s.events.length - 1));
              const startIdx = Math.max(0, Number(s._customBridgeStartTurn || 0));
              const bridgeTurns = pruneRetainedTailToolOutputs(allTurns.slice(startIdx)).turns;
              const bridgeParts = formatReplayTurnLines(bridgeTurns, {
                maxContextTokens: replayCtxTokens,
                budgetRatio: 0.25,
                recentFullTurns: 2,
                recentUserLimit: 12000,
                olderUserLimit: 4000,
                recentAssistantLimit: 16000,
                olderAssistantLimit: 4000,
                includeRecentTools: true,
              });
              if (bridgeParts.length) {
                ctxPrefix = `[跨模型对话同步：以下回合刚由其他自定义渠道模型在同一会话中完成，请无缝衔接继续]\n${bridgeParts.join('\n')}\n\n[当前用户输入]\n`;
              }
            }
            const out = [];
            const fullUser = ctxPrefix + refSessionPrefix + (buildAcpTurnInputText() || '');
            const mcpCaps = { http: Boolean(s.agent?.supportsHttpMcp), sse: Boolean(s.agent?.supportsSseMcp) };
            const notesOpts = {
              cwd: s.cwd,
              harness: activeHarness,
              includeSkillsHint: true,
              excludeNativeCliSkills: true,
              planMode: isPlanActive,
              mcpCaps,
            };
            const sessionNotes = typeof buildSessionSystemPromptNotes === 'function'
              ? buildSessionSystemPromptNotes(true, notesOpts)
              : '';
            const sessionNotesHash = sessionNotes
              ? crypto.createHash('sha1').update(sessionNotes).digest('hex').slice(0, 12)
              : '';
            // 反重力 CLI 原生通过 _meta.antigravity.systemPrompt.append 挂载静态工作台指令，命中一致哈希时不再把大段系统规则拼进用户消息
            const nativeSysApplied = Boolean(
              s.agent?.supportsSystemPromptAppend
              && s.sid
              && s._nativeSystemPromptSid === s.sid
              && s._nativeSystemPromptHash
              && s._nativeSystemPromptHash === sessionNotesHash,
            );
            let acpNotes = '';
            let needNotes = false;
            let notesHash = '';
            if (nativeSysApplied) {
              const dynNotes = typeof buildTurnDynamicNotes === 'function' ? buildTurnDynamicNotes(notesOpts) : '';
              notesHash = dynNotes ? `dyn:${crypto.createHash('sha1').update(dynNotes).digest('hex').slice(0, 12)}` : sessionNotesHash;
              if (dynNotes) {
                acpNotes = dynNotes;
                needNotes = true;
              }
            } else {
              const rawNotes = buildUserNotes(true, notesOpts);
              notesHash = rawNotes
                ? crypto.createHash('sha1').update(rawNotes).digest('hex').slice(0, 12)
                : '';
              needNotes = Boolean(rawNotes) && (
                withReplay
                || withCustomBridge
                || !s.sid
                || s._lastNotesSid !== s.sid
                || s._lastNotesHash !== notesHash
                || Number(s._turnsSinceNotes || 0) >= 5
              );
              acpNotes = needNotes ? rawNotes : '';
            }
            const promptText = acpNotes ? (fullUser ? fullUser + '\n\n' + acpNotes : acpNotes) : fullUser;
            if (promptText) out.push({ type: 'text', text: promptText });
            for (const im of images) {
              if (im?.data && im?.mimeType) out.push({ type: 'image', data: im.data, mimeType: im.mimeType });
            }
            for (const ab of audioExtract.audioBlocks) {
              out.push(ab);
            }
            return { blocks: out, injectedNotes: needNotes, notesHash };
          };

          const flushAcpMetricStep = (nowPerf = performance.now(), finalUsage = null) => {
            if (activeProfile.hasWireTelemetry && activeProfile.wire?.readStepEndDelta) {
              collectKimiStepEvents();
              return;
            }
            // 与 acp-events 的 settleAcpStep 完全同一口径：如实记录 decodeMeasurable 与步级 turnUsage 增量，
            // 并同步发出收尾步的 step_meta，避免最后一段正文只进 _metricSteps 不进实时统计，导致运行中均值与结束后均值跳变/不一致。
            if (s._bindingAcp) return;
            const hadStepData = Boolean(s._acpStepFirstPerf || s._acpStepHasToolEmit);
            const clockExact = s._acpStepClockExact !== false;
            const startP = clockExact ? (s._acpStepStartPerf || 0) : 0;
            if (!hadStepData && !startP) return;
            const isSiblingToolContinuation = !s._acpStepHasNewLlmSignal && Boolean(s.turnHadUsageUpdate);
            const reading = (!isSiblingToolContinuation && !(clockExact && !startP))
              ? computeAcpStepReading(s)
              : null;
            s._acpStepStartPerf = nowPerf || 0;
            s._acpStepClockExact = true;
            s._acpStepHasNewLlmSignal = false;
            clearAcpStepFlags(s);
            if (!reading) return;
            const settled = consumeAcpStepUsageDelta(s, reading, finalUsage);
            if (!settled) return;
            addMetricStep(s, settled);
            const stepMeta = typeof buildDshStepMeta === 'function'
              ? buildDshStepMeta({
                ttftMs: settled.ttftMs,
                decodeMs: settled.decodeMs,
                outputTokens: settled.decodeMeasurable ? settled.outputTokens : null,
              })
              : null;
            if (stepMeta && typeof emitSession === 'function') {
              s._turnStepIdx = Number(s._turnStepIdx || 0) + 1;
              emitSession(s, { t: 'step_meta', ts: Date.now(), meta: { ...stepMeta, stepIdx: s._turnStepIdx } });
            }
          };

          const resetStepMetrics = (nowPerf, { isContinuation = false } = {}) => {
            if (!isContinuation) {
              s.llmStartPerf = nowPerf;
              s.prepMs = Math.max(0, Math.round(nowPerf - (s.turnStartPerf || nowPerf)));
              s.firstChunkPerf = 0;
              s.firstThoughtPerf = 0;
              s.lastThoughtPerf = 0;
            }
            // Reset live step timing right before session/prompt so replay or wait windows never pollute TTFT/prepMs
            s._stepBlockingTools = new Set();
            s._acpStepStartPerf = nowPerf;
            s._acpStepClockExact = true;
            s._acpStepUpstreamPerf = 0;
            clearAcpStepFlags(s);
            if (isContinuation) {
              // 同一回合内断流/max_tokens 续跑发起新 session/prompt 时清零上段累计游标，避免同值相减吞掉续跑段用量
              s._acpLastRawTurnUsageOut = 0;
              s._acpLastRawTurnUsageThought = 0;
            }
            s._acpStepHasNewLlmSignal = true;
            s._lastPromptActivityPerf = nowPerf;
          };

          const STREAM_IDLE_CONTINUE_PROMPT = '[系统自动重连：上一步模型响应长时间无新输出，已自动取消卡住的请求并重连。请从刚才中断处继续完成本回合剩余任务，切勿重复已成功执行的操作；若因单次写入或编辑过大导致超时，请拆成更小步骤分批执行。]';
          const SILENT_ABORT_CONTINUE_PROMPT = '[系统自动重连：上一步请求遇到上游异常中断（会话实体失效 404 或上游断流），已自动新建会话并恢复上下文。请直接从刚才断点处继续完成本回合剩余任务，切勿重复已成功执行的操作。]';
          const TRANSIENT_NETWORK_CONTINUE_PROMPT = '[系统自动重连：上一步请求遇到临时网络波动或连接中断，已自动重连。请从刚才中断处继续完成本回合剩余任务，切勿重复已成功执行的操作。]';
          const MAX_TOKENS_CONTINUE_PROMPT = '[系统自动续接：上一步单次输出达到模型 max_tokens 上限被截断，尚未完成本轮任务。请紧接刚才的进度继续执行，切勿重复已完成的操作；若单次思考过长或待写入内容过大，请精简思考并拆分为更小的文件写入或编辑步骤。]';

          const buildMidTurnRecoveryBlocks = (continuePrompt = STREAM_IDLE_CONTINUE_PROMPT) => {
            const compactions = Array.isArray(s.compactions) ? s.compactions : [];
            const latestComp = compactions[compactions.length - 1] || null;
            const allTurns = coalesceHistoryTurns(s.events);
            const compStartIdx = resolveCompactionStartTurnIndex(allTurns, latestComp);
            const activeTurns = allTurns
              .filter((t) => !latestComp || t.turnIndex >= compStartIdx);
            const replayParts = [];
            if (latestComp?.summary) replayParts.push(`[早期上下文摘要]\n${latestComp.summary}`);
            replayParts.push(...formatReplayTurnLines(activeTurns, {
              maxContextTokens: resolveReplayContextTokens(),
              budgetRatio: 0.25,
              recentFullTurns: 2,
              recentUserLimit: 12000,
              olderUserLimit: 4000,
              recentAssistantLimit: 16000,
              olderAssistantLimit: 4000,
              includeRecentTools: true,
            }));
            const acpFallbackInput = files.length ? buildAcpTurnInputText() : modelInputText;
            const body = replayParts.length
              ? `[已回退并恢复的上下文历史]\n${replayParts.join('\n')}\n\n${continuePrompt}`
              : `${acpFallbackInput ? `[原请求]\n${acpFallbackInput}\n\n` : ''}${continuePrompt}`;
            const recOpts = {
              cwd: s.cwd,
              harness: activeHarness,
              includeSkillsHint: true,
              excludeNativeCliSkills: true,
              planMode: s.mode === 'plan',
              mcpCaps: { http: Boolean(s.agent?.supportsHttpMcp), sse: Boolean(s.agent?.supportsSseMcp) },
            };
            const recSessNotes = typeof buildSessionSystemPromptNotes === 'function'
              ? buildSessionSystemPromptNotes(true, recOpts)
              : '';
            const recSessHash = recSessNotes
              ? crypto.createHash('sha1').update(recSessNotes).digest('hex').slice(0, 12)
              : '';
            const recNativeSys = Boolean(
              s.agent?.supportsSystemPromptAppend
              && s.sid
              && s._nativeSystemPromptSid === s.sid
              && s._nativeSystemPromptHash
              && s._nativeSystemPromptHash === recSessHash,
            );
            const acpNotes = recNativeSys
              ? (typeof buildTurnDynamicNotes === 'function' ? buildTurnDynamicNotes(recOpts) : '')
              : buildUserNotes(true, recOpts);
            const fullText = acpNotes ? `${body}\n\n${acpNotes}` : body;
            return [{ type: 'text', text: fullText }];
          };

          const checkAndThrowSilentUpstreamAbort = (resVal, stepStartLen = 0) => {
            const silentAbort = detectSilentUpstreamAbort(resVal, {
              stepText: String(s._turnTextBuf || '').slice(stepStartLen),
              tailText: s._turnTextAfterLastTool || '',
              turnCancelMode: s._turnCancelMode,
              repetitionStopped: s._repetitionStopped,
            });
            if (!silentAbort) return;
            log('[turn:silent-abort]', s.id, silentAbort.reason, `tools=${s.turnToolCount || 0}`, s.sid || 'no-sid');
            if (silentAbort.dropSid && s.agent && s.sid) {
              try { s.agent.updateSink?.delete(s.sid); } catch { /* ignore */ }
              s.agent.conn?.agent?.request('session/close', { sessionId: s.sid }, { timeout: 2500 }).catch(() => {});
            }
            if (silentAbort.dropSid) {
              s.sid = null;
              s._appliedModel = null;
              s._appliedThought = null;
            }
            const abortErr = new Error(silentAbort.message);
            abortErr.code = 'SILENT_UPSTREAM_ABORT';
            abortErr.silentAbortReason = silentAbort.reason;
            abortErr.recoveryDetail = silentAbort.detail;
            abortErr.canContinueSameSid = !silentAbort.dropSid;
            abortErr.stuckSid = null;
            throw abortErr;
          };

          const hasLiveLocalBlocker = () => {
            if (s._bindingAcp || s._turnCancelMode) return true;
            if (s._compactionInFlight || s._nativeCompacting || isSessionCompactingState(s)) return true;
            const hasSubstantialReply = String(s._turnTextAfterLastTool || '').trim().length >= 24;
            if ((!hasSubstantialReply && s._turnPendingNativeBg) || s._turnPendingSchedule) return true;
            if (s.activeTools && s.activeTools.size > 0) {
              const nowTs = Date.now();
              // 正在执行本地工具（如长构建/测试命令）时给足 10 分钟静默保护，已输出正文后仍保留 2 分钟防误杀
              const maxSilentToolMs = hasSubstantialReply ? 120000 : 600000;
              for (const tid of [...s.activeTools]) {
                const touched = Number(s._activeToolTouchAt?.get?.(tid) || 0);
                if (!touched || (nowTs - touched) < maxSilentToolMs) return true;
              }
            }
            if (s.subagents && s.subagents.size > 0) {
              for (const sub of s.subagents.values()) {
                if (sub && sub.status === 'running') return true;
              }
            }
            if (!hasSubstantialReply && s.bgTasks && s.bgTasks.size > 0) {
              for (const task of s.bgTasks.values()) {
                if (task && !task.isDaemon) return true;
              }
            }
            if ((s.waitingUserCount && s.waitingUserCount > 0) || (s.asks && s.asks.size > 0)) return true;
            if (s.agent?.perm && s.sid) {
              for (const entry of s.agent.perm.values()) {
                if (typeof entry === 'function' || entry?.sid === s.sid) return true;
              }
            }
            return false;
          };

          const sendPromptRpc = (promptBlocks) => new Promise((resolve, reject) => {
            if (s._turnCancelMode) {
              const e = new Error('已中断');
              e.name = 'AbortError';
              return reject(e);
            }
            const startPerf = performance.now();
            s._lastPromptActivityPerf = startPerf;
            let settled = false;
            let graceTimer = null;
            let idleTimer = null;
            let idleGraceTimer = null;
            let kimiStepWatcher = null;
            let idleTimedOut = false;
            let idleTriggeredMs = 0;
            const makeStreamIdleError = (canContinueSameSid, stuckSid = null) => {
              const idleSec = Math.max(1, Math.round((idleTriggeredMs || CFG.streamIdleTimeoutMs) / 1000));
              const e = new Error(`模型响应连续 ${idleSec} 秒无输出`);
              e.code = 'STREAM_IDLE_TIMEOUT';
              e.canContinueSameSid = Boolean(canContinueSameSid);
              e.stuckSid = stuckSid || null;
              e.idleMs = idleTriggeredMs || CFG.streamIdleTimeoutMs;
              return e;
            };
            const cleanupCancelHook = () => {
              if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
              if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
              if (idleGraceTimer) { clearTimeout(idleGraceTimer); idleGraceTimer = null; }
              if (kimiStepWatcher) { kimiStepWatcher.close(); kimiStepWatcher = null; }
              s._onTurnCancelSignal = null;
            };
            s._onTurnCancelSignal = (cancelMode) => {
              if (settled || graceTimer) return;
              if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
              if (idleGraceTimer) { clearTimeout(idleGraceTimer); idleGraceTimer = null; }
              const graceMs = cancelMode === 'revert' ? 1200 : (cancelMode === 'steer' ? 2500 : 3000);
              graceTimer = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanupCancelHook();
                log('[turn:cancel-force]', s.id, cancelMode);
                if (s.agent && s.sid) {
                  const stuckSid = s.sid;
                  try { s.agent.updateSink?.delete(stuckSid); } catch { /* ignore */ }
                  s.agent.conn?.agent?.request('session/close', { sessionId: stuckSid }, { timeout: 2500 }).catch(() => {});
                  s.sid = null;
                  s._appliedModel = null;
                  s._appliedWireModel = null;
                  s._appliedThought = null;
                  s._needsContextReplay = true;
                }
                const e = new Error('已中断');
                e.name = 'AbortError';
                reject(e);
              }, graceMs);
            };

            const baseIdleMs = Number(CFG.streamIdleTimeoutMs || 0);
            if (baseIdleMs > 0) {
              const checkIntervalMs = Math.min(2000, Math.max(50, Math.floor(baseIdleMs / 4)));
              idleTimer = setInterval(() => {
                if (settled || idleTimedOut || s._turnCancelMode) return;
                const nowPerf = performance.now();
                if (hasLiveLocalBlocker()) {
                  s._lastPromptActivityPerf = nowPerf;
                  return;
                }
                const idleLimitMs = computeStreamIdleTimeoutMs(baseIdleMs, {
                  ctxUsed: s.lastCtxUsed,
                  hasStepStream: s._acpStepHasStream,
                  hadThought: s.lastThoughtPerf > 0,
                  turnToolCount: s.turnToolCount,
                });
                const lastPerf = s._lastPromptActivityPerf || startPerf;
                const idleMs = nowPerf - lastPerf;
                if (!(idleLimitMs > 0) || idleMs < idleLimitMs) return;

                idleTimedOut = true;
                idleTriggeredMs = idleMs;
                if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
                const curSid = s.sid;
                log('[turn:stream-idle]', s.id, `idleMs=${Math.round(idleMs)}`, `limitMs=${idleLimitMs}`, `tools=${s.turnToolCount || 0}`, curSid || 'no-sid');
                if (s.agent?.conn?.agent && curSid) {
                  s.agent.conn.agent.notify('session/cancel', { sessionId: curSid }).catch(() => {});
                }
                idleGraceTimer = setTimeout(() => {
                  if (settled || s._turnCancelMode) return;
                  settled = true;
                  cleanupCancelHook();
                  log('[turn:stream-idle-force]', s.id, curSid || 'no-sid');
                  if (s.agent && curSid) {
                    try { s.agent.updateSink?.delete(curSid); } catch { /* ignore */ }
                    s.agent.conn?.agent?.request('session/close', { sessionId: curSid }, { timeout: 2500 }).catch(() => {});
                  }
                  s.sid = null;
                  s._appliedModel = null;
                  s._appliedWireModel = null;
                  s._appliedThought = null;
                  reject(makeStreamIdleError(false, curSid));
                }, 3000);
              }, checkIntervalMs);
            }

            if (activeProfile.hasWireTelemetry && activeProfile.wire?.readStepEndDelta) {
              const wirePath = activeProfile.wire?.resolveFilePath
                ? activeProfile.wire.resolveFilePath(DATA_DIR, s.sid)
                : '';
              kimiStepWatcher = createFileChangeNotifier(wirePath, () => {
                if (settled) return;
                try { collectKimiStepEvents(); } catch (e) { log('[kimi-wire:watch]', e?.message || e); }
              }, { fallbackMs: 5000, debounceMs: 20 });
            }
            const promptSid = s.sid;
            s.agent.conn.agent.request('session/prompt', {
              sessionId: promptSid,
              prompt: promptBlocks,
            }, { timeout: CFG.promptTimeoutMs }).then((resVal) => {
              if (settled) return;
              settled = true;
              cleanupCancelHook();
              if (idleTimedOut && !s._turnCancelMode) {
                return reject(makeStreamIdleError(Boolean(s.agent?.alive && s.sid), s.sid));
              }
              resolve(resVal);
            }, (errVal) => {
              if (settled) return;
              settled = true;
              cleanupCancelHook();
              if (errVal?.code === 'ACP_TIMEOUT' && s.agent?.conn?.agent && promptSid) {
                // 单轮总超时后显式通知内核取消，防止后台孤儿回合继续跑并烧额度
                s.agent.conn.agent.notify('session/cancel', { sessionId: promptSid }).catch(() => {});
              }
              if (idleTimedOut && !s._turnCancelMode) {
                const canKeep = Boolean(s.agent?.alive && s.sid && !isRecoverableStartError(errVal));
                return reject(makeStreamIdleError(canKeep, s.sid));
              }
              reject(errVal);
            });
          });

          let accumulatedAcpUsage = null;
          let compactionLedgerSeq = 0;
          const recordCompactionUsageItems = (delta) => {
            const items = Array.isArray(delta?.compactionUsages) ? delta.compactionUsages : [];
            if (!items.length || typeof recordTokenUsage !== 'function') return;
            for (const item of items) {
              const rawUsage = item?.usage;
              if (!rawUsage || typeof rawUsage !== 'object') continue;
              const usage = {
                inputTokens: Math.max(0, Math.round(Number(rawUsage.inputTokens || 0))),
                cachedReadTokens: Math.max(0, Math.round(Number(rawUsage.cachedReadTokens || 0))),
                cachedWriteTokens: Math.max(0, Math.round(Number(rawUsage.cachedWriteTokens || 0))),
                outputTokens: Math.max(0, Math.round(Number(rawUsage.outputTokens || 0))),
              };
              if (sumLedgerParts(usage) <= 0) continue;
              compactionLedgerSeq += 1;
              const ts = Date.now();
              const id = `compact:${s.id}:${ts}:${compactionLedgerSeq}:${crypto.randomUUID().slice(0, 8)}`;
              recordTokenUsage({
                id,
                sessionId: s.id,
                cwd: s.worktree?.originCwd || s.cwd || '',
                source: 'compaction',
                model: fromKimiModelAlias(item.model, settings?.customProviders || []) || s.model || '',
                ts,
                usage,
              });
            }
          };
          let kimiWireTrack = null; // { sid, offset }
          let kimiStepWire = null; // { sid, offset, seen, lastCtxEmitted }
          let kimiCompactWire = null; // { sid, offset }
          const pollKimiKernelCompaction = () => {
            if (!hasWireStepTelemetry || !s.sid || s._nativeCompacting || !activeProfile.wire?.readCompactionDelta) return;
            if (!kimiCompactWire || kimiCompactWire.sid !== s.sid) {
              kimiCompactWire = {
                sid: s.sid,
                offset: activeProfile.wire.getFileSize(DATA_DIR, s.sid),
              };
            }
            const delta = activeProfile.wire.readCompactionDelta(DATA_DIR, kimiCompactWire.sid, kimiCompactWire.offset);
            kimiCompactWire.offset = delta.nextOffset;
            if (delta.begun) {
              const nowTs = Date.now();
              s._kernelCompactingAt = nowTs;
              s._kernelCompactBeforeUsed = Math.max(Number(s._kernelCompactBeforeUsed || 0), Number(s.lastCtxUsed || 0));
              emitTo(s, { t: 'phase', phase: 'compacting', detail: '正在自动压缩上下文…', ts: nowTs });
              emitTo(s, { t: 'ctx_compacting', active: true, source: 'auto', native: true, harness: 'kimi', ts: nowTs });
            }
            if (delta.completed || delta.applied) {
              const nowTs = Date.now();
              s._kernelCompactingAt = 0;
              emitTo(s, { t: 'ctx_compacting', active: false, ts: nowTs });
              const beforeUsed = Math.max(Number(s._kernelCompactBeforeUsed || 0), Number(s.lastCtxUsed || 0));
              const modelCapNow = resolveModelMaxContext(s.model);
              const compactEv = detectKernelCompactionEvent(s, {
                beforeUsed,
                afterUsed: Number(delta.tokensAfter || 0),
                size: modelCapNow,
                source: 'acp',
                dataDir: DATA_DIR,
                allowEqualOrLedgerAfter: true,
              });
              s._kernelCompactBeforeUsed = 0;
              if (compactEv) {
                if (delta.summary) compactEv.summary = delta.summary;
                emitSession(s, compactEv);
                if (Number(compactEv.after || 0) > 0) {
                  s.lastCtxUsed = Number(compactEv.after);
                  if (kimiStepWire) kimiStepWire.lastCtxEmitted = Number(compactEv.after);
                  emitSession(s, { t: 'usage', compactionId: compactEv.compactionId || '', raw: { used: Number(compactEv.after), size: modelCapNow } });
                }
                scheduleSaveSessions(s.id);
              }
            } else if (delta.failed) {
              s._kernelCompactingAt = 0;
              s._kernelCompactBeforeUsed = 0;
              emitTo(s, { t: 'ctx_compacting', active: false, ts: Date.now() });
            }
          };
          const recordKimiStepLedgerUsage = (step) => {
            if (typeof recordTokenUsage !== 'function' || !hasWireStepTelemetry) return;
            const usage = {
              inputTokens: Math.max(0, Number(step.inputTokens || 0)),
              cachedReadTokens: Math.max(0, Number(step.cachedReadTokens || 0)),
              cachedWriteTokens: Math.max(0, Number(step.cachedWriteTokens || 0)),
              outputTokens: Math.max(0, Number(step.outputTokens || 0)),
            };
            if (sumLedgerParts(usage) <= 0) return;
            const stepKey = step.id || `${step.time}:${step.inputTokens}:${step.outputTokens}:${kimiStepWire?.offset || 0}`;
            const inserted = recordTokenUsage({
              id: `kimi-step:${s.sid}:${stepKey}`,
              turnId: s._activeTurnLedgerId || '',
              sessionId: s.id,
              cwd: s.worktree?.originCwd || s.cwd || '',
              model: s.model,
              source: 'main',
              ts: Number(step.time) > 0 ? Number(step.time) : Date.now(),
              usage,
            });
            if (inserted !== false) {
              const acc = s._turnLiveLedgerUsage || (s._turnLiveLedgerUsage = { inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0 });
              for (const k of Object.keys(acc)) acc[k] += usage[k];
            }
          };
          function collectKimiStepEvents() {
            if (!hasWireStepTelemetry || !s.sid) return;
            pollKimiKernelCompaction();
            if (!kimiStepWire || kimiStepWire.sid !== s.sid) {
              kimiStepWire = {
                sid: s.sid,
                offset: activeProfile.wire.getFileSize(DATA_DIR, s.sid),
                seen: new Set(),
                lastCtxEmitted: Number(s.lastCtxUsed || 0),
              };
            }
            const res = activeProfile.wire.readStepEndDelta(DATA_DIR, kimiStepWire.sid, kimiStepWire.offset);
            kimiStepWire.offset = res.nextOffset;
            if (!res.steps.length) return;
            for (const step of res.steps) {
              if (step.id) {
                if (kimiStepWire.seen.has(step.id)) continue;
                if (kimiStepWire.seen.size > 2000) kimiStepWire.seen.delete(kimiStepWire.seen.values().next().value);
                kimiStepWire.seen.add(step.id);
              }
              try { recordKimiStepLedgerUsage(step); } catch (e) { log('[kimi-wire:ledger]', e?.message || e); }
              const decodeMs = step.decodeMs;
              const hasDec = decodeMs != null && decodeMs >= MIN_SPEED_DECODE_MS;
              const shortDecodeWindow = Boolean(decodeMs != null && decodeMs > 0 && decodeMs < MIN_SPEED_DECODE_MS);
              addMetricStep(s, {
                ttftMs: step.ttftMs,
                decodeMs: decodeMs != null ? decodeMs : 0,
                decodeMeasurable: hasDec,
                ...(shortDecodeWindow ? { shortDecodeWindow: true } : {}),
                outputTokens: step.outputTokens,
              });
              let tps = (hasDec && step.outputTokens > 0) ? Number((step.outputTokens / (decodeMs / 1000)).toFixed(1)) : null;
              if (tps != null && (tps <= 0 || tps > MAX_REASONABLE_TPS)) tps = null;
              const meta = {
                ttftMs: step.ttftMs,
                tps,
                ...(decodeMs != null ? { streamMs: Math.round(decodeMs), decodeMs: Math.round(decodeMs) } : {}),
                decodeTokens: step.outputTokens,
                outTokens: step.outputTokens,
              };
              if (meta.ttftMs != null || tps != null) {
                s._turnStepIdx = Number(s._turnStepIdx || 0) + 1;
                emitSession(s, { t: 'step_meta', ts: Date.now(), meta: { ...meta, stepIdx: s._turnStepIdx } });
              }
              if (step.contextUsed > 0 && step.contextUsed !== kimiStepWire.lastCtxEmitted) {
                const curCtx = Number(s.lastCtxUsed || 0);
                const modelCapNow = resolveModelMaxContext(s.model);
                const stepCompactEv = (curCtx > 0 && step.contextUsed < curCtx && !s._nativeCompacting)
                  ? detectKernelCompactionEvent(s, {
                      beforeUsed: curCtx,
                      afterUsed: step.contextUsed,
                      size: modelCapNow,
                      source: 'acp',
                      dataDir: DATA_DIR,
                    })
                  : null;
                if (stepCompactEv) {
                  s._kernelCompactingAt = 0;
                  s._kernelCompactBeforeUsed = 0;
                  emitTo(s, { t: 'ctx_compacting', active: false, ts: Date.now() });
                  emitSession(s, stepCompactEv);
                  kimiStepWire.lastCtxEmitted = step.contextUsed;
                  s.lastCtxUsed = step.contextUsed;
                  s._kimiWireHasStepCtx = true;
                  emitSession(s, { t: 'usage', compactionId: stepCompactEv.compactionId || '', raw: { used: step.contextUsed, size: modelCapNow } });
                  scheduleSaveSessions(s.id);
                } else if (s.turnHadUsageUpdate && curCtx > 0 && step.contextUsed < curCtx) {
                  // 若本轮已收到更高的实时 usage_update 水位且并非真实压缩，迟到的旧 step.end 不得把圆环往回拉
                  kimiStepWire.lastCtxEmitted = step.contextUsed;
                } else {
                  kimiStepWire.lastCtxEmitted = step.contextUsed;
                  s.lastCtxUsed = step.contextUsed;
                  s._kimiWireHasStepCtx = true;
                  emitSession(s, {
                    t: 'usage',
                    raw: { used: step.contextUsed, size: modelCapNow },
                  });
                }
              }
            }
          }
          let kimiLifecycleCursor = null;
          const captureKimiWireStart = () => {
            if (!activeProfile.hasWireTelemetry || !s.sid) return;
            if (!kimiLifecycleCursor || kimiLifecycleCursor.sid !== s.sid) {
              kimiLifecycleCursor = { sid: s.sid, offset: activeProfile.wire.getFileSize(DATA_DIR, s.sid) };
            }
            if (!kimiStepWire || kimiStepWire.sid !== s.sid) {
              kimiStepWire = {
                sid: s.sid,
                offset: activeProfile.wire.getFileSize(DATA_DIR, s.sid),
                seen: new Set(),
                lastCtxEmitted: Number(s.lastCtxUsed || 0),
              };
            }
            if (!kimiCompactWire || kimiCompactWire.sid !== s.sid) {
              kimiCompactWire = {
                sid: s.sid,
                offset: activeProfile.wire.getFileSize(DATA_DIR, s.sid),
              };
            }
            if (kimiWireTrack && kimiWireTrack.sid === s.sid) return;
            // 若中途切换到新 sid，先把旧 sid 的已消耗增量结算进 accumulatedAcpUsage
            if (kimiWireTrack && kimiWireTrack.sid && kimiWireTrack.sid !== s.sid) {
              const prevDelta = activeProfile.wire.readUsageDelta(DATA_DIR, kimiWireTrack.sid, kimiWireTrack.offset);
              try { recordCompactionUsageItems(prevDelta); } catch { /* ignore */ }
              if (prevDelta.usage) accumulatedAcpUsage = mergeTurnUsage(accumulatedAcpUsage, prevDelta.usage);
            }
            const startOffset = (s._kimiWireSid === s.sid && Number.isFinite(Number(s._kimiWireOffset)))
              ? Number(s._kimiWireOffset)
              : activeProfile.wire.getFileSize(DATA_DIR, s.sid);
            kimiWireTrack = { sid: s.sid, offset: startOffset };
            s._kimiWireSid = s.sid;
            s._kimiWireOffset = startOffset;
          };
          const settleKimiWireUsage = () => {
            if (!activeProfile.hasWireTelemetry || !kimiWireTrack?.sid) return;
            pollKimiKernelCompaction();
            const res = activeProfile.wire.readUsageDelta(DATA_DIR, kimiWireTrack.sid, kimiWireTrack.offset);
            kimiWireTrack.offset = res.nextOffset;
            recordCompactionUsageItems(res);
            if (s.sid === kimiWireTrack.sid) {
              s._kimiWireSid = kimiWireTrack.sid;
              s._kimiWireOffset = res.nextOffset;
            }
            if (res.usage) {
              accumulatedAcpUsage = mergeTurnUsage(accumulatedAcpUsage, res.usage);
            }
          };
          let needReplayNow = initialNeedsReplay;
          let needCustomBridgeNow = initialNeedsCustomBridge;
          let midTurnStreamIdleRecovery = false;
          let midTurnRecoveryPrompt = STREAM_IDLE_CONTINUE_PROMPT;
          let streamIdleRecoveries = 0;
          const maxStreamIdleRecoveries = 5;
          let totalStreamIdleRecoveries = 0;
          const maxTotalStreamIdleRecoveries = 12;
          let maxTokensContinuations = 0;
          const maxTokensConsecutiveLimit = 3;
          let totalMaxTokensContinuations = 0;
          const maxTotalMaxTokensContinuations = 8;
          let lastStartErr = null;
          const hasOtherBusySessionInCwd = () => {
            const cwdKey = path.resolve(s.cwd);
            return [...panelSessions.values()].some((x) => x !== s && x.busy && x.cwd && path.resolve(x.cwd) === cwdKey);
          };
          const sendContinuationWithRecovery = async (initialText) => {
            let recoveryBlocks = null;
            for (let idleTry = 0; ; idleTry += 1) {
              try {
                flushAcpMetricStep(performance.now(), r?.usage || null);
                resetStepMetrics(performance.now(), { isContinuation: true });
                const stepStartLen = String(s._turnTextBuf || '').length;
                r = await sendPromptRpc(recoveryBlocks || [{ type: 'text', text: idleTry === 0 ? initialText : STREAM_IDLE_CONTINUE_PROMPT }]);
                checkAndThrowSilentUpstreamAbort(r, stepStartLen);
                accumulatedAcpUsage = mergeTurnUsage(accumulatedAcpUsage, r?.usage);
                break;
              } catch (recErr) {
                const isIdle = recErr?.code === 'STREAM_IDLE_TIMEOUT';
                const isSilent = recErr?.code === 'SILENT_UPSTREAM_ABORT';
                const isTransient = !isIdle && !isSilent && isTransientPromptError(recErr);
                if ((!isIdle && !isSilent && !isTransient) || s._turnCancelMode || idleTry >= 2) throw recErr;
                const canKeep = isTransient ? Boolean(s.agent?.alive && s.sid && !isRecoverableStartError(recErr)) : Boolean(recErr.canContinueSameSid);
                const idleSec = Math.max(1, Math.round((recErr.idleMs || CFG.streamIdleTimeoutMs || 90000) / 1000));
                const detail = isSilent
                  ? `${recErr.recoveryDetail || '上游异常中断，自动重连续跑'} (${idleTry + 1}/2)`
                  : (isTransient ? `上游网络波动断连，自动重连续跑 (${idleTry + 1}/2)` : `${idleSec} 秒无输出，自动重连 (${idleTry + 1}/2)`);
                emitTo(s, { t: 'phase', phase: 'retrying', detail, ts: Date.now() });
                recoveryBlocks = null;
                if (!canKeep || !s.agent?.alive || !s.sid) {
                  s.sid = recErr.stuckSid || null;
                  s._appliedModel = null;
                  s._appliedThought = null;
                  if ((!isSilent && !isTransient) || idleTry >= 1) {
                    if (!hasOtherBusySessionInCwd()) restartAgentForCwd(s.cwd, activeHarness);
                    s.agent = null;
                  }
                  s._bindingAcp = true;
                  try {
                    await bindAcpSession(s, { skipWarm: true });
                  } finally {
                    s._bindingAcp = false;
                  }
                  recoveryBlocks = buildMidTurnRecoveryBlocks(isSilent ? SILENT_ABORT_CONTINUE_PROMPT : (isTransient ? TRANSIENT_NETWORK_CONTINUE_PROMPT : STREAM_IDLE_CONTINUE_PROMPT));
                }
                await new Promise((resWait) => setTimeout(resWait, 350 * (idleTry + 1)));
              }
            }
          };
          const makeAbortErr = () => {
            const e = new Error('已中断');
            e.name = 'AbortError';
            return e;
          };
          try {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            let stepStartTools = Number(s.turnToolCount || 0);
            let stepStartTextLen = String(s._turnTextBuf || '').length;
            let stepStartThoughtLen = String(s._repetitionThoughtText || '').length;
            try {
              if (s._turnCancelMode) {
                const e = new Error('已中断');
                e.name = 'AbortError';
                throw e;
              }
              const desiredWireModel = activeProfile.toWireModel
                ? activeProfile.toWireModel(s.model, parseCustomModel)
                : s.model;
              if (!s.agent || !s.agent.alive || !s.sid) {
                emitTo(s, { t: 'phase', phase: (attempt === 0 && !midTurnStreamIdleRecovery) ? 'preparing' : 'retrying', detail: (attempt === 0 && !midTurnStreamIdleRecovery) ? undefined : '正在重建会话连接…', ts: Date.now() });
                s._bindingAcp = true;
                try {
                  await bindAcpSession(s, { skipWarm: attempt > 0 || midTurnStreamIdleRecovery || Boolean(s._skipWarmOnce) });
                } finally {
                  s._bindingAcp = false;
                }
              } else if (s.model && (
                s._appliedModel !== s.model
                || (desiredWireModel && s._appliedWireModel && s._appliedWireModel !== desiredWireModel)
                || (s.thought && s._appliedThought !== s.thought)
              )) {
                await applySessionModel(s, s.model, s.thought);
              }
              if (s._turnCancelMode) {
                const e = new Error('已中断');
                e.name = 'AbortError';
                throw e;
              }
              if (s._needsContextReplay) needReplayNow = true;
              // 轮前无损快照（Turn 2+）：对已有活跃上下文的内核会话执行 `session/fork` 并立即关闭空闲句柄，
              // 撤回本轮时直接 `session/load(forkSid)` 原样恢复 100% 完整上下文，不再销毁重建丢细节。
              if (
                attempt === 0
                && !midTurnStreamIdleRecovery
                && !s.isSubagent
                && !needReplayNow
                && !userEv.revertSnapshot
                && s.sid
                && s.agent?.alive
                && Array.isArray(s.events)
                && s.events.some((ev) => ev !== userEv && ev?.t === 'user' && !ev.hidden && !ev.isAutoResume)
              ) {
                try {
                  const forked = await s.agent.conn.agent.request(
                    'session/fork',
                    { sessionId: s.sid, cwd: s.agent.cwd || s.cwd, mcpServers: [] },
                    { timeout: 6000 },
                  );
                  const forkSid = String(forked?.sessionId || '').trim();
                  if (forkSid && forkSid !== s.sid) {
                    userEv.revertSnapshot = { sid: forkSid, harness: activeHarness, ts: Date.now() };
                    // 立即释放空闲快照句柄（已落盘，后续撤回时经 session/load 恢复），避免常驻内存占用
                    s.agent.conn.agent.request('session/close', { sessionId: forkSid }, { timeout: 4000 }).catch(() => {});
                    // 每个会话最多保留最近 10 轮快照引用，更早的清理元数据
                    const snapUsers = s.events.filter((ev) => ev?.t === 'user' && ev.revertSnapshot?.sid);
                    if (snapUsers.length > 10) {
                      for (const oldEv of snapUsers.slice(0, snapUsers.length - 10)) {
                        const oldSnapSid = oldEv.revertSnapshot?.sid;
                        const oldSnapHarness = oldEv.revertSnapshot?.harness;
                        delete oldEv.revertSnapshot;
                        getHarnessProfile(oldSnapHarness).deleteSnapshot?.({
                          agent: s.agent,
                          sid: oldSnapSid,
                          currentSid: s.sid,
                          purgeAgyConversation,
                        });
                      }
                    }
                    scheduleSaveSessions(s.id);
                  }
                } catch (forkErr) {
                  log('[turn:pre-fork-skip]', s.id, activeHarness, forkErr?.message || forkErr);
                }
              }
              captureKimiWireStart();
              const built = midTurnStreamIdleRecovery
                ? {
                    blocks: (s._needsContextReplay
                      ? buildMidTurnRecoveryBlocks(midTurnRecoveryPrompt)
                      : [{ type: 'text', text: midTurnRecoveryPrompt }]),
                    injectedNotes: false,
                    notesHash: s._lastNotesHash || '',
                  }
                : buildPromptBlocks(needReplayNow, needCustomBridgeNow && !needReplayNow);
              resetStepMetrics(performance.now(), { isContinuation: midTurnStreamIdleRecovery });
              stepStartTools = Number(s.turnToolCount || 0);
              stepStartTextLen = String(s._turnTextBuf || '').length;
              stepStartThoughtLen = String(s._repetitionThoughtText || '').length;
              emitTo(s, { t: 'phase', phase: 'waiting', ts: Date.now() });
              s._activeTurnPromptSent = true;
              lastPromptBlocks = built.blocks;
              r = await sendPromptRpc(built.blocks);
              if (hasWireStepTelemetry) collectKimiStepEvents();
              checkAndThrowSilentUpstreamAbort(r, stepStartTextLen);
              accumulatedAcpUsage = mergeTurnUsage(accumulatedAcpUsage, r?.usage);
              if (
                String(r?.stopReason || '') === 'max_tokens'
                && !s._turnCancelMode
                && !s._repetitionStopped
                && s.agent?.alive
                && s.sid
              ) {
                const madeToolOrTextProgress = (
                  Number(s.turnToolCount || 0) > stepStartTools
                  || (String(s._turnTextBuf || '').length - stepStartTextLen) >= 40
                );
                if (maxTokensContinuations > 0 && madeToolOrTextProgress) {
                  maxTokensContinuations = 0;
                }
                if (maxTokensContinuations < maxTokensConsecutiveLimit && totalMaxTokensContinuations < maxTotalMaxTokensContinuations) {
                  maxTokensContinuations += 1;
                  totalMaxTokensContinuations += 1;
                  if (!midTurnStreamIdleRecovery) {
                    if (built.injectedNotes) {
                      s._lastNotesSid = s.sid;
                      s._lastNotesHash = built.notesHash;
                      s._turnsSinceNotes = 0;
                    } else {
                      s._turnsSinceNotes = Number(s._turnsSinceNotes || 0) + 1;
                    }
                  }
                  s._needsContextReplay = false;
                  s._replayReason = null;
                  s._pruneReplayFallback = false;
                  s._needsCustomBridgeReplay = false;
                  s._customBridgeStartTurn = null;
                  midTurnStreamIdleRecovery = true;
                  midTurnRecoveryPrompt = MAX_TOKENS_CONTINUE_PROMPT;
                  attempt = Math.max(-1, attempt - 1);
                  flushAcpMetricStep(performance.now(), r?.usage || null);
                  log(
                    '[turn:max-tokens-continue]',
                    s.id,
                    `round=${maxTokensContinuations}/${maxTokensConsecutiveLimit}`,
                    `total=${totalMaxTokensContinuations}/${maxTotalMaxTokensContinuations}`,
                    `tools=${s.turnToolCount || 0}`,
                  );
                  emitTo(s, {
                    t: 'phase',
                    phase: 'retrying',
                    detail: `单步输出达到上限，正在自动续接 (${maxTokensContinuations}/${maxTokensConsecutiveLimit})…`,
                    ts: Date.now(),
                  });
                  emitSession(s, {
                    t: 'auto_continue',
                    reason: 'max_tokens',
                    round: maxTokensContinuations,
                    limit: maxTokensConsecutiveLimit,
                    total: totalMaxTokensContinuations,
                    totalLimit: maxTotalMaxTokensContinuations,
                    ts: Date.now(),
                  });
                  await new Promise((resWait) => setTimeout(resWait, 250));
                  continue;
                }
              }
              if (!midTurnStreamIdleRecovery) {
                if (built.injectedNotes) {
                  s._lastNotesSid = s.sid;
                  s._lastNotesHash = built.notesHash;
                  s._turnsSinceNotes = 0;
                } else {
                  s._turnsSinceNotes = Number(s._turnsSinceNotes || 0) + 1;
                }
              }
              s._needsContextReplay = false;
              s._replayReason = null;
              s._pruneReplayFallback = false;
              s._needsCustomBridgeReplay = false;
              s._customBridgeStartTurn = null;
              lastStartErr = null;
              break;
            } catch (e) {
              lastStartErr = e;
              const isStreamIdle = e?.code === 'STREAM_IDLE_TIMEOUT';
              const isSilentAbort = e?.code === 'SILENT_UPSTREAM_ABORT';
              const isTransientNetwork = !isStreamIdle && !isSilentAbort && isTransientPromptError(e);
              const isRecoverableMidTurnAbort = isStreamIdle || isSilentAbort || isTransientNetwork;
              const onlySilentBanner = Boolean(
                isSilentAbort
                && e?.silentAbortReason === 'swallowed_404'
                && stepStartTextLen === 0
                && !(s.turnToolCount > 0)
                && String(s._turnTextBuf || '').trim().length <= 360
              );
              // A transient network failure is safe to retry only before the model
              // produced content or ran a tool. Never duplicate side effects mid-turn.
              const noModelSideEffects = onlySilentBanner || (!(s.turnToolCount > 0) && !String(s._turnTextBuf || '').trim() && !s._acpStepHasStream);
              if (isRecoverableMidTurnAbort && !s._turnCancelMode) {
                const madeStepProgress = (
                  Number(s.turnToolCount || 0) > stepStartTools
                  || (!isSilentAbort && (String(s._turnTextBuf || '').length - stepStartTextLen) >= 12)
                  || (s.lastThoughtPerf > 0 && (String(s._repetitionThoughtText || '').length - stepStartThoughtLen) >= 24)
                );
                if (streamIdleRecoveries > 0 && madeStepProgress) {
                  log('[turn:stream-idle-reset]', s.id, `prev=${streamIdleRecoveries}`, `tools=${s.turnToolCount || 0}`);
                  streamIdleRecoveries = 0;
                }
              }
              const effectiveRecoveryCap = isTransientNetwork ? Math.min(2, maxStreamIdleRecoveries) : maxStreamIdleRecoveries;
              if (isRecoverableMidTurnAbort && !s._turnCancelMode && streamIdleRecoveries < effectiveRecoveryCap && totalStreamIdleRecoveries < maxTotalStreamIdleRecoveries) {
                streamIdleRecoveries += 1;
                totalStreamIdleRecoveries += 1;
                // 指数退避：代理切节点/重启后立刻重连大概率再撞墙，逐级拉长等待窗口
                const idleBackoffMs = Math.min(8000, 350 * (2 ** (streamIdleRecoveries - 1)));
                attempt = Math.max(-1, attempt - 1);
                const canContinueSameSid = isTransientNetwork
                  ? Boolean(s.agent?.alive && s.sid && !isRecoverableStartError(e))
                  : Boolean(e.canContinueSameSid);
                const idleSec = Math.max(1, Math.round((e.idleMs || CFG.streamIdleTimeoutMs || 90000) / 1000));
                const recoverDetail = isSilentAbort
                  ? `${e.recoveryDetail || '上游异常中断，自动重连续跑'} (${streamIdleRecoveries}/${maxStreamIdleRecoveries})`
                  : (isTransientNetwork
                    ? `上游网络波动断连，自动重连续跑 (${streamIdleRecoveries}/${maxStreamIdleRecoveries})`
                    : `${idleSec} 秒无输出，自动重连 (${streamIdleRecoveries}/${maxStreamIdleRecoveries})`);
                log(
                  isSilentAbort ? '[turn:silent-abort-recover]' : (isTransientNetwork ? '[turn:net-recover]' : '[turn:stream-idle-recover]'),
                  s.id,
                  `recovery=${streamIdleRecoveries}/${maxStreamIdleRecoveries}`,
                  `midTurn=${!noModelSideEffects}`,
                  `sameSid=${canContinueSameSid}`,
                  isSilentAbort ? `reason=${e.silentAbortReason}` : (isTransientNetwork ? String(e?.message || '').slice(0, 120) : ''),
                );
                emitTo(s, { t: 'phase', phase: 'retrying', detail: recoverDetail, ts: Date.now() });
                await syncAgyTokenStores().catch(() => {});

                if (noModelSideEffects) {
                  if (onlySilentBanner) {
                    s._turnTextBuf = '';
                    s._turnTextAfterLastTool = '';
                  }
                  if (isTransientNetwork && canContinueSameSid && streamIdleRecoveries < 2) {
                    await new Promise((resWait) => setTimeout(resWait, idleBackoffMs));
                    continue;
                  }
                  if (s.agent && s.sid) {
                    try { s.agent.updateSink?.delete(s.sid); } catch { /* ignore */ }
                    s.agent.conn?.agent?.request('session/close', { sessionId: s.sid }, { timeout: 2500 }).catch(() => {});
                  }
                  s.sid = null;
                  s._appliedModel = null;
                  s._appliedWireModel = null;
                  s._appliedThought = null;
                  s._skipWarmOnce = true;
                  needReplayNow = Boolean(s.events.length > 1 || initialNeedsReplay || s._needsContextReplay);
                  if (!canContinueSameSid && ((!isSilentAbort && !isTransientNetwork) || streamIdleRecoveries >= 2)) {
                    if (!hasOtherBusySessionInCwd()) restartAgentForCwd(s.cwd, activeHarness);
                    s.agent = null;
                  }
                  await new Promise((resWait) => setTimeout(resWait, idleBackoffMs));
                  continue;
                }

                midTurnStreamIdleRecovery = true;
                midTurnRecoveryPrompt = isSilentAbort
                  ? SILENT_ABORT_CONTINUE_PROMPT
                  : (isTransientNetwork ? TRANSIENT_NETWORK_CONTINUE_PROMPT : STREAM_IDLE_CONTINUE_PROMPT);
                // 连续 2 次重连仍无任何实质进展（madeStepProgress 会清零计数）时，判定底层会话已死锁：
                // 强制丢弃旧 sid 并新建会话回放断点，不再 session/load 回卡死会话上空耗剩余重试次数。
                const forceFreshSid = streamIdleRecoveries >= 2;
                if (forceFreshSid) {
                  log('[turn:stream-idle-force-new-sid]', s.id, `recoveries=${streamIdleRecoveries}`, `oldSid=${s.sid || ''}`);
                }
                if (canContinueSameSid && !forceFreshSid && s.agent?.alive && s.sid) {
                  s._needsContextReplay = false;
                  await new Promise((resWait) => setTimeout(resWait, idleBackoffMs));
                  continue;
                }
                if (forceFreshSid || (!canContinueSameSid && !e.stuckSid)) {
                  s._needsContextReplay = true;
                }
                s.sid = forceFreshSid ? null : (e.stuckSid || null);
                s._appliedModel = null;
                s._appliedThought = null;
                s._skipWarmOnce = true;
                if (forceFreshSid || (!isSilentAbort && !isTransientNetwork) || streamIdleRecoveries >= 2) {
                  if (!hasOtherBusySessionInCwd()) restartAgentForCwd(s.cwd, activeHarness);
                  s.agent = null;
                }
                await new Promise((resWait) => setTimeout(resWait, idleBackoffMs));
                continue;
              }
              const safeTransientRetry = noModelSideEffects && isTransientPromptError(e);
              if (s._turnCancelMode || attempt >= 2 || (!isRecoverableStartError(e) && !safeTransientRetry)) {
                if (needReplayNow || initialNeedsReplay || !noModelSideEffects) s._needsContextReplay = true;
                throw e;
              }
              log('[turn:recover]', s.id, `attempt=${attempt + 1}`, e?.message || e);
              emitTo(s, { t: 'phase', phase: 'retrying', detail: '正在重新建立会话连接…', ts: Date.now() });
              await syncAgyTokenStores().catch(() => {});
              if (s.agent && s.sid) {
                try { s.agent.updateSink?.delete(s.sid); } catch { /* ignore */ }
                s.agent.conn?.agent?.request('session/close', { sessionId: s.sid }, { timeout: 2500 }).catch(() => {});
              }
              s.sid = null;
              s._appliedModel = null;
              s._appliedThought = null;
              s._skipWarmOnce = true;
              needReplayNow = Boolean(s.events.length > 1 || initialNeedsReplay || s._needsContextReplay);
              const cwdKey = path.resolve(s.cwd);
              if (!hasOtherBusySessionInCwd()) {
                restartAgentForCwd(s.cwd, activeHarness);
                s.agent = null;
                await new Promise((resWait) => setTimeout(resWait, 250 * (attempt + 1)));
              } else {
                if (s.agent) {
                  s.agent.warmSession = null;
                  s.agent.warmCreatedAt = 0;
                }
                await new Promise((resWait) => setTimeout(resWait, 450 * (attempt + 1)));
                if (attempt >= 1) {
                  try {
                    const freshAgent = await createAgent(cwdKey, activeHarness);
                    s._bindingAcp = true;
                    try {
                      await bindAcpSession(s, { skipWarm: true, dedicatedAgent: freshAgent });
                    } finally {
                      s._bindingAcp = false;
                    }
                  } catch { /* fall through to normal bind on next attempt */ }
                }
              }
            }
          }
          if (lastStartErr) throw lastStartErr;
          // Kimi kernel owns background-task completion notifications itself: when a detached bash task finishes
          // (or another kernel-driven prompt starts), it ends the current prompt turn and immediately starts a fresh
          // turn (`origin.kind === 'task'`). Hold `s.busy = true` until the kernel has no open prompt and no running
          // background command left so the UI never renders duration/diff cards mid-work.
          // 注意：此处只等待 Kimi 原生生命周期（prompts/turns/tasks/compaction），绝不抢等网关托管的 `subagent_run` 子代理，
          // 网关子代理交由下方的 `wait-subagents` 循环统一等待并把完整结果喂回主模型。
          const waitForKimiNativeLifecycle = async () => {
            if (!activeProfile.ownsBackgroundTurns || !activeProfile.wire?.waitLifecycle || !kimiLifecycleCursor || s._turnCancelMode) {
              return;
            }
            const res = await activeProfile.wire.waitLifecycle({
              dataDir: DATA_DIR,
              cursor: kimiLifecycleCursor,
              maxWaitMs: Math.min(1800000, Math.max(60000, Number(CFG.promptTimeoutMs || 1800000))),
              hadTools: Boolean(s.turnToolCount > 0),
              isCancelled: () => Boolean(s._turnCancelMode),
              isCompacting: () => isSessionCompactingState(s),
              hasActiveTools: () => Boolean(s.activeTools && s.activeTools.size > 0),
              hasSubstantialFinalText: () => String(s._turnTextAfterLastTool || '').trim().length >= 40,
              bindStreamActivity: (onActivity) => {
                const prevUnsolicitedCb = s._onUnsolicitedTurnActivity;
                s._onUnsolicitedTurnActivity = () => {
                  onActivity();
                  if (typeof prevUnsolicitedCb === 'function') prevUnsolicitedCb();
                };
                return () => { s._onUnsolicitedTurnActivity = prevUnsolicitedCb || null; };
              },
              onProgress: ({ delta }) => {
                for (const id of delta.terminatedTaskIds) {
                  if (s.bgTasks instanceof Map && s.bgTasks.get(id)?.kind === 'command') s.bgTasks.delete(id);
                }
                try { collectKimiStepEvents(); } catch (e) { log('[kimi-wire:lifecycle]', e?.message || e); }
                try { settleKimiWireUsage(); } catch (e) { log('[kimi-wire:settle]', e?.message || e); }
              },
              onWaitDetail: (detail, { pendingPromptIds, activeTurnIds, runningTaskIds }) => {
                log('[turn:kimi-lifecycle-wait]', s.id, detail, `prompts=${pendingPromptIds.size}`, `turns=${activeTurnIds.size}`, `tasks=${runningTaskIds.size}`);
                emitTo(s, { t: 'phase', phase: 'waiting', detail, ts: Date.now() });
                notifySessionsListChanged();
              },
              onStaleBreak: ({ pendingPromptIds, activeTurnIds, runningTaskIds, idleMs }) => {
                log('[turn:kimi-lifecycle-stale-break]', s.id, `prompts=${pendingPromptIds.size}`, `turns=${activeTurnIds.size}`, `tasks=${runningTaskIds.size}`, `idleMs=${idleMs}`);
                s._staleBgBreak = true;
              },
              getSleepAbort: () => {
                const ac = s._turnBgWaitAbort || new AbortController();
                s._turnBgWaitAbort = ac;
                return ac;
              },
              cleanupSleepAbort: () => {
                if (s._turnBgWaitAbort) {
                  try { s._turnBgWaitAbort.abort(); } catch { /* ignore */ }
                  s._turnBgWaitAbort = null;
                }
              },
            });
            if (!s._turnCancelMode) {
              if (s.activeTools) s.activeTools.clear();
              if (s.bgTasks instanceof Map) {
                for (const [tid, task] of [...s.bgTasks.entries()]) {
                  if (task?.kind === 'command' && !res.runningTaskIds.has(String(tid))) {
                    s.bgTasks.delete(tid);
                  }
                }
              }
            }
            if (res.runningTaskIds.size === 0 && !(s.bgTasks instanceof Map && s.bgTasks.size > 0)) {
              s._turnPendingNativeBg = false;
            }
            try { collectKimiStepEvents(); } catch (e) { log('[kimi-wire:lifecycle-end]', e?.message || e); }
            try { settleKimiWireUsage(); } catch (e) { log('[kimi-wire:settle-end]', e?.message || e); }
            if (s._turnCancelMode) {
              throw makeAbortErr();
            }
            if (res.waited) log('[turn:kimi-lifecycle-done]', s.id);
          };
          await waitForKimiNativeLifecycle();

          // Guard against ACP yielding early on one-shot `schedule` / background command wait with empty reply.
          // Without this guard, `session/prompt` resolves with `end_turn` immediately and prematurely drains `s.queue`!
          let bgContinuations = 0;
          while (shouldContinueTurnForBgWait(s, r) && bgContinuations < 6) {
            if (activeProfile.ownsBackgroundTurns) {
              handedOffToKernel = true;
              return;
            }
            bgContinuations += 1;
            const schedSec = Number(s._turnPendingSchedule?.durationSec || 0);
            const waitMs = schedSec > 0
              ? Math.min(Math.max(schedSec, 4), 18) * 1000
              : 5000;
            log('[turn:bg-wait]', s.id, `round=${bgContinuations}`, `waitMs=${waitMs}`, s._turnPendingSchedule?.timerCondition || 'bg-task');
            emitTo(s, { t: 'phase', phase: 'waiting', detail: '等待后台任务完成后继续…', ts: Date.now() });
            const waited = await waitForBgTurnWindow(s, waitMs);
            if (waited.aborted || s._turnCancelMode) {
              throw makeAbortErr();
            }
            if (waited.sawActivity && String(s._turnTextAfterLastTool || '').trim().length >= 24) {
              s._turnPendingSchedule = null;
              s._turnPendingNativeBg = false;
              break;
            }
            s._turnPendingSchedule = null;
            s._turnPendingNativeBg = false;
            s._turnTextAfterLastTool = '';
            emitTo(s, { t: 'phase', phase: 'waiting', detail: '正在核实后台任务结果…', ts: Date.now() });
            const contText = '[系统自动续接：之前等待的后台任务/定时检查窗口已到，请使用 manage_task 等工具核实结果并继续完成当前回合，完成后给出完整汇报；请勿仅调用 schedule 空回复提前结束回合。]';
            await sendContinuationWithRecovery(contText);
          }
          if (shouldContinueTurnForBgWait(s, r)) {
            turnEndedIncomplete = true;
          }
          // 硬性规定：只要还有运行中的后台子代理且用户未主动停止，绝不允许主模型提前交卷；
          // 自动等所有子代理全部结束后，把结果喂回同一会话让主模型整合收尾。
          let subagentWaitGuardRounds = 0;
          while (
            !s.isSubagent
            && !s._turnCancelMode
            && !s._repetitionStopped
            && typeof waitAllRunningSubagents === 'function'
            && (
              countRunningSubagents(s) > 0
              || (s._pendingHandoffSubagentIds?.size || 0) > 0
            )
            && subagentWaitGuardRounds < 64
          ) {
            subagentWaitGuardRounds += 1;
            const runningCnt = Math.max(
              countRunningSubagents(s),
              s._pendingHandoffSubagentIds?.size || 0,
            );
            log('[turn:wait-subagents]', s.id, `round=${subagentWaitGuardRounds}`, `running=${runningCnt}`);
            emitTo(s, {
              t: 'phase',
              phase: 'waiting',
              detail: `等待 ${runningCnt} 个后台子代理完成后汇总…`,
              ts: Date.now(),
            });
            const waitAc = new AbortController();
            s._turnBgWaitAbort = waitAc;
            let waited;
            try {
              waited = await waitAllRunningSubagents(s, { signal: waitAc.signal });
            } finally {
              if (s._turnBgWaitAbort === waitAc) s._turnBgWaitAbort = null;
            }
            if (waited.aborted || s._turnCancelMode) {
              throw makeAbortErr();
            }
            if (!waited.completed.length) break;
            s._turnTextAfterLastTool = '';
            emitTo(s, { t: 'phase', phase: 'waiting', detail: '后台子代理已全部完工，正在汇总结果…', ts: Date.now() });
            const followText = typeof formatCompletedSubagentsForModel === 'function'
              ? formatCompletedSubagentsForModel(waited.completed, { readToolName: activeProfile.readToolName || 'read_file' })
              : '[系统硬性规则] 后台子代理已全部完成，请结合结果汇总后再结束本轮。';
            await sendContinuationWithRecovery(followText);
            await waitForKimiNativeLifecycle();
          }
          flushAcpMetricStep(performance.now(), r?.usage || null);
          settleKimiWireUsage();
          if (accumulatedAcpUsage) {
            r = { ...(r || {}), usage: accumulatedAcpUsage };
          }
          } catch (acpErr) {
            // 无论中途取消、超时还是异常中断，先结算 Kimi 已消耗的增量再写入 partialUsage
            try { settleKimiWireUsage(); } catch (e) { log('[kimi-wire:abort-settle]', e?.message || e); }
            if (accumulatedAcpUsage && acpErr && typeof acpErr === 'object' && !acpErr.partialUsage) {
              acpErr.partialUsage = accumulatedAcpUsage;
            }
            throw acpErr;
          }
        }

        if (s._turnCancelMode === 'revert') return;

        stopReason = s._turnCancelMode === 'repetition'
          ? 'repetition'
          : (r?.stopReason || 'end_turn');
        if (stopReason === 'repetition') {
          emitSession(s, {
            t: 'error',
            message: '检测到模型连续重复输出死循环，已自动安全中止本轮（可点继续或分段生成）。',
          });
        } else if (stopReason === 'max_tokens') {
          emitSession(s, {
            t: 'notice',
            kind: 'warn',
            message: '单步输出连续达到模型上限（max_tokens）已暂停，请发送「继续」分步完成剩余任务。',
            ts: Date.now(),
          });
        }
        usage = r?.usage || null;
        applyCompletedTurnUsage(s, { usage });

        finalizeSessionStepsOnCleanDone(s, stopReason, turnEndedIncomplete);
        const doneAt = Date.now();
        if (s._activeThoughtStartPerf) {
          const endP = s._activeThoughtLastPerf || s._activeThoughtStartPerf;
          const tailThoughtMs = Math.max(0, Math.round(endP - s._activeThoughtStartPerf));
          s._turnThoughtMs = Number(s._turnThoughtMs || 0) + tailThoughtMs;
          const lastEv = Array.isArray(s.events) ? s.events[s.events.length - 1] : null;
          if (lastEv && lastEv.t === 'thought' && !lastEv.durationMs) lastEv.durationMs = tailThoughtMs;
          s._activeThoughtStartPerf = 0;
          s._activeThoughtLastPerf = 0;
        }
        const thoughtMs = s._turnThoughtMs > 0
          ? Math.round(s._turnThoughtMs)
          : ((s.firstThoughtPerf && s.lastThoughtPerf && s.lastThoughtPerf > s.firstThoughtPerf)
              ? Math.round(s.lastThoughtPerf - s.firstThoughtPerf)
              : null);
        // TTFT = 本轮各模型步首 token 响应的均值（与实时统计一致，首步值另存 firstStepTtftMs）；速度 = 可测 tokens ÷ 可测解码时长。
        const meta = buildDshTurnMeta(s, usage, {
          turnOutputTokens: reportedGenerationTokens(usage),
          prepMs: s.prepMs || 0,
          thoughtMs,
        });
        recordFinalTurnLedger(doneAt, usage);
        const checkpointScannedWorkspace = s._turnCancelMode !== 'revert'
          ? await finalizeTurnCheckpointNow()
          : false;
        // 仅当本轮未执行匿名 Shell/无路径写操作（不会有 gitignored 漏计）时，才发 exact:true 的 0 改动结论
        const emptyExactStats = (!checkpointSummary && checkpointFinalized && checkpointIsGit && !checkpointScannedWorkspace)
          ? { exact: true, isGit: true, scope: 'workspace', baseDir: checkpointBaseDir, totalFiles: 0, totalAdded: 0, totalRemoved: 0, files: [] }
          : null;
        if (s._turnCancelMode !== 'steer') {
          emitSession(s, {
            t: 'done',
            ts: doneAt,
            model: s.model,
            stopReason,
            usage,
            meta,
            ...(checkpointSummary ? { checkpoint: checkpointSummary } : {}),
            ...(emptyExactStats ? { fileStats: emptyExactStats } : {}),
          });
        }
      } catch (e) {
        if (!s._turnCancelMode && isTurnAlreadyInProgressError(e)) {
          handedOffToKernel = true;
          let steeredIn = false;
          if (
            s.sid
            && s.agent?.alive
            && s.agent.steeringSupported
            && getHarnessProfile(s.agent.harness).supportsNativeSteer
            && Array.isArray(lastPromptBlocks)
            && lastPromptBlocks.length
          ) {
            try {
              const steerRes = await s.agent.conn.agent.request('_session/steering', {
                sessionId: s.sid,
                prompt: lastPromptBlocks,
              }, { timeout: 15000 });
              steeredIn = steerRes?.outcome === 'injected';
              if (steeredIn) userEv.nativeSteer = true;
            } catch (steerErr) {
              log('[turn:collide-steer-err]', s.id, steerErr?.message || steerErr);
            }
          }
          log(steeredIn ? '[turn:collide-steered]' : '[turn:yield-to-kernel]', s.id, steeredIn
            ? 'kernel already has an active turn; injected prompt via native steering'
            : 'kernel already has an active turn; yielding to live session updates');
          return;
        }
        errCaught = e;
        if (s._turnCancelMode !== 'revert') {
          log('[prompt:err]', e && e.stack ? e.stack : e.message);
          const isRepetition = s._turnCancelMode === 'repetition';
          const isCancel = !isRepetition && (e.name === 'AbortError' || s._turnCancelMode === 'steer' || s._turnCancelMode === 'user' || s._turnCancelMode === 'pause');
          stopReason = isRepetition ? 'repetition' : (isCancel ? 'cancelled' : 'error');
          const errScannedWorkspace = await finalizeTurnCheckpointNow();
          const emptyExactStats = (!checkpointSummary && checkpointFinalized && checkpointIsGit && !errScannedWorkspace)
            ? { exact: true, isGit: true, scope: 'workspace', baseDir: checkpointBaseDir, totalFiles: 0, totalAdded: 0, totalRemoved: 0, files: [] }
            : null;
          const partialUsage = e?.partialUsage || s._acpLiveTurnUsage || null;
          let partialMeta = null;
          if (partialUsage) {
            const errAt = Date.now();
            if (!s.usageTotals) s.usageTotals = { inputTokens: 0, outputTokens: 0 };
            s.usageTotals.inputTokens += reportedInputTokens(partialUsage);
            s.usageTotals.outputTokens += reportedGenerationTokens(partialUsage);
            recordFinalTurnLedger(errAt, partialUsage);
            partialMeta = buildDshTurnMeta(s, partialUsage, {
              turnOutputTokens: reportedGenerationTokens(partialUsage),
              prepMs: s.prepMs || 0,
            });
          }
          if (!isCancel) {
            emitSession(s, {
              t: 'error',
              message: isRepetition
                ? '检测到模型连续重复输出死循环，已自动安全中止本轮（可点继续或分段生成）。'
                : humanizeAgyInternalModelError(e.message),
            });
          }
          // 用户主动停止是正常控制操作，不再额外发送一条错误通知。
          if (s._turnCancelMode !== 'steer') {
            emitSession(s, {
              t: 'done',
              ts: Date.now(),
              model: s.model,
              stopReason,
              usage: partialUsage,
              meta: partialMeta,
              ...(checkpointSummary ? { checkpoint: checkpointSummary } : {}),
              ...(emptyExactStats ? { fileStats: emptyExactStats } : {}),
            });
          }
        }
      } finally {
        if (s._activeTurnUserMsgId === userEv.msgId) {
          s._activeTurnUserMsgId = '';
          s._activeTurnPromptSent = false;
        }
        clearInterval(quotaRefreshTimer);
        clearInterval(reportNudgeTimer);
        s._turnReportClockAt = 0;
        finalizeTurnCleanupAndQueue(s, { stopReason, usage, errCaught, turnEndedIncomplete, handedOffToKernel, turnToken: myTurnToken });
      }
    })();

    s._activeTurnPromise = p;
    return p;
  }

  /** Auto-resume any non-archived sessions whose active turn was interrupted by server shutdown/restart. */
  function resumeInterruptedSessionsOnBoot() {
    if (settings.autoResumeOnRestart === false) return 0;
    const candidates = [];
    for (const s of panelSessions.values()) {
      if (!s || s.isSubagent || s.archived) continue;
      if (s.interruptedTurn || s._hasInterruptedTurn) candidates.push(s);
    }
    if (!candidates.length) return 0;
    let resumed = 0;
    for (const s of candidates) {
      ensureSessionLoaded(s);
      const info = s.interruptedTurn;
      if (!info) {
        s._hasInterruptedTurn = false;
        scheduleSaveSessions(s.id);
        continue;
      }
      if (info.startedAt && (Date.now() - Number(info.startedAt) > AUTO_RESUME_EXPIRE_MS)) {
        s.interruptedTurn = null;
        s._hasInterruptedTurn = false;
        s._interruptedTurnConsumed = true;
        scheduleSaveSessions(s.id);
        emitSession(s, {
          t: 'notice',
          kind: 'info',
          message: '上一轮被中断已超过 12 小时，已跳过自动续跑；如需继续请直接发送「继续」。',
          ts: Date.now(),
        });
        continue;
      }
      if (s.busy || isSessionTurnActive(s)) continue;
      s.interruptedTurn = null;
      s._hasInterruptedTurn = false;
      s._interruptedTurnConsumed = true;
      scheduleSaveSessions(s.id);

      if (info.goalWasRunning && s.goal && s.goal.status === 'paused') {
        s.goal.status = 'running';
        s.goal.lastReason = '服务重启后已自动继续目标推进';
        s.goal.updatedAt = Date.now();
        emitTo(s, { t: 'goal', goal: s.goal });
      }
      emitSession(s, {
        t: 'notice',
        kind: 'info',
        message: '检测到服务重启中断了上一轮任务，已自动恢复上下文并继续执行。',
        ts: Date.now(),
      });
      const snippet = String(info.text || '').trim();
      const resumePrompt = snippet
        ? `[系统提示：服务刚发生重启，中断了你上一轮正在执行的任务（原任务摘要：「${snippet.slice(0, 300)}」）。请结合历史上下文与已有执行记录，直接从断点处继续完成，不要重复已经完成的步骤或重新询问已确认的内容。]`
        : '[系统提示：服务刚发生重启，中断了你上一轮正在执行的任务。请结合历史上下文直接从断点处继续完成未竟工作。]';
      const delay = resumed * 450;
      resumed += 1;
      setTimeout(() => {
        if (!panelSessions.has(s.id) || s.busy || isSessionTurnActive(s)) return;
        launchSessionTurn(s, { text: resumePrompt, _isAutoResume: true }).catch((e) => {
          log('[boot:auto-resume]', s.id, e.message);
        });
      }, delay);
    }
    if (resumed > 0) log('[boot] auto-resuming', resumed, 'interrupted session(s)');
    return resumed;
  }

  return {
    abortActiveTurn,
    isSessionTaskBusy,
    maybeDrainSessionQueue,
    steerSessionTurn,
    buildGoalStartPrompt,
    buildGoalContinuePrompt,
    buildNativeGoalPrompt,
    updateGoalAfterTurn,
    launchSessionTurn,
    resumeInterruptedSessionsOnBoot,
    sendProgressReportNudge,
  };
}
