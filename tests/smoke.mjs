/**
 * 分层自动化验证入口（基于 Node 内置 node:test，零外部测试框架依赖）。
 * 每个测试文件由 node --test 在独立子进程中运行（模块状态与 process.env 隔离）。
 * - npm run check:fast   日常必跑门禁：语法/索引、接口契约、全部单元套件 + 实时接口冒烟 + 安全加固（跳过浏览器双端，目标 <30s）
 * - npm run check:e2e    实时接口冒烟 + 安全加固 + 浏览器双端端到端
 * - npm run check        全量验证（先并行跑日常门禁，再单独跑浏览器双端，避免 CPU 争抢导致时序抖动）
 * - node tests/smoke.mjs --suite=<name>   按域运行（兼容原有套件名，如 backend-core / runtime-harness / security / e2e 等）
 * - node tests/smoke.mjs --grep=<regex>   只运行名称匹配的测试项（默认在日常门禁集内过滤，配合 --suite 可限定域）
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SUITE_FILES = {
  static: ['static.test.mjs'],
  'api-contract': ['api-contract.test.mjs'],
  'backend-core': ['backend-core.test.mjs'],
  'runtime-harness': ['runtime-harness.test.mjs'],
  'model-alignment': ['model-alignment.test.mjs'],
  'extensions-ux': [
    'ext-flow-gemini.test.mjs',
    'ext-architecture.test.mjs',
    'ext-workspace.test.mjs',
    'ext-lan-kvm.test.mjs',
  ],
  'office-suite': ['office-suite.test.mjs'],
  live: ['live-smoke.test.mjs'],
  security: ['security.test.mjs'],
  integration: ['live-smoke.test.mjs', 'security.test.mjs'],
  e2e: ['live-smoke.test.mjs', 'security.test.mjs'],
  'browser-dual': ['browser-dual.test.mjs'],
};

const GATE_FILES = [
  ...SUITE_FILES.static,
  ...SUITE_FILES['api-contract'],
  ...SUITE_FILES['backend-core'],
  ...SUITE_FILES['runtime-harness'],
  ...SUITE_FILES['model-alignment'],
  ...SUITE_FILES['extensions-ux'],
  ...SUITE_FILES['office-suite'],
  ...SUITE_FILES.integration,
];
const BROWSER_FILES = [...SUITE_FILES['browser-dual']];

const args = process.argv.slice(2);
const argSet = new Set(args);
const fastOnly = argSet.has('--fast');
const e2eOnly = argSet.has('--e2e');
const suiteArg = args.find((a) => a.startsWith('--suite='));
const targetSuite = suiteArg ? suiteArg.slice('--suite='.length).trim() : '';
const grepArg = args.find((a) => a.startsWith('--grep=') || a.startsWith('--test-name-pattern='));
const namePattern = grepArg ? grepArg.slice(grepArg.indexOf('=') + 1) : '';
const concArg = args.find((a) => a.startsWith('--concurrency='));
const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const concurrency = concArg
  ? Math.max(1, Number(concArg.slice('--concurrency='.length)) || 1)
  : Math.min(4, Math.max(2, cpuCount - 1));

const suiteNamesHint = Object.keys(SUITE_FILES).join(', ');

function listRegisteredTestNames() {
  const dir = path.join(ROOT_DIR, 'tests', 'suites');
  const names = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.test.mjs')).sort()) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/\[\s*['"]([^'"]+)['"]/g)) names.push(m[1]);
  }
  return [...new Set(names)];
}

function runNodeTestPass(label, suiteRelFiles) {
  return new Promise((resolve) => {
    const patternArgs = namePattern ? [`--test-name-pattern=${namePattern}`] : [];
    const fileArgs = suiteRelFiles.map((f) => path.join(ROOT_DIR, 'tests', 'suites', f));
    const child = spawn(process.execPath, [
      '--test',
      `--test-concurrency=${concurrency}`,
      `--test-reporter=${namePattern ? 'tap' : 'spec'}`,
      ...patternArgs,
      ...fileArgs,
    ], {
      cwd: ROOT_DIR,
      stdio: namePattern ? ['inherit', 'pipe', 'inherit'] : 'inherit',
      windowsHide: true,
    });
    let tail = '';
    if (namePattern) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        process.stdout.write(chunk);
        tail = (tail + chunk).slice(-512 * 1024);
      });
    }
    child.on('error', (err) => {
      console.error(`[smoke] failed to spawn node --test (${label}):`, err?.message || err);
      resolve(1);
    });
    child.on('close', (code) => {
      if (namePattern) {
        const matchedTestLines = tail.match(/^\s*(?:ok|not ok) \d+ - (?!.*\.test\.mjs(?:\s|$)).+$/gm) || [];
        if (matchedTestLines.length === 0) {
          console.error(`[smoke] --grep="${namePattern}" matched 0 tests (treating as failure to avoid false green). Available test names:\n  ${listRegisteredTestNames().join('\n  ')}`);
          resolve(1);
          return;
        }
      }
      resolve(Number.isInteger(code) ? code : 1);
    });
  });
}

const tStart = Date.now();
if (!argSet.has('--skip-build') && process.env.AGY_SKIP_TEST_WEB_BUILD !== '1') {
  const buildRes = spawnSync(process.execPath, [path.join(ROOT_DIR, 'web', 'scripts', 'build-islands.mjs')], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (buildRes.status !== 0) {
    console.error(`[smoke] build-islands failed (exit=${buildRes.status}); refusing to run tests against stale bundles`);
    process.exit(1);
  }
}
let exitCode = 0;
const runPass = async (label, files) => {
  if (!files.length) return;
  const code = await runNodeTestPass(label, files);
  if (code !== 0) exitCode = 1;
};

if (targetSuite) {
  const files = SUITE_FILES[targetSuite];
  if (!files) {
    console.error(`[smoke] unknown suite "${targetSuite}". Available: ${suiteNamesHint}`);
    process.exit(1);
  }
  await runPass(targetSuite, files);
  console.log(`[smoke] done (suite:${targetSuite}) in ${Date.now() - tStart}ms`);
  process.exit(exitCode);
}

if (namePattern) {
  const files = e2eOnly ? [...SUITE_FILES.integration, ...BROWSER_FILES] : GATE_FILES;
  await runPass('grep', files);
  console.log(`[smoke] done (grep: ${namePattern}) in ${Date.now() - tStart}ms`);
  process.exit(exitCode);
}

if (e2eOnly) {
  await runPass('integration', SUITE_FILES.integration);
  await runPass('browser-dual', BROWSER_FILES);
  console.log(`[smoke] done (e2e) in ${Date.now() - tStart}ms`);
  process.exit(exitCode);
}

await runPass('unit+integration', GATE_FILES);
if (!fastOnly) {
  await runPass('browser-dual', BROWSER_FILES);
}
console.log(`[smoke] done (${fastOnly ? 'fast: unit+integration' : 'full'}) in ${Date.now() - tStart}ms`);
process.exit(exitCode);
