/**
 * 后端重功能扩展注册表（零依赖）。
 * 统一管理可独立演进/开关的扩展能力：初始化、内部/API 路由、按需 MCP 注册、启动挂钩与优雅退出清理。
 */

export function createExtensionRegistry({ ctx, log = () => {} } = {}) {
  const entries = new Map();

  function isEnabled(entry) {
    if (typeof entry.def.enabled !== 'function') return true;
    try {
      const settings = ctx?.get?.('settings')?.settings ?? ctx?.settings;
      return Boolean(entry.def.enabled(settings, ctx));
    } catch (e) {
      log(`[ext:${entry.id}] enabled check err (fail-closed):`, String(e?.message || e));
      return false;
    }
  }

  function register(def) {
    if (!def || !def.id) throw new Error('extension requires an id');
    const id = String(def.id).trim();
    const entry = {
      id,
      def,
      instance: null,
      initialized: false,
      booted: false,
      lastError: '',
    };
    entries.set(id, entry);
    return entry;
  }

  function initOne(entry) {
    if (entry.initialized) return entry.instance;
    if (typeof entry.def.init === 'function') {
      entry.instance = entry.def.init(ctx);
    }
    entry.initialized = true;
    if (ctx?.register && entry.instance !== undefined && entry.instance !== null) {
      ctx.register(`ext:${entry.id}`, entry.instance);
    }
    return entry.instance;
  }

  function initAll() {
    for (const entry of entries.values()) {
      // Only initialize enabled extensions at boot; disabled optional modules stay unloaded until turned on.
      if (!isEnabled(entry)) continue;
      try {
        initOne(entry);
      } catch (e) {
        entry.lastError = String(e?.message || e);
        log(`[ext:${entry.id}] init err:`, entry.lastError);
      }
    }
    return listStatus();
  }

  function registerMcpAll() {
    for (const entry of entries.values()) {
      if (!isEnabled(entry) || typeof entry.def.registerMcp !== 'function') continue;
      try {
        if (!entry.initialized) initOne(entry);
        entry.def.registerMcp(ctx, entry.instance);
      } catch (e) {
        entry.lastError = String(e?.message || e);
        log(`[ext:${entry.id}] registerMcp err:`, entry.lastError);
      }
    }
  }

  async function handleInternalRoute(req, res, url, p) {
    for (const entry of entries.values()) {
      if (!isEnabled(entry) || typeof entry.def.handleInternalRoute !== 'function') continue;
      if (!entry.initialized) initOne(entry);
      const handled = await entry.def.handleInternalRoute(req, res, url, p, ctx, entry.instance);
      if (handled || res.writableEnded || res.headersSent) return true;
    }
    return false;
  }

  async function handleApiRoute(req, res, url, p) {
    for (const entry of entries.values()) {
      if (typeof entry.def.handleApiRoute !== 'function') continue;
      if (!entry.def.alwaysHandleApi && !isEnabled(entry)) continue;
      if (!entry.initialized) initOne(entry);
      const handled = await entry.def.handleApiRoute(req, res, url, p, ctx, entry.instance);
      if (handled || res.writableEnded || res.headersSent) return true;
    }
    return false;
  }

  async function bootAll() {
    for (const entry of entries.values()) {
      if (!isEnabled(entry) || typeof entry.def.onBoot !== 'function') continue;
      if (!entry.initialized) initOne(entry);
      try {
        await entry.def.onBoot(ctx, entry.instance);
        entry.booted = true;
      } catch (e) {
        entry.lastError = String(e?.message || e);
        log(`[ext:${entry.id}] boot err:`, entry.lastError);
      }
    }
  }

  function disposeAll() {
    for (const entry of entries.values()) {
      if (!entry.initialized || typeof entry.def.dispose !== 'function') continue;
      try {
        entry.def.dispose(ctx, entry.instance);
      } catch (e) {
        log(`[ext:${entry.id}] dispose err:`, e?.message || e);
      }
    }
  }

  function get(id) {
    const entry = entries.get(String(id || ''));
    if (!entry) return null;
    return {
      id: entry.id,
      def: entry.def,
      instance: entry.instance,
      initialized: entry.initialized,
      enabled: isEnabled(entry),
    };
  }

  function getInstance(id) {
    const entry = entries.get(String(id || ''));
    if (!entry || !isEnabled(entry)) return null;
    if (!entry.initialized) initOne(entry);
    return entry.instance;
  }

  function listStatus() {
    const out = [];
    for (const entry of entries.values()) {
      const enabled = isEnabled(entry);
      let extra = {};
      if (enabled && entry.initialized && typeof entry.def.status === 'function') {
        try {
          extra = entry.def.status(ctx, entry.instance) || {};
        } catch { /* ignore */ }
      }
      out.push({
        id: entry.id,
        name: entry.def.name || entry.id,
        category: entry.def.category || 'extension',
        enabled,
        initialized: entry.initialized,
        booted: entry.booted,
        ...(entry.lastError ? { lastError: entry.lastError } : {}),
        ...extra,
      });
    }
    return out;
  }

  async function syncModuleEnabled(id, enabled) {
    const entry = entries.get(String(id || ''));
    if (!entry) return false;
    if (enabled) {
      try {
        if (!entry.initialized) initOne(entry);
        if (typeof entry.def.registerMcp === 'function') {
          entry.def.registerMcp(ctx, entry.instance);
        }
        if (typeof entry.def.onBoot === 'function') {
          await entry.def.onBoot(ctx, entry.instance);
          entry.booted = true;
        }
        entry.lastError = '';
      } catch (e) {
        entry.lastError = String(e?.message || e);
        log(`[ext:${entry.id}] enable err:`, entry.lastError);
      }
      return true;
    }
    if (entry.initialized && typeof entry.def.dispose === 'function') {
      try {
        entry.def.dispose(ctx, entry.instance);
        entry.booted = false;
      } catch (e) {
        log(`[ext:${entry.id}] disable err:`, e?.message || e);
      }
    }
    return true;
  }

  return {
    register,
    initAll,
    registerMcpAll,
    handleInternalRoute,
    handleApiRoute,
    bootAll,
    disposeAll,
    syncModuleEnabled,
    get,
    getInstance,
    listStatus,
  };
}
