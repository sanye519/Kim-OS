'use strict';

/* ── Desktop Blank-Page Custom Right-Click Context Menu (with cascading hover/click submenus) ── */
(() => {
  const BLOCK_SEL = [
    'input', 'textarea', 'select', '[contenteditable="true"]',
    'a[href]', 'img', 'video', 'audio', 'canvas', 'iframe', 'pre', 'code',
    '.md', '.msg-user', '.msg-ai', '.msg-bubble',
    '.kmenu', '.ctx-menu', '.menu', '.page-ctx-menu', '.page-ctx-sub', '.ctx-sub-bridge',
    '.settings', '.gemini-modal', '.docprev-backdrop', '.rp-center-backdrop',
    '.confirm-backdrop', '.media-lightbox', '.acct-popover',
    '.bg-agents-pop', '.usage-popover', '.ideas-popover', '.ideas-capture-backdrop', '.ctx-popover',
    '.session', '.pin-card', '.proj-hd',
  ].join(',');

  const MOBILE_BLOCK_SEL = [
    BLOCK_SEL,
    'button', '.composer', '.composer-stage', '.bg-agents-bar', '.ask-dock',
    '.hero-ws-pill', '.conv-toc', '.conv-search-bar', '.goal-bar', '.side', '.right-panel',
    '.tl-head', '.tl-body', '.think-text', '.notify-card', '.ask-settled',
    '.rev-pop', '.ideas-ctx-menu', '.pm-quick-editor', '.office-backdrop', '.capsule-backdrop',
  ].join(',');

  let activeMenu = null;
  let activeMenuAnchor = null;
  let activeMenuViewportAbort = null;
  let activeSub = null;
  let activeSubBridge = null;
  let activeSubRow = null;
  let subCloseTimer = null;
  let lastCustomOpenAt = 0;
  let mobileHoldTimer = null;
  let mobileHoldStartX = 0;
  let mobileHoldStartY = 0;
  let mobileHoldCurX = 0;
  let mobileHoldCurY = 0;
  let mobileHoldTarget = null;
  let mobileHoldReleaseGuard = null;
  let mobileSlideSession = null;
  let mobileSuppressUntil = 0;

  const isDesktopPointer = () => {
    if (typeof isMobile === 'function' && isMobile()) return false;
    if (window.matchMedia && !window.matchMedia('(pointer: fine)').matches) return false;
    return true;
  };

  const closeSub = (immediate = false) => {
    if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; }
    if (activeSubRow) { activeSubRow.classList.remove('is-sub-open'); activeSubRow = null; }
    if (activeSubBridge) {
      activeSubBridge.remove();
      activeSubBridge = null;
    }
    if (activeSub) {
      const closingSub = activeSub;
      activeSub = null;
      if (!immediate && typeof animateOutAndRemove === 'function') animateOutAndRemove(closingSub, 135);
      else closingSub.remove();
    }
  };

  const scheduleCloseSub = (delay = 180) => {
    if (subCloseTimer) clearTimeout(subCloseTimer);
    subCloseTimer = setTimeout(() => { subCloseTimer = null; closeSub(); }, delay);
  };

  const closePageCtxMenu = (immediate = false, opts = {}) => {
    window.AgyOverlayHistory?.remove?.('pageCtxMenu', { fromPopState: Boolean(opts?.fromPopState) });
    if (activeMenuViewportAbort) {
      activeMenuViewportAbort.abort();
      activeMenuViewportAbort = null;
    }
    activeMenuAnchor = null;
    closeSub(immediate);
    if (activeMenu) {
      const closingMenu = activeMenu;
      activeMenu = null;
      if (!immediate && typeof animateOutAndRemove === 'function') animateOutAndRemove(closingMenu, 135);
      else closingMenu.remove();
    }
  };
  window.__agyClosePageContextMenu = closePageCtxMenu;

  const makeIconNode = (iconName) => {
    if (iconName === 'ideas' && window.kimiIcon) {
      const ico = window.kimiIcon('ideas', 'page-ctx-ico page-ctx-ico-ideas');
      ico.style.color = '#facc15';
      return ico;
    }
    if (iconName && window.kimiIcon) return window.kimiIcon(iconName, 'page-ctx-ico');
    return null;
  };

  const positionPopup = (node, x, y) => {
    window.AgyUI.positionFloatingMenu(node, x, y, {
      maxCssHeight: 360,
      defaultW: 210,
      defaultH: 200,
    });
  };

  const bindPageMenuViewportSync = (menu) => {
    if (activeMenuViewportAbort) activeMenuViewportAbort.abort();
    const vv = window.visualViewport;
    if (!vv || !menu) return;
    const ac = new AbortController();
    activeMenuViewportAbort = ac;
    const sync = () => {
      if (activeMenu === menu && menu.isConnected && activeMenuAnchor) {
        positionPopup(menu, activeMenuAnchor.x, activeMenuAnchor.y);
      }
    };
    vv.addEventListener('resize', sync, { passive: true, signal: ac.signal });
    vv.addEventListener('scroll', sync, { passive: true, signal: ac.signal });
  };

  const openSubMenu = (parentRow, buildItems) => {
    if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; }
    if (activeSubRow === parentRow && activeSub) return;
    closeSub();
    const items = typeof buildItems === 'function' ? buildItems() : [];
    if (!items.length || !activeMenu) return;

    const sub = el('div', 'ctx-menu page-ctx-sub');
    sub.setAttribute('role', 'menu');
    for (const it of items) {
      if (it.sep) {
        sub.appendChild(el('div', 'ctx-sep'));
        continue;
      }
      const btn = el('button', 'ctx-item page-ctx-item' + (it.active ? ' is-active' : ''));
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      if (it.disabled) btn.disabled = true;
      if (it.icon) {
        const ico = makeIconNode(it.icon);
        if (ico) btn.appendChild(ico);
      }
      btn.appendChild(el('span', 'page-ctx-lbl', it.label));
      if (it.active && window.kimiIcon) {
        btn.appendChild(window.kimiIcon('check', 'page-ctx-chk'));
      }
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const keepOpen = Boolean(it.keepOpen);
        if (!keepOpen) closePageCtxMenu();
        if (typeof it.onSelect === 'function') it.onSelect(ev);
      });
      sub.appendChild(btn);
    }

    const bridge = el('div', 'ctx-sub-bridge');
    sub.addEventListener('mouseenter', () => {
      if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; }
    });
    bridge.addEventListener('mouseenter', () => {
      if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = null; }
    });
    sub.addEventListener('mouseleave', (ev) => {
      if (bridge.contains(ev.relatedTarget) || activeMenu?.contains(ev.relatedTarget)) return;
      scheduleCloseSub(180);
    });
    bridge.addEventListener('mouseleave', (ev) => {
      if (sub.contains(ev.relatedTarget) || activeMenu?.contains(ev.relatedTarget)) return;
      scheduleCloseSub(180);
    });
    document.body.appendChild(sub);
    document.body.appendChild(bridge);

    if (window.AgyTouch?.placeSubmenuWithBridge) {
      window.AgyTouch.placeSubmenuWithBridge(sub, activeMenu, parentRow, bridge);
    } else {
      const menuRect = activeMenu.getBoundingClientRect();
      const rowRect = parentRow.getBoundingClientRect();
      const subW = sub.offsetWidth || 196;
      const subH = sub.offsetHeight || 160;
      const pad = 8;
      const openRight = menuRect.right + 6 + subW <= window.innerWidth - pad;
      const left = openRight ? (menuRect.right + 6) : Math.max(pad, menuRect.left - subW - 6);
      const top = Math.max(pad, Math.min(rowRect.top - 5, window.innerHeight - subH - pad));
      sub.style.left = left + 'px';
      sub.style.top = top + 'px';
    }
    parentRow.classList.add('is-sub-open');
    activeSub = sub;
    activeSubBridge = bridge;
    activeSubRow = parentRow;
  };

  const withOfficeSuite = (fn) => {
    const run = () => {
      if (window.AgyOffice) fn(window.AgyOffice);
      else if (typeof toast === 'function') toast('Office 模块未就绪');
    };
    if (window.AgyOffice) run();
    else if (window.AgyLazy?.load) {
      window.AgyLazy.load('officeSuite').then(run).catch(() => {
        if (typeof toast === 'function') toast('Office 模块加载失败');
      });
    } else run();
  };

  const buildMenuItems = (clickX, clickY, { mobileMode = false } = {}) => {
    const tt = (key, fallback, vars) => (window.AgyI18n ? window.AgyI18n.t(key, fallback, vars) : String(fallback ?? key));
    const officeEnabled = !window.AgyModules || window.AgyModules.isEnabled('office-suite');
    return [
      {
        icon: 'chat-new',
        label: tt('nav.newSession', '新建会话'),
        onSelect: () => {
          const btn = $('new');
          if (btn) btn.click();
          else if (typeof newSession === 'function') newSession();
        },
      },
      {
        icon: 'folder-plus',
        label: tt('pageMenu.newWorkspace', '新建工作区'),
        onSelect: () => {
          const btn = $('projAddBtn');
          if (btn) btn.click();
          else if (typeof openWorkspaceModal === 'function') openWorkspaceModal('open');
        },
      },
      officeEnabled ? {
        icon: 'file',
        label: tt('pageMenu.newDoc', '新建文档'),
        submenu: () => [
          {
            icon: 'file',
            label: tt('pageMenu.newXlsx', '新建 Excel 表格'),
            onSelect: () => withOfficeSuite((api) => api.createAndOpen('xlsx')),
          },
          {
            icon: 'file',
            label: tt('pageMenu.newDocx', '新建 Word 文档'),
            onSelect: () => withOfficeSuite((api) => api.createAndOpen('docx')),
          },
          {
            icon: 'file',
            label: tt('pageMenu.newPptx', '新建 PPT 演示'),
            onSelect: () => withOfficeSuite((api) => api.createAndOpen('pptx')),
          },
          { sep: true },
          {
            icon: 'folder',
            label: tt('pageMenu.openDoc', '打开已有文档…'),
            onSelect: () => withOfficeSuite((api) => api.openPicker()),
          },
        ],
      } : null,
      { sep: true },
      {
        icon: 'chat-bubble',
        label: tt('pageMenu.btw', '旁路'),
        onSelect: () => {
          if (window.AgyBtw?.open) window.AgyBtw.open();
          else if (typeof openRightCenterModal === 'function') openRightCenterModal('btw');
        },
      },
      {
        icon: 'ideas',
        label: tt('pageMenu.newIdea', '新建收藏'),
        onSelect: () => {
          window.AgyIdeas?.openQuickCapture?.();
        },
      },
      { sep: true },
      ...(mobileMode
        ? [{
            icon: 'refresh',
            label: tt('pageMenu.refreshPage', '刷新页面'),
            onSelect: () => {
              if (typeof window.hardReloadPage === 'function') window.hardReloadPage();
              else location.reload();
            },
          }]
        : []),
      {
        icon: 'refresh',
        label: tt('pageMenu.restart', '强制重启'),
        onSelect: () => {
          triggerGatewayRestart();
        },
      },
      ...(mobileMode
        ? [{
            icon: 'settings',
            label: tt('pageMenu.openSettings', '打开设置'),
            onSelect: () => {
              if (typeof openSettings === 'function') openSettings();
            },
          }]
        : []),
    ].filter(Boolean);
  };

  const renderMobileDrillItems = (menu, anchorX, anchorY, items, backTitle = '') => {
    menu.innerHTML = '';
    if (backTitle) {
      const backBtn = el('button', 'ctx-item page-ctx-item page-ctx-back');
      backBtn.type = 'button';
      if (window.kimiIcon) backBtn.appendChild(window.kimiIcon('chevron-left', 'page-ctx-ico'));
      backBtn.appendChild(el('span', 'page-ctx-lbl', backTitle));
      backBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        renderMobileDrillItems(menu, anchorX, anchorY, buildMenuItems(anchorX, anchorY, { mobileMode: true }), '');
      });
      menu.appendChild(backBtn);
    }
    for (const it of items) {
      if (it.sep) {
        menu.appendChild(el('div', 'ctx-sep'));
        continue;
      }
      const btn = el('button', 'ctx-item page-ctx-item' + (it.submenu ? ' has-sub' : '') + (it.active ? ' is-active' : ''));
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      if (it.disabled) btn.disabled = true;
      if (it.icon) {
        const ico = makeIconNode(it.icon);
        if (ico) btn.appendChild(ico);
      }
      btn.appendChild(el('span', 'page-ctx-lbl', it.label));
      if (it.active && window.kimiIcon) btn.appendChild(window.kimiIcon('check', 'page-ctx-chk'));
      if (it.submenu && window.kimiIcon) btn.appendChild(window.kimiIcon('chevron-right', 'page-ctx-chev'));
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (it.submenu) {
          const subItems = typeof it.submenu === 'function' ? it.submenu() : [];
          renderMobileDrillItems(menu, anchorX, anchorY, subItems, it.label);
        } else {
          closePageCtxMenu();
          if (typeof it.onSelect === 'function') it.onSelect(ev);
        }
      });
      menu.appendChild(btn);
    }
    positionPopup(menu, anchorX, anchorY);
  };

  const openPageCtxMenu = (x, y, { mobileMode = false } = {}) => {
    closePageCtxMenu(true);
    if (typeof closeMenu === 'function') closeMenu();
    if (typeof closeSessionMenu === 'function') closeSessionMenu();
    if (typeof closeAcctPopover === 'function') closeAcctPopover();

    const menu = el('div', 'ctx-menu page-ctx-menu' + (mobileMode ? ' is-mobile-drill' : ''));
    menu.setAttribute('role', 'menu');
    activeMenuAnchor = { x, y };
    if (mobileMode) {
      document.body.appendChild(menu);
      activeMenu = menu;
      lastCustomOpenAt = Date.now();
      window.AgyOverlayHistory?.push?.('pageCtxMenu', (opts) => closePageCtxMenu(false, opts));
      renderMobileDrillItems(menu, x, y, buildMenuItems(x, y, { mobileMode: true }), '');
      bindPageMenuViewportSync(menu);
      window.AgyTouch?.attachMenuSlideSelect?.(menu, {
        getContainers: () => [activeMenu, activeSub],
        itemSelector: '.page-ctx-item:not(:disabled)',
        requireMovePx: 8,
        nativeHandoffMs: 2000,
        close: closePageCtxMenu,
        onNativeHandoff: (hx, hy, orig) => {
          closePageCtxMenu();
          window.AgyTouch?.handoffToNativeSelection?.(hx, hy, orig);
        },
      });
      return;
    }
    for (const it of buildMenuItems(x, y, { mobileMode: false })) {
      if (it.sep) {
        menu.appendChild(el('div', 'ctx-sep'));
        continue;
      }
      const btn = el('button', 'ctx-item page-ctx-item' + (it.submenu ? ' has-sub' : ''));
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      if (it.submenu) btn.setAttribute('aria-haspopup', 'menu');
      const ico = makeIconNode(it.icon);
      if (ico) btn.appendChild(ico);
      btn.appendChild(el('span', 'page-ctx-lbl', it.label));
      if (it.hint) {
        btn.appendChild(el('span', 'page-ctx-hint', it.hint));
      }
      if (it.submenu && window.kimiIcon) {
        btn.appendChild(window.kimiIcon('chevron-right', 'page-ctx-chev'));
      }
      if (it.submenu) {
        btn.addEventListener('mouseenter', () => openSubMenu(btn, it.submenu));
        btn.addEventListener('mouseleave', (ev) => {
          if (activeSub?.contains(ev.relatedTarget) || activeSubBridge?.contains(ev.relatedTarget)) return;
          scheduleCloseSub(190);
        });
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (activeSubRow === btn && activeSub) closeSub();
          else openSubMenu(btn, it.submenu);
        });
      } else {
        btn.addEventListener('mouseenter', () => {
          if (activeSub) scheduleCloseSub(160);
        });
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closePageCtxMenu();
          if (typeof it.onSelect === 'function') it.onSelect(ev);
        });
      }
      menu.appendChild(btn);
    }

    document.body.appendChild(menu);
    activeMenu = menu;
    lastCustomOpenAt = Date.now();
    positionPopup(menu, x, y);
    bindPageMenuViewportSync(menu);
  };

  const endMobileSlide = () => {
    if (mobileSlideSession) {
      mobileSlideSession.cancel();
      mobileSlideSession = null;
    }
    window.__agyMobileMenuSliding = false;
  };

  const clearMobileHold = () => {
    if (mobileHoldTimer) {
      clearTimeout(mobileHoldTimer);
      mobileHoldTimer = null;
    }
    if (mobileHoldReleaseGuard) {
      mobileHoldReleaseGuard();
      mobileHoldReleaseGuard = null;
    }
    mobileHoldTarget = null;
  };

  const isMobileMainBlankEligible = (target) => {
    if (!(typeof isMobile === 'function' && isMobile())) return false;
    if (window.AgyTouch?.isNativePassthrough?.()) return false;
    if (window.__agyMobilePanelResizing) return false;
    const app = $('app');
    const rp = $('rightPanel');
    if (app?.classList.contains('mobile-open') || app?.classList.contains('mobile-right-open')) return false;
    if (rp && !rp.hidden && !rp.classList.contains('is-closing')) return false;
    if ($('settings')?.hidden === false) return false;
    if ($('worktreeModal')?.hidden === false) return false;
    if (typeof isGeminiModalOpen === 'function' && isGeminiModalOpen()) return false;
    if (typeof isFlowModalOpen === 'function' && isFlowModalOpen()) return false;
    if (typeof isFilePickerModalOpen === 'function' && isFilePickerModalOpen()) return false;
    if (typeof isDocPreviewOpen === 'function' && isDocPreviewOpen()) return false;
    if (typeof lightboxState !== 'undefined' && lightboxState) return false;
    if (window.AgyTouch?.isExclusiveGestureActive?.()) return false;
    if (String(window.getSelection?.()?.toString() || '').trim()) return false;
    if (!target || target.nodeType !== 1) return false;
    return !target.closest(MOBILE_BLOCK_SEL);
  };

  document.addEventListener('touchstart', (e) => {
    clearMobileHold();
    if (activeMenu) {
      if (Date.now() < mobileSuppressUntil) return;
      if (!activeMenu.contains(e.target) && !activeSub?.contains(e.target)) {
        window.AgyTouch?.cancelSidebarSwipe?.(240);
        window.AgyTouch?.suppressNextClick?.(360);
        closePageCtxMenu();
      }
      return;
    }
    endMobileSlide();
    if (e.touches.length !== 1) return;
    const target = e.target && e.target.nodeType === 1 ? e.target : null;
    if (!isMobileMainBlankEligible(target)) return;
    const t = e.touches[0];
    mobileHoldStartX = t.clientX;
    mobileHoldStartY = t.clientY;
    mobileHoldCurX = mobileHoldStartX;
    mobileHoldCurY = mobileHoldStartY;
    mobileHoldTarget = target;
    mobileHoldReleaseGuard = window.AgyTouch?.acquireGuard ? window.AgyTouch.acquireGuard() : null;
    mobileHoldTimer = setTimeout(() => {
      mobileHoldTimer = null;
      const holdTgt = mobileHoldTarget;
      const relGuard = mobileHoldReleaseGuard;
      mobileHoldReleaseGuard = null;
      mobileHoldTarget = null;
      if (!isMobileMainBlankEligible(holdTgt)) {
        relGuard?.();
        return;
      }
      mobileSuppressUntil = Date.now() + 450;
      window.AgyTouch?.suppressContextMenu?.(550);
      openPageCtxMenu(mobileHoldCurX, mobileHoldCurY, { mobileMode: true });
      if (typeof window.__agyHaptic === 'function') window.__agyHaptic('longpress');
      else try { navigator.vibrate?.(12); } catch { /* ignore */ }
      if (window.AgyTouch && typeof window.AgyTouch.startSlideSession === 'function') {
        mobileSlideSession = window.AgyTouch.startSlideSession({
          inputKind: 'touch',
          startX: mobileHoldCurX,
          startY: mobileHoldCurY,
          originTarget: holdTgt,
          getContainers: () => [activeMenu, activeSub],
          itemSelector: '.page-ctx-item:not(:disabled)',
          requireMovePx: 8,
          nativeHandoffMs: 2000,
          onNativeHandoff: (hx, hy, orig) => {
            mobileSlideSession = null;
            mobileSuppressUntil = 0;
            closePageCtxMenu();
            relGuard?.();
            window.AgyTouch.handoffToNativeSelection(hx, hy, orig);
          },
          onReleaseOutside: () => {
            closePageCtxMenu();
          },
          onEnd: () => {
            mobileSlideSession = null;
            mobileSuppressUntil = Date.now() + 360;
            relGuard?.();
          },
        });
      } else {
        relGuard?.();
      }
    }, 400);
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!mobileHoldTimer || !e.touches.length) return;
    const t = e.touches[0];
    mobileHoldCurX = t.clientX;
    mobileHoldCurY = t.clientY;
    if (Math.hypot(mobileHoldCurX - mobileHoldStartX, mobileHoldCurY - mobileHoldStartY) > 10) {
      clearMobileHold();
    }
  }, { passive: true });

  document.addEventListener('touchend', () => {
    clearMobileHold();
  }, { passive: true });

  document.addEventListener('touchcancel', () => {
    clearMobileHold();
  }, { passive: true });

  document.addEventListener('contextmenu', (e) => {
    if (window.AgyTouch?.isNativePassthrough?.()) return;
    if (Date.now() < mobileSuppressUntil) {
      e.preventDefault();
      return;
    }
    if (e.defaultPrevented || !isDesktopPointer()) return;
    if (e.shiftKey) {
      closePageCtxMenu();
      return;
    }
    // 自定义菜单已打开时再次右击，直接关闭自定义菜单并放行浏览器原生右键菜单
    if (activeMenu) {
      closePageCtxMenu(true);
      return;
    }
    const sel = String(window.getSelection?.()?.toString() || '').trim();
    if (sel) {
      closePageCtxMenu();
      return;
    }
    const target = e.target && e.target.nodeType === 1 ? e.target : null;
    if (!target || target.closest(BLOCK_SEL)) {
      closePageCtxMenu();
      return;
    }
    e.preventDefault();
    openPageCtxMenu(e.clientX, e.clientY);
  });

  document.addEventListener('mousedown', (e) => {
    if (!activeMenu) return;
    if (Date.now() < mobileSuppressUntil) return;
    if (e.button === 2) return;
    if (activeMenu.contains(e.target) || activeSub?.contains(e.target) || activeSubBridge?.contains(e.target)) return;
    closePageCtxMenu();
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeMenu) {
      e.stopPropagation();
      closePageCtxMenu();
    }
  });

  let lastResizeWidth = window.innerWidth;
  window.addEventListener('blur', closePageCtxMenu);
  window.addEventListener('resize', () => {
    const curW = window.innerWidth;
    const widthChanged = curW !== lastResizeWidth;
    lastResizeWidth = curW;
    if (!activeMenu) return;
    // 移动端长按/软键盘或地址栏高度变化时保持菜单并重新贴合可视区
    if (!widthChanged && activeMenu.classList.contains('is-mobile-drill')) {
      if (activeMenuAnchor) positionPopup(activeMenu, activeMenuAnchor.x, activeMenuAnchor.y);
      return;
    }
    closePageCtxMenu();
  });
  window.addEventListener('scroll', (e) => {
    if (!activeMenu) return;
    const tgt = e.target;
    if (activeMenu.contains(tgt) || activeSub?.contains(tgt)) return;
    // 模型流式大量输出时会自动设置 scrollTop 回底（程序化滚动），不应误关已弹出的右键/长按菜单
    const progAt = Number(tgt?._programmaticScrollAt || 0);
    if (progAt > 0 && (performance.now() - progAt) < 350) return;
    if (mobileSlideSession?.isActive?.() || Date.now() < mobileSuppressUntil) return;
    closePageCtxMenu();
  }, true);

  // Bind intent-based prewarming to high-frequency triggers (hover >= 120ms -> prefetch, auto-released on close/TTL)
  if ($('ctxRingBtn') && typeof prewarmCtxPopover === 'function') {
    window.__agyPrewarm?.bindIntent?.($('ctxRingBtn'), 'ctx-popover', (ctx) => prewarmCtxPopover(ctx), { delayMs: 120, ttlMs: 15000 });
  }
  if ($('usageFab') && typeof refreshQuota === 'function') {
    let lastQuotaPrewarmAt = 0;
    window.__agyPrewarm?.bindIntent?.($('usageFab'), 'quota-popover', () => {
      if (Date.now() - lastQuotaPrewarmAt < 30000) return;
      lastQuotaPrewarmAt = Date.now();
      refreshQuota(false).catch(() => {});
    }, { delayMs: 140, ttlMs: 15000 });
  }
})();

