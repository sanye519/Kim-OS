(() => {
  'use strict';
  if (window === window.top || window.location.origin !== 'https://gemini.google.com') return;

  const S = globalThis.__agyEmbedShared;
  if (!S) return;
  const {
    sleep: gSleep,
    normTxt: gNorm,
    matchesAny,
    callMainWorldBridge,
    postToTrustedParent,
    isEditableTarget,
    syncedShortcuts,
    eventMatchesCombo,
    queryAllDeep: gQueryAllDeep,
    isElVisible: gIsVisible,
    isElDisabled: gIsDisabled,
    getCleanText: gCleanText,
    isElSelected,
    collectVisibleOverlayPanes,
    dispatchSyntheticClick,
    createTrustedBridgeHelpers,
    createEmbedUrlWatcher,
    bindEmbedMessageRouter,
    bindEmbedShortcutForwarder,
  } = S;

  let geminiTheme = 'light';
  let geminiBridgeActiveCount = 0;
  let tidyTimer = 0;
  let geminiUrlWatcher = null;

  function reportGeminiUrl(force) {
    geminiUrlWatcher.report(force);
  }
  const gemActiveJobCancels = new Map();
  const gemPendingClickStageAcks = new Map();
  const gIsSelected = (el) => isElSelected(el, { checkIcon: true });

  function gClickSynthetic(el) {
    return dispatchSyntheticClick(el, { composed: true, checkConnected: true });
  }

  function tidyGeminiPage() {

    if (geminiBridgeActiveCount > 0) return;
    const topActions = /^(下载应用|下载应用程序|Download app|Get the app|升级|Upgrade|关于 Gemini|About Gemini|订阅|Subscriptions|企业版|Enterprise)(?:\s|$)/i;
    const optionalTools = /^(库|已安排|自定义|更多|笔记本|新建笔记本|\+\s*新建笔记本|Library|Scheduled(?:\s+actions)?|Custom|More|Notebooks?|New notebook|\+\s*New notebook|Gem|Gems|Gem 管理器|Gem manager|故事与图片|Storybook|图片|我的内容|My Stuff|图库|Images?|生成图片|Create image|视频|制作视频|Create video|音乐|Create music|Canvas|画布|Deep Research|深入学习|Guided Learning)$/i;
    const sidebarSectionLabels = /^(笔记本|Notebooks?|Gems?|自定义)$/i;
    const loginTextRe = /^(登录|Sign in|Log in)$/i;
    const actionHrefRe = /(?:^|\/)(?:download|about|subscriptions|enterprise|mystuff|library|scheduled|actions|images|gems|notebooks?)(?:\/|$|[?#])|(?:one|workspace)\.google\.com/i;
    const sidebarSelector = 'bard-sidenav, side-navigation, .side-navigation, .sidenav-with-history-container, [data-test-id*="sidenav"], [role="navigation"]';
    const hideEl = (el) => {
      if (!el || el.dataset?.agyHidden === '1') return;
      el.dataset.agyHidden = '1';
      el.style.setProperty('display', 'none', 'important');
    };
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

    for (const entry of document.querySelectorAll('a, button, [role="button"], [role="menuitem"], [role="link"], [role="listitem"]')) {
      const text = norm(entry.textContent);
      const aria = norm(entry.getAttribute('aria-label'));
      const href = entry.getAttribute('href') || '';
      const inSidebar = Boolean(entry.closest(sidebarSelector));
      const isDownload = /^(下载应用|下载应用程序|Download app|Get the app)/i.test(text)
        || /^(下载应用|下载应用程序|Download app|Get the app)/i.test(aria)
        || entry.href === 'https://gemini.google.com/download';
      const matchesTool = optionalTools.test(text) || optionalTools.test(aria);
      // Items like "更多" / "自定义" only belong to sidebar chrome; avoid touching in-chat controls.
      const isSidebarExtra = inSidebar && matchesTool;
      const isGlobalTool = !/^(更多|More|自定义|Custom)$/i.test(text || aria) && matchesTool;
      const isTopOrTool = topActions.test(text) || topActions.test(aria)
        || isSidebarExtra
        || isGlobalTool
        || (href && actionHrefRe.test(href));
      let isTopRightLogin = false;
      if (!isTopOrTool && (loginTextRe.test(text) || loginTextRe.test(aria))) {
        const inTopHeader = Boolean(entry.closest('header, [role="banner"], .boqOnegoogleliteOgbOneGoogleBar, .top-bar, .header-buttons'));
        const rect = entry.getBoundingClientRect();
        const inTopRightCorner = rect.width > 0 && rect.top >= 0 && rect.top < 110 && rect.left > window.innerWidth * 0.45;
        if (inTopHeader || inTopRightCorner) isTopRightLogin = true;
      }
      if (isDownload || isTopOrTool || isTopRightLogin) {
        const itemWrap = entry.closest('side-nav-action-button, bard-sidenav-item, mat-list-item, [role="listitem"]');
        if (itemWrap && (matchesTool || isSidebarExtra)) hideEl(itemWrap);
        else hideEl(entry);
      }
    }

    // Hide left-sidebar section labels/blocks such as "笔记本" without touching "发起新对话" or "全部" chat history.
    for (const navRoot of document.querySelectorAll(sidebarSelector)) {
      for (const labelNode of navRoot.querySelectorAll('h1, h2, h3, h4, p, div, span')) {
        if (labelNode.querySelector('a, button, input, textarea')) continue;
        if (labelNode.children.length > 1) continue;
        const t = norm(labelNode.textContent);
        if (!sidebarSectionLabels.test(t)) continue;
        hideEl(labelNode);
        const sectionBox = labelNode.closest('notebooks-section, notebook-list, [class*="notebook"], [data-test-id*="notebook"]');
        if (sectionBox && !sectionBox.querySelector('a[href*="/app/"]')) hideEl(sectionBox);
      }
    }

    // Hide zero-state suggested prompt chips below the "对话 | 任务" mode pills while keeping the mode pills intact.
    for (const sug of document.querySelectorAll('zero-state-prompts, intent-chips, suggested-prompts, suggestion-chips, prompt-suggestions, [data-test-id*="zero-state-prompt"], [data-test-id*="suggestion-chip"], [class*="zero-state-prompt"], [class*="suggestion-chip"], [class*="intent-chip"]')) {
      if (!sug.closest('input-area-v2, bard-sidenav, header')) hideEl(sug);
    }
    const hasConversationTurns = Boolean(document.querySelector('user-query, model-response, .conversation-container user-query-content'));
    const inputArea = document.querySelector('input-area-v2, .input-area-container, [data-test-id="input-area"]');
    if (!hasConversationTurns && inputArea) {
      const inputRect = inputArea.getBoundingClientRect();
      if (inputRect.height > 0) {
        const mainRoot = document.querySelector('modular-zero-state, zero-state, main, .chat-window') || document.body;
        let modeBarBottom = inputRect.bottom + 36;
        for (const el of mainRoot.querySelectorAll('button, [role="button"], [role="tab"], [role="radio"]')) {
          const t = norm(el.textContent);
          if (/^(对话|任务|Chat|Tasks?|Agent)$/i.test(t)) {
            const r = el.getBoundingClientRect();
            if (r.height > 0 && r.top >= inputRect.bottom - 8) {
              modeBarBottom = Math.max(modeBarBottom, r.bottom + 4);
            }
          }
        }
        for (const btn of mainRoot.querySelectorAll('button, a, [role="button"], [role="listitem"]')) {
          if (btn.closest('input-area-v2, bard-sidenav, header, footer, [role="menu"], [role="listbox"], [role="dialog"]')) continue;
          const t = norm(btn.textContent);
          if (!t || t.length < 4 || t.length > 120) continue;
          if (/^(对话|任务|Chat|Tasks?|Agent|问问 Gemini|Ask Gemini|发起新对话|New chat)$/i.test(t)) continue;
          if (btn.querySelector('textarea, [contenteditable="true"]')) continue;
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          if (r.top >= modeBarBottom && r.bottom <= window.innerHeight - 28) {
            hideEl(btn);
            const listWrap = btn.parentElement;
            if (listWrap && listWrap !== mainRoot && !listWrap.querySelector('input-area-v2, textarea, [contenteditable="true"]')) {
              const allBtns = Array.from(listWrap.querySelectorAll('button, a, [role="button"]'));
              if (allBtns.length > 0 && allBtns.every((x) => x.dataset?.agyHidden === '1')) hideEl(listWrap);
            }
          }
        }
      }
    }

    for (const node of document.querySelectorAll('p, div, span, footer')) {
      const text = norm(node.textContent);
      if (!text || text.length > 260) continue;
      if (node.querySelector('textarea, [contenteditable="true"], main, bard-sidenav')) continue;
      const isDisclaimer = matchesAny(text, [
        /Gemini\s*(?:是一款\s*AI\s*工具|的回复|的回答|can make mistakes)/i,
        /回答未必正确无误|回复未必准确无误/i,
      ]) && (/Google\s*条款|隐私权政策|Google\s*Terms|Privacy\s*Policy/i.test(text) || node.children.length === 0);
      if (isDisclaimer) hideEl(node);
    }
    applyGeminiTheme();
  }

  function applyGeminiTheme() {

    const dark = geminiTheme === 'dark';
    document.documentElement.dataset.agyTheme = dark ? 'dark' : 'light';
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    if (document.body) {
      document.body.classList.toggle('dark-theme', dark);
      document.body.classList.toggle('light-theme', !dark);
    }
  }


  function gHoverSynthetic(el) {
    if (!el || !el.isConnected) return false;
    try {
      const r = el.getBoundingClientRect();
      const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      el.dispatchEvent(new PointerEvent('pointerover', opts));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...opts, bubbles: false }));
      el.dispatchEvent(new MouseEvent('mouseover', opts));
      el.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false }));
      el.dispatchEvent(new MouseEvent('mousemove', opts));
      return true;
    } catch {
      return false;
    }
  }

  const gCallMainWorld = (cmd, extra = {}) => callMainWorldBridge('gmw', 'agyGeminiMainReq', 'agyGeminiMainRes', 'agy-gemini-main-req', cmd, extra);
  const gTrusted = createTrustedBridgeHelpers({
    source: 'agy-gemini-embed',
    actionType: 'agy-gemini-trusted-action',
    prefix: 'gcs',
    pendingAcks: gemPendingClickStageAcks,
    settleMs: 120,
    typeXRatio: 0.3,
  });
  const gTrustedClick = gTrusted.click;
  const gTrustedHover = gTrusted.hover;
  const gTrustedType = gTrusted.type;
  const gTrustedEnter = gTrusted.enter;
  const gTrustedEscape = gTrusted.escape;
  const gClickWithFallback = (el, checkChanged, waitMs = 360) => gTrusted.clickWithFallback(el, gClickSynthetic, checkChanged, waitMs, 120);
  const gGetVisibleOverlays = () => collectVisibleOverlayPanes('.cdk-overlay-pane, [role="menu"], [role="listbox"], .mat-mdc-menu-panel, .mat-mdc-select-panel, mat-bottom-sheet-container');

  async function gCloseOverlays() {
    if (!gGetVisibleOverlays().length) return;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await gSleep(180);
    if (!gGetVisibleOverlays().length) return;
    await gTrustedEscape();
    await gSleep(240);
  }

  const postGeminiProgress = (jobId, stage, detail = '', extra = {}) => postToTrustedParent({
    source: 'agy-gemini-embed', action: 'bridge-progress', jobId, stage, detail, conversationUrl: window.location.href, ...extra,
  });
  const postGeminiResult = (jobId, result) => postToTrustedParent({
    source: 'agy-gemini-embed', action: 'bridge-result', jobId, result: { conversationUrl: window.location.href, ...result },
  });

  function gFindEditor() {
    const preferred = [
      'input-area-v2 rich-textarea .ql-editor[contenteditable="true"]',
      'input-area-v2 [contenteditable="true"][role="textbox"]',
      'rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      '[data-test-id="input-area"] [contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      'textarea',
    ];
    for (const sel of preferred) {
      const hit = gQueryAllDeep(sel).find((el) => {
        if (!gIsVisible(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 80 && r.height > 16;
      });
      if (hit) return hit;
    }
    return null;
  }

  function gReadEditorText(editor) {
    if (!editor) return '';
    const tag = String(editor.tagName || '').toLowerCase();
    return gNorm(tag === 'textarea' || tag === 'input' ? (editor.value || '') : (editor.textContent || ''));
  }

  function gFindSendButton(editor) {
    const isSend = (b) => {
      if (!gIsVisible(b)) return false;
      const aria = gNorm(b.getAttribute?.('aria-label') || '');
      const testId = gNorm(b.getAttribute?.('data-test-id') || '');
      const cls = String(b.className || '');
      const txt = gNorm(b.textContent || '');
      if (/(?:停止|Stop)/i.test(aria) || /stop/i.test(testId)) return false;
      if (/(?:发送|提交|Send\s*message|Send\s*prompt|^Send$|Submit)/i.test(aria)) return true;
      if (/send-button/i.test(testId) || /\bsend-button\b/i.test(cls)) return true;
      for (const ico of b.querySelectorAll?.('mat-icon, .google-symbols, .material-symbols-outlined') || []) {
        const it = gNorm(ico.textContent || ico.getAttribute?.('fonticon') || '').toLowerCase();
        if (it === 'send' || it === 'arrow_upward') return true;
      }
      return /^send$/i.test(txt);
    };
    const composer = editor?.closest?.('input-area-v2, .input-area-container, [data-test-id="input-area"], form');
    if (composer) {
      const local = [...composer.querySelectorAll('button, [role="button"]')].find(isSend);
      if (local) return local;
    }
    return gQueryAllDeep('button, [role="button"]').find(isSend) || null;
  }

  function gFindStopButton() {
    const isStop = (b) => {
      if (!gIsVisible(b) || gIsDisabled(b)) return false;
      const aria = gNorm(b.getAttribute?.('aria-label') || '');
      const testId = gNorm(b.getAttribute?.('data-test-id') || '');
      const cls = String(b.className || '');
      if (/(?:停止回答|停止生成|停止响应|停止|Stop\s*responding|Stop\s*generating|Stop\s*response|^Stop$)/i.test(aria)) return true;
      if (/stop-button/i.test(testId) || /\bstop-button\b|\bstop-icon\b/i.test(cls)) return true;
      if (b.closest?.('input-area-v2, .input-area-container, [data-test-id="input-area"]')) {
        for (const ico of b.querySelectorAll?.('mat-icon, .google-symbols, .material-symbols-outlined') || []) {
          const it = gNorm(ico.textContent || ico.getAttribute?.('fonticon') || '').toLowerCase();
          if (it === 'stop' || it === 'stop_circle') return true;
        }
      }
      return false;
    };
    return gQueryAllDeep('button, [role="button"]').find(isStop) || null;
  }

  function gFindNewChatButton() {
    const explicit = [
      '[data-test-id="new-chat-button"] button',
      'button[data-test-id="new-chat-button"]',
      'a[data-test-id="new-chat-button"]',
      '[data-test-id="expanded-button"] a[href="/app"]',
      'side-nav-action-button a[href="/app"]',
    ];
    for (const sel of explicit) {
      const hit = gQueryAllDeep(sel).find((el) => gIsVisible(el) && !gIsDisabled(el));
      if (hit) return hit;
    }
    return gQueryAllDeep('a, button, [role="button"]').find((el) => {
      if (!gIsVisible(el) || gIsDisabled(el)) return false;
      const aria = gNorm(el.getAttribute?.('aria-label') || '');
      const txt = gCleanText(el);
      const href = String(el.getAttribute?.('href') || '');
      if (/^(?:发起新对话|新对话|新建对话|New\s*chat)$/i.test(txt)) return true;
      if (/^(?:发起新对话|新对话|新建对话|New\s*chat)$/i.test(aria)) return true;
      if ((href === '/app' || href === 'https://gemini.google.com/app') && /(?:新对话|New\s*chat)/i.test(`${txt} ${aria}`)) return true;
      return false;
    }) || null;
  }

  function gFindModePills() {
    const seen = new Set();
    const out = [];
    const selector = 'button, [role="button"], [role="tab"], [role="radio"]';
    for (const el of gQueryAllDeep(selector)) {
      if (seen.has(el) || !gIsVisible(el) || gIsDisabled(el)) continue;
      if (el.closest?.('bard-sidenav, side-navigation, .side-navigation, [role="navigation"], header, footer')) continue;
      seen.add(el);
      const txt = gCleanText(el);
      const aria = gNorm(el.getAttribute?.('aria-label') || '');
      const label = txt || aria;
      if (!label || label.length > 24) continue;
      let kind = '';
      if (/^(?:对话|聊天|Chat)$/i.test(label)) kind = 'chat';
      else if (/^(?:任务|Tasks?)$/i.test(label)) kind = 'task';
      else if (/^(?:Agent|智能体)$/i.test(label)) kind = 'agent';
      if (!kind) continue;
      out.push({
        el,
        kind,
        text: label,
        selected: gIsSelected(el),
      });
    }
    return out;
  }

  function gFindModelTrigger() {
    const explicitSelectors = [
      'bard-mode-switcher button',
      '[data-test-id="bard-mode-menu-button"]',
      'button[data-test-id*="bard-mode"]',
      'button[data-test-id*="model-picker"]',
      'button[data-test-id*="model-switcher"]',
      '[data-test-id*="mode-switcher"] button',
      '.input-area-switch-label',
    ];
    for (const sel of explicitSelectors) {
      const hit = gQueryAllDeep(sel).find((el) => {
        const btn = el.closest?.('button, [role="button"]') || el;
        return gIsVisible(btn) && !gIsDisabled(btn);
      });
      if (hit) return hit.closest?.('button, [role="button"]') || hit;
    }

    const excludeRe = /(?:发送|停止|麦克风|语音|上传|添加|附件|新对话|工具|菜单|设置|登录|升级|账号|头像|Send|Stop|Microphone|Voice|Upload|Attach|Add|New\s*chat|Tools?|Menu|Settings?|Sign\s*in|Upgrade|Account|Share|More|更多|对话|任务|Chat|Tasks?|Agent)/i;
    const modelKeywordRe = /(?:快速|思考|深度思考|自动|Fast|Thinking|Deep\s*Think|Auto\b|Helium\b|Hydrogen\b|Neon\b|Carbon\b|Pro\b|Flash\b|Ultra\b|Gemini\s*\d|2\.5|3\.0|3\.1|4\.0|模型|Model|切换模型|Switch\s*model)/i;

    const scopes = [
      ...gQueryAllDeep('input-area-v2, .input-area-container, [data-test-id="input-area"]'),
      ...gQueryAllDeep('header, .top-bar, bard-mode-switcher'),
    ];
    const checked = new Set();
    for (const scope of scopes) {
      for (const btn of scope.querySelectorAll('button, [role="button"]')) {
        if (checked.has(btn) || !gIsVisible(btn) || gIsDisabled(btn)) continue;
        checked.add(btn);
        const clean = gCleanText(btn);
        const aria = gNorm(btn.getAttribute?.('aria-label') || '');
        const combined = `${clean} ${aria}`.trim();
        if (!combined || combined.length > 64) continue;
        if (excludeRe.test(clean) && !modelKeywordRe.test(combined)) continue;
        if (modelKeywordRe.test(combined)) return btn;
        const hasPopup = btn.getAttribute?.('aria-haspopup');
        if ((hasPopup === 'menu' || hasPopup === 'listbox' || hasPopup === 'true') && clean.length >= 2 && clean.length <= 28 && !excludeRe.test(clean)) {
          return btn;
        }
      }
    }
    return null;
  }

  async function gWaitForControls({
    needEditor = false,
    needModePills = false,
    needModelTrigger = false,
    timeoutMs = 5000,
    checkCancel = null,
  } = {}) {
    const until = Date.now() + Math.max(400, timeoutMs);
    while (Date.now() < until) {
      if (typeof checkCancel === 'function') checkCancel();
      const hasEd = !needEditor || Boolean(gFindEditor());
      const hasPills = !needModePills || gFindModePills().length > 0;
      const hasTrig = !needModelTrigger || Boolean(gFindModelTrigger());
      if (hasEd && hasPills && hasTrig) return true;
      await gSleep(250);
    }
    return (
      (!needEditor || Boolean(gFindEditor()))
      && (!needModePills || gFindModePills().length > 0)
      && (!needModelTrigger || Boolean(gFindModelTrigger()))
    );
  }

  const THINKING_MENU_RE = /^(?:思考等级|思考级别|思考档位|思考深度|Thinking\s*level|Thinking\s*budget|Reasoning\s*effort|Thinking\s*effort)(?:\s|$|:|：)/i;

  function gCollectPaneMenuItems(panes) {
    const out = [];
    const seen = new Set();
    const skipRe = /^(?:升级|Upgrade|了解更多|Learn\s*more|管理订阅|Manage|关闭|Close)$/i;
    for (const pane of panes) {
      const items = gQueryAllDeep('[role="menuitem"], [role="menuitemradio"], [role="option"], [role="radio"], button, [role="button"]', pane);
      for (const el of items) {
        if (seen.has(el) || !gIsVisible(el)) continue;
        if (el.querySelector?.('[role="menuitem"], [role="menuitemradio"], [role="option"], [role="radio"]')) continue;
        seen.add(el);
        const fullText = gCleanText(el);
        if (!fullText || fullText.length > 220 || skipRe.test(fullText)) continue;
        const titleNode = el.querySelector?.('.mode-title, .title, .title-and-description > :first-child, [class*="title"], h1, h2, h3, h4, strong');
        let title = titleNode ? gCleanText(titleNode) : '';
        if (!title) {
          const rawLines = String(el.innerText || el.textContent || '')
            .split(/\r?\n/)
            .map((l) => gNorm(l))
            .filter((l) => l && !/^(?:check|check_circle|done|lock|auto_awesome|bolt|spark|chevron_right|arrow_right|keyboard_arrow_right)$/i.test(l));
          title = rawLines[0] || fullText;
        }
        const description = fullText.startsWith(title)
          ? gNorm(fullText.slice(title.length))
          : '';
        out.push({
          el,
          pane,
          title,
          description,
          fullText,
          selected: gIsSelected(el),
          disabled: gIsDisabled(el),
        });
      }
    }
    return out;
  }

  function gCollectModelMenu() {
    const all = gCollectPaneMenuItems(gGetVisibleOverlays());
    const models = [];
    let thinkingTrigger = null;
    for (const item of all) {
      if (THINKING_MENU_RE.test(item.title) || THINKING_MENU_RE.test(item.fullText)) {
        if (!thinkingTrigger) thinkingTrigger = item;
        continue;
      }
      models.push(item);
    }
    return { models, thinkingTrigger, all };
  }

  function gScoreModelMatch(opt, rawQuery) {
    const q = gNorm(rawQuery).toLowerCase();
    if (!q) return 0;
    const title = gNorm(opt.title || '').toLowerCase();
    const desc = gNorm(opt.description || '').toLowerCase();
    const full = gNorm(`${opt.title || ''} ${opt.description || ''} ${opt.fullText || ''}`).toLowerCase();
    if (!full) return 0;
    if (title === q || desc === q || full === q) return 125;

    // Version token consistency (e.g. 2.5 vs 3 vs 3.1 vs 4)
    const qVers = q.match(/\b\d+(?:\.\d+)?\b/g) || [];
    const fVers = full.match(/\b\d+(?:\.\d+)?\b/g) || [];
    let score = 0;
    if (qVers.length) {
      const allVerMatched = qVers.every((v) => fVers.includes(v));
      if (allVerMatched) score += 28;
      else if (fVers.length) score -= 35;
    }

    if (title.includes(q) || desc.includes(q)) score += 92;
    else if (full.includes(q)) score += 74;

    // Bilingual alias groups (including Gemini 4 Helium / Hydrogen / Neon / Carbon & Auto)
    const aliasGroups = [
      ['auto', '自动', '智能切换'],
      ['helium', 'hydrogen', '日常帮助', 'fast', 'flash', '快速', '极速', '轻量', 'quick'],
      ['neon', '更深入的分析', 'thinking', 'think', '思考', '推理', 'reasoning'],
      ['carbon', '代码和复杂工作', 'deep think', 'deep-think', 'pro', '专业', '专业版'],
      ['ultra', '旗舰'],
    ];
    for (const group of aliasGroups) {
      const qHas = group.some((kw) => q.includes(kw));
      if (!qHas) continue;
      const tHas = group.some((kw) => title.includes(kw) || desc.includes(kw));
      const fHas = group.some((kw) => full.includes(kw));
      if (tHas) score += 55;
      else if (fHas) score += 38;
    }

    // Token overlap
    const qTokens = q.split(/[\s/_-]+/).filter((t) => t.length >= 2 && t !== 'gemini');
    if (qTokens.length) {
      const hitCount = qTokens.filter((t) => full.includes(t)).length;
      score += Math.round((hitCount / qTokens.length) * 30);
    }

    return score;
  }

  const THINKING_TIER_GROUPS = [
    { key: 'auto', rank: -1, re: /(?:^|\b)(?:auto|automatic|default)(?:\b|$)|^(?:自动|默认)$|自动选择|默认档/i },
    { key: 'off', rank: 0, re: /(?:^|\b)(?:off|none|disabled|no\s*thinking)(?:\b|$)|^(?:关闭|无|不思考)$|关闭思考|不开启/i },
    { key: 'minimal', rank: 1, re: /(?:^|\b)(?:minimal|min|lowest)(?:\b|$)|^(?:最低|极低|极简)$|最低档|极低/i },
    { key: 'low', rank: 2, re: /(?:^|\b)(?:low|light|fast|quick|brief)(?:\b|$)|^(?:低|低档|轻度|较快|简短)$|低档|快速、高效|轻度思考/i },
    { key: 'medium', rank: 3, re: /(?:^|\b)(?:medium|mid|standard|balanced|moderate|normal)(?:\b|$)|^(?:中|中等|中档|标准|平衡|均衡)$|中等|中档|深度适中|均衡|标准/i },
    { key: 'high', rank: 4, re: /(?:^|\b)(?:high|deep|strong|extended)(?:\b|$)|^(?:高|高档|深度|较深)$|高档|超级详尽|极度详尽|深度思考|较深/i },
    { key: 'xhigh', rank: 5, re: /(?:^|\b)(?:xhigh|extra\s*high|very\s*high|ultra)(?:\b|$)|^(?:超高|极高)$|超高|极高/i },
    { key: 'max', rank: 6, re: /(?:^|\b)(?:max|maximum|highest|full)(?:\b|$)|^(?:最高|最大|极限|满档|最深)$|最高|最大|极限|满档|最深/i },
  ];

  function gClassifyThinkingLabel(raw) {
    const s = gNorm(raw);
    if (!s) return { key: '', rank: -99 };
    // Check from most specific (max/xhigh/minimal/off/auto) down so "最高" matches max before "高"
    // and check "medium" before "high" so "深度适中" never gets misclassified as "high"
    for (const k of ['max', 'xhigh', 'minimal', 'off', 'auto', 'medium', 'low', 'high']) {
      const grp = THINKING_TIER_GROUPS.find((g) => g.key === k);
      if (grp && grp.re.test(s)) return { key: grp.key, rank: grp.rank };
    }
    return { key: '', rank: -99 };
  }

  function gPickThinkingOption(options, rawWant) {
    const want = gNorm(rawWant);
    if (!want || !options.length) return { best: null, resolvedNote: '' };
    const wantLow = want.toLowerCase();

    // 1) Exact title or fullText match
    const exact = options.find((o) => o.title.toLowerCase() === wantLow || o.fullText.toLowerCase() === wantLow);
    if (exact) return { best: exact, resolvedNote: `exact=${exact.title}` };

    // 2) Semantic tier match (classify option title first so descriptions like "深度适中" never override title "中")
    const wantTier = gClassifyThinkingLabel(want);
    const annotated = options.map((o, idx) => {
      const titleTier = gClassifyThinkingLabel(o.title);
      const tier = titleTier.key ? titleTier : gClassifyThinkingLabel(o.description || o.fullText);
      return { opt: o, idx, tier };
    });

    if (wantTier.key) {
      const directTier = annotated.find((a) => a.tier.key === wantTier.key && !a.opt.disabled);
      if (directTier) return { best: directTier.opt, resolvedNote: `tier=${directTier.opt.title}` };

      // If user asked for max/xhigh (highest), gracefully select highest enabled non-auto tier available
      if (wantTier.key === 'max' || wantTier.key === 'xhigh') {
        const ranked = annotated
          .filter((a) => !a.opt.disabled && a.tier.key !== 'auto' && a.tier.rank >= 0)
          .sort((a, b) => b.tier.rank - a.tier.rank);
        if (ranked.length) {
          return { best: ranked[0].opt, resolvedNote: `highestTier=${ranked[0].opt.title}` };
        }
        const nonAutoEnabled = annotated.filter((a) => !a.opt.disabled && a.tier.key !== 'auto');
        if (nonAutoEnabled.length) {
          const last = nonAutoEnabled[nonAutoEnabled.length - 1];
          return { best: last.opt, resolvedNote: `lastEnabled=${last.opt.title}` };
        }
      }

      // If user asked for minimal (lowest), pick lowest enabled non-auto/non-off tier
      if (wantTier.key === 'minimal') {
        const ranked = annotated
          .filter((a) => !a.opt.disabled && a.tier.rank > 0)
          .sort((a, b) => a.tier.rank - b.tier.rank);
        if (ranked.length) {
          return { best: ranked[0].opt, resolvedNote: `lowestTier=${ranked[0].opt.title}` };
        }
      }
    }

    // 3) Fallback substring match on title/description
    const sub = options.find((o) => o.title.toLowerCase().includes(wantLow) || o.fullText.toLowerCase().includes(wantLow));
    if (sub) return { best: sub, resolvedNote: `sub=${sub.title}` };

    return { best: null, resolvedNote: '' };
  }

  async function gOpenThinkingSubmenu(thinkingTrigger, notes = []) {
    if (!thinkingTrigger?.el || !thinkingTrigger.el.isConnected) {
      return { ok: false, options: [], error: '未找到「思考等级」菜单项' };
    }
    const beforePanes = new Set(gGetVisibleOverlays());
    const beforeKeys = new Set(gCollectPaneMenuItems([...beforePanes]).map((x) => `${x.title}|${x.description}`));

    const readSubmenuOptions = () => {
      const curPanes = gGetVisibleOverlays();
      const freshPanes = curPanes.filter((p) => !beforePanes.has(p));
      if (freshPanes.length) {
        const freshItems = gCollectPaneMenuItems(freshPanes)
          .filter((x) => !THINKING_MENU_RE.test(x.title));
        if (freshItems.length) return freshItems;
      }
      // Fallback: drill-down submenu replaced items inside the same overlay pane
      const curItems = gCollectPaneMenuItems(curPanes)
        .filter((x) => !THINKING_MENU_RE.test(x.title) && !beforeKeys.has(`${x.title}|${x.description}`));
      if (curItems.length >= 2) return curItems;
      return [];
    };

    // 1) Synthetic hover + single click
    gHoverSynthetic(thinkingTrigger.el);
    await gSleep(220);
    let opts = readSubmenuOptions();
    if (opts.length) {
      notes.push('thinkingMenuOpen=hover');
      return { ok: true, options: opts };
    }

    gClickSynthetic(thinkingTrigger.el);
    await gSleep(300);
    opts = readSubmenuOptions();
    if (opts.length) {
      notes.push('thinkingMenuOpen=syntheticClick');
      return { ok: true, options: opts };
    }

    // 2) Trusted CDP hover
    await gTrustedHover(thinkingTrigger.el);
    await gSleep(240);
    opts = readSubmenuOptions();
    if (opts.length) {
      notes.push('thinkingMenuOpen=trustedHover');
      return { ok: true, options: opts };
    }

    // 3) Trusted CDP click
    await gTrustedClick(thinkingTrigger.el);
    await gSleep(320);
    opts = readSubmenuOptions();
    if (opts.length) {
      notes.push('thinkingMenuOpen=trustedClick');
      return { ok: true, options: opts };
    }

    notes.push('thinkingMenuOpen=failed');
    return { ok: false, options: [], error: '未能展开「思考等级」子菜单' };
  }

  function gGetResponseNodes() {
    const primary = gQueryAllDeep('model-response');
    if (primary.length) return primary;
    const fallback = gQueryAllDeep('[data-test-id*="model-response"], .model-response-text, message-content');
    return fallback.filter((el) => !fallback.some((other) => other !== el && other.contains(el)));
  }

  function gExtractMarkdown(rootEl) {
    if (!rootEl) return '';
    const skipSelector = 'button, mat-icon, .google-symbols, .material-symbols-outlined, .material-icons, .response-footer, .action-buttons, message-actions, feedback-buttons, model-thoughts, .thought-container, [data-test-id*="thought"], .code-block-decoration, .buttons-container, [aria-hidden="true"], .cdk-visually-hidden, .visually-hidden, .sr-only';
    const contentRoot = rootEl.querySelector?.('message-content .markdown, message-content, .markdown-main-panel, .model-response-text, .response-content') || rootEl;

    const walk = (node) => {
      if (!node) return '';
      if (node.nodeType === Node.TEXT_NODE) {
        return node.nodeValue || '';
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      const el = node;
      if (el.matches?.(skipSelector)) return '';
      try {
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') return '';
      } catch { /* ignore */ }

      const tag = String(el.tagName || '').toLowerCase();
      if (tag === 'br') return '\n';
      if (tag === 'hr') return '\n---\n';
      if (tag === 'pre') {
        const codeEl = el.querySelector('code') || el;
        const langMatch = String(codeEl.className || '').match(/(?:language-|lang-)([a-z0-9_+#.-]+)/i);
        const lang = langMatch ? langMatch[1] : '';
        const rawCode = String(codeEl.textContent || '').replace(/\n+$/, '');
        return `\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`;
      }
      if (tag === 'code') {
        const txt = String(el.textContent || '');
        return txt.includes('`') ? `\`\` ${txt} \`\`` : `\`${txt}\``;
      }
      if (tag === 'a') {
        const inner = [...el.childNodes].map(walk).join('').trim();
        const href = String(el.getAttribute('href') || '').trim();
        if (!inner) return '';
        if (href && /^https?:\/\//i.test(href) && inner !== href) return `[${inner}](${href})`;
        return inner;
      }
      if (tag === 'strong' || tag === 'b') {
        const inner = [...el.childNodes].map(walk).join('').trim();
        return inner ? `**${inner}**` : '';
      }
      if (tag === 'em' || tag === 'i') {
        const inner = [...el.childNodes].map(walk).join('').trim();
        return inner ? `*${inner}*` : '';
      }
      if (/^h[1-6]$/.test(tag)) {
        const lvl = Number(tag[1]) || 2;
        const inner = [...el.childNodes].map(walk).join('').trim();
        return inner ? `\n${'#'.repeat(lvl)} ${inner}\n\n` : '';
      }
      if (tag === 'li') {
        const parentTag = String(el.parentElement?.tagName || '').toLowerCase();
        const inner = [...el.childNodes].map(walk).join('').trim().replace(/\n+/g, '\n  ');
        if (!inner) return '';
        if (parentTag === 'ol') {
          const idx = [...(el.parentElement?.children || [])].indexOf(el) + 1;
          return `${idx}. ${inner}\n`;
        }
        return `- ${inner}\n`;
      }
      if (tag === 'ul' || tag === 'ol') {
        const inner = [...el.childNodes].map(walk).join('');
        return inner ? `\n${inner}\n` : '';
      }
      if (tag === 'blockquote') {
        const inner = [...el.childNodes].map(walk).join('').trim();
        if (!inner) return '';
        return `\n${inner.split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
      }
      if (tag === 'table') {
        const rows = [...el.querySelectorAll('tr')].map((tr) =>
          [...tr.querySelectorAll('th, td')].map((cell) => gNorm(cell.textContent || '').replace(/\|/g, '\\|')),
        ).filter((r) => r.length > 0);
        if (!rows.length) return '';
        const header = `| ${rows[0].join(' | ')} |`;
        const sep = `| ${rows[0].map(() => '---').join(' | ')} |`;
        const body = rows.slice(1).map((r) => `| ${r.join(' | ')} |`).join('\n');
        return `\n${header}\n${sep}${body ? `\n${body}` : ''}\n\n`;
      }

      const inner = [...el.childNodes].map(walk).join('');
      if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article') {
        const trimmed = inner.trim();
        return trimmed ? `${trimmed}\n\n` : '';
      }
      return inner;
    };

    const stripSrHeading = (s) => String(s || '')
      .replace(/(?:^|\n)#{1,6}\s*(?:Gemini\s*说|Gemini\s*said)\s*(?=\n|$)/gi, '\n')
      .replace(/^(?:Gemini\s*说|Gemini\s*said)\s*$/gim, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    const md = stripSrHeading(walk(contentRoot));
    if (md) return md;
    return stripSrHeading(contentRoot.innerText || contentRoot.textContent || '');
  }

  function gIsTransientPlaceholderText(raw) {
    const s = gNorm(raw);
    if (!s) return true;
    if (s.length > 180) return false;
    return /^(?:正在深入思考|正在思考|思考中|深入思考中|根据最新说明调整中|正在执行|正在搜索|正在规划|正在整理|准备输出|Task\s+processing\s+paused(?:\s+pending\s+subagent\s+execution)?|Thinking|Working|Planning|Searching|Browsing|Generating|Loading)[\s.。…!！:：-]*$/i.test(s);
  }

  function gExtractThoughtSummary(rootEl) {
    if (!rootEl) return '';
    const tNode = rootEl.querySelector?.('model-thoughts, .thought-content, [data-test-id*="thought"]');
    if (!tNode) return '';
    return gNorm(tNode.innerText || tNode.textContent || '').slice(0, 6000);
  }

  function gExtractTaskSteps(rootEl) {
    if (!rootEl) return [];
    const steps = [];
    const seen = new Set();
    for (const el of rootEl.querySelectorAll?.('[data-test-id*="step"], [data-test-id*="task"], [class*="task-step"], [class*="agent-step"], [class*="plan-step"], [class*="progress-step"]') || []) {
      if (!gIsVisible(el)) continue;
      const txt = gCleanText(el);
      if (!txt || txt.length < 2 || txt.length > 240 || seen.has(txt)) continue;
      seen.add(txt);
      steps.push(txt);
      if (steps.length >= 30) break;
    }
    return steps;
  }

  function gDetectGeneratingState() {
    if (gFindStopButton()) return { active: true, reason: 'stop_button' };
    const busyEl = gQueryAllDeep('[aria-busy="true"], mat-progress-bar, mat-spinner, .loading-indicator, .streaming-indicator, .response-streaming').find(gIsVisible);
    if (busyEl) return { active: true, reason: 'progress_indicator' };
    const turns = gGetResponseNodes();
    const latest = turns[turns.length - 1];
    if (latest) {
      const latestCls = String(latest.className || '');
      if (/streaming|generating|loading|pending|running/i.test(latestCls)) {
        return { active: true, reason: 'turn_class' };
      }
      const statusBadge = [...latest.querySelectorAll('[role="status"], [class*="status"], [class*="thinking"], [class*="progress"]')].find((el) => {
        if (!gIsVisible(el)) return false;
        const t = gCleanText(el);
        return /(?:正在深入思考|深入思考|正在思考|思考中|正在执行|执行中|规划中|正在搜索|根据最新说明调整中|Task\s+processing\s+paused|pending\s+subagent|Thinking|Working|Running|Executing|Planning|Searching|Browsing|Generating)/i.test(t);
      });
      if (statusBadge) return { active: true, reason: `status:${gCleanText(statusBadge).slice(0, 32)}` };
    }
    return { active: false, reason: '' };
  }

  function gDetectAgentConfirmPrompt(latestTurn) {
    if (!latestTurn) return null;
    const confirmBtn = [...latestTurn.querySelectorAll('button, [role="button"]')].find((b) => {
      if (!gIsVisible(b) || gIsDisabled(b)) return false;
      if (b.closest?.('message-actions, feedback-buttons, .response-footer, .code-block-decoration')) return false;
      const t = gCleanText(b);
      return /^(?:确认|批准|允许|继续|继续执行|开始执行|同意|Confirm|Approve|Allow|Continue|Proceed|Start\s*task|Run\s*task)$/i.test(t);
    });
    if (!confirmBtn) return null;
    return { buttonText: gCleanText(confirmBtn) };
  }

  function gDetectErrorBanner() {
    const banners = gQueryAllDeep('[role="alert"], .error-message, .error-banner, mat-snack-bar-container, simple-snack-bar');
    for (const el of banners) {
      if (!gIsVisible(el)) continue;
      const t = gCleanText(el);
      if (!t || t.length > 300) continue;
      if (/(?:出错了|发生错误|达到上限|配额已用完|请求过多|无法完成|Something\s*went\s*wrong|reached\s*your\s*limit|usage\s*limit|too\s*many\s*requests|try\s*again\s*later|temporarily\s*unavailable)/i.test(t)) {
        return t;
      }
    }
    return '';
  }

  function inspectGeminiDom() {
    const url = String(window.location.href || '');
    const editor = gFindEditor();
    const sendBtn = gFindSendButton(editor);
    const stopBtn = gFindStopButton();
    const modePills = gFindModePills();
    const modelTrigger = gFindModelTrigger();
    const turns = gGetResponseNodes();
    const latestTurn = turns[turns.length - 1] || null;
    const latestText = latestTurn ? gExtractMarkdown(latestTurn) : '';
    const genState = gDetectGeneratingState();

    const hasCaptcha = Boolean(
      document.querySelector('iframe[src*="recaptcha"], iframe[src*="captcha"], .g-recaptcha')
      || /(?:验证您不是机器人|人机身份验证|verify\s*you\s*are\s*human|unusual\s*traffic)/i.test(document.body?.innerText?.slice(0, 1500) || ''),
    );
    const onAccountsHost = /accounts\.google\.com/i.test(url);
    const loginCtaVisible = !editor && gQueryAllDeep('a, button').some((el) => {
      if (!gIsVisible(el)) return false;
      return /^(?:登录|Sign\s*in|Log\s*in|使用\s*Google\s*账号登录)$/i.test(gCleanText(el));
    });
    const selectedModePill = modePills.find((p) => p.selected);

    return {
      url,
      title: String(document.title || ''),
      needsLogin: onAccountsHost || loginCtaVisible,
      needsCaptcha: hasCaptcha,
      hasPromptInput: Boolean(editor),
      canSend: Boolean(sendBtn && !gIsDisabled(sendBtn)),
      hasStopButton: Boolean(stopBtn),
      isGenerating: genState.active,
      generatingReason: genState.reason,
      conversationTurns: turns.length,
      currentMode: selectedModePill?.kind || '',
      modePills: modePills.map((p) => ({ kind: p.kind, text: p.text, selected: p.selected })),
      hasModelSwitcher: Boolean(modelTrigger),
      currentModel: modelTrigger ? (gCleanText(modelTrigger) || gNorm(modelTrigger.getAttribute?.('aria-label') || '')) : '',
      latestResponsePreview: latestText.slice(0, 320),
    };
  }

  async function probeGeminiModels(notes = []) {
    const trigger = gFindModelTrigger();
    if (!trigger) {
      notes.push('modelTrigger=notFound');
      return { ok: false, currentModel: '', availableModels: [], availableThinkingLevels: [], error: '未在页面上找到模型切换按钮' };
    }
    const currentModel = gCleanText(trigger) || gNorm(trigger.getAttribute?.('aria-label') || '');
    await gCloseOverlays();
    const opened = await gClickWithFallback(trigger, () => gCollectModelMenu().all.length > 0, 320);
    if (!opened.ok && !gCollectModelMenu().all.length) {
      notes.push(`modelMenuOpenFailed=${opened.via}`);
      return { ok: false, currentModel, availableModels: [], availableThinkingLevels: [], error: '未能打开模型选择弹窗' };
    }
    await gSleep(180);
    const menu = gCollectModelMenu();
    const list = menu.models.map((o) => ({
      title: o.title,
      description: o.description,
      selected: o.selected,
      disabled: o.disabled,
    }));
    let availableThinkingLevels = [];
    let currentThinking = '';
    if (menu.thinkingTrigger) {
      const sub = await gOpenThinkingSubmenu(menu.thinkingTrigger, notes);
      if (sub.ok && sub.options.length) {
        availableThinkingLevels = sub.options.map((o) => ({
          title: o.title,
          description: o.description,
          selected: o.selected,
          disabled: o.disabled,
        }));
        const activeThinking = sub.options.find((o) => o.selected);
        currentThinking = activeThinking?.title || '';
      }
    }
    await gCloseOverlays();
    return {
      ok: true,
      currentModel,
      availableModels: list,
      hasThinkingMenu: Boolean(menu.thinkingTrigger),
      ...(currentThinking ? { currentThinking } : {}),
      ...(availableThinkingLevels.length ? { availableThinkingLevels } : {}),
    };
  }

  async function selectGeminiModel(wantModel, notes = [], checkCancel = null) {
    const cleanWant = gNorm(wantModel);
    if (!cleanWant) return { ok: true, skipped: true, selectedModel: gCleanText(gFindModelTrigger()) };

    let trigger = gFindModelTrigger();
    if (!trigger) {
      await gWaitForControls({ needModelTrigger: true, timeoutMs: 4500, checkCancel });
      trigger = gFindModelTrigger();
    }
    if (!trigger) {
      return { ok: false, status: 'model_switcher_not_found', error: '未找到 Gemini 网页版的模型切换入口，请用 gemini_inspect({ probe: true }) 检查页面结构。' };
    }

    await gCloseOverlays();
    const opened = await gClickWithFallback(trigger, () => gCollectModelMenu().all.length > 0, 320);
    if (!opened.ok && !gCollectModelMenu().all.length) {
      return { ok: false, status: 'model_menu_failed', error: '打开 Gemini 网页版模型菜单失败。' };
    }
    await gSleep(200);
    const options = gCollectModelMenu().models;
    const publicModels = options.map((o) => ({
      title: o.title,
      description: o.description,
      selected: o.selected,
      disabled: o.disabled,
    }));

    let best = null;
    let bestScore = 0;
    for (const opt of options) {
      const sc = gScoreModelMatch(opt, cleanWant);
      if (sc > bestScore) {
        bestScore = sc;
        best = opt;
      }
    }

    if (!best || bestScore < 35) {
      await gCloseOverlays();
      return {
        ok: false,
        status: 'model_not_found',
        availableModels: publicModels,
        error: `在 Gemini 网页版中未找到匹配「${cleanWant}」的模型。当前可选模型：${publicModels.map((m) => (m.description ? `${m.title} (${m.description})` : m.title)).join(' / ') || '无'}`,
      };
    }

    if (best.disabled) {
      await gCloseOverlays();
      return {
        ok: false,
        status: 'model_disabled',
        availableModels: publicModels,
        error: `目标模型「${best.title}」在当前账号下处于不可用/锁定状态。`,
      };
    }

    if (best.selected) {
      const curTriggerLabel = gCleanText(gFindModelTrigger());
      const trigMatches = curTriggerLabel && gScoreModelMatch(best, curTriggerLabel) >= 35;
      if (trigMatches) {
        await gCloseOverlays();
        notes.push(`modelAlreadySelected=${best.title}`);
        return { ok: true, selectedModel: curTriggerLabel || best.description || best.title, availableModels: publicModels };
      }
    }

    const clicked = await gClickWithFallback(best.el, () => gGetVisibleOverlays().length === 0, 320);
    await gSleep(260);
    await gCloseOverlays();
    const afterTrigger = gFindModelTrigger();
    const afterLabel = afterTrigger ? (gCleanText(afterTrigger) || best.description || best.title) : (best.description || best.title);
    notes.push(`modelSelected=${best.title}(via=${clicked.via},after=${afterLabel})`);
    return { ok: true, selectedModel: afterLabel || best.title, availableModels: publicModels };
  }

  async function selectGeminiThinkingLevel(wantThinking, notes = [], checkCancel = null) {
    const cleanWant = gNorm(wantThinking);
    if (!cleanWant) return { ok: true, skipped: true, selectedThinking: '' };

    let trigger = gFindModelTrigger();
    if (!trigger) {
      await gWaitForControls({ needModelTrigger: true, timeoutMs: 3500, checkCancel });
      trigger = gFindModelTrigger();
    }
    if (!trigger) {
      return { ok: false, status: 'thinking_menu_not_found', error: '未找到模型菜单按钮，无法切换思考等级。' };
    }

    await gCloseOverlays();
    const opened = await gClickWithFallback(trigger, () => gCollectModelMenu().all.length > 0, 320);
    if (!opened.ok && !gCollectModelMenu().all.length) {
      return { ok: false, status: 'model_menu_failed', error: '打开模型菜单失败，无法切换思考等级。' };
    }
    await gSleep(200);
    let menu = gCollectModelMenu();
    if (!menu.thinkingTrigger && menu.models.length > 0) {
      await gSleep(320);
      menu = gCollectModelMenu();
    }
    if (!menu.thinkingTrigger) {
      await gCloseOverlays();
      notes.push('thinkingMenuAbsent=gracefulSkip');
      return {
        ok: true,
        skipped: true,
        unsupported: true,
        selectedThinking: '',
        reason: '当前模式/模型的网页版菜单未提供思考等级选项（例如任务模式或自动模式默认内置思考策略），已沿用默认设置继续执行',
      };
    }

    const sub = await gOpenThinkingSubmenu(menu.thinkingTrigger, notes);
    if (!sub.ok || !sub.options.length) {
      await gCloseOverlays();
      return { ok: false, status: 'thinking_submenu_failed', error: sub.error || '未能展开「思考等级」子菜单。' };
    }

    const publicLevels = sub.options.map((o) => ({
      title: o.title,
      description: o.description,
      selected: o.selected,
      disabled: o.disabled,
    }));

    const { best, resolvedNote } = gPickThinkingOption(sub.options, cleanWant);
    if (!best) {
      await gCloseOverlays();
      return {
        ok: false,
        status: 'thinking_level_not_found',
        availableThinkingLevels: publicLevels,
        error: `在「思考等级」子菜单中未找到匹配「${cleanWant}」的档位。当前可选：${publicLevels.map((x) => x.title).join(' / ') || '无'}`,
      };
    }

    if (best.disabled) {
      await gCloseOverlays();
      return {
        ok: false,
        status: 'thinking_level_disabled',
        availableThinkingLevels: publicLevels,
        error: `目标思考等级「${best.title}」在当前模型下不可选。`,
      };
    }

    if (best.selected) {
      await gCloseOverlays();
      notes.push(`thinkingAlreadySelected=${best.title}(${resolvedNote})`);
      return { ok: true, selectedThinking: best.title, availableThinkingLevels: publicLevels };
    }

    const clicked = await gClickWithFallback(
      best.el,
      () => gGetVisibleOverlays().length === 0 || gIsSelected(best.el),
      320,
    );
    await gSleep(240);
    await gCloseOverlays();
    notes.push(`thinkingSelected=${best.title}(${resolvedNote},via=${clicked.via})`);
    return { ok: true, selectedThinking: best.title, availableThinkingLevels: publicLevels };
  }

  async function selectGeminiMode(targetMode, { isExistingThread = false, notes = [], checkCancel = null } = {}) {
    const want = String(targetMode || 'chat').toLowerCase();
    let pills = gFindModePills();
    if (!pills.length && !isExistingThread) {
      await gWaitForControls({ needModePills: true, timeoutMs: 4500, checkCancel });
      pills = gFindModePills();
    }
    if (!pills.length) {
      if (want === 'chat' || isExistingThread) {
        notes.push(`modePillsAbsent(want=${want},existing=${isExistingThread})`);
        return { ok: true, selectedMode: want };
      }
      return {
        ok: false,
        status: 'mode_unavailable',
        error: `当前页面未检测到「任务 / Agent」模式切换按钮（请先开启新对话，或用 gemini_inspect 检查当前账号是否已开放任务模式）。`,
      };
    }

    let targetPill = null;
    if (want === 'chat') {
      targetPill = pills.find((p) => p.kind === 'chat') || null;
    } else if (want === 'agent') {
      targetPill = pills.find((p) => p.kind === 'agent') || pills.find((p) => p.kind === 'task') || null;
    } else {
      targetPill = pills.find((p) => p.kind === 'task') || pills.find((p) => p.kind === 'agent') || null;
    }

    if (!targetPill) {
      if (want === 'chat') return { ok: true, selectedMode: 'chat' };
      return {
        ok: false,
        status: 'mode_unavailable',
        error: `当前页面仅检测到模式：${pills.map((p) => p.text).join(' / ')}，未找到目标模式「${want}」。`,
      };
    }

    if (targetPill.selected) {
      notes.push(`modeAlreadySelected=${targetPill.text}`);
      return { ok: true, selectedMode: targetPill.kind };
    }

    const res = await gClickWithFallback(
      targetPill.el,
      () => {
        const updated = gFindModePills().find((p) => p.text === targetPill.text);
        return Boolean(updated?.selected);
      },
      320,
    );
    await gSleep(280);
    await gWaitForControls({ needEditor: true, needModelTrigger: true, timeoutMs: 4500, checkCancel });
    notes.push(`modeSwitched=${targetPill.text}(via=${res.via})`);
    return { ok: true, selectedMode: targetPill.kind };
  }

  async function ensureNewChatIfRequested(newChat, notes = [], checkCancel = null) {
    if (!newChat) return { ok: true, skipped: true };
    const turns = gGetResponseNodes();
    const pills = gFindModePills();
    const generating = gDetectGeneratingState().active;
    // Already on a fresh zero-state page and not generating
    if (turns.length === 0 && !generating && (pills.length > 0 || gFindModelTrigger())) {
      notes.push('alreadyFreshZeroState');
      return { ok: true, skipped: true };
    }
    const newChatBtn = gFindNewChatButton();
    if (!newChatBtn) {
      if (turns.length === 0 && !generating) {
        await gWaitForControls({ needEditor: true, needModelTrigger: true, timeoutMs: 4000, checkCancel });
        return { ok: true, skipped: true };
      }
      notes.push('newChatBtnNotFound');
      return { ok: false, error: '未找到「发起新对话」按钮' };
    }
    const prevUrl = window.location.href;
    await gClickWithFallback(
      newChatBtn,
      () => (gGetResponseNodes().length === 0 && !gDetectGeneratingState().active) || window.location.href !== prevUrl,
      360,
    );
    const waitUntil = Date.now() + 6500;
    while (Date.now() < waitUntil) {
      if (typeof checkCancel === 'function') checkCancel();
      if (
        gGetResponseNodes().length === 0
        && !gDetectGeneratingState().active
        && gFindEditor()
        && (gFindModePills().length > 0 || gFindModelTrigger())
      ) {
        break;
      }
      await gSleep(250);
    }
    notes.push(generating ? 'startedNewChatFromBusy' : 'startedNewChat');
    reportGeminiUrl(true);
    return { ok: true };
  }

  async function fillAndSubmitGeminiPrompt(promptText, notes = []) {
    const editor = gFindEditor();
    if (!editor) return { ok: false, error: '未找到 Gemini 输入框' };

    const probePrefix = gNorm(promptText).slice(0, Math.min(28, gNorm(promptText).length));
    const verifyFilled = () => {
      const cur = gReadEditorText(gFindEditor());
      return Boolean(cur && (cur === gNorm(promptText) || (probePrefix && cur.includes(probePrefix))));
    };

    const mainRes = gCallMainWorld('fill', { text: promptText });
    await gSleep(200);
    if (mainRes?.ok && verifyFilled()) {
      notes.push(`fill=${mainRes.method}`);
    } else {
      const typed = await gTrustedType(editor, promptText);
      await gSleep(260);
      if (typed?.ok && verifyFilled()) {
        notes.push('fill=trustedType');
      } else {
        // Final fallback: direct textContent + input event
        try {
          editor.focus();
          editor.textContent = promptText;
          editor.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: promptText, bubbles: true, composed: true }));
        } catch { /* ignore */ }
        await gSleep(220);
        if (!verifyFilled()) {
          return { ok: false, error: '未能将提示词写入 Gemini 输入框' };
        }
        notes.push('fill=directText');
      }
    }

    const baselineTurns = gGetResponseNodes().length;
    const sendBtn = gFindSendButton(gFindEditor());
    const submittedOk = () => {
      const curEd = gFindEditor();
      const edEmpty = !curEd || gReadEditorText(curEd).length === 0;
      return edEmpty || gGetResponseNodes().length > baselineTurns || gDetectGeneratingState().active;
    };

    if (sendBtn && !gIsDisabled(sendBtn)) {
      const clk = await gClickWithFallback(sendBtn, submittedOk, 380);
      notes.push(`submit=button(${clk.via})`);
    }
    if (!submittedOk()) {
      const ent = await gTrustedEnter(gFindEditor() || editor);
      await gSleep(420);
      notes.push(`submit=enter(${ent?.ok ? 'ok' : ent?.error || 'err'})`);
    }
    if (!submittedOk()) {
      return { ok: false, error: '已填入提示词但未能触发发送，请检查页面状态' };
    }
    return { ok: true };
  }

  const captureGeminiPanel = S.createPanelCapture({
    source: 'agy-gemini-embed',
    prefix: 'gem',
    pendingAcks: gemPendingClickStageAcks,
    actionType: 'agy-panel-capture',
  });

  async function runGeminiCaptureJob(jobId, payload = {}) {
    geminiBridgeActiveCount++;
    try {
      const res = await captureGeminiPanel({ scale: Number(payload?.scale) || 2 });
      if (!res?.ok || !res.bytesBase64) {
        return postGeminiResult(jobId, {
          ok: false,
          status: 'capture_error',
          error: `Gemini 面板截屏失败：${res?.error || '未知错误'}`,
        });
      }
      return postGeminiResult(jobId, {
        ok: true,
        status: 'completed',
        mimeType: res.mimeType || 'image/png',
        bytesBase64: res.bytesBase64,
        width: res.width,
        height: res.height,
        message: 'Gemini 面板截屏完成',
      });
    } catch (err) {
      return postGeminiResult(jobId, {
        ok: false,
        status: 'capture_error',
        error: `Gemini 面板截屏异常：${err?.message || err}`,
      });
    } finally {
      geminiBridgeActiveCount = Math.max(0, geminiBridgeActiveCount - 1);
    }
  }

  async function runGeminiInspectJob(jobId, payload = {}) {
    geminiBridgeActiveCount++;
    try {
      const notes = [];
      const hydrateUntil = Date.now() + 7000;
      let dom = inspectGeminiDom();
      while (
        !dom.needsLogin
        && !dom.needsCaptcha
        && (!dom.hasPromptInput || (!dom.hasModelSwitcher && !dom.modePills.length && !dom.isGenerating && dom.conversationTurns === 0))
        && Date.now() < hydrateUntil
      ) {
        await gSleep(350);
        dom = inspectGeminiDom();
      }
      let probe = null;
      if (payload?.probe && !dom.needsLogin && !dom.needsCaptcha) {
        probe = await probeGeminiModels(notes);
      }
      postGeminiResult(jobId, {
        ok: true,
        status: 'completed',
        selectedMode: dom.currentMode || '',
        selectedModel: probe?.currentModel || dom.currentModel || '',
        ...(probe?.currentThinking ? { selectedThinking: probe.currentThinking } : {}),
        ...(probe?.availableModels?.length ? { availableModels: probe.availableModels } : {}),
        ...(probe?.availableThinkingLevels?.length ? { availableThinkingLevels: probe.availableThinkingLevels } : {}),
        dom,
        ...(probe ? { probe } : {}),
        meta: { notes },
        message: dom.needsLogin
          ? 'Gemini 网页版尚未登录'
          : (dom.needsCaptcha ? 'Gemini 网页版需要人机验证' : 'Gemini 网页版 DOM 探测完成'),
      });
    } catch (err) {
      postGeminiResult(jobId, {
        ok: false,
        status: 'inspect_error',
        error: `Gemini 页面探测异常：${err?.message || err}`,
      });
    } finally {
      geminiBridgeActiveCount = Math.max(0, geminiBridgeActiveCount - 1);
    }
  }

  async function runGeminiRunJob(jobId, payload = {}) {
    let cancelled = false;
    gemActiveJobCancels.set(jobId, () => { cancelled = true; });
    const checkCancel = () => { if (cancelled) throw new Error('__CANCELLED__'); };
    const mode = String(payload?.mode || 'chat').trim().toLowerCase() || 'chat';
    const wantModel = String(payload?.model || '').trim();
    const wantThinking = String(payload?.thinking || '').trim();
    const promptText = String(payload?.prompt || '').trim();
    const newChat = payload?.newChat !== false;
    const rawTimeoutMs = Number(payload?.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0 ? Math.max(15000, rawTimeoutMs) : 0;
    const startedAt = Date.now();
    const deadline = timeoutMs > 0 ? startedAt + timeoutMs : Infinity;
    const notes = [];
    let selectedMode = mode;
    let selectedModel = '';
    let selectedThinking = '';
    let availableModels = [];
    let availableThinkingLevels = [];

    geminiBridgeActiveCount++;
    try {
      postGeminiProgress(jobId, '检查 Gemini 网页版状态');
      const hydrateUntil = Date.now() + 9000;
      let dom = inspectGeminiDom();
      while (
        !dom.needsLogin
        && !dom.needsCaptcha
        && (!dom.hasPromptInput || (!dom.hasModelSwitcher && !dom.modePills.length && !dom.isGenerating && dom.conversationTurns === 0))
        && Date.now() < hydrateUntil
      ) {
        checkCancel();
        await gSleep(350);
        dom = inspectGeminiDom();
      }

      if (dom.needsCaptcha) {
        return postGeminiResult(jobId, {
          ok: false,
          status: 'needs_user_action',
          needsUserAction: 'captcha',
          message: 'Gemini 网页版触发了人机验证，已自动展开窗口，请手动完成后重试。',
          dom,
        });
      }
      if (dom.needsLogin) {
        return postGeminiResult(jobId, {
          ok: false,
          status: 'needs_user_action',
          needsUserAction: 'login',
          message: '当前内嵌 Gemini 网页版尚未登录，已自动展开窗口，请完成 Google 登录后重试。',
          dom,
        });
      }

      if (newChat) {
        postGeminiProgress(jobId, '新建 Gemini 对话');
        await ensureNewChatIfRequested(true, notes, checkCancel);
        checkCancel();
        dom = inspectGeminiDom();
      }

      if (dom.isGenerating) {
        return postGeminiResult(jobId, {
          ok: false,
          status: 'page_busy',
          error: newChat
            ? '当前 Gemini 网页版仍在生成上一条回复且未能自动切出新对话，请稍后再试或点击右侧栏 Gemini 网页版手动停止。'
            : '当前 Gemini 网页版正在生成上一条回复，请稍后再试或开启新对话（new_chat: true）。',
          dom,
        });
      }

      const existingThread = gGetResponseNodes().length > 0;
      postGeminiProgress(jobId, mode === 'chat' ? '确认聊天模式' : '切换任务/Agent 模式');
      const modeRes = await selectGeminiMode(mode, { isExistingThread: existingThread, notes, checkCancel });
      if (!modeRes.ok) {
        return postGeminiResult(jobId, {
          ok: false,
          status: modeRes.status || 'mode_unavailable',
          error: modeRes.error,
          dom: inspectGeminiDom(),
          meta: { notes },
        });
      }
      selectedMode = modeRes.selectedMode || mode;
      checkCancel();

      if (wantModel) {
        postGeminiProgress(jobId, `切换模型：${wantModel}`, '', { selectedMode });
        const modelRes = await selectGeminiModel(wantModel, notes, checkCancel);
        if (!modelRes.ok) {
          return postGeminiResult(jobId, {
            ok: false,
            status: modelRes.status || 'model_select_failed',
            error: modelRes.error,
            ...(modelRes.availableModels?.length ? { availableModels: modelRes.availableModels } : {}),
            dom: inspectGeminiDom(),
            meta: { notes },
          });
        }
        selectedModel = modelRes.selectedModel || wantModel;
        availableModels = modelRes.availableModels || [];
      } else {
        const trig = gFindModelTrigger();
        selectedModel = trig ? gCleanText(trig) : '';
      }
      checkCancel();

      let thinkingSkippedReason = '';
      if (wantThinking) {
        postGeminiProgress(jobId, `切换思考等级：${wantThinking}`, selectedModel || '', { selectedMode, selectedModel });
        const thinkRes = await selectGeminiThinkingLevel(wantThinking, notes, checkCancel);
        if (!thinkRes.ok) {
          return postGeminiResult(jobId, {
            ok: false,
            status: thinkRes.status || 'thinking_select_failed',
            error: thinkRes.error,
            selectedMode,
            selectedModel,
            ...(availableModels.length ? { availableModels } : {}),
            ...(thinkRes.availableThinkingLevels?.length ? { availableThinkingLevels: thinkRes.availableThinkingLevels } : {}),
            dom: inspectGeminiDom(),
            meta: { notes },
          });
        }
        if (thinkRes.unsupported) {
          thinkingSkippedReason = thinkRes.reason || '当前模式/模型不支持手动切换思考等级';
        } else {
          selectedThinking = thinkRes.selectedThinking || wantThinking;
          availableThinkingLevels = thinkRes.availableThinkingLevels || [];
        }
      }
      checkCancel();

      const beforeTurns = gGetResponseNodes();
      const baselineTurnCount = beforeTurns.length;
      const baselineLastText = baselineTurnCount ? gExtractMarkdown(beforeTurns[baselineTurnCount - 1]) : '';

      postGeminiProgress(
        jobId,
        '提交指令到 Gemini 网页版',
        [selectedModel ? `模型：${selectedModel}` : '', selectedThinking ? `思考：${selectedThinking}` : ''].filter(Boolean).join(' · '),
        { selectedMode, selectedModel, selectedThinking },
      );
      const subRes = await fillAndSubmitGeminiPrompt(promptText, notes);
      if (!subRes.ok) {
        return postGeminiResult(jobId, {
          ok: false,
          status: 'submit_failed',
          error: subRes.error,
          selectedMode,
          selectedModel,
          dom: inspectGeminiDom(),
          meta: { notes },
        });
      }

      const submitAt = Date.now();
      const settleWindowMs = selectedMode === 'chat' ? 2400 : 7500;
      let lastObservedText = '';
      let lastChangeAt = submitAt;
      let lastPingAt = 0;
      let sawActivity = false;

      while (Date.now() < deadline) {
        if (cancelled) {
          const stopBtn = gFindStopButton();
          if (stopBtn) {
            gClickSynthetic(stopBtn);
            await gTrustedClick(stopBtn).catch(() => {});
          }
          return;
        }
        await gSleep(800);
        reportGeminiUrl(false);

        const curDom = inspectGeminiDom();
        if (curDom.needsCaptcha) {
          return postGeminiResult(jobId, {
            ok: false,
            status: 'needs_user_action',
            needsUserAction: 'captcha',
            selectedMode,
            selectedModel,
            message: 'Gemini 执行过程中触发了人机验证，已自动展开窗口，请完成后重试。',
            dom: curDom,
          });
        }
        if (curDom.needsLogin) {
          return postGeminiResult(jobId, {
            ok: false,
            status: 'needs_user_action',
            needsUserAction: 'login',
            selectedMode,
            selectedModel,
            message: 'Gemini 登录状态已失效，已自动展开窗口，请重新登录。',
            dom: curDom,
          });
        }

        const bannerErr = gDetectErrorBanner();
        if (bannerErr) {
          return postGeminiResult(jobId, {
            ok: false,
            status: 'gemini_error',
            selectedMode,
            selectedModel,
            error: `Gemini 网页版返回错误：${bannerErr}`,
            meta: { notes },
          });
        }

        const turns = gGetResponseNodes();
        const hasNewTurn = turns.length > baselineTurnCount;
        const latestTurn = turns[turns.length - 1] || null;
        const curText = latestTurn ? gExtractMarkdown(latestTurn) : '';
        const hasNewText = Boolean(curText && (hasNewTurn || curText !== baselineLastText));
        const gen = gDetectGeneratingState();

        if (gen.active || hasNewTurn || hasNewText) sawActivity = true;

        if (hasNewText && curText !== lastObservedText) {
          lastObservedText = curText;
          lastChangeAt = Date.now();
        }

        // Check if Task/Agent paused awaiting explicit human confirmation
        if (selectedMode !== 'chat' && !gen.active && latestTurn && Date.now() - submitAt >= 2000) {
          const confirmPrompt = gDetectAgentConfirmPrompt(latestTurn);
          if (confirmPrompt && Date.now() - lastChangeAt >= 1800) {
            return postGeminiResult(jobId, {
              ok: false,
              status: 'needs_user_action',
              needsUserAction: 'agent_confirm',
              selectedMode,
              selectedModel,
              ...(availableModels.length ? { availableModels } : {}),
              responseText: curText,
              thoughtSummary: gExtractThoughtSummary(latestTurn),
              taskSteps: gExtractTaskSteps(latestTurn),
              message: `Gemini 任务/Agent 正在等待确认按钮「${confirmPrompt.buttonText}」，已自动展开窗口供确认。`,
              meta: { notes, confirmButton: confirmPrompt.buttonText },
            });
          }
        }

        const quietMs = Date.now() - lastChangeAt;
        const isPlaceholderOnly = gIsTransientPlaceholderText(curText);
        const readyToSettle = isPlaceholderOnly
          ? (selectedMode === 'chat' ? quietMs >= 18000 : quietMs >= 90000)
          : (quietMs >= settleWindowMs);
        if (sawActivity && !gen.active && (hasNewText || (hasNewTurn && Date.now() - submitAt > 6000)) && Date.now() - submitAt >= 1400 && readyToSettle) {
          const finalText = latestTurn ? gExtractMarkdown(latestTurn) : lastObservedText;
          const thoughtSummary = gExtractThoughtSummary(latestTurn);
          const taskSteps = gExtractTaskSteps(latestTurn);
          reportGeminiUrl(true);
          return postGeminiResult(jobId, {
            ok: true,
            status: 'completed',
            selectedMode,
            selectedModel,
            ...(selectedThinking ? { selectedThinking } : {}),
            ...(availableModels.length ? { availableModels } : {}),
            ...(availableThinkingLevels.length ? { availableThinkingLevels } : {}),
            responseText: finalText,
            ...(thoughtSummary ? { thoughtSummary } : {}),
            ...(taskSteps.length ? { taskSteps } : {}),
            message: `已通过 Gemini 网页版（${selectedMode === 'chat' ? '聊天' : '任务/Agent'}${selectedModel ? ` · ${selectedModel}` : ''}${selectedThinking ? ` · 思考:${selectedThinking}` : ''}）完成回复${thinkingSkippedReason ? `（注：${thinkingSkippedReason}）` : ''}`,
            meta: { notes, ...(thinkingSkippedReason ? { thinkingSkippedReason } : {}), elapsedSec: Math.round((Date.now() - startedAt) / 1000) },
          });
        }

        if (Date.now() - lastPingAt >= 4000) {
          lastPingAt = Date.now();
          const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
          const stageLabel = selectedMode === 'chat' ? 'Gemini 网页版生成回复中' : 'Gemini 任务/Agent 执行中';
          const detailParts = [];
          if (selectedModel) detailParts.push(selectedModel);
          detailParts.push(`已等待 ${elapsedSec}s`);
          if (lastObservedText) detailParts.push(`已输出 ${lastObservedText.length} 字`);
          postGeminiProgress(jobId, stageLabel, detailParts.join(' · '), {
            selectedMode,
            selectedModel,
            partialText: lastObservedText.slice(-2000),
          });
        }
      }

      return postGeminiResult(jobId, {
        ok: false,
        status: 'timeout',
        selectedMode,
        selectedModel,
        responseText: lastObservedText,
        error: '等待 Gemini 网页版完成超时，请点击右侧栏 Gemini 网页版查看实时页面。',
        meta: { notes },
      });
    } catch (err) {
      if (err?.message === '__CANCELLED__') return;
      return postGeminiResult(jobId, {
        ok: false,
        status: 'driver_error',
        selectedMode,
        selectedModel,
        error: `Gemini 页面驱动执行异常：${err?.message || err}`,
        dom: inspectGeminiDom(),
        meta: { notes },
      });
    } finally {
      gemActiveJobCancels.delete(jobId);
      geminiBridgeActiveCount = Math.max(0, geminiBridgeActiveCount - 1);
    }
  }


  bindEmbedMessageRouter({
    source: 'agy-gemini-embed',
    pendingClickStageAcks: gemPendingClickStageAcks,
    activeJobCancels: gemActiveJobCancels,
    jobs: { inspect: runGeminiInspectJob, run: runGeminiRunJob, capture: runGeminiCaptureJob },
    onAction: (action, data) => {
      if (action === 'theme') {
        geminiTheme = data.theme === 'dark' ? 'dark' : 'light';
        applyGeminiTheme();
      }
    },
  });

  bindEmbedShortcutForwarder('agy-gemini-embed', (event) => {
    const geminiToggle = syncedShortcuts.toggleGemini
      ? eventMatchesCombo(event, syncedShortcuts.toggleGemini)
      : eventMatchesCombo(event, 'Shift+E');
    const flowToggle = syncedShortcuts.toggleFlow
      ? eventMatchesCombo(event, syncedShortcuts.toggleFlow)
      : eventMatchesCombo(event, 'Shift+R');
    const usage = syncedShortcuts.toggleUsage ? eventMatchesCombo(event, syncedShortcuts.toggleUsage) : eventMatchesCombo(event, 'Shift+W');
    const theme = syncedShortcuts.toggleTheme ? eventMatchesCombo(event, syncedShortcuts.toggleTheme) : eventMatchesCombo(event, 'Shift+L');
    const close = event.key === 'Escape';
    if (!geminiToggle && !flowToggle && !usage && !theme && !close) return '';
    if ((geminiToggle || flowToggle || usage) && isEditableTarget(event.target)) return '';
    return geminiToggle ? 'toggle' : (flowToggle ? 'flow-toggle' : (usage ? 'usage' : (theme ? 'theme-toggle' : 'close')));
  });

  // Intercept direct account-switch / OAuth links inside Gemini so they open in a first-party top-level popup
  // instead of navigating the cross-site iframe into Google's 403 block.
  let lastGeminiAuthPopupAt = 0;
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const anchor = target.closest('a[href]');
    if (!anchor) return;
    const rawHref = anchor.getAttribute('href') || '';
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;
    try {
      const u = new URL(rawHref, window.location.href);
      if (u.protocol !== 'https:') return;
      const host = u.hostname.toLowerCase();
      const isAuthNav = host === 'accounts.google.com'
        || (host === 'gemini.google.com' && u.searchParams.has('authuser'));
      if (!isAuthNav) return;
      const now = Date.now();
      if (now - lastGeminiAuthPopupAt < 600) return;
      lastGeminiAuthPopupAt = now;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      postToTrustedParent({ source: 'agy-gemini-embed', action: 'open-auth-popup', url: u.href });
    } catch { /* ignore invalid url */ }
  }, true);

  geminiUrlWatcher = createEmbedUrlWatcher('agy-gemini-embed');
  tidyGeminiPage();
  const observer = new MutationObserver(() => {
    if (window.innerWidth === 0) return;
    clearTimeout(tidyTimer);
    tidyTimer = setTimeout(tidyGeminiPage, 180);
  });
  observer.observe(document.documentElement, { subtree: true, childList: true });
})();
