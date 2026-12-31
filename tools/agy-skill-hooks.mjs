#!/usr/bin/env node
/**
 * 反重力 CLI 技能联动生命周期钩子集（单文件多模式，毫秒级快路径 + 全程 fail-open）：
 *
 * - --mode secret-guard (PreToolUse: run_command)
 *     执行 git commit / git push 前扫描暂存区文件名与新增行，命中密钥/凭据/.env 直接拦截。
 * - --mode module-index (Stop)
 *     若工作区含 MODULE_INDEX.md 且本轮有新增/删除/重命名源码文件却未同步索引，收尾前精准提醒一次（按指纹去重防死循环）。
 * - --mode skill-nudge  (PreToolUse: edit/write)
 *     同会话首次修改 .md 或 .css/.html 时，分别轻唤醒 doc-discipline / web-ui-design 规范，之后毫秒级放行。
 * - --mode ask-bridge   (PreToolUse: ask_question|AskUserQuestion)
 *     透明接管 CLI 内置提问工具，通过本地网关 /_internal/ask (asyncOnly) 直接在 Kim OS 网页端真实弹出交互卡片。
 * - --mode progress-nudge (PostInvocation)
 *     反重力内核纯 3 分钟定时催报钩子：满 3 分钟由网关下发同一条定时汇报提醒并注入 injectSteps。
 * - --mode reply-skill  (Stop)
 *     收尾前读取类技能（如 plain-language-reply）兜底检查：多步任务准备结束却漏读时自动补注规范全文（每轮最多 1 次）。
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { postInternalJson } from '../lib/internal-client.mjs';
import { normalizeAskPayload } from '../lib/session-ask.mjs';
import { parsePort } from '../lib/util.mjs';

const STATE_DIR = path.join(os.tmpdir(), 'agy-skill-hooks-state');
const STATE_TTL_MS = 24 * 60 * 60 * 1000;

const SHELL_TOOL_RE = /(run_command|bash|shell|terminal|exec|command)/i;
const EDIT_TOOL_RE = /(edit|write|replace|patch|create_file|multi_replace)/i;
const NATIVE_ASK_TOOL_RE = /^(?:default_api:)?(?:ask_question|AskUserQuestion)$/i;
const GIT_COMMIT_PUSH_RE = /\bgit\b[^\n;|&]*\b(commit|push)\b/i;

const SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[^/]+)?|settings\.json(?:\.bak)?|\.keystore\.dpapi|\.internal-token|oauth_creds\.json|antigravity-oauth-token|id_rsa|id_ed25519|\.git-credentials|\.npmrc|[^/]+\.(?:pem|key|p12|pfx))$/i;

const SECRET_VALUE_PATTERNS = [
  { label: '私钥区块', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/ },
  { label: 'OpenAI / 通用 SK 密钥', re: /\bsk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{24,}\b/ },
  { label: 'GitHub 令牌', re: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|gho_[A-Za-z0-9]{30,})\b/ },
  { label: 'Google API Key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: 'AWS AccessKey', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: '阿里云 AccessKey', re: /\bLTAI[0-9A-Za-z]{16,24}\b/ },
  { label: '硬编码令牌/密钥赋值', re: /\b(?:GITEE_TOKEN|ACCESS_KEY_SECRET|OPENAI_API_KEY|ANTHROPIC_API_KEY|MINIMAX_API_KEY|DEEPSEEK_API_KEY)\s*[:=]\s*['"]?[A-Za-z0-9_./+-]{20,}['"]?/i },
];

const PLACEHOLDER_RE = /(example|sample|dummy|placeholder|your[_-]|changeme|test[_-]?key|xxxx|1234567890|fake[_-]?)/i;

const INDEXED_SOURCE_RE = /^(?:(?:lib|web|public|tools|skills|extensions|tests)\/.+|[^/]+\.(?:mjs|js|cjs|ps1|sh))$/i;
const IGNORED_INDEX_RE = /^(?:data|node_modules|\.git|tmp|temp|dist|build)\//i;

function parseMode(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mode' && argv[i + 1]) return String(argv[i + 1]).trim();
  }
  return '';
}

function done(obj, exitCode = 0, stderrText = '') {
  if (stderrText) process.stderr.write(String(stderrText));
  if (exitCode === 0) process.stdout.write(JSON.stringify(obj || {}));
  process.exit(exitCode);
}

function sanitizeKey(raw) {
  return String(raw || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'default';
}

function readConvState(convKey) {
  const filePath = path.join(STATE_DIR, `${sanitizeKey(convKey)}.json`);
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch { /* ignore */ }
  return { nudged: {}, indexSig: '', updatedAt: 0 };
}

function writeConvState(convKey, st) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const filePath = path.join(STATE_DIR, `${sanitizeKey(convKey)}.json`);
    fs.writeFileSync(filePath, JSON.stringify({ ...st, updatedAt: Date.now() }), 'utf8');
    // 轻量清理过期状态文件
    const now = Date.now();
    for (const fn of fs.readdirSync(STATE_DIR)) {
      const abs = path.join(STATE_DIR, fn);
      try {
        const stat = fs.statSync(abs);
        if (now - Number(stat.mtimeMs || 0) > STATE_TTL_MS) fs.unlinkSync(abs);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function extractField(input, keys) {
  const containers = [input, input?.toolInput, input?.tool_input, input?.arguments, input?.input];
  for (const obj of containers) {
    if (!obj || typeof obj !== 'object') continue;
    for (const k of keys) {
      if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
    }
  }
  return '';
}

function runGitSync(cwd, args, maxBuffer = 1024 * 1024) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 2500,
      maxBuffer,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
}

function scanDiffRawForSecrets(diffRaw, findings, fallbackFile = '改动') {
  let curFile = '';
  for (const line of String(diffRaw || '').split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      curFile = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const body = line.slice(1);
    if (!body.trim() || PLACEHOLDER_RE.test(body)) continue;
    for (const rule of SECRET_VALUE_PATTERNS) {
      if (rule.re.test(body)) {
        findings.push(`${rule.label}（位于 ${curFile || fallbackFile}）`);
        break;
      }
    }
    if (findings.length >= 6) break;
  }
}

function commandCommitsUnstaged(cmd) {
  const s = String(cmd || '');
  if (!/\bgit\b[^\n;|&]*\bcommit\b/i.test(s)) return false;
  if (/\bcommit\b[^\n;|&]*(?:\s--all\b|\s--include\b|\s-[A-Za-z]*[ai][A-Za-z]*\b)/i.test(s)) return true;
  if (/\bcommit\b[^\n;|&]*\s--\s+\S/.test(s)) return true;
  return false;
}

function scanGitStagedForSecrets(cwd, { includeUnstaged = false } = {}) {
  const findings = [];
  const nameArgs = includeUnstaged
    ? ['diff', 'HEAD', '--name-only', '-z', '--diff-filter=ACMR']
    : ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'];
  const stagedFilesRaw = runGitSync(cwd, nameArgs);
  const stagedFiles = stagedFilesRaw.split('\0').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
  for (const rel of stagedFiles) {
    if (SENSITIVE_FILE_RE.test(rel)) {
      findings.push(`敏感文件：${rel}`);
    }
  }
  if (stagedFiles.length > 0 && findings.length < 6) {
    const diffArgs = includeUnstaged
      ? ['diff', 'HEAD', '--unified=0', '--no-color']
      : ['diff', '--cached', '--unified=0', '--no-color'];
    const diffRaw = runGitSync(cwd, diffArgs, 2 * 1024 * 1024);
    scanDiffRawForSecrets(diffRaw, findings, includeUnstaged ? '待提交改动' : '暂存改动');
  }
  return [...new Set(findings)];
}

function handleSecretGuard(input, cwd) {
  const toolName = String(input?.toolName || input?.tool_name || input?.name || '').trim();
  if (toolName && !SHELL_TOOL_RE.test(toolName)) return {};
  const cmd = extractField(input, ['CommandLine', 'command', 'cmd', 'script']);
  if (!cmd || !GIT_COMMIT_PUSH_RE.test(cmd)) return {};

  const findings = scanGitStagedForSecrets(cwd, { includeUnstaged: commandCommitsUnstaged(cmd) });
  if (!findings.length) return {};

  const reason = `[agy-secret-guard 拦截] 待提交改动疑似包含敏感凭据或密钥，已阻止本次提交/推送：\n- ${findings.join('\n- ')}\n请先清理敏感内容并从 git 暂存区移除（git reset HEAD <文件>）后再提交。`;
  return {
    decision: 'block',
    reason,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
    injectSteps: [{
      systemMessage: { systemMessage: reason },
    }],
  };
}

function checkModuleIndexDrift(cwd) {
  const indexPath = path.join(cwd, 'MODULE_INDEX.md');
  if (!fs.existsSync(indexPath)) return { needSync: false, files: [] };
  // 使用 -z 避免中文/非 ASCII 路径被 git 八进制转义乱码
  const statusRaw = runGitSync(cwd, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall']);
  if (!statusRaw) return { needSync: false, files: [] };

  let indexTouched = false;
  const structuralFiles = [];
  const parts = statusRaw.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const rawLine = parts[i];
    if (!rawLine || rawLine.length < 4) continue;
    const code = rawLine.slice(0, 2);
    const rel = rawLine.slice(3).replace(/\\/g, '/').trim();
    if (code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C') {
      i += 1;
    }
    if (!rel) continue;
    if (rel === 'MODULE_INDEX.md') {
      indexTouched = true;
      continue;
    }
    if (IGNORED_INDEX_RE.test(rel) || !INDEXED_SOURCE_RE.test(rel)) continue;
    if (code === '??' || /[ADR]/.test(code)) {
      structuralFiles.push(rel);
    }
  }
  if (indexTouched || !structuralFiles.length) {
    return { needSync: false, files: [] };
  }
  return { needSync: true, files: structuralFiles.sort() };
}

function handleModuleIndexStop(input, cwd) {
  if (input?.stopHookActive === true || input?.stop_hook_active === true) return {};
  const drift = checkModuleIndexDrift(cwd);
  if (!drift.needSync) return {};
  const convId = String(input?.conversationId || input?.sessionId || input?.session_id || path.basename(cwd) || 'default').trim();
  const sig = crypto.createHash('sha1').update(`${cwd}|${drift.files.join(',')}`).digest('hex').slice(0, 16);
  const st = readConvState(convId);
  if (st.indexSig === sig) return {};
  st.indexSig = sig;
  writeConvState(convId, st);

  const preview = drift.files.slice(0, 6).join('、') + (drift.files.length > 6 ? ` 等 ${drift.files.length} 个文件` : '');
  const note =
    `[agy-module-index-check 钩子] 检测到本工作区有新增/删除/重命名源码文件（${preview}），但 MODULE_INDEX.md 尚未更新。`
    + '请核对是否需要同步更新 MODULE_INDEX.md，若确属临时文件可直接忽略并结束。';
  return {
    stopBlockReason: note,
    hookSpecificOutput: { additionalContext: note },
    injectSteps: [{ systemMessage: { systemMessage: note } }],
  };
}

function handleSkillNudge(input, cwd) {
  const toolName = String(input?.toolName || input?.tool_name || input?.name || '').trim();
  if (toolName && !EDIT_TOOL_RE.test(toolName)) return {};
  const targetPath = extractField(input, ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'target_file', 'filename']);
  if (!targetPath) return {};

  const norm = targetPath.replace(/\\/g, '/');
  const base = path.basename(norm);
  const convId = String(input?.conversationId || input?.sessionId || input?.session_id || path.basename(cwd) || 'default').trim();
  const st = readConvState(convId);
  if (!st.nudged || typeof st.nudged !== 'object') st.nudged = {};

  if (/\.md$/i.test(base) && base.toUpperCase() !== 'MODULE_INDEX.MD' && !st.nudged['doc-discipline']) {
    st.nudged['doc-discipline'] = Date.now();
    writeConvState(convId, st);
    const note = '[agy-skill-nudge 钩子] 你正在新建或修改 Markdown 文档。如尚未阅读，请遵循 doc-discipline 技能规范（勿私自新建冗余文档，保持简洁准确）。';
    return {
      hookSpecificOutput: { additionalContext: note },
      injectSteps: [{ systemMessage: { systemMessage: note } }],
    };
  }

  if (/\.(css|scss|less|html?)$/i.test(base) && !st.nudged['web-ui-design']) {
    st.nudged['web-ui-design'] = Date.now();
    writeConvState(convId, st);
    const note = '[agy-skill-nudge 钩子] 你正在修改网页界面/样式文件。局部小修（改文案/调间距/修小 bug）直接遵循核心铁律即可（纯白底配浅阴影、黑白灰三色、悬停无底块只加黑、输入框零灰字注释），不必读取全文；仅新建页面/弹窗/组件或整块视觉重构时再读 web-ui-design/SKILL.md。';
    return {
      hookSpecificOutput: { additionalContext: note },
      injectSteps: [{ systemMessage: { systemMessage: note } }],
    };
  }

  return {};
}

export async function handleAskBridge(input, cwd, { port = 7791, postAsk = null } = {}) {
  const toolName = String(input?.toolName || input?.tool_name || input?.name || '').trim();
  if (toolName && !NATIVE_ASK_TOOL_RE.test(toolName)) return {};
  const rawArgs = input?.toolInput || input?.tool_input || input?.arguments || input?.input || input || {};
  const normalized = normalizeAskPayload(rawArgs);
  const validQuestions = normalized.questions.filter((q) => q && q.question);
  if (!validQuestions.length) return {};

  const session = String(input?.conversationId || input?.sessionId || input?.session_id || process.env.AGY_SESSION_ID || '').trim();
  const payload = {
    ...(session ? { session } : {}),
    cwd,
    ppid: process.ppid,
    questions: validQuestions,
    asyncOnly: true,
  };
  const send = typeof postAsk === 'function'
    ? postAsk
    : (body) => postInternalJson({ port, apiPath: '/_internal/ask', payload: body, timeoutMs: 3500 });

  let dispatched = false;
  try {
    let res = await send(payload);
    // 若 CLI conversationId 尚未绑定或与面板 ID 不匹配，退回按 cwd/ppid 解析当前活跃会话重试一次
    if (!res?.ok && session) {
      const { session: _drop, ...fallbackPayload } = payload;
      res = await send(fallbackPayload);
    }
    dispatched = Boolean(res?.ok);
  } catch {
    dispatched = false;
  }

  const reason = dispatched
    ? '[Kim OS] 已自动将你的提问转换为网页端真实交互卡片并保持打开。请直接结束本回合（不要重复输出选项列表），用户提交后系统会自动把答案续发给你。'
    : '[Kim OS] 无头网页模式不支持 CLI 内置 ask_question，请调用 agy-ask MCP 的 ask_user 工具弹出交互卡片。';
  return {
    decision: 'block',
    reason,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
    injectSteps: [{
      systemMessage: { systemMessage: reason },
    }],
  };
}

export async function handleProgressNudge(input, cwd, { port = 7791, postCheck = null } = {}) {
  const session = String(input?.conversationId || input?.sessionId || input?.session_id || process.env.AGY_SESSION_ID || '').trim();
  const payload = {
    ...(session ? { session } : {}),
    cwd,
    ppid: process.ppid,
  };
  const send = typeof postCheck === 'function'
    ? postCheck
    : (body) => postInternalJson({ port, apiPath: '/_internal/nudge-check', payload: body, timeoutMs: 2500 });
  try {
    const res = await send(payload);
    if (res?.nudge && res?.text) {
      return {
        injectSteps: [{ systemMessage: { systemMessage: String(res.text) } }],
      };
    }
  } catch { /* fail-open */ }
  return {};
}

export async function handleReplySkillStop(input, cwd, { port = 7791, postCheck = null } = {}) {
  if (input?.stopHookActive === true || input?.stop_hook_active === true) return {};
  const session = String(input?.conversationId || input?.sessionId || input?.session_id || process.env.AGY_SESSION_ID || '').trim();
  const payload = {
    ...(session ? { session } : {}),
    cwd,
    ppid: process.ppid,
  };
  const send = typeof postCheck === 'function'
    ? postCheck
    : (body) => postInternalJson({ port, apiPath: '/_internal/reply-skill-check', payload: body, timeoutMs: 2500 });
  try {
    const res = await send(payload);
    if (res?.block && res?.reason) {
      const note = String(res.reason);
      return {
        decision: 'block',
        reason: note,
        stopBlockReason: note,
        hookSpecificOutput: { additionalContext: note },
        injectSteps: [{ systemMessage: { systemMessage: note } }],
      };
    }
  } catch { /* fail-open */ }
  return {};
}

const isDirectRun = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href,
);
if (isDirectRun) {
  const isKimiMode = process.argv.includes('--kimi');
  const mode = parseMode(process.argv.slice(2));
  const port = parsePort(process.argv.slice(2)) || Number(process.env.AGY_ACP_PORT || 7791);
  const formatOut = (res) => {
    if (!isKimiMode || !res || typeof res !== 'object') {
      if (!res || typeof res !== 'object') return {};
      const { stopBlockReason: _ignored, ...rest } = res;
      return rest;
    }
    if (res.hookSpecificOutput) return { hookSpecificOutput: res.hookSpecificOutput };
    return {};
  };
  let buf = '';
  process.stdin.on('data', (c) => { buf += c.toString(); });
  process.stdin.on('end', async () => {
    try {
      let input = {};
      try { input = JSON.parse(buf || '{}'); } catch { return done({}); }
      const cwd = String(input?.cwd || process.cwd()).trim() || process.cwd();
      if (mode === 'secret-guard') return done(formatOut(handleSecretGuard(input, cwd)));
      if (mode === 'module-index') {
        const res = handleModuleIndexStop(input, cwd);
        // Kimi Code Stop 钩子只识别退出码 2 + stderr 阻断回注
        if (isKimiMode && res?.stopBlockReason) {
          return done(null, 2, res.stopBlockReason);
        }
        return done(formatOut(res));
      }
      if (mode === 'skill-nudge') return done(formatOut(handleSkillNudge(input, cwd)));
      if (mode === 'ask-bridge') return done(formatOut(await handleAskBridge(input, cwd, { port })));
      if (mode === 'progress-nudge') return done(formatOut(await handleProgressNudge(input, cwd, { port })));
      if (mode === 'reply-skill') {
        const res = await handleReplySkillStop(input, cwd, { port });
        if (isKimiMode && res?.stopBlockReason) {
          return done(null, 2, res.stopBlockReason);
        }
        return done(formatOut(res));
      }
      return done({});
    } catch {
      return done({});
    }
  });
  process.stdin.on('error', () => done({}));
}
