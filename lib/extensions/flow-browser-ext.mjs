/**
 * 扩展：内嵌 Gemini 网页版与 Google Flow 双向桥接。
 * 与 AI 托管浏览器实时投屏（browser-live）完全解耦，独立按需启停。
 */

import path from 'node:path';
import { createFlowBridgeService } from '../apps/bridges/flow-bridge.mjs';
import { createGeminiBridgeService } from '../apps/bridges/gemini-bridge.mjs';
import { createBridgeMuxHandler } from '../apps/bridges/bridge-core.mjs';
import { createGeminiEmbedRoutes } from '../routes-browser.mjs';
import { isModuleEnabled } from '../optional-modules.mjs';

export function createFlowBrowserExtension() {
  return {
    id: 'flow-browser',
    name: 'Gemini & Flow Embed Bridge',
    category: 'browser',
    enabled: (settings) => isModuleEnabled(settings, 'flow-browser'),
    init(ctx) {
      const flowBridge = createFlowBridgeService({
        validCwd: ctx.validCwd,
        settings: ctx.settings,
        resolveInternalSession: (...a) => ctx.resolveInternalSession(...a),
        historyFile: path.join(ctx.DATA_DIR, 'flow-jobs.json'),
        log: ctx.log,
      });
      const geminiBridge = createGeminiBridgeService({
        historyFile: path.join(ctx.DATA_DIR, 'gemini-jobs.json'),
        log: ctx.log,
      });
      const bridgeMux = createBridgeMuxHandler([
        { key: 'flow', core: flowBridge.core },
        { key: 'gemini', core: geminiBridge.core },
      ]);
      const geminiEmbedRoutes = createGeminiEmbedRoutes({
        ROOT_DIR: ctx.ROOT_DIR,
        isLoopbackReq: ctx.isLoopbackReq,
      });
      return { flowBridge, geminiBridge, bridgeMux, geminiEmbedRoutes };
    },
    async handleInternalRoute(req, res, url, p, ctx, inst) {
      if (await inst.flowBridge.handleInternalFlowRoute(req, res, url, p) || res.writableEnded || res.headersSent) {
        return true;
      }
      return inst.geminiBridge.handleInternalGeminiRoute(req, res, url, p);
    },
    async handleApiRoute(req, res, url, p, ctx, inst) {
      if (await inst.bridgeMux.handleApiRoute(req, res, url, p) || res.writableEnded || res.headersSent) {
        return true;
      }
      if (await inst.flowBridge.handleApiFlowRoute(req, res, url, p) || res.writableEnded || res.headersSent) {
        return true;
      }
      if (await inst.geminiBridge.handleApiGeminiRoute(req, res, url, p) || res.writableEnded || res.headersSent) {
        return true;
      }
      return inst.geminiEmbedRoutes.handleGeminiEmbedRoute(req, res, url, p);
    },
    dispose(_ctx, inst) {
      inst?.flowBridge?.closeAll?.();
      inst?.geminiBridge?.closeAll?.();
    },
    status() {
      return { embedReady: true };
    },
  };
}
