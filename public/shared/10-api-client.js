(() => {
  'use strict';

  const root = window.AgyCore || (window.AgyCore = {});

  function formatNonJsonHttpError(status, rawText, contentType = '') {
    const trimmed = String(rawText || '').trim();
    const isHtml = /text\/html/i.test(String(contentType || ''))
      || /^<(?:!doctype|html|head|body|center|title)\b/i.test(trimmed);
    if (status === 502 || status === 503 || status === 504) {
      return `服务正在重启或暂时不可达（HTTP ${status}），请稍候重试`;
    }
    if (isHtml) {
      return `服务返回异常页面（HTTP ${status || '未知'}），请稍候重试`;
    }
    return trimmed.slice(0, 240) || `HTTP ${status}`;
  }

  function createApiClient(options = {}) {
    let onUnauthorized = typeof options.onUnauthorized === 'function' ? options.onUnauthorized : null;

    async function request(url, opts) {
      const r = await fetch(url, opts);
      const txt = await r.text();
      const ct = typeof r?.headers?.get === 'function' ? (r.headers.get('content-type') || '') : '';
      let data = {};
      try {
        data = txt ? JSON.parse(txt) : {};
      } catch {
        data = { raw: txt, error: formatNonJsonHttpError(r.status, txt, ct) };
      }
      if (r.status === 401 && onUnauthorized) {
        try { onUnauthorized(data, r); } catch { /* ignore */ }
      }
      if (!r.ok) {
        const err = new Error(data?.error || `HTTP ${r.status}`);
        err.status = r.status;
        err.data = data;
        throw err;
      }
      return data;
    }

    return {
      request,
    };
  }

  root.createApiClient = createApiClient;
})();
