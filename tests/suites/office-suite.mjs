import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {
  createOfficeSuiteService,
  isProtectedSystemPath,
  normalizeOfficeServerUrl,
  signOnlyOfficeJwt,
  verifyOnlyOfficeJwt,
} from '../../lib/apps/office/office-suite.mjs';
import { createOfficeRoutes } from '../../lib/routes-office.mjs';
import { ROOT_DIR } from './helpers.mjs';

export async function runOfficeSuiteChecks() {
  // 1. JWT HS256 sign / verify / tamper / expiry
  const secret = 'office-test-secret-0123456789abcdef';
  const jwt = signOnlyOfficeJwt({ c: 'forcesave', key: 'abc123' }, secret);
  assert.equal(jwt.split('.').length, 3, 'OnlyOffice JWT has 3 segments');
  assert.deepEqual(verifyOnlyOfficeJwt(jwt, secret), { c: 'forcesave', key: 'abc123' }, 'valid JWT round-trips payload');
  assert.equal(verifyOnlyOfficeJwt(jwt.slice(0, -2) + 'xx', secret), null, 'tampered JWT signature is rejected');
  assert.equal(verifyOnlyOfficeJwt(jwt, 'wrong-secret'), null, 'wrong JWT secret is rejected');
  assert.equal(verifyOnlyOfficeJwt(signOnlyOfficeJwt({ exp: Math.floor(Date.now() / 1000) - 10 }, secret), secret), null, 'expired JWT is rejected');
  assert.equal(normalizeOfficeServerUrl('127.0.0.1:8080/'), 'http://127.0.0.1:8080', 'server URL normalizes protocol and trailing slash');
  assert.equal(isProtectedSystemPath('C:\\Windows\\System32\\evil.docx', 'win32'), true, 'Windows system directory is protected');
  assert.equal(isProtectedSystemPath('/System/Library/evil.docx', 'darwin'), true, 'macOS /System directory is protected');
  assert.equal(isProtectedSystemPath('/etc/evil.docx', 'linux'), true, 'POSIX /etc directory is protected');
  assert.equal(isProtectedSystemPath('/Users/demo/Documents/report.docx', 'darwin'), false, 'macOS user Documents path is editable');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-office-test-'));
  const prevLocalEnv = process.env.AGY_OFFICE_LOCAL_CONFIG;
  const fakeLocalConfig = path.join(tmpRoot, 'local.json');
  process.env.AGY_OFFICE_LOCAL_CONFIG = fakeLocalConfig;
  const dataDir = path.join(tmpRoot, 'data');
  const saveDir = path.join(tmpRoot, 'docs');
  fs.mkdirSync(dataDir, { recursive: true });

  // Mock OnlyOffice Document Server (healthcheck, api.js, file download, command service)
  let editedPayload = null;
  let lastCommand = null;
  const mockOo = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/healthcheck') { res.writeHead(200); return res.end('true'); }
    if (u.pathname === '/web-apps/apps/api/documents/api.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      return res.end('var DocsAPI = { version: "10.0.0" }; DocsAPI.DocEditor = function(){};');
    }
    if (u.pathname === '/edited.xlsx' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(editedPayload);
    }
    if (u.pathname === '/command' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      const parsed = JSON.parse(body || '{}');
      lastCommand = verifyOnlyOfficeJwt(parsed.token, secret);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 0 }));
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => mockOo.listen(0, '127.0.0.1', r));
  const mockPort = mockOo.address().port;
  const mockOrigin = `http://127.0.0.1:${mockPort}`;

  const settings = {
    cwd: tmpRoot,
    authSecret: 'test-auth-secret',
    office: { serverUrl: mockOrigin, jwtSecret: secret, defaultSaveDir: saveDir },
  };
  let savedCount = 0;
  const svc = createOfficeSuiteService({
    ROOT_DIR,
    DATA_DIR: dataDir,
    settings,
    saveSettings: () => { savedCount += 1; },
    log: () => {},
  });

  try {
    // 2. Probe & config
    const probe = await svc.probeServer();
    assert.equal(probe.ok, true, 'probe detects healthy OnlyOffice server');
    assert.equal(probe.version, '10.0.0', 'probe extracts OnlyOffice version');
    svc.updateConfig({ defaultSaveDir: saveDir });
    assert.ok(savedCount >= 1, 'updateConfig persists settings');

    // 3. Create blank xlsx / docx / pptx from official templates
    const xlsxDoc = svc.createDocument({ kind: 'xlsx', name: '销售汇总' });
    const docxDoc = svc.createDocument({ kind: 'docx', name: '周报' });
    const pptxDoc = svc.createDocument({ kind: 'pptx', name: '产品介绍' });
    const xlsxDup = svc.createDocument({ kind: 'xlsx', name: '销售汇总' });
    assert.equal(path.dirname(xlsxDoc.filePath), saveDir, 'document lands in default save dir');
    assert.equal(xlsxDup.name, '销售汇总 2.xlsx', 'duplicate name gets numeric suffix');
    for (const d of [xlsxDoc, docxDoc, pptxDoc]) {
      const zip = await JSZip.loadAsync(fs.readFileSync(d.filePath));
      assert.ok(zip.file('[Content_Types].xml'), `${d.kind} is a valid OOXML zip`);
    }
    const protectedSysDir = process.platform === 'win32' ? 'C:\\Windows' : '/etc';
    assert.throws(() => svc.createDocument({ kind: 'xlsx', dir: protectedSysDir }), /系统目录/, 'refuses to create documents in system directory');

    // 4. Batch operations: Excel (cells, formula, range, rows, style, sheet)
    await svc.applyBatchOperations(xlsxDoc.filePath, [
      { op: 'set_range', sheet: '工作表1', startRef: 'A1', values: [['项目', '金额'], ['硬件', 1200], ['软件', 800]] },
      { op: 'set_cell', sheet: '工作表1', ref: 'B4', formula: '=SUM(B2:B3)' },
      { op: 'set_cell', ref: 'C2', value: '已付' },
      { op: 'append_rows', rows: [['服务', 500, '待付']] },
      { op: 'set_style', range: 'A1:B1', bold: true, bgColor: '#F5F5F5' },
      { op: 'add_sheet', name: '备注' },
      { op: 'auto_width' },
    ]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(xlsxDoc.filePath);
    const ws = wb.worksheets[0];
    assert.equal(ws.getCell('A2').value, '硬件', 'xlsx set_range writes text');
    assert.equal(ws.getCell('B2').value, 1200, 'xlsx set_range writes numbers');
    assert.equal(ws.getCell('B4').value?.formula, 'SUM(B2:B3)', 'xlsx set_cell writes formula');
    assert.equal(ws.getCell('C2').value, '已付', 'xlsx set_cell writes string');
    assert.equal(ws.getCell('A5').value, '服务', 'xlsx append_rows appends row');
    assert.equal(ws.getCell('A1').font?.bold, true, 'xlsx set_style applies bold');
    assert.ok(wb.getWorksheet('备注'), 'xlsx add_sheet creates sheet');
    assert.ok(fs.existsSync(`${xlsxDoc.filePath}.bak`), 'batch edit creates .bak backup');

    // 4b. Regression: specifying a nonexistent sheet on a single-sheet workbook must throw instead of silently writing Sheet1
    const singleSheetDoc = svc.createDocument({ kind: 'xlsx', name: '单表严格校验' });
    await assert.rejects(
      () => svc.applyBatchOperations(singleSheetDoc.filePath, [
        { op: 'set_cell', sheet: '不存在的工作表', ref: 'A1', value: '错写标记' },
      ]),
      /工作表不存在/,
      'xlsx set_cell rejects nonexistent sheet name even on single-sheet workbook',
    );

    // 5. Batch operations: Word (append heading, table, cross-run replace)
    await svc.applyBatchOperations(docxDoc.filePath, [
      { op: 'append_paragraph', text: '本周工作总结', style: 'Heading1' },
      { op: 'append_paragraph', text: '完成了 Office 套件集成。' },
      { op: 'append_table', rows: [['任务', '状态'], ['集成', '完成']] },
      { op: 'replace_text', search: 'Office 套件集成', replace: 'OnlyOffice 深度集成' },
    ]);
    const docxZip = await JSZip.loadAsync(fs.readFileSync(docxDoc.filePath));
    const docXml = await docxZip.file('word/document.xml').async('string');
    assert.ok(docXml.includes('w:val="Heading1"'), 'docx append_paragraph writes heading style');
    assert.ok(docXml.includes('OnlyOffice 深度集成'), 'docx replace_text updates paragraph text');
    assert.ok(docXml.includes('<w:tbl>') && docXml.includes('状态'), 'docx append_table writes table');

    // 5b. Regression: replacing XML-tag letter "p" in docx must only modify <w:t> text nodes and never corrupt <w:p> tags
    await svc.applyBatchOperations(docxDoc.filePath, [
      { op: 'append_paragraph', text: 'apple pie http' },
      { op: 'replace_text', search: 'p', replace: 'X' },
    ]);
    const docxZipAfter = await JSZip.loadAsync(fs.readFileSync(docxDoc.filePath));
    const docXmlAfter = await docxZipAfter.file('word/document.xml').async('string');
    assert.ok(docXmlAfter.includes('aXXle Xie httX'), 'docx replace_text replaces text inside <w:t> nodes');
    assert.ok(docXmlAfter.includes('<w:p>') && docXmlAfter.includes('</w:p>'), 'docx replace_text preserves <w:p> XML tags');
    assert.ok(!docXmlAfter.includes('<w:X'), 'docx replace_text never corrupts XML tag names');

    // 6. Batch operations: PowerPoint (add slide, replace text)
    await svc.applyBatchOperations(pptxDoc.filePath, [
      { op: 'add_slide', title: '核心能力', bullets: ['完整工具栏', 'AI 批量修改', '本地安全保存'] },
      { op: 'add_slide', title: '路线图', bullets: ['第一阶段', '第二阶段'] },
    ]);
    const pptxZip = await JSZip.loadAsync(fs.readFileSync(pptxDoc.filePath));
    assert.ok(pptxZip.file('ppt/slides/slide2.xml'), 'pptx add_slide creates slide2.xml');
    assert.ok(pptxZip.file('ppt/slides/slide3.xml'), 'pptx add_slide creates slide3.xml');
    const presXml = await pptxZip.file('ppt/presentation.xml').async('string');
    const ctXml = await pptxZip.file('[Content_Types].xml').async('string');
    const slide2Xml = await pptxZip.file('ppt/slides/slide2.xml').async('string');
    assert.equal((presXml.match(/<p:sldId\b/g) || []).length, 3, 'presentation.xml lists all 3 slides');
    assert.ok(ctXml.includes('/ppt/slides/slide3.xml'), '[Content_Types].xml registers slide3');
    assert.ok(slide2Xml.includes('核心能力') && slide2Xml.includes('AI 批量修改'), 'slide2 contains title and bullets');

    // 7. Editor session config + file token + SSRF guard + real callback save + forcesave
    const session = svc.buildEditorConfig({ filePath: xlsxDoc.filePath, gatewayOrigin: 'http://127.0.0.1:7791', theme: 'dark' });
    assert.equal(session.config.documentType, 'cell', 'editor config maps xlsx to cell');
    assert.equal(session.config.editorConfig.customization.uiTheme, 'theme-dark', 'editor config follows dark theme');
    const cfgJwtPayload = verifyOnlyOfficeJwt(session.config.token, secret);
    assert.equal(cfgJwtPayload.document.key, session.key, 'editor config JWT signs document key');
    const fileToken = session.config.document.url.split('/api/office/file/')[1];
    assert.equal(svc.verifyFileToken(fileToken)?.filePath, xlsxDoc.filePath, 'file token resolves to target path');
    assert.equal(svc.verifyFileToken(fileToken + 'x'), null, 'tampered file token rejected');

    const ssrf = await svc.handleSaveCallback({
      token: fileToken,
      body: { status: 2, url: 'http://169.254.169.254/latest/meta-data' },
      authorization: 'Bearer ' + signOnlyOfficeJwt({ status: 2 }, secret),
    });
    assert.equal(ssrf.error, 1, 'callback rejects non-OnlyOffice download origin (SSRF guard)');

    editedPayload = fs.readFileSync(xlsxDoc.filePath);
    const cbBody = { status: 2, key: session.key, url: `${mockOrigin}/edited.xlsx` };
    const cb = await svc.handleSaveCallback({
      token: fileToken,
      body: cbBody,
      authorization: 'Bearer ' + signOnlyOfficeJwt({ payload: cbBody }, secret),
    });
    assert.equal(cb.error, 0, 'valid callback returns error:0');
    assert.equal(cb.saved, true, 'valid callback persists edited file');

    const badJwtCb = await svc.handleSaveCallback({
      token: fileToken,
      body: cbBody,
      authorization: 'Bearer ' + signOnlyOfficeJwt({ payload: cbBody }, 'bad-secret'),
    });
    assert.equal(badJwtCb.error, 1, 'callback with invalid outbox JWT is rejected');

    const fsRes = await svc.forceSave(xlsxDoc.filePath);
    assert.equal(fsRes.ok, true, 'forceSave succeeds via /command');
    assert.equal(lastCommand?.c, 'forcesave', 'command service receives signed forcesave command');

    // 8. AI plan generation via mocked btwService (fenced JSON extraction)
    const routes = createOfficeRoutes({
      officeSuite: svc,
      settings,
      btwService: {
        runCustomModelBtw: async () => '好的，方案如下：\n```json\n{"summary":"写入标题并求和","operations":[{"op":"set_cell","sheet":"Sheet1","ref":"A6","value":"合计"}]}\n```',
        runAcpBtw: async () => '{"summary":"追加一行","operations":[{"op":"append_rows","rows":[["测试",1]]}]}',
      },
      parseCustomModel: (m) => (String(m).startsWith('custom:') ? { model: m } : null),
      serverPort: 7791,
    });
    const plan = await routes.buildAiPlan({ filePath: xlsxDoc.filePath, instruction: '把 A6 写成合计', model: 'custom:test-model' });
    assert.equal(plan.summary, '写入标题并求和', 'AI plan extracts summary from fenced JSON');
    assert.equal(plan.operations.length, 1, 'AI plan extracts operations array');

    // 9. Local OnlyOffice auto-config: import secret from local.json & backfill loopback filter
    fs.writeFileSync(fakeLocalConfig, JSON.stringify({
      services: { CoAuthoring: { secret: { inbox: { string: 'local-imported-secret-32chars-long!!' } } } },
    }));
    const settings2 = { cwd: tmpRoot };
    const svc2 = createOfficeSuiteService({ ROOT_DIR, DATA_DIR: dataDir, settings: settings2, saveSettings: () => {}, log: () => {} });
    const syncRes = svc2.ensureLocalAutoConfigured({ restartServices: false });
    if (process.platform === 'win32') {
      assert.equal(syncRes.filterUpdated, true, 'missing request-filtering-agent is backfilled');
      assert.equal(settings2.office.jwtSecret, 'local-imported-secret-32chars-long!!', 'JWT secret auto-imported from local.json');
      const written = JSON.parse(fs.readFileSync(fakeLocalConfig, 'utf8'));
      assert.equal(written.services.CoAuthoring['request-filtering-agent'].allowLoopbackIPAddress, true, 'loopback download allowed');
      assert.equal(written.services.CoAuthoring['request-filtering-agent'].allowPrivateIPAddress, true, 'private IP download allowed');
    }

    // 9b. 配置目录无写权限（普通用户态）时：密钥照常导入，回环字段写不进去也不抛错
    if (process.platform === 'win32') {
      fs.writeFileSync(fakeLocalConfig, JSON.stringify({
        services: { CoAuthoring: { secret: { inbox: { string: 'local-imported-secret-32chars-long!!' } } } },
      }));
      const settings3 = { cwd: tmpRoot };
      const svc3 = createOfficeSuiteService({ ROOT_DIR, DATA_DIR: dataDir, settings: settings3, saveSettings: () => {}, log: () => {} });
      const realWriteFileSync = fs.writeFileSync;
      fs.writeFileSync = function patchedWriteFileSync(target, ...rest) {
        if (String(target).includes('local.json.')) {
          const err = new Error('EPERM: operation not permitted');
          err.code = 'EPERM';
          throw err;
        }
        return realWriteFileSync.call(fs, target, ...rest);
      };
      let syncRes3;
      try {
        syncRes3 = svc3.ensureLocalAutoConfigured({ restartServices: false });
      } finally {
        fs.writeFileSync = realWriteFileSync;
      }
      assert.equal(syncRes3.ok, true, 'auto-config stays ok when local.json is not writable');
      assert.equal(syncRes3.jwtConfigured, true, 'JWT secret imported even without write permission');
      assert.equal(syncRes3.filterUpdated, false, 'loopback filter not marked updated when write failed');
      assert.ok(syncRes3.filterSkipped, 'write failure reason is reported');
      assert.equal(settings3.office.jwtSecret, 'local-imported-secret-32chars-long!!', 'secret saved despite read-only config dir');
    }

    // 9c. 一键安装：响应头超时不会掐断后续慢速下载；重复点击幂等；已有 .part 通过 Range 断点续传
    if (process.platform === 'win32') {
      const cryptoMod = await import('node:crypto');
      const { EventEmitter } = await import('node:events');
      const payload = Buffer.from('fake-onlyoffice-installer-payload-for-resume-check');
      const sha256 = cryptoMod.createHash('sha256').update(payload).digest('hex');
      const half = Math.floor(payload.length / 2);
      const installCache = path.join(dataDir, 'cache');
      fs.mkdirSync(installCache, { recursive: true });
      fs.writeFileSync(path.join(installCache, 'onlyoffice-documentserver.exe.part'), payload.subarray(0, half));
      let fetchCalls = 0;
      let spawnCalls = 0;
      let capturedSignal = null;
      const svcInstall = createOfficeSuiteService({
        ROOT_DIR,
        DATA_DIR: dataDir,
        settings: { cwd: tmpRoot, office: { jwtSecret: 'local-imported-secret-32chars-long!!' } },
        saveSettings: () => {},
        log: () => {},
        installerMeta: { version: 'test', url: 'https://example.invalid/oo.exe', fallbackUrl: 'https://example.invalid/oo-fb.exe', sha256, bytes: payload.length },
        fetchImpl: async (url, init = {}) => {
          fetchCalls += 1;
          capturedSignal = init.signal;
          assert.equal(init.headers?.Range, `bytes=${half}-`, 'installer download resumes existing .part via Range header');
          const stream = new ReadableStream({
            async start(controller) {
              controller.enqueue(payload.subarray(half, half + 5));
              await new Promise((r) => setTimeout(r, 25));
              controller.enqueue(payload.subarray(half + 5));
              controller.close();
            },
          });
          return new Response(stream, { status: 206, headers: { 'content-length': String(payload.length - half) } });
        },
        spawnImpl: () => {
          spawnCalls += 1;
          const ee = new EventEmitter();
          setTimeout(() => ee.emit('exit', 0), 10);
          return ee;
        },
      });
      const first = await svcInstall.startLocalInstall();
      const second = await svcInstall.startLocalInstall();
      assert.equal(first.running, true, 'install starts in background');
      assert.equal(second.running, true, 'repeated install click is idempotent while running');
      assert.equal(fetchCalls, 1, 'repeated click does not start a second download');
      let finalInstall = svcInstall.getInstallProgress();
      for (let i = 0; i < 80 && finalInstall.running; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        finalInstall = svcInstall.getInstallProgress();
      }
      assert.equal(capturedSignal?.aborted, false, 'header timeout is cleared once headers arrive so slow body download is not aborted');
      assert.equal(finalInstall.stage, 'done', 'background install completes after modal-independent download');
      assert.equal(spawnCalls, 1, 'elevated installer launched exactly once');
      const savedInstaller = fs.readFileSync(path.join(installCache, 'onlyoffice-documentserver.exe'));
      assert.ok(savedInstaller.equals(payload), 'resumed installer file matches full payload byte-for-byte');
    }

    // 9d. 下载中断必须关闭写句柄（避免续传改名后把 .exe 锁死导致安装退出码 1），且安装器 stderr 精准可读
    if (process.platform === 'win32') {
      const cryptoMod = await import('node:crypto');
      const { EventEmitter } = await import('node:events');
      const { spawnSync } = await import('node:child_process');
      const leakDataDir = path.join(tmpRoot, 'data-leak-check');
      fs.mkdirSync(leakDataDir, { recursive: true });
      const payload = Buffer.from('onlyoffice-installer-handle-release-check-payload');
      const sha256 = cryptoMod.createHash('sha256').update(payload).digest('hex');
      const cut = 16;
      let attempt = 0;
      let capturedPsArgs = null;
      const svcLeak = createOfficeSuiteService({
        ROOT_DIR,
        DATA_DIR: leakDataDir,
        settings: { cwd: tmpRoot, office: { jwtSecret: 'local-imported-secret-32chars-long!!' } },
        saveSettings: () => {},
        log: () => {},
        installerMeta: { version: 'test', url: 'https://example.invalid/oo.exe', fallbackUrl: 'https://example.invalid/oo-fb.exe', sha256, bytes: payload.length },
        fetchImpl: async (url, init = {}) => {
          attempt += 1;
          if (attempt === 1) {
            const failingStream = new ReadableStream({
              start(controller) {
                controller.enqueue(payload.subarray(0, cut));
                setTimeout(() => controller.error(new Error('network reset')), 15);
              },
            });
            return new Response(failingStream, { status: 200, headers: { 'content-length': String(payload.length) } });
          }
          assert.equal(init.headers?.Range, `bytes=${cut}-`, 'second attempt resumes from interrupted .part');
          const okStream = new ReadableStream({
            start(controller) {
              controller.enqueue(payload.subarray(cut));
              controller.close();
            },
          });
          return new Response(okStream, { status: 206, headers: { 'content-length': String(payload.length - cut) } });
        },
        spawnImpl: (cmd, args) => {
          capturedPsArgs = { cmd, args };
          const ee = new EventEmitter();
          ee.stderr = new EventEmitter();
          setTimeout(() => {
            ee.stderr.emit('data', Buffer.from('The operation was canceled by the user.'));
            ee.emit('exit', 1);
          }, 15);
          return ee;
        },
      });
      await svcLeak.startLocalInstall();
      let st1 = svcLeak.getInstallProgress();
      for (let i = 0; i < 80 && st1.running; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        st1 = svcLeak.getInstallProgress();
      }
      assert.equal(st1.stage, 'error', 'first interrupted download ends in error state');

      await svcLeak.startLocalInstall();
      let st2 = svcLeak.getInstallProgress();
      for (let i = 0; i < 80 && st2.running; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        st2 = svcLeak.getInstallProgress();
      }
      assert.equal(st2.stage, 'error', 'canceled UAC fails install cleanly');
      assert.match(st2.error, /已取消管理员授权/, 'UAC cancellation reports clear Chinese error');
      const psCmd = String(capturedPsArgs?.args?.[2] || '');
      assert.ok(psCmd.includes('-PassThru') && psCmd.includes('$p.ExitCode'), 'PowerShell launcher forwards installer exit code');
      assert.ok(!psCmd.includes('\\\\'), 'PowerShell file path uses single-quoted literal without JSON double backslashes');

      // 关键实证：用外部 PowerShell OpenRead 检查最终 .exe 没有被当前 Node 进程泄漏写句柄锁定
      const finalExe = path.join(leakDataDir, 'cache', 'onlyoffice-documentserver.exe');
      const lockProbe = spawnSync('powershell.exe', [
        '-NoProfile', '-Command',
        `$fs = [System.IO.File]::OpenRead('${finalExe.replace(/'/g, "''")}'); $len = $fs.Length; $fs.Close(); Write-Output $len`,
      ], { encoding: 'utf8' });
      assert.equal(lockProbe.status, 0, `final installer exe must not be locked by leaked write handle: ${lockProbe.stderr}`);
      assert.equal(Number(lockProbe.stdout.trim()), payload.length, 'external process reads full installer cleanly');
    }

    // 10. URL scheme guard & PPTX single-title placeholder fix
    assert.throws(
      () => svc.updateConfig({ serverUrl: 'javascript:alert(1)' }),
      /http:\/\/|https:\/\//i,
      'office serverUrl rejects javascript: scheme',
    );
    assert.throws(
      () => svc.updateConfig({ serverUrl: 'file:///C:/Windows/win.ini' }),
      /http:\/\/|https:\/\//i,
      'office serverUrl rejects file: scheme',
    );
    const pptSingle = svc.createDocument({ kind: 'pptx', name: '单标题校验' });
    await svc.applyBatchOperations(pptSingle.filePath, [
      { op: 'add_slide', title: 'UNIQUE_SLIDE_TITLE_99', bullets: ['条目A', '条目B'] },
    ]);
    const JSZipMod = (await import('jszip')).default;
    const pptCheckZip = await JSZipMod.loadAsync(fs.readFileSync(pptSingle.filePath));
    const slideFiles = Object.keys(pptCheckZip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort();
    const addedSlideXml = await pptCheckZip.file(slideFiles[slideFiles.length - 1]).async('string');
    const titleOccurrences = (addedSlideXml.match(/UNIQUE_SLIDE_TITLE_99/g) || []).length;
    assert.equal(titleOccurrences, 1, 'PPTX add_slide writes title only once when title placeholder exists');

    // 11. macOS / POSIX Docker one-click OnlyOffice deployment (missing docker, stopped daemon, full mock deploy)
    {
      const { EventEmitter } = await import('node:events');
      const macSettingsNoDocker = { cwd: tmpRoot, office: {} };
      const svcNoDocker = createOfficeSuiteService({
        ROOT_DIR, DATA_DIR: dataDir, settings: macSettingsNoDocker, saveSettings: () => {}, log: () => {},
        platform: 'darwin', findDockerExeImpl: () => '',
      });
      await assert.rejects(
        () => svcNoDocker.startLocalInstall(),
        (err) => err?.statusCode === 400 && /OrbStack|Docker Desktop/i.test(err?.message || ''),
        'macOS Office deploy fails clearly when Docker/OrbStack is missing',
      );

      const makeMockDockerSpawn = (failInfo = false) => {
        const calls = [];
        const spawnImpl = (bin, args) => {
          calls.push({ bin, args });
          const ee = new EventEmitter();
          ee.stdout = new EventEmitter();
          ee.stderr = new EventEmitter();
          setTimeout(() => {
            if (args[0] === 'info' && failInfo) {
              ee.stderr.emit('data', Buffer.from('Cannot connect to the Docker daemon'));
              ee.emit('exit', 1);
            } else {
              ee.stdout.emit('data', Buffer.from('ok\n'));
              ee.emit('exit', 0);
            }
          }, 5);
          return ee;
        };
        return { calls, spawnImpl };
      };

      const stoppedDocker = makeMockDockerSpawn(true);
      const svcStopped = createOfficeSuiteService({
        ROOT_DIR, DATA_DIR: dataDir, settings: { cwd: tmpRoot, office: {} }, saveSettings: () => {}, log: () => {},
        platform: 'darwin', findDockerExeImpl: () => '/usr/local/bin/docker', spawnImpl: stoppedDocker.spawnImpl,
      });
      await assert.rejects(
        () => svcStopped.startLocalInstall(),
        (err) => err?.statusCode === 400 && /引擎未运行|OrbStack|Docker Desktop/i.test(err?.message || ''),
        'macOS Office deploy fails clearly when Docker daemon is stopped',
      );

      const prevDockerPortEnv = process.env.AGY_OFFICE_DOCKER_PORT;
      process.env.AGY_OFFICE_DOCKER_PORT = String(mockPort);
      try {
        const okDocker = makeMockDockerSpawn(false);
        const macSettingsOk = { cwd: tmpRoot, office: {} };
        const svcMacOk = createOfficeSuiteService({
          ROOT_DIR, DATA_DIR: dataDir, settings: macSettingsOk, saveSettings: () => {}, log: () => {},
          platform: 'darwin', findDockerExeImpl: () => '/opt/homebrew/bin/docker', spawnImpl: okDocker.spawnImpl,
        });
        const initProg = await svcMacOk.startLocalInstall();
        assert.equal(initProg.running, true, 'macOS Docker deploy starts in background');
        assert.equal(initProg.mode, 'docker', 'macOS Docker deploy marks mode=docker');
        let prog = svcMacOk.getInstallProgress();
        for (let i = 0; i < 80 && prog.running; i += 1) {
          await new Promise((r) => setTimeout(r, 25));
          prog = svcMacOk.getInstallProgress();
        }
        assert.equal(prog.stage, 'done', `macOS Docker deploy completes cleanly (error=${prog.error})`);
        assert.equal(macSettingsOk.office.serverUrl, `http://127.0.0.1:${mockPort}`, 'macOS Docker deploy saves local container serverUrl');
        assert.ok(macSettingsOk.office.jwtSecret && macSettingsOk.office.jwtSecret.length >= 32, 'macOS Docker deploy generates & saves JWT secret');
        const runCall = okDocker.calls.find((c) => c.args[0] === 'run');
        assert.ok(runCall, 'macOS Docker deploy executes docker run');
        assert.ok(runCall.args.includes(`127.0.0.1:${mockPort}:80`), 'Docker binds OnlyOffice strictly to loopback 127.0.0.1');
        assert.ok(runCall.args.includes('--add-host=host.docker.internal:host-gateway'), 'Docker configures host.docker.internal bridge');
        assert.ok(runCall.args.includes(`JWT_SECRET=${macSettingsOk.office.jwtSecret}`), 'Docker passes generated JWT_SECRET into container');
      } finally {
        if (prevDockerPortEnv === undefined) delete process.env.AGY_OFFICE_DOCKER_PORT;
        else process.env.AGY_OFFICE_DOCKER_PORT = prevDockerPortEnv;
      }
    }

    console.log('[smoke] office suite (JWT, templates, xlsx/docx/pptx batch ops, callback SSRF & save, forcesave, AI plan, local auto-config, installer resume, macOS Docker) passed');
  } finally {
    if (prevLocalEnv === undefined) delete process.env.AGY_OFFICE_LOCAL_CONFIG;
    else process.env.AGY_OFFICE_LOCAL_CONFIG = prevLocalEnv;
    mockOo.close();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}
