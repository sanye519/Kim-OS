import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DomIcon } from '../shared/icons.jsx';

const BTW_MODEL_KEY = 'agy.btw.model.v2';
const LEGACY_BTW_MODEL_KEY = 'agy.btw.model.v1';
let activeFetchCtrl = null;
let activeBtwId = '';
let hostContainer = null;
let hostRoot = null;
let draftText = '';
const items = [];
const listeners = new Set();
let version = 0;
const notify = () => { version += 1; for (const fn of listeners) fn(version); };

const isKimiHarnessModel = (id) => String(id || '').trim().startsWith('custom:');
const isKimiHarnessGroup = (g) => Boolean(g?.custom || isKimiHarnessModel(g?.base || g?.modelId || g?.id));
const harnessOfModelId = (id) => (isKimiHarnessModel(id) ? 'kimi' : 'agy');
const harnessOfGroup = (g) => (isKimiHarnessGroup(g) ? 'kimi' : 'agy');

function resolveMainHarness() {
  const curId = String(S?.modelId || S?.base || '').trim();
  if (curId) return harnessOfModelId(curId);
  const curSess = Array.isArray(window.lastSessions) ? window.lastSessions.find((x) => x && x.id === S?.sid) : null;
  if (curSess?.activeHarness) return curSess.activeHarness === 'kimi' ? 'kimi' : 'agy';
  if (curSess?.model) return harnessOfModelId(curSess.model);
  return harnessOfModelId(S?.serverSettings?.defaultModel || '');
}

const selectedByHarness = (() => {
  const empty = { agy: { id: '', effort: '' }, kimi: { id: '', effort: '' } };
  const normSlot = (v, expectedHarness) => {
    const id = String(v?.id || '').trim();
    if (!id || harnessOfModelId(id) !== expectedHarness) return { id: '', effort: '' };
    return { id, effort: String(v?.effort || '').trim() };
  };
  try {
    const rawV2 = String(localStorage.getItem(BTW_MODEL_KEY) || '').trim();
    if (rawV2.startsWith('{')) {
      const p = JSON.parse(rawV2);
      return { agy: normSlot(p?.agy, 'agy'), kimi: normSlot(p?.kimi, 'kimi') };
    }
    const rawV1 = String(localStorage.getItem(LEGACY_BTW_MODEL_KEY) || '').trim();
    if (!rawV1) return empty;
    const p1 = rawV1.startsWith('{') ? JSON.parse(rawV1) : { id: rawV1, effort: '' };
    const id1 = String(p1?.id || '').trim();
    if (!id1) return empty;
    const h = harnessOfModelId(id1);
    empty[h] = { id: id1, effort: String(p1?.effort || '').trim() };
    return empty;
  } catch { return empty; }
})();

function saveSelectedModel(harness, nextId, nextEffort = '') {
  const h = harness === 'kimi' ? 'kimi' : 'agy';
  const cleanId = String(nextId || '').trim();
  if (cleanId && harnessOfModelId(cleanId) !== h) return;
  selectedByHarness[h] = cleanId
    ? { id: cleanId, effort: String(nextEffort || '').trim() }
    : { id: '', effort: '' };
  try {
    if (!selectedByHarness.agy.id && !selectedByHarness.kimi.id) localStorage.removeItem(BTW_MODEL_KEY);
    else localStorage.setItem(BTW_MODEL_KEY, JSON.stringify(selectedByHarness));
  } catch { /* ignore */ }
  notify();
}

function findModelEntry(modelId, preferredEffort = '', preferLow = false, requiredHarness = '') {
  const id = String(modelId || '').trim(); if (!id) return null;
  const pref = String(preferredEffort || '').trim();
  for (const g of (Array.isArray(S?.bases) ? S.bases : [])) {
    if (requiredHarness && harnessOfGroup(g) !== requiredHarness) continue;
    const effs = g?.efforts || [];
    if (g?.base === id || g?.modelId === id || g?.id === id || effs.some((e) => e?.id === id)) {
      const eff = (pref ? effs.find((e) => e?.effort === pref && e?.id) : null)
        || (preferLow ? (effs.find((e) => e?.effort === 'low' && e?.id) || effs.find((e) => e?.effort === 'minimal' && e?.id) || effs.find((e) => e?.effort === 'medium' && e?.id)) : null)
        || effs.find((e) => e?.id === id)
        || effs.find((e) => e?.effort === g.defaultEffort && e?.id)
        || effs.find((e) => e?.effort === 'medium' && e?.id)
        || effs[0] || null;
      return { group: g, effort: eff?.effort || '', id: eff?.id || g.base };
    }
  }
  return null;
}

function resolveEffectiveModel() {
  const mainHarness = resolveMainHarness();
  const slot = selectedByHarness[mainHarness] || { id: '', effort: '' };
  if (slot.id && harnessOfModelId(slot.id) === mainHarness) {
    const hit = findModelEntry(slot.id, slot.effort, !slot.effort, mainHarness);
    if (hit) return { id: hit.id, base: hit.group.base, effort: hit.effort, label: hit.group.name, group: hit.group, isFollow: false, harness: mainHarness };
  }
  const curId = String(S?.modelId || '').trim();
  const curHit = findModelEntry(curId, 'low', true, mainHarness);
  if (curHit) {
    return { id: curHit.id, base: curHit.group.base, effort: curHit.effort, label: curHit.group.name, group: curHit.group, isFollow: true, harness: mainHarness };
  }
  const fallbackGroup = (Array.isArray(S?.bases) ? S.bases : []).find((g) => harnessOfGroup(g) === mainHarness) || null;
  if (fallbackGroup) {
    const fbHit = findModelEntry(fallbackGroup.base, 'low', true, mainHarness);
    if (fbHit) return { id: fbHit.id, base: fbHit.group.base, effort: fbHit.effort, label: fbHit.group.name, group: fbHit.group, isFollow: true, harness: mainHarness };
  }
  return {
    id: harnessOfModelId(curId) === mainHarness ? curId : '',
    base: '',
    effort: '',
    label: curId ? curId.split(':').pop() || curId : '默认模型',
    group: null,
    isFollow: true,
    harness: mainHarness,
  };
}

const effortLabel = (eff) => (eff ? (window.AgyCore?.meta?.EFFORT_LABEL?.[eff] || eff) : '');
const isRunning = () => items.some((x) => x.status === 'running');

function openBtwModelMenu(btn) {
  if (typeof openModelEffortMenu !== 'function') return;
  const tt = (k, fb) => (window.AgyI18n ? window.AgyI18n.t(k, fb) : fb);
  const mainHarness = resolveMainHarness();
  const sameHarness = (g) => harnessOfGroup(g) === mainHarness;
  const modalTitle = mainHarness === 'kimi' ? '旁路模型 · Kimi Code' : '旁路模型 · Antigravity';
  const getSel = () => { const c = resolveEffectiveModel(); return { base: c.base, effort: c.effort }; };
  const pick = (group, chosenEffort) => {
    if (!group || harnessOfGroup(group) !== mainHarness) return;
    const effs = Array.isArray(group.efforts) ? group.efforts : [];
    const cur = resolveEffectiveModel();
    const obj = (chosenEffort ? effs.find((e) => e?.effort === chosenEffort && e?.id) : null)
      || effs.find((e) => e?.effort === 'low' && e?.id) || effs.find((e) => e?.effort === 'minimal' && e?.id) || effs.find((e) => e?.effort === 'medium' && e?.id)
      || (group.defaultEffort ? effs.find((e) => e?.effort === group.defaultEffort && e?.id) : null)
      || (cur.base === group.base && cur.effort ? effs.find((e) => e?.effort === cur.effort && e?.id) : null) || effs.find((e) => e?.id);
    saveSelectedModel(mainHarness, obj?.id || group.base || '', obj?.effort || '');
  };
  openModelEffortMenu(btn, {
    title: modalTitle,
    filterGroup: sameHarness,
    getSelection: getSel,
    onPick: pick,
    onMoreModels: () => typeof openModelSwitchModal === 'function' && openModelSwitchModal({
      title: modalTitle,
      filterGroup: sameHarness,
      getSelection: getSel,
      onPick: (g) => pick(g, null),
    }),
    leadingRows: (menu, done) => {
      const slot = selectedByHarness[mainHarness] || { id: '' };
      const followHit = findModelEntry(S?.modelId || '', 'low', true, mainHarness);
      const row = el('button', 'kmenu-row' + (!slot.id ? ' on' : ''));
      row.type = 'button';
      if (followHit?.group && window.vendorIconEl) row.appendChild(window.vendorIconEl(followHit.group, 'km-vendor-ico'));
      const main = el('span', 'km-main');
      main.appendChild(el('span', 'km-title', tt('model.followMain', '跟随当前对话')));
      row.appendChild(main);
      if (!slot.id && window.kimiIcon) { const chk = window.kimiIcon('check', 'km-active-chk'); chk.style.color = 'var(--accent)'; row.appendChild(chk); }
      row.addEventListener('click', (ev) => { ev.stopPropagation(); saveSelectedModel(mainHarness, ''); done(); });
      menu.append(row, el('div', 'kmenu-sep'));
    },
  });
}

function formatMeta(it) {
  const parts = [];
  if (it.modelName) parts.push(it.modelName);
  if (it.status === 'running') parts.push('回答中…');
  else if (it.elapsedMs) parts.push(`${(it.elapsedMs / 1000).toFixed(1)}s`);
  if (it.usage) {
    const inTok = Number(it.usage.inputTokens || 0) + Number(it.usage.cachedReadTokens || 0) + Number(it.usage.cachedWriteTokens || 0);
    const outTok = window.AgyCore?.normalize?.reportedGenerationTokens
      ? window.AgyCore.normalize.reportedGenerationTokens(it.usage)
      : Number(it.usage.outputTokens || 0);
    const total = (inTok + outTok) || Number(it.usage.totalTokens || 0);
    if (total > 0) parts.push(`${total} tok（入 ${inTok} / 出 ${outTok}）`);
  }
  return parts.join(' · ');
}

function BtwPanel({ focusTrigger }) {
  const [, setVer] = useState(version);
  const [copiedId, setCopiedId] = useState('');
  const threadRef = useRef(null);
  const taRef = useRef(null);

  useEffect(() => { listeners.add(setVer); return () => { listeners.delete(setVer); }; }, []);
  useEffect(() => { if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight; }, [version, items.length]);
  useEffect(() => {
    const ta = taRef.current; if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(120, Math.max(40, ta.scrollHeight)) + 'px';
  }, [draftText, version]);
  useEffect(() => {
    if (!focusTrigger) return;
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      // 手机端打开已有历史问答的旁路面板时默认以阅读为主，不自动弹起软键盘；空白新提问时正常聚焦。
      const browsingHistory = items.length > 0 && !String(ta.value || '').trim();
      if (browsingHistory && window.isTouchSoftKeyboardDevice?.()) return;
      try { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* ignore */ }
    });
  }, [focusTrigger]);

  const eff = resolveEffectiveModel();
  const running = isRunning();
  const hasText = Boolean(draftText.trim());
  const effText = eff.effort ? ` · ${effortLabel(eff.effort)}` : '';
  const submit = () => {
    if (running) { cancelCurrent(); return; }
    const q = draftText.trim();
    if (!q) return;
    draftText = ''; notify();
    ask(q, { openPanel: false });
  };
  const copyAns = async (it) => {
    try {
      let ok = false;
      const rich = typeof buildMarkdownImageRichCopy === 'function' ? await buildMarkdownImageRichCopy(it.text) : null;
      if (rich?.html && typeof copyRichClipboardPayload === 'function') ok = Boolean((await copyRichClipboardPayload(rich)).ok);
      if (!ok) ok = typeof copyTextSafe === 'function' ? await copyTextSafe(it.text) : false;
      if (!ok) { toast('复制失败，请手动选中复制', { tone: 'err' }); return; }
      setCopiedId(it.id); setTimeout(() => setCopiedId((c) => (c === it.id ? '' : c)), 1200);
    } catch { toast('复制失败，请手动选中复制', { tone: 'err' }); }
  };

  return (
    <div className="rp-btw">
      <div className="rp-btw-bar" hidden={!items.length}>
        <button type="button" className="rp-btw-clear" hidden={!items.length} onClick={() => { cancelCurrent(); items.length = 0; notify(); }}>清空</button>
      </div>
      <div ref={threadRef} className="rp-btw-thread">
        {items.map((it) => {
          const isErr = it.status === 'error';
          const isWait = !it.text && it.status === 'running';
          return (
            <div key={it.id} className="rp-btw-turn">
              <div className="rp-btw-q">{it.question || ''}</div>
              {isErr ? <div className="rp-btw-a md is-err">{it.error || '旁路失败'}</div>
                : isWait ? <div className="rp-btw-a md is-wait">思考中…</div>
                  : typeof md === 'function' ? <div className="rp-btw-a md" dangerouslySetInnerHTML={{ __html: md(it.text || '') }} />
                    : <div className="rp-btw-a md">{it.text || ''}</div>}
              <div className="rp-btw-meta">
                <span className="rp-btw-st">{formatMeta(it)}</span>
                {it.text && it.status !== 'running' && (
                  <button type="button" className="rp-btw-act" onClick={() => copyAns(it)}>{copiedId === it.id ? '已复制' : '复制'}</button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="rp-btw-composer">
        <textarea
          ref={taRef}
          className="rp-btw-input"
          rows={2}
          spellCheck={false}
          aria-label="旁路输入框"
          value={draftText}
          onChange={(e) => { draftText = e.target.value; notify(); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!running) submit(); } }}
        />
        <div className="rp-btw-comp-foot">
          <button
            type="button"
            className="rp-btw-model-btn"
            title={eff.isFollow ? `${window.AgyI18n ? window.AgyI18n.t('model.followMain', '当前跟随主对话模型') : '当前跟随主对话模型'}：${eff.label}${effText}` : `${window.AgyI18n ? window.AgyI18n.t('model.btwTitle', '旁路模型') : '旁路模型'}：${eff.label}${effText}`}
            onClick={(e) => { e.stopPropagation(); openBtwModelMenu(e.currentTarget); }}
          >
            <span className="rp-btw-model-logo"><DomIcon render={() => (eff.group && window.vendorIconEl ? window.vendorIconEl(eff.group) : null)} deps={[eff.id]} /></span>
            <span className="rp-btw-model-lbl">{eff.label}</span>
            {eff.effort && <span className="rp-btw-model-effort">{effortLabel(eff.effort)}</span>}
            <span className="rp-btw-model-caret">
              <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5" /></svg>
            </span>
          </button>
          <button
            type="button"
            className={`rp-btw-send${running ? ' is-stop' : (hasText ? ' ready' : '')}`}
            title={running ? '停止' : '提问'}
            aria-label={running ? '停止' : '提问'}
            disabled={!running && !hasText}
            onClick={submit}
          >
            {window.kimiIcon ? <DomIcon render={() => window.kimiIcon(running ? 'stop' : 'send')} deps={[running]} /> : (running ? '■' : '↑')}
          </button>
        </div>
      </div>
    </div>
  );
}

let focusSeq = 0;
function renderPanel(container, { focusInput = false } = {}) {
  if (!container) return;
  if (hostContainer !== container || !hostRoot) {
    hostContainer = container;
    hostRoot = createRoot(container);
  }
  if (focusInput) focusSeq += 1;
  hostRoot.render(<BtwPanel focusTrigger={focusSeq} />);
}

function cancelCurrent() {
  const id = activeBtwId; activeBtwId = '';
  if (activeFetchCtrl) { try { activeFetchCtrl.abort(); } catch { /* ignore */ } activeFetchCtrl = null; }
  if (id) api('/api/btw/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ btwId: id }) }).catch(() => {});
  let changed = false;
  for (const it of items) { if (it.status === 'running') { it.status = 'done'; if (!it.text) it.text = '已停止此次旁路。'; changed = true; } }
  if (changed) { notify(); if (typeof renderRpTabBar === 'function') renderRpTabBar(); }
}

function isDockedInRightPanel() {
  if (typeof isMobile === 'function' && isMobile()) return false;
  const rp = $('rightPanel');
  if (!rp || rp.hidden || rp.classList.contains('is-closing')) return false;
  if (typeof rightPeekActive !== 'undefined' && rightPeekActive) return false;
  return Array.isArray(S?.rpTabs) && S.rpTabs.some((t) => t && t.kind === 'btw');
}

function open({ focusInput = true } = {}) {
  if (isDockedInRightPanel() && typeof openRightPanel === 'function') openRightPanel('btw');
  else if (typeof openRightCenterModal === 'function') {
    if (typeof rightPeekActive !== 'undefined' && rightPeekActive && typeof closeRightPanel === 'function') closeRightPanel({ immediate: true });
    openRightCenterModal('btw');
  } else if (typeof openRightPanel === 'function') openRightPanel('btw');
  if (focusInput) { focusSeq += 1; notify(); }
}

function openWithQuote(snippet) {
  const clean = String(snippet || '').trim();
  if (clean) {
    const quoted = clean.split(/\r?\n/).map((line) => `> ${line}`).join('\n') + '\n\n';
    draftText = draftText.trim() ? `${draftText.replace(/\s+$/, '')}\n\n${quoted}` : quoted;
  }
  open({ focusInput: true });
}

async function ask(question, { openPanel = true } = {}) {
  const cleanQ = String(question || '').trim();
  if (openPanel) open({ focusInput: !cleanQ });
  if (!cleanQ) return;
  cancelCurrent();
  const ac = new AbortController();
  activeFetchCtrl = ac;
  const effModel = resolveEffectiveModel();
  const entry = { id: 'local_' + Date.now().toString(36), question: cleanQ, text: '', modelName: effModel.label || '', status: 'running', error: '', elapsedMs: 0 };
  items.push(entry);
  if (items.length > 20) items.shift();
  notify();
  if (typeof renderRpTabBar === 'function') renderRpTabBar();
  try {
    const targetCwd = (typeof activeWorkspaceCwd === 'function' ? activeWorkspaceCwd() : '') || S.draftCwd || S.cwd || '';
    const res = await fetch('/api/btw', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ sessionId: S.sid || '', harness: effModel.harness || '', cwd: targetCwd, question: cleanQ, model: effModel.id || '', effort: effModel.effort || '', stream: true }),
      signal: ac.signal,
    });
    if (!res.ok) { let msg = `请求失败 (${res.status})`; try { const j = await res.json(); if (j?.error) msg = j.error; } catch { /* ignore */ } throw new Error(msg); }
    const reader = res.body?.getReader?.();
    if (!reader) { const j = await res.json(); entry.text = j?.text || ''; entry.elapsedMs = Number(j?.elapsedMs || 0); entry.status = 'done'; notify(); return; }
    const dec = new TextDecoder('utf-8'); let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done || activeFetchCtrl !== ac) break;
      buf += dec.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, sep); buf = buf.slice(sep + 2);
        for (const line of block.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim(); if (!raw) continue;
          let ev = null; try { ev = JSON.parse(raw); } catch { continue; }
          if (!ev) continue;
          if (ev.t === 'start') activeBtwId = ev.btwId || '';
          else if (ev.t === 'chunk' && ev.text) { entry.text += ev.text; notify(); }
          else if (ev.t === 'done') { if (ev.text && !entry.text) entry.text = ev.text; entry.elapsedMs = Number(ev.elapsedMs || 0); if (ev.usage) entry.usage = ev.usage; entry.status = 'done'; activeBtwId = ''; notify(); }
          else if (ev.t === 'error') { entry.status = 'error'; entry.error = ev.error || '旁路失败'; activeBtwId = ''; notify(); }
        }
      }
    }
    if (entry.status === 'running') { entry.status = 'done'; notify(); }
  } catch (e) {
    if (ac.signal.aborted) return;
    entry.status = 'error'; entry.error = e?.message || '旁路失败'; activeBtwId = ''; notify();
  } finally {
    if (activeFetchCtrl === ac) activeFetchCtrl = null;
    if (typeof renderRpTabBar === 'function') renderRpTabBar();
  }
}

window.AgyBtw = { open, openWithQuote, ask, cancel: cancelCurrent, onSessionSwitch: () => { cancelCurrent(); items.length = 0; notify(); }, renderPanel, syncModelUI: notify, isRunning };
