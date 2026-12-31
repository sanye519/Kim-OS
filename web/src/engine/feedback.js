/**
 * 交互音效、移动端触觉反馈与桌面系统通知引擎。
 * 从 engine/core.js 独立拆出。
 */
function playGearDetentSound(speedRatio = 0.35, isEdge = false) {
  try {
    const ac = ensureUiAudioCtx();
    if (!ac) return;
    const now = ac.currentTime;
    const sp = Math.max(0, Math.min(1, Number(speedRatio) || 0));

    // 1. 精密金属棘爪弹回声（高频短脉冲噪声）
    const clickDur = isEdge ? 0.022 : (0.015 - sp * 0.005);
    const frameCount = Math.max(64, Math.floor(ac.sampleRate * clickDur));
    const buf = ac.createBuffer(1, frameCount, ac.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < frameCount; i += 1) {
      const env = Math.pow(1 - i / frameCount, isEdge ? 2.4 : 3.2);
      ch[i] = (Math.random() * 2 - 1) * env;
    }
    const noise = ac.createBufferSource();
    noise.buffer = buf;

    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(isEdge ? 1450 : (2300 + sp * 1700), now);
    bp.Q.setValueAtTime(isEdge ? 2.2 : (3.4 + sp * 1.4), now);

    const nGain = ac.createGain();
    const clickVol = isEdge ? 0.14 : (0.085 + sp * 0.055);
    nGain.gain.setValueAtTime(clickVol, now);
    nGain.gain.exponentialRampToValueAtTime(0.0008, now + clickDur);

    noise.connect(bp);
    bp.connect(nGain);
    nGain.connect(ac.destination);
    noise.start(now);
    noise.stop(now + clickDur + 0.004);

    // 2. 齿轮腔体微共鸣（模拟拨轮跳闸的清脆机械咬合感）
    const osc = ac.createOscillator();
    const oGain = ac.createGain();
    osc.type = 'triangle';
    const fStart = isEdge ? 420 : (860 + sp * 620);
    const fEnd = isEdge ? 165 : (300 + sp * 220);
    const oDur = isEdge ? 0.036 : (0.024 - sp * 0.008);
    osc.frequency.setValueAtTime(fStart, now);
    osc.frequency.exponentialRampToValueAtTime(fEnd, now + oDur);
    oGain.gain.setValueAtTime(isEdge ? 0.08 : (0.045 + sp * 0.025), now);
    oGain.gain.exponentialRampToValueAtTime(0.0008, now + oDur);
    osc.connect(oGain);
    oGain.connect(ac.destination);
    osc.start(now);
    osc.stop(now + oDur + 0.004);
  } catch { /* ignore */ }
}


function playNotifySound(force) {
  if (!force && !UI.notifySound) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ac = new AudioCtx();
    const now = ac.currentTime;
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.exponentialRampToValueAtTime(880, now + 0.12);
    gain.gain.setValueAtTime(0.08, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(now);
    osc.stop(now + 0.3);
    setTimeout(() => { try { ac.close(); } catch { /* ignore */ } }, 400);
  } catch { /* ignore */ }
}

let uiAudioCtx = null;
let lastUiSoundAt = 0;

function ensureUiAudioCtx() {
  if (uiAudioCtx) {
    if (uiAudioCtx.state === 'suspended') {
      try { uiAudioCtx.resume(); } catch { /* ignore */ }
    }
    return uiAudioCtx;
  }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  uiAudioCtx = new AudioCtx();
  return uiAudioCtx;
}

function playUiSound(kind = 'click') {
  if (UI.uiSounds === false) return;
  const perfNow = performance.now();
  const minGap = kind === 'send' ? 35 : 28;
  if (perfNow - lastUiSoundAt < minGap && kind !== 'send') return;
  lastUiSoundAt = perfNow;
  try {
    const ac = ensureUiAudioCtx();
    if (!ac) return;
    const now = ac.currentTime;
    const playTone = (freqStart, freqEnd, dur, gainPeak, type = 'sine', offset = 0) => {
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = type;
      const t0 = now + offset;
      osc.frequency.setValueAtTime(freqStart, t0);
      if (freqEnd && freqEnd !== freqStart) {
        osc.frequency.exponentialRampToValueAtTime(freqEnd, t0 + dur);
      }
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(gainPeak, t0 + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.01);
    };
    if (kind === 'switchOn') {
      playTone(540, 860, 0.048, 0.045, 'sine', 0);
    } else if (kind === 'switchOff') {
      playTone(640, 390, 0.048, 0.04, 'sine', 0);
    } else if (kind === 'shortcut') {
      playTone(1120, 1420, 0.032, 0.032, 'triangle', 0);
    } else if (kind === 'send') {
      playTone(587, 740, 0.045, 0.05, 'sine', 0);
      playTone(880, 988, 0.065, 0.045, 'sine', 0.035);
    } else {
      playTone(900, 440, 0.022, 0.032, 'sine', 0);
    }
  } catch { /* ignore */ }
}
window.__agyPlayUiSound = playUiSound;

let lastMobileHapticAt = 0;
const HAPTIC_PATTERNS = {
  tap: 8,
  click: 8,
  step: 6,
  select: 10,
  switchOn: 12,
  switchOff: 8,
  send: 14,
  longpress: 14,
  handoff: [8, 36, 8],
};

function isTouchCapableMobileDevice() {
  try {
    if (typeof isMobile === 'function' && isMobile()) return true;
    if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
    if (('ontouchstart' in window) && Number(navigator.maxTouchPoints || 0) > 0 && window.innerWidth <= 1024) return true;
  } catch { /* ignore */ }
  return false;
}

function triggerMobileHaptic(kind = 'tap', opts = {}) {
  if (UI.mobileHaptics === false && !opts.force) return false;
  if (!opts.force && !isTouchCapableMobileDevice()) return false;
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return false;
  const now = performance.now();
  const urgent = kind === 'send' || kind === 'longpress' || kind === 'handoff' || Boolean(opts.force);
  if (!urgent && (now - lastMobileHapticAt) < 24) return false;
  lastMobileHapticAt = now;
  const pattern = Array.isArray(kind) ? kind : (typeof kind === 'number' ? kind : (HAPTIC_PATTERNS[kind] || 8));
  try {
    return Boolean(navigator.vibrate(pattern));
  } catch {
    return false;
  }
}
window.__agyHaptic = triggerMobileHaptic;

const GLOBAL_TAP_FEEDBACK_SEL = [
  'button', '[role="button"]', '[role="tab"]', '[role="menuitem"]', 'summary',
  '.rp-tab-pill', '.session', '.pin-card', '.amb-opt', '.seg button', '.kmenu-row',
  '.kmenu-model-row', '.composer-mascot', '.brand-gemini', '.proj-hd',
  '.ideas-row', '.media-thumb', '.file-thumb', '.u-media-thumb', '.ideas-img-thumb',
  '.tl-head', '.nc-head', '.acct-pop-item', '.acct-menu-item',
].join(', ');

document.addEventListener('click', (e) => {
  if (e.button && e.button !== 0) return;
  const target = e.target;
  if (!target || typeof target.closest !== 'function') return;
  if (target.closest('#send')) return;
  const sw = target.closest('.sw, [role="switch"]');
  if (sw) {
    if (sw.disabled || sw.getAttribute('aria-disabled') === 'true') return;
    const prevOn = sw.classList.contains('on') || sw.getAttribute('aria-pressed') === 'true' || sw.getAttribute('aria-checked') === 'true';
    const nextKind = !prevOn ? 'switchOn' : 'switchOff';
    playUiSound(nextKind);
    triggerMobileHaptic(nextKind);
    return;
  }
  const chk = target.closest('input[type="checkbox"], input[type="radio"]');
  if (chk && !chk.disabled) {
    const nextKind = chk.checked ? 'switchOn' : 'switchOff';
    playUiSound(nextKind);
    triggerMobileHaptic(nextKind);
    return;
  }
  const clickable = target.closest(GLOBAL_TAP_FEEDBACK_SEL);
  if (!clickable) return;
  if (clickable.disabled || clickable.getAttribute('aria-disabled') === 'true') return;
  triggerMobileHaptic('tap');
  if (clickable.textContent?.trim() === '试听' && clickable.closest('#setBody')) return;
  playUiSound('click');
}, true);

const activeDesktopNotifs = new Set();

function sendSystemNotify(title, body, forceOrOpts) {
  const opts = (forceOrOpts && typeof forceOrOpts === 'object')
    ? forceOrOpts
    : { force: Boolean(forceOrOpts) };
  const force = Boolean(opts.force);
  const targetSid = opts.sessionId ? String(opts.sessionId) : (S.sid || '');
  const targetTitle = opts.sessionTitle ? String(opts.sessionTitle) : (S.currentTitle || '会话');
  const isAway = Boolean(document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus()));
  const isBackgroundSession = Boolean(targetSid && S.sid && targetSid !== S.sid);

  playNotifySound(false);
  if ((force || (UI.notify && (isAway || isBackgroundSession))) && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const notif = new Notification(title, {
        body,
        icon: '/assets/icon-192.png?v=3',
        tag: opts.tag || (targetSid ? `agy-session-${targetSid}` : undefined),
        renotify: true,
        data: { sessionId: targetSid, sessionTitle: targetTitle },
      });
      // Keep a strong reference while open so Chromium does not GC the onclick handler prematurely
      activeDesktopNotifs.add(notif);
      const cleanup = () => activeDesktopNotifs.delete(notif);
      notif.onclose = cleanup;
      notif.onerror = cleanup;
      notif.onclick = (ev) => {
        try { ev?.preventDefault?.(); } catch { /* ignore */ }
        try { window.focus(); } catch { /* ignore */ }
        try { window.top?.focus?.(); } catch { /* ignore */ }
        try {
          if ($('settings') && !$('settings').hidden) $('setClose')?.click();
          if (typeof closeGeminiModal === 'function') closeGeminiModal();
          if (typeof isFlowModalOpen === 'function' && isFlowModalOpen()) closeFlowModal();
        } catch { /* ignore */ }
        if (window.__agyRevertConfirmOpen || document.querySelector('.confirm-backdrop')) {
          if (typeof toast === 'function') toast('当前正在确认撤回操作，请先完成或取消弹窗后再切换对话', { duration: 2800, tone: 'info' });
        } else if (targetSid && targetSid !== S.sid && typeof openSession === 'function') {
          Promise.resolve(openSession(targetSid, targetTitle || '会话')).catch(() => {});
        } else if (typeof scrollBottom === 'function') {
          scrollBottom();
        }
        try { notif.close(); } catch { /* ignore */ }
        cleanup();
      };
    } catch { /* ignore */ }
  }
}

if (typeof window !== 'undefined') {
  Object.assign(window, {
    playGearDetentSound, playNotifySound, ensureUiAudioCtx, playUiSound,
    isTouchCapableMobileDevice, triggerMobileHaptic, sendSystemNotify,
  });
}
