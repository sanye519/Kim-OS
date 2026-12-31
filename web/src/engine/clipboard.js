/**
 * 富文本 / 图文剪贴板引擎（支持安全上下文 Clipboard API 与移动端/非 HTTPS execCommand 双轨回退）。
 * 从 engine/core.js 独立拆出。
 */
async function copyTextSafe(text) {
  const str = String(text ?? '');
  if (!str) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) return true;
  } catch { /* ignore */ }
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

function clipboardEscapeHtml(text) {
  return String(text ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function clipboardTextToHtml(text) {
  return clipboardEscapeHtml(text).replace(/\r?\n/g, '<br>');
}

function isSafeClipboardUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/^javascript:/i.test(s) || /^data:text\/html/i.test(s)) return false;
  return /^(?:\/|https?:\/\/|blob:)/i.test(s);
}

function serializeClipboardFileMeta(f) {
  if (!f || typeof f !== 'object') return null;
  const name = String(f.name || 'file').trim() || 'file';
  const savedPath = String(f.savedPath || '').trim();
  const sourcePath = String(f.sourcePath || '').trim();
  const rawUrl = String(f.url || '').trim();
  const url = isSafeClipboardUrl(rawUrl) ? rawUrl : '';
  const file = String(f.file || '').trim();
  if (!savedPath && !sourcePath && !url && !file) return null;
  const meta = {
    name,
    size: Number(f.size || 0) || 0,
    mimeType: String(f.mimeType || 'application/octet-stream'),
    kind: String(f.kind || ''),
    savedPath,
    sourcePath,
    url,
  };
  if (file) meta.file = file;
  if (Array.isArray(f.archiveEntries) && f.archiveEntries.length) {
    meta.archiveEntries = f.archiveEntries.slice(0, 24);
  }
  if (Number(f.archiveTotal || 0) > 0) meta.archiveTotal = Number(f.archiveTotal);
  return meta;
}

function buildClipboardFileHtml(f, { inline = true } = {}) {
  const meta = serializeClipboardFileMeta(f);
  if (!meta) return '';
  const jsonText = JSON.stringify(meta);
  const inlineFlag = inline ? '1' : '0';
  return `<span data-agy-file-att="1" data-agy-file-inline="${inlineFlag}" data-agy-file="${clipboardEscapeHtml(jsonText)}">@${clipboardEscapeHtml(meta.name)}</span>`;
}

function parseClipboardFileMeta(node) {
  if (!node || typeof node.getAttribute !== 'function') return null;
  const raw = node.getAttribute('data-agy-file');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return serializeClipboardFileMeta(parsed);
  } catch {
    return null;
  }
}

function serializeClipboardQuoteMeta(q) {
  if (!q || typeof q !== 'object') return null;
  const text = String(q.text || '').trim();
  if (!text) return null;
  const meta = { text };
  if (q.sourceMsgId) meta.sourceMsgId = String(q.sourceMsgId);
  if (q.path) meta.path = String(q.path);
  if (Number.isFinite(Number(q.startLine)) && Number(q.startLine) > 0) meta.startLine = Number(q.startLine);
  if (Number.isFinite(Number(q.endLine)) && Number(q.endLine) > 0) meta.endLine = Number(q.endLine);
  return meta;
}

function buildClipboardQuoteHtml(q) {
  const meta = serializeClipboardQuoteMeta(q);
  if (!meta) return '';
  return `<blockquote data-agy-quote="1" data-agy-quote-meta="${clipboardEscapeHtml(JSON.stringify(meta))}">${clipboardTextToHtml(meta.text)}</blockquote>`;
}

function parseClipboardQuoteMeta(node) {
  if (!node || typeof node.getAttribute !== 'function') return null;
  const raw = node.getAttribute('data-agy-quote-meta');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const valid = serializeClipboardQuoteMeta(parsed);
      if (valid) return valid;
    } catch { /* fall back to textContent */ }
  }
  const fallbackText = String(node.textContent || '').trim();
  return fallbackText ? { text: fallbackText } : null;
}

async function resolveClipboardImageDataUrl(src) {
  const raw = String(src || '').trim();
  if (!raw) return '';
  if (/^data:image\//i.test(raw)) return raw;
  let fetchUrl = raw;
  if (/^file:\/\//i.test(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
    let filePath = raw.replace(/^file:\/+/i, '');
    try { filePath = decodeURIComponent(filePath); } catch { /* keep raw */ }
    if (/^\/[A-Za-z]:[\\/]/.test(filePath)) filePath = filePath.slice(1);
    fetchUrl = '/api/fs/local-file?path=' + encodeURIComponent(filePath);
  }
  try {
    const res = await fetch(fetchUrl);
    if (!res.ok) return raw;
    const blob = await res.blob();
    if (!blob.type.startsWith('image/') || blob.size <= 0 || blob.size > 20 * 1024 * 1024) return raw;
    return await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || raw));
      fr.onerror = () => resolve(raw);
      fr.readAsDataURL(blob);
    });
  } catch {
    return raw;
  }
}

function execCommandCopyRich({ plain, html } = {}) {
  const plainText = String(plain ?? '');
  const htmlText = String(html || '');
  if (!htmlText || typeof document === 'undefined') return false;
  let div = null;
  let onCopy = null;
  let wrote = false;
  const prevActive = document.activeElement;
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
  const prevRanges = [];
  if (sel) {
    for (let i = 0; i < sel.rangeCount; i++) {
      try { prevRanges.push(sel.getRangeAt(i).cloneRange()); } catch { /* ignore */ }
    }
  }
  try {
    div = document.createElement('div');
    div.contentEditable = 'true';
    div.setAttribute('aria-hidden', 'true');
    div.style.cssText = 'position:fixed;left:-99999px;top:0;width:800px;height:auto;overflow:hidden;opacity:0;pointer-events:none;z-index:-1;';
    div.innerHTML = htmlText;
    document.body.appendChild(div);
    onCopy = (e) => {
      if (!e.clipboardData) return;
      e.preventDefault();
      e.stopPropagation();
      e.clipboardData.setData('text/plain', plainText);
      e.clipboardData.setData('text/html', htmlText);
      wrote = true;
    };
    document.addEventListener('copy', onCopy, true);
    const range = document.createRange();
    range.selectNodeContents(div);
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
    const cmdOk = document.execCommand('copy');
    return wrote && cmdOk !== false;
  } catch {
    return false;
  } finally {
    if (onCopy) document.removeEventListener('copy', onCopy, true);
    try { div?.remove(); } catch { /* ignore */ }
    if (sel) {
      try {
        sel.removeAllRanges();
        prevRanges.forEach((r) => sel.addRange(r));
      } catch { /* ignore */ }
    }
    if (prevActive && prevActive.isConnected && prevActive !== document.activeElement) {
      try { prevActive.focus?.({ preventScroll: true }); } catch { /* ignore */ }
    }
  }
}

async function copyRichClipboardPayload({ plain, html, pngBlob = null } = {}) {
  const plainText = String(plain ?? '');
  const htmlText = String(html || '');
  if (htmlText && window.isSecureContext && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    try {
      if (pngBlob && pngBlob.size > 0) {
        try {
          await navigator.clipboard.write([new ClipboardItem({
            'image/png': pngBlob,
            'text/plain': new Blob([plainText], { type: 'text/plain' }),
            'text/html': new Blob([htmlText], { type: 'text/html' }),
          })]);
          return { ok: true, rich: true };
        } catch { /* retry without image/png flavor */ }
      }
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([plainText], { type: 'text/plain' }),
        'text/html': new Blob([htmlText], { type: 'text/html' }),
      })]);
      return { ok: true, rich: true };
    } catch { /* fall through to execCommand rich copy */ }
  }
  if (htmlText && execCommandCopyRich({ plain: plainText, html: htmlText })) {
    return { ok: true, rich: true };
  }
  return { ok: await copyTextSafe(plainText), rich: false };
}

function isMeaningfulClipboardImg(imgEl) {
  if (!imgEl || imgEl.nodeType !== 1 || String(imgEl.nodeName).toUpperCase() !== 'IMG') return false;
  if (imgEl.hasAttribute?.('data-agy-att')) return true;
  const src = String(imgEl.getAttribute('src') || '').trim();
  if (!src || /^javascript:/i.test(src)) return false;
  const numDim = (v) => {
    const m = /^\s*(\d+(?:\.\d+)?)/.exec(String(v || ''));
    return m ? Number(m[1]) : 0;
  };
  const w = numDim(imgEl.getAttribute('width') || imgEl.style?.width || imgEl.style?.maxWidth);
  const h = numDim(imgEl.getAttribute('height') || imgEl.style?.height || imgEl.style?.maxHeight);
  if ((w > 0 && w <= 24 && h >= 0 && h <= 48) || (h > 0 && h <= 24 && w >= 0 && w <= 48)) return false;
  const dm = /^data:image\/[\w.+-]+;base64,([\s\S]+)$/i.exec(src);
  if (dm && dm[1].replace(/\s+/g, '').length < 128) return false;
  return true;
}

function richFragmentToClipboardPayload(sourceNode, opts = {}) {
  if (!sourceNode) return { plain: '', html: '', images: 0 };
  const host = document.createElement('div');
  if (sourceNode.nodeType === 11) host.appendChild(sourceNode.cloneNode(true));
  else if (sourceNode.nodeType === 1) host.innerHTML = sourceNode.innerHTML;
  else return { plain: String(sourceNode.textContent || ''), html: '', images: 0 };

  host.querySelectorAll('script, style, noscript, svg, .md-code-copy, .quote-float-bar, .sel-float-bar').forEach((n) => n.remove());
  host.querySelectorAll('button').forEach((btn) => {
    btn.replaceWith(...btn.childNodes);
  });

  const imgs = [];
  const maxImages = Math.max(1, Number(opts.maxImages) || 30);
  for (const img of [...host.querySelectorAll('img')]) {
    if (imgs.length >= maxImages || !isMeaningfulClipboardImg(img)) {
      img.remove();
      continue;
    }
    const rawSrc = String(img.getAttribute('src') || '').trim();
    let absSrc = rawSrc;
    if (!/^data:/i.test(rawSrc)) {
      try { absSrc = new URL(rawSrc, location.href).href; } catch { /* keep raw */ }
    }
    const idx = imgs.length + 1;
    const name = String(img.getAttribute('data-att-name') || '').trim()
      || (String(img.getAttribute('alt') || '').trim() && !/^\[图片 \d+\]$/.test(img.getAttribute('alt')) ? img.getAttribute('alt').trim() : `图片 ${idx}`);
    imgs.push({ src: absSrc, name });
    img.setAttribute('data-agy-att', '1');
    img.setAttribute('data-att-name', name);
    img.setAttribute('alt', `图片 ${idx}`);
    img.setAttribute('src', absSrc);
    img.removeAttribute('srcset');
    img.setAttribute('style', 'max-width:240px;max-height:180px;vertical-align:middle;');
    if (img.className) img.removeAttribute('class');
  }

  if (!imgs.length) {
    const plainOnly = String(sourceNode.textContent || '');
    return { plain: plainOnly, html: '', images: 0, sources: [] };
  }

  const plainRoot = host.cloneNode(true);
  [...plainRoot.querySelectorAll('img[data-agy-att]')].forEach((im, i) => {
    im.replaceWith(document.createTextNode(`[图片 ${i + 1}]`));
  });
  let plain = '';
  const walkText = (node) => {
    if (!node) return;
    if (node.nodeType === 3) { plain += node.nodeValue || ''; return; }
    if (node.nodeType !== 1) return;
    if (node.nodeName === 'BR') { plain += '\n'; return; }
    const block = /^(DIV|P|LI|H[1-6]|PRE|BLOCKQUOTE|TR|SECTION|ARTICLE)$/.test(node.nodeName);
    if (block && plain && !plain.endsWith('\n')) plain += '\n';
    for (const ch of node.childNodes) walkText(ch);
    if (block && plain && !plain.endsWith('\n')) plain += '\n';
  };
  for (const ch of plainRoot.childNodes) walkText(ch);

  const htmlWrap = document.createElement('div');
  for (const ch of [...host.childNodes]) htmlWrap.appendChild(ch);
  return { plain: plain.replace(/\n{3,}/g, '\n\n').trim(), html: htmlWrap.innerHTML, images: imgs.length, sources: imgs };
}

async function collectImagesFromRichRoot(sourceNode, maxImages = 12, resolveSrc = resolveClipboardImageDataUrl) {
  if (!sourceNode || typeof resolveSrc !== 'function') return [];
  const host = document.createElement('div');
  if (sourceNode.nodeType === 11) host.appendChild(sourceNode.cloneNode(true));
  else if (sourceNode.nodeType === 1) host.innerHTML = sourceNode.innerHTML;
  const out = [];
  const seen = new Set();
  for (const img of host.querySelectorAll('img')) {
    if (out.length >= maxImages) break;
    if (!isMeaningfulClipboardImg(img)) continue;
    const rawSrc = String(img.getAttribute('src') || '').trim();
    if (!rawSrc || seen.has(rawSrc)) continue;
    seen.add(rawSrc);
    try {
      const dataUrl = await resolveSrc(rawSrc);
      const m = /^data:(image\/[\w.+-]+);base64,([\s\S]+)$/i.exec(String(dataUrl || ''));
      if (!m) continue;
      const data = m[2].replace(/\s+/g, '');
      if (data.length < 16) continue;
      const name = String(img.getAttribute('data-att-name') || img.getAttribute('alt') || '').trim()
        || `image-${out.length + 1}.${m[1].split('/')[1] || 'png'}`;
      out.push({ name, mimeType: m[1].toLowerCase(), data, size: Math.floor(data.length * 0.75) });
    } catch { /* skip unreadable image */ }
  }
  return out;
}

async function buildMarkdownImageRichCopy(raw) {
  const text = String(raw || '');
  const re = /!\[([^\]]{0,240})\]\(([^)\n]{1,2048})\)/g;
  if (!re.test(text)) return null;
  re.lastIndex = 0;
  let html = '';
  let last = 0;
  let count = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const alt = String(m[1] || '').trim() || `图片 ${count + 1}`;
    const url = String(m[2] || '').trim().replace(/&amp;/g, '&');
    const src = await resolveClipboardImageDataUrl(url);
    if (!src || /^javascript:/i.test(src)) continue;
    html += clipboardTextToHtml(text.slice(last, m.index));
    html += `<img data-agy-att="1" data-att-name="${clipboardEscapeHtml(alt)}" alt="${clipboardEscapeHtml(alt)}" src="${clipboardEscapeHtml(src)}" style="max-width:240px;max-height:180px;vertical-align:middle;" />`;
    last = m.index + m[0].length;
    count += 1;
  }
  if (!count) return null;
  html += clipboardTextToHtml(text.slice(last));
  return { plain: text, html, images: count };
}

function makeCopyBtn(getText, getRich) {
  return makeIconBtn('copy', '⧉', '复制', async (b) => {
    let ok = false;
    let richImages = 0;
    try {
      const val = String(typeof getText === 'function' ? getText() : getText || '');
      if (typeof getRich === 'function') {
        const payload = await getRich();
        if (payload?.html) {
          const res = await copyRichClipboardPayload(payload);
          ok = res.ok;
          if (res.rich) richImages = Number(payload.images || 0);
        }
        if (!ok && val) ok = await copyTextSafe(val);
      } else {
        ok = await copyTextSafe(val);
      }
    } catch { ok = false; }
    if (ok && window.kimiIcon) {
      b.innerHTML = '';
      b.appendChild(window.kimiIcon('check'));
      b.style.color = 'var(--ok)';
      setTimeout(() => {
        b.innerHTML = '';
        b.appendChild(window.kimiIcon('copy'));
        b.style.color = '';
      }, 1100);
    }
    if (!ok) toast('复制失败', { tone: 'err' });
  });
}

if (typeof window !== 'undefined') {
  Object.assign(window, {
    copyTextSafe, clipboardEscapeHtml, clipboardTextToHtml, resolveClipboardImageDataUrl,
    serializeClipboardFileMeta, buildClipboardFileHtml, parseClipboardFileMeta,
    serializeClipboardQuoteMeta, buildClipboardQuoteHtml, parseClipboardQuoteMeta,
    copyRichClipboardPayload, isMeaningfulClipboardImg, richFragmentToClipboardPayload,
    collectImagesFromRichRoot, buildMarkdownImageRichCopy, makeCopyBtn,
  });
}
