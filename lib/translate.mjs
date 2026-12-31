import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listLocalLanUrls } from './keystore-settings.mjs';

function normalizeTranslateEngine(value) {
  return String(value || '').trim().toLowerCase() === 'argos' ? 'argos' : 'hunyuan';
}

function normalizeTranslateTarget(value) {
  const s = String(value || 'zh-CN').trim().toLowerCase().replace(/_/g, '-');
  if (s === 'zh' || s.startsWith('zh-')) return 'zh-CN';
  if (s === 'in' || s.startsWith('in-')) return 'id';
  const base = s.split('-')[0];
  if (['en', 'ja', 'ko', 'fr', 'es', 'hi', 'id', 'ar'].includes(s)) return s;
  if (['en', 'ja', 'ko', 'fr', 'es', 'hi', 'id', 'ar'].includes(base)) return base;
  return 'zh-CN';
}

function timingSafeTokenMatch(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa || !sb) return false;
  const ha = crypto.createHash('sha256').update(sa).digest();
  const hb = crypto.createHash('sha256').update(sb).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * 基于多设备共有的私有同步密钥与目标设备 ID 内存派生跨端翻译鉴权口令，
 * 无需在远端 Git 分支落盘任何明文 shareKey 即可完成双向零配置鉴权。
 */
export function deriveSyncTranslateShareKey(syncSecret, targetDeviceId = '') {
  const sec = String(syncSecret || '').trim();
  const dev = String(targetDeviceId || '').trim();
  if (!sec || !dev) return '';
  return `tr_sync_${crypto.createHmac('sha256', sec).update(`kimos-translate-peer:${dev}`).digest('hex').slice(0, 32)}`;
}

function normalizeRemoteTranslateUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(clean)) return '';
  try {
    const u = new URL(clean);
    const host = u.hostname.toLowerCase();
    if (host === '169.254.169.254' || host === 'metadata.google.internal') return '';
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}


export function createTranslateService({
  ROOT_DIR,
  settings,
  saveSettings = () => {},
  getSyncPeers = () => [],
  getLocalSyncAuth = () => null,
  onEndpointChanged = () => {},
  log,
}) {
  const TRANSLATE_PORT = Number(process.env.AGY_TRANSLATE_PORT || 7792);
  const HUNYUAN_PORT = Number(process.env.AGY_HUNYUAN_PORT || 7795);
  const GATEWAY_PORT = Number(process.env.AGY_ACP_PORT || 7791);
  const HUNYUAN_DIR = process.env.AGY_HUNYUAN_DIR || path.join(os.homedir(), '.agy-translation-lab');
  const HUNYUAN_BIN = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const defaultHunyuanExe = () => {
    if (process.env.AGY_HUNYUAN_EXE) return process.env.AGY_HUNYUAN_EXE;
    const bundled = path.join(HUNYUAN_DIR, 'runtime', 'llama', HUNYUAN_BIN);
    if (fs.existsSync(bundled)) return bundled;
    if (process.platform === 'darwin') {
      for (const fp of ['/opt/homebrew/bin/llama-server', '/usr/local/bin/llama-server']) {
        if (fs.existsSync(fp)) return fp;
      }
    }
    return bundled;
  };
  const HUNYUAN_EXE = defaultHunyuanExe();
  const HUNYUAN_MODEL = process.env.AGY_HUNYUAN_MODEL || path.join(HUNYUAN_DIR, 'models', 'Hunyuan-MT-7B.Q4_K_M.gguf');
  let translateProc = null;
  let hunyuanProc = null;
  let translateStarting = null;
  const translateFailedUntil = { hunyuan: 0, argos: 0 };
  let localRequestLoggedUntil = 0;
  const peerUrlFailedUntil = new Map();
  const preferredPeerUrl = new Map();

  function ensureShareKey() {
    let key = String(settings.translateShareKey || '').trim();
    if (!key) {
      key = `tr_${crypto.randomBytes(16).toString('hex')}`;
      settings.translateShareKey = key;
      try { saveSettings(); } catch (e) { log?.('[translate:save-settings]', e?.message || e); }
    }
    return key;
  }

  function recordObservedOrigin(rawOrigin) {
    const origin = normalizeRemoteTranslateUrl(rawOrigin);
    if (!origin) return false;
    try {
      const u = new URL(origin);
      const h = u.hostname.toLowerCase();
      if (h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]') return false;
    } catch { return false; }
    const lanSet = new Set(listLocalLanUrls(GATEWAY_PORT).map((x) => x.toLowerCase()));
    if (lanSet.has(origin.toLowerCase())) return false;
    const prev = Array.isArray(settings.observedPublicOrigins) ? settings.observedPublicOrigins : [];
    const next = [origin, ...prev.filter((x) => String(x || '').toLowerCase() !== origin.toLowerCase())].slice(0, 3);
    if (prev.length === next.length && prev.every((v, i) => v === next[i])) return false;
    settings.observedPublicOrigins = next;
    try { saveSettings(); } catch (e) { log?.('[translate:save-settings]', e?.message || e); }
    try { onEndpointChanged(origin); } catch (e) { log?.('[translate:origin-hook]', e?.message || e); }
    return true;
  }

  function getShareableEndpoints() {
    const out = [];
    const seen = new Set();
    const add = (raw) => {
      const norm = normalizeRemoteTranslateUrl(raw);
      if (!norm) return;
      const k = norm.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      out.push(norm);
    };
    for (const u of listLocalLanUrls(GATEWAY_PORT)) add(u);
    for (const u of (Array.isArray(settings.observedPublicOrigins) ? settings.observedPublicOrigins : [])) add(u);
    return out;
  }

  function extractShareTokenFromReq(req) {
    const direct = String(req?.headers?.['x-agy-translate-token'] || '').trim();
    if (direct) return direct;
    const auth = String(req?.headers?.authorization || '').trim();
    if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
    return '';
  }

  function verifyTranslateShareToken(req) {
    const provided = extractShareTokenFromReq(req);
    if (!provided) return false;
    const expected = String(settings.translateShareKey || '').trim();
    if (expected && timingSafeTokenMatch(provided, expected)) return true;
    const syncAuth = typeof getLocalSyncAuth === 'function' ? getLocalSyncAuth() : null;
    const derived = syncAuth
      ? deriveSyncTranslateShareKey(syncAuth.secret, syncAuth.deviceId)
      : '';
    return Boolean(derived && timingSafeTokenMatch(provided, derived));
  }

  function listCandidatePeers() {
    const raw = typeof getSyncPeers === 'function' ? getSyncPeers() : [];
    if (!Array.isArray(raw)) return [];
    const myKey = String(settings.translateShareKey || '').trim();
    return raw
      .filter((p) => (
        p
        && !p.isCurrent
        && p.translatePeer?.hunyuanInstalled
        && Array.isArray(p.translatePeer?.urls)
        && p.translatePeer.urls.length > 0
        && String(p.translatePeer?.shareKey || '').trim()
        && (!myKey || p.translatePeer.shareKey !== myKey)
      ))
      .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  }

  const peerUrlFailCounts = new Map();
  const peerUrlLoggedUntil = new Map();

  function markPeerUrlFailed(base, reason) {
    const fails = (peerUrlFailCounts.get(base) || 0) + 1;
    peerUrlFailCounts.set(base, fails);
    // 连续失败 3 次后退避 5 分钟，避免离线设备每段思考都触发一轮 45s 超时
    const cooldownMs = fails >= 3 ? 5 * 60 * 1000 : 20000;
    peerUrlFailedUntil.set(base, Date.now() + cooldownMs);
    const now = Date.now();
    if (now >= (peerUrlLoggedUntil.get(base) || 0)) {
      peerUrlLoggedUntil.set(base, now + Math.max(60000, cooldownMs));
      log('[translate:peer]', base, fails >= 3 ? `连续失败 ${fails} 次，冷却 5 分钟` : String(reason || 'unreachable'));
    }
  }

  async function remoteTranslateViaUrl(baseUrl, shareKey, text, timeoutMs = 45000, targetLang = 'zh-CN') {
    const base = normalizeRemoteTranslateUrl(baseUrl);
    if (!base) return null;
    const now = Date.now();
    if (now < (peerUrlFailedUntil.get(base) || 0)) return null;
    const to = normalizeTranslateTarget(targetLang);
    try {
      const r = await fetch(`${base}/api/translate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-agy-translate-hop': '1',
          'x-agy-translate-token': String(shareKey || '').trim(),
        },
        body: JSON.stringify({ text, to, engine: 'hunyuan' }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) {
        markPeerUrlFailed(base, `HTTP ${r.status}`);
        return null;
      }
      const data = await r.json();
      if (!data?.ok || typeof data.translated !== 'string') {
        markPeerUrlFailed(base, 'invalid response');
        return null;
      }
      peerUrlFailedUntil.delete(base);
      peerUrlFailCounts.delete(base);
      return {
        translated: data.translated,
        srcLang: data.srcLang || 'auto',
        targetLang: normalizeTranslateTarget(data.targetLang || to),
        engine: 'hunyuan-remote',
        remote: true,
        cached: Boolean(data.cached),
      };
    } catch (e) {
      markPeerUrlFailed(base, e?.message || e);
      return null;
    }
  }

  async function remoteTranslate(text, { timeoutMs = 45000, targetLang = 'zh-CN' } = {}) {
    const peers = listCandidatePeers();
    for (const peer of peers) {
      const peerId = String(peer.deviceId || peer.deviceName || 'peer');
      const shareKey = String(peer.translatePeer.shareKey || '').trim();
      const urls = [...peer.translatePeer.urls];
      const cachedBest = preferredPeerUrl.get(peerId);
      if (cachedBest && urls.includes(cachedBest)) {
        urls.splice(urls.indexOf(cachedBest), 1);
        urls.unshift(cachedBest);
      }
      for (const u of urls) {
        const res = await remoteTranslateViaUrl(u, shareKey, text, timeoutMs, targetLang);
        if (res) {
          preferredPeerUrl.set(peerId, u);
          return { ...res, peerName: peer.deviceName || peer.hostname || peerId };
        }
      }
    }
    return null;
  }

  function getShareStatusSummary() {
    const localInstalled = translationInstalled('hunyuan');
    const peers = listCandidatePeers().map((p) => ({
      deviceId: p.deviceId,
      deviceName: p.deviceName || p.hostname || p.deviceId,
      updatedAt: Number(p.updatedAt || 0) || 0,
    }));
    return {
      localHunyuanInstalled: localInstalled,
      peers,
    };
  }

  async function probeHttp(url, timeoutMs = 600) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return false;
      if (url.endsWith('/health')) {
        const j = await r.json();
        return Boolean(j && (j.ok || j.status === 'ok'));
      }
      return true;
    } catch { return false; }
  }

  async function probeTranslationHealth(engine, timeoutMs = 1200) {
    try {
      const r = await fetch(`http://127.0.0.1:${TRANSLATE_PORT}/health?engine=${engine}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return false;
      const data = await r.json();
      return Boolean(data?.ok && normalizeTranslateEngine(data.engine) === engine);
    } catch { return false; }
  }

  function translationInstalled(engine) {
    const script = path.join(ROOT_DIR, 'translate-server.py');
    if (!fs.existsSync(script)) return false;
    return engine === 'argos' || (fs.existsSync(HUNYUAN_EXE) && fs.existsSync(HUNYUAN_MODEL));
  }

  function spawnTranslationProcess(command, args, name, cwd) {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let lastNoisyLogAt = 0;
    const logChunk = (d) => {
      const txt = String(d || '').replace(/\s+/g, ' ').trim().slice(-240);
      if (!txt) return;
      if (name === 'hunyuan') {
        const important = /\b(?:listening|ready|exit|exception|oom|fatal|cuda error|vulkan error)\b|failed to load/i.test(txt);
        const now = Date.now();
        if (!important && now - lastNoisyLogAt < 30000) return;
        lastNoisyLogAt = now;
      }
      log(`[translate:${name}]`, txt);
    };
    child.stdout.on('data', logChunk);
    child.stderr.on('data', logChunk);
    return child;
  }

  async function ensureTranslateSidecar(requestedEngine) {
    const engine = normalizeTranslateEngine(requestedEngine || settings.translateEngine);
    if (!translationInstalled(engine)) return false;
    if (await probeTranslationHealth(engine, engine === 'argos' ? 3000 : 700)) return true;
    if (translateStarting) {
      await translateStarting;
      return ensureTranslateSidecar(requestedEngine);
    }
    if (Date.now() < translateFailedUntil[engine]) return false;
    translateStarting = (async () => {
      if (engine === 'hunyuan') {
        const modelRunning = await probeHttp(`http://127.0.0.1:${HUNYUAN_PORT}/health`, 600);
        if (!modelRunning && (!hunyuanProc || hunyuanProc.exitCode !== null)) {
          const rawDev = String(process.env.AGY_HUNYUAN_DEVICE || '').trim();
          const devArgs = [];
          if (process.platform === 'win32') {
            const dev = rawDev || 'Vulkan0';
            if (dev.toLowerCase() !== 'auto') devArgs.push('--device', dev);
          } else if (process.platform === 'darwin') {
            // macOS Apple Silicon 默认走原生 Metal 加速，忽略 Windows 的 Vulkan0 默认值
            if (rawDev && !/^(?:auto|vulkan\d*)$/i.test(rawDev)) devArgs.push('--device', rawDev);
          } else if (rawDev && rawDev.toLowerCase() !== 'auto') {
            devArgs.push('--device', rawDev);
          }
          hunyuanProc = spawnTranslationProcess(HUNYUAN_EXE, [
            '--model', HUNYUAN_MODEL, '--host', '127.0.0.1', '--port', String(HUNYUAN_PORT),
            ...devArgs, '--gpu-layers', '99',
            '--ctx-size', '8192', '--threads', '8', '--parallel', '2', '--jinja', '--cache-reuse', '256',
          ], 'hunyuan', path.dirname(HUNYUAN_EXE));
          hunyuanProc.on('exit', (code) => {
            log('[translate:hunyuan] exit', code);
            hunyuanProc = null;
          });
        }
      }
      if (!translateProc || translateProc.exitCode !== null) {
        const adapterScript = path.join(ROOT_DIR, 'translate-server.py');
        const pyBin = process.env.AGY_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
        translateProc = spawn(pyBin, [adapterScript], {
          cwd: ROOT_DIR, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
          env: {
            ...process.env,
            AGY_TRANSLATE_PORT: String(TRANSLATE_PORT),
            AGY_HUNYUAN_URL: String(process.env.AGY_HUNYUAN_URL || '').trim() || `http://127.0.0.1:${HUNYUAN_PORT}`,
          },
        });
        translateProc.stdout.on('data', (d) => log('[translate:adapter]', String(d).trim().slice(-400)));
        translateProc.stderr.on('data', (d) => log('[translate:adapter]', String(d).trim().slice(-400)));
        translateProc.on('exit', (code) => { log('[translate:adapter] exit', code); translateProc = null; });
      }
      const start = Date.now();
      const startupTimeout = engine === 'argos' ? 30000 : 90000;
      while (Date.now() - start < startupTimeout) {
        if (await probeTranslationHealth(engine, engine === 'argos' ? 3000 : 700)) {
          translateFailedUntil[engine] = 0;
          log(`[translate] ${engine === 'argos' ? 'Argos' : 'Hunyuan-MT-7B'} ready`, Date.now() - start, 'ms');
          return true;
        }
        if ((hunyuanProc && hunyuanProc.exitCode !== null) || (translateProc && translateProc.exitCode !== null)) break;
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      translateFailedUntil[engine] = Date.now() + 30000;
      return false;
    })();
    try { return await translateStarting; } finally { translateStarting = null; }
  }


  async function localTranslate(text, requestedEngine, opts = {}) {
    if (!opts.ignoreThinkingToggle && settings.translateThinking === false) return null;
    const targetLang = normalizeTranslateTarget(opts.targetLang || opts.to);
    const desired = normalizeTranslateEngine(requestedEngine || settings.translateEngine);
    const localHunyuanAvailable = translationInstalled('hunyuan');
    const canTryPeers = !opts.localOnly && desired === 'hunyuan';

    // 本机未安装混元且开启跨设备共享时，自动复用局域网内已开启共享的混元 HY；对方离线则回退本地 Argos（仅中文目标）
    if (canTryPeers && !localHunyuanAvailable) {
      const remoteRes = await remoteTranslate(text, { targetLang });
      if (remoteRes) return remoteRes;
      if (targetLang === 'zh-CN' && translationInstalled('argos')) {
        return localTranslate(text, 'argos', { ...opts, localOnly: true, targetLang });
      }
      return null;
    }

    const engine = desired;
    if (engine === 'argos' && targetLang !== 'zh-CN') return null;
    if (!await ensureTranslateSidecar(engine)) {
      if (canTryPeers) {
        const remoteRes = await remoteTranslate(text, { targetLang });
        if (remoteRes) return remoteRes;
      }
      return null;
    }
    const maxBusyRetries = Math.max(0, Number(opts.maxBusyRetries) || 0);
    const busyDelayMs = Math.max(300, Number(opts.busyRetryDelayMs) || 1200);
    const reqTimeoutMs = Math.max(3000, Number(opts.timeoutMs) || (engine === 'argos' ? 30000 : 245000));
    for (let attempt = 0; attempt <= maxBusyRetries; attempt += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${TRANSLATE_PORT}/translate`, {
          method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            text,
            engine,
            to: targetLang,
            ...(opts.priority === 'high' ? { priority: 'high' } : {}),
          }),
          signal: AbortSignal.timeout(reqTimeoutMs),
        });
        if (r.status === 429 && attempt < maxBusyRetries) {
          await new Promise((resolve) => setTimeout(resolve, busyDelayMs));
          continue;
        }
        if (!r.ok) return null;
        const data = await r.json();
        if (!data?.ok || typeof data.translated !== 'string') return null;
        return {
          translated: data.translated,
          srcLang: data.srcLang || 'auto',
          targetLang: normalizeTranslateTarget(data.targetLang || targetLang),
          engine: data.engine || engine,
          cached: Boolean(data.cached),
        };
      } catch (e) {
        const now = Date.now();
        if (now >= localRequestLoggedUntil) {
          localRequestLoggedUntil = now + 5 * 60 * 1000;
          log('[translate:request]', `${e?.message || e}（同类错误 5 分钟内只记一次）`);
        }
        return null;
      }
    }
    return null;
  }


  function getUnavailableReason(targetLang = 'zh-CN', requestedEngine = undefined) {
    const eng = normalizeTranslateEngine(requestedEngine || settings.translateEngine);
    const to = normalizeTranslateTarget(targetLang);
    if (eng === 'argos') {
      if (to !== 'zh-CN') return 'Argos 离线引擎仅支持译为中文，请切换为混元 HY 以支持多语种翻译';
      return '本机 Argos 离线翻译未就绪：请先安装 Python 与 argostranslate（含 en→zh 语言包），或配置混元 MT-7B';
    }
    const localHunyuan = translationInstalled('hunyuan');
    const hasPeers = listCandidatePeers().length > 0;
    if (!localHunyuan && !hasPeers) {
      return '本机尚未安装离线翻译模型：请将混元 MT-7B 放入 ~/.agy-translation-lab/，或安装 Python argostranslate 并切至 Argos，或开启 Gitee 同步共用局域网已装混元的主机';
    }
    if (!localHunyuan && hasPeers) {
      return '局域网混元翻译主机暂不可达且本机未安装离线模型，请检查主机在线状态或在设置中切换为 Argos';
    }
    return '离线翻译引擎启动失败（混元 HY），请检查本机 Python 环境或查看 logs/ 日志';
  }

  function getTranslateRuntimeState() {
    const configuredEngine = normalizeTranslateEngine(settings.translateEngine);
    return {
      configured_engine: configuredEngine,
      effective_engine: configuredEngine,
      argos_installed: translationInstalled('argos'),
    };
  }

  function stopTranslateSidecars() {
    try { if (translateProc && translateProc.exitCode === null) translateProc.kill(); } catch { /* ignore */ }
    try { if (hunyuanProc && hunyuanProc.exitCode === null) hunyuanProc.kill(); } catch { /* ignore */ }
  }

  return {
    normalizeTranslateEngine,
    probeTranslationHealth,
    translationInstalled,
    ensureTranslateSidecar,
    localTranslate,
    remoteTranslate,
    ensureShareKey,
    recordObservedOrigin,
    getShareableEndpoints,
    getShareStatusSummary,
    verifyTranslateShareToken,
    getUnavailableReason,
    getTranslateRuntimeState,
    stopTranslateSidecars,
  };
}
