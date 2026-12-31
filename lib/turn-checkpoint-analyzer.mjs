import path from 'node:path';
import { resolveRealPath } from './fs-attachment-utils.mjs';

export function isInsideBase(targetPath, baseDir) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

const MUTATING_TOOL_KINDS = new Set(['edit', 'write', 'create', 'delete', 'move', 'rename', 'patch']);
const READONLY_TOOL_KINDS = new Set(['read', 'search', 'think', 'fetch', 'switch_mode']);
const READONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'rev-list',
  'ls-files', 'ls-tree', 'blame', 'grep', 'describe', 'shortlog',
  'cat-file', 'name-rev', 'merge-base', 'count-objects', 'branch', 'tag', 'remote',
]);
const READONLY_SHELL_VERBS = new Set([
  'get-childitem', 'gci', 'ls', 'dir',
  'get-content', 'gc', 'cat', 'type', 'head', 'tail',
  'select-string', 'sls', 'grep', 'egrep', 'fgrep', 'rg', 'findstr',
  'measure-object', 'measure', 'group-object', 'group',
  'sort-object', 'sort', 'select-object', 'select',
  'format-table', 'ft', 'format-list', 'fl', 'where-object', 'where',
  'out-string', 'convertto-json', 'convertfrom-json', 'get-filehash',
  'pwd', 'get-location', 'gl', 'echo', 'write-output',
  'wc', 'stat', 'file', 'which', 'where.exe', 'get-command', 'gcm',
  'get-item', 'gi', 'test-path', 'resolve-path',
  'du', 'df', 'uname', 'whoami', 'hostname', 'date', 'get-date',
  'tree', 'diff', 'cmp', 'comm', 'uniq', 'cut', 'tr',
  'get-process', 'gps', 'ps', 'get-nettcpconnection', 'netstat', 'tasklist',
  'test-netconnection', 'tnc', 'get-service', 'get-itemproperty',
  'format-wide', 'out-null', 'write-host', 'find', 'rg.exe', 'findstr.exe',
]);
const READONLY_GITEE_ACTIONS = new Set([
  'status', 'me', 'repos', 'repo', 'branches', 'tree', 'file',
  'issues', 'prs', 'pr_detail', 'get', 'list', 'read', 'search', 'raw',
]);
// Read-only / UI / orchestration tools that never write workspace files on their own.
// Subagent runs are inspected recursively via their nested events; file-writing tools
// (flow_generate, office_*, gitee_clone, run_command, ...) stay unscoped unless verified read-only.
const NON_MUTATING_TOOL_NAMES = new Set([
  'read_file', 'view_file', 'list_dir', 'search_files', 'grep_search', 'find_by_name',
  'list_resources', 'read_resource', 'command_status',
  'read', 'glob', 'grep', 'ls', 'readmediafile', 'settodolist', 'todolist', 'todowrite',
  'task', 'tasklist', 'taskoutput', 'waitfor', 'skill', 'agent',
  'web_search', 'search_web', 'websearch', 'fetch_url', 'fetchurl', 'webfetch', 'read_url',
  'ask_user', 'ask_question', 'askuserquestion', 'notify_user', 'exit_plan_mode', 'enter_plan_mode',
  'update_steps', 'schedule', 'manage_task', 'send_message', 'define_subagent', 'manage_subagents',
  'subagent_run', 'invoke_subagent',
  'flow_status', 'flow_inspect', 'gemini_status', 'gemini_inspect',
  'tool_search', 'mcp_tool_search', 'read_session',
]);

function extractShellCommandText(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const raw = ev.rawInput ?? ev.toolCall?.rawInput;
  let obj = raw;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try { obj = JSON.parse(raw); } catch { obj = null; }
  }
  if (obj && typeof obj === 'object') {
    for (const k of ['CommandLine', 'commandLine', 'command', 'Command', 'cmd', 'script']) {
      if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
    }
  }
  const title = String(ev.title || ev.toolCall?.title || '').trim();
  if (!title || /^(?:run_command|bash|sh|shell|powershell|pwsh|cmd|execute|terminal)$/i.test(title)) return '';
  return title.replace(/^(?:bash|sh|shell|powershell|pwsh|cmd|run_command)\s*:\s*/i, '').trim();
}

function splitShellSegments(cmd) {
  const segments = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    const next = cmd[i + 1] || '';
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && next) { cur += next; i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    // Fail closed on command substitution, backticks, or output redirection (allow 2>&1 only)
    if (ch === '`' || (ch === '$' && next === '(')) return null;
    if (ch === '>') {
      if (cur.endsWith('2') && next === '&' && cmd[i + 2] === '1') {
        cur += '>&1';
        i += 2;
        continue;
      }
      return null;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeSimpleShellSegment(seg) {
  const tokens = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    const next = seg[i + 1] || '';
    if (quote) {
      if (ch === '\\' && quote === '"' && next) { cur += next; i += 1; continue; }
      if (ch === quote) { quote = ''; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function isReadOnlyGitCommand(tokens) {
  let idx = 1;
  while (idx < tokens.length) {
    const tk = tokens[idx];
    if (tk === '-C' || tk === '-c' || tk === '--git-dir' || tk === '--work-tree') { idx += 2; continue; }
    if (tk.startsWith('-')) { idx += 1; continue; }
    break;
  }
  const sub = String(tokens[idx] || '').toLowerCase();
  if (!READONLY_GIT_SUBCOMMANDS.has(sub)) return false;
  const rest = tokens.slice(idx + 1);
  // 任何把 diff/show/log 输出写到磁盘文件的参数均视为写操作
  for (const a of rest) {
    const lowA = String(a || '').toLowerCase();
    if (lowA === '--output' || lowA.startsWith('--output=')) return false;
  }
  if (sub === 'branch') {
    // Only allow listing/inspecting flags (never create/delete/rename/copy branches)
    for (const a of rest) {
      if (!/^-(?:a|r|v|vv|l|-all|-remotes|-list|-show-current|-contains|-no-contains|-merged|-no-merged|-sort=.*)$/.test(a)) {
        return false;
      }
    }
  } else if (sub === 'tag') {
    for (const a of rest) {
      if (!/^-(?:l|n\d*|-list|-contains|-merged|-sort=.*)$/.test(a)) return false;
    }
  } else if (sub === 'remote') {
    if (rest.length === 0) return true;
    const sub2 = String(rest[0] || '').toLowerCase();
    return sub2 === '-v' || sub2 === '--verbose' || sub2 === 'show' || sub2 === 'get-url';
  }
  return true;
}

function isReadOnlyHttpCommand(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const tk = String(tokens[i] || '');
    const low = tk.toLowerCase();
    if (
      low === '-o' || low === '--output' || low === '-outfile' || low === '-o:'
      || low === '-d' || low === '--data' || low === '--data-raw' || low === '--data-binary' || low === '--data-urlencode'
      || low === '-f' || low === '--form' || low === '-t' || low === '--upload-file' || low === '-body'
      || low === '--remote-name' || tk === '-O'
      || low.startsWith('--output=') || low.startsWith('-outfile:')
    ) {
      return false;
    }
    if (low === '-x' || low === '--request' || low === '-method') {
      const m = String(tokens[i + 1] || '').toUpperCase();
      if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS') return false;
      i += 1;
    }
  }
  return true;
}

export function isReadOnlyShellCommand(rawCommand) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd) return false;
  const segments = splitShellSegments(cmd);
  if (!segments || !segments.length) return false;
  for (const seg of segments) {
    const tokens = tokenizeSimpleShellSegment(seg);
    if (!tokens.length) continue;
    const verb = String(tokens[0] || '').toLowerCase();
    if (verb === 'git' || verb === 'git.exe') {
      if (!isReadOnlyGitCommand(tokens)) return false;
      continue;
    }
    if (verb === 'curl' || verb === 'curl.exe' || verb === 'invoke-webrequest' || verb === 'iwr' || verb === 'invoke-restmethod' || verb === 'irm') {
      if (!isReadOnlyHttpCommand(tokens)) return false;
      continue;
    }
    if (verb === 'where-object' || verb === 'where' || verb === 'foreach-object' || verb === '%') {
      // Disallow scriptblocks with write cmdlets, .NET static/file writes, or side-effect calls
      if (/\b(?:set-content|add-content|out-file|new-item|remove-item|move-item|copy-item|rename-item|clear-content|invoke-|iex|start-process|stop-process)\b|\[[a-z0-9_.]+\]\s*::|::\s*(?:write|append|create|delete|move|copy)|\.delete\s*\(/i.test(seg)) {
        return false;
      }
      continue;
    }
    if (verb === 'find') {
      for (let i = 1; i < tokens.length; i += 1) {
        const low = String(tokens[i] || '').toLowerCase();
        if (low === '-delete' || low === '-exec' || low === '-execdir' || low === '-ok' || low === '-okdir'
          || low === '-fprint' || low === '-fprint0' || low === '-fprintf' || low === '-fls') {
          return false;
        }
      }
      continue;
    }
    if (verb === 'sort') {
      for (let i = 1; i < tokens.length; i += 1) {
        const low = String(tokens[i] || '').toLowerCase();
        if (low === '-o' || low === '--output' || low.startsWith('--output=') || (low.startsWith('-o') && low.length > 2)) {
          return false;
        }
      }
      continue;
    }
    if (!READONLY_SHELL_VERBS.has(verb)) return false;
  }
  return true;
}

/**
 * Extract concrete workspace file paths referenced by a mutating shell command
 * (e.g. Remove-Item / rm / del / Move-Item / Set-Content / git rm / redirections)
 * so cross-session ownership is claimed IMMEDIATELY when the command starts.
 */
export function extractShellMutatedPaths(rawCommand, baseDir) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd || !baseDir || isReadOnlyShellCommand(cmd)) return [];
  const baseAbs = resolveRealPath(String(baseDir));
  const out = [];
  const seen = new Set();
  const tryAdd = (rawToken) => {
    let cand = String(rawToken || '').trim().replace(/^['"`]+|['"`]+$/g, '');
    if (!cand || cand.startsWith('-') || /^https?:\/\//i.test(cand)) return;
    if (/^[a-z0-9_-]+=/i.test(cand) && !/^[a-z]:[\\/]/i.test(cand)) return;
    if (!/[\\/]/.test(cand) && !/\.[a-z0-9]{1,8}$/i.test(cand)) return;
    const abs = path.isAbsolute(cand) ? resolveRealPath(cand) : resolveRealPath(path.resolve(baseAbs, cand));
    if (!isInsideBase(abs, baseAbs)) return;
    if (abs === baseAbs) return;
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(abs);
  };
  // Collect quoted literals and whitespace-delimited path-like tokens across the command
  for (const m of cmd.matchAll(/'([^'\r\n]+)'|"([^"\r\n]+)"/g)) {
    tryAdd(m[1] || m[2] || '');
  }
  const unquoted = cmd.replace(/'[^'\r\n]*'|"[^"\r\n]*"/g, ' ');
  for (const tok of unquoted.split(/[\s;|&><]+/)) {
    tryAdd(tok);
  }
  return out;
}

function parseToolRawInputObj(ev) {
  const raw = ev?.rawInput ?? ev?.toolCall?.rawInput;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return null;
}

function classifyMcpToolCall(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return { readOnly: false, targetPath: '' };
  const server = String(rawObj.server || rawObj.ServerName || '').trim().toLowerCase();
  const tool = String(rawObj.tool || rawObj.ToolName || '').trim().toLowerCase();
  const args = (rawObj.arguments && typeof rawObj.arguments === 'object')
    ? rawObj.arguments
    : ((rawObj.Arguments && typeof rawObj.Arguments === 'object') ? rawObj.Arguments : {});
  if (!tool) return { readOnly: false, targetPath: '' };
  if (server === 'chrome-devtools' || /devtools/i.test(server)) {
    const fp = String(args.filePath || args.file_path || '').trim();
    return fp ? { readOnly: false, targetPath: fp } : { readOnly: true, targetPath: '' };
  }
  if (tool === 'gitee_repo') {
    const act = String(args.action || 'status').trim().toLowerCase();
    if (act === 'api') {
      const m = String(args.method || 'GET').trim().toUpperCase();
      return { readOnly: m === 'GET' || m === 'HEAD', targetPath: '' };
    }
    return { readOnly: READONLY_GITEE_ACTIONS.has(act), targetPath: '' };
  }
  if (tool === 'office_get_status' || /^(?:get_|list_|read_|search_|inspect_|status|health|check_)/i.test(tool)) {
    return { readOnly: true, targetPath: '' };
  }
  return { readOnly: false, targetPath: '' };
}

function normalizeToolNameForCheckpoint(rawTitle) {
  let t = String(rawTitle || '').trim().toLowerCase();
  if (!t) return '';
  // Antigravity ACP format: "Run manage_task", "Run ask_user"
  t = t.replace(/^run\s+(?=[a-z0-9_.:-]+$)/i, '');
  // MCP prefixed names:
  // - Double-underscore style: "mcp__agy_ask__subagent_run", "mcp__agy-ask_109fd543__ask_user"
  // - Single-underscore hashed style: "mcp_agy-ask_5bee8ed5_notify_user"
  if (/^mcp__/.test(t)) {
    t = t.replace(/^mcp__[a-z0-9_-]+?__/i, '');
  } else if (!/^mcp_tool_(?:call|search)$/i.test(t)) {
    t = t.replace(/^mcp_[a-z0-9-]+(?:_[0-9a-f]{6,12})?_/i, '');
  }
  // Pi / Kimi MCP display format: "agy_ask: subagent_run", "agy-ask: ask_user"
  // Require >=2-char server token (excludes drive letters like C:\) and pure identifier tool name (excludes shell commands with args).
  const colonMatch = t.match(/^[a-z0-9_-]{2,48}:\s*([a-z0-9_.-]+)$/);
  if (colonMatch) t = colonMatch[1];
  // Pi tool_search displays query arguments: "tool_search 'subagent_run ask_user'"
  if (/^tool_search(?:\s|$)/.test(t)) return 'tool_search';
  return t;
}

function extractToolTargetPath(ev) {
  if (!ev || typeof ev !== 'object') return '';
  if (typeof ev.path === 'string' && ev.path.trim()) return ev.path.trim();
  if (typeof ev.toolCall?.path === 'string' && ev.toolCall.path.trim()) return ev.toolCall.path.trim();
  const locPath = ev.locations?.[0]?.path || ev.toolCall?.locations?.[0]?.path;
  if (typeof locPath === 'string' && locPath.trim()) return locPath.trim();
  const raw = ev.rawInput ?? ev.toolCall?.rawInput;
  let obj = raw;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try { obj = JSON.parse(raw); } catch { obj = null; }
  }
  if (obj && typeof obj === 'object') {
    for (const k of ['path', 'Path', 'file_path', 'filePath', 'TargetFile', 'target_file', 'filename', 'AbsolutePath']) {
      if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
    }
  }
  return '';
}

/**
 * 先按 toolCallId 归并同一逻辑工具的 tool / tool_update 多段事件，再判定是否需要全仓扫描。
 * 这样 Kimi 三段式（pending tool 无 path → in_progress tool_update 带 kind/path）能精准收敛到目标文件，
 * 不会退化为全仓 git status 串算并行会话的改动。
 */
export function analyzeTurnToolEvents(events) {
  const files = [];
  let needsWorkspaceScan = false;
  const byCallId = new Map();
  const anonymousCalls = [];

  const recordTool = (call) => {
    const id = String(call.id || '').trim();
    if (!id) {
      anonymousCalls.push(call);
      return;
    }
    const prev = byCallId.get(id);
    if (!prev) {
      byCallId.set(id, {
        kind: call.kind || '',
        title: call.title || '',
        status: call.status || '',
        commandText: call.commandText || '',
        rawInputObj: call.rawInputObj || null,
        paths: call.paths ? [...call.paths] : [],
        diffs: call.diffs ? [...call.diffs] : [],
      });
      return;
    }
    if (call.kind) prev.kind = call.kind;
    if (call.title) prev.title = call.title;
    if (call.status) prev.status = call.status;
    if (call.commandText) prev.commandText = call.commandText;
    if (call.rawInputObj) prev.rawInputObj = call.rawInputObj;
    if (call.paths?.length) prev.paths.push(...call.paths);
    if (call.diffs?.length) prev.diffs.push(...call.diffs);
  };

  const visit = (list) => {
    for (const ev of (Array.isArray(list) ? list : [])) {
      if (!ev) continue;
      if (ev.t === 'tool' || ev.toolCall) {
        const kind = String(ev.kind || ev.toolCall?.kind || '').toLowerCase();
        const title = normalizeToolNameForCheckpoint(ev.title || ev.toolCall?.title || '');
        const status = String(ev.status || ev.toolCall?.status || '').toLowerCase();
        const diffs = Array.isArray(ev.diffs) ? ev.diffs : (Array.isArray(ev.toolCall?.diffs) ? ev.toolCall.diffs : []);
        const p = extractToolTargetPath(ev);
        const commandText = kind === 'execute' ? extractShellCommandText(ev) : '';
        const rawInputObj = title === 'mcp_tool_call' ? parseToolRawInputObj(ev) : null;
        recordTool({
          id: ev.id || ev.toolCall?.id || ev.toolCall?.toolCallId || '',
          kind,
          title,
          status,
          commandText,
          rawInputObj,
          paths: p ? [p] : [],
          diffs,
        });
      } else if (ev.t === 'tool_update') {
        const kind = String(ev.kind || '').toLowerCase();
        const title = normalizeToolNameForCheckpoint(ev.title || '');
        const status = String(ev.status || '').toLowerCase();
        const diffs = Array.isArray(ev.diffs) ? ev.diffs : [];
        const p = extractToolTargetPath(ev);
        const commandText = kind === 'execute' ? extractShellCommandText(ev) : '';
        const rawInputObj = title === 'mcp_tool_call' ? parseToolRawInputObj(ev) : null;
        recordTool({
          id: ev.id || ev.toolCallId || '',
          kind,
          title,
          status,
          commandText,
          rawInputObj,
          paths: p ? [p] : [],
          diffs,
          isUpdate: true,
        });
      }
      if (ev.t === 'subagent_event' && ev.ev) {
        visit([ev.ev]);
      } else if (ev.t === 'subagent' && Array.isArray(ev.subagent?.events)) {
        visit(ev.subagent.events);
      }
    }
  };
  visit(events);

  for (const call of [...byCallId.values(), ...anonymousCalls]) {
    // 注意：不能跳过 failed/error 工具——脚本或写文件命令可能在报错退出前已经修改了磁盘文件，仍需纳入检查点扫描
    const kind = String(call.kind || '').toLowerCase();
    const title = String(call.title || '').trim().toLowerCase();
    let hasTarget = false;
    for (const d of (call.diffs || [])) {
      if (d?.path) { files.push(d.path); hasTarget = true; }
    }
    if (MUTATING_TOOL_KINDS.has(kind)) {
      for (const p of (call.paths || [])) {
        if (p) { files.push(p); hasTarget = true; }
      }
      if (!hasTarget) needsWorkspaceScan = true;
    } else if (call.isUpdate && !kind) {
      // Kind-less anonymous tool_update only carries incremental diffs/paths for an existing tool call
      for (const p of (call.paths || [])) {
        if (p) files.push(p);
      }
    } else if (kind === 'execute' && isReadOnlyShellCommand(call.commandText)) {
      // Strictly verified read-only shell inspection (git log/status/diff, Get-ChildItem, Select-String, etc.)
      // never writes workspace files and must not trigger whole-repo scans that absorb parallel sessions' edits.
    } else if (title === 'mcp_tool_call') {
      const mcpInfo = classifyMcpToolCall(call.rawInputObj);
      if (mcpInfo.readOnly) {
        // Verified read-only lazy MCP call (e.g. chrome-devtools inspection, gitee_repo read, office_get_status)
      } else if (mcpInfo.targetPath) {
        files.push(mcpInfo.targetPath);
      } else {
        needsWorkspaceScan = true;
      }
    } else if (
      (!kind || kind === 'other')
      && !hasTarget
      && /^(?:read|view|list|search|find|glob|grep|inspect|fetch|web[\s_-]*search|skill)\b/i.test(title)
    ) {
      // Antigravity/Kimi read-only display titles (e.g. "Read README.md", "Search 'foo' in web/src")
      // sometimes arrive with kind="other" or empty kind; never treat them as workspace-mutating tools.
    } else if (!READONLY_TOOL_KINDS.has(kind) && !NON_MUTATING_TOOL_NAMES.has(title)) {
      needsWorkspaceScan = true;
    }
  }
  const seenFiles = new Set();
  const dedupedFiles = [];
  for (const f of files) {
    const key = process.platform === 'win32'
      ? String(f).replace(/\\/g, '/').toLowerCase()
      : String(f);
    if (seenFiles.has(key)) continue;
    seenFiles.add(key);
    dedupedFiles.push(f);
  }
  return { files: dedupedFiles, needsWorkspaceScan };
}
