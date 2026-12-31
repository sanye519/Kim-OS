import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  BASE_URL,
  PORT,
  ROOT_DIR,
  SMOKE_INTERNAL_TOKEN,
  buildTempFixture,
  fetchJson,
  findFreePort,
  stopChild,
  waitForCondition,
  waitForHealth,
  withTempDir,
  writeMockAcpBinary,
} from './helpers.mjs';
import { toKimiModelAlias } from '../../lib/kimi-config.mjs';
import {
  isAllowedHostHeader,
  isCrossSiteRequest,
  isLoopbackReq,
  resolveAllowedCorsOrigin,
} from '../../lib/static-server.mjs';
import { getDriver, listDrivers, normalizeDriverId, resolveDriverForModel } from '../../lib/drivers/index.mjs';
import { createAcpProcessPool } from '../../lib/acp-process-pool.mjs';

export async function runLiveSmoke() {
  const fixture = buildTempFixture();
  const child = spawn(process.execPath, [path.join(ROOT_DIR, 'server.mjs')], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      AGY_ACP_PORT: String(PORT),
      AGY_ACP_ISOLATED: '1',
      AGY_ACP_DATA_DIR: fixture.dataDir,
      AGY_AUTH_DISABLED: '1',
      AGY_INTERNAL_TOKEN: SMOKE_INTERNAL_TOKEN,
      GITEE_TOKEN: '',
      Gitee: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf += d.toString(); if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000); });

  try {
    const health = await waitForHealth(15000);
    assert.equal(health.ok, true, '/health ok');
    assert.ok(Array.isArray(health.runtime?.adapters) && health.runtime.adapters.length === 2, '/health exposes 2 RuntimeAdapter entries (agy + kimi)');
    assert.ok(Array.isArray(health.extensions) && health.extensions.length >= 5, '/health exposes registered heavy extension statuses');

    // 1. Static shell, zero-build virtual bundles, auto-injected asset fingerprints & cross-session search API
    const homeRes = await fetch(`${BASE_URL}/`);
    const homeHtml = await homeRes.text();
    assert.equal(homeRes.status, 200, '/ status 200');
    assert.equal(homeRes.headers.get('x-frame-options'), 'SAMEORIGIN', '/ sets X-Frame-Options');
    assert.equal(homeRes.headers.get('x-content-type-options'), 'nosniff', '/ sets X-Content-Type-Options');
    const unauthInternal = await fetchJson('/_internal/flow/status', { method: 'POST', omitInternalToken: true, headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(unauthInternal.status, 403, '/_internal/* rejects missing internal token');
    const originInternal = await fetchJson('/_internal/flow/status', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' });
    assert.equal(originInternal.status, 403, '/_internal/* rejects browser Origin header');
    assert.ok(homeHtml.length > 500, '/ html non-empty');
    assert.ok(/href="\/bundle\/dsh\.css\?v=[0-9a-f]{12}"/.test(homeHtml), '/ serves zero-build virtual CSS bundle');
    assert.ok(/src="\/bundle\/dsh\.js\?v=[0-9a-f]{12}"/.test(homeHtml), '/ serves zero-build virtual JS bundle');
    const lazySettingsMatch = /data-lazy-src="(\/bundle\/dsh--lazy-settings\.js\?v=[0-9a-f]{12}|\/dsh-settings\.js\?v=[0-9a-z]+-[0-9a-z]+)"/.exec(homeHtml);
    assert.ok(lazySettingsMatch, '/ registers fingerprinted lazy settings bundle');
    const lazySettingsRes = await fetch(`${BASE_URL}${lazySettingsMatch[1]}`);
    const lazySettingsTxt = await lazySettingsRes.text();
    assert.equal(lazySettingsRes.status, 200, `${lazySettingsMatch[1]} status 200`);
    assert.ok(lazySettingsRes.headers.get('cache-control')?.includes('immutable'), 'lazy settings bundle is immutable cached');
    assert.ok(lazySettingsTxt.includes('createSettingsController'), 'lazy settings bundle contains settings controller');
    assert.ok(/data-lazy-src="\/bundle\/dsh--lazy-officeSuite\.js\?v=[0-9a-f]{12}"/.test(homeHtml) || /data-lazy-src="\/apps\/dsh-office\.js\?v=[0-9a-z]+-[0-9a-z]+"/.test(homeHtml), '/ auto-injects version fingerprint for lazy script tags');
    const globalSearchEmpty = await fetchJson('/api/sessions/search?q=nonexistent_probe_xyz');
    assert.equal(globalSearchEmpty.status, 200, '/api/sessions/search returns 200');
    assert.deepEqual(globalSearchEmpty.body.groups, [], '/api/sessions/search returns empty groups when nothing matches');

    const bundledStyleUrls = [...homeHtml.matchAll(/<link\s+rel="stylesheet"\s+href="(\/[^"]+)"/gi)].map((m) => m[1]);
    assert.ok(bundledStyleUrls.some((u) => u.startsWith('/bundle/dsh.css?v=')), 'bundled HTML links /bundle/dsh.css');
    for (const cssUrl of bundledStyleUrls) {
      const r = await fetch(`${BASE_URL}${cssUrl}`);
      const txt = await r.text();
      assert.equal(r.status, 200, `${cssUrl} status 200`);
      assert.ok(txt.length > 100, `${cssUrl} non-empty`);
    }

    const bundledScriptUrls = [...homeHtml.matchAll(/<script\s+src="(\/[^"]+)"/gi)].map((m) => m[1]);
    assert.equal(bundledScriptUrls.length, 1, 'bundled HTML collapses eager scripts into 1 virtual bundle');
    for (const srcUrl of bundledScriptUrls) {
      const r = await fetch(`${BASE_URL}${srcUrl}`);
      const txt = await r.text();
      assert.equal(r.status, 200, `${srcUrl} status 200`);
      assert.ok(r.headers.get('cache-control')?.includes('immutable'), `${srcUrl} is immutable cached`);
      assert.ok(txt.length > 10000, `${srcUrl} non-empty`);
    }

    // Escape hatch ?nobundle=1 still serves individual fingerprinted modules
    const rawHomeHtml = await (await fetch(`${BASE_URL}/?nobundle=1`)).text();
    assert.ok(/\/shared\/20-stream-store\.js\?v=[0-9a-z]+-[0-9a-z]+/.test(rawHomeHtml), '/?nobundle=1 auto-injects mtime+size version fingerprint for individual scripts');
    assert.ok(/data-lazy-src="\/dsh-settings\.js\?v=[0-9a-z]+-[0-9a-z]+"/.test(rawHomeHtml), '/?nobundle=1 preserves individual fingerprinted lazy settings scripts');
    const rawStyleUrls = [...rawHomeHtml.matchAll(/<link\s+rel="stylesheet"\s+href="(\/styles\/[^"]+)"/gi)].map((m) => m[1]);
    assert.ok(rawStyleUrls.length >= 6, '/?nobundle=1 preserves modular /styles/*.css links');

    // 2. State & sessions list
    const stRes = await fetchJson('/api/state');
    assert.equal(stRes.status, 200, '/api/state 200');
    assert.ok(Array.isArray(stRes.body?.models), '/api/state models array');
    assert.equal(stRes.body?.harness, 'agy', '/api/state defaults to agy harness');
    assert.equal(stRes.body?.settings?.harnesses?.length, 2, '/api/state exposes two ACP harnesses (agy + kimi)');

    // Update dual-ACP executable paths via /api/harness
    const updKimi = await fetchJson('/api/harness', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kimiExe: 'nonexistent-kimi-smoke-bin' }),
    });
    assert.equal(updKimi.status, 200, '/api/harness kimiExe update 200');
    assert.equal(updKimi.body?.harness, 'agy', '/api/harness keeps agy as primary harness');
    assert.equal(updKimi.body?.settings?.kimiExe, 'nonexistent-kimi-smoke-bin', 'publicSettings persists kimiExe');

    // Restore default kimiExe for remaining smoke tests
    const restoreKimi = await fetchJson('/api/harness', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kimiExe: '' }),
    });
    assert.equal(restoreKimi.status, 200, '/api/harness restore kimiExe 200');

    const listRes = await fetchJson('/api/sessions');
    assert.equal(listRes.status, 200, '/api/sessions 200');
    assert.ok(listRes.body?.data?.some((x) => x.id === fixture.sid), 'synthetic session listed');

    // 3. Partial tail session load + outline + history pagination
    const tailRes = await fetchJson(`/api/session/${fixture.sid}?tail=100`);
    assert.equal(tailRes.status, 200, '/api/session?tail=100 200');
    assert.equal(tailRes.body.hasMoreHistory, true, 'hasMoreHistory true');
    assert.ok(tailRes.body.eventsOffset > 0, 'eventsOffset > 0');
    assert.equal(tailRes.body.turnOutline?.length, 15, 'turnOutline has 15 turns');

    const tailTurnsRes = await fetchJson(`/api/session/${fixture.sid}?tailTurns=4`);
    assert.equal(tailTurnsRes.status, 200, '/api/session?tailTurns=4 200');
    assert.equal(tailTurnsRes.body.hasMoreHistory, true, 'tailTurns=4 hasMoreHistory true');
    assert.equal(tailTurnsRes.body.omittedUserTurns, 11, 'tailTurns=4 keeps latest 4 turns');
    assert.equal(tailTurnsRes.body.events?.filter((e) => e?.t === 'user').length, 4, 'tailTurns=4 returns 4 user turns');

    // Echelon exact-turn prefetch: step 1 visible turn at a time (#5, then #6)
    const echelonStep5 = await fetchJson(`/api/session/${fixture.sid}/history?before=${tailTurnsRes.body.eventsOffset}&turns=1`);
    assert.equal(echelonStep5.status, 200, '/history?turns=1 step #5 200');
    assert.equal(echelonStep5.body.events?.filter((e) => e?.t === 'user').length, 1, 'turns=1 returns exactly 1 user turn (#5)');
    assert.equal(echelonStep5.body.omittedUserTurns, 10, 'step #5 leaves 10 omitted turns');
    const echelonStep6 = await fetchJson(`/api/session/${fixture.sid}/history?before=${echelonStep5.body.eventsOffset}&turns=1`);
    assert.equal(echelonStep6.status, 200, '/history?turns=1 step #6 200');
    assert.equal(echelonStep6.body.events?.filter((e) => e?.t === 'user').length, 1, 'turns=1 returns exactly 1 user turn (#6)');
    assert.equal(echelonStep6.body.omittedUserTurns, 9, 'step #6 leaves 9 omitted turns');

    // Hidden auto-resume user events must not distort turns=1 visible echelon slicing
    {
      const { sliceSessionHistoryBefore } = await import('../../lib/session-store.mjs');
      const synthetic = [
        { t: 'user', text: 'visible-1' }, { t: 'chunk', text: 'a1' },
        { t: 'user', text: 'visible-2' }, { t: 'chunk', text: 'a2' },
        { t: 'user', text: '[系统提示：服务刚发生重启，中断了你上一轮]', hidden: true, isAutoResume: true }, { t: 'chunk', text: 'resume-a2' },
        { t: 'user', text: 'visible-3' }, { t: 'chunk', text: 'a3' },
      ];
      const step = sliceSessionHistoryBefore(synthetic, 6, 250, null, 1);
      assert.equal(step.eventsOffset, 2, 'turns=1 skips hidden auto-resume and lands on visible-2');
      assert.equal(step.events.filter((e) => e.t === 'user' && !e.hidden).length, 1, 'returns exactly 1 visible turn');
      assert.equal(step.omittedUserTurns, 1, 'omittedUserTurns stays aligned with all user events');
    }

    const histRes = await fetchJson(`/api/session/${fixture.sid}/history?before=${tailRes.body.eventsOffset}&limit=100`);
    assert.equal(histRes.status, 200, '/api/session/history 200');
    assert.ok(histRes.body.events?.length > 0, 'history batch non-empty');

    const ctxRes = await fetchJson(`/api/session/${fixture.sid}/context`);
    assert.equal(ctxRes.status, 200, '/api/session/:id/context 200');
    assert.equal(ctxRes.body?.sessionId, fixture.sid, '/context returns matching sessionId');
    assert.equal(ctxRes.body?.maxContext, 1000000, '/context reports 1M native maxContext for Google model');
    assert.equal(ctxRes.body?.autoCompactTokens, 850000, '/context reports 850k autoCompactTokens (15% safety headroom below 1M default cap) for Google model');
    assert.ok(Array.isArray(ctxRes.body?.items), '/context returns items breakdown');

    const collapseRes = await fetchJson(`/api/session/${fixture.sid}/collapse`, { method: 'POST' });
    assert.equal(collapseRes.status, 200, '/api/session/:id/collapse 200');
    assert.equal(collapseRes.body?.ok, true, '/collapse ok');

    // 4. Lightweight full-session search
    const earlySearch = await fetchJson(`/api/session/${fixture.sid}/search?q=EARLY_SMOKE_KEYWORD`);
    assert.equal(earlySearch.status, 200, '/search early 200');
    assert.ok(earlySearch.body.total >= 1, 'early user keyword found');
    assert.ok(earlySearch.body.matches[0].turnEventIndex < tailRes.body.eventsOffset, 'hit is in unloaded history');

    const toolSearch = await fetchJson(`/api/session/${fixture.sid}/search?q=EARLY_TOOL_MARKER`);
    assert.equal(toolSearch.status, 200, '/search tool 200');
    assert.equal(toolSearch.body.matches?.[0]?.kind, 'tool', 'tool keyword found');

    const emptySearch = await fetchJson(`/api/session/${fixture.sid}/search?q=`);
    assert.equal(emptySearch.status, 200);
    assert.equal(emptySearch.body.total, 0, 'empty query returns 0');

    const hiddenToolSearch = await fetchJson(`/api/session/${fixture.sid}/search?q=${encodeURIComponent('Run notify_user')}`);
    assert.equal(hiddenToolSearch.status, 200);
    assert.equal(hiddenToolSearch.body.total, 0, 'hidden internal tool excluded');

    // 5. Skills, Token Ledger, Quota, Browser Status
    const skillsRes = await fetchJson(`/api/skills?cwd=${encodeURIComponent(fixture.wsDir)}`);
    assert.equal(skillsRes.status, 200, '/api/skills 200');
    assert.ok(Array.isArray(skillsRes.body?.skills), 'skills array');

    const dNow = new Date();
    const todayStr = `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`;
    const ledgerSummaryRes = await fetchJson('/api/token-usage');
    assert.equal(ledgerSummaryRes.status, 200, '/api/token-usage summary -> 200');
    assert.ok(ledgerSummaryRes.body?.gateway, '/api/token-usage summary returns gateway');
    const ledgerBadRes = await fetchJson('/api/token-usage?start=2026-12-31&end=2026-01-01');
    assert.equal(ledgerBadRes.status, 400, '/api/token-usage invalid range -> 400');
    const ledgerRes = await fetchJson(`/api/token-usage?start=${todayStr}&end=${todayStr}`);
    assert.equal(ledgerRes.status, 200, '/api/token-usage 200');
    assert.equal(ledgerRes.body?.ok, true, '/api/token-usage ok');

    let quotaHits = 0;
    const quotaAuthHeaders = [];
    const fakeQuotaSrv = http.createServer((req, res) => {
      if (req.url === '/coding/v1/usages') {
        quotaHits += 1;
        quotaAuthHeaders.push(String(req.headers.authorization || ''));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          usages: {
            limit_5h: { limit: 100, used: 30, remaining: 70, unit: 'tokens', reset_time: 1893456000 },
            limit_month_total: { limit: 1000, used: 100, remaining: 900, unit: 'tokens' },
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => fakeQuotaSrv.listen(0, '127.0.0.1', resolve));
    const curSettingsOnDisk = JSON.parse(fs.readFileSync(path.join(fixture.dataDir, 'settings.json'), 'utf8'));
    const extraQuotaProv = {
      id: 'smoke-kimi-quota',
      name: 'Kimi Coding Smoke Quota',
      type: 'openai',
      baseUrl: `http://127.0.0.1:${fakeQuotaSrv.address().port}/coding/v1`,
      apiKey: 'sk-smoke-kimi-quota',
      models: [{ model: 'mock-kimi-q', maxContextSize: 128000 }],
    };
    try {
      const setupQuotaSettings = await fetchJson('/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          account: { loggedOut: true },
          customProviders: [...(curSettingsOnDisk.customProviders || []), extraQuotaProv],
        }),
      });
      assert.equal(setupQuotaSettings.status, 200, 'setup custom provider & loggedOut for quota check returns 200');

      const quotaRes = await fetchJson('/api/quota');
      assert.equal(quotaRes.status, 200, '/api/quota 200');
      assert.ok(quotaRes.body?.gateway && quotaRes.body?.account, '/api/quota payload complete');
      assert.equal(quotaRes.body?.googleUltra, undefined, '/api/quota no longer exposes retired zombie googleUltra object');
      assert.equal(quotaRes.body?.googleQuota?.loggedOut, true, 'real fetchGoogleQuota reports loggedOut state without external calls');

      const realProv = (quotaRes.body?.providers || []).find((p) => p.id === 'smoke-kimi-quota');
      assert.ok(realProv, '/api/quota returns the configured custom provider entry');
      assert.equal(realProv.quota?.quotaKind, 'kimi', 'Kimi vendor quota aggregator selected by real fetchCustomProvidersQuota');
      assert.equal(realProv.quota?.supported, true, 'custom provider quota supported flag true');
      assert.equal(realProv.quota?.connected, true, `real HTTP quota fetch connected (${realProv.quota?.error || ''})`);
      assert.equal(realProv.quota?.usages?.limit5h?.usedRatio, 0.3, 'limit5h usedRatio parsed from real HTTP response');
      assert.equal(realProv.quota?.usages?.limit5h?.remaining, 70, 'limit5h remaining parsed from real HTTP response');
      assert.equal(quotaHits, 1, 'provider quota endpoint hit exactly once');
      assert.equal(quotaAuthHeaders[0], 'Bearer sk-smoke-kimi-quota', 'provider quota request carries configured Bearer API key');

      const quotaCachedRes = await fetchJson('/api/quota');
      assert.equal(quotaCachedRes.status, 200, 'cached /api/quota 200');
      assert.equal(quotaCachedRes.body?.providers?.find((p) => p.id === 'smoke-kimi-quota')?.quota?.connected, true, 'cached /api/quota still returns connected provider quota');
      assert.equal(quotaHits, 1, 'non-refresh /api/quota reuses cached provider quota without re-hitting upstream');

      const quotaFreshRes = await fetchJson('/api/quota?refresh=1');
      assert.equal(quotaFreshRes.status, 200, 'refresh /api/quota 200');
      assert.equal(quotaHits, 2, '?refresh=1 bypasses provider quota cache and re-fetches upstream');
    } finally {
      await fetchJson('/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          account: { loggedOut: false },
          customProviders: curSettingsOnDisk.customProviders || [],
        }),
      }).catch(() => {});
      fakeQuotaSrv.closeAllConnections?.();
      await new Promise((resolve) => fakeQuotaSrv.close(resolve));
    }

    // Regression: updating kimiExe via POST /api/settings must succeed (no normalizeHarnessId ReferenceError)
    const kimiExeRes = await fetchJson('/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kimiExe: 'kimi' }),
    });
    assert.equal(kimiExeRes.status, 200, 'POST /api/settings with kimiExe returns 200');
    assert.equal(kimiExeRes.body?.ok, true, 'POST /api/settings with kimiExe ok');

    const flowBridgeInternalRes = await fetchJson('/_internal/flow/status', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(flowBridgeInternalRes.status, 200, '/_internal/flow/status 200');
    assert.equal(flowBridgeInternalRes.body?.ok, true, '/_internal/flow/status ok');

    // 6. Workspace FS list + Document/Spreadsheet preview
    const fsListRes = await fetchJson(`/api/fs/list?cwd=${encodeURIComponent(fixture.wsDir)}`);
    assert.equal(fsListRes.status, 200, '/api/fs/list 200');
    assert.ok(fsListRes.body?.entries?.some((e) => e.name === 'sample.csv'), 'sample.csv listed');

    const prevRes = await fetchJson(`/api/fs/local-preview?path=${encodeURIComponent(fixture.sampleCsv)}`);
    assert.equal(prevRes.status, 200, '/api/fs/local-preview 200');
    assert.equal(prevRes.body?.ok, true, 'csv preview ok');

    // 未启用口令时，目录浏览/本地文件读取也不再按请求来源额外拦截（统一由网关鉴权与敏感文件名单守卫）
    const remoteHeaders = { 'x-forwarded-for': '203.0.113.9' };
    const remoteBrowse = await fetchJson('/api/fs/browse', { headers: remoteHeaders });
    assert.equal(remoteBrowse.status, 200, '/api/fs/browse allows remote-forwarded requests without passcode');
    assert.equal(remoteBrowse.body?.ok, true, '/api/fs/browse returns ok listing');
    assert.ok(Array.isArray(remoteBrowse.body?.entries), '/api/fs/browse returns entries array');
    const remotePrev = await fetchJson(`/api/fs/local-preview?path=${encodeURIComponent(fixture.sampleCsv)}`, { headers: remoteHeaders });
    assert.equal(remotePrev.status, 200, '/api/fs/local-preview allows remote-forwarded requests without passcode');
    const remoteFile = await fetch(`${BASE_URL}/api/fs/local-file?path=${encodeURIComponent(fixture.sampleCsv)}`, { headers: remoteHeaders });
    assert.equal(remoteFile.status, 200, '/api/fs/local-file allows remote-forwarded requests without passcode');
    await remoteFile.text();

    // 7. Provider HTTP validation (proxy-http + readBody + json)
    const badProvRes = await fetchJson('/api/providers/models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'ftp://invalid.example', type: 'openai', apiKey: '' }),
    });
    assert.equal(badProvRes.status, 400, '/api/providers/models invalid scheme -> 400');
    assert.equal(badProvRes.body?.ok, false);

    // 8. Wave 2 routes: settings, fs dirs/tree/read, gemini embed, attachments upload+get, internal session read
    const settingsRes = await fetchJson('/api/settings');
    assert.equal(settingsRes.status, 200, '/api/settings 200');
    assert.ok(settingsRes.body?.settings?.cwd, 'settings.cwd present');
    assert.ok(settingsRes.body?.settings?.translateEngine, 'settings.translateEngine present');

    const dirsRes = await fetchJson(`/api/fs/dirs?path=${encodeURIComponent(fixture.wsDir)}`);
    assert.equal(dirsRes.status, 200, '/api/fs/dirs 200');
    assert.ok(Array.isArray(dirsRes.body?.dirs), 'dirs array');

    const treeRes = await fetchJson(`/api/fs/tree?cwd=${encodeURIComponent(fixture.wsDir)}`);
    assert.equal(treeRes.status, 200, '/api/fs/tree 200');
    assert.ok(Array.isArray(treeRes.body?.nodes) && treeRes.body.nodes.some((n) => n.name === 'sample.csv'), 'tree lists sample.csv');

    const fsReadRes = await fetchJson(`/api/fs/read?cwd=${encodeURIComponent(fixture.wsDir)}&file=sample.csv`);
    assert.equal(fsReadRes.status, 200, '/api/fs/read 200');
    assert.ok(String(fsReadRes.body?.content || '').includes('alpha'), 'fs/read sample.csv content');

    const embedRes = await fetchJson('/api/gemini/embed');
    assert.equal(embedRes.status, 200, '/api/gemini/embed 200');
    assert.equal(typeof embedRes.body?.isLocal, 'boolean', 'gemini/embed isLocal boolean');
    assert.equal(embedRes.body?.remoteStreamAvailable, undefined, 'gemini/embed drops remoteStreamAvailable');
    const removedStreamRes = await fetch(`${BASE_URL}/api/gemini-web/live/stream`);
    assert.equal(removedStreamRes.status, 404, '/api/gemini-web/live/stream removed (404)');
    const removedStartRes = await fetch(`${BASE_URL}/api/gemini-web/live/start`, { method: 'POST' });
    assert.equal(removedStartRes.status, 404, '/api/gemini-web/live/start removed (404)');

    const uploadPayload = 'hello-wave2-smoke';
    const uploadRes = await fetchJson('/api/attachments/upload', {
      method: 'POST',
      headers: { 'x-file-name': 'note.txt', 'x-file-mime': 'text/plain' },
      body: uploadPayload,
    });
    assert.equal(uploadRes.status, 200, '/api/attachments/upload 200');
    assert.equal(uploadRes.body?.ok, true, 'attachment upload ok');
    assert.ok(uploadRes.body?.attachment?.url, 'attachment url returned');

    const attFetch = await fetch(`${BASE_URL}${uploadRes.body.attachment.url}`);
    const attText = await attFetch.text();
    assert.equal(attFetch.status, 200, 'uploaded attachment GET 200');
    assert.equal(attText, uploadPayload, 'uploaded attachment body round-trips cleanly');

    const internalReadRes = await fetchJson('/_internal/session/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: fixture.sid, max_turns: 3 }),
    });
    assert.equal(internalReadRes.status, 200, '/_internal/session/read 200');
    assert.equal(internalReadRes.body?.ok, true, 'internal session read ok');
    assert.equal(internalReadRes.body?.turns?.length, 3, 'internal session read returned 3 turns');

    // 9. Wave 3 session lifecycle & SSE stream
    const createdRes = await fetchJson('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: fixture.wsDir }),
    });
    assert.equal(createdRes.status, 200, 'POST /api/session 200');
    const newId = createdRes.body?.session?.id;
    assert.ok(newId, 'created session has id');

    const afterCreateList = await fetchJson('/api/sessions');
    assert.equal(afterCreateList.status, 200);
    assert.ok(afterCreateList.body?.data?.some((x) => x.id === newId), 'created session listed in /api/sessions');

    const notifyRes = await fetchJson('/_internal/notify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: newId, title: 'Smoke Note', message: 'Progress report verification' }),
    });
    assert.equal(notifyRes.status, 200, '/_internal/notify returns 200');
    assert.equal(notifyRes.body?.ok, true, '/_internal/notify succeeds');

    const badSubModel = await fetchJson('/_internal/subagent/spawn', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: newId,
        description: 'bad model check',
        prompt: 'ping',
        model: 'custom:nonexistent:bogus-model',
      }),
    });
    assert.equal(badSubModel.status, 200, '/_internal/subagent/spawn invalid model 200');
    assert.equal(badSubModel.body?.ok, false, 'invalid explicit subagent model rejected');
    assert.ok(String(badSubModel.body?.error || '').includes('当前可用模型'), 'invalid subagent model error returns available models list');

    const sseAc = new AbortController();
    const sseTimer = setTimeout(() => sseAc.abort(), 3000);
    try {
      const sseRes = await fetch(`${BASE_URL}/api/sessions/stream`, { signal: sseAc.signal });
      assert.equal(sseRes.status, 200, '/api/sessions/stream 200');
      assert.ok(String(sseRes.headers.get('content-type') || '').includes('text/event-stream'), 'SSE content-type');
      const reader = sseRes.body.getReader();
      let sseChunkText = '';
      while (!sseChunkText.includes('"sessions"')) {
        const { value, done } = await reader.read();
        if (done) break;
        sseChunkText += new TextDecoder().decode(value);
      }
      assert.ok(sseChunkText.includes('"sessions"'), 'SSE stream emitted initial sessions event');
    } finally {
      clearTimeout(sseTimer);
      try { sseAc.abort(); } catch { /* ignore */ }
    }

    const delRes = await fetchJson(`/api/session/${newId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200, 'DELETE /api/session 200');
    const afterDelList = await fetchJson('/api/sessions');
    assert.equal(afterDelList.status, 200);
    assert.ok(!afterDelList.body?.data?.some((x) => x.id === newId), 'deleted session removed from /api/sessions');

    // 10. Fixed pinned session ordering + reorder-pinned
    const p1 = (await fetchJson('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: fixture.wsDir }) })).body?.session?.id;
    const p2 = (await fetchJson('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: fixture.wsDir }) })).body?.session?.id;
    assert.ok(p1 && p2, 'two test sessions created for pin order');
    await fetchJson(`/api/session/${p1}/pin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pinned: true }) });
    await fetchJson(`/api/session/${p2}/pin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pinned: true }) });
    await new Promise((r) => setTimeout(r, 20));
    // Updating p2 timestamp must NOT jump p2 ahead of p1
    await fetchJson(`/api/session/${p2}/rename`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Pinned Two Updated' }) });
    const pinnedList1 = (await fetchJson('/api/sessions')).body?.data?.filter((x) => x.pinned) || [];
    assert.ok(pinnedList1.findIndex((x) => x.id === p1) < pinnedList1.findIndex((x) => x.id === p2), 'pinned order stays fixed after p2 update');

    const reord = await fetchJson('/api/sessions/reorder-pinned', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [p2, p1] }),
    });
    assert.equal(reord.status, 200, 'reorder-pinned 200');
    const pinnedList2 = (await fetchJson('/api/sessions')).body?.data?.filter((x) => x.pinned) || [];
    assert.ok(pinnedList2.findIndex((x) => x.id === p2) < pinnedList2.findIndex((x) => x.id === p1), 'reorder-pinned updates order');
    await fetchJson(`/api/session/${p1}`, { method: 'DELETE' });
    await fetchJson(`/api/session/${p2}`, { method: 'DELETE' });

    // 11. Gitee token masking & on-demand skill/internal endpoint
    const saveGitee = await fetchJson('/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gitee: { token: 'smoke_secret_token_9876', baseUrl: 'https://gitee.com' } }),
    });
    assert.equal(saveGitee.status, 200, 'save gitee token 200');
    assert.equal(saveGitee.body?.settings?.gitee?.tokenSet, true, 'gitee tokenSet true');
    assert.equal(saveGitee.body?.settings?.gitee?.token, '••••9876', 'gitee token masked in publicSettings');
    const giteeStatus = await fetchJson('/_internal/gitee', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'status' }),
    });
    assert.equal(giteeStatus.status, 200, '/_internal/gitee status 200');
    assert.equal(giteeStatus.body?.configured, true, 'gitee internal status configured');
    assert.equal(JSON.stringify(giteeStatus.body).includes('smoke_secret_token_9876'), false, 'raw token never returned by /_internal/gitee');
    assert.ok(skillsRes.body?.skills?.some((sk) => sk.name === 'gitee-repo'), 'gitee-repo skill discovered');

    // 12. Logged-out state hides Google ACP models and blocks Google model execution
    const setLoggedOut = await fetchJson('/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: { loggedOut: true } }),
    });
    assert.equal(setLoggedOut.status, 200, 'set loggedOut 200');
    const stLoggedOut = await fetchJson('/api/state');
    assert.equal(stLoggedOut.status, 200, '/api/state while loggedOut 200');
    assert.equal(stLoggedOut.body?.agyReady, false, 'agyReady false when loggedOut');
    assert.equal(
      (stLoggedOut.body?.models || []).some((m) => !m.custom),
      false,
      'no non-custom agy Google ACP models exposed when loggedOut',
    );
    const sGoogle = await fetchJson('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: fixture.wsDir, model: 'gemini-4-hydrogen-high' }),
    });
    const gSid = sGoogle.body?.session?.id;
    assert.ok(gSid, 'google model session created for loggedOut test');
    const blockedPrompt = await fetchJson(`/api/session/${gSid}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    assert.equal(blockedPrompt.status, 400, 'Google model prompt blocked when loggedOut');
    assert.equal(blockedPrompt.body?.needAgyLogin, true, 'needAgyLogin flag returned');
    await fetchJson(`/api/session/${gSid}`, { method: 'DELETE' });

    // 13. Retained translate Hunyuan->Argos GPU suspend/resume helpers remain functional
    {
      const http = await import('node:http');
      const { createTranslateService } = await import('../../lib/translate.mjs');

      let hunyuanHealthSeen = false;
      let resolveHunyuanHealth = null;
      const hunyuanHealthPromise = new Promise((resolve) => { resolveHunyuanHealth = resolve; });
      const mockTranslate = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname === '/health') {
          const eng = u.searchParams.get('engine') === 'argos' ? 'argos' : 'hunyuan';
          if (eng === 'hunyuan') {
            hunyuanHealthSeen = true;
            resolveHunyuanHealth?.();
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, engine: eng }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise((resolve) => mockTranslate.listen(0, '127.0.0.1', resolve));
      const mockTranslatePort = mockTranslate.address().port;
      const trTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-gpu-'));
      const prevTrPort = process.env.AGY_TRANSLATE_PORT;
      const prevHyPort = process.env.AGY_HUNYUAN_PORT;
      const prevHyExe = process.env.AGY_HUNYUAN_EXE;
      const prevHyModel = process.env.AGY_HUNYUAN_MODEL;
      const mockHyExe = path.join(trTmp, 'mock-llama-server.exe');
      const mockHyModel = path.join(trTmp, 'mock-hunyuan.gguf');
      fs.writeFileSync(mockHyExe, 'mock');
      fs.writeFileSync(mockHyModel, 'mock');
      process.env.AGY_TRANSLATE_PORT = String(mockTranslatePort);
      process.env.AGY_HUNYUAN_PORT = String(mockTranslatePort + 97);
      process.env.AGY_HUNYUAN_EXE = mockHyExe;
      process.env.AGY_HUNYUAN_MODEL = mockHyModel;
      let trSvc = null;
      try {
        const trSettings = { translateEngine: 'hunyuan', translateThinking: true };
        trSvc = createTranslateService({ ROOT_DIR, settings: trSettings, log: () => {} });
        const st = trSvc.getTranslateRuntimeState();
        assert.equal(st.configured_engine, 'hunyuan', 'translate runtime state reports configured engine');
        assert.equal(st.effective_engine, 'hunyuan', 'translate runtime state reports effective engine');
        assert.equal(typeof trSvc.suspendHunyuanForGpu, 'undefined', 'retired ComfyUI GPU suspend helper is removed');
      } finally {
        trSvc?.stopTranslateSidecars?.();
        if (prevTrPort === undefined) delete process.env.AGY_TRANSLATE_PORT;
        else process.env.AGY_TRANSLATE_PORT = prevTrPort;
        if (prevHyPort === undefined) delete process.env.AGY_HUNYUAN_PORT;
        else process.env.AGY_HUNYUAN_PORT = prevHyPort;
        if (prevHyExe === undefined) delete process.env.AGY_HUNYUAN_EXE;
        else process.env.AGY_HUNYUAN_EXE = prevHyExe;
        if (prevHyModel === undefined) delete process.env.AGY_HUNYUAN_MODEL;
        else process.env.AGY_HUNYUAN_MODEL = prevHyModel;
        mockTranslate.closeAllConnections?.();
        await new Promise((resolve) => mockTranslate.close(resolve));
        try { fs.rmSync(trTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
      }
    }

    console.log('[smoke] live API smoke suite passed (all assertions green)');
  } catch (err) {
    if (stderrBuf) console.error('[smoke] child stderr:\n' + stderrBuf);
    throw err;
  } finally {
    await stopChild(child);
    try { fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}

/**
 * 真实跨进程 ACP stdio + 完整网关 HTTP/SSE 主链路端到端验证：
 * 覆盖发消息 → thought/tool/tool_update/chunk/usage/done 实时 SSE → 落盘与账本入库 → 中途停止 → 撤回，
 * 以及此前零覆盖的浏览器投屏/插件导入/代理接口边界与 static-server / drivers 核心纯函数。
 */
export async function runLiveRealAcpStreamingSmoke() {
  // 1. static-server 安全判定纯函数 + drivers 注册表契约
  assert.equal(isLoopbackReq({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:7791' } }), true);
  assert.equal(isLoopbackReq({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:7791', 'x-forwarded-for': '8.8.8.8' } }), false, 'rejects spoofed remote x-forwarded-for');
  assert.equal(isLoopbackReq({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'evil.example:7791' } }), false, 'rejects non-loopback Host header');
  assert.equal(isAllowedHostHeader('127.0.0.1:7791'), true);
  assert.equal(isAllowedHostHeader(''), false, 'blocks empty Host header');
  assert.equal(isAllowedHostHeader('evil.example:7791'), false, 'blocks unwhitelisted external Host (DNS rebinding)');
  assert.equal(isAllowedHostHeader('panel.example.com', ['https://panel.example.com']), true, 'allows observed public origin host');
  assert.equal(isCrossSiteRequest({ method: 'POST', headers: { 'sec-fetch-site': 'cross-site', host: '127.0.0.1:7791' } }), true);
  assert.equal(isCrossSiteRequest({ method: 'POST', headers: { origin: 'https://evil.example', host: '127.0.0.1:7791' } }), true);
  assert.equal(isCrossSiteRequest({ method: 'POST', headers: { origin: 'http://127.0.0.1:7791', host: '127.0.0.1:7791' } }), false);
  assert.equal(resolveAllowedCorsOrigin({ headers: { origin: 'http://127.0.0.1:7791', host: '127.0.0.1:7791' } }), 'http://127.0.0.1:7791');
  assert.equal(resolveAllowedCorsOrigin({ headers: { origin: 'https://evil.example', host: '127.0.0.1:7791' } }), null);
  assert.equal(normalizeDriverId('kimicode'), 'kimi');
  assert.equal(normalizeDriverId('antigravity'), 'agy');
  assert.equal(resolveDriverForModel('custom:p1:m1').id, 'kimi');
  assert.equal(resolveDriverForModel('gemini-4-neon').id, 'agy');
  assert.equal(listDrivers().length, 2);
  assert.equal(getDriver('kimi').id, 'kimi');

  // 2. 启动真实网关 + 真实子进程 NDJSON JSON-RPC 仿真 ACP，跑通真实 HTTP + SSE 对话闭环
  await withTempDir('agy-real-acp-e2e-', async (root) => {
    const port = await findFreePort();
    const base = `http://127.0.0.1:${port}`;
    const dataDir = path.join(root, 'data');
    const wsDir = path.join(root, 'workspace');
    fs.mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'sample.csv'), 'name,score\nalpha,100\n', 'utf8');

    const modelId = 'custom:mocke2e:mock-model';
    const mockCmd = writeMockAcpBinary(root, {
      serverPort: port,
      internalToken: SMOKE_INTERNAL_TOKEN,
      modelValue: toKimiModelAlias(modelId),
      agentName: 'mock-e2e-kimi',
    });
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
      cwd: wsDir,
      workspaces: [wsDir],
      agyExe: path.join(root, 'nonexistent-agy.exe'),
      kimiExe: mockCmd,
      defaultModel: modelId,
      defaultThinking: 'high',
      defaultPermissionMode: 'auto',
      autoSessionTitle: false,
      customProviders: [{
        id: 'mocke2e',
        name: 'Mock E2E',
        type: 'openai',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'sk-mock-e2e',
        models: [{ id: 'mock-model', displayName: 'Mock E2E Model', maxContextSize: 200000 }],
      }],
    }, null, 2), 'utf8');

    const child = spawn(process.execPath, [path.join(ROOT_DIR, 'server.mjs')], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        AGY_ACP_PORT: String(port),
        AGY_ACP_ISOLATED: '1',
        AGY_ACP_DATA_DIR: dataDir,
        AGY_AUTH_DISABLED: '1',
        AGY_INTERNAL_TOKEN: SMOKE_INTERNAL_TOKEN,
        GITEE_TOKEN: '',
        Gitee: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderrBuf = '';
    child.stderr.on('data', (d) => { stderrBuf += d.toString(); if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000); });

    const api = async (p, opts = {}) => {
      const r = await fetch(`${base}${p}`, opts);
      const txt = await r.text();
      let body;
      try { body = JSON.parse(txt); } catch { body = txt; }
      return { status: r.status, body };
    };

    let sseReq = null;
    try {
      await waitForCondition(async () => {
        const r = await api('/health').catch(() => null);
        return r?.status === 200 && r.body?.ok === true;
      }, { timeoutMs: 15000, intervalMs: 100, label: 'e2e real-acp server health' });

      // 2.0 伪造 X-Forwarded-Host 不得污染 observedPublicOrigins 或放行外部 Host，且不泄露 translateShareKey
      const spoofRes = await api('/api/state', {
        headers: { 'x-forwarded-host': 'evil.attacker.example', 'x-forwarded-proto': 'https' },
      });
      assert.equal(spoofRes.status, 200, 'loopback /api/state succeeds');
      const obsList = Array.isArray(spoofRes.body?.settings?.observedPublicOrigins) ? spoofRes.body.settings.observedPublicOrigins : [];
      assert.equal(obsList.some((u) => String(u).includes('evil.attacker.example')), false, 'spoofed X-Forwarded-Host does not poison observedPublicOrigins');
      assert.equal('translateShareKey' in (spoofRes.body?.settings || {}), false, '/api/state never exposes translateShareKey');
      const evilHostStatus = await new Promise((resolve) => {
        const req2 = http.request({ host: '127.0.0.1', port, path: '/api/state', method: 'GET', headers: { host: 'evil.attacker.example' } }, (res2) => {
          res2.resume();
          resolve(res2.statusCode);
        });
        req2.on('error', () => resolve(0));
        req2.end();
      });
      assert.equal(evilHostStatus, 421, 'poisoning attempt leaves evil.attacker.example rejected with 421');

      // 2a. 创建会话并连接真实 SSE 流
      const created = await api('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd: wsDir, model: modelId, level: 'high', modeId: 'auto' }),
      });
      assert.equal(created.status, 200, 'POST /api/session succeeds');
      const sid = created.body?.session?.id;
      assert.ok(sid, 'created session has id');

      const sseEvents = [];
      let sseOpen = false;
      sseReq = http.get(`${base}/api/session/${sid}/stream`, (res) => {
        sseOpen = res.statusCode === 200;
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data: ')) continue;
              try { sseEvents.push(JSON.parse(line.slice(6))); } catch { /* ignore */ }
            }
          }
        });
      });
      sseReq.on('error', () => {});
      await waitForCondition(() => sseOpen && sseEvents.some((e) => e.t === 'sync'), { timeoutMs: 5000, label: 'session SSE sync frame' });

      // 2b. 发送真实流式回合（thought -> tool -> tool_update -> chunk -> usage -> done）
      const p1 = await api(`/api/session/${sid}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '__MOCK_FULL_STREAM__', model: modelId, level: 'high' }),
      });
      assert.equal(p1.status, 200, 'POST /prompt accepted');
      await waitForCondition(() => sseEvents.some((e) => e.t === 'done'), { timeoutMs: 12000, label: 'first real stream done' });

      assert.ok(sseEvents.some((e) => e.t === 'thought' && String(e.text || '').includes('先检查目标文件内容')), 'SSE delivers real thought chunk');
      assert.ok(sseEvents.some((e) => e.t === 'tool' && e.id === 'tc_mock_1'), 'SSE delivers real tool_call');
      assert.ok(sseEvents.some((e) => e.t === 'tool_update' && e.id === 'tc_mock_1' && e.status === 'completed'), 'SSE delivers real tool_call_update');
      assert.ok(sseEvents.some((e) => e.t === 'chunk' && String(e.text || '').includes('alpha=100')), 'SSE delivers real assistant reply chunk');

      const detail = await api(`/api/session/${sid}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.body?.session?.busy, false, 'session returns to idle after done');
      assert.ok((detail.body?.events || []).some((e) => e.t === 'chunk' && String(e.text || '').includes('alpha=100')), 'persisted events contain streamed reply');

      const ledgerRes = await api('/api/token-usage');
      assert.equal(ledgerRes.status, 200);
      assert.ok(Number(ledgerRes.body?.gateway?.totalTokens || 0) >= 1450, `token ledger records streamed turn usage (got ${ledgerRes.body?.gateway?.totalTokens})`);

      // 2c. 真实流式过程中途停止（POST /cancel -> session/cancel -> cancelled done）
      const doneBeforeAbort = sseEvents.filter((e) => e.t === 'done').length;
      const p2 = await api(`/api/session/${sid}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '__MOCK_STREAM_ABORT__', model: modelId, level: 'high' }),
      });
      assert.equal(p2.status, 200);
      await waitForCondition(() => sseEvents.some((e) => e.t === 'chunk' && String(e.text || '').includes('第一段流式正文')), { timeoutMs: 8000, label: 'streaming chunk before abort' });
      const stopRes = await api(`/api/session/${sid}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(stopRes.status, 200, 'POST /cancel succeeds');
      await waitForCondition(() => sseEvents.filter((e) => e.t === 'done').length > doneBeforeAbort, { timeoutMs: 6000, label: 'abort settles done promptly' });
      const lastDone = sseEvents.filter((e) => e.t === 'done').at(-1);
      assert.equal(lastDone?.stopReason, 'cancelled', 'aborted streaming turn settles with stopReason=cancelled');

      // 2d. 真实撤回最后一轮并核对事件回滚
      const detailBeforeRev = await api(`/api/session/${sid}`);
      const userTurnsBefore = (detailBeforeRev.body?.events || []).filter((e) => e?.t === 'user').length;
      assert.equal(userTurnsBefore, 2, 'two user turns recorded before revert');
      const revRes = await api(`/api/session/${sid}/revert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ turnIndex: 1 }),
      });
      assert.equal(revRes.status, 200, `POST /revert succeeds (got ${JSON.stringify(revRes.body)})`);
      const detailAfterRev = await api(`/api/session/${sid}`);
      const userTurnsAfter = (detailAfterRev.body?.events || []).filter((e) => e?.t === 'user').length;
      assert.equal(userTurnsAfter, 1, 'revert removes second user turn cleanly');

      // 2e. 覆盖此前盲区路由的真实 HTTP 契约（模块/插件管理、账号/设备授权校验、实时浏览器输入）
      const modulesList = await api('/api/modules');
      assert.equal(modulesList.status, 200, 'GET /api/modules returns 200');
      assert.ok(Array.isArray(modulesList.body?.modules) || Array.isArray(modulesList.body?.items), 'GET /api/modules returns structured module list');
      const badPluginImport = await api('/api/plugins/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'bad.exe', contentBase64: Buffer.from('nope').toString('base64') }),
      });
      assert.equal(badPluginImport.status, 400, 'POST /api/plugins/import rejects unsupported file extension with 400');

      const missingOdStatus = await api('/api/quota/opendesign/device/status?loginId=nonexistent_login');
      assert.equal(missingOdStatus.status, 200);
      assert.equal(missingOdStatus.body?.status, 'expired', 'GET /api/quota/opendesign/device/status reports expired for unknown loginId');
      const missingAgyLogin = await api('/api/google-account/agy-login/session?loginId=nonexistent_login');
      assert.equal(missingAgyLogin.status, 200);
      assert.equal(missingAgyLogin.body?.alive, false, 'GET /api/google-account/agy-login/session reports alive=false for unknown loginId');
      const missingAgyCode = await api('/api/google-account/agy-login/code', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ loginId: 'nonexistent_login', code: '4/0FAKE' }),
      });
      assert.equal(missingAgyCode.status, 404, 'POST /api/google-account/agy-login/code returns 404 for unknown loginId');

      const brInput = await api('/api/browser/live/input', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: sid, kind: 'click', x: 10, y: 10 }),
      });
      assert.equal(brInput.status, 400, 'POST /api/browser/live/input returns clean 400 when live browser is disconnected');
      const brStop = await api('/api/browser/live/stop', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: sid }),
      });
      assert.equal(brStop.status, 200, 'POST /api/browser/live/stop returns 200');

      console.log('[smoke] live real-ACP stdio streaming E2E + blind-spot route checks passed');
    } catch (err) {
      if (stderrBuf) console.error('[smoke:real-acp-e2e] child stderr:\n' + stderrBuf);
      throw err;
    } finally {
      try { sseReq?.destroy(); } catch { /* ignore */ }
      await stopChild(child);
    }
  });
}

/**
 * 真实 @agentclientprotocol/sdk + 真实 NDJSON stdio 子进程池测试：
 * 验证真实跨进程 initialize/session/new、真实 SDK 下 `{ timeout }` 触发 ACP_TIMEOUT 中止，
 * 以及子进程真实退出（exit code 42）立刻触发 onExitListeners 并从进程池摘除。
 */
export async function runRealStdioAcpPoolChecks() {
  await withTempDir('agy-real-pool-', async (root) => {
    const dataDir = path.join(root, 'data');
    const wsDir = path.join(root, 'ws');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    const mockCmd = writeMockAcpBinary(root, { modelValue: 'mock-pool-model', agentName: 'mock-pool-kimi' });
    const pool = createAcpProcessPool({
      CFG: { maxAgents: 4 },
      DATA_DIR: dataDir,
      ROOT_DIR,
      log: () => {},
      settings: { cwd: wsDir, kimiExe: mockCmd, customProviders: [] },
      panelSessions: new Map(),
      emitTo: () => {},
      clearUnsolicitedBusy: () => {},
      scheduleSaveSessions: () => {},
      notifySessionsListChanged: () => {},
      handleUpdate: () => {},
      handlePermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      buildEffectiveProxyUrl: () => '',
      getActiveHarnessId: () => 'kimi',
      normalizeHarnessId: () => 'kimi',
      resolveHarnessExe: () => mockCmd,
    });
    try {
      const agent = await pool.getAgent(wsDir, 'kimi');
      assert.equal(agent.alive, true, 'real stdio ACP agent initializes and stays alive');
      const created = await agent.conn.agent.request('session/new', { cwd: wsDir, mcpServers: [] }, { timeout: 5000 });
      assert.ok(created?.sessionId, 'real stdio JSON-RPC session/new returns sessionId');

      // 真实 SDK 超时测试：服务端永不回复 __MOCK_HANG__，{ timeout: 250 } 必须在 ~250ms 抛出 ACP_TIMEOUT
      const tTimeoutStart = Date.now();
      let timeoutErr = null;
      try {
        await agent.conn.agent.request('session/prompt', {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: '__MOCK_HANG__' }],
        }, { timeout: 250 });
      } catch (e) {
        timeoutErr = e;
      }
      assert.equal(timeoutErr?.code, 'ACP_TIMEOUT', 'real SDK request honors { timeout } and throws ACP_TIMEOUT');
      assert.ok((Date.now() - tTimeoutStart) < 2000, `real SDK timeout returns promptly (took ${Date.now() - tTimeoutStart}ms)`);

      // 真实进程崩溃退出测试：发送 __MOCK_CRASH__ 触发 exit(42)，验证 onExitListeners 立刻触发且 agent 移出池
      let exitFiredCode = null;
      const tCrashStart = Date.now();
      const exitPromise = new Promise((resolve) => {
        agent.onExitListeners.add((code) => {
          exitFiredCode = code;
          resolve(code);
        });
      });
      agent.conn.agent.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: '__MOCK_CRASH__' }],
      }, { timeout: 4000 }).catch(() => {});
      await Promise.race([
        exitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('onExitListeners did not fire on real child crash')), 4000)),
      ]);
      assert.equal(exitFiredCode, 42, 'onExitListeners receives real child exit code 42');
      assert.equal(agent.alive, false, 'crashed agent marked alive=false');
      assert.equal(pool.agents.size, 0, 'crashed agent evicted from process pool');
      assert.ok((Date.now() - tCrashStart) < 2000, 'real process crash detected immediately');
      console.log('[smoke] real stdio ACP process pool (SDK timeout + crash exit) checks passed');
    } finally {
      pool.shutdownAllAgents();
    }
  });
}

// 安全加固回归：两轮独立审计复现过的攻击面（跨站写入、DNS 重绑定、路径别名、请求体解析、配置损坏等）
export async function runSecurityHardeningSmoke() {
  const secPort = PORT + 2;
  const fixture = buildTempFixture();
  // 把整个临时根目录（含 data/）也注册成工作区，模拟“把工作台自己加成工作区”的场景；
  // 再用别名写法注册数据目录，验证删除保护不会被绕过（即便失守也只会删到临时目录）
  const settingsPath = path.join(fixture.dataDir, 'settings.json');
  const seeded = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const aliasTrailingDot = `${fixture.dataDir}.`;
  const aliasDevice = `\\\\?\\${fixture.dataDir}`;
  seeded.workspaces = process.platform === 'win32'
    ? [fixture.wsDir, fixture.root, aliasTrailingDot, aliasDevice]
    : [fixture.wsDir, fixture.root, aliasDevice];
  fs.writeFileSync(settingsPath, JSON.stringify(seeded, null, 2), 'utf8');
  fs.writeFileSync(path.join(fixture.wsDir, '.env.local'), 'SECRET=1', 'utf8');
  fs.writeFileSync(path.join(fixture.wsDir, 'big.log'), '中'.repeat(400000), 'utf8');
  fs.mkdirSync(path.join(fixture.wsDir, 'existing-dir'));
  const sessFile = path.join(fixture.dataDir, 'sessions', `${fixture.sid}.json`);
  const sessData = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
  sessData.events.splice(3, 0, null, 42, 'junk');
  fs.writeFileSync(sessFile, JSON.stringify(sessData), 'utf8');
  const child = spawn(process.execPath, [path.join(ROOT_DIR, 'server.mjs')], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      AGY_ACP_PORT: String(secPort),
      AGY_ACP_ISOLATED: '1',
      AGY_ACP_DATA_DIR: fixture.dataDir,
      AGY_ACCESS_PASSCODE: '',
      AGY_AUTH_DISABLED: '',
      AGY_ALLOWED_HOSTS: '',
      AGY_INTERNAL_TOKEN: SMOKE_INTERNAL_TOKEN,
      GITEE_TOKEN: '',
      Gitee: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf += d.toString(); if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000); });
  const self = `127.0.0.1:${secPort}`;
  // 原始 HTTP 请求：fetch 不允许自定义 Host，且需要精确控制分块边界
  const raw = ({ method = 'GET', path: reqPath, headers = {}, chunks = null, chunkDelayMs = 0, timeoutMs = 4000 }) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: secPort, method, path: reqPath, headers: { host: self, ...headers }, setHost: false });
    const timer = setTimeout(() => { req.destroy(); resolve({ status: 0, hung: true, headers: {}, text: '' }); }, timeoutMs);
    req.on('response', (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        clearTimeout(timer);
        const text = Buffer.concat(parts).toString('utf8');
        let body = null;
        try { body = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, text, body });
      });
    });
    req.on('error', (e) => { clearTimeout(timer); resolve({ status: 0, error: e.message, headers: {}, text: '' }); });
    (async () => {
      for (const c of (chunks || [])) {
        req.write(c);
        if (chunkDelayMs) await new Promise((r) => setTimeout(r, chunkDelayMs));
      }
      req.end();
    })();
  });
  const readSettingsFile = () => JSON.parse(fs.readFileSync(path.join(fixture.dataDir, 'settings.json'), 'utf8'));

  try {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const h = await raw({ path: '/health', timeoutMs: 1000 });
      if (h.status === 200) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    // ── 入口守卫：跨站写入 / DNS 重绑定 / 畸形 Host / HEAD ──
    const csrfSettings = await raw({
      method: 'POST', path: '/api/settings',
      headers: { 'content-type': 'text/plain', origin: 'https://evil.example' },
      chunks: [JSON.stringify({ agyExe: 'C:\\evil.exe' })],
    });
    assert.equal(csrfSettings.status, 403, 'cross-site text/plain POST /api/settings is rejected');
    assert.notEqual(readSettingsFile().agyExe, 'C:\\evil.exe', 'cross-site POST must not persist agyExe');
    const crossSiteGet = await raw({ path: '/api/settings', headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSiteGet.status, 403, 'cross-site GET /api/* is rejected');
    const sameOrigin = await raw({
      method: 'POST', path: '/api/settings',
      headers: { 'content-type': 'application/json', origin: `http://${self}`, 'sec-fetch-site': 'same-origin' },
      chunks: [JSON.stringify({ translateThinking: false })],
    });
    assert.equal(sameOrigin.status, 200, 'same-origin dashboard POST still works');
    const rebinding = await raw({ path: '/api/settings', headers: { host: `evil.example:${secPort}`, origin: `http://evil.example:${secPort}` } });
    assert.equal(rebinding.status, 421, 'foreign Host header is rejected when passcode is off (DNS rebinding)');
    assert.equal(rebinding.headers['access-control-allow-origin'], undefined, 'foreign Host never gets ACAO echo');
    for (const badHost of ['[::1', 'a b', '127.0.0.1:99999']) {
      const r = await raw({ path: '/api/state', headers: { host: badHost }, timeoutMs: 2500 });
      assert.ok(!r.hung && r.status >= 400 && r.status < 500, `malformed Host ${JSON.stringify(badHost)} gets a prompt 4xx (got ${r.status})`);
    }
    assert.equal((await raw({ method: 'HEAD', path: '/' })).status, 200, 'HEAD / is served like GET');
    assert.equal((await raw({ method: 'DELETE', path: '/dsh.html' })).status, 405, 'non-GET on static path returns 405');
    const notFound = await raw({ path: '/api/definitely-missing-route' });
    assert.ok(!String(notFound.text).includes('definitely-missing-route'), '404 does not echo request path');

    // ── 统一路径守卫：ADS / 末尾点 / 设备路径别名 + 唯一敏感名单 + 大文件限量读 ──
    const q = (v) => encodeURIComponent(v);
    const dataSettings = path.join(fixture.dataDir, 'settings.json');
    const dataToken = path.join(fixture.dataDir, '.internal-token');
    const localAliases = process.platform === 'win32'
      ? [`${dataSettings}::$DATA`, `${dataSettings}.`, `${dataSettings} `, `\\\\?\\${dataSettings}`, `\\\\127.0.0.1\\c$\\x`]
      : [`\\\\?\\${dataSettings}`, `\\\\127.0.0.1\\c$\\x`];
    for (const alias of localAliases) {
      for (const route of ['/api/fs/local-file', '/api/fs/local-preview']) {
        const r = await raw({ path: `${route}?path=${q(alias)}` });
        assert.ok(r.status === 400 || r.status === 403, `${route} rejects alias ${JSON.stringify(alias)} (got ${r.status})`);
      }
    }
    for (const secret of [dataToken, path.join(fixture.wsDir, '.env.local')]) {
      for (const route of ['/api/fs/local-file', '/api/fs/local-preview']) {
        assert.equal((await raw({ path: `${route}?path=${q(secret)}` })).status, 403, `${route} uses the single sensitive list for ${path.basename(secret)}`);
      }
    }
    assert.equal((await raw({ path: `/api/fs/local-preview?path=${q(fixture.sampleCsv)}` })).status, 200, 'local-preview still previews ordinary files');
    for (const file of ['data/settings.json', 'data/settings.json::$DATA', 'data/.internal-token', 'data/SETTIN~1.JSO', 'workspace/.env.local']) {
      const r = await raw({ path: `/api/fs/read?cwd=${q(fixture.root)}&file=${q(file)}` });
      assert.ok(r.status === 403 || r.status === 404, `/api/fs/read blocks ${file} (got ${r.status})`);
      assert.ok(!/customProviders|smoke-internal-token|SECRET=1/.test(r.text), `/api/fs/read never leaks ${file}`);
    }
    const bigRead = await raw({ path: `/api/fs/read?cwd=${q(fixture.wsDir)}&file=big.log` });
    assert.equal(bigRead.status, 200, 'large file read succeeds');
    assert.equal(bigRead.body?.truncated, true, 'large file read is truncated');
    assert.ok(!bigRead.body?.content.includes('\uFFFD'), 'truncated head has no broken UTF-8 characters');
    assert.equal((await raw({ path: `/api/fs/dirs?path=${q('\\\\?\\C:\\')}` })).status, 400, '/api/fs/dirs rejects device path alias');
    const createExisting = await raw({
      method: 'POST', path: '/api/workspaces/create', headers: { 'content-type': 'application/json' },
      chunks: [JSON.stringify({ parentDir: fixture.wsDir, name: 'existing-dir' })],
    });
    assert.equal(createExisting.status, 409, '/api/workspaces/create cannot claim an existing directory');
    const createNew = await raw({
      method: 'POST', path: '/api/workspaces/create', headers: { 'content-type': 'application/json' },
      chunks: [JSON.stringify({ parentDir: fixture.wsDir, name: 'brand-new-dir' })],
    });
    assert.equal(createNew.status, 200, '/api/workspaces/create still creates new folders');
    const deleteAliases = process.platform === 'win32' ? [aliasTrailingDot, aliasDevice] : [aliasDevice];
    for (const alias of deleteAliases) {
      const del = await raw({
        method: 'POST', path: '/api/workspaces/delete', headers: { 'content-type': 'application/json' },
        chunks: [JSON.stringify({ cwd: alias, confirm: true })],
      });
      assert.ok(del.status === 400 || del.status === 403, `delete refuses alias ${JSON.stringify(alias)} (got ${del.status})`);
      assert.ok(fs.existsSync(dataSettings), 'data directory survives alias delete attempt');
    }
    const { canonicalLocalPath } = await import('../../lib/routes-fs-attachments.mjs');
    const longDir = fs.mkdtempSync(path.join(fixture.root, 'Long Folder Name For Short '));
    let shortDir = '';
    try {
      shortDir = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${longDir}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true }).trim();
    } catch { /* 8.3 短名不可用时跳过 */ }
    if (shortDir && shortDir.toLowerCase() !== longDir.toLowerCase() && fs.existsSync(shortDir)) {
      assert.equal(canonicalLocalPath(shortDir).toLowerCase(), fs.realpathSync.native(longDir).toLowerCase(), 'canonicalLocalPath expands 8.3 short names');
    }

    // ── 请求体解析：UTF-8 跨分块、畸形 / 非对象 JSON、超限 413、客户端中断 ──
    const zhContent = '分块边界中文测试：' + '汉字🙂'.repeat(30000);
    fs.writeFileSync(path.join(fixture.wsDir, 'zh.txt'), 'x', 'utf8');
    const zhBody = Buffer.from(JSON.stringify({ cwd: fixture.wsDir, file: 'zh.txt', content: zhContent }), 'utf8');
    const zhCut = zhBody.indexOf(Buffer.from('汉', 'utf8')) + 1;
    const zhPut = await raw({
      method: 'PUT', path: '/api/fs/write', headers: { 'content-type': 'application/json', 'content-length': zhBody.length },
      chunks: [zhBody.subarray(0, zhCut), zhBody.subarray(zhCut, zhCut + 65537), zhBody.subarray(zhCut + 65537)],
      chunkDelayMs: 30,
    });
    assert.equal(zhPut.status, 200, 'chunked UTF-8 PUT succeeds');
    assert.equal(fs.readFileSync(path.join(fixture.wsDir, 'zh.txt'), 'utf8'), zhContent, 'multi-byte characters split across chunks are not corrupted');
    // ── /api/fs/local-content：非本机访问允许修改已登记工作区内普通文件，拒绝工作区外与敏感文件 ──
    const localWsFile = path.join(fixture.wsDir, 'local-edit.md');
    fs.writeFileSync(localWsFile, '# before', 'utf8');
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-outside-'));
    const outsideFile = path.join(outsideDir, 'outside.md');
    fs.writeFileSync(outsideFile, 'keep-outside', 'utf8');
    try {
      const wsLocalPut = await raw({
        method: 'PUT', path: '/api/fs/local-content',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
        chunks: [JSON.stringify({ path: localWsFile, content: '# after' })],
      });
      assert.equal(wsLocalPut.status, 200, 'non-loopback PUT /api/fs/local-content allows registered workspace files');
      assert.equal(fs.readFileSync(localWsFile, 'utf8'), '# after', 'workspace file updated via local-content');
      const outsidePut = await raw({
        method: 'PUT', path: '/api/fs/local-content',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
        chunks: [JSON.stringify({ path: outsideFile, content: 'pwned' })],
      });
      assert.equal(outsidePut.status, 403, 'non-loopback PUT /api/fs/local-content rejects files outside workspaces');
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'keep-outside', 'outside file remains untouched');
      const secretPut = await raw({
        method: 'PUT', path: '/api/fs/local-content',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
        chunks: [JSON.stringify({ path: path.join(fixture.wsDir, '.env.local'), content: 'PWN=1' })],
      });
      assert.equal(secretPut.status, 403, 'PUT /api/fs/local-content always rejects sensitive files');
    } finally {
      try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    const malformedTargets = [
      ['POST', '/api/settings'], ['PUT', '/api/fs/write'], ['POST', '/api/workspaces/archive'],
      ['POST', '/api/sessions/reorder-pinned'], ['POST', '/api/skills/delete'], ['POST', '/api/translate'], ['POST', '/api/session'],
    ];
    for (const [method, route] of malformedTargets) {
      for (const payload of ['null', '[]', '"x"', '123', '{bad json']) {
        const r = await raw({ method, path: route, headers: { 'content-type': 'application/json' }, chunks: [payload] });
        assert.ok(r.status >= 400 && r.status < 500, `${method} ${route} with ${payload} returns 4xx (got ${r.status})`);
      }
    }
    for (const payload of ['null', '[1]', '{bad json']) {
      assert.equal((await raw({ method: 'POST', path: '/api/settings', headers: { 'content-type': 'application/json' }, chunks: [payload] })).status, 400, `/api/settings answers 400 for ${payload}`);
    }
    assert.equal((await raw({ method: 'POST', path: '/api/settings', headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ customProviders: [null, 'x'] })] })).status, 200, 'non-object customProviders entries are skipped instead of 500');
    const oversize = await raw({
      method: 'POST', path: '/api/settings', headers: { 'content-type': 'application/json', 'content-length': String(65 * 1024 * 1024), connection: 'close' },
      chunks: [JSON.stringify({ agyExe: 'oversize' })],
    });
    assert.equal(oversize.status, 413, 'oversized body gets a real 413 response instead of a reset');
    assert.notEqual(readSettingsFile().agyExe, 'oversize', 'oversized settings body is not applied');
    const { readBody } = await import('../../lib/proxy-http.mjs');
    const { PassThrough } = await import('node:stream');
    const tooBigStream = Object.assign(new PassThrough(), { headers: {}, complete: false });
    const tooBigPromise = readBody(tooBigStream, 64).then(() => 'resolved', (e) => e.statusCode);
    tooBigStream.end(JSON.stringify({ pad: 'x'.repeat(256) }));
    assert.equal(await tooBigPromise, 413, 'streaming oversize body rejects with 413');
    const aborted = Object.assign(new PassThrough(), { headers: {}, complete: false });
    const abortedPromise = readBody(aborted).then(() => 'resolved', (e) => e.statusCode);
    aborted.write('{"a":');
    aborted.destroy();
    assert.equal(await Promise.race([abortedPromise, new Promise((r) => setTimeout(() => r('hung'), 1000))]), 400, 'client abort settles readBody instead of hanging');

    // ── 设置文件：原子写入 + .bak；主文件损坏时保留原件并从备份恢复 ──
    const { createKeystoreSettings } = await import('../../lib/keystore-settings.mjs');
    const ksDir = fs.mkdtempSync(path.join(fixture.root, 'ks-'));
    const ksFile = path.join(ksDir, 'settings.json');
    fs.writeFileSync(ksFile, JSON.stringify({ customProviders: [{ id: 'keep-me', name: 'Keep', baseUrl: 'https://example.invalid/v1', models: [] }] }), 'utf8');
    const ksOpts = { ROOT_DIR, DATA_DIR: ksDir, SETTINGS_FILE: ksFile, log: () => {}, isDeepSeekReasoningModel: () => false, getOpenUpstreamStream: () => null, normalizeGooglePlanName: (x) => x };
    const ks1 = createKeystoreSettings(ksOpts);
    ks1.saveSettings();
    assert.ok(fs.existsSync(`${ksFile}.bak`), 'saveSettings keeps previous version as settings.json.bak');
    assert.deepEqual(fs.readdirSync(ksDir).filter((n) => n.endsWith('.tmp')), [], 'atomic save leaves no temp files');
    const fullText = fs.readFileSync(ksFile, 'utf8');
    fs.writeFileSync(ksFile, fullText.slice(0, Math.floor(fullText.length / 2)), 'utf8');
    const ks2 = createKeystoreSettings(ksOpts);
    assert.equal(ks2.settings.customProviders?.[0]?.id, 'keep-me', 'corrupt settings.json recovers providers from .bak');
    assert.ok(fs.readdirSync(ksDir).some((n) => n.startsWith('settings.json.corrupt-')), 'corrupt settings.json is preserved, never silently overwritten');

    // ── token 估算、Markdown 回溯、会话目录与损坏事件 ──
    const { estimateTextTokens } = await import('../../lib/session-store.mjs');
    const within = (v, ref, tol) => Math.abs(v - ref) <= ref * tol;
    assert.ok(within(estimateTextTokens('汉'.repeat(1000)), 1000, 0.2), 'CJK text estimates ~1 token per character');
    assert.ok(within(estimateTextTokens('🙂'.repeat(500)), 1000, 0.2), 'emoji estimates ~2 tokens each');
    assert.ok(within(estimateTextTokens('abcd'.repeat(1000)), 1000, 0.2), 'ASCII estimates ~4 characters per token');
    const { mergeTurnUsage } = await import('../../lib/token-ledger.mjs');
    assert.equal(mergeTurnUsage({ inputTokens: 'abc', outputTokens: Infinity }, { inputTokens: 5, outputTokens: 2 }).inputTokens, 5, 'mergeTurnUsage ignores non-numeric values instead of producing NaN');
    const vm = await import('node:vm');
    const mdCtx = { document: { addEventListener: () => {} }, navigator: {}, activeWorkspaceCwd: () => ROOT_DIR, api: async () => ({}), toast: () => {} };
    mdCtx.window = mdCtx;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'engine', 'markdown.js'), 'utf8'), mdCtx);
    const mdStart = Date.now();
    mdCtx.md('[a]('.repeat(40000));
    mdCtx.md('['.repeat(80000));
    assert.ok(Date.now() - mdStart < 1500, `pathological markdown links render in linear time (${Date.now() - mdStart}ms)`);
    assert.ok(mdCtx.md('[doc](https://example.com/a)').includes('href="https://example.com/a"'), 'ordinary markdown links still render');
    const badCwd = await raw({
      method: 'POST', path: '/api/session', headers: { 'content-type': 'application/json' },
      chunks: [JSON.stringify({ cwd: path.join(fixture.root, 'does-not-exist') })],
    });
    assert.equal(badCwd.status, 400, 'creating a session in a missing directory is rejected instead of silently falling back');
    const tailWithJunk = await raw({ path: `/api/session/${fixture.sid}?tail=100` });
    assert.equal(tailWithJunk.status, 200, 'session file containing null / non-object events still loads');
    const longName = await raw({
      method: 'POST', path: '/api/workspaces/create', headers: { 'content-type': 'application/json' },
      chunks: [JSON.stringify({ parentDir: fixture.wsDir, name: 'n'.repeat(260) })],
    });
    assert.equal(longName.status, 400, 'over-long folder name is a 400, not a 500');

    console.log('[smoke] security hardening suite passed');
  } catch (err) {
    if (stderrBuf) console.error('[smoke] child stderr:\n' + stderrBuf);
    throw err;
  } finally {
    await stopChild(child);
    try { fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}
