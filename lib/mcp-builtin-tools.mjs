import path from 'node:path';
import { handleGiteeAction } from './gitee.mjs';
import { isModuleEnabled } from './optional-modules.mjs';

/**
 * 极简内置工具注册表：只托管凭据/状态留在服务端的内置扩展工具（Gitee / Office），
 * 外部 MCP 服务一律由反重力 CLI / Kimi Code CLI 原生直连。
 */
export function createBuiltinMcpRegistry() {
  const virtualServers = new Map();

  function registerVirtualServer({ name, tools = [], getTools = null, callTool, enabled = null } = {}) {
    const key = String(name || '').trim();
    if (!key || typeof callTool !== 'function') {
      throw new Error('registerVirtualServer requires name and callTool');
    }
    virtualServers.set(key, {
      name: key,
      tools: Array.isArray(tools) ? tools : [],
      getTools: typeof getTools === 'function' ? getTools : null,
      callTool,
      enabled: typeof enabled === 'function' ? enabled : null,
    });
  }

  function enabledServers() {
    const out = [];
    for (const v of virtualServers.values()) {
      try {
        if (v.enabled && !v.enabled()) continue;
      } catch {
        continue;
      }
      out.push(v);
    }
    return out;
  }

  function listTools() {
    const out = [];
    for (const v of enabledServers()) {
      const list = v.getTools ? (v.getTools() || []) : v.tools;
      for (const t of list) {
        if (!t?.name) continue;
        out.push({
          name: t.name,
          description: t.description || '',
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
          _server: v.name,
        });
      }
    }
    return out;
  }

  function findToolOwner(toolName) {
    const target = String(toolName || '').trim();
    if (!target) return null;
    for (const v of enabledServers()) {
      const list = v.getTools ? (v.getTools() || []) : v.tools;
      if (list.some((t) => t && t.name === target)) return v;
    }
    return null;
  }

  async function callTool({ tool = '', args = {}, context = {} } = {}) {
    const name = String(tool || '').trim();
    const owner = findToolOwner(name);
    if (!owner) return { ok: false, unknownTool: true, error: `Unknown tool: ${name}` };
    try {
      const res = await owner.callTool(name, args && typeof args === 'object' ? args : {}, context);
      const isErr = Boolean(res && typeof res === 'object' && res.ok === false);
      const output = typeof res === 'string'
        ? res
        : JSON.stringify(res ?? { ok: true }, null, 2);
      return {
        ok: !isErr,
        server: owner.name,
        tool: name,
        output,
        ...(isErr ? { error: res.error || output } : {}),
      };
    } catch (e) {
      return { ok: false, server: owner.name, tool: name, error: e?.message || String(e) };
    }
  }

  return {
    registerVirtualServer,
    listTools,
    findToolOwner,
    callTool,
    hasEnabledTools: () => listTools().length > 0,
  };
}

export function registerGiteeRepoMcp({ builtinMcp, mcpPool, settings, saveSettings, validCwd }) {
  const reg = builtinMcp || mcpPool;
  if (!reg || typeof reg.registerVirtualServer !== 'function') return;

  /* ── 3. Gitee Repo Built-In Lazy MCP Server（凭据留在服务端） ── */
  const GITEE_TOOLS = [
    {
      name: 'gitee_repo',
      description:
        '访问用户的 Gitee 仓库（凭据由本地服务端注入，不需要也不要索要令牌）。常用：status/me 查绑定与账号、repos 列或搜仓库、repo/branches、tree/file 读远程目录与文件、issues/create_issue/comment_issue、prs/pr_detail/create_pr/comment_pr，api 走其他 v5 接口（非 GET 仅在用户明确要求时使用）。',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'me', 'repos', 'repo', 'branches', 'tree', 'file', 'issues', 'create_issue', 'comment_issue', 'prs', 'pr_detail', 'create_pr', 'comment_pr', 'api'],
            description: '操作类型。',
          },
          repo: { type: 'string', description: '仓库全名，如 "owner/repo"。' },
          path: { type: 'string', description: 'tree/file 时的仓库内路径。' },
          ref: { type: 'string', description: '可选，分支或提交 ref。' },
          q: { type: 'string', description: 'repos 时的搜索关键词。' },
          number: { type: ['string', 'number'], description: 'Issue 或 PR 编号（comment/pr_detail/create_pr 相关）。' },
          title: { type: 'string', description: 'Issue/PR 标题。' },
          body: { type: 'string', description: 'Issue/PR/评论正文。' },
          labels: { type: 'string', description: '可选，Issue 标签（逗号分隔）。' },
          head: { type: 'string', description: 'create_pr 的源分支。' },
          base: { type: 'string', description: 'create_pr 的目标分支。' },
          state: { type: 'string', enum: ['open', 'closed', 'all', 'merged'], description: 'issues/prs 的筛选状态，默认 open。' },
          page: { type: 'number', description: '分页页码。' },
          per_page: { type: 'number', description: '每页条数（最多 50）。' },
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH'], description: 'api 时的 HTTP 方法，默认 GET（禁止 DELETE）。' },
          api_path: { type: 'string', description: 'api 时的接口路径，如 "/repos/owner/repo/releases"。' },
          api_query: { type: 'object', description: 'api 时的查询参数对象。' },
          api_body: { type: 'object', description: 'api 时的请求体对象。' },
        },
        required: ['action'],
      },
    },
    {
      name: 'gitee_clone',
      description: '把 Gitee 私有仓库克隆到本地（不会把明文凭据写进 .git/config）；add_workspace 为 true 时同时注册为工作区。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '仓库全名，如 "owner/repo"。' },
          target_dir: { type: 'string', description: '可选，克隆到的本地目录；省略则按仓库名生成。' },
          branch: { type: 'string', description: '可选，克隆的分支。' },
          add_workspace: { type: 'boolean', description: '可选，克隆成功后把目录注册为工作区，默认 false。' },
        },
        required: ['repo'],
      },
    },
  ];

  reg.registerVirtualServer({
    name: 'gitee-repo',
    enabled: () => isModuleEnabled(settings, 'gitee'),
    tools: GITEE_TOOLS,
    async callTool(toolName, args, ctx) {
      const a = args && typeof args === 'object' ? args : {};
      const baseCwd = (ctx?.cwd && validCwd(ctx.cwd))
        ? ctx.cwd
        : (ctx?.session?.cwd || settings.cwd || process.cwd());
      const addWorkspace = a.add_workspace === true || a.add_workspace === 'true';
      try {
        if (toolName === 'gitee_clone') {
          const r = await handleGiteeAction({
            settings,
            validCwd,
            baseCwd,
            body: {
              action: 'clone',
              repo: a.repo || '',
              targetDir: a.target_dir || a.targetDir || '',
              branch: a.branch || '',
            },
          });
          if (r && r.ok && addWorkspace && r.targetDir && validCwd(r.targetDir)) {
            const list = Array.isArray(settings.workspaces) ? [...settings.workspaces] : [];
            if (!list.some((w) => String(w).toLowerCase() === String(r.targetDir).toLowerCase())) {
              list.push(r.targetDir);
              settings.workspaces = list;
              saveSettings?.();
            }
          }
          return r;
        }
        if (toolName === 'gitee_repo') {
          const action = String(a.action || 'status').trim();
          const body = {
            action,
            repo: a.repo || `${a.owner || ''}/${a.name || ''}`,
            path: a.path || '',
            ref: a.ref || '',
            q: a.q || '',
            owner: a.owner || '',
            number: a.number ?? '',
            title: a.title || '',
            body: a.body || '',
            labels: a.labels || '',
            head: a.head || '',
            base: a.base || '',
            state: a.state || '',
            page: a.page,
            per_page: a.per_page,
          };
          if (action === 'api') {
            const reqMethod = String(a.method || 'GET').trim().toUpperCase();
            if (reqMethod === 'DELETE') {
              return { ok: false, error: '为防止误删远端仓库或资源，通用 api 模式不允许使用 DELETE 方法' };
            }
            body.method = reqMethod;
            body.path = a.api_path || a.apiPath || '/user';
            body.query = a.api_query ?? a.apiQuery ?? null;
            body.body = a.api_body ?? a.apiBody ?? null;
          }
          return await handleGiteeAction({ settings, validCwd, baseCwd, body });
        }
        return { ok: false, error: `未知的 Gitee 工具：${toolName}` };
      } catch (e) {
        return { ok: false, error: e?.message || 'Gitee 操作失败' };
      }
    },
  });
}

export function registerOfficeSuiteMcp({ builtinMcp, mcpPool, officeSuite, settings, validCwd }) {
  const reg = builtinMcp || mcpPool;
  if (!reg || typeof reg.registerVirtualServer !== 'function' || !officeSuite) return;

  const OFFICE_TOOLS = [
    {
      name: 'office_get_status',
      description: '检查 OnlyOffice 文档服务连接状态、默认保存目录，以及最近创建的 Excel / Word / PPT 文档列表。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'office_create_document',
      description: '在默认保存目录（或指定目录）新建一个空白 Excel (.xlsx)、Word (.docx) 或 PPT (.pptx) 文档，可同时写入初始内容。创建后用户可在工作台的居中弹窗里用完整 Office 工具栏继续编辑。',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['xlsx', 'docx', 'pptx'], description: '文档类型：xlsx 表格 / docx 文字 / pptx 演示' },
          name: { type: 'string', description: '可选文件名（不含扩展名），如「月度销售汇总」' },
          dir: { type: 'string', description: '可选保存目录，默认使用设置里的 Office 默认保存目录' },
          operations: {
            type: 'array',
            description: '可选初始内容操作数组。xlsx: set_cell/set_range/append_rows/add_sheet/set_style/auto_width；docx: append_paragraph/append_table/replace_text；pptx: add_slide(title, bullets)/replace_text',
            items: { type: 'object' },
          },
        },
        required: ['kind'],
      },
    },
    {
      name: 'office_batch_edit',
      description: '对本地已有的 Excel (.xlsx)、Word (.docx) 或 PPT (.pptx) 文档执行批量修改（写单元格、公式、样式、追加段落/表格、全文替换、新增幻灯片），自动备份并原子保存。',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '文档绝对路径或相对于当前工作区的路径' },
          operations: {
            type: 'array',
            description: '修改操作数组。xlsx: {op:"set_cell",sheet,ref,value|formula} / {op:"set_range",startRef,values} / {op:"append_rows",rows} / {op:"set_style",range,bold,bgColor,numFmt}；docx: {op:"replace_text",search,replace} / {op:"append_paragraph",text,style} / {op:"append_table",rows}；pptx: {op:"add_slide",title,bullets} / {op:"replace_text",search,replace}',
            items: { type: 'object' },
          },
        },
        required: ['file_path', 'operations'],
      },
    },
  ];

  reg.registerVirtualServer({
    name: 'office-suite',
    enabled: () => isModuleEnabled(settings, 'office-suite'),
    tools: OFFICE_TOOLS,
    async callTool(toolName, args, ctx) {
      const a = args && typeof args === 'object' ? args : {};
      const wsCwd = (ctx?.cwd && validCwd(ctx.cwd)) ? ctx.cwd : (ctx?.session?.cwd || settings.cwd || process.cwd());
      try {
        if (toolName === 'office_get_status') {
          const probe = await officeSuite.probeServer();
          const recent = officeSuite.listDocuments({});
          return {
            ok: true,
            connected: Boolean(probe.ok),
            serverUrl: probe.serverUrl,
            version: probe.version || '',
            error: probe.error || '',
            defaultSaveDir: officeSuite.resolveSaveDir(''),
            recentDocuments: (recent.items || []).slice(0, 15),
          };
        }
        if (toolName === 'office_create_document') {
          const created = officeSuite.createDocument({ kind: a.kind, name: a.name, dir: a.dir });
          if (Array.isArray(a.operations) && a.operations.length) {
            await officeSuite.applyBatchOperations(created.filePath, a.operations);
          }
          return {
            ok: true,
            filePath: created.filePath,
            name: created.name,
            kind: created.kind,
            message: `已创建 ${created.name}。用户可在工作台右击菜单或输入框上方打开该文件，在居中弹窗中继续可视化编辑。`,
          };
        }
        if (toolName === 'office_batch_edit') {
          const rawPath = String(a.file_path || '').trim();
          if (!rawPath) return { ok: false, error: '缺少 file_path' };
          const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(wsCwd, rawPath);
          return await officeSuite.applyBatchOperations(abs, a.operations);
        }
        return { ok: false, error: `未知的 Office 工具：${toolName}` };
      } catch (e) {
        return { ok: false, error: e?.message || 'Office 文档操作失败' };
      }
    },
  });
}
