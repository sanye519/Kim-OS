import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeGiteeBaseUrl } from './gitee.mjs';
import { isModuleEnabled } from './optional-modules.mjs';
import { execGitRaw } from './util.mjs';
import { createGiteeSyncExtensions, VALID_EXT_SLUG_RE } from './gitee-sync-extensions.mjs';
import { createGiteeSyncPeers, deriveSyncPeerToken, MAX_SYNC_IDEA_MEDIA_BYTES, normalizePeerGatewayUrl, sanitizeDeviceId } from './gitee-sync-peers.mjs';
import { deriveSyncProfileKey, sealProfileSecretsForSync, unsealProfileSecretsFromSync } from './profile-sync.mjs';
export { deriveSyncPeerToken };

const DEFAULT_SYNC_BRANCH = 'sync-data';
const DEFAULT_SYNC_INTERVAL_MS = 15 * 60 * 1000;
const CHANGE_DEBOUNCE_MS = 800;
const FAST_HEAD_POLL_ACTIVE_MS = 3500;
const FAST_HEAD_POLL_IDLE_MS = 30000;
const REPO_PRIVATE_CACHE_TTL_MS = 30 * 60 * 1000;
const GATEWAY_PORT = Number(process.env.AGY_ACP_PORT || 7791);
const VALID_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const PROTECTED_BRANCHES = new Set(['main', 'master', 'HEAD']);
const VALID_MEDIA_FILE_RE = /^(?:iimg_[A-Za-z0-9_-]{6,40}\.(?:png|jpg|jpeg|webp|gif|bmp|avif)|ifile_[A-Za-z0-9_-]{6,40}\.[a-z0-9]{1,12})$/i;

function generateDefaultDeviceId() {
  const hostSlug = sanitizeDeviceId(os.hostname() || 'device').slice(0, 20) || 'device';
  const rand = crypto.randomBytes(3).toString('hex');
  return `dev-${hostSlug}-${rand}`;
}

export function normalizeSyncBranch(raw, fallback = DEFAULT_SYNC_BRANCH) {
  const clean = String(raw || '').trim();
  if (!clean || clean.includes('..') || !VALID_BRANCH_RE.test(clean) || PROTECTED_BRANCHES.has(clean)) {
    return fallback;
  }
  return clean;
}

export function parseGiteeRepoSlugFromUrl(rawUrl, baseUrl = 'https://gitee.com') {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s.replace(/\.git$/i, ''))) {
    return s.replace(/\.git$/i, '');
  }
  const sshMatch = s.match(/^git@([^:]+):([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (sshMatch) {
    const expectedHost = new URL(normalizeGiteeBaseUrl(baseUrl)).host.toLowerCase();
    if (sshMatch[1].toLowerCase() === expectedHost) return sshMatch[2];
    return '';
  }
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const expectedHost = new URL(normalizeGiteeBaseUrl(baseUrl)).host.toLowerCase();
      if (u.host.toLowerCase() !== expectedHost) return '';
      const slug = u.pathname.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
      if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) return slug;
    } catch { /* ignore */ }
  }
  return '';
}

function readOriginUrlFromGitConfig(rootDir) {
  try {
    const cfgPath = path.join(rootDir, '.git', 'config');
    if (!fs.existsSync(cfgPath)) return '';
    const txt = fs.readFileSync(cfgPath, 'utf8');
    const secMatch = txt.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/);
    if (!secMatch) return '';
    const urlMatch = secMatch[1].match(/^\s*url\s*=\s*(.+)$/m);
    return urlMatch ? urlMatch[1].trim() : '';
  } catch {
    return '';
  }
}

function writeJsonIfChanged(filePath, data) {
  const nextText = JSON.stringify(data, null, 2) + '\n';
  try {
    if (fs.existsSync(filePath)) {
      const prev = fs.readFileSync(filePath, 'utf8');
      if (prev === nextText) return false;
    }
  } catch { /* ignore */ }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, nextText, 'utf8');
  return true;
}

function monthKeyFromTs(ts) {
  const d = new Date(Number(ts));
  if (!Number.isFinite(d.getTime())) return 'unknown';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function createGiteeSyncService({
  ROOT_DIR,
  DATA_DIR,
  settings,
  getIdeas = () => null,
  getTokenLedger = () => null,
  getProfileSync = () => null,
  getTranslateService = () => null,
  getActiveClientCount = () => 0,
  invalidateSkillsCache = () => {},
  writeFileAtomicSync = null,
  onSyncComplete = null,
  branch: branchOverride = DEFAULT_SYNC_BRANCH,
  deviceId: deviceIdOverride = '',
  deviceName: deviceNameOverride = '',
  remoteUrlOverride = '',
  isIsolated = process.env.AGY_ACP_ISOLATED === '1',
  log = () => {},
}) {
  const SYNC_DIR = path.join(DATA_DIR, 'gitee-sync');
  const STATE_FILE = path.join(DATA_DIR, 'gitee-sync-state.json');
  const syncBranch = normalizeSyncBranch(branchOverride, DEFAULT_SYNC_BRANCH);
  const isolatedNoRemote = Boolean(isIsolated) && !remoteUrlOverride;

  let syncInFlight = null;
  let changeDebounceTimer = null;
  let periodicTimer = null;
  let headWatchTimer = null;
  let headWatchRunning = false;
  let headWatchStopped = true;
  let headWatchBackoffUntil = 0;
  let lastKnownRemoteHeadSha = '';
  let lastBranchEtag = '';
  let bootTimer = null;
  let unsubIdeas = null;
  let unsubTokens = null;
  let unsubProfile = null;
  let tokenDirty = false;
  let detectedRepoCache = null;
  let repoPrivateCache = { key: '', verifiedAt: 0 };
  let localRepoInitCache = { remoteUrl: '', deviceName: '' };

  let runtimeState = {
    deviceId: '',
    lastSyncAt: 0,
    lastPushAt: 0,
    lastStatus: 'idle',
    lastError: '',
    lastSummary: null,
    devices: [],
    customSkillTombstones: {},
    // External plugin packs: tombstones propagate deletions; knownExternalPlugins remembers which
    // plugin slugs existed locally at the last export so a manual folder removal can be detected.
    externalPluginTombstones: {},
    knownExternalPlugins: [],
  };

  function sanitizeTombstoneMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const slug = String(k || '').trim();
      const ts = Number(v || 0) || 0;
      if (!VALID_EXT_SLUG_RE.test(slug) || slug === '.' || slug === '..' || ts <= 0) continue;
      out[slug] = ts;
    }
    return out;
  }

  function loadRuntimeState() {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          runtimeState = {
            deviceId: sanitizeDeviceId(parsed.deviceId || parsed.lastSummary?.deviceId || ''),
            lastSyncAt: Number(parsed.lastSyncAt || 0) || 0,
            lastPushAt: Number(parsed.lastPushAt || 0) || 0,
            lastStatus: String(parsed.lastStatus || 'idle'),
            lastError: String(parsed.lastError || ''),
            lastSummary: parsed.lastSummary || null,
            devices: Array.isArray(parsed.devices) ? parsed.devices : [],
            customSkillTombstones: sanitizeTombstoneMap(parsed.customSkillTombstones),
            externalPluginTombstones: sanitizeTombstoneMap(parsed.externalPluginTombstones),
            knownExternalPlugins: Array.isArray(parsed.knownExternalPlugins)
              ? [...new Set(parsed.knownExternalPlugins.map((x) => String(x || '').trim()).filter((x) => VALID_EXT_SLUG_RE.test(x)))]
              : [],
          };
        }
      }
    } catch { /* ignore */ }
  }

  function saveRuntimeState() {
    try {
      const payload = JSON.stringify(runtimeState, null, 2);
      if (typeof writeFileAtomicSync === 'function') {
        writeFileAtomicSync(STATE_FILE, payload);
      } else {
        fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
        fs.writeFileSync(STATE_FILE, payload, 'utf8');
      }
    } catch (e) {
      log('[gitee-sync:state]', e?.message || e);
    }
  }

  loadRuntimeState();

  function detectDefaultRepoSlug() {
    if (detectedRepoCache !== null) return detectedRepoCache;
    const baseUrl = normalizeGiteeBaseUrl(settings?.gitee?.baseUrl || process.env.GITEE_BASE_URL);
    const originUrl = readOriginUrlFromGitConfig(ROOT_DIR);
    detectedRepoCache = parseGiteeRepoSlugFromUrl(originUrl, baseUrl);
    return detectedRepoCache;
  }

  function ensureDeviceIdentity() {
    const fixedId = sanitizeDeviceId(deviceIdOverride);
    let deviceId = fixedId || runtimeState.deviceId || sanitizeDeviceId(settings?.giteeSync?.deviceId || '');
    if (!deviceId) {
      deviceId = generateDefaultDeviceId();
    }
    if (!fixedId && runtimeState.deviceId !== deviceId) {
      runtimeState.deviceId = deviceId;
      saveRuntimeState();
    }
    const deviceName = String(deviceNameOverride || os.hostname() || deviceId).trim().slice(0, 48);
    return { deviceId, deviceName, branch: syncBranch };
  }

  function resolveRemoteTarget() {
    const identity = ensureDeviceIdentity();
    const baseUrl = normalizeGiteeBaseUrl(settings?.gitee?.baseUrl || process.env.GITEE_BASE_URL);
    const token = String(settings?.gitee?.token || process.env.GITEE_TOKEN || process.env.Gitee || '').trim();
    const username = String(settings?.gitee?.username || '').trim();
    if (remoteUrlOverride) {
      return {
        identity,
        baseUrl,
        token,
        username,
        repoSlug: 'local/override',
        remoteUrl: remoteUrlOverride,
      };
    }
    const repoSlug = detectDefaultRepoSlug();
    const remoteUrl = repoSlug ? `${baseUrl}/${repoSlug}.git` : '';
    return {
      identity,
      baseUrl,
      token,
      username,
      repoSlug,
      remoteUrl,
    };
  }

  async function runGit(args, { cwd = SYNC_DIR, baseUrl = '', username = '', token = '', timeoutMs = 90000 } = {}) {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    let basic = '';
    if (token && baseUrl && /^https?:\/\//i.test(baseUrl)) {
      try {
        const origin = new URL(baseUrl).origin;
        basic = Buffer.from(`${username || 'oauth2'}:${token}`, 'utf8').toString('base64');
        env.GIT_CONFIG_COUNT = '1';
        env.GIT_CONFIG_KEY_0 = `http.${origin}/.extraHeader`;
        env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
      } catch { /* ignore */ }
    }
    const { err, stdout, stderr } = await execGitRaw(cwd, args, { timeout: timeoutMs, env, quotePath: true });
    const scrub = (s) => {
      let out = String(s || '');
      if (basic) out = out.replaceAll(basic, '<REDACTED>');
      if (token) out = out.replaceAll(token, '<REDACTED>');
      return out.trim();
    };
    return err
      ? { ok: false, code: err.code || 1, stdout: scrub(stdout), stderr: scrub(stderr || err.message) }
      : { ok: true, code: 0, stdout: scrub(stdout), stderr: scrub(stderr) };
  }

  async function ensureLocalSyncRepo(target) {
    fs.mkdirSync(SYNC_DIR, { recursive: true });
    const gitOpts = { cwd: SYNC_DIR, baseUrl: target.baseUrl, username: target.username, token: target.token };
    const gitDirExists = fs.existsSync(path.join(SYNC_DIR, '.git'));
    if (!gitDirExists) {
      const initR = await runGit(['init'], gitOpts);
      if (!initR.ok) throw new Error(`初始化同步目录失败: ${initR.stderr || initR.stdout}`);
      localRepoInitCache = { remoteUrl: '', deviceName: '' };
    }
    const wantName = target.identity.deviceName || 'Kim OS';
    if (!gitDirExists || localRepoInitCache.remoteUrl !== target.remoteUrl || localRepoInitCache.deviceName !== wantName) {
      await runGit(['config', 'user.name', wantName], gitOpts);
      await runGit(['config', 'user.email', 'sync@kim-os.local'], gitOpts);
      await runGit(['config', 'core.quotepath', 'false'], gitOpts);

      const existingRemote = await runGit(['remote', 'get-url', 'origin'], gitOpts);
      if (!existingRemote.ok) {
        const addR = await runGit(['remote', 'add', 'origin', target.remoteUrl], gitOpts);
        if (!addR.ok) throw new Error(`设置远端地址失败: ${addR.stderr || addR.stdout}`);
      } else if (existingRemote.stdout !== target.remoteUrl) {
        await runGit(['remote', 'set-url', 'origin', target.remoteUrl], gitOpts);
      }
      localRepoInitCache = { remoteUrl: target.remoteUrl, deviceName: wantName };
    }

    if (fs.existsSync(path.join(SYNC_DIR, '.git', 'rebase-merge')) || fs.existsSync(path.join(SYNC_DIR, '.git', 'rebase-apply'))) {
      await runGit(['rebase', '--abort'], gitOpts);
    }

    const branch = target.identity.branch;
    const fetchR = await runGit(['fetch', '--no-tags', '--depth', '20', 'origin', branch], gitOpts);
    if (fetchR.ok) {
      const co = await runGit(['checkout', '-B', branch, 'FETCH_HEAD'], gitOpts);
      if (!co.ok) throw new Error(`切换同步分支失败: ${co.stderr || co.stdout}`);
      await runGit(['clean', '-fd'], gitOpts);
      return { remoteExisted: true, gitOpts };
    }

    const errLower = `${fetchR.stderr} ${fetchR.stdout}`.toLowerCase();
    const missingRef = /couldn't find remote ref|could not find remote ref|no such ref|not found/i.test(errLower);
    if (!missingRef) {
      throw new Error(`拉取远端分支 ${branch} 失败: ${fetchR.stderr || fetchR.stdout}`);
    }

    await runGit(['checkout', '--orphan', branch], gitOpts);
    await runGit(['rm', '-rf', '--ignore-unmatch', '.'], gitOpts);
    await runGit(['clean', '-fd'], gitOpts);
    writeJsonIfChanged(path.join(SYNC_DIR, '.sync-meta.json'), {
      schemaVersion: 1,
      purpose: 'Kim OS multi-device sync branch (favorites + token usage)',
      branch,
      createdAt: Date.now(),
    });
    fs.writeFileSync(
      path.join(SYNC_DIR, 'README.md'),
      `# Kim OS Multi-Device Sync (\`${branch}\`)\n\n本分支用于多设备自动同步收藏夹与 Token 消耗账本，与代码主干 \`main\` 完全独立。\n每台设备仅写入 \`devices/<deviceId>/\` 下自己的文件，拉取时按记录 ID / 修改时间无冲突合并。\n`,
      'utf8',
    );
    return { remoteExisted: false, gitOpts };
  }

  const {
    exportLocalExtensionsSnapshot,
    mergeRemoteExtensionsFromDevices,
    noteCustomSkillSaved,
    noteCustomSkillDeleted,
  } = createGiteeSyncExtensions({
    DATA_DIR,
    getRuntimeState: () => runtimeState,
    sanitizeTombstoneMap,
    saveRuntimeState,
    invalidateSkillsCache,
    scheduleDebouncedSync,
  });

  function readAllRemoteDevices(syncDir) {
    const devicesRoot = path.join(syncDir, 'devices');
    const devices = [];
    if (!fs.existsSync(devicesRoot)) return devices;
    for (const ent of fs.readdirSync(devicesRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const devDir = path.join(devicesRoot, ent.name);
      let meta = null;
      try {
        const metaPath = path.join(devDir, 'meta.json');
        if (fs.existsSync(metaPath)) meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch { /* ignore */ }
      const rawTp = meta?.translatePeer && typeof meta.translatePeer === 'object' ? meta.translatePeer : null;
      const cleanUrls = rawTp && Array.isArray(rawTp.urls)
        ? rawTp.urls.map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u)).slice(0, 10)
        : [];
      const translatePeer = rawTp && rawTp.hunyuanInstalled && cleanUrls.length
        ? {
            hunyuanInstalled: true,
            urls: cleanUrls,
            ...(rawTp.shareKey ? { shareKey: String(rawTp.shareKey).trim().slice(0, 128) } : {}),
          }
        : null;
      const cleanPeerUrls = Array.isArray(meta?.peerUrls)
        ? meta.peerUrls.map((u) => normalizePeerGatewayUrl(u)).filter(Boolean).slice(0, 10)
        : [];
      const mergedPeerUrls = cleanPeerUrls.length ? cleanPeerUrls : cleanUrls;
      devices.push({
        deviceId: String(meta?.deviceId || ent.name),
        deviceName: String(meta?.deviceName || meta?.hostname || ent.name),
        hostname: String(meta?.hostname || ''),
        platform: String(meta?.platform || ''),
        updatedAt: Number(meta?.updatedAt || 0) || 0,
        ideasCount: Number(meta?.ideasCount || 0) || 0,
        tokenRecordsCount: Number(meta?.tokenRecordsCount || 0) || 0,
        ...(mergedPeerUrls.length ? { peerUrls: mergedPeerUrls } : {}),
        ...(translatePeer ? { translatePeer } : {}),
        dir: devDir,
      });
    }
    return devices.sort((a, b) => b.updatedAt - a.updatedAt || a.deviceId.localeCompare(b.deviceId));
  }

  function getProfileSyncKey(target) {
    const t = target || resolveRemoteTarget();
    const secret = String(t?.token || settings?.lanKvm?.secretKey || '').trim();
    return deriveSyncProfileKey(secret, t?.repoSlug || '');
  }

  function pullAndMergeFromSyncDir(identity, target = null) {
    const ideasSvc = getIdeas();
    const syncKey = getProfileSyncKey(target);
    const tokenLedger = getTokenLedger();
    const profileSync = getProfileSync();
    const devices = readAllRemoteDevices(SYNC_DIR);
    const mediaDir = path.join(SYNC_DIR, 'media', 'ideas');
    const mediaResolver = (fileName) => {
      if (!VALID_MEDIA_FILE_RE.test(String(fileName || ''))) return null;
      const p = path.join(mediaDir, fileName);
      return fs.existsSync(p) ? p : null;
    };

    const summary = {
      addedIdeas: 0,
      updatedIdeas: 0,
      removedIdeas: 0,
      copiedMedia: 0,
      missingIdeaMedia: 0,
      addedTokenRecords: 0,
      updatedProfileSections: [],
      clientPrefsMutated: false,
      serverSettingsMutated: false,
      syncedCustomSkills: 0,
      removedCustomSkills: 0,
      syncedExternalPlugins: 0,
      removedExternalPlugins: 0,
      remoteDevices: devices.length,
    };

    const updatedProfileSet = new Set();

    for (const dev of devices) {
      if (ideasSvc && typeof ideasSvc.mergeExternalSnapshot === 'function') {
        const ideasPath = path.join(dev.dir, 'ideas.json');
        if (fs.existsSync(ideasPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(ideasPath, 'utf8'));
            const r = ideasSvc.mergeExternalSnapshot({
              items: Array.isArray(parsed?.items) ? parsed.items : [],
              tombstones: parsed?.tombstones && typeof parsed.tombstones === 'object' ? parsed.tombstones : {},
              mediaResolver,
            });
            summary.addedIdeas += r.added || 0;
            summary.updatedIdeas += r.updated || 0;
            summary.removedIdeas += r.removed || 0;
            summary.copiedMedia += r.copiedMedia || 0;
            summary.missingIdeaMedia += r.missingMedia || 0;
          } catch (e) {
            log('[gitee-sync:merge-ideas]', dev.deviceId, e?.message || e);
          }
        }
      }

      if (settings?.giteeSync?.syncTokenUsage !== false && tokenLedger && typeof tokenLedger.mergeExternalTokenRecords === 'function') {
        const usageDir = path.join(dev.dir, 'token-usage');
        if (fs.existsSync(usageDir)) {
          const allRecords = [];
          try {
            const files = fs.readdirSync(usageDir).filter((f) => f.endsWith('.json')).sort();
            for (const f of files) {
              try {
                const parsed = JSON.parse(fs.readFileSync(path.join(usageDir, f), 'utf8'));
                const list = Array.isArray(parsed?.records) ? parsed.records : (Array.isArray(parsed) ? parsed : []);
                for (const rec of list) allRecords.push(rec);
              } catch (e) {
                log('[gitee-sync:read-ledger]', dev.deviceId, f, e?.message || e);
              }
            }
          } catch { /* ignore */ }
          if (allRecords.length) {
            const r = tokenLedger.mergeExternalTokenRecords(allRecords, { localDeviceId: identity.deviceId });
            summary.addedTokenRecords += r.added || 0;
          }
        }
      }

      if (profileSync && typeof profileSync.mergeExternalProfile === 'function') {
        const profilePath = path.join(dev.dir, 'profile.json');
        if (fs.existsSync(profilePath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
            const r = profileSync.mergeExternalProfile(unsealProfileSecretsFromSync(parsed, syncKey));
            if (r?.changed) {
              for (const sec of r.updatedSections || []) updatedProfileSet.add(sec);
              if (r.clientChanged) summary.clientPrefsMutated = true;
              if (r.serverChanged) summary.serverSettingsMutated = true;
            }
          } catch (e) {
            log('[gitee-sync:merge-profile]', dev.deviceId, e?.message || e);
          }
        }
      }
    }

    const extRes = mergeRemoteExtensionsFromDevices(devices);
    summary.syncedCustomSkills = extRes.syncedCustomSkills;
    summary.removedCustomSkills = extRes.removedCustomSkills;
    summary.syncedExternalPlugins = extRes.syncedExternalPlugins;
    summary.removedExternalPlugins = extRes.removedExternalPlugins;
    summary.updatedProfileSections = [...updatedProfileSet];
    return { summary, devices };
  }

  function exportLocalToSyncDir(identity, target = null) {
    const ideasSvc = getIdeas();
    const syncKey = getProfileSyncKey(target);
    const tokenLedger = getTokenLedger();
    const profileSync = getProfileSync();
    const myDir = path.join(SYNC_DIR, 'devices', identity.deviceId);
    fs.mkdirSync(myDir, { recursive: true });

    let dataChanged = false;
    let ideasCount = 0;
    let tokenRecordsCount = 0;
    let exportedMedia = 0;
    let skippedLargeMedia = 0;

    if (ideasSvc && typeof ideasSvc.exportSyncSnapshot === 'function') {
      const snap = ideasSvc.exportSyncSnapshot();
      ideasCount = snap.items.length;
      const deterministicSnap = {
        version: snap.version || 1,
        deviceId: identity.deviceId,
        items: [...snap.items].sort((a, b) => String(a.id).localeCompare(String(b.id))),
        tombstones: Object.fromEntries(Object.entries(snap.tombstones || {}).sort(([a], [b]) => a.localeCompare(b))),
      };
      if (writeJsonIfChanged(path.join(myDir, 'ideas.json'), deterministicSnap)) {
        dataChanged = true;
      }
      const mediaDestDir = path.join(SYNC_DIR, 'media', 'ideas');
      for (const item of snap.items) {
        const allAttachments = [
          ...(Array.isArray(item.images) ? item.images : []),
          ...(Array.isArray(item.files) ? item.files : []),
        ];
        for (const img of allAttachments) {
          const fileName = String(img?.file || '').trim();
          if (!VALID_MEDIA_FILE_RE.test(fileName)) continue;
          const dest = path.join(mediaDestDir, fileName);
          if (fs.existsSync(dest)) continue;
          const info = ideasSvc.resolveMediaFile?.(fileName);
          if (!info || !fs.existsSync(info.absPath)) continue;
          if (info.size > MAX_SYNC_IDEA_MEDIA_BYTES) {
            skippedLargeMedia += 1;
            continue;
          }
          try {
            fs.mkdirSync(mediaDestDir, { recursive: true });
            fs.copyFileSync(info.absPath, dest);
            exportedMedia += 1;
            dataChanged = true;
          } catch (e) {
            log('[gitee-sync:export-media]', fileName, e?.message || e);
          }
        }
      }
    }

    if (settings?.giteeSync?.syncTokenUsage !== false && tokenLedger && typeof tokenLedger.exportTokenUsageForSync === 'function') {
      const ownRecords = tokenLedger.exportTokenUsageForSync(identity.deviceId);
      tokenRecordsCount = ownRecords.length;
      const byMonth = new Map();
      for (const rec of ownRecords) {
        const mk = monthKeyFromTs(rec.ts);
        if (!byMonth.has(mk)) byMonth.set(mk, []);
        byMonth.get(mk).push(rec);
      }
      const usageDir = path.join(myDir, 'token-usage');
      fs.mkdirSync(usageDir, { recursive: true });
      for (const [mk, list] of byMonth.entries()) {
        list.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
        const payload = { version: 1, deviceId: identity.deviceId, month: mk, records: list };
        if (writeJsonIfChanged(path.join(usageDir, `${mk}.json`), payload)) {
          dataChanged = true;
        }
      }
    }

    if (profileSync && typeof profileSync.exportSyncProfile === 'function') {
      const prof = profileSync.exportSyncProfile();
      const sections = { ...(prof.sections || {}) };
      for (const key of ['agentPrefs', 'optionalModules']) {
        const sec = sections[key];
        if (sec && typeof sec === 'object' && sec.data && typeof sec.data === 'object') {
          const cleanData = { ...sec.data };
          delete cleanData.hiddenSkills;
          if (key === 'agentPrefs') {
            delete cleanData.disabledSkills;
            delete cleanData.mutedSkills;
          }
          sections[key] = { ...sec, data: cleanData };
        }
      }
      const profileFilePath = path.join(myDir, 'profile.json');
      let prevProfile = null;
      try {
        if (fs.existsSync(profileFilePath)) prevProfile = JSON.parse(fs.readFileSync(profileFilePath, 'utf8'));
      } catch { /* ignore */ }
      const deterministicProfile = sealProfileSecretsForSync({
        version: prof.version || 1,
        deviceId: identity.deviceId,
        sections,
      }, syncKey, prevProfile);
      if (writeJsonIfChanged(profileFilePath, deterministicProfile)) {
        dataChanged = true;
      }
    }

    const extSnap = exportLocalExtensionsSnapshot();
    const hasExtPayload = extSnap.skills.length > 0
      || extSnap.plugins.length > 0
      || Object.keys(extSnap.skillTombstones).length > 0
      || Object.keys(extSnap.pluginTombstones).length > 0
      || fs.existsSync(path.join(myDir, 'extensions.json'));
    if (hasExtPayload) {
      const deterministicExt = {
        version: extSnap.version,
        deviceId: identity.deviceId,
        skills: extSnap.skills,
        plugins: extSnap.plugins,
        skillTombstones: extSnap.skillTombstones,
        pluginTombstones: extSnap.pluginTombstones,
      };
      if (writeJsonIfChanged(path.join(myDir, 'extensions.json'), deterministicExt)) {
        dataChanged = true;
      }
    }

    const trSvc = typeof getTranslateService === 'function' ? getTranslateService() : null;
    const localPeerUrls = getLocalPeerUrls();
    const shareLocalHunyuan = Boolean(trSvc?.translationInstalled?.('hunyuan'));
    // 安全底线：禁止将本机 translateShareKey / 同步密钥写入远端 Git 分支，仅同步端点发现元数据。
    const translatePeerPayload = shareLocalHunyuan
      ? {
          hunyuanInstalled: true,
          urls: trSvc.getShareableEndpoints?.() || localPeerUrls,
        }
      : null;

    const metaPath = path.join(myDir, 'meta.json');
    let prevMetaSig = '';
    try {
      if (fs.existsSync(metaPath)) {
        const prevMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        prevMetaSig = JSON.stringify({
          translatePeer: prevMeta?.translatePeer || null,
          peerUrls: Array.isArray(prevMeta?.peerUrls) ? prevMeta.peerUrls : [],
        });
      }
    } catch { /* ignore */ }
    const nextMetaSig = JSON.stringify({
      translatePeer: translatePeerPayload,
      peerUrls: localPeerUrls,
    });
    if (prevMetaSig !== nextMetaSig) dataChanged = true;

    if (dataChanged || !fs.existsSync(metaPath)) {
      writeJsonIfChanged(metaPath, {
        deviceId: identity.deviceId,
        deviceName: identity.deviceName || os.hostname(),
        hostname: os.hostname(),
        platform: process.platform,
        updatedAt: Date.now(),
        ideasCount,
        tokenRecordsCount,
        ...(localPeerUrls.length ? { peerUrls: localPeerUrls } : {}),
        ...(translatePeerPayload ? { translatePeer: translatePeerPayload } : {}),
      });
    }

    return { dataChanged, ideasCount, tokenRecordsCount, exportedMedia, skippedLargeMedia };
  }

  async function assertPrivateGiteeRepo(target) {
    if (remoteUrlOverride) return;
    const slug = String(target?.repoSlug || '').trim();
    if (!slug || !slug.includes('/')) {
      throw new Error('无法解析 Gitee 仓库路径，出于隐私保护已中止同步');
    }
    const baseUrl = normalizeGiteeBaseUrl(target.baseUrl);
    const cacheKey = `${baseUrl}|${slug}`;
    if (repoPrivateCache.key === cacheKey && (Date.now() - repoPrivateCache.verifiedAt) < REPO_PRIVATE_CACHE_TTL_MS) {
      return;
    }
    const [owner, repo] = slug.split('/');
    const apiUrl = new URL(`${baseUrl}/api/v5/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    const headers = { Accept: 'application/json' };
    if (target.token) headers.Authorization = `Bearer ${target.token}`;
    const res = await fetch(apiUrl.toString(), {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`无法校验远端 Gitee 仓库是否为私有（HTTP ${res.status}），为防隐私外泄已中止同步`);
    }
    const meta = await res.json().catch(() => null);
    if (!meta || meta.private !== true) {
      throw new Error(`远端仓库 ${slug} 为公开仓库，禁止推送个人收藏夹与 Token 账本；请先将仓库改为私有后重试`);
    }
    repoPrivateCache = { key: cacheKey, verifiedAt: Date.now() };
  }

  async function runSyncCore({ reason = 'auto' } = {}) {
    const target = resolveRemoteTarget();
    if (!target.remoteUrl) {
      throw new Error('未检测到当前仓库的 Gitee 远端地址');
    }
    await assertPrivateGiteeRepo(target);
    const { gitOpts } = await ensureLocalSyncRepo(target);
    const { summary } = pullAndMergeFromSyncDir(target.identity, target);
    const exp = exportLocalToSyncDir(target.identity, target);

    const statusR = await runGit(['status', '--porcelain'], gitOpts);
    const hasGitChanges = Boolean(statusR.ok && statusR.stdout);
    let pushed = false;

    if (hasGitChanges) {
      const addR = await runGit(['add', '-A'], gitOpts);
      if (!addR.ok) {
        throw new Error(`暂存 Gitee 同步变更失败: ${addR.stderr || addR.stdout}`);
      }
      const msg = `sync(${target.identity.deviceName || target.identity.deviceId}): ideas=${exp.ideasCount}, tokens=${exp.tokenRecordsCount} [${reason}]`;
      const commitR = await runGit(['commit', '-m', msg], gitOpts);
      if (!commitR.ok) {
        const nothingToCommit = /nothing to commit|working tree clean/i.test(`${commitR.stderr} ${commitR.stdout}`);
        if (!nothingToCommit) {
          throw new Error(`提交 Gitee 同步快照失败: ${commitR.stderr || commitR.stdout}`);
        }
      } else {
        let pushR = await runGit(['push', 'origin', `HEAD:refs/heads/${target.identity.branch}`], gitOpts);
        if (!pushR.ok && /non-fast-forward|rejected|fetch first/i.test(`${pushR.stderr} ${pushR.stdout}`)) {
          const reFetch = await runGit(['fetch', '--no-tags', '--depth', '20', 'origin', target.identity.branch], gitOpts);
          if (reFetch.ok) {
            const rebaseR = await runGit(['rebase', 'FETCH_HEAD'], gitOpts);
            if (!rebaseR.ok) {
              await runGit(['rebase', '--abort'], gitOpts);
            } else {
              pullAndMergeFromSyncDir(target.identity, target);
              pushR = await runGit(['push', 'origin', `HEAD:refs/heads/${target.identity.branch}`], gitOpts);
            }
          }
        }
        if (!pushR.ok) {
          throw new Error(`推送到 Gitee ${target.identity.branch} 分支失败: ${pushR.stderr || pushR.stdout}`);
        }
        pushed = true;
      }
    }

    tokenDirty = false;
    const headR = await runGit(['rev-parse', 'HEAD'], gitOpts);
    if (headR.ok && /^[a-f0-9]{40}$/i.test(headR.stdout)) {
      lastKnownRemoteHeadSha = headR.stdout.toLowerCase();
      lastBranchEtag = '';
    }
    const devices = readAllRemoteDevices(SYNC_DIR).map(({ dir, ...rest }) => ({
      ...rest,
      isCurrent: rest.deviceId === target.identity.deviceId,
    }));
    const now = Date.now();
    const resultSummary = {
      ...summary,
      exportedIdeas: exp.ideasCount,
      exportedTokenRecords: exp.tokenRecordsCount,
      exportedMedia: exp.exportedMedia,
      skippedLargeMedia: exp.skippedLargeMedia,
      pushed,
      repo: target.repoSlug,
      branch: target.identity.branch,
      deviceId: target.identity.deviceId,
      deviceName: target.identity.deviceName,
      reason,
    };

    runtimeState = {
      ...runtimeState,
      deviceId: target.identity.deviceId,
      lastSyncAt: now,
      lastPushAt: pushed ? now : runtimeState.lastPushAt,
      lastStatus: 'ok',
      lastError: '',
      lastSummary: resultSummary,
      devices,
    };
    saveRuntimeState();

    const ideasMutated = Boolean(summary.addedIdeas || summary.updatedIdeas || summary.removedIdeas);
    const tokensMutated = Boolean(summary.addedTokenRecords);
    const profileMutated = Boolean(summary.clientPrefsMutated || summary.serverSettingsMutated);
    const pluginsMutated = Boolean(
      summary.syncedCustomSkills
      || summary.removedCustomSkills
      || summary.syncedExternalPlugins
      || summary.removedExternalPlugins
      || summary.updatedProfileSections.includes('optionalModules')
      || summary.updatedProfileSections.includes('mcpServers'),
    );
    const localMutated = Boolean(ideasMutated || tokensMutated || profileMutated || pluginsMutated);
    if (typeof onSyncComplete === 'function') {
      try {
        onSyncComplete({
          ok: true,
          localMutated,
          ideasMutated,
          tokensMutated,
          clientPrefsMutated: Boolean(summary.clientPrefsMutated),
          serverSettingsMutated: Boolean(summary.serverSettingsMutated),
          pluginsMutated,
          summary: resultSummary,
          status: getStatus(),
        });
      } catch { /* ignore */ }
    }
    log('[gitee-sync]', `ok (${reason})`, `pushed=${pushed}`, `ideas=+${summary.addedIdeas}/~${summary.updatedIdeas}/-${summary.removedIdeas}`, `tokens=+${summary.addedTokenRecords}`, `profile=${summary.updatedProfileSections.join(',') || 'none'}`, `devices=${devices.length}`);
    if (exp.skippedLargeMedia > 0 || summary.missingIdeaMedia > 0) {
      log('[gitee-sync:ideas-media]', `超大未同步=${exp.skippedLargeMedia}`, `远端缺失=${summary.missingIdeaMedia}`);
    }
    return { ok: true, localMutated, summary: resultSummary, status: getStatus() };
  }

  function isGiteeModuleActive() {
    return remoteUrlOverride ? true : isModuleEnabled(settings, 'gitee');
  }

  async function syncNow(opts = {}) {
    if (isolatedNoRemote) {
      return { ok: false, skipped: true, error: '隔离模式下已禁用远端 Gitee 云同步', status: getStatus() };
    }
    if (!isGiteeModuleActive()) {
      return { ok: false, skipped: true, error: 'Gitee 扩展已在选配中心关闭', status: getStatus() };
    }
    if (syncInFlight) return syncInFlight;
    syncInFlight = (async () => {
      try {
        return await runSyncCore(opts);
      } catch (e) {
        const errMsg = String(e?.message || e || '同步失败');
        runtimeState = {
          ...runtimeState,
          lastSyncAt: Date.now(),
          lastStatus: 'error',
          lastError: errMsg,
        };
        saveRuntimeState();
        log('[gitee-sync:err]', errMsg);
        return { ok: false, error: errMsg, status: getStatus() };
      } finally {
        syncInFlight = null;
      }
    })();
    return syncInFlight;
  }

  function isAutoSyncReady() {
    if (isolatedNoRemote || !isGiteeModuleActive()) return false;
    const target = resolveRemoteTarget();
    if (!target.remoteUrl) return false;
    if (!remoteUrlOverride && !target.token) return false;
    return true;
  }

  function sanitizeDeviceForPublic(dev) {
    if (!dev || typeof dev !== 'object') return dev;
    const { translatePeer, ...rest } = dev;
    if (!translatePeer) return rest;
    return {
      ...rest,
      translatePeer: {
        hunyuanInstalled: Boolean(translatePeer.hunyuanInstalled),
        urlsCount: Array.isArray(translatePeer.urls) ? translatePeer.urls.length : 0,
      },
    };
  }

  const {
    getLocalPeerUrls,
    verifyPeerSyncRequest,
    pushDeltaToPeers,
    scheduleFastPeerPush,
    receivePeerPush,
    resolvePeerMediaFile,
    getTranslatePeers,
    cancelPendingPeerPush,
  } = createGiteeSyncPeers({
    settings,
    GATEWAY_PORT,
    isolatedNoRemote,
    getRuntimeState: () => runtimeState,
    ensureDeviceIdentity,
    resolveRemoteTarget,
    isGiteeModuleActive,
    getIdeas,
    getProfileSync,
    getTranslateService,
    saveRuntimeState,
    onSyncComplete,
    getStatus,
    log,
  });

  async function fetchRemoteBranchHeadSha(target) {
    const branch = target.identity.branch;
    if (remoteUrlOverride) {
      const r = await runGit(['ls-remote', target.remoteUrl, `refs/heads/${branch}`], {
        cwd: fs.existsSync(SYNC_DIR) ? SYNC_DIR : DATA_DIR,
        timeoutMs: 6000,
      });
      if (!r.ok) return { ok: false, sha: '' };
      const m = r.stdout.match(/^([a-f0-9]{40})\s+/i);
      return { ok: true, sha: m ? m[1].toLowerCase() : '' };
    }
    const slug = String(target.repoSlug || '').trim();
    if (!slug || !slug.includes('/') || !target.token) return { ok: false, sha: '' };
    const [owner, repo] = slug.split('/');
    const baseUrl = normalizeGiteeBaseUrl(target.baseUrl);
    const apiUrl = `${baseUrl}/api/v5/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodeURIComponent(branch)}`;
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${target.token}`,
    };
    if (lastBranchEtag) headers['If-None-Match'] = lastBranchEtag;
    const res = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(5000) });
    if (res.status === 304) return { ok: true, unchanged: true, sha: lastKnownRemoteHeadSha };
    if (res.status === 404) return { ok: true, sha: '' };
    if (!res.ok) return { ok: false, status: res.status, sha: '' };
    const etag = res.headers.get('etag');
    if (etag) lastBranchEtag = etag;
    const data = await res.json().catch(() => null);
    const sha = String(data?.commit?.sha || '').trim().toLowerCase();
    return { ok: true, sha };
  }

  function scheduleNextHeadWatch() {
    if (headWatchStopped || isolatedNoRemote || !isAutoSyncReady()) return;
    if (headWatchTimer) clearTimeout(headWatchTimer);
    const activeClients = Number(getActiveClientCount?.() || 0);
    const delay = activeClients > 0 ? FAST_HEAD_POLL_ACTIVE_MS : FAST_HEAD_POLL_IDLE_MS;
    headWatchTimer = setTimeout(async () => {
      headWatchTimer = null;
      if (headWatchStopped || isolatedNoRemote || !isAutoSyncReady()) return;
      if (syncInFlight || headWatchRunning || Date.now() < headWatchBackoffUntil) {
        scheduleNextHeadWatch();
        return;
      }
      headWatchRunning = true;
      try {
        const target = resolveRemoteTarget();
        const r = await fetchRemoteBranchHeadSha(target);
        if (!r.ok) {
          headWatchBackoffUntil = Date.now() + (r.status === 429 ? 60000 : 20000);
        } else if (!r.unchanged && r.sha && r.sha !== lastKnownRemoteHeadSha) {
          await syncNow({ reason: 'remote-head-changed' }).catch(() => {});
        }
      } catch {
        headWatchBackoffUntil = Date.now() + 20000;
      } finally {
        headWatchRunning = false;
        scheduleNextHeadWatch();
      }
    }, delay);
    if (headWatchTimer.unref) headWatchTimer.unref();
  }

  function getStatus() {
    const target = resolveRemoteTarget();
    return {
      ready: isAutoSyncReady(),
      repo: target.repoSlug,
      branch: target.identity.branch,
      deviceId: target.identity.deviceId,
      deviceName: target.identity.deviceName,
      syncing: Boolean(syncInFlight),
      lastSyncAt: runtimeState.lastSyncAt,
      lastPushAt: runtimeState.lastPushAt,
      lastStatus: runtimeState.lastStatus,
      lastError: runtimeState.lastError,
      lastSummary: runtimeState.lastSummary,
      devices: (runtimeState.devices || []).map(sanitizeDeviceForPublic),
    };
  }

  function scheduleDebouncedSync(reason = 'change') {
    if (isolatedNoRemote || !isAutoSyncReady()) return;
    if (reason === 'ideas-change' || reason === 'client-prefs' || reason === 'server-settings' || reason === 'profile-change') {
      scheduleFastPeerPush(reason);
    }
    if (changeDebounceTimer) clearTimeout(changeDebounceTimer);
    changeDebounceTimer = setTimeout(() => {
      changeDebounceTimer = null;
      syncNow({ reason }).catch(() => {});
    }, CHANGE_DEBOUNCE_MS);
    if (changeDebounceTimer.unref) changeDebounceTimer.unref();
  }

  function rescheduleTimers() {
    if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null; }
    if (headWatchTimer) { clearTimeout(headWatchTimer); headWatchTimer = null; }
    headWatchStopped = true;
    if (isolatedNoRemote || !isAutoSyncReady()) return;
    periodicTimer = setInterval(() => {
      if (isolatedNoRemote || !isAutoSyncReady()) return;
      syncNow({ reason: tokenDirty ? 'periodic-dirty' : 'periodic' }).catch(() => {});
    }, DEFAULT_SYNC_INTERVAL_MS);
    if (periodicTimer.unref) periodicTimer.unref();
    headWatchStopped = false;
    scheduleNextHeadWatch();
  }

  function startAutoSync() {
    stopAutoSync();
    if (isolatedNoRemote || !isGiteeModuleActive()) return;
    const ideasSvc = getIdeas();
    if (ideasSvc && typeof ideasSvc.addChangeListener === 'function') {
      unsubIdeas = ideasSvc.addChangeListener(() => scheduleDebouncedSync('ideas-change'));
    }
    const tokenLedger = getTokenLedger();
    if (tokenLedger && typeof tokenLedger.addTokenChangeListener === 'function') {
      unsubTokens = tokenLedger.addTokenChangeListener(() => { tokenDirty = true; });
    }
    const profileSync = getProfileSync();
    if (profileSync && typeof profileSync.addChangeListener === 'function') {
      unsubProfile = profileSync.addChangeListener((ev) => scheduleDebouncedSync(ev?.reason || 'profile-change'));
    }
    rescheduleTimers();
    if (isAutoSyncReady()) {
      bootTimer = setTimeout(() => {
        bootTimer = null;
        if (isAutoSyncReady()) syncNow({ reason: 'boot' }).catch(() => {});
      }, 6000);
      if (bootTimer.unref) bootTimer.unref();
    }
  }

  function stopAutoSync() {
    headWatchStopped = true;
    if (changeDebounceTimer) { clearTimeout(changeDebounceTimer); changeDebounceTimer = null; }
    cancelPendingPeerPush();
    if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null; }
    if (headWatchTimer) { clearTimeout(headWatchTimer); headWatchTimer = null; }
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
    if (typeof unsubIdeas === 'function') { unsubIdeas(); unsubIdeas = null; }
    if (typeof unsubTokens === 'function') { unsubTokens(); unsubTokens = null; }
    if (typeof unsubProfile === 'function') { unsubProfile(); unsubProfile = null; }
  }

  return {
    SYNC_DIR,
    STATE_FILE,
    getStatus,
    getTranslatePeers,
    verifyPeerSyncRequest,
    receivePeerPush,
    resolvePeerMediaFile,
    pushDeltaToPeers,
    scheduleDebouncedSync,
    noteCustomSkillSaved,
    noteCustomSkillDeleted,
    exportExtensionsSnapshot: exportLocalExtensionsSnapshot,
    mergeExtensionsFromDevices: mergeRemoteExtensionsFromDevices,
    syncNow,
    startAutoSync,
    stopAutoSync,
    rescheduleTimers,
  };
}
