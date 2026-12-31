#!/usr/bin/env node
import { postInternalJson } from './lib/internal-client.mjs';
import { normalizeAskPayload } from './lib/session-ask.mjs';
import { listMcpServerTools } from './lib/tool-schemas.mjs';

export function parseArgs(argv) {
  const defaultPort = Number(process.env.AGY_ACP_PORT || 7791);
  let port = (Number.isInteger(defaultPort) && defaultPort >= 1 && defaultPort <= 65535) ? defaultPort : 7791;
  let session = process.env.AGY_SESSION_ID || '';
  let noSubagents = false;
  let noCrossSession = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    const hasValue = next !== undefined && !String(next).startsWith('--');
    if (arg === '--port' && hasValue) {
      const parsedPort = Number(next);
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
        port = parsedPort;
      }
      i++;
    } else if (arg === '--session' && hasValue) {
      session = String(next);
      i++;
    } else if (arg === '--no-subagents') {
      noSubagents = true;
    } else if (arg === '--no-cross-session') {
      noCrossSession = true;
    }
  }
  return { port, session, noSubagents, noCrossSession };
}

const { port, session, noSubagents, noCrossSession } = parseArgs(process.argv.slice(2));

// 交互提问的网关实时等待上限：必须小于各内核 MCP 客户端常见的 60s 请求超时，
// 到期由网关回传 liveWaitExpired 并释放实时等待句柄，后续作答走自动续发而非写进已断通道。
const MCP_ASK_LIVE_WAIT_MS = (() => {
  const n = Number(process.env.AGY_ASK_MCP_LIVE_MS || 45000);
  return Number.isFinite(n) && n >= 5000 ? Math.min(Math.floor(n), 55000) : 45000;
})();
const inflightAskAborts = new Map();

function postInternal(apiPath, payload, opts = {}) {
  return postInternalJson({
    port,
    apiPath,
    payload: {
      cwd: process.cwd(),
      ...(payload && typeof payload === 'object' ? payload : {}),
      ppid: process.ppid,
    },
    timeoutMs: opts.timeoutMs ?? 0,
    signal: opts.signal || null,
  });
}

let useContentLength = false;

function sendMsg(obj) {
  const json = JSON.stringify(obj);
  if (useContentLength) {
    const len = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // 客户端超时或中断会发来 notifications/cancelled：中止内部 HTTP 连接，
  // 触发网关 res.close -> cancelAsk 清理实时等待句柄，避免后续作答写进已丢弃的通道。
  if (method === 'notifications/cancelled') {
    const targetId = params?.requestId;
    const ctrl = inflightAskAborts.get(targetId);
    if (ctrl) {
      inflightAskAborts.delete(targetId);
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    return;
  }

  // Notifications have no id and expect no reply
  if (id === undefined || id === null) return;

  if (method === 'initialize') {
    return sendMsg({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agy-ask', version: '1.0.0' },
      },
    });
  }

  if (method === 'ping') {
    return sendMsg({ jsonrpc: '2.0', id, result: {} });
  }

  if (method === 'tools/list') {
    const tools = listMcpServerTools({
      noSubagents,
      crossSessionEnabled: !noCrossSession,
    });
    if (!noSubagents) {
      try {
        const r = await postInternal('/_internal/builtin-mcp/tools', { session }, { timeoutMs: 2500 });
        if (r?.ok && Array.isArray(r.tools)) {
          const seen = new Set(tools.map((t) => t.name));
          for (const bt of r.tools) {
            if (bt?.name && !seen.has(bt.name)) {
              seen.add(bt.name);
              tools.push(bt);
            }
          }
        }
      } catch { /* gateway unavailable during standalone tools/list */ }
    }
    return sendMsg({
      jsonrpc: '2.0',
      id,
      result: { tools },
    });
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    if (noSubagents && ['ask_user', 'notify_user', 'exit_plan_mode'].includes(name)) {
      return sendMsg({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Tool "${name}" is disabled inside a subagent.` }],
          isError: true,
        },
      });
    }
    if (name === 'ask_user') {
      const normalized = normalizeAskPayload(args);
      const askAbort = new AbortController();
      inflightAskAborts.set(id, askAbort);
      try {
        if (normalized.isBatch) {
          // One request owns the whole group; answers return after the final card.
          const r = await postInternal('/_internal/ask', {
            session,
            questions: normalized.questions,
            header: args.header || '需要确认',
            body: args.body,
            liveTimeoutMs: MCP_ASK_LIVE_WAIT_MS,
          }, { signal: askAbort.signal });
          if (!r.ok) {
            return sendMsg({
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: `提问卡片发送失败：${r.error || '未知错误'}` }],
                isError: true,
              },
            });
          }
          if (r.liveWaitExpired) {
            return sendMsg({
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: '提问卡片已弹出并继续在网页端保持打开等待用户选择；请简要说明正在等待卡片作答后直接结束本回合，切勿在正文重复输出问题列表，用户提交后系统会自动把答案续发给你。' }],
              },
            });
          }
          const answers = Array.isArray(r.answers)
            ? r.answers.map((a) => `${a?.question || '问题'}: ${String(a?.answer || '').trim() || '用户没有回答'}`)
            : [];
          return sendMsg({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: answers.join('\n') || '用户没有回答' }],
            },
          });
        }

        const single = normalized.questions[0] || {};
        const r = await postInternal('/_internal/ask', {
          session,
          question: single.question || '',
          header: single.header || '需要确认',
          body: single.body,
          multiSelect: Boolean(single.multiSelect),
          options: Array.isArray(single.options) ? single.options : [],
          liveTimeoutMs: MCP_ASK_LIVE_WAIT_MS,
        }, { signal: askAbort.signal });
        if (!r.ok) {
          return sendMsg({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `提问卡片发送失败：${r.error || '未知错误'}` }],
              isError: true,
            },
          });
        }
        if (r.liveWaitExpired) {
          return sendMsg({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: '提问卡片已弹出并继续在网页端保持打开等待用户选择；请简要说明正在等待卡片作答后直接结束本回合，切勿在正文重复输出问题列表，用户提交后系统会自动把答案续发给你。' }],
            },
          });
        }
        const ans = String(r.answer || '').trim();
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: ans || '用户没有回答' }],
          },
        });
      } catch (err) {
        if (askAbort.signal.aborted) return; // 已被客户端取消，不再回写迟到响应
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `提问卡片通信失败：${err.message}` }],
            isError: true,
          },
        });
      } finally {
        if (inflightAskAborts.get(id) === askAbort) inflightAskAborts.delete(id);
      }
    }

    if (name === 'notify_user') {
      const title = String(args.title || '').trim();
      const message = String(args.message || '').trim();
      if (!title || /[\r\n]/.test(title)) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'title 必须是单行非空文本。' }], isError: true },
        });
      }
      if (!message) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'message 不能为空。' }], isError: true },
        });
      }
      try {
        const r = await postInternal('/_internal/notify', {
          session,
          title: title.slice(0, 120),
          message: message.slice(0, 4000),
        });
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{
              type: 'text',
              text: r.ok ? 'Update shown to the user.' : `进展卡片发送失败：${r.error || '未知错误'}`,
            }],
            ...(r.ok ? {} : { isError: true }),
          },
        });
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `进展卡片通信失败：${err.message}` }], isError: true },
        });
      }
    }

    if (name === 'exit_plan_mode') {
      try {
        const r = await postInternal('/_internal/plan/submit', {
          session,
          title: String(args.title || '').trim(),
          plan: String(args.plan || args.summary || '').trim(),
        });
        const dec = String(r.decision || '');
        let replyText = 'Plan submitted for user approval.';
        if (dec === 'approve') {
          replyText = `用户已批准计划并退出计划模式（当前模式：${r.targetMode || 'default'}），请立即按方案开始实施并验证。${r.feedback ? `\n补充说明：${r.feedback}` : ''}`;
        } else if (dec === 'revise') {
          replyText = `用户要求修改计划，请保持在计划模式下调整方案后重新提交确认。修改意见：${r.feedback || '请进一步细化方案'}`;
        } else if (dec === 'cancel') {
          replyText = '用户暂不执行该计划，请等待用户下一步指示。';
        } else if (dec === 'pending_post_turn') {
          replyText = '计划审批卡片已展示给用户。请停止当前输出，等待用户在卡片上点击「批准并执行」或提出修改意见。';
        }
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: replyText }],
            ...(r.ok ? {} : { isError: true }),
          },
        });
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `提交计划审批失败：${err.message}` }], isError: true },
        });
      }
    }

    if (name === 'subagent_run') {
      if (noSubagents) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: 'Nested subagents are disabled inside a subagent.' }],
            isError: true,
          },
        });
      }
      try {
        // 批量派发模式：一次 MCP 调用并发启动多个后台子代理，毫秒级齐发（对齐反重力原生子代理秒派体验）
        if (Array.isArray(args.tasks) && args.tasks.length === 0) {
          return sendMsg({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'tasks 不能为空数组；请传入至少 1 个子任务，或改传 prompt 派发单个子代理。' }) }],
              isError: true,
            },
          });
        }
        const batchTasks = Array.isArray(args.tasks) && args.tasks.length > 0 ? args.tasks : null;
        if (batchTasks) {
          const results = await Promise.all(batchTasks.map((t) => {
            const item = t && typeof t === 'object' ? t : {};
            return postInternal('/_internal/subagent/spawn', {
              session,
              fromMcp: true,
              description: item.description || args.description || '子代理任务',
              prompt: item.prompt || '',
              agentType: item.agent_type || item.agentType || args.agent_type || args.agentType || '',
              model: item.model || args.model || undefined,
              thought: item.thinking || item.thought || args.thinking || args.thought || undefined,
              runInBackground: true,
              cwd: item.cwd || args.cwd || undefined,
            }).catch((err) => ({ ok: false, error: err?.message || String(err) }));
          }));
          const okCount = results.filter((r) => r?.ok).length;
          return sendMsg({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: okCount > 0,
                  batch: true,
                  spawned: okCount,
                  total: results.length,
                  agents: results,
                  message: okCount > 0
                    ? `已并行启动 ${okCount}/${results.length} 个后台子代理。无需轮询，直接结束本轮输出后网关会自动等待全部完工并一次送回完整结果。`
                    : '批量启动子代理全部失败',
                }),
              }],
              ...(okCount > 0 ? {} : { isError: true }),
            },
          });
        }
        // 默认后台非阻塞立即返回（仅当显式传 run_in_background: false 时才前台等待），避免多子代理串行干等
        const rawBg = args.run_in_background ?? args.runInBackground;
        const runInBackground = rawBg === undefined ? true : Boolean(rawBg);
        const r = await postInternal('/_internal/subagent/spawn', {
          session,
          fromMcp: true,
          description: args.description || '子代理任务',
          prompt: args.prompt || '',
          agentType: args.agent_type || args.agentType || '',
          model: args.model || undefined,
          thought: args.thinking || args.thought || undefined,
          runInBackground,
          cwd: args.cwd || undefined,
        });
        if (!r.ok) {
          return sendMsg({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: `子代理启动失败：${r.error || '未知错误'}` }], isError: true },
          });
        }
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(r) }] },
        });
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `子代理通信失败：${err.message}` }], isError: true },
        });
      }
    }

    if (name === 'read_session') {
      try {
        const r = await postInternal('/_internal/session/read', {
          sessionId: args.session_id || args.sessionId || '',
          maxTurns: args.max_turns ?? args.maxTurns,
          fromTurn: args.from_turn ?? args.fromTurn,
          query: args.query,
        });
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(r) }],
            ...(r.ok ? {} : { isError: true }),
          },
        });
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `读取历史会话失败：${err.message}` }], isError: true },
        });
      }
    }

    const parseBool = (v, fallback = false) => {
      if (v === undefined || v === null || v === '') return fallback;
      if (typeof v === 'boolean') return v;
      if (typeof v === 'number') return v !== 0;
      const s = String(v).trim().toLowerCase();
      if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
      if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
      return Boolean(v);
    };

    if (name === 'flow_status') {
      try {
        const r = await postInternal('/_internal/flow/status', {
          session,
          jobId: args.job_id ?? args.jobId ?? '',
          wait: parseBool(args.wait, false),
          cancel: parseBool(args.cancel, false),
          timeoutMs: args.timeout_ms ?? args.timeoutMs,
        });
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(r) }],
            ...(r.ok ? {} : { isError: true }),
          },
        });
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `查询内嵌 Google Flow 状态失败：${err.message}` }], isError: true },
        });
      }
    }

    if (name === 'flow_inspect') {
      try {
        const r = await postInternal('/_internal/flow/inspect', {
          session,
          showWindow: Boolean(args.show_window ?? args.showWindow),
          probe: Boolean(args.probe),
          timeoutMs: args.timeout_ms ?? args.timeoutMs,
        });
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(r) }],
            ...(r.ok ? {} : { isError: true }),
          },
        });
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `探测内嵌 Google Flow 页面失败：${err.message}` }], isError: true },
        });
      }
    }

    if (name === 'flow_generate') {
      try {
        const r = await postInternal('/_internal/flow/generate', {
          session,
          mode: args.mode || 'image',
          prompt: args.prompt || '',
          aspectRatio: args.aspect_ratio ?? args.aspectRatio ?? '',
          resolution: args.resolution ?? '',
          model: args.model || '',
          count: args.count,
          referenceImages: args.reference_images ?? args.referenceImages ?? [],
          outputDir: args.output_dir ?? args.outputDir ?? 'flow-outputs',
          outputName: args.output_name ?? args.outputName ?? '',
          wait: parseBool(args.wait, true),
          showWindow: parseBool(args.show_window ?? args.showWindow, false),
          timeoutMs: args.timeout_ms ?? args.timeoutMs,
        });
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(r) }],
            ...(r.ok ? {} : { isError: true }),
          },
        });
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `调用内嵌 Google Flow 生成失败：${err.message}` }], isError: true },
        });
      }
    }

    if (name === 'gemini_status') {
      try {
        const r = await postInternal('/_internal/gemini/status', {
          session,
          jobId: args.job_id ?? args.jobId ?? '',
          wait: parseBool(args.wait, false),
          cancel: parseBool(args.cancel, false),
          timeoutMs: args.timeout_ms ?? args.timeoutMs,
        });
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(r) }],
            ...(r.ok ? {} : { isError: true }),
          },
        });
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `查询内嵌 Gemini 网页版状态失败：${err.message}` }], isError: true },
        });
      }
    }

    if (name === 'gemini_inspect') {
      try {
        const r = await postInternal('/_internal/gemini/inspect', {
          session,
          showWindow: Boolean(args.show_window ?? args.showWindow),
          probe: Boolean(args.probe),
          timeoutMs: args.timeout_ms ?? args.timeoutMs,
        });
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(r) }],
            ...(r.ok ? {} : { isError: true }),
          },
        });
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `探测内嵌 Gemini 网页版失败：${err.message}` }], isError: true },
        });
      }
    }

    if (name === 'gemini_run') {
      try {
        const r = await postInternal('/_internal/gemini/run', {
          session,
          prompt: args.prompt || '',
          mode: args.mode || 'chat',
          model: args.model || '',
          thinking: args.thinking ?? args.thinking_level ?? args.thinkingLevel ?? '',
          newChat: args.new_chat ?? args.newChat,
          conversationUrl: args.conversation_url ?? args.conversationUrl ?? '',
          wait: parseBool(args.wait, true),
          showWindow: parseBool(args.show_window ?? args.showWindow, false),
          timeoutMs: args.timeout_ms ?? args.timeoutMs,
        });
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(r) }],
            ...(r.ok ? {} : { isError: true }),
          },
        });
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `调用内嵌 Gemini 网页版执行失败：${err.message}` }], isError: true },
        });
      }
    }

    if (!noSubagents && name) {
      try {
        const r = await postInternal('/_internal/builtin-mcp/call', {
          tool: name,
          arguments: args,
          session,
        });
        if (!r?.unknownTool) {
          return sendMsg({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: r.ok ? (r.output || JSON.stringify(r)) : (r.error || r.output || JSON.stringify(r)) }],
              ...(r.ok ? {} : { isError: true }),
            },
          });
        }
      } catch (err) {
        return sendMsg({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `调用内置工具 ${name} 失败：${err.message}` }], isError: true },
        });
      }
    }

    return sendMsg({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      },
    });
  }

  return sendMsg({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

let inBuf = Buffer.alloc(0);

function pumpBuffer() {
  while (inBuf.length > 0) {
    // Support Content-Length framed MCP if client sends headers
    const headPreview = inBuf.slice(0, 32).toString('utf8');
    if (/^Content-Length:\s*\d+/i.test(headPreview)) {
      useContentLength = true;
      const sepIdx = inBuf.indexOf('\r\n\r\n');
      const altIdx = sepIdx >= 0 ? sepIdx : inBuf.indexOf('\n\n');
      const sepLen = sepIdx >= 0 ? 4 : 2;
      if (altIdx < 0) return;
      const headerStr = inBuf.slice(0, altIdx).toString('utf8');
      const m = headerStr.match(/Content-Length:\s*(\d+)/i);
      const len = m ? Number(m[1]) : 0;
      if (inBuf.length < altIdx + sepLen + len) return;
      const bodyBuf = inBuf.slice(altIdx + sepLen, altIdx + sepLen + len);
      inBuf = inBuf.slice(altIdx + sepLen + len);
      try {
        const parsed = JSON.parse(bodyBuf.toString('utf8'));
        handleRequest(parsed).catch((err) => {
          if (parsed?.id !== undefined && parsed?.id !== null) {
            sendMsg({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: String(err?.message || err) } });
          }
        });
      } catch { /* ignore */ }
      continue;
    }

    // Standard newline-delimited JSON-RPC stdio
    const nl = inBuf.indexOf(10);
    if (nl < 0) return;
    const line = inBuf.slice(0, nl).toString('utf8').trim();
    inBuf = inBuf.slice(nl + 1);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      handleRequest(parsed).catch((err) => {
        if (parsed?.id !== undefined && parsed?.id !== null) {
          sendMsg({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: String(err?.message || err) } });
        }
      });
    } catch { /* ignore */ }
  }
}

process.stdin.on('data', (chunk) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  pumpBuffer();
});
process.stdin.on('end', () => process.exit(0));
