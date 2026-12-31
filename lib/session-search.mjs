import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_REVIEW_ANNOTATIONS = 50;

export function normalizeReviewAnnotation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const quote = String(raw.quote || '').trim();
  const note = String(raw.note || '').trim();
  if (!quote || !note) return null;
  const rawId = String(raw.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  const id = rawId || ('ann_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10));
  const prefix = String(raw.prefix || '').slice(0, 80);
  const suffix = String(raw.suffix || '').slice(0, 80);
  const msgTextHash = String(raw.msgTextHash || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  const turnIndex = Number.isFinite(Number(raw.turnIndex)) ? Math.max(-1, Math.floor(Number(raw.turnIndex))) : -1;
  const now = Date.now();
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Number(raw.createdAt) : now;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : createdAt;
  return {
    id,
    quote,
    note,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    ...(turnIndex >= 0 ? { turnIndex } : {}),
    ...(msgTextHash ? { msgTextHash } : {}),
    createdAt,
    updatedAt,
  };
}

export function normalizeReviewAnnotationsList(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const norm = normalizeReviewAnnotation(item);
    if (!norm || seen.has(norm.id)) continue;
    seen.add(norm.id);
    out.push(norm);
    if (out.length >= MAX_REVIEW_ANNOTATIONS) break;
  }
  return out;
}

export function normalizeReviewPack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const items = normalizeReviewAnnotationsList(raw.items);
  if (!items.length) return null;
  const summary = String(raw.summary || '').trim();
  return {
    ...(summary ? { summary } : {}),
    items,
  };
}

export function buildReviewRejectionPrompt(reviewPack) {
  const pack = normalizeReviewPack(reviewPack);
  if (!pack) return '';
  const lines = [`[用户对以上回复做了 ${pack.items.length} 处批注并打回修改，请逐条核实并重新回复]`];
  if (pack.summary) {
    lines.push(`总体要求：${pack.summary}`);
  }
  pack.items.forEach((ann, idx) => {
    const quoted = ann.quote.replace(/\r?\n/g, '\n> ');
    lines.push('', `批注 ${idx + 1}：`, `> ${quoted}`, `意见：${ann.note}`);
  });
  return lines.join('\n');
}

const HIDDEN_SEARCH_TOOL_RE = /(?:ask_user|notify_user|exit_plan_mode|提交计划审批|subagent_run|update_steps|invoke_subagent|run_workflow)/i;

function isHiddenSearchTool(title) {
  const t = String(title || '');
  return HIDDEN_SEARCH_TOOL_RE.test(t) || (/agy-ask/i.test(t) && !/read_session/i.test(t));
}

function buildSearchSnippet(text, idx, qLen) {
  const ctxBefore = 32;
  const ctxAfter = 48;
  const winStart = Math.max(0, idx - ctxBefore);
  const winEnd = Math.min(text.length, idx + qLen + ctxAfter);
  const normClean = (str) => String(str || '').replace(/(?:\\r\\n|\\r|\\n|\\t|\s)+/g, ' ');
  const normHit = (str) => String(str || '').replace(/\s+/g, ' ');
  const beforePart = (winStart > 0 ? '…' : '') + normClean(text.slice(winStart, idx)).replace(/^ +/, '');
  const hitPart = normHit(text.slice(idx, idx + qLen));
  const afterPart = normClean(text.slice(idx + qLen, winEnd)).replace(/ +$/, '') + (winEnd < text.length ? '…' : '');
  return {
    snippet: beforePart + hitPart + afterPart,
    matchStart: beforePart.length,
    matchLen: hitPart.length,
  };
}

export function searchSessionEvents(events, rawQuery, opts = {}) {
  const query = String(rawQuery || '').trim();
  if (!query) return { query: '', total: 0, truncated: false, matches: [] };
  const list = Array.isArray(events) ? events : [];
  const needle = query.toLowerCase();
  const maxMatches = Math.max(1, Math.min(2000, Number(opts.limit) || 500));
  const prioritizeDialogue = Boolean(opts.prioritizeDialogue);
  const maxPerEvent = 50;
  const step = Math.max(1, needle.length);

  const primaryMatches = [];
  const secondaryMatches = [];
  const matches = [];
  let total = 0;
  let truncated = false;
  let turnIndex = -1;
  let turnEventIndex = 0;
  let turnMsgId = '';
  let turnTs = 0;
  let perTurnOcc = { user: 0, ai: 0, thought: 0, notify: 0, ask: 0, error: 0 };

  for (let i = 0; i < list.length; i++) {
    const ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    if (ev.t === 'user') {
      turnIndex += 1;
      turnEventIndex = i;
      turnMsgId = ev.msgId ? String(ev.msgId) : '';
      turnTs = Number(ev.ts || 0);
      perTurnOcc = { user: 0, ai: 0, thought: 0, notify: 0, ask: 0, error: 0 };
    }

    let kind = '';
    let toolId = '';
    let text = '';
    if (ev.t === 'user') {
      const rawUserText = String(ev.rawText !== undefined ? ev.rawText : (ev.text || '')).trim();
      if (ev.hidden || ev.isAutoResume || /^\[系统提示：服务刚发生重启/.test(rawUserText)) continue;
      kind = 'user';
      text = [ev.quote?.text ? String(ev.quote.text) : '', String(ev.text || ev.rawText || '')].filter(Boolean).join('\n');
    } else if (ev.t === 'chunk') {
      kind = 'ai';
      text = String(ev.text || '');
    } else if (ev.t === 'thought') {
      kind = 'thought';
      text = String(ev.text || '');
    } else if (ev.t === 'notify') {
      kind = 'notify';
      text = [ev.title, ev.message].filter(Boolean).join('\n');
    } else if (ev.t === 'tool') {
      if (isHiddenSearchTool(ev.title)) continue;
      kind = 'tool';
      toolId = ev.id ? String(ev.id) : '';
      const diffPaths = Array.isArray(ev.diffs) ? ev.diffs.map((d) => d?.path).filter(Boolean) : [];
      text = [ev.title, ...diffPaths, String(ev.rawOutput || '')].filter(Boolean).join('\n');
    } else if (ev.t === 'ask') {
      kind = 'ask';
      text = [ev.question || ev.header, ev.chosenAnswer, ev.text].filter(Boolean).join('\n');
    } else if (ev.t === 'error') {
      kind = 'error';
      text = String(ev.message || ev.text || '');
    } else {
      continue;
    }

    if (!text) continue;
    const low = text.toLowerCase();
    let pos = 0;
    let eventHits = 0;
    const isSecondary = kind === 'tool' || kind === 'thought';
    while (eventHits < maxPerEvent) {
      const hitAt = low.indexOf(needle, pos);
      if (hitAt < 0) break;
      pos = hitAt + step;
      eventHits += 1;
      total += 1;
      const occInKind = kind === 'tool' ? (eventHits - 1) : (perTurnOcc[kind] || 0);
      if (kind !== 'tool') perTurnOcc[kind] = occInKind + 1;

      if (prioritizeDialogue) {
        const bucket = isSecondary ? secondaryMatches : primaryMatches;
        if (bucket.length < maxMatches) {
          const { snippet, matchStart, matchLen } = buildSearchSnippet(text, hitAt, needle.length);
          bucket.push({
            matchIndex: 0,
            turnIndex,
            turnEventIndex,
            turnMsgId,
            eventIndex: i,
            kind,
            toolId,
            occInKind,
            snippet,
            matchStart,
            matchLen,
            ts: Number(ev.ts || turnTs || 0),
          });
        } else {
          truncated = true;
        }
      } else if (matches.length < maxMatches) {
        const { snippet, matchStart, matchLen } = buildSearchSnippet(text, hitAt, needle.length);
        matches.push({
          matchIndex: matches.length,
          turnIndex,
          turnEventIndex,
          turnMsgId,
          eventIndex: i,
          kind,
          toolId,
          occInKind,
          snippet,
          matchStart,
          matchLen,
          ts: Number(ev.ts || turnTs || 0),
        });
      } else {
        truncated = true;
      }
    }
  }

  if (prioritizeDialogue) {
    const combined = primaryMatches.concat(secondaryMatches).slice(0, maxMatches);
    combined.forEach((m, idx) => { m.matchIndex = idx; });
    if (total > combined.length) truncated = true;
    return { query, total, truncated, matches: combined };
  }

  return { query, total, truncated, matches };
}

/**
 * 跨会话全局全文搜索：
 * - 按最近更新时间降序扫描全部会话
 * - 未加载进内存的会话先做原始文件快速文本预检，命中才解析，避免常驻内存膨胀
 */
export function createSessionGlobalSearch({ panelSessions, SESSIONS_DIR }) {
  return function searchAllSessions(rawQuery, opts = {}) {
    const query = String(rawQuery || '').trim();
    if (!query) {
      return { query: '', totalSessions: 0, totalMatches: 0, truncated: false, groups: [] };
    }
    const needle = query.toLowerCase();
    const jsonNeedle = JSON.stringify(query).slice(1, -1).toLowerCase();
    const maxSessions = Math.max(1, Math.min(200, Number(opts.limit) || 60));
    const perSession = Math.max(1, Math.min(30, Number(opts.perSession) || 10));
    const includeArchived = Boolean(opts.includeArchived);
    const ordered = [...panelSessions.values()]
      .filter((s) => s && (includeArchived || !s.archived))
      .sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));

    const groups = [];
    let totalSessions = 0;
    let totalMatches = 0;
    let truncated = false;

    for (const s of ordered) {
      const title = String(s.title || '新会话');
      const titleHit = title.toLowerCase().includes(needle);
      let evList = null;
      if (s._eventsLoaded && Array.isArray(s.events)) {
        evList = s.events;
      } else {
        const fp = path.join(SESSIONS_DIR, `${s.id}.json`);
        try {
          if (fs.existsSync(fp)) {
            const raw = fs.readFileSync(fp, 'utf8');
            const rawLow = raw.toLowerCase();
            if (rawLow.includes(needle) || (jsonNeedle !== needle && rawLow.includes(jsonNeedle))) {
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed?.events)) evList = parsed.events;
            }
          }
        } catch {
          evList = null;
        }
      }

      const res = evList
        ? searchSessionEvents(evList, query, { limit: perSession, prioritizeDialogue: true })
        : { query, total: 0, truncated: false, matches: [] };
      const hitTotal = Number(res.total || 0) + (titleHit && !res.total ? 1 : 0);
      if (!titleHit && hitTotal <= 0) continue;

      totalSessions += 1;
      totalMatches += hitTotal;
      if (groups.length < maxSessions) {
        groups.push({
          sessionId: s.id,
          title,
          emoji: s.emoji || '',
          cwd: s.cwd || '',
          archived: Boolean(s.archived),
          pinned: Boolean(s.pinned),
          updatedAt: Number(s.updatedAt || s.createdAt || 0),
          titleHit,
          total: hitTotal,
          matches: res.matches || [],
        });
      } else {
        truncated = true;
      }
    }

    return { query, totalSessions, totalMatches, truncated, groups };
  };
}
