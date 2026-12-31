/**
 * PowerShell 7 (pwsh) 解析与 `powershell.exe` 转发器管理。
 *
 * - `run_command` 直接优先使用 `pwsh.exe`；
 * - 对写死调用 `powershell` / `powershell.exe` 的外部 AI CLI（如 Antigravity CLI `agy`），
 *   把编译生成的 `powershell.exe` 转发器所在目录（目录内仅此一个可执行文件）放到子进程 PATH 最前面，
 *   让它们无感切到 PowerShell 7，不影响系统其他目录与 Windows 自带维护脚本。
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCscCompiler } from './util.mjs';

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let _pwshExeChecked = false;
let _pwshExePath = '';
let _shimDirChecked = false;
let _shimDirPath = '';

export function resolvePwshExe({ force = false } = {}) {
  if (process.platform !== 'win32') return '';
  if (!force && _pwshExeChecked) return _pwshExePath;
  _pwshExeChecked = true;
  _pwshExePath = '';

  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const candidates = [];
  if (process.env.AGY_PWSH_EXE) {
    candidates.push({ p: String(process.env.AGY_PWSH_EXE).trim(), fromDirList: false });
  }

  const pathDirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    // 排除微软商店版 WindowsApps / MSIX 别名（在 agy 受限沙盒内通过 .NET shim 启动会永久死锁）
    if (/[\\/]WindowsApps(?:[\\/]|$)/i.test(dir)) continue;
    candidates.push({ p: path.join(dir, 'pwsh.exe'), dir, fromDirList: true });
  }
  candidates.push({ p: path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'), fromDirList: false });

  for (const item of candidates) {
    const p = item.p;
    try {
      if (!p || /[\\/]WindowsApps(?:[\\/]|$)/i.test(p)) continue;
      if (item.fromDirList) {
        const names = fs.readdirSync(item.dir).map((n) => n.toLowerCase());
        if (names.includes('pwsh.exe')) {
          const full = path.join(item.dir, 'pwsh.exe');
          if (fs.existsSync(full) && fs.statSync(full).isFile()) {
            _pwshExePath = full;
            break;
          }
        }
      } else if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        _pwshExePath = p;
        break;
      }
    } catch { /* ignore */ }
  }
  return _pwshExePath;
}

export function getPwshShimDir({ rootDir = DEFAULT_ROOT_DIR, force = false } = {}) {
  if (process.platform !== 'win32') return '';
  if (!force && _shimDirChecked) return _shimDirPath;

  const pwshExe = resolvePwshExe();
  if (!pwshExe) {
    if (!force) { _shimDirChecked = true; _shimDirPath = ''; }
    return '';
  }

  const csSourcePath = path.join(rootDir, 'tools', 'powershell-pwsh-shim.cs');
  const csc = findCscCompiler();
  if (!csc || !fs.existsSync(csSourcePath)) {
    if (!force) { _shimDirChecked = true; _shimDirPath = ''; }
    return '';
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const outDir = path.join(localAppData, 'pwsh7-shim');
  const outExe = path.join(outDir, 'powershell.exe');
  const hashFile = path.join(outDir, 'powershell.sha256');

  try {
    const srcBuf = fs.readFileSync(csSourcePath);
    const wantHash = crypto.createHash('sha256').update(srcBuf).digest('hex');
    let upToDate = false;
    if (fs.existsSync(outExe) && fs.existsSync(hashFile)) {
      upToDate = fs.readFileSync(hashFile, 'utf8').trim() === wantHash;
    }

    if (!upToDate || force) {
      fs.mkdirSync(outDir, { recursive: true });
      const tmpExe = path.join(outDir, `powershell.${process.pid}.${Date.now()}.tmp.exe`);
      const r = spawnSync(csc, ['/nologo', '/target:exe', '/platform:x64', '/optimize+', `/out:${tmpExe}`, csSourcePath], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
      });
      if (r.status !== 0 || !fs.existsSync(tmpExe)) {
        try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
        if (!force) { _shimDirChecked = true; _shimDirPath = ''; }
        return '';
      }
      try {
        fs.renameSync(tmpExe, outExe);
      } catch {
        fs.copyFileSync(tmpExe, outExe);
        try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
      }
      fs.writeFileSync(hashFile, wantHash, 'utf8');
    }

    if (!force) { _shimDirChecked = true; _shimDirPath = outDir; }
    return outDir;
  } catch {
    if (!force) { _shimDirChecked = true; _shimDirPath = ''; }
    return '';
  }
}

export function prependPwshShimToEnv(env, options) {
  if (!env || process.platform !== 'win32') return env;
  const shimDir = getPwshShimDir(options);
  if (!shimDir) return env;
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const current = String(env[key] || '');
  const parts = current.split(path.delimiter).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === shimDir.toLowerCase())) {
    env[key] = `${shimDir}${path.delimiter}${current}`;
  }
  return env;
}
