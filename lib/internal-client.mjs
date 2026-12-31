/**
 * 内部网关回环调用共享客户端（供 ask-mcp 等本地脚本共用）。
 * 统一读取 `.internal-token` 与发送 `x-agy-internal-token` JSON POST，避免各脚本重复实现。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const DEFAULT_ROOT_DIR = path.resolve(import.meta.dirname || '.', '..');

function loadInternalToken(rootDir = DEFAULT_ROOT_DIR) {
  const dataDir = process.env.AGY_ACP_DATA_DIR
    ? path.resolve(process.env.AGY_ACP_DATA_DIR)
    : path.resolve(rootDir, 'data');
  const tokenPath = path.join(dataDir, '.internal-token');
  let readErr = null;
  try {
    const fileTok = fs.readFileSync(tokenPath, 'utf8').trim();
    if (fileTok) return fileTok;
  } catch (err) {
    readErr = err;
  }
  const envTok = String(process.env.AGY_INTERNAL_TOKEN || '').trim();
  if (envTok) return envTok;
  const reason = readErr ? (readErr.message || String(readErr)) : '文件内容为空';
  throw new Error(`无法获取网关内部通行证 (${tokenPath})：${reason}`);
}

export function postInternalJson({
  port,
  apiPath,
  payload = {},
  timeoutMs = 0,
  signal = null,
  rootDir = DEFAULT_ROOT_DIR,
  onConnectError = null,
}) {
  return new Promise((resolve, reject) => {
    let internalToken = '';
    try {
      internalToken = loadInternalToken(rootDir);
    } catch (err) {
      return reject(err);
    }
    const body = JSON.stringify(payload && typeof payload === 'object' ? payload : {});
    let settled = false;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    };
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: apiPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-agy-internal-token': internalToken,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', (err) => finishReject(err));
        res.on('aborted', () => finishReject(new Error(`内部接口响应被中断 (${apiPath})`)));
        res.on('close', () => {
          if (!settled && !res.complete) {
            finishReject(new Error(`内部接口响应提前关闭 (${apiPath})`));
          }
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            finishResolve(JSON.parse(raw || '{}'));
          } catch {
            finishResolve({ ok: false, error: raw || 'invalid json response', raw });
          }
        });
      },
    );
    req.setTimeout(timeoutMs);
    const onAbort = () => {
      try { req.destroy(new Error('Aborted')); } catch { /* ignore */ }
      finishReject(new Error('Aborted'));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', (err) => {
      if (typeof onConnectError === 'function') {
        const mapped = onConnectError(err);
        if (mapped instanceof Error) return finishReject(mapped);
      }
      finishReject(err);
    });
    if (timeoutMs > 0) {
      req.on('timeout', () => {
        req.destroy(new Error(`请求本地网关超时 (${apiPath})`));
      });
    }
    req.write(body);
    req.end();
  });
}
