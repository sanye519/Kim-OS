import { useSyncExternalStore } from 'react';

const GLOBAL_STORES_KEY = '__AGY_DOMAIN_STORES__';

/**
 * 极简零依赖领域状态中心（基于 React 19 useSyncExternalStore）。
 * 同时支持通过 bindLegacyObjectToStore 透明代理旧式全局对象（S / UI）字段，
 * 让历史代码无缝写入的同时，新旧 React 组件都能获得自动响应式刷新。
 */
export function createDomainStore(initialState = {}) {
  let state = { ...initialState };
  const listeners = new Set();

  const getState = () => state;

  const subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  const notify = () => {
    for (const fn of [...listeners]) {
      try { fn(state); } catch { /* ignore subscriber errors */ }
    }
  };

  const setState = (patchOrUpdater) => {
    const patch = typeof patchOrUpdater === 'function' ? patchOrUpdater(state) : patchOrUpdater;
    if (!patch || typeof patch !== 'object') return false;
    let changed = false;
    let next = state;
    for (const key of Object.keys(patch)) {
      if (!Object.is(state[key], patch[key])) {
        if (!changed) {
          next = { ...state };
          changed = true;
        }
        next[key] = patch[key];
      }
    }
    if (!changed) return false;
    state = next;
    notify();
    return true;
  };

  const useStore = (selector) => useSyncExternalStore(
    subscribe,
    () => (typeof selector === 'function' ? selector(state) : state),
    () => (typeof selector === 'function' ? selector(state) : state),
  );

  return { getState, setState, subscribe, notify, useStore };
}

/**
 * 将现有可变对象（如 S / UI）上的指定字段桥接到领域状态中心：
 * 读写保持 100% 原生语义，写入时自动驱动 React 订阅者更新。
 */
export function bindLegacyObjectToStore(targetObj, store, keys = []) {
  if (!targetObj || !store || !Array.isArray(keys) || !keys.length) return targetObj;
  const seed = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(targetObj, key)) {
      seed[key] = targetObj[key];
    }
  }
  store.setState(seed);
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(targetObj, key);
    if (desc && desc.configurable === false) continue;
    Object.defineProperty(targetObj, key, {
      enumerable: true,
      configurable: true,
      get() {
        return store.getState()[key];
      },
      set(val) {
        store.setState({ [key]: val });
      },
    });
  }
  return targetObj;
}

const existing = typeof window !== 'undefined' ? window[GLOBAL_STORES_KEY] : null;

export const sessionStore = existing?.sessionStore || createDomainStore({
  sid: null,
  busy: false,
  currentTitle: '',
  draftCwd: '',
  modelId: null,
  effort: null,
  modeId: null,
  workMode: null,
  queue: [],
  queuePaused: false,
  goal: null,
  steps: [],
  waitingOn: null,
  ctxUsage: null,
  activeSubagentId: null,
  compacting: false,
  sseConnected: false,
});

export const sessionsListStore = existing?.sessionsListStore || createDomainStore({
  sessions: [],
  hydrated: false,
  pinnedCount: 0,
});

export const uiPrefsStore = existing?.uiPrefsStore || createDomainStore({
  theme: 'light',
  fontScale: 'medium',
  lang: 'zh-CN',
  sidebarAutoHide: true,
  floatingComposer: true,
  composerTransparency: 0.68,
  composerBarOrder: null,
  composerBarFields: null,
});

if (typeof window !== 'undefined' && !existing) {
  window[GLOBAL_STORES_KEY] = {
    createDomainStore,
    bindLegacyObjectToStore,
    sessionStore,
    sessionsListStore,
    uiPrefsStore,
  };
}

export const setSessionState = (patch) => sessionStore.setState(patch);
export const getSessionsList = () => sessionsListStore.getState().sessions;
export const setSessionsList = (list) => {
  const next = Array.isArray(list) ? list : [];
  let pinnedCount = 0;
  for (const item of next) if (item?.pinned) pinnedCount += 1;
  return sessionsListStore.setState({ sessions: next, pinnedCount });
};

export const useSessionStore = (selector) => sessionStore.useStore(selector);
export const useSessionsListStore = (selector) => sessionsListStore.useStore(selector);
export const useUiPrefsStore = (selector) => uiPrefsStore.useStore(selector);
