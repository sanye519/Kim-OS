import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 超长工具输出落盘模块（上下文压缩已完全交由底层 CLI 原生处理）。
 */

function sanitizeSeg(raw, fallback = 'x') {
  return String(raw || '').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^\.+/, '').slice(0, 48) || fallback;
}

/**
 * Spill full oversized tool output to disk under `<spillDir>/<sessionId>/` so the model
 * can read any omitted middle section on demand via read_file while keeping prompt size compact.
 */
export function spillToolOutputToDisk(rawOutput, {
  spillDir = '',
  sessionId = '',
  toolCallId = '',
  toolName = 'tool',
} = {}) {
  if (!spillDir || typeof rawOutput !== 'string' || !rawOutput) return '';
  try {
    const sessSeg = sanitizeSeg(sessionId || 'global', 'global');
    const dir = path.join(spillDir, sessSeg);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = Date.now().toString(36);
    const nameSeg = sanitizeSeg(toolName || 'tool', 'tool');
    const idSeg = sanitizeSeg(toolCallId || crypto.randomUUID().slice(0, 8), 'out');
    const fp = path.join(dir, `${stamp}-${nameSeg}-${idSeg}.txt`);
    fs.writeFileSync(fp, rawOutput, 'utf8');
    return fp;
  } catch {
    return '';
  }
}

export function createCompactionEngine({ DATA_DIR = '' } = {}) {
  const SPILL_DIR = DATA_DIR ? path.join(DATA_DIR, 'tool-spills') : '';
  return {
    SPILL_DIR,
    spillToolOutputToDisk: (rawOutput, opts = {}) => spillToolOutputToDisk(rawOutput, { spillDir: SPILL_DIR, ...opts }),
  };
}
