import crypto from 'node:crypto';
import { adjustSessionUserWait } from './acp-events.mjs';

const PHANTOM_ASK_DIRECTIVE_RE = /(?:请|可以|直接|先|麻烦)?(?:在|点|点击|从)(?:下方|下面|上面|弹出的|弹出|交互式?|提问|确认|选择)?卡片(?:里|中|上)?(?:选|选择|点选|勾选|确认|作答|回答|提交|填)|(?:已|已经|刚|刚刚|我已|已为你|已给你|这里已)(?:弹出|发出|推了|推送了|发送了|生成了?)(?:一张|一个|了)?(?:交互式?)?(?:提问|确认|选择)?卡片|(?:提问|交互|确认|选择)卡片(?:已|已经)(?:弹出|发出|打开|就绪)/;
const PHANTOM_ASK_NEGATION_RE = /(?:没有|未|没|无需|不用|不要|暂不|不发|不弹|不再弹|不会弹)(?:任何)?(?:提问|交互|确认|选择)?卡片|卡片(?:没有|未|没)(?:弹|出现|显示)/;

/**
 * 检测模型正文末尾是否“空口声称已弹提问卡片 / 请用户在卡片里选”，
 * 用于网关在回合结束且本轮未发出任何 ask 事件时触发一次静默补弹纠偏。
 */
export function detectPhantomAskCardClaim(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length < 4) return false;
  // 先去掉围栏代码块、行内代码与引号内举例，避免解释“提问卡片机制”时误触
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/[“"「『][^”"」』\n]{1,120}[”"」』]/g, ' ');
  const tail = cleaned.slice(-280).trim();
  if (!tail || !tail.includes('卡片')) return false;
  const sentences = tail.split(/[\r\n。！？!?]+/).map((x) => x.trim()).filter(Boolean).slice(-3);
  for (const s of sentences) {
    if (!s.includes('卡片')) continue;
    if (PHANTOM_ASK_NEGATION_RE.test(s)) continue;
    if (PHANTOM_ASK_DIRECTIVE_RE.test(s)) return true;
  }
  return false;
}

export function parseJsonArrayMaybe(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[')) return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function normalizeAskPayload(raw = {}) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const rawList = parseJsonArrayMaybe(b.questions);
  const toBool = (v) => v === true || v === 'true' || v === 1;
  const normOne = (item) => {
    const obj = item && typeof item === 'object' ? item : { question: String(item || '') };
    const rawOpts = parseJsonArrayMaybe(obj.options).length
      ? parseJsonArrayMaybe(obj.options)
      : parseJsonArrayMaybe(obj.choices);
    return {
      question: String(obj.question || obj.prompt || obj.title || obj.text || '').trim(),
      header: obj.header || b.header || '需要确认',
      body: obj.body !== undefined ? obj.body : b.body,
      options: rawOpts,
      multiSelect: toBool(obj.multiSelect ?? obj.multi_select ?? obj.is_multi_select ?? b.multiSelect ?? b.multi_select ?? b.is_multi_select),
    };
  };
  if (rawList.length > 0) {
    return { isBatch: true, questions: rawList.slice(0, 12).map(normOne) };
  }
  return { isBatch: false, questions: [normOne(b)] };
}

/**
 * 统一的会话级交互提问卡片调度服务（供 `/_internal/ask` 与 `agy-ask` MCP 共用）。
 * 与具体执行内核解耦，Antigravity 与 Kimi Code 均通过同一套逻辑弹出并回传交互卡片。
 */
export function createSessionAskService({
  CFG,
  log = () => {},
  isSessionTurnActive,
  emitTo,
  emitSession,
  getSessionAwaitingKind,
  notifySessionsListChanged,
}) {
  function normalizeAskQuestion(params = {}) {
    const optsArr = parseJsonArrayMaybe(params.options);
    const rawOpts = optsArr.length ? optsArr : parseJsonArrayMaybe(params.choices);
    const options = rawOpts
      .slice(0, 8)
      .map((o) => {
        const label = String(o?.label ?? o?.title ?? o?.text ?? o ?? '').trim().slice(0, 80);
        if (!label) return null;
        const description = o?.description ? String(o.description).slice(0, 200) : undefined;
        return description ? { label, description } : { label };
      })
      .filter(Boolean);
    const questionText = String(params.question || params.prompt || params.title || params.text || '').trim().slice(0, 1600);
    return {
      question: questionText,
      header: String(params.header || '需要确认').slice(0, 24),
      body: params.body ? String(params.body).slice(0, 2000) : undefined,
      options,
      multiSelect: params.multiSelect === true || params.multiSelect === 'true' || params.multi_select === true || params.multi_select === 'true' || params.is_multi_select === true || params.is_multi_select === 'true',
    };
  }

  function askUserBatchInSession(s, questionParams = [], signal = null, opts = {}) {
    const questions = questionParams.slice(0, 12).map(normalizeAskQuestion);
    if (!questions.length || questions.some((q) => !q.question)) {
      return Promise.resolve({ ok: false, error: '每个问题都需要非空的 question 文本才能弹卡片' });
    }
    if (!s || !isSessionTurnActive(s)) {
      return Promise.resolve({ ok: false, error: '当前没有进行中的回合' });
    }

    const fromMcp = Boolean(questionParams[0]?.fromMcp);
    const asyncOnly = Boolean(opts?.asyncOnly || questionParams[0]?.asyncOnly);
    const askWaitStart = Date.now();
    const batchId = questions.length > 1 ? crypto.randomUUID().slice(0, 12) : '';
    const records = questions.map((question, index) => ({
      askId: crypto.randomUUID().slice(0, 12),
      question,
      index,
      settled: false,
      answer: '',
    }));

    // 非阻塞立即弹卡模式（供 PreToolUse 桥接内置 ask_question 使用）：
    // 直接推送卡片事件并让卡片留在网页端等待用户作答，提交后自动走异步续发闭环。
    if (asyncOnly) {
      records.forEach((rec, index) => {
        emitSession(s, {
          t: 'ask',
          ts: Date.now(),
          askId: rec.askId,
          ...(batchId ? { batchId, batchIndex: index, batchSize: records.length } : {}),
          ...rec.question,
        });
      });
      emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind(s) || 'answer' });
      notifySessionsListChanged();
      return Promise.resolve({
        ok: true,
        asyncDispatched: true,
        batchId: batchId || undefined,
        askIds: records.map((r) => r.askId),
      });
    }

    let maxLiveMs = fromMcp
      ? (CFG.askTimeoutMs > 0 ? Math.min(CFG.askTimeoutMs, 170000) : 170000)
      : (CFG.askTimeoutMs > 0 ? CFG.askTimeoutMs : 0);
    // MCP 客户端自身请求超时较短时，允许桥接层请求更短的实时等待上限，
    // 确保由网关先于客户端超时返回 liveWaitExpired 并释放 s.asks 等待句柄。
    const requestedLiveMs = Number(questionParams[0]?.liveTimeoutMs || 0);
    if (Number.isFinite(requestedLiveMs) && requestedLiveMs > 0) {
      const capped = Math.max(5000, Math.floor(requestedLiveMs));
      maxLiveMs = maxLiveMs > 0 ? Math.min(maxLiveMs, capped) : capped;
    }
    adjustSessionUserWait(s, records.length);

    return new Promise((resolve) => {
      let timer = null;
      let batchSettled = false;
      let liveWaitExpired = false;
      let cancelHook = null;
      const finishBatch = () => {
        if (batchSettled || records.some((r) => !r.settled)) return;
        batchSettled = true;
        if (timer) clearTimeout(timer);
        if (signal && cancelHook) signal.removeEventListener('abort', cancelHook);
        emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind(s) });
        notifySessionsListChanged();
        resolve({
          ok: true,
          batchId: batchId || undefined,
          ...(liveWaitExpired ? { liveWaitExpired: true } : {}),
          answers: records.map((r) => ({
            askId: r.askId,
            question: r.question.question,
            answer: String(r.answer || '').trim(),
          })),
        });
      };
      const onAbort = () => {
        for (const r of records) s.asks.get(r.askId)?.('');
      };
      cancelHook = onAbort;
      if (signal) {
        if (signal.aborted) {
          for (const r of records) r.settled = true;
          adjustSessionUserWait(s, -records.length);
          finishBatch();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      for (const rec of records) {
        const done = (val) => {
          if (batchSettled || rec.settled) return;
          rec.settled = true;
          rec.answer = String(val || '').slice(0, 800);
          s.asks.delete(rec.askId);
          adjustSessionUserWait(s, -1);
          finishBatch();
        };
        done.createdAt = askWaitStart;
        done.fromMcp = fromMcp;
        if (maxLiveMs > 0) done.liveDeadline = askWaitStart + maxLiveMs;
        s.asks.set(rec.askId, done);
      }
      if (maxLiveMs > 0) {
        timer = setTimeout(() => {
          liveWaitExpired = true;
          log('[ask] live wait expired, keeping cards for batched async followup:', batchId || records[0]?.askId);
          onAbort();
        }, maxLiveMs);
      }
      if (typeof questionParams[0]?.onRegisterCancel === 'function') questionParams[0].onRegisterCancel(onAbort);
      records.forEach((rec, index) => {
        emitSession(s, {
          t: 'ask',
          ts: Date.now(),
          askId: rec.askId,
          ...(batchId ? { batchId, batchIndex: index, batchSize: records.length } : {}),
          ...rec.question,
        });
      });
      emitTo(s, { t: 'awaiting', awaitingKind: getSessionAwaitingKind(s) || 'answer' });
      notifySessionsListChanged();
    });
  }

  async function askUserInSession(s, params = {}, signal = null) {
    const r = await askUserBatchInSession(s, [params], signal);
    if (!r.ok) return r;
    return {
      ok: true,
      answer: r.answers?.[0]?.answer || '',
      ...(r.liveWaitExpired ? { liveWaitExpired: true } : {}),
    };
  }

  return {
    askUserBatchInSession,
    askUserInSession,
  };
}
