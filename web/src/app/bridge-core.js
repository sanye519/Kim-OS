'use strict';

/**
 * 核心层跨包全局桥接（Core Global Bridge）：
 * 集中导出引擎基础对象（$ / el / S / UI / DEF / api / toast / 快捷键与偏好），
 * 供延迟加载扩展包（dsh-settings / dsh-ideas / dsh-media-preview / dsh-file-picker 等）
 * 与旧式交互引擎（touch / resizable / layout-drawers / shortcuts-restart）安全复用，
 * 同时由 Vite 在构建期静态校验所有导入符号，消灭运行时漏导出隐患。
 */

import {
  $, el, S, KIND_ICON, STATUS_LABEL,
  getLightboxState, setLightboxState,
  isTouchSoftKeyboardDevice, focusIfDesktop,
  fmtCount, toast, cancelAnimatedClose, animateOutAndHide, animateOutAndRemove,
  threadHost, initElPinBottom, scrollElBottom, scrollBottom, syncComposerStageInset, showThread,
  captureViewportAnchor, preserveScrollAnchor, captureThreadReadingPosition, restoreThreadReadingPosition,
  fmtMsgTime, makeIconBtn, applyTabTitle, setWsName, normalizeTranslateTargetLang, api,
} from '../engine/core.js';

import {
  ACCOUNT_NAME, ACCOUNT_SNAPSHOT_KEY,
  UI, DEF, hiddenComposerScopes,
  readJson, clampSidebarWidth, applySidebarWidth, applyMobileSidebarWidth,
  applySidebarAutoHide, getComposerBarFieldEnabled,
  getComposerBarOrder, setComposerBarOrder,
  getDefaultRightPanelW, getRightPanelMinW, getRightPanelMaxW,
  applyRightWidth, applyMobileRightWidth, getPinnedListHeightBounds, applyPinnedHeight,
  applyFonts, normalizeComposerTransparency, applyComposerTransparency, adjustComposerTransparency,
  loadPrefs, saveUI, saveDEF, syncGeminiTheme, applyTheme, toggleThemeDirect,
  isCurrentComposerHidden, syncComposerHiddenState, toggleComposerHidden,
  applyMascots, applyFloatingComposer, syncShortcutTitles, applyFontScale, applyLanguage,
  accountDisplay, openAccountPlanPage, formatPlanBadgeName, compressAvatarImage, cyclePlanBadge, getPlanBadgeCycleItems,
  renderAvatarEl, restoreAccountSnapshot, paintAccount,
} from '../engine/prefs-layout.js';

import {
  SHORTCUT_META,
  getPmItems, setPmItems, getShortcuts, setShortcuts,
  pmLoad, pmSave, loadShortcuts, saveShortcuts, resetShortcuts,
  rerenderComposerBarUI, syncClientPrefsWithServer, insertText, comboFromEvent, loadState,
} from '../engine/prefs-sync.js';

if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'lightboxState', { get: getLightboxState, set: setLightboxState, configurable: true });
  Object.defineProperty(window, 'pmItems', { get: getPmItems, set: setPmItems, configurable: true });
  Object.defineProperty(window, 'shortcuts', { get: getShortcuts, set: setShortcuts, configurable: true });
  Object.assign(window, {
    $, el, S, KIND_ICON, STATUS_LABEL, ACCOUNT_NAME, UI, DEF,
    isTouchSoftKeyboardDevice, focusIfDesktop,
    hiddenComposerScopes, ACCOUNT_SNAPSHOT_KEY, SHORTCUT_META,
    fmtCount, toast, cancelAnimatedClose, animateOutAndHide, animateOutAndRemove,
    threadHost, initElPinBottom, scrollElBottom, scrollBottom, syncComposerStageInset, showThread,
    captureViewportAnchor, preserveScrollAnchor, captureThreadReadingPosition, restoreThreadReadingPosition,
    fmtMsgTime, makeIconBtn, applyTabTitle, setWsName, readJson,
    clampSidebarWidth, applySidebarWidth, applyMobileSidebarWidth, applySidebarAutoHide,
    getComposerBarFieldEnabled, getComposerBarOrder, setComposerBarOrder,
    getDefaultRightPanelW, getRightPanelMinW, getRightPanelMaxW,
    applyRightWidth, applyMobileRightWidth, getPinnedListHeightBounds, applyPinnedHeight,
    applyFonts, normalizeComposerTransparency, applyComposerTransparency, adjustComposerTransparency,
    loadPrefs, saveUI, saveDEF, syncGeminiTheme, applyTheme, toggleThemeDirect,
    isCurrentComposerHidden, syncComposerHiddenState, toggleComposerHidden,
    applyMascots, applyFloatingComposer, syncShortcutTitles, applyFontScale, applyLanguage,
    accountDisplay, openAccountPlanPage, formatPlanBadgeName, compressAvatarImage, cyclePlanBadge, getPlanBadgeCycleItems,
    renderAvatarEl, restoreAccountSnapshot, paintAccount,
    normalizeTranslateTargetLang, api, loadState,
    pmLoad, pmSave, loadShortcuts, saveShortcuts, resetShortcuts,
    syncClientPrefsWithServer, insertText, comboFromEvent, rerenderComposerBarUI,
  });
}
