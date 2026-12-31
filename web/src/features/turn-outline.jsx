import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderReactHost, unmountReactHost } from '../shared/hosts.js';

let convTocHoverTimer = 0;
let convTocDirOpen = false;
let convTocLastPointer = { x: NaN, y: NaN };
let convTocObserverBound = false;

export function findOutlineTurnNode(entry, targetGlobalIdx) {
  const thr = $('thread');
  if (!thr) return null;
  if (entry?.msgId) {
    try {
      const byId = thr.querySelector(`.u-turn[data-msg-id="${CSS.escape(String(entry.msgId))}"]`);
      if (byId) return byId;
    } catch { /* ignore */ }
  }
  const domTurns = [...thr.querySelectorAll('.u-turn')];
  if (!domTurns.length) return null;
  const omitted = Math.max(0, Number(S.omittedUserTurns || 0));
  const domIdx = targetGlobalIdx - omitted;
  if (domIdx >= 0 && domIdx < domTurns.length) return domTurns[domIdx];
  if (entry?.ts) {
    const tsStr = String(entry.ts);
    const byTs = domTurns.find((n) => n.dataset.ts === tsStr);
    if (byTs) return byTs;
  }
  return domTurns[0];
}

export function highlightJumpTurn(turnNode) {
  if (!turnNode || !turnNode.isConnected) return;
  turnNode.classList.remove('toc-jump-highlight');
  void turnNode.offsetWidth;
  turnNode.classList.add('toc-jump-highlight');
  setTimeout(() => { turnNode.classList.remove('toc-jump-highlight'); }, 1300);
}

export async function jumpAdjacentUserTurn(dir) {
  const sc = $('scroll');
  const thr = $('thread');
  if (!sc || !thr || S._jumpingOutline || !S.sid) return false;
  const direction = dir < 0 ? -1 : 1;
  if (typeof sc.addEventListener === 'function' && !sc._jumpAnchorBound) {
    sc._jumpAnchorBound = true;
    const clearJumpAnchor = () => { S._jumpTurnAnchor = null; };
    sc.addEventListener('wheel', (e) => { if (Math.abs(Number(e?.deltaY) || 0) > 0) clearJumpAnchor(); }, { passive: true });
    sc.addEventListener('touchmove', clearJumpAnchor, { passive: true });
  }
  S._jumpingOutline = true;
  try {
    if (typeof touchHistoryInteraction === 'function') {
      try { touchHistoryInteraction(true); } catch { /* ignore */ }
    }
    const getVisibleUserNodes = () => [...thr.querySelectorAll('.u-turn')]
      .filter((n) => !n.classList.contains('is-hidden-sys') && n.getClientRects().length > 0);
    const scRect = sc.getBoundingClientRect();
    const refTop = scRect.top + Math.min(48, scRect.height * 0.12);

    const getLiveAnchor = () => {
      const a = S._jumpTurnAnchor;
      if (!a || a.sid !== S.sid || !a.node || !a.node.isConnected) return null;
      const all = [...thr.querySelectorAll('.u-turn')];
      return all.includes(a.node) ? a.node : null;
    };

    const findTarget = () => {
      const nodes = getVisibleUserNodes();
      const allDomNodes = [...thr.querySelectorAll('.u-turn')];
      const anchorNode = getLiveAnchor();
      if (direction < 0) {
        if (anchorNode && anchorNode.getBoundingClientRect().top < refTop + 8) {
          const anchorIdx = allDomNodes.indexOf(anchorNode);
          const beforeNodes = nodes.filter((n) => allDomNodes.indexOf(n) < anchorIdx);
          return beforeNodes.length ? beforeNodes[beforeNodes.length - 1] : null;
        }
        const above = nodes.filter((n) => n.getBoundingClientRect().top < refTop - 24);
        return above.length ? above[above.length - 1] : null;
      }
      if (anchorNode) {
        const anchorIdx = allDomNodes.indexOf(anchorNode);
        const afterNodes = nodes.filter((n) => allDomNodes.indexOf(n) > anchorIdx);
        const below = afterNodes.filter((n) => n.getBoundingClientRect().top > refTop - 24);
        if (below.length) return below[0];
      }
      return nodes.find((n) => n.getBoundingClientRect().top > refTop + 24) || null;
    };

    let targetNode = findTarget();
    let loadGuard = 0;
    while (!targetNode && direction < 0 && Number(S.historyOffset || 0) > 0 && loadGuard < 8) {
      loadGuard += 1;
      const targetSid = S.sid;
      const myGen = S._openGen || 0;
      const prevOffset = Number(S.historyOffset || 0);
      try {
        await prependHistoryBatch(targetSid, myGen, false, { preserveScroll: true, turns: 4 });
      } catch { /* ignore */ }
      if (S.sid !== targetSid || (S._openGen || 0) !== myGen) return false;
      targetNode = findTarget();
      if (!targetNode && Number(S.historyOffset || 0) >= prevOffset) break;
    }

    if (!targetNode || !targetNode.isConnected) {
      if (direction > 0) {
        S._jumpTurnAnchor = null;
        sc._pinBottom = true;
        sc._programmaticScrollAt = performance.now();
        if (typeof scrollBottom === 'function') scrollBottom(true);
        else sc.scrollTop = sc.scrollHeight;
        return true;
      }
      S._jumpTurnAnchor = null;
      return false;
    }

    S._jumpTurnAnchor = { sid: S.sid, node: targetNode };
    sc._pinBottom = false;
    sc._programmaticScrollAt = performance.now();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (!targetNode.isConnected) return false;
    sc._pinBottom = false;
    sc._programmaticScrollAt = performance.now();
    targetNode.scrollIntoView({ behavior: 'smooth', block: 'start' });
    highlightJumpTurn(targetNode);
    return true;
  } finally {
    S._jumpingOutline = false;
  }
}

export async function jumpToOutlineTurn(entry, targetGlobalIdx, triggerBtn) {
  if (!S.sid || S._jumpingOutline) return;
  const targetSid = S.sid;
  const myGen = S._openGen || 0;
  S._jumpingOutline = true;
  if (triggerBtn) triggerBtn.classList.add('is-loading');
  try {
    const needLoad = Number(S.historyOffset || 0) > 0 && (
      entry?.eventIndex == null || Number(S.historyOffset) > Number(entry.eventIndex)
    );
    if (needLoad) {
      await prependHistoryBatch(targetSid, myGen, false, {
        targetEventIndex: entry?.eventIndex != null ? Number(entry.eventIndex) : 0,
        preserveScroll: false,
      });
    }
    if (S.sid !== targetSid || (S._openGen || 0) !== myGen) return;
    const domTurns = [...($('thread')?.querySelectorAll('.u-turn') || [])];
    const totalTurns = Math.max(
      Number(S.omittedUserTurns || 0) + domTurns.length,
      Array.isArray(S.turnOutline) ? S.turnOutline.length : 0,
    );
    const keepRecent = typeof DEFAULT_RECENT_TURNS === 'number' ? DEFAULT_RECENT_TURNS : 4;
    if (typeof touchHistoryInteraction === 'function' && (needLoad || (totalTurns > keepRecent && targetGlobalIdx < totalTurns - keepRecent))) {
      touchHistoryInteraction(true);
    }
    const targetNode = findOutlineTurnNode(entry, targetGlobalIdx);
    if (!targetNode) return;
    const sc = $('scroll');
    if (sc) {
      sc._pinBottom = false;
      sc._programmaticScrollAt = performance.now();
    }
    requestAnimationFrame(() => {
      if (S.sid !== targetSid || (S._openGen || 0) !== myGen || !targetNode.isConnected) return;
      if (sc) {
        sc._pinBottom = false;
        sc._programmaticScrollAt = performance.now();
      }
      targetNode.scrollIntoView({ behavior: 'smooth', block: 'start' });
      highlightJumpTurn(targetNode);
      syncActiveTocTick(targetGlobalIdx);
    });
  } catch (e) {
    toast(e?.message || '定位历史记录失败');
  } finally {
    S._jumpingOutline = false;
    if (triggerBtn && triggerBtn.isConnected) triggerBtn.classList.remove('is-loading');
  }
}

export function setConvTocOpen(nextOpen) {
  convTocDirOpen = Boolean(nextOpen);
  const toc = $('convToc');
  const dir = toc?.querySelector('.toc-directory');
  if (toc) toc.classList.toggle('is-dir-open', convTocDirOpen);
  if (dir) dir.classList.toggle('open', convTocDirOpen);
}

export function cancelConvTocClose() {
  if (convTocHoverTimer) {
    clearTimeout(convTocHoverTimer);
    convTocHoverTimer = 0;
  }
}

export function isPointerNearConvToc(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const toc = $('convToc');
  if (!toc || toc.hidden) return false;
  const inRect = (r, pad = 0) => (
    r && r.width > 0 && r.height > 0
    && x >= r.left - pad && x <= r.right + pad
    && y >= r.top - pad && y <= r.bottom + pad
  );
  const tr = toc.getBoundingClientRect();
  if (inRect(tr, 3)) return true;
  const dir = toc.querySelector('.toc-directory');
  if (!dir || (!dir.classList.contains('open') && !toc.matches(':hover'))) return false;
  const dr = dir.getBoundingClientRect();
  if (inRect(dr, 2)) return true;
  if (tr.width > 0 && dr.width > 0) {
    const gapL = Math.min(tr.right, dr.right) - 2;
    const gapR = Math.max(tr.left, dr.left) + 2;
    const gapT = Math.min(tr.top, dr.top) - 3;
    const gapB = Math.max(tr.bottom, dr.bottom) + 3;
    if (x >= gapL && x <= gapR && y >= gapT && y <= gapB) return true;
  }
  return false;
}

export function scheduleConvTocClose(delayMs = 180) {
  cancelConvTocClose();
  convTocHoverTimer = setTimeout(() => {
    convTocHoverTimer = 0;
    const toc = $('convToc');
    const dir = toc?.querySelector('.toc-directory');
    if (toc?.matches(':hover') || dir?.matches(':hover') || isPointerNearConvToc(convTocLastPointer.x, convTocLastPointer.y)) {
      return;
    }
    setConvTocOpen(false);
  }, delayMs);
}

export function isHiddenAutoResumeUser(opts, text) {
  if (opts && (opts.hidden || opts.isAutoResume)) return true;
  return /^(?:\[系统提示：服务刚发生重启|\[继续之前的 \d+ 个提问，以下答案已一次收齐\]|\[继续之前提问\])/.test(String(text || '').trim());
}

function TurnOutlineView({ entries, keepOpen }) {
  const handleJump = (item, idx, entryBtn) => {
    if (item.loaded && item.turnNode?.isConnected) {
      const sc = $('scroll');
      if (sc) {
        sc._pinBottom = false;
        sc._programmaticScrollAt = performance.now();
      }
      item.turnNode.scrollIntoView({ behavior: 'smooth', block: 'start' });
      highlightJumpTurn(item.turnNode);
      syncActiveTocTick(idx);
    } else {
      jumpToOutlineTurn(item, item.turnIndex, entryBtn);
    }
  };

  return (
    <>
      <div className="toc-scroll">
        {entries.map((item, idx) => {
          const label = item.text || `第 ${idx + 1} 轮`;
          return (
            <button
              key={`tick-${idx}-${item.msgId || item.turnIndex}`}
              type="button"
              className="toc-row"
              title={label.slice(0, 60)}
              data-idx={String(idx)}
              onClick={(e) => {
                e.currentTarget?.blur?.();
                const entryBtn = $('convToc')?.querySelector(`.toc-entry[data-idx="${idx}"]`);
                handleJump(item, idx, entryBtn);
              }}
              onMouseEnter={() => {
                $('convToc')?.querySelectorAll('.toc-entry').forEach((n, i) => n.classList.toggle('active', i === idx));
              }}
            >
              <span className="toc-bar" />
            </button>
          );
        })}
      </div>
      <div
        className={`toc-directory${keepOpen ? ' open' : ''}`}
        onMouseEnter={() => { cancelConvTocClose(); setConvTocOpen(true); }}
        onMouseLeave={() => scheduleConvTocClose(170)}
      >
        <div className="toc-dir-head">{`对话历史 (${entries.length})`}</div>
        <div className="toc-dir-list">
          {entries.map((item, idx) => {
            const label = item.text || `第 ${idx + 1} 轮`;
            const tsLabel = item.ts ? fmtMsgTime(item.ts) : '';
            return (
              <button
                key={`entry-${idx}-${item.msgId || item.turnIndex}`}
                type="button"
                className="toc-entry"
                data-idx={String(idx)}
                onClick={(e) => {
                  e.currentTarget?.blur?.();
                  handleJump(item, idx, e.currentTarget);
                }}
              >
                <span className="toc-entry-t">{label}</span>
                {tsLabel && <span className="toc-entry-time">{tsLabel}</span>}
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}

export function updateTurnOutline() {
  const toc = $('convToc');
  if (!toc) return;
  const domTurns = [...$('thread').querySelectorAll('.u-turn')];
  const omitted = Math.max(0, Number(S.omittedUserTurns || 0));
  const outlinePrefix = (omitted > 0 && Array.isArray(S.turnOutline))
    ? S.turnOutline.slice(0, omitted)
    : [];
  const entries = [];
  for (let i = 0; i < outlinePrefix.length; i++) {
    const item = outlinePrefix[i] || {};
    const text = String(item.text || '').trim().replace(/\s+/g, ' ');
    if (isHiddenAutoResumeUser(item, text)) continue;
    entries.push({
      loaded: false,
      turnIndex: item.turnIndex != null ? Number(item.turnIndex) : i,
      eventIndex: item.eventIndex != null ? Number(item.eventIndex) : null,
      msgId: item.msgId || '',
      ts: Number(item.ts || 0),
      text,
      turnNode: null,
    });
  }
  for (let i = 0; i < domTurns.length; i++) {
    const node = domTurns[i];
    if (node.classList.contains('is-hidden-sys')) continue;
    entries.push({
      loaded: true,
      turnIndex: omitted + i,
      eventIndex: null,
      msgId: node.dataset.msgId || '',
      ts: Number(node.dataset.ts || 0),
      text: (node.dataset.text || '').trim().replace(/\s+/g, ' '),
      turnNode: node,
    });
  }
  if (!entries.length || $('thread').classList.contains('hide')) {
    cancelConvTocClose();
    setConvTocOpen(false);
    toc.hidden = true;
    unmountReactHost(toc);
    return;
  }
  const prevRailScrollTop = toc.querySelector('.toc-scroll')?.scrollTop || 0;
  const prevDirScrollTop = toc.querySelector('.toc-dir-list')?.scrollTop || 0;
  const keepOpen = convTocDirOpen || toc.matches(':hover') || Boolean(toc.querySelector('.toc-directory:hover'));
  toc.hidden = false;
  renderReactHost(toc, <TurnOutlineView entries={entries} keepOpen={keepOpen} />);
  requestAnimationFrame(() => {
    const rail = toc.querySelector('.toc-scroll');
    const dirList = toc.querySelector('.toc-dir-list');
    if (prevRailScrollTop > 0 && rail) rail.scrollTop = prevRailScrollTop;
    if (prevDirScrollTop > 0 && dirList) dirList.scrollTop = prevDirScrollTop;
    syncActiveTocTick();
    syncConvTocLayout();
  });
}

export function syncConvTocLayout() {
  const toc = $('convToc');
  const chatCol = $('chatCol');
  const thread = $('thread');
  if (!toc || !chatCol || toc.hidden || !thread || thread.classList.contains('hide')) return;
  const chatRect = chatCol.getBoundingClientRect();
  const chatW = chatRect.width;
  if (chatW <= 0) return;

  const narrow = chatW < 880;
  toc.classList.toggle('toc-auto-hidden', narrow);
  toc.classList.toggle('toc-col-narrow', narrow);
  if (narrow) return;

  const dir = toc.querySelector('.toc-directory');
  if (!dir) return;
  const tocRect = toc.getBoundingClientRect();
  const leftSpace = Math.floor(tocRect.left - chatRect.left - 12);
  const rightSpace = Math.floor(chatRect.right - tocRect.right - 12);
  const maxH = Math.max(140, Math.min(360, Math.floor(chatRect.height - 32)));
  dir.style.maxHeight = `${maxH}px`;

  if (rightSpace >= 150) {
    dir.classList.add('flip-right');
    const w = Math.min(248, rightSpace);
    dir.style.width = `${w}px`;
    dir.style.maxWidth = `${rightSpace}px`;
    dir.classList.toggle('is-compact', w < 196);
  } else {
    dir.classList.remove('flip-right');
    const avail = Math.max(140, leftSpace);
    const w = Math.min(248, avail);
    dir.style.width = `${w}px`;
    dir.style.maxWidth = `${avail}px`;
    dir.classList.toggle('is-compact', w < 196);
  }
}

export function initConvTocAdaptive() {
  if (convTocObserverBound) return;
  convTocObserverBound = true;
  const toc = $('convToc');
  const chatCol = $('chatCol');
  if (toc) {
    toc.addEventListener('mouseenter', () => { cancelConvTocClose(); setConvTocOpen(true); syncConvTocLayout(); });
    toc.addEventListener('mouseleave', () => { scheduleConvTocClose(170); });
    toc.addEventListener('focusin', () => { cancelConvTocClose(); setConvTocOpen(true); syncConvTocLayout(); });
    toc.addEventListener('focusout', () => { scheduleConvTocClose(110); });
  }
  document.addEventListener('pointermove', (e) => {
    convTocLastPointer = { x: Number(e.clientX), y: Number(e.clientY) };
    if (!convTocDirOpen) return;
    if (isPointerNearConvToc(convTocLastPointer.x, convTocLastPointer.y)) cancelConvTocClose();
    else if (!convTocHoverTimer) scheduleConvTocClose(90);
  }, { passive: true });
  if (chatCol && typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => syncConvTocLayout());
    ro.observe(chatCol);
  }
  window.addEventListener('resize', syncConvTocLayout, { passive: true });
}

export function syncActiveTocTick(forceIdx) {
  const toc = $('convToc');
  if (!toc || toc.hidden) return;
  const rows = toc.querySelectorAll('.toc-row');
  if (!rows.length) return;
  let activeIdx = forceIdx;
  if (activeIdx == null) {
    const turns = [...$('thread').querySelectorAll('.u-turn:not(.is-hidden-sys)')];
    if (!turns.length) return;
    const scrollBox = $('scroll');
    if (!scrollBox) return;
    const dist = scrollBox.scrollHeight - scrollBox.scrollTop - scrollBox.clientHeight;
    const noOverflow = scrollBox.scrollHeight <= scrollBox.clientHeight + 24;
    if ((scrollBox._pinBottom === true && dist <= 40) || noOverflow || dist <= 20) {
      activeIdx = rows.length - 1;
    } else {
      const topEdge = scrollBox.getBoundingClientRect().top + 80;
      let domActiveIdx = 0;
      for (let i = 0; i < turns.length; i++) {
        if (turns[i].getBoundingClientRect().top <= topEdge) domActiveIdx = i;
      }
      const offset = Math.max(0, rows.length - turns.length);
      activeIdx = Math.min(rows.length - 1, offset + domActiveIdx);
    }
  }
  rows.forEach((n, i) => n.classList.toggle('active', i === activeIdx));
  const dirEntries = toc.querySelectorAll('.toc-entry');
  dirEntries.forEach((n, i) => n.classList.toggle('active', i === activeIdx));
  const keepInContainer = (container, item) => {
    if (!container || !item || container.scrollHeight <= container.clientHeight) return;
    const cr = container.getBoundingClientRect();
    const ir = item.getBoundingClientRect();
    if (!cr.height || !ir.height) return;
    if (ir.top < cr.top) container.scrollTop += (ir.top - cr.top);
    else if (ir.bottom > cr.bottom) container.scrollTop += (ir.bottom - cr.bottom);
  };
  keepInContainer(toc.querySelector('.toc-scroll'), rows[activeIdx]);
  const dirList = toc.querySelector('.toc-dir-list');
  if (dirList && !dirList.matches(':hover')) keepInContainer(dirList, dirEntries[activeIdx]);
}

export function collectRevertCheckpoints(turns, turnIdx) {
  const slice = turns.slice(turnIdx);
  const checkpoints = [];
  const fileMap = new Map();
  let unrestorableCount = 0;
  let hasIncomplete = false;
  for (const tn of slice) {
    const cp = tn?._checkpoint;
    if (!cp) continue;
    if (cp.incomplete || cp.exact === false) hasIncomplete = true;
    if (Number(cp.unrestorableCount || 0) > 0) unrestorableCount += Number(cp.unrestorableCount || 0);
    if (!cp.id) continue;
    checkpoints.push(cp);
    for (const f of (Array.isArray(cp.files) ? cp.files : [])) {
      if (f?.restorable === false) continue;
      const p = String(f?.path || '').trim();
      if (!p || fileMap.has(p)) continue;
      fileMap.set(p, { path: p, action: f.action || 'modified' });
    }
  }
  let hasActiveChanges = false;
  if (S.busy && slice.length) {
    const lastTurn = slice[slice.length - 1];
    let cur = lastTurn?.nextElementSibling;
    while (cur && !cur.classList?.contains('u-turn')) {
      const lines = cur.classList?.contains('tool-line')
        ? [cur]
        : (typeof cur.querySelectorAll === 'function' ? [...cur.querySelectorAll('.tool-line')] : []);
      for (const line of lines) {
        const ev = line._ev || {};
        const kind = String(ev.kind || '').toLowerCase();
        if (kind !== 'edit' && kind !== 'write' && kind !== 'create' && kind !== 'delete') continue;
        hasActiveChanges = true;
        const diffs = Array.isArray(ev.diffs) ? ev.diffs : [];
        if (diffs.length) {
          for (const d of diffs) {
            const p = String(d?.path || ev.path || '').trim();
            if (p && !fileMap.has(p)) fileMap.set(p, { path: p, action: kind === 'create' ? 'created' : (kind === 'delete' ? 'deleted' : 'modified') });
          }
        } else if (ev.path && !fileMap.has(String(ev.path).trim())) {
          const p = String(ev.path).trim();
          fileMap.set(p, { path: p, action: kind === 'create' ? 'created' : (kind === 'delete' ? 'deleted' : 'modified') });
        }
      }
      cur = cur.nextElementSibling;
    }
  }
  return { checkpoints, files: [...fileMap.values()], multiTurn: slice.length > 1, hasActiveChanges, unrestorableCount, hasIncomplete };
}

function RevertConfirmBody({ files, multiTurn, unrestorableCount, hasIncomplete, onFinish }) {
  const [checked, setChecked] = useState(false);
  const scopeText = multiTurn ? '该轮及之后' : '本轮';
  const labelText = files.length
    ? `同时还原${scopeText}的文件改动（${files.length} 个文件）`
    : '同时还原进行中回合的文件改动';
  const incompleteHint = unrestorableCount > 0
    ? `（另有 ${unrestorableCount} 个超大或超上限文件未保存快照，不会自动还原）`
    : (hasIncomplete ? '（部分超大或超上限文件未保存快照，不会自动还原）' : '');
  const hintText = checked
    ? `将把下列已保存快照的文件恢复到本轮开始前的状态（本轮及之后新建的文件会被移除）。${incompleteHint}`
    : `不勾选则保留已修改的文件和代码。${incompleteHint}`;

  return (
    <>
      <div className="confirm-hd">
        <h3 className="confirm-title">撤销消息</h3>
        <button type="button" className="confirm-close" onClick={() => onFinish(false, false)}>×</button>
      </div>
      <div className="confirm-msg">撤销会移除这条及之后的对话，并把原消息放回输入框。</div>
      <div className={`revert-cp-box${checked ? ' is-active' : ''}`}>
        <label className="revert-cp-toggle">
          <input type="checkbox" className="revert-cp-check" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span className="revert-cp-label">{labelText}</span>
        </label>
        <div className="revert-cp-hint">{hintText}</div>
        {files.length > 0 && (
          <div className={`cp-file-list${checked ? '' : ' is-dimmed'}`}>
            {files.slice(0, 24).map((f, idx) => {
              const actLabel = f.action === 'created' ? '移除新建' : (f.action === 'deleted' ? '恢复已删' : '恢复内容');
              return (
                <div key={`${f.path}-${idx}`} className="cp-file-row">
                  <span className={`cp-act cp-act-${f.action || 'modified'}`}>{actLabel}</span>
                  <span className="cp-path">{f.path || ''}</span>
                </div>
              );
            })}
            {files.length > 24 && <div className="cp-more">{`…以及其他 ${files.length - 24} 个文件`}</div>}
          </div>
        )}
      </div>
      <div className="confirm-acts">
        <button type="button" className="confirm-cancel" onClick={() => onFinish(false, false)}>取消</button>
        <button type="button" className={checked ? 'confirm-danger' : 'confirm-primary'} onClick={() => onFinish(true, checked)}>
          {checked ? '撤销并还原文件' : '确认撤销'}
        </button>
      </div>
    </>
  );
}

export function openRevertConfirmDialog({ files = [], multiTurn = false, hasActiveChanges = false, unrestorableCount = 0, hasIncomplete = false } = {}) {
  if (!files.length && !hasActiveChanges) {
    return openConfirmDialog({
      title: '撤销',
      message: '撤销会移除这条及之后的对话，并把原消息放回输入框；文件和代码不变。',
      confirmText: '确认',
      cancelText: '取消',
      danger: false,
      zone: 'purple',
    }).then((ok) => ({ confirmed: Boolean(ok), restoreFiles: false }));
  }
  return new Promise((resolve) => {
    const bd = document.createElement('div');
    bd.className = 'confirm-backdrop';
    bd.dataset.zone = 'purple';
    document.body.appendChild(bd);
    const root = createRoot(bd);
    let done = false;
    window.__agyRevertConfirmOpen = true;
    const finishDlg = (confirmed, restoreFiles) => {
      if (done) return;
      done = true;
      window.__agyRevertConfirmOpen = false;
      document.removeEventListener('keydown', onKey, true);
      try { root.unmount(); } catch { /* ignore */ }
      bd.remove();
      resolve({ confirmed: Boolean(confirmed), restoreFiles: Boolean(confirmed && restoreFiles) });
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') { ev.stopPropagation(); finishDlg(false, false); }
    };
    document.addEventListener('keydown', onKey, true);
    bd.addEventListener('mousedown', (ev) => { if (ev.target === bd) finishDlg(false, false); });
    root.render(
      <div className="confirm-dialog" role="dialog" aria-modal="true">
        <RevertConfirmBody
          files={files}
          multiTurn={multiTurn}
          unrestorableCount={unrestorableCount}
          hasIncomplete={hasIncomplete}
          onFinish={finishDlg}
        />
      </div>,
    );
  });
}

export async function revertTurn(turnNode) {
  if (!S.sid || !turnNode || S._reverting) return;
  const compactLocked = typeof isSessionCompactingUI === 'function'
    ? isSessionCompactingUI()
    : (typeof ctxCompactInFlight !== 'undefined' && Boolean(ctxCompactInFlight));
  if (compactLocked) {
    toast('正在压缩上下文，请等压缩完成后再撤回消息', { duration: 3000, tone: 'info' });
    return;
  }
  const turns = [...$('thread').querySelectorAll('.u-turn')];
  const turnIdx = turns.indexOf(turnNode);
  if (turnIdx < 0) return;
  const targetSid = S.sid;
  const fromEndIndex = Math.max(0, turns.length - 1 - turnIdx);
  const fallbackText = turnNode.dataset.text || '';
  const lockedPayloadBase = {
    turnIndex: turnIdx + Number(S.omittedUserTurns || 0),
    fromEndIndex,
    msgId: turnNode.dataset.msgId || '',
    ts: Number(turnNode.dataset.ts || 0),
    text: fallbackText,
  };
  const cpInfo = collectRevertCheckpoints(turns, turnIdx);
  const choice = await openRevertConfirmDialog(cpInfo);
  if (!choice?.confirmed) return;
  if (S.sid !== targetSid) {
    toast('当前对话已切换，已取消撤回以避免误删其他对话', { duration: 3200, tone: 'warn' });
    return;
  }
  const payload = { ...lockedPayloadBase, restoreFiles: Boolean(choice.restoreFiles) };
  S._reverting = true;
  try {
    const r = await api('/api/session/' + targetSid + '/revert', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (S.sid !== targetSid) return;
    if (r.session && Number.isFinite(Number(r.session.lastCtxUsed)) && typeof setCtxUsage === 'function') {
      setCtxUsage({ used: Number(r.session.lastCtxUsed), size: resolveModelMaxContext(S.modelId) });
    }
    S._openGen = (S._openGen || 0) + 1;
    if (r.session?.eventSeq != null) S.lastServerEventSeq = Number(r.session.eventSeq);
    if (r.session?.compactionStats && typeof r.session.compactionStats === 'object') {
      S.compactionStats = r.session.compactionStats;
    } else if (r.deleted || r.session?.compactionCount != null) {
      S.compactionStats = { count: Number(r.session?.compactionCount || 0), auto: 0, manual: 0, last: null };
    }
    if (typeof renderStatsLine === 'function') renderStatsLine();
    if (thoughtFrame) { cancelAnimationFrame(thoughtFrame); thoughtFrame = null; }
    if (aiFrame) { cancelAnimationFrame(aiFrame); aiFrame = null; }
    cancelActiveThoughtTimer();
    S.thought = null;
    S.ai = null;
    S.lastAiEl = null;
    S.tools.clear();
    clearLiveStatus();
    clearAskDock();
    setBusy(false);

    const serverEvents = Array.isArray(r.events) ? r.events : [];
    const serverUserCount = serverEvents.filter((ev) => ev?.t === 'user' && !ev.hidden && !ev.isAutoResume).length;
    const isSessionEmpty = Boolean(r.deleted || serverEvents.length === 0 || serverUserCount === 0);

    if (turnNode.isConnected && $('thread').contains(turnNode)) {
      while (turnNode.nextSibling) turnNode.nextSibling.remove();
      turnNode.remove();
    }

    const domUserCountAfter = $('thread').querySelectorAll('.u-turn').length + Number(S.omittedUserTurns || 0);
    const expectedCompactIds = serverEvents
      .filter((ev) => ev?.t === 'ctx_compacted' && !ev.undone && ev.stage !== 'prune' && ev.compactionId)
      .map((ev) => String(ev.compactionId));
    const missingCompactCard = expectedCompactIds.some(
      (id) => !$('thread').querySelector(`.handover-card[data-compaction-id="${CSS.escape(id)}"]`),
    );
    const serverCompactNoticeCount = serverEvents.filter((ev) => ev?.t === 'ctx_compacted' && !ev.undone).length;
    const domCompactNoticeCount = $('thread').querySelectorAll('.turn-notice.compact, .handover-card[data-compaction-id]').length;
    const compactDomMismatch = missingCompactCard || domCompactNoticeCount !== serverCompactNoticeCount;
    if (!isSessionEmpty && ($('thread').children.length === 0 || domUserCountAfter !== serverUserCount || compactDomMismatch)) {
      S.historyOffset = 0;
      S.omittedUserTurns = 0;
      S.turnOutline = [];
      $('thread').innerHTML = '';
      const frag = document.createDocumentFragment();
      S._replaying = true;
      S._replayHost = frag;
      S._replayLastTs = 0;
      try {
        for (let i = 0; i < serverEvents.length; i++) {
          let ev = serverEvents[i];
          if (ev?.t === 'thought' && !ev.durationMs && ev.ts && serverEvents[i + 1]?.ts && serverEvents[i + 1]?.t !== 'user') {
            const d = Number(serverEvents[i + 1].ts) - Number(ev.ts);
            if (d > 0 && d < 120000) ev = { ...ev, durationMs: d };
          }
          onEvent(ev, true);
        }
        $('thread').appendChild(frag);
      } finally {
        S._replayHost = null;
        S._replaying = false;
        S._replayLastTs = 0;
      }
      window.AgyReview?.scheduleRefresh?.();
    }

    if (r.deleted) {
      if (S.es) { S.es.close(); S.es = null; }
      S.sid = null;
      try { window.dispatchEvent(new CustomEvent('agy:session-change', { detail: { sid: '' } })); } catch { /* ignore */ }
      S.sseConnected = false;
      window.AgyReview?.clearLocal?.();
      try { localStorage.removeItem(ACTIVE_SID_KEY); } catch { /* ignore */ }
      S.currentWorktree = null;
      if (typeof updateWorktreeChip === 'function') updateWorktreeChip(null);
      setWsName('新会话', S.draftCwd);
      document.querySelectorAll('.session, .pin-card').forEach((n) => n.classList.remove('on'));
    }
    if (isSessionEmpty) {
      S.historyOffset = 0;
      S.omittedUserTurns = 0;
      S.turnOutline = [];
      S.steps = [];
      if (typeof renderSteps === 'function') renderSteps();
      $('thread').innerHTML = '';
      clearMascotFall();
      showThread(false);
    } else {
      showThread(true);
      finishLiveStatusIdle();
    }
    let survivedCtxRaw = null;
    for (let i = serverEvents.length - 1; i >= 0; i -= 1) {
      const ev = serverEvents[i];
      if (!ev || typeof ev !== 'object') continue;
      if (ev.t === 'usage' && ev.raw && Number(ev.raw.used ?? ev.raw.inputTokens ?? 0) > 0) {
        survivedCtxRaw = ev.raw;
        break;
      }
      if (ev.t === 'ctx_compacted' && !ev.undone && Number(ev.after ?? ev.afterUsed ?? 0) > 0) {
        survivedCtxRaw = {
          used: Number(ev.after ?? ev.afterUsed ?? 0),
          size: Number(ev.size || 0) || resolveModelMaxContext(S.modelId),
          estimated: Boolean(ev.estimated || ev.estimatedAfter),
        };
        break;
      }
    }
    if (!survivedCtxRaw && Number(r.session?.lastCtxUsed || 0) > 0) {
      survivedCtxRaw = { used: Number(r.session.lastCtxUsed), size: resolveModelMaxContext(S.modelId) };
    }
    setCtxUsage(survivedCtxRaw);
    S.queue = [];
    S.queuePaused = false;
    renderQueueBar();
    S.goal = r.session?.goal || null;
    renderGoalBar();
    updateTurnOutline();
    const restoredReviewPack = r.restoredReviewPack && Array.isArray(r.restoredReviewPack.items) && r.restoredReviewPack.items.length
      ? r.restoredReviewPack
      : null;
    if (restoredReviewPack && S.sid) {
      window.AgyReview?.setSessionState?.(S.sid, restoredReviewPack.items, restoredReviewPack.summary || '');
    } else if (S.sid) {
      window.AgyReview?.refreshDom?.();
    }
    const inp = $('input');
    const restoredImgs = [];
    if (Array.isArray(r.restoredImages) && r.restoredImages.length) {
      r.restoredImages.forEach((im, idx) => {
        if (!im?.data || !im?.mimeType) return;
        const ordinal = idx + 1;
        restoredImgs.push({
          id: nextAttId('att'),
          ordinal,
          label: im.label || `图片 ${ordinal}`,
          name: im.name || `image-${ordinal}.png`,
          mimeType: im.mimeType,
          size: im.size || estBase64Bytes(im.data),
          data: im.data,
        });
      });
    } else if (Array.isArray(turnNode._turnImages) && turnNode._turnImages.length) {
      turnNode._turnImages.forEach((im, idx) => {
        const rawSrc = im?.src || (im?.data && im?.mimeType ? `data:${im.mimeType};base64,${im.data}` : '');
        const m = /^data:([^;]+);base64,(.+)$/.exec(rawSrc);
        if (!m) return;
        const ordinal = idx + 1;
        restoredImgs.push({
          id: nextAttId('att'),
          ordinal,
          label: im.label || `图片 ${ordinal}`,
          name: im.name || `image-${ordinal}.png`,
          mimeType: m[1],
          size: im.size || estBase64Bytes(m[2]),
          data: m[2],
        });
      });
    }
    const restoredFiles = Array.isArray(r.restoredFiles) && r.restoredFiles.length
      ? r.restoredFiles.map((f) => ({ ...f }))
      : (Array.isArray(turnNode._turnFiles) ? turnNode._turnFiles.map((f) => ({ ...f })) : []);
    S.pendingImages = restoredImgs;
    S.pendingFiles = restoredFiles;
    isRestoringDraft = true;
    try {
      renderAttChips();
      const restoredVal = r.restoredText != null ? r.restoredText : fallbackText;
      const isPlaceholderOnly = (restoredVal === '[图片]' && restoredImgs.length)
        || (/^\[附带 \d+ 个文件\]$/.test(restoredVal) && restoredFiles.length);
      inp.value = isPlaceholderOnly ? '' : restoredVal;
      syncEditorTrailingSentinel(inp);
      syncEditorHeightAndScroll(inp);
      syncSendReady();
    } finally {
      isRestoringDraft = false;
    }
    saveDraftNow(currentDraftScope());
    inp.focus();
    setStatus('已撤回消息');
    if (choice.restoreFiles && r.fileRestore) {
      const restoredN = r.fileRestore.restored?.length || 0;
      const removedN = r.fileRestore.removed?.length || 0;
      const skippedN = r.fileRestore.skipped?.length || 0;
      if (restoredN > 0 || removedN > 0 || skippedN > 0) {
        const parts = [];
        if (restoredN > 0) parts.push(`还原 ${restoredN} 个文件`);
        if (removedN > 0) parts.push(`移除 ${removedN} 个新建文件`);
        if (skippedN > 0) parts.push(`${skippedN} 个跳过`);
        toast(`已撤回并${parts.join('、')}`);
      } else {
        toast(restoredReviewPack ? `已撤回，${restoredReviewPack.items.length} 条批注已恢复到原文高亮` : '已撤回，原文已放回输入框');
      }
    } else {
      toast(restoredReviewPack ? `已撤回，${restoredReviewPack.items.length} 条批注已恢复到原文高亮` : '已撤回，原文已放回输入框');
    }
    refreshSessions().catch(() => {});
  } catch (err) {
    toast('撤回失败：' + err.message, { tone: 'err' });
  } finally {
    S._reverting = false;
  }
}

if (typeof window !== 'undefined') {
  Object.assign(window, {
    findOutlineTurnNode,
    highlightJumpTurn,
    jumpAdjacentUserTurn,
    jumpToOutlineTurn,
    setConvTocOpen,
    cancelConvTocClose,
    isPointerNearConvToc,
    scheduleConvTocClose,
    isHiddenAutoResumeUser,
    updateTurnOutline,
    syncConvTocLayout,
    initConvTocAdaptive,
    syncActiveTocTick,
    collectRevertCheckpoints,
    openRevertConfirmDialog,
    revertTurn,
  });
}
