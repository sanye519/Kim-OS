'use strict';

/* ── markdown-lite ── */
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function safeHref(url) {
  const u = String(url || '').trim();
  return /^(https?:\/\/|mailto:)/i.test(u) ? u : '';
}

const REL_FILE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif|mp4|webm|mov|m4v|ogv|mkv|avi|wmv|mp3|wav|ogg|oga|m4a|flac|aac|opus|html?|md|markdown|pdf|docx?|xlsx?|xlsm|csv|tsv|zip|txt|json|log|py|js|mjs|cjs|ts|tsx|jsx|css|xml|ya?ml|ini|conf|sh|ps1)$/i;

function resolveWorkspaceRelPath(raw) {
  let clean = String(raw || '').trim().replace(/^["']|["']$/g, '');
  try { clean = decodeURIComponent(clean); } catch { /* keep raw */ }
  clean = clean.split(/[?#]/)[0].replace(/:\d+(?::\d+)?$/, '');
  if (!clean || /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/api\/)/i.test(clean) || !REL_FILE_EXT_RE.test(clean)) return '';
  const isExplicitRel = /^(?:\.{1,2}[\\/])/.test(clean);
  if (!isExplicitRel && !/[\\/]/.test(clean)) return '';
  const cwd = (typeof activeWorkspaceCwd === 'function' ? activeWorkspaceCwd() : '') || '';
  const normCwd = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normCwd) return '';
  const parts = normCwd.split('/');
  const prefix = parts.shift() || '';
  const stack = parts.filter(Boolean);
  for (const seg of clean.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (stack.length) stack.pop(); continue; }
    stack.push(seg);
  }
  return `${prefix ? prefix + '/' : '/'}${stack.join('/')}`;
}

function parseFileHref(url) {
  const u = String(url || '').trim();
  if (/^file:\/\//i.test(u)) {
    let p = u.replace(/^file:\/+/i, '');
    try { p = decodeURIComponent(p); } catch { /* ignore */ }
    p = p.replace(/#.*$/, '');
    if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
    return p;
  }
  if (/^[A-Za-z]:[\\/]/.test(u)) {
    return u.replace(/#.*$/, '');
  }
  return resolveWorkspaceRelPath(u);
}

const markdownStripUrlQueryHash = (u) => String(u || '').split('#')[0].split('?')[0];

function isVideoShareUrl(url) {
  return /(?:youtube\.com\/(?:watch|shorts|embed)|youtu\.be\/|bilibili\.com\/video\/|player\.bilibili\.com\/)/i.test(String(url || ''));
}

function isPreviewableMarkdownUrl(url) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) return false;
  if (isVideoShareUrl(u)) return true;
  const cleanPath = markdownStripUrlQueryHash(u);
  return IMAGE_LOCAL_EXT_RE.test(cleanPath)
    || /\.(mp4|webm|mov|m4v|ogv|mkv|avi|wmv|mp3|wav|ogg|oga|m4a|flac|aac|opus|md|markdown|html?|pdf)$/i.test(cleanPath);
}

function toVideoEmbedUrl(url) {
  const u = String(url || '').trim();
  try {
    const parsed = new URL(u);
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const id = parsed.pathname.slice(1).split('/')[0];
      return id ? `https://www.youtube.com/embed/${id}` : '';
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      if (parsed.pathname === '/watch') {
        const id = parsed.searchParams.get('v');
        return id ? `https://www.youtube.com/embed/${id}` : '';
      }
      if (parsed.pathname.startsWith('/shorts/')) {
        const id = parsed.pathname.split('/')[2];
        return id ? `https://www.youtube.com/embed/${id}` : '';
      }
      if (parsed.pathname.startsWith('/embed/')) return u;
    }
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      const m = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
      if (m) return `https://player.bilibili.com/player.html?bvid=${m[1]}&autoplay=0`;
    }
  } catch { /* ignore invalid url */ }
  return '';
}

function classifyMarkdownPreviewTarget(rawUrl) {
  const u = String(rawUrl || '').trim();
  if (!u) return null;
  const filePath = parseFileHref(u);
  if (filePath) {
    const clean = filePath.split(/[?#]/)[0];
    const name = clean.split(/[\\/]/).pop() || clean;
    if (IMAGE_LOCAL_EXT_RE.test(clean)) return { kind: 'image', localPath: filePath, name };
    if (/\.(mp4|webm|mov|m4v|ogv|mkv|avi|wmv)$/i.test(clean)) return { kind: 'video', localPath: filePath, name };
    if (/\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)$/i.test(clean)) return { kind: 'audio', localPath: filePath, name };
    if (/\.(html?)$/i.test(clean)) return { kind: 'html', localPath: filePath, name };
    if (/\.(md|markdown|pdf|docx|xlsx|xlsm|csv|tsv|zip|txt)$/i.test(clean)) return { kind: 'doc', localPath: filePath, name };
    return null;
  }
  if (!/^https?:\/\//i.test(u)) return null;
  const embed = toVideoEmbedUrl(u);
  if (embed) return { kind: 'embed', url: embed, externalUrl: u, name: '视频' };
  const clean = markdownStripUrlQueryHash(u);
  const rawBase = clean.split('/').pop() || '';
  let name = rawBase;
  try { name = decodeURIComponent(rawBase) || rawBase; } catch { /* keep raw */ }
  if (IMAGE_LOCAL_EXT_RE.test(clean)) return { kind: 'image', url: u, name: name || '图片预览' };
  if (/\.(mp4|webm|mov|m4v|ogv|mkv|avi|wmv)$/i.test(clean)) return { kind: 'video', url: u, externalUrl: u, name: name || '视频' };
  if (/\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)$/i.test(clean)) return { kind: 'audio', url: u, externalUrl: u, name: name || '音频' };
  if (/\.pdf$/i.test(clean)) return { kind: 'pdf', url: u, externalUrl: u, name: name || 'PDF' };
  if (/\.(html?)$/i.test(clean)) return { kind: 'html', url: u, externalUrl: u, name: name || '网页' };
  if (/\.(md|markdown)$/i.test(clean)) return { kind: 'md', url: u, name: name || '文档.md' };
  return null;
}

function openMarkdownUrlPreview(rawUrl, label) {
  const info = classifyMarkdownPreviewTarget(rawUrl);
  if (!info) return false;
  const fallbackName = String(label || '').trim();
  const name = info.name || fallbackName || '预览';
  if (info.localPath) {
    const localUrl = '/api/fs/local-file?path=' + encodeURIComponent(info.localPath);
    if (info.kind === 'image') {
      if (typeof openMediaLightbox === 'function') openMediaLightbox([{ src: localUrl, name }], 0);
      return true;
    }
    if (info.kind === 'doc') {
      if (typeof openDocPreviewModal === 'function') {
        openDocPreviewModal({
          name,
          savedPath: info.localPath,
          localPath: info.localPath,
          previewUrl: '/api/fs/local-preview?path=' + encodeURIComponent(info.localPath),
        });
      }
      return true;
    }
    if (info.kind === 'html') {
      if (typeof openDocPreviewModal === 'function') {
        fetch(localUrl).then((res) => {
          if (!res.ok) throw new Error(String(res.status));
          return res.text();
        }).then((html) => {
          openDocPreviewModal({
            name,
            savedPath: info.localPath,
            localPath: info.localPath,
            previewData: { ok: true, kind: 'html', srcdoc: html, name },
          });
        }).catch(() => {
          if (typeof toast === 'function') toast('HTML 预览加载失败');
        });
      }
      return true;
    }
    if (typeof openDocPreviewModal === 'function') {
      openDocPreviewModal({
        name,
        savedPath: info.localPath,
        localPath: info.localPath,
        previewData: { ok: true, kind: info.kind, url: localUrl, name },
      });
    }
    return true;
  }
  if (info.kind === 'image') {
    if (typeof openMediaLightbox === 'function') openMediaLightbox([{ src: info.url, name }], 0);
    return true;
  }
  if (info.kind === 'md') {
    fetch(info.url).then((res) => {
      if (!res.ok) throw new Error(String(res.status));
      return res.text();
    }).then((text) => {
      const mdName = /\.(md|markdown)$/i.test(name) ? name : `${name}.md`;
      openDocPreviewModal({
        name: mdName,
        previewData: { ok: true, kind: 'text', text, isMarkdown: true, truncated: false, name: mdName },
      });
    }).catch(() => {
      if (typeof toast === 'function') toast('无法内嵌预览，已在新窗口打开');
      window.open(info.url, '_blank', 'noopener');
    });
    return true;
  }
  if (typeof openDocPreviewModal === 'function') {
    openDocPreviewModal({
      name,
      previewData: {
        ok: true,
        kind: info.kind,
        url: info.url,
        name,
        ...(info.externalUrl ? { externalUrl: info.externalUrl } : {}),
      },
    });
  }
  return true;
}

/**
 * 依据 CommonMark 规则提取多反引号行内代码片段，避免 `` ` ``` ` `` 触发误匹配。
 */
function extractInlineCodeSpans(src) {
  const tokens = [];
  const text = String(src || '');
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      const next = text.indexOf('`', i);
      if (next === -1) {
        out += text.slice(i);
        break;
      }
      out += text.slice(i, next);
      i = next;
      continue;
    }
    let openLen = 0;
    while (i + openLen < text.length && text[i + openLen] === '`') openLen += 1;
    let search = i + openLen;
    let closeAt = -1;
    while (search < text.length) {
      const hit = text.indexOf('`', search);
      if (hit === -1) break;
      let runLen = 0;
      while (hit + runLen < text.length && text[hit + runLen] === '`') runLen += 1;
      if (runLen === openLen) {
        closeAt = hit;
        break;
      }
      search = hit + runLen;
    }
    if (closeAt === -1) {
      out += text.slice(i, i + openLen);
      i += openLen;
      continue;
    }
    let inner = text.slice(i + openLen, closeAt);
    if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner)) {
      inner = inner.slice(1, -1);
    }
    const id = '\x00CODE' + tokens.length + '\x00';
    const codeFilePath = parseFileHref(inner);
    tokens.push(codeFilePath
      ? '<code class="md-file-link md-inline-code-link" data-file-path="' + esc(codeFilePath) + '" title="' + esc(codeFilePath) + '（点击预览）">' + esc(inner) + '</code>'
      : '<code>' + esc(inner) + '</code>');
    out += id;
    i = closeAt + openLen;
  }
  return { raw: out, tokens };
}

function inlineMd(s) {
  const { raw, tokens } = extractInlineCodeSpans(s);
  const imgTokens = [];
  const linkTokens = [];
  let out = esc(raw)
    // 内联图片（支持本地图片 file:///...、/api/...、http(s) 图片地址与 data URI，点击可放大验收）
    .replace(/!\[([^\]]{0,240})\]\(([^)\n]{1,2048})\)/g, (m, alt, url) => {
      const cleanUrl = String(url || '').trim().replace(/&amp;/g, '&');
      let imgSrc = '';
      let imgName = String(alt || '').trim() || '图片预览';
      if (/^data:image\//i.test(cleanUrl)) {
        imgSrc = cleanUrl;
      } else if (/^\/api\/(?:fs\/local-file|ideas\/media)\b/i.test(cleanUrl)) {
        imgSrc = cleanUrl;
      } else if (/^https?:\/\//i.test(cleanUrl) && IMAGE_LOCAL_EXT_RE.test(markdownStripUrlQueryHash(cleanUrl))) {
        imgSrc = cleanUrl;
      } else {
        const filePath = parseFileHref(cleanUrl);
        if (filePath && IMAGE_LOCAL_EXT_RE.test(filePath)) {
          imgSrc = '/api/fs/local-file?path=' + encodeURIComponent(filePath);
          imgName = String(alt || '').trim() || filePath.replace(/^.*[\\/]/, '') || '图片预览';
        }
      }
      if (!imgSrc) return m;
      const id = '\x00IMG' + imgTokens.length + '\x00';
      imgTokens.push(
        '<span class="md-inline-img-wrap">'
        + '<img class="md-inline-img" src="' + esc(imgSrc) + '" alt="' + esc(imgName) + '" title="' + esc(imgName) + '（点击放大）" loading="lazy" data-lightbox-src="' + esc(imgSrc) + '" data-lightbox-name="' + esc(imgName) + '">'
        + '</span>'
      );
      return id;
    })
    // 标签与地址都限定长度：未闭合的「[a](」大量重复时回溯从二次方降为线性
    .replace(/\[([^\]]{1,500})\]\(([^)\n]{1,2048})\)/g, (m, label, url) => {
      const cleanUrl = String(url || '').trim().replace(/&amp;/g, '&');
      const href = safeHref(cleanUrl);
      const filePath = parseFileHref(cleanUrl);
      let anchorHtml = '';
      if (href) {
        anchorHtml = '<a href="' + esc(href) + '"' + (isPreviewableMarkdownUrl(href) ? ' class="md-preview-link" title="点击弹窗预览"' : '') + ' target="_blank" rel="noopener noreferrer">' + label + '</a>';
      } else if (filePath) {
        anchorHtml = '<a class="md-file-link" href="#" data-file-path="' + esc(filePath) + '" title="' + esc(filePath) + '">' + label + '</a>';
      } else {
        return m;
      }
      const id = '\x00LINK' + linkTokens.length + '\x00';
      linkTokens.push(anchorHtml);
      return id;
    })
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    // 裸露的 http(s) 地址也转为可点击链接；预览类地址点开走弹窗
    .replace(/https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&()*+,;=%]+/g, (rawMatch) => {
      let url = rawMatch;
      let suffix = '';
      let pending = true;
      while (pending && url) {
        pending = false;
        const tailPunct = url.match(/[.,;:!?]$/);
        if (tailPunct) {
          suffix = tailPunct[0] + suffix;
          url = url.slice(0, -1);
          pending = true;
          continue;
        }
        const tailEntity = url.match(/&(?:quot|#39|lt|gt)$/);
        if (tailEntity) {
          suffix = tailEntity[0] + suffix;
          url = url.slice(0, -tailEntity[0].length);
          pending = true;
          continue;
        }
        if (url.endsWith(')') && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
          suffix = ')' + suffix;
          url = url.slice(0, -1);
          pending = true;
        }
      }
      if (!url) return rawMatch;
      const href = url.replace(/&amp;/g, '&');
      const id = '\x00LINK' + linkTokens.length + '\x00';
      linkTokens.push('<a href="' + esc(href) + '"' + (isPreviewableMarkdownUrl(href) ? ' class="md-preview-link" title="点击弹窗预览"' : '') + ' target="_blank" rel="noopener noreferrer">' + url + '</a>');
      return id + suffix;
    })
    // 正文中裸露的相对路径（如 ./docs/report.md、../assets/a.png）也可点击预览
    .replace(/(^|[\s(\[（>"'])((?:\.{1,2}\/)[A-Za-z0-9_.\u4e00-\u9fa5-]+(?:\/[A-Za-z0-9_.\u4e00-\u9fa5-]+)*\.(?:png|jpe?g|gif|webp|bmp|svg|mp4|webm|mov|mp3|wav|html?|md|markdown|pdf|docx?|xlsx?|csv|txt|json|log|py|mjs|cjs|js|ts|tsx|jsx|css|xml|ya?ml|sh|ps1)(?::\d+)?)(?![\w/])/gm, (m, lead, relPath) => {
      const resolved = resolveWorkspaceRelPath(relPath);
      if (!resolved) return m;
      const id = '\x00LINK' + linkTokens.length + '\x00';
      linkTokens.push('<a class="md-file-link" href="#" data-file-path="' + esc(resolved) + '" title="' + esc(resolved) + '">' + relPath + '</a>');
      return lead + id;
    });
  out = out.replace(/\x00IMG(\d+)\x00/g, (_, i) => imgTokens[Number(i)]);
  out = out.replace(/\x00LINK(\d+)\x00/g, (_, i) => linkTokens[Number(i)]);
  out = out.replace(/\x00CODE(\d+)\x00/g, (_, i) => tokens[Number(i)]);
  return out;
}

const DIRECT_OS_OPEN_EXT_RE = /\.(csv|tsv|xlsx|xls|xlsm|ods|docx|doc|rtf|pptx|ppt|pdf|png|jpe?g|gif|webp|bmp|svg|ico|tiff?|avif|mp4|mov|mkv|avi|webm|mp3|wav|flac|zip|7z|rar|tar|gz)$/i;
const IMAGE_LOCAL_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;
const INAPP_PREVIEW_EXT_RE = /\.(xlsx|xlsm|csv|tsv|docx|pdf|zip|txt|md|markdown|json|log|py|js|mjs|ts|tsx|jsx|css|html|xml|yaml|yml|ini|conf|sh|ps1)$/i;

function openMarkdownFileLink(filePath) {
  const clean = String(filePath || '').trim();
  if (!clean) return;
  if (classifyMarkdownPreviewTarget(clean) && openMarkdownUrlPreview(clean)) return;
  const cwd = activeWorkspaceCwd();
  const normFile = clean.replace(/\\/g, '/');
  const normCwd = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const inWorkspace = Boolean(normCwd && normFile.toLowerCase().startsWith(normCwd.toLowerCase() + '/'));
  const preferOsOpen = !inWorkspace || DIRECT_OS_OPEN_EXT_RE.test(clean);
  const baseName = clean.split(/[\\/]/).pop() || clean;

  if (preferOsOpen) {
    api('/api/fs/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: clean }),
    })
      .catch((err) => {
        const msg = String(err?.message || '');
        if (/不存在|已移动/.test(msg)) {
          toast(msg);
          return;
        }
        if (IMAGE_LOCAL_EXT_RE.test(clean)) {
          openMediaLightbox([{
            src: '/api/fs/local-file?path=' + encodeURIComponent(clean),
            name: baseName,
          }], 0);
          return;
        }
        if (INAPP_PREVIEW_EXT_RE.test(clean)) {
          openDocPreviewModal({
            name: baseName,
            url: '/api/fs/local-file?path=' + encodeURIComponent(clean),
            previewUrl: '/api/fs/local-preview?path=' + encodeURIComponent(clean),
          });
          return;
        }
        if (inWorkspace) {
          openWorkspaceRelInPanel(cwd, normFile.slice(normCwd.length + 1));
          return;
        }
        if (typeof copyTextSafe === 'function') {
          copyTextSafe(clean).then((ok) => toast(ok ? `${msg || '无法直接打开'}，已复制文件路径` : (msg || '无法直接打开文件'), ok ? { tone: 'info' } : { tone: 'err' }));
        } else {
          navigator.clipboard?.writeText(clean).then(
            () => toast(`${msg || '无法直接打开'}，已复制文件路径`, { tone: 'info' }),
            () => toast(msg || '无法直接打开文件', { tone: 'err' }),
          );
        }
      });
    return;
  }

  openWorkspaceRelInPanel(cwd, normFile.slice(normCwd.length + 1));
}

if (typeof window.openWorkspaceRelInPanel !== 'function') {
  window.openWorkspaceRelInPanel = function openWorkspaceRelInPanel(cwd, rel) {
    const rpEl = $('rightPanel');
    const rightManuallyPinnedOnFiles = Boolean(
      !isMobile()
      && rpEl && !rpEl.hidden && !rpEl.classList.contains('is-closing')
      && typeof isRightPanelPinned === 'function' && isRightPanelPinned()
      && typeof rightAutoPinnedFromPeek !== 'undefined' && !rightAutoPinnedFromPeek
      && S.rightTab === 'files',
    );
    if (!isMobile() && !rightManuallyPinnedOnFiles && typeof window.openFileInCenterModal === 'function') {
      window.openFileInCenterModal(cwd, rel);
      return;
    }
    if (typeof openRightPanel !== 'function') return;
    const hadFilesTab = Array.isArray(S.rpTabs) && S.rpTabs.some((t) => t && t.kind === 'files');
    const wasClosed = !rpEl || rpEl.hidden || rpEl.classList.contains('is-closing');
    openRightPanel('files');
    const tab = getActiveRightTabObj();
    if (tab && tab.kind === 'files') {
      if (!hadFilesTab || wasClosed) tab._autoOpenedForFile = true;
      tab.selectedFile = rel;
      tab.fileCwd = cwd;
      tab.fileLoading = true;
      tab.fileError = null;
      tab.fileData = null;
      renderRightPanel();
      api('/api/fs/read?file=' + encodeURIComponent(rel) + '&cwd=' + encodeURIComponent(cwd))
        .then((r) => {
          tab.fileData = r;
          tab.fileLoading = false;
          renderRightPanel();
        })
        .catch((err) => {
          tab.fileError = err.message || '读取失败';
          tab.fileLoading = false;
          renderRightPanel();
        });
    }
  };
}

async function mdCopyText(text) {
  const str = String(text ?? '');
  if (!str) return false;
  return copyTextSafe(str);
}

document.addEventListener('click', (e) => {
  const copyBtn = e.target && e.target.closest ? e.target.closest('button.md-code-copy') : null;
  if (copyBtn) {
    e.preventDefault();
    e.stopPropagation();
    const wrap = copyBtn.closest('.md-code-block');
    const codeEl = wrap ? wrap.querySelector('pre code') : null;
    const textVal = codeEl ? (codeEl.textContent || '') : '';
    mdCopyText(textVal).then((ok) => {
      const icoEl = copyBtn.querySelector('.md-code-copy-ico');
      const lblEl = copyBtn.querySelector('.md-code-copy-lbl');
      const copySvg = (window.KIMI_ICONS && window.KIMI_ICONS.copy) || '⧉';
      const checkSvg = (window.KIMI_ICONS && window.KIMI_ICONS.check) || '✓';
      if (ok) {
        copyBtn.classList.add('copied');
        if (icoEl) icoEl.innerHTML = checkSvg;
        if (lblEl) lblEl.textContent = '已复制';
        if (copyBtn._copyTimer) clearTimeout(copyBtn._copyTimer);
        copyBtn._copyTimer = setTimeout(() => {
          copyBtn.classList.remove('copied');
          if (icoEl) icoEl.innerHTML = copySvg;
          if (lblEl) lblEl.textContent = '复制';
        }, 1400);
      } else if (typeof toast === 'function') {
        toast('复制失败，请手动复制', { tone: 'err' });
      }
    });
    return;
  }
  const inlineImg = e.target && e.target.closest ? e.target.closest('img.md-inline-img') : null;
  if (inlineImg && typeof openMediaLightbox === 'function') {
    e.preventDefault();
    openMediaLightbox([{
      src: inlineImg.dataset.lightboxSrc || inlineImg.getAttribute('src') || '',
      name: inlineImg.dataset.lightboxName || inlineImg.getAttribute('alt') || '图片预览',
    }], 0);
    return;
  }
  const fileLink = e.target && e.target.closest ? e.target.closest('.md-file-link') : null;
  if (fileLink) {
    e.preventDefault();
    openMarkdownFileLink(fileLink.dataset.filePath || '');
    return;
  }
  const previewLink = e.target && e.target.closest ? e.target.closest('a.md-preview-link') : null;
  if (!previewLink) return;
  if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
  if (openMarkdownUrlPreview(previewLink.getAttribute('href') || '', previewLink.textContent || '')) {
    e.preventDefault();
  }
});

function parseTable(lines) {
  if (lines.length < 2) return null;
  const isSep = /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(lines[1]);
  if (!isSep || !lines[0].includes('|')) return null;
  const cells = (line) => line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
  const head = cells(lines[0]).map((c) => '<th>' + inlineMd(c) + '</th>').join('');
  const bodyLines = lines.slice(2).filter((l) => l.trim());
  const body = bodyLines.map((l) => '<tr>' + cells(l).map((c) => '<td>' + inlineMd(c) + '</td>').join('') + '</tr>').join('');
  return '<table><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table>';
}

function parseListAt(lines, startIdx) {
  const listRe = /^(\s*)([-*]|\d+\.)\s+(.*)$/;
  const firstMatch = listRe.exec(lines[startIdx] || '');
  if (!firstMatch) return { html: '', nextIdx: startIdx };
  const baseIndent = firstMatch[1].replace(/\t/g, '  ').length;
  const isOl = /^\d+\./.test(firstMatch[2]);
  const tag = isOl ? 'ol' : 'ul';
  const startNum = isOl ? parseInt(firstMatch[2], 10) : 1;
  const openTag = isOl && Number.isFinite(startNum) && startNum !== 1 ? `<ol start="${startNum}">` : `<${tag}>`;

  let html = openTag;
  let i = startIdx;
  while (i < lines.length) {
    const m = listRe.exec(lines[i]);
    if (!m) break;
    const indent = m[1].replace(/\t/g, '  ').length;
    const itemIsOl = /^\d+\./.test(m[2]);
    if (indent < baseIndent) break;
    if (indent === baseIndent && itemIsOl !== isOl) break;
    if (indent > baseIndent) {
      const sub = parseListAt(lines, i);
      html += sub.html;
      i = sub.nextIdx;
      continue;
    }
    let liHtml = inlineMd(m[3]);
    i++;
    while (i < lines.length) {
      const nextM = listRe.exec(lines[i]);
      if (!nextM) break;
      const nextIndent = nextM[1].replace(/\t/g, '  ').length;
      if (nextIndent <= baseIndent) break;
      const sub = parseListAt(lines, i);
      liHtml += sub.html;
      i = sub.nextIdx;
    }
    html += '<li>' + liHtml + '</li>';
  }
  html += `</${tag}>`;
  return { html, nextIdx: i };
}

function renderTextBlock(block) {
  const lines = block.split('\n');
  const tableHtml = parseTable(lines);
  if (tableHtml) return tableHtml;

  let html = '';
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { html += '<hr>'; i++; continue; }
    if (/^#{1,3}\s/.test(line)) {
      const lv = Math.min(line.match(/^#+/)[0].length, 3);
      html += '<h' + lv + '>' + inlineMd(line.replace(/^#+\s*/, '')) + '</h' + lv + '>';
      i++;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const q = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        q.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      html += '<blockquote>' + inlineMd(q.join('\n')).replace(/\n/g, '<br>') + '</blockquote>';
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const parsed = parseListAt(lines, i);
      html += parsed.html;
      i = parsed.nextIdx;
      continue;
    }
    const para = [];
    while (
      i < lines.length && lines[i].trim()
      && !/^#{1,3}\s/.test(lines[i])
      && !/^\s*([-*]|\d+\.)\s+/.test(lines[i])
      && !/^\s*>\s?/.test(lines[i])
      && !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    if (para.length) html += '<p>' + inlineMd(para.join('\n')).replace(/\n/g, '<br>') + '</p>';
  }
  return html;
}

function mdCodeCopyBtnHtml() {
  const iconSvg = (typeof window !== 'undefined' && window.KIMI_ICONS && window.KIMI_ICONS.copy)
    ? window.KIMI_ICONS.copy
    : '⧉';
  return '<button type="button" class="md-code-copy" aria-label="复制代码" title="复制">'
    + '<span class="md-code-copy-ico" aria-hidden="true">' + iconSvg + '</span>'
    + '<span class="md-code-copy-lbl">复制</span>'
    + '</button>';
}

function renderCodeBlockHtml(lang, body) {
  const cleanBody = String(body || '').replace(/\r?\n$/, '');
  const cleanLang = /^[a-zA-Z0-9_+-]{1,32}$/.test(String(lang || '')) ? String(lang) : '';
  const langLabel = cleanLang ? esc(cleanLang) : '文本';
  return '<div class="md-code-block">'
    + '<div class="md-code-head">'
    + '<span class="md-code-lang">' + langLabel + '</span>'
    + mdCodeCopyBtnHtml()
    + '</div>'
    + '<pre><code>' + esc(cleanBody) + '</code></pre>'
    + '</div>';
}

function md(text) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let html = '';
  let textLines = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceLang = '';
  let fenceLines = [];

  const flushText = () => {
    if (!textLines.length) return;
    const chunk = textLines.join('\n');
    textLines = [];
    for (const block of chunk.split(/\n{2,}/)) {
      if (!block.trim()) continue;
      html += renderTextBlock(block);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence) {
      const openM = line.match(/^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/);
      const isBacktickFenceWithBacktickInfo = openM && openM[1][0] === '`' && openM[2].includes('`');
      if (openM && !isBacktickFenceWithBacktickInfo) {
        flushText();
        inFence = true;
        fenceChar = openM[1][0];
        fenceLen = openM[1].length;
        const infoFirstToken = openM[2].trim().split(/\s+/)[0] || '';
        fenceLang = /^[a-zA-Z0-9_+-]{1,32}$/.test(infoFirstToken) ? infoFirstToken : '';
        fenceLines = [];
        continue;
      }
      textLines.push(line);
      continue;
    }

    const closeM = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/);
    if (closeM && closeM[1][0] === fenceChar && closeM[1].length >= fenceLen) {
      html += renderCodeBlockHtml(fenceLang, fenceLines.join('\n'));
      inFence = false;
      fenceChar = '';
      fenceLen = 0;
      fenceLang = '';
      fenceLines = [];
      continue;
    }
    fenceLines.push(line);
  }

  if (inFence) {
    html += renderCodeBlockHtml(fenceLang, fenceLines.join('\n'));
  } else {
    flushText();
  }
  return html;
}


if (typeof window !== 'undefined') {
  Object.assign(window, {
    esc, safeHref, REL_FILE_EXT_RE, resolveWorkspaceRelPath, parseFileHref,
    markdownStripUrlQueryHash, isVideoShareUrl, isPreviewableMarkdownUrl, toVideoEmbedUrl,
    classifyMarkdownPreviewTarget, openMarkdownUrlPreview, extractInlineCodeSpans, inlineMd,
    DIRECT_OS_OPEN_EXT_RE, IMAGE_LOCAL_EXT_RE, INAPP_PREVIEW_EXT_RE, openMarkdownFileLink,
    mdCopyText, parseTable, parseListAt, renderTextBlock, mdCodeCopyBtnHtml, renderCodeBlockHtml, md,
  });
}
