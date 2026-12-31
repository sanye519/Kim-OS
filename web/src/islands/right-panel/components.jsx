import { useEffect, useMemo, useRef, useState } from 'react';
import { MOTION_OUT_MS, usePresence } from '../../shared/hosts.js';
import { KimiIcon } from '../../shared/icons.jsx';

const TAB_ICONS = { files: 'folder-closed', doc: 'file', ideas: 'ideas', btw: 'chat-bubble', browser: 'globe' };
const SAVE_BTN_STYLE = { cursor: 'pointer', textDecoration: 'underline', marginLeft: 6, background: 'none', border: 0, color: 'inherit', font: 'inherit', padding: 0 };
const DOC_EXT_RE = /\.(xlsx|xlsm|csv|tsv|docx|pdf|zip)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|ogv|mkv|avi|wmv)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)$/i;

export { KimiIcon };

export function RpTabBar({ tabs, activeId, onSelect, onClose }) {
  return (tabs || []).map((t) => {
    const isAgent = t.kind === 'agent' && t.agentId;
    const showDot = (t.kind === 'browser' && (S.browserOps || []).some((op) => op.status === 'running' || op.status === 'in_progress'))
      || (t.kind === 'btw' && window.AgyBtw?.isRunning?.());
    return (
      <div
        key={t.id}
        className={'rp-tab-pill' + (t.id === activeId ? ' on' : '')}
        data-rp={t.kind}
        draggable={Boolean(isAgent)}
        onDragStart={isAgent ? (e) => {
          const sub = S.subagents.get(t.agentId);
          if (!e.dataTransfer) return;
          const payload = { id: t.agentId, label: sub?.description || t.title || '子代理', model: formatSubModelLabel(sub?.model) };
          e.dataTransfer.effectAllowed = 'copy';
          e.dataTransfer.setData('application/x-agy-subagent', JSON.stringify(payload));
          e.dataTransfer.setData('text/plain', `@子代理「${payload.label}」`);
        } : undefined}
        onClick={() => onSelect(t)}
      >
        <span className="rp-tab-ico" dangerouslySetInnerHTML={t.kind === 'agent' ? { __html: SUB_BOT_SVG } : undefined}>
          {t.kind !== 'agent' && TAB_ICONS[t.kind] ? <KimiIcon name={TAB_ICONS[t.kind]} /> : null}
        </span>
        <span className="rp-tab-lbl" title={t.title}>{t.title}</span>
        {showDot ? <span className="rp-tab-dot" /> : null}
        <button type="button" className="rp-tab-x" title="关闭标签页" onClick={(e) => { e.stopPropagation(); onClose(t.id); }}>×</button>
      </div>
    );
  });
}

function LauncherItem({ id, className = '', icon, label, onClick, onContextMenu, btnRef }) {
  return (
    <button ref={btnRef} type="button" id={id} className={'rp-launcher-item' + (className ? ' ' + className : '')} onClick={onClick} onContextMenu={onContextMenu}>
      <span className="rp-launcher-ico"><KimiIcon name={icon} /></span>
      <span>{label}</span>
    </button>
  );
}

export function RightLauncher({ onOpenPanel, onOpenBtw }) {
  const modOn = (id) => (window.AgyModules?.isEnabled ? window.AgyModules.isEnabled(id) : true);

  useEffect(() => {
    syncFlowToggleBtn?.(); syncGeminiToggleBtn?.();
  }, []);

  return (
    <div className="rp-launcher">
      <div className="rp-launcher-box">
        <LauncherItem icon="chat-bubble" label="旁路" onClick={onOpenBtw} />
        {modOn('ideas') && <LauncherItem icon="ideas" label="收藏夹" onClick={() => onOpenPanel('ideas')} />}
        {modOn('flow-browser') && (
          <>
            <LauncherItem id="rpGeminiLauncherBtn" className="rp-gemini-launcher-btn" icon="vendor-google" label="Gemini 网页版" onClick={() => openGeminiModal()} onContextMenu={(e) => { e.preventDefault(); openGeminiButtonContextMenu?.(e.currentTarget); }} />
            <LauncherItem id="rpFlowLauncherBtn" className="rp-flow-launcher-btn" icon="google-flow" label="Google Flow" onClick={() => toggleFlowModal?.()} onContextMenu={(e) => { e.preventDefault(); openFlowButtonContextMenu?.(e.currentTarget); }} />
          </>
        )}
        <LauncherItem icon="folder-closed" label="文件" onClick={() => onOpenPanel('files')} />
      </div>
    </div>
  );
}

export function RightFilesTab({ tab, inCenterModal, activeCwd, onSaveState, onSyncCenterHeader, onDockCenter }) {
  const [, setTick] = useState(0);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState('');
  const mdPreviewRef = useRef(null), codePreRef = useRef(null), editorRef = useRef(null), aliveRef = useRef(true);
  const bump = () => { if (aliveRef.current) setTick((n) => n + 1); };
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      // 关闭面板或切换标签时立刻冲刷 600ms 防抖内的未保存编辑，避免丢稿
      if (tab._rpPendingSave && !tab._rpConflictSave) {
        try { tab._flushSave?.(); } catch { /* ignore */ }
      }
    };
  }, []);

  const cwd = tab.fileCwd || activeCwd;
  const targetCwd = tab.fileCwd || cwd;
  const treeHidden = inCenterModal ? Boolean(tab.centerTreeHidden) : Boolean(UI.rpFileTreeHidden);
  const curSide = UI.rpFileTreeSide || 'right';

  const flushRpFileSave = (opts = {}) => {
    if (!tab._rpPendingSave || (tab._rpConflictSave && !opts.force)) return Promise.resolve();
    const pending = tab._rpPendingSave;
    tab._rpPendingSave = null;
    if (tab._rpSaveTimer) { clearTimeout(tab._rpSaveTimer); tab._rpSaveTimer = null; }
    const mtimeOpt = opts.force ? { force: true } : (Number.isFinite(Number(tab._rpExpectedMtimeMs)) ? { expectedMtimeMs: Number(tab._rpExpectedMtimeMs) } : {});
    return api('/api/fs/write', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...pending, ...mtimeOpt }) })
      .then((res) => {
        if (tab.fileData && tab.selectedFile === pending.file) {
          tab.fileData.content = pending.content;
          if (res?.size != null) tab.fileData.size = Number(res.size);
          if (res?.mtimeMs != null) { tab.fileData.mtimeMs = Number(res.mtimeMs); tab._rpExpectedMtimeMs = Number(res.mtimeMs); }
        }
        tab._rpConflictSave = null;
        if (tab._rpConflictByFile instanceof Map) tab._rpConflictByFile.delete(`${pending.cwd || cwd}::${pending.file}`);
        tab._rpSaveStatus = 'saved'; tab._rpSaveLabel = '已自动保存';
        bump();
      })
      .catch((err) => {
        if (err?.status === 409 || err?.data?.conflict) {
          tab._rpConflictSave = pending;
          if (!(tab._rpConflictByFile instanceof Map)) tab._rpConflictByFile = new Map();
          tab._rpConflictByFile.set(`${pending.cwd || cwd}::${pending.file}`, pending);
          tab._rpSaveStatus = 'conflict'; tab._rpSaveLabel = '文件已在外部更新';
          bump(); return;
        }
        tab._rpSaveStatus = 'error'; tab._rpSaveLabel = '保存失败';
        bump(); toast('保存失败：' + (err?.message || '请重试'));
      });
  };
  tab._flushSave = flushRpFileSave;

  const refreshTree = async () => {
    if (!Array.isArray(tab.nodes) || !tab.nodes.length) setTreeLoading(true);
    setTreeError('');
    try {
      const r = await api('/api/fs/tree?cwd=' + encodeURIComponent(cwd));
      tab.nodes = r.nodes || [];
      S._prewarmedFsTree = { cwd, nodes: tab.nodes, ts: Date.now() };
      if (aliveRef.current) { setTreeLoading(false); bump(); }
    } catch (e) {
      if (aliveRef.current) { setTreeLoading(false); setTreeError(e.message || '加载失败'); }
    }
  };

  const loadFileContent = async (rel) => {
    await flushRpFileSave();
    const relStr = String(rel || '');
    if ((DOC_EXT_RE.test(relStr) || VIDEO_EXT_RE.test(relStr) || AUDIO_EXT_RE.test(relStr)) && typeof openDocPreviewModal === 'function') {
      const sep = cwd.includes('\\') ? '\\' : '/';
      const fullPath = cwd.replace(/[\\/]+$/, '') + sep + relStr.replace(/\//g, sep);
      const baseName = relStr.split(/[\\/]/).pop() || relStr;
      if (VIDEO_EXT_RE.test(relStr) || AUDIO_EXT_RE.test(relStr)) {
        openDocPreviewModal({
          name: baseName,
          localPath: fullPath,
          savedPath: fullPath,
          previewData: {
            ok: true,
            kind: VIDEO_EXT_RE.test(relStr) ? 'video' : 'audio',
            url: '/api/fs/local-file?path=' + encodeURIComponent(fullPath),
            name: baseName,
          },
        });
        return;
      }
      openDocPreviewModal({ name: baseName, localPath: fullPath, savedPath: fullPath, previewUrl: '/api/fs/local-preview?path=' + encodeURIComponent(fullPath) });
      return;
    }
    // 若当前文件仍有未处理的 409 冲突稿，按路径暂存不静默丢弃，切回该文件时自动恢复冲突状态
    if (tab._rpConflictSave && tab.selectedFile) {
      if (!(tab._rpConflictByFile instanceof Map)) tab._rpConflictByFile = new Map();
      tab._rpConflictByFile.set(`${tab.fileCwd || cwd}::${tab.selectedFile}`, tab._rpConflictSave);
    }
    const savedConflict = tab._rpConflictByFile instanceof Map ? (tab._rpConflictByFile.get(`${cwd}::${rel}`) || null) : null;
    Object.assign(tab, {
      _autoOpenedForFile: false,
      selectedFile: rel,
      fileCwd: cwd,
      fileLoading: true,
      fileError: null,
      _rpSaveStatus: savedConflict ? 'conflict' : '',
      _rpSaveLabel: savedConflict ? '文件已在外部更新' : '',
      _rpConflictSave: savedConflict,
      _rpExpectedMtimeMs: null,
    });
    if (inCenterModal) onSyncCenterHeader?.();
    else onSaveState?.();
    bump();
    try {
      const r = await api('/api/fs/read?file=' + encodeURIComponent(rel) + '&cwd=' + encodeURIComponent(cwd));
      tab.fileData = r;
      if (r?.mtimeMs != null && Number.isFinite(Number(r.mtimeMs))) tab._rpExpectedMtimeMs = Number(r.mtimeMs);
    } catch (e) {
      tab.fileError = e.message;
    } finally {
      tab.fileLoading = false; bump();
    }
  };

  useEffect(() => {
    if (!tab.nodes || tab.lastCwd !== cwd) {
      tab.lastCwd = cwd;
      const pre = S._prewarmedFsTree;
      if (pre && pre.cwd === cwd && Array.isArray(pre.nodes) && (Date.now() - pre.ts) < 60000) { tab.nodes = pre.nodes; bump(); }
      else refreshTree();
    }
    if (tab.selectedFile && !tab.fileData && !tab.fileLoading && !tab.fileError) loadFileContent(tab.selectedFile);
  }, [tab, cwd]);

  const isMd = Boolean(tab.selectedFile) && (/\.(md|markdown)$/i.test(tab.selectedFile) || Boolean(tab.fileData?.isMarkdown));
  const canEditMd = isMd && !tab.fileLoading && !tab.fileError && tab.fileData && !tab.fileData.isImage && !tab.fileData.truncated;
  if (!tab.mdMode) tab.mdMode = 'preview';
  const curMdMode = canEditMd ? (tab.mdMode === 'edit' ? 'edit' : 'preview') : 'preview';
  const mdHtml = useMemo(() => {
    if (!isMd || curMdMode !== 'preview' || tab.fileLoading || tab.fileError || tab.fileData?.isImage) return '';
    const txt = String(tab.fileData?.content ?? '');
    return txt ? md(txt) : '<div class="rp-tree-empty">（空 Markdown 文档）</div>';
  }, [isMd, curMdMode, tab.fileLoading, tab.fileError, tab.fileData?.isImage, tab.fileData?.content]);

  const scrollKey = `rp:${String((isMd ? targetCwd : cwd) || '').toLowerCase()}|${String(tab.selectedFile || '')}${isMd ? ':' + curMdMode : ''}`;
  useEffect(() => {
    if (!tab.selectedFile || tab.fileLoading || tab.fileError || tab.fileData?.isImage) return;
    if (!tab.fileScrollMap) tab.fileScrollMap = new Map();
    const target = isMd ? (curMdMode === 'edit' ? editorRef.current : mdPreviewRef.current) : codePreRef.current;
    if (!target) return;
    const savedPos = tab.fileScrollMap.get(scrollKey);
    if (savedPos) requestAnimationFrame(() => { target.scrollTop = savedPos.top || 0; target.scrollLeft = savedPos.left || 0; });
    if (isMd && curMdMode === 'edit') requestAnimationFrame(() => window.focusIfDesktop?.(target));
    const txt = String(tab.fileData?.content ?? '');
    if ((!isMd || curMdMode === 'preview') && txt) window.__agyBindPreviewSelectionBar?.(target, () => ({ relPath: tab.selectedFile || '', isModal: inCenterModal }));
  }, [tab.selectedFile, tab.fileLoading, tab.fileError, tab.fileData?.content, isMd, curMdMode, scrollKey, inCenterModal]);

  const onTrackedScroll = (e) => {
    if (!tab.fileScrollMap) tab.fileScrollMap = new Map();
    tab.fileScrollMap.set(scrollKey, { top: e.currentTarget.scrollTop, left: e.currentTarget.scrollLeft });
  };

  const handleEditorChange = (val) => {
    if (tab.fileData) tab.fileData.content = val;
    tab._rpPendingSave = { cwd: targetCwd, file: tab.selectedFile, content: val };
    if (tab._rpConflictSave) { tab._rpConflictSave = tab._rpPendingSave; bump(); return; }
    tab._rpSaveStatus = 'dirty'; tab._rpSaveLabel = '有修改待保存'; bump();
    clearTimeout(tab._rpSaveTimer);
    tab._rpSaveTimer = setTimeout(() => { tab._rpSaveTimer = null; tab._rpSaveStatus = 'saving'; tab._rpSaveLabel = '正在保存…'; bump(); flushRpFileSave(); }, 600);
  };

  const handleEditorKeyDown = (ev) => {
    if (ev.key === 'Tab') {
      ev.preventDefault();
      const t = ev.currentTarget, st = t.selectionStart ?? 0, ed = t.selectionEnd ?? st;
      const next = t.value.slice(0, st) + '  ' + t.value.slice(ed);
      handleEditorChange(next);
      requestAnimationFrame(() => { if (editorRef.current) editorRef.current.selectionStart = editorRef.current.selectionEnd = st + 2; });
    } else if ((ev.ctrlKey || ev.metaKey) && String(ev.key || '').toLowerCase() === 's') { ev.preventDefault(); flushRpFileSave(); }
  };

  const nodes = tab.nodes || [];
  const q = (tab.filter || '').trim().toLowerCase();
  const searchSeqRef = useRef(0);
  useEffect(() => {
    if (!q) {
      if (tab.searchQuery || tab.searchNodes) {
        tab.searchQuery = '';
        tab.searchNodes = null;
        bump();
      }
      return;
    }
    const seq = ++searchSeqRef.current;
    const timer = setTimeout(async () => {
      try {
        const r = await api('/api/fs/tree?cwd=' + encodeURIComponent(cwd) + '&q=' + encodeURIComponent(q));
        if (!aliveRef.current || seq !== searchSeqRef.current) return;
        tab.searchQuery = q;
        tab.searchNodes = Array.isArray(r?.nodes) ? r.nodes : [];
        bump();
      } catch { /* 搜索失败时退回本地已加载列表 */ }
    }, 180);
    return () => clearTimeout(timer);
  }, [cwd, q]);

  const visibleNodes = useMemo(() => {
    if (q) {
      if (tab.searchQuery === q && Array.isArray(tab.searchNodes)) return tab.searchNodes.slice(0, 500);
      return nodes.filter((n) => n.name.toLowerCase().includes(q) || n.rel.toLowerCase().includes(q)).slice(0, 500);
    }
    if (!nodes.length) return [];
    return nodes.filter((n) => {
      const slash = n.rel.lastIndexOf('/');
      if (slash < 0) return true;
      let acc = '';
      for (const p of n.rel.slice(0, slash).split('/')) { acc = acc ? `${acc}/${p}` : p; if (!tab.expandedDirs.has(acc)) return false; }
      return true;
    });
  }, [nodes, q, tab.searchQuery, tab.searchNodes, tab.expandedDirs, tab.expandedDirs.size]);

  const curSess = lastSessions.find((x) => x.id === S.sid);
  const wsTitle = getWorkspaceDisplayName(curSess?.worktree?.originCwd || cwd) || '工作区';
  const showSideDock = Boolean(inCenterModal && !isMobile());
  const showMdActions = Boolean(isMd && !tab.fileLoading && !tab.fileError && tab.fileData);

  const gearPres = usePresence(Boolean(tab.gearOpen), MOTION_OUT_MS.pop);

  return (
    <div className={'rp-files-shell' + (inCenterModal ? ' is-center-modal' : '')}>
      {!inCenterModal && (
        <div className="rp-files-hd">
          <span className="rp-files-ws">{wsTitle}</span>
          <div className="rp-files-acts rp-files-capsule">
            <button type="button" className={'rp-ico-btn' + (!treeHidden ? ' on' : '')} title={treeHidden ? '显示文件树' : '隐藏文件树'} onClick={() => { UI.rpFileTreeHidden = !treeHidden; saveUI(); bump(); }}>
              <KimiIcon name="tree-toggle" />
            </button>
            <div className="rp-gear-wrap">
              <button type="button" className={'rp-ico-btn' + (tab.gearOpen ? ' on' : '')} title="文件树设置" onClick={(e) => { e.stopPropagation(); tab.gearOpen = !tab.gearOpen; bump(); }}>
                <KimiIcon name="settings" />
              </button>
              {gearPres.visible && (
                <div className={'rp-gear-pop' + (gearPres.closing ? ' is-closing' : '')}>
                  <div className="rp-gear-cap">文件树位置</div>
                  {[['left', '左侧'], ['right', '右侧']].map(([val, txt]) => (
                    <button key={val} type="button" className={'rp-gear-opt' + (curSide === val ? ' on' : '')} onClick={(e) => { e.stopPropagation(); UI.rpFileTreeSide = val; saveUI(); tab.gearOpen = false; bump(); }}>
                      <span className="rp-gear-chk">{curSide === val ? '✓' : ''}</span><span>{txt}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <div className={'rp-files-split' + (curSide === 'left' ? ' tree-left' : '')}>
        <div className="rp-file-preview">
          {!tab.selectedFile ? (
            <div className="rp-file-empty">
              <div className="rp-file-empty-ico"><KimiIcon name="tree-toggle" /></div>
              <div className="rp-file-empty-title">选择要预览的文件</div>
            </div>
          ) : (
            <>
              <div className="rp-file-bar">
                <span className="rp-file-rel">{tab.selectedFile}</span>
                {(showMdActions || showSideDock) && (
                  <div className="rp-file-bar-actions">
                    {showMdActions && canEditMd && (
                      <span className="rp-file-save-state" data-state={tab._rpSaveStatus || ''}>
                        {tab._rpSaveStatus === 'conflict' && tab._rpConflictSave ? (
                          <>
                            {'文件已在外部更新 '}
                            <button type="button" style={SAVE_BTN_STYLE} onClick={(ev) => { ev.stopPropagation(); Object.assign(tab, { _rpConflictSave: null, _rpPendingSave: null, _rpSaveStatus: '', _rpSaveLabel: '' }); loadFileContent(tab.selectedFile); }}>重新加载</button>
                            <button type="button" style={SAVE_BTN_STYLE} onClick={(ev) => { ev.stopPropagation(); const saved = tab._rpConflictSave; tab._rpConflictSave = null; tab._rpPendingSave = saved; flushRpFileSave({ force: true }); }}>覆盖保存</button>
                          </>
                        ) : (tab._rpSaveLabel || (curMdMode === 'edit' ? '修改后自动保存' : ''))}
                      </span>
                    )}
                    <div className="rp-file-mode-group">
                      {showMdActions && canEditMd && [{ id: 'preview', label: '预览' }, { id: 'edit', label: '编辑' }].map((m) => (
                        <button key={m.id} type="button" className={'rp-file-mode-btn' + (curMdMode === m.id ? ' on' : '')} onClick={() => { if (curMdMode === m.id) return; if (curMdMode === 'edit') flushRpFileSave(); tab.mdMode = m.id; bump(); }}>{m.label}</button>
                      ))}
                      {showSideDock && <button type="button" className="rp-file-mode-btn" title="固定到右侧边栏" onClick={(e) => { e.stopPropagation(); flushRpFileSave(); onDockCenter?.(); }}>侧边</button>}
                    </div>
                  </div>
                )}
              </div>
              {tab.fileLoading ? <div className="uload">读取中…</div>
                : tab.fileError ? <div className="uerr">{tab.fileError}</div>
                  : tab.fileData?.isImage && tab.fileData.dataUrl ? <div className="rp-file-img-wrap"><img className="rp-file-img" src={tab.fileData.dataUrl} alt={tab.selectedFile} /></div>
                    : isMd ? (curMdMode === 'edit'
                      ? <textarea ref={editorRef} className="rp-file-editor" value={tab.fileData?.content ?? ''} spellCheck={false} aria-label="Markdown 文件编辑器" onChange={(e) => handleEditorChange(e.target.value)} onKeyDown={handleEditorKeyDown} onScroll={onTrackedScroll} />
                      : <div ref={mdPreviewRef} className="rp-file-md md" onScroll={onTrackedScroll} dangerouslySetInnerHTML={{ __html: mdHtml }} />)
                      : <pre ref={codePreRef} className="rp-file-code" onScroll={onTrackedScroll}>{tab.fileData?.content ?? ''}</pre>}
            </>
          )}
        </div>

        <div className="rp-file-tree" hidden={treeHidden}>
          <div className="rp-tree-search-row">
            <input className="rp-tree-search" placeholder="搜索文件" value={tab.filter || ''} onChange={(e) => { tab.filter = e.target.value; bump(); }} />
            <button type="button" className="rp-ico-btn" title="刷新文件树" onClick={refreshTree}><KimiIcon name="refresh" /></button>
          </div>
          <div className="rp-tree-list">
            {treeLoading && !nodes.length ? <div className="rp-tree-empty">加载中…</div>
              : treeError ? <div className="uerr">{treeError}</div>
                : !visibleNodes.length ? <div className="rp-tree-empty">(空)</div>
                  : visibleNodes.map((n) => {
                    const isOpen = n.dir && tab.expandedDirs.has(n.rel);
                    const onClick = () => {
                      if (n.dir) {
                        if (q) { tab.filter = ''; tab.expandedDirs.add(n.rel); }
                        else { if (isOpen) tab.expandedDirs.delete(n.rel); else tab.expandedDirs.add(n.rel); onSaveState?.(); }
                        bump();
                      } else loadFileContent(n.rel);
                    };
                    return (
                      <button key={n.rel} type="button" className={'rp-tree-item' + (!n.dir && tab.selectedFile === n.rel ? ' on' : '')} style={q ? undefined : { paddingLeft: 8 + n.depth * 14 }} onClick={onClick}>
                        {!q && (n.dir ? <span className={'rp-tree-car' + (isOpen ? ' open' : '')}><KimiIcon name="chevron-right" /></span> : <span className="rp-tree-car-spacer" />)}
                        <span className="rp-tree-ico"><KimiIcon name={n.dir ? (q ? 'folder-closed' : (isOpen ? 'folder' : 'folder-closed')) : 'file'} /></span>
                        <span className="rp-tree-name">{q ? n.rel : n.name}</span>
                      </button>
                    );
                  })}
          </div>
        </div>
      </div>
    </div>
  );
}
