/**
 * 架构与前端体验测试域（断言逻辑由同域测试入口 ext-architecture.test.mjs 注册执行）。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createAppContext, createAssetVersionInjector, createAsyncLogger, createEventBus, createVirtualAssetBundler } from '../../lib/app-context.mjs';
import { createRuntimeRegistry } from '../../lib/runtime-adapter.mjs';
import { createSessionStore } from '../../lib/session-store.mjs';
import { createSessionRoutes, getProtectedWorkspaceDeleteReason } from '../../lib/routes-sessions.mjs';
import { ROOT_DIR, initTestGitRepo, invokeRouteHandler, makeAcpRuntimeDeps, makeSessionStoreDeps, makeSseCaptureSet, readPublicFiles } from './helpers.mjs';
function makeWideDiffFixture() {
  const bigBase = Array.from({ length: 2000 }, (_, i) => `const line_${i} = ${i};`);
  const bigNext = [...bigBase];
  bigNext[10] = 'const line_10 = "edited-top-1";';
  bigNext[11] = 'const line_11 = "edited-top-2";';
  bigNext[1990] = 'const line_1990 = "edited-bot-1";';
  bigNext[1991] = 'const line_1991 = "edited-bot-2";';
  bigNext[1992] = 'const line_1992 = "edited-bot-3";';
  return { bigOldStr: `${bigBase.join('\n')}\n`, bigNewStr: `${bigNext.join('\n')}\n` };
}

function semverAtLeast(actual, minimum) {
  const a = String(actual || '').split('.').map((n) => parseInt(n, 10) || 0);
  const b = String(minimum || '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const da = a[i] || 0;
    const db = b[i] || 0;
    if (da !== db) return da > db;
  }
  return true;
}

export async function runCorePlatformAndSearchChecks() {
  // 1. AppContext + EventBus + AsyncLogger + AssetVersionInjector
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-arch-core-'));
  try {
    const bus = createEventBus();
    const seen = [];
    const off = bus.on('ping', (p) => seen.push(p));
    bus.emit('ping', 'a');
    off();
    bus.emit('ping', 'b');
    assert.deepEqual(seen, ['a'], 'EventBus subscribes, emits, and unsubscribes cleanly');

    const ctx = createAppContext({ bus });
    ctx.register('demo', { ok: true });
    assert.equal(ctx.get('demo')?.ok, true, 'AppContext registers and retrieves domain services');

    const logger = createAsyncLogger({ logDir: path.join(tmpDir, 'logs'), prefix: 'test' });
    logger('hello-async-log');
    logger.flushSync();
    const logContent = fs.readFileSync(logger.getLogFile(), 'utf8');
    assert.ok(logContent.includes('hello-async-log'), 'AsyncLogger flushes buffered log lines to daily log file');
    logger.close();

    const pubDir = path.join(tmpDir, 'pub');
    fs.mkdirSync(pubDir, { recursive: true });
    const jsPath = path.join(pubDir, 'app.js');
    fs.writeFileSync(jsPath, 'console.log(1);', 'utf8');
    const injector = createAssetVersionInjector(pubDir);
    const out1 = injector.inject('<script src="/app.js?v=old"></script><meta name="agy-lazy-script" data-lazy-src="/app.js">');
    assert.ok(!out1.includes('?v=old') && /\/app\.js\?v=[0-9a-z]+-[0-9a-z]+/.test(out1), 'AssetVersionInjector replaces manual ?v= with computed mtime+size hash');
    assert.ok(/data-lazy-src="\/app\.js\?v=[0-9a-z]+-[0-9a-z]+"/.test(out1), 'AssetVersionInjector versions data-lazy-src attributes');
    fs.writeFileSync(jsPath, 'console.log(123456789);', 'utf8');
    const out2 = injector.inject('<script src="/app.js"></script>');
    assert.notEqual(out1.match(/\?v=([0-9a-z-]+)/)?.[1], out2.match(/\?v=([0-9a-z-]+)/)?.[1], 'AssetVersionInjector refreshes hash when file changes');

    // 2. Unified Dual-ACP RuntimeAdapter registry (agy + kimi)
    const registry = createRuntimeRegistry({
      parseCustomModel: (m) => (String(m).startsWith('custom:') ? { providerId: 'p1', modelId: 'm1' } : null),
    });
    assert.equal(registry.listAdapters().length, 2, 'runtime registry exposes agy and kimi');
    assert.equal(registry.resolveAdapterId({ model: 'gemini-4-neon' }), 'agy', 'resolves agy adapter for Antigravity official models');
    assert.equal(registry.resolveAdapterId({ model: 'custom:p1:m1' }), 'kimi', 'resolves kimi ACP adapter when custom model selected');
    assert.equal(registry.get('kimi').getCapabilities().protocol, 'acp', 'kimi runs over ACP protocol');
    assert.equal(registry.get('agy').getCapabilities().protocol, 'acp', 'agy runs over ACP protocol');
    assert.equal(registry.healthSummary().defaultThirdPartyHarness, 'kimi', 'healthSummary reports kimi as default third-party harness');

    // 4. Cross-session full-text search (loaded + disk-only unloaded + archived filter)
    const sessDir = path.join(tmpDir, 'sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    const store = createSessionStore(makeSessionStoreDeps(tmpDir, { SESSIONS_DIR: sessDir, isSessionTaskBusy: () => false }));
    const sLoaded = {
      id: '11111111-1111-4111-8111-111111111111',
      title: '内存会话',
      cwd: tmpDir,
      archived: false,
      updatedAt: 3000,
      _eventsLoaded: true,
      events: [
        { t: 'user', text: '排查 NeonProxy 断流问题', ts: 1000 },
        { t: 'chunk', text: '已经定位到 NeonProxy 隧道超时。', ts: 1500 },
      ],
    };
    const sDiskOnly = {
      id: '22222222-2222-4222-8222-222222222222',
      title: '磁盘未加载会话',
      cwd: tmpDir,
      archived: false,
      updatedAt: 2000,
      _eventsLoaded: false,
      events: [],
    };
    fs.writeFileSync(path.join(sessDir, `${sDiskOnly.id}.json`), JSON.stringify({
      events: [{ t: 'user', text: '记录一下 NeonProxy 配置方案，路径 C:\\Users\\demo\\app.mjs 且 say "hello"', ts: 900 }],
    }), 'utf8');
    const sArchived = {
      id: '33333333-3333-4333-8333-333333333333',
      title: '旧归档会话',
      cwd: tmpDir,
      archived: true,
      updatedAt: 1000,
      _eventsLoaded: true,
      events: [{ t: 'user', text: '早期 NeonProxy 笔记', ts: 500 }],
    };
    store.panelSessions.set(sLoaded.id, sLoaded);
    store.panelSessions.set(sDiskOnly.id, sDiskOnly);
    store.panelSessions.set(sArchived.id, sArchived);

    const searchRes = store.searchAllSessions('neonproxy');
    assert.equal(searchRes.totalSessions, 2, 'excludes archived sessions by default and finds both loaded and disk-only sessions');
    assert.equal(searchRes.groups[0].sessionId, sLoaded.id, 'orders hits by updatedAt descending');
    assert.equal(searchRes.groups[1].sessionId, sDiskOnly.id, 'searches unloaded disk sessions cleanly');
    assert.equal(sDiskOnly._eventsLoaded, false, 'disk scan does not hydrate unloaded session into resident memory');
    const searchWithArch = store.searchAllSessions('neonproxy', { includeArchived: true });
    assert.equal(searchWithArch.totalSessions, 3, 'includes archived sessions when includeArchived=true');
    const searchWinPath = store.searchAllSessions('C:\\Users\\demo\\app.mjs');
    assert.equal(searchWinPath.totalSessions, 1, 'disk prefilter matches escaped Windows backslash paths in JSON');
    assert.equal(searchWinPath.groups[0].sessionId, sDiskOnly.id, 'finds unloaded session by Windows path');
    const searchQuoted = store.searchAllSessions('say "hello"');
    assert.equal(searchQuoted.totalSessions, 1, 'disk prefilter matches JSON-escaped double quotes');
    assert.equal(searchQuoted.groups[0].sessionId, sDiskOnly.id, 'finds unloaded session by quoted text');

    // 5. Frontend UX & lazy-loading contract checks

    // 7. Workspace remove/permanent delete safety guard, routes & frontend confirm dialog
    assert.ok(getProtectedWorkspaceDeleteReason('C:\\', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', platform: 'win32' }), 'blocks drive root');
    assert.ok(getProtectedWorkspaceDeleteReason('C:\\Users\\alice', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', platform: 'win32' }), 'blocks user home dir');
    assert.ok(getProtectedWorkspaceDeleteReason('C:\\Users\\alice\\Desktop', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', platform: 'win32' }), 'blocks Desktop root');
    assert.equal(getProtectedWorkspaceDeleteReason('C:\\Users\\alice\\Desktop\\demo-proj', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', platform: 'win32' }), '', 'allows project subfolder under Desktop');
    assert.ok(getProtectedWorkspaceDeleteReason('C:\\Users\\alice\\.gemini\\config', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', tempDir: 'C:\\Users\\alice\\AppData\\Local\\Temp', platform: 'win32' }), 'blocks .gemini subtree');
    assert.ok(getProtectedWorkspaceDeleteReason('C:\\Users\\alice\\AppData\\Roaming\\Code', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', tempDir: 'C:\\Users\\alice\\AppData\\Local\\Temp', platform: 'win32' }), 'blocks AppData\\Roaming subtree');
    assert.ok(getProtectedWorkspaceDeleteReason('C:\\Users\\alice\\AppData\\Local\\Temp', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', tempDir: 'C:\\Users\\alice\\AppData\\Local\\Temp', platform: 'win32' }), 'blocks system Temp root itself');
    assert.equal(getProtectedWorkspaceDeleteReason('C:\\Users\\alice\\AppData\\Local\\Temp\\sandbox-proj', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', tempDir: 'C:\\Users\\alice\\AppData\\Local\\Temp', platform: 'win32' }), '', 'allows disposable project folder inside system Temp');
    assert.ok(getProtectedWorkspaceDeleteReason('C:\\app', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', platform: 'win32' }), 'blocks running app root');
    assert.ok(getProtectedWorkspaceDeleteReason('C:\\app\\data\\sessions', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', platform: 'win32' }), 'blocks data subtree');
    assert.ok(getProtectedWorkspaceDeleteReason('C:\\Windows\\System32', { rootDir: 'C:\\app', dataDir: 'C:\\app\\data', homeDir: 'C:\\Users\\alice', platform: 'win32' }), 'blocks Windows system dir');
    assert.ok(getProtectedWorkspaceDeleteReason('/usr/local', { rootDir: '/srv/app', dataDir: '/srv/app/data', homeDir: '/home/alice', platform: 'linux' }), 'blocks POSIX system subtree');
    assert.equal(getProtectedWorkspaceDeleteReason('/home/alice/projects/demo', { rootDir: '/srv/app', dataDir: '/srv/app/data', homeDir: '/home/alice', platform: 'linux' }), '', 'allows normal POSIX project dir');

    // Live route check for /api/workspaces/delete
    const wsParent = path.join(tmpDir, 'ws-tests');
    const wsTarget = path.join(wsParent, 'disposable-project');
    const wsKeep = path.join(wsParent, 'keep-project');
    fs.mkdirSync(wsTarget, { recursive: true });
    fs.mkdirSync(wsKeep, { recursive: true });
    fs.writeFileSync(path.join(wsTarget, 'hello.txt'), 'bye', 'utf8');
    const mockSettings = {
      cwd: wsTarget,
      workspaces: [wsTarget, wsKeep],
      workspaceNames: { [wsTarget.toLowerCase()]: '临时项目' },
      hiddenWorkspaces: [],
    };
    const mockSessions = new Map();
    const sInWs = {
      id: '44444444-4444-4444-8444-444444444444',
      cwd: wsTarget,
      archived: false,
      asks: new Map(),
      subagents: new Map(),
      sse: new Set(),
    };
    const sOther = {
      id: '55555555-5555-4555-8555-555555555555',
      cwd: wsKeep,
      archived: false,
      asks: new Map(),
      subagents: new Map(),
      sse: new Set(),
    };
    mockSessions.set(sInWs.id, sInWs);
    mockSessions.set(sOther.id, sOther);
    const mockDeleted = new Set();
    const mockDirty = new Set([sInWs.id]);
    let releasedCount = 0;
    let savedSettingsCount = 0;
    const wsRoutes = createSessionRoutes({
      BOOT_ID: 'ws-test',
      ROOT_DIR,
      DATA_DIR: path.join(tmpDir, 'data-dir'),
      SESSIONS_DIR: sessDir,
      validCwd: (d) => Boolean(d && fs.existsSync(d) && fs.statSync(d).isDirectory()),
      log: () => {},
      settings: mockSettings,
      saveSettings: () => { savedSettingsCount += 1; },
      publicSettings: () => ({ ...mockSettings }),
      isLoopbackReq: () => false,
      releaseAgentsForWorkspace: () => { releasedCount += 1; return 1; },
      panelSessions: mockSessions,
      ensureSessionLoaded: () => {},
      dirtySessionIds: mockDirty,
      deletedSessionIds: mockDeleted,
      scheduleSaveSessions: () => {},
      notifySessionsListChanged: () => {},
      purgeAgyConversation: () => {},
      abortActiveTurn: () => {},
      isSessionTaskBusy: () => false,
      stopSubagent: () => true,
    });

    const invokeWsRoute = async (method, reqPath, bodyObj = null) => {
      const u = new URL(reqPath, 'http://127.0.0.1:7791');
      const { status, body } = await invokeRouteHandler(
        (req, res, ...args) => wsRoutes.handleSessionRoute(req, res, ...args),
        { method, url: reqPath, body: bodyObj ?? undefined, headers: { host: '127.0.0.1:7791' }, extraArgs: [u, u.pathname] },
      );
      return { status, json: body ?? {} };
    };

    const delNoConfirm = await invokeWsRoute('POST', '/api/workspaces/delete', { cwd: wsTarget, confirm: false });
    assert.equal(delNoConfirm.status, 400, 'rejects permanent delete without confirm: true');
    assert.equal(fs.existsSync(wsTarget), true, 'folder untouched when confirm missing');

    const delOk = await invokeWsRoute('POST', '/api/workspaces/delete', { cwd: wsTarget, confirm: true });
    assert.equal(delOk.status, 200, 'deletes registered temp workspace permanently');
    assert.equal(fs.existsSync(wsTarget), false, 'workspace directory removed from disk');
    assert.equal(fs.existsSync(wsKeep), true, 'sibling workspace directory preserved');
    assert.deepEqual(delOk.json.removedSessions, [sInWs.id], 'removes only sessions inside deleted workspace');
    assert.equal(mockSessions.has(sInWs.id), false);
    assert.equal(mockSessions.has(sOther.id), true);
    assert.equal(mockDeleted.has(sInWs.id), true);
    assert.equal(mockSettings.cwd, wsKeep, 'falls back default cwd to remaining valid workspace');
    assert.equal(mockSettings.workspaces.length, 1);
    assert.ok(releasedCount >= 1 && savedSettingsCount >= 1, 'releases workspace agents and persists settings');

    // Live route check for /api/workspaces/rename (real disk folder rename + settings/session path migration)
    const { validateWorkspaceFolderName } = await import('../../lib/routes-workspaces.mjs');
    assert.equal(validateWorkspaceFolderName('合法项目-2026').ok, true, 'accepts valid workspace folder name');
    assert.equal(validateWorkspaceFolderName('bad/name').ok, false, 'rejects slash in folder name');
    assert.equal(validateWorkspaceFolderName('CON', 'win32').ok, false, 'rejects Windows reserved device name');
    const renBad = await invokeWsRoute('POST', '/api/workspaces/rename', { cwd: wsKeep, name: 'a/b' });
    assert.equal(renBad.status, 400, 'rejects invalid target folder name');
    const wsRenamedPath = path.join(wsParent, 'renamed-project');
    fs.writeFileSync(path.join(wsKeep, 'marker.txt'), 'keep', 'utf8');
    const renOk = await invokeWsRoute('POST', '/api/workspaces/rename', { cwd: wsKeep, name: 'renamed-project' });
    assert.equal(renOk.status, 200, 'renames registered temp workspace folder on disk');
    assert.equal(renOk.json.renamedOnDisk, true, 'reports disk rename performed');
    assert.equal(fs.existsSync(wsKeep), false, 'old folder path no longer exists');
    assert.equal(fs.existsSync(path.join(wsRenamedPath, 'marker.txt')), true, 'new folder path preserves files');
    assert.equal(mockSettings.cwd, wsRenamedPath, 'updates default cwd to renamed folder path');
    assert.equal(sOther.cwd, wsRenamedPath, 'updates associated session cwd to renamed folder path');
    assert.deepEqual(renOk.json.updatedSessions, [sOther.id], 'reports updated session ids');
    // Conflict check when another sibling folder already uses target name
    const wsDup = path.join(wsParent, 'dup-project');
    fs.mkdirSync(wsDup, { recursive: true });
    const renDup = await invokeWsRoute('POST', '/api/workspaces/rename', { cwd: wsRenamedPath, name: 'dup-project' });
    assert.equal(renDup.status, 409, 'rejects renaming onto an existing sibling directory');

    // Official `agy usage --json` payload parsing (structured groups with 5h + weekly buckets)
    const { parseAgyUsageJsonPayload } = await import('../../lib/quota-google.mjs');
    const agyUsageJsonSample = JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      response: 'Gemini Models\tWeekly Limit Remaining\t71%\t2026-12-21T02:55:51Z\n...',
      command: {
        name: 'usage',
        data: {
          description: 'Within each group, models share a weekly limit and a 5-hour limit...',
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)',
              buckets: [
                { id: 'gemini-weekly', name: 'Weekly Limit Remaining', description: 'weekly bucket', window: 'weekly', remaining_fraction: 0.7086383700370789, reset_time: '2026-12-21T02:55:51Z' },
                { id: 'gemini-5h', name: 'Five Hour Limit Remaining', description: '5h bucket', window: '5h', remaining_fraction: 0.7392192482948303, reset_time: '2026-12-14T21:13:32Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
              buckets: [
                { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
                { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    });
    const parsedUsageJson = parseAgyUsageJsonPayload(agyUsageJsonSample);
    assert.equal(parsedUsageJson.ok, true, 'parses official agy usage --json payload');
    assert.equal(parsedUsageJson.structured, true, 'usage --json payload is flagged structured');
    assert.equal(parsedUsageJson.source, 'agy-usage-json', 'usage --json payload keeps official source tag');
    assert.equal(parsedUsageJson.groups.length, 2, 'usage --json exposes Gemini + Claude/GPT groups');
    const parsedGeminiGroup = parsedUsageJson.groups[0];
    assert.equal(parsedGeminiGroup.label, 'Gemini Models');
    assert.equal(parsedGeminiGroup.name, 'Gemini Models');
    assert.deepEqual(parsedGeminiGroup.models, ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen', 'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'Orchestrator (Argon)'], 'extracts Gemini models from group description');
    assert.equal(parsedGeminiGroup.buckets.length, 2);
    const gemWeekly = parsedGeminiGroup.buckets.find((b) => b.window === 'weekly');
    const gem5h = parsedGeminiGroup.buckets.find((b) => b.window === '5h');
    assert.equal(gemWeekly.id, 'gemini-weekly');
    assert.equal(gemWeekly.remainingPct, 70.9, 'weekly remaining percentage rounds to 1 decimal');
    assert.equal(gemWeekly.usedPct, 29.1, 'weekly used percentage complements remaining');
    assert.equal(gemWeekly.resetAt, '2026-12-21T02:55:51Z', 'weekly reset time preserved');
    assert.equal(gem5h.id, 'gemini-5h');
    assert.equal(gem5h.remainingPct, 73.9, '5h remaining percentage rounds to 1 decimal');
    assert.equal(gem5h.usedPct, 26.1, '5h used percentage complements remaining');
    assert.equal(gem5h.resetAt, '2026-12-14T21:13:32Z', '5h reset time preserved');
    const parsedThirdPartyGroup = parsedUsageJson.groups[1];
    assert.equal(parsedThirdPartyGroup.label, 'Claude and GPT models');
    assert.deepEqual(parsedThirdPartyGroup.models, ['Claude Opus 5.5', 'Claude Sonnet 5.5'], 'extracts Claude/GPT models from 3p group description');
    assert.equal(parsedThirdPartyGroup.buckets.length, 2);
    assert.equal(parsedThirdPartyGroup.buckets.find((b) => b.id === '3p-weekly').remainingPct, 100, '3p weekly bucket at 100%');
    assert.equal(parsedThirdPartyGroup.buckets.find((b) => b.id === '3p-weekly').usedPct, 0, '3p weekly used at 0%');
    assert.equal(parsedThirdPartyGroup.buckets.find((b) => b.id === '3p-5h').window, '5h', '3p 5h bucket window preserved');
    assert.equal(parsedUsageJson.description, 'Within each group, models share a weekly limit and a 5-hour limit...', 'top-level description preserved');

    const usageWithLogNoise = `[2026-12-15T00:00:00Z] INFO starting agy usage --json\n${agyUsageJsonSample}\n[2026-12-15T00:00:01Z] INFO done`;
    const parsedNoisy = parseAgyUsageJsonPayload(usageWithLogNoise);
    assert.equal(parsedNoisy.ok, true, 'tolerates log lines before/after agy usage --json payload');
    assert.equal(parsedNoisy.groups.length, 2, 'noisy stdout still yields both quota groups');
    assert.equal(parsedNoisy.groups[0].buckets.find((b) => b.window === 'weekly').remainingPct, 70.9, 'noisy stdout preserves parsed bucket percentages');
    assert.equal(parseAgyUsageJsonPayload('').ok, false, 'empty usage --json output fails cleanly');
    assert.equal(parseAgyUsageJsonPayload('not json at all').ok, false, 'non-JSON usage --json output fails cleanly');

    // 9. Zero-build virtual bundler, lazy settings, SSR auth fast-path & early data prefetch
    const bundleDir = path.join(tmpDir, 'vbundle');
    fs.mkdirSync(path.join(bundleDir, 'styles'), { recursive: true });
    fs.writeFileSync(path.join(bundleDir, 'styles', 'a.css'), 'body{color:#111}', 'utf8');
    fs.writeFileSync(path.join(bundleDir, 'styles', 'b.css'), '.x{color:#222}', 'utf8');
    fs.writeFileSync(path.join(bundleDir, 'a.js'), 'window.__A = 1;', 'utf8');
    fs.writeFileSync(path.join(bundleDir, 'b.js'), 'window.__B = 2;', 'utf8');
    fs.writeFileSync(path.join(bundleDir, 'lazy1.js'), 'window.__L1 = 1;', 'utf8');
    fs.writeFileSync(path.join(bundleDir, 'lazy2.js'), 'window.__L2 = 2;', 'utf8');
    const sampleHtml = [
      '<link rel="stylesheet" href="/styles/a.css?v=1">',
      '<link rel="stylesheet" href="/styles/b.css?v=1">',
      '<meta name="agy-lazy-script" data-module="settings" data-lazy-src="/lazy1.js?v=1">',
      '<meta name="agy-lazy-script" data-module="settings" data-lazy-src="/lazy2.js?v=1">',
      '<script src="/a.js?v=1"></script>',
      '<script src="/b.js?v=1"></script>',
    ].join('\n');
    fs.writeFileSync(path.join(bundleDir, 'demo.html'), sampleHtml, 'utf8');
    const bundler = createVirtualAssetBundler(bundleDir);
    const bCss1 = bundler.getBundle('demo.css');
    const bJs1 = bundler.getBundle('demo.js');
    const bLazy1 = bundler.getBundle('demo--lazy-settings.js');
    assert.ok(bCss1 && bCss1.body.toString('utf8').includes('.x{color:#222}') && bCss1.gz && bCss1.br, 'virtual CSS bundle merges & pre-compresses with gzip+brotli');
    assert.ok(bJs1 && bJs1.body.toString('utf8').includes('window.__B = 2') && bJs1.gz && bJs1.br, 'virtual JS bundle merges & pre-compresses with gzip+brotli');
    assert.ok(bLazy1 && bLazy1.body.toString('utf8').includes('window.__L2 = 2') && bLazy1.gz && bLazy1.br, 'virtual lazy-module bundle merges & pre-compresses with gzip+brotli');
    const rewritten = bundler.rewriteHtml(sampleHtml, 'demo.html');
    assert.ok(rewritten.includes(`/bundle/demo.css?v=${bCss1.version}`) && !rewritten.includes('/styles/b.css'), 'rewriteHtml collapses CSS links into 1 virtual bundle');
    assert.ok(rewritten.includes(`/bundle/demo.js?v=${bJs1.version}`) && !rewritten.includes('/b.js'), 'rewriteHtml collapses JS scripts into 1 virtual bundle');
    assert.ok(rewritten.includes(`/bundle/demo--lazy-settings.js?v=${bLazy1.version}`) && !rewritten.includes('/lazy2.js'), 'rewriteHtml collapses multi-script lazy modules into 1 virtual bundle');
    fs.writeFileSync(path.join(bundleDir, 'b.js'), 'window.__B = 999999;', 'utf8');
    const bJs2 = bundler.getBundle('demo.js');
    assert.notEqual(bJs2.version, bJs1.version, 'virtual bundle auto-invalidates when any constituent file changes');
    fs.writeFileSync(path.join(bundleDir, 'lazy2.js'), 'window.__L2 = 777;', 'utf8');
    const bLazy2 = bundler.getBundle('demo--lazy-settings.js');
    assert.notEqual(bLazy2.version, bLazy1.version, 'virtual lazy-module bundle auto-invalidates when constituent file changes');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
  console.log('[smoke] core platform, search & virtual bundler checks passed');
}

export async function runSilentAbortAndCheckpointChecks() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-arch-cp-'));
  try {

    // 10. Silent upstream abort detection, Shift+0 graceful restart, storage cleanup, checkpoints, workspace prefs & split fonts
    const { createTurnCheckpointStore, analyzeTurnToolEvents, isReadOnlyShellCommand } = await import('../../lib/turn-checkpoint.mjs');
    const { diffLineStats, diffLineOps, formatUnifiedDiffHunks } = await import('../../lib/line-diff.mjs');
    const { compactStoredDiffEntry } = await import('../../lib/session-store.mjs');
    const { detectSilentUpstreamAbort, createAcpRuntime, formatReplayTurnLines } = await import('../../lib/acp-runtime.mjs');
    const { normalizeWorkspacePrefs, getWorkspacePref } = await import('../../lib/keystore-settings.mjs');

    assert.equal(
      detectSilentUpstreamAbort(
        { stopReason: 'end_turn' },
        { stepText: '⚠ NOT_FOUND (code 404): Requested entity was not found.', tailText: '⚠ NOT_FOUND (code 404): Requested entity was not found.' },
      )?.reason,
      'swallowed_404',
      'detects standalone swallowed 404 error',
    );
    assert.equal(
      detectSilentUpstreamAbort(
        { stopReason: 'end_turn' },
        { stepText: '已完成前置检查\n⚠ NOT_FOUND (code 404): Requested entity was not found.', tailText: '⚠ NOT_FOUND (code 404): Requested entity was not found.' },
      )?.reason,
      'swallowed_404',
      'detects trailing swallowed 404 banner appended after prior output',
    );
    const proseAbout404 = '排查说明：刚才日志里的 NOT_FOUND (code 404): Requested entity was not found. 是上游节点缓存失效导致，现已完成修复并补充回归测试。'.repeat(3);
    assert.equal(
      detectSilentUpstreamAbort({ stopReason: 'end_turn' }, { stepText: proseAbout404, tailText: proseAbout404 }),
      null,
      'does not false-trigger on normal prose mentioning NOT_FOUND 404',
    );
    assert.equal(
      detectSilentUpstreamAbort({ stopReason: 'cancelled' }, { turnCancelMode: null })?.reason,
      'unexpected_cancel',
      'detects unexpected kernel cancelled without user cancel',
    );
    assert.equal(
      detectSilentUpstreamAbort({ stopReason: 'cancelled' }, { turnCancelMode: 'user' }),
      null,
      'ignores cancelled when initiated by user',
    );
    assert.equal(
      detectSilentUpstreamAbort({ stopReason: 'cancelled' }, { repetitionStopped: true }),
      null,
      'ignores cancelled when stopped by repetition guard',
    );

    // Restart session/load priority over blank warmSession + recent 1-2 turn replay preservation
    const acpSessMap = new Map();
    const acpRt = createAcpRuntime(makeAcpRuntimeDeps({
      UPLOADS_DIR: tmpDir,
      CFG: {},
      settings: { cwd: tmpDir, harness: 'agy', defaultPermissionMode: 'auto' },
      saveSettings: () => {},
      syncAgyTokenStores: async () => {},
      pushDebug: () => {},
      askOn: false,
      hasChromeDevtoolsMcp: () => false,
      hasExtraMcps: () => false,
      buildMcpServers: () => [],
      panelSessions: acpSessMap,
      ensureSessionLoaded: () => {},
      scheduleSaveSessions: () => {},
      addMetricStep: () => {},
      reportedGenerationTokens: () => 0,
      buildDshTurnMeta: () => null,
      finalizeSessionStepsOnCleanDone: () => false,
      publicSwarm: () => null,
      ensureSessionSwarm: () => ({}),
      clearUnsolicitedBusy: () => {},
      isSessionTurnActive: () => false,
      handleUpdate: () => {},
      handlePermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      resolveModelMaxContext: () => 256000,
      listCustomModels: () => [],
      parseCustomModel: () => null,
      publicQueue: () => [],
      countRunningSubagents: () => 0,
      getSessionAwaitingKind: () => null,
      notifySessionsListChanged: () => {},
      submitPlanApprovalInSession: async () => ({ ok: true }),
      saveSessionImages: () => [],
      coalesceHistoryTurns: () => [],
      buildReferencedSessionsContext: () => '',
      runCustomPrompt: async () => ({}),
      bustModelCaches: () => {},
      recordTokenUsage: () => {},
      customAborts: new Map(),
      ensureCdpBrowser: async () => {},
      subagentPerms: new Map(),
      stopSubagent: () => {},
    }));
    const rpcCalls = [];
    const fakeLoadAgent = {
      harness: 'agy',
      cwd: tmpDir,
      alive: true,
      caps: { models: [], modes: [], commands: [] },
      updateSink: new Map(),
      perm: new Map(),
      warmSession: { sessionId: 'warm-blank-1', modes: { currentModeId: 'auto' } },
      warmCreatedAt: Date.now(),
      conn: {
        agent: {
          request: async (method, params) => {
            rpcCalls.push({ method, params });
            if (method === 'session/load') {
              if (params.sessionId === 'broken-old-sid') throw new Error('session not found');
              return { modes: { currentModeId: 'auto' } };
            }
            if (method === 'session/new') return { sessionId: 'fresh-new-sid', modes: { currentModeId: 'auto' } };
            return {};
          },
        },
      },
    };
    const existingSess = {
      id: 'sess-reload-1',
      sid: 'persisted-old-sid',
      cwd: tmpDir,
      mode: 'auto',
      sse: new Set(),
      events: [{ t: 'user', text: 'earlier task' }, { t: 'chunk', text: 'done earlier' }],
      _needsContextReplay: false,
    };
    acpSessMap.set(existingSess.id, existingSess);
    await acpRt.bindAcpSession(existingSess, { dedicatedAgent: fakeLoadAgent });
    assert.equal(rpcCalls[0]?.method, 'session/load', 'persisted session calls session/load before touching warmSession');
    assert.equal(rpcCalls[0]?.params?.sessionId, 'persisted-old-sid', 'loads original persisted sid');
    assert.equal(existingSess.sid, 'persisted-old-sid', 'keeps original sid instead of replacing with blank warmSession');
    assert.equal(existingSess._needsContextReplay, false, 'native session/load does not trigger text replay');
    assert.equal(fakeLoadAgent.warmSession?.sessionId, 'warm-blank-1', 'blank warmSession stays untouched for genuinely new sessions');

    // When session/load fails, falls back cleanly to warmSession and marks _needsContextReplay=true
    const brokenSess = {
      id: 'sess-reload-2',
      sid: 'broken-old-sid',
      cwd: tmpDir,
      mode: 'auto',
      sse: new Set(),
      events: [{ t: 'user', text: 'earlier task' }, { t: 'chunk', text: 'done earlier' }],
      _needsContextReplay: false,
    };
    acpSessMap.set(brokenSess.id, brokenSess);
    await acpRt.bindAcpSession(brokenSess, { dedicatedAgent: fakeLoadAgent });
    assert.equal(brokenSess.sid, 'warm-blank-1', 'failed session/load falls back to warmSession');
    assert.equal(brokenSess._needsContextReplay, true, 'failed session/load enables context replay so history is not lost');

    // Model rejection: retry same model 3 times, never switch models, then throw friendly error
    {
      const rejectCalls = [];
      const rejectSess = {
        id: 'sess-model-reject',
        sid: 'sid-model-reject',
        cwd: tmpDir,
        model: 'gemini-4-neon',
        thought: 'high',
        sse: new Set(),
        events: [],
        agent: null,
      };
      const rejectAgent = {
        harness: 'agy',
        cwd: tmpDir,
        alive: true,
        _defaultModelId: 'gemini-4-neon-high',
        _activeModel: '',
        caps: {
          models: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
            { modelId: 'gemini-4-hydrogen-high', name: 'Gemini Hydrogen (High)' },
          ],
          modes: [],
          commands: [],
        },
        updateSink: new Map(),
        perm: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              rejectCalls.push({ method, params });
              if (method === 'session/set_config_option' && params.configId === 'model') {
                throw new Error('Unknown model ID: ' + params.value);
              }
              if (method === 'session/set_config_option' && params.configId === 'thought_level') {
                return { configOptions: [{ id: 'thought_level', currentValue: params.value }] };
              }
              return {};
            },
          },
        },
      };
      rejectSess.agent = rejectAgent;
      acpSessMap.set(rejectSess.id, rejectSess);
      await assert.rejects(
        () => acpRt.applySessionModel(rejectSess, 'gemini-4-neon', 'high'),
        (err) => {
          const msg = String(err?.message || '');
          return err?.code === 'MODEL_REJECTED'
            && msg.includes('连续尝试 3 次')
            && msg.includes('Gemini Neon (High)')
            && !msg.includes('MODEL_PLACEHOLDER')
            && !msg.includes('自动切换');
        },
        'reports friendly rejection error after 3 attempts without fallback',
      );
      const modelCalls = rejectCalls.filter((c) => c.method === 'session/set_config_option' && c.params?.configId === 'model');
      assert.equal(modelCalls.length, 3, 'retries the rejected model exactly 3 times');
      assert.ok(modelCalls.every((c) => c.params?.value === 'gemini-4-neon-high'), 'never switches to a different model on rejection');
      assert.ok(!rejectCalls.some((c) => c.method === 'session/new'), 'does not refresh model catalog or try fallback models');
      assert.equal(rejectSess.model, 'gemini-4-neon', 'session model stays unchanged after failed bind');
    }

    // Model retry succeeds on the 3rd consecutive attempt with the same model
    {
      const retryCalls = [];
      let attempts = 0;
      const retrySess = {
        id: 'sess-model-retry-ok',
        sid: 'sid-model-retry-ok',
        cwd: tmpDir,
        model: 'gemini-4-neon',
        thought: 'high',
        sse: new Set(),
        events: [],
        agent: null,
      };
      const retryAgent = {
        harness: 'agy',
        cwd: tmpDir,
        alive: true,
        _defaultModelId: 'gemini-4-neon-high',
        _activeModel: '',
        caps: {
          models: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
          ],
          modes: [],
          commands: [],
        },
        updateSink: new Map(),
        perm: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              retryCalls.push({ method, params });
              if (method === 'session/set_config_option' && params.configId === 'model') {
                attempts += 1;
                if (attempts < 3) throw new Error('Unknown model ID: ' + params.value);
                return { configOptions: [{ id: 'model', currentValue: 'gemini-4-neon' }] };
              }
              if (method === 'session/set_config_option' && params.configId === 'thought_level') {
                return { configOptions: [{ id: 'thought_level', currentValue: params.value }] };
              }
              return {};
            },
          },
        },
      };
      retrySess.agent = retryAgent;
      acpSessMap.set(retrySess.id, retrySess);
      const retryRes = await acpRt.applySessionModel(retrySess, 'gemini-4-neon', 'high');
      const retryModelCalls = retryCalls.filter((c) => c.method === 'session/set_config_option' && c.params?.configId === 'model');
      assert.equal(retryModelCalls.length, 3, 'succeeds on the 3rd attempt with the same model');
      assert.ok(retryModelCalls.every((c) => c.params?.value === 'gemini-4-neon-high'), 'all retries use the same requested model');
      assert.equal(retryRes.model, 'gemini-4-neon', 'applies canonical model value returned by ACP after retry success');
      assert.equal(retrySess._appliedModel, 'gemini-4-neon', 'records applied model state after retry success');
    }
    // Same-harness restartAllAgents() preserves sid for session/load; resetSessions=true clears sid
    const aliveSess = {
      id: 'sess-keep-sid',
      sid: 'keep-me-sid',
      agent: { harness: 'agy' },
      cwd: tmpDir,
      events: [{ t: 'user', text: 'hi' }],
      _needsContextReplay: false,
    };
    acpSessMap.set(aliveSess.id, aliveSess);
    await acpRt.restartAllAgents();
    assert.equal(aliveSess.sid, 'keep-me-sid', 'default restartAllAgents keeps sid for native session/load');
    assert.equal(aliveSess._needsContextReplay, false, 'default restartAllAgents avoids forced text replay');
    await acpRt.restartAllAgents({ resetSessions: true });
    assert.equal(aliveSess.sid, null, 'restartAllAgents({ resetSessions: true }) clears sid on harness/account switch');
    assert.equal(aliveSess._needsContextReplay, true, 'resetSessions enables replay for existing history');

    // formatReplayTurnLines preserves recent 2 turns (up to 7200 chars + key tool/file summary) and preserves tail conclusions
    const longBody = 'HEAD_PART_' + 'a'.repeat(3200) + '_FINAL_VERIFIED_CONCLUSION';
    const replayLines = formatReplayTurnLines([
      { turnIndex: 0, user: 'old turn 1', assistant: 'OLD_HEAD_' + 'x'.repeat(2500) + '_OLD_TAIL_END', tools: [{ title: 'read_file', path: 'old.js', status: 'completed' }] },
      { turnIndex: 1, user: 'recent turn 2', assistant: longBody, tools: [{ title: 'notify_user', status: 'completed' }, { title: 'edit_file', diffs: [{ path: 'lib/acp-runtime.mjs' }], status: 'completed' }, { title: 'run_command', status: 'failed', rawOutput: 'ERR_ASSERT_FAILED' }] },
      { turnIndex: 2, user: 'recent turn 3', assistant: 'SUPER_LONG_' + 'z'.repeat(8000) + '_LATEST_CONCLUSION_MARKER', tools: [{ title: 'run_command', status: 'completed' }] },
    ]);
    const joinedReplay = replayLines.join('\n');
    assert.ok(joinedReplay.includes('OLD_HEAD_') && joinedReplay.includes('_OLD_TAIL_END'), 'older turns keep head and tail conclusions');
    assert.ok(!joinedReplay.includes('old.js'), 'older turns omit verbose tool traces');
    assert.ok(joinedReplay.includes(longBody), 'recent turn (>1800 chars, <=7200 chars) is preserved intact without truncation');
    assert.ok(joinedReplay.includes('lib/acp-runtime.mjs') && joinedReplay.includes('ERR_ASSERT_FAILED'), 'recent turns include edited file paths and failed tool details');
    assert.ok(!joinedReplay.includes('notify_user'), 'recent tool summary filters out UI heartbeat noise tools');
    assert.ok(joinedReplay.includes('SUPER_LONG_') && joinedReplay.includes('_LATEST_CONCLUSION_MARKER'), 'oversized recent turn (>7200 chars) preserves both opening and final conclusion');

    // End-to-end launchSessionTurn recovery on swallowed 404 (mid-turn) & unexpected cancelled (step-1)
    {
      const recSessMap = new Map();
      const recEvents = [];
      let sidSeq = 0;
      const closedSids = [];
      const promptCalls = [];
      let recSess = null;
      const recRt = createAcpRuntime(makeAcpRuntimeDeps({
        UPLOADS_DIR: tmpDir,
        CFG: { maxAgents: 4, promptTimeoutMs: 30000, streamIdleTimeoutMs: 0 },
        settings: { cwd: tmpDir, harness: 'agy', defaultPermissionMode: 'auto', crossSessionEnabled: false, autoSessionTitle: false },
        saveSettings: () => {},
        syncAgyTokenStores: async () => {},
        pushDebug: () => {},
        askOn: false,
        hasChromeDevtoolsMcp: () => false,
        hasExtraMcps: () => false,
        buildMcpServers: () => [],
        panelSessions: recSessMap,
        ensureSessionLoaded: () => {},
        scheduleSaveSessions: () => {},
        addMetricStep: () => {},
        reportedGenerationTokens: () => 0,
        buildDshTurnMeta: () => null,
        resetTurnMetrics: (sess) => {
          sess.turnToolCount = 0;
          sess._turnTextBuf = '';
          sess._turnTextAfterLastTool = '';
          sess._acpStepHasStream = false;
          sess._repetitionThoughtText = '';
          sess.lastThoughtPerf = 0;
        },
        finalizeSessionStepsOnCleanDone: () => false,
        publicSwarm: () => null,
        ensureSessionSwarm: () => ({}),
        emitTo: (_sess, ev) => { recEvents.push(ev); },
        emitSession: (_sess, ev) => { recEvents.push(ev); },
        clearUnsolicitedBusy: () => {},
        isSessionTurnActive: () => false,
        handleUpdate: () => {},
        handlePermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        resolveModelMaxContext: () => 256000,
        listCustomModels: () => [],
        parseCustomModel: () => null,
        publicQueue: () => [],
        countRunningSubagents: () => 0,
        getSessionAwaitingKind: () => null,
        notifySessionsListChanged: () => {},
        submitPlanApprovalInSession: async () => ({ ok: true }),
        saveSessionImages: () => [],
        coalesceHistoryTurns: () => ([
          { turnIndex: 0, user: '\u524d\u671f\u6307\u4ee4', assistant: '\u5df2\u5b8c\u6210\u524d\u7f6e\u68c0\u67e5', tools: [{ title: 'read_file', path: 'lib/acp-runtime.mjs', status: 'completed' }] },
        ]),
        buildReferencedSessionsContext: () => '',
        runCustomPrompt: async () => ({}),
        bustModelCaches: () => {},
        recordTokenUsage: () => {},
        customAborts: new Map(),
        ensureCdpBrowser: async () => {},
        subagentPerms: new Map(),
        stopSubagent: () => {},
      }));
      const recAgent = {
        harness: 'agy',
        cwd: tmpDir,
        alive: true,
        caps: { models: [], modes: [], commands: [] },
        updateSink: new Map(),
        perm: new Map(),
        conn: {
          agent: {
            notify: async () => {},
            request: async (method, params) => {
              if (method === 'session/new') {
                sidSeq += 1;
                return { sessionId: `rec-sid-${sidSeq}`, modes: { currentModeId: 'auto' } };
              }
              if (method === 'session/close') {
                closedSids.push(params.sessionId);
                return {};
              }
              if (method === 'session/prompt') {
                promptCalls.push({
                  sessionId: params.sessionId,
                  text: (params.prompt || []).map((b) => b.text || '').join('\n'),
                });
                if (promptCalls.length === 1) {
                  recSess.turnToolCount = 1;
                  recSess._acpStepHasStream = true;
                  recSess._turnTextBuf = '前半段已完成\n⚠ NOT_FOUND (code 404): Requested entity was not found.';
                  recSess._turnTextAfterLastTool = '⚠ NOT_FOUND (code 404): Requested entity was not found.';
                  return { stopReason: 'end_turn' };
                }
                if (promptCalls.length === 2) {
                  recSess._acpStepHasStream = true;
                  recSess._turnTextBuf = '断点续跑已接管并完成';
                  recSess._turnTextAfterLastTool = '断点续跑已接管并完成';
                  return { stopReason: 'end_turn' };
                }
                if (promptCalls.length === 3) {
                  return { stopReason: 'cancelled' };
                }
                recSess._acpStepHasStream = true;
                recSess._turnTextBuf = 'EOF 重连后完成';
                recSess._turnTextAfterLastTool = 'EOF 重连后完成';
                return { stopReason: 'end_turn' };
              }
              return {};
            },
          },
        },
      };
      recRt.agents.set(`agy:${path.resolve(tmpDir)}`, recAgent);
      recSess = {
        id: 'sess-silent-recover',
        sid: null,
        cwd: tmpDir,
        mode: 'auto',
        sse: new Set(),
        events: [{ t: 'user', text: '前期指令' }, { t: 'chunk', text: '已完成前置检查' }],
        userLog: [],
        title: '断流恢复测试',
        asks: new Map(),
        subagents: new Map(),
        bgTasks: new Map(),
        activeTools: new Map(),
        usageTotals: { inputTokens: 0, outputTokens: 0 },
        queue: [],
        _needsContextReplay: false,
      };
      recSessMap.set(recSess.id, recSess);

      await recRt.launchSessionTurn(recSess, { text: '继续执行任务' });
      assert.equal(promptCalls.length, 2, 'swallowed 404 mid-turn triggers automatic recovery attempt');
      assert.equal(closedSids[0], promptCalls[0].sessionId, 'closes stale sid on swallowed 404');
      assert.notEqual(promptCalls[1].sessionId, promptCalls[0].sessionId, 'rebinds a fresh sid before replaying');
      assert.ok(promptCalls[1].text.includes('[已回退并恢复的上下文历史]'), 'mid-turn recovery replays history context via buildMidTurnRecoveryBlocks');
      assert.ok(promptCalls[1].text.includes('上游异常中断'), 'mid-turn recovery appends silent-abort continue prompt');
      const doneEv1 = [...recEvents].reverse().find((x) => x.t === 'done');
      assert.equal(doneEv1?.stopReason, 'end_turn', 'swallowed 404 turn completes cleanly instead of stopping with 404');

      await recRt.launchSessionTurn(recSess, { text: '下一轮遇到意外 cancelled' });
      assert.equal(promptCalls.length, 4, 'unexpected cancelled without user cancel retries automatically on new sid');
      assert.equal(closedSids[1], promptCalls[2].sessionId, 'closes sid after unexpected cancelled');
      assert.notEqual(promptCalls[3].sessionId, promptCalls[2].sessionId, 'unexpected cancelled obtains fresh sid');
      assert.ok(promptCalls[3].text.includes('下一轮遇到意外 cancelled'), 'step-1 unexpected cancelled retries original user prompt');

      // Two consecutive stream-idle stalls on a resumable sid must abandon the stuck sid (no session/load back to it)
      {
        const stallPromptSids = [];
        const stallLoadedSids = [];
        const origRequest = recAgent.conn.agent.request;
        let stallCalls = 0;
        recAgent.conn.agent.request = async (method, params) => {
          if (method === 'session/load') {
            stallLoadedSids.push(params.sessionId);
            return { modes: { currentModeId: 'auto' } };
          }
          if (method === 'session/prompt') {
            stallPromptSids.push(params.sessionId);
            stallCalls += 1;
            if (stallCalls <= 2) {
              if (stallCalls === 2) {
                // forceFreshSid restarts the kernel process; supply a healthy replacement agent via pendingAgents
                recRt.pendingAgents.set(`agy:${path.resolve(tmpDir)}`, Promise.resolve(recAgent));
              }
              // Mid-turn stall: model already emitted a tool call and partial text, so attempt 1 may resume same sid
              recSess.turnToolCount = 1;
              recSess._acpStepHasStream = true;
              recSess._turnTextBuf = '已执行一半操作';
              recSess._turnTextAfterLastTool = '已执行一半操作';
              const idleErr = new Error('stream idle timeout');
              idleErr.code = 'STREAM_IDLE_TIMEOUT';
              idleErr.canContinueSameSid = true;
              idleErr.idleMs = 180000;
              throw idleErr;
            }
            recSess._acpStepHasStream = true;
            recSess._turnTextBuf = '换新会话后恢复完成';
            recSess._turnTextAfterLastTool = '换新会话后恢复完成';
            return { stopReason: 'end_turn' };
          }
          return origRequest(method, params);
        };
        try {
          await recRt.launchSessionTurn(recSess, { text: '触发连续无输出看门狗' });
          assert.equal(stallPromptSids.length, 3, `retries twice before succeeding on third attempt: ${JSON.stringify(stallPromptSids)}`);
          assert.equal(stallPromptSids[0], stallPromptSids[1], `first retry may reuse resumable sid: ${JSON.stringify(stallPromptSids)}`);
          assert.notEqual(stallPromptSids[2], stallPromptSids[1], 'second consecutive stall forces a brand-new sid');
          assert.deepEqual(stallLoadedSids, [], 'never session/load back into the deadlocked sid');
          } finally {
          recAgent.conn.agent.request = origRequest;
        }
      }
    }

    const wp = normalizeWorkspacePrefs({ 'C:/Proj/Demo/': { harness: 'kimi', model: 'custom:kimi:k2', systemPrompt: '使用中文' } });
    const wpHit = getWorkspacePref({ workspacePrefs: wp }, 'C:\\Proj\\Demo');
    assert.equal(wpHit?.harness, 'kimi');
    assert.equal(wpHit?.model, 'custom:kimi:k2');
    assert.equal(wpHit?.systemPrompt, '使用中文');
    const wpRetired = normalizeWorkspacePrefs({ 'C:/Proj/Old/': { harness: 'opencode' } });
    assert.equal(getWorkspacePref({ workspacePrefs: wpRetired }, 'C:\\Proj\\Old')?.harness || '', '', 'retired opencode harness is dropped by normalizeWorkspacePrefs');

    // Checkpoint capture & restore (non-git pre-write snapshot + new file removal)
    const cpDataDir = path.join(tmpDir, 'cp-data');
    const cpWsDir = path.join(tmpDir, 'cp-ws');
    fs.mkdirSync(cpWsDir, { recursive: true });
    const origFile = path.join(cpWsDir, 'app.txt');
    const createdFile = path.join(cpWsDir, 'sub', 'new.txt');
    fs.writeFileSync(origFile, 'version-1', 'utf8');
    const cpStore = createTurnCheckpointStore({ DATA_DIR: cpDataDir });
    const cpHandle = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-cp-1', cwd: cpWsDir, turnMsgId: 'm1' });
    cpStore.recordPreWrite(cpHandle, origFile);
    cpStore.recordPreWrite(cpHandle, createdFile);
    fs.writeFileSync(origFile, 'version-2-broken', 'utf8');
    fs.mkdirSync(path.dirname(createdFile), { recursive: true });
    fs.writeFileSync(createdFile, 'temp-created', 'utf8');
    const cpMeta = await cpStore.finalizeTurnCheckpoint(cpHandle, { toolFiles: [origFile, createdFile] });
    assert.ok(cpMeta && cpMeta.count === 2, 'checkpoint records both modified and newly created files');
    const cpRestored = cpStore.restoreTurnCheckpoint({ sessionId: 'sess-cp-1', checkpointId: cpMeta.id });
    assert.equal(cpRestored.ok, true);
    assert.equal(fs.readFileSync(origFile, 'utf8'), 'version-1', 'restore reverts modified file to exact pre-turn content');
    assert.equal(fs.existsSync(createdFile), false, 'restore removes files created during that turn');

    // Multi-turn reverse-order checkpoint restore (for revert with restoreFiles)
    const mtH1 = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-cp-mt', cwd: cpWsDir, turnMsgId: 'mt1' });
    cpStore.recordPreWrite(mtH1, origFile);
    cpStore.recordPreWrite(mtH1, createdFile);
    fs.writeFileSync(origFile, 'version-2', 'utf8');
    fs.mkdirSync(path.dirname(createdFile), { recursive: true });
    fs.writeFileSync(createdFile, 'turn1-created', 'utf8');
    const mtCp1 = await cpStore.finalizeTurnCheckpoint(mtH1, { toolFiles: [origFile, createdFile] });
    const mtH2 = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-cp-mt', cwd: cpWsDir, turnMsgId: 'mt2' });
    cpStore.recordPreWrite(mtH2, origFile);
    cpStore.recordPreWrite(mtH2, createdFile);
    fs.writeFileSync(origFile, 'version-3', 'utf8');
    fs.writeFileSync(createdFile, 'turn2-edited', 'utf8');
    const mtCp2 = await cpStore.finalizeTurnCheckpoint(mtH2, { toolFiles: [origFile, createdFile] });
    assert.ok(mtCp1 && mtCp2, 'captures consecutive turn checkpoints');
    const mtRestored = cpStore.restoreTurnCheckpoints({ sessionId: 'sess-cp-mt', checkpointIds: [mtCp2.id, mtCp1.id] });
    assert.equal(mtRestored.ok, true);
    assert.equal(fs.readFileSync(origFile, 'utf8'), 'version-1', 'multi-turn restore rolls modified file back to pre-turn-1');
    assert.equal(fs.existsSync(createdFile), false, 'multi-turn restore deletes file created in turn 1 and edited in turn 2');
    assert.deepEqual(mtRestored.restored, ['app.txt'], 'aggregates final restored path without duplicates');
    assert.deepEqual(mtRestored.removed, ['sub/new.txt'], 'classifies created-then-edited file as removed');

    // Gitignored read-only file must never be misclassified as newly created
    const gitCpDir = path.join(tmpDir, 'cp-git-ws');
    fs.mkdirSync(path.join(gitCpDir, 'logs'), { recursive: true });
    initTestGitRepo(gitCpDir);
    fs.writeFileSync(path.join(gitCpDir, '.gitignore'), 'logs/\n', 'utf8');
    fs.writeFileSync(path.join(gitCpDir, 'README.md'), 'hi\n', 'utf8');
    execFileSync('git', ['add', '.gitignore', 'README.md'], { cwd: gitCpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitCpDir, stdio: 'ignore' });
    const ignoredLog = path.join(gitCpDir, 'logs', 'supervisor.log');
    fs.writeFileSync(ignoredLog, 'existing log\n', 'utf8');
    const gitCpHandle = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-cp-git', cwd: gitCpDir, turnMsgId: 'g1' });
    const gitCpMeta = await cpStore.finalizeTurnCheckpoint(gitCpHandle, { toolFiles: [ignoredLog] });
    assert.equal(gitCpMeta, null, 'gitignored pre-existing file is not misclassified as newly created');
    assert.equal(fs.existsSync(ignoredLog), true, 'gitignored file remains intact');

    // Exact Myers line-diff engine + compactStoredDiffEntry regression checks
    assert.deepEqual(diffLineStats('', 'a\nb\nc\n'), { added: 3, removed: 0 }, 'new file has 0 removed lines (no phantom -1)');
    assert.deepEqual(diffLineStats('a\nb\nc\n', ''), { added: 0, removed: 3 }, 'deleted file counts exact removed lines');
    assert.deepEqual(diffLineStats('a\nb\n', 'a\r\nb\r\n'), { added: 0, removed: 0 }, 'CRLF vs LF only change counts 0 line diffs');
    const bigBase = Array.from({ length: 2000 }, (_, i) => `const line_${i} = ${i};`);
    const bigNext = [...bigBase];
    bigNext[10] = 'const line_10 = "edited-top-1";';
    bigNext[11] = 'const line_11 = "edited-top-2";';
    bigNext[1990] = 'const line_1990 = "edited-bot-1";';
    bigNext[1991] = 'const line_1991 = "edited-bot-2";';
    bigNext[1992] = 'const line_1992 = "edited-bot-3";';
    const bigOldStr = bigBase.join('\n') + '\n';
    const bigNewStr = bigNext.join('\n') + '\n';
    assert.deepEqual(diffLineStats(bigOldStr, bigNewStr), { added: 5, removed: 5 }, 'wide-span edits in 2000-line file stay exact (no 14400 fallback explosion)');
    const bigOps = diffLineOps(bigOldStr, bigNewStr);
    const bigUnified = formatUnifiedDiffHunks(bigOps, 3);
    assert.equal((bigUnified.match(/^@@ /gm) || []).length, 2, 'wide-span edits collapse into 2 compact unified hunks');
    const compactedBig = compactStoredDiffEntry({ path: 'big.js', oldText: bigOldStr, newText: bigNewStr });
    assert.equal(compactedBig.added, 5, 'compactStoredDiffEntry stores exact added count');
    assert.equal(compactedBig.removed, 5, 'compactStoredDiffEntry stores exact removed count');
    assert.ok(compactedBig.diff.length < 2000, 'compactStoredDiffEntry stores compact hunks instead of dumping unchanged middle');
    const repA = Array.from({ length: 3000 }, (_, i) => `old_unique_${i}`).join('\n') + '\n';
    const repB = Array.from({ length: 3000 }, (_, i) => `new_unique_${i}`).join('\n') + '\n';
    assert.deepEqual(diffLineStats(repA, repB), { added: 3000, removed: 3000 }, 'full 3000-line replacement stays fast and exact');

    // Randomized fuzz check against brute-force DP LCS (40 trials)
    const bruteLcsStats = (aArr, bArr) => {
      const n = aArr.length;
      const m = bArr.length;
      const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          dp[i][j] = aArr[i] === bArr[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
      const lcs = dp[0][0];
      return { added: m - lcs, removed: n - lcs };
    };
    let seed = 0x12345678;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const vocab = ['{', '}', 'return;', 'const x = 1;', 'if (ok)', '', 'alpha', 'beta', 'gamma', 'delta'];
    for (let trial = 0; trial < 40; trial += 1) {
      const lenA = Math.floor(nextRand() * 35);
      const lenB = Math.floor(nextRand() * 35);
      const arrA = Array.from({ length: lenA }, () => vocab[Math.floor(nextRand() * vocab.length)]);
      const arrB = Array.from({ length: lenB }, () => vocab[Math.floor(nextRand() * vocab.length)]);
      const txtA = arrA.length ? arrA.join('\n') + '\n' : '';
      const txtB = arrB.length ? arrB.join('\n') + '\n' : '';
      const expected = bruteLcsStats(arrA, arrB);
      const got = diffLineStats(txtA, txtB);
      assert.deepEqual(got, expected, `Myers diffLineStats matches exact DP LCS on trial ${trial}`);
      const ops = diffLineOps(txtA, txtB);
      const reconstructed = ops.filter((o) => o.type !== 'del').map((o) => o.text);
      assert.deepEqual(reconstructed, arrB, `diffLineOps reconstructs target cleanly on trial ${trial}`);
      assert.equal(ops.filter((o) => o.type === 'add').length, expected.added, `diffLineOps added count matches on trial ${trial}`);
      assert.equal(ops.filter((o) => o.type === 'del').length, expected.removed, `diffLineOps removed count matches on trial ${trial}`);
    }

    // 前端与后端已共用 public/shared/30-line-diff.js 作为唯一真实源，这里验证两边导出完全一致。
    {
      const feSrc = fs.readFileSync(path.join(ROOT_DIR, 'public', 'shared', '30-line-diff.js'), 'utf8');
      const feCtx = vm.createContext({ globalThis: {}, console });
      vm.runInContext(feSrc, feCtx, { filename: '30-line-diff.js' });
      const feDiff = feCtx.globalThis.AgyLineDiff;
      assert.equal(typeof feDiff?.diffLineStats, 'function', 'shared AgyLineDiff.diffLineStats exposed');
      let seed2 = 0x9e3779b9;
      const next2 = () => { seed2 = (Math.imul(seed2, 1664525) + 1013904223) >>> 0; return seed2 / 0x100000000; };
      const vocab2 = ['a', 'b', 'c', '', 'x y', '中文行', '  indented', '\ttab'];
      const toPlain = (r) => ({ added: r.added, removed: r.removed });
      for (let trial = 0; trial < 200; trial += 1) {
        const arrA = Array.from({ length: Math.floor(next2() * 30) }, () => vocab2[Math.floor(next2() * vocab2.length)]);
        const arrB = Array.from({ length: Math.floor(next2() * 30) }, () => vocab2[Math.floor(next2() * vocab2.length)]);
        const txtA = arrA.join('\n');
        const txtB = arrB.join('\n');
        assert.deepEqual(toPlain(feDiff.diffLineStats(txtA, txtB)), diffLineStats(txtA, txtB), `frontend/backend diff parity on trial ${trial}`);
      }
      const bigA = Array.from({ length: 1500 }, (_, i) => `L${i}`).join('\n');
      const bigB = Array.from({ length: 1500 }, (_, i) => `M${i}`).join('\n');
      assert.deepEqual(toPlain(feDiff.diffLineStats(bigA, bigB)), diffLineStats(bigA, bigB), 'frontend/backend diff parity on 1500-line full rewrite');
    }

    // Git turn-checkpoint exact workspace net diff (pre-dirty > 200 files, shell edits, deletes, binaries, mid-turn commit, external scratch exclusion)
    const exactGitDir = path.join(tmpDir, 'cp-exact-git');
    fs.mkdirSync(path.join(exactGitDir, 'dirty'), { recursive: true });
    initTestGitRepo(exactGitDir);
    const trackedWide = path.join(exactGitDir, 'wide.js');
    const trackedShell = path.join(exactGitDir, 'shell-edited.js');
    const trackedDel = path.join(exactGitDir, 'to-delete.js');
    const trackedCommit = path.join(exactGitDir, 'committed.js');
    const trackedRevert = path.join(exactGitDir, 'reverted.js');
    fs.writeFileSync(trackedWide, bigOldStr, 'utf8');
    fs.writeFileSync(trackedShell, Array.from({ length: 20 }, (_, i) => `s${i}`).join('\n') + '\n', 'utf8');
    fs.writeFileSync(trackedDel, 'd1\nd2\nd3\nd4\nd5\n', 'utf8');
    fs.writeFileSync(trackedCommit, 'c1\nc2\n', 'utf8');
    fs.writeFileSync(trackedRevert, 'r1\nr2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: exactGitDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: exactGitDir, stdio: 'ignore' });
    // Create 220 pre-existing dirty untracked files (> old 200 cap) before turn starts
    for (let i = 0; i < 220; i += 1) {
      fs.writeFileSync(path.join(exactGitDir, 'dirty', `pre-${String(i).padStart(3, '0')}.txt`), `pre-line-1\npre-line-2\npre-line-3\n`, 'utf8');
    }
    const exactHandle = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-cp-exact', cwd: exactGitDir, turnMsgId: 'e1' });
    // 1) Modify 1 of the 220 pre-dirty files (index 215, beyond old 200 cap): remove 1 line, add 2 lines
    fs.writeFileSync(path.join(exactGitDir, 'dirty', 'pre-215.txt'), 'pre-line-1\npre-line-2\nadded-a\nadded-b\n', 'utf8');
    // 2) Wide-span edit on tracked 2000-line file (+5 -5)
    fs.writeFileSync(trackedWide, bigNewStr, 'utf8');
    // 3) Shell-style edit NOT in toolFiles (remove 10 lines)
    fs.writeFileSync(trackedShell, Array.from({ length: 10 }, (_, i) => `s${i}`).join('\n') + '\n', 'utf8');
    // 4) Shell-style delete NOT in toolFiles (-5 lines)
    fs.unlinkSync(trackedDel);
    // 5) File modified AND committed mid-turn (+2 -0)
    fs.writeFileSync(trackedCommit, 'c1\nc2\nc3\nc4\n', 'utf8');
    execFileSync('git', ['add', 'committed.js'], { cwd: exactGitDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'mid-turn commit'], { cwd: exactGitDir, stdio: 'ignore' });
    // 6) File edited and reverted back to original (net 0 -> excluded)
    fs.writeFileSync(trackedRevert, 'changed\n', 'utf8');
    fs.writeFileSync(trackedRevert, 'r1\nr2\n', 'utf8');
    // 7) Temp file created then deleted inside same turn (net 0 -> excluded)
    const transientFile = path.join(exactGitDir, 'transient.tmp.js');
    fs.writeFileSync(transientFile, 'hello\nworld\n', 'utf8');
    fs.unlinkSync(transientFile);
    // 8) Binary file created (counts as 1 file, 0 text lines)
    fs.writeFileSync(path.join(exactGitDir, 'asset.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    // 9) External scratch file outside workspace passed in toolFiles (must be excluded)
    const externalScratch = path.join(tmpDir, 'outside-scratch.mjs');
    fs.writeFileSync(externalScratch, 'console.log("scratch");\n'.repeat(50), 'utf8');

    const exactMeta = await cpStore.finalizeTurnCheckpoint(exactHandle, { toolFiles: [trackedWide, externalScratch] });
    // 本轮含一个二进制文件：行数没算，所以 exact 必须是 false（卡片要如实标注「部分文件未统计行数」）
    assert.ok(exactMeta && exactMeta.exact === false && exactMeta.incomplete === true && exactMeta.unmeasuredCount === 1 && exactMeta.isGit === true, 'git checkpoint flags binary file as unmeasured instead of claiming exact stats');
    assert.equal(exactMeta.totalFiles, 6, 'counts exact 6 net-changed workspace files (excludes 219 untouched pre-dirty, reverted, transient & external scratch)');
    assert.equal(exactMeta.totalAdded, 9, 'exact totalAdded = 2 (pre-215) + 5 (wide) + 0 (shell) + 0 (del) + 2 (commit) + 0 (bin)');
    assert.equal(exactMeta.totalRemoved, 21, 'exact totalRemoved = 1 (pre-215) + 5 (wide) + 10 (shell) + 5 (del) + 0 (commit) + 0 (bin)');
    const exactByPath = new Map(exactMeta.files.map((f) => [f.path, f]));
    assert.deepEqual(exactByPath.get('dirty/pre-215.txt'), { path: 'dirty/pre-215.txt', action: 'modified', added: 2, removed: 1 });
    assert.deepEqual(exactByPath.get('wide.js'), { path: 'wide.js', action: 'modified', added: 5, removed: 5 });
    assert.deepEqual(exactByPath.get('shell-edited.js'), { path: 'shell-edited.js', action: 'modified', added: 0, removed: 10 });
    assert.deepEqual(exactByPath.get('to-delete.js'), { path: 'to-delete.js', action: 'deleted', added: 0, removed: 5 });
    assert.deepEqual(exactByPath.get('committed.js'), { path: 'committed.js', action: 'modified', added: 2, removed: 0 });
    assert.deepEqual(exactByPath.get('asset.bin'), { path: 'asset.bin', action: 'created', added: 0, removed: 0, binary: true });

    // Concurrent sessions sharing one Git working tree: read-only & pathed-edit turns must not absorb peer edits
    assert.deepEqual(
      analyzeTurnToolEvents([
        { t: 'tool', kind: 'read', title: 'read_file', path: 'a.js' },
        { t: 'tool', kind: 'search', title: 'grep_search' },
        { t: 'tool', kind: 'other', title: 'mcp_agy-ask_ask_user' },
      ]),
      { files: [], needsWorkspaceScan: false },
      'read-only tools (incl. prefixed MCP ask_user) do not require whole-repo scan',
    );
    const pathedActivity = analyzeTurnToolEvents([
      { t: 'tool', kind: 'edit', title: 'edit_file', path: path.join(exactGitDir, 'wide.js') },
      { t: 'tool_update', title: 'edit_file', diffs: [{ path: path.join(exactGitDir, 'wide.js') }] },
    ]);
    assert.equal(pathedActivity.needsWorkspaceScan, false, 'pathed edit + kind-less tool_update stays scoped to declared file');
    assert.deepEqual(pathedActivity.files, [path.join(exactGitDir, 'wide.js')]);
    assert.equal(analyzeTurnToolEvents([{ t: 'tool', kind: 'execute', title: 'run_command' }]).needsWorkspaceScan, true, 'bare shell execute without command text requires workspace scan');
    assert.equal(analyzeTurnToolEvents([{ t: 'tool', kind: 'execute', title: 'run_command', rawInput: { CommandLine: 'git status --short; git log -n 5 --oneline' } }]).needsWorkspaceScan, false, 'read-only git inspection shell commands skip whole-repo scan');
    assert.equal(analyzeTurnToolEvents([{ t: 'tool', kind: 'execute', title: 'run_command', rawInput: { CommandLine: 'Get-ChildItem -Recurse -File | Measure-Object | Format-Table' } }]).needsWorkspaceScan, false, 'read-only PowerShell pipeline skips whole-repo scan');
    assert.equal(analyzeTurnToolEvents([{ t: 'tool', kind: 'execute', title: 'run_command', rawInput: { CommandLine: 'git status; echo dirty > out.txt' } }]).needsWorkspaceScan, true, 'shell command with file redirection triggers workspace scan');
    assert.equal(analyzeTurnToolEvents([{ t: 'tool', kind: 'execute', title: 'run_command', rawInput: { CommandLine: 'git checkout -- a.js' } }]).needsWorkspaceScan, true, 'mutating git subcommand triggers workspace scan');
    assert.equal(analyzeTurnToolEvents([{ t: 'tool', kind: 'execute', title: 'run_command', rawInput: { CommandLine: 'node web/scripts/build-islands.mjs' } }]).needsWorkspaceScan, true, 'arbitrary node execution triggers workspace scan');
    assert.equal(isReadOnlyShellCommand('Select-String -Path lib\\*.mjs -Pattern foo | Select-Object -First 10'), true, 'Select-String read-only inspection recognized');
    assert.equal(isReadOnlyShellCommand('git diff 2>&1'), true, 'stderr-to-stdout 2>&1 does not count as file redirection');
    assert.equal(isReadOnlyShellCommand('git diff > patch.diff'), false, 'file redirection fails closed');
    assert.equal(analyzeTurnToolEvents([{ t: 'tool', kind: 'edit', title: 'edit_file' }]).needsWorkspaceScan, true, 'pathless mutating tool requires workspace scan');
    assert.equal(analyzeTurnToolEvents([{ t: 'tool', kind: 'other', title: 'mcp_agy-ask_flow_generate' }]).needsWorkspaceScan, true, 'file-writing MCP tool requires workspace scan');
    assert.equal(analyzeTurnToolEvents([{ t: 'subagent_event', ev: { t: 'tool', kind: 'execute', title: 'run_command' } }]).needsWorkspaceScan, true, 'nested subagent shell triggers workspace scan');

    const concDir = path.join(tmpDir, 'cp-concurrent-git');
    initTestGitRepo(concDir);
    const peerFile = path.join(concDir, 'peer.js');
    const ownFile = path.join(concDir, 'own.js');
    fs.writeFileSync(peerFile, 'peer-v1\n', 'utf8');
    fs.writeFileSync(ownFile, 'own-v1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: concDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: concDir, stdio: 'ignore' });

    // Read-only session B runs while session A edits, creates and commits files in the same repo
    const roHandle = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-cp-ro', cwd: concDir, turnMsgId: 'ro1' });
    fs.writeFileSync(peerFile, 'peer-v2-from-A\npeer-v3-from-A\n', 'utf8');
    fs.writeFileSync(path.join(concDir, 'peer-new.js'), 'new-from-A\n', 'utf8');
    execFileSync('git', ['add', 'peer-new.js'], { cwd: concDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'peer commit during B'], { cwd: concDir, stdio: 'ignore' });
    const roMeta = await cpStore.finalizeTurnCheckpoint(roHandle, {
      toolFiles: [],
      scanWorkspace: analyzeTurnToolEvents([{ t: 'tool', kind: 'read', title: 'read_file' }]).needsWorkspaceScan,
    });
    assert.equal(roMeta, null, 'read-only session B reports zero changed files despite concurrent peer edits & commits');
    assert.equal(fs.existsSync(path.join(cpDataDir, 'checkpoints', 'sess-cp-ro')), false, 'read-only session B stores no restorable snapshot of peer files');

    // Pathed-edit session C edits own.js while peer session A edits peer.js and creates peer-extra.js
    const editHandle = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-cp-edit', cwd: concDir, turnMsgId: 'e1' });
    cpStore.recordPreWrite(editHandle, ownFile);
    fs.writeFileSync(ownFile, 'own-v2-from-C\n', 'utf8');
    fs.writeFileSync(peerFile, 'peer-v4-from-A\n', 'utf8');
    fs.writeFileSync(path.join(concDir, 'peer-extra.js'), 'extra-from-A\n', 'utf8');
    const editMeta = await cpStore.finalizeTurnCheckpoint(editHandle, { toolFiles: [ownFile], scanWorkspace: false });
    assert.equal(editMeta.totalFiles, 1, 'pathed-edit session C only counts its own file, not concurrent peer edits');
    assert.equal(editMeta.scope, 'tool_only');
    assert.deepEqual(editMeta.files.map((f) => f.path), ['own.js']);
    const editRestore = cpStore.restoreTurnCheckpoint({ sessionId: 'sess-cp-edit', checkpointId: editMeta.id });
    assert.equal(editRestore.ok, true);
    assert.equal(fs.readFileSync(ownFile, 'utf8'), 'own-v1\n', 'restoring C reverts C own file');
    assert.equal(fs.readFileSync(peerFile, 'utf8'), 'peer-v4-from-A\n', 'restoring C never clobbers peer session A edit');
    assert.equal(fs.existsSync(path.join(concDir, 'peer-extra.js')), true, 'restoring C never deletes peer session A new file');

    // Shell-capable session D still captures its own unscoped shell edits, while excluding files explicitly owned by concurrent peer session A
    const peerOwnedFile = path.join(concDir, 'peer-owned.js');
    const ownShellFile = path.join(concDir, 'own-shell.js');
    fs.writeFileSync(peerOwnedFile, 'peer-owned-v1\n', 'utf8');
    fs.writeFileSync(ownShellFile, 'own-shell-v1\n', 'utf8');
    execFileSync('git', ['add', 'peer-owned.js', 'own-shell.js'], { cwd: concDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add peer-owned and own-shell'], { cwd: concDir, stdio: 'ignore' });
    const peerOwnerHandle = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-cp-peer-owner', cwd: concDir, turnMsgId: 'po1' });
    const shellHandle = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-cp-shell', cwd: concDir, turnMsgId: 'sh1' });
    cpStore.recordPreWrite(peerOwnerHandle, peerOwnedFile);
    fs.writeFileSync(peerOwnedFile, 'peer-owned-v2-by-A\n', 'utf8');
    fs.writeFileSync(ownShellFile, 'own-shell-v2-by-D\n', 'utf8');
    const shellMeta = await cpStore.finalizeTurnCheckpoint(shellHandle, { toolFiles: [], scanWorkspace: true });
    assert.ok(shellMeta && shellMeta.scope === 'workspace' && shellMeta.files.some((f) => f.path === 'own-shell.js'), 'shell turns still capture own unscoped workspace edits');
    assert.equal(shellMeta.files.some((f) => f.path === 'peer-owned.js'), false, 'shell scan excludes files explicitly edited by concurrent peer session');
    const peerOwnerMeta = await cpStore.finalizeTurnCheckpoint(peerOwnerHandle, { toolFiles: [peerOwnedFile], scanWorkspace: false });
    assert.deepEqual(peerOwnerMeta?.files.map((f) => f.path), ['peer-owned.js'], 'peer session keeps exclusive ownership of its explicit edit');

    // Non-git ACP recordPreText multi-edit net diff check
    const nonGitDir = path.join(tmpDir, 'cp-nongit-exact');
    fs.mkdirSync(nonGitDir, { recursive: true });
    const ngFile = path.join(nonGitDir, 'multi.js');
    fs.writeFileSync(ngFile, 'line1\nline2\nline3\n', 'utf8');
    const ngHandle = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-cp-ng', cwd: nonGitDir, turnMsgId: 'ng1' });
    cpStore.recordPreText(ngHandle, ngFile, 'line1\nline2\nline3\n', { kind: 'edit' });
    fs.writeFileSync(ngFile, 'line1\nTEMP_A\nTEMP_B\nTEMP_C\nline3\n', 'utf8');
    cpStore.recordPreText(ngHandle, ngFile, 'line1\nTEMP_A\nTEMP_B\nTEMP_C\nline3\n', { kind: 'edit' });
    fs.writeFileSync(ngFile, 'line1\nFINAL\nline3\n', 'utf8');
    const ngMeta = await cpStore.finalizeTurnCheckpoint(ngHandle, { toolFiles: [ngFile, externalScratch] });
    assert.ok(ngMeta && ngMeta.exact === true && ngMeta.scope === 'tool_only', 'non-git checkpoint emits exact net stats scoped to tool_only');
    assert.equal(ngMeta.totalFiles, 1, 'non-git excludes external scratch file');
    assert.equal(ngMeta.totalAdded, 1, 'non-git computes net diff across multiple edits (+1 instead of +4)');
    assert.equal(ngMeta.totalRemoved, 1, 'non-git computes net diff across multiple edits (-1 instead of -4)');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
  console.log('[smoke] silent abort, diff engine & checkpoint isolation checks passed');
}

export async function runFrontendDiffAndTurnFoldingVmChecks() {
    const { bigOldStr, bigNewStr } = makeWideDiffFixture();

    // Frontend exact diff stats & authoritative turn summary verification in VM sandbox
    const toolsAskSrc = readPublicFiles('dsh-tools-ask.js');
    const rawTurnRenderSrc = readPublicFiles('dsh-turn-render.js');
    const turnRenderMarkerIdx = rawTurnRenderSrc.indexOf('/* ══ REACT_VIEWS_START ══ */');
    assert.ok(turnRenderMarkerIdx > 0, 'turn-render.jsx separates pure JS core from React JSX views');
    const turnRenderVmSrc = rawTurnRenderSrc
      .slice(0, turnRenderMarkerIdx)
      .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?/gm, '')
      .replace(/^export\s*\{[\s\S]*?\};?/gm, '');
    const diffVm = vm.createContext({
      window: { addEventListener() {} },
      document: {
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: () => ({ appendChild() {}, addEventListener() {}, setAttribute() {}, classList: { contains: () => false, add() {}, remove() {}, toggle: () => false }, style: {}, dataset: {} }),
      },
      S: { activeCwd: 'C:\\Users\\demo\\repo' },
      activeWorkspaceCwd: () => 'C:\\Users\\demo\\repo',
      splitKimiPath: (p) => ({ dir: '', file: String(p || ''), full: String(p || '') }),
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      performance: { now: () => 0 },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      console,
      Int32Array,
      Uint8Array,
      Uint16Array,
      Map,
      Set,
      Math,
    });
    vm.runInContext(fs.readFileSync(path.join(ROOT_DIR, 'public', 'shared', '30-line-diff.js'), 'utf8'), diffVm, { filename: '30-line-diff.js' });
    const extractFnFromSrc = (src, name) => {
      const start = src.indexOf(`function ${name}(`);
      assert.ok(start >= 0, `${name} defined in tools-ask.jsx`);
      let depth = 0; let started = false;
      for (let i = start; i < src.length; i += 1) {
        if (src[i] === '{') { depth += 1; started = true; } else if (src[i] === '}') depth -= 1;
        if (started && depth === 0) return src.slice(start, i + 1);
      }
      throw new Error(`Failed to extract ${name}`);
    };
    vm.runInContext(
      `const { diffLineStats: diffLineStatsExact } = window.AgyLineDiff;\n${extractFnFromSrc(toolsAskSrc, 'countDiffStats')}`,
      diffVm,
      { filename: 'dsh-tools-ask-countDiffStats.js' },
    );
    vm.runInContext(turnRenderVmSrc, diffVm, { filename: 'dsh-turn-render.js' });
    assert.deepEqual(
      JSON.parse(JSON.stringify(diffVm.countDiffStats([{ oldText: '', newText: 'a\nb\nc\n' }]))),
      { added: 3, removed: 0 },
      'frontend countDiffStats has no phantom -1 on newly created file',
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(diffVm.countDiffStats([{ oldText: bigOldStr, newText: bigNewStr }]))),
      { added: 5, removed: 5 },
      'frontend countDiffStats stays exact on 2000-line wide-span edits',
    );
    assert.equal(diffVm.isPathInsideWorkspace('C:\\Users\\demo\\repo\\src\\a.js', 'C:\\Users\\demo\\repo'), true);
    assert.equal(diffVm.isPathInsideWorkspace('C:\\Users\\demo\\.gemini\\scratch\\tmp.mjs', 'C:\\Users\\demo\\repo'), false);
    const authZero = diffVm.buildAuthoritativeTurnChanges({ exact: true, totalFiles: 0, totalAdded: 0, totalRemoved: 0, files: [] });
    assert.equal(authZero.totals.totalFiles, 0, 'frontend recognizes authoritative zero-change turnStats');
    const sampleTurnMeta = {
      exact: false,
      incomplete: true,
      unmeasuredCount: 1,
      totalFiles: 6,
      totalAdded: 9,
      totalRemoved: 21,
      files: [
        { path: 'dirty/pre-215.txt', action: 'modified', added: 2, removed: 1 },
        { path: 'wide.js', action: 'modified', added: 5, removed: 5 },
        { path: 'shell-edited.js', action: 'modified', added: 0, removed: 10 },
        { path: 'to-delete.js', action: 'deleted', added: 0, removed: 5 },
        { path: 'committed.js', action: 'modified', added: 2, removed: 0 },
        { path: 'asset.bin', action: 'added', added: 0, removed: 0, binary: true },
      ],
    };
    const authRes = diffVm.buildAuthoritativeTurnChanges(sampleTurnMeta);
    assert.equal(authRes.totals.totalFiles, 6);
    assert.equal(authRes.totals.totalAdded, 9);
    assert.equal(authRes.totals.totalRemoved, 21);
    assert.ok(authRes.changes[0].openPath.includes('wide.js') || authRes.changes.some((c) => c.openPath.replace(/\\/g, '/').endsWith('/wide.js')), 'checkpoint relative paths resolve to full workspace openPath');

    // Regression: live streaming `thought -> interim chunk -> thought -> final chunk -> done`
    // must break the interim S.ai before sealPhaseBeforeThink so the final answer never gets
    // swallowed into a collapsed `.phase-fold` <details> (making the turn appear silently aborted).
    const makeMockEl = (tag = 'div', cls = '') => {
      const classes = new Set(String(cls || '').split(/\s+/).filter(Boolean));
      const node = {
        tagName: String(tag).toUpperCase(),
        children: [],
        parentElement: null,
        get parentNode() { return this.parentElement; },
        get isConnected() {
          let cur = this;
          while (cur) {
            if (cur._isRoot) return true;
            cur = cur.parentElement;
          }
          return false;
        },
        get nextSibling() {
          if (!this.parentElement) return null;
          const idx = this.parentElement.children.indexOf(this);
          return idx >= 0 && idx + 1 < this.parentElement.children.length ? this.parentElement.children[idx + 1] : null;
        },
        get nextElementSibling() { return this.nextSibling; },
        style: {},
        dataset: {},
        textContent: '',
        innerHTML: '',
        open: false,
        classList: {
          contains: (c) => classes.has(c),
          add: (...cs) => cs.forEach((c) => classes.add(c)),
          remove: (...cs) => cs.forEach((c) => classes.delete(c)),
          toggle: (c, force) => {
            const on = force === undefined ? !classes.has(c) : Boolean(force);
            if (on) classes.add(c);
            else classes.delete(c);
            return on;
          },
        },
        setAttribute() {},
        addEventListener() {},
        appendChild(child) {
          if (!child) return child;
          if (child.parentElement) {
            const oldIdx = child.parentElement.children.indexOf(child);
            if (oldIdx >= 0) child.parentElement.children.splice(oldIdx, 1);
          }
          child.parentElement = this;
          this.children.push(child);
          return child;
        },
        append(...items) {
          for (const it of items) this.appendChild(it);
        },
        insertBefore(child, ref) {
          if (!child) return child;
          if (child.parentElement) {
            const oldIdx = child.parentElement.children.indexOf(child);
            if (oldIdx >= 0) child.parentElement.children.splice(oldIdx, 1);
          }
          child.parentElement = this;
          const idx = ref ? this.children.indexOf(ref) : -1;
          if (idx >= 0) this.children.splice(idx, 0, child);
          else this.children.push(child);
          return child;
        },
        remove() {
          if (!this.parentElement) return;
          const idx = this.parentElement.children.indexOf(this);
          if (idx >= 0) this.parentElement.children.splice(idx, 1);
          this.parentElement = null;
        },
        querySelector(sel) {
          const wantCls = sel.startsWith('.') ? sel.slice(1) : '';
          const wantTag = !wantCls ? sel.toUpperCase() : '';
          const walk = (n) => {
            for (const c of n.children) {
              if ((wantCls && c.classList.contains(wantCls)) || (wantTag && c.tagName === wantTag)) return c;
              const hit = walk(c);
              if (hit) return hit;
            }
            return null;
          };
          return walk(this);
        },
      };
      return node;
    };
    const mockThread = makeMockEl('div', 'thread');
    mockThread._isRoot = true;
    const mockTurn = makeMockEl('div', 'u-turn');
    mockThread.appendChild(mockTurn);
    const livePhaseVm = vm.createContext({
      window: { addEventListener() {}, __agyGetFrameIntervalMs: () => 0 },
      document: {
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: (id) => (id === 'thread' ? mockThread : null),
        createElement: (tag) => makeMockEl(tag),
      },
      $: (id) => (id === 'thread' ? mockThread : null),
      el: (tag, cls, txt) => {
        const n = makeMockEl(tag, cls);
        if (txt !== undefined) n.textContent = String(txt);
        return n;
      },
      md: (s) => String(s || ''),
      S: { activeCwd: 'C:\\Users\\demo\\repo', ai: null, thought: null, phaseFoldAnchor: null, lastAiEl: null },
      UI: { translateThinking: false },
      askQueue: [],
      attSeq: 0,
      liveStatusEl: null,
      threadHost: () => mockThread,
      appendToThreadHost: (n) => mockThread.appendChild(n),
      scrollBottom: () => {},
      flushThought: () => {},
      recordLiveStreamSample: () => {},
      ensureLiveWorkingUi: () => {},
      requestAnimationFrame: (fn) => { fn(); return 1; },
      cancelAnimationFrame: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      performance: { now: () => 100 },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      console,
      Map,
      Set,
      Math,
    });
    vm.runInContext(turnRenderVmSrc, livePhaseVm, { filename: 'dsh-turn-render.js' });
    // Phase 1: first thought -> interim chunk ("正在跑校验")
    const th1 = livePhaseVm.ensureStreamingThinkingBlock();
    th1.raw = 'First thinking step';
    livePhaseVm.finishThoughtPhase(false);
    const interimAi = livePhaseVm.ensureAi(1000);
    interimAi.raw = '正在跑校验。';
    livePhaseVm.renderAi(true);
    // Phase 2: background task finishes -> second thought starts live -> final answer chunk
    const th2 = livePhaseVm.ensureStreamingThinkingBlock();
    th2.raw = 'Second thinking step after background task';
    livePhaseVm.finishThoughtPhase(false);
    const finalAi = livePhaseVm.ensureAi(2000);
    finalAi.raw = '已经改好并测通了。';
    livePhaseVm.renderAi(true);
    assert.notEqual(finalAi, interimAi, 'live streaming thought after interim chunk creates a fresh final S.ai');
    assert.equal(finalAi.wrap.parentElement, mockThread, 'final answer bubble stays at top-level of #thread instead of inside collapsed phase-fold');
    assert.ok(interimAi.wrap.parentElement !== mockThread, 'interim chunk is folded into phase-fold');
    livePhaseVm.foldTurnProcess(mockThread);
    const topAiWraps = mockThread.children.filter((n) => n.classList.contains('a-msg-wrap'));
    assert.equal(topAiWraps.length, 1, 'foldTurnProcess keeps the final answer bubble visible outside turn-fold');
    assert.equal(topAiWraps[0], finalAi.wrap, 'visible top-level answer bubble is the final answer');
    assert.equal(finalAi.el.innerHTML, '已经改好并测通了。', 'final answer text is intact and not concatenated onto folded interim text');

    // Regression: sealPhaseBeforeThink must also fold tool phases during detached DocumentFragment replay
    // (where parentElement === null and isConnected === false, only parentNode points to the fragment).
    const makeFragMock = () => {
      const frag = {
        nodeType: 11,
        children: [],
        appendChild(child) {
          if (!child) return child;
          const prev = child._parentFrag || child.parentElement;
          if (prev) {
            const idx = prev.children.indexOf(child);
            if (idx >= 0) prev.children.splice(idx, 1);
          }
          child.parentElement = null;
          child._parentFrag = frag;
          frag.children.push(child);
          return child;
        },
        insertBefore(child, ref) {
          if (!child) return child;
          const prev = child._parentFrag || child.parentElement;
          if (prev) {
            const idx = prev.children.indexOf(child);
            if (idx >= 0) prev.children.splice(idx, 1);
          }
          child.parentElement = null;
          child._parentFrag = frag;
          const idx = ref ? frag.children.indexOf(ref) : -1;
          if (idx >= 0) frag.children.splice(idx, 0, child);
          else frag.children.push(child);
          return child;
        },
      };
      return frag;
    };
    const makeFragChild = (tag = 'div', cls = '') => {
      const n = makeMockEl(tag, cls);
      n._parentFrag = null;
      Object.defineProperty(n, 'parentNode', { get() { return this._parentFrag || this.parentElement; }, configurable: true });
      Object.defineProperty(n, 'nextSibling', {
        get() {
          const p = this.parentNode;
          if (!p) return null;
          const idx = p.children.indexOf(this);
          return idx >= 0 && idx + 1 < p.children.length ? p.children[idx + 1] : null;
        },
        configurable: true,
      });
      return n;
    };
    const replayFrag = makeFragMock();
    const repTurn = makeFragChild('div', 'u-turn');
    const repTool0 = makeFragChild('div', 'tool-line');
    const repThink1 = makeFragChild('div', 'think');
    const repTool1 = makeFragChild('div', 'tool-line');
    const repTool2 = makeFragChild('div', 'tool-line');
    const repMeta1 = makeFragChild('div', 'step-meta-line');
    const repThink2 = makeFragChild('div', 'think');
    replayFrag.appendChild(repTurn);
    replayFrag.appendChild(repTool0);
    replayFrag.appendChild(repThink1);
    livePhaseVm.S.phaseFoldAnchor = null;
    livePhaseVm.sealPhaseBeforeThink(repThink1);
    livePhaseVm.S.phaseFoldAnchor = { thinkBox: repThink1, turnNode: repTurn };
    replayFrag.appendChild(repTool1);
    replayFrag.appendChild(repTool2);
    replayFrag.appendChild(repMeta1);
    replayFrag.appendChild(repThink2);
    livePhaseVm.sealPhaseBeforeThink(repThink2);
    const replayPhaseFolds = replayFrag.children.filter((n) => n.classList.contains('phase-fold'));
    assert.equal(replayPhaseFolds.length, 2, 'detached DocumentFragment replay seals both pre-first-thought and inter-thought tool phases');
    assert.equal(replayPhaseFolds[0].dataset.workCount, '1', 'pre-first-thought phase-fold counts 1 tool');
    assert.equal(replayPhaseFolds[1].dataset.workCount, '2', 'inter-thought phase-fold counts 2 tools excluding step-meta-line');
    assert.equal(repTool1.parentElement?.classList.contains('tl-grp-body'), true, 'tool 1 moved into phase-fold body during fragment replay');
    assert.equal(repMeta1.parentElement?.classList.contains('tl-grp-body'), true, 'step-meta-line kept inside its phase-fold body');

    // Regression: work-process fold breaks down tool categories and renders blue-badged phase reports while preserving bottom notify cards
    const bdThread = makeMockEl('div', 'thread');
    const bdTurn = makeMockEl('div', 'u-turn');
    const mkCatTool = (cat) => {
      const n = makeMockEl('div', 'tool-line');
      n.dataset.toolCat = cat;
      return n;
    };
    const bdNotify = makeMockEl('div', 'notify-card');
    const bdFinal = makeMockEl('div', 'a-msg-wrap');
    const bdFinalMsg = makeMockEl('div', 'msg-ai');
    bdFinalMsg.textContent = '最终答复正文足够清晰。';
    bdFinal.appendChild(bdFinalMsg);
    bdThread.appendChild(bdTurn);
    bdThread.appendChild(mkCatTool('read'));
    bdThread.appendChild(mkCatTool('read'));
    bdThread.appendChild(mkCatTool('execute'));
    bdThread.appendChild(mkCatTool('edit'));
    bdThread.appendChild(bdNotify);
    bdThread.appendChild(bdFinal);
    livePhaseVm.foldTurnProcess(bdThread);
    const bdFolds = bdThread.children.filter((n) => n.classList.contains('turn-fold'));
    assert.equal(bdFolds.length, 1, 'categorized turn folds tools into one top turn-fold');
    assert.equal(bdFolds[0].dataset.workCount, '4', 'workCount still equals total tool count (4)');
    const bdSummary = bdFolds[0].children.find((n) => n.tagName === 'SUMMARY');
    const bdTxtWrap = bdSummary?.children.find((n) => n.classList.contains('tg-txt'));
    const bdParts = bdTxtWrap?.children.find((n) => n.classList.contains('tg-parts'))?.textContent || '';
    const bdBadge = bdTxtWrap?.children.find((n) => n.classList.contains('tg-notify-badge'));
    const bdBadgeLbl = bdBadge?.children.find((n) => n.classList.contains('tg-notify-lbl'))?.textContent || '';
    assert.equal(bdParts, '读取 2 · 运行 1 · 修改 1', `work-process summary lists concrete action breakdown (got "${bdParts}")`);
    assert.equal(bdBadgeLbl, '阶段汇报 1', `work-process summary shows blue-badged phase report count (got "${bdBadgeLbl}")`);
    assert.equal(bdNotify.parentElement, bdThread, 'notify-card remains outside fold body so bottom summary card still renders it');
    // Pure thinking/note fold without categorized tools or notify cards falls back cleanly
    const pureFold = livePhaseVm.buildTurnProcessFold([makeMockEl('div', 'think'), makeMockEl('div', 'think')]);
    const pureTxt = pureFold.children.find((n) => n.tagName === 'SUMMARY')?.children.find((n) => n.classList.contains('tg-txt'))?.textContent || '';
    assert.equal(pureTxt, '工作过程 · 2 项', `pure thinking fold keeps generic summary fallback (got "${pureTxt}")`);
  console.log('[smoke] frontend diff & turn phase-folding VM checks passed');
}

export async function runBrowserToolAndReviewContractChecks() {

    // Favorites batch-1 (11 UX fixes) structural & backend contract checks
    const { EXIT_PLAN_MODE_DEF } = await import('../../lib/tool-schemas.mjs');
    assert.ok(Array.isArray(EXIT_PLAN_MODE_DEF.parameters?.required) && EXIT_PLAN_MODE_DEF.parameters.required.includes('plan'), 'exit_plan_mode schema requires plan text');

    const { isBrowserToolEvent, browserToolCallOf } = await import('../../web/src/shared/browser-tool.js');
    const lazyNewPage = {
      id: 'bt-1',
      title: 'mcp__agy-ask__mcp_tool_call',
      kind: 'other',
      status: 'running',
      rawInput: { server: 'chrome-devtools', tool: 'new_page', arguments: { url: 'https://example.com/' } },
    };
    assert.equal(isBrowserToolEvent(lazyNewPage), true, 'lazy mcp_tool_call targeting chrome-devtools is recognized as browser tool');
    assert.deepEqual(browserToolCallOf(lazyNewPage), { name: 'new_page', args: { url: 'https://example.com/' } }, 'browserToolCallOf unwraps lazy tool and arguments');

    const lazyClickArgs = { title: 'mcp_tool_call', kind: 'other', rawInput: { server: 'chrome-devtools', tool: 'click', args: { uid: 'u1' } } };
    assert.equal(isBrowserToolEvent(lazyClickArgs), true, 'lazy mcp_tool_call using args alias is recognized');
    assert.equal(browserToolCallOf(lazyClickArgs).args.uid, 'u1', 'browserToolCallOf supports args alias');

    assert.equal(isBrowserToolEvent({ title: 'mcp__agy-ask__mcp_tool_call', kind: 'other', rawInput: { server: 'office-suite', tool: 'office_get_status', arguments: {} } }), false, 'lazy call to non-browser MCP server is not treated as browser');
    assert.equal(isBrowserToolEvent({ title: 'mcp__agy-ask__mcp_tool_search', kind: 'other', rawInput: { server: 'chrome-devtools', query: 'click' } }), false, 'mcp_tool_search is not treated as a browser action');
    assert.equal(isBrowserToolEvent({ title: 'chrome-devtools is in args', kind: 'execute', rawInput: { command: 'echo chrome-devtools' } }), false, 'bash command mentioning chrome-devtools is not treated as browser tool');
    assert.equal(isBrowserToolEvent({ title: 'chrome-devtools_new_page', kind: 'other', rawInput: { url: 'https://kimi.com' } }), true, 'direct non-lazy chrome-devtools tool still recognized');

    const browserLiveSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'features', 'browser-live.jsx'), 'utf8');
    const lazyStubsSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'features', 'lazy-stubs.js'), 'utf8');
    assert.ok(!/const BROWSER_TOOL_STRICT_RE\s*=/.test(browserLiveSrc), 'browser-live.jsx reuses shared browser-tool.js without duplicate regex');
    assert.ok(!/BROWSER_TOOL_STRICT_RE/.test(lazyStubsSrc), 'lazy-stubs.js reuses shared browser-tool.js without duplicate regex');

    const renderTabStart = browserLiveSrc.indexOf('function renderRightBrowserTab(');
    const renderTabEnd = browserLiveSrc.indexOf('if (typeof window !== \'undefined\')', renderTabStart);
    assert.ok(renderTabStart >= 0 && renderTabEnd > renderTabStart && !browserLiveSrc.slice(renderTabStart, renderTabEnd).includes('manualActive = true'), 'renderRightBrowserTab keeps auto-open manualActive flag false so auto-close still works');

    const hostsSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'shared', 'hosts.js'), 'utf8');
    assert.ok(hostsSrc.includes('window.__agyHostRoots'), 'renderReactHost/unmountReactHost share one root registry across lazy bundles so cross-bundle unmount actually unmounts');

    const cdpBrowserSrc = fs.readFileSync(path.join(ROOT_DIR, 'lib', 'apps', 'bridges', 'cdp-browser.mjs'), 'utf8');
    assert.ok(cdpBrowserSrc.includes("client.call('Page.captureScreenshot'") && cdpBrowserSrc.includes('captureInitialFrameIfMissing'), 'CDP browser pushes initial screenshot fallback frame so static pages never hang black');
    const giteeSyncMod = await import('../../lib/gitee-sync.mjs');
    const peerTokA = giteeSyncMod.deriveSyncPeerToken('secret-demo-token', 'dev-b');
    const peerTokB = giteeSyncMod.deriveSyncPeerToken('secret-demo-token', 'dev-b');
    assert.ok(peerTokA.startsWith('sync_peer_') && peerTokA === peerTokB && peerTokA !== giteeSyncMod.deriveSyncPeerToken('secret-demo-token', 'dev-c'), 'deriveSyncPeerToken deterministically isolates per-device peer auth tokens');

    const descStart = browserLiveSrc.indexOf('function describeBrowserToolOp(ev) {');
    const descEnd = browserLiveSrc.indexOf('function handleBrowserPointerEvent(');
    assert.ok(descStart >= 0 && descEnd > descStart, 'describeBrowserToolOp snippet located');
    const describeVm = vm.runInNewContext(
      `${browserLiveSrc.slice(descStart, descEnd)}; describeBrowserToolOp;`,
      { browserToolCallOf }
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(describeVm(lazyNewPage))),
      { label: '新建标签页', detail: 'https://example.com/' },
      'lazy new_page produces friendly Chinese browser label and url detail'
    );

    // Review annotations: yellow theme matching Ideas, first-sync sid adoption does not close open composer, real session switch does
    const reviewSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'islands', 'review-annotations.jsx'), 'utf8');
    const ssStart = reviewSrc.indexOf('  setSessionState(sid, annotations, summary = \'\') {');
    const ssEnd = reviewSrc.indexOf('  clearLocal() {', ssStart);
    assert.ok(ssStart > 0 && ssEnd > ssStart, 'setSessionState snippet located');
    const fakeReviewState = {
      sid: '', annotations: [], summary: '', panelOpen: false, panelFocusSummary: false,
      composer: { mode: 'create', quote: '先点开的批注' },
    };
    const setStateVm = vm.runInNewContext(
      `({ ${reviewSrc.slice(ssStart, ssEnd)} }).setSessionState`,
      {
        state: fakeReviewState,
        window: { S: { sid: 'sess-A' } },
        document: { activeElement: null },
        summarySaveTimer: null,
        clearTimeout: () => {},
        ensureOverlayMounted: () => {},
        emit: () => {},
        requestAnimationFrame: () => {},
        syncDom: () => {},
      }
    );
    setStateVm('sess-A', [], '');
    assert.ok(fakeReviewState.composer, 'initial setSessionState syncing state.sid from empty must not close open composer');
    setStateVm('sess-B', [], '');
    assert.equal(fakeReviewState.composer, null, 'genuine session switch still closes previous session composer');

    const extManifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'extensions', 'gemini-embed', 'manifest.json'), 'utf8'));
    assert.equal(semverAtLeast(extManifest.version, '1.9.8'), true, `extension version >= 1.9.8 for Gemini + Flow account-switch boundary fix (got ${extManifest.version})`);

    // Sidebar spinner continuity: single-source busy/awaitingKind writers and compositor-promoted ring
    const sessCtrlSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'features', 'session-controller.js'), 'utf8');
    const setBusyStart = sessCtrlSrc.indexOf('function setBusy(on) {');
    const setBusyEnd = sessCtrlSrc.indexOf('\n}\n', setBusyStart);
    assert.ok(setBusyStart > 0 && setBusyEnd > setBusyStart, 'setBusy block located');
    assert.ok(!sessCtrlSrc.slice(setBusyStart, setBusyEnd).includes('awaitingKind'), 'setBusy does not overwrite backend awaitingKind');
    const turnMetricsSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'features', 'turn-metrics.js'), 'utf8');
    const finStart = turnMetricsSrc.indexOf('function finish(isReplay, ev) {');
    const finEnd = turnMetricsSrc.indexOf('\n}\n', finStart);
    assert.ok(finStart > 0 && finEnd > finStart, 'finish block located');
    assert.ok(!turnMetricsSrc.slice(finStart, finEnd).includes('awaitingKind:'), 'turn finish does not overwrite backend awaitingKind');

  console.log('[smoke] browser-tool, review annotations & extension contract checks passed');
}

export async function runArchitectureAndUxUpgradeChecks() {
  await runCorePlatformAndSearchChecks();
  await runSilentAbortAndCheckpointChecks();
  await runFrontendDiffAndTurnFoldingVmChecks();
  await runBrowserToolAndReviewContractChecks();
}
