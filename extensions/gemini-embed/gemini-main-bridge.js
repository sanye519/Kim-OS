(() => {
  'use strict';
  if (window === window.top) return;
  if (window.location.origin !== 'https://gemini.google.com') return;

  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0 && r.width > 2 && r.height > 2;
  }

  function findGeminiEditor() {
    const preferred = [
      'input-area-v2 rich-textarea .ql-editor[contenteditable="true"]',
      'input-area-v2 [contenteditable="true"][role="textbox"]',
      'rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      '[data-test-id="input-area"] [contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      'textarea',
    ];
    for (const sel of preferred) {
      const list = [...document.querySelectorAll(sel)].filter((el) => {
        if (!isVisible(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 80 && r.height > 16;
      });
      if (list.length) return list[0];
    }
    return null;
  }

  function findSubmitButton(editor) {
    const matchSend = (b) => {
      const aria = norm(b.getAttribute('aria-label') || '');
      const testId = norm(b.getAttribute('data-test-id') || '');
      const cls = String(b.className || '');
      const txt = norm(b.textContent || '');
      if (/(?:停止|Stop)/i.test(aria) || /stop/i.test(testId)) return false;
      return /(?:发送|提交|Send\s*message|Send|Submit)/i.test(aria)
        || /send-button/i.test(testId)
        || /\bsend-button\b/i.test(cls)
        || /^send$/i.test(txt);
    };
    const composer = editor?.closest?.('input-area-v2, .input-area-container, [data-test-id="input-area"], form');
    if (composer) {
      const local = [...composer.querySelectorAll('button, [role="button"]')].filter(isVisible);
      const hit = local.find(matchSend);
      if (hit) return hit;
    }
    const all = [...document.querySelectorAll('button, [role="button"]')].filter(isVisible);
    return all.find(matchSend) || null;
  }

  function focusAndSelect(editor, selectAll = false) {
    editor.focus();
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      if (selectAll) {
        range.selectNodeContents(editor);
      } else {
        range.selectNodeContents(editor);
        range.collapse(false);
      }
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    } catch { /* ignore */ }
  }

  function fillGeminiEditor(text) {
    const value = String(text || '');
    const wantNorm = norm(value);
    const editor = findGeminiEditor();
    if (!editor) return { ok: false, method: 'noEditor' };

    const tag = String(editor.tagName || '').toLowerCase();
    const readTxt = () => norm(tag === 'textarea' || tag === 'input' ? (editor.value || '') : (editor.textContent || ''));
    const probePrefix = wantNorm.slice(0, Math.min(28, wantNorm.length));
    const hasFilled = () => {
      const cur = readTxt();
      return Boolean(cur && (cur === wantNorm || (probePrefix && cur.includes(probePrefix))));
    };

    if (tag === 'textarea' || tag === 'input') {
      editor.focus();
      const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(editor, value);
      else editor.value = value;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: hasFilled(), method: 'nativeValue' };
    }

    // Clear existing content first
    if (readTxt()) {
      focusAndSelect(editor, true);
      try { editor.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true, composed: true })); } catch { /* ignore */ }
      try { document.execCommand('delete', false); } catch { /* ignore */ }
    }

    // 1) Quill / Angular rich-textarea prefers ClipboardEvent('paste')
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

    // 2) Fallback: execCommand('insertText')
    focusAndSelect(editor, true);
    try { document.execCommand('insertText', false, value); } catch { /* ignore */ }
    if (hasFilled()) {
      try { editor.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: value, bubbles: true, composed: true })); } catch { /* ignore */ }
      return { ok: true, method: 'mainExecCommand' };
    }

    // 3) Fallback: InputEvent('beforeinput')
    focusAndSelect(editor, true);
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

    return { ok: false, method: 'failed', currentLen: readTxt().length };
  }

  function inspectGeminiComposer() {
    const editor = findGeminiEditor();
    const submitBtn = findSubmitButton(editor);
    let submitState = null;
    if (submitBtn) {
      const r = submitBtn.getBoundingClientRect();
      submitState = {
        disabled: Boolean(submitBtn.disabled) || submitBtn.getAttribute('aria-disabled') === 'true',
        ariaLabel: norm(submitBtn.getAttribute('aria-label') || ''),
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      };
    }
    return {
      ok: true,
      docHasFocus: document.hasFocus(),
      editorFound: Boolean(editor),
      editorTag: editor ? String(editor.tagName || '').toLowerCase() : '',
      submitState,
    };
  }

  document.addEventListener('agy-gemini-main-req', () => {
    const raw = document.documentElement.dataset.agyGeminiMainReq;
    delete document.documentElement.dataset.agyGeminiMainReq;
    if (!raw) return;
    let detail;
    try { detail = JSON.parse(raw); } catch { return; }
    const reqId = String(detail?.reqId || '');
    const cmd = String(detail?.cmd || '');
    if (!reqId) return;
    let result;
    try {
      if (cmd === 'inspect') {
        result = inspectGeminiComposer();
      } else if (cmd === 'fill') {
        result = fillGeminiEditor(detail.text);
      } else {
        result = { ok: false, error: `unknown cmd ${cmd}` };
      }
    } catch (err) {
      result = { ok: false, error: err?.message || String(err) };
    }
    try {
      document.documentElement.dataset.agyGeminiMainRes = JSON.stringify({ reqId, result });
    } catch (err) {
      document.documentElement.dataset.agyGeminiMainRes = JSON.stringify({ reqId, result: { ok: false, error: String(err) } });
    }
  });
})();
