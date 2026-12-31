import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MOTION_OUT_MS } from '../shared/hosts.js';

let promptHost = null;
let promptRoot = null;
let activeRequests = [];
const timers = new Map();
const closeTimers = new Map();

function renderRequests() {
  if (!promptHost) {
    if (!activeRequests.length) return;
    promptHost = document.createElement('div');
    promptHost.id = 'agyKvmPromptHost';
    promptHost.className = 'kvm-pair-prompt-host';
    document.body.appendChild(promptHost);
    promptRoot = createRoot(promptHost);
  }
  promptRoot.render(
    <>
      {activeRequests.map((req) => (
        <PairRequestCard key={req.requestId} req={req} />
      ))}
    </>,
  );
}

function dismissRequest(requestId) {
  const id = String(requestId || '');
  if (!id) return;
  const t = timers.get(id);
  if (t) { clearTimeout(t); timers.delete(id); }
  const target = activeRequests.find((r) => r.requestId === id);
  if (!target || target.closing) return;
  const reduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  if (reduced) {
    activeRequests = activeRequests.filter((r) => r.requestId !== id);
    renderRequests();
    return;
  }
  activeRequests = activeRequests.map((r) => (r.requestId === id ? { ...r, closing: true } : r));
  renderRequests();
  const prevClose = closeTimers.get(id);
  if (prevClose) clearTimeout(prevClose);
  closeTimers.set(id, setTimeout(() => {
    closeTimers.delete(id);
    activeRequests = activeRequests.filter((r) => r.requestId !== id);
    renderRequests();
  }, MOTION_OUT_MS.pop));
}

function PairRequestCard({ req }) {
  const [busy, setBusy] = useState(false);

  const respond = async (accept) => {
    if (busy) return;
    setBusy(true);
    try {
      await fetch('/api/lan-kvm/pair-respond', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: req.requestId, accept: Boolean(accept) }),
      });
      dismissRequest(req.requestId);
    } catch (e) {
      setBusy(false);
      window.toast?.(e?.message || '处理连接请求失败', { tone: 'err' });
    }
  };

  const meta = [req.ip, req.screenW > 0 && req.screenH > 0 ? `${req.screenW}×${req.screenH}` : ''].filter(Boolean).join(' · ');

  return (
    <div className={`kvm-pair-prompt-card${req.closing ? ' is-closing' : ''}`} role="dialog" aria-label="无界键鼠连接请求">
      <div className="kvm-pair-prompt-body">
        <div className="kvm-pair-prompt-title">{req.deviceName || req.ip || '局域网电脑'} 请求连接无界键鼠</div>
        {meta && <div className="kvm-pair-prompt-meta">{meta}</div>}
      </div>
      <div className="kvm-pair-prompt-acts">
        <button type="button" className="kvm-pill-btn" disabled={busy} onClick={() => respond(false)}>拒绝</button>
        <button type="button" className="kvm-pill-btn primary" disabled={busy} onClick={() => respond(true)}>同意</button>
      </div>
    </div>
  );
}

function handleServerEvent(ev) {
  if (!ev || ev.t !== 'lan_kvm_pair_request') return;
  const reqId = String(ev.requestId || '');
  if (!reqId) return;
  if (ev.action === 'close') {
    dismissRequest(reqId);
    return;
  }
  if (ev.action === 'open') {
    const prevClose = closeTimers.get(reqId);
    if (prevClose) { clearTimeout(prevClose); closeTimers.delete(reqId); }
    activeRequests = [...activeRequests.filter((r) => r.requestId !== reqId), {
      requestId: reqId,
      deviceId: String(ev.deviceId || ''),
      deviceName: String(ev.deviceName || ev.ip || '局域网电脑'),
      ip: String(ev.ip || ''),
      port: Number(ev.port || 24800),
      screenW: Number(ev.screenW || 0),
      screenH: Number(ev.screenH || 0),
      closing: false,
    }];
    const prevTimer = timers.get(reqId);
    if (prevTimer) clearTimeout(prevTimer);
    timers.set(reqId, setTimeout(() => dismissRequest(reqId), 32000));
    renderRequests();
  }
}

window.AgyLanKvm = Object.freeze({
  handleServerEvent,
});
