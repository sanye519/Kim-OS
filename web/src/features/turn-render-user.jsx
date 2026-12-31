import { el, fmtMsgTime, makeIconBtn } from '../engine/core.js';

function makeAttachmentPill(att, opts = {}) {
  const kind = opts.kind === 'file' ? 'file' : 'image';
  const label = String(att?.label || att?.name || (kind === 'image' ? '图片' : '文件'));
  const pill = el('span', `attachment-pill attachment-${kind}`);
  pill.contentEditable = 'false';
  pill.tabIndex = 0;
  if (att?.id) pill.dataset.attId = String(att.id);
  if (att?.ordinal) pill.dataset.attOrdinal = String(att.ordinal);
  pill.dataset.attLabel = label;
  pill.dataset.attName = String(att?.name || label);
  if (att?.size) pill.dataset.attSize = String(att.size);
  const src = att?.src || att?.url || (att?.data && att?.mimeType ? `data:${att.mimeType};base64,${att.data}` : '');
  if (src) pill.dataset.attSrc = src;
  pill.dataset.attState = opts.state || 'sent';

  const ico = el('span', 'attachment-pill-icon');
  ico.setAttribute('aria-hidden', 'true');
  if (window.kimiIcon) ico.appendChild(window.kimiIcon(kind === 'image' ? 'image' : 'file'));
  pill.appendChild(ico);

  const nm = el('span', 'attachment-pill-name', label);
  pill.appendChild(nm);
  return pill;
}

function makeInlineThumbPill(att, gallery) {
  const src = att?.src || att?.url || (att?.data && att?.mimeType ? `data:${att.mimeType};base64,${att.data}` : '');
  const pill = el('span', 'u-inline-img-pill');
  pill.title = '点击查看原图，长按可拖入收藏夹';
  if (src) {
    const img = document.createElement('img');
    img.src = src;
    img.alt = att?.name || att?.label || 'image';
    img.draggable = false;
    pill.appendChild(img);
  }
  const idx = Math.max(0, (gallery || []).findIndex((g) => (att?.id && g.id === att.id) || g.src === src));
  pill.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openMediaLightbox(gallery && gallery.length ? gallery : [{ ...att, src }], idx);
  });
  window.AgyIdeas?.attachImageLongPressDrag?.(pill, () => ({ ...att, src }), { allowComposer: false });
  return pill;
}

function buildUserImageGallery(images) {
  return (Array.isArray(images) ? images : []).map((im, idx) => {
    const ordinal = Number(im.ordinal) || (idx + 1);
    const src = im.src || im.url || (im.data && im.mimeType ? `data:${im.mimeType};base64,${im.data}` : '');
    return {
      id: im.id || `turn-${ordinal}`,
      ordinal,
      label: im.label || `图片 ${ordinal}`,
      name: im.name || `image-${ordinal}.png`,
      size: im.size || 0,
      src,
    };
  }).filter((g) => g.src);
}

function stripEdgeImageMentions(raw, images) {
  let out = String(raw || '');
  const list = Array.isArray(images) ? images : [];
  if (!list.length) return out;
  if (out.trim() === '[图片]') return '';
  const tokens = [];
  list.forEach((im, idx) => {
    const ordinal = Number(im.ordinal) || (idx + 1);
    const label = im.label || `图片 ${ordinal}`;
    tokens.push(`@${label}`);
    if (im.name) tokens.push(`@${im.name}`);
  });
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const unique = [...new Set(tokens)].sort((a, b) => b.length - a.length);
  if (!unique.length) return out;
  const tokPat = unique.map(escRe).join('|');
  const onlyTokensRe = new RegExp(`^(?:\\s*(?:${tokPat}))+\\s*$`);
  if (onlyTokensRe.test(out)) return '';
  const leadRe = new RegExp(`^(?:\\s*(?:${tokPat}))+(?:\\s+|$)`);
  out = out.replace(leadRe, '');
  return out;
}

function renderRichUserText(bub, text, images, opts = {}) {
  const raw = String(text || '');
  const list = Array.isArray(images) ? images : [];
  const usedIds = new Set();
  if (!list.length) {
    bub.textContent = raw;
    return usedIds;
  }
  const byToken = new Map();
  list.forEach((im, idx) => {
    const ordinal = Number(im.ordinal) || (idx + 1);
    const label = im.label || `图片 ${ordinal}`;
    const entry = { ...im, ordinal, label };
    byToken.set(`@${label}`, entry);
    if (im.name && !byToken.has(`@${im.name}`)) byToken.set(`@${im.name}`, entry);
  });
  const tokens = [...byToken.keys()].sort((a, b) => b.length - a.length);
  if (!tokens.length) {
    bub.textContent = raw;
    return usedIds;
  }
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(${tokens.map(esc).join('|')})(?=$|\\s|[，。！？、,.!?:;；：)）\\]】])`, 'g');
  let last = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > last) bub.appendChild(document.createTextNode(raw.slice(last, m.index)));
    const im = byToken.get(m[1]);
    if (im) {
      usedIds.add(String(im.id || im.ordinal));
      if (opts.inlineThumbs) {
        bub.appendChild(makeInlineThumbPill(im, opts.gallery));
      } else {
        bub.appendChild(makeAttachmentPill(im, { kind: 'image', state: '已发送' }));
      }
    } else {
      bub.appendChild(document.createTextNode(m[0]));
    }
    last = m.index + m[0].length;
  }
  if (last < raw.length) bub.appendChild(document.createTextNode(raw.slice(last)));
  return usedIds;
}

function fileBadgeInfo(f) {
  const name = String(f?.name || 'file');
  const ext = (name.includes('.') ? name.split('.').pop() : '').toUpperCase().slice(0, 5);
  const kind = String(f?.kind || '').toLowerCase()
    || (/\.(zip|rar|7z|tar|gz|tgz|bz2|xz|iso)$/i.test(name) ? 'archive'
      : /\.pdf$/i.test(name) ? 'pdf'
        : /\.(mp3|wav|ogg|m4a|flac|aac)$/i.test(name) ? 'audio'
          : /\.(mp4|mov|mkv|webm|avi)$/i.test(name) ? 'video'
            : /\.(js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|c|cpp|h|cs|php|sh|ps1|sql|json|ya?ml|xml|html?|css|scss|vue)$/i.test(name) ? 'code'
              : /\.(docx?|xlsx?|pptx?|csv|txt|md|rtf)$/i.test(name) ? 'doc' : 'file');
  const label = kind === 'folder' ? 'DIR' : (ext || (kind === 'archive' ? 'ZIP' : 'FILE'));
  return { kind, label };
}

async function buildUserTurnRichCopy(rawText, gallery, files = [], quote = null) {
  const imgList = Array.isArray(gallery) ? gallery : [];
  const fileList = (Array.isArray(files) ? files : []).filter((f) => Boolean(serializeClipboardFileMeta(f)));
  const quoteMeta = serializeClipboardQuoteMeta(quote);
  if (!imgList.length && !fileList.length && !quoteMeta) return null;
  let text = String(rawText || '');
  if (text.trim() === '[图片]' || /^\[附带 \d+ 个文件(?::[^\]]*)?\]$/.test(text.trim())) text = '';
  if (quoteMeta) {
    const qPrefix = `> ${quoteMeta.text.replace(/\r?\n/g, '\n> ')}`;
    if (text === qPrefix) text = '';
    else if (text.startsWith(qPrefix + '\n\n')) text = text.slice(qPrefix.length + 2);
    else if (text.startsWith(qPrefix + '\n')) text = text.slice(qPrefix.length + 1);
  }
  const byToken = new Map();
  imgList.forEach((im, idx) => {
    const ordinal = Number(im.ordinal) || (idx + 1);
    const label = im.label || `图片 ${ordinal}`;
    if (!byToken.has(`@${label}`)) byToken.set(`@${label}`, { type: 'img', im });
    if (im.name && !byToken.has(`@${im.name}`)) byToken.set(`@${im.name}`, { type: 'img', im });
  });
  fileList.forEach((f) => {
    if (f?.name && !byToken.has(`@${f.name}`)) byToken.set(`@${f.name}`, { type: 'file', file: f });
  });
  const tokens = [...byToken.keys()].sort((a, b) => b.length - a.length);
  const parts = [];
  if (tokens.length && text) {
    const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(${tokens.map(escRe).join('|')})(?=$|\\s|[，。！？、,.!?:;；：)）\\]】])`, 'g');
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) parts.push({ type: 'text', text: text.slice(last, m.index) });
      const entry = byToken.get(m[1]);
      parts.push(entry.type === 'img' ? { type: 'img', im: entry.im } : { type: 'file', file: entry.file, inline: true });
      last = m.index + m[0].length;
    }
    if (last < text.length) parts.push({ type: 'text', text: text.slice(last) });
  } else if (text) {
    parts.push({ type: 'text', text });
  }
  const usedImgs = new Set(parts.filter((p) => p.type === 'img').map((p) => p.im));
  const usedFiles = new Set(parts.filter((p) => p.type === 'file').map((p) => p.file));
  const restImgs = imgList.filter((im) => !usedImgs.has(im));
  const restFiles = fileList.filter((f) => !usedFiles.has(f));
  if ((restImgs.length || restFiles.length) && parts.length) parts.push({ type: 'sep' });
  for (const im of restImgs) parts.push({ type: 'img', im });
  for (const f of restFiles) parts.push({ type: 'file', file: f, inline: false });

  let html = '';
  let imgCount = 0;
  let fileCount = 0;
  if (quoteMeta) {
    html += buildClipboardQuoteHtml(quoteMeta);
  }
  for (const part of parts) {
    if (part.type === 'sep') {
      html += '<br data-agy-trailing-sep="1">';
      continue;
    }
    if (part.type === 'text') {
      html += clipboardTextToHtml(part.text);
      continue;
    }
    if (part.type === 'file') {
      const fHtml = buildClipboardFileHtml(part.file, { inline: part.inline !== false });
      if (fHtml) {
        html += fHtml;
        fileCount += 1;
      } else {
        html += clipboardEscapeHtml(`@${part.file?.name || '文件'}`);
      }
      continue;
    }
    const label = part.im.label || part.im.name || `图片 ${imgCount + 1}`;
    const src = await resolveClipboardImageDataUrl(part.im.src || part.im.url || '');
    if (!src) {
      html += clipboardEscapeHtml(`[${label}]`);
      continue;
    }
    html += `<img data-agy-att="1" data-att-name="${clipboardEscapeHtml(part.im.name || label)}" alt="${clipboardEscapeHtml(label)}" src="${clipboardEscapeHtml(src)}" style="max-width:240px;max-height:180px;vertical-align:middle;" />`;
    imgCount += 1;
  }
  if (!imgCount && !fileCount && !quoteMeta) return null;
  const plainParts = [];
  if (quoteMeta) plainParts.push(`> ${quoteMeta.text.replace(/\r?\n/g, '\n> ')}`);
  if (text) plainParts.push(text);
  const tailMarkers = [
    ...restImgs.map((_, i) => `[图片 ${i + 1}]`),
    ...restFiles.map((f) => `@${f.name || '文件'}`),
  ];
  if (tailMarkers.length) plainParts.push(tailMarkers.join('\n'));
  const plain = plainParts.join('\n\n');
  return { plain, html, images: imgCount, files: fileCount, hasQuote: Boolean(quoteMeta) };
}

function makeUserTurn(text, ts, rawCopyText, opts = {}) {
  const display = String(text || '');
  const copyVal = rawCopyText != null ? rawCopyText : display;
  const timestamp = Number(ts) || Date.now();
  if (isHiddenAutoResumeUser(opts, copyVal)) {
    const hiddenWrap = el('div', 'u-turn is-hidden-sys');
    hiddenWrap.hidden = true;
    hiddenWrap.setAttribute('aria-hidden', 'true');
    hiddenWrap.dataset.hiddenSys = '1';
    hiddenWrap.dataset.ts = String(timestamp);
    if (opts.msgId) hiddenWrap.dataset.msgId = String(opts.msgId);
    return hiddenWrap;
  }
  const wrap = el('div', 'u-turn' + (opts.isGoalAuto ? ' goal-auto' : ''));
  const images = Array.isArray(opts.images) ? opts.images : [];
  const files = Array.isArray(opts.files) ? opts.files : [];
  wrap.dataset.text = copyVal;
  wrap.dataset.ts = String(timestamp);
  if (opts.msgId) wrap.dataset.msgId = String(opts.msgId);
  if (opts.pending) wrap.dataset.pending = '1';
  if (images.length) wrap._turnImages = images;
  if (files.length) wrap._turnFiles = files;

  const gallery = buildUserImageGallery(images);
  if (gallery.length) {
    const grid = el('div', 'u-media-grid');
    gallery.forEach((item, idx) => {
      const btn = el('button', 'u-media-thumb');
      btn.type = 'button';
      btn.title = '点击查看原图，长按可拖入收藏夹';
      const img = document.createElement('img');
      img.src = item.src;
      img.alt = item.name || item.label || `image-${idx + 1}`;
      img.loading = 'lazy';
      img.draggable = false;
      img.addEventListener('error', () => {
        if (btn.classList.contains('is-broken')) return;
        btn.classList.add('is-broken');
        btn.title = '历史图片原文件已不存在或已被清理';
        btn.appendChild(el('span', 'u-media-broken', '图片已失效'));
      });
      btn.appendChild(img);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (btn.classList.contains('is-broken')) return;
        openMediaLightbox(gallery, idx);
      });
      window.AgyIdeas?.attachImageLongPressDrag?.(btn, () => item, { allowComposer: false });
      grid.appendChild(btn);
    });
    wrap.appendChild(grid);
  }

  if (files.length) {
    const fGrid = el('div', 'u-file-grid');
    files.forEach((f) => {
      const bi = fileBadgeInfo(f);
      const chip = el('button', 'u-file-chip');
      chip.type = 'button';
      chip.title = f.savedPath ? `${f.name}\n点击预览完整内容` : `${f.name}（点击预览）`;
      chip.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const latest = (wrap._turnFiles || []).find((item) => String(item.id) === String(f.id));
        openDocPreviewModal(latest || f);
      });
      chip.appendChild(el('span', `file-thumb-badge kind-${bi.kind}`, bi.label));
      chip.appendChild(el('span', 'u-file-name', f.name || '文件'));
      const subBits = [];
      if (f.size) subBits.push(fmtFileBytes(f.size));
      if (Number(f.archiveTotal || 0) > 0) subBits.push(`${f.archiveTotal} 项`);
      if (subBits.length) chip.appendChild(el('span', 'u-file-size', subBits.join(' · ')));
      fGrid.appendChild(chip);
    });
    wrap.appendChild(fGrid);
  }

  let bubbleText = gallery.length ? stripEdgeImageMentions(display, images) : display;
  if (files.length && /^\[附带 \d+ 个文件(?::[^\]]*)?\]$/.test(bubbleText.trim())) {
    bubbleText = '';
  }
  if (opts.quote?.text) {
    const qBtn = el('button', 'u-quote-card', String(opts.quote.text));
    qBtn.type = 'button';
    qBtn.title = '点击定位到引用的原始消息';
    qBtn.addEventListener('click', () => {
      jumpToQuotedPassage(opts.quote);
    });
    wrap.appendChild(qBtn);
  }
  const reviewItems = Array.isArray(opts.reviewPack?.items) ? opts.reviewPack.items.filter((x) => x?.quote && x?.note) : [];
  if (reviewItems.length) {
    const rCard = el('div', 'u-review-card');
    const rHead = el('button', 'u-review-head');
    rHead.type = 'button';
    rHead.setAttribute('aria-expanded', 'false');
    rHead.appendChild(el('span', 'u-review-badge', `↩ 批注打回 · ${reviewItems.length} 条`));
    if (opts.reviewPack?.summary) {
      rHead.appendChild(el('span', 'u-review-sum', String(opts.reviewPack.summary)));
    }
    rHead.appendChild(el('span', 'u-review-chev', '▸'));
    const rBody = el('div', 'u-review-body');
    rBody.hidden = true;
    reviewItems.forEach((it, idx) => {
      const row = el('div', 'u-review-row');
      row.appendChild(el('div', 'u-review-q', `${idx + 1}. ${String(it.quote)}`));
      row.appendChild(el('div', 'u-review-n', String(it.note)));
      rBody.appendChild(row);
    });
    rHead.addEventListener('click', () => {
      const nextOpen = rBody.hidden;
      rBody.hidden = !nextOpen;
      rCard.classList.toggle('open', nextOpen);
      rHead.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
    });
    rCard.appendChild(rHead);
    rCard.appendChild(rBody);
    wrap.appendChild(rCard);
  } else if (bubbleText.trim() || (!gallery.length && !files.length)) {
    const bub = el('div', 'msg-user');
    renderRichUserText(bub, bubbleText, images, { inlineThumbs: true, gallery });
    wrap.appendChild(bub);
  }

  const meta = el('div', 'u-meta');
  if (!opts.isGoalAuto) {
    meta.appendChild(makeCopyBtn(
      () => wrap.dataset.text || display,
      () => buildUserTurnRichCopy(
        wrap.dataset.text || copyVal,
        buildUserImageGallery(wrap._turnImages || images),
        wrap._turnFiles || files,
        opts.quote || null,
      ),
    ));
  }
  meta.appendChild(makeIconBtn('undo', '↶', '撤回消息', () => revertTurn(wrap)));
  const tsStr = fmtMsgTime(timestamp);
  if (tsStr) meta.appendChild(el('span', 'msg-time', tsStr));
  wrap.appendChild(meta);
  return wrap;
}

export {
  makeAttachmentPill,
  makeInlineThumbPill,
  buildUserImageGallery,
  stripEdgeImageMentions,
  renderRichUserText,
  fileBadgeInfo,
  buildUserTurnRichCopy,
  makeUserTurn,
};
