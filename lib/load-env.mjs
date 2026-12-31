import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 在网关模块初始化前自动加载项目根目录 `.env`（隔离模式 AGY_ACP_ISOLATED=1 时跳过）。
 * 仅填充当前进程尚未设置的环境变量，绝不覆盖调用方显式传入的配置。
 */
export function loadRootDotEnv(rootDir, env = process.env) {
  if (!rootDir || !env || env.AGY_ACP_ISOLATED === '1') return false;
  const envFile = path.join(rootDir, '.env');
  if (!fs.existsSync(envFile)) return false;
  let content = '';
  try {
    content = fs.readFileSync(envFile, 'utf8');
  } catch {
    return false;
  }
  let loaded = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    const dq = val.match(/^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/);
    const sq = !dq && val.match(/^'([^']*)'(?:\s+#.*)?$/);
    if (dq) val = dq[1];
    else if (sq) val = sq[1];
    else val = val.replace(/\s+#.*$/, '').trim();
    if (env[key] === undefined || env[key] === '') {
      env[key] = val;
      loaded = true;
    }
  }
  return loaded;
}

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadRootDotEnv(DEFAULT_ROOT_DIR);
