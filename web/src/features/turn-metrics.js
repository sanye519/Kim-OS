'use strict';

import { $, el, S, scrollBottom } from '../engine/core.js';
import { getComposerBarFieldEnabled } from '../engine/prefs-layout.js';
import { setLiveStatusPhase, finishLiveStatusIdle } from './composer.jsx';
import { breakAi, finishThoughtPhase } from './turn-render.jsx';
import { renderTurnSummaryCard, applyFoldingAtDone } from './turn-summary.jsx';
import { setBusy, setStatus, syncSidebarSessionStatus, hasRunningBgSubagents } from './session-controller.js';

function fmtDurationMs(ms) {
  const v = Math.max(0, Number(ms) || 0);
  if (v < 1000) return `${Math.round(v)}ms`;
  return `${(v / 1000).toFixed(1)}s`;
}

function buildMetaMetricBadge(meta, ev, opts = {}) {
  const rawDurMs = meta?.decodeMs != null ? Number(meta.decodeMs) : (meta?.streamMs != null ? Number(meta.streamMs) : null);
  const shortBurst = Boolean(rawDurMs != null && rawDurMs > 0 && rawDurMs < 500);
  const rawTps = meta?.tps ? Number(meta.tps) : null;
  const realTps = (rawTps != null && rawTps > 0 && rawTps <= 2500 && !shortBurst) ? rawTps : null;
  const hasSecondaryInfo = Boolean(
    meta && (
      meta.prepMs >= 50
      || meta.thoughtMs
      || (meta.streamMs != null && meta.streamMs > 0)
      || meta.tpsSkipped
      || (!opts.stepMode && (ev?.usage || ev?.stopReason))
    ),
  );
  if (!meta || (meta.ttftMs == null && !realTps && !hasSecondaryInfo)) return null;
  // 浏览器端兜底值含「准备耗时」，与后端「请求→首个输出」不是同一口径，标签必须区分开
  const rough = Boolean(meta.rough);
  const labelPrefix = rough ? '首响' : ((!opts.stepMode && Number(meta.ttftSteps) > 1) ? '平均 TTFT' : 'TTFT');
  const ttftPart = meta.ttftMs != null ? `${labelPrefix} ${fmtDurationMs(meta.ttftMs)}` : '';
  const tpsPart = realTps ? `${realTps.toFixed(1)} tok/s` : '';
  const fallbackPart = (!ttftPart && !tpsPart)
    ? (meta.streamMs > 0 ? `耗时 ${fmtDurationMs(meta.streamMs)}` : '耗时详情')
    : '';
  const summaryText = [ttftPart, tpsPart, fallbackPart].filter(Boolean).join(' · ');
  const wrap = el('span', 'msg-meta-wrap' + (opts.stepMode ? ' is-step' : ''));
  const btn = el('button', 'msg-meta' + (opts.stepMode ? ' step-meta-btn' : ''), summaryText);
  btn.type = 'button';
  btn.title = opts.stepMode ? '点击查看本步阶段耗时' : '点击查看本轮平均 TTFT、生成速度与 Tokens 详情';

  const pop = el('div', 'msg-meta-pop');
  pop.hidden = true;
  const addRow = (k, v) => {
    const r = el('div', 'msg-meta-row');
    r.appendChild(el('span', null, k));
    r.appendChild(el('span', null, v));
    pop.appendChild(r);
  };
  if (meta.ttftMs != null) {
    const ttftLabel = rough
      ? '首响（请求→首个输出，含准备耗时）'
      : (opts.stepMode
        ? '首 token（本步请求→首个输出）'
        : (Number(meta.ttftSteps) > 1 ? `平均 TTFT（${Number(meta.ttftSteps)} 次调用均值）` : '首 token（请求→首个输出）'));
    addRow(ttftLabel, fmtDurationMs(meta.ttftMs));
  }
  if (!opts.stepMode && !rough && Number(meta.ttftSteps) > 1 && meta.firstStepTtftMs != null) {
    addRow('首步 TTFT（首次响应参考）', fmtDurationMs(meta.firstStepTtftMs));
  }
  if (meta.prepMs >= 50) addRow('会前准备（不计入首 token）', fmtDurationMs(meta.prepMs));
  if (meta.thoughtMs) addRow('思考阶段', fmtDurationMs(meta.thoughtMs));
  if (meta.streamMs != null && meta.streamMs > 0) addRow(opts.stepMode ? '解码耗时（首 token→完成）' : '累计解码耗时（不含工具等待）', fmtDurationMs(meta.streamMs));
  if (realTps) {
    const speedTok = meta.decodeTokens != null ? meta.decodeTokens : meta.outTokens;
    const tokPart = speedTok ? `${speedTok} tok · ` : '';
    const covPart = (!opts.stepMode && Number(meta.decodeSamplePct) > 0 && Number(meta.decodeSamplePct) < 80)
      ? `（采样 ${Number(meta.decodeSamplePct)}% 输出）`
      : '';
    addRow(opts.stepMode ? '生成速度（本步）' : '生成速度（本轮）', tokPart + `${realTps.toFixed(1)} tok/s${covPart}`);
  } else if (meta.tpsSkipped === 'short_decode_window' || shortBurst) {
    addRow('生成速度', '输出过短（<0.5s），已跳过测速避免失真');
  } else if (meta.tpsSkipped === 'idle_gap_in_step') {
    addRow('生成速度', '步内含长时间等待，已跳过测速');
  } else if (meta.tpsSkipped === 'has_untimed_tool_step') {
    addRow('生成速度', '含纯工具调用段，无法按纯解码时长精确测速');
  } else {
    addRow('生成速度', '模型未上报用量，不估算');
  }
  const u = opts.stepMode ? null : (ev?.usage || null);
  if (u && (u.inputTokens || u.cachedReadTokens || u.cacheReadTokens || u.cachedInputTokens || u.cachedWriteTokens || u.outputTokens)) {
    const plainIn = Number(u.inputTokens || 0);
    const cachedRead = Number(u.cachedReadTokens ?? u.cacheReadTokens ?? u.cachedInputTokens ?? 0);
    const cachedWrite = Number(u.cachedWriteTokens || 0);
    const hasSplitCache = u.cachedReadTokens != null || u.cacheReadTokens != null || u.cachedInputTokens != null || u.cachedWriteTokens != null;
    const totalIn = hasSplitCache ? (plainIn + cachedRead + cachedWrite) : plainIn;
    const cachePct = (totalIn > 0 && cachedRead > 0) ? ` (cache ${Math.min(100, Math.round((cachedRead / totalIn) * 100))}%)` : '';
    if (totalIn > 0) addRow('输入 Tokens', `${totalIn.toLocaleString()}${cachePct}`);
    const genOut = window.AgyCore?.normalize?.reportedGenerationTokens
      ? window.AgyCore.normalize.reportedGenerationTokens(u)
      : Number(u.outputTokens || 0);
    if (genOut > 0) addRow('输出 Tokens', genOut.toLocaleString());
  }
  if (ev?.stopReason) addRow('结束状态', String(ev.stopReason));

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = pop.hidden || pop.classList.contains('is-closing');
    document.querySelectorAll('.msg-meta-pop:not([hidden])').forEach((p) => {
      if (p !== pop) animateOutAndHide(p, 135);
    });
    if (willOpen) {
      cancelAnimatedClose(pop);
      const br = btn.getBoundingClientRect();
      pop.classList.toggle('flip-up', window.innerHeight - br.top < 110);
      pop.hidden = false;
    } else {
      animateOutAndHide(pop, 135);
    }
  });
  wrap.appendChild(btn);
  wrap.appendChild(pop);
  return wrap;
}

function clearLiveTurnMetric() {
  S.liveTurnMetric = null;
}

function beginLiveTurnMetric() {
  S.liveTurnMetric = {
    startedAt: S.tPromptSent || S.tSend || performance.now(),
    ttftMs: null,
    ttftSumMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    serverTtftLocked: false,
  };
  renderStatsLine();
}

function recordLiveStreamSample() {
  if (!S.busy) return;
  if (!S.liveTurnMetric) beginLiveTurnMetric();
  const m = S.liveTurnMetric;
  if (m.ttftMs == null) {
    const now = performance.now();
    const startClock = S.tPromptSent || S.tSend || m.startedAt || now;
    m.ttftMs = Math.max(0, Math.round(now - startClock));
    renderStatsLine();
  }
}

function recordLiveStepMeta(meta) {
  if (!S.busy || !meta) return;
  if (!S.liveTurnMetric) beginLiveTurnMetric();
  const m = S.liveTurnMetric;
  if (meta.stepIdx != null) {
    if (!(m._seenStepIdx instanceof Set)) m._seenStepIdx = new Set();
    const stepKey = String(meta.stepIdx);
    if (m._seenStepIdx.has(stepKey)) return;
    m._seenStepIdx.add(stepKey);
  }
  if (meta.ttftMs != null && Number.isFinite(Number(meta.ttftMs))) {
    // 每完成一个模型步就累加其首 token 耗时并实时重算均值，不再锁死在首步 TTFT
    m.ttftSumMs = Number(m.ttftSumMs || 0) + Math.max(0, Number(meta.ttftMs));
    m.ttftSteps = Number(m.ttftSteps || 0) + 1;
    m.ttftMs = m.ttftSumMs / m.ttftSteps;
    m.serverTtftLocked = true;
  }
  const stepDecMs = Number(meta.decodeMs ?? meta.streamMs ?? 0);
  const stepDecTok = Number(meta.decodeTokens ?? meta.outTokens ?? 0);
  if (!meta.tpsSkipped && stepDecTok > 0 && stepDecMs >= 500) {
    const stepTps = stepDecTok / (stepDecMs / 1000);
    if (stepTps > 0 && stepTps <= 2500) {
      m.decodeMs = Number(m.decodeMs || 0) + stepDecMs;
      m.decodeTokens = Number(m.decodeTokens || 0) + stepDecTok;
    }
  }
  renderStatsLine();
}

function formatCompactTokenNum(n) {
  const v = Math.max(0, Number(n || 0));
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 100000 ? 0 : 1)}k`;
  return String(Math.round(v));
}

function buildCompactionSegTitle(stats = {}) {
  const count = Math.max(0, Number(stats.count || 0));
  const auto = Math.max(0, Number(stats.auto || 0));
  const manual = Math.max(0, Number(stats.manual || 0));
  const last = stats.last || null;
  const lines = [];
  if (count > 0) {
    const splitNote = (auto + manual) > 0 ? `（自动 ${auto} 次 · 手动 ${manual} 次）` : '';
    lines.push(`本会话累计压缩 ${count} 次${splitNote}`);
  } else {
    lines.push('本会话尚未压缩（自动压缩或手动压缩后在此实时计数）');
  }
  if (last) {
    const d = new Date(Number(last.ts || Date.now()));
    const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const methodText = last.method === 'native'
      ? (last.nativeHarness === 'kimi' ? 'Kimi 原生压缩' : 'Antigravity 原生压缩')
      : (last.method === 'llm' ? 'AI 交接单压缩' : (last.method === 'kernel' ? '内核自动压缩' : '上下文压缩'));
    lines.push(`最近一次：${timeStr} · ${methodText}`);
    if (Number(last.beforeUsed) > 0 && Number(last.afterUsed) > 0) {
      const estTag = last.estimatedAfter ? '（估算）' : '';
      lines.push(`上下文水位：${formatCompactTokenNum(last.beforeUsed)} → ${formatCompactTokenNum(last.afterUsed)} tokens${estTag}`);
    }
  }
  lines.push('电脑右键 / 手机长按信息栏可开关或拖动位置');
  return lines.join('\n');
}

// dsh(DeepSeek Harness)统计条：各次模型步首 token TTFT 实时平均（每步结束即更新） + 可精确测速轮次的真实用量 tok/s（不做速率估算，不混入不可测速轮）。
function renderStatsLine() {
  const box = $('statsLine');
  if (!box) return;
  const agg = window.AgyCore?.normalize?.computeSessionTurnStats
    ? window.AgyCore.normalize.computeSessionTurnStats(S.metricTurns, S.busy ? S.liveTurnMetric : null)
    : { totalTurns: 0, ttftCount: 0, ttftAvgMs: null, speedTurns: 0, tps: null };
  const showTurns = typeof getComposerBarFieldEnabled === 'function' ? getComposerBarFieldEnabled('turns') : true;
  const showTtft = typeof getComposerBarFieldEnabled === 'function' ? getComposerBarFieldEnabled('ttft') : true;
  const showTps = typeof getComposerBarFieldEnabled === 'function' ? getComposerBarFieldEnabled('tps') : true;
  const showCompactions = typeof getComposerBarFieldEnabled === 'function' ? getComposerBarFieldEnabled('compactions') : true;
  const turnsText = agg.totalTurns > 0 ? `${agg.totalTurns} 轮` : '';
  const ttftText = agg.ttftAvgMs != null ? `TTFT ${fmtDurationMs(agg.ttftAvgMs)}` : '';
  const tpsText = agg.tps != null ? `${agg.tps.toFixed(1)} tok/s` : '';
  const compStats = S.compactionStats || { count: 0, auto: 0, manual: 0, last: null };
  const compCount = Math.max(0, Number(compStats.count || 0));
  const compText = `压缩 ${compCount}`;
  S.composerBarLiveLabels = { turns: turnsText, ttft: ttftText, tps: tpsText, compactions: compText };
  const segEntries = [];
  if (showTurns && turnsText) segEntries.push(['turns', turnsText]);
  if (showTtft && ttftText) segEntries.push(['ttft', ttftText]);
  if (showTps && tpsText) segEntries.push(['tps', tpsText]);
  if (showCompactions) segEntries.push(['compactions', compText]);
  box.innerHTML = '';
  for (const [fieldKey, s] of segEntries) {
    const segEl = el('span', 'stats-seg', s);
    segEl.dataset.barField = fieldKey;
    if (fieldKey === 'compactions') {
      segEl.title = buildCompactionSegTitle(compStats);
      segEl.style.cursor = 'default';
    } else if (fieldKey === 'ttft') {
      segEl.title = agg.ttftCount > 0
        ? `TTFT 为每步首 token 实时平均值（已计入 ${agg.ttftCount} 次模型调用，每步完成后更新）`
        : 'TTFT 为每步首 token 实时平均值（每步完成后更新）';
    }
    box.appendChild(segEl);
  }
  box.hidden = segEntries.length === 0;
  const ttftTip = agg.ttftCount > 0
    ? `TTFT 按每步首 token 实时平均（已计入 ${agg.ttftCount} 次模型调用）`
    : 'TTFT 按每步首 token 实时平均（每步完成后更新）';
  box.title = agg.tps != null
    ? `当前会话共 ${agg.totalTurns} 轮：${ttftTip}；速度只统计 ${agg.speedTurns} 个可精确测速轮次（真实输出 Tokens ÷ 对应解码时长，含纯工具段等不可测速轮次不计入）`
    : (agg.ttftCount > 0
        ? `当前会话共 ${agg.totalTurns} 轮：${ttftTip}；暂无可精确测速的轮次（含纯工具调用段时不虚算 tok/s）`
        : `${ttftTip}，暂无可精确测速的生成速度`);
  if (typeof syncStatusPillsBarVisibility === 'function') syncStatusPillsBarVisibility();
}

function renderStepMeta(ev) {
  const meta = ev?.meta;
  if (!meta || (meta.ttftMs == null && !meta.tps)) return;
  const row = el('div', 'step-meta-line');
  const badge = buildMetaMetricBadge(meta, ev, { stepMode: true });
  if (!badge) return;
  row.appendChild(badge);
  appendToThreadHost(row);
  scrollBottom();
}

function attachMeta(ev) {
  let target = S.ai && S.ai.wrap;
  if (!target && S.lastAiEl && !S.lastAiEl.querySelector('.a-msg-ft')) {
    target = S.lastAiEl;
  }
  if (!target) {
    // 纯工具/纯思考回合没有正文气泡时，在当前回合末尾挂载精简尾栏，不丢弃本轮 TTFT/TOK/S 指标。
    const hasMeta = Boolean(ev?.meta && (ev.meta.ttftMs != null || ev.meta.tps != null));
    if (!hasMeta) return;
    target = el('div', 'a-msg-wrap a-msg-wrap-meta-only');
    appendToThreadHost(target);
  }
  let ft = target.querySelector('.a-msg-ft');
  if (ft) {
    if (!S._replaying) window.AgyReview?.refreshDom?.();
    return;
  }
  ft = el('div', 'a-msg-ft');
  const rawText = (S.ai && S.ai.raw) || target.querySelector('.msg-ai')?.textContent || '';
  ft.appendChild(makeCopyBtn(() => rawText, () => buildMarkdownImageRichCopy(rawText)));
  const tsVal = (ev && ev.ts) || (S.ai && S.ai.ts) || Date.now();
  const tsStr = fmtMsgTime(tsVal);
  if (tsStr) ft.appendChild(el('span', 'msg-time', tsStr));

  const srvMeta = ev && ev.meta && typeof ev.meta === 'object' ? ev.meta : null;
  const hasSrvMetric = Boolean(
    srvMeta && (
      srvMeta.ttftMs != null
      || srvMeta.tps != null
      || Number(srvMeta.decodeTokens || 0) > 0
      || Number(srvMeta.outTokens || 0) > 0
    ),
  );
  let meta = hasSrvMetric ? { ...srvMeta } : null;
  if (!meta && (S.tPromptSent || S.tSend) && S.firstAt) {
    const startClock = S.tPromptSent || S.tSend;
    const endAt = S.doneAt || performance.now();
    const ttftMs = Math.max(0, Math.round(S.firstAt - startClock));
    const streamSpan = Math.max(0, endAt - S.firstAt);
    meta = {
      ttftMs,
      tps: null,
      streamMs: Math.round(streamSpan),
      rough: true,
    };
  }
  const badge = buildMetaMetricBadge(meta, ev, { stepMode: false });
  if (badge) ft.appendChild(badge);
  target.appendChild(ft);
  // 最终回复尾栏已展示整轮平均 TTFT 与速度，移除紧邻的末步 .step-meta-line，避免叠出两条口径不同的测速条
  let nextSib = target.nextElementSibling;
  while (nextSib && nextSib.classList?.contains('step-meta-line')) {
    const toRemove = nextSib;
    nextSib = nextSib.nextElementSibling;
    toRemove.remove();
  }
  if (target.classList?.contains('a-msg-wrap-meta-only')) {
    let prevSib = target.previousElementSibling;
    while (prevSib && prevSib.classList?.contains('step-meta-line')) {
      const toRemove = prevSib;
      prevSib = prevSib.previousElementSibling;
      toRemove.remove();
    }
  }
  if (!S._replaying) window.AgyReview?.refreshDom?.();
}

function finish(isReplay, ev) {
  setBusy(false);
  renderCtxRingVisual();
  S.doneAt = performance.now();
  finishThoughtPhase(isReplay);
  renderAi(true);
  attachMeta(ev);
  applyFoldingAtDone(ev?.ts, ev);
  renderTurnSummaryCard(threadHost(), ev?.checkpoint || null, ev?.fileStats || null);
  if (!isReplay && typeof touchHistoryInteraction === 'function') {
    const keepRecent = typeof DEFAULT_RECENT_TURNS === 'number' ? DEFAULT_RECENT_TURNS : 4;
    const domTurns = $('thread')?.querySelectorAll('.u-turn:not(.is-hidden-sys)').length || 0;
    if (domTurns > keepRecent) touchHistoryInteraction(true, { onlyIfUnarmed: true });
  }
  S.browserActiveInTurn = false;
  if (typeof settleBrowserOps === 'function') {
    settleBrowserOps({ mainOnly: true, status: ev?.stopReason === 'cancelled' ? 'cancelled' : 'completed' });
  }
  if (typeof handleBrowserTaskEnded === 'function') handleBrowserTaskEnded();
  else {
    updateBrowserLiveDomInPlace();
    renderRpTabBar();
    scheduleBrowserPanelAutoClose(1200);
  }
  S.ai = null;
  S.thought = null;
  S.phaseFoldAnchor = null;
  S.tSend = 0;
  S.tPromptSent = 0;
  S.firstAt = 0;
  S.lastLiveEventAt = 0;
  clearLiveTurnMetric();
  renderStatsLine();
  if (!isReplay && S.sid) {
    const runCnt = [...S.subagents.values()].filter((x) => x.status === 'running').length;
    syncSidebarSessionStatus(S.sid, {
      busy: runCnt > 0,
      turnBusy: false,
      runningSubagents: runCnt,
    });
  }
  setStatus(ev?.stopReason === 'cancelled'
    ? '已停止'
    : (ev?.stopReason === 'repetition'
      ? '已停止重复输出'
      : (ev?.stopReason === 'max_tokens'
        ? '已达输出上限'
        : (hasRunningBgSubagents() ? '后台子代理运行中…' : '已连接'))));
  if (isReplay) {
    // Replaying a finished turn must not add a live working indicator to history.
  } else if (hasRunningBgSubagents()) setLiveStatusPhase('bg_subagent');
  else finishLiveStatusIdle();
  scrollBottom();
  if (!isReplay) {
    if (ev?.stopReason !== 'cancelled') {
      const activeModel = String(ev?.model || S.model || '');
      const brandLabel = activeModel.startsWith('custom:') ? 'Kimi Code' : '反重力';
      sendSystemNotify(`${brandLabel} · 回复完成`, S.currentTitle || '会话', {
        sessionId: S.sid,
        sessionTitle: S.currentTitle || '会话',
      });
    }
    refreshQuota().catch(() => {});
    if (S.sid && $('ctxPopover') && !$('ctxPopover').hidden && typeof loadCtxPopoverData === 'function') {
      loadCtxPopoverData().catch(() => {});
    }
  }
}

export {
  fmtDurationMs, buildMetaMetricBadge, clearLiveTurnMetric, beginLiveTurnMetric,
  recordLiveStreamSample, recordLiveStepMeta, renderStatsLine, renderStepMeta,
  attachMeta, finish,
};
