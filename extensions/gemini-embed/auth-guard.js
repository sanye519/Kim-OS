(() => {
  'use strict';

  // Only activate inside sub-frames hosted under Kim OS dashboard origins
  if (window === window.top) return;

  const ALLOWED_TOP_ORIGINS = new Set([
    'http://127.0.0.1:7791',
    'http://localhost:7791',
  ]);

  function resolveTopKimOrigin() {
    try {
      const ancestors = window.location.ancestorOrigins;
      if (!ancestors || !ancestors.length) return '';
      const topOrigin = ancestors[ancestors.length - 1];
      return ALLOWED_TOP_ORIGINS.has(topOrigin) ? topOrigin : '';
    } catch {
      return '';
    }
  }

  const topOrigin = resolveTopKimOrigin();
  if (!topOrigin) return;

  const FLOW_CONTINUE_URL = 'https://flow.google.com/';
  const GEMINI_CONTINUE_URL = 'https://gemini.google.com/app';
  const FLOW_ACCOUNT_CHOOSER_URL = `https://accounts.google.com/AccountChooser?continue=${encodeURIComponent(FLOW_CONTINUE_URL)}`;
  const GEMINI_ACCOUNT_CHOOSER_URL = `https://accounts.google.com/AccountChooser?continue=${encodeURIComponent(GEMINI_CONTINUE_URL)}`;

  function detectEmbedTarget(rawUrl = '') {
    try {
      const pieces = [String(rawUrl || ''), String(window.location.href || ''), String(document.referrer || '')];
      const joined = pieces.map((s) => {
        try { return `${s} ${decodeURIComponent(s)}`; } catch { return s; }
      }).join(' ');
      if (/gemini\.google\.com/i.test(joined) && !/(?:flow\.google|labs\.google)/i.test(joined)) {
        return 'gemini';
      }
      if (/(?:flow\.google|labs\.google)/i.test(joined)) {
        return 'flow';
      }
      const ancestors = window.location.ancestorOrigins;
      if (ancestors && ancestors.length) {
        for (let i = 0; i < ancestors.length; i += 1) {
          const orig = String(ancestors[i] || '').toLowerCase();
          if (orig.includes('gemini.google.com')) return 'gemini';
          if (orig.includes('flow.google') || orig.includes('labs.google')) return 'flow';
        }
      }
    } catch { /* ignore */ }
    return 'flow';
  }

  function chooserUrlFor(target) {
    return target === 'gemini' ? GEMINI_ACCOUNT_CHOOSER_URL : FLOW_ACCOUNT_CHOOSER_URL;
  }

  function notifyTop(action, extra = {}, target = 'flow') {
    const source = target === 'gemini' ? 'agy-gemini-embed' : 'agy-flow-embed';
    try {
      window.top.postMessage({ source, action, ...extra }, topOrigin);
      return true;
    } catch {
      return false;
    }
  }

  function isAccountSwitchOrAuthUrl(rawUrl) {
    try {
      const u = new URL(String(rawUrl || ''), window.location.href);
      if (u.protocol !== 'https:') return false;
      const host = u.hostname.toLowerCase();
      const pathAndQuery = `${u.pathname}${u.search}`;
      if (host === 'accounts.google.com') {
        return /(?:AccountChooser|AddSession|ServiceLogin|InteractiveLogin|SignOutOptions|Logout|SignOut|signin|o\/oauth2|CheckCookie|v3\/signin)/i.test(pathAndQuery);
      }
      if (host === 'labs.google' && /^\/fx\/api\/auth\b/i.test(u.pathname)) {
        return true;
      }
      if ((host === 'flow.google.com' || host === 'flow.google' || host === 'labs.google' || host === 'gemini.google.com') && u.searchParams.has('authuser')) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function normalizeAuthPopupUrl(rawUrl, target = 'flow') {
    try {
      const u = new URL(String(rawUrl || ''), window.location.href);
      const host = u.hostname.toLowerCase();
      if (host === 'accounts.google.com' && /(?:AccountChooser|AddSession|ServiceLogin|InteractiveLogin|SignOutOptions|Logout|v3\/signin)/i.test(u.pathname)) {
        return u.href;
      }
      if (host === 'labs.google' && /^\/fx\/api\/auth\b/i.test(u.pathname)) {
        return u.href;
      }
      if (host === 'flow.google.com' || host === 'flow.google' || host === 'labs.google' || host === 'gemini.google.com') {
        return u.href;
      }
    } catch { /* fallback below */ }
    return chooserUrlFor(target);
  }

  // 1) Intercept account-switch / sign-in / sign-out clicks inside Google OneBar (ogs.google.com) & accounts frames
  //    so they open in a real first-party top-level popup window instead of hitting Google's iframe 403 block.
  let lastForwardedAt = 0;
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const anchor = target.closest('a[href], [data-url], [data-href]');
    if (!anchor) return;
    const rawHref = anchor.getAttribute('href') || anchor.getAttribute('data-url') || anchor.getAttribute('data-href') || '';
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;
    if (!isAccountSwitchOrAuthUrl(rawHref)) return;
    const embedTarget = detectEmbedTarget(rawHref);
    const now = Date.now();
    if (now - lastForwardedAt < 600) return;
    lastForwardedAt = now;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    notifyTop('open-auth-popup', { url: normalizeAuthPopupUrl(rawHref, embedTarget) }, embedTarget);
  }, true);

  // 2) Fallback detector: if the Gemini/Flow iframe was server-redirected into accounts.google.com or /fx/api/auth and hit 403,
  //    immediately notify Kim OS to recover the iframe and launch the top-level account switcher popup.
  const curHost = window.location.hostname.toLowerCase();
  if (curHost === 'accounts.google.com' || (curHost === 'labs.google' && /^\/fx\/api\/auth\b/i.test(window.location.pathname))) {
    let blockedNotified = false;
    const checkBlockedErrorPage = () => {
      if (blockedNotified) return;
      const title = String(document.title || '');
      const bodyText = String(document.body?.innerText || '').slice(0, 1200);
      const isGoogle403 = /\b403\b/i.test(title)
        || /403\.\s*That[’']s an error/i.test(bodyText)
        || /do not have access to this page/i.test(bodyText)
        || /refused to connect|disallowed_useragent/i.test(bodyText);
      if (isGoogle403) {
        blockedNotified = true;
        const embedTarget = detectEmbedTarget(window.location.href);
        notifyTop('auth-blocked', {
          url: chooserUrlFor(embedTarget),
          blockedUrl: String(window.location.href || ''),
        }, embedTarget);
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', checkBlockedErrorPage, { once: true });
    } else {
      checkBlockedErrorPage();
    }
    window.addEventListener('load', checkBlockedErrorPage, { once: true });
    setTimeout(checkBlockedErrorPage, 400);
    setTimeout(checkBlockedErrorPage, 1200);
  }
})();
