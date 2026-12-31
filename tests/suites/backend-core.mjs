import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createAcpEvents, findRepeatedOutputCycle, parseCompactionLocalChunkText } from '../../lib/acp-events.mjs';
import { sanitizeSessionTitle } from '../../lib/util.mjs';
import { isSessionCompactingState, isSessionKernelCompacting } from '../../lib/contracts.mjs';
import {
  MODEL_REJECT_MAX_ATTEMPTS,
  createModelCatalog,
  extractUpstreamEffortMeta,
  formatAcpModels,
  inferModelEfforts,
  isForcedThinkingModel,
  mapModelIdForHarness,
  resolveCustomModelEfforts,
  resolveModelCompactLimit,
} from '../../lib/model-catalog.mjs';
import { extractAgyAuthCode, probeAgyCallback } from '../../lib/agy-oauth.mjs';
import { createTokenLedger } from '../../lib/token-ledger.mjs';
import { listMcpServerTools, NOTIFY_USER_DEF } from '../../lib/tool-schemas.mjs';
import {
  createSessionStore,
  computeCompactionStats,
  appendKernelCompactionRecord,
  resolveCompactionStartTurnIndex,
  normalizeReviewAnnotation,
  normalizeReviewAnnotationsList,
  normalizeReviewPack,
  buildReviewRejectionPrompt,
} from '../../lib/session-store.mjs';
import { createProfileSyncStore, SYNCABLE_UI_KEYS } from '../../lib/profile-sync.mjs';
import { createTurnCheckpointStore } from '../../lib/turn-checkpoint.mjs';
import {
  ROOT_DIR,
  makeAcpEventsDeps,
  makeSessionActionRoutesDeps,
  makeSessionStoreDeps,
  makeSubagentRuntimeDeps,
  makeTokenLedgerDeps,
} from './helpers.mjs';

export function runPhaseReportingChecks() {
  // 精简后的进度卡片工具说明只保留用法与格式约束
  assert.ok(NOTIFY_USER_DEF.description.includes('under 60 chars'), 'notify_user tool description keeps concise title constraint');
  assert.ok(NOTIFY_USER_DEF.description.includes('Do not ask questions or replace the final summary'), 'notify_user tool description forbids questions and replacing final summary');
  console.log('[smoke] phase-based reporting checks passed');
}

export function runModelCatalogChecks() {
  const formatted = formatAcpModels([
    { modelId: 'gemini-test', name: 'Gemini Test', maxContextSize: 123456 },
    { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen', maxContextSize: 1048576 },
    { modelId: 'kimi-test', name: 'Kimi Test' },
  ]);
  assert.equal(formatted[0].maxContextSize, 123456, 'ACP model explicit context limit');
  assert.equal(formatted[1].maxContextSize, 1048576, 'Google official model preserves native 1M max context');
  assert.equal(formatted[2].maxContextSize, 256000, 'ACP model inferred context limit');

  const catalog = createModelCatalog({
    settings: {
      customProviders: [{
        id: 'p_test',
        name: 'Test Provider',
        baseUrl: 'https://example.invalid/v1',
        models: [
          { model: 'custom-test', maxContextSize: 654321 },
          { model: 'k3.1-pro', maxContextSize: 1048576 },
        ],
      }],
    },
  });
  assert.equal(catalog.resolveModelMaxContext('custom:p_test:custom-test'), 654321, 'custom model context limit');
  assert.equal(catalog.resolveModelMaxContext('custom:p_test:k3.1-pro'), 1048576, 'k3.1-pro 1M context limit');
  assert.equal(catalog.listCustomModels()[0].maxContextSize, 654321, 'custom model listing context limit');

  // 自定义模型思考档位：上游元数据优先、手动覆盖分离、历史错误冻结列表自动校正
  const kimiMeta = extractUpstreamEffortMeta({
    id: 'k3.1-pro',
    supports_reasoning: true,
    supports_thinking_type: 'only',
    think_efforts: { support: true, valid_efforts: ['low', 'high', 'max'], default_effort: 'high' },
    reasoning: { type: 'only', effort: { valid: ['low', 'high', 'max'], default: 'high' } },
  });
  assert.deepEqual(kimiMeta.upstreamEfforts, ['low', 'high', 'max'], 'Kimi /models valid_efforts extracted');
  assert.equal(kimiMeta.thinkingType, 'only', 'Kimi forced thinking type extracted');
  assert.deepEqual(inferModelEfforts('k3.1-pro').supportEfforts, ['low', 'high', 'max'], 'k3.1-pro only supports low/high/max (no off/medium/xhigh)');
  assert.deepEqual(inferModelEfforts('k3.1-pro-highspeed').supportEfforts, ['low', 'high', 'max'], 'k3.1-pro-highspeed only supports low/high/max');
  assert.deepEqual(inferModelEfforts('kimi-for-coding').supportEfforts, ['low', 'high', 'max'], 'kimi-for-coding (K2.8 Preview) is forced-thinking low/high/max without off');
  assert.equal(isForcedThinkingModel('kimi-for-coding'), true, 'kimi-for-coding cannot be disabled (upstream silently skips thinking on disabled)');
  assert.equal(
    resolveCustomModelEfforts({ model: 'kimi-for-coding', supportEfforts: ['off', 'low', 'high', 'max'], effortsSource: 'manual' }, 'kimi-for-coding').supportEfforts.includes('off'),
    false,
    'even manual override strips off for forced-thinking K2.8',
  );
  assert.deepEqual(inferModelEfforts('MiniMax-M4').supportEfforts, ['low', 'medium', 'high', 'xhigh', 'max'], 'MiniMax-M4 supports low~max without off');
  assert.equal(isForcedThinkingModel('MiniMax-M4'), true, 'MiniMax-M4 requires adaptive thinking');
  assert.deepEqual(inferModelEfforts('DeepSeek-Flash').supportEfforts, ['off', 'low', 'medium', 'high', 'xhigh', 'max'], 'DeepSeek-Flash official MiniMax matrix supports low~max + off including xhigh');

  const legacyK31 = { model: 'k3.1-pro', supportEfforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' };
  assert.deepEqual(
    resolveCustomModelEfforts(legacyK31, 'k3.1-pro', 'openai', 'Kimi Code').supportEfforts,
    ['low', 'high', 'max'],
    'legacy frozen 6-tier list auto-corrects to upstream truth',
  );
  const manualK31 = { ...legacyK31, effortsSource: 'manual' };
  assert.deepEqual(
    resolveCustomModelEfforts(manualK31, 'k3.1-pro', 'openai', 'Kimi Code').supportEfforts,
    ['off', 'low', 'medium', 'high', 'xhigh', 'max'].filter((x) => x !== 'off'),
    'manual override is respected except impossible off on forced-thinking model',
  );

  // Helium codename mapping & official Google 1M context / headroom-buffered default compact line
  assert.equal(catalog.resolveModelMaxContext('gemini-helium-high'), 1000000, 'gemini-helium uses 1M native context');
  assert.equal(catalog.resolveModelCompactLimit('gemini-helium-high'), 850000, 'without explicit autoCompactTokens, default compact line reserves 15% safety headroom');
  const rawCompactLimit = resolveModelCompactLimit;
  assert.equal(rawCompactLimit('gemini-helium-high', 0, [], 400000), 400000, 'user-configured autoCompactTokens drives compact limit directly without discount');
  assert.equal(rawCompactLimit('gemini-helium-high', 0, [], 2000000), 968000, 'autoCompactTokens reserves 32k safety buffer below 1M model context cap');
  assert.equal(rawCompactLimit('custom:p_s:m300', 300000, [], 300000), 270000, '300k model reserves 30k buffer when autoCompactTokens matches window');
  assert.equal(rawCompactLimit('custom:p_s:m262', 262144, [], 300000), 235930, '262k model reserves ~26.2k buffer when autoCompactTokens exceeds window');
  assert.equal(rawCompactLimit('custom:p_s:m200', 200000, [], 300000), 176000, '200k model reserves 24k buffer when autoCompactTokens exceeds window');
  assert.equal(rawCompactLimit('custom:p_s:m128', 128000, [], 300000), 104000, '128k model reserves 24k buffer when autoCompactTokens exceeds window');
  assert.equal(rawCompactLimit('custom:p_s:m40', 40000, [], 300000), 20000, 'tiny 40k model preserves 50% floor');
  assert.equal(rawCompactLimit('deepseek-chat', 128000, [], 0), 104000, '128k default compact limit reserves at least 24k output headroom');
  assert.equal(catalog.resolveModelCompactLimit('custom:p_test:custom-test'), Math.floor(654321 * 0.85), 'custom model default compact limit reserves 15% safety headroom when autoCompactTokens is unset');
  const heliumToV4 = mapModelIdForHarness('gemini-helium-high', [
    { modelId: 'gemini-4-neon-high' },
    { modelId: 'gemini-4-helium-high' },
    { modelId: 'gemini-4-helium-xhigh' },
  ]);
  assert.equal(heliumToV4.incompatible, false, 'gemini-helium-high maps to gemini-4-helium-high without fallback to neon');
  assert.equal(heliumToV4.modelId, 'gemini-4-helium-high', 'preserves effort when mapping unversioned to versioned codename');
  const v4ToHelium = mapModelIdForHarness('gemini-4-helium-xhigh', [
    { modelId: 'gemini-4-neon-high' },
    { modelId: 'gemini-helium-xhigh' },
  ]);
  assert.equal(v4ToHelium.incompatible, false, 'gemini-4-helium-xhigh maps to gemini-helium-xhigh');
  assert.equal(v4ToHelium.modelId, 'gemini-helium-xhigh', 'maps versioned codename back to unversioned ACP id');

  assert.ok(Number(MODEL_REJECT_MAX_ATTEMPTS) >= 3, 'model rejection retry limit stays >= 3 without switching models');
  const catalogWithLimit = createModelCatalog({
    settings: {
      autoCompactTokens: 400000,
      customProviders: [{ id: 'p_l', name: 'L', baseUrl: 'https://l.invalid/v1', models: [{ model: 'deepseek-chat', maxContextSize: 700000 }] }],
    },
  });
  assert.equal(catalogWithLimit.resolveModelCompactLimit('gemini-helium-high'), 400000, 'createModelCatalog wires settings.autoCompactTokens into compact limit');
  assert.equal(catalogWithLimit.resolveModelCompactLimit('custom:p_l:deepseek-chat'), 400000, 'global autoCompactTokens caps custom model below its configured maxContextSize');
  assert.equal(catalogWithLimit.listCustomModels()[0].compactContextSize, 400000, 'listCustomModels compactContextSize matches effective compact limit');
  console.log('[smoke] model catalog checks passed');
}

export function runRepetitionGuardChecks() {
  const hbThought = 'Preparing styles...\n\n' + 'Still writing promo.css styles...\n\n'.repeat(16);
  assert.equal(findRepeatedOutputCycle(hbThought, 'thought'), null, 'thought heartbeats should not trip repetition guard');

  const twiceThought = 'x'.repeat(850) + '\n' + 'Checking layout block A for the intro scene alignment and font loading with explicit detail.\n'.repeat(2);
  assert.equal(findRepeatedOutputCycle(twiceThought, 'thought'), null, 'two similar reasoning lines should not trip repetition guard');

  const runawayThought = 'This is a stuck thought paragraph repeating infinitely in a loop right now without progress. '.repeat(12);
  assert.ok(findRepeatedOutputCycle(runawayThought, 'thought'), 'true runaway thought loop should still trigger repetition stop');

  const twiceChunk = '- Check list item alpha with explicit length over eighty characters for formatting\n'.repeat(2) + 'Done checking.';
  assert.equal(findRepeatedOutputCycle(twiceChunk, 'chunk'), null, 'two normal list lines should not trip chunk guard');

  const runawayChunk = 'Looping output line stuck repeating indefinitely without stopping.\n'.repeat(8);
  assert.ok(findRepeatedOutputCycle(runawayChunk, 'chunk'), 'true runaway chunk loop should trigger repetition stop');
  console.log('[smoke] repetition guard checks passed');
}

export async function runAgyOAuthChecks() {
  const callbackUrl = 'https://antigravity.google/oauth-callback?state=miCnz7KuLRBLRtb5eDH7Pg&iss=https%3A%2F%2Faccounts.google.com&code=4%2F0AUn6Hd8Z7C7VunEw6xLIf6MIClDyxXUiw8ufmfhBdYVhrFxKZ0b_RndY65yvWomb6_0S4g&scope=email%20profile';
  const fromUrl = extractAgyAuthCode(callbackUrl);
  assert.equal(fromUrl?.code, '4/0AUn6Hd8Z7C7VunEw6xLIf6MIClDyxXUiw8ufmfhBdYVhrFxKZ0b_RndY65yvWomb6_0S4g', 'extracts code from a full callback URL');
  assert.equal(fromUrl?.state, 'miCnz7KuLRBLRtb5eDH7Pg', 'keeps state from a full callback URL');
  assert.equal(fromUrl?.source, 'url');

  const fromQuery = extractAgyAuthCode('code=4/0AbCdEf-1234567890');
  assert.equal(fromQuery?.code, '4/0AbCdEf-1234567890', 'extracts code from a bare code= fragment');

  const fromRaw = extractAgyAuthCode('  4/0AUn6Hd8Z7C7VunEw\n 6xLIf6MIClDyxXUiw8ufmfhBdY  ');
  assert.equal(fromRaw?.code, '4/0AUn6Hd8Z7C7VunEw6xLIf6MIClDyxXUiw8ufmfhBdY', 'extracts code from a wrapped raw code');
  assert.equal(fromRaw?.source, 'raw');

  assert.equal(extractAgyAuthCode(''), null, 'empty input yields no code');
  assert.equal(extractAgyAuthCode('https://accounts.google.com/o/oauth2/v2/auth?client_id=x'), null, 'auth URL without code yields no code');
  assert.equal(extractAgyAuthCode('授权码'), null, 'non-code text yields no code');

  const mkRes = (status, location) => ({ status, headers: { get: (k) => (String(k).toLowerCase() === 'location' ? location : null) } });
  const looping = await probeAgyCallback({ fetchImpl: async () => mkRes(301, 'https://antigravity.google/oauth-callback') });
  assert.equal(looping.looping, true, 'self redirect is reported as a redirect loop');
  assert.equal(looping.ok, false, 'self redirect is not reachable');

  const moved = await probeAgyCallback({ fetchImpl: async () => mkRes(301, 'https://antigravity.google/other') });
  assert.equal(moved.looping, false, 'redirect to another path is not a loop');

  const fine = await probeAgyCallback({ fetchImpl: async () => mkRes(200, '') });
  assert.equal(fine.ok, true, '200 response is reachable');
  assert.equal(fine.looping, false);

  const failed = await probeAgyCallback({ fetchImpl: async () => { throw new Error('boom'); } });
  assert.equal(failed.ok, false, 'network failure is not reachable');
  assert.equal(failed.looping, false);

  console.log('[smoke] agy oauth code extraction & callback probe checks passed');
}

export async function runSharedCoreChecks() {
  const sharedPaths = [
    'public/shared/00-format-catalog.js',
    'public/shared/10-api-client.js',
    'public/shared/20-stream-store.js',
  ].map((rel) => path.join(ROOT_DIR, rel));

  const fakeWindow = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const fakeDoc = {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const mockSources = [];
  class FakeEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor(url) {
      this.url = url;
      this.readyState = FakeEventSource.OPEN;
      mockSources.push(this);
    }
    close() {
      this.readyState = FakeEventSource.CLOSED;
    }
  }
  let unauthorizedCount = 0;
  const ctx = vm.createContext({
    window: fakeWindow,
    document: fakeDoc,
    EventSource: FakeEventSource,
    performance,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async (url) => {
      if (url === '/api/unauth') {
        return { status: 401, ok: false, text: async () => JSON.stringify({ error: 'locked' }) };
      }
      if (url === '/api/nginx-502') {
        return {
          status: 502,
          ok: false,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html' : '') },
          text: async () => '<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center><hr><center>nginx/1.31.6</center></body></html><!-- padding -->',
        };
      }
      if (url === '/api/html-500') {
        return {
          status: 500,
          ok: false,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : '') },
          text: async () => '<!doctype html><html><body>Internal Error</body></html>',
        };
      }
      return { status: 200, ok: true, text: async () => JSON.stringify({ ok: true, url }) };
    },
  });
  for (const fp of sharedPaths) {
    new vm.Script(fs.readFileSync(fp, 'utf8'), { filename: path.basename(fp) }).runInContext(ctx);
  }
  const core = fakeWindow.AgyCore;
  assert.ok(core && core.fmt && core.meta && core.catalog && core.createApiClient && core.streams && core.normalize, 'AgyCore exports all shared namespaces');

  // Formatting & workspace normalization
  assert.equal(core.fmt.count(1500), '1.5k', 'fmt.count formats thousands');
  assert.equal(core.fmt.bytes(2048), '2.0 KB', 'fmt.bytes formats kilobytes');
  assert.equal(
    core.fmt.workspaceDisplayName('C:/Users/Dev/MyProj/', { 'c:\\users\\dev\\myproj': '我的项目' }),
    '我的项目',
    'workspaceDisplayName normalizes Windows path keys across slashes/case',
  );

  // Model catalog & starred sorting
  const models = [
    { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', maxContextSize: 1048576 },
    { id: 'custom:p_kimi:k3.1-pro', displayName: 'K3.1 Pro', custom: true, providerName: 'Kimi', maxContextSize: 1048576, supportEfforts: ['off', 'high'] },
  ];
  assert.equal(core.catalog.resolveModelMaxContext('gemini-4-hydrogen-high', models), 1048576, 'Google official model preserves native max context');
  assert.equal(core.catalog.resolveModelCompactLimit('gemini-4-hydrogen-high', models), Math.floor(1048576 * 0.85), 'Google official model default compact limit reserves 15% headroom');
  assert.equal(core.catalog.resolveModelCompactLimit('gemini-4-hydrogen-high', models, 0, 400000), 400000, 'shared catalog honors explicit autoCompactTokens without discount');
  assert.equal(core.catalog.resolveModelCompactLimit('custom:p_s:m300', models, 300000, 300000), 270000, 'shared catalog mirrors 24k-32k buffer for 300k model');
  assert.equal(core.catalog.resolveModelCompactLimit('custom:p_s:m200', models, 200000, 300000), 176000, 'shared catalog mirrors 24k buffer for 200k model');
  assert.equal(core.catalog.resolveModelMaxContext('custom:p_kimi:k3.1-pro', models), 1048576, 'Custom model keeps 1M context');
  const groups = core.catalog.buildModelGroups(models, ['custom:p_kimi:k3.1-pro']);
  assert.equal(groups[0].base, 'custom:p_kimi:k3.1-pro', 'Starred model group sorts first');
  const seqGroups = core.catalog.buildModelGroups(
    [{ id: 'm-a', name: 'A' }, { id: 'm-b', name: 'B' }, { id: 'm-c', name: 'C' }, { id: 'm-d', name: 'D' }],
    ['m-c', 'm-a'],
  );
  assert.equal(seqGroups.map((g) => g.base).join(','), 'm-c,m-a,m-b,m-d', 'Starred model groups follow starredModels sequence and unstarred keep catalog order');

  assert.deepEqual(parseCompactionLocalChunkText('Compacting conversation context…'), { kind: 'start' }, 'kernel compaction start local chunk recognized');
  assert.equal(parseCompactionLocalChunkText('Compacting conversation context with instruction: keep plan')?.kind, 'start', 'instructed compaction start recognized');
  assert.deepEqual(
    parseCompactionLocalChunkText('Compaction completed.\n- Messages compacted: 437\n- Tokens before: 524,583\n- Tokens after: 33,627'),
    { kind: 'completed', messagesCompacted: 437, before: 524583, after: 33627 },
    'kernel compaction completion local chunk parses exact token counts',
  );
  assert.equal(parseCompactionLocalChunkText('Compaction cancelled.')?.kind, 'cancelled', 'compaction cancelled chunk recognized');
  assert.equal(parseCompactionLocalChunkText('Compaction failed: out of memory')?.kind, 'failed', 'compaction failed chunk recognized');
  assert.equal(parseCompactionLocalChunkText('Compaction completed.\nHere is my explanation of compaction to the user.'), null, 'model prose starting with Compaction completed is not swallowed as local chunk');
  assert.equal(parseCompactionLocalChunkText('普通回复内容'), null, 'ordinary text returns null');
  const kernelCmpS = { _kernelCompactingAt: Date.now() };
  assert.equal(isSessionKernelCompacting(kernelCmpS), true, 'kernel compacting active timestamp reports true');
  assert.equal(isSessionCompactingState(kernelCmpS), true, 'kernel auto compaction participates in shared compacting state guard');
  assert.equal(isSessionKernelCompacting({ _kernelCompactingAt: Date.now() - 6 * 60 * 1000 }), false, 'stale kernel compaction timestamp expires');
  kernelCmpS._kernelCompactingAt = 0;
  assert.equal(isSessionCompactingState(kernelCmpS), false, 'clearing kernel compacting timestamp releases shared compacting state');

  // Quota provider filtering & normalization (legacy standalone Kimi accounts removed)
  const quotaPayload = {
    providers: [{ id: 'p1', name: 'Kimi', vendor: 'kimi', baseUrl: 'https://api.kimi.com/coding/v1/', quota: { quotaKind: 'kimi', connected: true, usages: { limit5h: { usedRatio: 0.25 } } } }],
  };
  const provs = core.normalize.getQuotaProvidersList(quotaPayload, {});
  assert.equal(
    provs.length,
    1,
    'Keeps configured Kimi custom provider in quota providers list',
  );
  assert.equal(
    core.normalize.getQuotaProvidersList(quotaPayload, { customProviders: [] }).length,
    0,
    'Immediately hides deleted custom provider present in stale quotaData when serverSettings.customProviders removed it',
  );

  const sessionAgg = core.normalize.computeSessionTurnStats([
    { ttftMs: 8000, tps: 200, decodeTokens: 2000, decodeMs: 10000, streamMs: 10000, outTokens: 2000 },
    { ttftMs: 10000, tps: null, tpsSkipped: 'has_untimed_tool_step', decodeMs: 0, decodeTokens: 0, streamMs: 5000, outTokens: 50000 },
    { ttftMs: 9000, tps: null, tpsSkipped: 'has_untimed_tool_step', decodeMs: 0, decodeTokens: 0, streamMs: 8000, outTokens: 60000 },
  ], null);
  assert.equal(sessionAgg.tps, 200, 'Session speed excludes turns explicitly skipped by backend tpsSkipped instead of falling back to outTokens/streamMs');
  assert.equal(sessionAgg.ttftAvgMs, 9000, 'Legacy session records without step sums fall back to per-turn ttftMs average');
  assert.equal(sessionAgg.speedTurns, 1, 'Session speed counts only measurable turns');
  assert.equal(sessionAgg.totalTurns, 3, 'Session turn count keeps all completed turns');

  const legacySpeedAgg = core.normalize.computeSessionTurnStats([
    { ttftMs: 500, tps: 100, outTokens: 500, streamMs: 5000 },
  ], { serverTtftLocked: true, ttftMs: 300 });
  assert.equal(legacySpeedAgg.tps, 100, 'Legacy records without decodeMs field still aggregate via tps-weighted span');
  assert.equal(legacySpeedAgg.totalTurns, 2, 'In-progress live turn increments total turn count');
  assert.equal(legacySpeedAgg.ttftAvgMs, 400, 'Legacy in-progress live turn without step sums joins TTFT after serverTtftLocked');
  const stepLevelAgg = core.normalize.computeSessionTurnStats([
    { ttftMs: 3000, ttftSteps: 3, ttftSumMs: 12000 },
    { ttftMs: 2000, ttftSteps: 2, ttftSumMs: 6000 },
  ], null);
  assert.equal(stepLevelAgg.ttftAvgMs, 3600, 'Session TTFT averages all model steps (ttftSumMs/ttftSteps), not just first step per turn');

  // 尾栏 done.meta.ttftMs 与底部实时统计 computeSessionTurnStats 均值同源一致
  const acpMetaEv = createAcpEvents({
    CFG: { historyTurns: 20 }, settings: {}, log: () => {}, noteBrowserToolActivity: () => {},
    resolveModelMaxContext: () => 200000, parseCustomModel: () => null,
  });
  const twoStepMeta = acpMetaEv.buildDshTurnMeta({
    _metricSteps: [
      { ttftMs: 1200, decodeMs: 2000, decodeMeasurable: true, outputTokens: null },
      { ttftMs: 3000, decodeMs: 2000, decodeMeasurable: true, outputTokens: null },
    ],
    _firstStepTtftMs: 1200, turnStartPerf: 0, turnStart: 0,
  }, { outputTokens: 1000 }, { turnOutputTokens: 1000 });
  const singleTurnBarStats = core.normalize.computeSessionTurnStats([twoStepMeta], null);
  assert.equal(twoStepMeta.ttftMs, 2100, 'turn meta ttftMs is mean (2100) not first step (1200)');
  assert.equal(singleTurnBarStats.ttftAvgMs, twoStepMeta.ttftMs, 'single-turn footer TTFT equals bottom bar session TTFT avg');
  assert.equal(singleTurnBarStats.tps, twoStepMeta.tps, 'single-turn footer tok/s equals bottom bar session tok/s');

  // quota/helpers.js 的 normalizeKimiUsages：Kimi 后端已不再输出 limit7d，前端仅按实际返回窗口渲染（无多余屏蔽分支）
  const quotaSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'islands', 'quota', 'helpers.js'), 'utf8');
  const kw = quotaSrc.match(/export function normalizeKimiUsages\(usages[^)]*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(kw, 'found normalizeKimiUsages wrapper in web/src/islands/quota/helpers.js');
  const wrappedKimiUsages = vm.runInNewContext(`(${kw[0].replace(/^export\s+/, '')})`, { window: { AgyCore: core } });
  const kimiOnlyUsages = { limit5h: { usedRatio: 0.2 }, monthTotal: { usedRatio: 0.3 } };
  const minimaxUsages = { limit5h: { usedRatio: 0.2 }, limit7d: { usedRatio: 0.5 }, monthTotal: { usedRatio: 0.3 } };
  assert.deepEqual(Array.from(wrappedKimiUsages(kimiOnlyUsages), (r) => r.key), ['limit5h', 'monthTotal'], 'Kimi payload without limit7d renders 5h and monthly only');
  assert.deepEqual(Array.from(wrappedKimiUsages(minimaxUsages), (r) => r.key), ['limit5h', 'limit7d', 'monthTotal'], 'MiniMax payload with limit7d renders 5h, weekly, and monthly');
  assert.equal(stepLevelAgg.ttftCount, 5, 'Session TTFT counts all measured model steps');
  const liveStepAgg1 = core.normalize.computeSessionTurnStats(
    [{ ttftMs: 2000, ttftSteps: 2, ttftSumMs: 6000 }],
    { ttftSteps: 2, ttftSumMs: 10000, ttftMs: 5000, serverTtftLocked: true },
  );
  const liveStepAgg2 = core.normalize.computeSessionTurnStats(
    [{ ttftMs: 2000, ttftSteps: 2, ttftSumMs: 6000 }],
    { ttftSteps: 3, ttftSumMs: 12000, ttftMs: 4000, serverTtftLocked: true, decodeMs: 2000, decodeTokens: 400 },
  );
  assert.equal(liveStepAgg1.ttftAvgMs, 4000, 'In-progress live turn contributes its completed steps average');
  assert.equal(liveStepAgg2.ttftAvgMs, 3600, 'Session TTFT recomputes in real time as each new step finishes');
  assert.equal(liveStepAgg2.tps, 200, 'In-progress live turn decodeTokens/decodeMs updates bottom bar tok/s in real time');
  assert.equal(core.normalize.computeSessionTurnStats([{ tpsSkipped: 'has_untimed_tool_step', tps: null, decodeMs: 0, streamMs: 100, outTokens: 999 }], null).tps, null, 'No speed fabricated when all turns are unmeasurable');
  const burstFilteredAgg = core.normalize.computeSessionTurnStats([
    { ttftMs: 3173, tps: 946.5, decodeMs: 66, streamMs: 66, decodeTokens: 62, outTokens: 63771 },
    { ttftMs: 3744, tps: 1088.6, decodeMs: 46, streamMs: 46, decodeTokens: 50, outTokens: 30529 },
    { ttftMs: 3335, tps: 245.0, decodeMs: 9261, streamMs: 9261, decodeTokens: 2269, outTokens: 4330 },
  ], null);
  assert.equal(burstFilteredAgg.speedTurns, 1, 'Historical sub-500ms burst turns (66ms/46ms) are excluded from bottom bar speed');
  assert.equal(Number(burstFilteredAgg.tps.toFixed(1)), 245.0, 'Bottom bar reports 245.0 tok/s instead of inflated 1000.0 tok/s');
  const kimiRows = core.normalize.kimiUsages(provs[0].quota.usages);
  assert.equal(kimiRows[0].availPct, 75, 'kimiUsages computes remaining pct');
  const textOnlyGroups = core.catalog.buildModelGroups([
    { id: 'custom:p_txt:plain-1', name: 'Plain 1', custom: true, protocol: 'openai', supportsImageIn: false },
    { id: 'custom:p_vis:vis-1', name: 'Vis 1', custom: true, protocol: 'openai', supportsImageIn: true },
  ], []);
  assert.ok(!core.catalog.modelCapabilities(textOnlyGroups[0]).includes('图片输入'), 'text-only custom model does not advertise 图片输入');
  assert.ok(core.catalog.modelCapabilities(textOnlyGroups[1]).includes('图片输入'), 'vision custom model advertises 图片输入');

  // API client 401 interception
  const apiClient = core.createApiClient({ onUnauthorized: () => { unauthorizedCount += 1; } });
  const okRes = await apiClient.request('/api/state');
  assert.equal(okRes.ok, true, 'apiClient returns JSON payload');
  await assert.rejects(() => apiClient.request('/api/unauth'), (err) => err.status === 401);
  assert.equal(unauthorizedCount, 1, 'apiClient invokes onUnauthorized on 401');
  await assert.rejects(
    () => apiClient.request('/api/nginx-502'),
    (err) => err.status === 502 && err.message.includes('服务正在重启或暂时不可达') && !err.message.includes('<html>'),
    'apiClient humanizes Nginx 502 HTML gateway errors instead of exposing raw HTML',
  );
  await assert.rejects(
    () => apiClient.request('/api/html-500'),
    (err) => err.status === 500 && err.message.includes('服务返回异常页面') && !err.message.includes('<!doctype'),
    'apiClient humanizes generic HTML error pages instead of exposing raw HTML',
  );

  // Streams bootId detection & reconnect tracking
  let bootChanges = 0;
  let listCount = 0;
  const sStream = core.streams.createSessionsStream({
    onBootIdChange: () => { bootChanges += 1; },
    onSessions: (list) => { listCount = list.length; },
  });
  const es1 = sStream.connect();
  es1.onmessage({ data: JSON.stringify({ t: 'sessions', bootId: 'boot-1', data: [{ id: 'a' }] }) });
  es1.onmessage({ data: JSON.stringify({ t: 'sessions', bootId: 'boot-2', data: [{ id: 'a' }, { id: 'b' }] }) });
  assert.equal(bootChanges, 1, 'sessionsStream detects bootId changes');
  assert.equal(listCount, 2, 'sessionsStream delivers normalized sessions list');
  sStream.close();
  assert.equal(es1.readyState, FakeEventSource.CLOSED, 'sessionsStream.close closes EventSource');

  // Thought translation resilience: fast retries exhaust during restart -> 30s slow retry continues and recovers automatically
  {
    const trCode = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'engine', 'thought-translate.js'), 'utf8');
    let clock = 0;
    let timerIdSeq = 1;
    let timers = [];
    const delaysSeen = [];
    const fakeSetTimeout = (fn, ms) => {
      const id = timerIdSeq++;
      timers.push({ id, at: clock + Number(ms || 0), fn });
      delaysSeen.push(Number(ms || 0));
      return id;
    };
    const fakeClearTimeout = (id) => { timers = timers.filter((t) => t.id !== id); };
    const drainTimers = async (limit = 200) => {
      let steps = 0;
      while (timers.length && steps < limit) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        clock = Math.max(clock, next.at);
        next.fn();
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        steps += 1;
      }
    };
    let failTr = true;
    const winListeners = {};
    const extraBoxes = [];
    const sandbox = {
      console,
      UI: { translateThinking: true, lang: 'zh-CN', translateTargetLang: 'auto' },
      S: { thought: null },
      window: { addEventListener: (ev, fn) => { winListeners[ev] = fn; } },
      document: { querySelectorAll: () => extraBoxes },
      setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
      requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
      performance: { now: () => clock },
      normalizeTranslateTargetLang: (v) => (String(v || '').trim() || 'zh-CN'),
      scrollBottom: () => {},
      api: async () => {
        if (failTr) throw new Error('HTTP 502 Bad Gateway');
        return { ok: true, translated: '这是中文翻译内容', targetLang: 'zh-CN' };
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(trCode, sandbox);
    vm.runInContext(`
      globalThis.__rec = {
        box: { isConnected: true },
        el: { textContent: '', classList: { add() {}, remove() {} } },
        raw: 'When all are chasing models, we choose to focus on people again and keep building tools for daily work.',
        streaming: false, isReplay: true, showOriginal: false,
        translatedPrefix: '', committedOffset: 0, trInFlight: false,
        pendingFlush: false, trTimer: null, trRetryCount: 0, trStatus: 'idle',
        translatedTargetLang: '',
      };
      enqueueThinkTranslate(globalThis.__rec, true);
    `, sandbox);
    await new Promise((r) => setImmediate(r));
    await drainTimers(6);
    assert.deepEqual(delaysSeen.slice(0, 6), [1000, 2000, 4000, 6000, 10000, 15000], 'first 6 thought translation retries follow fast backoff ladder');
    assert.equal(delaysSeen[6], 30000, '7th retry after fast ladder exhausts switches to 30s slow retry');
    await drainTimers(5);
    assert.ok(timers.length > 0 && delaysSeen.slice(6).every((d) => d === 30000), 'after fast ladder thought translation continues 30s slow retry instead of silently giving up');
    failTr = false;
    await drainTimers(30);
    const recState = vm.runInContext('({ status: __rec.trStatus, prefix: __rec.translatedPrefix, done: __rec.committedOffset >= __rec.raw.length, timersCleared: __rec.trTimer === null })', sandbox);
    assert.equal(recState.status, 'ready', 'thought translation recovers to ready once network/gateway returns');
    assert.ok(recState.done && recState.prefix.includes('中文翻译'), 'translated text committed and offset advanced after recovery');
    assert.equal(timers.length, 0, 'no further retry timers scheduled once fully translated');

    // online event immediately wakes exhausted-failed records without waiting 30s
    vm.runInContext(`
      globalThis.__failed = {
        box: { isConnected: true },
        el: { textContent: '', classList: { add() {}, remove() {} } },
        raw: 'Another failed English thought that should recover immediately on browser online event.',
        streaming: false, isReplay: true, showOriginal: false,
        translatedPrefix: '', committedOffset: 0, trInFlight: false,
        pendingFlush: false, trTimer: null, trRetryCount: 99, trStatus: 'failed',
        translatedTargetLang: '',
      };
      __failed.box._thinkRec = __failed;
    `, sandbox);
    extraBoxes.push({ _thinkRec: vm.runInContext('__failed', sandbox) });
    assert.equal(typeof winListeners.online, 'function', 'thought translator subscribes to browser online event');
    winListeners.online();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(vm.runInContext('__failed.trStatus', sandbox), 'ready', 'online event immediately recovers failed thought translation');
  }

  console.log('[smoke] shared frontend core checks passed');
}

export async function runPhase3BackendChecks() {
  const {
    ASK_USER_DEF,
    listMcpServerTools,
    toFunctionTool,
  } = await import('../../lib/tool-schemas.mjs');
  const fullMcp = listMcpServerTools({ noSubagents: false });
  const mcpNames = fullMcp.map((t) => t.name);
  assert.equal(new Set(mcpNames).size, mcpNames.length, 'MCP tool names are unique');
  assert.ok(
    mcpNames.includes('ask_user') && mcpNames.includes('notify_user')
    && !mcpNames.includes('mcp_tool_search') && !mcpNames.includes('mcp_tool_call')
    && !mcpNames.includes('video_clip') && !mcpNames.includes('update_steps'),
    'full MCP catalog includes core and notify_user tools without removed lazy MCP/video/steps tools',
  );
  assert.ok(fullMcp.every((t) => typeof t.inputSchema === 'object'), 'MCP tools expose inputSchema');

  const subMcp = listMcpServerTools({ noSubagents: true }).map((t) => t.name);
  assert.deepEqual(subMcp, ['ask_user', 'read_session'], 'subagent MCP list restricts to ask_user + read_session');
  assert.equal(toFunctionTool(ASK_USER_DEF).name, 'ask_user', 'toFunctionTool converts canonical schema');

  if (process.platform === 'win32') {
    const { spawnSync } = await import('node:child_process');
    const { resolvePwshExe, getPwshShimDir, prependPwshShimToEnv } = await import('../../lib/pwsh-shell.mjs');
    const resolvedPwsh = resolvePwshExe();
    assert.ok(!/[\\/]WindowsApps(?:[\\/]|$)/i.test(resolvedPwsh), 'resolvePwshExe never selects MSIX WindowsApps pwsh.exe (prevents agy sandbox hang)');

    // Verify AGY_PWSH_EXE override (valid non-WindowsApps exe path) is respected rather than pushing bare string
    const fakePwshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pwsh-env-'));
    const fakePwshExe = path.join(fakePwshDir, 'pwsh.exe');
    fs.writeFileSync(fakePwshExe, 'stub');
    const prevAgyPwshEnv = process.env.AGY_PWSH_EXE;
    try {
      process.env.AGY_PWSH_EXE = fakePwshExe;
      assert.equal(resolvePwshExe({ force: true }), fakePwshExe, 'resolvePwshExe honors valid non-WindowsApps AGY_PWSH_EXE');
    } finally {
      if (prevAgyPwshEnv === undefined) delete process.env.AGY_PWSH_EXE;
      else process.env.AGY_PWSH_EXE = prevAgyPwshEnv;
      resolvePwshExe({ force: true });
      fs.rmSync(fakePwshDir, { recursive: true, force: true });
    }

    const pwshStandalone = Boolean(resolvedPwsh);
    const shimDir = getPwshShimDir();
    if (pwshStandalone) {
      assert.ok(shimDir && fs.existsSync(path.join(shimDir, 'powershell.exe')), 'PowerShell->pwsh forwarder compiles to its dedicated directory');
      const cleanBasePath = String(process.env.Path || process.env.PATH || '').split(path.delimiter).filter((p) => p && p.toLowerCase() !== shimDir.toLowerCase()).join(path.delimiter);
      const shimEnv = prependPwshShimToEnv({ Path: cleanBasePath });
      assert.equal(Object.keys(shimEnv).length, 1, 'prependPwshShimToEnv does not duplicate Path key casing');
      assert.ok(shimEnv.Path.startsWith(shimDir + path.delimiter), 'prependPwshShimToEnv prepends shim dir to Path');
      const shimEnvTwice = prependPwshShimToEnv({ ...shimEnv });
      assert.equal(shimEnvTwice.Path, shimEnv.Path, 'prependPwshShimToEnv is idempotent when shim dir already in Path');
      const viaShim = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Write-Output ("SHIMVER=" + $PSVersionTable.PSVersion.Major + " PROC=" + (Get-Process -Id $PID).ProcessName)'], {
        env: { ...process.env, PATH: `${shimDir}${path.delimiter}${process.env.PATH || ''}` },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
      });
      assert.equal(viaShim.status, 0, `shim powershell.exe exits 0: ${viaShim.stderr}`);
      assert.ok(viaShim.stdout.includes('SHIMVER=7') && viaShim.stdout.includes('PROC=pwsh'), 'shim redirects powershell.exe to PowerShell 7 pwsh');
    } else {
      assert.equal(shimDir, '', 'getPwshShimDir returns empty string when only MSIX/no standalone pwsh is installed');
    }
  }

  const { detectProviderVendor } = await import('../../lib/quota-providers.mjs');
  const { createQuotaService } = await import('../../lib/quota.mjs');
  assert.equal(detectProviderVendor({ name: 'MiniMax M2', baseUrl: 'https://api.minimaxi.com/v1', models: ['MiniMax-M2.5'] }), 'minimax', 'detectProviderVendor detects minimax');
  assert.equal(detectProviderVendor({ name: 'Open Design', baseUrl: 'https://amr-link.open-design.ai/v1', models: ['deepseek-v4.1-flash-1214', 'minimax-m4'] }), 'opendesign', 'detectProviderVendor detects Open Design before model-based MiniMax heuristic');
  const { parseOpenDesignBillingSnapshot, resolveOpenDesignControlContext } = await import('../../lib/quota-opendesign.mjs');
  const odParsed = parseOpenDesignBillingSnapshot({
    workspaceId: 'ws_1',
    workspaceMemberId: 'mem_1',
    plan: { tier: 'go', interval: 'month', status: 'active', currentPeriodEnd: '2027-01-19T02:27:10.000Z' },
    billing: { billingState: 'active', planId: 'go' },
    wallet: { balanceUsd: '1.1000', expiresAt: '2026-12-22T02:20:27.352Z', updatedAt: '2026-12-19T02:27:37.639Z' },
    walletBreakdown: [
      { kind: 'signup_gift', amountUsd: '0.1000', expiresAt: '2026-12-22T02:20:27.352Z' },
      { kind: 'plan_grant', amountUsd: '1.0000', expiresAt: '2027-01-19T02:27:10.000Z' },
    ],
    designPlanWindows: [
      { kind: '5h', windowStart: '2026-12-19T02:27:10.000Z', resetsAt: '2026-12-19T07:27:10.000Z', remainingCredits: '36442', limitCredits: '50000' },
      { kind: '7d', windowStart: '2026-12-19T02:27:10.000Z', resetsAt: '2026-12-26T02:27:10.000Z', remainingCredits: '136442', limitCredits: '150000' },
    ],
    apiWallet: { enabled: true, balanceUsd: '0.0000', memberGrantBalanceUsd: '1.0000', keyFundingStatus: 'available' },
  }, { creditsPerUsd: 10000, membershipTier: 'go', billingInterval: 'monthly', todayConsumedUsd: '0.0000' }, {
    workspaceName: 'WS', role: 'owner', memberCount: 1, userEmail: 'u@example.com',
  });
  assert.equal(odParsed?.quotaKind, 'opendesign', 'OpenDesign snapshot maps to opendesign quota');
  assert.equal(odParsed?.plan?.label, 'Go', 'OpenDesign plan label normalized');
  assert.equal(odParsed?.windows?.length, 2, 'OpenDesign exposes 5h and 7d windows');
  assert.equal(odParsed?.windows?.[0]?.key, 'limit5h', 'OpenDesign 5h window sorted first');
  assert.equal(odParsed?.windows?.[0]?.remainingPct, 72.9, 'OpenDesign 5h remaining percentage computed');
  assert.equal(odParsed?.wallet?.balanceUsd, 1.1, 'OpenDesign wallet balance parsed');
  assert.equal(odParsed?.wallet?.breakdown?.[0]?.label, '注册赠金', 'OpenDesign wallet breakdown labels localized');
  assert.equal(odParsed?.apiWallet?.balanceUsd, 0, 'OpenDesign API wallet balance parsed');
  const odCtx = resolveOpenDesignControlContext({
    VELA_CONTROL_KEY: 'vela_test',
    VELA_API_URL: 'https://example.test/',
    AMR_HOME: path.join(os.tmpdir(), 'no-amr-config'),
  });
  assert.equal(odCtx.controlKey, 'vela_test', 'OpenDesign control context prefers env key');
  assert.equal(odCtx.apiUrl, 'https://example.test', 'OpenDesign control context trims API URL');
  const quotaSvc = createQuotaService({
    AGY_TOKEN_FILE: path.join(os.tmpdir(), 'missing-agy-tok.json'),
    DEFAULT_SETTINGS: { account: {} },
    defaultAgyExe: () => 'agy',
    detectAgyExeAvailable: () => false,
    detectGoogleAiEmail: () => '',
    formatAcpModels: (x) => x,
    log: () => {},
    normalizeGoogleAccounts: () => [],
    rawHttpOnce: async () => { throw new Error('unused'); },
    readAgyKeyringToken: async () => null,
    readAgyTokenFile: () => null,
    resolveModelMaxContext: () => 128000,
    saveSettings: () => {},
    settings: { account: {}, googleAccounts: [], cwd: ROOT_DIR },
  });
  assert.equal(quotaSvc.normalizeGooglePlanName('Google AI Ultra'), 'AI Ultra', 'quota facade exposes Google plan normalizer');
  const customQuotas = await quotaSvc.fetchCustomProvidersQuota([
    { id: 'p_x', name: 'CustomAI', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', models: [{ id: 'm1' }] },
  ]);
  assert.equal(customQuotas[0]?.quota?.quotaKind, 'ledger', 'custom unknown provider falls back to local token ledger quota');

  // OpenDesign without vela-cli console login: probe inference API key instead of falsely reporting "logged out"
  const { createOpenDesignQuotaFetcher } = await import('../../lib/quota-opendesign.mjs');
  const savedVelaEnv = { key: process.env.VELA_CONTROL_KEY, home: process.env.AMR_HOME };
  process.env.VELA_CONTROL_KEY = '';
  process.env.AMR_HOME = path.join(os.tmpdir(), 'agy-no-amr-home');
  try {
    const odOkFetcher = createOpenDesignQuotaFetcher({
      rawHttpJson: async (url) => {
        assert.ok(String(url).endsWith('/models'), 'OpenDesign inference probe hits /models');
        return { status: 200, data: { data: [{ id: 'deepseek-v4.1-flash-1214' }] } };
      },
    });
    const odOk = await odOkFetcher({ id: 'od1', name: 'Open Design', baseUrl: 'https://amr-link.open-design.ai/v1', apiKey: 'sk-valid-inference-key' });
    assert.equal(odOk.connected, true, 'valid OpenDesign inference key reports connected (not disconnected)');
    assert.equal(odOk.needsConsoleAuth, true, 'missing console login flagged as needsConsoleAuth rather than needsLogin');
    assert.equal(odOk.error, null, 'valid OpenDesign inference key carries no error');

    const odBadFetcher = createOpenDesignQuotaFetcher({
      rawHttpJson: async () => ({ status: 401, data: { error: 'invalid_api_key' } }),
    });
    const odBad = await odBadFetcher({ id: 'od2', name: 'Open Design', baseUrl: 'https://amr-link.open-design.ai/v1', apiKey: 'sk-expired-key' });
    assert.equal(odBad.connected, false, 'invalid OpenDesign inference key reports disconnected');
    assert.ok(/API Key 无效/.test(odBad.error || ''), 'invalid inference key error points to API Key rather than vela-cli login');

    // A vela_ control key pasted into the provider API key field is used as control-plane fallback
    const odVelaFetcher = createOpenDesignQuotaFetcher({
      rawHttpJson: async (url, opts) => {
        if (String(url).endsWith('/api/v1/workspaces')) {
          assert.equal(opts.headers.Authorization, 'Bearer vela_direct_key', 'vela_ apiKey fallback authenticates control plane');
          return { status: 200, data: { items: [{ workspaceId: 'ws_1', workspaceName: 'Main', isDefault: true }] } };
        }
        if (String(url).includes('/billing/snapshot')) {
          return { status: 200, data: { workspaceId: 'ws_1', plan: { tier: 'go' }, wallet: { balanceUsd: 2 }, designPlanWindows: [] } };
        }
        return { status: 404, data: null };
      },
    });
    const odVela = await odVelaFetcher({ id: 'od3', name: 'Open Design', apiKey: 'vela_direct_key' });
    assert.equal(odVela.connected, true, 'vela_ key pasted as provider apiKey connects to console quota');

    // Saved web-authorized control key + official /workspaces/current + /billing/preflight shape
    const odSavedCalls = [];
    const odSavedFetcher = createOpenDesignQuotaFetcher({
      getSavedAuth: () => ({ controlKey: 'vela_ctrl_saved_key', runtimeKey: 'sk-amr-saved', email: 'saved@example.com' }),
      rawHttpJson: async (url, opts) => {
        odSavedCalls.push(String(url));
        assert.equal(opts.headers.Authorization, 'Bearer vela_ctrl_saved_key', 'saved web-auth control key authenticates control plane');
        assert.equal(opts.useProxy, true, 'OpenDesign quota requests follow proxy setting instead of forcing direct');
        if (String(url).endsWith('/api/v1/workspaces/current')) {
          return { status: 200, data: { activeWorkspaceId: 'ws_saved', workspaceName: 'Saved WS', role: 'owner', personalMembershipTier: 'pro' } };
        }
        if (String(url).endsWith('/api/v1/workspaces/ws_saved/billing/snapshot')) {
          return { status: 404, data: null };
        }
        if (String(url).endsWith('/api/v1/workspaces/ws_saved/billing/preflight')) {
          return {
            status: 200,
            data: {
              balanceUsd: '3.2500',
              codingPlan: {
                eligible: true,
                windows: [
                  { durationSeconds: 18000, usedCredits: 12500, limitCredits: 50000, resetsAt: '2026-12-21T15:00:00.000Z' },
                  { durationSeconds: 604800, usedCredits: 150000, limitCredits: 300000, resetsAt: '2026-12-28T15:00:00.000Z' },
                ],
              },
            },
          };
        }
        if (String(url).endsWith('/api/v1/billing/summary')) {
          return { status: 200, data: { membershipTier: 'pro', billingInterval: 'month', subscriptionStatus: 'active' } };
        }
        return { status: 404, data: null };
      },
    });
    const odSaved = await odSavedFetcher({ id: 'od_saved', name: 'Open Design', apiKey: 'sk-amr-saved' });
    assert.equal(odSaved.connected, true, 'saved web-auth key connects without vela-cli config file');
    assert.equal(odSaved.plan.label, 'Go Pro', 'preflight + summary plan tier resolved');
    assert.equal(odSaved.windows.length, 2, 'preflight codingPlan windows normalized into 5h/7d windows');
    assert.equal(odSaved.windows[0].remainingPct, 75, 'preflight usedCredits converted to remaining percentage');
    assert.equal(odSaved.wallet.balanceUsd, 3.25, 'preflight balanceUsd mapped to wallet balance');
    assert.equal(odSaved.account.email, 'saved@example.com', 'saved auth email surfaced in account meta');
    assert.ok(!odSavedCalls.some((u) => u.endsWith('/api/v1/workspaces')), 'current workspace endpoint avoids legacy list round-trip');
    assert.equal(odSaved.workspace.name, 'Saved WS', 'current workspace endpoint surfaces workspace name without extra list call');
    assert.equal(odSaved.workspace.role, 'owner', 'current workspace endpoint surfaces member role');

    // Snapshot and summary must run in parallel (verify overlapping in-flight concurrency deterministically, no tight ms flake)
    let billingInFlight = 0;
    let maxBillingInFlight = 0;
    const odParallelFetcher = createOpenDesignQuotaFetcher({
      getSavedAuth: () => ({ controlKey: 'vela_ctrl_par_key', email: '' }),
      rawHttpJson: async (url) => {
        if (String(url).endsWith('/api/v1/workspaces/current')) {
          return { status: 200, data: { workspaceId: 'ws_par', personalMembershipTier: 'go' } };
        }
        if (String(url).includes('/billing/snapshot') || String(url).endsWith('/billing/summary')) {
          billingInFlight += 1;
          if (billingInFlight > maxBillingInFlight) maxBillingInFlight = billingInFlight;
          await new Promise((r) => setTimeout(r, 40));
          billingInFlight -= 1;
          if (String(url).includes('/billing/snapshot')) {
            return { status: 200, data: { wallet: { balanceUsd: '1' }, designPlanWindows: [] } };
          }
          return { status: 200, data: { membershipTier: 'go' } };
        }
        return { status: 404, data: null };
      },
    });
    const odPar = await odParallelFetcher({ id: 'od_par', name: 'Open Design' }, { timeoutMs: 3000 });
    assert.equal(odPar.connected, true, 'parallel billing requests succeed');
    assert.equal(maxBillingInFlight, 2, 'snapshot and summary execute concurrently (maxInFlight=2) instead of serially');

    // Open Design domains must respect user proxy setting instead of hardcoded DIRECT_DOMAINS bypass
    const {
      createProxyHttpClient,
      parseProxyUrl,
      parseWindowsRegProxyOutput,
      parseMacScutilProxyOutput,
      applyChildProxyEnv,
    } = await import('../../lib/proxy-http.mjs');
    const odProxyClient = createProxyHttpClient({
      settings: { proxy: 'http://127.0.0.1:7890', proxyScope: 'overseas-only' },
      saveSettings: () => {},
      log: () => {},
    });
    assert.equal(odProxyClient.shouldBypassProxy('amr-api.open-design.ai'), false, 'Open Design control plane no longer bypasses proxy');
    assert.equal(odProxyClient.shouldBypassProxy('amr-link.open-design.ai'), false, 'Open Design inference API no longer bypasses proxy');

    // Proxy URL / OS system proxy parsing & resolveEffectiveProxyUrl auto-detection (including Clash 7890 & TUN direct)
    assert.equal(parseProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890', 'normalizes bare host:port');
    assert.equal(parseProxyUrl('http=127.0.0.1:7890;https=127.0.0.1:7897;socks=127.0.0.1:7891'), 'http://127.0.0.1:7897', 'prefers https entry from Windows multi-scheme ProxyServer');
    assert.equal(parseWindowsRegProxyOutput('ProxyEnable    REG_DWORD    0x1\r\nProxyServer    REG_SZ    127.0.0.1:7890\r\n'), 'http://127.0.0.1:7890', 'parses enabled Windows system proxy');
    assert.equal(parseWindowsRegProxyOutput('ProxyEnable    REG_DWORD    0x0\r\nProxyServer    REG_SZ    127.0.0.1:7890\r\n'), '', 'ignores disabled Windows system proxy');
    assert.equal(parseMacScutilProxyOutput('<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n}\n'), 'http://127.0.0.1:7890', 'parses macOS scutil HTTP proxy');
    assert.equal(parseMacScutilProxyOutput('<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 1\n  HTTPSPort : 6152\n  HTTPSProxy : 127.0.0.1\n}\n'), 'http://127.0.0.1:6152', 'parses macOS scutil HTTPS proxy');

    const staleClient = createProxyHttpClient({
      settings: { proxy: 'http://127.0.0.1:7897', proxyScope: 'overseas-only' },
      saveSettings: () => {},
      log: () => {},
    });
    assert.equal(
      await staleClient.resolveEffectiveProxyUrl({
        forceRefresh: true,
        env: {},
        readSystemProxy: async () => 'http://127.0.0.1:10809',
        probePort: async (p) => p === 10809,
      }),
      'http://127.0.0.1:10809',
      'switches from unreachable 7897 to active OS system proxy 10809',
    );
    assert.equal(
      await staleClient.resolveEffectiveProxyUrl({
        forceRefresh: true,
        env: {},
        readSystemProxy: async () => '',
        probePort: async (p) => p === 7890,
      }),
      'http://127.0.0.1:7890',
      'switches from unreachable 7897 to active Clash default port 7890',
    );
    assert.equal(
      await staleClient.resolveEffectiveProxyUrl({
        forceRefresh: true,
        env: {},
        readSystemProxy: async () => '',
        probePort: async () => false,
      }),
      '',
      'returns direct (TUN-compatible empty string) instead of dead 7897 when no local proxy listens',
    );
    const remoteClient = createProxyHttpClient({
      settings: { proxy: 'http://192.168.1.9:7890', proxyScope: 'overseas-only' },
      saveSettings: () => {},
      log: () => {},
    });
    assert.equal(
      await remoteClient.resolveEffectiveProxyUrl({
        forceRefresh: true,
        env: {},
        readSystemProxy: async () => '',
        probePort: async () => false,
      }),
      'http://192.168.1.9:7890',
      'preserves explicit non-loopback remote proxy without local port probe',
    );
    const tunEnv = { HTTPS_PROXY: 'http://127.0.0.1:7897', HTTP_PROXY: 'http://127.0.0.1:7897', PATH: 'x' };
    applyChildProxyEnv(tunEnv, '', 'overseas-only', { includeAllProxy: true });
    assert.equal(tunEnv.HTTPS_PROXY, undefined, 'applyChildProxyEnv strips dead loopback HTTPS_PROXY in TUN/direct mode');
    assert.equal(tunEnv.HTTP_PROXY, undefined, 'applyChildProxyEnv strips dead loopback HTTP_PROXY in TUN/direct mode');
    const activeEnv = { PATH: 'x' };
    applyChildProxyEnv(activeEnv, 'http://127.0.0.1:7890', 'overseas-only', { includeAllProxy: true });
    assert.equal(activeEnv.HTTPS_PROXY, 'http://127.0.0.1:7890', 'applyChildProxyEnv injects active proxy');
    assert.equal(activeEnv.ALL_PROXY, 'http://127.0.0.1:7890', 'applyChildProxyEnv sets ALL_PROXY when requested');
    assert.ok(String(activeEnv.NO_PROXY || '').includes('api.kimi.com'), 'overseas-only NO_PROXY keeps domestic domains direct');

    // Fresh-install account defaults: neutral plan label & honest loggedOut when neither token file nor keyring has credentials
    const { DEFAULT_SETTINGS, createKeystoreSettings } = await import('../../lib/keystore-settings.mjs');
    assert.equal(DEFAULT_SETTINGS.proxy, process.env.AGY_PROXY ?? '', 'fresh install proxy defaults to empty unless AGY_PROXY is explicitly set');
    assert.equal(DEFAULT_SETTINGS.account.plan, 'Google AI', 'fresh install default plan is neutral Google AI');
    const freshDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimos-fresh-acct-'));
    try {
      const freshKs = createKeystoreSettings({
        ROOT_DIR: process.cwd(),
        DATA_DIR: freshDataDir,
        SETTINGS_FILE: path.join(freshDataDir, 'settings.json'),
        log: () => {},
        normalizeGooglePlanName: (p) => String(p || 'Google AI'),
        platform: 'linux',
        agyTokenFile: path.join(freshDataDir, 'missing-oauth.json'),
      });
      const syncedEmpty = await freshKs.syncAgyTokenStores();
      assert.equal(syncedEmpty, false, 'syncAgyTokenStores returns false when no local or keyring token exists');
      assert.equal(freshKs.publicSettings().account.loggedOut, true, 'fresh install with no credentials reports loggedOut=true so login UI is shown');
      fs.writeFileSync(path.join(freshDataDir, 'missing-oauth.json'), JSON.stringify({ token: { access_token: 'tok_live', expiry: '2099-01-01T00:00:00Z' } }), 'utf8');
      assert.equal(freshKs.publicSettings().account.loggedOut, false, 'once local token exists, publicSettings flips back to loggedOut=false');
    } finally {
      fs.rmSync(freshDataDir, { recursive: true, force: true });
    }

    // Device authorization start + poll lifecycle
    const { startOpenDesignDeviceAuthorization, pollOpenDesignDeviceAuthorization } = await import('../../lib/quota-opendesign.mjs');
    let devicePolls = 0;
    const odDeviceHttp = async (url, opts) => {
      if (String(url).endsWith('/api/v1/cli/device-authorizations') && opts.method === 'POST') {
        return {
          status: 201,
          data: {
            deviceId: 'dev_1',
            deviceSecret: 'secret_1',
            userCode: 'ABCD12',
            activationUrl: 'https://open-design.ai/cloud/cli/activate?deviceId=dev_1&userCode=ABCD12',
            pollIntervalSeconds: 2,
            expiresAt: '2026-12-21T13:00:00.000Z',
          },
        };
      }
      if (String(url).endsWith('/api/v1/cli/device-authorizations/dev_1/token') && opts.method === 'POST') {
        devicePolls += 1;
        if (devicePolls === 1) return { status: 200, data: { status: 'pending' } };
        return {
          status: 200,
          data: { controlKey: 'vela_ctrl_new', runtimeKey: 'sk-amr-new', user: { email: 'new@example.com', id: 'u_1' } },
        };
      }
      return { status: 404, data: null };
    };
    const odDevice = await startOpenDesignDeviceAuthorization(odDeviceHttp);
    assert.equal(odDevice.userCode, 'ABCD12', 'device authorization returns user confirmation code');
    assert.equal((await pollOpenDesignDeviceAuthorization(odDeviceHttp, odDevice)).status, 'pending', 'unapproved device poll stays pending');
    const odApproved = await pollOpenDesignDeviceAuthorization(odDeviceHttp, odDevice);
    assert.equal(odApproved.status, 'approved', 'approved device poll returns account keys');
    assert.equal(odApproved.controlKey, 'vela_ctrl_new', 'approved device poll yields vela_ctrl_ control key');

    // One hanging custom provider must not wipe out healthy custom providers in the same refresh
    const { createProviderQuotaHelpers } = await import('../../lib/quota-providers.mjs');
    const helpers = createProviderQuotaHelpers({
      log: () => {},
      rawHttpOnce: async (url) => {
        if (String(url).includes('amr-link.open-design.ai')) {
          return new Promise(() => {}); // hangs forever -> isolated per-provider timeout
        }
        const { PassThrough } = await import('node:stream');
        const stream = new PassThrough();
        stream.statusCode = 200;
        setImmediate(() => {
          stream.emit('data', JSON.stringify({ data: { total_credits: 10, total_usage: 2 } }));
          stream.emit('end');
        });
        return stream;
      },
    });
    const isolated = await helpers.fetchCustomProvidersQuota([
      { id: 'slow_od', name: 'Open Design', baseUrl: 'https://amr-link.open-design.ai/v1', apiKey: 'sk-hang' },
      { id: 'fast_or', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/v1', apiKey: 'sk-or-fast' },
    ], { force: true, timeoutMs: 1000, timeoutText: '查询超时' });
    assert.equal(isolated.length, 2, 'both custom providers return entries');
    assert.equal(isolated[0].vendor, 'opendesign', 'timed-out provider keeps its vendor tag');
    assert.equal(isolated[0].quota.error, '查询超时', 'hanging provider receives isolated timeout error');
    assert.equal(isolated[1].quota.connected, true, 'healthy provider still connects when sibling hangs');

    // Local proxy port unreachable (__proxyLocalErr) falls back to direct inside rawHttpJson
    const proxyDownCalls = [];
    const proxyFallbackHelpers = createProviderQuotaHelpers({
      log: () => {},
      settings: { proxy: 'http://127.0.0.1:9', proxyScope: 'overseas-only' },
      rawHttpOnce: async (url, opts) => {
        proxyDownCalls.push(Boolean(opts?.useProxy));
        if (opts?.useProxy) {
          const err = new Error('connect ECONNREFUSED 127.0.0.1:9');
          err.__proxyLocalErr = true;
          throw err;
        }
        const { PassThrough } = await import('node:stream');
        const stream = new PassThrough();
        stream.statusCode = 200;
        setImmediate(() => {
          stream.emit('data', JSON.stringify({ ok: true }));
          stream.emit('end');
        });
        return stream;
      },
    });
    const fbRes = await proxyFallbackHelpers.rawHttpJson('https://amr-api.open-design.ai/api/v1/test', { useProxy: true });
    assert.equal(fbRes.status, 200, 'quota rawHttpJson falls back to direct when local proxy is unreachable');
    assert.deepEqual(proxyDownCalls, [true, false], 'tries proxy first then direct fallback on __proxyLocalErr');

    // Kimi Coding 已取消周限：即使响应残留顶层 usage、limit_7d 或 7 天 limits[] 窗口，也不得产出 limit7d
    const { PassThrough: QuotaPassThrough } = await import('node:stream');
    const makeJsonStream = (payload) => {
      const stream = new QuotaPassThrough();
      stream.statusCode = 200;
      setImmediate(() => {
        stream.emit('data', JSON.stringify(payload));
        stream.emit('end');
      });
      return stream;
    };
    const kimiNoWeeklyHelpers = createProviderQuotaHelpers({
      log: () => {},
      rawHttpOnce: async (url) => {
        if (String(url).includes('127.0.0.1:58627')) {
          return makeJsonStream({
            data: { quota: { usages: { limit5h: { usedRatio: 0.034 }, limit7d: { usedRatio: 0.5 }, monthTotal: { usedRatio: 0.0131 }, monthCode: { usedRatio: 0.013 } } } },
          });
        }
        return makeJsonStream({
          usage: { limit: '100', remaining: '100', resetTime: '2026-12-28T13:27:42Z' },
          limits: [
            { window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', used: '3', remaining: '97', resetTime: '2026-12-24T06:27:42Z' } },
            { window: { duration: 7, timeUnit: 'TIME_UNIT_DAY' }, detail: { limit: '100', used: '10', remaining: '90' } },
          ],
          usages: {
            limit_5h: { used_ratio: 0.034, reset_time: '2026-12-24T06:27:42Z' },
            limit_7d: { used_ratio: 0.1, reset_time: '2026-12-28T13:27:42Z' },
            limit_month_total: { used_ratio: 0.0131, reset_time: '2027-01-21T13:27:54Z' },
            limit_month_code: { used_ratio: 0.0131, reset_time: '2027-01-21T13:27:54Z' },
          },
        });
      },
    });
    const kimiRemoteQuota = await kimiNoWeeklyHelpers.fetchKimiCodeQuota({ id: 'k-test', label: 'Kimi', region: 'cn', apiKey: 'sk-kimi-test' });
    assert.equal(kimiRemoteQuota.connected, true, 'Kimi remote quota connects with live-shaped payload');
    assert.equal(kimiRemoteQuota.usages.limit7d, undefined, 'Kimi remote quota never exposes weekly limit7d');
    assert.ok(kimiRemoteQuota.usages.limit5h && kimiRemoteQuota.usages.monthTotal && kimiRemoteQuota.usages.monthCode, 'Kimi remote quota keeps 5h, monthTotal and monthCode');
    const kimiLocalQuota = await kimiNoWeeklyHelpers.fetchKimiCodeQuota({ id: 'k-local', label: 'Kimi Local', region: 'local', apiKey: 'tok' });
    assert.equal(kimiLocalQuota.connected, true, 'Kimi local quota connects');
    assert.equal(kimiLocalQuota.usages.limit7d, undefined, 'Kimi local quota also omits weekly limit7d');
  } finally {
    if (savedVelaEnv.key === undefined) delete process.env.VELA_CONTROL_KEY; else process.env.VELA_CONTROL_KEY = savedVelaEnv.key;
    if (savedVelaEnv.home === undefined) delete process.env.AMR_HOME; else process.env.AMR_HOME = savedVelaEnv.home;
  }

  const { computeStreamIdleTimeoutMs } = await import('../../lib/acp-runtime.mjs');
  assert.equal(computeStreamIdleTimeoutMs(0, { ctxUsed: 300000 }), 0, 'disabled stream idle timeout stays 0');
  assert.equal(computeStreamIdleTimeoutMs(5000, { ctxUsed: 300000 }), 5000, 'small explicit test timeout is preserved');
  assert.equal(computeStreamIdleTimeoutMs(90000, { ctxUsed: 40000 }), 120000, 'normal turn uses 120s idle window');
  assert.equal(computeStreamIdleTimeoutMs(90000, { ctxUsed: 380000 }), 180000, 'high-context turn expands idle window to 180s');
  assert.equal(computeStreamIdleTimeoutMs(90000, { hasStepStream: true }), 180000, 'post-thought buffered ACP tool step expands idle window to 180s');

  // Default lazy chrome-devtools MCP migration & multi-session internal routing without --session variance
  const { createKeystoreSettings } = await import('../../lib/keystore-settings.mjs');
  const { createSessionStore } = await import('../../lib/session-store.mjs');
  const mcpTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-unit-'));
  try {
    const tmpSettingsFile = path.join(mcpTmp, 'settings.json');
    fs.writeFileSync(tmpSettingsFile, JSON.stringify({
      mcpServers: [
        { id: 'mcp_chrome_devtools', name: 'chrome-devtools', command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'], enabled: true },
        { id: 'mcp_custom', name: 'custom-srv', command: 'node', lazy: false, enabled: true },
      ],
    }));
    const ks = createKeystoreSettings({
      ROOT_DIR,
      DATA_DIR: mcpTmp,
      SETTINGS_FILE: tmpSettingsFile,
      log: () => {},
      isDeepSeekReasoningModel: () => false,
      getOpenUpstreamStream: () => null,
      normalizeGooglePlanName: (x) => x,
    });
    const loaded = ks.settings;
    const pub = ks.publicSettings();
    const cdSrv = loaded.mcpServers.find((m) => m.id === 'mcp_chrome_devtools');
    const customSrv = loaded.mcpServers.find((m) => m.id === 'mcp_custom');
    assert.equal(cdSrv?.name, 'chrome-devtools', 'chrome-devtools MCP loads without lazy forced rewrite');
    assert.equal(pub.mcpServers.find((m) => m.id === 'mcp_chrome_devtools')?.enabled, true, 'publicSettings preserves chrome-devtools enabled state');
    assert.equal(customSrv?.name, 'custom-srv', 'custom MCP server entry is preserved');

    const sessDir = path.join(mcpTmp, 'sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    const store = createSessionStore(makeSessionStoreDeps(mcpTmp, {
      BOOT_ID: 'boot-u', SESSIONS_DIR: sessDir, CFG: { port: 7799 },
      settings: { cwd: ROOT_DIR, workspaces: [ROOT_DIR] }, resolveModelMaxContext: () => 128000,
    }));
    const sharedCwd = ROOT_DIR;
    const sharedProc = { pid: 44556 };
    store.panelSessions.set('s1', {
      id: 's1', cwd: sharedCwd, busy: true, model: 'gemini-4-hydrogen', updatedAt: 100,
      agent: { proc: sharedProc },
      _activeMcpCalls: new Map([['t1', { title: 'Run mcp_agy-ask_notify_user', rawInputText: '{"title":"alpha"}', ts: 100 }]]),
    });
    store.panelSessions.set('s2', {
      id: 's2', cwd: sharedCwd, busy: true, model: 'gemini-4-hydrogen', updatedAt: 200,
      agent: { proc: sharedProc },
      _activeMcpCalls: new Map([['t2', { title: 'Run mcp_agy-ask_notify_user', rawInputText: '{"title":"beta","message":"matched body"}', ts: 200 }]]),
    });
    assert.equal(store.resolveInternalSession({ session: 's1' })?.id, 's1', 'explicit session ref wins');
    assert.equal(
      store.resolveInternalSession({ ppid: 44556, cwd: sharedCwd, title: 'beta', message: 'matched body' })?.id,
      's2',
      'concurrent same-cwd ACP sessions disambiguate via active MCP call payload',
    );
    store.panelSessions.get('s2').busy = false;
    assert.equal(
      store.resolveInternalSession({ ppid: 44556, cwd: sharedCwd })?.id,
      's1',
      'single busy ACP session resolves unambiguously by ppid + cwd',
    );

    // Context inspection accounting: rawOutput / diffs / pre-trim chars / thought / Step-1 baseline split
    const longRead = 'x'.repeat(26000); // > 16KB storage trim threshold -> 约 6,500 tokens
    const ctxSess = {
      id: 'ctx-acc-1',
      cwd: sharedCwd,
      model: 'gemini-4-neon',
      // 合成的「内核上报」总量：按统一 token 口径（ASCII 约 4 字符/token）重算，与下方内容保持一致
      lastCtxUsed: 42000,
      _eventsLoaded: true,
      events: [
        { t: 'user', text: 'Inspect files', images: [{ mimeType: 'image/png', data: 'abc' }] },
        { t: 'thought', text: 't'.repeat(2600) }, // 约 650 tokens
        { t: 'usage', raw: { used: 28000, size: 512000 } }, // Step-1 baseline before tool results
        { t: 'tool', id: 'tool-1', title: 'Read huge file', rawInput: '{"path":"a.html"}', rawOutput: longRead, diffs: [{ path: 'a.js', oldText: 'a'.repeat(2600), newText: 'b'.repeat(2600) }] },
      ],
    };
    const { compactToolEventInPlace } = await import('../../lib/session-store.mjs');
    assert.equal(compactToolEventInPlace(ctxSess.events[3]), true, 'compacts oversized tool output & diff in place');
    assert.equal(ctxSess.events[3].rawOutputChars, 26000, 'preserves pre-trim rawOutputChars');
    assert.ok(ctxSess.events[3].diffsChars >= 5200, 'preserves pre-compact diffsChars');
    const notesCalls = [];
    const skillsCalls = [];
    const ctxBreakdown = store.inspectSessionContext(ctxSess, {
      buildUserNotes: (includeNative, opts) => {
        notesCalls.push({ includeNative, harness: opts?.harness });
        return 'r'.repeat(2600); // 约 650 tokens
      },
      buildEnabledSkillsNote: (_cwd, opts) => {
        skillsCalls.push(opts);
        return 's'.repeat(2600); // 约 650 tokens
      },
    });
    assert.equal(notesCalls[0].includeNative, true, 'official model passes boolean includeNative=true');
    assert.equal(notesCalls[0].harness, 'agy', 'official model resolves active harness=agy');
    assert.equal(skillsCalls[0].excludeNativeCli, true, 'official model passes excludeNativeCli=true');
    assert.equal(skillsCalls[0].harness, 'agy', 'official model keeps active harness=agy for skills filter');

    // Compaction count & transparent kernel self-compaction marker invariants
    assert.deepEqual(computeCompactionStats([]), { count: 0, auto: 0, manual: 0, last: null }, 'empty compaction stats report zero');
    assert.deepEqual(
      computeCompactionStats([{ source: 'auto', method: 'native', ts: 10 }, { source: 'manual', method: 'llm', modelUsed: 'm-sum', ts: 20 }]),
      {
        count: 2, auto: 1, manual: 1,
        last: { ts: 20, source: 'manual', method: 'llm', modelUsed: 'm-sum', nativeHarness: '', beforeUsed: 0, afterUsed: 0 },
      },
      'computeCompactionStats splits auto/manual and exposes latest compaction metadata',
    );
    const compSess = {
      id: 'comp-stats-1', cwd: sharedCwd, model: 'gemini-4-neon', lastCtxUsed: 60000, _eventsLoaded: true,
      userLog: [{ text: '第1轮问题' }, { text: '第2轮问题' }, { text: '第3轮问题' }, { text: '第4轮问题' }],
      events: [0, 1, 2, 3].flatMap((i) => ([
        { t: 'user', text: `第${i + 1}轮问题` },
        { t: 'done', text: `第${i + 1}轮回答`, stopReason: 'end_turn' },
      ])),
      compactions: [{ id: 'c1', source: 'auto', method: 'llm', modelUsed: 'm1', summary: '早期摘要A', beforeTurnIndex: 1, compactedTurns: 1, keptTurns: 3, ts: 1000, beforeUsed: 80000, afterUsed: 25000 }],
    };
    const ctxBeforeKernelCmp = store.inspectSessionContext(compSess, { buildUserNotes: () => '', buildEnabledSkillsNote: () => '' });
    assert.equal(ctxBeforeKernelCmp.compactionCount, 1, 'context endpoint exposes initial compactionCount');
    assert.equal(ctxBeforeKernelCmp.compactionStats?.count, 1, 'context endpoint exposes compactionStats.count');
    const kernelMarker = appendKernelCompactionRecord(compSess, { beforeUsed: 95000, afterUsed: 30000 });
    const ctxAfterKernelCmp = store.inspectSessionContext(compSess, { buildUserNotes: () => '', buildEnabledSkillsNote: () => '' });
    assert.equal(kernelMarker?.method, 'kernel', 'kernel self-compaction marker tagged method=kernel');
    assert.equal(kernelMarker?.undoable, false, 'kernel self-compaction is non-undoable by gateway');
    assert.equal(ctxAfterKernelCmp.compactionCount, 2, 'kernel self-compaction increments net compactionCount');
    assert.equal(ctxAfterKernelCmp.compactionStats?.auto, 2, 'kernel self-compaction counted as auto in compactionStats');
    assert.equal(ctxAfterKernelCmp.activeTurns, ctxBeforeKernelCmp.activeTurns, 'kernel marker preserves active un-compacted turn window');
    assert.equal(
      resolveCompactionStartTurnIndex([], kernelMarker),
      resolveCompactionStartTurnIndex([], compSess.compactions[0]),
      'kernel marker inherits exact compaction start turn index',
    );
    const sumForComp = store.summary(compSess);
    assert.equal(sumForComp.compactionCount, 2, 'session summary carries compactionCount for detail/revert/list');
    assert.equal(sumForComp.compactionStats?.count, 2, 'session summary carries compactionStats for bar tooltip');
    const customCtxSess = {
      ...ctxSess,
      model: 'custom:demo:m1',
      events: [
        { t: 'user', text: 'Inspect text attachment', files: [{ name: 'notes.md', savedPath: '/tmp/notes.md', content: 'x'.repeat(2600) }] },
      ],
      lastCtxUsed: 0,
    };
    const customBreakdown = store.inspectSessionContext(customCtxSess, {
      buildUserNotes: (includeNative, opts) => {
        notesCalls.push({ includeNative, harness: opts?.harness });
        return '';
      },
      buildEnabledSkillsNote: (_cwd, opts) => {
        skillsCalls.push(opts);
        return '';
      },
    });
    assert.equal(notesCalls[1].includeNative, true, 'custom model over Kimi ACP passes includeNative=true');
    assert.equal(notesCalls[1].harness, 'kimi', 'custom model resolves active harness=kimi');
    assert.equal(skillsCalls[1].excludeNativeCli, true, 'custom model passes excludeNativeCli=true for kimi native skills');
    assert.equal(skillsCalls[1].harness, 'kimi', 'custom model passes harness=kimi for skills filter');
    const customById = Object.fromEntries(customBreakdown.items.map((it) => [it.id, it]));
    // 2600 个 ASCII 字符按统一口径约 4 字符/token ≈ 650；未计入附件内容时只有约 20
    assert.ok(customById.attachments.tokens >= 600, `inline text attachment content is counted (got ${customById.attachments.tokens})`);
    const byId = Object.fromEntries(ctxBreakdown.items.map((it) => [it.id, it]));
    // 统一口径下 ASCII 约 4 字符/token：完整计入 26000 输出 + 5200 差异字符时 ≥ 8000；只计裁剪后可见文本时约 5700
    assert.ok(byId.tools.tokens >= 8000, `tools counts full rawOutputChars + diffsChars (got ${byId.tools.tokens})`);
    assert.equal(byId.tools.label, '工具读写结果', 'tools context bucket uses plain-Chinese label');
    assert.equal(byId.overhead.label, '系统固定底座', 'overhead context bucket uses plain-Chinese label');
    assert.ok(byId.messages.tokens >= 600, `messages counts thought tokens (got ${byId.messages.tokens})`);
    assert.ok(byId.overhead.tokens > 20000 && byId.overhead.tokens < 26000, `overhead stays at Step-1 kernel baseline (got ${byId.overhead.tokens})`);
    assert.ok(!byId.unattributed || byId.unattributed.tokens < 5000, 'minimal unattributed gap once tool outputs & thought are accounted');

    // Regression: uncompacted live session with >96k chars of tool outputs must NOT be pre-pruned into unattributed
    const heavyLiveTools = Array.from({ length: 12 }, (_, idx) => ({
      t: 'tool',
      id: `heavy-${idx}`,
      status: 'completed',
      title: `Read file ${idx}`,
      rawOutput: 'a'.repeat(12000),
      rawOutputChars: 12000,
    }));
    const heavySess = {
      id: 'heavy-live-sess',
      sid: '',
      cwd: mcpTmp,
      model: 'gemini-3-pro',
      events: [
        { t: 'user', text: 'Inspect big repo' },
        { t: 'usage', raw: { used: 15000, size: 1000000 } },
        ...heavyLiveTools,
        { t: 'usage', raw: { used: 52000, size: 1000000 } },
      ],
      compactions: [],
      lastCtxUsed: 52000,
    };
    const heavyBreakdown = store.inspectSessionContext(heavySess, {
      buildUserNotes: () => '',
      buildEnabledSkillsNote: () => '',
    });
    const heavyById = Object.fromEntries(heavyBreakdown.items.map((it) => [it.id, it]));
    assert.equal(heavyBreakdown.ledgerSource, 'gateway', 'synthetic session without CLI file falls back to gateway breakdown');
    assert.ok(heavyById.tools.tokens >= 32000, `uncompacted heavy tool outputs stay attributed to tools (got ${heavyById.tools.tokens})`);
    assert.ok(!heavyById.unattributed || heavyById.unattributed.tokens < 8000, `uncompacted heavy tools do not spill into unattributed (got ${heavyById.unattributed?.tokens || 0})`);

    // CLI real context ledger tests (Antigravity transcript_full.jsonl + Kimi wire.jsonl + incremental cache)
    const { clearCliContextLedgerCache } = await import('../../lib/cli-context-ledger.mjs');
    clearCliContextLedgerCache();

    // 1) Antigravity CLI transcript_full.jsonl with CHECKPOINT & incremental append
    const fakeAgyDir = path.join(mcpTmp, 'fake-agy');
    const agySid = '11111111-2222-3333-4444-555555555555';
    const agyLogPath = path.join(fakeAgyDir, 'brain', agySid, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(agyLogPath), { recursive: true });
    const agyInitialRows = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 12000, cache_read_tokens: 0, output_tokens: 1500, content: 'Done', thinking: 'short', tool_calls: [{ name: 'read_file', args: { Path: 'a.js' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', content: 'x'.repeat(20000) },
      { step_index: 3, source: 'SYSTEM', type: 'CHECKPOINT', input_tokens: 95000, output_tokens: 2000, content: '# Summary\n' + 's'.repeat(8000) },
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nContinue\n</USER_REQUEST>', media: [{ mime_type: 'image/png', uri: 'img1.png' }] },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 18500, cache_read_tokens: 0, output_tokens: 4200, content: 'Checking', thinking: 'brief', tool_calls: [{ name: 'read_file', args: { Path: 'b.js' } }] },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', content: 'y'.repeat(16000) },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 2000, cache_read_tokens: 26700, output_tokens: 1300, content: 'All set', thinking: 'done' },
    ];
    fs.writeFileSync(agyLogPath, agyInitialRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const agyLedgerSess = {
      id: 'agy-ledger-sess',
      sid: agySid,
      cwd: mcpTmp,
      model: 'gemini-3-pro',
      harness: 'agy',
      events: [],
      compactions: [],
      lastCtxUsed: 0,
    };
    const agyRes1 = store.inspectSessionContext(agyLedgerSess, {
      buildUserNotes: () => 'rule-text',
      buildEnabledSkillsNote: () => 'skill-text',
      agyDataDir: fakeAgyDir,
    });
    const agyById1 = Object.fromEntries(agyRes1.items.map((it) => [it.id, it]));
    assert.equal(agyRes1.ledgerSource, 'agy-transcript', 'Antigravity session uses transcript_full.jsonl ledger');
    assert.equal(agyRes1.reportedUsed, 30000, 'Antigravity ledger reports exact latest step total (2000+26700+1300)');
    assert.equal(agyRes1.activeTurns, 1, 'Antigravity ledger counts turns strictly after CHECKPOINT');
    assert.ok(agyById1.compaction.tokens >= 2000, `Antigravity CHECKPOINT summary is counted (got ${agyById1.compaction.tokens})`);
    assert.ok(agyById1.tools.tokens >= 5000, `Antigravity post-checkpoint tool output delta is counted (got ${agyById1.tools.tokens})`);
    assert.ok(agyById1.messages.tokens >= 4000, `Antigravity real output thinking tokens are counted (got ${agyById1.messages.tokens})`);
    assert.equal(agyById1.unattributed?.tokens || 0, 0, 'Antigravity step-delta attribution eliminates phantom unattributed gap');

    // Incremental append on Antigravity transcript_full.jsonl
    const agyAppendRows = [
      { step_index: 8, source: 'MODEL', type: 'GENERIC', content: 'z'.repeat(12000) },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 30000, output_tokens: 500, content: 'Updated' },
    ];
    fs.appendFileSync(agyLogPath, agyAppendRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const agyRes2 = store.inspectSessionContext(agyLedgerSess, {
      buildUserNotes: () => 'rule-text',
      buildEnabledSkillsNote: () => 'skill-text',
      agyDataDir: fakeAgyDir,
    });
    assert.equal(agyRes2.reportedUsed, 35500, 'Antigravity incremental append updates exact reportedUsed (5000+30000+500)');
    const agyById2 = Object.fromEntries(agyRes2.items.map((it) => [it.id, it]));
    assert.ok(agyById2.tools.tokens > agyById1.tools.tokens + 4000, 'Antigravity incremental tool delta attributes directly to tools');

    // 1b) Regression: forked/mid-history Antigravity transcript (Step 0 starts at 323k) must NOT poison kernel baseline or wipe post-compaction summary
    const agyForkSid = '22222222-3333-4444-5555-666666666666';
    const agyForkLogPath = path.join(fakeAgyDir, 'brain', agyForkSid, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(agyForkLogPath), { recursive: true });
    const agyForkInitialRows = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nContinue long forked work\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 323050, cache_read_tokens: 0, output_tokens: 2100, content: 'Working...' },
      { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', input_tokens: 422025, output_tokens: 1800, content: '# Summary\n' + 's'.repeat(40000) },
    ];
    fs.writeFileSync(agyForkLogPath, agyForkInitialRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const agyForkSess = {
      id: 'agy-fork-ledger-sess',
      sid: agyForkSid,
      cwd: mcpTmp,
      model: 'gemini-3-pro',
      harness: 'agy',
      events: [],
      compactions: [],
      lastCtxUsed: 0,
    };
    const agyForkPreStep = store.inspectSessionContext(agyForkSess, {
      buildUserNotes: () => 'r'.repeat(4000),
      buildEnabledSkillsNote: () => 's'.repeat(2000),
      agyDataDir: fakeAgyDir,
    });
    assert.ok(agyForkPreStep.reportedUsed >= 25000 && agyForkPreStep.reportedUsed <= 60000, `forked post-compaction estimate stays realistic ~35k instead of 335k (got ${agyForkPreStep.reportedUsed})`);
    // First real step after CHECKPOINT reports real ~35k input: kernel baseline must self-calibrate and preserve compaction summary + rules/skills
    fs.appendFileSync(agyForkLogPath, [
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nNext step\n</USER_REQUEST>' },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 34689, cache_read_tokens: 0, output_tokens: 322, content: 'Ready' },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const agyForkPostStep = store.inspectSessionContext(agyForkSess, {
      buildUserNotes: () => 'r'.repeat(4000),
      buildEnabledSkillsNote: () => 's'.repeat(2000),
      agyDataDir: fakeAgyDir,
    });
    const agyForkById = Object.fromEntries(agyForkPostStep.items.map((it) => [it.id, it]));
    assert.equal(agyForkPostStep.reportedUsed, 35011, 'forked post-checkpoint step reports exact 34689+322');
    assert.ok(agyForkById.compaction && agyForkById.compaction.tokens >= 8000, `forked post-checkpoint keeps compaction summary instead of wiping to 0 (got ${agyForkById.compaction?.tokens || 0})`);
    assert.ok(agyForkById.overhead && agyForkById.overhead.tokens <= 26000, `forked post-checkpoint self-calibrates kernel baseline instead of swallowing 99% (got ${agyForkById.overhead?.tokens || 0})`);
    assert.ok(agyForkById.rules && agyForkById.rules.tokens >= 700, `forked post-checkpoint does not crush rules bucket (got ${agyForkById.rules?.tokens || 0})`);

    // 2) Kimi Code CLI wire.jsonl with head metadata, fake marker in tool output, compaction tokensAfter, & incremental append
    const fakeKimiDataDir = path.join(mcpTmp, 'fake-kimi-data');
    const kimiSid = 'session_kimi_ledger_test_001';
    const kimiSessDir = path.join(fakeKimiDataDir, 'kimi-home', 'sessions', 'wd_demo', kimiSid);
    const kimiWirePath = path.join(kimiSessDir, 'agents', 'main', 'wire.jsonl');
    fs.mkdirSync(path.dirname(kimiWirePath), { recursive: true });
    const kimiHeadAndComp = [
      { type: 'profile.bind', agentId: 'main', systemPrompt: 'P'.repeat(12000) },
      { type: 'llm.tools_snapshot', agentId: 'main', tools: [{ name: 'Bash', description: 'D'.repeat(24000) }] },
      { type: 'context.append_loop_event', agentId: 'main', event: { type: 'tool.result', result: { output: 'old log ' + 'o'.repeat(4000) } } },
      { type: 'context.apply_compaction', agentId: 'main', contextSummary: 'Compacted summary ' + 'c'.repeat(8000), tokensBefore: 240000, tokensAfter: 25000, keptUserMessageCount: 4 },
      // Quoted marker inside a tool result MUST NOT fool backward compaction scanner
      { type: 'context.append_message', agentId: 'main', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>Date updated</system-reminder>' }] } },
    ];
    fs.writeFileSync(kimiWirePath, kimiHeadAndComp.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const kimiLedgerSess = {
      id: 'kimi-ledger-sess',
      sid: kimiSid,
      cwd: mcpTmp,
      model: 'custom:demo:m1',
      harness: 'kimi',
      events: [],
      compactions: [],
      lastCtxUsed: 0,
    };
    const kimiRes1 = store.inspectSessionContext(kimiLedgerSess, {
      buildUserNotes: () => '',
      buildEnabledSkillsNote: () => '',
      dataDir: fakeKimiDataDir,
    });
    const kimiById1 = Object.fromEntries(kimiRes1.items.map((it) => [it.id, it]));
    assert.equal(kimiRes1.ledgerSource, 'kimi-wire', 'Kimi session uses wire.jsonl ledger');
    assert.equal(kimiRes1.reportedUsed, 25000, 'Kimi post-compaction immediately reports exact tokensAfter');
    assert.equal(kimiRes1.activeTurns, 0, 'Kimi <system-reminder> does not count as user turn');
    assert.ok(kimiById1.overhead.tokens >= 8500, `Kimi kernel+tools reflects profile.bind + llm.tools_snapshot (got ${kimiById1.overhead.tokens})`);
    assert.ok(kimiById1.compaction.tokens >= 14000, `Kimi compaction captures summary + kept messages right after compact (got ${kimiById1.compaction.tokens})`);

    // Incremental append on Kimi wire.jsonl including a fake quoted compaction marker inside tool output
    const kimiAppendRows = [
      { type: 'context.append_message', agentId: 'main', message: { role: 'user', content: [{ type: 'text', text: 'Check wire format' }] } },
      { type: 'context.append_loop_event', agentId: 'main', event: { type: 'tool.call', name: 'Read', args: { path: 'x.mjs' } } },
      { type: 'context.append_loop_event', agentId: 'main', event: { type: 'tool.result', result: { output: 'quoted {"type":"context.apply_compaction"} ' + 'r'.repeat(16000) } } },
      { type: 'context.append_loop_event', agentId: 'main', event: { type: 'step.end', usage: { inputOther: 5000, inputCacheRead: 24500, inputCacheCreation: 0, output: 500 } } },
    ];
    fs.appendFileSync(kimiWirePath, kimiAppendRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    // Force cold re-scan too to verify backward scanner skips fake quoted marker in tool.result
    clearCliContextLedgerCache();
    const kimiRes2 = store.inspectSessionContext(kimiLedgerSess, {
      buildUserNotes: () => '',
      buildEnabledSkillsNote: () => '',
      dataDir: fakeKimiDataDir,
    });
    const kimiById2 = Object.fromEntries(kimiRes2.items.map((it) => [it.id, it]));
    assert.equal(kimiRes2.reportedUsed, 30000, 'Kimi ledger reports exact step.end total (5000+24500+500)');
    assert.equal(kimiRes2.activeTurns, 1, 'Kimi cold re-scan finds real compaction boundary and counts 1 real user turn');
    assert.ok(kimiById2.tools.tokens >= 3500, `Kimi post-compaction tool result is counted (got ${kimiById2.tools.tokens})`);
    assert.ok(!kimiById2.unattributed || kimiById2.unattributed.tokens < 3000, `Kimi unattributed stays minimal (got ${kimiById2.unattributed?.tokens || 0})`);
  } finally {
    try { fs.rmSync(mcpTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }

  // ACP tool_call_update rawOutputChars tracking check
  const { createAcpEvents } = await import('../../lib/acp-events.mjs');
  {
    const testAgent = { updateSink: new Map(), lastUsedAt: 0 };
    const testSess = {
      id: 'sess-native-1',
      sid: 'parent-sid-native-test',
      agent: testAgent,
      sse: new Set(),
      toolNames: new Map(),
      toolKinds: new Map(),
      cwd: ROOT_DIR,
      model: 'gemini-4-neon-high',
      thought: 'high',
      busy: true,
      events: [],
      subagents: new Map(),
    };
    const acpEv = createAcpEvents(makeAcpEventsDeps({
      CFG: { historyTurns: 20 },
      panelSessions: new Map([[testSess.id, testSess]]),
      ensureSessionLoaded: () => testSess,
      resolveModelMaxContext: () => 512000,
      customAborts: new Map(),
      publicSubagentSummary: (sub) => ({ id: sub.id, status: sub.status }),
    }));

    // Verify recordEvent captures pre-trim rawOutputChars on ACP tool_call_update
    const bigToolOut = 'y'.repeat(25000);
    acpEv.handleUpdate(testAgent, {
      params: {
        sessionId: testSess.sid,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc-big-read', title: 'Read big file', kind: 'read' },
      },
    });
    acpEv.handleUpdate(testAgent, {
      params: {
        sessionId: testSess.sid,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-big-read', status: 'completed', rawOutput: bigToolOut },
      },
    });
    const recordedBig = testSess.events.find((e) => e.t === 'tool' && e.id === 'tc-big-read');
    assert.equal(recordedBig?.rawOutputChars, 25000, 'ACP recordEvent stores pre-trim rawOutputChars');
    assert.ok(String(recordedBig?.rawOutput || '').length < 25000, 'ACP recordEvent still trims stored rawOutput for disk economy');
  }

  console.log('[smoke] phase 3 backend architecture checks passed');
}

export async function runPrecisionLedgerSyncAndDocChecks() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-precision-ledger-'));
  try {
    // 1. Token ledger: totalTokens-only fallback, same-name provider isolation, historical migration cache & pre-today preservation
    const ledgerFile = path.join(tmpRoot, 'token-usage.json');
    const twoDaysAgo = Date.now() - 2 * 86400000;
    const fakeSess = {
      id: 'sess-hist-1',
      cwd: tmpRoot,
      model: 'gemini-4-neon',
      createdAt: twoDaysAgo,
      updatedAt: twoDaysAgo + 1000,
      usageTotals: { inputTokens: 1500, outputTokens: 200 },
      events: [
        {
          t: 'done',
          ts: twoDaysAgo + 500,
          model: 'gemini-4-neon',
          usage: { inputTokens: 500, cachedReadTokens: 1000, outputTokens: 200 },
        },
      ],
      subagents: new Map(),
    };
    const settings = {
      customProviders: [
        { id: 'prov-a', name: 'SharedName', baseUrl: 'https://a.example/v1', models: [{ model: 'm1', displayName: 'M1' }] },
        { id: 'prov-b', name: 'SharedName', baseUrl: 'https://b.example/v1', models: [{ model: 'm1', displayName: 'M1' }] },
      ],
    };
    const parseCustomModel = (m) => {
      const parts = String(m || '').split(':');
      if (parts[0] !== 'custom') return null;
      const prov = settings.customProviders.find((p) => p.id === parts[1]);
      return prov ? { provider: prov, model: parts.slice(2).join(':'), modelMeta: prov.models[0] } : null;
    };
    const ledger = createTokenLedger(makeTokenLedgerDeps(ledgerFile, {
      panelSessions: new Map([[fakeSess.id, fakeSess]]),
      ensureSessionLoaded: () => fakeSess,
      parseCustomModel,
      settings,
    }));
    ledger.importHistoricalTokenUsage();
    const afterMig = ledger.buildGatewayUsageStats();
    assert.equal(afterMig.turns, 1, 'historical migration imports pre-today turn and does NOT duplicate cache as legacy residual');
    assert.equal(afterMig.totalTokens, 1700, 'migrated session total equals 500+1000+200 without double-counting cache');

    // totalTokens-only usage record is preserved without polluting outputTokens
    const okTotalOnly = ledger.recordTokenUsage({
      id: 'agy-total-only-1',
      sessionId: 'sess-agy',
      cwd: tmpRoot,
      model: 'gemini-4-neon',
      ts: Date.now(),
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 888 },
    }, false);
    assert.equal(okTotalOnly, true, 'recordTokenUsage accepts totalTokens-only usage');

    // Same-name custom providers stay isolated by providerId
    ledger.recordTokenUsage({
      id: 'prov-a-1',
      sessionId: 's-a',
      cwd: tmpRoot,
      model: 'custom:prov-a:m1',
      ts: Date.now(),
      usage: { inputTokens: 100, outputTokens: 50 },
    }, false);
    ledger.recordTokenUsage({
      id: 'prov-b-1',
      sessionId: 's-b',
      cwd: tmpRoot,
      model: 'custom:prov-b:m1',
      ts: Date.now(),
      usage: { inputTokens: 400, outputTokens: 100 },
    }, false);
    const stats = ledger.buildGatewayUsageStats();
    assert.equal(stats.antigravity.totalTokens, afterMig.totalTokens + 888, 'totalTokens-only record contributes to antigravity totalTokens');
    assert.equal(stats.antigravity.outputTokens, afterMig.outputTokens, 'totalTokens-only record does not fabricate outputTokens');
    assert.equal(stats.byProvider['prov-a'].totalTokens, 150, 'same-name provider A keeps its exact total');
    assert.equal(stats.byProvider['prov-b'].totalTokens, 500, 'same-name provider B keeps its exact total');

    // 2. Profile sync UI whitelist & agentPrefs disabledModules/mutedSkills
    assert.ok(SYNCABLE_UI_KEYS.includes('mobileHaptics'), 'backend SYNCABLE_UI_KEYS includes mobileHaptics');
    assert.ok(SYNCABLE_UI_KEYS.includes('sendKey'), 'backend SYNCABLE_UI_KEYS includes sendKey');
    const sA = { disabledModules: ['office-suite'], mutedSkills: ['doc-discipline'] };
    const sB = { disabledModules: [], mutedSkills: [] };
    const appliedDiffs = [];
    const psA = createProfileSyncStore({ DATA_DIR: path.join(tmpRoot, 'psA'), settings: sA, log: () => {} });
    const psB = createProfileSyncStore({
      DATA_DIR: path.join(tmpRoot, 'psB'),
      settings: sB,
      onServerSettingsApplied: ({ moduleDiffs }) => appliedDiffs.push(...(moduleDiffs || [])),
      log: () => {},
    });
    psA.noteServerSettingsChanged();
    const merged = psB.mergeExternalProfile(psA.exportSyncProfile());
    assert.equal(merged.serverChanged, true, 'remote agentPrefs propagates disabledModules and mutedSkills');
    assert.deepEqual(sB.disabledModules, ['office-suite'], 'device B receives disabledModules');
    assert.deepEqual(sB.mutedSkills, ['doc-discipline'], 'device B receives mutedSkills');
    assert.deepEqual(appliedDiffs, [{ id: 'office-suite', enabled: false }], 'moduleDiffs emitted for runtime extension sync');

    // 2b. Per-field uiPrefs timestamp merge: unrelated model/theme edits never clobber composerBarFields
    psA.updateClientPrefs({
      uiPrefs: {
        updatedAt: 2000,
        data: {
          composerBarFields: { steps: false, turns: false, ttft: true, tps: true, subagents: true, ideas: true, quota: true },
          def: { base: 'gemini-4-hydrogen', effort: 'high', modeId: 'auto' },
        },
        fieldTs: { composerBarFields: 2000, def: 1000 },
      },
    });
    psB.updateClientPrefs({
      uiPrefs: {
        updatedAt: 3000,
        data: {
          composerBarFields: { steps: true, turns: true, ttft: true, tps: true, subagents: true, ideas: true, quota: true },
          def: { base: 'gemini-4-neon', effort: 'medium', modeId: 'auto' },
        },
        fieldTs: { composerBarFields: 1000, def: 3000 },
      },
    });
    const mergeBIntoA = psA.mergeExternalProfile(psB.exportSyncProfile());
    assert.equal(mergeBIntoA.clientChanged, true, 'device A receives newer def from device B');
    assert.equal(psA.getClientPrefs().uiPrefs.data.def.base, 'gemini-4-neon', 'device A adopts device B newer model');
    assert.equal(psA.getClientPrefs().uiPrefs.data.composerBarFields.steps, false, 'device B model switch does NOT reset device A composerBarFields');
    assert.equal(psA.getClientPrefs().uiPrefs.data.composerBarFields.turns, false, 'device A keeps unchecked turns');

    const mergeAIntoB = psB.mergeExternalProfile(psA.exportSyncProfile());
    assert.equal(mergeAIntoB.clientChanged, true, 'device B receives newer composerBarFields from device A');
    assert.equal(psB.getClientPrefs().uiPrefs.data.composerBarFields.steps, false, 'device B adopts device A unchecked steps');
    assert.equal(psB.getClientPrefs().uiPrefs.data.def.base, 'gemini-4-neon', 'device B keeps its newer model');

    // Stale tab posting older composerBarFields is rejected by server
    const staleRes = psA.updateClientPrefs({
      uiPrefs: {
        updatedAt: 3500,
        data: {
          composerBarFields: { steps: true, turns: true, ttft: true, tps: true, subagents: true, ideas: true, quota: true },
          theme: 'dark',
        },
        fieldTs: { composerBarFields: 1500, theme: 3500 },
      },
    });
    assert.equal(staleRes.prefs.uiPrefs.data.theme, 'dark', 'newer theme field from same payload is applied');
    assert.equal(staleRes.prefs.uiPrefs.data.composerBarFields.steps, false, 'stale composerBarFields field is rejected');

    // 4. Checkpoint restore fails closed on skipped entries (never reports ok:true when entries fail)
    const cpStore = createTurnCheckpointStore({ DATA_DIR: path.join(tmpRoot, 'cp-data'), log: () => {} });
    const cpDir = path.join(tmpRoot, 'cp-data', 'checkpoints', 'sess-cp');
    fs.mkdirSync(cpDir, { recursive: true });
    fs.writeFileSync(path.join(cpDir, 'cp_bad.json'), JSON.stringify({
      id: 'cp_bad',
      sessionId: 'sess-cp',
      baseDir: tmpRoot,
      files: [{ path: '../escape.txt', existed: true, encoding: 'utf8', content: 'x' }],
    }), 'utf8');
    const cpRes = cpStore.restoreTurnCheckpoint({ sessionId: 'sess-cp', checkpointId: 'cp_bad' });
    assert.equal(cpRes.ok, false, 'restoreTurnCheckpoint returns ok:false when any file is skipped');
    assert.equal(cpRes.skipped.length, 1, 'restoreTurnCheckpoint reports skipped reason');

    // 5. Same-ms ledger collision (different totalTokens) preserves both records; identical duplicate stays idempotent
    const tsSame = Date.now();
    ledger.recordTokenUsage({
      id: 'same-ms-rec',
      sessionId: 'sess-ms',
      cwd: tmpRoot,
      model: 'custom:prov-a:m1',
      ts: tsSame,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 111 },
    }, true);
    ledger.recordTokenUsage({
      id: 'same-ms-rec',
      sessionId: 'sess-ms',
      cwd: tmpRoot,
      model: 'custom:prov-a:m1',
      ts: tsSame,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 111 },
    }, true);
    ledger.recordTokenUsage({
      id: 'same-ms-rec',
      sessionId: 'sess-ms',
      cwd: tmpRoot,
      model: 'custom:prov-a:m1',
      ts: tsSame,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 222 },
    }, true);
    const msStats = ledger.buildGatewayUsageStats();
    assert.equal(msStats.byProvider['prov-a'].totalTokens, 150 + 111 + 222, 'same-ms records with distinct totalTokens are both preserved while exact duplicate stays idempotent');

    // 6. Hash-suffixed MCP tool read-only classification & >2MB newly created file restorable
    const { analyzeTurnToolEvents } = await import('../../lib/turn-checkpoint.mjs');
    const mcpAnalysis = analyzeTurnToolEvents([
      { t: 'tool', title: 'mcp_agy-ask_5bee8ed5_notify_user', kind: 'other', rawInput: { title: 'hi', message: 'ok' } },
      { t: 'tool', title: 'agy_ask: subagent_run', kind: 'execute' },
      { t: 'tool', title: 'agy_ask: ask_user', kind: 'other' },
      { t: 'tool', title: 'mcp__agy_ask__notify_user', kind: 'other' },
      { t: 'tool', title: 'Run manage_task', kind: 'other' },
      { t: 'tool', title: "tool_search 'subagent_run ask_user'", kind: 'other' },
    ]);
    assert.equal(mcpAnalysis.needsWorkspaceScan, false, 'formatted non-mutating MCP/orchestration tools (agy_ask: ..., mcp__agy_ask__..., Run ..., tool_search) do not trigger full workspace scan');
    assert.equal(
      analyzeTurnToolEvents([{ t: 'tool', title: 'agy_ask: flow_generate', kind: 'execute' }]).needsWorkspaceScan,
      true,
      'mutating MCP tools with server prefix still trigger workspace scan',
    );
    assert.equal(
      analyzeTurnToolEvents([{ t: 'tool', title: 'bash: rm -rf tmp', kind: 'execute' }]).needsWorkspaceScan,
      true,
      'shell commands containing a colon still trigger workspace scan',
    );

    const bigCreatedDir = path.join(tmpRoot, 'big-created-ws');
    fs.mkdirSync(bigCreatedDir, { recursive: true });
    const bigCreatedFile = path.join(bigCreatedDir, 'large-new.bin');
    const cpBig = await cpStore.beginTurnCheckpoint({
      sessionId: 'sess-big',
      cwd: bigCreatedDir,
      turnIndex: 1,
    });
    cpStore.recordPreWrite(cpBig, bigCreatedFile);
    fs.writeFileSync(bigCreatedFile, Buffer.alloc(2 * 1024 * 1024 + 64, 0x41));
    const finBig = await cpStore.finalizeTurnCheckpoint(cpBig, { toolFiles: [bigCreatedFile], scanWorkspace: false });
    assert.ok(finBig?.id && finBig.count === 1 && finBig.files[0]?.restorable !== false, 'newly created >2MB file remains restorable via unlink');
    const undoBig = cpStore.restoreTurnCheckpoint({ sessionId: 'sess-big', checkpointId: finBig.id });
    assert.equal(undoBig.ok, true, 'undoing newly created >2MB file succeeds');
    assert.equal(fs.existsSync(bigCreatedFile), false, 'newly created >2MB file is unlinked on undo');

    // 7. document-preview: reject row:0 and edit exact colIndex on identical DOCX cells
    const { createDocumentPreviewService } = await import('../../lib/document-preview.mjs');
    const docSvc = createDocumentPreviewService({
      resolveAllowedWorkspaceCwd: () => tmpRoot,
      canonicalLocalPath: (p) => path.resolve(p),
      isSensitiveLocalPath: () => false,
      guessMimeFromName: () => 'application/octet-stream',
      classifyLocalFile: () => 'doc',
      IMAGE_EXT_RE: /\.(png|jpe?g|webp|gif)$/i,
      log: () => {},
    });
    const csvPath = path.join(tmpRoot, 'cells.csv');
    fs.writeFileSync(csvPath, 'A1,B1\r\nA2,B2', 'utf8');
    await assert.rejects(
      () => docSvc.updateAttachmentContent('test-csv', csvPath, 'cells.csv', { kind: 'xlsx', row: 0, col: 1, value: 'BAD' }),
      /单元格位置无效/,
      'row:0 is rejected instead of clamping to A1',
    );
    assert.equal(fs.readFileSync(csvPath, 'utf8'), 'A1,B1\r\nA2,B2', 'rejected row:0 leaves CSV intact');

    const JSZip = (await import('jszip')).default;
    const docxZip = new JSZip();
    docxZip.file('word/document.xml',
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
      + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>SAME</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>SAME</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
      + '</w:body></w:document>');
    const docxPath = path.join(tmpRoot, 'dup-cells.docx');
    fs.writeFileSync(docxPath, await docxZip.generateAsync({ type: 'nodebuffer' }));
    await docSvc.updateAttachmentContent('test-docx', docxPath, 'dup-cells.docx', {
      kind: 'docx',
      blockIndex: 0,
      rowIndex: 0,
      colIndex: 1,
      value: 'SECOND_COL',
    });
    const afterDocx = await JSZip.loadAsync(fs.readFileSync(docxPath));
    const afterXml = await afterDocx.file('word/document.xml').async('string');
    const cellTexts = [...afterXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);
    assert.deepEqual(cellTexts, ['SAME', 'SECOND_COL'], 'DOCX identical-cell table edit updates exact colIndex=1');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}

export async function runPrecisionAskAndSteadyStateChecks() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-precision-ask-'));
  try {
    // 10. ask_answer multi-client broadcast (phone answers -> desktop notified once)
    {
      const { createSessionActionRoutes } = await import('../../lib/routes-session-actions.mjs');
      const { Readable } = await import('node:stream');
      const phoneEvents = [];
      const desktopEvents = [];
      const launchedFollowups = [];
      let savedCount = 0;
      const doneCalls = [];
      const fakeS = {
        id: 'sess-ask-sync',
        cwd: tmpRoot,
        events: [
          { t: 'ask', askId: 'ask-live-1', question: '选哪个方案', header: '方案', options: [{ label: '方案A' }, { label: '方案B' }] },
        ],
        asks: new Map(),
        sse: new Set([
          (ev) => phoneEvents.push(ev),
          (ev) => desktopEvents.push(ev),
        ]),
        _turnActive: true,
      };
      fakeS.asks.set('ask-live-1', (val) => doneCalls.push(val));
      const routes = createSessionActionRoutes(makeSessionActionRoutesDeps({
        SESSIONS_DIR: tmpRoot, validCwd: () => true, settings: { defaultModel: '' },
        panelSessions: new Map([['sess-ask-sync', fakeS]]),
        scheduleSaveSessions: () => { savedCount += 1; },
        emitTo: (sess, ev) => { for (const w of [...sess.sse]) w(ev); },
        isSessionTurnActive: (sess) => Boolean(sess._turnActive),
        applySessionModel: async () => ({}), createPanelSession: () => fakeS,
        getSessionAwaitingKind: (sess) => (sess.asks?.size ? 'answer' : null),
        isSessionTaskBusy: () => false,
        launchSessionTurn: (_sess, item) => { launchedFollowups.push(item); },
        compactSessionHistoryAsync: async () => null,
      }));
      const postAsk = async (body) => {
        const req = Readable.from([Buffer.from(JSON.stringify(body))]);
        req.method = 'POST';
        req.headers = {};
        const res = {
          headersSent: false,
          writableEnded: false,
          statusCode: 0,
          writeHead(code) { this.statusCode = code; this.headersSent = true; },
          end(buf) { this.writableEnded = true; this.bodyText = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || ''); },
        };
        await routes.handleSessionAction(req, res, new URL('http://127.0.0.1/api/session/sess-ask-sync/ask_answer'), fakeS, 'ask_answer');
        return { status: res.statusCode, body: JSON.parse(res.bodyText || '{}') };
      };

      const liveRes = await postAsk({ askId: 'ask-live-1', answer: '方案A' });
      assert.equal(liveRes.status, 200, 'live ask answer returns 200');
      assert.equal(liveRes.body.mode, 'live', 'live waiter answered synchronously');
      assert.deepEqual(doneCalls, ['方案A'], 'live waiter resolved once with chosen answer');
      assert.equal(fakeS.events[0].chosenAnswer, '方案A', 'stored ask event marked answered');
      for (const [label, evs] of [['phone', phoneEvents], ['desktop', desktopEvents]]) {
        const broadcasts = evs.filter((e) => e.t === 'ask_answered');
        assert.equal(broadcasts.length, 1, `ask_answered broadcast delivered to ${label} client`);
        assert.equal(broadcasts[0].items?.[0]?.askId, 'ask-live-1', `${label} broadcast carries matching askId`);
        assert.equal(broadcasts[0].items?.[0]?.chosenAnswer, '方案A', `${label} broadcast carries chosen answer`);
      }

      // Stored / post-deadline answer broadcasts too and only starts one follow-up turn
      fakeS._turnActive = false;
      fakeS.asks.clear();
      fakeS.events.push({ t: 'ask', askId: 'ask-stored-1', question: '异步追问', header: '追问', options: [{ label: '甲' }, { label: '乙' }] });
      phoneEvents.length = 0;
      desktopEvents.length = 0;
      const storedRes = await postAsk({ askId: 'ask-stored-1', answer: '乙' });
      assert.equal(storedRes.status, 200, 'stored ask answer returns 200');
      assert.equal(launchedFollowups.length, 1, 'stored answer starts exactly one follow-up turn');
      assert.equal(launchedFollowups[0]?.hidden, true, 'stored answer follow-up user prompt is hidden in chat so answered card alone is shown');
      assert.equal(phoneEvents.filter((e) => e.t === 'ask_answered').length, 1, 'stored answer broadcasts to phone');
      assert.equal(desktopEvents.filter((e) => e.t === 'ask_answered').length, 1, 'stored answer broadcasts to desktop');

      // Duplicate submission from another device is idempotent: no second broadcast
      phoneEvents.length = 0;
      desktopEvents.length = 0;
      const dupRes = await postAsk({ askId: 'ask-stored-1', answer: '乙' });
      assert.equal(dupRes.status, 200, 'duplicate answer returns 200');
      assert.equal(dupRes.body.mode, 'already_answered', 'duplicate answer reported as already_answered');
      assert.equal(desktopEvents.filter((e) => e.t === 'ask_answered').length, 0, 'already answered item does not re-broadcast');
      assert.ok(savedCount >= 2, 'answers persisted for session save');
    }

    // 9b. Kernel-initiated auto compaction local chunks never pollute reply chunks and emit one verified compact card
    {
      const wireSid = 'session_kimi_local_cmp';
      const wireDir = path.join(tmpRoot, 'kimi-home', 'sessions', 'wd_cmp', wireSid, 'agents', 'main');
      fs.mkdirSync(wireDir, { recursive: true });
      fs.writeFileSync(path.join(wireDir, 'wire.jsonl'), JSON.stringify({ type: 'context.apply_compaction', time: 1, tokensBefore: 524583, tokensAfter: 33627 }) + '\n');
      const cmpAgent = { harness: 'kimi', sid: wireSid, updateSink: new Map(), conn: { agent: {} } };
      const cmpSess = {
        id: 'sess-kimi-local-cmp', sid: wireSid, agent: cmpAgent, busy: false, _unsolicitedBusy: true,
        events: [], sse: new Set(), compactions: [], asks: new Map(), activeTools: new Set(),
        cwd: tmpRoot, model: 'custom:p:k3', _sessionHarness: 'kimi', lastCtxUsed: 524583,
      };
      const sseEvents = [];
      cmpSess.sse.add((ev) => sseEvents.push(ev));
      const cmpAcp = createAcpEvents(makeAcpEventsDeps({
        DATA_DIR: tmpRoot,
        settings: { cwd: tmpRoot },
        panelSessions: new Map([[cmpSess.id, cmpSess]]),
        ensureSessionLoaded: () => cmpSess,
        resolveModelMaxContext: () => 1048576,
        parseCustomModel: () => ({}),
        customAborts: new Map(),
      }));
      const pushMsgChunk = (text, extra = {}) => cmpAcp.handleUpdate(cmpAgent, {
        params: { sessionId: wireSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...extra } },
      });
      pushMsgChunk('正式回复结束。');
      pushMsgChunk('Compacting conversation context…');
      assert.equal(isSessionCompactingState(cmpSess), true, 'kernel auto compaction locks compacting state while running');
      assert.ok(!cmpSess.events.some((e) => e.t === 'chunk' && String(e.text).includes('Compacting conversation context')), 'compaction start local text never enters stored reply chunks');
      assert.ok(!sseEvents.some((e) => e.t === 'chunk' && String(e.text).includes('Compacting conversation context')), 'compaction start local text never broadcast to chat SSE');
      pushMsgChunk('Compaction completed.\n- Messages compacted: 437\n- Tokens before: 524,583\n- Tokens after: 33,627');
      assert.equal(isSessionCompactingState(cmpSess), false, 'kernel auto compaction releases compacting state on completion');
      cmpAcp.handleUpdate(cmpAgent, {
        params: { sessionId: wireSid, update: { sessionUpdate: 'usage_update', used: 33627, size: 1048576 } },
      });
      const cmpDoneEvents = cmpSess.events.filter((e) => e.t === 'ctx_compacted');
      assert.equal(cmpDoneEvents.length, 1, 'exactly one ctx_compacted emitted for kernel auto compaction (no duplicate on following usage_update)');
      assert.equal(cmpDoneEvents[0].method, 'kernel');
      assert.equal(cmpDoneEvents[0].before, 524583);
      assert.equal(cmpDoneEvents[0].after, 33627);
      assert.equal(cmpDoneEvents[0].messagesCompacted, 437);
      assert.equal(cmpSess.lastCtxUsed, 33627, 'context ring token usage updated to post-compaction value');
      const replyChunkTexts = cmpSess.events.filter((e) => e.t === 'chunk').map((e) => e.text);
      assert.deepEqual(replyChunkTexts, ['正式回复结束。'], 'only real model reply text stored as chunks');
      if (cmpSess._unsolicitedIdleTimer) clearTimeout(cmpSess._unsolicitedIdleTimer);
    }

    // 9c. Sidebar busy & awaiting continuity: wire prompt/bg task never prematurely settle; old cards scoped to current turn
    {
      const { mock } = await import('node:test');
      const busySid = 'session_kimi_busy_steady';
      const wireDir = path.join(tmpRoot, 'kimi-home', 'sessions', 'wd_steady', busySid, 'agents', 'main');
      fs.mkdirSync(wireDir, { recursive: true });
      const wireFile = path.join(wireDir, 'wire.jsonl');
      fs.writeFileSync(wireFile,
        JSON.stringify({ type: 'turn.prompt', promptId: 'p-old' }) + '\n'
        + JSON.stringify({ type: 'prompt.completed', promptId: 'p-old' }) + '\n');
      const appendWire = (obj) => fs.appendFileSync(wireFile, JSON.stringify(obj) + '\n');
      const liveEvents = [];
      const steadySess = {
        id: 'sess-kimi-busy-steady', sid: busySid,
        agent: { harness: 'kimi', sid: busySid, updateSink: new Map(), perm: new Map() },
        busy: false, _unsolicitedBusy: false, _turnPendingNativeBg: false,
        events: [], sse: new Set(), compactions: [], asks: new Map(), activeTools: new Set(), bgTasks: new Map(),
        cwd: tmpRoot, model: 'custom:p:k3', _sessionHarness: 'kimi',
      };
      steadySess.sse.add((ev) => liveEvents.push(ev));
      const steadyAcp = createAcpEvents(makeAcpEventsDeps({
        DATA_DIR: tmpRoot,
        settings: { cwd: tmpRoot, DATA_DIR: tmpRoot },
        panelSessions: new Map([[steadySess.id, steadySess]]),
        ensureSessionLoaded: (s) => s,
        resolveModelMaxContext: () => 1048576,
        parseCustomModel: () => ({}),
        customAborts: new Map(),
      }));
      const doneCount = () => liveEvents.filter((e) => e.t === 'done').length;
      assert.equal(steadyAcp.isSessionTurnActive(steadySess), false, 'historical completed wire prompts do not mark fresh session busy');

      mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      try {
        const stepSec = (sec) => { for (let i = 0; i < sec; i++) mock.timers.tick(1000); };

        steadySess._unsolicitedBusy = true;
        steadySess._unsolicitedLastActivityAt = Date.now();
        steadyAcp.scheduleUnsolicitedSettle(steadySess);
        appendWire({ type: 'turn.prompt', promptId: 'p-wake-1' });
        stepSec(45);
        assert.equal(steadyAcp.isSessionTurnActive(steadySess), true, 'open wire prompt keeps session busy across 45s of ACP silence');
        assert.equal(steadySess._unsolicitedBusy, true, 'unsolicited busy flag preserved while wire prompt open');
        assert.equal(doneCount(), 0, 'no premature done emitted while wire prompt is open in kernel log');

        steadySess.bgTasks.set('t-bg-1', { kind: 'command', title: 'long render', startedAt: Date.now(), isDaemon: false });
        appendWire({ type: 'task.started', info: { taskId: 't-bg-1', status: 'running', detached: true } });
        appendWire({ type: 'prompt.completed', promptId: 'p-wake-1' });
        stepSec(40);
        assert.equal(steadySess._wireOpenPromptIds.size, 0, 'yielded prompt closed after prompt.completed in wire');
        assert.equal(steadyAcp.isSessionTurnActive(steadySess), true, 'running background command keeps session busy beyond old 25s ghost cutoff');
        assert.equal(doneCount(), 0, 'no premature done emitted while background command is still running');

        appendWire({ type: 'task.terminated', info: { taskId: 't-bg-1', status: 'completed', detached: true } });
        stepSec(2);
        assert.equal(steadyAcp.isSessionTurnActive(steadySess), true, 'brief task.terminated -> wakeup turn.prompt gap does not drop busy');
        assert.equal(steadySess.bgTasks.has('t-bg-1'), false, 'wire task.terminated removes finished command from bgTasks');
        assert.equal(doneCount(), 0, 'no done emitted inside background wakeup bridge gap');

        appendWire({ type: 'turn.prompt', promptId: 'p-wake-2' });
        stepSec(12);
        assert.equal(steadyAcp.isSessionTurnActive(steadySess), true, 'kernel wakeup prompt keeps busy without interruption');
        assert.equal(doneCount(), 0, 'still no intermediate done before wakeup turn finishes');

        appendWire({ type: 'prompt.completed', promptId: 'p-wake-2' });
        stepSec(12);
        assert.equal(steadySess._unsolicitedBusy, false, 'unsolicited busy clears after real quiet window with no open prompt or bg command');
        assert.equal(doneCount(), 1, 'exactly one done emitted at true turn completion');
        assert.equal(steadyAcp.isSessionTurnActive(steadySess), false, 'session becomes idle once at true completion');

        stepSec(20);
        assert.equal(doneCount(), 1, 'idle timer does not emit repeated done events after settling');
      } finally {
        if (steadySess._unsolicitedIdleTimer) {
          clearTimeout(steadySess._unsolicitedIdleTimer);
          steadySess._unsolicitedIdleTimer = null;
        }
        mock.timers.reset();
      }

      const storeDir = path.join(tmpRoot, 'steady-await-store');
      fs.mkdirSync(storeDir, { recursive: true });
      const steadyStore = createSessionStore(makeSessionStoreDeps(storeDir, {
        BOOT_ID: 'boot-steady', CFG: { port: 7799 },
        settings: { cwd: tmpRoot, workspaces: [tmpRoot] }, resolveModelMaxContext: () => 128000,
      }));
      const awaitSess = {
        id: 'sess-await-scope', sid: 'session_await_scope', busy: true, archived: false,
        model: 'custom:p:k3', cwd: tmpRoot, createdAt: 1, updatedAt: 2,
        userLog: ['第一轮', '第二轮新任务'], _eventsLoaded: true,
        asks: new Map(), planWaiters: new Map(), subagents: new Map(), queue: [], compactions: [],
        usageTotals: { inputTokens: 0, outputTokens: 0 },
        events: [
          { t: 'user', text: '第一轮' },
          { t: 'ask', askId: 'ask-old', question: '上一轮超时未答的问题' },
          { t: 'plan_approval', approvalId: 'pa-old', status: 'pending' },
          { t: 'done', ts: 1 },
          { t: 'user', text: '第二轮新任务' },
          { t: 'chunk', text: '正在输出新内容' },
        ],
      };
      assert.equal(steadyStore.getSessionAwaitingKind(awaitSess), null, 'previous-turn unanswered ask/plan cards do not override new turn busy spinner');
      assert.equal(steadyStore.summary(awaitSess).awaitingKind, null, 'summary.awaitingKind ignores previous-turn cards while new turn runs');
      awaitSess.events.push({ t: 'ask', askId: 'ask-cur', question: '本轮提问' });
      assert.equal(steadyStore.getSessionAwaitingKind(awaitSess), 'answer', 'current-turn unanswered ask still marks awaitingKind answer');
      awaitSess.events[awaitSess.events.length - 1].chosenAnswer = '';
      awaitSess.planWaiters.set('pa-live', () => {});
      assert.equal(steadyStore.getSessionAwaitingKind(awaitSess), 'approve', 'live planWaiters handle marks awaitingKind approve');
    }

    // 10. Audit regressions: token-ledger native Claude + NaN dailyMap, agy-skill-hooks direct run
    {
      const { createTokenLedger } = await import('../../lib/token-ledger.mjs');
      const ledgerDir = path.join(tmpRoot, 'ledger-audit');
      fs.mkdirSync(ledgerDir, { recursive: true });
      const ledgerFile = path.join(ledgerDir, 'token-usage.json');
      const todayKey = new Date().toLocaleDateString('sv-SE');
      fs.writeFileSync(ledgerFile, JSON.stringify({
        records: [
          { id: 'r1', ts: Date.now(), date: todayKey, model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
          { id: 'r2', ts: Date.now(), date: todayKey, model: 'gemini-4-neon', inputTokens: 'NaN', outputTokens: -50, totalTokens: 500 },
        ],
      }), 'utf8');
      const ledger = createTokenLedger(makeTokenLedgerDeps(ledgerFile));
      ledger.importHistoricalTokenUsage();
      const stats = ledger.buildGatewayUsageStats();
      const claudeRow = (stats.byModel || []).find((m) => String(m.id || m.model || '').includes('claude-opus-5-5'));
      assert.equal(claudeRow?.category, 'antigravity', 'Antigravity native claude model is classified under antigravity');
      assert.equal(Number.isFinite(stats.totalTokens) && stats.totalTokens >= 1200, true, 'dailyMap/totals remain finite under corrupt record fields');
      const range = ledger.buildTokenUsageRange(todayKey, todayKey);
      assert.equal(Number.isFinite(range.daily[0]?.totalTokens), true, 'dailyMap sanitizes malformed/negative numbers without NaN');

      // agy-skill-hooks.mjs runs cleanly in Chinese workspace path (pathToFileURL fix) & Kimi Stop emits exitCode 2
      const { spawnSync } = await import('node:child_process');
      const hookPath = path.join(ROOT_DIR, 'tools', 'agy-skill-hooks.mjs');
      const hookRun = spawnSync(process.execPath, [hookPath, '--mode', 'secret-guard'], {
        input: JSON.stringify({ tool_input: { command: 'echo hello' } }),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
      });
      assert.equal(hookRun.status, 0, 'agy-skill-hooks executes directly in Unicode workspace path');
      assert.equal(String(hookRun.stdout || '').trim(), '{}', 'agy-skill-hooks emits JSON response instead of silent empty stdout');
    }
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}

export async function runPrecisionCompactionRevertAndReviewChecks() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-precision-compact-'));
  try {
    // 11. Pre-turn auto-compaction must survive reverting the triggering turn (events, compactions, lastCtxUsed, kernel sid)
    {
      const {
        pruneCompactionsAfterRevert,
        recoverSurvivingPreTurnCompactionEvents,
        resolvePostRevertCtxUsed,
        createSessionActionRoutes,
      } = await import('../../lib/routes-session-actions.mjs');
      const { Readable } = await import('node:stream');

      // 11b. pruneCompactionsAfterRevert keeps beforeTurnIndex <= nextLogLen and drops > nextLogLen
      const survivingEvs = [
        { t: 'user', msgId: 'u1', text: 't1' },
        { t: 'user', msgId: 'u2', text: 't2' },
      ];
      const pruned = pruneCompactionsAfterRevert([
        { id: 'cmp_old', beforeTurnIndex: 1, beforeMsgId: 'u2', afterUsed: 5000 },
        { id: 'cmp_pre', beforeTurnIndex: 2, beforeMsgId: 'u3', afterUsed: 9674 },
        { id: 'cmp_post', beforeTurnIndex: 3, afterUsed: 12000 },
      ], 2, survivingEvs);
      assert.deepEqual(pruned.map((c) => c.id), ['cmp_old', 'cmp_pre'], 'keeps compactions up to and including nextLogLen, drops ones covering reverted turn');
      assert.equal(pruned[0].beforeMsgId, 'u2', 'retains valid beforeMsgId on surviving turns');
      assert.equal(pruned[1].beforeMsgId, undefined, 'clears dangling beforeMsgId pointing to reverted turn');

      // 11c. recoverSurvivingPreTurnCompactionEvents rescues legacy post-userEv pre-turn compaction events without duplicating
      const legacyDropped = [
        { t: 'user', msgId: 'u3', text: 'reverted' },
        { t: 'ctx_compacted', compactionId: 'cmp_pre', before: 313455, after: 9674, method: 'native' },
        { t: 'usage', compactionId: 'cmp_pre', raw: { used: 9674, size: 1000000 } },
        { t: 'ctx_compacted', compactionId: 'cmp_post', before: 320000, after: 12000, method: 'native' },
        { t: 'usage', compactionId: 'cmp_post', raw: { used: 12000, size: 1000000 } },
      ];
      const rescued = recoverSurvivingPreTurnCompactionEvents(legacyDropped, pruned, survivingEvs);
      assert.equal(rescued.length, 2, 'rescues only surviving compaction + its usage');
      assert.equal(rescued[0].compactionId, 'cmp_pre');
      assert.equal(rescued[1].raw.used, 9674);
      assert.equal(resolvePostRevertCtxUsed([...survivingEvs, ...rescued], pruned), 9674, 'resolves post-compaction ctx watermark instead of pre-compaction usage');
      assert.equal(resolvePostRevertCtxUsed([
        { t: 'usage', raw: { used: 313455 } },
        { t: 'ctx_compacted', compactionId: 'cmp_pre', after: 9674 },
      ], pruned), 9674, 'falls back to ctx_compacted.after when no trailing usage event exists');

      // 11d. End-to-end handleRevertAction: (i) after pre-turn native compact + fork snapshot, (ii) before prompt dispatch
      const callRevertRoute = async (sessionObj, bodyObj) => {
        const panelMap = new Map([[sessionObj.id, sessionObj]]);
        const routes = createSessionActionRoutes(makeSessionActionRoutesDeps({
          SESSIONS_DIR: tmpRoot, panelSessions: panelMap, settings: {},
          summary: (s) => ({ id: s.id, lastCtxUsed: s.lastCtxUsed, compactionCount: (s.compactions || []).length }),
        }));
        const req = Readable.from([Buffer.from(JSON.stringify(bodyObj), 'utf8')]);
        req.method = 'POST';
        req.url = `/api/session/${sessionObj.id}/revert`;
        req.headers = { 'content-type': 'application/json' };
        let respStatus = 0;
        let respBody = '';
        const res = {
          writableEnded: false,
          headersSent: false,
          writeHead: (code) => { respStatus = code; res.headersSent = true; },
          end: (chunk) => { respBody += String(chunk || ''); res.writableEnded = true; },
        };
        await routes.handleSessionAction(req, res, new URL(`http://127.0.0.1${req.url}`), sessionObj, 'revert');
        return { status: respStatus, data: JSON.parse(respBody || '{}') };
      };

      // Case (i): pre-turn native compact completed + fork snapshot taken + prompt dispatched, then user reverts
      const sPostCompact = {
        id: 'rev-post-compact',
        cwd: tmpRoot,
        model: 'gemini-4-neon',
        preferredModel: 'gemini-4-neon',
        sid: 'live-agy-sid',
        _sessionHarness: 'agy',
        lastCtxUsed: 9674,
        userLog: ['turn1', 'turn2', 'turn3'],
        compactions: [{ id: 'cmp_n1', beforeTurnIndex: 2, beforeUsed: 313455, afterUsed: 9674, method: 'native', source: 'auto' }],
        events: [
          { t: 'user', msgId: 'm1', text: 'turn1', ts: 1000 },
          { t: 'usage', raw: { used: 180000, size: 1000000 } },
          { t: 'done', ts: 1200 },
          { t: 'user', msgId: 'm2', text: 'turn2', ts: 2000 },
          { t: 'usage', raw: { used: 313455, size: 1000000 } },
          { t: 'done', ts: 2200 },
          { t: 'ctx_compacted', compactionId: 'cmp_n1', before: 313455, after: 9674, method: 'native', source: 'auto', preTurn: true, insertBeforeMsgId: 'm3', ts: 3050 },
          { t: 'usage', compactionId: 'cmp_n1', raw: { used: 9674, size: 1000000, estimated: true } },
          { t: 'user', msgId: 'm3', text: 'turn3', ts: 3000, revertSnapshot: { sid: 'compacted-fork-sid', harness: 'agy', ts: 3060 } },
          { t: 'chunk', text: 'partial reply' },
        ],
        asks: new Map(),
        sse: new Set(),
        subagents: new Map(),
        queue: [],
      };
      const r1 = await callRevertRoute(sPostCompact, { msgId: 'm3', text: 'turn3', fromEndIndex: 0 });
      assert.equal(r1.status, 200, 'revert after pre-turn compaction succeeds');
      assert.equal(r1.data.losslessRevert, true, 'restores compacted fork snapshot losslessly');
      assert.equal(sPostCompact.sid, 'compacted-fork-sid', 'restored kernel sid is the post-compaction fork');
      assert.equal(sPostCompact.compactions.length, 1, 'pre-turn compaction record is preserved');
      assert.equal(sPostCompact.lastCtxUsed, 9674, 'lastCtxUsed stays at post-compaction level (not 313455)');
      assert.equal(sPostCompact.events.some((e) => e.t === 'ctx_compacted' && e.compactionId === 'cmp_n1'), true, 'ctx_compacted card remains in session events');
      assert.equal(sPostCompact._needsContextReplay, false, 'no replay degradation needed');

      // Case (ii): pre-turn native compact just finished, prompt NOT yet sent to kernel (no fork snapshot yet), user reverts
      const sPreDispatch = {
        id: 'rev-pre-dispatch',
        cwd: tmpRoot,
        model: 'gemini-4-neon',
        preferredModel: 'gemini-4-neon',
        sid: 'compacted-live-sid',
        _sessionHarness: 'agy',
        _activeTurnUserMsgId: 'm3',
        _activeTurnPromptSent: false,
        lastCtxUsed: 9674,
        userLog: ['turn1', 'turn2', 'turn3'],
        compactions: [{ id: 'cmp_n2', beforeTurnIndex: 2, beforeUsed: 313455, afterUsed: 9674, method: 'native', source: 'auto' }],
        events: [
          { t: 'user', msgId: 'm1', text: 'turn1', ts: 1000 },
          { t: 'user', msgId: 'm2', text: 'turn2', ts: 2000 },
          { t: 'usage', raw: { used: 313455, size: 1000000 } },
          { t: 'user', msgId: 'm3', text: 'turn3', ts: 3000 },
          { t: 'ctx_compacted', compactionId: 'cmp_n2', before: 313455, after: 9674, method: 'native', source: 'auto', ts: 3050 },
          { t: 'usage', compactionId: 'cmp_n2', raw: { used: 9674, size: 1000000, estimated: true } },
        ],
        asks: new Map(),
        sse: new Set(),
        subagents: new Map(),
        queue: [],
      };
      const r2 = await callRevertRoute(sPreDispatch, { msgId: 'm3', text: 'turn3', fromEndIndex: 0 });
      assert.equal(r2.status, 200, 'revert before prompt dispatch succeeds');
      assert.equal(r2.data.losslessRevert, true, 'keeps compacted live sid losslessly when prompt was never sent');
      assert.equal(sPreDispatch.sid, 'compacted-live-sid', 'compacted kernel sid is retained for next session/load');
      assert.equal(sPreDispatch.compactions.length, 1, 'compaction record preserved');
      assert.equal(sPreDispatch.lastCtxUsed, 9674, 'lastCtxUsed stays at 9674');
      assert.equal(sPreDispatch.events.some((e) => e.t === 'ctx_compacted' && e.compactionId === 'cmp_n2'), true, 'legacy post-userEv ctx_compacted rescued into events');
      assert.equal(sPreDispatch._needsContextReplay, false, 'no unnecessary context replay');
    }

    // Ledger-coupled kernel compaction verification: never guess from token drops alone; require a real new CHECKPOINT / apply_compaction record
    {
      const { detectKernelCompactionEvent, syncKnownKernelCompactionMarker } = await import('../../lib/acp-events.mjs');
      const { clearCliContextLedgerCache } = await import('../../lib/cli-context-ledger.mjs');
      const fakeAgyDir = path.join(tmpRoot, 'agy-ledger-test');
      const fakeSid = 'ledger-test-sid-01';
      const logsDir = path.join(fakeAgyDir, 'brain', fakeSid, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');
      fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: 'USER_INPUT', content: 'hello' })}\n${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'hi', input_tokens: 21100, output_tokens: 100 })}\n`, 'utf8');
      clearCliContextLedgerCache();

      const sLedger = { id: 'k-drop-1', sid: fakeSid, _sessionHarness: 'agy', model: 'gemini-4-neon', events: [], compactions: [] };
      syncKnownKernelCompactionMarker(sLedger, { agyDataDir: fakeAgyDir });

      // Even a massive drop WITHOUT a real CHECKPOINT record in the ledger must never false-trigger
      assert.equal(
        detectKernelCompactionEvent(sLedger, { beforeUsed: 21100, afterUsed: 14800, size: 1048576, source: 'acp', agyDataDir: fakeAgyDir }),
        null,
        '21.1k -> 14.8k without real CHECKPOINT must never trigger compaction',
      );
      assert.equal(
        detectKernelCompactionEvent(sLedger, { beforeUsed: 520490, afterUsed: 35172, size: 1048576, source: 'acp', agyDataDir: fakeAgyDir }),
        null,
        'even 520k -> 35k drop without real CHECKPOINT must not guess compaction',
      );

      // Append a real CHECKPOINT record -> now strictly verified and emitted once
      fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'CHECKPOINT', content: 'Compacted summary #1' })}\n`, 'utf8');
      const realDrop = detectKernelCompactionEvent(sLedger, { beforeUsed: 520490, afterUsed: 35172, size: 1048576, source: 'acp', agyDataDir: fakeAgyDir });
      assert.ok(realDrop && realDrop.t === 'ctx_compacted' && realDrop.method === 'kernel' && realDrop.verifiedByLedger === true, 'emits kernel compaction when real CHECKPOINT is written');
      // Same CHECKPOINT must not emit a second time on subsequent usage_update drops
      assert.equal(
        detectKernelCompactionEvent(sLedger, { beforeUsed: 40000, afterUsed: 30000, size: 1048576, source: 'acp', agyDataDir: fakeAgyDir }),
        null,
        'same CHECKPOINT marker is consumed once and does not re-trigger',
      );
      // Gateway-initiated compaction suppresses duplicate kernel notice while advancing known marker
      fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'CHECKPOINT', content: 'Compacted summary #2 (gateway)' })}\n`, 'utf8');
      sLedger._suppressNextAcpCompactNotice = true;
      assert.equal(
        detectKernelCompactionEvent(sLedger, { beforeUsed: 410000, afterUsed: 15000, size: 1048576, source: 'acp', agyDataDir: fakeAgyDir }),
        null,
        'gateway-triggered compaction consumes new CHECKPOINT without duplicate kernel card',
      );
      assert.equal(
        detectKernelCompactionEvent(sLedger, { beforeUsed: 20000, afterUsed: 15000, size: 1048576, source: 'acp', agyDataDir: fakeAgyDir }),
        null,
        'consumed gateway CHECKPOINT stays silent on later updates',
      );

      // 11d. Large buffered tool-only step without streamed thought/chunk must NOT report tool-args generation time as TTFT (e.g. 74.3s write_file)
      const { computeAcpStepReading } = await import('../../lib/acp-events.mjs');
      const toolOnlyStep = computeAcpStepReading({
        _acpStepClockExact: true,
        _acpStepStartPerf: 1000,
        _acpStepHasStream: false,
        _acpStepFirstStreamPerf: 0,
        _acpStepLastStreamPerf: 0,
        _acpStepHasToolEmit: true,
        _acpStepBufferedToolPayload: true,
        _acpStepToolEmitPerf: 75300,
      });
      assert.ok(toolOnlyStep, 'tool-only step still yields a reading object');
      assert.equal(toolOnlyStep.ttftMs, null, 'large buffered tool-call step with no streamed token returns ttftMs=null instead of 74.3s buffered tool generation');

      // 11e. Kimi wire compaction delta extracts applied/completed/tokensAfter/summary for mid-turn native auto-compaction
      const { readKimiCompactionDeltaFromOffset } = await import('../../lib/kimi-config.mjs');
      const kimiDataDir = path.join(tmpRoot, 'kimi-wire-compact-test');
      const kimiHome = path.join(kimiDataDir, 'kimi-home');
      const kimiSessDir = path.join(kimiHome, 'sessions', 'session_cmp_auto_1');
      const kimiMainDir = path.join(kimiSessDir, 'agents', 'main');
      fs.mkdirSync(kimiMainDir, { recursive: true });
      fs.writeFileSync(path.join(kimiHome, 'session_index.jsonl'), `${JSON.stringify({ sessionId: 'session_cmp_auto_1', sessionDir: kimiSessDir })}\n`, 'utf8');
      const wirePath = path.join(kimiMainDir, 'wire.jsonl');
      fs.writeFileSync(wirePath, [
        JSON.stringify({ type: 'full_compaction.begin', ts: 1000 }),
        JSON.stringify({ type: 'context.apply_compaction', summary: 'Kimi auto summary', tokensAfter: 24500, keptUserMessageCount: 2 }),
        JSON.stringify({ type: 'full_compaction.complete', ts: 1500 }),
      ].join('\n') + '\n', 'utf8');
      const kDelta = readKimiCompactionDeltaFromOffset(kimiDataDir, 'session_cmp_auto_1', 0);
      assert.equal(kDelta.begun, true, 'readKimiCompactionDeltaFromOffset detects full_compaction.begin');
      assert.equal(kDelta.applied, true, 'readKimiCompactionDeltaFromOffset detects context.apply_compaction');
      assert.equal(kDelta.completed, true, 'readKimiCompactionDeltaFromOffset detects full_compaction.complete');
      assert.equal(kDelta.tokensAfter, 24500, 'readKimiCompactionDeltaFromOffset extracts tokensAfter');
      assert.equal(kDelta.summary, 'Kimi auto summary', 'readKimiCompactionDeltaFromOffset extracts summary');

      // 11f. ACP compaction_update + delayed CHECKPOINT flush emits ctx_compacting and ctx_compacted
      const fakeSid2 = 'ledger-delayed-sid-02';
      const logsDir2 = path.join(fakeAgyDir, 'brain', fakeSid2, '.system_generated', 'logs');
      fs.mkdirSync(logsDir2, { recursive: true });
      const tp2 = path.join(logsDir2, 'transcript_full.jsonl');
      fs.writeFileSync(tp2, `${JSON.stringify({ type: 'USER_INPUT', content: 'hi' })}\n${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'ok', input_tokens: 480000, output_tokens: 200 })}\n`, 'utf8');
      const origAgyDataDir = process.env.AGY_DATA_DIR;
      const emitted2 = [];
      const sDelay = {
        id: 'k-delay-1',
        sid: fakeSid2,
        _sessionHarness: 'agy',
        model: 'gemini-4-neon',
        busy: true,
        lastCtxUsed: 480000,
        events: [],
        compactions: [],
        sse: new Set([(ev) => emitted2.push(ev)]),
      };
      const fakeAgent2 = { harness: 'agy', updateSink: new Map() };
      sDelay.agent = fakeAgent2;
      const panelSessions2 = new Map([[sDelay.id, sDelay]]);
      const acpEvMod2 = createAcpEvents(makeAcpEventsDeps({
        DATA_DIR: tmpRoot,
        resolveModelMaxContext: () => 1048576,
        panelSessions: panelSessions2,
      }));
      // Inject deterministic ledger reader? Instead verify compaction_update emits ctx_compacting(true) -> ctx_compacting(false)
      acpEvMod2.handleUpdate(fakeAgent2, { params: { sessionId: fakeSid2, update: { sessionUpdate: 'compaction_update', status: 'in_progress' } } });
      assert.ok(emitted2.some((e) => e.t === 'ctx_compacting' && e.active === true), 'compaction_update in_progress emits ctx_compacting active=true');
      acpEvMod2.handleUpdate(fakeAgent2, { params: { sessionId: fakeSid2, update: { sessionUpdate: 'compaction_update', status: 'completed', tokensBefore: 480000, tokensAfter: 32000 } } });
      assert.ok(emitted2.some((e) => e.t === 'ctx_compacting' && e.active === false), 'compaction_update completed emits ctx_compacting active=false');
      if (sDelay._kernelCompactVerifyTimer) { clearTimeout(sDelay._kernelCompactVerifyTimer); sDelay._kernelCompactVerifyTimer = null; }

      // 11g. Silent compaction (no compaction_update): thought arrives first and freezes _acpStepFirstStreamPerf,
      // then usage_update reveals the kernel compaction drop -> step clock must be marked inexact so 55s+ compaction time is never reported as TTFT
      const fakeSid3 = 'session_silent_ttft_03';
      const silentDataDir = path.join(tmpRoot, 'silent-ttft-data');
      const silentSessDir = path.join(silentDataDir, 'kimi-home', 'sessions', fakeSid3);
      const silentMainDir = path.join(silentSessDir, 'agents', 'main');
      fs.mkdirSync(silentMainDir, { recursive: true });
      fs.writeFileSync(path.join(silentDataDir, 'kimi-home', 'session_index.jsonl'), `${JSON.stringify({ sessionId: fakeSid3, sessionDir: silentSessDir })}\n`, 'utf8');
      fs.writeFileSync(path.join(silentMainDir, 'wire.jsonl'), [
        JSON.stringify({ type: 'full_compaction.begin', ts: 1000 }),
        JSON.stringify({ type: 'context.apply_compaction', summary: 'Silent compaction summary', tokensAfter: 53985, keptUserMessageCount: 2 }),
        JSON.stringify({ type: 'full_compaction.complete', ts: 56000 }),
      ].join('\n') + '\n', 'utf8');
      const emitted3 = [];
      const sSilent = {
        id: 'k-silent-ttft-1',
        sid: fakeSid3,
        _sessionHarness: 'kimi',
        model: 'custom:test:m1',
        busy: true,
        lastCtxUsed: 525234,
        _acpStepClockExact: true,
        _acpStepStartPerf: performance.now() - 55000,
        _acpStepFirstStreamPerf: 0,
        _acpStepLastStreamPerf: 0,
        _acpStepHasStream: false,
        _acpStepHasToolEmit: false,
        _acpStepToolEmitPerf: 0,
        _acpStepBufferedToolPayload: false,
        events: [],
        compactions: [],
        sse: new Set([(ev) => emitted3.push(ev)]),
      };
      const fakeAgent3 = { harness: 'kimi', updateSink: new Map() };
      sSilent.agent = fakeAgent3;
      const acpEvMod3 = createAcpEvents(makeAcpEventsDeps({
        DATA_DIR: silentDataDir,
        resolveModelMaxContext: () => 1048576,
        panelSessions: new Map([[sSilent.id, sSilent]]),
      }));
      acpEvMod3.handleUpdate(fakeAgent3, { params: { sessionId: fakeSid3, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'after silent compact' } } } });
      assert.ok(sSilent._acpStepFirstStreamPerf > 0, 'first thought froze step first-stream perf before usage_update arrived');
      acpEvMod3.handleUpdate(fakeAgent3, { params: { sessionId: fakeSid3, update: { sessionUpdate: 'usage_update', used: 53985, size: 1048576 } } });
      assert.ok(emitted3.some((e) => e.t === 'ctx_compacted' && e.before === 525234 && e.after === 53985), 'usage_update with real ledger compaction emits ctx_compacted');
      assert.equal(sSilent._acpStepClockExact, false, 'late compaction detection marks current step clock inexact to suppress compaction-inflated TTFT');
      assert.equal(computeAcpStepReading(sSilent)?.ttftMs, null, 'contaminated compaction step emits ttftMs=null instead of bogus 55s TTFT');
      if (sSilent._kernelCompactVerifyTimer) { clearTimeout(sSilent._kernelCompactVerifyTimer); sSilent._kernelCompactVerifyTimer = null; }
      if (origAgyDataDir !== undefined) process.env.AGY_DATA_DIR = origAgyDataDir;
    }

    // Phantom ask-card claim detector + pure-code ask payload normalization, asyncOnly dispatch & ask-bridge hook
    {
      const { detectPhantomAskCardClaim, normalizeAskPayload, createSessionAskService } = await import('../../lib/session-ask.mjs');
      const { handleAskBridge } = await import('../../tools/agy-skill-hooks.mjs');
      assert.equal(detectPhantomAskCardClaim('阶段 1 已完成。\n\n请在卡片里选一下下一步安排。'), true, 'catches direct card selection prompt at end of reply');
      assert.equal(detectPhantomAskCardClaim('排查完成，已为你弹出提问卡片，请直接点选确认。'), true, 'catches claimed popped question card');
      assert.equal(detectPhantomAskCardClaim('提问卡片已弹出，请作答。'), true, 'catches card-is-open claim');
      assert.equal(detectPhantomAskCardClaim('没有卡片，直接下一步'), false, 'ignores negative mention of missing card');
      assert.equal(detectPhantomAskCardClaim('这次暂不弹提问卡片，直接继续执行。'), false, 'ignores explicit no-card statement');
      assert.equal(detectPhantomAskCardClaim('当模型在结尾写了“请在卡片里选一下”却没调用工具时，网关会自动检测并补弹。'), false, 'ignores quoted example discussing card behavior');
      assert.equal(detectPhantomAskCardClaim('修复说明：代码里匹配 `请在卡片里选` 时自动纠偏。'), false, 'ignores inline-code explanation');
      assert.equal(detectPhantomAskCardClaim('已经全部推送到 Gitee 了，工作区干净。'), false, 'ignores normal replies without card claim');

      // Stringified JSON questions / alias fields (prompt, choices, is_multi_select) are normalized instead of failing silently
      const normStr = normalizeAskPayload({
        questions: JSON.stringify([{ prompt: '选择方案', choices: ['方案 A', '方案 B'], is_multi_select: true }]),
      });
      assert.equal(normStr.isBatch, true, 'stringified JSON questions array is parsed');
      assert.equal(normStr.questions[0].question, '选择方案', 'prompt alias maps to question');
      assert.deepEqual(normStr.questions[0].options, ['方案 A', '方案 B'], 'choices alias maps to options');
      assert.equal(normStr.questions[0].multiSelect, true, 'is_multi_select maps to multiSelect');

      const normSingle = normalizeAskPayload({ title: '确认发布？', options: JSON.stringify(['确认', '取消']) });
      assert.equal(normSingle.isBatch, false, 'single question payload stays non-batch');
      assert.equal(normSingle.questions[0].question, '确认发布？', 'title alias maps to question');
      assert.deepEqual(normSingle.questions[0].options, ['确认', '取消'], 'stringified single options array is parsed');

      // asyncOnly mode dispatches ask card immediately without blocking HTTP waiter
      const emitted = [];
      const toEvs = [];
      const svc = createSessionAskService({
        CFG: { askTimeoutMs: 60000 },
        isSessionTurnActive: () => true,
        emitTo: (_s, ev) => toEvs.push(ev),
        emitSession: (_s, ev) => emitted.push(ev),
        getSessionAwaitingKind: () => 'answer',
        notifySessionsListChanged: () => {},
      });
      const asyncRes = await svc.askUserBatchInSession(
        { id: 's-async', asks: new Map(), waitingUserCount: 0 },
        [{ question: '下一步？', options: ['继续', '停止'], is_multi_select: false }],
        null,
        { asyncOnly: true },
      );
      assert.equal(asyncRes.ok, true, 'asyncOnly ask dispatch succeeds immediately');
      assert.equal(asyncRes.asyncDispatched, true, 'asyncOnly flags asyncDispatched');
      assert.equal(emitted.length, 1, 'emitted exactly one ask event');
      assert.equal(emitted[0].t, 'ask', 'emitted event has type ask');
      assert.equal(emitted[0].question, '下一步？', 'emitted ask carries question text');
      assert.equal(toEvs.some((e) => e.t === 'awaiting' && e.awaitingKind === 'answer'), true, 'emits awaiting=answer state');

      // PreToolUse ask-bridge intercepts built-in ask_question and forwards to /_internal/ask with asyncOnly=true
      const posted = [];
      const hookOut = await handleAskBridge({
        toolName: 'ask_question',
        conversationId: 'conv-missing',
        toolInput: { questions: [{ question: '要继续吗？', options: ['继续', '取消'], is_multi_select: true }] },
      }, tmpRoot, {
        postAsk: async (body) => {
          posted.push(body);
          // First call with unmatched session fails, fallback without session succeeds
          if (body.session) return { ok: false, error: '当前没有进行中的回合' };
          return { ok: true, asyncDispatched: true, askIds: ['a1'] };
        },
      });
      assert.equal(posted.length, 2, 'retries without session when conversationId does not match yet');
      assert.equal(posted[0].asyncOnly, true, 'ask-bridge posts with asyncOnly=true');
      assert.equal(posted[1].session, undefined, 'fallback retry drops unmatched session');
      assert.equal(hookOut.decision, 'block', 'blocks native headless ask_question after dispatching web card');
      assert.ok(hookOut.reason.includes('网页端真实交互卡片'), 'informs model that web card is already open');
    }

    // 7) Review annotations persistence, prompt formatting, CRUD routes & revert recovery
    {
      const ann = normalizeReviewAnnotation({ quote: '这段边界没处理', note: '补齐空数组和超时判断', prefix: '前文', suffix: '后文', turnIndex: 2, msgTextHash: 'abcd1234' });
      assert.ok(ann?.id?.startsWith('ann_'), 'normalizes annotation with stable id');
      assert.equal(normalizeReviewAnnotation({ quote: '只有引文', note: '   ' }), null, 'rejects empty note');
      const pack = normalizeReviewPack({ summary: '整体再收紧一点', items: [ann] });
      assert.ok(pack && pack.items.length === 1 && pack.summary === '整体再收紧一点', 'normalizes reviewPack');
      const promptTxt = buildReviewRejectionPrompt(pack);
      assert.ok(promptTxt.includes('做了 1 处批注并打回修改') && promptTxt.includes('总体要求：整体再收紧一点') && promptTxt.includes('> 这段边界没处理') && promptTxt.includes('意见：补齐空数组和超时判断'), 'formats structured rejection prompt inline');

      const revSessDir = path.join(tmpRoot, 'review-sessions');
      fs.mkdirSync(revSessDir, { recursive: true });
      const revStore = createSessionStore(makeSessionStoreDeps(tmpRoot, {
        SESSIONS_DIR: revSessDir, settings: { cwd: tmpRoot }, isSessionTurnActive: () => false, resolveModelMaxContext: () => 200000,
      }));
      const fakeSess = {
        id: '11111111-1111-4111-8111-111111111111',
        sid: null,
        cwd: tmpRoot,
        title: '批注测试',
        events: [{ t: 'user', msgId: 'm1', text: 'hi', ts: Date.now() }],
        userLog: ['hi'],
        compactions: [],
        steps: [],
        queue: [],
        subagents: new Map(),
        asks: new Map(),
        sse: new Set(),
        reviewAnnotations: [ann],
        reviewSummary: '按批注改',
        _eventsLoaded: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const serialized = revStore.serializeSessionBody(fakeSess);
      assert.equal(serialized.reviewAnnotations.length, 1, 'session body persists reviewAnnotations');
      assert.equal(serialized.reviewSummary, '按批注改', 'session body persists reviewSummary');
      fs.writeFileSync(path.join(revSessDir, `${fakeSess.id}.json`), JSON.stringify(serialized), 'utf8');
      const reloaded = { ...fakeSess, events: [], reviewAnnotations: [], reviewSummary: '', _eventsLoaded: false };
      revStore.ensureSessionLoaded(reloaded);
      assert.equal(reloaded.reviewAnnotations.length, 1, 'ensureSessionLoaded restores reviewAnnotations');
      assert.equal(reloaded.reviewAnnotations[0].note, '补齐空数组和超时判断', 'restored annotation note matches');
      assert.equal(reloaded.reviewSummary, '按批注改', 'ensureSessionLoaded restores reviewSummary');

      // Test /annotations CRUD + prompt auto-clear + revert auto-restore
      const { createSessionActionRoutes } = await import('../../lib/routes-session-actions.mjs');
      const emittedTo = [];
      const launched = [];
      const sMap = new Map([[reloaded.id, reloaded]]);
      const { handleSessionAction } = createSessionActionRoutes(makeSessionActionRoutesDeps({
        SESSIONS_DIR: revSessDir, validCwd: () => true, settings: { cwd: tmpRoot, account: {} },
        panelSessions: sMap, ensureSessionLoaded: revStore.ensureSessionLoaded,
        emitTo: (_s, ev) => emittedTo.push(ev),
        emitSession: (s, ev) => { s.events.push(ev); emittedTo.push(ev); },
        getSessionAwaitingKind: () => '',
        summary: (s) => ({ id: s.id, title: s.title, lastCtxUsed: s.lastCtxUsed || 0, eventSeq: s._eventSeq || 0 }),
        isSessionTurnActive: () => false, isSessionTaskBusy: () => false,
        launchSessionTurn: (s, item) => {
          launched.push(item);
          s.events.push({ t: 'user', msgId: item.id, text: item.text, reviewPack: item.reviewPack, ts: Date.now() });
          s.userLog.push(item.text);
        },
      }));
      const { Readable } = await import('node:stream');
      const callAct = async (method, action, bodyObj, qs = '') => {
        const raw = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
        const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
        req.method = method;
        req.headers = { 'content-type': 'application/json' };
        let status = 200;
        let out = '';
        const res = {
          headersSent: false,
          writableEnded: false,
          writeHead(code) { status = code; this.headersSent = true; },
          end(chunk = '') { out += String(chunk); this.writableEnded = true; },
        };
        const url = new URL(`http://127.0.0.1/api/session/${reloaded.id}/${action}${qs}`);
        await handleSessionAction(req, res, url, reloaded, action);
        return { status, json: out ? JSON.parse(out) : null };
      };

      const g1 = await callAct('GET', 'annotations');
      assert.equal(g1.status, 200);
      assert.equal(g1.json.annotations.length, 1, 'GET annotations returns persisted item');

      const p1 = await callAct('POST', 'annotations', { quote: '第二处问题', note: '改成异步流式' });
      assert.equal(p1.status, 200);
      assert.equal(p1.json.annotations.length, 2, 'POST annotations appends second item');
      assert.ok(emittedTo.some((e) => e.t === 'review_annotations' && e.annotations.length === 2), 'POST broadcasts SSE review_annotations');

      const u1 = await callAct('PATCH', 'annotations', { summary: '两处一起改' });
      assert.equal(u1.status, 200);
      assert.equal(u1.json.summary, '两处一起改', 'PATCH updates summary');

      const pr1 = await callAct('POST', 'prompt', { reviewPack: { summary: '两处一起改', items: reloaded.reviewAnnotations } });
      assert.equal(pr1.status, 200);
      assert.equal(launched.length, 1, 'prompt with reviewPack launches turn');
      assert.ok(launched[0].text.includes('做了 2 处批注并打回修改'), 'backend auto-builds rejection prompt text when omitted');
      assert.equal(reloaded.reviewAnnotations.length, 0, 'sending reviewPack clears persisted draft annotations');
      assert.equal(reloaded.reviewSummary, '', 'sending reviewPack clears persisted summary');

      const rev1 = await callAct('POST', 'revert', { msgId: launched[0].id });
      assert.equal(rev1.status, 200);
      assert.equal(rev1.json.restoredText, '', 'reverting rejection card does not pollute regular composer text');
      assert.equal(rev1.json.restoredReviewPack.items.length, 2, 'reverting rejection card returns restoredReviewPack');
      assert.equal(reloaded.reviewAnnotations.length, 2, 'reverting rejection card restores persisted annotations');
      assert.equal(reloaded.reviewSummary, '两处一起改', 'reverting rejection card restores persisted summary');

      const d1 = await callAct('DELETE', 'annotations', undefined, `?id=${encodeURIComponent(p1.json.annotation.id)}`);
      assert.equal(d1.status, 200);
      assert.equal(d1.json.annotations.length, 1, 'DELETE ?id removes single annotation');
      const d2 = await callAct('DELETE', 'annotations', undefined, '?all=1');
      assert.equal(d2.status, 200);
      assert.equal(d2.json.annotations.length, 0, 'DELETE ?all=1 clears all annotations');
    }
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}

export async function runPrecisionDualCliRootFixChecks() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-precision-dual-'));
  try {
    // 13. Dual-CLI precision audit root-fix regressions
    {
      const { detectKernelCompactionEvent } = await import('../../lib/acp-telemetry.mjs');
      const { diffLineStats } = await import('../../lib/line-diff.mjs');
      const { createSensitivePathChecker } = await import('../../lib/fs-attachment-utils.mjs');
      const { resolveSpawnCommand } = await import('../../lib/util.mjs');
      const { createTurnCheckpointStore, isReadOnlyShellCommand, analyzeTurnToolEvents } = await import('../../lib/turn-checkpoint.mjs');
      const { clearCliContextLedgerCache, inspectCliContextLedger } = await import('../../lib/cli-context-ledger.mjs');
      const { createSubagentRuntime } = await import('../../lib/subagent-runtime.mjs');

      // 13a. Compaction event rejects after >= before even when allowEqualOrLedgerAfter=true
      const badCompEv = detectKernelCompactionEvent(
        { id: 'cmp-grow', sid: 'sid-grow', model: 'gemini-4-neon-high', compactions: [] },
        {
          beforeUsed: 100000,
          afterUsed: 0,
          size: 1000000,
          allowEqualOrLedgerAfter: true,
          readLedgerMarker: () => ({ marker: 'agy:1:abc', reportedUsed: 120000, compactionTokens: 120000 }),
        },
      );
      assert.equal(badCompEv, null, 'detectKernelCompactionEvent never emits a growing compaction card (after >= before)');

      // 13b. Large >12k-line anchorless block-swap flags approximate:true in JS diff, and turn-checkpoint upgrades via exact git numstat
      const halfA = Array.from({ length: 7500 }, (_, i) => `row_a_${i % 3}`).join('\n') + '\n';
      const halfB = Array.from({ length: 7500 }, (_, i) => `row_b_${i % 3}`).join('\n') + '\n';
      const jsBig = diffLineStats(halfA + halfB, halfB + halfA);
      assert.equal(jsBig.approximate, true, '15k-line anchorless block-swap sets approximate:true in JS fallback');
      const cpWs = path.join(tmpRoot, 'cp-big-ws');
      const cpData = path.join(tmpRoot, 'cp-big-data');
      fs.mkdirSync(cpWs, { recursive: true });
      const bigFile = path.join(cpWs, 'big.txt');
      const utf16File = path.join(cpWs, 'script.ps1');
      const over2MbFile = path.join(cpWs, 'huge.log');
      fs.writeFileSync(bigFile, halfA + halfB, 'utf8');
      fs.writeFileSync(utf16File, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Write-Host "a"\r\nWrite-Host "b"\r\n', 'utf16le')]));
      fs.writeFileSync(over2MbFile, 'x'.repeat(2 * 1024 * 1024 + 512), 'utf8');
      const cpStore = createTurnCheckpointStore({ DATA_DIR: cpData, log: () => {} });
      const h = await cpStore.beginTurnCheckpoint({ sessionId: 's-cp-1', turnMsgId: 'm1', cwd: cpWs });
      cpStore.recordPreWrite(h, bigFile);
      cpStore.recordPreWrite(h, utf16File);
      cpStore.recordPreWrite(h, over2MbFile);
      fs.writeFileSync(bigFile, halfB + halfA, 'utf8');
      fs.writeFileSync(utf16File, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Write-Host "a"\r\nWrite-Host "c"\r\nWrite-Host "d"\r\n', 'utf16le')]));
      fs.writeFileSync(over2MbFile, 'y'.repeat(2 * 1024 * 1024 + 512), 'utf8');
      const cpSum = await cpStore.finalizeTurnCheckpoint(h, { toolFiles: [bigFile, utf16File, over2MbFile], scanWorkspace: false });
      const bigRow = cpSum.files.find((f) => f.path === 'big.txt');
      const utfRow = cpSum.files.find((f) => f.path === 'script.ps1');
      assert.ok(bigRow && !bigRow.approximate && bigRow.added > 0 && bigRow.removed > 0, `turn-checkpoint upgrades >12k-line diff via git numstat (${JSON.stringify(bigRow)})`);
      assert.ok(utfRow && !utfRow.binary && utfRow.added === 2 && utfRow.removed === 1, `UTF-16LE BOM file counted as exact text (${JSON.stringify(utfRow)})`);
      const restoreRes = cpStore.restoreTurnCheckpoints({ sessionId: 's-cp-1', checkpointIds: [cpSum.id] });
      assert.equal(restoreRes.ok, false, 'restore reports ok:false when >2MB unrestorable file was skipped');
      assert.ok(restoreRes.skipped.some((sk) => sk.path === 'huge.log'), 'restore skipped list includes >2MB unrestorable file');

      // 13c. Read-only shell analyzer rejects mutating flags and does not skip failed commands
      assert.equal(isReadOnlyShellCommand('find . -name "*.tmp" -delete'), false, 'find -delete is not read-only');
      assert.equal(isReadOnlyShellCommand('find . -exec rm {} +'), false, 'find -exec is not read-only');
      assert.equal(isReadOnlyShellCommand('sort -o out.txt in.txt'), false, 'sort -o is not read-only');
      assert.equal(isReadOnlyShellCommand('git diff --output=a.patch'), false, 'git diff --output is not read-only');
      const failedShellAct = analyzeTurnToolEvents([
        { t: 'tool', id: 't-fail-1', kind: 'execute', status: 'failed', rawInput: { command: 'node mutate.js' } },
      ]);
      assert.equal(failedShellAct.needsWorkspaceScan, true, 'failed mutating shell command still triggers workspace scan');

      // 13d. Windows NTFS ADS bypass blocked & trailing backslash escaped
      const isSens = createSensitivePathChecker(path.join(tmpRoot, 'sec-data'));
      assert.equal(isSens(path.join(tmpRoot, 'sec-data', '.internal-token::$DATA')), true, 'Windows NTFS ADS .internal-token::$DATA is blocked');
      if (process.platform === 'win32') {
        const spec = resolveSpawnCommand('kimi.cmd', ['C:\\foo bar\\']);
        assert.ok(spec.args.join(' ').includes('"C:\\foo bar\\\\"'), `escapeCmdArg doubles trailing backslash (${spec.args.join(' ')})`);
      }

      // 13e. Token ledger deduplicates multi-step Kimi turns via turnId
      const dedupLedger = createTokenLedger(makeTokenLedgerDeps(path.join(tmpRoot, 'dedup-ledger.json')));
      const nowMs = Date.now();
      for (let i = 1; i <= 5; i += 1) {
        dedupLedger.recordTokenUsage({
          id: `kimi-step:s1:st-${i}`,
          turnId: 'main:s1:turn-1',
          sessionId: 's1',
          model: 'custom:p1:kimi-k2',
          source: 'main',
          ts: nowMs + i,
          usage: { inputTokens: 100, outputTokens: 50 },
        });
      }
      const dedupStats = dedupLedger.buildGatewayUsageStats();
      assert.equal(dedupStats.turns, 1, '5 Kimi steps sharing one turnId count as 1 turn');
      assert.equal(dedupStats.totalTokens, 750, 'all 5 step tokens are summed accurately');

      // 13f. Kimi compaction marker stays stable across cache clear (cold vs incremental read)
      const kimiDataDir = path.join(tmpRoot, 'kimi-marker-data');
      const kimiWireFile = path.join(kimiDataDir, 'kimi-home', 'sessions', 'hash1', 'session_mark1', 'agents', 'main', 'wire.jsonl');
      fs.mkdirSync(path.dirname(kimiWireFile), { recursive: true });
      const kLine1 = JSON.stringify({ type: 'context.apply_compaction', tokensAfter: 8000, contextSummary: 'sum-1' }) + '\n';
      const kLine2 = JSON.stringify({ type: 'context.apply_compaction', tokensAfter: 9000, contextSummary: 'sum-2' }) + '\n';
      fs.writeFileSync(kimiWireFile, kLine1, 'utf8');
      clearCliContextLedgerCache();
      const estFn = (t) => Math.ceil(String(t || '').length / 3);
      inspectCliContextLedger({ harness: 'kimi', cliSessionId: 'session_mark1', dataDir: kimiDataDir, estimateTokens: estFn });
      fs.appendFileSync(kimiWireFile, kLine2, 'utf8');
      const incSnap = inspectCliContextLedger({ harness: 'kimi', cliSessionId: 'session_mark1', dataDir: kimiDataDir, estimateTokens: estFn });
      clearCliContextLedgerCache();
      const coldSnap = inspectCliContextLedger({ harness: 'kimi', cliSessionId: 'session_mark1', dataDir: kimiDataDir, estimateTokens: estFn });
      assert.ok(incSnap && coldSnap && incSnap.lastCompactionMarker, 'Kimi compaction ledger returns non-empty marker');
      assert.equal(incSnap.lastCompactionMarker, coldSnap.lastCompactionMarker, 'Kimi compaction marker is identical across incremental and cold reads');

      // 13g. Subagent runtime has no concurrency cap (can spawn >8 concurrent subagents)
      const uncapSub = createSubagentRuntime(makeSubagentRuntimeDeps({
        DATA_DIR: tmpRoot, CFG: {}, settings: { cwd: tmpRoot, customProviders: [] },
        getAgent: () => new Promise(() => {}), requestSessionNew: () => new Promise(() => {}),
        countRunningSubagents: (ps) => [...(ps.subagents?.values() || [])].filter((x) => x.status === 'running').length,
      }));
      const uncapParent = { id: 'p-uncap', cwd: tmpRoot, model: 'gemini-4-neon', mode: 'auto', events: [], subagents: new Map() };
      const longPrompt = 'A'.repeat(30000);
      const { sub: longSub } = uncapSub.spawnSubagent(uncapParent, { description: 'long-prompt', prompt: longPrompt });
      assert.equal(longSub.prompt.length, 30000, 'subagent prompt is not truncated at 24000 chars');
      for (let i = 0; i < 9; i += 1) {
        uncapSub.spawnSubagent(uncapParent, { description: `t-${i}`, prompt: 'hi' });
      }
      assert.equal(uncapParent.subagents.size, 10, 'subagent spawning has no 8-concurrent cap');
      for (const id of [...uncapParent.subagents.keys()]) {
        uncapSub.stopSubagent(uncapParent, id, 'cleanup', { forceSettle: true });
      }

      // 13h. Session auto-title strips gateway system suffixes & replay headers
      assert.equal(sanitizeSessionTitle('修掉\n\n[模块索引同步] 当前工作区存在 MODULE_INDEX.md', 28), '修掉');
      assert.equal(sanitizeSessionTitle('排查报错 [交互式提问卡片] 当需要向用户澄清', 80), '排查报错');
      assert.equal(sanitizeSessionTitle('[系统已自动读取历史会话]\n[当前用户输入]\n确认卡住原因\n[默认子代理路由] 常规任务', 28), '确认卡住原因');
      assert.equal(sanitizeSessionTitle('[模块索引同步] 当前工作区存在 MODULE_INDEX.md', 80), '');
      assert.equal(sanitizeSessionTitle('[BUG] 登录页报错', 28), '[BUG] 登录页报错');
    }
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}

export async function runPrecisionAuditDeepHardeningChecks() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-precision-deep-'));
  try {
    {
      const { createTurnCheckpointStore } = await import('../../lib/turn-checkpoint.mjs');
      const cpStore = createTurnCheckpointStore({ DATA_DIR: path.join(tmpRoot, 'cp-atom-data'), log: () => {} });

      // 14. Comprehensive audit root-cause regression checks (timeouts, Kimi lifecycle, headers, checkpoints, ledger, registry, ask-mcp)
      // 14a. acpRequest / installAcpRequestTimeout enforces real SDK cancellationSignal + stopWaitingOnCancel timeout
      const { installAcpRequestTimeout, isTransientPromptError } = await import('../../lib/acp-process-pool.mjs');
      let seenStopWaiting = false;
      let seenAborted = false;
      const fakeConnAgent = {
        request(_method, _params, opts) {
          seenStopWaiting = Boolean(opts?.stopWaitingOnCancel);
          return new Promise((_resolve, reject) => {
            opts?.cancellationSignal?.addEventListener('abort', () => {
              seenAborted = true;
              reject(new Error('cancelled'));
            }, { once: true });
          });
        },
      };
      installAcpRequestTimeout(fakeConnAgent);
      const tReqStart = Date.now();
      await assert.rejects(
        () => fakeConnAgent.request('session/new', {}, { timeout: 60 }),
        (err) => err?.code === 'ACP_TIMEOUT',
        'installAcpRequestTimeout rejects hanging request with ACP_TIMEOUT',
      );
      assert.ok(seenStopWaiting && seenAborted && (Date.now() - tReqStart) < 1000, 'timeout fires via SDK cancellationSignal + stopWaitingOnCancel');
      assert.equal(isTransientPromptError(new Error('Invalid model configuration: worker process terminated')), false, 'does not retry generic terminated config errors');
      assert.equal(isTransientPromptError(new Error('HTTP 429 Too Many Requests: rate limit')), false, 'does not stack outer full-turn retry on HTTP 429');
      assert.equal(isTransientPromptError(new Error('socket hang up (ECONNRESET)')), true, 'still classifies genuine ECONNRESET as transient');

      // 14b. Kimi config.toml 5-minute MCP timeout (300000ms), DEL escaping, full_compaction.cancel & line-aligned wire offset
      const {
        KIMI_MCP_TOOL_TIMEOUT_MS,
        buildKimiConfigToml,
        createFileChangeNotifier,
        getKimiWireFileSize,
        readKimiCompactionDeltaFromOffset,
        waitForKimiWireLifecycle,
      } = await import('../../lib/kimi-config.mjs');
      assert.equal(KIMI_MCP_TOOL_TIMEOUT_MS, 300000, 'Kimi MCP tool timeout is 5 minutes (300000ms)');
      const kimiCfg = buildKimiConfigToml({
        settings: {
          customProviders: [{
            id: 'p_reg', name: 'Kimi Reg', type: 'openai',
            baseUrl: 'https://api.moonshot.cn/v1',
            apiKey: `sk-abc${String.fromCharCode(0x7f)}def`,
            models: [{ id: 'k3.2-flash', displayName: 'K3.2 Flash', maxContextSize: 256000 }],
          }],
        },
      });
      assert.ok(kimiCfg.content.includes('[mcp]\ntool_timeout_ms = 300000'), 'buildKimiConfigToml emits 5-minute [mcp] tool_timeout_ms');
      assert.ok(kimiCfg.content.includes('\\u007f') && !kimiCfg.content.includes(String.fromCharCode(0x7f)), 'buildKimiConfigToml escapes U+007F DEL control character');

      const kRegDir = path.join(tmpRoot, 'kimi-reg-data');
      const kRegSid = 'session_reg_cancel_1';
      const kRegWire = path.join(kRegDir, 'kimi-home', 'sessions', 'h_reg', kRegSid, 'agents', 'main', 'wire.jsonl');
      fs.mkdirSync(path.dirname(kRegWire), { recursive: true });
      const completeLine = JSON.stringify({ type: 'full_compaction.begin', ts: 1 }) + '\n';
      const partialTail = '{"type":"usage.record","usage":{"inputOther":50';
      fs.writeFileSync(kRegWire, completeLine + partialTail, 'utf8');
      assert.equal(getKimiWireFileSize(kRegDir, kRegSid), Buffer.byteLength(completeLine, 'utf8'), 'getKimiWireFileSize aligns back to newline boundary on partial tail');
      fs.writeFileSync(kRegWire, completeLine + JSON.stringify({ type: 'full_compaction.cancel', reason: 'user cancelled' }) + '\n', 'utf8');
      const cancelDelta = readKimiCompactionDeltaFromOffset(kRegDir, kRegSid, 0);
      assert.equal(cancelDelta.begun, true);
      assert.ok(cancelDelta.failed.includes('user cancelled'), 'readKimiCompactionDeltaFromOffset recognizes full_compaction.cancel');

      // 14c. waitForKimiWireLifecycle: normal turn avoids 4s fake wait; tool turn catches 25ms delayed turn-1 continuation
      const kNormalSid = 'session_reg_normal_1';
      const kNormalWire = path.join(kRegDir, 'kimi-home', 'sessions', 'h_reg', kNormalSid, 'agents', 'main', 'wire.jsonl');
      fs.mkdirSync(path.dirname(kNormalWire), { recursive: true });
      fs.writeFileSync(kNormalWire, JSON.stringify({ type: 'turn.prompt', promptId: 'pn1' }) + '\n', 'utf8');
      setTimeout(() => {
        fs.appendFileSync(kNormalWire, JSON.stringify({ type: 'prompt.completed', promptId: 'pn1' }) + '\n', 'utf8');
      }, 40);
      let normalWaitDetails = 0;
      const tNormStart = Date.now();
      const normRes = await waitForKimiWireLifecycle({
        dataDir: kRegDir,
        cursor: { sid: kNormalSid, offset: 0 },
        hadTools: false,
        settleWindowMs: 1200,
        onWaitDetail: () => { normalWaitDetails += 1; },
      });
      assert.equal(normRes.waited, false, 'normal turn with 40ms wire flush lag does not falsely report background wait');
      assert.equal(normalWaitDetails, 0, 'normal turn does not emit fake wakeup detail');
      assert.ok((Date.now() - tNormStart) < 500, 'normal turn finishes rapidly without 3.5s settle delay');

      const kContSid = 'session_reg_cont_1';
      const kContWire = path.join(kRegDir, 'kimi-home', 'sessions', 'h_reg', kContSid, 'agents', 'main', 'wire.jsonl');
      fs.mkdirSync(path.dirname(kContWire), { recursive: true });
      fs.writeFileSync(
        kContWire,
        JSON.stringify({ type: 'turn.prompt', promptId: 'pc0' }) + '\n'
          + JSON.stringify({ type: 'prompt.completed', promptId: 'pc0' }) + '\n',
        'utf8',
      );
      setTimeout(() => {
        fs.appendFileSync(kContWire, JSON.stringify({ type: 'turn.prompt', promptId: 'pc1' }) + '\n', 'utf8');
      }, 30);
      setTimeout(() => {
        fs.appendFileSync(kContWire, JSON.stringify({ type: 'prompt.completed', promptId: 'pc1' }) + '\n', 'utf8');
      }, 110);
      let sawTurn1 = false;
      await waitForKimiWireLifecycle({
        dataDir: kRegDir,
        cursor: { sid: kContSid, offset: 0 },
        hadTools: true,
        settleWindowMs: 120,
        pollIntervalMs: 40,
        wirePollMinMs: 20,
        onProgress: ({ delta }) => {
          if (delta.startedPromptIds.includes('pc1')) sawTurn1 = true;
        },
      });
      assert.equal(sawTurn1, true, 'tool turn micro-confirm window catches 30ms delayed turn-1 continuation before session/close');

      // 14c-2. createFileChangeNotifier wakes promptly on file append without waiting for 5s fallback timer
      const watchTarget = path.join(kRegDir, 'watch-probe.jsonl');
      fs.writeFileSync(watchTarget, '{"step":0}\n', 'utf8');
      const tWatchStart = Date.now();
      let watchFired = false;
      await new Promise((resolve) => {
        const notifier = createFileChangeNotifier(watchTarget, () => {
          watchFired = true;
          notifier.close();
          resolve();
        }, { fallbackMs: 5000, debounceMs: 10 });
        setTimeout(() => {
          fs.appendFileSync(watchTarget, '{"step":1}\n', 'utf8');
        }, 30);
        setTimeout(() => {
          notifier.close();
          resolve();
        }, 1500);
      });
      assert.equal(watchFired, true, 'createFileChangeNotifier fires on file append');
      assert.ok((Date.now() - tWatchStart) < 1000, 'createFileChangeNotifier wakes via fs.watch well before 5s fallback');

      // 14d. customProviders[].headers masked in publicSettings & plan_decision validates approvalId before exiting plan mode
      const { createKeystoreSettings } = await import('../../lib/keystore-settings.mjs');
      const ksDir = path.join(tmpRoot, 'ks-headers-data');
      fs.mkdirSync(ksDir, { recursive: true });
      const ksReg = createKeystoreSettings({
        DATA_DIR: ksDir,
        SETTINGS_FILE: path.join(ksDir, 'settings.json'),
        ROOT_DIR,
        log: () => {},
        normalizeGooglePlanName: (x) => x,
        getOpenUpstreamStream: () => null,
      });
      ksReg.settings.customProviders = [{
        id: 'p_hdr', name: 'HdrProv', type: 'openai', baseUrl: 'https://example.test/v1',
        apiKey: 'sk-secret-9999',
        headers: { Authorization: 'Bearer super-secret-token-4321' },
        models: [{ id: 'm1', displayName: 'M1' }],
      }];
      const pubKs = ksReg.publicSettings();
      assert.equal(pubKs.customProviders[0].headers?.Authorization, '••••4321', 'publicSettings masks customProviders[].headers');
      assert.ok(!JSON.stringify(pubKs).includes('super-secret-token'), 'plaintext provider header secret never leaks via publicSettings');

      // 14e. Checkpoint atomic pre-validation & post-turn manual edit conflict protection
      const atomDir = path.join(tmpRoot, 'cp-atom-ws');
      fs.mkdirSync(atomDir, { recursive: true });
      const atomFile = path.join(atomDir, 'a.txt');
      fs.writeFileSync(atomFile, 'before-turn', 'utf8');
      const atomH = await cpStore.beginTurnCheckpoint({ sessionId: 'sess-atom', cwd: atomDir, turnIndex: 1 });
      cpStore.recordPreWrite(atomH, atomFile);
      fs.writeFileSync(atomFile, 'after-turn', 'utf8');
      const atomFin = await cpStore.finalizeTurnCheckpoint(atomH, { toolFiles: [atomFile], scanWorkspace: false });
      assert.ok(atomFin?.id);
      // User edits a.txt manually after turn finished -> revert without force must detect conflict and preserve manual edit
      fs.writeFileSync(atomFile, 'user-manual-edit', 'utf8');
      const conflictRes = cpStore.restoreTurnCheckpoint({ sessionId: 'sess-atom', checkpointId: atomFin.id });
      assert.equal(conflictRes.ok, false, 'revert refuses to overwrite post-turn manual edit without force');
      assert.equal(conflictRes.conflict, true, 'revert reports conflict:true');
      assert.equal(fs.readFileSync(atomFile, 'utf8'), 'user-manual-edit', 'manual edit remains intact on conflict');
      const forceRes = cpStore.restoreTurnCheckpoint({ sessionId: 'sess-atom', checkpointId: atomFin.id, force: true });
      assert.equal(forceRes.ok, true, 'revert succeeds when force:true is explicitly passed');
      assert.equal(fs.readFileSync(atomFile, 'utf8'), 'before-turn', 'force revert restores pre-turn bytes');
      // Atomic pre-validation: checkpoint with 1 normal file + 1 unrestorable file writes ZERO files on failure
      fs.writeFileSync(atomFile, 'keep-me-atomic', 'utf8');
      const badCpDir = path.join(cpStore.CHECKPOINTS_ROOT, 'sess-atom');
      fs.mkdirSync(badCpDir, { recursive: true });
      const badCpPath = path.join(badCpDir, 'cp_atomic_fail.json');
      fs.writeFileSync(badCpPath, JSON.stringify({
        id: 'cp_atomic_fail',
        sessionId: 'sess-atom',
        baseDir: atomDir,
        files: [{ path: 'a.txt', existed: true, encoding: 'utf8', content: 'should-not-write' }],
        unrestorableFiles: [{ path: 'huge.bin', reason: '文件超过 2MB 未备份快照' }],
      }), 'utf8');
      const atomFail = cpStore.restoreTurnCheckpoint({ sessionId: 'sess-atom', checkpointId: 'cp_atomic_fail' });
      assert.equal(atomFail.ok, false);
      assert.equal(atomFail.partial, false, 'atomic pre-validation reports partial:false');
      assert.equal(fs.readFileSync(atomFile, 'utf8'), 'keep-me-atomic', 'normal file untouched when another file in checkpoint is unrestorable');

      // 14f. Token ledger: live session marked migrated (no restart double count), main duplicate dedupe, model space/hyphen unification & smoke UUID filter
      const ledFile14 = path.join(tmpRoot, 'ledger-14.json');
      const sess14 = {
        id: 'sess-led-14',
        cwd: tmpRoot,
        model: 'custom:p_gone:k3.2-flash',
        events: [{ t: 'done', ts: 1735500000000, model: 'custom:p_gone:k3.2-flash', usage: { inputTokens: 100, outputTokens: 50 } }],
        usageTotals: { inputTokens: 100, outputTokens: 50 },
      };
      const led14 = createTokenLedger(makeTokenLedgerDeps(ledFile14, {
        panelSessions: new Map([[sess14.id, sess14]]),
        settings: { cwd: tmpRoot, customProviders: [] },
      }));
      led14.recordTokenUsage({
        id: `main:${sess14.id}:msg-1`,
        turnId: `main:${sess14.id}:msg-1`,
        sessionId: sess14.id,
        cwd: tmpRoot,
        model: 'custom:p_gone:k3.2-flash',
        ts: 1735500000000,
        usage: { inputTokens: 100, outputTokens: 50 },
      }, true);
      led14.persistTokenUsageLedger();
      // Reload and run importHistoricalTokenUsage as if gateway restarted -> must NOT double count!
      const led14Reload = createTokenLedger(makeTokenLedgerDeps(ledFile14, {
        panelSessions: new Map([[sess14.id, sess14]]),
        settings: { cwd: tmpRoot, customProviders: [] },
      }));
      led14Reload.importHistoricalTokenUsage();
      assert.equal(led14Reload.buildGatewayUsageStats().totalTokens, 150, 'live session is not double-counted after restart import');
      assert.equal(led14Reload.usageModelMeta('custom:p_gone:k3.2 flash').canonicalId, led14Reload.usageModelMeta('custom:p_gone:k3.2-flash').canonicalId, 'space and hyphen variants unify to same canonical model key');
      assert.equal(led14Reload.usageModelMeta('custom:p_gone:k3.2-flash').category, 'kimi', 'deleted provider k3.2-flash stays categorized as kimi');
      const smokeMergeRes = led14Reload.mergeExternalTokenRecords([{
        id: 'remote-smoke-1', sessionId: '11111111-2222-4333-8444-555555555555',
        cwd: 'C:\\WINDOWS\\TEMP\\agy-smoke-xyz', model: 'gemini-4-hydrogen',
        ts: Date.now(), inputTokens: 999, outputTokens: 111,
      }], { localDeviceId: 'dev-local' });
      assert.equal(smokeMergeRes.added, 0, 'mergeExternalTokenRecords drops remote smoke-test fixture UUID records');

      // 14g. internal-client rejects on premature HTTP response close; extension-registry fail-closed & disabled getInstance
      const httpMod = await import('node:http');
      const { postInternalJson } = await import('../../lib/internal-client.mjs');
      const tokDataDir = path.join(tmpRoot, 'int-tok-data');
      fs.mkdirSync(tokDataDir, { recursive: true });
      fs.writeFileSync(path.join(tokDataDir, '.internal-token'), 'tok-123', 'utf8');
      const abortSrv = httpMod.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' });
        res.write('{"partial":');
        setTimeout(() => res.destroy(), 20);
      });
      await new Promise((r) => abortSrv.listen(0, '127.0.0.1', r));
      const prevDataEnv = process.env.AGY_ACP_DATA_DIR;
      process.env.AGY_ACP_DATA_DIR = tokDataDir;
      try {
        await assert.rejects(
          () => postInternalJson({ port: abortSrv.address().port, apiPath: '/_internal/test', payload: {}, timeoutMs: 3000 }),
          /提前关闭|中断|aborted|ECONNRESET|socket hang up/i,
          'postInternalJson rejects promptly when response stream closes prematurely',
        );
      } finally {
        if (prevDataEnv === undefined) delete process.env.AGY_ACP_DATA_DIR;
        else process.env.AGY_ACP_DATA_DIR = prevDataEnv;
        await new Promise((r) => abortSrv.close(r));
      }

      const { createExtensionRegistry } = await import('../../lib/extension-registry.mjs');
      let disabledInitCalled = false;
      const extReg14 = createExtensionRegistry({ ctx: { settings: {} }, log: () => {} });
      extReg14.register({ id: 'throw-ext', enabled: () => { throw new Error('boom'); }, init: () => ({ ok: true }) });
      extReg14.register({ id: 'off-ext', enabled: () => false, init: () => { disabledInitCalled = true; return { ok: true }; } });
      assert.equal(extReg14.get('throw-ext').enabled, false, 'extension enabled() throwing fails closed (false)');
      assert.equal(extReg14.getInstance('off-ext'), null, 'getInstance returns null for disabled extension');
      assert.equal(disabledInitCalled, false, 'getInstance does not initialize disabled extension');

      // 14h. Plugin slug unification, corrupt session readSessionContext error, ask-mcp parseArgs & fmtCount boundary
      const { normalizeExternalPluginSlug } = await import('../../lib/optional-modules.mjs');
      assert.equal(normalizeExternalPluginSlug('../../evil-plugin'), 'evil-plugin', 'normalizeExternalPluginSlug strips traversal dots/slashes consistently');

      const badSessDir = path.join(tmpRoot, 'corrupt-sess-dir');
      fs.mkdirSync(badSessDir, { recursive: true });
      const badSessId = '99999999-9999-4999-8999-999999999999';
      fs.writeFileSync(path.join(badSessDir, `${badSessId}.json`), '{broken json', 'utf8');
      const badStore = createSessionStore(makeSessionStoreDeps(tmpRoot, {
        BOOT_ID: 'b14', SESSIONS_FILE: path.join(tmpRoot, 'bad-s.json'), SESSIONS_INDEX_FILE: path.join(tmpRoot, 'bad-idx.json'),
        SESSIONS_DIR: badSessDir, settings: { cwd: tmpRoot }, isSessionTaskBusy: () => false,
      }));
      badStore.panelSessions.set(badSessId, { id: badSessId, cwd: tmpRoot, events: [], _eventsLoaded: false });
      const badRead = badStore.readSessionContext(badSessId);
      assert.equal(badRead.ok, false, 'readSessionContext returns ok:false on corrupt session JSON instead of empty ok:true');

      const fmtSrc = fs.readFileSync(path.join(ROOT_DIR, 'public', 'shared', '00-format-catalog.js'), 'utf8');
      const vmMod = await import('node:vm');
      const fmtCtx = vmMod.createContext({ globalThis: {} });
      vmMod.runInContext(fmtSrc, fmtCtx);
      assert.equal(fmtCtx.globalThis.AgyCore.fmt.count(999950), '1M', 'fmtCount promotes 999950 to 1M instead of 1000k');
      assert.equal(fmtCtx.globalThis.AgyCore.fmt.count(999950000), '1B', 'fmtCount promotes 999950000 to 1B instead of 1000M');

      // 14i. Non-stored ACP metadata updates must not poison session updatedAt/seq or lazy-load idle sessions
      const oldUpdatedAt = Date.now() - 2 * 3600 * 1000;
      const idleAgent = { harness: 'kimi', caps: { commands: [] }, updateSink: new Map(), lastUsedAt: 0 };
      const sseReceived = [];
      let lazyLoadedCount = 0;
      const idleSess = {
        id: 'idle-kimi-meta-1',
        sid: 'session_idle_meta_1',
        agent: idleAgent,
        sse: new Set([(ev) => sseReceived.push(ev)]),
        title: '旧会话',
        mode: 'auto',
        updatedAt: oldUpdatedAt,
        _eventSeq: 12,
        _eventsLoaded: false,
        _liveEventBuf: [],
        busy: false,
        events: [],
        subagents: new Map(),
      };
      const acpEv14i = createAcpEvents(makeAcpEventsDeps({
        CFG: { historyTurns: 20 }, settings: { autoSessionTitle: true },
        panelSessions: new Map([[idleSess.id, idleSess]]),
        ensureSessionLoaded: () => { lazyLoadedCount += 1; return idleSess; },
        resolveModelMaxContext: () => 256000, customAborts: new Map(),
        publicSubagentSummary: (sub) => ({ id: sub.id, status: sub.status }),
      }));
      acpEv14i.handleUpdate(idleAgent, {
        params: { sessionId: idleSess.sid, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }] } },
      });
      acpEv14i.handleUpdate(idleAgent, {
        params: { sessionId: idleSess.sid, update: { sessionUpdate: 'current_mode_update', currentModeId: 'auto' } },
      });
      acpEv14i.handleUpdate(idleAgent, {
        params: { sessionId: idleSess.sid, update: { sessionUpdate: 'session_info_update', title: '新标题' } },
      });
      acpEv14i.emitSession(idleSess, { t: 'mode', modeId: 'plan' });
      assert.equal(idleSess.updatedAt, oldUpdatedAt, 'non-stored meta events (commands/mode/title) never overwrite idle session updatedAt');
      assert.equal(lazyLoadedCount, 0, 'non-stored meta events do not force-load evicted idle session from disk');
      assert.equal(idleSess._eventSeq, 12, 'non-stored meta events do not bump _eventSeq');
      assert.equal(idleSess._liveEventBuf.length, 0, 'non-stored meta events do not pollute _liveEventBuf');
      assert.equal(sseReceived.filter((e) => e.t === 'commands' && e._seq === undefined).length, 1, 'commands update still reaches SSE without stale _seq');
      assert.equal(sseReceived.filter((e) => e.t === 'mode' && e._seq === undefined).length, 2, 'mode updates still reach SSE without stale _seq');
      assert.equal(sseReceived.filter((e) => e.t === 'title' && e._seq === undefined).length, 1, 'title update still reaches SSE without stale _seq');
      acpEv14i.handleUpdate(idleAgent, {
        params: { sessionId: idleSess.sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '真实回复' } } },
      });
      assert.ok(idleSess.updatedAt > oldUpdatedAt, 'real chat chunk still refreshes session updatedAt');
      assert.equal(lazyLoadedCount, 1, 'real chat chunk loads session events');
      assert.equal(idleSess._eventSeq, 13, 'real chat chunk increments _eventSeq');

      // 14j. pruneUploadsDir preserves attachments referenced by sessions/ideas & publicQueue masks hidden auto-resume
      const { createFsAttachmentRoutes } = await import('../../lib/routes-fs-attachments.mjs');
      const pruneData = path.join(tmpRoot, 'prune-ref-data');
      const pruneUploads = path.join(pruneData, 'uploads');
      const pruneSessDir = path.join(pruneData, 'sessions');
      fs.mkdirSync(path.join(pruneUploads, 'att-kept-sess-001'), { recursive: true });
      fs.mkdirSync(path.join(pruneUploads, 'att-kept-idea-002'), { recursive: true });
      fs.mkdirSync(path.join(pruneUploads, 'att-orphan-old-003'), { recursive: true });
      fs.mkdirSync(pruneSessDir, { recursive: true });
      const oldDate = new Date(Date.now() - 45 * 86400 * 1000);
      for (const name of ['att-kept-sess-001', 'att-kept-idea-002', 'att-orphan-old-003']) {
        const fp = path.join(pruneUploads, name, 'file.txt');
        fs.writeFileSync(fp, 'hello attachment', 'utf8');
        fs.utimesSync(fp, oldDate, oldDate);
        fs.utimesSync(path.join(pruneUploads, name), oldDate, oldDate);
      }
      fs.writeFileSync(path.join(pruneSessDir, 's1.json'), JSON.stringify({ events: [{ t: 'user', files: [{ savedPath: path.join(pruneUploads, 'att-kept-sess-001', 'file.txt') }] }] }), 'utf8');
      fs.writeFileSync(path.join(pruneData, 'ideas.json'), JSON.stringify([{ id: 'i1', files: [{ url: '/api/uploads/att-kept-idea-002/file.txt' }] }]), 'utf8');
      const fsRoutes14j = createFsAttachmentRoutes({
        DATA_DIR: pruneData,
        UPLOADS_DIR: pruneUploads,
        validCwd: () => true,
        log: () => {},
        settings: { cwd: tmpRoot },
        saveSettings: () => {},
        publicSettings: () => ({}),
        panelSessions: new Map(),
        isLoopbackReq: () => true,
      });
      const pruneRes14j = await fsRoutes14j.pruneUploadsDir({ maxAgeDays: 30, maxTotalBytes: 1024 * 1024 });
      assert.equal(pruneRes14j.removedDirs, 1, 'pruneUploadsDir removes only unreferenced expired upload dir');
      assert.equal(fs.existsSync(path.join(pruneUploads, 'att-kept-sess-001')), true, 'session-referenced old attachment is preserved');
      assert.equal(fs.existsSync(path.join(pruneUploads, 'att-kept-idea-002')), true, 'idea-referenced old attachment is preserved');
      assert.equal(fs.existsSync(path.join(pruneUploads, 'att-orphan-old-003')), false, 'unreferenced expired attachment is pruned');

      const maskedQ = badStore.publicQueue({
        queue: [
          { id: 'q-hid', text: '[继续之前提问]\n内部续跑文本', hidden: true, queuedAt: 100 },
          { id: 'q-vis', text: '正常排队消息', queuedAt: 200 },
        ],
      });
      assert.equal(maskedQ[0].hidden, true, 'publicQueue marks hidden followup item');
      assert.ok(!maskedQ[0].text.includes('[继续之前提问]'), 'publicQueue does not expose raw internal followup text');
      assert.equal(maskedQ[1].text, '正常排队消息', 'publicQueue keeps regular user queued text intact');

      // 14k. Session history never truncates past 3000 events & coalesces same-turn redundant usage ticks
      const longHistSse = [];
      const longHistSess = {
        id: 'long-hist-nocap-1',
        sid: 'session_long_hist_1',
        sse: new Set([(ev) => longHistSse.push(ev)]),
        events: [],
        userLog: [],
        _turnsCount: 0,
        _eventSeq: 0,
        _eventsLoaded: true,
        _liveEventBuf: [],
        busy: false,
        compactions: [],
        subagents: new Map(),
      };
      const acpEv14k = createAcpEvents(makeAcpEventsDeps({
        CFG: { historyTurns: 20 }, settings: {},
        panelSessions: new Map([[longHistSess.id, longHistSess]]),
        ensureSessionLoaded: () => longHistSess,
        resolveModelMaxContext: () => 256000, customAborts: new Map(),
        publicSubagentSummary: (sub) => ({ id: sub.id, status: sub.status }),
      }));
      acpEv14k.emitSession(longHistSess, { t: 'user', msgId: 'u-first', text: '第一轮问题', ts: 1000 });
      for (let i = 1; i <= 15; i += 1) {
        acpEv14k.emitSession(longHistSess, { t: 'usage', raw: { used: i * 1000, size: 256000 }, ts: 1000 + i });
      }
      assert.equal(longHistSess.events.filter((e) => e.t === 'usage').length, 1, 'same-turn intermediate usage updates coalesce into one stored entry');
      assert.equal(longHistSess.events.find((e) => e.t === 'usage').raw.used, 15000, 'coalesced usage retains latest context watermark');
      assert.equal(longHistSse.filter((e) => e.t === 'usage').length, 15, 'live SSE still receives every real-time usage tick');
      acpEv14k.emitSession(longHistSess, { t: 'ctx_compacted', compactionId: 'cmp_14k', before: 15000, after: 4000, ts: 1050 });
      acpEv14k.emitSession(longHistSess, { t: 'usage', compactionId: 'cmp_14k', raw: { used: 4000, size: 256000 }, ts: 1051 });
      acpEv14k.emitSession(longHistSess, { t: 'usage', raw: { used: 6000, size: 256000 }, ts: 1052 });
      acpEv14k.emitSession(longHistSess, { t: 'usage', raw: { used: 8000, size: 256000 }, ts: 1053 });
      const usagesAfterComp = longHistSess.events.filter((e) => e.t === 'usage');
      assert.equal(usagesAfterComp.length, 3, 'compaction anchor usage and post-compaction usage are preserved separately from pre-compaction usage');
      assert.equal(usagesAfterComp[1].compactionId, 'cmp_14k', 'compaction usage entry keeps compactionId intact');
      assert.equal(usagesAfterComp[2].raw.used, 8000, 'post-compaction usage coalesces to latest value');
      for (let i = 0; i < 3120; i += 1) {
        acpEv14k.emitSession(longHistSess, { t: 'tool', id: `tc_${i}`, title: `Read #${i}`, kind: 'read', status: 'completed', ts: 2000 + i });
      }
      acpEv14k.emitSession(longHistSess, { t: 'user', msgId: 'u-last', text: '第3120步之后的新问题', ts: 9000 });
      assert.ok(longHistSess.events.length > 3120, `session history retains all events past old 3000 cap (got ${longHistSess.events.length})`);
      assert.equal(longHistSess.events[0].t, 'user', 'very first user turn is never truncated from history');
      assert.equal(longHistSess.events[0].msgId, 'u-first', 'very first user msgId remains intact after >3000 events');

      // 14l. Unreasonable hard caps & silent truncations removed (ideas, review, subagents, checkpoints, spills, preview, search, replay)
      const { createIdeasService } = await import('../../lib/apps/ideas/ideas.mjs');
      const { createSubagentRuntime } = await import('../../lib/subagent-runtime.mjs');
      const { spillToolOutputToDisk } = await import('../../lib/compaction-engine.mjs');
      const { createDocumentPreviewService } = await import('../../lib/document-preview.mjs');
      const { formatReplayTurnLines } = await import('../../lib/acp-turn-helpers.mjs');
      const { normalizeReviewAnnotation, normalizeReviewPack, searchSessionEvents } = await import('../../lib/session-search.mjs');

      // 1) Ideas & review annotations preserve long text and >1000 items
      const ideasNoCapDir = path.join(tmpRoot, 'ideas-nocap');
      const ideasNoCap = createIdeasService({ DATA_DIR: ideasNoCapDir, settings: { cwd: tmpRoot }, log: () => {} });
      const longNote = '笔记正文_' + 'N'.repeat(5200) + '_END';
      const longQuote = '摘录正文_' + 'Q'.repeat(3200) + '_END';
      const createdLongIdea = ideasNoCap.createIdea({ note: longNote, quote: longQuote, cwd: tmpRoot });
      assert.equal(createdLongIdea.ok, true);
      assert.equal(createdLongIdea.item.note, longNote, 'idea note >4000 chars is preserved without truncation');
      assert.equal(createdLongIdea.item.quote, longQuote, 'idea quote >2400 chars is preserved without truncation');
      const bulkSnapshotItems = Array.from({ length: 1005 }, (_, idx) => ({
        id: `idea_bulk_${String(idx).padStart(4, '0')}`,
        cwd: tmpRoot,
        note: `bulk-${idx}`,
        status: 'open',
        createdAt: 1000 + idx,
        updatedAt: 1000 + idx,
      }));
      const mergedBulk = ideasNoCap.mergeExternalSnapshot({ version: 1, items: bulkSnapshotItems, tombstones: {} });
      assert.equal(mergedBulk.total, 1006, 'mergeExternalSnapshot retains >1000 ideas without dropping oldest items');
      const afterBulkCreate = ideasNoCap.createIdea({ note: '第1007条收藏', cwd: tmpRoot });
      assert.equal(afterBulkCreate.ok, true);
      assert.equal(ideasNoCap.listIdeas().length, 1007, 'createIdea retains all 1007 ideas without 1000-item eviction');
      const longAnn = normalizeReviewAnnotation({ quote: longQuote, note: longNote });
      assert.equal(longAnn?.quote.length, longQuote.length, 'review annotation quote >2000 chars is preserved');
      assert.equal(longAnn?.note.length, longNote.length, 'review annotation note >4000 chars is preserved');
      const longPack = normalizeReviewPack({ summary: longNote, items: [longAnn] });
      assert.equal(longPack?.summary.length, longNote.length, 'review pack summary >4000 chars is preserved');

      // 2) Subagent disk serialization keeps >120 events, >4000 char text, >1200 char tool output (uses 16KB trimStoredToolText)
      const subStoreDir = path.join(tmpRoot, 'sub-store-nocap');
      const subStore = createSessionStore({
        BOOT_ID: 'boot-sub-nocap',
        DATA_DIR: subStoreDir,
        SESSIONS_FILE: path.join(subStoreDir, 'sessions.json'),
        SESSIONS_INDEX_FILE: path.join(subStoreDir, 'sessions-index.json'),
        SESSIONS_DIR: path.join(subStoreDir, 'sessions'),
        CFG: {},
        log: () => {},
        settings: { cwd: tmpRoot },
        panelSessions: new Map(),
        sessionListSse: new Set(),
        summary: (s) => ({ id: s.id }),
        broadcastSessionList: () => {},
        resolveModelMaxContext: () => 256000,
      });
      const subChunkText = 'SUB_CHUNK_' + 'C'.repeat(5500) + '_TAIL';
      const subToolOut = 'SUB_TOOL_' + 'T'.repeat(7000) + '_END';
      const subToolHuge = 'H'.repeat(20000);
      const subEvList = [
        { t: 'chunk', text: subChunkText, ts: 10 },
        { t: 'tool', id: 'st1', title: 'Read big', status: 'completed', rawOutput: subToolOut, ts: 11 },
        { t: 'tool', id: 'st2', title: 'Read huge', status: 'completed', rawOutput: subToolHuge, ts: 12 },
        ...Array.from({ length: 140 }, (_, i) => ({ t: 'tool', id: `st_more_${i}`, title: `Step ${i}`, status: 'completed', ts: 20 + i })),
      ];
      const subSess = {
        id: 'sub-nocap-sess',
        cwd: tmpRoot,
        events: [{ t: 'user', msgId: 'u1', text: 'run sub', ts: 1 }],
        _eventsLoaded: true,
        compactions: [],
        steps: [],
        queue: [],
        subagents: new Map([['sa1', {
          id: 'sa1', seq: 1, source: 'mcp', description: 'deep-audit', prompt: 'audit',
          agentType: 'general', model: 'm1', thought: 'high', background: true, status: 'completed',
          startedAt: 1, endedAt: 200, events: subEvList, resultText: subChunkText, toolCount: 142,
        }]]),
        createdAt: 1,
        updatedAt: 200,
      };
      subStore.panelSessions.set(subSess.id, subSess);
      subStore.scheduleSaveSessions(subSess.id);
      subStore.persistSessionsSync();
      const savedSubBody = JSON.parse(fs.readFileSync(path.join(subStoreDir, 'sessions', `${subSess.id}.json`), 'utf8'));
      const savedSubEvs = savedSubBody?.subagents?.[0]?.events || [];
      assert.equal(savedSubEvs.length, 143, 'subagent disk serialization retains all 143 events past old 120 cap');
      assert.equal(savedSubEvs[0].text, subChunkText, 'subagent chunk text >4000 chars is not truncated on disk');
      assert.equal(savedSubEvs[1].rawOutput, subToolOut, 'subagent tool output >1200 chars (<16KB) is preserved on disk');
      assert.ok(savedSubEvs[2].rawOutput.includes('历史记录已省略'), 'subagent tool output >16KB uses shared trimStoredToolText');

      // 2b) Subagent RAM runtime keeps >600 events without splice truncation
      const mockSubAgent = {
        harness: 'agy',
        caps: { models: [], modes: [] },
        updateSink: new Map(),
        onExitListeners: new Set(),
        conn: {
          agent: {
            async request(method, params) {
              if (method === 'session/prompt') {
                const sinks = mockSubAgent.updateSink.get(params.sessionId);
                for (let i = 0; i < 620; i += 1) {
                  for (const fn of sinks || []) {
                    fn({ t: 'tool', id: `ram_tc_${i}`, title: `RAM Tool ${i}`, kind: 'read', status: 'completed', ts: 1000 + i });
                  }
                }
                for (const fn of sinks || []) fn({ t: 'chunk', text: 'RAM 620 done', ts: 9999 });
                return { stopReason: 'end_turn' };
              }
              return {};
            },
          },
        },
      };
      const ramSubRt = createSubagentRuntime(makeSubagentRuntimeDeps({
        DATA_DIR: tmpRoot,
        CFG: { promptTimeoutMs: 30000 },
        settings: { cwd: tmpRoot, customProviders: [] },
        getAgent: async () => mockSubAgent,
        requestSessionNew: async () => ({ sessionId: 'ram-sub-sid-1', modes: { currentModeId: 'auto' }, models: { currentModelId: 'gemini-4-neon' } }),
      }));
      const ramParent = { id: 'p-ram-620', cwd: tmpRoot, model: 'gemini-4-neon', mode: 'auto', events: [], subagents: new Map() };
      const { sub: ramSub, promise: ramPromise } = ramSubRt.spawnSubagent(ramParent, { description: 'ram-620', prompt: 'run 620 tools' });
      await ramPromise;
      assert.ok(ramSub.events.length >= 621, `subagent RAM retains >600 events without splice truncation (got ${ramSub.events.length})`);
      assert.equal(ramSub.events[0].t, 'user', 'subagent initial user prompt is preserved past 600 events');
      assert.equal(ramSub.events[1].id, 'ram_tc_0', 'very first subagent RAM tool event is preserved');

      // 3) Turn checkpoints retain >20 turns per session; tool spills retain >40 files per session
      const cpManyDir = path.join(tmpRoot, 'cp-many-data');
      const cpManyWs = path.join(tmpRoot, 'cp-many-ws');
      fs.mkdirSync(cpManyWs, { recursive: true });
      const cpManyStore = createTurnCheckpointStore({ DATA_DIR: cpManyDir, log: () => {} });
      const cpTargetFile = path.join(cpManyWs, 'counter.txt');
      fs.writeFileSync(cpTargetFile, 'v0\n', 'utf8');
      for (let i = 1; i <= 22; i += 1) {
        const h = await cpManyStore.beginTurnCheckpoint({ sessionId: 'sess-cp-22', cwd: cpManyWs, turnMsgId: `m${i}` });
        cpManyStore.recordPreWrite(h, cpTargetFile);
        fs.writeFileSync(cpTargetFile, `v${i}\n`, 'utf8');
        await cpManyStore.finalizeTurnCheckpoint(h, { toolFiles: [cpTargetFile], scanWorkspace: false });
      }
      const savedCpFiles = fs.readdirSync(path.join(cpManyDir, 'checkpoints', 'sess-cp-22')).filter((f) => f.endsWith('.json'));
      assert.equal(savedCpFiles.length, 22, 'turn checkpoints retain >20 turns per session without deleting older checkpoints');

      const spillDir = path.join(tmpRoot, 'spills-nocap');
      const spillPaths = [];
      for (let i = 0; i < 45; i += 1) {
        spillPaths.push(spillToolOutputToDisk(`spill-${i}`, { spillDir, sessionId: 'sess-spill-45', toolCallId: `tc-${i}`, toolName: 'run_command' }));
      }
      assert.ok(spillPaths.every((fp) => fp && fs.existsSync(fp)), 'all 45 spilled tool output files stay on disk without 40-file eviction');

      // 4) CSV preview parses >200 rows and reports colsTruncated when >100 cols
      const docPrevSvc = createDocumentPreviewService({ UPLOADS_DIR: tmpRoot });
      const wideCsvPath = path.join(tmpRoot, 'wide-250x110.csv');
      const wideCsvLines = [];
      for (let r = 0; r < 250; r += 1) {
        wideCsvLines.push(Array.from({ length: 110 }, (_, c) => `r${r}c${c}`).join(','));
      }
      fs.writeFileSync(wideCsvPath, wideCsvLines.join('\n'), 'utf8');
      const widePrev = await docPrevSvc.buildAttachmentPreviewData(wideCsvPath, 'wide-250x110.csv', '/api/fs/local-file');
      assert.equal(widePrev.ok, true);
      assert.equal(widePrev.sheets[0].rows.length, 250, 'CSV preview parses all 250 rows past old 200 cap');
      assert.equal(widePrev.sheets[0].cols, 100, 'CSV preview displays up to 100 columns');
      assert.equal(widePrev.sheets[0].totalCols, 110, 'CSV preview reports true totalCols=110');
      assert.equal(widePrev.sheets[0].rowsTruncated, false, 'CSV preview marks rowsTruncated=false for 250 rows');
      assert.equal(widePrev.sheets[0].colsTruncated, true, 'CSV preview marks colsTruncated=true for 110 cols');
      assert.equal(widePrev.sheets[0].truncated, true, 'CSV preview marks truncated=true when columns exceed cap');

      // 5) Session search scans tool rawOutput past 20000 chars and returns >200 matches by default
      const deepMarker = 'DEEP_NEEDLE_PAST_25K';
      const searchEvs = [
        { t: 'user', msgId: 'u-s1', text: 'find needle', ts: 100 },
        { t: 'tool', id: 'tl-deep', title: 'cat log', status: 'completed', rawOutput: 'x'.repeat(25000) + deepMarker, ts: 101 },
        ...Array.from({ length: 260 }, (_, idx) => ({ t: 'chunk', text: `row ${idx} TARGET_HIT_TOKEN`, ts: 200 + idx })),
      ];
      const deepHit = searchSessionEvents(searchEvs, deepMarker);
      assert.equal(deepHit.matches.length, 1, 'searchSessionEvents finds match past 20000 chars in tool rawOutput');
      const manyHits = searchSessionEvents(searchEvs, 'TARGET_HIT_TOKEN');
      assert.equal(manyHits.matches.length, 260, 'searchSessionEvents returns >200 matches without premature 200 cap');

      // 6) Budget-aware replay packs >12 turns on large-context models while fitting smaller windows
      const twentyFiveTurns = Array.from({ length: 25 }, (_, i) => ({
        turnIndex: i,
        user: `第 ${i + 1} 轮需求说明`,
        assistant: `第 ${i + 1} 轮完成结论：marker_${i + 1}`,
      }));
      const largeBudgetReplay = formatReplayTurnLines(twentyFiveTurns, { maxContextTokens: 256000 }).join('\n');
      assert.ok(largeBudgetReplay.includes('marker_1') && largeBudgetReplay.includes('marker_25'), 'budget-aware replay keeps all 25 short turns on 256k model');
      const heavyTurns = Array.from({ length: 20 }, (_, i) => ({
        turnIndex: i,
        user: `heavy_u_${i}_` + 'u'.repeat(1800),
        assistant: `heavy_a_${i}_` + 'a'.repeat(1800),
      }));
      const smallBudgetReplay = formatReplayTurnLines(heavyTurns, { maxContextTokens: 32000 }).join('\n');
      assert.ok(smallBudgetReplay.includes('heavy_a_19_') && !smallBudgetReplay.includes('heavy_a_0_'), 'budget-aware replay trims oldest turns on 32k model while preserving latest');
    }

    // 7) Cross-platform macOS support: Keychain keystore, keyring token sync, Finder JXA clipboard, host.docker.internal
    {
      const { createKeystoreSettings } = await import('../../lib/keystore-settings.mjs');
      const { readSystemClipboardFiles } = await import('../../lib/fs-attachment-utils.mjs');
      const { isAllowedHostHeader } = await import('../../lib/static-server.mjs');

      assert.equal(isAllowedHostHeader('host.docker.internal:7791'), true, 'host.docker.internal allowed for Docker OnlyOffice callback');
      assert.equal(isAllowedHostHeader('evil.example.com:7791'), false, 'external Host header remains blocked');

      // 7a) macOS Keychain master key seal/unseal + pointer-file lock protection + keyring token sync
      const macKsDir = path.join(tmpRoot, 'mac-keychain-data');
      const macSettingsPath = path.join(macKsDir, 'settings.json');
      const keychainStore = new Map();
      let keychainShouldFail = false;
      const runMockSecurity = (cmd, args, opts = {}) => {
        assert.equal(cmd, '/usr/bin/security', 'macOS keystore uses /usr/bin/security directly');
        if (keychainShouldFail) throw new Error('User interaction is not allowed.');
        if (args[0] === '-i') {
          const line = String(opts.input || '').trim();
          const mPlain = line.match(/^add-generic-password\s+-U\s+-s\s+"([^"]+)"\s+-a\s+"([^"]+)"\s+-w\s+"([^"]+)"$/);
          const mHex = line.match(/^add-generic-password\s+-U\s+-s\s+"([^"]+)"\s+-a\s+"([^"]+)"\s+-X\s+"([0-9a-fA-F]+)"$/);
          if (mPlain) {
            keychainStore.set(`${mPlain[1]}::${mPlain[2]}`, mPlain[3]);
            return '';
          }
          if (mHex) {
            keychainStore.set(`${mHex[1]}::${mHex[2]}`, Buffer.from(mHex[3], 'hex').toString('utf8'));
            return '';
          }
          throw new Error(`unexpected security -i command: ${line}`);
        }
        if (args[0] === 'find-generic-password') {
          const s = args[args.indexOf('-s') + 1];
          const a = args[args.indexOf('-a') + 1];
          const val = keychainStore.get(`${s}::${a}`);
          if (val === undefined) throw new Error('The specified item could not be found in the keychain.');
          return `${val}\n`;
        }
        if (args[0] === 'delete-generic-password') {
          const s = args[args.indexOf('-s') + 1];
          const a = args[args.indexOf('-a') + 1];
          keychainStore.delete(`${s}::${a}`);
          return '';
        }
        throw new Error(`unexpected security args: ${args.join(' ')}`);
      };
      const mockExecFile = (cmd, args, opts, cb) => {
        const callback = typeof opts === 'function' ? opts : cb;
        const options = typeof opts === 'function' ? {} : opts;
        if (args[0] === '-i') {
          return {
            stdin: {
              on() {},
              end(txt) {
                try {
                  const out = runMockSecurity(cmd, args, { ...options, input: txt });
                  callback(null, out, '');
                } catch (err) {
                  callback(err, '', err.message);
                }
              },
            },
          };
        }
        queueMicrotask(() => {
          try {
            const out = runMockSecurity(cmd, args, options);
            callback(null, out, '');
          } catch (err) {
            callback(err, '', err.message);
          }
        });
        return {};
      };

      const macKs1 = createKeystoreSettings({
        ROOT_DIR, DATA_DIR: macKsDir, SETTINGS_FILE: macSettingsPath, log: () => {},
        isDeepSeekReasoningModel: () => false, normalizeGooglePlanName: (x) => x,
        platform: 'darwin', execFileSyncImpl: runMockSecurity, execFileImpl: mockExecFile,
      });
      macKs1.settings.gitee.token = 'mac-secret-gitee-token';
      macKs1.saveSettings();
      assert.ok(fs.existsSync(path.join(macKsDir, '.keystore.keychain')), 'macOS Keychain writes pointer file');
      const rawDiskSettings = fs.readFileSync(macSettingsPath, 'utf8');
      assert.ok(!rawDiskSettings.includes('mac-secret-gitee-token'), 'macOS settings.json seals secret instead of writing plaintext');
      assert.ok(rawDiskSettings.includes('enc:v1:'), 'macOS settings.json uses enc:v1 envelope');

      const macKs2 = createKeystoreSettings({
        ROOT_DIR, DATA_DIR: macKsDir, SETTINGS_FILE: macSettingsPath, log: () => {},
        isDeepSeekReasoningModel: () => false, normalizeGooglePlanName: (x) => x,
        platform: 'darwin', execFileSyncImpl: runMockSecurity, execFileImpl: mockExecFile,
      });
      assert.equal(macKs2.settings.gitee.token, 'mac-secret-gitee-token', 'macOS Keychain unseals secret across restart');

      // Locked Keychain must enter read-only protection instead of overwriting sealed secrets
      keychainShouldFail = true;
      const macKsLocked = createKeystoreSettings({
        ROOT_DIR, DATA_DIR: macKsDir, SETTINGS_FILE: macSettingsPath, log: () => {},
        isDeepSeekReasoningModel: () => false, normalizeGooglePlanName: (x) => x,
        platform: 'darwin', execFileSyncImpl: runMockSecurity, execFileImpl: mockExecFile,
      });
      assert.equal(macKsLocked.settings.gitee.token, '', 'locked macOS Keychain refuses to expose unsealed secret');
      macKsLocked.settings.gitee.token = 'overwrite-attempt';
      macKsLocked.saveSettings();
      assert.equal(fs.readFileSync(macSettingsPath, 'utf8'), rawDiskSettings, 'locked macOS Keychain preserves encrypted settings on disk');

      // Keyring token sync on macOS (stdin hex write -> read -> delete)
      keychainShouldFail = false;
      const wrote = await macKs1.writeAgyKeyringToken({ token: { access_token: 'tok-mac-123', refresh_token: 'ref-456' } });
      assert.equal(wrote, true, 'macOS writeAgyKeyringToken stores token via Keychain stdin hex');
      const readTok = await macKs1.readAgyKeyringToken();
      assert.equal(readTok?.token?.access_token, 'tok-mac-123', 'macOS readAgyKeyringToken reads JSON back');
      await macKs1.deleteAgyKeyringToken();
      assert.equal(await macKs1.readAgyKeyringToken(), null, 'macOS deleteAgyKeyringToken clears item');

      // Headless macOS (Keychain unavailable on first run) cleanly falls back to 0o600 .keystore.local
      const macHeadlessDir = path.join(tmpRoot, 'mac-headless-data');
      keychainShouldFail = true;
      const macKsLocal = createKeystoreSettings({
        ROOT_DIR, DATA_DIR: macHeadlessDir, SETTINGS_FILE: path.join(macHeadlessDir, 'settings.json'), log: () => {},
        isDeepSeekReasoningModel: () => false, normalizeGooglePlanName: (x) => x,
        platform: 'darwin', execFileSyncImpl: runMockSecurity, execFileImpl: mockExecFile,
      });
      macKsLocal.settings.gitee.token = 'headless-mac-secret';
      macKsLocal.saveSettings();
      assert.ok(fs.existsSync(path.join(macHeadlessDir, '.keystore.local')), 'headless macOS falls back to .keystore.local when Keychain is unavailable');
      const macKsLocal2 = createKeystoreSettings({
        ROOT_DIR, DATA_DIR: macHeadlessDir, SETTINGS_FILE: path.join(macHeadlessDir, 'settings.json'), log: () => {},
        isDeepSeekReasoningModel: () => false, normalizeGooglePlanName: (x) => x,
        platform: 'darwin', execFileSyncImpl: runMockSecurity, execFileImpl: mockExecFile,
      });
      assert.equal(macKsLocal2.settings.gitee.token, 'headless-mac-secret', 'headless macOS unseals from .keystore.local across restart');

      // 7b) macOS Finder JXA clipboard file list parsing
      let seenJxaCmd = '';
      const macClipFiles = await readSystemClipboardFiles({
        platform: 'darwin',
        execFileImpl: (cmd, args, _opts, cb) => {
          seenJxaCmd = `${cmd} ${args[0]} ${args[1]}`;
          cb(null, JSON.stringify(['/Users/demo/Desktop/a.png', '/Users/demo/Desktop/notes.md', '']), '');
        },
      });
      assert.equal(seenJxaCmd, '/usr/bin/osascript -l JavaScript', 'macOS clipboard reader invokes osascript JXA');
      assert.deepEqual(macClipFiles, ['/Users/demo/Desktop/a.png', '/Users/demo/Desktop/notes.md'], 'macOS clipboard parses Finder file URL list');
    }

    // 8) Security hardening: sensitive path checker, translateShareKey redaction, proxy URL redaction, empty Host, sync secret encryption
    {
      const { createSensitivePathChecker } = await import('../../lib/fs-attachment-utils.mjs');
      const { createKeystoreSettings } = await import('../../lib/keystore-settings.mjs');
      const { redactProxyUrl, probeLocalHttpProxy } = await import('../../lib/proxy-http.mjs');
      const { agyCliLoginErrorMessage } = await import('../../web/src/islands/quota/helpers.js');
      const { isAllowedHostHeader } = await import('../../lib/static-server.mjs');
      const { deriveSyncProfileKey, sealProfileSecretsForSync, unsealProfileSecretsFromSync, SYNC_ENC_PREFIX } = await import('../../lib/profile-sync.mjs');

      // probeLocalHttpProxy accepts real HTTP proxy responses and rejects SOCKS5-only / non-HTTP TCP ports
      const netMod = await import('node:net');
      const mockSocks = netMod.createServer((s) => { s.once('data', () => s.end(Buffer.from([0x05, 0xff]))); });
      const mockHttpProxy = netMod.createServer((s) => { s.once('data', () => s.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')); });
      await new Promise((r) => mockSocks.listen(0, '127.0.0.1', r));
      await new Promise((r) => mockHttpProxy.listen(0, '127.0.0.1', r));
      try {
        assert.equal(await probeLocalHttpProxy(mockSocks.address().port, 400), false, 'probeLocalHttpProxy rejects SOCKS5-only port');
        assert.equal(await probeLocalHttpProxy(mockHttpProxy.address().port, 400), true, 'probeLocalHttpProxy accepts HTTP/mixed proxy port');
      } finally {
        mockSocks.close();
        mockHttpProxy.close();
      }
      assert.ok(agyCliLoginErrorMessage({ status: 400, message: 'token exchange failed: wsarecv: forcibly closed' }).includes('代理'), 'maps Windows Go wsarecv error to proxy hint');
      assert.ok(agyCliLoginErrorMessage({ status: 400, message: 'Authorization state mismatch.' }).includes('状态不匹配'), 'maps OAuth state mismatch cleanly');
      assert.ok(agyCliLoginErrorMessage({ status: 400, message: "couldn't log in: custom_cli_reason_xyz" }).includes('custom_cli_reason_xyz'), 'preserves concise unknown CLI error detail instead of hiding it');

      // Clean Windows OCR: compiles from built-in System32\WinMetadata + .NET Framework64 without Visual Studio / Windows SDK
      const { findScreenshotOcrExtraRefs } = await import('../../lib/apps/screenshot/screenshot.mjs');
      const fakeWin = 'C:\\FakeWin';
      const fakeNet = `${fakeWin}\\Microsoft.NET\\Framework64\\v4.0.30319`;
      const fakeWm = `${fakeWin}\\System32\\WinMetadata`;
      const builtinFiles = new Set([
        `${fakeNet}\\System.Runtime.dll`,
        `${fakeNet}\\System.Runtime.WindowsRuntime.dll`,
        `${fakeWm}\\Windows.Foundation.winmd`,
        `${fakeWm}\\Windows.Globalization.winmd`,
        `${fakeWm}\\Windows.Graphics.winmd`,
        `${fakeWm}\\Windows.Media.winmd`,
        `${fakeWm}\\Windows.Storage.winmd`,
      ]);
      const ocrRefs = findScreenshotOcrExtraRefs({
        windir: fakeWin,
        pf86: 'C:\\MissingPF86',
        cscPath: `${fakeNet}\\csc.exe`,
        existsSync: (p) => builtinFiles.has(p),
        readdirSync: () => [],
      });
      assert.equal(ocrRefs.length, 7, 'resolves 7 built-in Windows WinRT OCR references without Windows SDK');
      assert.ok(ocrRefs.some((p) => p.endsWith('Windows.Media.winmd')), 'includes built-in Windows.Media.winmd');

      // Offline translate unavailable reason clearly distinguishes missing model on clean machine
      const { createTranslateService } = await import('../../lib/translate.mjs');
      const cleanTr = createTranslateService({
        ROOT_DIR,
        settings: { translateEngine: 'hunyuan' },
        getSyncPeers: () => [],
        log: () => {},
      });
      if (!cleanTr.translationInstalled('hunyuan')) {
        assert.ok(cleanTr.getUnavailableReason('zh-CN').includes('尚未安装离线翻译模型'), 'explains missing local model clearly on clean machine');
      }
      assert.ok(cleanTr.getUnavailableReason('zh-CN', 'argos').includes('argostranslate'), 'explains argostranslate setup when Argos is selected');

      // Root .env auto-loader for `npm start` (skips isolated mode and preserves pre-set process env)
      const { loadRootDotEnv } = await import('../../lib/load-env.mjs');
      const envDir = path.join(tmpRoot, 'dotenv-test');
      fs.mkdirSync(envDir, { recursive: true });
      fs.writeFileSync(path.join(envDir, '.env'), '# comment\nAGY_ACP_PORT=8899\nAGY_ALLOWED_HOSTS="my-pc.tail.ts.net" # inline\nAGY_EXISTING=from-file\n', 'utf8');
      const targetEnv = { AGY_EXISTING: 'from-shell' };
      assert.equal(loadRootDotEnv(envDir, targetEnv), true, 'loadRootDotEnv loads .env entries');
      assert.equal(targetEnv.AGY_ACP_PORT, '8899', 'loads unquoted value');
      assert.equal(targetEnv.AGY_ALLOWED_HOSTS, 'my-pc.tail.ts.net', 'strips quotes and inline comments');
      assert.equal(targetEnv.AGY_EXISTING, 'from-shell', 'preserves pre-existing env variables');
      const isoEnv = { AGY_ACP_ISOLATED: '1' };
      assert.equal(loadRootDotEnv(envDir, isoEnv), false, 'skips .env loading when AGY_ACP_ISOLATED=1');
      assert.equal(isoEnv.AGY_ACP_PORT, undefined, 'isolated mode ignores workspace .env');

      const secDataDir = path.join(tmpRoot, 'sec-data');
      fs.mkdirSync(path.join(secDataDir, 'checkpoints', 'sess-1'), { recursive: true });
      const isSens = createSensitivePathChecker(secDataDir);
      assert.equal(isSens(path.join(secDataDir, '.keystore.local')), true, 'blocks Linux/macOS .keystore.local master key');
      assert.equal(isSens(path.join(secDataDir, '.keystore.keychain')), true, 'blocks macOS .keystore.keychain metadata');
      assert.equal(isSens(path.join(secDataDir, 'checkpoints', 'sess-1', 'turn-1.json')), true, 'blocks turn checkpoints directory');
      assert.equal(isSens(path.join(secDataDir, 'uploads', 'demo.txt')), false, 'still allows normal uploads file');

      const secKs = createKeystoreSettings({
        ROOT_DIR, DATA_DIR: secDataDir, SETTINGS_FILE: path.join(secDataDir, 'settings.json'),
        agyTokenFile: path.join(secDataDir, 'missing-token'),
        log: () => {}, isDeepSeekReasoningModel: () => false, normalizeGooglePlanName: (x) => x,
      });
      secKs.settings.translateShareKey = 'tr_secret_should_not_leak';
      const pub = secKs.publicSettings({ listHarnessStatuses: () => [], detectAgyExeAvailable: () => false });
      assert.equal('translateShareKey' in pub, false, 'publicSettings strips translateShareKey');

      assert.equal(redactProxyUrl('http://alice:s3cr3t@127.0.0.1:7890'), 'http://<redacted>@127.0.0.1:7890', 'redactProxyUrl hides embedded credentials');
      assert.equal(redactProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890', 'redactProxyUrl preserves credential-free proxy URL');
      assert.equal(isAllowedHostHeader(''), false, 'isAllowedHostHeader rejects missing/empty Host header');

      const k1 = deriveSyncProfileKey('tok-alpha', 'owner/private-repo');
      const k2 = deriveSyncProfileKey('tok-beta', 'owner/private-repo');
      const rawProf = {
        version: 1,
        sections: {
          providers: { updatedAt: 100, data: { customProviders: [{ id: 'p1', baseUrl: 'https://api.example.com', apiKey: 'sk-123' }], openDesignAuth: { controlKey: 'od-ctrl', runtimeKey: 'od-run' } } },
          mcpServers: { updatedAt: 100, data: [{ id: 'm1', name: 'm1', command: 'node', env: [{ name: 'API_KEY', value: 'v-999' }] }] },
        },
      };
      const sealed1 = sealProfileSecretsForSync(rawProf, k1);
      assert.ok(sealed1.sections.providers.data.customProviders[0].apiKey.startsWith(SYNC_ENC_PREFIX), 'seals provider apiKey');
      assert.equal(JSON.stringify(sealed1).includes('sk-123'), false, 'no plaintext apiKey after sealing');
      assert.equal(JSON.stringify(sealed1).includes('v-999'), false, 'no plaintext MCP env after sealing');
      const sealedRepeat = sealProfileSecretsForSync(rawProf, k1, sealed1);
      assert.equal(sealedRepeat.sections.providers.data.customProviders[0].apiKey, sealed1.sections.providers.data.customProviders[0].apiKey, 'reuses ciphertext when secret unchanged to prevent git churn');
      const unsealedOk = unsealProfileSecretsFromSync(sealed1, k1);
      assert.equal(unsealedOk.sections.providers.data.customProviders[0].apiKey, 'sk-123', 'unseals provider apiKey with matching key');
      assert.equal(unsealedOk.sections.mcpServers.data[0].env[0].value, 'v-999', 'unseals MCP env with matching key');
      const unsealedWrong = unsealProfileSecretsFromSync(sealed1, k2);
      assert.equal(unsealedWrong.sections.providers.data.customProviders[0].apiKey, undefined, 'wrong key fails decryption cleanly');
      const unsealedLegacy = unsealProfileSecretsFromSync(rawProf, k1);
      assert.equal(unsealedLegacy.sections.providers.data.customProviders[0].apiKey, 'sk-123', 'backward-compatible read of legacy plaintext profile');
      const sealedNoKey = sealProfileSecretsForSync(rawProf, null);
      assert.equal(sealedNoKey.sections.providers.data.customProviders[0].apiKey, '', 'strips secret instead of writing plaintext when no sync key exists');
    }

    console.log('[smoke] precision audit regression checks passed (ledger/sync/opencode/checkpoint/docs/code-mode/macOS/security)');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}

export async function runPrecisionAuditRegressionChecks() {
  await runPrecisionLedgerSyncAndDocChecks();
  await runPrecisionAskAndSteadyStateChecks();
  await runPrecisionCompactionRevertAndReviewChecks();
  await runPrecisionDualCliRootFixChecks();
  await runPrecisionAuditDeepHardeningChecks();
}
