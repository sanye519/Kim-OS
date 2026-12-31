/**
 * 扩展：Office 文档套件（OnlyOffice Document Server 集成、居中弹窗编辑、AI 批量修改与本机一键安装）。
 */

import { createOfficeSuiteService } from '../apps/office/office-suite.mjs';
import { createOfficeRoutes } from '../routes-office.mjs';
import { createBtwService } from '../btw-service.mjs';
import { registerOfficeSuiteMcp } from '../mcp-builtin-tools.mjs';
import { isModuleEnabled } from '../optional-modules.mjs';

export function createOfficeSuiteExtension() {
  return {
    id: 'office-suite',
    name: 'Office 文档套件',
    category: 'productivity',
    enabled: (settings) => isModuleEnabled(settings, 'office-suite'),
    init(ctx) {
      const service = createOfficeSuiteService({
        ROOT_DIR: ctx.ROOT_DIR,
        DATA_DIR: ctx.DATA_DIR,
        settings: ctx.settings,
        saveSettings: ctx.saveSettings,
        log: ctx.log,
      });
      let btwSvc = null;
      const getBtwService = () => {
        if (ctx.get?.('btwService')) return ctx.get('btwService');
        if (!btwSvc) {
          btwSvc = createBtwService({
            DATA_DIR: ctx.DATA_DIR,
            settings: ctx.settings,
            panelSessions: ctx.panelSessions,
            ensureSessionLoaded: ctx.ensureSessionLoaded,
            getAgent: ctx.getAgent,
            parseCustomModel: ctx.parseCustomModel,
            openUpstreamStream: ctx.openUpstreamStream,
            resolveAllowedWorkspaceCwd: ctx.resolveAllowedWorkspaceCwd,
            resolveSessionHarness: ctx.resolveSessionHarness,
            purgeAgyConversation: ctx.purgeAgyConversation,
            recordTokenUsage: ctx.recordTokenUsage,
            subagentPerms: ctx.subagentPerms,
            log: ctx.log,
          });
        }
        return btwSvc;
      };
      const routes = createOfficeRoutes({
        officeSuite: service,
        settings: ctx.settings,
        documentPreview: typeof ctx.buildAttachmentPreviewData === 'function'
          ? { buildAttachmentPreviewData: ctx.buildAttachmentPreviewData }
          : null,
        btwService: new Proxy({}, { get: (_t, prop) => (...args) => getBtwService()[prop](...args) }),
        parseCustomModel: ctx.parseCustomModel,
        serverPort: Number(ctx.CFG?.port || 7791),
      });
      return { service, handleOfficeRoute: routes.handleOfficeRoute };
    },
    registerMcp(ctx, inst) {
      registerOfficeSuiteMcp({
        builtinMcp: ctx.builtinMcp,
        officeSuite: inst.service,
        settings: ctx.settings,
        validCwd: ctx.validCwd,
      });
    },
    async handleApiRoute(req, res, url, p, _ctx, inst) {
      return inst.handleOfficeRoute(req, res, url, p);
    },
    status(_ctx, inst) {
      return inst?.service?.getStatus?.() || {};
    },
  };
}
