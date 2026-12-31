import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getActiveHarnessId, getHarnessProfile, normalizeHarnessId, readNativeMcpNames } from './harness.mjs';
import { isValidMcpServerConfig, resolveMcpServerTransport } from './keystore-settings.mjs';
import { syncExternalPluginHooks } from './optional-modules.mjs';

const NOTIFY_NOTE = '[进度汇报与收尾汇总] 长任务执行中可在关键节点或收到系统定时汇报提醒时，调用 notify_user 发一张简短进度卡片（title 一句话 60 字内，message 用 2~3 条要点说明当前结论与下一步，不提问、不代替最终回复）。任务全部完成后，在最终回复中给出清晰的收尾汇总（已完成项、关键改动与验证结果）。';
const ASK_USER_NOTE = '[交互式提问卡片] 当需要向用户澄清需求、确认方案、做选择或征求补充信息时，必须调用 agy-ask MCP 的 ask_user 工具弹出交互卡片（不要把待回答的问题列表直接输出到正文让用户手动回复）；背景简述、排查结论或较长说明请先直接输出在主对话信息面板中，提问卡片里只放简短明确的问题（1~2 句）与清晰选项（body 尽量留空或仅写 1 句核心补充，严禁把大段简述塞进卡片）；多个已知问题请合并在一次 ask_user({ questions: [...] }) 中一起提交，每个问题推荐提供 2~8 个清晰选项（纯开放式提问也可不填 options，由用户在卡片输入框作答）。';
const PLAN_MODE_NOTE = '[计划模式已开启] 当前处于只读计划模式：禁止修改代码/文件或执行写入型命令。请先做只读调研，把清晰可执行的实施方案（目标范围、具体步骤、涉及模块、验证方式与风险）写全，然后调用 exit_plan_mode 工具提交给用户审批，等待用户点击“批准并执行”或提出修改意见。';
const LEGACY_NUDGE_HOOK_NAME = 'agy-web-notify-nudge';

export function createPromptMcpBuilder({
  ROOT_DIR,
  DATA_DIR = '',
  CFG,
  settings,
  log,
  validCwd,
  getWorkspacePref,
  listCustomModels,
  getScanSkills = () => null,
}) {
  const ASK_MCP = process.env.AGY_ASK_MCP
    ? path.resolve(process.env.AGY_ASK_MCP)
    : path.resolve(ROOT_DIR, 'ask-mcp.mjs');
  const askOn = () => fs.existsSync(ASK_MCP);

  function buildEnabledSkillsNote(cwd, { excludeNativeCli = false, harness = '' } = {}) {
    const scanSkills = getScanSkills();
    if (typeof scanSkills !== 'function') return '';
    const targetHarness = harness ? normalizeHarnessId(harness) : (excludeNativeCli ? getActiveHarnessId(settings) : '');
    const list = scanSkills(cwd || settings.cwd).filter((sk) => {
      if (sk.enabled === false) return false;
      if (!excludeNativeCli) return true;
      const covered = Array.isArray(sk.nativeHarnesses) ? sk.nativeHarnesses : (sk.nativeCli ? ['agy'] : []);
      if (covered.includes(targetHarness)) return false;
      if (sk.ownerHarness && targetHarness && sk.ownerHarness !== targetHarness) return false;
      return true;
    });
    if (!list.length) return '';
    const readToolName = getHarnessProfile(targetHarness).readToolName || 'read_file';
    // 通用「收尾前读取」标记：任何在 SKILL.md frontmatter 标了 read_before_reply: true 的技能都会自动提醒，不按技能名写死
    const lateRead = list.filter((sk) => sk.readBeforeReply === true);
    const lateReadHint = lateRead.length
      ? `\n注意：标有「收尾前读取」的技能（${lateRead.map((sk) => sk.name).join('、')}）不要在任务刚开始时过早读取；请在排查、修改与验证完成、即将撰写最终汇总回复之前再调用 ${readToolName} 读取一遍，确保规范紧贴最终输出生效。`
      : '';
    return `[可用已启用技能] 仅在任务与某技能匹配时用 ${readToolName} 读取对应 SKILL.md，无相关任务不必读取：\n${list.map((sk) => `- ${sk.name}：${sk.description || sk.name}（${sk.path}）`).join('\n')}${lateReadHint}`;
  }

  const PROJECT_AGENTS_MAX_CHARS = 4000;

  function buildIndexSyncHint(cwd) {
    const base = validCwd(cwd) ? cwd : settings.cwd;
    if (!base) return '';
    try {
      if (fs.existsSync(path.join(base, 'MODULE_INDEX.md'))) {
        return '[模块索引同步] 当前工作区存在 MODULE_INDEX.md。每次完成代码、目录或主链路改动后，记得查看一下对应的索引描述是否有发生变化，如有变化请把 MODULE_INDEX.md 也同步更新。';
      }
    } catch { /* ignore */ }
    return '';
  }

  function buildProjectAgentsNote(cwd) {
    const base = validCwd(cwd) ? cwd : settings.cwd;
    if (!base) return '';
    try {
      const agentsPath = path.join(base, 'AGENTS.md');
      if (!fs.existsSync(agentsPath) || !fs.statSync(agentsPath).isFile()) return '';
      const raw = fs.readFileSync(agentsPath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (!raw) return '';
      const body = raw.length > PROJECT_AGENTS_MAX_CHARS
        ? `${raw.slice(0, PROJECT_AGENTS_MAX_CHARS).trimEnd()}\n\n（内容已截断，完整规范见 ${agentsPath}）`
        : raw;
      return `[项目工程规范（AGENTS.md）]\n${body}`;
    } catch { /* ignore */ }
    return '';
  }

  function formatSubagentModelLabel(modelId) {
    const id = String(modelId || '').trim();
    if (!id) return '';
    const customHit = listCustomModels().find((m) => m.id === id);
    if (customHit) return customHit.displayName || customHit.name || id.split(':').slice(2).join(':') || id;
    return id;
  }

  function buildDefaultSubagentNote({ isSubagent = false, harness = 'agy' } = {}) {
    if (isSubagent) return '';
    const subModel = String(settings.subagentModel || '').trim();
    const subLabel = subModel ? formatSubagentModelLabel(subModel) : '';
    const subThought = String(settings.subagentThinking || '').trim();
    const thoughtPart = subThought ? ` / 思考:${subThought}` : '';
    const modelHint = subLabel ? `（默认子代理模型：${subLabel}${thoughtPart}）` : '';
    const builtinSub = getHarnessProfile(harness).builtinSubagentName || 'invoke_subagent';
    return `[默认子代理路由] 常规任务请直接在当前工作区亲手完成；仅在用户明确要求或确需大范围独立排查/并行任务时，调用 agy-ask MCP 的 subagent_run（省略 model 参数即路由到默认子代理${modelHint}，勿改用内置 ${builtinSub}）。subagent_run 默认后台秒返回不阻塞；需并发派发多个子代理时，直接通过单次 subagent_run({ tasks: [...] }) 一次齐发或在同轮并发调用，全部派完后直接结束本轮，网关会自动等全部完工并一次性送回结果（切勿轮询）。`;
  }

  function isDirectAcpMcpSupported(srv, profile, capsOverride = null) {
    if (!profile?.supportsMcpServers) return false;
    const transport = resolveMcpServerTransport(srv);
    if (transport === 'stdio') return true;
    if (transport === 'http') return Boolean(capsOverride?.http ?? profile.supportsHttpMcp);
    if (transport === 'sse') return Boolean(capsOverride?.sse ?? profile.supportsSseMcp);
    return false;
  }

  function buildSessionSystemPromptNotes(includeAsk, opts = {}) {
    const parts = [];
    const activeHarness = normalizeHarnessId(opts.harness || getActiveHarnessId(settings));
    const profile = getHarnessProfile(activeHarness);
    if (!opts.isSubagent) {
      const idxHint = buildIndexSyncHint(opts.cwd);
      if (idxHint) parts.push(idxHint);
    }
    if (includeAsk && !opts.isSubagent) {
      parts.push(ASK_USER_NOTE);
      parts.push(NOTIFY_NOTE);
    }
    const defaultSubNote = includeAsk
      ? buildDefaultSubagentNote({
          isSubagent: Boolean(opts.isSubagent),
          harness: activeHarness,
        })
      : '';
    if (defaultSubNote) parts.push(defaultSubNote);
    if (opts.includeSkillsHint && !opts.isSubagent) {
      const enabledNote = buildEnabledSkillsNote(opts.cwd, {
        excludeNativeCli: Boolean(opts.excludeNativeCliSkills),
        harness: activeHarness,
      });
      if (enabledNote) parts.push(enabledNote);
    }
    // 反重力 CLI 与 Kimi Code CLI 均原生自动加载工作区 AGENTS.md，仅对未原生支持的内核注入以免重复吃上下文
    if (!opts.isSubagent && !profile.nativeAgentsMd) {
      const projectAgents = buildProjectAgentsNote(opts.cwd);
      if (projectAgents) parts.push(projectAgents);
    }
    const wsPref = getWorkspacePref(settings, opts.cwd);
    if (wsPref?.systemPrompt && !opts.isSubagent) {
      parts.push(`[工作区专属规则]\n${wsPref.systemPrompt}`);
    }
    return parts.join('\n\n');
  }

  function buildTurnDynamicNotes(opts = {}) {
    if (opts.planMode && !opts.isSubagent) return PLAN_MODE_NOTE;
    return '';
  }

  function buildUserNotes(includeAsk, opts = {}) {
    const sessionPart = buildSessionSystemPromptNotes(includeAsk, opts);
    const dynamicPart = buildTurnDynamicNotes(opts);
    return [sessionPart, dynamicPart].filter(Boolean).join('\n\n');
  }

  function getBrowserCdpPort() {
    const p = Number(settings.browser?.cdpPort || 9229);
    return (Number.isInteger(p) && p >= 1024 && p <= 65535) ? p : 9229;
  }

  function hasChromeDevtoolsMcp() {
    return (settings.mcpServers || []).some((m) => m && /chrome-devtools/i.test(String(m.name || '')) && m.enabled !== false);
  }

  function hasExtraMcps() {
    return (settings.mcpServers || []).some((m) => m && m.enabled !== false && isValidMcpServerConfig(m));
  }

  function buildMcpServers(panelId, _forWarm, opts = {}) {
    const list = [];
    const targetHarness = normalizeHarnessId(opts.harness || getActiveHarnessId(settings));
    const profile = getHarnessProfile(targetHarness);
    const nativeNames = readNativeMcpNames(targetHarness, opts.cwd || settings.cwd, { dataDir: DATA_DIR });
    const nativeMcpNames = nativeNames.size ? nativeNames : null;
    if (askOn()) {
      const args = [ASK_MCP, '--port', String(CFG.port)];
      // 把来源会话号（或预热槽位 ID，绑定后经 bindWarmSlot 映射到真实面板会话）精确下发到 ask-mcp，
      // 避免同工作区多会话并存时串会话。
      const sessionRef = String(panelId || opts.warmSlot || '').trim();
      if (sessionRef) args.push('--session', sessionRef);
      if (opts.isSubagent) args.push('--no-subagents');
      if (settings.crossSessionEnabled === false) args.push('--no-cross-session');
      const askEnv = DATA_DIR ? [{ name: 'AGY_ACP_DATA_DIR', value: DATA_DIR }] : [];
      list.push({
        name: opts.isSubagent ? 'agy-ask-sub' : 'agy-ask',
        command: process.execPath,
        args,
        env: askEnv,
      });
    }
    const cdpPort = getBrowserCdpPort();
    const bindLiveBrowser = settings.browser?.liveStream !== false;
    for (const srv of settings.mcpServers) {
      if (!srv || srv.enabled === false || !isValidMcpServerConfig(srv)) continue;
      if (nativeMcpNames && nativeMcpNames.has(String(srv.name).trim().toLowerCase())) continue;
      if (!isDirectAcpMcpSupported(srv, profile, opts.mcpCaps)) continue;
      const transport = resolveMcpServerTransport(srv);
      if (transport === 'http' || transport === 'sse') {
        const headers = Array.isArray(srv.headers)
          ? srv.headers
              .filter((h) => h && typeof h === 'object' && String(h.name || '').trim())
              .map((h) => ({ name: String(h.name).trim(), value: String(h.value ?? '') }))
          : Object.entries(srv.headers || {})
              .filter(([name]) => String(name || '').trim())
              .map(([name, value]) => ({ name: String(name).trim(), value: String(value ?? '') }));
        list.push({
          type: transport,
          name: String(srv.name),
          url: String(srv.url).trim(),
          headers,
        });
        continue;
      }
      const args = Array.isArray(srv.args)
        ? srv.args.map(String)
        : String(srv.args || '').split(/\s+/).filter(Boolean);
      if (bindLiveBrowser && /chrome-devtools/i.test(String(srv.name || ''))) {
        const hasUrlArg = args.some((a) => /^(--browser[-_]?url|--ws[-_]?endpoint|-u)(?:=|$)/i.test(a));
        if (!hasUrlArg) args.push(`--browser-url=http://127.0.0.1:${cdpPort}`);
      }
      const env = Array.isArray(srv.env)
        ? srv.env
        : Object.entries(srv.env || {}).map(([name, value]) => ({ name, value: String(value) }));
      list.push({ name: String(srv.name), command: String(srv.command), args, env });
    }
    return list;
  }

  function ensureDefaultHooksInstalled() {
    try {
      const hooksPath = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');
      let obj = {};
      let changed = false;
      try {
        obj = JSON.parse(fs.readFileSync(hooksPath, 'utf8').replace(/^\uFEFF/, ''));
      } catch (e) {
        if (e.code !== 'ENOENT') {
          log('[hooks] 现有 hooks.json 解析失败，跳过安装：' + e.message);
          return;
        }
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;

      // 已退役的按步数催汇报钩子：升级后自动从本机 hooks.json 清除，改为纯按任务阶段主动汇报
      if (Object.prototype.hasOwnProperty.call(obj, LEGACY_NUDGE_HOOK_NAME)) {
        delete obj[LEGACY_NUDGE_HOOK_NAME];
        changed = true;
        log('[hooks] 已移除旧版按步数催汇报 hook');
      }

      // 首次自动注册 UI 改前快照与技能联动钩子；若网关托管的端口/脚本路径变更则同步刷新，同时尊重用户手动关闭的内置工程钩子
      const disabledBuiltinHooks = new Set(Array.isArray(settings?.disabledBuiltinHooks) ? settings.disabledBuiltinHooks : []);
      const registerDefaultHookIfMissing = (hookName, spec, label, { syncManaged = false, toggleable = false } = {}) => {
        const existingSpec = Object.prototype.hasOwnProperty.call(obj, hookName) ? obj[hookName] : null;
        const isDisabled = toggleable && disabledBuiltinHooks.has(hookName);
        const targetSpec = isDisabled ? { enabled: false, ...spec } : spec;
        if (existingSpec) {
          if (!syncManaged) return;
          const prevStr = JSON.stringify(existingSpec);
          const nextStr = JSON.stringify(targetSpec);
          if (prevStr === nextStr) return;
          if (!prevStr.includes('agy-skill-hooks.mjs') && !prevStr.includes('ui-visual-diff-hook.mjs')) return;
          obj[hookName] = targetSpec;
          changed = true;
          log(`[hooks] 已同步更新 ${label} (${hookName}) -> ${hooksPath}`);
          return;
        }
        obj[hookName] = targetSpec;
        changed = true;
        log(`[hooks] 已自动注册 ${label} (${hookName}) -> ${hooksPath}`);
      };

      const uiDiffScript = path.join(ROOT_DIR, 'tools', 'ui-visual-diff-hook.mjs');
      if (fs.existsSync(uiDiffScript)) {
        registerDefaultHookIfMissing('agy-ui-visual-diff', {
          PreToolUse: [{
            matcher: 'edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file',
            hooks: [{
              type: 'command',
              command: `"${process.execPath}" "${uiDiffScript}" --port ${CFG.port}`,
              timeout: 18,
            }],
          }],
        }, 'UI 改前快照钩子', { syncManaged: true, toggleable: true });
      }

      const skillHooksScript = path.join(ROOT_DIR, 'tools', 'agy-skill-hooks.mjs');
      if (fs.existsSync(skillHooksScript)) {
        registerDefaultHookIfMissing('agy-secret-guard', {
          PreToolUse: [{
            matcher: 'run_command|bash|shell|terminal',
            hooks: [{
              type: 'command',
              command: `"${process.execPath}" "${skillHooksScript}" --mode secret-guard`,
              timeout: 8,
            }],
          }],
        }, '提交防漏密钥门卫钩子', { syncManaged: true, toggleable: true });

        registerDefaultHookIfMissing('agy-module-index-check', {
          Stop: [{
            type: 'command',
            command: `"${process.execPath}" "${skillHooksScript}" --mode module-index`,
            timeout: 8,
          }],
        }, '模块索引自动查漏钩子', { syncManaged: true, toggleable: true });

        registerDefaultHookIfMissing('agy-skill-nudge', {
          PreToolUse: [{
            matcher: 'edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file',
            hooks: [{
              type: 'command',
              command: `"${process.execPath}" "${skillHooksScript}" --mode skill-nudge`,
              timeout: 5,
            }],
          }],
        }, '文档与 UI 规范按需唤醒钩子', { syncManaged: true, toggleable: true });

        registerDefaultHookIfMissing('agy-ask-bridge', {
          PreToolUse: [{
            matcher: 'ask_question|AskUserQuestion',
            hooks: [{
              type: 'command',
              command: `"${process.execPath}" "${skillHooksScript}" --mode ask-bridge --port ${CFG.port}`,
              timeout: 8,
            }],
          }],
        }, '内置提问工具透明转网页卡片钩子', { syncManaged: true });

        registerDefaultHookIfMissing('agy-progress-nudge', {
          PostInvocation: [{
            type: 'command',
            command: `"${process.execPath}" "${skillHooksScript}" --mode progress-nudge --port ${CFG.port}`,
            timeout: 5,
          }],
        }, '反重力纯 3 分钟定时催报钩子', { syncManaged: true });

        registerDefaultHookIfMissing('agy-reply-skill-check', {
          Stop: [{
            type: 'command',
            command: `"${process.execPath}" "${skillHooksScript}" --mode reply-skill --port ${CFG.port}`,
            timeout: 6,
          }],
        }, '收尾表达规范自动兜底钩子', { syncManaged: true, toggleable: true });
      }

      if (changed) {
        fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
        fs.writeFileSync(hooksPath, JSON.stringify(obj, null, 2) + '\n');
      }

      if (DATA_DIR && process.env.AGY_ACP_ISOLATED !== '1') {
        try {
          syncExternalPluginHooks({ DATA_DIR, settings, hooksFilePath: hooksPath, log });
        } catch (e) { log('[hooks:ext-plugins]', e?.message || e); }
      }
    } catch (e) {
      log('[hooks] 安装失败：' + e.message);
    }
  }

  return {
    ASK_MCP,
    askOn,
    buildEnabledSkillsNote,
    buildProjectAgentsNote,
    buildSessionSystemPromptNotes,
    buildTurnDynamicNotes,
    buildUserNotes,
    getBrowserCdpPort,
    hasChromeDevtoolsMcp,
    hasExtraMcps,
    buildMcpServers,
    ensureDefaultHooksInstalled,
  };
}
