import {
  WORK_MODE_META,
  closeStepsDock,
  fmtTimerCountdown,
  formatQueueWaitingText,
  openGoalReplaceModal,
  renderGoalBar,
  renderQueueBar,
  renderStepsDock,
  renderWorkModeRow,
  setWorkMode,
  syncQueueCountdownTimer,
  togglePlanWorkMode,
} from './bars.jsx';

let liveStatusEl = null;
let liveStatusState = { phase: 'preparing', startedAt: 0, detail: '' };

/* ── Slash commands & @ mention autocomplete ── */
const BUILTIN_SLASH = [
  { name: 'btw', description: '在右侧边栏打开旁路（不打断主任务、不写入历史）' },
  { name: 'hooks', description: '管理官方生命周期钩子 (hooks.json)', action: true },
  { name: 'sidecars', description: '管理定时自动化与后台守护 (Sidecars)', action: true },
  { name: 'compact', description: '压缩早期对话，保留摘要', action: true },
  { name: 'model', description: '切换模型', action: true },
  { name: 'new', description: '新建会话', action: true },
  { name: 'plan', description: '开启或退出计划模式', action: true },
  { name: 'goal', description: '持续自动执行，直到达成目标', action: true },
  { name: 'files', description: '浏览工作区文件', action: true },
  { name: 'browser', description: '打开浏览器预览', action: true },
  { name: 'settings', description: '打开设置', action: true },
];

const cmdName = (c) => c.name || c.command || c.id || String(c);

async function runBuiltinSlash(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed.startsWith('/') || /[\r\n]/.test(trimmed)) return false;
  const rest = trimmed.replace(/^\/+/, '');
  if (!rest || /\s/.test(rest)) return false;
  const cmd = rest.toLowerCase();
  if (cmd === 'compact') { if (S.sid) await runCtxManualCompact(); else toast('请先发送消息后再压缩上下文'); return true; }
  if (cmd === 'model') { openModelSwitchModal(); return true; }
  if (cmd === 'new') { newSession().catch((e) => setStatus(e.message, true)); return true; }
  if (cmd === 'plan') { togglePlanWorkMode(); return true; }
  if (cmd === 'goal') { setWorkMode('goal'); return true; }
  if (cmd === 'files' || cmd === 'browser') { openRightPanel(cmd); return true; }
  if (cmd === 'hooks') { openSettings('hooks'); return true; }
  if (cmd === 'sidecars') { openSettings('sidecars'); return true; }
  if (cmd === 'settings') { openSettings(); return true; }
  return false;
}

function paintSlashMenu(items, getLabel, getDesc) {
  const box = $('slash');
  S.slashIndex = 0; box.innerHTML = '';
  items.forEach((c, i) => {
    const b = el('button', 'cmd' + (i === 0 ? ' on' : ''));
    b.appendChild(el('span', null, getLabel(c)));
    const d = getDesc(c); if (d) b.appendChild(el('span', 'cd', d));
    b._agySlideActivate = () => pickSlash(i);
    b.addEventListener('mousedown', (e) => { e.preventDefault(); pickSlash(i); });
    box.appendChild(b);
  });
  window.AgyTouch?.attachMenuSlideSelect?.(box, { getContainers: () => [box], itemSelector: '.cmd:not(.at-loading)', close: hideSlash });
  box.hidden = false;
}

function showSlash(query) {
  cancelAnimatedClose($('slash'));
  const q = query.toLowerCase(), seen = new Set(), merged = [];
  for (const c of [...BUILTIN_SLASH, ...(S.commands || [])]) {
    const nm = cmdName(c); if (!nm || seen.has(nm.toLowerCase())) continue;
    seen.add(nm.toLowerCase()); merged.push(c);
  }
  S.slashMode = 'slash';
  S.slashItems = merged.filter((c) => cmdName(c).toLowerCase().includes(q) || String(c.description || '').toLowerCase().includes(q)).slice(0, 12);
  if (!S.slashItems.length) { hideSlash(); return; }
  paintSlashMenu(S.slashItems, (c) => '/' + cmdName(c), (c) => (c.description ? String(c.description).slice(0, 60) : ''));
}

const atCache = { cwd: '', at: 0, entries: [], skillsAt: 0, skillsCwd: '', skills: [], pending: 0, menuSeq: 0 };
async function showAtMenu(query, startIdx, endIdx) {
  const q = String(query || '').toLowerCase(), cwd = activeWorkspaceCwd() || '', now = Date.now(), menuSeq = ++atCache.menuSeq;
  S.slashMode = 'at'; S.atRange = { start: startIdx, end: endIdx };
  const renderAtList = () => {
    if (S.slashMode !== 'at' || menuSeq !== atCache.menuSeq) return;
    const box = $('slash');
    const cands = [
      ...S.pendingImages.map((im) => ({ insert: im.label || `图片 ${im.ordinal || 1}`, label: `@${im.label || `图片 ${im.ordinal || 1}`}`, desc: `${im.name || 'image.png'}${im.size ? ` · ${fmtFileBytes(im.size)}` : ''} · 已附加图片`, attImage: im })),
      ...S.pendingFiles.map((f) => ({ insert: f.name, label: '@' + f.name, desc: '已附加文件', attFile: f })),
      ...atCache.entries.map((ent) => ({ insert: ent.rel || ent.name, label: (ent.dir ? '📁 ' : '📄 ') + ent.name, desc: ent.dir ? '项目目录' : '项目文件' })),
      ...atCache.skills.map((sk) => ({ insert: sk.name, label: '@' + sk.name, desc: sk.description ? String(sk.description).slice(0, 48) : '技能' })),
    ];
    S.slashItems = cands.filter((c) => c.insert.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q)).slice(0, 12);
    if (!S.slashItems.length && atCache.pending > 0) { box.innerHTML = ''; box.appendChild(el('div', 'cmd at-loading', '正在加载文件与技能…')); box.hidden = false; return; }
    if (!S.slashItems.length) { hideSlash(); return; }
    paintSlashMenu(S.slashItems, (c) => c.label, (c) => c.desc);
  };
  const fetchOnce = (url, apply) => {
    atCache.pending += 1;
    api(url).then(apply).catch(() => {}).finally(() => { atCache.pending = Math.max(0, atCache.pending - 1); if (S.slashMode === 'at' && menuSeq === atCache.menuSeq) renderAtList(); });
  };
  if (cwd && (atCache.cwd !== cwd || now - atCache.at > 8000)) {
    atCache.cwd = cwd; atCache.at = now;
    fetchOnce('/api/fs/list?sub=&cwd=' + encodeURIComponent(cwd), (r) => { if (atCache.cwd === cwd) atCache.entries = r.entries || []; });
  }
  if (now - atCache.skillsAt > 20000 || atCache.skillsCwd !== cwd) {
    atCache.skillsAt = now; atCache.skillsCwd = cwd;
    fetchOnce('/api/skills?cwd=' + encodeURIComponent(cwd), (r) => { if (atCache.skillsCwd === cwd) atCache.skills = (r.skills || []).filter((sk) => sk.enabled !== false); });
  }
  renderAtList();
}

function hideSlash() {
  animateOutAndHide($('slash'), 135);
  S.slashItems = []; S.slashMode = null; S.atRange = null; atCache.menuSeq += 1;
}

function pickSlash(i) {
  const c = S.slashItems[i]; if (!c) return;
  const input = $('input');
  if (S.slashMode === 'at' && S.atRange) {
    const a = resolveEditorCharOffset(input, S.atRange.start), b = resolveEditorCharOffset(input, S.atRange.end);
    const range = document.createRange(); range.setStart(a.node, a.offset); range.setEnd(b.node, b.offset);
    hideSlash();
    const node = c.attImage ? makeAttachmentPill({ ...c.attImage, src: `data:${c.attImage.mimeType};base64,${c.attImage.data}` }, { kind: 'image', state: '待发送' })
      : c.attFile ? makeAttachmentPill({ id: c.attFile.id, label: c.attFile.name, name: c.attFile.name, size: c.attFile.size }, { kind: 'file', state: '待发送' })
        : document.createTextNode('@' + c.insert + ' ');
    insertNodesInEditor(c.attImage || c.attFile ? [node, document.createTextNode(' ')] : [node], range);
    syncSendReady(); return;
  }
  hideSlash();
  if (c.action) { input.value = ''; input.style.height = 'auto'; syncSendReady(); runBuiltinSlash('/' + cmdName(c)); return; }
  input.value = '/' + cmdName(c) + ' '; input.focus(); syncSendReady();
}

function moveSlash(delta) {
  if (!S.slashItems.length) return;
  S.slashIndex = (S.slashIndex + delta + S.slashItems.length) % S.slashItems.length;
  $('slash').querySelectorAll('.cmd').forEach((n, i) => { n.classList.toggle('on', i === S.slashIndex); if (i === S.slashIndex) n.scrollIntoView({ block: 'nearest' }); });
}

/* ── Composer Long-Press (>1s) Vertical Drag Transparency Adjuster + Gear Ratchet Audio ── */
function initComposerOpacityGesture() {
  const composer = $('composer');
  if (!composer || composer.dataset.opacityGestureBound === '1') return;
  composer.dataset.opacityGestureBound = '1';
  const HOLD_MS = 1000, MOVE_CANCEL_PX = 12, DRAG_SPAN_PX = 210, DETENT_STEP = 0.02;
  const IGNORE_SEL = 'button, a, input, textarea, select, [role="button"], .composer-editor, [contenteditable="true"], .att-chip, .att-x, .pill-x, .composer-mascot, .kmenu, .slash, .ask-dock, .queue-bar, .ctx-menu, .page-ctx-menu, .composer-ctx-menu, .popover, #promptsPopover';
  const isBlockedByHigherGesture = (targetMode = mode) => Boolean(
    window.AgyTouch?.isExclusiveGestureActive?.() || window.AgyTouch?.isGuardActive?.() || window.AgyTouch?.isNativePassthrough?.()
    || document.querySelector('.composer-ctx-menu, .page-ctx-menu')
    || (targetMode === 'touch' && String(window.getSelection?.()?.toString() || '').trim()),
  );
  let holdTimer = 0, active = false, mode = '', startX = 0, startY = 0, startVal = 0;
  let lastMoveY = 0, lastMoveAt = 0, lastDetentIdx = -1, lastSoundAt = 0, hitEdgeFlag = 0, suppressUntil = 0;
  let hudEl = null, releaseExclusive = null;

  const updateHud = (t) => {
    if (!hudEl?.isConnected) {
      hudEl = el('div', 'composer-opacity-hud'); hudEl.hidden = true; hudEl.setAttribute('aria-live', 'polite');
      const bar = el('span', 'coh-track'); bar.appendChild(el('span', 'coh-fill'));
      hudEl.append(el('span', 'coh-label', '透光度'), el('span', 'coh-val', '0%'), bar);
      document.body.appendChild(hudEl);
    }
    cancelAnimatedClose(hudEl); hudEl.hidden = false;
    const pct = Math.round(t * 100);
    const valEl = hudEl.querySelector('.coh-val'), fillEl = hudEl.querySelector('.coh-fill');
    if (valEl) valEl.textContent = `${pct}%`;
    if (fillEl) fillEl.style.width = `${pct}%`;
    const rect = composer.getBoundingClientRect(), barEl = $('bgAgentsBar');
    const barRect = (barEl && !barEl.hidden && barEl.offsetHeight > 0) ? barEl.getBoundingClientRect() : null;
    const halfW = (hudEl.offsetWidth || 160) / 2;
    hudEl.style.left = `${Math.round(Math.min(window.innerWidth - halfW - 12, Math.max(halfW + 12, rect.left + rect.width / 2)))}px`;
    hudEl.style.top = `${Math.round(Math.max(12, (barRect ? Math.min(rect.top, barRect.top) : rect.top) - (hudEl.offsetHeight || barRect?.height || 30) - 8))}px`;
  };
  const clearTimer = () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; } };
  const detach = () => {
    document.removeEventListener('mousemove', onMouseMove, true); document.removeEventListener('mouseup', onEnd, true);
    document.removeEventListener('touchmove', onTouchMove, true); document.removeEventListener('touchend', onEnd, true); document.removeEventListener('touchcancel', onEnd, true);
  };
  const activate = () => {
    if (isBlockedByHigherGesture(mode)) { onEnd(); return; }
    active = true; releaseExclusive = releaseExclusive || window.AgyTouch?.claimExclusiveGesture?.() || null;
    startVal = typeof normalizeComposerTransparency === 'function' ? normalizeComposerTransparency(UI.composerTransparency) : (Number(UI.composerTransparency) || 0);
    lastMoveY = startY; lastMoveAt = performance.now(); lastDetentIdx = Math.round(startVal / DETENT_STEP);
    hitEdgeFlag = startVal <= 0 ? -1 : (startVal >= 1 ? 1 : 0); suppressUntil = Date.now() + 1200;
    composer.classList.add('is-opacity-adjusting'); document.documentElement.classList.add('is-composer-opacity-dragging');
    try { const inp = $('input'); if (inp && document.activeElement === inp) inp.blur(); window.getSelection?.()?.removeAllRanges?.(); } catch { /* ignore */ }
    try { navigator.vibrate?.(16); } catch { /* ignore */ }
    playGearDetentSound?.(0.45, false); updateHud(startVal);
  };
  const handleDragY = (clientY) => {
    const now = performance.now(), speedRatio = Math.min(1, (Math.abs(clientY - lastMoveY) / (Math.max(8, now - lastMoveAt) / 1000)) / 680);
    lastMoveY = clientY; lastMoveAt = now;
    const next = Math.round(Math.min(1, Math.max(0, startVal + (startY - clientY) / DRAG_SPAN_PX)) * 100) / 100;
    if (next !== UI.composerTransparency) { UI.composerTransparency = next; applyComposerTransparency?.(); }
    updateHud(next);
    const detentIdx = Math.round(next / DETENT_STEP), isEdge = next <= 0 || next >= 1;
    if (detentIdx !== lastDetentIdx) {
      lastDetentIdx = detentIdx;
      if (now - lastSoundAt >= Math.round(52 - speedRatio * 28)) { lastSoundAt = now; playGearDetentSound?.(speedRatio, isEdge); if (mode === 'touch') try { navigator.vibrate?.(isEdge ? 14 : 4); } catch { /* ignore */ } }
      hitEdgeFlag = next <= 0 ? -1 : (next >= 1 ? 1 : 0);
    } else if ((next <= 0 && hitEdgeFlag !== -1) || (next >= 1 && hitEdgeFlag !== 1)) {
      hitEdgeFlag = next <= 0 ? -1 : 1;
      if (now - lastSoundAt >= 80) { lastSoundAt = now; playGearDetentSound?.(0.2, true); try { navigator.vibrate?.(14); } catch { /* ignore */ } }
    }
  };
  function onMouseMove(e) { if (!active) { if (holdTimer && Math.hypot(e.clientX - startX, e.clientY - startY) > MOVE_CANCEL_PX) { clearTimer(); detach(); } return; } if (!(e.buttons & 1)) { onEnd(); return; } e.preventDefault(); handleDragY(e.clientY); }
  function onTouchMove(e) { const t = e.touches?.[0]; if (!t) return; if (!active) { if (isBlockedByHigherGesture('touch') || (holdTimer && Math.hypot(t.clientX - startX, t.clientY - startY) > MOVE_CANCEL_PX)) { clearTimer(); detach(); } return; } if (e.cancelable) e.preventDefault(); handleDragY(t.clientY); }
  function onEnd() {
    const was = active; clearTimer(); detach(); active = false; mode = '';
    composer.classList.remove('is-opacity-adjusting'); document.documentElement.classList.remove('is-composer-opacity-dragging');
    if (releaseExclusive) { releaseExclusive(260); releaseExclusive = null; }
    if (was) {
      suppressUntil = Date.now() + 420; saveUI?.();
      if (hudEl && !hudEl.hidden) animateOutAndHide(hudEl, 135);
    }
  }
  composer.addEventListener('click', (e) => { if (Date.now() < suppressUntil) { e.preventDefault(); e.stopPropagation(); } }, true);
  composer.addEventListener('contextmenu', (e) => { if (active || Date.now() < suppressUntil) { e.preventDefault(); e.stopPropagation(); } }, true);
  const startHold = (nextMode, x, y, tgt) => {
    if (tgt?.closest(IGNORE_SEL) || (nextMode === 'mouse' ? document.querySelector('.composer-ctx-menu, .page-ctx-menu') : isBlockedByHigherGesture('touch'))) return;
    clearTimer(); detach(); mode = nextMode; startX = x; startY = y;
    try { ensureUiAudioCtx?.(); } catch { /* ignore */ }
    if (nextMode === 'mouse') { document.addEventListener('mousemove', onMouseMove, true); document.addEventListener('mouseup', onEnd, true); }
    else { document.addEventListener('touchmove', onTouchMove, { capture: true, passive: false }); document.addEventListener('touchend', onEnd, true); document.addEventListener('touchcancel', onEnd, true); }
    holdTimer = setTimeout(() => { holdTimer = 0; if (mode === nextMode) activate(); }, HOLD_MS);
  };
  composer.addEventListener('mousedown', (e) => { if (e.button === 0) startHold('mouse', e.clientX, e.clientY, e.target?.nodeType === 1 ? e.target : null); });
  composer.addEventListener('touchstart', (e) => { if (e.touches?.length === 1) startHold('touch', e.touches[0].clientX, e.touches[0].clientY, e.target?.nodeType === 1 ? e.target : null); }, { passive: true });
}
initComposerOpacityGesture();

Object.defineProperty(window, 'liveStatusEl', { get: () => liveStatusEl, set: (v) => { liveStatusEl = v; }, configurable: true });
Object.defineProperty(window, 'liveStatusState', { get: () => liveStatusState, set: (v) => { liveStatusState = v; }, configurable: true });
Object.assign(window, {
  WORK_MODE_META, BUILTIN_SLASH, renderWorkModeRow, renderQueueBar, openGoalReplaceModal, renderGoalBar,
  setWorkMode, togglePlanWorkMode, fmtTimerCountdown, formatQueueWaitingText, syncQueueCountdownTimer,
  closeStepsDock, renderStepsDock, runBuiltinSlash, cmdName, showSlash, showAtMenu, hideSlash, pickSlash, moveSlash,
});
