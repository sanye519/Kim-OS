'use strict';

/**
 * 业务层跨包全局桥接（Feature Global Bridge）：
 * 统一集中管理会话调度、历史分页、输入框编辑器、附件管线、对话渲染与工具交互对外的跨包接口，
 * 让内部模块全部保持纯粹 ESM export，跨包边界集中可审计且受构建期静态校验保护。
 */

import { getSessionsList, setSessionsList } from '../shared/stores.js';

import {
  restoreSidebarScroll, restoreWorkspaceSnapshot, normWsKey, folderBaseName,
  getWorkspaceDisplayName, fmtRelTime, archivedWorkspaceKeySet, renderSessions,
} from '../features/sidebar.jsx';

import {
  DEFAULT_RECENT_TURNS, prependHistoryBatch, touchHistoryInteraction,
  clearHistoryAutoCollapseTimer, collapseToRecentTwoTurns,
} from '../features/history-window.js';

import {
  isLocalStopHeld, localStopHeldState, markLocalTurnStopped, refreshSessions, connectSessionsStream,
  isSessionWorking, syncSendReady, setStatus, syncSidebarSessionStatus, setBusy, createBackendSession,
  newSession, reset, hasRunningBgSubagents, syncActiveSessionSnapshot, connectStream, openSession,
  getPinnedSessions, switchPinnedSession,
} from '../features/session-controller.js';

import {
  getAttSeq, setAttSeq, nextAttId, fmtFileBytes, estBase64Bytes, pillTokenText, isSentinelBr,
  syncEditorTrailingSentinel, ensureEditorCaretVisible, syncEditorHeightAndScroll,
  serializeEditorValue, cleanupEmptyEditor, getSelectionRangeIn, getSavedSelectionRangeIn,
  measureEditorPointOffset, resolveEditorCharOffset, recordEditorSnap, performEditorUndo,
  initComposerEditor, insertNodesInEditor, handleAtomicPillDelete,
  syncPendingImageOrdinals, insertSubagentMentionPill,
} from '../engine/composer-editor.js';

import {
  resolvePillMediaContext, resolvePillFileContext,
  renderAttChips, isImageLikeFile, readFileAsDataUrl, compressComposerImageData,
  attachImageDataToComposer, attachImageFile, attachAnyFile,
  attachServerClipboardItem, fetchWindowsClipboardFiles,
  copyComposerRichContent, applyComposerCutSelection,
  handleComposerSelectionCopy, handleComposerSelectionCut,
  hasInlineComposerImages, pasteInlineImagesFromHtml,
} from '../features/composer-attachments.jsx';

import {
  appendToThreadHost, keepLiveStatusAtBottom, setLiveStatusPhase, clearLiveStatus,
  resetCompactLiveStatus, finishLiveStatusIdle, startLiveStatus,
  send, sendReviewRejection,
} from '../features/composer.jsx';

import {
  getAiFrame, setAiFrame, makeAttachmentPill, renderRichUserText, fileBadgeInfo, makeUserTurn,
  cancelActiveThoughtTimer, breakAi, fmtThinkDur, setThinkingBlockOpen, createThinkingBlock,
  finishThoughtPhase, renderAi, onEvent,
} from '../features/turn-render.jsx';

import {
  setNotifyCardOpen, setTurnSummaryTab, renderTurnSummaryCard, applyFoldingAtDone,
} from '../features/turn-summary.jsx';

import {
  toolKindIcon, splitKimiPath, countDiffStats, paintToolLead, populateToolBody,
  renderTool, updateTool, renderPlan, updatePermCard, renderPerm,
} from '../features/tools-render.jsx';

import {
  askQueue, askUiDrafts, askBatchAnswers, askBatchProgress,
  getActiveAskCtrl, setActiveAskCtrl, askGroupKey, currentAwaitingKindFromUi,
  clearAskDock, reconcileAskDock, renderPlanApprovalEvent, handlePlanApprovalUpdate,
  renderActiveAskDock, handleAskAnsweredUpdate, renderAsk,
} from '../features/tools-ask.jsx';

import {
  buildMetaMetricBadge, clearLiveTurnMetric, beginLiveTurnMetric, recordLiveStreamSample,
  recordLiveStepMeta, renderStatsLine, renderStepMeta, attachMeta, finish,
} from '../features/turn-metrics.js';

if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'lastSessions', {
    get: () => getSessionsList(),
    set: (v) => { setSessionsList(v); },
    configurable: true,
  });
  Object.defineProperty(window, 'attSeq', { get: getAttSeq, set: setAttSeq, configurable: true });
  Object.defineProperty(window, 'aiFrame', { get: getAiFrame, set: setAiFrame, configurable: true });
  Object.defineProperty(window, 'activeAskCtrl', { get: getActiveAskCtrl, set: setActiveAskCtrl, configurable: true });

  Object.assign(window, {
    // Sidebar, history & session controller
    DEFAULT_RECENT_TURNS, restoreSidebarScroll, restoreWorkspaceSnapshot, normWsKey, folderBaseName,
    getWorkspaceDisplayName, fmtRelTime, archivedWorkspaceKeySet, renderSessions,
    prependHistoryBatch, touchHistoryInteraction, clearHistoryAutoCollapseTimer, collapseToRecentTwoTurns,
    isLocalStopHeld, localStopHeldState, markLocalTurnStopped, refreshSessions, connectSessionsStream,
    isSessionWorking, syncSendReady, setStatus, syncSidebarSessionStatus, setBusy, createBackendSession,
    newSession, reset, hasRunningBgSubagents, syncActiveSessionSnapshot, connectStream, openSession,
    getPinnedSessions, switchPinnedSession,
    // Composer editor, attachments & send
    nextAttId, fmtFileBytes, estBase64Bytes, pillTokenText, isSentinelBr,
    syncEditorTrailingSentinel, ensureEditorCaretVisible, syncEditorHeightAndScroll,
    serializeEditorValue, cleanupEmptyEditor, getSelectionRangeIn, getSavedSelectionRangeIn,
    measureEditorPointOffset, resolveEditorCharOffset, recordEditorSnap, performEditorUndo,
    initComposerEditor, insertNodesInEditor, handleAtomicPillDelete,
    syncPendingImageOrdinals, insertSubagentMentionPill, resolvePillMediaContext, resolvePillFileContext,
    renderAttChips, isImageLikeFile, readFileAsDataUrl, compressComposerImageData,
    attachImageDataToComposer, attachImageFile, attachAnyFile, attachServerClipboardItem,
    fetchWindowsClipboardFiles, copyComposerRichContent, applyComposerCutSelection,
    handleComposerSelectionCopy, handleComposerSelectionCut,
    hasInlineComposerImages, pasteInlineImagesFromHtml,
    appendToThreadHost, keepLiveStatusAtBottom, setLiveStatusPhase,
    clearLiveStatus, resetCompactLiveStatus, finishLiveStatusIdle, startLiveStatus,
    send, sendReviewRejection,
    // Turn rendering & summary folding
    makeAttachmentPill, renderRichUserText, fileBadgeInfo, makeUserTurn,
    cancelActiveThoughtTimer, breakAi, fmtThinkDur, setThinkingBlockOpen, createThinkingBlock,
    finishThoughtPhase, renderAi, setNotifyCardOpen, setTurnSummaryTab, renderTurnSummaryCard,
    applyFoldingAtDone, onEvent,
    // Tools, interactive askDock & turn metrics
    askQueue, askUiDrafts, askBatchAnswers, askBatchProgress,
    toolKindIcon, splitKimiPath, countDiffStats, paintToolLead, populateToolBody,
    renderTool, updateTool, renderPlan, updatePermCard, renderPerm,
    askGroupKey, currentAwaitingKindFromUi, clearAskDock, reconcileAskDock,
    renderPlanApprovalEvent, handlePlanApprovalUpdate, renderActiveAskDock,
    handleAskAnsweredUpdate, renderAsk,
    buildMetaMetricBadge, clearLiveTurnMetric, beginLiveTurnMetric, recordLiveStreamSample,
    recordLiveStepMeta, renderStatsLine, renderStepMeta, attachMeta, finish,
  });
}
