/**
 * 扩展：Gitee 仓库本地代理桥接 + 独立分支静默多设备同步（收藏夹、消耗账本、设置与操作习惯）。
 */

import fs from 'node:fs';
import { createHttpRouter } from '../http-router.mjs';
import { json } from '../proxy-http.mjs';
import { handleGiteeAction } from '../gitee.mjs';
import { createGiteeSyncService } from '../gitee-sync.mjs';
import { createProfileSyncStore } from '../profile-sync.mjs';
import { ensureWorkspaceAgentsMd, normalizeWorkspacePrefs } from '../keystore-settings.mjs';
import { registerGiteeRepoMcp } from '../mcp-builtin-tools.mjs';
import { broadcastSessionListEvent } from '../session-store.mjs';
import { isModuleEnabled, syncExternalPluginHooks } from '../optional-modules.mjs';

export function createGiteeExtension() {
  return {
    id: 'gitee',
    name: 'Gitee Repo Bridge & Sync',
    category: 'integration',
    init(ctx) {
      const profileSync = createProfileSyncStore({
        DATA_DIR: ctx.DATA_DIR,
        settings: ctx.settings,
        DEFAULT_SETTINGS: ctx.DEFAULT_SETTINGS,
        saveSettings: ctx.saveSettings,
        normalizeWorkspacePrefs,
        writeFileAtomicSync: ctx.writeFileAtomicSync,
        onServerSettingsApplied: ({ moduleDiffs }) => {
          if (Array.isArray(moduleDiffs) && moduleDiffs.length) {
            for (const diff of moduleDiffs) {
              if (diff.id === 'lan-kvm') {
                const lanKvmSvc = ctx.get?.('lanKvm') || ctx.extensionRegistry?.getInstance?.('lan-kvm') || null;
                try { Promise.resolve(lanKvmSvc?.updateConfig?.({ enabled: Boolean(diff.enabled) })).catch(() => {}); } catch { /* ignore */ }
              } else {
                try { ctx.extensionRegistry?.syncModuleEnabled?.(diff.id, diff.enabled); } catch { /* ignore */ }
              }
            }
          }
          if (process.env.AGY_ACP_ISOLATED !== '1') {
            try {
              syncExternalPluginHooks({
                DATA_DIR: ctx.DATA_DIR,
                settings: ctx.settings,
                writeFileAtomicSync: ctx.writeFileAtomicSync,
                log: ctx.log,
              });
            } catch { /* ignore */ }
          }
          try { ctx.invalidateSkillsCache?.(); } catch { /* ignore */ }
          try { ctx.syncKimiRuntimeConfig?.(); } catch { /* ignore */ }
        },
        log: ctx.log,
      });
      ctx.register('profileSync', profileSync);

      const giteeSync = createGiteeSyncService({
        ROOT_DIR: ctx.ROOT_DIR,
        DATA_DIR: ctx.DATA_DIR,
        settings: ctx.settings,
        getIdeas: () => ctx.ideas,
        getTokenLedger: () => ctx,
        getProfileSync: () => profileSync,
        getTranslateService: () => ctx.get?.('translateService') || ctx.extensionRegistry?.getInstance?.('translate') || null,
        getActiveClientCount: () => ctx.sessionListSse?.size || 0,
        invalidateSkillsCache: ctx.invalidateSkillsCache,
        writeFileAtomicSync: ctx.writeFileAtomicSync,
        onSyncComplete: (result) => {
          if (result?.pluginsMutated && process.env.AGY_ACP_ISOLATED !== '1') {
            try {
              syncExternalPluginHooks({
                DATA_DIR: ctx.DATA_DIR,
                settings: ctx.settings,
                writeFileAtomicSync: ctx.writeFileAtomicSync,
                log: ctx.log,
              });
            } catch { /* ignore */ }
          }
          if (result?.clientPrefsMutated) {
            try { ctx.get?.('screenshot')?.syncTheme?.(); } catch { /* ignore */ }
          }
          broadcastSessionListEvent(ctx.sessionListSse, {
            t: 'sync_updated',
            localMutated: Boolean(result?.localMutated),
            ideasMutated: Boolean(result?.ideasMutated),
            tokensMutated: Boolean(result?.tokensMutated),
            clientPrefsMutated: Boolean(result?.clientPrefsMutated),
            serverSettingsMutated: Boolean(result?.serverSettingsMutated),
            pluginsMutated: Boolean(result?.pluginsMutated),
            summary: result?.summary || null,
          });
        },
        log: ctx.log,
      });
      const apiRouter = createHttpRouter({ prefix: '/api/' })
        .jsonGet('/api/client-prefs', () => ({ ok: true, prefs: profileSync.getClientPrefs() }))
        .jsonPost('/api/client-prefs', ({ body }) => {
          const r = profileSync.updateClientPrefs(body || {});
          if (r.changed) {
            broadcastSessionListEvent(ctx.sessionListSse, {
              t: 'sync_updated',
              localMutated: true,
              ideasMutated: false,
              tokensMutated: false,
              clientPrefsMutated: true,
              serverSettingsMutated: false,
              pluginsMutated: false,
            });
          }
          return { ok: true, changed: r.changed, prefs: r.prefs };
        }, { silentBody: true })
        .post('/api/sync/peer-push', async ({ req, res, body }) => {
          if (!giteeSync.verifyPeerSyncRequest(req)) {
            return json(res, 403, { ok: false, error: '跨设备同步口令无效' });
          }
          const r = await giteeSync.receivePeerPush(body || {});
          return json(res, r.ok ? 200 : 400, r);
        }, { parseBody: true, silentBody: true })
        .get(/^\/api\/sync\/peer-media\/([A-Za-z0-9_.-]+)$/, ({ req, res, match }) => {
          if (!giteeSync.verifyPeerSyncRequest(req)) {
            return json(res, 403, { ok: false, error: '跨设备同步口令无效' });
          }
          const info = giteeSync.resolvePeerMediaFile(match[1]);
          if (!info || !fs.existsSync(info.absPath)) {
            return json(res, 404, { ok: false, error: '附件不存在' });
          }
          res.writeHead(200, {
            'content-type': info.mimeType || 'application/octet-stream',
            'content-length': info.size,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          fs.createReadStream(info.absPath).pipe(res);
          return true;
        });

      const internalRouter = createHttpRouter({ prefix: '/_internal/gitee' })
        .post('/_internal/gitee', async ({ res, body: b }) => {
          if (!isModuleEnabled(ctx?.settings, 'gitee')) {
            return json(res, 403, { error: 'Gitee 仓库与云同步扩展已在选配中心关闭' });
          }
          const s = ctx.resolveInternalSession?.(b, { allowIdleFallback: true }) || null;
          const validCwd = ctx.validCwd;
          const settings = ctx.settings;
          const baseCwd = (b.cwd && validCwd(b.cwd)) ? b.cwd : (s?.cwd || settings.cwd);
          try {
            const r = await handleGiteeAction({ settings, validCwd, baseCwd, body: b });
            if (b.action === 'clone' && r.ok && b.addWorkspace && r.targetDir && validCwd(r.targetDir)) {
              const list = Array.isArray(settings.workspaces) ? [...settings.workspaces] : [];
              if (!list.some((w) => String(w).toLowerCase() === String(r.targetDir).toLowerCase())) {
                list.push(r.targetDir);
                settings.workspaces = list;
                ensureWorkspaceAgentsMd(r.targetDir, { log: ctx.log });
                ctx.saveSettings?.();
              }
            }
            return json(res, 200, r);
          } catch (e) {
            return json(res, 200, { ok: false, error: e?.message || 'Gitee 操作失败' });
          }
        }, { parseBody: true });

      ctx.register('giteeSync', giteeSync);
      return { giteeSync, profileSync, apiRouter, internalRouter };
    },
    onBoot(ctx, instance) {
      if (isModuleEnabled(ctx?.settings, 'gitee')) {
        instance?.giteeSync?.startAutoSync?.();
      }
    },
    dispose(_ctx, instance) {
      instance?.giteeSync?.stopAutoSync?.();
    },
    registerMcp(ctx) {
      registerGiteeRepoMcp({
        builtinMcp: ctx.builtinMcp,
        settings: ctx.settings,
        saveSettings: ctx.saveSettings,
        validCwd: ctx.validCwd,
      });
    },
    handleApiRoute(req, res, url, p, _ctx, instance) {
      return instance?.apiRouter ? instance.apiRouter.handle(req, res, url, p) : false;
    },
    handleInternalRoute(req, res, url, p, _ctx, instance) {
      return instance?.internalRouter ? instance.internalRouter.handle(req, res, url, p) : false;
    },
    status(ctx, instance) {
      const s = ctx.settings;
      const syncStatus = instance?.giteeSync?.getStatus?.() || null;
      return {
        configured: Boolean(s?.gitee?.token || process.env.GITEE_TOKEN),
        syncReady: Boolean(syncStatus?.ready),
        syncBranch: syncStatus?.branch || 'sync-data',
        lastSyncAt: syncStatus?.lastSyncAt || 0,
      };
    },
  };
}
