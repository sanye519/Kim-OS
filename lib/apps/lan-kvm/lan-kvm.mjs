/**
 * 局域网无界键鼠与剪贴板共享服务（LAN KVM）。
 * 依托 Windows 内置 .NET 4.x csc.exe 按需将 tools/lan-kvm-agent.cs 编译为约 60KB 原生引擎，
 * 通过 stdin/stdout NDJSON 私有管道热更新配置、密钥、屏幕排列与实时状态。
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileCsharpAgentBinary, findCscCompiler, runCsharpAgentSelfTest } from '../../util.mjs';

const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateLanKvmKey() {
  const bytes = crypto.randomBytes(16);
  const chars = [];
  for (let i = 0; i < 16; i += 1) {
    chars.push(KEY_ALPHABET[bytes[i] % KEY_ALPHABET.length]);
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 16).join('')}`;
}

export function maskSecretKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••' + s.slice(-2);
  return s.slice(0, 4) + '-••••-••••-' + s.slice(-4);
}

function parseManualPeerTarget(raw, fallbackPort = 24800) {
  let host = '';
  let port = fallbackPort;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
    if (!trimmed) return null;
    const m = trimmed.match(/^([0-9a-zA-Z._-]+)(?::(\d{1,5}))?$/);
    if (!m) return null;
    host = m[1];
    if (m[2]) port = Number(m[2]);
  } else if (raw && typeof raw === 'object') {
    host = String(raw.host || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
    if (raw.port !== undefined && raw.port !== null && raw.port !== '') {
      port = Number(raw.port);
    }
  }
  if (!host || host.length > 128) return null;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) port = fallbackPort;
  return { host, port };
}

function normalizeTrustedPeers(list, fallbackPort = 24800) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const deviceId = String(item.deviceId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const pairKey = String(item.pairKey || '').trim().slice(0, 256);
    if (!deviceId || !pairKey || seen.has(deviceId)) continue;
    seen.add(deviceId);
    const deviceName = String(item.deviceName || deviceId).trim().slice(0, 48) || deviceId;
    const ip = String(item.ip || '').trim().slice(0, 128);
    const rawPort = Number(item.port);
    const port = Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : fallbackPort;
    const pairedAt = Number(item.pairedAt || 0) || 0;
    out.push({ deviceId, deviceName, ip, port, pairKey, pairedAt });
    if (out.length >= 32) break;
  }
  return out;
}

function normalizeManualPeers(list, fallbackPort = 24800) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const parsed = parseManualPeerTarget(item, fallbackPort);
    if (!parsed) continue;
    const key = `${parsed.host.toLowerCase()}:${parsed.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
    if (out.length >= 16) break;
  }
  return out;
}

export function normalizeLanKvmConfig(raw, existing = null) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const prev = (existing && typeof existing === 'object' && !Array.isArray(existing)) ? existing : {};

  let deviceId = String(src.deviceId || prev.deviceId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  if (!deviceId) {
    deviceId = 'pc_' + crypto.randomBytes(6).toString('hex');
  }

  const defaultName = (() => {
    try { return String(os.hostname() || 'Windows-PC').trim().slice(0, 48) || 'Windows-PC'; } catch { return 'Windows-PC'; }
  })();
  const deviceName = String(src.deviceName !== undefined ? src.deviceName : (prev.deviceName || defaultName)).trim().slice(0, 48) || defaultName;
  const secretKey = String(src.secretKey !== undefined ? src.secretKey : (prev.secretKey || '')).trim().slice(0, 128);

  const rawPort = Number(src.port !== undefined ? src.port : (prev.port ?? 24800));
  const port = Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 24800;

  const rawEdge = String(src.edgeMode !== undefined ? src.edgeMode : (prev.edgeMode || 'horizontal')).trim().toLowerCase();
  const edgeMode = rawEdge === 'vertical' ? 'vertical' : 'horizontal';

  const rawMaxMb = Number(src.maxFileMb !== undefined ? src.maxFileMb : (prev.maxFileMb ?? 50));
  const maxFileMb = Number.isFinite(rawMaxMb) ? Math.max(1, Math.min(200, Math.round(rawMaxMb))) : 50;

  const rawLayout = Array.isArray(src.layout) ? src.layout : (Array.isArray(prev.layout) ? prev.layout : []);
  const layout = [];
  const seenLayout = new Set();
  for (const id of rawLayout) {
    const clean = String(id || '').trim().slice(0, 64);
    if (clean && !seenLayout.has(clean)) {
      seenLayout.add(clean);
      layout.push(clean);
    }
  }
  const layoutUpdatedAt = Number(src.layoutUpdatedAt !== undefined ? src.layoutUpdatedAt : (prev.layoutUpdatedAt || 0)) || 0;

  return {
    enabled: Boolean(src.enabled !== undefined ? src.enabled : prev.enabled),
    deviceId,
    deviceName,
    secretKey,
    port,
    edgeMode,
    wrapAround: Boolean(src.wrapAround !== undefined ? src.wrapAround : prev.wrapAround),
    clipboardText: src.clipboardText !== undefined ? Boolean(src.clipboardText) : (prev.clipboardText !== false),
    clipboardImage: src.clipboardImage !== undefined ? Boolean(src.clipboardImage) : (prev.clipboardImage !== false),
    clipboardFiles: src.clipboardFiles !== undefined ? Boolean(src.clipboardFiles) : (prev.clipboardFiles !== false),
    maxFileMb,
    layout,
    layoutUpdatedAt,
    manualPeers: normalizeManualPeers(
      src.manualPeers !== undefined ? src.manualPeers : prev.manualPeers,
      port,
    ),
    recentPeers: normalizeManualPeers(
      src.recentPeers !== undefined ? src.recentPeers : prev.recentPeers,
      port,
    ).slice(0, 8),
    trustedPeers: normalizeTrustedPeers(
      src.trustedPeers !== undefined ? src.trustedPeers : prev.trustedPeers,
      port,
    ),
  };
}

const VIRTUAL_NIC_RE = /vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|tailscale|zerotier|wireguard|wintun|tap-|clash|mihomo|sing-box|openvpn|sangfor|anyconnect|fortinet|bluetooth|npcap|virtual|pseudo|teredo|isatap/i;

function isPrivateRfc1918Ipv4(addr) {
  const parts = String(addr || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

export function prioritizeLocalIpv4Addresses(nets) {
  const candidates = [];
  const seen = new Set();
  for (const [nicName, list] of Object.entries(nets || {})) {
    const isVirtual = VIRTUAL_NIC_RE.test(String(nicName || ''));
    for (const item of (list || [])) {
      if (!item || item.internal || item.family !== 'IPv4') continue;
      const addr = String(item.address || '').trim();
      if (!addr || addr.startsWith('169.254.') || seen.has(addr)) continue;
      seen.add(addr);
      const isPrivate = isPrivateRfc1918Ipv4(addr);
      const isBenchOrCgnat = addr.startsWith('198.18.') || addr.startsWith('198.19.') || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr);
      const score = (isPrivate ? 4 : 0) + (!isVirtual && !isBenchOrCgnat ? 2 : 0) + (!isVirtual ? 1 : 0);
      candidates.push({ addr, score });
    }
  }
  candidates.sort((a, b) => (b.score - a.score) || a.addr.localeCompare(b.addr));
  return candidates.map((c) => c.addr).slice(0, 8);
}

function listLocalIpv4Addresses() {
  try {
    return prioritizeLocalIpv4Addresses(os.networkInterfaces());
  } catch {
    return [];
  }
}

export function createLanKvmService({
  ROOT_DIR,
  DATA_DIR,
  settings,
  saveSettings,
  broadcastEvent = null,
  log = () => {},
} = {}) {
  const csSourcePath = path.join(ROOT_DIR, 'tools', 'lan-kvm-agent.cs');
  const agentExePath = path.join(DATA_DIR, 'lan-kvm-agent.exe');
  const agentHashPath = path.join(DATA_DIR, 'lan-kvm-agent.sha256');

  // Ensure settings.lanKvm is initialized with a stable deviceId
  settings.lanKvm = normalizeLanKvmConfig(settings.lanKvm, null);

  let child = null;
  let childReady = false;
  const readyWaiters = [];
  let stdoutBuf = '';
  let compilingPromise = null;
  let stopping = false;
  let restartTimer = null;
  let crashCount = 0;

  const runtime = {
    state: 'stopped', // 'stopped' | 'compiling' | 'starting' | 'running' | 'error'
    pid: 0,
    listeningPort: 0,
    screenW: 0,
    screenH: 0,
    activeTargetId: '',
    controlledById: '',
    peers: [],
    discoveredPeers: [],
    pendingRequests: [],
    pendingOutbound: null,
    effectiveLayout: [],
    lastError: '',
    lastClipboard: null,
    recentClipboards: [],
    binarySizeBytes: 0,
  };

  function getConfig() {
    settings.lanKvm = normalizeLanKvmConfig(settings.lanKvm, settings.lanKvm);
    return settings.lanKvm;
  }

  function refreshBinaryMeta() {
    try {
      runtime.binarySizeBytes = fs.existsSync(agentExePath) ? fs.statSync(agentExePath).size : 0;
    } catch {
      runtime.binarySizeBytes = 0;
    }
  }
  refreshBinaryMeta();

  async function ensureAgentBinary({ force = false } = {}) {
    if (!compilingPromise) {
      compilingPromise = compileCsharpAgentBinary({
        csSourcePath,
        agentExePath,
        agentHashPath,
        dataDir: DATA_DIR,
        target: 'exe',
        platformErrorMsg: '局域网键鼠共享原生引擎仅支持 Windows 10/11',
        missingSourceMsg: '缺少原生引擎源码 tools/lan-kvm-agent.cs',
        compileErrorPrefix: '原生引擎编译失败',
        writeErrorPrefix: '写入引擎文件失败',
        force,
        onCompiling: () => { runtime.state = 'compiling'; runtime.lastError = ''; },
        beforeReplaceExe: async () => { if (child) await stopAgentAndWait(); },
        onCompiled: ({ cached }) => {
          refreshBinaryMeta();
          if (!cached) log(`[lan-kvm] compiled native agent (${runtime.binarySizeBytes} bytes)`);
        },
        onError: (msg) => { runtime.state = 'error'; runtime.lastError = msg; },
      }).finally(() => { compilingPromise = null; });
    }
    return compilingPromise;
  }

  async function runSelfTest() {
    const exe = await ensureAgentBinary();
    return runCsharpAgentSelfTest(exe, '自检返回格式异常');
  }

  function sendCommand(obj) {
    if (!child || !child.stdin || child.stdin.destroyed) return false;
    try {
      child.stdin.write(JSON.stringify(obj) + '\n', 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  function pushConfigToAgent({ skipManualDial = false } = {}) {
    const cfg = getConfig();
    return sendCommand({
      type: 'config',
      deviceId: cfg.deviceId,
      deviceName: cfg.deviceName,
      secretKey: cfg.secretKey,
      port: cfg.port,
      edgeMode: cfg.edgeMode,
      wrapAround: cfg.wrapAround,
      clipboardText: cfg.clipboardText,
      clipboardImage: cfg.clipboardImage,
      clipboardFiles: cfg.clipboardFiles,
      maxFileMb: cfg.maxFileMb,
      layout: cfg.layout,
      layoutUpdatedAt: cfg.layoutUpdatedAt,
      manualPeers: cfg.manualPeers,
      recentPeers: cfg.recentPeers,
      trustedPeers: cfg.trustedPeers,
      skipManualDial,
    });
  }

  function handleAgentMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      childReady = true;
      crashCount = 0;
      runtime.state = 'running';
      runtime.pid = Number(msg.pid || child?.pid || 0);
      runtime.screenW = Number(msg.screenW || 0);
      runtime.screenH = Number(msg.screenH || 0);
      pushConfigToAgent();
      const waiters = readyWaiters.splice(0);
      for (const fn of waiters) { try { fn(); } catch { /* ignore */ } }
      return;
    }
    if (msg.type === 'status') {
      runtime.listeningPort = Number(msg.listeningPort || 0);
      runtime.screenW = Number(msg.screenW || runtime.screenW || 0);
      runtime.screenH = Number(msg.screenH || runtime.screenH || 0);
      runtime.activeTargetId = String(msg.activeTargetId || '');
      runtime.controlledById = String(msg.controlledById || '');
      runtime.peers = Array.isArray(msg.peers) ? msg.peers : [];
      runtime.discoveredPeers = Array.isArray(msg.discoveredPeers) ? msg.discoveredPeers : [];
      runtime.pendingRequests = Array.isArray(msg.pendingRequests) ? msg.pendingRequests : [];
      runtime.pendingOutbound = msg.pendingOutbound && typeof msg.pendingOutbound === 'object' ? msg.pendingOutbound : null;
      runtime.effectiveLayout = Array.isArray(msg.layout) ? msg.layout : [];
      if (msg.lastError !== undefined) runtime.lastError = String(msg.lastError || '');
      else if (runtime.listeningPort > 0) runtime.lastError = '';
      if (runtime.peers.length > 0) {
        const cfg = getConfig();
        let dirty = false;
        const fresh = runtime.peers
          .map((p) => ({ host: String(p?.ip || '').trim(), port: cfg.port }))
          .filter((p) => p.host && isPrivateRfc1918Ipv4(p.host));
        if (fresh.length > 0) {
          const merged = normalizeManualPeers([...fresh, ...(cfg.recentPeers || [])], cfg.port).slice(0, 8);
          const prevKey = (cfg.recentPeers || []).map((x) => `${x.host}:${x.port}`).join(',');
          const nextKey = merged.map((x) => `${x.host}:${x.port}`).join(',');
          if (prevKey !== nextKey) {
            cfg.recentPeers = merged;
            dirty = true;
          }
        }
        // Keep trusted peer IP/name up to date when they reconnect from a new DHCP IP
        for (const p of runtime.peers) {
          const tp = (cfg.trustedPeers || []).find((t) => t.deviceId === p.deviceId);
          if (tp) {
            if (p.ip && tp.ip !== p.ip) { tp.ip = String(p.ip); dirty = true; }
            if (p.deviceName && tp.deviceName !== p.deviceName) { tp.deviceName = String(p.deviceName); dirty = true; }
          }
        }
        if (dirty) {
          try { saveSettings?.(); } catch (e) { log('[lan-kvm:save-settings]', e?.message || e); }
        }
      }
      return;
    }
    if (msg.type === 'pairRequest') {
      const req = {
        requestId: String(msg.requestId || ''),
        deviceId: String(msg.deviceId || ''),
        deviceName: String(msg.deviceName || msg.ip || '局域网电脑'),
        ip: String(msg.ip || ''),
        port: Number(msg.port || getConfig().port),
        screenW: Number(msg.screenW || 0),
        screenH: Number(msg.screenH || 0),
        createdAt: Number(msg.createdAt || Date.now()),
      };
      if (req.requestId) {
        runtime.pendingRequests = [
          ...runtime.pendingRequests.filter((r) => r.requestId !== req.requestId),
          req,
        ];
        try { broadcastEvent?.({ t: 'lan_kvm_pair_request', action: 'open', ...req }); } catch { /* ignore */ }
      }
      return;
    }
    if (msg.type === 'pairRequestClosed') {
      const reqId = String(msg.requestId || '');
      if (reqId) {
        runtime.pendingRequests = runtime.pendingRequests.filter((r) => r.requestId !== reqId);
        try { broadcastEvent?.({ t: 'lan_kvm_pair_request', action: 'close', requestId: reqId }); } catch { /* ignore */ }
      }
      return;
    }
    if (msg.type === 'trustedPeerAdded') {
      const cfg = getConfig();
      const entry = {
        deviceId: String(msg.deviceId || '').trim(),
        deviceName: String(msg.deviceName || msg.deviceId || '').trim(),
        ip: String(msg.ip || '').trim(),
        port: Number(msg.port || cfg.port),
        pairKey: String(msg.pairKey || '').trim(),
        pairedAt: Number(msg.pairedAt || Date.now()),
      };
      if (entry.deviceId && entry.pairKey) {
        const nextTrusted = normalizeTrustedPeers(
          [entry, ...(cfg.trustedPeers || []).filter((t) => t.deviceId !== entry.deviceId)],
          cfg.port,
        );
        cfg.trustedPeers = nextTrusted;
        try { saveSettings?.(); } catch (e) { log('[lan-kvm:save-settings]', e?.message || e); }
      }
      return;
    }
    if (msg.type === 'layoutSync') {
      const cfg = getConfig();
      const incomingUpd = Number(msg.layoutUpdatedAt || 0);
      if (Array.isArray(msg.layout) && msg.layout.length && incomingUpd > (cfg.layoutUpdatedAt || 0)) {
        cfg.layout = msg.layout.map((x) => String(x || '').trim()).filter(Boolean);
        if (msg.edgeMode === 'horizontal' || msg.edgeMode === 'vertical') cfg.edgeMode = msg.edgeMode;
        if (typeof msg.wrapAround === 'boolean') cfg.wrapAround = msg.wrapAround;
        cfg.layoutUpdatedAt = incomingUpd;
        try { saveSettings?.(); } catch (e) { log('[lan-kvm:save-settings]', e?.message || e); }
      }
      return;
    }
    if (msg.type === 'clipboard') {
      const entry = {
        direction: String(msg.direction || ''),
        kind: String(msg.kind || ''),
        bytes: Number(msg.bytes || 0),
        summary: String(msg.summary || ''),
        peerName: String(msg.peerName || ''),
        ts: Number(msg.ts || Date.now()),
      };
      runtime.lastClipboard = entry;
      runtime.recentClipboards.unshift(entry);
      if (runtime.recentClipboards.length > 8) runtime.recentClipboards.length = 8;
      return;
    }
    if (msg.type === 'error') {
      runtime.lastError = String(msg.message || '引擎运行异常');
      log('[lan-kvm] agent error:', runtime.lastError);
    }
  }

  function clearRestartTimer() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function stopAgent() {
    stopping = true;
    clearRestartTimer();
    const proc = child;
    child = null;
    childReady = false;
    stdoutBuf = '';
    if (proc) {
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.write('{"type":"quit"}\n', 'utf8');
          proc.stdin.end();
        }
      } catch { /* ignore */ }
      setTimeout(() => {
        try {
          if (!proc.killed) proc.kill();
        } catch { /* ignore */ }
      }, 250).unref?.();
    }
    runtime.state = 'stopped';
    runtime.pid = 0;
    runtime.listeningPort = 0;
    runtime.activeTargetId = '';
    runtime.controlledById = '';
    runtime.peers = [];
    runtime.discoveredPeers = [];
    runtime.pendingRequests = [];
    runtime.pendingOutbound = null;
  }

  function stopAgentAndWait(timeoutMs = 1500) {
    const proc = child;
    if (!proc || proc.exitCode !== null) {
      stopAgent();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      proc.once('exit', done);
      stopAgent();
    });
  }

  async function startAgent() {
    const cfg = getConfig();
    if (!cfg.enabled) {
      stopAgent();
      return getStatus();
    }

    if (child && !child.killed) {
      if (childReady) pushConfigToAgent();
      return getStatus();
    }

    stopping = false;
    clearRestartTimer();
    const exe = await ensureAgentBinary();

    runtime.state = 'starting';
    runtime.lastError = '';
    stdoutBuf = '';

    const proc = spawn(exe, [], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child = proc;
    childReady = false;
    runtime.pid = proc.pid || 0;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          handleAgentMessage(JSON.parse(line));
        } catch { /* ignore partial/non-json */ }
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      const txt = String(chunk || '').trim();
      if (txt) {
        runtime.lastError = txt.slice(0, 300);
        log('[lan-kvm] stderr:', runtime.lastError);
      }
    });

    proc.on('exit', (code, signal) => {
      if (child === proc) {
        child = null;
        childReady = false;
        runtime.pid = 0;
        runtime.listeningPort = 0;
        runtime.activeTargetId = '';
        runtime.controlledById = '';
        runtime.peers = [];
        if (stopping || !getConfig().enabled) {
          runtime.state = 'stopped';
        } else {
          runtime.state = 'error';
          runtime.lastError = runtime.lastError || `原生引擎意外退出 (${signal || code})`;
          if (crashCount < 3) {
            crashCount += 1;
            const delay = crashCount * 1500;
            clearRestartTimer();
            restartTimer = setTimeout(() => {
              if (getConfig().enabled) {
                startAgent().catch(() => {});
              }
            }, delay);
            restartTimer.unref?.();
          }
        }
      }
    });

    // 事件式等待首次 ready 握手（进程退出或 2 秒超时立即结束，零 40ms 轮询）
    if (!childReady && child === proc) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          const idx = readyWaiters.indexOf(finish);
          if (idx >= 0) readyWaiters.splice(idx, 1);
          proc.removeListener('exit', finish);
          resolve();
        };
        readyWaiters.push(finish);
        proc.once('exit', finish);
        const timer = setTimeout(finish, 2000);
        timer.unref?.();
      });
    }

    return getStatus();
  }

  async function updateConfig(patch = {}) {
    const prev = getConfig();
    const next = normalizeLanKvmConfig(
      {
        ...prev,
        ...patch,
        secretKey: patch.secretKey !== undefined ? patch.secretKey : prev.secretKey,
      },
      prev,
    );
    settings.lanKvm = next;
    try { saveSettings?.(); } catch (e) { log('[lan-kvm:save-settings]', e?.message || e); }

    if (next.enabled) {
      if (child && childReady) {
        pushConfigToAgent();
      } else {
        await startAgent();
      }
    } else {
      stopAgent();
    }
    return getStatus();
  }

  async function regenerateKey() {
    const newKey = generateLanKvmKey();
    return updateConfig({ secretKey: newKey });
  }

  function updateLayout({ layout, edgeMode, wrapAround } = {}) {
    const cfg = getConfig();
    const nextLayout = Array.isArray(layout)
      ? layout.map((x) => String(x || '').trim()).filter(Boolean)
      : cfg.layout;
    const nextEdge = edgeMode === 'vertical' ? 'vertical' : (edgeMode === 'horizontal' ? 'horizontal' : cfg.edgeMode);
    const nextWrap = typeof wrapAround === 'boolean' ? wrapAround : cfg.wrapAround;
    const now = Date.now();
    cfg.layout = nextLayout;
    cfg.edgeMode = nextEdge;
    cfg.wrapAround = nextWrap;
    cfg.layoutUpdatedAt = now;
    try { saveSettings?.(); } catch (e) { log('[lan-kvm:save-settings]', e?.message || e); }

    if (child && childReady) {
      sendCommand({
        type: 'layout',
        layout: cfg.layout,
        edgeMode: cfg.edgeMode,
        wrapAround: cfg.wrapAround,
        layoutUpdatedAt: cfg.layoutUpdatedAt,
      });
    }
    return getStatus();
  }

  function scanPeers() {
    const cfg = getConfig();
    if (cfg.enabled && child && childReady) {
      sendCommand({ type: 'scan' });
    }
    return getStatus();
  }

  async function requestPair({ host, port, deviceId = '', deviceName = '' } = {}) {
    const cfg = getConfig();
    const parsed = parseManualPeerTarget(
      port !== undefined && port !== null && port !== '' ? { host, port } : String(host || ''),
      cfg.port,
    );
    if (!parsed) throw new Error('请输入有效的局域网 IP 地址');
    runtime.lastError = '';
    if (cfg.enabled && child && childReady) {
      sendCommand({
        type: 'pair',
        host: parsed.host,
        port: parsed.port,
        deviceId: String(deviceId || '').trim(),
        deviceName: String(deviceName || '').trim(),
      });
    }
    return getStatus();
  }

  function respondPair(requestId, accept) {
    const cleanId = String(requestId || '').trim();
    if (!cleanId) throw new Error('缺少配对请求 ID');
    if (child && childReady) {
      sendCommand({ type: 'pairRespond', requestId: cleanId, accept: Boolean(accept) });
    }
    runtime.pendingRequests = runtime.pendingRequests.filter((r) => r.requestId !== cleanId);
    try { broadcastEvent?.({ t: 'lan_kvm_pair_request', action: 'close', requestId: cleanId }); } catch { /* ignore */ }
    return getStatus();
  }

  function unpairPeer(deviceId) {
    const cleanId = String(deviceId || '').trim();
    if (!cleanId) throw new Error('缺少设备 ID');
    const cfg = getConfig();
    cfg.trustedPeers = (cfg.trustedPeers || []).filter((t) => t.deviceId !== cleanId);
    cfg.layout = (cfg.layout || []).filter((id) => id !== cleanId);
    try { saveSettings?.(); } catch (e) { log('[lan-kvm:save-settings]', e?.message || e); }
    if (child && childReady) {
      sendCommand({ type: 'unpair', deviceId: cleanId });
    }
    return getStatus();
  }

  async function connectManualPeer(host, port) {
    return requestPair({ host, port });
  }

  function removeManualPeer(host, port) {
    const cleanHost = String(host || '').trim().toLowerCase();
    const cfg = getConfig();
    cfg.manualPeers = (cfg.manualPeers || []).filter((p) => !(
      String(p.host || '').toLowerCase() === cleanHost
      && (!port || Number(p.port) === Number(port))
    ));
    try { saveSettings?.(); } catch (e) { log('[lan-kvm:save-settings]', e?.message || e); }
    if (child && childReady) pushConfigToAgent();
    return getStatus();
  }

  function releaseControl() {
    if (child && childReady) {
      sendCommand({ type: 'release' });
    }
    runtime.activeTargetId = '';
    return getStatus();
  }

  function getStatus({ revealKey = false } = {}) {
    const cfg = getConfig();
    const cscPath = findCscCompiler();
    const effectiveLayout = runtime.effectiveLayout.length
      ? runtime.effectiveLayout
      : [cfg.deviceId, ...runtime.peers.map((p) => p.deviceId)].filter((v, i, a) => v && a.indexOf(v) === i);

    return {
      ok: true,
      supported: process.platform === 'win32' && Boolean(cscPath),
      platform: process.platform,
      compilerReady: Boolean(cscPath),
      binarySizeBytes: runtime.binarySizeBytes,
      state: runtime.state,
      running: runtime.state === 'running' && Boolean(child),
      pid: runtime.pid,
      listeningPort: runtime.listeningPort,
      localIps: listLocalIpv4Addresses(),
      screenW: runtime.screenW,
      screenH: runtime.screenH,
      activeTargetId: runtime.activeTargetId,
      controlledById: runtime.controlledById,
      peers: runtime.peers,
      discoveredPeers: runtime.discoveredPeers,
      trustedPeers: (cfg.trustedPeers || []).map((t) => ({
        deviceId: t.deviceId,
        deviceName: t.deviceName,
        ip: t.ip,
        port: t.port,
        pairedAt: t.pairedAt,
      })),
      pendingRequests: runtime.pendingRequests,
      pendingOutbound: runtime.pendingOutbound,
      effectiveLayout,
      lastError: runtime.lastError,
      lastClipboard: runtime.lastClipboard,
      recentClipboards: runtime.recentClipboards,
      config: {
        enabled: cfg.enabled,
        deviceId: cfg.deviceId,
        deviceName: cfg.deviceName,
        secretKeySet: Boolean(cfg.secretKey),
        secretKeyMasked: maskSecretKey(cfg.secretKey),
        ...(revealKey ? { secretKey: cfg.secretKey } : {}),
        port: cfg.port,
        edgeMode: cfg.edgeMode,
        wrapAround: cfg.wrapAround,
        clipboardText: cfg.clipboardText,
        clipboardImage: cfg.clipboardImage,
        clipboardFiles: cfg.clipboardFiles,
        maxFileMb: cfg.maxFileMb,
        layout: cfg.layout,
        layoutUpdatedAt: cfg.layoutUpdatedAt,
        manualPeers: cfg.manualPeers,
      },
    };
  }

  async function boot() {
    const cfg = getConfig();
    if (cfg.enabled && process.platform === 'win32') {
      try {
        await startAgent();
      } catch (e) {
        log('[lan-kvm] boot start failed:', e?.message || e);
      }
    }
  }

  return {
    getConfig,
    getStatus,
    ensureAgentBinary,
    runSelfTest,
    startAgent,
    stopAgent,
    updateConfig,
    regenerateKey,
    updateLayout,
    scanPeers,
    requestPair,
    respondPair,
    unpairPeer,
    connectManualPeer,
    removeManualPeer,
    releaseControl,
    boot,
    dispose: stopAgent,
  };
}
