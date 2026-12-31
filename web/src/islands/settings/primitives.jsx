import { useEffect, useLayoutEffect, useRef } from 'react';
import { KimiIcon, VendorIcon } from '../../shared/icons.jsx';

export { KimiIcon, VendorIcon };

export const tt = (key, fallback, vars) => (window.AgyI18n ? window.AgyI18n.t(key, fallback, vars) : String(fallback ?? key));

export function friendlySettingsError(err, fallback = '操作失败，请稍后重试') {
  if (typeof window.friendlyErrorText === 'function') return window.friendlyErrorText(err, fallback);
  const raw = String(err?.message || err || '').trim();
  if (!raw || /^HTTP\s*[45]\d{2}\b/i.test(raw) || !/[\u4e00-\u9fa5]/.test(raw)) return fallback;
  return raw;
}

export function friendlyAgyStatusError(err, fallback = '内核连接异常，请稍后重试') {
  if (typeof window.agyErrorMessage === 'function') return window.agyErrorMessage(err, fallback);
  const raw = String(err?.message || err || '').trim();
  if (!raw) return fallback;
  if (/本机未找到\s*agy|ENOENT|spawn/i.test(raw)) return '未检测到 Antigravity CLI，请先安装后再试';
  if (/Authentication required|401|unauthorized/i.test(raw)) return '登录已过期，请重新登录反重力 CLI';
  if (/EOF|timeout|ECONN|network|proxy|连接|超时/i.test(raw)) return '网络连接异常，请检查网络或代理后重试';
  return friendlySettingsError(raw, fallback);
}

export function SvgGlyph({ html, className }) {
  return <span className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function SecBlock({ title, searchId, action, bare = false, cardClass = '', children }) {
  const sid = searchId || (typeof title === 'string' && title ? `sec:${title}` : undefined);
  return (
    <section className="set-sec" data-search-id={sid}>
      {(title || action) && (action ? (
        <div className="set-sec-head">
          {title && <h3 className="set-sec-title">{title}</h3>}
          {action}
        </div>
      ) : (
        <h3 className="set-sec-title">{title}</h3>
      ))}
      <div className={`set-card${bare ? ' is-bare' : ''}${cardClass ? ` ${cardClass}` : ''}`}>
        {children}
      </div>
    </section>
  );
}

export function SettingRow({ label, hint, searchId, className = '', leftSearchId, children, onClick, tabIndex, role }) {
  const sid = leftSearchId ? undefined : (searchId || (typeof label === 'string' && label ? `row:${label}` : undefined));
  return (
    <div
      className={`set-row${className ? ` ${className}` : ''}`}
      title={typeof hint === 'string' && hint.trim() ? hint.trim() : undefined}
      data-search-id={sid}
      onClick={onClick}
      tabIndex={tabIndex}
      role={role}
    >
      <div className="set-left" data-search-id={leftSearchId}>
        <div className="set-label">{label}</div>
      </div>
      <div className="set-right">{children}</div>
    </div>
  );
}

export function Switch({ checked, onChange, disabled = false }) {
  const val = Boolean(checked);
  return (
    <button
      type="button"
      className={`sw${val ? ' on' : ''}`}
      disabled={Boolean(disabled)}
      aria-pressed={val ? 'true' : 'false'}
      onClick={() => onChange?.(!val)}
    >
      <i />
    </button>
  );
}

const segThumbPosMap = new Map();

export function Seg({ value, options, onChange, withSeparators = false }) {
  const segRef = useRef(null);
  const thumbRef = useRef(null);
  const btnRefs = useRef([]);
  const segKey = options.map((o) => String(o.value)).join('|');

  const placeThumb = (btn, immediate) => {
    const thumb = thumbRef.current;
    if (!btn || !thumb) return;
    const w = btn.offsetWidth;
    const h = btn.offsetHeight;
    if (!w || !h) return;
    const left = btn.offsetLeft;
    const top = btn.offsetTop;
    if (immediate) thumb.style.transition = 'none';
    thumb.style.width = `${w}px`;
    thumb.style.height = `${h}px`;
    thumb.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    if (immediate) {
      void thumb.offsetWidth;
      thumb.style.transition = '';
    }
    segThumbPosMap.set(segKey, { left, top, w, h });
  };

  useLayoutEffect(() => {
    const seg = segRef.current;
    if (!seg) return;
    const activeIdx = Math.max(0, options.findIndex((o) => o.value === value));
    const activeBtn = btnRefs.current[activeIdx];
    const sync = (immediate = false) => {
      const curIdx = Math.max(0, options.findIndex((o) => o.value === value));
      placeThumb(btnRefs.current[curIdx], immediate);
    };
    seg._agyPreviewThumb = (btn) => { if (btn) placeThumb(btn, false); };
    seg._agySyncThumb = sync;
    window.AgyTouch?.attachSegmentedSlide?.(seg);

    const prev = segThumbPosMap.get(segKey);
    if (activeBtn && prev && (prev.left !== activeBtn.offsetLeft || prev.top !== activeBtn.offsetTop || prev.w !== activeBtn.offsetWidth)) {
      const thumb = thumbRef.current;
      if (thumb) {
        thumb.style.transition = 'none';
        thumb.style.width = `${prev.w}px`;
        thumb.style.height = `${prev.h}px`;
        thumb.style.transform = `translate3d(${prev.left}px, ${prev.top}px, 0)`;
        void thumb.offsetWidth;
        thumb.style.transition = '';
      }
      placeThumb(activeBtn, false);
    } else if (activeBtn) {
      placeThumb(activeBtn, true);
    }
  });

  return (
    <div ref={segRef} className="seg has-thumb">
      {withSeparators && options.slice(1).map((_, idx) => (
        <span
          key={`sep-${idx}`}
          className="seg-sep"
          aria-hidden="true"
          style={{ left: `calc(3px + (100% - 6px) * ${(idx + 1) / options.length})` }}
        />
      ))}
      <span ref={thumbRef} className="seg-thumb" aria-hidden="true" />
      {options.map((opt, idx) => (
        <button
          key={String(opt.value)}
          ref={(el) => { btnRefs.current[idx] = el; }}
          type="button"
          className={opt.value === value ? 'on' : ''}
          title={opt.title}
          onClick={(e) => {
            if (opt.value === value) return;
            placeThumb(btnRefs.current[idx], false);
            onChange?.(opt.value, e);
          }}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function BackIconBtn({ onClick, tip = '返回列表' }) {
  return (
    <button type="button" className="set-back-btn" title={tip} aria-label={tip} onClick={onClick}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
        <path d="M19 12H5" />
        <path d="m11 18-6-6 6-6" />
      </svg>
    </button>
  );
}

export function StatusPill({ tone = 'idle', label }) {
  return (
    <span className="kvm-status-pill" data-tone={tone}>
      <span className="kvm-dot" />
      <span>{label}</span>
    </span>
  );
}

export function PickerButton({ className = 'sval sval-model', disabled = false, onOpen, children }) {
  const btnRef = useRef(null);
  useEffect(() => {
    const btn = btnRef.current;
    if (!btn || !window.AgyTouch?.bindTriggerSlideMenu) return;
    window.AgyTouch.bindTriggerSlideMenu(btn, {
      open: () => onOpen?.(btn),
      close: () => { if (typeof window.closeMenu === 'function') window.closeMenu(); },
      isOpen: () => Boolean(window.openMenu && window.openMenu.__btn === btn),
      getContainers: () => [
        ...(window.openMenu ? [window.openMenu] : []),
        ...(window.openSubMenu ? [window.openSubMenu] : []),
      ],
      itemSelector: '.mi:not(:disabled)',
    });
  }, [onOpen]);
  return (
    <button ref={btnRef} type="button" className={className} disabled={disabled} onClick={() => onOpen?.(btnRef.current)}>
      {children}
    </button>
  );
}

export function buildModelPickerItems(ctx, activeBase, activeEffort, emptyOption, filterFn = null) {
  const S = ctx.S;
  const sourceBases = typeof filterFn === 'function' ? S.bases.filter(filterFn) : S.bases;
  const items = sourceBases.map((b) => {
    const effs = (b.efforts || []).filter((e) => e.effort);
    return {
      value: b.base,
      label: b.name,
      vendorModel: b,
      ...(effs.length ? {
        subItems: effs.map((e) => ({
          value: e.effort,
          id: e.id,
          label: ctx.EFFORT_LABEL[e.effort] || e.effort,
          active: Boolean(activeBase && activeBase === b.base && activeEffort === e.effort),
        })),
      } : {}),
    };
  });
  return emptyOption ? [emptyOption, ...items] : items;
}

export function ExternalMount({ renderFn, deps = [], className = '' }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!window.__agyHostRoots?.has(el)) el.innerHTML = '';
    return renderFn?.(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return <div ref={ref} className={className} />;
};
