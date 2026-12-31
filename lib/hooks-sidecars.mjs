import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalLocalPath, isInsideRootPath } from './routes-fs-attachments.mjs';
import { writeFileAtomicSync } from './session-store.mjs';

/**
 * 官方 Antigravity CLI 生命周期钩子 (hooks.json) 与后台守护/定时任务 (sidecars) 管理器。
 *
 * 严格遵循官方规范：
 * - Hooks：全局 `~/.gemini/config/hooks.json` 与工作区 `<cwd>/.agents/hooks.json`
 *   支持事件：SessionStart / PreToolUse / PostToolUse / PreInvocation / PostInvocation / Stop
 *   其中 PreToolUse / PostToolUse 为分组结构 `[{ matcher, hooks: [{ type, command, timeout }] }]`，
 *   其余事件为扁平结构 `[{ type, command, timeout }]`。
 * - Sidecars：全局 `~/.gemini/config/sidecars/<id>/sidecar.json`（及只读扫描插件自带 sidecars）
 *   字段严格使用 snake_case（`builtin`, `command`, `args`, `restart_policy`, `display_name`, `description`）。
 */

export const VALID_HOOK_EVENTS = [
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
];

const TOOL_MATCHED_HOOK_EVENTS = new Set(['PreToolUse', 'PostToolUse']);
const VALID_RESTART_POLICIES = new Set(['always', 'on-failure', 'never']);
const VALID_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CORE_SYSTEM_HOOKS = new Set([
  'agy-ask-bridge',
  'agy-progress-nudge',
  'agy-web-notify-nudge',
]);

export const BUILTIN_ENGINEERING_HOOKS = Object.freeze({
  'agy-ui-visual-diff': {
    displayName: 'UI 改前自动快照',
    description: '修改网页界面前自动拍下改前快照，便于生成改前/改后对比图（双内核生效）',
  },
  'agy-secret-guard': {
    displayName: '提交防漏密钥门卫',
    description: 'git 提交或推送前拦截 .env、密钥文件与临时调试脚本（双内核生效）',
  },
  'agy-module-index-check': {
    displayName: '模块索引自动查漏',
    description: '回合结束时自动核对 MODULE_INDEX.md 是否遗漏新增或删改路径（双内核生效）',
  },
  'agy-skill-nudge': {
    displayName: '文档与 UI 规范按需提醒',
    description: '编辑 Markdown 文档或网页界面前自动提醒读取对应项目规范（双内核生效）',
  },
  'agy-reply-skill-check': {
    displayName: '说人话收尾规范提醒',
    description: '任务收尾汇报前提醒用通俗日常话讲清结果与变化（双内核生效）',
  },
});

export function isBuiltinEngineeringHook(name) {
  return Object.prototype.hasOwnProperty.call(BUILTIN_ENGINEERING_HOOKS, String(name || '').trim());
}

const SYSTEM_MANAGED_HOOKS = new Set([
  ...CORE_SYSTEM_HOOKS,
  ...Object.keys(BUILTIN_ENGINEERING_HOOKS),
]);
const isPluginManagedHook = (name) => /^plugin:[a-zA-Z0-9._-]+:[a-zA-Z0-9._-]+$/.test(String(name || ''));

function readJsonObjectSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false, data: {}, error: '' };
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return { exists: true, data: {}, error: '' };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: {}, error: '配置文件顶层必须是 JSON 对象' };
    }
    return { exists: true, data: parsed, error: '' };
  } catch (e) {
    return { exists: true, data: {}, error: `JSON 解析失败: ${e?.message || e}` };
  }
}

export function normalizeHookSpec(rawSpec) {
  const spec = (rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)) ? rawSpec : {};
  const enabled = spec.enabled !== false;
  const handlers = [];
  for (const evName of VALID_HOOK_EVENTS) {
    const arr = Array.isArray(spec[evName]) ? spec[evName] : [];
    if (TOOL_MATCHED_HOOK_EVENTS.has(evName)) {
      for (const grp of arr) {
        if (!grp || typeof grp !== 'object') continue;
        const matcher = String(grp.matcher ?? '*').trim() || '*';
        const inner = Array.isArray(grp.hooks) ? grp.hooks : (grp.command ? [grp] : []);
        for (const h of inner) {
          if (!h || typeof h !== 'object' || !String(h.command || '').trim()) continue;
          handlers.push({
            event: evName,
            matcher,
            type: 'command',
            command: String(h.command).trim(),
            timeout: Math.max(1, Math.min(300, Number(h.timeout || 30) || 30)),
          });
        }
      }
    } else {
      for (const h of arr) {
        if (!h || typeof h !== 'object' || !String(h.command || '').trim()) continue;
        handlers.push({
          event: evName,
          matcher: '',
          type: 'command',
          command: String(h.command).trim(),
          timeout: Math.max(1, Math.min(300, Number(h.timeout || 30) || 30)),
        });
      }
    }
  }
  return { enabled, handlers };
}

export function buildHookJsonEntry({ enabled = true, handlers = [] } = {}) {
  const out = {};
  if (enabled === false) out.enabled = false;
  const byEvent = new Map();
  for (const h of Array.isArray(handlers) ? handlers : []) {
    const ev = String(h?.event || '').trim();
    const cmd = String(h?.command || '').trim();
    if (!VALID_HOOK_EVENTS.includes(ev) || !cmd) continue;
    const timeout = Math.max(1, Math.min(300, Number(h?.timeout || 30) || 30));
    const entry = { type: 'command', command: cmd, ...(timeout !== 30 ? { timeout } : {}) };
    if (!byEvent.has(ev)) byEvent.set(ev, []);
    if (TOOL_MATCHED_HOOK_EVENTS.has(ev)) {
      const matcher = String(h?.matcher ?? '*').trim() || '*';
      const groups = byEvent.get(ev);
      let grp = groups.find((g) => g.matcher === matcher);
      if (!grp) {
        grp = { matcher, hooks: [] };
        groups.push(grp);
      }
      grp.hooks.push(entry);
    } else {
      byEvent.get(ev).push(entry);
    }
  }
  for (const ev of VALID_HOOK_EVENTS) {
    const list = byEvent.get(ev);
    if (list && list.length) out[ev] = list;
  }
  return out;
}

export function createHooksAndSidecarsService({
  homeDir = os.homedir(),
  resolveAllowedWorkspaceCwd = null,
  settings = null,
  saveSettings = null,
  onBuiltinHooksChanged = null,
} = {}) {
  const globalConfigDir = path.join(homeDir, '.gemini', 'config');
  const globalHooksPath = path.join(globalConfigDir, 'hooks.json');
  const globalSidecarsDir = path.join(globalConfigDir, 'sidecars');
  const globalPluginsDir = path.join(globalConfigDir, 'plugins');
  const sidecarDataDir = path.join(homeDir, '.gemini', 'antigravity', 'sidecar_data');

  function resolveHooksFile(scope, cwdInput) {
    if (scope === 'workspace') {
      const base = (typeof resolveAllowedWorkspaceCwd === 'function' ? resolveAllowedWorkspaceCwd(cwdInput) : '')
        || settings?.cwd
        || '';
      if (!base) return { error: '未指定有效的工作区目录' };
      return { scope: 'workspace', filePath: path.join(path.resolve(base), '.agents', 'hooks.json'), cwd: path.resolve(base) };
    }
    return { scope: 'global', filePath: globalHooksPath, cwd: '' };
  }

  function listHooks(cwdInput = '') {
    const items = [];
    const seenGlobalNames = new Set();
    const disabledBuiltin = new Set(Array.isArray(settings?.disabledBuiltinHooks) ? settings.disabledBuiltinHooks : []);
    const globalRes = readJsonObjectSafe(globalHooksPath);
    for (const [name, spec] of Object.entries(globalRes.data)) {
      seenGlobalNames.add(name);
      const norm = normalizeHookSpec(spec);
      const pluginManaged = isPluginManagedHook(name);
      const engMeta = BUILTIN_ENGINEERING_HOOKS[name] || null;
      items.push({
        name,
        ...(engMeta ? { displayName: engMeta.displayName, description: engMeta.description } : {}),
        scope: 'global',
        filePath: globalHooksPath,
        managed: SYSTEM_MANAGED_HOOKS.has(name) || pluginManaged,
        builtinToggleable: Boolean(engMeta),
        pluginManaged,
        enabled: engMeta ? (!disabledBuiltin.has(name) && norm.enabled) : norm.enabled,
        handlers: norm.handlers,
      });
    }
    // 即使本机尚未初始化 ~/.gemini/config/hooks.json（例如纯 Kimi Code 用户），也展示 5 条内置工程钩子开关
    if (settings && typeof settings === 'object') {
      for (const [name, engMeta] of Object.entries(BUILTIN_ENGINEERING_HOOKS)) {
        if (seenGlobalNames.has(name)) continue;
        items.push({
          name,
          displayName: engMeta.displayName,
          description: engMeta.description,
          scope: 'global',
          filePath: globalHooksPath,
          managed: true,
          builtinToggleable: true,
          pluginManaged: false,
          enabled: !disabledBuiltin.has(name),
          handlers: [],
        });
      }
    }

    const wsResolved = resolveHooksFile('workspace', cwdInput);
    let workspaceError = '';
    if (!wsResolved.error && wsResolved.filePath) {
      const wsRes = readJsonObjectSafe(wsResolved.filePath);
      workspaceError = wsRes.error;
      for (const [name, spec] of Object.entries(wsRes.data)) {
        const norm = normalizeHookSpec(spec);
        items.push({
          name,
          scope: 'workspace',
          filePath: wsResolved.filePath,
          managed: false,
          enabled: norm.enabled,
          handlers: norm.handlers,
        });
      }
    }

    return {
      ok: true,
      events: VALID_HOOK_EVENTS,
      globalPath: globalHooksPath,
      workspacePath: wsResolved.filePath || '',
      globalError: globalRes.error,
      workspaceError,
      hooks: items,
    };
  }

  function saveHook({ scope = 'global', cwd = '', name = '', prevName = '', enabled = true, handlers = [] } = {}) {
    const cleanName = String(name || '').trim();
    if (!VALID_SLUG_RE.test(cleanName)) {
      return { ok: false, status: 400, error: '钩子名称请使用字母/数字/连字符/下划线（1-64字符）' };
    }
    if (SYSTEM_MANAGED_HOOKS.has(cleanName) || isPluginManagedHook(cleanName)) {
      return { ok: false, status: 400, error: isPluginManagedHook(cleanName) ? '该钩子由外部插件自动管理，请到选配中心启停对应插件' : '该钩子由工作台自动管理，请到设置页对应开关调整' };
    }
    const target = resolveHooksFile(scope, cwd);
    if (target.error) return { ok: false, status: 400, error: target.error };
    const existing = readJsonObjectSafe(target.filePath);
    if (existing.error) return { ok: false, status: 400, error: existing.error };

    const entry = buildHookJsonEntry({ enabled, handlers });
    const hasAnyEvent = VALID_HOOK_EVENTS.some((ev) => Array.isArray(entry[ev]) && entry[ev].length > 0);
    if (!hasAnyEvent) {
      return { ok: false, status: 400, error: '请至少填写一条有效的触发事件与执行命令' };
    }

    const nextObj = { ...existing.data };
    const cleanPrev = String(prevName || '').trim();
    if (cleanPrev && cleanPrev !== cleanName && !SYSTEM_MANAGED_HOOKS.has(cleanPrev)) {
      delete nextObj[cleanPrev];
    }
    nextObj[cleanName] = entry;
    fs.mkdirSync(path.dirname(target.filePath), { recursive: true });
    writeFileAtomicSync(target.filePath, JSON.stringify(nextObj, null, 2) + '\n');
    return { ok: true, ...listHooks(cwd) };
  }

  function toggleHook({ scope = 'global', cwd = '', name = '', enabled = true } = {}) {
    const cleanName = String(name || '').trim();
    if (!cleanName || CORE_SYSTEM_HOOKS.has(cleanName) || isPluginManagedHook(cleanName)) {
      return { ok: false, status: 400, error: isPluginManagedHook(cleanName) ? '该钩子随外部插件自动启停，请在选配中心切换对应插件' : '无法切换该钩子' };
    }
    if (isBuiltinEngineeringHook(cleanName)) {
      if (settings && typeof settings === 'object') {
        const cur = new Set(Array.isArray(settings.disabledBuiltinHooks) ? settings.disabledBuiltinHooks : []);
        if (enabled) cur.delete(cleanName);
        else cur.add(cleanName);
        settings.disabledBuiltinHooks = [...cur];
        try { saveSettings?.(); } catch { /* ignore */ }
      }
      const existing = readJsonObjectSafe(globalHooksPath);
      if (!existing.error && existing.data[cleanName]) {
        const nextObj = { ...existing.data };
        const spec = { ...(nextObj[cleanName] || {}) };
        if (enabled) delete spec.enabled;
        else spec.enabled = false;
        nextObj[cleanName] = spec;
        writeFileAtomicSync(globalHooksPath, JSON.stringify(nextObj, null, 2) + '\n');
      }
      try { onBuiltinHooksChanged?.({ name: cleanName, enabled: Boolean(enabled) }); } catch { /* ignore */ }
      return { ok: true, ...listHooks(cwd) };
    }
    const target = resolveHooksFile(scope, cwd);
    if (target.error) return { ok: false, status: 400, error: target.error };
    const existing = readJsonObjectSafe(target.filePath);
    if (existing.error) return { ok: false, status: 400, error: existing.error };
    if (!existing.data[cleanName]) return { ok: false, status: 404, error: '找不到这个钩子' };
    const nextObj = { ...existing.data };
    const spec = { ...(nextObj[cleanName] || {}) };
    if (enabled) delete spec.enabled;
    else spec.enabled = false;
    nextObj[cleanName] = spec;
    writeFileAtomicSync(target.filePath, JSON.stringify(nextObj, null, 2) + '\n');
    return { ok: true, ...listHooks(cwd) };
  }

  function deleteHook({ scope = 'global', cwd = '', name = '' } = {}) {
    const cleanName = String(name || '').trim();
    if (!cleanName) return { ok: false, status: 400, error: '缺少钩子名称' };
    if (SYSTEM_MANAGED_HOOKS.has(cleanName) || isPluginManagedHook(cleanName)) {
      return { ok: false, status: 400, error: isPluginManagedHook(cleanName) ? '该钩子由外部插件管理，禁用或移除插件后会自动清理' : '系统内置提醒钩子不可在此删除' };
    }
    const target = resolveHooksFile(scope, cwd);
    if (target.error) return { ok: false, status: 400, error: target.error };
    const existing = readJsonObjectSafe(target.filePath);
    if (existing.error) return { ok: false, status: 400, error: existing.error };
    if (!Object.prototype.hasOwnProperty.call(existing.data, cleanName)) {
      return { ok: false, status: 404, error: '找不到这个钩子' };
    }
    const nextObj = { ...existing.data };
    delete nextObj[cleanName];
    writeFileAtomicSync(target.filePath, JSON.stringify(nextObj, null, 2) + '\n');
    return { ok: true, ...listHooks(cwd) };
  }

  function readSidecarLogTail(id) {
    let fd = -1;
    try {
      const logDir = path.join(sidecarDataDir, id, 'logs');
      if (!fs.existsSync(logDir)) return '';
      const files = fs.readdirSync(logDir)
        .map((f) => ({ f, p: path.join(logDir, f), m: fs.statSync(path.join(logDir, f)).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      if (!files.length) return '';
      const filePath = files[0].p;
      const size = Math.max(0, Number(fs.statSync(filePath).size || 0));
      if (!size) return '';
      // 仅读取文件尾部最多 64KB，避免 20MB 大日志文件整文件 readFileSync 拖高内存
      const tailBytes = Math.min(size, 64 * 1024);
      const buf = Buffer.allocUnsafe(tailBytes);
      fd = fs.openSync(filePath, 'r');
      const n = fs.readSync(fd, buf, 0, tailBytes, size - tailBytes);
      return buf.subarray(0, Math.max(0, n)).toString('utf8').slice(-600).trim();
    } catch {
      return '';
    } finally {
      if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    }
  }

  function parseSidecarFile(id, filePath, { readonly = false, source = 'user' } = {}) {
    const res = readJsonObjectSafe(filePath);
    if (!res.exists || res.error) return null;
    const d = res.data;
    const isSchedule = String(d.builtin || '').trim() === 'schedule';
    const rawArgs = Array.isArray(d.args) ? d.args.map(String) : [];
    let cron = '';
    let timezone = '';
    let prompt = '';
    if (isSchedule) {
      const first = String(rawArgs[0] || '').trim();
      const tzMatch = first.match(/^(?:CRON_TZ|TZ)=([^\s]+)\s+(.+)$/);
      if (tzMatch) {
        timezone = tzMatch[1];
        cron = tzMatch[2].trim();
      } else {
        cron = first;
      }
      const ddIdx = rawArgs.indexOf('--');
      if (ddIdx >= 0 && ddIdx + 1 < rawArgs.length) {
        prompt = rawArgs.slice(ddIdx + 1).join(' ');
      }
    }
    return {
      id,
      displayName: String(d.display_name || id).trim(),
      description: String(d.description || '').trim(),
      kind: isSchedule ? 'schedule' : 'command',
      builtin: String(d.builtin || '').trim(),
      command: String(d.command || '').trim(),
      args: rawArgs,
      cron,
      timezone: timezone || 'Asia/Shanghai',
      prompt,
      restartPolicy: VALID_RESTART_POLICIES.has(String(d.restart_policy || '')) ? String(d.restart_policy) : 'always',
      readonly,
      source,
      filePath,
      logTail: readSidecarLogTail(id),
    };
  }

  function listSidecars() {
    const items = [];
    if (fs.existsSync(globalSidecarsDir)) {
      let ents = [];
      try { ents = fs.readdirSync(globalSidecarsDir, { withFileTypes: true }); } catch { ents = []; }
      for (const ent of ents) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const f = path.join(globalSidecarsDir, ent.name, 'sidecar.json');
        const parsed = parseSidecarFile(ent.name, f, { readonly: false, source: 'user' });
        if (parsed) items.push(parsed);
      }
    }
    if (fs.existsSync(globalPluginsDir)) {
      let plugs = [];
      try { plugs = fs.readdirSync(globalPluginsDir, { withFileTypes: true }); } catch { plugs = []; }
      for (const pEnt of plugs) {
        if (!pEnt.isDirectory()) continue;
        const scDir = path.join(globalPluginsDir, pEnt.name, 'sidecars');
        if (!fs.existsSync(scDir)) continue;
        let scEnts = [];
        try { scEnts = fs.readdirSync(scDir, { withFileTypes: true }); } catch { scEnts = []; }
        for (const sEnt of scEnts) {
          if (!sEnt.isDirectory()) continue;
          const f = path.join(scDir, sEnt.name, 'sidecar.json');
          const parsed = parseSidecarFile(`${pEnt.name}/${sEnt.name}`, f, { readonly: true, source: pEnt.name });
          if (parsed) items.push(parsed);
        }
      }
    }
    items.sort((a, b) => a.id.localeCompare(b.id));
    return {
      ok: true,
      sidecarsDir: globalSidecarsDir,
      sidecars: items,
    };
  }

  function saveSidecar({
    id = '',
    kind = 'schedule',
    displayName = '',
    description = '',
    cron = '',
    timezone = 'Asia/Shanghai',
    prompt = '',
    command = '',
    args = [],
    restartPolicy = 'always',
  } = {}) {
    const cleanId = String(id || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    if (!VALID_SLUG_RE.test(cleanId)) {
      return { ok: false, status: 400, error: '请填写英文/数字任务标识（如 daily-check）' };
    }
    const cleanDisplay = String(displayName || cleanId).trim().slice(0, 80) || cleanId;
    const cleanDesc = String(description || '').trim().slice(0, 300);
    const policy = VALID_RESTART_POLICIES.has(String(restartPolicy)) ? String(restartPolicy) : 'always';

    let payload = null;
    if (kind === 'schedule') {
      const cleanCron = String(cron || '').trim();
      const cleanPrompt = String(prompt || '').trim();
      if (!cleanCron || cleanCron.split(/\s+/).length < 5) {
        return { ok: false, status: 400, error: '请填写标准 5 段 Cron 表达式（例如 0 9 * * * 表示每天 9 点）' };
      }
      if (!cleanPrompt) {
        return { ok: false, status: 400, error: '请填写定时触发时交给智能体执行的任务内容' };
      }
      const tz = String(timezone || 'Asia/Shanghai').trim().replace(/\s+/g, '') || 'Asia/Shanghai';
      const scheduleExpr = /^(?:CRON_TZ|TZ)=/.test(cleanCron) ? cleanCron : `CRON_TZ=${tz} ${cleanCron}`;
      payload = {
        builtin: 'schedule',
        args: [scheduleExpr, 'agentapi', 'new-conversation', '--', cleanPrompt],
        restart_policy: 'always',
        display_name: cleanDisplay,
        ...(cleanDesc ? { description: cleanDesc } : {}),
      };
    } else {
      const cleanCmd = String(command || '').trim();
      if (!cleanCmd) return { ok: false, status: 400, error: '请填写后台守护进程的启动命令' };
      const argList = Array.isArray(args)
        ? args.map((x) => String(x || '').trim()).filter(Boolean)
        : String(args || '').trim().split(/\s+/).filter(Boolean);
      payload = {
        command: cleanCmd,
        args: argList,
        restart_policy: policy,
        display_name: cleanDisplay,
        ...(cleanDesc ? { description: cleanDesc } : {}),
      };
    }

    fs.mkdirSync(globalSidecarsDir, { recursive: true });
    const dir = path.resolve(globalSidecarsDir, cleanId);
    if (!isInsideRootPath(dir, path.resolve(globalSidecarsDir))) {
      return { ok: false, status: 400, error: '非法的 Sidecar 标识' };
    }
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'sidecar.json');
    writeFileAtomicSync(filePath, JSON.stringify(payload, null, 2) + '\n');
    return { ok: true, id: cleanId, filePath, ...listSidecars() };
  }

  function deleteSidecar(id) {
    const cleanId = String(id || '').trim();
    if (!VALID_SLUG_RE.test(cleanId)) {
      return { ok: false, status: 400, error: '非法的 Sidecar 标识' };
    }
    const rootCanon = canonicalLocalPath(globalSidecarsDir);
    const targetDir = canonicalLocalPath(path.join(globalSidecarsDir, cleanId));
    if (!isInsideRootPath(targetDir, rootCanon)) {
      return { ok: false, status: 400, error: '目标不在允许管理的 Sidecars 目录内' };
    }
    if (!fs.existsSync(targetDir)) {
      return { ok: false, status: 404, error: '找不到该 Sidecar 配置' };
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
    return { ok: true, ...listSidecars() };
  }

  return {
    listHooks,
    saveHook,
    toggleHook,
    deleteHook,
    listSidecars,
    saveSidecar,
    deleteSidecar,
  };
}
