import crypto from 'node:crypto';
import { listLocalLanUrls } from './keystore-settings.mjs';
import { deriveSyncProfileKey, sealProfileSecretsForSync, unsealProfileSecretsFromSync } from './profile-sync.mjs';
import { deriveSyncTranslateShareKey } from './translate.mjs';

const PEER_PUSH_DEBOUNCE_MS = 300;
const VALID_MEDIA_FILE_RE = /^(?:iimg_[A-Za-z0-9_-]{6,40}\.(?:png|jpg|jpeg|webp|gif|bmp|avif)|ifile_[A-Za-z0-9_-]{6,40}\.[a-z0-9]{1,12})$/i;
export const MAX_SYNC_IDEA_MEDIA_BYTES = 20 * 1024 * 1024;

export function deriveSyncPeerToken(syncSecret, targetDeviceId = '') {
  const sec = String(syncSecret || '').trim();
  const dev = String(targetDeviceId || '').trim();
  if (!sec || !dev) return '';
  return `sync_peer_${crypto.createHmac('sha256', sec).update(`kimos-sync-peer:${dev}`).digest('hex').slice(0, 32)}`;
}

function timingSafeTokenMatch(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa || !sb) return false;
  const ha = crypto.createHash('sha256').update(sa).digest();
  const hb = crypto.createHash('sha256').update(sb).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function normalizePeerGatewayUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(clean)) return '';
  try {
    const u = new URL(clean);
    const host = u.hostname.toLowerCase();
    if (host === '169.254.169.254' || host === 'metadata.google.internal') return '';
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

export function sanitizeDeviceId(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

export function createGiteeSyncPeers({
  settings,
  GATEWAY_PORT,
  isolatedNoRemote,
  getRuntimeState,
  ensureDeviceIdentity,
  resolveRemoteTarget,
  isGiteeModuleActive,
  getIdeas,
  getProfileSync,
  getTranslateService,
  saveRuntimeState,
  onSyncComplete = null,
  getStatus = () => null,
  log = () => {},
} = {}) {
  let peerPushTimer = null;
  const peerUrlFailedUntil = new Map();
  const peerUrlFailCounts = new Map();
  const preferredPeerUrl = new Map();

  function getLocalSyncSharedSecret() {
    const target = resolveRemoteTarget();
    return String(target.token || settings?.lanKvm?.secretKey || '').trim();
  }

  function getPeerProfileSyncKey() {
    const target = resolveRemoteTarget();
    return deriveSyncProfileKey(getLocalSyncSharedSecret(), target?.repoSlug || '');
  }

  function getLocalPeerUrls() {
    const out = [];
    const seen = new Set();
    const add = (raw) => {
      const norm = normalizePeerGatewayUrl(raw);
      if (!norm) return;
      const k = norm.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      out.push(norm);
    };
    const trSvc = typeof getTranslateService === 'function' ? getTranslateService() : null;
    if (trSvc?.getShareableEndpoints) {
      for (const u of trSvc.getShareableEndpoints()) add(u);
    } else {
      for (const u of listLocalLanUrls(GATEWAY_PORT)) add(u);
      for (const u of (Array.isArray(settings?.observedPublicOrigins) ? settings.observedPublicOrigins : [])) add(u);
    }
    return out.slice(0, 10);
  }

  function verifyPeerSyncRequest(req) {
    if (isolatedNoRemote || !isGiteeModuleActive()) return false;
    const provided = String(req?.headers?.['x-agy-sync-token'] || '').trim();
    if (!provided) return false;
    const secret = getLocalSyncSharedSecret();
    const myId = ensureDeviceIdentity().deviceId;
    const expected = deriveSyncPeerToken(secret, myId);
    return Boolean(expected && timingSafeTokenMatch(provided, expected));
  }

  function listDirectSyncPeers() {
    const myId = getRuntimeState().deviceId || ensureDeviceIdentity().deviceId;
    const sharedSecret = getLocalSyncSharedSecret();
    if (!sharedSecret) return [];
    const localUrlSet = new Set(getLocalPeerUrls().map((u) => u.toLowerCase()));
    const trustedLanPeers = Array.isArray(settings?.lanKvm?.trustedPeers) ? settings.lanKvm.trustedPeers : [];
    const out = [];
    for (const d of (getRuntimeState().devices || [])) {
      if (!d || !d.deviceId || d.deviceId === myId) continue;
      const urls = [];
      const seen = new Set();
      const pushUrl = (raw) => {
        const norm = normalizePeerGatewayUrl(raw);
        if (!norm) return;
        const low = norm.toLowerCase();
        if (seen.has(low) || localUrlSet.has(low)) return;
        seen.add(low);
        urls.push(norm);
      };
      for (const u of (Array.isArray(d.peerUrls) ? d.peerUrls : [])) pushUrl(u);
      for (const u of (Array.isArray(d.translatePeer?.urls) ? d.translatePeer.urls : [])) pushUrl(u);
      // 复用已配对的无界键鼠局域网 IP，作为同网段网关直连候选（免手动配置）
      const dName = String(d.deviceName || d.hostname || '').trim().toLowerCase();
      if (dName) {
        for (const tp of trustedLanPeers) {
          const tpName = String(tp?.deviceName || '').trim().toLowerCase();
          const tpIp = String(tp?.ip || '').trim();
          if (tpIp && tpName && tpName === dName) pushUrl(`http://${tpIp}:${GATEWAY_PORT}`);
        }
      }
      if (!urls.length) continue;
      const token = deriveSyncPeerToken(sharedSecret, d.deviceId);
      if (!token) continue;
      out.push({
        deviceId: d.deviceId,
        deviceName: d.deviceName || d.hostname || d.deviceId,
        urls,
        token,
      });
    }
    return out;
  }

  function markPeerSyncUrlFailed(base) {
    const fails = (peerUrlFailCounts.get(base) || 0) + 1;
    peerUrlFailCounts.set(base, fails);
    const cooldownMs = fails >= 3 ? 2 * 60 * 1000 : 15000;
    peerUrlFailedUntil.set(base, Date.now() + cooldownMs);
  }

  async function pushDeltaToPeers(reason = 'change') {
    if (isolatedNoRemote || !isGiteeModuleActive()) return { delivered: 0 };
    const peers = listDirectSyncPeers();
    if (!peers.length) return { delivered: 0 };
    const identity = ensureDeviceIdentity();
    const ideasSvc = getIdeas();
    const profileSync = getProfileSync();
    const payload = {
      version: 1,
      reason,
      deviceId: identity.deviceId,
      deviceName: identity.deviceName,
      sentAt: Date.now(),
      senderUrls: getLocalPeerUrls(),
      ideas: ideasSvc?.exportSyncSnapshot ? ideasSvc.exportSyncSnapshot() : null,
      profile: profileSync?.exportSyncProfile
        ? sealProfileSecretsForSync(profileSync.exportSyncProfile(), getPeerProfileSyncKey())
        : null,
    };
    const bodyStr = JSON.stringify(payload);
    let delivered = 0;
    await Promise.all(peers.map(async (peer) => {
      const urls = [...peer.urls];
      const cached = preferredPeerUrl.get(peer.deviceId);
      if (cached && urls.includes(cached)) {
        urls.splice(urls.indexOf(cached), 1);
        urls.unshift(cached);
      }
      for (const base of urls) {
        const now = Date.now();
        if (now < (peerUrlFailedUntil.get(base) || 0)) continue;
        try {
          const r = await fetch(`${base}/api/sync/peer-push`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'x-agy-sync-token': peer.token,
            },
            body: bodyStr,
            signal: AbortSignal.timeout(3500),
          });
          if (r.ok) {
            peerUrlFailedUntil.delete(base);
            peerUrlFailCounts.delete(base);
            preferredPeerUrl.set(peer.deviceId, base);
            delivered += 1;
            return;
          }
          markPeerSyncUrlFailed(base);
        } catch {
          markPeerSyncUrlFailed(base);
        }
      }
    }));
    return { delivered };
  }

  function scheduleFastPeerPush(reason = 'change') {
    if (isolatedNoRemote || !isGiteeModuleActive()) return;
    if (peerPushTimer) clearTimeout(peerPushTimer);
    peerPushTimer = setTimeout(() => {
      peerPushTimer = null;
      pushDeltaToPeers(reason).catch(() => {});
    }, PEER_PUSH_DEBOUNCE_MS);
    if (peerPushTimer.unref) peerPushTimer.unref();
  }

  async function downloadMissingPeerIdeaMedia(items, senderDeviceId, senderUrls) {
    const ideasSvc = getIdeas();
    if (!ideasSvc?.IDEAS_MEDIA_DIR || !Array.isArray(items) || !items.length) return 0;
    const sharedSecret = getLocalSyncSharedSecret();
    const senderToken = deriveSyncPeerToken(sharedSecret, senderDeviceId);
    const urls = (Array.isArray(senderUrls) ? senderUrls : []).map(normalizePeerGatewayUrl).filter(Boolean).slice(0, 6);
    if (!senderToken || !urls.length) return 0;
    const missing = new Set();
    for (const it of items) {
      const all = [...(Array.isArray(it?.images) ? it.images : []), ...(Array.isArray(it?.files) ? it.files : [])];
      for (const att of all) {
        const f = String(att?.file || '').trim();
        if (!VALID_MEDIA_FILE_RE.test(f)) continue;
        if (!fs.existsSync(path.join(ideasSvc.IDEAS_MEDIA_DIR, f))) missing.add(f);
      }
    }
    if (!missing.size) return 0;
    let copied = 0;
    fs.mkdirSync(ideasSvc.IDEAS_MEDIA_DIR, { recursive: true });
    for (const fileName of missing) {
      for (const base of urls) {
        try {
          const r = await fetch(`${base}/api/sync/peer-media/${encodeURIComponent(fileName)}`, {
            headers: { 'x-agy-sync-token': senderToken },
            signal: AbortSignal.timeout(8000),
          });
          if (!r.ok) continue;
          const ab = await r.arrayBuffer();
          const buf = Buffer.from(ab);
          if (!buf.length || buf.length > MAX_SYNC_IDEA_MEDIA_BYTES) continue;
          fs.writeFileSync(path.join(ideasSvc.IDEAS_MEDIA_DIR, fileName), buf);
          copied += 1;
          break;
        } catch { /* try next url */ }
      }
    }
    return copied;
  }

  async function receivePeerPush(payload = {}) {
    if (isolatedNoRemote || !isGiteeModuleActive()) {
      return { ok: false, error: '云同步未启用' };
    }
    const myId = ensureDeviceIdentity().deviceId;
    const senderId = sanitizeDeviceId(payload.deviceId || '');
    if (!senderId || senderId === myId) {
      return { ok: true, ignored: true };
    }
    const ideasSvc = getIdeas();
    const profileSync = getProfileSync();
    let ideasMutated = false;
    let addedIdeas = 0;
    let updatedIdeas = 0;
    let removedIdeas = 0;
    let copiedMedia = 0;
    let clientPrefsMutated = false;
    let serverSettingsMutated = false;
    const updatedProfileSections = [];

    if (payload.ideas && ideasSvc?.mergeExternalSnapshot) {
      const items = Array.isArray(payload.ideas.items) ? payload.ideas.items : [];
      const tombstones = payload.ideas.tombstones && typeof payload.ideas.tombstones === 'object' ? payload.ideas.tombstones : {};
      copiedMedia = await downloadMissingPeerIdeaMedia(items, senderId, payload.senderUrls);
      const r = ideasSvc.mergeExternalSnapshot({ items, tombstones });
      addedIdeas = r.added || 0;
      updatedIdeas = r.updated || 0;
      removedIdeas = r.removed || 0;
      ideasMutated = Boolean(r.changed || copiedMedia > 0);
    }

    if (payload.profile && profileSync?.mergeExternalProfile) {
      const r = profileSync.mergeExternalProfile(unsealProfileSecretsFromSync(payload.profile, getPeerProfileSyncKey()));
      if (r?.changed) {
        for (const sec of r.updatedSections || []) updatedProfileSections.push(sec);
        clientPrefsMutated = Boolean(r.clientChanged);
        serverSettingsMutated = Boolean(r.serverChanged);
      }
    }

    // 顺便记住对端最新可用地址，便于反向秒推
    if (Array.isArray(payload.senderUrls) && payload.senderUrls.length) {
      const cleanUrls = payload.senderUrls.map(normalizePeerGatewayUrl).filter(Boolean).slice(0, 10);
      if (cleanUrls.length) {
        const existing = (getRuntimeState().devices || []).find((d) => d && d.deviceId === senderId);
        if (existing) {
          existing.peerUrls = cleanUrls;
          existing.updatedAt = Math.max(Number(existing.updatedAt || 0), Date.now());
        } else {
          getRuntimeState().devices = [
            ...(getRuntimeState().devices || []),
            {
              deviceId: senderId,
              deviceName: String(payload.deviceName || senderId).slice(0, 48),
              updatedAt: Date.now(),
              peerUrls: cleanUrls,
              isCurrent: false,
            },
          ];
        }
        saveRuntimeState();
      }
    }

    const localMutated = Boolean(ideasMutated || clientPrefsMutated || serverSettingsMutated);
    if (localMutated && typeof onSyncComplete === 'function') {
      try {
        onSyncComplete({
          ok: true,
          localMutated: true,
          ideasMutated,
          tokensMutated: false,
          clientPrefsMutated,
          serverSettingsMutated,
          pluginsMutated: updatedProfileSections.includes('optionalModules') || updatedProfileSections.includes('mcpServers'),
          summary: {
            reason: 'peer-push',
            fromDeviceId: senderId,
            fromDeviceName: String(payload.deviceName || senderId),
            addedIdeas,
            updatedIdeas,
            removedIdeas,
            copiedMedia,
            updatedProfileSections,
          },
          status: getStatus(),
        });
      } catch { /* ignore */ }
      log('[gitee-sync:peer-push]', `from=${payload.deviceName || senderId}`, `ideas=+${addedIdeas}/~${updatedIdeas}/-${removedIdeas}`, `media=${copiedMedia}`, `profile=${updatedProfileSections.join(',') || 'none'}`);
    }
    return {
      ok: true,
      localMutated,
      ideasMutated,
      clientPrefsMutated,
      serverSettingsMutated,
      addedIdeas,
      updatedIdeas,
      removedIdeas,
      copiedMedia,
    };
  }

  function resolvePeerMediaFile(fileName) {
    const clean = String(fileName || '').trim();
    if (!VALID_MEDIA_FILE_RE.test(clean)) return null;
    return getIdeas()?.resolveMediaFile?.(clean) || null;
  }

  function getTranslatePeers() {
    const myId = getRuntimeState().deviceId || ensureDeviceIdentity().deviceId;
    const sharedSecret = getLocalSyncSharedSecret();
    return (getRuntimeState().devices || [])
      .filter((d) => d && d.deviceId !== myId && d.translatePeer?.hunyuanInstalled && d.translatePeer?.urls?.length)
      .map((d) => {
        const shareKey = String(d.translatePeer.shareKey || '').trim()
          || deriveSyncTranslateShareKey(sharedSecret, d.deviceId);
        if (!shareKey) return null;
        return {
          ...d,
          isCurrent: false,
          translatePeer: {
            ...d.translatePeer,
            shareKey,
          },
        };
      })
      .filter(Boolean);
  }

  function cancelPendingPeerPush() {
    if (peerPushTimer) { clearTimeout(peerPushTimer); peerPushTimer = null; }
  }

  return {
    getLocalSyncSharedSecret,
    getLocalPeerUrls,
    verifyPeerSyncRequest,
    listDirectSyncPeers,
    pushDeltaToPeers,
    scheduleFastPeerPush,
    receivePeerPush,
    resolvePeerMediaFile,
    getTranslatePeers,
    cancelPendingPeerPush,
  };
}
