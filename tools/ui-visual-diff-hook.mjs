#!/usr/bin/env node
/**
 * agy PreToolUse 钩子：改前端界面文件前自动静默拍一张「改前」快照。
 *
 * 特点：
 * - 仅在工具准备修改前端界面/样式文件（.css/.html/.jsx/.tsx/.vue/.svelte/public/*.js）时触发，其余文件毫秒级直接放行。
 * - 同一会话 20 分钟内只拍一次原始改前图，不会拖慢连续多次修改。
 * - 全程 fail-open：找不到本地预览服务、超时或任何异常均静默返回 {}，绝不阻塞正常编辑。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureBefore, probeUrlReachable } from './ui-visual-diff.mjs';
import { parsePort } from '../lib/util.mjs';

const HOOK_ROOT_DIR = path.resolve(import.meta.dirname || '.', '..').replace(/\\/g, '/').toLowerCase();
const UI_FILE_RE = /\.(css|scss|less|html?|jsx|tsx|vue|svelte)$/i;
const PUBLIC_JS_RE = /(?:^|[\\/])public[\\/].*\.js$/i;
const EDIT_TOOL_RE = /(edit|write|replace|patch|create_file|multi_replace)/i;

function done(obj) {
  process.stdout.write(JSON.stringify(obj || {}));
  process.exit(0);
}

function extractTargetPath(input) {
  const candidates = [];
  const collect = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    for (const k of ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'target_file', 'filename']) {
      if (typeof obj[k] === 'string' && obj[k].trim()) candidates.push(obj[k].trim());
    }
  };
  collect(input);
  collect(input?.toolInput);
  collect(input?.tool_input);
  collect(input?.arguments);
  collect(input?.input);
  return candidates[0] || '';
}

function isFrontendUiFile(filePath) {
  const clean = String(filePath || '').trim();
  if (!clean) return false;
  if (UI_FILE_RE.test(clean)) return true;
  if (PUBLIC_JS_RE.test(clean)) return true;
  return false;
}

function isInsideKimOsRepo(targetPath, cwd = process.cwd()) {
  const raw = String(targetPath || '').trim();
  if (!raw || !HOOK_ROOT_DIR) return false;
  const resolved = path.resolve(cwd || process.cwd(), raw).replace(/\\/g, '/').toLowerCase();
  return resolved === HOOK_ROOT_DIR || resolved.startsWith(`${HOOK_ROOT_DIR}/`);
}

export async function resolvePreviewUrl(port, targetPath, { cwd = process.cwd(), probe = probeUrlReachable } = {}) {
  const envUrl = String(process.env.AGY_UI_DIFF_URL || '').trim();
  if (envUrl) return (await probe(envUrl, 400)) ? envUrl : '';

  const candidates = [];
  const norm = String(targetPath || '').replace(/\\/g, '/').toLowerCase();
  if (port > 0 && (isInsideKimOsRepo(targetPath, cwd) || norm.includes('/agy-cli/'))) {
    candidates.push(`http://127.0.0.1:${port}/`);
  }
  for (const devPort of [5173, 3000, 4173, 8080]) {
    candidates.push(`http://127.0.0.1:${devPort}/`);
  }
  if (port > 0 && !candidates.includes(`http://127.0.0.1:${port}/`)) {
    candidates.push(`http://127.0.0.1:${port}/`);
  }

  for (const u of candidates) {
    if (await probe(u, 320)) return u;
  }
  return '';
}

const isDirectRun = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href,
);
if (isDirectRun) {
  const isKimiMode = process.argv.includes('--kimi');
  const port = parsePort(process.argv.slice(2));
  let buf = '';
  process.stdin.on('data', (c) => { buf += c.toString(); });
  process.stdin.on('end', async () => {
    try {
      let input = {};
      try { input = JSON.parse(buf || '{}'); } catch { return done({}); }
      const toolName = String(input.toolName || input.tool_name || input.name || '').trim();
      if (toolName && !EDIT_TOOL_RE.test(toolName)) return done({});

      const targetPath = extractTargetPath(input);
      if (!isFrontendUiFile(targetPath)) return done({});

      const cwd = String(input.cwd || process.cwd()).trim() || process.cwd();
      const sessionId = String(input.conversationId || input.sessionId || input.session_id || path.basename(cwd) || 'default').trim();
      const previewUrl = await resolvePreviewUrl(port, targetPath, { cwd });
      if (!previewUrl) return done({});

      const res = await captureBefore({
        url: previewUrl,
        session: sessionId,
        targetPath,
        timeoutMs: 14000,
      });
      if (res.ok && !res.reused) {
        const sceneHint = res.scenario && res.scenario !== 'chat'
          ? `已按改动文件匹配「${res.scenarioLabel || res.scenario}」场景${res.elementFound ? '并局部截图' : ''}。`
          : '若改动位于弹窗/浮层，请在 after 时加 --scenario（ideas/file-picker/selection/settings/sidebar/right-panel）或 --selector 指定局部区域。';
        const note =
          `[ui-visual-diff 钩子] 已在修改前自动拍下界面快照（${previewUrl}，会话键：${sessionId}）。${sceneHint}`
          + `全部 UI 改动完成后，请按 ui-visual-diff 技能运行 \`node tools/ui-visual-diff.mjs after --session ${sessionId}\` 生成「改前 vs 改后」拼图并贴入最终回复；若输出 identical=true 说明未截到改动，需调整场景重拍，不要直接贴图。`;
        if (isKimiMode) {
          return done({
            hookSpecificOutput: { additionalContext: note },
          });
        }
        return done({
          injectSteps: [{
            systemMessage: { systemMessage: note },
          }],
        });
      }
      return done({});
    } catch {
      return done({});
    }
  });
  process.stdin.on('error', () => done({}));
}
