/**
 * 扩展：桌面截屏助手（/api/screenshot/*）。
 * 依托 Windows 原生截屏引擎提供全局热键（默认 Alt+A）框选截图、基础标注与一键存入收藏夹能力。
 */

import fs from 'node:fs';
import { createHttpRouter } from '../http-router.mjs';
import { createScreenshotService } from '../apps/screenshot/screenshot.mjs';
import { isModuleEnabled } from '../optional-modules.mjs';
import { broadcastSessionListEvent } from '../session-store.mjs';
import { json } from '../proxy-http.mjs';
import { sendError } from '../util.mjs';

function buildScreenshotRouter(service, ctx) {
  const router = createHttpRouter({
    prefix: '/api/screenshot/',
    defaultErrorStatus: 400,
    fallbackMessage: '截屏助手操作失败',
  });

  router
    .jsonGet('/api/screenshot/status', () => service.getStatus())
    .jsonPost('/api/screenshot/config', async ({ body }) => {
      const status = await service.updateConfig(body || {});
      if (body && body.enabled !== undefined) {
        try { ctx?.get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
        try { ctx?.get?.('giteeSync')?.scheduleDebouncedSync?.('optional-modules'); } catch { /* ignore */ }
      }
      return status;
    }, { silentBody: true })
    .jsonPost('/api/screenshot/trigger', () => service.triggerCapture(), { parseBody: false })
    .get(/^\/api\/screenshot\/capture\/(cap_[a-z0-9]{6,24})$/i, ({ res, match }) => {
      const rec = service.getCaptureFile(match[1]);
      if (!rec) return json(res, 404, { error: '截图已过期或不存在' });
      const stat = fs.statSync(rec.filePath);
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': stat.size,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      });
      fs.createReadStream(rec.filePath).pipe(res);
      return true;
    })
    .jsonPost(/^\/api\/screenshot\/capture\/(cap_[a-z0-9]{6,24})\/dismiss$/i, ({ match }) => ({
      ok: true,
      dismissed: service.dismissCapture(match[1]),
    }), { parseBody: false })
    .post(/^\/api\/screenshot\/capture\/(cap_[a-z0-9]{6,24})\/collect$/i, ({ res, match, body }) => {
      const r = service.collectCaptureToIdeas(match[1], body || {});
      return json(res, r.ok ? 200 : 400, r);
    }, { parseBody: true, silentBody: true })
    .post('/api/screenshot/ocr', async ({ res, body }) => {
      const b = body || {};
      const r = await service.ocrCaptureById(b.captureId, {
        translate: Boolean(b.translate),
        targetLang: String(b.targetLang || ''),
      });
      return json(res, r.ok ? 200 : 400, r);
    }, { parseBody: true, silentBody: true });

  return router;
}

export function createScreenshotExtension() {
  let cachedSvc = null;
  let cachedRouter = null;
  let unsubProfileSync = null;

  return {
    id: 'screenshot',
    name: 'Screenshot Assistant',
    category: 'utility',
    alwaysHandleApi: true,
    enabled: (settings) => isModuleEnabled(settings, 'screenshot'),
    init(ctx) {
      const svc = createScreenshotService({
        ROOT_DIR: ctx.ROOT_DIR,
        DATA_DIR: ctx.DATA_DIR,
        settings: ctx.settings,
        saveSettings: ctx.saveSettings,
        getIdeasService: () => ctx.get?.('ideas') || ctx.ideas || null,
        getTranslateService: () => ctx.get?.('translate') || ctx.translateService || null,
        getUiTheme: () => (ctx.get?.('profileSync')?.getClientPrefs?.()?.uiPrefs?.data?.theme === 'dark' ? 'dark' : 'light'),
        broadcastEvent: (payload) => {
          try {
            if (ctx.sessionListSse) broadcastSessionListEvent(ctx.sessionListSse, payload);
          } catch { /* ignore */ }
        },
        log: ctx.log,
      });
      ctx.register('screenshot', svc);
      cachedSvc = svc;
      cachedRouter = buildScreenshotRouter(svc, ctx);
      return svc;
    },
    async onBoot(ctx, svc) {
      if (typeof unsubProfileSync === 'function') {
        try { unsubProfileSync(); } catch { /* ignore */ }
        unsubProfileSync = null;
      }
      const ps = ctx.get?.('profileSync');
      if (ps && typeof ps.addChangeListener === 'function') {
        unsubProfileSync = ps.addChangeListener(() => {
          try { svc?.syncTheme?.(); } catch { /* ignore */ }
        });
      }
      await svc?.boot?.();
    },
    dispose(_ctx, svc) {
      if (typeof unsubProfileSync === 'function') {
        try { unsubProfileSync(); } catch { /* ignore */ }
        unsubProfileSync = null;
      }
      svc?.dispose?.();
    },
    status(_ctx, svc) {
      if (!svc) return {};
      const st = svc.getStatus();
      return {
        enabled: Boolean(st?.config?.enabled),
        running: Boolean(st?.running),
        state: st?.state || 'stopped',
        hotkey: st?.activeHotkey || st?.config?.hotkey || 'Alt+A',
        hotkeyRegistered: Boolean(st?.hotkeyRegistered),
        hotkeyConflict: Boolean(st?.hotkeyConflict),
      };
    },
    async handleApiRoute(req, res, url, p, ctx, svc) {
      if (!p.startsWith('/api/screenshot/')) return false;
      const service = svc || ctx?.screenshot;
      if (!service) return sendError(res, new Error('截屏助手服务未初始化'), { fallbackMessage: '截屏助手操作失败', fallbackCode: 503 });
      const router = service === cachedSvc && cachedRouter ? cachedRouter : buildScreenshotRouter(service, ctx);
      return router.handle(req, res, url, p);
    },
  };
}
