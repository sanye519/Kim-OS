(() => {
  'use strict';
  if (window === window.top) return;
  const origin = window.location.origin;
  if (origin !== 'https://flow.google.com' && origin !== 'https://labs.google' && origin !== 'https://flow.google') return;

  const recentVideoUrls = [];
  const seenVideoUrls = new Set();
  const recentImageUrls = [];
  const seenImageUrls = new Set();
  const deferredRevokes = new Set();
  let armedDownload = null;

  function recordImageUrl(raw, meta = {}) {
    const clean = String(raw || '').trim();
    if (!clean || (!clean.startsWith('https://') && !clean.startsWith('blob:')) || clean.length > 2600) return;
    if (/landing_page|banners|favicon|logo|avatar|googleusercontent\.com\/a\//i.test(clean)) return;
    if (seenImageUrls.has(clean)) return;
    seenImageUrls.add(clean);
    recentImageUrls.push({ t: Date.now(), url: clean, ...meta });
    if (recentImageUrls.length > 30) recentImageUrls.shift();
  }

  function recordVideoUrl(raw) {
    const clean = String(raw || '').trim();
    if (!clean || !clean.startsWith('https://') || clean.length > 2400) return;
    if (/landing_video|promo|hero|marketing|intro|favicon|logo|avatar/i.test(clean)) return;
    if (seenVideoUrls.has(clean)) return;
    seenVideoUrls.add(clean);
    recentVideoUrls.push({ t: Date.now(), url: clean });
    if (recentVideoUrls.length > 30) recentVideoUrls.shift();
  }

  function sniffVideoUrlsFromText(text) {
    if (!text || text.length > 2000000) return;
    const unescaped = text
      .replace(/\\u003d/gi, '=')
      .replace(/\\u0026/gi, '&')
      .replace(/\\\//g, '/');
    const urlRe = /https:\/\/(?:storage\.googleapis\.com|[^"'\s\\<>]*googlevideo\.com|[^"'\s\\<>]*googleusercontent\.com|flow\.google\.com\/asb|labs\.google)[^"'\s\\<>]{12,1800}/gi;
    let m;
    while ((m = urlRe.exec(unescaped)) !== null) {
      const u = m[0].replace(/[),.;]+$/, '');
      if (
        /\.mp4\b|\.webm\b|mime=video|videoplayback|video\/mp4|storage\.googleapis\.com\/[^"'\s]*video/i.test(u)
        || (/storage\.googleapis\.com\//i.test(u) && !/\.(?:png|jpe?g|webp|gif|svg|css|js|woff2?)(?:$|\?)/i.test(u))
      ) {
        recordVideoUrl(u);
      }
    }
  }

  // Lightweight fetch hook solely for fallback video-stream URL sniffing
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      const reqUrl = typeof args[0] === 'string' ? args[0] : String(args[0]?.url || '');
      return origFetch.apply(this, args).then((res) => {
        try {
          const ct = String(res?.headers?.get?.('content-type') || '').toLowerCase();
          const cl = Number(res?.headers?.get?.('content-length') || 0);
          if (ct.startsWith('video/')) {
            recordVideoUrl(reqUrl);
          } else if (ct.startsWith('image/') && (cl >= 80000 || /storage\.googleapis\.com|googleusercontent\.com|flow\.google\.com\/asb|upscale|download/i.test(reqUrl))) {
            recordImageUrl(reqUrl, { mimeType: ct.split(';')[0].trim(), size: cl, source: 'fetch' });
          } else if (res?.ok && /(?:batchexecute|aisandbox|flow\.google|labs\.google)/i.test(reqUrl) && /(?:json|text|javascript)/i.test(ct)) {
            res.clone().text().then(sniffVideoUrlsFromText).catch(() => {});
          }
        } catch { /* ignore */ }
        return res;
      });
    };
  }

  // Keep blob: URLs alive briefly while armedDownload is active so Flow's immediate revokeObjectURL doesn't break capture
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  if (typeof origCreateObjectURL === 'function') {
    URL.createObjectURL = function (obj) {
      const url = origCreateObjectURL.apply(this, arguments);
      try {
        if (armedDownload && Date.now() < armedDownload.armedUntil && obj && typeof obj === 'object') {
          const type = String(obj.type || '').toLowerCase();
          const size = Number(obj.size || 0);
          if (type.startsWith('image/') || type.startsWith('video/') || size >= 65536) {
            recordImageUrl(url, { mimeType: type, size, source: 'blob' });
            armedDownload.blobs.push({ url, type, size, t: Date.now() });
          }
        }
      } catch { /* ignore */ }
      return url;
    };
  }
  if (typeof origRevokeObjectURL === 'function') {
    URL.revokeObjectURL = function (url) {
      try {
        if (armedDownload && Date.now() < armedDownload.armedUntil && typeof url === 'string' && url.startsWith('blob:')) {
          deferredRevokes.add(url);
          setTimeout(() => {
            if (deferredRevokes.delete(url)) {
              try { origRevokeObjectURL.call(URL, url); } catch { /* ignore */ }
            }
          }, 20000);
          return;
        }
      } catch { /* ignore */ }
      return origRevokeObjectURL.apply(this, arguments);
    };
  }

  // Armed download interceptor: captures <a download href="blob:/https:"> clicks triggered by Flow's 2K/4K Download button
  const origAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (...args) {
    try {
      if (armedDownload && Date.now() < armedDownload.armedUntil) {
        const href = String(this.href || this.getAttribute?.('href') || '').trim();
        const dlName = String(this.download || this.getAttribute?.('download') || '').trim();
        const isDownloadLink = this.hasAttribute?.('download')
          || href.startsWith('blob:')
          || href.startsWith('data:image/')
          || /(?:storage\.googleapis\.com|googleusercontent\.com|flow\.google\.com\/asb|download)/i.test(href);
        if (href && isDownloadLink) {
          armedDownload.captured.push({ href, fileName: dlName, t: Date.now() });
          recordImageUrl(href, { fileName: dlName, source: 'anchor' });
          return;
        }
      }
    } catch { /* fallback to native click */ }
    return origAnchorClick.apply(this, args);
  };

  // Armed file-upload interceptor: supplies reference images to detached Angular <input type="file"> without opening OS picker
  let armedUpload = null;
  const origInputClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function (...args) {
    try {
      if (
        armedUpload
        && Date.now() < armedUpload.armedUntil
        && String(this.type || '').toLowerCase() === 'file'
      ) {
        const dt = new DataTransfer();
        let added = 0;
        for (const f of armedUpload.files) {
          if (!f?.dataBase64) continue;
          const bin = atob(String(f.dataBase64));
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dt.items.add(new File([bytes], f.name || `ref-${added + 1}.png`, { type: f.mimeType || 'image/png' }));
          added++;
          if (!this.multiple) break;
        }
        if (added > 0) {
          this.files = dt.files;
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          armedUpload.interceptedCount += added;
          return;
        }
      }
    } catch { /* fallback to native click */ }
    return origInputClick.apply(this, args);
  };

  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0 && r.width > 2 && r.height > 2;
  }

  function findEditorAndSubmit() {
    const editors = [...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')]
      .filter((el) => {
        if (!isVisible(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 80 && r.height > 18;
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        const inRightSidebar = r.left > window.innerWidth * 0.64 && r.width < window.innerWidth * 0.38;
        return { el, r, inRightSidebar, area: r.width * r.height };
      })
      .sort((a, b) => (Number(a.inRightSidebar) - Number(b.inRightSidebar)) || (b.area - a.area));

    const editorEntry = editors[0] || null;
    const editor = editorEntry?.el || null;

    let submitBtn = null;
    const matchSubmit = (b) => {
      const lbl = norm(`${b.getAttribute('aria-label') || ''} ${b.textContent || ''}`);
      return /(?:开始生成|生成图片|生成视频|生成|创建|发送|arrow_forward|arrow_upward|Generate|Submit|Send)/i.test(lbl);
    };
    if (editor) {
      const composer = editor.closest('form, [role="form"], [class*="composer"], [class*="prompt"], [class*="input"]')
        || editor.parentElement?.parentElement?.parentElement;
      if (composer) {
        const localBtns = [...composer.querySelectorAll('button, [role="button"]')].filter((b) => isVisible(b));
        submitBtn = localBtns.find(matchSubmit) || null;
      }
    }
    if (!submitBtn) {
      const btns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => isVisible(b));
      const matched = btns.filter(matchSubmit);
      if (editorEntry && matched.length > 1) {
        const ex = editorEntry.r.left + editorEntry.r.width / 2;
        const ey = editorEntry.r.top + editorEntry.r.height / 2;
        matched.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return Math.hypot(ra.left - ex, ra.top - ey) - Math.hypot(rb.left - ex, rb.top - ey);
        });
      }
      submitBtn = matched[0] || null;
    }
    return { editor, submitBtn, editorCount: editors.length };
  }

  function inspectComposer() {
    const { submitBtn, editorCount } = findEditorAndSubmit();
    let submitState = null;
    if (submitBtn) {
      const r = submitBtn.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      submitState = {
        disabled: Boolean(submitBtn.disabled),
        ariaDisabled: submitBtn.getAttribute('aria-disabled'),
        pointerEvents: window.getComputedStyle(submitBtn).pointerEvents,
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        hitTag: hit ? String(hit.tagName || '').toLowerCase() : null,
      };
    }
    return {
      ok: true,
      docHasFocus: document.hasFocus(),
      activeEl: document.activeElement ? `${String(document.activeElement.tagName || '').toLowerCase()}.${String(document.activeElement.className || '').slice(0, 50)}` : null,
      editorCount,
      submitState,
    };
  }

  function focusAndSelect(editor, selectAll = false) {
    editor.focus();
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      const leaf = editor.querySelector?.('p, span') || editor;
      if (selectAll) {
        range.selectNodeContents(editor);
      } else {
        range.selectNodeContents(leaf);
        range.collapse(false);
      }
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    } catch { /* ignore */ }
  }

  function fillViaMainWorld(text) {
    const value = String(text || '');
    const wantNorm = norm(value);
    const { editor } = findEditorAndSubmit();
    if (!editor) return { ok: false, method: 'noEditor' };

    const tag = String(editor.tagName || '').toLowerCase();
    const readTxt = () => norm(tag === 'textarea' || tag === 'input' ? (editor.value || '') : (editor.textContent || ''));
    const hasFilled = () => {
      const cur = readTxt();
      return Boolean(cur && (cur === wantNorm || cur.includes(wantNorm.slice(0, Math.min(24, wantNorm.length)))));
    };

    if (tag === 'textarea' || tag === 'input') {
      editor.focus();
      const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(editor, value);
      else editor.value = value;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, method: 'nativeValue' };
    }

    if (readTxt() && !hasFilled()) {
      focusAndSelect(editor, true);
      try { editor.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true, composed: true })); } catch { /* ignore */ }
      try { document.execCommand('delete', false); } catch { /* ignore */ }
    }

    // 1) Main-world ClipboardEvent('paste') — primary ProseMirror insertion path
    focusAndSelect(editor, false);
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', value);
      editor.dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
        composed: true,
      }));
    } catch { /* ignore */ }
    if (hasFilled()) {
      try { editor.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', data: value, bubbles: true, composed: true })); } catch { /* ignore */ }
      return { ok: true, method: 'mainPaste' };
    }

    // 2) Fallback: InputEvent('beforeinput')
    focusAndSelect(editor, false);
    try {
      editor.dispatchEvent(new InputEvent('beforeinput', {
        inputType: 'insertText',
        data: value,
        bubbles: true,
        cancelable: true,
        composed: true,
      }));
    } catch { /* ignore */ }
    if (hasFilled()) return { ok: true, method: 'mainBeforeInput' };

    // 3) Fallback: execCommand('insertText')
    focusAndSelect(editor, true);
    try { document.execCommand('insertText', false, value); } catch { /* ignore */ }
    if (hasFilled()) return { ok: true, method: 'mainExecCommand' };

    return { ok: false, method: 'failed' };
  }

  document.addEventListener('agy-flow-main-req', () => {
    const raw = document.documentElement.dataset.agyFlowMainReq;
    delete document.documentElement.dataset.agyFlowMainReq;
    if (!raw) return;
    let detail;
    try { detail = JSON.parse(raw); } catch { return; }
    const reqId = String(detail?.reqId || '');
    const cmd = String(detail?.cmd || '');
    if (!reqId) return;
    let result;
    try {
      if (cmd === 'inspect') {
        result = inspectComposer();
      } else if (cmd === 'fill') {
        result = fillViaMainWorld(detail.text);
      } else if (cmd === 'armFileUpload') {
        const files = Array.isArray(detail.files) ? detail.files : [];
        armedUpload = files.length
          ? { files, interceptedCount: 0, armedUntil: Date.now() + Math.min(20000, Math.max(3000, Number(detail.ttlMs) || 10000)) }
          : null;
        result = { ok: true, armed: Boolean(armedUpload), count: files.length };
      } else if (cmd === 'checkFileUpload') {
        result = { ok: true, interceptedCount: Number(armedUpload?.interceptedCount || 0) };
      } else if (cmd === 'disarmFileUpload') {
        const count = Number(armedUpload?.interceptedCount || 0);
        armedUpload = null;
        result = { ok: true, interceptedCount: count };
      } else if (cmd === 'armDownloadCapture') {
        const ttlMs = Math.min(180000, Math.max(5000, Number(detail.ttlMs) || 90000));
        armedDownload = {
          armedAt: Date.now(),
          armedUntil: Date.now() + ttlMs,
          captured: [],
          blobs: [],
        };
        result = { ok: true, armed: true };
      } else if (cmd === 'checkDownloadCapture') {
        const since = Number(detail.since || armedDownload?.armedAt || 0);
        const sniffed = recentImageUrls.filter((x) => x.t >= since);
        result = {
          ok: true,
          captured: armedDownload ? armedDownload.captured.slice(-10) : [],
          blobs: armedDownload ? armedDownload.blobs.slice(-10) : [],
          sniffed: sniffed.slice(-12),
        };
      } else if (cmd === 'disarmDownloadCapture') {
        const captured = armedDownload ? armedDownload.captured.slice(-10) : [];
        armedDownload = null;
        result = { ok: true, captured };
      } else if (cmd === 'getVideoCandidates') {
        const since = Number(detail.since || 0);
        const sniffed = recentVideoUrls.filter((x) => x.t >= since).map((x) => x.url);
        const perfUrls = [];
        try {
          const navStart = performance.timeOrigin || (Date.now() - performance.now());
          for (const e of performance.getEntriesByType('resource')) {
            const absT = navStart + Number(e.startTime || 0);
            if (since && absT < since - 1500) continue;
            const u = String(e.name || '');
            if (!u.startsWith('https://')) continue;
            if (/landing_video|promo|hero|marketing|intro|favicon|logo|avatar/i.test(u)) continue;
            const isVideoLike = e.initiatorType === 'video'
              || /\.mp4\b|\.webm\b|videoplayback|mime=video/i.test(u)
              || (/storage\.googleapis\.com|googlevideo\.com/i.test(u) && !/\.(?:png|jpe?g|webp|gif|svg|css|js)(?:$|\?)/i.test(u));
            if (isVideoLike && !perfUrls.includes(u)) perfUrls.push(u);
          }
        } catch { /* ignore */ }
        result = { ok: true, urls: [...new Set([...perfUrls, ...sniffed])] };
      } else {
        result = { ok: false, error: `unknown cmd ${cmd}` };
      }
    } catch (err) {
      result = { ok: false, error: err?.message || String(err) };
    }
    try {
      document.documentElement.dataset.agyFlowMainRes = JSON.stringify({ reqId, result });
    } catch (err) {
      document.documentElement.dataset.agyFlowMainRes = JSON.stringify({ reqId, result: { ok: false, error: String(err) } });
    }
  });
})();
