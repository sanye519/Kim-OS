'use strict';

const APP_ORIGINS = [
  'http://127.0.0.1:7791/*',
  'http://localhost:7791/*',
];
const GOOGLE_ORIGINS = [
  'https://gemini.google.com/*',
  'https://accounts.google.com/*',
  'https://ogs.google.com/*',
  'https://myaccount.google.com/*',
  'https://flow.google.com/*',
  'https://labs.google/*',
  'https://flow.google/*',
  'https://*.googleusercontent.com/*',
  'https://*.googleapis.com/*',
];

async function allowEmbeddedLogin() {
  if (!chrome.contentSettings?.cookies) return;
  for (const primaryPattern of APP_ORIGINS) {
    for (const secondaryPattern of GOOGLE_ORIGINS) {
      try {
        await chrome.contentSettings.cookies.set({
          primaryPattern,
          secondaryPattern,
          setting: 'allow',
          scope: 'third-party',
        });
      } catch (error) {
        console.warn('Unable to configure embedded Gemini login', error);
      }
    }
  }
}

chrome.runtime.onInstalled.addListener(() => { void allowEmbeddedLogin(); });
chrome.runtime.onStartup.addListener(() => { void allowEmbeddedLogin(); });
void allowEmbeddedLogin();

const ALLOWED_MEDIA_HOST_RE = /(?:^|\.)(?:flow\.google\.com|flow\.google|labs\.google|googleusercontent\.com|googleapis\.com|googlevideo\.com|gstatic\.com)$/i;
const MAX_BRIDGE_FETCH_BYTES = 150 * 1024 * 1024;

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

const ALLOWED_FLOW_SENDER_RE = /^https:\/\/(?:flow\.google\.com|labs\.google|flow\.google)(?:\/|$)/i;
const ALLOWED_GEMINI_SENDER_RE = /^https:\/\/gemini\.google\.com(?:\/|$)/i;
const ALLOWED_DASHBOARD_TAB_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):7791(?:\/|$)/i;
const bgSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let dbgChain = Promise.resolve();

function dbgAttach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve();
    });
  });
}

function dbgDetach(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.debugger.detach({ tabId }, () => resolve());
    } catch {
      resolve();
    }
  });
}

function dbgSend(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (res) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(res);
    });
  });
}

async function runTrustedFlowAction(tabId, msg) {
  if (!chrome.debugger?.attach) {
    return { ok: false, error: 'chrome.debugger API 不可用（请检查扩展权限）' };
  }
  const kind = String(msg?.kind || 'click');
  const x = Number(msg?.x);
  const y = Number(msg?.y);
  const hasCoords = Number.isFinite(x) && Number.isFinite(y) && x > 0 && y > 0;
  if ((kind === 'click' || kind === 'hover') && !hasCoords) {
    return { ok: false, error: `无效坐标 (${x}, ${y})` };
  }

  let alreadyAttached = false;
  try {
    await dbgAttach(tabId);
  } catch (err) {
    const errMsg = String(err?.message || err);
    if (/already attached/i.test(errMsg)) {
      alreadyAttached = true;
    } else {
      return { ok: false, error: `debugger attach 失败: ${errMsg}` };
    }
  }

  try {
    const clickAt = async (cx, cy) => {
      await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', buttons: 0 });
      await bgSleep(25);
      await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 });
      await bgSleep(45);
      await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 1 });
    };

    const dispatchKey = async (key, code, vk, charText = '') => {
      const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
      await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      if (charText) await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'char', text: charText, unmodifiedText: charText, ...base });
      await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    };

    if (kind === 'click') {
      await clickAt(x, y);
    } else if (kind === 'hover') {
      await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
      await bgSleep(120);
    } else if (kind === 'type') {
      const text = String(msg?.text ?? '');
      if (!text) return { ok: false, error: 'type 操作缺少 text' };
      if (hasCoords) {
        await clickAt(x, y);
        await bgSleep(70);
      }
      if (text === '/') await dispatchKey('/', 'Slash', 191, '/');
      else await dbgSend(tabId, 'Input.insertText', { text });
      await bgSleep(60);
    } else if (kind === 'enter') {
      if (hasCoords) {
        await clickAt(x, y);
        await bgSleep(60);
      }
      await dispatchKey('Enter', 'Enter', 13, '\r');
    } else if (kind === 'escape') {
      await dispatchKey('Escape', 'Escape', 27);
    } else {
      return { ok: false, error: `未知操作类型: ${kind}` };
    }
    return { ok: true, kind, x: hasCoords ? x : null, y: hasCoords ? y : null };
  } catch (err) {
    return { ok: false, error: `debugger input 失败: ${err?.message || err}` };
  } finally {
    if (!alreadyAttached) {
      await bgSleep(30);
      await dbgDetach(tabId);
    }
  }
}

const ALLOWED_CAPTURE_SENDER_RE = /^(?:https:\/\/gemini\.google\.com|https:\/\/flow\.google\.com|https:\/\/labs\.google|https:\/\/flow\.google)(?:\/|$)/i;
const MAX_CAPTURE_SCALE = 3;

// 面板高清截屏：按宿主页给出的 iframe 矩形，用 CDP clip.scale 重绘截取真实页面像素（不改动用户视口与布局）
async function runPanelCapture(tabId, msg) {
  if (!chrome.debugger?.attach) {
    return { ok: false, error: 'chrome.debugger API 不可用（请检查扩展权限）' };
  }
  let alreadyAttached = false;
  try {
    await dbgAttach(tabId);
  } catch (err) {
    const errMsg = String(err?.message || err);
    if (/already attached/i.test(errMsg)) alreadyAttached = true;
    else return { ok: false, error: `debugger attach 失败: ${errMsg}` };
  }

  try {
    const scale = Math.min(MAX_CAPTURE_SCALE, Math.max(1, Number(msg?.scale) || 2));
    const raw = msg?.clip || {};
    const x = Number(raw.x);
    const y = Number(raw.y);
    const width = Number(raw.width);
    const height = Number(raw.height);
    if (![x, y, width, height].every(Number.isFinite) || width < 40 || height < 40) {
      return { ok: false, error: `无效的截取区域 (${raw.x}, ${raw.y}, ${raw.width}, ${raw.height})` };
    }
    const clip = { x, y, width, height, scale };
    const shot = await dbgSend(tabId, 'Page.captureScreenshot', {
      format: 'png',
      clip,
      captureBeyondViewport: false,
    });
    if (!shot?.data) return { ok: false, error: '截图为空' };
    return {
      ok: true,
      mimeType: 'image/png',
      bytesBase64: shot.data,
      width: Math.round(width * scale),
      height: Math.round(height * scale),
      clip,
    };
  } catch (err) {
    return { ok: false, error: `面板截屏失败: ${err?.message || err}` };
  } finally {
    if (!alreadyAttached) {
      await bgSleep(30);
      await dbgDetach(tabId);
    }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;
  if (msg.type === 'agy-panel-capture') {
    const tabId = sender?.tab?.id;
    const senderUrl = String(sender?.url || '');
    const tabUrl = String(sender?.tab?.url || '');
    if (typeof tabId !== 'number' || !ALLOWED_CAPTURE_SENDER_RE.test(senderUrl) || !ALLOWED_DASHBOARD_TAB_RE.test(tabUrl)) {
      sendResponse({ ok: false, error: '未授权的截屏请求来源' });
      return false;
    }
    const run = () => runPanelCapture(tabId, msg);
    dbgChain = dbgChain.then(run, run);
    dbgChain.then((res) => sendResponse(res), (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  if (msg.type === 'agy-flow-trusted-action' || msg.type === 'agy-gemini-trusted-action') {
    const tabId = sender?.tab?.id;
    const senderUrl = String(sender?.url || '');
    const tabUrl = String(sender?.tab?.url || '');
    const allowedSender = msg.type === 'agy-gemini-trusted-action'
      ? ALLOWED_GEMINI_SENDER_RE.test(senderUrl)
      : ALLOWED_FLOW_SENDER_RE.test(senderUrl);
    if (typeof tabId !== 'number' || !allowedSender || !ALLOWED_DASHBOARD_TAB_RE.test(tabUrl)) {
      sendResponse({ ok: false, error: '未授权的 trusted-action 来源' });
      return false;
    }
    const run = () => runTrustedFlowAction(tabId, msg);
    dbgChain = dbgChain.then(run, run);
    dbgChain.then((res) => sendResponse(res), (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  if (msg.type !== 'agy-flow-fetch-media') return false;
  const senderUrl = String(sender?.url || '');
  const tabUrl = String(sender?.tab?.url || '');
  if (!ALLOWED_FLOW_SENDER_RE.test(senderUrl) || !ALLOWED_DASHBOARD_TAB_RE.test(tabUrl)) {
    sendResponse({ ok: false, error: '未授权的媒体下载请求来源' });
    return false;
  }
  (async () => {
    try {
      const rawUrl = String(msg.url || '').trim();
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' || !ALLOWED_MEDIA_HOST_RE.test(parsed.hostname)) {
        sendResponse({ ok: false, error: '不允许的媒体下载地址' });
        return;
      }
      let res = await fetch(rawUrl, { credentials: 'include' });
      if (!res.ok && (res.status === 400 || res.status === 401 || res.status === 403)) {
        res = await fetch(rawUrl, { credentials: 'omit' });
      }
      if (!res.ok) {
        sendResponse({ ok: false, error: `媒体下载失败 HTTP ${res.status}` });
        return;
      }
      const cl = Number(res.headers.get('content-length') || 0);
      if (cl > MAX_BRIDGE_FETCH_BYTES) {
        sendResponse({ ok: false, error: '媒体文件体积超过 150MB 上限' });
        return;
      }
      const mimeType = String(res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      if (!/^(?:image|video|audio)\//i.test(mimeType) && mimeType !== 'application/octet-stream') {
        sendResponse({ ok: false, error: `目标返回非媒体类型 (${mimeType})` });
        return;
      }
      if (msg.expectKind === 'video' && /^image\//i.test(mimeType)) {
        sendResponse({ ok: false, error: `目标返回图片类型 (${mimeType}) 而非视频` });
        return;
      }
      const buf = await res.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > MAX_BRIDGE_FETCH_BYTES) {
        sendResponse({ ok: false, error: '媒体文件为空或超过上限' });
        return;
      }
      sendResponse({
        ok: true,
        mimeType,
        size: buf.byteLength,
        bytesBase64: arrayBufferToBase64(buf),
      });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
