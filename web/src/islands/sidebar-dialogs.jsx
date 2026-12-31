import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { unmountLater } from '../shared/hosts.js';
import { KIcon } from '../shared/icons.jsx';
import { SelectPicker } from '../shared/select-picker.jsx';

const EMOJI_RECENT_KEY = 'agy.emoji.recent.v1';
const EMOJI_GROUPS = [
  { name: '常用开发', items: [['🚀', 'rocket 火箭 发布 上线'], ['💻', 'code 电脑 代码 开发'], ['🐛', 'bug 虫 调试'], ['✨', 'spark 亮点 新功能'], ['🔥', 'fire 热门 紧急'], ['🎯', 'target 目标 精准'], ['📝', 'note 笔记 文档'], ['🧪', 'test 测试 实验'], ['🛠️', 'tool 工具 修复'], ['📦', 'pkg 打包 仓库'], ['🔍', 'search 搜索 排查'], ['⚡', 'bolt 性能 快速'], ['🤖', 'bot agent 智能体'], ['🧠', 'brain 思考 架构'], ['📁', 'folder 项目 目录'], ['🎨', 'design 设计 界面']] },
  { name: '表情与手势', items: [['😀', 'smile 开心'], ['😄', 'grin 笑'], ['😎', 'cool 酷'], ['🤔', 'think 思考'], ['🥳', 'party 庆祝'], ['🤯', 'mindblown 震撼'], ['🫡', 'salute 收到 致敬'], ['👍', 'thumbsup 赞 好'], ['👏', 'clap 鼓掌'], ['🙌', 'hands 成功'], ['🤝', 'handshake 合作'], ['🙏', 'pray 拜托 感谢'], ['💪', 'strong 力量 加油'], ['👀', 'eyes 查看 关注'], ['🫶', 'love 喜欢'], ['🤖', 'robot 机器人']] },
  { name: '符号与状态', items: [['✅', 'check 完成 对勾'], ['❗', 'alert 警告 重要'], ['❓', 'question 疑问'], ['⭐', 'star 星星 重点'], ['🌟', 'glow 闪亮'], ['💡', 'idea 灵感 想法'], ['📌', 'pin 置顶 固定'], ['🔖', 'bookmark 书签 标记'], ['🔒', 'lock 安全 锁定'], ['🔑', 'key 密钥 权限'], ['⚙️', 'gear 设置 配置'], ['🔗', 'link 链接'], ['♻️', 'recycle 重构 优化'], ['🚩', 'flag 标志 里程碑'], ['🔔', 'bell 通知 提醒'], ['🏁', 'finish 终点 完成']] },
  { name: '物品与工作', items: [['🧩', 'puzzle 插件 模块'], ['🕹️', 'game 游戏 交互'], ['🏗️', 'build 构建 基建'], ['📊', 'chart 数据 图表'], ['📈', 'trend 增长 指标'], ['🗂️', 'files 归档 分类'], ['🗄️', 'archive 存储 仓库'], ['📚', 'docs 文档 学习'], ['🔬', 'microscope 分析 深入'], ['🔭', 'telescope 探索 规划'], ['🧭', 'compass 指南 导航'], ['🧰', 'toolbox 工具箱'], ['🖥️', 'desktop 桌面'], ['📱', 'mobile 手机 移动'], ['⌨️', 'keyboard 键盘 快捷'], ['📡', 'signal 网络 通信']] },
  { name: '自然与能量', items: [['🌐', 'web 网页 全球'], ['🌙', 'moon 月亮 暗色'], ['☀️', 'sun 太阳 亮色'], ['🌈', 'rainbow 彩虹 色彩'], ['🌊', 'wave 波浪 流动'], ['🌀', 'cyclone 循环'], ['❄️', 'snow 雪花 冷静'], ['🌱', 'seed 成长 新芽'], ['🌲', 'tree 常青'], ['🌸', 'flower 樱花'], ['🍀', 'clover 幸运'], ['💎', 'gem 精品 核心'], ['🪐', 'planet 宇宙'], ['🌠', 'meteor 流星'], ['🔮', 'crystal 预测'], ['🫧', 'bubble 气泡']] },
  { name: '美食与日常', items: [['☕', 'coffee 咖啡 提神'], ['🍵', 'tea 茶 休息'], ['🧋', 'boba 奶茶'], ['🍕', 'pizza 披萨'], ['🍔', 'burger 汉堡'], ['🍜', 'ramen 面'], ['🍰', 'cake 蛋糕'], ['🍪', 'cookie 饼干'], ['🍎', 'apple 苹果'], ['🍉', 'watermelon 西瓜'], ['🎵', 'music 音乐'], ['🎧', 'headphone 耳机'], ['🏠', 'home 主页'], ['🚗', 'car 出行'], ['✈️', 'plane 飞行'], ['🏆', 'trophy 奖杯 冠军']] },
];
const ALL_EMOJIS = EMOJI_GROUPS.flatMap((g) => g.items.map((x) => x[0]));

const readRecentEmojis = () => { try { const a = JSON.parse(localStorage.getItem(EMOJI_RECENT_KEY) || '[]'); return Array.isArray(a) ? a.slice(0, 8) : []; } catch { return []; } };
const saveRecentEmoji = (em) => { if (!em) return; try { localStorage.setItem(EMOJI_RECENT_KEY, JSON.stringify([em, ...readRecentEmojis().filter((x) => x !== em)].slice(0, 8))); } catch { /* ignore */ } };

let openCtxEl = null;
let openCtxAnchorEl = null;
let openCtxRoot = null;

function onCtxOutside(e) { if (openCtxEl && !openCtxEl.contains(e.target)) closeSessionMenu(); }

function closeSessionMenu() {
  if (openCtxEl) {
    const closing = openCtxEl;
    const r = openCtxRoot;
    openCtxEl = null;
    openCtxRoot = null;
    animateOutAndRemove(closing, 135);
    if (r) setTimeout(() => { try { r.unmount(); } catch { /* ignore */ } }, 180);
  }
  if (openCtxAnchorEl) { openCtxAnchorEl.classList.remove('ctx-active'); openCtxAnchorEl = null; }
  document.removeEventListener('mousedown', onCtxOutside, true);
}

function positionFloatingBox(box, x, y) {
  if (!box || !box.isConnected) return;
  window.AgyUI.positionFloatingMenu(box, x, y, { defaultW: 204, defaultH: 0 });
  box.style.visibility = '';
}

function FloatingBoxHost({ box, x, y, slideMenu, children }) {
  useLayoutEffect(() => {
    if (openCtxEl !== box) return undefined;
    const syncPos = () => {
      if (openCtxEl !== box) return;
      positionFloatingBox(box, x, y);
    };
    syncPos();
    const rafId = requestAnimationFrame(syncPos);
    let ro = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(syncPos);
      ro.observe(box);
    }
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener('resize', syncPos, { passive: true });
      vv.addEventListener('scroll', syncPos, { passive: true });
    }
    window.addEventListener('resize', syncPos, { passive: true });
    if (slideMenu) {
      window.AgyTouch?.attachMenuSlideSelect?.(box, {
        getContainers: () => [openCtxEl],
        itemSelector: '.ctx-item:not(:disabled)',
        close: closeSessionMenu,
      });
    }
    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      if (vv) {
        vv.removeEventListener('resize', syncPos);
        vv.removeEventListener('scroll', syncPos);
      }
      window.removeEventListener('resize', syncPos);
    };
  }, [box, x, y, slideMenu]);
  return children;
}

function mountFloating(box, jsx, x, y, slideMenu = false) {
  box.style.visibility = 'hidden';
  box.style.left = '8px';
  box.style.top = '8px';
  document.body.appendChild(box);
  const root = createRoot(box);
  openCtxEl = box;
  openCtxRoot = root;
  const elNode = (
    <FloatingBoxHost box={box} x={x} y={y} slideMenu={slideMenu}>
      {jsx}
    </FloatingBoxHost>
  );
  try {
    flushSync(() => root.render(elNode));
  } catch {
    root.render(elNode);
  }
  setTimeout(() => document.addEventListener('mousedown', onCtxOutside, true), 0);
}

let dialogOverlaySeq = 0;
function mountDialog(cls, zone, renderContent, { onKey } = {}) {
  const bd = document.createElement('div');
  bd.className = 'confirm-backdrop';
  if (zone) bd.dataset.zone = zone;
  document.body.appendChild(bd);
  const root = createRoot(bd);
  const overlayId = `sidebar-dialog-${++dialogOverlaySeq}`;
  let closed = false;
  const close = (cb, opts = {}) => {
    if (closed) return;
    closed = true;
    window.closeMenu?.();
    window.AgyOverlayHistory?.remove?.(overlayId, { fromPopState: Boolean(opts?.fromPopState) });
    document.removeEventListener('keydown', keyHandler, true);
    if (typeof cb === 'function') cb();
    if (typeof animateOutAndRemove === 'function') animateOutAndRemove(bd, 150);
    else bd.remove();
    setTimeout(() => { try { root.unmount(); } catch { /* ignore */ } }, 180);
  };
  const keyHandler = (ev) => onKey?.(ev, close);
  window.AgyOverlayHistory?.push?.(overlayId, (opts) => {
    if (onKey) onKey({ key: 'Escape', stopPropagation() {}, preventDefault() {} }, (cb) => close(cb, opts));
    else close(null, opts);
  });
  document.addEventListener('keydown', keyHandler, true);
  bd.addEventListener('mousedown', (ev) => { if (ev.target === bd) onKey?.({ key: 'Escape', stopPropagation() {} }, close); });
  root.render(
    <div className={`confirm-dialog${cls ? ' ' + cls : ''}`} role="dialog" aria-modal="true">
      {renderContent(close)}
    </div>,
  );
  return { bd, close };
}

const DialogHead = ({ title, onClose, disabled }) => (
  <div className="confirm-hd">
    <h3 className="confirm-title">{title}</h3>
    <button type="button" className="confirm-close" disabled={disabled} onClick={onClose}>×</button>
  </div>
);

function EmojiPickerBody({ s }) {
  const [q, setQ] = useState('');
  const inpRef = useRef(null);
  useEffect(() => { requestAnimationFrame(() => window.focusIfDesktop?.(inpRef.current)); }, []);
  const choose = async (em) => {
    if (em) saveRecentEmoji(em);
    closeSessionMenu();
    await api('/api/session/' + s.id + '/emoji', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ emoji: em }) });
    await refreshSessions();
  };
  const query = q.trim().toLowerCase();
  const recent = query ? [] : readRecentEmojis();
  const groups = EMOJI_GROUPS
    .map((grp) => ({ ...grp, items: query ? grp.items.filter(([em, kw]) => em.includes(query) || kw.toLowerCase().includes(query) || grp.name.toLowerCase().includes(query)) : grp.items }))
    .filter((grp) => grp.items.length > 0);
  return (
    <>
      <div className="emoji-top">
        <input ref={inpRef} className="emoji-search" placeholder="搜索 Emoji…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="button" className="sval-sm" onClick={() => choose(ALL_EMOJIS[Math.floor(Math.random() * ALL_EMOJIS.length)])}>随机</button>
        {s.emoji && <button type="button" className="sval-sm danger" onClick={() => choose('')}>移除</button>}
      </div>
      <div className="emoji-groups">
        {recent.length > 0 && (
          <>
            <div className="emoji-cat">最近使用</div>
            <div className="emoji-grid">{recent.map((em) => <button key={`r-${em}`} type="button" className="emoji-btn" onClick={() => choose(em)}>{em}</button>)}</div>
          </>
        )}
        {groups.map((grp) => (
          <div key={grp.name} style={{ display: 'contents' }}>
            <div className="emoji-cat">{grp.name}</div>
            <div className="emoji-grid">{grp.items.map(([em], i) => <button key={`${grp.name}-${i}`} type="button" className="emoji-btn" onClick={() => choose(em)}>{em}</button>)}</div>
          </div>
        ))}
        {!groups.length && !recent.length && <div className="uload">没有匹配的 Emoji</div>}
      </div>
    </>
  );
}

function openEmojiPicker(s, x, y) {
  closeSessionMenu();
  const box = document.createElement('div');
  box.className = 'emoji-pop';
  mountFloating(box, <EmojiPickerBody s={s} />, x, y);
}

function openTextInputDialog({ title, placeholder = '', value = '', confirmText = '保存' }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (close, val) => { if (!settled) { settled = true; close(() => resolve(val)); } };
    function Body({ close }) {
      const [val, setVal] = useState(value);
      const ref = useRef(null);
      useEffect(() => { requestAnimationFrame(() => { ref.current?.focus(); ref.current?.select(); }); }, []);
      const submit = () => finish(close, val.trim() || null);
      return (
        <>
          <DialogHead title={title || '输入'} onClose={() => finish(close, null)} />
          <input ref={ref} className="set-input full" value={val} placeholder={placeholder} onChange={(e) => setVal(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); submit(); } }} />
          <div className="confirm-acts"><button type="button" className="confirm-primary" onClick={submit}>{confirmText}</button></div>
        </>
      );
    }
    mountDialog('', '', (close) => <Body close={close} />, { onKey: (ev, close) => { if (ev.key === 'Escape') { ev.stopPropagation(); finish(close, null); } } });
  });
}

function openWorkspaceFormDialog({ title, nameValue = '', pathValue = '', showPath = false, confirmText = '保存', onSave }) {
  function Body({ close }) {
    const [name, setName] = useState(nameValue);
    const [dirPath, setDirPath] = useState(pathValue);
    const [busy, setBusy] = useState(false);
    const nameRef = useRef(null);
    useEffect(() => { requestAnimationFrame(() => { nameRef.current?.focus(); nameRef.current?.select(); }); }, []);
    const save = async () => {
      if (busy) return;
      setBusy(true);
      try {
        const done = await onSave({ name: name.trim(), path: showPath ? dirPath.trim() : pathValue });
        if (done !== false) close(); else setBusy(false);
      } catch (e) { toast(e.message || '保存失败'); setBusy(false); }
    };
    const pick = async () => {
      try {
        const r = await api('/api/workspaces/pick', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ initial: dirPath.trim() }) });
        if (!r.cancelled && r.path) setDirPath(r.path);
      } catch (e) { toast(e.message); }
    };
    return (
      <div onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(); } }}>
        <DialogHead title={title} onClose={close} />
        <div className="set-hint">{showPath ? '显示名称（留空则显示文件夹名）' : '项目文件夹名称'}</div>
        <input ref={nameRef} className="set-input full" value={name} placeholder={showPath ? '输入项目显示名称' : '输入新的项目文件夹名称'} onChange={(e) => setName(e.target.value)} />
        {showPath && (
          <>
            <div className="set-hint">本地目录路径</div>
            <div className="proj-path-bar">
              <input className="set-input" value={dirPath} placeholder="输入或选择本地项目文件夹路径" onChange={(e) => setDirPath(e.target.value)} />
              <button type="button" className="sval-sm" onClick={pick}>浏览…</button>
            </div>
          </>
        )}
        <div className="confirm-acts">
          <button type="button" className="confirm-cancel" onClick={close}>取消</button>
          <button type="button" className="confirm-primary" disabled={busy} onClick={save}>{confirmText}</button>
        </div>
      </div>
    );
  }
  mountDialog('proj-dlg', '', (close) => <Body close={close} />, { onKey: (ev, close) => { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } } });
}

function getWorkspacePrefClient(cwd) {
  const k = normWsKey(cwd);
  return (k && S.serverSettings?.workspacePrefs && typeof S.serverSettings.workspacePrefs === 'object') ? (S.serverSettings.workspacePrefs[k] || null) : null;
}

function applyWorkspacePrefToComposer(cwd) {
  const pref = getWorkspacePrefClient(cwd);
  if (pref?.model && typeof syncModelFromId === 'function') syncModelFromId(pref.model, pref.thinking || undefined);
}

function openWorkspacePrefsDialog(cwd) {
  const k = normWsKey(cwd);
  if (!k) return;
  const disp = getWorkspaceDisplayName(cwd);
  const cur = getWorkspacePrefClient(cwd) || { model: '', thinking: '', systemPrompt: '', additionalDirs: [] };
  const initDirs = Array.isArray(cur.additionalDirs) ? cur.additionalDirs.filter((d) => d && normWsKey(d) !== k) : [];
  let flushFn = null;
  function Body({ close }) {
    const [model, setModel] = useState(String(cur.model || ''));
    const [rule, setRule] = useState(String(cur.systemPrompt || ''));
    const [extraDirs, setExtraDirs] = useState(initDirs);
    const [busy, setBusy] = useState(false);
    const saveTimer = useRef(null);
    const buildEntry = (m, r, dirs) => ({
      model: String(m || '').trim(),
      thinking: '',
      systemPrompt: String(r || '').trim().slice(0, 4000),
      additionalDirs: Array.isArray(dirs) ? dirs.filter((d) => d && normWsKey(d) !== k) : [],
    });
    const lastSig = useRef(JSON.stringify(buildEntry(cur.model, cur.systemPrompt, initDirs)));
    const persist = async (nextEntry, { closeAfter = false, showToast = false } = {}) => {
      if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
      const sig = nextEntry ? JSON.stringify(nextEntry) : '__reset__';
      if (!closeAfter && sig === lastSig.current) return;
      if (closeAfter) setBusy(true);
      try {
        const nextPrefs = { ...(S.serverSettings?.workspacePrefs || {}) };
        const hasVal = Boolean(nextEntry && (nextEntry.model || nextEntry.systemPrompt || (nextEntry.additionalDirs && nextEntry.additionalDirs.length)));
        if (hasVal) nextPrefs[k] = nextEntry; else delete nextPrefs[k];
        const r = await api('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspacePrefs: nextPrefs }) });
        if (r?.settings) S.serverSettings = r.settings;
        lastSig.current = hasVal ? sig : JSON.stringify(buildEntry('', '', []));
        if (!S.sid && normWsKey(S.draftCwd) === k) applyWorkspacePrefToComposer(cwd);
        if (showToast) toast(hasVal ? `已保存「${disp}」项目偏好` : `已恢复「${disp}」为全局默认`);
        if (closeAfter) close();
      } catch (e) { toast(e?.message || '保存项目偏好失败'); setBusy(false); }
    };
    flushFn = () => persist(buildEntry(model, rule, extraDirs));
    const addExtraDir = (rawDir) => {
      const clean = String(rawDir || '').trim();
      const dk = normWsKey(clean);
      if (!clean || !dk || dk === k) return;
      if (extraDirs.some((x) => normWsKey(x) === dk)) return;
      const next = [...extraDirs, clean].slice(0, 12);
      setExtraDirs(next);
      void persist(buildEntry(model, rule, next));
    };
    const removeExtraDir = (targetDir) => {
      const tk = normWsKey(targetDir);
      const next = extraDirs.filter((x) => normWsKey(x) !== tk);
      setExtraDirs(next);
      void persist(buildEntry(model, rule, next));
    };
    const pickExtraDir = async () => {
      try {
        const r = await api('/api/workspaces/pick', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ initial: cwd }) });
        if (!r.cancelled && r.path) addExtraDir(r.path);
      } catch (e) { toast(e?.message || '选择目录失败'); }
    };
    const models = [];
    const seen = new Set(['']);
    for (const m of (Array.isArray(S.models) ? S.models : [])) { const id = String(m?.id || '').trim(); if (id && !seen.has(id)) { seen.add(id); models.push({ id, name: m.name || id }); } }
    if (cur.model && !seen.has(cur.model)) models.push({ id: cur.model, name: cur.model });
    const otherWorkspaces = [];
    const seenWs = new Set([k, ...extraDirs.map(normWsKey)]);
    for (const w of [S.serverSettings?.cwd, ...(S.serverSettings?.workspaces || [])]) {
      const wk = normWsKey(w);
      if (!wk || seenWs.has(wk)) continue;
      seenWs.add(wk);
      otherWorkspaces.push({ cwd: w, label: getWorkspaceDisplayName(w) });
    }
    return (
      <>
        <DialogHead title={`项目偏好「${disp}」`} onClose={() => { void flushFn(); close(); }} />
        <div className="confirm-desc">为此项目设置专属默认模型、附加规则和同时挂载的其他目录；留空则使用全局设置。</div>
        <div className="ws-pref-field">
          <span className="ws-pref-label">默认模型</span>
          <SelectPicker
            className="confirm-input ws-pref-select agy-select-btn"
            ariaLabel="默认模型"
            value={model}
            options={[{ value: '', label: '跟随全局默认模型' }, ...models.map((m) => ({ value: m.id, label: m.name }))]}
            onChange={(v) => { setModel(v); void persist(buildEntry(v, rule, extraDirs)); }}
          />
        </div>
        <label className="ws-pref-field">
          <span className="ws-pref-label">项目附加规则（可选）</span>
          <textarea
            className="confirm-input ws-pref-textarea"
            rows={4}
            placeholder="例如：本项目使用 TypeScript + Vitest，回答尽量简洁，改完代码必须跑 npm test…"
            value={rule}
            onChange={(e) => {
              const v = e.target.value; setRule(v);
              if (saveTimer.current) clearTimeout(saveTimer.current);
              saveTimer.current = setTimeout(() => { void persist(buildEntry(model, v, extraDirs)); }, 450);
            }}
            onBlur={() => { void flushFn(); }}
          />
        </label>
        <div className="ws-pref-field">
          <span className="ws-pref-label">附加工作区目录（同时挂载读写，可选）</span>
          {extraDirs.length > 0 && (
            <div className="ws-pref-dirs-list">
              {extraDirs.map((dir) => (
                <span key={dir} className="ws-pref-dir-chip" title={dir}>
                  <span className="ws-pref-dir-name">{getWorkspaceDisplayName(dir)}</span>
                  <button type="button" className="ws-pref-dir-rm" aria-label={`移除 ${dir}`} onClick={() => removeExtraDir(dir)}>×</button>
                </span>
              ))}
            </div>
          )}
          <div className="ws-pref-dir-add">
            {otherWorkspaces.length > 0 && (
              <SelectPicker
                className="confirm-input ws-pref-select agy-select-btn"
                ariaLabel="选择已登记工作区挂载"
                value=""
                placeholder="＋ 挂载已登记工作区…"
                options={otherWorkspaces.map((w) => ({ value: w.cwd, label: w.label }))}
                onChange={(v) => { if (v) addExtraDir(v); }}
              />
            )}
            <button type="button" className="sval-sm" onClick={pickExtraDir}>浏览目录…</button>
          </div>
        </div>
        <div className="confirm-acts">
          <button type="button" className="confirm-cancel ws-pref-reset" disabled={busy} onClick={() => { void persist(null, { closeAfter: true, showToast: true }); }}>恢复全局</button>
        </div>
      </>
    );
  }
  mountDialog('ws-pref-dlg', 'purple', (close) => <Body close={close} />, { onKey: (ev, close) => { if (ev.key === 'Escape') { ev.stopPropagation(); void flushFn?.(); close(); } } });
}

async function removeWorkspaceFromSidebar(cwd) {
  const k = normWsKey(cwd); if (!k) return;
  const disp = getWorkspaceDisplayName(cwd);
  const nextWs = (S.serverSettings?.workspaces || []).filter((x) => normWsKey(x) !== k);
  const nextNames = { ...(S.serverSettings?.workspaceNames || {}) }; delete nextNames[k];
  const nextHidden = [...new Set([...(S.serverSettings?.hiddenWorkspaces || []).map(normWsKey), k])];
  const r = await api('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaces: nextWs, workspaceNames: nextNames, hiddenWorkspaces: nextHidden }) });
  if (r.settings) S.serverSettings = r.settings;
  if (normWsKey(S.draftCwd) === k) { S.draftCwd = ''; setWsName(S.currentTitle || '新会话'); }
  renderSessions(lastSessions);
  toast(`已移除「${disp}」（文件与会话已保留）`);
}

async function deleteWorkspacePermanently(cwd) {
  const k = normWsKey(cwd); if (!k) return;
  const disp = getWorkspaceDisplayName(cwd);
  const r = await api('/api/workspaces/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, confirm: true }) });
  if (r.settings) S.serverSettings = r.settings;
  const removedIds = Array.isArray(r.removedSessions) ? r.removedSessions : [];
  for (const id of removedIds) { try { clearDraftScope('s:' + id); } catch { /* ignore */ } }
  if (normWsKey(S.draftCwd) === k) S.draftCwd = S.serverSettings?.cwd || '';
  if (S.sid && removedIds.includes(S.sid)) reset(S.serverSettings?.cwd || '');
  else if (normWsKey(S.draftCwd) === k) setWsName(S.currentTitle || '新会话');
  await refreshSessions();
  if (typeof renderRightPanel === 'function' && S.rightTab === 'files' && $('rightPanel') && !$('rightPanel').hidden) renderRightPanel();
  toast(`已删除「${disp}」${removedIds.length ? `及 ${removedIds.length} 个关联会话` : ''}`);
}

async function archiveWorkspaceFromSidebar(cwd, { archiveSessions = false } = {}) {
  const k = normWsKey(cwd); if (!k) return null;
  const disp = getWorkspaceDisplayName(cwd);
  const r = await api('/api/workspaces/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, archived: true, archiveSessions: Boolean(archiveSessions) }) });
  if (r?.settings) S.serverSettings = r.settings;
  const archivedIds = Array.isArray(r?.archivedSessionIds) ? r.archivedSessionIds : [];
  const nextDef = S.serverSettings?.cwd || '';
  if (normWsKey(S.draftCwd) === k) S.draftCwd = normWsKey(nextDef) === k ? '' : nextDef;
  if (S.sid && archivedIds.includes(S.sid)) reset(S.draftCwd || '');
  else if (normWsKey(S.draftCwd) !== k && !S.sid) setWsName(S.currentTitle || '新会话', S.draftCwd);
  await refreshSessions();
  if (typeof settingsCtrl !== 'undefined' && settingsCtrl) { settingsCtrl.invalidateArchived?.(); settingsCtrl.refreshIfOpen?.('archived'); }
  toast(`已归档「${disp}」${archivedIds.length ? `及 ${archivedIds.length} 个会话` : ''}`);
  return r;
}

function openWorkspaceArchiveConfirmDialog(cwd, unarchivedCount) {
  const disp = getWorkspaceDisplayName(cwd);
  let busyRef = false;
  function Body({ close }) {
    const [mode, setMode] = useState('');
    const busy = Boolean(mode);
    busyRef = busy;
    const run = async (all, m) => {
      if (busy) return;
      setMode(m);
      try { await archiveWorkspaceFromSidebar(cwd, { archiveSessions: all }); setMode(''); busyRef = false; close(); }
      catch (e) { setMode(''); busyRef = false; toast(e?.message || '归档工作区失败'); }
    };
    return (
      <>
        <DialogHead title={`归档工作区「${disp}」`} onClose={() => !busy && close()} disabled={busy} />
        <div className="confirm-msg">{`当前工作区有 ${unarchivedCount} 个会话未归档，是否一并完成归档？`}</div>
        <div className="confirm-acts">
          <button type="button" className="confirm-cancel" disabled={busy} onClick={() => !busy && close()}>取消</button>
          <button type="button" className="confirm-cancel" disabled={busy} onClick={() => run(false, 'only')}>{mode === 'only' ? '归档中…' : '仅归档工作区'}</button>
          <button type="button" className="confirm-primary" disabled={busy} onClick={() => run(true, 'all')}>{mode === 'all' ? '归档中…' : '一并归档'}</button>
        </div>
      </>
    );
  }
  mountDialog('ws-archive-dlg', 'purple', (close) => <Body close={close} />, { onKey: (ev, close) => { if (ev.key === 'Escape' && !busyRef) { ev.stopPropagation(); close(); } } });
}

async function handleArchiveWorkspaceFromSidebar(cwd) {
  const k = normWsKey(cwd); if (!k) return;
  const count = (Array.isArray(lastSessions) ? lastSessions : []).filter((s) => !s.archived && normWsKey(s.worktree?.originCwd || s.cwd) === k).length;
  if (count > 0) { openWorkspaceArchiveConfirmDialog(cwd, count); return; }
  await archiveWorkspaceFromSidebar(cwd, { archiveSessions: false });
}

function openWorkspaceRemoveDialog(cwd) {
  const disp = getWorkspaceDisplayName(cwd);
  let busyRef = false;
  function Body({ close }) {
    const [mode, setMode] = useState('');
    const busy = Boolean(mode);
    busyRef = busy;
    const run = async (fn, m, errMsg) => {
      if (busy) return;
      setMode(m);
      try { await fn(); setMode(''); busyRef = false; close(); }
      catch (e) { setMode(''); busyRef = false; toast(e?.message || errMsg); }
    };
    return (
      <>
        <DialogHead title={`移除项目「${disp}」`} onClose={() => !busy && close()} disabled={busy} />
        <div className="confirm-msg">仅移除：保留本地文件夹和会话。彻底删除：永久删除本地文件夹及关联会话。</div>
        <div className="confirm-acts">
          <button type="button" className="confirm-primary" disabled={busy} onClick={() => run(() => removeWorkspaceFromSidebar(cwd), 'remove', '移除失败')}>{mode === 'remove' ? '移除中…' : '移除工作区'}</button>
          <button type="button" className="confirm-danger" disabled={busy} onClick={() => run(() => deleteWorkspacePermanently(cwd), 'delete', '彻底删除失败')}>{mode === 'delete' ? '删除中…' : '彻底删除'}</button>
        </div>
      </>
    );
  }
  mountDialog('', 'purple', (close) => <Body close={close} />, { onKey: (ev, close) => { if (ev.key === 'Escape' && !busyRef) { ev.stopPropagation(); close(); } } });
}

const MenuBtn = ({ icon, label, cls = '', onClick }) => (
  <button type="button" className={`ctx-item${cls ? ' ' + cls : ''}`} onClick={async (ev) => { ev.stopPropagation(); try { await onClick(ev); } catch (err) { toast(err?.message || '操作失败', { tone: 'err', duration: 4200 }); } }}>
    <KIcon name={icon} />
    <span>{label}</span>
  </button>
);

function openSessionMenu(s, x, y) {
  closeSessionMenu();
  const title = s.title || '新会话';
  const box = document.createElement('div');
  box.className = 'ctx-menu';
  const run = (fn) => () => { closeSessionMenu(); return fn(); };
  mountFloating(box, (
    <>
      <MenuBtn icon="emoji" label="设置 Emoji..." onClick={() => { const r = box.getBoundingClientRect(); openEmojiPicker(s, r.left, r.top); }} />
      <MenuBtn icon="mail" label={s.unread ? '标记为已读' : '标记为未读'} onClick={run(async () => { await api('/api/session/' + s.id + '/unread', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unread: !s.unread }) }); await refreshSessions(); })} />
      <MenuBtn icon="git-fork" label="分叉到独立分支" onClick={run(async () => {
        toast('正在创建独立分支…', { tone: 'info' });
        const r = await api('/api/session/' + s.id + '/fork', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ useWorktree: true }) });
        await refreshSessions(); await openSession(r.session.id, r.session.title);
        toast(`已创建分支 ${r.session?.worktree?.branch || ''}`, { tone: 'ok' });
      })} />
      <MenuBtn icon={s.pinned ? 'unpin' : 'pin'} label={s.pinned ? '取消置顶' : '置顶'} onClick={run(async () => { await api('/api/session/' + s.id + '/pin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pinned: !s.pinned }) }); await refreshSessions(); })} />
      <MenuBtn icon="archive" label="归档" onClick={run(async () => {
        await api('/api/session/' + s.id + '/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived: true }) });
        if (s.id === S.sid) reset();
        toast('已归档，可在设置中恢复', { duration: 2000 });
        await refreshSessions();
      })} />
      <MenuBtn icon="file-edit" label="重命名" onClick={run(async () => {
        const t = await openTextInputDialog({ title: '重命名会话', placeholder: '输入新会话标题', value: title, confirmText: '保存' });
        if (!t) return;
        await api('/api/session/' + s.id + '/rename', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: t }) });
        if (s.id === S.sid) setWsName(t);
        await refreshSessions();
      })} />
      <div className="ctx-sep" />
      <MenuBtn icon="copy" label="复制 Session ID" onClick={run(async () => { const ok = await copyTextSafe(s.id); toast(ok ? '已复制 Session ID' : s.id); })} />
      <MenuBtn icon="download" label="导出会话" onClick={run(() => { window.open('/api/session/' + s.id + '/export', '_blank'); })} />
      <div className="ctx-sep" />
      <MenuBtn icon="trash" label="删除" cls="danger" onClick={run(async () => {
        const ok = await openConfirmDialog({ title: '删除会话', message: `将永久删除「${title}」的全部对话记录，无法恢复。项目里的文件和代码改动不受影响。`, confirmText: '永久删除', cancelText: '取消', danger: true });
        if (!ok) return;
        await api('/api/session/' + s.id, { method: 'DELETE' });
        clearDraftScope('s:' + s.id);
        if (s.id === S.sid) reset();
        await refreshSessions();
      })} />
    </>
  ), x, y, true);
}

function openWorkspaceMenu(cwd, anchorEl, x, y) {
  closeSessionMenu();
  if (anchorEl) { anchorEl.classList.add('ctx-active'); openCtxAnchorEl = anchorEl; }
  const k = normWsKey(cwd);
  const disp = getWorkspaceDisplayName(cwd);
  const box = document.createElement('div');
  box.className = 'ctx-menu';
  const run = (fn) => () => { closeSessionMenu(); return fn(); };
  mountFloating(box, (
    <>
      <MenuBtn icon="git-fork" label="新建分支隔离会话" onClick={run(async () => {
        toast('正在创建独立分支…', { tone: 'info' });
        const r = await api('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, useWorktree: true, model: S.modelId || undefined, level: S.effort || undefined, modeId: S.modeId || undefined }) });
        await refreshSessions();
        if (r.session?.id) { await openSession(r.session.id, r.session.title); toast(`已在分支 ${r.session?.worktree?.branch || ''} 开启会话`); }
      })} />
      <MenuBtn icon="copy" label="复制路径" onClick={run(async () => { const ok = typeof copyTextSafe === 'function' ? await copyTextSafe(cwd) : await navigator.clipboard?.writeText(cwd).then(() => true).catch(() => false); toast(ok ? '已复制项目路径' : cwd); })} />
      <MenuBtn icon="file-edit" label="重命名" onClick={run(() => openWorkspaceFormDialog({
        title: '重命名项目', nameValue: folderBaseName(cwd) || disp, pathValue: cwd, showPath: false, confirmText: '重命名',
        onSave: async ({ name }) => {
          if (!name) { toast('请输入新的项目文件夹名称'); return false; }
          const r = await api('/api/workspaces/rename', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, name }) });
          if (r.settings) S.serverSettings = r.settings;
          if (r.newPath && normWsKey(S.draftCwd) === k) S.draftCwd = r.newPath;
          await refreshSessions();
          setWsName(S.currentTitle || '新会话', r.newPath || S.draftCwd);
          if (typeof renderRightPanel === 'function' && S.rightTab === 'files' && $('rightPanel') && !$('rightPanel').hidden) renderRightPanel();
          toast(r.renamedOnDisk ? `已将项目文件夹重命名为「${r.folderName || name}」` : `项目名称已是「${r.folderName || name}」`);
        },
      }))} />
      <MenuBtn icon="sliders" label="项目偏好设置" onClick={run(() => openWorkspacePrefsDialog(cwd))} />
      <MenuBtn icon="archive" label="归档工作区" onClick={run(() => handleArchiveWorkspaceFromSidebar(cwd))} />
      <MenuBtn icon="close" label="移除项目" cls="danger" onClick={run(() => openWorkspaceRemoveDialog(cwd))} />
    </>
  ), x, y, true);
}

Object.defineProperty(window, 'openCtxEl', { get: () => openCtxEl, set: (v) => { openCtxEl = v; }, configurable: true });
Object.defineProperty(window, 'openCtxAnchorEl', { get: () => openCtxAnchorEl, set: (v) => { openCtxAnchorEl = v; }, configurable: true });
Object.assign(window, {
  closeSessionMenu,
  openEmojiPicker,
  openTextInputDialog,
  openSessionMenu,
  openWorkspaceFormDialog,
  removeWorkspaceFromSidebar,
  deleteWorkspacePermanently,
  getWorkspacePrefClient,
  applyWorkspacePrefToComposer,
  openWorkspacePrefsDialog,
  archiveWorkspaceFromSidebar,
  openWorkspaceArchiveConfirmDialog,
  handleArchiveWorkspaceFromSidebar,
  openWorkspaceRemoveDialog,
  openWorkspaceMenu,
});
