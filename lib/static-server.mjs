import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

export function isLoopbackReq(req) {
  const ip = String(req.socket?.remoteAddress || '');
  if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') return false;
  if (req.headers['cf-connecting-ip'] || req.headers['x-real-ip']) return false;
  const xff = String(req.headers['x-forwarded-for'] || '').trim();
  if (xff) {
    const hops = xff.split(',').map((x) => x.trim()).filter(Boolean);
    if (hops.some((h) => h !== '127.0.0.1' && h !== '::1' && h !== '::ffff:127.0.0.1')) return false;
  }
  const rawHost = String(req.headers.host || '').trim().toLowerCase();
  if (!rawHost) return false;
  const host = rawHost.startsWith('[') ? rawHost.replace(/:\d+$/, '') : rawHost.split(':')[0];
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return false;
  return true;
}

export function resolveAllowedCorsOrigin(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return null;
  try {
    const u = new URL(origin);
    const reqHost = String(req.headers.host || '').toLowerCase();
    if (reqHost && u.host.toLowerCase() === reqHost) return origin;
  } catch { /* ignore */ }
  return null;
}

// Host 白名单（防 DNS 重绑定）：本机名、IP 字面量与 AGY_ALLOWED_HOSTS 放行；域名需显式登记
const EXTRA_ALLOWED_HOSTS = new Set(String(process.env.AGY_ALLOWED_HOSTS || '')
  .split(',').map((h) => h.trim().toLowerCase().replace(/:\d+$/, '')).filter(Boolean));

export function isAllowedHostHeader(rawHost, extraOrigins = null) {
  const host = String(rawHost || '').trim();
  if (!host) return false;
  let hostname;
  try { hostname = new URL(`http://${host}`).hostname.toLowerCase(); } catch { return false; }
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === 'host.docker.internal') return true;
  if (net.isIP(hostname.replace(/^\[|\]$/g, ''))) return true;
  if (EXTRA_ALLOWED_HOSTS.has(hostname)) return true;
  if (Array.isArray(extraOrigins)) {
    for (const orig of extraOrigins) {
      try {
        if (new URL(String(orig || '')).hostname.toLowerCase() === hostname) return true;
      } catch { /* ignore */ }
    }
  }
  return false;
}

// 跨站请求判定（防 CSRF）：优先采信浏览器自算的 Sec-Fetch-Site，旧浏览器回落到 Origin 同源比对；
// 不带这两个头的非浏览器客户端（本机脚本、节点间转发）不受影响
export function isCrossSiteRequest(req) {
  const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || 'GET').toUpperCase());
  const site = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (site) return site === 'cross-site' || (unsafe && site === 'same-site');
  if (!unsafe) return false;
  const origin = String(req.headers.origin ?? '').trim();
  if (!origin) return false;
  return !resolveAllowedCorsOrigin(req);
}

export function createStaticServer({
  CFG,
  settings,
  panelSessions,
  assetVersionInjector,
  virtualAssetBundler,
}) {
  const staticCache = new Map();

  function workspaceBootstrapSnapshot() {
    const workspaces = [];
    const keys = new Set();
    const add = (value) => {
      const cwd = String(value || '').trim();
      const key = cwd.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
      if (!cwd || !key || keys.has(key)) return;
      keys.add(key);
      workspaces.push(cwd);
    };
    for (const cwd of settings.workspaces || []) add(cwd);
    for (const session of panelSessions.values()) {
      if (!session.archived) add(session.cwd);
    }
    return {
      cwd: settings.cwd || '',
      workspaces,
      workspaceNames: settings.workspaceNames || {},
      hiddenWorkspaces: settings.hiddenWorkspaces || [],
      archivedWorkspaces: settings.archivedWorkspaces || [],
    };
  }

  function serveVirtualBundle(req, res, bundleKey) {
    const entry = virtualAssetBundler.getBundle(bundleKey);
    if (!entry) return false;
    const hasVersionQuery = Boolean(req?.url && /[?&]v=[^&]+/.test(req.url));
    const headers = {
      'content-type': entry.contentType,
      'cache-control': hasVersionQuery ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
      etag: entry.etag,
      ...(res._corsOrigin ? { 'access-control-allow-origin': res._corsOrigin, vary: 'Accept-Encoding, Origin' } : { vary: 'Accept-Encoding' }),
    };
    if (req && String(req.headers['if-none-match'] || '') === entry.etag) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    if (res._acceptBrotli && entry.br) {
      res.writeHead(200, { ...headers, 'content-encoding': 'br', 'content-length': entry.br.length });
      res.end(entry.br);
      return true;
    }
    if (res._acceptGzip && entry.gz) {
      res.writeHead(200, { ...headers, 'content-encoding': 'gzip', 'content-length': entry.gz.length });
      res.end(entry.gz);
      return true;
    }
    res.writeHead(200, { ...headers, 'content-length': entry.body.length });
    res.end(entry.body);
    return true;
  }

  function serveDashboard(req, res, htmlFile = 'dsh.html', url = null) {
    const file = path.resolve(CFG.publicDir, htmlFile);
    let html = fs.readFileSync(file, 'utf8');
    const noBundle = Boolean(url?.searchParams?.get('nobundle') === '1');
    if (!noBundle) {
      html = virtualAssetBundler.rewriteHtml(html, htmlFile);
    }
    html = assetVersionInjector.inject(html);
    const seedObj = workspaceBootstrapSnapshot();
    const seed = JSON.stringify(seedObj).replace(/</g, '\\u003c');
    html = html.replace(
      '<script id="workspaceBootstrap" type="application/json">{}</script>',
      `<script id="workspaceBootstrap" type="application/json">${seed}</script>`,
    );
    const rawBody = Buffer.from(html, 'utf8');
    const baseHeaders = {
      'content-type': MIME['.html'],
      'cache-control': 'no-cache, no-store, must-revalidate',
      'x-frame-options': 'SAMEORIGIN',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      ...(res._corsOrigin ? { 'access-control-allow-origin': res._corsOrigin, vary: 'Accept-Encoding, Origin' } : { vary: 'Accept-Encoding' }),
    };
    if (res._acceptBrotli && rawBody.length >= 2048) {
      const br = zlib.brotliCompressSync(rawBody, {
        params: { [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT, [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
      });
      res.writeHead(200, { ...baseHeaders, 'content-encoding': 'br', 'content-length': br.length });
      res.end(br);
      return true;
    }
    if (res._acceptGzip && rawBody.length >= 2048) {
      const gz = zlib.gzipSync(rawBody, { level: 3 });
      res.writeHead(200, { ...baseHeaders, 'content-encoding': 'gzip', 'content-length': gz.length });
      res.end(gz);
      return true;
    }
    res.writeHead(200, { ...baseHeaders, 'content-length': rawBody.length });
    res.end(rawBody);
    return true;
  }

  function serveStatic(req, res, file) {
    const resolved = path.resolve(CFG.publicDir, file);
    if (resolved !== CFG.publicDir && !resolved.startsWith(CFG.publicDir + path.sep)) return false;
    let stat;
    try {
      stat = fs.statSync(resolved);
      if (!stat.isFile()) return false;
    } catch { return false; }
    let cached = staticCache.get(resolved);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      const body = fs.readFileSync(resolved);
      const ext = path.extname(resolved).toLowerCase();
      const compressible = ext === '.js' || ext === '.css' || ext === '.html' || ext === '.svg';
      const gz = compressible && body.length >= 2048 ? zlib.gzipSync(body, { level: 3 }) : null;
      cached = { mtimeMs: stat.mtimeMs, size: stat.size, body, gz };
      staticCache.set(resolved, cached);
    }
    const ext = path.extname(resolved).toLowerCase();
    const isFont = ext === '.woff2' || ext === '.woff' || ext === '.ttf';
    const isAsset = isFont || ext === '.png' || ext === '.webp' || ext === '.jpg' || ext === '.svg' || ext === '.ico';
    const isHtml = ext === '.html';
    const hasVersionQuery = Boolean(req?.url && /[?&]v=[^&]+/.test(req.url));
    // 带自动内容指纹 (?v=mtime-size) 的静态脚本/样式启用 immutable 强缓存，避免首屏 30+ 次 304 往返；HTML 禁止强缓存
    const etag = `"${cached.size.toString(16)}-${Math.floor(cached.mtimeMs).toString(16)}"`;
    const headers = {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': isHtml
        ? 'no-cache, no-store, must-revalidate'
        : (isFont || hasVersionQuery ? 'public, max-age=31536000, immutable' : (isAsset ? 'public, max-age=3600' : 'no-cache')),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      ...(isHtml ? { 'x-frame-options': 'SAMEORIGIN' } : {}),
      etag,
      'last-modified': new Date(cached.mtimeMs).toUTCString(),
      ...(res._corsOrigin ? { 'access-control-allow-origin': res._corsOrigin, vary: 'Origin' } : {}),
    };
    if (req && String(req.headers['if-none-match'] || '') === etag) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    if (res._acceptGzip && cached.gz) {
      res.writeHead(200, {
        ...headers,
        'content-encoding': 'gzip',
        'content-length': cached.gz.length,
        'vary': 'Accept-Encoding',
      });
      res.end(cached.gz);
      return true;
    }
    res.writeHead(200, { ...headers, 'content-length': cached.body.length });
    res.end(cached.body);
    return true;
  }

  return {
    serveVirtualBundle,
    serveDashboard,
    serveStatic,
  };
}
