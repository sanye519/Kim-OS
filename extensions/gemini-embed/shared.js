(() => {
  'use strict';

  const ALLOWED_PARENT_ORIGINS = new Set([
    'http://127.0.0.1:7791',
    'http://localhost:7791',
  ]);

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const normTxt = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const matchesAny = (text, expressions) => expressions.some((pattern) => pattern.test(text));

  function sendRuntimeTrustedAction(type, payload) {
    return new Promise((resolve) => {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        resolve({ ok: false, error: 'chrome.runtime.sendMessage unavailable' });
        return;
      }
      try {
        chrome.runtime.sendMessage({ type, ...payload }, (resp) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(resp || { ok: false, error: 'empty trusted-action response' });
        });
      } catch (err) {
        resolve({ ok: false, error: err?.message || String(err) });
      }
    });
  }

  function callMainWorldBridge(idPrefix, reqKey, resKey, eventName, cmd, extra = {}) {
    try {
      const reqId = `${idPrefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const ds = document.documentElement.dataset;
      delete ds[resKey];
      ds[reqKey] = JSON.stringify({ reqId, cmd, ...extra });
      document.documentElement.dispatchEvent(new Event(eventName, { bubbles: true }));
      const raw = ds[resKey];
      delete ds[resKey];
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed?.reqId === reqId ? (parsed.result || null) : null;
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  function getTrustedParentOrigin() {
    const ancestors = window.location.ancestorOrigins;
    if (!ancestors || !ancestors.length) return null;
    for (let i = 0; i < ancestors.length; i += 1) {
      if (!ALLOWED_PARENT_ORIGINS.has(ancestors[i])) return null;
    }
    return ancestors[0];
  }

  function postToTrustedParent(payload, transfer) {
    const targetOrigin = getTrustedParentOrigin();
    if (!targetOrigin) return false;
    try {
      if (transfer) window.parent.postMessage(payload, targetOrigin, transfer);
      else window.parent.postMessage(payload, targetOrigin);
      return true;
    } catch {
      return false;
    }
  }

  function isAllowedParentOrigin(origin) {
    const trusted = getTrustedParentOrigin();
    return Boolean(trusted && origin === trusted && ALLOWED_PARENT_ORIGINS.has(origin));
  }

  function isEditableTarget(target) {
    if (!target || !(target instanceof Element)) return false;
    const tag = String(target.tagName || '').toLowerCase();
    return tag === 'input'
      || tag === 'textarea'
      || tag === 'select'
      || Boolean(target.isContentEditable)
      || Boolean(target.closest?.('[contenteditable="true"]'));
  }

  const syncedShortcuts = {
    toggleFlow: '',
    toggleGemini: '',
    toggleUsage: '',
    toggleTheme: '',
  };

  function updateSyncedShortcuts(raw) {
    if (!raw || typeof raw !== 'object') return;
    for (const k of ['toggleFlow', 'toggleGemini', 'toggleUsage', 'toggleTheme']) {
      if (typeof raw[k] === 'string') syncedShortcuts[k] = raw[k].trim();
    }
  }

  function eventMatchesCombo(event, comboStr) {
    const raw = String(comboStr || '').trim();
    if (!raw) return false;
    const parts = raw.split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
    if (!parts.length) return false;
    const wantCtrl = parts.includes('ctrl') || parts.includes('control');
    const wantAlt = parts.includes('alt') || parts.includes('option');
    const wantShift = parts.includes('shift');
    const wantMeta = parts.includes('meta') || parts.includes('cmd') || parts.includes('command');
    const keyPart = parts.find((p) => !['ctrl', 'control', 'alt', 'option', 'shift', 'meta', 'cmd', 'command'].includes(p));
    if (!keyPart) return false;
    if (Boolean(event.ctrlKey) !== wantCtrl) return false;
    if (Boolean(event.altKey) !== wantAlt) return false;
    if (Boolean(event.shiftKey) !== wantShift) return false;
    if (Boolean(event.metaKey) !== wantMeta) return false;
    const evKey = String(event.key || '').toLowerCase();
    const evCode = String(event.code || '').toLowerCase();
    if (evKey === keyPart) return true;
    if (keyPart.length === 1 && /^[a-z]$/.test(keyPart) && evCode === `key${keyPart}`) return true;
    if (keyPart.length === 1 && /^[0-9]$/.test(keyPart) && evCode === `digit${keyPart}`) return true;
    return false;
  }

  function queryAllDeep(selector, root = document, out = []) {
    if (!root) return out;
    try {
      if (root.querySelectorAll) {
        for (const el of root.querySelectorAll(selector)) out.push(el);
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) queryAllDeep(selector, el.shadowRoot, out);
        }
      }
    } catch { /* ignore */ }
    return out;
  }

  function isElVisible(el) {
    if (!el || !(el instanceof Element) || !el.isConnected) return false;
    try {
      const st = window.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 2 && r.height > 2;
    } catch {
      return false;
    }
  }

  function isElDisabled(el) {
    if (!el) return true;
    return Boolean(
      el.disabled
      || el.getAttribute?.('aria-disabled') === 'true'
      || el.hasAttribute?.('disabled')
      || el.classList?.contains('mat-mdc-button-disabled')
      || el.classList?.contains('disabled'),
    );
  }

  function getCleanText(el) {
    if (!el) return '';
    try {
      const clone = el.cloneNode(true);
      for (const icon of clone.querySelectorAll('mat-icon, .flow-icon, .material-icons, .material-symbols-outlined, .google-symbols, [aria-hidden="true"], svg')) {
        icon.remove();
      }
      return normTxt(clone.textContent || '');
    } catch {
      return normTxt(el.textContent || '');
    }
  }

  function isElSelected(el, { checkIcon = false, checkActiveClass = false } = {}) {
    if (!el) return false;
    const cls = el.classList;
    if (
      el.getAttribute?.('aria-selected') === 'true'
      || el.getAttribute?.('aria-pressed') === 'true'
      || el.getAttribute?.('aria-checked') === 'true'
      || el.getAttribute?.('data-selected') === 'true'
      || el.getAttribute?.('data-state') === 'active'
      || el.getAttribute?.('data-state') === 'on'
      || Boolean(cls?.contains('selected'))
      || Boolean(cls?.contains('is-selected'))
      || Boolean(cls?.contains('mdc-tab--active'))
      || Boolean(cls?.contains('mat-mdc-button-toggle-checked'))
      || Boolean(cls?.contains('mat-mdc-option-active'))
      || (checkActiveClass && Boolean(cls?.contains('active')))
    ) return true;
    if (checkIcon) {
      for (const ico of el.querySelectorAll?.('mat-icon, .google-symbols, .material-symbols-outlined') || []) {
        const t = normTxt(ico.textContent || '').toLowerCase();
        const attr = normTxt(ico.getAttribute?.('fonticon') || ico.getAttribute?.('data-mat-icon-name') || '').toLowerCase();
        if ((t === 'check' || t === 'check_circle' || t === 'check_circle_outline' || attr === 'check' || attr === 'check_circle') && isElVisible(ico)) {
          return true;
        }
      }
      return false;
    }
    return Boolean(el.closest?.('mat-button-toggle')?.classList?.contains('mat-mdc-button-toggle-checked'));
  }

  function collectVisibleOverlayPanes(selector) {
    const vis = [];
    for (const pane of queryAllDeep(selector)) {
      if (!isElVisible(pane)) continue;
      const r = pane.getBoundingClientRect();
      if (r.width >= 60 && r.height >= 32) vis.push(pane);
    }
    return vis.filter((p) => !vis.some((other) => other !== p && other.contains(p)));
  }

  function dispatchSyntheticClick(el, { composed = false, checkConnected = false } = {}) {
    if (!el || (checkConnected && !el.isConnected)) return false;
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch { /* ignore */ }
    try {
      const r = el.getBoundingClientRect();
      const opts = {
        bubbles: true,
        cancelable: true,
        ...(composed ? { composed: true, button: 0 } : {}),
        view: window,
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2,
      };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      // Emit exactly ONE click so Angular/Material menus do not double-toggle
      el.click?.();
      return true;
    } catch {
      try { el.click?.(); return true; } catch { return false; }
    }
  }

  function createTrustedBridgeHelpers({ source, actionType, prefix, pendingAcks, beforeStage = null, settleMs = 0, typeXRatio = 0.3, trackHitTag = false }) {
    const requestStage = (stage) => new Promise((resolve) => {
      const reqId = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const finish = (ack) => { clearTimeout(timer); pendingAcks.delete(reqId); resolve(ack || { ok: false }); };
      const timer = setTimeout(() => finish({ ok: false, error: 'click-stage timeout' }), 3000);
      pendingAcks.set(reqId, finish);
      if (!postToTrustedParent({ source, action: 'bridge-click-stage', reqId, stage: Boolean(stage) })) {
        finish({ ok: false, error: 'untrusted parent origin' });
      }
    });
    const sendAction = (payload) => sendRuntimeTrustedAction(actionType, payload);
    const withStaged = async (el, run, customSettle = settleMs) => {
      if (!el || !el.isConnected) return { ok: false, error: 'no element' };
      beforeStage?.();
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch { /* ignore */ }
      const staged = await requestStage(true);
      try {
        if (!staged?.ok || !staged.rect) return { ok: false, error: staged?.error || 'parent iframe rect unavailable' };
        const br = el.getBoundingClientRect();
        if (br.width < 2 || br.height < 2) return { ok: false, error: 'element zero rect' };
        const res = await run(staged.rect, br);
        if (customSettle > 0) await sleep(customSettle);
        return res;
      } finally {
        await requestStage(false);
      }
    };
    const click = (el) => withStaged(el, async (rect, br) => {
      const lx = br.left + br.width / 2;
      const ly = br.top + br.height / 2;
      const x = Math.round(rect.left + lx);
      const y = Math.round(rect.top + ly);
      const res = await sendAction({ kind: 'click', x, y });
      if (!trackHitTag) return res;
      const hit = document.elementFromPoint(lx, ly);
      const hitTag = hit ? `${String(hit.tagName || '').toLowerCase()}.${String(hit.className || '').slice(0, 30)}` : 'none';
      return { ...res, x, y, hitTag };
    });
    const hover = (el) => withStaged(el, async (rect, br) => {
      const x = Math.round(rect.left + br.left + br.width / 2);
      const y = Math.round(rect.top + br.top + br.height / 2);
      const res = await sendAction({ kind: 'hover', x, y });
      return trackHitTag ? { ...res, x, y } : res;
    });
    const type = (el, text) => withStaged(el, async (rect, br) => {
      const x = Math.round(rect.left + br.left + Math.min(br.width - 8, Math.max(12, br.width * typeXRatio)));
      const y = Math.round(rect.top + br.top + br.height / 2);
      const res = await sendAction({ kind: 'type', x, y, text: String(text ?? '') });
      return trackHitTag ? { ...res, x, y } : res;
    });
    const enter = (el) => withStaged(el, async (rect, br) => {
      const x = Math.round(rect.left + br.left + Math.min(br.width - 6, Math.max(8, br.width * 0.7)));
      const y = Math.round(rect.top + br.top + br.height / 2);
      const res = await sendAction({ kind: 'enter', x, y });
      return trackHitTag ? { ...res, x, y } : res;
    });
    const escape = async () => {
      const staged = await requestStage(true);
      try {
        if (!staged?.ok) return { ok: false, error: staged?.error || 'stage failed' };
        return await sendAction({ kind: 'escape' });
      } finally {
        await requestStage(false);
      }
    };
    const clickWithFallback = async (el, synthClick, checkChanged, waitMs = 360, extraWait = 120) => {
      if (!el || !el.isConnected) return { ok: false, via: 'none' };
      synthClick(el);
      await sleep(waitMs);
      if (typeof checkChanged === 'function' && checkChanged()) return { ok: true, via: 'synthetic' };
      const tc = await click(el);
      await sleep(waitMs + extraWait);
      const changed = typeof checkChanged === 'function' ? Boolean(checkChanged()) : Boolean(tc?.ok);
      return { ok: Boolean(tc?.ok && changed), via: tc?.ok ? 'trusted' : `trustedErr:${tc?.error || '?'}` };
    };
    return { requestStage, sendAction, withStaged, click, hover, type, enter, escape, clickWithFallback };
  }

  // 面板高清截屏：先向宿主页索要 iframe 在标签页中的真实矩形，再交给后台用 CDP 按该矩形 2 倍重绘截取
  function createPanelCapture({ source, prefix, pendingAcks, actionType }) {
    const requestRect = () => new Promise((resolve) => {
      const reqId = `${prefix}_cap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const finish = (ack) => { clearTimeout(timer); pendingAcks.delete(reqId); resolve(ack || { ok: false }); };
      const timer = setTimeout(() => finish({ ok: false, error: '面板矩形获取超时' }), 4000);
      pendingAcks.set(reqId, finish);
      if (!postToTrustedParent({ source, action: 'bridge-click-stage', reqId, stage: false })) {
        finish({ ok: false, error: '宿主页来源不受信任' });
      }
    });
    return async function capturePanel({ scale = 2 } = {}) {
      const ack = await requestRect();
      const rect = ack?.rect;
      if (!ack?.ok || !rect) return { ok: false, error: ack?.error || '未取到面板矩形' };
      if (!(Number(rect.width) > 40 && Number(rect.height) > 40)) return { ok: false, error: '面板矩形过小（弹窗可能未展开）' };
      return sendRuntimeTrustedAction(actionType, {
        clip: {
          x: Math.round(Number(rect.left)),
          y: Math.round(Number(rect.top)),
          width: Math.round(Number(rect.width)),
          height: Math.round(Number(rect.height)),
        },
        scale: Number(scale) || 2,
      });
    };
  }

  function createEmbedUrlWatcher(source, { isPaused = () => false } = {}) {
    let lastUrl = String(window.location.href || '');
    let timer = 0;
    const report = (force = false) => {
      const href = String(window.location.href || '');
      if (!href || (!force && href === lastUrl)) return;
      lastUrl = href;
      postToTrustedParent({ source, action: 'url', url: href });
    };
    const start = () => {
      if (timer || isPaused()) return;
      timer = window.setInterval(() => {
        if (!isPaused()) report(false);
      }, 2000);
    };
    const stop = () => {
      if (!timer) return;
      clearInterval(timer);
      timer = 0;
    };
    window.addEventListener('popstate', () => report(false));
    window.addEventListener('hashchange', () => report(false));
    window.addEventListener('beforeunload', stop);
    postToTrustedParent({ source, action: 'ready', url: lastUrl });
    start();
    return { report, start, stop };
  }

  function bindEmbedMessageRouter({ source, pendingClickStageAcks, activeJobCancels, onAction = null, jobs = {} }) {
    window.addEventListener('message', (event) => {
      if (event.source !== window.parent || !isAllowedParentOrigin(event.origin)) return;
      if (event.data?.source !== source) return;
      const action = event.data.action;
      if (action === 'ping') {
        postToTrustedParent({ source, action: 'ready', url: window.location.href });
      } else if (action === 'shortcuts') {
        updateSyncedShortcuts(event.data.shortcuts);
      } else if (action === 'bridge-click-stage-ack') {
        pendingClickStageAcks.get(event.data.reqId)?.(event.data);
      } else if (action === 'bridge-cancel') {
        activeJobCancels.get(event.data.jobId)?.();
      } else if (action === 'bridge-job') {
        const jobId = String(event.data.jobId || '');
        const jobAction = String(event.data.jobAction || '');
        if (!jobId) return;
        const fn = jobs[jobAction];
        if (typeof fn === 'function') void fn(jobId, event.data.payload || {});
      } else if (typeof onAction === 'function') {
        onAction(action, event.data);
      }
    });
  }

  function bindEmbedShortcutForwarder(source, resolveAction) {
    window.addEventListener('keydown', (event) => {
      const action = resolveAction(event);
      if (!action) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat && action !== 'theme-toggle') return;
      postToTrustedParent({ source, action });
    }, true);
  }

  globalThis.__agyEmbedShared = {
    ALLOWED_PARENT_ORIGINS,
    sleep,
    normTxt,
    matchesAny,
    sendRuntimeTrustedAction,
    callMainWorldBridge,
    getTrustedParentOrigin,
    postToTrustedParent,
    isAllowedParentOrigin,
    isEditableTarget,
    syncedShortcuts,
    updateSyncedShortcuts,
    eventMatchesCombo,
    queryAllDeep,
    isElVisible,
    isElDisabled,
    getCleanText,
    isElSelected,
    collectVisibleOverlayPanes,
    dispatchSyntheticClick,
    createTrustedBridgeHelpers,
    createPanelCapture,
    createEmbedUrlWatcher,
    bindEmbedMessageRouter,
    bindEmbedShortcutForwarder,
  };
})();
