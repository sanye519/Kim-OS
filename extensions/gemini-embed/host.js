(() => {
  'use strict';

  const HOST_SELECTOR = '[data-agy-gemini-embed-host]';
  const FLOW_HOST_SELECTOR = '[data-agy-flow-embed-host]';

  function isAllowedEmbedTarget(rawUrl, allowedHosts) {
    try {
      const u = new URL(String(rawUrl || '').trim());
      return u.protocol === 'https:' && allowedHosts.includes(u.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  function mountEmbedHost(host, {
    urlAttr, defaultUrl, allowedHosts, nonceAttr, mountedUrlAttr, mountedNonceAttr,
    frameClass, title, allow, frameAttr, loadEvt, readyEvt,
  }) {
    if (!(host instanceof HTMLElement) || !host.isConnected) return;
    const rawUrl = host.dataset[urlAttr] || defaultUrl;
    const url = isAllowedEmbedTarget(rawUrl, allowedHosts) ? rawUrl : defaultUrl;
    const nonce = host.dataset[nonceAttr] || '';
    if (host.dataset[mountedUrlAttr] === url && host.dataset[mountedNonceAttr] === nonce && host.querySelector('iframe')) return;
    host.replaceChildren();
    host.dataset[mountedUrlAttr] = url;
    host.dataset[mountedNonceAttr] = nonce;
    const frame = document.createElement('iframe');
    frame.className = frameClass;
    frame.src = url;
    frame.title = title;
    frame.allow = allow;
    frame.setAttribute(frameAttr, 'true');
    frame.addEventListener('load', () => host.dispatchEvent(new Event(loadEvt, { bubbles: true })));
    host.appendChild(frame);
    host.dispatchEvent(new Event(readyEvt, { bubbles: true }));
  }

  const mountGemini = (host) => mountEmbedHost(host, {
    urlAttr: 'agyGeminiUrl', defaultUrl: 'https://gemini.google.com/app', allowedHosts: ['gemini.google.com'],
    nonceAttr: 'agyGeminiEmbedNonce', mountedUrlAttr: 'agyGeminiMountedUrl', mountedNonceAttr: 'agyGeminiMountedNonce',
    frameClass: 'gemini-web-frame', title: 'Gemini 网页版', allow: 'clipboard-read; clipboard-write; microphone',
    frameAttr: 'data-agy-gemini-frame', loadEvt: 'agy-gemini-frame-load', readyEvt: 'agy-gemini-frame-ready',
  });

  const mountFlow = (host) => mountEmbedHost(host, {
    urlAttr: 'agyFlowUrl', defaultUrl: 'https://flow.google.com/', allowedHosts: ['flow.google.com', 'labs.google', 'flow.google'],
    nonceAttr: 'agyFlowEmbedNonce', mountedUrlAttr: 'agyFlowMountedUrl', mountedNonceAttr: 'agyFlowMountedNonce',
    frameClass: 'vs-flow-frame', title: 'Google Flow', allow: 'autoplay; fullscreen; clipboard-read; clipboard-write; microphone',
    frameAttr: 'data-agy-flow-frame', loadEvt: 'agy-flow-frame-load', readyEvt: 'agy-flow-frame-ready',
  });

  function mountAll(root = document) {
    const ds = document.documentElement.dataset;
    ds.agyGeminiEmbed = '1';
    ds.agyGeminiEmbedV = '1';
    ds.agyFlowEmbed = '1';
    ds.agyFlowEmbedV = '3';
    ds.agyEmbedVersion = (() => {
      try { return chrome?.runtime?.getManifest?.()?.version || '1.9.3'; } catch { return '1.9.3'; }
    })();
    if (root instanceof HTMLElement && root.matches(HOST_SELECTOR)) mountGemini(root);
    if (root instanceof HTMLElement && root.matches(FLOW_HOST_SELECTOR)) mountFlow(root);
    if (root.querySelectorAll) {
      for (const host of root.querySelectorAll(HOST_SELECTOR)) mountGemini(host);
      for (const host of root.querySelectorAll(FLOW_HOST_SELECTOR)) mountFlow(host);
    }
  }

  document.addEventListener('agy-flow-mount-request', () => mountAll(document));
  document.addEventListener('agy-gemini-mount-request', () => mountAll(document));

  mountAll();
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node instanceof HTMLElement) mountAll(node);
      }
    }
  });
  observer.observe(document.documentElement, { subtree: true, childList: true });
})();
