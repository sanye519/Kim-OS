import crypto from 'node:crypto';
import { isAcceptEditsMode, isAutoApproveMode, isPlanMode } from './model-catalog.mjs';
import { adjustSessionUserWait } from './acp-telemetry.mjs';

export function createAcpPermissionHandlers({
  CFG,
  log,
  panelSessions,
  sessionListSse,
  subagentPerms,
  scheduleSaveSessions,
  notifySessionsListChanged,
  getSessionAwaitingKind,
  findSessionsByAgentSid,
  normalizeDiffs,
  recordEvent,
  emitTo,
  emitSession,
  isSessionTurnActive,
}) {
  function handlePermission(agent, { params }) {
    const permId = crypto.randomUUID().slice(0, 12);
    const sid = params.sessionId;
    const sink = agent.updateSink.get(sid);
    const options = (params.options || []).map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind }));
    const sessions = findSessionsByAgentSid(agent, sid);

    // 自动放行绝不替用户勾选 allow_always（防止持久写入内核规则污染后续「绝对安全」会话）
    const pickAllowOnce = () => (
      options.find((o) => (o.kind || '').includes('allow_once'))
      || options.find((o) => /allow_once|\bonce\b/i.test(o.optionId || ''))
      || options.find((o) => !(o.kind || '').includes('allow_always') && /allow/i.test(o.optionId || o.name || '') && !/always/i.test(o.optionId || o.name || ''))
      || null
    );

    const askTitle = String(params.toolCall?.title || '');
    const permKind = String(params.toolCall?.kind || '').toLowerCase();
    const isExec = ['execute', 'bash'].includes(permKind)
      || /^(?:run_command|execute|bash|shell|terminal)\b/i.test(askTitle.trim())
      || /^running:/i.test(askTitle.trim());
    // 严格锚定文件编辑工具：仅认 edit/write/create kind 或精确文件编辑工具名，不误放行 kind='other' 含 edit/write 词的 MCP 工具
    const isEditOnly = !isExec && (
      ['edit', 'write', 'create'].includes(permKind)
      || /^(?:write_file|edit_file|replace_file_content|multi_replace_file_content|create_file|Write|WriteFile|Edit|MultiEdit|NotebookEdit|StrReplaceFile)\b/.test(askTitle.trim())
    );
    const isWriteOrExec = isExec || isEditOnly || permKind === 'delete' || /^(?:delete_file|remove_file)\b/i.test(askTitle.trim());
    // 严格锚定工作台内部只读/编排桥接工具名，避免标题含 agy-ask 子串的任意 Bash 命令被自动放行
    const isInternalBridgeTool = !isExec && /^(?:run\s+)?(?:MCP\s+Tool\s+)?(?:mcp__?)?agy[-_]ask(?:-[a-z0-9]+|_[a-f0-9]+)?(?:__?|\s*[:/]\s*)(?:ask_user|notify_user|exit_plan_mode|subagent_run|read_session)\b/i.test(askTitle.trim());
    const isPlanSafeTool = !isWriteOrExec && /^(?:run\s+)?(?:MCP\s+Tool\s+)?(?:(?:mcp__?)?agy[-_]ask(?:-[a-z0-9]+|_[a-f0-9]+)?(?:__?|\s*[:/]\s*))?(?:ask_user|notify_user|exit_plan_mode|read_session)\b/i.test(askTitle.trim());
    const subRule = subagentPerms.get(sid);
    if (subRule) {
      if (subRule.denyAll) {
        log('[btw:perm-deny]', askTitle.replace(/\s+/g, ' ').slice(0, 120), `kind=${permKind}`);
        const rejectOpt = options.find((o) => (o.kind || '').includes('reject'));
        return Promise.resolve(rejectOpt
          ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
          : { outcome: { outcome: 'cancelled' } });
      }
      const parentSess = subRule.parentSessionId ? panelSessions.get(subRule.parentSessionId) : null;
      const liveParentMode = parentSess?.mode || subRule.parentMode || 'default';
      if (isPlanMode(liveParentMode) && !isPlanSafeTool && isWriteOrExec) {
        log('[subagent:plan-perm-deny]', askTitle.replace(/\s+/g, ' ').slice(0, 120), `kind=${permKind}`);
        const rejectOpt = options.find((o) => (o.kind || '').includes('reject'));
        return Promise.resolve(rejectOpt
          ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
          : { outcome: { outcome: 'cancelled' } });
      }
      const subAuto = isAutoApproveMode(liveParentMode)
        || (isAcceptEditsMode(liveParentMode) && isEditOnly);
      if (isInternalBridgeTool || subAuto) {
        const chosen = pickAllowOnce();
        if (chosen) {
          return Promise.resolve({ outcome: { outcome: 'selected', optionId: chosen.optionId } });
        }
      }
      const parentReachable = Boolean(parentSess && ((parentSess.sse && parentSess.sse.size > 0) || sessionListSse.size > 0));
      if (!parentSess) {
        log('[subagent:perm] missing-parent deny', askTitle.slice(0, 100));
        return Promise.resolve({ outcome: { outcome: 'cancelled' } });
      }
      if (!parentReachable && process.env.AGY_HEADLESS_AUTO_APPROVE === '1') {
        const chosen = pickAllowOnce();
        log('[subagent:perm] headless-auto', askTitle.slice(0, 100), chosen?.optionId);
        return Promise.resolve(chosen
          ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
          : { outcome: { outcome: 'cancelled' } });
      }
      if (!parentSess.customPerm) parentSess.customPerm = new Map();
      const subPrefix = subRule.subagentTitle ? `[子代理·${String(subRule.subagentTitle).slice(0, 24)}] ` : '[子代理] ';
      const ev = {
        t: 'perm', permId,
        subagentId: subRule.subagentId || '',
        title: `${subPrefix}${params.toolCall?.title || params.toolCall?.kind || '需要授权'}`,
        toolCall: {
          id: params.toolCall?.toolCallId,
          kind: params.toolCall?.kind,
          title: params.toolCall?.title,
          path: params.toolCall?.locations?.[0]?.path || null,
          diffs: normalizeDiffs(params.toolCall?.content),
        },
        options,
      };
      return new Promise((resolve) => {
        let settled = false;
        const done = (res) => {
          if (settled) return;
          settled = true;
          parentSess.customPerm?.delete(permId);
          adjustSessionUserWait(parentSess, -1);
          const stored = parentSess.events?.find((x) => x.t === 'perm' && x.permId === permId);
          if (stored && stored.chosenOptionId === undefined) {
            stored.chosenOptionId = null;
            scheduleSaveSessions(parentSess.id);
            emitTo(parentSess, { t: 'perm_update', permId, optionId: null });
          }
          emitTo(parentSess, { t: 'awaiting', awaitingKind: getSessionAwaitingKind?.(parentSess) ?? null });
          notifySessionsListChanged();
          resolve(res);
        };
        adjustSessionUserWait(parentSess, 1);
        done._subagentId = subRule.subagentId || '';
        parentSess.customPerm.set(permId, done);
        emitSession(parentSess, ev);
        emitTo(parentSess, { t: 'awaiting', awaitingKind: getSessionAwaitingKind?.(parentSess) ?? null });
        notifySessionsListChanged();
        setTimeout(() => {
          if (parentSess.customPerm?.has(permId)) {
            log('[subagent:perm] timeout', ev.title);
            done({ outcome: { outcome: 'cancelled' } });
          }
        }, CFG.permTimeoutMs);
      });
    }
    const inPlanMode = sessions.some((s) => isPlanMode(s.mode));
    if (inPlanMode && !isPlanSafeTool && isWriteOrExec) {
      log('[plan:perm-deny]', askTitle.replace(/\s+/g, ' ').slice(0, 120), `kind=${permKind}`);
      const rejectOpt = options.find((o) => (o.kind || '').includes('reject'));
      return Promise.resolve(rejectOpt
        ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
        : { outcome: { outcome: 'cancelled' } });
    }
    const autoBySession = !inPlanMode && sessions.some((s) => isAutoApproveMode(s.mode));
    const acceptEditsAuto = !inPlanMode && sessions.some((s) => isAcceptEditsMode(s.mode)) && isEditOnly;
    if (isInternalBridgeTool || autoBySession || acceptEditsAuto) {
      const auto = pickAllowOnce();
      if (auto) {
        const safeTitle = askTitle.replace(/\s+/g, ' ').slice(0, 140)
          .replace(/Bearer\s+[^\s"']+/gi, 'Bearer <REDACTED>')
          .replace(/\b(sk-|AIza|ya29\.|1\/\/)[0-9A-Za-z_.-]{8,}/g, '<REDACTED>');
        log('[perm] auto-allow', safeTitle, auto.optionId || 'none');
        return Promise.resolve({ outcome: { outcome: 'selected', optionId: auto.optionId } });
      }
    }

    return new Promise((resolve) => {
      let waited = false;
      let settled = false;
      const markWait = () => {
        if (waited) return;
        waited = true;
        for (const s of sessions) {
          adjustSessionUserWait(s, 1);
          emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind?.(s) ?? null });
        }
        notifySessionsListChanged();
      };
      const clearWait = () => {
        if (!waited) return;
        waited = false;
        for (const s of sessions) {
          adjustSessionUserWait(s, -1);
          emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind?.(s) ?? null });
        }
        notifySessionsListChanged();
      };
      const done = (res) => {
        if (settled) return;
        settled = true;
        agent.perm.delete(permId);
        for (const s of sessions) {
          const stored = s.events?.find((x) => x.t === 'perm' && x.permId === permId);
          if (stored && stored.chosenOptionId === undefined) {
            stored.chosenOptionId = null;
            scheduleSaveSessions(s.id);
            emitTo(s, { t: 'perm_update', permId, optionId: null });
          }
        }
        clearWait();
        resolve(res);
      };
      agent.perm.set(permId, { done, sid });

      const ev = {
        t: 'perm', permId,
        title: params.toolCall?.title || params.toolCall?.kind || '需要授权',
        toolCall: {
          id: params.toolCall?.toolCallId,
          kind: params.toolCall?.kind,
          title: params.toolCall?.title,
          path: params.toolCall?.locations?.[0]?.path || null,
          diffs: normalizeDiffs(params.toolCall?.content),
        },
        options,
      };

      const hasUiReachable = Boolean((sink && sink.size) || (sessions.length > 0 && sessionListSse.size > 0));
      if (!hasUiReachable && process.env.AGY_HEADLESS_AUTO_APPROVE === '1') {
        const auto = pickAllowOnce();
        log('[perm] headless-auto', ev.title, auto?.optionId);
        done({ outcome: { outcome: 'selected', optionId: auto?.optionId } });
      } else {
        // 即使前端暂时断连（手机锁屏/切标签页），default 绝对安全模式也必须挂起并记录审批卡，等用户重连后确认或超时拒绝，严禁静默放行。
        markWait();
        let permSeq = 0;
        const delivered = new Set();
        for (const s of sessions) {
          recordEvent(s, ev);
          if (s._eventSeq) permSeq = s._eventSeq;
        }
        const outEv = permSeq ? { ...ev, _seq: permSeq } : ev;
        if (sink) {
          for (const emit of [...sink]) {
            delivered.add(emit);
            try { emit(outEv); } catch { /* ignore */ }
          }
        }
        for (const s of sessions) {
          for (const w of [...s.sse]) {
            if (!delivered.has(w)) {
              delivered.add(w);
              try { w(outEv); } catch { s.sse.delete(w); }
            }
          }
        }
      }

      setTimeout(() => {
        if (agent.perm.has(permId)) {
          log('[perm] timeout', ev.title);
          done({ outcome: { outcome: 'cancelled' } });
        }
      }, CFG.permTimeoutMs);
    });
  }

  function submitPlanApprovalInSession(s, { title = '', plan = '', fromMcp = false, wait = true } = {}, signal = null) {
    if (!s) return Promise.resolve({ ok: false, error: '未找到所属会话' });
    if (wait && !isSessionTurnActive(s)) return Promise.resolve({ ok: false, error: '当前没有进行中的回合' });
    s._turnPlanApprovalEmitted = true;
    const evList = Array.isArray(s.events) ? s.events : [];
    const lastUserIdx = evList.findLastIndex((x) => x?.t === 'user');
    const existingPending = evList.slice(lastUserIdx + 1).find((x) => x?.t === 'plan_approval' && x.status === 'pending');
    const approvalId = existingPending ? existingPending.approvalId : crypto.randomUUID().slice(0, 12);
    const cleanTitle = String(title || existingPending?.title || '实施方案待批准').trim().slice(0, 80);
    let cleanPlan = String(plan || existingPending?.plan || '').trim();
    if (!cleanPlan) {
      const turnChunks = evList
        .slice(lastUserIdx + 1)
        .filter((x) => x?.t === 'chunk' && typeof x.text === 'string')
        .map((x) => x.text)
        .join('')
        .trim();
      cleanPlan = String(s._turnTextBuf || turnChunks || '').trim();
    }
    cleanPlan = cleanPlan.slice(0, 40000);
    if (existingPending) {
      existingPending.title = cleanTitle;
      if (cleanPlan) existingPending.plan = cleanPlan;
      emitTo(s, {
        t: 'plan_approval_update',
        approvalId,
        status: 'pending',
        title: cleanTitle,
        plan: cleanPlan,
      });
    } else {
      emitSession(s, {
        t: 'plan_approval',
        approvalId,
        title: cleanTitle,
        plan: cleanPlan,
        status: 'pending',
        ts: Date.now(),
      });
    }
    emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind?.(s) || 'approve' });
    notifySessionsListChanged();
    scheduleSaveSessions(s.id);
    if (!wait) {
      return Promise.resolve({ ok: true, approvalId, decision: 'pending' });
    }
    if (!s.planWaiters) s.planWaiters = new Map();
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        s.planWaiters?.delete(approvalId);
        adjustSessionUserWait(s, -1);
        emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind?.(s) || null });
        notifySessionsListChanged();
        resolve(result || { ok: true, approvalId, decision: 'pending_post_turn' });
      };
      adjustSessionUserWait(s, 1);
      s.planWaiters.set(approvalId, done);
      const waitMs = fromMcp ? 55000 : CFG.permTimeoutMs;
      timer = setTimeout(() => done({ ok: true, approvalId, decision: 'pending_post_turn' }), waitMs);
      if (signal) {
        signal.addEventListener('abort', () => done({ ok: true, approvalId, decision: 'pending_post_turn' }), { once: true });
      }
    });
  }

  function resolvePlanApprovalInSession(s, { approvalId = '', decision = 'approve', feedback = '', targetMode = '' } = {}) {
    if (!s) return { ok: false, error: '未找到所属会话' };
    const evList = Array.isArray(s.events) ? s.events : [];
    const target = approvalId
      ? evList.find((x) => x?.t === 'plan_approval' && x.approvalId === approvalId && x.status === 'pending')
      : [...evList].reverse().find((x) => x?.t === 'plan_approval' && x.status === 'pending');
    if (!target) return { ok: false, error: '未找到待处理的计划审批' };
    const statusMap = { approve: 'approved', revise: 'revised', cancel: 'cancelled' };
    const nextStatus = statusMap[decision] || 'cancelled';
    target.status = nextStatus;
    target.feedback = String(feedback || '').trim().slice(0, 4000);
    if (targetMode) target.targetMode = String(targetMode);
    target.resolvedAt = Date.now();
    emitTo(s, {
      t: 'plan_approval_update',
      approvalId: target.approvalId,
      status: target.status,
      feedback: target.feedback,
      targetMode: target.targetMode || '',
      resolvedAt: target.resolvedAt,
    });
    const waiter = s.planWaiters?.get(target.approvalId);
    const live = Boolean(waiter && isSessionTurnActive(s));
    if (waiter) {
      waiter({
        ok: true,
        approvalId: target.approvalId,
        decision,
        feedback: target.feedback,
        targetMode: target.targetMode || '',
      });
    }
    emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind?.(s) || null });
    notifySessionsListChanged();
    scheduleSaveSessions(s.id);
    return { ok: true, live, event: target };
  }

  return {
    handlePermission,
    submitPlanApprovalInSession,
    resolvePlanApprovalInSession,
  };
}
