import { $, el, S, toast, threadHost, scrollBottom, preserveScrollAnchor, fmtMsgTime } from '../engine/core.js';
import { UI } from '../engine/prefs-layout.js';
import { appendToThreadHost, keepLiveStatusAtBottom, setLiveStatusPhase, startLiveStatus, finishLiveStatusIdle } from './composer.jsx';
import {
  renderNotifyCard, renderTurnSummaryCard, getCurrentTurnScope, sealPhaseBeforeThink, applyFoldingAtDone,
  mountTurnNoticeReact, mountCompactionHandoverCardReact,
} from './turn-summary.jsx';
import { renderTool, updateTool, renderPlan, renderPerm, updatePermCard } from './tools-render.jsx';
import {
  reconcileAskDock, renderPlanApprovalEvent, handlePlanApprovalUpdate,
  handleAskAnsweredUpdate, renderAsk, currentAwaitingKindFromUi,
} from './tools-ask.jsx';
import {
  clearLiveTurnMetric, beginLiveTurnMetric, recordLiveStreamSample, recordLiveStepMeta,
  renderStatsLine, renderStepMeta, attachMeta, finish,
} from './turn-metrics.js';
import {
  setBusy, setStatus, syncSendReady, syncSidebarSessionStatus, hasRunningBgSubagents,
} from './session-controller.js';
import {
  makeAttachmentPill, makeInlineThumbPill, buildUserImageGallery, stripEdgeImageMentions,
  renderRichUserText, fileBadgeInfo, buildUserTurnRichCopy, makeUserTurn,
} from './turn-render-user.jsx';

function cancelActiveThoughtTimer() {
  if (S.thought && S.thought.timer) {
    clearInterval(S.thought.timer);
    S.thought.timer = null;
  }
}

function breakAi(isReplay) {
  if (S.ai) renderAi(true);
  finishThoughtPhase(Boolean(isReplay));
  S.ai = null;
}

function fmtThinkDur(ms) {
  const n = Number(ms || 0);
  if (!(n > 0)) return '';
  if (n < 1000) return n < 100 ? '<0.1s' : `${(n / 1000).toFixed(1)}s`;
  const sec = Math.round(n / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${s}s`;
}

function setThinkingBlockOpen(rec, open) {
  if (!rec || !rec.box) return;
  const isOpen = Boolean(open);
  rec.box.classList.toggle('open', isOpen);
  if (rec.head) rec.head.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  if (rec.body) rec.body.inert = !isOpen;
}

function createThinkingBlock(streaming, startTs) {
  const isStreaming = Boolean(streaming);
  const box = el('div', 'think' + (isStreaming ? ' streaming' : ''));
  const head = el('button', 'think-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', isStreaming ? 'true' : 'false');

  const title = el('span', 'think-title', isStreaming ? '思考中…' : '思考过程');
  head.appendChild(title);

  const time = el('span', 'think-time', '');
  head.appendChild(time);

  const car = el('span', 'think-car');
  if (window.kimiIcon) car.appendChild(window.kimiIcon('chevron-right'));
  head.appendChild(car);

  const body = el('div', 'think-body');
  body.inert = !isStreaming;
  const inner = el('div', 'think-body-inner');
  const tx = el('pre', 'think-text' + (isStreaming ? ' empty-wait' : ''), isStreaming ? '正在接收思考内容…' : '');
  inner.appendChild(tx);
  body.appendChild(inner);

  box.appendChild(head);
  box.appendChild(body);

  const rec = {
    box, head, title, time, body, el: tx,
    raw: '',
    streaming: isStreaming,
    isReplay: !isStreaming,
    durationMs: 0,
    startedAt: startTs || Date.now(),
    timer: null,
    trTimer: null,
    userOpened: false,
    userToggled: false,
    showOriginal: false,
    translatedPrefix: '',
    committedOffset: 0,
    trInFlight: false,
    pendingFlush: false,
    trRetryCount: 0,
    trStatus: 'idle',
  };
  box._thinkRec = rec;
  setThinkingBlockOpen(rec, isStreaming);

  head.addEventListener('click', () => {
    const willOpen = !box.classList.contains('open');
    setThinkingBlockOpen(rec, willOpen);
    rec.userToggled = true;
    rec.userOpened = willOpen;
    if (S.thought && S.thought.box === box) S.thought.userOpened = willOpen;
    if (willOpen) {
      if (UI.translateThinking !== false && !rec.showOriginal && !isAlreadyInTargetLang(rec.raw) && ((rec.committedOffset || 0) < (rec.raw || '').length || rec.trStatus === 'failed')) {
        if (rec.trTimer) { clearTimeout(rec.trTimer); rec.trTimer = null; }
        rec.trRetryCount = 0;
        pumpThoughtTranslation(rec, !rec.streaming);
      }
      scrollBottom();
    } else if (UI.translateThinking !== false && !rec.showOriginal && (rec.trStatus === 'failed' || rec.trStatus === 'error') && !isAlreadyInTargetLang(rec.raw)) {
      // 已展开但翻译失败的块被点击收起时也立即重试一次，不必反复展开收起碰运气
      if (rec.trTimer) { clearTimeout(rec.trTimer); rec.trTimer = null; }
      rec.trRetryCount = 0;
      pumpThoughtTranslation(rec, !rec.streaming);
    }
  });

  if (isStreaming) {
    const tick = () => {
      if (!rec.streaming) return;
      const d = fmtThinkDur(Date.now() - rec.startedAt);
      rec.time.textContent = d || '';
    };
    tick();
    rec.timer = setInterval(tick, 1000);
  }
  return rec;
}

function ensureStreamingThinkingBlock() {
  if (S.thought && S.thought.streaming) {
    const thEl = $('thread');
    if (thEl && S.thought.box.parentElement === thEl) {
      const next = S.thought.box.nextElementSibling;
      if (next && next !== liveStatusEl) {
        appendToThreadHost(S.thought.box);
      }
    }
    return S.thought;
  }
  breakAi(false);
  const rec = createThinkingBlock(true, Date.now());
  appendToThreadHost(rec.box);
  sealPhaseBeforeThink(rec.box);
  S.phaseFoldAnchor = { thinkBox: rec.box, turnNode: getCurrentTurnScope(threadHost()).turnNode };
  S.thought = rec;
  scrollBottom();
  return rec;
}

function finishThoughtPhase(isReplay) {
  const th = S.thought;
  if (!th) return;
  if (th.timer) { clearInterval(th.timer); th.timer = null; }
  if (th.trTimer) { clearTimeout(th.trTimer); th.trTimer = null; }
  th.streaming = false;
  flushThought(true);
  if (!String(th.raw || '').trim()) {
    th.box.remove();
    S.thought = null;
    return;
  }
  th.box.classList.remove('streaming');
  th.title.textContent = '思考过程';
  const durMs = (isReplay || th.isReplay) ? Number(th.durationMs || 0) : (Date.now() - (th.startedAt || Date.now()));
  const dur = (durMs > 0 && durMs < 1800000) ? fmtThinkDur(durMs) : '';
  th.time.textContent = dur ? `· ${dur}` : '';
  if (!isReplay && UI.translateThinking !== false && !th.showOriginal && !isAlreadyInTargetLang(th.raw) && (th.committedOffset || 0) < (th.raw || '').length) {
    th.trRetryCount = 0;
    pumpThoughtTranslation(th, true);
  }
  // 思考过程仅在思考中自动展开详情；不足 1 秒的短思考稍作停留再收回，避免看起来像「未思考直接秒回」
  const elapsedMs = Date.now() - (th.startedAt || Date.now());
  const holdMs = (!isReplay && !th.isReplay && !th.userToggled && elapsedMs < 1000) ? (900 - elapsedMs) : 0;
  const collapse = () => {
    if (!th.userToggled && th.box.isConnected) {
      const sc = $('scroll');
      if (sc && sc._pinBottom === false && $('thread')?.contains(th.box)) {
        preserveScrollAnchor(sc, () => setThinkingBlockOpen(th, false), { excludeNodes: [th.box] });
      } else {
        setThinkingBlockOpen(th, false);
      }
    }
  };
  if (holdMs > 0) setTimeout(collapse, holdMs);
  else collapse();
  S.thought = null;
}

let aiFrame = null;
let aiTimer = null;
let aiFrameLastAt = 0;

function renderAi(force) {
  if ((aiFrame || aiTimer) && !force) return;
  const paint = () => {
    aiFrame = null;
    aiTimer = null;
    if (!S.ai) return;
    aiFrameLastAt = performance.now();
    S.ai.el.innerHTML = md(S.ai.raw);
    scrollBottom();
  };
  if (force) {
    if (aiTimer) { clearTimeout(aiTimer); aiTimer = null; }
    if (aiFrame) { cancelAnimationFrame(aiFrame); aiFrame = null; }
    paint();
    return;
  }
  const minGap = typeof window.__agyGetFrameIntervalMs === 'function' ? window.__agyGetFrameIntervalMs() : (1000 / 120);
  const waitMs = Math.max(0, minGap - (performance.now() - aiFrameLastAt));
  if (waitMs > 2) {
    aiTimer = setTimeout(() => { aiTimer = null; aiFrame = requestAnimationFrame(paint); }, waitMs);
  } else {
    aiFrame = requestAnimationFrame(paint);
  }
}

function ensureAi(ts) {
  const host = threadHost();
  const aiHost = S.ai?.wrap ? (S.ai.wrap.parentNode || S.ai.wrap.parentElement) : null;
  if (S.ai && S.ai.wrap && (!host ? S.ai.wrap.isConnected !== false : aiHost === host)) {
    return S.ai;
  }
  if (S.ai) {
    renderAi(true);
    S.ai = null;
  }
  const wrap = el('div', 'a-msg-wrap');
  const aiMsgId = 'ai-' + (++attSeq) + '-' + Date.now().toString(36);
  wrap.dataset.aiMsgId = aiMsgId;
  const box = el('div', 'msg-ai');
  wrap.appendChild(box);
  appendToThreadHost(wrap);
  const rec = { el: box, wrap, raw: '', ts: Number(ts) || Date.now() };
  S.ai = rec;
  S.lastAiEl = wrap;
  return S.ai;
}


function summarizeErrorNotice(raw) {
  const s = String(raw || '').trim();
  if (/usage limit|quota|exhausted|资源耗尽|额度.*(?:耗尽|用尽)|rate.?limit|429|too many requests/i.test(s)) {
    return '当前模型额度已用尽或触发限流，请查看右下角额度面板；这不是工作区断线';
  }
  if (/并发|风控|泄露|未授权分发|访问受限|解封|封禁|concurrency|risk.?control|suspended|banned|blocked/i.test(s)) {
    return s.length > 260 ? s.slice(0, 260) + '…' : s;
  }
  if (/ACP connection closed|进程已退出/i.test(s)) return '会话连接已断开，历史已保留；重新发送会自动恢复会话';
  if (/API error.*EOF|ECONNRESET|socket hang up/i.test(s)) return '模型网络连接中断；未开始的安全请求会自动重试，已有内容会保留';
  if (/401|403|unauthorized|auth/i.test(s)) {
    const clean = s.replace(/\s+/g, ' ').trim();
    if (/[\u4e00-\u9fa5]/.test(clean) && clean.length <= 260) return clean;
    return '鉴权失败，请检查账号登录或模型 API Key' + (clean ? `（${clean.slice(0, 140)}${clean.length > 140 ? '…' : ''}）` : '');
  }
  if (/timeout|timed out/i.test(s)) return '请求超时，请检查网络或代理设置后重试';
  if (s.length > 260) return s.slice(0, 260) + '…';
  return s || '请求发生异常';
}

function mountCompactionNode(node, ev, isReplay = false) {
  if (!isReplay && ev?.preTurn && ev?.insertBeforeMsgId) {
    const host = threadHost();
    const targetMsgId = String(ev.insertBeforeMsgId);
    const targetTurn = [...host.children].find(
      (ch) => ch?.classList?.contains('u-turn') && String(ch.dataset?.msgId || '') === targetMsgId,
    );
    if (targetTurn) {
      host.insertBefore(node, targetTurn);
      scrollBottom();
      return;
    }
  }
  appendToThreadHost(node);
  scrollBottom();
}

function renderTurnNotice(kind, rawMsg, simpleOnly, extra) {
  const kindStr = String(kind || 'err');
  const isCompact = kindStr.split(/\s+/).includes('compact');
  const box = el('div', 'turn-notice ' + kindStr + (isCompact ? ' compact-banner' : ''));
  const showRawDirectly = Boolean(simpleOnly || kindStr.startsWith('info'));
  const msg = showRawDirectly ? String(rawMsg || '').trim() : summarizeErrorNotice(rawMsg);
  mountTurnNoticeReact(box, kindStr, msg);
  if (extra && typeof extra === 'object' && extra.insertBeforeMsgId) {
    mountCompactionNode(box, extra, Boolean(extra.isReplay));
    return;
  }
  appendToThreadHost(box);
  scrollBottom();
}

/**
 * 自动续接分隔提示：模型单步输出撞到上限被截断、系统自动补一句「接着做」时，
 * 在对话里插一条细分隔线，让「这段为什么断了」一眼可见。
 */
function renderAutoContinueMarker(ev, isReplay) {
  breakAi(Boolean(isReplay));
  const row = el('div', 'auto-continue');
  row.appendChild(el('span', 'ac-line'));
  const round = Number(ev?.round || 0);
  const limit = Number(ev?.limit || 0);
  row.appendChild(el('span', 'ac-text', round > 0 && limit > 0
    ? `模型输出达到上限 · 已自动接续 ${round}/${limit}`
    : '模型输出达到上限 · 已自动接续'));
  row.appendChild(el('span', 'ac-line'));
  appendToThreadHost(row);
  if (!isReplay) scrollBottom();
}

/**
 * 原地交接卡：压缩后直接在当前会话里展示交接单（不新开会话），
 * 可展开核对摘要内容，并支持一键撤销回原上下文。
 */
function applyCompactionCountEvent(ev = {}) {
  if (!ev || ev.stage === 'prune') return;
  if (ev.compactionStats && typeof ev.compactionStats === 'object' && Number.isFinite(Number(ev.compactionStats.count))) {
    S.compactionStats = ev.compactionStats;
  } else if (ev.compactionCount != null && Number.isFinite(Number(ev.compactionCount))) {
    const prev = S.compactionStats || { count: 0, auto: 0, manual: 0, last: null };
    S.compactionStats = { ...prev, count: Math.max(0, Number(ev.compactionCount)) };
  } else {
    return;
  }
  if (typeof renderStatsLine === 'function') renderStatsLine();
}

function renderCompactionHandoverCard(ev, isReplay = false) {
  const box = el('div', 'turn-notice info compact compact-banner handover-card');
  if (ev.compactionId) box.dataset.compactionId = String(ev.compactionId);
  mountCompactionHandoverCardReact(box, ev);
  mountCompactionNode(box, ev, isReplay);
}

function ensureLiveWorkingUi(phase) {
  S.lastLiveEventAt = performance.now();
  if (!S.busy) {
    setBusy(true);
    startLiveStatus(phase || 'waiting');
  } else {
    if (!liveStatusEl || !liveStatusEl.isConnected || liveStatusEl.classList.contains('idle')) {
      startLiveStatus(phase || 'waiting');
    }
    if (S.sid) {
      const row = lastSessions.find((x) => x.id === S.sid);
      if (row && !row.busy) syncSidebarSessionStatus(S.sid, { busy: true });
    }
  }
  keepLiveStatusAtBottom();
}

function onEvent(ev, isReplay, opts) {
  if (!isReplay && ev && Number.isFinite(Number(ev._seq)) && Number(ev._seq) > 0) {
    const seq = Number(ev._seq);
    if (ev.t !== 'sync' && ev.t !== 'heartbeat' && ev.t !== 'ping' && seq <= Number(S.lastServerEventSeq || 0)) return;
    S.lastServerEventSeq = Math.max(Number(S.lastServerEventSeq || 0), seq);
  }
  if (!isReplay && ev && (ev.t === 'chunk' || ev.t === 'thought' || ev.t === 'tool' || ev.t === 'tool_update' || ev.t === 'plan' || ev.t === 'phase' || ev.t === 'subagent_event' || ev.t === 'notify')) {
    S.lastLiveEventAt = performance.now();
  }
  const evTs = Number(ev?.ts || 0);
  if (isReplay && evTs > 0) {
    S._replayLastTs = evTs;
  }
  switch (ev.t) {
    case 'ping': {
      if (isReplay) break;
      if (ev.bootId) {
        if (S.bootId && S.bootId !== ev.bootId) {
          S.bootId = ev.bootId;
          window.__agyNotifyGatewayBootChanged?.(ev.bootId);
          loadState({ preserveModel: true }).catch(() => {});
        } else if (!S.bootId) {
          S.bootId = ev.bootId;
        }
      }
      const nowPerf = performance.now();
      const stopHold = isLocalStopHeld(S.sid, nowPerf);
      const inGrace = Boolean(
        S.busy && !stopHold && (
          (S.tSend && (nowPerf - S.tSend) < 5000)
          || (S.lastLiveEventAt && (nowPerf - S.lastLiveEventAt) < 6000)
        ),
      );
      const srvSeq = Number(ev.eventSeq || 0);
      const locSeq = Number(S.lastServerEventSeq || 0);
      if (S.sid && ((srvSeq > 0 && srvSeq > locSeq) || (ev.turnBusy === false && S.busy && !inGrace && !stopHold))) {
        syncActiveSessionSnapshot(S.sid).catch(() => {});
      }
      break;
    }
    case 'sync':
    case 'heartbeat': {
      if (isReplay) break;
      if (ev.bootId) {
        if (S.bootId && S.bootId !== ev.bootId) {
          S.bootId = ev.bootId;
          window.__agyNotifyGatewayBootChanged?.(ev.bootId);
          loadState({ preserveModel: true }).catch(() => {});
        } else if (!S.bootId) {
          S.bootId = ev.bootId;
        }
      }
      if (Array.isArray(ev.queue)) {
        S.queue = ev.queue;
        if (ev.queuePaused !== undefined) S.queuePaused = Boolean(ev.queuePaused);
        if (ev.waitingOn) S.waitingOn = ev.waitingOn;
        renderQueueBar();
      }
      if (ev.livePhase && S.busy && !isReplay && ev.livePhase.phase) {
        setLiveStatusPhase(ev.livePhase.phase, ev.livePhase.detail || '', ev.livePhase.startedAt);
      }
      const nowPerf = performance.now();
      const stopHold = isLocalStopHeld(S.sid, nowPerf);
      const inGrace = Boolean(
        S.busy && !stopHold && (
          (S.tSend && (nowPerf - S.tSend) < 5000)
          || (S.lastLiveEventAt && (nowPerf - S.lastLiveEventAt) < 6000)
        ),
      );
      const srvBusy = Boolean(ev.turnBusy);
      const srvSubCnt = Number(ev.runningSubagents || 0);
      const srvAnyBusy = Boolean(ev.busy || srvBusy || srvSubCnt > 0);
      if (S.sid) {
        const { keepBgBusy, heldSubCnt } = stopHold ? localStopHeldState() : { keepBgBusy: false, heldSubCnt: 0 };
        syncSidebarSessionStatus(S.sid, {
          busy: stopHold ? keepBgBusy : (inGrace ? true : srvAnyBusy),
          runningSubagents: stopHold ? heldSubCnt : srvSubCnt,
          awaitingKind: stopHold ? null : (ev.awaitingKind || null),
        });
      }
      if (srvBusy && !stopHold) {
        if (!S.busy) setBusy(true);
        if (!liveStatusEl || !liveStatusEl.isConnected || liveStatusEl.classList.contains('idle')) {
          startLiveStatus('waiting');
        } else {
          keepLiveStatusAtBottom();
        }
      } else if (stopHold) {
        if (S.busy) setBusy(false);
      } else if (srvSubCnt > 0) {
        if (S.busy && !inGrace) setBusy(false);
        setLiveStatusPhase('bg_subagent');
      } else if (!srvBusy && S.busy && !inGrace) {
        // Server finished while we missed `done` — catch up immediately
        syncActiveSessionSnapshot(S.sid).catch(() => {});
        break;
      } else if (!srvBusy && !S.busy && !inGrace && liveStatusEl && liveStatusEl.isConnected && !liveStatusEl.classList.contains('idle')) {
        // 服务端与本地均已空闲但界面仍残留非 idle 的「工作中…」指示条时，立刻收口清空
        finishLiveStatusIdle();
      }
      const srvSeq = Number(ev.eventSeq || 0);
      const locSeq = Number(S.lastServerEventSeq || 0);
      const srvEvCnt = Number(ev.eventCount || 0);
      const locEvCnt = Number(S.lastServerEventCount || 0);
      const seqAuthoritative = srvSeq > 0 && locSeq > 0;
      if (seqAuthoritative && locSeq >= srvSeq) {
        if (srvEvCnt > locEvCnt) S.lastServerEventCount = srvEvCnt;
        if (ev.eventDigest) S.lastServerEventDigest = String(ev.eventDigest);
      } else if ((srvSeq > 0 && srvSeq > locSeq) || (!seqAuthoritative && srvEvCnt > 0 && srvEvCnt > locEvCnt && ev.t === 'sync')) {
        // Authoritative sequence gap (or restart fallback count gap) detected — catch up immediately
        syncActiveSessionSnapshot(S.sid).catch(() => {});
      } else if (ev.eventDigest) {
        S.lastServerEventDigest = String(ev.eventDigest);
      }
      break;
    }
    case 'user': {
      S.phaseFoldAnchor = null;
      const userRawText = ev.rawText !== undefined ? ev.rawText : (ev.text || '');
      const isHiddenSys = isHiddenAutoResumeUser(ev, userRawText);
      if (isReplay) {
        breakAi(true);
        threadHost().appendChild(makeUserTurn(ev.text || '', ev.ts, userRawText, {
          msgId: ev.msgId || '',
          isGoalAuto: Boolean(ev.isGoalAuto),
          isAutoResume: Boolean(ev.isAutoResume),
          hidden: Boolean(ev.hidden),
          quote: ev.quote || null,
          reviewPack: ev.reviewPack || null,
          images: Array.isArray(ev.images) ? ev.images : [],
          files: Array.isArray(ev.files) ? ev.files : [],
        }));
        scrollBottom(true);
      } else {
        // 仅在真正的人类新回合时解除本轮浏览器屏蔽；提问回答/子代理回报/目标续跑等隐藏事件不覆盖用户点 × 的决定
        if (!isHiddenSys) S.browserAutoOpenSuppressedInTurn = false;
        const existingById = ev.msgId
          ? $('thread').querySelector(`.u-turn[data-msg-id="${CSS.escape(String(ev.msgId))}"]`)
          : null;
        if (existingById) {
          delete existingById.dataset.pending;
          if (ev.ts) existingById.dataset.ts = String(ev.ts);
          ensureLiveWorkingUi('waiting');
          if (!isHiddenSys && $('scroll')?._pinBottom !== false) scrollBottom(true);
          updateTurnOutline();
          break;
        }
        const pendingTurns = isHiddenSys ? [] : $('thread').querySelectorAll('.u-turn[data-pending="1"]');
        const lastTurn = pendingTurns.length ? pendingTurns[pendingTurns.length - 1] : null;
        if (lastTurn) {
          delete lastTurn.dataset.pending;
          if (ev.msgId) lastTurn.dataset.msgId = String(ev.msgId);
          if (Array.isArray(ev.images) && ev.images.length) lastTurn._turnImages = ev.images;
          if (Array.isArray(ev.files) && ev.files.length) lastTurn._turnFiles = ev.files;
          if (ev.ts) {
            lastTurn.dataset.ts = String(ev.ts);
            const mt = lastTurn.querySelector('.msg-time');
            if (mt) mt.textContent = fmtMsgTime(ev.ts);
            else {
              const um = lastTurn.querySelector('.u-meta');
              if (um) um.appendChild(el('span', 'msg-time', fmtMsgTime(ev.ts)));
            }
          }
          ensureLiveWorkingUi('waiting');
          if (!isHiddenSys && $('scroll')?._pinBottom !== false) scrollBottom(true);
        } else {
          breakAi(false);
          clearLiveStatus();
          const node = makeUserTurn(ev.text || '', ev.ts, userRawText, {
            msgId: ev.msgId || '',
            isGoalAuto: Boolean(ev.isGoalAuto),
            isAutoResume: Boolean(ev.isAutoResume),
            hidden: Boolean(ev.hidden),
            quote: ev.quote || null,
            images: Array.isArray(ev.images) ? ev.images : [],
            files: Array.isArray(ev.files) ? ev.files : [],
          });
          $('thread').appendChild(node);
          showThread(true);
          S.ai = null;
          S.lastAiEl = null;
          cancelActiveThoughtTimer();
          S.thought = null;
          S.tSend = performance.now();
          S.tPromptSent = S.tSend;
          S.firstAt = 0;
          S.doneAt = 0;
          S.doneUsage = null;
          setBusy(true);
          beginLiveTurnMetric();
          startLiveStatus('waiting');
          if (!isHiddenSys && $('scroll')?._pinBottom !== false) scrollBottom(true);
        }
        updateTurnOutline();
      }
      break;
    }
    case 'ctx_compacting': {
      if (isReplay) break;
      if (ev.active === false) {
        setCtxCompacting(false, ev);
        resetCompactLiveStatus();
        break;
      }
      setCtxCompacting(true, ev);
      const cmpDetail = ev.detail || (ev.source === 'manual'
        ? (ev.native ? '正在压缩上下文（内核原生压缩），请稍候…' : '正在压缩上下文，请稍候…')
        : (ev.native ? '正在自动压缩上下文，请稍候…' : '正在旁路压缩早期上下文…'));
      setLiveStatusPhase('compacting', cmpDetail, ev.ts);
      keepLiveStatusAtBottom();
      break;
    }
    case 'ctx_compacted': {
      applyCompactionCountEvent(ev);
      breakAi(isReplay);
      if (!isReplay) {
        applyCtxCompactedEvent(ev);
        resetCompactLiveStatus();
      }
      if (ev.undone) {
        renderTurnNotice('info compact', '上下文压缩已撤销，早期对话已恢复', true);
        break;
      }
      const b = fmtCount(ev.before || 0);
      const a = fmtCount(ev.after || 0);
      let label = ev.method === 'kernel' ? '底层内核已自动压缩' : '上下文已自动压缩';
      if (ev.stage === 'prune') {
        const cnt = Number(ev.prunedCount || 0);
        label = cnt > 0 ? `已轻量剪枝 ${cnt} 条早期工具输出（保留全部对话）` : '已轻量剪枝早期工具输出';
      } else if (ev.source === 'manual') {
        label = ev.method === 'llm' ? '上下文已智能压缩（AI 交接单）' : '上下文已手动压缩';
      } else if (ev.method === 'llm') {
        label = '上下文已自动智能压缩（AI 交接单）';
      }
      if (ev.stage !== 'prune' && (String(ev.summary || '').trim() || ev.method === 'native')) {
        renderCompactionHandoverCard(ev, isReplay);
      } else {
        renderTurnNotice('info compact', `${label}：${b} → ${a} tokens`, true, {
          preTurn: Boolean(ev.preTurn),
          insertBeforeMsgId: ev.insertBeforeMsgId || '',
          isReplay,
        });
      }
      if (!isReplay && S.busy) keepLiveStatusAtBottom();
      break;
    }
    case 'review_annotations': {
      if (isReplay) break;
      window.AgyReview?.setSessionState?.(S.sid, ev.annotations, ev.summary);
      break;
    }
    case 'queue': {
      const incomingQ = Array.isArray(ev.queue) ? ev.queue : [];
      const pendingLocal = (Array.isArray(S.queue) ? S.queue : []).filter((x) => x && x.pending);
      S.queue = pendingLocal.length ? [...incomingQ, ...pendingLocal] : incomingQ;
      if (ev.paused !== undefined) S.queuePaused = Boolean(ev.paused);
      else if (!S.queue.length) S.queuePaused = false;
      if (ev.waitingOn) S.waitingOn = ev.waitingOn;
      renderQueueBar();
      break;
    }
    case 'steps':
      S.steps = Array.isArray(ev.steps) ? ev.steps : [];
      if (!isReplay) renderStepsDock();
      break;
    case 'quota_hint':
      if (!isReplay) refreshQuota(false).catch(() => {});
      break;
    case 'goal':
      S.goal = ev.goal || null;
      renderGoalBar();
      break;
    case 'phase':
      if (!isReplay) {
        if (!S.busy) setBusy(true);
        setLiveStatusPhase(ev.phase, ev.detail, ev.startedAt);
      }
      break;
    case 'awaiting':
      if (!isReplay && S.sid) {
        syncSidebarSessionStatus(S.sid, { awaitingKind: ev.awaitingKind || null });
      }
      break;
    case 'chunk': {
      const txt = String(ev.text || '');
      const trimmed = txt.trim();
      if (!S.ai && !trimmed) break;
      if (!S.ai && /^(?:⚠️\s*)?API error\s*\(attempt/i.test(trimmed)) {
        finishThoughtPhase(Boolean(isReplay));
        renderTurnNotice('warn', trimmed.replace(/^⚠️\s*/, ''));
        if (!isReplay) ensureLiveWorkingUi('retrying');
        break;
      }
      finishThoughtPhase(Boolean(isReplay));
      if (!isReplay) {
        const now = performance.now();
        if (!S.firstAt) S.firstAt = now;
        recordLiveStreamSample(txt);
      }
      ensureAi(ev.ts).raw += txt;
      renderAi(isReplay);
      if (!isReplay) {
        ensureLiveWorkingUi('waiting');
      }
      break;
    }
    case 'thought': {
      if (!String(ev.text || '').trim() && !S.thought) break;
      if (isReplay) {
        if (!S.thought || S.thought.streaming) {
          breakAi(true);
          const rec = createThinkingBlock(false, ev.ts || Date.now());
          rec.durationMs = Number(ev.durationMs || 0);
          appendToThreadHost(rec.box);
          sealPhaseBeforeThink(rec.box);
          S.phaseFoldAnchor = { thinkBox: rec.box, turnNode: getCurrentTurnScope(threadHost()).turnNode };
          S.thought = rec;
        }
        S.thought.raw += ev.text;
        if (ev.durationMs) S.thought.durationMs = Number(ev.durationMs);
        flushThought(true);
      } else {
        const th = ensureStreamingThinkingBlock();
        th.raw += ev.text;
        th.trRetryCount = 0;
        flushThought(false);
        recordLiveStreamSample(ev.text);
        ensureLiveWorkingUi('waiting');
      }
      break;
    }
    case 'tool':
      // Tool calls separate interim commentary from the following answer.
      breakAi(Boolean(isReplay));
      renderTool(ev);
      if (!isReplay && !isBrowserToolEvent(ev) && S.browserActiveInTurn) {
        if (typeof finishBrowserPhaseIfIdle === 'function') finishBrowserPhaseIfIdle();
      }
      trackBrowserToolEvent(ev, Boolean(isReplay));
      if (!isReplay) {
        const st = String(ev.status || 'running').toLowerCase();
        const isRunningTool = st !== 'completed' && st !== 'failed' && st !== 'error' && st !== 'cancelled';
        if (isRunningTool || S.busy) ensureLiveWorkingUi('waiting');
      }
      break;
    case 'tool_update':
      updateTool(ev);
      trackBrowserToolEvent(ev, Boolean(isReplay));
      if (!isReplay) {
        const st = String(ev.status || '').toLowerCase();
        const isRunningTool = st === 'running' || st === 'in_progress' || st === 'pending';
        if (isRunningTool || S.busy) ensureLiveWorkingUi('waiting');
      }
      break;
    case 'step_meta':
      renderStepMeta(ev);
      if (!isReplay) {
        recordLiveStepMeta(ev.meta);
        if (S.busy) keepLiveStatusAtBottom();
      }
      break;
    case 'plan':
      finishThoughtPhase(Boolean(isReplay));
      renderPlan(ev.entries || []);
      if (!isReplay && S.busy) keepLiveStatusAtBottom();
      break;
    case 'perm':
      finishThoughtPhase(Boolean(isReplay));
      if (!isReplay) {
        if (ev.chosenOptionId === undefined && S.sid) syncSidebarSessionStatus(S.sid, { awaitingKind: 'approve' });
        sendSystemNotify('反重力 · 等待审批', ev.title || '有工具等待你的授权', {
          sessionId: S.sid,
          sessionTitle: S.currentTitle || '会话',
        });
      }
      renderPerm(ev, Boolean(isReplay));
      if (!isReplay && S.busy) keepLiveStatusAtBottom();
      break;
    case 'perm_update':
      if (typeof updatePermCard === 'function') updatePermCard(ev.permId, ev.optionId);
      break;
    case 'ask':
      finishThoughtPhase(Boolean(isReplay));
      if (!isReplay) {
        if (ev.chosenAnswer == null && S.sid) syncSidebarSessionStatus(S.sid, { awaitingKind: 'answer' });
        sendSystemNotify('反重力 · 待回答', ev.question || '有提问等待你的回答', {
          sessionId: S.sid,
          sessionTitle: S.currentTitle || '会话',
        });
      }
      renderAsk(ev, isReplay);
      if (!isReplay && S.busy) keepLiveStatusAtBottom();
      break;
    case 'plan_approval':
      finishThoughtPhase(Boolean(isReplay));
      if (!isReplay && ev.status === 'pending') {
        if (S.sid) syncSidebarSessionStatus(S.sid, { awaitingKind: 'approve' });
        sendSystemNotify('反重力 · 计划待批准', ev.title || '实施计划已生成，等待你批准执行', {
          sessionId: S.sid,
          sessionTitle: S.currentTitle || '会话',
        });
      }
      if (typeof renderPlanApprovalEvent === 'function') renderPlanApprovalEvent(ev, Boolean(isReplay));
      if (!isReplay && S.busy) keepLiveStatusAtBottom();
      break;
    case 'plan_approval_update':
      if (typeof handlePlanApprovalUpdate === 'function') handlePlanApprovalUpdate(ev);
      break;
    case 'notify':
      finishThoughtPhase(Boolean(isReplay));
      renderNotifyCard(ev, isReplay);
      if (!isReplay && S.busy) keepLiveStatusAtBottom();
      break;
    case 'notice':
      finishThoughtPhase(Boolean(isReplay));
      renderTurnNotice(ev.kind || 'info', ev.message || ev.text || '');
      if (!isReplay && S.busy) keepLiveStatusAtBottom();
      break;
    case 'auto_continue':
      renderAutoContinueMarker(ev, Boolean(isReplay));
      if (!isReplay && S.busy) keepLiveStatusAtBottom();
      break;
    case 'ask_answered':
      if (typeof handleAskAnsweredUpdate === 'function') handleAskAnsweredUpdate(ev);
      break;
    case 'ask_dismiss':
      if (ev.askId) {
        const idx = askQueue.findIndex((x) => x.askId === ev.askId);
        if (idx >= 0) {
          const gk = askGroupKey(askQueue[idx]);
          askQueue.splice(idx, 1);
          askUiDrafts.delete(ev.askId);
          if (gk) { askBatchProgress.delete(gk); askBatchAnswers.delete(gk); }
          renderActiveAskDock();
        }
      }
      break;
    case 'subagent':
      finishThoughtPhase(Boolean(isReplay));
      if (ev.subagent) {
        upsertSubagentRecord(ev.subagent, { preferExisting: Boolean(isReplay) });
        renderSubagentCard(ev.subagent, Boolean(isReplay));
        renderBgAgentsBar();
        if (!isReplay && S.sid) {
          syncSidebarSessionStatus(S.sid, { busy: true, runningSubagents: [...S.subagents.values()].filter((x) => x.status === 'running').length });
        }
      }
      if (typeof syncCtxCompactBtnState === 'function') syncCtxCompactBtnState();
      if (!isReplay && S.busy) keepLiveStatusAtBottom();
      break;
    case 'subagent_update':
      if (ev.subagent) {
        upsertSubagentRecord(ev.subagent);
        updateSubagentCard(ev.subagent);
        renderBgAgentsBar();
        if (!isReplay && S.sid) {
          const runCnt = [...S.subagents.values()].filter((x) => x.status === 'running').length;
          syncSidebarSessionStatus(S.sid, { busy: Boolean(S.busy || runCnt > 0), runningSubagents: runCnt });
          if (!S.busy) {
            if (hasRunningBgSubagents()) setLiveStatusPhase('bg_subagent');
            else if (liveStatusEl && !liveStatusEl.classList.contains('idle')) finishLiveStatusIdle();
          }
          if (ev.subagent.status !== 'running' && typeof settleBrowserOps === 'function') {
            settleBrowserOps({ subId: ev.subagent.id, status: ev.subagent.status || 'completed' });
          }
          if (!S.busy) {
            if (runCnt === 0 && typeof handleBrowserTaskEnded === 'function') handleBrowserTaskEnded();
            else {
              updateBrowserLiveDomInPlace();
              if (runCnt === 0) scheduleBrowserPanelAutoClose(1200);
            }
          }
          if (typeof syncCtxCompactBtnState === 'function') syncCtxCompactBtnState();
          syncSendReady();
          if (Array.isArray(S.queue) && S.queue.length > 0) renderQueueBar();
        }
        if (!isReplay && ev.subagent.background && ev.subagent.status === 'completed') {
          toast(`子代理已完成：${ev.subagent.description}`);
        }
        if (S.rightTab === 'agent' && S.activeSubagentId === ev.subagent.id && !$('rightPanel').hidden) {
          syncRightSubagentHeader(ev.subagent);
        }
      }
      break;
    case 'subagent_event':
      if (ev.agentId && ev.ev) {
        onSubagentLiveEvent(ev.agentId, ev.ev);
        if (ev.ev.t === 'tool' || ev.ev.t === 'tool_update') {
          trackBrowserToolEvent(ev.ev, false, ev.agentId);
        }
      }
      break;
    case 'usage': setCtxUsage(ev.raw); break;
    case 'mode':
      if (ev.modeId) { S.modeId = ev.modeId; paintMode(); }
      break;
    case 'commands':
      if (Array.isArray(ev.commands)) {
        S.commands = ev.commands;
      }
      break;
    case 'config':
      if (!S._modelSyncInFlight) {
        if (String(S.modelId || '').startsWith('custom:')) {
          // 自定义模型只接受其支持档位内的非空推送，防止空/不支持档位触发回退默认档改写当前选择
          const curEffs = (S.bases.find((b) => b.base === S.base)?.efforts || []).map((e) => e.effort);
          if (ev.thought && curEffs.includes(ev.thought) && ev.thought !== S.effort) {
            syncModelFromId(S.modelId, ev.thought);
          }
        } else if (ev.model) {
          syncModelFromId(ev.model, ev.thought || undefined);
        }
      }
      break;
    case 'title':
      setWsName(ev.title);
      refreshSessions().catch(() => {});
      break;
    case 'done':
      S.doneUsage = ev.usage || null;
      S.lastDoneEv = ev;
      if (!isReplay) clearLiveTurnMetric();
      if ((!isReplay || !S.serverMetricTurnsLoaded) && !opts?.skipMetricPush && ev.meta && (ev.meta.ttftMs != null || ev.meta.decodeTokens > 0 || ev.meta.outTokens > 0)) {
        S.metricTurns.push(ev.meta);
      }
      renderStatsLine();
      finish(isReplay, ev);
      if (!isReplay) {
        window.AgyReview?.scheduleRefresh?.();
        const uPop = $('usagePopover');
        if (uPop && !uPop.hidden) {
          if (typeof refreshLocalTokenUsage === 'function') refreshLocalTokenUsage().catch(() => {});
          if (typeof refreshQuota === 'function') refreshQuota(false).catch(() => {});
        }
      }
      break;
    case 'server_restarting':
      if (!isReplay && !window.__agyIsGatewayRestartPending?.()) {
        toast('网关重启中，将自动重连…', { tone: 'info' });
      }
      break;
    case 'error':
      breakAi(isReplay);
      renderTurnNotice('err', ev.message, false, { isReplay });
      if (!isReplay && !S.busy) {
        S.browserActiveInTurn = false;
        if (typeof settleBrowserOps === 'function') settleBrowserOps({ mainOnly: true, status: 'failed' });
        if (typeof handleBrowserTaskEnded === 'function') handleBrowserTaskEnded();
        clearLiveTurnMetric();
        renderStatsLine();
        if (!hasRunningBgSubagents()) finishLiveStatusIdle();
      }
      break;
    case 'closed':
      finishThoughtPhase(Boolean(isReplay));
      S.lastLiveEventAt = 0;
      S.tSend = 0;
      clearLiveTurnMetric();
      setBusy(false);
      S.browserActiveInTurn = false;
      if (!isReplay) {
        if (typeof settleBrowserOps === 'function') settleBrowserOps({ mainOnly: true, status: 'cancelled' });
        if (typeof handleBrowserTaskEnded === 'function') handleBrowserTaskEnded();
      }
      renderStatsLine();
      if (!isReplay && S.sid) {
        const keepAwait = typeof currentAwaitingKindFromUi === 'function' ? currentAwaitingKindFromUi() : null;
        syncSidebarSessionStatus(S.sid, { busy: false, turnBusy: false, runningSubagents: 0, awaitingKind: keepAwait });
      }
      setStatus('会话已关闭', true);
      break;
    default: break;
  }
}


function getAiFrame() { return aiFrame; }
function setAiFrame(v) { aiFrame = v; }

export {
  getAiFrame, setAiFrame,
  makeAttachmentPill, makeInlineThumbPill, buildUserImageGallery, stripEdgeImageMentions,
  renderRichUserText, fileBadgeInfo, buildUserTurnRichCopy, makeUserTurn,
  cancelActiveThoughtTimer, breakAi, fmtThinkDur, setThinkingBlockOpen, createThinkingBlock,
  ensureStreamingThinkingBlock, finishThoughtPhase, renderAi, ensureAi,
  summarizeErrorNotice, renderTurnNotice, applyCompactionCountEvent, renderCompactionHandoverCard,
  ensureLiveWorkingUi, onEvent,
};
