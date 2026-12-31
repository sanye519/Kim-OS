import { useEffect, useRef } from 'react';
import { SecBlock, Seg, SettingRow, StatusPill, Switch } from './primitives.jsx';

const fmtBytes = (b) => (window.AgyCore?.fmt?.bytes ? window.AgyCore.fmt.bytes(b) : `${Number(b || 0)} B`);

function ensureKvmState(state) {
  if (!state.lanKvm) {
    state.lanKvm = {
      data: null, loading: false, busy: false, scanning: false,
      nameDraft: '', nameDirty: false,
      portDraft: '', portDirty: false, manualIpDraft: '', dragId: '',
    };
  }
  return state.lanKvm;
}

function syncDrafts(st, data, force) {
  const cfg = data?.config || {};
  if (force || !st.nameDirty) { st.nameDraft = String(cfg.deviceName || ''); st.nameDirty = false; }
  if (force || !st.portDirty) { st.portDraft = String(cfg.port || 24800); st.portDirty = false; }
}

function copyWithCheck(btn, text, toast, emptyMsg) {
  if (!text) { toast(emptyMsg || '暂无可复制内容'); return; }
  const prev = btn.textContent;
  const p = typeof window.copyTextSafe === 'function'
    ? window.copyTextSafe(text)
    : (navigator.clipboard?.writeText ? navigator.clipboard.writeText(text).then(() => true).catch(() => false) : Promise.resolve(false));
  Promise.resolve(p).then((ok) => {
    if (!ok) { toast('复制失败，请手动选中复制'); return; }
    btn.textContent = '已复制 ✓';
    btn.classList.add('is-done');
    setTimeout(() => { if (btn.isConnected) { btn.textContent = prev; btn.classList.remove('is-done'); } }, 1100);
  }).catch(() => toast('复制失败，请手动选中复制'));
}

export function LanKvmDetail({ ctx, state, rerender }) {
  const { api, toast } = ctx;
  const st = ensureKvmState(state);
  const nameTimerRef = useRef(null);
  const portTimerRef = useRef(null);

  const isActive = () => state.activeSection === 'plugins' && state.pluginDetail === 'lan-kvm' && !document.getElementById('settings')?.hidden;

  const fetchStatus = async ({ silent = false, update = true } = {}) => {
    if (!silent) st.loading = true;
    try {
      const r = await api('/api/lan-kvm/status');
      st.data = r;
      syncDrafts(st, r, false);
      if (update && isActive()) {
        const ae = document.activeElement;
        const body = document.getElementById('setBody');
        const editing = Boolean(silent && ae && body?.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA'));
        if (!editing) rerender();
      }
      return r;
    } catch (e) {
      if (!silent) toast(e?.message || '读取键鼠共享状态失败', { tone: 'err' });
      return null;
    } finally {
      st.loading = false;
    }
  };

  useEffect(() => {
    if (!st.data && !st.loading) fetchStatus({ silent: false, update: true });
    const timer = setInterval(() => { if (isActive()) fetchStatus({ silent: true, update: true }); }, 2000);
    return () => {
      clearInterval(timer);
      if (nameTimerRef.current) clearTimeout(nameTimerRef.current);
      if (portTimerRef.current) clearTimeout(portTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const postConfig = async (patch) => {
    st.busy = true;
    try {
      const r = await api('/api/lan-kvm/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
      st.data = r;
      state.modulesCache = null;
      syncDrafts(st, r, true);
      if (isActive()) rerender();
      return r;
    } catch (e) {
      toast(e?.message || '保存配置失败', { tone: 'err' });
      return null;
    } finally { st.busy = false; }
  };

  if (!st.data && st.loading) {
    return (
      <div className="set-card">
        <SettingRow label="无界键鼠"><span className="kvm-muted-val">加载中…</span></SettingRow>
      </div>
    );
  }

  const data = st.data || { supported: true, peers: [], discoveredPeers: [], trustedPeers: [], pendingRequests: [], localIps: [], config: {} };
  const cfg = data.config || {};
  const peers = Array.isArray(data.peers) ? data.peers : [];
  const discoveredPeers = Array.isArray(data.discoveredPeers) ? data.discoveredPeers : [];
  const trustedPeers = Array.isArray(data.trustedPeers) ? data.trustedPeers : [];
  const pendingRequests = Array.isArray(data.pendingRequests) ? data.pendingRequests : [];
  const pendingOutbound = data.pendingOutbound && typeof data.pendingOutbound === 'object' ? data.pendingOutbound : null;
  const localIps = Array.isArray(data.localIps) ? data.localIps : [];
  const port = Number(cfg.port || 24800);
  const ipText = localIps.length ? `${localIps[0]}:${port}` : `127.0.0.1:${port}`;

  let statusLabel = '未开启'; let statusTone = 'idle';
  if (!data.supported) { statusLabel = '仅支持 Windows'; statusTone = 'err'; }
  else if (data.lastError && cfg.enabled && (!data.running || peers.length === 0)) { statusLabel = '连接异常'; statusTone = 'err'; }
  else if (cfg.enabled && data.running) {
    if (data.activeTargetId) { statusLabel = `正在控制 ${peers.find((p) => p.deviceId === data.activeTargetId)?.deviceName || '远端电脑'}`; statusTone = 'live'; }
    else if (data.controlledById) { statusLabel = `由 ${peers.find((p) => p.deviceId === data.controlledById)?.deviceName || '远端电脑'} 控制中`; statusTone = 'live'; }
    else if (pendingOutbound) { statusLabel = `等待 ${pendingOutbound.deviceName || pendingOutbound.host} 同意`; statusTone = 'wait'; }
    else if (peers.length > 0) { statusLabel = `已互联 ${peers.length} 台`; statusTone = 'live'; }
    else if (discoveredPeers.length > 0) { statusLabel = `发现 ${discoveredPeers.length} 台可连接`; statusTone = 'wait'; }
    else { statusLabel = '扫描局域网设备中'; statusTone = 'wait'; }
  } else if (cfg.enabled) { statusLabel = data.state === 'compiling' ? '编译引擎中' : '启动中'; statusTone = 'wait'; }

  // Merge connected + trusted + discovered devices into a single deduplicated list
  const connectedMap = new Map(peers.map((p) => [p.deviceId, p]));
  const trustedMap = new Map(trustedPeers.map((t) => [t.deviceId, t]));
  const discoveredMap = new Map(discoveredPeers.map((d) => [d.deviceId, d]));
  const allPeerIds = [];
  const pushId = (id) => { if (id && id !== cfg.deviceId && !allPeerIds.includes(id)) allPeerIds.push(id); };
  for (const p of peers) pushId(p.deviceId);
  for (const d of discoveredPeers) pushId(d.deviceId);
  for (const t of trustedPeers) pushId(t.deviceId);

  const nearbyDevices = allPeerIds.map((id) => {
    const conn = connectedMap.get(id);
    const disc = discoveredMap.get(id);
    const trust = trustedMap.get(id);
    const ip = conn?.ip || disc?.ip || trust?.ip || '';
    const devPort = disc?.port || trust?.port || port;
    const isPendingOut = Boolean(
      pendingOutbound
      && ((pendingOutbound.deviceId && pendingOutbound.deviceId === id) || (ip && pendingOutbound.host === ip)),
    );
    return {
      deviceId: id,
      deviceName: conn?.deviceName || disc?.deviceName || trust?.deviceName || id,
      ip,
      port: devPort,
      screenW: conn?.screenW || disc?.screenW || 0,
      screenH: conn?.screenH || disc?.screenH || 0,
      rttMs: conn?.rttMs || 0,
      connected: Boolean(conn),
      trusted: Boolean(trust),
      online: Boolean(conn || disc),
      pendingOut: isPendingOut,
    };
  });

  const effectiveOrder = Array.isArray(data.effectiveLayout) && data.effectiveLayout.length ? data.effectiveLayout : [cfg.deviceId, ...peers.map((p) => p.deviceId)].filter(Boolean);
  const deviceMap = new Map([[cfg.deviceId, { deviceId: cfg.deviceId, deviceName: cfg.deviceName || '本机', isSelf: true, screenW: data.screenW || window.screen?.width || 0, screenH: data.screenH || window.screen?.height || 0, rttMs: 0, ip: localIps[0] || '127.0.0.1' }]]);
  for (const p of peers) deviceMap.set(p.deviceId, { ...p, isSelf: false });
  const orderedDevices = effectiveOrder.map((id) => deviceMap.get(id)).filter(Boolean);
  for (const dev of deviceMap.values()) if (!orderedDevices.some((x) => x.deviceId === dev.deviceId)) orderedDevices.push(dev);
  const isVert = cfg.edgeMode === 'vertical';

  const applyOrder = async (nextIds) => {
    try {
      const r = await api('/api/lan-kvm/layout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ layout: nextIds, edgeMode: cfg.edgeMode || 'horizontal', wrapAround: Boolean(cfg.wrapAround) }) });
      st.data = r; rerender();
    } catch (e) { toast(e?.message || '更新屏幕排列失败', { tone: 'err' }); }
  };

  const commitName = () => {
    if (nameTimerRef.current) { clearTimeout(nameTimerRef.current); nameTimerRef.current = null; }
    const val = String(st.nameDraft || '').trim();
    if (!val || val === String(cfg.deviceName || '').trim()) { st.nameDirty = false; return; }
    st.nameDirty = false; postConfig({ deviceName: val });
  };
  const commitPort = () => {
    if (portTimerRef.current) { clearTimeout(portTimerRef.current); portTimerRef.current = null; }
    const p = Number(st.portDraft);
    if (!Number.isInteger(p) || p < 1024 || p > 65535 || p === port) { st.portDirty = false; return; }
    st.portDirty = false; postConfig({ port: p });
  };

  const triggerScan = async () => {
    if (st.scanning) return;
    st.scanning = true;
    rerender();
    try {
      st.data = await api('/api/lan-kvm/scan', { method: 'POST' });
      setTimeout(() => {
        st.scanning = false;
        if (isActive()) fetchStatus({ silent: true, update: true });
      }, 900);
    } catch (e) {
      st.scanning = false;
      toast(e?.message || '扫描失败', { tone: 'err' });
      rerender();
    }
  };

  const requestPair = async ({ host, port: p, deviceId = '', deviceName = '' }) => {
    try {
      st.data = await api('/api/lan-kvm/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ host, port: p || port, deviceId, deviceName }),
      });
      rerender();
    } catch (e) {
      toast(e?.message || '发起连接失败', { tone: 'err' });
    }
  };

  const respondPair = async (requestId, accept) => {
    try {
      st.data = await api('/api/lan-kvm/pair-respond', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, accept: Boolean(accept) }),
      });
      rerender();
    } catch (e) {
      toast(e?.message || '处理连接请求失败', { tone: 'err' });
    }
  };

  const unpairDevice = async (deviceId) => {
    try {
      st.data = await api('/api/lan-kvm/unpair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId }),
      });
      rerender();
    } catch (e) {
      toast(e?.message || '移除设备失败', { tone: 'err' });
    }
  };

  const lc = data.lastClipboard;

  return (
    <>
      <SecBlock title="局域网互联" searchId="sec:无界键鼠">
        <SettingRow label="启用局域网无界键鼠" searchId="row:kvm:启用">
          <div className="row-inline kvm-head-right">
            <StatusPill tone={statusTone} label={statusLabel} />
            {data.activeTargetId && (
              <button
                type="button" className="kvm-pill-btn primary"
                onClick={async () => {
                  try { st.data = await api('/api/lan-kvm/release', { method: 'POST' }); rerender(); }
                  catch (e) { toast(e?.message || '收回失败', { tone: 'err' }); }
                }}
              >收回键鼠</button>
            )}
            <Switch
              checked={Boolean(cfg.enabled)}
              disabled={!data.supported}
              onChange={(on) => {
                if (on && !data.supported) { toast('局域网无界键鼠原生引擎仅支持 Windows 10/11', { tone: 'err' }); rerender(); return; }
                postConfig({ enabled: on });
              }}
            />
          </div>
        </SettingRow>
        <SettingRow label="本机名称" searchId="row:kvm:本机名称">
          <div className="kvm-inline-group">
            <input
              type="text" className="kvm-input" aria-label="本机名称" value={st.nameDraft || cfg.deviceName || ''}
              onChange={(e) => {
                st.nameDraft = e.target.value; st.nameDirty = true; rerender();
                if (nameTimerRef.current) clearTimeout(nameTimerRef.current);
                nameTimerRef.current = setTimeout(commitName, 650);
              }}
              onBlur={commitName}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
            />
          </div>
        </SettingRow>
        <SettingRow label="本机地址与端口" searchId="row:kvm:端口">
          <div className="kvm-inline-group">
            <button type="button" className="kvm-mono-pill" title="点击复制局域网地址" onClick={(e) => copyWithCheck(e.currentTarget, ipText, toast)}>{ipText}</button>
            <input
              type="number" min="1024" max="65535" className="kvm-input kvm-port-input" aria-label="通信端口"
              value={st.portDraft || String(port)}
              onChange={(e) => {
                st.portDraft = e.target.value; st.portDirty = true; rerender();
                if (portTimerRef.current) clearTimeout(portTimerRef.current);
                portTimerRef.current = setTimeout(commitPort, 750);
              }}
              onBlur={commitPort}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
            />
          </div>
        </SettingRow>
        {data.lastError && <div className="kvm-err-line">{data.lastError}</div>}
      </SecBlock>

      <SecBlock
        title="局域网设备"
        searchId="sec:局域网设备"
        action={cfg.enabled && data.running ? (
          <button type="button" className="kvm-pill-btn" disabled={st.scanning} onClick={triggerScan}>
            {st.scanning ? '扫描中…' : '扫描设备'}
          </button>
        ) : null}
      >
        {pendingRequests.map((req) => (
          <div key={req.requestId} className="kvm-req-banner">
            <div className="kvm-dev-info">
              <div className="kvm-dev-name">{req.deviceName || req.ip} 请求连接</div>
              <div className="kvm-dev-meta">{[req.ip, req.screenW && req.screenH ? `${req.screenW}×${req.screenH}` : ''].filter(Boolean).join(' · ')}</div>
            </div>
            <div className="kvm-inline-group">
              <button type="button" className="kvm-pill-btn" onClick={() => respondPair(req.requestId, false)}>拒绝</button>
              <button type="button" className="kvm-pill-btn primary" onClick={() => respondPair(req.requestId, true)}>同意</button>
            </div>
          </div>
        ))}

        {nearbyDevices.length > 0 ? (
          <div className="kvm-device-list" data-search-id="row:kvm:设备列表">
            {nearbyDevices.map((dev) => {
              const meta = [
                dev.ip ? `${dev.ip}:${dev.port}` : '',
                dev.screenW && dev.screenH ? `${dev.screenW}×${dev.screenH}` : '',
                dev.connected ? `${dev.rttMs} ms` : (dev.trusted ? (dev.online ? '已信任' : '离线') : '可连接'),
              ].filter(Boolean).join(' · ');
              return (
                <div key={dev.deviceId} className={`kvm-device-row${dev.connected ? ' is-live' : ''}`}>
                  <div className="kvm-dev-info">
                    <div className="kvm-dev-name">{dev.deviceName}</div>
                    <div className="kvm-dev-meta">{meta}</div>
                  </div>
                  <div className="kvm-inline-group">
                    {!dev.connected && (
                      <button
                        type="button"
                        className="kvm-pill-btn primary"
                        disabled={!cfg.enabled || !data.running || !dev.ip || dev.pendingOut}
                        onClick={() => requestPair({ host: dev.ip, port: dev.port, deviceId: dev.deviceId, deviceName: dev.deviceName })}
                      >
                        {dev.pendingOut ? '等待同意…' : '连接'}
                      </button>
                    )}
                    {dev.trusted && (
                      <button type="button" className="kvm-pill-btn" onClick={() => unpairDevice(dev.deviceId)}>移除</button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <SettingRow label="可连接设备" searchId="row:kvm:设备列表">
            <span className="kvm-muted-val">{cfg.enabled && data.running ? '暂未扫描到其他设备' : '开启后自动扫描'}</span>
          </SettingRow>
        )}

        <SettingRow label="按 IP 连接" searchId="row:kvm:手动直连">
          <div className="kvm-inline-group">
            <input
              type="text"
              className="kvm-input"
              aria-label="按 IP 连接"
              value={st.manualIpDraft || ''}
              onChange={(e) => { st.manualIpDraft = e.target.value; rerender(); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.currentTarget.nextElementSibling?.click?.();
                }
              }}
            />
            <button
              type="button"
              className="kvm-pill-btn primary"
              disabled={!cfg.enabled || !data.running || Boolean(pendingOutbound)}
              onClick={async () => {
                const raw = String(st.manualIpDraft || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
                if (!raw) { toast('请输入对方局域网 IP'); return; }
                const m = raw.match(/^([^:]+)(?::(\d+))?$/);
                await requestPair({ host: m ? m[1].trim() : raw, port: m && m[2] ? Number(m[2]) : port });
                st.manualIpDraft = '';
                rerender();
              }}
            >{pendingOutbound ? '等待同意…' : '连接'}</button>
          </div>
        </SettingRow>
      </SecBlock>

      <SecBlock title="屏幕排列" searchId="sec:屏幕排列">
        <div className="kvm-stage-wrap">
          <div className={`kvm-stage${isVert ? ' is-vertical' : ''}`}>
            {orderedDevices.map((dev, idx) => {
              const active = ((dev.isSelf && !data.activeTargetId && !data.controlledById) || (data.activeTargetId === dev.deviceId)) && cfg.enabled && data.running;
              const swap = (delta) => {
                const ids = orderedDevices.map((x) => x.deviceId);
                [ids[idx], ids[idx + delta]] = [ids[idx + delta], ids[idx]];
                applyOrder(ids);
              };
              return (
                <div
                  key={dev.deviceId}
                  data-device-id={dev.deviceId}
                  draggable={orderedDevices.length > 1}
                  className={`kvm-screen-card${dev.isSelf ? ' is-self' : ''}${active ? ' is-active' : ''}`}
                  onDragStart={(e) => { st.dragId = dev.deviceId; e.currentTarget.classList.add('is-dragging'); try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dev.deviceId); } catch {} }}
                  onDragEnd={(e) => { st.dragId = ''; e.currentTarget.classList.remove('is-dragging'); }}
                  onDragOver={(e) => { if (!st.dragId || st.dragId === dev.deviceId) return; e.preventDefault(); e.currentTarget.classList.add('is-drop-over'); }}
                  onDragLeave={(e) => e.currentTarget.classList.remove('is-drop-over')}
                  onDrop={(e) => {
                    e.preventDefault(); e.currentTarget.classList.remove('is-drop-over');
                    const fromId = st.dragId;
                    if (!fromId || fromId === dev.deviceId) return;
                    const ids = orderedDevices.map((x) => x.deviceId);
                    const fi = ids.indexOf(fromId); const ti = ids.indexOf(dev.deviceId);
                    if (fi < 0 || ti < 0) return;
                    ids.splice(fi, 1); ids.splice(ti, 0, fromId);
                    applyOrder(ids);
                  }}
                >
                  <div className="kvm-sc-head">
                    <span className="kvm-sc-name">{dev.deviceName || dev.deviceId}</span>
                    <span className="kvm-sc-tag">{dev.isSelf ? '本机' : `${dev.rttMs || 0} ms`}</span>
                  </div>
                  <div className="kvm-sc-meta">{[dev.screenW && dev.screenH ? `${dev.screenW}×${dev.screenH}` : '', dev.ip].filter(Boolean).join(' · ')}</div>
                  {orderedDevices.length > 1 && (
                    <div className="kvm-pill-group kvm-sc-moves">
                      <button type="button" className="kvm-seg-btn" disabled={idx === 0} onClick={() => swap(-1)}>{isVert ? '上移' : '左移'}</button>
                      <button type="button" className="kvm-seg-btn" disabled={idx === orderedDevices.length - 1} onClick={() => swap(1)}>{isVert ? '下移' : '右移'}</button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <SettingRow label="穿越方向" searchId="row:kvm:穿越方向">
          <Seg
            value={cfg.edgeMode || 'horizontal'}
            options={[{ value: 'horizontal', label: '左右边缘' }, { value: 'vertical', label: '上下边缘' }]}
            onChange={async (val) => { await applyOrder(orderedDevices.map((x) => x.deviceId)); await postConfig({ edgeMode: val }); }}
          />
        </SettingRow>
        <SettingRow label="边缘循环穿越" searchId="row:kvm:边缘循环">
          <Switch checked={Boolean(cfg.wrapAround)} onChange={(on) => postConfig({ wrapAround: on })} />
        </SettingRow>
      </SecBlock>

      <SecBlock title="剪贴板共享" searchId="sec:剪贴板共享">
        <SettingRow label="文字同步" searchId="row:kvm:文字同步"><Switch checked={cfg.clipboardText !== false} onChange={(on) => postConfig({ clipboardText: on })} /></SettingRow>
        <SettingRow label="截图与图片" searchId="row:kvm:图片同步"><Switch checked={cfg.clipboardImage !== false} onChange={(on) => postConfig({ clipboardImage: on })} /></SettingRow>
        <SettingRow label="小文件复制粘贴" searchId="row:kvm:文件同步"><Switch checked={cfg.clipboardFiles !== false} onChange={(on) => postConfig({ clipboardFiles: on })} /></SettingRow>
        <SettingRow label="单次文件上限" searchId="row:kvm:文件上限">
          <Seg
            value={String(cfg.maxFileMb || 50)}
            options={[{ value: '20', label: '20 MB' }, { value: '50', label: '50 MB' }, { value: '100', label: '100 MB' }]}
            onChange={(v) => postConfig({ maxFileMb: Number(v) })}
          />
        </SettingRow>
        {lc && (
          <SettingRow label="最近同步" searchId="row:kvm:最近同步">
            <span className="kvm-clip-recent">
              {`${{ text: '文字', image: '图片', files: '文件' }[lc.kind] || lc.kind} · ${fmtBytes(lc.bytes)} · ${lc.direction === 'received' ? (lc.peerName ? `来自 ${lc.peerName}` : '已接收') : '已发出'}${lc.summary ? ` · ${lc.summary}` : ''}`}
            </span>
          </SettingRow>
        )}
      </SecBlock>
    </>
  );
}
