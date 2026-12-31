/**
 * 工作区、收藏与 Gitee 同步测试域，由 ext-workspace.test.mjs 注册执行。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createTokenLedger } from '../../lib/token-ledger.mjs';
import { createIdeasService } from '../../lib/apps/ideas/ideas.mjs';
import { createGiteeSyncService, normalizeSyncBranch, parseGiteeRepoSlugFromUrl } from '../../lib/gitee-sync.mjs';
import { resolveMiniMaxResetAt } from '../../lib/quota-providers.mjs';
import { createProfileSyncStore } from '../../lib/profile-sync.mjs';
import { createGitWorktreeService } from '../../lib/git-worktree.mjs';
import { listMcpServerTools } from '../../lib/tool-schemas.mjs';
import { ROOT_DIR, invokeRouteHandler, makeSessionActionRoutesDeps, makeSseCaptureSet, makeTokenLedgerDeps } from './helpers.mjs';
export async function runBuiltinLazyMcpAndSkillsChecks() {
  const { createBuiltinMcpRegistry, registerGiteeRepoMcp } = await import('../../lib/mcp-builtin-tools.mjs');
  const { createSkillsService } = await import('../../lib/skills.mjs');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lazy-mcp-'));
  try {
    const wsA = path.join(tmpRoot, 'alpha-app');
    const wsB = path.join(tmpRoot, 'shop-backend');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.writeFileSync(path.join(wsB, 'package.json'), JSON.stringify({ name: 'shop-backend', description: '商城后端 API 服务' }));
    fs.writeFileSync(path.join(wsB, 'README.md'), '# 商城后端服务\n');

    const SESSIONS_DIR = path.join(tmpRoot, 'sessions');
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    const settings = {
      cwd: wsA,
      workspaces: [wsA, wsB],
      workspaceNames: { [wsB.toLowerCase()]: '商城后端' },
      hiddenWorkspaces: [],
      mcpServers: [],
    };
    const validCwd = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

    // 1. Skills discovery includes built-in skills in .agents/skills (natively discovered by agy & kimi in ROOT_DIR)
    const skSvc = createSkillsService({ ROOT_DIR, settings, validCwd });
    const scannedSkills = skSvc.scanSkills(wsA);
    const skNames = new Set(scannedSkills.map((x) => x.name));
    assert.ok(skNames.has('doc-discipline'), 'doc-discipline skill discovered');
    assert.ok(skNames.has('plain-language-reply'), 'plain-language-reply skill discovered');
    const plainSkillItem = scannedSkills.find((x) => x.name === 'plain-language-reply');
    assert.equal(plainSkillItem?.readBeforeReply, true, 'plain-language-reply carries generic read_before_reply flag');
    assert.equal(scannedSkills.find((x) => x.name === 'doc-discipline')?.readBeforeReply, false, 'other skills keep readBeforeReply false');
    const rootScanned = skSvc.scanSkills(ROOT_DIR);
    const rootDocSkill = rootScanned.find((x) => x.name === 'doc-discipline');
    assert.deepEqual(rootDocSkill?.nativeHarnesses, ['agy', 'kimi'], '.agents/skills in repo root is natively discovered by both agy and kimi');

    // 2. Builtin MCP registry (gitee-repo)
    const builtinMcp = createBuiltinMcpRegistry();
    registerGiteeRepoMcp({
      builtinMcp,
      settings,
      saveSettings: () => {},
      validCwd,
    });

    assert.equal(builtinMcp.hasEnabledTools(), true, 'builtin MCP registry activates when gitee-repo is enabled');
    const giteeTools = builtinMcp.listTools();
    assert.ok(giteeTools.some((t) => t.name === 'gitee_repo') && giteeTools.some((t) => t.name === 'gitee_clone'), 'gitee-repo exposes gitee_repo and gitee_clone');
    const giteeStatusCall = await builtinMcp.callTool({
      tool: 'gitee_repo',
      args: { action: 'status' },
      context: { cwd: wsA, session: { id: 'src-session', cwd: wsA } },
    });
    const giteeStatusData = JSON.parse(giteeStatusCall.output);
    assert.ok(giteeStatusData.ok && typeof giteeStatusData.configured === 'boolean', 'gitee_repo status works through builtin MCP registry');

    // 3. buildUserNotes: 反重力与 Kimi 均原生加载工作区 AGENTS.md，跳过重复注入；buildProjectAgentsNote 仍保留去 BOM 与超长截断能力
    const { createPromptMcpBuilder } = await import('../../lib/prompt-mcp-builder.mjs');
    const baseBuilder = createPromptMcpBuilder({
      ROOT_DIR: path.resolve(import.meta.dirname || '.', '..', '..'),
      CFG: { port: 0 },
      settings,
      log: () => {},
      validCwd,
      getWorkspacePref: () => null,
      listCustomModels: () => [],
      getScanSkills: () => null,
      getMcpPool: () => null,
    });
    const baseNotes = baseBuilder.buildUserNotes(false, { cwd: wsA, harness: 'agy' });
    assert.ok(!baseNotes.includes('[项目工程规范（AGENTS.md）]'), 'workspace without AGENTS.md injects no project agents note');
    const wsAgentsDir = path.join(tmpRoot, 'ws-with-agents');
    fs.mkdirSync(wsAgentsDir, { recursive: true });
    fs.writeFileSync(path.join(wsAgentsDir, 'AGENTS.md'), '\uFEFF# 工程规范\n- 禁止重复造轮子\n', 'utf8');
    const agentsBuilder = createPromptMcpBuilder({
      ROOT_DIR: path.resolve(import.meta.dirname || '.', '..', '..'),
      CFG: { port: 0 },
      settings: { ...settings, workspaces: [wsAgentsDir] },
      log: () => {},
      validCwd,
      getWorkspacePref: () => ({ systemPrompt: '用户自定义补充规则' }),
      listCustomModels: () => [],
      getScanSkills: () => null,
      getMcpPool: () => null,
    });
    const agyAgentsNotes = agentsBuilder.buildUserNotes(false, { cwd: wsAgentsDir, harness: 'agy' });
    assert.ok(!agyAgentsNotes.includes('[项目工程规范（AGENTS.md）]'), 'agy natively loads AGENTS.md and skips duplicate injection');
    assert.ok(agyAgentsNotes.includes('[工作区专属规则]\n用户自定义补充规则'), 'per-workspace custom systemPrompt still injected under agy');
    const kimiAgentsNotes = agentsBuilder.buildUserNotes(false, { cwd: wsAgentsDir, harness: 'kimi' });
    assert.ok(!kimiAgentsNotes.includes('[项目工程规范（AGENTS.md）]'), 'kimi natively loads AGENTS.md and skips duplicate injection');
    const directAgentsNote = agentsBuilder.buildProjectAgentsNote(wsAgentsDir);
    assert.ok(directAgentsNote.includes('[项目工程规范（AGENTS.md）]\n# 工程规范\n- 禁止重复造轮子'), 'buildProjectAgentsNote strips UTF-8 BOM cleanly');
    assert.ok(!directAgentsNote.includes('\uFEFF'), 'BOM stripped from direct AGENTS.md note');
    const subAgentsNotes = agentsBuilder.buildUserNotes(false, { cwd: wsAgentsDir, harness: 'agy', isSubagent: true });
    assert.ok(!subAgentsNotes.includes('[项目工程规范（AGENTS.md）]'), 'subagent skips workspace AGENTS.md');
    fs.writeFileSync(path.join(wsAgentsDir, 'AGENTS.md'), 'A'.repeat(4500), 'utf8');
    const truncatedAgentsNotes = agentsBuilder.buildProjectAgentsNote(wsAgentsDir);
    assert.ok(truncatedAgentsNotes.includes('内容已截断'), 'oversized AGENTS.md is truncated cleanly');
    const repoAgentsPath = path.resolve(import.meta.dirname || '.', '..', '..', 'AGENTS.md');
    const repoAgentsBuf = fs.readFileSync(repoAgentsPath);
    assert.ok(!(repoAgentsBuf[0] === 0xef && repoAgentsBuf[1] === 0xbb && repoAgentsBuf[2] === 0xbf), 'repo AGENTS.md has no UTF-8 BOM');
    assert.ok(repoAgentsBuf.toString('utf8').trim().length > 100 && repoAgentsBuf.toString('utf8').trim().length <= 4000, 'repo AGENTS.md stays concise under 4000 chars');

    // 7. 通用「收尾前读取」标记：任意技能标 read_before_reply 都会被提醒，不按技能名写死
    const fakeSkills = [
      { name: 'plain-language-reply', description: '收尾用', path: 'C:/x/plain/SKILL.md', enabled: true, readBeforeReply: true },
      { name: 'doc-discipline', description: '文档', path: 'C:/x/doc/SKILL.md', enabled: true, readBeforeReply: false },
    ];
    const taggedBuilder = createPromptMcpBuilder({
      ROOT_DIR: path.resolve(import.meta.dirname || '.', '..', '..'),
      CFG: { port: 0 },
      settings,
      log: () => {},
      validCwd,
      getWorkspacePref: () => null,
      listCustomModels: () => [],
      getScanSkills: () => () => fakeSkills,
      getMcpPool: () => null,
    });
    const taggedNote = taggedBuilder.buildEnabledSkillsNote(wsA, { harness: 'agy' });
    assert.ok(taggedNote.includes('标有「收尾前读取」的技能（plain-language-reply）'), 'generic late-read hint lists tagged skills');
    const untaggedBuilder = createPromptMcpBuilder({
      ROOT_DIR: path.resolve(import.meta.dirname || '.', '..', '..'),
      CFG: { port: 0 },
      settings,
      log: () => {},
      validCwd,
      getWorkspacePref: () => null,
      listCustomModels: () => [],
      getScanSkills: () => () => fakeSkills.map((sk) => ({ ...sk, readBeforeReply: false })),
      getMcpPool: () => null,
    });
    assert.ok(!untaggedBuilder.buildEnabledSkillsNote(wsA, { harness: 'agy' }).includes('收尾前读取'), 'no late-read hint when no skill is tagged');
    console.log('[smoke] builtin lazy MCP (gitee-repo) + skills checks passed');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}


export async function runWorkspaceUsageAndIdeasChecks() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ws-ideas-'));
  try {
    const wsAlpha = path.join(tmpRoot, 'alpha-app');
    const wsBeta = path.join(tmpRoot, 'beta-service');
    fs.mkdirSync(wsAlpha, { recursive: true });
    fs.mkdirSync(wsBeta, { recursive: true });

    // 1. Per-workspace independent token consumption tracking
    const ledgerFile = path.join(tmpRoot, 'token-ledger.json');
    const panelSessions = new Map([
      ['s-alpha', { id: 's-alpha', cwd: wsAlpha, title: 'Alpha 任务' }],
      ['s-beta', { id: 's-beta', cwd: wsBeta, title: 'Beta 任务' }],
    ]);
    const ledger = createTokenLedger({
      tokenLedgerFile: ledgerFile,
      settings: {
        cwd: wsAlpha,
        workspaceNames: { [wsAlpha]: '主工作台' },
      },
      panelSessions,
      log: () => {},
    });
    const now = Date.now();
    ledger.recordTokenUsage({
      id: 'rec-alpha-1',
      sessionId: 's-alpha',
      cwd: wsAlpha,
      model: 'gemini-4-hydrogen',
      usage: { inputTokens: 1200, outputTokens: 300, cachedReadTokens: 100 },
      ts: now,
    });
    // Record without explicit cwd should resolve from panelSessions
    ledger.recordTokenUsage({
      id: 'rec-beta-1',
      sessionId: 's-beta',
      model: 'k3.1-pro',
      usage: { inputTokens: 500, outputTokens: 200 },
      ts: now,
    });
    const stats = ledger.buildGatewayUsageStats();
    assert.equal(stats.byWorkspace.length, 2, 'gateway usage stats separates records into 2 workspaces');
    assert.equal(stats.byWorkspace[0].name, '主工作台', 'top workspace uses custom display name');
    assert.equal(stats.byWorkspace[0].totalTokens, 1600, 'alpha workspace totals match');
    assert.equal(stats.byWorkspace[1].totalTokens, 700, 'beta workspace totals resolved from session cwd');

    const todayKey = stats.todayDate;
    const allRange = ledger.buildTokenUsageRange(todayKey, todayKey);
    assert.equal(allRange.totalTokens, 2300, 'unfiltered range sums all workspaces');
    assert.equal(allRange.byWorkspace.length, 2, 'unfiltered range exposes per-workspace breakdown');
    const betaOnly = ledger.buildTokenUsageRange(todayKey, todayKey, { workspace: wsBeta });
    assert.equal(betaOnly.totalTokens, 700, 'workspace-filtered range isolates beta workspace consumption');
    assert.equal(betaOnly.byWorkspace.length, 2, 'workspace-filtered range keeps full breakdown list for switcher');

    // 1b. 旧记录没存 cwd 时：回填 / 删除前固化，删会话后仍能归属到原工作区
    // 模拟旧版账本写入：当时会话查不到，记录里没有 cwd
    panelSessions.delete('s-alpha');
    ledger.recordTokenUsage({
      id: 'rec-legacy-alpha',
      sessionId: 's-alpha',
      model: 'gemini-4-hydrogen',
      usage: { inputTokens: 100, outputTokens: 50 },
      ts: now,
    });
    panelSessions.set('s-alpha', { id: 's-alpha', cwd: wsAlpha, title: 'Alpha 任务' });
    assert.equal(ledger.backfillMissingRecordCwds(), 1, 'backfill fills missing cwd once');
    assert.equal(ledger.backfillMissingRecordCwds(), 0, 'backfill is idempotent');
    const afterBackfill = ledger.buildGatewayUsageStats();
    assert.equal(afterBackfill.byWorkspace.length, 2, 'backfilled record merges into its workspace (no unassigned bucket)');
    assert.equal(afterBackfill.byWorkspace.find((w) => w.name === '主工作台').totalTokens, 1750, 'backfilled record counted into alpha workspace');
    // 模拟删工作区/删会话：面板会话没了，归属仍留在记录里
    panelSessions.delete('s-alpha');
    panelSessions.delete('s-beta');
    const afterDelete = ledger.buildGatewayUsageStats();
    assert.equal(afterDelete.byWorkspace.length, 2, 'records stay attributed after sessions are deleted');
    assert.equal(afterDelete.byWorkspace[0].totalTokens, 1750, 'alpha total survives session deletion');
    // 已无法反推归属的旧记录：删除前用目标工作区兜底固化
    ledger.recordTokenUsage({
      id: 'rec-gone-session',
      sessionId: 's-deleted-long-ago',
      model: 'gemini-4-hydrogen',
      usage: { inputTokens: 300, outputTokens: 100 },
      ts: now,
    });
    assert.equal(ledger.buildGatewayUsageStats().byWorkspace.length, 3, 'unresolvable record lands in unassigned bucket');
    assert.equal(ledger.assignWorkspaceCwdToSessions(['s-deleted-long-ago'], wsBeta), 1, 'assignWorkspaceCwdToSessions pins orphan records before deletion');
    const afterPin = ledger.buildGatewayUsageStats();
    assert.equal(afterPin.byWorkspace.length, 2, 'pinned orphan record no longer unassigned');
    assert.equal(afterPin.byWorkspace.find((w) => w.cwd === wsBeta || w.name === 'beta-service').totalTokens, 1100, 'pinned record added to beta workspace');

    // Cloud-synced record without local cwd (keyed by workspaceName -> `name:...`) + separately reported thoughtTokens
    ledger.recordTokenUsage({
      id: 'rec-cloud-ws-1',
      sessionId: 's-cloud-mac',
      workspaceName: 'RemoteMacApp',
      model: 'gemini-4-neon',
      usage: { inputTokens: 100, outputTokens: 200, thoughtTokens: 300, totalTokens: 600 },
      ts: now,
    });
    const cloudRange = ledger.buildTokenUsageRange(todayKey, todayKey, { workspace: 'name:remotemacapp' });
    assert.equal(cloudRange.totalTokens, 600, 'name:-keyed cloud-synced workspace filters cleanly and counts separate thoughtTokens');
    assert.equal(cloudRange.outputTokens, 500, 'separately reported thoughtTokens are included in recorded outputTokens');
    // 恢复会话数据，避免影响后续 ideas 段（ideas 检查只用 wsAlpha/wsBeta 路径）
    panelSessions.set('s-alpha', { id: 's-alpha', cwd: wsAlpha, title: 'Alpha 任务' });
    panelSessions.set('s-beta', { id: 's-beta', cwd: wsBeta, title: 'Beta 任务' });

    // 2. Ideas scratchpad CRUD + workspace filter + boardRef reservation
    const ideasSvc = createIdeasService({
      DATA_DIR: tmpRoot,
      settings: { cwd: wsAlpha, workspaceNames: { [wsAlpha]: '主工作台' } },
      log: () => {},
    });
    const r1 = ideasSvc.createIdea({
      note: '把工作区消耗占比放进账户看板',
      quote: '每项目独立检测',
      cwd: wsAlpha,
      sessionId: 's-alpha',
      sessionTitle: 'Alpha 任务',
      tags: ['telemetry'],
      boardRef: { provider: 'kanban-v1', cardId: 'card-42' },
    });
    const r2 = ideasSvc.createIdea({
      note: '检查 beta 接口超时',
      cwd: wsBeta,
      pinned: true,
    });
    assert.equal(r1.ok, true, 'createIdea succeeds for alpha idea');
    assert.equal(r2.ok, true, 'createIdea succeeds for beta idea');
    const i1 = r1.item;
    const i2 = r2.item;
    assert.equal(i1.workspaceName, '主工作台', 'idea inherits custom workspace display name');
    assert.deepEqual(i1.boardRef, { provider: 'kanban-v1', cardId: 'card-42' }, 'idea preserves boardRef for future Kanban linkage');
    assert.equal(ideasSvc.listIdeas({ cwd: wsAlpha }).length, 1, 'workspace filter returns only alpha ideas');
    const allList = ideasSvc.listIdeas();
    assert.equal(allList[0].id, i2.id, 'pinned idea sorts before unpinned');

    const updRes = ideasSvc.updateIdea(i1.id, { status: 'done', note: '已完成第一版' });
    assert.equal(updRes.ok, true, 'updateIdea returns ok');
    assert.equal(updRes.item.status, 'done', 'updateIdea toggles status to done');
    assert.ok(updRes.item.completedAt > 0, 'done idea records completedAt timestamp');
    assert.equal(ideasSvc.listIdeas({ status: 'open' }).length, 1, 'status filter separates open vs done');

    // Soft-delete moves pinned open item to deleted history without hard removal
    const softDelRes = ideasSvc.updateIdea(i2.id, { status: 'deleted' });
    assert.equal(softDelRes.ok, true, 'soft-delete via status=deleted succeeds');
    assert.equal(softDelRes.item.status, 'deleted', 'soft-deleted idea has status=deleted');
    assert.equal(softDelRes.item.pinned, false, 'soft-deleted idea clears pinned flag');
    assert.ok(softDelRes.item.deletedAt > 0, 'soft-deleted idea records deletedAt timestamp');
    assert.equal(ideasSvc.listIdeas({ status: 'history' }).length, 2, 'history filter returns both done and deleted ideas');
    assert.equal(ideasSvc.listIdeas({ status: 'deleted' }).length, 1, 'deleted filter isolates deleted ideas');
    assert.equal(ideasSvc.listIdeas({ status: 'done' }).length, 1, 'done filter isolates completed ideas');
    assert.deepEqual(ideasSvc.stats(), { total: 2, open: 0, done: 1, deleted: 1 }, 'stats reports open/done/deleted counts');

    // Restore from deleted returns to open
    const restoreRes = ideasSvc.updateIdea(i2.id, { status: 'open' });
    assert.equal(restoreRes.ok, true, 'restore from deleted succeeds');
    assert.equal(restoreRes.item.deletedAt, 0, 'restored idea clears deletedAt');
    assert.equal(ideasSvc.listIdeas({ status: 'open' }).length, 1, 'restored idea appears in open list');

    assert.equal(ideasSvc.deleteIdea(i2.id).ok, true, 'deleteIdea permanently removes item cleanly');
    assert.equal(ideasSvc.stats().total, 1, 'stats reflects remaining idea count');

    // Image-only favorite + media persistence + orphan cleanup
    const samplePngB64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ]).toString('base64');
    const imgOnlyRes = ideasSvc.createIdea({
      cwd: wsAlpha,
      images: [{ name: 'clip.png', mimeType: 'image/png', data: samplePngB64 }],
    });
    assert.equal(imgOnlyRes.ok, true, 'image-only favorite can be created without text');
    assert.equal(imgOnlyRes.item.images.length, 1, 'created favorite persists 1 image metadata entry');
    const savedFile = imgOnlyRes.item.images[0].file;
    assert.ok(imgOnlyRes.item.images[0].url.startsWith('/api/ideas/media/'), 'image exposes media URL');
    const resolvedMedia = ideasSvc.resolveMediaFile(savedFile);
    assert.ok(resolvedMedia && fs.existsSync(resolvedMedia.absPath), 'resolveMediaFile locates saved image on disk');
    assert.equal(ideasSvc.resolveMediaFile('../ideas.json'), null, 'resolveMediaFile blocks path traversal');

    // Verify persistence reload from disk (includes image metadata)
    const reloaded = createIdeasService({ DATA_DIR: tmpRoot, settings: { cwd: wsAlpha }, log: () => {} });
    assert.equal(reloaded.listIdeas().length, 2, 'ideas persist cleanly across service restarts');
    const reloadedImgItem = reloaded.listIdeas().find((x) => x.id === imgOnlyRes.item.id);
    assert.equal(reloadedImgItem?.images?.[0]?.file, savedFile, 'image metadata survives disk reload');

    // Deleting favorite cleans up orphan image file
    assert.equal(reloaded.deleteIdea(imgOnlyRes.item.id).ok, true, 'deleteIdea removes image favorite');
    assert.equal(fs.existsSync(resolvedMedia.absPath), false, 'deleting favorite cleans up orphan media file');

    // Document attachment support (ifile_*) create, resolve, reload, and orphan cleanup
    const docRes = reloaded.createIdea({
      note: '',
      files: [{
        name: 'spec-notes.txt',
        mimeType: 'text/plain',
        data: Buffer.from('mobile doc attachment test', 'utf8').toString('base64'),
      }],
      cwd: wsAlpha,
    });
    assert.equal(docRes.ok, true, 'createIdea accepts document-only favorite');
    assert.equal(docRes.item.files.length, 1, 'document metadata stored');
    assert.match(docRes.item.files[0].file, /^ifile_[a-f0-9]+\.txt$/, 'document stored with safe ifile_ prefix');
    const resolvedDoc = reloaded.resolveMediaFile(docRes.item.files[0].file);
    assert.ok(resolvedDoc && resolvedDoc.isDocument && fs.existsSync(resolvedDoc.absPath), 'resolveMediaFile resolves document attachment');
    assert.equal(reloaded.deleteIdea(docRes.item.id).ok, true, 'deleteIdea removes document favorite');
    assert.equal(fs.existsSync(resolvedDoc.absPath), false, 'deleting favorite cleans up orphan document file');

    // Ideas data safety: corrupt main file preserves .corrupt-* and recovers from .bak
    const safetyDir = path.join(tmpRoot, 'ideas-safety');
    fs.mkdirSync(safetyDir, { recursive: true });
    const safetyLogs = [];
    const svcSafe = createIdeasService({
      DATA_DIR: safetyDir,
      settings: { cwd: wsAlpha },
      writeFileAtomicSync: (fp, content) => fs.writeFileSync(fp, content, 'utf8'),
      log: (...a) => safetyLogs.push(a.join(' ')),
    });
    const safe1 = svcSafe.createIdea({ cwd: wsAlpha, note: '备份恢复第一条' });
    const safe2 = svcSafe.createIdea({ cwd: wsAlpha, note: '备份恢复第二条' });
    assert.equal(safe1.ok && safe2.ok, true, 'safety seed ideas saved');
    const ideasFilePath = path.join(safetyDir, 'ideas.json');
    fs.writeFileSync(ideasFilePath, '{"version":1,"items":[broken-json', 'utf8');
    const svcRecovered = createIdeasService({
      DATA_DIR: safetyDir,
      settings: { cwd: wsAlpha },
      writeFileAtomicSync: (fp, content) => fs.writeFileSync(fp, content, 'utf8'),
      log: (...a) => safetyLogs.push(a.join(' ')),
    });
    assert.equal(svcRecovered.listIdeas().length, 1, 'corrupt ideas.json recovers items from ideas.json.bak');
    assert.equal(svcRecovered.listIdeas()[0].id, safe1.item.id, 'recovered backup holds last known good item');
    assert.ok(fs.readdirSync(safetyDir).some((f) => f.startsWith('ideas.json.corrupt-')), 'corrupt original preserved as .corrupt-*');
    assert.equal(fs.readFileSync(ideasFilePath, 'utf8').includes('broken-json'), true, 'loading corrupt file never overwrites it');

    // Persist failure rolls back in-memory state and returns persist_failed
    const svcFail = createIdeasService({
      DATA_DIR: safetyDir,
      settings: { cwd: wsAlpha },
      writeFileAtomicSync: () => { throw new Error('disk full'); },
      log: () => {},
    });
    const failCreate = svcFail.createIdea({
      cwd: wsAlpha,
      note: '写盘失败不应保留',
      images: [{ name: 'clip.png', mimeType: 'image/png', data: samplePngB64 }],
    });
    assert.equal(failCreate.ok, false, 'createIdea reports failure when disk write throws');
    assert.equal(failCreate.code, 'persist_failed', 'createIdea tags persist_failed');
    assert.equal(svcFail.listIdeas().length, 1, 'failed create rolls back in-memory item list');
    assert.equal(fs.readdirSync(path.join(safetyDir, 'ideas-media')).length, 0, 'failed create cleans up written media files');
    const failUpdate = svcFail.updateIdea(safe1.item.id, { note: '不应生效的修改' });
    assert.equal(failUpdate.ok, false, 'updateIdea reports failure when disk write throws');
    assert.equal(svcFail.listIdeas()[0].note, '备份恢复第一条', 'failed update rolls back item fields');
    const failDelete = svcFail.deleteIdea(safe1.item.id);
    assert.equal(failDelete.ok, false, 'deleteIdea reports failure when disk write throws');
    assert.equal(svcFail.listIdeas().length, 1, 'failed delete keeps item in list');

    // Oversize attachment is rejected with explicit error instead of silently dropped
    const oversize = svcSafe.createIdea({
      cwd: wsAlpha,
      files: [{ name: 'huge.bin', data: Buffer.alloc(20 * 1024 * 1024 + 1).toString('base64') }],
    });
    assert.equal(oversize.ok, false, 'oversize attachment is rejected');
    assert.match(oversize.error, /超过 20MB/, 'oversize attachment reports clear limit error');

    // 3. Git worktree & ProfileSync checks
    {
      // Git worktree status: merge-base isolation + UTF-8 Chinese filename + untracked subdir expansion
      const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wt-prec-'));
      try {
        execFileSync('git', ['init', '-b', 'main'], { cwd: wtBase, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: wtBase, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: wtBase, stdio: 'ignore' });
        fs.writeFileSync(path.join(wtBase, 'base.txt'), 'init\n', 'utf8');
        execFileSync('git', ['add', '.'], { cwd: wtBase, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: wtBase, stdio: 'ignore' });
        const wtSvc = createGitWorktreeService({ DATA_DIR: path.join(wtBase, '.data'), log: () => {} });
        const wtInfo = await wtSvc.createSessionWorktree({ repoCwd: wtBase, branchName: 'wt-prec-1' });
        // Advance main AFTER worktree forked -> must NOT pollute worktree diff!
        fs.writeFileSync(path.join(wtBase, 'main-only.txt'), 'main-new-commit\n', 'utf8');
        execFileSync('git', ['add', 'main-only.txt'], { cwd: wtBase, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'advance main'], { cwd: wtBase, stdio: 'ignore' });
        // Add Chinese file + nested untracked folder in worktree
        fs.writeFileSync(path.join(wtInfo.path, '中文说明.txt'), 'hello\n', 'utf8');
        fs.mkdirSync(path.join(wtInfo.path, '新目录'), { recursive: true });
        fs.writeFileSync(path.join(wtInfo.path, '新目录', 'a.txt'), 'a\n', 'utf8');
        fs.writeFileSync(path.join(wtInfo.path, '新目录', 'b.txt'), 'b\n', 'utf8');
        const wtSt = await wtSvc.getWorktreeStatus(wtInfo);
        const paths = wtSt.changedFiles.map((f) => f.path);
        assert.ok(paths.includes('中文说明.txt'), `Chinese filename unescaped cleanly (got ${JSON.stringify(paths)})`);
        assert.ok(paths.includes('新目录/a.txt') && paths.includes('新目录/b.txt'), `untracked subdir expanded with -uall (got ${JSON.stringify(paths)})`);
        assert.equal(wtSt.diffText.includes('main-only.txt'), false, 'worktree diff uses merge-base and ignores newer commits on main');
        await wtSvc.removeSessionWorktree(wtInfo, { deleteBranch: true, force: true }).catch(() => {});
      } finally {
        fs.rmSync(wtBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }

      // ProfileSync isDefaultAgentPrefs detects non-default defaultPermissionMode / translateThinking / subagentModel
      const psDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ps-def-'));
      try {
        const psCustom = createProfileSyncStore({
          DATA_DIR: psDir,
          settings: { defaultPermissionMode: 'manual', translateThinking: false, subagentModel: 'k3.1-pro' },
          DEFAULT_SETTINGS: { defaultPermissionMode: 'auto', translateThinking: true, subagentModel: '' },
          log: () => {},
        });
        const snap = psCustom.exportSyncProfile();
        assert.ok(snap.sections.agentPrefs.updatedAt > 0, 'non-default permission/translate/subagent prefs are NOT mistaken for untouched defaults');
      } finally {
        fs.rmSync(psDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }

    // Retired subagent_orchestrate stays hidden from MCP server while on-demand subagent_run remains available
    const mcpParentTools = listMcpServerTools({ noSubagents: false }).map((t) => t.name);
    assert.equal(mcpParentTools.includes('subagent_orchestrate'), false, 'MCP server hides retired subagent_orchestrate');
    assert.equal(mcpParentTools.includes('subagent_run'), true, 'MCP server retains on-demand subagent_run');

    // 4. Multi-device Gitee orphan-branch sync (ideas + media + tombstones + cross-device token ledger)
    assert.equal(normalizeSyncBranch('main'), 'sync-data', 'protected main branch is rejected for sync');
    assert.equal(normalizeSyncBranch('master'), 'sync-data', 'protected master branch is rejected for sync');
    assert.equal(normalizeSyncBranch('sync-data'), 'sync-data', 'custom sync branch passes validation');
    assert.equal(
      parseGiteeRepoSlugFromUrl('https://gitee.com/example-org/kim-os.git'),
      'example-org/kim-os',
      'parses HTTPS Gitee remote URL into owner/repo slug',
    );
    assert.equal(
      parseGiteeRepoSlugFromUrl('git@gitee.com:example-org/kim-os.git'),
      'example-org/kim-os',
      'parses SSH Gitee remote URL into owner/repo slug',
    );

    const bareRemote = path.join(tmpRoot, 'remote-bare.git');
    execFileSync('git', ['init', '--bare', bareRemote], { windowsHide: true, stdio: 'pipe' });

    const devAData = path.join(tmpRoot, 'dev-a-data');
    const devBData = path.join(tmpRoot, 'dev-b-data');
    const wsDevA = path.join(tmpRoot, 'pc-a', 'agy-work');
    const wsDevB = path.join(tmpRoot, 'pc-b', 'work-copy');
    fs.mkdirSync(devAData, { recursive: true });
    fs.mkdirSync(devBData, { recursive: true });
    fs.mkdirSync(wsDevA, { recursive: true });
    fs.mkdirSync(wsDevB, { recursive: true });

    const settingsA = {
      cwd: wsDevA,
      workspaces: [wsDevA],
      workspaceNames: { [wsDevA]: '反重力cli' },
      proxy: 'http://127.0.0.1:7897',
      agyExe: 'C:\\DeviceA\\agy.exe',
      gitee: { token: 'SECRET-TOKEN-SHARED' },
      defaultModel: 'gemini-4-neon',
      starredModels: ['gemini-4-neon'],
      disabledSkills: ['demo-skill'],
      customProviders: [{ id: 'prov-1', name: 'Kimi', type: 'openai', baseUrl: 'https://api.kimi.com/v1', apiKey: 'sk-kimi-private', headers: { Authorization: 'Bearer hdr-secret' }, models: [] }],
      openDesignAuth: { controlKey: 'vela_ctrl_synced', runtimeKey: 'sk-amr-synced', email: 'sync@example.com', updatedAt: Date.now() },
      mcpServers: [{ id: 'm1', name: 'docs-mcp', command: 'npx', args: ['-y', 'demo'], env: [{ name: 'DOCS_API_KEY', value: 'mcp-secret-42' }], enabled: true, lazy: true }],
    };
    const settingsB = {
      cwd: wsDevB,
      workspaces: [wsDevB],
      workspaceNames: { [wsDevB]: '反重力cli' },
      proxy: 'http://127.0.0.1:10808',
      agyExe: 'D:\\DeviceB\\agy.exe',
      gitee: { token: 'SECRET-TOKEN-SHARED' },
      customProviders: [],
      mcpServers: [],
    };
    const ideasA = createIdeasService({ DATA_DIR: devAData, settings: settingsA, log: () => {} });
    const ideasB = createIdeasService({ DATA_DIR: devBData, settings: settingsB, log: () => {} });
    const profileA = createProfileSyncStore({ DATA_DIR: devAData, settings: settingsA, log: () => {} });
    const profileB = createProfileSyncStore({ DATA_DIR: devBData, settings: settingsB, log: () => {} });
    profileA.updateClientPrefs({
      shortcuts: { toggleIdeas: 'Alt+1', newSession: 'Alt+N' },
      promptMenu: [{ title: '旧标题应剥离', hk: 'Alt+P', body: '全局巡检代码' }],
      uiPrefs: { theme: 'light', sendKey: 'ctrl-enter' },
    });
    const ledgerA = createTokenLedger(makeTokenLedgerDeps(path.join(devAData, 'token-usage.json'), { settings: settingsA }));
    const ledgerB = createTokenLedger(makeTokenLedgerDeps(path.join(devBData, 'token-usage.json'), { settings: settingsB }));

    const syncA = createGiteeSyncService({
      ROOT_DIR: tmpRoot,
      DATA_DIR: devAData,
      settings: settingsA,
      getIdeas: () => ideasA,
      getTokenLedger: () => ledgerA,
      getProfileSync: () => profileA,
      branch: 'sync-data',
      deviceId: 'dev-a',
      deviceName: '公司电脑',
      remoteUrlOverride: bareRemote,
      log: () => {},
    });
    const syncB = createGiteeSyncService({
      ROOT_DIR: tmpRoot,
      DATA_DIR: devBData,
      settings: settingsB,
      getIdeas: () => ideasB,
      getTokenLedger: () => ledgerB,
      getProfileSync: () => profileB,
      branch: 'sync-data',
      deviceId: 'dev-b',
      deviceName: '家里笔记本',
      remoteUrlOverride: bareRemote,
      log: () => {},
    });

    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const createdIdeaA = ideasA.createIdea({
      cwd: wsDevA,
      note: '来自公司电脑的收藏',
      images: [{ name: 'clip.png', mimeType: 'image/png', data: `data:image/png;base64,${tinyPngB64}` }],
      files: [{ name: '同步说明.md', mimeType: 'text/markdown', data: Buffer.from('# 跨设备文档同步', 'utf8').toString('base64') }],
    });
    assert.equal(createdIdeaA.ok, true, 'Device A creates idea with image');
    const syncNowTs = Date.now();
    ledgerA.recordTokenUsage({
      id: 'main:devA-sess:1',
      sessionId: 'devA-sess',
      cwd: wsDevA,
      model: 'gemini-4-neon',
      ts: syncNowTs - 1000,
      usage: { inputTokens: 1000, outputTokens: 200 },
    });

    const freshSync = createGiteeSyncService({
      ROOT_DIR: tmpRoot,
      DATA_DIR: path.join(tmpRoot, 'dev-fresh'),
      settings: {},
      remoteUrlOverride: bareRemote,
      log: () => {},
    });
    assert.ok(Array.isArray(freshSync.getTranslatePeers()), 'getTranslatePeers resolves identity cleanly on brand-new device');

    const firstPushA = await syncA.syncNow({ reason: 'test-a-1' });
    assert.equal(firstPushA.ok, true, 'Device A bootstraps orphan sync-data branch and pushes');
    assert.equal(firstPushA.summary.pushed, true, 'Device A push records commit');

    const createdIdeaB = ideasB.createIdea({ cwd: wsDevB, note: '来自家里笔记本的收藏' });
    assert.equal(createdIdeaB.ok, true, 'Device B creates its own idea');
    ledgerB.recordTokenUsage({
      id: 'main:devB-sess:1',
      sessionId: 'devB-sess',
      cwd: wsDevB,
      model: 'gemini-4-neon',
      ts: syncNowTs,
      usage: { inputTokens: 500, outputTokens: 100 },
    });

    const syncB1 = await syncB.syncNow({ reason: 'test-b-1' });
    assert.equal(syncB1.ok, true, 'Device B pulls, merges, and pushes cleanly with zero conflict');
    assert.equal(syncB1.summary.addedIdeas, 1, 'Device B receives Device A idea');
    assert.equal(syncB1.summary.copiedMedia, 2, 'Device B copies both Device A idea image and document files');
    assert.equal(syncB1.summary.addedTokenRecords, 1, 'Device B receives Device A token usage record');
    assert.equal(ideasB.listIdeas({ cwd: wsDevB }).length, 2, 'Device A idea remaps cleanly into Device B matching workspace');
    const syncedImgOnB = ideasB.listIdeas().find((x) => x.id === createdIdeaA.item.id)?.images?.[0]?.file;
    assert.ok(syncedImgOnB && ideasB.resolveMediaFile(syncedImgOnB), 'synced image file is readable on Device B');
    const syncedDocOnB = ideasB.listIdeas().find((x) => x.id === createdIdeaA.item.id)?.files?.[0]?.file;
    const docInfoB = syncedDocOnB && ideasB.resolveMediaFile(syncedDocOnB);
    assert.ok(docInfoB && fs.readFileSync(docInfoB.absPath, 'utf8').includes('跨设备文档同步'), 'synced document file is readable on Device B');
    const statsB = ledgerB.buildGatewayUsageStats([]);
    assert.equal(statsB.totalTokens, 1800, 'Device B combines both devices tokens with zero duplication');
    assert.equal(statsB.byWorkspace.length, 1, 'same-named workspaces across devices unify into one workspace bucket');
    assert.equal(statsB.byWorkspace[0].name, '反重力cli', 'unified workspace retains display name');

    // Device A pulls Device B changes
    const syncA2 = await syncA.syncNow({ reason: 'test-a-2' });
    assert.equal(syncA2.ok, true, 'Device A pulls Device B updates');
    assert.equal(syncA2.summary.addedIdeas, 1, 'Device A receives Device B idea');
    assert.equal(syncA2.summary.addedTokenRecords, 1, 'Device A receives Device B token usage record');
    assert.equal(ledgerA.buildGatewayUsageStats([]).totalTokens, 1800, 'Device A totals match Device B exactly');
    assert.equal(syncA2.status.devices.length, 2, 'sync status reports both connected devices');

    // Hard delete on Device B propagates via tombstone without resurrecting on Device A
    const delB = ideasB.deleteIdea(createdIdeaA.item.id);
    assert.equal(delB.ok, true, 'Device B hard-deletes synced idea');
    const syncB2 = await syncB.syncNow({ reason: 'test-b-delete' });
    assert.equal(syncB2.ok, true, 'Device B pushes deletion tombstone');
    const syncA3 = await syncA.syncNow({ reason: 'test-a-delete' });
    assert.equal(syncA3.ok, true, 'Device A pulls deletion tombstone');
    assert.equal(syncA3.summary.removedIdeas, 1, 'Device A removes tombstoned idea cleanly');
    assert.equal(ideasA.listIdeas().some((x) => x.id === createdIdeaA.item.id), false, 'deleted idea does not resurrect');

    // Verify full profile sync (shortcuts, prompt menu, UI prefs, agent settings, providers, MCP) & machine-local isolation
    assert.equal(profileB.getClientPrefs().shortcuts.data.toggleIdeas, 'Alt+1', 'Device B inherits custom shortcuts from Device A');
    assert.equal(profileB.getClientPrefs().promptMenu.data[0]?.body, '全局巡检代码', 'Device B inherits prompt menu body from Device A');
    assert.equal(profileB.getClientPrefs().promptMenu.data[0]?.hk, 'Alt+P', 'Device B inherits prompt menu shortcut from Device A');
    assert.equal('title' in (profileB.getClientPrefs().promptMenu.data[0] || {}), false, 'Prompt menu strips legacy title field');
    assert.equal(profileB.getClientPrefs().uiPrefs.data.sendKey, 'ctrl-enter', 'Device B inherits UI preferences from Device A');
    assert.equal(settingsB.defaultModel, 'gemini-4-neon', 'Device B inherits defaultModel from Device A');
    assert.equal(settingsB.customProviders[0]?.apiKey, 'sk-kimi-private', 'Device B decrypts and inherits private customProviders');
    assert.equal(settingsB.customProviders[0]?.headers?.Authorization, 'Bearer hdr-secret', 'Device B decrypts and inherits provider headers');
    assert.equal(settingsB.openDesignAuth?.controlKey, 'vela_ctrl_synced', 'Device B decrypts and inherits Open Design console authorization');
    assert.equal(settingsB.mcpServers[0]?.name, 'docs-mcp', 'Device B inherits MCP servers');
    assert.equal(settingsB.mcpServers[0]?.env?.[0]?.value, 'mcp-secret-42', 'Device B decrypts and inherits MCP env secrets');
    assert.equal(settingsB.proxy, 'http://127.0.0.1:10808', 'Device B preserves its own local proxy');
    assert.equal(settingsB.agyExe, 'D:\\DeviceB\\agy.exe', 'Device B preserves its own local executable path');
    assert.equal(settingsB.gitee.token, 'SECRET-TOKEN-SHARED', 'Device B preserves its own Gitee token');
    const exportedProfileRaw = fs.readFileSync(path.join(syncA.SYNC_DIR, 'devices', 'dev-a', 'profile.json'), 'utf8');
    assert.equal(exportedProfileRaw.includes('SECRET-TOKEN-SHARED'), false, 'Gitee token is never exported into sync profile');
    assert.equal(exportedProfileRaw.includes('sk-kimi-private'), false, 'provider apiKey is encrypted before writing to sync profile');
    assert.equal(exportedProfileRaw.includes('hdr-secret'), false, 'provider headers are encrypted before writing to sync profile');
    assert.equal(exportedProfileRaw.includes('vela_ctrl_synced'), false, 'Open Design controlKey is encrypted before writing to sync profile');
    assert.equal(exportedProfileRaw.includes('mcp-secret-42'), false, 'MCP env secret is encrypted before writing to sync profile');
    assert.equal(exportedProfileRaw.includes('sync-enc:v1:'), true, 'sync profile uses sync-enc:v1 AES-256-GCM envelope');

    // Mismatched-token device cannot decrypt remote secrets and preserves its own local secrets cleanly
    const devCData = path.join(tmpRoot, 'dev-c-data');
    const settingsC = {
      cwd: wsDevB,
      workspaces: [wsDevB],
      gitee: { token: 'SECRET-TOKEN-OTHER' },
      customProviders: [{ id: 'prov-1', name: 'Kimi', type: 'openai', baseUrl: 'https://api.kimi.com/v1', apiKey: 'sk-local-c', models: [] }],
      mcpServers: [],
    };
    const profileC = createProfileSyncStore({ DATA_DIR: devCData, settings: settingsC, log: () => {} });
    const syncC = createGiteeSyncService({
      ROOT_DIR: tmpRoot,
      DATA_DIR: devCData,
      settings: settingsC,
      getProfileSync: () => profileC,
      branch: 'sync-data',
      deviceId: 'dev-c',
      deviceName: '外部测试机',
      remoteUrlOverride: bareRemote,
      log: () => {},
    });
    const syncC1 = await syncC.syncNow({ reason: 'test-c-wrong-token' });
    assert.equal(syncC1.ok, true, 'mismatched-token device syncs cleanly without crashing');
    assert.equal(settingsC.gitee.token, 'SECRET-TOKEN-OTHER', 'Device C preserves its own Gitee token');
    assert.equal(settingsC.customProviders[0]?.apiKey, 'sk-local-c', 'Device C retains local secret instead of leaking or overwriting with raw ciphertext');
    assert.equal(String(settingsC.customProviders[0]?.apiKey || '').startsWith('sync-enc:v1:'), false, 'raw sync-enc ciphertext never enters live settings');

    // Independent per-section edits on Device A & Device B merge without clobbering each other
    profileB.updateClientPrefs({ shortcuts: { toggleIdeas: 'Alt+1', newSession: 'Alt+Shift+N' } });
    settingsA.defaultModel = 'gemini-4-carbon';
    profileA.noteServerSettingsChanged();
    await syncB.syncNow({ reason: 'test-b-sc' });
    await syncA.syncNow({ reason: 'test-a-model' });
    await syncB.syncNow({ reason: 'test-b-final' });
    assert.equal(profileA.getClientPrefs().shortcuts.data.newSession, 'Alt+Shift+N', 'Device A receives Device B shortcut edit');
    assert.equal(settingsB.defaultModel, 'gemini-4-carbon', 'Device B receives Device A model edit without losing its shortcut edit');
    assert.equal(profileB.getClientPrefs().shortcuts.data.newSession, 'Alt+Shift+N', 'Device B retains its own shortcut edit after merge');

    // 选配中心：模块启停 + 外部插件包新增/删除跨设备同步，删除不会被另一台复活
    settingsA.disabledModules = ['office-suite'];
    profileA.noteServerSettingsChanged();
    const plugDirA = path.join(devAData, 'plugins', 'demo-plug');
    fs.mkdirSync(plugDirA, { recursive: true });
    fs.writeFileSync(path.join(plugDirA, 'plugin.json'), JSON.stringify({ name: 'demo-plug', version: '1.0.0', description: 'demo' }), 'utf8');
    const plugSyncA1 = await syncA.syncNow({ reason: 'test-a-plugin-add' });
    assert.equal(plugSyncA1.ok, true, 'Device A pushes new external plugin + module toggle');
    const plugSyncB1 = await syncB.syncNow({ reason: 'test-b-plugin-pull' });
    assert.equal(plugSyncB1.ok, true, 'Device B pulls external plugin');
    assert.ok(fs.existsSync(path.join(devBData, 'plugins', 'demo-plug', 'plugin.json')), 'external plugin pack syncs to Device B');
    assert.deepEqual(settingsB.disabledModules, ['office-suite'], 'optional module on/off state syncs to Device B');
    await syncA.syncNow({ reason: 'test-a-plugin-known' });
    await new Promise((r) => setTimeout(r, 20));
    fs.rmSync(path.join(devBData, 'plugins', 'demo-plug'), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    const plugSyncB2 = await syncB.syncNow({ reason: 'test-b-plugin-delete' });
    assert.equal(plugSyncB2.ok, true, 'Device B pushes plugin deletion tombstone');
    assert.equal(fs.existsSync(path.join(devBData, 'plugins', 'demo-plug')), false, 'deleted plugin is not resurrected on Device B by Device A copy');
    const plugSyncA2 = await syncA.syncNow({ reason: 'test-a-plugin-tomb' });
    assert.equal(plugSyncA2.ok, true, 'Device A pulls plugin tombstone');
    assert.equal(plugSyncA2.summary.removedExternalPlugins, 1, 'Device A removes tombstoned external plugin');
    assert.equal(fs.existsSync(plugDirA), false, 'external plugin deletion propagates to Device A');
    const plugSyncB3 = await syncB.syncNow({ reason: 'test-b-plugin-stable' });
    assert.equal(fs.existsSync(path.join(devBData, 'plugins', 'demo-plug')), false, 'plugin stays deleted after further syncs');
    assert.equal(plugSyncB3.ok, true);
    // Re-adding later (newer than tombstone) syncs again
    await new Promise((r) => setTimeout(r, 20));
    fs.mkdirSync(plugDirA, { recursive: true });
    fs.writeFileSync(path.join(plugDirA, 'plugin.json'), JSON.stringify({ name: 'demo-plug', version: '1.0.1', description: 'demo' }), 'utf8');
    await syncA.syncNow({ reason: 'test-a-plugin-readd' });
    await syncB.syncNow({ reason: 'test-b-plugin-readd' });
    assert.ok(fs.existsSync(path.join(devBData, 'plugins', 'demo-plug', 'plugin.json')), 're-added plugin newer than tombstone syncs again');

    // Regression: isolated mode without remoteUrlOverride must never sync to real remote Gitee repo
    const isolatedSync = createGiteeSyncService({
      ROOT_DIR,
      DATA_DIR: path.join(tmpRoot, 'dev-isolated'),
      settings: { gitee: { token: 'SECRET-ISOLATED-TOKEN' } },
      isIsolated: true,
      log: () => {},
    });
    assert.equal(isolatedSync.getStatus().ready, false, 'isolated giteeSync reports ready=false without remoteUrlOverride');
    const isoRes = await isolatedSync.syncNow({ reason: 'optional-modules' });
    assert.equal(isoRes.ok, false, 'isolated giteeSync blocks syncNow');
    assert.equal(isoRes.skipped, true, 'isolated giteeSync marks syncNow as skipped');

    console.log('[smoke] per-workspace token ledger + ideas + worktree + Gitee sync checks passed');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }

  // 5. MiniMax reset countdown precision regression
  {
    const baseNow = Date.UTC(2026, 11, 16, 10, 0, 0);
    const mm2h = resolveMiniMaxResetAt('', 7_200_000, baseNow);
    assert.equal(Date.parse(mm2h) - baseNow, 7_200_000, 'MiniMax 2h remaining ms (<1e7) stays 2h (not 83 days)');
    const mm15s = resolveMiniMaxResetAt('', 15_000, baseNow);
    assert.equal(Date.parse(mm15s) - baseNow, 15_000, 'MiniMax 15s remaining ms stays 15s');
  }

  // 6. Markdown inline & fenced triple-backtick regression checks
  const mdCode = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'engine', 'markdown.js'), 'utf8');
  const mdCtx = {
    document: { addEventListener: () => {} },
    window: {},
    navigator: {},
    activeWorkspaceCwd: () => ROOT_DIR,
    api: async () => ({}),
    toast: () => {},
  };
  mdCtx.window = mdCtx;
  vm.runInNewContext(mdCode, mdCtx);

  const inlineTripleHtml = mdCtx.md('而且绝不在没闭合的 ` ``` ` 代码块中间硬切分。\n\n### 3. 下一节');
  assert.ok(!inlineTripleHtml.includes('md-code-block'), 'inline triple-backticks must not open a fenced code block');
  assert.ok(inlineTripleHtml.includes('<code>```</code>'), 'inline triple-backticks render inside <code>');
  assert.ok(inlineTripleHtml.includes('<h3>3. 下一节</h3>'), 'headings after inline triple-backticks render as headings');

  const splitExprHtml = mdCtx.md("执行 `split('```')` 切割，\n\n### 小结");
  assert.ok(!splitExprHtml.includes('md-code-block'), 'inline split(triple-backticks) must not open a fenced code block');
  assert.ok(splitExprHtml.includes("<code>split('```')</code>"), 'multi-backtick inline parser preserves inner triple-backticks');

  const realFenceHtml = mdCtx.md('前文\n```js\nconst x = 1;\n```\n后文');
  assert.equal((realFenceHtml.match(/class="md-code-block"/g) || []).length, 1, 'line-start triple-backticks render a fenced code block');
  assert.ok(realFenceHtml.includes('<span class="md-code-lang">js</span>'), 'fenced code block preserves language label');

  const nestedFenceHtml = mdCtx.md('````markdown\n```js\nconst x = 1;\n```\n````\n结束');
  assert.equal((nestedFenceHtml.match(/class="md-code-block"/g) || []).length, 1, '4-backtick fence keeps inner 3-backtick fence intact');
  assert.ok(nestedFenceHtml.includes('<p>结束</p>'), 'text after closing 4-backtick fence resumes normal rendering');
  const mdImageHtml = mdCtx.md('![预览](https://example.com/pic.png)');
  assert.ok(mdImageHtml.includes('class="md-inline-img"') && mdImageHtml.includes('data-lightbox-src="https://example.com/pic.png"'), 'remote markdown images render into clickable lightbox images');
  const mdBareVideoHtml = mdCtx.md('视频：https://example.com/demo.mp4，请看');
  assert.ok(mdBareVideoHtml.includes('class="md-preview-link"') && mdBareVideoHtml.includes('href="https://example.com/demo.mp4"') && mdBareVideoHtml.includes('，请看'), 'bare video URLs become preview links without swallowing trailing CJK text');
  const mdDocLinkHtml = mdCtx.md('[手册](https://example.com/readme.md)');
  assert.ok(mdDocLinkHtml.includes('class="md-preview-link"') && mdDocLinkHtml.includes('href="https://example.com/readme.md"'), 'remote markdown document links route to in-app preview');
  const mdPlainLinkHtml = mdCtx.md('[doc](https://example.com/a)');
  assert.ok(!mdPlainLinkHtml.includes('md-preview-link'), 'ordinary external links keep standard new-tab behavior');
  console.log('[smoke] Markdown inline & fenced backtick parser checks passed');

  // 7. Workspace archive/restore backend route & session restore auto-unarchive contract
  const { pathToFileURL } = await import('node:url');
  const { normalizeArchivedWorkspaces } = await import(pathToFileURL(path.join(ROOT_DIR, 'lib', 'keystore-settings.mjs')).href);
  const { createWorkspaceRoutes } = await import(pathToFileURL(path.join(ROOT_DIR, 'lib', 'routes-workspaces.mjs')).href);
  const { createSessionActionRoutes } = await import(pathToFileURL(path.join(ROOT_DIR, 'lib', 'routes-session-actions.mjs')).href);

  const wsArchTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ws-arch-'));
  try {
    const wsA = path.join(wsArchTmp, 'proj-alpha');
    const wsB = path.join(wsArchTmp, 'proj-beta');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const normCheck = normalizeArchivedWorkspaces([
      wsA,
      { cwd: wsA + path.sep, archivedAt: '2026-12-16T01:00:00.000Z' },
      { cwd: wsB, archivedAt: '2026-12-16T02:00:00.000Z' },
    ]);
    assert.equal(normCheck.length, 2, 'normalizeArchivedWorkspaces deduplicates trailing slashes and casing');

    const mockSettings = {
      cwd: wsA,
      workspaces: [wsA, wsB],
      workspaceNames: {},
      workspacePrefs: {},
      hiddenWorkspaces: [],
      archivedWorkspaces: [],
    };
    const mockSessions = new Map([
      ['s-a1', { id: 's-a1', cwd: wsA, title: 'A会话1', archived: false, archivedAt: null, updatedAt: 1000 }],
      ['s-a2', { id: 's-a2', cwd: wsA, title: 'A会话2', archived: true, archivedAt: '2026-12-15T10:00:00.000Z', updatedAt: 900 }],
      ['s-b1', { id: 's-b1', cwd: wsB, title: 'B会话1', archived: false, archivedAt: null, updatedAt: 1100 }],
    ]);
    const dirtyIds = new Set();
    let settingsSaves = 0;
    let sessionsSaves = 0;
    let listNotifies = 0;

    const { handleWorkspaceRoute } = createWorkspaceRoutes({
      ROOT_DIR,
      DATA_DIR: wsArchTmp,
      SESSIONS_DIR: wsArchTmp,
      validCwd: (p) => Boolean(p && fs.existsSync(p)),
      log: () => {},
      settings: mockSettings,
      saveSettings: () => { settingsSaves += 1; },
      publicSettings: () => ({ ...mockSettings, archivedWorkspaces: normalizeArchivedWorkspaces(mockSettings.archivedWorkspaces) }),
      panelSessions: mockSessions,
      dirtySessionIds: dirtyIds,
      deletedSessionIds: new Set(),
      scheduleSaveSessions: () => { sessionsSaves += 1; },
      notifySessionsListChanged: () => { listNotifies += 1; },
      purgeAgyConversation: () => {},
      abortActiveTurn: () => {},
      isSessionTaskBusy: () => false,
      gitWorktree: null,
      stopSubagent: () => true,
    });

    const { handleSessionAction } = createSessionActionRoutes(makeSessionActionRoutesDeps({
      SESSIONS_DIR: wsArchTmp,
      validCwd: (p) => Boolean(p && fs.existsSync(p)),
      settings: mockSettings,
      saveSettings: () => { settingsSaves += 1; },
      publicSettings: () => ({ ...mockSettings, archivedWorkspaces: normalizeArchivedWorkspaces(mockSettings.archivedWorkspaces) }),
      panelSessions: mockSessions,
      dirtySessionIds: dirtyIds,
      scheduleSaveSessions: () => { sessionsSaves += 1; },
      isSessionTurnActive: () => false,
      createPanelSession: async () => null,
      summary: (s) => s,
      notifySessionsListChanged: () => { listNotifies += 1; },
      isSessionTaskBusy: () => false,
      steerSessionTurn: async () => ({}),
      launchSessionTurn: async () => {},
      evictSessionEventsIfIdle: () => {},
      resolvePlanApprovalInSession: () => false,
    }));

    const invokePost = (handler, pathname, payload, extraArgs = []) => {
      const url = new URL(`http://127.0.0.1${pathname}`);
      return invokeRouteHandler((req, res, ...args) => handler(req, res, ...args, url, pathname), {
        method: 'POST',
        url: pathname,
        body: payload,
        extraArgs,
      });
    };

    // Archive wsA together with unarchived sessions
    const rArch = await invokePost(
      (req, res, url, p) => handleWorkspaceRoute(req, res, url, p),
      '/api/workspaces/archive',
      { cwd: wsA, archived: true, archiveSessions: true },
    );
    assert.equal(rArch.status, 200);
    assert.equal(rArch.body.archived, true);
    assert.deepEqual(rArch.body.archivedSessionIds, ['s-a1'], 'only unarchived sessions in wsA get archived together');
    assert.equal(mockSessions.get('s-a1').archived, true);
    assert.equal(mockSessions.get('s-b1').archived, false, 'other workspace sessions remain untouched');
    assert.equal(mockSettings.archivedWorkspaces.length, 1);
    assert.equal(path.resolve(mockSettings.cwd).toLowerCase(), path.resolve(wsB).toLowerCase(), 'default cwd falls back to remaining active workspace');

    // Restoring a single archived session inside archived wsA auto-unarchives wsA
    const rSesRestore = await invokePost(
      (req, res, url) => handleSessionAction(req, res, url, mockSessions.get('s-a1'), 'archive'),
      '/api/session/s-a1/archive',
      { archived: false },
    );
    assert.equal(rSesRestore.status, 200);
    assert.equal(rSesRestore.body.archived, false);
    assert.equal(rSesRestore.body.unarchivedWorkspace, true, 'restoring a session in an archived workspace automatically unarchives that workspace');
    assert.equal(mockSettings.archivedWorkspaces.length, 0);

    // Archive wsA ONLY (without archiving s-a1), then restore wsA + sessions
    const rArchOnly = await invokePost(
      (req, res, url, p) => handleWorkspaceRoute(req, res, url, p),
      '/api/workspaces/archive',
      { cwd: wsA, archived: true, archiveSessions: false },
    );
    assert.equal(rArchOnly.status, 200);
    assert.deepEqual(rArchOnly.body.archivedSessionIds, [], 'archiveSessions=false keeps active sessions unarchived');
    assert.equal(mockSessions.get('s-a1').archived, false);

    const rRestoreAll = await invokePost(
      (req, res, url, p) => handleWorkspaceRoute(req, res, url, p),
      '/api/workspaces/archive',
      { cwd: wsA, archived: false, restoreSessions: true },
    );
    assert.equal(rRestoreAll.status, 200);
    assert.equal(rRestoreAll.body.archived, false);
    assert.deepEqual(rRestoreAll.body.restoredSessionIds, ['s-a2'], 'restoreSessions=true restores archived sessions in that workspace');
    assert.equal(mockSessions.get('s-a2').archived, false);
    assert.ok(settingsSaves >= 4 && sessionsSaves >= 3 && listNotifies >= 4, 'saves settings/sessions and broadcasts list changes');
  } finally {
    fs.rmSync(wsArchTmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
  console.log('[smoke] Workspace archive/restore route & session auto-unarchive checks passed');
}

