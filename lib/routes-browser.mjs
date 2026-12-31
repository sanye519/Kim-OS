import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHttpRouter } from './http-router.mjs';
import { json } from './proxy-http.mjs';

export function createBrowserLiveRoutes({
  settings,
  getBrowserLiveState,
  browserLiveStatusPayload,
  ensureScreencastActive,
  resizeBrowserViewport,
  stopScreencast,
}) {
  const router = createHttpRouter({ defaultErrorStatus: 500 });

  router
    .get('/api/browser/live/stream', ({ req, res, url }) => {
      const st = getBrowserLiveState(url.searchParams.get('session'));
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...(res._corsOrigin ? { 'access-control-allow-origin': res._corsOrigin, vary: 'Origin' } : {}),
      });
      res.write(': connected\n\n');
      if (st.idleStopTimer) { clearTimeout(st.idleStopTimer); st.idleStopTimer = null; }
      const write = (ev) => {
        if (res.writableEnded) return;
        try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch { /* ignore */ }
      };
      st.sseClients.add(write);
      write(browserLiveStatusPayload(st));
      if (st.streaming && st.lastFrame) write(st.lastFrame);
      const recentCutoff = Date.now() - 4000;
      if (st.streaming) {
        for (const pev of st.recentPointers) {
          if (pev && pev.receivedAt >= recentCutoff) write(pev);
        }
      }

      const vw = Number(url.searchParams.get('vw') || 0);
      const vh = Number(url.searchParams.get('vh') || 0);
      if (vw > 0 && vh > 0 && typeof resizeBrowserViewport === 'function') {
        resizeBrowserViewport(st.key, vw, vh).catch(() => {});
      }
      const autoStart = url.searchParams.get('autoStart') !== '0';
      if (settings.browser?.liveStream !== false && (!st.streaming || autoStart)) {
        ensureScreencastActive(st.key, { autoLaunch: autoStart }).catch((err) => {
          write({ t: 'error', message: err.message });
        });
      }

      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 20000);
      req.on('close', () => {
        clearInterval(ping);
        st.sseClients.delete(write);
        if (!st.sseClients.size && !st.idleStopTimer) {
          st.idleStopTimer = setTimeout(() => {
            if (!st.sseClients.size) stopScreencast(st, false).catch(() => {});
          }, 400);
        }
      });
      return true;
    })
    .jsonPost('/api/browser/live/stop', async ({ url, body }) => {
      const st = getBrowserLiveState(body.session || url.searchParams.get('session'));
      await stopScreencast(st, false);
      return { ok: true };
    }, { silentBody: true })
    .jsonPost('/api/browser/live/resize', async ({ url, body }) => {
      const vp = typeof resizeBrowserViewport === 'function'
        ? await resizeBrowserViewport(body.session || url.searchParams.get('session'), body.width, body.height)
        : null;
      return { ok: true, viewport: vp };
    }, { silentBody: true })
    .jsonPost('/api/browser/live/input', async ({ res, url, body: b }) => {
      const st = getBrowserLiveState(b.session || url.searchParams.get('session'));
      if ((!st.client || !st.client.isOpen) && (b.kind === 'navigate' || b.kind === 'reload') && typeof ensureScreencastActive === 'function') {
        await ensureScreencastActive(st.key, { autoLaunch: true }).catch(() => {});
      }
      const liveClient = st.client;
      if (!liveClient || !liveClient.isOpen) return json(res, 400, { error: '实时浏览器未连接' });
      if (b.kind === 'navigate') {
        let targetUrl = String(b.url || '').trim();
        if (!targetUrl) return json(res, 400, { error: '请输入网址' });
        if (/^(?:javascript|data|file):/i.test(targetUrl)) return json(res, 400, { error: '仅支持 http(s) 网址' });
        if (/^about:blank/i.test(targetUrl)) {
          targetUrl = 'about:blank';
        } else if (!/^https?:\/\//i.test(targetUrl)) {
          const hostPart = targetUrl.split('/')[0] || '';
          if (!/^[a-zA-Z0-9.:[\]-]+$/.test(hostPart) || !hostPart) {
            return json(res, 400, { error: '网址格式不正确，请输入如 example.com 的地址' });
          }
          const useHttp = /^(?:localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[::1\])/i.test(hostPart);
          targetUrl = `${useHttp ? 'http' : 'https'}://${targetUrl}`;
        }
        await liveClient.call('Page.navigate', { url: targetUrl }, 10000);
        return { ok: true, url: targetUrl };
      }
      if (b.kind === 'reload') {
        await liveClient.call('Page.reload', { ignoreCache: false }, 5000);
      } else if (b.kind === 'mouse') {
        const x = Math.round(Number(b.x || 0));
        const y = Math.round(Number(b.y || 0));
        const button = b.button || 'left';
        if (b.type === 'click') {
          await liveClient.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, 3000);
          await liveClient.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 }, 3000);
          await liveClient.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 }, 3000);
        } else {
          await liveClient.call('Input.dispatchMouseEvent', {
            type: String(b.type || 'mouseMoved'), x, y, button, clickCount: Number(b.clickCount || 1),
          }, 3000);
        }
      } else if (b.kind === 'wheel') {
        await liveClient.call('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: Math.round(Number(b.x || 0)), y: Math.round(Number(b.y || 0)),
          deltaX: Math.round(Number(b.deltaX || 0)), deltaY: Math.round(Number(b.deltaY || 0)),
        }, 3000);
      } else if (b.kind === 'text') {
        await liveClient.call('Input.insertText', { text: String(b.text || '') }, 3000);
      } else if (b.kind === 'key') {
        const key = String(b.key || '');
        const code = String(b.code || '');
        const vk = Number(b.keyCode || 0) || undefined;
        await liveClient.call('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, 3000);
        if (key.length === 1) await liveClient.call('Input.dispatchKeyEvent', { type: 'char', text: key }, 3000);
        await liveClient.call('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, 3000);
      }
      return { ok: true };
    }, { silentBody: true });

  return {
    handleBrowserLiveRoute: router.handle,
  };
}

export function createGeminiEmbedRoutes({
  ROOT_DIR,
  isLoopbackReq,
}) {
  const router = createHttpRouter({ defaultErrorStatus: 500 });

  router
    .jsonGet('/api/gemini/embed', ({ req }) => {
      const extensionDir = path.join(ROOT_DIR, 'extensions', 'gemini-embed');
      return {
        ok: fs.existsSync(path.join(extensionDir, 'manifest.json')),
        extensionDir,
        installPage: 'edge://extensions/',
        isLocal: isLoopbackReq(req),
      };
    })
    .jsonPost('/api/gemini/embed', ({ req, res, body }) => {
      if (!isLoopbackReq(req)) return json(res, 403, { error: '仅本机访问允许打开扩展安装位置' });
      const extensionDir = path.join(ROOT_DIR, 'extensions', 'gemini-embed');
      if (!fs.existsSync(path.join(extensionDir, 'manifest.json'))) return json(res, 404, { error: '未找到 Gemini 内嵌扩展' });
      if (body.action === 'open-folder') {
        const cmd = process.platform === 'win32' ? 'explorer.exe' : (process.platform === 'darwin' ? 'open' : 'xdg-open');
        spawn(cmd, [extensionDir], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        return { ok: true };
      }
      if (body.action === 'open-install-page') {
        if (process.platform === 'darwin') {
          const macCandidates = [
            ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', 'edge://extensions/'],
            ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'chrome://extensions/'],
          ];
          for (const [executable, installPage] of macCandidates) {
            if (!fs.existsSync(executable)) continue;
            spawn(executable, ['--new-window', installPage], { detached: true, stdio: 'ignore' }).unref();
            return { ok: true, installPage };
          }
          return { ok: true, manual: true };
        }
        if (process.platform !== 'win32') return { ok: true, manual: true };
        const candidates = [
          [[process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES].filter(Boolean).map((base) => path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe')), 'edge://extensions/'],
          [[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean).map((base) => path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe')), 'chrome://extensions/'],
        ];
        for (const [paths, installPage] of candidates) {
          const executable = paths.find((item) => fs.existsSync(item));
          if (!executable) continue;
          spawn(executable, ['--new-window', installPage], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
          return { ok: true, installPage };
        }
        return json(res, 404, { error: '未找到 Edge 或 Chrome，请手动打开扩展管理页' });
      }
      return json(res, 400, { error: '不支持的扩展安装操作' });
    }, { silentBody: true });

  return {
    handleGeminiEmbedRoute: router.handle,
  };
}

export function createBrowserRoutes(deps) {
  const live = createBrowserLiveRoutes(deps);
  const embed = createGeminiEmbedRoutes(deps);
  return {
    async handleBrowserRoute(req, res, url, p) {
      if (await live.handleBrowserLiveRoute(req, res, url, p) || res.writableEnded || res.headersSent) {
        return true;
      }
      return embed.handleGeminiEmbedRoute(req, res, url, p);
    },
  };
}
