import { renderReactHost } from '../shared/hosts.js';

const CTX_RING_CIRC = 53.41; // 2 * pi * 8.5

let ctxPopoverReqSeq = 0;
let ctxPrewarmCache = null; // { key, data, at }
let ctxPopoverLastData = null;
let ctxCompactInFlight = false;
let ctxCompactHttpPromise = null;
const ctxCompactStateBySid = new Map();
const ctxCompactHttpBySid = new Map();
const ctxLastCompactToastBySid = new Map();
let ctxPopoverObserver = null;
let ctxPopoverResizeBound = false;
let ctxLiveReloadTimer = null;

export function resolveModelMaxContext(modelId) {
  const id = String(modelId || S.modelId || S.serverSettings?.defaultModel || '');
  return window.AgyCore.catalog.resolveModelMaxContext(id, S.models);
}

export function resolveModelCompactLimit(modelId) {
  const id = String(modelId || S.modelId || S.serverSettings?.defaultModel || '');
  if (window.AgyCore.catalog?.resolveModelCompactLimit) {
    return window.AgyCore.catalog.resolveModelCompactLimit(id, S.models);
  }
  return resolveModelMaxContext(id);
}

/* ── Unified Intent-Based Prewarm & Auto-Release Manager ── */
if (typeof window !== 'undefined' && !window.__agyPrewarm) {
  window.__agyPrewarm = (() => {
    const scopes = new Map();
    const prefetchedUrls = new Set();

    const release = (scope) => {
      const rec = scopes.get(scope);
      if (!rec) return;
      scopes.delete(scope);
      if (rec.ttlTimer) clearTimeout(rec.ttlTimer);
      try { rec.abort?.abort(); } catch { /* ignore */ }
      try { rec.cleanup?.(); } catch { /* ignore */ }
    };

    const warm = (scope, fn, opts = {}) => {
      if (!scope || typeof fn !== 'function') return;
      const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : 15000;
      const prev = scopes.get(scope);
      if (prev && prev.active) {
        if (prev.ttlTimer) clearTimeout(prev.ttlTimer);
        if (ttlMs > 0) prev.ttlTimer = setTimeout(() => release(scope), ttlMs);
        return;
      }
      release(scope);
      const abort = typeof AbortController === 'function' ? new AbortController() : null;
      const rec = { active: true, abort, cleanup: null, ttlTimer: null };
      scopes.set(scope, rec);
      try {
        const maybeCleanup = fn({ signal: abort?.signal });
        if (typeof maybeCleanup === 'function') rec.cleanup = maybeCleanup;
        else if (maybeCleanup && typeof maybeCleanup.then === 'function') {
          maybeCleanup.then((c) => {
            if (scopes.get(scope) === rec && typeof c === 'function') rec.cleanup = c;
            else if (typeof c === 'function') { try { c(); } catch { /* ignore */ } }
          }).catch(() => {});
        }
      } catch { /* ignore */ }
      if (ttlMs > 0) {
        rec.ttlTimer = setTimeout(() => release(scope), ttlMs);
      }
    };

    const boundEls = new WeakMap();
    const bindIntent = (elNode, scope, onWarm, opts = {}) => {
      if (!elNode) return;
      let set = boundEls.get(elNode);
      if (!set) { set = new Set(); boundEls.set(elNode, set); }
      if (set.has(scope)) return;
      set.add(scope);
      const delayMs = Number.isFinite(opts.delayMs) ? opts.delayMs : 120;
      let timer = null;
      const start = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { timer = null; warm(scope, onWarm, opts); }, delayMs);
      };
      const cancel = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (opts.releaseOnLeave) release(scope);
      };
      elNode.addEventListener('pointerenter', start, { passive: true });
      elNode.addEventListener('focus', start, { passive: true });
      elNode.addEventListener('pointerleave', cancel, { passive: true });
      elNode.addEventListener('blur', cancel, { passive: true });
    };

    const prefetchAsset = (href, asType = 'script') => {
      if (!href || prefetchedUrls.has(href)) return;
      prefetchedUrls.add(href);
      const link = document.createElement('link');
      link.rel = 'prefetch';
      link.href = href;
      if (asType) link.as = asType;
      document.head.appendChild(link);
    };

    return { warm, release, bindIntent, prefetchAsset, has: (s) => scopes.has(s) };
  })();
}

export function isSessionCompactingUI(sid = S.sid) {
  const id = String(sid || '');
  if (!id) return false;
  if (ctxCompactHttpBySid.has(id)) return true;
  return Boolean(ctxCompactStateBySid.get(id));
}

export function renderCtxRingVisual() {
  const ring = $('ctxRingFill');
  const btn = $('ctxRingBtn');
  if (btn) btn.removeAttribute('title');
  const curModelId = String(S.modelId || '');
  const modelMax = resolveModelMaxContext(curModelId);
  const used = Math.max(0, Number(S.ctxUsage?.used || 0));
  const sameModelSize = (S.ctxUsage?.modelId && S.ctxUsage.modelId === curModelId) ? Number(S.ctxUsage?.size || 0) : 0;
  const size = sameModelSize > 0 ? sameModelSize : modelMax;
  const ratio = size > 0 ? Math.max(0, Math.min(1, used / size)) : 0;
  const pctInt = size > 0 ? Math.max(0, Math.min(100, Math.round((used / size) * 100))) : 0;
  if (ring) ring.style.strokeDashoffset = String((CTX_RING_CIRC * (1 - ratio)).toFixed(2));

  if (btn) btn.classList.remove('live');
  const tip = size > 0
    ? `上下文 ${fmtCount(used)} / ${fmtCount(size)} (${pctInt}%)`
    : `上下文 ${fmtCount(used)} tokens`;
  ctxCompactInFlight = isSessionCompactingUI();
  if (btn) {
    btn.classList.toggle('is-compacting', ctxCompactInFlight);
    btn.setAttribute('data-tip', ctxCompactInFlight ? `正在压缩中…… · ${tip}` : tip);
    btn.setAttribute('aria-label', ctxCompactInFlight ? `正在压缩中…… · ${tip}` : tip);
  }
}

export function setCtxUsage(raw) {
  const curModelId = String(S.modelId || '');
  const modelMax = resolveModelMaxContext(curModelId);
  const pop = $('ctxPopover');
  if (!raw) {
    S.ctxUsage = null;
    renderCtxRingVisual();
    if (pop && !pop.hidden) loadCtxPopoverData().catch(() => {});
    return;
  }
  const used = Number(raw.used ?? raw.inputTokens ?? 0);
  const reported = Number(raw.size || 0);
  const size = (Number.isFinite(reported) && reported > 0) ? reported : modelMax;
  if (!Number.isFinite(used)) return;
  if (S.ctxUsage && S.ctxUsage.used === used && S.ctxUsage.size === size && S.ctxUsage.modelId === curModelId) return;
  const pctInt = size > 0 ? Math.max(0, Math.min(100, Math.round((used / size) * 100))) : 0;
  S.ctxUsage = { used, size, pct: pctInt, modelId: curModelId };
  renderCtxRingVisual();
  if (pop && !pop.hidden && !isSessionCompactingUI()) {
    if (ctxLiveReloadTimer) clearTimeout(ctxLiveReloadTimer);
    ctxLiveReloadTimer = setTimeout(() => {
      ctxLiveReloadTimer = null;
      const p = $('ctxPopover');
      if (p && !p.hidden && !isSessionCompactingUI()) loadCtxPopoverData().catch(() => {});
    }, 220);
  }
}

export function invalidateCtxPrewarmCache() {
  ctxPrewarmCache = null;
}

function getCtxEndpointAndKey() {
  const curCwd = (typeof activeWorkspaceCwd === 'function' ? activeWorkspaceCwd() : '') || S.draftCwd || S.serverSettings?.cwd || '';
  const endpoint = S.sid
    ? `/api/session/${S.sid}/context?model=${encodeURIComponent(S.modelId || '')}`
    : `/api/context/preview?cwd=${encodeURIComponent(curCwd)}&model=${encodeURIComponent(S.modelId || '')}`;
  const key = `${endpoint}|u:${Number(S.ctxUsage?.used || 0)}`;
  return { endpoint, key };
}

export function closeCtxPopover(opts = {}) {
  window.AgyOverlayHistory?.remove?.('ctxPopover', { fromPopState: Boolean(opts?.fromPopState) });
  if (ctxLiveReloadTimer) { clearTimeout(ctxLiveReloadTimer); ctxLiveReloadTimer = null; }
  const pop = $('ctxPopover');
  const btn = $('ctxRingBtn');
  if (typeof animateOutAndHide === 'function') animateOutAndHide(pop, 135);
  else if (pop) pop.hidden = true;
  if (btn) {
    btn.classList.remove('open');
    btn.setAttribute('aria-expanded', 'false');
  }
  window.__agyPrewarm?.release?.('ctx-popover');
}

export function getCtxCompactBlockReason(data = ctxPopoverLastData, { skipHistoryCheck = false } = {}) {
  if (!S.sid) return '当前尚未开始对话';
  if (isSessionCompactingUI()) return '正在压缩中……';
  if (S.busy) return '回复生成中，结束后再压缩';
  if (typeof hasRunningBgSubagents === 'function' && hasRunningBgSubagents()) {
    return '后台子代理运行中，结束后再压缩';
  }
  if (!skipHistoryCheck && !data?.canCompact) return '当前暂无可压缩的早期对话';
  return '';
}

function getCompactBtnMeta() {
  const activeCompact = isSessionCompactingUI();
  const reason = getCtxCompactBlockReason();
  const scCombo = (typeof shortcuts !== 'undefined' && shortcuts?.manualCompact) ? shortcuts.manualCompact : '';
  const scHint = scCombo ? `（快捷键 ${scCombo}）` : '';
  const dataHarness = String(ctxPopoverLastData?.activeHarness || '').trim().toLowerCase();
  const isKimiHarness = dataHarness ? dataHarness === 'kimi' : String(S.modelId || '').startsWith('custom:');
  const engineLabel = isKimiHarness ? 'Kimi Code 原生 /compact' : 'Antigravity 原生 /compact';
  return {
    activeCompact,
    disabled: Boolean(reason),
    label: activeCompact ? '压缩中…' : '压缩',
    title: reason ? `${reason}${scHint}` : `调用 ${engineLabel} 压缩上下文${scHint}`,
  };
}

export function syncCtxCompactBtnState(targetBtn = null) {
  const btn = targetBtn || $('ctxPopover')?.querySelector?.('.ctx-pop-compact-btn');
  if (!btn) return;
  const meta = getCompactBtnMeta();
  btn.classList.toggle('is-disabled', meta.disabled);
  btn.setAttribute('aria-disabled', meta.disabled ? 'true' : 'false');
  btn.textContent = meta.label;
  btn.title = meta.title;
}

export function refreshCtxCompactMirror({ forceRender = false } = {}) {
  const next = isSessionCompactingUI();
  const changed = ctxCompactInFlight !== next;
  ctxCompactInFlight = next;
  ctxCompactHttpPromise = ctxCompactHttpBySid.get(String(S.sid || ''))?.promise || null;
  if (!forceRender && !changed) return;
  renderCtxRingVisual();
  syncCtxCompactBtnState();
  if (typeof syncSendReady === 'function') {
    try { syncSendReady(); } catch { /* ignore */ }
  }
  if (!next) {
    if (typeof resetCompactLiveStatus === 'function') resetCompactLiveStatus();
    invalidateCtxPrewarmCache();
    if ($('ctxPopover') && !$('ctxPopover').hidden) loadCtxPopoverData().catch(() => {});
  }
}

export function setSessionCompactingFlag(sid, active) {
  const id = String(sid || '');
  if (!id) return;
  if (active) ctxCompactStateBySid.set(id, true);
  else ctxCompactStateBySid.delete(id);
  if (ctxCompactStateBySid.size > 200) {
    ctxCompactStateBySid.delete(ctxCompactStateBySid.keys().next().value);
  }
  if (id === String(S.sid || '')) refreshCtxCompactMirror({ forceRender: true });
}

export function setCtxCompacting(active) {
  setSessionCompactingFlag(S.sid, active);
}

export function resetCtxCompactUiForSessionSwitch() {
  ctxPopoverLastData = null;
  ctxPopoverReqSeq += 1;
  invalidateCtxPrewarmCache();
  refreshCtxCompactMirror({ forceRender: true });
}

export function notifyCtxCompactionDone(rec = {}, opts = {}) {
  const isCurrentSession = opts?.isCurrentSession !== false;
  const sessionKey = String(rec.sessionId || S.sid || '');
  const id = String(rec.compactionId || rec.id || '');
  if (id && ctxLastCompactToastBySid.get(sessionKey) === id) return;
  if (id) {
    ctxLastCompactToastBySid.set(sessionKey, id);
    if (ctxLastCompactToastBySid.size > 100) {
      ctxLastCompactToastBySid.delete(ctxLastCompactToastBySid.keys().next().value);
    }
  }
  const before = Number(rec.beforeUsed ?? rec.before ?? 0);
  const after = Number(rec.afterUsed ?? rec.after ?? 0);
  const freed = Math.max(0, before - after);
  const prefix = rec.method === 'native'
    ? (rec.nativeHarness === 'kimi' ? 'Kimi Code 原生压缩完成' : 'Antigravity 原生压缩完成')
    : '压缩完成';
  const detail = freed > 0 && before > 0
    ? `已释放 ${fmtCount(freed)} tokens（${fmtCount(before)} → ${fmtCount(after)}）`
    : (rec.method === 'native' ? '内核上下文已原地整理' : '早期对话已归并为摘要');
  if (isCurrentSession) {
    toast(`${prefix}：${detail}`, { duration: 3200, tone: 'ok' });
  } else {
    const label = String(opts?.targetTitle || '原会话').trim() || '原会话';
    toast(`「${label}」${prefix}：${detail}（非当前查看会话，当前会话未压缩）`, { duration: 4800, tone: 'ok' });
  }
}

export function applyCtxCompactedEvent(ev = {}, targetSid = S.sid) {
  const curId = String(S.sid || '');
  const tId = String(targetSid || curId || '');
  if (tId && curId && tId !== curId) {
    setSessionCompactingFlag(tId, false);
    return;
  }
  const size = Number(ev.size || 0) || resolveModelMaxContext(S.modelId);
  const rawAfter = ev.after != null ? ev.after : ev.afterUsed;
  if (rawAfter != null && Number.isFinite(Number(rawAfter))) {
    setCtxUsage({ used: Number(rawAfter), size });
  }
  const wasCompacting = isSessionCompactingUI(curId);
  setSessionCompactingFlag(curId, false);
  if (!ev.undone && ev.stage !== 'prune' && (ev.compactionId || wasCompacting)) {
    notifyCtxCompactionDone({ ...ev, sessionId: curId }, { isCurrentSession: true });
  }
}

export function triggerManualContextCompact() {
  return runCtxManualCompact({ fromShortcut: true });
}

export async function runCtxManualCompact({ fromShortcut = false } = {}) {
  const targetSid = String(S.sid || '');
  if (!targetSid || ctxCompactHttpBySid.has(targetSid) || isSessionCompactingUI(targetSid)) {
    toast('正在压缩上下文中，请稍候…', { duration: 3600 });
    return ctxCompactHttpBySid.get(targetSid)?.promise || undefined;
  }
  const reason = getCtxCompactBlockReason(ctxPopoverLastData, { skipHistoryCheck: fromShortcut });
  if (reason) {
    toast(reason, { duration: 4500 });
    return;
  }
  const listTitle = (typeof lastSessions !== 'undefined' && Array.isArray(lastSessions))
    ? (lastSessions.find((x) => x && x.id === targetSid)?.title || '')
    : '';
  const targetTitle = String(S.currentTitle || listTitle || '原会话').replace(/\s+/g, ' ').trim().slice(0, 20);
  ctxCompactStateBySid.set(targetSid, true);
  refreshCtxCompactMirror({ forceRender: true });
  if (typeof setLiveStatusPhase === 'function') {
    setLiveStatusPhase('compacting', '正在压缩上下文，请稍候…');
    if (typeof keepLiveStatusAtBottom === 'function') keepLiveStatusAtBottom();
  }
  toast('已开始压缩上下文，完成后会通知你', { duration: 2600 });
  const taskPromise = (async () => {
    try {
      const res = await api(`/api/session/${encodeURIComponent(targetSid)}/compact`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const stillViewingTarget = String(S.sid || '') === targetSid;
      if (res?.compacted) {
        const rec = res.record || {};
        if (stillViewingTarget) {
          applyCtxCompactedEvent({ ...rec, compactionId: rec.id || rec.compactionId, source: 'manual' }, targetSid);
        } else {
          setSessionCompactingFlag(targetSid, false);
          notifyCtxCompactionDone({ ...rec, sessionId: targetSid }, { targetTitle, isCurrentSession: false });
        }
      } else {
        setSessionCompactingFlag(targetSid, false);
        toast(stillViewingTarget
          ? (res?.message || '当前历史较短，无需压缩')
          : `「${targetTitle}」${res?.message || '当前历史较短，无需压缩'}`, { duration: 3600 });
      }
    } catch (e) {
      const stillViewingTarget = String(S.sid || '') === targetSid;
      setSessionCompactingFlag(targetSid, false);
      const msg = e?.message || '压缩失败';
      toast(stillViewingTarget ? msg : `「${targetTitle}」压缩失败：${msg}`, { duration: 4800, tone: 'err' });
    } finally {
      ctxCompactHttpBySid.delete(targetSid);
      setSessionCompactingFlag(targetSid, false);
      refreshCtxCompactMirror({ forceRender: true });
    }
  })();
  ctxCompactHttpBySid.set(targetSid, { promise: taskPromise, title: targetTitle });
  refreshCtxCompactMirror({ forceRender: true });
  return taskPromise;
}

function CtxPopoverView({ data }) {
  const curModelId = String(S.modelId || data?.model || '');
  const norm = window.AgyCore.normalize.contextData(data, curModelId, S.ctxUsage?.used, S.models);
  const maxCtx = norm.maxCtx;
  const items = Array.isArray(data?.items) ? data.items : [];
  const itemsSum = items.reduce((sum, it) => sum + Math.max(0, Number(it.tokens || 0)), 0);
  const windowSize = maxCtx > 0 ? maxCtx : 0;
  const denom = Math.max(windowSize, itemsSum);
  const btnMeta = getCompactBtnMeta();
  const visibleItems = items.filter((it) => {
    const tk = Number(it.tokens || 0);
    return !(tk <= 0 && (it.id === 'compaction' || it.id === 'overhead' || it.id === 'attachments' || it.id === 'unattributed'));
  });

  const liveUsed = Number(data?.reportedUsed || data?.totalTokens || itemsSum || 0);
  const lastStep = data?.lastStepUsage && typeof data.lastStepUsage === 'object' ? data.lastStepUsage : null;
  const cacheRead = Number(lastStep?.cacheReadTokens || 0);
  const stepInTotal = Number(lastStep?.inputTokens || 0) + cacheRead + Number(lastStep?.cacheWriteTokens || 0);
  const cacheHitPct = (cacheRead > 0 && stepInTotal > 0) ? Math.round((cacheRead / stepInTotal) * 100) : 0;
  const limitLabel = maxCtx > 0 ? `${fmtCount(liveUsed)} / ${fmtCount(maxCtx)}` : `${fmtCount(liveUsed)} tokens`;
  const limitTitle = cacheHitPct > 0
    ? `${limitLabel} · 最近一步缓存命中 ${cacheHitPct}% · 构成为估算占比`
    : `${limitLabel} · 构成为估算占比`;

  return (
    <>
      <div className="ctx-pop-head">
        <div className="ctx-pop-top-row">
          <div className="ctx-pop-limit" title={limitTitle}>
            {limitLabel}
          </div>
          <button
            type="button"
            className={`ctx-pop-compact-btn${btnMeta.disabled ? ' is-disabled' : ''}`}
            aria-disabled={btnMeta.disabled ? 'true' : 'false'}
            title={btnMeta.title}
            onClick={(e) => { e.stopPropagation(); runCtxManualCompact(); }}
          >
            {btnMeta.label}
          </button>
        </div>
      </div>

      <div className="ctx-pop-bar">
        {itemsSum <= 0 || windowSize <= 0 ? (
          <div className="ctx-pop-seg empty" />
        ) : (
          items.map((it, idx) => {
            const tk = Number(it.tokens || 0);
            if (tk <= 0) return null;
            const wPct = (tk / denom) * 100;
            return (
              <div
                key={it.id || idx}
                className={`ctx-pop-seg seg-${it.color || 'misc'}`}
                style={{ width: `${wPct.toFixed(3)}%` }}
                title={`${it.label}: ${fmtCount(tk)} tokens（占已用 ${it.pctOfUsed ?? 0}%）`}
              />
            );
          })
        )}
      </div>

      <div className="ctx-pop-list">
        {visibleItems.map((it, idx) => {
          const tk = Number(it.tokens || 0);
          return (
            <div key={it.id || idx} className="ctx-pop-row">
              <div className="ctx-pop-row-left">
                <span className={`ctx-pop-dot seg-${it.color || 'misc'}`} />
                <span className="ctx-pop-label">{it.label}</span>
                {it.detail && <span className="ctx-pop-detail">{it.detail}</span>}
              </div>
              <div className="ctx-pop-row-right">
                <span className="ctx-pop-tokens">{fmtCount(tk)}</span>
                <span className="ctx-pop-pct">{`${it.pctOfUsed ?? 0}%`}</span>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

export function renderCtxPopoverContent(data) {
  const pop = $('ctxPopover');
  if (!pop) return;
  ctxPopoverLastData = data || null;
  // 若 CLI 账本返回更新的真实水位且当前会话一致，立即把外圈圆环同步对齐
  const syncedUsed = Number(data?.reportedUsed || 0);
  const syncedSize = Number(data?.maxContext || 0);
  if (data && data.sessionId && String(data.sessionId) === String(S.sid || '') && syncedUsed > 0 && !isSessionCompactingUI()) {
    const curModelId = String(S.modelId || '');
    const size = syncedSize > 0 ? syncedSize : resolveModelMaxContext(curModelId);
    if (!S.ctxUsage || S.ctxUsage.used !== syncedUsed || (size > 0 && S.ctxUsage.size !== size)) {
      const pctInt = size > 0 ? Math.max(0, Math.min(100, Math.round((syncedUsed / size) * 100))) : 0;
      S.ctxUsage = { used: syncedUsed, size, pct: pctInt, modelId: curModelId };
      renderCtxRingVisual();
    }
  }
  renderReactHost(pop, <CtxPopoverView data={data} />);
  syncCtxPopoverGeometry();
}

export function syncCtxPopoverGeometry() {
  const pop = $('ctxPopover');
  if (!pop || pop.hidden) return;
  const bar = $('bgAgentsBar');
  const barVisible = Boolean(bar && !bar.hidden && !$('chatCol')?.classList.contains('is-empty') && bar.getBoundingClientRect().width > 0);
  if (barVisible) {
    if (pop.parentElement !== bar) bar.appendChild(pop);
    if (typeof syncSingleBarPopover === 'function') {
      syncSingleBarPopover(pop);
      return;
    }
  } else {
    const shell = $('composer')?.parentElement;
    if (shell && pop.parentElement !== shell) shell.appendChild(pop);
  }
  const anchorEl = barVisible ? bar : ($('composer') || $('modelBtn'));
  if (!anchorEl) return;
  const aRect = anchorEl.getBoundingClientRect();
  if (!aRect.width) return;
  const pad = 12;
  const maxAuto = barVisible ? aRect.width : Math.min(aRect.width, 480);
  const targetWidth = Math.max(240, Math.min(maxAuto, window.innerWidth - pad * 2));
  const rawLeft = barVisible ? aRect.left : (aRect.left + (aRect.width - targetWidth) / 2);
  const targetLeftViewport = Math.max(pad, Math.min(rawLeft, window.innerWidth - pad - targetWidth));
  const parentEl = pop.offsetParent || pop.parentElement || $('composer');
  window.AgyResizable?.ensureHandles?.(pop);
  if (window.AgyResizable?.applyBarPopoverSize?.(pop, {
    anchorLeftViewport: targetLeftViewport,
    parentEl,
    autoWidth: targetWidth,
  })) {
    return;
  }
  const parentRect = parentEl.getBoundingClientRect();
  const relLeft = targetLeftViewport - (parentRect.left + (parentEl.clientLeft || 0));
  pop.style.left = `${relLeft.toFixed(1)}px`;
  pop.style.right = 'auto';
  pop.style.width = `${targetWidth.toFixed(1)}px`;
  pop.style.maxWidth = `${targetWidth.toFixed(1)}px`;
  pop.classList.toggle('is-compact', targetWidth < 280);
}

function ensureCtxPopoverObserver() {
  if (!ctxPopoverObserver && typeof ResizeObserver === 'function') {
    ctxPopoverObserver = new ResizeObserver(() => syncCtxPopoverGeometry());
    const bar = $('bgAgentsBar');
    if (bar) ctxPopoverObserver.observe(bar);
    const comp = $('composer');
    if (comp) ctxPopoverObserver.observe(comp);
  }
  if (!ctxPopoverResizeBound) {
    ctxPopoverResizeBound = true;
    window.addEventListener('resize', () => syncCtxPopoverGeometry(), { passive: true });
  }
}

export async function loadCtxPopoverData({ preferCache = false } = {}) {
  const seq = ++ctxPopoverReqSeq;
  const reqSid = String(S.sid || '');
  const { endpoint, key } = getCtxEndpointAndKey();
  if (preferCache && ctxPrewarmCache && ctxPrewarmCache.key === key && (Date.now() - ctxPrewarmCache.at) < 15000) {
    renderCtxPopoverContent(ctxPrewarmCache.data);
    return;
  }
  const data = await api(endpoint);
  if (seq !== ctxPopoverReqSeq || String(S.sid || '') !== reqSid) return;
  ctxPrewarmCache = { key, data, at: Date.now() };
  renderCtxPopoverContent(data);
}

export function prewarmCtxPopover({ signal } = {}) {
  const { endpoint, key } = getCtxEndpointAndKey();
  if (ctxPrewarmCache && ctxPrewarmCache.key === key && (Date.now() - ctxPrewarmCache.at) < 12000) {
    return () => { invalidateCtxPrewarmCache(); };
  }
  api(endpoint, signal ? { signal } : undefined)
    .then((data) => {
      if (signal?.aborted) return;
      ctxPrewarmCache = { key, data, at: Date.now() };
    })
    .catch(() => {});
  return () => { invalidateCtxPrewarmCache(); };
}

export async function openCtxPopover() {
  const pop = $('ctxPopover');
  const btn = $('ctxRingBtn');
  if (!pop || !btn) return;
  if (typeof cancelAnimatedClose === 'function') cancelAnimatedClose(pop);
  if (typeof closeUsagePopover === 'function') closeUsagePopover();
  if (typeof closeAcctPopover === 'function') closeAcctPopover();
  window.AgyIdeas?.closePopover?.();
  if (S.bgAgentsPopOpen) {
    S.bgAgentsPopOpen = false;
    $('bgAgentsBtn')?.setAttribute('aria-expanded', 'false');
    if (typeof renderBgAgentsBar === 'function') renderBgAgentsBar();
  }
  if (S.stepsExpanded) {
    S.stepsExpanded = false;
    if (typeof renderStepsDock === 'function') renderStepsDock();
  }
  ensureCtxPopoverObserver();
  pop.hidden = false;
  btn.classList.add('open');
  btn.setAttribute('aria-expanded', 'true');
  window.AgyOverlayHistory?.push?.('ctxPopover', (opts) => closeCtxPopover(opts));
  syncCtxPopoverGeometry();
  requestAnimationFrame(() => syncCtxPopoverGeometry());
  const { key: curCacheKey } = getCtxEndpointAndKey();
  const hasWarmData = Boolean(ctxPrewarmCache && ctxPrewarmCache.key === curCacheKey && (Date.now() - ctxPrewarmCache.at) < 15000);
  if (hasWarmData) {
    renderCtxPopoverContent(ctxPrewarmCache.data);
  } else if (!pop.childElementCount) {
    renderReactHost(pop, <div className="ctx-pop-loading">正在统计上下文成分…</div>);
    syncCtxPopoverGeometry();
  }
  try {
    await loadCtxPopoverData({ preferCache: hasWarmData });
  } catch (e) {
    if (!pop.hidden) {
      renderReactHost(pop, <div className="ctx-pop-loading">{e?.message || '上下文统计加载失败'}</div>);
    }
  }
}

export function toggleCtxPopover() {
  const pop = $('ctxPopover');
  if (!pop || pop.hidden || pop.classList.contains('is-closing')) openCtxPopover();
  else closeCtxPopover();
}

if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'ctxCompactInFlight', { get: () => ctxCompactInFlight, set: (v) => { ctxCompactInFlight = v; }, configurable: true });
  Object.defineProperty(window, 'ctxCompactHttpPromise', { get: () => ctxCompactHttpPromise, set: (v) => { ctxCompactHttpPromise = v; }, configurable: true });
  Object.defineProperty(window, 'ctxPopoverLastData', { get: () => ctxPopoverLastData, set: (v) => { ctxPopoverLastData = v; }, configurable: true });
  Object.assign(window, {
    resolveModelMaxContext,
    resolveModelCompactLimit,
    isSessionCompactingUI,
    renderCtxRingVisual,
    setCtxUsage,
    invalidateCtxPrewarmCache,
    closeCtxPopover,
    getCtxCompactBlockReason,
    syncCtxCompactBtnState,
    refreshCtxCompactMirror,
    setSessionCompactingFlag,
    setCtxCompacting,
    resetCtxCompactUiForSessionSwitch,
    notifyCtxCompactionDone,
    applyCtxCompactedEvent,
    triggerManualContextCompact,
    runCtxManualCompact,
    renderCtxPopoverContent,
    syncCtxPopoverGeometry,
    loadCtxPopoverData,
    prewarmCtxPopover,
    openCtxPopover,
    toggleCtxPopover,
  });
}
