// Google 反重力 CLI 浏览器授权辅助：
// 1) 从用户粘贴的任意内容里取出授权码（支持整条回调链接 / code= 片段 / 裸授权码）。
// 2) 探测回调页是否可达，识别「301 跳回自己」的死循环（浏览器表现为 ERR_TOO_MANY_REDIRECTS）。

const CALLBACK_URL = 'https://antigravity.google/oauth-callback';

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeUrlForCompare(value) {
  try {
    const u = new URL(String(value || ''));
    const host = u.host.toLowerCase();
    let pathname = u.pathname || '/';
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    return `${host}${pathname}`;
  } catch {
    return '';
  }
}

/**
 * 从粘贴内容中提取授权码。
 * @param {string} input 用户粘贴的原始文本
 * @returns {{ code: string, state: string, source: 'url'|'query'|'raw' } | null}
 */
export function extractAgyAuthCode(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;

  // 1) 整条回调链接或带 code= 的片段（地址栏、报错页 URL、复制的一段 query）
  const codeMatch = raw.match(/[?&]code=([^&\s"'<>]+)/i) || raw.match(/^code=([^&\s"'<>]+)$/i);
  if (codeMatch) {
    const stateMatch = raw.match(/[?&]state=([^&\s"'<>]+)/i) || raw.match(/^state=([^&\s"'<>]+)$/i);
    const code = safeDecode(codeMatch[1]).trim();
    if (code) {
      return { code, state: stateMatch ? safeDecode(stateMatch[1]).trim() : '', source: 'url' };
    }
  }

  // 2) 裸授权码（Google 形如 4/0AUn...，可能带换行/空格）
  const compact = raw.replace(/\s+/g, '');
  if (!compact) return null;
  if (/^https?:\/\//i.test(compact)) return null;
  if (/[&=?#]/.test(compact)) return null;
  if (compact.length < 8) return null;
  if (!/^[A-Za-z0-9._~\-/]+$/.test(compact)) return null;
  return { code: compact, state: '', source: 'raw' };
}

/**
 * 探测回调页是否可用。
 * @returns {Promise<{ ok: boolean, looping: boolean, status: number, location: string, error?: string }>}
 */
export async function probeAgyCallback({ timeoutMs = 4000, fetchImpl = globalThis.fetch, url = CALLBACK_URL } = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, looping: false, status: 0, location: '', error: 'fetch unavailable' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, Number(timeoutMs) || 4000));
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { 'user-agent': 'agy-gateway-callback-probe' },
    });
    const status = Number(res?.status || 0);
    const location = String(res?.headers?.get?.('location') || '');
    if (status >= 300 && status < 400) {
      const looping = Boolean(location) && normalizeUrlForCompare(location) === normalizeUrlForCompare(url);
      return { ok: !looping, looping, status, location };
    }
    return { ok: status > 0 && status < 500, looping: false, status, location };
  } catch (e) {
    return { ok: false, looping: false, status: 0, location: '', error: e?.message || String(e) };
  } finally {
    clearTimeout(timer);
  }
}
