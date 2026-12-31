/**
 * 扩展：局域网无界键鼠与剪贴板共享（/api/lan-kvm/*）。
 * 通过局域网主动扫描 + 弹窗同意 + RSA-2048 密钥协商与 AES-256/HMAC-SHA256 加密互联，支持边缘穿越键鼠控制与剪贴板同步。
 */

import { createHttpRouter } from '../http-router.mjs';
import { createLanKvmService } from '../apps/lan-kvm/lan-kvm.mjs';
import { isModuleEnabled } from '../optional-modules.mjs';
import { broadcastSessionListEvent } from '../session-store.mjs';
import { sendError } from '../util.mjs';

function buildLanKvmRouter(service, ctx) {
  const router = createHttpRouter({
    prefix: '/api/lan-kvm/',
    defaultErrorStatus: 400,
    fallbackMessage: '键鼠共享操作失败',
  });

  router
    .jsonGet('/api/lan-kvm/status', ({ url }) => service.getStatus({ revealKey: url.searchParams.get('reveal') === '1' }))
    .jsonPost('/api/lan-kvm/config', async ({ body }) => {
      const status = await service.updateConfig(body || {});
      if (body && body.enabled !== undefined) {
        try { ctx?.get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
        try { ctx?.get?.('giteeSync')?.scheduleDebouncedSync?.('optional-modules'); } catch { /* ignore */ }
      }
      return status;
    }, { silentBody: true })
    .jsonPost('/api/lan-kvm/scan', () => service.scanPeers(), { parseBody: false })
    .jsonPost('/api/lan-kvm/pair', ({ body }) => service.requestPair(body || {}), { silentBody: true })
    .jsonPost('/api/lan-kvm/pair-respond', ({ body }) => service.respondPair(body?.requestId, body?.accept), { silentBody: true })
    .jsonPost('/api/lan-kvm/unpair', ({ body }) => service.unpairPeer(body?.deviceId), { silentBody: true })
    .jsonPost('/api/lan-kvm/layout', ({ body }) => service.updateLayout(body || {}), { silentBody: true })
    .jsonPost('/api/lan-kvm/connect', ({ body }) => service.connectManualPeer(body?.host, body?.port), { silentBody: true })
    .jsonPost('/api/lan-kvm/peer-remove', ({ body }) => service.removeManualPeer(body?.host, body?.port), { silentBody: true })
    .jsonPost('/api/lan-kvm/release', () => service.releaseControl(), { parseBody: false });

  return router;
}

export function createLanKvmExtension() {
  let cachedSvc = null;
  let cachedRouter = null;

  return {
    id: 'lan-kvm',
    name: 'LAN KVM',
    category: 'utility',
    alwaysHandleApi: true,
    enabled: (settings) => isModuleEnabled(settings, 'lan-kvm'),
    init(ctx) {
      const svc = createLanKvmService({
        ROOT_DIR: ctx.ROOT_DIR,
        DATA_DIR: ctx.DATA_DIR,
        settings: ctx.settings,
        saveSettings: ctx.saveSettings,
        broadcastEvent: (payload) => {
          try {
            if (ctx.sessionListSse) broadcastSessionListEvent(ctx.sessionListSse, payload);
          } catch { /* ignore */ }
        },
        log: ctx.log,
      });
      ctx.register('lanKvm', svc);
      cachedSvc = svc;
      cachedRouter = buildLanKvmRouter(svc, ctx);
      return svc;
    },
    async onBoot(_ctx, svc) { await svc?.boot?.(); },
    dispose(_ctx, svc) { svc?.dispose?.(); },
    status(_ctx, svc) {
      if (!svc) return {};
      const st = svc.getStatus();
      return {
        enabled: Boolean(st?.config?.enabled),
        running: Boolean(st?.running),
        state: st?.state || 'stopped',
        peersCount: Array.isArray(st?.peers) ? st.peers.length : 0,
      };
    },
    async handleApiRoute(req, res, url, p, ctx, svc) {
      if (!p.startsWith('/api/lan-kvm/')) return false;
      const service = svc || ctx?.lanKvm;
      if (!service) return sendError(res, new Error('键鼠共享服务未初始化'), { fallbackMessage: '键鼠共享操作失败', fallbackCode: 503 });
      const router = service === cachedSvc && cachedRouter ? cachedRouter : buildLanKvmRouter(service, ctx);
      return router.handle(req, res, url, p);
    },
  };
}
