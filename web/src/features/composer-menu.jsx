import { useLayoutEffect } from 'react';
import { renderReactHost, unmountReactHost } from '../shared/hosts.js';
import { KimiIcon } from '../shared/icons.jsx';
import {
  closeComposerPromptCard,
  ContextEditBinder,
  ComposerPromptFoot,
  closePromptsPopover,
  togglePromptsPopover,
  openComposerPromptCard,
  isPromptClickSuppressed,
  setPromptSlideSelectGuard,
} from './composer-prompts.jsx';
/* ============================================================================
 * dsh-composer-menu.jsx — Composer Context Menu, Rich Inline Copy/Paste & Quick Prompt Editor
 * (Split from dsh-composer.js; loaded immediately after dsh-composer.js)
 * ============================================================================ */

/* ── Composer Independent Right-Click Context Menu ── */
let composerCtxMenu = null;
let composerCtxAnchor = null;
let composerCtxViewportAbort = null;
let composerCtxSub = null;
let composerCtxSubBridge = null;
let composerCtxSubRow = null;
let composerSubCloseTimer = 0;
let composerMobileMode = false;
let composerMobileDrillStack = [];
let composerMobileHoldTimer = 0;
let composerMobileHoldX = 0;
let composerMobileHoldY = 0;
let composerMobileHoldCurX = 0;
let composerMobileHoldCurY = 0;
let composerMobileHoldTarget = null;
let composerMobileHoldReleaseGuard = null;
let composerMobileSlideSession = null;
let composerMobileSuppressUntil = 0;
let composerLastResizeWidth = window.innerWidth;

setPromptSlideSelectGuard(() => composerMobileMode || Date.now() < composerMobileSuppressUntil);

function clearComposerSubCloseTimer() {
  if (composerSubCloseTimer) { clearTimeout(composerSubCloseTimer); composerSubCloseTimer = 0; }
}

function closeComposerSub() {
  clearComposerSubCloseTimer();
  if (composerCtxSubRow) { composerCtxSubRow.classList.remove('is-sub-open'); composerCtxSubRow = null; }
  if (composerCtxSub) {
    unmountReactHost(composerCtxSub);
    composerCtxSub.remove();
    composerCtxSub = null;
  }
  if (composerCtxSubBridge) { composerCtxSubBridge.remove(); composerCtxSubBridge = null; }
}

function scheduleCloseComposerSub(delay = 200) {
  clearComposerSubCloseTimer();
  composerSubCloseTimer = setTimeout(() => {
    composerSubCloseTimer = 0;
    closeComposerSub();
  }, delay);
}

function endComposerMobileSlide() {
  const s = composerMobileSlideSession;
  composerMobileSlideSession = null;
  if (s && typeof s.isActive === 'function' && s.isActive()) {
    try { s.cancel(); } catch { /* ignore */ }
  }
}

function clearComposerMobileHold() {
  if (composerMobileHoldTimer) { clearTimeout(composerMobileHoldTimer); composerMobileHoldTimer = 0; }
  if (composerMobileHoldReleaseGuard) {
    try { composerMobileHoldReleaseGuard(); } catch { /* ignore */ }
    composerMobileHoldReleaseGuard = null;
  }
  composerMobileHoldTarget = null;
}

function closeComposerContextMenu() {
  if (composerCtxViewportAbort) {
    composerCtxViewportAbort.abort();
    composerCtxViewportAbort = null;
  }
  composerCtxAnchor = null;
  closeComposerSub();
  composerMobileMode = false;
  composerMobileDrillStack = [];
  if (composerCtxMenu) {
    unmountReactHost(composerCtxMenu);
    composerCtxMenu.remove();
    composerCtxMenu = null;
  }
  closeComposerPromptCard();
}

function toggleComposerMascot() {
  const nextShow = UI.showComposerMascot === false;
  UI.showComposerMascot = nextShow;
  saveUI();
  if (typeof applyMascots === 'function') applyMascots();
  if (typeof settingsCtrl !== 'undefined' && settingsCtrl) {
    try { settingsCtrl.refreshIfOpen?.('general'); } catch { /* ignore */ }
  }
}

function buildComposerMenuItems() {
  const tt = (key, fallback, vars) => (window.AgyI18n ? window.AgyI18n.t(key, fallback, vars) : String(fallback ?? key));
  const sendLabel = tt(UI.sendKey === 'ctrl-enter' ? 'composer.sendCtrlEnter' : 'composer.sendEnter', UI.sendKey === 'ctrl-enter' ? 'Ctrl+Enter 发送' : 'Enter 发送');
  const ideasEnabled = !window.AgyModules?.isEnabled || window.AgyModules.isEnabled('ideas');
  const ideasOpen = Boolean(window.AgyIdeas?.isPopoverOpen?.());
  return [
    // 输入与发送
    {
      icon: 'bolt',
      label: tt('menu.insertPrompt', '插入提示词'),
      submenu: () => {
        const list = (typeof pmItems !== 'undefined' && Array.isArray(pmItems)) ? pmItems : [];
        const rows = list.map((it, idx) => {
          const firstLine = String(it.body || '').split(/\r?\n/)[0].trim();
          const short = firstLine.length > 30 ? firstLine.slice(0, 30) + '…' : firstLine;
          return {
            label: short || '未命名提示词',
            title: String(it.body || ''),
            tipFoot: '右击或长按可修改内容、快捷键或删除',
            hint: it.hk || '右键/长按改',
            onContext: (cx, cy) => openComposerPromptCard({ idx, x: cx, y: cy }),
            onSelect: () => {
              if (typeof insertText === 'function') insertText(it.body);
              window.focusIfDesktop?.($('input'));
            },
          };
        });
        if (!rows.length) rows.push({ label: tt('menu.noPrompts', '暂无提示词模板'), disabled: true });
        rows.push({ pmFooter: true });
        return rows;
      },
    },
    {
      icon: 'chat-bubble',
      label: tt('menu.sendMode', '切换发送模式'),
      hint: sendLabel,
      onSelect: () => {
        UI.sendKey = UI.sendKey === 'ctrl-enter' ? 'enter' : 'ctrl-enter';
        saveUI();
        const next = tt(UI.sendKey === 'ctrl-enter' ? 'composer.sendCtrlEnter' : 'composer.sendEnter', UI.sendKey === 'ctrl-enter' ? 'Ctrl+Enter 发送' : 'Enter 发送');
        $('send')?.setAttribute('title', next);
        toast(tt('menu.switchedSend', '已切换为 {label}', { label: next }));
      },
    },
    // 核心收藏（居中独立分组）
    ...(ideasEnabled ? [
      { sep: true },
      {
        icon: 'ideas',
        label: tt('menu.favorites', '收藏夹'),
        active: ideasOpen,
        onSelect: () => {
          window.AgyIdeas?.togglePopover?.();
        },
      },
    ] : []),
    { sep: true },
    // 输入框外观与挂件
    {
      icon: 'sliders',
      label: tt('menu.opacity', '调整透明度'),
      submenu: () => [
        {
          label: tt('menu.opacityCurrent', '当前透光度 {pct}%', { pct: Math.round(normalizeComposerTransparency(UI.composerTransparency) * 100) }),
          disabled: true,
        },
        ...[0, 0.25, 0.45, 0.6, 0.75, 1].map((val) => ({
          label: val === 0
            ? tt('menu.opacityValue', '{pct}% 透光{def}', { pct: 0, def: tt('menu.opacityDefaultTag', '（默认）') })
            : (val === 1 ? '100%' : tt('menu.opacityValue', '{pct}% 透光{def}', { pct: Math.round(val * 100), def: '' })),
          active: Math.abs(normalizeComposerTransparency(UI.composerTransparency) - val) < 0.01,
          onSelect: () => {
            UI.composerTransparency = val;
            saveUI();
            applyComposerTransparency();
            if (typeof playGearDetentSound === 'function') playGearDetentSound(0.3, false);
          },
        })),
      ],
    },
    {
      icon: 'sparkles',
      label: tt('menu.mascot', 'Gemini 吉祥物'),
      active: UI.showComposerMascot !== false,
      onSelect: () => toggleComposerMascot(),
    },
  ];
}

function positionComposerCtxMenu(menu, x, y) {
  if (!menu || !menu.isConnected) return;
  window.AgyUI.positionFloatingMenu(menu, x, y, {
    maxCssHeight: 360,
    defaultW: 210,
    defaultH: 260,
  });
  if (menu.childElementCount > 0) menu.style.visibility = '';
}

function bindComposerCtxViewportSync(menu) {
  if (composerCtxViewportAbort) composerCtxViewportAbort.abort();
  const vv = window.visualViewport;
  if (!vv || !menu) return;
  const ac = new AbortController();
  composerCtxViewportAbort = ac;
  const sync = () => {
    if (composerCtxMenu === menu && menu.isConnected && composerCtxAnchor) {
      positionComposerCtxMenu(menu, composerCtxAnchor.x, composerCtxAnchor.y);
    }
  };
  vv.addEventListener('resize', sync, { passive: true, signal: ac.signal });
  vv.addEventListener('scroll', sync, { passive: true, signal: ac.signal });
}

function openDesktopSubmenu(it, btn, rootMenu, closeMenu) {
  clearComposerSubCloseTimer();
  if (composerCtxSubRow === btn && composerCtxSub?.isConnected) return;
  closeComposerSub();
  const subItems = typeof it.submenu === 'function' ? it.submenu() : [];
  if (!subItems.length || !btn || !btn.isConnected) return;
  if (!rootMenu || !rootMenu.isConnected) return;
  const sub = el('div', 'ctx-menu page-ctx-sub');
  sub.setAttribute('role', 'menu');
  renderReactHost(sub, (
    <ComposerCtxMenuView items={subItems} closeMenu={closeMenu} menuEl={sub} />
  ));
  const bridge = el('div', 'ctx-sub-bridge');
  sub.addEventListener('mouseenter', clearComposerSubCloseTimer);
  bridge.addEventListener('mouseenter', clearComposerSubCloseTimer);
  sub.addEventListener('mouseleave', (ev) => {
    if (composerCtxSubBridge?.contains(ev.relatedTarget) || rootMenu.contains(ev.relatedTarget)) return;
    scheduleCloseComposerSub(200);
  });
  bridge.addEventListener('mouseleave', (ev) => {
    if (sub.contains(ev.relatedTarget) || rootMenu.contains(ev.relatedTarget)) return;
    scheduleCloseComposerSub(200);
  });
  document.body.appendChild(sub);
  document.body.appendChild(bridge);
  if (window.AgyTouch?.placeSubmenuWithBridge) {
    window.AgyTouch.placeSubmenuWithBridge(sub, rootMenu, btn, bridge);
  } else {
    const r = btn.getBoundingClientRect();
    const mRect = rootMenu.getBoundingClientRect();
    const sw = sub.offsetWidth || 180;
    const sh = sub.offsetHeight || 120;
    const openRight = mRect.right + 6 + sw <= window.innerWidth - 8;
    sub.style.left = `${openRight ? mRect.right + 6 : Math.max(8, mRect.left - sw - 6)}px`;
    sub.style.top = `${Math.max(8, Math.min(r.top - 4, window.innerHeight - sh - 8))}px`;
  }
  btn.classList.add('is-sub-open');
  composerCtxSub = sub;
  composerCtxSubBridge = bridge;
  composerCtxSubRow = btn;
}

function ComposerCtxMenuItem({ it, drill = false, closeMenu, onDrill, menuEl }) {
  if (it.pmFooter) return <ComposerPromptFoot fromPanel={false} />;
  if (it.sep) return <div className="ctx-sep" />;
  const cls = 'ctx-item page-ctx-item' + (it.submenu ? ' has-sub' : '') + (it.active ? ' is-active' : '');
  const title = !drill && it.title ? it.title : undefined;
  const tipFoot = !drill && it.tipFoot ? it.tipFoot : undefined;
  const inner = (
    <>
      {it.icon ? (
        it.icon === 'ideas'
          ? <span style={{ display: 'contents', color: '#facc15' }}><KimiIcon name={it.icon} className="page-ctx-ico" /></span>
          : <KimiIcon name={it.icon} className="page-ctx-ico" />
      ) : null}
      <span className="page-ctx-lbl">{it.label}</span>
      {it.hint ? <span className="page-ctx-hint">{it.hint}</span> : null}
      {it.active ? <KimiIcon name="check" className="page-ctx-chk" /> : null}
      {it.submenu ? <KimiIcon name="chevron-right" className="page-ctx-chev" /> : null}
    </>
  );

  if (it.submenu) {
    if (drill) {
      return (
        <button
          type="button"
          role="menuitem"
          className={cls}
          disabled={Boolean(it.disabled)}
          onClick={(ev) => {
            ev.stopPropagation();
            const subItems = typeof it.submenu === 'function' ? it.submenu() : (Array.isArray(it.submenu) ? it.submenu : []);
            if (!subItems.length) return;
            onDrill?.(it.label || '返回', subItems);
          }}
        >{inner}</button>
      );
    }
    const openSub = (btn) => {
      const rootMenu = menuEl || btn?.closest?.('.ctx-menu') || composerCtxMenu;
      openDesktopSubmenu(it, btn, rootMenu, closeMenu);
    };
    return (
      <button
        type="button"
        role="menuitem"
        className={cls}
        disabled={Boolean(it.disabled)}
        title={title}
        onMouseEnter={(ev) => openSub(ev.currentTarget)}
        onMouseLeave={(ev) => {
          if (composerCtxSub?.contains(ev.relatedTarget) || composerCtxSubBridge?.contains(ev.relatedTarget)) return;
          scheduleCloseComposerSub(220);
        }}
        onClick={(ev) => {
          ev.stopPropagation();
          const btn = ev.currentTarget;
          if (composerCtxSubRow === btn && composerCtxSub?.isConnected) closeComposerSub();
          else openSub(btn);
        }}
      >{inner}</button>
    );
  }

  return (
    <ContextEditBinder openCtx={it.onContext}>
      {(rowRef) => (
        <button
          ref={rowRef}
          type="button"
          role="menuitem"
          className={cls}
          disabled={Boolean(it.disabled)}
          title={title}
          data-tip-foot={tipFoot}
          onMouseEnter={(ev) => {
            if (drill) return;
            const menu = ev.currentTarget.closest('.ctx-menu');
            if (menu === composerCtxMenu && composerCtxSub) scheduleCloseComposerSub(160);
          }}
          onClick={(ev) => {
            ev.stopPropagation();
            if (isPromptClickSuppressed()) return;
            if (it.onSelect) it.onSelect(ev);
            closeMenu();
          }}
        >{inner}</button>
      )}
    </ContextEditBinder>
  );
}

function ComposerCtxMenuView({ items = [], drill = false, backLabel = '', onBack, onDrill, closeMenu = closeComposerContextMenu, menuEl = null, onLayout = null }) {
  useLayoutEffect(() => {
    onLayout?.();
  }, [items, drill, backLabel, onLayout]);
  return (
    <>
      {drill && onBack ? (
        <button
          type="button"
          className="ctx-item page-ctx-item page-ctx-back"
          onClick={(ev) => {
            ev.stopPropagation();
            onBack();
          }}
        >
          <KimiIcon name="chevron-left" className="page-ctx-ico" />
          <span className="page-ctx-lbl">{backLabel || '返回'}</span>
        </button>
      ) : null}
      {items.map((it, idx) => (
        <ComposerCtxMenuItem
          key={idx}
          it={it}
          drill={drill}
          closeMenu={closeMenu}
          onDrill={onDrill}
          menuEl={menuEl}
        />
      ))}
    </>
  );
}

function renderComposerMobileDrill(menu, anchorX, anchorY) {
  composerMobileDrillStack = Array.isArray(composerMobileDrillStack) ? composerMobileDrillStack : [];
  const topFrame = composerMobileDrillStack.length
    ? composerMobileDrillStack[composerMobileDrillStack.length - 1]
    : null;
  const items = topFrame ? topFrame.items : buildComposerMenuItems();
  const syncPos = () => {
    if (composerCtxMenu === menu && menu.isConnected) positionComposerCtxMenu(menu, anchorX, anchorY);
  };
  renderReactHost(menu, (
    <ComposerCtxMenuView
      items={items}
      drill
      backLabel={topFrame?.backLabel || ''}
      onBack={topFrame ? () => {
        composerMobileDrillStack.pop();
        renderComposerMobileDrill(menu, anchorX, anchorY);
      } : undefined}
      onDrill={(label, subItems) => {
        composerMobileDrillStack.push({ backLabel: label, items: subItems });
        renderComposerMobileDrill(menu, anchorX, anchorY);
      }}
      closeMenu={closeComposerContextMenu}
      menuEl={menu}
      onLayout={syncPos}
    />
  ));
  requestAnimationFrame(syncPos);
}

function renderComposerCtxMenuItems(menu, items, closeMenu, { drill = false, onLayout = null } = {}) {
  renderReactHost(menu, (
    <ComposerCtxMenuView items={items} drill={drill} closeMenu={closeMenu} menuEl={menu} onLayout={onLayout} />
  ));
}

function isMobileComposerHoldEligible(target) {
  const isMob = typeof isMobile === 'function' ? isMobile() : window.matchMedia('(max-width: 860px)').matches;
  if (!isMob && !window.matchMedia('(pointer: coarse)').matches) return false;
  if (!target || target.nodeType !== 1) return false;
  if (window.AgyTouch?.isNativePassthrough?.() || window.AgyTouch?.isExclusiveGestureActive?.()) return false;
  if (String(window.getSelection?.()?.toString() || '').trim()) return false;
  const composer = $('composer');
  if (!composer || !composer.contains(target)) return false;
  if (!target.closest('#input, .composer-editor')) return false;
  if (target.closest('button, a, input, textarea, select, .attachment-pill, .file-pill, .mention-pill, .ctx-menu, .kmenu, .popover, #promptsPopover, .composer-mascot, [data-no-ctxmenu]')) return false;
  if ($('settings')?.hidden === false) return false;
  return true;
}

function openComposerContextMenu(x, y, { mobileMode = false } = {}) {
  endComposerMobileSlide();
  closeComposerContextMenu();
  window.__agyClosePageContextMenu?.(true);
  composerMobileMode = Boolean(mobileMode);
  composerMobileDrillStack = [];
  const menu = el('div', 'ctx-menu page-ctx-menu composer-ctx-menu' + (mobileMode ? ' is-mobile-drill' : ''));
  menu.setAttribute('role', 'menu');
  menu.style.visibility = 'hidden';
  menu.addEventListener('mousedown', (ev) => ev.preventDefault());
  composerCtxAnchor = { x, y };
  if (mobileMode) {
    document.body.appendChild(menu);
    composerCtxMenu = menu;
    renderComposerMobileDrill(menu, x, y);
    bindComposerCtxViewportSync(menu);
    window.AgyTouch?.attachMenuSlideSelect?.(menu, {
      getContainers: () => [composerCtxMenu],
      itemSelector: '.page-ctx-item:not(:disabled)',
      requireMovePx: 8,
      nativeHandoffMs: 2000,
      close: closeComposerContextMenu,
      onNativeHandoff: (hx, hy, orig) => {
        closeComposerContextMenu();
        window.AgyTouch?.handoffToNativeSelection?.(hx, hy, orig || $('input'));
      },
    });
    return;
  }
  const syncPos = () => {
    if (composerCtxMenu === menu && menu.isConnected) positionComposerCtxMenu(menu, x, y);
  };
  document.body.appendChild(menu);
  composerCtxMenu = menu;
  renderComposerCtxMenuItems(menu, buildComposerMenuItems(), closeComposerContextMenu, { onLayout: syncPos });
  bindComposerCtxViewportSync(menu);
  requestAnimationFrame(syncPos);
}

window.__agyOpenComposerContextMenu = openComposerContextMenu;

(() => {
  const bind = () => {
    const promptsFabBtn = $('promptsFab');
    if (promptsFabBtn && promptsFabBtn.dataset.pmBound !== '1') {
      promptsFabBtn.dataset.pmBound = '1';
      promptsFabBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        togglePromptsPopover();
      });
    }
    window.AgyPrompts = {
      closePopover: closePromptsPopover,
      togglePopover: togglePromptsPopover,
    };
    const composer = $('composer');
    if (!composer || composer.dataset.ctxMenuBound === '1') return;
    composer.dataset.ctxMenuBound = '1';
    composer.addEventListener('contextmenu', (e) => {
      if (window.AgyTouch?.isNativePassthrough?.() || e.shiftKey) return;
      if (composerMobileMode || window.__agyMobileMenuSliding || Date.now() < composerMobileSuppressUntil) {
        e.preventDefault();
        return;
      }
      if (e.target?.closest?.('.kmenu, .page-ctx-menu, .composer-mascot')) return;
      e.preventDefault();
      e.stopPropagation();
      openComposerContextMenu(e.clientX, e.clientY);
    });

    // 手机长按输入框：复用主页空白长按同一套 AgyTouch.startSlideSession（400ms 起菜单、滑动高亮、松手触发、原地子菜单下钻、静置 2s 交还原生选择）
    composer.addEventListener('touchstart', (e) => {
      clearComposerMobileHold();
      if (composerCtxMenu) {
        if (!composerCtxMenu.contains(e.target)) closeComposerContextMenu();
        return;
      }
      if (Date.now() < composerMobileSuppressUntil || composerMobileMode) return;
      endComposerMobileSlide();
      if (e.touches.length !== 1) return;
      const target = e.target && e.target.nodeType === 1 ? e.target : null;
      if (!isMobileComposerHoldEligible(target)) return;
      const t = e.touches[0];
      composerMobileHoldX = t.clientX;
      composerMobileHoldY = t.clientY;
      composerMobileHoldCurX = composerMobileHoldX;
      composerMobileHoldCurY = composerMobileHoldY;
      composerMobileHoldTarget = target;
      composerMobileHoldReleaseGuard = window.AgyTouch?.acquireGuard ? window.AgyTouch.acquireGuard() : null;
      composerMobileHoldTimer = setTimeout(() => {
        composerMobileHoldTimer = null;
        const holdTgt = composerMobileHoldTarget;
        const relGuard = composerMobileHoldReleaseGuard;
        composerMobileHoldReleaseGuard = null;
        composerMobileHoldTarget = null;
        if (!isMobileComposerHoldEligible(holdTgt) || composerCtxMenu) {
          relGuard?.();
          return;
        }
        composerMobileSuppressUntil = Date.now() + 450;
        window.AgyTouch?.suppressContextMenu?.(550);
        openComposerContextMenu(composerMobileHoldCurX, composerMobileHoldCurY, { mobileMode: true });
        if (typeof window.__agyHaptic === 'function') window.__agyHaptic('longpress');
        else try { navigator.vibrate?.(12); } catch { /* ignore */ }
        if (window.AgyTouch && typeof window.AgyTouch.startSlideSession === 'function' && composerCtxMenu) {
          composerMobileSlideSession = window.AgyTouch.startSlideSession({
            inputKind: 'touch',
            startX: composerMobileHoldCurX,
            startY: composerMobileHoldCurY,
            originTarget: holdTgt,
            getContainers: () => [composerCtxMenu],
            itemSelector: '.page-ctx-item:not(:disabled)',
            requireMovePx: 8,
            nativeHandoffMs: 2000,
            onNativeHandoff: (hx, hy, orig) => {
              composerMobileSlideSession = null;
              composerMobileSuppressUntil = 0;
              closeComposerContextMenu();
              relGuard?.();
              window.AgyTouch.handoffToNativeSelection(hx, hy, orig || $('input'));
            },
            onReleaseOutside: () => {
              closeComposerContextMenu();
            },
            onEnd: () => {
              composerMobileSlideSession = null;
              composerMobileSuppressUntil = Date.now() + 360;
              relGuard?.();
            },
          });
        } else {
          relGuard?.();
        }
      }, 400);
    }, { passive: true });

    composer.addEventListener('touchmove', (e) => {
      if (!composerMobileHoldTimer || !e.touches.length) return;
      const t = e.touches[0];
      composerMobileHoldCurX = t.clientX;
      composerMobileHoldCurY = t.clientY;
      if (Math.hypot(composerMobileHoldCurX - composerMobileHoldX, composerMobileHoldCurY - composerMobileHoldY) > 10) {
        clearComposerMobileHold();
      }
    }, { passive: true });

    composer.addEventListener('touchend', () => {
      if (!composerMobileSlideSession) clearComposerMobileHold();
    }, { passive: true });
    composer.addEventListener('touchcancel', () => {
      clearComposerMobileHold();
      endComposerMobileSlide();
    }, { passive: true });

    document.addEventListener('touchstart', (e) => {
      if (composerCtxMenu && !composerCtxMenu.contains(e.target) && !composerCtxSub?.contains(e.target)) {
        if (!composerMobileSlideSession) {
          window.AgyTouch?.suppressNextClick?.(360);
          closeComposerContextMenu();
        }
      }
    }, { passive: true });
    document.addEventListener('mousedown', (e) => {
      if (composerCtxMenu && !composerCtxMenu.contains(e.target) && !composerCtxSub?.contains(e.target) && !composerCtxSubBridge?.contains(e.target)) closeComposerContextMenu();
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && composerCtxMenu) { e.stopPropagation(); closeComposerContextMenu(); }
    });
    window.addEventListener('blur', closeComposerContextMenu);
    window.addEventListener('resize', () => {
      const curW = window.innerWidth;
      const widthChanged = curW !== composerLastResizeWidth;
      composerLastResizeWidth = curW;
      if (composerCtxMenu && composerMobileMode && !widthChanged) {
        if (composerCtxAnchor) positionComposerCtxMenu(composerCtxMenu, composerCtxAnchor.x, composerCtxAnchor.y);
        return;
      }
      closeComposerContextMenu();
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind, { once: true });
  else bind();
})();

if (typeof window !== 'undefined') {
  window.__agyComposerMenuLoaded = true;
  Object.assign(window, { closeComposerContextMenu });
}
