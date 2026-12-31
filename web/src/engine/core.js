'use strict';

import { bindLegacyObjectToStore, sessionStore, getSessionsList } from '../shared/stores.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

/* ── Lightweight Frontend Module Namespace (window.AgyApp) ── */
const AgyApp = (() => {
  const mods = Object.create(null);
  return Object.freeze({
    register(name, value) {
      if (!name) return value;
      mods[String(name)] = value;
      return value;
    },
    get(name) {
      return mods[String(name)];
    },
    has(name) {
      return Object.prototype.hasOwnProperty.call(mods, String(name));
    },
    list() {
      return Object.keys(mods).sort();
    },
  });
})();
window.AgyApp = AgyApp;

/* ── On-demand lazy loader for heavy modal modules (zero-bundler, multi-script ordered) ── */
var lightboxState = null;
const AgyLazy = (() => {
  const loaded = new Set();
  const inFlight = new Map();
  const FALLBACK_SRC = {
    settings: ['/dsh-settings.js'],
    officeSuite: ['/bundles/agy-react-runtime.js', '/apps/dsh-office.js'],
    ideas: ['/apps/dsh-ideas.js'],
    btw: ['/apps/dsh-btw.js'],
    filePicker: ['/apps/dsh-file-picker.js'],
    mediaPreview: ['/apps/dsh-media-preview.js'],
    tokenDashboard: ['/apps/dsh-token-dashboard.js'],
    reviewAnnotations: ['/apps/dsh-review.js'],
    sidebarDialogs: ['/apps/dsh-sidebar-dialogs.js'],
    embedModals: ['/apps/dsh-embed-modals.js'],
    browserLive: ['/apps/dsh-browser-live.js'],
    rightPanel: ['/apps/dsh-right-panel.js'],
    searchQuote: ['/apps/dsh-search-quote.js'],
    quota: ['/apps/dsh-quota.js'],
    composerMenu: ['/apps/dsh-composer-menu.js'],
  };

  function resolveUrls(name) {
    const metas = [...document.querySelectorAll(`meta[name="agy-lazy-script"][data-module="${name}"]`)];
    const urls = metas.map((m) => m.getAttribute('data-lazy-src')).filter(Boolean);
    if (urls.length) return urls;
    const fb = FALLBACK_SRC[name];
    return Array.isArray(fb) ? fb.slice() : (fb ? [fb] : []);
  }

  function resolveUrl(name) {
    const urls = resolveUrls(name);
    return urls[0] || '';
  }

  const READY_CHECK = {
    settings: () => typeof window.createSettingsController === 'function',
    ideas: () => Boolean(window.AgyIdeas && !window.AgyIdeas.__isStub),
    btw: () => Boolean(window.AgyBtw && !window.AgyBtw.__isStub),
    filePicker: () => Boolean(typeof window.openFilePickerModal === 'function' && !window.openFilePickerModal.__isStub),
    mediaPreview: () => Boolean(typeof window.openDocPreviewModal === 'function' && !window.openDocPreviewModal.__isStub),
    tokenDashboard: () => Boolean(window.AgyTokenDashboard?.DailyTokenDashboard),
    reviewAnnotations: () => Boolean(window.AgyReview && !window.AgyReview.__isStub),
    sidebarDialogs: () => Boolean(window.__agySidebarDialogsLoaded),
    embedModals: () => Boolean(window.__agyEmbedModalsLoaded),
    browserLive: () => Boolean(window.__agyBrowserLiveLoaded),
    rightPanel: () => Boolean(window.__agyRightPanelLoaded),
    searchQuote: () => Boolean(window.__agySearchQuoteLoaded),
    quota: () => Boolean(window.__agyQuotaLoaded),
    composerMenu: () => Boolean(window.__agyComposerMenuLoaded),
  };

  function isModuleReady(name) {
    if (loaded.has(name)) return true;
    try {
      if (READY_CHECK[name]?.()) {
        loaded.add(name);
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  function loadOnce(name, urls, { timeoutMs = 20000, priority = '' } = {}) {
    return new Promise((resolve, reject) => {
      const scripts = [];
      let settled = false;
      let remaining = urls.length;
      const cleanupScripts = () => {
        for (const elNode of scripts) {
          try { elNode.remove(); } catch { /* ignore */ }
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (isModuleReady(name)) {
          resolve(true);
          return;
        }
        cleanupScripts();
        reject(new Error(`加载模块超时：${name}`));
      }, timeoutMs);
      for (const src of urls) {
        const s = document.createElement('script');
        s.src = src;
        s.async = urls.length === 1;
        if (priority && 'fetchPriority' in s) {
          try { s.fetchPriority = priority; } catch { /* ignore */ }
        }
        s.onload = () => {
          if (settled) return;
          remaining -= 1;
          if (remaining <= 0) {
            settled = true;
            clearTimeout(timer);
            loaded.add(name);
            resolve(true);
          }
        };
        s.onerror = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanupScripts();
          reject(new Error(`加载模块失败：${name}`));
        };
        scripts.push(s);
        document.body.appendChild(s);
      }
    });
  }

  function load(name, { timeoutMs = 7000, priority = '', retries = 2 } = {}) {
    if (isModuleReady(name)) return Promise.resolve(true);
    if (inFlight.has(name)) return inFlight.get(name);
    const urls = resolveUrls(name);
    if (!urls.length) return Promise.reject(new Error(`Unknown lazy module: ${name}`));
    const p = (async () => {
      let lastErr = null;
      const maxAttempts = Math.max(1, Number(retries || 0) + 1);
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (isModuleReady(name)) return true;
        try {
          await loadOnce(name, urls, { timeoutMs, priority: attempt > 0 ? 'high' : priority });
          return true;
        } catch (err) {
          lastErr = err;
          if (isModuleReady(name)) return true;
          if (attempt + 1 < maxAttempts) {
            await new Promise((r) => setTimeout(r, 250));
          }
        }
      }
      throw lastErr || new Error(`加载模块失败：${name}`);
    })().finally(() => {
      inFlight.delete(name);
    });
    inFlight.set(name, p);
    return p;
  }

  const prefetched = new Set();
  function prefetch(name) {
    if (isModuleReady(name) || inFlight.has(name) || prefetched.has(name)) return;
    if (navigator.connection?.saveData) return;
    const urls = resolveUrls(name);
    if (!urls.length) return;
    prefetched.add(name);
    const coarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches || window.innerWidth <= 860);
    for (const src of urls) {
      if (coarse && typeof fetch === 'function') {
        // 手机浏览器普遍忽略 <link rel="prefetch">：后台低优先级 fetch 仅暖 HTTP 缓存、不解析执行 JS
        fetch(src, { credentials: 'same-origin', cache: 'force-cache', priority: 'low' }).catch(() => {});
      } else if (window.__agyPrewarm?.prefetchAsset) {
        window.__agyPrewarm.prefetchAsset(src, 'script');
      } else {
        const link = document.createElement('link');
        link.rel = 'prefetch';
        link.as = 'script';
        link.href = src;
        document.head.appendChild(link);
      }
    }
  }

  function reset(name) {
    loaded.delete(name);
    inFlight.delete(name);
  }

  return { load, prefetch, reset, isLoaded: (name) => isModuleReady(name), resolveUrl, resolveUrls };
})();
window.AgyLazy = AgyLazy;

window.AgyModules = {
  isEnabled(id) {
    const clean = String(id || '').trim();
    if (!clean) return true;
    const srv = S.serverSettings || {};
    if (clean === 'lan-kvm') return Boolean(srv.lanKvm?.enabled);
    if (clean === 'screenshot') return Boolean(srv.screenshot?.enabled);
    const disabled = Array.isArray(srv.disabledModules) ? srv.disabledModules : [];
    return !disabled.includes(clean);
  },
  syncUI() {
    try {
      const ideasOn = this.isEnabled('ideas');
      const fab = $('ideasFab');
      if (fab) fab.classList.toggle('is-opt-disabled', !ideasOn);
      if (!ideasOn) {
        window.AgyIdeas?.closePopover?.(true);
        if (S.rightTab === 'ideas' && typeof closeRightPanel === 'function') {
          closeRightPanel({ manual: true });
        }
      }
      if (!this.isEnabled('flow-browser')) {
        if (typeof closeGeminiModal === 'function') closeGeminiModal();
        if (typeof closeFlowModal === 'function') closeFlowModal();
      }
      if (!this.isEnabled('browser-live')) {
        if (typeof resetBrowserLiveSessionState === 'function') {
          resetBrowserLiveSessionState({ stopServer: true, closeBrowserTab: true });
        }
      }
      if (!this.isEnabled('office-suite')) {
        window.AgyOffice?.close?.({ immediate: true });
      }
      if (typeof renderRightPanel === 'function') renderRightPanel();
    } catch { /* ignore */ }
  },
};

const S = {
  sid: null,
  es: null,
  models: [],
  modes: [],
  commands: [],
  bases: [],
  base: null,
  effort: null,
  modelId: null,
  modeId: null,
  busy: false,
  ai: null,
  lastAiEl: null,
  thought: null,
  tools: new Map(),
  pendingImages: [],
  pendingFiles: [],
  workMode: null,
  queue: [],
  queuePaused: false,
  waitingOn: { runningSubagents: 0, subagentTitles: [], bgTasks: [] },
  steps: [],
  stepsExpanded: false,
  pendingQuote: null,
  goal: null,
  goalDraft: { criteria: '', maxTurns: 100 },
  subagents: new Map(),
  subagentNodes: new Map(),
  activeSubagentId: null,
  bgAgentsPopOpen: false,
  tSend: 0,
  tPromptSent: 0,
  firstAt: 0,
  doneAt: 0,
  doneUsage: null,
  metricTurns: [],
  compactionStats: { count: 0, auto: 0, manual: 0, last: null },
  turnOutline: [],
  _jumpingOutline: false,
  _historyExpanded: false,
  liveTurnMetric: null,
  slashIndex: 0,
  slashItems: [],
  serverSettings: null,
  gatewayTotals: null,
  quotaData: null,
  health: null,
  harness: 'agy',
  agyReady: false,
  agyError: null,
  rightTab: 'launcher',
  rpTabs: [],
  rpActiveId: null,
  browserOps: [],
  browserActiveInTurn: false,
  draftCwd: '',
  currentTitle: '新会话',
};

bindLegacyObjectToStore(S, sessionStore, [
  'sid', 'busy', 'currentTitle', 'draftCwd', 'modelId', 'effort', 'modeId',
  'workMode', 'queue', 'queuePaused', 'goal', 'steps', 'waitingOn',
  'ctxUsage', 'activeSubagentId', 'sseConnected',
]);

const KIND_ICON = {
  read: '◫', edit: '✎', write: '✎', execute: '▶', bash: '▶',
  search: '⌕', fetch: '⇣', think: '✻', other: '•',
};

const STATUS_LABEL = {
  pending: '待批准',
  in_progress: '执行中',
  running: '执行中',
  completed: '完成',
  failed: '失败',
  cancelled: '已取消',
};

function fmtCount(n) {
  return window.AgyCore.fmt.count(n);
}

/* ── view helpers ── */
let toastTimer = null;
let toastExpiresAt = 0;
let toastCurrentTone = '';
let toastCurrentSticky = false;
let toastEventsBound = false;

const TOAST_SVG = {
  ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.3 2.3 4.7-5"/></svg>',
  err: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5"/><circle cx="12" cy="16.5" r=".8" fill="currentColor"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><circle cx="12" cy="7.5" r=".8" fill="currentColor"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m7 7 10 10M17 7 7 17"/></svg>',
};

const TOAST_ERR_RE = /失败|错误|报错|未能|无法|异常|超时|被拦截|已拒绝|未就绪|不存在|已失效|无效|格式有误|不能为空|不完整|超过[^，。]{0,12}上限|HTTP\s*[45]\d\d|不支持|未检测到/i;

function normalizeToastOpts(opts) {
  if (opts === true) return { tone: 'err' };
  if (opts && typeof opts === 'object') return opts;
  if (typeof opts === 'string') return { tone: opts };
  return {};
}

function inferToastTone(text, cfg) {
  if (['ok', 'err', 'info'].includes(cfg.tone)) return cfg.tone;
  if (cfg.isError === true || TOAST_ERR_RE.test(text)) return 'err';
  return '';
}

function scheduleToastTimer(ms) {
  clearTimeout(toastTimer);
  toastTimer = null;
  if (!ms) return;
  toastExpiresAt = Date.now() + ms;
  const t = $('toast');
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (t) animateOutAndHide(t, MOTION_OUT_MS.pop);
  }, ms);
}

function dismissToast() {
  const t = $('toast');
  clearTimeout(toastTimer);
  toastTimer = null;
  toastCurrentSticky = false;
  if (t) animateOutAndHide(t, MOTION_OUT_MS.pop);
}

function positionToast(t) {
  const vw = document.documentElement.clientWidth || window.innerWidth || 1280;
  const chat = document.querySelector('.chat-col');
  const cr = chat?.getBoundingClientRect();
  const chatUsable = vw > 768 && cr && cr.width > 120 && cr.left >= -2 && cr.right <= vw + 2;
  const cx = chatUsable ? cr.left + cr.width / 2 : vw / 2;
  t.style.left = `${Math.round(cx)}px`;
  let bottom = 20;
  const comp = $('composer');
  if (comp && !comp.hidden && comp.offsetParent !== null) {
    const r = comp.getBoundingClientRect();
    if (r.height > 20 && r.width > 40 && r.top > window.innerHeight * 0.25 && r.bottom <= window.innerHeight + 2) {
      bottom = Math.round(window.innerHeight - r.top + 12);
    }
  }
  t.style.bottom = `${Math.max(12, Math.min(bottom, window.innerHeight - 60))}px`;
}

function bindToastEventsOnce(t) {
  if (toastEventsBound) return;
  toastEventsBound = true;
  t.querySelector('.toast-close')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    dismissToast();
  });
  window.addEventListener('resize', () => {
    if (!t.hidden) positionToast(t);
  }, { passive: true });
  t.addEventListener('pointerenter', (ev) => {
    if (ev.pointerType === 'touch' || !toastTimer) return;
    clearTimeout(toastTimer);
    toastTimer = null;
  });
  t.addEventListener('pointerleave', (ev) => {
    if (ev.pointerType === 'touch' || toastCurrentSticky || toastTimer || t.hidden) return;
    const remain = Math.max(600, toastExpiresAt - Date.now());
    scheduleToastTimer(remain);
  });
}

function toast(msg, opts) {
  const t = $('toast');
  if (!t) return false;
  const text = String(msg ?? '').trim();
  if (!text) return false;
  const cfg = normalizeToastOpts(opts);
  const tone = inferToastTone(text, cfg);
  const sticky = Boolean(cfg.sticky);

  if (!t.hidden && !t.classList.contains('is-closing')) {
    if (t.dataset.toastMsg === text && tone === toastCurrentTone) {
      t.classList.remove('is-ok', 'is-err', 'is-info');
      if (tone) t.classList.add(`is-${tone}`);
      if (!sticky) scheduleToastTimer(toastDuration(text, cfg, tone));
      return true;
    }
  }

  if (!t.querySelector('.toast-text')) {
    t.innerHTML = `<span class="toast-ico" aria-hidden="true"></span><span class="toast-text"></span><button type="button" class="toast-close" aria-label="关闭提示" title="关闭">${TOAST_SVG.close}</button>`;
  }
  bindToastEventsOnce(t);
  cancelAnimatedClose(t);
  t.classList.remove('is-ok', 'is-err', 'is-info', 'is-wide', 'is-dismissible', 'has-ico');
  if (tone) t.classList.add(`is-${tone}`);
  if (text.length > 34) t.classList.add('is-wide');
  if (sticky || tone === 'err' || text.length > 26) t.classList.add('is-dismissible');
  t.classList.toggle('has-ico', Boolean(tone));
  t.querySelector('.toast-ico').innerHTML = TOAST_SVG[tone] || '';
  t.querySelector('.toast-text').textContent = text;
  t.dataset.toastMsg = text;
  t.setAttribute('role', tone === 'err' ? 'alert' : 'status');
  toastCurrentTone = tone;
  toastCurrentSticky = sticky;
  positionToast(t);
  t.hidden = false;
  if (!sticky) scheduleToastTimer(toastDuration(text, cfg, tone));
  else { clearTimeout(toastTimer); toastTimer = null; }
  return true;
}

function toastDuration(text, cfg, tone) {
  const explicit = Number.isFinite(Number(cfg.duration)) ? Number(cfg.duration) : 0;
  if (explicit > 0) return Math.max(800, explicit);
  let d = tone === 'err' ? 4600 : tone === 'info' ? 2800 : tone === 'ok' ? 1800 : 2200;
  if (text.length > 32) d = Math.min(6500, Math.max(d, 1800 + text.length * 50));
  return Math.max(800, d);
}
window.toast = toast;
window.dismissToast = dismissToast;
const MOTION_OUT_MS = Object.freeze({ pop: 135, modal: 150, drawer: 170 });
const prefersReducedMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

function cancelAnimatedClose(el) {
  if (!el) return;
  if (el._closeAnimTimer) {
    clearTimeout(el._closeAnimTimer);
    el._closeAnimTimer = null;
  }
  el.classList.remove('is-closing');
}

function animateOutAndHide(el, ms = MOTION_OUT_MS.pop, onDone) {
  if (!el || el.hidden) return;
  if (el._closeAnimTimer) return;
  if (prefersReducedMotion() || ms <= 0) {
    el.classList.remove('is-closing');
    el.hidden = true;
    if (typeof onDone === 'function') onDone();
    return;
  }
  el.classList.add('is-closing');
  el._closeAnimTimer = setTimeout(() => {
    el._closeAnimTimer = null;
    el.classList.remove('is-closing');
    el.hidden = true;
    if (typeof onDone === 'function') onDone();
  }, ms);
}

function animateOutAndRemove(el, ms = MOTION_OUT_MS.modal) {
  if (!el || !el.isConnected) return;
  if (el._closeAnimTimer) return;
  if (prefersReducedMotion() || ms <= 0) {
    el.remove();
    return;
  }
  el.classList.add('is-closing');
  el._closeAnimTimer = setTimeout(() => {
    el._closeAnimTimer = null;
    el.remove();
  }, ms);
}

window.MOTION_OUT_MS = MOTION_OUT_MS;
window.__agyCancelCloseAnim = cancelAnimatedClose;
window.__agyAnimateOutAndHide = animateOutAndHide;

function threadHost() {
  return S._replayHost || $('thread');
}

let stageInsetRo = null;
let stageInsetRaf = 0;

function scheduleStageInsetSync() {
  if (stageInsetRaf) return;
  stageInsetRaf = requestAnimationFrame(() => {
    stageInsetRaf = 0;
    syncComposerStageInset();
  });
}

function ensureComposerStageInsetObserver() {
  if (stageInsetRo || typeof ResizeObserver !== 'function') return;
  stageInsetRo = new ResizeObserver(scheduleStageInsetSync);
  for (const id of ['composerStage', 'chatCol', 'queueBar', 'askDock', 'bgAgentsBar', 'composer']) {
    const elNode = $(id);
    if (elNode) stageInsetRo.observe(elNode);
  }
  window.addEventListener('resize', scheduleStageInsetSync, { passive: true });
}

function syncComposerStageInset() {
  const sc = $('scroll');
  const thread = $('thread');
  const stage = $('composerStage');
  const chatCol = $('chatCol');
  if (!sc || !thread) return;
  ensureComposerStageInsetObserver();
  if (!stage || !chatCol) return;
  const stagePos = getComputedStyle(stage).position;
  const floatingOverlay = stagePos === 'absolute'
    && !chatCol.classList.contains('is-empty')
    && !stage.classList.contains('composer-hidden')
    && !stage.hidden
    && stage.getClientRects().length > 0;
  if (!floatingOverlay) {
    if (thread.style.paddingBottom) thread.style.paddingBottom = '';
    return;
  }
  const scRect = sc.getBoundingClientRect();
  const stageRect = stage.getBoundingClientRect();
  if (!(scRect.height > 0) || !(stageRect.height > 0)) return;
  const occupied = Math.max(0, scRect.bottom - stageRect.top);
  const nextPad = `${Math.ceil(occupied + 20)}px`;
  if (thread.style.paddingBottom !== nextPad) {
    thread.style.paddingBottom = nextPad;
    if (sc._pinBottom !== false && !S._replaying) {
      sc._programmaticScrollAt = performance.now();
      sc.scrollTop = sc.scrollHeight;
      sc._lastScrollTop = sc.scrollTop;
      sc._lastScrollHeight = sc.scrollHeight;
      sc._lastClientHeight = sc.clientHeight;
    }
  }
}

function initElPinBottom(box) {
  if (!box || box._pinBound) return;
  if (box.id === 'scroll') syncComposerStageInset();
  box._pinBound = true;
  box._pinBottom = true;
  box._lastScrollTop = box.scrollTop;
  box._lastScrollHeight = box.scrollHeight;
  box._lastClientHeight = box.clientHeight;
  box._lastTouchY = 0;
  box._touchActive = false;
  box._programmaticScrollAt = 0;
  box._pinBottomGen = 0;
  box._pinBottomRaf = 0;

  const cancelPendingPinRaf = () => {
    if (box._pinBottomRaf) {
      cancelAnimationFrame(box._pinBottomRaf);
      box._pinBottomRaf = 0;
    }
  };

  const syncOverflowAnchorMode = () => {
    const nextMode = box._pinBottom ? 'none' : '';
    if (box.style.overflowAnchor !== nextMode) box.style.overflowAnchor = nextMode;
  };
  syncOverflowAnchorMode();

  box.addEventListener('wheel', (e) => {
    box._programmaticScrollAt = 0;
    if (e.deltaY < 0) {
      cancelPendingPinRaf();
      box._pinBottom = false;
      syncOverflowAnchorMode();
    }
  }, { passive: true });

  box.addEventListener('pointerdown', () => {
    box._programmaticScrollAt = 0;
    cancelPendingPinRaf();
  }, { passive: true });

  box.addEventListener('touchstart', (e) => {
    box._touchActive = true;
    box._programmaticScrollAt = 0;
    cancelPendingPinRaf();
    box._lastTouchY = e.touches?.[0]?.clientY || 0;
  }, { passive: true });

  box.addEventListener('touchmove', (e) => {
    const curY = e.touches?.[0]?.clientY || 0;
    if (curY > box._lastTouchY + 4) {
      box._programmaticScrollAt = 0;
      cancelPendingPinRaf();
    }
    box._lastTouchY = curY;
  }, { passive: true });

  const endTouch = () => { box._touchActive = false; };
  box.addEventListener('touchend', endTouch, { passive: true });
  box.addEventListener('touchcancel', endTouch, { passive: true });

  box.addEventListener('scroll', () => {
    const curTop = box.scrollTop;
    const curH = box.scrollHeight;
    const cliH = box.clientHeight;
    const dist = curH - curTop - cliH;
    const prevTop = box._lastScrollTop || 0;
    const shrank = curH < (box._lastScrollHeight || 0) - 4;
    const grewClient = cliH > (box._lastClientHeight || 0) + 2;
    const clampedByGrow = grewClient && dist <= 24;
    const inProgrammaticWindow = !box._touchActive && (performance.now() - (box._programmaticScrollAt || 0)) < 200;
    const movedDown = curTop > prevTop + 1 && !shrank && !grewClient && (!inProgrammaticWindow || box._pinBottom);
    // 只有非程序化滚动的明确上翻且离开底部阈值才解除钉底；上方内容折叠、markdown 重排或视口变化引起的位移不判为用户上翻。
    if (cliH > 0 && curH > cliH + 2 && curTop < prevTop - 2 && !shrank && !clampedByGrow && !inProgrammaticWindow && dist > 24) {
      box._pinBottom = false;
    } else if (dist <= 20 && (box._pinBottom || movedDown)) {
      box._pinBottom = true;
    }
    syncOverflowAnchorMode();
    box._lastScrollTop = curTop;
    box._lastScrollHeight = curH;
    box._lastClientHeight = cliH;
  }, { passive: true });
}

function captureViewportAnchor(box, opts = {}) {
  if (!box) return null;
  const host = opts.host || $('thread');
  if (!host || !host.children.length) return null;
  const exclude = opts.excludeNodes instanceof Set
    ? opts.excludeNodes
    : (Array.isArray(opts.excludeNodes) ? new Set(opts.excludeNodes.filter(Boolean)) : null);
  const scRect = box.getBoundingClientRect();
  if (!(scRect.height > 0)) return null;
  const topCutoff = scRect.top + 4;
  let fallback = null;
  for (let i = 0; i < host.children.length; i += 1) {
    const ch = host.children[i];
    if (!ch || ch.hidden || ch.id === 'liveTurnStatus' || ch.classList?.contains('is-hidden-sys')) continue;
    if (exclude && exclude.has(ch)) continue;
    const r = ch.getBoundingClientRect();
    if (!(r.height > 0)) continue;
    if (r.bottom > topCutoff) {
      if (r.top >= scRect.top - 8) return { el: ch, offsetTop: r.top - scRect.top };
      if (!fallback) fallback = { el: ch, offsetTop: r.top - scRect.top };
    }
  }
  return fallback;
}

function preserveScrollAnchor(box, mutateFn, opts = {}) {
  if (typeof mutateFn !== 'function') return undefined;
  if (!box || box._pinBottom !== false) return mutateFn();
  const anchor = captureViewportAnchor(box, opts);
  const prevOverflowAnchor = box.style.overflowAnchor;
  // 变更 DOM 并手动补偿 scrollTop 期间暂时禁用浏览器原生 overflow-anchor，防止移动浏览器双倍补偿跳屏
  box.style.overflowAnchor = 'none';
  let res;
  try {
    res = mutateFn();
    if (anchor && anchor.el?.isConnected) {
      const scRect = box.getBoundingClientRect();
      const newTop = anchor.el.getBoundingClientRect().top - scRect.top;
      const delta = newTop - anchor.offsetTop;
      if (Number.isFinite(delta) && Math.abs(delta) >= 0.5) {
        box._programmaticScrollAt = performance.now();
        box.scrollTop = Math.max(0, box.scrollTop + delta);
        box._lastScrollTop = box.scrollTop;
        box._lastScrollHeight = box.scrollHeight;
        box._lastClientHeight = box.clientHeight;
      }
    }
  } finally {
    requestAnimationFrame(() => {
      if (box.isConnected) box.style.overflowAnchor = prevOverflowAnchor;
    });
  }
  return res;
}

function captureThreadReadingPosition(sc) {
  if (!sc) return null;
  const thr = $('thread');
  if (!thr || !thr.children.length) return { scrollTop: sc.scrollTop };
  const anchor = captureViewportAnchor(sc, { host: thr });
  if (!anchor || !anchor.el) return { scrollTop: sc.scrollTop };
  const elNode = anchor.el;
  const children = [...thr.children];
  const idx = children.indexOf(elNode);
  let turnNode = null;
  let offsetAfterTurn = 0;
  for (let i = idx; i >= 0; i -= 1) {
    if (children[i]?.classList?.contains('u-turn')) {
      turnNode = children[i];
      offsetAfterTurn = idx - i;
      break;
    }
  }
  return {
    scrollTop: sc.scrollTop,
    turnMsgId: String(turnNode?.dataset?.msgId || ''),
    turnTs: Number(turnNode?.dataset?.ts || 0),
    offsetAfterTurn,
    isAiWrap: Boolean(elNode.classList?.contains('a-msg-wrap')),
    offsetTop: anchor.offsetTop,
  };
}

function restoreThreadReadingPosition(sc, pos, fallbackScrollTop = 0) {
  if (!sc) return;
  initElPinBottom(sc);
  sc._programmaticScrollAt = performance.now();
  sc._pinBottom = false;
  const thr = $('thread');
  let targetEl = null;
  if (thr && pos && (pos.turnMsgId || pos.turnTs)) {
    const turns = [...thr.querySelectorAll('.u-turn')];
    let turnNode = pos.turnMsgId
      ? turns.find((t) => String(t.dataset?.msgId || '') === pos.turnMsgId)
      : null;
    if (!turnNode && pos.turnTs) {
      turnNode = turns.find((t) => Math.abs(Number(t.dataset?.ts || 0) - pos.turnTs) <= 2000) || null;
    }
    if (turnNode) {
      const children = [...thr.children];
      const tIdx = children.indexOf(turnNode);
      if (tIdx >= 0) {
        const candIdx = tIdx + Math.max(0, Number(pos.offsetAfterTurn || 0));
        const cand = children[candIdx];
        if (cand && (!pos.isAiWrap || cand.classList?.contains('a-msg-wrap'))) {
          targetEl = cand;
        } else if (pos.isAiWrap) {
          for (let i = tIdx + 1; i < children.length; i += 1) {
            if (children[i]?.classList?.contains('u-turn')) break;
            if (children[i]?.classList?.contains('a-msg-wrap')) { targetEl = children[i]; break; }
          }
        }
        if (!targetEl) targetEl = turnNode;
      }
    }
  }
  if (targetEl && targetEl.isConnected && Number.isFinite(pos?.offsetTop)) {
    const scRect = sc.getBoundingClientRect();
    const curTop = targetEl.getBoundingClientRect().top - scRect.top;
    sc.scrollTop = Math.max(0, sc.scrollTop + (curTop - pos.offsetTop));
  } else {
    sc.scrollTop = Math.max(0, Number(pos?.scrollTop ?? fallbackScrollTop ?? 0));
  }
  sc._lastScrollTop = sc.scrollTop;
  sc._lastScrollHeight = sc.scrollHeight;
  sc._lastClientHeight = sc.clientHeight;
}

function scrollElBottom(box, force) {
  if (!box) return;
  initElPinBottom(box);
  if (box.id === 'scroll') syncComposerStageInset();
  if (force) {
    box._pinBottom = true;
    box._pinBottomGen = (box._pinBottomGen || 0) + 1;
  } else if (!box._pinBottom) {
    return;
  }
  box.style.overflowAnchor = 'none';
  box._programmaticScrollAt = performance.now();
  box.scrollTop = box.scrollHeight;
  box._lastScrollTop = box.scrollTop;
  box._lastScrollHeight = box.scrollHeight;
  box._lastClientHeight = box.clientHeight;
  if (force) {
    const gen = box._pinBottomGen;
    if (box._pinBottomRaf) cancelAnimationFrame(box._pinBottomRaf);
    box._pinBottomRaf = requestAnimationFrame(() => {
      box._pinBottomRaf = 0;
      if (!box.isConnected || !box._pinBottom || box._pinBottomGen !== gen) return;
      if (box.id === 'scroll') syncComposerStageInset();
      box._programmaticScrollAt = performance.now();
      box.scrollTop = box.scrollHeight;
      box._lastScrollTop = box.scrollTop;
      box._lastScrollHeight = box.scrollHeight;
      box._lastClientHeight = box.clientHeight;
      if (box.id === 'scroll' && typeof syncActiveTocTick === 'function') {
        syncActiveTocTick();
      }
    });
  }
}

function scrollBottom(force) {
  if (S._replaying) return;
  scrollElBottom($('scroll'), force);
}

function showThread(on, opts = {}) {
  if ($('chatCol')) $('chatCol').classList.toggle('is-empty', !on);
  syncComposerStageInset();
  $('welcome').classList.toggle('hide', on);
  $('thread').classList.toggle('hide', !on);
  if (!on && $('convToc')) $('convToc').hidden = true;
  if (!on && typeof closeSessionSearch === 'function') closeSessionSearch({ resetQuery: true });
  if ($('new')) $('new').classList.toggle('on', !S.sid && !on);
  if (typeof syncComposerMascotPose === 'function') syncComposerMascotPose(on, opts);
  if (typeof renderBgAgentsBar === 'function') renderBgAgentsBar();
}

function fmtMsgTime(ts) {
  return window.AgyCore.fmt.msgTime(ts);
}

function makeIconBtn(icoName, fallback, title, onClick) {
  const b = el('button', 'msg-act-btn');
  b.type = 'button';
  b.title = title;
  if (window.kimiIcon) b.appendChild(window.kimiIcon(icoName));
  else b.textContent = fallback;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick(b);
  });
  return b;
}


function getActiveTabMeta() {
  const curSess = getSessionsList().find((x) => x.id === S.sid);
  const curCwd = curSess?.worktree?.originCwd || curSess?.cwd || S.draftCwd || S.serverSettings?.cwd || '';
  const project = getWorkspaceDisplayName(curCwd) || 'Kim OS';
  const session = S.currentTitle || '新会话';
  return {
    project,
    session,
    title: `${project} · ${session} · Kim OS`,
  };
}

function applyTabTitle() {
  document.title = getActiveTabMeta().title;
}

function setWsName(text, cwd) {
  S.currentTitle = text || '新会话';
  const curSess = getSessionsList().find((x) => x.id === S.sid);
  const curCwd = cwd || curSess?.worktree?.originCwd || curSess?.cwd || S.draftCwd || S.serverSettings?.cwd || '';
  const folder = getWorkspaceDisplayName(curCwd);
  if ($('heroWsName')) $('heroWsName').textContent = folder || '工作区';
  applyTabTitle();
  window.AgyIdeas?.syncBadge?.();
}


/* ── api ── */
function normalizeTranslateTargetLang(raw) {
  const v = String(raw || 'auto').trim().toLowerCase().replace(/_/g, '-');
  if (v === 'auto' || !v) return 'auto';
  if (v === 'zh' || v.startsWith('zh-')) return 'zh-CN';
  if (v === 'in' || v.startsWith('in-')) return 'id';
  const base = v.split('-')[0];
  const supported = window.AgyI18n?.THOUGHT_LANG_IDS || ['zh-CN', 'en', 'ja', 'ko', 'fr', 'es', 'hi', 'id', 'ar'];
  return supported.includes(v) ? v : (supported.includes(base) ? base : 'auto');
}

const sharedApiClient = window.AgyCore.createApiClient();
function api(path, opts) {
  return sharedApiClient.request(path, opts);
}

function getLightboxState() { return lightboxState; }
function setLightboxState(v) { lightboxState = v; }

function isTouchSoftKeyboardDevice() {
  if (typeof window === 'undefined') return false;
  return Boolean(
    (typeof window.isMobile === 'function' && window.isMobile())
    || window.matchMedia?.('(max-width: 860px)')?.matches
    || window.matchMedia?.('(pointer: coarse)')?.matches,
  );
}

/**
 * 仅在非触屏/桌面端自动聚焦输入框，避免手机端在展开输入框、切模式、
 * 打开选择器/浮窗、新建会话草稿等浏览/状态切换阶段被动弹起软键盘。
 */
function focusIfDesktop(target, opts) {
  if (!target || typeof target.focus !== 'function') return false;
  if (isTouchSoftKeyboardDevice()) return false;
  try {
    if (opts) target.focus(opts);
    else target.focus();
    return true;
  } catch {
    return false;
  }
}

export {
  $, el, AgyApp, AgyLazy, S, KIND_ICON, STATUS_LABEL,
  getLightboxState, setLightboxState,
  isTouchSoftKeyboardDevice, focusIfDesktop,
  fmtCount, toast, cancelAnimatedClose, animateOutAndHide, animateOutAndRemove,
  threadHost, initElPinBottom, scrollElBottom, scrollBottom, syncComposerStageInset, showThread,
  captureViewportAnchor, preserveScrollAnchor, captureThreadReadingPosition, restoreThreadReadingPosition,
  fmtMsgTime, makeIconBtn, applyTabTitle, setWsName, normalizeTranslateTargetLang, api,
};
