import { useEffect, useRef, useState } from 'react';
import { SelectPicker } from '../../shared/select-picker.jsx';
import { BackIconBtn, ExternalMount, KimiIcon, PickerButton, SecBlock, Seg, SettingRow, StatusPill, Switch, SvgGlyph, tt } from './primitives.jsx';
import { LanKvmDetail } from './tab-lan-kvm.jsx';
import { ScreenshotDetail } from './tab-screenshot.jsx';

const TRASH_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';
const MCP_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v6"/><path d="M8 8h8l1 5a5 5 0 0 1-10 0l1-5z"/><path d="M12 18v4"/></svg>';

const HOOK_EVENTS = [
  { value: 'PreToolUse', label: '工具执行前 (PreToolUse)', needsMatcher: true },
  { value: 'PostToolUse', label: '工具执行后 (PostToolUse)', needsMatcher: true },
  { value: 'SessionStart', label: '会话启动时 (SessionStart)', needsMatcher: false },
  { value: 'PreInvocation', label: '每次模型调用前 (PreInvocation)', needsMatcher: false },
  { value: 'PostInvocation', label: '每轮工具完成后 (PostInvocation)', needsMatcher: false },
  { value: 'Stop', label: '主循环结束时 (Stop)', needsMatcher: false },
];

const LANG_LABELS = { 'zh-CN': '简体中文', en: 'English', ja: '日本語', ko: '한국어', fr: 'Français', es: 'Español', hi: 'हिन्दी', id: 'Bahasa Indonesia', ar: 'العربية' };

const postJson = (api, url, body = {}) => api(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

function resolveMcpTransportUi(m) {
  const raw = String(m?.transport || m?.type || '').trim().toLowerCase();
  if (raw === 'http' || raw === 'streamable-http' || raw === 'streamable_http') return 'http';
  if (raw === 'sse') return 'sse';
  if (!String(m?.command || '').trim() && /^https?:\/\//i.test(String(m?.url || '').trim())) return 'http';
  return 'stdio';
}

function parseKvLines(rawText, sep = '=') {
  const out = [];
  for (const line of String(rawText || '').split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) continue;
    const idx = clean.indexOf(sep);
    if (idx <= 0) continue;
    const name = clean.slice(0, idx).trim();
    const value = clean.slice(idx + 1).trim();
    if (name) out.push({ name, value });
  }
  return out;
}

function formatKvLines(list, sep = '=') {
  if (!Array.isArray(list) || !list.length) return '';
  return list
    .filter((it) => it && typeof it === 'object' && String(it.name || '').trim())
    .map((it) => `${String(it.name).trim()}${sep === ':' ? ': ' : '='}${String(it.value ?? '')}`)
    .join('\n');
}

function TrashBtn({ title, ariaLabel, onClick }) {
  return (
    <button
      type="button"
      className="plug-more-btn"
      title={title}
      aria-label={ariaLabel || title}
      onClick={onClick}
      dangerouslySetInnerHTML={{ __html: TRASH_SVG }}
    />
  );
}

function TextFieldRow({ label, ariaLabel, value, onChange }) {
  return (
    <SettingRow label={label}>
      <input className="kvm-input full" aria-label={ariaLabel || label} value={value || ''} onChange={(e) => onChange(e.target.value)} />
    </SettingRow>
  );
}

function DetailHeader({ title, onBack, right = null }) {
  return (
    <div className="opt-detail-head">
      <BackIconBtn onClick={onBack} tip="返回插件选配" />
      <span className="opt-detail-title">{title}</span>
      {right && <div className="opt-detail-head-r">{right}</div>}
    </div>
  );
}

function PlugGlyph({ name, kind, iconName }) {
  if (iconName) return <div className="plug-ico opt-ico"><KimiIcon name={iconName} /></div>;
  if (kind === 'mcp') return <SvgGlyph html={MCP_SVG} className="plug-ico opt-ico" />;
  return <div className="plug-ico opt-ico">{String(name || 'P').trim().charAt(0).toUpperCase() || 'P'}</div>;
}

function SkillDetail({ ctx, state, skillName, skillCwd, goBack, rerender }) {
  const { api, toast } = ctx;
  const skillList = state.skillsCache?.skills || [];
  const meta = skillList.find((x) => x.name === skillName) || null;
  const editorKey = `${skillCwd}::${skillName}`;

  if (!state.skillEditor || state.skillEditor.key !== editorKey) {
    state.skillEditor = {
      key: editorKey, name: skillName, cwd: skillCwd, loading: true, error: '',
      mode: 'edit', initialContent: '', savedContent: '', draftContent: '',
      path: meta?.path || '', source: meta?.source || '', saveState: 'saved', saveError: '', timer: null,
    };
    api(`/api/skills/content?name=${encodeURIComponent(skillName)}&cwd=${encodeURIComponent(skillCwd)}`)
      .then((r) => {
        if (state.skillEditor?.key !== editorKey) return;
        Object.assign(state.skillEditor, {
          loading: false, error: '', savedContent: String(r?.content ?? ''),
          initialContent: String(r?.content ?? ''), draftContent: String(r?.content ?? ''),
          path: r?.path || state.skillEditor.path, source: r?.source || state.skillEditor.source, saveState: 'saved',
        });
        if (state.activeSection === 'plugins' && state.pluginDetail === `skill:${skillName}`) rerender();
      })
      .catch((e) => {
        if (state.skillEditor?.key !== editorKey) return;
        Object.assign(state.skillEditor, { loading: false, error: e?.message || '读取技能文件失败' });
        if (state.activeSection === 'plugins' && state.pluginDetail === `skill:${skillName}`) rerender();
      });
  }

  const ed = state.skillEditor;
  const persistNow = async () => {
    if (ed.timer) { clearTimeout(ed.timer); ed.timer = null; }
    if (ed.draftContent === ed.savedContent) { ed.saveState = 'saved'; rerender(); return; }
    const contentToSave = ed.draftContent;
    ed.saveState = 'saving'; ed.saveError = ''; rerender();
    try {
      const r = await api('/api/skills/content', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: ed.name, content: contentToSave, cwd: skillCwd }) });
      if (r?.skills) state.skillsCache = { ...(state.skillsCache || {}), skills: r.skills, hiddenCount: r.hiddenCount ?? state.skillsCache?.hiddenCount ?? 0, disabledSkills: r.disabledSkills ?? state.skillsCache?.disabledSkills ?? [] };
      ed.savedContent = contentToSave;
      if (r?.name && r.name !== ed.name) {
        ed.name = r.name; ed.key = `${skillCwd}::${r.name}`;
        if (state.pluginDetail === `skill:${skillName}`) state.pluginDetail = `skill:${r.name}`;
      }
      ed.saveState = ed.draftContent === ed.savedContent ? 'saved' : 'dirty';
    } catch (e) { ed.saveState = 'error'; ed.saveError = e?.message || '保存失败'; }
    rerender();
  };

  state._flushSkillEditor = () => { if (ed.timer) { clearTimeout(ed.timer); ed.timer = null; } if (ed.draftContent !== ed.savedContent) persistNow(); };

  const dirty = ed.draftContent !== ed.savedContent;
  const orig = ed.initialContent ?? ed.savedContent;
  const changed = ed.draftContent !== orig || ed.savedContent !== orig;
  const st = ed.saveState === 'saving' ? 'saving' : (ed.saveState === 'error' ? 'error' : (dirty ? 'dirty' : 'saved'));
  const stripped = ed.draftContent.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n)?/, '');

  return (
    <>
      <DetailHeader
        title={ed.name}
        onBack={goBack}
        right={meta && (
          <div className="row-inline">
            <Switch
              checked={meta.enabled !== false}
              onChange={async (next) => {
                try { state.skillsCache = await api('/api/skills/toggle', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: ed.name, enabled: next, cwd: skillCwd }) }); rerender(); }
                catch (e) { toast(e?.message || '切换失败', { tone: 'err' }); }
              }}
            />
          </div>
        )}
      />
      <div className="set-card opt-skill-card">
        {ed.loading ? <SettingRow label="正在读取技能内容…" /> : ed.error ? <SettingRow label="无法读取技能文件" hint={ed.error} /> : (
          <>
            <div className="opt-skill-bar">
              <div className="kvm-pill-group opt-filter-group">
                {[['edit', '编辑'], ['preview', '预览']].map(([id, label]) => (
                  <button
                    key={id} type="button" className={`kvm-seg-btn${ed.mode === id ? ' strong is-on' : ''}`}
                    onClick={() => { if (ed.mode === id) return; if (dirty) persistNow(); ed.mode = id; rerender(); }}
                  >{label}</button>
                ))}
              </div>
              <div className="row-inline">
                <StatusPill tone={st === 'saved' ? 'live' : (st === 'error' ? 'err' : 'wait')} label={st === 'saving' ? '保存中…' : (st === 'error' ? (ed.saveError || '保存失败') : (st === 'dirty' ? '未保存' : '已实时保存'))} />
                <button
                  type="button" className="kvm-pill-btn" disabled={!changed || st === 'saving'}
                  onClick={() => { if (ed.timer) { clearTimeout(ed.timer); ed.timer = null; } ed.draftContent = orig; ed.saveError = ''; if (ed.savedContent !== orig) persistNow(); else { ed.saveState = 'saved'; rerender(); } }}
                >还原初始</button>
                <button type="button" className="kvm-pill-btn primary" disabled={!dirty || st === 'saving'} onClick={persistNow}>保存</button>
              </div>
            </div>
            {ed.mode === 'preview' ? (
              <div className="opt-skill-preview md" dangerouslySetInnerHTML={typeof window.md === 'function' ? { __html: window.md(stripped || ed.draftContent) } : undefined}>{typeof window.md === 'function' ? undefined : ed.draftContent}</div>
            ) : (
              <textarea
                className="opt-skill-editor" aria-label={`${ed.name} 技能正文`} spellCheck={false} value={ed.draftContent}
                onChange={(e) => {
                  ed.draftContent = e.target.value;
                  ed.saveState = ed.draftContent === ed.savedContent ? 'saved' : 'dirty';
                  rerender();
                  if (ed.timer) clearTimeout(ed.timer);
                  if (ed.draftContent !== ed.savedContent) ed.timer = setTimeout(persistNow, 650);
                }}
                onBlur={() => { if (ed.draftContent !== ed.savedContent) persistNow(); }}
                onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); persistNow(); } }}
              />
            )}
          </>
        )}
      </div>
    </>
  );
}

function HooksDetail({ ctx, state, skillCwd, goBack, rerender }) {
  const { api, toast } = ctx;
  useEffect(() => {
    if ((!state.hooksCache || state.hooksCacheCwd !== skillCwd) && !state.hooksLoading) {
      state.hooksCacheCwd = skillCwd; state.hooksLoading = true;
      api(`/api/hooks?cwd=${encodeURIComponent(skillCwd)}`)
        .then((r) => { state.hooksCache = r; })
        .catch(() => { state.hooksCache = { hooks: [] }; })
        .finally(() => { state.hooksLoading = false; if (state.activeSection === 'plugins' && state.pluginDetail === 'hooks') rerender(); });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skillCwd]);

  const d = state.hookDraft;
  const curEv = d ? (HOOK_EVENTS.find((x) => x.value === d.event) || HOOK_EVENTS[0]) : null;
  const list = Array.isArray(state.hooksCache?.hooks) ? state.hooksCache.hooks : [];

  return (
    <>
      <DetailHeader
        title="生命周期钩子 (Hooks)" onBack={goBack}
        right={<button type="button" className="kvm-pill-btn primary" onClick={() => { state.hookDraft = { prevName: '', scope: 'global', name: '', event: 'PostToolUse', matcher: 'run_command', command: '', timeout: 30, enabled: true }; rerender(); }}>＋ 新增钩子</button>}
      />
      {d && (
        <div className="set-card pad opt-create-form">
          <SettingRow label="生效范围"><Seg value={d.scope === 'workspace' ? 'workspace' : 'global'} options={[{ value: 'global', label: '全局生效' }, { value: 'workspace', label: '当前工作区' }]} onChange={(v) => { d.scope = v; rerender(); }} /></SettingRow>
          <TextFieldRow label="钩子名称" value={d.name} onChange={(v) => { d.name = v; rerender(); }} />
          <SettingRow label="触发时机">
            <SelectPicker
              className="kvm-input full agy-select-btn"
              ariaLabel="触发时机"
              value={d.event}
              options={HOOK_EVENTS}
              onChange={(v) => { d.event = v; rerender(); }}
            />
          </SettingRow>
          {curEv.needsMatcher && <TextFieldRow label="工具匹配 (正则)" ariaLabel="工具匹配规则" value={d.matcher ?? '*'} onChange={(v) => { d.matcher = v; rerender(); }} />}
          <TextFieldRow label="执行命令" value={d.command} onChange={(v) => { d.command = v; rerender(); }} />
          <SettingRow label="超时（秒）"><input type="number" min="1" max="300" style={{ width: 110 }} className="kvm-input" aria-label="超时秒数" value={String(d.timeout || 30)} onChange={(e) => { d.timeout = Number(e.target.value) || 30; rerender(); }} /></SettingRow>
          <div className="row-inline end">
            <button type="button" className="kvm-pill-btn" onClick={() => { state.hookDraft = null; rerender(); }}>取消</button>
            <button
              type="button" className="kvm-pill-btn primary"
              onClick={async () => {
                try {
                  const primaryHandler = { event: d.event, matcher: curEv.needsMatcher ? (String(d.matcher || '*').trim() || '*') : '', command: String(d.command || '').trim(), timeout: Number(d.timeout || 30) || 30 };
                  const handlers = [primaryHandler, ...(Array.isArray(d.extraHandlers) ? d.extraHandlers : [])];
                  state.hooksCache = await postJson(api, '/api/hooks/save', { scope: d.scope, cwd: skillCwd, name: String(d.name || '').trim(), prevName: d.prevName || '', enabled: d.enabled !== false, handlers });
                  state.hookDraft = null; rerender();
                } catch (e) { toast(e?.message || '保存钩子失败', { tone: 'err' }); }
              }}
            >保存钩子</button>
          </div>
        </div>
      )}
      <div className="set-card plug-list">
        {state.hooksLoading && !state.hooksCache ? <SettingRow label="正在读取 hooks.json…" /> : !list.length ? <SettingRow label="尚未配置生命周期钩子" hint="点击右上角「＋ 新增钩子」即可创建" /> : list.map((hk) => (
          <div key={`${hk.scope}-${hk.name}`} className="plug-row">
            <div className="plug-meta">
              <div className="plug-top">
                <span className="plug-name">{hk.displayName || hk.name}</span>
                <span className="plug-ver">{hk.builtinToggleable ? '内置工程钩子' : (hk.scope === 'workspace' ? '工作区' : '全局')}</span>
                {hk.managed && !hk.builtinToggleable && <span className="plug-ver">{hk.pluginManaged ? '插件托管' : '系统托管'}</span>}
              </div>
              {hk.description ? (
                <div className="plug-desc">{hk.description}</div>
              ) : (hk.handlers?.length > 0 && (
                <div className="plug-desc">{hk.handlers.map((h) => `${h.event}${h.matcher ? `(${h.matcher})` : ''} → ${h.command}`).join('；')}</div>
              ))}
            </div>
            {hk.builtinToggleable ? (
              <div className="plug-acts">
                <Switch
                  checked={hk.enabled !== false}
                  onChange={async (next) => {
                    try { state.hooksCache = await postJson(api, '/api/hooks/toggle', { scope: hk.scope, cwd: skillCwd, name: hk.name, enabled: next }); rerender(); }
                    catch (e) { toast(e?.message || '切换失败', { tone: 'err' }); }
                  }}
                />
              </div>
            ) : !hk.managed && (
              <div className="plug-acts">
                <button
                  type="button" className="kvm-pill-btn"
                  onClick={() => {
                    const h0 = hk.handlers?.[0] || {};
                    const extraHandlers = Array.isArray(hk.handlers) && hk.handlers.length > 1 ? hk.handlers.slice(1) : [];
                    state.hookDraft = { prevName: hk.name, scope: hk.scope, name: hk.name, event: h0.event || 'PostToolUse', matcher: h0.matcher || '*', command: h0.command || '', timeout: h0.timeout || 30, enabled: hk.enabled !== false, extraHandlers };
                    rerender();
                  }}
                >编辑</button>
                <Switch
                  checked={hk.enabled !== false}
                  onChange={async (next) => {
                    try { state.hooksCache = await postJson(api, '/api/hooks/toggle', { scope: hk.scope, cwd: skillCwd, name: hk.name, enabled: next }); rerender(); }
                    catch (e) { toast(e?.message || '切换失败', { tone: 'err' }); }
                  }}
                />
                <TrashBtn
                  title="删除钩子"
                  onClick={async () => {
                    try { state.hooksCache = await postJson(api, '/api/hooks/delete', { scope: hk.scope, cwd: skillCwd, name: hk.name }); rerender(); }
                    catch (e) { toast(e?.message || '删除失败', { tone: 'err' }); }
                  }}
                />
              </div>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

function SidecarsDetail({ ctx, state, goBack, rerender }) {
  const { api, toast } = ctx;
  useEffect(() => {
    if (!state.sidecarsCache && !state.sidecarsLoading) {
      state.sidecarsLoading = true;
      api('/api/sidecars')
        .then((r) => { state.sidecarsCache = r; })
        .catch(() => { state.sidecarsCache = { sidecars: [] }; })
        .finally(() => { state.sidecarsLoading = false; if (state.activeSection === 'plugins' && state.pluginDetail === 'sidecars') rerender(); });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const d = state.sidecarDraft;
  const list = Array.isArray(state.sidecarsCache?.sidecars) ? state.sidecarsCache.sidecars : [];

  return (
    <>
      <DetailHeader
        title="定时与后台守护 (Sidecars)" onBack={goBack}
        right={<button type="button" className="kvm-pill-btn primary" onClick={() => { state.sidecarDraft = { id: '', kind: 'schedule', displayName: '', description: '', cron: '0 9 * * *', timezone: 'Asia/Shanghai', prompt: '', command: '', args: '', restartPolicy: 'always' }; rerender(); }}>＋ 新增任务</button>}
      />
      {d && (
        <div className="set-card pad opt-create-form">
          <SettingRow label="任务类型"><Seg value={d.kind === 'command' ? 'command' : 'schedule'} options={[{ value: 'schedule', label: '定时智能体任务' }, { value: 'command', label: '后台守护命令' }]} onChange={(v) => { d.kind = v; rerender(); }} /></SettingRow>
          <TextFieldRow label="英文标识" ariaLabel="任务标识" value={d.id} onChange={(v) => { d.id = v; rerender(); }} />
          <TextFieldRow label="显示名称" value={d.displayName} onChange={(v) => { d.displayName = v; rerender(); }} />
          <TextFieldRow label="简要说明" value={d.description} onChange={(v) => { d.description = v; rerender(); }} />
          {d.kind === 'schedule' ? (
            <>
              <TextFieldRow label="Cron 计划" ariaLabel="Cron 表达式" value={d.cron || '0 9 * * *'} onChange={(v) => { d.cron = v; rerender(); }} />
              <TextFieldRow label="时区" value={d.timezone || 'Asia/Shanghai'} onChange={(v) => { d.timezone = v; rerender(); }} />
              <SettingRow label="定时执行内容"><textarea rows={3} className="set-textarea opt-skill-body" aria-label="定时任务提示词" value={d.prompt || ''} onChange={(e) => { d.prompt = e.target.value; rerender(); }} /></SettingRow>
            </>
          ) : (
            <>
              <TextFieldRow label="启动命令" value={d.command} onChange={(v) => { d.command = v; rerender(); }} />
              <TextFieldRow label="命令参数" value={Array.isArray(d.args) ? d.args.join(' ') : (d.args || '')} onChange={(v) => { d.args = v; rerender(); }} />
              <SettingRow label="重启策略"><Seg value={d.restartPolicy || 'always'} options={[{ value: 'always', label: '始终重启' }, { value: 'on-failure', label: '失败重启' }, { value: 'never', label: '单次不重启' }]} onChange={(v) => { d.restartPolicy = v; rerender(); }} /></SettingRow>
            </>
          )}
          <div className="row-inline end">
            <button type="button" className="kvm-pill-btn" onClick={() => { state.sidecarDraft = null; rerender(); }}>取消</button>
            <button
              type="button" className="kvm-pill-btn primary"
              onClick={async () => {
                try { state.sidecarsCache = await postJson(api, '/api/sidecars/save', d); state.sidecarDraft = null; rerender(); }
                catch (e) { toast(e?.message || '保存失败', { tone: 'err' }); }
              }}
            >保存任务</button>
          </div>
        </div>
      )}
      <div className="set-card plug-list">
        {state.sidecarsLoading && !state.sidecarsCache ? <SettingRow label="正在扫描 sidecars 目录…" /> : !list.length ? <SettingRow label="尚未配置定时或后台守护任务" hint="点击右上角「＋ 新增任务」即可创建" /> : list.map((sc) => (
          <div key={sc.id} className="plug-row">
            <div className="plug-meta">
              <div className="plug-top">
                <span className="plug-name">{sc.displayName || sc.id}</span>
                <span className="plug-ver">{sc.kind === 'schedule' ? '定时任务' : '守护进程'}</span>
                <span className="plug-ver">{sc.restartPolicy}</span>
                {sc.readonly && <span className="plug-ver">插件内置 · {sc.source}</span>}
              </div>
              <div className="plug-desc">{sc.kind === 'schedule' ? `${sc.cron} (${sc.timezone}) · ${sc.prompt || sc.description || ''}` : `${sc.command} ${(sc.args || []).join(' ')}`.trim()}</div>
            </div>
            {!sc.readonly && (
              <div className="plug-acts">
                <button
                  type="button" className="kvm-pill-btn"
                  onClick={() => { state.sidecarDraft = { ...sc, args: (sc.args || []).join(' '), cron: sc.cron || '0 9 * * *', timezone: sc.timezone || 'Asia/Shanghai', prompt: sc.prompt || '', command: sc.command || '', restartPolicy: sc.restartPolicy || 'always' }; rerender(); }}
                >编辑</button>
                <TrashBtn
                  title="删除任务"
                  onClick={async () => {
                    try { state.sidecarsCache = await postJson(api, '/api/sidecars/delete', { id: sc.id }); rerender(); }
                    catch (e) { toast(e?.message || '删除失败', { tone: 'err' }); }
                  }}
                />
              </div>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

export function PluginsTab({ ctx, state, saveServerSettings, rerender, secBlockHelper, rowHelper, makeBtnHelper }) {
  const { api, toast, S } = ctx;
  const srv = S.serverSettings || {};
  const mcps = srv.mcpServers || [];
  const skillCwd = window.activeWorkspaceCwd?.() || srv.cwd || '';
  const [importing, setImporting] = useState(false);
  const [officeReady, setOfficeReady] = useState(Boolean(window.AgyOffice));
  const [tokDraft, setTokDraft] = useState('');
  const importInputRef = useRef(null);

  const goBack = () => {
    try { state._flushSkillEditor?.(); } catch { /* ignore */ }
    state.pluginDetail = null;
    rerender();
  };

  const toggleModule = async (id, next) => {
    try {
      const r = await postJson(api, '/api/modules/toggle', { id, enabled: next });
      if (r.settings) S.serverSettings = r.settings;
      if (Array.isArray(r.modules)) state.modulesCache = r.modules;
      state.skillsCache = null;
      window.AgyModules?.syncUI?.();
      rerender();
    } catch (e) { toast(e?.message || '切换失败', { tone: 'err' }); rerender(); }
  };

  useEffect(() => {
    if (!state.modulesCache) {
      api('/api/modules')
        .then((r) => { state.modulesCache = Array.isArray(r?.modules) ? r.modules : []; })
        .catch(() => { state.modulesCache = []; })
        .finally(() => { if (state.activeSection === 'plugins') rerender(); });
    }
    if (state.skillsCacheCwd !== skillCwd) { state.skillsCache = null; state.skillsCacheCwd = skillCwd; }
    if (!state.skillsCache) {
      api(`/api/skills?cwd=${encodeURIComponent(skillCwd)}`)
        .then((r) => { state.skillsCache = r; })
        .catch(() => { state.skillsCache = { skills: [] }; })
        .finally(() => { if (state.activeSection === 'plugins') rerender(); });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skillCwd, state.pluginDetail]);

  useEffect(() => {
    if (state.pluginDetail === 'office-suite' && !officeReady && window.AgyLazy) {
      window.AgyLazy.load('officeSuite').then(() => setOfficeReady(Boolean(window.AgyOffice))).catch(() => {});
    }
  }, [state.pluginDetail, officeReady]);

  if (typeof state.pluginDetail === 'string' && state.pluginDetail.startsWith('skill:')) {
    return <SkillDetail ctx={ctx} state={state} skillName={state.pluginDetail.slice(6)} skillCwd={skillCwd} goBack={goBack} rerender={rerender} />;
  }
  if (typeof state.pluginDetail === 'string' && state.pluginDetail.startsWith('mcp:')) {
    const mcpItem = mcps.find((x) => x.id === state.pluginDetail.slice(4));
    if (mcpItem) {
      const isOn = mcpItem.enabled !== false;
      const transport = resolveMcpTransportUi(mcpItem);
      const isRemote = transport === 'http' || transport === 'sse';
      const cmdLine = `${mcpItem.command || ''} ${(mcpItem.args || []).join(' ')}`.trim();
      const editKey = `edit:${mcpItem.id}`;
      if (!state.mcpDetailDraft || state.mcpDetailDraft.key !== editKey) {
        state.mcpDetailDraft = {
          key: editKey,
          url: String(mcpItem.url || ''),
          headersText: formatKvLines(mcpItem.headers, ':'),
          command: String(mcpItem.command || ''),
          argsText: Array.isArray(mcpItem.args) ? mcpItem.args.join(' ') : String(mcpItem.args || ''),
          envText: formatKvLines(mcpItem.env, '='),
        };
      }
      const ed = state.mcpDetailDraft;
      const transportLabel = transport === 'http' ? '远程 HTTP' : (transport === 'sse' ? '远程 SSE' : '本地命令 (Stdio)');
      return (
        <>
          <DetailHeader title={mcpItem.name || 'MCP 服务'} onBack={() => { state.mcpDetailDraft = null; goBack(); }} />
          <SecBlock title="服务信息">
            <SettingRow label="启用此 MCP"><div className="row-inline"><StatusPill tone={isOn ? 'live' : 'idle'} label={isOn ? '已启用' : '已停用'} /><Switch checked={isOn} onChange={async (next) => { await saveServerSettings({ mcpServers: mcps.map((x) => (x.id === mcpItem.id ? { ...x, enabled: next } : x)) }); rerender(); }} /></div></SettingRow>
            <SettingRow label="传输方式"><span className="opt-meta-val">{transportLabel}</span></SettingRow>
            {isRemote ? (
              <>
                <TextFieldRow label="服务网址" ariaLabel="MCP 服务网址" value={ed.url} onChange={(v) => { ed.url = v; rerender(); }} />
                <SettingRow label="请求头（可选）" hint="每行一条，格式 Header: Value（敏感值会自动加密脱敏）">
                  <textarea rows={3} className="set-textarea opt-skill-body mono" aria-label="MCP 请求头" placeholder="Authorization: Bearer sk-..." value={ed.headersText} onChange={(e) => { ed.headersText = e.target.value; rerender(); }} />
                </SettingRow>
              </>
            ) : (
              <>
                <TextFieldRow label="启动命令" value={ed.command} onChange={(v) => { ed.command = v; rerender(); }} />
                <TextFieldRow label="命令参数" value={ed.argsText} onChange={(v) => { ed.argsText = v; rerender(); }} />
                <SettingRow label="环境变量（可选）" hint="每行一条，格式 KEY=VALUE">
                  <textarea rows={3} className="set-textarea opt-skill-body mono" aria-label="MCP 环境变量" placeholder="API_KEY=..." value={ed.envText} onChange={(e) => { ed.envText = e.target.value; rerender(); }} />
                </SettingRow>
              </>
            )}
            <SettingRow label="保存修改">
              <button
                type="button"
                className="kvm-pill-btn primary"
                onClick={async () => {
                  if (isRemote && !/^https?:\/\//i.test(String(ed.url || '').trim())) {
                    toast('请输入 http:// 或 https:// 开头的有效网址', { tone: 'err' });
                    return;
                  }
                  if (!isRemote && !String(ed.command || '').trim()) {
                    toast('启动命令不能为空', { tone: 'err' });
                    return;
                  }
                  const updated = isRemote
                    ? { ...mcpItem, transport, url: ed.url.trim(), headers: parseKvLines(ed.headersText, ':') }
                    : { ...mcpItem, transport: 'stdio', command: ed.command.trim(), args: ed.argsText.trim().split(/\s+/).filter(Boolean), env: parseKvLines(ed.envText, '=') };
                  await saveServerSettings({ mcpServers: mcps.map((x) => (x.id === mcpItem.id ? updated : x)) });
                  state.mcpDetailDraft = null;
                  toast('MCP 配置已保存');
                  rerender();
                }}
              >保存配置</button>
            </SettingRow>
            {!isRemote && <SettingRow label="当前命令行"><span className="opt-meta-val mono">{cmdLine || '—'}</span></SettingRow>}
          </SecBlock>
        </>
      );
    }
    state.pluginDetail = null;
  }
  if (state.pluginDetail === 'hooks') return <HooksDetail ctx={ctx} state={state} skillCwd={skillCwd} goBack={goBack} rerender={rerender} />;
  if (state.pluginDetail === 'sidecars') return <SidecarsDetail ctx={ctx} state={state} goBack={goBack} rerender={rerender} />;
  if (state.pluginDetail === 'lan-kvm') {
    return (
      <>
        <DetailHeader title="局域网无界键鼠" onBack={goBack} />
        <LanKvmDetail ctx={ctx} state={state} rerender={rerender} />
      </>
    );
  }
  if (state.pluginDetail === 'screenshot') {
    return (
      <>
        <DetailHeader title="桌面截屏助手" onBack={goBack} />
        <ScreenshotDetail ctx={ctx} state={state} rerender={rerender} />
      </>
    );
  }
  if (state.pluginDetail) {
    if (!state.modulesCache) return <DetailHeader title="加载配置中…" onBack={goBack} />;
    const mod = state.modulesCache.find((m) => m.id === state.pluginDetail);
    if (!mod) { state.pluginDetail = null; }
    else if (state.pluginDetail === 'translate') {
      const shareStatus = srv.translateShareStatus || {};
      const sharePeers = Array.isArray(shareStatus.peers) ? shareStatus.peers : [];
      const curTargetLang = srv.translateTargetLang || ctx.UI?.translateTargetLang || 'auto';
      const opts = [{ value: 'auto', label: tt('settings.translate.followUi', '跟随界面') }, ...(window.AgyI18n?.THOUGHT_LANG_IDS || ['zh-CN', 'en']).map((id) => ({ value: id, label: LANG_LABELS[id] || id }))];
      const curMeta = opts.find((o) => o.value === curTargetLang) || opts[0];
      return (
        <>
          <DetailHeader title="离线思考翻译" onBack={goBack} />
          <SecBlock title={tt('settings.translate.config', '翻译配置')} searchId="sec:翻译配置">
            <SettingRow label={tt('settings.translate.enable', '启用离线翻译扩展')} searchId="row:translate:启用">
              <div className="row-inline">
                <StatusPill tone={mod.enabled ? 'live' : 'idle'} label={(!shareStatus.localHunyuanInstalled && sharePeers.length) ? `共享自 ${sharePeers[0].deviceName || sharePeers[0].deviceId}` : (mod.enabled ? '已启用' : '未启用')} />
                <Switch checked={Boolean(mod.enabled)} onChange={(next) => toggleModule('translate', next)} />
              </div>
            </SettingRow>
            <SettingRow label={tt('settings.translate.auto', '自动翻译思考过程')} searchId="row:translate:自动翻译">
              <Switch checked={srv.translateThinking !== false} onChange={async (next) => { try { if (ctx.UI) { ctx.UI.translateThinking = next; ctx.saveUI?.(); } await saveServerSettings({ translateThinking: next }); rerender(); } catch (e) { toast(e?.message || '保存失败', { tone: 'err' }); } }} />
            </SettingRow>
            <SettingRow label={tt('settings.translate.engine', '离线翻译引擎')} searchId="row:translate:引擎">
              <Seg value={srv.translateEngine === 'argos' ? 'argos' : 'hunyuan'} options={[{ value: 'hunyuan', label: '混元 HY' }, { value: 'argos', label: 'Argos' }]} onChange={async (val) => { try { if (ctx.UI) { ctx.UI.translateEngine = val; ctx.saveUI?.(); } await saveServerSettings({ translateEngine: val }); rerender(); } catch (e) { toast(e?.message || '切换引擎失败', { tone: 'err' }); } }} />
            </SettingRow>
            <SettingRow label={tt('settings.translate.targetLang', '思考翻译语言')} searchId="row:translate:目标语言">
              <PickerButton onOpen={(btn) => ctx.openPicker(btn, opts, curMeta.value, async (val) => {
                try {
                  if (ctx.UI) { ctx.UI.translateTargetLang = val; ctx.saveUI?.({ userAction: true, immediate: true, changedKeys: ['translateTargetLang'] }); }
                  await saveServerSettings({ translateTargetLang: val });
                  window.refreshThinkingTranslation?.(true);
                  rerender();
                } catch (e) { toast(e?.message || tt('common.saveFailed', '保存失败'), { tone: 'err' }); }
              })}>
                <span className="sval-lbl">{curMeta.label}</span>
                <span className="sval-caret">▾</span>
              </PickerButton>
            </SettingRow>
          </SecBlock>
        </>
      );
    } else if (state.pluginDetail === 'gitee') {
      const giteeCfg = srv.gitee || {};
      const connected = Boolean(giteeCfg.tokenSet || giteeCfg.envFallback);
      return (
        <>
          <DetailHeader title="Gitee 仓库与云同步" onBack={goBack} />
          <SecBlock title="同步与凭据" searchId="sec:同步与凭据">
            <SettingRow label="启用 Gitee 扩展" searchId="row:gitee:启用">
              <div className="row-inline">
                <StatusPill tone={mod.enabled ? (connected ? 'live' : 'wait') : 'idle'} label={!mod.enabled ? '未启用' : (giteeCfg.username ? `@${giteeCfg.username}` : (connected ? '已配置令牌' : '未配置令牌'))} />
                <Switch checked={Boolean(mod.enabled)} onChange={(next) => toggleModule('gitee', next)} />
              </div>
            </SettingRow>
            <SettingRow label="私人令牌" searchId="row:gitee:私人令牌">
              <div className="kvm-inline-group">
                <input type="password" className="kvm-input" aria-label="Gitee 私人令牌" autoComplete="off" spellCheck={false} value={tokDraft} onChange={(e) => setTokDraft(e.target.value)} />
                <button
                  type="button" className="kvm-pill-btn primary"
                  onClick={async () => {
                    const tok = tokDraft.trim();
                    if (!tok) { toast('请输入 Gitee 私人令牌'); return; }
                    try {
                      const res = await postJson(api, '/api/gitee/verify', { token: tok, baseUrl: giteeCfg.baseUrl || 'https://gitee.com' });
                      if (res?.settings) S.serverSettings = res.settings;
                      setTokDraft(''); toast(`已连接 Gitee @${res?.user?.login || ''}`); rerender();
                    } catch (e) { toast(e?.message || 'Gitee 验证失败', { tone: 'err' }); }
                  }}
                >验证并保存</button>
              </div>
            </SettingRow>
            <SettingRow label="安全与同步提示" hint="云同步仅写入你自己的私有 Gitee 仓库独立分支。当前会按明文同步自定义供应商密钥、Open Design 凭证与 MCP 配置，并在新设备拉取时自动挂载外部插件包钩子（不会同步 Gitee 令牌、Google OAuth 与无界键鼠共享密钥）。请务必仅绑定本人私有仓库。" searchId="row:gitee:安全提示">
              <span className="badge warn">私有仓明文</span>
            </SettingRow>
          </SecBlock>
        </>
      );
    } else if (state.pluginDetail === 'office-suite') {
      return (
        <>
          <DetailHeader title={mod.name || 'Office 文档套件'} onBack={goBack} />
          <SecBlock title="模块状态" searchId="sec:Office模块状态">
            <SettingRow label="启用 Office 文档套件" hint="关闭后隐藏空白处右键菜单的「新建文档」入口并停止相关服务" searchId="row:office:启用">
              <div className="row-inline"><StatusPill tone={mod.enabled ? 'live' : 'idle'} label={mod.enabled ? '已启用' : '未启用'} /><Switch checked={Boolean(mod.enabled)} onChange={(next) => toggleModule('office-suite', next)} /></div>
            </SettingRow>
          </SecBlock>
          {mod.enabled && officeReady && (
            <ExternalMount
              deps={[mod.enabled, officeReady]}
              renderFn={(el) => {
                if (!window.AgyOffice?.renderSettingsSection) return;
                window.AgyOffice.renderSettingsSection({ box: el, secBlock: secBlockHelper, row: rowHelper, makeBtn: makeBtnHelper, S, saveServerSettings });
                const wrap = ctx.el('div', 'row-inline');
                wrap.append(
                  makeBtnHelper('新建文档', 'sval-sm', () => { ctx.closeSettings?.(); window.AgyOffice?.createAndOpen?.('docx'); }),
                  makeBtnHelper('打开文档', 'sval-sm primary', () => { ctx.closeSettings?.(); window.AgyOffice?.openPicker?.(); }),
                );
                el.appendChild(secBlockHelper('快捷入口', [rowHelper('新建或打开文档', null, wrap)]));
              }}
            />
          )}
        </>
      );
    } else {
      return (
        <>
          <DetailHeader title={mod.name} onBack={goBack} />
          <SecBlock title="模块状态">
            <SettingRow label={`启用${mod.name}`}>
              <div className="row-inline"><StatusPill tone={mod.enabled ? (mod.statusTone || 'live') : 'idle'} label={mod.enabled ? (mod.statusText || '已启用') : '未启用'} /><Switch checked={Boolean(mod.enabled)} onChange={(next) => toggleModule(mod.id, next)} /></div>
            </SettingRow>
            {mod.external && mod.version && <SettingRow label="版本"><span className="opt-meta-val">{`v${String(mod.version).replace(/^v/i, '')}`}</span></SettingRow>}
            {mod.external && <SettingRow label="包含技能包"><span className="opt-meta-val">{mod.skillsDir ? '是' : '否'}</span></SettingRow>}
            {mod.enabled && mod.id === 'ideas' && typeof window.AgyIdeas?.open === 'function' && (
              <SettingRow label="快捷入口"><button type="button" className="kvm-pill-btn primary" onClick={() => { ctx.closeSettings?.(); window.AgyIdeas.open(); }}>打开收藏夹</button></SettingRow>
            )}
          </SecBlock>
        </>
      );
    }
  }

  const skillList = state.skillsCache?.skills || [];
  const modList = Array.isArray(state.modulesCache) ? state.modulesCache : [];
  if (!['all', 'ext', 'skill', 'mcp'].includes(state.pluginTab)) state.pluginTab = 'all';
  const entries = [
    ...modList.map((m) => ({ kind: m.category === 'harness' ? 'harness' : 'ext', id: m.id, name: m.name, tag: m.tag || (m.category === 'harness' ? '内核' : '扩展'), icon: m.icon || 'plugin', desc: m.description || '', enabled: Boolean(m.enabled), statusText: m.statusText || '', statusTone: m.statusTone || 'idle', hasConfig: Boolean(m.hasConfig), raw: m })),
    ...mcps.map((m) => ({ kind: 'mcp', id: m.id, name: m.name, tag: 'MCP', icon: '', desc: m.description || (m.url ? String(m.url) : `${m.command || ''} ${(m.args || []).join(' ')}`.trim()), enabled: m.enabled !== false, raw: m })),
    ...skillList.map((sk) => ({ kind: 'skill', id: sk.name, name: sk.name, tag: sk.version ? String(sk.version) : 'Skill', icon: '', desc: sk.description || sk.path || '', enabled: sk.enabled !== false, raw: sk })),
    { kind: 'ext', id: 'hooks', name: '生命周期钩子 (Hooks)', tag: '官方自动化', icon: 'bolt', desc: '按官方 hooks.json 在工具执行前后、会话启动或回合结束时自动跑脚本', enabled: true, hasConfig: true, isOfficialPanel: true },
    { kind: 'ext', id: 'sidecars', name: '定时与后台守护 (Sidecars)', tag: '官方自动化', icon: 'clock', desc: '按官方 sidecar.json 管理 Cron 定时智能体任务与自动拉起的后台进程', enabled: true, hasConfig: true, isOfficialPanel: true },
  ].filter((it) => {
    if (state.pluginTab === 'ext' ? (it.kind !== 'ext' && it.kind !== 'harness') : (state.pluginTab !== 'all' && it.kind !== state.pluginTab)) return false;
    return true;
  });
  const groups = [
    { key: 'ext', title: '扩展', items: entries.filter((it) => it.kind === 'ext' && !it.isOfficialPanel) },
    { key: 'harness', title: '外挂内核', items: entries.filter((it) => it.kind === 'harness') },
    { key: 'mcp', title: 'MCP', items: entries.filter((it) => it.kind === 'mcp') },
    { key: 'skill', title: 'Skill', items: entries.filter((it) => it.kind === 'skill') },
    { key: 'auto', title: '自动化与后台', items: entries.filter((it) => it.isOfficialPanel) },
  ].filter((g) => g.items.length > 0);

  const handleImportFile = async (file) => {
    if (!file || importing) return;
    if (file.size > 24 * 1024 * 1024) {
      toast('导入文件不能超过 24MB', { tone: 'err' });
      return;
    }
    setImporting(true);
    try {
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取本地文件失败'));
        reader.readAsDataURL(file);
      });
      const r = await postJson(api, '/api/plugins/import', {
        fileName: file.name,
        dataBase64,
        cwd: skillCwd,
      });
      if (r.settings) S.serverSettings = r.settings;
      if (Array.isArray(r.modules)) state.modulesCache = r.modules;
      if (Array.isArray(r.skills)) {
        state.skillsCache = {
          ...(state.skillsCache || {}),
          skills: r.skills,
          disabledSkills: r.disabledSkills ?? state.skillsCache?.disabledSkills ?? [],
        };
      }
      window.AgyModules?.syncUI?.();
      rerender();
    } catch (e) {
      toast(e?.message || '导入失败', { tone: 'err' });
    } finally {
      setImporting(false);
    }
  };

  return (
    <>
      <div className="plug-toolbar" data-search-id="sec:选配中心">
        <div className="kvm-pill-group opt-filter-group">
          {[['all', '全部'], ['ext', '扩展'], ['mcp', 'MCP'], ['skill', 'Skill']].map(([id, label]) => (
            <button key={id} type="button" className={`kvm-seg-btn${state.pluginTab === id ? ' strong is-on' : ''}`} onClick={() => { state.pluginTab = id; rerender(); }}>{label}</button>
          ))}
        </div>
        <div className="plug-toolbar-r">
          <input
            ref={importInputRef}
            type="file"
            accept=".zip,.md,application/zip,text/markdown"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) handleImportFile(f);
            }}
          />
          <button
            type="button"
            className="kvm-pill-btn primary"
            disabled={importing}
            title="选择本地 SKILL.md 文件或 .zip 技能 / 插件压缩包导入"
            onClick={() => importInputRef.current?.click()}
          >{importing ? '导入中…' : '＋ 添加 Skill / 插件'}</button>
        </div>
      </div>

      {!state.modulesCache && !state.skillsCache && !mcps.length ? (
        <SecBlock title="功能扩展" searchId="sec:插件选配-loading" cardClass="plug-list"><SettingRow label="加载选配清单中…" /></SecBlock>
      ) : !groups.length ? (
        <SecBlock title="插件选配" searchId="sec:插件选配-empty" cardClass="plug-list"><SettingRow label="暂无匹配项" /></SecBlock>
      ) : groups.map((g) => (
        <SecBlock key={g.key} title={g.title} searchId={`sec:插件选配-${g.key}`} cardClass="plug-list">
          {g.items.map((it) => {
            const metaTip = [it.tag, it.statusText, it.desc].filter(Boolean).join(' · ');
            return (
              <div
                key={`${it.kind}-${it.id}`} className="plug-row is-clickable"
                data-search-id={`plugin:${it.kind}:${it.id}`} data-module-id={it.id} data-plug-kind={it.kind}
                onClick={(e) => {
                  if (e.target.closest('.plug-acts, button, input, label, select, textarea, a')) return;
                  state.pluginDetail = it.kind === 'skill' ? `skill:${it.name}` : (it.kind === 'mcp' ? `mcp:${it.id}` : it.id);
                  rerender();
                }}
              >
                <PlugGlyph name={it.name} kind={it.kind} iconName={it.icon} />
                <div className="plug-meta" title={metaTip || undefined}>
                  <div className="plug-top">
                    <span className="plug-name">{it.name}</span>
                    {(it.kind === 'ext' || it.kind === 'harness') && it.statusText && it.enabled && (
                      <span className="opt-inline-st" data-tone={it.statusTone || 'live'} title={it.statusText} aria-label={it.statusText}><span className="kvm-dot" /></span>
                    )}
                  </div>
                </div>
                <div className="plug-acts">
                  {(it.kind === 'ext' || it.kind === 'harness') ? (
                    <>
                      {it.hasConfig && <button type="button" className="kvm-pill-btn" onClick={() => { state.pluginDetail = it.id; rerender(); }}>{it.isOfficialPanel ? '管理' : '配置'}</button>}
                      {!it.isOfficialPanel && <Switch checked={it.enabled} onChange={(next) => toggleModule(it.id, next)} />}
                      {it.raw?.external && (
                        <TrashBtn
                          title="删除插件包" ariaLabel={`删除 ${it.name}`}
                          onClick={async () => {
                            const ok = await window.openConfirmDialog({
                              title: '删除插件包',
                              message: `确定删除插件包「${it.name}」吗？\n该插件自带的技能与钩子会一并移除，删除后不可恢复。`,
                              confirmText: '删除插件',
                              cancelText: '取消',
                              danger: true,
                            });
                            if (!ok) return;
                            try {
                              const r = await postJson(api, '/api/modules/delete', { id: it.id });
                              if (r.settings) S.serverSettings = r.settings;
                              if (Array.isArray(r.modules)) state.modulesCache = r.modules;
                              state.skillsCache = null; window.AgyModules?.syncUI?.(); rerender();
                            } catch (e) { toast(e?.message || '删除失败', { tone: 'err' }); }
                          }}
                        />
                      )}
                    </>
                  ) : it.kind === 'mcp' ? (
                    <>
                      <Switch checked={it.enabled} onChange={async (next) => { await saveServerSettings({ mcpServers: mcps.map((x) => (x.id === it.id ? { ...x, enabled: next } : x)) }); rerender(); }} />
                      <TrashBtn title="删除" ariaLabel={`删除 ${it.name}`} onClick={async () => { await saveServerSettings({ mcpServers: mcps.filter((x) => x.id !== it.id) }); rerender(); }} />
                    </>
                  ) : (
                    <>
                      <Switch
                        checked={it.enabled}
                        onChange={async (next) => {
                          try { state.skillsCache = await postJson(api, '/api/skills/toggle', { name: it.name, enabled: next, cwd: skillCwd }); rerender(); }
                          catch (e) { toast(e?.message || '切换失败', { tone: 'err' }); rerender(); }
                        }}
                      />
                      <TrashBtn
                        title="删除技能" ariaLabel={`删除 ${it.name}`}
                        onClick={async () => {
                          try { state.skillsCache = await postJson(api, '/api/skills/delete', { name: it.name, cwd: skillCwd }); rerender(); }
                          catch (e) { toast(`删除失败：${e.message}`); }
                        }}
                      />
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </SecBlock>
      ))}
    </>
  );
}

export function ShortcutsTab({ ctx, state, rerender }) {
  const { pmItemsRef, savePm, shortcutsRef, saveShortcuts, resetShortcuts, SHORTCUT_META } = ctx;
  const shortcuts = shortcutsRef();
  const pmList = pmItemsRef();
  const blurGuardRef = useRef(0);
  const autoSaveRef = useRef(null);
  const taRef = useRef(null);

  const persistDraft = () => {
    const d = state.promptDraft;
    if (!d) return false;
    const bodyVal = String(d.body || '').trim();
    if (!bodyVal) return false;
    const item = { hk: String(d.hk || '').trim(), body: bodyVal };
    if (d.idx >= 0 && d.idx < pmList.length) {
      const prev = pmList[d.idx];
      if (prev && prev.body === item.body && String(prev.hk || '') === item.hk) return false;
      pmList[d.idx] = item;
    } else { pmList.push(item); d.idx = pmList.length - 1; }
    savePm();
    return true;
  };

  useEffect(() => {
    if (state.promptDraft && !state.recordingPromptHk && taRef.current) {
      taRef.current.focus();
      const len = taRef.current.value.length;
      try { taRef.current.setSelectionRange(len, len); } catch { /* ignore */ }
    }
    return () => { if (autoSaveRef.current) clearTimeout(autoSaveRef.current); };
  }, [state.promptDraft?.idx]);

  // 处于快捷提示词编辑态（无论刚改完文字还是刚录完快捷键）时，点击编辑器外的空白处立即保存并退出编辑
  useEffect(() => {
    if (!state.promptDraft) return undefined;
    const onOutsidePointerDown = (e) => {
      if (!state.promptDraft) return;
      const tgt = e.target;
      if (tgt?.closest?.('.pm-inline-editor, .confirm-backdrop, .agy-modal-backdrop, .toast')) return;
      if (autoSaveRef.current) { clearTimeout(autoSaveRef.current); autoSaveRef.current = null; }
      persistDraft();
      state.promptDraft = null;
      state.recordingPromptHk = false;
      rerender();
    };
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    return () => document.removeEventListener('pointerdown', onOutsidePointerDown, true);
  }, [Boolean(state.promptDraft), state.promptDraft?.idx]);

  const renderInlineEditor = () => {
    const d = state.promptDraft;
    return (
      <div key={`pm-ed-${d.idx}`} className="pm-inline-editor pm-editor-card">
        <div
          className={`pm-body-box${state.recordingPromptHk ? ' is-recording' : ''}`}
          onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); taRef.current?.focus(); } }}
        >
          <textarea
            ref={taRef} rows={3} className="pm-body-input" aria-label="快捷提示词内容" value={d.body || ''}
            readOnly={Boolean(state.recordingPromptHk)}
            onChange={(e) => {
              if (state.recordingPromptHk || Date.now() < Number(state.promptRecordGuardUntil || 0)) return;
              d.body = e.target.value; rerender();
              if (autoSaveRef.current) clearTimeout(autoSaveRef.current);
              autoSaveRef.current = setTimeout(() => { autoSaveRef.current = null; persistDraft(); }, 260);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault(); e.stopPropagation();
                if (autoSaveRef.current) { clearTimeout(autoSaveRef.current); autoSaveRef.current = null; }
                persistDraft(); state.promptDraft = null; state.recordingPromptHk = false; rerender();
              }
            }}
            onBlur={(e) => {
              if (autoSaveRef.current) { clearTimeout(autoSaveRef.current); autoSaveRef.current = null; }
              persistDraft();
              const activeDraft = d;
              const wrap = e.currentTarget.closest('.pm-inline-editor');
              setTimeout(() => {
                if (state.promptDraft !== activeDraft || state.recordingPromptHk || Date.now() < blurGuardRef.current) return;
                if (document.activeElement && wrap?.contains(document.activeElement)) return;
                persistDraft(); state.promptDraft = null; state.recordingPromptHk = false; rerender();
              }, 120);
            }}
          />
          <div className="pm-body-hk">
            <button
              type="button" className={`sval-sm pm-hk-btn${state.recordingPromptHk ? ' primary' : (d.hk ? ' has-hk' : '')}`}
              title={state.recordingPromptHk ? '按 Esc 取消录制' : '点击录制快捷键'}
              onMouseDown={(e) => { e.preventDefault(); blurGuardRef.current = Date.now() + 500; taRef.current?.blur(); }}
              onTouchStart={() => { blurGuardRef.current = Date.now() + 500; taRef.current?.blur(); }}
              onClick={() => {
                blurGuardRef.current = Date.now() + 500;
                const nextRecording = !state.recordingPromptHk;
                state.recordingActionId = null;
                state.recordingPromptHk = nextRecording;
                if (nextRecording) taRef.current?.blur();
                rerender();
              }}
            >{state.recordingPromptHk ? '请按下组合键…' : (d.hk || '录制快捷键')}</button>
            {d.hk && (
              <button
                type="button" className="sval-sm pm-hk-clear" title="清除快捷键" aria-label="清除快捷键"
                onMouseDown={(e) => { e.preventDefault(); blurGuardRef.current = Date.now() + 500; }}
                onClick={() => { blurGuardRef.current = Date.now() + 500; d.hk = ''; state.recordingPromptHk = false; persistDraft(); rerender(); }}
              >×</button>
            )}
            {d.idx >= 0 && (
              <button
                type="button" className="sval-sm danger pm-inline-del"
                onMouseDown={(e) => { e.preventDefault(); blurGuardRef.current = Date.now() + 600; }}
                onClick={async () => {
                  blurGuardRef.current = Date.now() + 600;
                  const raw = String(d.body || '').replace(/\s+/g, ' ').trim();
                  const msg = raw ? `确定删除模板「${raw.length > 24 ? `${raw.slice(0, 24)}…` : raw}」吗？删除后不可恢复。` : '确定删除该模板吗？删除后不可恢复。';
                  const ok = await window.openConfirmDialog({ title: '删除模板', message: msg, confirmText: '删除', cancelText: '取消', danger: true });
                  if (!ok) return;
                  pmList.splice(d.idx, 1); savePm(); state.promptDraft = null; state.recordingPromptHk = false; rerender();
                }}
              >删除</button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <>
      <SecBlock
        title="全局快捷键" searchId="sec:全局快捷键"
        action={<div className="row-inline"><button type="button" className="sval-sm" onClick={() => { resetShortcuts(); state.recordingActionId = null; rerender(); }}>恢复默认</button></div>}
      >
        {SHORTCUT_META.map((meta) => {
          const cur = shortcuts[meta.id] || '';
          const isRec = state.recordingActionId === meta.id;
          const hasAux = cur !== meta.def || Boolean(cur);
          return (
            <SettingRow
              key={meta.id} label={meta.label} hint={meta.desc} searchId={`shortcut:${meta.id}`}
              className={hasAux ? 'has-kbd-aux' : ''}
              onClick={hasAux ? (e) => {
                if (e.target.closest('button')) return;
                const rowEl = e.currentTarget;
                const show = !rowEl.classList.contains('show-aux');
                rowEl.parentElement?.querySelectorAll('.set-row.show-aux').forEach((x) => x.classList.remove('show-aux'));
                if (show) rowEl.classList.add('show-aux');
              } : undefined}
            >
              <div className="row-inline">
                {cur !== meta.def && <button type="button" className="sval-sm kbd-aux" onClick={() => { shortcuts[meta.id] = meta.def; saveShortcuts(); rerender(); }}>重置</button>}
                {cur && <button type="button" className="sval-sm kbd-aux" onClick={() => { shortcuts[meta.id] = ''; saveShortcuts(); rerender(); }}>清除</button>}
                <button type="button" className={`kbd-btn${isRec ? ' is-rec' : ''}${!cur && !isRec ? ' is-empty' : ''}`} onClick={() => { state.recordingActionId = isRec ? null : meta.id; rerender(); }}>
                  {isRec ? '按下组合键…' : (cur || '未分配')}
                </button>
              </div>
            </SettingRow>
          );
        })}
        <SettingRow label="回落到信息主面板底部" hint="非输入时连按两次 Enter，对话滚动到最新消息底部并聚焦输入框末尾" searchId="shortcut:doubleEnterBottom"><span className="kbd-btn is-static">双击 Enter</span></SettingRow>
        <SettingRow label="定位上方最近的用户消息" hint="连按两次方向键 ↑（输入框内外均可），定位并高亮上面最近一条自己发的消息；上方历史未加载时自动翻页" searchId="shortcut:doubleArrowUpUser"><span className="kbd-btn is-static">双击 ↑</span></SettingRow>
        <SettingRow label="定位下方最近的用户消息" hint="连按两次方向键 ↓（输入框内外均可），定位并高亮下面最近一条自己发的消息" searchId="shortcut:doubleArrowDownUser"><span className="kbd-btn is-static">双击 ↓</span></SettingRow>
      </SecBlock>

      <section className="set-sec" data-search-id="sec:快捷提示词模板">
        <div className="set-sec-head">
          <div className="set-sec-title-group">
            <h3 className="set-sec-title">快捷提示词模板</h3>
            <button type="button" className="sval-sm primary pm-add-btn" title="新增模板" aria-label="新增模板" onClick={() => { state.promptDraft = { idx: -1, hk: '', body: '' }; state.recordingPromptHk = false; rerender(); }}>＋</button>
          </div>
        </div>
        <div className="set-card">
          {state.promptDraft && state.promptDraft.idx < 0 && renderInlineEditor()}
          {!pmList.length && !state.promptDraft ? (
            <SettingRow label="暂无快捷提示词" hint="点击标题右侧「＋」新增模板，编辑内容自动实时保存" />
          ) : pmList.map((it, idx) => {
            if (state.promptDraft?.idx === idx) return renderInlineEditor();
            const bodyText = String(it?.body || '').replace(/\s+/g, ' ').trim();
            const open = () => { blurGuardRef.current = Date.now() + 500; persistDraft(); state.promptDraft = { idx, hk: String(it?.hk || ''), body: String(it?.body || '') }; state.recordingPromptHk = false; rerender(); };
            return (
              <SettingRow
                key={`pm-${idx}`} label={bodyText || '（空内容）'} searchId={`prompt:${idx}`}
                className="pm-list-row is-clickable" tabIndex={0} role="button"
                onClick={open}
              >
                <div className="row-inline">{it?.hk && <span className="badge">{it.hk}</span>}</div>
              </SettingRow>
            );
          })}
        </div>
      </section>
    </>
  );
}
