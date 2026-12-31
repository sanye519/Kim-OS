'use strict';

/* ============================================================================
 * dsh-i18n.js — Slim zh-CN / en UI localization (original Chinese restored from DOM)
 * ============================================================================ */

(() => {
  const SUPPORTED_LANGS = Object.freeze([
    { id: 'zh-CN', label: '简体中文', htmlLang: 'zh-CN', dir: 'ltr' },
    { id: 'en', label: 'English', htmlLang: 'en', dir: 'ltr' },
  ]);
  const THOUGHT_LANG_IDS = Object.freeze(['zh-CN', 'en', 'ja', 'ko', 'fr', 'es', 'hi', 'id', 'ar']);
  const SUPPORTED_LANG_IDS = new Set(SUPPORTED_LANGS.map((x) => x.id));

  const EN_DICT = Object.freeze({
    'common.close': 'Close',
    'common.save': 'Save',
    'common.saveFailed': 'Save failed',
    'nav.pinned': 'Pinned',
    'nav.workspaces': 'Workspaces',
    'nav.newSession': 'New session',
    'nav.addWorkspace': 'Open or add a local project',
    'nav.globalSearch': 'Search all sessions (Alt+F)',
    'nav.pinSidebar': 'Pin sidebar temporarily',
    'nav.unpinSidebar': 'Unpin sidebar',
    'nav.dropTitle': 'Drop to attach to composer',
    'nav.dropSub': 'Supports images, documents, code and archives',
    'composer.attach': 'Attach',
    'composer.modeTitle': 'Permissions & execution mode',
    'composer.modeDefault': 'Default',
    'composer.model': 'Model',
    'composer.modelTitle': 'Switch model',
    'composer.send': 'Send',
    'composer.sendEnter': 'Send with Enter',
    'composer.sendCtrlEnter': 'Send with Ctrl+Enter',
    'composer.abort': 'Stop generating',
    'composer.subagents': 'Agents',
    'composer.subagentsTitle': 'View all subagent runs in this session',
    'composer.usage': 'Usage (Shift+W)',
    'composer.heroWs': 'Switch workspace folder',
    'composer.searchChat': 'Search this conversation',
    'composer.searchChatPh': 'Search this conversation…',
    'composer.prevMatch': 'Previous (Shift+Enter)',
    'composer.nextMatch': 'Next (Enter)',
    'composer.closeSearch': 'Close (Esc)',
    'menu.copyAll': 'Copy',
    'menu.paste': 'Paste',
    'menu.insertPrompt': 'Insert prompt',
    'menu.noPrompts': 'No prompt templates yet',
    'menu.sendMode': 'Toggle send mode',
    'menu.favorites': 'Ideas',
    'menu.opacity': 'Adjust transparency',
    'menu.opacityCurrent': 'Current transparency {pct}%',
    'menu.opacityValue': '{pct}% transparent{def}',
    'menu.opacityDefaultTag': ' (default)',
    'menu.mascot': 'Gemini mascot',
    'menu.clearInput': 'Clear composer',
    'menu.clearConfirm': 'Click again to confirm clear',
    'menu.inputEmpty': 'Composer is already empty',
    'menu.switchedSend': 'Switched to {label}',
    'menu.copiedAll': 'Copied all content',
    'menu.copiedRich': 'Copied text with {count} inline image(s) in place',
    'menu.copiedMarkers': 'Copied text with {count} image marker(s)',
    'menu.copyFailed': 'Copy failed',
    'model.title': 'Switch model',
    'model.btwTitle': 'Side question model',
    'model.followMain': 'Follow current chat',
    'model.defaultModel': 'Default model',
    'model.more': 'More models',
    'model.searchPh': 'Search models or providers...',
    'model.clearSearch': 'Clear search',
    'model.empty': 'No matching models',
    'model.providers': 'Model providers',
    'model.all': 'All',
    'model.star': 'Star model',
    'model.unstar': 'Unstar model',
    'mode.exec': 'Execution mode',
    'mode.perm': 'Permissions',
    'modeName.default': 'Ask first',
    'modeName.accept-edits': 'Semi-auto',
    'modeName.auto': 'Full auto',
    'modeName.plan': 'Plan mode',
    'modeName.dont-ask': 'Deny unapproved',
    'modeName.read-only': 'Read-only',
    'modeName.workspace-write': 'Workspace write',
    'modeName.agent': 'Auto review',
    'modeName.agent-full-access': 'Full access',
    'modeDesc.default': 'Ask before editing files or running commands',
    'modeDesc.accept-edits': 'Edit files automatically; still ask before commands',
    'modeDesc.auto': 'Edit files and run commands without asking',
    'modeDesc.plan': 'Draft and confirm a plan before making changes',
    'modeDesc.dont-ask': 'Reject anything not pre-approved',
    'modeDesc.read-only': 'Read files only; edits or network need approval',
    'modeDesc.workspace-write': 'Edit workspace files; ask for outside writes or network',
    'modeDesc.agent': 'Only ask for detected high-risk actions',
    'modeDesc.agent-full-access': 'Edit files and use network without confirmation',
    'pageMenu.newWorkspace': 'New workspace',
    'pageMenu.newDoc': 'New document',
    'pageMenu.newXlsx': 'New Excel sheet',
    'pageMenu.newDocx': 'New Word document',
    'pageMenu.newPptx': 'New PowerPoint deck',
    'pageMenu.openDoc': 'Open existing document…',
    'pageMenu.btw': 'Side ask',
    'pageMenu.newIdea': 'New idea',
    'pageMenu.restart': 'Force restart',
    'pageMenu.openSettings': 'Open settings',
    'settings.title': 'Settings',
    'settings.searchPh': 'Search settings…',
    'settings.searchAria': 'Search settings',
    'settings.group.basic': 'Basics',
    'settings.group.agent': 'Models & agent',
    'settings.group.ext': 'Productivity & extensions',
    'settings.group.dataSys': 'Data & system',
    'settings.tab.general': 'General',
    'settings.tab.account': 'Account',
    'settings.tab.agent': 'Agent',
    'settings.tab.providers': 'Model providers',
    'settings.tab.plugins': 'Plugins',
    'settings.tab.shortcuts': 'Shortcuts',
    'settings.tab.archived': 'Archived',
    'settings.general.appearance': 'Appearance & canvas',
    'settings.general.theme': 'Theme',
    'settings.general.themeLight': 'Light',
    'settings.general.themeDark': 'Dark',
    'settings.general.fontSize': 'Font size',
    'settings.general.fontSmall': 'Small',
    'settings.general.fontMedium': 'Medium',
    'settings.general.fontLarge': 'Large',
    'settings.general.fontXLarge': 'Extra large',
    'settings.general.language': 'Language',
    'settings.general.languageDesc': 'Choose the display language for the workspace',
    'settings.general.leftMascot': 'Top-left mascot',
    'settings.general.composerMascot': 'Composer mascot',
    'settings.general.sidebarAutoHide': 'Auto-hide sidebar',
    'settings.general.floatingComposer': 'Floating composer',
    'settings.general.wheelSwitch': 'Wheel switches sessions',
    'settings.general.wheelSwitchHint': 'Scroll beside the conversation to switch pinned sessions',
    'settings.general.sendKey': 'Send shortcut',
    'settings.general.pasteMention': 'Mention pasted images automatically',
    'settings.general.steerOnSend': 'Insert immediately while running',
    'settings.general.steerHint': 'When off, messages queue until the current task finishes',
    'settings.general.autoTitle': 'Auto-update session title',
    'settings.translate.config': 'Translation',
    'settings.translate.enable': 'Enable offline translation',
    'settings.translate.auto': 'Auto-translate thinking',
    'settings.translate.engine': 'Offline translation engine',
    'settings.translate.targetLang': 'Thinking target language',
    'settings.translate.followUi': 'Follow UI',
    'rightPanel.pin': 'Pin right sidebar',
    'rightPanel.expand': 'Open in center window',
    'rightPanel.resize': 'Drag to resize right sidebar (double-click to reset)',
    'think.receiving': 'Receiving thinking…',
  });

  function normalizeLang(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
    if (!s) return 'zh-CN';
    if (s === 'zh' || s.startsWith('zh-')) return 'zh-CN';
    if (SUPPORTED_LANG_IDS.has(s) || s.split('-')[0] === 'en') return 'en';
    return 'zh-CN';
  }

  function getLang() {
    if (typeof UI !== 'undefined' && UI?.lang) return normalizeLang(UI.lang);
    try { return normalizeLang(JSON.parse(localStorage.getItem('agy.ui.v1') || '{}')?.lang); } catch { return 'zh-CN'; }
  }

  function t(key, fallback, vars) {
    const lang = getLang();
    let text = lang === 'en' ? (EN_DICT[key] ?? fallback ?? key) : (fallback ?? key);
    if (vars && typeof vars === 'object') {
      text = String(text).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
    }
    return String(text);
  }

  function applyStaticI18n(root = document) {
    const lang = getLang();
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    document.documentElement.dir = 'ltr';
    const scope = root && root.querySelectorAll ? root : document;
    const applyAttr = (attr, getCur, setCur) => {
      const nodes = [];
      if (scope.nodeType === 1 && scope.hasAttribute?.(attr)) nodes.push(scope);
      nodes.push(...scope.querySelectorAll(`[${attr}]`));
      const origKey = `i18nOrig_${attr.replace(/-/g, '_')}`;
      for (const node of nodes) {
        const key = node.getAttribute(attr);
        if (!key) continue;
        if (node.dataset[origKey] === undefined) node.dataset[origKey] = getCur(node) || '';
        const orig = node.dataset[origKey];
        setCur(node, lang === 'en' ? (EN_DICT[key] ?? orig) : orig);
      }
    };
    applyAttr('data-i18n', (n) => n.textContent, (n, v) => { n.textContent = v; });
    applyAttr('data-i18n-title', (n) => n.title, (n, v) => { n.title = v; });
    applyAttr('data-i18n-aria', (n) => n.getAttribute('aria-label'), (n, v) => n.setAttribute('aria-label', v));
    applyAttr('data-i18n-placeholder', (n) => n.getAttribute('placeholder'), (n, v) => n.setAttribute('placeholder', v));
  }

  function applyUiLanguage() {
    applyStaticI18n(document);
    if (typeof closeMenu === 'function') closeMenu();
    if (typeof closeComposerContextMenu === 'function') closeComposerContextMenu();
    window.__agyClosePageContextMenu?.(true);
    if (typeof syncShortcutTitles === 'function') syncShortcutTitles();
    if (typeof syncSidePinBtn === 'function') syncSidePinBtn();
    if (typeof paintMode === 'function') paintMode();
    if (typeof paintPickers === 'function') paintPickers();
    if (typeof renderBgAgentsBar === 'function') renderBgAgentsBar();
    if (typeof renderRpTabBar === 'function') renderRpTabBar();
    if (typeof renderSessions === 'function' && typeof lastSessions !== 'undefined') {
      try { renderSessions(lastSessions); } catch { /* ignore */ }
    }
    if (typeof syncRightPanelIcon === 'function') syncRightPanelIcon();
    window.AgyIdeas?.syncBadge?.();
    window.AgyBtw?.syncModelUI?.();
    if (typeof refreshThinkingTranslation === 'function') refreshThinkingTranslation(true);
    if (typeof settingsCtrl !== 'undefined' && settingsCtrl?.refreshIfOpen) {
      try { settingsCtrl.refreshIfOpen(); } catch { /* ignore */ }
    }
  }

  function setLang(nextLang, { persist = true } = {}) {
    const next = normalizeLang(nextLang);
    if (typeof UI !== 'undefined') UI.lang = next;
    if (persist && typeof saveUI === 'function') saveUI({ userAction: true, immediate: true, changedKeys: ['lang'] });
    applyUiLanguage();
    return next;
  }

  window.AgyI18n = Object.freeze({ SUPPORTED_LANGS, THOUGHT_LANG_IDS, normalizeLang, getLang, t, applyStaticI18n, applyUiLanguage, setLang });
  window.t = t;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => applyStaticI18n(document), { once: true });
  else applyStaticI18n(document);
})();
