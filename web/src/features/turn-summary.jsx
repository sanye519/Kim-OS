import { useEffect, useRef, useState } from 'react';
import { renderReactHost } from '../shared/hosts.js';
import { KimiIcon } from '../shared/icons.jsx';
import { $, el, S, threadHost, scrollBottom, preserveScrollAnchor, fmtMsgTime, makeIconBtn } from '../engine/core.js';
import { appendToThreadHost } from './composer.jsx';
import { breakAi } from './turn-render.jsx';
import { countDiffStats, diffLineStatsExact } from './tools-render.jsx';

/* ── 进展汇报卡片（notify_user，对齐 Kimi Code NotifyUser） ── */
function setNotifyCardOpen(card, open) {
  if (!card) return;
  const nextOpen = Boolean(open);
  if (typeof card._setOpen === 'function') {
    card._setOpen(nextOpen);
    return;
  }
  card.classList.toggle('open', nextOpen);
  const head = card.querySelector('.nc-head');
  const body = card.querySelector('.nc-body');
  if (head) head.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
  if (body) body.inert = !nextOpen;
}

function renderNotifyCard(ev, isReplay) {
  breakAi(Boolean(isReplay));
  const card = el('div', 'notify-card');
  card.dataset.pendingFold = isReplay ? 'false' : 'true';
  mountNotifyCardReact(card, ev, !isReplay);
  appendToThreadHost(card);
  scrollBottom();
}

/* ── 回合改动文件汇总（优先采用后端检查点真实盘面净变动） ── */
const TURN_FILES_PREVIEW = 3;

function normalizeTurnFileKey(rawPath) {
  return String(rawPath || '').trim().replace(/^\/([A-Za-z]:[\\/])/, '$1').replace(/\\/g, '/').replace(/\/+$/, '');
}

function resolveCheckpointOpenPath(baseDir, relPath) {
  const cleanRel = normalizeTurnFileKey(relPath);
  if (!cleanRel) return '';
  if (/^[A-Za-z]:\//.test(cleanRel) || cleanRel.startsWith('/')) return cleanRel;
  const root = normalizeTurnFileKey(baseDir || (typeof activeWorkspaceCwd === 'function' ? activeWorkspaceCwd() : ''));
  if (!root) return cleanRel;
  return `${root}/${cleanRel.replace(/^\/+/, '')}`;
}

function isPathInsideWorkspace(rawPath, wsCwd) {
  const root = normalizeTurnFileKey(wsCwd);
  if (!root) return true;
  const target = normalizeTurnFileKey(rawPath);
  if (!target) return false;
  // Relative paths are already workspace-scoped
  if (!/^[A-Za-z]:\//.test(target) && !target.startsWith('/')) return true;
  const rootLc = root.toLowerCase();
  const targetLc = target.toLowerCase();
  return targetLc.startsWith(rootLc + '/');
}

function toDisplayRelPath(rawPath, wsCwd) {
  const target = normalizeTurnFileKey(rawPath);
  const root = normalizeTurnFileKey(wsCwd);
  if (root && target.toLowerCase().startsWith(root.toLowerCase() + '/')) {
    return target.slice(root.length + 1);
  }
  return target;
}

function collectTurnFileChanges(host) {
  const { scope } = getCurrentTurnScope(host);
  if (!scope.length) return [];
  const wsCwd = typeof activeWorkspaceCwd === 'function' ? activeWorkspaceCwd() : '';
  const byPath = new Map();
  for (const n of scope) {
    if (n.classList?.contains('turn-files') || n.classList?.contains('turn-summary')) continue;
    const lines = n.classList?.contains('tool-line')
      ? [n]
      : (typeof n.querySelectorAll === 'function' ? [...n.querySelectorAll('.tool-line')] : []);
    for (const line of lines) {
      const ev = line._ev || {};
      const st = String(ev.status || '').toLowerCase();
      if (st === 'failed' || st === 'error' || st === 'cancelled') continue;
      const kind = String(ev.kind || '').toLowerCase();
      if (kind !== 'edit' && kind !== 'write' && kind !== 'create' && kind !== 'delete' && kind !== 'move' && kind !== 'rename' && kind !== 'patch') continue;
      const diffs = Array.isArray(ev.diffs) ? ev.diffs : [];
      for (const d of diffs) {
        const rawP = String(d?.path || ev.path || '').trim();
        if (!rawP || !isPathInsideWorkspace(rawP, wsCwd)) continue;
        const relKey = toDisplayRelPath(rawP, wsCwd);
        const mapKey = relKey.toLowerCase();
        const cur = byPath.get(mapKey) || {
          path: relKey,
          openPath: resolveCheckpointOpenPath(wsCwd, rawP),
          added: 0,
          removed: 0,
          action: kind === 'create' ? 'created' : (kind === 'delete' ? 'deleted' : 'modified'),
          canMergeNet: true,
          firstOldText: null,
          lastNewText: null,
        };
        const hasFullTexts = d && d.oldText != null && d.newText != null && d.diff == null;
        if (cur.canMergeNet && hasFullTexts) {
          if (cur.firstOldText === null) cur.firstOldText = String(d.oldText);
          cur.lastNewText = String(d.newText);
        } else {
          if (cur.canMergeNet && cur.firstOldText !== null && cur.lastNewText !== null) {
            const prevNet = typeof diffLineStatsExact === 'function'
              ? diffLineStatsExact(cur.firstOldText, cur.lastNewText)
              : (countDiffStats([{ oldText: cur.firstOldText, newText: cur.lastNewText }]) || { added: 0, removed: 0 });
            cur.added += prevNet.added;
            cur.removed += prevNet.removed;
          }
          cur.canMergeNet = false;
          const st = countDiffStats([d]) || { added: 0, removed: 0 };
          cur.added += st.added;
          cur.removed += st.removed;
        }
        byPath.set(mapKey, cur);
      }
    }
  }
  const out = [];
  for (const cur of byPath.values()) {
    if (cur.canMergeNet && cur.firstOldText !== null && cur.lastNewText !== null) {
      const net = typeof diffLineStatsExact === 'function'
        ? diffLineStatsExact(cur.firstOldText, cur.lastNewText)
        : (countDiffStats([{ oldText: cur.firstOldText, newText: cur.lastNewText }]) || { added: 0, removed: 0 });
      cur.added = net.added;
      cur.removed = net.removed;
      if (cur.added === 0 && cur.removed === 0 && cur.firstOldText === cur.lastNewText) continue;
    }
    out.push({
      path: cur.path,
      openPath: cur.openPath,
      added: cur.added,
      removed: cur.removed,
      action: cur.action,
      binary: false,
    });
  }
  return out;
}

function buildAuthoritativeTurnChanges(source) {
  // 只接受显式声明了 exact 的来源（done 事件的 fileStats 或检查点汇总）。
  // 行数是否精确（linesExact）与快照是否可恢复（restorable）分开透传，避免混为一谈。
  if (!source || typeof source.exact !== 'boolean') return null;
  const baseDir = source.baseDir || '';
  const list = Array.isArray(source.files) ? source.files : [];
  const changes = list
    .filter((f) => f && f.path)
    .map((f) => ({
      path: String(f.path),
      openPath: resolveCheckpointOpenPath(baseDir, f.path),
      added: Math.max(0, Number(f.added || 0)),
      removed: Math.max(0, Number(f.removed || 0)),
      action: f.action || 'modified',
      binary: Boolean(f.binary),
      // 服务端已给出但此前被前端丢弃的标记：超大文件不统计行数、超出快照上限无法恢复
      oversized: Boolean(f.oversized),
      restorable: f.restorable !== false,
      unrestorableReason: f.unrestorableReason || '',
    }));
  const totalFiles = Math.max(changes.length, Number(source.totalFiles ?? changes.length) || 0);
  const totalAdded = Number.isFinite(Number(source.totalAdded))
    ? Math.max(0, Number(source.totalAdded))
    : changes.reduce((a, c) => a + c.added, 0);
  const totalRemoved = Number.isFinite(Number(source.totalRemoved))
    ? Math.max(0, Number(source.totalRemoved))
    : changes.reduce((a, c) => a + c.removed, 0);
  const unmeasuredCount = Number(source.unmeasuredCount) || 0;
  const unrestorableCount = source.unrestorableCount != null
    ? (Number(source.unrestorableCount) || 0)
    : changes.filter((c) => c.restorable === false).length;
  const linesExact = typeof source.linesExact === 'boolean'
    ? source.linesExact
    : (source.unmeasuredCount != null
      ? (unmeasuredCount === 0 && changes.length >= totalFiles)
      : source.exact === true);
  const restorable = typeof source.restorable === 'boolean'
    ? source.restorable
    : unrestorableCount === 0;
  return {
    changes,
    totals: {
      totalFiles,
      totalAdded,
      totalRemoved,
      isGit: source.isGit !== false,
      approximate: source.exact === false,
      linesExact,
      restorable,
      unrestorableCount,
      unmeasuredCount,
    },
  };
}

function buildFilesOnlyCard(changes, totals = null) {
  const card = el('div', 'turn-files');
  mountFilesOnlyCardReact(card, changes, totals);
  return card;
}

function buildNotifyOnlyBundle(cards) {
  const bundle = el('details', 'notify-bundle');
  bundle.open = true;
  const head = el('summary', 'nb-head');
  head.appendChild(el('span', 'nb-dot'));
  head.appendChild(el('span', 'nb-title', '阶段汇报'));
  head.appendChild(el('span', 'nb-count', `${cards.length} 项`));
  if (window.kimiIcon) {
    const ch = el('span', 'nb-chev');
    ch.appendChild(window.kimiIcon('chevron-right'));
    head.appendChild(ch);
  }
  const list = el('div', 'nb-list' + (cards.length <= 1 ? ' single' : ''));
  for (const c of cards) list.appendChild(c);
  bundle.append(head, list);
  return bundle;
}

function setTurnSummaryTab(summaryEl, tabName, { expandIfCollapsed = true } = {}) {
  if (!summaryEl) return;
  const targetTab = tabName === 'files' ? 'files' : 'notify';
  if (typeof summaryEl._setTab === 'function') {
    summaryEl._setTab(targetTab, { expandIfCollapsed });
    return;
  }
  summaryEl.dataset.activeTab = targetTab;
  if (expandIfCollapsed) {
    summaryEl.classList.remove('collapsed');
    const toggleBtn = summaryEl.querySelector('.tsm-toggle');
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'true');
  }
  summaryEl.querySelectorAll('.tsm-tab').forEach((btn) => {
    const active = btn.dataset.tab === targetTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  summaryEl.querySelectorAll('.tsm-panel').forEach((panel) => {
    panel.hidden = panel.dataset.panel !== targetTab;
  });
}

function buildFusedTurnSummaryCard(cards, changes, totals = null) {
  const card = el('div', 'turn-summary');
  card.dataset.activeTab = 'notify';
  mountFusedTurnSummaryCardReact(card, cards, changes, totals);
  return card;
}

function renderTurnSummaryCard(host, checkpoint, fileStats = null) {
  if (!host) return;
  const { turnNode, scope } = getCurrentTurnScope(host);
  if (turnNode && checkpoint && checkpoint.id) {
    turnNode._checkpoint = checkpoint;
  }
  if (!scope.length) return;
  const shouldFoldNotify = true;
  const cards = [];
  const staleSummaries = [];
  let lastAiWrap = null;
  for (const n of scope) {
    if (n.classList?.contains('a-msg-wrap')) {
      lastAiWrap = n;
      for (const child of [...n.children]) {
        if (child.classList?.contains('notify-bundle') || child.classList?.contains('turn-summary') || child.classList?.contains('turn-files')) {
          cards.push(...child.querySelectorAll('.notify-card'));
          staleSummaries.push(child);
        }
      }
      continue;
    }
    if (n.classList?.contains('notify-card')) cards.push(n);
    else if (n.classList?.contains('notify-bundle') || n.classList?.contains('turn-summary')) {
      cards.push(...n.querySelectorAll('.notify-card'));
      staleSummaries.push(n);
    } else if (n.classList?.contains('turn-files')) {
      staleSummaries.push(n);
    }
  }
  for (const card of cards) {
    if (shouldFoldNotify) setNotifyCardOpen(card, false);
    card.dataset.pendingFold = 'false';
  }

  let changes = [];
  let totals = null;
  const authoritative = buildAuthoritativeTurnChanges(checkpoint) || buildAuthoritativeTurnChanges(fileStats);
  if (authoritative) {
    changes = authoritative.changes;
    totals = authoritative.totals;
  } else {
    changes = collectTurnFileChanges(host);
    if (!changes.length && checkpoint?.files?.length) {
      changes = checkpoint.files.map((f) => ({
        path: f.path || '',
        openPath: resolveCheckpointOpenPath(checkpoint.baseDir, f.path),
        added: Math.max(0, Number(f.added || 0)),
        removed: Math.max(0, Number(f.removed || 0)),
        action: f.action || 'modified',
        binary: Boolean(f.binary),
      }));
    }
  }

  for (const stale of staleSummaries) stale.remove();

  let summaryNode = null;
  const hasFileChanges = (totals ? totals.totalFiles : changes.length) >= 1;
  if (cards.length >= 1 && hasFileChanges) {
    summaryNode = buildFusedTurnSummaryCard(cards, changes, totals);
  } else if (cards.length >= 1) {
    summaryNode = buildNotifyOnlyBundle(cards);
  } else if (hasFileChanges) {
    summaryNode = buildFilesOnlyCard(changes, totals);
  }
  if (!summaryNode) return;

  if (lastAiWrap && lastAiWrap.parentNode === host) {
    const ft = lastAiWrap.querySelector(':scope > .a-msg-ft');
    if (ft) lastAiWrap.insertBefore(summaryNode, ft);
    else lastAiWrap.appendChild(summaryNode);
  } else {
    appendToThreadHost(summaryNode);
  }
}

/* ── folding helpers (turnFolding & activityRunFolding) & stage report bundling ── */
function formatTurnHms(ms) {
  const val = Number(ms);
  if (!Number.isFinite(val) || val <= 0) return '';
  if (val < 1000) return `${Math.max(0.1, Number((val / 1000).toFixed(1)))}s`;
  const totalSec = Math.round(val / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h${m}m${s}s`;
  if (m > 0) return `${m}m${s}s`;
  return `${s}s`;
}

function getCurrentTurnScope(host) {
  const kids = [...host.children];
  let turnNode = null;
  let startIdx = -1;
  for (let i = kids.length - 1; i >= 0; i -= 1) {
    if (kids[i].classList?.contains('u-turn')) {
      turnNode = kids[i];
      startIdx = i + 1;
      break;
    }
  }
  return { turnNode, startIdx, scope: startIdx >= 0 ? kids.slice(startIdx).filter((n) => n.id !== 'liveTurnStatus') : [] };
}

function resolveTurnDurationMs(turnNode, endTs, doneEv) {
  const serverMs = Number(doneEv?.meta?.turnDurationMs || 0);
  if (serverMs > 0) return serverMs;
  const startTs = Number(turnNode?.dataset?.ts || 0);
  const finishTs = Number(doneEv?.ts || endTs || 0);
  if (startTs > 0 && finishTs > startTs) return finishTs - startTs;
  const perfStart = Number(S.tSend || S.tPromptSent || 0);
  if (!S._replaying && perfStart > 0) {
    const perfEnd = Number(S.doneAt || performance.now());
    if (perfEnd > perfStart) return perfEnd - perfStart;
  }
  return 0;
}

function attachTurnDurationLabel(host, endTs, doneEv) {
  const { turnNode, scope } = getCurrentTurnScope(host);
  if (!turnNode || !scope.length) return;
  if (scope.some((n) => n.classList?.contains('turn-dur-bar') || n.querySelector?.('.turn-dur-pill'))) return;
  const durMs = resolveTurnDurationMs(turnNode, endTs, doneEv);
  const durText = formatTurnHms(durMs);
  if (!durText) return;
  const pillText = `本轮任务耗时是 ${durText}`;
  const foldSum = scope.find((n) => n.classList?.contains('turn-fold'))?.querySelector('summary');
  if (foldSum) {
    const pill = el('span', 'turn-dur-pill in-fold', pillText);
    foldSum.appendChild(pill);
    return;
  }
  const bar = el('div', 'turn-dur-bar');
  bar.appendChild(el('span', 'turn-dur-pill', pillText));
  const firstChild = scope[0];
  if (firstChild && firstChild.parentNode === host) host.insertBefore(bar, firstChild);
  else host.appendChild(bar);
}

const WORK_BUCKET_ORDER = [
  ['read', '读取'],
  ['search', '搜索'],
  ['execute', '运行'],
  ['edit', '修改'],
  ['browser', '浏览器'],
  ['skill', '技能'],
  ['other', '调用'],
];

function toolNodeWorkBucket(node) {
  let cat = String(node?.dataset?.toolCat || '').toLowerCase();
  if (!cat && node?._ev && typeof classifyToolCategory === 'function') {
    cat = String(classifyToolCategory(node._ev) || '').toLowerCase();
  }
  if (cat === 'read' || cat === 'ls') return 'read';
  if (cat === 'search' || cat === 'glob' || cat === 'grep' || cat === 'fetch') return 'search';
  if (cat === 'execute' || cat === 'bash') return 'execute';
  if (cat === 'edit' || cat === 'write' || cat === 'create' || cat === 'delete') return 'edit';
  if (cat === 'browser') return 'browser';
  if (cat === 'skill') return 'skill';
  return 'other';
}

function summarizeWorkProcessNodes(nodes) {
  const counts = {};
  const addCount = (key, delta = 1) => {
    if (!key || !(delta > 0)) return;
    counts[key] = (counts[key] || 0) + delta;
  };
  for (const n of (Array.isArray(nodes) ? nodes : [])) {
    if (!n || n.classList?.contains('step-meta-line')) continue;
    if (n.classList?.contains('phase-fold')) {
      const raw = n.dataset?.workBreakdown;
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          for (const [k, v] of Object.entries(parsed || {})) addCount(k, Number(v) || 0);
          continue;
        } catch { /* fall through */ }
      }
      const nestedBody = typeof n.querySelector === 'function' ? n.querySelector('.tl-grp-body') : null;
      if (nestedBody && nestedBody.children?.length) {
        const sub = summarizeWorkProcessNodes([...nestedBody.children]);
        for (const [k, v] of Object.entries(sub)) addCount(k, v);
      }
      continue;
    }
    if (n.classList?.contains('tool-line')) {
      addCount(toolNodeWorkBucket(n), 1);
    }
  }
  return counts;
}

function countWorkProcessItems(nodes) {
  let count = 0;
  for (const n of (Array.isArray(nodes) ? nodes : [])) {
    if (!n || n.classList?.contains('step-meta-line')) continue;
    if (n.classList?.contains('phase-fold')) {
      const nested = Number(n.dataset?.workCount || 0);
      count += nested > 0 ? nested : 1;
      continue;
    }
    count += 1;
  }
  return count;
}

function buildTurnProcessFold(foldableNodes, extraClass = '', { notifyCount = 0 } = {}) {
  const grp = el('details', 'tool-group turn-fold' + (extraClass ? ` ${extraClass}` : ''));
  grp.open = false;
  const workCount = countWorkProcessItems(foldableNodes) || foldableNodes.length;
  const breakdown = summarizeWorkProcessNodes(foldableNodes);
  grp.dataset.workCount = String(workCount);
  grp.dataset.workBreakdown = JSON.stringify(breakdown);
  const sum = el('summary');
  if (window.kimiIcon) {
    const ic = window.kimiIcon('list');
    if (ic) { ic.classList.add('tg-ic'); sum.appendChild(ic); }
  }
  const txtWrap = el('span', 'tg-txt');
  const parts = [];
  for (const [key, label] of WORK_BUCKET_ORDER) {
    const n = Number(breakdown[key] || 0);
    if (n > 0) parts.push(`${label} ${n}`);
  }
  const safeNotify = Math.max(0, Number(notifyCount) || 0);
  if (parts.length > 0 || safeNotify > 0) {
    if (parts.length > 0) {
      txtWrap.appendChild(el('span', 'tg-parts', parts.join(' · ')));
    }
    if (safeNotify > 0) {
      if (parts.length > 0) txtWrap.appendChild(el('span', 'tg-sep', '·'));
      const badge = el('span', 'tg-notify-badge');
      const dot = el('span', 'tg-notify-dot');
      dot.setAttribute?.('aria-hidden', 'true');
      badge.appendChild(dot);
      badge.appendChild(el('span', 'tg-notify-lbl', `阶段汇报 ${safeNotify}`));
      txtWrap.appendChild(badge);
    }
  } else {
    txtWrap.textContent = `工作过程 · ${workCount} 项`;
  }
  sum.appendChild(txtWrap);
  if (window.kimiIcon) {
    const car = window.kimiIcon('chevron-right');
    if (car) { car.classList.add('tg-car'); sum.appendChild(car); }
  }
  const body = el('div', 'tl-grp-body');
  grp.append(sum, body);
  return grp;
}

/**
 * 判定一条非最终 AI 回复是否属于「工具/思考之间的极短单行过渡句」（如“我先读一下文件。”）。
 * 只要含结构化排版（标题/表格/代码块/列表/引用/媒体/多段/换行）或超过 60 字，一律视为正文永久保留在主对话流中。
 */
function isShortTransitionAiNote(node) {
  if (!node?.classList?.contains('a-msg-wrap')) return false;
  const body = typeof node.querySelector === 'function' ? node.querySelector('.msg-ai') : null;
  if (!body) return false;
  if (typeof body.querySelector === 'function' && body.querySelector('table, h1, h2, h3, h4, pre, ul, ol, blockquote, img, video, audio, svg')) {
    return false;
  }
  if (typeof body.querySelectorAll === 'function' && body.querySelectorAll('p').length > 1) {
    return false;
  }
  const text = String(body.textContent || '').trim();
  if (!text) return true;
  if (/[\r\n]/.test(text)) return false;
  return text.length <= 60;
}

function sealPhaseBeforeThink(newThinkBox) {
  if (!newThinkBox) return;
  const anchor = S.phaseFoldAnchor;
  S.phaseFoldAnchor = null;
  // 回放/刷新/切会话时节点挂在离屏 DocumentFragment（parentElement 为 null、isConnected 为 false），必须取 parentNode
  const host = newThinkBox.parentNode || newThinkBox.parentElement;
  if (!host) return;
  const currentTurnNode = getCurrentTurnScope(host).turnNode;
  let prevBox = null;
  let startNode = null;
  if (anchor && anchor.thinkBox && anchor.thinkBox !== newThinkBox) {
    prevBox = anchor.thinkBox;
    const prevHost = prevBox.parentNode || prevBox.parentElement;
    if (prevHost !== host) return;
    if (prevBox._thinkRec && !prevBox._thinkRec.userToggled) setThinkingBlockOpen(prevBox._thinkRec, false);
    if (anchor.turnNode !== currentTurnNode) return;
    startNode = prevBox.nextElementSibling;
  } else if (currentTurnNode && (currentTurnNode.parentNode || currentTurnNode.parentElement) === host) {
    startNode = currentTurnNode.nextElementSibling;
  } else {
    return;
  }
  if (typeof askQueue !== 'undefined' && askQueue.some((q) => q && q.chosenAnswer == null)) return;
  const segments = [];
  let curSeg = [];
  const flushSeg = () => {
    if (curSeg.some((x) => x.classList?.contains('tool-line') || x.classList?.contains('a-msg-wrap'))) {
      segments.push(curSeg);
    }
    curSeg = [];
  };
  for (let n = startNode; n && n !== newThinkBox; n = n.nextElementSibling) {
    if (n.classList?.contains('compact-banner') || (n.classList?.contains('turn-notice') && n.classList?.contains('compact'))) {
      flushSeg();
      continue;
    }
    if (n.id === 'liveTurnStatus' || n.classList?.contains('turn-fold') || n.dataset?.turnFinal === '1') {
      flushSeg();
      continue;
    }
    if (n.classList?.contains('a-msg-wrap') && !isShortTransitionAiNote(n)) {
      n.dataset.turnFinal = '1';
      flushSeg();
      continue;
    }
    if (n.classList?.contains('tool-line') || n.classList?.contains('step-meta-line') || n.classList?.contains('a-msg-wrap')) {
      curSeg.push(n);
    } else {
      flushSeg();
    }
  }
  flushSeg();
  if (!segments.length) return;
  const allNodes = segments.flat();
  const applySeal = () => {
    for (const nodes of segments) {
      for (const n of nodes) {
        if (n.classList?.contains('tool-line')) n.classList.remove('open');
      }
      const grp = buildTurnProcessFold(nodes, 'phase-fold');
      host.insertBefore(grp, nodes[0]);
      const body = grp.querySelector('.tl-grp-body');
      for (const n of nodes) body.appendChild(n);
    }
  };
  const sc = $('scroll');
  if (host === $('thread') && sc && sc._pinBottom === false) {
    preserveScrollAnchor(sc, applySeal, { excludeNodes: prevBox ? [prevBox, ...allNodes] : allNodes });
  } else {
    applySeal();
  }
}

function hasVisibleAiReplyText(node) {
  if (!node?.classList?.contains('a-msg-wrap')) return false;
  const body = node.querySelector('.msg-ai');
  return Boolean(body && (String(body.textContent || '').trim().length > 0 || body.querySelector('img, video, audio, table, pre, svg')));
}

function foldTurnProcess(host) {
  // 当前会话仍有未回答的提问卡片时，保留工作过程展开，方便对照输出与过程细节作答
  if (typeof askQueue !== 'undefined' && askQueue.some((q) => q && q.chosenAnswer == null)) return;
  const { scope: fullScope } = getCurrentTurnScope(host);
  if (!fullScope.length) return;
  // 若本轮此前已通过 done 定格过正式回复（如异步任务回调续跑），仅折叠该正式回复之后的新增过程节点，绝不吞掉已展出的最终回复
  let subStart = 0;
  for (let i = fullScope.length - 1; i >= 0; i -= 1) {
    if (fullScope[i].dataset?.turnFinal === '1') {
      subStart = i + 1;
      break;
    }
  }
  const scope = subStart > 0 ? fullScope.slice(subStart) : fullScope;
  if (!scope.length) return;
  let lastAiIdx = -1;
  for (let i = scope.length - 1; i >= 0; i -= 1) {
    if (hasVisibleAiReplyText(scope[i])) { lastAiIdx = i; break; }
  }
  if (lastAiIdx < 0) {
    for (let i = scope.length - 1; i >= 0; i -= 1) {
      if (scope[i].classList?.contains('a-msg-wrap')) { lastAiIdx = i; break; }
    }
  }
  if (lastAiIdx < 0) return;
  const finalAiNode = scope[lastAiIdx];
  finalAiNode.dataset.turnFinal = '1';
  const isCompactBoundary = (n) => Boolean(
    n?.classList?.contains('compact-banner')
    || (n?.classList?.contains('turn-notice') && n.classList?.contains('compact')),
  );
  const segments = [];
  let seg = [];
  let segNotify = 0;
  const flushFoldSeg = () => {
    if (seg.length) {
      segments.push({ nodes: seg, notifyCount: segNotify });
      seg = [];
      segNotify = 0;
    }
  };
  for (let i = 0; i < lastAiIdx; i += 1) {
    const n = scope[i];
    if (isCompactBoundary(n)) {
      flushFoldSeg();
      continue;
    }
    if (n.classList?.contains('notify-card')) {
      segNotify += 1;
      continue;
    }
    if (n.classList?.contains('notify-bundle') || n.classList?.contains('turn-summary')) {
      const innerCards = typeof n.querySelectorAll === 'function' ? n.querySelectorAll('.notify-card').length : 0;
      if (innerCards > 0) segNotify += innerCards;
      continue;
    }
    if (n.classList?.contains('a-msg-wrap')) {
      const hasSubsequentWork = scope.slice(i + 1, lastAiIdx).some((m) => (
        m?.classList?.contains('tool-line')
        || m?.classList?.contains('think-block')
        || m?.classList?.contains('phase-fold')
      ));
      if (!hasSubsequentWork || !isShortTransitionAiNote(n)) {
        n.dataset.turnFinal = '1';
        flushFoldSeg();
        continue;
      }
    }
    if (n.dataset?.turnFinal === '1'
      || n.classList?.contains('ask-settled')
      || n.classList?.contains('ask-settled-group')
      || n.classList?.contains('turn-dur-bar')
      || n.classList?.contains('turn-files')
      || n.classList?.contains('turn-notice')
      || (n.classList?.contains('turn-fold') && !n.classList?.contains('phase-fold'))) continue;
    seg.push(n);
  }
  flushFoldSeg();
  // 若末段之后仍有挂在正式回复前的阶段汇报卡片，计入最后一个折叠段
  if (segNotify > 0 && segments.length) {
    segments[segments.length - 1].notifyCount += segNotify;
  }
  if (!segments.length) return;
  const foldable = segments.flatMap((s) => s.nodes);
  const applyFold = () => {
    for (const { nodes, notifyCount } of segments) {
      const grp = buildTurnProcessFold(nodes, '', { notifyCount });
      host.insertBefore(grp, nodes[0]);
      const body = grp.querySelector('.tl-grp-body');
      for (const n of nodes) body.appendChild(n);
    }
  };
  const sc = $('scroll');
  if (host === $('thread') && sc && sc._pinBottom === false) {
    preserveScrollAnchor(sc, applyFold, { excludeNodes: foldable });
  } else {
    applyFold();
  }
}

function applyFoldingAtDone(endTs, doneEv) {
  const thread = threadHost();
  foldTurnProcess(thread);
  attachTurnDurationLabel(thread, endTs, doneEv);
}


/* ══ REACT_VIEWS_START ══ */
function mountFilesOnlyCardReact(card, changes, totals) {
  renderReactHost(card, <FilesOnlyCardView changes={changes} totals={totals} />);
}

function mountFusedTurnSummaryCardReact(card, cards, changes, totals) {
  renderReactHost(card, <FusedTurnSummaryCardView cards={cards} changes={changes} totals={totals} cardEl={card} />);
}

function mountNotifyCardReact(card, ev, initialOpen) {
  renderReactHost(card, <NotifyCardView ev={ev} initialOpen={initialOpen} cardEl={card} />);
}

function mountTurnNoticeReact(box, kindStr, msg) {
  renderReactHost(box, <TurnNoticeView kindStr={kindStr} msg={msg} />);
}

function mountCompactionHandoverCardReact(box, ev) {
  renderReactHost(box, <CompactionHandoverCardView ev={ev} cardEl={box} />);
}

function DiffStats({ added = 0, removed = 0, includeBar = false }) {
  return (
    <span className="tf-stats">
      {added > 0 && <span className="tf-add">+{added}</span>}
      {removed > 0 && <span className="tf-del">−{removed}</span>}
      {includeBar && (added > 0 || removed > 0) && (
        <span className="diffbar">
          <span className="seg-add" style={{ flexGrow: String(added) }} />
          <span className="seg-del" style={{ flexGrow: String(removed) }} />
        </span>
      )}
    </span>
  );
}

function TurnFilesList({ changes = [], totalFiles }) {
  const [expanded, setExpanded] = useState(false);
  const list = Array.isArray(changes) ? changes : [];
  const displayTotal = Math.max(list.length, Number(totalFiles || 0));
  const visible = expanded ? list : list.slice(0, TURN_FILES_PREVIEW);
  return (
    <>
      <ul className="tf-list">
        {visible.map((c, idx) => {
          const parts = splitKimiPath(c.path);
          const notes = [];
          if (c.binary) notes.push('二进制·未统计行数');
          if (c.oversized) notes.push('超大·未统计行数');
          if (c.restorable === false) {
            notes.push(c.unrestorableReason === 'limit_exceeded' ? '超出快照上限·不可恢复' : '过大·不可恢复');
          }
          if (!notes.length && !c.added && !c.removed) {
            if (c.action === 'deleted') notes.push('已删除');
            else if (c.action === 'created') notes.push('新增');
          }
          return (
            <li className="tf-row" key={c.path || idx}>
              <button
                type="button"
                className="tf-file"
                title={c.openPath || c.path}
                onClick={() => {
                  if (c.action === 'deleted') {
                    if (typeof toast === 'function') toast('文件已在本轮删除：' + String(c.path || '').split(/[\\/]/).pop(), { tone: 'info' });
                    return;
                  }
                  openMarkdownFileLink(c.openPath || c.path);
                }}
              >
                {parts.dir && <span className="tf-dir">{parts.dir + '/'}</span>}
                <span className="tf-base">{parts.file || c.path}</span>
              </button>
              {(c.added || c.removed) ? <DiffStats added={c.added} removed={c.removed} includeBar={false} /> : null}
              {notes.length > 0 && (
                <span className="tf-stats">
                  <span className="tf-dir">{notes.join(' · ')}</span>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {list.length > TURN_FILES_PREVIEW && (
        <button type="button" className="tf-more" onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起' : `还有 ${displayTotal - TURN_FILES_PREVIEW} 个文件`}
        </button>
      )}
    </>
  );
}

function FilesOnlyCardView({ changes, totals }) {
  const list = Array.isArray(changes) ? changes : [];
  const totalFiles = totals ? totals.totalFiles : list.length;
  const totalAdd = totals ? totals.totalAdded : list.reduce((a, c) => a + c.added, 0);
  const totalDel = totals ? totals.totalRemoved : list.reduce((a, c) => a + c.removed, 0);
  const nonGitHint = totals && totals.isGit === false ? '（仅文件工具）' : '';
  const approxHint = totals && (totals.linesExact === false || (totals.linesExact == null && totals.approximate === true)) ? '（部分文件未统计行数）' : '';
  const titleTips = [];
  if (nonGitHint) titleTips.push('非 Git 目录仅统计文件编辑工具改动，不含终端命令改动');
  if (approxHint) titleTips.push('部分文件超大、二进制或超出快照上限，未计入行数统计，详见各行标注');
  if (totals && totals.linesExact === true && totals.restorable === false) {
    titleTips.push('行数已精确统计；部分文件超出快照上限暂不支持一键撤回');
  }
  return (
    <>
      <div className="tf-head">
        <span className="tf-ic"><KimiIcon name="pencil" /></span>
        <span className="tf-title" title={titleTips.length ? titleTips.join('；') : undefined}>
          {`${totalFiles} 个文件已修改${nonGitHint}${approxHint}`}
        </span>
        <DiffStats added={totalAdd} removed={totalDel} includeBar />
      </div>
      <TurnFilesList changes={list} totalFiles={totalFiles} />
    </>
  );
}

function FusedTurnSummaryCardView({ cards, changes, totals, cardEl }) {
  const [activeTab, setActiveTab] = useState('notify');
  const [collapsed, setCollapsed] = useState(false);
  const nbListRef = useRef(null);

  useEffect(() => {
    const host = nbListRef.current;
    if (!host) return;
    for (const c of cards) {
      if (c && c.parentNode !== host) host.appendChild(c);
    }
  }, [cards]);

  useEffect(() => {
    if (!cardEl) return;
    cardEl.dataset.activeTab = activeTab;
    cardEl.classList.toggle('collapsed', collapsed);
    cardEl._setTab = (tabName, opts = {}) => {
      const { expandIfCollapsed = true } = opts || {};
      const targetTab = tabName === 'files' ? 'files' : 'notify';
      setActiveTab(targetTab);
      if (expandIfCollapsed) setCollapsed(false);
    };
  }, [cardEl, activeTab, collapsed]);

  const list = Array.isArray(changes) ? changes : [];
  const notifyCards = Array.isArray(cards) ? cards : [];
  const totalFiles = totals ? totals.totalFiles : list.length;
  const totalAdd = totals ? totals.totalAdded : list.reduce((a, c) => a + c.added, 0);
  const totalDel = totals ? totals.totalRemoved : list.reduce((a, c) => a + c.removed, 0);
  const nonGitHint = totals && totals.isGit === false ? '（仅工具）' : '';
  const approxHint = totals && (totals.linesExact === false || (totals.linesExact == null && totals.approximate === true)) ? '（部分未统计）' : '';
  const filesTabTips = [];
  if (nonGitHint) filesTabTips.push('非 Git 目录仅统计文件编辑工具改动，不含终端命令改动');
  if (approxHint) filesTabTips.push('部分文件超大、二进制或超出快照上限，未计入行数统计，详见各行标注');
  if (totals && totals.linesExact === true && totals.restorable === false) {
    filesTabTips.push('行数已精确统计；部分文件超出快照上限暂不支持一键撤回');
  }

  return (
    <>
      <div className="tsm-head">
        <div className="tsm-tabs" role="tablist" aria-label="本轮汇报与文件改动">
          <button
            type="button"
            className={'tsm-tab' + (activeTab === 'notify' ? ' active' : '')}
            data-tab="notify"
            role="tab"
            aria-selected={activeTab === 'notify' ? 'true' : 'false'}
            onClick={() => setTurnSummaryTab(cardEl, 'notify')}
          >
            <span className="nb-dot" />
            <span className="tsm-tab-label">阶段汇报</span>
            <span className="nb-count">{notifyCards.length} 项</span>
          </button>
          <button
            type="button"
            className={'tsm-tab' + (activeTab === 'files' ? ' active' : '')}
            data-tab="files"
            role="tab"
            aria-selected={activeTab === 'files' ? 'true' : 'false'}
            onClick={() => setTurnSummaryTab(cardEl, 'files')}
          >
            <span className="tf-ic"><KimiIcon name="pencil" /></span>
            <span className="tsm-tab-label" title={filesTabTips.length ? filesTabTips.join('；') : undefined}>
              {`文件修改 · ${totalFiles}${nonGitHint}${approxHint}`}
            </span>
            {(totalAdd > 0 || totalDel > 0) && <DiffStats added={totalAdd} removed={totalDel} includeBar />}
          </button>
        </div>
        <div className="tsm-head-right">
          <button
            type="button"
            className="tsm-toggle"
            title="收起或展开"
            aria-expanded={collapsed ? 'false' : 'true'}
            onClick={() => setCollapsed((v) => !v)}
          >
            <KimiIcon name="chevron-right" />
          </button>
        </div>
      </div>
      <div className="tsm-body">
        <div className="tsm-panel" data-panel="notify" hidden={activeTab !== 'notify'}>
          <div ref={nbListRef} className={'nb-list' + (notifyCards.length <= 1 ? ' single' : '')} />
        </div>
        <div className="tsm-panel" data-panel="files" hidden={activeTab !== 'files'}>
          <TurnFilesList changes={list} totalFiles={totalFiles} />
        </div>
      </div>
    </>
  );
}

function NotifyCardView({ ev, initialOpen, cardEl }) {
  const [open, setOpen] = useState(Boolean(initialOpen));
  const bodyRef = useRef(null);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.inert = !open;
  }, [open]);

  useEffect(() => {
    if (!cardEl) return;
    cardEl.classList.toggle('open', open);
    cardEl._setOpen = (v) => setOpen(Boolean(v));
  }, [cardEl, open]);

  const toggle = () => setOpen((v) => !v);

  return (
    <>
      <div
        className="nc-head"
        tabIndex={0}
        role="button"
        aria-expanded={open ? 'true' : 'false'}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          toggle();
        }}
      >
        <span className="nc-dot" />
        <span className="nc-title">{String(ev.title || '进展更新')}</span>
        {ev.ts ? <span className="nc-time">{fmtMsgTime(ev.ts)}</span> : null}
        <span className="nc-chev"><KimiIcon name="chevron-right" /></span>
      </div>
      <div className="nc-body" ref={bodyRef}>
        <div className="nc-md" dangerouslySetInnerHTML={{ __html: md(ev.message || '') }} />
      </div>
    </>
  );
}

function CompactionHandoverCardView({ ev }) {
  const summary = String(ev.summary || '').trim();
  const isNative = ev.method === 'native';
  const [showBody, setShowBody] = useState(false);

  const b = fmtCount(ev.before || 0);
  const a = fmtCount(ev.after || 0);
  const engineName = ev.nativeHarness === 'kimi' ? 'Kimi Code' : 'Antigravity';
  const label = isNative
    ? `${ev.source === 'manual' ? '已调用' : '已自动调用'} ${engineName} 原生压缩`
    : (ev.source === 'manual' ? '已生成交接单并原地压缩' : '已自动生成交接单并原地压缩');
  const tokenText = (Number(ev.before || 0) > 0 && Number(ev.after || 0) > 0) ? `：${b} → ${a} tokens` : '';
  const durationText = Number(ev.durationMs || 0) > 0 ? `耗时 ${(Number(ev.durationMs) / 1000).toFixed(1)}s` : '';

  const toggleLabelClosed = isNative ? '查看压缩摘要' : '查看交接单';
  const toggleLabelOpen = isNative ? '收起压缩摘要' : '收起交接单';

  return (
    <>
      <div className="tn-head">
        <span className="tn-ico"><KimiIcon name="archive" fallback="!" /></span>
        <span className="tn-msg">{label + tokenText}</span>
        {durationText && <span className="tn-meta">{durationText}</span>}
        {summary && (
          <div className="tn-actions">
            <button type="button" className="tn-btn" onClick={() => setShowBody((v) => !v)}>
              {showBody ? toggleLabelOpen : toggleLabelClosed}
            </button>
          </div>
        )}
      </div>
      {summary && <pre className="tn-handover-body" hidden={!showBody}>{summary}</pre>}
    </>
  );
}

function TurnNoticeView({ kindStr, msg }) {
  const isCompact = String(kindStr || '').split(/\s+/).includes('compact');
  return (
    <div className="tn-head">
      <span className="tn-ico"><KimiIcon name={isCompact ? 'archive' : 'info'} fallback="!" /></span>
      <span className="tn-msg">{msg}</span>
    </div>
  );
}

export {
  setNotifyCardOpen, renderNotifyCard, collectTurnFileChanges, buildAuthoritativeTurnChanges,
  setTurnSummaryTab, renderTurnSummaryCard,
  formatTurnHms, getCurrentTurnScope, resolveTurnDurationMs, attachTurnDurationLabel,
  buildTurnProcessFold, sealPhaseBeforeThink, foldTurnProcess, applyFoldingAtDone,
  mountFilesOnlyCardReact, mountFusedTurnSummaryCardReact, mountNotifyCardReact,
  mountTurnNoticeReact, mountCompactionHandoverCardReact,
};
