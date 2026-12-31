#!/usr/bin/env node
/**
 * UI 改前 / 改后自动截图与并排对比拼图工具（零第三方依赖，复用本机 Chrome / Edge 无头渲染）。
 *
 * 用法：
 *   node tools/ui-visual-diff.mjs before --url http://127.0.0.1:7791 --session <id> [--target web/src/islands/ideas.jsx] [--scenario ideas] [--selector "#ideasPopover"] [--mobile] [--force]
 *   node tools/ui-visual-diff.mjs after  [--url http://127.0.0.1:7791] --session <id> [--scenario selection] [--selector ".quote-float-bar"] [--mobile]
 *   node tools/ui-visual-diff.mjs status --session <id>
 *
 * 特性：
 * - 自动绑定当前会话（--session 为对话 ID 时直接打开该会话；未指定时回退到最近活跃会话），不再只拍空白新会话页。
 * - 按改动文件自动推断交互场景（收藏夹、划词工具条、设置页、侧边栏、右侧面板），并只截取目标元素局部高清图。
 * - 内置画布像素差异检测：改前与改后差异 < 0.15% 时返回 identical=true 与 warning，避免把无差异整屏图误发给用户。
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cdpRawConnect, findChromiumExe, httpRequestJson } from '../lib/apps/bridges/cdp-browser.mjs';

const ROOT_DIR = path.resolve(import.meta.dirname || '.', '..');
const DIFF_ROOT_DIR = path.join(os.tmpdir(), 'agy-ui-visual-diff');
const BEFORE_FRESH_MS = 20 * 60 * 1000;
const CLEANUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_PROFILE_MAX_AGE_MS = 60 * 60 * 1000;
const IDENTICAL_DIFF_THRESHOLD = 0.0015;

function findBrowserBinary() {
  const win = findChromiumExe();
  if (win) return win;
  const extra = process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ]
    : [
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/microsoft-edge',
      ];
  return extra.find((p) => p && fs.existsSync(p)) || '';
}

function sanitizeSessionKey(raw) {
  const s = String(raw || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  return s || 'default';
}

function loadInternalToken() {
  try {
    const envTok = String(process.env.AGY_INTERNAL_TOKEN || '').trim();
    if (envTok) return envTok;
    const dataDir = process.env.AGY_ACP_DATA_DIR
      ? path.resolve(process.env.AGY_ACP_DATA_DIR)
      : path.join(ROOT_DIR, 'data');
    return fs.readFileSync(path.join(dataDir, '.internal-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

/** 从 /api/sessions 中挑选要还原的会话：优先指定 ID，否则选最近活跃且已有对话内容的会话。 */
export function pickTargetSession(sessions, preferredId = '') {
  const list = (Array.isArray(sessions) ? sessions : []).filter((s) => s && s.id && !s.archived);
  const want = String(preferredId || '').trim();
  if (want && want !== 'default') {
    const hit = list.find((s) => String(s.id) === want);
    return hit ? { id: String(hit.id), title: String(hit.title || ''), verified: true } : { id: want, title: '', verified: false };
  }
  const scored = list
    .map((s) => ({
      id: String(s.id),
      title: String(s.title || ''),
      score: (s.busy ? 1e15 : 0) + (Number(s.turns || 0) > 0 || Number(s.eventCount || 0) > 0 ? 1e12 : 0) + Number(s.updatedAt || s.lastUsedAt || s.ts || 0),
    }))
    .sort((a, b) => b.score - a.score);
  return scored[0] ? { id: scored[0].id, title: scored[0].title, verified: true } : { id: '', title: '', verified: false };
}

export async function resolveTargetSession(urlStr, preferredId = '') {
  const want = String(preferredId || '').trim();
  let base = '';
  try { base = new URL(urlStr).origin; } catch { return { id: want === 'default' ? '' : want, title: '', verified: false }; }
  const tok = loadInternalToken();
  try {
    const resp = await fetch(`${base}/api/sessions`, {
      headers: tok ? { 'x-agy-internal-token': tok } : {},
      signal: AbortSignal.timeout(1400),
    });
    const list = await resp.json();
    const rows = Array.isArray(list?.data) ? list.data : (Array.isArray(list) ? list : []);
    return pickTargetSession(rows, want);
  } catch {
    return { id: want && want !== 'default' ? want : '', title: '', verified: false };
  }
}

/** 按改动的前端文件推断交互场景与局部截图选择器；显式 --scenario / --selector 优先。 */
export function inferUiDiffScenario(targetPath = '', { scenario = '', selector = '', tab = '' } = {}) {
  const norm = String(targetPath || '').replace(/\\/g, '/').toLowerCase();
  let inferred = { scenario: 'chat', selector: '', tab: '', label: '对话主界面' };
  if (/dsh-ideas\.js|42-ideas-capsules\.css|(^|[/_-])ideas([/_.-]|$)/i.test(norm)) {
    inferred = { scenario: 'ideas', selector: '#ideasPopover', tab: '', label: '收藏夹浮层' };
  } else if (/model-pickers\.jsx|dsh-icons\.js|dsh-model-pickers\.js/i.test(norm)) {
    inferred = { scenario: 'models', selector: '.model-modal-dlg', tab: '', label: '模型切换弹窗' };
  } else if (/dsh-search-quote\.js|islands\/search-quote\/|80-auth-video\.css|quote-float|selection|sel-float/i.test(norm)) {
    inferred = { scenario: 'selection', selector: '.quote-float-bar', tab: '', label: '划词工具条' };
  } else if (/settings\/tab-(?:extensions|lan-kvm|screenshot)\.(?:jsx|js)/i.test(norm)) {
    inferred = { scenario: 'settings', selector: '#settings', tab: 'plugins', label: '插件选配' };
  } else if (/settings\/tab-providers\.(?:jsx|js)/i.test(norm)) {
    inferred = { scenario: 'settings', selector: '#settings', tab: 'providers', label: '模型供应商' };
  } else if (/islands\/settings\/|public\/settings\/|dsh-settings\.js|50-settings-dark\.css/i.test(norm)) {
    inferred = { scenario: 'settings', selector: '#settings', tab: 'general', label: '设置弹窗' };
  } else if (/features\/sidebar\.jsx|sidebar-dialogs|dsh-sidebar|10-layout-sidebar\.css/i.test(norm)) {
    inferred = { scenario: 'sidebar', selector: '#sidebar', tab: '', label: '会话侧边栏' };
  } else if (/dsh-right-panel\.js|islands\/right-panel\/|20-right-panel\.css|kanban/i.test(norm)) {
    inferred = { scenario: 'right-panel', selector: '#rightPanel', tab: '', label: '右侧面板' };
  } else if (/engine\/page-menu\.js|dsh-page-menu\.js/i.test(norm)) {
    inferred = { scenario: 'page-menu', selector: '.page-ctx-menu', tab: '', label: '主界面右键菜单' };
  } else if (/dsh-office\.js|islands\/office\.jsx|86-office-suite\.css/i.test(norm)) {
    inferred = { scenario: 'office', selector: '#officeSuiteModal .office-shell', tab: '', label: 'Office 文档编辑弹窗' };
  } else if (/dsh-file-picker\.js|islands\/file-picker\.jsx|44-demo-filepicker\.css/i.test(norm)) {
    inferred = { scenario: 'file-picker', selector: '.fp-dialog', tab: '', label: '文件选择弹窗' };
  } else if (/dsh-token-dashboard\.js|token-dashboard/i.test(norm)) {
    inferred = { scenario: 'settings', selector: '[data-search-id="sec:每日 Token 用量"]', tab: 'account', label: '每日 Token 用量' };
  } else if (/dsh-quota\.js|islands\/quota\/|dsh-account-quota\.js|60-quota-telemetry\.css/i.test(norm)) {
    inferred = { scenario: 'usage', selector: '#usagePopover', tab: '', label: '额度与用量面板' };
  } else if (/composer-menu\.jsx|dsh-composer-menu\.js|dsh-composer\.js/i.test(norm)) {
    inferred = { scenario: 'composer-menu', selector: '.composer-ctx-menu', tab: '', label: '输入框右键菜单' };
  } else if (/30-chat-composer\.css|35-composer-widgets\.css|composer-bars/i.test(norm)) {
    inferred = { scenario: 'chat', selector: '', tab: '', label: '对话主界面' };
  }
  const finalScenario = String(scenario || '').trim() || inferred.scenario;
  const labels = {
    chat: '对话主界面', ideas: '收藏夹浮层', 'ideas-history': '收藏夹历史页', models: '模型切换弹窗', selection: '划词工具条', settings: '设置弹窗', sidebar: '会话侧边栏', 'right-panel': '右侧面板', 'composer-menu': '输入框右键菜单', 'page-menu': '主界面右键菜单', office: 'Office 文档编辑弹窗', 'file-picker': '文件选择弹窗', usage: '额度与用量面板', custom: '自定义区域',
  };
  return {
    scenario: finalScenario,
    selector: String(selector || '').trim() || (finalScenario === inferred.scenario ? inferred.selector : ''),
    tab: String(tab || '').trim() || inferred.tab,
    label: labels[finalScenario] || finalScenario,
  };
}

export function resolveUiDiffViewport({ mobile = false, width = 0, height = 0 } = {}) {
  if (mobile) {
    return {
      width: Number(width) >= 320 ? Number(width) : 390,
      height: Number(height) >= 480 ? Number(height) : 844,
      mobile: true,
      deviceScaleFactor: 2,
    };
  }
  return {
    width: Number(width) >= 320 ? Number(width) : 1280,
    height: Number(height) >= 400 ? Number(height) : 800,
    mobile: false,
    deviceScaleFactor: 2,
  };
}

/** 零依赖解析 PNG IHDR 头中的真实像素宽高。 */
export function readPngDimensions(buf, fallbackW = 1280, fallbackH = 800) {
  if (Buffer.isBuffer(buf) && buf.length >= 24
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  return { width: Math.max(1, Number(fallbackW) || 1280), height: Math.max(1, Number(fallbackH) || 800) };
}

/**
 * 按改前/改后两张截图各自真实尺寸计算最紧凑、不失真且无多余灰边的对比拼图布局：
 * - 超宽横条（单图宽高比 >= 1.85）改用上下堆叠单列，避免并排压成 4:1 细条；
 * - 窄面板（如侧边栏/弹出菜单）动态收窄画布宽度，避免强行放大或大片留白；
 * - 左右两张尺寸不一致时各自按自然比例严丝合缝包裹，不再强锁等高导致一侧缩成火柴盒。
 */
export function computeComposeLayout(beforeSize, afterSize, { deviceScaleFactor = 1 } = {}) {
  const dpr = Math.max(1, Number(deviceScaleFactor) || 1);
  const wA = Math.max(1, Number(beforeSize?.width) || 1280);
  const hA = Math.max(1, Number(beforeSize?.height) || 800);
  const wB = Math.max(1, Number(afterSize?.width) || wA);
  const hB = Math.max(1, Number(afterSize?.height) || hA);
  const aspectA = wA / hA;
  const aspectB = wB / hB;
  const maxAspect = Math.max(aspectA, aspectB);
  const stacked = maxAspect >= 1.85;
  const pad = 16;
  const gap = 16;
  const tagRowH = 26 + 8; // tag + card gap
  const footH = 18 + 10;  // foot + wrap gap

  if (stacked) {
    const logicalMaxW = Math.max(wA, wB) / dpr;
    const compWidth = Math.max(920, Math.min(1360, Math.round(logicalMaxW + pad * 2)));
    const slotW = compWidth - pad * 2;
    const maxSingleH = 620;
    const dispA = Math.min(maxSingleH, Math.round(slotW * (hA / wA)));
    const dispB = Math.min(maxSingleH, Math.round(slotW * (hB / wB)));
    const compHeight = pad * 2 + (tagRowH + dispA) + gap + (tagRowH + dispB) + footH;
    return {
      stacked: true,
      compWidth,
      compHeight,
      slotW,
      maxCardH: maxSingleH,
      pad,
      gap,
    };
  }

  const logicalMaxW = Math.max(wA, wB) / dpr;
  // 若两张图本身都较窄（如手机/侧边栏/小菜单），不要强行撑到 1600px 宽，按合理放大倍率自适应收窄画布
  const desiredSlotW = Math.max(440, Math.min(776, Math.round(logicalMaxW * 1.15)));
  const compWidth = desiredSlotW * 2 + pad * 2 + gap;
  const slotW = desiredSlotW;
  const maxCardH = 1040;
  const dispA = Math.min(maxCardH, Math.round(slotW * (hA / wA)));
  const dispB = Math.min(maxCardH, Math.round(slotW * (hB / wB)));
  const compHeight = pad * 2 + tagRowH + Math.max(dispA, dispB) + footH;
  return {
    stacked: false,
    compWidth,
    compHeight,
    slotW,
    maxCardH,
    pad,
    gap,
  };
}

export function probeUrlReachable(urlStr, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch { return resolve(false); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      resolve(Number(res.statusCode || 500) < 500);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function findFreePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(0));
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForCdpPageTarget(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const list = await httpRequestJson(`http://127.0.0.1:${port}/json/list`, 'GET', 700);
      const page = Array.isArray(list) ? list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) : null;
      if (page) return page;
    } catch { /* retry */ }
    await sleep(100);
  }
  return null;
}

/** 生成在无头页面内执行的现场还原脚本：等待启动完成 → 打开指定会话 → 触发目标交互场景 → 测量目标元素位置。 */
function buildScenarioScript({ scenario, sessionId = '', tab = '', selector = '', mobile = false, internalToken = '', click = '' } = {}) {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const deadline = Date.now() + 4500;
    while (!window.__agyBootSettled && Date.now() < deadline) await sleep(80);
    const wantSid = ${JSON.stringify(sessionId)};
    const tok = ${JSON.stringify(internalToken)};
    let restored = false;
    let sampleContent = false;
    if (wantSid && window.S?.sid !== wantSid && typeof openSession === 'function') {
      let exists = true;
      try {
        const r = await fetch('/api/sessions', { headers: tok ? { 'x-agy-internal-token': tok } : {} });
        const j = await r.json();
        const rows = Array.isArray(j?.data) ? j.data : [];
        if (rows.length && !rows.some((x) => String(x.id) === wantSid)) exists = false;
      } catch { /* ignore */ }
      if (exists) {
        try {
          document.querySelector('.chat-col')?.classList.remove('is-empty');
          await openSession(wantSid, '', false, false);
          restored = true;
          const sdl = Date.now() + 2600;
          while (Date.now() < sdl) {
            const t = document.getElementById('thread');
            if (t && !t.classList.contains('hide') && t.textContent.trim().length > 0) break;
            await sleep(80);
          }
        } catch { /* ignore */ }
      }
    }
    const sc = ${JSON.stringify(scenario)};
    if (sc === 'ideas') {
      try {
        window.AgyIdeas?.openPopover?.();
        await window.AgyIdeas?.refresh?.(true);
      } catch { /* ignore */ }
    } else if (sc === 'ideas-history') {
      try {
        window.AgyIdeas?.openPopover?.();
        await window.AgyIdeas?.refresh?.(true);
        await sleep(500);
        document.querySelector('#ideasPopover .ideas-hist-btn')?.click();
        await sleep(400);
      } catch { /* ignore */ }
    } else if (sc === 'models') {
      try { openModelSwitchModal?.(); } catch { /* ignore */ }
    } else if (sc === 'composer-menu') {
      try {
        const inp = document.getElementById('input');
        if (inp && !inp.textContent.trim()) inp.textContent = '看看这张图里的报错原因';
        const composer = document.getElementById('composer');
        const r = composer.getBoundingClientRect();
        window.__agyOpenComposerContextMenu?.(r.left + Math.min(180, r.width / 3), r.top + 30);
      } catch { /* ignore */ }
    } else if (sc === 'page-menu') {
      try {
        window.getSelection?.()?.removeAllRanges?.();
        const host = document.getElementById('thread') || document.getElementById('app') || document.body;
        const r = host.getBoundingClientRect();
        host.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: Math.max(16, r.left + Math.min(160, r.width / 3)),
          clientY: Math.max(16, r.top + 80),
        }));
      } catch { /* ignore */ }
    } else if (sc === 'office') {
      try {
        await window.AgyLazy?.load?.('officeSuite');
        if (!window.AgyOffice?.isOpen?.()) await window.AgyOffice?.createAndOpen?.('docx');
        for (let i = 0; i < 30; i += 1) {
          const st = document.getElementById('officeSaveState')?.textContent || '';
          if (st && st !== '正在加载…') break;
          await new Promise((r) => setTimeout(r, 150));
        }
      } catch { /* ignore */ }
    } else if (sc === 'file-picker') {
      try {
        await window.openFilePickerModal?.();
        for (let i = 0; i < 40; i += 1) {
          if (document.querySelectorAll('.fp-dialog .fp-tile, .fp-dialog .fp-list-row').length > 0) break;
          await sleep(100);
        }
        await sleep(250);
      } catch { /* ignore */ }
    } else if (sc === 'settings') {
      try { await openSettings?.(${JSON.stringify(tab || 'plugins')}); } catch { /* ignore */ }
    } else if (sc === 'usage') {
      try {
        if (typeof openUsagePopover === 'function') openUsagePopover();
        await sleep(450);
      } catch { /* ignore */ }
    } else if (sc === 'right-panel') {
      try { openRightPanel?.('ideas'); } catch { /* ignore */ }
    } else if (sc === 'sidebar') {
      try {
        if (${Boolean(mobile)} || (typeof isMobile === 'function' && isMobile())) openMobileDrawer?.();
        else document.getElementById('app')?.classList.remove('collapsed');
      } catch { /* ignore */ }
    } else if (sc === 'selection') {
      try {
        const thread = document.getElementById('thread');
        if (thread) {
          document.querySelector('.chat-col')?.classList.remove('is-empty');
          thread.classList.remove('hide');
          let msg = Array.from(thread.querySelectorAll('.msg-ai')).filter((m) => m.textContent.trim().length > 20).pop();
          if (!msg) {
            sampleContent = true;
            const wrap = document.createElement('div');
            wrap.className = 'a-msg-wrap';
            wrap.innerHTML = '<div class="msg-ai"><p>已定位到命令 60 秒超时的具体实现，大工程跑全量测试或构建时可以传入 timeout_ms 调大上限。</p><p>手机端长按划词现已支持直接复制、引用到输入框以及一键收藏到收藏夹。</p></div>';
            thread.appendChild(wrap);
            msg = wrap.querySelector('.msg-ai');
          }
          msg.scrollIntoView({ block: 'center' });
          await sleep(120);
          const walker = document.createTreeWalker(msg, NodeFilter.SHOW_TEXT);
          let tn = null;
          while (walker.nextNode()) {
            if (walker.currentNode.nodeValue.trim().length >= 16) { tn = walker.currentNode; break; }
          }
          if (tn) {
            const sel = window.getSelection();
            sel.collapse(tn, 0);
            sel.extend(tn, Math.min(24, tn.length));
            document.dispatchEvent(new Event('selectionchange'));
            const rect = sel.getRangeAt(0).getBoundingClientRect();
            msg.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 8 }));
            msg.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 8 }));
          }
        }
      } catch { /* ignore */ }
    }
    await sleep(360);
    const clickSel = ${JSON.stringify(click)};
    if (clickSel) {
      try {
        const clickEl = document.querySelector(clickSel);
        if (clickEl) { clickEl.click(); await sleep(180); }
      } catch { /* ignore */ }
    }
    const targetSel = ${JSON.stringify(selector)};
    let rect = null;
    let elementFound = false;
    if (targetSel) {
      const elNode = document.querySelector(targetSel);
      if (elNode) {
        const r0 = elNode.getBoundingClientRect();
        if (r0.top < 0 || r0.bottom > window.innerHeight) {
          elNode.scrollIntoView({ block: 'center', behavior: 'instant' });
          await sleep(140);
        }
        const r = elNode.getBoundingClientRect();
        const cs = getComputedStyle(elNode);
        if (r.width > 8 && r.height > 8 && cs.display !== 'none' && cs.visibility !== 'hidden' && !elNode.hidden) {
          elementFound = true;
          rect = { x: r.x, y: r.y, width: r.width, height: r.height };
        }
      }
    }
    return { sid: window.S?.sid || '', restored, sampleContent, elementFound, rect };
  })()`;
}

function runChromiumScreenshot({
  browserPath,
  targetUrl,
  outPath,
  width = 1280,
  height = 800,
  mobile = false,
  deviceScaleFactor = 1,
  scenarioScript = '',
  selector = '',
  readTitle = false,
  timeoutMs = 12000,
  settleMs = 650,
}) {
  return new Promise((resolve) => {
    if (!browserPath || !fs.existsSync(browserPath)) {
      return resolve({ ok: false, error: '未检测到 Chrome 或 Edge 浏览器' });
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const tmpProfile = path.join(os.tmpdir(), `agy-vdiff-prof-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    let settled = false;
    let stderr = '';
    let child = null;
    let cdp = null;
    let timer = null;

    const cleanup = () => {
      try { cdp?.close?.(); } catch { /* ignore */ }
      cdp = null;
      if (child && child.exitCode === null) {
        if (process.platform === 'win32' && child.pid) {
          // Windows 下 child.kill 只异步终止主进程，子进程仍占用配置目录；taskkill /T /F 同步结束整棵进程树后再删目录
          try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
        } else {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
      try { fs.rmSync(tmpProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
    };
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cleanup();
      resolve(res);
    };

    const run = async () => {
      // 用 CDP 而不是 --virtual-time-budget：工作台页面保持 SSE 长连接时虚拟时间预算永远等不到空闲，会直接卡到超时
      const cdpPort = await findFreePort();
      if (!cdpPort) return finish({ ok: false, error: '无法分配本地调试端口' });
      const args = [
        '--headless=new',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${tmpProfile}`,
        '--no-sandbox',
        '--disable-gpu',
        '--disable-crash-reporter',
        '--disable-breakpad',
        '--disable-dev-shm-usage',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-sync',
        '--no-first-run',
        '--no-default-browser-check',
        '--hide-scrollbars',
        '--mute-audio',
        `--window-size=${width},${height}`,
        'about:blank',
      ];
      child = spawn(browserPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      child.stderr?.on('data', (c) => { if (stderr.length < 1200) stderr += c.toString(); });
      child.on('error', (err) => finish({ ok: false, error: err?.message || '启动浏览器失败' }));

      const target = await waitForCdpPageTarget(cdpPort, Math.min(6000, timeoutMs));
      if (!target) return finish({ ok: false, error: stderr.trim() || '无头浏览器调试端口未就绪' });
      if (settled) return undefined;

      cdp = await cdpRawConnect(target.webSocketDebuggerUrl);
      await cdp.call('Page.enable', {}, 3000);
      await cdp.call('Runtime.enable', {}, 3000);
      await cdp.call('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: Number(deviceScaleFactor) || 1,
        mobile: Boolean(mobile),
      }, 3000);
      if (mobile) {
        await cdp.call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, 3000).catch(() => {});
      }

      let loaded = false;
      let markLoaded = () => { loaded = true; };
      const offEvent = cdp.onEvent((method) => {
        if (method === 'Page.loadEventFired') markLoaded();
      });
      await cdp.call('Page.navigate', { url: targetUrl }, 4000);
      const loadDeadline = Date.now() + Math.min(4500, Math.max(800, timeoutMs - settleMs - 1500));
      while (!loaded && Date.now() < loadDeadline && !settled) {
        await sleep(60);
      }
      offEvent?.();
      if (settled) return undefined;
      if (settleMs > 0) await sleep(settleMs);
      if (settled) return undefined;

      let scenarioInfo = {};
      if (scenarioScript) {
        try {
          const evalRes = await cdp.call('Runtime.evaluate', {
            expression: scenarioScript,
            awaitPromise: true,
            returnByValue: true,
          }, Math.min(8000, Math.max(2500, timeoutMs - 3000)));
          scenarioInfo = evalRes?.result?.value || {};
        } catch { /* fall back to full page */ }
      }
      if (settled) return undefined;

      let clip = null;
      if (selector && scenarioInfo?.elementFound && scenarioInfo.rect) {
        const pad = 16;
        const rx = Math.max(0, Math.floor(scenarioInfo.rect.x - pad));
        const ry = Math.max(0, Math.floor(scenarioInfo.rect.y - pad));
        const rw = Math.min(width - rx, Math.ceil(scenarioInfo.rect.width + pad * 2));
        const rh = Math.min(height - ry, Math.ceil(scenarioInfo.rect.height + pad * 2));
        if (rw > 16 && rh > 16) clip = { x: rx, y: ry, width: rw, height: rh, scale: Number(deviceScaleFactor) || 1 };
      }

      const shot = await cdp.call('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        ...(clip ? { clip } : {}),
      }, Math.max(2000, timeoutMs - 1000));
      const buf = Buffer.from(String(shot?.data || ''), 'base64');
      if (buf.length <= 200) return finish({ ok: false, error: stderr.trim() || '截图输出文件为空' });
      fs.writeFileSync(outPath, buf);
      let pageTitle = '';
      let isKimOsPage = null;
      if (readTitle) {
        const titleDeadline = Date.now() + 2500;
        while (Date.now() < titleDeadline && !settled) {
          try {
            const t = await cdp.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, 1500);
            pageTitle = String(t?.result?.value || '');
            if (pageTitle.startsWith('DIFF:')) break;
          } catch { break; }
          await sleep(40);
        }
      } else {
        try {
          const idRes = await cdp.call('Runtime.evaluate', {
            expression: 'Boolean(window.S || window.__agyBootSettled || document.getElementById("chatCol"))',
            returnByValue: true,
          }, 1200);
          isKimOsPage = Boolean(idRes?.result?.value);
        } catch { isKimOsPage = null; }
      }
      return finish({
        ok: true,
        path: outPath,
        clipWidth: clip ? clip.width : width,
        clipHeight: clip ? clip.height : height,
        elementFound: Boolean(clip),
        isKimOsPage,
        ...scenarioInfo,
        pageTitle,
      });
    };

    timer = setTimeout(() => finish({ ok: false, error: '无头浏览器截图超时' }), timeoutMs);
    run().catch((err) => finish({ ok: false, error: err?.message || stderr.trim() || '无头浏览器截图失败' }));
  });
}

function cleanupOldSessions() {
  const now = Date.now();
  try {
    if (fs.existsSync(DIFF_ROOT_DIR)) {
      for (const ent of fs.readdirSync(DIFF_ROOT_DIR, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const abs = path.join(DIFF_ROOT_DIR, ent.name);
        try {
          const st = fs.statSync(abs);
          if (now - Number(st.mtimeMs || 0) > CLEANUP_MAX_AGE_MS) {
            fs.rmSync(abs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
          }
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  // 兜底清扫因宿主进程被强杀等原因残留的临时浏览器配置目录（超过 1 小时不可能仍在截图中）
  try {
    for (const name of fs.readdirSync(os.tmpdir())) {
      if (!name.startsWith('agy-vdiff-prof-')) continue;
      const abs = path.join(os.tmpdir(), name);
      try {
        const st = fs.statSync(abs);
        if (st.isDirectory() && now - Number(st.mtimeMs || 0) > STALE_PROFILE_MAX_AGE_MS) {
          fs.rmSync(abs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function readMeta(sessionDir) {
  const metaPath = path.join(sessionDir, 'meta.json');
  try {
    if (fs.existsSync(metaPath)) return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch { /* ignore */ }
  return null;
}

function writeMeta(sessionDir, data) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'meta.json'), JSON.stringify(data, null, 2), 'utf8');
}

function escHtml(s) {
  return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

export async function captureBefore({
  url,
  session = 'default',
  targetPath = '',
  scenario = '',
  selector = '',
  tab = '',
  click = '',
  mobile = false,
  noSession = false,
  width = 0,
  height = 0,
  force = false,
  timeoutMs = 10000,
} = {}) {
  const key = sanitizeSessionKey(session);
  const sessionDir = path.join(DIFF_ROOT_DIR, key);
  const beforePath = path.join(sessionDir, 'before.png');
  const existing = readMeta(sessionDir);
  const targetUrl = String(url || existing?.url || `http://127.0.0.1:${process.env.AGY_ACP_PORT || 7791}/`).trim();
  if (!force && existing?.beforePath && fs.existsSync(existing.beforePath) && (Date.now() - Number(existing.beforeAt || 0)) < BEFORE_FRESH_MS) {
    return { ok: true, reused: true, beforePath: existing.beforePath, url: existing.url || targetUrl, scenario: existing.scenario || 'chat' };
  }
  const browserPath = findBrowserBinary();
  if (!browserPath) return { ok: false, error: '未检测到 Chrome 或 Edge' };
  const reachable = await probeUrlReachable(targetUrl, 3000);
  if (!reachable) return { ok: false, error: `目标页面未响应：${targetUrl}` };

  const sc = inferUiDiffScenario(targetPath, { scenario, selector, tab });
  const vp = resolveUiDiffViewport({ mobile, width, height });
  const target = noSession ? { id: '', title: '', verified: false } : await resolveTargetSession(targetUrl, session);
  const shot = await runChromiumScreenshot({
    browserPath,
    targetUrl,
    outPath: beforePath,
    width: vp.width,
    height: vp.height,
    mobile: vp.mobile,
    deviceScaleFactor: vp.deviceScaleFactor,
    scenarioScript: buildScenarioScript({ scenario: sc.scenario, sessionId: target.id, tab: sc.tab, selector: sc.selector, mobile: vp.mobile, internalToken: loadInternalToken(), click }),
    selector: sc.selector,
    timeoutMs,
    settleMs: 700,
  });
  if (!shot.ok) {
    if (!fs.existsSync(path.join(sessionDir, 'meta.json')) && !fs.existsSync(beforePath)) {
      try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return shot;
  }
  cleanupOldSessions();
  writeMeta(sessionDir, {
    session: key,
    chatSessionId: target.id || shot.sid || '',
    sessionTitle: target.title || '',
    targetPath: String(targetPath || ''),
    scenario: sc.scenario,
    scenarioLabel: sc.label,
    selector: sc.selector,
    tab: sc.tab,
    click: String(click || ''),
    url: targetUrl,
    width: vp.width,
    height: vp.height,
    mobile: vp.mobile,
    deviceScaleFactor: vp.deviceScaleFactor,
    beforePath,
    beforeAt: Date.now(),
    elementFound: Boolean(shot.elementFound),
  });
  return {
    ok: true,
    reused: false,
    beforePath,
    url: targetUrl,
    scenario: sc.scenario,
    scenarioLabel: sc.label,
    selector: sc.selector,
    chatSessionId: target.id || shot.sid || '',
    elementFound: Boolean(shot.elementFound),
  };
}

export async function captureAfterAndCompose({
  url = '',
  session = 'default',
  targetPath = '',
  scenario = '',
  selector = '',
  tab = '',
  click = '',
  mobile = false,
  noSession = false,
  width = 0,
  height = 0,
  timeoutMs = 16000,
} = {}) {
  const key = sanitizeSessionKey(session);
  const sessionDir = path.join(DIFF_ROOT_DIR, key);
  const meta = readMeta(sessionDir) || {};
  const targetUrl = String(url || meta.url || '').trim();
  if (!targetUrl) return { ok: false, error: '缺少目标页面地址（--url）且未找到改前记录' };
  const sc = inferUiDiffScenario(targetPath || meta.targetPath || '', {
    scenario: scenario || meta.scenario || '',
    selector: selector || meta.selector || '',
    tab: tab || meta.tab || '',
  });
  const vp = resolveUiDiffViewport({
    mobile: mobile || Boolean(meta.mobile),
    width: Number(width) || Number(meta.width) || 0,
    height: Number(height) || Number(meta.height) || 0,
  });
  const target = noSession
    ? { id: '', title: '' }
    : await resolveTargetSession(targetUrl, session && session !== 'default' ? session : (meta.chatSessionId || ''));

  const browserPath = findBrowserBinary();
  if (!browserPath) return { ok: false, error: '未检测到 Chrome 或 Edge' };
  const reachable = await probeUrlReachable(targetUrl, 3000);
  if (!reachable) return { ok: false, error: `目标页面未响应：${targetUrl}` };

  const afterPath = path.join(sessionDir, 'after.png');
  const shot = await runChromiumScreenshot({
    browserPath,
    targetUrl,
    outPath: afterPath,
    width: vp.width,
    height: vp.height,
    mobile: vp.mobile,
    deviceScaleFactor: vp.deviceScaleFactor,
    scenarioScript: buildScenarioScript({ scenario: sc.scenario, sessionId: target.id, tab: sc.tab, selector: sc.selector, mobile: vp.mobile, internalToken: loadInternalToken(), click: click || meta.click || '' }),
    selector: sc.selector,
    timeoutMs,
    settleMs: 700,
  });
  if (!shot.ok) {
    if (!fs.existsSync(path.join(sessionDir, 'meta.json')) && !fs.existsSync(beforePath)) {
      try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return shot;
  }

  const beforePath = meta.beforePath && fs.existsSync(meta.beforePath) ? meta.beforePath : '';
  if (!beforePath) {
    return {
      ok: true,
      hasBefore: false,
      beforePath: '',
      afterPath,
      diffPath: afterPath,
      url: targetUrl,
    };
  }

  const beforeBuf = fs.readFileSync(beforePath);
  const afterBuf = fs.readFileSync(afterPath);
  const beforeB64 = beforeBuf.toString('base64');
  const afterB64 = afterBuf.toString('base64');
  const imgW = Number(shot.clipWidth || vp.width);
  const imgH = Number(shot.clipHeight || vp.height);
  const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const beforeDim = readPngDimensions(beforeBuf, imgW, imgH);
  const afterDim = readPngDimensions(afterBuf, imgW, imgH);
  const layout = computeComposeLayout(beforeDim, afterDim, { deviceScaleFactor: vp.deviceScaleFactor });
  const { stacked, compWidth, compHeight, maxCardH, pad, gap } = layout;
  const sceneDesc = `${sc.label}${target.title ? ` · ${target.title.slice(0, 28)}` : ''}`;

  // 在拼图页内用 canvas 计算两张截图的真实像素差异率；完全一致或差异 < 0.15% 时标记为无有效改动
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>DIFF:PENDING</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${compWidth}px;
    height: ${compHeight}px;
    background: #ffffff;
    font-family: "Noto Sans SC", system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
    color: rgba(0,0,0,.90);
    overflow: hidden;
  }
  .wrap { padding: ${pad}px; display: flex; flex-direction: column; gap: 10px; height: 100%; }
  .grid {
    display: grid;
    grid-template-columns: ${stacked ? '1fr' : '1fr 1fr'};
    gap: ${gap}px;
    align-items: start;
    flex: 1;
    min-height: 0;
  }
  .card { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; min-width: 0; width: 100%; }
  .head { display: flex; align-items: center; justify-content: space-between; width: 100%; padding: 0 2px; }
  .tag {
    display: inline-flex; align-items: center; gap: 6px;
    height: 26px; padding: 0 12px; border-radius: 999px;
    font-size: 13px; font-weight: 600; letter-spacing: .01em;
    background: #f5f5f5; color: rgba(0,0,0,.78);
  }
  .tag.after { background: #000000; color: #ffffff; }
  .frame {
    border-radius: 12px;
    overflow: hidden;
    background: #ffffff;
    box-shadow: 0 1px 4px rgba(0,0,0,.08), 0 8px 24px rgba(0,0,0,.07);
    line-height: 0;
    max-width: 100%;
    max-height: ${maxCardH}px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .frame img {
    display: block;
    max-width: 100%;
    max-height: ${maxCardH}px;
    width: auto;
    height: auto;
    object-fit: contain;
  }
  .foot {
    display: flex; justify-content: space-between; align-items: center;
    padding: 0 2px; font-size: 12px; color: rgba(0,0,0,.46);
    font-variant-numeric: tabular-nums;
  }
</style>
</head>
<body>
  <div class="wrap">
    <div class="grid">
      <div class="card">
        <div class="head"><span class="tag">改前 Before</span></div>
        <div class="frame"><img id="imgA" src="data:image/png;base64,${beforeB64}" /></div>
      </div>
      <div class="card">
        <div class="head"><span class="tag after">改后 After</span></div>
        <div class="frame"><img id="imgB" src="data:image/png;base64,${afterB64}" /></div>
      </div>
    </div>
    <div class="foot">
      <span>${escHtml(sceneDesc)} · ${escHtml(targetUrl)}</span>
      <span>${imgW}×${imgH}${vp.mobile ? ' (mobile)' : ''} · ${escHtml(nowStr)}</span>
    </div>
  </div>
  <script>
    (function () {
      function finish(ratio) {
        document.title = 'DIFF:' + Number(ratio).toFixed(5);
      }
      if (${beforeBuf.equals(afterBuf) ? 'true' : 'false'}) { finish(0); return; }
      const a = document.getElementById('imgA');
      const b = document.getElementById('imgB');
      function calc() {
        try {
          const w = Math.min(a.naturalWidth || 0, b.naturalWidth || 0);
          const h = Math.min(a.naturalHeight || 0, b.naturalHeight || 0);
          if (!w || !h) return finish(0);
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          const ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(a, 0, 0, w, h);
          const da = ctx.getImageData(0, 0, w, h).data;
          ctx.clearRect(0, 0, w, h);
          ctx.drawImage(b, 0, 0, w, h);
          const db = ctx.getImageData(0, 0, w, h).data;
          let changed = 0;
          const step = w * h > 1200000 ? 4 : 1;
          for (let i = 0; i < da.length; i += 4 * step) {
            if (Math.abs(da[i] - db[i]) + Math.abs(da[i+1] - db[i+1]) + Math.abs(da[i+2] - db[i+2]) > 24) changed++;
          }
          finish(changed / Math.ceil((w * h) / step));
        } catch (e) { document.title = 'DIFF:ERR:' + String((e && e.message) || 'calc-failed').slice(0, 80); }
      }
      if (a.complete && b.complete) calc();
      else { let n = 0; const done = () => { if (++n === 2) calc(); }; a.onload = done; b.onload = done; }
    })();
  </script>
</body>
</html>`;

  const tmpHtml = path.join(sessionDir, `compose-${Date.now()}.html`);
  const diffPath = path.join(sessionDir, `diff-${Date.now()}.png`);
  fs.writeFileSync(tmpHtml, html, 'utf8');
  try {
    const compShot = await runChromiumScreenshot({
      browserPath,
      targetUrl: pathToFileURL(tmpHtml).href,
      outPath: diffPath,
      width: compWidth,
      height: compHeight,
      timeoutMs: 12000,
      settleMs: 220,
      readTitle: true,
    });
    const rawTitle = String(compShot.pageTitle || '');
    const mErr = rawTitle.match(/^DIFF:ERR:(.*)$/);
    const m = rawTitle.match(/^DIFF:([0-9.]+)$/);
    const diffRatio = m ? Number(m[1]) : (beforeBuf.equals(afterBuf) ? 0 : null);
    const identical = diffRatio !== null && diffRatio < IDENTICAL_DIFF_THRESHOLD;
    const warnings = [];
    if (mErr) warnings.push(`画面像素差计算失败（${mErr[1] || 'unknown'}），请勿直接凭 diffRatio 判定改动是否生效。`);
    if (shot.isKimOsPage === false) warnings.push(`目标地址 ${targetUrl} 未检测到 Kim OS 工作台页面标识，可能连错端口或服务未就绪。`);
    if (identical) warnings.push('改前与改后画面差异小于 0.15%，可能未截到改动区域；请勿直接贴图，请检查 --scenario / --selector 或目标页面状态。');
    if (sc.selector && !shot.elementFound) warnings.push(`未找到可见目标元素 ${sc.selector}，已回退为整屏截图。`);
    if (sc.scenario === 'selection' && shot.sampleContent) warnings.push('当前会话无可见回复内容，划词工具条使用了临时示例气泡。');

    if (!compShot.ok) {
      return { ok: false, hasBefore: true, beforePath, afterPath, diffPath: '', url: targetUrl, diffRatio, identical, warnings, error: compShot.error || '左右对比拼图生成失败' };
    }
    writeMeta(sessionDir, {
      ...meta,
      scenario: sc.scenario,
      scenarioLabel: sc.label,
      selector: sc.selector,
      tab: sc.tab,
      afterPath,
      diffPath,
      afterAt: Date.now(),
      diffRatio,
      identical,
    });
    return {
      ok: true,
      hasBefore: true,
      beforePath,
      afterPath,
      diffPath,
      url: targetUrl,
      scenario: sc.scenario,
      scenarioLabel: sc.label,
      selector: sc.selector,
      elementFound: Boolean(shot.elementFound),
      clipped: Boolean(shot.elementFound),
      width: imgW,
      height: imgH,
      diffRatio,
      identical,
      ...(warnings.length ? { warning: warnings.join('；'), warnings } : {}),
    };
  } finally {
    try { fs.unlinkSync(tmpHtml); } catch { /* ignore */ }
  }
}

function parseCliArgs(argv) {
  const out = {
    cmd: argv[0] || 'status',
    url: '',
    session: 'default',
    targetPath: '',
    scenario: '',
    selector: '',
    tab: '',
    click: '',
    mobile: false,
    noSession: false,
    width: 0,
    height: 0,
    force: false,
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) out.url = argv[++i];
    else if (a === '--session' && argv[i + 1]) out.session = argv[++i];
    else if ((a === '--target' || a === '--file') && argv[i + 1]) out.targetPath = argv[++i];
    else if (a === '--scenario' && argv[i + 1]) out.scenario = argv[++i];
    else if (a === '--selector' && argv[i + 1]) out.selector = argv[++i];
    else if (a === '--tab' && argv[i + 1]) out.tab = argv[++i];
    else if (a === '--click' && argv[i + 1]) out.click = argv[++i];
    else if (a === '--width' && argv[i + 1]) out.width = Number(argv[++i]) || 0;
    else if (a === '--height' && argv[i + 1]) out.height = Number(argv[++i]) || 0;
    else if (a === '--mobile') out.mobile = true;
    else if (a === '--no-session') out.noSession = true;
    else if (a === '--force') out.force = true;
  }
  return out;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const opts = parseCliArgs(process.argv.slice(2));
  (async () => {
    if (opts.cmd === 'before') {
      const r = await captureBefore(opts);
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      process.exit(r.ok ? 0 : 1);
    } else if (opts.cmd === 'after') {
      const r = await captureAfterAndCompose(opts);
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      process.exit(r.ok ? 0 : 1);
    } else {
      const key = sanitizeSessionKey(opts.session);
      const meta = readMeta(path.join(DIFF_ROOT_DIR, key));
      process.stdout.write(JSON.stringify({ ok: true, exists: Boolean(meta?.beforePath && fs.existsSync(meta.beforePath)), meta }, null, 2) + '\n');
      process.exit(0);
    }
  })().catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + '\n');
    process.exit(1);
  });
}
