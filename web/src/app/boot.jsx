import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { unmountLater } from '../shared/hosts.js';

/* ── topbar actions & context ring ── */

let tocScrollRaf = null;
if ($('scroll')) {
  $('scroll').addEventListener('scroll', () => {
    if (tocScrollRaf) return;
    tocScrollRaf = requestAnimationFrame(() => {
      tocScrollRaf = null;
      syncActiveTocTick();
    });
  }, { passive: true });
}


/* ── wiring ── */
$('send').addEventListener('click', () => send());
$('stop').addEventListener('click', async () => {
  if (!S.sid) return;
  markLocalTurnStopped('user');
  setStatus('已停止');
  try {
    await api('/api/session/' + S.sid + '/cancel', { method: 'POST' });
  } catch { /* ignore */ }
  if (!S.es || S.es.readyState !== EventSource.OPEN) finish(false);
});
$('new').addEventListener('click', () => {
  closeMobileDrawer();
  newSession().catch((e) => setStatus(e.message, true));
});
async function addWorkspaceAndSwitch(dirPath, startFresh) {
  const clean = String(dirPath || '').trim();
  if (!clean) return false;
  const k = normWsKey(clean);
  const prev = S.serverSettings?.workspaces || [];
  const next = [...new Set([...prev, clean])];
  const nextHidden = (S.serverSettings?.hiddenWorkspaces || []).map(normWsKey).filter((h) => h !== k);
  const r = await api('/api/settings', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspaces: next, hiddenWorkspaces: nextHidden }),
  });
  if (r.settings) S.serverSettings = r.settings;
  const added = r.settings?.workspaces?.find((w) => w.toLowerCase() === clean.toLowerCase()) || clean;
  if (!r.settings?.workspaces?.some((w) => w.toLowerCase() === clean.toLowerCase())) {
    toast('目录不存在或无法访问');
    return false;
  }
  S.draftCwd = added;
  renderSessions(lastSessions);
  if (startFresh) {
    closeMobileDrawer();
    await newSession(added);
  } else {
    setWsName(S.currentTitle || '新会话', added);
  }
  return true;
}

function WorkspaceModalBody({ initialMode, onClose }) {
  const [mode, setMode] = useState(initialMode);
  const isCreate = mode === 'create';
  const initDir = S.draftCwd || S.serverSettings?.cwd || '';
  const defaultPath = isCreate && initDir ? (initDir.replace(/[\\/][^\\/]+[\\/]?$/, '') || initDir) : initDir;
  const [pathVal, setPathVal] = useState(defaultPath);
  const [nameVal, setNameVal] = useState('');
  const [parentDir, setParentDir] = useState(null);
  const [dirs, setDirs] = useState(null);
  const [errMsg, setErrMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const nameRef = useRef(null);
  const pathRef = useRef(null);

  const loadDir = async (dirPath) => {
    setErrMsg('');
    try {
      const q = dirPath ? '?path=' + encodeURIComponent(dirPath) : '';
      const r = await api('/api/fs/dirs' + q);
      setPathVal(r.path || '');
      setParentDir(r.parent || null);
      setDirs(Array.isArray(r.dirs) ? r.dirs : []);
    } catch (e) {
      setDirs([]);
      setErrMsg(e?.message || '读取目录失败');
    }
  };

  useEffect(() => {
    const startPath = isCreate && initDir ? (initDir.replace(/[\\/][^\\/]+[\\/]?$/, '') || initDir) : initDir;
    setPathVal(startPath);
    loadDir(startPath);
    requestAnimationFrame(() => (isCreate ? nameRef.current : pathRef.current)?.focus());
  }, [mode]);

  const handleConfirm = async () => {
    setBusy(true);
    try {
      if (isCreate) {
        const pname = nameVal.trim();
        const pdir = pathVal.trim();
        if (!pname) { toast('请输入新项目名称'); setBusy(false); nameRef.current?.focus(); return; }
        const r = await api('/api/workspaces/create', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ parentDir: pdir, name: pname }),
        });
        if (r.settings) S.serverSettings = r.settings;
        onClose();
        await addWorkspaceAndSwitch(r.path, true);
        toast('已创建项目：' + folderBaseName(r.path));
      } else {
        const target = pathVal.trim();
        if (!target) { toast('请选择或输入文件夹路径'); setBusy(false); return; }
        const ok = await addWorkspaceAndSwitch(target, true);
        if (ok) {
          onClose();
          toast('已切换到「' + getWorkspaceDisplayName(target) + '」');
        } else {
          setBusy(false);
        }
      }
    } catch (e) {
      toast(e?.message || '操作失败');
      setBusy(false);
    }
  };

  return (
    <div className="confirm-dialog proj-dlg" role="dialog" aria-modal="true">
      <div className="confirm-hd">
        <h3 className="confirm-title">{isCreate ? '新建项目' : '打开本地文件夹'}</h3>
        <button type="button" className="confirm-close" onClick={onClose}>×</button>
      </div>
      {isCreate && (
        <input
          ref={nameRef}
          className="set-input full"
          placeholder="输入新项目文件夹名称（如 my-project）"
          value={nameVal}
          onChange={(e) => setNameVal(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleConfirm(); } }}
        />
      )}
      <div className="proj-path-bar">
        <input
          ref={pathRef}
          className="set-input"
          placeholder={isCreate ? '存放父目录路径' : '输入或选择项目文件夹路径'}
          value={pathVal}
          onChange={(e) => setPathVal(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); loadDir(pathVal.trim()); } }}
        />
        <button type="button" className="sval-sm" disabled={!parentDir} onClick={() => parentDir && loadDir(parentDir)}>↑ 上级</button>
        {!isCreate && (
          <button type="button" className="sval-sm" onClick={() => setMode('create')}>＋ 新建</button>
        )}
      </div>
      <div className="proj-dir-list">
        {errMsg ? (
          <div className="set-hint">{errMsg}</div>
        ) : dirs === null ? (
          <div className="set-hint">正在读取目录…</div>
        ) : !dirs.length ? (
          <div className="set-hint">此目录下暂无子文件夹</div>
        ) : (
          dirs.map((d) => (
            <button key={d.path} type="button" className="proj-dir-item" onClick={() => loadDir(d.path)}>
              {`📁  ${d.name}`}
            </button>
          ))
        )}
      </div>
      <div className="confirm-acts">
        <button type="button" className="confirm-primary" disabled={busy} onClick={handleConfirm}>
          {isCreate ? '创建并打开' : '打开文件夹'}
        </button>
      </div>
    </div>
  );
}

function openWorkspaceModal(mode) {
  const bd = document.createElement('div');
  bd.className = 'confirm-backdrop';
  document.body.appendChild(bd);
  const root = createRoot(bd);
  let closed = false;
  const closeDlg = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    if (typeof animateOutAndRemove === 'function') animateOutAndRemove(bd, 150);
    else bd.remove();
    unmountLater(root, 180);
  };
  const onKey = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); closeDlg(); } };
  document.addEventListener('keydown', onKey, true);
  bd.addEventListener('mousedown', (ev) => { if (ev.target === bd) closeDlg(); });
  root.render(<WorkspaceModalBody initialMode={mode} onClose={closeDlg} />);
}

if ($('projAddBtn')) {
  $('projAddBtn').addEventListener('click', () => openWorkspaceModal('open'));
}

/* ── composer model & mode menu triggers (implementations in dsh-model-pickers.js) ── */

$('modelBtn').addEventListener('click', openComposerModelMenu);
window.AgyTouch?.bindTriggerSlideMenu?.($('modelBtn'), {
  open: openComposerModelMenu,
  close: closeMenu,
  isOpen: () => Boolean(openMenu && openMenu.__btn === $('modelBtn')),
  getContainers: () => [openMenu, openSubMenu],
  allowImmediateMouseDrag: true,
});

$('modeBtn').addEventListener('click', openComposerModeMenu);
window.AgyTouch?.bindTriggerSlideMenu?.($('modeBtn'), {
  open: openComposerModeMenu,
  close: closeMenu,
  isOpen: () => Boolean(openMenu && openMenu.__btn === $('modeBtn')),
  getContainers: () => [openMenu],
  allowImmediateMouseDrag: true,
});

$('ctxRingBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleCtxPopover();
});

function openComposerAttachPicker() {
  if (typeof openFilePickerModal === 'function') {
    openFilePickerModal();
  } else {
    $('imgPicker')?.click();
  }
}
$('attachBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  openComposerAttachPicker();
});
$('attachBtn').addEventListener('pointerdown', (e) => {
  window.AgyFilePicker?.prewarm?.({ immediate: e.pointerType !== 'mouse' });
}, { passive: true });
$('attachBtn').addEventListener('pointerenter', () => {
  window.AgyFilePicker?.prewarm?.();
});
$('attachBtn').addEventListener('pointerleave', () => {
  window.AgyFilePicker?.cancelPrewarm?.();
});
// 移动端无 hover 预热：首屏空闲后主动静默加载文件选择器（仅 ~22KB），保证首次点 + 秒开
const scheduleFilePickerIdlePreload = () => {
  if (window.AgyFilePicker?.__isStub) {
    window.AgyLazy?.load?.('filePicker').catch(() => {});
  }
  if (window.AgyIdeas?.__isStub) {
    window.AgyLazy?.prefetch?.('ideas');
  }
  if (typeof window.createSettingsController !== 'function') {
    window.AgyLazy?.prefetch?.('settings');
  }
};
if (typeof window.requestIdleCallback === 'function') {
  window.requestIdleCallback(scheduleFilePickerIdlePreload, { timeout: 1800 });
} else {
  setTimeout(scheduleFilePickerIdlePreload, 1000);
}
$('imgPicker').addEventListener('change', async (e) => {
  const picked = [...(e.target.files || [])];
  e.target.value = '';
  for (const f of picked) await attachAnyFile(f);
});

const input = $('input');
initComposerEditor(input);
let isInputComposing = false;
input.addEventListener('compositionstart', () => {
  isInputComposing = true;
});
input.addEventListener('compositionend', () => {
  isInputComposing = false;
  requestAnimationFrame(() => {
    cleanupEmptyEditor(input);
    syncEditorTrailingSentinel(input);
    syncEditorHeightAndScroll(input);
    recordEditorSnap(input, { pinned: true });
    syncSendReady();
    scheduleSaveDraft();
  });
});
input.addEventListener('focus', () => {
  $('composer')?.classList.add('is-focused');
});
input.addEventListener('pointerdown', () => {
  $('composer')?.classList.add('is-focused');
});
input.addEventListener('blur', () => {
  isInputComposing = false;
  $('composer')?.classList.remove('is-focused');
});
input.addEventListener('input', (e) => {
  if (e?.isComposing || isInputComposing) {
    syncEditorHeightAndScroll(input);
    syncSendReady();
    return;
  }
  cleanupEmptyEditor(input);
  syncEditorTrailingSentinel(input);
  syncEditorHeightAndScroll(input);
  if (input._undo?.restoring) {
    hideSlash();
    syncSendReady();
    scheduleSaveDraft();
    return;
  }
  if (input._undo?.skipNextInputRecord) {
    input._undo.skipNextInputRecord = false;
  } else {
    const txt = String(e?.data ?? '');
    const breakCoalesce = e?.inputType === 'insertFromPaste' || e?.inputType === 'deleteByCut' || /[\s\n]/.test(txt);
    recordEditorSnap(input, { coalesceTyping: true, breakCoalesce });
  }
  const v = input.value;
  const caret = input.selectionStart ?? v.length;
  const beforeCur = v.slice(0, caret);
  const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(beforeCur);
  if (v.startsWith('/') && v.indexOf(' ') < 0) showSlash(v.slice(1));
  else if (atMatch) showAtMenu(atMatch[1], caret - atMatch[1].length - 1, caret);
  else hideSlash();
  syncSendReady();
  scheduleSaveDraft();
});

function collectClipboardFiles(clipboardData) {
  const out = [];
  const seen = new Set();
  const pushFile = (f) => {
    if (!f) return;
    // Deduplicate WITHOUT lastModified because clipboardData.items[i].getAsFile() creates a fresh timestamp each call
    const key = `${f.name || ''}|${f.size || 0}|${f.type || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(f);
  };
  const items = clipboardData?.items || [];
  for (const it of items) {
    if (it.kind === 'file') pushFile(it.getAsFile());
  }
  if (!out.length) {
    const files = clipboardData?.files || [];
    for (const f of files) pushFile(f);
  }
  return out;
}

function extractLocalFilePathsFromText(raw) {
  const txt = String(raw || '').trim();
  if (!txt || txt.length > 4096) return [];
  const lines = txt.split(/\r?\n/).map((l) => l.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  if (!lines.length || lines.length > 20) return [];
  const paths = [];
  for (const line of lines) {
    if (/^(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|file:\/\/\/[A-Za-z]:[\\/])/.test(line)) {
      let clean = line;
      if (/^file:\/\//i.test(clean)) {
        clean = clean.replace(/^file:\/+/i, '');
        try { clean = decodeURIComponent(clean); } catch { /* ignore */ }
      }
      paths.push(clean);
    } else {
      return [];
    }
  }
  return paths;
}

async function handleSmartPasteEvent(e, isGlobal) {
  if (e._agyHandled) return;
  const cd = e.clipboardData;
  const html = cd?.getData('text/html') || '';
  // Rich composer copy carries real inline images at their exact text positions;
  // intercept before the generic text/image branches so text + images restore in place.
  if (html && typeof hasInlineComposerImages === 'function' && hasInlineComposerImages(html)) {
    e._agyHandled = true;
    e.preventDefault();
    if (isGlobal) input?.focus();
    const targetRange = (!isGlobal ? getSelectionRangeIn(input) : null) || getSavedSelectionRangeIn(input);
    pasteInlineImagesFromHtml(html, targetRange).then((handled) => {
      const fallback = cd?.getData('text/plain') || '';
      if (!handled && fallback) insertNodesInEditor([document.createTextNode(fallback)], targetRange);
    }).catch(() => {});
    return;
  }
  const files = collectClipboardFiles(cd);
  const plain = cd?.getData('text/plain') || '';
  const hasHtml = Boolean(html);
  const hasFilesType = Array.from(cd?.types || []).includes('Files');
  const localPathList = (!hasHtml && !files.length) ? extractLocalFilePathsFromText(plain) : [];

  // Rich text copied from Word/Excel/WeChat/Browser often includes both text/plain + HTML + an auto-rendered bitmap image;
  // prefer the plain text cleanly so pasting text never inserts duplicate content or spurious images.
  const isTextCopyWithPreviewImg = Boolean(plain) && !hasFilesType && hasHtml && files.length > 0 && files.every((f) => isImageLikeFile(f));

  // Case 1: Plain text paste (fast synchronous path, never double-inserts)
  if (((!files.length && !hasFilesType && !localPathList.length) || isTextCopyWithPreviewImg) && plain) {
    if (!isGlobal) {
      e._agyHandled = true;
      e.preventDefault();
      insertNodesInEditor([document.createTextNode(plain)], getSelectionRangeIn(input));
    }
    return;
  }

  // Case 2: Files present in browser clipboard, OS clipboard 'Files' flavor, or copied local file path(s)
  const isPlainImageBitmapOnly = files.length === 1 && !hasFilesType && /^image\.(png|jpe?g|webp|gif|bmp)$/i.test(files[0]?.name || '');
  const shouldCheckWinClipboard = hasFilesType || localPathList.length > 0 || (!plain && !isPlainImageBitmapOnly);

  if (files.length || shouldCheckWinClipboard) {
    e._agyHandled = true;
    if (files.length || hasFilesType || !isGlobal || localPathList.length > 0) e.preventDefault();
    // 必须在当前同步 paste 事件帧内立刻开始读取浏览器剪贴板 Blob，
    // 否则经过下方 await fetchWindowsClipboardFiles（调起 PowerShell 读系统剪贴板）后，
    // Chromium 临时剪贴板句柄可能已释放或冲突，导致读出空数据/破图或 0 字节文件。
    const preSnapshots = files.map((f) => {
      const expectedSize = Number(f?.size || 0);
      if (isImageLikeFile(f) && expectedSize <= 20 * 1024 * 1024) {
        return {
          file: f,
          expectedSize,
          dataUrlPromise: readFileAsDataUrl(f),
        };
      }
      if (expectedSize > 0 && expectedSize <= 25 * 1024 * 1024 && typeof f?.arrayBuffer === 'function') {
        return {
          file: f,
          expectedSize,
          bufferPromise: f.arrayBuffer()
            .then((buf) => (buf && buf.byteLength > 0 ? new File([buf], f.name || 'file', { type: f.type || '' }) : null))
            .catch(() => null),
        };
      }
      return { file: f, expectedSize };
    });
    if (shouldCheckWinClipboard) {
      const winItems = await fetchWindowsClipboardFiles(localPathList);
      if (winItems.length) {
        let added = 0;
        for (const it of winItems) {
          if (await attachServerClipboardItem(it)) added++;
        }
        if (added > 0) {
          window.focusIfDesktop?.(input);
          return;
        }
      }
    }
    if (preSnapshots.length) {
      let added = 0;
      for (const snap of preSnapshots) {
        const opts = { expectedSize: snap.expectedSize };
        if (snap.dataUrlPromise) opts.dataUrl = await snap.dataUrlPromise;
        if (snap.bufferPromise) opts.bufferedFile = await snap.bufferPromise;
        const ok = await attachAnyFile(snap.file, opts);
        if (ok) added++;
      }
      if (added > 0) {
        window.focusIfDesktop?.(input);
        return;
      }
    }
    if (plain && !isGlobal) {
      insertNodesInEditor([document.createTextNode(plain)], getSelectionRangeIn(input));
    }
  }
}

input.addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types?.includes('application/x-agy-subagent')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  input.classList.add('drop-mention-over');
});
input.addEventListener('dragleave', () => {
  input.classList.remove('drop-mention-over');
});
input.addEventListener('drop', (e) => {
  const raw = e.dataTransfer?.getData('application/x-agy-subagent');
  input.classList.remove('drop-mention-over');
  if (!raw) return;
  e.preventDefault();
  e.stopPropagation();
  try {
    const info = JSON.parse(raw);
    insertSubagentMentionPill(info);
    window.focusIfDesktop?.(input);
  } catch { /* ignore */ }
});

input.addEventListener('paste', (e) => {
  handleSmartPasteEvent(e, false);
});

document.addEventListener('paste', (e) => {
  if (e.defaultPrevented || e._agyHandled) return;
  if (!$('settings')?.hidden || isDocPreviewOpen()) return;
  const t = e.target;
  if (t && (t === input || input.contains(t))) return;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  handleSmartPasteEvent(e, true);
});

/* ── Full-page drag-and-drop (images, archives, docs, code, folders -> auto attach to composer) ── */
function isExternalFileDrag(e) {
  const dt = e?.dataTransfer;
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  return types.includes('Files') || types.includes('application/x-moz-file');
}

const MAX_DROPPED_FILES = 200;

async function readDroppedEntryFiles(entry, acc, state, limit = MAX_DROPPED_FILES) {
  if (!entry) return;
  if (entry.isFile) {
    if (acc.length >= limit) {
      state.truncated = true;
      return;
    }
    await new Promise((resolve) => {
      entry.file((f) => {
        if (f) {
          if (acc.length < limit) acc.push(f);
          else state.truncated = true;
        }
        resolve();
      }, () => resolve());
    });
    return;
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const readBatch = () => new Promise((resolve) => {
      reader.readEntries((entries) => resolve(entries || []), () => resolve([]));
    });
    while (true) {
      const batch = await readBatch();
      if (!batch.length) break;
      for (const child of batch) {
        if (acc.length >= limit) {
          state.truncated = true;
          return;
        }
        await readDroppedEntryFiles(child, acc, state, limit);
      }
    }
  }
}

async function extractDroppedFiles(dataTransfer) {
  const acc = [];
  const state = { truncated: false };
  const allFallbackFiles = Array.from(dataTransfer?.files || []).filter(Boolean);
  const items = Array.from(dataTransfer?.items || []);
  const entries = items
    .map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
    .filter(Boolean);
  if (entries.length) {
    for (const ent of entries) {
      if (acc.length >= MAX_DROPPED_FILES) {
        state.truncated = true;
        break;
      }
      await readDroppedEntryFiles(ent, acc, state, MAX_DROPPED_FILES);
    }
  }
  if (!acc.length) {
    if (allFallbackFiles.length > MAX_DROPPED_FILES) state.truncated = true;
    for (const f of allFallbackFiles.slice(0, MAX_DROPPED_FILES)) {
      acc.push(f);
    }
  }
  return { files: acc, truncated: state.truncated };
}

let pageDragDepth = 0;
function setPageDropActive(on) {
  const ov = $('pageDropOverlay');
  const comp = $('composer');
  if (ov) {
    if (on) {
      cancelAnimatedClose(ov);
      ov.hidden = false;
    } else if (!ov.hidden) {
      animateOutAndHide(ov, 150);
    }
  }
  if (comp) comp.classList.toggle('is-drop-target', Boolean(on));
}

window.addEventListener('dragenter', (e) => {
  if (!isExternalFileDrag(e)) return;
  e.preventDefault();
  pageDragDepth++;
  const ideaHit = window.AgyIdeas?.highlightDropTarget?.(e.clientX, e.clientY, { allowComposer: false });
  setPageDropActive(!ideaHit);
});
window.addEventListener('dragover', (e) => {
  if (!isExternalFileDrag(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  const ideaHit = window.AgyIdeas?.highlightDropTarget?.(e.clientX, e.clientY, { allowComposer: false });
  setPageDropActive(!ideaHit);
});
window.addEventListener('dragleave', (e) => {
  if (pageDragDepth <= 0) return;
  pageDragDepth = Math.max(0, pageDragDepth - 1);
  if (pageDragDepth === 0 || (e.clientX <= 0 && e.clientY <= 0)) {
    pageDragDepth = 0;
    setPageDropActive(false);
    window.AgyIdeas?.clearDropTarget?.();
  }
});
window.addEventListener('dragend', () => {
  pageDragDepth = 0;
  setPageDropActive(false);
  window.AgyIdeas?.clearDropTarget?.();
});
window.addEventListener('blur', () => {
  pageDragDepth = 0;
  setPageDropActive(false);
  window.AgyIdeas?.clearDropTarget?.();
});
window.addEventListener('drop', async (e) => {
  if (!isExternalFileDrag(e)) return;
  e.preventDefault();
  e.stopPropagation();
  pageDragDepth = 0;
  setPageDropActive(false);
  const ideaHit = window.AgyIdeas?.resolveDropTarget?.(e.clientX, e.clientY, { allowComposer: false });
  window.AgyIdeas?.clearDropTarget?.();
  const { files: dropped, truncated: dropTruncated } = await extractDroppedFiles(e.dataTransfer);
  if (!dropped.length) return;
  if (dropTruncated) {
    toast(`单次拖入超过 ${MAX_DROPPED_FILES} 个文件上限，已导入前 ${dropped.length} 个`, { tone: 'info' });
  }
  if (ideaHit) {
    if (await window.AgyIdeas.dropImagesAt(e.clientX, e.clientY, dropped, { allowComposer: false })) {
      return;
    }
  }
  let added = 0;
  for (const f of dropped) {
    const ok = await attachAnyFile(f);
    if (ok) added++;
  }
  if (added > 0) {
    window.focusIfDesktop?.(input);
  }
});

let suppressComposerInputUntil = 0;
let suppressComposerRefocusUntil = 0;
input.addEventListener('beforeinput', (e) => {
  if (performance.now() < suppressComposerInputUntil) {
    e.preventDefault();
  }
}, true);
input.addEventListener('compositionstart', (e) => {
  if (performance.now() < suppressComposerInputUntil) {
    e.preventDefault();
    const pos = [input.selectionStart, input.selectionEnd];
    input.blur();
    setTimeout(() => {
      if (!input.isConnected || isCurrentComposerHidden()) return;
      if (performance.now() < suppressComposerRefocusUntil) return;
      if (!$('settings')?.hidden || isGeminiModalOpen()) return;
      if ($('usagePopover') && !$('usagePopover').hidden) return;
      input.focus({ preventScroll: true });
      try { input.setSelectionRange(pos[0], pos[1]); } catch { /* ignore */ }
    }, 0);
  }
}, true);

input.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (isInputComposing && !(e.key === 'Enter' && e.shiftKey)) return;
  if (e.key === 'Enter' && e.shiftKey) isInputComposing = false;
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const k = String(e.key || '').toLowerCase();
    if (k === 'z') {
      e.preventDefault();
      e.stopPropagation();
      performEditorUndo(input, Boolean(e.shiftKey));
      return;
    }
    if (k === 'y' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      performEditorUndo(input, true);
      return;
    }
  }
  if (handleAtomicPillDelete(e)) return;
  if (S.slashItems.length) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSlash(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveSlash(-1); return; }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); pickSlash(S.slashIndex); return; }
    if (e.key === 'Enter' && e.shiftKey) { hideSlash(); }
    if (e.key === 'Escape') { hideSlash(); return; }
  }
  if (e.key === 'Enter' && e.altKey && isSessionWorking()) {
    e.preventDefault();
    send('steer');
    return;
  }
  const needCtrl = UI.sendKey === 'ctrl-enter';
  if (e.key === 'Enter' && (needCtrl ? (e.ctrlKey || e.metaKey) : !e.shiftKey)) {
    e.preventDefault();
    send();
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    insertNodesInEditor([document.createTextNode('\n')], getSelectionRangeIn(input));
  }
});

input.addEventListener('keyup', (e) => {
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
    ensureEditorCaretVisible(input);
  }
});
input.addEventListener('click', () => {
  requestAnimationFrame(() => ensureEditorCaretVisible(input));
});

document.addEventListener('click', (e) => {
  const pill = e.target?.closest?.('.attachment-pill.attachment-image');
  if (pill) {
    const ctx = resolvePillMediaContext(pill);
    if (!ctx) return;
    e.preventDefault();
    e.stopPropagation();
    openMediaLightbox(ctx.gallery, ctx.index);
    return;
  }
  const fPill = e.target?.closest?.('.attachment-pill.attachment-file');
  if (fPill) {
    const fItem = resolvePillFileContext(fPill);
    if (!fItem || fItem.uploading) return;
    e.preventDefault();
    e.stopPropagation();
    openDocPreviewModal(fItem);
  }
});

document.addEventListener('click', (e) => {
  if (!$('slash').hidden && !$('slash').contains(e.target) && !input.contains(e.target)) hideSlash();
  if (typeof touchHistoryInteraction === 'function') {
    const thr = $('thread');
    const toc = $('convToc');
    if (toc && toc.contains(e.target) && S._historyExpanded) {
      touchHistoryInteraction();
    } else if (thr && thr.contains(e.target)) {
      const keepRecent = typeof DEFAULT_RECENT_TURNS === 'number' ? DEFAULT_RECENT_TURNS : 4;
      const domTurns = [...thr.querySelectorAll('.u-turn:not(.is-hidden-sys)')];
      if (domTurns.length > keepRecent) {
        let cur = e.target.closest?.('.u-turn');
        if (!cur) {
          let top = e.target;
          while (top && top.parentElement !== thr) top = top.parentElement;
          while (top && !top.classList?.contains('u-turn')) top = top.previousElementSibling;
          cur = top;
        }
        const idx = cur ? domTurns.indexOf(cur) : -1;
        if (idx >= 0 && idx < domTurns.length - keepRecent) touchHistoryInteraction(true);
      }
    }
  }
});

document.addEventListener('click', (e) => {
  const activeTab = getActiveRightTabObj();
  if (activeTab?.kind === 'files' && activeTab.gearOpen && !e.target.closest?.('.rp-gear-wrap')) {
    activeTab.gearOpen = false;
    renderRightPanel();
  }
  if (!e.target.closest?.('.msg-meta-wrap')) {
    document.querySelectorAll('.msg-meta-pop:not([hidden])').forEach((p) => animateOutAndHide(p, 135));
  }
  const uWrap = $('usageFabWrap');
  const uPop = $('usagePopover');
  if (uPop && !uPop.hidden && !window.AgyResizable?.isPinned?.(uPop) && !uPop.contains(e.target) && uWrap && !uWrap.contains(e.target) && !e.target.closest?.('.agy-pop-ctx-menu')) {
    closeUsagePopover();
  }
  const aWrap = $('acct');
  const aPop = $('acctPopover');
  if (aPop && !aPop.hidden && aWrap && !aWrap.contains(e.target)) {
    closeAcctPopover();
  }
  const cWrap = $('ctxRingWrap');
  const cPop = $('ctxPopover');
  if (cPop && !cPop.hidden && !window.AgyResizable?.isPinned?.(cPop) && !cPop.contains(e.target) && (!cWrap || !cWrap.contains(e.target)) && !e.target.closest?.('.agy-pop-ctx-menu')) {
    closeCtxPopover();
  }
});


/* (Gateway restart, global shortcuts & side wheel pinned-session switcher live in dsh-shortcuts-restart.js) */


if ($('heroWsBtn')) {
  const openHeroWsPicker = () => {
    const dirs = [];
    const seen = new Set();
    const hiddenSet = new Set((S.serverSettings?.hiddenWorkspaces || []).map(normWsKey));
    const archivedSet = typeof archivedWorkspaceKeySet === 'function' ? archivedWorkspaceKeySet() : new Set();
    const pushDir = (d) => {
      const clean = String(d || '').trim();
      const key = normWsKey(clean);
      if (!clean || !key || seen.has(key) || hiddenSet.has(key) || archivedSet.has(key)) return;
      seen.add(key);
      dirs.push(clean);
    };
    pushDir(S.draftCwd);
    pushDir(S.serverSettings?.cwd);
    for (const w of (S.serverSettings?.workspaces || [])) pushDir(w);
    const cur = S.draftCwd || S.serverSettings?.cwd || '';
    const opts = dirs.map((d) => ({ value: d, label: `${getWorkspaceDisplayName(d)}  (${d})` }));
    opts.push({ value: '__custom__', label: '+ 选择其他目录…' });
    openPicker($('heroWsBtn'), opts, cur, async (picked) => {
      if (picked === '__custom__') {
        openWorkspaceModal('open');
        return;
      }
      S.draftCwd = picked;
      setWsName(S.currentTitle || '新会话', picked);
    });
  };
  $('heroWsBtn').addEventListener('click', openHeroWsPicker);
  window.AgyTouch?.bindTriggerSlideMenu?.($('heroWsBtn'), {
    open: openHeroWsPicker,
    close: closeMenu,
    isOpen: () => Boolean(openMenu && openMenu.__btn === $('heroWsBtn')),
    getContainers: () => [openMenu],
    itemSelector: '.mi:not(:disabled)',
    allowImmediateMouseDrag: true,
  });
}

$('settingsBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  try { $('settingsBtn')?.blur(); } catch { /* ignore */ }
  closeAcctPopover();
  closeMobileDrawer();
  openSettings();
});
const prewarmSettingsModule = () => {
  if (window.AgyLazy && !window.AgyLazy.isLoaded('settings')) {
    window.AgyLazy.load('settings').catch(() => {});
  }
};
$('settingsBtn').addEventListener('pointerenter', prewarmSettingsModule, { passive: true });
$('settingsBtn').addEventListener('touchstart', prewarmSettingsModule, { passive: true });
if ($('acctPlanBtn')) {
  $('acctPlanBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (accountDisplay().loggedOut) startAgyCliLoginFlow();
    else window.cyclePlanBadge?.();
  });
}
if ($('acct')) {
  const prewarmAcctOnApproach = () => {
    if (typeof prewarmAcctPopover === 'function') prewarmAcctPopover({ fetchQuota: true });
  };
  $('acct').addEventListener('pointerenter', prewarmAcctOnApproach, { passive: true });
  $('acct').addEventListener('touchstart', prewarmAcctOnApproach, { passive: true });
}
if ($('acctMenuBtn')) {
  $('acctMenuBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAcctPopover();
  });
  window.AgyTouch?.bindTriggerSlideMenu?.($('acctMenuBtn'), {
    open: () => { if ($('acctPopover')?.hidden !== false) openAcctPopover(); },
    close: closeAcctPopover,
    isOpen: () => Boolean($('acctPopover') && !$('acctPopover').hidden),
    getContainers: () => ($('acctPopover') && !$('acctPopover').hidden ? [$('acctPopover')] : []),
    itemSelector: '.acct-pop-item:not(:disabled)',
    allowImmediateMouseDrag: true,
  });
}
if ($('acctName')) {
  $('acctName').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAcctPopover();
  });
}
$('setClose').addEventListener('click', closeSettings);
$('settings').addEventListener('mousedown', (e) => { if (e.target === $('settings')) closeSettings(); });

window.__agyCreateSettingsController = () => window.createSettingsController({
  $, el, esc, api, toast, UI, DEF, S, ACCOUNT_NAME, EFFORT_LABEL, SHORTCUT_META,
  saveUI, saveDEF, applyTheme, applyMascots, applyFloatingComposer, applySidebarAutoHide, applyFontScale,
  playNotifySound, sendSystemNotify, loadState, paintAccount, renderAvatarEl, compressAvatarImage, openAccountPlanPage,
  logoutGoogleAccount: (...a) => window.logoutGoogleAccount?.(...a),
  triggerAgyCliLogin: (...a) => window.triggerAgyCliLogin?.(...a),
  submitAgyCliCode: (...a) => window.submitAgyCliCode?.(...a),
  getPendingCliLogin: () => window.pendingCliLogin,
  refreshAccountModelsAndState: (...a) => window.refreshAccountModelsAndState?.(...a),
  refreshSessions, openSession, resetSessionView: reset,
  normWsKey, getWorkspaceDisplayName,
  openPicker, syncSendReady, applyModel, paintMode, modeDisplayName, rebuildModelGroups,
  refreshThinkingTranslation,
  insertText, closeSettings,
  renderQuotaContent: (...a) => window.renderQuotaContent?.(...a),
  renderDailyTokenDashboard: (...a) => window.renderDailyTokenDashboard?.(...a),
  refreshQuota: (...a) => window.refreshQuota?.(...a),
  getQuotaData: () => S.quotaData,
  pmItemsRef: () => pmItems,
  savePm: pmSave,
  shortcutsRef: () => shortcuts,
  saveShortcuts,
  resetShortcuts,
  formatKeyCombo: comboFromEvent,
});

let mascotFallTimer = null;
let mascotBandTimer = null;

function popMascotBubble(host, text) {
  if (!host) return;
  host.querySelectorAll('.mascot-shock').forEach((n) => n.remove());
  const b = el('span', 'mascot-shock', text);
  host.appendChild(b);
  setTimeout(() => b.remove(), 780);
}

function boopMascot(host, text) {
  if (!host) return;
  host.classList.remove('is-boop');
  void host.offsetWidth;
  host.classList.add('is-boop');
  if (text) popMascotBubble(host, text);
}

function clearMascotFall() {
  clearTimeout(mascotFallTimer);
  clearTimeout(mascotBandTimer);
  const cm = $('composerMascot');
  if (!cm) return;
  cm.classList.remove('is-falling', 'has-bandaid', 'is-boop');
  cm.style.removeProperty('--drop-from-y');
  cm.querySelectorAll('.mascot-shock').forEach((n) => n.remove());
  const img = cm.querySelector('img');
  if (img) img.src = '/assets/gemini-composer.webp';
}

function setMascotBandaidSteady() {
  const cm = $('composerMascot');
  if (!cm || cm.classList.contains('is-falling')) return;
  clearTimeout(mascotFallTimer);
  clearTimeout(mascotBandTimer);
  cm.classList.add('has-bandaid');
  const img = cm.querySelector('img');
  if (img && !String(img.getAttribute('src') || '').includes('gemini-bandaid.webp')) {
    img.src = '/assets/gemini-bandaid.webp';
  }
}

function syncComposerMascotPose(hasThread, opts = {}) {
  if (!hasThread) {
    clearMascotFall();
    return;
  }
  if (opts.willFall) return;
  setMascotBandaidSteady();
}

function triggerMascotFall(deltaY) {
  const cm = $('composerMascot');
  if (!cm) return;
  clearTimeout(mascotFallTimer);
  clearTimeout(mascotBandTimer);
  cm.classList.remove('is-falling', 'is-boop');
  const img = cm.querySelector('img');
  if (img) img.src = '/assets/gemini-composer.webp';
  const startY = Math.min(-140, Math.round(Number(deltaY) || -220));
  cm.style.setProperty('--drop-from-y', `${startY}px`);
  cm.classList.add('has-bandaid');
  void cm.offsetWidth;
  cm.classList.add('is-falling');
  popMascotBubble(cm, '!?');
  mascotBandTimer = setTimeout(() => {
    const im = cm.querySelector('img');
    if (im) im.src = '/assets/gemini-bandaid.webp';
  }, 660);
  mascotFallTimer = setTimeout(() => {
    cm.classList.remove('is-falling');
  }, 1180);
}

function initMascotInteractions() {
  const left = $('brandGemini');
  const right = $('composerMascot');
  if (left) {
    left.title = 'DeepSeek 酱（点击互动）';
    left.addEventListener('click', (e) => {
      e.stopPropagation();
      boopMascot(left);
    });
  }
  if (right) {
    right.title = '点击隐藏当前会话输入框';
    right.addEventListener('click', (e) => {
      e.stopPropagation();
      const hidden = toggleComposerHidden();
      if (!hidden) {
        popMascotBubble(right, right.classList.contains('has-bandaid') ? '💢' : '💜');
      }
    });
  }

  let raf = 0;
  let lastEvt = null;
  let lastGazeAt = 0;
  const resetPose = (node, pfx) => {
    if (!node) return;
    node.style.setProperty(`--${pfx}x`, '0px');
    node.style.setProperty(`--${pfx}y`, '0px');
    node.style.setProperty(`--${pfx}rot`, '0deg');
  };
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const applyGaze = (now) => {
    raf = 0;
    if (!lastEvt || document.hidden) return;
    if (document.documentElement.classList.contains('is-agy-resizing')) return;
    const minGap = typeof window.__agyGetFrameIntervalMs === 'function' ? window.__agyGetFrameIntervalMs(now) : (1000 / 120);
    if (lastGazeAt && (now - lastGazeAt) < (minGap - 0.5)) return;
    lastGazeAt = now;
    const hideLeft = document.documentElement.dataset.hideLeftMascot === '1';
    const hideComp = document.documentElement.dataset.hideComposerMascot === '1';
    const { clientX, clientY } = lastEvt;
    const splitX = window.innerWidth * 0.45;
    if (clientX < splitX) {
      if (left && !hideLeft) {
        const rc = left.getBoundingClientRect();
        if (rc.width > 0) {
          const dx = clamp((clientX - (rc.left + rc.width * 0.5)) / 240, -1, 1);
          const dy = clamp((clientY - (rc.top + rc.height * 0.5)) / 260, -1, 1);
          left.style.setProperty('--hx', `${(dx * 2.4).toFixed(1)}px`);
          left.style.setProperty('--hy', `${(dy * 1.7).toFixed(1)}px`);
          left.style.setProperty('--hrot', `${(dy * 7.5 + dx * 2.8).toFixed(1)}deg`);
        }
      }
      resetPose(right, 'c');
    } else {
      if (right && !hideComp && !right.classList.contains('is-falling')) {
        const rc = right.getBoundingClientRect();
        if (rc.width > 0) {
          const dx = clamp((clientX - (rc.left + rc.width * 0.5)) / 280, -1, 1);
          const dy = clamp((clientY - (rc.top + rc.height * 0.5)) / 280, -1, 1);
          right.style.setProperty('--cx', `${(dx * 3.1).toFixed(1)}px`);
          right.style.setProperty('--cy', `${(dy * 1.9).toFixed(1)}px`);
          right.style.setProperty('--crot', `${(dx * 7.0).toFixed(1)}deg`);
        }
      }
      resetPose(left, 'h');
    }
  };
  document.addEventListener('pointermove', (e) => {
    lastEvt = { clientX: e.clientX, clientY: e.clientY };
    if (!raf) raf = requestAnimationFrame(applyGaze);
  }, { passive: true });
  document.addEventListener('pointerleave', () => {
    resetPose(left, 'h');
    resetPose(right, 'c');
  });
}

function mountSidebarIcons() {
  const setImg = (node, src, alt) => {
    if (!node) return;
    node.innerHTML = '';
    const img = document.createElement('img');
    img.src = src;
    img.alt = alt;
    node.appendChild(img);
  };
  setImg($('brandGemini'), '/assets/deepseek-peek.webp?v=1', 'DeepSeek 酱');
  const cm = $('composerMascot');
  if (cm) {
    cm.innerHTML = '';
    const mascotLayer = document.createElement('span');
    mascotLayer.className = 'cm-layer cm-mascot-layer';
    const img = document.createElement('img');
    const isBottomNow = Boolean($('chatCol') && !$('chatCol').classList.contains('is-empty'));
    img.src = isBottomNow ? '/assets/gemini-bandaid.webp' : '/assets/gemini-composer.webp';
    if (isBottomNow) cm.classList.add('has-bandaid');
    img.alt = 'Gemini 酱';
    mascotLayer.appendChild(img);
    cm.appendChild(mascotLayer);

    const geminiLayer = document.createElement('span');
    geminiLayer.className = 'cm-layer cm-gemini-layer';
    const orb = document.createElement('span');
    orb.className = 'cm-gemini-orb';
    if (window.kimiIcon) orb.appendChild(window.kimiIcon('vendor-google'));
    geminiLayer.appendChild(orb);
    cm.appendChild(geminiLayer);
  }
  if (!window.kimiIcon) return;
  const setSvg = (node, name) => {
    if (!node) return;
    node.innerHTML = '';
    node.appendChild(window.kimiIcon(name));
  };
  setSvg($('heroWsIco'), 'folder-closed');
  setSvg($('heroWsCar'), 'chevron-down');
  setSvg($('sidePinBtn'), 'pin');
  setSvg($('rightPinBtn'), 'pin');
  setSvg($('rightExpandBtn'), 'center-expand');
  setSvg($('docprevDockBtn'), 'dock-right');
  setSvg($('rpCenterDockBtn'), 'dock-right');
  setSvg($('new'), 'chat-new');
  setSvg($('projAddBtn'), 'folder-plus');
  if ($('bgAgentsIco')) $('bgAgentsIco').innerHTML = SUB_BRANCH_SVG;
  setSvg($('settingsBtn'), 'settings');
  setSvg($('attachBtn'), 'plus');
  setSvg($('modelCaret'), 'chevron-down');
  setSvg($('stop'), 'stop');
  setSvg($('send'), 'send');
  setSvg($('convSearchIco'), 'search');
  setSvg($('convSearchClose'), 'close');
  if ($('convSearchPrev')) {
    $('convSearchPrev').innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>';
  }
  if ($('convSearchNext')) {
    $('convSearchNext').innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  }
  setSvg($('pageDropIco'), 'attachment');
  syncRightPanelIcon();
}

(async function boot() {
  window.__agyBootSettled = false;
  loadPrefs();
  mountSidebarIcons();
  initMascotInteractions();
  initSessionSearch();
  initSelectToQuote();
  initConvTocAdaptive();
  renderBgAgentsBar();
  restoreWorkspaceSnapshot();
  if (typeof restoreAccountSnapshot === 'function') restoreAccountSnapshot();
  loadShortcuts();
  if (typeof syncRightPanelIcon === 'function') syncRightPanelIcon();
  paintAccount();
  if (!isMobile() && typeof prewarmAcctPopover === 'function') prewarmAcctPopover({ fetchQuota: false });
  pmLoad();
  syncSendReady();
  let savedSid = '';
  try {
    const urlSid = String(new URLSearchParams(location.search).get('session') || '').trim();
    savedSid = urlSid || localStorage.getItem(ACTIVE_SID_KEY) || '';
  } catch { /* ignore */ }
  const pendingWorkspaceNew = window.__pendingWorkspaceNew || '';
  window.__pendingWorkspaceNew = '';
  if (!savedSid && !pendingWorkspaceNew) await restoreDraftScope('draft:new');
  try {
    // Desktop pre-warms settings while the per-host HTTP/1.1 pool is free;
    // mobile keeps first load lean and loads settings strictly on demand.
    if (!isMobile() && typeof ensureSettingsController === 'function') {
      ensureSettingsController().catch(() => {});
    }
    // Launch slow model/harness catalog sync in background so sidebar & active conversation render immediately.
    const statePromise = loadState({ preserveModel: Boolean(savedSid) }).catch((err) => {
      setStatus('网关状态加载失败：' + (err?.message || err), true);
    });
    const sessionsPromise = refreshSessions();
    connectSessionsStream();
    if (typeof connectFlowBridge === 'function') connectFlowBridge();
    if (typeof connectGeminiBridge === 'function') connectGeminiBridge();
    if (typeof syncClientPrefsWithServer === 'function') syncClientPrefsWithServer({ initial: true }).catch(() => {});

    if (pendingWorkspaceNew) {
      await sessionsPromise;
      await newSession(pendingWorkspaceNew);
    } else if (savedSid) {
      const cachedHit = lastSessions.find((x) => x.id === savedSid);
      const openPromise = openSession(savedSid, cachedHit?.title || '新会话', false, false, { silentNotFound: true }).catch(() => false);
      await Promise.all([sessionsPromise, openPromise]);
      if (!lastSessions.some((x) => x.id === savedSid)) {
        try { localStorage.removeItem(ACTIVE_SID_KEY); } catch { /* ignore */ }
        if (S.sid === savedSid) reset();
        await restoreDraftScope('draft:new');
      } else {
        document.querySelectorAll('.session, .pin-card').forEach((n) => n.classList.toggle('on', n.dataset.id === S.sid));
      }
    } else {
      await sessionsPromise;
      await restoreDraftScope('draft:new');
    }

    if (typeof restoreRightPanelState === 'function') restoreRightPanelState();
    window.__agyBootSettled = true;
    try {
      const rawRestarted = sessionStorage.getItem(RESTART_DONE_KEY);
      if (rawRestarted) {
        sessionStorage.removeItem(RESTART_DONE_KEY);
        const info = JSON.parse(rawRestarted);
        if (info && Date.now() - Number(info.at || 0) < 25000) {
          toast('强制重启已完成', { duration: 2000, tone: 'ok' });
        }
      }
    } catch { /* ignore */ }
    const deferIdleWork = () => {
      // Server cache is already empty on cold boot; avoid forcing ?refresh=1 on warm reloads/tabs.
      refreshQuota(false).catch(() => {});
      if (window.AgyLazy) {
        if (isMobile()) {
          // 手机端低优先级预暖浏览器 HTTP 缓存（不执行 JS），显著减少首次点设置/收藏夹的网络等待
          window.AgyLazy.prefetch('settings');
          window.AgyLazy.prefetch('ideas');
        } else {
          if (!window.AgyLazy.isLoaded('settings')) window.AgyLazy.load('settings').catch(() => {});
          window.AgyLazy.prefetch('ideas');
        }
      }
      if (typeof scheduleGeminiBackgroundPreload === 'function') scheduleGeminiBackgroundPreload(3500);
    };
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(deferIdleWork, { timeout: 2000 });
    } else {
      setTimeout(deferIdleWork, 600);
    }
    if (quotaAutoTimer) clearInterval(quotaAutoTimer);
    quotaAutoTimer = setInterval(() => { refreshQuota(false).catch(() => {}); }, QUOTA_AUTO_INTERVAL_MS);
    setStatus('就绪');
    void statePromise;
  } catch (err) {
    window.__agyBootSettled = true;
    if (savedSid && !S.sid) await restoreDraftScope(`s:${savedSid}`, true);
    setStatus('网关不可用：' + err.message, true);
  }
})();


/* (Blank-page custom right-click/long-press menu lives in dsh-page-menu.js) */

if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'suppressComposerInputUntil', { get: () => suppressComposerInputUntil, set: (v) => { suppressComposerInputUntil = v; }, configurable: true });
  Object.defineProperty(window, 'suppressComposerRefocusUntil', { get: () => suppressComposerRefocusUntil, set: (v) => { suppressComposerRefocusUntil = v; }, configurable: true });
  Object.assign(window, { input, openWorkspaceModal, clearMascotFall, syncComposerMascotPose, triggerMascotFall });
}
