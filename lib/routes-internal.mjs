import crypto from 'node:crypto';
import fs from 'node:fs';
import { PROGRESS_REPORT_NUDGE_TEXT, REPORT_NUDGE_INTERVAL_MS } from './acp-turn-runner.mjs';
import { createHttpRouter } from './http-router.mjs';
import { json } from './proxy-http.mjs';
import { normalizeAskPayload } from './session-ask.mjs';

export function createInternalRoutes(deps = {}) {
  const domains = deps?.domains || null;
  const cfg = domains?.config || deps;
  const sess = domains?.sessions || deps;
  const rt = domains?.runtime || deps;
  const ext = domains?.extensions || deps;

  const { validCwd, log, settings } = cfg;
  const {
    emitSession,
    findSessionByRef,
    resolveInternalSession,
    readSessionContext,
    getSessionAwaitingKind,
  } = sess;
  const scanSkills = deps?.scanSkills || ext?.scanSkills || null;
  const {
    askUserBatchInSession,
    askUserInSession,
    submitPlanApprovalInSession,
    spawnSubagent,
  } = rt;
  const { builtinMcp = null } = ext;
  const builtinReg = builtinMcp;
  const mcpSubagentHandoffMs = deps?.mcpSubagentHandoffMs ?? null;
  // CLI 的单次 MCP 工具调用有硬性 3 分钟超时；在前台等待接近该上限前（145s）自动无缝交由网关托管无限期等待，
  // 防止 CLI 强行报 3m0s 超时错打断主代理。
  const MCP_SUBAGENT_SOFT_HANDOFF_MS = Number.isFinite(Number(mcpSubagentHandoffMs)) && Number(mcpSubagentHandoffMs) > 0
    ? Number(mcpSubagentHandoffMs)
    : Math.max(10000, Number(process.env.AGY_MCP_SUBAGENT_HANDOFF_MS || 145000));

  function markHandoffSubagent(s, agentId) {
    const id = String(agentId || '').trim();
    if (!s || !id) return;
    if (!s._pendingHandoffSubagentIds) s._pendingHandoffSubagentIds = new Set();
    s._pendingHandoffSubagentIds.add(id);
  }

  async function awaitWithMcpSoftHandoff(promise, { enabled = false, handoffMs = MCP_SUBAGENT_SOFT_HANDOFF_MS } = {}) {
    if (!enabled || !Number.isFinite(handoffMs) || handoffMs <= 0) {
      return { finished: true, value: await promise };
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ finished: false });
      }, handoffMs);
      Promise.resolve(promise).then(
        (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ finished: true, value }); } },
        (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } },
      );
    });
  }

  const resolveReqSession = (b, opts = {}) => (
    typeof resolveInternalSession === 'function'
      ? resolveInternalSession(b, opts)
      : findSessionByRef(b?.session)
  );

  // 严格边界匹配只读前缀，并显式排除任何含写/删/执行意图词的工具名（如 find_and_replace、status_delete、get_shell）
  const MCP_READONLY_TOOL_RE = /^(?:(?:get|list|read|search|inspect|snapshot|screenshot|status|find|query|describe|check|verify|health|info)(?:$|[_-])|take_screenshot$|take_snapshot$|office_get_)/i;
  const MCP_MUTATING_HINT_RE = /(?:^|[_-])(?:replace|edit|write|create|delete|remove|drop|exec|shell|run|kill|send|post|put|patch|update|set|clone|merge|push|apply|import|export|install|uninstall)(?:$|[_-])/i;
  const GITEE_READONLY_ACTIONS = new Set(['status', 'me', 'repos', 'repo', 'branches', 'tree', 'file', 'issues', 'prs', 'pr_detail', 'get', 'list', 'read', 'search', 'raw']);

  function isReadOnlyMcpTool(server, tool, args = {}) {
    const toolName = String(tool || '');
    const serverName = String(server || '');
    if (toolName === 'gitee_repo' || /gitee/i.test(serverName) && toolName === 'gitee_repo') {
      const action = String(args?.action || 'status').trim();
      if (action === 'api') return String(args?.method || 'GET').trim().toUpperCase() === 'GET';
      return GITEE_READONLY_ACTIONS.has(action);
    }
    if (/^gitee_clone$/i.test(toolName)) return false;
    if (MCP_MUTATING_HINT_RE.test(toolName)) return false;
    return MCP_READONLY_TOOL_RE.test(toolName);
  }

  function isReadOnlyRestrictedMcpContext(s, b = {}) {
    if (s?.mode === 'plan') return true;
    const subagentPerms = rt.subagentPerms || deps.subagentPerms;
    const reqSid = String(b.sessionId || b.sid || '').trim();
    if (reqSid && typeof subagentPerms?.get === 'function') {
      const rule = subagentPerms.get(reqSid);
      if (rule && rule.parentMode === 'plan') return true;
    }
    const subAgentId = String(b.subagentId || b.agentId || '').trim();
    if (subAgentId && typeof subagentPerms?.get === 'function') {
      for (const [, rule] of subagentPerms) {
        if (rule?.subagentId === subAgentId && rule.parentMode === 'plan') return true;
      }
    }
    return false;
  }

  async function runSubagentAndReply(req, res, b) {
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    const s = resolveReqSession(b);
    if (!s) return json(res, 200, { ok: false, error: '未找到所属会话' });
    let sub;
    let promise;
    try {
      ({ sub, promise } = spawnSubagent(s, {
        description: b.description,
        prompt: b.prompt,
        agentType: b.agentType,
        model: b.model,
        thought: b.thought,
        runInBackground: Boolean(b.runInBackground),
        cwd: b.cwd || undefined,
      }));
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
    const seqTag = `#${String(sub.seq).padStart(2, '0')}`;
    if (sub.background) {
      markHandoffSubagent(s, sub.id);
      if (res.writableEnded || res.destroyed) return true;
      return json(res, 200, {
        ok: true,
        agentId: sub.id,
        status: sub.status,
        model: sub.model,
        background: true,
        message: `后台子代理 ${seqTag}「${sub.description}」已启动。无需轮询，直接结束本轮输出后网关会自动等待完工并送回结果。`,
      });
    }
    const raceRes = await awaitWithMcpSoftHandoff(promise, { enabled: Boolean(b.fromMcp) });
    if (res.writableEnded || res.destroyed) return true;
    if (!raceRes.finished && sub.status === 'running') {
      markHandoffSubagent(s, sub.id);
      const elapsedSec = Math.max(1, Math.round((Date.now() - (sub.startedAt || Date.now())) / 1000));
      return json(res, 200, {
        ok: true,
        agentId: sub.id,
        status: 'running',
        model: sub.model,
        stillRunning: true,
        handoffToGatewayWait: true,
        message: `子代理 ${seqTag}「${sub.description}」仍在正常推进任务（已运行 ${elapsedSec} 秒）。已自动交由网关持续等待直到完工，请直接结束本步输出，完工后网关会自动把完整结果送回给你继续整合。`,
      });
    }
    return json(res, 200, {
      ok: sub.status === 'completed',
      agentId: sub.id,
      status: sub.status,
      model: sub.model,
      resultText: sub.resultText || '',
      error: sub.error || null,
    });
  }

  const router = createHttpRouter({ prefix: '/_internal/' });

  router
    .post('/_internal/ask', async ({ req, res, body: b }) => {
      req.setTimeout?.(0);
      res.setTimeout?.(0);
      const s = resolveReqSession(b);
      let cancelAsk = null;
      res.once('close', () => {
        if (!res.writableFinished && typeof cancelAsk === 'function') {
          log('[ask] client closed before response');
          cancelAsk('');
        }
      });
      const { isBatch, questions: questionList } = normalizeAskPayload(b);
      const asyncOnly = Boolean(b.asyncOnly);
      if (questionList[0]) {
        questionList[0].fromMcp = true;
        if (asyncOnly) questionList[0].asyncOnly = true;
        const reqLiveMs = Number(b.liveTimeoutMs || 0);
        if (Number.isFinite(reqLiveMs) && reqLiveMs > 0) questionList[0].liveTimeoutMs = reqLiveMs;
        questionList[0].onRegisterCancel = (fn) => { cancelAsk = fn; };
      }
      const r = (isBatch || asyncOnly)
        ? await askUserBatchInSession(s, questionList, null, { asyncOnly })
        : await askUserInSession(s, questionList[0]);
      if (res.writableEnded || res.destroyed) return true;
      return json(res, 200, r);
    }, { parseBody: true })
    .jsonPost('/_internal/notify', ({ body: b }) => {
      const s = resolveReqSession(b);
      if (!s) return { ok: false, error: '未找到所属会话，进展卡片已取消发送' };
      const title = String(b.title || '').trim().replace(/[\r\n]+/g, ' ').slice(0, 120);
      const message = String(b.message || '').trim().slice(0, 4000);
      if (!title || !message) return { ok: false, error: 'title/message 不能为空' };
      emitSession(s, {
        t: 'notify',
        ts: Date.now(),
        notifyId: crypto.randomUUID().slice(0, 12),
        title,
        message,
      });
      s._turnReportClockAt = Date.now();
      return { ok: true };
    })
    .jsonPost('/_internal/nudge-check', ({ body: b }) => {
      const s = resolveReqSession(b);
      if (!s || !s.busy || s.isSubagent) return { ok: true, nudge: false };
      if (typeof getSessionAwaitingKind === 'function' && getSessionAwaitingKind(s)) {
        return { ok: true, nudge: false };
      }
      // 支持原生 steering 的内核（如 Kimi Code）由 acp-turn-runner 的 3 分钟定时器负责，不重复催报
      if (s.agent?.steeringSupported) return { ok: true, nudge: false };
      const now = Date.now();
      const base = Number(s._turnReportClockAt || 0);
      if (!base || (now - base) < REPORT_NUDGE_INTERVAL_MS) {
        return { ok: true, nudge: false };
      }
      s._turnReportClockAt = now;
      log?.('[turn:report-nudge-hook]', s.id, '3-min progress reminder injected via PostInvocation hook');
      return { ok: true, nudge: true, text: PROGRESS_REPORT_NUDGE_TEXT };
    })
    .jsonPost('/_internal/reply-skill-check', ({ body: b }) => {
      const s = resolveReqSession(b, { allowIdleFallback: true });
      if (!s || s.isSubagent) return { ok: true, block: false };
      if (typeof getSessionAwaitingKind === 'function' && getSessionAwaitingKind(s)) {
        return { ok: true, block: false };
      }
      if (typeof scanSkills !== 'function') return { ok: true, block: false };
      const cwd = (b.cwd && validCwd(b.cwd)) ? b.cwd : (s.cwd || settings?.cwd || '');
      const lateSkills = scanSkills(cwd).filter((sk) => sk && sk.enabled !== false && sk.readBeforeReply === true);
      if (!lateSkills.length) return { ok: true, block: false };

      const events = Array.isArray(s.events) ? s.events : [];
      let lastUserIdx = -1;
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]?.t === 'user') { lastUserIdx = i; break; }
      }
      if (lastUserIdx < 0) return { ok: true, block: false };
      const turnKey = `${Number(events[lastUserIdx]?.ts || 0)}:${lastUserIdx}`;
      if (s._replySkillNudgedTurnKey === turnKey) return { ok: true, block: false };

      const turnEvents = events.slice(lastUserIdx + 1);
      const NON_WORK_RE = /^(?:ask_user|notify_user|update_steps|exit_plan_mode)$/i;
      let workToolCount = 0;
      const lastReadAtWorkIdx = new Map();
      for (const ev of turnEvents) {
        if (!ev || ev.t !== 'tool') continue;
        const name = String(ev.toolName || ev.name || '').trim();
        const title = String(ev.title || '').trim();
        const detail = String(ev.detail || ev.path || ev.filePath || '').trim();
        const inputVal = ev.rawInput !== undefined ? ev.rawInput : ev.input;
        const rawInput = typeof inputVal === 'string' ? inputVal : (inputVal ? JSON.stringify(inputVal) : '');
        const locPaths = Array.isArray(ev.locations) ? ev.locations.map((x) => String(x?.path || '')).join(' ') : '';
        const blob = `${name} ${title} ${detail} ${locPaths} ${rawInput}`.replace(/\\/g, '/').toLowerCase();
        let matchedSkillRead = false;
        for (const sk of lateSkills) {
          const skName = String(sk.name || '').toLowerCase();
          const skPath = String(sk.path || '').replace(/\\/g, '/').toLowerCase();
          if ((skPath && blob.includes(skPath)) || (skName && blob.includes(skName) && blob.includes('skill.md'))) {
            lastReadAtWorkIdx.set(sk.name, workToolCount);
            matchedSkillRead = true;
          }
        }
        if (!NON_WORK_RE.test(name) && !matchedSkillRead) workToolCount += 1;
      }
      if (workToolCount < 2) return { ok: true, block: false };

      // 收尾前重读：不仅核查本轮是否读过，若在长任务极早期读过且之后又执行了 >= 8 个工作步骤，仍精准补注一次
      const missing = lateSkills.filter((sk) => {
        if (!lastReadAtWorkIdx.has(sk.name)) return true;
        return (workToolCount - lastReadAtWorkIdx.get(sk.name)) >= 8;
      });
      if (!missing.length) return { ok: true, block: false };

      s._replySkillNudgedTurnKey = turnKey;
      const sections = [];
      for (const sk of missing) {
        let body = '';
        try {
          if (sk.path && fs.existsSync(sk.path)) {
            body = fs.readFileSync(sk.path, 'utf8').replace(/^\uFEFF/, '').trim().slice(0, 3000);
          }
        } catch { /* ignore */ }
        sections.push(body ? `### ${sk.name}\n${body}` : `### ${sk.name}\n（请读取 ${sk.path || sk.name} 后遵循其规范）`);
      }
      const names = missing.map((sk) => sk.name).join('、');
      const reason =
        `[收尾表达规范兜底] 你本轮即将结束回复，但尚未在收尾前重读「${names}」。`
        + '请立即对照以下规范直接整理并输出最终回复（不要提及本提醒、也无需再重复调用工具读取该文件）：\n\n'
        + sections.join('\n\n');
      return { ok: true, block: true, reason, missing: missing.map((sk) => sk.name) };
    })
    .post('/_internal/subagent/spawn', ({ req, res, body }) => runSubagentAndReply(req, res, body), { parseBody: true })
    .jsonPost('/_internal/session/read', ({ body: b }) => {
      if (settings.crossSessionEnabled === false) {
        return { ok: false, error: '跨会话上下文读取功能已在设置中关闭' };
      }
      return readSessionContext(b.sessionId || b.session_id || '', {
        maxTurns: b.maxTurns ?? b.max_turns,
        fromTurn: b.fromTurn ?? b.from_turn,
        query: b.query,
      });
    })
    .post('/_internal/plan/submit', async ({ req, res, body: b }) => {
      req.setTimeout?.(0);
      res.setTimeout?.(0);
      const s = resolveReqSession(b);
      if (!s) return json(res, 200, { ok: false, error: '未找到所属会话' });
      const ac = new AbortController();
      res.once('close', () => {
        if (!res.writableFinished) ac.abort();
      });
      const r = await submitPlanApprovalInSession(s, {
        title: b.title || '',
        plan: b.plan || '',
        fromMcp: true,
        wait: true,
      }, ac.signal);
      if (res.writableEnded || res.destroyed) return true;
      return json(res, 200, r);
    }, { parseBody: true })
    .jsonPost('/_internal/builtin-mcp/tools', async () => {
      if (!builtinReg || typeof builtinReg.listTools !== 'function') return { ok: true, tools: [] };
      const tools = builtinReg.listTools().map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
      return { ok: true, tools };
    }, { silentBody: true })
    .jsonPost('/_internal/builtin-mcp/call', async ({ body: b }) => {
      if (!builtinReg || typeof builtinReg.callTool !== 'function') {
        return { ok: false, unknownTool: true, error: `Unknown tool: ${b.tool || ''}` };
      }
      const s = resolveReqSession(b, { allowIdleFallback: true });
      const toolName = String(b.tool || '').trim();
      const toolArgs = b.arguments || b.args || {};
      const owner = typeof builtinReg.findToolOwner === 'function' ? builtinReg.findToolOwner(toolName) : null;
      const serverName = owner?.name || String(b.server || '');
      if (owner && isReadOnlyRestrictedMcpContext(s, b) && !isReadOnlyMcpTool(serverName, toolName, toolArgs)) {
        log?.('[mcp:readonly-deny]', serverName, toolName, s?.id || '');
        return { ok: false, error: '当前处于计划模式，已拦截修改类内置工具调用' };
      }
      return builtinReg.callTool({
        tool: toolName,
        args: toolArgs,
        context: {
          session: s || null,
          cwd: (b.cwd && validCwd(b.cwd)) ? b.cwd : (s?.cwd || settings.cwd || ''),
        },
      });
    }, { silentBody: true });

  return { handleInternalRoute: router.handle };
}
