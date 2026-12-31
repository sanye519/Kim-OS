'use strict';

import { getSessionsList } from '../shared/stores.js';
import { $, S, api, setWsName, normalizeTranslateTargetLang } from './core.js';
import {
  registerPrefsSyncHooks,
  UI_KEY, DEF_KEY, SC_KEY, UI, DEF, readJson,
  applySidebarWidth, applyMobileSidebarWidth, applySidebarAutoHide,
  applyRightWidth, applyMobileRightWidth, applyPinnedHeight,
  applyFonts, normalizeComposerTransparency, applyComposerTransparency,
  applyTheme, applyMascots, applyFloatingComposer, applyFontScale, applyLanguage,
  syncShortcutTitles, saveUI, saveDEF, paintAccount,
  normalizeComposerBarFields, normalizeComposerBarOrder,
} from './prefs-layout.js';

/* ── prompt menu & global shortcuts ── */
const PM_KEY = 'agy-prompt-menu.v1';
const PM_SEED = [
  { hk: 'Alt+G', body: '先梳理当前项目的目录结构、入口文件和运行方式，再按需求分步修改并验证。' },
  { hk: 'Alt+D', body: '请结合上下文审查本次改动：指出潜在边界 bug、重复逻辑与遗漏场景，按严重程度列出问题、成因和修复建议。' },
  { hk: 'Alt+S', body: '排查问题时请同步检查系统其他模块或页面是否存在同类共性隐患，如有共性问题请一并给出统一修复方案。' },
  { hk: 'Alt+A', body: '只保留与本次需求直接相关的改动，清理临时代码并运行主链路验证后汇报结果。' },
];

const SHORTCUT_META = [
  { id: 'newSession', label: '新建会话', desc: '', def: 'Alt+N' },
  { id: 'globalSearch', label: '全局搜索历史会话', desc: '搜索所有会话的消息和工具记录', def: 'Alt+F' },
  { id: 'openSettings', label: '打开设置', desc: '', def: 'Shift+Z' },
  { id: 'toggleSidebar', label: '展开/收起侧边栏', desc: '', def: 'Alt+B' },
  { id: 'toggleSidebarPin', label: '临时固定左侧边栏', desc: '仅在侧边栏自动隐藏时生效', def: '' },
  { id: 'toggleRightPanel', label: '展开/收起右侧面板', desc: '', def: 'Alt+R' },
  { id: 'toggleTheme', label: '切换明暗主题', desc: '', def: 'Shift+L' },
  { id: 'increaseComposerTransparency', label: '增强输入框透光度', desc: '输入框更透明，便于查看后方内容', def: 'Shift+ArrowUp' },
  { id: 'decreaseComposerTransparency', label: '减弱输入框透光度', desc: '输入框更不透明，减少背景干扰', def: 'Shift+ArrowDown' },
  { id: 'toggleComposer', label: '隐藏/恢复输入框', desc: '', def: 'Shift+Q' },
  { id: 'manualCompact', label: '手动压缩上下文', desc: '调用当前内核原生 /compact 压缩早期对话', def: 'Shift+G' },
  { id: 'toggleGemini', label: '打开 Gemini 网页版', desc: '打开或关闭 Gemini 弹窗', def: 'Shift+E' },
  { id: 'toggleFlow', label: '打开 Google Flow', desc: '打开或收起 Flow 窗口，收起后保留页面状态', def: 'Shift+R' },
  { id: 'toggleUsage', label: '打开额度面板', desc: '', def: 'Shift+W' },
  { id: 'toggleIdeas', label: '打开收藏夹', desc: '打开或收起收藏夹列表（非输入时生效）', def: 'Shift+X' },
  { id: 'prevPinnedSession', label: '上一个置顶会话', desc: '非输入时按置顶顺序向前切换', def: 'Shift+[' },
  { id: 'nextPinnedSession', label: '下一个置顶会话', desc: '非输入时按置顶顺序向后切换', def: 'Shift+]' },
  { id: 'restartGateway', label: '强制重启', desc: '保存会话后重启本地服务并强制刷新页面（非输入时生效）', def: 'Shift+0' },
];

let pmItems = [];
let shortcuts = {};

function normalizePromptItems(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const it of raw) {
    if (!it || typeof it !== 'object') continue;
    const body = String(it.body || it.title || '').trim();
    if (!body) continue;
    out.push({ hk: String(it.hk || '').trim(), body });
  }
  return out;
}

function isDefaultPromptSeed(list) {
  const norm = normalizePromptItems(list);
  if (norm.length !== PM_SEED.length) return false;
  for (let i = 0; i < PM_SEED.length; i += 1) {
    if (norm[i].hk !== String(PM_SEED[i].hk || '').trim()) return false;
    if (norm[i].body !== String(PM_SEED[i].body || '').trim()) return false;
  }
  return true;
}

function pmLoad() {
  try {
    const raw = localStorage.getItem(PM_KEY);
    if (raw) {
      pmItems = normalizePromptItems(JSON.parse(raw));
      return;
    }
  } catch { /* ignore */ }
  // 首次访问仅在内存中加载内置默认模板，不写入 localStorage 也不打时间戳，避免新浏览器/新设备把默认种子当成最新修改去覆盖云端真实模板
  pmItems = PM_SEED.map((it) => ({ hk: it.hk, body: it.body }));
}
function pmSave() {
  pmItems = normalizePromptItems(pmItems);
  try { localStorage.setItem(PM_KEY, JSON.stringify(pmItems)); } catch { /* ignore */ }
  if (typeof scheduleClientPrefsPush === 'function') scheduleClientPrefsPush('promptMenu');
}

function loadShortcuts() {
  const saved = readJson(SC_KEY);
  shortcuts = {};
  let migrated = false;
  if (saved.increaseLivingOpacity !== undefined || saved.decreaseLivingOpacity !== undefined) {
    migrated = true;
  }
  const migrateFlowShiftT = saved.toggleFlow === undefined
    && String(saved.toggleSidebarPin || '').toLowerCase() === 'shift+t';
  for (const m of SHORTCUT_META) {
    // 仅迁移仍使用旧默认值的用户，保留用户自己设置过的其他快捷键。
    if (m.id === 'toggleComposer' && String(saved[m.id] || '').toLowerCase() === 'ctrl+z') {
      shortcuts[m.id] = m.def;
      migrated = true;
    } else if (m.id === 'toggleSidebarPin' && migrateFlowShiftT) {
      shortcuts[m.id] = m.def;
      migrated = true;
    } else if (
      (m.id === 'increaseComposerTransparency' || m.id === 'decreaseComposerTransparency')
      && (saved.increaseLivingOpacity !== undefined || saved.decreaseLivingOpacity !== undefined)
    ) {
      shortcuts[m.id] = m.def;
      migrated = true;
    } else {
      shortcuts[m.id] = saved[m.id] !== undefined ? saved[m.id] : m.def;
    }
  }
  if (migrated) saveShortcuts();
  else syncShortcutTitles();
}
function saveShortcuts() {
  try { localStorage.setItem(SC_KEY, JSON.stringify(shortcuts)); } catch { /* ignore */ }
  syncShortcutTitles();
  if (typeof syncRightPanelIcon === 'function') syncRightPanelIcon();
  if (typeof window.syncEmbedShortcuts === 'function') window.syncEmbedShortcuts();
  if (typeof scheduleClientPrefsPush === 'function') scheduleClientPrefsPush('shortcuts');
}
function resetShortcuts() {
  shortcuts = {};
  for (const m of SHORTCUT_META) shortcuts[m.id] = m.def;
  saveShortcuts();
}

const PREFS_SYNC_TS_KEY = 'agy.prefsSyncTs.v1';
const SYNCABLE_CLIENT_UI_KEYS = [
  'theme', 'lang', 'fontScale', 'sidebarAutoHide', 'notifySound', 'uiSounds', 'mobileHaptics', 'sendKey',
  'steerOnSend', 'pasteImageAutoMention', 'translateThinking', 'translateEngine', 'translateTargetLang',
  'showLeftMascot', 'showComposerMascot', 'floatingComposer', 'composerTransparency',
  'composerBarFields', 'composerBarOrder',
];
const SYNCABLE_UI_ALL_KEYS = [...SYNCABLE_CLIENT_UI_KEYS, 'def'];
let _applyingRemoteClientPrefs = false;
let _clientPrefsPushTimer = null;
let _clientPrefsPushDueAt = 0;
const _pendingClientPrefKeys = new Set();
const _pendingUiChangedKeys = new Set();
let _lastSyncedUiSnapshot = null;

function collectSyncableUiPrefs() {
  const out = {};
  for (const k of SYNCABLE_CLIENT_UI_KEYS) {
    if (UI[k] !== undefined) out[k] = UI[k];
  }
  if (DEF && typeof DEF === 'object') out.def = { base: DEF.base, effort: DEF.effort, modeId: DEF.modeId };
  return out;
}

function snapshotSyncableUiPrefs() {
  const cur = collectSyncableUiPrefs();
  const snap = {};
  for (const k of SYNCABLE_UI_ALL_KEYS) {
    if (cur[k] !== undefined) {
      try { snap[k] = JSON.stringify(cur[k]); } catch { snap[k] = ''; }
    }
  }
  return snap;
}

function refreshSyncedUiSnapshot() {
  _lastSyncedUiSnapshot = snapshotSyncableUiPrefs();
}

function rerenderComposerBarUI() {
  if (typeof renderStepsDock === 'function') renderStepsDock();
  if (typeof renderStatsLine === 'function') renderStatsLine();
  if (typeof renderBgAgentsBar === 'function') renderBgAgentsBar();
  window.AgyIdeas?.syncBadge?.();
  if (typeof syncStatusPillsBarVisibility === 'function') syncStatusPillsBarVisibility();
  requestAnimationFrame(() => {
    if (typeof syncBarPopoversGeometry === 'function') syncBarPopoversGeometry();
  });
}

function readClientPrefsSyncTs() {
  const raw = readJson(PREFS_SYNC_TS_KEY);
  const legacyUiTs = Number(raw?.uiPrefs || 0) || 0;
  const rawFieldTs = raw?.uiFieldTs && typeof raw.uiFieldTs === 'object' && !Array.isArray(raw.uiFieldTs)
    ? raw.uiFieldTs
    : null;
  const uiFieldTs = {};
  for (const k of SYNCABLE_UI_ALL_KEYS) {
    if (rawFieldTs) {
      const v = Number(rawFieldTs[k] || 0);
      if (Number.isFinite(v) && v > 0) uiFieldTs[k] = Math.floor(v);
    } else if (legacyUiTs > 0) {
      uiFieldTs[k] = Math.floor(legacyUiTs);
    }
  }
  let maxUi = legacyUiTs;
  for (const v of Object.values(uiFieldTs)) {
    if (v > maxUi) maxUi = v;
  }
  return {
    shortcuts: Number(raw?.shortcuts || 0) || 0,
    promptMenu: Number(raw?.promptMenu || 0) || 0,
    uiPrefs: maxUi,
    uiFieldTs,
  };
}

function writeClientPrefsSyncTs(tsMap) {
  try { localStorage.setItem(PREFS_SYNC_TS_KEY, JSON.stringify(tsMap)); } catch { /* ignore */ }
}

function buildClientPrefsPushPayload(keys, uiKeys) {
  const latestTs = readClientPrefsSyncTs();
  const body = {};
  for (const k of keys) {
    if (k === 'shortcuts') {
      body.shortcuts = { updatedAt: latestTs.shortcuts || Date.now(), data: { ...shortcuts } };
    } else if (k === 'promptMenu') {
      body.promptMenu = { updatedAt: latestTs.promptMenu || Date.now(), data: Array.isArray(pmItems) ? pmItems : [] };
    } else if (k === 'uiPrefs') {
      const allUi = collectSyncableUiPrefs();
      const targetKeys = uiKeys && uiKeys.length ? uiKeys : Object.keys(latestTs.uiFieldTs || {});
      const data = {};
      const fieldTs = {};
      let maxTs = 0;
      for (const fk of targetKeys) {
        if (!SYNCABLE_UI_ALL_KEYS.includes(fk)) continue;
        if (allUi[fk] === undefined) continue;
        const ft = Number(latestTs.uiFieldTs?.[fk] || 0) || Date.now();
        data[fk] = allUi[fk];
        fieldTs[fk] = ft;
        if (ft > maxTs) maxTs = ft;
      }
      if (Object.keys(data).length) {
        body.uiPrefs = { updatedAt: maxTs || latestTs.uiPrefs || Date.now(), data, fieldTs };
      }
    }
  }
  return body;
}

function flushClientPrefsPush({ keepalive = false } = {}) {
  if (_clientPrefsPushTimer) {
    clearTimeout(_clientPrefsPushTimer);
    _clientPrefsPushTimer = null;
    _clientPrefsPushDueAt = 0;
  }
  const keys = [..._pendingClientPrefKeys];
  const uiKeys = [..._pendingUiChangedKeys];
  _pendingClientPrefKeys.clear();
  _pendingUiChangedKeys.clear();
  if (!keys.length || typeof api !== 'function') return Promise.resolve(false);
  const body = buildClientPrefsPushPayload(keys, uiKeys);
  if (!Object.keys(body).length) return Promise.resolve(false);
  return api('/api/client-prefs', {
    method: 'POST',
    keepalive: Boolean(keepalive),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((res) => {
    if (!res?.prefs) return true;
    const cur = readClientPrefsSyncTs();
    for (const k of keys) {
      if (k === 'uiPrefs') {
        const sft = res.prefs.uiPrefs?.fieldTs;
        if (sft && typeof sft === 'object') {
          for (const fk of uiKeys) {
            const st = Number(sft[fk] || 0);
            if (st > (cur.uiFieldTs[fk] || 0)) cur.uiFieldTs[fk] = st;
          }
        }
        const stUi = Number(res.prefs.uiPrefs?.updatedAt || 0);
        if (stUi > cur.uiPrefs) cur.uiPrefs = stUi;
      } else {
        const st = Number(res.prefs[k]?.updatedAt || 0);
        if (st > cur[k]) cur[k] = st;
      }
    }
    writeClientPrefsSyncTs(cur);
    return true;
  }).catch(() => false);
}
window.__agyFlushClientPrefsPush = flushClientPrefsPush;

function scheduleClientPrefsPush(sectionKey, opts = {}) {
  const userAction = Boolean(opts && opts.userAction);
  const immediate = Boolean(opts && opts.immediate);
  if (_applyingRemoteClientPrefs) return;
  if (!window.__agyBootSettled && !userAction) return;
  if (!sectionKey) return;
  const tsMap = readClientPrefsSyncTs();
  const now = Date.now();
  if (sectionKey === 'uiPrefs') {
    const curSnap = snapshotSyncableUiPrefs();
    const prevSnap = _lastSyncedUiSnapshot || {};
    const changed = new Set();
    if (Array.isArray(opts?.changedKeys)) {
      for (const k of opts.changedKeys) {
        if (SYNCABLE_UI_ALL_KEYS.includes(k)) changed.add(k);
      }
    }
    for (const k of SYNCABLE_UI_ALL_KEYS) {
      if (curSnap[k] !== prevSnap[k]) changed.add(k);
    }
    _lastSyncedUiSnapshot = curSnap;
    if (!changed.size) return;
    for (const k of changed) {
      const prevTs = Number(tsMap.uiFieldTs[k] || 0) || 0;
      tsMap.uiFieldTs[k] = Math.max(now, prevTs + 1);
      if (tsMap.uiFieldTs[k] > tsMap.uiPrefs) tsMap.uiPrefs = tsMap.uiFieldTs[k];
      _pendingUiChangedKeys.add(k);
    }
    writeClientPrefsSyncTs(tsMap);
  } else {
    tsMap[sectionKey] = Math.max(now, (Number(tsMap[sectionKey] || 0) || 0) + 1);
    writeClientPrefsSyncTs(tsMap);
  }
  _pendingClientPrefKeys.add(sectionKey);
  const delay = immediate ? 150 : 1200;
  const targetDueAt = now + delay;
  if (_clientPrefsPushTimer && _clientPrefsPushDueAt > 0 && _clientPrefsPushDueAt <= targetDueAt) {
    return;
  }
  if (_clientPrefsPushTimer) clearTimeout(_clientPrefsPushTimer);
  _clientPrefsPushDueAt = targetDueAt;
  _clientPrefsPushTimer = setTimeout(() => {
    flushClientPrefsPush({ keepalive: false });
  }, delay);
}
window.__agyScheduleClientPrefsPush = scheduleClientPrefsPush;

  window.addEventListener('pagehide', () => { flushClientPrefsPush({ keepalive: true }); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushClientPrefsPush({ keepalive: true });
  });
  window.addEventListener('storage', (e) => {
    if (!e || !e.key) return;
    if (e.key === UI_KEY) {
      _applyingRemoteClientPrefs = true;
      try {
        const next = readJson(UI_KEY);
        if (next && typeof next === 'object') {
          const prevTheme = UI.theme;
          const prevFontScale = UI.fontScale;
          const prevLeftMascot = UI.showLeftMascot;
          const prevCompMascot = UI.showComposerMascot;
          const prevFloat = UI.floatingComposer;
          const prevAutoHide = UI.sidebarAutoHide;
          const prevTransp = UI.composerTransparency;
          const prevLang = UI.lang;
          Object.assign(UI, next);
          UI.composerBarFields = normalizeComposerBarFields(UI.composerBarFields);
          UI.composerBarOrder = normalizeComposerBarOrder(UI.composerBarOrder);
          if (UI.theme !== prevTheme && typeof applyTheme === 'function') applyTheme();
          if (UI.fontScale !== prevFontScale && typeof applyFontScale === 'function') applyFontScale();
          if ((UI.showLeftMascot !== prevLeftMascot || UI.showComposerMascot !== prevCompMascot) && typeof applyMascots === 'function') applyMascots();
          if (UI.floatingComposer !== prevFloat && typeof applyFloatingComposer === 'function') applyFloatingComposer();
          if (UI.sidebarAutoHide !== prevAutoHide && typeof applySidebarAutoHide === 'function') applySidebarAutoHide();
          if (UI.composerTransparency !== prevTransp && typeof applyComposerTransparency === 'function') applyComposerTransparency();
          if (UI.lang !== prevLang && window.AgyI18n) window.AgyI18n.applyUiLanguage();
          rerenderComposerBarUI();
          refreshSyncedUiSnapshot();
          if (typeof settingsCtrl !== 'undefined' && settingsCtrl) {
            try { settingsCtrl.refreshIfOpen?.('general'); } catch { /* ignore */ }
          }
        }
      } finally {
        _applyingRemoteClientPrefs = false;
      }
    } else if (e.key === DEF_KEY) {
      _applyingRemoteClientPrefs = true;
      try {
        const next = readJson(DEF_KEY);
        if (next && typeof next === 'object') {
          Object.assign(DEF, next);
          refreshSyncedUiSnapshot();
        }
      } finally {
        _applyingRemoteClientPrefs = false;
      }
    }
  });

function applyRemoteClientPrefs(remotePrefs, { initial = false } = {}) {
  if (!remotePrefs || typeof remotePrefs !== 'object') return null;
  const localTs = readClientPrefsSyncTs();
  const uploadPatch = {};
  let appliedAny = false;
  let appliedUi = false;

  _applyingRemoteClientPrefs = true;
  try {
    // 1. Shortcuts
    const rSc = remotePrefs.shortcuts;
    const rScTs = Number(rSc?.updatedAt || 0) || 0;
    if (rScTs > localTs.shortcuts && rSc?.data && typeof rSc.data === 'object' && Object.keys(rSc.data).length) {
      for (const m of SHORTCUT_META) {
        if (rSc.data[m.id] !== undefined) shortcuts[m.id] = String(rSc.data[m.id] ?? '');
      }
      try { localStorage.setItem(SC_KEY, JSON.stringify(shortcuts)); } catch { /* ignore */ }
      syncShortcutTitles();
      if (typeof syncRightPanelIcon === 'function') syncRightPanelIcon();
      localTs.shortcuts = rScTs;
      appliedAny = true;
    } else if (initial && (localTs.shortcuts > rScTs || rScTs === 0)) {
      let hasLocalSc = false;
      try { hasLocalSc = Boolean(localStorage.getItem(SC_KEY)); } catch { /* ignore */ }
      if (hasLocalSc && Object.keys(shortcuts).length) {
        const now = Date.now();
        localTs.shortcuts = Math.max(localTs.shortcuts, now);
        uploadPatch.shortcuts = { updatedAt: localTs.shortcuts, data: { ...shortcuts } };
      }
    }

    // 2. Prompt menu (allow empty array when remote timestamp is newer so clearing all templates syncs across devices)
    const rPm = remotePrefs.promptMenu;
    const rPmTs = Number(rPm?.updatedAt || 0) || 0;
    if (rPmTs > localTs.promptMenu && Array.isArray(rPm?.data)) {
      pmItems = normalizePromptItems(rPm.data);
      try { localStorage.setItem(PM_KEY, JSON.stringify(pmItems)); } catch { /* ignore */ }
      localTs.promptMenu = rPmTs;
      appliedAny = true;
    } else if (initial && (localTs.promptMenu > rPmTs || rPmTs === 0)) {
      let hasLocalPm = false;
      try { hasLocalPm = Boolean(localStorage.getItem(PM_KEY)); } catch { /* ignore */ }
      // 若本地仅有从未编辑过的内置默认种子，绝不打上最新时间戳上传覆盖云端其他设备
      const isUntouchedSeed = isDefaultPromptSeed(pmItems) && localTs.promptMenu === 0;
      if (hasLocalPm && Array.isArray(pmItems) && (pmItems.length || localTs.promptMenu > rPmTs) && !isUntouchedSeed) {
        const now = Date.now();
        localTs.promptMenu = Math.max(localTs.promptMenu, now);
        uploadPatch.promptMenu = { updatedAt: localTs.promptMenu, data: pmItems.slice() };
      }
    }

    // 3. UI & interaction prefs (per-key timestamp merge so unrelated edits never clobber composerBarFields)
    const rUi = remotePrefs.uiPrefs;
    const rUiTs = Number(rUi?.updatedAt || 0) || 0;
    const rUiData = rUi?.data && typeof rUi.data === 'object' ? rUi.data : {};
    const hasRemoteFieldTs = Boolean(rUi?.fieldTs && typeof rUi.fieldTs === 'object' && !Array.isArray(rUi.fieldTs));
    const localUiAll = collectSyncableUiPrefs();
    let hasLocalUi = false;
    try { hasLocalUi = Boolean(localStorage.getItem(UI_KEY)); } catch { /* ignore */ }
    const appliedUiKeys = new Set();
    const uploadUiData = {};
    const uploadUiFieldTs = {};
    const now = Date.now();

    for (const k of SYNCABLE_UI_ALL_KEYS) {
      const rkTs = hasRemoteFieldTs
        ? (Number(rUi.fieldTs[k] || 0) || 0)
        : (rUiData[k] !== undefined ? rUiTs : 0);
      const lkTs = Number(localTs.uiFieldTs[k] || 0) || 0;
      if (rkTs > lkTs && rUiData[k] !== undefined) {
        if (k === 'def') {
          if (rUiData.def && typeof rUiData.def === 'object') {
            if (rUiData.def.base) DEF.base = rUiData.def.base;
            if (rUiData.def.effort !== undefined) DEF.effort = rUiData.def.effort;
            if (rUiData.def.modeId) DEF.modeId = rUiData.def.modeId;
            try { localStorage.setItem(DEF_KEY, JSON.stringify(DEF)); } catch { /* ignore */ }
          }
        } else if (k === 'composerBarFields') {
          UI.composerBarFields = normalizeComposerBarFields(rUiData.composerBarFields);
        } else if (k === 'composerBarOrder') {
          UI.composerBarOrder = normalizeComposerBarOrder(rUiData.composerBarOrder);
        } else {
          UI[k] = rUiData[k];
        }
        localTs.uiFieldTs[k] = rkTs;
        appliedUiKeys.add(k);
      } else if (lkTs > rkTs && localUiAll[k] !== undefined) {
        uploadUiData[k] = localUiAll[k];
        uploadUiFieldTs[k] = lkTs;
      } else if (initial && rkTs === 0 && lkTs === 0 && hasLocalUi && localUiAll[k] !== undefined) {
        localTs.uiFieldTs[k] = now;
        uploadUiData[k] = localUiAll[k];
        uploadUiFieldTs[k] = now;
      }
    }

    if (appliedUiKeys.size) {
      try { localStorage.setItem(UI_KEY, JSON.stringify(UI)); } catch { /* ignore */ }
      if (appliedUiKeys.has('theme') && typeof applyTheme === 'function') applyTheme();
      if (appliedUiKeys.has('fontScale') && typeof applyFontScale === 'function') applyFontScale();
      if ((appliedUiKeys.has('showLeftMascot') || appliedUiKeys.has('showComposerMascot')) && typeof applyMascots === 'function') applyMascots();
      if (appliedUiKeys.has('floatingComposer') && typeof applyFloatingComposer === 'function') applyFloatingComposer();
      if (appliedUiKeys.has('sidebarAutoHide') && typeof applySidebarAutoHide === 'function') applySidebarAutoHide();
      if (appliedUiKeys.has('composerTransparency') && typeof applyComposerTransparency === 'function') applyComposerTransparency();
      if (appliedUiKeys.has('composerBarFields') || appliedUiKeys.has('composerBarOrder')) {
        rerenderComposerBarUI();
      }
      if (appliedUiKeys.has('lang') && window.AgyI18n) {
        window.AgyI18n.applyUiLanguage();
      } else if (appliedUiKeys.has('translateTargetLang') || appliedUiKeys.has('translateEngine') || appliedUiKeys.has('translateThinking')) {
        if (typeof refreshThinkingTranslation === 'function') refreshThinkingTranslation(true);
      }
      appliedAny = true;
      appliedUi = true;
    }

    let maxUiTs = Math.max(localTs.uiPrefs, rUiTs);
    for (const v of Object.values(localTs.uiFieldTs)) {
      if (v > maxUiTs) maxUiTs = v;
    }
    localTs.uiPrefs = maxUiTs;

    if (Object.keys(uploadUiData).length) {
      let maxUpTs = 0;
      for (const v of Object.values(uploadUiFieldTs)) {
        if (v > maxUpTs) maxUpTs = v;
      }
      uploadPatch.uiPrefs = {
        updatedAt: maxUpTs || localTs.uiPrefs || now,
        data: uploadUiData,
        fieldTs: uploadUiFieldTs,
      };
    }

    refreshSyncedUiSnapshot();
  } finally {
    _applyingRemoteClientPrefs = false;
  }

  writeClientPrefsSyncTs(localTs);
  if (appliedAny && typeof settingsCtrl !== 'undefined' && settingsCtrl) {
    try {
      settingsCtrl.refreshIfOpen?.(appliedUi ? 'general' : 'shortcuts');
    } catch { /* ignore */ }
  }
  return Object.keys(uploadPatch).length ? uploadPatch : null;
}

async function syncClientPrefsWithServer({ initial = false } = {}) {
  if (typeof api !== 'function') return;
  try {
    const res = await api('/api/client-prefs');
    const uploadPatch = applyRemoteClientPrefs(res?.prefs, { initial });
    if (uploadPatch) {
      await api('/api/client-prefs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(uploadPatch),
      }).catch(() => {});
    }
  } catch { /* ignore */ }
}

function insertText(text) {
  const input = $('input');
  if (!input) return;
  const isFocused = document.activeElement === input;
  const curRange = (isFocused ? getSelectionRangeIn(input) : null)
    || (typeof getSavedSelectionRangeIn === 'function' ? getSavedSelectionRangeIn(input) : null)
    || getSelectionRangeIn(input);
  insertNodesInEditor([document.createTextNode(String(text || ''))], curRange);
}

function comboFromEvent(e) {
  if (['Shift', 'Control', 'Alt', 'Meta', 'Escape'].includes(e.key)) return '';
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Meta');
  if (!parts.length) return '';
  let keyName = e.key;
  if (/^Key([A-Z])$/.test(e.code || '')) {
    keyName = e.code.slice(3);
  } else if (/^Digit([0-9])$/.test(e.code || '')) {
    keyName = e.code.slice(5);
  } else if (/^Numpad([0-9])$/.test(e.code || '')) {
    keyName = e.code.slice(6);
  } else if (/^Arrow(Up|Down|Left|Right)$/.test(e.code || '')) {
    keyName = e.code;
  } else if (e.code === 'BracketLeft') {
    keyName = '[';
  } else if (e.code === 'BracketRight') {
    keyName = ']';
  } else if (e.code === 'Equal' && e.shiftKey) {
    keyName = '+';
  } else if (e.code === 'Minus' && e.shiftKey) {
    keyName = '-';
  } else if (keyName.length === 1) {
    keyName = keyName.toUpperCase();
  }
  parts.push(keyName);
  return parts.join('+');
}


async function loadState(options = {}) {
  const [st, health] = await Promise.all([api('/api/state'), api('/health').catch(() => null)]);
  const preserveModel = Boolean((options.preserveModel || S.sid) && S.modelId);
  const selectedModel = preserveModel ? S.modelId : '';
  const selectedEffort = preserveModel ? S.effort : null;
  const preserveMode = Boolean((options.preserveModel || S.sid) && S.modeId);
  const selectedMode = preserveMode ? S.modeId : '';
  const hadActiveCtx = Boolean(S.sid && S.ctxUsage);
  S.health = health;
  S.models = st.models || [];
  S.modes = st.modes || [];
  S.commands = st.commands || [];
  S.serverSettings = st.settings || S.serverSettings;
  window.AgyModules?.syncUI?.();
  if (typeof settingsCtrl !== 'undefined' && settingsCtrl) {
    try { settingsCtrl.refreshIfOpen?.(); } catch { /* ignore */ }
  }
  const serverTranslateEngine = S.serverSettings?.translateEngine === 'argos' ? 'argos' : 'hunyuan';
  const serverTranslateTarget = normalizeTranslateTargetLang(S.serverSettings?.translateTargetLang || 'auto');
  const translateEngineChanged = UI.translateEngine !== serverTranslateEngine;
  const translateTargetChanged = normalizeTranslateTargetLang(UI.translateTargetLang) !== serverTranslateTarget;
  if (translateEngineChanged) UI.translateEngine = serverTranslateEngine;
  if (translateTargetChanged) UI.translateTargetLang = serverTranslateTarget;
  if (translateEngineChanged || translateTargetChanged) saveUI();
  if (typeof S.serverSettings?.translateThinking === 'boolean' && UI.translateThinking !== S.serverSettings.translateThinking) {
    UI.translateThinking = S.serverSettings.translateThinking;
    saveUI();
    refreshThinkingTranslation(true);
  } else if (translateEngineChanged || translateTargetChanged) {
    refreshThinkingTranslation(true);
  }
  S.gatewayTotals = st.gatewayTotals || null;
  if (st.ideasOpenCount != null && Number.isFinite(Number(st.ideasOpenCount))) {
    window.AgyIdeas?.setBadgeCount?.(Number(st.ideasOpenCount));
  }
  S.harness = window.AgyCore.meta.normalizeHarnessId(st.harness || S.serverSettings?.harness);
  S.agyReady = Boolean(st.agyReady);
  S.agyError = st.agyError || null;
  if (!S.draftCwd && S.serverSettings?.cwd) S.draftCwd = S.serverSettings.cwd;
  if (!S.sid) setWsName(S.currentTitle || '新会话', S.draftCwd);

  rebuildModelGroups();

  const prefModel = S.serverSettings?.defaultModel;
  const prefEffort = S.serverSettings?.defaultThinking;
  let first = null;
  if (prefModel) {
    const m = S.models.find((x) => x.id === prefModel);
    first = (m ? S.bases.find((b) => b.base === splitModel(m).base) : null)
      || S.bases.find((b) => b.base === prefModel)
      || null;
  }
  if (!first) first = S.bases.find((b) => b.base === DEF.base) || S.bases[0];
  if (first) {
    S.base = first.base;
    const defEff = [prefEffort, DEF.effort, first.defaultEffort].find((eff) => eff && first.efforts.some((e) => e.effort === eff));
    const pick = first.efforts.find((e) => e.effort === defEff)
      || first.efforts.find((e) => e.effort === 'medium') || first.efforts[0];
    S.effort = pick.effort;
    S.modelId = pick.id;
    if (!preserveModel) {
      DEF.base = S.base;
      DEF.effort = S.effort;
      saveDEF();
    }
  } else if (S.serverSettings?.account?.loggedOut && !S.bases.length) {
    S.base = '';
    S.effort = null;
    S.modelId = '';
  }
  // A server restart or concurrent initial boot only refreshes the catalog.
  // It must never replace the model/mode already loaded for the open conversation.
  if (preserveModel) syncModelFromId(selectedModel, selectedEffort);
  paintPickers();
  if (!hadActiveCtx) setCtxUsage(null);

  const prefPermMode = S.serverSettings?.defaultPlanMode ? 'plan' : S.serverSettings?.defaultPermissionMode;
  const prefMode = prefPermMode || DEF.modeId;
  const cur = (preserveMode && S.modes.find((x) => x.id === selectedMode))
    || S.modes.find((x) => x.id === prefMode)
    || (S.serverSettings?.defaultPlanMode ? S.modes.find((x) => /plan/i.test(x.id)) : null)
    || S.modes[0];
  if (cur) {
    S.modeId = cur.id;
    if (modeKeyNorm(cur.id) === 'plan') {
      const fallbackPerm = S.modes.find((x) => x.id === (S.serverSettings?.defaultPermissionMode || DEF.permissionModeId) && modeKeyNorm(x.id) !== 'plan')
        || S.modes.find((x) => x.id === 'default' || x.id === 'auto')
        || S.modes.find((x) => modeKeyNorm(x.id) !== 'plan');
      if (fallbackPerm && (!S._prePlanModeId || modeKeyNorm(S._prePlanModeId) === 'plan')) {
        S._prePlanModeId = fallbackPerm.id;
      }
    } else {
      S._prePlanModeId = cur.id;
      if (!preserveMode) DEF.permissionModeId = cur.id;
    }
    if (!preserveMode) {
      DEF.modeId = cur.id;
      saveDEF();
    }
  }
  paintMode();
  paintAccount();
  if (typeof prewarmAcctPopover === 'function') prewarmAcctPopover({ fetchQuota: false });
  syncRightPanelIcon();
  renderSessions(getSessionsList());
}

function getPmItems() { return pmItems; }
function setPmItems(v) { pmItems = v; }
function getShortcuts() { return shortcuts; }
function setShortcuts(v) { shortcuts = v; }

registerPrefsSyncHooks({ getShortcuts, scheduleClientPrefsPush, refreshSyncedUiSnapshot });

export {
  PM_KEY, PM_SEED, SHORTCUT_META,
  pmItems, shortcuts, getPmItems, setPmItems, getShortcuts, setShortcuts,
  pmLoad, pmSave, loadShortcuts, saveShortcuts, resetShortcuts,
  rerenderComposerBarUI, scheduleClientPrefsPush, flushClientPrefsPush,
  applyRemoteClientPrefs, syncClientPrefsWithServer, insertText, comboFromEvent,
  loadState,
};
