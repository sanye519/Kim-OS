import { useEffect, useRef, useState } from 'react';
import { MOTION_OUT_MS, usePresence } from '../shared/hosts.js';

const KIND_META = {
  xlsx: { badge: 'XLSX', label: 'Excel 表格' },
  docx: { badge: 'DOCX', label: 'Word 文档' },
  pptx: { badge: 'PPTX', label: 'PPT 演示' },
};
const OFFICE_EXT_RE = /\.(docx|xlsx|pptx)$/i;
const dirOf = (fp) => { const s = String(fp || ''); const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/')); return i > 0 ? s.slice(0, i) : ''; };
const toast = (msg, opts) => window.toast?.(msg, opts);
const isDark = () => document.documentElement.getAttribute('data-theme') === 'dark';
const postJson = (p, body = {}) => window.api(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

let loadedApiUrl = '';
let apiScriptPromise = null;
function loadOnlyOfficeApi(serverUrl) {
  const src = `${String(serverUrl || '').replace(/\/+$/, '')}/web-apps/apps/api/documents/api.js`;
  if (window.DocsAPI?.DocEditor && loadedApiUrl === src) return Promise.resolve();
  if (apiScriptPromise && loadedApiUrl === src) return apiScriptPromise;
  loadedApiUrl = src;
  apiScriptPromise = new Promise((resolve, reject) => {
    document.querySelectorAll('script[data-onlyoffice-api]').forEach((s) => s.remove());
    const script = document.createElement('script');
    script.src = src; script.async = true; script.dataset.onlyofficeApi = '1';
    const timer = setTimeout(() => reject(new Error('加载 OnlyOffice 编辑器脚本超时')), 15000);
    script.onload = () => { clearTimeout(timer); window.DocsAPI?.DocEditor ? resolve() : reject(new Error('OnlyOffice 脚本未正确初始化')); };
    script.onerror = () => { clearTimeout(timer); reject(new Error('无法加载 OnlyOffice 编辑器脚本，请检查服务地址')); };
    document.head.appendChild(script);
  }).catch((err) => { apiScriptPromise = null; throw err; });
  return apiScriptPromise;
}

function describeOp(op) {
  if (!op || typeof op !== 'object') return String(op);
  if (op.op === 'set_cell') return `单元格 ${op.ref || `${op.row},${op.col}`} ← ${op.formula || JSON.stringify(op.value)}`;
  if (op.op === 'set_range') return `区域 ${op.startRef || 'A1'} 写入 ${(op.values || []).length} 行数据`;
  if (op.op === 'append_rows') return `追加 ${(op.rows || []).length} 行`;
  if (op.op === 'add_sheet') return `新建工作表「${op.name}」`;
  if (op.op === 'set_style') return `设置 ${op.range} 样式`;
  if (op.op === 'auto_width') return '自动调整列宽';
  if (op.op === 'replace_text') return `替换「${op.search}」→「${op.replace}」`;
  if (op.op === 'append_paragraph') return `追加段落：${String(op.text || '').slice(0, 60)}`;
  if (op.op === 'append_table') return `追加 ${(op.rows || []).length} 行表格`;
  if (op.op === 'add_slide') return `新增幻灯片「${op.title || ''}」（${(op.bullets || []).length} 个要点）`;
  return JSON.stringify(op);
}

const ctrl = { openDoc: null, openSetup: null, openPicker: null, close: null, isOpen: false };

function PickerDialog({ mode, currentFile, closing = false, onClose, onPickFile }) {
  const [tab, setTab] = useState('recent');
  const [items, setItems] = useState([]);
  const [curPath, setCurPath] = useState(mode === 'save' ? dirOf(currentFile) : '');
  const [parentPath, setParentPath] = useState(null);
  const [inputVal, setInputVal] = useState('');
  const [err, setErr] = useState('');

  const loadRecent = async () => {
    setErr('');
    try { setItems((await window.api('/api/office/list')).items || []); }
    catch (e) { setErr(e?.message || '读取失败'); setItems([]); }
  };
  const loadBrowse = async (p = '') => {
    setErr('');
    try {
      const r = await window.api(`/api/fs/browse${p ? `?path=${encodeURIComponent(p)}` : ''}`);
      setCurPath(r.path || ''); setParentPath(r.parent);
      setItems((r.entries || []).filter((e) => e.dir || OFFICE_EXT_RE.test(e.name)));
    } catch (e) { setErr(e?.message || '无法读取目录'); setItems([]); }
  };
  const loadDirs = async (p = '') => {
    setErr('');
    try {
      const r = await window.api(`/api/fs/dirs${p ? `?path=${encodeURIComponent(p)}` : ''}`);
      setCurPath(r.path || ''); setParentPath(r.parent); setItems(r.dirs || []);
    } catch (e) { toast(e?.message || '读取目录失败'); }
  };

  useEffect(() => {
    if (mode === 'save') loadDirs(dirOf(currentFile) || '');
    else if (tab === 'recent') loadRecent();
    else loadBrowse('');
  }, [mode, tab]);

  return (
    <div className={`office-picker-backdrop${closing ? ' is-closing' : ''}`} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="office-picker-card" role="dialog" aria-modal="true">
        <div className="office-picker-head">
          <span>{mode === 'save' ? '保存位置' : '打开 Office 文档'}</span>
          <button type="button" className="office-ai-close" aria-label="关闭" onClick={onClose}>×</button>
        </div>

        {mode === 'open' && (
          <div className="office-picker-tabs">
            <button type="button" className={`office-picker-tab ${tab === 'recent' ? 'is-on' : ''}`} onClick={() => setTab('recent')}>最近文档</button>
            <button type="button" className={`office-picker-tab ${tab === 'browse' ? 'is-on' : ''}`} onClick={() => setTab('browse')}>浏览本机</button>
          </div>
        )}

        {(mode === 'save' || tab === 'browse') && (
          <div className="office-picker-path">
            <button type="button" className="office-pill-btn" disabled={!parentPath} onClick={() => parentPath && (mode === 'save' ? loadDirs(parentPath) : loadBrowse(parentPath))}>上一级</button>
            <span className="office-picker-path-text" title={curPath}>{curPath}</span>
          </div>
        )}

        <div className="office-picker-list">
          {err && <div className="office-empty">{err}</div>}
          {!err && !items.length && <div className="office-empty">{mode === 'save' ? '没有子文件夹' : '暂无文档'}</div>}
          {items.map((it, i) => (
            <button key={i} type="button" className="office-picker-item" onClick={() => {
              if (mode === 'save') loadDirs(it.path);
              else if (it.dir) loadBrowse(it.path);
              else { onClose(); onPickFile(it.filePath || it.path); }
            }}>
              <span className="ext-tag">{mode === 'save' || it.dir ? '文件夹' : String(it.ext || '').replace(/^\./, '')}</span>
              <span>{it.name}</span>
            </button>
          ))}
        </div>

        {mode === 'save' ? (
          <>
            <div className="office-picker-path">
              <input type="text" className="set-input" style={{ flex: 1 }} aria-label="新文件夹名称" value={inputVal} onChange={(e) => setInputVal(e.target.value)} />
              <button type="button" className="office-pill-btn" onClick={async () => {
                if (!inputVal.trim()) { toast('请输入文件夹名称'); return; }
                try { const r = await postJson('/api/office/mkdir', { parentDir: curPath, name: inputVal.trim() }); setInputVal(''); loadDirs(r.path); }
                catch (e) { toast(e?.message || '新建文件夹失败'); }
              }}>新建文件夹</button>
            </div>
            <div className="office-picker-foot">
              <button type="button" className={currentFile ? 'office-pill-btn' : 'office-pill-btn primary'} onClick={async () => {
                try {
                  await postJson('/api/office/config', { defaultSaveDir: curPath });
                  if (window.S?.serverSettings) window.S.serverSettings.office = { ...(window.S.serverSettings.office || {}), defaultSaveDir: curPath };
                  toast('已设为默认保存位置'); onClose();
                } catch (e) { toast(e?.message || '保存失败'); }
              }}>设为默认保存位置</button>
              {currentFile && (
                <button type="button" className="office-pill-btn primary" onClick={async () => {
                  try {
                    await postJson('/api/office/forcesave', { filePath: currentFile }).catch(() => {});
                    const r = await postJson('/api/office/save-as', { filePath: currentFile, dir: curPath });
                    onClose(); toast(`已另存到 ${r.dir}`); onPickFile(r.filePath);
                  } catch (e) { toast(e?.message || '另存失败'); }
                }}>将当前文档另存到这里</button>
              )}
            </div>
          </>
        ) : (
          <div className="office-picker-foot">
            <input type="text" className="set-input" style={{ flex: 1 }} aria-label="文档完整路径" value={inputVal} onChange={(e) => setInputVal(e.target.value)} onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const v = inputVal.trim().replace(/^"(.*)"$/, '$1');
                if (!OFFICE_EXT_RE.test(v)) { toast('请输入 .docx / .xlsx / .pptx 文件路径'); return; }
                onClose(); onPickFile(v);
              }
            }} />
            <button type="button" className="office-pill-btn" onClick={() => {
              const v = inputVal.trim().replace(/^"(.*)"$/, '$1');
              if (!OFFICE_EXT_RE.test(v)) { toast('请输入 .docx / .xlsx / .pptx 文件路径'); return; }
              onClose(); onPickFile(v);
            }}>按路径打开</button>
          </div>
        )}
      </div>
    </div>
  );
}

function OfficeApp() {
  const [open, setOpen] = useState(false);
  const [currentFile, setCurrentFile] = useState('');
  const [saveState, setSaveState] = useState({ text: '', state: '' });
  const [setup, setSetup] = useState({ visible: true, title: '正在连接 OnlyOffice 文档服务…', desc: '', error: false, pct: 0, running: false, stage: '', tooltip: '' });
  const [aiOpen, setAiOpen] = useState(false);
  const [aiText, setAiText] = useState('');
  const [aiPlan, setAiPlan] = useState(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [pickerMode, setPickerMode] = useState(null); // null | 'open' | 'save'

  const editorRef = useRef(null);
  const pollRef = useRef(0);
  const seqRef = useRef(0);

  const destroyEditor = () => {
    if (editorRef.current) { try { editorRef.current.destroyEditor(); } catch { /* ignore */ } editorRef.current = null; }
    const host = document.getElementById('officeEditorHost');
    if (host) host.innerHTML = '';
  };

  const applyInstallState = (st = {}) => {
    const active = Boolean(st.running || ['downloading', 'installing', 'configuring'].includes(st.stage));
    if (active) {
      const title = st.stage === 'installing' ? '正在安装 OnlyOffice 服务…' : (st.stage === 'configuring' ? '正在配置本地服务…' : `正在下载 OnlyOffice 安装包 (${st.percent || 0}%)…`);
      setSetup({ visible: true, title, desc: '', error: false, pct: Math.max(2, Number(st.percent || 0)), running: true, stage: st.stage, tooltip: '' });
      setSaveState({ text: '安装中…', state: '' });
      return true;
    }
    setSetup({
      visible: true,
      title: st.stage === 'error' ? '安装未完成' : '尚未连接 OnlyOffice 文档服务',
      desc: st.stage === 'error' ? (st.error || '请重试或手动安装 OnlyOffice Document Server') : '',
      error: st.stage === 'error', pct: 0, running: false, stage: st.stage || '', tooltip: '',
    });
    setSaveState({ text: '待连接服务', state: '' });
    return false;
  };

  const watchInstall = (fp) => {
    if (pollRef.current) clearInterval(pollRef.current);
    const tick = async () => {
      try {
        const st = (await window.api('/api/office/install/progress'))?.install || {};
        if (st.stage === 'done' && !st.running) { clearInterval(pollRef.current); pollRef.current = 0; if (fp) mountEditor(fp); }
        else if (!applyInstallState(st)) { clearInterval(pollRef.current); pollRef.current = 0; }
      } catch { /* retry */ }
    };
    tick();
    pollRef.current = setInterval(tick, 1000);
  };

  const mountEditor = async (fp) => {
    if (!fp) return;
    const seq = ++seqRef.current;
    setSetup({ visible: true, title: '正在连接 OnlyOffice 文档服务…', desc: '', error: false, pct: 0, running: false, stage: '', tooltip: '' });
    setSaveState({ text: '正在加载…', state: '' });
    destroyEditor();
    window.api('/api/office/install/progress').then((r) => {
      if (seq === seqRef.current && r?.install?.running) { destroyEditor(); applyInstallState(r.install); watchInstall(fp); }
    }).catch(() => {});
    try {
      const status = await window.api('/api/office/status');
      if (seq !== seqRef.current) return;
      if (!status?.probe?.ok) {
        const active = applyInstallState(status?.install || {});
        if (!active && status?.probe?.error) setSetup((s) => ({ ...s, tooltip: `${status.probe.serverUrl || ''}：${status.probe.error}` }));
        if (active) watchInstall(fp);
        return;
      }
      const session = await postJson('/api/office/session', { filePath: fp, theme: isDark() ? 'dark' : 'light' });
      if (seq !== seqRef.current) return;
      await loadOnlyOfficeApi(session.serverUrl);
      if (seq !== seqRef.current) return;
      destroyEditor();
      setSetup((s) => ({ ...s, visible: false }));
      editorRef.current = new window.DocsAPI.DocEditor('officeEditorHost', {
        ...session.config,
        events: {
          onDocumentReady: () => seq === seqRef.current && setSaveState({ text: '已自动保存', state: 'saved' }),
          onError: (ev) => setSaveState({ text: ev?.data?.errorDescription || ev?.data?.message || '编辑器发生错误', state: 'error' }),
          onRequestSaveAs: () => setPickerMode('save'),
        },
      });
      setSaveState({ text: '编辑中 · 自动保存', state: '' });
    } catch (e) {
      if (seq !== seqRef.current) return;
      setSetup({ visible: true, title: '编辑器加载失败', desc: e?.message || '请稍后重试', error: true, pct: 0, running: false, stage: 'error', tooltip: '' });
      setSaveState({ text: '加载失败', state: 'error' });
    }
  };

  const saveDoc = async (manual = false) => {
    if (!currentFile) return;
    if (manual) setSaveState({ text: '正在保存…', state: '' });
    try { await postJson('/api/office/forcesave', { filePath: currentFile }); setSaveState({ text: '已保存', state: 'saved' }); }
    catch (e) { if (manual) setSaveState({ text: e?.message || '保存失败', state: 'error' }); }
  };

  const closeCleanupTimerRef = useRef(0);
  const modalPres = usePresence(open, MOTION_OUT_MS.modal);
  const pickerPres = usePresence(pickerMode, MOTION_OUT_MS.modal);

  const clearCloseCleanup = () => {
    if (closeCleanupTimerRef.current) {
      clearTimeout(closeCleanupTimerRef.current);
      closeCleanupTimerRef.current = 0;
    }
  };

  const closeDoc = (opts = {}) => {
    window.AgyOverlayHistory?.remove?.('officeSuiteModal', { fromPopState: Boolean(opts?.fromPopState) });
    const closeSeq = ++seqRef.current;
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = 0; }
    if (currentFile && !setup.visible) postJson('/api/office/forcesave', { filePath: currentFile }).catch(() => {});
    setOpen(false);
    ctrl.isOpen = false;
    clearCloseCleanup();
    closeCleanupTimerRef.current = setTimeout(() => {
      closeCleanupTimerRef.current = 0;
      if (seqRef.current !== closeSeq) return;
      destroyEditor();
      setAiOpen(false);
      setCurrentFile('');
      setSaveState({ text: '', state: '' });
    }, MOTION_OUT_MS.modal);
  };

  useEffect(() => {
    ctrl.openDoc = (fp) => { if (!fp) return; clearCloseCleanup(); ctrl.isOpen = true; setCurrentFile(String(fp)); setOpen(true); mountEditor(String(fp)); };
    ctrl.openSetup = async () => {
      clearCloseCleanup();
      ctrl.isOpen = true; setCurrentFile(''); destroyEditor(); setOpen(true);
      try { const active = applyInstallState((await window.api('/api/office/install/progress'))?.install || {}); if (active) watchInstall(''); }
      catch { applyInstallState({}); }
    };
    ctrl.openPicker = () => setPickerMode('open');
    ctrl.close = closeDoc;
  });

  useEffect(() => {
    if (!open) return;
    window.AgyOverlayHistory?.push?.('officeSuiteModal', (opts) => {
      if (pickerMode) { setPickerMode(null); window.AgyOverlayHistory?.push?.('officeSuiteModal', (o2) => closeDoc(o2)); return; }
      closeDoc(opts);
    });
    const onKey = (e) => { if (e.key === 'Escape' && !pickerMode) { e.stopPropagation(); closeDoc(); } };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [open, pickerMode, currentFile, setup.visible]);

  const ext = (currentFile.split('.').pop() || '').toLowerCase();
  const kind = KIND_META[ext] ? ext : 'docx';

  return (
    <>
      {modalPres.visible && (
        <div id="officeSuiteModal" className={`office-backdrop${modalPres.closing ? ' is-closing' : ''}`} onMouseDown={(e) => { if (e.target === e.currentTarget) closeDoc(); }}>
          <div className="office-shell" role="dialog" aria-modal="true" aria-label="Office 文档编辑">
            <header className="office-head">
              <span className="office-kind-badge" data-kind={currentFile ? kind : 'docx'}>{currentFile ? KIND_META[kind].badge : 'OFFICE'}</span>
              <div className="office-title-wrap">
                <span className="office-title" title={currentFile}>{currentFile ? currentFile.split(/[\\/]/).pop() : 'OnlyOffice 文档服务'}</span>
                {currentFile && <button type="button" className="office-dir-pill" title="更改默认保存位置或另存当前文档" onClick={() => setPickerMode('save')}>保存位置：{dirOf(currentFile)}</button>}
              </div>
              <span className="office-save-state" data-state={saveState.state} role="status">{saveState.text}</span>
              <span className="grow" />
              <div className="office-head-acts">
                <button type="button" className={`office-pill-btn ${aiOpen ? 'is-active' : ''}`} onClick={() => setAiOpen((v) => !v)}>AI 批量修改</button>
                <button type="button" className="office-pill-btn" onClick={async () => { if (!currentFile) return; await saveDoc(false).catch(() => {}); window.api('/api/fs/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: currentFile }) }).catch((e) => toast(e?.message || '打开失败')); }}>系统打开</button>
                <button type="button" className="office-pill-btn primary" onClick={() => saveDoc(true)}>保存</button>
                <button type="button" className="office-pill-btn" onClick={closeDoc}>关闭</button>
              </div>
            </header>
            <div className="office-main">
              <div className="office-editor-stage">
                <div id="officeEditorHost" />
                {setup.visible && (
                  <div className="office-setup-card">
                    <div className="office-setup-title" title={setup.tooltip}>{setup.title}</div>
                    {setup.desc && <div className="office-setup-desc" data-state={setup.error ? 'error' : undefined}>{setup.desc}</div>}
                    {setup.running && <div className="office-progress-track"><div className="office-progress-bar" style={{ width: `${setup.pct}%` }} /></div>}
                    <div className="office-setup-acts">
                      <button type="button" className="office-pill-btn primary" disabled={setup.running} onClick={async () => { try { await postJson('/api/office/install/local'); watchInstall(currentFile); } catch (e) { toast(e?.message || '启动安装失败', { tone: 'err' }); } }}>一键安装本地 OnlyOffice 服务</button>
                      {!setup.running && <button type="button" className="office-pill-btn" onClick={() => mountEditor(currentFile)}>重新检测</button>}
                    </div>
                  </div>
                )}
              </div>
              {aiOpen && (
                <aside className="office-ai-panel">
                  <div className="office-ai-head"><span>AI 批量修改</span><button type="button" className="office-ai-close" aria-label="收起 AI 面板" onClick={() => setAiOpen(false)}>×</button></div>
                  <label className="office-ai-label">告诉 AI 要改什么（例如：把 B 列求和并在底部加一行合计）</label>
                  <textarea className="office-ai-input" rows={4} value={aiText} onChange={(e) => setAiText(e.target.value)} />
                  <button type="button" className="office-pill-btn primary" disabled={aiBusy} onClick={async () => {
                    if (!aiText.trim()) { toast('请先输入修改要求'); return; }
                    setAiBusy(true); setAiPlan(null);
                    try { await saveDoc(false).catch(() => {}); setAiPlan(await postJson('/api/office/ai-plan', { filePath: currentFile, instruction: aiText.trim() })); }
                    catch (e) { toast(e?.message || '生成方案失败', { tone: 'err' }); }
                    finally { setAiBusy(false); }
                  }}>{aiBusy ? '正在生成方案…' : '生成修改方案'}</button>
                  {aiPlan && (
                    <div className="office-ai-preview">
                      <div className="office-ai-summary">{aiPlan.summary || `共 ${aiPlan.operations.length} 项修改`}</div>
                      <ul className="office-ai-ops">{aiPlan.operations.slice(0, 30).map((op, i) => <li key={i}>{describeOp(op)}</li>)}</ul>
                      <button type="button" className="office-pill-btn primary" disabled={aiBusy} onClick={async () => {
                        setAiBusy(true);
                        try {
                          await postJson('/api/office/batch-apply', { filePath: currentFile, operations: aiPlan.operations });
                          toast(`已应用 ${aiPlan.operations.length} 项修改`); setAiPlan(null); setAiText(''); mountEditor(currentFile);
                        } catch (e) { toast(e?.message || '应用修改失败', { tone: 'err' }); }
                        finally { setAiBusy(false); }
                      }}>应用到文档</button>
                    </div>
                  )}
                </aside>
              )}
            </div>
          </div>
        </div>
      )}
      {pickerPres.visible && <PickerDialog mode={pickerPres.value} currentFile={currentFile} closing={pickerPres.closing} onClose={() => setPickerMode(null)} onPickFile={(fp) => ctrl.openDoc?.(fp)} />}
    </>
  );
}

let mounted = false;
function ensureMounted() {
  if (mounted) return;
  mounted = true;
  window.__AGY_REACT__.mountIsland('agy-office-island', <OfficeApp />);
}

function renderSettingsSection({ box, secBlock, row, makeBtn }) {
  const statusRight = document.createElement('div');
  statusRight.className = 'row-inline';
  const statusBadge = document.createElement('span');
  statusBadge.className = 'badge';
  statusBadge.textContent = '检测中…';
  const installBtn = makeBtn('一键安装', 'sval-sm primary', async () => {
    installBtn.disabled = true;
    try { await postJson('/api/office/install/local'); toast('已启动后台下载与安装'); refreshStatus(); ensureMounted(); setTimeout(() => ctrl.openSetup?.(), 0); }
    catch (e) { toast(e?.message || '启动失败'); }
    finally { installBtn.disabled = false; }
  });
  statusRight.append(statusBadge, installBtn);
  box.appendChild(secBlock('Office 文档', [row('OnlyOffice 服务', null, statusRight, 'row:office:status')], 'sec:Office文档'));
  let timer = 0;
  const refreshStatus = async () => {
    try {
      const r = await window.api('/api/office/status');
      if (!statusBadge.isConnected) { if (timer) clearTimeout(timer); return; }
      const ok = Boolean(r?.probe?.ok);
      statusBadge.className = ok ? 'badge ok' : 'badge warn';
      statusBadge.textContent = ok ? `已连接${r.probe.version ? ` v${r.probe.version}` : ''}` : '未连接';
      const inst = r?.install || {};
      installBtn.hidden = ok && !inst.running;
      if (inst.running) { installBtn.disabled = true; installBtn.textContent = inst.stage === 'downloading' ? `下载中 ${inst.percent || 0}%` : '安装中…'; timer = setTimeout(refreshStatus, 1500); }
      else { installBtn.disabled = false; installBtn.textContent = '一键安装'; }
    } catch { if (statusBadge.isConnected) { statusBadge.className = 'badge err'; statusBadge.textContent = '检测失败'; } }
  };
  refreshStatus();
}

window.AgyOffice = Object.freeze({
  async createAndOpen(kind = 'xlsx', opts = {}) {
    try {
      const r = await postJson('/api/office/create', { kind, ...(opts.name ? { name: opts.name } : {}), ...(opts.dir ? { dir: opts.dir } : {}) });
      ensureMounted(); setTimeout(() => ctrl.openDoc?.(r.filePath), 0);
      return r;
    } catch (e) { toast(e?.message || '新建文档失败', { tone: 'err' }); throw e; }
  },
  openDocument(fp) { ensureMounted(); setTimeout(() => ctrl.openDoc?.(fp), 0); },
  openSetupModal() { ensureMounted(); setTimeout(() => ctrl.openSetup?.(), 0); },
  openPicker() { ensureMounted(); setTimeout(() => ctrl.openPicker?.(), 0); },
  close: () => ctrl.close?.(),
  isOpen: () => ctrl.isOpen,
  renderSettingsSection,
});
