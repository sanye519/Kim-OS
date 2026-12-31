import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT_DIR } from './helpers.mjs';
import { alignCustomProvidersWithUpstream, createModelCatalog, mergeUpstreamModelCapabilities, inferModelEfforts, resolveCustomModelEfforts, sanitizeEfforts } from '../../lib/model-catalog.mjs';
import {
  isValidEffortName,
  pickNearestEffort,
  applyAcpSessionThought,
  extractAcpThoughtCapFromConfig,
} from '../../lib/effort-policy.mjs';
import { createCompactionEngine } from '../../lib/compaction-engine.mjs';
import { createSubagentRuntime } from '../../lib/subagent-runtime.mjs';
import { parseProviderModels } from '../../lib/proxy-http.mjs';
import { buildKimiConfigToml } from '../../lib/kimi-config.mjs';

export async function runModelAlignmentChecks() {
  // ── 1. parseProviderModels 完整解析上游自报的参数与能力 ──
  const parsed = parseProviderModels(JSON.stringify({
    data: [
      {
        id: 'k3.2-flash',
        display_name: 'K3.2 Flash',
        context_length: 1048576,
        max_output_tokens: 65536,
        supports_image_in: true,
        supports_video_in: true,
        supports_dynamic_tools: true,
        supports_reasoning: true,
        supports_thinking_type: 'only',
        think_efforts: { valid_efforts: ['low', 'high', 'max'], default_effort: 'high' },
      },
      {
        id: 'k3-256k',
        context_length: 262144,
        supports_image_in: false,
        supports_video_in: false,
        supports_thinking_type: 'only',
      },
      { id: 'no-context-model' },
    ],
  }));
  assert.equal(parsed.length, 3);
  const k32 = parsed.find((m) => m.id === 'k3.2-flash');
  assert.equal(k32.maxContextSize, 1048576);
  assert.equal(k32.maxOutputTokens, 65536);
  assert.equal(k32.supportsImageIn, true);
  assert.equal(k32.supportsVideoIn, true);
  assert.equal(k32.supportsDynamicTools, true);
  assert.equal(k32.thinkingType, 'only');
  assert.deepEqual(k32.upstreamEfforts, ['low', 'high', 'max']);
  const k256 = parsed.find((m) => m.id === 'k3-256k');
  assert.equal(k256.maxContextSize, 262144);
  assert.equal(k256.supportsImageIn, false);
  assert.equal(parsed.find((m) => m.id === 'no-context-model').maxContextSize, 0, 'missing upstream context_length stays 0 instead of fake 256000');

  // Google /models 字段（inputTokenLimit / outputTokenLimit）也兼容解析
  const gParsed = parseProviderModels(JSON.stringify({
    models: [{ name: 'models/gemini-test', displayName: 'Gemini Test', inputTokenLimit: 1000000, outputTokenLimit: 65536 }],
  }));
  assert.equal(gParsed[0].id, 'gemini-test');
  assert.equal(gParsed[0].maxContextSize, 1000000);
  assert.equal(gParsed[0].maxOutputTokens, 65536);

  // ── 2. alignCustomProvidersWithUpstream：手输新模型/错填上下文自动纠正、手动档位保留、别名与失败兜底、缓存 ──
  let fetchCalls = 0;
  const fakeFetch = async () => {
    fetchCalls += 1;
    return { ok: true, models: parsed.slice(0, 2).map((m) => ({ ...m })) };
  };
  const providers = [{
    id: 'kp', name: 'Kimi', type: 'anthropic', baseUrl: 'https://api.kimi.test/coding', apiKey: 'sk-test',
    models: [
      { model: 'k3.2-flash', maxContextSize: 200000, displayName: '', supportEfforts: ['off', 'low'], defaultEffort: 'off', effortsSource: 'auto' },
      { model: 'k3-256k', maxContextSize: 128000, displayName: '', effortsSource: 'manual', supportEfforts: ['high', 'low'], defaultEffort: 'high' },
      { model: 'my-private-alias', maxContextSize: 333000, displayName: '私有别名', effortsSource: 'auto' },
    ],
  }];
  await alignCustomProvidersWithUpstream(providers, fakeFetch);
  const [mFlash, m256, mAlias] = providers[0].models;
  assert.equal(mFlash.maxContextSize, 1048576, 'manual wrong context corrected to upstream context_length');
  assert.equal(mFlash.metaSource, 'upstream');
  assert.equal(mFlash.supportsImageIn, true);
  assert.equal(mFlash.supportsVideoIn, true);
  assert.equal(mFlash.supportsDynamicTools, true);
  assert.equal(mFlash.maxOutputTokens, 65536);
  assert.equal(mFlash.thinkingType, 'only');
  assert.ok(!mFlash.supportEfforts.includes('off'), 'forced-thinking model auto efforts never include off');

  assert.equal(m256.maxContextSize, 262144, 'context still aligned to upstream even when efforts manually set');
  assert.deepEqual(m256.supportEfforts, ['high', 'low'], 'manual effort list respected on alignment');
  assert.equal(m256.defaultEffort, 'high');
  assert.equal(m256.supportsImageIn, false, 'vision=false capability synced from upstream');

  assert.equal(mAlias.maxContextSize, 333000, 'custom alias not in upstream keeps its local context size');
  assert.equal(mAlias.displayName, '私有别名');
  assert.equal(fetchCalls, 1);

  // 缓存命中：60s TTL 内再次保存不同模型列表也不重复打上游；forceRefresh 强制刷新
  await alignCustomProvidersWithUpstream(providers, fakeFetch);
  assert.equal(fetchCalls, 1, 'cache prevents duplicate upstream /models fetch on repeated settings saves');
  await alignCustomProvidersWithUpstream(providers, fakeFetch, { forceRefresh: true });
  assert.equal(fetchCalls, 2, 'forceRefresh bypasses cache');

  // 上游拉取失败时保留原有上下文，绝不清空或改成错误值
  const failProviders = [{ id: 'fp', baseUrl: 'https://down.test/v1', type: 'openai', models: [{ model: 'keep-me', maxContextSize: 777000 }] }];
  await alignCustomProvidersWithUpstream(failProviders, async () => ({ ok: false, error: 'timeout' }), { forceRefresh: true });
  assert.equal(failProviders[0].models[0].maxContextSize, 777000);

  // mergeUpstreamModelCapabilities 对手动含 off 但强制思考的条目也剥掉 off
  const mergedManualOff = mergeUpstreamModelCapabilities({ model: 'k3.2-flash', effortsSource: 'manual', supportEfforts: ['off', 'high'] }, k32, { protocol: 'anthropic', providerName: 'Kimi' });
  assert.deepEqual(mergedManualOff.supportEfforts, ['high']);

  // createModelCatalog / parseCustomModel 在内存 settings 上立即生效（无需重启即可拿到新模型元数据）
  const catalog = createModelCatalog({ settings: { customProviders: providers, autoCompactTokens: 0 } });
  const parsedModel = catalog.parseCustomModel('custom:kp:k3.2-flash');
  assert.equal(parsedModel.modelMeta.thinkingType, 'only');
  assert.equal(parsedModel.modelMeta.supportsDynamicTools, true);
  assert.equal(catalog.resolveModelMaxContext('custom:kp:k3.2-flash'), 1048576);
  assert.equal(catalog.resolveModelMaxContext('custom:kp:k3-256k'), 262144);
  const listed = catalog.listCustomModels().find((m) => m.id === 'custom:kp:k3.2-flash');
  assert.equal(listed.maxContextSize, 1048576);
  assert.equal(listed.forcedThinking, true);
  assert.equal(listed.supportsImageIn, true);
  assert.equal(listed.maxOutputTokens, 65536);

  // ── 3. Kimi Code config.toml 对齐上游能力（always_thinking / support_efforts / image_in / video_in） ──
  const kimiToml = buildKimiConfigToml({ settings: { customProviders: providers }, ROOT_DIR: process.cwd() });
  assert.ok(kimiToml.content.includes('"always_thinking"'), 'Kimi config.toml marks forced-thinking model with always_thinking');
  assert.ok(kimiToml.content.includes('max_context_size = 1048576'), 'Kimi config.toml propagates upstream max_context_size');
  assert.ok(kimiToml.content.includes('"image_in"') && kimiToml.content.includes('"video_in"'), 'Kimi config.toml propagates multimodal input capabilities');

  await runEffortPolicyAndFallbackChecks();
  console.log('[smoke] model upstream alignment & effort policy checks passed');
}

async function runEffortPolicyAndFallbackChecks() {
  // 1. 放开档位白名单：minimal / none / default / 自定义词不再被过滤
  const cleaned = sanitizeEfforts(['low', 'ultra', 'minimal', 'default', 'none', 'off']);
  for (const lv of ['off', 'minimal', 'low', 'none', 'default', 'ultra']) assert.ok(cleaned.includes(lv), `sanitizeEfforts keeps custom level ${lv}`);
  assert.equal(isValidEffortName('auto'), false, 'auto is not treated as an explicit effort');
  assert.equal(isValidEffortName('bad level!'), false, 'invalid characters rejected');
  assert.equal(pickNearestEffort('off', ['low', 'high'], 'high'), 'high', 'off fallback picks default high instead of minimal/low');
  assert.equal(pickNearestEffort('xhigh', ['low', 'medium', 'high'], 'high'), 'high', 'xhigh falls back to nearest high');

  // 2. Open Design DeepSeek V4.1 Flash 支持 xhigh；关闭思考按上游真实能力给选项
  const odFlashEffs = resolveCustomModelEfforts(null, 'deepseek-v4.1-flash-1214', 'openai', 'Open Design', 'https://amr-link.open-design.ai/v1').supportEfforts;
  assert.ok(odFlashEffs.includes('xhigh'), 'Open Design deepseek-v4.1-flash exposes xhigh');

  const odGlmEffs = inferModelEfforts('glm-5.4', 'openai', 'Open Design', null, 'https://amr-link.open-design.ai/v1').supportEfforts;
  assert.equal(odGlmEffs.includes('off'), false, 'Open Design GLM does not advertise fake off');
  const bigmodelGlmEffs = inferModelEfforts('glm-5', 'openai', '智谱', null, 'https://open.bigmodel.cn/api/paas/v4').supportEfforts;
  assert.ok(bigmodelGlmEffs.includes('off'), 'Official BigModel GLM keeps off');

  // Google GenAI Gemini 3/4 不虚标 xhigh
  const g3Effs = inferModelEfforts('gemini-3-pro', 'google-genai', 'Google', null, 'https://generativelanguage.googleapis.com/v1beta').supportEfforts;
  assert.deepEqual(g3Effs, ['low', 'medium', 'high'], 'google-genai Gemini 3 Pro does not advertise unsupported xhigh');

  // 3. ACP 思考档位助手：以内核回执 currentValue 为准，不支持时降级并给出 warning
  const thoughtRpcs = [];
  const fakeConn = {
    async request(method, params) {
      if (method === 'session/set_config_option') {
        thoughtRpcs.push(params);
        const cur = params.value === 'high' || params.value === 'medium' || params.value === 'low' ? params.value : 'high';
        return { configOptions: [{ id: 'thought_level', category: 'thought_level', currentValue: cur, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }] };
      }
      return {};
    },
  };
  const acpRes = await applyAcpSessionThought(fakeConn, 's-acp', { harness: 'agy', _thoughtConfigId: 'thought_level', _thoughtOptions: ['low', 'medium', 'high'] }, 'xhigh');
  assert.equal(acpRes.applied, 'high', 'ACP reads back actual currentValue high when xhigh unsupported');
  assert.equal(acpRes.fellBack, true);
  assert.ok(acpRes.warning.includes('High'), 'ACP fallback warning explains actual applied effort');
  const beforeNoCap = thoughtRpcs.length;
  const noCapRes = await applyAcpSessionThought(fakeConn, 's-orch', { harness: 'agy', _thoughtConfigId: 'thought_level' }, 'high', { configPresent: false, options: [] });
  assert.equal(noCapRes.supported, false, 'Orchestrator without thought_level config reports unsupported');
  assert.equal(noCapRes.applied, '');
  assert.equal(thoughtRpcs.length, beforeNoCap, 'no invalid thought_level RPC sent when model has no thought config');
  assert.ok(noCapRes.warning);
  const capFromOrchCfg = extractAcpThoughtCapFromConfig([{ id: 'model', category: 'model', currentValue: 'gemini-pro-orchestrator' }], 'thought_level');
  assert.equal(capFromOrchCfg.found, false, 'extractAcpThoughtCap detects Orchestrator dropped thought_level config');

  // 7. 子代理档位解析不再预先把 max 改成 high
  const subRt = createSubagentRuntime({
    trimStoredToolText: (x) => x, compactStoredDiffs: () => [], CFG: {}, log: () => {},
    settings: { cwd: process.cwd(), subagentModel: '', subagentThinking: '', defaultModel: 'gemini-4-hydrogen', defaultThinking: 'high' },
    buildUserNotes: () => '', hasChromeDevtoolsMcp: () => false, buildMcpServers: () => [], agents: new Map(),
    trimToolText: (x) => x, ensureSessionLoaded: () => {}, scheduleSaveSessions: () => {},
    getAgent: async () => { throw new Error('no acp'); }, addMetricStep: () => {}, reportedGenerationTokens: () => 0,
    buildDshTurnMeta: () => null, emitTo: () => {}, emitSession: () => {}, VALID_EFFORTS: new Set(['off']),
    listCustomModels: () => [], parseCustomModel: () => null, requestSessionNew: async () => ({}),
    countRunningSubagents: () => 0, summary: () => ({}), notifySessionsListChanged: () => {}, maybeDrainSessionQueue: () => {},
    recordTokenUsage: () => {}, ensureCdpBrowser: async () => {}, subagentPerms: new Map(),
  });
  const spMax = subRt.spawnSubagent({ id: 'p-max', cwd: process.cwd(), model: 'gemini-4-hydrogen', thought: 'high', mode: 'auto', events: [], subagents: new Map() }, { description: 't', prompt: 'hi', agentType: 'explore', model: 'gemini-4-hydrogen', thought: 'max' });
  assert.equal(spMax.sub.thought, 'max', 'subagent keeps requested max so ACP layer can resolve it against real model options');
  try { await Promise.resolve(subRt.stopSubagent(spMax.sub, 'test cleanup')); } catch { /* ignore */ }
  await Promise.resolve(spMax.promise).catch(() => {});

  // 8. 超长工具输出落盘 + Turn runner 不再插手自研预/中轮自动压缩
  {
    const spillTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-spill-'));
    try {
      const cmp = createCompactionEngine({ DATA_DIR: spillTmp });
      const spilled = cmp.spillToolOutputToDisk('line1\nline2\n', { sessionId: 's1', toolCallId: 'tc1', toolName: 'read_file' });
      assert.ok(spilled && fs.existsSync(spilled), 'spillToolOutputToDisk writes oversized output to disk');
      assert.equal(fs.readFileSync(spilled, 'utf8'), 'line1\nline2\n');
    } finally {
      try { fs.rmSync(spillTmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    const runnerSrc = fs.readFileSync(`${ROOT_DIR}/lib/acp-turn-runner.mjs`, 'utf8');
    assert.ok(
      !runnerSrc.includes("log('[acp:native-compact-fallback]'")
        && !runnerSrc.includes('shouldAutoCompactBeforeTurn')
        && !runnerSrc.includes("e?.code === 'MID_TURN_COMPACT_NEEDED'"),
      'extra pre-turn and mid-turn auto-compaction are removed in favor of CLI native handling',
    );

    // 9b. Composer model label falls back to group display name for bare or versionless model IDs
    const pickerFullSrc = fs.readFileSync(`${ROOT_DIR}/web/src/islands/model-pickers.jsx`, 'utf8');
    const syncFnSrc = pickerFullSrc.slice(pickerFullSrc.indexOf('function syncModelFromId('), pickerFullSrc.indexOf('let modelSyncSeq = 0;'));
    const dom = { modelLabel: { textContent: '' }, effortBadge: { textContent: '' }, modelLogo: { innerHTML: '' } };
    const sandbox = {
      S: {
        models: [
          { id: 'gemini-4-neon-medium', name: 'Gemini Neon' },
          { id: 'gemini-4-neon-high', name: 'Gemini Neon' },
        ],
        bases: [{
          base: 'gemini-4-neon', name: 'Gemini Neon', defaultEffort: 'medium', efforts: [
            { effort: 'medium', id: 'gemini-4-neon-medium' },
            { effort: 'high', id: 'gemini-4-neon-high' },
          ],
        }],
        base: '', effort: null, modelId: '', ctxUsage: null, quotaData: null,
      },
      $: (id) => dom[id] || null,
      EFFORT_LABEL: { medium: 'Medium', high: 'High' },
      paintPickers() {
        const g = sandbox.S.bases.find((b) => b.base === sandbox.S.base);
        dom.modelLabel.textContent = g ? g.name : '模型';
        dom.effortBadge.textContent = sandbox.S.effort ? (sandbox.EFFORT_LABEL[sandbox.S.effort] || sandbox.S.effort) : '';
      },
      resolveModelMaxContext: () => 1048576,
      setCtxUsage() {},
      updateUsageFabBadge() {},
    };
    vm.createContext(sandbox);
    vm.runInContext(syncFnSrc, sandbox);
    sandbox.syncModelFromId('gemini-4-neon', 'high');
    assert.equal(dom.modelLabel.textContent, 'Gemini Neon', 'bare gemini-4-neon shows friendly group label');
    assert.equal(sandbox.S.modelId, 'gemini-4-neon-high', 'bare gemini-4-neon maps to effort-suffixed catalog model id');
    sandbox.syncModelFromId('gemini-neon', 'medium');
    assert.equal(dom.modelLabel.textContent, 'Gemini Neon', 'unversioned gemini-neon codename maps to versioned Gemini Neon group');

    // 10. alignCustomProvidersWithUpstream isolates cache by apiKey & never caches failures; strict parseCustomModel
    let keyFetchCount = 0;
    const pA = [{ id: 'pa', type: 'openai', baseUrl: 'https://shared-key-test.invalid/v1', apiKey: 'key-A', models: [{ model: 'm1', maxContextSize: 100000 }] }];
    const pB = [{ id: 'pb', type: 'openai', baseUrl: 'https://shared-key-test.invalid/v1', apiKey: 'key-B', models: [{ model: 'm1', maxContextSize: 100000 }] }];
    await alignCustomProvidersWithUpstream(pA, async () => { keyFetchCount += 1; return { ok: false, error: 'temporary' }; });
    await alignCustomProvidersWithUpstream(pA, async () => { keyFetchCount += 1; return { ok: true, models: [{ id: 'm1', maxContextSize: 200000 }] }; });
    assert.equal(keyFetchCount, 2, 'failed upstream fetch is not cached');
    await alignCustomProvidersWithUpstream(pB, async () => { keyFetchCount += 1; return { ok: true, models: [{ id: 'm1', maxContextSize: 300000 }] }; });
    assert.equal(keyFetchCount, 3, 'different apiKey on same baseUrl uses isolated cache slot');
    const strictCat = createModelCatalog({ settings: { customProviders: [...pA, ...pB], autoCompactTokens: 0 } });
    assert.equal(strictCat.parseCustomModel('custom:pa:nonexistent'), null, 'parseCustomModel never steals modelMeta across providers');
  }
}
