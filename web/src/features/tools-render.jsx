import { useEffect, useState } from 'react';
import { renderReactHost } from '../shared/hosts.js';
import { KimiIcon } from '../shared/icons.jsx';
import { $, el, S, STATUS_LABEL, scrollBottom, api } from '../engine/core.js';
import { appendToThreadHost, keepLiveStatusAtBottom } from './composer.jsx';
import { breakAi } from './turn-render.jsx';
import { setStatus } from './session-controller.js';

/* ── diff delegates to shared public/shared/30-line-diff.js (single source of truth with lib/line-diff.mjs) ── */
const { diffLineStats: diffLineStatsExact, diffLineOps: lcsDiff, collapseDiffOpsToHunks } = window.AgyLineDiff;

function DiffView({ diffs }) {
  const list = Array.isArray(diffs) ? diffs : [];
  if (!list.length) return null;
  return (
    <div className="diff">
      {list.map((d, idx) => {
        const st = d.path ? countDiffStats([d]) : null;
        let lines = null;
        if (d.diff != null && d.oldText == null && d.newText == null) {
          lines = String(d.diff).split('\n').map((line) => ({
            cls: line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx',
            text: line,
          }));
        } else {
          lines = collapseDiffOpsToHunks(lcsDiff(d.oldText || '', d.newText || ''), 3).map((r) => (
            r.type === 'hunk'
              ? { cls: 'ctx', text: r.text }
              : {
                  cls: r.type === 'add' ? 'add' : r.type === 'del' ? 'del' : 'ctx',
                  text: (r.type === 'add' ? '+ ' : r.type === 'del' ? '- ' : '  ') + r.text,
                }
          ));
        }
        return (
          <div key={`${d.path || 'diff'}-${idx}`} className="diff-entry">
            {d.path && (
              <div className="dh">
                <span className="dh-ic"><KimiIcon name="pencil" /></span>
                <span className="dh-path" title={d.path}>{d.path}</span>
                {st && (st.added > 0 || st.removed > 0) && (
                  <span className="dh-stats">
                    {st.added > 0 && <span className="dh-add">{`+${st.added}`}</span>}
                    {st.removed > 0 && <span className="dh-del">{`−${st.removed}`}</span>}
                  </span>
                )}
              </div>
            )}
            <div className="diff-code">
              {lines.map((ln, lIdx) => (
                <div key={lIdx} className={`dl ${ln.cls}`}>{ln.text}</div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function renderDiff(diffs) {
  const host = el('div', 'diff-host');
  renderReactHost(host, <DiffView diffs={diffs} />);
  return host;
}

function formatOut(v) {
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

function parseToolRawInput(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractSkillName(ev) {
  const rawTitle = String(ev?.title || '').trim();
  const rawIn = parseToolRawInput(ev?.rawInput);
  const rawPath = String(
    ev?.path || rawIn?.Path || rawIn?.path || rawIn?.file_path || rawIn?.TargetFile || rawIn?.AbsolutePath || ''
  ).trim();
  const m = /[\\/]skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i.exec(rawPath);
  if (m && m[1]) return m[1];
  // 只在 kind 明确为 skill、或标题以 Skill 开头时才判定。
  // 不能全文匹配 "skill"：命令字符串里的路径/打印文本/注释带这个词会被误判成技能调用。
  const kindLc = String(ev?.kind || '').toLowerCase();
  if (kindLc === 'skill' || /^(?:use_)?skill\b/i.test(rawTitle)) {
    return String(rawIn?.skill || rawIn?.name || rawTitle.replace(/^(?:use_)?skill[:\s]*/i, '') || '').trim();
  }
  return '';
}

function classifyToolCategory(ev) {
  if (!ev) return 'other';
  if (extractSkillName(ev)) return 'skill';
  if (typeof isBrowserToolEvent === 'function' && isBrowserToolEvent(ev)) return 'browser';
  const kind = String(ev.kind || '').toLowerCase();
  const rawTitle = String(ev.title || '').trim();
  const rawIn = parseToolRawInput(ev.rawInput);
  if (kind === 'ls' || /^(?:list_dir|listing|ls)\b/i.test(rawTitle) || /^列出(?:目录)?/.test(rawTitle) || (rawIn && (rawIn.DirectoryPath || rawIn.dir) && !rawIn.Query && !rawIn.Pattern)) {
    return 'ls';
  }
  if (kind === 'glob' || /^(?:find_by_name|finding|glob)\b/i.test(rawTitle) || /^查找(?=\s|$|[:：])/.test(rawTitle) || (rawIn && rawIn.Pattern && rawIn.SearchDirectory)) {
    return 'glob';
  }
  if (kind === 'search' || kind === 'grep' || /^(?:grep_search|grep|searching|search|web_search|search_web|ripgrep)\b/i.test(rawTitle) || /^(?:搜索|网络搜索)(?=\s|$|[:：])/.test(rawTitle)) {
    return 'search';
  }
  if (kind === 'fetch' || /^(?:fetch_url|read_url_content|web_fetch|fetching|fetch)\b/i.test(rawTitle) || /^(?:抓取|浏览)(?=\s|$|[:：])/.test(rawTitle)) {
    return 'fetch';
  }
  if (kind === 'execute' || kind === 'bash' || /^(?:run_command|running[:：]?|run|exec|bash|cmd|shell|command_status)\b/i.test(rawTitle) || /^运行(?:命令)?[:：\s]*/.test(rawTitle)) {
    return 'execute';
  }
  if (kind === 'write' || kind === 'create' || /^(?:write_to_file|write_file|writing|write|creating|create)\b/i.test(rawTitle) || /^(?:写入|新建)(?=\s|$|[:：])/.test(rawTitle)) {
    return 'write';
  }
  if (kind === 'edit' || /^(?:edit_file|replace_file_content|multi_replace_file_content|editing|edit|modify|replace|update)\b/i.test(rawTitle) || /^编辑(?=\s|$|[:：])/.test(rawTitle)) {
    return 'edit';
  }
  if (kind === 'delete') return 'delete';
  if (kind === 'read' || /^(?:view_file|read_file|read_session|mcp__?agy-ask.*read_session|reading|read|view|open|file)\b/i.test(rawTitle) || /^读取(?=\s|$|[:：])/.test(rawTitle)) {
    return 'read';
  }
  if (kind === 'think') return 'think';
  return 'other';
}

function toolKindIcon(cat) {
  if (window.kimiIcon) {
    if (cat === 'skill') return window.kimiIcon('bolt');
    if (cat === 'execute' || cat === 'bash') return window.kimiIcon('terminal');
    if (cat === 'glob') return window.kimiIcon('tree-toggle');
    if (cat === 'ls') return window.kimiIcon('folder');
    if (cat === 'search' || cat === 'grep') return window.kimiIcon('search');
    if (cat === 'read') return window.kimiIcon('file');
    if (cat === 'edit') return window.kimiIcon('pencil');
    if (cat === 'write' || cat === 'create') return window.kimiIcon('file-edit');
    if (cat === 'browser') return window.kimiIcon('browser');
    if (cat === 'fetch') return window.kimiIcon('globe');
    if (cat === 'think') return window.kimiIcon('thinking');
  }
  return null;
}

function splitKimiPath(rawPath) {
  const norm = String(rawPath || '').replace(/^\/([A-Za-z]:[\\/])/, '$1').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return { dir: '', file: '', full: '' };
  const idx = norm.lastIndexOf('/');
  if (idx < 0) return { dir: '', file: norm, full: norm };
  const file = norm.slice(idx + 1);
  const dirParts = norm.slice(0, idx).split('/').filter(Boolean);
  const tailDir = dirParts.length > 2 ? '…/' + dirParts.slice(-2).join('/') : dirParts.join('/');
  return { dir: tailDir, file, full: String(rawPath) };
}

function countDiffStats(diffs) {
  if (!Array.isArray(diffs) || !diffs.length) return null;
  let added = 0;
  let removed = 0;
  for (const d of diffs) {
    if (!d || typeof d !== 'object') continue;
    if (d.added != null || d.removed != null) {
      added += Number(d.added || 0);
      removed += Number(d.removed || 0);
      continue;
    }
    if (d.diff != null && d.oldText == null && d.newText == null) {
      for (const ln of String(d.diff).split('\n')) {
        if (ln.startsWith('+') && !ln.startsWith('+++')) added += 1;
        else if (ln.startsWith('-') && !ln.startsWith('---')) removed += 1;
      }
      continue;
    }
    const st = diffLineStatsExact(d.oldText ?? '', d.newText ?? '');
    added += st.added;
    removed += st.removed;
  }
  return (added || removed) ? { added, removed } : null;
}

function extractToolCountChip(ev, cat) {
  const st = String(ev?.status || '').toLowerCase();
  if (st !== 'completed' && st !== 'ok') return '';
  const out = typeof ev?.rawOutput === 'string' ? ev.rawOutput.trim() : '';
  if (!out) return '';
  if (cat === 'read') {
    const lines = out.split(/\r?\n/).filter(Boolean).length;
    if (lines > 0) return `${lines} 行`;
  } else if (cat === 'glob') {
    const m = /(\d+)\s*(?:files?|个文件|results?)/i.exec(out);
    if (m) return `${m[1]} 个文件`;
    const lines = out.split(/\r?\n/).filter((l) => l.trim() && !/^Found\s+\d+/i.test(l) && !/^No files/i.test(l)).length;
    if (lines > 0) return `${lines} 个文件`;
  } else if (cat === 'search') {
    const m = /(\d+)\s*(?:matches?|results?|个结果|条结果)/i.exec(out);
    if (m) return `${m[1]} 结果`;
    const lines = out.split(/\r?\n/).filter((l) => l.trim() && !/^No results/i.test(l)).length;
    if (lines > 0) return `${lines} 结果`;
  } else if (cat === 'ls') {
    const lines = out.split(/\r?\n/).filter((l) => l.trim()).length;
    if (lines > 0) return `${lines} 项`;
  }
  return '';
}

function formatToolLead(ev) {
  const cat = classifyToolCategory(ev);
  const rawTitle = String(ev.title || '').trim();
  const rawIn = parseToolRawInput(ev.rawInput);
  const isReadSession = /(?:^|[_-])read_session$/i.test(rawTitle) || /^读取历史会话/.test(rawTitle);
  if (isReadSession) {
    const sid = rawIn?.session_id || rawIn?.sessionId || '';
    const label = /^读取历史会话[:：]\s*(.+)/.exec(rawTitle)?.[1]
      || (sid ? `历史会话 ${String(sid).slice(0, 8)}` : '历史会话');
    return {
      verb: '读取',
      parts: { dir: '', file: '', full: '' },
      dimText: label,
      countChip: '',
      diffStat: null,
    };
  }

  if (cat === 'skill') {
    const skillName = extractSkillName(ev) || 'Skill';
    const args = String(rawIn?.args || rawIn?.reason || rawIn?.description || '').trim();
    return {
      verb: 'Skill',
      parts: { dir: '', file: skillName, full: ev.path || skillName },
      dimText: args ? (args.length > 72 ? args.slice(0, 72) + '…' : args) : '',
      countChip: '',
      diffStat: null,
    };
  }

  if (cat === 'browser') {
    const desc = typeof describeBrowserToolOp === 'function' ? describeBrowserToolOp(ev) : null;
    return {
      verb: '浏览器',
      parts: { dir: '', file: desc?.label || '浏览器操作', full: '' },
      dimText: desc?.detail || '',
      countChip: '',
      diffStat: null,
    };
  }

  const verbMap = {
    read: '读取',
    edit: '编辑',
    write: '写入',
    create: '写入',
    delete: '删除',
    execute: '运行',
    bash: '运行',
    glob: '查找',
    ls: '列目录',
    search: /^(?:web_search|search_web|网络搜索)/i.test(rawTitle) ? '网络搜索' : '搜索',
    fetch: '抓取',
    think: '思考',
  };
  let verb = verbMap[cat] || '调用';

  let rawPath = ev.path || rawIn?.TargetFile || rawIn?.AbsolutePath || rawIn?.Path || rawIn?.file_path || rawIn?.path || rawIn?.DirectoryPath || rawIn?.SearchDirectory || rawIn?.SearchPath || '';
  let remainder = rawTitle
    .replace(/^(read_file|view_file|reading|read|view|open|edit_file|replace_file_content|multi_replace_file_content|editing|edit|write_to_file|write_file|writing|write|creating|create|file|run_command|running[:：]?|run|execute|bash|find_by_name|finding|glob|list_dir|listing|ls|grep_search|grep|search_web|web_search|searching|search|fetch_url|read_url_content|web_fetch|fetching|fetch|列出目录|列出|运行命令[:：]?|运行|读取|写入|新建|编辑|查找|搜索|抓取)(?:\s+|$)/i, '')
    .replace(/^file(?:\s+|$)/i, '')
    .trim();

  if (cat === 'execute') {
    const cmdText = String(rawIn?.CommandLine || rawIn?.command || rawIn?.cmd || remainder || '').trim();
    return {
      verb,
      parts: { dir: '', file: '', full: '' },
      dimText: cmdText,
      countChip: '',
      diffStat: null,
    };
  }

  if (cat === 'glob') {
    const pat = String(rawIn?.Pattern || rawIn?.pattern || rawIn?.glob || remainder || '').trim();
    const scope = String(rawIn?.SearchDirectory || rawIn?.path || rawIn?.cwd || rawPath || '').trim();
    return {
      verb,
      parts: { dir: '', file: pat, full: scope || pat },
      dimText: scope && scope !== pat ? scope : '',
      countChip: extractToolCountChip(ev, cat),
      diffStat: null,
    };
  }

  if (cat === 'search') {
    const query = String(rawIn?.Query || rawIn?.query || rawIn?.pattern || rawIn?.regex || remainder || '').trim();
    const scope = String(rawIn?.SearchPath || rawIn?.path || rawIn?.domain || rawPath || '').trim();
    return {
      verb,
      parts: { dir: '', file: query, full: scope || query },
      dimText: scope && scope !== query ? scope : '',
      countChip: extractToolCountChip(ev, cat),
      diffStat: null,
    };
  }

  if (cat === 'fetch') {
    const urlStr = String(rawIn?.url || rawIn?.Url || remainder || '').trim();
    return {
      verb,
      parts: { dir: '', file: '', full: urlStr },
      dimText: urlStr,
      countChip: '',
      diffStat: null,
    };
  }

  if (!rawPath && /^[\\/]?[A-Za-z]:[\\/]|^\//.test(remainder)) {
    rawPath = remainder;
  }
  const parts = splitKimiPath(rawPath);
  if (rawPath) {
    const normTitlePath = remainder.replace(/^\/([A-Za-z]:[\\/])/, '$1').replace(/\\/g, '/').replace(/\.\.\.$/, '');
    const normTarget = rawPath.replace(/^\/([A-Za-z]:[\\/])/, '$1').replace(/\\/g, '/');
    if (
      !remainder
      || remainder === parts.file
      || normTarget === normTitlePath
      || normTarget.startsWith(normTitlePath)
      || normTitlePath.startsWith(normTarget)
      || normTarget.endsWith('/' + normTitlePath)
      || /[\\/]/.test(remainder)
    ) {
      remainder = '';
    }
  }

  const diffStat = countDiffStats(ev.diffs);
  const countChip = diffStat ? '' : extractToolCountChip(ev, cat);
  return { verb, parts, dimText: remainder, countChip, diffStat };
}

function paintToolLead(leadEl, ev) {
  leadEl.innerHTML = '';
  const { verb, parts, dimText, countChip, diffStat } = formatToolLead(ev);
  leadEl.appendChild(el('span', 'tl-name', verb));
  if (parts.file) {
    if (parts.dir) leadEl.appendChild(el('span', 'tl-faint', parts.dir + '/'));
    const fEl = el('span', 'tl-file', parts.file);
    fEl.title = parts.full || parts.file;
    leadEl.appendChild(fEl);
  }
  if (dimText) {
    const dEl = el('span', 'tl-dim', dimText);
    dEl.title = dimText;
    leadEl.appendChild(dEl);
  }
  if (countChip) {
    leadEl.appendChild(el('span', 'tl-faint', countChip));
  }
  if (diffStat) {
    if (diffStat.added > 0) leadEl.appendChild(el('span', 'tl-add', `+${diffStat.added}`));
    if (diffStat.removed > 0) leadEl.appendChild(el('span', 'tl-del', `−${diffStat.removed}`));
  }
}

function ToolBodyView({ ev }) {
  const gallery = Array.isArray(ev?.images)
    ? ev.images.filter((im) => im && im.data).map((im, idx) => ({
        src: `data:${im.mimeType || 'image/png'};base64,${im.data}`,
        name: `截图-${idx + 1}`,
      }))
    : [];
  return (
    <>
      {ev?.diffs?.length > 0 && <DiffView diffs={ev.diffs} />}
      {gallery.length > 0 && (
        <div className="tl-imgs">
          {gallery.map((item, idx) => (
            <button
              key={idx}
              type="button"
              className="tl-img-btn"
              title="点击查看大图"
              onClick={(e) => {
                e.stopPropagation();
                if (typeof openMediaLightbox === 'function') openMediaLightbox(gallery, idx);
              }}
            >
              <img src={item.src} alt={item.name} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {ev?.rawInput ? <pre className="inp">{formatOut(ev.rawInput)}</pre> : null}
      {ev?.rawOutput ? <pre className="out">{formatOut(ev.rawOutput)}</pre> : null}
    </>
  );
}

function populateToolBody(line, body) {
  if (!line || !body) return;
  const ev = line._ev || {};
  renderReactHost(body, <ToolBodyView ev={ev} />);
  line._bodyDirty = false;
}

function renderTool(ev) {
  const ttl = String(ev.title || '');
  const kind = String(ev.kind || 'other').toLowerCase();
  const isMetaTool = (kind === 'other' || !ev.kind)
    && (/(?:ask_user|notify_user|exit_plan_mode|提交计划审批|subagent_(?:run|resume|status|stop|close)|update_steps|invoke_subagent|run_workflow)/i.test(ttl) || (/agy-ask/i.test(ttl) && !/read_session/i.test(ttl)));
  if (isMetaTool) return;
  breakAi();
  const line = el('div', 'tool-line');
  line.dataset.id = ev.id;
  line._ev = { ...ev };
  line._bodyDirty = true;
  const head = el('div', 'tl-head');
  const ti = el('span', 'ti');
  const cat = classifyToolCategory(ev);
  line.dataset.toolCat = cat;
  const svg = toolKindIcon(cat);
  if (svg) ti.appendChild(svg);
  else ti.textContent = KIND_ICON[cat] || KIND_ICON[ev.kind] || KIND_ICON.other;
  head.appendChild(ti);

  const lead = el('span', 'tl-lead');
  paintToolLead(lead, line._ev);
  head.appendChild(lead);

  const statusKey = ev.status || (S._replaying ? 'completed' : 'running');
  const isRunning = !S._replaying && (!statusKey || statusKey === 'running' || statusKey === 'in_progress' || statusKey === 'pending');
  const isFailed = statusKey === 'failed' || statusKey === 'error';
  line.dataset.status = statusKey;
  line.classList.toggle('is-running', isRunning);
  line.classList.toggle('is-failed', isFailed);
  line._startedAt = Number(ev.ts) || Date.now();
  const liveDot = el('span', 'tl-live-dot');
  liveDot.setAttribute('aria-hidden', 'true');
  head.insertBefore(liveDot, ti);
  const durEl = el('span', 'tl-dur', '');
  head.appendChild(durEl);
  const st = el('span', 'ts', statusKey === 'completed' || statusKey === 'ok' ? '' : (STATUS_LABEL[statusKey] || statusKey));
  st.dataset.s = statusKey;
  head.appendChild(st);
  if (window.kimiIcon) {
    const ch = el('span', 'tl-chev');
    ch.appendChild(window.kimiIcon('chevron-right'));
    head.appendChild(ch);
  }

  const body = el('div', 'tl-body');
  head.addEventListener('click', () => {
    const opening = !line.classList.contains('open');
    if (opening && line._bodyDirty) populateToolBody(line, body);
    line.classList.toggle('open', opening);
  });
  line.appendChild(head);
  line.appendChild(body);
  appendToThreadHost(line);
  S.tools.set(ev.id, line);
  scrollBottom();
}

function updateTool(ev) {
  const line = S.tools.get(ev.id);
  if (!line) return;
  const prev = line._ev || {};
  line._ev = {
    ...prev,
    ...ev,
    title: ev.title || prev.title,
    kind: ev.kind || prev.kind,
    path: ev.path || prev.path,
    rawInput: ev.rawInput !== undefined ? ev.rawInput : prev.rawInput,
    diffs: ev.diffs?.length ? ev.diffs : prev.diffs,
    images: ev.images?.length ? ev.images : prev.images,
  };
  const lead = line.querySelector('.tl-lead');
  if (lead) paintToolLead(lead, line._ev);
  const ti = line.querySelector('.ti');
  const nextCat = classifyToolCategory(line._ev);
  line.dataset.toolCat = nextCat;
  if (ti) {
    const svg = toolKindIcon(nextCat);
    if (svg) {
      ti.innerHTML = '';
      ti.appendChild(svg);
    }
  }
  const st = line.querySelector('.ts');
  const statusKey = ev.status || '';
  const isRunning = !S._replaying && (!statusKey || statusKey === 'running' || statusKey === 'in_progress' || statusKey === 'pending');
  const isFailed = statusKey === 'failed' || statusKey === 'error';
  line.dataset.status = statusKey;
  line.classList.toggle('is-running', isRunning);
  line.classList.toggle('is-failed', isFailed);
  if (!isRunning) {
    const durEl = line.querySelector('.tl-dur');
    if (durEl && line._startedAt) {
      const sec = Math.max(0, Math.round((Date.now() - line._startedAt) / 1000));
      durEl.textContent = sec >= 2 ? `${sec}s` : '';
    }
  }
  if (st) {
    st.textContent = (statusKey === 'completed' || statusKey === 'ok') ? '' : (STATUS_LABEL[statusKey] || statusKey);
    st.dataset.s = statusKey;
  }
  const body = line.querySelector('.tl-body');
  if (line.classList.contains('open')) {
    populateToolBody(line, body);
  } else {
    line._bodyDirty = true;
  }
  scrollBottom();
}

function PlanBoxView({ entries }) {
  return (
    <>
      <div className="ph">执行计划</div>
      <ol>
        {entries.map((e, idx) => (
          <li key={idx} data-s={e.status || ''}>{e.content || e.title || ''}</li>
        ))}
      </ol>
    </>
  );
}

function renderPlan(entries) {
  if (!entries.length) return;
  const host = threadHost();
  const tailEl = (liveStatusEl && host.lastElementChild === liveStatusEl)
    ? liveStatusEl.previousElementSibling
    : host.lastElementChild;
  let box = tailEl;
  if (!box || !box.classList.contains('planbox')) {
    box = el('div', 'planbox');
    appendToThreadHost(box);
  }
  renderReactHost(box, <PlanBoxView entries={entries} />);
  breakAi();
  scrollBottom();
}

const permCardUpdaters = new Map();

function PermCardView({ ev, isReplay }) {
  const initialExpired = Boolean(
    ev.chosenOptionId === null
    || (isReplay && ev.chosenOptionId === undefined && ev.permId && S.pendingPermIds && !S.pendingPermIds.has(ev.permId)),
  );
  const [chosenId, setChosenId] = useState(ev.chosenOptionId !== undefined ? ev.chosenOptionId : undefined);
  const [expired, setExpired] = useState(initialExpired);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!ev.permId) return undefined;
    const key = String(ev.permId);
    permCardUpdaters.set(key, (optionId) => {
      if (optionId) setChosenId(optionId);
      else setExpired(true);
    });
    return () => { permCardUpdaters.delete(key); };
  }, [ev.permId]);

  const answered = chosenId !== undefined || expired;

  const handlePick = async (optionId) => {
    if (answered || submitting) return;
    setSubmitting(true);
    try {
      await api('/api/session/' + S.sid + '/answer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ permId: ev.permId, optionId }),
      });
      setChosenId(optionId);
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="pt">
        {`需要授权：${ev.title || ''}`}
        {expired && <span className="perm-expired">（已失效）</span>}
      </div>
      {ev.toolCall?.path && <div className="ps">{ev.toolCall.path}</div>}
      {ev.toolCall?.diffs?.length > 0 && <DiffView diffs={ev.toolCall.diffs} />}
      <div className="pa">
        {(ev.options || []).map((o) => {
          const picked = answered && chosenId === o.optionId;
          const baseLabel = o.name || o.optionId || '';
          return (
            <button
              key={o.optionId || baseLabel}
              type="button"
              data-kind={o.kind || ''}
              data-option-id={o.optionId || ''}
              data-base-label={baseLabel}
              disabled={answered || submitting}
              onClick={() => handlePick(o.optionId)}
            >
              {baseLabel + (picked ? '（已选择）' : '')}
            </button>
          );
        })}
      </div>
    </>
  );
}

function updatePermCard(permId, optionId) {
  if (!permId) return;
  const fn = permCardUpdaters.get(String(permId));
  if (fn) {
    fn(optionId);
    return;
  }
  const card = document.querySelector(`.perm[data-perm-id="${CSS.escape(String(permId))}"]`);
  if (!card) return;
  card.querySelectorAll('.pa button').forEach((b) => {
    b.disabled = true;
    const baseLabel = b.dataset.baseLabel || b.textContent.replace(/（已选择）$/, '');
    b.textContent = (optionId && b.dataset.optionId === optionId) ? `${baseLabel}（已选择）` : baseLabel;
  });
}

function renderPerm(ev, isReplay = false) {
  breakAi();
  const card = el('div', 'perm');
  if (ev.permId) card.dataset.permId = ev.permId;
  renderReactHost(card, <PermCardView ev={ev} isReplay={isReplay} />);
  appendToThreadHost(card);
  scrollBottom();
}

export {
  diffLineStatsExact, renderDiff, classifyToolCategory, toolKindIcon, splitKimiPath, countDiffStats,
  extractToolCountChip, formatToolLead, paintToolLead, populateToolBody,
  renderTool, updateTool, renderPlan, updatePermCard, renderPerm,
};
