'use strict';

/**
 * Lightweight on-demand lazy proxies for heavy workbench islands:
 *   - ideas (/apps/dsh-ideas.js, ~117 KB src)
 *   - mediaPreview (/apps/dsh-media-preview.js, ~68 KB src)
 *   - filePicker (/apps/dsh-file-picker.js, ~30 KB src)
 *   - btw (/apps/dsh-btw.js, ~17 KB src)
 * Keeps initial dsh-app.js lean while preserving 100% transparent API & UX on first use.
 */
import { isBrowserToolEvent } from '../shared/browser-tool.js';
import { STAR_FILLED_SVG } from '../shared/icons.jsx';

(function initLazyIslandStubs() {

  async function loadMod(name, opts = {}) {
    if (!window.AgyLazy?.load) return false;
    try {
      await window.AgyLazy.load(name, { timeoutMs: 7000, priority: 'high', retries: 2, ...opts });
      return true;
    } catch {
      return false;
    }
  }

  // ── 1. Ideas (/apps/dsh-ideas.js) ──
  const pendingDragBindings = [];
  let ideasLoadPromise = null;
  let ideasStubOpen = false;
  let ideasStubOutsideOff = null;
  function closeIdeasStubPopover() {
    ideasStubOpen = false;
    if (ideasStubOutsideOff) { ideasStubOutsideOff(); ideasStubOutsideOff = null; }
    const pop = document.getElementById('ideasPopover');
    const btn = document.getElementById('ideasFab');
    if (pop && pop.dataset.ideasStubOpen === '1') {
      delete pop.dataset.ideasStubOpen;
      pop.hidden = true;
      pop.innerHTML = '';
      window.AgyResizable?.ensureHandles?.(pop);
    }
    if (btn) { btn.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); }
  }
  function showIdeasStubSkeleton() {
    const pop = document.getElementById('ideasPopover');
    const btn = document.getElementById('ideasFab');
    if (!pop) return;
    window.cancelAnimatedClose?.(pop);
    window.closeMenu?.();
    window.closeSessionMenu?.();
    window.closeUsagePopover?.();
    window.closeAcctPopover?.();
    window.closeCtxPopover?.();
    const bar = document.getElementById('bgAgentsBar');
    const useFloating = Boolean(!bar || bar.hidden || document.getElementById('chatCol')?.classList.contains('is-empty'));
    if (useFloating) {
      if (pop.parentElement !== document.body) document.body.appendChild(pop);
      pop.classList.add('is-floating-fallback');
    } else {
      if (pop.parentElement !== bar) bar.appendChild(pop);
      pop.classList.remove('is-floating-fallback');
    }
    pop.dataset.ideasStubOpen = '1';
    pop.innerHTML = '<div class="uload" data-ideas-stub="1" style="padding:28px 18px">正在打开收藏夹…</div>';
    window.AgyResizable?.ensureHandles?.(pop);
    pop.hidden = false;
    ideasStubOpen = true;
    if (btn) { btn.classList.add('open'); btn.setAttribute('aria-expanded', 'true'); }
    if (!useFloating && typeof window.syncBarPopoversGeometry === 'function') window.syncBarPopoversGeometry();
    if (!ideasStubOutsideOff) {
      const onOutside = (ev) => {
        if (!ideasStubOpen || !window.AgyIdeas?.__isStub) return;
        if (pop.contains(ev.target) || btn?.contains(ev.target)) return;
        closeIdeasStubPopover();
      };
      document.addEventListener('mousedown', onOutside, true);
      document.addEventListener('touchstart', onOutside, { passive: true, capture: true });
      ideasStubOutsideOff = () => {
        document.removeEventListener('mousedown', onOutside, true);
        document.removeEventListener('touchstart', onOutside, { capture: true });
      };
    }
  }
  function ensureIdeasReal() {
    if (window.AgyIdeas && !window.AgyIdeas.__isStub) return Promise.resolve(window.AgyIdeas);
    if (!ideasLoadPromise) {
      ideasLoadPromise = loadMod('ideas').then(() => {
        const real = window.AgyIdeas && !window.AgyIdeas.__isStub ? window.AgyIdeas : null;
        if (real && pendingDragBindings.length) {
          const queue = pendingDragBindings.splice(0, pendingDragBindings.length);
          for (const item of queue) {
            try {
              if (item.node?.isConnected) real.attachImageLongPressDrag?.(item.node, item.getImgData, item.opts);
            } catch { /* ignore */ }
          }
        }
        return real;
      }).finally(() => { ideasLoadPromise = null; });
    }
    return ideasLoadPromise;
  }

  let stubIdeasOpenCount = null;
  function syncIdeasBadgeStub(countOverride) {
    if (countOverride !== undefined && Number.isFinite(Number(countOverride))) {
      stubIdeasOpenCount = Math.max(0, Math.floor(Number(countOverride)));
    }
    const fab = document.getElementById('ideasFab');
    if (!fab) return;
    const enabled = typeof window.getComposerBarFieldEnabled === 'function' ? window.getComposerBarFieldEnabled('ideas') : true;
    fab.hidden = !enabled;
    if (stubIdeasOpenCount !== null) {
      const cnt = document.getElementById('ideasFabCount');
      if (cnt) {
        cnt.textContent = stubIdeasOpenCount > 0 ? String(stubIdeasOpenCount) : '';
        cnt.hidden = stubIdeasOpenCount <= 0;
      }
      fab.classList.toggle('has-items', stubIdeasOpenCount > 0);
      const hk = window.shortcuts?.toggleIdeas ? `（${window.shortcuts.toggleIdeas}）` : '（Shift+1）';
      fab.title = `收藏夹${hk}${stubIdeasOpenCount > 0 ? ` · ${stubIdeasOpenCount}` : ''}`;
      fab.setAttribute('aria-label', fab.title || fab.getAttribute('data-agytip') || '');
      window.syncStatusPillsBarVisibility?.();
    }
  }

  if (!window.AgyIdeas) {
    window.AgyIdeas = {
      __isStub: true,
      STAR_FILLED_SVG,
      MAX_IDEA_IMAGES: 12,
      syncBadge: () => syncIdeasBadgeStub(),
      setBadgeCount: (n) => syncIdeasBadgeStub(n),
      isPopoverOpen: () => ideasStubOpen,
      isCaptureOpen: () => false,
      closePopover: closeIdeasStubPopover,
      closeQuickCapture: () => {},
      syncPopoverViewportFit: () => {},
      getPopoverBlankMenuEntries: () => [],
      resolveDropTarget: () => null,
      highlightDropTarget: () => null,
      clearDropTarget: () => {},
      attachImageLongPressDrag(node, getImgData, opts) {
        if (!node) return;
        pendingDragBindings.push({ node, getImgData, opts });
        if (pendingDragBindings.length > 80) pendingDragBindings.splice(0, pendingDragBindings.length - 80);
        const onFirstPress = () => {
          node.removeEventListener('pointerdown', onFirstPress);
          ensureIdeasReal();
        };
        node.addEventListener('pointerdown', onFirstPress, { passive: true });
      },
      refresh: (...args) => ensureIdeasReal().then((r) => r?.refresh?.(...args)),
      refreshIfStale: (...args) => ensureIdeasReal().then((r) => r?.refreshIfStale?.(...args)),
      create: (...args) => ensureIdeasReal().then((r) => r?.create?.(...args)),
      openQuickCapture: (...args) => ensureIdeasReal().then((r) => r?.openQuickCapture?.(...args)),
      openPopover: (...args) => {
        showIdeasStubSkeleton();
        return ensureIdeasReal().then((r) => {
          const keepOpen = ideasStubOpen;
          if (ideasStubOutsideOff) { ideasStubOutsideOff(); ideasStubOutsideOff = null; }
          const pop = document.getElementById('ideasPopover');
          if (pop) delete pop.dataset.ideasStubOpen;
          ideasStubOpen = false;
          if (!keepOpen) return;
          if (r) r.openPopover?.(...args);
          else { closeIdeasStubPopover(); window.toast?.('打开收藏夹失败，请重试', { tone: 'err' }); }
        });
      },
      togglePopover: (...args) => {
        if (ideasStubOpen) { closeIdeasStubPopover(); return Promise.resolve(); }
        return window.AgyIdeas.openPopover(...args);
      },
      renderPanel: (...args) => ensureIdeasReal().then((r) => r?.renderPanel?.(...args)),
      dropImagesAt: (...args) => ensureIdeasReal().then((r) => r?.dropImagesAt?.(...args) ?? false),
    };
  }

  // Bind #ideasFab for first click/hover while stub is active (real ideas.jsx replaces window.AgyIdeas on load)
  const fab = document.getElementById('ideasFab');
  if (fab) {
    const blurForIdeasStub = () => {
      if (!window.AgyIdeas?.__isStub) return;
      const ae = document.activeElement;
      if (ae && ae !== document.body && typeof ae.blur === 'function') {
        try { ae.blur(); } catch { /* ignore */ }
      }
    };
    const onFabHover = () => {
      fab.removeEventListener('pointerenter', onFabHover);
      if (window.AgyIdeas?.__isStub) window.AgyLazy?.prefetch?.('ideas');
    };
    fab.addEventListener('pointerenter', onFabHover, { passive: true });
    fab.addEventListener('pointerdown', blurForIdeasStub, { passive: true });
    fab.addEventListener('touchstart', blurForIdeasStub, { passive: true });
    fab.addEventListener('click', (e) => {
      if (!window.AgyIdeas?.__isStub) return;
      e.stopPropagation();
      blurForIdeasStub();
      window.AgyIdeas.togglePopover();
    });
  }

  // ── 2. BTW quick side-question (/apps/dsh-btw.js) ──
  if (!window.AgyBtw) {
    const loadBtw = () => loadMod('btw').then(() => (window.AgyBtw && !window.AgyBtw.__isStub ? window.AgyBtw : null));
    window.AgyBtw = {
      __isStub: true,
      open: (...args) => loadBtw().then((r) => r?.open?.(...args)),
      openWithQuote: (...args) => loadBtw().then((r) => r?.openWithQuote?.(...args)),
      ask: (...args) => loadBtw().then((r) => r?.ask?.(...args)),
      renderPanel: (...args) => loadBtw().then((r) => r?.renderPanel?.(...args)),
      cancel: () => {},
      onSessionSwitch: () => {},
      syncModelUI: () => {},
      isRunning: () => false,
    };
  }

  // ── 3. File Picker modal (/apps/dsh-file-picker.js) ──
  if (!window.openFilePickerModal) {
    let fpLoadPromise = null;
    let fpStubCancelled = false;
    const closeStubModal = () => {
      fpStubCancelled = true;
      const modal = document.getElementById('filePickerModal');
      if (modal && modal.dataset.fpStubOpen === '1') {
        delete modal.dataset.fpStubOpen;
        modal.hidden = true;
        modal.setAttribute('aria-hidden', 'true');
      }
    };
    const showStubSkeleton = () => {
      const modal = document.getElementById('filePickerModal');
      if (!modal || modal.__agyFpBound) return;
      if (!modal.querySelector('[data-fp-stub="1"]')) {
        const tiles = Array.from({ length: 9 }, () => '<div class="fp-sk-tile"><div class="fp-sk-ico"></div><div class="fp-sk-pill"></div></div>').join('');
        modal.innerHTML = `<section class="fp-dialog" data-fp-stub="1" role="dialog" aria-modal="true" aria-label="选择文件"><aside class="fp-sidebar"><div class="fp-side-scroll"></div><div class="fp-side-footer"><button type="button" class="fp-float-pill-btn fp-native-pill" data-fp-stub-native="1">本机弹窗</button></div></aside><div class="fp-main"><header class="fp-header"><div class="fp-head-left"></div><div class="fp-head-center"></div><div class="fp-head-right"><button type="button" class="fp-close-btn" data-fp-stub-close="1" aria-label="关闭">×</button></div></header><div class="fp-viewport"><div class="fp-entries is-grid is-skeleton">${tiles}</div></div><footer class="fp-footer"><div class="fp-footer-right"><button type="button" class="fp-primary-pill" disabled>添加文件</button></div></footer></div></section>`;
        modal.addEventListener('click', (ev) => {
          if (modal.dataset.fpStubOpen !== '1') return;
          if (ev.target === modal || ev.target?.closest?.('[data-fp-stub-close="1"]')) {
            closeStubModal();
          } else if (ev.target?.closest?.('[data-fp-stub-native="1"]')) {
            closeStubModal();
            document.getElementById('imgPicker')?.click();
          }
        });
      }
      modal.dataset.fpStubOpen = '1';
      modal.hidden = false;
      modal.setAttribute('aria-hidden', 'false');
    };
    const loadFilePicker = () => {
      if (typeof window.openFilePickerModal === 'function' && !window.openFilePickerModal.__isStub) {
        return Promise.resolve(true);
      }
      if (!fpLoadPromise) {
        fpLoadPromise = loadMod('filePicker')
          .then(() => typeof window.openFilePickerModal === 'function' && !window.openFilePickerModal.__isStub)
          .finally(() => { fpLoadPromise = null; });
      }
      return fpLoadPromise;
    };
    const openStub = (...args) => {
      fpStubCancelled = false;
      const btn = document.getElementById('attachBtn');
      if (btn) btn.classList.add('is-loading');
      showStubSkeleton();
      return loadFilePicker().then((ok) => {
        if (btn) btn.classList.remove('is-loading');
        if (fpStubCancelled) return;
        if (ok) window.openFilePickerModal(...args);
        else {
          closeStubModal();
          document.getElementById('imgPicker')?.click();
        }
      }).catch(() => {
        if (btn) btn.classList.remove('is-loading');
        closeStubModal();
      });
    };
    openStub.__isStub = true;
    window.openFilePickerModal = openStub;
    window.closeFilePickerModal = closeStubModal;
    window.isFilePickerModalOpen = () => Boolean(document.getElementById('filePickerModal')?.dataset.fpStubOpen === '1');
    window.AgyFilePicker = {
      __isStub: true,
      prewarm: (opts) => { loadFilePicker().then((ok) => { if (ok) window.AgyFilePicker?.prewarm?.(opts); }).catch(() => {}); },
      cancelPrewarm: () => {},
    };
  }

  // ── 4. Document Preview & Media Lightbox (/apps/dsh-media-preview.js) ──
  if (!window.openDocPreviewModal) {
    const loadPreview = () => loadMod('mediaPreview').then(() => (
      typeof window.openDocPreviewModal === 'function' && !window.openDocPreviewModal.__isStub
    ));
    const openDocStub = (...args) => loadPreview().then((ok) => { if (ok) return window.openDocPreviewModal(...args); });
    openDocStub.__isStub = true;
    const openLbStub = (...args) => loadPreview().then((ok) => { if (ok) return window.openMediaLightbox(...args); });
    openLbStub.__isStub = true;
    window.openDocPreviewModal = openDocStub;
    window.openMediaLightbox = openLbStub;
    window.closeDocPreviewModal = () => {};
    window.closeMediaLightbox = () => {};
    window.isDocPreviewOpen = () => false;
    window.isDocPreviewDocked = () => false;
    window.parkDocPreviewShellInModal = () => {};
    window.mountDockedDocPreview = () => {};
    window.finalizeDockedDocPreview = () => {};
    window.dockDocPreviewToRight = () => {};
    window.undockDocPreviewToModal = () => {};
    window.flushDocPreviewSaves = async () => {};
    window.docPreviewDirtyKeys = new Set();
    window.docPreviewSaveTimers = new Map();
    window.docPreviewSaveChain = Promise.resolve();
  }

  // ── 5. Review Annotations (/apps/dsh-review.js) ──
  if (!window.AgyReview) {
    const buildRejectionPromptSync = (reviewPack) => {
      const items = Array.isArray(reviewPack?.items) ? reviewPack.items.filter((x) => x?.quote && x?.note) : [];
      if (!items.length) return '';
      const summary = String(reviewPack?.summary || '').trim();
      const lines = [`[用户对以上回复做了 ${items.length} 处批注并打回修改，请逐条核实并重新回复]`];
      if (summary) lines.push(`总体要求：${summary}`);
      items.forEach((ann, idx) => {
        const quoted = String(ann.quote).trim().replace(/\r?\n/g, '\n> ');
        lines.push('', `批注 ${idx + 1}：`, `> ${quoted}`, `意见：${String(ann.note).trim()}`);
      });
      return lines.join('\n');
    };
    const loadReview = () => loadMod('reviewAnnotations').then(() => (
      window.AgyReview && !window.AgyReview.__isStub ? window.AgyReview : null
    ));
    window.AgyReview = {
      __isStub: true,
      buildRejectionPrompt: buildRejectionPromptSync,
      clearLocal: () => {},
      refreshDom: () => {},
      close: () => {},
      isOpen: () => false,
      setSessionState(sid, annotations, summary) {
        const hasData = (Array.isArray(annotations) && annotations.length > 0) || Boolean(String(summary || '').trim());
        if (!hasData) return;
        loadReview().then((r) => r?.setSessionState?.(sid, annotations, summary));
      },
      openComposerFromSelection: (...args) => loadReview().then((r) => r?.openComposerFromSelection?.(...args)),
      openPanel: (...args) => loadReview().then((r) => r?.openPanel?.(...args)),
    };
  }

  // ── 6. Sidebar Dialogs & Worktree Modal (/apps/dsh-sidebar-dialogs.js) ──
  if (!window.__agySidebarDialogsLoaded) {
    const loadDialogs = () => loadMod('sidebarDialogs').then(() => Boolean(window.__agySidebarDialogsLoaded));
    const deferDialog = (fnName) => {
      const stub = (...args) => loadDialogs().then((ok) => {
        if (ok && typeof window[fnName] === 'function' && !window[fnName].__isStub) {
          return window[fnName](...args);
        }
        return undefined;
      });
      stub.__isStub = true;
      return stub;
    };
    window.openCtxEl = null;
    window.openCtxAnchorEl = null;
    window.closeSessionMenu = () => {};
    window.closeWorktreeModal = () => {};
    window.getWorkspacePrefClient = (cwd) => {
      const k = typeof window.normWsKey === 'function' ? window.normWsKey(cwd) : '';
      const prefs = window.S?.serverSettings?.workspacePrefs;
      return (k && prefs && typeof prefs === 'object') ? (prefs[k] || null) : null;
    };
    window.applyWorkspacePrefToComposer = (cwd) => {
      const pref = window.getWorkspacePrefClient?.(cwd);
      if (pref?.model && typeof window.syncModelFromId === 'function') {
        window.syncModelFromId(pref.model, pref.thinking || undefined);
      }
    };
    window.updateWorktreeChip = (wt) => {
      const chip = document.getElementById('worktreeChip');
      if (!chip) return;
      if (!wt || !wt.branch) {
        chip.hidden = true;
        chip.textContent = '';
        return;
      }
      chip.hidden = false;
      chip.textContent = `⎇ ${wt.branch}`;
      chip.title = `独立分支 ${wt.branch}（基线 ${wt.baseBranch || 'HEAD'}）· 点击查看改动与合并`;
      if (!chip.dataset.wtBound) {
        chip.dataset.wtBound = '1';
        chip.addEventListener('click', () => window.openWorktreeModal?.());
      }
    };
    for (const fnName of [
      'openEmojiPicker', 'openTextInputDialog', 'openSessionMenu',
      'openWorkspaceFormDialog', 'removeWorkspaceFromSidebar', 'deleteWorkspacePermanently',
      'openWorkspacePrefsDialog', 'archiveWorkspaceFromSidebar', 'openWorkspaceArchiveConfirmDialog',
      'handleArchiveWorkspaceFromSidebar', 'openWorkspaceRemoveDialog', 'openWorkspaceMenu',
      'openWorktreeModal',
    ]) {
      window[fnName] = deferDialog(fnName);
    }
    const sideEl = document.getElementById('side');
    if (sideEl) {
      const onSideHover = () => {
        sideEl.removeEventListener('pointerenter', onSideHover);
        if (!window.__agySidebarDialogsLoaded) window.AgyLazy?.prefetch?.('sidebarDialogs');
      };
      sideEl.addEventListener('pointerenter', onSideHover, { passive: true });
    }
  }

  // ── 7. Embedded Gemini / Google Flow / Kanban Modals (/apps/dsh-embed-modals.js) ──
  if (!window.__agyEmbedModalsLoaded) {
    let embedIdleTimer = 0;
    let wantFlowBridge = false;
    let wantGeminiBridge = false;
    let wantGeminiPreloadDelay = null;
    const loadEmbeds = () => loadMod('embedModals').then(() => {
      if (!window.__agyEmbedModalsLoaded) return false;
      if (wantFlowBridge) { wantFlowBridge = false; window.connectFlowBridge?.(); }
      if (wantGeminiBridge) { wantGeminiBridge = false; window.connectGeminiBridge?.(); }
      if (wantGeminiPreloadDelay != null) {
        const d = wantGeminiPreloadDelay;
        wantGeminiPreloadDelay = null;
        window.scheduleGeminiBackgroundPreload?.(d);
      }
      return true;
    });
    const scheduleIdleEmbedLoad = () => {
      if (embedIdleTimer || window.__agyEmbedModalsLoaded) return;
      // 手机端没有桌面浏览器扩展，不在后台偷开 /api/bridges/stream 长连接与 34 KB 桥接包
      if (typeof window.isMobile === 'function' && window.isMobile()) return;
      if (window.AgyModules && !window.AgyModules.isEnabled('flow-browser')) return;
      embedIdleTimer = setTimeout(() => {
        embedIdleTimer = 0;
        if (!window.__agyEmbedModalsLoaded) loadEmbeds().catch(() => {});
      }, 1200);
    };
    const deferEmbed = (fnName) => {
      const stub = (...args) => loadEmbeds().then((ok) => {
        if (ok && typeof window[fnName] === 'function' && !window[fnName].__isStub) {
          return window[fnName](...args);
        }
        return undefined;
      });
      stub.__isStub = true;
      return stub;
    };
    window.isGeminiModalOpen = () => false;
    window.isFlowModalOpen = () => false;
    window.closeGeminiModal = () => {};
    window.closeFlowModal = () => {};
    window.syncGeminiToggleBtn = () => {};
    window.syncFlowToggleBtn = () => {};
    window.syncEmbedShortcuts = () => {};
    window.connectFlowBridge = () => { wantFlowBridge = true; scheduleIdleEmbedLoad(); };
    window.connectGeminiBridge = () => { wantGeminiBridge = true; scheduleIdleEmbedLoad(); };
    window.scheduleGeminiBackgroundPreload = (ms = 2500) => { wantGeminiPreloadDelay = ms; scheduleIdleEmbedLoad(); };
    for (const fnName of [
      'buildGeminiWebUrl', 'openGeminiWebWindow', 'openGeminiModal', 'toggleGeminiModal',
      'openGeminiAuthPopup', 'reloadGeminiModal', 'openGeminiButtonContextMenu',
      'toggleFlowModal', 'openFlowButtonContextMenu',
    ]) {
      window[fnName] = deferEmbed(fnName);
    }
  }

  // ── 8. Browser Live Stream & CDP Right Tab (/apps/dsh-browser-live.js) ──
  if (!window.__agyBrowserLiveLoaded) {
    const isBrowserLiveEnabled = () => !window.AgyModules || window.AgyModules.isEnabled('browser-live');
    const loadBrowserLive = () => {
      if (!isBrowserLiveEnabled()) return Promise.resolve(false);
      return loadMod('browserLive').then(() => Boolean(window.__agyBrowserLiveLoaded));
    };
    const deferBrowser = (fnName) => {
      const stub = (...args) => {
        if (!isBrowserLiveEnabled()) return Promise.resolve(undefined);
        return loadBrowserLive().then((ok) => (
          ok && typeof window[fnName] === 'function' && !window[fnName].__isStub ? window[fnName](...args) : undefined
        ));
      };
      stub.__isStub = true;
      return stub;
    };
    window.browserLiveState = {
      es: null, sessionKey: '', streaming: false, manualActive: false,
      targetId: '', url: '', title: '', lastFrameSrc: '', fallbackFrameSrc: '', meta: null, error: '',
    };
    window.isBrowserToolEvent = isBrowserToolEvent;
    window.describeBrowserToolOp = (ev) => String(ev?.title || '操作浏览器');
    window.isBrowserTaskActive = () => false;
    window.settleBrowserOps = () => {};
    window.resetBrowserLiveSessionState = () => {};
    window.handleBrowserTaskEnded = () => {};
    window.updateBrowserLiveDomInPlace = () => {};
    window.stopBrowserLiveStream = () => {};
    window.cancelBrowserPanelAutoClose = () => {};
    window.scheduleBrowserPanelAutoClose = () => {};
    window.finishBrowserPhaseIfIdle = () => {};
    window.trackBrowserToolEvent = (ev, isReplay, subId) => {
      if (!isBrowserLiveEnabled() || !window.isBrowserToolEvent?.(ev)) return;
      loadBrowserLive().then((ok) => {
        if (ok && typeof window.trackBrowserToolEvent === 'function' && !window.trackBrowserToolEvent.__isStub) {
          window.trackBrowserToolEvent(ev, isReplay, subId);
        }
      });
    };
    window.trackBrowserToolEvent.__isStub = true;
    for (const fnName of ['autoOpenBrowserRightPanel', 'ensureBrowserLiveStream', 'renderRightBrowserTab']) {
      window[fnName] = deferBrowser(fnName);
    }
  }

  // ── 9. Core Shell Helpers (Settings Controller) & Right Panel (/apps/dsh-right-panel.js) ──
  window.activeWorkspaceCwd = () => {
    const list = window.lastSessions || [];
    const cur = window.S;
    return (list.find((x) => x.id === cur?.sid)?.cwd) || cur?.draftCwd || cur?.serverSettings?.cwd || '';
  };
  window.syncRightPanelIcon = () => {
    const rp = document.getElementById('rightPanel');
    const opened = Boolean(rp && !rp.hidden);
    const uf = document.getElementById('usageFab');
    if (uf) {
      const usageHk = (typeof window.shortcuts !== 'undefined' && window.shortcuts?.toggleUsage) ? `（${window.shortcuts.toggleUsage}）` : '';
      uf.title = `额度面板${usageHk}`;
    }
    window.AgyIdeas?.syncBadge?.();
    window.syncSidePinBtn?.(); window.syncRightPinBtn?.();
    window.syncFlowToggleBtn?.(); window.syncGeminiToggleBtn?.();
    const mobile = typeof window.isMobile === 'function' && window.isMobile();
    document.getElementById('app')?.classList.toggle('mobile-right-open', Boolean(opened && mobile && !rp?.classList.contains('is-closing')));
  };

  let settingsCtrl = null;
  let settingsCtrlLoading = null;
  let settingsOpenSeq = 0;
  let settingsWantOpen = false;
  Object.defineProperty(window, 'settingsCtrl', { get: () => settingsCtrl, set: (v) => { settingsCtrl = v; }, configurable: true });
  window.ensureSettingsController = async (opts = {}) => {
    const needQuota = Boolean(opts?.withQuota);
    if (settingsCtrl) {
      if (needQuota && !window.__agyQuotaLoaded && window.AgyLazy?.load) {
        await window.AgyLazy.load('quota', { timeoutMs: 7000, priority: 'high', retries: 2 }).catch(() => {});
      }
      return settingsCtrl;
    }
    if (!settingsCtrlLoading) {
      settingsCtrlLoading = (async () => {
        if (typeof window.createSettingsController !== 'function') {
          if (window.AgyLazy?.isLoaded?.('settings')) window.AgyLazy.reset?.('settings');
          await window.AgyLazy.load('settings', { timeoutMs: 7000, priority: 'high', retries: 2 });
        }
        if (typeof window.createSettingsController !== 'function') throw new Error('设置模块未加载完成，请稍后重试');
        if (!settingsCtrl && typeof window.__agyCreateSettingsController === 'function') settingsCtrl = window.__agyCreateSettingsController();
        if (!settingsCtrl) throw new Error('设置模块初始化失败，请重试');
        return settingsCtrl;
      })().finally(() => { settingsCtrlLoading = null; });
    }
    if (!window.__agyQuotaLoaded && window.AgyLazy?.load) {
      const qJob = window.AgyLazy.load('quota', { timeoutMs: 7000, priority: needQuota ? 'high' : '', retries: 2 }).catch(() => {});
      if (needQuota) {
        const [ctrl] = await Promise.all([settingsCtrlLoading, qJob]);
        return ctrl;
      }
    }
    return settingsCtrlLoading;
  };
  window.isSettingsOpenOrOpening = () => {
    if (settingsWantOpen) return true;
    const node = document.getElementById('settings');
    return Boolean(node && !node.hidden && !node.classList.contains('is-closing'));
  };
  window.openSettings = async (id) => {
    window.closeMenu?.();
    settingsWantOpen = true;
    const seq = ++settingsOpenSeq;
    const modal = document.getElementById('settings');
    const btn = document.getElementById('settingsBtn');
    if (modal && !modal.hidden && modal.classList.contains('is-closing')) window.cancelAnimatedClose?.(modal);
    if (settingsCtrl) { if (seq === settingsOpenSeq && settingsWantOpen) settingsCtrl.open(id); return; }
    // 0ms 即时弹出设置外框与轻巧骨架，消除点完好几秒毫无反应的假死感
    if (modal) {
      const body = document.getElementById('setBody');
      if (body && !body.childElementCount) {
        body.innerHTML = '<div class="uload" data-settings-stub="1" style="padding:36px 18px">正在打开设置…</div>';
      }
      modal.dataset.settingsStubOpen = '1';
      modal.hidden = false;
      btn?.classList.add('on');
      window.AgyOverlayHistory?.push?.('settingsModal', (opts) => window.closeSettings?.(opts));
    }
    try {
      const ctrl = await window.ensureSettingsController({ withQuota: id === 'account' });
      btn?.classList.remove('is-loading');
      if (modal) delete modal.dataset.settingsStubOpen;
      const stubEl = document.querySelector('#setBody [data-settings-stub="1"]');
      if (stubEl) stubEl.remove();
      if (seq === settingsOpenSeq && settingsWantOpen) ctrl.open(id);
    } catch (err) {
      if (seq !== settingsOpenSeq) return;
      settingsWantOpen = false; btn?.classList.remove('is-loading', 'on');
      if (modal && modal.dataset.settingsStubOpen === '1') {
        delete modal.dataset.settingsStubOpen;
        modal.hidden = true;
        window.AgyOverlayHistory?.remove?.('settingsModal');
      }
      window.__agyPrewarm?.release?.('theme');
      window.toast?.(err?.message || '打开设置失败，请重试', { duration: 3600, tone: 'err' });
    }
  };
  window.closeSettings = (opts = {}) => {
    settingsWantOpen = false; settingsOpenSeq += 1; window.closeMenu?.();
    const btn = document.getElementById('settingsBtn');
    const modal = document.getElementById('settings');
    if (btn) { btn.classList.remove('on', 'is-loading'); try { btn.blur(); } catch { /* ignore */ } }
    if (modal && modal.dataset.settingsStubOpen === '1') {
      delete modal.dataset.settingsStubOpen;
      const stubEl = modal.querySelector('[data-settings-stub="1"]');
      if (stubEl) stubEl.remove();
      window.AgyOverlayHistory?.remove?.('settingsModal', { fromPopState: Boolean(opts?.fromPopState) });
      modal.hidden = true;
      window.__agyPrewarm?.release?.('theme');
      return;
    }
    if (modal?.classList.contains('is-closing')) {
      window.AgyOverlayHistory?.remove?.('settingsModal', { fromPopState: Boolean(opts?.fromPopState) });
      return;
    }
    settingsCtrl?.close?.(opts); window.__agyPrewarm?.release?.('theme');
  };

  if (!window.__agyRightPanelLoaded) {
    const loadRp = () => loadMod('rightPanel').then(() => Boolean(window.__agyRightPanelLoaded));
    const deferRp = (fnName) => {
      const stub = (...args) => loadRp().then((ok) => (
        ok && typeof window[fnName] === 'function' && !window[fnName].__isStub ? window[fnName](...args) : undefined
      ));
      stub.__isStub = true;
      return stub;
    };
    window.RIGHT_PANEL_STATE_KEY = 'agy.rightPanelState.v1';
    window.rpCenterState = null;
    window.getActiveRightTabObj = () => null;
    window.isRightCenterModalOpen = () => false;
    window.saveRightPanelState = () => {};
    window.closeRightPanelTab = () => {};
    window.renderRpTabBar = () => {};
    window.closeRightCenterModal = () => {};
    window.dockCenterModalToRight = () => {};
    window.expandActiveRightTabToCenter = () => {};
    window.restoreRightPanelState = () => {
      if (typeof window.isMobile === 'function' && window.isMobile()) return;
      const saved = typeof window.readJson === 'function' ? window.readJson(window.RIGHT_PANEL_STATE_KEY) : null;
      if (!saved || saved.open !== true) return;
      loadRp().then((ok) => {
        if (ok && typeof window.restoreRightPanelState === 'function' && !window.restoreRightPanelState.__isStub) {
          window.restoreRightPanelState();
        }
      });
    };
    window.restoreRightPanelState.__isStub = true;
    window.renderRightPanel = () => {
      const rp = document.getElementById('rightPanel');
      if (!rp || rp.hidden) return;
      loadRp().then((ok) => {
        if (ok && typeof window.renderRightPanel === 'function' && !window.renderRightPanel.__isStub) window.renderRightPanel();
      });
    };
    window.renderRightPanel.__isStub = true;
    for (const fnName of ['openRightPanel', 'activateOrCreateRightTab', 'prewarmWorkspaceFileTree', 'openRightCenterModal', 'openFileInCenterModal']) {
      window[fnName] = deferRp(fnName);
    }
    const rpBtn = document.getElementById('rightToggleBtn');
    if (rpBtn) {
      const onRpHover = () => {
        rpBtn.removeEventListener('pointerenter', onRpHover);
        if (!window.__agyRightPanelLoaded) window.AgyLazy?.prefetch?.('rightPanel');
      };
      rpBtn.addEventListener('pointerenter', onRpHover, { passive: true });
    }
  }

  // ── 10. Search & Select-to-Quote (/apps/dsh-search-quote.js) ──
  if (!window.__agySearchQuoteLoaded) {
    let sqLoading = null;
    const loadSq = () => {
      if (window.__agySearchQuoteLoaded) return Promise.resolve(true);
      if (!sqLoading) {
        sqLoading = loadMod('searchQuote').then(() => Boolean(window.__agySearchQuoteLoaded)).finally(() => { sqLoading = null; });
      }
      return sqLoading;
    };
    const deferSq = (fnName) => {
      const stub = (...args) => loadSq().then((ok) => (
        ok && typeof window[fnName] === 'function' && !window[fnName].__isStub ? window[fnName](...args) : undefined
      ));
      stub.__isStub = true;
      return stub;
    };
    window.convSearch = {
      open: false, listOpen: false, searching: false, query: '', matches: [], total: 0, truncated: false,
      activeIdx: -1, jumpedIdx: -1, inited: false,
    };
    window.isGlobalSearchOpen = () => false;
    window.clearSessionSearchMarks = () => {};
    window.closeSessionSearch = () => {};
    window.closeGlobalSearch = () => {};
    window.closeOfflineTranslatePop = () => {};
    window.hidePreviewSelectionBar = () => {};
    window.hideQuoteFloatBtn = () => {};
    window.renderQuoteDock = () => {
      if (!window.S?.quote) {
        const dock = document.getElementById('quoteDock');
        if (dock) { dock.hidden = true; dock.innerHTML = ''; }
        return;
      }
      loadSq().then((ok) => {
        if (ok && typeof window.renderQuoteDock === 'function' && !window.renderQuoteDock.__isStub) window.renderQuoteDock();
      });
    };
    window.renderQuoteDock.__isStub = true;
    window.initSessionSearch = () => { window.__agyWantInitSessionSearch = true; };
    window.initSelectToQuote = () => {
      window.__agyWantInitSelectToQuote = true;
      const checkSel = () => {
        if (window.__agySearchQuoteLoaded) {
          document.removeEventListener('selectionchange', checkSel);
          document.removeEventListener('mouseup', checkSel);
          return;
        }
        const sel = window.getSelection?.();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return;
        const txt = String(sel.toString() || '').trim();
        if (txt.length < 2) return;
        const anc = sel.getRangeAt(0).commonAncestorContainer;
        const elNode = anc?.nodeType === 1 ? anc : anc?.parentElement;
        if (!elNode?.closest?.('.msg-ai, .msg-user') || !document.getElementById('thread')?.contains(elNode)) return;
        document.removeEventListener('selectionchange', checkSel);
        document.removeEventListener('mouseup', checkSel);
        loadSq().then((ok) => {
          if (ok) document.dispatchEvent(new Event('mouseup'));
        });
      };
      document.addEventListener('selectionchange', checkSel, { passive: true });
      document.addEventListener('mouseup', checkSel, { passive: true });
    };
    for (const fnName of ['openGlobalSearch', 'openSessionSearch', 'runSessionSearch', 'stepSessionSearch', 'jumpToQuotedPassage']) {
      window[fnName] = deferSq(fnName);
    }
  }

  // ── 11. Quota & Account Popovers (/apps/dsh-quota.js) ──
  if (!window.__agyQuotaLoaded) {
    let quotaLoading = null;
    const loadQuota = () => {
      if (window.__agyQuotaLoaded) return Promise.resolve(true);
      if (!quotaLoading) {
        quotaLoading = loadMod('quota').then(() => Boolean(window.__agyQuotaLoaded)).finally(() => { quotaLoading = null; });
      }
      return quotaLoading;
    };
    const preopenAgyAuthPopup = (winName = 'agyGoogleAuth', loadingTitle = '正在打开 Google 授权页…') => {
      try {
        const w = window.open('about:blank', winName, 'width=540,height=680');
        if (w && w.document) {
          w.document.title = loadingTitle;
          w.document.body.innerHTML = `<div style="font-family:system-ui,-apple-system,sans-serif;padding:40px 24px;text-align:center;color:#334155;font-size:14px">${loadingTitle}</div>`;
        }
        return w || null;
      } catch {
        return null;
      }
    };
    window.__agyPreopenAuthPopup = preopenAgyAuthPopup;
    const deferQuota = (fnName) => {
      const preopenSpec = fnName === 'triggerAgyCliLogin' || fnName === 'startAgyCliLoginFlow'
        ? ['agyGoogleAuth', '正在连接 Google 授权页，请稍候…']
        : (fnName === 'startOpenDesignDeviceAuth' ? ['agyOpenDesignAuth', '正在打开 Open Design 授权页…'] : null);
      const stub = (...args) => {
        // 必须在用户点击的同步调用栈内预开弹窗，避免等待懒加载脚本后手势失效被浏览器拦截
        const prePopup = preopenSpec ? preopenAgyAuthPopup(preopenSpec[0], preopenSpec[1]) : null;
        return loadQuota().then((ok) => {
          if (ok && typeof window[fnName] === 'function' && !window[fnName].__isStub) {
            if (preopenSpec && prePopup) {
              const first = (args[0] && typeof args[0] === 'object') ? { ...args[0], prePopup } : { prePopup };
              return window[fnName](first, ...args.slice(1));
            }
            return window[fnName](...args);
          }
          if (prePopup && !prePopup.closed) {
            try { prePopup.close(); } catch {}
          }
          return undefined;
        });
      };
      stub.__isStub = true;
      return stub;
    };
    window.QUOTA_AUTO_INTERVAL_MS = 5 * 60 * 1000;
    window.quotaAutoTimer = null;
    window.pendingCliLogin = null;
    window.closeAcctPopover = () => {};
    window.closeUsagePopover = () => {};
    window.stopQuotaPolling = () => {};
    window.syncAcctPopoverSize = () => {};
    window.renderAcctPopover = () => {};
    window.updateUsageFabBadge = () => {};
    window.setAgyAuthError = () => {};
    window.clearShadowAgyHostCookies = () => {};
    window.writeCleanAgyHostCookie = () => {};
    window.getAgyAuthError = () => '';
    window.getQuotaLoadState = () => ({ loading: false, error: '', lastFetchedAt: 0 });
    window.getQuotaProvidersList = () => [];
    for (const fnName of [
      'refreshQuota', 'refreshLocalTokenUsage', 'openUsagePopover', 'openAcctPopover', 'toggleAcctPopover',
      'prewarmAcctPopover', 'renderQuotaContent', 'renderDailyTokenDashboard',
      'logoutGoogleAccount', 'triggerAgyCliLogin', 'submitAgyCliCode', 'startAgyCliLoginFlow',
      'refreshAccountModelsAndState', 'startOpenDesignDeviceAuth', 'cancelOpenDesignDeviceAuth',
    ]) {
      window[fnName] = deferQuota(fnName);
    }
    const usageFab = document.getElementById('usageFab');
    if (usageFab) {
      usageFab.addEventListener('click', (e) => {
        if (window.__agyQuotaLoaded) return;
        e.stopPropagation();
        window.openUsagePopover();
      });
    }
  }

  // ── 12. Composer Context Menu & Prompt Library (/apps/dsh-composer-menu.js) ──
  if (!window.__agyComposerMenuLoaded) {
    let cmLoading = null;
    const loadComposerMenu = () => {
      if (window.__agyComposerMenuLoaded) return Promise.resolve(true);
      if (!cmLoading) {
        cmLoading = loadMod('composerMenu').then(() => Boolean(window.__agyComposerMenuLoaded)).finally(() => { cmLoading = null; });
      }
      return cmLoading;
    };
    window.closeComposerContextMenu = () => {};
    window.__agyOpenComposerContextMenu = (...args) => loadComposerMenu().then((ok) => {
      if (ok && typeof window.__agyOpenComposerContextMenu === 'function' && !window.__agyOpenComposerContextMenu.__isStub) {
        return window.__agyOpenComposerContextMenu(...args);
      }
      return undefined;
    });
    window.__agyOpenComposerContextMenu.__isStub = true;
    window.AgyPrompts = {
      __isStub: true,
      closePopover: () => {},
      togglePopover: (...args) => loadComposerMenu().then((ok) => {
        if (ok && window.AgyPrompts && !window.AgyPrompts.__isStub) return window.AgyPrompts.togglePopover?.(...args);
        return undefined;
      }),
    };
    const promptsFab = document.getElementById('promptsFab');
    if (promptsFab) {
      promptsFab.addEventListener('click', (ev) => {
        if (window.__agyComposerMenuLoaded) return;
        ev.preventDefault();
        ev.stopPropagation();
        window.AgyPrompts.togglePopover();
      });
    }
    const composer = document.getElementById('composer');
    if (composer) {
      const onCompHover = () => {
        composer.removeEventListener('pointerenter', onCompHover);
        if (!window.__agyComposerMenuLoaded) window.AgyLazy?.prefetch?.('composerMenu');
      };
      composer.addEventListener('pointerenter', onCompHover, { passive: true });
      composer.addEventListener('contextmenu', (e) => {
        if (window.__agyComposerMenuLoaded) return;
        if (window.AgyTouch?.isNativePassthrough?.() || e.shiftKey) return;
        if (e.target?.closest?.('.kmenu, .page-ctx-menu, .composer-mascot')) return;
        e.preventDefault();
        e.stopPropagation();
        const x = e.clientX;
        const y = e.clientY;
        loadComposerMenu().then((ok) => { if (ok) window.__agyOpenComposerContextMenu?.(x, y); });
      });
      const inp = document.getElementById('input');
      if (inp) {
        const onFirstInputFocus = () => {
          inp.removeEventListener('focus', onFirstInputFocus);
          if (!window.__agyComposerMenuLoaded) loadComposerMenu();
        };
        inp.addEventListener('focus', onFirstInputFocus, { passive: true });
      }
    }
  }
})();
