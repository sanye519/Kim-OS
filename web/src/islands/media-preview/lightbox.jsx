import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

const PAN_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-4 0v5"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 0 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>';
const TOOLS = [
  ['pan', '查看 / 移动（默认）', PAN_ICON_SVG],
  ['brush', '画笔', '✎'],
  ['line', '直线', '╱'],
  ['arrow', '箭头', '↗'],
  ['rect', '方框', '▭'],
  ['ellipse', '圆形', '○'],
];

window.lightboxState = null;
let lbRoot = null;
let lbHost = null;

export function closeMediaLightbox(opts = {}) {
  window.AgyOverlayHistory?.remove?.('mediaLightbox', { fromPopState: Boolean(opts?.fromPopState) });
  const node = lbHost;
  const r = lbRoot;
  lbHost = null;
  lbRoot = null;
  if (node) {
    if (!opts?.immediate && typeof animateOutAndRemove === 'function') animateOutAndRemove(node, 150);
    else node.remove();
    if (r) setTimeout(() => { try { r.unmount(); } catch { /* ignore */ } }, opts?.immediate ? 0 : 180);
  }
  window.lightboxState = null;
}

function drawShape(ctx, s) {
  if (!s) return;
  ctx.save();
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = s.width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (s.tool === 'brush') {
    const pts = s.points || [];
    if (pts.length === 1) { ctx.beginPath(); ctx.arc(pts[0].x, pts[0].y, s.width / 2, 0, Math.PI * 2); ctx.fill(); }
    else if (pts.length > 1) { ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y); ctx.stroke(); }
  } else {
    const a = s.start, b = s.end;
    if (!a || !b) { ctx.restore(); return; }
    ctx.beginPath();
    if (s.tool === 'line' || s.tool === 'arrow') {
      ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      if (s.tool === 'arrow') {
        const angle = Math.atan2(b.y - a.y, b.x - a.x);
        const head = Math.max(12, s.width * 3.2);
        ctx.beginPath();
        ctx.moveTo(b.x, b.y); ctx.lineTo(b.x - head * Math.cos(angle - Math.PI / 6), b.y - head * Math.sin(angle - Math.PI / 6));
        ctx.moveTo(b.x, b.y); ctx.lineTo(b.x - head * Math.cos(angle + Math.PI / 6), b.y - head * Math.sin(angle + Math.PI / 6));
        ctx.stroke();
      }
    } else if (s.tool === 'rect') ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    else if (s.tool === 'ellipse') { ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, Math.PI * 2); ctx.stroke(); }
  }
  ctx.restore();
}

const IconMount = ({ name, fallback }) => {
  const ref = useRef(null);
  useEffect(() => {
    const h = ref.current; if (!h) return;
    h.textContent = '';
    if (window.kimiIcon) h.appendChild(window.kimiIcon(name));
    else h.textContent = fallback;
  }, [name, fallback]);
  return <span ref={ref} style={{ display: 'contents' }} />;
};

function MediaLightboxView({ gallery, startIdx }) {
  const [curIdx, setCurIdx] = useState(startIdx);
  const [tool, setTool] = useState(null);
  const [color, setColor] = useState('#ef4444');
  const [lineWidth, setLineWidth] = useState(5);
  const [copied, setCopied] = useState(false);
  const [, setUiTick] = useState(0);

  const lbRef = useRef(null);
  const cardRef = useRef(null);
  const frameRef = useRef(null);
  const canvasRef = useRef(null);
  const zoomRef = useRef(null);

  const st = useRef({
    curIdx: startIdx, tool: null, color: '#ef4444', lineWidth: 5,
    drawing: null, panDrag: null, pinchState: null, lastTap: { time: 0, x: 0, y: 0 },
    viewScale: 1, viewTx: 0, viewTy: 0, activePointers: new Map(),
    strokes: [], history: [[]], historyIdx: 0,
    baseImage: null, originalImage: null, hasSavedOverwrite: false,
    loadSeq: 0, hasMutated: false, autoSaveTimer: null, saveSeq: 0, saveInFlight: Promise.resolve(),
    lbBlankDown: false, lbDownX: 0, lbDownY: 0,
    swipeAnimTimer: null, enterFromDir: 0,
  }).current;

  st.curIdx = curIdx; st.tool = tool; st.color = color; st.lineWidth = lineWidth;

  const bump = () => setUiTick((n) => n + 1);
  const redraw = () => {
    const canvas = canvasRef.current;
    if (!st.baseImage || !canvas || !canvas.width || !canvas.height) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(st.baseImage, 0, 0, canvas.width, canvas.height);
    for (const s of st.strokes) drawShape(ctx, s);
    if (st.drawing) drawShape(ctx, st.drawing);
    bump();
  };

  const getMetrics = () => {
    const frame = frameRef.current, canvas = canvasRef.current;
    const fr = frame.getBoundingClientRect();
    const cw = canvas.offsetWidth || 1, ch = canvas.offsetHeight || 1;
    return { fr, baseLeft: fr.left + (fr.width - cw) / 2, baseTop: fr.top + (fr.height - ch) / 2 };
  };

  const clampView = (scale, tx, ty) => {
    if (scale <= 1.001) return { scale: 1, tx: 0, ty: 0 };
    const { fr, baseLeft, baseTop } = getMetrics();
    const canvas = canvasRef.current;
    const sw = (canvas.offsetWidth || 1) * scale, sh = (canvas.offsetHeight || 1) * scale;
    const nx = sw <= fr.width ? fr.left + (fr.width - sw) / 2 - baseLeft : Math.min(fr.left - baseLeft, Math.max(fr.right - sw - baseLeft, tx));
    const ny = sh <= fr.height ? fr.top + (fr.height - sh) / 2 - baseTop : Math.min(fr.top - baseTop, Math.max(fr.bottom - sh - baseTop, ty));
    return { scale, tx: nx, ty: ny };
  };

  const clearSwipeVisual = () => {
    if (st.swipeAnimTimer) { clearTimeout(st.swipeAnimTimer); st.swipeAnimTimer = null; }
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.style.transition = '';
    canvas.style.opacity = '';
  };

  const applyTransform = () => {
    const canvas = canvasRef.current, zoom = zoomRef.current;
    if (canvas) canvas.style.transform = st.viewScale === 1 ? '' : `translate3d(${st.viewTx.toFixed(1)}px, ${st.viewTy.toFixed(1)}px, 0) scale(${st.viewScale})`;
    if (zoom) { zoom.hidden = st.viewScale <= 1.01; if (!zoom.hidden) zoom.textContent = `${Math.round(st.viewScale * 100)}%`; }
  };

  const resetView = () => { clearSwipeVisual(); st.viewScale = 1; st.viewTx = 0; st.viewTy = 0; applyTransform(); };

  const setZoom = (nextScale, fx, fy) => {
    if (!st.baseImage) return;
    clearSwipeVisual();
    const ns = Math.max(1, Math.min(6, nextScale));
    const { baseLeft, baseTop } = getMetrics();
    const lx = fx - (baseLeft + st.viewTx), ly = fy - (baseTop + st.viewTy);
    const ratio = ns / st.viewScale;
    const next = clampView(ns, fx - baseLeft - lx * ratio, fy - baseTop - ly * ratio);
    st.viewScale = next.scale; st.viewTx = next.tx; st.viewTy = next.ty;
    applyTransform();
  };

  const pushHistory = () => {
    if (st.historyIdx < st.history.length - 1) st.history.length = st.historyIdx + 1;
    st.history.push(st.strokes.map((s) => ({ ...s, points: s.points ? s.points.map((p) => ({ ...p })) : undefined })));
    if (st.history.length > 60) st.history.shift();
    st.historyIdx = st.history.length - 1;
  };

  const commitAnnotation = () => {
    if (st.autoSaveTimer) { clearTimeout(st.autoSaveTimer); st.autoSaveTimer = null; }
    if (!st.hasMutated || !st.baseImage || !canvasRef.current) return false;
    redraw();
    const cur = gallery[st.curIdx];
    if (!cur) return false;
    const dataUrl = canvasRef.current.toDataURL('image/png');
    const pending = S.pendingImages.find((im) => String(im.id) === String(cur.id));
    if (pending) {
      pending.data = dataUrl.split(',')[1] || '';
      pending.mimeType = 'image/png';
      pending.size = estBase64Bytes(pending.data);
      if (!/\.png$/i.test(pending.name || '')) pending.name = (pending.name || 'image').replace(/\.[^.]+$/, '') + '-annotated.png';
      cur.src = dataUrl; cur.size = pending.size; cur.name = pending.name;
      saveDraftNow(currentDraftScope()); renderAttChips();
      st.hasSavedOverwrite = true; bump();
      return true;
    }
    if (typeof cur.onSave === 'function') {
      const seq = ++st.saveSeq;
      st.hasSavedOverwrite = true; bump();
      st.saveInFlight = st.saveInFlight.then(async () => {
        try { const nextSrc = await cur.onSave(dataUrl, cur); cur.src = (typeof nextSrc === 'string' && nextSrc) ? nextSrc : dataUrl; void seq; }
        catch (err) { toast(err?.message || '标注保存失败', { tone: 'err' }); }
      });
      return true;
    }
    cur.src = dataUrl;
    return true;
  };

  const scheduleAutoSave = () => {
    clearTimeout(st.autoSaveTimer);
    const cur = gallery[st.curIdx];
    if (!cur || !st.baseImage || !st.hasMutated) return;
    if (typeof cur.onSave === 'function') st.autoSaveTimer = setTimeout(() => { st.autoSaveTimer = null; commitAnnotation(); }, 120);
    else commitAnnotation();
  };

  const flushAutoSave = () => {
    if (st.autoSaveTimer) { clearTimeout(st.autoSaveTimer); st.autoSaveTimer = null; if (st.hasMutated) commitAnnotation(); }
  };

  const undo = () => {
    if (st.historyIdx <= 0) return false;
    st.historyIdx -= 1;
    st.strokes = st.history[st.historyIdx].map((s) => ({ ...s, points: s.points ? s.points.map((p) => ({ ...p })) : undefined }));
    st.hasMutated = true; redraw(); scheduleAutoSave(); return true;
  };
  const redo = () => {
    if (st.historyIdx >= st.history.length - 1) return false;
    st.historyIdx += 1;
    st.strokes = st.history[st.historyIdx].map((s) => ({ ...s, points: s.points ? s.points.map((p) => ({ ...p })) : undefined }));
    st.hasMutated = true; redraw(); scheduleAutoSave(); return true;
  };
  const step = (delta) => {
    if (gallery.length <= 1) return;
    flushAutoSave();
    setCurIdx((i) => (i + delta + gallery.length) % gallery.length);
  };

  useEffect(() => {
    const seq = ++st.loadSeq;
    const cur = gallery[curIdx];
    const incomingDir = st.enterFromDir;
    clearTimeout(st.autoSaveTimer); st.autoSaveTimer = null;
    st.strokes = []; st.history = [[]]; st.historyIdx = 0; st.drawing = null;
    st.baseImage = null; st.originalImage = null; st.hasSavedOverwrite = false; st.hasMutated = false;
    resetView();
    if (incomingDir && canvasRef.current) canvasRef.current.style.opacity = '0';
    bump();
    const im = new Image();
    im.onload = () => {
      if (seq !== st.loadSeq || !canvasRef.current) return;
      st.baseImage = im; st.originalImage = im;
      canvasRef.current.width = im.naturalWidth || 1;
      canvasRef.current.height = im.naturalHeight || 1;
      canvasRef.current.style.aspectRatio = `${canvasRef.current.width} / ${canvasRef.current.height}`;
      redraw();
      const dir = st.enterFromDir;
      st.enterFromDir = 0;
      const c = canvasRef.current;
      if (dir && c) {
        clearSwipeVisual();
        c.style.transition = 'none';
        c.style.transform = `translate3d(${dir * 42}px, 0, 0)`;
        c.style.opacity = '0.2';
        void c.offsetWidth;
        c.style.transition = 'transform 190ms cubic-bezier(.22, 1, .36, 1), opacity 190ms ease';
        c.style.transform = 'translate3d(0, 0, 0)';
        c.style.opacity = '1';
        st.swipeAnimTimer = setTimeout(() => {
          st.swipeAnimTimer = null;
          clearSwipeVisual();
          applyTransform();
        }, 210);
      } else if (c) {
        c.style.opacity = '';
      }
    };
    im.onerror = () => {
      if (seq === st.loadSeq) {
        st.enterFromDir = 0;
        clearSwipeVisual();
        toast('图片加载失败', { tone: 'err' });
      }
    };
    im.src = cur.src;
  }, [curIdx]);

  useEffect(() => {
    const lb = lbRef.current;
    if (!lb) return;
    const onWheel = (e) => {
      if (!st.baseImage) return;
      e.preventDefault(); e.stopPropagation();
      const unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? 100 : 1);
      const factor = Math.max(0.75, Math.min(1.3, Math.exp(-e.deltaY * unit * 0.0016)));
      const fr = frameRef.current.getBoundingClientRect();
      setZoom(st.viewScale * factor, e.clientX || (fr.left + fr.width / 2), e.clientY || (fr.top + fr.height / 2));
    };
    const prevent = (e) => e.preventDefault();
    lb.addEventListener('wheel', onWheel, { passive: false });
    for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) lb.addEventListener(ev, prevent, { passive: false });
    window.lightboxState = {
      step, undo, redo, flushAutoSave,
      zoomIn: () => { const fr = frameRef.current.getBoundingClientRect(); setZoom(st.viewScale * 1.25, fr.left + fr.width / 2, fr.top + fr.height / 2); },
      zoomOut: () => { const fr = frameRef.current.getBoundingClientRect(); setZoom(st.viewScale / 1.25, fr.left + fr.width / 2, fr.top + fr.height / 2); },
      resetView,
      close: (opts) => { flushAutoSave(); closeMediaLightbox(opts); },
    };
    window.AgyOverlayHistory?.push?.('mediaLightbox', (opts) => {
      if (!window.lightboxState) return;
      flushAutoSave();
      closeMediaLightbox({ fromPopState: Boolean(opts?.fromPopState) });
    });
    return () => {
      if (st.swipeAnimTimer) { clearTimeout(st.swipeAnimTimer); st.swipeAnimTimer = null; }
      lb.removeEventListener('wheel', onWheel);
      for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) lb.removeEventListener(ev, prevent);
    };
  }, []);

  const point = (ev) => {
    const c = canvasRef.current; const r = c.getBoundingClientRect();
    return { x: (ev.clientX - r.left) * (c.width / Math.max(1, r.width)), y: (ev.clientY - r.top) * (c.height / Math.max(1, r.height)) };
  };

  const onPointerDown = (e) => {
    if (e.button !== 0 || !st.baseImage) return;
    e.preventDefault();
    st.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { frameRef.current?.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    if (st.activePointers.size === 2) {
      if (st.drawing) { st.drawing = null; redraw(); }
      st.panDrag = null; frameRef.current?.classList.remove('is-panning');
      clearSwipeVisual(); applyTransform();
      const pts = [...st.activePointers.values()];
      st.pinchState = { startDist: Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)), startScale: st.viewScale, startTx: st.viewTx, startTy: st.viewTy };
      return;
    }
    if (st.activePointers.size > 2) return;
    if (st.tool && st.tool !== 'pan') {
      const p = point(e);
      st.drawing = st.tool === 'brush' ? { tool: st.tool, color: st.color, width: st.lineWidth, points: [p] } : { tool: st.tool, color: st.color, width: st.lineWidth, start: p, end: p };
      redraw();
    } else {
      clearSwipeVisual(); applyTransform();
      st.panDrag = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, startTime: performance.now(), startTx: st.viewTx, startTy: st.viewTy, moved: false, swipeAxis: null, swipeDx: 0 };
      frameRef.current?.classList.add('is-panning');
    }
  };

  const onPointerMove = (e) => {
    if (!st.activePointers.has(e.pointerId)) return;
    e.preventDefault();
    st.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (st.pinchState && st.activePointers.size >= 2) {
      const pts = [...st.activePointers.values()];
      const mx = (pts[0].x + pts[1].x) / 2, my = (pts[0].y + pts[1].y) / 2;
      const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const ns = Math.max(1, Math.min(6, st.pinchState.startScale * (dist / st.pinchState.startDist)));
      const { baseLeft, baseTop } = getMetrics();
      const lx = mx - (baseLeft + st.pinchState.startTx), ly = my - (baseTop + st.pinchState.startTy);
      const ratio = ns / st.pinchState.startScale;
      const next = clampView(ns, mx - baseLeft - lx * ratio, my - baseTop - ly * ratio);
      st.viewScale = next.scale; st.viewTx = next.tx; st.viewTy = next.ty;
      applyTransform(); return;
    }
    if (st.drawing) {
      const p = point(e);
      if (st.drawing.tool === 'brush') st.drawing.points.push(p); else st.drawing.end = p;
      redraw(); return;
    }
    if (st.panDrag && st.panDrag.pointerId === e.pointerId) {
      const dx = e.clientX - st.panDrag.startX, dy = e.clientY - st.panDrag.startY;
      if (Math.hypot(dx, dy) > 3) { st.panDrag.moved = true; st.lbBlankDown = false; }
      if (st.viewScale > 1.001) {
        const next = clampView(st.viewScale, st.panDrag.startTx + dx, st.panDrag.startTy + dy);
        st.viewTx = next.tx; st.viewTy = next.ty; applyTransform();
      } else if (gallery.length > 1) {
        if (!st.panDrag.swipeAxis) {
          if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.15) st.panDrag.swipeAxis = 'x';
          else if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx) * 1.15) st.panDrag.swipeAxis = 'y';
        }
        if (st.panDrag.swipeAxis === 'x') {
          st.panDrag.swipeDx = dx;
          const canvas = canvasRef.current;
          if (canvas) {
            const frameW = frameRef.current?.clientWidth || window.innerWidth || 360;
            canvas.style.transition = 'none';
            canvas.style.transform = `translate3d(${dx.toFixed(1)}px, 0, 0)`;
            canvas.style.opacity = String(Math.max(0.45, 1 - Math.abs(dx) / (frameW * 1.35)));
          }
        }
      }
    }
  };

  const onPointerEnd = (e) => {
    st.activePointers.delete(e.pointerId);
    if (st.drawing) { e.preventDefault(); st.strokes.push(st.drawing); st.drawing = null; st.hasMutated = true; pushHistory(); redraw(); scheduleAutoSave(); }
    if (st.pinchState && st.activePointers.size < 2) {
      st.pinchState = null;
      if (st.activePointers.size === 1) { const [pid, pt] = [...st.activePointers.entries()][0]; st.panDrag = { pointerId: pid, startX: pt.x, startY: pt.y, startTime: performance.now(), startTx: st.viewTx, startTy: st.viewTy, moved: true, swipeAxis: 'none', swipeDx: 0 }; }
    }
    if (st.panDrag && st.panDrag.pointerId === e.pointerId) {
      const drag = st.panDrag;
      st.panDrag = null; frameRef.current?.classList.remove('is-panning');
      if (drag.swipeAxis === 'x' && gallery.length > 1 && st.viewScale <= 1.001) {
        const dx = drag.swipeDx;
        const dt = Math.max(1, performance.now() - drag.startTime);
        const vx = Math.abs(dx) / dt;
        const frameW = frameRef.current?.clientWidth || window.innerWidth || 360;
        const threshold = Math.min(84, Math.max(48, frameW * 0.18));
        const shouldSwitch = e.type === 'pointerup' && (Math.abs(dx) >= threshold || (Math.abs(dx) >= 22 && vx >= 0.35));
        if (shouldSwitch) {
          const delta = dx < 0 ? 1 : -1;
          st.enterFromDir = delta;
          step(delta);
        } else {
          const canvas = canvasRef.current;
          if (canvas) {
            clearSwipeVisual();
            canvas.style.transition = 'transform 180ms cubic-bezier(.22, 1, .36, 1), opacity 180ms ease';
            canvas.style.transform = 'translate3d(0, 0, 0)';
            canvas.style.opacity = '1';
            st.swipeAnimTimer = setTimeout(() => {
              st.swipeAnimTimer = null;
              clearSwipeVisual();
              applyTransform();
            }, 200);
          }
        }
      } else if (!drag.moved && e.type === 'pointerup' && e.pointerType === 'touch') {
        const now = Date.now();
        if (now - st.lastTap.time < 320 && Math.hypot(e.clientX - st.lastTap.x, e.clientY - st.lastTap.y) < 32) {
          if (st.viewScale > 1.01) resetView(); else setZoom(2.5, e.clientX, e.clientY);
          st.lastTap.time = 0;
        } else st.lastTap = { time: now, x: e.clientX, y: e.clientY };
      }
    }
  };

  const copyImage = async () => {
    const canvas = canvasRef.current;
    if (!st.baseImage || !canvas?.width || !canvas?.height) { toast('图片尚未加载完成'); return; }
    try {
      let srcCanvas = canvas;
      const maxEdge = Math.max(canvas.width, canvas.height);
      if (maxEdge > 2560) {
        const scale = 2048 / maxEdge;
        srcCanvas = document.createElement('canvas');
        srcCanvas.width = Math.max(1, Math.round(canvas.width * scale));
        srcCanvas.height = Math.max(1, Math.round(canvas.height * scale));
        srcCanvas.getContext('2d')?.drawImage(canvas, 0, 0, srcCanvas.width, srcCanvas.height);
      }
      const dataUrl = srcCanvas.toDataURL('image/png');
      const blob = await new Promise((res) => { try { srcCanvas.toBlob(res, 'image/png'); } catch { res(null); } });
      const plain = String(gallery[st.curIdx]?.name || gallery[st.curIdx]?.label || '图片');
      const html = `<img data-agy-att="1" data-att-name="${clipboardEscapeHtml(plain)}" alt="${clipboardEscapeHtml(plain)}" src="${dataUrl}" style="max-width:240px;max-height:180px;vertical-align:middle;" />`;
      const res = typeof copyRichClipboardPayload === 'function' ? await copyRichClipboardPayload({ plain, html, pngBlob: blob }) : { ok: false };
      if (!res?.ok) { toast('复制失败，请重试', { tone: 'err' }); return; }
      setCopied(true); setTimeout(() => setCopied(false), 1200);
      toast('已复制图片');
    } catch { toast('复制失败，图片过大或跨域受限', { tone: 'err' }); }
  };

  const isBlank = (tgt) => Boolean(tgt === lbRef.current || tgt === cardRef.current || tgt === frameRef.current);

  return (
    <div
      ref={lbRef}
      id="mediaLightbox"
      className="media-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="图片预览与标注"
      onPointerDown={(e) => { st.lbBlankDown = isBlank(e.target); st.lbDownX = e.clientX || 0; st.lbDownY = e.clientY || 0; }}
      onClick={(e) => {
        if (!st.lbBlankDown || st.drawing) { st.lbBlankDown = false; return; }
        st.lbBlankDown = false;
        if (!isBlank(e.target) || Math.hypot((e.clientX || 0) - st.lbDownX, (e.clientY || 0) - st.lbDownY) > 14) return;
        flushAutoSave(); closeMediaLightbox();
      }}
    >
      <button type="button" className="media-lightbox-close" title="关闭 (Esc)" aria-label="关闭" onClick={() => { flushAutoSave(); closeMediaLightbox(); }}>
        <IconMount name="close" fallback="×" />
      </button>
      <div ref={cardRef} className="media-lightbox-card">
        <div className="annotate-toolbar" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
          {TOOLS.map(([id, label, glyph]) => (
            <button
              key={id}
              type="button"
              className={`annotate-tool${id === (tool || 'pan') ? ' on' : ''}`}
              title={label}
              aria-label={label}
              onClick={() => setTool((t) => ((id === 'pan' || t === id) ? null : id))}
              {...(id === 'pan' ? { dangerouslySetInnerHTML: { __html: glyph } } : { children: glyph })}
            />
          ))}
          <input type="color" className="annotate-color" title="画笔颜色" aria-label="标注颜色" value={color} onChange={(e) => setColor(e.target.value)} />
          <input type="range" className="annotate-width" min="2" max="18" title="线条粗细" aria-label="线条粗细" value={String(lineWidth)} onChange={(e) => setLineWidth(Number(e.target.value) || 5)} />
          <button type="button" className="annotate-tool text" title="撤销 (Ctrl+Z)" disabled={st.historyIdx <= 0} onClick={undo}>撤销</button>
          <button type="button" className="annotate-tool text" disabled={st.strokes.length === 0} onClick={() => { if (!st.strokes.length) return; st.strokes = []; st.hasMutated = true; pushHistory(); redraw(); scheduleAutoSave(); }}>清除</button>
          <button
            type="button"
            className="annotate-tool text"
            title="退回本次打开前的原图"
            disabled={!st.originalImage || (!st.hasMutated && !st.hasSavedOverwrite)}
            onClick={() => {
              if (!st.originalImage || (!st.hasMutated && !st.hasSavedOverwrite)) return;
              clearTimeout(st.autoSaveTimer); st.autoSaveTimer = null;
              st.strokes = []; st.history = [[]]; st.historyIdx = 0; st.baseImage = st.originalImage;
              st.hasMutated = true; redraw(); commitAnnotation();
              st.hasMutated = false; st.hasSavedOverwrite = false; bump(); toast('已还原原图');
            }}
          >
            还原原图
          </button>
          <button type="button" className="annotate-tool text" title="复制图片（可粘贴到输入框、收藏夹或外部软件）" onClick={copyImage}>{copied ? '已复制' : '复制'}</button>
        </div>
        <div
          ref={frameRef}
          className={`media-lightbox-frame annotate-stage${tool && tool !== 'pan' ? ' is-drawing' : ''}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onDoubleClick={(e) => { if (e.target.closest?.('.media-lightbox-zoom') || (tool && tool !== 'pan')) return; e.preventDefault(); if (st.viewScale > 1.01) resetView(); else setZoom(2.5, e.clientX, e.clientY); }}
        >
          <canvas ref={canvasRef} className="media-lightbox-media annotate-canvas" />
          {gallery.length > 1 && (
            <div className="media-lightbox-counter" aria-live="polite">{`${curIdx + 1} / ${gallery.length}`}</div>
          )}
          <button ref={zoomRef} type="button" className="media-lightbox-zoom" title="重置为适应屏幕" hidden onClick={(e) => { e.stopPropagation(); resetView(); }} onPointerDown={(e) => e.stopPropagation()}>100%</button>
        </div>
      </div>
      {gallery.length > 1 && (
        <>
          <button type="button" className="media-lightbox-nav prev" title="上一张 (←)" onClick={(e) => { e.stopPropagation(); step(-1); }}><IconMount name="chevron-left" fallback="‹" /></button>
          <button type="button" className="media-lightbox-nav next" title="下一张 (→)" onClick={(e) => { e.stopPropagation(); step(1); }}><IconMount name="chevron-right" fallback="›" /></button>
        </>
      )}
    </div>
  );
}

export function openMediaLightbox(items, startIdx = 0) {
  const gallery = (Array.isArray(items) ? items : [items]).filter((x) => x && x.src);
  if (!gallery.length) return;
  try { window.lightboxState?.flushAutoSave?.(); } catch { /* ignore */ }
  closeMediaLightbox({ immediate: true });
  const host = document.createElement('div');
  host.style.display = 'contents';
  document.body.appendChild(host);
  const root = createRoot(host);
  lbHost = host;
  lbRoot = root;
  root.render(<MediaLightboxView gallery={gallery} startIdx={Math.max(0, Math.min(gallery.length - 1, Number(startIdx) || 0))} />);
}
