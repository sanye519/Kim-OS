import { useEffect, useRef } from 'react';

/**
 * 统一浮层下拉触发器：复用全局 window.openPicker，替代浏览器与安卓原生 <select> 弹窗。
 */
export function SelectPicker({
  value,
  options = [],
  placeholder = '',
  className = 'sval',
  ariaLabel,
  title,
  disabled = false,
  onChange,
  icon = null,
}) {
  const btnRef = useRef(null);
  const latestRef = useRef({ options, value, onChange, disabled });
  latestRef.current = { options, value, onChange, disabled };

  const openMenuFor = (btn) => {
    const cur = latestRef.current;
    if (cur.disabled || !btn || typeof window.openPicker !== 'function') return;
    const items = (cur.options || []).map((o) => ({
      value: o.value,
      label: o.label,
      ...(o.hint ? { hint: o.hint } : {}),
      ...(o.icon ? { icon: o.icon } : {}),
    }));
    window.openPicker(btn, items, cur.value, (nextVal, pickedItem) => {
      latestRef.current.onChange?.(nextVal, pickedItem);
    });
  };

  useEffect(() => {
    const btn = btnRef.current;
    if (!btn || !window.AgyTouch?.bindTriggerSlideMenu) return;
    window.AgyTouch.bindTriggerSlideMenu(btn, {
      open: () => openMenuFor(btn),
      close: () => { if (typeof window.closeMenu === 'function') window.closeMenu(); },
      isOpen: () => Boolean(window.openMenu && window.openMenu.__btn === btn),
      getContainers: () => [
        ...(window.openMenu ? [window.openMenu] : []),
        ...(window.openSubMenu ? [window.openSubMenu] : []),
      ],
      itemSelector: '.mi:not(:disabled)',
    });
  }, []);

  const currentOpt = (options || []).find((o) => o.value === value);
  const displayLabel = currentOpt ? currentOpt.label : (placeholder || String(value ?? ''));

  return (
    <button
      ref={btnRef}
      type="button"
      className={className}
      disabled={Boolean(disabled)}
      aria-label={ariaLabel}
      aria-haspopup="listbox"
      title={title || displayLabel}
      onClick={() => openMenuFor(btnRef.current)}
    >
      {icon}
      <span className="sval-lbl">{displayLabel}</span>
      <span className="sval-caret" aria-hidden="true">▾</span>
    </button>
  );
}
