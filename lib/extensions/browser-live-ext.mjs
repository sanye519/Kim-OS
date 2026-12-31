/**
 * 扩展：AI 托管浏览器实时投屏（CDP）与远程键鼠接管。
 * 与内嵌 Gemini / Google Flow 网页扩展解耦，支持按需独立启停。
 */

import { createCdpBrowserController } from '../apps/bridges/cdp-browser.mjs';
import { createBrowserLiveRoutes } from '../routes-browser.mjs';
import { isModuleEnabled } from '../optional-modules.mjs';

export function createBrowserLiveExtension() {
  return {
    id: 'browser-live',
    name: 'AI Browser Live',
    category: 'browser',
    enabled: (settings) => isModuleEnabled(settings, 'browser-live'),
    init(ctx) {
      const cdpBrowser = createCdpBrowserController({
        DATA_DIR: ctx.DATA_DIR,
        getBrowserCdpPort: ctx.getBrowserCdpPort,
        hasChromeDevtoolsMcp: ctx.hasChromeDevtoolsMcp,
        log: ctx.log,
        settings: ctx.settings,
      });
      const browserLiveRoutes = createBrowserLiveRoutes({
        settings: ctx.settings,
        getBrowserLiveState: cdpBrowser.getBrowserLiveState,
        browserLiveStatusPayload: cdpBrowser.browserLiveStatusPayload,
        ensureScreencastActive: cdpBrowser.ensureScreencastActive,
        resizeBrowserViewport: cdpBrowser.resizeBrowserViewport,
        stopScreencast: cdpBrowser.stopScreencast,
      });
      return { cdpBrowser, browserLiveRoutes };
    },
    async handleApiRoute(req, res, url, p, _ctx, inst) {
      return inst.browserLiveRoutes.handleBrowserLiveRoute(req, res, url, p);
    },
    async onBoot(ctx, inst) {
      if (ctx.hasChromeDevtoolsMcp?.() && ctx.settings?.browser?.liveStream !== false) {
        inst.cdpBrowser.ensureCdpBrowser({ autoLaunch: true }).catch(() => {});
      }
    },
    dispose(_ctx, inst) {
      inst?.cdpBrowser?.stopAllBrowserEngines?.();
    },
    status(ctx) {
      return { liveStream: ctx.settings?.browser?.liveStream !== false };
    },
  };
}
