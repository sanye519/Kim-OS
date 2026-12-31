import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cdpRawConnect, findChromiumExe, httpRequestJson } from '../../lib/apps/bridges/cdp-browser.mjs';
import { toKimiModelAlias } from '../../lib/kimi-config.mjs';
import { ROOT_DIR, SMOKE_INTERNAL_TOKEN, buildTempFixture, findFreePort, stopChild, writeMockAcpBinary } from './helpers.mjs';

async function waitForServerHealth(baseUrl, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) return await r.json();
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`dual-device isolated server did not become healthy at ${baseUrl}`);
}

async function fetchJson(baseUrl, reqPath, opts = {}) {
  const r = await fetch(`${baseUrl}${reqPath}`, {
    method: opts.method || 'GET',
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    ...(opts.body !== undefined ? { body: typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body) } : {}),
    signal: AbortSignal.timeout(opts.timeoutMs || 15000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${opts.method || 'GET'} ${reqPath} -> HTTP ${r.status}: ${JSON.stringify(data).slice(0, 240)}`);
  return data;
}

function createPageClient(cdp) {
  async function evalVal(expression) {
    const res = await cdp.call('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
    }, 20000);
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate error';
      throw new Error(`Browser eval failed: ${desc}`);
    }
    return res?.result?.value;
  }

  async function waitFor(predicateExpr, label, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await evalVal(`return Boolean(${predicateExpr});`).catch(() => false);
      if (ok) return true;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for: ${label} | state=${JSON.stringify(await evalVal(`return { url: location.href, ready: document.readyState, typeOfS: typeof S, typeOfOpen: typeof openSession, models: typeof S !== 'undefined' && Array.isArray(S.models) ? S.models.length : -1, bootSettled: window.__agyBootSettled, bodyLen: (document.body?.innerText || '').length };`).catch((e) => ({ evalErr: String(e?.message || e) })))}`);
  }

  async function tapWithRealTouch(selector, containsText = '') {
    const expr = `(async () => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((n) => n.offsetParent !== null);
      const el = ${containsText ? `els.find((n) => n.textContent.includes(${JSON.stringify(containsText)}))` : 'els[0]'};
      if (!el) return { error: 'element not found: ' + ${JSON.stringify(selector)} };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      await new Promise((r) => setTimeout(r, 90));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r1 = el.getBoundingClientRect();
      await new Promise((r) => setTimeout(r, 40));
      const r2 = el.getBoundingClientRect();
      if (Math.abs(r1.left - r2.left) > 1 || Math.abs(r1.top - r2.top) > 1) {
        return { error: 'element still moving before tap: ' + JSON.stringify({ r1: [r1.left, r1.top], r2: [r2.left, r2.top] }) };
      }
      const x = r2.left + r2.width / 2;
      const y = r2.top + r2.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || (hit !== el && !el.contains(hit))) return { error: 'tap point occluded by ' + (hit ? hit.tagName + '.' + hit.className : 'null') };
      window.__dualTouchEnds = window.__dualTouchEnds || 0;
      if (!window.__dualTouchBound) {
        window.__dualTouchBound = true;
        window.addEventListener('touchend', () => { window.__dualTouchEnds += 1; }, true);
      }
      return { x, y };
    })()`;
    const res = await cdp.call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, 8000);
    const info = res?.result?.value;
    if (!info || info.error) throw new Error(info?.error || `Cannot locate touch target ${selector}`);
    await cdp.call('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: info.x, y: info.y, id: 1, radiusX: 5, radiusY: 5, force: 1 }],
    }, 8000);
    await new Promise((r) => setTimeout(r, 35));
    await cdp.call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, 8000);
  }

  return { evalVal, waitFor, tapWithRealTouch };
}

export async function runDualDeviceBrowserChecks({ optional = false, t = null } = {}) {
  let anySectionFailed = false;
  const runSection = async (name, fn) => {
    const wrapped = async () => {
      try {
        await fn();
      } catch (err) {
        anySectionFailed = true;
        throw err;
      }
    };
    return (t && typeof t.test === 'function') ? t.test(name, wrapped) : wrapped();
  };
  const exe = findChromiumExe();
  if (!exe) {
    if (!optional || process.env.AGY_BROWSER_SMOKE_REQUIRED === '1') {
      throw new Error('No local Chrome/Edge executable found for dual-device browser test');
    }
    console.log('[smoke] dual-device browser checks skipped (no Chromium executable)');
    return;
  }

  const t0 = Date.now();
  const serverPort = await findFreePort();
  const cdpPort = await findFreePort();
  const baseUrl = `http://127.0.0.1:${serverPort}`;
  const fixture = buildTempFixture();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-browser-dual-prof-'));
  const answerOutFile = path.join(fixture.root, 'ask-answer.json');
  let serverChild = null;
  let browserChild = null;
  let browserCdp = null;
  let desktopCdp = null;
  let mobileCdp = null;

  try {
    const mockKimiExe = writeMockAcpBinary(fixture.root, {
      serverPort,
      internalToken: SMOKE_INTERNAL_TOKEN,
      answerOutFile,
      modelValue: toKimiModelAlias('custom:mockdual:mock-model'),
      agentName: 'mock-kimi-acp',
    });

    const settingsPath = path.join(fixture.dataDir, 'settings.json');
    const seeded = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    seeded.agyExe = 'nonexistent-agy-dual-smoke';
    seeded.kimiExe = mockKimiExe;
    seeded.defaultModel = 'custom:mockdual:mock-model';
    seeded.defaultPermissionMode = 'auto';
    seeded.defaultThinking = '';
    seeded.autoCompactTokens = 0;
    seeded.autoResumeOnRestart = false;
    seeded.translateThinking = false;
    seeded.office = { serverUrl: 'http://127.0.0.1:1', jwtSecret: '', defaultSaveDir: path.join(fixture.wsDir, 'documents') };
    seeded.customProviders = [{
      id: 'mockdual',
      name: 'Dual Mock',
      type: 'openai',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'sk-mock-dual',
      models: [{ model: 'mock-model', displayName: 'Mock Dual Model', maxContextSize: 1048576 }],
    }];
    fs.writeFileSync(settingsPath, JSON.stringify(seeded, null, 2), 'utf8');

    serverChild = spawn(process.execPath, [path.join(ROOT_DIR, 'server.mjs')], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        AGY_ACP_PORT: String(serverPort),
        AGY_ACP_ISOLATED: '1',
        AGY_ACP_DATA_DIR: fixture.dataDir,
        AGY_AUTH_DISABLED: '1',
        AGY_INTERNAL_TOKEN: SMOKE_INTERNAL_TOKEN,
        AGY_UI_DIFF_DISABLE: '1',
        GITEE_TOKEN: '',
        Gitee: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    try { os.setPriority(serverChild.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* ignore */ }
    let serverStderr = '';
    serverChild.stderr.on('data', (d) => {
      serverStderr += d.toString();
      if (serverStderr.length > 6000) serverStderr = serverStderr.slice(-6000);
    });

    const health = await waitForServerHealth(baseUrl, 15000).catch((e) => {
      throw new Error(`${e.message}\nserver stderr: ${serverStderr.slice(-800)}`);
    });
    assert.equal(health.ok, true, 'dual-device isolated server healthy');

    let activeCdpPort = cdpPort;
    const launchHeadlessBrowser = async (port, userDataDir) => {
      const chromeArgs = [
        '--headless=new',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${userDataDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-crash-reporter',
        '--disable-breakpad',
        '--disable-sync',
        '--metrics-recording-only',
        '--mute-audio',
        '--password-store=basic',
        '--use-mock-keychain',
        '--window-size=1366,820',
        '--window-position=-32000,-32000',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--disable-features=CalculateNativeWinOcclusion',
        'about:blank',
      ];
      if (process.platform === 'linux') chromeArgs.push('--disable-dev-shm-usage');
      if (process.env.AGY_BROWSER_NO_SANDBOX === '1' || (process.env.CI === 'true' && process.platform === 'linux')) {
        chromeArgs.push('--no-sandbox');
      }

      const child = spawn(exe, chromeArgs, {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* ignore */ }

      let browserStderr = '';
      let exitedCode = null;
      child.stderr?.on('data', (d) => {
        browserStderr += d.toString();
        if (browserStderr.length > 4000) browserStderr = browserStderr.slice(-4000);
      });
      child.once('exit', (code, signal) => {
        exitedCode = signal ? `signal ${signal}` : String(code ?? 'unknown');
      });

      if (process.platform === 'win32') {
        const out = execFileSync('powershell.exe', [
          '-NoProfile', '-Command',
          `(Get-Process -Id ${child.pid} -ErrorAction Stop).MainWindowHandle`,
        ], { encoding: 'utf8', windowsHide: true }).trim();
        assert.equal(Number(out), 0, 'dual-device headless browser must have zero visible foreground window handles');
      }

      const deadline = Date.now() + 30000;
      let version = null;
      while (Date.now() < deadline) {
        if (exitedCode !== null) break;
        try {
          version = await httpRequestJson(`http://127.0.0.1:${port}/json/version`, 'GET', 1500);
          if (version?.webSocketDebuggerUrl) break;
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!version?.webSocketDebuggerUrl) {
        await stopChild(child);
        const detail = [
          exitedCode !== null ? `exit=${exitedCode}` : 'timeout=30000ms',
          browserStderr.trim() ? `stderr=${browserStderr.trim().slice(-600)}` : '',
        ].filter(Boolean).join(' ');
        throw new Error(`dual-device browser CDP not ready on ${port} (${detail})`);
      }
      return { child, cdp: await cdpRawConnect(version.webSocketDebuggerUrl) };
    };

    try {
      const launched = await launchHeadlessBrowser(activeCdpPort, path.join(profileDir, 'run1'));
      browserChild = launched.child;
      browserCdp = launched.cdp;
    } catch (firstErr) {
      activeCdpPort = await findFreePort();
      const launched = await launchHeadlessBrowser(activeCdpPort, path.join(profileDir, 'run2')).catch((secondErr) => {
        throw new Error(`${secondErr.message} [first attempt: ${firstErr.message}]`);
      });
      browserChild = launched.child;
      browserCdp = launched.cdp;
    }

    const createIsolatedDeviceTarget = async ({ mobile }) => {
      const ctxRes = await browserCdp.call('Target.createBrowserContext', { disposeOnDetach: false }, 8000);
      const browserContextId = ctxRes.browserContextId;
      const tRes = await browserCdp.call('Target.createTarget', { url: 'about:blank', browserContextId }, 8000);
      const targetId = tRes.targetId;
      let wsUrl = '';
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const list = await httpRequestJson(`http://127.0.0.1:${activeCdpPort}/json/list`, 'GET', 1500).catch(() => []);
        const hit = Array.isArray(list) ? list.find((x) => x.id === targetId) : null;
        if (hit?.webSocketDebuggerUrl) { wsUrl = hit.webSocketDebuggerUrl; break; }
        await new Promise((r) => setTimeout(r, 120));
      }
      if (!wsUrl) throw new Error('isolated device target ws url not found');
      const cdp = await cdpRawConnect(wsUrl);
      await cdp.call('Page.enable', {}, 8000);
      await cdp.call('Runtime.enable', {}, 8000);
      if (mobile) {
        await cdp.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }, 8000);
        await cdp.call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, 8000);
        await cdp.call('Emulation.setUserAgentOverride', {
          userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        }, 8000);
      } else {
        await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 820, deviceScaleFactor: 1, mobile: false }, 8000);
        await cdp.call('Emulation.setTouchEmulationEnabled', { enabled: false, maxTouchPoints: 1 }, 8000);
      }
      return { browserContextId, targetId, cdp, client: createPageClient(cdp) };
    };

    const desktop = await createIsolatedDeviceTarget({ mobile: false });
    const mobile = await createIsolatedDeviceTarget({ mobile: true });
    desktopCdp = desktop.cdp;
    mobileCdp = mobile.cdp;

    await Promise.all([
      desktop.cdp.call('Page.navigate', { url: `${baseUrl}/` }, 10000),
      mobile.cdp.call('Page.navigate', { url: `${baseUrl}/` }, 10000),
    ]);

    await Promise.all([
      desktop.client.waitFor(`typeof S !== 'undefined' && typeof openSession === 'function' && Array.isArray(S.models) && S.models.length > 0`, 'desktop app ready', 20000),
      mobile.client.waitFor(`typeof S !== 'undefined' && typeof openSession === 'function' && Array.isArray(S.models) && S.models.length > 0`, 'mobile app ready', 20000),
    ]);

    let sessionId = '';

    await runSection('dual-device SSE ask-card sync & review annotations', async () => {
    // 手机端冷启动首屏减重守卫：非首屏重型岛在用户首次触碰前均保持未加载（0 KB 首屏下载）
    const mobileColdBootLazy = await mobile.client.evalVal(`
      return {
        rightPanel: Boolean(window.__agyRightPanelLoaded),
        browserLive: Boolean(window.__agyBrowserLiveLoaded),
        searchQuote: Boolean(window.__agySearchQuoteLoaded),
        composerMenu: Boolean(window.__agyComposerMenuLoaded),
        settings: typeof window.createSettingsController === 'function',
      };
    `);
    assert.deepEqual(
      mobileColdBootLazy,
      { rightPanel: false, browserLive: false, searchQuote: false, composerMenu: false, settings: false },
      `mobile cold start defers non-initial heavy bundles: ${JSON.stringify(mobileColdBootLazy)}`,
    );

    // 证明两个隔离 BrowserContext 之间 localStorage / Cookie 完全隔离
    const storageIsolation = await Promise.all([
      desktop.client.evalVal(`localStorage.setItem('__dual_dev_mark', 'desktop'); return document.cookie;`),
      mobile.client.evalVal(`return localStorage.getItem('__dual_dev_mark');`),
    ]);
    assert.equal(storageIsolation[1], null, 'mobile device context must not share desktop localStorage');

    // 证明未激活的后台页面没有被 Chrome 定时器节流拖慢
    const timerProbe = await Promise.all([
      desktop.client.evalVal(`const t0 = performance.now(); await new Promise((r) => setTimeout(r, 100)); return Math.round(performance.now() - t0);`),
      mobile.client.evalVal(`const t0 = performance.now(); await new Promise((r) => setTimeout(r, 100)); return Math.round(performance.now() - t0);`),
    ]);
    assert.ok(timerProbe[0] < 700 && timerProbe[1] < 700, `background pages must not be throttled: ${JSON.stringify(timerProbe)}`);

    // 创建真实会话（自定义模型自动路由到 Kimi Code ACP 通道）
    const created = await fetchJson(baseUrl, '/api/session', {
      method: 'POST',
      body: { cwd: fixture.wsDir, model: 'custom:mockdual:mock-model', modeId: 'auto' },
    });
    sessionId = created.session.id;
    assert.ok(sessionId, 'session created');

    await Promise.all([
      desktop.client.evalVal(`await openSession(${JSON.stringify(sessionId)}, '', false, false, {}); return true;`),
      mobile.client.evalVal(`await openSession(${JSON.stringify(sessionId)}, '', false, false, {}); return true;`),
    ]);
    await Promise.all([
      desktop.client.waitFor(`S.sid === ${JSON.stringify(sessionId)} && S.sseConnected`, 'desktop SSE connected to session', 12000),
      mobile.client.waitFor(`S.sid === ${JSON.stringify(sessionId)} && S.sseConnected`, 'mobile SSE connected to session', 12000),
    ]);

    // 场景 1：自定义模型经 Kimi ACP 触发提问卡 -> 双端同时弹卡 -> 手机真触屏单选并提交 -> 电脑无刷新自动收起
    await fetchJson(baseUrl, `/api/session/${sessionId}/prompt`, {
      method: 'POST',
      body: { text: `触发双端提问卡 (sessionId: ${sessionId})` },
    });

    await Promise.all([
      desktop.client.waitFor(`!!document.querySelector('#askDock .qcard') && !document.getElementById('askDock').hidden`, 'question card on desktop', 15000),
      mobile.client.waitFor(`!!document.querySelector('#askDock .qcard') && !document.getElementById('askDock').hidden`, 'question card on mobile', 15000),
    ]);

    const mobileCardBefore = await mobile.client.evalVal(`
      const c = document.querySelector('#askDock .qcard');
      return {
        isMultiClass: c.classList.contains('is-multi'),
        multiAttr: c.dataset.multi,
        optCount: c.querySelectorAll('button.qopt').length,
        closeFont: getComputedStyle(c.querySelector('.qclose')).fontFamily,
      };
    `);
    assert.equal(mobileCardBefore.isMultiClass, true, 'ask card keeps permanent multi-select is-multi class');
    assert.equal(mobileCardBefore.multiAttr, '1', 'ask card keeps permanent data-multi=1');
    assert.equal(mobileCardBefore.optCount, 2, 'ask card renders 2 option buttons');
    assert.ok(!/arial/i.test(mobileCardBefore.closeFont), `close button uses UI font not Arial: ${mobileCardBefore.closeFont}`);

    const probeAskChromeExpr = `
      const c = document.querySelector('#askDock .qcard');
      const head = c?.querySelector('.qh');
      const probe = document.createElement('div');
      probe.style.background = 'var(--brand-blue-soft)';
      document.body.appendChild(probe);
      const expectedBg = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        qtabCount: c ? c.querySelectorAll('.qtabs, .qtab').length : -1,
        headBg: head ? getComputedStyle(head).backgroundColor : '',
        expectedBg,
      };
    `;
    const [desktopAskChrome, mobileAskChrome] = await Promise.all([
      desktop.client.evalVal(probeAskChromeExpr),
      mobile.client.evalVal(probeAskChromeExpr),
    ]);
    for (const [label, probe] of [['desktop', desktopAskChrome], ['mobile', mobileAskChrome]]) {
      assert.equal(probe.qtabCount, 0, `${label} ask card renders zero redundant 1/2/3/4 qtab number buttons`);
      assert.equal(probe.headBg, probe.expectedBg, `${label} ask card header uses --brand-blue-soft background (${probe.headBg})`);
      assert.ok(probe.headBg && probe.headBg !== 'rgba(0, 0, 0, 0)' && probe.headBg !== 'transparent', `${label} ask card header background is not transparent`);
    }

    await mobile.client.tapWithRealTouch('#askDock button.qopt', '选项甲');
    await mobile.client.waitFor(`document.querySelectorAll('#askDock button.qopt.selected').length === 1`, 'mobile touch selected option 1', 5000);
    await mobile.client.tapWithRealTouch('#askDock button.qopt', '选项甲');
    await mobile.client.waitFor(`document.querySelectorAll('#askDock button.qopt.selected').length === 0`, 'mobile touch toggled option 1 off', 5000);
    await mobile.client.tapWithRealTouch('#askDock button.qopt', '选项乙');
    await mobile.client.waitFor(`
      document.querySelectorAll('#askDock button.qopt.selected').length === 1
      && document.querySelector('#askDock button.qopt.selected .qopt-label')?.textContent.trim() === '选项乙'
    `, 'mobile touch selected option 2 cleanly', 5000);
    const touchCount = await mobile.client.evalVal(`return window.__dualTouchEnds || 0;`);
    assert.ok(touchCount >= 2, `option selection went through real touch events (touchend count=${touchCount})`);

    await mobile.client.tapWithRealTouch('#askDock .qbtn-submit');

    await desktop.client.waitFor(`
      !document.querySelector('#askDock .qcard')
      && document.querySelectorAll('.ask-settled[data-ask-id]').length === 1
      && document.querySelector('.ask-settled .as-ans')?.textContent.includes('选项乙')
    `, 'desktop card auto-closes via SSE broadcast without page reload and shows single settled row', 3500);

    await mobile.client.waitFor(`
      !document.querySelector('#askDock .qcard')
      && document.querySelectorAll('.ask-settled[data-ask-id]').length === 1
    `, 'mobile also shows exactly one settled row (no duplicate broadcast insertion)', 3500);

    await Promise.all([
      desktop.client.waitFor(`!S.busy && document.body.innerText.includes('双端提问已完成')`, 'turn 1 completed on desktop', 15000),
      mobile.client.waitFor(`!S.busy && document.body.innerText.includes('双端提问已完成')`, 'turn 1 completed on mobile', 15000),
    ]);
    const receivedObj = JSON.parse(fs.readFileSync(answerOutFile, 'utf8'));
    assert.equal(receivedObj.answer, '选项乙', `Kimi ACP received exact touch-picked answer: ${JSON.stringify(receivedObj)}`);

    // 1b) Review annotations: typing draft survives real outside click, and saved items render numbered badges before first <mark>
    const openReviewComposerForQuote = async (quote, noteText) => {
      const opened = await desktop.client.evalVal(`
        const needle = ${JSON.stringify(quote)};
        const msgBox = [...document.querySelectorAll('.msg-ai')].find((el) => el.getClientRects().length > 0 && el.textContent.includes(needle));
        if (!msgBox) throw new Error('assistant .msg-ai with quote not found: ' + needle);
        const walker = document.createTreeWalker(msgBox, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && !node.nodeValue.includes(needle)) node = walker.nextNode();
        if (!node) throw new Error('single text node with quote not found: ' + needle);
        const idx = node.nodeValue.indexOf(needle);
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + needle.length);
        const r = range.getBoundingClientRect();
        await window.AgyReview.openComposerFromSelection({
          quote: needle,
          range,
          msgBox,
          rect: { left: r.left, top: r.top, bottom: r.bottom, right: r.right, width: r.width, height: r.height },
        });
        return true;
      `);
      assert.equal(opened, true, `review composer opened for quote "${quote}"`);
      await desktop.client.waitFor(`Boolean(document.querySelector('.rev-composer-pop .rev-pop-ta'))`, `review composer textarea visible for "${quote}"`, 8000);
      await desktop.client.evalVal(`
        const ta = document.querySelector('.rev-composer-pop .rev-pop-ta');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(noteText)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.focus();
        return true;
      `);
      await desktop.client.waitFor(`!document.querySelector('.rev-composer-pop .rev-btn.primary')?.disabled`, 'review save button enabled after input', 5000);
    };

    await openReviewComposerForQuote('双端提问已完成', '第一条批注意见草稿');
    const outsidePoint = await desktop.client.evalVal(`
      const pop = document.querySelector('.rev-composer-pop');
      const pr = pop.getBoundingClientRect();
      for (const sel of ['#input', '.topbar', '#topbar', 'header']) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 12) continue;
        const x = Math.round(r.left + Math.min(r.width / 2, 90));
        const y = Math.round(r.top + r.height / 2);
        if ((x < pr.left || x > pr.right || y < pr.top || y > pr.bottom) && !pop.contains(document.elementFromPoint(x, y))) {
          return { x, y };
        }
      }
      throw new Error('could not find safe outside click point outside review popover');
    `);
    await desktop.cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: outsidePoint.x, y: outsidePoint.y }, 5000);
    await desktop.cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: outsidePoint.x, y: outsidePoint.y, button: 'left', clickCount: 1 }, 5000);
    await desktop.cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: outsidePoint.x, y: outsidePoint.y, button: 'left', clickCount: 1 }, 5000);
    await new Promise((r) => setTimeout(r, 350));
    const draftAfterOutside = await desktop.client.evalVal(`
      const pop = document.querySelector('.rev-composer-pop');
      return { open: Boolean(pop), val: pop?.querySelector('.rev-pop-ta')?.value ?? null };
    `);
    assert.equal(draftAfterOutside.open, true, 'review composer stays open after real outside mouse click');
    assert.equal(draftAfterOutside.val, '第一条批注意见草稿', 'unfinished review draft text is preserved after real outside mouse click');

    await desktop.client.evalVal(`document.querySelector('.rev-composer-pop .rev-btn.primary')?.click(); return true;`);
    await desktop.client.waitFor(`
      document.querySelectorAll('.rev-hl-badge').length === 1
      && !document.querySelector('.rev-composer-pop')
    `, 'first review annotation saved, popover closed and 1 badge highlighted', 8000);

    await openReviewComposerForQuote('选项乙', '第二条批注意见');
    await desktop.client.evalVal(`document.querySelector('.rev-composer-pop .rev-btn.primary')?.click(); return true;`);
    await desktop.client.waitFor(`
      document.querySelectorAll('.rev-hl-badge').length === 2
      && !document.querySelector('.rev-composer-pop')
    `, 'second review annotation saved and 2 badges highlighted', 8000);

    const badgeLayout = await desktop.client.evalVal(`
      const badges = [...document.querySelectorAll('.rev-hl-badge')];
      return badges.map((b) => {
        const next = b.nextElementSibling;
        const r = b.getBoundingClientRect();
        return {
          text: b.textContent.trim(),
          nextIsMark: Boolean(next && next.classList.contains('rev-hl')),
          nextNum: next?.dataset?.annNum || '',
          width: r.width,
          height: r.height,
        };
      });
    `);
    assert.deepEqual(badgeLayout.map((b) => b.text), ['1', '2'], 'review highlight badges are numbered 1 and 2 in order');
    assert.ok(badgeLayout.every((b, i) => b.nextIsMark && b.nextNum === String(i + 1) && b.width > 0 && b.height > 0), `each number badge sits right before its own <mark> with visible size: ${JSON.stringify(badgeLayout)}`);
    const persistedAnns = await fetchJson(baseUrl, `/api/session/${sessionId}/annotations`);
    assert.equal(persistedAnns.body?.annotations?.length ?? persistedAnns.annotations?.length ?? 0, 2, 'both review annotations persisted to session store');

    await fetchJson(baseUrl, `/api/session/${sessionId}/annotations?all=1`, { method: 'DELETE' });
    await desktop.client.waitFor(`document.querySelectorAll('.rev-hl-badge').length === 0`, 'review annotations cleaned up after regression check', 5000);
    });

    await runSection('desktop quota popover & mobile touch radial menu, lightbox & composer chips', async () => {
    // 1) Desktop quota popover must open and render React QuotaContentView cleanly (regression guard for missing hook imports)
    await desktop.client.evalVal(`
      if (typeof openUsagePopover === 'function') openUsagePopover();
      else document.getElementById('usageFab')?.click();
      return true;
    `);
    await desktop.client.waitFor(`
      (() => {
        const pop = document.getElementById('usagePopover');
        if (!pop || pop.hidden) return false;
        const head = pop.querySelector('.quota-head');
        const scroll = pop.querySelector('.quota-scroll');
        return Boolean(head && scroll && Math.round(pop.getBoundingClientRect().height) > 120);
      })()
    `, 'desktop quota popover renders head, tabs and scroll body with real height', 5000);
    const quotaCheck = await desktop.client.evalVal(`
      const pop = document.getElementById('usagePopover');
      const tabCount = pop.querySelectorAll('.quota-tab-pill').length;
      const h = Math.round(pop.getBoundingClientRect().height);
      if (typeof closeUsagePopover === 'function') closeUsagePopover();
      return { tabCount, h };
    `);
    assert.ok(quotaCheck.tabCount >= 1 && quotaCheck.h > 120, `quota popover rendered tabs & body: ${JSON.stringify(quotaCheck)}`);

    // 2) Mobile pending image thumb: hidden actions by default, long-press reveals @/delete radial, slide-release picks action or cancels on blank
    const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await mobile.client.evalVal(`
      S.pendingImages.length = 0;
      S.pendingImages.push({
        id: 'att-touch-test-1',
        ordinal: 1,
        label: '图片 1',
        name: 'touch-test.png',
        mimeType: 'image/png',
        size: 68,
        data: ${JSON.stringify(tinyPng)},
      });
      renderAttChips();
      return true;
    `);
    const thumbInit = await mobile.client.evalVal(`
      const thumb = document.querySelector('#attChips .media-thumb');
      const acts = thumb?.querySelector(':scope > .media-thumb-actions');
      const cs = acts ? getComputedStyle(acts) : null;
      const r = thumb ? thumb.getBoundingClientRect() : null;
      return { hasThumb: Boolean(thumb), opacity: cs?.opacity, pe: cs?.pointerEvents, x: r ? r.left + r.width / 2 : 0, y: r ? r.top + r.height / 2 : 0 };
    `);
    assert.equal(thumbInit.hasThumb, true, 'mobile renders pending image thumbnail');
    assert.equal(thumbInit.opacity, '0', 'mobile image thumb hides @/delete bar until long press');
    assert.equal(thumbInit.pe, 'none', 'mobile hidden @/delete bar does not intercept taps');

    const runTouchLongPress = async (targetAct) => {
      const pos = await mobile.client.evalVal(`
        const r = document.querySelector('#attChips .media-thumb').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      `);
      await mobile.cdp.call('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: pos.x, y: pos.y, id: 7, radiusX: 6, radiusY: 6, force: 1 }],
      }, 8000);
      await mobile.client.waitFor(`Boolean(document.querySelector('.media-touch-radial.is-open'))`, 'long-press opens radial action menu', 2000);
      let dest = { x: Math.max(10, pos.x + 140), y: Math.max(40, pos.y - 120) };
      if (targetAct) {
        dest = await mobile.client.evalVal(`
          const btn = document.querySelector('.media-touch-radial .media-touch-act[data-act=${JSON.stringify(targetAct)}]');
          const r = btn.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        `);
      }
      await mobile.cdp.call('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: dest.x, y: dest.y, id: 7, radiusX: 6, radiusY: 6, force: 1 }],
      }, 8000);
      await new Promise((r) => setTimeout(r, 40));
      const hovered = await mobile.client.evalVal(`
        const h = document.querySelector('.media-touch-radial .media-touch-act.is-hovered');
        return h ? h.dataset.act : null;
      `);
      assert.equal(hovered, targetAct || null, `long-press drag highlight matches ${targetAct || 'blank'}`);
      await mobile.cdp.call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, 8000);
      await mobile.client.waitFor(`!document.querySelector('.media-touch-radial')`, 'radial menu closes on release', 2000);
    };

    // Release on blank -> no-op
    await runTouchLongPress(null);
    const afterBlank = await mobile.client.evalVal(`return { imgs: S.pendingImages.length, pills: document.querySelectorAll('#input .attachment-pill').length, lbOpen: Boolean(document.getElementById('mediaLightbox') && !document.getElementById('mediaLightbox').hidden) };`);
    assert.deepEqual(afterBlank, { imgs: 1, pills: 0, lbOpen: false }, 'releasing on blank performs no action and does not open lightbox');

    // Release on @ -> inserts mention pill
    await runTouchLongPress('mention');
    const afterMention = await mobile.client.evalVal(`return { imgs: S.pendingImages.length, pills: document.querySelectorAll('#input .attachment-pill').length };`);
    assert.deepEqual(afterMention, { imgs: 1, pills: 1 }, 'releasing on @ inserts image mention pill');

    // Release on delete -> removes image and its mention pill
    await runTouchLongPress('delete');
    const afterDelete = await mobile.client.evalVal(`return { imgs: S.pendingImages.length, pills: document.querySelectorAll('#input .attachment-pill').length };`);
    assert.deepEqual(afterDelete, { imgs: 0, pills: 0 }, 'releasing on delete removes image and cleans up mention pill');

    // 2.4b) Mobile file attachment card does not clip filename or overlap action buttons
    await mobile.client.evalVal(`
      S.pendingFiles.push({ id: 'att-file-mobile-1', name: 'Kim_OS_宣传片_文案与生成脚本说明.md', size: 12345, mimeType: 'text/markdown' });
      renderAttChips();
      return true;
    `);
    await mobile.client.waitFor(`Boolean(document.querySelector('#attChips .file-thumb'))`, 'mobile renders pending file card', 2000);
    const fileCardGeom = await mobile.client.evalVal(`
      const card = document.querySelector('#attChips .file-thumb');
      const nameEl = card?.querySelector('.file-thumb-name');
      const sizeEl = card?.querySelector('.file-thumb-size');
      const actsEl = card?.querySelector(':scope > .media-thumb-actions');
      const cr = card?.getBoundingClientRect();
      const nr = nameEl?.getBoundingClientRect();
      const sr = sizeEl?.getBoundingClientRect();
      const ar = actsEl?.getBoundingClientRect();
      S.pendingFiles.splice(0, S.pendingFiles.length);
      renderAttChips();
      return {
        hasCard: Boolean(card),
        cardBottom: cr?.bottom || 0,
        nameBottom: nr?.bottom || 0,
        sizeBottom: sr?.bottom || 0,
        actsTop: ar?.top || 0,
        actsBottom: ar?.bottom || 0,
      };
    `);
    assert.equal(fileCardGeom.hasCard, true, 'mobile renders pending file card');
    assert.ok(fileCardGeom.nameBottom <= fileCardGeom.actsTop + 1, 'mobile file name should not be overlapped by action buttons: ' + JSON.stringify(fileCardGeom));
    assert.ok(fileCardGeom.sizeBottom <= fileCardGeom.cardBottom + 1 && fileCardGeom.actsBottom <= fileCardGeom.cardBottom + 1, 'mobile file size and actions should fit inside card: ' + JSON.stringify(fileCardGeom));

    // 2.4c) Rich cut & paste round-trip for spreadsheet/archive/video files + quote dock
    const richFileRoundTrip = await desktop.client.evalVal(`
      return (async () => {
        const inp = document.getElementById('input');
        S.pendingFiles = [
          { id: 'f-xls', name: 'budget.xlsx', size: 8192, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'doc', savedPath: 'C:/tmp/budget.xlsx', url: '/api/attachments/f-xls/budget.xlsx' },
          { id: 'f-zip', name: 'assets.zip', size: 16384, mimeType: 'application/zip', kind: 'archive', savedPath: 'C:/tmp/assets.zip', url: '/api/attachments/f-zip/assets.zip', archiveTotal: 5 },
          { id: 'f-mp4', name: 'demo.mp4', size: 52428800, mimeType: 'video/mp4', kind: 'video', savedPath: 'C:/tmp/demo.mp4', url: '/api/attachments/f-mp4/demo.mp4' },
        ];
        S.pendingQuote = { text: '引用的原始段落', sourceMsgId: 'msg-q1' };
        renderAttChips();
        inp.innerHTML = '';
        inp.appendChild(document.createTextNode('请看 '));
        inp.appendChild(makeAttachmentPill(S.pendingFiles[0], { kind: 'file', state: '待发送' }));
        inp.appendChild(document.createTextNode(' 和 '));
        inp.appendChild(makeAttachmentPill(S.pendingFiles[2], { kind: 'file', state: '待发送' }));
        const range = document.createRange();
        range.selectNodeContents(inp);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        const clip = {};
        handleComposerSelectionCut({
          clipboardData: { setData: (t, v) => { clip[t] = v; } },
          preventDefault: () => {},
        });
        const afterCut = {
          files: S.pendingFiles.length,
          quote: Boolean(S.pendingQuote),
          text: serializeEditorValue(inp),
          hasHtml: Boolean(clip['text/html']),
          recognized: hasInlineComposerImages(clip['text/html'] || ''),
        };
        const pasted = await pasteInlineImagesFromHtml(clip['text/html'] || '');
        const afterPaste = {
          pasted,
          files: S.pendingFiles.map((f) => ({ name: f.name, kind: f.kind, savedPath: f.savedPath })),
          pills: [...inp.querySelectorAll('.attachment-pill.attachment-file')].map((p) => p.dataset.attName),
          quoteText: S.pendingQuote?.text || '',
          text: serializeEditorValue(inp),
        };
        // Cleanup
        applyComposerCutSelection(null, { cutAll: true });
        const afterCutAll = { files: S.pendingFiles.length, quote: Boolean(S.pendingQuote), text: serializeEditorValue(inp) };
        return { afterCut, afterPaste, afterCutAll };
      })();
    `);
    assert.deepEqual(richFileRoundTrip.afterCut, {
      files: 0,
      quote: false,
      text: '',
      hasHtml: true,
      recognized: true,
    }, 'full-selection cut clears all pending files and quote and writes rich HTML');
    assert.equal(richFileRoundTrip.afterPaste.pasted, true, 'rich HTML paste restores files and quote');
    assert.deepEqual(
      richFileRoundTrip.afterPaste.files.map((f) => f.name).sort(),
      ['assets.zip', 'budget.xlsx', 'demo.mp4'],
      'all spreadsheet, archive, and video files restored without re-upload',
    );
    assert.deepEqual(richFileRoundTrip.afterPaste.pills, ['budget.xlsx', 'demo.mp4'], 'inline file pills restored at exact positions while tray-only zip stays in tray');
    assert.equal(richFileRoundTrip.afterPaste.quoteText, '引用的原始段落', 'quote dock restored on paste');
    assert.deepEqual(richFileRoundTrip.afterCutAll, { files: 0, quote: false, text: '' }, 'cutAll cleans up files, quote, and text');

    // 2.5) Balanced offline Noto Sans SC variable font (400..700) loads cleanly on main workbench in real Chromium (zero OTS errors)
    const fontCheck = await desktop.client.evalVal(`
      return (async () => {
        const loaded400 = await document.fonts.load('400 14px "Noto Sans SC"', '你好世界，测试中文');
        const loaded700 = await document.fonts.load('700 14px "Noto Sans SC"', '你好世界，测试中文');
        const uiFont = getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim();
        const monoFont = getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim();
        return {
          ok400: loaded400.some((f) => f.status === 'loaded'),
          ok700: loaded700.some((f) => f.status === 'loaded'),
          count400: loaded400.length,
          count700: loaded700.length,
          uiFont,
          monoFont,
        };
      })();
    `);
    assert.ok(
      fontCheck.ok400 && fontCheck.ok700 && fontCheck.uiFont.includes('Noto Sans SC') && !fontCheck.uiFont.includes('Geist') && !fontCheck.monoFont.includes('JetBrains'),
      `balanced offline Noto Sans SC 400..700 loaded cleanly & system fonts active for English/code: ${JSON.stringify(fontCheck)}`
    );

    // 2.6) Lazy-split Ideas bundle (/apps/dsh-ideas.js) loads seamlessly on demand and opens Ideas popover
    const lazyIdeasOk = await desktop.client.evalVal(`
      return (async () => {
        const wasStub = Boolean(window.AgyIdeas && window.AgyIdeas.__isStub);
        await window.AgyIdeas.openPopover();
        await new Promise((r) => setTimeout(r, 120));
        const pop = document.getElementById('ideasPopover');
        const opened = Boolean(pop && !pop.hidden);
        const nowReal = Boolean(window.AgyIdeas && !window.AgyIdeas.__isStub);
        window.AgyIdeas?.closePopover?.(true);
        return { wasStub, nowReal, opened };
      })();
    `);
    assert.ok(lazyIdeasOk.wasStub && lazyIdeasOk.nowReal && lazyIdeasOk.opened, `lazy /apps/dsh-ideas.js loaded seamlessly on demand: ${JSON.stringify(lazyIdeasOk)}`);

    // 2.7) Mobile 390x844 on-demand lazy bundle loading: global search, right panel & composer menu load transparently on interaction
    const mobileLazyCheck = await mobile.client.evalVal(`
      return (async () => {
        const before = {
          rightPanel: Boolean(window.__agyRightPanelLoaded),
          browserLive: Boolean(window.__agyBrowserLiveLoaded),
          searchQuote: Boolean(window.__agySearchQuoteLoaded),
          settings: typeof window.createSettingsController === 'function',
        };
        await window.openGlobalSearch();
        await new Promise((r) => setTimeout(r, 120));
        const gsOpen = Boolean(window.isGlobalSearchOpen?.());
        window.closeGlobalSearch?.();
        await window.openRightPanel('files');
        await new Promise((r) => setTimeout(r, 120));
        const rpOpen = Boolean(document.getElementById('rightPanel') && !document.getElementById('rightPanel').hidden);
        if (typeof closeRightPanel === 'function') closeRightPanel({ immediate: true });
        return {
          before,
          after: {
            searchQuote: Boolean(window.__agySearchQuoteLoaded),
            rightPanel: Boolean(window.__agyRightPanelLoaded),
            composerMenu: Boolean(window.__agyComposerMenuLoaded),
            gsOpen,
            rpOpen,
          },
        };
      })();
    `);
    assert.deepEqual(
      mobileLazyCheck.before,
      { rightPanel: false, browserLive: false, searchQuote: false, settings: false },
      `mobile keeps unvisited heavy bundles unloaded until opened: ${JSON.stringify(mobileLazyCheck.before)}`,
    );
    assert.deepEqual(
      mobileLazyCheck.after,
      { searchQuote: true, rightPanel: true, composerMenu: true, gsOpen: true, rpOpen: true },
      `mobile lazy bundles load transparently on demand: ${JSON.stringify(mobileLazyCheck.after)}`,
    );

    // 2.8) Mobile 390x844 scroll-jump anchor guard: reading scrolled-up content stays anchored when thinking collapses or stream appends
    const mobileScrollAnchor = await mobile.client.evalVal(`
      return (async () => {
        const sc = document.getElementById('scroll');
        const thr = document.getElementById('thread');
        if (!sc || !thr) return { error: 'missing scroll/thread' };
        const testWrap = document.createElement('div');
        testWrap.id = 'mobileScrollAnchorTest';
        const thinkBox = document.createElement('div');
        thinkBox.className = 'think open';
        thinkBox.style.height = '340px';
        thinkBox.textContent = 'Simulated long thinking block above viewport';
        testWrap.appendChild(thinkBox);
        for (let i = 0; i < 12; i += 1) {
          const block = document.createElement('div');
          block.className = 'a-msg-wrap';
          block.dataset.aiMsgId = 'anchor-msg-' + i;
          block.style.padding = '18px 12px';
          block.style.minHeight = '140px';
          block.textContent = 'Mobile reading paragraph #' + i + ' — '.repeat(14);
          testWrap.appendChild(block);
        }
        thr.appendChild(testWrap);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const anchorNode = testWrap.querySelector('[data-ai-msg-id="anchor-msg-4"]');
        sc.scrollTop = Math.max(0, anchorNode.offsetTop - 90);
        sc._pinBottom = false;
        sc.dispatchEvent(new Event('scroll'));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const overflowAnchor = getComputedStyle(sc).overflowAnchor;
        const topBefore = anchorNode.getBoundingClientRect().top;
        // Collapse tall thinking block above viewport via preserveScrollAnchor (same helper used by finishThoughtPhase / thought-translate / foldTurnProcess)
        window.preserveScrollAnchor(() => {
          thinkBox.classList.remove('open');
          thinkBox.style.height = '32px';
        });
        // Append new streaming content at bottom while user is reading earlier content
        const tailBlock = document.createElement('div');
        tailBlock.className = 'a-msg-wrap';
        tailBlock.style.minHeight = '260px';
        tailBlock.textContent = 'Incoming streaming response below viewport';
        testWrap.appendChild(tailBlock);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const topAfter = anchorNode.getBoundingClientRect().top;
        const pinAfter = sc._pinBottom;
        testWrap.remove();
        return { overflowAnchor, driftPx: Math.abs(topAfter - topBefore), pinAfter };
      })();
    `);
    assert.equal(mobileScrollAnchor.overflowAnchor, 'auto', `mobile .scroll uses overflow-anchor: auto (${JSON.stringify(mobileScrollAnchor)})`);
    assert.ok(mobileScrollAnchor.driftPx <= 3, `mobile reading anchor did not jump when above-viewport think collapsed (drift=${mobileScrollAnchor.driftPx}px)`);
    assert.equal(mobileScrollAnchor.pinAfter, false, 'mobile reader stays unpinned while reading earlier content');

    // 2.9) Mobile 390x844 Lightbox touch swipe left/right + page counter + hidden desktop arrows
    await mobile.client.evalVal(`
      const makeImg = (bg) => {
        const c = document.createElement('canvas');
        c.width = 320; c.height = 240;
        const ctx = c.getContext('2d');
        ctx.fillStyle = bg; ctx.fillRect(0, 0, 320, 240);
        return c.toDataURL('image/png');
      };
      await window.openMediaLightbox([
        { src: makeImg('#3b82f6'), name: 'img-1.png' },
        { src: makeImg('#10b981'), name: 'img-2.png' },
        { src: makeImg('#8b5cf6'), name: 'img-3.png' },
      ], 0);
      return true;
    `);
    await mobile.client.waitFor(`
      (() => {
        const lb = document.getElementById('mediaLightbox');
        const c = document.querySelector('.media-lightbox-media');
        return Boolean(lb && c && c.width >= 300 && document.querySelector('.media-lightbox-counter')?.textContent?.trim() === '1 / 3');
      })()
    `, 'mobile lightbox opened with loaded image and 1 / 3 counter', 6000);
    const lbLayout = await mobile.client.evalVal(`
      const navs = [...document.querySelectorAll('.media-lightbox-nav')];
      const navHidden = navs.length === 2 && navs.every((n) => getComputedStyle(n).display === 'none');
      const frame = document.querySelector('.media-lightbox-frame');
      const r = frame.getBoundingClientRect();
      return { navHidden, cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width, h: r.height };
    `);
    assert.equal(lbLayout.navHidden, true, `mobile lightbox hides desktop < > arrows: ${JSON.stringify(lbLayout)}`);
    assert.ok(lbLayout.h >= 200, `mobile lightbox frame has comfortable swipeable height: ${JSON.stringify(lbLayout)}`);
    const swipeLightbox = async (dx) => {
      const startX = lbLayout.cx + (dx < 0 ? 110 : -110);
      const endX = startX + dx;
      const y = lbLayout.cy;
      await mobile.cdp.call('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: startX, y, id: 11, radiusX: 6, radiusY: 6, force: 1 }],
      }, 8000);
      for (let step = 1; step <= 5; step += 1) {
        const curX = startX + (endX - startX) * (step / 5);
        await mobile.cdp.call('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: curX, y, id: 11, radiusX: 6, radiusY: 6, force: 1 }],
        }, 8000);
        await new Promise((r) => setTimeout(r, 18));
      }
      await mobile.cdp.call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, 8000);
    };
    await swipeLightbox(-200);
    await mobile.client.waitFor(`document.querySelector('.media-lightbox-counter')?.textContent?.trim() === '2 / 3'`, 'mobile lightbox swiped left to 2 / 3', 3000);
    await swipeLightbox(200);
    await mobile.client.waitFor(`document.querySelector('.media-lightbox-counter')?.textContent?.trim() === '1 / 3'`, 'mobile lightbox swiped right back to 1 / 3', 3000);
    await mobile.client.evalVal(`window.closeMediaLightbox?.({ immediate: true }); return true;`);

    // 2.10) Global button focus-ring regression guard (no thick black browser focus outline on focused buttons)
    const focusStyle = await mobile.client.evalVal(`
      const btn = document.getElementById('send') || document.querySelector('button');
      btn.focus();
      const cs = getComputedStyle(btn);
      const out = { outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth };
      btn.blur();
      return out;
    `);
    assert.equal(focusStyle.outlineStyle, 'none', `focused button suppresses thick native outline: ${JSON.stringify(focusStyle)}`);

    // 2.11) Instant 0ms openConfirmDialog (no lazy sidebarDialogs wait) + mobile skips idle embedModals SSE + instant settings open
    const instantUiCheck = await mobile.client.evalVal(`
      return (async () => {
        const confirmIsEager = typeof window.openConfirmDialog === 'function' && !window.openConfirmDialog.__isStub;
        const embedSkippedOnMobile = !window.__agyEmbedModalsLoaded;
        const dlgPromise = window.openConfirmDialog({ title: '秒开确认测试', message: '无需等待懒加载', zone: 'purple' });
        const immediateBackdrop = Boolean(document.querySelector('.confirm-backdrop'));
        document.querySelector('.confirm-backdrop .confirm-cancel')?.click();
        const dlgRes = await dlgPromise;
        // Settings opens immediately with skeleton and finishes mounting real controller
        const openP = window.openSettings('general');
        const settingsInstantVisible = Boolean(document.getElementById('settings') && !document.getElementById('settings').hidden);
        await openP;
        const settingsReady = typeof window.createSettingsController === 'function' && Boolean(document.querySelector('#setNavTabs'));
        window.closeSettings?.();
        return { confirmIsEager, embedSkippedOnMobile, immediateBackdrop, dlgRes, settingsInstantVisible, settingsReady };
      })();
    `);
    assert.deepEqual(
      instantUiCheck,
      {
        confirmIsEager: true,
        embedSkippedOnMobile: true,
        immediateBackdrop: true,
        dlgRes: false,
        settingsInstantVisible: true,
        settingsReady: true,
      },
      `instant confirm dialog, mobile SSE trim & 0ms settings open verified: ${JSON.stringify(instantUiCheck)}`,
    );
    });

    await runSection('mobile & desktop ideas batch operations, search & cross-session sync', async () => {
    // 2.12) Mobile Ideas: header batch ✓ complete, batch delete on any selected row, and editing-time ↑ fill-to-composer
    const seededIdeaIds = [];
    for (const note of ['批量完成A', '批量完成B', '批量删除C', '批量删除D', '编辑回填E', '选中编辑回填F']) {
      const r = await fetchJson(baseUrl, '/api/ideas', { method: 'POST', body: { note } });
      assert.equal(r?.ok, true, `seeded idea "${note}"`);
      seededIdeaIds.push(r.item.id);
    }
    await mobile.client.evalVal(`
      await window.AgyLazy.load('ideas');
      await window.AgyIdeas.refresh(true);
      window.AgyIdeas.openPopover();
      return true;
    `);
    await mobile.client.waitFor(`document.querySelectorAll('#ideasPopover .ideas-row').length >= 6`, 'mobile ideas popover rendered 6 seeded items', 6000);

    // 2.12a) Select 2 items -> header ✓ removed, ↑ visible; context-menu 标记已完成 still batch-completes both
    await mobile.client.evalVal(`
      const ids = ${JSON.stringify([seededIdeaIds[0], seededIdeaIds[1]])};
      for (const id of ids) document.querySelector('#ideasPopover .ideas-row[data-idea-id="' + id + '"] .ideas-check-btn')?.click();
      return true;
    `);
    await mobile.client.waitFor(`
      (() => {
        const doneBtn = document.querySelector('#ideasPopover .ideas-batch-done-btn');
        const sendBtn = document.querySelector('#ideasPopover .ideas-batch-send-btn');
        return !doneBtn && Boolean(sendBtn && !sendBtn.hidden);
      })()
    `, 'header batch ✓ removed while ↑ stays visible when items are selected', 4000);
    await mobile.client.evalVal(`
      const row = document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[0]}"]');
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 30, clientY: rect.top + 12 }));
      return true;
    `);
    await mobile.client.waitFor(`
      [...document.querySelectorAll('.ideas-ctx-menu .ideas-ctx-item')].some((b) => b.textContent.includes('标记已完成（2 条）'))
    `, 'context menu still offers batch mark-done for selected ideas', 4000);
    await mobile.client.evalVal(`
      [...document.querySelectorAll('.ideas-ctx-menu .ideas-ctx-item')].find((b) => b.textContent.includes('标记已完成（2 条）'))?.click();
      return true;
    `);
    await mobile.client.waitFor(`
      !document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[0]}"]')
      && !document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[1]}"]')
    `, 'context-menu mark-done batch-completed both selected ideas', 5000);
    const ideasAfterDone = await fetchJson(baseUrl, '/api/ideas');
    assert.equal(ideasAfterDone.items.find((x) => x.id === seededIdeaIds[0])?.status, 'done', 'idea A marked done on server');
    assert.equal(ideasAfterDone.items.find((x) => x.id === seededIdeaIds[1])?.status, 'done', 'idea B marked done on server');

    // 2.12b) Select 2 items -> context menu on one selected item shows batch labels and deleting one batch-deletes both
    await mobile.client.evalVal(`
      const ids = ${JSON.stringify([seededIdeaIds[2], seededIdeaIds[3]])};
      for (const id of ids) document.querySelector('#ideasPopover .ideas-row[data-idea-id="' + id + '"] .ideas-check-btn')?.click();
      const row = document.querySelector('#ideasPopover .ideas-row[data-idea-id="' + ids[0] + '"]');
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 30, clientY: rect.top + 12 }));
      return true;
    `);
    await mobile.client.waitFor(`
      [...document.querySelectorAll('.ideas-ctx-menu .ideas-ctx-item')].some((b) => b.textContent.includes('删除（2 条）'))
      && [...document.querySelectorAll('.ideas-ctx-menu .ideas-ctx-item')].some((b) => b.textContent.includes('标记已完成（2 条）'))
      && [...document.querySelectorAll('.ideas-ctx-menu .ideas-ctx-item')].some((b) => b.textContent.includes('填入输入框（2 条）'))
    `, 'context menu on selected row shows batch count for delete/complete/fill', 4000);
    await mobile.client.evalVal(`
      const delBtn = [...document.querySelectorAll('.ideas-ctx-menu .ideas-ctx-item')].find((b) => b.textContent.includes('删除（2 条）'));
      delBtn?.click();
      return true;
    `);
    await mobile.client.waitFor(`
      !document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[2]}"]')
      && !document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[3]}"]')
    `, 'deleting one selected row batch-deleted all selected ideas', 5000);
    const ideasAfterDel = await fetchJson(baseUrl, '/api/ideas');
    assert.equal(ideasAfterDel.items.find((x) => x.id === seededIdeaIds[2])?.status, 'deleted', 'idea C batch-deleted on server');
    assert.equal(ideasAfterDel.items.find((x) => x.id === seededIdeaIds[3])?.status, 'deleted', 'idea D batch-deleted on server');

    // 2.12c) Editing an unselected item -> ↑ visible -> edit text -> real-touch ↑ saves and fills fresh text into #input
    // Context menu click intentionally sets a 320ms ghost-click guard on touch menus; wait past it before tapping next row
    await new Promise((r) => setTimeout(r, 360));
    await mobile.client.evalVal(`
      const inp = document.getElementById('input');
      if (inp) inp.value = '';
      document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[4]}"] .ideas-row-main')?.click();
      return true;
    `);
    await mobile.client.waitFor(`
      Boolean(document.querySelector('#ideasPopover .ideas-row.is-editing .ideas-inline-ta'))
      && Boolean(document.querySelector('#ideasPopover .ideas-batch-send-btn') && !document.querySelector('#ideasPopover .ideas-batch-send-btn').hidden)
    `, 'inline editor active and header ↑ visible while editing unselected item', 4000);
    await mobile.client.evalVal(`
      const ta = document.querySelector('#ideasPopover .ideas-row.is-editing .ideas-inline-ta');
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '编辑中实时回填正文E');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return document.activeElement === ta;
    `);
    await mobile.client.tapWithRealTouch('#ideasPopover .ideas-batch-send-btn');
    await mobile.client.waitFor(`
      (document.getElementById('input')?.value || '').includes('编辑中实时回填正文E')
    `, 'real-touch ↑ during editing saved and filled fresh text into composer #input', 5000);

    // 2.12d) Select item F -> tap to edit -> modify text -> real-touch ↑ while focused saves and fills fresh text
    await mobile.client.evalVal(`
      const inp = document.getElementById('input');
      if (inp) inp.value = '';
      if (!window.AgyIdeas.isPopoverOpen()) window.AgyIdeas.openPopover();
      return true;
    `);
    await mobile.client.waitFor(`Boolean(document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[5]}"]'))`, 'idea F visible', 4000);
    await mobile.client.evalVal(`
      document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[5]}"] .ideas-check-btn')?.click();
      document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[5]}"] .ideas-row-main')?.click();
      return true;
    `);
    await mobile.client.waitFor(`Boolean(document.querySelector('#ideasPopover .ideas-row.is-editing .ideas-inline-ta'))`, 'idea F inline editor active', 4000);
    await mobile.client.evalVal(`
      const ta = document.querySelector('#ideasPopover .ideas-row.is-editing .ideas-inline-ta');
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '选中后编辑实时回填F');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    `);
    await mobile.client.tapWithRealTouch('#ideasPopover .ideas-batch-send-btn');
    await mobile.client.waitFor(`
      (document.getElementById('input')?.value || '').includes('选中后编辑实时回填F')
    `, 'real-touch ↑ while editing selected item F filled fresh text into composer #input', 5000);
    await mobile.client.evalVal(`window.AgyIdeas?.closePopover?.(true); return true;`);

    // 2.12e) Inserted green dot syncs across sessions (shown in session B for item filled in session A, absent for never-inserted item)
    const controlIdeaRes = await fetchJson(baseUrl, '/api/ideas', { method: 'POST', body: { note: '从未填入过的新收藏对照项' } });
    const controlIdeaId = controlIdeaRes.item.id;
    const ideaFAfterFill = await fetchJson(baseUrl, '/api/ideas');
    const serverIdeaF = (ideaFAfterFill.items || ideaFAfterFill.data || []).find((x) => x.id === seededIdeaIds[5]);
    assert.ok(serverIdeaF?.insertedSessions?.includes(sessionId), `server persisted idea F insertedSessions with origin session (${JSON.stringify(serverIdeaF?.insertedSessions)})`);

    const secondSessionRes = await fetchJson(baseUrl, '/api/session', {
      method: 'POST',
      body: { cwd: fixture.wsDir, model: 'custom:mockdual:mock-model', modeId: 'auto' },
    });
    const sessionBId = secondSessionRes.session.id;
    assert.ok(sessionBId && sessionBId !== sessionId, 'second session created for cross-session green dot check');
    await desktop.client.evalVal(`await openSession(${JSON.stringify(sessionBId)}, '', false, false, {}); return true;`);
    await desktop.client.waitFor(`S.sid === ${JSON.stringify(sessionBId)} && S.sseConnected`, 'desktop switched to session B', 12000);
    await desktop.client.evalVal(`
      await window.AgyLazy.load('ideas');
      await window.AgyIdeas.refresh(true);
      window.AgyIdeas.openPopover();
      return true;
    `);
    await desktop.client.waitFor(`
      Boolean(document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[5]}"]'))
      && Boolean(document.querySelector('#ideasPopover .ideas-row[data-idea-id="${controlIdeaId}"]'))
    `, 'desktop ideas popover shows inserted idea F and control idea in session B', 8000);
    const crossSessionDot = await desktop.client.evalVal(`
      const fRow = document.querySelector('#ideasPopover .ideas-row[data-idea-id="${seededIdeaIds[5]}"]');
      const ctrlRow = document.querySelector('#ideasPopover .ideas-row[data-idea-id="${controlIdeaId}"]');
      const dot = fRow?.querySelector('.ideas-inserted-dot');
      return {
        fHasRowClass: Boolean(fRow?.classList.contains('is-inserted-cur')),
        fHasDot: Boolean(dot),
        fDotVisible: Boolean(dot && dot.getBoundingClientRect().width > 0),
        ctrlHasRowClass: Boolean(ctrlRow?.classList.contains('is-inserted-cur')),
        ctrlHasDot: Boolean(ctrlRow?.querySelector('.ideas-inserted-dot')),
      };
    `);
    assert.equal(crossSessionDot.fHasRowClass, true, 'idea F keeps inserted highlight class in another session B');
    assert.equal(crossSessionDot.fHasDot, true, 'green dot rendered for idea F in session B even though filled in session A');
    assert.equal(crossSessionDot.fDotVisible, true, 'green dot is visibly rendered (non-zero width) in session B');
    assert.equal(crossSessionDot.ctrlHasRowClass, false, 'never-inserted control idea has no inserted row class');
    assert.equal(crossSessionDot.ctrlHasDot, false, 'never-inserted control idea has no green dot');
    await desktop.client.evalVal(`window.AgyIdeas?.closePopover?.(true); return true;`);
    await fetchJson(baseUrl, `/api/ideas/${controlIdeaId}`, { method: 'DELETE' });
    await desktop.client.evalVal(`await openSession(${JSON.stringify(sessionId)}, '', false, false, {}); return true;`);
    await desktop.client.waitFor(`S.sid === ${JSON.stringify(sessionId)}`, 'desktop switched back to original session A', 12000);

    // 2.12f) Ideas: one-click complete inserted items only + active-view search also finds completed matches
    const insTargetRes = await fetchJson(baseUrl, '/api/ideas', { method: 'POST', body: { note: '一键完成目标已完成收藏唯一词K9' } });
    const insTargetId = insTargetRes.item.id;
    const unfilledCtrlRes = await fetchJson(baseUrl, '/api/ideas', { method: 'POST', body: { note: '一键完成对照未填入K9' } });
    const unfilledCtrlId = unfilledCtrlRes.item.id;
    await fetchJson(baseUrl, `/api/ideas/${insTargetId}`, { method: 'PATCH', body: { markInsertedSession: sessionId } });
    try {
      await desktop.client.evalVal(`
        await window.AgyLazy.load('ideas');
        await window.AgyIdeas.refresh(true);
        window.AgyIdeas.openPopover();
        return true;
      `);
      await desktop.client.waitFor(`
        Boolean(document.querySelector('#ideasPopover .ideas-complete-inserted-btn:not([hidden])'))
        && Boolean(document.querySelector('#ideasPopover .ideas-row[data-idea-id="${unfilledCtrlId}"]'))
      `, 'complete-inserted header button visible with non-zero inserted items', 6000);
      const headBtnInfo = await desktop.client.evalVal(`
        const btn = document.querySelector('#ideasPopover .ideas-complete-inserted-btn');
        const histBtn = document.querySelector('#ideasPopover .ideas-hist-btn');
        const activeSearchBtn = document.querySelector('#ideasPopover .ideas-search-btn');
        const beforeHist = btn && histBtn ? Boolean(btn.compareDocumentPosition(histBtn) & Node.DOCUMENT_POSITION_FOLLOWING) : false;
        const cntEl = btn?.querySelector('.ideas-btn-cnt');
        const cntRadius = cntEl ? getComputedStyle(cntEl).borderRadius : '';
        return { cntText: cntEl?.textContent || '', beforeHist, hasActiveSearch: Boolean(activeSearchBtn), cntRadius };
      `);
      assert.ok(
        Number(headBtnInfo.cntText) >= 1 && headBtnInfo.beforeHist && !headBtnInfo.hasActiveSearch,
        `complete-inserted button shows count pill before history icon and search icon is hidden on main view: ${JSON.stringify(headBtnInfo)}`,
      );

      await desktop.client.evalVal(`document.querySelector('#ideasPopover .ideas-complete-inserted-btn')?.click(); return true;`);
      let insAfter = null;
      for (let i = 0; i < 30; i++) {
        const listRes = await fetchJson(baseUrl, '/api/ideas');
        const items = listRes.items || [];
        const target = items.find((x) => x.id === insTargetId);
        if (target?.status === 'done') { insAfter = items; break; }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(insAfter, 'inserted target idea marked done on server after one-click complete-inserted');
      assert.equal(insAfter.find((x) => x.id === unfilledCtrlId)?.status, 'open', 'never-inserted control idea stays open after complete-inserted');

      await desktop.client.evalVal(`document.querySelector('#ideasPopover .ideas-hist-btn')?.click(); return true;`);
      await desktop.client.waitFor(`
        Boolean(document.querySelector('#ideasPopover .ideas-search-btn'))
        && Boolean(document.querySelector('#ideasPopover .ideas-filter-btn'))
        && !document.querySelector('#ideasPopover .ideas-seg')
        && !document.querySelector('#ideasPopover .ideas-tax-bar')
      `, 'history-view unified single-row search + filter header visible without legacy segmented bar or tag strip', 4000);

      // 打开统一筛选浮窗：验证状态多选、清空筛选与圆形数字徽章
      await desktop.client.evalVal(`document.querySelector('#ideasPopover .ideas-filter-btn')?.click(); return true;`);
      await desktop.client.waitFor(`Boolean(document.querySelector('.ideas-filter-menu'))`, 'unified history filter popover opened', 4000);
      await desktop.client.evalVal(`document.querySelector('.ideas-filter-menu [data-filter-status="done"]')?.click(); return true;`);
      await desktop.client.waitFor(`
        document.querySelector('#ideasPopover .ideas-filter-cnt')?.textContent?.trim() === '1'
        && Boolean(document.querySelector('.ideas-filter-menu .ideas-flt-clear'))
      `, 'selecting done status shows count badge and clear action in filter popover', 4000);
      await desktop.client.evalVal(`document.querySelector('.ideas-filter-menu .ideas-flt-clear')?.click(); return true;`);
      await desktop.client.waitFor(`!document.querySelector('#ideasPopover .ideas-filter-cnt')`, 'clearing filters removes badge count', 4000);

      await desktop.client.evalVal(`
        const barBefore = document.querySelector('#ideasPopover .ideas-search-bar');
        if (!barBefore) document.querySelector('#ideasPopover .ideas-search-btn')?.click();
        return true;
      `);
      await desktop.client.waitFor(`Boolean(document.querySelector('#ideasPopover .ideas-search-input'))`, 'history-view search bar opened', 4000);
      await desktop.client.evalVal(`
        const inp = document.querySelector('#ideasPopover .ideas-search-input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(inp, '一键完成目标已完成收藏唯一词K9');
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      `);
      await desktop.client.waitFor(`
        Boolean([...document.querySelectorAll('#ideasPopover .ideas-row.is-history[data-status="done"] .ideas-row-text')].some((el) => el.textContent.includes('一键完成目标已完成收藏唯一词K9')))
      `, 'history-view search surfaces matching completed idea', 5000);

      await desktop.client.evalVal(`
        document.querySelector('#ideasPopover .ideas-back-btn')?.click();
        return true;
      `);
      await desktop.client.waitFor(`
        !document.querySelector('#ideasPopover .ideas-search-btn')
        && !document.querySelector('#ideasPopover .ideas-search-bar')
        && !document.querySelector('.ideas-filter-menu')
      `, 'returning to main view hides search button, search bar and filter popover', 4000);
      await desktop.client.evalVal(`window.AgyIdeas.closePopover(true); return true;`);
    } finally {
      await fetchJson(baseUrl, `/api/ideas/${insTargetId}`, { method: 'DELETE' });
      await fetchJson(baseUrl, `/api/ideas/${unfilledCtrlId}`, { method: 'DELETE' });
    }
    });

    await runSection('sidebar spinners, plan badges, shortcuts & file picker', async () => {
    // 2.12g) Sidebar pinned cards: spinners mounted at different times rotate in phase + refined card alignment
    const sidebarMockCheck = await desktop.client.evalVal(`
      const store = window.__AGY_DOMAIN_STORES__?.sessionsListStore;
      const origList = store ? store.getState().sessions : [];
      const origApi = window.api;
      const appEl = document.getElementById('app');
      const wasCollapsed = appEl?.classList.contains('collapsed');
      const ws = ${JSON.stringify(fixture.wsDir)};
      const makeMock = (i, late = false) => ({
        id: i === 0 ? String(window.S?.sid || 'spin-mock-0') : 'spin-mock-' + i,
        title: ['截图的OCR和翻译功能超长标题省略测试', 'Check picture rendering quality', '优化回放页面UI布局和渲染', '晚一点才进入进行中的第四个会话'][i],
        cwd: ws,
        pinned: true,
        busy: true,
        emoji: '',
        updatedAt: Date.now(),
        ...(late ? { lateTag: 1 } : {}),
      });
      const listA = [0, 1, 2].map((i) => makeMock(i));
      const listB = [...listA, makeMock(3, true)];
      const periodMs = 800;
      const circDiff = (a, b) => {
        const d = Math.abs((a - b) % periodMs);
        return Math.min(d, periodMs - d);
      };
      const findRings = (list) => list.map((s) => document.querySelector('#pinnedList .pin-card[data-id="' + s.id + '"] .s-spin-ring'));
      const maxSpread = (times) => Math.max(...times.map((a) => Math.max(...times.map((b) => circDiff(a, b)))));
      const readTimes = (rings) => {
        const ok = rings.every((el) => el && el.isConnected && el.getAnimations().length > 0);
        if (!ok) return { ok: false, perf: 0, times: [], states: [] };
        const nowDoc = Number(document.timeline.currentTime || 0);
        return {
          perf: nowDoc,
          times: rings.map((el) => {
            const a = el.getAnimations()[0];
            const delayMs = Number(a?.effect?.getComputedTiming?.().delay || 0);
            return nowDoc - Number(a?.startTime || 0) - delayMs;
          }),
          states: rings.map((el) => el.getAnimations()[0]?.playState || ''),
          ok: true,
        };
      };
      try {
        appEl?.classList.remove('collapsed', 'side-peek');
        if (store) store.setState({ sessions: listA, pinnedCount: listA.length });
        if (typeof origApi === 'function') {
          window.api = (p, opts) => String(p).startsWith('/api/sessions') && !String(p).includes('reorder') ? Promise.resolve({ ok: true, data: listA }) : origApi(p, opts);
        }
        let sample = null;
        for (let attempt = 0; attempt < 5 && !sample; attempt++) {
          window.renderSessions(listA);
          await new Promise((r) => setTimeout(r, 60));
          await new Promise((r) => requestAnimationFrame(r));
          const ringsA = findRings(listA);
          if (!readTimes(ringsA).ok) continue;
          await new Promise((r) => setTimeout(r, 150));
          const listNow = [...listA, makeMock(3, true)];
          if (store) store.setState({ sessions: listNow, pinnedCount: listNow.length });
          if (typeof origApi === 'function') {
            window.api = (p, opts) => String(p).startsWith('/api/sessions') && !String(p).includes('reorder') ? Promise.resolve({ ok: true, data: listNow }) : origApi(p, opts);
          }
          window.renderSessions(listNow);
          await new Promise((r) => setTimeout(r, 60));
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const ringsAll = findRings(listNow);
          const s1 = readTimes(ringsAll);
          await new Promise((r) => requestAnimationFrame(r));
          const s2 = readTimes(ringsAll);
          if (!s1.ok || !s2.ok || s1.times.length !== 4) continue;
          sample = { s1, s2, ringsAll, cards: listNow.map((s) => document.querySelector('#pinnedList .pin-card[data-id="' + s.id + '"]')) };
        }
        if (!sample) return { ok: false, err: 'could not sample stable 4 cross-mounted spinners after retries' };
        const { s1, s2, cards } = sample;
        const maxSpread1 = maxSpread(s1.times);
        const maxSpread2 = maxSpread(s2.times);
        const elapsedMs = s2.perf - s1.perf;
        const advanceDriftMs = circDiff(s1.times[0] + elapsedMs, s2.times[0]);
        const activeStyle = getComputedStyle(cards[0]);
        const idleCard = cards[1];
        const idxBox = idleCard.querySelector('.pin-idx');
        const titleRect = idleCard.querySelector('.s-title').getBoundingClientRect();
        const subRect = idleCard.querySelector('.pin-sub .kicon').getBoundingClientRect();
        const ringRights = cards.map((c) => c.querySelector('.s-spin-ring').getBoundingClientRect().right);
        return {
          ok: true,
          maxSpread1,
          maxSpread2,
          elapsedMs,
          advanceDriftMs,
          allRunning: [...s1.states, ...s2.states].every((st) => st === 'running'),
          activeBoxShadow: activeStyle.boxShadow,
          activeBgColor: activeStyle.backgroundColor,
          activeBorderColor: activeStyle.borderColor,
          activeBorderRadius: parseFloat(activeStyle.borderRadius),
          idxBoxShadow: getComputedStyle(idxBox).boxShadow,
          subTitleAlignDelta: Math.abs(subRect.left - titleRect.left),
          ringRightSpread: Math.max(...ringRights) - Math.min(...ringRights),
        };
      } finally {
        if (typeof origApi === 'function') window.api = origApi;
        if (store) store.setState({ sessions: origList });
        window.renderSessions(origList);
        if (wasCollapsed) appEl?.classList.add('collapsed');
        if (typeof window.refreshSessions === 'function') await window.refreshSessions();
      }
    `);
    assert.equal(sidebarMockCheck.ok, true, `pinned cards & spinners rendered: ${sidebarMockCheck.err || ''}`);
    assert.equal(sidebarMockCheck.allRunning, true, 'all sidebar spinner CSS animations are in running playState');
    assert.ok(sidebarMockCheck.maxSpread1 < 25 && sidebarMockCheck.maxSpread2 < 25, `spinners mounted 150ms+ apart share aligned startTime=0 rotation phase (spread=${sidebarMockCheck.maxSpread1.toFixed(2)}ms, ${sidebarMockCheck.maxSpread2.toFixed(2)}ms)`);
    assert.ok(sidebarMockCheck.elapsedMs > 5 && sidebarMockCheck.advanceDriftMs < 80, `spinners advance in lockstep with document timeline (elapsed=${sidebarMockCheck.elapsedMs.toFixed(1)}ms, drift=${sidebarMockCheck.advanceDriftMs.toFixed(2)}ms)`);
    assert.equal(sidebarMockCheck.activeBoxShadow, 'none', 'active pinned card uses flat gray base without drop shadow');
    assert.match(sidebarMockCheck.activeBgColor, /^rgba\(\s*15,\s*23,\s*42,/, `active pinned card background is neutral gray instead of blue tint (got ${sidebarMockCheck.activeBgColor})`);
    assert.ok(sidebarMockCheck.activeBorderRadius >= 10, `active pinned card has refined 10px radius (got ${sidebarMockCheck.activeBorderRadius})`);
    assert.equal(sidebarMockCheck.idxBoxShadow, 'none', 'pinned index chip has no heavy pill drop shadow');
    assert.ok(sidebarMockCheck.subTitleAlignDelta <= 1.5, `pin-sub left edge aligns with title left edge (delta=${sidebarMockCheck.subTitleAlignDelta.toFixed(2)}px)`);
    assert.ok(sidebarMockCheck.ringRightSpread <= 1.5, `all sidebar spinner rings align on a single right column (spread=${sidebarMockCheck.ringRightSpread.toFixed(2)}px)`);

    // 2.12h) Plan badge chip cycles added plan badges without opening external Google pages, and survives refresh repaint
    const planBadgeCycle = await desktop.client.evalVal(`
      const origG = S.serverSettings.googleAccounts;
      const origCP = S.serverSettings.customProviders;
      const origQuota = S.quotaData;
      const origOpen = window.open;
      const openedUrls = [];
      try {
        window.open = (...a) => { openedUrls.push(a[0]); return null; };
        S.serverSettings.googleAccounts = [
          { id: 'ga-test-1', email: 'one@example.com', name: 'One', plan: 'AI Ultra 5x' },
          { id: 'ga-test-2', email: 'two@example.com', name: 'Two', plan: 'Google AI Pro' },
        ];
        S.serverSettings.customProviders = [
          { id: 'cp-kimi-test', name: 'Kimi Code', baseUrl: 'https://api.kimi.com/coding', models: [] },
          { id: 'cp-mm-test', name: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', models: [] },
        ];
        S.quotaData = {
          ...(origQuota || {}),
          providers: [
            { id: 'cp-kimi-test', name: 'Kimi Code', vendor: 'kimi', quota: { connected: true, membership: { level: 'Pro' } } },
            { id: 'cp-mm-test', name: 'MiniMax', vendor: 'minimax', quota: { connected: true, planName: 'Starter Plan' } },
          ],
        };
        window.paintAccount();
        const first = document.getElementById('acctPlan').textContent.trim();
        const seen = [];
        for (let i = 0; i < 5; i++) {
          document.getElementById('acctPlanBtn').click();
          seen.push(document.getElementById('acctPlan').textContent.trim());
        }
        const lastAfterClicks = document.getElementById('acctPlan').textContent.trim();
        window.paintAccount();
        const afterRepaint = document.getElementById('acctPlan').textContent.trim();
        const itemsCount = window.getPlanBadgeCycleItems().length;
        return { openedCount: openedUrls.length, first, seen, lastAfterClicks, afterRepaint, itemsCount };
      } finally {
        window.open = origOpen;
        S.serverSettings.googleAccounts = origG;
        S.serverSettings.customProviders = origCP;
        S.quotaData = origQuota;
        window.paintAccount();
      }
    `);
    assert.equal(planBadgeCycle.openedCount, 0, 'clicking plan badge never calls window.open to external Google page');
    assert.ok(planBadgeCycle.itemsCount >= 4, `plan badge cycle covers Google accounts and added plan providers (${planBadgeCycle.itemsCount} items)`);
    assert.equal(new Set(planBadgeCycle.seen).size, planBadgeCycle.itemsCount, `each click advances to a distinct plan badge (visited ${new Set(planBadgeCycle.seen).size}/${planBadgeCycle.itemsCount}: ${JSON.stringify(planBadgeCycle.seen)})`);
    assert.equal(planBadgeCycle.afterRepaint, planBadgeCycle.lastAfterClicks, 'paintAccount refresh keeps user-selected badge instead of resetting to default');

    // 2.12i) Shortcut recording Shift+V never leaks V into prompt body textarea (incl. IME async beforeinput commit)
    await desktop.client.evalVal(`await window.openSettings('shortcuts'); return true;`);
    await desktop.client.waitFor(`!document.getElementById('settings')?.hidden && Boolean(document.querySelector('#setBody .pm-add-btn'))`, 'settings shortcuts tab rendered with prompt add button', 12000);
    await desktop.client.evalVal(`document.querySelector('#setBody .pm-add-btn')?.click(); return true;`);
    await desktop.client.waitFor(`Boolean(document.querySelector('#setBody .pm-inline-editor .pm-body-input'))`, 'prompt inline editor opened', 6000);
    await desktop.client.evalVal(`
      const ta = document.querySelector('#setBody .pm-inline-editor .pm-body-input');
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      document.querySelector('#setBody .pm-inline-editor .pm-hk-btn')?.click();
      return true;
    `);
    await desktop.client.waitFor(`
      document.querySelector('#setBody .pm-inline-editor .pm-hk-btn')?.textContent.includes('请按下组合键')
      && document.activeElement !== document.querySelector('#setBody .pm-inline-editor .pm-body-input')
    `, 'recording mode active and textarea blurred so IME text cannot land in it', 5000);

    const recKeys = async (type, key, code, windowsVirtualKeyCode) => {
      const ev = { type, key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode };
      if (key === 'V') { ev.modifiers = 8; ev.text = type === 'keyDown' ? 'V' : undefined; }
      await desktop.cdp.call('Input.dispatchKeyEvent', ev, 5000);
    };
    await desktop.cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, modifiers: 8 }, 5000);
    await recKeys('keyDown', 'V', 'KeyV', 86);
    await recKeys('keyUp', 'V', 'KeyV', 86);
    await desktop.cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, modifiers: 0 }, 5000);
    await new Promise((r) => setTimeout(r, 150));

    const recResult = await desktop.client.evalVal(`
      const ta = document.querySelector('#setBody .pm-inline-editor .pm-body-input');
      const hkText = document.querySelector('#setBody .pm-inline-editor .pm-hk-btn')?.textContent?.trim() || '';
      const beforeIme = ta ? ta.value : null;
      const inpEv = new InputEvent('beforeinput', { inputType: 'insertText', data: 'V', bubbles: true, cancelable: true });
      const dispatched = ta ? ta.dispatchEvent(inpEv) : true;
      return { hkText, beforeIme, imePrevented: !dispatched, afterIme: ta ? ta.value : null, focusedIsTa: document.activeElement === ta };
    `);
    assert.ok(recResult.hkText.includes('Shift') && recResult.hkText.includes('V'), `Shift+V recorded as combo chip (got "${recResult.hkText}")`);
    assert.equal(recResult.beforeIme, '', `pressing Shift+V while recording leaves prompt body textarea empty (got "${recResult.beforeIme}")`);
    assert.equal(recResult.imePrevented, true, 'beforeinput text insertion event is canceled right after recording ends');
    assert.equal(recResult.afterIme, '', 'IME async commit does not append V into prompt body textarea');
    assert.equal(recResult.focusedIsTa, false, 'recording completion does not immediately refocus body textarea');
    await desktop.client.evalVal(`window.closeSettings?.(); return true;`);
    await desktop.client.waitFor(`document.getElementById('settings')?.hidden`, 'settings closed after shortcut recorder check', 5000);

    // 2.12i-b) Right-clicking a prompt inside composer context submenu opens .pm-quick-editor without ReferenceError
    const promptCtxRes = await desktop.client.evalVal(`
      return (async () => {
        const prevItems = Array.isArray(window.pmItems) ? window.pmItems.map((it) => ({ ...it })) : null;
        if (!Array.isArray(window.pmItems)) window.pmItems = [];
        if (!window.pmItems.length) window.pmItems.push({ hk: 'Shift+J', body: '回归测试快捷提示词正文' });
        const expectedBody = String(window.pmItems[0].body || '');
        const pageErrors = [];
        const onErr = (ev) => pageErrors.push(String(ev?.error?.message || ev?.message || ev));
        window.addEventListener('error', onErr);
        try {
          await window.__agyOpenComposerContextMenu?.(240, 420);
          await new Promise((r) => setTimeout(r, 120));
          const topMenuLabels = [...document.querySelectorAll('.composer-ctx-menu [role="menuitem"] .page-ctx-lbl')].map((n) => (n.textContent || '').trim());
          const insertBtn = [...document.querySelectorAll('.composer-ctx-menu [role="menuitem"]')].find((b) => (b.textContent || '').includes('插入提示词'));
          if (!insertBtn) return { ok: false, stage: 'no-insert-btn', topMenuLabels, pageErrors };
          insertBtn.click();
          await new Promise((r) => setTimeout(r, 140));
          const promptBtn = [...document.querySelectorAll('.page-ctx-sub [role="menuitem"]')].find((b) => !b.classList.contains('pm-ctx-add-btn') && !b.disabled);
          if (!promptBtn) return { ok: false, stage: 'no-prompt-btn', topMenuLabels, pageErrors };
          const r = promptBtn.getBoundingClientRect();
          promptBtn.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true, button: 2,
            clientX: Math.round(r.left + 20), clientY: Math.round(r.top + 10),
          }));
          await new Promise((r2) => setTimeout(r2, 160));
          const editor = document.querySelector('.pm-quick-editor');
          const ta = editor?.querySelector('.pm-qe-body');
          const out = {
            ok: Boolean(editor && !editor.hidden && ta && ta.value === expectedBody),
            topMenuLabels,
            editorHidden: editor ? editor.hidden : null,
            taValue: ta ? ta.value : null,
            expectedBody,
            pageErrors,
          };
          const cancelBtn = [...(editor?.querySelectorAll('.pm-qe-btn') || [])].find((b) => (b.textContent || '').trim() === '取消');
          cancelBtn?.click();
          await new Promise((r2) => setTimeout(r2, 180));
          window.closeComposerContextMenu?.();
          return out;
        } finally {
          window.removeEventListener('error', onErr);
          if (prevItems) {
            window.pmItems.length = 0;
            window.pmItems.push(...prevItems);
          }
        }
      })();
    `);
    assert.deepEqual(promptCtxRes.pageErrors, [], `right-clicking prompt submenu triggers zero JS errors (got ${JSON.stringify(promptCtxRes.pageErrors)})`);
    assert.deepEqual(promptCtxRes.topMenuLabels, ['插入提示词', '切换发送模式', '收藏夹', '调整透明度', 'Gemini 吉祥物'], `composer context menu removes copy/cut/paste/clear and places 收藏夹 dead center (got ${JSON.stringify(promptCtxRes.topMenuLabels)})`);
    assert.equal(promptCtxRes.ok, true, `right-clicking prompt item in composer submenu opens .pm-quick-editor with prompt body (${JSON.stringify(promptCtxRes)})`);

    // 2.12j) File picker large directory progressive render & compositor-friendly scroll styling
    const fpDir = path.join(fixture.wsDir, 'fp-perf-260');
    fs.mkdirSync(path.join(fpDir, 'sub_folder_a'), { recursive: true });
    fs.mkdirSync(path.join(fpDir, 'sub_folder_b'), { recursive: true });
    for (let i = 0; i < 260; i++) {
      fs.writeFileSync(path.join(fpDir, `file_${String(i).padStart(3, '0')}.txt`), `line ${i}\n`, 'utf8');
    }
    const fpOpenRes = await desktop.client.evalVal(`
      const prevLastDir = localStorage.getItem('agy.filePicker.lastDir.v1');
      window.__fpPrevLastDir = prevLastDir;
      localStorage.setItem('agy.filePicker.lastDir.v1', ${JSON.stringify(fpDir)});
      await window.AgyLazy.load('filePicker');
      window.openFilePickerModal();
      return true;
    `);
    assert.equal(fpOpenRes, true, 'file picker modal opened via real entry');
    await desktop.client.waitFor(`
      Boolean(document.querySelector('#filePickerModal .fp-viewport'))
      && document.querySelectorAll('#filePickerModal .fp-tile').length > 100
    `, 'file picker rendered initial batch of tiles', 10000);
    const fpInitialCount = await desktop.client.evalVal(`
      return {
        tiles: document.querySelectorAll('#filePickerModal .fp-tile').length,
        crumbBlur: getComputedStyle(document.querySelector('#filePickerModal .fp-crumbs')).backdropFilter || getComputedStyle(document.querySelector('#filePickerModal .fp-crumbs')).webkitBackdropFilter || 'none',
        folderFilter: getComputedStyle(document.querySelector('#filePickerModal .fp-folder-svg')).filter,
        tileContentVis: getComputedStyle(document.querySelector('#filePickerModal .fp-tile')).contentVisibility,
      };
    `);
    assert.ok(fpInitialCount.tiles >= 120 && fpInitialCount.tiles <= 140, `large folder renders bounded first batch instead of all 260 at once (got ${fpInitialCount.tiles})`);
    assert.equal(fpInitialCount.crumbBlur, 'none', 'floating pill over scroll viewport has no backdrop blur filter');
    assert.equal(fpInitialCount.folderFilter, 'none', 'folder SVG icon has no expensive drop-shadow filter');
    assert.equal(fpInitialCount.tileContentVis, 'auto', 'offscreen tiles use content-visibility auto');

    let maxTiles = fpInitialCount.tiles;
    for (let i = 0; i < 12; i++) {
      const n = await desktop.client.evalVal(`
        const vp = document.querySelector('#filePickerModal .fp-viewport');
        vp.scrollTop = vp.scrollHeight;
        await new Promise((r) => setTimeout(r, 90));
        return document.querySelectorAll('#filePickerModal .fp-tile').length;
      `);
      maxTiles = Math.max(maxTiles, n);
      if (maxTiles >= 262) break;
    }
    assert.equal(maxTiles, 262, `progressive sentinel renders all 260 files plus 2 folders once scrolled through (reached ${maxTiles})`);
    await desktop.client.evalVal(`
      window.closeFilePickerModal?.();
      const prev = window.__fpPrevLastDir;
      if (prev == null) localStorage.removeItem('agy.filePicker.lastDir.v1'); else localStorage.setItem('agy.filePicker.lastDir.v1', prev);
      delete window.__fpPrevLastDir;
      return true;
    `);
    await desktop.client.waitFor(`!document.querySelector('#filePickerModal') || document.getElementById('filePickerModal').hidden`, 'file picker modal closed cleanly', 5000);
    });

    await runSection('screenshot star, compaction folding & sidebar auto-hide', async () => {
    // 2.12k) Screenshot prompt uses single star button -> opens ideas quick capture with image; compact banner stays outside folds; pin button top-right
    const ideasCountBeforeShot = ((await fetchJson(baseUrl, '/api/ideas'))?.items || []).length;
    await desktop.client.evalVal(`
      window.AgyScreenshot.handleServerEvent({
        t: 'screenshot_captured', action: 'prompt', captureId: 'test_shot_star_1',
        url: '/favicon.svg', width: 706, height: 304, copied: true,
      });
      return true;
    `);
    await desktop.client.waitFor(`Boolean(document.querySelector('.shot-prompt-card .shot-prompt-star-btn'))`, 'screenshot prompt star button rendered', 5000);
    const shotBtnInfo = await desktop.client.evalVal(`
      const card = document.querySelector('.shot-prompt-card');
      const starBtn = card.querySelector('.shot-prompt-star-btn');
      const oldBtns = card.querySelectorAll('.shot-prompt-acts .sval-sm').length;
      const svg = starBtn.querySelector('svg');
      const starColor = getComputedStyle(starBtn.querySelector('.shot-prompt-star-ico')).color;
      starBtn.click();
      return { oldBtns, hasStarSvg: Boolean(svg), starColor, aria: starBtn.getAttribute('aria-label') };
    `);
    assert.equal(shotBtnInfo.oldBtns, 0, 'screenshot prompt no longer renders the two text buttons');
    assert.equal(shotBtnInfo.hasStarSvg, true, 'screenshot prompt star button contains the favorites star SVG');
    assert.equal(shotBtnInfo.starColor, 'rgb(250, 204, 21)', `screenshot star icon uses favorites yellow (got ${shotBtnInfo.starColor})`);
    assert.equal(shotBtnInfo.aria, '放入收藏夹并写备注', 'star button keeps the collect-and-annotate action label');
    await desktop.client.waitFor(`Boolean(document.querySelector('.ideas-capture-card')) && !document.querySelector('.shot-prompt-card')`, 'clicking star dismisses prompt and opens ideas quick capture note editor', 8000);
    const quickCapImgCount = await desktop.client.evalVal(`return document.querySelectorAll('.ideas-capture-card .ideas-img-thumb, .ideas-capture-card img').length;`);
    assert.ok(quickCapImgCount >= 1, `quick capture opened with the captured screenshot attached (imgs=${quickCapImgCount})`);
    await desktop.client.evalVal(`document.querySelector('.ideas-capture-card .ideas-cap-close')?.click(); return true;`);
    await desktop.client.waitFor(`!document.querySelector('.ideas-capture-card')`, 'quick capture closed without saving', 5000);
    const ideasCountAfterShot = ((await fetchJson(baseUrl, '/api/ideas'))?.items || []).length;
    assert.equal(ideasCountAfterShot, ideasCountBeforeShot, 'closing quick capture did not create an unsaved idea');

    const compactAndPinCheck = await desktop.client.evalVal(`
      return (async () => {
        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;left:-9999px;top:0;width:640px;z-index:-1;';
        document.body.appendChild(host);
        const mkTool = (id, cat) => { const d = document.createElement('div'); d.className = 'tool-line'; d.dataset.tid = id; if (cat) d.dataset.toolCat = cat; d.textContent = 'tool ' + id; return d; };
        const u = document.createElement('div'); u.className = 'u-turn'; u.dataset.msgId = 'cmp-u1'; u.dataset.ts = '1000';
        host.append(u, mkTool('t1', 'read'), mkTool('t2', 'edit'));
        const prevReplayHost = window.S._replayHost;
        const prevReplaying = window.S._replaying;
        window.S._replayHost = host;
        window.S._replaying = true;
        try {
          window.onEvent({ t: 'ctx_compacted', compactionId: 'cmp_test_ui_1', before: 120000, after: 24000, method: 'kernel', summary: '', ts: 1500 }, true);
          await new Promise((r) => setTimeout(r, 150));
          const notify = document.createElement('div'); notify.className = 'notify-card'; notify.textContent = '阶段进度';
          host.append(mkTool('t3', 'execute'), mkTool('t4', 'search'), notify);
          const ai = document.createElement('div'); ai.className = 'a-msg-wrap';
          const msg = document.createElement('div'); msg.className = 'msg-ai'; msg.textContent = '本轮最终回复正文';
          ai.appendChild(msg); host.appendChild(ai);
          window.applyFoldingAtDone(5000, { ts: 5000 });
          await new Promise((r) => setTimeout(r, 80));
          const banner = host.querySelector('.turn-notice.compact');
          const folds = [...host.querySelectorAll(':scope > details.turn-fold')];
          const foldTids = folds.map((f) => [...f.querySelectorAll('.tool-line')].map((n) => n.dataset.tid));
          const foldLabels = folds.map((f) => f.querySelector(':scope > summary .tg-parts')?.textContent || '');
          const foldBadges = folds.map((f) => f.querySelector(':scope > summary .tg-notify-lbl')?.textContent || '');
          const cs = getComputedStyle(banner);
          const icoDisplay = getComputedStyle(banner.querySelector('.tn-ico')).display;
          const bannerBetweenFolds = Boolean(
            folds.length === 2
            && (folds[0].compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING)
            && (banner.compareDocumentPosition(folds[1]) & Node.DOCUMENT_POSITION_FOLLOWING)
          );
          return {
            bannerDirectChild: banner?.parentElement === host,
            bannerInFoldCount: host.querySelectorAll('.tl-grp-body .compact-banner, .tl-grp-body .turn-notice.compact').length,
            foldsCount: folds.length,
            foldTids,
            foldLabels,
            foldBadges,
            notifyStillTopLevel: notify.parentElement === host,
            bannerBetweenFolds,
            hasCompactBannerClass: banner?.classList.contains('compact-banner'),
            borderTopWidth: cs.borderTopWidth,
            bgColor: cs.backgroundColor,
            icoDisplay,
          };
        } finally {
          window.S._replayHost = prevReplayHost;
          window.S._replaying = prevReplaying;
          host.remove();
        }
      })();
    `);
    assert.equal(compactAndPinCheck.bannerDirectChild, true, 'compaction notice stays a direct top-level child of the thread host');
    assert.equal(compactAndPinCheck.bannerInFoldCount, 0, 'compaction notice is never placed inside a 工作过程 fold body');
    assert.equal(compactAndPinCheck.foldsCount, 2, `work-process folds split around compaction boundary into 2 groups (got ${compactAndPinCheck.foldsCount})`);
    assert.deepEqual(compactAndPinCheck.foldTids, [['t1', 't2'], ['t3', 't4']], 'pre-compaction and post-compaction tools fold into their own separate groups');
    assert.deepEqual(compactAndPinCheck.foldLabels, ['读取 1 · 修改 1', '搜索 1 · 运行 1'], `work-process folds render concrete category breakdown (${JSON.stringify(compactAndPinCheck.foldLabels)})`);
    assert.deepEqual(compactAndPinCheck.foldBadges, ['', '阶段汇报 1'], `work-process fold shows blue-badged phase report count only on segment with notify-card (${JSON.stringify(compactAndPinCheck.foldBadges)})`);
    assert.equal(compactAndPinCheck.notifyStillTopLevel, true, 'notify-card stays top-level outside fold body so bottom summary card stays intact');
    assert.equal(compactAndPinCheck.bannerBetweenFolds, true, 'compaction banner sits between the two work-process folds in timeline order');
    assert.equal(compactAndPinCheck.hasCompactBannerClass, true, 'compaction notice carries compact-banner marker class');
    assert.equal(compactAndPinCheck.borderTopWidth, '1px', 'compaction banner has visible standalone border');
    assert.notEqual(compactAndPinCheck.bgColor, 'rgba(0, 0, 0, 0)', 'compaction banner has non-transparent surface background');
    assert.notEqual(compactAndPinCheck.icoDisplay, 'none', 'compaction banner shows its archive icon');

    const pinPosCheck = await desktop.client.evalVal(`
      return (() => {
        const pop = document.createElement('div');
        pop.className = 'usage-popover';
        pop.style.cssText = 'position:fixed;left:40px;top:40px;width:340px;height:240px;background:#fff;z-index:9999;';
        document.body.appendChild(pop);
        window.AgyResizable.attach(pop, { key: 'testPinBtnPos_' + Date.now(), mode: 'bar-popover', minW: 200, minH: 150, draggable: true, contextMenu: false });
        try {
          pop.classList.add('is-agy-detached');
          const pin = pop.querySelector(':scope > .agy-pop-pin-btn');
          if (!pin) return { missingPin: true };
          pin.classList.add('is-pinned');
          const pr = pop.getBoundingClientRect();
          const r = pin.getBoundingClientRect();
          const cs = getComputedStyle(pin);
          const svg = pin.querySelector('svg');
          return {
            display: cs.display,
            w: r.width, h: r.height,
            rightGap: pr.right - r.right,
            topGap: r.top - pr.top,
            padTop: parseFloat(getComputedStyle(pop).paddingTop),
            leftFromCenterRatio: (r.left - pr.left) / Math.max(1, pr.width),
            svgW: svg?.getBoundingClientRect().width || 0,
            pinnedBg: getComputedStyle(pin).backgroundColor,
          };
        } finally {
          pop.remove();
        }
      })();
    `);
    assert.notEqual(pinPosCheck.missingPin, true, 'usage popover has pin button as direct child');
    assert.ok(['flex', 'inline-flex'].includes(pinPosCheck.display), `pin button visible on detached popover (display=${pinPosCheck.display})`);
    assert.ok(pinPosCheck.w >= 23 && pinPosCheck.h >= 23, `pin button hit target enlarged to ~24px (got ${pinPosCheck.w}x${pinPosCheck.h})`);
    assert.ok(pinPosCheck.svgW >= 14, `pin icon glyph enlarged to ~15px (got ${pinPosCheck.svgW})`);
    assert.ok(pinPosCheck.rightGap >= 6 && pinPosCheck.rightGap <= 14, `pin button sits at right edge with ~10px inset (got ${pinPosCheck.rightGap})`);
    assert.ok(pinPosCheck.topGap >= 4 && pinPosCheck.topGap <= 8, `pin button sits near top edge (~6px inset, got ${pinPosCheck.topGap})`);
    assert.ok(pinPosCheck.padTop <= 18, `detached popover keeps original top padding without shifting content down (paddingTop=${pinPosCheck.padTop})`);
    assert.ok(pinPosCheck.leftFromCenterRatio > 0.7, `pin button sits in top-right corner, not near center (ratio=${pinPosCheck.leftFromCenterRatio.toFixed(2)})`);
    assert.doesNotMatch(pinPosCheck.pinnedBg, /rgba?\(\s*23\s*,\s*131\s*,\s*255/, 'pinned pin button uses neutral gray background instead of blue');

    // 2.12k-b) Right-panel browser auto-closes after close_page/non-browser work even while turn is busy,
    // and clicking X dismisses the panel immediately & suppresses reopening for the rest of the turn (even across hidden resume events)
    const brLifecycleCheck = await desktop.client.evalVal(`
      return (async () => {
        await window.AgyLazy.load('rightPanel');
        await window.AgyLazy.load('browserLive');
        window.closeRightPanel?.({ immediate: true });
        window.S.rpTabs = [];
        window.S.rpActiveId = null;
        window.S.rightTab = 'launcher';
        window.S.browserOps = [];
        window.S.browserActiveInTurn = false;
        window.S.browserAutoOpenSuppressedInTurn = false;
        window.S.browserPanelAutoOpened = false;
        window.S.browserAutoOpenedTab = false;
        const origBusy = window.S.busy;
        const origLiveStream = window.S.serverSettings?.browser?.liveStream;
        if (window.S.serverSettings) {
          window.S.serverSettings.browser = { ...(window.S.serverSettings.browser || {}), panelEnabled: true, liveStream: false };
        }
        try {
          // Case 1: Turn is still busy, AI opens page then closes page -> browser panel auto-closes even before turn done
          window.S.busy = true;
          window.trackBrowserToolEvent({ id: 'br_auto_1', title: 'chrome-devtools_new_page', kind: 'other', status: 'running', rawInput: { url: 'https://example.com' } }, false);
          await new Promise((r) => setTimeout(r, 80));
          const opened1 = !document.getElementById('rightPanel')?.hidden && window.S.rightTab === 'browser';
          window.trackBrowserToolEvent({ id: 'br_auto_1', title: 'chrome-devtools_new_page', kind: 'other', status: 'completed', rawInput: { url: 'https://example.com' } }, false);
          window.trackBrowserToolEvent({ id: 'br_auto_2', title: 'chrome-devtools_close_page', kind: 'other', status: 'running', rawInput: { pageId: 1 } }, false);
          window.trackBrowserToolEvent({ id: 'br_auto_2', title: 'chrome-devtools_close_page', kind: 'other', status: 'completed', rawInput: { pageId: 1 } }, false);
          await new Promise((r) => setTimeout(r, 1150));
          const closedAfterClosePage = Boolean(document.getElementById('rightPanel')?.hidden);

          // Case 2: Next turn opens browser, user clicks X -> panel closes immediately and stays closed across hidden resume + more browser calls
          window.S.browserAutoOpenSuppressedInTurn = false;
          window.trackBrowserToolEvent({ id: 'br_x_1', title: 'chrome-devtools_new_page', kind: 'other', status: 'running', rawInput: { url: 'https://example.org' } }, false);
          await new Promise((r) => setTimeout(r, 80));
          const opened2 = !document.getElementById('rightPanel')?.hidden && window.S.rightTab === 'browser';
          const closeX = document.querySelector('#rpTabList .rp-tab-pill[data-rp="browser"] .rp-tab-x');
          closeX?.click();
          await new Promise((r) => setTimeout(r, 260));
          const closedAfterClickX = Boolean(document.getElementById('rightPanel')?.hidden);
          const suppressedAfterX = Boolean(window.S.browserAutoOpenSuppressedInTurn);
          // Hidden auto-resume user event must NOT clear user's X dismissal
          window.onEvent({ t: 'user', msgId: 'hid-res-1', hidden: true, isAutoResume: true, text: '[继续之前的 1 个提问]', ts: Date.now() }, false);
          const suppressedAfterHiddenUser = Boolean(window.S.browserAutoOpenSuppressedInTurn);
          // Subsequent browser tool call in the same turn must NOT pop the right panel back open
          window.trackBrowserToolEvent({ id: 'br_x_2', title: 'chrome-devtools_click', kind: 'other', status: 'running', rawInput: { uid: 'btn1' } }, false);
          await new Promise((r) => setTimeout(r, 120));
          const stayedClosedAfterMoreBrowser = Boolean(document.getElementById('rightPanel')?.hidden);
          // Clean up any hidden sys turn node appended
          document.querySelector('.u-turn[data-msg-id="hid-res-1"]')?.remove();
          return {
            opened1,
            closedAfterClosePage,
            opened2,
            closedAfterClickX,
            suppressedAfterX,
            suppressedAfterHiddenUser,
            stayedClosedAfterMoreBrowser,
          };
        } finally {
          window.S.busy = origBusy;
          window.S.browserOps = [];
          window.S.browserActiveInTurn = false;
          window.S.browserAutoOpenSuppressedInTurn = false;
          window.S.browserPanelAutoOpened = false;
          window.S.browserAutoOpenedTab = false;
          if (window.S.serverSettings?.browser) window.S.serverSettings.browser.liveStream = origLiveStream;
          window.closeRightPanel?.({ immediate: true });
        }
      })();
    `);
    assert.equal(brLifecycleCheck.opened1, true, 'browser tool auto-opens right panel');
    assert.equal(brLifecycleCheck.closedAfterClosePage, true, 'browser panel auto-closes after close_page even while turn is still busy');
    assert.equal(brLifecycleCheck.opened2, true, 'new browser turn re-opens right panel');
    assert.equal(brLifecycleCheck.closedAfterClickX, true, 'clicking X on auto-opened browser tab closes the right panel immediately');
    assert.equal(brLifecycleCheck.suppressedAfterX, true, 'clicking X marks browser auto-open suppressed for current turn');
    assert.equal(brLifecycleCheck.suppressedAfterHiddenUser, true, 'hidden auto-resume user event does not clear X suppression');
    assert.equal(brLifecycleCheck.stayedClosedAfterMoreBrowser, true, 'subsequent browser tool calls in the same turn never reopen panel after X click');

    // 2.12l) Left sidebar temp pin never mutates persisted auto-hide & keeps pin button visible; thread bottom inset tracks composer stage
    const sideTempPinCheck = await desktop.client.evalVal(`
      return (async () => {
        const app = document.getElementById('app');
        const side = document.getElementById('side');
        const btn = document.getElementById('sidePinBtn');
        const origAutoHide = window.UI.sidebarAutoHide;
        const origCollapsed = app.classList.contains('collapsed');
        const origSaveUI = window.saveUI;
        const origApi = window.api;
        let saveUICalls = 0;
        let prefWrites = 0;
        window.saveUI = (...args) => { saveUICalls += 1; return typeof origSaveUI === 'function' ? origSaveUI(...args) : undefined; };
        if (typeof origApi === 'function') {
          window.api = (p, opts) => {
            if (/settings|prefs|ui/.test(String(p)) && opts && opts.method && opts.method !== 'GET') prefWrites += 1;
            return origApi(p, opts);
          };
        }
        try {
          window.UI.sidebarAutoHide = true;
          window.applySidebarAutoHide();
          app.classList.add('collapsed');
          window.toggleSidebar();
          await new Promise((r) => setTimeout(r, 60));
          const peekOpened = app.classList.contains('side-peek');
          btn.click();
          await new Promise((r) => setTimeout(r, 30));
          const duringPin = {
            tempPinned: window.sideTempPinned,
            autoHideSetting: window.UI.sidebarAutoHide,
            autohideAttr: app.dataset.sidebarAutohide,
            stillCollapsed: app.classList.contains('collapsed'),
            stillPeek: app.classList.contains('side-peek'),
            btnVisible: getComputedStyle(btn).display !== 'none',
            btnPinnedCls: btn.classList.contains('is-pinned'),
            saveUICalls,
            prefWrites,
          };
          side.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false, relatedTarget: document.body, clientX: 900, clientY: 300 }));
          document.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true, clientX: 900, clientY: 300 }));
          await new Promise((r) => setTimeout(r, 240));
          const staysOpenAfterLeave = app.classList.contains('side-peek');
          btn.click();
          await new Promise((r) => setTimeout(r, 240));
          const afterUnpin = {
            tempPinned: window.sideTempPinned,
            autoHideSetting: window.UI.sidebarAutoHide,
            peekClosed: !app.classList.contains('side-peek'),
            btnStillInDom: Boolean(document.getElementById('sidePinBtn')),
          };
          return { peekOpened, duringPin, staysOpenAfterLeave, afterUnpin };
        } finally {
          window.saveUI = origSaveUI;
          if (typeof origApi === 'function') window.api = origApi;
          window.setSidebarTempPin?.(false, { closeOnUnpin: false });
          window.UI.sidebarAutoHide = origAutoHide;
          window.applySidebarAutoHide();
          if (origCollapsed && window.UI.sidebarAutoHide !== false) app.classList.add('collapsed');
        }
      })();
    `);
    assert.equal(sideTempPinCheck.peekOpened, true, 'hover-edge sidebar peek opened before pinning');
    const dp = sideTempPinCheck.duringPin;
    assert.equal(dp.tempPinned, true, 'clicking side pin button activates temporary pin state');
    assert.equal(dp.autoHideSetting, true, 'temporary pin does NOT flip UI.sidebarAutoHide to false');
    assert.equal(dp.autohideAttr, '1', 'temporary pin keeps data-sidebar-autohide=1 so pin button never hides itself');
    assert.equal(dp.stillCollapsed, true, 'temporarily pinned sidebar stays a floating peek overlay rather than permanent fixed sidebar');
    assert.equal(dp.stillPeek, true, 'sidebar peek remains open while temporarily pinned');
    assert.equal(dp.btnVisible, true, 'pin button stays visible during temporary pin so user can unpin');
    assert.equal(dp.btnPinnedCls, true, 'pin button shows is-pinned state during temporary pin');
    assert.equal(dp.saveUICalls, 0, 'temporary pin never triggers saveUI persistence');
    assert.equal(dp.prefWrites, 0, 'temporary pin never writes preferences to server');
    assert.equal(sideTempPinCheck.staysOpenAfterLeave, true, 'temporarily pinned sidebar stays open after mouseleave');
    assert.equal(sideTempPinCheck.afterUnpin.tempPinned, false, 'second click clears temporary pin state');
    assert.equal(sideTempPinCheck.afterUnpin.autoHideSetting, true, 'unpin keeps auto-hide setting enabled');
    assert.equal(sideTempPinCheck.afterUnpin.peekClosed, true, 'unpin closes the floating peek overlay');
    assert.equal(sideTempPinCheck.afterUnpin.btnStillInDom, true, 'side pin button still present after unpin');

    const stageInsetCheck = await desktop.client.evalVal(`
      return (async () => {
        const chatCol = document.getElementById('chatCol');
        const sc = document.getElementById('scroll');
        const thr = document.getElementById('thread');
        const stage = document.getElementById('composerStage');
        const wasEmpty = chatCol.classList.contains('is-empty');
        const origPaddingInline = thr.style.paddingBottom;
        const origFloating = document.documentElement.dataset.floatingComposer;
        const dummyWrap = document.createElement('div');
        const filler = document.createElement('div');
        filler.style.height = '1800px';
        filler.textContent = 'stage inset test filler';
        const tail = document.createElement('div');
        tail.className = 'a-msg-wrap';
        tail.style.minHeight = '48px';
        tail.textContent = 'last visible line before composer';
        dummyWrap.append(filler, tail);
        const growBlock = document.createElement('div');
        growBlock.style.height = '260px';
        growBlock.textContent = 'simulated tall stage child';
        thr.appendChild(dummyWrap);
        window.showThread(true);
        document.documentElement.dataset.floatingComposer = '1';
        sc._pinBottom = true;
        window.scrollBottom(true);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const lastRect0 = tail.getBoundingClientRect();
        const stageTop0 = stage.getBoundingClientRect().top;
        const gap0 = stageTop0 - lastRect0.bottom;
        try {
          stage.appendChild(growBlock);
          await new Promise((r) => setTimeout(r, 90));
          await new Promise((r) => requestAnimationFrame(r));
          const gapAfterGrow = stage.getBoundingClientRect().top - tail.getBoundingClientRect().bottom;
          const distAfterGrow = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
          sc._pinBottom = true;
          const growBlock2 = document.createElement('div');
          growBlock2.style.height = '180px';
          const extraTail = document.createElement('div');
          extraTail.className = 'a-msg-wrap';
          extraTail.style.minHeight = '140px';
          extraTail.textContent = 'new streaming output line';
          stage.appendChild(growBlock2);
          thr.appendChild(extraTail);
          window.scrollBottom();
          const gapSyncAfterAppend = stage.getBoundingClientRect().top - extraTail.getBoundingClientRect().bottom;
          growBlock2.remove();
          extraTail.remove();
          document.documentElement.dataset.floatingComposer = '0';
          window.syncComposerStageInset();
          const inlineClearedNonFloating = thr.style.paddingBottom === '';
          return {
            gap0,
            gapAfterGrow,
            distAfterGrow,
            gapSyncAfterAppend,
            inlineClearedNonFloating,
            composerStageIsAbsolute: getComputedStyle(stage).position === 'absolute',
          };
        } finally {
          growBlock.remove();
          dummyWrap.remove();
          document.documentElement.dataset.floatingComposer = origFloating || '1';
          window.showThread(!wasEmpty);
          if (wasEmpty) thr.style.paddingBottom = origPaddingInline;
          window.syncComposerStageInset();
        }
      })();
    `);
    assert.ok(stageInsetCheck.gap0 >= 12, `before stage growth last message sits above composer stage (gap=${stageInsetCheck.gap0.toFixed(1)}px)`);
    assert.ok(stageInsetCheck.gapAfterGrow >= 12, `after stage grows by 260px ResizeObserver keeps last message above stage without being covered (gap=${stageInsetCheck.gapAfterGrow.toFixed(1)}px)`);
    assert.ok(stageInsetCheck.distAfterGrow <= 3, `bottom-pinned scroll stays pinned to true bottom after stage grows (dist=${stageInsetCheck.distAfterGrow.toFixed(1)}px)`);
    assert.ok(stageInsetCheck.gapSyncAfterAppend >= 12, `synchronous scrollBottom() during streaming updates padding before scrolling so new output never slides under composer (gap=${stageInsetCheck.gapSyncAfterAppend.toFixed(1)}px)`);
    assert.equal(stageInsetCheck.inlineClearedNonFloating, true, 'non-floating composer mode clears inline bottom padding override');
    });

    await runSection('mobile UI polish, overlay history, dark-mode focus & keyboard upward menus', async () => {
    // 2.13) Mobile global tap-highlight transparent + no blue ctx-ring open base + custom SelectPicker in Settings (zero native <select>)
    const mobileUiPolish = await mobile.client.evalVal(`
      return (async () => {
        const tapBtn = document.getElementById('send') || document.querySelector('button');
        const tapColor = getComputedStyle(tapBtn).webkitTapHighlightColor || getComputedStyle(tapBtn).getPropertyValue('-webkit-tap-highlight-color');
        const ctxBtn = document.getElementById('ctxRingBtn');
        let ctxOpenBg = '';
        if (ctxBtn) {
          ctxBtn.classList.add('open');
          ctxOpenBg = getComputedStyle(ctxBtn).backgroundColor;
          ctxBtn.classList.remove('open');
        }
        await window.openSettings('general');
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const nativeSelectCount = document.querySelectorAll('#settings select').length;
        const langBtn = document.querySelector('#settings [data-search-id="row:界面语言"] button');
        langBtn?.click();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const menu = document.querySelector('body > .menu');
        const menuZ = menu ? Number(getComputedStyle(menu).zIndex || 0) : 0;
        const optEn = menu ? [...menu.querySelectorAll('.mi')].find((b) => b.textContent.trim() === 'English') : null;
        optEn?.click();
        await new Promise((r) => setTimeout(r, 200));
        const afterLabel = document.querySelector('#settings [data-search-id="row:界面语言"] .sval-lbl')?.textContent?.trim() || '';
        // 还原默认简体中文，避免影响后续测试断言
        window.AgyI18n?.setLang?.('zh-CN', { notify: false });
        window.closeSettings?.();
        return { tapColor, ctxOpenBg, nativeSelectCount, hasPickerBtn: Boolean(langBtn), menuZ, hasOptEn: Boolean(optEn), afterLabel };
      })();
    `);
    assert.equal(mobileUiPolish.tapColor, 'rgba(0, 0, 0, 0)', `mobile global tap-highlight is transparent: ${JSON.stringify(mobileUiPolish)}`);
    assert.ok(!mobileUiPolish.ctxOpenBg.includes('23, 131, 255'), `ctx-ring open state uses neutral surface hover instead of blue tint: ${JSON.stringify(mobileUiPolish)}`);
    assert.equal(mobileUiPolish.nativeSelectCount, 0, `Settings renders zero native <select> elements: ${JSON.stringify(mobileUiPolish)}`);
    assert.equal(mobileUiPolish.hasPickerBtn, true, 'language setting uses unified PickerButton');
    assert.ok(mobileUiPolish.menuZ >= 640, `Picker menu z-index sits above modals (got ${mobileUiPolish.menuZ})`);
    assert.equal(mobileUiPolish.hasOptEn, true, 'Picker menu renders English option');
    assert.equal(mobileUiPolish.afterLabel, 'English', `selecting English updates Picker label: ${JSON.stringify(mobileUiPolish)}`);

    // 2.14) Overlay history + theme switching + mobile in-page screenshot
    // Context popover integrates with AgyOverlayHistory so mobile back closes it cleanly
    const ctxHistoryCheck = await mobile.client.evalVal(`
      await window.openCtxPopover?.();
      const pushed = Boolean(window.AgyOverlayHistory?.has?.('ctxPopover'));
      window.closeCtxPopover?.();
      const removed = !window.AgyOverlayHistory?.has?.('ctxPopover');
      return { pushed, removed };
    `);
    assert.deepEqual(ctxHistoryCheck, { pushed: true, removed: true }, 'ctxPopover registers & cleans up AgyOverlayHistory');

    // Settings -> General theme switching works cleanly across devices with zero ReferenceError
    await mobile.client.evalVal(`window.openSettings?.('general'); return true;`);
    await mobile.client.waitFor(`
      Boolean(document.querySelector('#setBody .appearance-seg-row:first-child .seg button'))
    `, 'Settings General tab renders appearance theme switch', 5000);
    const themeSwitchCheck = await mobile.client.evalVal(`
      const errList = [];
      const onErr = (e) => errList.push(String(e.message || e.error || 'err'));
      window.addEventListener('error', onErr);
      const darkBtn = [...document.querySelectorAll('#setBody .appearance-seg-row:first-child .seg button')].find((b) => b.textContent.includes('黑'));
      const lightBtn = [...document.querySelectorAll('#setBody .appearance-seg-row:first-child .seg button')].find((b) => b.textContent.includes('白'));
      darkBtn?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterDark = {
        theme: document.documentElement.dataset.theme,
        colorScheme: document.documentElement.style.colorScheme,
        metaCs: document.querySelector('meta[name="color-scheme"]')?.content || '',
        switchingCleared: !document.documentElement.classList.contains('is-theme-switching'),
        stored: JSON.parse(localStorage.getItem('agy.ui.v1') || '{}').theme || '',
      };
      // Trigger cross-tab storage event to verify UI_KEY/DEF_KEY no longer throws ReferenceError
      window.dispatchEvent(new StorageEvent('storage', { key: 'agy.ui.v1', newValue: localStorage.getItem('agy.ui.v1') }));
      lightBtn?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      window.removeEventListener('error', onErr);
      return {
        afterDark,
        backToLight: document.documentElement.dataset.theme,
        errList,
      };
    `);
    assert.deepEqual(themeSwitchCheck.errList, [], `theme switch & storage sync produced zero errors: ${JSON.stringify(themeSwitchCheck)}`);
    assert.equal(themeSwitchCheck.afterDark.theme, 'dark', 'mobile theme switch applies dark');
    assert.equal(themeSwitchCheck.afterDark.colorScheme, 'dark', 'mobile theme switch syncs colorScheme');
    assert.equal(themeSwitchCheck.afterDark.metaCs, 'dark', 'mobile theme switch syncs meta color-scheme');
    assert.equal(themeSwitchCheck.afterDark.switchingCleared, true, 'atomic theme-switching class clears after frame');
    assert.equal(themeSwitchCheck.afterDark.stored, 'dark', 'mobile theme switch persists to localStorage');
    assert.equal(themeSwitchCheck.backToLight, 'light', 'mobile theme switch returns cleanly to light');
    await mobile.client.evalVal(`window.closeSettings?.(); return true;`);
    // Wait for mobile's lightBtn preference sync to settle on server & desktop before desktop switches theme
    {
      const settleDeadline = Date.now() + 5000;
      while (Date.now() < settleDeadline) {
        const res = await fetchJson(baseUrl, '/api/client-prefs').catch(() => null);
        if (res?.prefs?.uiPrefs?.data?.theme === 'light') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await desktop.client.waitFor(`document.documentElement.dataset.theme === 'light'`, 'desktop settled back to light theme', 5000);
    }

    // 2.14b) Desktop dark-mode focused composer keeps dark surface background (guards against white-flash regression)
    const darkComposerCheck = await desktop.client.evalVal(`
      const origTheme = window.UI?.theme || document.documentElement.dataset.theme || 'light';
      const inp = document.getElementById('input');
      const comp = document.querySelector('.composer');
      try {
        if (window.UI) window.UI.theme = 'dark';
        window.saveUI?.({ userAction: true, immediate: true, changedKeys: ['theme'] });
        window.applyTheme?.();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        inp?.focus();
        await new Promise((r) => requestAnimationFrame(r));
        const bg = comp ? getComputedStyle(comp).backgroundColor : '';
        const m = bg.match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/);
        const rgb = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
        return { theme: document.documentElement.dataset.theme, bg, rgb, focused: document.activeElement === inp };
      } finally {
        inp?.blur?.();
        if (window.UI) window.UI.theme = origTheme;
        window.saveUI?.({ userAction: true, immediate: true, changedKeys: ['theme'] });
        window.applyTheme?.();
      }
    `);
    assert.equal(darkComposerCheck.theme, 'dark', 'desktop applied dark theme for focused composer check');
    assert.ok(
      Array.isArray(darkComposerCheck.rgb) && darkComposerCheck.rgb.every((ch) => ch < 50),
      `dark-mode focused composer keeps dark charcoal surface instead of flashing white: ${JSON.stringify(darkComposerCheck)}`,
    );

    // 2.15) Mobile soft-keyboard context menus (composer + blank area) extend upward above keyboard
    const mobileKbMenus = await mobile.client.evalVal(`
      return (async () => {
        const origDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
        const mockVv = {
          width: 390,
          height: 420,
          offsetLeft: 0,
          offsetTop: 24,
          scale: 1,
          addEventListener() {},
          removeEventListener() {},
        };
        const kbTop = mockVv.offsetTop + mockVv.height; // 444
        const inp = document.getElementById('input');
        try {
          Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => mockVv });
          inp?.focus?.();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const kbDetected = Boolean(window.AgyUI?.isSoftKeyboardOpen?.());

          // 1) Composer long-press menu at y=380 (above keyboard at 444)
          await window.__agyOpenComposerContextMenu?.(180, 380, { mobileMode: true });
          await new Promise((r) => setTimeout(r, 80));
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const compMenu = document.querySelector('.composer-ctx-menu');
          const compRect = compMenu ? compMenu.getBoundingClientRect() : null;
          const compTopStyle = compMenu ? parseFloat(compMenu.style.top || 'NaN') : NaN;
          const compHeight = compMenu ? compMenu.offsetHeight : 0;
          const compRes = {
            exists: Boolean(compMenu),
            visible: compMenu ? getComputedStyle(compMenu).visibility === 'visible' : false,
            top: compTopStyle,
            bottom: compTopStyle + compHeight,
            height: compHeight,
            rectBottom: compRect ? compRect.bottom : NaN,
            origin: compMenu?.style?.transformOrigin || '',
          };
          window.closeComposerContextMenu?.();

          // 2) Blank-area long-press menu at y=300 (real touchstart hold 400ms)
          const blankTarget = document.getElementById('chatCol') || document.getElementById('scroll') || document.body;
          const touchObj = new Touch({
            identifier: 91,
            target: blankTarget,
            clientX: 180,
            clientY: 300,
            pageX: 180,
            pageY: 300,
          });
          blankTarget.dispatchEvent(new TouchEvent('touchstart', {
            bubbles: true,
            cancelable: true,
            touches: [touchObj],
            targetTouches: [touchObj],
            changedTouches: [touchObj],
          }));
          await new Promise((r) => setTimeout(r, 470));
          const pageMenu = document.querySelector('.page-ctx-menu.is-mobile-drill');
          const pageTopStyle = pageMenu ? parseFloat(pageMenu.style.top || 'NaN') : NaN;
          const pageHeight = pageMenu ? pageMenu.offsetHeight : 0;
          const pageRes = {
            exists: Boolean(pageMenu),
            top: pageTopStyle,
            bottom: pageTopStyle + pageHeight,
            height: pageHeight,
            origin: pageMenu?.style?.transformOrigin || '',
          };
          // Drill into shorter submenu ("新建文档") and verify it stays strictly upward from y=300
          const subTrigger = pageMenu ? [...pageMenu.querySelectorAll('.page-ctx-item.has-sub')][0] : null;
          let drillRes = null;
          if (subTrigger) {
            subTrigger.click();
            await new Promise((r) => requestAnimationFrame(r));
            const dt = parseFloat(pageMenu.style.top || 'NaN');
            const dh = pageMenu.offsetHeight;
            drillRes = { top: dt, bottom: dt + dh, height: dh, origin: pageMenu.style.transformOrigin || '' };
          }
          document.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [touchObj] }));
          window.__agyClosePageContextMenu?.(true);

          return { kbTop, minTop: mockVv.offsetTop + 8, kbDetected, compRes, pageRes, drillRes };
        } finally {
          window.closeComposerContextMenu?.();
          window.__agyClosePageContextMenu?.(true);
          inp?.blur?.();
          if (origDesc) Object.defineProperty(window, 'visualViewport', origDesc);
          else delete window.visualViewport;
        }
      })();
    `);
    assert.equal(mobileKbMenus.kbDetected, true, `soft keyboard state detected on mobile: ${JSON.stringify(mobileKbMenus)}`);
    assert.equal(mobileKbMenus.compRes.exists, true, 'composer mobile context menu opens');
    assert.equal(mobileKbMenus.compRes.visible, true, 'composer mobile context menu becomes visible after layout');
    assert.ok(mobileKbMenus.compRes.top >= mobileKbMenus.minTop, `composer menu top (${mobileKbMenus.compRes.top}) stays within visualViewport (>= ${mobileKbMenus.minTop})`);
    assert.ok(mobileKbMenus.compRes.top === mobileKbMenus.minTop || Math.abs(mobileKbMenus.compRes.bottom - 380) <= 1, `composer menu extends upward from touch y=380 or reaches visualViewport top (${JSON.stringify(mobileKbMenus.compRes)})`);
    assert.ok(mobileKbMenus.compRes.bottom <= mobileKbMenus.kbTop - 8, `composer menu stays strictly above keyboard (${mobileKbMenus.compRes.bottom} <= ${mobileKbMenus.kbTop - 8})`);
    assert.ok(mobileKbMenus.compRes.origin.includes('bottom'), `composer menu transformOrigin anchors upward: ${mobileKbMenus.compRes.origin}`);
    assert.equal(mobileKbMenus.pageRes.exists, true, 'blank-area mobile long-press menu opens');
    assert.ok(mobileKbMenus.pageRes.top >= mobileKbMenus.minTop, `blank-area menu top (${mobileKbMenus.pageRes.top}) stays within visualViewport (>= ${mobileKbMenus.minTop})`);
    assert.ok(mobileKbMenus.pageRes.top === mobileKbMenus.minTop || Math.abs(mobileKbMenus.pageRes.bottom - 300) <= 1, `blank-area menu extends upward from touch y=300 or reaches visualViewport top (${JSON.stringify(mobileKbMenus.pageRes)})`);
    assert.ok(mobileKbMenus.pageRes.bottom <= mobileKbMenus.kbTop - 8, `blank-area menu stays strictly above keyboard (${mobileKbMenus.pageRes.bottom} <= ${mobileKbMenus.kbTop - 8})`);
    assert.ok(mobileKbMenus.pageRes.origin.includes('bottom'), `blank-area menu transformOrigin anchors upward: ${mobileKbMenus.pageRes.origin}`);
    if (mobileKbMenus.drillRes) {
      assert.ok(mobileKbMenus.drillRes.bottom <= 301, `blank-area drill submenu extends strictly upward from y=300 (bottom=${mobileKbMenus.drillRes.bottom})`);
      assert.ok(mobileKbMenus.drillRes.bottom <= mobileKbMenus.kbTop - 8, `blank-area drill submenu stays above keyboard (${mobileKbMenus.drillRes.bottom} <= ${mobileKbMenus.kbTop - 8})`);
    }
    });

    if (!anySectionFailed) {
      console.log(`[smoke] dual-device touch E2E checks passed (isolated contexts, headless zero-window, dual-ACP kimi route + SSE cross-device ask + quota popover + mobile cold-start lazy bundles + scroll-jump anchor + lightbox swipe + focus ring + long-press image menu + dark-mode focus + balanced Noto Sans SC) in ${Date.now() - t0}ms`);
    }
  } finally {
    try { desktopCdp?.close?.(); } catch { /* ignore */ }
    try { mobileCdp?.close?.(); } catch { /* ignore */ }
    if (browserCdp) {
      try { await browserCdp.call('Browser.close', {}, 2000); } catch { /* ignore */ }
      try { browserCdp.close?.(); } catch { /* ignore */ }
    }
    await stopChild(browserChild);
    await stopChild(serverChild);
    for (const dir of [fixture.root, profileDir]) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 }); } catch { /* ignore */ }
    }
  }
}
