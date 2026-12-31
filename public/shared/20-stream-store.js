(() => {
  'use strict';

  const root = window.AgyCore || (window.AgyCore = {});

  function createSessionsStream(opts = {}) {
    let es = null;
    let reconnectTimer = null;
    let retryDelay = 1200;
    let lastEventAt = 0;
    let bootId = '';
    let hadErr = false;

    function clearTimer() {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function close() {
      clearTimer();
      if (es) {
        try { es.close(); } catch { /* ignore */ }
        es = null;
      }
    }

    function connect() {
      close();
      if (typeof EventSource !== 'function') return null;
      const cur = new EventSource('/api/sessions/stream');
      es = cur;
      lastEventAt = performance.now();
      hadErr = false;

      cur.onopen = () => {
        if (es !== cur) return;
        lastEventAt = performance.now();
        retryDelay = 1200;
        const recovered = hadErr;
        hadErr = false;
        if (typeof opts.onActivity === 'function') opts.onActivity();
        if (typeof opts.onOpen === 'function') opts.onOpen({ recovered });
      };

      cur.onerror = () => {
        if (es !== cur) return;
        hadErr = true;
        if (typeof opts.onError === 'function') opts.onError(cur);
        if (cur.readyState === EventSource.CLOSED) {
          const wait = Math.min(5000, Number(retryDelay || 1200));
          retryDelay = Math.min(5000, Math.round(wait * 1.5));
          if (!reconnectTimer) {
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              connect();
              if (typeof opts.onReconnect === 'function') opts.onReconnect();
            }, wait);
          }
        }
      };

      cur.onmessage = (e) => {
        if (es !== cur) return;
        lastEventAt = performance.now();
        if (typeof opts.onActivity === 'function') opts.onActivity();
        let ev;
        try { ev = JSON.parse(e.data); } catch { return; }
        if (ev?.bootId) {
          if (bootId && bootId !== ev.bootId) {
            bootId = ev.bootId;
            if (typeof opts.onBootIdChange === 'function') opts.onBootIdChange(bootId);
          } else if (!bootId) {
            bootId = ev.bootId;
          }
        }
        const list = Array.isArray(ev?.data) ? ev.data : (Array.isArray(ev?.sessions) ? ev.sessions : null);
        if (ev?.t === 'sessions' && list && typeof opts.onSessions === 'function') {
          opts.onSessions(list, ev);
        } else if (ev?.t === 'sync_updated' && typeof opts.onSyncUpdated === 'function') {
          opts.onSyncUpdated(ev);
        } else if (ev?.t === 'token_usage' && typeof opts.onTokenUsage === 'function') {
          opts.onTokenUsage(ev);
        } else if (ev?.t === 'screenshot_captured' && typeof opts.onScreenshotCaptured === 'function') {
          opts.onScreenshotCaptured(ev);
        } else if (ev?.t === 'lan_kvm_pair_request' && typeof opts.onLanKvmPairRequest === 'function') {
          opts.onLanKvmPairRequest(ev);
        }
      };

      return cur;
    }

    return {
      connect,
      close,
      isOpen: () => Boolean(es && es.readyState !== EventSource.CLOSED),
      isHealthy: (maxStaleMs = 15000) => {
        if (!es || es.readyState === EventSource.CLOSED) return false;
        if (lastEventAt && (performance.now() - lastEventAt) > maxStaleMs) return false;
        return true;
      },
      getEventSource: () => es,
      getLastEventAt: () => lastEventAt,
      getBootId: () => bootId,
      setBootId: (id) => { bootId = String(id || ''); },
    };
  }

  function createSessionStream(opts = {}) {
    let es = null;
    let sid = null;
    let connected = false;
    let lastMsgAt = 0;
    let retryDelay = 1200;
    let reconnectTimer = null;
    let disconnectToastTimer = null;
    let syncFallbackTimer = null;
    let openSyncTimer = null;

    function clearTimers() {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (disconnectToastTimer) { clearTimeout(disconnectToastTimer); disconnectToastTimer = null; }
      if (syncFallbackTimer) { clearTimeout(syncFallbackTimer); syncFallbackTimer = null; }
      if (openSyncTimer) { clearTimeout(openSyncTimer); openSyncTimer = null; }
    }

    function close() {
      clearTimers();
      connected = false;
      sid = null;
      if (es) {
        try { es.close(); } catch { /* ignore */ }
        es = null;
      }
    }

    function connect(id, connectOpts = {}) {
      clearTimers();
      if (es) {
        try { es.close(); } catch { /* ignore */ }
        es = null;
      }
      sid = id || null;
      connected = false;
      if (!id || typeof EventSource !== 'function') return Promise.resolve(null);

      const isReconnect = Boolean(connectOpts.isReconnect);
      const staleNoticeDelayMs = Number(opts.staleNoticeDelayMs ?? 5000);

      let sinceSeq = 0;
      if (isReconnect && typeof opts.getSinceSeq === 'function') {
        try { sinceSeq = Math.max(0, Math.floor(Number(opts.getSinceSeq() || 0) || 0)); } catch { sinceSeq = 0; }
      }
      const streamUrl = (isReconnect && sinceSeq > 0)
        ? `/api/session/${encodeURIComponent(id)}/stream?sinceSeq=${sinceSeq}`
        : `/api/session/${encodeURIComponent(id)}/stream`;

      return new Promise((resolve) => {
        const cur = new EventSource(streamUrl);
        es = cur;
        lastMsgAt = performance.now();
        let settled = false;
        let hadError = isReconnect;
        let awaitingSyncForRecovery = false;
        const settle = () => {
          if (!settled) {
            settled = true;
            resolve(cur);
          }
        };
        const settleTimer = setTimeout(settle, 150);

        cur.onopen = () => {
          if (es !== cur || sid !== id) {
            try { cur.close(); } catch { /* ignore */ }
            return;
          }
          clearTimeout(settleTimer);
          if (disconnectToastTimer) { clearTimeout(disconnectToastTimer); disconnectToastTimer = null; }
          if (syncFallbackTimer) { clearTimeout(syncFallbackTimer); syncFallbackTimer = null; }
          if (openSyncTimer) { clearTimeout(openSyncTimer); openSyncTimer = null; }
          connected = true;
          retryDelay = 1200;
          lastMsgAt = performance.now();
          const recovered = hadError;
          hadError = false;
          if (typeof opts.onOpen === 'function') opts.onOpen({ id, isReconnect, recovered });
          if (recovered && typeof opts.onNeedSnapshotSync === 'function') {
            awaitingSyncForRecovery = true;
            openSyncTimer = setTimeout(() => {
              openSyncTimer = null;
              if (es !== cur || sid !== id || !awaitingSyncForRecovery) return;
              awaitingSyncForRecovery = false;
              opts.onNeedSnapshotSync(id);
            }, 2000);
          }
          settle();
        };

        cur.onmessage = (e) => {
          if (es !== cur || sid !== id) return;
          connected = true;
          lastMsgAt = performance.now();
          let ev;
          try { ev = JSON.parse(e.data); } catch { return; }
          if (typeof opts.onEvent === 'function') opts.onEvent(ev, id);
          if (awaitingSyncForRecovery && ev?.t === 'sync') {
            awaitingSyncForRecovery = false;
            if (openSyncTimer) { clearTimeout(openSyncTimer); openSyncTimer = null; }
            if (ev.replayedSinceSeq !== true && typeof opts.onNeedSnapshotSync === 'function') {
              opts.onNeedSnapshotSync(id);
            }
          }
        };

        cur.onerror = () => {
          if (es !== cur || sid !== id) return;
          hadError = true;
          connected = false;
          awaitingSyncForRecovery = false;
          if (openSyncTimer) { clearTimeout(openSyncTimer); openSyncTimer = null; }
          clearTimeout(settleTimer);
          settle();
          if (typeof opts.onError === 'function') opts.onError(id);
          if (staleNoticeDelayMs > 0 && !disconnectToastTimer && typeof opts.onDisconnectedStale === 'function') {
            disconnectToastTimer = setTimeout(() => {
              disconnectToastTimer = null;
              if (sid === id && !connected) opts.onDisconnectedStale(id);
            }, staleNoticeDelayMs);
          }
          if (!syncFallbackTimer && typeof opts.onNeedSnapshotSync === 'function') {
            syncFallbackTimer = setTimeout(() => {
              syncFallbackTimer = null;
              if (sid === id && !connected) opts.onNeedSnapshotSync(id);
            }, 1200);
          }
          if (cur.readyState === EventSource.CLOSED) {
            const wait = Math.min(4000, Number(retryDelay || 1200));
            retryDelay = Math.min(4000, Math.round(wait * 1.5));
            if (!reconnectTimer) {
              reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                if (sid === id) connect(id, { isReconnect: true }).catch(() => {});
              }, wait);
            }
          }
        };
      });
    }

    return {
      connect,
      close,
      clearTimers,
      isOpen: () => Boolean(es && es.readyState === EventSource.OPEN),
      isDead: () => !es || es.readyState === EventSource.CLOSED,
      isConnected: () => connected,
      isStale: (maxStaleMs = 13000) => {
        if (!es || es.readyState !== EventSource.OPEN) return true;
        return Boolean(lastMsgAt && (performance.now() - lastMsgAt) > maxStaleMs);
      },
      getEventSource: () => es,
      getLastMsgAt: () => lastMsgAt,
      getSessionId: () => sid,
    };
  }

  function createBrowserLiveStream(opts = {}) {
    let es = null;
    let sessionKey = '';

    function close() {
      if (es) {
        try { es.close(); } catch { /* ignore */ }
        es = null;
      }
      sessionKey = '';
    }

    function connect(params = {}) {
      const nextKey = String(params.sessionKey || 'default');
      if (es && sessionKey === nextKey && !params.force) return es;
      close();
      if (typeof EventSource !== 'function') return null;
      sessionKey = nextKey;
      const autoStart = params.autoStart === false ? '0' : '1';
      const vw = Number(params.vw || 0);
      const vh = Number(params.vh || 0);
      const vpQuery = (vw > 0 && vh > 0) ? `&vw=${Math.round(vw)}&vh=${Math.round(vh)}` : '';
      const url = `/api/browser/live/stream?autoStart=${autoStart}&session=${encodeURIComponent(sessionKey)}${vpQuery}`;
      const cur = new EventSource(url);
      es = cur;

      cur.onmessage = (e) => {
        if (es !== cur || sessionKey !== nextKey) return;
        let ev;
        try { ev = JSON.parse(e.data); } catch { return; }
        if (ev.t === 'status' && typeof opts.onStatus === 'function') opts.onStatus(ev, nextKey);
        else if (ev.t === 'frame_clear' && typeof opts.onFrameClear === 'function') opts.onFrameClear(ev, nextKey);
        else if (ev.t === 'frame' && ev.data && typeof opts.onFrame === 'function') opts.onFrame(ev, nextKey);
        else if (ev.t === 'pointer' && typeof opts.onPointer === 'function') opts.onPointer(ev, nextKey);
        else if (ev.t === 'pointer_nav' && typeof opts.onPointerNav === 'function') opts.onPointerNav(ev, nextKey);
        else if (ev.t === 'pointer_reset' && typeof opts.onPointerReset === 'function') opts.onPointerReset(ev, nextKey);
        else if (ev.t === 'error' && typeof opts.onError === 'function') opts.onError(ev, nextKey);
      };

      cur.onerror = () => {
        if (es !== cur) return;
        if (typeof opts.onTransportError === 'function') opts.onTransportError(cur, nextKey);
      };

      return cur;
    }

    return {
      connect,
      close,
      getEventSource: () => es,
      getSessionKey: () => sessionKey,
    };
  }

  function createConnectionHealer(opts = {}) {
    const onWake = typeof opts.onWake === 'function' ? opts.onWake : null;
    const onTick = typeof opts.onTick === 'function' ? opts.onTick : null;
    const onHidden = typeof opts.onHidden === 'function' ? opts.onHidden : null;
    const tickMs = Number(opts.tickMs || 0);

    const handleOnline = () => {
      if (onWake) onWake('online');
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (onHidden) onHidden();
      } else if (document.visibilityState === 'visible') {
        if (onWake) onWake('visible');
      }
    };

    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);
    const timer = (tickMs > 0 && onTick) ? setInterval(onTick, tickMs) : null;

    return {
      dispose() {
        window.removeEventListener('online', handleOnline);
        document.removeEventListener('visibilitychange', handleVisibility);
        if (timer) clearInterval(timer);
      },
    };
  }

  /* ── Shared Data Normalization ── */

  function normalizeKimiUsages(usages) {
    if (!usages || typeof usages !== 'object') return [];
    const fmtExact = root.fmt?.exactDateTime || ((x) => String(x || ''));
    const defs = [
      ['limit5h', '5 小时限额'],
      ['limit7d', '每周限额'],
      ['monthTotal', '每月总限额'],
    ];
    const rows = [];
    const mcRatio = usages.monthCode ? Math.max(0, Math.min(1, Number(usages.monthCode.usedRatio || 0))) : null;
    for (const [key, label] of defs) {
      const entry = usages[key];
      if (!entry) continue;
      const ratio = Math.max(0, Math.min(1, Number(entry.usedRatio || 0)));
      const pct = Math.round(ratio * 1000) / 10;
      const availPct = Math.max(0, Math.round((100 - pct) * 10) / 10);
      const tone = pct >= 85 ? 'danger' : pct >= 60 ? 'warn' : 'ok';
      const hasQty = entry.limit != null && Number(entry.limit) > 0;
      const rightText = hasQty
        ? `可用 ${entry.remaining != null ? entry.remaining : Math.max(0, Number(entry.limit) - Number(entry.used || 0))} / ${entry.limit} · 已用 ${pct}%`
        : `可用 ${availPct}% · 已用 ${pct}%`;
      const exactReset = fmtExact(entry.resetAt);
      const detailText = exactReset ? `重置时间 ${exactReset}` : '套餐周期';
      const item = {
        key,
        label,
        pct,
        availPct,
        rightText,
        detail: detailText,
        ratio,
        resetAt: entry.resetAt || '',
        tone,
      };
      if (key === 'monthTotal' && mcRatio !== null) {
        const codeRatio = Math.min(ratio, mcRatio);
        const kimiRatio = Math.max(0, ratio - codeRatio);
        item.stacked = { codePct: Math.round(codeRatio * 100), kimiPct: Math.round(kimiRatio * 100) };
      }
      rows.push(item);
    }
    return rows;
  }

  function extractGoogleGroupUsedPct(group) {
    if (!group || typeof group !== 'object') return null;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    const usedVals = [];
    for (const b of buckets) {
      if (!b || b.unavailable === true) continue;
      if (b.usedPct != null && Number.isFinite(Number(b.usedPct))) {
        usedVals.push(Math.max(0, Math.min(100, Number(b.usedPct))));
      } else if (b.remainingPct != null && Number.isFinite(Number(b.remainingPct))) {
        usedVals.push(Math.max(0, Math.min(100, 100 - Number(b.remainingPct))));
      }
    }
    if (usedVals.length) return Math.round(Math.max(...usedVals) * 10) / 10;
    if (group.usedPct != null && Number.isFinite(Number(group.usedPct))) {
      return Math.round(Math.max(0, Math.min(100, Number(group.usedPct))) * 10) / 10;
    }
    if (group.remainingPct != null && Number.isFinite(Number(group.remainingPct))) {
      return Math.round(Math.max(0, Math.min(100, 100 - Number(group.remainingPct))) * 10) / 10;
    }
    return null;
  }

  function resolveGoogleQuotaGroup(groups, modelId, models) {
    const valid = (Array.isArray(groups) ? groups : []).filter((g) => extractGoogleGroupUsedPct(g) != null);
    if (!valid.length) return null;
    const id = String(modelId || '').toLowerCase();
    if (id && !id.startsWith('custom:')) {
      const modelList = Array.isArray(models) ? models : [];
      const modelObj = modelList.find((m) => String(m.id || '').toLowerCase() === id);
      const displayName = String(modelObj?.displayName || modelObj?.name || '').toLowerCase();
      const byModelList = valid.find((g) => Array.isArray(g.models) && g.models.some((name) => {
        const n = String(name || '').toLowerCase();
        return (displayName && (displayName.includes(n) || n.includes(displayName))) || id.includes(n.replace(/\s+/g, '-'));
      }));
      if (byModelList) return byModelList;
      if (/claude|gpt|oss/.test(id)) {
        const cg = valid.find((g) => /claude|gpt|oss/i.test(String(g.label || '')) || (g.models || []).some((n) => /claude|gpt|oss/i.test(String(n))));
        if (cg) return cg;
      }
      if (/gemini|orchestrator/.test(id)) {
        const gg = valid.find((g) => /gemini/i.test(String(g.label || '')) || (g.models || []).some((n) => /gemini/i.test(String(n))));
        if (gg) return gg;
      }
    }
    return valid[0];
  }

  function getQuotaProvidersList(d, serverSettings) {
    const serverProvs = Array.isArray(d?.providers) ? d.providers : [];
    const hasCfgProvs = Array.isArray(serverSettings?.customProviders);
    const cfgProvs = hasCfgProvs ? serverSettings.customProviders : [];
    const allowedCfgIds = hasCfgProvs ? new Set(cfgProvs.map((p) => p?.id).filter(Boolean)) : null;
    const byId = new Map();
    const out = [];
    for (const sp of serverProvs) {
      if (!sp || !sp.id || byId.has(sp.id)) continue;
      if (allowedCfgIds && !allowedCfgIds.has(sp.id)) continue;
      byId.set(sp.id, sp);
      out.push(sp);
    }
    for (const cp of cfgProvs) {
      if (!cp || !cp.id || byId.has(cp.id)) continue;
      out.push({
        id: cp.id,
        name: cp.name || cp.id,
        type: cp.type || 'openai',
        baseUrl: cp.baseUrl || '',
        vendor: 'other',
        modelCount: Array.isArray(cp.models) ? cp.models.length : 0,
        models: (Array.isArray(cp.models) ? cp.models : []).map((m) => ({
          id: m.model || m.id || '',
          displayName: m.displayName || m.name || m.model || m.id || '',
        })).filter((m) => m.id),
        quota: {
          quotaKind: 'pending',
          configured: Boolean(cp.apiKeySet),
          connected: false,
          note: '正在同步供应商额度…',
        },
        tokenUsage: null,
      });
    }
    return out;
  }

  function reportedGenerationTokens(usage) {
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const out = num(usage?.outputTokens);
    const thought = num(usage?.thoughtTokens);
    if (!thought) return out;
    const inp = num(usage?.inputTokens);
    const cacheR = num(usage?.cachedReadTokens ?? usage?.cacheReadTokens ?? usage?.cachedInputTokens);
    const cacheW = num(usage?.cachedWriteTokens);
    const total = num(usage?.totalTokens);
    if (total > 0) {
      const sumWithoutThought = inp + cacheR + cacheW + out;
      const sumWithThought = sumWithoutThought + thought;
      if (Math.abs(total - sumWithoutThought) <= Math.abs(total - sumWithThought)) {
        return out;
      }
    }
    return out + thought;
  }

  function computeSessionTurnStats(turns, liveMetric = null) {
    const MIN_SPEED_DECODE_MS = 500;
    const MAX_REASONABLE_TPS = 2500;
    const list = Array.isArray(turns) ? turns : [];
    // TTFT 按每次模型调用（每一步首 token）求平均：优先用每轮累加的 ttftSumMs/ttftSteps，
    // 兼容早期未记录步级字段的历史轮次时退回首步 ttftMs。
    let ttftCount = 0;
    let ttftSumMs = 0;
    let decodeMs = 0;
    let decodeTokens = 0;
    let speedTurns = 0;
    for (const m of list) {
      if (!m) continue;
      const stepCnt = Number(m.ttftSteps);
      const stepSum = Number(m.ttftSumMs);
      if (Number.isFinite(stepCnt) && stepCnt > 0 && Number.isFinite(stepSum) && stepSum >= 0) {
        ttftCount += stepCnt;
        ttftSumMs += stepSum;
      } else if (m.ttftMs != null && Number.isFinite(Number(m.ttftMs))) {
        ttftCount += 1;
        ttftSumMs += Number(m.ttftMs);
      }
      if (m.tpsSkipped) continue;
      if (m.tps != null && !(Number(m.tps) > 0 && Number(m.tps) <= MAX_REASONABLE_TPS)) continue;
      const spanMs = m.decodeMs != null ? Number(m.decodeMs) : (m.streamMs != null ? Number(m.streamMs) : null);
      if (spanMs != null && spanMs > 0 && spanMs < MIN_SPEED_DECODE_MS) continue;
      if (Number.isFinite(Number(m.decodeTokens)) && Number.isFinite(Number(m.decodeMs)) && Number(m.decodeTokens) > 0 && Number(m.decodeMs) >= MIN_SPEED_DECODE_MS) {
        decodeTokens += Number(m.decodeTokens);
        decodeMs += Number(m.decodeMs);
        speedTurns += 1;
      } else if (m.decodeMs == null && Number(m.tps) > 0 && Number(m.outTokens) > 0 && Number(m.streamMs) >= MIN_SPEED_DECODE_MS) {
        const span = Number(m.streamMs);
        decodeTokens += Number(m.tps) * (span / 1000);
        decodeMs += span;
        speedTurns += 1;
      }
    }
    let totalTurns = list.length;
    if (liveMetric) {
      totalTurns += 1;
      const liveSteps = Number(liveMetric.ttftSteps);
      const liveSum = Number(liveMetric.ttftSumMs);
      if (Number.isFinite(liveSteps) && liveSteps > 0 && Number.isFinite(liveSum) && liveSum >= 0) {
        ttftCount += liveSteps;
        ttftSumMs += liveSum;
      } else if (liveMetric.ttftMs != null && Number.isFinite(Number(liveMetric.ttftMs))) {
        ttftCount += 1;
        ttftSumMs += Number(liveMetric.ttftMs);
      }
      const liveDecMs = Number(liveMetric.decodeMs || 0);
      const liveDecTok = Number(liveMetric.decodeTokens || 0);
      if (liveDecTok > 0 && liveDecMs >= MIN_SPEED_DECODE_MS) {
        const liveTps = liveDecTok / (liveDecMs / 1000);
        if (liveTps > 0 && liveTps <= MAX_REASONABLE_TPS) {
          decodeTokens += liveDecTok;
          decodeMs += liveDecMs;
          speedTurns += 1;
        }
      }
    }
    const rawTps = (decodeTokens > 0 && decodeMs >= MIN_SPEED_DECODE_MS) ? (decodeTokens / (decodeMs / 1000)) : null;
    const tps = (rawTps != null && rawTps > 0 && rawTps <= MAX_REASONABLE_TPS) ? rawTps : null;
    return {
      totalTurns,
      ttftCount,
      ttftAvgMs: ttftCount > 0 ? (ttftSumMs / ttftCount) : null,
      speedTurns: tps != null ? speedTurns : 0,
      tps,
    };
  }

  function normalizeContextData(data, modelId, liveCtxUsed, models) {
    const curModelId = String(modelId || data?.model || '');
    const localModelMax = root.catalog?.resolveModelMaxContext
      ? root.catalog.resolveModelMaxContext(curModelId, models)
      : 1000000;
    const maxCtx = Number(data?.maxContext || localModelMax || 200000);
    const localCompact = root.catalog?.resolveModelCompactLimit
      ? root.catalog.resolveModelCompactLimit(curModelId, models)
      : Math.round(maxCtx * 0.85);
    const compactLimit = Number(data?.autoCompactTokens || localCompact || maxCtx);
    const liveUsed = Number(liveCtxUsed || 0);
    const dataUsed = Number(data?.reportedUsed || data?.totalTokens || 0);
    const used = liveUsed > 0 ? liveUsed : dataUsed;
    const pct = maxCtx > 0 ? Math.max(0, Math.min(100, Math.round((used / maxCtx) * 100))) : 0;
    const compactPct = maxCtx > 0 ? Math.max(0, Math.min(100, Math.round((compactLimit / maxCtx) * 100))) : 0;
    return {
      maxCtx,
      compactLimit,
      compactPct,
      used,
      pct,
      canCompact: Boolean(data?.canCompact),
      items: Array.isArray(data?.items) ? data.items : [],
    };
  }

  root.streams = {
    createSessionsStream,
    createSessionStream,
    createBrowserLiveStream,
    createConnectionHealer,
  };

  root.normalize = {
    kimiUsages: normalizeKimiUsages,
    reportedGenerationTokens,
    extractGoogleGroupUsedPct,
    resolveGoogleQuotaGroup,
    getQuotaProvidersList,
    computeSessionTurnStats,
    contextData: normalizeContextData,
  };
})();
