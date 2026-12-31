import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MOTION_OUT_MS, usePresence } from '../shared/hosts.js';
import { STAR_FILLED_SVG } from '../shared/icons.jsx';

let promptHost = null;
let promptRoot = null;
let promptDismissTimer = 0;
let activePrompt = null;

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const idx = dataUrl.indexOf(',');
      resolve(idx >= 0 ? dataUrl.slice(idx + 1) : '');
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(blob);
  });
}

async function openIdeasQuickCapture({ initialNote = '', initialImages = [] } = {}) {
  try {
    await window.AgyLazy?.load?.('ideas');
  } catch { /* ignore */ }
  if (typeof window.AgyIdeas?.openQuickCapture !== 'function') {
    window.toast?.('收藏夹模块未启用，无法打开收藏窗口', { tone: 'err' });
    return false;
  }
  window.AgyIdeas.openQuickCapture({ initialNote, initialImages });
  return true;
}

async function fetchCaptureAsImageObj(url, name = 'screenshot.png') {
  const resp = await fetch(url, { credentials: 'same-origin' });
  if (!resp.ok) throw new Error('截图已过期或读取失败');
  const blob = await resp.blob();
  const data = await blobToBase64(blob);
  return {
    name,
    mimeType: blob.type || 'image/png',
    size: blob.size || 0,
    data,
  };
}

function ShotPromptHost({ data }) {
  const pres = usePresence(data, MOTION_OUT_MS.pop);
  if (!pres.visible || !pres.value) return null;
  return <DesktopShotPromptCard key={pres.value.captureId} data={pres.value} closing={pres.closing} />;
}

function clearDesktopPrompt(notifyDismissServer = false) {
  if (promptDismissTimer) { clearTimeout(promptDismissTimer); promptDismissTimer = 0; }
  const prev = activePrompt;
  activePrompt = null;
  if (promptRoot) promptRoot.render(<ShotPromptHost data={null} />);
  if (notifyDismissServer && prev?.captureId) {
    fetch(`/api/screenshot/capture/${encodeURIComponent(prev.captureId)}/dismiss`, {
      method: 'POST',
      credentials: 'same-origin',
    }).catch(() => {});
  }
}

function DesktopShotPromptCard({ data, closing = false }) {
  const [busy, setBusy] = useState(false);

  const onCollect = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const img = await fetchCaptureAsImageObj(data.url, `screenshot-${data.captureId || Date.now()}.png`);
      clearDesktopPrompt(true);
      await openIdeasQuickCapture({ initialNote: data.note || '', initialImages: [img] });
    } catch (e) {
      setBusy(false);
      window.toast?.(e?.message || '读取截图失败', { tone: 'err' });
    }
  };

  const starSvg = typeof document !== 'undefined'
    ? (document.querySelector('#ideasFab .ideas-fab-ico svg')?.outerHTML || window.AgyIdeas?.STAR_FILLED_SVG || STAR_FILLED_SVG)
    : STAR_FILLED_SVG;

  return (
    <div className={`shot-prompt-card${closing ? ' is-closing' : ''}`} role="dialog" aria-label="将截图放入收藏夹">
      <div className="shot-prompt-thumb">
        <img src={data.url} alt="刚截取的图片" />
      </div>
      <div className="shot-prompt-body">
        <div className="shot-prompt-title">刚完成一次截图，要放入收藏夹吗？</div>
        <div className="shot-prompt-acts">
          <button
            type="button"
            className="shot-prompt-star-btn"
            title={busy ? '准备中…' : '放入收藏夹并写备注'}
            aria-label="放入收藏夹并写备注"
            disabled={busy}
            onClick={onCollect}
          >
            <span className="shot-prompt-star-ico" aria-hidden="true" dangerouslySetInnerHTML={{ __html: starSvg }} />
          </button>
        </div>
      </div>
      <button type="button" className="shot-prompt-x" title="不了" aria-label="关闭" onClick={() => clearDesktopPrompt(true)}>×</button>
    </div>
  );
}

function showDesktopPrompt(ev) {
  if (!ev?.captureId || !ev?.url) return;
  if (!promptHost) {
    promptHost = document.createElement('div');
    promptHost.id = 'agyShotPromptHost';
    document.body.appendChild(promptHost);
    promptRoot = createRoot(promptHost);
  }
  activePrompt = ev;
  promptRoot.render(<ShotPromptHost data={ev} />);
  if (promptDismissTimer) clearTimeout(promptDismissTimer);
  promptDismissTimer = setTimeout(() => { clearDesktopPrompt(false); }, 25000);
}

async function handleServerEvent(ev) {
  if (!ev || ev.t !== 'screenshot_captured') return;
  if (ev.action === 'saved') {
    try { window.AgyIdeas?.refresh?.(true); } catch { /* ignore */ }
    window.toast?.(ev.note ? '截图与备注已存入收藏夹' : '截图已存入收藏夹', { tone: 'ok' });
    return;
  }
  if (ev.action === 'saved_file') {
    window.toast?.(ev.fileName ? `截图已保存：${ev.fileName}` : '截图已保存到本地', { tone: 'ok' });
    return;
  }
  if (ev.action === 'open_web' && ev.captureId && ev.url) {
    try {
      const img = await fetchCaptureAsImageObj(ev.url, `screenshot-${ev.captureId}.png`);
      fetch(`/api/screenshot/capture/${encodeURIComponent(ev.captureId)}/dismiss`, {
        method: 'POST',
        credentials: 'same-origin',
      }).catch(() => {});
      await openIdeasQuickCapture({ initialNote: ev.note || '', initialImages: [img] });
    } catch (e) {
      window.toast?.(e?.message || '打开截图收藏失败', { tone: 'err' });
    }
    return;
  }
  if (ev.action === 'prompt') {
    showDesktopPrompt(ev);
  }
}

window.AgyScreenshot = Object.freeze({
  handleServerEvent,
});
