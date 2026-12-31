import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { resolveSpawnCommand } from '../../lib/util.mjs';
import { createTokenLedger } from '../../lib/token-ledger.mjs';
import { createAcpEvents } from '../../lib/acp-events.mjs';
import {
  MODEL_REJECT_MAX_ATTEMPTS,
  formatAcpModes,
  formatAcpModels,
  formatModelRejectedError,
  humanizeAgyInternalModelError,
  isAcceptEditsMode,
  isAutoApproveMode,
  isModelUnavailableError,
  isPlanMode,
  mapModelIdForHarness,
} from '../../lib/model-catalog.mjs';
import {
  HARNESS_IDS,
  extractAcpSessionCaps,
  getHarnessProfile,
  resolveHarnessForModelChoice,
  listHarnessStatuses,
  normalizeHarnessId,
  resolveExecutableOnPath,
  resolveHarnessAcpModeId,
  resolveHarnessExe,
  resolveHarnessThoughtOption,
} from '../../lib/harness.mjs';
import {
  buildKimiConfigToml,
  diffCumulativeUsage,
  fromKimiModelAlias,
  getKimiWireFileSize,
  readKimiCompactionDeltaFromOffset,
  readKimiLifecycleDeltaFromOffset,
  readKimiSessionCumulativeUsage,
  readKimiStepEndDeltaFromOffset,
  readKimiUsageDeltaFromOffset,
  sanitizeKimiProviderSlug,
  syncKimiHomeConfig,
  toKimiModelAlias,
} from '../../lib/kimi-config.mjs';
import { createSessionAskService } from '../../lib/session-ask.mjs';
import { listMcpServerTools } from '../../lib/tool-schemas.mjs';
import { createSubagentRuntime } from '../../lib/subagent-runtime.mjs';
import {
  ROOT_DIR,
  makeAcpEventsDeps,
  makeSessionActionRoutesDeps,
  makeSessionStoreDeps,
  makeSubagentRuntimeDeps,
  makeTokenLedgerDeps,
  makeTurnRunnerDeps,
  readPublicFiles,
  waitForCondition,
  withTempDir,
} from './helpers.mjs';
import {
  createAcpTurnRunner,
  PROGRESS_REPORT_NUDGE_TEXT,
  REPORT_NUDGE_INTERVAL_MS,
} from '../../lib/acp-turn-runner.mjs';
import { createAcpRuntime, readAcpTextFile } from '../../lib/acp-runtime.mjs';

export async function runMultiHarnessChecks() {
  // 1. Dual-ACP harness normalization & profiles (agy + kimi)
  assert.deepEqual(HARNESS_IDS, ['agy', 'kimi'], 'ACP exposes agy and kimi harnesses');
  assert.equal(normalizeHarnessId('agy'), 'agy');
  assert.equal(normalizeHarnessId('kimi'), 'kimi');
  assert.equal(normalizeHarnessId('kimi-code'), 'kimi');
  assert.equal(normalizeHarnessId('kimicode'), 'kimi');
  assert.equal(normalizeHarnessId('unknown'), 'agy');
  assert.equal(getHarnessProfile('agy').usesAgyLogin, true);
  assert.equal(getHarnessProfile('agy').protocol, 'acp');
  assert.equal(getHarnessProfile('kimi').usesAgyLogin, false);
  assert.equal(getHarnessProfile('kimi').protocol, 'acp');
  assert.equal(getHarnessProfile('kimi').supportsMcpServers, true);
  assert.equal(getHarnessProfile('kimi').supportsWarmSession, true);
  assert.equal(getHarnessProfile('kimi').preferConfigOptionModel, true);

  const statuses = listHarnessStatuses({});
  assert.equal(statuses.length, 2, 'lists 2 ACP harnesses');
  assert.equal(statuses.find((h) => h.id === 'agy')?.active, true);
  assert.equal(statuses.find((h) => h.id === 'kimi')?.active, true);

  // 1.1 Kimi Code ACP mode mapping & configOptions extraction
  const kimiModes = [
    { id: 'default', name: 'Default' },
    { id: 'yolo', name: 'YOLO' },
    { id: 'auto', name: 'Auto' },
    { id: 'plan', name: 'Plan' },
  ];
  assert.equal(resolveHarnessAcpModeId('kimi', 'default', kimiModes), 'default');
  assert.equal(resolveHarnessAcpModeId('kimi', 'accept-edits', kimiModes), 'yolo', 'kimi accept-edits maps directly to Kimi yolo (Kimi UI「默认」: routine auto, sensitive prompt)');
  assert.equal(resolveHarnessAcpModeId('kimi', 'auto', kimiModes), 'auto');
  assert.equal(resolveHarnessAcpModeId('kimi', 'plan', kimiModes), 'plan');
  const kimiModesFmt = formatAcpModes(kimiModes, 'kimi');
  assert.equal(kimiModesFmt.find((m) => m.id === 'yolo')?.name, '半自动', 'kimi yolo mode localized to 半自动');
  assert.equal(kimiModesFmt.find((m) => m.id === 'auto')?.name, '全自动', 'kimi auto mode localized to 全自动');

  const kimiCaps = extractAcpSessionCaps({
    sessionId: 'ses_kimi',
    modes: { currentModeId: 'auto', availableModes: kimiModes },
    configOptions: [
      {
        id: 'model',
        category: 'model',
        currentValue: 'p_kp/k3.2-flash',
        options: [
          { value: 'p_kp/k3.2-flash', name: 'K3.2 Flash' },
          { value: 'p_od/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        ],
      },
      {
        id: 'thinking',
        category: 'thought_level',
        currentValue: 'high',
        options: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
      },
    ],
  }, { harness: 'kimi' });
  assert.equal(kimiCaps.models.length, 2, 'kimi extracts models from configOptions');
  assert.equal(kimiCaps.currentModelId, 'p_kp/k3.2-flash');
  assert.equal(kimiCaps.usesConfigOptionModel, true, 'kimi flags usesConfigOptionModel');
  assert.equal(kimiCaps.thoughtConfigId, 'thinking', 'kimi extracts thinking configOption');
  assert.deepEqual(
    resolveHarnessThoughtOption('kimi', 'max', kimiCaps),
    { configId: 'thinking', value: 'max' },
    'kimi maps UI effort onto advertised thinking configOption',
  );
  assert.deepEqual(
    resolveHarnessThoughtOption('agy', 'high', {}),
    { configId: 'thought_level', value: 'high' },
    'Antigravity keeps default thought_level configId',
  );

  if (process.platform === 'win32') {
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-shim-'));
    try {
      const posixShim = path.join(shimDir, 'demo-cli');
      const cmdShim = path.join(shimDir, 'demo-cli.cmd');
      fs.writeFileSync(posixShim, '#!/bin/sh\n', 'utf8');
      fs.writeFileSync(cmdShim, '@echo off\r\n', 'utf8');
      assert.equal(
        resolveExecutableOnPath(posixShim).toLowerCase(),
        cmdShim.toLowerCase(),
        'Windows prefers .cmd shim over extensionless POSIX npm shim',
      );
      assert.equal(
        resolveHarnessExe('kimi', { kimiExe: posixShim }).toLowerCase(),
        cmdShim.toLowerCase(),
        'resolveHarnessExe resolves Windows .cmd path for kimi',
      );
    } finally {
      fs.rmSync(shimDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }

  // 2. MCP tool list deduplication (crossSessionEnabled=false omits read_session)
  const mcpNoCross = listMcpServerTools({ noSubagents: false, crossSessionEnabled: false });
  assert.equal(mcpNoCross.some((t) => t.name === 'read_session'), false, 'read_session omitted when crossSessionEnabled=false');
  const mcpWithCross = listMcpServerTools({ noSubagents: false, crossSessionEnabled: true });
  assert.equal(mcpWithCross.some((t) => t.name === 'read_session'), true, 'read_session included when crossSessionEnabled=true');
  assert.equal(mcpWithCross.some((t) => t.name === 'mcp_tool_search'), false, 'lazy MCP tools removed in favor of direct native MCP');

  // 3. agy model rejection: 3 retries without fallback + leaked placeholder humanization
  const agyAvailable = [{ modelId: 'gemini-4-neon-high' }, { modelId: 'gemini-4-hydrogen-high' }];
  assert.equal(
    mapModelIdForHarness('gemini-neon-high', agyAvailable, { preferredThought: 'high' }).modelId,
    'gemini-4-neon-high',
    'maps unversioned codename to versioned agy model ID',
  );
  assert.equal(MODEL_REJECT_MAX_ATTEMPTS, 3, 'model bind rejection retries up to 3 times');
  assert.equal(isModelUnavailableError('Unknown model ID: gemini-4-neon-high'), true, 'recognizes agy unknown model ID errors');
  assert.equal(isModelUnavailableError('unknown model key MODEL_PLACEHOLDER_M532: model not found'), true, 'recognizes agy unknown model key errors');
  assert.equal(isModelUnavailableError('socket hang up'), false, 'ignores unrelated network errors');
  const rawPlaceholderErr = '⚠️ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found';
  const humanizedErr = humanizeAgyInternalModelError(rawPlaceholderErr);
  assert.ok(!humanizedErr.includes('MODEL_PLACEHOLDER') && humanizedErr.includes('模型选择器'), 'humanizes leaked agy placeholder model errors');
  assert.equal(humanizeAgyInternalModelError('正常回答'), '正常回答', 'leaves normal assistant text untouched');
  const rejectedMsg = formatModelRejectedError('Gemini Neon (High)', MODEL_REJECT_MAX_ATTEMPTS);
  assert.ok(rejectedMsg.includes('已连续尝试 3 次') && !rejectedMsg.includes('回退') && !rejectedMsg.includes('自动切换'), 'formats 3-attempt rejection error without fallback wording');
  assert.ok(!formatModelRejectedError('MODEL_PLACEHOLDER_M532').includes('MODEL_PLACEHOLDER'), 'rejection message never leaks internal placeholder enum');

  // 4. Frontend vendor icon matching prioritizes actual model vendor
  const iconSandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'engine', 'icons-catalog.js'), 'utf8'), iconSandbox);
  assert.equal(
    iconSandbox.window.modelVendorInfo({
      name: 'MiniMax',
      provider: 'p_mm',
      baseUrl: 'https://api.minimaxi.com/anthropic',
    }).icon,
    'vendor-minimax',
    'MiniMax provider using anthropic-compatible baseUrl renders MiniMax icon',
  );
  assert.equal(
    iconSandbox.window.modelVendorInfo({
      id: 'gemini-4-neon-high',
      name: 'Gemini 4 Neon',
    }).icon,
    'vendor-google',
    'Antigravity Gemini model renders Google icon',
  );

  // 5. ACP model formatting preserves advertised thinking effort tiers
  const fmtModels = formatAcpModels(kimiCaps.models, {
    harness: 'kimi',
    thoughtOptions: kimiCaps.thoughtOptions,
    defaultThought: 'high',
  });
  assert.deepEqual(fmtModels[0].supportEfforts, ['low', 'high', 'max']);
  assert.equal(fmtModels[0].defaultEffort, 'high');

  console.log('[smoke] dual-ACP multi-harness checks passed');
}

export async function runKimiConfigAndSessionAskChecks() {
  // 1. toKimiModelAlias / fromKimiModelAlias round-trip custom:<providerId>:<model> deterministically
  const kpAlias = toKimiModelAlias('custom:kp:k3.2-flash');
  assert.equal(kpAlias, `${sanitizeKimiProviderSlug('kp')}/k3.2-flash`);
  assert.equal(fromKimiModelAlias(kpAlias, [{ id: 'kp' }]), 'custom:kp:k3.2-flash');
  assert.equal(fromKimiModelAlias(kpAlias, []), 'custom:kp:k3.2-flash');
  const minimaxAlias = toKimiModelAlias('custom:p_minimax_video:MiniMax-M4');
  assert.equal(fromKimiModelAlias(minimaxAlias, [{ id: 'p_minimax_video' }]), 'custom:p_minimax_video:MiniMax-M4');
  assert.equal(fromKimiModelAlias('google-ai-plan/gemini-4-neon', [{ id: 'p_minimax_video' }]), 'google-ai-plan/gemini-4-neon');
  assert.equal(toKimiModelAlias('custom:open-design:deepseek/v4.1:preview'), `${sanitizeKimiProviderSlug('open-design')}/deepseek/v4.1:preview`);
  assert.equal(fromKimiModelAlias(toKimiModelAlias('custom:open-design:deepseek/v4.1:preview'), [{ id: 'open-design' }]), 'custom:open-design:deepseek/v4.1:preview');
  assert.equal(toKimiModelAlias('gemini-4-neon-high'), 'gemini-4-neon-high');

  // 1b. token-ledger normalizes Kimi wire model aliases on load & record so they merge into the canonical custom model row
  {
    const ledTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-led-alias-'));
    try {
      const ledgerFile = path.join(ledTmp, 'token-usage.json');
      const nowTs = Date.now();
      fs.writeFileSync(ledgerFile, JSON.stringify({
        version: 1,
        records: [
          { id: 'r1', sessionId: 's1', source: 'main', model: 'custom:p_minimax_video:MiniMax-M4', ts: nowTs - 2000, inputTokens: 1000, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 200 },
          { id: 'r2', sessionId: 's1', source: 'compact', model: minimaxAlias, ts: nowTs - 1000, inputTokens: 500, cachedReadTokens: 3000, cachedWriteTokens: 0, outputTokens: 100 },
        ],
        migratedSessions: [],
      }), 'utf8');
      const providers = [{ id: 'p_minimax_video', name: 'MiniMax', models: [{ id: 'MiniMax-M4', name: 'MiniMax-M4' }] }];
      const led = createTokenLedger(makeTokenLedgerDeps(ledgerFile, {
        parseCustomModel: (m) => {
          const mm = String(m || '').match(/^custom:([^:]+):(.+)$/);
          if (!mm) return null;
          const provider = providers.find((p) => p.id === mm[1]) || null;
          return { provider, model: mm[2], modelMeta: provider?.models?.find((x) => x.id === mm[2]) || null };
        },
        settings: { customProviders: providers },
      }));
      led.loadTokenUsageLedger();
      led.recordTokenUsage({
        id: 'r3',
        sessionId: 's1',
        source: 'compact',
        model: minimaxAlias,
        ts: nowTs,
        usage: { inputTokens: 200, cachedReadTokens: 1000, outputTokens: 50 },
      }, false);
      const stats = led.buildGatewayUsageStats();
      assert.equal(stats.byModel.length, 1, 'aliased Kimi records merge into the single MiniMax-M4 row');
      assert.equal(stats.byModel[0].rawId, 'custom:p_minimax_video:MiniMax-M4');
      assert.equal(stats.byModel[0].inputTokens, 1700);
      assert.equal(stats.byModel[0].cachedReadTokens, 4000);
      const savedOnDisk = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
      assert.equal(savedOnDisk.records[1].model, 'custom:p_minimax_video:MiniMax-M4', 'historical aliased record normalized on disk during load');
    } finally {
      fs.rmSync(ledTmp, { recursive: true, force: true });
    }
  }

  // 2. buildKimiConfigToml maps all 5 protocols, strips 'off' from support_efforts, marks always_thinking, denies AskUserQuestion
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kimi-cfg-'));
  const prevIso = process.env.AGY_ACP_ISOLATED;
  try {
    process.env.AGY_ACP_ISOLATED = '0';
    const settings = {
      defaultModel: 'custom:kimi-coding:k3.2-flash',
      customProviders: [
        {
          id: 'kimi-coding',
          name: 'Kimi Code',
          type: 'anthropic',
          baseUrl: 'https://api.kimi.com/coding/',
          apiKey: 'sk-kimi-1',
          headers: { 'X-Custom': 'yes' },
          models: [
            { model: 'k3.2-flash', displayName: 'K3.2 Flash', maxContextSize: 1048576, thinkingType: 'only', upstreamEfforts: ['low', 'high', 'max'], defaultEffort: 'high', supportsImageIn: true, supportsVideoIn: true },
          ],
        },
        {
          id: 'ds-oa',
          name: 'DeepSeek',
          type: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'sk-ds-1',
          models: [
            { model: 'deepseek-v4.1-flash', maxContextSize: 128000, supportEfforts: ['off', 'low', 'high'], defaultEffort: 'high', effortsSource: 'manual', supportsImageIn: false },
          ],
        },
        {
          id: 'resp-p',
          name: 'Responses',
          type: 'openai_responses',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-oa-1',
          models: [{ model: 'gpt-5', maxContextSize: 256000 }],
        },
        {
          id: 'gem-p',
          name: 'Gemini API',
          type: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'sk-gem-1',
          models: [{ model: 'gemini-2.5-pro', maxContextSize: 1000000 }],
        },
      ],
    };
    const built = buildKimiConfigToml({ ROOT_DIR, CFG: { port: 7791 }, settings });
    const kpSlug = sanitizeKimiProviderSlug('kimi-coding');
    const dsSlug = sanitizeKimiProviderSlug('ds-oa');
    assert.equal(built.modelCount, 4, 'generates all 4 configured models across 4 providers');
    assert.equal(built.defaultAlias, toKimiModelAlias('custom:kimi-coding:k3.2-flash'), 'selects configured custom defaultModel');
    assert.notEqual(sanitizeKimiProviderSlug('prov_a'), sanitizeKimiProviderSlug('prov-a'), 'hash suffix prevents slug collisions');
    assert.ok(built.content.includes('type = "anthropic"'), 'preserves anthropic protocol');
    assert.ok(built.content.includes('type = "openai"'), 'preserves openai protocol');
    assert.ok(built.content.includes('type = "openai_responses"'), 'preserves openai_responses protocol');
    assert.ok(built.content.includes('type = "google-genai"'), 'normalizes gemini to google-genai');
    const dsOffSection = built.content.split(`[models."${dsSlug}/deepseek-v4.1-flash"]`)[1]?.split('\n[')[0] || '';
    assert.ok(dsOffSection.includes('off_effort = "none"'), 'toggleable OpenAI model emits off_effort = "none" so kimi acp thinking=off works');
    const kimiOffSection = built.content.split(`[models."${kpSlug}/k3.2-flash"]`)[1]?.split('\n[')[0] || '';
    assert.ok(!kimiOffSection.includes('off_effort ='), 'always_thinking model does not emit off_effort');
    assert.ok(built.content.includes(`[providers.${kpSlug}.custom_headers]`), 'serializes custom headers');
    assert.ok(built.content.includes('[tools]') && built.content.includes('disabled = ["AskUserQuestion"'), 'disables overlapping native Kimi tools at tool registration level');
    assert.ok(built.content.includes('pattern = "AskUserQuestion"') && built.content.includes('decision = "deny"'), 'denies native AskUserQuestion so agy-ask card takes over');
    for (const denied of ['Agent', 'AgentSwarm', 'NotifyUser', 'ExitPlanMode']) {
      assert.ok(built.content.includes(`pattern = "${denied}"`), `denies overlapping native Kimi tool ${denied}`);
    }
    assert.ok(built.content.includes('ui-visual-diff-hook.mjs') && built.content.includes('--kimi'), 'injects Kimi-compatible UI visual diff hook');
    assert.ok(built.content.includes('agy-skill-hooks.mjs') && built.content.includes('secret-guard'), 'injects Kimi-compatible secret-guard & skill hooks');
    // Disabling built-in engineering hooks in settings omits only those hooks from Kimi config.toml
    const builtDisabledHooks = buildKimiConfigToml({
      ROOT_DIR,
      CFG: { port: 7791 },
      settings: {
        ...settings,
        disabledBuiltinHooks: ['agy-ui-visual-diff', 'agy-reply-skill-check'],
      },
    });
    assert.equal(builtDisabledHooks.content.includes('ui-visual-diff-hook.mjs'), false, 'omits disabled agy-ui-visual-diff hook from Kimi config.toml');
    assert.equal(builtDisabledHooks.content.includes('reply-skill-check'), false, 'omits disabled agy-reply-skill-check hook from Kimi config.toml');
    assert.ok(builtDisabledHooks.content.includes('secret-guard') && builtDisabledHooks.content.includes('module-index'), 'keeps enabled builtin engineering hooks in Kimi config.toml');
    // Verify every hook matcher compiles as a valid JS RegExp (Kimi uses `new RegExp(matcher)` — `(?i)` crashes!)
    const hookMatchers = [...built.content.matchAll(/^matcher = "([^"]+)"/gm)].map((m) => m[1]);
    assert.ok(hookMatchers.length >= 3, 'config.toml defines PreToolUse hook matchers');
    for (const pat of hookMatchers) {
      assert.ok(!pat.includes('(?i)'), `Kimi hook matcher must not use invalid JS (?i) flag: ${pat}`);
      const re = new RegExp(pat);
      assert.ok(re instanceof RegExp);
    }
    assert.equal(new RegExp(hookMatchers[0]).test('Edit'), true, 'edit hook matcher matches Kimi Edit tool');
    assert.equal(new RegExp(hookMatchers[0]).test('Write'), true, 'edit hook matcher matches Kimi Write tool');
    assert.equal(new RegExp(hookMatchers[1]).test('Bash'), true, 'shell hook matcher matches Kimi Bash tool');

    // 2a-vdiff. UI visual diff hook prioritizes Kim OS gateway port over 8080 (OnlyOffice) for web/src & public files
    const { resolvePreviewUrl } = await import('../../tools/ui-visual-diff-hook.mjs');
    const { inferUiDiffScenario } = await import('../../tools/ui-visual-diff.mjs');
    const bothReachable = async (u) => u === 'http://127.0.0.1:7791/' || u === 'http://127.0.0.1:8080/' || u === 'http://127.0.0.1:5173/';
    assert.equal(
      await resolvePreviewUrl(7791, path.join(ROOT_DIR, 'web', 'src', 'islands', 'file-picker.jsx'), { cwd: ROOT_DIR, probe: bothReachable }),
      'http://127.0.0.1:7791/',
      'Kim OS web/src UI edit prioritizes gateway port 7791 instead of hijacking OnlyOffice on 8080',
    );
    assert.equal(
      await resolvePreviewUrl(7791, 'web/src/features/sidebar.jsx', { cwd: ROOT_DIR, probe: bothReachable }),
      'http://127.0.0.1:7791/',
      'relative web/src edit inside Kim OS repo prioritizes gateway port 7791',
    );
    assert.equal(
      await resolvePreviewUrl(7791, path.join(os.tmpdir(), 'external-vite-app', 'web', 'src', 'App.jsx'), { cwd: os.tmpdir(), probe: bothReachable }),
      'http://127.0.0.1:5173/',
      'external workspace UI edit keeps dev server port priority over Kim OS 7791',
    );
    const fpSceneJsx = inferUiDiffScenario('web/src/islands/file-picker.jsx');
    const fpSceneCss = inferUiDiffScenario('public/styles/44-demo-filepicker.css');
    assert.equal(fpSceneJsx.scenario, 'file-picker', 'file-picker.jsx infers file-picker visual diff scenario');
    assert.equal(fpSceneJsx.selector, '.fp-dialog', 'file-picker scenario clips .fp-dialog');
    assert.equal(fpSceneCss.scenario, 'file-picker', '44-demo-filepicker.css infers file-picker scenario');

    // 2a-url. Kimi/OpenAI baseUrl normalization & official Kimi native provider upgrade
    const urlNormBuilt = buildKimiConfigToml({
      ROOT_DIR,
      CFG: { port: 7791 },
      settings: {
        customProviders: [
          {
            id: 'kimi-oa',
            name: 'Kimi Code',
            type: 'openai',
            baseUrl: 'https://api.kimi.com/coding',
            apiKey: 'sk-kimi-oa',
            models: [{ model: 'k3.2-flash', maxContextSize: 1048576 }],
          },
          {
            id: 'kimi-resp',
            name: 'Kimi Responses',
            type: 'openai_responses',
            baseUrl: 'https://api.kimi.ai/coding/',
            apiKey: 'sk-kimi-resp',
            models: [{ model: 'k3.1-pro', maxContextSize: 1048576 }],
          },
          {
            id: 'oa-nov1',
            name: 'DeepSeek NoV1',
            type: 'openai',
            baseUrl: 'https://api.deepseek.com',
            apiKey: 'sk-ds-nov1',
            models: [{ model: 'deepseek-chat', maxContextSize: 128000 }],
          },
          {
            id: 'zhipu-v4',
            name: 'Zhipu V4',
            type: 'openai',
            baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
            apiKey: 'sk-zp-v4',
            models: [{ model: 'glm-4.5', maxContextSize: 128000 }],
          },
          {
            id: 'gem-oa',
            name: 'Gemini OpenAI',
            type: 'openai',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            apiKey: 'sk-gem-oa',
            models: [{ model: 'gemini-2.5-pro', maxContextSize: 1000000 }],
          },
        ],
      },
    });
    const kimiOaBlock = urlNormBuilt.content.split(`[providers.${sanitizeKimiProviderSlug('kimi-oa')}]`)[1]?.split('\n[')[0] || '';
    assert.ok(kimiOaBlock.includes('type = "kimi"'), 'official Kimi coding OpenAI upgrades to native kimi provider type');
    assert.ok(kimiOaBlock.includes('base_url = "https://api.kimi.com/coding/v1"'), 'Kimi coding baseUrl without /v1 gets /v1 appended');
    const kimiRespBlock = urlNormBuilt.content.split(`[providers.${sanitizeKimiProviderSlug('kimi-resp')}]`)[1]?.split('\n[')[0] || '';
    const kimiRespModel = urlNormBuilt.content.split(`[models."${sanitizeKimiProviderSlug('kimi-resp')}/k3.1-pro"]`)[1]?.split('\n[')[0] || '';
    assert.ok(kimiRespBlock.includes('type = "kimi"'), 'official Kimi coding Responses upgrades to native kimi provider type');
    assert.ok(kimiRespBlock.includes('base_url = "https://api.kimi.ai/coding/v1"'), 'global Kimi coding baseUrl without /v1 gets /v1 appended');
    assert.ok(kimiRespModel.includes('protocol = "openai_responses"'), 'Kimi Responses model preserves openai_responses protocol override');
    const oaNoV1Block = urlNormBuilt.content.split(`[providers.${sanitizeKimiProviderSlug('oa-nov1')}]`)[1]?.split('\n[')[0] || '';
    assert.ok(oaNoV1Block.includes('type = "openai"') && oaNoV1Block.includes('base_url = "https://api.deepseek.com/v1"'), 'generic OpenAI baseUrl without version segment gets /v1 appended');
    const zpV4Block = urlNormBuilt.content.split(`[providers.${sanitizeKimiProviderSlug('zhipu-v4')}]`)[1]?.split('\n[')[0] || '';
    assert.ok(zpV4Block.includes('base_url = "https://open.bigmodel.cn/api/paas/v4"'), 'versioned /v4 OpenAI baseUrl is preserved');
    const gemOaBlock = urlNormBuilt.content.split(`[providers.${sanitizeKimiProviderSlug('gem-oa')}]`)[1]?.split('\n[')[0] || '';
    assert.ok(gemOaBlock.includes('base_url = "https://generativelanguage.googleapis.com/v1beta/openai"'), 'v1beta/openai baseUrl is preserved without duplicate /v1');

    // 2a-openplatform. Kimi Open Platform (api.moonshot.cn/v1) models avoid bogus effort/always_thinking & clamp max_output_size; Kimi coding Anthropic adds User-Agent
    const moonshotBuilt = buildKimiConfigToml({
      ROOT_DIR,
      CFG: { port: 7791 },
      settings: {
        customProviders: [
          {
            id: 'moonshot-open',
            name: 'Kimi 开放平台',
            type: 'openai',
            baseUrl: 'https://api.moonshot.cn/v1',
            apiKey: 'sk-moonshot-test',
            models: [
              { model: 'kimi-k2.5', maxContextSize: 262144 },
              { model: 'moonshot-v1-128k', maxContextSize: 128000 },
              { model: 'kimi-k2-0905-preview', maxContextSize: 262144 },
            ],
          },
          {
            id: 'kimi-anth',
            name: 'Kimi Code Anthropic',
            type: 'anthropic',
            baseUrl: 'https://api.kimi.com/coding',
            apiKey: 'sk-kimi-anth',
            models: [{ model: 'kimi-for-coding', maxContextSize: 1048576 }],
          },
        ],
      },
    });
    const msSlug = sanitizeKimiProviderSlug('moonshot-open');
    const k25Sec = moonshotBuilt.content.split(`[models."${msSlug}/kimi-k2.5"]`)[1]?.split('\n[')[0] || '';
    assert.ok(k25Sec.includes('"thinking"') && !k25Sec.includes('"always_thinking"'), 'kimi-k2.5 enables toggleable binary thinking without forcing always_thinking');
    assert.ok(!k25Sec.includes('support_efforts ='), 'kimi-k2.5 omits unsupported effort list so CLI sends binary thinking.type without invalid effort');
    assert.ok(k25Sec.includes('max_output_size = 16384'), 'kimi-k2.5 caps max_output_size to 16384 on Moonshot Open Platform');
    const ms128Sec = moonshotBuilt.content.split(`[models."${msSlug}/moonshot-v1-128k"]`)[1]?.split('\n[')[0] || '';
    assert.ok(!ms128Sec.includes('"thinking"') && !ms128Sec.includes('support_efforts ='), 'moonshot-v1-128k non-thinking model emits no thinking/support_efforts');
    assert.ok(ms128Sec.includes('max_output_size = 16384'), 'moonshot-v1-128k sets safe max_output_size');
    const k2PrevSec = moonshotBuilt.content.split(`[models."${msSlug}/kimi-k2-0905-preview"]`)[1]?.split('\n[')[0] || '';
    assert.ok(!k2PrevSec.includes('"thinking"') && !k2PrevSec.includes('support_efforts ='), 'kimi-k2-0905-preview non-thinking model emits no bogus thinking config');
    const kimiAnthHdr = moonshotBuilt.content.split(`[providers.${sanitizeKimiProviderSlug('kimi-anth')}.custom_headers]`)[1]?.split('\n[')[0] || '';
    assert.ok(kimiAnthHdr.includes('User-Agent = "KimiCLI/1.28.0"'), 'Kimi coding Anthropic provider auto-injects KimiCLI User-Agent header');

    const builtWithCompact = buildKimiConfigToml({
      ROOT_DIR,
      CFG: { port: 7791 },
      settings: { ...settings },
    });
    assert.ok(!builtWithCompact.content.includes('[loop_control]'), 'omits [loop_control] so CLI uses per-model max_context_size natively');
    assert.ok(!built.content.includes('[loop_control]'), 'omits [loop_control] so Kimi manages compaction natively');

    // 2b. Warm session slot passes --session <warmSlot> & resolveInternalSession resolves custom:* (Kimi) sessions cleanly
    const { createPromptMcpBuilder } = await import('../../lib/prompt-mcp-builder.mjs');
    const { createSessionStore } = await import('../../lib/session-store.mjs');
    const { analyzeTurnToolEvents } = await import('../../lib/turn-checkpoint.mjs');
    const pmBuilder = createPromptMcpBuilder({
      ROOT_DIR,
      CFG: { port: 7791 },
      settings: { cwd: tmpDir, mcpServers: [], crossSessionEnabled: true },
      log: () => {},
      validCwd: () => true,
      getWorkspacePref: () => null,
      listCustomModels: () => [],
      getScanSkills: () => null,
      getMcpPool: () => null,
    });
    const warmMcps = pmBuilder.buildMcpServers('', true, { warmSlot: 'slot_abc12345', harness: 'kimi', cwd: tmpDir });
    const askMcpEntry = warmMcps.find((m) => m.name === 'agy-ask');
    assert.ok(askMcpEntry && askMcpEntry.args.includes('--session') && askMcpEntry.args.includes('slot_abc12345'), 'warm session passes --session <warmSlot> to ask-mcp');

    const sessStore = createSessionStore(makeSessionStoreDeps(tmpDir, {
      BOOT_ID: 'kimi-route-test',
      SESSIONS_FILE: path.join(tmpDir, 's.json'),
      SESSIONS_INDEX_FILE: path.join(tmpDir, 'si.json'),
      parseCustomModel: (m) => (String(m || '').startsWith('custom:') ? { provider: { id: 'kp' }, model: 'k3.2-flash' } : null),
    }));
    const kimiSess = { id: 'sess-kimi-active', cwd: tmpDir, model: 'custom:kp:k3.2-flash', busy: true, updatedAt: Date.now(), _eventsLoaded: true, events: [], userLog: [], subagents: new Map() };
    const agyIdleSess = { id: 'sess-agy-idle', cwd: tmpDir, model: 'gemini-4-neon', busy: false, updatedAt: Date.now() + 1000, _eventsLoaded: true, events: [], userLog: [], subagents: new Map() };
    sessStore.panelSessions.set(kimiSess.id, kimiSess);
    sessStore.panelSessions.set(agyIdleSess.id, agyIdleSess);
    sessStore.bindWarmSlot('slot_abc12345', kimiSess.id);
    assert.equal(sessStore.resolveInternalSession({ session: 'slot_abc12345' })?.id, kimiSess.id, 'resolves Kimi session via warmSlot mapping');
    assert.equal(sessStore.resolveInternalSession({ cwd: tmpDir })?.id, kimiSess.id, 'resolveInternalSession includes active custom:* (Kimi) sessions instead of skipping them');

    // 2c. Double-underscore Kimi MCP names (mcp__agy-ask__*) stay read-only in checkpoint
    const kimiReadOnlyAnalysis = analyzeTurnToolEvents([
      { t: 'tool', title: 'mcp__agy-ask__ask_user', kind: 'other' },
      { t: 'tool', title: 'mcp__agy-ask__subagent_run', kind: 'other' },
      { t: 'tool', title: 'mcp__agy-ask__notify_user', kind: 'other' },
      { t: 'tool', title: 'Read', kind: 'read' },
    ]);
    assert.equal(kimiReadOnlyAnalysis.needsWorkspaceScan, false, 'Kimi mcp__agy-ask__* UI tools and Read do not trigger full workspace scan');

    // 2d. Kimi 3-phase tool_call (pending) -> tool_call_update (with locations/rawInput/diffs) + usage_update for custom:* models
    const kEvAgent = { lastUsedAt: 0, updateSink: new Map(), perm: new Map(), caps: { commands: [] } };
    const kEvSess = {
      id: 'sess-kimi-ev', sid: 'ksid-1', agent: kEvAgent, model: 'custom:kp:k3.2-flash',
      busy: true, sse: new Set(), events: [], subagents: new Map(), bgTasks: new Map(), waitingUserCount: 0,
      _activeCheckpoint: { id: 'cp-1' },
    };
    const recordedPreWrites = [];
    const kEvMod = createAcpEvents(makeAcpEventsDeps({
      panelSessions: new Map([[kEvSess.id, kEvSess]]),
      resolveModelMaxContext: () => 1048576,
      parseCustomModel: (m) => (String(m || '').startsWith('custom:') ? { provider: { id: 'kp' }, model: 'k3.2-flash' } : null),
      turnCheckpoint: { recordPreWrite: (_cp, fp) => recordedPreWrites.push(fp) },
    }));
    // Kimi lazy pending tool_call -> in_progress upgrade with locations & rawInput -> completed
    kEvMod.handleUpdate(kEvAgent, { params: { sessionId: 'ksid-1', update: { sessionUpdate: 'tool_call', toolCallId: '0:t_edit', title: 'Edit', kind: 'edit', status: 'pending' } } });
    kEvMod.handleUpdate(kEvAgent, { params: { sessionId: 'ksid-1', update: { sessionUpdate: 'tool_call_update', toolCallId: '0:t_edit', title: 'Editing app.js', kind: 'edit', status: 'in_progress', locations: [{ path: 'C:\\ws\\app.js' }], rawInput: { file_path: 'C:\\ws\\app.js' } } } });
    kEvMod.handleUpdate(kEvAgent, { params: { sessionId: 'ksid-1', update: { sessionUpdate: 'tool_call_update', toolCallId: '0:t_edit', status: 'completed', rawOutput: 'ok' } } });
    const storedEditTool = kEvSess.events.find((e) => e.t === 'tool' && e.id === '0:t_edit');
    assert.equal(storedEditTool?.path, 'C:\\ws\\app.js', 'tool_call_update merges Kimi locations path onto stored tool card');
    assert.deepEqual(storedEditTool?.rawInput, { file_path: 'C:\\ws\\app.js' }, 'tool_call_update merges Kimi rawInput onto stored tool card');
    assert.deepEqual(recordedPreWrites, ['C:\\ws\\app.js'], 'Kimi in_progress edit upgrade triggers checkpoint recordPreWrite');

    // Kimi usage_update updates lastCtxUsed for custom:* models
    kEvMod.handleUpdate(kEvAgent, { params: { sessionId: 'ksid-1', update: { sessionUpdate: 'usage_update', used: 42000, size: 1048576 } } });
    assert.equal(kEvSess.lastCtxUsed, 42000, 'Kimi usage_update updates lastCtxUsed for custom:* models');

    // Antigravity turnUsage usage_update live upserts the active turn ledger row (skipped when inactive or subagent)
    const turnUsageWrites = [];
    const agyEvMod = createAcpEvents(makeAcpEventsDeps({
      panelSessions: new Map([[kEvSess.id, kEvSess]]),
      resolveModelMaxContext: () => 1048576,
      recordTokenUsage: (opts) => { turnUsageWrites.push(opts); return true; },
    }));
    kEvSess._activeTurnLedgerId = 'main:kEvSess:turn-live-1';
    kEvSess._activeTurnLedgerTs = 1700000000000;
    kEvSess.model = 'gemini-4-neon';
    agyEvMod.handleUpdate(kEvAgent, {
      params: { sessionId: 'ksid-1', update: { sessionUpdate: 'usage_update', used: 17939, size: 1048576, _meta: { antigravity: { turnUsage: { inputTokens: 17194, outputTokens: 745, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 560, totalTokens: 17939 } } } } },
    });
    assert.equal(turnUsageWrites.length, 1, 'turnUsage update triggers live ledger write');
    assert.equal(turnUsageWrites[0].id, 'main:kEvSess:turn-live-1');
    assert.equal(turnUsageWrites[0].upsert, true, 'live turnUsage writes use upsert mode');
    assert.equal(turnUsageWrites[0].ts, 1700000000000, 'live upsert keeps fixed turn-start timestamp');
    kEvSess._activeTurnLedgerId = null;
    agyEvMod.handleUpdate(kEvAgent, {
      params: { sessionId: 'ksid-1', update: { sessionUpdate: 'usage_update', used: 17939, size: 1048576, _meta: { antigravity: { turnUsage: { inputTokens: 17194, outputTokens: 745 } } } } },
    });
    assert.equal(turnUsageWrites.length, 1, 'turnUsage outside active turn does not overwrite ledger rows');

    // Check support_efforts strips 'off' (Kimi Code auto-prepends 'off' when always_thinking is absent)
    const dsBlock = built.content.slice(built.content.indexOf(`[models."${dsSlug}/deepseek-v4.1-flash"]`));
    const dsSection = dsBlock.slice(0, dsBlock.indexOf('\n\n'));
    assert.ok(dsSection.includes('support_efforts = ["low", "high"]'), 'strips off from support_efforts to avoid duplicate off option');
    assert.ok(!dsSection.includes('"always_thinking"'), 'model supporting off does not set always_thinking');
    assert.ok(!dsSection.includes('"image_in"'), 'model with supportsImageIn:false omits image_in');

    // syncKimiHomeConfig idempotent write & change detection
    const sync1 = syncKimiHomeConfig({ DATA_DIR: tmpDir, ROOT_DIR, CFG: { port: 7791 }, settings });
    assert.equal(sync1.changed, true, 'first sync writes config.toml');
    assert.ok(fs.existsSync(sync1.configPath), 'config.toml exists in isolated kimi-home');
    const sync2 = syncKimiHomeConfig({ DATA_DIR: tmpDir, ROOT_DIR, CFG: { port: 7791 }, settings });
    assert.equal(sync2.changed, false, 'second identical sync skips redundant disk write');

    // 3. wire.jsonl cumulative usage reading & per-turn diff
    const kimiSid = 'kimi-sess-001';
    const wireDir = path.join(tmpDir, 'kimi-home', 'sessions', 'hash_abc', kimiSid, 'agents', 'main');
    fs.mkdirSync(wireDir, { recursive: true });
    const wirePath = path.join(wireDir, 'wire.jsonl');
    fs.writeFileSync(wirePath, [
      JSON.stringify({ type: 'step', usage: { inputOther: 1000, inputCacheRead: 500, inputCacheCreation: 200, output: 150 } }),
      JSON.stringify({ type: 'noise', text: 'no usage here' }),
    ].join('\n') + '\n', 'utf8');
    const beforeUsage = readKimiSessionCumulativeUsage(tmpDir, kimiSid);
    assert.deepEqual(beforeUsage, {
      inputTokens: 1000,
      outputTokens: 150,
      cachedReadTokens: 500,
      cachedWriteTokens: 200,
      totalTokens: 1850,
    });
    fs.appendFileSync(wirePath, JSON.stringify({
      type: 'step',
      payload: { usage: { input_other: 400, input_cache_read: 1200, input_cache_creation: 0, output: 300 } },
    }) + '\n', 'utf8');
    const afterUsage = readKimiSessionCumulativeUsage(tmpDir, kimiSid);
    const delta = diffCumulativeUsage(beforeUsage, afterUsage);
    assert.deepEqual(delta, {
      inputTokens: 400,
      outputTokens: 300,
      cachedReadTokens: 1200,
      cachedWriteTokens: 0,
      totalTokens: 1900,
    }, 'diffCumulativeUsage extracts exact per-turn token delta from wire.jsonl');

    // 3b. Byte-offset wire.jsonl cursor skips prediction scope and survives incremental reads
    const offsetBefore = getKimiWireFileSize(tmpDir, kimiSid);
    fs.appendFileSync(wirePath, [
      JSON.stringify({ type: 'step', usageScope: 'prediction', usage: { inputOther: 99999, output: 88888 } }),
      JSON.stringify({ type: 'step', payload: { usage: { input_other: 250, input_cache_read: 50, input_cache_creation: -10, output: 120 } } }),
    ].join('\n') + '\n', 'utf8');
    const offsetRes = readKimiUsageDeltaFromOffset(tmpDir, kimiSid, offsetBefore);
    assert.deepEqual(offsetRes.usage, {
      inputTokens: 250,
      outputTokens: 120,
      cachedReadTokens: 50,
      cachedWriteTokens: 0,
      totalTokens: 420,
    }, 'readKimiUsageDeltaFromOffset skips prediction rows and clamps negative values');
    assert.ok(offsetRes.nextOffset > offsetBefore, 'readKimiUsageDeltaFromOffset advances byte cursor');
    const offsetResEmpty = readKimiUsageDeltaFromOffset(tmpDir, kimiSid, offsetRes.nextOffset);
    assert.equal(offsetResEmpty.usage, null, 'subsequent read at unchanged cursor returns null');

    // 3b-step. step.end delta parser returns exact per-step context water level, tokens and decode timing
    const stepOffsetBefore = getKimiWireFileSize(tmpDir, kimiSid);
    fs.appendFileSync(wirePath, [
      JSON.stringify({
        type: 'context.append_loop_event',
        time: 1797989720101,
        event: { type: 'step.begin', uuid: 'st-1', turnId: '0', step: 1 },
      }),
      JSON.stringify({
        type: 'context.append_loop_event',
        time: 1797989720101,
        event: {
          type: 'step.end', uuid: 'st-1', turnId: '0', step: 1, finishReason: 'tool_use',
          usage: { inputOther: 3756, output: 1043, inputCacheRead: 14592, inputCacheCreation: 100 },
          llmFirstTokenLatencyMs: 2881, llmStreamDurationMs: 5476,
        },
      }),
    ].join('\n') + '\n', 'utf8');
    const stepRes = readKimiStepEndDeltaFromOffset(tmpDir, kimiSid, stepOffsetBefore);
    assert.equal(stepRes.steps.length, 1, 'step.end delta parser ignores non step.end loop events');
    assert.deepEqual(stepRes.steps[0], {
      id: 'st-1', time: 1797989720101,
      inputTokens: 3756, outputTokens: 1043, cachedReadTokens: 14592, cachedWriteTokens: 100,
      contextUsed: 3756 + 14592 + 100 + 1043, ttftMs: 2881, decodeMs: 5476,
    }, 'step.end contextUsed equals input + cache + output and exposes exact TTFT/decodeMs');
    assert.equal(readKimiStepEndDeltaFromOffset(tmpDir, kimiSid, stepRes.nextOffset).steps.length, 0, 'step cursor advances cleanly');

    // 3c. Audit root-cause regressions: allow_once, explore whitelist, pure-tool TPS, 0-byte checkpoint, tombstones, strict resolveInternalSession
    {
      const permAgent = { harness: 'agy', lastUsedAt: 0, updateSink: new Map(), perm: new Map(), caps: { commands: [] } };
      const permSess = { id: 'sess-perm-reg', sid: 'sid-perm-reg', agent: permAgent, mode: 'auto', busy: true, sse: new Set(), events: [], subagents: new Map() };
      const subPerms = new Map([['sid-explore-1', { agentType: 'explore', parentMode: 'auto', parentSessionId: permSess.id }]]);
      const permEvMod = createAcpEvents(makeAcpEventsDeps({
        panelSessions: new Map([[permSess.id, permSess]]),
        resolveModelMaxContext: () => 256000,
        subagentPerms: subPerms,
      }));
      // Auto mode must pick allow_once, NEVER allow_always even if allow_always appears first
      const autoRes = await permEvMod.handlePermission(permAgent, {
        params: {
          sessionId: 'sid-perm-reg',
          toolCall: { title: 'Edit file', kind: 'edit', rawInput: { path: 'a.js' } },
          options: [
            { optionId: 'always-1', kind: 'allow_always', name: 'Always' },
            { optionId: 'once-1', kind: 'allow_once', name: 'Once' },
            { optionId: 'reject-1', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      assert.equal(autoRes?.outcome?.optionId, 'once-1', 'auto mode strictly picks allow_once and never allow_always');

      // Subagent inherits parent session's live permission mode (no artificial explore shell-whitelist rejection)
      const subAutoRes = await permEvMod.handlePermission(permAgent, {
        params: {
          sessionId: 'sid-explore-1',
          toolCall: { title: 'run_command', kind: 'execute', rawInput: { CommandLine: 'git status > out.txt' } },
          options: [
            { optionId: 'once-sub', kind: 'allow_once', name: 'Once' },
            { optionId: 'rej-sub', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      assert.equal(subAutoRes?.outcome?.optionId, 'once-sub', 'subagent inherits parent auto mode with allow_once');

      permSess.mode = 'plan';
      const subPlanRes = await permEvMod.handlePermission(permAgent, {
        params: {
          sessionId: 'sid-explore-1',
          toolCall: { title: 'run_command', kind: 'execute', rawInput: { CommandLine: 'git status > out.txt' } },
          options: [
            { optionId: 'once-plan', kind: 'allow_once', name: 'Once' },
            { optionId: 'rej-plan', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      assert.equal(subPlanRes?.outcome?.optionId, 'rej-plan', 'subagent still rejects write/exec when parent session is in plan mode');
      permSess.mode = 'auto';

      // Pure-tool step sets tps:null & tpsSkipped instead of inflating tok/s; >2500 tok timed decode is preserved
      const pureToolHost = { _metricSteps: [{ ttftMs: 420, decodeMs: 0, decodeMeasurable: false, outputTokens: null }] };
      const pureMeta = permEvMod.buildDshTurnMeta(pureToolHost, { outputTokens: 800 }, { turnOutputTokens: 800 });
      assert.equal(pureMeta.tps, null, 'pure-tool untimed turn reports tps:null');
      assert.equal(pureMeta.tpsSkipped, 'has_untimed_tool_step', 'pure-tool untimed turn reports tpsSkipped reason');

      const bigDecodeHost = { _metricSteps: [{ ttftMs: 300, decodeMs: 4000, decodeMeasurable: true, outputTokens: null }] };
      const bigMeta = permEvMod.buildDshTurnMeta(bigDecodeHost, { outputTokens: 4000 }, { turnOutputTokens: 4000 });
      assert.equal(bigMeta.decodeTokens, 4000, 'decodeTokens > 2500 is preserved rather than zeroed');
      assert.equal(bigMeta.tps, 1000, 'big timed decode computes exact tok/s');

      // 回合结束 meta.ttftMs 必须与实时均值同口径（步均值 ttftSumMs/ttftSteps），并保留首步 firstStepTtftMs
      const multiStepMetaHost = {
        _metricSteps: [
          { ttftMs: 1200, decodeMs: 2000, decodeMeasurable: true, outputTokens: null },
          { ttftMs: 3000, decodeMs: 2000, decodeMeasurable: true, outputTokens: null },
        ],
        _firstStepTtftMs: 1200,
        turnStartPerf: 0,
        turnStart: 0,
      };
      const multiStepMeta = permEvMod.buildDshTurnMeta(multiStepMetaHost, { outputTokens: 1000 }, { turnOutputTokens: 1000 });
      assert.equal(multiStepMeta.ttftMs, 2100, 'done.meta.ttftMs is mean of model-step TTFTs (1200+3000)/2, not first step 1200');
      assert.equal(multiStepMeta.firstStepTtftMs, 1200, 'done.meta.firstStepTtftMs keeps first-step TTFT for detail popover');
      assert.equal(multiStepMeta.ttftSteps, 2, 'done.meta.ttftSteps counts both model steps');
      assert.equal(multiStepMeta.ttftSumMs, 4200, 'done.meta.ttftSumMs sums model-step TTFTs');
      assert.equal(multiStepMeta.tps, 250, 'pure-text turn tps uses outputTokens/allDecodeMs (1000 / 4s = 250)');

      const mixedToolMetaHost = {
        _metricSteps: [
          { ttftMs: 1000, decodeMs: 1000, decodeMeasurable: true, outputTokens: null },
          { ttftMs: 2500, decodeMs: 0, decodeMeasurable: false, outputTokens: null },
        ],
        _firstStepTtftMs: 1000,
      };
      const mixedToolMeta = permEvMod.buildDshTurnMeta(mixedToolMetaHost, { outputTokens: 5000 }, { turnOutputTokens: 5000 });
      assert.equal(mixedToolMeta.ttftMs, 1750, 'TTFT mean includes pure-tool step TTFT (both are measurable response latencies)');
      assert.equal(mixedToolMeta.tps, null, 'native agy mixed untimed-tool turn never divides total tokens by partial text time');
      assert.equal(mixedToolMeta.tpsSkipped, 'has_untimed_tool_step', 'native agy mixed untimed-tool turn marks tpsSkipped consistently with bottom bar');
      const wireMixedHost = {
        _metricSteps: [
          { ttftMs: 1000, decodeMs: 1000, decodeMeasurable: true, outputTokens: 200 },
          { ttftMs: 2500, decodeMs: 0, decodeMeasurable: false, outputTokens: 50 },
        ],
        _firstStepTtftMs: 1000,
      };
      const wireMixedMeta = permEvMod.buildDshTurnMeta(wireMixedHost, { outputTokens: 250 }, { turnOutputTokens: 250 });
      assert.equal(wireMixedMeta.tps, 200, 'wire per-step outputTokens turn uses sampled measurable tokens/decodeMs (200 tok / 1s) not 250 tok');

      // Antigravity per-step turnUsage delta + tool-emit/0ms decodeMeasurable guard:
      // 1) Tool step with single-packet thought (0ms stream) must be decodeMeasurable:false (no 315 tok/s inflation);
      // 2) Single-packet buffered thought + streamed text uses text tokens / chunkSpanMs;
      // 3) Multi-tool turn with a streamed final answer still computes real tok/s from final step delta instead of tps:null.
      const { computeAcpStepReading, recordAcpTurnUsageSample, consumeAcpStepUsageDelta } = await import('../../lib/acp-events.mjs');
      const agyStepHost = { _metricSteps: [], _firstStepTtftMs: null };
      // Step 1: 1 thought chunk (0ms span) + tool call emit + turnUsage=582 (thought=336)
      Object.assign(agyStepHost, {
        _acpStepClockExact: true, _acpStepStartPerf: 1000,
        _acpStepHasStream: true, _acpStepFirstStreamPerf: 10535, _acpStepLastStreamPerf: 10535,
        _acpStepFirstThoughtPerf: 10535, _acpStepLastThoughtPerf: 10535, _acpStepThoughtChunks: 1,
        _acpStepFirstChunkPerf: 0, _acpStepLastChunkPerf: 0, _acpStepChunkCount: 0,
        _acpStepHasToolEmit: true, _acpStepToolEmitPerf: 11000,
      });
      recordAcpTurnUsageSample(agyStepHost, { inputTokens: 1000, outputTokens: 582, thoughtTokens: 336, totalTokens: 1582 });
      const r1 = computeAcpStepReading(agyStepHost);
      assert.equal(r1.decodeMeasurable, false, 'tool-emitting / 0ms-stream step is never decodeMeasurable');
      const s1 = consumeAcpStepUsageDelta(agyStepHost, r1);
      agyStepHost._metricSteps.push(s1);
      // Step 2: 1 buffered thought chunk (348 tok) + streamed text (361 tok over 2700ms), cumulative turnUsage=1291 (thought=684)
      Object.assign(agyStepHost, {
        _acpStepClockExact: true, _acpStepStartPerf: 15000,
        _acpStepHasStream: true, _acpStepFirstStreamPerf: 21755, _acpStepLastStreamPerf: 25845,
        _acpStepFirstThoughtPerf: 21755, _acpStepLastThoughtPerf: 21755, _acpStepThoughtChunks: 1,
        _acpStepFirstChunkPerf: 23145, _acpStepLastChunkPerf: 25845, _acpStepChunkCount: 8,
        _acpStepHasToolEmit: false, _acpStepToolEmitPerf: 0,
      });
      recordAcpTurnUsageSample(agyStepHost, { inputTokens: 5002, outputTokens: 1291, thoughtTokens: 684, totalTokens: 6293 });
      const r2 = computeAcpStepReading(agyStepHost);
      assert.equal(r2.decodeMeasurable, true, 'pure answer step with >0ms stream is decodeMeasurable');
      const s2 = consumeAcpStepUsageDelta(agyStepHost, r2);
      assert.equal(s2.outputTokens, 361, 'single-packet buffered thought step subtracts pre-buffered thoughtTokens from text stream delta');
      assert.equal(s2.decodeMs, 2700, 'single-packet buffered thought step uses chunkSpanMs');
      agyStepHost._metricSteps.push(s2);
      const agyTwoStepMeta = permEvMod.buildDshTurnMeta(agyStepHost, { outputTokens: 1291 }, { turnOutputTokens: 1291 });
      assert.equal(agyTwoStepMeta.tps, 133.7, 'multi-step agy turn computes accurate 133.7 tok/s instead of inflated 315.6 tok/s');
      assert.equal(agyTwoStepMeta.tpsSkipped, undefined, 'multi-step agy turn with measured final answer does not drop speed with tpsSkipped');

      // Multi-tool agy turn where final answer streams BOTH thought and text (1357 delta tokens / 8594ms -> 157.9 tok/s)
      const agyMultiToolHost = { _metricSteps: [], _firstStepTtftMs: null };
      recordAcpTurnUsageSample(agyMultiToolHost, { inputTokens: 40000, outputTokens: 10199, thoughtTokens: 5564, totalTokens: 50199 });
      agyMultiToolHost._metricSteps.push(consumeAcpStepUsageDelta(agyMultiToolHost, { ttftMs: 6500, decodeMs: 0, decodeMeasurable: false, chunkSpanMs: 0, singleBufferedThought: false }));
      Object.assign(agyMultiToolHost, {
        _acpStepClockExact: true, _acpStepStartPerf: 100000,
        _acpStepHasStream: true, _acpStepFirstStreamPerf: 104976, _acpStepLastStreamPerf: 113570,
        _acpStepFirstThoughtPerf: 104976, _acpStepLastThoughtPerf: 108347, _acpStepThoughtChunks: 5,
        _acpStepFirstChunkPerf: 109268, _acpStepLastChunkPerf: 113570, _acpStepChunkCount: 12,
        _acpStepHasToolEmit: false, _acpStepToolEmitPerf: 0,
      });
      const rFinal = computeAcpStepReading(agyMultiToolHost);
      const sFinal = consumeAcpStepUsageDelta(agyMultiToolHost, rFinal, { inputTokens: 52341, outputTokens: 11556, thoughtTokens: 6271, totalTokens: 63897 });
      agyMultiToolHost._metricSteps.push(sFinal);
      const agyMultiToolMeta = permEvMod.buildDshTurnMeta(agyMultiToolHost, { outputTokens: 11556 }, { turnOutputTokens: 11556 });
      assert.equal(agyMultiToolMeta.tps, 157.9, 'multi-tool agy turn recovers real 157.9 tok/s from final step delta instead of hiding speed');
      assert.equal(agyMultiToolMeta.tpsSkipped, undefined, 'multi-tool agy turn with sampled final step has no tpsSkipped');

      // Short buffered burst (e.g. 62 tok in 66ms -> 946.5 tok/s, 50 tok in 46ms -> 1088.6 tok/s),
      // buffered-thought + short text burst bypass, and >20s inter-chunk idle gap must never fabricate tok/s.
      const { MIN_SPEED_DECODE_MS } = await import('../../lib/acp-events.mjs');
      const burstHost = {
        _metricSteps: [],
        _firstStepTtftMs: null,
        _acpStepClockExact: true, _acpStepStartPerf: 1000,
        _acpStepHasStream: true, _acpStepFirstStreamPerf: 3684, _acpStepLastStreamPerf: 3750,
        _acpStepFirstChunkPerf: 3684, _acpStepLastChunkPerf: 3750, _acpStepChunkCount: 2,
        _acpStepThoughtChunks: 0, _acpStepHasToolEmit: false, _acpStepToolEmitPerf: 0,
      };
      recordAcpTurnUsageSample(burstHost, { inputTokens: 1000, outputTokens: 62, totalTokens: 1062 });
      const rBurst = computeAcpStepReading(burstHost);
      assert.equal(rBurst.decodeMeasurable, false, `sub-${MIN_SPEED_DECODE_MS}ms / <3-chunk burst step is not decodeMeasurable`);
      assert.equal(rBurst.shortDecodeWindow, true, 'sub-500ms burst step reports shortDecodeWindow');
      burstHost._metricSteps.push(consumeAcpStepUsageDelta(burstHost, rBurst));
      const burstMeta = permEvMod.buildDshTurnMeta(burstHost, { outputTokens: 62 }, { turnOutputTokens: 62 });
      assert.equal(burstMeta.tps, null, '66ms/62tok burst turn never emits 946.5 tok/s');
      assert.equal(burstMeta.tpsSkipped, 'short_decode_window', 'burst turn sets short_decode_window skip reason');
      const burstStepMeta = permEvMod.buildDshStepMeta({ ttftMs: 2684, decodeMs: 66, outputTokens: 62 });
      assert.equal(burstStepMeta.tps, null, 'step_meta also rejects sub-500ms burst tps');

      const bufferedThoughtShortTextHost = {
        _metricSteps: [],
        _firstStepTtftMs: null,
        _acpStepClockExact: true, _acpStepStartPerf: 1000,
        _acpStepHasStream: true, _acpStepFirstStreamPerf: 2000, _acpStepLastStreamPerf: 4200,
        _acpStepFirstThoughtPerf: 2000, _acpStepLastThoughtPerf: 2000, _acpStepThoughtChunks: 1,
        _acpStepFirstChunkPerf: 4080, _acpStepLastChunkPerf: 4200, _acpStepChunkCount: 2,
        _acpStepHasToolEmit: false, _acpStepToolEmitPerf: 0,
      };
      recordAcpTurnUsageSample(bufferedThoughtShortTextHost, { inputTokens: 1000, outputTokens: 400, thoughtTokens: 320, totalTokens: 1400 });
      const sBufShort = consumeAcpStepUsageDelta(bufferedThoughtShortTextHost, computeAcpStepReading(bufferedThoughtShortTextHost));
      assert.equal(sBufShort.decodeMeasurable, false, 'buffered-thought step cannot bypass min window via 120ms text burst');
      assert.equal(sBufShort.shortDecodeWindow, true, 'buffered-thought short text burst marks shortDecodeWindow');

      const idleGapHost = {
        _metricSteps: [],
        _firstStepTtftMs: null,
        _acpStepClockExact: true, _acpStepStartPerf: 1000,
        _acpStepHasStream: true, _acpStepFirstStreamPerf: 3000, _acpStepLastStreamPerf: 61463,
        _acpStepFirstChunkPerf: 3000, _acpStepLastChunkPerf: 61463, _acpStepChunkCount: 20,
        _acpStepHasLongIdleGap: true, _acpStepHasToolEmit: false, _acpStepToolEmitPerf: 0,
      };
      const rGap = computeAcpStepReading(idleGapHost);
      assert.equal(rGap.decodeMeasurable, false, 'step spanning >20s silent idle gap is not decodeMeasurable');
      assert.equal(rGap.idleGapInStep, true, 'idle gap step sets idleGapInStep');
      idleGapHost._metricSteps.push(consumeAcpStepUsageDelta(idleGapHost, rGap, { outputTokens: 2737 }));
      const gapMeta = permEvMod.buildDshTurnMeta(idleGapHost, { outputTokens: 2737 }, { turnOutputTokens: 2737 });
      assert.equal(gapMeta.tps, null, 'background-wait step never drags speed down to 46.8 tok/s');
      assert.equal(gapMeta.tpsSkipped, 'idle_gap_in_step', 'idle gap turn reports idle_gap_in_step');

      // Strict resolveInternalSession returns null when explicit session ID does not exist
      assert.equal(sessStore.resolveInternalSession({ session: 'nonexistent-session-id', cwd: tmpDir }), null, 'explicit unknown session never falls back to another session');

      // Checkpoint: existing 0-byte file overwritten via Write is restored to 0 bytes (NOT deleted!)
      const { createTurnCheckpointStore } = await import('../../lib/turn-checkpoint.mjs');
      const cpDir = path.join(tmpDir, 'cp-zero-ws');
      fs.mkdirSync(cpDir, { recursive: true });
      const zeroFile = path.join(cpDir, 'empty.txt');
      fs.writeFileSync(zeroFile, '', 'utf8');
      const cpZeroStore = createTurnCheckpointStore({ DATA_DIR: tmpDir, log: () => {} });
      const cpZeroHandle = await cpZeroStore.beginTurnCheckpoint({ sessionId: 'sess-zero', cwd: cpDir, turnIndex: 1 });
      cpZeroStore.recordPreText(cpZeroHandle, zeroFile, '', { kind: 'write' });
      fs.writeFileSync(zeroFile, 'written content', 'utf8');
      const cpZeroFin = await cpZeroStore.finalizeTurnCheckpoint(cpZeroHandle, { toolFiles: [zeroFile], scanWorkspace: false });
      const cpZeroRestore = cpZeroStore.restoreTurnCheckpoint({ sessionId: 'sess-zero', checkpointId: cpZeroFin.id });
      assert.equal(cpZeroRestore.ok, true);
      assert.equal(fs.existsSync(zeroFile), true, 'existing 0-byte file is NOT deleted on restore');
      assert.equal(fs.readFileSync(zeroFile, 'utf8'), '', 'existing 0-byte file is restored to empty content');

      // Checkpoint anti-crosstalk: read-only display titles & safe PowerShell pipelines stay tool-only; active sibling edits are never stolen
      const { isReadOnlyShellCommand } = await import('../../lib/turn-checkpoint.mjs');
      assert.equal(isReadOnlyShellCommand('Get-ChildItem src | ForEach-Object { $_.Name }'), true, 'read-only PowerShell ForEach-Object pipeline does not trigger workspace scan');
      assert.equal(isReadOnlyShellCommand('Get-ChildItem src | ForEach-Object { Set-Content $_.FullName "x" }'), false, 'mutating PowerShell ForEach-Object fails closed');
      assert.equal(
        analyzeTurnToolEvents([{ t: 'tool', id: 'ro-1', kind: 'other', title: 'Read README.md', status: 'completed' }]).needsWorkspaceScan,
        false,
        'Antigravity read-only display title with kind=other never triggers workspace scan',
      );
      const isoGitDir = path.join(tmpDir, 'cp-iso-git');
      fs.mkdirSync(isoGitDir, { recursive: true });
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['init'], { cwd: isoGitDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: isoGitDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: isoGitDir, stdio: 'ignore' });
      const sharedCss = path.join(isoGitDir, 'shared.css');
      fs.writeFileSync(sharedCss, 'body { color: #111; }\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: isoGitDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: isoGitDir, stdio: 'ignore' });
      const hPeerA = await cpZeroStore.beginTurnCheckpoint({ sessionId: 'peer-A', cwd: isoGitDir, turnMsgId: 'mA' });
      cpZeroStore.recordExplicitTouch(hPeerA, sharedCss);
      // Session B starts AFTER peer A touched shared.css, and finishes BEFORE peer A finalizes
      await new Promise((r) => setTimeout(r, 300));
      const hPeerB = await cpZeroStore.beginTurnCheckpoint({ sessionId: 'peer-B', cwd: isoGitDir, turnMsgId: 'mB' });
      fs.writeFileSync(sharedCss, 'body { color: #000; }\n', 'utf8');
      const finB = await cpZeroStore.finalizeTurnCheckpoint(hPeerB, { toolFiles: [], scanWorkspace: true });
      assert.equal(finB, null, 'sibling session B scanning workspace must not steal file owned by active peer A');
      const finA = await cpZeroStore.finalizeTurnCheckpoint(hPeerA, { toolFiles: [sharedCss], scanWorkspace: false });
      assert.equal(finA?.totalFiles, 1, 'peer A retains exact attribution for its own edit');

      // Shell delete ownership + read-only lazy MCP / HTTP inspection must never cross-contaminate sibling sessions
      assert.equal(isReadOnlyShellCommand('curl -s http://127.0.0.1:7791/api/health'), true, 'read-only curl GET does not trigger workspace scan');
      assert.equal(isReadOnlyShellCommand('curl -s http://127.0.0.1:7791/api/health -o out.json'), false, 'curl -o fails closed');
      assert.equal(isReadOnlyShellCommand('Get-NetTCPConnection -LocalPort 7791 | Select-Object OwningProcess'), true, 'read-only Get-NetTCPConnection does not trigger workspace scan');
      assert.equal(
        analyzeTurnToolEvents([
          { t: 'tool', id: 'mcp-ro-1', kind: 'other', title: 'mcp_tool_call', rawInput: { server: 'chrome-devtools', tool: 'evaluate_script', arguments: { function: '() => 1' } }, status: 'completed' },
          { t: 'tool', id: 'mcp-ro-2', kind: 'other', title: 'mcp_tool_call', rawInput: { server: 'gitee-repo', tool: 'gitee_repo', arguments: { action: 'status' } }, status: 'completed' },
          { t: 'tool', id: 'ro-find', kind: 'other', title: 'find_by_name', status: 'completed' },
        ]).needsWorkspaceScan,
        false,
        'read-only chrome-devtools/gitee_repo MCP calls and find_by_name skip whole-repo scan',
      );
      assert.equal(
        analyzeTurnToolEvents([
          { t: 'tool', id: 'mcp-wr-1', kind: 'other', title: 'mcp_tool_call', rawInput: { server: 'gitee-repo', tool: 'gitee_clone', arguments: { repo: 'a/b' } }, status: 'completed' },
        ]).needsWorkspaceScan,
        true,
        'mutating MCP tool gitee_clone still triggers workspace scan',
      );
      const delTarget = path.join(isoGitDir, 'old-bridge.mjs');
      fs.writeFileSync(delTarget, 'export const old = 1;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: isoGitDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'add old-bridge'], { cwd: isoGitDir, stdio: 'ignore' });
      const hShellA = await cpZeroStore.beginTurnCheckpoint({ sessionId: 'peer-shell-A', cwd: isoGitDir, turnMsgId: 'mSA' });
      const hShellB = await cpZeroStore.beginTurnCheckpoint({ sessionId: 'peer-shell-B', cwd: isoGitDir, turnMsgId: 'mSB' });
      cpZeroStore.recordShellTouch(hShellA, `Remove-Item -LiteralPath '${delTarget}' -Force`);
      fs.unlinkSync(delTarget);
      const finShellB = await cpZeroStore.finalizeTurnCheckpoint(hShellB, { toolFiles: [], scanWorkspace: true });
      assert.equal(finShellB, null, 'sibling session B scanning workspace must not steal file deleted by peer A Remove-Item');
      const finShellA = await cpZeroStore.finalizeTurnCheckpoint(hShellA, { toolFiles: [], scanWorkspace: true });
      assert.equal(finShellA?.totalFiles, 1, 'peer A accurately owns the file it deleted via Remove-Item');

      // Streaming readKimiSessionCumulativeUsage accurately aggregates across >256KB chunk boundaries
      const { readKimiSessionCumulativeUsage } = await import('../../lib/kimi-config.mjs');
      const bigSid = 'kimi_big_stream_01';
      const bigWire = path.join(tmpDir, 'kimi-home', 'sessions', 'wd_test', bigSid, 'agents', 'main', 'wire.jsonl');
      fs.mkdirSync(path.dirname(bigWire), { recursive: true });
      const padLine = JSON.stringify({ type: 'context.append_loop_event', event: { type: 'content.part', text: 'x'.repeat(2048) } });
      const bigLines = [
        JSON.stringify({ type: 'usage.record', usageScope: 'turn', usage: { inputOther: 1000, output: 200, inputCacheRead: 500, inputCacheCreation: 0 } }),
        ...Array.from({ length: 160 }, () => padLine),
        JSON.stringify({ type: 'usage.record', usageScope: 'turn', usage: { inputOther: 300, output: 100, inputCacheRead: 2000, inputCacheCreation: 50 } }),
      ];
      fs.writeFileSync(bigWire, bigLines.join('\n') + '\n', 'utf8');
      const streamedUsage = readKimiSessionCumulativeUsage(tmpDir, bigSid);
      assert.equal(streamedUsage?.inputTokens, 1300, 'chunked wire scanner sums inputTokens across 256KB boundary');
      assert.equal(streamedUsage?.outputTokens, 300, 'chunked wire scanner sums outputTokens across 256KB boundary');
      assert.equal(streamedUsage?.cachedReadTokens, 2500, 'chunked wire scanner sums cachedReadTokens across 256KB boundary');
      assert.equal(streamedUsage?.cachedWriteTokens, 50, 'chunked wire scanner sums cachedWriteTokens across 256KB boundary');

      // Kimi lifecycle delta tracks foreground-turned-background tasks, detached terminations, agent turns, and prompt.aborted
      const lcSid = 'kimi_lc_01';
      const lcWire = path.join(tmpDir, 'kimi-home', 'sessions', 'wd_test', lcSid, 'agents', 'main', 'wire.jsonl');
      fs.mkdirSync(path.dirname(lcWire), { recursive: true });
      fs.writeFileSync(lcWire, [
        JSON.stringify({ type: 'turn.prompt', promptId: 'p1' }),
        JSON.stringify({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId: '0', step: 1 } }),
        JSON.stringify({ type: 'task.started', info: { taskId: 'fg-detached-1', status: 'running', detached: false } }),
        JSON.stringify({ type: 'task.started', info: { taskId: 'fg-normal-1', status: 'running', detached: false } }),
        JSON.stringify({ type: 'task.terminated', info: { taskId: 'fg-normal-1', status: 'completed', detached: false } }),
        JSON.stringify({ type: 'turn.ended', turnId: 0, reason: 'completed' }),
        JSON.stringify({ type: 'prompt.aborted', promptId: 'p1' }),
        JSON.stringify({ type: 'task.terminated', info: { taskId: 'fg-detached-1', status: 'completed', detached: true } }),
        JSON.stringify({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId: '1', step: 1 } }),
      ].join('\n') + '\n', 'utf8');
      const lcDelta = readKimiLifecycleDeltaFromOffset(tmpDir, lcSid, 0);
      assert.deepEqual(lcDelta.startedPromptIds, ['p1']);
      assert.deepEqual(lcDelta.endedPromptIds, ['p1'], 'prompt.aborted closes startedPromptIds');
      assert.deepEqual(lcDelta.startedTaskIds, ['fg-detached-1', 'fg-normal-1'], 'captures foreground-started tasks that may auto-background');
      assert.deepEqual(lcDelta.terminatedTaskIds, ['fg-normal-1', 'fg-detached-1']);
      assert.deepEqual(lcDelta.terminatedDetachedTaskIds, ['fg-detached-1'], 'distinguishes detached task termination for wakeup settle window');
      assert.deepEqual(lcDelta.startedTurnIds, ['0', '1'], 'tracks kernel-started wakeup turns without turn.prompt');
      assert.deepEqual(lcDelta.endedTurnIds, ['0'], 'keeps active wakeup turnId open until turn.ended');
      assert.equal(lcDelta.turnContinuation, false, 'plain turn.ended without continuation=turn does not flag turnContinuation');

      // prompt.steered / turn.ended(continuation="turn") signals Kimi immediate next-turn handoff
      const lcContSid = 'kimi_lc_cont_02';
      const lcContWire = path.join(tmpDir, 'kimi-home', 'sessions', 'wd_test', lcContSid, 'agents', 'main', 'wire.jsonl');
      fs.mkdirSync(path.dirname(lcContWire), { recursive: true });
      fs.writeFileSync(lcContWire, [
        JSON.stringify({ type: 'turn.prompt', promptId: 'p-cont' }),
        JSON.stringify({ type: 'prompt.steered', activePromptId: 'p-cont', promptIds: ['task:b1:completed'] }),
        JSON.stringify({ type: 'turn.ended', turnId: 0, reason: 'completed', continuation: 'turn' }),
        JSON.stringify({ type: 'prompt.completed', promptId: 'p-cont', reason: 'completed' }),
      ].join('\n') + '\n', 'utf8');
      const lcContDelta = readKimiLifecycleDeltaFromOffset(tmpDir, lcContSid, 0);
      assert.equal(lcContDelta.turnContinuation, true, 'detects prompt.steered + continuation=turn handoff');

      // Persistent deletion tombstone cleans Kimi session artifacts on persist/boot
      const tombSid = 'kimi_tomb_01';
      const tombKimiDir = path.join(tmpDir, 'kimi-home', 'sessions', 'h1', tombSid);
      fs.mkdirSync(tombKimiDir, { recursive: true });
      fs.writeFileSync(path.join(tombKimiDir, 'wire.jsonl'), '{}\n', 'utf8');
      sessStore.markSessionDeleted('dead-panel-1', { sid: tombSid });
      sessStore.persistSessionsSync();
      assert.equal(fs.existsSync(tombKimiDir), false, 'persistent tombstone purges Kimi session directory');
    }

    // 4. session-ask.mjs unified interactive card service (single & batch + abort)
    const emitted = [];
    const sess = { id: 'ask-sess-1', asks: new Map(), waitingUserCount: 0 };
    const askSvc = createSessionAskService({
      CFG: { askTimeoutMs: 5000 },
      log: () => {},
      isSessionTurnActive: () => true,
      emitTo: () => {},
      emitSession: (_s, ev) => emitted.push(ev),
      getSessionAwaitingKind: (s) => (s.waitingUserCount > 0 ? 'answer' : null),
      notifySessionsListChanged: () => {},
    });
    const batchPromise = askSvc.askUserBatchInSession(sess, [
      { question: '问题一？', options: [{ label: '甲' }, { label: '乙' }] },
      { question: '问题二？', options: [{ label: '丙' }] },
    ]);
    assert.equal(sess.asks.size, 2, 'batch ask registers both ask cards');
    assert.equal(sess.waitingUserCount, 2, 'batch ask increments waitingUserCount by 2');
    const askEvs = emitted.filter((e) => e.t === 'ask');
    assert.equal(askEvs.length, 2, 'emits both ask events with batch metadata');
    assert.ok(askEvs[0].batchId && askEvs[0].batchId === askEvs[1].batchId, 'shares batchId across batch');
    sess.asks.get(askEvs[0].askId)('乙');
    sess.asks.get(askEvs[1].askId)('丙');
    const batchRes = await batchPromise;
    assert.equal(batchRes.ok, true);
    assert.deepEqual(batchRes.answers.map((a) => a.answer), ['乙', '丙']);
    assert.equal(sess.waitingUserCount, 0, 'resets waitingUserCount when all cards settled');

    // 4b. MCP liveTimeoutMs caps live wait below client 60s timeout and releases s.asks on abort/timeout
    const capEmitted = [];
    const sessCap = { id: 'ask-cap', events: [], asks: new Map(), waitingUserCount: 0 };
    const askSvcCap = createSessionAskService({
      CFG: { askTimeoutMs: 170000 },
      log: () => {},
      isSessionTurnActive: () => true,
      emitTo: () => {},
      emitSession: (s, ev) => { s.events.push(ev); capEmitted.push(ev); },
      getSessionAwaitingKind: (s) => (s.waitingUserCount > 0 ? 'answer' : null),
      notifySessionsListChanged: () => {},
    });
    const capPromise = askSvcCap.askUserBatchInSession(sessCap, [
      { question: '实时等待上限？', options: [{ label: '好' }], fromMcp: true, liveTimeoutMs: 45000 },
    ]);
    const capAskEv = capEmitted.find((e) => e.t === 'ask');
    const capDone = sessCap.asks.get(capAskEv.askId);
    assert.ok(capDone, 'cap ask waiter registered');
    assert.equal(capDone.liveDeadline - capDone.createdAt, 45000, 'liveTimeoutMs caps MCP live wait below default 170s');
    capDone(''); // 与超时/断连 onAbort 释放路径一致
    const capRes = await capPromise;
    assert.equal(capRes.ok, true);
    assert.equal(sessCap.asks.size, 0, 'expired live waiter is removed from s.asks so late answers take followup path');
    assert.equal(sessCap.waitingUserCount, 0);

    // 4c. ask-mcp.mjs 收到 notifications/cancelled 后中止内部 HTTP 连接且不回写迟到响应
    const { spawn } = await import('node:child_process');
    const mcpTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-mcp-cancel-'));
    fs.writeFileSync(path.join(mcpTmp, '.internal-token'), 'tok-test', 'utf8');
    const receivedPosts = [];
    const fakeGw = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const entry = { body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'), closed: false };
        req.on('close', () => { entry.closed = true; });
        res.on('close', () => { entry.closed = true; });
        receivedPosts.push(entry);
        // 故意不响应，模拟用户迟迟未点卡片
      });
    });
    await new Promise((resolve) => fakeGw.listen(0, '127.0.0.1', resolve));
    const gwPort = fakeGw.address().port;
    const child = spawn(process.execPath, [path.join(ROOT_DIR, 'ask-mcp.mjs'), '--port', String(gwPort), '--session', 'sess-test'], {
      cwd: ROOT_DIR,
      env: { ...process.env, AGY_ACP_DATA_DIR: mcpTmp, AGY_INTERNAL_TOKEN: 'tok-test' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const replies = [];
    let outBuf = '';
    child.stdout.on('data', (c) => {
      outBuf += c.toString('utf8');
      let idx = outBuf.indexOf('\n');
      while (idx >= 0) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (line) { try { replies.push(JSON.parse(line)); } catch { /* ignore */ } }
        idx = outBuf.indexOf('\n');
      }
    });
    const sendRpc = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    const waitUntil = async (fn, label, ms = 3500) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('timeout waiting: ' + label);
    };
    try {
      sendRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await waitUntil(() => replies.some((r) => r.id === 1), 'initialize reply');
      sendRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask_user', arguments: { question: '取消测试？', options: [{ label: 'A' }] } } });
      await waitUntil(() => receivedPosts.length === 1, 'gateway received /_internal/ask');
      const lt = Number(receivedPosts[0].body.liveTimeoutMs || 0);
      assert.ok(lt >= 5000 && lt < 60000, `ask-mcp requests bounded liveTimeoutMs below Pi 60s timeout (got ${lt})`);
      sendRpc({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2, reason: 'Request timed out' } });
      await waitUntil(() => receivedPosts[0].closed, 'internal HTTP connection closed on MCP cancel');
      sendRpc({ jsonrpc: '2.0', id: 99, method: 'ping' });
      await waitUntil(() => replies.some((r) => r.id === 99), 'child survives cancel and answers ping');
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(!replies.some((r) => r.id === 2), 'no late tool response written for cancelled request id');
    } finally {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      try { fakeGw.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise((resolve) => fakeGw.close(() => resolve()));
      fs.rmSync(mcpTmp, { recursive: true, force: true, maxRetries: 5 });
    }
  } finally {
    if (prevIso === undefined) delete process.env.AGY_ACP_ISOLATED;
    else process.env.AGY_ACP_ISOLATED = prevIso;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  console.log('[smoke] kimi-config TOML/wire-usage & session-ask checks passed');
}

export async function runHarnessEfficiencyAndSubagentChecks() {
  // 1. Subagent runtime routes omitted-model calls to configured subagentModel/subagentThinking & dispatches custom models to kimi ACP
  const fakeSettings = {
    subagentModel: 'custom:deepseek:deepseek-chat',
    subagentThinking: 'low',
    defaultModel: 'gemini-4-neon-high',
    defaultThinking: 'high',
  };
  let capturedAgentHarness = '';
  let capturedModelSet = '';
  const fakeCustomModels = [
    { id: 'custom:deepseek:deepseek-chat', name: 'DeepSeek Chat', displayName: 'DeepSeek Chat', providerName: 'DeepSeek', defaultEffort: 'low' },
  ];
  const subRt = createSubagentRuntime(makeSubagentRuntimeDeps({
    CFG: { promptTimeoutMs: 5000 },
    settings: fakeSettings,
    getAgent: async (_cwd, harnessId) => {
      capturedAgentHarness = harnessId || '';
      return {
        harness: harnessId || 'agy',
        updateSink: new Map(),
        caps: { models: [], modes: [], thoughtConfigId: 'thinking', thoughtOptions: ['low', 'high'], usesConfigOptionModel: true },
        conn: {
          agent: {
            async request(method, params) {
              if (method === 'session/set_config_option' && params.configId === 'model') {
                capturedModelSet = params.value;
                return { configOptions: [{ id: 'thinking', category: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }] };
              }
              if (method === 'session/set_config_option') {
                return { configOptions: [{ id: 'thinking', category: 'thought_level', currentValue: params.value, options: [{ value: 'low' }, { value: 'high' }] }] };
              }
              if (method === 'session/prompt') return { stopReason: 'end_turn', usage: null };
              return {};
            },
            async notify() {},
          },
        },
      };
    },
    publicSwarm: () => null,
    ensureSessionSwarm: () => ({ memberIds: [] }),
    appendSwarmPost: () => {},
    listCustomModels: () => fakeCustomModels,
    parseCustomModel: (id) => (String(id).startsWith('custom:') ? { provider: { id: 'deepseek' }, model: 'deepseek-chat' } : null),
    requestSessionNew: async () => ({ sessionId: 'sub-kimi-sid-1', modes: { availableModes: [{ id: 'auto' }] }, configOptions: [] }),
  }));
  const parentSess = {
    id: 'sess-sub-route-test',
    cwd: ROOT_DIR,
    model: 'gemini-4-neon-high',
    thought: 'high',
    mode: 'auto',
    events: [],
    usageTotals: { inputTokens: 0, outputTokens: 0 },
  };
  const spawnedDefault = subRt.spawnSubagent(parentSess, { description: '只读排查', prompt: 'scan files', agentType: 'explore' });
  assert.equal(spawnedDefault.sub.model, 'custom:deepseek:deepseek-chat', 'subagent routes omitted model to configured subagentModel');
  assert.equal(spawnedDefault.sub.thought, 'low', 'subagent applies configured subagentThinking');
  assert.equal(Boolean(spawnedDefault.sub.roleTag), false, 'standard subagent does not attach legacy dual-model executor roleTag');
  await spawnedDefault.promise;
  assert.equal(capturedAgentHarness, 'kimi', 'custom-model subagent automatically routes to kimi ACP kernel');
  assert.equal(capturedModelSet, toKimiModelAlias('custom:deepseek:deepseek-chat'), 'custom-model subagent translates custom ID to kimi config.toml alias');

  // 1.2 Regression (session 1e1d3ffe / sub-1d5e2460): Kimi subagent must wait for native background turn continuation
  // instead of sending session/close right after Turn 0's end_turn and killing Turn 1 mid-flight.
  {
    const tmpSubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sub-kimi-lc-'));
    try {
      const subSidCont = 'sub-kimi-bg-cont-1';
      const subSidAbort = 'sub-kimi-bg-abort-2';
      const mkWire = (sid) => {
        const wf = path.join(tmpSubDir, 'kimi-home', 'sessions', 'wd_sub', sid, 'agents', 'main', 'wire.jsonl');
        fs.mkdirSync(path.dirname(wf), { recursive: true });
        fs.writeFileSync(wf, '', 'utf8');
        return wf;
      };
      const wireCont = mkWire(subSidCont);
      const wireAbort = mkWire(subSidAbort);
      const closedSids = [];
      let closedBeforeTurn1 = false;
      const recordedUsages = [];
      let nextNewSid = subSidCont;
      const fakeBgAgent = {
        harness: 'kimi',
        alive: true,
        updateSink: new Map(),
        caps: { models: [], modes: [], thoughtConfigId: 'thinking', thoughtOptions: ['low', 'high'], usesConfigOptionModel: true },
        conn: {
          agent: {
            async request(method, params) {
              if (method === 'session/set_config_option') {
                return { configOptions: [{ id: 'thinking', category: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }] };
              }
              if (method === 'session/close') {
                closedSids.push(params.sessionId);
                return {};
              }
              if (method === 'session/prompt') {
                const sid = params.sessionId;
                const emitToSub = (ev) => {
                  const set = fakeBgAgent.updateSink.get(sid);
                  if (set) for (const fn of [...set]) fn(ev);
                };
                if (sid === subSidCont) {
                  emitToSub({ t: 'chunk', text: '我先读取任务简报，然后开始审计。' });
                  emitToSub({ t: 'tool', id: 'bg-srv-1', status: 'in_progress', title: 'Starting background: node server.mjs' });
                  fs.appendFileSync(wireCont, [
                    JSON.stringify({ type: 'turn.prompt', promptId: 'p0', turnId: 0 }),
                    JSON.stringify({ type: 'task.started', info: { taskId: 'bash-smoke', status: 'running', detached: true } }),
                    JSON.stringify({ type: 'task.started', info: { taskId: 'bash-iso', status: 'running', detached: true } }),
                    JSON.stringify({ type: 'usage.record', usage: { inputOther: 1000, output: 100, inputCacheRead: 0, inputCacheCreation: 0 } }),
                    JSON.stringify({ type: 'task.terminated', info: { taskId: 'bash-smoke', status: 'completed', detached: true } }),
                    JSON.stringify({ type: 'prompt.steered', activePromptId: 'p0', promptIds: ['task:bash-smoke:completed'] }),
                    JSON.stringify({ type: 'turn.ended', turnId: 0, reason: 'completed', continuation: 'turn' }),
                    JSON.stringify({ type: 'prompt.completed', promptId: 'p0', reason: 'completed' }),
                  ].join('\n') + '\n', 'utf8');
                  // Turn 1 starts 30ms AFTER session/prompt resolves (reproducing the 4ms race in session 1e1d3ffe)
                  setTimeout(() => {
                    closedBeforeTurn1 = closedSids.includes(subSidCont);
                    fs.appendFileSync(wireCont, [
                      JSON.stringify({ type: 'turn.prompt', promptId: 'task:bash-smoke:completed', turnId: 1 }),
                    ].join('\n') + '\n', 'utf8');
                    emitToSub({ t: 'thought', text: 'Smoke passed; finishing boundary probes now.' });
                    setTimeout(() => {
                      emitToSub({ t: 'chunk', text: '\nTURN1_FINAL_AUDIT_REPORT: 全部边界探测已完成，共确认 3 项真实异常并验证完毕。' });
                      fs.appendFileSync(wireCont, [
                        JSON.stringify({ type: 'usage.record', usage: { inputOther: 2000, output: 500, inputCacheRead: 0, inputCacheCreation: 0 } }),
                        JSON.stringify({ type: 'task.terminated', info: { taskId: 'bash-iso', status: 'completed', detached: true } }),
                        JSON.stringify({ type: 'turn.ended', turnId: 1, reason: 'completed' }),
                        JSON.stringify({ type: 'prompt.completed', promptId: 'task:bash-smoke:completed', reason: 'completed' }),
                      ].join('\n') + '\n', 'utf8');
                    }, 80);
                  }, 30);
                  return { stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 100 } };
                }
                if (sid === subSidAbort) {
                  fs.appendFileSync(wireAbort, [
                    JSON.stringify({ type: 'turn.prompt', promptId: 'pa0', turnId: 0 }),
                    JSON.stringify({ type: 'task.started', info: { taskId: 'bash-hang', status: 'running', detached: true } }),
                    JSON.stringify({ type: 'usage.record', usage: { inputOther: 400, output: 75, inputCacheRead: 0, inputCacheCreation: 0 } }),
                    JSON.stringify({ type: 'turn.ended', turnId: 0, reason: 'completed', continuation: 'turn' }),
                    JSON.stringify({ type: 'prompt.completed', promptId: 'pa0', reason: 'completed' }),
                  ].join('\n') + '\n', 'utf8');
                  return { stopReason: 'end_turn', usage: null };
                }
                return { stopReason: 'end_turn', usage: null };
              }
              return {};
            },
            async notify() {},
          },
        },
      };
      const subRtBg = createSubagentRuntime(makeSubagentRuntimeDeps({
        DATA_DIR: tmpSubDir, settings: fakeSettings,
        getAgent: async () => fakeBgAgent,
        reportedGenerationTokens: (u) => Number(u?.outputTokens || 0),
        listCustomModels: () => fakeCustomModels,
        parseCustomModel: (id) => (String(id).startsWith('custom:') ? { provider: { id: 'deepseek' }, model: 'deepseek-chat' } : null),
        requestSessionNew: async () => ({ sessionId: nextNewSid, modes: { availableModes: [{ id: 'auto' }] }, configOptions: [] }),
        recordTokenUsage: (rec) => recordedUsages.push(rec),
      }));
      const parentBg = {
        id: 'sess-sub-kimi-bg',
        cwd: ROOT_DIR,
        model: 'custom:deepseek:deepseek-chat',
        thought: 'low',
        mode: 'auto',
        events: [],
        usageTotals: { inputTokens: 0, outputTokens: 0 },
      };

      const spawnedCont = subRtBg.spawnSubagent(parentBg, { description: '极限测试与边界探测', prompt: 'run extreme tests' });
      await spawnedCont.promise;
      assert.equal(closedBeforeTurn1, false, 'Kimi subagent does NOT call session/close before native background Turn 1 starts');
      assert.equal(closedSids.includes(subSidCont), true, 'Kimi subagent closes subSid cleanly after native background Turn 1 finishes');
      assert.equal(spawnedCont.sub.status, 'completed', 'Kimi subagent completes after native background continuation');
      assert.ok(spawnedCont.sub.resultText.includes('TURN1_FINAL_AUDIT_REPORT'), 'Kimi subagent retains Turn 1 continuation report text');
      assert.equal(spawnedCont.sub.usage?.outputTokens, 600, 'Kimi subagent settles combined Turn 0 + Turn 1 wire output tokens without double-counting');

      // Cancelling a Kimi subagent while waiting on native background task wakes up promptly & settles partial usage
      nextNewSid = subSidAbort;
      const tAbortStart = Date.now();
      const spawnedAbort = subRtBg.spawnSubagent(parentBg, { description: '中止后台等待测试', prompt: 'start hung bg task' });
      setTimeout(() => {
        subRtBg.stopSubagent(parentBg, spawnedAbort.sub.id, '用户主动停止');
      }, 120);
      await spawnedAbort.promise;
      const abortElapsed = Date.now() - tAbortStart;
      assert.equal(spawnedAbort.sub.status, 'cancelled', 'cancelled Kimi subagent settles as cancelled');
      assert.ok(abortElapsed < 2000, `cancelled Kimi subagent wakes up immediately instead of hanging (took ${abortElapsed}ms)`);
      assert.equal(spawnedAbort.sub.usage?.outputTokens, 75, 'cancelled Kimi subagent still settles Turn 0 wire partialUsage');
      assert.equal(closedSids.includes(subSidAbort), true, 'cancelled Kimi subagent releases subSid');

      // 1.3 Event-driven agent exit immediately settles running subagent at 0ms (no 3-min watchdog wait, no 500ms pollSettle)
      const exitListeners = new Set();
      const dyingAgent = {
        harness: 'agy',
        alive: true,
        caps: { models: [{ modelId: 'gemini-4-neon', name: 'Gemini Neon' }], modes: [{ id: 'default' }] },
        updateSink: new Map(),
        onExitListeners: exitListeners,
        conn: {
          agent: {
            request: async (method) => {
              if (method === 'session/prompt') return new Promise(() => {}); // hangs forever until agent exits
              return {};
            },
            notify: async () => {},
          },
        },
      };
      const subRtExit = createSubagentRuntime(makeSubagentRuntimeDeps({
        DATA_DIR: tmpSubDir,
        settings: { cwd: tmpSubDir, defaultModel: 'gemini-4-neon', customProviders: [] },
        getAgent: async () => dyingAgent,
        requestSessionNew: async () => ({ sessionId: 'sub-exit-sid-1', modes: { currentModeId: 'default' }, models: { currentModelId: 'gemini-4-neon' } }),
      }));
      const parentExit = {
        id: 'parent-exit-1', cwd: tmpSubDir, mode: 'default', model: 'gemini-4-neon',
        thought: '', events: [], subagents: new Map(), usageTotals: { inputTokens: 0, outputTokens: 0 },
      };
      const spawnedExit = subRtExit.spawnSubagent(parentExit, { description: '崩溃秒接管测试', prompt: 'hang' });
      const tExitStart = Date.now();
      setTimeout(() => {
        dyingAgent.alive = false;
        for (const fn of [...exitListeners]) fn(1);
        exitListeners.clear();
      }, 60);
      const waitRes = await subRtExit.waitAllRunningSubagents(parentExit, { checkIntervalMs: 60000, stallThresholdMs: 60000 });
      const exitElapsed = Date.now() - tExitStart;
      assert.equal(waitRes.aborted, false);
      assert.equal(spawnedExit.sub.stalled, true, 'dead agent exit immediately marks subagent stalled');
      assert.equal(spawnedExit.sub.status, 'cancelled', 'dead agent exit immediately transitions subagent out of running');
      assert.ok(exitElapsed < 1500, `agent exit hands off subagent immediately without waiting 60s watchdog (took ${exitElapsed}ms)`);
    } finally {
      fs.rmSync(tmpSubDir, { recursive: true, force: true });
    }
  }

  fakeSettings.subagentThinking = 'medium';

  // 2. reportedGenerationTokens dedupes thoughtTokens when agy ACP outputTokens already includes them
  const acpEvTest = createAcpEvents(makeAcpEventsDeps({ resolveModelMaxContext: () => 256000 }));
  assert.equal(
    acpEvTest.reportedGenerationTokens({ inputTokens: 233008, cachedReadTokens: 915776, outputTokens: 10636, thoughtTokens: 6785, totalTokens: 1159420 }),
    10636,
    'does not double-count thoughtTokens when totalTokens === input + cached + output',
  );
  assert.equal(
    acpEvTest.reportedGenerationTokens({ inputTokens: 1000, cachedReadTokens: 0, outputTokens: 300, thoughtTokens: 500, totalTokens: 1800 }),
    800,
    'sums outputTokens + thoughtTokens when provider reports them separately from totalTokens',
  );
  const { reportedInputTokens, reportedTotalTokens, mergeTurnUsage } = await import('../../lib/token-ledger.mjs');
  assert.equal(
    reportedInputTokens({ inputTokens: 1000, cachedReadTokens: 8000, cachedWriteTokens: 500 }),
    9500,
    'reportedInputTokens includes cachedReadTokens and cachedWriteTokens',
  );
  assert.equal(
    reportedTotalTokens({ inputTokens: 1000, cachedReadTokens: 8000, outputTokens: 400, thoughtTokens: 200, totalTokens: 9400 }),
    9400,
    'reportedTotalTokens includes cached tokens and deduplicated output tokens',
  );
  const mergedSeg = mergeTurnUsage(
    { inputTokens: 2000, cachedReadTokens: 5000, outputTokens: 600, totalTokens: 7600 },
    { inputTokens: 1000, cachedReadTokens: 6000, outputTokens: 300, totalTokens: 7300 },
  );
  assert.equal(mergedSeg.inputTokens, 3000, 'mergeTurnUsage sums inputTokens across multi-segment turns');
  assert.equal(mergedSeg.cachedReadTokens, 11000, 'mergeTurnUsage sums cachedReadTokens across multi-segment turns');
  assert.equal(mergedSeg.outputTokens, 900, 'mergeTurnUsage sums outputTokens across multi-segment turns');

  // 3. Pure thinking duration excludes intervening tool/permission waits & post-chunk idle gap
  {
    const thinkSess = { id: 'think-pure-1', sid: 'sid-think-1', agent: { lastUsedAt: 0, updateSink: new Map() }, busy: true, sse: new Set(), events: [] };
    const pureMap = new Map([[thinkSess.id, thinkSess]]);
    const evPure = createAcpEvents(makeAcpEventsDeps({
      panelSessions: pureMap,
      resolveModelMaxContext: () => 256000,
    }));
    evPure.resetTurnMetrics(thinkSess);
    thinkSess._acpStepStartPerf = performance.now() - 80;
    thinkSess.llmStartPerf = thinkSess._acpStepStartPerf;
    evPure.handleUpdate(thinkSess.agent, { params: { sessionId: thinkSess.sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'first thought' } } } });
    thinkSess._activeThoughtStartPerf = performance.now() - 55;
    thinkSess._activeThoughtLastPerf = performance.now() - 15;
    await new Promise((r) => setTimeout(r, 80));
    evPure.handleUpdate(thinkSess.agent, { params: { sessionId: thinkSess.sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', status: 'in_progress' } } });
    const afterFirstThought = thinkSess._turnThoughtMs;
    assert.ok(afterFirstThought >= 30 && afterFirstThought < 80, `records pure thought block duration excluding trailing wait (${afterFirstThought}ms)`);
    await new Promise((r) => setTimeout(r, 90));
    evPure.handleUpdate(thinkSess.agent, { params: { sessionId: thinkSess.sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final answer' } } } });
    assert.equal(thinkSess._turnThoughtMs, afterFirstThought, 'tool/wait gap between thought and text is NOT added to thoughtMs');
  }

  // 4. Skill reads are logged on tool completion with real ok/ms
  // 5. Stopwatch (_stepBlockingTools) decoupling for backgrounded tools
  {
    const fakeAgent = { lastUsedAt: 0, updateSink: new Map(), caps: { commands: [] } };
    const makeTestSession = (id) => ({
      id,
      sid: `sid-${id}`,
      agent: fakeAgent,
      busy: true,
      sse: new Set(),
      events: [],
      bgTasks: new Map(),
      subagents: new Map(),
      waitingUserCount: 0,
    });
    const sessMap = new Map();
    const evMod = createAcpEvents(makeAcpEventsDeps({
      panelSessions: sessMap,
      resolveModelMaxContext: () => 256000,
    }));
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const s1 = makeTestSession('sw-bg-explicit');
    sessMap.set(s1.id, s1);
    evMod.resetTurnMetrics(s1);
    s1.turnStartPerf = performance.now() - 40;
    s1.llmStartPerf = s1.turnStartPerf;
    s1._acpStepStartPerf = s1.turnStartPerf;
    evMod.handleUpdate(fakeAgent, { params: { sessionId: s1.sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'step1 thinking' } } } });
    await sleep(30);
    evMod.handleUpdate(fakeAgent, { params: { sessionId: s1.sid, update: { sessionUpdate: 'tool_call', toolCallId: 'bg-explicit', title: 'run_command', kind: 'execute', status: 'in_progress' } } });
    assert.equal(s1.activeTools.has('bg-explicit'), true, 'activeTools locks running command');
    assert.equal(s1._stepBlockingTools.has('bg-explicit'), true, 'stopwatch tracks blocking command');
    await sleep(40);
    evMod.handleUpdate(fakeAgent, { params: { sessionId: s1.sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'bg-explicit', status: 'in_progress', rawOutput: 'Command is still running in the background as task t1' } } });
    assert.equal(s1.activeTools.has('bg-explicit'), true, 'wentBackground keeps activeTools task lock intact');
    assert.equal(s1._stepBlockingTools.size, 0, 'wentBackground releases tool from stopwatch');
    assert.equal(s1._metricSteps.length, 1, 'step 1 settled immediately when command went background');
  }

  // 6. Disabled extension lazy init + LAN KVM enabled flag
  {
    const { createLanKvmExtension } = await import('../../lib/extensions/lan-kvm-ext.mjs');
    const { createExtensionRegistry } = await import('../../lib/extension-registry.mjs');
    let disabledInited = false;
    const reg = createExtensionRegistry({ ctx: { settings: { disabledModules: ['demo'] } } });
    reg.register({ id: 'demo', enabled: (s) => !s.disabledModules.includes('demo'), init: () => { disabledInited = true; return {}; } });
    reg.register(createLanKvmExtension());
    reg.initAll();
    assert.equal(disabledInited, false, 'registry skips disabled extensions during initAll');
    assert.equal(reg.get('lan-kvm').enabled, false, 'lan-kvm respects settings.lanKvm.enabled=false by default');
  }

  // 8. Unlimited subagent wait & MCP soft-handoff (no 3-minute hard timeout interruption)
  const { createInternalRoutes } = await import('../../lib/routes-internal.mjs');
  const { Readable } = await import('node:stream');
  const mockJsonCall = async (handler, routePath, bodyObj) => {
    const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = Readable.from([raw]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json' };
    req.setTimeout = () => {};
    let outStatus = 200;
    let outBody = '';
    const res = {
      writableEnded: false,
      destroyed: false,
      setTimeout: () => {},
      writeHead: (code) => { outStatus = code; },
      end: (chunk = '') => { outBody += String(chunk); res.writableEnded = true; },
      once: () => {},
    };
    await handler(req, res, new URL(`http://127.0.0.1${routePath}`), routePath);
    return { status: outStatus, body: JSON.parse(outBody || '{}') };
  };
  const handoffSession = {
    id: 'sess-handoff-1',
    cwd: process.cwd(),
    subagents: new Map(),
  };
  let fakeSubSeq = 0;
  const fakeSpawnSlowSub = (s, opts = {}) => {
    fakeSubSeq += 1;
    const sub = {
      id: `sub-slow-${fakeSubSeq}`,
      seq: fakeSubSeq,
      description: opts.description || '慢速子代理',
      model: 'mock-model',
      status: 'running',
      startedAt: Date.now(),
      endedAt: 0,
      background: Boolean(opts.runInBackground),
      resultText: '',
      error: null,
    };
    s.subagents.set(sub.id, sub);
    const promise = new Promise((resolve) => {
      setTimeout(() => {
        sub.status = 'completed';
        sub.endedAt = Date.now();
        sub.resultText = `DONE:${sub.id}`;
        resolve(sub);
      }, 110);
    });
    return { sub, promise };
  };
  const internalRoutes = createInternalRoutes({
    validCwd: (p) => p,
    log: () => {},
    settings: {},
    saveSettings: () => {},
    panelSessions: new Map([[handoffSession.id, handoffSession]]),
    emitTo: () => {},
    emitSession: () => {},
    getSessionAwaitingKind: () => null,
    sessionListSse: new Set(),
    notifySessionsListChanged: () => {},
    findSessionByRef: () => handoffSession,
    resolveInternalSession: () => handoffSession,
    noteBrowserToolActivity: () => {},
    readSessionContext: () => ({ ok: true }),
    mcpPool: null,
    askUserBatchInSession: async () => ({}),
    askUserInSession: async () => ({}),
    submitPlanApprovalInSession: async () => ({}),
    spawnSubagent: fakeSpawnSlowSub,
    mcpSubagentHandoffMs: 35,
  });

  const mcpResp = await mockJsonCall(internalRoutes.handleInternalRoute, '/_internal/subagent/spawn', {
    session: handoffSession.id,
    description: '耗时调研',
    prompt: 'deep research',
    fromMcp: true,
  });
  assert.equal(mcpResp.body.ok, true, 'MCP soft handoff returns ok=true');
  assert.equal(mcpResp.body.stillRunning, true, 'MCP soft handoff signals stillRunning=true');
  assert.equal(mcpResp.body.handoffToGatewayWait, true, 'MCP soft handoff delegates wait to gateway');
  assert.equal(handoffSession._pendingHandoffSubagentIds?.has(mcpResp.body.agentId), true, 'tracks handed-off subagent id');
  await new Promise((r) => setTimeout(r, 130));
  const waitedAfterGap = await subRt.waitAllRunningSubagents(handoffSession);
  assert.equal(waitedAfterGap.aborted, false, 'gateway wait completes without abort');
  assert.equal(waitedAfterGap.completed.length, 1, 'delivers handed-off subagent result even if finished during gap');
  assert.equal(waitedAfterGap.completed[0].resultText, `DONE:${mcpResp.body.agentId}`, 'preserves complete resultText after soft handoff');
  assert.equal(handoffSession._pendingHandoffSubagentIds?.size || 0, 0, 'clears delivered handoff ids');

  // Background subagent (runInBackground: true) must ALSO register in _pendingHandoffSubagentIds
  // so results are never dropped if it completes before the parent ends its turn
  const bgResp = await mockJsonCall(internalRoutes.handleInternalRoute, '/_internal/subagent/spawn', {
    session: handoffSession.id,
    description: '后台秒派早完工',
    prompt: 'fast bg audit',
    fromMcp: true,
    runInBackground: true,
  });
  assert.equal(bgResp.body.ok, true, 'background spawn returns ok=true immediately');
  assert.equal(bgResp.body.background, true, 'background spawn marks background=true');
  assert.equal(handoffSession._pendingHandoffSubagentIds?.has(bgResp.body.agentId), true, 'background spawn registers agentId in _pendingHandoffSubagentIds');
  await new Promise((r) => setTimeout(r, 130));
  const waitedBgEarly = await subRt.waitAllRunningSubagents(handoffSession);
  assert.equal(waitedBgEarly.aborted, false, 'early-finished background subagent wait succeeds');
  assert.equal(waitedBgEarly.completed.length, 1, 'delivers background subagent even when it finished before parent turn ended');
  assert.equal(waitedBgEarly.completed[0].resultText, `DONE:${bgResp.body.agentId}`, 'preserves full resultText for early-finished background subagent');
  assert.equal(handoffSession._pendingHandoffSubagentIds?.size || 0, 0, 'clears delivered background subagent id');

  const directResp = await mockJsonCall(internalRoutes.handleInternalRoute, '/_internal/subagent/spawn', {
    session: handoffSession.id,
    description: '直连等待',
    prompt: 'direct wait',
    fromMcp: false,
  });
  assert.equal(directResp.body.ok, true, 'non-MCP spawn completes cleanly past handoff window');
  assert.equal(directResp.body.status, 'completed', 'non-MCP spawn waits until completed without soft handoff');
  assert.equal(directResp.body.resultText, `DONE:${directResp.body.agentId}`, 'non-MCP spawn returns full resultText');

  const subToolDef = listMcpServerTools({ noSubagents: false }).find((x) => x.name === 'subagent_run');
  assert.ok(subToolDef?.inputSchema?.properties?.tasks, 'subagent_run tool schema exposes batch tasks array');
  assert.ok(subToolDef?.inputSchema?.properties?.run_in_background, 'subagent_run tool schema exposes run_in_background flag');

  // Verify subagent duplicate ledger record deduplication on load
  {
    const { createTokenLedger } = await import('../../lib/token-ledger.mjs');
    const dedupeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dedupe-sub-'));
    const ledgerFile = path.join(dedupeTmp, 'token-usage.json');
    const dupTs = Date.now();
    fs.writeFileSync(ledgerFile, JSON.stringify({
      version: 1,
      migratedSessions: [],
      records: [
        { id: `subagent:s1:sub-dup:t1:${dupTs}`, sessionId: 's1', source: 'subagent', sourceId: 'sub-dup', model: 'custom:p_od:m1', ts: dupTs, inputTokens: 1000, cachedReadTokens: 9000, cachedWriteTokens: 0, outputTokens: 200 },
        { id: `subagent:s1:sub-dup:${dupTs + 3000}`, sessionId: 's1', source: 'subagent', sourceId: 'sub-dup', model: 'custom:p_od:m1', ts: dupTs + 3000, inputTokens: 1000, cachedReadTokens: 9000, cachedWriteTokens: 0, outputTokens: 200 },
      ],
    }));
    const led = createTokenLedger(makeTokenLedgerDeps(ledgerFile, {
      settings: { customProviders: [{ id: 'p_od', name: 'Open Design' }] },
    }));
    led.loadTokenUsageLedger();
    const st = led.buildGatewayUsageStats();
    assert.equal(st.turns, 1, 'duplicate :tN: subagent ledger record is deduplicated on load');
    assert.equal(st.totalTokens, 10200, 'deduplicated ledger keeps exact single token total');
    fs.rmSync(dedupeTmp, { recursive: true, force: true });
  }

  // 9. Periodic subagent progress patrol
  const patrolSess = { id: 'sess-patrol-1', cwd: process.cwd(), subagents: new Map() };
  const activeSub = {
    id: 'sub-patrol-active',
    seq: 1,
    description: '持续推进子代理',
    model: 'custom:mock:m',
    status: 'running',
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    activityText: '正在查文件',
    stalled: false,
    events: [],
    resultText: '',
    error: null,
  };
  patrolSess.subagents.set(activeSub.id, activeSub);
  const keepAliveIv = setInterval(() => {
    activeSub.lastActivityAt = Date.now();
    activeSub.activityText = '正在分析代码';
  }, 20);
  setTimeout(() => {
    clearInterval(keepAliveIv);
    activeSub.status = 'completed';
    activeSub.endedAt = Date.now();
    activeSub.resultText = 'ACTIVE_OK';
  }, 140);
  const activePatrolRes = await subRt.waitAllRunningSubagents(patrolSess, { checkIntervalMs: 40, stallThresholdMs: 70 });
  clearInterval(keepAliveIv);
  assert.equal(activePatrolRes.aborted, false, 'active subagent patrol finishes without abort');
  assert.equal(activePatrolRes.completed[0]?.stalled, false, 'active subagent is never falsely marked stalled');
  assert.equal(activePatrolRes.completed[0]?.resultText, 'ACTIVE_OK', 'active subagent finishes normally past patrol ticks');

  const stallSess = { id: 'sess-patrol-2', cwd: process.cwd(), subagents: new Map() };
  const stalledSub = {
    id: 'sub-patrol-stalled',
    seq: 2,
    description: '卡死子代理',
    model: 'custom:mock:m',
    status: 'running',
    startedAt: Date.now() - 500,
    lastActivityAt: Date.now() - 500,
    activityText: '卡住了',
    stalled: false,
    events: [],
    resultText: '部分已查结论',
    error: null,
  };
  stallSess.subagents.set(stalledSub.id, stalledSub);
  const stallPatrolRes = await subRt.waitAllRunningSubagents(stallSess, { checkIntervalMs: 30, stallThresholdMs: 50 });
  assert.equal(stallPatrolRes.aborted, false, 'stalled patrol hands back control cleanly');
  assert.equal(stallPatrolRes.completed[0]?.stalled, true, 'stalled subagent is flagged stalled=true');
  assert.equal(stallPatrolRes.completed[0]?.status, 'cancelled', 'stalled subagent is stopped cleanly');
  const handoverMsg = subRt.formatCompletedSubagentsForModel(stallPatrolRes.completed);
  assert.ok(handoverMsg.includes('[子代理 3 分钟巡检接手通知]') && handoverMsg.includes('部分已查结论'), 'formats stall handover notice with partial findings');

  // 10. Zero-config cross-device auto-shared Hunyuan translation
  const { createTranslateService } = await import('../../lib/translate.mjs');
  const desktopSettings = {
    translateThinking: true,
    translateEngine: 'hunyuan',
    translateShareKey: '',
    observedPublicOrigins: [],
  };
  const desktopTr = createTranslateService({ ROOT_DIR, settings: desktopSettings, log: () => {} });
  const autoKey = desktopTr.ensureShareKey();
  assert.ok(autoKey.startsWith('tr_'), 'auto-generates internal share key without user input');
  assert.equal(desktopTr.recordObservedOrigin('https://desktop.example.com'), true, 'records public tunnel origin');
  assert.equal(desktopTr.recordObservedOrigin('http://127.0.0.1:7791'), false, 'ignores loopback origin');

  const peerServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (!desktopTr.verifyTranslateShareToken(req)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
      }
      if (req.url === '/api/translate') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, translated: `桌面自动混元:${body.text}`, srcLang: 'en', engine: 'hunyuan', cached: false }));
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => peerServer.listen(0, '127.0.0.1', resolve));
  try {
    const peerPort = peerServer.address().port;
    const syncedPeers = [{
      deviceId: 'dev-demo-desktop',
      deviceName: 'demo-desktop',
      isCurrent: false,
      updatedAt: Date.now(),
      translatePeer: {
        hunyuanInstalled: true,
        urls: [`http://127.0.0.1:${peerPort}`],
        shareKey: autoKey,
      },
    }];
    const laptopSettings = {
      translateThinking: true,
      translateEngine: 'hunyuan',
      translateShareKey: '',
    };
    const fakeEmptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-laptop-'));
    try {
      const laptopTr = createTranslateService({
        ROOT_DIR: fakeEmptyRoot,
        settings: laptopSettings,
        getSyncPeers: () => syncedPeers,
        log: () => {},
      });
      const status = laptopTr.getShareStatusSummary();
      assert.equal(status.peers.length, 1, 'auto-discovers synced Hunyuan peer');
      assert.equal(status.peers[0].deviceName, 'demo-desktop', 'exposes peer device name without leaking key');
      assert.equal(status.peers[0].shareKey, undefined, 'never exposes shareKey to UI status');

      const remoteTrRes = await laptopTr.localTranslate('Hello auto-shared Hunyuan', 'hunyuan', { ignoreThinkingToggle: true });
      assert.equal(remoteTrRes?.engine, 'hunyuan-remote', 'laptop automatically uses synced desktop Hunyuan');
      assert.equal(remoteTrRes?.remote, true, 'marks response as remote shared translation');
      assert.equal(remoteTrRes?.peerName, 'demo-desktop', 'records peer device name');
      assert.equal(remoteTrRes?.translated, '桌面自动混元:Hello auto-shared Hunyuan', 'returns translated text with zero manual config');
    } finally {
      fs.rmSync(fakeEmptyRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  } finally {
    peerServer.closeAllConnections?.();
    await new Promise((resolve) => peerServer.close(resolve));
  }

  // 10b. Zero-Git-secret HMAC derived cross-device translation + sensitive ~/.kimi-code guard + FE/BE catalog parity
  {
    const { deriveSyncTranslateShareKey } = await import('../../lib/translate.mjs');
    const { createSensitivePathChecker } = await import('../../lib/routes-fs-attachments.mjs');
    const { createModelCatalog, resolveModelMaxContext } = await import('../../lib/model-catalog.mjs');

    const derivedDesktopKey = deriveSyncTranslateShareKey('gitee-priv-tok-123', 'dev-desktop-01');
    assert.ok(derivedDesktopKey.startsWith('tr_sync_') && derivedDesktopKey.length > 20, 'derives deterministic sync translate token without Git secret');
    const desktopAuthTr = createTranslateService({
      ROOT_DIR,
      settings: { translateThinking: true, translateEngine: 'hunyuan', translateShareKey: '' },
      getLocalSyncAuth: () => ({ secret: 'gitee-priv-tok-123', deviceId: 'dev-desktop-01' }),
      log: () => {},
    });
    assert.equal(desktopAuthTr.verifyTranslateShareToken({ headers: { 'x-agy-translate-token': derivedDesktopKey } }), true, 'verifies HMAC derived peer token');
    assert.equal(desktopAuthTr.verifyTranslateShareToken({ headers: { 'x-agy-translate-token': deriveSyncTranslateShareKey('wrong-tok', 'dev-desktop-01') } }), false, 'rejects forged peer token');

    const isSens = createSensitivePathChecker(path.join(ROOT_DIR, 'data'));
    assert.equal(isSens(path.join(os.homedir(), '.kimi-code', 'credentials', 'kimi-code.json')), true, 'blocks ~/.kimi-code/credentials/kimi-code.json');
    assert.equal(isSens(path.join(os.homedir(), '.kimi-code', 'config.toml')), true, 'blocks ~/.kimi-code/config.toml');

    const parityProviders = [{
      id: 'gemini-relay',
      name: 'Gemini Relay',
      baseUrl: 'https://api.example.com/v1',
      type: 'openai',
      models: [
        { id: 'deepseek-chat', maxContextSize: 0 },
        { id: 'o3-pro', maxContextSize: 196000, supportEfforts: ['minimal', 'low', 'high'] },
        { id: 'kimi-k3-highspeed', maxContextSize: 0 },
      ],
    }];
    const catInst = createModelCatalog({ settings: { customProviders: parityProviders, autoCompactTokens: 0 } });
    assert.equal(resolveModelMaxContext('custom:gemini-relay:deepseek-chat', 0, parityProviders), 128000, 'provider id containing gemini never inflates deepseek-chat to 1M');
    assert.equal(resolveModelMaxContext('custom:gemini-relay:o3-pro-minimal', 0, parityProviders), 196000, 'minimal effort suffix resolves configured custom maxContextSize');
    assert.equal(resolveModelMaxContext('custom:gemini-relay:kimi-k3-highspeed', 0, parityProviders), 262144, 'kimi-k3-highspeed resolves 262144 consistently');
    assert.equal(catInst.parseCustomModel('custom:gemini-relay:o3-pro-minimal')?.model, 'o3-pro', 'parseCustomModel strips -minimal effort suffix');
    assert.equal(catInst.parseCustomModel('custom:gemini-relay:o3-pro-high')?.model, 'o3-pro', 'parseCustomModel strips -high effort suffix');
  }

  // 11. Permission mode enforcement: session mode is the sole source of truth for ACP permissions
  {
    assert.equal(isAutoApproveMode('auto'), true);
    assert.equal(isAutoApproveMode('bypassPermissions'), true);
    assert.equal(isAutoApproveMode('default'), false);
    assert.equal(isAcceptEditsMode('accept-edits'), true);
    assert.equal(isAcceptEditsMode('yolo'), true);
    assert.equal(isPlanMode('plan'), true);

    const emittedEvents = [];
    const listSse = new Set([() => {}]);
    const agent = { updateSink: new Map(), perm: new Map() };
    const sess = {
      id: 'perm-test-1',
      sid: 'sid-perm-1',
      agent,
      mode: 'default',
      sse: new Set([(ev) => emittedEvents.push(ev)]),
      events: [],
      customPerm: new Map(),
      waitingUserCount: 0,
    };
    const subagentPerms = new Map();
    const panelSessions = new Map([[sess.id, sess]]);
    const acpEv = createAcpEvents(makeAcpEventsDeps({
      CFG: { permTimeoutMs: 5000 },
      settings: { autoApproveTools: true },
      panelSessions,
      resolveModelMaxContext: () => 256000,
      sessionListSse: listSse,
      subagentPerms,
      getSessionAwaitingKind: (s) => (s.waitingUserCount > 0 ? 'approve' : null),
    }));

    const opts = [
      { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
      { optionId: 'allow_always', name: '总是允许', kind: 'allow_always' },
      { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
    ];

    const pDefault = acpEv.handlePermission(agent, {
      params: { sessionId: 'sid-perm-1', toolCall: { toolCallId: 'tc-1', kind: 'execute', title: 'run_command: echo hi' }, options: opts },
    });
    assert.equal(agent.perm.size, 1, 'default mode holds permission request awaiting user approval');
    const permEv = emittedEvents.find((e) => e.t === 'perm');
    assert.ok(permEv && permEv.permId, 'default mode emits perm card to UI');
    agent.perm.get(permEv.permId).done({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    assert.equal((await pDefault)?.outcome?.optionId, 'allow_once', 'resolves with user choice');

    sess.mode = 'accept-edits';
    const rAcceptEdit = await acpEv.handlePermission(agent, {
      params: { sessionId: 'sid-perm-1', toolCall: { toolCallId: 'tc-2', kind: 'edit', title: 'edit_file a.js' }, options: opts },
    });
    assert.equal(rAcceptEdit?.outcome?.optionId, 'allow_once', 'accept-edits auto-allows file edit with allow_once only');
    const rAcceptWriteFile = await acpEv.handlePermission(agent, {
      params: { sessionId: 'sid-perm-1', toolCall: { toolCallId: 'tc-2b', kind: 'other', title: 'WriteFile b.js' }, options: opts },
    });
    assert.equal(rAcceptWriteFile?.outcome?.optionId, 'allow_once', 'accept-edits recognizes WriteFile tool name even with kind=other');
    const pAcceptExec = acpEv.handlePermission(agent, {
      params: { sessionId: 'sid-perm-1', toolCall: { toolCallId: 'tc-3', kind: 'execute', title: 'run_command: npm test' }, options: opts },
    });
    assert.equal(agent.perm.size, 1, 'accept-edits still prompts for execute command');
    const [, execEntry] = [...agent.perm.entries()][0];
    execEntry.done({ outcome: { outcome: 'selected', optionId: 'reject_once' } });
    assert.equal((await pAcceptExec)?.outcome?.optionId, 'reject_once', 'accept-edits respects user rejection on command');

    sess.mode = 'auto';
    const rAuto = await acpEv.handlePermission(agent, {
      params: { sessionId: 'sid-perm-1', toolCall: { toolCallId: 'tc-4', kind: 'execute', title: 'run_command: echo auto' }, options: opts },
    });
    assert.equal(rAuto?.outcome?.optionId, 'allow_once', 'auto mode auto-allows command with allow_once only');

    sess.mode = 'default';
    subagentPerms.set('sid-sub-1', { agentType: 'general', parentMode: 'default', parentSessionId: sess.id, subagentTitle: '测试子代理' });
    const pSub = acpEv.handlePermission(agent, {
      params: { sessionId: 'sid-sub-1', toolCall: { toolCallId: 'tc-5', kind: 'execute', title: 'run_command: dir' }, options: opts },
    });
    assert.equal(sess.customPerm.size, 1, 'subagent in default mode forwards permission to parent customPerm');
    const [, subDone] = [...sess.customPerm.entries()][0];
    subDone({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    assert.equal((await pSub)?.outcome?.optionId, 'allow_once', 'subagent permission resolves with parent decision');

    // Live parent mode changes take effect immediately for already-running subagents
    sess.mode = 'auto';
    const rSubLiveAuto = await acpEv.handlePermission(agent, {
      params: { sessionId: 'sid-sub-1', toolCall: { toolCallId: 'tc-6', kind: 'execute', title: 'run_command: echo live' }, options: opts },
    });
    assert.equal(rSubLiveAuto?.outcome?.optionId, 'allow_once', 'running subagent follows parent switch to auto without stale snapshot');
    sess.mode = 'plan';
    const rSubLivePlan = await acpEv.handlePermission(agent, {
      params: { sessionId: 'sid-sub-1', toolCall: { toolCallId: 'tc-7', kind: 'edit', title: 'WriteFile blocked.js' }, options: opts },
    });
    assert.equal(rSubLivePlan?.outcome?.optionId, 'reject_once', 'running subagent rejects writes immediately after parent switches to plan');
  }

  console.log('[smoke] harness efficiency & subagent checks passed');
}

export async function runTurnKernelHandoffChecks() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-handoff-checks-'));
  async function runCase({ harness, scenario, steeringSupported = false }) {
    const emitted = [];
    const settleCalls = [];
    const steerCalls = [];
    let promptCount = 0;
    const s = {
      id: 'sess-handoff-' + scenario,
      sid: 'sid-handoff-1',
      cwd: tmp,
      model: harness === 'kimi' ? 'custom:p1:m1' : 'gemini-4-neon-high',
      thought: 'high',
      mode: 'default',
      busy: false,
      userLog: [],
      events: [],
      compactions: [],
      steps: [],
      activeTools: new Set(),
      asks: new Map(),
      sse: new Set(),
      subagents: new Map(),
      usageTotals: { inputTokens: 0, outputTokens: 0 },
      lastCtxUsed: 0,
      _appliedModel: harness === 'kimi' ? 'custom:p1:m1' : 'gemini-4-neon-high',
      _appliedThought: 'high',
    };
    const agent = {
      harness,
      alive: true,
      steeringSupported,
      cwd: tmp,
      caps: { modes: [], models: [] },
      updateSink: new Map(),
      perm: new Map(),
      conn: {
        agent: {
          request: async (method, params) => {
            if (method === '_session/steering') {
              steerCalls.push({ method, params });
              return { outcome: 'injected' };
            }
            if (method === 'session/prompt') {
              promptCount += 1;
              if (scenario === 'collide') {
                throw new Error('Invalid request: another turn is already in progress');
              }
              s._turnPendingSchedule = { durationSec: 30, timerCondition: 'task-1' };
              s._turnTextAfterLastTool = '';
              return { stopReason: 'end_turn' };
            }
            return {};
          },
        },
      },
    };
    s.agent = agent;
    const runner = createAcpTurnRunner(makeTurnRunnerDeps({
      DATA_DIR: tmp, UPLOADS_DIR: tmp, CFG: { promptTimeoutMs: 5000, streamIdleTimeoutMs: 0 },
      settings: { cwd: tmp, crossSessionEnabled: false, autoSessionTitle: false },
      panelSessions: new Map([[s.id, s]]),
      emitTo: (_sess, ev) => emitted.push(ev), emitSession: (_sess, ev) => emitted.push(ev),
      scheduleUnsolicitedSettle: (sess) => settleCalls.push(sess.id),
      parseCustomModel: () => (harness === 'kimi' ? { provider: 'p1' } : null),
      createAgent: async () => agent, resolveSessionHarness: () => harness,
    }));
    await runner.launchSessionTurn(s, { id: 'msg-1', text: 'hello', images: [], files: [], modelDirective: '' });
    return { s, emitted, settleCalls, promptCount, steerCalls };
  }

  try {
    const collide = await runCase({ harness: 'agy', scenario: 'collide' });
    assert.equal(collide.promptCount, 1, 'colliding session/prompt is not retried into an active kernel turn');
    assert.equal(collide.emitted.some((e) => e.t === 'error'), false, 'kernel busy signal never surfaces as red error banner');
    assert.equal(collide.emitted.some((e) => e.t === 'done'), false, 'handoff never emits premature done while kernel still runs');
    assert.equal(collide.s.busy, false);
    assert.equal(collide.s._unsolicitedBusy, true, 'kernel-owned turn tracked as unsolicited busy');
    assert.equal(collide.settleCalls.length, 1, 'unsolicited settle scheduled once on handoff');

    const collideSteer = await runCase({ harness: 'kimi', scenario: 'collide', steeringSupported: true });
    assert.equal(collideSteer.promptCount, 1, 'steer-capable colliding turn still only sends one session/prompt');
    assert.equal(collideSteer.steerCalls.length, 1, 'colliding prompt is rescued via native _session/steering');
    assert.ok(JSON.stringify(collideSteer.steerCalls[0].params.prompt).includes('hello'), 'native steering rescue carries original prompt text');
    assert.equal(collideSteer.emitted.find((e) => e.t === 'user')?.nativeSteer, true, 'rescued user bubble marked as nativeSteer');
    assert.equal(collideSteer.emitted.some((e) => e.t === 'done'), false, 'steered collision does not emit premature done');
    assert.equal(collideSteer.s.busy, false);
    assert.equal(collideSteer.s._unsolicitedBusy, true, 'steered collision keeps tracking kernel turn as busy');
    assert.equal(collideSteer.settleCalls.length, 1, 'steered collision schedules settle on kernel turn');

    const kimiBg = await runCase({ harness: 'kimi', scenario: 'kimi-bg' });
    assert.equal(kimiBg.promptCount, 1, 'kimi bg-wait hands off instead of sending competing contText prompt');
    assert.equal(kimiBg.emitted.some((e) => e.t === 'error'), false);
    assert.equal(kimiBg.emitted.some((e) => e.t === 'done'), false);
    assert.equal(kimiBg.s.busy, false);
    assert.equal(kimiBg.s._unsolicitedBusy, true);
    assert.equal(kimiBg.settleCalls.length, 1);

    // Regression (session ed29a079): Kimi native lifecycle wait must NOT hijack gateway subagent_run tasks;
    // both early-completed and still-running background subagents must be collected and fed back via continuation prompt.
    {
      const kimiSid = 'session_kimi_subagent_feed_e2e';
      const wireDir = path.join(tmp, 'kimi-home', 'sessions', 'wd1', kimiSid, 'agents', 'main');
      fs.mkdirSync(wireDir, { recursive: true });
      const wireFile = path.join(wireDir, 'wire.jsonl');
      fs.writeFileSync(wireFile, '', 'utf8');

      const promptsSent = [];
      const emitted = [];
      const s = {
        id: 'sess-kimi-sub-feed', sid: kimiSid, cwd: tmp,
        model: 'custom:p1:m1', thought: 'high', mode: 'default', busy: false,
        userLog: [], events: [], compactions: [], steps: [], activeTools: new Set(),
        subagents: new Map(), asks: new Map(), queue: [], sse: new Set(),
        _pendingHandoffSubagentIds: new Set(),
      };
      const subRtMock = createSubagentRuntime(makeSubagentRuntimeDeps({
        settings: { cwd: tmp }, panelSessions: new Map([[s.id, s]]), openUpstreamStream: async () => null,
      }));

      const agent = {
        harness: 'kimi', cwd: tmp, alive: true, steeringSupported: false,
        caps: { models: [{ id: 'p1/m1', name: 'M1' }], modes: [{ id: 'default', name: 'Default' }] },
        perm: new Map(), updateSink: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              if (method === 'session/prompt') {
                promptsSent.push(JSON.stringify(params.prompt || []));
                if (promptsSent.length === 1) {
                  // Subagent 1 finishes BEFORE parent prompt #1 returns; Subagent 2 finishes 80ms AFTER parent returns
                  const sub1 = {
                    id: 'sub-early-1', seq: 1, description: '早完工审计', status: 'completed',
                    source: 'mcp', background: true, model: 'custom:p1:m1',
                    startedAt: Date.now(), endedAt: Date.now(), resultText: 'REPORT_EARLY_1', error: null,
                  };
                  const sub2 = {
                    id: 'sub-late-2', seq: 2, description: '后完工审计', status: 'running',
                    source: 'mcp', background: true, model: 'custom:p1:m1',
                    startedAt: Date.now(), endedAt: 0, resultText: '', error: null,
                  };
                  s.subagents.set(sub1.id, sub1);
                  s.subagents.set(sub2.id, sub2);
                  s._pendingHandoffSubagentIds.add(sub1.id);
                  s._pendingHandoffSubagentIds.add(sub2.id);
                  setTimeout(() => {
                    sub2.status = 'completed';
                    sub2.endedAt = Date.now();
                    sub2.resultText = 'REPORT_LATE_2';
                  }, 80);
                }
                return { stopReason: 'end_turn' };
              }
              return {};
            },
            notify: async () => {},
          },
        },
      };
      s.agent = agent;
      const runner = createAcpTurnRunner(makeTurnRunnerDeps({
        DATA_DIR: tmp, UPLOADS_DIR: tmp,
        settings: { cwd: tmp, crossSessionEnabled: false, autoSessionTitle: false },
        panelSessions: new Map([[s.id, s]]),
        emitTo: (_sess, ev) => emitted.push(ev), emitSession: (_sess, ev) => emitted.push(ev),
        parseCustomModel: () => ({ provider: 'p1' }),
        countRunningSubagents: (sess) => [...(sess.subagents?.values() || [])].filter((x) => x.status === 'running').length,
        waitAllRunningSubagents: subRtMock.waitAllRunningSubagents,
        formatCompletedSubagentsForModel: subRtMock.formatCompletedSubagentsForModel,
        createAgent: async () => agent, resolveSessionHarness: () => 'kimi',
      }));
      await runner.launchSessionTurn(s, { id: 'msg-kimi-sub', text: '派两个后台子代理审计', images: [], files: [], modelDirective: '' });
      assert.equal(promptsSent.length, 2, 'Kimi turn feeds completed gateway subagents back to parent via continuation prompt');
      assert.ok(promptsSent[1].includes('REPORT_EARLY_1'), 'continuation prompt includes subagent that finished before parent ended');
      assert.ok(promptsSent[1].includes('REPORT_LATE_2'), 'continuation prompt includes subagent that finished while waiting');
      assert.equal(s._pendingHandoffSubagentIds.size, 0, 'clears all delivered subagent handoff IDs after continuation');
      assert.equal(emitted.some((e) => e.t === 'done'), true, 'emits done only after parent summarizes subagent results');
    }

    // Kimi wire.jsonl step.end live/final drain feeds exact context water level and real step/turn tps (skips pre-turn steps)
    {
      const s = {
        id: 'sess-kimi-step-wire', sid: 'session_kimi_wire_step_e2e', cwd: tmp,
        model: 'custom:p1:m1', thought: 'high', mode: 'default', busy: false,
        userLog: [], events: [], compactions: [], steps: [], activeTools: new Set(),
        asks: new Map(), sse: new Set(), subagents: new Map(),
        usageTotals: { inputTokens: 0, outputTokens: 0 }, lastCtxUsed: 0,
        _appliedModel: 'custom:p1:m1', _appliedThought: 'high', _metricSteps: [],
      };
      const wireDir = path.join(tmp, 'kimi-home', 'sessions', 'wd_test', s.sid, 'agents', 'main');
      fs.mkdirSync(wireDir, { recursive: true });
      const wireFile = path.join(wireDir, 'wire.jsonl');
      const stepLine = (uuid, usage, ttftMs, decodeMs, time) => JSON.stringify({
        type: 'context.append_loop_event', time,
        event: { type: 'step.end', uuid, turnId: '0', step: 1, usage, llmFirstTokenLatencyMs: ttftMs, llmStreamDurationMs: decodeMs },
      }) + '\n';
      const recLine = (usage) => JSON.stringify({ type: 'usage.record', usageScope: 'turn', time: Date.now(), usage }) + '\n';
      fs.writeFileSync(wireFile, stepLine('old-step', { inputOther: 50000, output: 500 }, 100, 1000, Date.now() - 10000), 'utf8');
      const liveLedger = createTokenLedger(makeTokenLedgerDeps(path.join(tmp, 'kimi-live-ledger.json'), {
        panelSessions: new Map([[s.id, s]]),
        ensureSessionLoaded: (x) => x,
        parseCustomModel: () => ({ model: 'm1' }),
        settings: { cwd: tmp, customProviders: [] },
      }));
      let ledgerNotifyCount = 0;
      liveLedger.addTokenChangeListener(() => { ledgerNotifyCount += 1; });
      let ledgerAtMidTurn = null;
      const emitted = [];
      const agent = {
        harness: 'kimi', alive: true, cwd: tmp, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
        conn: {
          agent: {
            request: async (method) => {
              if (method === 'session/prompt') {
                const u1 = { inputOther: 1000, output: 200, inputCacheRead: 9000, inputCacheCreation: 0 };
                const u2 = { inputOther: 1200, output: 300, inputCacheRead: 10000, inputCacheCreation: 0 };
                fs.appendFileSync(wireFile,
                  recLine(u1) + stepLine('new-step-1', u1, 500, 2000, Date.now() - 100), 'utf8');
                const liveLedgerPath = path.join(tmp, 'kimi-live-ledger.json');
                await waitForCondition(() => {
                  if (!fs.existsSync(liveLedgerPath)) return false;
                  const parsed = JSON.parse(fs.readFileSync(liveLedgerPath, 'utf8'));
                  return Array.isArray(parsed?.records) && parsed.records.length > 0;
                }, { timeoutMs: 3000, intervalMs: 20, label: 'kimi live step ledger write via fs.watch' });
                ledgerAtMidTurn = JSON.parse(fs.readFileSync(liveLedgerPath, 'utf8')).records.map((r) => ({ ...r }));
                fs.appendFileSync(wireFile,
                  recLine(u2) + stepLine('new-step-2', u2, 700, 3000, Date.now()) +
                  recLine({ inputOther: 50, output: 20, inputCacheRead: 0, inputCacheCreation: 0 }), 'utf8');
                return { stopReason: 'end_turn' };
              }
              return {};
            },
          },
        },
      };
      s.agent = agent;
      const runner = createAcpTurnRunner(makeTurnRunnerDeps({
        DATA_DIR: tmp, UPLOADS_DIR: tmp, CFG: { promptTimeoutMs: 10000, streamIdleTimeoutMs: 0 },
        settings: { cwd: tmp, crossSessionEnabled: false, autoSessionTitle: false },
        panelSessions: new Map([[s.id, s]]),
        addMetricStep: (sess, r) => { (sess._metricSteps ||= []).push(r); },
        reportedGenerationTokens: (u) => Number(u?.outputTokens || u?.output || 0),
        buildDshTurnMeta: (sess) => {
          const steps = sess._metricSteps || [];
          const out = steps.reduce((a, r) => a + (r.outputTokens || 0), 0);
          const dec = steps.reduce((a, r) => a + (r.decodeMs || 0), 0);
          return { tps: out > 0 && dec > 0 ? Number((out / (dec / 1000)).toFixed(1)) : null };
        },
        resetTurnMetrics: (sess) => { sess._metricSteps = []; },
        emitTo: (_sess, ev) => emitted.push(ev), emitSession: (_sess, ev) => emitted.push(ev),
        isSessionTurnActive: (sess) => Boolean(sess.busy),
        parseCustomModel: () => ({ model: 'm1' }),
        recordTokenUsage: liveLedger.recordTokenUsage,
        createAgent: async () => agent, resolveSessionHarness: () => 'kimi',
      }));
      await runner.launchSessionTurn(s, { id: 'msg-w1', text: 'hi', images: [], files: [], modelDirective: '' });
      const stepMetas = emitted.filter((e) => e.t === 'step_meta');
      const usageEvs = emitted.filter((e) => e.t === 'usage');
      const doneEv = emitted.find((e) => e.t === 'done');
      assert.equal(stepMetas.length, 2, 'only post-start wire step.end steps emit step_meta (old pre-prompt step skipped)');
      assert.equal(stepMetas[0].meta.ttftMs, 500);
      assert.equal(stepMetas[0].meta.tps, 100);
      assert.equal(stepMetas[1].meta.tps, 100);
      assert.equal(usageEvs.at(-1)?.raw?.used, 11500, 'live/final wire context water level updates context ring usage');
      assert.equal(s.lastCtxUsed, 11500, 's.lastCtxUsed updated from wire step.end before done');
      assert.equal(doneEv?.meta?.tps, 100, 'turn tps derived from exact wire decodeMs and outputTokens (500 tok / 5s)');

      const step1Id = `kimi-step:${s.sid}:new-step-1`;
      const step2Id = `kimi-step:${s.sid}:new-step-2`;
      assert.ok(ledgerAtMidTurn, 'mid-turn ledger snapshot captured before session/prompt resolves');
      const midStep1 = ledgerAtMidTurn.find((r) => r.id === step1Id);
      assert.ok(midStep1, 'step-1 tokens are recorded into ledger LIVE during an unfinished turn');
      assert.equal(midStep1.inputTokens + midStep1.cachedReadTokens + midStep1.outputTokens, 10200, 'live step-1 ledger tokens match exact step usage');
      assert.ok(!ledgerAtMidTurn.some((r) => r.id === step2Id), 'step-2 not yet recorded before it happens');

      const finalStats = liveLedger.buildGatewayUsageStats();
      assert.equal(liveLedger.exportTokenUsageForSync().length, 3, 'two live steps plus one unpaired usage.record residual = 3 ledger records, no duplicate full-turn record');
      assert.equal(finalStats.turns, 1, 'all Kimi steps and residual sharing one turnId coalesce into 1 turn');
      assert.equal(finalStats.totalTokens, 10200 + 11500 + 70, 'ledger total equals exact wire usage without turn-end double counting');
      assert.ok(ledgerNotifyCount >= 3, 'each ledger write notifies change listeners for SSE push');

      // Antigravity turnUsage upsert overwrites the SAME ledger row in place, final done.usage matches one-for-one
      const upsertBaseTurns = finalStats.turns;
      const upId = 'agy-turn-upsert-e2e';
      const partialTu = { inputTokens: 2098, outputTokens: 429, cachedReadTokens: 213390, cachedWriteTokens: 0, thoughtTokens: 238, totalTokens: 215917 };
      const finalTu = { inputTokens: 45729, outputTokens: 17081, cachedReadTokens: 2525325, cachedWriteTokens: 0, thoughtTokens: 4600, totalTokens: 2588135 };
      liveLedger.recordTokenUsage({ id: upId, sessionId: 'sess-agy-upsert', model: 'gemini-4-neon', usage: partialTu, upsert: true });
      liveLedger.recordTokenUsage({ id: upId, sessionId: 'sess-agy-upsert', model: 'gemini-4-neon', usage: finalTu, upsert: true });
      const afterUpsert = liveLedger.buildGatewayUsageStats();
      assert.equal(afterUpsert.turns - upsertBaseTurns, 1, 'multiple turnUsage upserts add exactly ONE ledger record (no #1 duplicates)');
      const upRow = afterUpsert.byModel.find((m) => m.rawModel === 'gemini-4-neon');
      assert.ok(upRow && upRow.totalTokens === 2588135, 'upserted turn row equals exact final turnUsage totalTokens');
    }

    // Compaction physical isolation + frontend send lock
    {
      const { isSessionCompactingState } = await import('../../lib/contracts.mjs');
      const { createSessionActionRoutes } = await import('../../lib/routes-session-actions.mjs');

      // Real session action routes during compaction
      let closeOrCancelRpc = 0;
      const cs = {
        id: 'sess-compact-lock', sid: 'compact-lock-sid', cwd: tmp,
        model: 'custom:p1:m1', preferredModel: 'custom:p1:m1', mode: 'auto', busy: false,
        userLog: ['first'], events: [{ t: 'user', text: 'first', rawText: 'first' }], compactions: [], queue: [],
        asks: new Map(), sse: new Set(), activeTools: new Set(), subagents: new Map(),
        _nativeCompacting: true, _compactionInFlight: true,
      };
      assert.equal(isSessionCompactingState(cs), true);
      cs.agent = { harness: 'kimi', alive: true, cwd: tmp, updateSink: new Map(), conn: { agent: { request: async (method) => {
        if (method === 'session/close' || method === 'session/cancel') closeOrCancelRpc += 1;
        return {};
      } } } };
      const emitList = [];
      let launchedTurns = 0;
      const actionRoutes = createSessionActionRoutes(makeSessionActionRoutesDeps({
        SESSIONS_DIR: tmp, validCwd: (p) => p, settings: { customProviders: [], defaultModel: 'custom:p1:m1' },
        parseCustomModel: () => ({ model: 'm1' }), panelSessions: new Map([[cs.id, cs]]),
        emitTo: (_s, ev) => emitList.push(ev), emitSession: (_s, ev) => { _s.events.push(ev); emitList.push(ev); },
        steerSessionTurn: async () => ({ native: true }), launchSessionTurn: () => { launchedTurns += 1; },
      }));
      const callAction = async (action, body = {}) => {
        const { PassThrough } = await import('node:stream');
        const req = new PassThrough();
        req.method = 'POST';
        req.headers = { 'content-type': 'application/json' };
        req.url = `/api/session/${cs.id}/${action}`;
        const res = {
          headersSent: false, writableEnded: false, statusCode: 200,
          writeHead(code) { this.statusCode = code; this.headersSent = true; },
          setHeader() {},
          end(buf) { this.headersSent = true; this.writableEnded = true; this._resolve({ code: this.statusCode, body: JSON.parse(String(buf || '{}')) }); },
          _resolve: null,
        };
        const done = new Promise((resolve) => { res._resolve = resolve; });
        req.end(JSON.stringify(body));
        await actionRoutes.handleSessionAction(req, res, new URL('http://127.0.0.1' + req.url), cs, action);
        return done;
      };
      const pRes = await callAction('prompt', { text: '压缩中发送测试', mode: 'normal' });
      assert.equal(pRes.code, 409, 'compacting session rejects /prompt with 409');
      assert.equal(launchedTurns, 0, 'compacting session never launches a turn');
      assert.equal(cs.events.filter((e) => e.t === 'user').length, 1, 'compacting session creates NO failed user message bubble');
      const qRes = await callAction('queue', { action: 'add', text: '排队测试' });
      assert.equal(qRes.code, 409, 'compacting session rejects queue add with 409');
      const qRemoveRes = await callAction('queue', { action: 'remove', itemId: 'nonexistent' });
      assert.equal(qRemoveRes.code, 200, 'removing queued items is still allowed during compaction');
      const sRes = await callAction('steer', { text: '插话测试' });
      assert.equal(sRes.code, 409, 'compacting session rejects /steer with 409');
      const rRes = await callAction('revert', { text: 'first' });
      assert.equal(rRes.code, 409, 'compacting session rejects revert with 409 BEFORE abort/close');
      assert.equal(closeOrCancelRpc, 0, 'revert during compaction never sends session/close or session/cancel to compacting kernel');
      assert.equal(cs.sid, 'compact-lock-sid', 'session sid untouched during blocked revert');

      // Runner-level launchSessionTurn deferral during compaction
      const runS = {
        id: 'sess-run-comp-defer', sid: 'run-comp-sid', cwd: tmp, model: 'custom:p1:m1', thought: 'high', mode: 'default', busy: false,
        userLog: [], events: [], compactions: [], steps: [], activeTools: new Set(), asks: new Map(), sse: new Set(), subagents: new Map(), queue: [],
        _nativeCompacting: true,
      };
      const runAgent = { harness: 'kimi', alive: true, cwd: tmp, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(), conn: { agent: { request: async () => ({ stopReason: 'end_turn' }) } } };
      runS.agent = runAgent;
      const runRunner = createAcpTurnRunner(makeTurnRunnerDeps({
        DATA_DIR: tmp, UPLOADS_DIR: tmp, CFG: { promptTimeoutMs: 10000, streamIdleTimeoutMs: 0 },
        settings: { cwd: tmp, crossSessionEnabled: false, autoSessionTitle: false },
        panelSessions: new Map([[runS.id, runS]]),
        emitSession: (_s, ev) => { _s.events.push(ev); }, isSessionTurnActive: (sess) => Boolean(sess.busy),
        parseCustomModel: () => ({ model: 'm1' }), publicQueue: (s) => s.queue || [],
        createAgent: async () => runAgent, resolveSessionHarness: () => 'kimi',
      }));
      await runRunner.launchSessionTurn(runS, { id: 'defer-1', text: '压缩期间内部直接调起也进队列', images: [], files: [] });
      assert.equal(runS.userLog.length, 0, 'runner deferral does not push userLog');
      assert.equal(runS.events.length, 0, 'runner deferral does not create user event');
      assert.equal(runS.queue.length, 1, 'runner deferral parks item in queue until compaction ends');
      if (runS._compactQueueRetryTimer) clearTimeout(runS._compactQueueRetryTimer);
      runS._compactQueueRetryTimer = null;
      runS.queue = [];

      // Frontend send() + syncSendReady() physical lock in vm sandbox
      const vm2 = await import('node:vm');
      const composerSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'features', 'composer.jsx'), 'utf8');
      const sFnStart = composerSrc.indexOf("async function send(deliveryMode = 'normal') {");
      const sFnGuardEnd = composerSrc.indexOf('if (S._sending) return;', sFnStart) + 'if (S._sending) return;'.length;
      assert.ok(sFnStart > 0 && sFnGuardEnd > sFnStart);
      const sendHeaderCode = composerSrc.slice(sFnStart, sFnGuardEnd) + '\n  globalThis.__sendEnteredPastLock = true;\n}\nglobalThis.__send = send;';
      let compactFlag = true;
      const toasts = [];
      const composerBox = { value: '还没发的草稿内容', style: {} };
      const composerSandbox = {
        S: { _sending: false, pendingFiles: [], pendingImages: [], pendingQuote: null },
        isSessionCompactingUI: () => compactFlag,
        toast: (msg) => toasts.push(msg),
        syncSendReady: () => {},
        $: (id) => (id === 'input' ? composerBox : null),
        docPreviewDirtyKeys: new Set(), docPreviewSaveTimers: new Set(),
      };
      vm2.createContext(composerSandbox);
      vm2.runInContext(sendHeaderCode, composerSandbox);
      await composerSandbox.__send('normal');
      assert.notEqual(composerSandbox.__sendEnteredPastLock, true, 'frontend send() returns before any send/queue work during compaction');
      assert.equal(composerBox.value, '还没发的草稿内容', 'blocked send keeps composer draft untouched');
      assert.ok(toasts.some((t) => String(t).includes('正在压缩上下文')), 'blocked send tells user compaction is in progress');
      compactFlag = false;

      const sidebarSrc = readPublicFiles('dsh-sidebar.js');
      const srStart = sidebarSrc.indexOf('function syncSendReady() {');
      const srEnd = sidebarSrc.indexOf('\n}\n', srStart) + 3;
      const btnStub = { hidden: false, disabled: false, title: '', classList: { classes: new Set(), toggle(c, on) { if (on) this.classes.add(c); else this.classes.delete(c); } }, setAttribute() {} };
      const sbSandbox = {
        S: { busy: false, pendingImages: [], pendingFiles: [], pendingQuote: null },
        UI: { steerOnSend: false },
        isSessionCompactingUI: () => compactFlag,
        isSessionWorking: () => false,
        renderCtxRingVisual: () => {},
        $: (id) => (id === 'send' ? btnStub : (id === 'input' ? composerBox : (id === 'stop' ? { hidden: true } : null))),
      };
      vm2.createContext(sbSandbox);
      vm2.runInContext(sidebarSrc.slice(srStart, srEnd), sbSandbox);
      compactFlag = true; sbSandbox.syncSendReady();
      assert.equal(btnStub.disabled, true, 'send button physically disabled while compacting');
      assert.equal(btnStub.classList.classes.has('ready'), false, 'send button not highlighted ready while compacting');
      assert.ok(btnStub.title.includes('正在压缩上下文'));

      // Cross-session manual compaction isolation: compact A -> switch to B -> A finishes must not touch B's ring or flags
      {
        const rawPopoverSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'features', 'ctx-popover.jsx'), 'utf8');
        const viewIdx = rawPopoverSrc.indexOf('function CtxPopoverView(');
        assert.ok(viewIdx > 0, 'ctx-popover.jsx defines CtxPopoverView');
        const popoverSrc = rawPopoverSrc.slice(0, viewIdx).replace(/^import\s+.*$/gm, '').replace(/^export /gm, '');
        const deferredBySid = new Map();
        const calledUrls = [];
        const toastsList = [];
        const popEl = { hidden: true, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, querySelector: () => null };
        const ringBtn = { classList: { toggle() {}, remove() {} }, setAttribute() {}, removeAttribute() {} };
        const popSandbox = {
          console,
          setTimeout,
          clearTimeout,
          window: {
            AgyCore: {
              catalog: {
                resolveModelMaxContext: () => 1048576,
                resolveModelCompactLimit: () => 300000,
              },
            },
          },
          S: {
            sid: 'sid-A', currentTitle: '会话A标题', modelId: 'custom:p:m', preferredHarness: 'pi', preferredThought: 'max',
            ctxUsage: { used: 290799, size: 1048576 }, models: [], serverSettings: {}, busy: false,
          },
          $: (id) => (id === 'ctxPopover' ? popEl : (id === 'ctxRingBtn' ? ringBtn : null)),
          fmtCount: (n) => String(Math.round(Number(n) || 0)),
          toast: (msg, opts) => toastsList.push({ msg: String(msg), tone: opts?.tone || '' }),
          syncSendReady: () => {},
          setLiveStatusPhase: () => {},
          keepLiveStatusAtBottom: () => {},
          resetCompactLiveStatus: () => {},
          el: () => ({ appendChild() {}, classList: { toggle() {} }, setAttribute() {}, addEventListener() {} }),
          api: (url) => {
            calledUrls.push(url);
            const m = String(url).match(/^\/api\/session\/([^/]+)\/compact$/);
            if (m) {
              return new Promise((resolve, reject) => {
                deferredBySid.set(m[1], { resolve, reject });
              });
            }
            return Promise.resolve({ canCompact: true, size: 1048576, model: 'custom:p:m' });
          },
        };
        popSandbox.globalThis = popSandbox;
        const vmP = await import('node:vm');
        vmP.createContext(popSandbox);
        vmP.runInContext(popoverSrc + '\nglobalThis.__popTest = { runCtxManualCompact, isSessionCompactingUI, applyCtxCompactedEvent, resetCtxCompactUiForSessionSwitch, getCtxInFlight: () => ctxCompactInFlight };', popSandbox);
        const popApi = popSandbox.__popTest;

        const pA = popApi.runCtxManualCompact({ fromShortcut: true });
        assert.equal(popApi.isSessionCompactingUI('sid-A'), true, 'session A flagged compacting after manual compact starts');
        assert.equal(popApi.getCtxInFlight(), true, 'current view (A) compacting flag true');
        assert.ok(calledUrls.includes('/api/session/sid-A/compact'), 'compact request sent to session A URL');

        // Switch to session B while A is still compacting
        popSandbox.S.sid = 'sid-B';
        popSandbox.S.currentTitle = '会话B标题';
        popSandbox.S.ctxUsage = { used: 159000, size: 1048576 };
        popApi.resetCtxCompactUiForSessionSwitch();
        assert.equal(popApi.getCtxInFlight(), false, 'switching to B clears B view compacting flag (A still runs in background)');
        assert.equal(popApi.isSessionCompactingUI(), false, 'B compact button not locked by A in-flight state');
        assert.equal(popApi.isSessionCompactingUI('sid-A'), true, 'A background compaction state preserved');

        // B can start its own compact independently while A is still compacting
        const pB = popApi.runCtxManualCompact({ fromShortcut: true });
        assert.ok(calledUrls.includes('/api/session/sid-B/compact'), 'B starts its own independent compact request');
        assert.equal(popApi.getCtxInFlight(), true, 'B view compacting true once B compact starts');

        // A finishes while user is viewing B and B is still compacting
        deferredBySid.get('sid-A').resolve({
          compacted: true,
          record: { id: 'cmp_A_1', beforeUsed: 290799, afterUsed: 5733, size: 1048576, method: 'native', nativeHarness: 'pi' },
        });
        await pA;
        assert.equal(popSandbox.S.sid, 'sid-B', 'still viewing B after A compaction finishes');
        assert.equal(popSandbox.S.ctxUsage.used, 159000, 'A completion NEVER writes A afterUsed into B context ring');
        assert.equal(popApi.isSessionCompactingUI('sid-A'), false, 'A compaction flag cleared after A finishes');
        assert.equal(popApi.isSessionCompactingUI('sid-B'), true, 'B still-compacting flag NOT cleared by A completion');
        assert.ok(toastsList.some((t) => t.msg.includes('会话A标题') && t.msg.includes('非当前查看会话') && t.msg.includes('当前会话未压缩')), 'cross-session completion toast explicitly names original session A');

        // B finishes while viewing B -> updates B ring with normal toast
        deferredBySid.get('sid-B').resolve({
          compacted: true,
          record: { id: 'cmp_B_1', beforeUsed: 159000, afterUsed: 4200, size: 1048576, method: 'native', nativeHarness: 'agy' },
        });
        await pB;
        assert.equal(popSandbox.S.ctxUsage.used, 4200, 'B own compaction result updates B context ring');
        assert.equal(popApi.isSessionCompactingUI('sid-B'), false, 'B compaction flag cleared after B finishes');
        assert.ok(toastsList.some((t) => t.msg.startsWith('Antigravity 原生压缩完成：') && !t.msg.includes('非当前查看会话')), 'same-session B completion keeps normal toast text');

        // Late cross-session error on A while viewing B never clears B ring and labels A title
        popSandbox.S.sid = 'sid-A';
        popSandbox.S.currentTitle = '会话A标题';
        popApi.resetCtxCompactUiForSessionSwitch();
        deferredBySid.delete('sid-A');
        const pA2 = popApi.runCtxManualCompact({ fromShortcut: true });
        assert.ok(deferredBySid.get('sid-A'), 'second compact on A registered fresh deferred');
        popSandbox.S.sid = 'sid-B';
        popSandbox.S.ctxUsage = { used: 123456, size: 1048576 };
        popApi.resetCtxCompactUiForSessionSwitch();
        deferredBySid.get('sid-A').reject(new Error('generation hit the token cap'));
        await pA2;
        assert.equal(popSandbox.S.ctxUsage.used, 123456, 'A failure does not alter B ring');
        assert.ok(toastsList.some((t) => t.msg.includes('会话A标题') && t.msg.includes('压缩失败')), 'cross-session failure toast names original session');

        // Direct wrong-session applyCtxCompactedEvent guard
        popApi.applyCtxCompactedEvent({ after: 100, compactionId: 'cmp_x', source: 'manual' }, 'sid-A');
        assert.equal(popSandbox.S.ctxUsage.used, 123456, 'applyCtxCompactedEvent ignores non-current session updates');
      }
    }
    {
      const vm = await import('node:vm');
      const outlineSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'features', 'turn-outline.jsx'), 'utf8');
      const hStart = outlineSrc.indexOf('export function highlightJumpTurn(');
      const jStart = outlineSrc.indexOf('export async function jumpAdjacentUserTurn(');
      const jEnd = outlineSrc.indexOf('export async function jumpToOutlineTurn(');
      assert.ok(hStart >= 0 && jStart > hStart && jEnd > jStart);
      const code = outlineSrc.slice(hStart, jEnd).replace(/^export /gm, '') + '\nglobalThis.__jump = jumpAdjacentUserTurn;';

      const mkNode = (top, { hidden = false, tag = '' } = {}) => {
        const classes = new Set(['u-turn', ...(hidden ? ['is-hidden-sys'] : []), ...(tag ? [tag] : [])]);
        return {
          top, tag, classes, scrolled: 0, isConnected: true,
          classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
          getClientRects: () => [{}], getBoundingClientRect: () => ({ top }),
          scrollIntoView() { this.scrolled += 1; },
        };
      };
      let nodes = [mkNode(-300, { tag: 'A' }), mkNode(120, { tag: 'B' }), mkNode(135, { hidden: true }), mkNode(300, { tag: 'C' }), mkNode(600, { tag: 'D' })];
      const sc = { _pinBottom: true, getBoundingClientRect: () => ({ top: 100, height: 600 }), };
      const thr = { querySelectorAll: (sel) => (sel === '.u-turn' ? nodes : []) };
      let prepended = false;
      const sandbox = {
        window: {}, performance, setTimeout, clearTimeout,
        requestAnimationFrame: (fn) => { fn(); return 1; },
        $: (id) => (id === 'scroll' ? sc : (id === 'thread' ? thr : null)),
        S: { sid: 's1', _openGen: 1, historyOffset: 500, _jumpingOutline: false },
        touchHistoryInteraction: () => {},
        prependHistoryBatch: async () => {
          prepended = true;
          const p = mkNode(40, { tag: 'P' });
          p.scrollIntoView = function () { this.scrolled += 1; };
          nodes = [p, ...nodes];
          sandbox.S.historyOffset = 0;
        },
      };
      vm.createContext(sandbox);
      vm.runInContext(code, sandbox);
      await sandbox.__jump(-1);
      const foundB = nodes.find((n) => n.tag === 'B');
      assert.equal(foundB.scrolled, 1, 'double-up picks nearest user message above viewport reference and skips hidden system turn');
      await sandbox.__jump(1);
      assert.equal(nodes.find((n) => n.tag === 'C').scrolled, 1, 'double-down picks nearest user message below viewport reference');

      // Double-down when no user message below reference -> scroll straight to thread bottom
      const bottomCalls = [];
      sandbox.scrollBottom = (force) => { bottomCalls.push(Boolean(force)); };
      const savedRects = nodes.map((n) => n.getBoundingClientRect);
      for (const n of nodes) n.getBoundingClientRect = () => ({ top: -60 });
      assert.equal(await sandbox.__jump(1), true, 'double-down below last user message returns handled');
      assert.equal(bottomCalls.length, 1, 'double-down below last user message calls scrollBottom once');
      assert.equal(bottomCalls[0], true, 'double-down below last user message calls scrollBottom(true)');
      assert.equal(prepended, false, 'double-down to bottom never prepends older history');
      // One user message below reference: still jumps to that message first, next time goes to bottom
      const cNode = nodes.find((n) => n.tag === 'C');
      cNode.getBoundingClientRect = () => ({ top: 400 });
      const prevCScrolled = cNode.scrolled;
      assert.equal(await sandbox.__jump(1), true);
      assert.equal(cNode.scrolled, prevCScrolled + 1, 'double-down with remaining user message below jumps to it first');
      assert.equal(bottomCalls.length, 1, 'bottom jump only happens once no user message remains below');
      for (let i = 0; i < nodes.length; i++) nodes[i].getBoundingClientRect = savedRects[i];

      // Move ref context so nothing is above loaded nodes -> auto prepend history and jump to new above node
      sandbox.prependHistoryBatch = async () => {
        prepended = true;
        const p = mkNode(40, { tag: 'P' });
        nodes = [p, ...nodes];
      };
      // Force all existing nodes below refTop - 24 by shifting tops in closure simulation (override getBoundingClientRect)
      for (const n of nodes) if (n.tag !== 'P') n.getBoundingClientRect = () => ({ top: 200 });
      sandbox.S.historyOffset = 500;
      await sandbox.__jump(-1);
      assert.equal(prepended, true, 'jump up at top of loaded history auto-loads older history');
      assert.ok(nodes.find((n) => n.tag === 'P') && nodes.find((n) => n.tag === 'P').scrolled === 1, 'jump lands on newly prepended user message');

      // Real-browser geometry regression: after scrollIntoView lands at top+14 (scroll-margin-top), next double-Up must step to previous turn, not re-select itself
      {
        const vmJ = await import('node:vm');
        let geoNodes = [];
        const makeGeoTurn = (top, tag, hidden = false) => {
          const classes = new Set(['u-turn', ...(hidden ? ['is-hidden-sys'] : [])]);
          const node = {
            top, tag, classes, scrolled: 0, isConnected: true,
            classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
            getClientRects: () => (hidden ? [] : [{}]),
            getBoundingClientRect: () => ({ top: node.top }),
            scrollIntoView() {
              node.scrolled += 1;
              const delta = 114 - node.top; // sc.top=100 + scroll-margin-top 14px
              for (const n of geoNodes) n.top += delta;
            },
          };
          return node;
        };
        const t1 = makeGeoTurn(-260, 'T1');
        const hiddenMid = makeGeoTurn(-90, 'H', true);
        const t2 = makeGeoTurn(-40, 'T2');
        const t3 = makeGeoTurn(300, 'T3');
        const t4 = makeGeoTurn(480, 'T4');
        geoNodes = [t1, hiddenMid, t2, t3, t4];
        const listeners = {};
        const scGeo = {
          _pinBottom: false,
          getBoundingClientRect: () => ({ top: 100, height: 600 }),
          addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
        };
        const thrGeo = { querySelectorAll: (sel) => (sel === '.u-turn' ? geoNodes : []) };
        let prepCalls = 0;
        const sbGeo = {
          window: {}, performance, setTimeout, clearTimeout,
          requestAnimationFrame: (fn) => { fn(); return 1; },
          $: (id) => (id === 'scroll' ? scGeo : (id === 'thread' ? thrGeo : null)),
          S: { sid: 'geo-sid', _openGen: 1, historyOffset: 900, _jumpingOutline: false },
          touchHistoryInteraction: () => {},
          prependHistoryBatch: async (_sid, _gen, _all, opts) => {
            prepCalls += 1;
            assert.equal(opts?.turns, 4, 'auto-prepend on jump requests user-turn-sized batches');
            if (prepCalls === 1) {
              // Batch containing only tool events (no new visible user turn)
              sbGeo.S.historyOffset = 800;
              return;
            }
            const t0 = makeGeoTurn(t1.top - 180, 'T0');
            geoNodes = [t0, ...geoNodes];
            sbGeo.S.historyOffset = 0;
          },
        };
        const codeJ = outlineSrc.slice(hStart, jEnd).replace(/^export /gm, '') + '\nglobalThis.__jumpGeo = jumpAdjacentUserTurn;';
        vmJ.createContext(sbGeo);
        vmJ.runInContext(codeJ, sbGeo);

        assert.equal(await sbGeo.__jumpGeo(-1), true);
        assert.equal(t2.scrolled, 1, 'first double-Up jumps to T2 above reference');
        assert.equal(await sbGeo.__jumpGeo(-1), true);
        assert.equal(t1.scrolled, 1, 'second double-Up steps to previous user turn T1 (not stuck on T2 itself)');
        assert.equal(t2.scrolled, 1, 'T2 is not re-selected after landing at top+14');
        assert.equal(await sbGeo.__jumpGeo(-1), true);
        assert.equal(prepCalls, 2, 'reaching top of loaded turns loops over tool-only batch to load earlier user turns');
        assert.equal(geoNodes[0].tag, 'T0');
        assert.equal(geoNodes[0].scrolled, 1, 'third double-Up auto-loads and lands on T0');

        // Double-Down from anchor returns to next user message T1 (skipping hidden turn)
        const t1BeforeDown = t1.scrolled;
        assert.equal(await sbGeo.__jumpGeo(1), true);
        assert.equal(t1.scrolled, t1BeforeDown + 1, 'double-Down steps to next visible user turn after anchor');

        // Manual wheel clears anchor
        assert.ok(sbGeo.S._jumpTurnAnchor, 'jump sets session-scoped jump anchor');
        for (const fn of (listeners.wheel || [])) fn({ deltaY: -120 });
        assert.equal(sbGeo.S._jumpTurnAnchor, null, 'manual wheel scroll clears jump anchor');
      }

      const scSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'engine', 'shortcuts-restart.js'), 'utf8');
      // Execute the REAL keydown slice including the `if (!combo) return;` gate with the REAL comboFromEvent
      const coreSrc = readPublicFiles('dsh-core.js');
      const cfnStart = coreSrc.indexOf('function comboFromEvent(');
      const cfnEnd = coreSrc.indexOf('\n}\n', cfnStart) + 3;
      const tapStart = scSrc.indexOf('// 双击 ↑ 定位上方最近一条用户消息');
      const tapEnd = scSrc.indexOf('  for (const m of SHORTCUT_META) {', tapStart);
      assert.ok(tapStart > 0 && tapEnd > tapStart, 'double-tap block precedes SHORTCUT_META loop');
      const tapSlice = scSrc.slice(tapStart, tapEnd);
      assert.ok(tapSlice.indexOf('isPlainArrowTapKey') < tapSlice.indexOf('if (!combo) return;'), 'arrow double-tap runs BEFORE no-combo early return');
      const jumps = [];
      let nowMs = 1000;
      const mainInput = { contains: (el) => el === mainInput };
      const keySandbox = {
        window: {}, performance: { now: () => nowMs },
        comboFromEvent: vm.runInContext('(' + coreSrc.slice(cfnStart, cfnEnd) + ')', vm.createContext({})),
        typing: false,
        hasBlockingQuickTapOverlay: () => false,
        $: (id) => (id === 'input' ? mainInput : (id === 'settings' ? { hidden: true } : null)),
        jumpAdjacentUserTurn: (dir) => { jumps.push(dir); return Promise.resolve(); },
      };
      vm.createContext(keySandbox);
      const tapFn = vm.runInContext('(function(e) {\nconst t = e.target;\n' + tapSlice + '\n})', keySandbox);
      const mkKey = (key, target = null, mods = {}) => {
        const ev = { key, code: key, target: target || {}, keyCode: 0, repeat: false, isComposing: false, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods, prevented: 0, stopped: 0 };
        ev.preventDefault = () => { ev.prevented += 1; };
        ev.stopPropagation = () => { ev.stopped += 1; };
        return ev;
      };
      nowMs = 1000; tapFn(mkKey('ArrowUp'));
      assert.equal(jumps.length, 0, 'first ArrowUp preserves native cursor behavior');
      nowMs = 1120; const secondUp = mkKey('ArrowUp'); tapFn(secondUp);
      assert.equal(jumps.join(','), '-1', 'second ArrowUp within 420ms triggers jump up despite comboFromEvent returning empty');
      assert.equal(secondUp.prevented, 1, 'second ArrowUp prevents default scroll/cursor jump');
      nowMs = 2000; tapFn(mkKey('ArrowDown')); nowMs = 2100; tapFn(mkKey('ArrowDown'));
      assert.equal(jumps.join(','), '-1,1', 'double ArrowDown triggers jump down');
      nowMs = 3000; tapFn(mkKey('ArrowUp', null, { ctrlKey: true })); nowMs = 3100; tapFn(mkKey('ArrowUp', null, { ctrlKey: true }));
      assert.equal(jumps.length, 2, 'Ctrl+ArrowUp never triggers user jump');
      nowMs = 4000; tapFn(mkKey('ArrowUp')); nowMs = 4500; tapFn(mkKey('ArrowUp'));
      assert.equal(jumps.length, 2, 'taps slower than 420ms do not trigger jump');
      keySandbox.typing = true;
      nowMs = 5000; tapFn(mkKey('ArrowUp')); nowMs = 5100; tapFn(mkKey('ArrowUp'));
      assert.equal(jumps.length, 2, 'double ArrowUp in non-composer input box is ignored');
      keySandbox.typing = true;
      nowMs = 6000; tapFn(mkKey('ArrowUp', mainInput)); nowMs = 6100; tapFn(mkKey('ArrowUp', mainInput));
      assert.equal(jumps.join(','), '-1,1,-1', 'double ArrowUp inside main composer input still jumps');
    }

    // Background bash task completion steers the Kimi kernel into a NEW turn AFTER the first session/prompt resolves:
    // gateway must hold s.busy and emit exactly ONE final done (with full wall duration) instead of premature settlements.
    {
      const s = {
        id: 'sess-kimi-bg-steer', sid: 'session_kimi_bg_steer', cwd: tmp,
        model: 'custom:p1:m1', thought: 'high', mode: 'default', busy: false,
        userLog: [], events: [], compactions: [], steps: [], activeTools: new Set(),
        asks: new Map(), sse: new Set(), subagents: new Map(), bgTasks: new Map(),
        usageTotals: { inputTokens: 0, outputTokens: 0 }, lastCtxUsed: 0,
        _appliedModel: 'custom:p1:m1', _appliedThought: 'high', _metricSteps: [],
      };
      const wireDir = path.join(tmp, 'kimi-home', 'sessions', 'wd_test', s.sid, 'agents', 'main');
      fs.mkdirSync(wireDir, { recursive: true });
      const wireFile = path.join(wireDir, 'wire.jsonl');
      fs.writeFileSync(wireFile, '', 'utf8');
      const appendWire = (obj) => fs.appendFileSync(wireFile, JSON.stringify({ time: Date.now(), ...obj }) + '\n', 'utf8');
      const emitted = [];
      let doneAtFinalReply = false;
      const agent = {
        harness: 'kimi', alive: true, cwd: tmp, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
        conn: {
          agent: {
            request: async (method) => {
              if (method === 'session/prompt') {
                appendWire({ type: 'turn.prompt', promptId: 'msg-user-1', turnId: 0, origin: { kind: 'user' } });
                appendWire({
                  type: 'task.started',
                  info: { taskId: 'bash-test-1', status: 'running', detached: true, startedAt: Date.now() - 60000 },
                });
                setTimeout(() => {
                  appendWire({ type: 'task.terminated', info: { taskId: 'bash-test-1', status: 'completed', detached: true, endedAt: Date.now() } });
                  appendWire({ type: 'turn.ended', turnId: 0, reason: 'completed' });
                  appendWire({ type: 'prompt.completed', promptId: 'msg-user-1', reason: 'completed' });
                  setTimeout(() => {
                    appendWire({ type: 'turn.prompt', promptId: 'task:bash-test-1:completed', turnId: 1, origin: { kind: 'task', taskId: 'bash-test-1' } });
                    appendWire({
                      type: 'context.append_loop_event',
                      event: { type: 'step.end', uuid: 'bg-step-final', turnId: '1', step: 1, usage: { inputOther: 100, output: 40 }, llmFirstTokenLatencyMs: 300, llmStreamDurationMs: 1000 },
                    });
                    setTimeout(() => {
                      appendWire({ type: 'turn.ended', turnId: 1, reason: 'completed' });
                      appendWire({ type: 'prompt.completed', promptId: 'task:bash-test-1:completed', reason: 'completed' });
                      doneAtFinalReply = true;
                    }, 450);
                  }, 450);
                }, 350);
                return { stopReason: 'end_turn' };
              }
              return {};
            },
          },
        },
      };
      s.agent = agent;
      const runner = createAcpTurnRunner(makeTurnRunnerDeps({
        DATA_DIR: tmp, UPLOADS_DIR: tmp,
        settings: { cwd: tmp, crossSessionEnabled: false, autoSessionTitle: false },
        panelSessions: new Map([[s.id, s]]),
        addMetricStep: (sess, r) => { (sess._metricSteps ||= []).push(r); },
        reportedGenerationTokens: (u) => Number(u?.outputTokens || u?.output || 0),
        buildDshTurnMeta: (sess) => ({ turnDurationMs: Date.now() - sess.turnStartPerf }),
        resetTurnMetrics: (sess) => { sess._metricSteps = []; },
        emitTo: (_sess, ev) => emitted.push(ev), emitSession: (_sess, ev) => emitted.push(ev),
        isSessionTurnActive: (sess) => Boolean(sess.busy),
        parseCustomModel: () => ({ model: 'm1' }),
        createAgent: async () => agent, resolveSessionHarness: () => 'kimi',
      }));
      await runner.launchSessionTurn(s, { id: 'msg-1', text: 'run bg test', images: [], files: [], modelDirective: '' });
      const doneEvents = emitted.filter((e) => e.t === 'done');
      assert.equal(doneAtFinalReply, true, 'turn stayed open until kernel background-triggered follow-up turn finished');
      assert.equal(doneEvents.length, 1, 'emits exactly one done for the whole user task, never mid-work settlements');
      assert.equal(doneEvents[0].meta.turnDurationMs >= 1400, true, 'final duration covers background wait + kernel continuation');
      assert.equal(s.busy, false, 'session becomes idle after real final completion');

      // Tool-output pattern from Kimi CLI detached bash task is tracked into bgTasks and cleared on wire task.terminated
      const evMod = createAcpEvents(makeAcpEventsDeps({
        settings: { DATA_DIR: tmp },
        panelSessions: new Map([[s.id, s]]),
        resolveModelMaxContext: () => 256000,
      }));
      const fakeAgent = { cwd: tmp, harness: 'kimi', updateSink: new Map(), perm: new Map() };
      s.agent = fakeAgent;
      s.sid = 'session_bg_track_ev';
      const bgOut = 'task_id: bash-xyz123\npid: 1234\nstatus: running\nautomatic_notification: true\nnext_step: The task now runs in the background. You will be automatically notified when it completes';
      const callUpdate = (update) => evMod.handleUpdate(fakeAgent, { params: { sessionId: s.sid, update } });
      callUpdate({ sessionUpdate: 'tool_call', toolCallId: 't-bg-1', title: 'Bash', kind: 'execute', status: 'pending', rawInput: { command: 'sleep 5' } });
      callUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't-bg-1', title: 'Bash', status: 'completed', rawOutput: bgOut });
      assert.equal(s.bgTasks.has('bash-xyz123'), true, 'detached bash task from tool output is registered in bgTasks');
      assert.equal(s._turnPendingNativeBg, true, 'detached bash task marks native background pending');

      // Regression: TaskList/Read outputs (or exited foreground tasks carrying ended_at/exit_code) must NEVER poison bgTasks or trap subsequent Kimi turns
      s.bgTasks.clear();
      s._turnPendingNativeBg = false;
      const taskListStaleOut = 'active_background_tasks: 1\nWall time: 0.1s\nstarted_at: 2026-12-26T14:15:16.789Z\nended_at: 2026-12-26T14:15:16.916Z\ntask_id: bash-w6hunb7e\nstatus: running\nexit_code: 0\n';
      callUpdate({ sessionUpdate: 'tool_call', toolCallId: 't-list-1', title: 'Listing background tasks', kind: 'other', status: 'pending' });
      callUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't-list-1', title: 'Listing background tasks', status: 'completed', rawOutput: taskListStaleOut });
      assert.equal(s.bgTasks.has('bash-w6hunb7e'), false, 'TaskList output must not register phantom bgTasks');
      assert.equal(s._turnPendingNativeBg, false, 'TaskList output must not set _turnPendingNativeBg');

      callUpdate({ sessionUpdate: 'tool_call', toolCallId: 't-read-1', title: 'Reading lib/acp-events.mjs', kind: 'read', status: 'pending' });
      callUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't-read-1', title: 'Reading lib/acp-events.mjs', status: 'completed', rawOutput: bgOut });
      assert.equal(s.bgTasks.has('bash-xyz123'), false, 'Read tool output containing running-in-background text must not register bgTasks');
      assert.equal(s._turnPendingNativeBg, false, 'Read tool output must not set _turnPendingNativeBg');

      callUpdate({ sessionUpdate: 'tool_call', toolCallId: 't-fg-done-1', title: 'Running: ls', kind: 'execute', status: 'pending' });
      callUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't-fg-done-1', title: 'Running: ls', status: 'completed', rawOutput: taskListStaleOut });
      assert.equal(s.bgTasks.has('bash-w6hunb7e'), false, 'exited command with ended_at/exit_code must not register as running bgTask');

      // Stale command entry in s.bgTasks must not stall Kimi turn once wire.jsonl has completed prompt with no open wire tasks
      {
        const staleSid = 'session_bg_stale_guard';
        const staleDir = path.join(tmp, 'kimi-home', 'sessions', 'wd_test', staleSid, 'agents', 'main');
        fs.mkdirSync(staleDir, { recursive: true });
        const staleWire = path.join(staleDir, 'wire.jsonl');
        fs.writeFileSync(staleWire, '', 'utf8');
        const ss = {
          id: 'sess-bg-stale', sid: staleSid, cwd: tmp, model: 'custom:p1:m1', mode: 'default', busy: false,
          userLog: [], events: [], compactions: [], steps: [], activeTools: new Set(['stale-tool-1']), asks: new Map(), sse: new Set(),
          subagents: new Map(), bgTasks: new Map([['bash-phantom-1', { kind: 'command', title: 'phantom', isDaemon: false }]]),
          usageTotals: { inputTokens: 0, outputTokens: 0 }, lastCtxUsed: 0, _appliedModel: 'custom:p1:m1', _appliedThought: 'high',
        };
        const staleEmitted = [];
        const sAgent = {
          harness: 'kimi', alive: true, cwd: tmp, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
          conn: {
            agent: {
              request: async (method) => {
                if (method === 'session/prompt') {
                  fs.appendFileSync(staleWire, [
                    JSON.stringify({ type: 'turn.prompt', promptId: 'p-s1', turnId: 0 }),
                    JSON.stringify({ type: 'turn.ended', turnId: 0, reason: 'completed' }),
                    JSON.stringify({ type: 'prompt.completed', promptId: 'p-s1', reason: 'completed' }),
                  ].join('\n') + '\n');
                }
                return { stopReason: 'end_turn' };
              },
              notify: () => {},
            },
          },
        };
        ss.agent = sAgent;
        const sRunner = createAcpTurnRunner(makeTurnRunnerDeps({
          DATA_DIR: tmp, UPLOADS_DIR: tmp, CFG: { promptTimeoutMs: 60000, streamIdleTimeoutMs: 0 },
          settings: { cwd: tmp, crossSessionEnabled: false, autoSessionTitle: false },
          panelSessions: new Map([[ss.id, ss]]),
          buildDshTurnMeta: () => ({ turnDurationMs: 100 }),
          emitTo: (_sess, ev) => staleEmitted.push(ev), emitSession: (_sess, ev) => staleEmitted.push(ev),
          isSessionTurnActive: (sess) => Boolean(sess.busy),
          parseCustomModel: () => ({ model: 'm1' }),
          createAgent: async () => sAgent, resolveSessionHarness: () => 'kimi',
        }));
        const tStale0 = Date.now();
        await sRunner.launchSessionTurn(ss, { id: 'm-s1', text: 'stale bg check', images: [], files: [], modelDirective: '' });
        assert.ok(Date.now() - tStale0 < 2500, 'stale bgTasks/activeTools must not delay Kimi turn completion');
        assert.equal(staleEmitted.filter((e) => e.t === 'done').length, 1, 'emits done promptly when wire has no open tasks');
        assert.equal(ss.bgTasks.has('bash-phantom-1'), false, 'reconciles and removes stale command bgTask after wire confirms idle');
        assert.equal(ss.activeTools.size, 0, 'clears stale activeTools after wire confirms idle');
      }

      // User cancel while waiting for background command must abort promptly (not wait 30min timeout)
      {
        const cancelWireDir = path.join(tmp, 'kimi-home', 'sessions', 'wd_test', 'session_bg_cancel', 'agents', 'main');
        fs.mkdirSync(cancelWireDir, { recursive: true });
        const cancelWire = path.join(cancelWireDir, 'wire.jsonl');
        fs.writeFileSync(cancelWire, '', 'utf8');
        const cs = {
          id: 'sess-bg-cancel', sid: 'session_bg_cancel', cwd: tmp, model: 'custom:p1:m1', mode: 'default', busy: false,
          userLog: [], events: [], compactions: [], steps: [], activeTools: new Set(), asks: new Map(), sse: new Set(),
          subagents: new Map(), bgTasks: new Map(), usageTotals: { inputTokens: 0, outputTokens: 0 }, lastCtxUsed: 0,
          _appliedModel: 'custom:p1:m1', _appliedThought: 'high',
        };
        let bgAbortTimer = null;
        const cAgent = {
          harness: 'kimi', alive: true, cwd: tmp, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
          conn: {
            agent: {
              request: async (method) => {
                if (method === 'session/prompt') {
                  fs.appendFileSync(cancelWire, JSON.stringify({ type: 'turn.prompt', promptId: 'p-c1', turnId: 0 }) + '\n'
                    + JSON.stringify({ type: 'task.started', info: { taskId: 'bash-long-1', status: 'running', detached: true } }) + '\n');
                  bgAbortTimer = setTimeout(() => { try { cs.abort?.(); } catch { /* ignore */ } }, 250);
                }
                return { stopReason: 'end_turn' };
              },
              notify: () => {},
            },
          },
        };
        cs.agent = cAgent;
        const cRunner = createAcpTurnRunner(makeTurnRunnerDeps({
          DATA_DIR: tmp, UPLOADS_DIR: tmp, CFG: { promptTimeoutMs: 60000, streamIdleTimeoutMs: 0 },
          settings: { cwd: tmp, crossSessionEnabled: false, autoSessionTitle: false },
          panelSessions: new Map([[cs.id, cs]]),
          buildDshTurnMeta: () => ({ turnDurationMs: 1000 }),
          isSessionTurnActive: (sess) => Boolean(sess.busy),
          parseCustomModel: () => ({ model: 'm1' }),
          createAgent: async () => cAgent, resolveSessionHarness: () => 'kimi',
        }));
        cs.abort = () => cRunner.abortActiveTurn(cs, 'user');
        const t0 = Date.now();
        try {
          await cRunner.launchSessionTurn(cs, { id: 'm-c1', text: 'cancel bg', images: [], files: [], modelDirective: '' });
        } finally {
          if (bgAbortTimer) { clearTimeout(bgAbortTimer); bgAbortTimer = null; }
        }
        assert.ok(Date.now() - t0 < 5000, 'user cancel interrupts background task wait immediately');
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export async function runNativeCompactAndInterruptedResumeChecks() {
  await withTempDir('agy-compact-resume-', async (tmp) => {
  // Regression: _nativeCompacting must block SSE delivery to browser even though SSE write is in updateSink, while still feeding compactSink
  {
    const cmpSessId = "sess-native-cmp-sse-isolation";
    const cmpSid = "session_native_cmp_sse_isolation";
    const cmpSseReceived = [];
    const cmpSinkReceived = [];
    const sseWrite = (ev) => cmpSseReceived.push(ev);
    const cs = {
      id: cmpSessId, sid: cmpSid, cwd: tmp, model: "custom:p1:m1", mode: "default", busy: false,
      userLog: [], events: [], compactions: [], steps: [], activeTools: new Set(), asks: new Map(), sse: new Set([sseWrite]),
      subagents: new Map(), bgTasks: new Map(), usageTotals: { inputTokens: 0, outputTokens: 0 }, lastCtxUsed: 100000,
      _nativeCompacting: true,
    };
    const fakeAgent = { cwd: tmp, harness: "kimi", updateSink: new Map([[cmpSid, new Set([sseWrite])]]), perm: new Map() };
    cs.agent = fakeAgent;
    const compactSink = (ev) => cmpSinkReceived.push(ev);
    fakeAgent.updateSink.get(cmpSid).add(compactSink);
    const evMod = createAcpEvents(makeAcpEventsDeps({
      panelSessions: new Map([[cs.id, cs]]),
    }));
    const callCmpUpdate = (update) => evMod.handleUpdate(fakeAgent, { params: { sessionId: cmpSid, update } });
    callCmpUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Context compaction started — it runs in the background and the compacted context applies once it finishes." } });
    callCmpUpdate({ sessionUpdate: "usage_update", used: 100000, size: 200000 });
    assert.equal(cmpSseReceived.length, 0, "_nativeCompacting blocks SSE write that is also in updateSink (no leaked /compact English chunk)");
    assert.ok(cmpSinkReceived.some((e) => e.t === "chunk" && /Context compaction started/.test(e.text || "")), "non-SSE compactSink still receives /compact chunk for status detection");
    assert.ok(cmpSinkReceived.some((e) => e.t === "usage"), "non-SSE compactSink still receives usage during native compact");
    assert.equal(cs.events.filter((e) => e.t === "chunk").length, 0, "native compact chunks are not persisted to session events");
    cs._nativeCompacting = false;
    cs.busy = true;
    callCmpUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "normal reply" } });
    assert.ok(cmpSseReceived.some((e) => e.t === "chunk" && e.text === "normal reply"), "normal chunk reaches SSE once native compact finishes");
  }

  // Native /compact routing checks (Kimi async wire.jsonl completion + model switch/restore & Agy sync /compact)
  {
    const tmpCmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-compact-'));
    try {
      const kSid = 'session_native_cmp_1';
      const kDir = path.join(tmpCmp, 'kimi-home', 'sessions', 'wd1', kSid, 'agents', 'main');
      fs.mkdirSync(kDir, { recursive: true });
      const kWire = path.join(kDir, 'wire.jsonl');
      fs.writeFileSync(kWire, '', 'utf8');

      // 1) readKimiCompactionDeltaFromOffset parses begin, usage, summary, complete
      fs.appendFileSync(kWire, [
        JSON.stringify({ type: 'full_compaction.begin', source: 'manual', agentId: 'main' }),
        JSON.stringify({ type: 'usage.record', agentId: 'main', model: 'p_p1/ds', usageScope: 'session', usage: { inputOther: 5000, output: 300, inputCacheRead: 1000, inputCacheCreation: 0 } }),
        JSON.stringify({ type: 'context.apply_compaction', agentId: 'main', summary: '压缩摘要：保留关键上下文。' }),
        JSON.stringify({ type: 'full_compaction.complete', agentId: 'main' }),
      ].join('\n') + '\n');
      const parsedDelta = readKimiCompactionDeltaFromOffset(tmpCmp, kSid, 0);
      assert.equal(parsedDelta.begun, true);
      assert.equal(parsedDelta.completed, true);
      assert.equal(parsedDelta.summary, '压缩摘要：保留关键上下文。');
      assert.equal(parsedDelta.usage?.inputTokens, 5000);
      assert.equal(parsedDelta.usage?.outputTokens, 300);
      assert.equal(parsedDelta.usage?.cachedReadTokens, 1000);

      // 2) compactSessionNativeAsync on Kimi: switch model -> /compact -> wait wire complete -> restore model
      const kimiCalls = [];
      const kimiEmitted = [];
      const ledgerRecs = [];
      const kSid2 = 'session_native_cmp_2';
      const kDir2 = path.join(tmpCmp, 'kimi-home', 'sessions', 'wd1', kSid2, 'agents', 'main');
      fs.mkdirSync(kDir2, { recursive: true });
      const kWire2 = path.join(kDir2, 'wire.jsonl');
      fs.writeFileSync(kWire2, '', 'utf8');
      const kimiUpdateSink = new Map();
      const fakeKimiAgent = {
        harness: 'kimi',
        cwd: tmpCmp,
        alive: true,
        caps: { models: [], modes: [], commands: [] },
        updateSink: kimiUpdateSink,
        _activeModel: toKimiModelAlias('custom:p1:main-m'),
        conn: {
          agent: {
            request: async (method, params) => {
              kimiCalls.push({ method, params });
              if (method === 'session/set_config_option') {
                return { configOptions: [{ id: 'model', currentValue: params.value }, { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }] };
              }
              if (method === 'session/prompt' && params?.prompt?.[0]?.text === '/compact') {
                setTimeout(() => {
                  const sinks = kimiUpdateSink.get(kSid2);
                  if (sinks) for (const fn of sinks) fn({ t: 'chunk', text: 'Context compaction started — it runs in the background.' });
                  fs.appendFileSync(kWire2, [
                    JSON.stringify({ type: 'full_compaction.begin', source: 'manual' }),
                    JSON.stringify({ type: 'usage.record', model: toKimiModelAlias('custom:p1:cmp-m'), usageScope: 'session', usage: { inputOther: 8000, output: 250, inputCacheRead: 500, inputCacheCreation: 0 } }),
                    JSON.stringify({ type: 'context.apply_compaction', summary: 'Kimi 原生压缩摘要正文' }),
                    JSON.stringify({ type: 'full_compaction.complete' }),
                  ].join('\n') + '\n');
                  if (sinks) for (const fn of sinks) fn({ t: 'chunk', text: 'Compaction completed.\n- Messages compacted: 6\n- Tokens before: 42,000\n- Tokens after: 8,500' });
                }, 40);
                return { stopReason: 'end_turn' };
              }
              return {};
            },
            notify: () => {},
          },
        },
      };
      const fakeSettings = {
        cwd: tmpCmp,
        agyCompactionModel: 'gemini-4-carbon-low',
        agyCompactionThinking: 'low',
        kimiCompactionModel: 'custom:p1:cmp-m',
        kimiCompactionThinking: 'low',
        customProviders: [{ id: 'p1', type: 'openai', baseUrl: 'https://example.invalid/v1', models: [{ model: 'main-m' }, { model: 'cmp-m' }] }],
      };
      const parseCustom = (id) => {
        if (!String(id || '').startsWith('custom:p1:')) return null;
        return { provider: fakeSettings.customProviders[0], model: id.split(':')[2], modelMeta: {} };
      };
      const rt = createAcpRuntime({
        ROOT_DIR: tmpCmp, DATA_DIR: tmpCmp, UPLOADS_DIR: tmpCmp, CFG: {}, log: () => {},
        settings: fakeSettings, saveSettings: () => {}, syncAgyTokenStores: async () => {},
        askOn: () => {}, buildUserNotes: () => '', hasChromeDevtoolsMcp: () => false,
        hasExtraMcps: () => false, buildMcpServers: () => [],
        panelSessions: new Map(), ensureSessionLoaded: () => {}, scheduleSaveSessions: () => {},
        addMetricStep: () => {}, reportedGenerationTokens: () => 0, buildDshTurnMeta: () => null,
        resetTurnMetrics: () => {}, finalizeSessionStepsOnCleanDone: () => {},
        emitTo: () => {}, emitSession: (_s, ev) => kimiEmitted.push(ev),
        clearUnsolicitedBusy: () => {}, isSessionTurnActive: () => false,
        handleUpdate: () => {}, handlePermission: () => {},
        resolveModelMaxContext: () => 200000, listCustomModels: () => [], parseCustomModel: parseCustom,
        publicQueue: () => [], countRunningSubagents: () => 0, getSessionAwaitingKind: () => null,
        notifySessionsListChanged: () => {}, submitPlanApprovalInSession: async () => ({}),
        saveSessionImages: () => [], coalesceHistoryTurns: () => [{ turnIndex: 0, user: 'hi', assistant: 'ok' }],
        buildReferencedSessionsContext: () => '', bustModelCaches: () => {},
        recordTokenUsage: (r) => ledgerRecs.push(r), ensureCdpBrowser: async () => {},
        subagentPerms: new Map(), stopSubagent: () => {}, bindWarmSlot: () => {},
      });
      const kSess = {
        id: 'sess-k-native', sid: kSid2, cwd: tmpCmp,
        model: 'custom:p1:main-m', preferredModel: 'custom:p1:main-m',
        _appliedModel: 'custom:p1:main-m', _appliedWireModel: toKimiModelAlias('custom:p1:main-m'),
        thought: 'high', preferredThought: 'high', _appliedThought: 'high',
        agent: fakeKimiAgent, lastCtxUsed: 42000, events: [{ t: 'user', text: 'hi' }], compactions: [],
      };
      const kRec = await rt.compactSessionNativeAsync(kSess, { source: 'manual', timeoutMs: 10000 });
      assert.equal(kRec.method, 'native');
      assert.equal(kRec.nativeHarness, 'kimi');
      assert.equal(kRec.undoable, false);
      assert.equal(kRec.modelUsed, 'custom:p1:main-m');
      assert.equal(kRec.beforeUsed, 42000);
      assert.equal(kRec.afterUsed, 8500);
      assert.equal(kRec.summary, 'Kimi 原生压缩摘要正文');
      assert.equal(kSess.sid, kSid2, 'native compact keeps kimi sid intact');
      assert.equal(kSess.model, 'custom:p1:main-m', 'original session model kept intact');
      const modelSwitches = kimiCalls.filter((c) => c.method === 'session/set_config_option' && c.params?.configId === 'model').map((c) => c.params.value);
      assert.deepEqual(modelSwitches, [], 'kimi native compact runs directly on current session model without switching');
      assert.equal(ledgerRecs.at(-1)?.model, 'custom:p1:main-m', 'compaction usage recorded under active session model');
      assert.ok(kimiEmitted.some((e) => e.t === 'ctx_compacted' && e.method === 'native' && e.undoable === false));

      // 3) compactSessionNativeAsync on Agy: /compact directly on current session model
      const agyCalls = [];
      const agyUpdateSink = new Map();
      const fakeAgyAgent = {
        harness: 'agy', cwd: tmpCmp, alive: true,
        caps: { models: [{ modelId: 'gemini-4-neon-high' }, { modelId: 'gemini-4-carbon-low' }], modes: [], commands: [] },
        updateSink: agyUpdateSink, _activeModel: 'gemini-4-neon-high',
        conn: {
          agent: {
            request: async (method, params) => {
              agyCalls.push({ method, params });
              if (method === 'session/set_config_option') {
                return { configOptions: [{ id: 'model', currentValue: params.value }, { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }] };
              }
              if (method === 'session/prompt' && params?.prompt?.[0]?.text === '/compact') {
                return { stopReason: 'end_turn', usage: { inputTokens: 60000, outputTokens: 800, totalTokens: 60800 } };
              }
              return {};
            },
            notify: () => {},
          },
        },
      };
      const aSess = {
        id: 'sess-a-native', sid: 'agy-sid-1', cwd: tmpCmp,
        model: 'gemini-4-neon-high', preferredModel: 'gemini-4-neon-high',
        _appliedModel: 'gemini-4-neon-high', _appliedWireModel: 'gemini-4-neon-high',
        thought: 'high', preferredThought: 'high', _appliedThought: 'high',
        agent: fakeAgyAgent, lastCtxUsed: 60000, events: [{ t: 'user', text: 'hi' }], compactions: [],
      };
      const aRec = await rt.compactSessionNativeAsync(aSess, { source: 'manual', timeoutMs: 10000 });
      assert.equal(aRec.method, 'native');
      assert.equal(aRec.nativeHarness, 'agy');
      assert.equal(aRec.modelUsed, 'gemini-4-neon-high');
      assert.equal(aSess.sid, 'agy-sid-1', 'native compact keeps agy sid intact');
      assert.equal(aSess.model, 'gemini-4-neon-high', 'original agy model kept intact');
      const agySwitches = agyCalls.filter((c) => c.method === 'session/set_config_option' && c.params?.configId === 'model').map((c) => c.params.value);
      assert.deepEqual(agySwitches, [], 'agy native compact runs directly on current session model without switching');
      assert.equal(ledgerRecs.at(-1)?.model, 'gemini-4-neon-high', 'agy compaction usage recorded under active session model');

      // 4) Unbound session returns unsupported so caller falls back cleanly
      const unbound = await rt.compactSessionNativeAsync({ id: 'sess-unbound', sid: null, model: 'gemini-4-neon-high', events: [], compactions: [] });
      assert.equal(unbound?.unsupported, true);

      // 5) Antigravity parallel tool batch does NOT emit fake ultra-short TTFT for sibling tools
      {
        const agySessId = 'agy-parallel-ttft';
        const agyMockAgent = { harness: 'agy', lastUsedAt: Date.now(), updateSink: new Map(), caps: {} };
        const agySess = {
          id: agySessId, sid: 'sid-ttft-1', agent: agyMockAgent, _sessionHarness: 'agy',
          model: 'gemini-4-neon-high', busy: true, events: [], sse: new Set(), asks: new Map(),
          activeTools: new Set(), _stepBlockingTools: new Set(),
        };
        const evSvc = createAcpEvents(makeAcpEventsDeps({
          settings: { customProviders: [] },
          panelSessions: new Map([[agySessId, agySess]]),
          resolveModelMaxContext: () => 1048576,
        }));
        evSvc.resetTurnMetrics(agySess);
        agySess._acpStepStartPerf = performance.now() - 400;
        // Step 1: thought -> usage_update -> 3 sequential-fast sibling tools (T1, T2, T3)
        evSvc.handleUpdate(agyMockAgent, { params: { sessionId: 'sid-ttft-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } } });
        evSvc.handleUpdate(agyMockAgent, { params: { sessionId: 'sid-ttft-1', update: { sessionUpdate: 'usage_update', used: 50000, size: 1048576 } } });
        for (const tid of ['t1', 't2', 't3']) {
          evSvc.handleUpdate(agyMockAgent, { params: { sessionId: 'sid-ttft-1', update: { sessionUpdate: 'tool_call', toolCallId: tid, title: `Edit ${tid}`, kind: 'edit', status: 'in_progress' } } });
          evSvc.handleUpdate(agyMockAgent, { params: { sessionId: 'sid-ttft-1', update: { sessionUpdate: 'tool_call_update', toolCallId: tid, status: 'completed', rawOutput: 'ok' } } });
        }
        // Simulate 250ms wait before Step 2 (pure tool step signaled by usage_update without thought/chunk)
        agySess._acpStepStartPerf = performance.now() - 250;
        evSvc.handleUpdate(agyMockAgent, { params: { sessionId: 'sid-ttft-1', update: { sessionUpdate: 'usage_update', used: 52000, size: 1048576 } } });
        evSvc.handleUpdate(agyMockAgent, { params: { sessionId: 'sid-ttft-1', update: { sessionUpdate: 'tool_call', toolCallId: 't4', title: 'Run check', kind: 'execute', status: 'in_progress' } } });
        evSvc.handleUpdate(agyMockAgent, { params: { sessionId: 'sid-ttft-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't4', status: 'completed', rawOutput: 'ok' } } });

        const stepMetas = agySess.events.filter((e) => e.t === 'step_meta');
        assert.equal(stepMetas.length, 2, 'parallel sibling tools t2/t3 do not emit spurious step_meta; pure-tool step t4 with usage_update does');
        assert.ok(stepMetas[0].meta.ttftMs >= 300, `step 1 real TTFT preserved (${stepMetas[0].meta.ttftMs}ms)`);
        assert.ok(stepMetas[1].meta.ttftMs >= 200, `step 2 real TTFT preserved (${stepMetas[1].meta.ttftMs}ms)`);

        // Initial usage_update(used=0) on a restored session must NOT wipe existing lastCtxUsed
        agySess.lastCtxUsed = 387000;
        const beforeUsageCount = agySess.events.filter((e) => e.t === 'usage').length;
        evSvc.handleUpdate(agyMockAgent, { params: { sessionId: 'sid-ttft-1', update: { sessionUpdate: 'usage_update', used: 0, size: 1048576 } } });
        assert.equal(agySess.lastCtxUsed, 387000, 'initial used=0 usage_update does not reset lastCtxUsed to 0');
        assert.equal(agySess.events.filter((e) => e.t === 'usage').length, beforeUsageCount, 'initial used=0 event not appended');
      }

      // 6) Pre-turn native session/fork snapshot + lossless revert restoration
      {
        const forkCalls = [];
        const closedSids = [];
        const forkAgent = {
          harness: 'agy', cwd: tmpCmp, alive: true, updateSink: new Map(),
          caps: { models: [{ modelId: 'gemini-4-neon-high' }], modes: [], commands: [] },
          _activeModel: 'gemini-4-neon-high', _activeThought: 'high',
          conn: {
            agent: {
              request: async (method, params) => {
                if (method === 'session/fork') {
                  forkCalls.push(params);
                  return { sessionId: 'agy-fork-snap-1' };
                }
                if (method === 'session/close') {
                  closedSids.push(params.sessionId);
                  return {};
                }
                if (method === 'session/prompt') {
                  return { stopReason: 'end_turn', usage: { inputTokens: 390000, outputTokens: 100, totalTokens: 390100 } };
                }
                return {};
              },
              notify: () => {},
            },
          },
        };
        const snapSess = {
          id: 'sess-fork-revert', sid: 'agy-live-1', cwd: tmpCmp, title: '测试',
          model: 'gemini-4-neon-high', preferredModel: 'gemini-4-neon-high',
          _appliedModel: 'gemini-4-neon-high', _appliedWireModel: 'gemini-4-neon-high',
          thought: 'high', preferredThought: 'high', _appliedThought: 'high',
          agent: forkAgent, lastCtxUsed: 387000,
          userLog: ['第一轮'],
          events: [
            { t: 'user', msgId: 'u1', text: '第一轮', ts: 1000 },
            { t: 'usage', raw: { used: 387000, size: 1048576 } },
            { t: 'chunk', text: '第一轮回复' },
            { t: 'done', stopReason: 'end_turn', ts: 2000 },
          ],
          compactions: [], steps: [], activeTools: new Set(), _stepBlockingTools: new Set(),
          asks: new Map(), sse: new Set(), queue: [],
        };
        const snapRunner = createAcpTurnRunner(makeTurnRunnerDeps({
          DATA_DIR: tmpCmp, UPLOADS_DIR: tmpCmp, CFG: { promptTimeoutMs: 60000, streamIdleTimeoutMs: 0 },
          settings: { cwd: tmpCmp, crossSessionEnabled: false, autoSessionTitle: false },
          panelSessions: new Map([[snapSess.id, snapSess]]),
          buildDshTurnMeta: () => ({ turnDurationMs: 500 }),
          emitSession: (sess, ev) => { sess.events.push(ev); },
          isSessionTurnActive: (sess) => Boolean(sess.busy),
          resolveModelMaxContext: () => 1048576,
          coalesceHistoryTurns: () => [{ turnIndex: 0, user: '第一轮', assistant: '第一轮回复' }],
          createAgent: async () => forkAgent,
        }));
        await snapRunner.launchSessionTurn(snapSess, { id: 'u2', text: '第二轮待撤回', images: [], files: [], modelDirective: '' });
        assert.equal(forkCalls.length, 1, 'Turn 2 calls session/fork before prompt');
        assert.equal(forkCalls[0].sessionId, 'agy-live-1');
        assert.ok(closedSids.includes('agy-fork-snap-1'), 'standby fork handle closed immediately');
        const u2Ev = snapSess.events.find((e) => e.t === 'user' && e.msgId === 'u2');
        assert.equal(u2Ev?.revertSnapshot?.sid, 'agy-fork-snap-1');
        assert.equal(u2Ev?.revertSnapshot?.harness, 'agy');

        // Add a newer discarded turn snapshot to ensure reverting to u2 purges u3's discarded agy fork while preserving u2's restored fork
        snapSess.userLog.push('第三轮也被丢弃');
        snapSess.events.push({ t: 'user', msgId: 'u3', text: '第三轮也被丢弃', revertSnapshot: { sid: 'agy-fork-snap-discarded', harness: 'agy', ts: Date.now() } });
        const purgedAgySnaps = [];
        // Invoke real revert route handler and verify lossless snapshot restore
        const { createSessionActionRoutes } = await import('../../lib/routes-session-actions.mjs');
        const { handleSessionAction } = createSessionActionRoutes(makeSessionActionRoutesDeps({
          SESSIONS_DIR: tmpCmp, validCwd: () => true, settings: {},
          panelSessions: new Map([[snapSess.id, snapSess]]),
          isSessionTurnActive: () => false, createPanelSession: () => snapSess,
          purgeAgyConversation: (id) => { purgedAgySnaps.push(id); },
          isSessionTaskBusy: () => false, resolvePlanApprovalInSession: () => ({}),
        }));
        const { Readable } = await import('node:stream');
        const mockReq = Readable.from([Buffer.from(JSON.stringify({ msgId: 'u2', text: '第二轮待撤回' }), 'utf8')]);
        mockReq.method = 'POST';
        mockReq.headers = { 'content-type': 'application/json' };
        let respCode = 0; let respBody = '';
        const mockRes = {
          writableEnded: false, headersSent: false,
          writeHead: (c) => { respCode = c; mockRes.headersSent = true; },
          end: (b) => { respBody = String(b || ''); mockRes.writableEnded = true; },
          setHeader: () => {},
        };
        await handleSessionAction(mockReq, mockRes, new URL('http://localhost/api/session/sess-fork-revert/revert'), snapSess, 'revert');
        const parsedResp = JSON.parse(respBody);
        assert.equal(respCode, 200);
        assert.equal(parsedResp.losslessRevert, true, 'revert reports lossless snapshot restoration');
        assert.equal(snapSess.sid, 'agy-fork-snap-1', 'session sid restored to exact pre-turn fork snapshot');
        assert.equal(snapSess._needsContextReplay, false, 'no lossy text replay needed when snapshot restored');
        assert.equal(snapSess.lastCtxUsed, 387000, '387K context usage preserved on revert');
        assert.deepEqual(purgedAgySnaps, ['agy-fork-snap-discarded'], 'reverting purges discarded newer agy fork snapshots without purging the restored snapshot');
      }
    } finally {
      fs.rmSync(tmpCmp, { recursive: true, force: true });
    }
    // Antigravity 多步回合：最后一段正文也必须发 step_meta，尾栏 ttftMs 均值与实时 SSE 累加完全一致
    {
      const agyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-step-mean-e2e-'));
      const uploadsDir = path.join(agyRoot, 'uploads');
      fs.mkdirSync(uploadsDir, { recursive: true });
      const imgFile = path.join(uploadsDir, 'photo.png');
      fs.writeFileSync(imgFile, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
      try {
        const sseEvents = [];
        const s = {
          id: 'sess-agy-mean', sid: 'agy-mean-sid-1', cwd: agyRoot,
          model: 'gemini-4-neon', thought: 'high', mode: 'default', busy: false,
          userLog: [], events: [], compactions: [], steps: [], activeTools: new Set(),
          asks: new Map(), sse: new Set([(ev) => sseEvents.push(ev)]), subagents: new Map(),
          usageTotals: { inputTokens: 0, outputTokens: 0 }, lastCtxUsed: 0,
          _appliedModel: 'gemini-4-neon', _appliedThought: 'high', _metricSteps: [],
        };
        const evSvc = createAcpEvents(makeAcpEventsDeps({
          settings: { customProviders: [] },
          panelSessions: new Map([[s.id, s]]),
          ensureSessionLoaded: (x) => x,
          resolveModelMaxContext: () => 1048576,
          getSessionAwaitingKind: () => 'answer',
        }));
        const sendUpdate = (update) => evSvc.handleUpdate(agent, { params: { sessionId: s.sid, update } });
        const driveStep = (text, ttftMs, decodeMs, toolId) => {
          sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
          s._acpStepToolEmitPerf = 0;
          s._acpStepClockExact = true;
          s._acpStepStartPerf = s._acpStepFirstStreamPerf - ttftMs;
          s._acpStepLastStreamPerf = s._acpStepFirstStreamPerf + decodeMs;
          if (toolId) {
            sendUpdate({ sessionUpdate: 'tool_call', toolCallId: toolId, title: 'Read file', kind: 'read', status: 'in_progress' });
            sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: toolId, status: 'completed', rawOutput: 'ok' });
          }
        };
        let promptBlocks = null;
        const agent = {
          harness: 'agy', alive: true, cwd: agyRoot, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
          conn: {
            agent: {
              request: async (method, params) => {
                if (method !== 'session/prompt') return {};
                promptBlocks = params.prompt || params.blocks || [];
                driveStep('第一步回答', 1000, 1000, 't1');
                driveStep('第二步回答', 2000, 2000, 't2');
                driveStep('最终总结回答', 3000, 1500, null);
                s.asks.set('q-late-1', () => {});
                return { stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 900, totalTokens: 1400 } };
              },
            },
          },
        };
        s.agent = agent;
        const runner = createAcpTurnRunner(makeTurnRunnerDeps({
          DATA_DIR: agyRoot, UPLOADS_DIR: uploadsDir, CFG: { promptTimeoutMs: 10000, streamIdleTimeoutMs: 0 },
          settings: { cwd: agyRoot, crossSessionEnabled: false, autoSessionTitle: false },
          panelSessions: new Map([[s.id, s]]), ensureSessionLoaded: (x) => x,
          addMetricStep: evSvc.addMetricStep, buildDshStepMeta: evSvc.buildDshStepMeta,
          reportedGenerationTokens: evSvc.reportedGenerationTokens, buildDshTurnMeta: evSvc.buildDshTurnMeta,
          resetTurnMetrics: evSvc.resetTurnMetrics,
          emitTo: evSvc.emitTo, emitSession: evSvc.emitSession,
          isSessionTurnActive: (sess) => Boolean(sess.busy),
          recordTokenUsage: () => true,
          createAgent: async () => agent, getSessionAwaitingKind: () => 'answer',
        }));
        await runner.launchSessionTurn(s, { id: 'm-mean-1', text: '看图回答', images: [{ savedPath: imgFile, mimeType: 'image/png' }], files: [], modelDirective: '' });
        assert.ok((promptBlocks || []).some((b) => b.type === 'image' && b.data), 'image with savedPath inside UPLOADS_DIR hydrated and sent without isInsideRootPath ReferenceError');
        const stepMetas = sseEvents.filter((e) => e.t === 'step_meta');
        const ttfts = stepMetas.map((e) => e.meta.ttftMs);
        assert.equal(stepMetas.length, 3, `all 3 model steps emit step_meta over SSE including final text step (got ${JSON.stringify(ttfts)})`);
        assert.deepEqual(ttfts, [1000, 2000, 3000], 'step_meta TTFT values match exact simulated per-step TTFTs');
        const doneEv = sseEvents.filter((e) => e.t === 'done').pop();
        assert.ok(doneEv?.meta, 'done event carries turn meta');
        assert.equal(doneEv.meta.ttftSteps, 3, 'done.meta counts 3 steps');
        assert.equal(doneEv.meta.ttftMs, 2000, 'done.meta.ttftMs is mean of 1000/2000/3000 = 2000 (not first step 1000)');
        assert.equal(doneEv.meta.firstStepTtftMs, 1000, 'done.meta.firstStepTtftMs retains 1000ms first step value');
        const liveSum = stepMetas.reduce((sum, e) => sum + e.meta.ttftMs, 0);
        assert.equal(liveSum, doneEv.meta.ttftSumMs, 'live SSE accumulated ttftSumMs equals done.meta.ttftSumMs (no jump at completion)');
        assert.equal(Math.round(liveSum / stepMetas.length), doneEv.meta.ttftMs, 'live running average TTFT equals post-turn footer TTFT');
        assert.ok(sseEvents.some((e) => e.t === 'awaiting' && e.awaitingKind === 'answer'), 'turn cleanup with pending asks emits awaitingKind via getSessionAwaitingKind without ReferenceError');
      } finally {
        fs.rmSync(agyRoot, { recursive: true, force: true });
      }
    }

  }
  console.log('[smoke] turn kernel-handoff (busy prompt collision & kimi bg-wait) + native compact checks passed');

    {
      const nowMs = Date.now();
      const diskMap = new Map([
        ['resume-busy', { startedAt: nowMs - 10000, text: '忙态任务不该被覆盖' }],
        ['resume-expired', { startedAt: nowMs - (12 * 3600 + 100) * 1000, text: '超过十二小时的老任务' }],
        ['resume-within-window', { startedAt: nowMs - 2 * 3600 * 1000, text: '两小时前中断的任务也应自动续跑' }],
        ['resume-fresh', { startedAt: nowMs - 20000, text: '继续做右侧悬浮面板实测' }],
      ]);
      const notices = [];
      const mkSess = (id, extra = {}) => ({
        id, sid: 'kimi-' + id, archived: false, busy: false, queue: [], _eventsLoaded: false,
        _hasInterruptedTurn: true, _interruptedTurnConsumed: false, interruptedTurn: null,
        ...extra,
      });
      const sBusy = mkSess('resume-busy', { busy: true });
      const sOld = mkSess('resume-expired');
      const sMid = mkSess('resume-within-window', { _compactionInFlight: true, _queueAutoPaused: true });
      const sFresh = mkSess('resume-fresh', { _compactionInFlight: true, _queueAutoPaused: true });
      const pMap = new Map([[sBusy.id, sBusy], [sOld.id, sOld], [sMid.id, sMid], [sFresh.id, sFresh]]);

      const rRunner = createAcpTurnRunner(makeTurnRunnerDeps({
        DATA_DIR: tmp, UPLOADS_DIR: tmp, CFG: { promptTimeoutMs: 60000 },
        settings: { cwd: tmp, autoResumeOnRestart: true },
        panelSessions: pMap,
        ensureSessionLoaded: (s) => {
          if (!s._eventsLoaded && diskMap.has(s.id)) {
            s.interruptedTurn = diskMap.get(s.id);
            s._eventsLoaded = true;
          }
        },
        emitSession: (_s, ev) => { notices.push(ev); },
        publicQueue: (s) => s.queue || [],
        isSessionTurnActive: (s) => Boolean(s && s.busy),
      }));

      const resumedCount = rRunner.resumeInterruptedSessionsOnBoot();
      assert.equal(resumedCount, 2, 'fresh and within-12h non-busy interrupted sessions schedule auto-resume');
      await new Promise((r) => setTimeout(r, 600));

      assert.ok(sBusy.interruptedTurn && sBusy._interruptedTurnConsumed !== true, 'busy session keeps its interruptedTurn marker instead of wiping it before skip');
      assert.equal(sBusy.queue.length, 0, 'busy session does not enqueue duplicate auto-resume');
      assert.equal(sOld.interruptedTurn, null, 'expired (>12h) interrupted marker is consumed');
      assert.ok(notices.some((ev) => ev.t === 'notice' && String(ev.message || '').includes('已超过 12 小时')), 'expired interruption emits explanatory notice');
      assert.equal(sOld.queue.length, 0, 'expired interruption is not auto-resumed');
      assert.equal(sMid.interruptedTurn, null, '2h interrupted marker is consumed when scheduling resume');
      assert.equal(sMid.queue.length, 1, '2h interrupted resume prompt queued instead of expiring at old 1h cutoff');
      assert.equal(sFresh.interruptedTurn, null, 'fresh interrupted marker consumed when scheduling resume');
      assert.equal(sFresh.queue.length, 1, 'fresh interrupted resume prompt queued via launchSessionTurn');
      assert.equal(sFresh.queue[0]?._isAutoResume, true, 'queued resume item carries _isAutoResume flag');
      assert.ok(String(sFresh.queue[0]?.text || '').includes('继续做右侧悬浮面板实测'), 'resume prompt includes original task summary snippet');

      sMid._compactionInFlight = false;
      sFresh._compactionInFlight = false;
    }
  });
}

export async function runTurnKernelHandoffAndResumeSuite() {
  await runTurnKernelHandoffChecks();
  await runNativeCompactAndInterruptedResumeChecks();
}

export async function runProgressReportNudgeChecks() {
  assert.equal(REPORT_NUDGE_INTERVAL_MS, 3 * 60 * 1000, 'progress report nudge runs on a fixed 3-minute interval');
  assert.ok(
    PROGRESS_REPORT_NUDGE_TEXT.includes('notify_user')
      && PROGRESS_REPORT_NUDGE_TEXT.startsWith('<system-reminder>')
      && PROGRESS_REPORT_NUDGE_TEXT.endsWith('</system-reminder>'),
    'nudge prompt instructs notify_user inside system-reminder',
  );

  const reqCalls = [];
  const emitted = [];
  let awaitingKind = null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimos-report-nudge-'));
  try {
    const runner = createAcpTurnRunner(makeTurnRunnerDeps({
      DATA_DIR: tmp, UPLOADS_DIR: path.join(tmp, 'uploads'), CFG: {},
      settings: { autoSessionTitle: false },
      emitTo: (_s, ev) => { emitted.push(ev); }, emitSession: (_s, ev) => { emitted.push(ev); },
      isSessionTurnActive: () => true, getSessionAwaitingKind: () => awaitingKind,
    }));
    const s = {
      id: 'sess-nudge-test',
      title: '汇报测试',
      busy: true,
      sid: 'acp-sid-nudge',
      queue: [],
      userLog: [],
      _turnCancelMode: null,
      agent: {
        harness: 'kimi',
        alive: true,
        steeringSupported: true,
        conn: {
          agent: {
            request: async (method, params) => {
              reqCalls.push({ method, params });
              return { outcome: 'injected' };
            },
          },
        },
      },
    };
    const res = await runner.sendProgressReportNudge(s);
    assert.equal(res.sent, true, 'sendProgressReportNudge injects via native steering on steerable session');
    assert.equal(reqCalls.length, 1, 'exactly one steering RPC issued for nudge');
    assert.equal(reqCalls[0].method, '_session/steering', 'nudge uses _session/steering RPC');
    assert.equal(reqCalls[0].params.sessionId, 'acp-sid-nudge', 'nudge targets current session sid');
    assert.equal(reqCalls[0].params.prompt[0].text, PROGRESS_REPORT_NUDGE_TEXT, 'nudge RPC payload uses fixed reminder text');
    assert.equal(emitted.filter((e) => e?.t === 'user').length, 0, 'nudge never emits fake user bubble event');
    assert.equal(s.userLog.length, 0, 'nudge never writes into session userLog history');

    reqCalls.length = 0;
    const nonSteer = { ...s, agent: { ...s.agent, steeringSupported: false } };
    const res2 = await runner.sendProgressReportNudge(nonSteer);
    assert.equal(res2.sent, false, 'non-steerable session skips mid-turn injection rather than aborting turn');
    assert.equal(reqCalls.length, 0, 'non-steerable skip issues zero RPCs');

    reqCalls.length = 0;
    const compacting = { ...s, _nativeCompacting: true };
    const res3 = await runner.sendProgressReportNudge(compacting);
    assert.equal(res3.sent, false, 'compacting session skips nudge injection');
    assert.equal(reqCalls.length, 0, 'compacting skip issues zero RPCs');

    reqCalls.length = 0;
    awaitingKind = 'ask';
    const res4 = await runner.sendProgressReportNudge(s);
    assert.equal(res4.sent, false, 'session awaiting user card skips nudge injection');
    assert.equal(reqCalls.length, 0, 'awaiting-user skip issues zero RPCs');

    // Antigravity PostInvocation 3-minute hook & read_before_reply Stop hook checks
    const { createInternalRoutes } = await import('../../lib/routes-internal.mjs');
    const { handleProgressNudge, handleReplySkillStop } = await import('../../tools/agy-skill-hooks.mjs');
    const skillPath = path.join(tmp, 'skills', 'plain-language-reply', 'SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, '---\nname: plain-language-reply\nread_before_reply: true\n---\n先说结论，再讲人话。\n', 'utf8');

    let mockAwaiting = null;
    const agySess = {
      id: 'p-agy-hook',
      sid: 'sid-agy-hook',
      cwd: tmp,
      busy: true,
      isSubagent: false,
      agent: { harness: 'agy', alive: true, steeringSupported: false },
      _turnReportClockAt: Date.now() - REPORT_NUDGE_INTERVAL_MS - 1000,
      events: [
        { t: 'user', ts: 1000, text: '修个 bug' },
        { t: 'tool', ts: 1100, toolName: 'read_file', title: 'Read foo.js' },
        { t: 'tool', ts: 1200, toolName: 'edit_file', title: 'Edit foo.js' },
      ],
    };
    const { handleInternalRoute } = createInternalRoutes({
      validCwd: () => true,
      log: () => {},
      settings: { cwd: tmp },
      emitSession: () => {},
      resolveInternalSession: () => agySess,
      getSessionAwaitingKind: () => mockAwaiting,
      scanSkills: () => [{ name: 'plain-language-reply', path: skillPath, enabled: true, readBeforeReply: true }],
    });
    const { Readable } = await import('node:stream');
    const callInternal = async (apiPath, body = {}) => {
      let out = null;
      const raw = Buffer.from(JSON.stringify(body), 'utf8');
      const req = Readable.from([raw]);
      req.method = 'POST';
      req.url = apiPath;
      req.headers = { 'content-type': 'application/json', 'content-length': String(raw.length) };
      const res = {
        writableEnded: false,
        destroyed: false,
        headersSent: false,
        writeHead() { this.headersSent = true; },
        end(chunk) { this.writableEnded = true; out = JSON.parse(String(chunk || '{}')); },
      };
      const u = new URL(apiPath, 'http://127.0.0.1');
      await handleInternalRoute(req, res, u, u.pathname);
      return out;
    };

    // (a) Antigravity 3-min PostInvocation nudge fires once at >=3m, resets clock, skips steering-capable kernels
    const n1 = await callInternal('/_internal/nudge-check', { session: 'p-agy-hook' });
    assert.equal(n1.nudge, true, 'non-steerable agy session triggers 3-min hook nudge');
    assert.equal(n1.text, PROGRESS_REPORT_NUDGE_TEXT);
    const n2 = await callInternal('/_internal/nudge-check', { session: 'p-agy-hook' });
    assert.equal(n2.nudge, false, 'clock resets immediately after hook nudge fires');
    agySess._turnReportClockAt = Date.now() - REPORT_NUDGE_INTERVAL_MS - 1000;
    await callInternal('/_internal/notify', { session: 'p-agy-hook', title: '阶段完成', message: '已改完' });
    const n3 = await callInternal('/_internal/nudge-check', { session: 'p-agy-hook' });
    assert.equal(n3.nudge, false, 'explicit notify_user resets 3-min countdown');
    agySess._turnReportClockAt = Date.now() - REPORT_NUDGE_INTERVAL_MS - 1000;
    agySess.agent.steeringSupported = true;
    const n4 = await callInternal('/_internal/nudge-check', { session: 'p-agy-hook' });
    assert.equal(n4.nudge, false, 'steering-capable session skips hook nudge to avoid duplicate reminders');
    agySess.agent.steeringSupported = false;

    const hookNudgeOut = await handleProgressNudge({ conversationId: 'p-agy-hook' }, tmp, {
      postCheck: async () => ({ ok: true, nudge: true, text: PROGRESS_REPORT_NUDGE_TEXT }),
    });
    assert.equal(hookNudgeOut?.injectSteps?.[0]?.systemMessage?.systemMessage, PROGRESS_REPORT_NUDGE_TEXT, 'progress-nudge hook formats injectSteps payload');

    // (b) read_before_reply Stop hook blocks once when multi-step turn forgot to read skill, skips if already read or already nudged
    const rs1 = await callInternal('/_internal/reply-skill-check', { session: 'p-agy-hook', cwd: tmp });
    assert.equal(rs1.block, true, 'Stop check catches missed read_before_reply skill on multi-step turn');
    assert.ok(rs1.reason.includes('先说结论，再讲人话'), 'Stop check embeds skill content for direct rewrite');
    const rs2 = await callInternal('/_internal/reply-skill-check', { session: 'p-agy-hook', cwd: tmp });
    assert.equal(rs2.block, false, 'Stop check triggers at most once per turn to prevent loop');
    agySess.events.push({ t: 'user', ts: 2000, text: '第二轮' });
    agySess.events.push({ t: 'tool', ts: 2100, toolName: 'read_file', title: 'Read foo.js' });
    agySess.events.push({ t: 'tool', ts: 2150, toolName: 'edit_file', title: 'Edit foo.js' });
    agySess.events.push({ t: 'tool', ts: 2200, toolName: 'read_file', rawInput: { Path: skillPath } });
    const rs3 = await callInternal('/_internal/reply-skill-check', { session: 'p-agy-hook', cwd: tmp });
    assert.equal(rs3.block, false, 'Stop check detects ev.rawInput skill read and passes cleanly');

    const hookStopOut = await handleReplySkillStop({ conversationId: 'p-agy-hook' }, tmp, {
      postCheck: async () => ({ ok: true, block: true, reason: '请按规范润色' }),
    });
    assert.equal(hookStopOut.decision, 'block', 'reply-skill hook sets decision=block for Antigravity Stop hook');
    assert.equal(hookStopOut.reason, '请按规范润色', 'reply-skill hook exposes reason for Antigravity Stop hook');
    assert.equal(hookStopOut.stopBlockReason, '请按规范润色', 'reply-skill hook exposes stopBlockReason for Kimi');
    assert.equal(hookStopOut?.injectSteps?.[0]?.systemMessage?.systemMessage, '请按规范润色', 'reply-skill hook exposes injectSteps for Antigravity');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  console.log('[smoke] progress report nudge watchdog checks passed');
}

export function runWindowsSpawnCommandChecks() {
  const passThrough = resolveSpawnCommand(process.execPath, ['--version']);
  assert.equal(passThrough.windowsVerbatimArguments, false, 'non-cmd executable passes through untouched');
  assert.equal(passThrough.command, process.execPath);
  if (process.platform !== 'win32') {
    console.log('[smoke] windows resolveSpawnCommand checks skipped (non-win32)');
    return;
  }
  const spec = resolveSpawnCommand('npx', ['--version'], { matchBareTools: true });
  assert.equal(spec.windowsVerbatimArguments, true, 'bare npx uses verbatim cmd args');
  const cmdLine = spec.args[3] || '';
  assert.ok(cmdLine.startsWith('call '), `cmd /c command starts with call: ${cmdLine}`);
  assert.ok(!cmdLine.startsWith('""'), 'no double outer-quote wrapper that breaks %~dp0');
  assert.ok(/\.cmd/i.test(cmdLine), `bare npx resolved to concrete .cmd script: ${cmdLine}`);
  // 真实执行一次 npx --version（纯本地读取版本，无网络请求），回归 Windows cmd 引号嵌套导致 npx-cli.js 找不到的问题
  const r = spawnSync(spec.command, spec.args, {
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(r.status, 0, `npx --version exits 0 (stderr=${String(r.stderr || '').slice(0, 240)})`);
  assert.ok(/^\d+\.\d+\.\d+/m.test(String(r.stdout || '').trim()), `npx --version prints semver (got ${JSON.stringify(r.stdout)})`);
  assert.ok(!/Cannot find module.*npm-prefix\.js/.test(String(r.stderr || '')), 'npx must not resolve npm-prefix.js under project cwd');
  console.log('[smoke] windows resolveSpawnCommand npx checks passed');
}

export async function runNativeSteerSessionCheck() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimos-native-steer-'));
  try {
    let steeringOutcome = { outcome: 'injected' };
    let reqCalls = [];
    let notifies = [];
    const emitted = [];

    const makeSession = (steeringSupported) => ({
      id: 'sess-native-steer',
      title: '测试会话',
      model: 'custom:p1:k2',
      busy: true,
      sid: 'kimi-sid-1',
      events: [],
      sse: new Set(),
      queue: [],
      userLog: [],
      asks: new Map(),
      _turnCancelMode: null,
      agent: {
        harness: 'kimi',
        alive: true,
        steeringSupported,
        perm: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              reqCalls.push({ method, params });
              if (method === '_session/steering') return steeringOutcome;
              return {};
            },
            notify: async (method, params) => { notifies.push({ method, params }); },
          },
        },
      },
    });

    const runner = createAcpTurnRunner(makeTurnRunnerDeps({
      DATA_DIR: tmp, UPLOADS_DIR: path.join(tmp, 'uploads'), CFG: {},
      settings: { autoSessionTitle: false },
      emitTo: (_s, ev) => { emitted.push(ev); },
      emitSession: (s, ev) => { emitted.push(ev); s.events.push(ev); },
      publicQueue: (s) => (s.queue || []).map((x) => ({ id: x.id, text: x.text })),
      isSessionTurnActive: () => true,
    }));

    reqCalls = []; notifies = []; emitted.length = 0;
    const s1 = makeSession(true);
    const r1 = await runner.steerSessionTurn(s1, { id: 'm-steer-1', text: '补充指令A', images: [], files: [] });
    assert.equal(r1.native, true, 'native steer returns native: true when Kimi returns injected');
    assert.equal(reqCalls.length, 1, 'only _session/steering RPC sent');
    assert.equal(reqCalls[0].method, '_session/steering');
    assert.equal(reqCalls[0].params.sessionId, 'kimi-sid-1');
    assert.match(reqCalls[0].params.prompt[0].text, /补充指令A/);
    assert.equal(notifies.filter((n) => n.method === 'session/cancel').length, 0, 'native steer must not send session/cancel');
    assert.equal(s1._turnCancelMode, null, 'native steer leaves _turnCancelMode untouched so turn keeps running');
    assert.equal(s1.queue.length, 0, 'native steer does not enqueue item');
    const userEv = s1.events.find((e) => e.t === 'user');
    assert.ok(userEv, 'native steer emits user bubble event');
    assert.equal(userEv.text, '补充指令A');
    assert.equal(userEv.nativeSteer, true);

    reqCalls = []; notifies = []; emitted.length = 0;
    steeringOutcome = { outcome: 'promptRequired', reason: 'noRunningTurn' };
    const s2 = makeSession(true);
    const r2 = await runner.steerSessionTurn(s2, { id: 'm-steer-2', text: '补充指令B', images: [], files: [] });
    assert.equal(r2.native, false);
    assert.equal(r2.fallbackAbort, true, 'falls back to abort when turn still busy and native steer misses');
    assert.equal(s2._turnCancelMode, 'steer');
    assert.equal(s2.queue[0]?.text, '补充指令B');
    assert.equal(notifies.filter((n) => n.method === 'session/cancel').length, 1, 'fallback sends session/cancel');

    reqCalls = []; notifies = []; emitted.length = 0;
    const s3 = makeSession(false);
    const r3 = await runner.steerSessionTurn(s3, { id: 'm-steer-3', text: '补充指令C', images: [], files: [] });
    assert.equal(r3.native, false);
    assert.equal(reqCalls.filter((c) => c.method === '_session/steering').length, 0, 'unsupported agent skips native RPC');
    assert.equal(s3._turnCancelMode, 'steer');
    assert.equal(s3.queue[0]?.text, '补充指令C');

    // Antigravity dynamic steering probe: when agy advertises steeringSupported=true it uses native _session/steering;
    // when steeringSupported=false it falls back cleanly without sending _session/steering
    reqCalls = []; notifies = []; emitted.length = 0;
    steeringOutcome = { outcome: 'injected' };
    const sAgyNative = { ...makeSession(true), model: 'gemini-3-pro', sid: 'agy-sid-1', agent: { ...makeSession(true).agent, harness: 'agy' } };
    const rAgyOn = await runner.steerSessionTurn(sAgyNative, { id: 'm-steer-agy-1', text: '反重力动态插话', images: [], files: [] });
    assert.equal(rAgyOn.native, true, 'agy dynamically routes native _session/steering when initialize advertises support');
    assert.equal(reqCalls.filter((c) => c.method === '_session/steering').length, 1);

    reqCalls = []; notifies = []; emitted.length = 0;
    const sAgyOff = { ...makeSession(false), model: 'gemini-3-pro', sid: 'agy-sid-2', agent: { ...makeSession(false).agent, harness: 'agy' } };
    const rAgyOff = await runner.steerSessionTurn(sAgyOff, { id: 'm-steer-agy-2', text: '反重力回退插话', images: [], files: [] });
    assert.equal(rAgyOff.native, false);
    assert.equal(sAgyOff._turnCancelMode, 'steer', 'agy without steeringSupported cleanly falls back to abort+requeue');
    assert.equal(sAgyOff.queue[0]?.text, '反重力回退插话', 'agy fallback enqueues steer message for immediate replay');
    assert.equal(reqCalls.filter((c) => c.method === '_session/steering').length, 0);

    // Kernel-owned turn while gateway s.busy is false: must still use native _session/steering without abort
    reqCalls = []; notifies = []; emitted.length = 0;
    steeringOutcome = { outcome: 'injected' };
    const sKernelBusy = { ...makeSession(true), busy: false, _unsolicitedBusy: true };
    const rKernelBusy = await runner.steerSessionTurn(sKernelBusy, { id: 'm-steer-kb', text: '内核自跑回合中插入', images: [], files: [] });
    assert.equal(rKernelBusy.native, true, 'native steer works even when local s.busy flag is false');
    assert.equal(reqCalls.filter((c) => c.method === '_session/steering').length, 1, 'sends _session/steering without relying on s.busy');
    assert.equal(notifies.filter((n) => n.method === 'session/cancel').length, 0, 'kernel-busy native steer sends no session/cancel');
    assert.equal(sKernelBusy._turnCancelMode, null, 'kernel-busy native steer leaves active turn running');
    assert.equal(sKernelBusy.queue.length, 0, 'kernel-busy native steer never queues fallback item');

    console.log('[smoke] native steering & fallback checks passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export async function runLongTaskResilienceChecks() {
  // 1. isTransientPromptError classifies TLS/ECONNRESET/502-504 as transient while rejecting auth/quota 4xx
  {
    const rt = createAcpRuntime({
      panelSessions: new Map(),
      settings: { cwd: process.cwd(), customProviders: [] },
      parseCustomModel: () => null,
      listCustomModels: () => [],
      resolveModelMaxContext: () => 200000,
      scheduleSaveSessions: () => {},
      emitTo: () => {},
      emitSession: () => {},
      log: () => {},
      buildMcpServers: () => [],
      buildUserNotes: () => '',
      notifySessionsListChanged: () => {},
    });
    assert.equal(rt.isTransientPromptError(new Error('RequestError: Internal error: Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET)')), true);
    assert.equal(rt.isTransientPromptError(new Error('RequestError: Internal error: OAuth refresh failed for google-ai-ultra: fetch failed')), true);
    assert.equal(rt.isTransientPromptError(new Error('HTTP 503 Service Unavailable')), true);
    assert.equal(rt.isTransientPromptError(new Error('RequestError: Authentication required: The API Key appears to be invalid')), false);
    assert.equal(rt.isTransientPromptError(new Error('供应商 HTTP 429: {"error":{"type":"exceeded_current_quota_error"}}')), false);
    assert.equal(rt.isTransientPromptError(new Error('供应商 HTTP 403: permission_denied')), false);
    rt.shutdownAllAgents?.();
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimos-resilience-'));
  try {
    const makeRunner = (agent, harness, { streamIdleTimeoutMs = 0, isTransient = () => false, onBind = null } = {}) => {
      const emitted = [];
      const s = {
        id: `sess-${Math.random().toString(36).slice(2, 8)}`,
        sid: 'sid-live-1',
        cwd: tmp,
        model: 'custom:p1:MiniMax-M4',
        thought: 'high',
        mode: 'auto',
        busy: false,
        userLog: [],
        events: [],
        compactions: [],
        steps: [],
        activeTools: new Set(),
        asks: new Map(),
        sse: new Set(),
        subagents: new Map(),
        usageTotals: { inputTokens: 0, outputTokens: 0 },
        lastCtxUsed: 50000,
        _appliedModel: 'custom:p1:MiniMax-M4',
        _appliedWireModel: toKimiModelAlias('custom:p1:MiniMax-M4'),
        _appliedThought: 'high',
        _metricSteps: [],
        agent,
      };
      const runner = createAcpTurnRunner(makeTurnRunnerDeps({
        DATA_DIR: tmp, UPLOADS_DIR: tmp, CFG: { promptTimeoutMs: 15000, streamIdleTimeoutMs },
        settings: { cwd: tmp, crossSessionEnabled: false, autoSessionTitle: false },
        panelSessions: new Map([[s.id, s]]),
        addMetricStep: (sess, r) => { (sess._metricSteps ||= []).push(r); },
        reportedGenerationTokens: (u) => Number(u?.outputTokens || 0),
        buildDshTurnMeta: () => ({ ttftMs: 100, tps: 50 }),
        resetTurnMetrics: (sess) => { sess._metricSteps = []; sess._turnTextBuf = ''; sess.turnToolCount = 0; },
        emitTo: (_sess, ev) => emitted.push(ev), emitSession: (_sess, ev) => emitted.push(ev),
        isSessionTurnActive: (sess) => Boolean(sess.busy),
        resolveModelMaxContext: () => 700000,
        parseCustomModel: () => ({ provider: { id: 'p1' }, model: 'MiniMax-M4' }),
        isTransientPromptError: isTransient, createAgent: async () => agent,
        resolveSessionHarness: () => harness,
        bindAcpSession: async (sess) => { sess.agent = agent; sess.sid = 'sid-rebound'; if (onBind) onBind(sess); },
      }));
      return { s, emitted, runner };
    };

    // 2. Auto-continue on stopReason='max_tokens' seamlessly on the same sid, then finish cleanly
    {
      const calls = [];
      const agent = {
        harness: 'kimi', alive: true, cwd: tmp, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              if (method !== 'session/prompt') return {};
              calls.push(params);
              if (calls.length === 1) return { stopReason: 'max_tokens', usage: { inputTokens: 1000, outputTokens: 16384 } };
              return { stopReason: 'end_turn', usage: { inputTokens: 2000, outputTokens: 500 } };
            },
          },
        },
      };
      const { s, emitted, runner } = makeRunner(agent, 'kimi');
      await runner.launchSessionTurn(s, { id: 'm-maxtok', text: '写一张海报', images: [], files: [], modelDirective: '' });
      assert.equal(calls.length, 2, 'max_tokens triggers automatic same-sid continuation');
      assert.equal(calls[0].sessionId, calls[1].sessionId, 'continuation keeps the same live sid');
      assert.match(calls[1].prompt[0].text, /max_tokens/, 'continuation prompt instructs model to resume from truncation');
      const doneEv = emitted.find((e) => e.t === 'done');
      assert.equal(doneEv?.stopReason, 'end_turn', 'turn completes cleanly after continuation');
      assert.equal(doneEv?.usage?.outputTokens, 16884, 'usage accumulated across max_tokens continuation');
    }

    // 3. Exhausting consecutive max_tokens continuations emits clear warn notice instead of silent drop
    {
      let calls = 0;
      const agent = {
        harness: 'kimi', alive: true, cwd: tmp, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
        conn: {
          agent: {
            request: async (method) => {
              if (method !== 'session/prompt') return {};
              calls += 1;
              return { stopReason: 'max_tokens', usage: { inputTokens: 500, outputTokens: 16384 } };
            },
          },
        },
      };
      const { s, emitted, runner } = makeRunner(agent, 'kimi');
      await runner.launchSessionTurn(s, { id: 'm-maxtok-cap', text: '超长输出', images: [], files: [], modelDirective: '' });
      assert.equal(calls, 4, 'initial call + 3 consecutive max_tokens continuations stop safely');
      const doneEv = emitted.find((e) => e.t === 'done');
      assert.equal(doneEv?.stopReason, 'max_tokens');
      assert.ok(emitted.some((e) => e.t === 'notice' && e.kind === 'warn' && /max_tokens/.test(e.message)), 'emits visible warn notice when max_tokens cap exhausted');
    }

    // 5. Mid-turn transient ECONNRESET/TLS error AFTER tools ran recovers seamlessly on same sid without duplicating original prompt
    {
      const calls = [];
      let sessRef = null;
      const agent = {
        harness: 'kimi', alive: true, cwd: tmp, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              if (method !== 'session/prompt') return {};
              calls.push(params);
              if (calls.length === 1) {
                // Simulate mid-turn progress (tools already ran before TLS socket dropped)
                sessRef.turnToolCount = 4;
                sessRef._turnTextBuf = '已读取文件并开始修改...';
                throw new Error('RequestError: Internal error: Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET)');
              }
              return { stopReason: 'end_turn', usage: { inputTokens: 3000, outputTokens: 400 } };
            },
          },
        },
      };
      const { s, emitted, runner } = makeRunner(agent, 'kimi', {
        isTransient: (e) => /ECONNRESET|Connection error|network socket disconnected/i.test(String(e?.message || '')),
      });
      sessRef = s;
      await runner.launchSessionTurn(s, { id: 'm-net-mid', text: '重构模块', images: [], files: [], modelDirective: '' });
      assert.equal(calls.length, 2, 'mid-turn ECONNRESET automatically recovers instead of aborting long task');
      assert.equal(calls[0].sessionId, calls[1].sessionId, 'first transient network recovery reuses live sid');
      assert.match(calls[1].prompt[0].text, /临时网络波动|切勿重复/, 'mid-turn recovery sends continuation prompt rather than duplicating original prompt');
      assert.equal(emitted.some((e) => e.t === 'error'), false, 'recovered network blip does not emit red error');
      assert.equal(emitted.find((e) => e.t === 'done')?.stopReason, 'end_turn');
    }

    // 6. ACP fs/read_text_file maps ENOENT to JSON-RPC -32002 (Resource not found) so Kimi Code plan_mode handles missing plan files cleanly
    {
      const missingPath = path.join(tmp, 'plans', 'not-created-yet.md');
      let caught = null;
      try {
        await readAcpTextFile({ path: missingPath });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, 'missing file rejects');
      assert.equal(caught?.code, -32002, 'ENOENT maps to ACP RESOURCE_NOT_FOUND (-32002) instead of generic -32603 Internal error');

      const samplePath = path.join(tmp, 'sample.txt');
      fs.writeFileSync(samplePath, 'line1\nline2\nline3\n', 'utf8');
      assert.deepEqual(await readAcpTextFile({ path: samplePath }), { content: 'line1\nline2\nline3\n' }, 'whole read returns file content');
      assert.deepEqual(await readAcpTextFile({ path: samplePath, line: 2, limit: 1 }), { content: 'line2' }, 'sliced read returns requested lines');
    }

    // 7. Ideas batch insert plan places each idea's images at the end of its own snippet instead of piling them at the tail
    {
      const { buildIdeaBatchInsertPlan, serializeIdeaBatchInsertPlan } = await import('../../web/src/islands/ideas-helpers.js');
      const entries = [
        { snippet: '第一条问题', images: [{ ordinal: 1, label: '图片 1' }] },
        { snippet: '第二条问题', images: [{ ordinal: 2, label: '图片 2' }, { ordinal: 3, label: '图片 3' }] },
        { snippet: '第三条纯文字', images: [] },
        { snippet: '', images: [{ ordinal: 4, label: '图片 4' }] },
        { snippet: '第五条收尾', images: [{ ordinal: 5, label: '图片 5' }] },
      ];
      const plan = buildIdeaBatchInsertPlan(entries, { includeImageMentions: true, trailingSpaceAfterLastPill: true });
      assert.equal(
        serializeIdeaBatchInsertPlan(plan),
        '第一条问题 @图片 1\n\n第二条问题 @图片 2 @图片 3\n\n第三条纯文字\n\n@图片 4\n\n第五条收尾 @图片 5 ',
        'each idea keeps its own image mentions at its own tail in batch order',
      );
      const launchPlan = buildIdeaBatchInsertPlan(entries, { includeImageMentions: true, trailingSpaceAfterLastPill: false });
      assert.equal(
        serializeIdeaBatchInsertPlan(launchPlan),
        '第一条问题 @图片 1\n\n第二条问题 @图片 2 @图片 3\n\n第三条纯文字\n\n@图片 4\n\n第五条收尾 @图片 5',
        'launch plan omits trailing space after final pill',
      );
      const noMentionPlan = buildIdeaBatchInsertPlan(entries, { includeImageMentions: false, trailingSpaceAfterLastPill: true });
      assert.equal(
        serializeIdeaBatchInsertPlan(noMentionPlan),
        '第一条问题\n\n第二条问题\n\n第三条纯文字\n\n第五条收尾',
        'disabling auto-mention skips image-only entries cleanly without blank gaps',
      );
    }

    // 8. Permission & execution-mode alignment checks:
    //    (a) Kimi auto -> accept-edits does not bounce back to default on in-flight current_mode_update('default')
    //    (b) Goal mode holds auto-continue when an unanswered ask or pending plan_approval card is active
    //    (c) Queued item with goalConfig activates session goal when launched
    {
      const { createSessionActionRoutes } = await import('../../lib/routes-session-actions.mjs');
      const { hasPendingInteractiveCard, normalizeGoalConfig } = await import('../../lib/acp-turn-helpers.mjs');
      const { Readable } = await import('node:stream');

      // (a) Kimi mode transition: auto -> accept-edits maps to wire yolo and stays accept-edits on in-flight current_mode_update('yolo')
      const kimiEmitted = [];
      const kimiWireModes = [];
      let kimiEvSvc = null;
      const kimiSess = {
        id: 'sess-kimi-mode-race',
        sid: 'sid-kimi-race-1',
        cwd: tmp,
        mode: 'auto',
        events: [],
        userLog: [],
        sse: new Set([(ev) => kimiEmitted.push(ev)]),
        subagents: new Map(),
        asks: new Map(),
      };
      const kimiAgent = {
        harness: 'kimi',
        alive: true,
        cwd: tmp,
        caps: { modes: [{ id: 'default' }, { id: 'auto' }, { id: 'yolo' }, { id: 'plan' }], models: [] },
        updateSink: new Map(),
        perm: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              if (method === 'session/set_mode') {
                kimiWireModes.push(params.modeId);
                kimiEvSvc.handleUpdate(kimiAgent, {
                  params: { sessionId: params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: params.modeId } },
                });
              }
              return {};
            },
          },
        },
      };
      kimiSess.agent = kimiAgent;
      const kimiPanelMap = new Map([[kimiSess.id, kimiSess]]);
      kimiEvSvc = createAcpEvents(makeAcpEventsDeps({
        panelSessions: kimiPanelMap,
        ensureSessionLoaded: (x) => x,
      }));
      const { handleSessionAction } = createSessionActionRoutes(makeSessionActionRoutesDeps({
        SESSIONS_DIR: tmp, validCwd: () => true, settings: { defaultPermissionMode: 'auto' },
        panelSessions: kimiPanelMap,
        emitTo: (_s, ev) => kimiEmitted.push(ev), emitSession: (_s, ev) => kimiEmitted.push(ev),
        isSessionTurnActive: () => false, createPanelSession: () => kimiSess,
        isSessionTaskBusy: () => false, resolvePlanApprovalInSession: () => ({ ok: true }),
      }));
      const req = Readable.from([Buffer.from(JSON.stringify({ modeId: 'accept-edits' }), 'utf8')]);
      req.method = 'POST';
      req.headers = { 'content-type': 'application/json' };
      let code = 0; let bodyText = '';
      const res = {
        writableEnded: false, headersSent: false,
        writeHead: (c) => { code = c; res.headersSent = true; },
        end: (b) => { bodyText = String(b || ''); res.writableEnded = true; },
        setHeader: () => {},
      };
      await handleSessionAction(req, res, new URL('http://localhost/api/session/sess-kimi-mode-race/mode'), kimiSess, 'mode');
      assert.equal(code, 200);
      assert.deepEqual(kimiWireModes, ['yolo'], 'Kimi accept-edits sends wire mode yolo');
      assert.equal(JSON.parse(bodyText).mode, 'accept-edits', 'Kimi auto -> accept-edits stays accept-edits');
      assert.equal(kimiSess.mode, 'accept-edits', 'session.mode persists accept-edits after in-flight current_mode_update(yolo)');
      assert.equal(kimiEmitted.filter((e) => e.t === 'mode').every((e) => e.modeId === 'accept-edits'), true, 'never bounces mode SSE event back to default');

      // (b) Goal mode waits for pending ask / plan_approval cards instead of stomping them
      assert.equal(hasPendingInteractiveCard({ events: [{ t: 'user', text: 'go' }, { t: 'ask', askId: 'a1', chosenAnswer: null }] }), true);
      assert.equal(hasPendingInteractiveCard({ events: [{ t: 'user', text: 'go' }, { t: 'ask', askId: 'a1', chosenAnswer: 'yes' }] }), false);
      assert.equal(hasPendingInteractiveCard({ events: [{ t: 'user', text: 'go' }, { t: 'plan_approval', approvalId: 'p1', status: 'pending' }] }), true);
      assert.equal(hasPendingInteractiveCard({ events: [{ t: 'user', text: 'go' }, { t: 'plan_approval', approvalId: 'p1', status: 'approved' }] }), false);
      assert.deepEqual(normalizeGoalConfig({ enabled: true, objective: '目标', criteria: '通过单测', maxTurns: 15 }), {
        enabled: true, objective: '目标', criteria: '通过单测', maxTurns: 15, maxTokens: 10000000,
      });

      const goalCalls = [];
      const goalAgent = {
        harness: 'kimi', alive: true, cwd: tmp, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              if (method !== 'session/prompt') return {};
              goalCalls.push(params);
              // Simulate an async ask card still waiting for user answer at end of turn
              goalSessRef.events.push({ t: 'ask', askId: 'ask-hold-1', question: '确认继续？', chosenAnswer: null });
              return { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 80 } };
            },
          },
        },
      };
      let goalSessRef = null;
      const { s: gSess, runner: gRunner } = makeRunner(goalAgent, 'kimi');
      goalSessRef = gSess;
      await gRunner.launchSessionTurn(gSess, {
        id: 'm-goal-hold',
        text: '持续推进直到完成',
        images: [],
        files: [],
        modelDirective: '',
        goalConfig: { enabled: true, objective: '持续推进直到完成', criteria: '全部通过', maxTurns: 5 },
      });
      assert.equal(gSess.goal?.status, 'running', 'item.goalConfig activates s.goal on launch');
      assert.match(goalCalls[0].prompt[0].text, /持续推进直到完成/, 'first goal turn receives wrapped goal start prompt');
      assert.equal(goalCalls.length, 1, 'goal auto-continue waits when an unanswered ask card is open');

      // (c) Antigravity Goal mode routes directly to native `/goal` and completes cleanly without duplicate gateway loop
      const agyGoalCalls = [];
      const agyGoalAgent = {
        harness: 'agy', alive: true, cwd: tmp, caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              if (method !== 'session/prompt') return {};
              agyGoalCalls.push(params);
              return { stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 120 } };
            },
          },
        },
      };
      const { s: agyGSess, runner: agyGRunner } = makeRunner(agyGoalAgent, 'agy');
      await agyGRunner.launchSessionTurn(agyGSess, {
        id: 'm-agy-goal-1',
        text: '彻底修复所有构建错误',
        images: [],
        files: [],
        modelDirective: '',
        goalConfig: { enabled: true, objective: '彻底修复所有构建错误', criteria: '全量单测通过', maxTurns: 10 },
      });
      assert.equal(agyGSess.goal?.native, true, 'agy Goal mode sets native=true');
      assert.equal(agyGSess.goal?.status, 'completed', 'agy native /goal settles to completed on clean end_turn');
      assert.equal(agyGoalCalls.length, 1, 'agy native /goal does not fire duplicate gateway continue turn');
      assert.match(agyGoalCalls[0].prompt[0].text, /^\/goal\s+彻底修复所有构建错误/, 'agy Goal mode sends native /goal command');
      assert.match(agyGoalCalls[0].prompt[0].text, /完成标准：全量单测通过/, 'agy native /goal includes criteria');

      // (d) Sidebar POST /api/session/:id/fork uses native session/fork when available and skips text replay
      const { createSessionActionRoutes: createForkActionRoutes } = await import('../../lib/routes-session-actions.mjs');
      const forkPanelSessions = new Map();
      const createdForkOpts = [];
      const srcForkSess = {
        id: 'sess-fork-src',
        sid: 'agy-src-sid-1',
        _sessionHarness: 'agy',
        cwd: tmp,
        title: '原会话',
        model: 'gemini-3-pro',
        thought: 'high',
        mode: 'auto',
        lastCtxUsed: 88000,
        events: [{ t: 'user', text: 'hi' }, { t: 'chunk', text: 'hello' }],
        userLog: ['hi'],
        compactions: [],
        sse: new Set(),
        queue: [],
      };
      forkPanelSessions.set(srcForkSess.id, srcForkSess);
      const { handleSessionAction: handleForkAction } = createForkActionRoutes(makeSessionActionRoutesDeps({
        SESSIONS_DIR: tmp, validCwd: () => true, settings: { cwd: tmp },
        panelSessions: forkPanelSessions,
        createPanelSession: async (opts) => {
          createdForkOpts.push(opts);
          const ns = { id: 'sess-fork-dst', sid: null, cwd: opts.cwd, title: '新会话', model: opts.model, thought: opts.level, mode: opts.modeId, events: [], userLog: [], compactions: [], sse: new Set(), queue: [] };
          forkPanelSessions.set(ns.id, ns);
          return ns;
        },
        summary: (x) => ({ id: x.id, sid: x.sid, title: x.title, lastCtxUsed: x.lastCtxUsed }),
        isSessionTurnActive: () => false, isSessionTaskBusy: () => false,
        forkNativeSession: async (s, opts) => ({ sid: 'agy-forked-sid-2', harness: s._sessionHarness, cwd: opts.cwd }),
        resolvePlanApprovalInSession: () => false, inspectSessionContext: () => ({ maxContext: 1000000 }),
      }));
      let forkStatus = 0;
      let forkBody = '';
      const forkReq = new EventEmitter();
      forkReq.method = 'POST';
      forkReq.headers = { 'content-type': 'application/json' };
      queueMicrotask(() => { forkReq.emit('data', Buffer.from('{}')); forkReq.emit('end'); });
      const forkRes = {
        headersSent: false,
        writeHead: (c) => { forkStatus = c; },
        end: (b) => { forkBody = String(b || ''); },
      };
      await handleForkAction(forkReq, forkRes, new URL('http://localhost/api/session/sess-fork-src/fork'), srcForkSess, 'fork');
      assert.equal(forkStatus, 200);
      const forkParsed = JSON.parse(forkBody);
      assert.equal(forkParsed.nativeForked, true, 'POST /fork reports nativeForked=true when native session/fork succeeds');
      assert.equal(createdForkOpts[0]?.deferBind, true, 'native fork passes deferBind=true to avoid spawning an unused blank session');
      const dstForkSess = forkPanelSessions.get('sess-fork-dst');
      assert.equal(dstForkSess?.sid, 'agy-forked-sid-2', 'forked session adopts native forked sid');
      assert.equal(dstForkSess?._needsContextReplay, false, 'native forked session skips lossy text replay');
      assert.equal(dstForkSess?.lastCtxUsed, 88000, 'native forked session preserves exact source context usage');

      // (e) Multi-workspace additionalDirectories preference normalization
      const { normalizeWorkspacePrefs, resolveMcpServerTransport, isValidMcpServerConfig } = await import('../../lib/keystore-settings.mjs');
      const extraDirA = path.join(tmp, 'extra-a');
      const extraDirB = path.join(tmp, 'extra-b');
      fs.mkdirSync(extraDirA, { recursive: true });
      fs.mkdirSync(extraDirB, { recursive: true });
      const normPrefs = normalizeWorkspacePrefs({
        [tmp]: {
          model: 'gemini-3-pro',
          systemPrompt: '保持简洁',
          additionalDirs: [tmp, extraDirA, extraDirA, extraDirB, '  '],
        },
      });
      const prefEntry = Object.values(normPrefs)[0];
      assert.deepEqual(prefEntry.additionalDirs, [extraDirA, extraDirB], 'normalizeWorkspacePrefs deduplicates additionalDirs and excludes primary cwd');

      // (f) Remote HTTP & SSE MCP direct ACP routing (all enabled MCPs connect directly to native CLI)
      const { createPromptMcpBuilder } = await import('../../lib/prompt-mcp-builder.mjs');
      assert.equal(resolveMcpServerTransport({ name: 'r1', url: 'https://example.com/mcp' }), 'http');
      assert.equal(resolveMcpServerTransport({ name: 'r2', transport: 'sse', url: 'https://example.com/sse' }), 'sse');
      assert.equal(isValidMcpServerConfig({ name: 'r2', transport: 'sse', url: 'https://example.com/sse' }), true);
      assert.equal(isValidMcpServerConfig({ name: 'bad', transport: 'http', url: 'ftp://invalid' }), false);

      const remoteSettings = {
        cwd: tmp,
        mcpServers: [
          {
            id: 'mcp-http-1', name: 'remote-http', transport: 'http',
            url: 'http://127.0.0.1:9999/http-mcp',
            headers: [{ name: 'X-Test-Hdr', value: 'hello-hdr' }],
            enabled: true, lazy: true,
          },
          {
            id: 'mcp-sse-1', name: 'remote-sse', transport: 'sse',
            url: 'http://127.0.0.1:9999/sse-mcp',
            headers: [],
            enabled: true,
          },
        ],
        browser: { liveStream: false },
      };
      const pb = createPromptMcpBuilder({
        ROOT_DIR: tmp,
        DATA_DIR: tmp,
        CFG: { port: 7791 },
        settings: remoteSettings,
        log: () => {},
        validCwd: () => true,
        getWorkspacePref: () => null,
        listCustomModels: () => [],
      });
      const agyMcps = pb.buildMcpServers('p1', false, { harness: 'agy', cwd: tmp, mcpCaps: { http: true, sse: false } });
      assert.ok(agyMcps.some((m) => m.type === 'http' && m.name === 'remote-http' && m.headers?.[0]?.name === 'X-Test-Hdr'), 'agy receives direct HTTP MCP config even if legacy lazy flag was set');
      assert.ok(!agyMcps.some((m) => m.name === 'remote-sse'), 'agy skips direct SSE MCP (unsupported natively)');
      const kimiMcps = pb.buildMcpServers('p1', false, { harness: 'kimi', cwd: tmp, mcpCaps: { http: true, sse: true } });
      assert.ok(kimiMcps.some((m) => m.type === 'http' && m.name === 'remote-http'), 'kimi receives direct HTTP MCP config');
      assert.ok(kimiMcps.some((m) => m.type === 'sse' && m.name === 'remote-sse'), 'kimi receives direct SSE MCP config');

      // (g) Antigravity direct audio attachment inline vs Kimi fallback + native systemPrompt.append dedup
      const sampleAudioPath = path.join(tmp, 'sample.mp3');
      fs.writeFileSync(sampleAudioPath, Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
      const audioPromptsAgy = [];
      const agyAudioAgent = {
        harness: 'agy', alive: true, cwd: tmp,
        supportsAudioPrompt: true,
        supportsSystemPromptAppend: true,
        caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              if (method !== 'session/prompt') return {};
              audioPromptsAgy.push(params);
              return { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 40 } };
            },
          },
        },
      };
      const fakeStaticNotes = '[模块索引同步] 测试静态系统提示';
      const fakeStaticHash = crypto.createHash('sha1').update(fakeStaticNotes).digest('hex').slice(0, 12);
      const agyAudioSess = {
        id: 'sess-audio-agy', sid: 'acp-audio-1', _sessionHarness: 'agy', agent: agyAudioAgent, cwd: tmp,
        model: 'gemini-3-pro', mode: 'auto', events: [], userLog: [], sse: new Set(), asks: new Map(),
        bgTasks: new Map(), subagents: new Map(), queue: [], compactions: [], busy: false,
        _nativeSystemPromptSid: 'acp-audio-1',
        _nativeSystemPromptHash: fakeStaticHash,
      };
      const agyAudioRunner = createAcpTurnRunner(makeTurnRunnerDeps({
        UPLOADS_DIR: tmp, CFG: { promptTimeoutMs: 5000, maxEvents: 200 },
        settings: { cwd: tmp, autoCompactTokens: 0 },
        resolveModelMaxContext: () => 1000000,
        panelSessions: new Map([[agyAudioSess.id, agyAudioSess]]),
        emitSession: (sess, ev) => { sess.events.push(ev); },
        buildUserNotes: () => fakeStaticNotes,
        buildSessionSystemPromptNotes: () => fakeStaticNotes,
        buildTurnDynamicNotes: (o) => (o?.planMode ? '[计划模式已开启]' : ''),
        buildDshTurnMeta: () => ({}),
        isSessionTurnActive: () => false,
        restartAgentForCwd: async () => agyAudioAgent,
        maybeRecycleStaleKimiAgent: () => {},
        compactSessionHistoryAsync: async () => ({}),
        compactSessionNativeAsync: async () => ({}),
      }));
      await agyAudioRunner.launchSessionTurn(agyAudioSess, {
        id: 'm-audio-1',
        text: '请听一下这段录音',
        images: [],
        files: [{ id: 'aud-1', name: 'sample.mp3', kind: 'audio', mimeType: 'audio/mpeg', size: 10, savedPath: sampleAudioPath }],
        modelDirective: '',
      });
      const sentBlocks = audioPromptsAgy[0]?.prompt || [];
      assert.ok(sentBlocks.some((b) => b.type === 'audio' && b.mimeType === 'audio/mpeg' && b.data.length > 0), 'agy sends inline audio content block');
      assert.ok(!sentBlocks[0].text.includes('[模块索引同步] 测试静态系统提示'), 'agy skips duplicating static systemPrompt.append notes in user message');

      // Plan mode dynamic note still appended even when native systemPrompt.append is active
      agyAudioSess.mode = 'plan';
      await agyAudioRunner.launchSessionTurn(agyAudioSess, {
        id: 'm-audio-plan',
        text: '做个计划',
        images: [],
        files: [],
        modelDirective: '',
      });
      assert.ok(audioPromptsAgy[1]?.prompt?.[0]?.text.includes('[计划模式已开启]'), 'dynamic planMode note still appended when native systemPrompt.append is active');

      // Kimi does NOT send inline audio blocks (unsupported by Kimi promptCapabilities)
      const kimiAudioPrompts = [];
      const kimiAudioAgent = {
        harness: 'kimi', alive: true, cwd: tmp, supportsAudioPrompt: false,
        caps: { modes: [], models: [] }, updateSink: new Map(), perm: new Map(),
        conn: {
          agent: {
            request: async (method, params) => {
              if (method !== 'session/prompt') return {};
              kimiAudioPrompts.push(params);
              return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 30 } };
            },
          },
        },
      };
      const { s: kAudSess, runner: kAudRunner } = makeRunner(kimiAudioAgent, 'kimi');
      await kAudRunner.launchSessionTurn(kAudSess, {
        id: 'm-kimi-aud',
        text: '看这个音频',
        images: [],
        files: [{ id: 'aud-2', name: 'sample.mp3', kind: 'audio', mimeType: 'audio/mpeg', size: 10, savedPath: sampleAudioPath }],
        modelDirective: '',
      });
      assert.ok(!(kimiAudioPrompts[0]?.prompt || []).some((b) => b.type === 'audio'), 'kimi omits audio content block and keeps file path fallback');

      // (h) Mobile scroll-jump regression guards (real behavioral VM execution of initElPinBottom)
      const coreJs = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'engine', 'core.js'), 'utf8');
      {
        const pinStart = coreJs.indexOf('function initElPinBottom(box)');
        const pinEnd = coreJs.indexOf('function captureViewportAnchor', pinStart);
        assert.ok(pinStart >= 0 && pinEnd > pinStart, 'initElPinBottom source block extractable');
        let nowMs = 10000;
        const pinVm = await import('node:vm');
        const sandbox = {
          performance: { now: () => nowMs },
          requestAnimationFrame: () => 1,
          cancelAnimationFrame: () => {},
          $: () => null,
          S: {},
          syncComposerStageInset: () => {},
        };
        pinVm.createContext(sandbox);
        pinVm.runInContext(coreJs.slice(pinStart, pinEnd) + '\nglobalThis.__initPin = initElPinBottom;', sandbox);
        const listeners = {};
        const box = {
          id: 'scroll-sim', style: {}, isConnected: true, scrollTop: 1000, scrollHeight: 1600, clientHeight: 600,
          addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
          emit: (ev, payload = {}) => { for (const fn of (listeners[ev] || [])) fn(payload); },
        };
        sandbox.__initPin(box);
        assert.equal(box._pinBottom, true, 'starts pinned at bottom');
        assert.equal(box.style.overflowAnchor, 'none', 'native overflow anchor disabled inline while pinned');
        nowMs += 1000;
        box._programmaticScrollAt = nowMs - 20;
        box.scrollTop = 940;
        box.scrollHeight = 1800;
        box.emit('scroll');
        assert.equal(box._pinBottom, true, 'programmatic scroll offset shift does not unpin');
        nowMs += 1000;
        box.scrollTop = 1200;
        box.scrollHeight = 1800;
        box.emit('scroll');
        assert.equal(box._pinBottom, true, 'at bottom');
        box.emit('touchstart', { touches: [{ clientY: 500 }] });
        box.emit('touchmove', { touches: [{ clientY: 520 }] });
        assert.equal(box._pinBottom, true, 'tiny touch pull-down at bottom does not unpin');
        box.emit('touchend');
        box.emit('wheel', { deltaY: -120 });
        assert.equal(box._pinBottom, false, 'upward wheel unpins');
        assert.equal(box.style.overflowAnchor, '', 'native overflow anchor restored to CSS auto when unpinned');
        nowMs += 1000;
        box.scrollHeight = 2200;
        box.emit('scroll');
        assert.equal(box._pinBottom, false, 'streaming growth while unpinned does not auto-repin');
        box.clientHeight = 980;
        box.emit('scroll');
        assert.equal(box._pinBottom, false, 'viewport growth shrinking dist to 20 does not false-repin unpinned user');
        box.clientHeight = 600;
        nowMs += 1000;
        box.scrollTop = 1600;
        box.emit('scroll');
        assert.equal(box._pinBottom, true, 'user scrolling back down to bottom re-pins');
        assert.equal(box.style.overflowAnchor, 'none', 're-pin restores inline overflow-anchor none');
      }

      // (i) Universal AGENTS.md auto-provisioning on new / imported workspaces (no BOM, never overwrites)
      const { ensureWorkspaceAgentsMd, DEFAULT_WORKSPACE_AGENTS_MD } = await import('../../lib/keystore-settings.mjs');
      const wsFresh = path.join(tmp, 'ws-auto-agents-new');
      fs.mkdirSync(wsFresh, { recursive: true });
      const r1 = ensureWorkspaceAgentsMd(wsFresh);
      assert.equal(r1.created, true, 'creates AGENTS.md in workspace lacking one');
      const rawBuf = fs.readFileSync(path.join(wsFresh, 'AGENTS.md'));
      assert.ok(!(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf), 'auto-generated AGENTS.md has no UTF-8 BOM');
      const rawTxt = rawBuf.toString('utf8');
      assert.equal(rawTxt, DEFAULT_WORKSPACE_AGENTS_MD, 'auto-generated AGENTS.md matches universal template');
      assert.ok(rawTxt.includes('文档纪律') && rawTxt.includes('提交与安全红线') && rawTxt.includes('无 BOM 的 UTF-8'), 'universal template folds core doc/commit/encoding rules');
      const customContent = '# Custom Workspace Rules\nKeep intact.\n';
      fs.writeFileSync(path.join(wsFresh, 'AGENTS.md'), customContent, 'utf8');
      const r2 = ensureWorkspaceAgentsMd(wsFresh);
      assert.equal(r2.created, false, 'does not overwrite existing AGENTS.md');
      assert.equal(fs.readFileSync(path.join(wsFresh, 'AGENTS.md'), 'utf8'), customContent, 'existing AGENTS.md content preserved verbatim');
    }

    console.log('[smoke] long-task resilience checks passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
