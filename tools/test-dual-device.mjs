#!/usr/bin/env node
/**
 * 双设备（电脑 + 手机触屏）真机浏览器测试启动器：
 * - 默认前台直接执行（仍全程 headless 无窗口 + 低于普通进程的 CPU 优先级，不抢前台焦点）；
 * - 加 `--background`（或 `-b`）立即转入后台分离进程执行并返回 PID 与日志路径，结果写入 JSON 汇总文件供随时查看。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runDualDeviceBrowserChecks } from '../tests/suites/browser-dual.mjs';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const LOG_DIR = path.join(os.tmpdir(), 'agy-dual-device-tests');
const SELF_PATH = fileURLToPath(import.meta.url);

function pruneOldLogs() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const now = Date.now();
    for (const name of fs.readdirSync(LOG_DIR)) {
      const p = path.join(LOG_DIR, name);
      try {
        if (now - fs.statSync(p).mtimeMs > 24 * 3600 * 1000) fs.rmSync(p, { force: true });
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

async function runInlineWorker(resultJsonPath = '') {
  try { os.setPriority(process.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* ignore */ }
  const startedAt = Date.now();
  try {
    await runDualDeviceBrowserChecks({ optional: false });
    if (resultJsonPath) {
      fs.writeFileSync(resultJsonPath, JSON.stringify({ ok: true, exitCode: 0, startedAt, finishedAt: Date.now() }), 'utf8');
    }
    process.exit(0);
  } catch (err) {
    console.error('[dual-device] FAILED:', err?.stack || err?.message || String(err));
    if (resultJsonPath) {
      fs.writeFileSync(resultJsonPath, JSON.stringify({
        ok: false,
        exitCode: 1,
        startedAt,
        finishedAt: Date.now(),
        error: err?.message || String(err),
      }), 'utf8');
    }
    process.exit(1);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const bgFlag = args.includes('--background') || args.includes('-b');
  const workerJsonIdx = args.indexOf('--worker-json');

  if (workerJsonIdx >= 0) {
    await runInlineWorker(args[workerJsonIdx + 1] || '');
    return;
  }

  if (bgFlag) {
    pruneOldLogs();
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const logPath = path.join(LOG_DIR, `dual-${stamp}.log`);
    const jsonPath = path.join(LOG_DIR, `dual-${stamp}.json`);
    const fd = fs.openSync(logPath, 'a');
    const child = spawn(process.execPath, [SELF_PATH, '--worker-json', jsonPath], {
      cwd: ROOT_DIR,
      env: { ...process.env, AGY_DUAL_BG: '1' },
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* ignore */ }
    child.unref();
    try { fs.closeSync(fd); } catch { /* ignore */ }
    console.log(JSON.stringify({
      ok: true,
      background: true,
      pid: child.pid,
      logPath,
      resultJsonPath: jsonPath,
      hint: `查看进度：read_file 读取 logPath；结束后 resultJsonPath 会出现 {"ok":true,"exitCode":0,...}（跑完自动退出，无窗口、不抢前台）`,
    }, null, 2));
    return;
  }

  await runInlineWorker('');
}

const isDirect = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirect) {
  main().catch((err) => {
    console.error(err?.stack || err);
    process.exit(1);
  });
}
