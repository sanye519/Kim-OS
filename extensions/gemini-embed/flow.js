(() => {
  'use strict';
  const FLOW_ORIGINS = new Set(['https://flow.google.com', 'https://labs.google', 'https://flow.google']);
  if (window === window.top || !FLOW_ORIGINS.has(window.location.origin)) return;

  const S = globalThis.__agyEmbedShared;
  if (!S) return;
  const {
    sleep,
    normTxt,
    callMainWorldBridge,
    postToTrustedParent,
    isEditableTarget,
    syncedShortcuts,
    eventMatchesCombo,
    queryAllDeep,
    isElVisible,
    isElDisabled,
    getCleanText,
    isElSelected,
    collectVisibleOverlayPanes,
    dispatchSyntheticClick,
    createTrustedBridgeHelpers,
    createEmbedUrlWatcher,
    bindEmbedMessageRouter,
    bindEmbedShortcutForwarder,
  } = S;

  let flowFrozen = false;
  const activeJobCancels = new Map();
  const pendingMediaAcks = new Map();
  const pendingClickStageAcks = new Map();

  function pauseMediaDeep(root) {
    if (!root) return;
    try {
      const medias = root.querySelectorAll ? root.querySelectorAll('video, audio') : [];
      for (const media of medias) {
        try { if (!media.paused && !media.ended) media.pause(); } catch { /* ignore */ }
      }
      const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (const el of all) {
        if (el.shadowRoot) pauseMediaDeep(el.shadowRoot);
      }
    } catch { /* ignore */ }
  }

  let flowUrlWatcher = null;
  function setFlowFrozen(frozen) {
    flowFrozen = Boolean(frozen);
    if (flowFrozen) {
      document.documentElement.dataset.agyFrozen = '1';
      flowUrlWatcher?.stop();
      pauseMediaDeep(document);
      flowUrlWatcher?.report(false);
    } else {
      delete document.documentElement.dataset.agyFrozen;
      flowUrlWatcher?.report(false);
      flowUrlWatcher?.start();
      clearStuckLoadingOverlay();
      document.documentElement.style.setProperty('opacity', '0.999');
      requestAnimationFrame(() => {
        try { document.documentElement.style.removeProperty('opacity'); } catch { /* ignore */ }
      });
    }
  }

  function clearStuckLoadingOverlay() {
    let cleared = 0;
    for (const el of queryAllDeep('flow-loading-page, .loading-page-fade-out')) {
      try {
        const st = window.getComputedStyle(el);
        if (el.classList?.contains('loading-page-fade-out') || Number(st.opacity) < 0.15) {
          if (st.pointerEvents !== 'none') el.style.setProperty('pointer-events', 'none', 'important');
          el.style.setProperty('opacity', '0', 'important');
          el.style.setProperty('visibility', 'hidden', 'important');
          cleared++;
        }
      } catch { /* ignore */ }
    }
    return cleared;
  }

  const fTrusted = createTrustedBridgeHelpers({
    source: 'agy-flow-embed',
    actionType: 'agy-flow-trusted-action',
    prefix: 'cs',
    pendingAcks: pendingClickStageAcks,
    beforeStage: clearStuckLoadingOverlay,
    settleMs: 0,
    typeXRatio: 0.25,
    trackHitTag: true,
  });
  const requestParentClickStage = fTrusted.requestStage;
  const sendTrustedFlowAction = fTrusted.sendAction;
  const trustedClickElement = fTrusted.click;
  const trustedEnterElement = fTrusted.enter;
  const trustedTypeElement = fTrusted.type;
  const trustedEscape = fTrusted.escape;
  const trustedHoverElement = fTrusted.hover;
  const getVisibleOverlayPanes = () => collectVisibleOverlayPanes('.cdk-overlay-pane, [role="menu"], [role="listbox"], [role="dialog"], .mat-mdc-menu-panel, .mat-mdc-select-panel');
  const clickWithTrustedFallback = (el, checkChanged, waitMs = 350) => fTrusted.clickWithFallback(el, clickControl, checkChanged, waitMs, 100);

  function hasBlockingOverlay() {
    return queryAllDeep('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing').some((b) => isElVisible(b))
      || getVisibleOverlayPanes().length > 0;
  }

  async function ensureNoBlockingOverlay(notes = []) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!hasBlockingOverlay()) return true;
      const closeAssetToggle = queryAllDeep('button, [role="button"]').find((b) => {
        if (!isElVisible(b) || isElDisabled(b)) return false;
        return /(?:在提示框中添加素材|添加素材|Add asset|Add media)/i.test(normTxt(b.getAttribute?.('aria-label') || ''))
          && /^close$/i.test(normTxt(b.textContent || ''));
      });
      if (closeAssetToggle) {
        await trustedClickElement(closeAssetToggle);
        await sleep(300);
        if (!hasBlockingOverlay()) { notes.push('closedOverlay=assetToggle'); return true; }
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await sleep(160);
      if (!hasBlockingOverlay()) { notes.push('closedOverlay=esc'); return true; }
      await trustedEscape();
      await sleep(300);
      if (!hasBlockingOverlay()) { notes.push('closedOverlay=trustedEsc'); return true; }
      const backdrop = queryAllDeep('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing').find((b) => isElVisible(b));
      if (backdrop) {
        const staged = await requestParentClickStage(true);
        try {
          if (staged?.ok && staged.rect) {
            await sendTrustedFlowAction({ kind: 'click', x: Math.round(staged.rect.left + 24), y: Math.round(staged.rect.top + 24) });
          }
        } finally { await requestParentClickStage(false); }
        await sleep(320);
        if (!hasBlockingOverlay()) { notes.push('closedOverlay=backdropClick'); return true; }
      }
    }
    return !hasBlockingOverlay();
  }

  function collectInteractiveControls(root) {
    if (!root) return [];
    const selector = 'button, [role="button"], [role="tab"], [role="radio"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="combobox"], mat-select, mat-button-toggle button';
    const seen = new Set();
    const out = [];
    for (const el of queryAllDeep(selector, root)) {
      if (seen.has(el) || !isElVisible(el) || isElDisabled(el)) continue;
      seen.add(el);
      out.push({
        el,
        tag: String(el.tagName || '').toLowerCase(),
        role: String(el.getAttribute?.('role') || ''),
        clean: getCleanText(el),
        raw: normTxt(el.textContent || ''),
        aria: normTxt(el.getAttribute?.('aria-label') || ''),
        title: normTxt(el.getAttribute?.('title') || ''),
        selected: isElSelected(el, { checkActiveClass: true }),
        hasPopup: Boolean(el.getAttribute?.('aria-haspopup') || el.tagName?.toLowerCase() === 'mat-select' || el.getAttribute?.('role') === 'combobox'),
      });
    }
    return out;
  }

  function normalizeAspectKey(raw) {
    const s = normTxt(raw).toLowerCase();
    if (!s) return '';
    if (/16\s*[:/x×]\s*9|landscape|横向|宽屏/i.test(s)) return '16:9';
    if (/9\s*[:/x×]\s*16|portrait|纵向|竖屏/i.test(s)) return '9:16';
    if (/1\s*[:/x×]\s*1|square|方形|正方形/i.test(s)) return '1:1';
    if (/4\s*[:/x×]\s*3/i.test(s)) return '4:3';
    if (/3\s*[:/x×]\s*4/i.test(s)) return '3:4';
    return s;
  }

  function matchesAspectControl(ctrl, aspectKey) {
    const txt = `${ctrl.clean} ${ctrl.aria} ${ctrl.title}`;
    const raw = ctrl.raw;
    if (aspectKey === '16:9') return /(?:16\s*:\s*9|横向|宽屏|Landscape)/i.test(txt) || /crop_16_9|crop_landscape/i.test(raw);
    if (aspectKey === '9:16') return /(?:9\s*:\s*16|纵向|竖屏|Portrait)/i.test(txt) || /crop_9_16|crop_portrait/i.test(raw);
    if (aspectKey === '1:1') return /(?:1\s*:\s*1|方形|正方形|Square)/i.test(txt) || /crop_square|crop_1_1/i.test(raw);
    if (aspectKey === '4:3') return /4\s*:\s*3/i.test(txt) || /crop_4_3/i.test(raw);
    if (aspectKey === '3:4') return /3\s*:\s*4/i.test(txt) || /crop_3_4/i.test(raw);
    const esc = aspectKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(esc, 'i').test(`${txt} ${raw}`);
  }

  function pillAlreadyMatchesAspect(pillLbl, aspectKey) {
    if (!aspectKey) return true;
    if (aspectKey === '16:9') return /crop_16_9|crop_landscape|16:9|横向|Landscape/i.test(pillLbl);
    if (aspectKey === '9:16') return /crop_9_16|crop_portrait|9:16|纵向|Portrait/i.test(pillLbl);
    if (aspectKey === '1:1') return /crop_square|crop_1_1|1:1|方形|Square/i.test(pillLbl);
    if (aspectKey === '4:3') return /crop_4_3|4:3/i.test(pillLbl);
    if (aspectKey === '3:4') return /crop_3_4|3:4/i.test(pillLbl);
    return pillLbl.toLowerCase().includes(aspectKey.toLowerCase());
  }

  function pillAlreadyMatchesCount(pillLbl, wantCount) {
    if (!wantCount) return true;
    return new RegExp(`(?:^|\\s)[x×]${wantCount}(?:\\s|$)`, 'i').test(pillLbl);
  }

  function matchesCountControl(ctrl, wantCount) {
    if (!wantCount) return false;
    const clean = normTxt(ctrl.clean || '');
    const aria = normTxt(ctrl.aria || '');
    const raw = normTxt(ctrl.raw || '');
    const joined = `${clean} ${aria} ${raw}`;
    if (/(?:crop_|16:9|9:16|1:1|4:3|3:4|720p|1080p|1k|2k|4k|\d+\s*秒|Nano Banana|Imagen|Veo|Omni|Flash|Pro|Ultra)/i.test(joined)) return false;
    const exactRe = new RegExp(`^(?:[x×]\\s*)?${wantCount}(?:\\s*(?:个|张|段|次|outputs?|results?|images?|videos?))?$`, 'i');
    if (exactRe.test(clean) || exactRe.test(aria)) return true;
    return new RegExp(`(?:^|\\s)[x×]${wantCount}(?:\\s|$)`, 'i').test(raw);
  }

  function normalizeResolutionKey(raw) {
    const s = normTxt(raw).toLowerCase();
    if (!s) return '';
    if (/(?:^|\b)(?:4k|uhd|3840|4096|2160p)(?:\b|$)/i.test(s)) return '4k';
    if (/(?:^|\b)(?:2k|qhd|2048|1440p)(?:\b|$)/i.test(s)) return '2k';
    if (/(?:^|\b)(?:1k|hd|1024|1080p|720p)(?:\b|$)/i.test(s)) return '1k';
    return '';
  }

  function pillAlreadyMatchesResolution(pillLbl, resKey) {
    if (!resKey) return true;
    if (resKey === '4k') return /\b4k\b/i.test(pillLbl);
    if (resKey === '2k') return /\b2k\b/i.test(pillLbl);
    if (resKey === '1k') return /\b1k\b/i.test(pillLbl);
    return false;
  }

  function matchesResolutionControl(ctrl, resKey) {
    if (!resKey) return false;
    const clean = normTxt(ctrl.clean || '');
    const aria = normTxt(ctrl.aria || '');
    const raw = normTxt(ctrl.raw || '');
    const joined = `${clean} ${aria} ${raw}`;
    if (/(?:crop_|16:9|9:16|1:1|4:3|3:4|\d+\s*秒|Nano Banana|Imagen|Veo|Omni)/i.test(joined) && !/(?:1k|2k|4k|分辨率|清晰度|放大|Upscale|Download|下载)/i.test(joined)) return false;
    if (resKey === '4k') return /(?:^|\b|[^0-9a-z])4\s*k(?:\b|[^0-9a-z]|$)|3840|4096|超清\s*4k/i.test(joined);
    if (resKey === '2k') return /(?:^|\b|[^0-9a-z])2\s*k(?:\b|[^0-9a-z]|$)|2048/i.test(joined);
    if (resKey === '1k') return /(?:^|\b|[^0-9a-z])1\s*k(?:\b|[^0-9a-z]|$)|1024|标准|Original|原始/i.test(joined);
    return false;
  }

  function findComposerSettingsPill(editors = []) {
    const curEd = collectPromptInputs()[0]?.el || editors[0]?.el;
    const composer = curEd?.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"]');
    if (!composer) return null;
    const btns = [...composer.querySelectorAll('button, [role="button"]')].filter((b) => isElVisible(b) && !isElDisabled(b));
    return btns.find((b) => /^(?:设置触发器|Settings trigger|Generation settings|Settings)$/i.test(normTxt(b.getAttribute?.('aria-label') || '')))
      || btns.find((b) => {
        const lbl = elLabel(b);
        return /(?:Nano Banana|Imagen|Veo|Omni|crop_16_9|crop_9_16|crop_square|crop_landscape|crop_portrait|16:9|9:16|1:1|x[124]\b|\b[124]K\b)/i.test(lbl)
          && !/(?:开始生成|清除提示|添加素材|智能体|Generate|Clear|Agent)/i.test(lbl);
      })
      || null;
  }

  async function clearComposerEditorText(el) {
    if (!el || !el.isConnected) return;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'input') {
      const proto = tag === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, '');
      else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    try {
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true, composed: true }));
      document.execCommand('delete', false);
    } catch { /* ignore */ }
    await sleep(120);
  }

  const callFlowMainWorld = (cmd, extra = {}) => callMainWorldBridge('mw', 'agyFlowMainReq', 'agyFlowMainRes', 'agy-flow-main-req', cmd, extra);

  function elLabel(el) {
    if (!el) return '';
    return normTxt([
      el.getAttribute?.('aria-label'),
      el.getAttribute?.('title'),
      el.getAttribute?.('placeholder'),
      el.getAttribute?.('data-placeholder'),
      el.textContent,
    ].filter(Boolean).join(' ')).slice(0, 140);
  }

  function detectFlowCaptcha() {
    const recaptchaFrames = queryAllDeep('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare"]');
    for (const fr of recaptchaFrames) {
      if (!isElVisible(fr)) continue;
      const r = fr.getBoundingClientRect();
      const title = String(fr.getAttribute('title') || '');
      if (/challenge|验证|captcha/i.test(title) || (r.width >= 240 && r.height >= 240)) {
        return true;
      }
    }
    const bodyText = normTxt(document.body?.innerText || '').slice(0, 2000);
    if (/(?:verify you are human|complete the captcha|人机身份验证|请完成安全验证)/i.test(bodyText)) {
      return true;
    }
    return false;
  }

  function collectPromptInputs() {
    const nodes = queryAllDeep('textarea, [contenteditable="true"], [role="textbox"]');
    const out = [];
    for (const el of nodes) {
      if (!isElVisible(el) || isElDisabled(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 18) continue;
      const tag = String(el.tagName || '').toLowerCase();
      const placeholder = normTxt(el.getAttribute?.('placeholder') || el.getAttribute?.('data-placeholder') || el.getAttribute?.('aria-label') || '');
      const text = tag === 'textarea' ? String(el.value || '') : String(el.textContent || '');
      const inRightSidebar = r.left > window.innerWidth * 0.64 && r.width < window.innerWidth * 0.38;
      out.push({
        el,
        tag,
        role: el.getAttribute?.('role') || '',
        placeholder: placeholder.slice(0, 120),
        ariaLabel: normTxt(el.getAttribute?.('aria-label') || '').slice(0, 120),
        textPreview: normTxt(text).slice(0, 120),
        inRightSidebar,
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      });
    }
    // Prefer main canvas composer over narrow right-hand agent sidebar, then larger area
    out.sort((a, b) => (Number(a.inRightSidebar) - Number(b.inRightSidebar)) || ((b.rect.w * b.rect.h) - (a.rect.w * a.rect.h)));
    return out;
  }

  function collectFlowMedia() {
    const items = [];
    const seen = new Set();
    for (const vid of queryAllDeep('video')) {
      const src = String(vid.currentSrc || vid.src || vid.querySelector('source')?.src || '').trim();
      if (!src || seen.has(src)) continue;
      if (/landing_video|promo|hero|marketing|intro/i.test(src)) continue;
      const r = vid.getBoundingClientRect();
      if (r.width < 64 && r.height < 64 && vid.readyState < 1) continue;
      seen.add(src);
      items.push({
        kind: 'video',
        el: vid,
        src,
        width: vid.videoWidth || Math.round(r.width),
        height: vid.videoHeight || Math.round(r.height),
        readyState: Number(vid.readyState || 0),
        duration: Number.isFinite(vid.duration) ? Number(vid.duration.toFixed(2)) : 0,
      });
    }
    for (const img of queryAllDeep('img')) {
      if (img.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"], .cdk-overlay-pane')) continue;
      const src = String(img.currentSrc || img.src || '').trim();
      if (!src || seen.has(src)) continue;
      if (/gstatic\.com\/aitestkitchen\/website\/flow\/(?:landing_page|banners)|favicon|logo|avatar|googleusercontent\.com\/a\//i.test(src)) continue;
      const nw = Number(img.naturalWidth || 0);
      const nh = Number(img.naturalHeight || 0);
      const r = img.getBoundingClientRect();
      const looksGenerated = src.startsWith('blob:')
        || src.startsWith('data:image/')
        || /(?:storage\.googleapis\.com|googleusercontent\.com|labs\.google|flow\.google)/i.test(src);
      if (!looksGenerated && Math.max(nw, nh) < 384) continue;
      if (img.complete && Math.max(nw, nh) > 0 && Math.max(nw, nh) < 160) continue;
      if (r.width < 64 && r.height < 64) continue;
      seen.add(src);
      items.push({
        kind: 'image',
        el: img,
        src,
        width: nw || Math.round(r.width),
        height: nh || Math.round(r.height),
        complete: Boolean(img.complete && nw > 0),
      });
    }
    return items;
  }

  function inspectFlowDom() {
    const href = String(window.location.href || '');
    const pathname = String(window.location.pathname || '');
    const inputs = collectPromptInputs();
    const media = collectFlowMedia();
    const rawButtons = queryAllDeep('button, [role="button"], [role="tab"], [role="radio"], [role="menuitem"], a[href]');
    const buttons = [];
    for (const btn of rawButtons) {
      if (!isElVisible(btn)) continue;
      const label = elLabel(btn);
      if (!label) continue;
      const r = btn.getBoundingClientRect();
      buttons.push({
        tag: String(btn.tagName || '').toLowerCase(),
        role: btn.getAttribute?.('role') || '',
        text: normTxt(btn.textContent || '').slice(0, 80),
        ariaLabel: normTxt(btn.getAttribute?.('aria-label') || '').slice(0, 80),
        disabled: isElDisabled(btn),
        selected: btn.getAttribute?.('aria-selected') === 'true' || btn.getAttribute?.('aria-pressed') === 'true' || btn.getAttribute?.('data-state') === 'active',
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      });
      if (buttons.length >= 60) break;
    }
    const fileInputs = queryAllDeep('input[type="file"]').slice(0, 8).map((inp) => ({
      accept: String(inp.getAttribute('accept') || ''),
      multiple: Boolean(inp.multiple),
      visible: isElVisible(inp),
    }));
    const dialogs = queryAllDeep('[role="dialog"], [aria-modal="true"]')
      .filter((d) => isElVisible(d))
      .slice(0, 4)
      .map((d) => {
        const r = d.getBoundingClientRect();
        return {
          textPreview: normTxt(d.textContent || '').slice(0, 220),
          rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        };
      });
    const isAboutOrAuth = /\/about(?:\/|$|[?#])|accounts\.google\.com/i.test(href)
      || /^\/(?:about|signin|login)/i.test(pathname);
    const isInProjectRoute = /^\/(?:fx\/)?project\/[^/?#]+/i.test(pathname);
    const hasSignInBtn = buttons.some((b) => /^(登录|Sign in|Log in|使用 Google Flow 创建|Create with Flow)$/i.test(b.text || b.ariaLabel));
    const hasNewProjectBtn = buttons.some((b) => /(?:新建项目|创建项目|New project|Start creating|Create project)/i.test(`${b.text} ${b.ariaLabel}`));
    const hasHomeTabs = buttons.some((b) => b.role === 'tab' && /(?:快速流程|Quick\s*flows?|项目|Projects?)/i.test(`${b.text} ${b.ariaLabel}`));
    const hasHomeQuickCards = buttons.some((b) => /(?:制作图片|制作视频|Make an image|Turn your idea.*video)/i.test(b.text));
    const needsCaptcha = detectFlowCaptcha();
    const needsLogin = !inputs.length && (isAboutOrAuth || (hasSignInBtn && !hasNewProjectBtn));
    const isHomeDashboard = !isInProjectRoute && !needsLogin && !needsCaptcha && (hasHomeTabs || hasHomeQuickCards);
    const needsProject = (!inputs.length && !needsLogin && hasNewProjectBtn) || isHomeDashboard;

    return {
      url: href,
      title: String(document.title || ''),
      readyState: String(document.readyState || ''),
      frozen: flowFrozen,
      needsCaptcha,
      needsLogin,
      needsProject,
      isHomeDashboard,
      hasPromptInput: inputs.length > 0,
      dialogs,
      textPreview: normTxt(document.body?.innerText || '').slice(0, 1200),
      mainWorld: callFlowMainWorld('inspect'),
      inputs: inputs.slice(0, 10).map(({ el: _el, ...rest }) => rest),
      buttons,
      fileInputs,
      mediaCount: media.length,
      media: media.slice(0, 16).map(({ el: _el, src, ...rest }) => ({ ...rest, srcPreview: src.slice(0, 180) })),
    };
  }


  const postBridgeProgress = (jobId, stage, detail = '') => postToTrustedParent({
    source: 'agy-flow-embed', action: 'bridge-progress', jobId, stage, detail,
  });
  const postBridgeResult = (jobId, result) => postToTrustedParent({
    source: 'agy-flow-embed', action: 'bridge-result', jobId, result: { ...result, flowUrl: String(window.location.href || '') },
  });
  const clickControl = (el) => dispatchSyntheticClick(el);

  function findMatchingButton(regex, { nearRect = null, preferDisabledFalse = true } = {}) {
    const candidates = queryAllDeep('button, [role="button"], [role="tab"], [role="radio"], [role="option"], [role="menuitem"]');
    const matched = [];
    for (const el of candidates) {
      if (!isElVisible(el)) continue;
      if (preferDisabledFalse && isElDisabled(el)) continue;
      const txt = normTxt(el.textContent || '');
      const aria = normTxt(el.getAttribute?.('aria-label') || '');
      const title = normTxt(el.getAttribute?.('title') || '');
      const combined = `${txt} ${aria} ${title}`.trim();
      if (!combined || !(regex.test(txt) || regex.test(aria) || regex.test(title) || regex.test(combined))) continue;
      const r = el.getBoundingClientRect();
      let dist = 0;
      if (nearRect) {
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const nx = nearRect.left + nearRect.width / 2;
        const ny = nearRect.top + nearRect.height / 2;
        dist = Math.hypot(cx - nx, cy - ny);
      }
      matched.push({ el, dist, exact: regex.test(txt) || regex.test(aria) });
    }
    matched.sort((a, b) => (Number(b.exact) - Number(a.exact)) || (a.dist - b.dist));
    return matched[0]?.el || null;
  }

  async function fillPromptEditor(el, text) {
    const value = String(text || '');
    const wantNorm = normTxt(value);
    const readTxt = () => {
      const tag = String(el?.tagName || '').toLowerCase();
      return normTxt(tag === 'textarea' || tag === 'input' ? (el.value || '') : (el?.textContent || ''));
    };
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'input') {
      el.focus();
      const proto = tag === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, method: 'nativeValue', framework: tag };
    }

    // Rich-text contenteditable fallback (ProseMirror / generic)
    const isProseMirror = el.classList?.contains('ProseMirror') || Boolean(el.closest?.('.ProseMirror'));
    const framework = isProseMirror ? 'prosemirror' : 'contenteditable';

    if (readTxt()) {
      const edRect = el.getBoundingClientRect();
      const clearBtn = findMatchingButton(/^(?:清除提示|清空|Clear prompt|Clear)$/i, { nearRect: edRect });
      if (clearBtn) {
        const cr = clearBtn.getBoundingClientRect();
        if (Math.hypot(cr.left - edRect.right, cr.top - edRect.top) < 180) {
          clickControl(clearBtn);
          await sleep(160);
        }
      }
    }

    const focusAndSelectLeaf = async (selectAll = false) => {
      clickControl(el);
      el.focus();
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        const leaf = el.querySelector?.('p, span') || el;
        if (selectAll) {
          range.selectNodeContents(el);
        } else {
          range.selectNodeContents(leaf);
          range.collapse(false);
        }
        sel?.removeAllRanges();
        sel?.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      } catch { /* ignore */ }
      await sleep(90);
    };

    const hasFilled = () => {
      const cur = readTxt();
      return Boolean(cur && (cur === wantNorm || cur.includes(wantNorm.slice(0, Math.min(24, wantNorm.length)))));
    };

    if (readTxt() && !hasFilled()) {
      await focusAndSelectLeaf(true);
      try {
        el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true, composed: true }));
      } catch { /* ignore */ }
      try { document.execCommand('delete', false); } catch { /* ignore */ }
      await sleep(100);
    }

    await focusAndSelectLeaf(false);
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', value);
      el.dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
        composed: true,
      }));
    } catch { /* ignore */ }
    await sleep(160);
    if (hasFilled()) return { ok: true, method: 'paste', framework };

    await focusAndSelectLeaf(false);
    try {
      el.dispatchEvent(new InputEvent('beforeinput', {
        inputType: 'insertText',
        data: value,
        bubbles: true,
        cancelable: true,
        composed: true,
      }));
    } catch { /* ignore */ }
    await sleep(160);
    if (hasFilled()) return { ok: true, method: 'beforeinput', framework };

    await focusAndSelectLeaf(true);
    let execOk = false;
    try {
      execOk = Boolean(document.execCommand('insertText', false, value));
    } catch { /* ignore */ }
    await sleep(140);
    if (execOk && hasFilled()) return { ok: true, method: 'execCommand', framework };

    if (!isProseMirror) {
      el.textContent = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      return { ok: true, method: 'textContentFallback', framework };
    }
    return { ok: hasFilled(), method: 'failed', framework };
  }

  function base64ToUint8Array(b64) {
    const bin = atob(String(b64 || ''));
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function computeImageSignatureFromElement(img) {
    try {
      if (!img || !(img instanceof HTMLImageElement) || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        return null;
      }
      const sz = 16;
      const canvas = document.createElement('canvas');
      canvas.width = sz;
      canvas.height = sz;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, sz, sz);
      const data = ctx.getImageData(0, 0, sz, sz).data;
      const pixels = new Uint8Array(sz * sz * 3);
      for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
        pixels[j] = data[i];
        pixels[j + 1] = data[i + 1];
        pixels[j + 2] = data[i + 2];
      }
      return { w: img.naturalWidth, h: img.naturalHeight, pixels };
    } catch {
      return null;
    }
  }

  function computeImageSignatureFromBase64(b64, mimeType = 'image/png') {
    return new Promise((resolve) => {
      if (!b64) return resolve(null);
      let url = '';
      let done = false;
      const finish = (sig) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (url) {
          try { URL.revokeObjectURL(url); } catch { /* ignore */ }
        }
        resolve(sig);
      };
      const timer = setTimeout(() => finish(null), 3000);
      try {
        const blob = new Blob([base64ToUint8Array(b64)], { type: mimeType || 'image/png' });
        url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => finish(computeImageSignatureFromElement(img));
        img.onerror = () => finish(null);
        img.src = url;
      } catch {
        finish(null);
      }
    });
  }

  function isSameVisualImage(sigA, sigB) {
    if (!sigA?.pixels || !sigB?.pixels || sigA.pixels.length !== sigB.pixels.length) return false;
    const ratioA = sigA.w / Math.max(1, sigA.h);
    const ratioB = sigB.w / Math.max(1, sigB.h);
    if (Math.abs(ratioA - ratioB) / Math.max(ratioA, ratioB) > 0.08) return false;
    let diffSum = 0;
    for (let i = 0; i < sigA.pixels.length; i++) {
      diffSum += Math.abs(sigA.pixels[i] - sigB.pixels[i]);
    }
    const mad = diffSum / sigA.pixels.length;
    return mad < 10;
  }

  function matchesAnyRefSignature(imgEl, refSignatures = []) {
    if (!refSignatures?.length || !imgEl) return false;
    const sig = computeImageSignatureFromElement(imgEl);
    if (!sig) return false;
    return refSignatures.some((rs) => isSameVisualImage(sig, rs));
  }

  function countComposerRefChips(activeEditor = null) {
    const composer = activeEditor?.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"]')
      || queryAllDeep('flow-base-prompt-box, [class*="prompt-box"]')[0]
      || null;
    if (!composer) return 0;
    let count = 0;
    for (const b of composer.querySelectorAll('button, [role="button"]')) {
      if (!isElVisible(b)) continue;
      const a = normTxt(b.getAttribute?.('aria-label') || '');
      const t = normTxt(b.textContent || '');
      if (/^(?:素材|参考图|Asset|Reference|Image)$/i.test(a) || (t === 'cancel' && /(?:素材|Asset|Reference|图片|图像)/i.test(a))) {
        count++;
      }
    }
    const imgs = [...composer.querySelectorAll('img')].filter((im) => isElVisible(im) && im.getBoundingClientRect().width >= 24);
    return Math.max(count, imgs.length);
  }

  async function waitForRefChipSettled(activeEditor, beforeChips, opts = {}) {
    const maxWaitMs = Number(opts.maxWaitMs) || 9500;
    const preRefSrcs = opts.preRefSrcs instanceof Set ? opts.preRefSrcs : null;
    const expectedCount = Math.max(1, Number(opts.expectedCount) || 1);
    const refSignatures = Array.isArray(opts.refSignatures) ? opts.refSignatures : [];
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (countComposerRefChips(activeEditor) > beforeChips) {
        // Wait for upload progress indicators & async project-grid sync to settle before baseline snapshot
        const composer = activeEditor?.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"]') || null;
        const settleStart = Date.now();
        const settleUntil = settleStart + 6000;
        while (Date.now() < settleUntil) {
          await sleep(350);
          const hasSpinner = composer
            ? [...composer.querySelectorAll('[role="progressbar"], mat-spinner, mat-progress-spinner, [class*="spinner"], [class*="loading"]')].some((s) => isElVisible(s))
            : false;
          const elapsed = Date.now() - settleStart;
          if (hasSpinner) continue;
          if (preRefSrcs) {
            const curImgs = collectFlowMedia().filter((m) => m.kind === 'image' && m.complete && !preRefSrcs.has(m.src));
            const matchedRefs = refSignatures.length
              ? curImgs.filter((m) => matchesAnyRefSignature(m.el, refSignatures)).length
              : curImgs.length;
            if (matchedRefs >= expectedCount && elapsed >= 900) {
              await sleep(450);
              return true;
            }
          }
          if (elapsed >= 2600 && !preRefSrcs) break;
        }
        return true;
      }
      await sleep(300);
    }
    return false;
  }

  async function attachReferenceImages(refImages = [], activeEditor = null, notes = [], refSignatures = []) {
    if (!Array.isArray(refImages) || !refImages.length) return { attached: 0 };
    const preRefSrcs = new Set(collectFlowMedia().map((m) => m.src));
    const settleOpts = { preRefSrcs, expectedCount: refImages.length, refSignatures, maxWaitMs: 9500 };
    const buildFileList = (multiple = true) => {
      const dt = new DataTransfer();
      let count = 0;
      for (const ref of refImages) {
        if (!ref?.dataBase64) continue;
        const bytes = base64ToUint8Array(ref.dataBase64);
        const f = new File([bytes], ref.name || `ref-${count + 1}.png`, { type: ref.mimeType || 'image/png' });
        dt.items.add(f);
        count++;
        if (!multiple) break;
      }
      return { dt, count };
    };
    const feedFileInput = async (inp) => {
      const { dt, count } = buildFileList(Boolean(inp.multiple));
      if (!count) return 0;
      inp.files = dt.files;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return count;
    };

    const findImageFileInput = () => {
      const inputs = queryAllDeep('input[type="file"]').filter((inp) => !inp.disabled);
      return inputs.find((inp) => /image/i.test(String(inp.getAttribute('accept') || ''))) || inputs[0] || null;
    };

    const beforeChips = countComposerRefChips(activeEditor);

    // Strategy 1 (Primary & Zero-Overlay): Direct ClipboardEvent('paste') of image File(s) onto the active composer editor
    if (activeEditor) {
      try {
        const { dt, count } = buildFileList(true);
        if (count > 0) {
          activeEditor.focus();
          activeEditor.dispatchEvent(new ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
            composed: true,
          }));
          const attachedChip = await waitForRefChipSettled(activeEditor, beforeChips, settleOpts);
          if (attachedChip) {
            notes.push(`refPaste=ok(${count})`);
            return { attached: count, method: 'directPaste' };
          }
          notes.push('refPaste=noChip');
        }
      } catch (err) {
        notes.push(`refPaste=err:${err?.message || err}`);
      }
    }

    // Strategy 2: Existing <input type="file">
    let fileInput = findImageFileInput();
    if (fileInput) {
      const attached = await feedFileInput(fileInput);
      if (attached) {
        await waitForRefChipSettled(activeEditor, beforeChips, settleOpts);
        return { attached, method: 'existingInput' };
      }
    }

    // Strategy 3: Asset popover + Main-World HTMLInputElement.prototype.click interceptor (no OS dialog)
    callFlowMainWorld('armFileUpload', { files: refImages, ttlMs: 12000 });
    try {
      const edRect = activeEditor?.getBoundingClientRect?.() || null;
      const composer = activeEditor?.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"]') || null;
      const composerAddBtn = composer
        ? [...composer.querySelectorAll('button, [role="button"]')].find((b) => {
            if (!isElVisible(b) || isElDisabled(b)) return false;
            const a = normTxt(b.getAttribute?.('aria-label') || '');
            const t = normTxt(b.textContent || '');
            return /(?:添加素材|添加图片|上传|参考图|首帧|Add asset|Add media|Add image|Add frame|Upload)/i.test(a) || t === 'add';
          })
        : null;
      const addBtn = composerAddBtn || findMatchingButton(/(?:在提示框中添加素材|添加素材|添加图片|上传|参考图|首帧|Upload|Add asset|Add image|Add frame|Attach)/i, { nearRect: edRect });

      if (addBtn) {
        const beforePanes = getVisibleOverlayPanes();
        const openRes = await clickWithTrustedFallback(
          addBtn,
          () => Boolean(findImageFileInput())
            || getVisibleOverlayPanes().length > beforePanes.length
            || Number(callFlowMainWorld('checkFileUpload')?.interceptedCount || 0) > 0,
          450,
        );
        notes.push(`refAddBtn=${openRes.via}`);

        const interceptedNow = Number(callFlowMainWorld('checkFileUpload')?.interceptedCount || 0);
        if (interceptedNow > 0) {
          await waitForRefChipSettled(activeEditor, beforeChips, settleOpts);
          await ensureNoBlockingOverlay(notes);
          return { attached: interceptedNow, method: 'interceptedDirect' };
        }

        fileInput = findImageFileInput();
        if (fileInput) {
          const attached = await feedFileInput(fileInput);
          if (attached) {
            await waitForRefChipSettled(activeEditor, beforeChips, settleOpts);
            await ensureNoBlockingOverlay(notes);
            return { attached, method: 'popoverInput' };
          }
        }

        // Inside the asset popover, match ONLY the actual upload action <button> (never sidebar role="tab" like "上传的内容")
        const afterPanes = getVisibleOverlayPanes();
        const assetPane = afterPanes.find((p) => !beforePanes.includes(p)) || afterPanes[afterPanes.length - 1] || null;
        if (assetPane) {
          const ctrls = collectInteractiveControls(assetPane).filter((c) => c.tag === 'button' && c.role !== 'tab');
          const uploadCtrl = ctrls.find((c) => /(?:上传媒体|上传图片|从设备|本地|Upload media|Upload image|From device|Browse)/i.test(`${c.clean} ${c.aria} ${c.title}`))
            || ctrls.find((c) => /^(?:上传|Upload)$/i.test(c.clean) || /^upload\b/i.test(c.raw));
          if (uploadCtrl) {
            const upRes = await clickWithTrustedFallback(
              uploadCtrl.el,
              () => Boolean(findImageFileInput()) || Number(callFlowMainWorld('checkFileUpload')?.interceptedCount || 0) > 0,
              450,
            );
            notes.push(`refUploadBtn=${uploadCtrl.clean || uploadCtrl.raw}(${upRes.via})`);
            const interceptedAfter = Number(callFlowMainWorld('checkFileUpload')?.interceptedCount || 0);
            if (interceptedAfter > 0) {
              await waitForRefChipSettled(activeEditor, beforeChips, settleOpts);
              await ensureNoBlockingOverlay(notes);
              return { attached: interceptedAfter, method: 'interceptedUpload' };
            }
            fileInput = findImageFileInput();
            if (fileInput) {
              const attached = await feedFileInput(fileInput);
              if (attached) {
                await waitForRefChipSettled(activeEditor, beforeChips, settleOpts);
                await ensureNoBlockingOverlay(notes);
                return { attached, method: 'uploadBtnInput' };
              }
            }
          }
        }
      }
    } finally {
      callFlowMainWorld('disarmFileUpload');
      await ensureNoBlockingOverlay(notes);
    }

    return { attached: 0, warning: '未找到参考图上传控件，已跳过参考图注入' };
  }

  function findGenerateSubmitButton(editorEl) {
    const edRect = editorEl.getBoundingClientRect();
    // 1) Look inside closest form / composer container first
    const composer = editorEl.closest('form, [role="form"], [class*="composer"], [class*="prompt"], [class*="input"]') || editorEl.parentElement?.parentElement;
    if (composer) {
      const localBtns = [...composer.querySelectorAll('button, [role="button"]')].filter((b) => isElVisible(b) && !isElDisabled(b));
      const explicit = localBtns.find((b) => /(?:生成|创建|发送|提交|Generate|Create|Submit|Send|arrow_forward|arrow_upward)/i.test(elLabel(b)));
      if (explicit) return explicit;
      // Rightmost primary/submit button near the prompt box
      const rightBtns = localBtns
        .map((b) => ({ b, r: b.getBoundingClientRect() }))
        .filter(({ r }) => r.width >= 24 && r.height >= 24 && r.right >= edRect.left + edRect.width * 0.5)
        .sort((a, b) => b.r.right - a.r.right);
      if (rightBtns.length) return rightBtns[0].b;
    }
    // 2) Global search nearest to editor
    return findMatchingButton(/^(?:生成|创建|发送|Generate|Create|Submit|Send|arrow_forward|arrow_upward)$/i, { nearRect: edRect })
      || findMatchingButton(/(?:生成图片|生成视频|开始生成|Generate|Create\b)/i, { nearRect: edRect });
  }

  function collectGenerationErrorEntries() {
    const alerts = queryAllDeep('[role="alert"], [aria-live="assertive"], [class*="toast"], [class*="snackbar"], [class*="error"]');
    const out = [];
    for (const el of alerts) {
      if (!isElVisible(el)) continue;
      const txt = normTxt(el.textContent || '');
      if (!txt || txt.length > 260) continue;
      if (/(?:quota|limit reached|policy|violat|something went wrong|unable to generate|failed to generate|额度不足|配额|违反政策|无法生成|生成失败|请重试)/i.test(txt)) {
        out.push({ el, text: txt, isToast: Boolean(el.matches?.('[role="alert"], [aria-live="assertive"], [class*="toast"], [class*="snackbar"]')) });
      }
    }
    return out;
  }

  function detectNewGenerationError(baselineEls, baselineCount) {
    const cur = collectGenerationErrorEntries();
    if (!cur.length) return '';
    // Any brand-new toast/snackbar alert is always a real error
    const freshToast = cur.find((e) => e.isToast && !baselineEls.has(e.el));
    if (freshToast) return freshToast.text;
    // For persistent in-grid failure cards, only trigger if the total visible error card count increased
    if (cur.length > baselineCount) {
      const freshCard = cur.find((e) => !baselineEls.has(e.el)) || cur[0];
      return freshCard ? freshCard.text : '';
    }
    return '';
  }

  async function captureMediaBytes(mediaItem, { fallbackUrls = [] } = {}) {
    const expectKind = mediaItem?.kind === 'video' ? 'video' : 'image';
    const fallbackMime = expectKind === 'video' ? 'video/mp4' : 'image/png';
    const urlsToTry = [];
    const primarySrc = String(mediaItem?.src || '').trim();
    if (primarySrc) urlsToTry.push(primarySrc);
    for (const u of fallbackUrls) {
      const s = String(u || '').trim();
      if (s && !urlsToTry.includes(s)) urlsToTry.push(s);
    }

    for (const src of urlsToTry) {
      // 1) Direct fetch (works for blob:, data:, same-origin, CORS-enabled URLs)
      try {
        const res = await fetch(src, src.startsWith('blob:') || src.startsWith('data:') ? undefined : { credentials: 'include' });
        if (res.ok) {
          const mimeType = String(res.headers.get('content-type') || fallbackMime).split(';')[0].trim() || fallbackMime;
          if (!(expectKind === 'video' && /^image\//i.test(mimeType))) {
            const buf = await res.arrayBuffer();
            if (buf.byteLength > 0) {
              return { ok: true, buffer: buf, mimeType };
            }
          }
        }
      } catch { /* try background fetch */ }

      // 2) Extension background fetch (bypasses CORS using host_permissions)
      if (/^https:\/\//i.test(src) && typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        try {
          const bg = await new Promise((resolve) => {
            chrome.runtime.sendMessage({ type: 'agy-flow-fetch-media', url: src, expectKind }, (resp) => {
              if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
              else resolve(resp || { ok: false, error: 'empty background response' });
            });
          });
          if (bg?.ok && bg.bytesBase64) {
            const u8 = base64ToUint8Array(bg.bytesBase64);
            return { ok: true, buffer: u8.buffer, mimeType: bg.mimeType || fallbackMime };
          }
        } catch { /* try next candidate */ }
      }
    }

    // 3) Offscreen canvas fallback for <img>
    if (expectKind === 'image' && mediaItem.el instanceof HTMLImageElement && mediaItem.el.naturalWidth > 0) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = mediaItem.el.naturalWidth;
        canvas.height = mediaItem.el.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(mediaItem.el, 0, 0);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (blob) {
          const buf = await blob.arrayBuffer();
          if (buf.byteLength > 0) return { ok: true, buffer: buf, mimeType: 'image/png' };
        }
      } catch { /* tainted canvas */ }
    }
    return { ok: false, error: '无法读取生成产物的二进制内容（可能受跨域或签名保护）' };
  }

  function sendMediaToParent(jobId, { index, kind, mimeType, fileName, buffer }) {
    return new Promise((resolve) => {
      const reqId = `${jobId}:${index}`;
      const timer = setTimeout(() => {
        pendingMediaAcks.delete(reqId);
        resolve({ ok: false, error: '回传媒体给主页面超时' });
      }, 60000);
      pendingMediaAcks.set(reqId, (ack) => {
        clearTimeout(timer);
        pendingMediaAcks.delete(reqId);
        resolve(ack || { ok: true });
      });
      if (!postToTrustedParent({
        source: 'agy-flow-embed',
        action: 'bridge-media',
        jobId,
        reqId,
        index,
        kind,
        mimeType,
        fileName,
        buffer,
      }, [buffer])) {
        clearTimeout(timer);
        pendingMediaAcks.delete(reqId);
        resolve({ ok: false, error: 'untrusted parent origin' });
      }
    });
  }

  async function dismissFlowOnboardingModals(notes = []) {
    const dismissBtnRe = /^(?:开始使用|立即开始|我知道了|知道了|好|好的|跳过|Get started|Got it|Skip|Dismiss|Continue|Done)$/i;
    const unsafeDialogRe = /(?:captcha|verify you are human|人机身份验证|安全验证|sign in|log in|登录|delete|删除|移除)/i;
    for (let round = 0; round < 3; round++) {
      let clicked = null;
      // 1) Look inside explicit modal dialogs first
      for (const dlg of queryAllDeep('[role="dialog"], [aria-modal="true"]')) {
        if (!isElVisible(dlg)) continue;
        const dlgTxt = normTxt(dlg.textContent || '').slice(0, 600);
        if (unsafeDialogRe.test(dlgTxt)) continue;
        const btns = queryAllDeep('button, [role="button"]', dlg).filter((b) => isElVisible(b) && !isElDisabled(b));
        const btn = btns.find((b) => dismissBtnRe.test(normTxt(b.textContent || b.getAttribute?.('aria-label') || '')));
        if (btn) { clicked = btn; break; }
      }
      // 2) Fallback: Flow "What's New" / changelog welcome banner without role="dialog"
      if (!clicked) {
        const hasChangelogBtn = Boolean(findMatchingButton(/(?:查看所有更新日志|更新日志|What's new|Release notes|Changelog)/i));
        if (hasChangelogBtn) {
          clicked = findMatchingButton(dismissBtnRe);
        }
      }
      if (!clicked) break;
      const lbl = elLabel(clicked).slice(0, 40);
      clickControl(clicked);
      notes.push(`dismissedModal=${lbl}`);
      await sleep(900);
    }
  }

  function findTopLeftBackButton() {
    const candidates = queryAllDeep('button, [role="button"], a[href]');
    for (const b of candidates) {
      if (!isElVisible(b) || isElDisabled(b)) continue;
      const r = b.getBoundingClientRect();
      if (r.left > 280 || r.top > 120) continue;
      const clean = getCleanText(b);
      const raw = normTxt(b.textContent || '');
      const aria = normTxt(b.getAttribute?.('aria-label') || '');
      // Never click the top-left "Home / 首页" button that exits the entire project
      if (/^(?:home|首页)$/i.test(clean) || /^(?:home|首页)$/i.test(aria) || /^home$/i.test(raw)) continue;
      const isBack = /^(?:返回|返回项目|返回主页|返回所有媒体|Back|Back to project|Go back)$/i.test(clean)
        || /^(?:返回|返回项目|返回主页|Back|Back to project|Go back|关闭详情|退出编辑|Exit)$/i.test(aria)
        || /^(?:arrow_back|arrow_back_ios|navigate_before|chevron_left|west)(?:\s|$)/i.test(raw);
      if (isBack) return b;
    }
    return null;
  }

  function isOnProjectGridHome() {
    const pathname = String(window.location.pathname || '');
    if (/^\/project\/[^/?#]+\/.+/.test(pathname)) return false;
    if (!/^\/project\/[^/?#]+\/?$/.test(pathname)) return false;
    if (findTopLeftBackButton()) return false;
    return true;
  }

  async function ensureOnProjectHome(notes = []) {
    const pathname = String(window.location.pathname || '');
    if (!/^\/project\/[^/?#]+/.test(pathname)) return true;
    if (isOnProjectGridHome()) return true;

    for (let round = 0; round < 2; round++) {
      const backBtn = findTopLeftBackButton();
      if (backBtn) {
        const beforeHref = String(window.location.href || '');
        const bRes = await clickWithTrustedFallback(
          backBtn,
          () => isOnProjectGridHome() || String(window.location.href || '') !== beforeHref || !backBtn.isConnected,
          500,
        );
        notes.push(`exitEditView=backBtn(${bRes.via})`);
        await sleep(700);
        if (isOnProjectGridHome()) return true;
      } else if (/^\/project\/[^/?#]+\/.+/.test(String(window.location.pathname || ''))) {
        window.history.back();
        notes.push('exitEditView=historyBack');
        await sleep(900);
        if (isOnProjectGridHome()) return true;
      } else {
        break;
      }
    }

    if (hasBlockingOverlay()) {
      await ensureNoBlockingOverlay(notes);
      if (isOnProjectGridHome()) return true;
    }

    // Ironclad fallback: if still trapped on a /project/<id>/... sub-route, navigate directly to project root
    const subMatch = String(window.location.pathname || '').match(/^\/project\/([^/?#]+)\/.+/);
    if (subMatch) {
      notes.push('exitEditView=directProjectRoot');
      window.location.assign(`${window.location.origin}/project/${subMatch[1]}`);
      const waitHomeUntil = Date.now() + 5000;
      while (Date.now() < waitHomeUntil) {
        await sleep(400);
        if (isOnProjectGridHome() && collectPromptInputs().length > 0) return true;
      }
    }
    return isOnProjectGridHome();
  }

  async function probeFlowNewUi(dom) {
    const probe = {
      agentSettings: null,
      slashMenu: null,
      directComposer: null,
      settingsPillControls: null,
      mediaCard: null,
    };
    const snapCtrls = (root, limit = 24) => collectInteractiveControls(root).slice(0, limit).map((c) => ({
      clean: c.clean.slice(0, 56),
      raw: c.raw.slice(0, 72),
      aria: c.aria.slice(0, 56),
      role: c.role,
      tag: c.tag,
      selected: c.selected,
      hasPopup: c.hasPopup,
    }));
    const editors = collectPromptInputs();
    const mainEd = editors[0]?.el || null;
    const composer = mainEd?.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"]') || null;

    // 1) Probe Agent Settings popover (e.g. "标准 settings_2" / "Agent settings")
    if (composer) {
      const agentSetBtn = [...composer.querySelectorAll('button, [role="button"]')].find((b) => {
        if (!isElVisible(b) || isElDisabled(b)) return false;
        const lbl = `${normTxt(b.getAttribute?.('aria-label') || '')} ${normTxt(b.textContent || '')}`;
        return /(?:Agent settings|智能体设置|标准\s*settings_2|Standard\s*settings_2)/i.test(lbl);
      });
      if (agentSetBtn) {
        const before = getVisibleOverlayPanes();
        const openRes = await clickWithTrustedFallback(
          agentSetBtn,
          () => getVisibleOverlayPanes().length > before.length || agentSetBtn.getAttribute('aria-expanded') === 'true',
          420,
        );
        const panes = getVisibleOverlayPanes();
        const pop = panes.find((p) => !before.includes(p)) || panes[panes.length - 1] || null;
        probe.agentSettings = {
          button: elLabel(agentSetBtn).slice(0, 64),
          opened: Boolean(pop),
          via: openRes.via,
          controls: pop ? snapCtrls(pop) : [],
          textPreview: pop ? normTxt(pop.textContent || '').slice(0, 300) : '',
        };
        await ensureNoBlockingOverlay([]);
      }
    }

    // 2) Probe "/" slash command menu in composer
    if (mainEd) {
      const before = getVisibleOverlayPanes();
      const typeRes = await trustedTypeElement(mainEd, '/');
      await sleep(550);
      const panes = getVisibleOverlayPanes();
      const slashPane = panes.find((p) => !before.includes(p)) || panes[panes.length - 1] || null;
      const slashCtrls = slashPane ? snapCtrls(slashPane, 30) : [];
      probe.slashMenu = {
        typeVia: typeRes.ok ? 'trustedType' : `err:${typeRes.error || '?'}`,
        editorTextAfter: normTxt(mainEd.textContent || mainEd.value || '').slice(0, 40),
        opened: Boolean(slashPane),
        controls: slashCtrls,
        textPreview: slashPane ? normTxt(slashPane.textContent || '').slice(0, 360) : '',
      };
      // If slash menu opened, inspect what happens when clicking an Image / Direct prompt item
      if (slashPane) {
        const liveCtrls = collectInteractiveControls(slashPane);
        const directItem = liveCtrls.find((c) => /(?:直接撰写提示词|直接.*提示词|生成图片|图片|图像|Image|Direct\s*prompt|Prompt)/i.test(`${c.clean} ${c.aria} ${c.raw}`));
        if (directItem) {
          await clickWithTrustedFallback(directItem.el, () => !getVisibleOverlayPanes().includes(slashPane) || Boolean(findComposerSettingsPill()), 500);
          await sleep(400);
          const afterEd = collectPromptInputs()[0]?.el || mainEd;
          const afterComp = afterEd?.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"]') || composer;
          const pill = findComposerSettingsPill();
          probe.directComposer = {
            picked: directItem.clean || directItem.aria || directItem.raw,
            placeholder: normTxt(afterEd?.getAttribute?.('placeholder') || afterEd?.getAttribute?.('aria-label') || ''),
            editorText: normTxt(afterEd?.textContent || afterEd?.value || '').slice(0, 60),
            hasSettingsPill: Boolean(pill),
            pillLabel: pill ? elLabel(pill).slice(0, 96) : '',
            buttons: afterComp ? snapCtrls(afterComp, 20) : [],
          };
          if (pill) {
            const beforePill = getVisibleOverlayPanes();
            await clickWithTrustedFallback(pill, () => getVisibleOverlayPanes().length > beforePill.length, 420);
            const pillPanes = getVisibleOverlayPanes();
            const pillPop = pillPanes.find((p) => !beforePill.includes(p)) || pillPanes[pillPanes.length - 1] || null;
            if (pillPop) {
              probe.settingsPillControls = {
                controls: snapCtrls(pillPop, 30),
                textPreview: normTxt(pillPop.textContent || '').slice(0, 400),
              };
            }
            await ensureNoBlockingOverlay([]);
          }
          await clearComposerEditorText(afterEd);
        } else {
          await ensureNoBlockingOverlay([]);
          await clearComposerEditorText(mainEd);
        }
      } else {
        await clearComposerEditorText(mainEd);
      }
    }

    // 3) Probe media card & detail/download controls if any image is visible on current project
    const media = collectFlowMedia().filter((m) => m.kind === 'image' && m.complete);
    if (media.length) {
      const first = media[0];
      const cardHost = first.el.closest?.('[class*="card"], [class*="tile"], [class*="item"], [class*="media"], figure, article') || first.el.parentElement?.parentElement || first.el;
      await trustedHoverElement(first.el);
      await sleep(500);
      const hoverCtrls = snapCtrls(cardHost, 16);
      const beforeUrl = String(window.location.href || '');
      await trustedClickElement(first.el);
      await sleep(900);
      const detailBtns = snapCtrls(document.body, 40).filter((c) => /(?:下载|放大|高清|原始|4k|2k|1k|download|upscale|export|more_vert|more_horiz|edit|close|arrow_back|zoom|info)/i.test(`${c.clean} ${c.aria} ${c.raw}`));
      let downloadMenu = null;
      const dlBtn = queryAllDeep('button, [role="button"]').find((b) =>
        isElVisible(b) && !isElDisabled(b)
        && /(?:^download$|下载|Download|导出|Export|放大|Upscale)/i.test(`${getCleanText(b)} ${normTxt(b.getAttribute?.('aria-label') || '')} ${normTxt(b.textContent || '')}`),
      );
      if (dlBtn) {
        callFlowMainWorld('armDownloadCapture', { ttlMs: 8000 });
        const beforeDl = getVisibleOverlayPanes();
        await clickWithTrustedFallback(dlBtn, () => getVisibleOverlayPanes().length > beforeDl.length, 450);
        const dlPanes = getVisibleOverlayPanes();
        const dlPop = dlPanes.find((p) => !beforeDl.includes(p)) || dlPanes[dlPanes.length - 1] || null;
        const capCheck = callFlowMainWorld('disarmDownloadCapture');
        downloadMenu = {
          trigger: elLabel(dlBtn).slice(0, 64),
          openedPopover: Boolean(dlPop),
          controls: dlPop ? snapCtrls(dlPop, 20) : [],
          textPreview: dlPop ? normTxt(dlPop.textContent || '').slice(0, 300) : '',
          capturedDirectDownload: capCheck?.captured || [],
        };
        await ensureNoBlockingOverlay([]);
      }
      probe.mediaCard = {
        width: first.width,
        height: first.height,
        srcPreview: first.src.slice(0, 180),
        hoverCtrls,
        detailUrl: String(window.location.href || ''),
        navigatedToDetail: String(window.location.href || '') !== beforeUrl,
        detailBtns,
        downloadMenu,
      };
      await ensureOnProjectHome([]);
    }
    return probe;
  }

  const captureFlowPanel = S.createPanelCapture({
    source: 'agy-flow-embed',
    prefix: 'flow',
    pendingAcks: pendingClickStageAcks,
    actionType: 'agy-panel-capture',
  });

  async function runFlowCaptureJob(jobId, payload = {}) {
    setFlowFrozen(false);
    try {
      const res = await captureFlowPanel({ scale: Number(payload?.scale) || 2 });
      if (!res?.ok || !res.bytesBase64) {
        return postBridgeResult(jobId, {
          ok: false,
          status: 'capture_error',
          error: `Flow 面板截屏失败：${res?.error || '未知错误'}`,
        });
      }
      return postBridgeResult(jobId, {
        ok: true,
        status: 'completed',
        mimeType: res.mimeType || 'image/png',
        bytesBase64: res.bytesBase64,
        width: res.width,
        height: res.height,
        message: 'Flow 面板截屏完成',
      });
    } catch (err) {
      return postBridgeResult(jobId, {
        ok: false,
        status: 'capture_error',
        error: `Flow 面板截屏异常：${err?.message || err}`,
      });
    }
  }

  async function runFlowInspectJob(jobId, payload = {}) {
    setFlowFrozen(false);
    const hydrateUntil = Date.now() + 8000;
    let dom = inspectFlowDom();
    while (
      Date.now() < hydrateUntil
      && (dom.readyState !== 'complete' || (!dom.hasPromptInput && !dom.needsLogin && !dom.needsCaptcha && !dom.needsProject && dom.buttons.length === 0))
    ) {
      await sleep(450);
      dom = inspectFlowDom();
    }
    let probe = null;
    if (payload?.probe && !dom.needsLogin && !dom.needsCaptcha && !dom.isHomeDashboard && dom.hasPromptInput) {
      try {
        probe = await probeFlowNewUi(dom);
      } catch (err) {
        probe = { error: err?.message || String(err) };
      }
    }
    postBridgeResult(jobId, {
      ok: true,
      status: 'inspected',
      message: dom.needsLogin
        ? 'Google Flow 未登录'
        : (dom.needsCaptcha
          ? '触发人机验证'
          : (dom.isHomeDashboard
            ? 'Google Flow 当前位于首页（生成时将自动进入项目）'
            : (dom.hasPromptInput ? 'Google Flow 已就绪（检测到项目内提示词输入框）' : '尚未进入 Flow 创作项目'))),
      dom,
      ...(probe ? { probe } : {}),
    });
  }

  async function enterFlowProjectFromHome(jobId, mode, notes, checkCancel) {
    const waitUntilProjectReady = async (maxMs = 10000) => {
      const until = Date.now() + maxMs;
      while (Date.now() < until) {
        checkCancel();
        await sleep(450);
        const cur = inspectFlowDom();
        if (cur.needsCaptcha || cur.needsLogin) return cur;
        if (!cur.isHomeDashboard && cur.hasPromptInput) return cur;
      }
      return inspectFlowDom();
    };

    const tryClickProjectOrNew = async () => {
      // 1) Prefer opening an existing project link so we don't spam empty projects
      const projLink = queryAllDeep('a[href*="/project/"]').find((a) => isElVisible(a) && !isElDisabled(a));
      if (projLink) {
        const res = await clickWithTrustedFallback(
          projLink,
          () => /^\/(?:fx\/)?project\/[^/?#]+/i.test(String(window.location.pathname || '')),
          650,
        );
        notes.push(`homeEnter=existingProject(${res.via})`);
        return await waitUntilProjectReady(10000);
      }
      // 2) Otherwise click "New project" / "新建项目"
      const newProjBtn = findMatchingButton(/(?:新建项目|创建项目|New project|Start creating|Create project)/i);
      if (newProjBtn) {
        const res = await clickWithTrustedFallback(
          newProjBtn,
          () => /^\/(?:fx\/)?project\/[^/?#]+/i.test(String(window.location.pathname || '')),
          650,
        );
        notes.push(`homeEnter=newProject(${res.via})`);
        return await waitUntilProjectReady(10000);
      }
      return null;
    };

    // Step 1: If already seeing project links or "New project" button, click directly
    let dom = await tryClickProjectOrNew();
    if (dom && (!dom.isHomeDashboard || dom.needsCaptcha || dom.needsLogin)) return dom;

    // Step 2: On new Flow home dashboard (spark 快速流程 / grid_view 项目), switch to "项目 / Projects" tab first
    const projectsTab = queryAllDeep('button, [role="tab"], [role="button"]').find((el) => {
      if (!isElVisible(el) || isElDisabled(el)) return false;
      const role = String(el.getAttribute?.('role') || '').toLowerCase();
      const clean = getCleanText(el);
      const aria = normTxt(el.getAttribute?.('aria-label') || '');
      return (role === 'tab' || /grid_view/i.test(normTxt(el.textContent || '')))
        && /^(?:项目|我的项目|Projects?|My projects?)$/i.test(clean || aria);
    });
    if (projectsTab) {
      postBridgeProgress(jobId, '从 Flow 首页切换至项目列表');
      const tRes = await clickWithTrustedFallback(
        projectsTab,
        () => isElSelected(projectsTab)
          || Boolean(queryAllDeep('a[href*="/project/"]').find((a) => isElVisible(a)))
          || Boolean(findMatchingButton(/(?:新建项目|创建项目|New project|Create project)/i)),
        650,
      );
      notes.push(`homeProjectsTab=${tRes.via}`);
      const waitListUntil = Date.now() + 4500;
      while (Date.now() < waitListUntil) {
        checkCancel();
        await sleep(350);
        dom = await tryClickProjectOrNew();
        if (dom) {
          if (!dom.isHomeDashboard || dom.needsCaptcha || dom.needsLogin) return dom;
          break;
        }
        // Check clickable project card buttons on the Projects tab (when Flow uses button cards instead of <a href>)
        const cardBtn = queryAllDeep('button, [role="button"]').find((b) => {
          if (!isElVisible(b) || isElDisabled(b)) return false;
          const r = b.getBoundingClientRect();
          const clean = getCleanText(b);
          return r.top >= 220 && r.width >= 140 && r.height >= 90
            && !/(?:快速流程|项目|学院|查看全部|Quick\s*flows?|Projects?|Academy|See all)/i.test(clean);
        });
        if (cardBtn) {
          const cRes = await clickWithTrustedFallback(
            cardBtn,
            () => /^\/(?:fx\/)?project\/[^/?#]+/i.test(String(window.location.pathname || '')),
            650,
          );
          notes.push(`homeEnter=projectCard(${cRes.via})`);
          dom = await waitUntilProjectReady(10000);
          if (!dom.isHomeDashboard || dom.needsCaptcha || dom.needsLogin) return dom;
          break;
        }
      }
    }

    // Step 3: Fallback — click mode-matched quick flow card ("制作图片" / "制作视频") to enter a dedicated project editor
    const quickFlowRe = mode === 'video'
      ? /(?:制作视频|Turn your idea.*video|Create video)/i
      : /(?:制作图片|Make an image|Create image)/i;
    const quickCard = findMatchingButton(quickFlowRe);
    if (quickCard) {
      postBridgeProgress(jobId, mode === 'video' ? '通过「制作视频」快速流程进入项目' : '通过「制作图片」快速流程进入项目');
      const qRes = await clickWithTrustedFallback(
        quickCard,
        () => /^\/(?:fx\/)?project\/[^/?#]+/i.test(String(window.location.pathname || '')),
        650,
      );
      notes.push(`homeEnter=quickFlow(${qRes.via})`);
      return await waitUntilProjectReady(10000);
    }

    return inspectFlowDom();
  }


  async function ensureDirectFlowComposer(jobId, notes, mode = 'image') {
    let editors = collectPromptInputs();
    // 1) If only the narrow right-hand Flow Agent sidebar is open, collapse it to reveal the bottom composer bar
    if (editors.length && editors.every((e) => e.inRightSidebar)) {
      const closeRightBtn = queryAllDeep('button, [role="button"]').find((b) => isElVisible(b) && !isElDisabled(b) && normTxt(b.textContent || '') === 'right_panel_close');
      if (closeRightBtn) {
        clickControl(closeRightBtn);
        await sleep(750);
        const afterClose = collectPromptInputs();
        const mainCount = afterClose.filter((e) => !e.inRightSidebar).length;
        notes.push(`closedRightPanel(after=${afterClose.length},main=${mainCount})`);
        if (afterClose.length > 0) {
          editors = afterClose;
        } else {
          const reopenBtn = queryAllDeep('button, [role="button"]').find((b) => {
            if (!isElVisible(b) || isElDisabled(b)) return false;
            const t = normTxt(b.textContent || '');
            const a = normTxt(b.getAttribute?.('aria-label') || '');
            return /^(?:right_panel_open|spark|dock_to_left)$/i.test(t) || /(?:智能体|Agent|对话|会话|打开.*面板)/i.test(a);
          });
          if (reopenBtn) {
            clickControl(reopenBtn);
            await sleep(650);
            editors = collectPromptInputs();
            notes.push(`reopenedRightPanel(${editors.length})`);
          }
        }
      }
    }
    if (!editors.length) {
      postBridgeResult(jobId, {
        ok: false,
        status: 'needs_user_action',
        needsUserAction: 'open_project',
        message: '未在当前 Google Flow 页面检测到提示词输入框，已自动展开窗口。请手动进入任意 Flow 项目后重试（本次已附带页面 DOM 摘要）。',
        dom: inspectFlowDom(),
        meta: { notes },
      });
      return null;
    }

    // 2) If the bottom composer is currently in Flow Agent mode (spark toggle selected), turn it OFF to enter Direct Image/Video generation mode
    const findActiveAgentToggle = () => {
      const mainEd = collectPromptInputs()[0]?.el;
      const composer = mainEd?.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"]') || document;
      return [...composer.querySelectorAll('button, [role="button"]')].find((b) => {
        if (!isElVisible(b) || isElDisabled(b) || !isElSelected(b)) return false;
        const t = normTxt(b.textContent || '');
        const a = normTxt(b.getAttribute?.('aria-label') || '');
        return /^(?:Flow\s*智能体|Flow\s*Agent|智能体|Agent)$/i.test(a) || t === 'spark';
      }) || null;
    };
    const agentToggle = findActiveAgentToggle();
    if (agentToggle) {
      postBridgeProgress(jobId, '退出 Flow 智能体模式，切换至直接创作模式');
      clickControl(agentToggle);
      await sleep(500);
      if (findActiveAgentToggle()) {
        const tc = await trustedClickElement(agentToggle);
        notes.push(`agentToggleTrusted=${tc.ok ? 'ok' : tc.error}`);
        await sleep(600);
      }
      notes.push(`exitedAgentMode=${!findActiveAgentToggle()}`);
      editors = collectPromptInputs();
    }

    // 2.5) New Flow 2026 Agent-default composer ("输入 / 直接撰写提示词" + "Agent settings"): enter "/" direct prompt mode if no settingsPill is visible yet
    if (!findComposerSettingsPill(editors)) {
      const mainEd = collectPromptInputs()[0];
      const edEl = mainEd?.el || editors[0]?.el;
      const composer = edEl?.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"]') || null;
      const hintText = `${mainEd?.placeholder || ''} ${mainEd?.ariaLabel || ''}`;
      const hasAgentSettingsBtn = Boolean(composer && [...composer.querySelectorAll('button, [role="button"]')].some((b) =>
        isElVisible(b) && /(?:Agent settings|智能体设置|标准\s*settings_2|Standard\s*settings_2)/i.test(`${normTxt(b.getAttribute?.('aria-label') || '')} ${normTxt(b.textContent || '')}`),
      ));
      if (edEl && (/(?:输入\s*\/|type\s*\/|直接撰写提示词|write\s+a?\s*prompt\s+directly)/i.test(hintText) || hasAgentSettingsBtn)) {
        postBridgeProgress(jobId, '通过 / 菜单切换至直接生图/生视频提示词模式');
        const beforePanes = getVisibleOverlayPanes();
        const typeRes = await trustedTypeElement(edEl, '/');
        await sleep(500);
        const afterPanes = getVisibleOverlayPanes();
        const slashPane = afterPanes.find((p) => !beforePanes.includes(p)) || afterPanes[afterPanes.length - 1] || null;
        if (slashPane) {
          const slashCtrls = collectInteractiveControls(slashPane);
          const targetRe = mode === 'video'
            ? /(?:生成视频|视频|Video|直接撰写提示词|直接.*提示词|Direct\s*prompt|Write.*prompt)/i
            : /(?:生成图片|图片|图像|Image|直接撰写提示词|直接.*提示词|Direct\s*prompt|Write.*prompt)/i;
          const pickedSlash = slashCtrls.find((c) => targetRe.test(`${c.clean} ${c.aria} ${c.raw}`))
            || slashCtrls.find((c) => /(?:提示词|Prompt)/i.test(`${c.clean} ${c.aria} ${c.raw}`));
          if (pickedSlash) {
            const sRes = await clickWithTrustedFallback(
              pickedSlash.el,
              () => !getVisibleOverlayPanes().includes(slashPane) || Boolean(findComposerSettingsPill()),
              450,
            );
            await sleep(350);
            notes.push(`slashDirect=${pickedSlash.clean || pickedSlash.aria || pickedSlash.raw}(${sRes.via},pill=${Boolean(findComposerSettingsPill())})`);
            editors = collectPromptInputs();
          } else {
            notes.push(`slashDirect=noMatch(${slashCtrls.map((c) => c.clean || c.raw).slice(0, 6).join('|')})`);
            await ensureNoBlockingOverlay(notes);
            await clearComposerEditorText(edEl);
          }
        } else {
          notes.push(`slashDirect=noMenu(type=${typeRes.ok ? 'ok' : typeRes.error})`);
          await clearComposerEditorText(edEl);
        }
      }
    }

    return editors;
  }

  async function configureFlowSettingsPopover(jobId, payload, mode, editors, notes) {
    // 3) Switch Image vs Video mode, Aspect Ratio, Output Count (x1..x4), Resolution (1K/2K/4K), and Model via Flow's composer Settings Trigger popover
    postBridgeProgress(jobId, mode === 'video' ? '切换至视频生成模式' : '切换至图片生成模式');
    const wantAspectKey = normalizeAspectKey(payload?.aspectRatio || '');
    const wantModel = normTxt(payload?.model || '');
    const wantCount = Number(payload?.count) > 0 ? Math.max(1, Math.min(4, Math.round(Number(payload.count)))) : 0;
    const wantResolution = normalizeResolutionKey(payload?.resolution || '');
    const findSettingsPill = () => findComposerSettingsPill(editors);

    const modeMatchesControl = (ctrl, targetMode) => {
      const txt = `${ctrl.clean} ${ctrl.aria} ${ctrl.title}`.trim();
      if (targetMode === 'video') {
        if (/^(?:视频|生成视频|文生视频|图生视频|Video|Videos|Create video|Text to Video|Frames to Video)$/i.test(ctrl.clean)) return true;
        if (/^(?:视频|生成视频|Video|Videos)$/i.test(ctrl.aria)) return true;
        if (/(?:videocam|movie|smart_display)/i.test(ctrl.raw) && /(?:视频|Video)/i.test(txt) && ctrl.clean.length <= 16) return true;
        return false;
      }
      if (/^(?:图片|图像|生成图片|文生图|Image|Images|Create image|Text to Image)$/i.test(ctrl.clean)) return true;
      if (/^(?:图片|图像|生成图片|Image|Images)$/i.test(ctrl.aria)) return true;
      if (/(?:image|photo)/i.test(ctrl.raw) && /(?:图片|图像|Image)/i.test(txt) && ctrl.clean.length <= 16) return true;
      return false;
    };

    let popoverButtonsSnapshot = [];
    const settingsPill = findSettingsPill();
    if (settingsPill) {
      const pillLbl = elLabel(settingsPill);
      notes.push(`settingsPill=${pillLbl.slice(0, 56)}`);
      const looksVideo = /(?:视频|Video|Veo|720p|1080p|\d+\s*秒)/i.test(pillLbl);
      const looksImage = /(?:图片|Image|Imagen|Nano Banana)/i.test(pillLbl);
      const needModeSwitch = (mode === 'video' && !looksVideo) || (mode === 'image' && looksVideo && !looksImage);
      const needAspectSwitch = Boolean(wantAspectKey) && !pillAlreadyMatchesAspect(pillLbl, wantAspectKey);
      const needCountSwitch = Boolean(wantCount) && !pillAlreadyMatchesCount(pillLbl, wantCount);
      const needResolutionSwitch = Boolean(wantResolution) && !pillAlreadyMatchesResolution(pillLbl, wantResolution);
      const needModelSwitch = Boolean(wantModel) && !pillLbl.toLowerCase().includes(wantModel.toLowerCase());
      const needOpenPill = needModeSwitch || needAspectSwitch || needCountSwitch || needResolutionSwitch || needModelSwitch;

      if (needOpenPill) {
        const beforePanes = getVisibleOverlayPanes();
        const openRes = await clickWithTrustedFallback(
          settingsPill,
          () => getVisibleOverlayPanes().length > beforePanes.length || settingsPill.getAttribute('aria-expanded') === 'true',
          400,
        );
        notes.push(`pillOpen=${openRes.via}`);

        const getPopRoot = () => {
          const nowPanes = getVisibleOverlayPanes();
          return nowPanes.find((p) => !beforePanes.includes(p)) || nowPanes[nowPanes.length - 1] || null;
        };
        let popRoot = getPopRoot();
        if (popRoot) {
          const initCtrls = collectInteractiveControls(popRoot);
          popoverButtonsSnapshot = initCtrls.slice(0, 24).map((c) => ({
            clean: c.clean.slice(0, 48),
            raw: c.raw.slice(0, 64),
            aria: c.aria.slice(0, 48),
            role: c.role,
            selected: c.selected,
            hasPopup: c.hasPopup,
          }));

          // 3a) Switch Image vs Video mode inside popover
          if (needModeSwitch) {
            const popModeCtrl = initCtrls.find((c) => modeMatchesControl(c, mode));
            if (popModeCtrl) {
              if (!popModeCtrl.selected) {
                const beforePillTxt = elLabel(settingsPill);
                const mRes = await clickWithTrustedFallback(
                  popModeCtrl.el,
                  () => isElSelected(popModeCtrl.el) || elLabel(findSettingsPill() || settingsPill) !== beforePillTxt,
                  420,
                );
                notes.push(`popMode=${popModeCtrl.clean || popModeCtrl.raw}(${mRes.via})`);
              } else {
                notes.push(`popMode=${popModeCtrl.clean || popModeCtrl.raw}(already)`);
              }
              await sleep(350);
            } else {
              notes.push('popMode=notFound');
            }
          }

          // Re-read popover controls after mode switch (Angular re-renders aspect ratios & models)
          popRoot = getPopRoot() || popRoot;
          const postModeCtrls = collectInteractiveControls(popRoot);

          // 3b) Switch Aspect Ratio inside popover (direct toggle OR nested dropdown)
          if (wantAspectKey) {
            const arCtrl = postModeCtrls.find((c) => matchesAspectControl(c, wantAspectKey));
            if (arCtrl) {
              if (!arCtrl.selected) {
                const beforePillTxt = elLabel(findSettingsPill() || settingsPill);
                const arRes = await clickWithTrustedFallback(
                  arCtrl.el,
                  () => isElSelected(arCtrl.el) || elLabel(findSettingsPill() || settingsPill) !== beforePillTxt,
                  350,
                );
                notes.push(`aspect=${wantAspectKey}(${arRes.via})`);
              } else {
                notes.push(`aspect=${wantAspectKey}(already)`);
              }
            } else {
              const arTrigger = postModeCtrls.find((c) =>
                (c.hasPopup && /(?:crop_|16:9|9:16|1:1|4:3|3:4|横向|纵向|方形|比例|Aspect|Landscape|Portrait)/i.test(`${c.clean} ${c.raw} ${c.aria}`))
                || (c.hasPopup && /(?:crop_)/i.test(c.raw)),
              );
              if (arTrigger) {
                const panesBeforeAr = getVisibleOverlayPanes();
                await clickWithTrustedFallback(
                  arTrigger.el,
                  () => getVisibleOverlayPanes().length > panesBeforeAr.length || arTrigger.el.getAttribute?.('aria-expanded') === 'true',
                  380,
                );
                const panesAfterAr = getVisibleOverlayPanes();
                const arMenu = panesAfterAr.find((p) => !panesBeforeAr.includes(p)) || panesAfterAr[panesAfterAr.length - 1];
                if (arMenu && arMenu !== popRoot) {
                  const arOpts = collectInteractiveControls(arMenu);
                  const pickedAr = arOpts.find((o) => matchesAspectControl(o, wantAspectKey));
                  if (pickedAr) {
                    const pickRes = await clickWithTrustedFallback(pickedAr.el, () => !getVisibleOverlayPanes().includes(arMenu) || isElSelected(pickedAr.el), 350);
                    notes.push(`aspect=${wantAspectKey}(drop:${pickRes.via})`);
                  } else {
                    notes.push(`aspect=${wantAspectKey}(dropNotFound:${arOpts.map((o) => o.clean || o.raw).slice(0, 6).join('|')})`);
                    await trustedEscape();
                    await sleep(200);
                  }
                } else {
                  notes.push(`aspect=${wantAspectKey}(notFound:${postModeCtrls.map((c) => c.clean || c.raw).slice(0, 8).join('|')})`);
                }
              } else {
                notes.push(`aspect=${wantAspectKey}(notFound:${postModeCtrls.map((c) => c.clean || c.raw).slice(0, 8).join('|')})`);
              }
            }
          }

          // 3b-2) Switch Output Count (x1 / x2 / x3 / x4) inside popover (direct toggle OR nested dropdown)
          if (wantCount) {
            const countCtrls = collectInteractiveControls(getPopRoot() || popRoot);
            const directCount = countCtrls.find((c) => !c.hasPopup && matchesCountControl(c, wantCount));
            if (directCount) {
              if (!directCount.selected) {
                const beforePillTxt = elLabel(findSettingsPill() || settingsPill);
                const cRes = await clickWithTrustedFallback(
                  directCount.el,
                  () => isElSelected(directCount.el) || elLabel(findSettingsPill() || settingsPill) !== beforePillTxt,
                  350,
                );
                notes.push(`count=x${wantCount}(${cRes.via})`);
              } else {
                notes.push(`count=x${wantCount}(already)`);
              }
            } else {
              const countTrigger = countCtrls.find((c) =>
                c.hasPopup
                && /(?:(?:^|\s)[x×][1234](?:\s|$)|数量|输出|输出数量|每次生成|Outputs?|Count)/i.test(`${c.clean} ${c.raw} ${c.aria}`)
                && !/(?:crop_|16:9|9:16|1:1|4:3|3:4|720p|1080p|4k|\d+\s*秒|Nano Banana|Imagen|Veo|Omni)/i.test(`${c.clean} ${c.raw} ${c.aria}`),
              );
              if (countTrigger) {
                const panesBeforeCnt = getVisibleOverlayPanes();
                await clickWithTrustedFallback(
                  countTrigger.el,
                  () => getVisibleOverlayPanes().length > panesBeforeCnt.length || countTrigger.el.getAttribute?.('aria-expanded') === 'true',
                  380,
                );
                const panesAfterCnt = getVisibleOverlayPanes();
                const cntMenu = panesAfterCnt.find((p) => !panesBeforeCnt.includes(p)) || panesAfterCnt[panesAfterCnt.length - 1];
                if (cntMenu && cntMenu !== popRoot) {
                  const cntOpts = collectInteractiveControls(cntMenu);
                  const pickedCnt = cntOpts.find((o) => matchesCountControl(o, wantCount));
                  if (pickedCnt) {
                    const pickRes = await clickWithTrustedFallback(pickedCnt.el, () => !getVisibleOverlayPanes().includes(cntMenu) || isElSelected(pickedCnt.el), 350);
                    notes.push(`count=x${wantCount}(drop:${pickRes.via})`);
                  } else {
                    notes.push(`count=x${wantCount}(dropNotFound:${cntOpts.map((o) => o.clean || o.raw).slice(0, 6).join('|')})`);
                    await trustedEscape();
                    await sleep(200);
                  }
                } else {
                  notes.push(`count=x${wantCount}(noMenu)`);
                }
              } else {
                notes.push(`count=x${wantCount}(notFound:${countCtrls.map((c) => c.clean || c.raw).slice(0, 8).join('|')})`);
              }
            }
          }

          // 3b-3) Switch Resolution (1K / 2K / 4K) inside popover (direct toggle OR nested dropdown)
          if (wantResolution) {
            const resCtrls = collectInteractiveControls(getPopRoot() || popRoot);
            const directRes = resCtrls.find((c) => !c.hasPopup && matchesResolutionControl(c, wantResolution));
            if (directRes) {
              if (!directRes.selected) {
                const beforePillTxt = elLabel(findSettingsPill() || settingsPill);
                const rRes = await clickWithTrustedFallback(
                  directRes.el,
                  () => isElSelected(directRes.el) || elLabel(findSettingsPill() || settingsPill) !== beforePillTxt,
                  350,
                );
                notes.push(`resolution=${wantResolution}(${rRes.via})`);
              } else {
                notes.push(`resolution=${wantResolution}(already)`);
              }
            } else {
              const resTrigger = resCtrls.find((c) =>
                c.hasPopup
                && /(?:1k|2k|4k|分辨率|清晰度|画质|Resolution|Quality)/i.test(`${c.clean} ${c.raw} ${c.aria}`)
                && !/(?:crop_|16:9|9:16|1:1|4:3|3:4|Nano Banana|Imagen|Veo|Omni)/i.test(`${c.clean} ${c.raw} ${c.aria}`),
              );
              if (resTrigger) {
                const panesBeforeRes = getVisibleOverlayPanes();
                await clickWithTrustedFallback(
                  resTrigger.el,
                  () => getVisibleOverlayPanes().length > panesBeforeRes.length || resTrigger.el.getAttribute?.('aria-expanded') === 'true',
                  380,
                );
                const panesAfterRes = getVisibleOverlayPanes();
                const resMenu = panesAfterRes.find((p) => !panesBeforeRes.includes(p)) || panesAfterRes[panesAfterRes.length - 1];
                if (resMenu && resMenu !== popRoot) {
                  const resOpts = collectInteractiveControls(resMenu);
                  const pickedRes = resOpts.find((o) => matchesResolutionControl(o, wantResolution));
                  if (pickedRes) {
                    const pickRes = await clickWithTrustedFallback(pickedRes.el, () => !getVisibleOverlayPanes().includes(resMenu) || isElSelected(pickedRes.el), 350);
                    notes.push(`resolution=${wantResolution}(drop:${pickRes.via})`);
                  } else {
                    notes.push(`resolution=${wantResolution}(dropNotFound:${resOpts.map((o) => o.clean || o.raw).slice(0, 6).join('|')})`);
                    await trustedEscape();
                    await sleep(200);
                  }
                } else {
                  notes.push(`resolution=${wantResolution}(noMenu)`);
                }
              } else {
                notes.push(`resolution=${wantResolution}(notInSettingsPopover)`);
              }
            }
          }

          // 3c) Switch Model inside popover (direct button OR nested model dropdown)
          if (wantModel) {
            const modelPat = new RegExp(wantModel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[\\s\\-_]*'), 'i');
            const modelTokens = wantModel.toLowerCase().split(/[\s\-_]+/).filter(Boolean);
            const matchesWantedModel = (o) => {
              const hay = `${o.clean} ${o.aria} ${o.raw}`.trim();
              if (modelPat.test(hay)) return true;
              const low = hay.toLowerCase();
              if (low.includes(wantModel.toLowerCase())) return true;
              return modelTokens.length >= 2 && modelTokens.every((t) => low.includes(t));
            };
            const isNonModelDropdown = (c) => /(?:crop_|16:9|9:16|1:1|4:3|3:4|横向|纵向|方形|比例|Aspect|Landscape|Portrait|^\s*x[124]\s*$|720p|1080p|4k|\d+\s*(?:秒|s\b)|质量|分辨率|时长|数量|Count|Resolution|Duration)/i.test(`${c.clean} ${c.raw} ${c.aria}`);
            const freshCtrls = collectInteractiveControls(getPopRoot() || popRoot);
            const directModel = freshCtrls.find((c) => !c.hasPopup && !isNonModelDropdown(c) && matchesWantedModel(c) && !/(?:设置触发器|Settings)/i.test(c.aria));
            if (directModel) {
              if (!directModel.selected) {
                const mdRes = await clickWithTrustedFallback(directModel.el, () => isElSelected(directModel.el), 350);
                notes.push(`model=${directModel.clean.slice(0, 32)}(${mdRes.via})`);
              } else {
                notes.push(`model=${directModel.clean.slice(0, 32)}(already)`);
              }
            } else {
              // Open nested model dropdown trigger inside popover (strictly excluding aspect/count/resolution dropdowns)
              const modelTrigger = freshCtrls.find((c) =>
                !isNonModelDropdown(c) && /(?:Nano Banana|Imagen|Veo|Omni|Flash|Pro|Ultra|模型|Model)/i.test(`${c.clean} ${c.raw} ${c.aria}`),
              ) || freshCtrls.find((c) =>
                !isNonModelDropdown(c) && (c.hasPopup || /(?:arrow_drop_down|keyboard_arrow_down|expand_more|unfold_more)/i.test(c.raw)),
              );
              if (modelTrigger) {
                const panesBeforeDrop = getVisibleOverlayPanes();
                const dropRes = await clickWithTrustedFallback(
                  modelTrigger.el,
                  () => getVisibleOverlayPanes().length > panesBeforeDrop.length || modelTrigger.el.getAttribute?.('aria-expanded') === 'true',
                  400,
                );
                const panesAfterDrop = getVisibleOverlayPanes();
                const listPane = panesAfterDrop.find((p) => !panesBeforeDrop.includes(p)) || panesAfterDrop[panesAfterDrop.length - 1];
                if (listPane && listPane !== popRoot) {
                  const opts = collectInteractiveControls(listPane);
                  const picked = opts.find(matchesWantedModel);
                  if (picked) {
                    const pickRes = await clickWithTrustedFallback(
                      picked.el,
                      () => !getVisibleOverlayPanes().includes(listPane) || isElSelected(picked.el),
                      350,
                    );
                    notes.push(`model=${picked.clean.slice(0, 32)}(drop:${dropRes.via},pick:${pickRes.via})`);
                  } else {
                    notes.push(`model=${wantModel}(dropNotFound:${opts.map((o) => o.clean || o.raw).slice(0, 8).join('|')})`);
                    await trustedEscape();
                    await sleep(200);
                  }
                } else {
                  notes.push(`modelDrop=${dropRes.via}(noMenu)`);
                }
              } else {
                notes.push(`model=${wantModel}(noTrigger)`);
              }
            }
          }

          // 3d) Close popover cleanly
          await ensureNoBlockingOverlay(notes);
        } else {
          notes.push('pillPopover=notOpened');
        }
      }

      // 3e) Post-switch verification guard: never waste credits submitting wrong media type!
      const updatedPillLbl = elLabel(findSettingsPill() || settingsPill);
      if (updatedPillLbl !== pillLbl) notes.push(`settingsPillAfter=${updatedPillLbl.slice(0, 56)}`);
      const nowLooksVideo = /(?:视频|Video|Veo|720p|1080p|\d+\s*秒)/i.test(updatedPillLbl);
      const nowLooksImageOnly = /(?:Nano Banana|Imagen|图片|Image)/i.test(updatedPillLbl) && !nowLooksVideo;
      if (mode === 'video' && nowLooksImageOnly) {
        postBridgeResult(jobId, {
          ok: false,
          status: 'mode_switch_failed',
          error: `未能从图片模式切换至视频模式（当前设置仍为：${updatedPillLbl}），已中止提交以免误消耗生图额度。`,
          meta: { notes, popoverButtons: popoverButtonsSnapshot },
        });
        return false;
      }
      if (mode === 'image' && nowLooksVideo && !/(?:图片|Image|Imagen|Nano Banana)/i.test(updatedPillLbl)) {
        postBridgeResult(jobId, {
          ok: false,
          status: 'mode_switch_failed',
          error: `未能从视频模式切换至图片模式（当前设置仍为：${updatedPillLbl}），已中止提交以免误消耗生视频额度。`,
          meta: { notes, popoverButtons: popoverButtonsSnapshot },
        });
        return false;
      }
    } else {
      // Fallback for Flow layouts without settingsPill: look for mode tabs ONLY inside composer
      const curEd = collectPromptInputs()[0]?.el || editors[0]?.el;
      const composer = curEd?.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"]') || null;
      const composerCtrls = composer ? collectInteractiveControls(composer) : [];
      const modeCtrl = composerCtrls.find((c) => modeMatchesControl(c, mode));
      if (modeCtrl) {
        if (!modeCtrl.selected) {
          const mRes = await clickWithTrustedFallback(modeCtrl.el, () => isElSelected(modeCtrl.el), 350);
          notes.push(`modeBtn=${modeCtrl.clean || modeCtrl.raw}(${mRes.via})`);
        } else {
          notes.push(`modeBtn=${modeCtrl.clean || modeCtrl.raw}(already)`);
        }
      }
    }

    return true;
  }

  async function prepareFlowReferencesAndSubmit(jobId, payload, promptText, editors, notes) {
    // Clear any stale reference chips left over from a previous interrupted run before attaching new reference images
    const preAttachEditor = collectPromptInputs()[0]?.el || editors[0]?.el;
    {
      const composer = preAttachEditor?.closest?.('flow-base-prompt-box, [class*="prompt-box"], [class*="composer"]') || null;
      if (composer) {
        const staleChips = [...composer.querySelectorAll('button, [role="button"]')].filter((b) => {
          if (!isElVisible(b) || isElDisabled(b)) return false;
          const a = normTxt(b.getAttribute?.('aria-label') || '');
          const t = normTxt(b.textContent || '');
          return t === 'cancel' && /^(?:素材|参考图|Asset|Reference|Image)$/i.test(a);
        });
        for (const chip of staleChips.slice(0, 6)) {
          clickControl(chip);
          await sleep(180);
          if (chip.isConnected && isElVisible(chip)) {
            await trustedClickElement(chip);
            await sleep(220);
          }
        }
        if (staleChips.length) notes.push(`clearedStaleRefs=${staleChips.length}`);
      }
    }
    // Optional reference images (must settle BEFORE taking baselineMedia so uploaded ref thumbnails are excluded from generated outputs)
    const refSignatures = [];
    if (Array.isArray(payload?.referenceImages) && payload.referenceImages.length) {
      for (const ref of payload.referenceImages) {
        const sig = await computeImageSignatureFromBase64(ref?.dataBase64, ref?.mimeType);
        if (sig) refSignatures.push(sig);
      }
      postBridgeProgress(jobId, `上传 ${payload.referenceImages.length} 张参考图`);
      const att = await attachReferenceImages(payload.referenceImages, preAttachEditor, notes, refSignatures);
      if (att.warning) notes.push(att.warning);
      else if (att.attached) notes.push(`attachedRefs=${att.attached}(${att.method || 'ok'})`);
      if (!att.attached) {
        postBridgeResult(jobId, {
          ok: false,
          status: 'reference_attach_failed',
          error: `未能成功挂载参考图（${att.warning || '未找到上传入口或上传未确认'}），已中止提交以免误退化为纯文生图/文生视频白消耗额度。`,
          dom: inspectFlowDom(),
          meta: { notes },
        });
        return null;
      }
    }

    // Guarantee no leftover backdrop/popover blocks the prompt box or submit button
    await ensureNoBlockingOverlay(notes);

    // Snapshot existing media & existing in-grid error cards BEFORE clicking generate
    const baselineMedia = collectFlowMedia();
    const baselineSrcs = new Set(baselineMedia.map((m) => m.src));
    const baselineErrors = collectGenerationErrorEntries();
    const baselineErrorEls = new Set(baselineErrors.map((e) => e.el));
    const baselineErrorCount = baselineErrors.length;

    // 4) Re-locate active editor & fill prompt
    const activeEditor = collectPromptInputs()[0]?.el || editors[0].el;
    postBridgeProgress(jobId, '填写提示词并提交生成');
    const mwFill = callFlowMainWorld('fill', { text: promptText });
    if (mwFill?.ok) {
      notes.push(`fill=main:${mwFill.method}`);
    } else {
      const fillRes = await fillPromptEditor(activeEditor, promptText);
      notes.push(`fill=${fillRes?.framework || '?'}:${fillRes?.method || '?'}`);
    }
    await sleep(450);

    // Wait up to 1.5s for submit button to become enabled
    let submitBtn = findGenerateSubmitButton(activeEditor);
    const waitEnableUntil = Date.now() + 1500;
    while ((!submitBtn || isElDisabled(submitBtn)) && Date.now() < waitEnableUntil) {
      await sleep(150);
      submitBtn = findGenerateSubmitButton(activeEditor);
    }

    const readEditorText = (el) => {
      const tag = String(el?.tagName || '').toLowerCase();
      return normTxt(tag === 'textarea' || tag === 'input' ? (el.value || '') : (el?.textContent || ''));
    };
    const submitAt = Date.now();
    const isSubmitted = () => {
      if (hasBlockingOverlay()) return false;
      const curTxt = readEditorText(activeEditor);
      if (!curTxt || curTxt !== normTxt(promptText)) return true;
      const curSubmit = findGenerateSubmitButton(activeEditor);
      if (curSubmit && isElDisabled(curSubmit)) return true;
      return false;
    };

    // 5) Primary submit: browser-native isTrusted:true click via chrome.debugger (required by Google Flow)
    if (submitBtn) {
      await ensureNoBlockingOverlay(notes);
      const tc = await trustedClickElement(submitBtn);
      notes.push(tc.ok ? `trustedClick=ok(${tc.x},${tc.y},hit=${tc.hitTag})` : `trustedClick=err:${tc.error}`);
      await sleep(1000);
      if (isSubmitted()) notes.push('submittedBy=trustedClick');
    }

    // 6) Backup submit: browser-native isTrusted:true Enter keystroke on editor
    if (!isSubmitted()) {
      await ensureNoBlockingOverlay(notes);
      const te = await trustedEnterElement(activeEditor);
      notes.push(te.ok ? `trustedEnter=ok(${te.x},${te.y})` : `trustedEnter=err:${te.error}`);
      await sleep(1000);
      if (isSubmitted()) notes.push('submittedBy=trustedEnter');
    }

    return { refSignatures, baselineSrcs, baselineErrorEls, baselineErrorCount, submitAt };
  }

  async function pollAndUploadFlowOutputs({ jobId, mode, notes, deadline, startedAt = Date.now(), wantCount = 0, wantResolution = '', checkCancel, refSignatures, baselineSrcs, baselineErrorEls, baselineErrorCount, submitAt }) {
    // Helper for image mode (2K/4K): open card menu/detail view, trigger Flow's Download / Upscale 2K/4K flow, and intercept the high-res binary
    const captureHighResImageFromCard = async (cardImg, resKey) => {
      const minEdge = resKey === '4k' ? 3000 : (resKey === '2k' ? 1900 : 0);
      if (!minEdge || !cardImg?.el || !cardImg.el.isConnected) return null;
      if (Math.max(Number(cardImg.width || 0), Number(cardImg.height || 0)) >= minEdge) {
        notes.push(`highResAlready=${cardImg.width}x${cardImg.height}`);
        return null;
      }
      postBridgeProgress(jobId, `正在通过 Flow 详情页获取 ${resKey.toUpperCase()} 高清图`);
      const armAt = Date.now();
      callFlowMainWorld('armDownloadCapture', { ttlMs: 120000 });
      try {
        const cardHost = cardImg.el.closest?.('[class*="card"], [class*="tile"], [class*="item"], [class*="media"], figure, article') || cardImg.el.parentElement?.parentElement || cardImg.el;
        await trustedHoverElement(cardImg.el);
        await sleep(450);

        const findDownloadOrUpscaleBtn = (root) => {
          const ctrls = collectInteractiveControls(root);
          return ctrls.find((c) => /(?:^download$|下载|Download|导出|Export)/i.test(`${c.clean} ${c.aria} ${c.raw}`) && !/(?:应用|App)/i.test(`${c.clean} ${c.aria}`))
            || ctrls.find((c) => /(?:放大|超分|高清|Upscale|\b4k\b|\b2k\b)/i.test(`${c.clean} ${c.aria} ${c.raw}`));
        };

        let triggerBtn = findDownloadOrUpscaleBtn(cardHost);
        if (!triggerBtn) {
          // Open image detail view / lightbox
          await trustedClickElement(cardImg.el);
          await sleep(900);
          triggerBtn = findDownloadOrUpscaleBtn(document.body);
          if (!triggerBtn) {
            // Check overflow menu ("more_vert" / "更多") inside detail view
            const moreBtn = collectInteractiveControls(document.body).find((c) =>
              /(?:^more_vert$|^more_horiz$|更多|More options|More actions)/i.test(`${c.clean} ${c.aria} ${c.raw}`),
            );
            if (moreBtn) {
              const beforeMore = getVisibleOverlayPanes();
              await clickWithTrustedFallback(moreBtn.el, () => getVisibleOverlayPanes().length > beforeMore.length, 400);
              const morePanes = getVisibleOverlayPanes();
              const morePop = morePanes.find((p) => !beforeMore.includes(p)) || morePanes[morePanes.length - 1] || null;
              if (morePop) triggerBtn = findDownloadOrUpscaleBtn(morePop);
            }
          }
        }

        if (!triggerBtn) {
          notes.push(`highRes=${resKey}:noTriggerBtn`);
          return null;
        }

        const beforePanes = getVisibleOverlayPanes();
        const openRes = await clickWithTrustedFallback(
          triggerBtn.el,
          () => getVisibleOverlayPanes().length > beforePanes.length
            || (callFlowMainWorld('checkDownloadCapture', { since: armAt })?.captured?.length || 0) > 0,
          480,
        );
        notes.push(`highResTrigger=${(triggerBtn.clean || triggerBtn.aria || triggerBtn.raw).slice(0, 32)}(${openRes.via})`);

        const afterPanes = getVisibleOverlayPanes();
        const resPane = afterPanes.find((p) => !beforePanes.includes(p)) || afterPanes[afterPanes.length - 1] || null;
        if (resPane) {
          const resOpts = collectInteractiveControls(resPane);
          const picked = resOpts.find((o) => matchesResolutionControl(o, resKey))
            || resOpts.find((o) => /(?:放大|超分|Upscale|原始|Original|高分辨率|High)/i.test(`${o.clean} ${o.aria} ${o.raw}`));
          if (picked) {
            const pRes = await clickWithTrustedFallback(
              picked.el,
              () => !getVisibleOverlayPanes().includes(resPane)
                || (callFlowMainWorld('checkDownloadCapture', { since: armAt })?.captured?.length || 0) > 0,
              480,
            );
            notes.push(`highResPick=${(picked.clean || picked.aria || picked.raw).slice(0, 36)}(${pRes.via})`);
          } else {
            notes.push(`highResMenuNoMatch=${resOpts.map((o) => o.clean || o.raw).slice(0, 6).join('|')}`);
          }
        }

        // Wait up to 75s (bounded by job deadline) for Flow to finish 2K/4K upscale & fire download or swap high-res image
        const waitUntil = Math.min(deadline, Date.now() + 75000);
        let bestUrl = '';
        let bestFallbackUrls = [];
        while (Date.now() < waitUntil) {
          checkCancel();
          const capState = callFlowMainWorld('checkDownloadCapture', { since: armAt }) || {};
          const captured = Array.isArray(capState.captured) ? capState.captured : [];
          const blobs = Array.isArray(capState.blobs) ? capState.blobs : [];
          const sniffed = Array.isArray(capState.sniffed) ? capState.sniffed : [];
          if (captured.length) {
            bestUrl = captured[captured.length - 1].href;
            bestFallbackUrls = [
              ...blobs.map((b) => b.url),
              ...sniffed.map((s) => s.url),
            ];
            notes.push(`highResCaptured=anchor(${bestUrl.slice(0, 36)})`);
            break;
          }
          if (blobs.length && (Date.now() - armAt) >= 1200) {
            const bigBlob = [...blobs].reverse().find((b) => Number(b.size || 0) >= 120000) || blobs[blobs.length - 1];
            if (bigBlob?.url) {
              bestUrl = bigBlob.url;
              bestFallbackUrls = sniffed.map((s) => s.url);
              notes.push(`highResCaptured=blob(${bigBlob.size || 0}B)`);
              break;
            }
          }
          const bigImg = collectFlowMedia().find((m) =>
            m.kind === 'image'
            && m.complete
            && m.src !== cardImg.src
            && Math.max(Number(m.width || 0), Number(m.height || 0)) >= minEdge,
          );
          if (bigImg) {
            bestUrl = bigImg.src;
            notes.push(`highResCaptured=detailImg(${bigImg.width}x${bigImg.height})`);
            break;
          }
          // If no upscale spinner/progress is active and >10s passed without download trigger, stop waiting early
          const hasBusy = Boolean(queryAllDeep('[role="progressbar"], mat-spinner, mat-progress-spinner, [class*="spinner"], [class*="upscal"]').some((el) => isElVisible(el)));
          if (!hasBusy && (Date.now() - armAt) >= 10000) {
            if (sniffed.length) {
              bestUrl = sniffed[sniffed.length - 1].url;
              notes.push('highResCaptured=sniffed');
            }
            break;
          }
          await sleep(600);
        }

        if (bestUrl) {
          const cap = await captureMediaBytes({ kind: 'image', src: bestUrl }, { fallbackUrls: bestFallbackUrls });
          if (cap.ok && cap.buffer && cap.buffer.byteLength > 0) {
            return cap;
          }
          notes.push(`highResFetchErr=${cap.error || '?'}`);
        } else {
          notes.push(`highRes=${resKey}:noDownloadFired`);
        }
        return null;
      } finally {
        callFlowMainWorld('disarmDownloadCapture');
        try {
          await ensureNoBlockingOverlay(notes);
          await ensureOnProjectHome(notes);
        } catch { /* ignore */ }
      }
    };

    // Helper for video mode: check if a newly appeared <img> belongs to a completed Flow video card (e.g. play_circle poster)
    const isVideoCardImg = (imgItem) => {
      if (!imgItem?.el || !imgItem.el.isConnected) return false;
      let cur = imgItem.el;
      for (let d = 0; d < 5 && cur; d++) {
        const txt = normTxt(cur.textContent || '');
        if (/(?:play_circle|play_arrow|smart_display|videocam|\b\d:\d{2}\b|veo)/i.test(txt)) return true;
        if (cur.querySelector?.('[aria-label*="视频"], [aria-label*="Video"], [aria-label*="播放"], [aria-label*="Play"]')) return true;
        cur = cur.parentElement;
      }
      return (Date.now() - submitAt) >= 18000 && /flow\.google\.com\/asb\//i.test(imgItem.src || '');
    };

    // Helper for video mode: hover or click a completed video card to mount <video>, capture bytes while open, then return to grid
    const captureVideoFromCard = async (cardImg) => {
      const cardEl = cardImg.el;
      if (!cardEl || !cardEl.isConnected) return null;
      const cardHost = cardEl.closest?.('[class*="card"], [class*="tile"], [class*="item"], [class*="media"], figure, article') || cardEl.parentElement?.parentElement || cardEl;
      const openAt = Date.now();

      // Step A: Hover (synthetic + native CDP mouseMoved) to see if Flow mounts inline preview <video>
      try {
        cardHost.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
        cardHost.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        cardHost.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      } catch { /* ignore */ }
      await trustedHoverElement(cardEl);
      await sleep(1400);
      let vids = collectFlowMedia().filter((m) => m.kind === 'video' && !baselineSrcs.has(m.src));
      if (vids.length) {
        const fallbackUrls = callFlowMainWorld('getVideoCandidates', { since: submitAt })?.urls || [];
        const cap = await captureMediaBytes(vids[0], { fallbackUrls });
        if (cap.ok && cap.buffer) {
          notes.push('videoCaptured=hover');
          return { item: vids[0], cap };
        }
      }

      // Step B: Click the card / play_circle icon to open Flow's video player lightbox/detail page
      const beforeUrl = String(window.location.href || '');
      const playIcon = [...cardHost.querySelectorAll('mat-icon, button, [role="button"]')].find((el) =>
        isElVisible(el) && /(?:play_circle|play_arrow|smart_display)/i.test(normTxt(el.textContent || '')),
      );
      const clickTarget = playIcon || cardEl;
      const clickRes = await trustedClickElement(clickTarget);
      notes.push(`videoCardClick=${clickRes.ok ? 'ok' : clickRes.error}`);
      const waitVidUntil = Date.now() + 5500;
      let foundVid = null;
      let extraUrls = [];
      while (Date.now() < waitVidUntil) {
        checkCancel();
        await sleep(450);
        const curVids = collectFlowMedia().filter((m) => m.kind === 'video' && !baselineSrcs.has(m.src));
        if (curVids.length) {
          foundVid = curVids.find((v) => v.readyState >= 1 || /^https:|^blob:/i.test(v.src)) || curVids[0];
          if (foundVid.src) break;
        }
        extraUrls = callFlowMainWorld('getVideoCandidates', { since: openAt })?.urls || [];
        if (extraUrls.length && Date.now() - openAt > 2000) break;
      }
      // If single click didn't open player yet, try clicking the image/card again (handles selection-first or double-click grids)
      if (!foundVid && String(window.location.href || '') === beforeUrl && isElVisible(cardEl)) {
        await trustedClickElement(cardEl);
        await sleep(160);
        await trustedClickElement(cardEl);
        const waitVid2 = Date.now() + 4000;
        while (Date.now() < waitVid2) {
          checkCancel();
          await sleep(450);
          const curVids = collectFlowMedia().filter((m) => m.kind === 'video' && !baselineSrcs.has(m.src));
          if (curVids.length) {
            foundVid = curVids.find((v) => v.readyState >= 1 || /^https:|^blob:/i.test(v.src)) || curVids[0];
            if (foundVid.src) break;
          }
        }
      }

      const allFallbackUrls = [
        ...(callFlowMainWorld('getVideoCandidates', { since: openAt })?.urls || []),
        ...(callFlowMainWorld('getVideoCandidates', { since: submitAt })?.urls || []),
      ];
      let captured = null;
      if (foundVid) {
        const cap = await captureMediaBytes(foundVid, { fallbackUrls: allFallbackUrls });
        if (cap.ok && cap.buffer) {
          notes.push(`videoCaptured=detail(${foundVid.src.slice(0, 32)})`);
          captured = { item: foundVid, cap };
        } else {
          notes.push(`videoDetailCapErr=${cap.error || '?'}`);
        }
      } else if (allFallbackUrls.length) {
        const cap = await captureMediaBytes({ kind: 'video', src: allFallbackUrls[0] }, { fallbackUrls: allFallbackUrls.slice(1) });
        if (cap.ok && cap.buffer) {
          notes.push('videoCaptured=netSniff');
          captured = { item: { kind: 'video', src: allFallbackUrls[0] }, cap };
        }
      }

      // Cleanly exit player lightbox / detail / edit route back to project grid
      try {
        await ensureOnProjectHome(notes);
        if (hasBlockingOverlay()) {
          await ensureNoBlockingOverlay(notes);
        } else if (!isOnProjectGridHome()) {
          const closeBtn = queryAllDeep('button, [role="button"]').find((b) =>
            isElVisible(b) && !isElDisabled(b)
            && /^(?:close|关闭|Close)$/i.test(getCleanText(b) || normTxt(b.textContent || ''))
            && !/(?:清除提示|添加素材)/i.test(normTxt(b.getAttribute?.('aria-label') || '')),
          );
          if (closeBtn) {
            await trustedClickElement(closeBtn);
            await sleep(400);
          } else {
            await trustedEscape();
            await sleep(400);
          }
        }
      } catch { /* ignore */ }

      return captured;
    };


    // Poll for newly generated output
    const targetCount = wantCount > 0 ? Math.max(1, Math.min(4, Math.round(wantCount))) : 1;
    let lastPingAt = Date.now();
    let capturedItems = [];
    let preCapturedMedia = [];
    let firstVideoCapturedAt = 0;
    const attemptedVideoCards = new Set();
    const collectFreshSettled = () => collectFlowMedia().filter((m) => {
      if (baselineSrcs.has(m.src)) return false;
      if (mode === 'video') return m.kind === 'video';
      if (!(m.kind === 'image' && m.complete && Math.max(m.width, m.height) >= 160)) return false;
      if (refSignatures.length && matchesAnyRefSignature(m.el, refSignatures)) {
        baselineSrcs.add(m.src);
        notes.push(`skippedUploadedRef(${m.width}x${m.height})`);
        return false;
      }
      return true;
    });
    while (Date.now() < deadline) {
      checkCancel();
      await sleep(1200);
      if (detectFlowCaptcha()) {
        return postBridgeResult(jobId, {
          ok: false,
          status: 'needs_user_action',
          needsUserAction: 'captcha',
          message: '生成过程中触发了 Google Flow 人机验证，已自动展开 Flow 窗口，请手动验证后重试。',
          dom: inspectFlowDom(),
        });
      }
      const toastErr = detectNewGenerationError(baselineErrorEls, baselineErrorCount);
      if (toastErr) {
        return postBridgeResult(jobId, {
          ok: false,
          status: 'generation_error',
          error: `Google Flow 返回错误提示：${toastErr}`,
          meta: { notes },
        });
      }
      const nowMedia = collectFlowMedia();
      if (refSignatures.length) {
        for (const m of nowMedia) {
          if (m.kind === 'image' && m.complete && !baselineSrcs.has(m.src) && matchesAnyRefSignature(m.el, refSignatures)) {
            baselineSrcs.add(m.src);
            notes.push(`skippedUploadedRef(${m.width}x${m.height})`);
          }
        }
      }
      const fresh = nowMedia.filter((m) => {
        if (baselineSrcs.has(m.src)) return false;
        if (mode === 'video') return m.kind === 'video' && (m.readyState >= 1 || /^https:|^blob:/i.test(m.src));
        return m.kind === 'image' && m.complete && Math.max(m.width, m.height) >= 160;
      });
      if (fresh.length) {
        postBridgeProgress(jobId, `检测到 ${fresh.length} 个新产物，等待高清加载`);
        await sleep(1800);
        let settled = collectFreshSettled();
        // When count > 1, Flow may finish outputs staggered across several seconds; wait briefly for remaining items
        if (targetCount > 1 && settled.length < targetCount) {
          const batchDeadline = Math.min(deadline, Date.now() + 12000);
          let lastGrowAt = Date.now();
          let lastLen = settled.length;
          while (Date.now() < batchDeadline && settled.length < targetCount) {
            checkCancel();
            await sleep(1000);
            settled = collectFreshSettled();
            if (settled.length > lastLen) {
              lastLen = settled.length;
              lastGrowAt = Date.now();
              postBridgeProgress(jobId, `已就绪 ${settled.length}/${targetCount} 个产物，等待其余加载`);
            } else if (Date.now() - lastGrowAt >= 4500) {
              break;
            }
          }
        }
        capturedItems = (settled.length ? settled : fresh).slice(0, wantCount || 4);
        break;
      }

      // Video mode: detect newly completed play_circle poster cards and extract real <video>
      if (mode === 'video') {
        const newVideoCards = nowMedia.filter((m) =>
          m.kind === 'image'
          && m.complete
          && Math.max(m.width, m.height) >= 160
          && !baselineSrcs.has(m.src)
          && !attemptedVideoCards.has(m.src)
          && isVideoCardImg(m),
        );
        if (newVideoCards.length) {
          postBridgeProgress(jobId, `检测到 ${newVideoCards.length} 个新视频卡片，正在提取视频流`);
          await sleep(1200);
          const remainSlots = Math.max(1, targetCount - preCapturedMedia.length);
          for (const cardImg of newVideoCards.slice(0, remainSlots)) {
            checkCancel();
            attemptedVideoCards.add(cardImg.src);
            const extracted = await captureVideoFromCard(cardImg);
            if (extracted?.cap?.ok) {
              preCapturedMedia.push(extracted);
              if (!firstVideoCapturedAt) firstVideoCapturedAt = Date.now();
            }
          }
          if (preCapturedMedia.length >= targetCount) break;
        }
        if (preCapturedMedia.length > 0 && firstVideoCapturedAt > 0 && (Date.now() - firstVideoCapturedAt) >= 20000) {
          break;
        }
      }

      if (Date.now() - lastPingAt >= 5000) {
        lastPingAt = Date.now();
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        postBridgeProgress(jobId, mode === 'video' ? 'Flow 后台生成视频中' : 'Flow 后台生成图片中', `已等待 ${elapsedSec}s`);
      }
    }

    if (!capturedItems.length && !preCapturedMedia.length) {
      return postBridgeResult(jobId, {
        ok: false,
        status: 'timeout_no_media',
        error: `已提交提示词但等待超时，未捕获到新的${mode === 'video' ? '视频' : '图片'}产物。可点右上角 Flow 按钮查看页面实时状态或用 flow_inspect 校准节点。`,
        dom: inspectFlowDom(),
        meta: { notes },
      });
    }

    const totalToUpload = preCapturedMedia.length || capturedItems.length;
    postBridgeProgress(jobId, `正在下载并落盘 ${totalToUpload} 个产物`);
    let uploadedCount = 0;
    const captureErrors = [];
    if (preCapturedMedia.length) {
      for (let i = 0; i < preCapturedMedia.length; i++) {
        checkCancel();
        const { item, cap } = preCapturedMedia[i];
        const ack = await sendMediaToParent(jobId, {
          index: i,
          kind: item.kind || 'video',
          mimeType: cap.mimeType,
          fileName: `flow-${item.kind || 'video'}-${i + 1}`,
          buffer: cap.buffer,
        });
        if (ack?.ok) uploadedCount++;
        else captureErrors.push(ack?.error || 'upload failed');
      }
    } else {
      const fallbackUrls = mode === 'video'
        ? (callFlowMainWorld('getVideoCandidates', { since: submitAt })?.urls || [])
        : [];
      for (let i = 0; i < capturedItems.length; i++) {
        checkCancel();
        const item = capturedItems[i];
        let cap = null;
        if (mode === 'image' && (wantResolution === '2k' || wantResolution === '4k')) {
          try {
            cap = await captureHighResImageFromCard(item, wantResolution);
          } catch (hrErr) {
            notes.push(`highResErr=${hrErr?.message || hrErr}`);
          }
        }
        if (!cap || !cap.ok || !cap.buffer) {
          cap = await captureMediaBytes(item, { fallbackUrls });
        }
        if (!cap.ok || !cap.buffer) {
          captureErrors.push(cap.error || 'capture failed');
          continue;
        }
        const ack = await sendMediaToParent(jobId, {
          index: i,
          kind: item.kind,
          mimeType: cap.mimeType,
          fileName: `flow-${item.kind}-${i + 1}`,
          buffer: cap.buffer,
        });
        if (ack?.ok) uploadedCount++;
        else captureErrors.push(ack?.error || 'upload failed');
      }
    }

    if (!uploadedCount) {
      return postBridgeResult(jobId, {
        ok: false,
        status: 'download_failed',
        error: `Flow 已生成产物，但自动下载落盘失败：${captureErrors.join('; ') || '未知错误'}`,
        meta: { notes, mediaSources: capturedItems.map((x) => x.src.slice(0, 180)) },
      });
    }

    return postBridgeResult(jobId, {
      ok: true,
      status: 'completed',
      message: `已通过内嵌 Google Flow 生成并保存 ${uploadedCount} 个${mode === 'video' ? '视频' : '图片'}文件`,
      meta: { notes, count: uploadedCount },
    });
  }

  async function runFlowGenerateJob(jobId, payload) {
    let cancelled = false;
    activeJobCancels.set(jobId, () => { cancelled = true; });
    const checkCancel = () => { if (cancelled) throw new Error('__CANCELLED__'); };
    const mode = payload?.mode === 'video' ? 'video' : 'image';
    const wantCount = Number(payload?.count) > 0 ? Math.max(1, Math.min(4, Math.round(Number(payload.count)))) : 0;
    const wantResolution = normalizeResolutionKey(payload?.resolution || '');
    const promptText = String(payload?.prompt || '').trim();
    const rawTimeoutMs = Number(payload?.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0 ? Math.max(15000, rawTimeoutMs) : 0;
    const startedAt = Date.now();
    const deadline = timeoutMs > 0 ? startedAt + timeoutMs : Infinity;
    const notes = [];

    try {
      setFlowFrozen(false);
      postBridgeProgress(jobId, '检查 Google Flow 页面状态');

      // Wait up to 8s for initial hydration
      const hydrateUntil = Date.now() + 8000;
      let dom = inspectFlowDom();
      while (!dom.hasPromptInput && !dom.needsLogin && !dom.needsCaptcha && !dom.needsProject && Date.now() < hydrateUntil) {
        checkCancel();
        await sleep(500);
        dom = inspectFlowDom();
      }

      if (dom.needsCaptcha) {
        return postBridgeResult(jobId, {
          ok: false,
          status: 'needs_user_action',
          needsUserAction: 'captcha',
          message: 'Google Flow 页面触发了人机验证，已自动展开 Flow 窗口，请手动完成验证后再重试。',
          dom,
        });
      }
      if (dom.needsLogin) {
        return postBridgeResult(jobId, {
          ok: false,
          status: 'needs_user_action',
          needsUserAction: 'login',
          message: '当前内嵌 Google Flow 尚未登录（位于介绍/登录页），已自动展开 Flow 窗口，请完成登录后再重试。',
          dom,
        });
      }

      // If on Flow Home dashboard (https://flow.google.com/) or project list, automatically navigate into a project editor
      if (dom.isHomeDashboard || (!dom.hasPromptInput && dom.needsProject)) {
        postBridgeProgress(jobId, '自动进入 Flow 创作项目');
        dom = await enterFlowProjectFromHome(jobId, mode, notes, checkCancel);
      }

      if (dom.needsCaptcha) {
        return postBridgeResult(jobId, {
          ok: false,
          status: 'needs_user_action',
          needsUserAction: 'captcha',
          message: '进入 Flow 项目时触发人机验证，已自动展开窗口，请完成后重试。',
          dom,
        });
      }
      if (dom.isHomeDashboard) {
        return postBridgeResult(jobId, {
          ok: false,
          status: 'needs_user_action',
          needsUserAction: 'open_project',
          message: '当前仍停留在 Google Flow 首页（未能自动进入项目编辑页），已中止提交以免误用首页探索框。请手动点进任意项目后重试。',
          dom,
          meta: { notes },
        });
      }

      await dismissFlowOnboardingModals(notes);
      const clearedOverlays = clearStuckLoadingOverlay();
      if (clearedOverlays) notes.push(`clearedLoadingOverlay=${clearedOverlays}`);
      await ensureOnProjectHome(notes);


      const editors = await ensureDirectFlowComposer(jobId, notes, mode);
      if (!editors) return;

      const settingsOk = await configureFlowSettingsPopover(jobId, payload, mode, editors, notes);
      if (!settingsOk) return;

      const submitted = await prepareFlowReferencesAndSubmit(jobId, payload, promptText, editors, notes);
      if (!submitted) return;
      return await pollAndUploadFlowOutputs({ jobId, mode, notes, deadline, startedAt, wantCount, wantResolution, checkCancel, ...submitted });
    } catch (err) {
      if (err?.message === '__CANCELLED__') return;
      return postBridgeResult(jobId, {
        ok: false,
        status: 'driver_error',
        error: `Flow 页面驱动执行异常：${err?.message || err}`,
        dom: inspectFlowDom(),
      });
    } finally {
      activeJobCancels.delete(jobId);
    }
  }


  bindEmbedMessageRouter({
    source: 'agy-flow-embed',
    pendingClickStageAcks,
    activeJobCancels,
    jobs: { inspect: runFlowInspectJob, generate: runFlowGenerateJob, capture: runFlowCaptureJob },
    onAction: (action, data) => {
      if (action === 'freeze') setFlowFrozen(true);
      else if (action === 'unfreeze') setFlowFrozen(false);
      else if (action === 'bridge-media-ack') pendingMediaAcks.get(data.reqId)?.(data);
    },
  });

  bindEmbedShortcutForwarder('agy-flow-embed', (event) => {
    const toggleFlow = syncedShortcuts.toggleFlow
      ? eventMatchesCombo(event, syncedShortcuts.toggleFlow)
      : eventMatchesCombo(event, 'Shift+R');
    const usage = syncedShortcuts.toggleUsage ? eventMatchesCombo(event, syncedShortcuts.toggleUsage) : eventMatchesCombo(event, 'Shift+W');
    const close = event.key === 'Escape' && !document.fullscreenElement;
    const theme = syncedShortcuts.toggleTheme ? eventMatchesCombo(event, syncedShortcuts.toggleTheme) : eventMatchesCombo(event, 'Shift+L');
    if (!toggleFlow && !usage && !close && !theme) return '';
    const isEditable = isEditableTarget(event.target);
    const editableEmpty = isEditable && !String(event.target?.value ?? event.target?.textContent ?? '').trim();
    if (toggleFlow && isEditable && (event.isComposing || !editableEmpty)) return '';
    if (usage && isEditable) return '';
    if (close && (isEditable || document.querySelector('[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"], .cdk-overlay-pane, .mat-mdc-menu-panel, .mat-mdc-select-panel'))) return '';
    return toggleFlow ? 'toggle' : (usage ? 'usage' : (theme ? 'theme-toggle' : 'close'));
  });

  // Intercept direct account-switch / OAuth links inside Flow so they run in a first-party top-level popup
  // instead of navigating the cross-site iframe into Google's 403 block.
  let lastFlowAuthPopupAt = 0;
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
        || (host === 'labs.google' && /^\/fx\/api\/auth\b/i.test(u.pathname))
        || (FLOW_ORIGINS.has(u.origin) && u.searchParams.has('authuser'));
      if (!isAuthNav) return;
      const now = Date.now();
      if (now - lastFlowAuthPopupAt < 600) return;
      lastFlowAuthPopupAt = now;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      postToTrustedParent({ source: 'agy-flow-embed', action: 'open-auth-popup', url: u.href });
    } catch { /* ignore invalid url */ }
  }, true);

  flowUrlWatcher = createEmbedUrlWatcher('agy-flow-embed', { isPaused: () => flowFrozen });
})();
