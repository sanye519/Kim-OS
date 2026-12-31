import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  attachmentContentApi,
  buildArchiveTree,
  captureScrollSnapshot,
  colIndexToLetters,
  computeDocPreviewRelPath,
  handlePlainTextPaste,
  loadDocScrollMemory,
  nodeMatchesQuery,
  resolveDocScrollKey,
  resolveFilePreviewUrl,
  resolveLocalContentPath,
  restoreScrollSnapshot,
  setDocPreviewConflictState,
  setDocPreviewSaveState,
} from './doc-helpers.js';
import { closeMediaLightbox, openMediaLightbox } from './lightbox.jsx';

/* ── Doc Preview State & Save Queue ── */
let docPreviewReqSeq = 0;
let docPreviewModalBound = false;
let docPreviewDocked = false;
let docPreviewSaveChain = Promise.resolve();
let docPreviewInFlightSaves = 0;
const docPreviewSaveTimers = new Map();
const docPreviewDirtyKeys = new Map();
let activeDocScrollKey = '';
let activeDocSheetIdx = 0;
let tabsRoot = null;
let bodyRoot = null;

const captureScroll = (imm = false) => captureScrollSnapshot(activeDocScrollKey, activeDocSheetIdx, imm);
const restoreScroll = (key, idx = 0) => restoreScrollSnapshot(key, idx, () => activeDocScrollKey);

function bindScrollTracked(node) {
  if (!node || node.dataset.scrollTracked) return;
  node.dataset.scrollTracked = '1';
  node.addEventListener('scroll', () => captureScroll(false), { passive: true });
}

function enqueueSave(fileItem, payload, key, opts = {}) {
  const endpoint = attachmentContentApi(fileItem, payload?.kind ? { kind: payload.kind } : null);
  if (!endpoint) { setDocPreviewSaveState('此附件只能预览', 'error'); return; }
  if (fileItem?._docSaveConflict && !opts?.force) return;
  const isLocalWrite = endpoint === '/api/fs/local-content';
  const localPath = isLocalWrite ? resolveLocalContentPath(fileItem) : '';
  if (isLocalWrite && !localPath) { setDocPreviewSaveState('找不到本地路径', 'error'); return; }
  const mtimePart = isLocalWrite
    ? (opts?.force ? { force: true } : (Number.isFinite(Number(fileItem?._expectedMtimeMs)) ? { expectedMtimeMs: Number(fileItem._expectedMtimeMs) } : {}))
    : {};
  const reqBody = !isLocalWrite ? payload : payload?.kind === 'text' ? { path: localPath, content: String(payload.text ?? ''), ...mtimePart } : { ...payload, path: localPath, ...mtimePart };
  docPreviewInFlightSaves++;
  setDocPreviewSaveState('正在保存…', 'saving');
  docPreviewSaveChain = docPreviewSaveChain.then(async () => {
    try {
      const result = await api(endpoint, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(reqBody) });
      if (result?.attachment) Object.assign(fileItem, { size: Number(result.attachment.size || fileItem.size || 0), ...(typeof result.attachment.content === 'string' ? { content: result.attachment.content } : {}) });
      else if (result?.size != null) { fileItem.size = Number(result.size); const m = $('docprevMeta'); if (m && typeof fmtFileBytes === 'function') m.textContent = fmtFileBytes(fileItem.size); }
      if (result?.mtimeMs != null && Number.isFinite(Number(result.mtimeMs))) fileItem._expectedMtimeMs = Number(result.mtimeMs);
      fileItem._docSaveConflict = false;
      if (payload.kind === 'text') fileItem.content = String(payload.text || '');
      docPreviewInFlightSaves = Math.max(0, docPreviewInFlightSaves - 1);
      if (!docPreviewDirtyKeys.size && docPreviewInFlightSaves === 0) setDocPreviewSaveState('已自动保存', 'saved');
      if (!isRestoringDraft && S.pendingFiles.includes(fileItem)) saveDraftNow(currentDraftScope());
    } catch (err) {
      docPreviewInFlightSaves = Math.max(0, docPreviewInFlightSaves - 1);
      if (err?.status === 409 || err?.data?.conflict) {
        fileItem._docSaveConflict = true;
        for (const t of docPreviewSaveTimers.values()) clearTimeout(t);
        docPreviewSaveTimers.clear(); docPreviewDirtyKeys.clear();
        setDocPreviewConflictState(
          () => { fileItem._docSaveConflict = false; openDocPreviewModal(fileItem); },
          () => { fileItem._docSaveConflict = false; enqueueSave(fileItem, payload, key, { force: true }); },
        );
        return;
      }
      setDocPreviewSaveState('保存失败，点击此处重试', 'error');
      const st = $('docprevSaveState');
      if (st) st.onclick = () => { st.onclick = null; scheduleSave(fileItem, payload, key, 0); };
      toast('文件保存失败：' + (err?.message || '请重试'));
    }
  });
}

function scheduleSave(fileItem, payload, key, delay = 500) {
  if (!attachmentContentApi(fileItem, payload?.kind ? { kind: payload.kind } : null)) { setDocPreviewSaveState('此附件只能预览', 'error'); return; }
  docPreviewDirtyKeys.set(key, { fileItem, payload, key });
  setDocPreviewSaveState('有修改待保存', 'dirty');
  clearTimeout(docPreviewSaveTimers.get(key));
  docPreviewSaveTimers.set(key, setTimeout(() => {
    docPreviewSaveTimers.delete(key);
    const pending = docPreviewDirtyKeys.get(key);
    if (!pending) return;
    docPreviewDirtyKeys.delete(key);
    enqueueSave(pending.fileItem, pending.payload, pending.key);
  }, Math.max(0, delay)));
}

function flushSaveKey(key) {
  const timer = docPreviewSaveTimers.get(key);
  if (timer) { clearTimeout(timer); docPreviewSaveTimers.delete(key); }
  const pending = docPreviewDirtyKeys.get(key);
  if (!pending) return;
  docPreviewDirtyKeys.delete(key);
  enqueueSave(pending.fileItem, pending.payload, pending.key);
}

function flushDocPreviewSaves() {
  for (const t of docPreviewSaveTimers.values()) clearTimeout(t);
  docPreviewSaveTimers.clear();
  for (const [k, p] of [...docPreviewDirtyKeys]) { docPreviewDirtyKeys.delete(k); enqueueSave(p.fileItem, p.payload, p.key); }
}

if (typeof window !== 'undefined' && !window.__agyDocPrevUnloadBound) {
  window.__agyDocPrevUnloadBound = true;
  const flushOnLeave = () => { if (docPreviewDirtyKeys.size) flushDocPreviewSaves(); };
  window.addEventListener('pagehide', flushOnLeave);
  window.addEventListener('beforeunload', flushOnLeave);
}

/* ── React Preview Renderers ── */
function SheetTableView({ sheet, fileItem, sheetIndex, editable }) {
  const cellRefs = useRef([]);
  const wrapRef = useRef(null);
  const composingRef = useRef(false);
  const [, setRowTick] = useState(0);
  useEffect(() => { bindScrollTracked(wrapRef.current); }, []);
  if (!sheet || !Array.isArray(sheet.rows)) return <div className="docprev-empty">当前工作表为空</div>;
  if (!sheet.rows.length) {
    if (!editable) return <div className="docprev-empty">当前工作表为空</div>;
    const starterCols = Math.max(6, Number(sheet.cols || 0));
    sheet.cols = starterCols;
    sheet.rows = Array.from({ length: 12 }, () => Array(starterCols).fill(''));
    sheet.rowRefs = Array.from({ length: 12 }, (_, i) => i + 1);
  }
  const colCount = Math.max(1, Number(sheet.cols || sheet.rows[0]?.length || 1));
  const appendBlankRows = (count = 1) => {
    if (!Array.isArray(sheet.rowRefs) || sheet.rowRefs.length < sheet.rows.length) {
      sheet.rowRefs = sheet.rows.map((_, idx) => Number(sheet.rowRefs?.[idx] || idx + 1));
    }
    let nextRef = sheet.rowRefs.length ? Math.max(...sheet.rowRefs.map((n) => Number(n) || 0)) + 1 : 1;
    for (let i = 0; i < count; i += 1) {
      sheet.rows.push(Array(colCount).fill(''));
      sheet.rowRefs.push(nextRef++);
    }
  };
  const rowsTruncated = Boolean(sheet.rowsTruncated ?? (Number(sheet.totalRows || 0) > sheet.rows.length));
  const colsTruncated = Boolean(sheet.colsTruncated ?? (Number(sheet.totalCols || 0) > colCount));
  const truncNote = (rowsTruncated && colsTruncated)
    ? `共 ${sheet.totalRows} 行 × ${sheet.totalCols} 列，当前显示前 ${sheet.rows.length} 行 × 前 ${colCount} 列；已显示单元格仍可编辑保存`
    : rowsTruncated
      ? `共 ${sheet.totalRows} 行，当前显示前 ${sheet.rows.length} 行；已显示单元格仍可编辑保存`
      : colsTruncated
        ? `共 ${sheet.totalCols} 列，当前显示前 ${colCount} 列；已显示单元格仍可编辑保存`
        : '';
  if (editable && !rowsTruncated) {
    let trailingEmpty = 0;
    for (let i = sheet.rows.length - 1; i >= 0; i -= 1) {
      const row = sheet.rows[i];
      const hasVal = Array.isArray(row) && row.some((v) => v != null && String(v).trim() !== '');
      if (hasVal) break;
      trailingEmpty += 1;
    }
    if (trailingEmpty < 3) appendBlankRows(3 - trailingEmpty);
  }
  return (
    <>
      <div ref={wrapRef} className="docprev-table-wrap">
        <table className="docprev-table">
          <thead>
            <tr>
              <th className="row-num" />
              {Array.from({ length: colCount }, (_, c) => <th key={c}>{colIndexToLetters(c)}</th>)}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((r, rIdx) => (
              <tr key={rIdx}>
                <td className="row-num">{String(sheet.rowRefs?.[rIdx] || rIdx + 1)}</td>
                {Array.from({ length: colCount }, (_, c) => {
                  const key = `cell:${sheetIndex}:${rIdx}:${c}`;
                  const emit = (node, delay = 450) => {
                    const value = node.textContent || '';
                    while (sheet.rows[rIdx].length < colCount) sheet.rows[rIdx].push('');
                    sheet.rows[rIdx][c] = value;
                    if (editable && !rowsTruncated && rIdx >= sheet.rows.length - 1 && value.trim() !== '') {
                      appendBlankRows(2);
                      setRowTick((n) => n + 1);
                    }
                    scheduleSave(fileItem, { kind: 'xlsx', sheetIndex, sheetName: sheet.name || '', row: Number(sheet.rowRefs?.[rIdx] || rIdx + 1), col: c + 1, value }, key, delay);
                  };
                  return (
                    <td
                      key={c}
                      ref={(el) => { if (!cellRefs.current[rIdx]) cellRefs.current[rIdx] = []; cellRefs.current[rIdx][c] = el; }}
                      className={editable ? 'is-editable' : undefined}
                      contentEditable={editable || undefined}
                      suppressContentEditableWarning
                      spellCheck={false}
                      title={editable ? '点击编辑，Enter 完成、Tab 切格，停止输入后自动保存' : undefined}
                      onPaste={editable ? (e) => handlePlainTextPaste(e, e.currentTarget, true) : undefined}
                      onCompositionStart={editable ? () => { composingRef.current = true; } : undefined}
                      onCompositionEnd={editable ? (e) => { composingRef.current = false; emit(e.currentTarget, 450); } : undefined}
                      onInput={editable ? (e) => { if (!composingRef.current) emit(e.currentTarget, 450); } : undefined}
                      onBlur={editable ? () => { composingRef.current = false; flushSaveKey(key); } : undefined}
                      onKeyDown={editable ? (e) => {
                        if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
                        else if (e.key === 'Tab') {
                          e.preventDefault();
                          const nc = e.shiftKey ? c - 1 : c + 1;
                          const nr = nc < 0 ? rIdx - 1 : (nc >= colCount ? rIdx + 1 : rIdx);
                          const tc = nc < 0 ? colCount - 1 : (nc >= colCount ? 0 : nc);
                          if (nr >= sheet.rows.length && !rowsTruncated) {
                            appendBlankRows(2);
                            setRowTick((n) => n + 1);
                            requestAnimationFrame(() => cellRefs.current[nr]?.[tc]?.focus());
                            return;
                          }
                          cellRefs.current[nr]?.[tc]?.focus();
                        }
                      } : undefined}
                    >
                      {r[c] != null ? String(r[c]) : ''}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(truncNote || sheet.truncated) && <div className="docprev-note">{truncNote || `共 ${sheet.totalRows} 行，当前显示前 ${sheet.rows.length} 行；已显示单元格仍可编辑保存`}</div>}
    </>
  );
}

function ZipArchiveView({ data, scrollKey }) {
  const rawItems = useMemo(() => (Array.isArray(data.archiveItems) && data.archiveItems.length
    ? data.archiveItems
    : (Array.isArray(data.entries) ? data.entries : []).map((name) => {
      const s = String(name || '');
      const clean = s.replace(/\/+$/, '');
      return { path: clean, name: clean.split('/').pop() || clean, dir: s.endsWith('/'), size: 0 };
    }).filter((x) => x.path)), [data]);
  const { rootNode, fileItems } = useMemo(() => buildArchiveTree(rawItems), [rawItems]);
  const autoPick = useMemo(() => (fileItems.find((f) => /^readme(\.md|\.txt)?$/i.test(f.name))
    || fileItems.find((f) => /\.(md|txt|json|js|ts|py|html|css|png|jpg|jpeg|webp|pdf|docx|xlsx|csv)$/i.test(f.name))
    || fileItems[0] || null), [fileItems]);

  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(() => {
    const s = new Set();
    for (const ch of rootNode.children.values()) if (ch.dir) s.add(ch.path);
    if (autoPick) { let acc = ''; for (const seg of autoPick.path.split('/').slice(0, -1)) { acc = acc ? `${acc}/${seg}` : seg; s.add(acc); } }
    return s;
  });
  const [selected, setSelected] = useState(null);
  const [entryData, setEntryData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [mdRaw, setMdRaw] = useState(false);
  const [sheetIdx, setSheetIdx] = useState(0);
  const [copied, setCopied] = useState(false);
  const reqSeq = useRef(0);

  const selectFile = async (fileNode) => {
    if (!fileNode || fileNode.dir) return;
    setSelected(fileNode); setEntryData(null); setLoading(true); setMdRaw(false); setSheetIdx(0);
    const id = ++reqSeq.current;
    try {
      const res = await api(`${data.zipEntryApiUrl}${encodeURIComponent(fileNode.path)}`);
      if (id !== reqSeq.current) return;
      if (res?.size) setSelected((prev) => (prev && prev.path === fileNode.path ? { ...prev, size: res.size } : prev));
      setEntryData(res);
    } catch (err) {
      if (id !== reqSeq.current) return;
      setEntryData({ ok: false, error: err?.message || '读取失败' });
    } finally { if (id === reqSeq.current) setLoading(false); }
  };

  useEffect(() => { if (data.zipEntryApiUrl && autoPick) selectFile(autoPick); }, [data]);

  if (!rawItems.length) return <div className="docprev-empty">压缩包内容为空或暂不支持该压缩格式</div>;
  if (!data.zipEntryApiUrl) {
    return (
      <>
        <div className="docprev-archive-list">{rawItems.map((it, i) => <div key={i} className="docprev-archive-row">{it.dir ? `${it.path}/` : it.path}</div>)}</div>
        {Number(data.total || 0) > rawItems.length && <div className="docprev-note">{`共 ${data.total} 个条目，当前展示前 ${rawItems.length} 项`}</div>}
      </>
    );
  }

  const q = query.trim().toLowerCase();
  const rows = [];
  const walk = (node, depth) => {
    const kids = [...node.children.values()].sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    for (const ch of kids) {
      if (!nodeMatchesQuery(ch, q)) continue;
      const isOpen = Boolean(q) || expanded.has(ch.path);
      rows.push({ ch, depth, isOpen });
      if (ch.dir && isOpen) walk(ch, depth + 1);
    }
  };
  walk(rootNode, 0);
  void scrollKey;

  const copyEntryText = async () => {
    const ok = typeof copyTextSafe === 'function' ? await copyTextSafe(entryData.text) : await navigator.clipboard?.writeText(entryData.text).then(() => true).catch(() => false);
    if (!ok) { toast('复制失败，请手动选中复制', { tone: 'err' }); return; }
    setCopied(true); setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="docprev-zip-split">
      <aside className="docprev-zip-side">
        <div className="docprev-zip-search-wrap">
          <input type="search" className="docprev-zip-search" placeholder={`搜索包内文件 (${fileItems.length})…`} autoComplete="off" spellCheck={false} value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <div className="docprev-zip-tree">
          {!rows.length ? <div className="docprev-empty">没有匹配的文件</div> : rows.map(({ ch, depth, isOpen }) => (
            <button
              key={ch.path}
              type="button"
              className={`docprev-zip-row${ch.dir ? ' is-dir' : ''}${selected?.path === ch.path ? ' on' : ''}`}
              data-path={ch.path}
              style={{ paddingLeft: `${10 + depth * 14}px` }}
              title={ch.dir ? undefined : ch.path}
              onClick={() => {
                if (ch.dir) setExpanded((prev) => { const n = new Set(prev); if (n.has(ch.path)) n.delete(ch.path); else n.add(ch.path); return n; });
                else selectFile(ch);
              }}
            >
              <span className={`docprev-zip-caret${ch.dir ? '' : ' is-file'}`}>{ch.dir ? (isOpen ? '▾' : '▸') : '·'}</span>
              <span className="docprev-zip-name">{ch.name}</span>
              {!ch.dir && ch.size > 0 && <span className="docprev-zip-size">{fmtFileBytes(ch.size)}</span>}
            </button>
          ))}
        </div>
        {(data.truncated || Number(data.total || 0) > rawItems.length) && <div className="docprev-zip-foot">{`显示前 ${rawItems.length} / 共 ${data.total} 项`}</div>}
      </aside>
      <section className="docprev-zip-main">
        <div className="docprev-zip-bar">
          <span className="docprev-zip-path">{selected?.path || '选择左侧文件预览'}</span>
          <span className="docprev-zip-meta">{selected?.size ? fmtFileBytes(selected.size) : ''}</span>
          <span className="grow" />
          <div className="docprev-zip-actions">
            {entryData?.kind === 'text' && entryData.isMarkdown && <button type="button" className="docprev-zip-btn" onClick={() => setMdRaw((v) => !v)}>{mdRaw ? '预览' : '源码'}</button>}
            {entryData?.kind === 'text' && entryData.text && <button type="button" className="docprev-zip-btn" onClick={copyEntryText}>{copied ? '已复制' : '复制'}</button>}
            {data.zipRawApiUrl && entryData?.entryPath && <a className="docprev-zip-btn" href={`${data.zipRawApiUrl}${encodeURIComponent(entryData.entryPath)}&download=1`} target="_blank" rel="noopener noreferrer">下载</a>}
          </div>
        </div>
        <div className="docprev-zip-view">
          {loading ? <div className="docprev-loading">正在读取包内文件…</div>
            : !entryData ? <div className="docprev-empty">点击左侧任意文件即可在线预览</div>
              : entryData.ok === false ? <div className="docprev-empty">{entryData.error || '无法预览该文件'}</div>
                : entryData.kind === 'image' && entryData.url ? <div className="docprev-img-wrap"><img className="docprev-img" src={entryData.url} alt={entryData.name || ''} /></div>
                  : entryData.kind === 'pdf' && entryData.url ? <iframe className="docprev-pdf" src={entryData.url} />
                    : entryData.kind === 'docx' ? (
                      <article className="docprev-docx">
                        {(entryData.blocks || []).map((blk, i) => blk.type === 'table' ? (
                          <div key={i} className="docprev-table-wrap"><table className="docprev-table"><tbody>{(blk.rows || []).map((r, ri) => <tr key={ri}>{r.map((c, ci) => <td key={ci}>{String(c ?? '')}</td>)}</tr>)}</tbody></table></div>
                        ) : (() => { const Tag = blk.heading === 1 ? 'h1' : blk.heading === 2 ? 'h2' : blk.heading === 3 ? 'h3' : 'p'; return <Tag key={i} className={[blk.list && 'is-list', blk.bold && Tag === 'p' && 'is-bold'].filter(Boolean).join(' ') || undefined}>{blk.text || ''}</Tag>; })())}
                      </article>
                    ) : entryData.kind === 'spreadsheet' ? (() => {
                      const sheets = Array.isArray(entryData.sheets) ? entryData.sheets : [];
                      if (!sheets.length) return <div className="docprev-empty">表格为空</div>;
                      const sh = sheets[sheetIdx] || sheets[0];
                      return (
                        <>
                          {sheets.length > 1 && <div className="docprev-zip-sheets">{sheets.map((s, i) => <button key={i} type="button" className={`docprev-tab${i === sheetIdx ? ' on' : ''}`} onClick={() => setSheetIdx(i)}>{s.name || `Sheet ${i + 1}`}</button>)}</div>}
                          <div className="docprev-table-wrap"><table className="docprev-table"><tbody>{(sh.rows || []).map((r, ri) => <tr key={ri}>{r.map((c, ci) => ri === 0 ? <th key={ci}>{String(c ?? '')}</th> : <td key={ci}>{String(c ?? '')}</td>)}</tr>)}</tbody></table></div>
                        </>
                      );
                    })() : entryData.kind === 'text' ? (
                      <>
                        {entryData.isMarkdown ? (
                          <div className="docprev-zip-md-wrap">
                            {mdRaw ? <pre className="docprev-code">{entryData.text || ''}</pre> : <div className="docprev-docx md" dangerouslySetInnerHTML={{ __html: md(entryData.text || '') }} />}
                          </div>
                        ) : <pre className="docprev-code">{entryData.text || '(空文件)'}</pre>}
                        {entryData.truncated && <div className="docprev-note">文件内容较长，仅展示前 150,000 字</div>}
                      </>
                    ) : (
                      <div className="docprev-empty">
                        <div>{`暂不支持直接在线渲染「${entryData.name || '该文件'}」`}</div>
                        {entryData.url && <a className="docprev-open-link" href={`${entryData.url}&download=1`} target="_blank" rel="noopener noreferrer">下载此文件 ↗</a>}
                      </div>
                    )}
        </div>
      </section>
    </div>
  );
}

function TextPreviewView({ data, fileItem, editable, scrollKey }) {
  const [text, setText] = useState(data.text || '');
  const edRef = useRef(null);
  useEffect(() => {
    setText(data.text || '');
    if (editable && !data.truncated && data.isMarkdown) requestAnimationFrame(() => window.focusIfDesktop?.(edRef.current));
    bindScrollTracked(edRef.current);
    restoreScroll(scrollKey, 0);
  }, [data, editable, scrollKey]);

  const onChange = (val) => {
    setText(val); data.text = val;
    scheduleSave(fileItem, { kind: 'text', text: val }, 'text', 650);
  };
  const onKeyDown = (ev) => {
    if (ev.key === 'Tab') {
      ev.preventDefault();
      const ed = ev.currentTarget;
      const st = ed.selectionStart ?? 0, end = ed.selectionEnd ?? st;
      const next = ed.value.slice(0, st) + '  ' + ed.value.slice(end);
      onChange(next);
      requestAnimationFrame(() => { ed.selectionStart = ed.selectionEnd = st + 2; });
    }
  };

  let content = null;
  if (editable && !data.truncated) {
    const cls = data.isMarkdown ? 'docprev-text-editor is-md' : 'docprev-text-editor';
    content = <textarea ref={edRef} className={cls} aria-label="文件内容编辑器" spellCheck={false} value={text} onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown} />;
  } else if (data.isMarkdown) content = <div className="docprev-docx md" dangerouslySetInnerHTML={{ __html: md(data.text || '') }} />;
  else content = <pre className="docprev-code">{data.text || '(空文件)'}</pre>;

  return content;
}

function renderDocPreviewPayload(data, fileItem) {
  window.__agyHidePreviewSelectionBar?.();
  const tabsEl = $('docprevTabs'), body = $('docprevBody');
  if (!body || !tabsEl) return;
  if (!tabsRoot) tabsRoot = createRoot(tabsEl);
  if (!bodyRoot) bodyRoot = createRoot(body);
  tabsEl.hidden = true; tabsRoot.render(null);
  const scrollKey = resolveDocScrollKey(fileItem);
  activeDocScrollKey = scrollKey; activeDocSheetIdx = 0;
  const resolvedLocal = resolveLocalContentPath(fileItem, data);
  if (resolvedLocal && fileItem && typeof fileItem === 'object') fileItem._resolvedLocalPath = resolvedLocal;
  if (fileItem && typeof fileItem === 'object') {
    fileItem._docSaveConflict = false;
    fileItem._expectedMtimeMs = (data?.mtimeMs != null && Number.isFinite(Number(data.mtimeMs))) ? Number(data.mtimeMs) : null;
  }
  const editable = Boolean(attachmentContentApi(fileItem, data));
  setDocPreviewSaveState(editable ? '修改后自动保存' : '', '');
  if (!data || data.ok === false) { bodyRoot.render(<div className="docprev-empty">{data?.error || '暂无法预览此文件'}</div>); return; }

  window.__agyBindPreviewSelectionBar?.(body, () => ({ relPath: computeDocPreviewRelPath(fileItem, data), isModal: true }));
  bindScrollTracked(body);

  if (data.kind === 'xlsx' && Array.isArray(data.sheets) && data.sheets.length) {
    const saved = scrollKey ? loadDocScrollMemory().get(scrollKey) : null;
    let activeIdx = (saved && Number.isInteger(saved.sheetIndex) && saved.sheetIndex >= 0 && saved.sheetIndex < data.sheets.length) ? saved.sheetIndex : 0;
    const draw = () => {
      activeDocSheetIdx = activeIdx;
      tabsEl.hidden = data.sheets.length <= 1;
      tabsRoot.render(data.sheets.length > 1 ? data.sheets.map((sh, i) => (
        <button key={i} type="button" className={`docprev-tab${i === activeIdx ? ' on' : ''}`} onClick={() => { flushDocPreviewSaves(); captureScroll(true); activeIdx = i; draw(); }}>
          {sh.name || `Sheet ${i + 1}`}
        </button>
      )) : null);
      bodyRoot.render(<SheetTableView key={`${scrollKey}-${activeIdx}`} sheet={data.sheets[activeIdx]} fileItem={fileItem} sheetIndex={activeIdx} editable={editable} />);
      restoreScroll(scrollKey, activeIdx);
    };
    draw(); return;
  }

  if (data.kind === 'docx') {
    const blocks = Array.isArray(data.blocks) ? data.blocks : [];
    bodyRoot.render(
      <div className="docprev-docx">
        {!blocks.length ? <div className="docprev-empty">文档内容为空</div> : blocks.map((blk, bi) => blk.type === 'table' && Array.isArray(blk.rows) ? (
          <table key={bi}><tbody>{blk.rows.map((r, ri) => (
            <tr key={ri}>{r.map((cell, ci) => (
              <td key={ci} className={editable ? 'is-editable' : undefined} contentEditable={editable || undefined} suppressContentEditableWarning spellCheck={false}
                onPaste={editable ? (e) => handlePlainTextPaste(e, e.currentTarget) : undefined}
                onInput={editable ? (e) => { const v = e.currentTarget.textContent || ''; blk.rows[ri][ci] = v; scheduleSave(fileItem, { kind: 'docx', blockIndex: bi, rowIndex: ri, colIndex: ci, value: v }, `doc:${bi}:${ri}:${ci}`, 650); } : undefined}
              >{cell || ''}</td>
            ))}</tr>
          ))}</tbody></table>
        ) : (blk.text || editable) ? (() => {
          const Tag = blk.heading === 1 ? 'h1' : blk.heading === 2 ? 'h2' : blk.heading === 3 ? 'h3' : 'p';
          const cls = [Tag === 'p' && blk.isBold && 'is-bold', Tag === 'p' && blk.isList && 'is-list', editable && 'is-editable'].filter(Boolean).join(' ');
          return (
            <Tag key={bi} className={cls || undefined} contentEditable={editable || undefined} suppressContentEditableWarning spellCheck={false}
              onPaste={editable ? (e) => handlePlainTextPaste(e, e.currentTarget) : undefined}
              onInput={editable ? (e) => { blk.text = e.currentTarget.textContent || ''; scheduleSave(fileItem, { kind: 'docx', blockIndex: bi, value: blk.text }, `doc:${bi}`, 650); } : undefined}
            >{blk.text || ''}</Tag>
          );
        })() : null)}
      </div>,
    );
    restoreScroll(scrollKey, 0); return;
  }

  if (data.kind === 'image' && data.url) { bodyRoot.render(<div className="docprev-img-wrap"><img className="docprev-img" src={data.url} alt={fileItem?.name || data.name || ''} /></div>); return; }
  if (data.kind === 'pdf' && data.url) { bodyRoot.render(<iframe className="docprev-pdf" src={data.url} />); return; }
  if (data.kind === 'video' && data.url) {
    bodyRoot.render(<div className="docprev-media-wrap"><video className="docprev-media" src={data.url} controls playsInline preload="metadata" />{data.externalUrl && <a className="docprev-open-link" href={data.externalUrl} target="_blank" rel="noopener noreferrer">在新窗口打开 ↗</a>}</div>); return;
  }
  if (data.kind === 'audio' && data.url) {
    bodyRoot.render(<div className="docprev-media-wrap"><audio className="docprev-audio" src={data.url} controls preload="metadata" />{data.externalUrl && <a className="docprev-open-link" href={data.externalUrl} target="_blank" rel="noopener noreferrer">在新窗口打开 ↗</a>}</div>); return;
  }
  if (data.kind === 'embed' && data.url) {
    bodyRoot.render(<div className="docprev-html-wrap">{data.externalUrl && <div className="docprev-html-bar"><a className="docprev-open-link" href={data.externalUrl} target="_blank" rel="noopener noreferrer">在新窗口打开 ↗</a></div>}<iframe className="docprev-html" src={data.url} sandbox="allow-scripts allow-same-origin allow-presentation allow-popups" allowFullScreen /></div>); return;
  }
  if (data.kind === 'html' && (data.srcdoc != null || data.url)) {
    bodyRoot.render(<div className="docprev-html-wrap">{data.externalUrl && <div className="docprev-html-bar"><a className="docprev-open-link" href={data.externalUrl} target="_blank" rel="noopener noreferrer">在新窗口打开 ↗</a></div>}<iframe className="docprev-html" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads" {...(data.srcdoc != null ? { srcDoc: String(data.srcdoc) } : { src: data.url })} /></div>); return;
  }
  if (data.kind === 'text') {
    bodyRoot.render(<TextPreviewView data={data} fileItem={fileItem} editable={editable} scrollKey={scrollKey} />);
    return;
  }
  if (data.kind === 'archive') { bodyRoot.render(<ZipArchiveView data={data} scrollKey={scrollKey} />); return; }
  bodyRoot.render(
    <div className="docprev-empty">
      <div>{data.previewSkippedReason || `暂不支持直接在线渲染「${fileItem?.name || data.name || '该文件'}」`}</div>
      {data.url && <a className="docprev-open-link" href={data.url} target="_blank" rel="noopener noreferrer">点击下载 / 本地打开 ↗</a>}
    </div>,
  );
}

/* ── Dock / Modal Lifecycle ── */
const isDocPreviewOpen = () => Boolean($('docPreviewModal') && !$('docPreviewModal').hidden && !docPreviewDocked);
const isDocPreviewDocked = () => Boolean(docPreviewDocked);
const getDocPreviewShell = () => document.querySelector('.docprev-shell');

function parkDocPreviewShellInModal() {
  const m = $('docPreviewModal'), shell = getDocPreviewShell();
  if (m && shell && shell.parentElement !== m) { shell.classList.remove('is-docked-right'); m.appendChild(shell); }
}
function mountDockedDocPreview(host) {
  const shell = getDocPreviewShell();
  if (!host || !shell) return false;
  shell.classList.add('is-docked-right'); host.appendChild(shell); return true;
}
function finalizeDockedDocPreview() {
  window.__agyHidePreviewSelectionBar?.();
  captureScroll(true); activeDocScrollKey = ''; flushDocPreviewSaves(); docPreviewReqSeq++; docPreviewDocked = false;
  parkDocPreviewShellInModal();
  const m = $('docPreviewModal');
  if (m) { cancelAnimatedClose(m); m.hidden = true; }
}
function dockDocPreviewToRight() {
  if (isMobile()) return;
  const m = $('docPreviewModal'), shell = getDocPreviewShell();
  if (!m || !shell || typeof openRightPanel !== 'function') return;
  window.__agyHidePreviewSelectionBar?.(); docPreviewDocked = true; cancelAnimatedClose(m); m.hidden = true; openRightPanel('doc');
}
function undockDocPreviewToModal() {
  const m = $('docPreviewModal'), shell = getDocPreviewShell();
  if (!m || !shell) return;
  window.__agyHidePreviewSelectionBar?.(); docPreviewDocked = false; parkDocPreviewShellInModal();
  const docTab = (S.rpTabs || []).find((t) => t && t.kind === 'doc');
  if (docTab && typeof closeRightPanelTab === 'function') closeRightPanelTab(docTab.id);
  cancelAnimatedClose(m); m.hidden = false;
}
function closeDocPreviewModal(opts = {}) {
  window.AgyOverlayHistory?.remove?.('docPreviewModal', { fromPopState: Boolean(opts?.fromPopState) });
  if (docPreviewDocked) {
    const docTab = (S.rpTabs || []).find((t) => t && t.kind === 'doc');
    if (docTab && typeof closeRightPanelTab === 'function') closeRightPanelTab(docTab.id); else finalizeDockedDocPreview();
    return;
  }
  window.__agyHidePreviewSelectionBar?.();
  captureScroll(true); activeDocScrollKey = ''; flushDocPreviewSaves(); docPreviewReqSeq++;
  animateOutAndHide($('docPreviewModal'), 150, () => {});
}

async function openDocPreviewModal(fileItem) {
  if (!fileItem || fileItem.uploading) return;
  const modal = $('docPreviewModal');
  if (!modal) return;
  if (!docPreviewModalBound) {
    docPreviewModalBound = true;
    modal.addEventListener('click', (e) => { if (e.target === modal) closeDocPreviewModal(); });
    $('docprevClose')?.addEventListener('click', () => closeDocPreviewModal());
    $('docprevDockBtn')?.addEventListener('click', () => dockDocPreviewToRight());
    $('docprevOfficeBtn')?.addEventListener('click', () => {
      const target = $('docprevOfficeBtn')._officePath || '';
      if (!target) return;
      const openFull = () => window.AgyOffice?.openDocument?.(target);
      try { flushDocPreviewSaves(); } catch { /* ignore */ }
      closeDocPreviewModal();
      if (window.AgyOffice) openFull();
      else window.AgyLazy?.load?.('officeSuite')?.then(openFull).catch(() => toast?.('Office 模块加载失败'));
    });
  }
  const officeBtn = $('docprevOfficeBtn');
  if (officeBtn) {
    const localOfficePath = String(fileItem.savedPath || fileItem.sourcePath || fileItem.localPath || '').trim();
    const canOpenFull = Boolean(localOfficePath && /\.(docx|xlsx|pptx)$/i.test(fileItem.name || localOfficePath));
    officeBtn.hidden = !canOpenFull; officeBtn._officePath = canOpenFull ? localOfficePath : '';
  }
  if (docPreviewDocked) {
    const prevDocTab = (S.rpTabs || []).find((t) => t && t.kind === 'doc');
    docPreviewDocked = false; parkDocPreviewShellInModal();
    if (prevDocTab && typeof closeRightPanelTab === 'function') closeRightPanelTab(prevDocTab.id);
  }
  if (typeof isRightCenterModalOpen === 'function' && isRightCenterModalOpen()) closeRightCenterModal({ immediate: true });
  cancelAnimatedClose(modal);

  const bi = fileBadgeInfo(fileItem);
  const badge = $('docprevBadge');
  if (badge) { badge.className = `docprev-badge file-thumb-badge kind-${bi.kind}`; badge.textContent = bi.label; }
  if ($('docprevTitle')) $('docprevTitle').textContent = fileItem.name || '文档预览';
  const metaBits = [];
  if (fileItem.size) metaBits.push(fmtFileBytes(fileItem.size));
  if (Number(fileItem.archiveTotal || 0) > 0) metaBits.push(`${fileItem.archiveTotal} 项`);
  if ($('docprevMeta')) $('docprevMeta').textContent = metaBits.join(' · ');

  const tabsEl = $('docprevTabs'), body = $('docprevBody');
  if (tabsEl && !tabsRoot) tabsRoot = createRoot(tabsEl);
  if (body && !bodyRoot) bodyRoot = createRoot(body);
  setDocPreviewSaveState('', '');
  if (tabsEl) { tabsEl.hidden = true; tabsRoot.render(null); }
  if (body) bodyRoot.render(<div className="docprev-loading">正在解析并加载完整预览…</div>);
  modal.hidden = false;
  window.AgyOverlayHistory?.push?.('docPreviewModal', (opts) => closeDocPreviewModal(opts));

  const seq = ++docPreviewReqSeq;
  const isDocActive = () => seq === docPreviewReqSeq && (docPreviewDocked || !modal.hidden);
  if (fileItem.previewData) { renderDocPreviewPayload(fileItem.previewData, fileItem); return; }
  const prevApiUrl = resolveFilePreviewUrl(fileItem);
  if (prevApiUrl) {
    try {
      const data = await api(prevApiUrl);
      if (isDocActive()) renderDocPreviewPayload(data, fileItem);
      return;
    } catch (err) {
      if (!isDocActive()) return;
      const localPath = fileItem.savedPath || fileItem.sourcePath || '';
      const fallback = localPath && fileItem.kind !== 'folder' && !prevApiUrl.startsWith('/api/fs/local-preview') ? '/api/fs/local-preview?path=' + encodeURIComponent(localPath) : '';
      if (fallback) {
        try { const ld = await api(fallback); if (isDocActive()) renderDocPreviewPayload(ld, fileItem); return; } catch { /* ignore */ }
      }
      if (fileItem.content) { renderDocPreviewPayload({ ok: true, kind: 'text', text: fileItem.content, isMarkdown: /\.md$/i.test(fileItem.name || '') }, fileItem); return; }
      const rawErr = String(err?.message || '');
      const isMissing = /404|不存在|not\s*found|ENOENT/i.test(rawErr);
      if (isMissing && officeBtn) { officeBtn.hidden = true; officeBtn._officePath = ''; }
      renderDocPreviewPayload({ ok: false, error: isMissing ? '该历史附件原文件已不存在或已被清理，无法继续预览' : (rawErr || '预览加载失败') }, fileItem);
      return;
    }
  }
  if (fileItem.content) renderDocPreviewPayload({ ok: true, kind: 'text', text: fileItem.content, isMarkdown: /\.md$/i.test(fileItem.name || '') }, fileItem);
  else renderDocPreviewPayload({ ok: true, kind: 'binary', name: fileItem.name, url: fileItem.url || '' }, fileItem);
}

Object.defineProperty(window, 'docPreviewSaveChain', { get: () => docPreviewSaveChain, set: (v) => { docPreviewSaveChain = v; }, configurable: true });
Object.assign(window, {
  docPreviewDirtyKeys,
  docPreviewSaveTimers,
  isDocPreviewOpen,
  isDocPreviewDocked,
  parkDocPreviewShellInModal,
  mountDockedDocPreview,
  finalizeDockedDocPreview,
  dockDocPreviewToRight,
  undockDocPreviewToModal,
  flushDocPreviewSaves,
  closeDocPreviewModal,
  openDocPreviewModal,
  closeMediaLightbox,
  openMediaLightbox,
});
