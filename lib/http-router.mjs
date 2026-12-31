import { readBody } from './proxy-http.mjs';
import { sendJson, sendError } from './util.mjs';

/**
 * 超轻量零依赖声明式 HTTP 路由器：
 * - O(1) 精确路由 + 有序正则路由
 * - 统一处理 JSON 请求体读取、返回值序列化与异常转标准错误响应
 */
export function createHttpRouter({
  prefix = '',
  exactPrefix = false,
  onError = null,
  defaultErrorStatus = 400,
  fallbackMessage = '操作失败',
  before = null,
} = {}) {
  const exactMap = new Map();
  const regexRoutes = [];

  function add(methods, pattern, handler, opts = {}) {
    const methodList = Array.isArray(methods)
      ? methods.map((m) => String(m).toUpperCase())
      : [String(methods).toUpperCase()];
    const route = { methods: new Set(methodList), pattern, handler, opts };
    if (typeof pattern === 'string') {
      for (const m of methodList) {
        exactMap.set(`${m} ${pattern}`, route);
      }
    } else if (pattern instanceof RegExp) {
      regexRoutes.push(route);
    } else {
      throw new TypeError('route pattern must be string or RegExp');
    }
    return api;
  }

  async function invoke(route, req, res, url, p, match = null) {
    const opts = route.opts || {};
    try {
      let body;
      if (opts.parseBody) {
        const maxBytes = opts.maxBytes;
        const pRead = maxBytes ? readBody(req, maxBytes) : readBody(req);
        body = opts.silentBody ? await pRead.catch(() => ({})) : await pRead;
      }
      const result = await route.handler({ req, res, url, p, match, body });
      if (res.writableEnded || res.headersSent) return true;
      if (result === false) return false;
      if (result !== undefined && opts.autoJson) {
        const status = typeof opts.status === 'function' ? opts.status(result) : (opts.status || 200);
        sendJson(res, status, result);
      }
      return true;
    } catch (err) {
      if (res.writableEnded || res.headersSent) return true;
      const fallbackCode = opts.errorStatus ?? defaultErrorStatus;
      if (typeof onError === 'function') {
        onError(res, err, fallbackCode);
      } else {
        sendError(res, err, { fallbackCode, fallbackMessage });
      }
      return true;
    }
  }

  async function handle(req, res, url, p) {
    if (prefix) {
      const hit = exactPrefix ? (p === prefix || p.startsWith(`${prefix}/`)) : p.startsWith(prefix);
      if (!hit) return false;
    }
    if (typeof before === 'function') {
      const keepGoing = await before(req, res, url, p);
      if (keepGoing === false) return false;
      if (res.writableEnded || res.headersSent) return true;
    }
    const method = String(req.method || 'GET').toUpperCase();
    const exact = exactMap.get(`${method} ${p}`);
    if (exact) {
      return invoke(exact, req, res, url, p, null);
    }
    for (const route of regexRoutes) {
      if (!route.methods.has(method)) continue;
      const m = p.match(route.pattern);
      if (m) return invoke(route, req, res, url, p, m);
    }
    return false;
  }

  const api = {
    on: (methods, pattern, handler, opts) => add(methods, pattern, handler, opts),
    get: (pattern, handler, opts) => add('GET', pattern, handler, opts),
    post: (pattern, handler, opts) => add('POST', pattern, handler, opts),
    patch: (pattern, handler, opts) => add('PATCH', pattern, handler, opts),
    delete: (pattern, handler, opts) => add('DELETE', pattern, handler, opts),
    jsonGet: (pattern, handler, opts = {}) => add('GET', pattern, handler, { autoJson: true, ...opts }),
    jsonPost: (pattern, handler, opts = {}) => add('POST', pattern, handler, { parseBody: true, autoJson: true, ...opts }),
    jsonPatch: (pattern, handler, opts = {}) => add('PATCH', pattern, handler, { parseBody: true, autoJson: true, ...opts }),
    jsonDelete: (pattern, handler, opts = {}) => add('DELETE', pattern, handler, { autoJson: true, ...opts }),
    handle,
  };

  return api;
}
