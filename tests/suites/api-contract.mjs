import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createAppContext } from '../../lib/app-context.mjs';
import { createExtensionRegistry } from '../../lib/extension-registry.mjs';
import { createHttpRouter } from '../../lib/http-router.mjs';
import { registerBuiltinExtensions } from '../../lib/extensions/index.mjs';
import {
  computeStreamIdleTimeoutMs,
  detectSilentUpstreamAbort,
  formatReplayTurnLines,
} from '../../lib/acp-turn-runner.mjs';
import {
  buildGoalContinuePrompt,
  buildGoalStartPrompt,
  computeResidualLedgerUsage,
} from '../../lib/acp-turn-helpers.mjs';
import {
  APP_DOMAIN_KEYS,
  collectAgyRevertSnapshotSids,
  isInitialZeroUsageNoise,
  normalizeRevertSnapshot,
} from '../../lib/contracts.mjs';
import { getProtectedWorkspaceDeleteReason } from '../../lib/routes-workspaces.mjs';
import { ROOT_DIR } from './helpers.mjs';

function walkFiles(dir, extRe, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, extRe, out);
    else if (entry.isFile() && extRe.test(entry.name)) out.push(full);
  }
  return out;
}

function stripJsComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function collectFrontendEndpoints() {
  // 直接扫描真实前端源码（web/src + public/shared），避免只扫压缩产物漏抓或依赖过期 bundle
  const feFiles = [
    ...walkFiles(path.join(ROOT_DIR, 'web', 'src'), /\.(?:js|jsx)$/),
    ...walkFiles(path.join(ROOT_DIR, 'public', 'shared'), /\.js$/),
  ];
  const endpoints = new Map();
  const add = (raw, rel) => {
    let ep = String(raw || '').trim();
    if (!ep) return;
    // Strip query string or fragment
    ep = ep.split(/[?#]/)[0];
    // Normalize template interpolations to :param
    ep = ep.replace(/\$\{[^}]+\}/g, ':param');
    // Skip bare prefix checks like '/api/' or '/api/attachments/' used in startsWith()
    if (
      ep === '/api'
      || ep === '/api/'
      || ep === '/api/attachments/'
      || ep === '/api/session/'
      || ep === '/api/:param'
    ) return;
    // Ignore trailing slash fragments from string concatenation like '/api/attachments/' + id
    if (ep.endsWith('/')) return;
    if (!endpoints.has(ep)) endpoints.set(ep, new Set());
    endpoints.get(ep).add(rel);
  };

  const literalRe = /(['"`])(\/(?:api\/[^'"`\s\?#\)]+|health(?:\b|\/)?[^'"`\s\?#\)]*))\1/g;
  // Also catch '/api/session/' + id + '/action' patterns
  const concatSessionRe = /['"`]\/api\/session\/['"`]\s*\+\s*[^+]+?\+\s*['"`](\/[a-zA-Z0-9_/-]+)['"`]/g;

  for (const fp of feFiles) {
    const rel = path.relative(ROOT_DIR, fp).replace(/\\/g, '/');
    const src = stripJsComments(fs.readFileSync(fp, 'utf8'));
    for (const m of src.matchAll(literalRe)) {
      add(m[2], rel);
    }
    for (const m of src.matchAll(concatSessionRe)) {
      add(`/api/session/:param${m[1]}`, rel);
    }
  }
  return endpoints;
}

function collectBackendRouteMatchers() {
  const beFiles = [
    path.join(ROOT_DIR, 'server.mjs'),
    ...walkFiles(path.join(ROOT_DIR, 'lib'), /\.mjs$/),
  ];

  const exactRoutes = new Set();
  const dynamicRegexes = [];
  const sessionActions = new Set();
  const explicitPrefixRoutes = new Set();

  const eqRe = /\bp\s*===\s*['"`](\/(?:api\/[^'"`]+|health))['"`]/g;
  const routerExactRe = /\.(?:get|post|patch|delete|jsonGet|jsonPost|jsonPatch|jsonDelete)\(\s*['"`](\/(?:api\/[^'"`]+|health))['"`]/g;
  const routerOnExactRe = /\.on\(\s*[^,]+,\s*['"`](\/(?:api\/[^'"`]+|health))['"`]/g;
  const matchRe = /\bp\.match\(\s*(\/\^\\\/api\\\/(?:\\\/|[^/\n])+\/[a-z]*)\s*\)/g;
  const routerRegexRe = /\.(?:get|post|patch|delete|on|jsonGet|jsonPost|jsonPatch|jsonDelete)\(\s*(?:[^,]+,\s*)?(\/\^\\\/api\\\/(?:\\\/|[^/\n])+\/[a-z]*)/g;
  const execRe = /(\/\^\\\/api\\\/(?:\\\/|[^/\n])+\/[a-z]*)\.exec\(\s*p\s*\)/g;
  const actionRe = /\baction\s*===\s*['"`]([a-zA-Z0-9_-]+)['"`]/g;
  const routerActionRe = /\.(?:get|post|patch|delete|jsonGet|jsonPost|jsonPatch|jsonDelete)\(\s*['"`]([a-zA-Z0-9_-]+)['"`]\s*,/g;
  const routerOnActionRe = /\.on\(\s*[^,]+,\s*['"`]([a-zA-Z0-9_-]+)['"`]\s*,/g;

  for (const fp of beFiles) {
    const src = fs.readFileSync(fp, 'utf8');
    const rel = path.relative(ROOT_DIR, fp).replace(/\\/g, '/');

    for (const m of src.matchAll(eqRe)) exactRoutes.add(m[1]);
    for (const m of src.matchAll(routerExactRe)) exactRoutes.add(m[1]);
    for (const m of src.matchAll(routerOnExactRe)) exactRoutes.add(m[1]);
    for (const m of [...src.matchAll(matchRe), ...src.matchAll(routerRegexRe)]) {
      const lit = m[1];
      // Do NOT let the generic session action matcher swallow unknown actions — validate via sessionActions instead!
      if (rel === 'lib/routes-sessions.mjs' && lit.includes('(\\w+)$')) continue;
      try {
        const lastSlash = lit.lastIndexOf('/');
        const pattern = lit.slice(1, lastSlash);
        const flags = lit.slice(lastSlash + 1);
        dynamicRegexes.push(new RegExp(pattern, flags));
      } catch { /* ignore */ }
    }
    for (const m of src.matchAll(execRe)) {
      const lit = m[1];
      try {
        const lastSlash = lit.lastIndexOf('/');
        const pattern = lit.slice(1, lastSlash);
        const flags = lit.slice(lastSlash + 1);
        dynamicRegexes.push(new RegExp(pattern, flags));
      } catch { /* ignore */ }
    }
    if (rel === 'lib/routes-sessions.mjs' || rel === 'lib/routes-session-actions.mjs') {
      for (const m of src.matchAll(actionRe)) sessionActions.add(m[1]);
      if (rel === 'lib/routes-session-actions.mjs') {
        for (const m of src.matchAll(routerActionRe)) sessionActions.add(m[1]);
        for (const m of src.matchAll(routerOnActionRe)) sessionActions.add(m[1]);
      }
    }
    // Check prefix handlers that truly route subpaths (exclude router guard `if (!p.startsWith(...)) return false`)
    for (const m of src.matchAll(/if\s*\(\s*p\.startsWith\(\s*['"`](\/api\/[^'"`]+)['"`]\s*\)/g)) {
      explicitPrefixRoutes.add(m[1]);
    }
  }

  return {
    exactRoutes,
    dynamicRegexes,
    sessionActions,
    explicitPrefixRoutes,
  };
}

function matchesBackendContract(ep, matchers) {
  if (matchers.exactRoutes.has(ep)) return true;

  // Replace :param with UUID for session IDs and safe token for other params
  let sample = ep;
  if (sample.startsWith('/api/session/:param')) {
    sample = sample.replace('/api/session/:param', '/api/session/00000000-0000-4000-8000-000000000000');
  }
  sample = sample.replace(/:param/g, 'sample_123');

  if (matchers.exactRoutes.has(sample)) return true;

  // Check session /:id/:action strictly against registered sessionActions
  const sessActionMatch = sample.match(/^\/api\/session\/[0-9a-f-]{36}\/([a-zA-Z0-9_-]+)$/);
  if (sessActionMatch && matchers.sessionActions.has(sessActionMatch[1])) {
    return true;
  }

  for (const pre of matchers.explicitPrefixRoutes) {
    if (sample.startsWith(pre)) return true;
  }
  for (const re of matchers.dynamicRegexes) {
    if (re.test(sample)) return true;
  }
  return false;
}

export async function runApiContractAndArchitectureChecks() {
  // 1. Frontend ↔ Backend API Contract Auto-Verification
  const feEndpoints = collectFrontendEndpoints();
  const beMatchers = collectBackendRouteMatchers();
  assert.ok(feEndpoints.size >= 50, `expected >=50 frontend API endpoints, found ${feEndpoints.size}`);
  assert.ok(beMatchers.exactRoutes.size >= 60, `expected >=60 backend exact routes, found ${beMatchers.exactRoutes.size}`);
  assert.ok(beMatchers.sessionActions.size >= 15, `expected >=15 session action routes, found ${beMatchers.sessionActions.size}`);

  // Verify the checker itself catches bogus paths (like the historical /api/health typo!)
  assert.equal(matchesBackendContract('/api/health', beMatchers), false, 'contract checker must reject non-existent /api/health');
  assert.equal(matchesBackendContract('/health', beMatchers), true, 'contract checker accepts real /health');
  assert.equal(matchesBackendContract('/api/session/:param/nonexistent_action_xyz', beMatchers), false, 'contract checker must reject unknown session actions');

  const unmatched = [];
  for (const [ep, files] of [...feEndpoints.entries()].sort()) {
    if (!matchesBackendContract(ep, beMatchers)) {
      unmatched.push(`${ep} (${[...files].join(', ')})`);
    }
  }
  assert.equal(
    unmatched.length,
    0,
    `Frontend calls backend routes that do not exist:\n  - ${unmatched.join('\n  - ')}`,
  );

  // 2. AppContext container contract (provide, lazyFn, withOverrides, require, resolve)
  const ctx = createAppContext({ appName: 'test' });
  ctx.register('lateAction', ctx.lazyFn('lateAction'));
  const captured = ctx.lateAction;
  ctx.provide({
    alpha: 1,
    beta: 2,
    lateAction: (x) => x * 10,
  });
  assert.equal(captured(4), 40, 'AppContext lazyFn forwards to real implementation once provided');
  assert.equal(ctx.require('alpha'), 1, 'AppContext require returns registered service');
  assert.throws(() => ctx.require('missing_svc_xyz'), /AppContext missing required service/, 'AppContext require throws on missing service');
  assert.deepEqual(ctx.resolve(['alpha', 'beta']), { alpha: 1, beta: 2 }, 'AppContext resolve extracts service subset');
  const child = ctx.withOverrides({ beta: 99 });
  assert.equal(child.alpha, 1, 'withOverrides inherits parent services');
  assert.equal(child.beta, 99, 'withOverrides overrides selected keys without mutating parent');
  assert.equal(ctx.beta, 2, 'parent context remains unchanged after withOverrides');
  ctx.defineDomains({ core: ['alpha', 'beta'], late: ['lateAction'] });
  assert.deepEqual(ctx.listDomains(), ['core', 'late'], 'AppContext lists defined domains');
  assert.equal(ctx.domains.core.alpha, 1, 'AppContext domain box resolves live service');
  assert.equal(ctx.domain('late').lateAction(3), 30, 'AppContext domain() resolves lazyFn');
  assert.equal(child.domains.core.beta, 99, 'withOverrides domain views respect child overrides');
  assert.throws(() => ctx.domain('unknown_domain_xyz'), /AppContext unknown domain/, 'AppContext domain() throws on unknown domain');

  // Contracts & domain key invariants
  assert.deepEqual(Object.keys(APP_DOMAIN_KEYS).sort(), ['compaction', 'config', 'extensions', 'ledger', 'runtime', 'sessions'], 'APP_DOMAIN_KEYS exposes all 6 backend service domains');
  assert.deepEqual(normalizeRevertSnapshot({ sid: 'fork-1', harness: 'agy', ts: 123 }), { sid: 'fork-1', harness: 'agy', ts: 123 }, 'normalizeRevertSnapshot accepts valid snapshot');
  assert.equal(normalizeRevertSnapshot({ sid: 'fork-1', harness: 'invalid' }), null, 'normalizeRevertSnapshot rejects unknown harness');
  assert.deepEqual(
    collectAgyRevertSnapshotSids([
      { t: 'user', revertSnapshot: { sid: 'agy-1', harness: 'agy', ts: 1 } },
      { t: 'user', revertSnapshot: { sid: 'kimi-1', harness: 'kimi', ts: 2 } },
      { t: 'user', revertSnapshot: { sid: 'agy-2', harness: 'agy', ts: 3 } },
      { t: 'user', revertSnapshot: { sid: 'agy-1', harness: 'agy', ts: 4 } },
    ], { excludeSids: ['agy-2'] }),
    ['agy-1'],
    'collectAgyRevertSnapshotSids extracts unique agy snapshot sids excluding active/restored sids',
  );
  assert.equal(isInitialZeroUsageNoise(0, 387000), true, 'isInitialZeroUsageNoise flags initial zero overwrite');
  assert.equal(isInitialZeroUsageNoise(0, 0), false, 'isInitialZeroUsageNoise allows zero on fresh session');
  assert.equal(typeof buildGoalStartPrompt, 'function', 'acp-turn-helpers exports buildGoalStartPrompt');
  assert.equal(typeof buildGoalContinuePrompt, 'function', 'acp-turn-helpers exports buildGoalContinuePrompt');
  assert.deepEqual(computeResidualLedgerUsage({ inputTokens: 100, outputTokens: 50 }, { inputTokens: 40, outputTokens: 50 }), { inputTokens: 60, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0 }, 'computeResidualLedgerUsage computes non-negative deltas');

  // 3. ExtensionRegistry lifecycle & built-in extension boundary checks
  const events = [];
  const reg = createExtensionRegistry({ ctx, log: () => {} });
  reg.register({
    id: 'demo-ext',
    name: 'Demo',
    category: 'test',
    init: () => ({ ready: true }),
    registerMcp: () => events.push('mcp'),
    handleApiRoute: async (req, res, url, p) => {
      if (p === '/api/demo-ext/ping') {
        events.push('api');
        return true;
      }
      return false;
    },
    onBoot: async () => { events.push('boot'); },
    dispose: () => { events.push('dispose'); },
    status: () => ({ healthy: true }),
  });
  reg.initAll();
  reg.registerMcpAll();
  const handled = await reg.handleApiRoute({}, { writableEnded: false, headersSent: false }, new URL('http://127.0.0.1/api/demo-ext/ping'), '/api/demo-ext/ping');
  assert.equal(handled, true, 'ExtensionRegistry dispatches API route to registered extension');
  await reg.bootAll();
  const statusList = reg.listStatus();
  assert.equal(statusList.length, 1);
  assert.equal(statusList[0].healthy, true);
  assert.equal(statusList[0].booted, true);
  reg.disposeAll();
  assert.deepEqual(events, ['mcp', 'api', 'boot', 'dispose'], 'ExtensionRegistry executes full lifecycle in order');

  // Verify built-in extensions register cleanly (all 8 built-in extensions, with flow-browser & browser-live decoupled)
  const builtinReg = registerBuiltinExtensions(createExtensionRegistry({ ctx: ctx.withOverrides({ settings: { disabledModules: [] } }), log: () => {} }));
  const builtinIds = builtinReg.listStatus().map((x) => x.id);
  assert.deepEqual(
    builtinIds,
    ['translate', 'flow-browser', 'browser-live', 'gitee', 'ideas', 'lan-kvm', 'office-suite', 'screenshot'],
    'all 8 built-in extensions register in deterministic order',
  );
  {
    const decoupledReg = registerBuiltinExtensions(createExtensionRegistry({
      ctx: ctx.withOverrides({ settings: { disabledModules: ['flow-browser'] } }),
      log: () => {},
    }));
    const stMap = new Map(decoupledReg.listStatus().map((x) => [x.id, x]));
    assert.equal(stMap.get('flow-browser')?.enabled, false, 'disabling flow-browser turns off flow-browser');
    assert.equal(stMap.get('browser-live')?.enabled, true, 'disabling flow-browser keeps browser-live enabled');
    const decoupledReg2 = registerBuiltinExtensions(createExtensionRegistry({
      ctx: ctx.withOverrides({ settings: { disabledModules: ['browser-live'] } }),
      log: () => {},
    }));
    const stMap2 = new Map(decoupledReg2.listStatus().map((x) => [x.id, x]));
    assert.equal(stMap2.get('browser-live')?.enabled, false, 'disabling browser-live turns off browser-live');
    assert.equal(stMap2.get('flow-browser')?.enabled, true, 'disabling browser-live keeps flow-browser enabled');
  }

  // Anti-drift check 4: every backend module reading from domain boxes only destructures keys declared in APP_DOMAIN_KEYS
  {
    const varToDomain = { cfg: 'config', sess: 'sessions', rt: 'runtime', comp: 'compaction', led: 'ledger', ext: 'extensions' };
    const domainSets = Object.fromEntries(Object.entries(APP_DOMAIN_KEYS).map(([k, list]) => [k, new Set(list)]));
    const domainKeyDrift = [];
    for (const fp of walkFiles(path.join(ROOT_DIR, 'lib'), /\.mjs$/)) {
      const src = fs.readFileSync(fp, 'utf8');
      const rel = path.relative(ROOT_DIR, fp).replace(/\\/g, '/');
      for (const m of src.matchAll(/const\s*\{([^}]+)\}\s*=\s*(cfg|sess|rt|comp|led|ext);/g)) {
        const domName = varToDomain[m[2]];
        const allowed = domainSets[domName];
        const fields = m[1].split(',').map((s) => s.replace(/=[\s\S]*$/, '').replace(/\/\/[^\n]*/g, '').trim()).filter(Boolean);
        for (const field of fields) {
          const key = field.includes(':') ? field.split(':')[0].trim() : field;
          if (key && !allowed.has(key)) {
            domainKeyDrift.push(`${rel} reads "${key}" from ${domName} (not in APP_DOMAIN_KEYS.${domName})`);
          }
        }
      }
    }
    assert.deepEqual(domainKeyDrift, [], `Backend domain-box key drift detected:\n  - ${domainKeyDrift.join('\n  - ')}`);
  }

  // 4. Split module exports integrity & lightweight HTTP router contract
  assert.equal(typeof computeStreamIdleTimeoutMs, 'function', 'acp-turn-runner exports computeStreamIdleTimeoutMs');
  assert.equal(typeof formatReplayTurnLines, 'function', 'acp-turn-runner exports formatReplayTurnLines');
  assert.equal(typeof detectSilentUpstreamAbort, 'function', 'acp-turn-runner exports detectSilentUpstreamAbort');
  assert.equal(typeof getProtectedWorkspaceDeleteReason, 'function', 'routes-workspaces exports getProtectedWorkspaceDeleteReason');
  {
    const mkRes = () => {
      const r = { status: 0, headers: {}, body: '', writableEnded: false, headersSent: false };
      r.writeHead = (s, h) => { r.status = s; r.headers = h || {}; r.headersSent = true; };
      r.end = (b) => { r.body = String(b || ''); r.writableEnded = true; };
      return r;
    };
    const router = createHttpRouter({ prefix: '/api/demo/' });
    router
      .jsonGet('/api/demo/ping', () => ({ ok: true, pong: 1 }))
      .jsonGet(/^\/api\/demo\/items\/(\w+)$/, ({ match }) => ({ ok: true, id: match[1] }))
      .jsonGet('/api/demo/fail', () => { throw Object.assign(new Error('bad input'), { statusCode: 422 }); });
    const rMiss = mkRes();
    assert.equal(await router.handle({ method: 'GET' }, rMiss, new URL('http://127.0.0.1/other'), '/other'), false);
    const rHit = mkRes();
    assert.equal(await router.handle({ method: 'GET' }, rHit, new URL('http://127.0.0.1/api/demo/ping'), '/api/demo/ping'), true);
    assert.equal(rHit.status, 200);
    assert.equal(JSON.parse(rHit.body).pong, 1);
    const rRe = mkRes();
    assert.equal(await router.handle({ method: 'GET' }, rRe, new URL('http://127.0.0.1/api/demo/items/abc'), '/api/demo/items/abc'), true);
    assert.equal(JSON.parse(rRe.body).id, 'abc');
    const rErr = mkRes();
    assert.equal(await router.handle({ method: 'GET' }, rErr, new URL('http://127.0.0.1/api/demo/fail'), '/api/demo/fail'), true);
    assert.equal(rErr.status, 422);
    assert.equal(JSON.parse(rErr.body).error, 'bad input');
  }

  console.log(`[smoke] API contract (${feEndpoints.size} frontend endpoints verified) + AppContext + ExtensionRegistry checks passed`);
}
