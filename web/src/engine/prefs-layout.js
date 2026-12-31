'use strict';

import { bindLegacyObjectToStore, uiPrefsStore } from '../shared/stores.js';
import { $, el, S, toast, api, applyTabTitle, focusIfDesktop } from './core.js';

const _prefsSyncHooks = {
  getShortcuts: () => ({}),
  scheduleClientPrefsPush: () => {},
  refreshSyncedUiSnapshot: () => {},
};
function registerPrefsSyncHooks(hooks = {}) {
  if (typeof hooks.getShortcuts === 'function') _prefsSyncHooks.getShortcuts = hooks.getShortcuts;
  if (typeof hooks.scheduleClientPrefsPush === 'function') _prefsSyncHooks.scheduleClientPrefsPush = hooks.scheduleClientPrefsPush;
  if (typeof hooks.refreshSyncedUiSnapshot === 'function') _prefsSyncHooks.refreshSyncedUiSnapshot = hooks.refreshSyncedUiSnapshot;
}
function getShortcuts() { return _prefsSyncHooks.getShortcuts(); }
function scheduleClientPrefsPush(sectionKey, opts) { return _prefsSyncHooks.scheduleClientPrefsPush(sectionKey, opts); }
function refreshSyncedUiSnapshot() { return _prefsSyncHooks.refreshSyncedUiSnapshot(); }

/* ── preferences & environment behaviors ── */
const UI_KEY = 'agy.ui.v1';
const DEF_KEY = 'agy.defaults.v1';
const SC_KEY = 'agy.shortcuts.v1';
const ACCOUNT_NAME = '用户';

const DEFAULT_COMPOSER_BAR_FIELDS = {
  steps: false,
  turns: false,
  ttft: true,
  tps: true,
  compactions: false,
  subagents: true,
  ideas: true,
  prompts: false,
  quota: true,
};
const DEFAULT_COMPOSER_BAR_ORDER = ['steps', 'turns', 'compactions', 'ttft', 'tps', 'prompts', 'subagents', 'ideas', 'quota'];
const DEFAULT_COMPOSER_TRANSPARENCY = 0.68;

const UI = {
  theme: 'light',
  lang: 'zh-CN',
  fontScale: 'medium',
  sidebarWidth: 257,
  sidebarAutoHide: true,
  pinnedHeight: null,
  notify: false,
  notifySound: true,
  uiSounds: true,
  mobileHaptics: true,
  sendKey: 'enter',
  steerOnSend: false,
  pasteImageAutoMention: true,
  translateThinking: true,
  translateEngine: 'hunyuan',
  translateTargetLang: 'auto',
  showLeftMascot: false,
  showComposerMascot: true,
  floatingComposer: true,
  composerTransparency: DEFAULT_COMPOSER_TRANSPARENCY,
  composerBarFields: { ...DEFAULT_COMPOSER_BAR_FIELDS },
  composerBarOrder: [...DEFAULT_COMPOSER_BAR_ORDER],
};

bindLegacyObjectToStore(UI, uiPrefsStore, [
  'theme', 'lang', 'fontScale', 'sidebarAutoHide', 'floatingComposer',
  'composerTransparency', 'composerBarFields', 'composerBarOrder',
]);
const DEF = { base: 'gemini-4-neon', effort: 'high', modeId: 'auto' };

const DEFAULT_UI_FONT = '"Noto Sans SC", system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const DEFAULT_MONO_FONT = 'ui-monospace, "Cascadia Mono", "SFMono-Regular", Menlo, Consolas, monospace';

function readJson(key) {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw);
  } catch { /* ignore */ }
  return {};
}

const SIDEBAR_DEFAULT_W = 256;
const SIDEBAR_MIN_W = Math.round(SIDEBAR_DEFAULT_W / 3);
const SIDEBAR_MAX_W = 480;

function clampSidebarWidth(w) {
  return Math.max(SIDEBAR_MIN_W, Math.min(SIDEBAR_MAX_W, Math.round(Number(w) || SIDEBAR_DEFAULT_W)));
}

function applySidebarWidth(w) {
  const num = clampSidebarWidth(w);
  document.documentElement.style.setProperty('--side-w', num + 'px');
  const side = $('side');
  if (side && !(typeof isMobile === 'function' ? isMobile() : (window.innerWidth <= 860))) {
    side.classList.toggle('is-narrow', num < 170);
    side.classList.toggle('is-ultra-narrow', num < 125);
  }
}

function getDefaultMobileDrawerWidth(vw = Math.max(320, window.innerWidth || 390)) {
  const minW = 108;
  const maxW = Math.max(minW, Math.round(vw * 0.94));
  return Math.max(minW, Math.min(maxW, Math.round(vw / 3)));
}

function clampMobileSidebarWidth(w) {
  const vw = Math.max(320, window.innerWidth || 390);
  const minW = 108;
  const maxW = Math.max(minW, Math.round(vw * 0.94));
  const fallback = getDefaultMobileDrawerWidth(vw);
  return Math.max(minW, Math.min(maxW, Math.round(Number(w) || fallback)));
}

function applyMobileSidebarWidth(w) {
  const num = clampMobileSidebarWidth(w);
  document.documentElement.style.setProperty('--side-w-mobile', num + 'px');
  const side = $('side');
  if (side && (typeof isMobile === 'function' ? isMobile() : (window.innerWidth <= 860))) {
    side.classList.toggle('is-narrow', num < 190);
    side.classList.toggle('is-ultra-narrow', num < 155);
  }
  return num;
}

function syncMobileDrawerNarrowClasses() {
  const mobileNow = typeof isMobile === 'function' ? isMobile() : (window.innerWidth <= 860);
  if (!mobileNow) return;
  const side = $('side');
  if (side) {
    const w = UI.mobileSidebarWidth ? clampMobileSidebarWidth(UI.mobileSidebarWidth) : getDefaultMobileDrawerWidth();
    side.classList.toggle('is-narrow', w < 190);
    side.classList.toggle('is-ultra-narrow', w < 155);
  }
  const panel = $('rightPanel');
  if (panel) {
    const rw = UI.mobileRightWidth ? clampMobileRightWidth(UI.mobileRightWidth) : getDefaultMobileDrawerWidth();
    panel.classList.toggle('is-narrow', rw < 240);
  }
}

function applySidebarAutoHide() {
  const app = $('app');
  if (!app) return;
  app.dataset.sidebarAutohide = UI.sidebarAutoHide === false ? '0' : '1';
  const mobileNow = typeof isMobile === 'function'
    ? isMobile()
    : Boolean(window.matchMedia && window.matchMedia('(max-width: 860px)').matches);
  if (mobileNow) return;
  if (typeof clearSidePeekImmediate === 'function') clearSidePeekImmediate();
  app.classList.remove('side-peek', 'side-peek-closing', 'side-closing', 'side-opening');
  if (UI.sidebarAutoHide === false) {
    app.classList.remove('collapsed');
    applySidebarWidth(UI.sidebarWidth);
    if (typeof applyPinnedHeight === 'function') applyPinnedHeight(UI.pinnedHeight);
    if (typeof restoreSidebarScroll === 'function') restoreSidebarScroll();
  } else {
    app.classList.add('collapsed');
  }
  if (typeof syncSidePinBtn === 'function') syncSidePinBtn();
}

function getComposerBarFieldEnabled(key) {
  if (!key) return true;
  const map = UI.composerBarFields;
  if (!map || typeof map !== 'object') return DEFAULT_COMPOSER_BAR_FIELDS[key] !== false;
  return map[key] !== false;
}

function normalizeComposerBarOrder(raw) {
  const valid = new Set(DEFAULT_COMPOSER_BAR_ORDER);
  const out = [];
  if (Array.isArray(raw)) {
    for (const k of raw) {
      const key = String(k || '').trim();
      if (valid.has(key) && !out.includes(key)) out.push(key);
    }
  }
  for (const k of DEFAULT_COMPOSER_BAR_ORDER) {
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

function getComposerBarOrder() {
  UI.composerBarOrder = normalizeComposerBarOrder(UI.composerBarOrder);
  return UI.composerBarOrder;
}

function normalizeComposerBarFields(raw) {
  const saved = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULT_COMPOSER_BAR_FIELDS };
  for (const k of Object.keys(DEFAULT_COMPOSER_BAR_FIELDS)) {
    if (typeof saved[k] === 'boolean') out[k] = saved[k];
  }
  return out;
}

function setComposerBarOrder(nextOrder, { persist = true } = {}) {
  UI.composerBarOrder = normalizeComposerBarOrder(nextOrder);
  if (persist && typeof saveUI === 'function') {
    saveUI({ userAction: true, immediate: true, changedKeys: ['composerBarOrder'] });
  }
  if (typeof syncStatusPillsBarVisibility === 'function') syncStatusPillsBarVisibility();
  return UI.composerBarOrder;
}

function getDefaultRightPanelW() {
  return Math.max(280, Math.round(window.innerWidth / 3));
}

function getRightPanelMinW() {
  return Math.max(120, Math.round(getDefaultRightPanelW() / 3));
}

function getRightPanelMaxW() {
  return Math.max(320, Math.round(window.innerWidth * 0.6));
}

function applyRightWidth(w) {
  const maxW = getRightPanelMaxW();
  const minW = getRightPanelMinW();
  const num = Math.max(minW, Math.min(maxW, Math.round(Number(w) || getDefaultRightPanelW())));
  document.documentElement.style.setProperty('--right-w', num + 'px');
  const panel = $('rightPanel');
  if (panel && !(typeof isMobile === 'function' ? isMobile() : (window.innerWidth <= 860))) {
    panel.classList.toggle('is-narrow', num < 240);
  }
}

function clampMobileRightWidth(w) {
  const vw = Math.max(320, window.innerWidth || 390);
  const minW = 108;
  const maxW = Math.max(minW, Math.round(vw * 0.94));
  const fallback = getDefaultMobileDrawerWidth(vw);
  return Math.max(minW, Math.min(maxW, Math.round(Number(w) || fallback)));
}

function applyMobileRightWidth(w) {
  const num = clampMobileRightWidth(w);
  document.documentElement.style.setProperty('--right-w-mobile', num + 'px');
  const panel = $('rightPanel');
  if (panel && (typeof isMobile === 'function' ? isMobile() : (window.innerWidth <= 860))) {
    panel.classList.toggle('is-narrow', num < 240);
  }
  return num;
}

function getPinnedListHeightBounds() {
  const side = $('side');
  const measuredH = side ? side.getBoundingClientRect().height : 0;
  const sideH = measuredH > 0 ? measuredH : Math.max(0, window.innerHeight - 16);
  const minH = 44;
  // Reserve room for brand, section labels, splitter, minimum workspace list, and account footer.
  const maxH = Math.max(88, Math.round(sideH - 220));
  return { minH, maxH };
}

function applyPinnedHeight(h) {
  const list = $('pinnedList');
  if (!list) return;
  const num = Number(h);
  if (!Number.isFinite(num) || num <= 0) {
    list.classList.remove('is-custom-height');
    list.style.removeProperty('--pinned-h');
    return;
  }
  const { minH, maxH } = getPinnedListHeightBounds();
  const clamped = Math.max(minH, Math.min(maxH, Math.round(num)));
  list.style.setProperty('--pinned-h', clamped + 'px');
  list.classList.add('is-custom-height');
}

const loadedFontSheets = new Set(['noto-sc']);

function ensureFontSheet(familyKey) {
  if (!familyKey || loadedFontSheets.has(familyKey)) return;
  const meta = document.querySelector(`meta[name="agy-font-sheet"][data-font="${familyKey}"]`);
  const href = meta?.getAttribute('data-lazy-src') || `/assets/fonts/fonts-${familyKey}.css`;
  if (!href) return;
  loadedFontSheets.add(familyKey);
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.dataset.agyFont = familyKey;
  document.head.appendChild(link);
}

function applyFonts() {
  const root = document.documentElement.style;
  root.setProperty('--font-ui', DEFAULT_UI_FONT);
  root.setProperty('--font-chat', DEFAULT_UI_FONT);
  root.setProperty('--font-mono', DEFAULT_MONO_FONT);
  ensureFontSheet('noto-sc');
}

function normalizeComposerTransparency(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_COMPOSER_TRANSPARENCY;
  return Math.round(Math.min(1, Math.max(0, n)) * 100) / 100;
}

function applyComposerTransparency() {
  const t = normalizeComposerTransparency(UI.composerTransparency);
  UI.composerTransparency = t;
  const activeT = t >= 0.99 ? 0 : t;
  const lightAlpha = Number(Math.max(0, Math.min(1, 1 - t)).toFixed(3));
  const darkAlpha = t >= 1 ? 0 : Number(Math.min(1, Math.max(0, (1 - t) * 1.0476)).toFixed(3));
  const blurPx = Number((Math.max(0, 1 - t) * 9.52).toFixed(2));
  const idleLightAlpha = Number(Math.max(0, Math.min(1, (1 - t) * 0.68)).toFixed(3));
  const idleDarkAlpha = t >= 1 ? 0 : Number(Math.min(1, Math.max(0, (1 - t) * 0.68)).toFixed(3));
  const idleBlurPx = Number((Math.max(0, 1 - t) * 10).toFixed(2));
  const activeLightAlpha = Number(Math.max(0, Math.min(1, 1 - activeT)).toFixed(3));
  const activeDarkAlpha = Number(Math.min(1, Math.max(0, (1 - activeT) * 1.0476)).toFixed(3));
  const activeBlurPx = Number((Math.max(0, 1 - activeT) * 9.52).toFixed(2));
  const root = document.documentElement.style;
  root.setProperty('--composer-bg-alpha', String(lightAlpha));
  root.setProperty('--composer-bg-alpha-dark', String(darkAlpha));
  root.setProperty('--composer-blur', `${blurPx}px`);
  root.setProperty('--composer-idle-bg-alpha', String(idleLightAlpha));
  root.setProperty('--composer-idle-bg-alpha-dark', String(idleDarkAlpha));
  root.setProperty('--composer-idle-blur', `${idleBlurPx}px`);
  root.setProperty('--composer-active-bg-alpha', String(activeLightAlpha));
  root.setProperty('--composer-active-bg-alpha-dark', String(activeDarkAlpha));
  root.setProperty('--composer-active-blur', `${activeBlurPx}px`);
}

function adjustComposerTransparency(delta) {
  const cur = normalizeComposerTransparency(UI.composerTransparency);
  const next = Math.round(Math.min(1, Math.max(0, cur + Number(delta || 0))) * 100) / 100;
  UI.composerTransparency = next;
  saveUI();
  applyComposerTransparency();
  return next;
}

function getAutoSendKeyForDevice() {
  try {
    const mobileViewport = typeof isMobile === 'function'
      ? isMobile()
      : (window.matchMedia ? window.matchMedia('(max-width: 860px)').matches : (window.innerWidth <= 860));
    if (mobileViewport || window.isTouchCapableMobileDevice?.()) return 'ctrl-enter';
  } catch { /* ignore */ }
  return 'enter';
}

let _lastAutoSendKey = '';
function applyDeviceAutoSendKey({ force = false, refreshSettings = false } = {}) {
  const next = getAutoSendKeyForDevice();
  const changed = next !== _lastAutoSendKey || (force && UI.sendKey !== next);
  _lastAutoSendKey = next;
  if (!changed) return false;
  UI.sendKey = next;
  if (refreshSettings && typeof settingsCtrl !== 'undefined' && settingsCtrl) {
    try { settingsCtrl.refreshIfOpen?.('general'); } catch { /* ignore */ }
  }
  return true;
}

(() => {
  const onDeviceFormFactorChange = () => {
    applyDeviceAutoSendKey({ refreshSettings: true });
    syncMobileDrawerNarrowClasses();
  };
  try {
    const mq = window.matchMedia?.('(max-width: 860px)');
    if (mq?.addEventListener) mq.addEventListener('change', onDeviceFormFactorChange);
    else if (mq?.addListener) mq.addListener(onDeviceFormFactorChange);
  } catch { /* ignore */ }
  window.addEventListener('resize', onDeviceFormFactorChange);
})();

function loadPrefs() {
  Object.assign(UI, readJson(UI_KEY));
  applyDeviceAutoSendKey({ force: true });
  if (UI.theme !== 'dark' && UI.theme !== 'light') UI.theme = 'light';
  UI.composerBarFields = normalizeComposerBarFields(UI.composerBarFields);
  UI.composerBarOrder = normalizeComposerBarOrder(UI.composerBarOrder);
  Object.assign(DEF, readJson(DEF_KEY));
  applyTheme();
  applyMascots();
  applyFloatingComposer();
  let uiMigrated = false;
  if (UI.composerTransparencyVer !== 5) {
    UI.composerTransparency = DEFAULT_COMPOSER_TRANSPARENCY;
    UI.composerTransparencyVer = 5;
    uiMigrated = true;
  }
  applyComposerTransparency();
  applyFontScale();
  applyFonts();
  if (UI.mobileDrawerWidthVer !== 3) {
    delete UI.mobileSidebarWidth;
    delete UI.mobileRightWidth;
    UI.mobileDrawerWidthVer = 3;
    document.documentElement.style.removeProperty('--side-w-mobile');
    document.documentElement.style.removeProperty('--right-w-mobile');
    uiMigrated = true;
  }
  applySidebarWidth(UI.sidebarWidth);
  if (UI.mobileSidebarWidth) applyMobileSidebarWidth(UI.mobileSidebarWidth);
  syncMobileDrawerNarrowClasses();
  applyPinnedHeight(UI.pinnedHeight);
  applySidebarAutoHide();
  const oneThirdW = getDefaultRightPanelW();
  if (!UI.rightWidth || UI.rightWidthVer !== 2) {
    UI.rightWidth = oneThirdW;
    UI.rightWidthVer = 2;
    uiMigrated = true;
  }
  if (uiMigrated) saveUI();
  applyRightWidth(UI.rightWidth);
  if (UI.mobileRightWidth) applyMobileRightWidth(UI.mobileRightWidth);
  applyLanguage();
  applyTabTitle();
  if (typeof refreshSyncedUiSnapshot === 'function') refreshSyncedUiSnapshot();
}

function saveUI(opts) {
  try { localStorage.setItem(UI_KEY, JSON.stringify(UI)); } catch { /* ignore */ }
  if (typeof scheduleClientPrefsPush === 'function') scheduleClientPrefsPush('uiPrefs', opts);
}
function saveDEF(opts) {
  try { localStorage.setItem(DEF_KEY, JSON.stringify(DEF)); } catch { /* ignore */ }
  if (typeof scheduleClientPrefsPush === 'function') scheduleClientPrefsPush('uiPrefs', { ...(opts || {}), changedKeys: ['def'] });
}

function syncGeminiTheme() {
  const theme = UI.theme === 'dark' ? 'dark' : 'light';
  const frame = document.querySelector('#geminiModal iframe');
  if (frame?.contentWindow) {
    try {
      frame.contentWindow.postMessage({
        source: 'agy-gemini-embed',
        action: 'theme',
        theme,
      }, 'https://gemini.google.com');
    } catch { /* cross-origin delivery is handled by the extension */ }
  }
}

let themeSwitchRaf = 0;

function applyTheme() {
  const dark = UI.theme === 'dark';
  const nextTheme = dark ? 'dark' : 'light';
  const rootEl = document.documentElement;
  const changed = Boolean(rootEl.dataset.theme && rootEl.dataset.theme !== nextTheme);
  if (changed) {
    if (themeSwitchRaf) { cancelAnimationFrame(themeSwitchRaf); themeSwitchRaf = 0; }
    rootEl.classList.add('is-theme-switching');
  }
  rootEl.dataset.theme = nextTheme;
  rootEl.style.colorScheme = nextTheme;
  const csMeta = document.querySelector('meta[name="color-scheme"]');
  if (csMeta) csMeta.content = nextTheme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = dark ? '#000000' : '#ffffff';
  if (changed) {
    // 强制在同帧完成整页重绘，再解除过渡冻结，消除明暗切换时组件速度不一致造成的整屏闪动
    void rootEl.offsetHeight;
    themeSwitchRaf = requestAnimationFrame(() => {
      themeSwitchRaf = 0;
      rootEl.classList.remove('is-theme-switching');
    });
  }
  requestAnimationFrame(() => syncGeminiTheme());
}

function toggleThemeDirect() {
  UI.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  saveUI({ userAction: true, immediate: true, changedKeys: ['theme'] });
  applyTheme();
  if (settingsCtrl) settingsCtrl.refreshIfOpen('general');
}
window.__agyToggleThemeDirect = toggleThemeDirect;

const hiddenComposerScopes = new Set();
let composerAnimTimer = null;
let composerMascotFlip = null;
function currentComposerScope() {
  return S.sid || '__new__';
}
function isCurrentComposerHidden() {
  return hiddenComposerScopes.has(currentComposerScope());
}
function clearComposerAnimTimers() {
  if (composerAnimTimer) { clearTimeout(composerAnimTimer); composerAnimTimer = null; }
  if (composerMascotFlip) { try { composerMascotFlip.cancel(); } catch { /* ignore */ } composerMascotFlip = null; }
}
function syncComposerHiddenState() {
  clearComposerAnimTimers();
  const hidden = isCurrentComposerHidden();
  const stage = $('composerStage');
  const col = $('chatCol');
  const mascot = $('composerMascot');
  if (stage) {
    stage.classList.remove('composer-anim-hiding', 'composer-anim-showing');
    stage.classList.toggle('composer-hidden', hidden);
  }
  if (col) col.classList.toggle('composer-hidden', hidden);
  if (mascot) {
    mascot.title = hidden ? '点击恢复当前会话输入框' : '点击隐藏当前会话输入框';
    mascot.setAttribute('aria-pressed', hidden ? 'true' : 'false');
  }
}
function playMascotFlip(mascot, beforeRect) {
  if (!mascot || !beforeRect || !beforeRect.width || typeof mascot.animate !== 'function') return;
  const afterRect = mascot.getBoundingClientRect();
  if (!afterRect.width) return;
  const dx = (beforeRect.left + beforeRect.width / 2) - (afterRect.left + afterRect.width / 2);
  const dy = (beforeRect.top + beforeRect.height / 2) - (afterRect.top + afterRect.height / 2);
  const scale = Math.max(0.45, Math.min(2.2, beforeRect.width / afterRect.width));
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(scale - 1) < 0.05) return;
  composerMascotFlip = mascot.animate(
    [
      { transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(${scale.toFixed(3)})` },
      { transform: 'translate(0px, 0px) scale(1)' },
    ],
    { duration: 340, easing: 'cubic-bezier(.22, 1.18, .36, 1)' },
  );
  composerMascotFlip.onfinish = () => { composerMascotFlip = null; };
}
function toggleComposerHidden() {
  const key = currentComposerScope();
  const nextHidden = !hiddenComposerScopes.has(key);
  if (nextHidden) hiddenComposerScopes.add(key);
  else hiddenComposerScopes.delete(key);

  const stage = $('composerStage');
  const col = $('chatCol');
  const mascot = $('composerMascot');
  if (!stage || !col) {
    syncComposerHiddenState();
    return nextHidden;
  }

  clearComposerAnimTimers();
  const mascotVisible = UI.showComposerMascot !== false && mascot && mascot.offsetParent !== null;
  const beforeRect = mascotVisible ? mascot.getBoundingClientRect() : null;

  if (mascot) {
    mascot.title = nextHidden ? '点击恢复当前会话输入框' : '点击隐藏当前会话输入框';
    mascot.setAttribute('aria-pressed', nextHidden ? 'true' : 'false');
  }

  if (nextHidden) {
    closeUsagePopover();
    if (S.bgAgentsPopOpen) {
      S.bgAgentsPopOpen = false;
      $('bgAgentsBtn')?.setAttribute('aria-expanded', 'false');
      renderBgAgentsBar();
    }
    if (S.stepsExpanded) {
      S.stepsExpanded = false;
      renderStepsDock();
    }
    stage.classList.remove('composer-hidden', 'composer-anim-showing');
    stage.classList.add('composer-anim-hiding');
    col.classList.add('composer-hidden');
    if ($('input') && (document.activeElement === $('input') || $('input').contains(document.activeElement))) {
      $('input').blur();
    }
    playMascotFlip(mascot, beforeRect);
    composerAnimTimer = setTimeout(() => {
      composerAnimTimer = null;
      stage.classList.remove('composer-anim-hiding');
      if (isCurrentComposerHidden()) stage.classList.add('composer-hidden');
    }, 260);
    if (UI.showComposerMascot === false) {
      toast(`已隐藏输入框，按 ${shortcuts.toggleComposer || 'Shift+Q'} 恢复`);
    }
  } else {
    stage.classList.remove('composer-hidden', 'composer-anim-hiding');
    stage.classList.add('composer-anim-showing');
    col.classList.remove('composer-hidden');
    void stage.offsetWidth;
    playMascotFlip(mascot, beforeRect);
    requestAnimationFrame(() => {
      stage.classList.remove('composer-anim-showing');
    });
    if ($('input')) requestAnimationFrame(() => focusIfDesktop($('input')));
  }
  return nextHidden;
}

const mascotMotionTimeScale = 1.3;
const mascotMotionState = {
  left: document.documentElement.dataset.hideLeftMascot === '1',
  comp: document.documentElement.dataset.hideComposerMascot === '1',
};
let leftMascotAnim = null;
let leftMascotAnimTimer = null;
let compMascotAnim = null;
let compMascotAnimTimer = null;

function mascotReducedMotion() {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

function cancelLeftMascotAnim() {
  if (leftMascotAnimTimer) { clearTimeout(leftMascotAnimTimer); leftMascotAnimTimer = null; }
  if (leftMascotAnim) { try { leftMascotAnim.cancel(); } catch { /* ignore */ } leftMascotAnim = null; }
}

function cancelCompMascotAnim() {
  if (compMascotAnimTimer) { clearTimeout(compMascotAnimTimer); compMascotAnimTimer = null; }
  if (compMascotAnim) { try { compMascotAnim.cancel(); } catch { /* ignore */ } compMascotAnim = null; }
}

function applyLeftMascotVisibility(hideLeft, animate) {
  const root = document.documentElement;
  const brand = document.querySelector('.brand');
  const img = $('brandGemini')?.querySelector('img') || null;
  const wasRendered = Boolean(brand && brand.offsetParent !== null);
  const startOpacity = img ? Math.max(0, Math.min(1, parseFloat(getComputedStyle(img).opacity) || 0)) : 0;
  cancelLeftMascotAnim();
  brand?.classList.remove('mascot-anim-box');
  if (!brand || !img || !animate || typeof img.animate !== 'function') {
    root.dataset.hideLeftMascot = hideLeft ? '1' : '0';
    return;
  }
  if (hideLeft) {
    brand.classList.add('mascot-anim-box');
    root.dataset.hideLeftMascot = '1';
    const anim = img.animate([
      { opacity: startOpacity, transform: 'translateX(0px) rotate(0deg) scale(1)' },
      { opacity: startOpacity, transform: 'translateX(4px) rotate(4deg) scale(1.03)', offset: 0.2 },
      { opacity: 0, transform: 'translateX(-40px) rotate(-12deg) scale(.84)' },
    ], { duration: 240 * mascotMotionTimeScale, easing: 'cubic-bezier(.4, 0, .2, 1)', fill: 'forwards' });
    leftMascotAnim = anim;
    let finished = false;
    const finish = () => {
      if (finished || leftMascotAnim !== anim) return;
      finished = true;
      if (leftMascotAnimTimer) { clearTimeout(leftMascotAnimTimer); leftMascotAnimTimer = null; }
      brand.classList.remove('mascot-anim-box');
      try { anim.cancel(); } catch { /* ignore */ }
      leftMascotAnim = null;
    };
    anim.onfinish = finish;
    leftMascotAnimTimer = setTimeout(finish, 320 * mascotMotionTimeScale);
    return;
  }
  brand.classList.add('mascot-anim-box');
  void brand.offsetHeight;
  root.dataset.hideLeftMascot = '0';
  brand.classList.remove('mascot-anim-box');
  const anim = img.animate([
    { opacity: wasRendered ? startOpacity : 0, transform: 'translateX(-38px) rotate(-12deg) scale(.86)' },
    { opacity: 1, transform: 'translateX(5px) rotate(3deg) scale(1.04)', offset: 0.65 },
    { opacity: 1, transform: 'translateX(0px) rotate(0deg) scale(1)' },
  ], { duration: 380 * mascotMotionTimeScale, easing: 'cubic-bezier(.22, 1, .36, 1)' });
  leftMascotAnim = anim;
  anim.onfinish = () => { if (leftMascotAnim === anim) leftMascotAnim = null; };
}

function applyComposerMascotVisibility(hideComp, animate) {
  const root = document.documentElement;
  const cm = $('composerMascot');
  const layer = cm?.querySelector('.cm-mascot-layer') || null;
  const startOpacity = layer ? Math.max(0, Math.min(1, parseFloat(getComputedStyle(layer).opacity) || 0)) : 1;
  cancelCompMascotAnim();
  if (!cm || !layer || !animate || typeof layer.animate !== 'function') {
    root.dataset.hideComposerMascot = hideComp ? '1' : '0';
    return;
  }
  if (hideComp) {
    root.dataset.hideComposerMascot = '0';
    const anim = layer.animate([
      { opacity: startOpacity, transform: 'translateY(0px) scale(1) rotate(0deg)' },
      { opacity: startOpacity, transform: 'translateY(-4px) scale(1.06, 1.08) rotate(-3deg)', offset: 0.22 },
      { opacity: 0, transform: 'translateY(34px) scale(.5) rotate(10deg)' },
    ], { duration: 270 * mascotMotionTimeScale, easing: 'cubic-bezier(.4, 0, .2, 1)', fill: 'forwards' });
    compMascotAnim = anim;
    let finished = false;
    const finish = () => {
      if (finished || compMascotAnim !== anim) return;
      finished = true;
      if (compMascotAnimTimer) { clearTimeout(compMascotAnimTimer); compMascotAnimTimer = null; }
      root.dataset.hideComposerMascot = '1';
      try { anim.cancel(); } catch { /* ignore */ }
      compMascotAnim = null;
    };
    anim.onfinish = finish;
    compMascotAnimTimer = setTimeout(finish, 360 * mascotMotionTimeScale);
    return;
  }
  root.dataset.hideComposerMascot = '0';
  const anim = layer.animate([
    { opacity: 0, transform: 'translateY(30px) scale(.55) rotate(-10deg)' },
    { opacity: 1, transform: 'translateY(-4px) scale(1.06) rotate(4deg)', offset: 0.62 },
    { opacity: 1, transform: 'translateY(0px) scale(1) rotate(0deg)' },
  ], { duration: 400 * mascotMotionTimeScale, easing: 'cubic-bezier(.22, 1, .36, 1)' });
  compMascotAnim = anim;
  anim.onfinish = () => { if (compMascotAnim === anim) compMascotAnim = null; };
}

function applyMascots() {
  const hideLeft = UI.showLeftMascot === false;
  const hideComp = UI.showComposerMascot === false;
  const animate = Boolean(window.__agyBootSettled) && !mascotReducedMotion();
  const leftChanged = mascotMotionState.left !== hideLeft;
  const compChanged = mascotMotionState.comp !== hideComp;
  mascotMotionState.left = hideLeft;
  mascotMotionState.comp = hideComp;
  applyLeftMascotVisibility(hideLeft, animate && leftChanged);
  if (hideComp) hiddenComposerScopes.clear();
  syncComposerHiddenState();
  applyComposerMascotVisibility(hideComp, animate && compChanged);
}

function applyFloatingComposer() {
  const userWantsFloating = UI.floatingComposer !== false;
  const hasQueue = Boolean(typeof S !== 'undefined' && S && Array.isArray(S.queue) && S.queue.length > 0);
  const effectiveFloating = userWantsFloating && !hasQueue;
  const root = document.documentElement;
  const prev = root.dataset.floatingComposer;
  root.dataset.floatingComposer = effectiveFloating ? '1' : '0';
  root.dataset.floatingPausedByQueue = (userWantsFloating && hasQueue) ? '1' : '0';
  if (prev !== undefined && prev !== root.dataset.floatingComposer) {
    const sc = $('scroll');
    if (sc && sc._pinBottom) {
      requestAnimationFrame(() => {
        sc._programmaticScrollAt = performance.now();
        sc.scrollTop = sc.scrollHeight;
      });
    }
  }
}

function syncShortcutTitles() {
  const tt = (key, fallback) => (window.AgyI18n ? window.AgyI18n.t(key, fallback) : fallback);
  const sc = getShortcuts() || {};
  const newBtn = $('new');
  if (newBtn) {
    const hk = sc.newSession ? ` (${sc.newSession})` : '';
    newBtn.title = `${tt('nav.newSession', '新建会话')}${hk}`;
  }
  const usageFab = $('usageFab');
  if (usageFab) {
    const hk = sc.toggleUsage ? ` (${sc.toggleUsage})` : '';
    usageFab.title = `${tt('composer.usage', '额度面板').replace(/（.*?）|\s*\(.*?\)/, '')}${hk}`;
  }
  const gsMeta = $('globalSearchMeta');
  if (gsMeta && !$('globalSearchInput')?.value?.trim()) {
    const hk = sc.globalSearch || 'Alt+F';
    gsMeta.textContent = `${tt('nav.globalSearch', '全局搜索历史会话').replace(/（.*?）|\s*\(.*?\)/, '')} (${hk})`;
  }
  if (typeof syncSidePinBtn === 'function') syncSidePinBtn();
  if (typeof syncFlowToggleBtn === 'function') syncFlowToggleBtn();
}


function applyFontScale() {
  document.documentElement.dataset.fontScale = UI.fontScale || 'medium';
}

function applyLanguage() {
  if (window.AgyI18n) {
    window.AgyI18n.applyStaticI18n(document);
  }
  const tt = (key, fallback) => (window.AgyI18n ? window.AgyI18n.t(key, fallback) : fallback);
  if ($('new')) $('new').title = tt('nav.newSession', '新建会话');
  if ($('pinnedLabel')) $('pinnedLabel').textContent = tt('nav.pinned', '置顶');
  if ($('wsLabel')) $('wsLabel').textContent = tt('nav.workspaces', '工作区');
  if ($('projAddBtn')) $('projAddBtn').title = tt('nav.addWorkspace', '打开或添加本地项目');
  if ($('attachBtn')) $('attachBtn').title = tt('composer.attach', '添加');
  if ($('modelBtn')) $('modelBtn').title = tt('composer.modelTitle', '切换模型');
  if ($('modeBtn')) $('modeBtn').title = tt('composer.modeTitle', '权限与执行模式');
  if ($('send')) $('send').title = tt(UI.sendKey === 'ctrl-enter' ? 'composer.sendCtrlEnter' : 'composer.sendEnter', '发送');
  if ($('input')) {
    initComposerEditor($('input'));
    $('input').placeholder = '';
  }
  if ($('stop')) $('stop').title = tt('composer.abort', '中断生成');
  syncShortcutTitles();
}


function accountDisplay() {
  const acc = (S.serverSettings && S.serverSettings.account) || {};
  const quotaLoggedOut = Boolean(S.quotaData?.googleQuota?.loggedOut);
  const authErrLoggedOut = S.serverSettings?.agyInstalled !== false
    && /登录已过期|尚未检测到反重力|Authentication required|未完成登录|登录凭据已失效/i.test(String(S.agyError || S.quotaData?.googleQuota?.error || ''));
  const loggedOut = Boolean(acc.loggedOut || quotaLoggedOut || authErrLoggedOut);
  const rawPlan = acc.plan || '';
  return {
    name: acc.name || ACCOUNT_NAME,
    email: loggedOut ? '' : (acc.email || acc.detectedEmail || ''),
    plan: loggedOut ? '未登录' : (rawPlan || 'Google AI'),
    avatar: acc.avatar || '',
    planUrl: acc.planUrl || 'https://one.google.com/about/google-ai-plans/',
    loggedOut,
  };
}

function openAccountPlanPage() {
  const acc = accountDisplay();
  let target = acc.planUrl || 'https://one.google.com/about/google-ai-plans/';
  if (!/^https?:\/\//i.test(target)) target = 'https://one.google.com/about/google-ai-plans/';
  if (acc.email && !/[?&]authuser=/i.test(target)) {
    target += (target.includes('?') ? '&' : '?') + 'authuser=' + encodeURIComponent(acc.email);
  }
  window.open(target, '_blank', 'noopener,noreferrer');
}

function formatPlanBadgeName(rawPlan) {
  const s = String(rawPlan || '').trim();
  if (!s) return 'Google AI';
  if (/ultra/i.test(s) && /20x/i.test(s)) return 'AI Ultra 20x';
  if (/ultra/i.test(s) && /5x/i.test(s)) return 'AI Ultra 5x';
  if (/^google\s*ai\s*ultra$/i.test(s) || /^ai\s*ultra$/i.test(s) || /^ultra$/i.test(s)) return 'AI Ultra';
  if (/^google\s*ai\s*pro$/i.test(s) || /^ai\s*pro$/i.test(s)) return 'AI Pro';
  if (/^google\s*ai\s*plus$/i.test(s) || /^ai\s*plus$/i.test(s) || /^plus$/i.test(s)) return 'AI Plus';
  if (/^google\s*ai\s*free$/i.test(s) || /^ai\s*free$/i.test(s)) return 'AI Free';
  if (/^gemini\s*enterprise$/i.test(s)) return 'Enterprise';
  return s;
}

let planBadgeCycleKey = '';

function getPlanBadgeCycleItems() {
  const acc = accountDisplay();
  const items = [];
  const seenLabels = new Set();
  const pushItem = (key, label, title) => {
    const clean = String(label || '').trim();
    if (!clean || seenLabels.has(clean)) return;
    seenLabels.add(clean);
    items.push({ key, label: clean, title: String(title || clean) });
  };
  if (!acc.loggedOut) {
    const googleAccounts = Array.isArray(S.serverSettings?.googleAccounts) ? S.serverSettings.googleAccounts : [];
    for (const g of googleAccounts) {
      if (!g) continue;
      const p = g.plan || 'Google AI';
      pushItem(`google:${g.id || ''}`, formatPlanBadgeName(p), `${g.email || g.name || 'Google 账号'} · ${p}`);
    }
    pushItem('google:current', formatPlanBadgeName(acc.plan), acc.email ? `${acc.email} · ${acc.plan}` : `Google 套餐 · ${acc.plan}`);
  }
  const quotaProvs = Array.isArray(S.quotaData?.providers) ? S.quotaData.providers : [];
  const customProvs = Array.isArray(S.serverSettings?.customProviders) ? S.serverSettings.customProviders : [];
  for (const cp of customProvs) {
    if (!cp?.id) continue;
    const qp = quotaProvs.find((p) => String(p?.id || '') === String(cp.id)) || null;
    const vendor = String(qp?.vendor || '').toLowerCase();
    const q = qp?.quota || {};
    const nm = String(cp.name || qp?.name || cp.id).trim();
    if (vendor === 'minimax' || /minimax/i.test(nm)) {
      const short = /^minimax/i.test(nm) ? nm : `MiniMax ${nm}`;
      pushItem(`prov:${cp.id}`, q.planName ? `${short} ${q.planName}` : short, `${nm}${q.planName ? ` · ${q.planName}` : ''} 套餐铭牌`);
    } else if (vendor === 'opendesign' || /open[\s_-]*design/i.test(nm)) {
      const lbl = q.plan?.label ? String(q.plan.label) : '';
      pushItem(`prov:${cp.id}`, lbl ? `${nm} ${lbl}` : nm, `${nm}${lbl ? ` · ${lbl}` : ''} 套餐铭牌`);
    } else if (vendor === 'kimi' || /kimi/i.test(nm)) {
      const mem = String(q.membership?.plan || q.membership?.level || '').replace(/^LEVEL_/i, '').trim();
      pushItem(`prov:${cp.id}`, mem && !mem.toLowerCase().includes('kimi') ? `Kimi ${mem}` : nm, `${nm}${mem ? ` · ${mem}` : ''} 套餐铭牌`);
    }
  }
  return items;
}

function paintPlanBadgeSelection(items, idx) {
  const item = items[idx];
  if (!item) return;
  if ($('acctPlan')) $('acctPlan').textContent = item.label;
  if ($('acctPlanBtn')) $('acctPlanBtn').title = `${item.title} · 点击切换已加入套餐铭牌（${idx + 1}/${items.length}）`;
}

function cyclePlanBadge() {
  const items = getPlanBadgeCycleItems();
  if (!items.length) return null;
  const curIdx = items.findIndex((x) => x.key === planBadgeCycleKey);
  const nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
  planBadgeCycleKey = items[nextIdx].key;
  paintPlanBadgeSelection(items, nextIdx);
  return items[nextIdx];
}

function compressAvatarImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('无法解析该图片格式'));
      img.onload = () => {
        const size = 128;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx2d = canvas.getContext('2d');
        const minSide = Math.min(img.width, img.height);
        const sx = Math.floor((img.width - minSide) / 2);
        const sy = Math.floor((img.height - minSide) / 2);
        ctx2d.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        resolve(canvas.toDataURL('image/webp', 0.86));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function renderAvatarEl(avaEl, avatarUrl, name) {
  if (!avaEl) return;
  const initial = String(name || '用').trim().slice(0, 1) || '用';
  const src = String(avatarUrl || '').trim();
  const prevImg = avaEl.querySelector('img');
  if (src && prevImg && prevImg.dataset.src === src && prevImg.complete && prevImg.naturalWidth > 0) {
    prevImg.style.opacity = '1';
    return;
  }
  avaEl.innerHTML = '';
  avaEl.textContent = initial;
  if (!src) return;
  const img = document.createElement('img');
  img.alt = '';
  img.referrerPolicy = 'no-referrer';
  img.dataset.src = src;
  const isDataUri = /^data:/i.test(src);
  if (!isDataUri) img.style.opacity = '0';
  img.addEventListener('load', () => { img.style.opacity = '1'; });
  img.addEventListener('error', () => { img.remove(); });
  img.src = src;
  if (img.complete && img.naturalWidth > 0) img.style.opacity = '1';
  avaEl.appendChild(img);
}

const ACCOUNT_SNAPSHOT_KEY = 'agy.accountSnapshot.v1';

function buildAccountSnapshotPayload(acc, includeAvatar = true) {
  const srv = S.serverSettings || {};
  const harnesses = Array.isArray(srv.harnesses) && srv.harnesses.length
    ? srv.harnesses.map((h) => ({
        id: h.id,
        name: h.name || h.id,
        shortName: h.shortName || h.name || h.id,
        protocol: h.protocol || 'acp',
        installed: Boolean(h.installed),
        active: Boolean(h.active),
        ...(h.loginRequired ? { loginRequired: true, loggedIn: h.loggedIn !== false, loginHint: h.loginHint || '' } : {}),
      }))
    : undefined;
  return {
    name: acc.name || '',
    plan: acc.plan || '',
    email: acc.email || acc.detectedEmail || '',
    avatar: includeAvatar ? (acc.avatar || '') : '',
    planUrl: acc.planUrl || '',
    loggedOut: Boolean(acc.loggedOut),
    harness: srv.harness || S.harness || undefined,
    agyReady: Boolean(S.agyReady),
    harnesses,
  };
}

function saveAccountSnapshot(acc) {
  if (!acc || typeof acc !== 'object') return;
  try {
    localStorage.setItem(ACCOUNT_SNAPSHOT_KEY, JSON.stringify(buildAccountSnapshotPayload(acc, true)));
  } catch {
    try {
      localStorage.setItem(ACCOUNT_SNAPSHOT_KEY, JSON.stringify(buildAccountSnapshotPayload(acc, false)));
    } catch { /* ignore */ }
  }
}

function restoreAccountSnapshot() {
  if (S.serverSettings?.account && (S.serverSettings.account.name || S.serverSettings.account.avatar || S.serverSettings.account.loggedOut)) return;
  try {
    const snap = JSON.parse(localStorage.getItem(ACCOUNT_SNAPSHOT_KEY) || 'null');
    if (!snap || typeof snap !== 'object') return;
    if (!snap.name && !snap.plan && !snap.avatar && !snap.loggedOut && !Array.isArray(snap.harnesses)) return;
    if (!S.serverSettings || typeof S.serverSettings !== 'object') S.serverSettings = {};
    S.serverSettings.account = {
      ...(S.serverSettings.account || {}),
      name: snap.name || '',
      plan: snap.plan || '',
      email: snap.email || '',
      avatar: snap.avatar || '',
      planUrl: snap.planUrl || '',
      loggedOut: Boolean(snap.loggedOut),
    };
    if (snap.harness && !S.serverSettings.harness) {
      S.serverSettings.harness = snap.harness;
      S.harness = window.AgyCore?.meta?.normalizeHarnessId?.(snap.harness) || snap.harness;
    }
    if (Array.isArray(snap.harnesses) && snap.harnesses.length && !Array.isArray(S.serverSettings.harnesses)) {
      S.serverSettings.harnesses = snap.harnesses;
    }
    if (snap.agyReady && !S.agyReady && !snap.loggedOut) {
      S.agyReady = true;
    }
  } catch { /* ignore */ }
}

function paintAccount() {
  if (S.serverSettings?.account) saveAccountSnapshot(S.serverSettings.account);
  const acc = accountDisplay();
  renderAvatarEl($('ava'), acc.avatar, acc.name);
  const planBadge = acc.loggedOut ? '未登录' : formatPlanBadgeName(acc.plan);
  $('acctName').textContent = acc.loggedOut ? '未登录' : acc.name;
  $('acctName').title = acc.loggedOut ? '未登录反重力 CLI（点击打开账户菜单）' : acc.name;
  const badgeItems = getPlanBadgeCycleItems();
  const matchedIdx = badgeItems.findIndex((x) => x.key === planBadgeCycleKey);
  const curIdx = matchedIdx >= 0 ? matchedIdx : 0;
  planBadgeCycleKey = badgeItems[curIdx]?.key || '';
  if (badgeItems.length) {
    paintPlanBadgeSelection(badgeItems, curIdx);
  } else if ($('acctPlan')) {
    $('acctPlan').textContent = planBadge;
    if ($('acctPlanBtn')) $('acctPlanBtn').title = '未登录反重力 CLI · 点击立即登录谷歌反重力账号';
  }
  const acctPop = $('acctPopover');
  if (acctPop && (!acctPop.hidden || acctPop.dataset.prewarmed === '1')) {
    renderAcctPopover();
  }
}


export {
  registerPrefsSyncHooks,
  UI_KEY, DEF_KEY, SC_KEY, ACCOUNT_NAME, ACCOUNT_SNAPSHOT_KEY,
  DEFAULT_COMPOSER_BAR_FIELDS, DEFAULT_COMPOSER_BAR_ORDER,
  UI, DEF, hiddenComposerScopes,
  readJson, clampSidebarWidth, applySidebarWidth, applyMobileSidebarWidth,
  applySidebarAutoHide, getComposerBarFieldEnabled, normalizeComposerBarOrder,
  getComposerBarOrder, normalizeComposerBarFields, setComposerBarOrder,
  getDefaultRightPanelW, getRightPanelMinW, getRightPanelMaxW,
  applyRightWidth, applyMobileRightWidth, getPinnedListHeightBounds, applyPinnedHeight,
  applyFonts, normalizeComposerTransparency, applyComposerTransparency, adjustComposerTransparency,
  loadPrefs, saveUI, saveDEF, syncGeminiTheme, applyTheme, toggleThemeDirect,
  isCurrentComposerHidden, syncComposerHiddenState, toggleComposerHidden,
  applyMascots, applyFloatingComposer, syncShortcutTitles, applyFontScale, applyLanguage,
  accountDisplay, openAccountPlanPage, formatPlanBadgeName, compressAvatarImage, cyclePlanBadge, getPlanBadgeCycleItems,
  renderAvatarEl, restoreAccountSnapshot, paintAccount,
};
