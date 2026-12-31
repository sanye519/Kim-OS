/**
 * 轻量级应用上下文、领域事件总线、异步日志与静态资源版本指纹注入。
 * 零外部依赖，用于收敛 server.mjs 装配复杂度并消除高频同步写日志阻塞。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * 创建轻量级领域事件总线（支持 on / once / off / emit）。
 */
export function createEventBus() {
  const listeners = new Map();
  function on(event, fn) {
    if (typeof fn !== 'function') return () => {};
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(fn);
    return () => off(event, fn);
  }
  function once(event, fn) {
    if (typeof fn !== 'function') return () => {};
    const wrap = (payload) => {
      off(event, wrap);
      fn(payload);
    };
    return on(event, wrap);
  }
  function off(event, fn) {
    const set = listeners.get(event);
    if (!set) return;
    set.delete(fn);
    if (set.size === 0) listeners.delete(event);
  }
  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set || set.size === 0) return 0;
    let count = 0;
    for (const fn of [...set]) {
      try {
        fn(payload);
        count += 1;
      } catch {
        /* 单个订阅方异常不影响其他订阅方 */
      }
    }
    return count;
  }
  return { on, once, off, emit, listenerCount: (ev) => listeners.get(ev)?.size || 0 };
}

/**
 * 创建应用上下文容器，按领域注册服务并共享同一套事件总线与日志器。
 */
export function createAppContext(initial = {}) {
  const bus = initial.bus || createEventBus();
  const services = Object.create(null);
  const domainSpecs = Object.create(null);

  function buildDomainProxy(targetCtx, keys) {
    const view = Object.create(null);
    for (const key of keys) {
      Object.defineProperty(view, key, {
        configurable: true,
        enumerable: true,
        get() { return targetCtx.get(key); },
      });
    }
    return view;
  }

  function buildDomainsMap(targetCtx) {
    const map = Object.create(null);
    for (const [name, keys] of Object.entries(domainSpecs)) {
      Object.defineProperty(map, name, {
        configurable: true,
        enumerable: true,
        get() { return buildDomainProxy(targetCtx, keys); },
      });
    }
    return map;
  }

  const ctx = {
    ...initial,
    bus,
    services,
    register(name, svc) {
      services[name] = svc;
      ctx[name] = svc;
      return svc;
    },
    provide(entries = {}) {
      for (const [name, svc] of Object.entries(entries)) {
        if (svc !== undefined) ctx.register(name, svc);
      }
      return ctx;
    },
    defineDomain(name, keys = []) {
      const cleanName = String(name || '').trim();
      if (!cleanName) return ctx;
      const list = Array.isArray(keys) ? keys.map((k) => String(k || '').trim()).filter(Boolean) : [];
      domainSpecs[cleanName] = Object.freeze([...new Set(list)]);
      return ctx;
    },
    defineDomains(specMap = {}) {
      if (!specMap || typeof specMap !== 'object') return ctx;
      for (const [name, keys] of Object.entries(specMap)) {
        ctx.defineDomain(name, keys);
      }
      return ctx;
    },
    domain(name) {
      const keys = domainSpecs[String(name || '').trim()];
      if (!keys) throw new Error(`AppContext unknown domain: ${name}`);
      return buildDomainProxy(this, keys);
    },
    listDomains() {
      return Object.keys(domainSpecs).sort();
    },
    bindLazy(name, getter) {
      if (typeof getter !== 'function') return ctx;
      const desc = { configurable: true, enumerable: true, get: getter };
      Object.defineProperty(services, name, desc);
      Object.defineProperty(ctx, name, desc);
      return ctx;
    },
    lazyFn(name) {
      return (...args) => {
        const fn = services[name] ?? ctx[name];
        if (typeof fn !== 'function') throw new Error(`AppContext lazy function not ready: ${name}`);
        return fn(...args);
      };
    },
    withOverrides(overrides = {}) {
      const child = Object.assign(Object.create(this), overrides);
      child.get = (name) => (
        Object.prototype.hasOwnProperty.call(overrides, name)
          ? overrides[name]
          : this.get(name)
      );
      child.has = (name) => (
        Object.prototype.hasOwnProperty.call(overrides, name) || this.has(name)
      );
      Object.defineProperty(child, 'domains', {
        configurable: true,
        enumerable: true,
        get() { return buildDomainsMap(child); },
      });
      return child;
    },
    has(name) {
      return Object.prototype.hasOwnProperty.call(services, name) || Object.prototype.hasOwnProperty.call(ctx, name);
    },
    get(name) {
      return services[name] ?? ctx[name];
    },
    require(name) {
      const val = this.get(name);
      if (val === undefined) throw new Error(`AppContext missing required service: ${name}`);
      return val;
    },
    resolve(keys = []) {
      const out = {};
      for (const key of keys) out[key] = this.get(key);
      return out;
    },
    listServices() {
      return Object.keys(services).sort();
    },
  };
  Object.defineProperty(ctx, 'domains', {
    configurable: true,
    enumerable: true,
    get() { return buildDomainsMap(ctx); },
  });
  for (const [k, v] of Object.entries(initial)) {
    if (k !== 'bus' && k !== 'services') services[k] = v;
  }
  return ctx;
}

/**
 * 异步缓冲文件日志器：
 * - 按自然日自动切换文件（gw-YYYY-MM-DD.log）
 * - 常规写入走异步流，避免高频事件流中 appendFileSync 阻塞事件循环
 * - 进程退出或致命异常时通过 flushSync() 确保未落盘缓冲完整写入
 */
export function createAsyncLogger({ logDir, prefix = 'gw', verbose = false } = {}) {
  fs.mkdirSync(logDir, { recursive: true });
  let activeDay = '';
  let activeFile = '';
  let stream = null;
  let pendingLines = [];
  let flushTimer = null;

  function dayKey(now = new Date()) {
    return now.toISOString().slice(0, 10);
  }

  // 日志清理：按天保留 14 天，同时总量不超过 200MB（超了就从最旧的删），
  // 否则日志目录只增不减（实测 20 天 62 个文件 140MB）。
  const LOG_RETENTION_DAYS = 14;
  const LOG_TOTAL_MAX_BYTES = 200 * 1024 * 1024;
  function pruneOldLogs() {
    try {
      const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 3600 * 1000;
      const activeName = `${prefix}-${dayKey()}.log`;
      const files = fs.readdirSync(logDir)
        .filter((n) => n.startsWith(`${prefix}-`) && n.endsWith('.log') && n !== activeName)
        .map((name) => {
          try {
            const st = fs.statSync(path.join(logDir, name));
            return { name, size: st.size, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => a.mtimeMs - b.mtimeMs);
      let total = files.reduce((acc, f) => acc + f.size, 0);
      for (const f of files) {
        if (f.mtimeMs >= cutoff && total <= LOG_TOTAL_MAX_BYTES) continue;
        try {
          fs.unlinkSync(path.join(logDir, f.name));
          total -= f.size;
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  function resolveLogFile(now = new Date()) {
    const day = dayKey(now);
    const file = path.join(logDir, `${prefix}-${day}.log`);
    if (day !== activeDay || !stream || stream.destroyed) {
      if (stream && !stream.destroyed) {
        try { stream.end(); } catch { /* ignore */ }
      }
      if (activeDay && day !== activeDay) pruneOldLogs();
      activeDay = day;
      activeFile = file;
      try {
        stream = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8' });
        stream.on('error', () => {
          try { stream?.destroy(); } catch { /* ignore */ }
          stream = null;
        });
      } catch {
        stream = null;
      }
    }
    return file;
  }

  // 初始化当天路径，便于外部读取 LOG_FILE
  pruneOldLogs();
  resolveLogFile(new Date());

  function flushAsync() {
    flushTimer = null;
    if (!pendingLines.length) return;
    const batch = pendingLines.join('\n') + '\n';
    pendingLines = [];
    const file = resolveLogFile(new Date());
    if (stream && !stream.destroyed && stream.writable) {
      try {
        stream.write(batch);
        return;
      } catch { /* fallback below */ }
    }
    fs.appendFile(file, batch, 'utf8', () => {});
  }

  function flushSync() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pendingLines.length) return;
    const batch = pendingLines.join('\n') + '\n';
    pendingLines = [];
    const file = activeFile || path.join(logDir, `${prefix}-${dayKey()}.log`);
    try { fs.appendFileSync(file, batch, 'utf8'); } catch { /* ignore */ }
  }

  function close() {
    flushSync();
    if (stream && !stream.destroyed) {
      try { stream.end(); } catch { /* ignore */ }
    }
    stream = null;
  }

  function log(...args) {
    const line = `[${new Date().toISOString()}] ${args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
    pendingLines.push(line);
    if (pendingLines.length >= 64) {
      flushAsync();
    } else if (!flushTimer) {
      flushTimer = setTimeout(flushAsync, 25);
      if (typeof flushTimer.unref === 'function') flushTimer.unref();
    }
    if (verbose) console.log(line);
  }

  log.getLogFile = () => activeFile || resolveLogFile(new Date());
  log.flushSync = flushSync;
  log.close = close;
  return log;
}

/**
 * 为 HTML 中的站内静态资源（.css / .js / 图标资产）自动注入基于文件 mtime+size 的短版本指纹，
 * 替代人工维护 ?v= 版本号，同时避免浏览器命中旧缓存。
 */
export function createAssetVersionInjector(publicDir) {
  const resolvedPublic = path.resolve(publicDir);
  const statCache = new Map();

  function assetVersionFor(urlPath) {
    const rel = String(urlPath || '').replace(/^\/+/, '');
    if (!rel || rel.includes('..')) return null;
    const full = path.resolve(resolvedPublic, rel);
    if (full !== resolvedPublic && !full.startsWith(resolvedPublic + path.sep)) return null;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) return null;
      const prev = statCache.get(full);
      if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
        return prev.ver;
      }
      const ver = `${Math.floor(stat.mtimeMs).toString(36)}-${stat.size.toString(36)}`;
      statCache.set(full, { mtimeMs: stat.mtimeMs, size: stat.size, ver });
      return ver;
    } catch {
      return null;
    }
  }

  // 仅匹配站内绝对路径的 href/src/data-lazy-src 中的静态资源
  const ASSET_ATTR_RE = /(\b(?:href|src|data-lazy-src)=")(\/[^"?#]+\.(?:css|js|svg|png|ico|webmanifest))(?:\?[^"]*)?(")/gi;

  function inject(html) {
    return String(html || '').replace(ASSET_ATTR_RE, (full, prefix, assetPath, suffix) => {
      const ver = assetVersionFor(assetPath);
      if (!ver) return full;
      return `${prefix}${assetPath}?v=${ver}${suffix}`;
    });
  }

  return { inject, assetVersionFor };
}

/**
 * 零构建内存虚拟合包器：
 * - 从 dsh.html 动态提取有序 CSS/JS 清单，在内存中合并并预压缩为 Brotli + Gzip
 * - 任意源文件 mtime 或 size 变化自动热重建，配合 ?v=<hash> 实现 immutable 强缓存
 * - 保留源文件直出结构，并支持 ?nobundle=1 随时切换单文件调试
 */
function minifyCssBundle(raw) {
  const src = String(raw || '');
  if (!src) return '';
  // Preserve quoted strings & url(...) literals while safely stripping comments and redundant whitespace
  const tokens = [];
  const masked = src.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\(\s*[^)"']+\s*\)/g, (m) => {
    const idx = tokens.push(m) - 1;
    return `__AGY_CSS_TOK_${idx}__`;
  });
  const compact = masked
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{};,])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim();
  return compact.replace(/__AGY_CSS_TOK_(\d+)__/g, (_, i) => tokens[Number(i)] || '');
}

export function createVirtualAssetBundler(publicDir) {
  const resolvedPublic = path.resolve(publicDir);
  const htmlListCache = new Map();
  const bundleCache = new Map();

  const CSS_LINK_RE = /<link\b(?=[^>]*\brel="stylesheet")[^>]*\bhref="(\/styles\/[^"?#]+\.css)(?:\?[^"]*)?"[^>]*>\s*/gi;
  const JS_SCRIPT_RE = /<script\s+src="(\/[^"?#]+\.js)(?:\?[^"]*)?"\s*><\/script>\s*/gi;
  const LAZY_META_RE = /<meta\b(?=[^>]*\bname="agy-lazy-script")[^>]*>\s*/gi;

  function parseLazyMetaTag(tag) {
    const modM = /\bdata-module="([a-z0-9_-]+)"/i.exec(tag);
    const srcM = /\bdata-lazy-src="(\/[^"?#]+\.js)(?:\?[^"]*)?"/i.exec(tag);
    if (!modM || !srcM) return null;
    return { mod: modM[1], src: srcM[1] };
  }

  function resolvePublicFile(urlPath) {
    const rel = String(urlPath || '').replace(/^\/+/, '');
    if (!rel || rel.includes('..')) return null;
    const full = path.resolve(resolvedPublic, rel);
    if (full !== resolvedPublic && !full.startsWith(resolvedPublic + path.sep)) return null;
    return full;
  }

  function extractListsFromHtml(htmlFile) {
    const full = resolvePublicFile(htmlFile);
    if (!full) return null;
    let stat;
    try {
      stat = fs.statSync(full);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }
    const cached = htmlListCache.get(full);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached;
    }
    const raw = fs.readFileSync(full, 'utf8');
    const cssFiles = [];
    for (const m of raw.matchAll(CSS_LINK_RE)) cssFiles.push(m[1]);
    const jsFiles = [];
    for (const m of raw.matchAll(JS_SCRIPT_RE)) jsFiles.push(m[1]);
    const lazyModules = Object.create(null);
    for (const m of raw.matchAll(LAZY_META_RE)) {
      const parsed = parseLazyMetaTag(m[0]);
      if (!parsed) continue;
      if (!lazyModules[parsed.mod]) lazyModules[parsed.mod] = [];
      lazyModules[parsed.mod].push(parsed.src);
    }
    const next = { mtimeMs: stat.mtimeMs, size: stat.size, cssFiles, jsFiles, lazyModules };
    htmlListCache.set(full, next);
    return next;
  }

  function getBundle(bundleKey) {
    const keyStr = String(bundleKey || '');
    const lazyM = /^([a-z0-9_-]+)--lazy-([a-z0-9_-]+)\.js$/i.exec(keyStr);
    let base = '';
    let kind = '';
    let cacheKey = '';
    let relList = null;
    if (lazyM) {
      base = lazyM[1].toLowerCase();
      kind = 'js';
      const modName = lazyM[2];
      const lists = extractListsFromHtml(`${base}.html`);
      if (!lists) return null;
      relList = lists.lazyModules?.[modName] || null;
      cacheKey = `${base}--lazy-${modName}.js`;
    } else {
      const m = /^([a-z0-9_-]+)\.(css|js)$/i.exec(keyStr);
      if (!m) return null;
      base = m[1].toLowerCase();
      kind = m[2].toLowerCase();
      const lists = extractListsFromHtml(`${base}.html`);
      if (!lists) return null;
      relList = kind === 'css' ? lists.cssFiles : lists.jsFiles;
      cacheKey = `${base}.${kind}`;
    }
    if (!Array.isArray(relList) || relList.length < 2) return null;

    const resolvedList = [];
    const sigParts = [];
    for (const rel of relList) {
      const full = resolvePublicFile(rel);
      if (!full) return null;
      let st;
      try {
        st = fs.statSync(full);
        if (!st.isFile()) return null;
      } catch {
        return null;
      }
      resolvedList.push({ rel, full });
      sigParts.push(`${rel}:${Math.floor(st.mtimeMs)}:${st.size}`);
    }
    const sig = sigParts.join('|');
    const prev = bundleCache.get(cacheKey);
    if (prev && prev.sig === sig) return prev;

    const joined = kind === 'css'
      ? minifyCssBundle(resolvedList.map((f) => fs.readFileSync(f.full, 'utf8')).join('\n'))
      : resolvedList.map((f) => `/* === ${f.rel} === */\n${fs.readFileSync(f.full, 'utf8')}`).join('\n;\n');
    const body = Buffer.from(joined, 'utf8');
    const version = crypto.createHash('sha1').update(sig).digest('hex').slice(0, 12);
    const etag = `"b-${version}-${body.length.toString(16)}"`;
    const gz = zlib.gzipSync(body, { level: 5 });
    let br = null;
    try {
      br = zlib.brotliCompressSync(body, {
        params: {
          [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
          [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
        },
      });
    } catch { /* fallback to gzip */ }

    const entry = {
      sig,
      version,
      etag,
      contentType: kind === 'css' ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
      body,
      gz,
      br,
      files: relList,
    };
    bundleCache.set(cacheKey, entry);
    return entry;
  }

  function rewriteHtml(html, htmlFile = 'dsh.html') {
    const base = path.basename(String(htmlFile || ''), '.html').toLowerCase();
    let out = String(html || '');

    const cssBundle = getBundle(`${base}.css`);
    if (cssBundle) {
      let replaced = false;
      out = out.replace(CSS_LINK_RE, () => {
        if (replaced) return '';
        replaced = true;
        return `<link rel="stylesheet" href="/bundle/${base}.css?v=${cssBundle.version}">\n`;
      });
    }

    const jsBundle = getBundle(`${base}.js`);
    if (jsBundle) {
      let replaced = false;
      out = out.replace(JS_SCRIPT_RE, () => {
        if (replaced) return '';
        replaced = true;
        return `<script src="/bundle/${base}.js?v=${jsBundle.version}"></script>\n`;
      });
    }

    const lists = extractListsFromHtml(htmlFile);
    if (lists?.lazyModules) {
      for (const [modName, files] of Object.entries(lists.lazyModules)) {
        if (!Array.isArray(files) || files.length < 2) continue;
        const lazyBundle = getBundle(`${base}--lazy-${modName}.js`);
        if (!lazyBundle) continue;
        let replaced = false;
        out = out.replace(LAZY_META_RE, (full) => {
          const parsed = parseLazyMetaTag(full);
          if (!parsed || parsed.mod !== modName) return full;
          if (replaced) return '';
          replaced = true;
          return `<meta name="agy-lazy-script" data-module="${modName}" data-lazy-src="/bundle/${base}--lazy-${modName}.js?v=${lazyBundle.version}">\n`;
        });
      }
    }

    return out;
  }

  return { getBundle, rewriteHtml };
}
