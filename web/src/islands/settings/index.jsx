import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { KimiIcon, PickerButton, SecBlock, SettingRow, tt } from './primitives.jsx';
import { HighlightText, matchSearchEntries } from './search.jsx';
import { AccountTab, AgentTab, GeneralTab } from './tab-general-account.jsx';
import { ProvidersTab, protocolLabel } from './tab-providers.jsx';
import { PluginsTab, ShortcutsTab } from './tab-extensions.jsx';

const SECTIONS = [
  { id: 'general', group: '基础', groupKey: 'settings.group.basic', icon: 'sliders', glyph: '⚙', label: '通用', labelKey: 'settings.tab.general' },
  { id: 'account', group: '基础', groupKey: 'settings.group.basic', icon: 'user', glyph: '◔', label: '账户', labelKey: 'settings.tab.account' },
  { id: 'agent', group: '模型与智能体', groupKey: 'settings.group.agent', icon: 'robot', glyph: '◈', label: '智能体', labelKey: 'settings.tab.agent' },
  { id: 'providers', group: '模型与智能体', groupKey: 'settings.group.agent', icon: 'bolt', glyph: '⚡', label: '模型供应商', labelKey: 'settings.tab.providers' },
  { id: 'shortcuts', group: '效率与扩展', groupKey: 'settings.group.ext', icon: 'keyboard', glyph: '⌨', label: '快捷键', labelKey: 'settings.tab.shortcuts' },
  { id: 'plugins', group: '效率与扩展', groupKey: 'settings.group.ext', icon: 'plugin', glyph: '⧉', label: '插件选配', labelKey: 'settings.tab.plugins' },
  { id: 'archived', group: '数据与系统', groupKey: 'settings.group.dataSys', icon: 'archive', glyph: '▤', label: '已归档', labelKey: 'settings.tab.archived' },
];

const tabLabel = (sec) => tt(sec.labelKey || '', sec.label || sec.id);

function ArchivedTab({ ctx, state, rerender }) {
  const { el, api, toast, S, normWsKey, getWorkspaceDisplayName, openPicker, refreshSessions, resetSessionView } = ctx;
  const archNormKey = (w) => (typeof normWsKey === 'function' ? normWsKey(w) : String(w || '').trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase());
  const wsShort = (w) => (w === 'all' ? '所有项目' : ((typeof getWorkspaceDisplayName === 'function' ? getWorkspaceDisplayName(w) : (window.AgyCore?.fmt?.workspaceDisplayName?.(w, S.serverSettings?.workspaceNames) || w)) || w));
  const wsFull = (w) => { if (w === 'all') return '所有项目'; const d = wsShort(w); return d && d !== w ? `${d} (${w})` : w; };

  useEffect(() => {
    if (state.archivedCache) return;
    api('/api/sessions?archived=1')
      .then((r) => {
        const all = Array.isArray(r?.data) ? r.data : [];
        state.archivedCache = all.filter((s) => s?.archived);
        const activeMap = new Map();
        for (const s of all) {
          if (!s || s.archived) continue;
          const k = archNormKey(s.worktree?.originCwd || s.cwd);
          if (k) activeMap.set(k, (activeMap.get(k) || 0) + 1);
        }
        state.archivedActiveCountByWs = activeMap;
      })
      .catch(() => { state.archivedCache = []; })
      .finally(() => { if (state.activeSection === 'archived') rerender(); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.archivedCache]);

  if (!state.archivedCache) return <div className="uload">加载归档内容中…</div>;

  const restoreWs = async (ws, restoreSessions = false) => {
    const r = await api('/api/workspaces/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: ws.cwd, archived: false, restoreSessions: Boolean(restoreSessions) }) });
    if (r?.settings) S.serverSettings = r.settings;
    state.expandedArchivedWs.delete(ws.key);
    const restoredIds = new Set(Array.isArray(r?.restoredSessionIds) ? r.restoredSessionIds : []);
    if (Array.isArray(state.archivedCache) && restoredIds.size) state.archivedCache = state.archivedCache.filter((x) => !restoredIds.has(x.id));
    await refreshSessions();
    state.archivedCache = null; rerender();
  };

  const openRestoreDialog = (ws, count) => {
    let busy = false;
    const { bd, dlg, closeBtn: xBtn, close: closeDlg } = window.AgyUI.createConfirmShell({ zone: 'purple', dialogClass: 'ws-archive-dlg', title: `恢复工作区「${wsShort(ws.cwd)}」`, message: `该工作区有 ${count} 个已归档会话，是否一并恢复？`, isBusy: () => busy, bindEscape: true });
    const acts = el('div', 'confirm-acts');
    const cBtn = el('button', 'confirm-cancel', '取消'); cBtn.type = 'button';
    const oBtn = el('button', 'confirm-cancel', '仅恢复工作区'); oBtn.type = 'button';
    const aBtn = el('button', 'confirm-primary', '一并恢复'); aBtn.type = 'button';
    acts.append(cBtn, oBtn, aBtn); dlg.appendChild(acts); document.body.appendChild(bd);
    const setBusy = (on, mode) => { busy = on; cBtn.disabled = oBtn.disabled = aBtn.disabled = xBtn.disabled = on; oBtn.textContent = on && mode === 'only' ? '恢复中…' : '仅恢复工作区'; aBtn.textContent = on && mode === 'all' ? '恢复中…' : '一并恢复'; };
    cBtn.addEventListener('click', closeDlg);
    const run = async (rs, mode) => { if (busy) return; setBusy(true, mode); try { await restoreWs(ws, rs); setBusy(false, ''); closeDlg(); } catch (e) { setBusy(false, ''); toast(e?.message || '恢复工作区失败'); } };
    oBtn.addEventListener('click', () => run(false, 'only'));
    aBtn.addEventListener('click', () => run(true, 'all'));
    requestAnimationFrame(() => aBtn.focus());
  };

  const seenWs = new Set();
  const archivedWorkspaces = [];
  for (const item of (Array.isArray(S.serverSettings?.archivedWorkspaces) ? S.serverSettings.archivedWorkspaces : [])) {
    const cwd = String(typeof item === 'string' ? item : (item?.cwd || '')).trim();
    const key = archNormKey(cwd);
    if (!cwd || !key || seenWs.has(key)) continue;
    seenWs.add(key); archivedWorkspaces.push({ cwd, key, archivedAt: typeof item === 'object' && item?.archivedAt ? String(item.archivedAt) : '' });
  }
  const archivedWsMap = new Map(archivedWorkspaces.map((w) => [w.key, w]));
  const wsCwdByKey = new Map(archivedWorkspaces.map((w) => [w.key, w.cwd]));
  const sessionsByWsKey = new Map();
  for (const s of state.archivedCache) {
    const wsCwd = s.worktree?.originCwd || s.cwd;
    const k = archNormKey(wsCwd);
    if (k && !wsCwdByKey.has(k)) wsCwdByKey.set(k, wsCwd);
    if (!sessionsByWsKey.has(k)) sessionsByWsKey.set(k, { cwd: wsCwd, items: [] });
    sessionsByWsKey.get(k).items.push(s);
  }
  for (const g of sessionsByWsKey.values()) g.items.sort((a, b) => String(b.archivedAt || '').localeCompare(String(a.archivedAt || '')));
  if (state.archivedWorkspace !== 'all' && !wsCwdByKey.has(state.archivedWorkspace)) state.archivedWorkspace = 'all';

  const q = state.archivedQuery.trim().toLowerCase();
  const matchedWs = archivedWorkspaces
    .filter((ws) => state.archivedWorkspace === 'all' || ws.key === state.archivedWorkspace)
    .map((ws) => {
      const allItems = sessionsByWsKey.get(ws.key)?.items || [];
      const wsMatches = !q || wsShort(ws.cwd).toLowerCase().includes(q) || ws.cwd.toLowerCase().includes(q);
      const matchedItems = q ? allItems.filter((s) => String(s.title || '').toLowerCase().includes(q)) : allItems;
      if (q && !wsMatches && !matchedItems.length) return null;
      return { ws, wsName: wsShort(ws.cwd), allItems, visibleItems: wsMatches ? allItems : matchedItems, autoExpand: Boolean(q && !wsMatches && matchedItems.length) };
    })
    .filter(Boolean)
    .sort((a, b) => String(b.ws.archivedAt || '').localeCompare(String(a.ws.archivedAt || '')));

  const standaloneGroups = [];
  for (const [k, grp] of sessionsByWsKey.entries()) {
    if (archivedWsMap.has(k) || (state.archivedWorkspace !== 'all' && k !== state.archivedWorkspace)) continue;
    const items = q ? grp.items.filter((s) => String(s.title || '').toLowerCase().includes(q) || wsShort(grp.cwd).toLowerCase().includes(q) || String(grp.cwd || '').toLowerCase().includes(q)) : grp.items;
    if (items.length) standaloneGroups.push({ key: k, cwd: grp.cwd, items });
  }

  const renderSessionRow = (s, inWs = false) => {
    const when = s.archivedAt ? String(s.archivedAt).replace('T', ' ').slice(0, 16) : '';
    return (
      <SettingRow key={s.id} label={s.title || '新会话'} hint={when ? `归档于 ${when}` : ''} className={inWs ? 'arch-ws-ses-row' : ''}>
        <div className="row-inline">
          <button
            type="button" className="sval-sm"
            onClick={async () => {
              const res = await api(`/api/session/${s.id}/archive`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived: false }) });
              if (res?.settings) S.serverSettings = res.settings;
              state.archivedCache = state.archivedCache.filter((x) => x.id !== s.id);
              await refreshSessions(); rerender();
              if (res?.unarchivedWorkspace) toast(`已恢复会话及所属工作区「${wsShort(s.worktree?.originCwd || s.cwd)}」`);
            }}
          >恢复</button>
          <button
            type="button" className="sval-sm danger"
            onClick={async () => {
              await api(`/api/session/${s.id}`, { method: 'DELETE' });
              state.archivedCache = state.archivedCache.filter((x) => x.id !== s.id);
              if (S.sid === s.id) resetSessionView();
              await refreshSessions(); rerender();
            }}
          >删除</button>
        </div>
      </SettingRow>
    );
  };

  const wsOpts = [{ value: 'all', label: '所有项目' }, ...[...wsCwdByKey.entries()].map(([k, cwd]) => ({ value: k, label: wsFull(cwd) + (archivedWsMap.has(k) ? '（已归档工作区）' : '') }))];

  return (
    <>
      <div className="arch-bar" data-search-id="sec:已归档的会话">
        <div className="arch-search-wrap">
          <svg className="plug-search-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
          <input className="set-input arch-search-inp" placeholder="搜索已归档工作区或会话…" data-arch-search="1" value={state.archivedQuery} onChange={(e) => { state.archivedQuery = e.target.value; rerender(); }} />
        </div>
        <PickerButton className="sval-sm" onOpen={(btn) => openPicker(btn, wsOpts, state.archivedWorkspace, (v) => { state.archivedWorkspace = v; rerender(); })}>
          {`${state.archivedWorkspace === 'all' ? '所有项目' : wsShort(wsCwdByKey.get(state.archivedWorkspace) || state.archivedWorkspace)} ▾`}
        </PickerButton>
      </div>

      {!matchedWs.length && !standaloneGroups.length ? (
        <SecBlock title={null}><SettingRow label={(archivedWorkspaces.length || state.archivedCache.length) ? '没有匹配的已归档工作区或会话' : '还没有归档的工作区或会话'} /></SecBlock>
      ) : (
        <>
          {matchedWs.length > 0 && (
            <div className="set-sec arch-ws-sec">
              <div className="set-sec-title">{`已归档的工作区 · ${matchedWs.length}`}</div>
              <div className="arch-ws-list">
                {matchedWs.map(({ ws, wsName, allItems, visibleItems, autoExpand }) => {
                  const isOpen = autoExpand || state.expandedArchivedWs.has(ws.key);
                  const activeCount = state.archivedActiveCountByWs?.get?.(ws.key) || 0;
                  const when = ws.archivedAt ? String(ws.archivedAt).replace('T', ' ').slice(0, 16) : '';
                  const toggle = () => { if (state.expandedArchivedWs.has(ws.key)) state.expandedArchivedWs.delete(ws.key); else state.expandedArchivedWs.add(ws.key); rerender(); };
                  return (
                    <div key={ws.key} className={`arch-ws-card${isOpen ? ' is-open' : ''}`} data-arch-ws-key={ws.key}>
                      <div className="arch-ws-hd" role="button" tabIndex={0} aria-expanded={isOpen ? 'true' : 'false'} onClick={toggle} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } }}>
                        <div className="arch-ws-left">
                          <span className="arch-ws-chev">▸</span>
                          <span className="arch-ws-ico"><KimiIcon name={isOpen ? 'folder' : 'folder-closed'} /></span>
                          <div className="arch-ws-info">
                            <div className="arch-ws-title-line">
                              <span className="arch-ws-name">{wsName}</span>
                              <span className="arch-ws-count">{`${allItems.length} 个归档会话`}</span>
                              {activeCount > 0 && <span className="arch-ws-count is-active-note">{`含 ${activeCount} 个未归档`}</span>}
                            </div>
                            <div className="arch-ws-sub">{[ws.cwd, when ? `归档于 ${when}` : ''].filter(Boolean).join(' · ')}</div>
                          </div>
                        </div>
                        <div className="arch-ws-acts">
                          <button type="button" className="sval-sm" onClick={(e) => { e.stopPropagation(); if (allItems.length) openRestoreDialog(ws, allItems.length); else restoreWs(ws, false).catch((err) => toast(err?.message || '恢复工作区失败')); }}>恢复</button>
                        </div>
                      </div>
                      {isOpen && (
                        <div className="arch-ws-body">
                          {visibleItems.length ? visibleItems.map((s) => renderSessionRow(s, true)) : (
                            <div className="arch-ws-empty">{activeCount > 0 ? `该工作区内暂无已归档会话（另有 ${activeCount} 个未归档会话将在恢复工作区后显示）` : '该工作区内暂无已归档会话'}</div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {standaloneGroups.length > 0 && (
            <>
              {matchedWs.length > 0 && <div className="set-sec-title arch-other-title">其他已归档会话</div>}
              {standaloneGroups.map((grp) => (
                <SecBlock key={grp.key} title={`${wsFull(grp.cwd)} · ${grp.items.length} 个会话`}>
                  {grp.items.map((s) => renderSessionRow(s))}
                </SecBlock>
              ))}
            </>
          )}
        </>
      )}
    </>
  );
}

window.createSettingsController = function createSettingsController(ctx) {
  const { $, el, api, toast, S, pmItemsRef, savePm, shortcutsRef, saveShortcuts, SHORTCUT_META, formatKeyCombo } = ctx;

  const state = {
    activeSection: 'general', recordingActionId: null, archivedCache: null,
    archivedActiveCountByWs: new Map(), expandedArchivedWs: new Set(), archivedQuery: '', archivedWorkspace: 'all',
    providerView: { kind: 'list' }, providerForm: null, mcpDraft: null,
    pluginTab: 'all', pluginDetail: null, skillEditor: null, _flushSkillEditor: null,
    modulesCache: null, promptDraft: null, recordingPromptHk: false,
    skillsCache: null, skillsCacheCwd: '', searchQuery: '', searchActiveIdx: 0,
    searchSkillsFetching: false, pendingHighlightId: null, searchEventsBound: false,
    pendingAuthCodeDraft: '',
  };

  let bodyRoot = null;
  let lastSearchResults = [];
  let settingsResizeBound = false;
  let lastRenderedSec = null;
  let lastRenderedSubKey = null;
  let renderSeq = 0;

  async function saveServerSettings(patch, silent) {
    try {
      const r = await api('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
      if (r.settings) S.serverSettings = r.settings;
      if (!silent && r.restartedAgents) toast('设置已保存并重启内核', { tone: 'ok' });
      return r;
    } catch (err) {
      toast(err?.message || '配置保存失败', true);
      throw err;
    }
  }

  function syncNavPill(immediate) {
    const nav = $('setNavTabs') || $('setNav');
    if (!nav) return;
    const pill = nav.querySelector('.set-nav-pill');
    const active = nav.querySelector('.set-tab.on');
    if (!pill || !active) return;
    const left = active.offsetLeft; const top = active.offsetTop;
    const w = active.offsetWidth; const h = active.offsetHeight;
    if (!w || !h) return;
    if (immediate) pill.style.transition = 'none';
    pill.style.width = `${w}px`; pill.style.height = `${h}px`;
    pill.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    pill.style.opacity = '1';
    if (immediate) { void pill.offsetWidth; pill.style.transition = ''; }
    if (nav.scrollWidth > nav.clientWidth + 4) { try { active.scrollIntoView({ behavior: immediate ? 'auto' : 'smooth', inline: 'center', block: 'nearest' }); } catch {} }
  }

  function syncSearchInputUI() {
    const inp = $('setSearchInput'); const clr = $('setSearchClear');
    if (inp && inp.value !== state.searchQuery) inp.value = state.searchQuery;
    if (clr) clr.hidden = !state.searchQuery;
  }

  function setSearchQuery(nextVal) {
    state.searchQuery = String(nextVal || '');
    state.searchActiveIdx = 0;
    syncSearchInputUI();
    render(state.activeSection);
  }

  function jumpToSearchResult(entry) {
    if (!entry) return;
    state.searchQuery = ''; state.searchActiveIdx = 0; syncSearchInputUI();
    state.activeSection = entry.tabId; state.providerView = { kind: 'list' };
    state.recordingActionId = null; state.recordingPromptHk = false;
    if (entry.tabId === 'archived') state.archivedCache = null;
    if (entry.resetPluginFilter) { state.pluginTab = 'all'; }
    state.pluginDetail = entry.pluginDetail || null;
    state.pendingHighlightId = entry.targetId || '__tab_top__';
    renderNav(); render(entry.tabId);
  }

  function applyPendingHighlight(box) {
    const targetId = state.pendingHighlightId;
    state.pendingHighlightId = null;
    if (!targetId) return;
    requestAnimationFrame(() => {
      if (!box?.isConnected) return;
      if (targetId === '__tab_top__') {
        box.scrollTop = 0;
        const titleEl = $('setTitle');
        if (titleEl) { titleEl.classList.remove('set-search-flash'); void titleEl.offsetWidth; titleEl.classList.add('set-search-flash'); setTimeout(() => titleEl.classList.remove('set-search-flash'), 1800); }
        return;
      }
      const hit = [...box.querySelectorAll('[data-search-id]')].find((n) => n.dataset.searchId === targetId);
      if (!hit) return;
      hit.scrollIntoView({ behavior: 'smooth', block: 'center' });
      hit.classList.remove('set-search-flash'); void hit.offsetWidth; hit.classList.add('set-search-flash');
      setTimeout(() => hit.classList.remove('set-search-flash'), 1800);
    });
  }

  function renderNav(immediate) {
    const nav = $('setNavTabs') || $('setNav');
    if (!nav) return;
    const curLang = window.AgyI18n?.getLang?.() || 'zh-CN';
    const existingTabs = [...nav.querySelectorAll('.set-tab')];
    if (existingTabs.length === SECTIONS.length && nav.querySelector('.set-nav-pill') && nav.dataset.i18nLang === curLang) {
      for (const b of existingTabs) b.classList.toggle('on', b.dataset.tab === state.activeSection);
      requestAnimationFrame(() => syncNavPill(Boolean(immediate)));
      return;
    }
    nav.dataset.i18nLang = curLang; nav.innerHTML = '';
    const pill = el('span', 'set-nav-pill'); pill.setAttribute('aria-hidden', 'true'); pill.style.opacity = '0'; nav.appendChild(pill);
    let lastGroup = '';
    for (const s of SECTIONS) {
      if (s.group && s.group !== lastGroup) { lastGroup = s.group; nav.appendChild(el('div', 'set-nav-group-lbl', tt(s.groupKey, s.group))); }
      const b = el('button', `set-tab${s.id === state.activeSection ? ' on' : ''}`);
      b.dataset.tab = s.id;
      b.appendChild(window.kimiIcon ? window.kimiIcon(s.icon, 'si') : el('span', 'si', s.glyph));
      b.appendChild(el('span', null, tabLabel(s)));
      b.addEventListener('click', () => {
        state.activeSection = s.id; state.searchQuery = ''; state.searchActiveIdx = 0; syncSearchInputUI();
        state.recordingActionId = null;
        if (s.id === 'archived') { state.archivedCache = null; state.expandedArchivedWs.clear(); }
        if (s.id === 'providers') state.providerView = { kind: 'list' };
        if (s.id === 'plugins') state.pluginDetail = null;
        renderNav(); render(s.id);
      });
      nav.appendChild(b);
    }
    requestAnimationFrame(() => syncNavPill(true));
  }

  // Helpers passed to Office settings section (still expects imperative DOM builders)
  const makeBtnHelper = (text, cls, onClick, disabled) => { const b = el('button', cls || 'sval', text); b.type = 'button'; if (disabled) b.disabled = true; else if (onClick) b.addEventListener('click', onClick); return b; };
  const rowHelper = (label, hint, control, searchId) => { const r = el('div', 'set-row'); if (hint?.trim?.()) r.title = hint.trim(); if (searchId || label) r.dataset.searchId = searchId || `row:${label}`; const l = el('div', 'set-left'); l.appendChild(el('div', 'set-label', label)); const rt = el('div', 'set-right'); if (control) rt.appendChild(control); r.append(l, rt); return r; };
  const secBlockHelper = (title, rows, searchId) => { const sec = el('section', 'set-sec'); if (searchId || title) sec.dataset.searchId = searchId || `sec:${title}`; if (title) sec.appendChild(el('h3', 'set-sec-title', title)); const card = el('div', 'set-card'); for (const r of rows) if (r) card.appendChild(r); sec.appendChild(card); return sec; };

  function SearchView() {
    const skillCwd = window.activeWorkspaceCwd?.() || S.serverSettings?.cwd || '';
    useEffect(() => {
      if (state.skillsCacheCwd !== skillCwd) { state.skillsCache = null; state.skillsCacheCwd = skillCwd; }
      if (!state.skillsCache && !state.searchSkillsFetching) {
        state.searchSkillsFetching = true;
        api(`/api/skills?cwd=${encodeURIComponent(skillCwd)}`)
          .then((r) => { state.skillsCache = r; })
          .catch(() => { state.skillsCache = { skills: [] }; })
          .finally(() => { state.searchSkillsFetching = false; if (state.searchQuery.trim() && !$('settings')?.hidden) render(state.activeSection); });
      }
    }, [skillCwd]);
    const { terms, results } = matchSearchEntries(state.searchQuery, { ctx, state, SECTIONS, protocolLabel });
    lastSearchResults = results;
    if (state.searchActiveIdx >= results.length) state.searchActiveIdx = Math.max(0, results.length - 1);
    return (
      <>
        <div className="set-search-summary">{results.length ? `找到 ${results.length} 个匹配项` : '未找到匹配的设置项'}</div>
        {!results.length ? (
          <div className="set-search-empty">
            <div className="set-label">没有找到与关键词匹配的设置、分类或快捷键</div>
            <button type="button" className="sval-sm" onClick={() => { setSearchQuery(''); $('setSearchInput')?.focus(); }}>清空搜索</button>
          </div>
        ) : (
          <div className="set-search-list">
            {results.map((entry, idx) => {
              const crumbText = entry.kind === 'tab' ? '分类标题' : (entry.kind === 'section' ? `${entry.tabTitle} · 分组标题` : (entry.groupTitle ? `${entry.tabTitle} · ${entry.groupTitle}` : entry.tabTitle));
              return (
                <button
                  key={`${entry.kind}-${entry.tabId}-${entry.targetId || entry.title}-${idx}`}
                  type="button" data-idx={idx}
                  className={`set-search-item${idx === state.searchActiveIdx ? ' is-active' : ''}`}
                  onMouseEnter={() => { if (state.searchActiveIdx !== idx) { state.searchActiveIdx = idx; document.querySelectorAll('#setBody .set-search-item').forEach((b, i) => b.classList.toggle('is-active', i === idx)); } }}
                  onClick={() => jumpToSearchResult(entry)}
                >
                  <div className="set-search-item-main">
                    <div className="set-search-item-top">
                      <span className="set-search-item-title"><HighlightText text={entry.title} terms={terms} /></span>
                      <span className={`set-search-crumb${entry.kind !== 'item' ? ' is-heading' : ''}`}><HighlightText text={crumbText} terms={terms} /></span>
                    </div>
                    {entry.desc && <div className="set-search-item-desc"><HighlightText text={entry.desc} terms={terms} /></div>}
                  </div>
                  <KimiIcon name="chevron-right" className="set-search-chev" fallback="›" />
                </button>
              );
            })}
          </div>
        )}
      </>
    );
  }

  function render(id, opts = {}) {
    const dlg = $('settings');
    if (!dlg || dlg.hidden) return;
    const box = $('setBody');
    if (!box) return;
    if (!bodyRoot) bodyRoot = createRoot(box);
    const rerender = () => render(state.activeSection, { skipTabAnim: true });
    renderSeq += 1;

    if (state.searchQuery.trim()) {
      $('setTitle').textContent = tt('settings.searchAria', '搜索设置');
      lastRenderedSec = '__search__'; lastRenderedSubKey = '__search__';
      box.scrollTop = 0;
      bodyRoot.render(<SearchView key={`search-${renderSeq}`} />);
      return;
    }

    const sec = SECTIONS.find((s) => s.id === id) || SECTIONS[0];
    $('setTitle').textContent = tabLabel(sec);
    const keepScroll = lastRenderedSec === sec.id ? box.scrollTop : 0;
    const subKey = `${sec.id}:${state.providerView?.kind || ''}:${state.providerView?.id || ''}:${state.pluginDetail || ''}`;
    const shouldAnimate = !opts.skipTabAnim && lastRenderedSubKey !== null && subKey !== lastRenderedSubKey;
    lastRenderedSec = sec.id; lastRenderedSubKey = subKey;

    let node;
    if (sec.id === 'general') node = <GeneralTab ctx={ctx} saveServerSettings={saveServerSettings} rerender={rerender} />;
    else if (sec.id === 'account') node = <AccountTab ctx={ctx} state={state} saveServerSettings={saveServerSettings} rerender={rerender} />;
    else if (sec.id === 'agent') node = <AgentTab ctx={ctx} saveServerSettings={saveServerSettings} rerender={rerender} />;
    else if (sec.id === 'providers') node = <ProvidersTab ctx={ctx} state={state} saveServerSettings={saveServerSettings} rerender={rerender} />;
    else if (sec.id === 'plugins') node = <PluginsTab ctx={ctx} state={state} saveServerSettings={saveServerSettings} rerender={rerender} secBlockHelper={secBlockHelper} rowHelper={rowHelper} makeBtnHelper={makeBtnHelper} />;
    else if (sec.id === 'shortcuts') node = <ShortcutsTab ctx={ctx} state={state} rerender={rerender} />;
    else node = <ArchivedTab ctx={ctx} state={state} rerender={rerender} />;

    bodyRoot.render(<div data-set-seq={renderSeq} style={{ display: 'contents' }}>{node}</div>);
    if (shouldAnimate) { box.classList.remove('is-tab-entering'); void box.offsetWidth; box.classList.add('is-tab-entering'); }
    if (keepScroll > 0 && !state.pendingHighlightId) requestAnimationFrame(() => { box.scrollTop = keepScroll; });
    applyPendingHighlight(box);
  }

  function bindSearchEvents() {
    if (state.searchEventsBound) return;
    const inp = $('setSearchInput'); const clr = $('setSearchClear');
    if (!inp) return;
    state.searchEventsBound = true;
    inp.addEventListener('input', () => setSearchQuery(inp.value));
    inp.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!lastSearchResults.length) return;
        e.preventDefault();
        state.searchActiveIdx = (state.searchActiveIdx + (e.key === 'ArrowDown' ? 1 : -1) + lastSearchResults.length) % lastSearchResults.length;
        const items = $('setBody')?.querySelectorAll('.set-search-item');
        items?.forEach((it, i) => it.classList.toggle('is-active', i === state.searchActiveIdx));
        items?.[state.searchActiveIdx]?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && state.searchQuery.trim() && lastSearchResults.length) {
        e.preventDefault(); jumpToSearchResult(lastSearchResults[state.searchActiveIdx] || lastSearchResults[0]);
      } else if (e.key === 'Escape' && state.searchQuery) { e.preventDefault(); e.stopPropagation(); setSearchQuery(''); }
    });
    clr?.addEventListener('click', () => { setSearchQuery(''); inp.focus(); });
  }

  function bindGeometrySync() {
    if (settingsResizeBound) return;
    settingsResizeBound = true;
    const resync = () => {
      if ($('settings')?.hidden) return;
      syncNavPill(true);
      $('setBody')?.querySelectorAll('.seg.has-thumb').forEach((seg) => seg._agySyncThumb?.(true));
    };
    window.addEventListener('resize', resync, { passive: true });
    if (typeof ResizeObserver === 'function' && $('setNavTabs')) {
      try { new ResizeObserver(resync).observe($('setNavTabs')); } catch {}
    }
  }

  function handleBeforeInputRecord(e) {
    const inTailGuard = Date.now() < Number(state.promptRecordGuardUntil || 0);
    if (!state.recordingPromptHk && !state.recordingActionId && !inTailGuard) return false;
    if (String(e.inputType || '').startsWith('insert')) {
      e.preventDefault();
      e.stopPropagation?.();
      return true;
    }
    return false;
  }

  function clearPromptRecordGuard() {
    state.promptRecordGuardUntil = 0;
  }

  function handleKeyRecord(e) {
    if (state.recordingPromptHk && state.promptDraft) {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.();
      if (e.key === 'Escape') { state.promptRecordGuardUntil = Date.now() + 800; state.recordingPromptHk = false; render('shortcuts'); return true; }
      const combo = formatKeyCombo(e);
      if (!combo) return true;
      const conflictGlobal = SHORTCUT_META.find((m) => shortcutsRef()[m.id]?.toLowerCase() === combo.toLowerCase());
      if (conflictGlobal) { toast(`快捷键 ${combo} 已被「${conflictGlobal.label}」占用`, { tone: 'info' }); return true; }
      const pmList = pmItemsRef();
      const conflictPm = pmList.find((it, idx) => idx !== state.promptDraft.idx && it.hk?.toLowerCase() === combo.toLowerCase());
      if (conflictPm) {
        const preview = String(conflictPm.body || '').replace(/\s+/g, ' ').trim();
        toast(`快捷键 ${combo} 已被模板「${preview.length > 16 ? `${preview.slice(0, 16)}…` : (preview || '其他模板')}」占用`, { tone: 'info' });
        return true;
      }
      state.promptRecordGuardUntil = Date.now() + 800;
      state.promptDraft.hk = combo; state.recordingPromptHk = false;
      const bodyTrim = String(state.promptDraft.body || '').trim();
      if (state.promptDraft.idx >= 0 && state.promptDraft.idx < pmList.length) { pmList[state.promptDraft.idx] = { hk: combo, body: bodyTrim || String(pmList[state.promptDraft.idx]?.body || '') }; savePm(); }
      else if (bodyTrim) { pmList.push({ hk: combo, body: bodyTrim }); state.promptDraft.idx = pmList.length - 1; savePm(); }
      render('shortcuts', { skipTabAnim: true }); return true;
    }
    if (!state.recordingActionId) return false;
    e.preventDefault(); e.stopPropagation();
    if (e.key === 'Escape') { state.recordingActionId = null; render('shortcuts'); return true; }
    const combo = formatKeyCombo(e);
    if (!combo) return true;
    const shortcuts = shortcutsRef();
    const conflict = SHORTCUT_META.find((m) => m.id !== state.recordingActionId && shortcuts[m.id]?.toLowerCase() === combo.toLowerCase());
    if (conflict) { toast(`快捷键 ${combo} 已被「${conflict.label}」占用`, { tone: 'info' }); return true; }
    shortcuts[state.recordingActionId] = combo; saveShortcuts(); state.recordingActionId = null; render('shortcuts'); return true;
  }

  return {
    open(id) {
      if (id === 'lan-kvm' || id === 'hooks' || id === 'sidecars') { state.activeSection = 'plugins'; state.pluginDetail = id; }
      else { state.activeSection = (id && SECTIONS.some((s) => s.id === id) ? id : state.activeSection) || 'general'; if (id && id !== 'plugins') state.pluginDetail = null; }
      state.modulesCache = null; state.searchQuery = ''; state.searchActiveIdx = 0; state.pendingHighlightId = null;
      state.recordingActionId = null; state.recordingPromptHk = false; state.archivedCache = null; state.expandedArchivedWs.clear();
      state.providerView = { kind: 'list' };
      window.__agyCancelCloseAnim?.($('settings'));
      $('settings').hidden = false; $('settingsBtn')?.classList.add('on');
      window.AgyOverlayHistory?.push?.('settingsModal', (opts) => {
        if (typeof window.closeSettings === 'function') window.closeSettings(opts);
        else close(opts);
      });
      bindSearchEvents(); bindGeometrySync();
      const inp = $('setSearchInput'); if (inp) inp.value = ''; syncSearchInputUI();
      renderNav(true); render(state.activeSection, { skipTabAnim: true });
    },
    close(opts = {}) {
      window.AgyOverlayHistory?.remove?.('settingsModal', { fromPopState: Boolean(opts?.fromPopState) });
      try { state._flushSkillEditor?.(); } catch {}
      state._flushSkillEditor = null; state.skillEditor = null;
      if (state.promptDraft) {
        const d = state.promptDraft; const bodyVal = String(d.body || '').trim();
        if (bodyVal) { const pmList = pmItemsRef(); const item = { hk: String(d.hk || '').trim(), body: bodyVal }; if (d.idx >= 0 && d.idx < pmList.length) pmList[d.idx] = item; else pmList.push(item); savePm(); }
        state.promptDraft = null;
      }
      state.recordingActionId = null; state.recordingPromptHk = false;
      $('settingsBtn')?.classList.remove('on');
      const finishClose = () => { if ($('settings')?.hidden && bodyRoot) bodyRoot.render(null); };
      if (typeof window.__agyAnimateOutAndHide === 'function') window.__agyAnimateOutAndHide($('settings'), 150, finishClose);
      else { $('settings').hidden = true; finishClose(); }
    },
    refreshIfOpen(sectionId) {
      if (!$('settings').hidden && !state.searchQuery.trim() && (!sectionId || state.activeSection === sectionId)) { renderNav(true); render(state.activeSection); }
    },
    invalidateArchived() { state.archivedCache = null; },
    invalidateModulesAndSkills() {
      state.modulesCache = null; state.skillsCache = null;
      if (!state.skillEditor || state.skillEditor.draftContent === state.skillEditor.savedContent) state.skillEditor = null;
      if (!$('settings').hidden && !state.searchQuery.trim() && state.activeSection === 'plugins') render('plugins', { skipTabAnim: true });
    },
    focusSearch() { bindSearchEvents(); const inp = $('setSearchInput'); if (inp) { inp.focus(); inp.select(); } },
    handleEscape() {
      if (window.openMenu) { window.closeMenu?.(); return true; }
      if (state.searchQuery) { setSearchQuery(''); return true; }
      return false;
    },
    handleKeyRecord,
    handleBeforeInputRecord,
    clearPromptRecordGuard,
  };
};
