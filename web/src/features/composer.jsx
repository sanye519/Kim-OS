import { $, el, S, toast, api, threadHost, scrollBottom, showThread } from '../engine/core.js';
import { UI } from '../engine/prefs-layout.js';
import {
  estBase64Bytes, nextAttId, syncEditorTrailingSentinel, syncEditorHeightAndScroll,
} from '../engine/composer-editor.js';
import { renderAttChips } from './composer-attachments.jsx';
import { makeUserTurn } from './turn-render.jsx';
import {
  setBusy, setStatus, syncSendReady, syncSidebarSessionStatus,
  createBackendSession, refreshSessions, syncActiveSessionSnapshot, isSessionWorking,
} from './session-controller.js';
import { beginLiveTurnMetric, clearLiveTurnMetric } from './turn-metrics.js';



function appendToThreadHost(node) {
  const host = threadHost();
  if (!host || !node) return;
  if (!S._replayHost && host === $('thread') && liveStatusEl && liveStatusEl.parentElement === host) {
    host.insertBefore(node, liveStatusEl);
  } else {
    host.appendChild(node);
  }
}

function keepLiveStatusAtBottom() {
  if (!liveStatusEl) return;
  const thread = $('thread');
  if (!thread) return;
  if (liveStatusEl.parentElement !== thread || thread.lastElementChild !== liveStatusEl) {
    thread.appendChild(liveStatusEl);
  }
}

function createLiveStatusEl(idle) {
  const box = el('div', 'working-indicator' + (idle ? ' idle' : ''));
  box.id = 'liveTurnStatus';
  const face = el('div', 'wi-face');
  face.setAttribute('aria-hidden', 'true');
  const eyes = el('div', 'wi-eyes');
  eyes.appendChild(el('span', 'wi-eye'));
  eyes.appendChild(el('span', 'wi-eye'));
  face.appendChild(eyes);
  box.appendChild(face);
  box.appendChild(el('span', 'working-indicator-label', idle ? '' : '工作中…'));
  return box;
}

function formatLiveStatusText() {
  const phase = String(liveStatusState?.phase || 'waiting').toLowerCase();
  const detail = String(liveStatusState?.detail || '').trim();
  if (phase === 'retrying' || phase === 'retry') {
    return detail || '网络波动，正在自动重试…';
  }
  if (phase === 'reconnecting' || phase === 'reconnect') {
    return detail || '连接中断，正在自动恢复会话…';
  }
  if (phase === 'compacting' || phase === 'compact') {
    return detail || '正在压缩上下文…';
  }
  if (phase === 'bg_subagent') {
    return detail || '后台子代理持续执行中…';
  }
  // 常规工作阶段保持克制不跳动，异常自愈与压缩时透传清晰人话
  return '工作中…';
}

function setLiveStatusPhase(phase, detail, startedAt) {
  if (!liveStatusEl) startLiveStatus(phase);
  const nextPhase = phase || 'waiting';
  const nextDetail = detail !== undefined ? String(detail || '') : '';
  const changed = liveStatusState.phase !== nextPhase || liveStatusState.detail !== nextDetail;
  liveStatusState.phase = nextPhase;
  liveStatusState.detail = nextDetail;
  if (startedAt && Number(startedAt) > 0) liveStatusState.startedAt = Number(startedAt);
  else if (changed || !liveStatusState.startedAt) liveStatusState.startedAt = Date.now();
  if (liveStatusEl) {
    liveStatusEl.classList.remove('idle');
    const p = String(liveStatusState.phase || '').toLowerCase();
    liveStatusEl.classList.toggle('retrying', p === 'retrying' || p === 'retry' || p === 'reconnecting' || p === 'reconnect');
    liveStatusEl.classList.toggle('compacting', p === 'compacting' || p === 'compact');
    liveStatusEl.classList.toggle('bg-subagent', p === 'bg_subagent');
  }
  const lbl = liveStatusEl?.querySelector('.working-indicator-label');
  if (lbl) {
    const nextText = formatLiveStatusText();
    if (lbl.textContent !== nextText) lbl.textContent = nextText;
  }
  keepLiveStatusAtBottom();
}

function clearLiveStatus() {
  if (liveStatusEl) {
    liveStatusEl.remove();
    liveStatusEl = null;
  }
}

function resetCompactLiveStatus() {
  if (String(liveStatusState?.phase || '').toLowerCase() !== 'compacting') return;
  liveStatusState.phase = 'idle';
  liveStatusState.detail = '';
  liveStatusState.startedAt = 0;
  if (S.busy) {
    const bg = typeof hasRunningBgSubagents === 'function' && hasRunningBgSubagents();
    setLiveStatusPhase(bg ? 'bg_subagent' : 'waiting');
  } else {
    clearLiveStatus();
  }
}

function finishLiveStatusIdle() {
  const thread = $('thread');
  if (!thread || !thread.children.length) {
    clearLiveStatus();
    return;
  }
  if (!liveStatusEl || !liveStatusEl.isConnected) {
    liveStatusEl = createLiveStatusEl(true);
    thread.appendChild(liveStatusEl);
  }
  liveStatusEl.classList.remove('retrying');
  liveStatusEl.classList.add('idle');
  const lbl = liveStatusEl.querySelector('.working-indicator-label');
  if (lbl) lbl.textContent = '';
  keepLiveStatusAtBottom();
}

function startLiveStatus(initialPhase) {
  if (liveStatusEl && liveStatusEl.isConnected) {
    liveStatusEl.classList.remove('idle');
    setLiveStatusPhase(initialPhase || liveStatusState.phase);
    return;
  }
  liveStatusState = {
    phase: initialPhase || 'waiting',
    startedAt: Date.now(),
    detail: '',
  };
  const box = createLiveStatusEl(false);
  $('thread').appendChild(box);
  liveStatusEl = box;
  setLiveStatusPhase(liveStatusState.phase, '', liveStatusState.startedAt);
  // 仅当用户本来就在底部（或尚未滚动过）时才跟随回底，避免后台重建"工作中"指示条把正在翻看历史的人拽回底部
  if ($('scroll')?._pinBottom !== false) scrollBottom(true);
}

function restoreFailedDraft(scopeKey, snap, errMsg) {
  const { textRaw, images, files, quote, workMode } = snap;
  writeDraftRecord(scopeKey, {
    text: textRaw,
    images,
    files,
    quote,
    workMode,
    updatedAt: Date.now(),
  });
  const inp = $('input');
  const canRestoreIntoEditor = Boolean(
    inp
    && currentDraftScope() === scopeKey
    && !inp.value
    && !S.pendingImages.length
    && !S.pendingFiles.length
    && !S.pendingQuote
  );
  if (canRestoreIntoEditor) {
    isRestoringDraft = true;
    try {
      S.pendingImages = images;
      S.pendingFiles = files;
      S.pendingQuote = quote;
      if (workMode && S.workMode !== workMode) {
        S.workMode = workMode;
        renderWorkModeRow();
      }
      renderQuoteDock();
      renderAttChips();
      inp.value = textRaw;
      syncEditorTrailingSentinel(inp);
      syncEditorHeightAndScroll(inp);
      syncSendReady();
    } finally {
      isRestoringDraft = false;
    }
    setStatus(errMsg, true);
  } else {
    setStatus(`发送失败，原消息已保留在草稿箱：${errMsg}`, true);
  }
}

function finalizeSentDraftScope(scopeKey) {
  inFlightSendScopes.delete(scopeKey);
  const inp = $('input');
  const hasNewDraftInSameScope = currentDraftScope() === scopeKey && Boolean(
    (inp?.value || '').trim() || S.pendingImages.length || S.pendingFiles.length || S.pendingQuote
  );
  if (!hasNewDraftInSameScope) clearDraftScope(scopeKey);
}

async function send(deliveryMode = 'normal') {
  const compactLocked = typeof isSessionCompactingUI === 'function'
    ? isSessionCompactingUI()
    : (typeof ctxCompactInFlight !== 'undefined' && Boolean(ctxCompactInFlight));
  if (compactLocked) {
    toast('正在压缩上下文，发送已暂时锁定，压缩完成后即可发送（草稿已保留）', { duration: 3200, tone: 'info' });
    syncSendReady();
    return;
  }
  if (S._sending) return;
  const input = $('input');
  if (S.pendingFiles.some((f) => f && f.uploading)) {
    toast('附件上传中，请稍候…', { tone: 'info' });
    return;
  }
  if (docPreviewDirtyKeys.size || docPreviewSaveTimers.size) flushDocPreviewSaves();
  await docPreviewSaveChain.catch(() => {});
  const textRaw = input.value.trim();
  const pendingQuote = S.pendingQuote ? { ...S.pendingQuote } : null;
  const text = pendingQuote
    ? (`> ${pendingQuote.text.replace(/\r?\n/g, '\n> ')}${textRaw ? `\n\n${textRaw}` : ''}`)
    : textRaw;
  const images = S.pendingImages.slice();
  const files = S.pendingFiles.slice();
  if (!text && !images.length && !files.length) return;
  hideSlash();
  playUiSound('send');
  if (typeof window.__agyHaptic === 'function') window.__agyHaptic('send');

  // /btw 旁路在主任务运行期间同样立即可用，直接打开右侧边栏旁路，绝不排队或打断主回合
  const btwMatch = textRaw.match(/^\/btw(?:\s+([\s\S]+))?$/i);
  if (btwMatch && !images.length && !files.length && !pendingQuote) {
    const q = String(btwMatch[1] || '').trim();
    const sc = currentDraftScope();
    input.value = '';
    input.style.height = 'auto';
    $('composer')?.classList.remove('is-focused');
    clearDraftScope(sc);
    syncSendReady();
    window.AgyBtw?.ask?.(q, { openPanel: true });
    return;
  }
  if (/^\/(hooks|sidecars)$/i.test(textRaw) && !images.length && !files.length && !pendingQuote) {
    const sc = currentDraftScope();
    input.value = '';
    input.style.height = 'auto';
    $('composer')?.classList.remove('is-focused');
    clearDraftScope(sc);
    syncSendReady();
    await runBuiltinSlash(textRaw);
    return;
  }

  if (!isSessionWorking() && !images.length && !files.length && !pendingQuote && await runBuiltinSlash(textRaw)) {
    const sc = currentDraftScope();
    input.value = '';
    input.style.height = 'auto';
    $('composer')?.classList.remove('is-focused');
    clearDraftScope(sc);
    syncSendReady();
    return;
  }

  let effectiveText = text;
  let planSyncPromise = null;
  const inlineSlashMatch = textRaw.trim().match(/^\/(plan)\s+([\s\S]+)$/i);
  if (inlineSlashMatch) {
    const modeCmd = inlineSlashMatch[1].toLowerCase();
    const bodyTxt = inlineSlashMatch[2].trim();
    if (modeCmd === 'plan') planSyncPromise = togglePlanWorkMode(true);
    effectiveText = pendingQuote
      ? (`> ${pendingQuote.text.replace(/\r?\n/g, '\n> ')}${bodyTxt ? `\n\n${bodyTxt}` : ''}`)
      : bodyTxt;
  }

  const wm = S.workMode || (S.modeId === 'plan' ? 'plan' : null);
  const directiveMap = {
    plan: '[计划模式：请先进行只读调研，给出详细实施方案并调用 exit_plan_mode 提交审批，未获批准前不要修改代码或执行写入命令]',
  };
  const modelDirective = wm && directiveMap[wm] ? directiveMap[wm] : '';
  const goalConfig = wm === 'goal'
    ? {
      enabled: true,
      objective: effectiveText || '完成当前目标任务',
      criteria: (S.goalDraft.criteria || '').trim(),
      maxTurns: Number(S.goalDraft.maxTurns || 100) || 100,
    }
    : null;

  const sentScopeKey = currentDraftScope();
  const draftSnap = { textRaw, images, files, quote: pendingQuote, workMode: wm };
  writeDraftRecord(sentScopeKey, { ...draftSnap, updatedAt: Date.now() });
  inFlightSendScopes.add(sentScopeKey);
  S._sending = true;
  if (planSyncPromise) {
    await planSyncPromise.catch(() => {});
  }

  // 输出中或后台子代理运行中发送：默认排队（queue），若设置开启立即插入或显式指定 steer 则打断当前轮立即发送
  if (isSessionWorking() && S.sid) {
    const mode = (deliveryMode === 'steer' || (deliveryMode === 'normal' && UI.steerOnSend)) ? 'steer' : 'queue';
    const targetSid = S.sid;
    const tempQueueId = mode === 'queue' ? ('pending-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)) : '';
    input.value = '';
    input.style.height = 'auto';
    $('composer')?.classList.remove('is-focused');
    S.pendingImages = [];
    S.pendingFiles = [];
    S.pendingQuote = null;
    if (wm === 'goal') {
      S.workMode = null;
      renderWorkModeRow();
    }
    renderQuoteDock();
    renderAttChips();
    syncSendReady();
    if (tempQueueId) {
      S.queue = [...(Array.isArray(S.queue) ? S.queue : []), {
        id: tempQueueId,
        text: effectiveText,
        imagesCount: images.length,
        filesCount: files.length,
        queuedAt: Date.now(),
        pending: true,
      }];
      renderQueueBar();
    }
    try {
      const ep = mode === 'steer' ? '/steer' : '/queue';
      const r = await api('/api/session/' + targetSid + ep, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: effectiveText, images, files, modelDirective, goalConfig, quote: pendingQuote }),
      });
      finalizeSentDraftScope(sentScopeKey);
      if (S.sid === targetSid) {
        if (tempQueueId) {
          S.queue = (Array.isArray(S.queue) ? S.queue : []).filter((x) => x && x.id !== tempQueueId);
        }
        if (Array.isArray(r.queue)) {
          const otherPending = (Array.isArray(S.queue) ? S.queue : []).filter((x) => x && x.pending);
          S.queue = [...r.queue, ...otherPending];
          renderQueueBar();
        } else if (tempQueueId) {
          renderQueueBar();
        }
        if (r.goal) {
          S.goal = r.goal;
          renderGoalBar();
        }
        if (r.launched) {
          // Server wasn't busy anymore and immediately started the turn — ensure user bubble & working state show even if SSE lagged
          const uEv = r.userEvent || {
            t: 'user',
            msgId: r.itemId || '',
            text: effectiveText || (files.length ? `[附带 ${files.length} 个文件]` : '[图片]'),
            rawText: effectiveText,
            ts: Date.now(),
            images: images.map((im, idx) => ({
              id: im.id,
              ordinal: im.ordinal || (idx + 1),
              label: im.label || `图片 ${idx + 1}`,
              name: im.name || `image-${idx + 1}.png`,
              mimeType: im.mimeType || 'image/png',
              size: im.size || estBase64Bytes(im.data),
              src: `data:${im.mimeType};base64,${im.data}`,
            })),
            files,
          };
          onEvent(uEv, false);
          refreshSessions().catch(() => {});
        }
      }
    } catch (err) {
      if (S.sid === targetSid && tempQueueId) {
        S.queue = (Array.isArray(S.queue) ? S.queue : []).filter((x) => x && x.id !== tempQueueId);
        renderQueueBar();
      }
      inFlightSendScopes.delete(sentScopeKey);
      restoreFailedDraft(sentScopeKey, draftSnap, err.message);
    } finally {
      S._sending = false;
    }
    return;
  }

  if (wm === 'goal') {
    S.workMode = null;
    renderWorkModeRow();
  }

  // 零延迟乐观上屏：立刻展示用户气泡并清空输入框，不让用户等后端建会才看到反应
  const wasEmptyStage = Boolean($('chatCol')?.classList.contains('is-empty'));
  const beforeCompTop = wasEmptyStage && $('composer') ? $('composer').getBoundingClientRect().top : 0;
  const displayText = effectiveText;
  const optimisticImages = images.map((im, idx) => ({
    id: im.id,
    ordinal: im.ordinal || (idx + 1),
    label: im.label || `图片 ${idx + 1}`,
    name: im.name || `image-${idx + 1}.png`,
    mimeType: im.mimeType || 'image/png',
    size: im.size || estBase64Bytes(im.data),
    src: `data:${im.mimeType};base64,${im.data}`,
  }));
  const optimisticFiles = files.map((f) => ({
    id: f.id,
    name: f.name,
    size: f.size,
    mimeType: f.mimeType,
    kind: f.kind,
    savedPath: f.savedPath,
    sourcePath: f.sourcePath,
    url: f.url,
    ...(!f.url && f.content ? { content: String(f.content).slice(0, 200000) } : {}),
    archiveTotal: f.archiveTotal,
  }));
  const turnNode = makeUserTurn(displayText, Date.now(), effectiveText, { pending: true, quote: pendingQuote, images: optimisticImages, files: optimisticFiles });
  $('thread').appendChild(turnNode);
  showThread(true, { willFall: wasEmptyStage });
  if (wasEmptyStage && $('composer')) {
    const afterCompTop = $('composer').getBoundingClientRect().top;
    triggerMascotFall(beforeCompTop - afterCompTop);
  }
  input.value = '';
  input.style.height = 'auto';
  $('composer')?.classList.remove('is-focused');
  S.pendingImages = [];
  S.pendingFiles = [];
  S.pendingQuote = null;
  renderQuoteDock();
  S.browserActiveInTurn = false;
  S.browserAutoOpenSuppressedInTurn = false;
  renderAttChips();
  setBusy(true);
  setStatus(S.sid ? '运行中…' : '正在创建会话…');
  startLiveStatus();
  S.tSend = performance.now();
  S.tPromptSent = 0;
  S.firstAt = 0;
  S.doneAt = 0;
  S.doneUsage = null;
  S.ai = null;
  S.lastAiEl = null;
  cancelActiveThoughtTimer();
  S.thought = null;
  beginLiveTurnMetric();
  scrollBottom(true);
  updateTurnOutline();
  const turnImgs = turnNode.querySelectorAll('img');
  if (turnImgs.length) {
    for (const img of turnImgs) {
      if (img.complete) continue;
      img.addEventListener('load', () => {
        if ($('scroll')?._pinBottom) scrollBottom(true);
      }, { once: true });
    }
  }

  if (!S.sid) {
    try { await createBackendSession(S.draftCwd, true); } catch (err) {
      inFlightSendScopes.delete(sentScopeKey);
      S._sending = false;
      clearLiveStatus();
      clearMascotFall();
      turnNode.remove();
      if ($('thread').children.length === 0) showThread(false);
      updateTurnOutline();
      clearLiveTurnMetric();
      setBusy(false);
      renderStatsLine();
      restoreFailedDraft(sentScopeKey, draftSnap, err.message);
      return;
    }
    S.tSend = performance.now();
  }
  const targetSid = S.sid;
  const activeScopeKey = targetSid ? `s:${targetSid}` : sentScopeKey;
  if (activeScopeKey !== sentScopeKey) {
    inFlightSendScopes.add(activeScopeKey);
  }
  setStatus('运行中…');
  S.tPromptSent = performance.now();
  if (S.liveTurnMetric && S.liveTurnMetric.ttftMs == null) {
    S.liveTurnMetric.startedAt = S.tPromptSent;
  }
  try {
    const r = await api('/api/session/' + targetSid + '/prompt', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: effectiveText, images, files, modelDirective, goalConfig, quote: pendingQuote, autoQueueIfBusy: true }),
    });
    finalizeSentDraftScope(sentScopeKey);
    if (activeScopeKey !== sentScopeKey) finalizeSentDraftScope(activeScopeKey);
    if (S.sid === targetSid) {
      if (r.queued) {
        // Backend was still busy (frontend state was stale) — cleanly convert optimistic bubble into queue item without losing prompt
        turnNode.remove();
        updateTurnOutline();
        S.queue = Array.isArray(r.queue) ? r.queue : S.queue;
        renderQueueBar();
        setBusy(true);
        startLiveStatus('waiting');
        syncActiveSessionSnapshot(targetSid).catch(() => {});
        return;
      }
      if (r.goal) {
        S.goal = r.goal;
        renderGoalBar();
      }
    }
    refreshSessions().catch(() => {});
  } catch (err) {
    // Never swallow the prompt or falsely clear backend busy state on request failure
    inFlightSendScopes.delete(sentScopeKey);
    inFlightSendScopes.delete(activeScopeKey);
    if (sentScopeKey !== activeScopeKey) clearDraftScope(sentScopeKey);
    if (turnNode.isConnected) {
      turnNode.remove();
      if ($('thread').children.length === 0) showThread(false);
      updateTurnOutline();
    }
    restoreFailedDraft(activeScopeKey, draftSnap, err.message);
    // 必须先释放 S._sending，否则 syncActiveSessionSnapshot 会被 dsh-sidebar 的并发守卫拦截吞掉，导致停留在停止态
    S._sending = false;
    if (S.sid) syncActiveSessionSnapshot(S.sid).catch(() => {});
    else setBusy(false);
  } finally {
    S._sending = false;
  }
}

async function sendReviewRejection(reviewPack) {
  const compactLocked = typeof isSessionCompactingUI === 'function'
    ? isSessionCompactingUI()
    : (typeof ctxCompactInFlight !== 'undefined' && Boolean(ctxCompactInFlight));
  if (compactLocked) {
    toast('正在压缩上下文，请等压缩完成后再打回', { duration: 3200, tone: 'info' });
    return { ok: false };
  }
  const targetSid = S.sid;
  if (!targetSid || S._sending) return { ok: false };
  const items = Array.isArray(reviewPack?.items) ? reviewPack.items.filter((x) => x?.quote && x?.note) : [];
  if (!items.length) return { ok: false };
  const cleanPack = {
    ...(String(reviewPack?.summary || '').trim() ? { summary: String(reviewPack.summary).trim() } : {}),
    items,
  };
  const text = window.AgyReview?.buildRejectionPrompt?.(cleanPack) || '';
  if (!text) return { ok: false };

  playUiSound('send');
  if (typeof window.__agyHaptic === 'function') window.__agyHaptic('send');

  if (S.busy) {
    S._sending = true;
    try {
      const r = await api('/api/session/' + targetSid + '/prompt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, reviewPack: cleanPack, mode: 'queue', autoQueueIfBusy: true }),
      });
      if (S.sid === targetSid) {
        S.queue = Array.isArray(r.queue) ? r.queue : S.queue;
        renderQueueBar();
        toast('当前任务运行中，批注打回已加入排队', { tone: 'info' });
      }
      return { ok: true, queued: true };
    } catch (err) {
      toast('打回排队失败：' + (err?.message || err), { tone: 'err' });
      return { ok: false };
    } finally {
      S._sending = false;
    }
  }

  S._sending = true;
  const turnNode = makeUserTurn(text, Date.now(), text, { pending: true, reviewPack: cleanPack });
  $('thread').appendChild(turnNode);
  showThread(true);
  S.browserActiveInTurn = false;
  S.browserAutoOpenSuppressedInTurn = false;
  setBusy(true);
  setStatus('运行中…');
  startLiveStatus();
  S.tSend = performance.now();
  S.tPromptSent = S.tSend;
  S.firstAt = 0;
  S.doneAt = 0;
  S.doneUsage = null;
  S.ai = null;
  S.lastAiEl = null;
  cancelActiveThoughtTimer();
  S.thought = null;
  beginLiveTurnMetric();
  scrollBottom(true);
  updateTurnOutline();

  try {
    const r = await api('/api/session/' + targetSid + '/prompt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, reviewPack: cleanPack, autoQueueIfBusy: true }),
    });
    if (S.sid === targetSid && r.queued) {
      turnNode.remove();
      updateTurnOutline();
      S.queue = Array.isArray(r.queue) ? r.queue : S.queue;
      renderQueueBar();
      setBusy(true);
      startLiveStatus('waiting');
      syncActiveSessionSnapshot(targetSid).catch(() => {});
      return { ok: true, queued: true };
    }
    refreshSessions().catch(() => {});
    return { ok: true };
  } catch (err) {
    if (turnNode.isConnected) {
      turnNode.remove();
      updateTurnOutline();
    }
    S._sending = false;
    toast('批注打回失败：' + (err?.message || err), { tone: 'err' });
    if (S.sid) syncActiveSessionSnapshot(S.sid).catch(() => {});
    else setBusy(false);
    return { ok: false };
  } finally {
    S._sending = false;
  }
}

export {
  appendToThreadHost, keepLiveStatusAtBottom, createLiveStatusEl,
  formatLiveStatusText, setLiveStatusPhase, clearLiveStatus,
  resetCompactLiveStatus, finishLiveStatusIdle, startLiveStatus,
  restoreFailedDraft, finalizeSentDraftScope, send, sendReviewRejection,
};
