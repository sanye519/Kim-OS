/**
 * 扩展：收藏夹与划词批注收藏（Ideas Scratchpad）。
 * 独立存储与 REST 接口，支持粘贴图片附件，后续可直接对接外部项目看板。
 */

import fs from 'node:fs';
import { createHttpRouter } from '../http-router.mjs';
import { json } from '../proxy-http.mjs';
import { createIdeasService } from '../apps/ideas/ideas.mjs';
import { isModuleEnabled } from '../optional-modules.mjs';

function buildIdeasRouter(svc, ctx) {
  const router = createHttpRouter({ prefix: '/api/ideas', exactPrefix: true });

  router
    .get(/^\/api\/ideas\/media\/((?:iimg_[A-Za-z0-9_-]{6,40}\.(?:png|jpg|jpeg|webp|gif|bmp|avif)|ifile_[A-Za-z0-9_-]{6,40}\.[a-z0-9]{1,12}))$/i, ({ res, url, match }) => {
      const info = svc.resolveMediaFile?.(match[1]);
      if (!info) return json(res, 404, { error: '附件不存在' });
      const headers = {
        'content-type': info.mimeType,
        'content-length': info.size,
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'public, max-age=31536000, immutable',
      };
      if (info.isDocument) {
        const rawName = String(url.searchParams.get('name') || info.fileName).replace(/[\r\n"]/g, '_');
        headers['content-disposition'] = `inline; filename*=UTF-8''${encodeURIComponent(rawName)}`;
      }
      res.writeHead(200, headers);
      fs.createReadStream(info.absPath).pipe(res);
      return true;
    })
    .jsonGet('/api/ideas', ({ url }) => ({
      ok: true,
      items: svc.listIdeas({
        cwd: url.searchParams.get('cwd') || '',
        status: url.searchParams.get('status') || '',
        q: url.searchParams.get('q') || '',
      }),
      stats: svc.stats(),
    }))
    .post('/api/ideas', ({ res, body }) => {
      const r = svc.createIdea(body || {});
      if (!r.ok) return json(res, r.code === 'persist_failed' ? 500 : 400, r);
      return json(res, 200, { ok: true, item: r.item, stats: svc.stats() });
    }, { parseBody: true, silentBody: true })
    .patch(/^\/api\/ideas\/([A-Za-z0-9_-]{4,64})$/, ({ res, match, body }) => {
      const r = svc.updateIdea(match[1], body || {});
      if (!r.ok) return json(res, r.code === 'persist_failed' ? 500 : (r.error === '收藏不存在' ? 404 : 400), r);
      return json(res, 200, { ok: true, item: r.item, stats: svc.stats() });
    }, { parseBody: true, silentBody: true })
    .delete(/^\/api\/ideas\/([A-Za-z0-9_-]{4,64})$/, ({ res, match }) => {
      const r = svc.deleteIdea(match[1]);
      if (!r.ok) return json(res, r.code === 'persist_failed' ? 500 : 404, r);
      return json(res, 200, { ok: true, id: r.id, stats: svc.stats() });
    });

  return router;
}

export function createIdeasExtension() {
  let cachedSvc = null;
  let cachedRouter = null;

  return {
    id: 'ideas',
    name: 'Ideas Scratchpad',
    category: 'productivity',
    enabled: (settings) => isModuleEnabled(settings, 'ideas'),
    init(ctx) {
      const svc = createIdeasService({
        DATA_DIR: ctx.DATA_DIR,
        writeFileAtomicSync: ctx.writeFileAtomicSync,
        settings: ctx.settings,
        log: ctx.log,
      });
      ctx.register('ideas', svc);
      cachedSvc = svc;
      cachedRouter = buildIdeasRouter(svc, ctx);
      return svc;
    },
    async handleApiRoute(req, res, url, p, ctx, instance) {
      const svc = instance || ctx?.ideas;
      if (!svc) return false;
      const router = svc === cachedSvc && cachedRouter ? cachedRouter : buildIdeasRouter(svc, ctx);
      return router.handle(req, res, url, p);
    },
    status(ctx, instance) {
      const svc = instance || ctx?.ideas;
      return svc?.stats?.() || { total: 0, open: 0 };
    },
  };
}
