import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { extractUpstreamEffortMeta } from './model-catalog.mjs';

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

const COMMON_LOCAL_PROXY_PORTS = [7897, 7890, 7891, 7899, 10809, 10808, 1080, 20171, 6152, 1082];
const DEFAULT_CHILD_NO_PROXY_OVERSEAS = '127.0.0.1,localhost,::1,.local,.bilibili.com,.bilivideo.com,.hdslb.com,.cn,.baidu.com,api.deepseek.com,api.kimi.com,api.moonshot.cn,open.bigmodel.cn,api.minimaxi.com,dashscope.aliyuncs.com,.volces.com';
const DEFAULT_CHILD_NO_PROXY_ALL = '127.0.0.1,localhost,::1,.local';

export function parseProxyUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  let candidate = text;
  // 兼容 Windows ProxyServer 的多协议串：http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891
  if (candidate.includes('=') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    const entries = candidate.split(';').map((s) => s.trim()).filter(Boolean);
    const pickByPrefix = (prefix) => entries.find((e) => e.toLowerCase().startsWith(`${prefix}=`));
    const chosen = pickByPrefix('https') || pickByPrefix('http');
    if (!chosen) return '';
    candidate = chosen.slice(chosen.indexOf('=') + 1).trim();
  }
  if (!candidate) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname) return '';
    const auth = u.username ? `${u.username}${u.password ? `:${u.password}` : ''}@` : '';
    const port = u.port ? `:${u.port}` : '';
    return `${u.protocol}//${auth}${u.hostname}${port}`;
  } catch {
    return '';
  }
}

export function redactProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const port = u.port ? `:${u.port}` : '';
    const auth = (u.username || u.password) ? '<redacted>@' : '';
    return `${u.protocol}//${auth}${u.hostname}${port}`;
  } catch {
    return s.replace(/\/\/[^/@\s]+@/, '//<redacted>@');
  }
}

export function parseWindowsRegProxyOutput(stdout) {
  const text = String(stdout || '');
  if (!/ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(text)) return '';
  const m = text.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
  if (!m) return '';
  return parseProxyUrl(m[1]);
}

export function parseMacScutilProxyOutput(stdout) {
  const text = String(stdout || '');
  const pick = (enableKey, hostKey, portKey) => {
    if (!new RegExp(`\\b${enableKey}\\s*:\\s*1\\b`).test(text)) return '';
    const hostM = text.match(new RegExp(`\\b${hostKey}\\s*:\\s*([^\\s\\r\\n]+)`));
    const portM = text.match(new RegExp(`\\b${portKey}\\s*:\\s*(\\d+)`));
    if (!hostM || !portM) return '';
    return parseProxyUrl(`http://${hostM[1]}:${portM[1]}`);
  };
  return pick('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort')
    || pick('HTTPEnable', 'HTTPProxy', 'HTTPPort')
    || '';
}

export function readOsSystemProxyUrl() {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { timeout: 1500, windowsHide: true },
        (err, stdout) => resolve(err ? '' : parseWindowsRegProxyOutput(stdout)),
      );
    });
  }
  if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      execFile('scutil', ['--proxy'], { timeout: 1500 }, (err, stdout) => resolve(err ? '' : parseMacScutilProxyOutput(stdout)));
    });
  }
  return Promise.resolve('');
}

export function applyChildProxyEnv(env, effectiveProxy, proxyScope = 'overseas-only', { includeAllProxy = false } = {}) {
  const proxy = parseProxyUrl(effectiveProxy);
  if (proxy) {
    env.HTTPS_PROXY = proxy;
    env.HTTP_PROXY = proxy;
    env.https_proxy = proxy;
    env.http_proxy = proxy;
    if (includeAllProxy) {
      env.ALL_PROXY = proxy;
      env.all_proxy = proxy;
    }
    const bypassList = proxyScope === 'all' ? DEFAULT_CHILD_NO_PROXY_ALL : DEFAULT_CHILD_NO_PROXY_OVERSEAS;
    env.NO_PROXY = bypassList;
    env.no_proxy = bypassList;
    return env;
  }
  // 未检测到可达本地代理（例如 TUN 虚拟网卡 / 系统透明代理 / 海外直连）时，清理可能残留的失效回环代理变量，防止把子进程引向死端口
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const val = parseProxyUrl(env[key]);
    if (!val) continue;
    try {
      if (isLoopbackHost(new URL(val).hostname)) delete env[key];
    } catch { /* ignore */ }
  }
  return env;
}


function probeLocalTcpPort(port, timeoutMs = 300) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: Number(port) });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

// 探活并验证该本机端口确实支持 HTTP/混合代理协议，避免把纯 SOCKS5 端口（如 v2rayN 10808 / Clash 7891 / Shadowsocks 1080）
// 或其他非代理 TCP 服务误当成 http:// 代理塞给子进程，导致 agy/curl 令牌交换报 EOF / malformed HTTP response
export function probeLocalHttpProxy(port, timeoutMs = 400) {
  const numPort = Number(port);
  if (!Number.isFinite(numPort) || numPort <= 0 || numPort > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: numPort });
    let settled = false;
    let buf = '';
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(Boolean(ok));
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('error', () => finish(false));
    sock.once('connect', () => {
      try {
        sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${numPort}\r\nConnection: close\r\n\r\n`);
      } catch {
        finish(false);
      }
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      if (/^HTTP\/1\.[01]\s+\d{3}/i.test(buf)) finish(true);
      else if (buf.length >= 24) finish(false);
    });
    sock.once('end', () => finish(/^HTTP\/1\.[01]\s+\d{3}/i.test(buf)));
  });
}


export async function readStreamText(res, maxBytes = 2 * 1024 * 1024, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const t = setTimeout(() => {
      if (!done) {
        done = true;
        const e = new Error('Response body timed out'); e.name = 'TimeoutError';
        try { res.destroy(e); } catch { /* ignore */ }
        reject(e);
      }
    }, timeoutMs);
    res.on('data', (c) => {
      total += c.length;
      if (total <= maxBytes) chunks.push(c);
    });
    res.on('end', () => {
      clearTimeout(t);
      if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); }
    });
    res.on('error', (e) => {
      clearTimeout(t);
      if (!done) { done = true; reject(e); }
    });
  });
}

const CODING_PLAN_SUFFIXES = [
  '/api/claudecode', '/api/anthropic', '/apps/anthropic', '/api/coding',
  '/claudecode', '/anthropic', '/step_plan', '/coding', '/claude',
];

export function endsWithVersionSegment(u) {
  const tail = u.slice(u.lastIndexOf('/') + 1);
  return /^v\d+(?:beta|alpha)?$/i.test(tail);
}

function stripCodingSuffix(u) {
  for (const sfx of CODING_PLAN_SUFFIXES) {
    if (u.endsWith(sfx)) return u.slice(0, u.length - sfx.length).replace(/\/+$/, '');
  }
  return null;
}

function resolveProviderModelTargets(baseUrl, type = 'openai') {
  const n = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!n || type === 'vertexai') return [];
  if (type === 'google-genai') {
    const urls = endsWithVersionSegment(n) ? [`${n}/models`] : [`${n}/v1beta/models`, `${n}/models`];
    return urls.map((url) => ({ url, authType: 'google-genai' }));
  }
  const seen = new Set();
  const out = [];
  const push = (url, authType) => {
    const key = `${authType}|${url}`;
    if (!seen.has(key)) { seen.add(key); out.push({ url, authType }); }
  };
  if (endsWithVersionSegment(n)) {
    push(`${n}/models`, type);
    if (!n.endsWith('/v1')) push(`${n}/v1/models`, type);
  } else {
    push(`${n}/v1/models`, type);
    push(`${n}/models`, type);
  }
  const stripped = stripCodingSuffix(n);
  if (stripped && stripped.includes('://')) {
    // 剥掉 /anthropic、/coding 等兼容后缀回退到 /v1/models 时，主流开放平台该端点使用 OpenAI Bearer 鉴权
    const fallbackAuth = type === 'anthropic' ? 'openai' : type;
    push(`${stripped}/v1/models`, fallbackAuth);
    push(`${stripped}/models`, fallbackAuth);
  }
  // 非官方 Anthropic 域名（如 Kimi/DeepSeek/智谱/MiniMax/百炼的兼容地址或误填 /v1 地址）在 x-api-key 鉴权被拒时补试 Bearer
  if (type === 'anthropic' && !/(?:^|\/\/)api\.anthropic\.com(?:\/|$)/i.test(n)) {
    if (endsWithVersionSegment(n)) push(`${n}/models`, 'openai');
    else push(`${n}/v1/models`, 'openai');
  }
  return out;
}

export function buildExtraProviderHeaders(baseUrl, sessionId = '') {
  const u = String(baseUrl || '');
  const extra = {};
  if (/opencode\.ai/i.test(u)) {
    const cleanSes = String(sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'default';
    extra['x-opencode-session'] = `ses_${cleanSes}`;
    extra['x-opencode-request'] = `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    extra['x-opencode-client'] = 'cli';
    extra['user-agent'] = 'opencode/1.2.0';
  } else if (/api\.kimi\.(?:com|ai)\/coding/i.test(u)) {
    extra['user-agent'] = 'KimiCLI/1.28.0';
  }
  return extra;
}

function buildProviderHeaders(type, apiKey, baseUrl = '', sessionId = '') {
  const k = String(apiKey || '').trim();
  const extra = buildExtraProviderHeaders(baseUrl, sessionId);
  if (type === 'anthropic') {
    const h = { 'anthropic-version': '2023-06-01', ...extra };
    if (k) h['x-api-key'] = k;
    return h;
  }
  if (type === 'google-genai') {
    return { ...extra, ...(k ? { 'x-goog-api-key': k } : {}) };
  }
  return { ...extra, ...(k ? { authorization: `Bearer ${k}` } : {}) };
}

export function parseProviderModels(bodyText) {
  let j;
  try { j = JSON.parse(bodyText); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const list = Array.isArray(j.data) ? j.data : (Array.isArray(j.models) ? j.models : null);
  if (!list) return null;
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawId = item.slug ?? item.id ?? item.name;
    if (typeof rawId !== 'string') continue;
    const id = (rawId.startsWith('models/') ? rawId.slice(7) : rawId).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayName = typeof item.displayName === 'string' && item.displayName.trim()
      ? item.displayName.trim()
      : (typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name.trim() : undefined);
    const ctxLen = Number(item.context_length ?? item.context_window ?? item.inputTokenLimit ?? item.max_context_length ?? item.contextWindow ?? 0);
    const outTokens = Number(item.max_output_tokens ?? item.outputTokenLimit ?? item.max_completion_tokens ?? item.output_token_limit ?? item.top_provider?.max_completion_tokens ?? 0);
    const inputMods = item.modalities?.input ?? item.architecture?.input_modalities;
    const supportsImageIn = typeof item.supports_image_in === 'boolean'
      ? item.supports_image_in
      : (typeof item.supports_vision === 'boolean'
        ? item.supports_vision
        : (Array.isArray(inputMods) ? inputMods.includes('image') : undefined));
    out.push({
      id,
      name: displayName || id,
      maxContextSize: Number.isFinite(ctxLen) && ctxLen > 0 ? Math.round(ctxLen) : 0,
      ...(Number.isFinite(outTokens) && outTokens > 0 ? { maxOutputTokens: Math.round(outTokens) } : {}),
      ...(supportsImageIn !== undefined ? { supportsImageIn } : {}),
      ...(typeof item.supports_video_in === 'boolean' ? { supportsVideoIn: item.supports_video_in } : {}),
      ...(typeof item.supports_dynamic_tools === 'boolean' ? { supportsDynamicTools: item.supports_dynamic_tools } : {}),
      ...extractUpstreamEffortMeta(item),
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function providerErrorText(kind, status, detail) {
  if (kind === 'auth') return '认证失败，请检查 API Key';
  if (kind === 'notFound') return '未找到模型列表端点，请检查 Base URL';
  if (kind === 'timeout') return '请求超时，请检查网络或代理设置';
  if (kind === 'network') return `请求失败，请检查网络或 Base URL 是否可达${detail ? ` (${detail})` : ''}`;
  if (kind === 'parse') return '接口返回格式无法解析为模型列表';
  if (kind === 'unsupportedType') return 'Vertex AI 不支持自动拉取模型列表';
  return `HTTP ${status || 500}${detail ? ': ' + detail.slice(0, 120) : ''}`;
}


export function json(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  const cors = res._corsOrigin ? { 'access-control-allow-origin': res._corsOrigin, vary: 'Origin' } : {};
  if (res._acceptGzip && buf.length >= 16384) {
    const gz = zlib.gzipSync(buf, { level: 1 });
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'content-encoding': 'gzip',
      'content-length': gz.length,
      vary: res._corsOrigin ? 'Accept-Encoding, Origin' : 'Accept-Encoding',
      ...(res._corsOrigin ? { 'access-control-allow-origin': res._corsOrigin } : {}),
    });
    res.end(gz);
    return;
  }
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    ...cors,
  });
  res.end(buf);
}


// 带 HTTP 状态码的请求错误：网关全局 catch 按 statusCode 回包，路由无需各自处理
class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

// 按字节收集后整体解码（避免多字节字符跨分块时乱码）；超限 413、坏 JSON / 非对象 400、客户端中断立即落定
export function readBody(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers?.['content-length'] || 0) > maxBytes) {
      reject(new HttpError(413, '请求体过大'));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onClose);
      req.off('error', onError);
      fn(value);
    };
    const onData = (c) => {
      size += c.length;
      if (size > maxBytes) {
        chunks.length = 0;
        finish(reject, new HttpError(413, '请求体过大'));
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => {
      if (!size) return finish(resolve, {});
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
      } catch {
        return finish(reject, new HttpError(400, '请求体不是合法的 JSON'));
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return finish(reject, new HttpError(400, '请求体必须是 JSON 对象'));
      }
      finish(resolve, parsed);
    };
    const onClose = () => { if (!req.complete) finish(reject, new HttpError(400, '请求已中断')); };
    const onError = (e) => finish(reject, e);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onClose);
    req.on('error', onError);
  });
}


export function createProxyHttpClient({ settings, saveSettings, log }) {
  const directHttpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 6 });
  const directHttpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 6, maxCachedSessions: 64 });
  const proxyAgents = new Map();
  const prewarmedSockets = new Map();
  const prewarmInFlight = new Set();
  const PROXY_PROBE_TTL_MS = 15000;
  let proxyCache = { configured: null, value: '', checkedAt: 0 };
  let proxyProbeInFlight = null;

  function getCachedProxyFallback() {
    const configured = String(settings.proxy || '').trim();
    if (proxyCache.checkedAt > 0 && proxyCache.configured === configured) {
      return proxyCache.value;
    }
    return parseProxyUrl(configured);
  }

  async function resolveEffectiveProxyUrl({
    forceRefresh = false,
    probePort = probeLocalHttpProxy,
    readSystemProxy = readOsSystemProxyUrl,
    env = process.env,
  } = {}) {
    const configuredRaw = String(settings.proxy || '').trim();
    const useCache = !forceRefresh
      && probePort === probeLocalHttpProxy
      && readSystemProxy === readOsSystemProxyUrl
      && env === process.env;
    if (useCache && proxyCache.checkedAt > 0 && proxyCache.configured === configuredRaw && (Date.now() - proxyCache.checkedAt) < PROXY_PROBE_TTL_MS) {
      return proxyCache.value;
    }
    if (useCache && proxyProbeInFlight) return proxyProbeInFlight;

    const run = async () => {
      const deadLoopbackPorts = new Set();
      const checkCandidate = async (rawUrl) => {
        const parsedStr = parseProxyUrl(rawUrl);
        if (!parsedStr) return '';
        let u;
        try { u = new URL(parsedStr); } catch { return ''; }
        if (!isLoopbackHost(u.hostname)) return parsedStr;
        const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
        if (!port || deadLoopbackPorts.has(port)) return '';
        if (await probePort(port, 300)) return parsedStr;
        deadLoopbackPorts.add(port);
        return '';
      };

      // 1) 显式配置（settings.proxy）：远端直接信任，本机回环先探活
      const hitConfigured = await checkCandidate(configuredRaw);
      if (hitConfigured) return hitConfigured;

      // 2) 进程环境变量（AGY_PROXY / HTTPS_PROXY / HTTP_PROXY）
      const envCandidates = [env?.AGY_PROXY, env?.HTTPS_PROXY, env?.https_proxy, env?.HTTP_PROXY, env?.http_proxy];
      const seenEnv = new Set();
      for (const raw of envCandidates) {
        const s = String(raw || '').trim();
        if (!s || seenEnv.has(s)) continue;
        seenEnv.add(s);
        const hitEnv = await checkCandidate(s);
        if (hitEnv) return hitEnv;
      }

      // 3) 操作系统系统代理（Windows 注册表 / macOS scutil --proxy）
      const sysProxy = await Promise.resolve(readSystemProxy()).catch(() => '');
      const hitSys = await checkCandidate(sysProxy);
      if (hitSys) return hitSys;

      // 4) 并发探活常见本机代理软件默认端口（Clash 7890 / Clash Verge 7897 / v2rayN 10809/10808 等）
      const portsToProbe = COMMON_LOCAL_PROXY_PORTS.filter((p) => !deadLoopbackPorts.has(p));
      if (portsToProbe.length) {
        const results = await Promise.all(portsToProbe.map(async (p) => ((await probePort(p, 300)) ? p : 0)));
        const alivePort = results.find((p) => p > 0);
        if (alivePort) return `http://127.0.0.1:${alivePort}`;
      }

      // 5) 无任何可达本机代理端口：按直连/系统路由（完整兼容 TUN 虚拟网卡与海外直连）
      return '';
    };

    const p = run().then((resolved) => {
      if (probePort === probeLocalHttpProxy && readSystemProxy === readOsSystemProxyUrl && env === process.env) {
        proxyCache = { configured: configuredRaw, value: resolved, checkedAt: Date.now() };
      }
      return resolved;
    });
    if (useCache) {
      proxyProbeInFlight = p.finally(() => { proxyProbeInFlight = null; });
      return proxyProbeInFlight;
    }
    return p;
  }

  function popPrewarmedSocket(key) {
    const entry = prewarmedSockets.get(key);
    if (!entry) return null;
    prewarmedSockets.delete(key);
    clearTimeout(entry.timer);
    const sock = entry.sock;
    if (!sock || sock.destroyed || !sock.writable || (Date.now() - entry.at) > 35000) {
      try { sock?.destroy(); } catch { /* ignore */ }
      return null;
    }
    return sock;
  }

  function stashPrewarmedSocket(key, sock) {
    if (!sock || sock.destroyed || !sock.writable) return;
    const prev = prewarmedSockets.get(key);
    if (prev) {
      clearTimeout(prev.timer);
      try { prev.sock?.destroy(); } catch { /* ignore */ }
    }
    try { sock.unref?.(); } catch { /* ignore */ }
    const timer = setTimeout(() => {
      const cur = prewarmedSockets.get(key);
      if (cur && cur.sock === sock) {
        prewarmedSockets.delete(key);
        try { sock.destroy(); } catch { /* ignore */ }
      }
    }, 35000);
    timer.unref?.();
    sock.once('close', () => {
      const cur = prewarmedSockets.get(key);
      if (cur && cur.sock === sock) {
        clearTimeout(cur.timer);
        prewarmedSockets.delete(key);
      }
    });
    sock.once('error', () => {
      const cur = prewarmedSockets.get(key);
      if (cur && cur.sock === sock) {
        clearTimeout(cur.timer);
        prewarmedSockets.delete(key);
      }
    });
    prewarmedSockets.set(key, { sock, at: Date.now(), timer });
  }

  function getProxyTunnelAgent(u, proxyStr) {
    const key = `${proxyStr}|${u.origin}`;
    let agent = proxyAgents.get(key);
    if (agent) return agent;
    while (proxyAgents.size >= 24) {
      const oldestKey = proxyAgents.keys().next().value;
      const old = proxyAgents.get(oldestKey);
      proxyAgents.delete(oldestKey);
      try { old?.destroy(); } catch { /* ignore */ }
    }
    const isHttps = u.protocol === 'https:';
    agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 8, maxFreeSockets: 4 });
    agent.createConnection = (_opts, cb) => {
      const warm = popPrewarmedSocket(key);
      if (warm) return cb(null, warm);
      createProxySocket(u, proxyStr, 15000).then((tunnelSock) => {
        if (!isHttps) return cb(null, tunnelSock);
        const tlsSock = tls.connect({ socket: tunnelSock, servername: u.hostname });
        const onErr = (err) => {
          try { tunnelSock.destroy(); } catch { /* ignore */ }
          cb(err);
        };
        tlsSock.once('error', onErr);
        tlsSock.once('secureConnect', () => {
          tlsSock.removeListener('error', onErr);
          cb(null, tlsSock);
        });
      }).catch((err) => cb(err));
    };
    proxyAgents.set(key, agent);
    return agent;
  }

  function createProxySocketOnce(targetUrl, proxyUrl, timeoutMs) {
    return new Promise((resolve, reject) => {
      let pUrl;
      try { pUrl = new URL(proxyUrl); } catch (e) {
        e.__proxyLocalErr = true;
        return reject(e);
      }
      const tHost = targetUrl.hostname;
      const tPort = Number(targetUrl.port) || (targetUrl.protocol === 'https:' ? 443 : 80);
      const sock = net.connect(Number(pUrl.port) || 80, pUrl.hostname);
      // 代理隧道必须开 TCP keep-alive：Clash 切节点/重启会造成半开连接，
      // 没有 keep-alive 时只能靠上层 90 秒空闲看门狗发现，体感就是"卡住后断掉"。
      sock.setKeepAlive(true, 15000);
      let done = false;
      const fail = (err, localErr = false) => {
        clearTimeout(timer);
        if (!done) {
          done = true;
          if (localErr) err.__proxyLocalErr = true;
          try { sock.destroy(); } catch { /* ignore */ }
          reject(err);
        }
      };
      const timer = setTimeout(() => {
        const e = new Error('proxy connect timeout');
        e.name = 'TimeoutError';
        fail(e, false);
      }, Math.min(timeoutMs, 5000));
      sock.once('error', (err) => fail(err, err?.code === 'ECONNREFUSED' || err?.code === 'ENOTFOUND' || err?.code === 'EHOSTUNREACH'));
      sock.once('connect', () => {
        sock.write(`CONNECT ${tHost}:${tPort} HTTP/1.1\r\nHost: ${tHost}:${tPort}\r\nConnection: keep-alive\r\n\r\n`);
        let head = '';
        const onData = (chunk) => {
          head += chunk.toString('latin1');
          const idx = head.indexOf('\r\n\r\n');
          if (idx === -1) {
            if (head.length > 8192) fail(new Error('proxy response header too large'));
            return;
          }
          sock.removeListener('data', onData);
          const statusLine = head.slice(0, head.indexOf('\r\n'));
          const code = Number(statusLine.split(/\s+/)[1] || 0);
          if (code !== 200) return fail(new Error(`proxy CONNECT HTTP ${code || '?'}`));
          clearTimeout(timer);
          done = true;
          // Return plain tunneled TCP socket so https.request performs a single TLS handshake cleanly
          resolve(sock);
        };
        sock.on('data', onData);
      });
    });
  }

  // CONNECT 建立阶段对瞬时错误（代理抖动、切节点）做有限重试；
  // __proxyLocalErr（本机代理不可达）不重试，直接交给上层直连回退判断。
  async function createProxySocket(targetUrl, proxyUrl, timeoutMs) {
    const maxAttempts = 3;
    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await createProxySocketOnce(targetUrl, proxyUrl, timeoutMs);
      } catch (err) {
        lastErr = err;
        if (err?.__proxyLocalErr || err?.name === 'AbortError') throw err;
        const retryable = /timeout|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|ECONNREFUSED|hang up/i.test(String(err?.message || err?.code || ''));
        if (!retryable || attempt >= maxAttempts - 1) throw err;
        log('[proxy:connect-retry]', `attempt=${attempt + 1}`, String(err?.message || err).slice(0, 120));
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
    throw lastErr;
  }


  const DIRECT_DOMAINS = [
    '.bilibili.com', '.bilivideo.com', '.hdslb.com', '.biliapi.net', '.biliapi.com',
    '.baidu.com', '.bdimg.com', '.qq.com', '.weixin.qq.com', '.163.com', '.jd.com', '.taobao.com',
    '.cn', '.local', 'api.deepseek.com', 'api.kimi.com', 'api.moonshot.cn', 'open.bigmodel.cn', 'api.minimaxi.com',
    'dashscope.aliyuncs.com', '.volces.com',
  ];

  function shouldBypassProxy(hostname) {
    const h = String(hostname || '').toLowerCase();
    if (!h || isLoopbackHost(h)) return true;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true;
    if (settings.proxyScope === 'all') {
      return ['.bilibili.com', '.bilivideo.com', '.hdslb.com', '.local'].some((d) => h === d.replace(/^\./, '') || h.endsWith(d));
    }
    return DIRECT_DOMAINS.some((d) => {
      const clean = d.startsWith('.') ? d.slice(1) : d;
      return h === clean || h.endsWith('.' + clean);
    });
  }

  async function rawHttpOnce(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 10000, useProxy = false, proxyUrl = null, signal = null, timing = null, _retriedReused = false, _forceFreshSocket = false } = {}) {
    const u = new URL(urlStr);
    const resolvedProxy = proxyUrl != null ? parseProxyUrl(proxyUrl) : getCachedProxyFallback();
    const proxyStr = useProxy && resolvedProxy && !shouldBypassProxy(u.hostname) ? resolvedProxy : '';
    if (timing && !timing.httpStartPerf) timing.httpStartPerf = performance.now();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const e = new Error('Aborted'); e.name = 'AbortError';
        return reject(e);
      }
      const isHttps = u.protocol === 'https:';
      const lib = isHttps ? https : http;
      let settled = false;
      let activeReq = null;
      let activeSock = null;
      const deadlineTimer = setTimeout(() => {
        const e = new Error('Request timed out'); e.name = 'TimeoutError';
        if (activeReq) try { activeReq.destroy(e); } catch { /* ignore */ }
        if (activeSock) try { activeSock.destroy(e); } catch { /* ignore */ }
        finishErr(e);
      }, timeoutMs);
      let cleanupAbort = null;
      const finishErr = (err) => {
        clearTimeout(deadlineTimer);
        if (cleanupAbort) cleanupAbort();
        if (!settled) { settled = true; reject(err); }
      };

      const issue = (customSocket, usePooledAgent = false) => {
        activeSock = customSocket;
        const reqOpts = {
          protocol: (customSocket || proxyStr) ? 'http:' : u.protocol,
          hostname: u.hostname,
          port: u.port || (isHttps ? 443 : 80),
          path: u.pathname + u.search,
          method,
          headers,
          timeout: timeoutMs,
        };
        if (usePooledAgent && proxyStr) {
          reqOpts.agent = getProxyTunnelAgent(u, proxyStr);
        } else if (customSocket) {
          const sockAgent = new http.Agent({ keepAlive: false });
          sockAgent.createConnection = () => customSocket;
          reqOpts.agent = sockAgent;
        } else if (!_forceFreshSocket) {
          reqOpts.agent = isHttps ? directHttpsAgent : directHttpAgent;
        } else {
          reqOpts.agent = false;
        }
        const onAbort = () => {
          const e = new Error('Aborted'); e.name = 'AbortError';
          req.destroy(e);
          finishErr(e);
        };
        cleanupAbort = () => {
          if (signal) signal.removeEventListener('abort', onAbort);
        };
        const req = ((customSocket || proxyStr) ? http : lib).request(reqOpts, (res) => {
          if (timing && !timing.headersPerf) timing.headersPerf = performance.now();
          clearTimeout(deadlineTimer);
          res.once('end', cleanupAbort);
          res.once('close', cleanupAbort);
          if (settled) return;
          settled = true;
          resolve(res);
        });
        activeReq = req;
        // Keep the abort hook after response headers arrive: request close can precede the response stream ending.
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        req.on('timeout', () => {
          const e = new Error('Request timed out'); e.name = 'TimeoutError';
          req.destroy(e);
          finishErr(e);
        });
        req.on('error', (err) => {
          if (!settled && !_retriedReused && req.reusedSocket && !signal?.aborted) {
            clearTimeout(deadlineTimer);
            if (cleanupAbort) cleanupAbort();
            settled = true;
            rawHttpOnce(urlStr, {
              method, headers, body, timeoutMs, useProxy, proxyUrl, signal, timing,
              _retriedReused: true, _forceFreshSocket: true,
            }).then(resolve, reject);
            return;
          }
          finishErr(err);
        });
        if (body != null) req.write(body);
        req.end(() => {
          if (timing && !timing.reqSentPerf) timing.reqSentPerf = performance.now();
        });
      };

      if (proxyStr) {
        if (!_forceFreshSocket) {
          issue(null, true);
        } else {
          createProxySocket(u, proxyStr, timeoutMs).then((tunnelSock) => {
            if (signal?.aborted) {
              try { tunnelSock.destroy(); } catch { /* ignore */ }
              const e = new Error('Aborted'); e.name = 'AbortError';
              return finishErr(e);
            }
            if (!isHttps) return issue(tunnelSock, false);
            activeSock = tunnelSock;
            const tlsSock = tls.connect({ socket: tunnelSock, servername: u.hostname });
            activeSock = tlsSock;
            const tlsTimer = setTimeout(() => {
              try { tlsSock.destroy(); tunnelSock.destroy(); } catch { /* ignore */ }
              finishErr(new Error('TLS handshake timeout'));
            }, Math.max(3000, Math.min(timeoutMs || 15000, 15000)));
            tlsSock.once('secureConnect', () => {
              clearTimeout(tlsTimer);
              if (signal?.aborted) {
                try { tlsSock.destroy(); tunnelSock.destroy(); } catch { /* ignore */ }
                const e = new Error('Aborted'); e.name = 'AbortError';
                return finishErr(e);
              }
              issue(tlsSock, false);
            });
            tlsSock.once('error', (err) => {
              clearTimeout(tlsTimer);
              try { tlsSock.destroy(); tunnelSock.destroy(); } catch { /* ignore */ }
              finishErr(err);
            });
          }, finishErr);
        }
      } else if (!_forceFreshSocket) {
        const directKey = `direct|${u.origin}`;
        const warm = isHttps ? popPrewarmedSocket(directKey) : null;
        if (warm) issue(warm, false);
        else issue(null, false);
      } else {
        issue(null, false);
      }
    });
  }

  async function prewarmUpstream(urlStr) {
    let u;
    try { u = new URL(String(urlStr || '').trim()); } catch { return false; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const isHttps = u.protocol === 'https:';
    const activeProxy = shouldBypassProxy(u.hostname) ? '' : await resolveEffectiveProxyUrl();
    const proxyStr = activeProxy || '';
    const key = proxyStr ? `${proxyStr}|${u.origin}` : `direct|${u.origin}`;
    if (prewarmInFlight.has(key) || prewarmedSockets.has(key)) return true;
    if (proxyStr) {
      const ag = proxyAgents.get(key);
      if (ag && Object.keys(ag.freeSockets || {}).length > 0) return true;
    } else {
      const ag = isHttps ? directHttpsAgent : directHttpAgent;
      if (Object.keys(ag.freeSockets || {}).length > 0) return true;
    }
    if (!proxyStr && !isHttps) return false;
    prewarmInFlight.add(key);
    try {
      if (proxyStr) {
        const tunnelSock = await createProxySocketOnce(u, proxyStr, 5000);
        if (!isHttps) {
          stashPrewarmedSocket(key, tunnelSock);
          return true;
        }
        await new Promise((res, rej) => {
          const tlsSock = tls.connect({ socket: tunnelSock, servername: u.hostname });
          const t = setTimeout(() => { try { tlsSock.destroy(); tunnelSock.destroy(); } catch { /* ignore */ } rej(new Error('timeout')); }, 5000);
          tlsSock.once('secureConnect', () => {
            clearTimeout(t);
            stashPrewarmedSocket(key, tlsSock);
            res(true);
          });
          tlsSock.once('error', (err) => {
            clearTimeout(t);
            try { tunnelSock.destroy(); } catch { /* ignore */ }
            rej(err);
          });
        });
        return true;
      }
      await new Promise((res, rej) => {
        const port = Number(u.port || 443);
        const tlsSock = tls.connect({ host: u.hostname, port, servername: u.hostname });
        const t = setTimeout(() => { try { tlsSock.destroy(); } catch { /* ignore */ } rej(new Error('timeout')); }, 5000);
        tlsSock.once('secureConnect', () => {
          clearTimeout(t);
          stashPrewarmedSocket(key, tlsSock);
          res(true);
        });
        tlsSock.once('error', (err) => {
          clearTimeout(t);
          try { tlsSock.destroy(); } catch { /* ignore */ }
          rej(err);
        });
      });
      return true;
    } catch {
      return false;
    } finally {
      prewarmInFlight.delete(key);
    }
  }


  async function autoAdaptProxyPort() {
    const configured = parseProxyUrl(settings.proxy);
    const resolved = await resolveEffectiveProxyUrl({ forceRefresh: true });
    if (configured && resolved && resolved !== configured) {
      log(`[proxy] configured ${redactProxyUrl(configured)} unreachable; using active proxy ${redactProxyUrl(resolved)}`);
    } else if (configured && !resolved) {
      log(`[proxy] configured ${redactProxyUrl(configured)} unreachable and no local proxy port detected; using direct/system route (TUN compatible)`);
    } else if (!configured && resolved) {
      log(`[proxy] auto-detected active proxy ${redactProxyUrl(resolved)}`);
    }
    return resolved;
  }

  async function openUpstreamStream(urlStr, opts = {}) {
    const hostname = new URL(urlStr).hostname;
    if (shouldBypassProxy(hostname)) {
      return await rawHttpOnce(urlStr, { ...opts, useProxy: false });
    }
    const effectiveProxy = await resolveEffectiveProxyUrl();
    if (effectiveProxy) {
      try {
        return await rawHttpOnce(urlStr, { ...opts, useProxy: true, proxyUrl: effectiveProxy });
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        // 本机代理端口刚关闭或切换（例如改端口或切到 TUN 模式）：强制重探一次，有新活代理走新代理，无本地代理则直连
        if (err?.__proxyLocalErr) {
          const nextProxy = await resolveEffectiveProxyUrl({ forceRefresh: true });
          if (nextProxy && nextProxy !== effectiveProxy) {
            return await rawHttpOnce(urlStr, { ...opts, useProxy: true, proxyUrl: nextProxy });
          }
          if (!nextProxy) {
            return await rawHttpOnce(urlStr, { ...opts, useProxy: false });
          }
        }
        throw err;
      }
    }
    return await rawHttpOnce(urlStr, { ...opts, useProxy: false });
  }


  async function fetchProviderModels({ baseUrl, type = 'openai', apiKey = '', timeoutMs = 15000 }) {
    if (type === 'vertexai') {
      return { ok: false, kind: 'unsupportedType', status: 400, error: providerErrorText('unsupportedType') };
    }
    const targets = resolveProviderModelTargets(baseUrl, type);
    if (!targets.length) {
      return { ok: false, kind: 'notFound', status: 400, error: '请输入有效的 Base URL' };
    }
    let lastAuthErr = null;
    for (let i = 0; i < targets.length; i += 1) {
      const { url, authType } = targets[i];
      const headers = buildProviderHeaders(authType, apiKey, baseUrl, 'models');
      let res;
      let bodyText;
      try {
        res = await openUpstreamStream(url, { method: 'GET', headers, timeoutMs: Math.min(timeoutMs, 10000) });
        bodyText = await readStreamText(res, 2 * 1024 * 1024, Math.min(timeoutMs, 10000));
      } catch (err) {
        const kind = (err?.name === 'TimeoutError' || err?.name === 'AbortError' || /timeout/i.test(String(err?.message))) ? 'timeout' : 'network';
        return { ok: false, kind, status: 502, error: providerErrorText(kind, 502, err?.message) };
      }
      const status = res.statusCode || 500;
      if (status === 401 || status === 403) {
        lastAuthErr = { ok: false, kind: 'auth', status, error: providerErrorText('auth', status) };
        // 若后续还有不同鉴权方式的回退端点（如剥离 /anthropic 后用 Bearer 访问 /v1/models），继续尝试
        const hasOtherAuthLeft = targets.slice(i + 1).some((t) => t.authType !== authType);
        if (hasOtherAuthLeft) continue;
        return lastAuthErr;
      }
      if (status === 404 || status === 405) continue;
      if (status < 200 || status >= 300) {
        return { ok: false, kind: 'http', status, error: providerErrorText('http', status, bodyText) };
      }
      const models = parseProviderModels(bodyText);
      if (models === null) {
        return { ok: false, kind: 'parse', status: 502, error: providerErrorText('parse') };
      }
      return { ok: true, status: 200, url, models };
    }
    if (lastAuthErr) return lastAuthErr;
    return { ok: false, kind: 'notFound', status: 404, error: providerErrorText('notFound', 404) };
  }


  return {
    createProxySocketOnce,
    createProxySocket,
    shouldBypassProxy,
    resolveEffectiveProxyUrl,
    rawHttpOnce,
    autoAdaptProxyPort,
    openUpstreamStream,
    prewarmUpstream,
    fetchProviderModels,
  };
}
