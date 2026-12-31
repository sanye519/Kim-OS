import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { applyChildProxyEnv, json, redactProxyUrl } from './proxy-http.mjs';
import { resolveSpawnCommand } from './util.mjs';
import { extractAgyAuthCode, probeAgyCallback } from './agy-oauth.mjs';
import {
  pollOpenDesignDeviceAuthorization,
  startOpenDesignDeviceAuthorization,
} from './quota-opendesign.mjs';
import { getActiveHarnessId } from './harness.mjs';

export function registerAdminAuthQuotaRoutes(router, {
  DEFAULT_SETTINGS,
  defaultAgyExe,
  settings,
  saveSettings,
  publicSettings,
  formatAcpModels,
  resolveEffectiveAcpModels,
  log,
  detectAgyExeAvailable,
  normalizeGoogleAccounts,
  bustModelCaches,
  bustWarmSessions,
  restartAllAgents,
  clearAgyLocalCredentials,
  syncAgyTokenStores,
  detectGoogleAiEmail,
  agents,
  getAgent,
  pendingAgyCliLogins,
  fetchGoogleQuota,
  fetchCustomProvidersQuota,
  rawHttpJson,
  openUpstreamStream = null,
  resolveEffectiveProxyUrl = null,
  emptyUsageBucket,
  buildGatewayUsageStats,
} = {}) {
  const pendingOpenDesignLogins = new Map();
  const finishAgyLoginSuccess = async () => {
    settings.account = { ...DEFAULT_SETTINGS.account, ...(settings.account || {}), loggedOut: false };
    saveSettings();
    await syncAgyTokenStores().catch(() => {});
    const detectedEmail = detectGoogleAiEmail();
    if (detectedEmail) {
      settings.account.email = detectedEmail;
      saveSettings();
    }
    bustModelCaches();
    await restartAllAgents({ resetSessions: true }).catch((e) => {
      log?.('[agy-login:restart]', e?.message || String(e));
    });
  };

  function extractAgyLoginErrorLine(rawOutput, exitCode) {
    const lines = String(rawOutput || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => !/^https:\/\/accounts\.google\.com\//i.test(l))
      .filter((l) => !/^(?:Open this link in a browser|Then paste the authorization code|Or, paste the authorization code|Waiting for you to sign in)/i.test(l));
    if (lines.length) return lines.slice(-2).join(' | ').slice(0, 260);
    return `授权失败 (exit=${exitCode})`;
  }

  router
    .jsonPost('/api/quota/opendesign/device/start', async ({ res }) => {
      if (typeof rawHttpJson !== 'function') return json(res, 503, { ok: false, error: '配额服务未就绪' });
      try {
        const now = Date.now();
        for (const [k, v] of pendingOpenDesignLogins) {
          if (now - v.createdAt > 15 * 60 * 1000) pendingOpenDesignLogins.delete(k);
        }
        const device = await startOpenDesignDeviceAuthorization(rawHttpJson);
        const loginId = crypto.randomUUID().slice(0, 8);
        pendingOpenDesignLogins.set(loginId, {
          ...device,
          createdAt: now,
          lastPollAt: 0,
        });
        return json(res, 200, {
          ok: true,
          loginId,
          activationUrl: device.activationUrl,
          userCode: device.userCode,
          expiresAt: device.expiresAt,
          pollIntervalSeconds: device.pollIntervalSeconds,
        });
      } catch (e) {
        return json(res, 502, { ok: false, error: e?.message || 'OpenDesign 授权发起失败，请稍后重试' });
      }
    }, { parseBody: false })
    .jsonGet('/api/quota/opendesign/device/status', async ({ res, url }) => {
      if (typeof rawHttpJson !== 'function') return json(res, 503, { ok: false, error: '配额服务未就绪' });
      const loginId = String(url.searchParams.get('loginId') || '').trim();
      const pending = pendingOpenDesignLogins.get(loginId);
      if (!pending) return json(res, 200, { ok: false, status: 'expired', error: '授权会话不存在或已过期，请重新发起' });
      const expiresAtMs = Date.parse(pending.expiresAt || '');
      const isExpired = Number.isFinite(expiresAtMs)
        ? Date.now() > expiresAtMs
        : (Date.now() - pending.createdAt > 10 * 60 * 1000);
      if (isExpired) {
        pendingOpenDesignLogins.delete(loginId);
        return json(res, 200, { ok: false, status: 'expired', error: '授权已超时，请重新发起' });
      }
      const minGapMs = Math.max(1, Number(pending.pollIntervalSeconds) || 2) * 1000;
      if (Date.now() - pending.lastPollAt < minGapMs - 150) {
        return json(res, 200, { ok: true, status: 'pending' });
      }
      pending.lastPollAt = Date.now();
      try {
        const r = await pollOpenDesignDeviceAuthorization(rawHttpJson, pending);
        if (r.status === 'approved') {
          settings.openDesignAuth = {
            controlKey: r.controlKey,
            runtimeKey: r.runtimeKey,
            email: r.email,
            updatedAt: Date.now(),
          };
          saveSettings();
          pendingOpenDesignLogins.delete(loginId);
          return json(res, 200, { ok: true, status: 'approved', email: r.email });
        }
        if (r.status === 'pending') return json(res, 200, { ok: true, status: 'pending' });
        pendingOpenDesignLogins.delete(loginId);
        return json(res, 200, { ok: false, status: 'expired', error: r.error || '授权已失效，请重新发起' });
      } catch (e) {
        // 单次轮询网络抖动不终止授权，下次轮询继续
        log('[quota:opendesign-device]', e?.message || String(e));
        return json(res, 200, { ok: true, status: 'pending' });
      }
    })
    .jsonPost('/api/quota/opendesign/device/cancel', async ({ res, body }) => {
      pendingOpenDesignLogins.delete(String(body?.loginId || '').trim());
      return json(res, 200, { ok: true });
    }, { silentBody: true })
    .jsonPost('/api/quota/opendesign/disconnect', async ({ res }) => {
      settings.openDesignAuth = { controlKey: '', runtimeKey: '', email: '', updatedAt: Date.now() };
      saveSettings();
      return json(res, 200, { ok: true });
    }, { parseBody: false })
    .jsonGet('/api/quota', async ({ res, url }) => {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const gatewayUsage = buildGatewayUsageStats();
      const activeH = getActiveHarnessId(settings);
      const ag = agents.get(`${activeH}:${path.resolve(settings.cwd)}`)
        || [...agents.values()].find((a) => a.harness === activeH)
        || [...agents.values()][0]
        || null;
      let acpModels = ag?.caps?.models?.length ? formatAcpModels(ag.caps.models) : [];
      // 逐项超时兜底：任一渠道挂起只影响它自己那一项，其余照常返回，避免整个配额面板一直转圈。
      const QUOTA_ITEM_TIMEOUT_MS = 8000;
      const QUOTA_TIMEOUT_TEXT = '额度查询超时（8 秒），请稍后重试';
      const quotaErrText = (e) => (String(e?.message || '') === 'timeout'
        ? QUOTA_TIMEOUT_TEXT
        : (e?.message || '额度查询失败'));
      const withQuotaTimeout = (promise, onFail) => {
        let timer = null;
        return Promise.race([
          Promise.resolve(promise).catch((e) => onFail(e)),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(onFail(new Error('timeout'))), QUOTA_ITEM_TIMEOUT_MS);
          }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
      };
      const [googleQuota, providerResults] = await Promise.all([
        withQuotaTimeout(
          fetchGoogleQuota(acpModels, { force: forceRefresh }),
          (e) => ({ connected: false, groups: [], email: '', error: quotaErrText(e) }),
        ),
        fetchCustomProvidersQuota(settings.customProviders, {
          force: forceRefresh,
          timeoutMs: QUOTA_ITEM_TIMEOUT_MS - 400,
          timeoutText: QUOTA_TIMEOUT_TEXT,
        }),
      ]);
      acpModels = await withQuotaTimeout(resolveEffectiveAcpModels(ag, { force: forceRefresh }), () => acpModels);
      const pub = publicSettings();
      return json(res, 200, {
        account: pub.account,
        agyInstalled: pub.agyInstalled,
        googleAccounts: pub.googleAccounts,
        activeGoogleAccountId: pub.activeGoogleAccountId,
        gateway: gatewayUsage,
        acpModels: acpModels.map((m) => ({ id: m.id, name: m.displayName || m.name })),
        googleQuota,
        providers: (Array.isArray(providerResults) ? providerResults : []).map((item) => ({
          ...item,
          tokenUsage: gatewayUsage.byProvider?.[item.id] || emptyUsageBucket(),
        })),
        fetchedAt: Date.now(),
      });
    })
    .jsonPost('/api/google-account/agy-login', async ({ res, body }) => {
      const mode = String(body.mode || 'cli-url').trim();
      if (!detectAgyExeAvailable()) {
        return json(res, 400, {
          ok: false,
          agyInstalled: false,
          installCmd: process.platform === 'win32'
            ? 'irm https://antigravity.google/cli/install.ps1 | iex'
            : 'curl -fsSL https://antigravity.google/cli/install.sh | sh',
          error: `本机未找到 agy CLI (${settings.agyExe})。`,
        });
      }

      if (mode === 'cli-url') {
        // Launch `agy acp --login` with SSH_CONNECTION hint so agy prints the authorization URL
        // for the current remote/local browser device instead of only opening on the host desktop.
        const exe = settings.agyExe || defaultAgyExe();
        const env = { ...process.env, SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0' };
        // 登录前强制新鲜探测有效代理：优先活配置 → 系统代理 → 7890/7897/10809 等常见本地端口 → 无本地端口按直连/TUN
        const effectiveProxy = typeof resolveEffectiveProxyUrl === 'function'
          ? await resolveEffectiveProxyUrl({ forceRefresh: true })
          : String(settings.proxy || '').trim();
        applyChildProxyEnv(env, effectiveProxy, settings.proxyScope, { includeAllProxy: true });
        try {
          const loginId = crypto.randomUUID().slice(0, 8);
          // 回调页可用性探测与登录进程并行，经同一上游代理/直连通道发送避免纯 HTTP 代理下误判不可达
          const proxyAwareFetch = typeof openUpstreamStream === 'function'
            ? async (targetUrl, opts = {}) => {
                const upstreamRes = await openUpstreamStream(targetUrl, {
                  method: opts.method || 'GET',
                  headers: opts.headers || {},
                  timeoutMs: 4000,
                  signal: opts.signal || null,
                });
                const loc = String(upstreamRes.headers?.location || '');
                try { upstreamRes.resume(); } catch {}
                return {
                  status: upstreamRes.statusCode || 0,
                  headers: { get: (k) => (String(k || '').toLowerCase() === 'location' ? loc : '') },
                };
              }
            : globalThis.fetch;
          const callbackProbe = probeAgyCallback({ timeoutMs: 4000, fetchImpl: proxyAwareFetch })
            .catch(() => ({ ok: false, looping: false, status: 0, location: '' }));
          const spec = resolveSpawnCommand(exe, ['acp', '--login']);
          // 清理此前残留在内存中的旧登录进程，避免多次点击残留孤儿进程引发状态串台
          for (const [oldId, oldEntry] of pendingAgyCliLogins.entries()) {
            if (!oldEntry?.proc || oldEntry.proc.killed || oldEntry.exited || (Date.now() - (oldEntry.createdAt || 0)) > 15 * 60 * 1000) {
              pendingAgyCliLogins.delete(oldId);
            }
          }
          const proc = spawn(spec.command, spec.args, {
            cwd: settings.cwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          });
          const pendingEntry = { proc, createdAt: Date.now(), proxy: effectiveProxy || '', postUrlOut: '', exited: false };
          const result = await new Promise((resolve) => {
            let buf = '';
            let settled = false;
            const finish = (obj) => {
              if (settled) return;
              settled = true;
              resolve(obj);
            };
            const timer = setTimeout(() => {
              const m = buf.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i);
              if (m) {
                pendingAgyCliLogins.set(loginId, pendingEntry);
                finish({ ok: true, channel: 'agy-cli', loginId, authUrl: m[0], needsCode: true });
              } else {
                try { proc.kill(); } catch {}
                finish({ ok: false, error: '等待 agy 登录确认链接超时' });
              }
            }, 8000);
            const onChunk = (chunk) => {
              const txt = chunk.toString('utf8');
              if (settled) {
                pendingEntry.postUrlOut += txt;
                return;
              }
              buf += txt;
              const m = buf.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i);
              if (m) {
                clearTimeout(timer);
                pendingAgyCliLogins.set(loginId, pendingEntry);
                finish({ ok: true, channel: 'agy-cli', loginId, authUrl: m[0], needsCode: true });
              }
            };
            proc.stdout.on('data', onChunk);
            proc.stderr.on('data', onChunk);
            proc.on('close', (code) => {
              clearTimeout(timer);
              pendingEntry.exited = true;
              pendingAgyCliLogins.delete(loginId);
              if (settled) return;
              const m = buf.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i);
              if (code === 0) finish({ ok: true, channel: 'agy-cli', completed: true });
              else finish({ ok: false, error: m ? `请先完成授权：${m[0]}` : extractAgyLoginErrorLine(buf, code) });
            });
            proc.on('error', (err) => {
              clearTimeout(timer);
              pendingEntry.exited = true;
              pendingAgyCliLogins.delete(loginId);
              finish({ ok: false, error: err.message });
            });
          });
          const callbackProbeResult = await callbackProbe;
          if (result.completed) await finishAgyLoginSuccess();
          return json(res, result.ok ? 200 : 400, {
            ...result,
            callbackLooping: Boolean(callbackProbeResult?.looping),
            callbackReachable: Boolean(callbackProbeResult?.ok),
            settings: publicSettings(),
          });
        } catch (e) {
          return json(res, 500, { ok: false, error: `启动 agy 登录失败: ${e.message}` });
        }
      }

      const methodId = String(body.methodId || 'oauth-personal').trim();
      try {
        const agent = await getAgent(settings.cwd);
        const authRes = await agent.conn.agent.request('authenticate', { methodId }, { timeout: 90000 });
        await finishAgyLoginSuccess();
        return json(res, 200, { ok: true, authRes, settings: publicSettings() });
      } catch (e) {
        return json(res, 500, { ok: false, agyInstalled: true, error: `agy 认证失败: ${e?.message || e}` });
      }
    }, { silentBody: true })
    .jsonGet('/api/google-account/agy-login/session', async ({ res, url }) => {
      const loginId = String(url.searchParams.get('loginId') || '').trim();
      if (!loginId) return json(res, 200, { ok: true, alive: false });
      const pending = pendingAgyCliLogins.get(loginId);
      const alive = Boolean(pending && pending.proc && !pending.proc.killed && !pending.exited && pending.proc.exitCode === null);
      // 顺手清掉已死的会话，避免内存里堆积
      if (pending && !alive) pendingAgyCliLogins.delete(loginId);
      return json(res, 200, { ok: true, alive });
    })
    .jsonPost('/api/google-account/agy-login/code', async ({ res, body }) => {
      const loginId = String(body.loginId || '').trim();
      const parsedCode = extractAgyAuthCode(body.code || '');
      const code = parsedCode ? parsedCode.code : '';
      const pending = pendingAgyCliLogins.get(loginId);
      if (!pending || !pending.proc || pending.proc.killed || pending.exited || pending.proc.exitCode !== null) {
        pendingAgyCliLogins.delete(loginId);
        return json(res, 404, { ok: false, sessionClosed: true, error: '该 CLI 登录会话已失效，请重新发起登录' });
      }
      if (!code) return json(res, 400, { ok: false, error: '未识别到授权码：请粘贴 4/ 开头的授权码，或直接粘贴地址栏整条回调链接' });
      const doneRes = await new Promise((resolve) => {
        let out = String(pending.postUrlOut || '');
        let settled = false;
        const finish = (obj) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(obj);
        };
        const timer = setTimeout(() => {
          try { pending.proc.kill(); } catch {}
          pendingAgyCliLogins.delete(loginId);
          log?.('[agy-login:code]', `timeout proxy=${redactProxyUrl(pending.proxy || '') || 'direct'}`, out.trim().slice(-160));
          finish({ ok: false, sessionClosed: true, error: '验证授权码超时，请检查代理网络后重新发起登录' });
        }, 25000);
        const onData = (c) => { out += c.toString('utf8'); };
        pending.proc.stdout.on('data', onData);
        pending.proc.stderr.on('data', onData);
        // 必须监听 'close' 而非 'exit'，确保 Windows 下 stdout/stderr 报错输出完全排空后再取错误信息
        pending.proc.once('close', (exitCode) => {
          pending.exited = true;
          pendingAgyCliLogins.delete(loginId);
          if (exitCode === 0) {
            finish({ ok: true });
          } else {
            const errLine = extractAgyLoginErrorLine(out, exitCode);
            log?.('[agy-login:code]', `exit=${exitCode} proxy=${redactProxyUrl(pending.proxy || '') || 'direct'}`, errLine);
            finish({ ok: false, sessionClosed: true, error: errLine });
          }
        });
        try {
          pending.proc.stdin.write(code + '\n');
          pending.proc.stdin.end();
        } catch (e) {
          pendingAgyCliLogins.delete(loginId);
          finish({ ok: false, sessionClosed: true, error: e.message });
        }
      });
      if (doneRes.ok) await finishAgyLoginSuccess();
      return json(res, doneRes.ok ? 200 : 400, { ...doneRes, settings: publicSettings() });
    }, { silentBody: true })
    .jsonPost('/api/google-account/logout', async ({ res, body }) => {
      let agyLogoutNote = '';
      if (detectAgyExeAvailable() && agents.size > 0) {
        try {
          const ag = agents.get(`agy:${path.resolve(settings.cwd)}`)
            || [...agents.values()].find((a) => a.harness === 'agy')
            || null;
          if (ag?.alive && ag.conn) {
            const sNew = await ag.conn.agent.request('session/new', { cwd: ag.cwd, mcpServers: [] }, { timeout: 8000 }).catch(() => null);
            if (sNew?.sessionId) {
              await ag.conn.agent.request('session/prompt', {
                sessionId: sNew.sessionId,
                prompt: [{ type: 'text', text: '/logout' }],
              }, { timeout: 6000 }).catch(() => {});
              agyLogoutNote = '已通知 agy 会话退出';
            }
          }
        } catch { /* ignore */ }
      }

      const curId = settings.activeGoogleAccountId;
      if (body.removeSaved && curId) {
        settings.googleAccounts = normalizeGoogleAccounts(settings.googleAccounts).filter((g) => g.id !== curId);
      }
      settings.activeGoogleAccountId = '';
      settings.account = {
        ...DEFAULT_SETTINGS.account,
        ...(settings.account || {}),
        email: '',
        loggedOut: true,
      };
      saveSettings();

      if (body.clearLocalCreds !== false) {
        await clearAgyLocalCredentials();
      }
      bustModelCaches();
      bustWarmSessions();
      await restartAllAgents();

      return json(res, 200, {
        ok: true,
        agyInstalled: detectAgyExeAvailable(),
        agyLogoutNote,
        settings: publicSettings(),
      });
    }, { silentBody: true });
}
