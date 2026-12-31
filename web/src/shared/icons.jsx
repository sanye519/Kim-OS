import { useLayoutEffect, useRef } from 'react';

export const CARTOON_STAR_PATH = 'M10.22 4.54Q12.00 1.80 13.78 4.54L14.07 4.99Q15.70 7.50 18.59 8.28L19.12 8.42Q22.27 9.26 20.22 11.80L19.87 12.22Q17.99 14.55 18.15 17.53L18.18 18.08Q18.35 21.34 15.30 20.17L14.79 19.97Q12.00 18.90 9.21 19.97L8.70 20.17Q5.65 21.34 5.82 18.08L5.85 17.53Q6.01 14.55 4.13 12.22L3.78 11.80Q1.73 9.26 4.88 8.42L5.41 8.28Q8.30 7.50 9.93 4.99Z';
export const STAR_FILLED_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="${CARTOON_STAR_PATH}"/></svg>`;

export function DomIcon({ render, deps = [] }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    host.textContent = '';
    const node = typeof render === 'function' ? render() : null;
    if (node) host.appendChild(node);
  }, deps);
  return <span ref={ref} style={{ display: 'contents' }} />;
}

export function KimiIcon({ name, className = '', cls = '', fallback = '' }) {
  const iconCls = className || cls || '';
  const ref = useRef(null);
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    host.textContent = '';
    if (name && window.kimiIcon) host.appendChild(window.kimiIcon(name, iconCls));
    else if (fallback) host.textContent = fallback;
  }, [name, iconCls, fallback]);
  return <span ref={ref} style={{ display: 'contents' }} />;
}

export const KIcon = KimiIcon;

export function VendorIcon({ group, model, item, className = '', cls = '' }) {
  const target = group || model || item;
  const iconCls = className || cls || 'sval-vico';
  const key = target?.base || target?.id || target?.name || '';
  const ref = useRef(null);
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    host.textContent = '';
    if (target && window.vendorIconEl) host.appendChild(window.vendorIconEl(target, iconCls));
  }, [key, iconCls]);
  return <span ref={ref} style={{ display: 'contents' }} />;
}

export const VIcon = VendorIcon;
