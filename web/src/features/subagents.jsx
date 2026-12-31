import { renderReactHost } from '../shared/hosts.js';
import {
  syncSingleBarPopover,
  syncBarPopoversGeometry,
  clampBarPopoverPosition,
  initComposerBarContextMenu,
  syncStatusPillsBarVisibility,
} from './composer-bar-menu.js';

/* ── Kimi Code 1:1 Subagents (Inline Cards, Live Right Inspector & Background Popover) ── */
const SUB_BRANCH_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="12" cy="18" r="2.5"/><path d="M6 8.5v2a4 4 0 0 0 4 4h4a4 4 0 0 0 4-4v-2"/><path d="M12 14.5v1"/></svg>';
const SUB_BOT_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="7" width="16" height="12" rx="3.5"/><path d="M12 7V4"/><circle cx="12" cy="3" r="1"/><circle cx="9.5" cy="13" r="1.2" fill="currentColor" stroke="none"/><circle cx="14.5" cy="13" r="1.2" fill="currentColor" stroke="none"/><path d="M9.5 16h5"/></svg>';
const SUB_CLOCK_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
let bgAgentsTimer = null;
let subRightLiveCtx = null;

function formatSubModelLabel(modelId) {
  if (!modelId) return S.modelId || '当前模型';
  const found = (S.models || []).find((m) => m.id === modelId);
  return found ? (found.displayName || found.name || modelId) : String(modelId).replace(/^custom:[^:]+:/, '');
}

function fmtElapsedSec(startedAt, endedAt) {
  const sec = Math.max(0, Math.floor(((endedAt || Date.now()) - (startedAt || Date.now())) / 1000));
  if (sec < 60) return `${sec}秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}分${s}秒`;
}

function resetSubagentsState() {
  if (bgAgentsTimer) { clearInterval(bgAgentsTimer); bgAgentsTimer = null; }
  S.subagents.clear();
  S.subagentNodes.clear();
  S.activeSubagentId = null;
  S.bgAgentsPopOpen = false;
  subRightLiveCtx = null;
  if ($('bgAgentsPopover')) $('bgAgentsPopover').hidden = true;
  renderBgAgentsBar();
  S.rpTabs = S.rpTabs.filter((t) => t.kind !== 'agent');
  if (S.rightTab === 'agent') {
    S.rpActiveId = S.rpTabs[0]?.id || null;
    S.rightTab = S.rpTabs[0]?.kind || 'launcher';
    if ($('rightPanel')) {
      $('rightPanel').hidden = true;
      syncRightPanelIcon();
    }
  }
}

function upsertSubagentRecord(sub, opts = {}) {
  if (!sub || !sub.id) return null;
  const prev = S.subagents.get(sub.id);
  if (opts.preferExisting && prev) {
    const merged = {
      ...sub,
      ...prev,
      events: Array.isArray(prev.events) && prev.events.length ? prev.events : (Array.isArray(sub.events) ? sub.events : []),
    };
    S.subagents.set(sub.id, merged);
    return merged;
  }
  const merged = prev
    ? { ...prev, ...sub, events: Array.isArray(sub.events) && sub.events.length ? sub.events : (prev.events || []) }
    : { ...sub, events: Array.isArray(sub.events) ? sub.events : [] };
  S.subagents.set(sub.id, merged);
  return merged;
}

function buildSubagentSubline(sub) {
  const rawType = String(sub.agentType || '').trim();
  const type = rawType && rawType !== 'explore' && rawType !== 'general' ? rawType : '';
  const modelTxt = formatSubModelLabel(sub.model);
  const effTxt = sub.thought ? (EFFORT_LABEL[sub.thought] || sub.thought) : '';
  const toolCnt = Number(sub.toolCount || 0) || (Array.isArray(sub.events) ? sub.events.filter((e) => e && e.t === 'tool').length : 0);
  return [
    type,
    modelTxt,
    effTxt,
    toolCnt > 0 ? `${toolCnt} 次工具` : '',
  ].filter(Boolean).join(' · ');
}

function formatSubagentBriefText(sub) {
  if (!sub) return '';
  if (sub.status === 'running') {
    return String(sub.activityText || '').trim() || '正在启动并连接模型…';
  }
  const parts = [];
  if (sub.stalled) {
    parts.push(sub.error || '超过 3 分钟无进展，已交由主模型接手');
  } else if (sub.error) {
    parts.push(String(sub.error).trim());
  }
  const rawResult = String(sub.resultText || '').trim();
  if (rawResult) {
    const cleaned = rawResult
      .replace(/\r\n?/g, '\n')
      .replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => {
        const trimmed = String(code || '').trim();
        return trimmed.length > 260 ? '[代码片段]' : trimmed;
      })
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (cleaned) parts.push(cleaned);
  }
  const joined = parts.join('\n').trim();
  if (!joined) {
    return sub.status === 'completed' ? '已完成任务（点击查看详细记录）' : '';
  }
  return joined.length > 6000 ? `${joined.slice(0, 6000)}…` : joined;
}

function formatSubagentBadgeText(sub) {
  if (!sub) return '';
  const elapsed = sub.startedAt ? fmtElapsedSec(sub.startedAt, sub.status === 'running' ? Date.now() : (sub.endedAt || Date.now())) : '';
  if (sub.status === 'running') return elapsed ? `运行中 · ${elapsed}` : '运行中';
  if (sub.stalled) return elapsed ? `已停滞/接手 · ${elapsed}` : '已停滞/接手';
  if (sub.status === 'failed') return elapsed ? `失败 · ${elapsed}` : '失败';
  if (sub.status === 'cancelled') return elapsed ? `已停止 · ${elapsed}` : '已停止';
  return elapsed ? `已完成 · ${elapsed}` : '已完成';
}

function syncSubagentCardEl(card, sub) {
  if (!card || !sub) return;
  const statusKey = sub.stalled ? 'stalled' : (sub.status || 'running');
  card.dataset.status = statusKey;
  card.classList.toggle('active', S.activeSubagentId === sub.id && !$('rightPanel')?.hidden && S.rightTab === 'agent');
  card.setAttribute('aria-label', `查看子 Agent「${sub.description || '子代理任务'}」的完整对话`);
  const titleEl = card.querySelector('.agent-card-title');
  if (titleEl) titleEl.textContent = sub.description || '子代理任务';
  const badgeEl = card.querySelector('.agent-card-badge');
  if (badgeEl) badgeEl.textContent = formatSubagentBadgeText(sub);
  const subEl = card.querySelector('.agent-card-sub');
  if (subEl) subEl.textContent = buildSubagentSubline(sub);
  const briefEl = card.querySelector('.agent-card-brief');
  if (briefEl) {
    const brief = formatSubagentBriefText(sub);
    briefEl.textContent = brief;
    briefEl.hidden = !brief;
    briefEl.classList.toggle('is-live', sub.status === 'running');
    if (typeof briefEl._syncScrollState === 'function') {
      requestAnimationFrame(() => briefEl._syncScrollState());
    }
  }
}

function makeAgentCardDraggable(card, sub) {
  if (!card || !sub) return;
  card.draggable = true;
  card.addEventListener('dragstart', (e) => {
    if (!e.dataTransfer) return;
    card.classList.add('is-dragging');
    const payload = { id: sub.id, label: sub.description || '子代理任务', model: formatSubModelLabel(sub.model) };
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('application/x-agy-subagent', JSON.stringify(payload));
    e.dataTransfer.setData('text/plain', `@子代理「${payload.label}」`);
  });
  card.addEventListener('dragend', () => card.classList.remove('is-dragging'));
}

function buildSubagentCardNode(sub) {
  const card = el('div', 'agent-card');
  card.setAttribute('role', 'button');
  card.tabIndex = 0;
  card.dataset.subId = sub.id;
  card.title = '点击查看完整对话，也可以拖到输入框中引用';
  const bot = el('span', 'agent-card-ico');
  bot.innerHTML = SUB_BOT_SVG;
  card.appendChild(bot);

  const main = el('span', 'agent-card-main');
  const headRow = el('span', 'agent-card-head');
  headRow.appendChild(el('span', 'agent-card-title', sub.description || '子代理任务'));
  headRow.appendChild(el('span', 'agent-card-badge', formatSubagentBadgeText(sub)));
  main.appendChild(headRow);
  main.appendChild(el('span', 'agent-card-sub', buildSubagentSubline(sub)));
  const brief = el('div', 'agent-card-brief');
  brief.draggable = false;

  let briefScrolledAt = 0;
  let briefTouchStartY = 0;
  const syncBriefScrollState = () => {
    const scrollable = brief.scrollHeight > brief.clientHeight + 2;
    brief.classList.toggle('is-scrollable', scrollable);
    if (!scrollable) {
      brief.classList.remove('at-top', 'at-bottom');
      return;
    }
    brief.classList.toggle('at-top', brief.scrollTop <= 2);
    brief.classList.toggle('at-bottom', brief.scrollTop + brief.clientHeight >= brief.scrollHeight - 2);
  };
  brief._syncScrollState = syncBriefScrollState;
  brief.addEventListener('scroll', () => {
    briefScrolledAt = Date.now();
    syncBriefScrollState();
  }, { passive: true });
  brief.addEventListener('wheel', (e) => {
    if (brief.scrollHeight <= brief.clientHeight + 2) return;
    const atTop = brief.scrollTop <= 0;
    const atBottom = brief.scrollTop + brief.clientHeight >= brief.scrollHeight - 1;
    if ((e.deltaY < 0 && !atTop) || (e.deltaY > 0 && !atBottom)) {
      e.stopPropagation();
    }
  }, { passive: true });
  brief.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) briefTouchStartY = e.touches[0].clientY;
    if (brief.scrollHeight > brief.clientHeight + 2) e.stopPropagation();
  }, { passive: true });
  brief.addEventListener('touchmove', (e) => {
    if (brief.scrollHeight <= brief.clientHeight + 2) return;
    const y = e.touches[0]?.clientY ?? briefTouchStartY;
    if (Math.abs(y - briefTouchStartY) > 6) briefScrolledAt = Date.now();
    e.stopPropagation();
  }, { passive: true });
  brief.addEventListener('dragstart', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  main.appendChild(brief);
  card.appendChild(main);

  card.addEventListener('click', (e) => {
    if (Date.now() - briefScrolledAt < 260) return;
    const selText = String(window.getSelection?.()?.toString() || '').trim();
    if (selText && brief.contains(e.target)) return;
    openSubagentInspector(sub.id);
  });
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openSubagentInspector(sub.id);
    }
  });
  makeAgentCardDraggable(card, sub);
  syncSubagentCardEl(card, sub);
  return card;
}

function findTrailingSubagentGroup(host) {
  if (!host) return null;
  let node = host.lastElementChild;
  if (node && node === liveStatusEl) node = node.previousElementSibling;
  return node && node.classList?.contains('subagent-group') ? node : null;
}

function populateSubagentGroupEl(grp) {
  if (!grp) return;
  const ids = Array.isArray(grp._subIds) ? grp._subIds : [];
  const subs = ids
    .map((id) => S.subagents.get(id))
    .filter(Boolean)
    .sort((a, b) => (a.seq || 0) - (b.seq || 0) || (a.startedAt || 0) - (b.startedAt || 0));
  if (!subs.length) return;

  const isOpen = grp._isOpen !== undefined ? Boolean(grp._isOpen) : true;
  grp._isOpen = isOpen;
  grp.classList.toggle('open', isOpen);
  grp.innerHTML = '';

  const hd = el('button', 'sg-head');
  hd.type = 'button';
  hd.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  hd.title = isOpen ? '收起子 Agent' : '展开子 Agent';
  const ico = el('span', 'subagent-head-ico');
  ico.innerHTML = SUB_BRANCH_SVG;
  hd.appendChild(ico);
  hd.appendChild(el('span', 'sg-title', `Agent ${subs.length}`));
  const chev = el('span', 'sg-chev');
  if (window.kimiIcon) chev.appendChild(window.kimiIcon('chevron-right'));
  else chev.textContent = '›';
  hd.appendChild(chev);
  hd.addEventListener('click', () => {
    grp._isOpen = !grp.classList.contains('open');
    grp.classList.toggle('open', grp._isOpen);
    hd.setAttribute('aria-expanded', grp._isOpen ? 'true' : 'false');
    hd.title = grp._isOpen ? '收起子 Agent' : '展开子 Agent';
  });
  grp.appendChild(hd);

  const body = el('div', 'sg-body');
  const listWrap = el('div', 'sg-cat-list');
  for (const sub of subs) {
    const card = buildSubagentCardNode(sub);
    S.subagentNodes.set(sub.id, card);
    listWrap.appendChild(card);
  }
  body.appendChild(listWrap);
  grp.appendChild(body);
}

function renderSubagentCard(sub, isReplay = false) {
  if (!sub || !sub.id) return;
  const record = upsertSubagentRecord(sub, { preferExisting: Boolean(isReplay) }) || sub;
  const existing = S.subagentNodes.get(record.id);
  if (existing && (existing.isConnected || (S._replayHost && S._replayHost.contains(existing)))) {
    syncSubagentCardEl(existing, record);
    return;
  }
  breakAi(isReplay);
  const host = threadHost();
  let grp = findTrailingSubagentGroup(host);
  if (!grp) {
    grp = el('div', 'subagent-group');
    grp._subIds = [];
    grp._isOpen = true;
    appendToThreadHost(grp);
  }
  if (!grp._subIds.includes(record.id)) grp._subIds.push(record.id);
  populateSubagentGroupEl(grp);
  if (!isReplay) scrollBottom();
}

function updateSubagentCard(sub) {
  if (!sub || !sub.id) return;
  const record = upsertSubagentRecord(sub) || sub;
  const card = S.subagentNodes.get(record.id);
  if (card && (card.isConnected || (S._replayHost && S._replayHost.contains(card)))) {
    syncSubagentCardEl(card, record);
  }
}

async function stopSubagentFromUi(subId) {
  if (!S.sid || !subId) return;
  try {
    await api('/api/session/' + S.sid + '/subagent/' + encodeURIComponent(subId) + '/stop', { method: 'POST' });
  } catch (e) {
    toast(e.message);
  }
}

function subagentOverviewStatus(sub) {
  if (sub.status === 'running') return { key: 'running', label: '运行中' };
  if (sub.status === 'failed') return { key: 'failed', label: '失败' };
  if (sub.status === 'cancelled') return { key: 'cancelled', label: '已停止' };
  return { key: 'completed', label: '已完成' };
}

function subagentResultPreview(sub) {
  const raw = sub.error || sub.resultText || '';
  return String(raw).replace(/\s+/g, ' ').trim().slice(0, 260);
}

function BgAgentsPopoverView({ allSubs }) {
  const running = allSubs.filter((x) => x.status === 'running');
  const visible = allSubs.slice()
    .sort((a, b) => (a.seq || 0) - (b.seq || 0) || (a.startedAt || 0) - (b.startedAt || 0));

  return (
    <>
      <div className="sa-hd">
        <div className="sa-title-wrap">
          <span className="bga-ico" dangerouslySetInnerHTML={{ __html: SUB_BRANCH_SVG }} />
          <span className="sa-title">
            {running.length ? `后台 Agent ${running.length} 运行中` : `子 Agent ${allSubs.length}`}
          </span>
        </div>
      </div>
      <div className="sa-list">
        {!visible.length ? (
          <div className="sa-empty">当前会话还没有调用子 Agent。</div>
        ) : visible.map((sub) => {
          const status = subagentOverviewStatus(sub);
          const preview = sub.status === 'running' ? sub.prompt : (subagentResultPreview(sub) || sub.prompt);
          const effort = sub.thought ? (EFFORT_LABEL[sub.thought] || sub.thought) : '';
          const modelLine = [formatSubModelLabel(sub.model), effort].filter(Boolean).join(' · ');
          const elapsedText = sub.status === 'running'
            ? fmtElapsedSec(sub.startedAt, 0)
            : (sub.endedAt && sub.startedAt ? fmtElapsedSec(sub.startedAt, sub.endedAt) : '已结束');

          return (
            <article key={sub.id} className={`sa-item${sub.status === 'running' ? ' has-stop' : ''}`} data-status={status.key}>
              <button
                type="button"
                className="sa-main"
                aria-label={`查看子 Agent「${sub.description || '子代理任务'}」的完整对话`}
                onClick={() => {
                  S.bgAgentsPopOpen = false;
                  $('bgAgentsBtn')?.setAttribute('aria-expanded', 'false');
                  renderBgAgentsBar();
                  openSubagentInspector(sub.id);
                }}
              >
                <span className="sa-item-top">
                  <span className="sa-seq">{String(sub.seq || 1).padStart(2, '0')}</span>
                  <span className="sa-item-title">{sub.description || '子代理任务'}</span>
                </span>
                {preview && <span className="sa-prompt">{preview}</span>}
                <span className="sa-meta">
                  <span className="sa-bot" dangerouslySetInnerHTML={{ __html: SUB_BOT_SVG }} />
                  <span className="sa-model">{modelLine}</span>
                </span>
                <span className="sa-timing">
                  <span className={`sa-foot-status ${status.key}`}>
                    <span className="sa-status-dot" />
                    <span>{status.label}</span>
                  </span>
                  <span className="sa-elapsed" data-sub-id={sub.id}>
                    <span className="sa-clock" dangerouslySetInnerHTML={{ __html: SUB_CLOCK_SVG }} />
                    <span>{elapsedText}</span>
                  </span>
                </span>
              </button>
              {sub.status === 'running' && (
                <button
                  type="button"
                  className="sa-stop"
                  title={`停止「${sub.description || '子代理任务'}」`}
                  aria-label={`停止「${sub.description || '子代理任务'}」`}
                  onClick={(e) => { e.stopPropagation(); stopSubagentFromUi(sub.id); }}
                >
                  ×
                </button>
              )}
            </article>
          );
        })}
      </div>
    </>
  );
}

function renderBgAgentsPopover(allSubs = [...S.subagents.values()]) {
  const pop = $('bgAgentsPopover');
  if (!pop) return;
  if (!S.bgAgentsPopOpen) {
    if (!pop.hidden) {
      if (typeof animateOutAndHide === 'function') animateOutAndHide(pop, 135);
      else pop.hidden = true;
    }
    return;
  }
  if (typeof cancelAnimatedClose === 'function') cancelAnimatedClose(pop);
  const listScroll = pop.querySelector('.sa-list')?.scrollTop || 0;
  renderReactHost(pop, <BgAgentsPopoverView allSubs={allSubs} />);
  pop.hidden = false;
  requestAnimationFrame(() => {
    const list = pop.querySelector('.sa-list');
    if (list && listScroll > 0) list.scrollTop = listScroll;
  });
}

function renderBgAgentsBar() {
  const bar = $('bgAgentsBar');
  const btn = $('bgAgentsBtn');
  const cnt = $('bgAgentsCount');
  if (!bar || !cnt) return;
  const subagentsEnabled = typeof getComposerBarFieldEnabled === 'function' ? getComposerBarFieldEnabled('subagents') : true;
  const subs = [...S.subagents.values()];
  const running = subs.filter((x) => x.status === 'running');
  const hasSubagents = subagentsEnabled && subs.length > 0;
  if (btn) btn.hidden = !hasSubagents;
  if (!hasSubagents) {
    S.bgAgentsPopOpen = false;
    btn?.setAttribute('aria-expanded', 'false');
  }
  cnt.textContent = String(subs.length);
  btn?.classList.toggle('has-running', running.length > 0);
  const dot = bar.querySelector('.bga-dot');
  if (dot) dot.hidden = running.length === 0;
  btn?.setAttribute('aria-label', `子 Agent，本次会话共 ${subs.length} 次调用${running.length ? `，${running.length} 个运行中` : ''}`);
  renderBgAgentsPopover(subs);
  syncStatusPillsBarVisibility();
  if (S.bgAgentsPopOpen) {
    syncBarPopoversGeometry();
    requestAnimationFrame(() => syncBarPopoversGeometry());
  }

  if (bgAgentsTimer) { clearInterval(bgAgentsTimer); bgAgentsTimer = null; }
  if (running.length) {
    bgAgentsTimer = setInterval(() => {
      for (const node of $('bgAgentsPopover')?.querySelectorAll('.sa-elapsed') || []) {
        const sub = S.subagents.get(node.dataset.subId);
        const label = node.querySelector('span:last-child');
        if (sub?.status === 'running' && label) label.textContent = fmtElapsedSec(sub.startedAt, 0);
      }
      for (const [subId, card] of S.subagentNodes) {
        if (!card?.isConnected) continue;
        const sub = S.subagents.get(subId);
        if (sub?.status === 'running') {
          const badge = card.querySelector('.agent-card-badge');
          if (badge) badge.textContent = formatSubagentBadgeText(sub);
        }
      }
    }, 1000);
  }
}

function closeSubagentThought(ctx) {
  if (!ctx?.thought) return;
  if (ctx.thought.timer) { clearInterval(ctx.thought.timer); ctx.thought.timer = null; }
  if (ctx.thought.trTimer) { clearTimeout(ctx.thought.trTimer); ctx.thought.trTimer = null; }
  ctx.thought.streaming = false;
  ctx.thought.box.classList.remove('streaming');
  ctx.thought.title.textContent = '思考过程';
  if (ctx.thought.durationMs > 0) ctx.thought.time.textContent = `· ${fmtThinkDur(ctx.thought.durationMs)}`;
  if (typeof setThinkingBlockOpen === 'function') {
    setThinkingBlockOpen(ctx.thought, false);
  } else {
    ctx.thought.box.classList.remove('open');
    ctx.thought.head?.setAttribute('aria-expanded', 'false');
    if (ctx.thought.body) ctx.thought.body.inert = true;
  }
  if (UI.translateThinking !== false && !ctx.thought.showOriginal && !isAlreadyInTargetLang(ctx.thought.raw) && (ctx.thought.committedOffset || 0) < (ctx.thought.raw || '').length) {
    ctx.thought.trRetryCount = 0;
    pumpThoughtTranslation(ctx.thought, true);
  }
  ctx.thought = null;
}

function appendSubagentInspectorEvent(ctx, ev) {
  if (!ctx || !ctx.thread) return;
  const th = ctx.thread;
  const appendSubNode = (node) => {
    if (ctx.wi && ctx.wi.parentElement === th) th.insertBefore(node, ctx.wi);
    else th.appendChild(node);
  };
  if (ev.t === 'thought') {
    if (!ctx.thought) {
      const isStreamingThought = Boolean(ctx.live && ev.durationMs == null);
      const rec = createThinkingBlock(isStreamingThought, ev.ts || Date.now());
      if (ev.durationMs != null) rec.durationMs = Number(ev.durationMs);
      appendSubNode(rec.box);
      ctx.thought = rec;
    }
    ctx.thought.raw += (ev.text || '');
    ctx.thought.trRetryCount = 0;
    renderThinkingText(ctx.thought);
    if (UI.translateThinking !== false && !isAlreadyInTargetLang(ctx.thought.raw)) {
      if (ctx.live) scheduleThoughtTranslate(ctx.thought);
    }
    return;
  }
  closeSubagentThought(ctx);
  if (ev.t === 'user') {
    ctx.ai = null;
    const evText = String(ev.text || '').trim();
    // 顶部 .rp-sub-prompt 已展示过第 1 轮任务原文，避免详情页再重复展示一段一模一样的文本
    if (ctx.topPromptShown && Number(ev.turn || 1) === 1 && evText && evText === ctx.topPromptText) {
      return;
    }
    const box = el('div', 'turn-notice');
    box.appendChild(el('span', 'tn-msg', `第 ${Number(ev.turn || 1)} 轮任务：${ev.text || ''}`));
    appendSubNode(box);
    return;
  }
  if (ev.t === 'chunk') {
    if (!ctx.ai) {
      const wrap = el('div', 'a-msg-wrap');
      const box = el('div', 'msg-ai');
      wrap.appendChild(box);
      appendSubNode(wrap);
      ctx.ai = { el: box, wrap, raw: '' };
    }
    ctx.ai.raw += (ev.text || '');
    ctx.ai.el.innerHTML = md(ctx.ai.raw);
    return;
  }
  ctx.ai = null;
  if (ev.t === 'tool') {
    const line = el('div', 'tool-line');
    line._ev = { ...ev };
    line._bodyDirty = true;
    const head = el('div', 'tl-head');
    const ti = el('span', 'ti');
    const svg = toolKindIcon(ev.kind);
    if (svg) ti.appendChild(svg);
    else ti.textContent = KIND_ICON[ev.kind] || KIND_ICON.other;
    head.appendChild(ti);
    const lead = el('span', 'tl-lead');
    paintToolLead(lead, line._ev);
    head.appendChild(lead);
    const st = el('span', 'ts', ev.status === 'completed' || ev.status === 'ok' ? '' : (STATUS_LABEL[ev.status] || ev.status || ''));
    head.appendChild(st);
    const body = el('div', 'tl-body');
    head.addEventListener('click', () => {
      const opening = !line.classList.contains('open');
      if (opening && line._bodyDirty) populateToolBody(line, body);
      line.classList.toggle('open', opening);
    });
    line.appendChild(head);
    line.appendChild(body);
    appendSubNode(line);
    ctx.tools.set(ev.id, line);
    return;
  }
  if (ev.t === 'tool_update') {
    const line = ctx.tools.get(ev.id);
    if (line) {
      const prev = line._ev || {};
      line._ev = {
        ...prev,
        ...ev,
        title: ev.title || prev.title,
        kind: ev.kind || prev.kind,
        path: ev.path || prev.path,
        rawInput: ev.rawInput !== undefined ? ev.rawInput : prev.rawInput,
        diffs: ev.diffs?.length ? ev.diffs : prev.diffs,
      };
      const lead = line.querySelector('.tl-lead');
      if (lead) paintToolLead(lead, line._ev);
      const st = line.querySelector('.ts');
      if (st) st.textContent = (ev.status === 'completed' || ev.status === 'ok') ? '' : (STATUS_LABEL[ev.status] || ev.status || '');
      if (line.classList.contains('open')) populateToolBody(line, line.querySelector('.tl-body'));
      else line._bodyDirty = true;
    }
    return;
  }
  if (ev.t === 'plan' && Array.isArray(ev.entries)) {
    const box = el('div', 'planbox');
    box.appendChild(el('div', 'ph', '执行计划'));
    const ol = el('ol');
    for (const e of ev.entries) {
      const li = el('li', null, e.content || e.title || '');
      li.dataset.s = e.status || '';
      ol.appendChild(li);
    }
    box.appendChild(ol);
    appendSubNode(box);
    return;
  }
  if (ev.t === 'error') {
    const errBox = el('div', 'turn-notice err');
    errBox.appendChild(el('span', 'tn-msg', ev.message || '子代理执行异常'));
    appendSubNode(errBox);
    return;
  }
  if (ev.t === 'done') {
    if (ctx.wi) { ctx.wi.remove(); ctx.wi = null; }
  }
}

function syncRightSubagentHeader(sub) {
  if (!sub) return;
  const metaSt = $('rpSubStatus');
  if (metaSt) {
    metaSt.textContent = sub.status === 'running' ? '运行中'
      : (sub.status === 'failed' ? '失败' : (sub.status === 'cancelled' ? '已停止' : '已完成'));
  }
  if (sub.status !== 'running') {
    closeSubagentThought(subRightLiveCtx);
    if (subRightLiveCtx?.wi) {
      subRightLiveCtx.wi.remove();
      subRightLiveCtx.wi = null;
    }
  }
}

function onSubagentLiveEvent(agentId, ev) {
  const sub = S.subagents.get(agentId);
  if (!sub) return;
  if (!Array.isArray(sub.events)) sub.events = [];
  const last = sub.events[sub.events.length - 1];
  if (ev.t === 'chunk' || ev.t === 'thought') {
    if (last && last.t === ev.t) last.text += (ev.text || '');
    else sub.events.push({ t: ev.t, text: ev.text || '', ts: ev.ts || Date.now() });
    if (ev.t === 'thought' && sub.status === 'running') sub.activityText = '正在思考…';
    if (ev.t === 'chunk' && sub.status === 'running') {
      sub.activityText = '正在输出结论…';
      if (ev.text) sub.resultText = (sub.resultText || '') + ev.text;
    }
  } else if (ev.t === 'tool_update') {
    const hit = sub.events.find((x) => x.t === 'tool' && x.id === ev.id);
    if (hit) Object.assign(hit, ev, { t: 'tool' });
    if (sub.status === 'running') {
      const st = String(ev.status || '').toLowerCase();
      if (st === 'completed' || st === 'ok') sub.activityText = '工具完成，继续分析…';
      else if (ev.title) sub.activityText = `正在执行：${String(ev.title).trim().slice(0, 44)}`;
    }
  } else {
    sub.events.push(ev);
    if (ev.t === 'tool' && sub.status === 'running') {
      sub.toolCount = Number(sub.toolCount || 0) + 1;
      const tTitle = String(ev.title || '').trim().replace(/\s+/g, ' ').slice(0, 44);
      sub.activityText = tTitle ? `正在执行：${tTitle}` : '正在调用工具…';
    } else if (ev.t === 'plan' && sub.status === 'running') {
      sub.activityText = '正在规划步骤…';
    }
  }
  const card = S.subagentNodes.get(agentId);
  if (card && card.isConnected && sub.status === 'running') {
    syncSubagentCardEl(card, sub);
  }
  const showLive = (S.rightTab === 'agent' && !$('rightPanel')?.hidden)
    || (typeof isRightCenterModalOpen === 'function' && isRightCenterModalOpen('agent', agentId));
  if (showLive && S.activeSubagentId === agentId && subRightLiveCtx) {
    subRightLiveCtx.live = true;
    appendSubagentInspectorEvent(subRightLiveCtx, ev);
    scrollElBottom(subRightLiveCtx.scrollEl || $('rpBody'), false);
  }
}

async function openSubagentInspector(subId) {
  if (!subId) return;
  S.activeSubagentId = subId;
  for (const [id, node] of S.subagentNodes) {
    node.classList.toggle('active', id === subId);
  }
  if (S.sid) {
    try {
      const r = await api('/api/session/' + S.sid + '/subagent/' + encodeURIComponent(subId));
      if (r?.subagent) {
        upsertSubagentRecord({ ...r.subagent, events: r.events || r.subagent.events || [] });
      }
    } catch { /* fallback to in-memory copy */ }
  }
  openRightPanel('agent');
}

function renderRightSubagentInspector(body) {
  const sub = S.subagents.get(S.activeSubagentId);
  if (!sub) {
    body.appendChild(el('div', 'uload', '未选择子代理'));
    return;
  }
  const wrap = el('div', 'rp-sub-wrap');

  const meta = el('div', 'rp-sub-meta');
  const left = el('div', 'rp-sub-meta-left');
  left.appendChild(el('span', 'rp-sub-model', formatSubModelLabel(sub.model)));
  const st = el('span', 'rp-sub-st', sub.status === 'running' ? '运行中' : (sub.status === 'failed' ? '失败' : (sub.status === 'cancelled' ? '已停止' : '已完成')));
  st.id = 'rpSubStatus';
  left.appendChild(st);
  meta.appendChild(left);
  wrap.appendChild(meta);

  const scrollBox = el('div', 'rp-sub-scroll');
  const topPromptText = String(sub.prompt || '').trim();
  const topPromptShown = Boolean(topPromptText);
  if (topPromptShown) {
    scrollBox.appendChild(el('div', 'rp-sub-prompt', topPromptText));
  }

  const th = el('div', 'rp-sub-thread');
  scrollBox.appendChild(th);
  wrap.appendChild(scrollBox);

  let wi = null;
  if (sub.status === 'running') {
    wi = el('div', 'working-indicator');
    const face = el('div', 'wi-face');
    const eyes = el('div', 'wi-eyes');
    eyes.appendChild(el('span', 'wi-eye'));
    eyes.appendChild(el('span', 'wi-eye'));
    face.appendChild(eyes);
    wi.appendChild(face);
    wi.appendChild(el('span', 'working-indicator-label', '工作中…'));
    th.appendChild(wi);
  }

  const ctx = {
    thread: th,
    scrollEl: scrollBox,
    thought: null,
    ai: null,
    tools: new Map(),
    wi,
    live: false,
    topPromptShown,
    topPromptText,
  };
  subRightLiveCtx = ctx;
  body.appendChild(wrap);
  for (const ev of (sub.events || [])) {
    appendSubagentInspectorEvent(ctx, ev);
  }
  if (sub.status !== 'running') {
    closeSubagentThought(ctx);
  } else if (ctx.thought && UI.translateThinking !== false && !ctx.thought.showOriginal && !isAlreadyInTargetLang(ctx.thought.raw)) {
    pumpThoughtTranslation(ctx.thought, true);
  }
  scrollElBottom(scrollBox, true);
}

initComposerBarContextMenu({ onRenderBgAgentsBar: renderBgAgentsBar });

if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'subRightLiveCtx', { get: () => subRightLiveCtx, set: (v) => { subRightLiveCtx = v; }, configurable: true });
  Object.assign(window, { SUB_BRANCH_SVG, SUB_BOT_SVG, formatSubModelLabel, resetSubagentsState, upsertSubagentRecord, renderSubagentCard, updateSubagentCard, syncSingleBarPopover, syncBarPopoversGeometry, clampBarPopoverPosition, syncStatusPillsBarVisibility, renderBgAgentsPopover, renderBgAgentsBar, syncRightSubagentHeader, onSubagentLiveEvent, renderRightSubagentInspector });
}
