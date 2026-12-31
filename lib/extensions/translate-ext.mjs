/**
 * 扩展：本机离线翻译 sidecar（Hunyuan-MT-7B / Argos）。
 */

import { createTranslateService } from '../translate.mjs';
import { isModuleEnabled } from '../optional-modules.mjs';

export function createTranslateExtension() {
  return {
    id: 'translate',
    name: 'Offline Translate',
    category: 'utility',
    enabled: (settings) => isModuleEnabled(settings, 'translate'),
    init(ctx) {
      return createTranslateService({
        ROOT_DIR: ctx.ROOT_DIR,
        settings: ctx.settings,
        saveSettings: ctx.saveSettings,
        getSyncPeers: () => ctx.get?.('giteeSync')?.getTranslatePeers?.() || [],
        getLocalSyncAuth: () => {
          const giteeSync = ctx.get?.('giteeSync');
          const status = giteeSync?.getStatus?.();
          const secret = String(ctx.settings?.gitee?.token || ctx.settings?.giteeToken || process.env.GITEE_TOKEN || process.env.Gitee || ctx.settings?.lanKvm?.secretKey || '').trim();
          const deviceId = String(status?.deviceId || '').trim();
          return (secret && deviceId) ? { secret, deviceId } : null;
        },
        onEndpointChanged: () => {
          try { ctx.get?.('giteeSync')?.scheduleDebouncedSync?.('translate-endpoint'); } catch { /* ignore */ }
        },
        log: ctx.log,
      });
    },
    async onBoot(ctx, svc) {
      svc.ensureTranslateSidecar()
        .then((ok) => ctx.log('[translate] sidecar ' + (ok ? 'ready' : 'unavailable')))
        .catch(() => {});
    },
    dispose(ctx, svc) {
      svc?.stopTranslateSidecars?.();
    },
    status(ctx, svc) {
      return svc?.getTranslateRuntimeState?.() || {};
    },
  };
}
