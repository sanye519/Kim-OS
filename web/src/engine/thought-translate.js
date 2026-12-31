'use strict';
/* 思考过程分段翻译引擎（零构建全局脚本，拆自 dsh-turn-render.js；渲染/撤出仍在 dsh-turn-render.js） */
let thoughtFrame = null;
let thoughtTimer = null;
let thoughtLastAt = 0;

const THINK_SLICE_MAX_CHARS = 1800;
const THINK_RETRY_DELAYS = [1000, 2000, 4000, 6000, 10000, 15000];
// 网关强制重启（约 6~10s 停机）叠加公网隧道重连可能持续数十秒：快速重试耗尽后转入慢速重试，不静默永久放弃
const THINK_SLOW_RETRY_MS = 30000;
const THINK_SLOW_RETRY_MAX = 20;

function resolveThoughtTargetLang() {
  const pref = typeof normalizeTranslateTargetLang === 'function'
    ? normalizeTranslateTargetLang(UI.translateTargetLang)
    : 'auto';
  if (pref !== 'auto') return pref;
  if (window.AgyI18n && typeof window.AgyI18n.getLang === 'function') {
    return window.AgyI18n.getLang();
  }
  const raw = String(UI.lang || 'zh-CN').trim().toLowerCase();
  return typeof normalizeTranslateTargetLang === 'function'
    ? (normalizeTranslateTargetLang(raw) === 'auto' ? 'zh-CN' : normalizeTranslateTargetLang(raw))
    : 'zh-CN';
}

const LATIN_LANG_STOPWORDS = {
  fr: /\b(le|la|les|des|une|dans|pour|avec|est|sont|que|qui|pas|plus|nous|vous|être|avoir|fait|cette|comme|mais|donc)\b/gi,
  es: /\b(el|la|los|las|una|uno|en|de|que|por|para|con|es|son|pero|como|más|este|esta|hay|del|los)\b/gi,
  id: /\b(yang|dan|di|ke|dari|untuk|dengan|ini|itu|tidak|ada|bisa|akan|sudah|kita|anda|atau|pada|dalam)\b/gi,
  en: /\b(the|and|for|with|that|this|from|have|are|not|you|can|will|into|when|then|than|they|them)\b/gi,
};

function countScriptChars(text) {
  const clean = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?:[A-Za-z]:)?(?:[\\/][A-Za-z0-9._-]+)+/g, ' ');
  return {
    clean,
    words: clean.match(/[a-zA-Z]{2,}/g) || [],
    latin: (clean.match(/[a-zA-Z]/g) || []).length,
    han: (clean.match(/[\u4e00-\u9fff]/g) || []).length,
    kana: (clean.match(/[\u3040-\u309f\u30a0-\u30ff]/g) || []).length,
    hangul: (clean.match(/[\uac00-\ud7af\u1100-\u11ff]/g) || []).length,
    arabic: (clean.match(/[\u0600-\u06ff]/g) || []).length,
    devanagari: (clean.match(/[\u0900-\u097f]/g) || []).length,
  };
}

function isMostlyChineseText(s) {
  const clean = String(s || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?:[A-Za-z]:)?(?:[\\/][A-Za-z0-9._-]+)+/g, ' ');
  const kana = (clean.match(/[\u3040-\u309f\u30a0-\u30ff]/g) || []).length;
  if (kana >= 3) return false;
  const words = clean.match(/[a-zA-Z]{2,}/g) || [];
  if (words.length === 0) return true;
  const cjk = (clean.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjk === 0) return false;
  if (cjk >= 8 && words.length <= 2) return true;
  const latin = (clean.match(/[a-zA-Z]/g) || []).length;
  if (cjk >= 12 && cjk >= latin * 1.5 && words.length <= 4) return true;
  if (cjk >= 30 && latin <= cjk * 0.4) return true;
  return false;
}

function isAlreadyInTargetLang(s, targetLang = resolveThoughtTargetLang()) {
  const lang = targetLang || 'zh-CN';
  const { clean, words, latin, han, kana, hangul, arabic, devanagari } = countScriptChars(s);
  const nonLatin = han + kana + hangul + arabic + devanagari;
  if (words.length === 0 && nonLatin === 0) return true;
  if (lang === 'zh-CN') {
    if (kana >= 3) return false;
    return isMostlyChineseText(s);
  }
  if (lang === 'ja') {
    if (kana === 0) return false;
    if (kana >= 4 && words.length <= 2) return true;
    if (kana >= 8 && (kana + han) >= latin * 1.2 && words.length <= 4) return true;
    if (kana >= 15 && latin <= (kana + han) * 0.4) return true;
    return false;
  }
  if (lang === 'ko') {
    if (hangul >= 4 && hangul >= latin * 0.35) return true;
    if (hangul >= 2 && nonLatin === hangul && words.length <= 2) return true;
    return false;
  }
  if (lang === 'ar') {
    if (arabic >= 4 && arabic >= latin * 0.35) return true;
    if (arabic >= 2 && nonLatin === arabic && words.length <= 2) return true;
    return false;
  }
  if (lang === 'hi') {
    if (devanagari >= 4 && devanagari >= latin * 0.35) return true;
    if (devanagari >= 2 && nonLatin === devanagari && words.length <= 2) return true;
    return false;
  }
  if (lang === 'en') {
    if (nonLatin === 0 && words.length >= 3) {
      const enHits = (clean.match(LATIN_LANG_STOPWORDS.en) || []).length;
      for (const other of ['fr', 'es', 'id']) {
        const otherHits = (clean.match(LATIN_LANG_STOPWORDS[other]) || []).length;
        if (otherHits >= 2 && otherHits >= enHits) return false;
      }
    }
    if (nonLatin === 0 && words.length >= 2) return true;
    if (nonLatin === 0 && latin >= 8) return true;
    if (words.length >= 6 && nonLatin <= 2) return true;
    return false;
  }
  if (lang === 'fr' || lang === 'es' || lang === 'id') {
    if (nonLatin > 0) return false;
    if (words.length < 3) return false;
    const hits = (clean.match(LATIN_LANG_STOPWORDS[lang]) || []).length;
    const enHits = (clean.match(LATIN_LANG_STOPWORDS.en) || []).length;
    if (lang !== 'en' && hits >= 2 && hits >= enHits) return true;
    return false;
  }
  return isMostlyChineseText(s);
}

function renderThinkingText(rec) {
  if (!rec || !rec.el) return;
  if (rec.box && rec.box.dataset) {
    rec.box.dataset.trStatus = String(rec.trStatus || 'idle');
  }
  if (rec.head) {
    if (rec.trStatus === 'failed') {
      rec.head.title = '翻译暂未成功，后台正在自动重试（点击本标题可立即重试）';
    } else if (rec.trStatus === 'error') {
      rec.head.title = '翻译遇到短暂网络中断，正在自动重试…';
    } else if (rec.head.title && /翻译/.test(rec.head.title)) {
      rec.head.title = '';
    }
  }
  const raw = rec.raw || '';
  if (!raw) {
    if (rec.streaming) {
      rec.el.classList.add('empty-wait');
      rec.el.textContent = window.AgyI18n ? window.AgyI18n.t('think.receiving', '正在接收思考内容…') : '正在接收思考内容…';
    }
    return;
  }
  rec.el.classList.remove('empty-wait');
  const targetLang = resolveThoughtTargetLang();
  const alreadyTarget = isAlreadyInTargetLang(raw, targetLang);
  const trOn = UI.translateThinking !== false;
  const langMatches = !rec.translatedTargetLang || rec.translatedTargetLang === targetLang;
  const nextText = (!alreadyTarget && trOn && rec.translatedPrefix && langMatches)
    ? (() => {
        const tail = raw.slice(rec.committedOffset || 0).trimStart();
        return tail ? `${rec.translatedPrefix}\n${tail}` : rec.translatedPrefix;
      })()
    : raw;
  if (rec.el.textContent === nextText) return;
  const sc = typeof $ === 'function' ? $('scroll') : null;
  const inMainThread = Boolean(sc && rec.box && $('thread')?.contains(rec.box));
  if (inMainThread && sc._pinBottom === false && rec.box.classList.contains('open') && typeof preserveScrollAnchor === 'function') {
    preserveScrollAnchor(sc, () => { rec.el.textContent = nextText; }, { excludeNodes: [rec.box] });
  } else {
    rec.el.textContent = nextText;
  }
}

function pickThoughtSliceEnd(raw, fromOffset, flushAll) {
  const remain = raw.slice(fromOffset);
  if (!remain) return fromOffset;
  if (flushAll) {
    if (remain.length <= THINK_SLICE_MAX_CHARS) return raw.length;
    const win = remain.slice(0, THINK_SLICE_MAX_CHARS);
    // Avoid splitting inside an unclosed fenced code block if a boundary exists before it
    const fenceStarts = [...win.matchAll(/```/g)];
    let limit = win.length;
    if (fenceStarts.length % 2 === 1) {
      const lastFence = fenceStarts[fenceStarts.length - 1].index;
      if (lastFence >= 200) limit = lastFence;
    }
    const sub = win.slice(0, limit);
    let cut = sub.lastIndexOf('\n\n');
    if (cut >= 120) return fromOffset + cut + 2;
    cut = sub.lastIndexOf('\n');
    if (cut >= 120) return fromOffset + cut + 1;
    const m = [...sub.matchAll(/[.!?。！？;；]\s+/g)].pop();
    if (m && m.index + m[0].length >= 120) return fromOffset + m.index + m[0].length;
    const sp = sub.lastIndexOf(' ');
    if (sp >= 120) return fromOffset + sp + 1;
    return fromOffset + Math.max(1, limit);
  }
  if (remain.length < 60) return fromOffset;
  const win = remain.slice(0, THINK_SLICE_MAX_CHARS);
  let bestCut = -1;
  const boundaryRe = /(?:\r?\n+|[.!?。！？;；]\s+)/g;
  let m;
  while ((m = boundaryRe.exec(win)) !== null) {
    const end = m.index + m[0].length;
    if (end >= 48) bestCut = end;
  }
  if (bestCut > 0) return fromOffset + bestCut;
  if (win.length >= 260) {
    const sp = win.lastIndexOf(' ', Math.min(220, win.length));
    return fromOffset + (sp > 60 ? sp + 1 : Math.min(220, win.length));
  }
  return fromOffset;
}

const thinkQueue = [];
let thinkQueueActive = 0;
let thinkTranslationEpoch = 0;
let historyThinkObserver = null;

function observeHistoryThought(rec) {
  if (!rec?.box?.isConnected) return;
  if (typeof IntersectionObserver !== 'function') {
    enqueueThinkTranslate(rec, true);
    return;
  }
  if (!historyThinkObserver) {
    historyThinkObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const targetRec = entry.target._thinkRec;
        if (!targetRec) {
          historyThinkObserver?.unobserve(entry.target);
          continue;
        }
        const targetLang = resolveThoughtTargetLang();
        const doneTr = !isAlreadyInTargetLang(targetRec.raw, targetLang)
          && targetRec.translatedTargetLang === targetLang
          && (targetRec.committedOffset || 0) >= (targetRec.raw || '').length;
        // 仅完全翻完的块停止观察；未翻完/曾失败的块滚回视野时还能再次触发重试
        if (doneTr || isAlreadyInTargetLang(targetRec.raw, targetLang)) historyThinkObserver?.unobserve(entry.target);
        if (!doneTr) enqueueThinkTranslate(targetRec, true);
      }
    }, { root: null, rootMargin: '240px 0px', threshold: 0 });
  }
  historyThinkObserver.observe(rec.box);
}

function enqueueThinkTranslate(rec, flushAll = true) {
  if (!rec || !rec.box || !rec.box.isConnected) return;
  const targetLang = resolveThoughtTargetLang();
  if ((window.AgyModules && !window.AgyModules.isEnabled('translate')) || UI.translateThinking === false || rec.showOriginal || isAlreadyInTargetLang(rec.raw, targetLang)) return;
  if (rec.translatedTargetLang === targetLang && (rec.committedOffset || 0) >= (rec.raw || '').length) return;
  if (thinkQueue.some((x) => x.rec === rec)) return;
  thinkQueue.push({ rec, flushAll: Boolean(flushAll) });
  runNextQueuedThought();
}

function runNextQueuedThought() {
  while (thinkQueueActive < 2 && thinkQueue.length > 0) {
    const item = thinkQueue.shift();
    if (!item || !item.rec || !item.rec.box || !item.rec.box.isConnected) continue;
    thinkQueueActive++;
    pumpThoughtTranslation(item.rec, item.flushAll)
      .catch(() => {})
      .finally(() => {
        thinkQueueActive = Math.max(0, thinkQueueActive - 1);
        runNextQueuedThought();
      });
  }
}

function queueHistoryThinkTranslations() {
  if ((window.AgyModules && !window.AgyModules.isEnabled('translate')) || UI.translateThinking === false) return;
  thinkQueue.length = 0;
  historyThinkObserver?.disconnect();
  // Do not rewrite hundreds of historical thoughts at once: their changing heights make
  // the whole conversation appear to wobble. Translate only what enters the viewport;
  // collapsed blocks are still translated on demand by their existing click handler.
  const targetLang = resolveThoughtTargetLang();
  const boxes = [...document.querySelectorAll('#thread .think, #rpBody .think')].reverse();
  for (const box of boxes) {
    const rec = box._thinkRec;
    if (!rec || rec.showOriginal || isAlreadyInTargetLang(rec.raw, targetLang)) continue;
    if (rec.translatedTargetLang === targetLang && (rec.committedOffset || 0) >= (rec.raw || '').length) continue;
    rec.trRetryCount = 0;
    observeHistoryThought(rec);
  }
}

async function pumpThoughtTranslation(rec, flushAll) {
  const translationEpoch = thinkTranslationEpoch;
  if (!rec || !rec.box || !rec.box.isConnected) return;
  if (rec.trTimer) { clearTimeout(rec.trTimer); rec.trTimer = null; }
  if ((window.AgyModules && !window.AgyModules.isEnabled('translate')) || UI.translateThinking === false || rec.showOriginal) {
    renderThinkingText(rec);
    return;
  }
  const raw = rec.raw || '';
  const targetLang = resolveThoughtTargetLang();
  if (!raw.trim() || isAlreadyInTargetLang(raw, targetLang)) {
    renderThinkingText(rec);
    return;
  }
  if (rec.trInFlight) {
    if (flushAll) rec.pendingFlush = true;
    return;
  }
  if (rec.translatedTargetLang && rec.translatedTargetLang !== targetLang) {
    rec.translatedPrefix = '';
    rec.committedOffset = 0;
    rec.translatedTargetLang = '';
  }
  const from = rec.committedOffset || 0;
  if (from >= raw.length) {
    rec.trStatus = rec.translatedPrefix ? 'ready' : rec.trStatus;
    renderThinkingText(rec);
    return;
  }
  const targetEnd = pickThoughtSliceEnd(raw, from, Boolean(flushAll));
  if (targetEnd <= from) return;
  const slice = raw.slice(from, targetEnd);
  if (!slice.trim()) {
    rec.committedOffset = targetEnd;
    rec.translatedTargetLang = targetLang;
    rec.trStatus = 'ready';
    renderThinkingText(rec);
    if (rec.committedOffset < raw.length && (!rec.streaming || rec.pendingFlush)) {
      await pumpThoughtTranslation(rec, true);
    }
    return;
  }

  rec.trInFlight = true;
  rec.trStatus = rec.translatedPrefix ? 'translating' : 'preparing';
  renderThinkingText(rec);
  let succeeded = false;
  try {
    const r = await api('/api/translate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: slice, to: targetLang }),
    });
    if (!rec.box.isConnected || translationEpoch !== thinkTranslationEpoch) return;
    if (r?.ok && typeof r.translated === 'string') {
      const part = r.translated.trim();
      const hadNl = slice.startsWith('\n') || rec.translatedPrefix.endsWith('\n') || /\n\s*$/.test(slice);
      if (part) {
        rec.translatedPrefix = rec.translatedPrefix
          ? `${rec.translatedPrefix}${hadNl ? '\n' : ' '}${part}`
          : part;
      }
      rec.committedOffset = targetEnd;
      rec.translatedTargetLang = targetLang;
      rec.trStatus = 'ready';
      rec.trRetryCount = 0;
      succeeded = true;
    } else {
      rec.trStatus = 'error';
    }
  } catch {
    if (!rec.box.isConnected || translationEpoch !== thinkTranslationEpoch) return;
    rec.trStatus = 'error';
  } finally {
    if (translationEpoch !== thinkTranslationEpoch) return;
    rec.trInFlight = false;
    renderThinkingText(rec);
    // Historical translation must never take over the scrollbar when it resolves later.
    if (rec.streaming && !rec.isReplay) scrollBottom();
    if (succeeded) {
      const wantMore = rec.pendingFlush || (rec.committedOffset < (rec.raw || '').length && !rec.streaming);
      if (wantMore && rec.box.isConnected && UI.translateThinking !== false && !rec.showOriginal) {
        rec.pendingFlush = false;
        await pumpThoughtTranslation(rec, true);
      } else if (rec.streaming && rec.committedOffset < (rec.raw || '').length) {
        const nextEnd = pickThoughtSliceEnd(rec.raw || '', rec.committedOffset, false);
        if (nextEnd > rec.committedOffset) await pumpThoughtTranslation(rec, false);
      }
    } else if (rec.box.isConnected && UI.translateThinking !== false && !rec.showOriginal) {
      const retryIdx = Number(rec.trRetryCount || 0);
      if (retryIdx >= THINK_RETRY_DELAYS.length + THINK_SLOW_RETRY_MAX) {
        rec.trStatus = 'failed';
        renderThinkingText(rec);
      } else {
        // 前 6 次按快速阶梯重试（约 38s），随后每 30s 慢速重试，重启/断网恢复后无需用户手动点也能自动补翻
        const delay = retryIdx < THINK_RETRY_DELAYS.length ? THINK_RETRY_DELAYS[retryIdx] : THINK_SLOW_RETRY_MS;
        rec.trStatus = retryIdx < THINK_RETRY_DELAYS.length ? 'error' : 'failed';
        rec.trRetryCount = retryIdx + 1;
        rec.trTimer = setTimeout(() => {
          rec.trTimer = null;
          if (rec.box.isConnected && !rec.trInFlight && UI.translateThinking !== false && !rec.showOriginal) {
            pumpThoughtTranslation(rec, !rec.streaming || Boolean(rec.pendingFlush));
          }
        }, delay);
        renderThinkingText(rec);
      }
    }
  }
}

function scheduleThoughtTranslate(rec) {
  if (!rec || UI.translateThinking === false || rec.showOriginal) return;
  if (!rec.raw || isAlreadyInTargetLang(rec.raw)) return;
  const nextEnd = pickThoughtSliceEnd(rec.raw, rec.committedOffset || 0, false);
  if (nextEnd > (rec.committedOffset || 0) && !rec.trInFlight) {
    if (rec.trTimer) { clearTimeout(rec.trTimer); rec.trTimer = null; }
    rec.trRetryCount = 0;
    pumpThoughtTranslation(rec, false);
    return;
  }
  if (rec.trTimer) return;
  rec.trTimer = setTimeout(() => {
    rec.trTimer = null;
    if (rec.box.isConnected && !rec.trInFlight && UI.translateThinking !== false && !rec.showOriginal) {
      pumpThoughtTranslation(rec, !rec.streaming);
    }
  }, 600);
}

// 浏览器网络恢复（online）时立即唤醒所有曾因断网/重启失败的思考翻译
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', () => {
    if (UI.translateThinking === false) return;
    document.querySelectorAll('#thread .think, #rpBody .think').forEach((box) => {
      const rec = box._thinkRec;
      if (!rec) return;
      if (rec.trTimer) { clearTimeout(rec.trTimer); rec.trTimer = null; }
      rec.trRetryCount = 0;
      if (!rec.trInFlight && !rec.showOriginal) pumpThoughtTranslation(rec, true);
    });
    refreshThinkingTranslation(false);
  });
}

function refreshThinkingTranslation(reset = false) {
  if (reset) {
    thinkTranslationEpoch += 1;
    thinkQueue.length = 0;
    historyThinkObserver?.disconnect();
    const records = new Set();
    document.querySelectorAll('#thread .think, #rpBody .think').forEach((box) => {
      if (box._thinkRec) records.add(box._thinkRec);
    });
    if (S.thought) records.add(S.thought);
    for (const rec of records) {
      if (rec.trTimer) clearTimeout(rec.trTimer);
      rec.trTimer = null;
      rec.trInFlight = false;
      rec.translatedPrefix = '';
      rec.translatedTargetLang = '';
      rec.committedOffset = 0;
      rec.trStatus = 'idle';
      rec.trRetryCount = 0;
      rec.pendingFlush = false;
      renderThinkingText(rec);
    }
  }
  if (UI.translateThinking !== false) {
    const targetLang = resolveThoughtTargetLang();
    queueHistoryThinkTranslations();
    document.querySelectorAll('#thread .think, #rpBody .think').forEach((box) => {
      const rec = box._thinkRec;
      if (rec) {
        rec.trRetryCount = 0;
        if (!rec.streaming && !isAlreadyInTargetLang(rec.raw, targetLang) && (rec.translatedTargetLang !== targetLang || (rec.committedOffset || 0) < (rec.raw || '').length)) {
          enqueueThinkTranslate(rec, true);
        }
        renderThinkingText(rec);
      }
    });
  } else {
    thinkQueue.length = 0;
    document.querySelectorAll('#thread .think, #rpBody .think').forEach((box) => {
      const rec = box._thinkRec;
      if (rec) renderThinkingText(rec);
    });
  }
}

function flushThought(force) {
  if (!S.thought) return;
  const paint = () => {
    thoughtFrame = null;
    thoughtTimer = null;
    if (!S.thought) return;
    thoughtLastAt = performance.now();
    renderThinkingText(S.thought);
    if (S.thought.streaming && (S.thought.raw || '').trim()) {
      scheduleThoughtTranslate(S.thought);
    }
    scrollBottom();
  };
  if (force) {
    if (thoughtTimer) { clearTimeout(thoughtTimer); thoughtTimer = null; }
    if (thoughtFrame) cancelAnimationFrame(thoughtFrame);
    thoughtFrame = null;
    paint();
    return;
  }
  if (thoughtFrame || thoughtTimer) return;
  const minGap = typeof window.__agyGetFrameIntervalMs === 'function' ? window.__agyGetFrameIntervalMs() : (1000 / 120);
  const waitMs = Math.max(0, minGap - (performance.now() - thoughtLastAt));
  if (waitMs > 1.5) {
    thoughtTimer = setTimeout(() => { thoughtTimer = null; thoughtFrame = requestAnimationFrame(paint); }, waitMs);
  } else {
    thoughtFrame = requestAnimationFrame(paint);
  }
}

if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'thoughtFrame', { get: () => thoughtFrame, set: (v) => { thoughtFrame = v; }, configurable: true });
  Object.defineProperty(window, 'thoughtTimer', { get: () => thoughtTimer, set: (v) => { thoughtTimer = v; }, configurable: true });
  Object.defineProperty(window, 'thoughtLastAt', { get: () => thoughtLastAt, set: (v) => { thoughtLastAt = v; }, configurable: true });
  Object.defineProperty(window, 'thinkTranslationEpoch', { get: () => thinkTranslationEpoch, set: (v) => { thinkTranslationEpoch = v; }, configurable: true });
  Object.assign(window, {
    resolveThoughtTargetLang, countScriptChars, isMostlyChineseText, isAlreadyInTargetLang,
    renderThinkingText, pickThoughtSliceEnd, observeHistoryThought, enqueueThinkTranslate,
    runNextQueuedThought, queueHistoryThinkTranslations, pumpThoughtTranslation,
    scheduleThoughtTranslate, refreshThinkingTranslation, flushThought,
  });
}
