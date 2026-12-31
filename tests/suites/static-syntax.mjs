import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { APP_DOMAIN_KEYS } from '../../lib/contracts.mjs';
import { ROOT_DIR, collectStaticCheckTargets, readSourceGroup } from './helpers.mjs';

const execFileAsync = promisify(execFile);

async function runParallelSyntaxChecks(files, concurrency = 8) {
  const queue = [...files];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) {
      const fp = queue.shift();
      try {
        await execFileAsync(process.execPath, ['--check', fp], { windowsHide: true });
      } catch (err) {
        throw new Error(`Syntax check failed for ${fp}: ${String(err.stderr || err.message || err).trim()}`);
      }
    }
  });
  await Promise.all(workers);
}

export async function runSyntaxChecks() {
  const files = collectStaticCheckTargets();
  await runParallelSyntaxChecks(files);
  const htmlPath = path.join(ROOT_DIR, 'public', 'dsh.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scriptPaths = [...html.matchAll(/<script\s+src="(\/[^"?]+)(?:\?[^"]*)?"/gi)].map((m) => m[1]);
  const lazyScriptPaths = [...html.matchAll(/<meta\s+name="agy-lazy-script"[^>]*data-lazy-src="(\/[^"?]+)(?:\?[^"]*)?"/gi)].map((m) => m[1]);
  assert.ok(scriptPaths.length >= 4, 'dsh.html lists frontend scripts');
  assert.ok(scriptPaths.includes('/bundles/dsh-app.js'), 'unified React main app bundle loads eagerly');
  assert.ok(scriptPaths.indexOf('/bundles/agy-react-runtime.js') < scriptPaths.indexOf('/bundles/dsh-app.js'), 'React runtime loads before unified main app bundle');
  const allDesktopScripts = [...scriptPaths, ...lazyScriptPaths];
  const combined = allDesktopScripts
    .map((rel) => fs.readFileSync(path.join(ROOT_DIR, 'public', rel.replace(/^\/+/, '')), 'utf8'))
    .join('\n;\n');
  new vm.Script(combined, { filename: 'dsh-combined-bundle.js' });

  const stylePaths = [...html.matchAll(/<link\s+rel="stylesheet"\s+href="(\/styles\/[^"?]+)(?:\?[^"]*)?"/gi)].map((m) => m[1]);
  assert.ok(stylePaths.length >= 6, 'dsh.html lists modular /styles/*.css modules');
  for (const rel of stylePaths) {
    const cssFull = path.join(ROOT_DIR, 'public', rel.replace(/^\/+/, ''));
    assert.ok(fs.existsSync(cssFull), `stylesheet exists: ${rel}`);
    const stripped = fs.readFileSync(cssFull, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const opens = (stripped.match(/\{/g) || []).length;
    const closes = (stripped.match(/\}/g) || []).length;
    assert.equal(opens, closes, `CSS braces balanced in ${rel}`);
  }

  // Composer bar 2D drag-reorder behavioral VM test
  const subagentsSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'features', 'composer-bar-menu.js'), 'utf8');
  {
    const extractFn = (src, name) => {
      const start = src.indexOf(`function ${name}(`);
      assert.ok(start >= 0, `${name} defined in dsh-subagents.js`);
      let depth = 0;
      let started = false;
      for (let i = start; i < src.length; i += 1) {
        const ch = src[i];
        if (ch === '{') { depth += 1; started = true; } else if (ch === '}') depth -= 1;
        if (started && depth === 0) return src.slice(start, i + 1);
      }
      throw new Error(`${name} brace extraction failed`);
    };
    const barDragCtx = vm.createContext({});
    vm.runInContext(
      `${extractFn(subagentsSrc, 'findNearestBarDropTarget')}\n${extractFn(subagentsSrc, 'buildComposerBarDropOrder')}`,
      barDragCtx,
    );
    const entries = [
      { key: 'ttft', cx: 50, cy: 100 },
      { key: 'tps', cx: 180, cy: 100 },
      { key: 'quota', cx: 300, cy: 100 },
    ];
    assert.equal(
      barDragCtx.findNearestBarDropTarget('ttft', { x: 125, y: 100 }, entries),
      'tps',
      'nearest drop target uses 2D center distance and excludes dragKey',
    );
    assert.equal(
      barDragCtx.findNearestBarDropTarget('tps', { x: 180, y: 100 }, entries),
      'quota',
      'nearest drop target excludes dragged block even at its exact center',
    );
    assert.equal(
      barDragCtx.findNearestBarDropTarget('quota', { x: 165, y: 40 }, entries),
      'tps',
      '2D vertical offset nearest target picks tps by Euclidean distance',
    );
    assert.equal(barDragCtx.findNearestBarDropTarget('tps', { x: NaN, y: 0 }, entries), '', 'NaN drop center rejected');
    assert.equal(barDragCtx.findNearestBarDropTarget('tps', { x: 10, y: 10 }, []), '', 'empty candidate list returns empty key');
    assert.deepEqual(Array.from(barDragCtx.buildComposerBarDropOrder(['a', 'b', 'c', 'd'], 'd', 'b', true)), ['a', 'd', 'b', 'c']);
    assert.deepEqual(Array.from(barDragCtx.buildComposerBarDropOrder(['a', 'b', 'c', 'd'], 'd', 'b', false)), ['a', 'b', 'd', 'c']);
    assert.deepEqual(Array.from(barDragCtx.buildComposerBarDropOrder(['a', 'b', 'c', 'd'], 'b', 'b', true)), ['a', 'b', 'c', 'd']);
    assert.deepEqual(Array.from(barDragCtx.buildComposerBarDropOrder(['a', 'b', 'c'], 'x', 'b', true)), ['a', 'b', 'c']);
  }
  // Operational launcher contract (run.ps1 loads .env and verifies Kim OS process before clearing stale PID)
  const runPs1 = fs.readFileSync(path.join(ROOT_DIR, 'run.ps1'), 'utf8');
  assert.ok(runPs1.includes("Join-Path $dir '.env'"), 'launcher loads project .env configuration');
  assert.ok(runPs1.includes('killing stale pid=') && runPs1.includes('server\\.mjs'), 'launcher verifies Kim OS node process before clearing stale port owner');

  // Anti-drift check 1: slim EN_DICT populated and switches zh-CN <-> en cleanly
  const i18nSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'engine', 'i18n.js'), 'utf8');
  {
    const i18nVmSrc = i18nSrc.replace(/window\.AgyI18n\s*=/, 'window.__EN_DICT__ = EN_DICT; window.AgyI18n =');
    const fakeDoc = {
      readyState: 'complete',
      documentElement: { lang: '', dir: '', setAttribute: () => {} },
      querySelectorAll: () => [],
      addEventListener: () => {},
    };
    const fakeWin = {
      localStorage: { getItem: () => null, setItem: () => {} },
      document: fakeDoc,
      navigator: { language: 'zh-CN' },
      CustomEvent: class {},
      dispatchEvent: () => {},
    };
    vm.runInContext(
      i18nVmSrc,
      vm.createContext({
        window: fakeWin,
        document: fakeDoc,
        localStorage: fakeWin.localStorage,
        navigator: fakeWin.navigator,
        CustomEvent: fakeWin.CustomEvent,
        console,
      }),
      { filename: 'dsh-i18n-parity.js' },
    );
    const enKeys = Object.keys(fakeWin.__EN_DICT__ || {});
    assert.ok(enKeys.length >= 100, `en i18n dictionary populated (${enKeys.length} keys)`);
  }

  // Anti-drift check 2: settings-search targetIds exist in settings tabs / office settings block
  {
    const searchSrc = fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'islands', 'settings', 'search.jsx'), 'utf8');
    const settingsTargetsPool = readSourceGroup('web/src/islands/settings', ['index.jsx', 'primitives.jsx', 'tab-general-account.jsx', 'tab-providers.jsx', 'tab-extensions.jsx', 'tab-lan-kvm.jsx'])
      + '\n' + fs.readFileSync(path.join(ROOT_DIR, 'web', 'src', 'islands', 'office.jsx'), 'utf8');
    const missingAnchors = [];
    for (const m of searchSrc.matchAll(/targetId:\s*['"]([^'"]+)['"]/g)) {
      const tid = m[1];
      const titleFallback = tid.replace(/^(?:row|sec):/, '');
      if (!settingsTargetsPool.includes(tid) && !settingsTargetsPool.includes(`'${titleFallback}'`) && !settingsTargetsPool.includes(`"${titleFallback}"`)) {
        missingAnchors.push(tid);
      }
    }
    assert.deepEqual(missingAnchors, [], `settings-search targetIds missing in settings tabs: ${missingAnchors.join(', ')}`);
  }

  // Anti-drift check 3: shared React layer dedup & no stale legacy settings fallback paths
  {
    const sharedDir = path.join(ROOT_DIR, 'web', 'src', 'shared');
    assert.ok(fs.existsSync(path.join(sharedDir, 'icons.jsx')), 'shared icons.jsx exists');
    assert.ok(fs.existsSync(path.join(sharedDir, 'hosts.js')), 'shared hosts.js exists');
    assert.ok(fs.existsSync(path.join(sharedDir, 'stores.js')), 'shared domain stores.js exists');
    assert.ok(fs.existsSync(path.join(ROOT_DIR, 'web', 'src', 'app', 'bridge-core.js')), 'unified bridge-core.js exists');
    assert.ok(fs.existsSync(path.join(ROOT_DIR, 'web', 'src', 'app', 'global-bridge.js')), 'unified global-bridge.js exists');
    const mainBundleSize = fs.statSync(path.join(ROOT_DIR, 'public', 'bundles', 'dsh-app.js')).size;
    assert.ok(mainBundleSize < 900 * 1024, `unified main bundle stays lean under 900 KB (got ${(mainBundleSize / 1024).toFixed(1)} KB)`);

    // Behavioral check on shared reactive domain store & legacy proxy bridge
    const storesSrc = fs.readFileSync(path.join(sharedDir, 'stores.js'), 'utf8')
      .replace(/^import\s+.*$/gm, '')
      .replace(/\bexport\s+(?=const|function)/g, '');
    const storeCtx = vm.createContext({
      window: {},
      useSyncExternalStore: (_sub, snap) => snap(),
    });
    vm.runInContext(`${storesSrc}\nglobalThis.__storesTest = { createDomainStore, bindLegacyObjectToStore, sessionStore, sessionsListStore, setSessionsList, getSessionsList };`, storeCtx);
    {
      const { createDomainStore, bindLegacyObjectToStore, setSessionsList, getSessionsList } = storeCtx.__storesTest;
      const st = createDomainStore({ sid: null, busy: false });
      const legacy = { sid: 's1', busy: false, other: 123 };
      let calls = 0;
      const unsub = st.subscribe(() => { calls += 1; });
      bindLegacyObjectToStore(legacy, st, ['sid', 'busy']);
      assert.equal(legacy.sid, 's1', 'bindLegacyObjectToStore preserves initial field values');
      assert.equal(st.getState().sid, 's1', 'bindLegacyObjectToStore seeds domain store');
      calls = 0;
      legacy.busy = true;
      assert.equal(calls, 1, 'mutating legacy object triggers reactive store subscribers');
      assert.equal(st.getState().busy, true, 'store reflects legacy write');
      legacy.busy = true;
      assert.equal(calls, 1, 'setting identical value skips redundant notifications');
      st.setState({ sid: 's2' });
      assert.equal(legacy.sid, 's2', 'store.setState reflects immediately on legacy reader');
      assert.equal(calls, 2, 'store.setState notifies subscribers');
      unsub();
      setSessionsList([{ id: 'a', pinned: true }, { id: 'b', pinned: false }]);
      assert.equal(getSessionsList().length, 2, 'sessionsListStore tracks sessions');
      assert.equal(storeCtx.__storesTest.sessionsListStore.getState().pinnedCount, 1, 'sessionsListStore computes pinnedCount');
    }

    // Guard refactored split core/feature modules against missing cross-module imports
    {
      const winExports = new Set([
        'window', 'document', 'navigator', 'location', 'localStorage', 'sessionStorage', 'history', 'screen',
        'innerWidth', 'innerHeight', 'devicePixelRatio', 'visualViewport', 'matchMedia', 'getComputedStyle',
        'getSelection', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
        'alert', 'confirm', 'prompt', 'open', 'close', 'CSS', 'DOMParser', 'NodeFilter', 'MutationObserver',
        'ResizeObserver', 'IntersectionObserver', 'EventSource', 'Event', 'CustomEvent', 'PointerEvent',
        'MouseEvent', 'TouchEvent', 'KeyboardEvent', 'ClipboardEvent', 'DataTransfer', 'ClipboardItem',
        'FileReader', 'Image', 'HTMLCanvasElement', 'AudioContext', 'webkitAudioContext', 'HTMLElement',
        'Node', 'Range', 'Element', 'indexedDB',
      ]);
      const collectWinExports = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) collectWinExports(full);
          else if (/\.(?:js|jsx)$/.test(e.name)) {
            const s = fs.readFileSync(full, 'utf8');
            for (const m of s.matchAll(/window\.([A-Za-z_$][\w$]*)\s*=/g)) winExports.add(m[1]);
            for (const m of s.matchAll(/Object\.defineProperty\(\s*window\s*,\s*['"]([A-Za-z_$][\w$]*)['"]/g)) winExports.add(m[1]);
            for (const m of s.matchAll(/Object\.assign\(\s*window\s*,\s*\{([\s\S]*?)\}\s*\)/g)) {
              for (const id of m[1].match(/[A-Za-z_$][\w$]*/g) || []) winExports.add(id);
            }
            for (const m of s.matchAll(/for\s*\(const fnName of\s*\[([\s\S]*?)\]/g)) {
              for (const id of m[1].match(/['"]([A-Za-z_$][\w$]*)['"]/g) || []) winExports.add(id.slice(1, -1));
            }
          }
        }
      };
      collectWinExports(path.join(ROOT_DIR, 'web', 'src'));
      collectWinExports(path.join(ROOT_DIR, 'public', 'shared'));
      const splitTargets = [
        'web/src/engine/core.js', 'web/src/engine/prefs-layout.js', 'web/src/engine/prefs-sync.js', 'web/src/engine/tooltip.js',
        'web/src/engine/composer-editor.js', 'web/src/features/composer-attachments.jsx', 'web/src/features/composer-att-drag.js', 'web/src/features/composer-att-clipboard.js', 'web/src/features/composer.jsx',
        'web/src/features/sidebar.jsx', 'web/src/features/history-window.js', 'web/src/features/session-controller.js',
        'web/src/features/turn-render.jsx', 'web/src/features/turn-render-user.jsx', 'web/src/features/turn-summary.jsx',
        'web/src/features/tools-render.jsx', 'web/src/features/tools-ask.jsx', 'web/src/features/turn-metrics.js',
        'web/src/features/composer-bar-menu.js',
      ];
      const splitMissing = [];
      for (const rel of splitTargets) {
        const s = fs.readFileSync(path.join(ROOT_DIR, ...rel.split('/')), 'utf8');
        for (const u of findUnresolvedModuleCalls(s)) {
          if (!winExports.has(u.name)) splitMissing.push(`${rel}: ${u.name}() lines ${u.lines.join(',')}`);
        }
      }
      assert.deepEqual(splitMissing, [], `split frontend modules must not call unresolved functions:\n${splitMissing.join('\n')}`);
    }
    const islandRoot = path.join(ROOT_DIR, 'web', 'src', 'islands');
    const dupIcons = [];
    const scanDup = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) scanDup(full);
        else if (/\.(?:jsx|js)$/.test(e.name)) {
          const s = fs.readFileSync(full, 'utf8');
          if (/^\s*(?:export\s+)?function\s+(?:KimiIcon|DomIcon)\s*\(/m.test(s)) {
            dupIcons.push(path.relative(ROOT_DIR, full).replace(/\\/g, '/'));
          }
        }
      }
    };
    scanDup(islandRoot);
    assert.deepEqual(dupIcons, [], `islands must reuse web/src/shared/icons.jsx instead of duplicating KimiIcon/DomIcon: ${dupIcons.join(', ')}`);
    const rootPubJs = fs.readdirSync(path.join(ROOT_DIR, 'public'))
      .filter((f) => f.endsWith('.js'))
      .sort();
    assert.deepEqual(
      rootPubJs,
      ['dsh-settings.js'],
      `public/ root should only retain lazy bundles (all eager modules unified in bundles/dsh-app.js): ${rootPubJs.join(', ')}`,
    );
  }

  assertBackendModuleScopeChecks();
  console.log(`[smoke] syntax & global bundle check passed (${files.length} files, ${scriptPaths.length} UI scripts, ${stylePaths.length} CSS modules)`);
}

const SCOPE_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'typeof', 'new', 'delete', 'void', 'in', 'of', 'instanceof', 'await', 'yield', 'else', 'do', 'throw', 'case', 'try', 'finally', 'with', 'default', 'export', 'import', 'const', 'let', 'var', 'this', 'super', 'class', 'extends', 'async', 'true', 'false', 'null', 'undefined']);
const SCOPE_GLOBALS = new Set(['console', 'Math', 'Date', 'JSON', 'Promise', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Map', 'Set', 'WeakMap', 'WeakSet', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'AbortError', 'BigInt', 'SharedArrayBuffer', 'Intl', 'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'Buffer', 'Uint8Array', 'Int32Array', 'Uint32Array', 'Float64Array', 'ArrayBuffer', 'DataView', 'crypto', 'process', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'performance', 'fetch', 'AbortController', 'AbortSignal', 'structuredClone', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'atob', 'btoa', 'queueMicrotask', 'globalThis', 'WebSocket', 'FormData', 'Blob', 'File', 'Headers', 'Request', 'Response', 'ReadableStream', 'WritableStream', 'TransformStream']);

function maskModuleNonCode(src) {
  const out = src.split('');
  const n = src.length;
  let i = 0, lastTok = '';
  const stack = [{ kind: 'code', braceDepth: 0, templateExpr: false }];
  const regexAllowed = () => {
    if (!lastTok) return true;
    if (lastTok === ')' || lastTok === ']' || lastTok === '}' || lastTok === 'STR' || lastTok === 'NUM' || lastTok === 'RE') return false;
    if (/^[A-Za-z_$][\w$]*$/.test(lastTok)) {
      return ['return', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'await', 'yield', 'case', 'throw', 'else', 'do', 'new'].includes(lastTok);
    }
    return true;
  };
  while (i < n) {
    const mode = stack[stack.length - 1];
    const c = src[i], nx = src[i + 1];
    if (mode.kind === 'template') {
      if (c === '\\') { out[i] = ' '; out[i + 1] = nx === '\n' ? '\n' : ' '; i += 2; continue; }
      if (c === '`') { out[i] = '`'; i++; stack.pop(); lastTok = 'STR'; continue; }
      if (c === '$' && nx === '{') { out[i] = '$'; out[i + 1] = '{'; i += 2; stack.push({ kind: 'code', braceDepth: 1, templateExpr: true }); lastTok = '{'; continue; }
      if (c !== '\n') out[i] = ' ';
      i++;
      continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && nx === '/') { while (i < n && src[i] !== '\n') out[i++] = ' '; continue; }
    if (c === '/' && nx === '*') {
      out[i++] = ' '; out[i++] = ' '; i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] !== '\n') out[i] = ' '; i++; }
      if (i < n) { out[i++] = ' '; out[i++] = ' '; }
      continue;
    }
    if (c === "'" || c === '"') {
      out[i] = c; i++;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') { out[i] = ' '; i++; if (i < n && src[i] !== '\n') out[i] = ' '; i++; continue; }
        out[i] = ' '; i++;
      }
      if (i < n && src[i] === c) { out[i] = c; i++; }
      lastTok = 'STR'; continue;
    }
    if (c === '`') { out[i] = '`'; i++; stack.push({ kind: 'template' }); continue; }
    if (c === '/' && regexAllowed()) {
      out[i] = ' '; i++; let inCls = false;
      while (i < n && src[i] !== '\n') {
        if (src[i] === '\\') { out[i] = ' '; i++; if (i < n && src[i] !== '\n') out[i] = ' '; i++; continue; }
        if (src[i] === '[') inCls = true; else if (src[i] === ']') inCls = false;
        else if (src[i] === '/' && !inCls) { out[i] = ' '; i++; break; }
        out[i] = ' '; i++;
      }
      while (i < n && /[dgimsuvy]/.test(src[i])) { out[i] = ' '; i++; }
      lastTok = 'RE'; continue;
    }
    if (/[A-Za-z_$]/.test(c)) { const s = i; while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++; lastTok = src.slice(s, i); continue; }
    if (/[0-9]/.test(c)) { while (i < n && /[A-Za-z0-9_.]/.test(src[i])) i++; lastTok = 'NUM'; continue; }
    if (c === '{') { mode.braceDepth++; lastTok = '{'; i++; continue; }
    if (c === '}') {
      if (mode.templateExpr && mode.braceDepth === 1) { out[i] = ' '; i++; stack.pop(); lastTok = 'STR'; }
      else { mode.braceDepth--; lastTok = '}'; i++; }
      continue;
    }
    const three = src.slice(i, i + 3);
    if (/^(===|!==|\.\.\.|>>>|>>>=)$/.test(three)) { lastTok = three; i += 3; continue; }
    const two = src.slice(i, i + 2);
    if (/^(=>|==|!=|<=|>=|&&|\|\||\+\+|--|\+=|-=|\*=|\/=|\*\*)$/.test(two)) { lastTok = two; i += 2; continue; }
    lastTok = c; i++;
  }
  return out.join('');
}

function collectBalancedEnd(code, start, openCh, closeCh) {
  let d = 0;
  for (let i = start; i < code.length; i++) {
    if (code[i] === openCh) d++;
    else if (code[i] === closeCh) { d--; if (d === 0) return i + 1; }
  }
  return code.length;
}

export function findUnresolvedModuleCalls(source) {
  const raw = source;
  const code = maskModuleNonCode(raw);
  const declared = new Set([...SCOPE_GLOBALS]);
  const addIds = (s, e) => { for (const id of code.slice(s, e).match(/[A-Za-z_$][\w$]*/g) || []) declared.add(id); };
  for (const m of code.matchAll(/\b(?:function\s*\*?|class)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  for (const m of code.matchAll(/\b(?:const|let|var)\s*(?=[\{\[])/g)) {
    const s = m.index + m[0].length;
    const openCh = code[s];
    addIds(s, collectBalancedEnd(code, s, openCh, openCh === '{' ? '}' : ']'));
  }
  for (const m of code.matchAll(/\bfunction\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*\(/g)) {
    const p = code.indexOf('(', m.index);
    addIds(p, collectBalancedEnd(code, p, '(', ')'));
  }
  for (const m of code.matchAll(/\(/g)) {
    const end = collectBalancedEnd(code, m.index, '(', ')');
    let j = end; while (j < code.length && /\s/.test(code[j])) j++;
    if (code.slice(j, j + 2) === '=>') {
      addIds(m.index, end);
    } else if (code[j] === '{') {
      // Collect parameters from object/class method shorthands like `foo(a, { b }) { ... }` (skip control keywords like `if (...) {`)
      const prev = code.slice(Math.max(0, m.index - 40), m.index).match(/([A-Za-z_$][\w$]*)\s*$/);
      if (prev && !SCOPE_KEYWORDS.has(prev[1])) addIds(m.index, end);
    }
  }
  for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*=>/g)) declared.add(m[1]);
  for (const m of code.matchAll(/\bcatch\s*\(/g)) {
    const p = code.indexOf('(', m.index);
    addIds(p, collectBalancedEnd(code, p, '(', ')'));
  }
  for (const m of code.matchAll(/\bimport\b(?!\s*\()/g)) {
    const rm = code.slice(m.index, m.index + 4000).match(/^import\s+(?:([\s\S]*?)\s+from\s+)?(['"])[^'"]*?\2\s*;?/);
    if (rm && rm[1]) for (const id of rm[1].match(/[A-Za-z_$][\w$]*/g) || []) if (id !== 'as') declared.add(id);
  }
  const callRe = /(^|[^.\w$])([A-Za-z_$][\w$]*)\s*(?:\?\.)?\s*\(/g;
  const found = new Map();
  let m;
  while ((m = callRe.exec(code))) {
    const name = m[2];
    if (SCOPE_KEYWORDS.has(name) || declared.has(name)) continue;
    const nameStart = m.index + m[1].length;
    if (raw.slice(nameStart, nameStart + name.length) !== name) continue;
    if (/\bnew\s+$/.test(code.slice(Math.max(0, m.index - 10), nameStart))) continue;
    let q = collectBalancedEnd(code, nameStart + name.length, '(', ')');
    while (q < code.length && /\s/.test(code[q])) q++;
    if (code[q] === '{') continue;
    const line = raw.slice(0, nameStart).split('\n').length;
    if (!found.has(name)) found.set(name, []);
    found.get(name).push(line);
  }
  return [...found.entries()].map(([name, lines]) => ({ name, lines }));
}

function assertBackendModuleScopeChecks() {
  const fixture = "import { okFn } from './x.mjs';\nconst { depA } = deps;\nconst o = { m(cb) { return cb(); } };\nfunction f() { okFn(); depA?.(); obj.noImport(); return missingFixtureFn(1); }\n";
  assert.deepEqual(findUnresolvedModuleCalls(fixture).map((r) => r.name), ['missingFixtureFn'], 'unresolved-call detector self-test must flag missingFixtureFn only');
  const libDir = path.join(ROOT_DIR, 'lib');
  const files = [path.join(ROOT_DIR, 'server.mjs')];
  const walkLibMjs = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkLibMjs(full);
      else if (ent.isFile() && ent.name.endsWith('.mjs')) files.push(full);
    }
  };
  walkLibMjs(libDir);
  assert.ok(files.length >= 80, `recursive lib/**/*.mjs scope check must cover nested modules (found ${files.length})`);
  const problems = [];
  for (const fp of files) {
    for (const r of findUnresolvedModuleCalls(fs.readFileSync(fp, 'utf8'))) {
      problems.push(`${path.relative(ROOT_DIR, fp)}: ${r.name}() lines ${r.lines.join(',')}`);
    }
  }
  assert.deepEqual(problems, [], `backend ESM files must not call undeclared/unimported functions:\n${problems.join('\n')}`);
  assert.ok(APP_DOMAIN_KEYS.runtime.includes('buildDshStepMeta'), 'APP_DOMAIN_KEYS.runtime must expose buildDshStepMeta for step_meta emission');

  // Guard every JSX file under web/src against calling React hooks/APIs without importing them
  const jsxHookProblems = [];
  const reactApis = ['useState', 'useEffect', 'useRef', 'useMemo', 'useCallback', 'useLayoutEffect', 'createRoot', 'createPortal'];
  const walkJsx = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkJsx(full);
      else if (ent.isFile() && ent.name.endsWith('.jsx')) {
        const src = fs.readFileSync(full, 'utf8');
        const rel = path.relative(ROOT_DIR, full).replace(/\\/g, '/');
        for (const apiName of reactApis) {
          if (!new RegExp(`(?<!\\.)\\b${apiName}\\s*\\(`).test(src)) continue;
          const imported = new RegExp(`import\\s+[^;]*\\b${apiName}\\b`).test(src) || new RegExp(`(?:function|const|let)\\s+${apiName}\\b`).test(src);
          if (!imported) jsxHookProblems.push(`${rel}: missing import for ${apiName}`);
        }
      }
    }
  };
  walkJsx(path.join(ROOT_DIR, 'web', 'src'));
  assert.deepEqual(jsxHookProblems, [], `JSX modules must import every React hook/API they call:\n${jsxHookProblems.join('\n')}`);
}


export function runModuleIndexIntegrityChecks() {
  const idxPath = path.join(ROOT_DIR, 'MODULE_INDEX.md');
  assert.ok(fs.existsSync(idxPath), 'MODULE_INDEX.md exists');
  const md = fs.readFileSync(idxPath, 'utf8');
  assert.ok(!/^###\s+/m.test(md), 'MODULE_INDEX.md strictly stops at Level-2 (no ### or deeper headings)');
  // Anti-drift check 3: MODULE_INDEX.md Markdown table column integrity (ignoring pipes inside code spans)
  const brokenTableRows = [];
  md.split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim().startsWith('|')) return;
    const outsideCode = line.replace(/`[^`]*`/g, '');
    const pipes = (outsideCode.match(/\|/g) || []).length;
    if (pipes !== 3) brokenTableRows.push(`line ${idx + 1} (${pipes} pipes)`);
  });
  assert.deepEqual(brokenTableRows, [], `MODULE_INDEX.md has malformed table rows: ${brokenTableRows.join(', ')}`);
  const links = [...md.matchAll(/\]\(\.\/([^)#\s]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 90, `MODULE_INDEX.md indexes >=90 project paths (found ${links.length})`);
  const linkSet = new Set(links);
  const missing = [];
  for (const rel of linkSet) {
    const full = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(full)) missing.push(rel);
  }
  assert.equal(missing.length, 0, `MODULE_INDEX.md contains broken links: ${missing.join(', ')}`);

  // Ensure every backend, extension, test-suite, and frontend code/style file is indexed
  const mustIndexDirs = [
    { dir: 'lib', ext: /\.(?:mjs|js)$/ },
    { dir: 'public/shared', ext: /\.js$/ },
    { dir: 'public/apps', ext: /\.js$/ },
    { dir: 'public/bundles', ext: /\.js$/ },
    { dir: 'public/assets', ext: /\.css$/ },
    { dir: 'public/styles', ext: /\.css$/ },
    { dir: 'web/src', ext: /\.(?:js|jsx)$/ },
    { dir: 'tests/suites', ext: /\.mjs$/ },
  ];
  const unindexed = [];
  const walk = (baseDir, extRe) => {
    const abs = path.join(ROOT_DIR, baseDir);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const nextRel = `${baseDir}/${entry.name}`;
      if (entry.isDirectory()) walk(nextRel, extRe);
      else if (entry.isFile() && extRe.test(entry.name) && !linkSet.has(nextRel)) unindexed.push(nextRel);
    }
  };
  for (const item of mustIndexDirs) walk(item.dir, item.ext);
  for (const entry of fs.readdirSync(path.join(ROOT_DIR, 'public'), { withFileTypes: true })) {
    if (entry.isFile() && /\.(?:js|css|html)$/.test(entry.name)) {
      const rel = `public/${entry.name}`;
      if (!linkSet.has(rel)) unindexed.push(rel);
    }
  }
  assert.equal(unindexed.length, 0, `Unindexed project files missing from MODULE_INDEX.md: ${unindexed.join(', ')}`);
  console.log(`[smoke] MODULE_INDEX integrity checks passed (${linkSet.size} unique indexed paths, 0 broken, 0 unindexed, strict Level-2)`);
}
