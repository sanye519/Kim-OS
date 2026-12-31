import { createElement, useEffect, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

export const MOTION_OUT_MS = Object.freeze({ pop: 135, modal: 150, drawer: 170 });

const prefersReducedMotion = () => (
  typeof window !== 'undefined'
  && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
);

export function usePresence(value, outMs = MOTION_OUT_MS.pop) {
  const [rendered, setRendered] = useState(() => (value ? value : null));
  useEffect(() => {
    if (value) {
      setRendered(value);
      return undefined;
    }
    if (!rendered) return undefined;
    if (prefersReducedMotion() || outMs <= 0) {
      setRendered(null);
      return undefined;
    }
    const t = setTimeout(() => setRendered(null), outMs);
    return () => clearTimeout(t);
  }, [value, rendered, outMs]);
  const closing = !value && Boolean(rendered) && !prefersReducedMotion();
  return {
    visible: Boolean(value || rendered),
    value: value || rendered,
    closing,
  };
}

const hostRoots = typeof window !== 'undefined'
  ? (window.__agyHostRoots ||= new WeakMap())
  : new WeakMap();

function ResizableHostGuard({ container, children }) {
  useLayoutEffect(() => {
    if (container?.classList?.contains('agy-resizable')) {
      window.AgyResizable?.ensureHandles?.(container);
    }
  });
  return children;
}

export function renderReactHost(container, node, { clearFirst = true } = {}) {
  if (!container) return null;
  let root = hostRoots.get(container);
  if (!root) {
    if (clearFirst) container.innerHTML = '';
    root = createRoot(container);
    hostRoots.set(container, root);
  }
  const content = container.classList?.contains('agy-resizable')
    ? createElement(ResizableHostGuard, { container }, node)
    : node;
  root.render(content);
  return root;
}

export function unmountReactHost(container, { clearDom = true } = {}) {
  if (!container) return;
  const root = hostRoots.get(container);
  if (root) {
    hostRoots.delete(container);
    try { root.unmount(); } catch { /* ignore */ }
    if (clearDom) container.innerHTML = '';
  }
}

export function unmountLater(root, delayMs = 180) {
  if (!root) return;
  setTimeout(() => {
    try { root.unmount(); } catch { /* ignore */ }
  }, delayMs);
}

export function mountIsland(id, element) {
  let host = document.getElementById(id);
  if (!host) {
    host = document.createElement('div');
    host.id = id;
    document.body.appendChild(host);
  }
  if (!host.__agyRoot) host.__agyRoot = createRoot(host);
  host.__agyRoot.render(element);
  return host;
}
