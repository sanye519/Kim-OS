import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { buildExtraProviderHeaders, endsWithVersionSegment } from './proxy-http.mjs';
import { applyAcpSessionThought, extractAcpThoughtCapFromConfig } from './effort-policy.mjs';
import { getHarnessProfile, normalizeHarnessId, resolveHarnessAcpModeId, resolveHarnessForModelChoice } from './harness.mjs';
import { getKimiWireFileSize, readKimiUsageDeltaFromOffset } from './kimi-config.mjs';

/**
 * `/btw` 旁路服务（双内核严格隔离 + 原生无损分叉）：
 * - 严格按主会话所属内核隔离：Antigravity 会话仅允许反重力模型旁路，Kimi Code 会话仅允许 Kimi Code 第三方模型旁路，禁止跨内核混用。
 * - 优先通过双 CLI 原生 `session/fork` 克隆主会话完整上下文（含历史、读过的文件、工具结果与 Prompt Cache 前缀）并在只读/禁工具态快速作答，结束后立即 `session/close` 并清理临时分叉产物，绝不修改或阻塞主会话。
 * - 全新未开聊会话或无法分叉时，在同内核下新建临时会话并附带摘要作答；`runCustomModelBtw` 另供 Office AI 批量方案复用。
 */
export function createBtwService({
  DATA_DIR = '',
  settings,
  panelSessions,
  ensureSessionLoaded,
  getAgent,
  parseCustomModel,
  openUpstreamStream,
  resolveAllowedWorkspaceCwd,
  resolveSessionHarness = null,
  purgeAgyConversation = null,
  recordTokenUsage = null,
  subagentPerms = null,
  log = () => {},
}) {
  const activeRuns = new Map();

  // 把各家上游的 usage 字段统一成账本标准口径（非缓存输入 + 缓存读 + 缓存写 + 输出），避免 OpenAI/Gemini 重复计算缓存。
  function normalizeBtwUsage(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const u = (raw.usage && typeof raw.usage === 'object') ? raw.usage
      : (raw.usageMetadata && typeof raw.usageMetadata === 'object') ? raw.usageMetadata
        : raw;
    const pick = (...keys) => {
      for (const k of keys) {
        const v = Number(u?.[k]);
        if (Number.isFinite(v) && v >= 0) return v;
      }
      return 0;
    };
    const isTotalInclusivePrompt = u.prompt_tokens != null || u.promptTokenCount != null || (u.input_tokens != null && u.input_tokens_details != null);
    const rawIn = pick('inputTokens', 'input_tokens', 'prompt_tokens', 'promptTokenCount');
    const nestedCached = Number(u?.prompt_tokens_details?.cached_tokens ?? u?.input_tokens_details?.cached_tokens ?? 0);
    // 兼容 DeepSeek 顶层 prompt_cache_hit_tokens、Anthropic cache_read_input_tokens 与 OpenAI/Gemini 缓存字段
    const cachedReadTokens = Math.max(
      pick('cachedReadTokens', 'cache_read_input_tokens', 'prompt_cache_hit_tokens', 'cached_tokens', 'cachedContentTokenCount'),
      Number.isFinite(nestedCached) && nestedCached > 0 ? nestedCached : 0,
    );
    const cachedWriteTokens = pick('cachedWriteTokens', 'cache_creation_input_tokens');
    const inputTokens = isTotalInclusivePrompt && cachedReadTokens > 0
      ? Math.max(0, rawIn - cachedReadTokens)
      : rawIn;
    const outputTokens = pick('outputTokens', 'output_tokens', 'completion_tokens', 'candidatesTokenCount');
    const thoughtTokens = pick('thoughtTokens', 'thinking_tokens', 'thoughtsTokenCount');
    const totalTokens = pick('totalTokens', 'total_tokens', 'totalTokenCount');
    const out = {
      inputTokens,
      outputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      thoughtTokens,
      totalTokens,
    };
    if (!out.inputTokens && !out.cachedReadTokens && !out.cachedWriteTokens && !out.outputTokens && !out.totalTokens) return null;
    return out;
  }

  // 旁路消耗必须进账本，否则配额与用量面板会系统性少算一块且毫无提示。
  function recordBtwUsage(btwId, model, cwd, usage, sessionId = '', source = 'btw') {
    if (typeof recordTokenUsage !== 'function' || !btwId || !usage) return;
    const cleanSource = String(source || 'btw').trim() || 'btw';
    try {
      recordTokenUsage({
        id: `${cleanSource}:${btwId}`,
        sessionId: String(sessionId || ''),
        cwd: String(cwd || ''),
        source: cleanSource,
        sourceId: String(btwId),
        model: String(model || ''),
        ts: Date.now(),
        usage,
      });
    } catch (e) {
      log('[btw:usage-err]', btwId, e?.message || e);
    }
  }

  function buildSessionContextSnippet(sessionId, maxChars = 6000) {
    if (!sessionId || !panelSessions?.has(sessionId)) return '';
    const s = panelSessions.get(sessionId);
    if (!s) return '';
    try { ensureSessionLoaded?.(s); } catch { /* ignore */ }
    const events = Array.isArray(s.events) ? s.events : [];
    if (!events.length) return '';

    const blocks = [];
    let curRole = '';
    let curBuf = '';
    const flush = () => {
      const clean = curBuf.replace(/\s+/g, ' ').trim();
      if (curRole && clean) blocks.push(`${curRole}: ${clean.slice(0, 700)}`);
      curRole = '';
      curBuf = '';
    };

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.t === 'user') {
        const raw = String(ev.rawText !== undefined ? ev.rawText : (ev.text || '')).trim();
        if (!raw || ev.hidden || ev.isAutoResume) continue;
        flush();
        blocks.push(`用户: ${raw.slice(0, 600)}`);
      } else if (ev.t === 'chunk' && typeof ev.text === 'string') {
        if (curRole !== '助手') { flush(); curRole = '助手'; }
        curBuf += ev.text;
      } else if (ev.t === 'done') {
        flush();
      }
    }
    flush();

    const tail = blocks.slice(-10);
    let out = tail.join('\n');
    if (out.length > maxChars) out = out.slice(-maxChars);
    return out;
  }

  function buildBtwPrompt(question, contextSnippet, cwd) {
    const parts = [
      '你正在回答用户发来的「/btw 旁路」。请遵守以下规则：',
      '1. 这是独立于主任务的快速问答，不需要调用任何工具、不要修改任何文件、不要运行命令。',
      '2. 直接、简洁、准确地回答用户的问题（优先用通俗易懂的中文）。',
    ];
    if (cwd) parts.push(`当前工作目录：${cwd}`);
    if (contextSnippet) {
      parts.push('', '[主对话近期摘要（仅供参考）]', contextSnippet);
    }
    parts.push('', '[用户的旁路问题]', question);
    return parts.join('\n');
  }

  function buildNativeForkBtwPrompt(question) {
    return [
      '你正在回答用户发来的「/btw 旁路」快问（基于当前主对话的无损分叉副本）。请严格遵守：',
      '1. 这是独立于主任务的纯问答，绝对不要调用任何工具、不要修改任何文件、不要运行命令。',
      '2. 结合当前完整对话上下文，直接、简洁、准确地回答以下问题（优先用通俗易懂的中文）。',
      '',
      '[用户的旁路问题]',
      question,
    ].join('\n');
  }

  function resolveSessionBoundHarness(s) {
    if (!s || typeof s !== 'object') return '';
    const explicit = String(s._sessionHarness || s.harness || '').trim();
    if (explicit) return normalizeHarnessId(explicit);
    const sModel = String(s.preferredModel || s.model || '').trim();
    if (sModel) return resolveHarnessForModelChoice(sModel);
    if (s.agent?.harness) return normalizeHarnessId(s.agent.harness);
    if (typeof resolveSessionHarness === 'function' && s.sid) {
      return normalizeHarnessId(resolveSessionHarness(s));
    }
    return '';
  }

  function resolveBtwHarness({ session = null, sessionId = '', requestedModel = '', requestedHarness = '' } = {}) {
    const s = session || (sessionId ? panelSessions?.get(sessionId) : null);
    if (s) {
      try { ensureSessionLoaded?.(s); } catch { /* ignore */ }
    }
    const cleanModel = String(requestedModel || '').trim();
    const boundHarness = resolveSessionBoundHarness(s);
    const fallbackModel = String(s?.preferredModel || s?.model || settings.defaultModel || '').trim();
    const expectedHarness = boundHarness
      || (String(requestedHarness || '').trim() ? normalizeHarnessId(requestedHarness) : '')
      || resolveHarnessForModelChoice(cleanModel || fallbackModel);

    if (cleanModel) {
      const modelHarness = resolveHarnessForModelChoice(cleanModel);
      if (modelHarness !== expectedHarness) {
        const err = new Error(
          expectedHarness === 'agy'
            ? '当前为反重力（Antigravity）会话，旁路只能使用反重力模型，不能跨内核切换为 Kimi Code 模型'
            : '当前为 Kimi Code 会话，旁路只能使用 Kimi Code 模型，不能跨内核切换为反重力模型',
        );
        err.statusCode = 400;
        err.code = 'BTW_HARNESS_MISMATCH';
        throw err;
      }
    }

    const targetModel = cleanModel || fallbackModel;
    return {
      session: s,
      harness: expectedHarness,
      targetModel,
    };
  }

  function collectForkSourceCandidates(s, activeHarness) {
    if (!s || typeof s !== 'object') return [];
    const hasHistory = Array.isArray(s.events) && s.events.some((ev) => ev && (ev.t === 'user' || ev.t === 'chunk'));
    if (!hasHistory) return [];
    const out = [];
    const seen = new Set();
    const add = (sid) => {
      const id = String(sid || '').trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push(id);
    };
    const sessHarness = s._sessionHarness ? normalizeHarnessId(s._sessionHarness) : (s.harness ? normalizeHarnessId(s.harness) : '');
    if (s.sid && !s._needsContextReplay && (!sessHarness || sessHarness === activeHarness)) {
      add(s.sid);
    }
    // 若主会话正在运行导致实时分叉偶发被拒，回退到本轮前拍好的同内核原生快照
    for (let i = s.events.length - 1; i >= 0; i -= 1) {
      const snap = s.events[i]?.revertSnapshot;
      if (!snap?.sid) continue;
      if (normalizeHarnessId(snap.harness || activeHarness) === activeHarness) {
        add(snap.sid);
        break;
      }
    }
    return out;
  }

  async function runCustomModelBtw(custom, promptText, { signal, onChunk, onUsage = null, timeoutMs = 45000, btwId = '', model = '', cwd = '', sessionId = '', effort = '', source = 'btw' } = {}) {
    const base = String(custom.provider?.baseUrl || '').replace(/\/+$/, '');
    const proto = String(custom.provider?.type || 'openai');
    const apiKey = String(custom.provider?.apiKey || '');
    const customHeaders = (custom.provider?.headers && typeof custom.provider.headers === 'object') ? custom.provider.headers : {};
    const providerExtraHeaders = buildExtraProviderHeaders(base);
    // 强制思考模型（如 Kimi K3 / DeepSeek-R1 / MiniMax M4）思考段本身就会消耗数千 token，1800 会把正文截死
    const isForcedThink = /kimi-k3|\bk3(?:\.\d+)?\b|kimi-for-coding|kimi-k2-thinking|deepseek-reasoner|\br1\b|minimax-m4|minimax-m3\.1/i.test(String(custom.model || ''))
      || custom.modelMeta?.thinkingType === 'only';
    const defaultMaxTokens = isForcedThink ? 8192 : 1800;

    let url = '';
    let headers = {};
    let payload = {};
    if (proto === 'anthropic') {
      url = endsWithVersionSegment(base) ? `${base}/messages` : `${base}/v1/messages`;
      headers = {
        ...providerExtraHeaders,
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
        ...customHeaders,
      };
      payload = {
        model: custom.model,
        max_tokens: defaultMaxTokens,
        ...(!isForcedThink ? { temperature: 0.3 } : {}),
        messages: [{ role: 'user', content: promptText }],
        stream: false,
      };
    } else if (proto === 'google-genai') {
      const modelSeg = String(custom.model || '').replace(/^models\//, '');
      const baseWithVer = endsWithVersionSegment(base) ? base : `${base}/v1beta`;
      url = `${baseWithVer}/models/${encodeURIComponent(modelSeg)}:generateContent`;
      headers = {
        ...providerExtraHeaders,
        'content-type': 'application/json',
        ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
        ...customHeaders,
      };
      payload = {
        contents: [{ role: 'user', parts: [{ text: promptText }] }],
        generationConfig: { maxOutputTokens: defaultMaxTokens, temperature: 0.3 },
      };
    } else if (proto === 'openai_responses') {
      url = endsWithVersionSegment(base) ? `${base}/responses` : `${base}/v1/responses`;
      headers = {
        ...providerExtraHeaders,
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...customHeaders,
      };
      const sup = Array.isArray(custom.modelMeta?.supportEfforts) ? custom.modelMeta.supportEfforts : [];
      const reqEff = String(effort || '').trim().toLowerCase() || 'low';
      payload = {
        model: custom.model,
        input: promptText,
        max_output_tokens: defaultMaxTokens,
        ...(sup.includes(reqEff) && reqEff !== 'off' ? { reasoning: { effort: reqEff } } : {}),
        stream: false,
      };
    } else {
      url = endsWithVersionSegment(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
      headers = {
        ...providerExtraHeaders,
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...customHeaders,
      };
      const sup = Array.isArray(custom.modelMeta?.supportEfforts) ? custom.modelMeta.supportEfforts : [];
      const reqEff = String(effort || '').trim().toLowerCase() || 'low';
      payload = {
        model: custom.model,
        messages: [{ role: 'user', content: promptText }],
        max_tokens: defaultMaxTokens,
        ...(!isForcedThink ? { temperature: 0.3 } : {}),
        ...(sup.includes(reqEff) && reqEff !== 'off' ? { reasoning_effort: reqEff } : {}),
        stream: true,
        // 让上游在最后一个分片附带 usage，否则流式分支永远拿不到用量
        stream_options: { include_usage: true },
      };
    }

    const res = await openUpstreamStream(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
      timeoutMs,
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      let errBody = '';
      for await (const c of res) {
        errBody += c.toString('utf8');
        if (errBody.length > 4000) break;
      }
      throw new Error(`模型接口返回 ${res.statusCode}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`);
    }

    if (payload.stream === true) {
      let buf = '';
      let full = '';
      let usage = null;
      const consumeSseLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') return;
        try {
          const parsed = JSON.parse(data);
          const delta = parsed?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta) {
            full += delta;
            onChunk?.(delta);
          }
          if (parsed?.usage) usage = normalizeBtwUsage(parsed.usage) || usage;
        } catch { /* ignore partial keepalive */ }
      };
      const decoder = new StringDecoder('utf8');
      for await (const raw of res) {
        if (signal?.aborted) break;
        buf += decoder.write(raw);
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          consumeSseLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      }
      buf += decoder.end();
      if (buf.trim()) consumeSseLine(buf);
      recordBtwUsage(btwId, model, cwd, usage, sessionId, source);
      onUsage?.(usage);
      return full.trim();
    }

    let body = '';
    const bodyDecoder = new StringDecoder('utf8');
    for await (const c of res) {
      if (signal?.aborted) break;
      body += bodyDecoder.write(c);
      if (body.length > 512000) break;
    }
    body += bodyDecoder.end();
    const parsed = JSON.parse(body || '{}');
    const bodyUsage = normalizeBtwUsage(parsed);
    recordBtwUsage(btwId, model, cwd, bodyUsage, sessionId, source);
    onUsage?.(bodyUsage);
    let text = '';
    if (proto === 'anthropic') {
      text = (Array.isArray(parsed.content) ? parsed.content : [])
        .filter((b) => b?.type === 'text' && b.text)
        .map((b) => b.text)
        .join('\n')
        .trim();
    } else if (proto === 'google-genai') {
      text = (parsed?.candidates?.[0]?.content?.parts || [])
        .filter((pt) => pt?.text && !pt.thought)
        .map((pt) => pt.text)
        .join('\n')
        .trim();
    } else if (proto === 'openai_responses') {
      text = typeof parsed.output_text === 'string'
        ? parsed.output_text.trim()
        : (Array.isArray(parsed.output) ? parsed.output : [])
            .flatMap((o) => (Array.isArray(o?.content) ? o.content : []))
            .filter((c) => typeof c?.text === 'string')
            .map((c) => c.text)
            .join('\n')
            .trim();
    } else {
      text = String(parsed?.choices?.[0]?.message?.content || '').trim();
    }
    if (text) onChunk?.(text);
    return text.trim();
  }

  async function runAcpBtw(cwd, targetModel, promptText, {
    signal,
    onChunk,
    onUsage = null,
    onMeta = null,
    timeoutMs = 55000,
    btwId = '',
    sessionId = '',
    session = null,
    harness = '',
    question = '',
    effort = '',
    source = 'btw',
  } = {}) {
    let agent = null;
    let tempSid = '';
    let sinkFn = null;
    let outText = '';
    let cancelled = false;
    let sinkUsage = null;
    let connectTimer = null;
    let usedNativeFork = false;

    const s = session || (sessionId ? panelSessions?.get(sessionId) : null);
    const activeHarness = normalizeHarnessId(harness || resolveHarnessForModelChoice(targetModel || ''));
    const profile = getHarnessProfile(activeHarness);

    const onAbort = () => {
      cancelled = true;
      if (agent?.alive && tempSid) {
        agent.conn?.agent?.notify('session/cancel', { sessionId: tempSid }).catch(() => {});
      }
    };
    if (signal) {
      if (signal.aborted) throw new Error('已取消旁路');
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      if (s?.agent?.alive && normalizeHarnessId(s.agent.harness) === activeHarness) {
        agent = s.agent;
      } else {
        agent = await Promise.race([
          getAgent(cwd, activeHarness),
          new Promise((_, reject) => { connectTimer = setTimeout(() => reject(new Error('连接内核超时')), 12000); }),
        ]);
      }
      clearTimeout(connectTimer);
      connectTimer = null;
      if (!agent?.alive || !agent?.conn) {
        const err = new Error(`当前 ${profile.shortName || activeHarness} 内核未就绪`);
        err.agentUnavailable = true;
        throw err;
      }
      if (cancelled) throw new Error('已取消旁路');

      let sessionMetaRes = null;
      const forkCandidates = source === 'btw' ? collectForkSourceCandidates(s, activeHarness) : [];
      for (const srcSid of forkCandidates) {
        if (cancelled) throw new Error('已取消旁路');
        try {
          const forked = await agent.conn.agent.request(
            'session/fork',
            { sessionId: srcSid, cwd: agent.cwd || cwd, mcpServers: [] },
            { timeout: 10000 },
          );
          const fSid = String(forked?.sessionId || '').trim();
          if (fSid && fSid !== srcSid) {
            tempSid = fSid;
            sessionMetaRes = forked;
            usedNativeFork = true;
            log('[btw:native-fork]', btwId, activeHarness, `src=${srcSid.slice(0, 12)}`, `fork=${fSid.slice(0, 12)}`);
            break;
          }
        } catch (forkErr) {
          log('[btw:fork-skip]', btwId, activeHarness, srcSid.slice(0, 12), forkErr?.message || forkErr);
        }
      }

      if (!tempSid) {
        const created = await agent.conn.agent.request(
          'session/new',
          { cwd: agent.cwd || cwd, mcpServers: [] },
          { timeout: 15000 },
        );
        tempSid = String(created?.sessionId || '').trim();
        sessionMetaRes = created;
      }
      if (!tempSid) throw new Error('无法创建临时旁路会话');
      onMeta?.({ usedNativeFork, harness: activeHarness });

      subagentPerms?.set(tempSid, { denyAll: true, parentMode: 'plan', subagentTitle: '/btw' });
      const availModes = sessionMetaRes?.modes?.availableModes || agent.caps?.modes || [];
      const wirePlanMode = resolveHarnessAcpModeId(activeHarness, 'plan', availModes) || 'plan';
      if (String(sessionMetaRes?.modes?.currentModeId || '').toLowerCase() !== String(wirePlanMode).toLowerCase()) {
        await agent.conn.agent.request(
          'session/set_mode',
          { sessionId: tempSid, modeId: wirePlanMode },
          { timeout: 5000 },
        ).catch(() => {});
      }

      const cleanModel = String(targetModel || '').trim();
      let modelCfgOptions = Array.isArray(sessionMetaRes?.configOptions) ? sessionMetaRes.configOptions : null;
      const curModelVal = String(
        (modelCfgOptions || []).find((c) => c && (c.id === 'model' || c.category === 'model'))?.currentValue
        || sessionMetaRes?.models?.currentModelId
        || '',
      ).trim();

      let wireModel = cleanModel
        ? (profile.toWireModel ? profile.toWireModel(cleanModel, parseCustomModel) : cleanModel)
        : '';
      if (wireModel && activeHarness === 'agy' && profile.mapModelForCaps && Array.isArray(agent.caps?.models) && agent.caps.models.length) {
        wireModel = profile.mapModelForCaps(wireModel, agent.caps.models) || wireModel;
      }
      if (wireModel && wireModel !== activeHarness && wireModel !== curModelVal) {
        try {
          const mr = await agent.conn.agent.request(
            'session/set_config_option',
            { sessionId: tempSid, configId: 'model', value: wireModel },
            { timeout: 8000 },
          );
          if (Array.isArray(mr?.configOptions)) modelCfgOptions = mr.configOptions;
        } catch {
          await agent.conn.agent.request(
            'session/set_model',
            { sessionId: tempSid, modelId: wireModel },
            { timeout: 8000 },
          ).then((r) => {
            if (Array.isArray(r?.configOptions)) modelCfgOptions = r.configOptions;
          }).catch(() => {});
        }
      }

      const tcFromModel = Array.isArray(modelCfgOptions)
        ? extractAcpThoughtCapFromConfig(modelCfgOptions, agent._thoughtConfigId || '')
        : null;
      const tRes = await applyAcpSessionThought(agent.conn.agent, tempSid, agent, String(effort || '').trim() || 'low', {
        harness: activeHarness,
        configId: tcFromModel?.configId || undefined,
        options: tcFromModel ? tcFromModel.options : undefined,
        configPresent: tcFromModel ? tcFromModel.found : undefined,
        defaultLevel: 'low',
        timeoutMs: 6000,
      });
      const acpFallbackNote = (tRes.warning && String(effort || '').trim())
        ? `（注：${tRes.warning}）\n\n`
        : '';
      let prefixSent = false;

      sinkFn = (ev) => {
        if (cancelled) return;
        if (ev?.t === 'chunk' && typeof ev.text === 'string' && ev.text) {
          if (!prefixSent) {
            prefixSent = true;
            if (acpFallbackNote) {
              outText += acpFallbackNote;
              onChunk?.(acpFallbackNote);
            }
          }
          outText += ev.text;
          onChunk?.(ev.text);
        }
        if (ev?.usage) sinkUsage = normalizeBtwUsage(ev.usage) || sinkUsage;
      };
      if (!agent.updateSink.has(tempSid)) agent.updateSink.set(tempSid, new Set());
      agent.updateSink.get(tempSid).add(sinkFn);

      const kimiWireOffset = (profile.hasWireTelemetry && DATA_DIR)
        ? getKimiWireFileSize(DATA_DIR, tempSid)
        : 0;
      const effectivePrompt = (usedNativeFork && String(question || '').trim())
        ? buildNativeForkBtwPrompt(String(question).trim())
        : promptText;

      let promptRes;
      try {
        promptRes = await agent.conn.agent.request(
          'session/prompt',
          { sessionId: tempSid, prompt: [{ type: 'text', text: effectivePrompt }] },
          { timeout: timeoutMs },
        );
      } catch (err) {
        if (err?.code === 'ACP_TIMEOUT') throw new Error('旁路超时');
        throw err;
      }

      let kimiWireUsage = null;
      if (profile.hasWireTelemetry && DATA_DIR) {
        try {
          const delta = readKimiUsageDeltaFromOffset(DATA_DIR, tempSid, kimiWireOffset);
          kimiWireUsage = delta?.usage || null;
          if (Array.isArray(delta?.compactionUsages) && delta.compactionUsages.length) {
            for (const cItem of delta.compactionUsages) {
              const cu = normalizeBtwUsage(cItem?.usage);
              if (cu) recordBtwUsage(`${btwId}:compact`, targetModel, cwd, cu, sessionId, 'compaction');
            }
          }
        } catch { /* ignore */ }
      }
      const acpUsage = normalizeBtwUsage(promptRes?.usage) || sinkUsage || normalizeBtwUsage(kimiWireUsage);
      recordBtwUsage(btwId, targetModel, cwd, acpUsage, sessionId, source);
      onUsage?.(acpUsage);
      return outText.trim();
    } finally {
      if (connectTimer) clearTimeout(connectTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (agent && tempSid) {
        subagentPerms?.delete(tempSid);
        const set = agent.updateSink?.get(tempSid);
        if (set && sinkFn) {
          set.delete(sinkFn);
          if (!set.size) agent.updateSink.delete(tempSid);
        }
        await agent.conn?.agent?.request('session/close', { sessionId: tempSid }, { timeout: 4000 }).catch(() => {});
        if (activeHarness === 'agy' && typeof purgeAgyConversation === 'function' && tempSid !== s?.sid) {
          try { purgeAgyConversation(tempSid); } catch { /* ignore */ }
        }
      }
    }
  }

  async function askSideQuestion({
    sessionId = '',
    harness = '',
    cwd = '',
    question = '',
    model = '',
    effort = '',
    btwId: externalBtwId = '',
    signal: externalSignal = null,
    onChunk = null,
  } = {}) {
    const cleanQ = String(question || '').trim();
    if (!cleanQ) throw new Error('请输入要快问的问题');
    const resolved = resolveBtwHarness({ sessionId, requestedModel: model, requestedHarness: harness });
    const s = resolved.session;
    const activeHarness = resolved.harness;
    const targetModel = resolved.targetModel;

    const btwId = String(externalBtwId || '').trim() || ('btw_' + crypto.randomUUID().slice(0, 8));
    const ac = new AbortController();
    const onExternalAbort = () => ac.abort();
    if (externalSignal) {
      if (externalSignal.aborted) ac.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    activeRuns.set(btwId, { abort: () => ac.abort(), startedAt: Date.now() });

    const targetCwd = s?.cwd || resolveAllowedWorkspaceCwd?.(cwd) || settings.cwd;
    const snippet = buildSessionContextSnippet(sessionId);
    const promptText = buildBtwPrompt(cleanQ, snippet, targetCwd);
    const t0 = Date.now();

    try {
      const custom = targetModel ? parseCustomModel?.(targetModel) : null;
      let text = '';
      let finalUsage = null;
      let usedNativeFork = false;
      const onUsage = (u) => { if (u) finalUsage = u; };
      const onMeta = (m) => { if (m && typeof m.usedNativeFork === 'boolean') usedNativeFork = m.usedNativeFork; };

      try {
        text = await runAcpBtw(targetCwd, targetModel, promptText, {
          signal: ac.signal,
          onChunk,
          onUsage,
          onMeta,
          btwId,
          sessionId,
          session: s,
          harness: activeHarness,
          question: cleanQ,
          effort,
        });
      } catch (acpErr) {
        if (acpErr?.agentUnavailable && activeHarness === 'kimi' && custom && typeof openUpstreamStream === 'function') {
          text = await runCustomModelBtw(custom, promptText, {
            signal: ac.signal,
            onChunk,
            onUsage,
            btwId,
            model: targetModel,
            cwd: targetCwd,
            sessionId,
            effort,
          });
        } else {
          throw acpErr;
        }
      }

      return {
        ok: true,
        btwId,
        question: cleanQ,
        text,
        model: targetModel,
        harness: activeHarness,
        usedNativeFork,
        ...(finalUsage ? { usage: finalUsage } : {}),
        elapsedMs: Date.now() - t0,
        cancelled: ac.signal.aborted,
      };
    } catch (e) {
      log('[btw:err]', btwId, e?.message || e);
      throw e;
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      activeRuns.delete(btwId);
    }
  }

  function cancelBtw(btwId) {
    const entry = activeRuns.get(String(btwId || ''));
    if (!entry) return false;
    try { entry.abort(); } catch { /* ignore */ }
    activeRuns.delete(String(btwId || ''));
    return true;
  }

  function registerCancelHandle(btwId, abortFn) {
    activeRuns.set(btwId, { abort: abortFn, startedAt: Date.now() });
    return () => activeRuns.delete(btwId);
  }

  return {
    askSideQuestion,
    cancelBtw,
    registerCancelHandle,
    resolveBtwHarness,
    buildSessionContextSnippet,
    buildBtwPrompt,
    buildNativeForkBtwPrompt,
    runCustomModelBtw,
    runAcpBtw,
  };
}
