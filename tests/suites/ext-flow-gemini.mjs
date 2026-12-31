/**
 * Flow / Gemini 桥接与转译测试域（断言逻辑由同域测试入口 ext-flow-gemini.test.mjs 注册执行）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createTokenLedger } from '../../lib/token-ledger.mjs';
import { listMcpServerTools } from '../../lib/tool-schemas.mjs';
import { createFlowBridgeService, resolveFlowOutputDir, sanitizeFlowSlug } from '../../lib/apps/bridges/flow-bridge.mjs';
import { createGeminiBridgeService, isSafeGeminiWebUrl, normalizeGeminiMode } from '../../lib/apps/bridges/gemini-bridge.mjs';
import { createBridgeMuxHandler } from '../../lib/apps/bridges/bridge-core.mjs';
import http from 'node:http';
import { ROOT_DIR, makeTokenLedgerDeps, postLocalHttpJson, postLocalBinary, openLocalSse } from './helpers.mjs';
export async function runGoogleFlowEmbedChecks() {
  const extDir = path.join(ROOT_DIR, 'extensions', 'gemini-embed');
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  const rules = JSON.parse(fs.readFileSync(path.join(extDir, 'rules.json'), 'utf8'));

  assert.ok(/^1\.(?:[789]|\d{2,})\.\d+$/.test(String(manifest.version || '')), 'extension bumped to >= 1.7.x for Flow automation bridge');
  assert.ok(Array.isArray(manifest.permissions) && manifest.permissions.includes('debugger'), 'manifest includes debugger permission for trusted Flow input');
  assert.ok(manifest.host_permissions.includes('https://flow.google.com/*'), 'manifest allows flow.google.com');
  assert.ok(manifest.host_permissions.includes('https://labs.google/*'), 'manifest allows labs.google');
  assert.ok(manifest.host_permissions.includes('https://flow.google/*'), 'manifest allows flow.google');
  assert.ok(manifest.host_permissions.includes('https://ogs.google.com/*'), 'manifest allows Google OneBar ogs.google.com');
  assert.ok(manifest.host_permissions.includes('https://storage.googleapis.com/*'), 'manifest allows GCS media download');
  const hostScript = manifest.content_scripts?.find((cs) => cs.js?.includes('host.js'));
  assert.deepEqual(
    [...(hostScript?.matches || [])].sort(),
    ['http://127.0.0.1:7791/*', 'http://localhost:7791/*'],
    'manifest injects lightweight host.js only on local Kim OS dashboard origins by default',
  );
  const allowedRuleInitiatorRe = /^(?:127\.0\.0\.1|localhost|(?:[a-z0-9-]+\.)?google\.com|labs\.google|flow\.google)$/i;
  for (const r of rules) {
    for (const dom of r.condition?.initiatorDomains || []) {
      assert.match(dom, allowedRuleInitiatorRe, `extension rule initiatorDomain stays loopback or Google only (got ${dom})`);
    }
  }
  assert.ok(manifest.content_scripts?.some((cs) => cs.js?.includes('shared.js') && cs.js?.includes('flow.js') && cs.matches?.includes('https://flow.google.com/*')), 'manifest injects shared.js + flow.js on Flow origins');
  assert.ok(manifest.content_scripts?.some((cs) => cs.js?.includes('auth-guard.js') && cs.matches?.includes('https://accounts.google.com/*')), 'manifest injects auth-guard.js for account-switch 403 recovery');
  assert.ok(rules.some((r) => r.condition?.requestDomains?.includes('flow.google.com') && r.action?.requestHeaders?.some((h) => h.header === 'sec-fetch-site')), 'rules rewrite Sec-Fetch-Site and strip frame headers for flow.google.com');
  assert.ok(rules.some((r) => r.condition?.requestDomains?.includes('accounts.google.com') && r.condition?.initiatorDomains?.includes('labs.google')), 'rules cover Google cross-domain account-switch subframes');

  // Verify MCP tool schema registration across native MCP server
  const mcpTools = listMcpServerTools({ noSubagents: false, lazyMcp: true, crossSessionEnabled: true });
  const mcpToolNames = mcpTools.map((t) => t.name);
  assert.ok(mcpToolNames.includes('flow_status') && mcpToolNames.includes('flow_inspect') && mcpToolNames.includes('flow_generate'), 'MCP server exposes flow_status, flow_inspect and flow_generate');
  const flowGenDef = mcpTools.find((t) => t.name === 'flow_generate');
  const flowInspDef = mcpTools.find((t) => t.name === 'flow_inspect');
  assert.deepEqual(flowGenDef?.inputSchema?.properties?.resolution?.enum, ['1k', '2k', '4k'], 'flow_generate exposes resolution enum (1k/2k/4k)');
  assert.equal(flowInspDef?.inputSchema?.properties?.probe?.type, 'boolean', 'flow_inspect exposes optional probe flag');

  // Verify Flow Bridge backend service end-to-end (SSE dispatch -> progress -> binary upload -> result -> disk file)
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-flow-bridge-'));
  assert.equal(sanitizeFlowSlug('赛博朋克 猫咪! @2026'), '赛博朋克-猫咪-2026', 'sanitizeFlowSlug preserves Unicode letters and strips punctuation');
  assert.throws(() => resolveFlowOutputDir(tmpWs, '../escape'), /当前工作区内/, 'resolveFlowOutputDir blocks workspace path escape');

  const historyFile = path.join(tmpWs, '.flow-jobs-history.json');
  const bridge = createFlowBridgeService({
    validCwd: (p) => Boolean(p && fs.existsSync(p)),
    settings: { cwd: tmpWs },
    historyFile,
    log: () => {},
  });
  assert.equal(bridge.getStatus().canInvoke, false, 'reports canInvoke=false when no browser tab connected');

  const mux = createBridgeMuxHandler([{ key: 'flow', core: bridge.core }]);
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (await mux.handleApiRoute(req, res, u, u.pathname) || res.writableEnded) return;
    if (await bridge.handleInternalFlowRoute(req, res, u, u.pathname) || res.writableEnded) return;
    if (await bridge.handleApiFlowRoute(req, res, u, u.pathname) || res.writableEnded) return;
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const bPort = srv.address().port;
  const fakePng = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]).copy(fakePng, 0);
  fakePng.writeUInt32BE(3840, 16);
  fakePng.writeUInt32BE(2160, 20);
  const stateSeq = [];
  let sseClient = null;
  try {
    let resolveFirstJob;
    const jobReceived = new Promise((resolveJob) => { resolveFirstJob = resolveJob; });
    sseClient = openLocalSse(bPort, '/api/bridges/stream?clientId=test_c1&extReady=1&flowEmbedV=3&extVersion=1.7.0&flowMounted=0&visible=1', (ev) => {
      if (ev.type === 'state') stateSeq.push(Boolean(ev.busy));
      if (ev.type === 'job') resolveFirstJob(ev);
    });

    // Wait briefly for SSE hello handshake
    await new Promise((r) => setTimeout(r, 80));
    const stReady = bridge.getStatus();
    assert.equal(stReady.canInvoke, true, 'reports canInvoke=true once v1.7.0 client connects');
    assert.equal(stReady.extVersion, '1.7.0', 'records connected extension version');

    const genPromise = bridge.generateFlow({
      mode: 'image',
      prompt: 'cyberpunk neon cat',
      resolution: '4k',
      outputName: 'demo-cat',
      cwd: tmpWs,
      showWindow: false,
      timeoutMs: 15000,
    });

    const jobEv = await jobReceived;
    assert.equal(jobEv.action, 'generate', 'dispatches generate job over SSE');
    assert.equal(jobEv.showWindow, false, 'preserves default silent background execution');
    assert.equal(jobEv.payload?.count, 1, 'defaults Flow output count to x1 to avoid double credit spend');
    assert.equal(jobEv.payload?.resolution, '4k', 'forwards resolution parameter to extension driver');

    // Simulate progress ping, raw binary media upload, and completion result
    const postJson = (apiPath, bodyObj) => postLocalHttpJson(bPort, apiPath, bodyObj);

    const progResp = await postJson(`/api/flow/bridge/progress/${jobEv.jobId}`, { stage: 'Flow 后台生成图片中', detail: '已等待 5s' });
    assert.equal(progResp.status, 200, 'accepts progress ping');

    const uploadResp = await postLocalBinary(bPort, `/api/flow/bridge/upload/${jobEv.jobId}`, fakePng, {
      'content-type': 'image/png',
      'x-file-mime': 'image/png',
      'x-file-name': encodeURIComponent('cat.png'),
    });
    assert.equal(uploadResp.status, 200, 'streams generated media bytes to workspace');

    const resResp = await postJson(`/api/flow/bridge/result/${jobEv.jobId}`, {
      ok: true,
      status: 'completed',
      flowUrl: 'https://labs.google/fx/tools/flow/project/demo',
      message: '已生成 1 张图片',
    });
    assert.equal(resResp.status, 200, 'accepts completion result');

    const genResult = await genPromise;
    assert.equal(genResult.ok, true, 'generateFlow resolves ok=true');
    assert.equal(genResult.savedFiles?.length, 1, 'returns saved file metadata');
    assert.equal(genResult.savedFiles[0].relativePath, 'flow-outputs/demo-cat.png', 'saves media under workspace flow-outputs/');
    assert.equal(genResult.savedFiles[0].width, 3840, 'extracts saved PNG width automatically');
    assert.equal(genResult.savedFiles[0].height, 2160, 'extracts saved PNG height automatically');
    assert.deepEqual(fs.readFileSync(genResult.savedFiles[0].path), fakePng, 'saved file matches uploaded binary bytes exactly');
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(stateSeq.includes(true) && stateSeq[stateSeq.length - 1] === false, 'broadcasts busy=true during run and busy=false on completion');
    assert.equal(bridge.getStatus().recentJobs?.[0]?.jobId, jobEv.jobId, 'records finished Flow job in recentJobs history');

    // Verify async non-blocking submit (wait=false) defaults to unlimited timeout (timeoutSec=0) + chunked retrieval via getJobStatus(jobId, wait=true)
    const asyncSubmit = await bridge.generateFlow({
      mode: 'video',
      prompt: 'long japanese dialogue scene',
      outputName: 'jp-dialogue',
      cwd: tmpWs,
      wait: false,
    });
    assert.equal(asyncSubmit.ok, true, 'wait=false returns immediately with ok=true');
    assert.equal(asyncSubmit.status, 'running', 'wait=false returns status=running');
    assert.equal(asyncSubmit.count, 1, 'async video job defaults to count=1 (x1)');
    assert.equal(asyncSubmit.timeoutSec, 0, 'generateFlow defaults to unlimited background wait (no total/heartbeat timeout)');
    assert.ok(asyncSubmit.jobId, 'async submit returns jobId');

    const waitPromise = bridge.getJobStatus({ jobId: asyncSubmit.jobId, wait: true, timeoutMs: 5000 });
    await postJson(`/api/flow/bridge/result/${asyncSubmit.jobId}`, {
      ok: true,
      status: 'completed',
      flowUrl: 'https://flow.google.com/project/demo',
      message: '已生成 1 个视频',
      inlineArtifacts: [{ dataBase64: fakePng.toString('base64'), mimeType: 'video/mp4', fileName: 'jp.mp4' }],
    });
    const retrieved = await waitPromise;
    assert.equal(retrieved.ok, true, 'getJobStatus(wait=true) returns completed result');
    assert.equal(retrieved.status, 'completed', 'getJobStatus resolves completed status');
    assert.equal(retrieved.savedFiles?.[0]?.relativePath, 'flow-outputs/jp-dialogue.mp4', 'async video saved to workspace');
    const cached = await bridge.getJobStatus({ jobId: asyncSubmit.jobId, wait: false });
    assert.equal(cached.status, 'completed', 'getJobStatus retrieves completed job from history after completion');

    // Verify manual cancellation via getJobStatus({ jobId, cancel: true }) frees queue immediately
    const cancelTarget = await bridge.generateFlow({
      mode: 'video',
      prompt: 'cancel me',
      cwd: tmpWs,
      wait: false,
    });
    assert.equal(cancelTarget.status, 'running', 'dispatches second async job');
    const cancelled = await bridge.getJobStatus({ jobId: cancelTarget.jobId, cancel: true });
    assert.equal(cancelled.status, 'cancelled', 'manual cancel resolves cancelled status');
    assert.equal(bridge.getStatus().busy, false, 'manual cancel frees bridge queue');

    // Verify HTTP /_internal/flow/generate handles wait="false" (string), returns jobId immediately,
    // auto-saves streamed upload even after temporary SSE disconnect, and persists history across restarts
    const httpAsync = await postJson('/_internal/flow/generate', {
      mode: 'video',
      prompt: 'rainy night train shot',
      outputName: 'train-clip',
      cwd: tmpWs,
      wait: 'false',
    });
    assert.equal(httpAsync.status, 200, 'HTTP wait="false" succeeds immediately');
    assert.equal(httpAsync.body.ok, true, 'HTTP wait="false" returns ok=true');
    assert.equal(httpAsync.body.status, 'running', 'HTTP wait="false" returns running without blocking');
    assert.ok(httpAsync.body.jobId, 'HTTP wait="false" returns jobId');
    assert.ok(httpAsync.body.outputDir, 'HTTP wait="false" returns target outputDir');

    // Simulate transient SSE drop while video generates; upload + result must still succeed during grace window
    sseClient.close();
    await new Promise((r) => setTimeout(r, 80));
    const asyncUpload = await postLocalBinary(bPort, `/api/flow/bridge/upload/${httpAsync.body.jobId}`, fakePng, {
      'content-type': 'video/mp4',
      'x-file-mime': 'video/mp4',
      'x-file-name': encodeURIComponent('train.mp4'),
    });
    assert.equal(asyncUpload.status, 200, 'background video upload succeeds despite transient SSE drop');
    const asyncDone = await postJson(`/api/flow/bridge/result/${httpAsync.body.jobId}`, {
      ok: true,
      status: 'completed',
      flowUrl: 'https://flow.google.com/project/demo',
      message: '已生成 1 个视频',
    });
    assert.equal(asyncDone.status, 200, 'background video completion accepted');

    const statusViaHttp = await postJson('/_internal/flow/status', { job_id: httpAsync.body.jobId, wait: 'false' });
    assert.equal(statusViaHttp.body.status, 'completed', 'HTTP flow_status retrieves completed job');
    assert.equal(statusViaHttp.body.savedFiles?.[0]?.relativePath, 'flow-outputs/train-clip.mp4', 'HTTP flow_status returns auto-saved video file');
    assert.deepEqual(fs.readFileSync(statusViaHttp.body.savedFiles[0].path), fakePng, 'auto-saved video exists on disk with exact bytes');

    // Verify persisted history survives gateway restart
    const restartedBridge = createFlowBridgeService({
      validCwd: (p) => Boolean(p && fs.existsSync(p)),
      settings: { cwd: tmpWs },
      historyFile,
      log: () => {},
    });
    const afterRestart = await restartedBridge.getJobStatus({ jobId: httpAsync.body.jobId });
    assert.equal(afterRestart.status, 'completed', 'persisted jobHistory survives gateway restart');
    assert.equal(afterRestart.savedFiles?.[0]?.relativePath, 'flow-outputs/train-clip.mp4', 'restarted gateway still returns savedFiles via flow_status');
    restartedBridge.closeAll();

    // Verify idle no-progress timeout fires and releases activeGenerateJobId slot
    const idleFlow = createFlowBridgeService({
      validCwd: (p) => Boolean(p && fs.existsSync(p)),
      settings: { cwd: tmpWs },
      idleTimeoutMs: 120,
      log: () => {},
    });
    const flowMsgs = [];
    idleFlow.core.registerClient(
      { clientId: 'idle_f1', extReady: true, flowEmbedV: 3, extVersion: '1.9.0', flowMounted: true, visible: true },
      (chunk) => flowMsgs.push(chunk),
      () => {},
    );
    const stuckFlow = await idleFlow.generateFlow({ mode: 'video', prompt: 'stuck video', wait: false, cwd: tmpWs });
    assert.equal(stuckFlow.status, 'running');
    assert.ok(stuckFlow.idleTimeoutSec > 0, 'flow running snapshot reports idleTimeoutSec');
    const idleFlowRes = await idleFlow.getJobStatus({ jobId: stuckFlow.jobId, wait: true, timeoutMs: 2000 });
    assert.equal(idleFlowRes.ok, false);
    assert.equal(idleFlowRes.status, 'idle_timeout', 'flow job times out on continuous no progress');
    assert.ok(flowMsgs.some((m) => m.includes('"type":"cancel"') && m.includes('"reason":"idle_timeout"')), 'flow sends idle_timeout cancel to client');
    assert.equal(idleFlow.getStatus().busy, false, 'flow active slot released after idle_timeout');
    idleFlow.closeAll();
  } finally {
    sseClient?.close();
    bridge.closeAll();
    srv.close();
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
  console.log('[smoke] Google Flow embed, freeze & background bridge checks passed');
}


export async function runGeminiWebBridgeChecks() {
  const extDir = path.join(ROOT_DIR, 'extensions', 'gemini-embed');
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  const geminiSrc = fs.readFileSync(path.join(extDir, 'gemini.js'), 'utf8');

  assert.ok(/^1\.(?:9|\d{2,})\.\d+$/.test(String(manifest.version || '')), 'extension bumped to >= 1.9.x for Gemini Web automation bridge');
  assert.ok(
    manifest.content_scripts?.some((cs) => cs.js?.includes('shared.js') && cs.js?.includes('gemini.js') && cs.matches?.includes('https://gemini.google.com/*')),
    'manifest injects shared.js + gemini.js on gemini.google.com',
  );
  assert.ok(
    manifest.content_scripts?.some((cs) => cs.world === 'MAIN' && cs.js?.includes('gemini-main-bridge.js') && cs.matches?.includes('https://gemini.google.com/*')),
    'manifest injects gemini-main-bridge.js in MAIN world on gemini.google.com',
  );

  // Regression: Chinese thinking levels ("低 快速、高效" / "中 深度适中" / "高 超级详尽") must match low/medium/high/max accurately
  const thinkSnippet = geminiSrc.match(/const THINKING_TIER_GROUPS = \[[\s\S]*?return \{ best: null, resolvedNote: '' \};\s*\n\s{2}\}/)?.[0] || '';
  assert.ok(thinkSnippet.length > 200, 'extracts THINKING_TIER_GROUPS + gPickThinkingOption for VM unit verification');
  const thinkCtx = vm.createContext({ gNorm: (s) => String(s || '').replace(/\s+/g, ' ').trim() });
  vm.runInContext(`${thinkSnippet}\nthis.gPickThinkingOption = gPickThinkingOption;`, thinkCtx);
  const zhThinkingOpts = [
    { title: '低', description: '快速、高效', fullText: '低 快速、高效', selected: true, disabled: false },
    { title: '中', description: '深度适中', fullText: '中 深度适中', selected: false, disabled: false },
    { title: '高', description: '超级详尽', fullText: '高 超级详尽', selected: false, disabled: false },
  ];
  assert.equal(thinkCtx.gPickThinkingOption(zhThinkingOpts, 'low').best?.title, '低', 'low matches 低 (快速、高效)');
  assert.equal(thinkCtx.gPickThinkingOption(zhThinkingOpts, 'medium').best?.title, '中', 'medium matches 中 (深度适中) without misclassifying 深度 as high');
  assert.equal(thinkCtx.gPickThinkingOption(zhThinkingOpts, 'high').best?.title, '高', 'high matches 高 (超级详尽)');
  assert.equal(thinkCtx.gPickThinkingOption(zhThinkingOpts, 'max').best?.title, '高', 'max selects highest available tier 高');
  assert.equal(thinkCtx.gPickThinkingOption(zhThinkingOpts, '最高').best?.title, '高', '最高 selects 高');
  assert.equal(thinkCtx.gPickThinkingOption(zhThinkingOpts, 'minimal').best?.title, '低', 'minimal selects 低');

  // Verify MCP tool schema registration
  const mcpTools = listMcpServerTools({ noSubagents: false, crossSessionEnabled: true });
  const mcpToolNames = mcpTools.map((t) => t.name);
  assert.ok(mcpToolNames.includes('gemini_status') && mcpToolNames.includes('gemini_inspect') && mcpToolNames.includes('gemini_run'), 'MCP server exposes gemini_status, gemini_inspect and gemini_run');
  const gemRunDef = mcpTools.find((t) => t.name === 'gemini_run');
  assert.deepEqual(gemRunDef?.inputSchema?.properties?.mode?.enum, ['chat', 'task', 'agent'], 'gemini_run exposes chat/task/agent mode enum');
  assert.equal(gemRunDef?.inputSchema?.properties?.thinking?.type, 'string', 'gemini_run exposes thinking level parameter');
  assert.ok(fs.existsSync(path.join(ROOT_DIR, '.agents', 'skills', 'gemini-web', 'SKILL.md')), 'built-in gemini-web skill exists');
  assert.ok(fs.existsSync(path.join(ROOT_DIR, '.agents', 'skills', 'google-flow', 'SKILL.md')), 'built-in google-flow skill exists');

  // Helper unit checks
  assert.equal(normalizeGeminiMode('chat'), 'chat');
  assert.equal(normalizeGeminiMode('任务'), 'task');
  assert.equal(normalizeGeminiMode('agent'), 'agent');
  assert.equal(normalizeGeminiMode('invalid'), '');
  assert.equal(isSafeGeminiWebUrl('https://gemini.google.com/app/abc123'), true);
  assert.equal(isSafeGeminiWebUrl('https://evil.example.com/app'), false);

  // End-to-end backend SSE dispatch -> progress -> result -> history persistence -> cancel
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gemini-bridge-'));
  const historyFile = path.join(tmpDir, '.gemini-jobs-history.json');
  const bridge = createGeminiBridgeService({ historyFile, log: () => {} });
  assert.equal(bridge.getStatus().canInvoke, false, 'reports canInvoke=false before dashboard tab connects');

  const mux = createBridgeMuxHandler([{ key: 'gemini', core: bridge.core }]);
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (await mux.handleApiRoute(req, res, u, u.pathname) || res.writableEnded) return;
    if (await bridge.handleInternalGeminiRoute(req, res, u, u.pathname) || res.writableEnded) return;
    if (await bridge.handleApiGeminiRoute(req, res, u, u.pathname) || res.writableEnded) return;
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const bPort = srv.address().port;
  let sseClient = null;
  try {
    const dispatchedJobs = [];
    let onNextJob = null;
    const waitNextJob = () => new Promise((resolve, reject) => {
      if (dispatchedJobs.length) return resolve(dispatchedJobs.shift());
      const t = setTimeout(() => reject(new Error('timed out waiting for Gemini SSE job')), 5000);
      onNextJob = (msg) => { clearTimeout(t); onNextJob = null; resolve(msg); };
    });

    sseClient = openLocalSse(bPort, '/api/bridges/stream?clientId=test_g1&extReady=1&geminiEmbedV=1&extVersion=1.9.0&geminiMounted=1&visible=1', (msg, { resolve }) => {
      if (msg.type === 'hello') resolve();
      else if (msg.type === 'job') {
        if (onNextJob) onNextJob(msg);
        else dispatchedJobs.push(msg);
      }
    });
    await sseClient.ready;

    const postJson = (apiPath, body) => postLocalHttpJson(bPort, apiPath, body);

    assert.equal(bridge.getStatus().canInvoke, true, 'reports canInvoke=true once v1.9.0 client connects');

    // 1) Sync chat/task run with model & thinking level selection
    const runPromise = postJson('/_internal/gemini/run', {
      mode: 'agent',
      model: '4 Carbon',
      thinking: 'max',
      prompt: '调研今年 AI Agent 框架趋势',
      wait: true,
    });
    const job1 = await waitNextJob();
    assert.equal(job1.action, 'run', 'SSE delivers run job');
    assert.equal(job1.payload.mode, 'agent', 'mode forwarded to extension');
    assert.equal(job1.payload.model, '4 Carbon', 'requested model forwarded to extension');
    assert.equal(job1.payload.thinking, 'max', 'requested thinking level forwarded to extension');

    await postJson(`/api/gemini/bridge/progress/${job1.jobId}`, {
      stage: 'Gemini 任务/Agent 执行中',
      detail: '4 Carbon · 已等待 5s',
      selectedMode: 'task',
      selectedModel: '4 Carbon',
      selectedThinking: '最高',
      conversationUrl: 'https://gemini.google.com/app/test-thread-1',
      partialText: '正在整理调研结果...',
    });

    const snapWhileRunning = await postJson('/_internal/gemini/status', { job_id: job1.jobId, wait: false });
    assert.equal(snapWhileRunning.body.status, 'running', 'status reports running job');
    assert.equal(snapWhileRunning.body.selectedModel, '4 Carbon', 'running snapshot exposes selectedModel');
    assert.equal(snapWhileRunning.body.selectedThinking, '最高', 'running snapshot exposes selectedThinking');
    assert.equal(snapWhileRunning.body.partialText, '正在整理调研结果...', 'running snapshot exposes partialText');

    await postJson(`/api/gemini/bridge/result/${job1.jobId}`, {
      ok: true,
      status: 'completed',
      selectedMode: 'task',
      selectedModel: '4 Carbon',
      selectedThinking: '最高',
      availableThinkingLevels: [{ title: '低' }, { title: '中' }, { title: '高' }, { title: '最高', selected: true }],
      conversationUrl: 'https://gemini.google.com/app/test-thread-1',
      responseText: '# 调研结论\n\n- 趋势 A\n- 趋势 B',
      taskSteps: ['搜索资料', '汇总报告'],
      message: '完成',
    });

    const runRes = await runPromise;
    assert.equal(runRes.status, 200);
    assert.equal(runRes.body.ok, true, 'gemini_run succeeds');
    assert.equal(runRes.body.selectedModel, '4 Carbon', 'returns selectedModel');
    assert.equal(runRes.body.selectedThinking, '最高', 'returns selectedThinking');
    assert.equal(runRes.body.availableThinkingLevels?.length, 4, 'returns availableThinkingLevels');
    assert.equal(runRes.body.conversationUrl, 'https://gemini.google.com/app/test-thread-1', 'returns conversationUrl');
    assert.ok(runRes.body.responseText.includes('趋势 A'), 'returns extracted Markdown responseText');
    assert.deepEqual(runRes.body.taskSteps, ['搜索资料', '汇总报告'], 'returns taskSteps');

    // 2) Verify persisted history survives restart
    const restarted = createGeminiBridgeService({ historyFile, log: () => {} });
    const afterRestart = await restarted.getJobStatus({ jobId: job1.jobId });
    assert.equal(afterRestart.status, 'completed', 'persisted Gemini job history survives restart');
    assert.equal(afterRestart.conversationUrl, 'https://gemini.google.com/app/test-thread-1');
    restarted.closeAll();

    // 3) Async wait=false dispatch + cancel
    const asyncStart = await postJson('/_internal/gemini/run', {
      mode: 'task',
      model: 'Thinking',
      prompt: '长任务测试',
      wait: false,
    });
    assert.equal(asyncStart.body.status, 'running', 'wait=false returns immediately with jobId');
    await waitNextJob();
    const cancelledRes = await postJson('/_internal/gemini/status', { job_id: asyncStart.body.jobId, cancel: true });
    assert.equal(cancelledRes.body.status, 'cancelled', 'gemini_status cancel=true cancels running job');

    // 4) Verify idle no-progress timeout fires and releases activeRunJobId slot
    const idleGem = createGeminiBridgeService({ idleTimeoutMs: 120, log: () => {} });
    const gemMsgs = [];
    idleGem.core.registerClient(
      { clientId: 'idle_g1', extReady: true, geminiEmbedV: 1, extVersion: '1.9.0', geminiMounted: true, visible: true },
      (chunk) => gemMsgs.push(chunk),
      () => {},
    );
    const stuckGem = await idleGem.runGemini({ mode: 'task', prompt: 'stuck task', wait: false });
    assert.equal(stuckGem.status, 'running');
    assert.ok(stuckGem.idleTimeoutSec > 0, 'gemini running snapshot reports idleTimeoutSec');
    const idleGemRes = await idleGem.getJobStatus({ jobId: stuckGem.jobId, wait: true, timeoutMs: 2000 });
    assert.equal(idleGemRes.ok, false);
    assert.equal(idleGemRes.status, 'idle_timeout', 'gemini job times out on continuous no progress');
    assert.ok(gemMsgs.some((m) => m.includes('"type":"cancel"') && m.includes('"reason":"idle_timeout"')), 'gemini sends idle_timeout cancel to client');
    assert.equal(idleGem.getStatus().busy, false, 'gemini active slot released after idle_timeout');
    idleGem.closeAll();
  } finally {
    sseClient?.close();
    bridge.closeAll();
    srv.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
  console.log('[smoke] Gemini Web embed & chat/task/agent/model bridge checks passed');
}


export async function runBridgeMuxStreamChecks() {
  const flowBridge = createFlowBridgeService({
    validCwd: (p) => Boolean(p && fs.existsSync(p)),
    settings: { cwd: os.tmpdir() },
    log: () => {},
  });
  const geminiBridge = createGeminiBridgeService({ log: () => {} });
  const mux = createBridgeMuxHandler([
    { key: 'flow', core: flowBridge.core },
    { key: 'gemini', core: geminiBridge.core },
  ]);
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (await mux.handleApiRoute(req, res, u, u.pathname) || res.writableEnded) return;
    if (await flowBridge.handleApiFlowRoute(req, res, u, u.pathname) || res.writableEnded) return;
    if (await geminiBridge.handleApiGeminiRoute(req, res, u, u.pathname) || res.writableEnded) return;
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  let sseClient = null;
  try {
    const events = [];
    let waiter = null;
    const waitFor = (pred) => new Promise((resolve, reject) => {
      const found = events.find(pred);
      if (found) return resolve(found);
      const timer = setTimeout(() => reject(new Error('timed out waiting for mux bridge event')), 4000);
      waiter = () => {
        const hit = events.find(pred);
        if (hit) { clearTimeout(timer); waiter = null; resolve(hit); }
      };
    });

    sseClient = openLocalSse(port, '/api/bridges/stream?flowClientId=mux_f1&geminiClientId=mux_g1&extReady=1&flowEmbedV=3&geminiEmbedV=1&extVersion=1.9.0&visible=1', (msg, { resolve }) => {
      events.push(msg);
      waiter?.();
      if (events.some((e) => e.bridge === 'flow' && e.type === 'hello')
        && events.some((e) => e.bridge === 'gemini' && e.type === 'hello')) {
        resolve();
      }
    });
    await sseClient.ready;

    await waitFor((e) => e.bridge === 'flow' && e.type === 'hello' && e.clientId === 'mux_f1');
    await waitFor((e) => e.bridge === 'gemini' && e.type === 'hello' && e.clientId === 'mux_g1');
    assert.equal(flowBridge.getStatus().canInvoke, true, 'mux stream registers Flow client');
    assert.equal(geminiBridge.getStatus().canInvoke, true, 'mux stream registers Gemini client');

    const fJob = await flowBridge.generateFlow({ mode: 'image', prompt: 'mux flow job', cwd: os.tmpdir(), wait: false });
    const gJob = await geminiBridge.runGemini({ prompt: 'mux gemini job', wait: false });
    await waitFor((e) => e.bridge === 'flow' && e.type === 'job' && e.jobId === fJob.jobId);
    await waitFor((e) => e.bridge === 'gemini' && e.type === 'job' && e.jobId === gJob.jobId);

    const hb = await fetch(`http://127.0.0.1:${port}/api/bridges/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        flow: { clientId: 'mux_f1', flowMounted: true },
        gemini: { clientId: 'mux_g1', geminiMounted: true },
      }),
    }).then((r) => r.json());
    assert.equal(hb.ok, true, 'single mux heartbeat updates both bridges');
    assert.equal(hb.flow.busy, true, 'mux heartbeat returns Flow busy state');
    assert.equal(hb.gemini.busy, true, 'mux heartbeat returns Gemini busy state');

    await fetch(`http://127.0.0.1:${port}/api/bridges/bye?flowClientId=mux_f1&geminiClientId=mux_g1`, { method: 'POST' });
    assert.equal(flowBridge.getStatus().canInvoke, false, 'mux bye disconnects Flow client');
    assert.equal(geminiBridge.getStatus().canInvoke, false, 'mux bye disconnects Gemini client');

    // Disconnect grace timer reschedules on recent HTTP activity and cleanly fails once truly idle (no orphaned job leak)
    const { createBridgeCore } = await import('../../lib/apps/bridges/bridge-core.mjs');
    const graceCore = createBridgeCore({
      sseDisconnectGraceMs: 1200,
      disconnectError: 'grace expired',
    });
    const fakeEntry = graceCore.registerClient({ clientId: 'gc_grace_1', extReady: true, embedV: 1 }, () => {});
    let finishedRes = null;
    graceCore.jobs.set('job_grace_1', {
      jobId: 'job_grace_1',
      clientId: 'gc_grace_1',
      lastActivityAt: Date.now(),
      finish(res) {
        finishedRes = res;
        graceCore.jobs.delete('job_grace_1');
      },
    });
    graceCore.unregisterClient(fakeEntry);
    // Mid-grace HTTP activity extends the timer instead of letting it drop the job unmonitored
    await new Promise((r) => setTimeout(r, 400));
    const liveJob = graceCore.jobs.get('job_grace_1');
    if (liveJob) liveJob.lastActivityAt = Date.now();
    assert.equal(finishedRes, null, 'job survives while within disconnect grace window');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(finishedRes?.status, 'client_disconnected', 'disconnect grace reschedules and cleanly fails once HTTP activity stops');
    graceCore.closeAll();
  } finally {
    sseClient?.close();
    flowBridge.closeAll();
    geminiBridge.closeAll();
    srv.close();
  }
  console.log('[smoke] multiplexed Flow + Gemini bridge stream checks passed');
}

export function runGoogleUltraLedgerAndSidebarChecks() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ultra-ledger-'));
  try {
    const ledgerFile = path.join(tmpDir, 'token-usage.json');
    const ledger = createTokenLedger(makeTokenLedgerDeps(ledgerFile));
    const now = Date.now();
    ledger.recordTokenUsage({
      id: 'agy-1',
      sessionId: 's2',
      model: 'gemini-4-neon',
      ts: now,
      usage: { inputTokens: 200, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 100 },
    });
    const stats = ledger.buildGatewayUsageStats([]);
    assert.equal(stats.googleUltra, undefined, 'retired googleUltra bucket is no longer emitted');
    assert.equal(stats.antigravity.totalTokens, 300, 'bare Antigravity model counted under antigravity bucket');
    assert.equal(stats.antigravity.monthTokens, 300, 'antigravity monthTokens aggregates current month usage');
    assert.equal(stats.antigravity.todayTokens, 300, 'antigravity todayTokens aggregates today usage');
    const todayBar = stats.daily[stats.daily.length - 1];
    assert.equal(todayBar.googleUltraTokens, undefined, 'daily chart no longer emits retired googleUltraTokens');
    assert.equal(todayBar.antigravityTokens, 300, 'daily chart tracks antigravityTokens');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
  console.log('[smoke] Google AI Ultra ledger checks passed');
}

/**
 * Chrome 内嵌扩展（extensions/gemini-embed/）离线运行态行为验证：
 * 在独立 VM 沙箱里真实执行 auth-guard.js、shared.js、flow-main-bridge.js，不碰外网。
 */
export async function runEmbedExtensionOfflineRuntimeChecks() {
  const extDir = path.join(ROOT_DIR, 'extensions', 'gemini-embed');
  const authGuardSrc = fs.readFileSync(path.join(extDir, 'auth-guard.js'), 'utf8');
  const sharedSrc = fs.readFileSync(path.join(extDir, 'shared.js'), 'utf8');
  const flowMainSrc = fs.readFileSync(path.join(extDir, 'flow-main-bridge.js'), 'utf8');

  // 1) auth-guard.js：403 拦截上报、来源白名单隔离、OneBar 切账号链接弹窗接管
  const runAuthGuardScenario = ({ href, ancestorOrigins, title = '', bodyText = '', referrer = '' }) => {
    const u = new URL(href);
    const posted = [];
    const docListeners = new Map();
    const winListeners = new Map();
    class FakeElement {
      constructor(attrs = {}) { this._attrs = attrs; }
      getAttribute(k) { return this._attrs[k] ?? null; }
      closest(sel) { return sel.includes('a[href]') && this._attrs.href ? this : null; }
    }
    const topObj = { postMessage(msg, targetOrigin) { posted.push({ msg, targetOrigin }); } };
    const win = {
      top: topObj,
      location: { href: u.href, hostname: u.hostname, pathname: u.pathname, origin: u.origin, ancestorOrigins },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
    };
    const doc = {
      readyState: 'complete',
      title,
      referrer,
      body: { innerText: bodyText },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
    };
    const ctx = vm.createContext({
      window: win,
      document: doc,
      Element: FakeElement,
      URL,
      Set,
      Date,
      setTimeout: () => 0,
      clearTimeout: () => {},
      console,
    });
    vm.runInContext(authGuardSrc, ctx, { filename: 'auth-guard.js' });
    return {
      posted,
      clickAnchor(hrefAttr) {
        let prevented = false;
        let stopped = false;
        const target = new FakeElement({ href: hrefAttr });
        const ev = {
          target,
          preventDefault() { prevented = true; },
          stopPropagation() { stopped = true; },
          stopImmediatePropagation() { stopped = true; },
        };
        for (const fn of docListeners.get('click') || []) fn(ev);
        return { prevented, stopped };
      },
    };
  };

  const geminiBlocked = runAuthGuardScenario({
    href: 'https://accounts.google.com/v3/signin?continue=https%3A%2F%2Fgemini.google.com%2Fapp',
    ancestorOrigins: ['http://127.0.0.1:7791'],
    title: 'Error 403 (Forbidden)!!1',
    bodyText: "403. That's an error. You do not have access to this page.",
  });
  assert.equal(geminiBlocked.posted.length, 1, 'auth-guard emits auth-blocked once on Google 403 inside trusted Kim OS origin');
  assert.equal(geminiBlocked.posted[0].targetOrigin, 'http://127.0.0.1:7791', 'postMessage targets exact trusted Kim OS top origin');
  assert.equal(geminiBlocked.posted[0].msg.source, 'agy-gemini-embed', 'detects gemini target from continue URL');
  assert.equal(geminiBlocked.posted[0].msg.action, 'auth-blocked', 'emits auth-blocked action');

  const flowBlocked = runAuthGuardScenario({
    href: 'https://labs.google/fx/api/auth/signin',
    ancestorOrigins: ['http://localhost:7791'],
    title: '403 Forbidden',
    bodyText: 'refused to connect',
  });
  assert.equal(flowBlocked.posted.length, 1, 'auth-guard emits auth-blocked on labs.google /fx/api/auth 403');
  assert.equal(flowBlocked.posted[0].msg.source, 'agy-flow-embed', 'detects flow target for labs.google');

  const normalPage = runAuthGuardScenario({
    href: 'https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Fgemini.google.com%2Fapp',
    ancestorOrigins: ['http://127.0.0.1:7791'],
    title: 'Sign in - Google Accounts',
    bodyText: 'Choose an account to continue to Gemini',
  });
  assert.equal(normalPage.posted.length, 0, 'normal non-403 accounts page does not falsely emit auth-blocked');
  const clickRes = normalPage.clickAnchor('https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Fgemini.google.com%2Fapp');
  assert.equal(clickRes.prevented && clickRes.stopped, true, 'auth-guard intercepts account-switch link click before iframe navigates');
  assert.equal(normalPage.posted.length, 1, 'intercepted click notifies top window');
  assert.equal(normalPage.posted[0].msg.action, 'open-auth-popup', 'intercepted click requests top-level open-auth-popup');
  assert.equal(normalPage.posted[0].msg.source, 'agy-gemini-embed', 'intercepted Gemini link routes to agy-gemini-embed');

  const untrustedHost = runAuthGuardScenario({
    href: 'https://accounts.google.com/v3/signin',
    ancestorOrigins: ['https://evil.example'],
    title: 'Error 403',
    bodyText: "403. That's an error.",
  });
  assert.equal(untrustedHost.posted.length, 0, 'auth-guard stays completely silent under untrusted ancestorOrigins');

  // 2) shared.js：来源信任校验、快捷键匹配、消息路由 ping/ack/cancel 与 requestStage 往返
  {
    const posted = [];
    const winListeners = new Map();
    const parentObj = { postMessage(msg, targetOrigin) { posted.push({ msg, targetOrigin }); } };
    const win = {
      parent: parentObj,
      location: { href: 'https://gemini.google.com/app', ancestorOrigins: ['http://127.0.0.1:7791'] },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      setInterval: () => 1,
    };
    const sharedCtx = vm.createContext({
      window: win,
      document: { documentElement: { dataset: {}, dispatchEvent: () => {} } },
      Element: class {},
      Event: class { constructor(t) { this.type = t; } },
      globalThis: {},
      setTimeout,
      clearTimeout,
      clearInterval: () => {},
      Date,
      Math,
      Set,
      Map,
      Promise,
      console,
    });
    sharedCtx.globalThis = sharedCtx;
    vm.runInContext(sharedSrc, sharedCtx, { filename: 'shared.js' });
    const sh = sharedCtx.__agyEmbedShared;
    assert.ok(sh && typeof sh.bindEmbedMessageRouter === 'function', 'shared.js exports __agyEmbedShared helpers');
    assert.equal(sh.isAllowedParentOrigin('http://127.0.0.1:7791'), true, 'trusts exact matching Kim OS parent origin');
    assert.equal(sh.isAllowedParentOrigin('https://evil.example'), false, 'rejects untrusted parent origin');
    assert.equal(sh.eventMatchesCombo({ ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, key: 'K', code: 'KeyK' }, 'Ctrl+Shift+K'), true, 'eventMatchesCombo matches modifier + letter combo');
    assert.equal(sh.eventMatchesCombo({ ctrlKey: false, shiftKey: true, altKey: false, metaKey: false, key: 'K', code: 'KeyK' }, 'Ctrl+Shift+K'), false, 'eventMatchesCombo rejects missing modifier');

    const pendingAcks = new Map();
    const activeCancels = new Map();
    const startedJobs = [];
    let cancelled = false;
    activeCancels.set('job-cancel-1', () => { cancelled = true; });
    sh.bindEmbedMessageRouter({
      source: 'agy-gemini-embed',
      pendingClickStageAcks: pendingAcks,
      activeJobCancels: activeCancels,
      jobs: { runDemo: (jobId, payload) => startedJobs.push({ jobId, payload }) },
    });
    const emitMsg = (event) => {
      for (const fn of winListeners.get('message') || []) fn(event);
    };

    // Untrusted origin ignored
    emitMsg({ source: parentObj, origin: 'https://evil.example', data: { source: 'agy-gemini-embed', action: 'ping' } });
    assert.equal(posted.length, 0, 'message router drops messages from untrusted origins');

    // Trusted ping -> ready
    emitMsg({ source: parentObj, origin: 'http://127.0.0.1:7791', data: { source: 'agy-gemini-embed', action: 'ping' } });
    assert.equal(posted.length, 1, 'trusted ping posts ready ack');
    assert.equal(posted[0].msg.action, 'ready', 'ping replies with action=ready');

    // Trusted bridge-job & bridge-cancel
    emitMsg({ source: parentObj, origin: 'http://127.0.0.1:7791', data: { source: 'agy-gemini-embed', action: 'bridge-job', jobId: 'j1', jobAction: 'runDemo', payload: { prompt: 'hi' } } });
    assert.deepEqual(startedJobs, [{ jobId: 'j1', payload: { prompt: 'hi' } }], 'bridge-job dispatches to registered handler');
    emitMsg({ source: parentObj, origin: 'http://127.0.0.1:7791', data: { source: 'agy-gemini-embed', action: 'bridge-cancel', jobId: 'job-cancel-1' } });
    assert.equal(cancelled, true, 'bridge-cancel invokes active job cancel callback');

    // requestStage -> parent ack resolves with rect
    const helpers = sh.createTrustedBridgeHelpers({ source: 'agy-gemini-embed', actionType: 'trusted', prefix: 'gem', pendingAcks });
    const stagePromise = helpers.requestStage(true);
    const stageReq = posted[posted.length - 1]?.msg;
    assert.equal(stageReq?.action, 'bridge-click-stage', 'requestStage posts bridge-click-stage to parent');
    emitMsg({
      source: parentObj,
      origin: 'http://127.0.0.1:7791',
      data: { source: 'agy-gemini-embed', action: 'bridge-click-stage-ack', reqId: stageReq.reqId, ok: true, rect: { left: 10, top: 20, width: 400, height: 300 } },
    });
    const ackRes = await stagePromise;
    assert.equal(ackRes.ok, true, 'requestStage resolves cleanly when matching ack arrives');
    assert.equal(ackRes.rect.width, 400, 'requestStage preserves rect geometry from parent ack');
  }

  // 3) flow-main-bridge.js：armed 期间延迟 revokeObjectURL 防止生成图片 blob 过早失效 + 拦截 <a download> 点击
  {
    const docListeners = new Map();
    const dataset = {};
    const revokedUrls = [];
    const deferredTimers = [];
    let nativeAnchorClicks = 0;
    let blobSeq = 0;
    class FakeAnchor {
      constructor(href, download = '') { this.href = href; this.download = download; }
      getAttribute(k) { return k === 'href' ? this.href : (k === 'download' ? this.download : null); }
      hasAttribute(k) { return k === 'download' && this.download !== null; }
      click() { nativeAnchorClicks += 1; }
    }
    class FakeInput {
      click() {}
    }
    const fakeUrl = {
      createObjectURL() { blobSeq += 1; return `blob:https://flow.google.com/mock-blob-${blobSeq}`; },
      revokeObjectURL(u) { revokedUrls.push(u); },
    };
    const bridgeCtx = vm.createContext({
      window: {
        top: {},
        location: { origin: 'https://flow.google.com', href: 'https://flow.google.com/project/1' },
        fetch: null,
      },
      document: {
        documentElement: { dataset },
        addEventListener(type, fn) {
          if (!docListeners.has(type)) docListeners.set(type, []);
          docListeners.get(type).push(fn);
        },
        querySelectorAll: () => [],
      },
      URL: fakeUrl,
      HTMLAnchorElement: FakeAnchor,
      HTMLInputElement: FakeInput,
      setTimeout(fn, ms) { deferredTimers.push({ fn, ms }); return deferredTimers.length; },
      clearTimeout: () => {},
      Date,
      Math,
      Set,
      Array,
      Number,
      String,
      Boolean,
      JSON,
      console,
    });
    vm.runInContext(flowMainSrc, bridgeCtx, { filename: 'flow-main-bridge.js' });

    const callCmd = (cmd, extra = {}) => {
      const reqId = `req_${cmd}_${Date.now()}`;
      dataset.agyFlowMainReq = JSON.stringify({ reqId, cmd, ...extra });
      for (const fn of docListeners.get('agy-flow-main-req') || []) fn();
      const raw = dataset.agyFlowMainRes;
      delete dataset.agyFlowMainRes;
      const parsed = JSON.parse(raw);
      assert.equal(parsed.reqId, reqId, `flow-main-bridge response matches reqId for ${cmd}`);
      return parsed.result;
    };

    const armRes = callCmd('armDownloadCapture', { ttlMs: 30000 });
    assert.equal(armRes.ok && armRes.armed, true, 'armDownloadCapture arms interceptor');

    const blobUrl = fakeUrl.createObjectURL({ type: 'image/png', size: 128000 });
    fakeUrl.revokeObjectURL(blobUrl);
    assert.deepEqual(revokedUrls, [], 'armed URL.revokeObjectURL defers immediate revocation so capture succeeds');
    assert.equal(deferredTimers.length, 1, 'deferred revoke schedules cleanup timer');

    const dlAnchor = new FakeAnchor(blobUrl, 'generated-4k.png');
    dlAnchor.click();
    assert.equal(nativeAnchorClicks, 0, 'armed <a download> click is intercepted without triggering browser download');

    const checked = callCmd('checkDownloadCapture', {});
    assert.equal(checked.blobs.length, 1, 'checkDownloadCapture records armed image blob');
    assert.equal(checked.blobs[0].url, blobUrl, 'recorded blob matches created blob URL');
    assert.equal(checked.captured.length, 1, 'checkDownloadCapture records intercepted download anchor');
    assert.equal(checked.captured[0].fileName, 'generated-4k.png', 'recorded download preserves fileName');

    const disarmRes = callCmd('disarmDownloadCapture', {});
    assert.equal(disarmRes.ok, true, 'disarmDownloadCapture disarms cleanly');

    const postUrl = fakeUrl.createObjectURL({ type: 'image/png', size: 128000 });
    fakeUrl.revokeObjectURL(postUrl);
    assert.deepEqual(revokedUrls, [postUrl], 'after disarm, URL.revokeObjectURL passes straight through to native revoke');
  }

  console.log('[smoke] Chrome embed extension offline runtime checks passed');
}

