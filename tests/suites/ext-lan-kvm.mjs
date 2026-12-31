/**
 * 选配扩展（LAN KVM、桌面截屏、离线翻译队列等）测试域，由 ext-lan-kvm.test.mjs 注册执行。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createLanKvmService, generateLanKvmKey, maskSecretKey, normalizeLanKvmConfig, prioritizeLocalIpv4Addresses } from '../../lib/apps/lan-kvm/lan-kvm.mjs';
import { createLanKvmExtension } from '../../lib/extensions/lan-kvm-ext.mjs';
import { cleanWindowsOcrText, createScreenshotService, detectScreenshotTranslateTarget, normalizeScreenshotConfig, normalizeScreenshotHotkey, reflowOcrTextForTranslation } from '../../lib/apps/screenshot/screenshot.mjs';
import { createScreenshotExtension } from '../../lib/extensions/screenshot-ext.mjs';
import { createIdeasService } from '../../lib/apps/ideas/ideas.mjs';
import { createHooksAndSidecarsService } from '../../lib/hooks-sidecars.mjs';
import { createBtwService } from '../../lib/btw-service.mjs';
import { createTranslateService } from '../../lib/translate.mjs';
import {
  OPTIONAL_MODULES,
  buildOptionalModulesSnapshot,
  isHarnessModuleEnabled,
  isModuleEnabled,
  normalizeDisabledModules,
  scanExternalPlugins,
} from '../../lib/optional-modules.mjs';
import { createSkillsService } from '../../lib/skills.mjs';
import { createAppContext } from '../../lib/app-context.mjs';
import { createExtensionRegistry } from '../../lib/extension-registry.mjs';
import http from 'node:http';
import { ROOT_DIR } from './helpers.mjs';

// Generate a valid solid-white RGB PNG of arbitrary dimensions (Apple Vision requires >2px per side).
function makeSolidWhitePng(width, height) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // RGB
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height, 0xff);
  for (let y = 0; y < height; y += 1) raw[y * rowBytes] = 0;
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderOcrTextPng(outPath, lines) {
  const safePath = String(outPath).replaceAll("'", "''");
  const line1 = String(lines[0] || '').replaceAll("'", "''");
  const line2 = String(lines[1] || '').replaceAll("'", "''");
  const height = line2 ? 230 : 125;
  const secondLineCmd = line2
    ? `$g.DrawString('${line2}', $font, $brush, 28, 120);`
    : '';
  const psScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Drawing',
    `$bmp = New-Object System.Drawing.Bitmap(1080, ${height})`,
    '$g = [System.Drawing.Graphics]::FromImage($bmp)',
    '$g.Clear([System.Drawing.Color]::White)',
    '$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit',
    "$font = New-Object System.Drawing.Font('Microsoft YaHei', 40, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)",
    '$brush = [System.Drawing.Brushes]::Black',
    `$g.DrawString('${line1}', $font, $brush, 28, 26)`,
    secondLineCmd,
    `$bmp.Save('${safePath}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    '$font.Dispose()',
    '$g.Dispose()',
    '$bmp.Dispose()',
  ].filter(Boolean).join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    stdio: 'pipe',
    windowsHide: true,
    timeout: 20000,
  });
}

export async function runLanKvmExtensionChecks() {
  const key = generateLanKvmKey();
  assert.match(key, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/, 'generated LAN KVM key matches clean 4x4 format');
  assert.equal(maskSecretKey(key).includes('••••'), true, 'masked secret key hides middle segments');

  const norm = normalizeLanKvmConfig({
    enabled: false,
    deviceName: 'Desk-PC',
    secretKey: key,
    port: 24999,
    edgeMode: 'vertical',
    maxFileMb: 999,
    manualPeers: ['192.168.1.20', { host: '192.168.1.21', port: 24801 }, 'http://172.19.65.38:24800/'],
    trustedPeers: [{ deviceId: 'pc_wifi01', deviceName: 'Office-WiFi', ip: '172.20.61.121', port: 24800, pairKey: 'super-secret-pair-key' }],
  });
  assert.equal(norm.port, 24999);
  assert.equal(norm.edgeMode, 'vertical');
  assert.equal(norm.maxFileMb, 200, 'maxFileMb clamps to safe upper limit');
  assert.equal(norm.manualPeers.length, 3);
  assert.equal(norm.manualPeers[0].port, 24999);
  assert.deepEqual(norm.manualPeers[2], { host: '172.19.65.38', port: 24800 });
  assert.equal(norm.trustedPeers.length, 1);
  assert.equal(norm.trustedPeers[0].deviceId, 'pc_wifi01');

  const sortedIps = prioritizeLocalIpv4Addresses({
    'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.28.0.1' }],
    Mihomo: [{ family: 'IPv4', internal: false, address: '198.18.0.1' }],
    Tailscale: [{ family: 'IPv4', internal: false, address: '100.100.1.2' }],
    WLAN: [{ family: 'IPv4', internal: false, address: '172.19.65.38' }],
  });
  assert.equal(sortedIps[0], '172.19.65.38', 'physical LAN/Wi-Fi IP sorts ahead of virtual/VPN adapters');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lan-kvm-test-'));
  try {
    const mockSettings = { lanKvm: {} };
    let saves = 0;
    const svc = createLanKvmService({
      ROOT_DIR,
      DATA_DIR: tmpDir,
      settings: mockSettings,
      saveSettings: () => { saves += 1; },
      log: () => {},
    });
    const st0 = svc.getStatus();
    assert.equal(st0.ok, true);
    assert.equal(st0.config.enabled, false);
    assert.ok(st0.config.deviceId.startsWith('pc_'), 'auto-assigns stable machine deviceId');

    const stGen = await svc.regenerateKey();
    assert.equal(stGen.config.secretKeySet, true);
    assert.equal(stGen.config.secretKey, undefined, 'default status omits raw secretKey');
    const stReveal = svc.getStatus({ revealKey: true });
    assert.match(stReveal.config.secretKey, /^[A-Z2-9]{4}-/, 'reveal=1 exposes secretKey');

    const stLayout = svc.updateLayout({ layout: [st0.config.deviceId, 'pc_peer2'], edgeMode: 'horizontal', wrapAround: true });
    assert.deepEqual(stLayout.config.layout, [st0.config.deviceId, 'pc_peer2']);
    assert.equal(stLayout.config.wrapAround, true);
    assert.ok(saves >= 2, 'persists config and layout updates');

    // Trusted peers expose sanitized metadata without leaking pairKey, and unpair removes them cleanly
    mockSettings.lanKvm.trustedPeers = [{ deviceId: 'pc_peer2', deviceName: 'Laptop', ip: '172.20.61.121', port: 24800, pairKey: 'raw-secret-123', pairedAt: 100 }];
    const stTrust = svc.getStatus();
    assert.equal(stTrust.trustedPeers.length, 1);
    assert.equal(stTrust.trustedPeers[0].pairKey, undefined, 'status never leaks raw pairKey');
    const stUnpaired = svc.unpairPeer('pc_peer2');
    assert.equal(stUnpaired.trustedPeers.length, 0, 'unpairPeer removes trusted device');
    assert.deepEqual(stUnpaired.config.layout, [st0.config.deviceId], 'unpairPeer prunes device from layout');

    // Extension HTTP route contract check
    const ext = createLanKvmExtension();
    const ctx = createAppContext({
      ROOT_DIR,
      DATA_DIR: tmpDir,
      settings: mockSettings,
      saveSettings: () => { saves += 1; },
      log: () => {},
    });
    const inst = ext.init(ctx);
    let statusCode = 0;
    const chunks = [];
    const mockRes = {
      writableEnded: false,
      headersSent: false,
      writeHead(c) { statusCode = c; this.headersSent = true; },
      end(b) { if (b) chunks.push(Buffer.isBuffer(b) ? b : Buffer.from(String(b))); this.writableEnded = true; },
    };
    const handled = await ext.handleApiRoute(
      { method: 'GET', headers: {} },
      mockRes,
      new URL('http://127.0.0.1/api/lan-kvm/status'),
      '/api/lan-kvm/status',
      ctx,
      inst,
    );
    assert.equal(handled, true);
    assert.equal(statusCode, 200);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(parsed.ok, true);

    // On Windows with built-in csc.exe, compile and execute native encrypted protocol/crypto/clipboard self-test
    if (process.platform === 'win32' && st0.compilerReady) {
      const selfRes = await svc.runSelfTest();
      assert.equal(selfRes.ok, true, 'native C# LAN KVM agent --self-test passed');
      assert.equal(selfRes.tests, 9, 'all 9 native crypto/layout/clipboard/TCP/TLS-reuse/pre-auth-gate/discovery/RSA-pair self-tests passed');
    } else {
      console.log(`[smoke] LAN KVM native C# self-test skipped (platform=${process.platform}, compilerReady=${st0.compilerReady})`);
    }
    // Optional modules catalog & dynamic toggle state verification
    assert.ok(OPTIONAL_MODULES.length >= 7, 'optional modules catalog covers extensions & cross-device');
    assert.deepEqual(
      normalizeDisabledModules(['office-suite', 'office-suite', 'lan-kvm', 'bogus-id', 'ideas']),
      ['office-suite', 'ideas'],
      'normalizeDisabledModules deduplicates, drops invalid ids and delegates lan-kvm to lanKvm.enabled',
    );
    const modSettings = { disabledModules: ['office-suite'], lanKvm: { enabled: false } };
    assert.equal(isModuleEnabled(modSettings, 'office-suite'), false);
    assert.equal(isModuleEnabled(modSettings, 'ideas'), true);
    assert.equal(isModuleEnabled(modSettings, 'lan-kvm'), false);
    assert.equal(isHarnessModuleEnabled(modSettings, 'agy'), true, 'core Antigravity harness stays enabled');
    assert.equal(isHarnessModuleEnabled(modSettings, 'kimi'), true, 'core Kimi Code ACP harness stays enabled');
    const snap = buildOptionalModulesSnapshot(modSettings, {});
    assert.equal(snap.find((m) => m.id === 'office-suite')?.enabled, false);
    assert.equal(snap.find((m) => m.id === 'translate')?.hasConfig, true, 'translate exposes inline config');
    assert.equal(snap.find((m) => m.id === 'gitee')?.hasConfig, true, 'gitee exposes inline config');
    assert.equal(snap.find((m) => m.id === 'office-suite')?.hasConfig, true, 'office-suite exposes inline config');

    // External plugin pack scanning (data/plugins/*/plugin.json + skills/) & skill soft-mute + extension-linked skill gating
    const plugDir = path.join(tmpDir, 'plugins', 'demo-pack');
    fs.mkdirSync(path.join(plugDir, 'skills', 'demo-pack-skill'), { recursive: true });
    fs.writeFileSync(path.join(plugDir, 'plugin.json'), JSON.stringify({
      id: 'demo-pack',
      name: '示例外部插件包',
      version: '1.2.0',
      description: '外部插件目录扫描测试包',
    }), 'utf8');
    fs.writeFileSync(path.join(plugDir, 'skills', 'demo-pack-skill', 'SKILL.md'), '---\nname: demo-pack-skill\ndescription: 示例外部技能\n---\n# Demo\n', 'utf8');

    const extPlugs = scanExternalPlugins(tmpDir);
    assert.equal(extPlugs.length, 1);
    assert.equal(extPlugs[0].id, 'plugin:demo-pack');
    assert.equal(extPlugs[0].name, '示例外部插件包');

    const skillSettings = { cwd: ROOT_DIR, disabledSkills: [], hiddenSkills: [], mutedSkills: ['web-ui-design'], disabledModules: ['gitee'] };
    const skillsSvc = createSkillsService({
      ROOT_DIR,
      DATA_DIR: tmpDir,
      settings: skillSettings,
      validCwd: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
      log: () => {},
    });
    const scanned = skillsSvc.scanSkills(ROOT_DIR);
    assert.ok(scanned.some((s) => s.name === 'demo-pack-skill'), 'enabled external plugin skills are discovered automatically');
    assert.ok(scanned.some((s) => s.name === 'web-ui-design' && s.enabled === false), 'mutedSkills soft-disables skill without deleting it');
    assert.ok(scanned.some((s) => s.name === 'doc-discipline' && s.enabled === true), 'built-in doc-discipline skill discovered');
    assert.ok(scanned.some((s) => s.name === 'release-commit' && s.enabled === true), 'built-in release-commit skill discovered');
    assert.equal(scanned.some((s) => s.name === 'gitee-repo'), false, 'disabling gitee extension automatically hides its linked skill');

    skillSettings.disabledModules.push('plugin:demo-pack');
    skillsSvc.invalidateSkillsCache();
    assert.equal(skillsSvc.scanSkills(ROOT_DIR).some((s) => s.name === 'demo-pack-skill'), false, 'disabling external plugin hides its bundled skills');

    // Disabled skills are hidden in scanSkills output without deleting any directories on disk.
    const pruneWs = path.join(tmpDir, 'prune-ws');
    const mockBuiltinBase = path.join(tmpDir, 'empty-root');
    const pruneRoot = path.join(mockBuiltinBase, '.agents', 'skills');
    const userWsSkillsRoot = path.join(pruneWs, '.skills');
    const writeMockSkill = (dirName, skillName, baseDir = pruneRoot) => {
      const d = path.join(baseDir, dirName);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'SKILL.md'), `---\nname: ${skillName}\ndescription: mock ${skillName}\n---\n`, 'utf8');
      return d;
    };
    const agyGuideDir = writeMockSkill('antigravity_guide', 'antigravity-guide');
    const keptDir = writeMockSkill('document_deliverables', 'document_deliverables');
    const userBlockedDir = writeMockSkill('swarm', 'swarm', userWsSkillsRoot);
    const pruneSettings = {
      cwd: pruneWs,
      workspaces: [pruneWs],
      disabledSkills: ['antigravity-guide', 'swarm'],
      hiddenSkills: [],
      mutedSkills: [],
      disabledModules: [],
    };
    const pruneSvc = createSkillsService({
      ROOT_DIR: mockBuiltinBase,
      DATA_DIR: path.join(tmpDir, 'empty-data'),
      settings: pruneSettings,
      validCwd: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
      log: () => {},
    });
    const afterScan = pruneSvc.scanSkills(pruneWs);
    assert.equal(fs.existsSync(agyGuideDir), true, 'disabled builtin skill is never deleted from disk');
    assert.equal(fs.existsSync(userBlockedDir), true, 'disabled user workspace skill stays intact on disk');
    assert.equal(fs.existsSync(keptDir), true, 'non-blocked skill directory stays intact');
    assert.ok(afterScan.some((s) => s.name === 'document_deliverables'), 'kept skill remains discoverable');
    assert.equal(afterScan.some((s) => s.name === 'antigravity-guide'), false, 'disabled builtin skill is hidden in scanSkills');
    assert.equal(afterScan.some((s) => s.name === 'swarm'), false, 'disabled user workspace skill stays hidden in scanSkills output');

    // Official CLI 1.6.0 Hooks (hooks.json) & Sidecars (sidecar.json) + /btw side-question service checks
    const fakeHome = path.join(tmpDir, 'fake-home');
    const fakeWs = path.join(tmpDir, 'fake-ws');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(fakeWs, { recursive: true });
    const hkSettings = { cwd: fakeWs, disabledBuiltinHooks: [] };
    let hkChangedCalls = 0;
    let hkSavedCalls = 0;
    const hsSvc = createHooksAndSidecarsService({
      homeDir: fakeHome,
      resolveAllowedWorkspaceCwd: () => fakeWs,
      settings: hkSettings,
      saveSettings: () => { hkSavedCalls += 1; },
      onBuiltinHooksChanged: () => { hkChangedCalls += 1; },
    });
    const hkSave1 = hsSvc.saveHook({
      scope: 'global',
      cwd: fakeWs,
      name: 'lint-after-cmd',
      enabled: true,
      handlers: [{ event: 'PostToolUse', matcher: 'run_command', command: 'echo lint-ok', timeout: 15 }],
    });
    assert.equal(hkSave1.ok, true, 'saves official grouped PostToolUse hook into ~/.gemini/config/hooks.json');
    const rawGlobalHooks = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json'), 'utf8'));
    assert.equal(rawGlobalHooks['lint-after-cmd'].PostToolUse[0].matcher, 'run_command');
    assert.equal(rawGlobalHooks['lint-after-cmd'].PostToolUse[0].hooks[0].command, 'echo lint-ok');
    const hkToggle = hsSvc.toggleHook({ scope: 'global', cwd: fakeWs, name: 'lint-after-cmd', enabled: false });
    assert.equal(hkToggle.ok, true);
    assert.equal(hkToggle.hooks.find((h) => h.name === 'lint-after-cmd')?.enabled, false, 'toggleHook sets enabled=false');
    // Built-in engineering hooks are toggleable & persisted across dual harnesses, while core plumbing hooks stay locked
    const initList = hsSvc.listHooks(fakeWs);
    const vdiffEntry = initList.hooks.find((h) => h.name === 'agy-ui-visual-diff');
    assert.equal(vdiffEntry?.builtinToggleable, true, 'lists agy-ui-visual-diff as toggleable builtin engineering hook');
    assert.equal(vdiffEntry?.enabled, true, 'builtin engineering hook defaults to enabled');
    const hkOff = hsSvc.toggleHook({ scope: 'global', cwd: fakeWs, name: 'agy-ui-visual-diff', enabled: false });
    assert.equal(hkOff.ok, true, 'allows disabling builtin engineering hook');
    assert.ok(hkSettings.disabledBuiltinHooks.includes('agy-ui-visual-diff'), 'records disabled builtin hook in settings');
    assert.equal(hkOff.hooks.find((h) => h.name === 'agy-ui-visual-diff')?.enabled, false, 'listHooks reflects disabled state');
    assert.equal(hkSavedCalls, 1, 'persists settings on builtin hook toggle');
    assert.equal(hkChangedCalls, 1, 'fires onBuiltinHooksChanged callback');
    const hkCoreBlocked = hsSvc.toggleHook({ scope: 'global', cwd: fakeWs, name: 'agy-ask-bridge', enabled: false });
    assert.equal(hkCoreBlocked.ok, false, 'core plumbing hook agy-ask-bridge remains non-toggleable');
    const hkOn = hsSvc.toggleHook({ scope: 'global', cwd: fakeWs, name: 'agy-ui-visual-diff', enabled: true });
    assert.equal(hkOn.ok, true, 'allows re-enabling builtin engineering hook');
    assert.equal(hkSettings.disabledBuiltinHooks.includes('agy-ui-visual-diff'), false, 'removes hook from disabledBuiltinHooks');
    const hkWsSave = hsSvc.saveHook({
      scope: 'workspace',
      cwd: fakeWs,
      name: 'stop-audit',
      handlers: [{ event: 'Stop', command: 'echo done', timeout: 30 }],
    });
    assert.equal(hkWsSave.ok, true, 'saves flat Stop hook into <ws>/.agents/hooks.json');
    assert.ok(fs.existsSync(path.join(fakeWs, '.agents', 'hooks.json')), 'workspace hooks.json created in .agents');
    const hkDel = hsSvc.deleteHook({ scope: 'global', cwd: fakeWs, name: 'lint-after-cmd' });
    assert.equal(hkDel.ok, true);
    assert.equal(hkDel.hooks.some((h) => h.name === 'lint-after-cmd'), false, 'deleteHook removes hook cleanly');

    const scSave1 = hsSvc.saveSidecar({
      id: 'daily-pr-check',
      kind: 'schedule',
      displayName: '每日巡检',
      description: '每天 9 点巡检仓库',
      cron: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      prompt: '检查未合并分支并汇报',
    });
    assert.equal(scSave1.ok, true, 'saves official schedule sidecar.json');
    const rawSc1 = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'sidecars', 'daily-pr-check', 'sidecar.json'), 'utf8'));
    assert.equal(rawSc1.builtin, 'schedule');
    assert.equal(rawSc1.restart_policy, 'always');
    assert.equal(rawSc1.display_name, '每日巡检');
    assert.equal(rawSc1.args[0], 'CRON_TZ=Asia/Shanghai 0 9 * * *');
    assert.equal(rawSc1.args[3], '--');
    assert.equal(rawSc1.args[4], '检查未合并分支并汇报');
    const scDel = hsSvc.deleteSidecar('daily-pr-check');
    assert.equal(scDel.ok, true);
    assert.equal(fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'sidecars', 'daily-pr-check')), false, 'deleteSidecar removes sidecar dir');

    // /btw service builds read-only context snapshot without mutating main session events
    const mockEvents = [
      { t: 'user', text: '正在排查支付回调超时' },
      { t: 'chunk', text: '已定位到上游重连池未复用连接' },
      { t: 'done' },
    ];
    const mockSessions = new Map([['s-btw-1', { id: 's-btw-1', cwd: fakeWs, busy: true, events: mockEvents }]]);
    const btwSvc = createBtwService({
      settings: { cwd: fakeWs, defaultModel: '' },
      panelSessions: mockSessions,
      ensureSessionLoaded: () => {},
      getAgent: async () => null,
      parseCustomModel: () => null,
      openUpstreamStream: async () => null,
      resolveAllowedWorkspaceCwd: () => fakeWs,
    });
    const ctxSnap = btwSvc.buildSessionContextSnippet('s-btw-1');
    assert.ok(ctxSnap.includes('支付回调超时') && ctxSnap.includes('上游重连池'), 'btw captures read-only recent context');
    assert.equal(mockEvents.length, 3, 'btw never mutates main session events');
    let aborted = false;
    const unreg = btwSvc.registerCancelHandle('btw_test_1', () => { aborted = true; });
    assert.equal(btwSvc.cancelBtw('btw_test_1'), true, 'cancelBtw triggers registered abort handle');
    assert.equal(aborted, true, 'abort handle fired');
    unreg();

    // /btw custom model defaults to low effort without emitting a fallback warning when caller omits effort
    const { Readable } = await import('node:stream');
    let sentBtwBody = null;
    const btwCustomSvc = createBtwService({
      settings: { cwd: fakeWs, defaultModel: '' },
      panelSessions: mockSessions,
      ensureSessionLoaded: () => {},
      getAgent: async () => null,
      parseCustomModel: () => ({
        provider: { type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k' },
        model: 'gpt-5',
        modelMeta: { supportEfforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      }),
      openUpstreamStream: async (_url, opts) => {
        sentBtwBody = JSON.parse(opts.body);
        const s = Readable.from(['data: {"choices":[{"delta":{"content":"简短答复"}}]}\n\n', 'data: [DONE]\n\n']);
        s.statusCode = 200;
        return s;
      },
      resolveAllowedWorkspaceCwd: () => fakeWs,
    });
    const btwOut = await btwCustomSvc.askSideQuestion({ sessionId: 's-btw-1', question: '总结一下', model: 'custom:oa:gpt-5' });
    assert.equal(sentBtwBody?.reasoning_effort, 'low', '/btw custom model defaults to low reasoning effort');
    assert.equal(btwOut.text, '简短答复', '/btw default low effort does not prepend fallback warning note');

    // /btw strict dual-harness isolation + native session/fork for Antigravity & Kimi Code
    const agyParentSid = '11111111-2222-3333-4444-555555555555';
    const agyForkSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const kimiParentSid = 'session_kimi_parent_1';
    const kimiSnapSid = 'session_kimi_snap_1';
    const kimiForkSid = 'session_kimi_fork_1';
    const isoSessions = new Map([
      ['s-agy', {
        id: 's-agy',
        cwd: fakeWs,
        sid: agyParentSid,
        model: 'gemini-4-neon-high',
        _sessionHarness: 'agy',
        events: [{ t: 'user', text: '主任务上下文' }, { t: 'chunk', text: '已分析完代码' }, { t: 'done' }],
      }],
      ['s-kimi', {
        id: 's-kimi',
        cwd: fakeWs,
        sid: kimiParentSid,
        model: 'custom:p_test:k3-flash',
        _sessionHarness: 'kimi',
        busy: true,
        events: [
          { t: 'user', text: 'Kimi 主任务上下文', revertSnapshot: { sid: kimiSnapSid, harness: 'kimi', ts: Date.now() } },
          { t: 'chunk', text: 'Kimi 正在执行' },
        ],
      }],
    ]);
    const acpCalls = [];
    const purgedIds = [];
    const makeMockAgent = (harness) => {
      const updateSink = new Map();
      return {
        harness,
        cwd: fakeWs,
        alive: true,
        caps: { models: [], modes: [{ id: 'plan' }] },
        updateSink,
        conn: {
          agent: {
            request: async (method, params) => {
              acpCalls.push({ harness, method, params });
              if (method === 'session/fork') {
                if (harness === 'agy' && params.sessionId === agyParentSid) {
                  return { sessionId: agyForkSid, modes: { currentModeId: 'default', availableModes: [{ id: 'plan' }] }, configOptions: [{ id: 'model', currentValue: 'gemini-4-neon-high' }] };
                }
                if (harness === 'kimi' && params.sessionId === kimiParentSid) {
                  throw new Error('session busy');
                }
                if (harness === 'kimi' && params.sessionId === kimiSnapSid) {
                  return { sessionId: kimiForkSid, modes: { currentModeId: 'default', availableModes: [{ id: 'plan' }] }, configOptions: [{ id: 'model', currentValue: 'p_test/k3-flash' }] };
                }
              }
              if (method === 'session/prompt') {
                const sinks = updateSink.get(params.sessionId);
                if (sinks) {
                  for (const fn of sinks) fn({ t: 'chunk', text: `${harness}:fork-ok` });
                }
                return { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 15, cachedReadTokens: 100 } };
              }
              return { ok: true };
            },
            notify: async () => {},
          },
        },
      };
    };
    const agyMockAgent = makeMockAgent('agy');
    const kimiMockAgent = makeMockAgent('kimi');
    const btwIsoSvc = createBtwService({
      settings: { cwd: fakeWs, defaultModel: 'gemini-4-neon-high' },
      panelSessions: isoSessions,
      ensureSessionLoaded: () => {},
      getAgent: async (_cwd, h) => (h === 'kimi' ? kimiMockAgent : agyMockAgent),
      parseCustomModel: (m) => (String(m || '').startsWith('custom:') ? { provider: { id: 'p_test' }, model: String(m).split(':').pop() } : null),
      openUpstreamStream: async () => { throw new Error('should not bypass ACP for live Kimi harness'); },
      resolveAllowedWorkspaceCwd: () => fakeWs,
      purgeAgyConversation: (id) => { purgedIds.push(id); },
    });

    await assert.rejects(
      () => btwIsoSvc.askSideQuestion({ sessionId: 's-agy', question: '跨内核测试', model: 'custom:p_test:k3-flash' }),
      (err) => err?.statusCode === 400 && err?.code === 'BTW_HARNESS_MISMATCH',
      'Antigravity session rejects Kimi Code model for /btw',
    );
    await assert.rejects(
      () => btwIsoSvc.askSideQuestion({ sessionId: 's-kimi', question: '跨内核测试', model: 'gemini-4-neon-low' }),
      (err) => err?.statusCode === 400 && err?.code === 'BTW_HARNESS_MISMATCH',
      'Kimi Code session rejects Antigravity model for /btw',
    );

    const agyForkOut = await btwIsoSvc.askSideQuestion({ sessionId: 's-agy', question: '刚才改了啥', model: 'gemini-4-neon-low' });
    assert.equal(agyForkOut.harness, 'agy');
    assert.equal(agyForkOut.usedNativeFork, true, 'Antigravity /btw uses native session/fork');
    assert.equal(agyForkOut.text, 'agy:fork-ok');
    assert.ok(acpCalls.some((c) => c.harness === 'agy' && c.method === 'session/fork' && c.params.sessionId === agyParentSid));
    assert.ok(!acpCalls.some((c) => c.harness === 'agy' && c.method === 'session/new'), 'native fork skips session/new');
    const agyPromptCall = acpCalls.find((c) => c.harness === 'agy' && c.method === 'session/prompt');
    assert.ok(!String(agyPromptCall?.params?.prompt?.[0]?.text || '').includes('[主对话近期摘要'), 'native fork prompt omits truncated text summary');
    assert.ok(acpCalls.some((c) => c.harness === 'agy' && c.method === 'session/close' && c.params.sessionId === agyForkSid));
    assert.deepEqual(purgedIds, [agyForkSid], 'ephemeral Antigravity fork artifact is purged without touching parent session');

    const kimiForkOut = await btwIsoSvc.askSideQuestion({ sessionId: 's-kimi', question: '主任务状态', model: 'custom:p_test:k3-pro' });
    assert.equal(kimiForkOut.harness, 'kimi');
    assert.equal(kimiForkOut.usedNativeFork, true, 'Kimi Code /btw falls back to same-harness pre-turn snapshot fork when parent is busy');
    assert.equal(kimiForkOut.text, 'kimi:fork-ok');
    assert.ok(acpCalls.some((c) => c.harness === 'kimi' && c.method === 'session/fork' && c.params.sessionId === kimiSnapSid));
    assert.ok(acpCalls.some((c) => c.harness === 'kimi' && c.method === 'session/close' && c.params.sessionId === kimiForkSid));

    svc.dispose();

    // Screenshot Assistant extension: hotkey normalization, route status, pending capture -> Ideas collection, and Windows native C# self-test
    assert.equal(normalizeScreenshotHotkey('alt+a'), 'Alt+A');
    assert.equal(normalizeScreenshotHotkey('ctrl+shift+s'), 'Ctrl+Shift+S');
    assert.equal(normalizeScreenshotHotkey('barekey'), 'Alt+A', 'invalid bare hotkey falls back cleanly to Alt+A');
    assert.equal(cleanWindowsOcrText('Hello 世 界 ， 测 试 123'), 'Hello 世界，测试 123', 'strips WinRT spaces between CJK characters while keeping Latin spacing');
    assert.equal(reflowOcrTextForTranslation('这是一段被视觉折行的\n中文长句子。\n下一段内容'), '这是一段被视觉折行的中文长句子。\n下一段内容', 'reflows wrapped CJK OCR lines while keeping sentence breaks');
    assert.equal(reflowOcrTextForTranslation('This is a long wrapped\nEnglish sentence.\n- Bullet item'), 'This is a long wrapped English sentence.\n- Bullet item', 'reflows wrapped English OCR lines while keeping bullets');
    assert.equal(detectScreenshotTranslateTarget('这是一段中文测试'), 'en', 'Chinese OCR text defaults to English translation');
    assert.equal(detectScreenshotTranslateTarget('Hello world screenshot OCR'), 'zh-CN', 'English OCR text defaults to Simplified Chinese translation');
    const shotCfg = normalizeScreenshotConfig({ enabled: false, hotkey: 'alt+q', promptCollectOnCopy: false });
    assert.deepEqual(shotCfg, { enabled: false, hotkey: 'Alt+Q', promptCollectOnCopy: true, copyToClipboardOnCollect: true });

    let currentShotTheme = 'light';
    const shotSettings = { cwd: tmpDir, screenshot: {} };
    const shotIdeasSvc = createIdeasService({ DATA_DIR: tmpDir, settings: shotSettings, log: () => {} });
    const shotSvc = createScreenshotService({
      ROOT_DIR,
      DATA_DIR: tmpDir,
      settings: shotSettings,
      saveSettings: () => {},
      getIdeasService: () => shotIdeasSvc,
      getUiTheme: () => currentShotTheme,
      broadcastEvent: () => {},
      log: () => {},
    });
    const shotSt0 = shotSvc.getStatus();
    assert.equal(shotSt0.ok, true);
    assert.equal(shotSt0.config.hotkey, 'Alt+A');
    assert.equal(typeof shotSvc.syncTheme, 'function', 'screenshot service exposes syncTheme for live light/dark sync');
    currentShotTheme = 'dark';
    assert.equal(shotSvc.syncTheme(), false, 'syncTheme is a clean no-op before native agent process starts');

    // Pending PNG capture -> collectCaptureToIdeas persists image+note and cleans up inbox file
    const inboxFile = path.join(tmpDir, 'mock-shot.png');
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
    fs.writeFileSync(inboxFile, tinyPng);
    const capRec = shotSvc.registerPendingCapture({ filePath: inboxFile, width: 1, height: 1, copied: true });
    assert.ok(shotSvc.getCaptureFile(capRec.id), 'registered pending capture is retrievable');
    const colRes = shotSvc.collectCaptureToIdeas(capRec.id, { note: '来自截图助手的测试备注' });
    assert.equal(colRes.ok, true, 'collectCaptureToIdeas creates idea cleanly');
    assert.equal(colRes.item.note, '来自截图助手的测试备注');
    assert.equal(colRes.item.images?.length, 1, 'collected screenshot attaches PNG image');
    assert.equal(fs.existsSync(inboxFile), false, 'temporary inbox file removed after collection');

    const shotExt = createScreenshotExtension();
    const shotCtx = createAppContext({ ROOT_DIR, DATA_DIR: tmpDir, settings: shotSettings, saveSettings: () => {}, log: () => {} });
    const shotReg = createExtensionRegistry({ ctx: shotCtx, log: () => {} });
    shotReg.register(shotExt);
    let shotStatus = 0;
    const shotChunks = [];
    const shotMockRes = {
      writableEnded: false,
      headersSent: false,
      writeHead(c) { shotStatus = c; this.headersSent = true; },
      end(b) { if (b) shotChunks.push(Buffer.isBuffer(b) ? b : Buffer.from(String(b))); this.writableEnded = true; },
    };
    // Must stay reachable via ExtensionRegistry even while screenshot.enabled === false (default), otherwise Settings cannot read status or turn it on
    assert.equal(await shotReg.handleApiRoute({ method: 'GET', headers: {} }, shotMockRes, new URL('http://127.0.0.1/api/screenshot/status'), '/api/screenshot/status'), true);
    assert.equal(shotStatus, 200);
    assert.equal(JSON.parse(Buffer.concat(shotChunks).toString('utf8')).ok, true);
    shotReg.disposeAll();

    if (process.platform === 'win32' && shotSt0.compilerReady) {
      const shotSelf = await shotSvc.runSelfTest();
      assert.equal(shotSelf.ok, true, 'native C# Screenshot agent --self-test passed');
      assert.equal(shotSelf.tests, 5, 'all 5 native screenshot self-tests passed (including smart window/region snap)');

      const ocrExe = await shotSvc.ensureOcrBinary();
      const ocrSelfRaw = execFileSync(ocrExe, ['--self-test'], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
      const ocrSelf = JSON.parse(ocrSelfRaw);
      assert.equal(ocrSelf.ok, true, 'native C# WinRT OCR helper --self-test passed');
      assert.equal(ocrSelf.engine, 'winrt-ocr', 'native OCR helper reports winrt-ocr engine');
      const ocrLangs = Array.isArray(ocrSelf.languages) ? ocrSelf.languages.map((x) => String(x || '').toLowerCase()) : [];
      const hasZhOcr = ocrLangs.some((l) => l.startsWith('zh'));
      const hasEnOcr = ocrLangs.some((l) => l.startsWith('en'));

      const ocrProbeFile = path.join(tmpDir, 'ocr-probe.png');
      fs.writeFileSync(ocrProbeFile, tinyPng);
      const ocrProbe = await shotSvc.ocrAndTranslateFile(ocrProbeFile, { translate: false });
      if (!ocrLangs.length) {
        assert.equal(ocrProbe.ok, false, 'reports clean error when Windows host has no OCR language packs');
        assert.ok(String(ocrProbe.error || '').includes('OCR 语言包'), `missing OCR pack error is user-readable (got "${ocrProbe.error}")`);
      } else {
        assert.equal(ocrProbe.ok, true, `native C# WinRT OCR helper compiles and runs cleanly (${ocrProbe.error})`);

        const engOcrPng = path.join(tmpDir, 'ocr-en-text.png');
        renderOcrTextPng(engOcrPng, ['Hello OCR 2026']);
        const engOcr = await shotSvc.ocrAndTranslateFile(engOcrPng, { translate: false });
        assert.equal(engOcr.ok, true, 'English-only image OCR succeeds');
        if (hasEnOcr || hasZhOcr) {
          assert.ok(/Hello\s*OCR\s*2026/i.test(engOcr.text), `English-only image OCR returns expected text (got "${engOcr.text}")`);
          assert.equal(engOcr.targetLang, 'zh-CN', 'English OCR result auto-targets Simplified Chinese in full file flow');
        }

        const mixedOcrPng = path.join(tmpDir, 'ocr-mixed-text.png');
        if (hasZhOcr) {
          renderOcrTextPng(mixedOcrPng, ['离线翻译测试通过', 'Hello OCR 2026']);
          const mixedOcr = await shotSvc.ocrAndTranslateFile(mixedOcrPng, { translate: false });
          assert.equal(mixedOcr.ok, true, `real OCR text image recognition succeeds (${mixedOcr.error})`);
          assert.ok(cleanWindowsOcrText(mixedOcr.text).includes('离线翻译测试通过'), `real WinRT OCR recognizes Chinese characters (got "${mixedOcr.text}")`);
          assert.ok(/Hello\s*OCR\s*2026/i.test(mixedOcr.text), `real WinRT OCR recognizes English words & digits (got "${mixedOcr.text}")`);
        }

        let shotTrHits = 0;
        const fakeShotTrServer = http.createServer(async (req, res) => {
          if (req.url?.startsWith('/health')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, engine: 'argos' }));
            return;
          }
          if (req.url === '/translate') {
            for await (const _ of req) { /* drain request body */ }
            shotTrHits += 1;
            if (shotTrHits <= 2) {
              res.writeHead(429, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: '翻译队列已满' }));
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, translated: '主引擎排队重试后译文', engine: 'argos', targetLang: 'zh-CN' }));
            return;
          }
          res.writeHead(404).end();
        });
        await new Promise((resolve) => fakeShotTrServer.listen(0, '127.0.0.1', resolve));
        const prevShotTrPort = process.env.AGY_TRANSLATE_PORT;
        try {
          process.env.AGY_TRANSLATE_PORT = String(fakeShotTrServer.address().port);
          const realShotTrSvc = createTranslateService({ ROOT_DIR, settings: { translateEngine: 'argos' }, log: () => {} });
          const shotSvcFullTr = createScreenshotService({
            ROOT_DIR, DATA_DIR: tmpDir, settings: { cwd: tmpDir, screenshot: {} }, saveSettings: () => {},
            getTranslateService: () => realShotTrSvc, log: () => {},
          });
          const fullPipelinePng = hasZhOcr ? mixedOcrPng : engOcrPng;
          const zhFull = await shotSvcFullTr.ocrAndTranslateFile(fullPipelinePng, { translate: true, targetLang: 'zh-CN' });
          assert.equal(zhFull.ok, true, `full screenshot OCR+translate pipeline succeeds (${zhFull.error})`);
          if (hasZhOcr) {
            assert.ok(cleanWindowsOcrText(zhFull.text).includes('离线翻译测试通过'), 'full pipeline translates text actually recognized by OCR');
          } else {
            assert.ok(/Hello\s*OCR\s*2026/i.test(zhFull.text), 'full pipeline translates English text recognized by OCR');
          }
          assert.equal(zhFull.translated, '主引擎排队重试后译文', 'screenshot service maxBusyRetries survives two consecutive 429 responses');
          assert.equal(zhFull.translateError, '', 'full pipeline reports no translateError after successful retry');
          assert.equal(shotTrHits, 3, `primary engine retried twice and succeeded on 3rd request without fallback (got ${shotTrHits} hits)`);
          shotSvcFullTr.dispose();
        } finally {
          if (prevShotTrPort === undefined) delete process.env.AGY_TRANSLATE_PORT;
          else process.env.AGY_TRANSLATE_PORT = prevShotTrPort;
          fakeShotTrServer.closeAllConnections?.();
          await new Promise((resolve) => fakeShotTrServer.close(resolve));
        }

        const fbCalls = [];
        const fbTrSvc = {
          localTranslate: async (text, engine, opts = {}) => {
            fbCalls.push({
              text,
              engine: engine ?? null,
              targetLang: opts.targetLang || '',
              maxBusyRetries: opts.maxBusyRetries,
              localOnly: Boolean(opts.localOnly),
            });
            if (engine === 'argos') return { translated: 'Argos备用引擎兜底译文', targetLang: 'zh-CN', engine: 'argos' };
            return null;
          },
        };
        const shotSvcFb = createScreenshotService({
          ROOT_DIR, DATA_DIR: tmpDir, settings: { cwd: tmpDir, screenshot: {} }, saveSettings: () => {},
          getTranslateService: () => fbTrSvc, log: () => {},
        });
        const fbRes = await shotSvcFb.ocrAndTranslateFile(engOcrPng, { translate: true });
        assert.equal(fbRes.ok, true, 'Argos fallback flow returns ok');
        assert.ok(/Hello\s*OCR\s*2026/i.test(fbRes.text), 'fallback flow OCR text came from real image recognition');
        assert.equal(fbRes.translated, 'Argos备用引擎兜底译文', 'primary engine null result triggers Argos fallback translation');
        assert.equal(fbRes.engine, 'argos', 'fallback result reports argos engine');
        assert.equal(fbCalls.length, 2, 'primary attempted once and fallback attempted once');
        assert.equal(fbCalls[0].engine, null, 'first translation attempt uses default engine');
        assert.equal(fbCalls[0].targetLang, 'zh-CN', 'auto target zh-CN forwarded to primary translation call');
        assert.equal(fbCalls[0].maxBusyRetries, 12, 'screenshot translation passes busy-retry budget to primary engine');
        assert.equal(fbCalls[1].engine, 'argos', 'second translation attempt explicitly targets argos');
        assert.equal(fbCalls[1].localOnly, true, 'Argos fallback requests localOnly mode');
        shotSvcFb.dispose();
      }
    } else if (process.platform === 'darwin' && shotSt0.compilerReady) {
      const shotSelf = await shotSvc.runSelfTest();
      assert.equal(shotSelf.ok, true, 'native Swift Screenshot agent --self-test passed on macOS');
      assert.equal(shotSelf.platform, 'darwin', 'macOS screenshot self-test reports darwin');
      assert.equal(shotSelf.hotkeysOk, true, 'macOS Carbon hotkey parser self-test passed');
      assert.equal(shotSelf.mosaicRendered, true, 'macOS offscreen annotation & mosaic render self-test passed');

      const ocrProbeFile = path.join(tmpDir, 'ocr-probe-mac.png');
      fs.writeFileSync(ocrProbeFile, makeSolidWhitePng(64, 32));
      const ocrProbe = await shotSvc.ocrAndTranslateFile(ocrProbeFile, { translate: false });
      assert.equal(ocrProbe.ok, true, `native Swift Apple Vision OCR helper compiles and runs cleanly (${ocrProbe.error})`);
      const tinyMacFile = path.join(tmpDir, 'ocr-probe-mac-1x1.png');
      fs.writeFileSync(tinyMacFile, tinyPng);
      const tinyMacProbe = await shotSvc.ocrAndTranslateFile(tinyMacFile, { translate: false });
      assert.equal(tinyMacProbe.ok, true, `macOS Apple Vision gracefully handles <=2px images (${tinyMacProbe.error})`);
    } else {
      console.log(`[smoke] Screenshot native engine & OCR checks skipped (platform=${process.platform}, compilerReady=${shotSt0.compilerReady})`);
    }
    // Cross-platform integrity check for macOS Swift screenshot + Vision OCR sources
    for (const swiftFile of ['screenshot-agent.swift', 'screenshot-ocr.swift']) {
      const buf = fs.readFileSync(path.join(ROOT_DIR, 'tools', swiftFile));
      assert.ok(buf.length > 1000, `${swiftFile} exists and is non-empty`);
      assert.ok(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `${swiftFile} must be UTF-8 without BOM`);
    }
    shotSvc.dispose();

    // Offline translate 429 queue-full handling: default stays fail-fast, screenshot retry option waits and succeeds
    const prevTrPortEnv = process.env.AGY_TRANSLATE_PORT;
    let trHits = 0;
    const fakeTrServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/health')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, engine: 'argos' }));
        return;
      }
      if (req.url === '/translate') {
        trHits += 1;
        if (trHits <= 4) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '翻译队列已满' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, translated: '排队后成功', engine: 'argos', targetLang: 'zh-CN' }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => fakeTrServer.listen(0, '127.0.0.1', resolve));
    try {
      process.env.AGY_TRANSLATE_PORT = String(fakeTrServer.address().port);
      const trSvc = createTranslateService({ ROOT_DIR, settings: { translateEngine: 'argos' }, log: () => {} });
      const failFast = await trSvc.localTranslate('hello', 'argos', { ignoreThinkingToggle: true, targetLang: 'zh-CN', timeoutMs: 5000 });
      assert.equal(failFast, null, 'default localTranslate still returns null immediately on 429');
      const retried = await trSvc.localTranslate('hello', 'argos', { ignoreThinkingToggle: true, targetLang: 'zh-CN', maxBusyRetries: 4, busyRetryDelayMs: 250, timeoutMs: 5000 });
      assert.equal(retried?.translated, '排队后成功', 'maxBusyRetries retries through 429 queue-full responses');
    } finally {
      if (prevTrPortEnv === undefined) delete process.env.AGY_TRANSLATE_PORT;
      else process.env.AGY_TRANSLATE_PORT = prevTrPortEnv;
      await new Promise((resolve) => fakeTrServer.close(resolve));
    }

    // POST /api/plugins/import: .md skill import, .zip skill pack, .zip plugin pack, and path traversal rejection
    {
      const { default: JSZip } = await import('jszip');
      const { createAdminRoutes } = await import('../../lib/routes-admin.mjs');
      const { invokeRouteHandler } = await import('./helpers.mjs');
      const impDataDir = path.join(tmpDir, 'import-data');
      const impWsDir = path.join(tmpDir, 'import-ws');
      fs.mkdirSync(impDataDir, { recursive: true });
      fs.mkdirSync(impWsDir, { recursive: true });
      const impSettings = { cwd: impWsDir, workspaces: [impWsDir], disabledSkills: ['my-md-skill'], mutedSkills: [], disabledModules: [] };
      const validCwdFn = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
      const impSkSvc = createSkillsService({ ROOT_DIR, DATA_DIR: impDataDir, settings: impSettings, validCwd: validCwdFn });
      const { handleAdminRoute } = createAdminRoutes({
        DEFAULT_SETTINGS: impSettings,
        DATA_DIR: impDataDir,
        validCwd: validCwdFn,
        settings: impSettings,
        saveSettings: () => {},
        log: () => {},
        resolveAllowedWorkspaceCwd: () => impWsDir,
        scanSkills: (cwd) => impSkSvc.scanSkills(cwd),
        invalidateSkillsCache: () => impSkSvc.invalidateSkillsCache(),
        publicSettings: () => impSettings,
      });

      const importUrl = '/api/plugins/import';
      const callImport = (payload) => invokeRouteHandler(handleAdminRoute, {
        method: 'POST',
        url: importUrl,
        body: payload,
        extraArgs: [new URL(`http://127.0.0.1${importUrl}`), importUrl],
      });

      const mdContent = '---\nname: my-md-skill\ndescription: demo imported skill\n---\n# Body\n';
      const rMd = await callImport({ fileName: 'SKILL.md', dataBase64: Buffer.from(mdContent, 'utf8').toString('base64'), cwd: impWsDir });
      assert.equal(rMd.status, 200);
      assert.equal(rMd.body?.ok, true);
      assert.equal(rMd.body?.kind, 'skill');
      assert.ok(fs.existsSync(path.join(impDataDir, 'skills', 'my-md-skill', 'SKILL.md')), 'imports .md skill into DATA_DIR/skills');
      assert.ok(!impSettings.disabledSkills.includes('my-md-skill'), 'clears imported skill from disabledSkills');

      const zSkill = new JSZip();
      zSkill.file('zip-demo-skill/SKILL.md', '---\nname: zip-demo-skill\ndescription: zipped skill\n---\nhello\n');
      zSkill.file('zip-demo-skill/notes.txt', 'helper');
      const rZipSk = await callImport({ fileName: 'zip-demo-skill.zip', dataBase64: (await zSkill.generateAsync({ type: 'nodebuffer' })).toString('base64'), cwd: impWsDir });
      assert.equal(rZipSk.status, 200);
      assert.equal(rZipSk.body?.kind, 'skill');
      assert.ok(fs.existsSync(path.join(impDataDir, 'skills', 'zip-demo-skill', 'notes.txt')), 'extracts companion files of zipped skill');

      const zPlug = new JSZip();
      zPlug.file('cool-pack/plugin.json', JSON.stringify({ id: 'cool-pack', name: 'Cool Pack', version: '1.0.0' }));
      zPlug.file('cool-pack/skills/pack-sk/SKILL.md', '---\nname: pack-sk\ndescription: from plugin\n---\nhi\n');
      const rZipPl = await callImport({ fileName: 'cool-pack.zip', dataBase64: (await zPlug.generateAsync({ type: 'nodebuffer' })).toString('base64'), cwd: impWsDir });
      assert.equal(rZipPl.status, 200);
      assert.equal(rZipPl.body?.kind, 'plugin');
      assert.equal(rZipPl.body?.id, 'plugin:cool-pack');
      assert.ok(fs.existsSync(path.join(impDataDir, 'plugins', 'cool-pack', 'plugin.json')), 'extracts zipped external plugin into DATA_DIR/plugins');

      const zEvil = new JSZip();
      zEvil.file('../escape.txt', 'bad');
      const rEvil = await callImport({ fileName: 'evil.zip', dataBase64: (await zEvil.generateAsync({ type: 'nodebuffer' })).toString('base64'), cwd: impWsDir });
      assert.equal(rEvil.status, 400, 'rejects zip with path traversal');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
  console.log('[smoke] LAN KVM & Optional Modules hub config, route & native self-test checks passed');
}

