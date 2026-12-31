import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createChangeNotifier, pathBaseAny } from './util.mjs';

/**
 * 跨设备配置与操作习惯分块合并存储服务：
 * - 7 个独立带时间戳分块（shortcuts / promptMenu / uiPrefs / agentPrefs / optionalModules / providers / mcpServers）
 * - 每块独立按 updatedAt 合并，A 设备改快捷键 / B 设备改模型 / C 设备切选配中心扩展互不覆盖
 * - 新设备未改动的默认空值 updatedAt=0，避免覆盖老设备的真实配置
 * - 严格排除：绝不同步 Gitee 令牌、Google OAuth、访问口令、无界键鼠共享密钥、本机路径与代理端口
 * - 敏感凭据加密同步：自定义供应商 API Key / 请求头、Open Design 密钥与 MCP 环境变量/请求头在写入云端或节点同步前均使用 AES-256-GCM 密文密封（sync-enc:v1），绝不以明文进入远端仓库
 */

export const SYNC_ENC_PREFIX = 'sync-enc:v1:';

export function deriveSyncProfileKey(syncSecret, scope = '') {
  const sec = String(syncSecret || '').trim();
  if (!sec) return null;
  const salt = `kimos-sync-profile-v1:${String(scope || '').trim().toLowerCase()}`;
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(sec, 'utf8'), Buffer.from(salt, 'utf8'), Buffer.from('aes-256-gcm', 'utf8'), 32),
  );
}

function sealSyncField(plain, key, aad, prevCipher = '') {
  const str = String(plain ?? '');
  if (!str) return '';
  if (str.startsWith(SYNC_ENC_PREFIX)) return str;
  if (!key) return '';
  if (typeof prevCipher === 'string' && prevCipher.startsWith(SYNC_ENC_PREFIX)) {
    const prev = unsealSyncField(prevCipher, key, aad);
    if (prev.ok && prev.value === str) return prevCipher;
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const enc = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SYNC_ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function unsealSyncField(raw, key, aad) {
  if (typeof raw !== 'string' || !raw) return { ok: true, value: '' };
  if (!raw.startsWith(SYNC_ENC_PREFIX)) return { ok: true, value: raw };
  if (!key) return { ok: false, value: '' };
  const parts = raw.slice(SYNC_ENC_PREFIX.length).split(':');
  if (parts.length !== 3) return { ok: false, value: '' };
  try {
    const iv = Buffer.from(parts[0], 'base64');
    const tag = Buffer.from(parts[1], 'base64');
    const ct = Buffer.from(parts[2], 'base64');
    if (iv.length !== 12 || tag.length !== 16) return { ok: false, value: '' };
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'));
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    return { ok: true, value: out };
  } catch {
    return { ok: false, value: '' };
  }
}

export function sealProfileSecretsForSync(profile, syncKey, prevProfile = null) {
  if (!profile || typeof profile !== 'object') return profile;
  const sections = profile.sections && typeof profile.sections === 'object' ? { ...profile.sections } : null;
  if (!sections) return profile;

  const prevSecs = prevProfile?.sections && typeof prevProfile.sections === 'object' ? prevProfile.sections : {};

  if (sections.providers?.data && typeof sections.providers.data === 'object') {
    const pv = sections.providers.data;
    const prevPv = prevSecs.providers?.data && typeof prevSecs.providers.data === 'object' ? prevSecs.providers.data : {};
    const prevProvMap = new Map(
      (Array.isArray(prevPv.customProviders) ? prevPv.customProviders : [])
        .filter((x) => x && typeof x === 'object' && x.id)
        .map((x) => [String(x.id), x]),
    );
    const nextPv = { ...pv };
    if (Array.isArray(pv.customProviders)) {
      nextPv.customProviders = pv.customProviders.map((p) => {
        if (!p || typeof p !== 'object') return p;
        const pid = String(p.id || '');
        const prevP = prevProvMap.get(pid);
        const nextP = { ...p };
        if (nextP.apiKey !== undefined) {
          nextP.apiKey = sealSyncField(nextP.apiKey, syncKey, `provider:${pid}:apiKey`, prevP?.apiKey || '');
        }
        if (nextP.headers && typeof nextP.headers === 'object' && !Array.isArray(nextP.headers)) {
          const nextHeaders = {};
          for (const [hk, hv] of Object.entries(nextP.headers)) {
            if (!hk || hv === undefined || hv === null) continue;
            nextHeaders[hk] = sealSyncField(hv, syncKey, `provider:${pid}:header:${hk.toLowerCase()}`, prevP?.headers?.[hk] || '');
          }
          nextP.headers = nextHeaders;
        }
        return nextP;
      });
    }
    if (pv.openDesignAuth && typeof pv.openDesignAuth === 'object') {
      const prevOd = prevPv.openDesignAuth && typeof prevPv.openDesignAuth === 'object' ? prevPv.openDesignAuth : {};
      nextPv.openDesignAuth = {
        ...pv.openDesignAuth,
        controlKey: sealSyncField(pv.openDesignAuth.controlKey, syncKey, 'opendesign:controlKey', prevOd.controlKey || ''),
        runtimeKey: sealSyncField(pv.openDesignAuth.runtimeKey, syncKey, 'opendesign:runtimeKey', prevOd.runtimeKey || ''),
      };
    }
    sections.providers = { ...sections.providers, data: nextPv };
  }

  if (Array.isArray(sections.mcpServers?.data)) {
    const prevMcpMap = new Map(
      (Array.isArray(prevSecs.mcpServers?.data) ? prevSecs.mcpServers.data : [])
        .filter((x) => x && typeof x === 'object' && (x.id || x.name))
        .map((x) => [String(x.id || x.name), x]),
    );
    const nextMcp = sections.mcpServers.data.map((m) => {
      if (!m || typeof m !== 'object') return m;
      const mKey = String(m.id || m.name || '');
      const prevM = prevMcpMap.get(mKey);
      const nextM = { ...m };
      if (Array.isArray(m.env)) {
        const prevEnvMap = new Map(
          (Array.isArray(prevM?.env) ? prevM.env : [])
            .filter((e) => e && typeof e === 'object' && e.name)
            .map((e) => [String(e.name), String(e.value || '')]),
        );
        nextM.env = m.env.map((e) => (e && typeof e === 'object' && e.value
          ? { ...e, value: sealSyncField(e.value, syncKey, `mcp:${mKey}:env:${String(e.name || '')}`, prevEnvMap.get(String(e.name || '')) || '') }
          : e));
      } else if (m.env && typeof m.env === 'object') {
        const nextEnv = {};
        for (const [ek, ev] of Object.entries(m.env)) {
          if (!ek || ev === undefined || ev === null) continue;
          nextEnv[ek] = sealSyncField(ev, syncKey, `mcp:${mKey}:env:${ek}`, prevM?.env?.[ek] || '');
        }
        nextM.env = nextEnv;
      }
      if (Array.isArray(m.headers)) {
        const prevHdrMap = new Map(
          (Array.isArray(prevM?.headers) ? prevM.headers : [])
            .filter((h) => h && typeof h === 'object' && h.name)
            .map((h) => [String(h.name).toLowerCase(), String(h.value || '')]),
        );
        nextM.headers = m.headers.map((h) => (h && typeof h === 'object' && h.value
          ? { ...h, value: sealSyncField(h.value, syncKey, `mcp:${mKey}:header:${String(h.name || '').toLowerCase()}`, prevHdrMap.get(String(h.name || '').toLowerCase()) || '') }
          : h));
      } else if (m.headers && typeof m.headers === 'object') {
        const nextHdr = {};
        for (const [hk, hv] of Object.entries(m.headers)) {
          if (!hk || hv === undefined || hv === null) continue;
          nextHdr[hk] = sealSyncField(hv, syncKey, `mcp:${mKey}:header:${hk.toLowerCase()}`, prevM?.headers?.[hk] || '');
        }
        nextM.headers = nextHdr;
      }
      return nextM;
    });
    sections.mcpServers = { ...sections.mcpServers, data: nextMcp };
  }

  return { ...profile, sections };
}

export function unsealProfileSecretsFromSync(profile, syncKey) {
  if (!profile || typeof profile !== 'object') return profile;
  const sections = profile.sections && typeof profile.sections === 'object' ? { ...profile.sections } : null;
  if (!sections) return profile;

  if (sections.providers?.data && typeof sections.providers.data === 'object') {
    const pv = sections.providers.data;
    const nextPv = { ...pv };
    if (Array.isArray(pv.customProviders)) {
      nextPv.customProviders = pv.customProviders.map((p) => {
        if (!p || typeof p !== 'object') return p;
        const pid = String(p.id || '');
        const nextP = { ...p };
        if (nextP.apiKey !== undefined) {
          const r = unsealSyncField(nextP.apiKey, syncKey, `provider:${pid}:apiKey`);
          nextP.apiKey = r.ok ? r.value : undefined;
        }
        if (nextP.headers && typeof nextP.headers === 'object' && !Array.isArray(nextP.headers)) {
          const nextHeaders = {};
          for (const [hk, hv] of Object.entries(nextP.headers)) {
            if (!hk || hv === undefined || hv === null) continue;
            const r = unsealSyncField(String(hv), syncKey, `provider:${pid}:header:${hk.toLowerCase()}`);
            if (r.ok) nextHeaders[hk] = r.value;
            else nextHeaders[hk] = undefined;
          }
          nextP.headers = nextHeaders;
        }
        return nextP;
      });
    }
    if (pv.openDesignAuth && typeof pv.openDesignAuth === 'object') {
      const ck = unsealSyncField(pv.openDesignAuth.controlKey, syncKey, 'opendesign:controlKey');
      const rk = unsealSyncField(pv.openDesignAuth.runtimeKey, syncKey, 'opendesign:runtimeKey');
      nextPv.openDesignAuth = {
        ...pv.openDesignAuth,
        controlKey: ck.ok ? ck.value : undefined,
        runtimeKey: rk.ok ? rk.value : undefined,
      };
    }
    sections.providers = { ...sections.providers, data: nextPv };
  }

  if (Array.isArray(sections.mcpServers?.data)) {
    const nextMcp = sections.mcpServers.data.map((m) => {
      if (!m || typeof m !== 'object') return m;
      const mKey = String(m.id || m.name || '');
      const nextM = { ...m };
      if (Array.isArray(m.env)) {
        nextM.env = m.env.map((e) => {
          if (!e || typeof e !== 'object' || !e.value) return e;
          const r = unsealSyncField(e.value, syncKey, `mcp:${mKey}:env:${String(e.name || '')}`);
          return r.ok ? { ...e, value: r.value } : { ...e, value: undefined };
        });
      } else if (m.env && typeof m.env === 'object') {
        const nextEnv = {};
        for (const [ek, ev] of Object.entries(m.env)) {
          if (!ek || ev === undefined || ev === null) continue;
          const r = unsealSyncField(String(ev), syncKey, `mcp:${mKey}:env:${ek}`);
          nextEnv[ek] = r.ok ? r.value : undefined;
        }
        nextM.env = nextEnv;
      }
      if (Array.isArray(m.headers)) {
        nextM.headers = m.headers.map((h) => {
          if (!h || typeof h !== 'object' || !h.value) return h;
          const r = unsealSyncField(h.value, syncKey, `mcp:${mKey}:header:${String(h.name || '').toLowerCase()}`);
          return r.ok ? { ...h, value: r.value } : { ...h, value: undefined };
        });
      } else if (m.headers && typeof m.headers === 'object') {
        const nextHdr = {};
        for (const [hk, hv] of Object.entries(m.headers)) {
          if (!hk || hv === undefined || hv === null) continue;
          const r = unsealSyncField(String(hv), syncKey, `mcp:${mKey}:header:${hk.toLowerCase()}`);
          nextHdr[hk] = r.ok ? r.value : undefined;
        }
        nextM.headers = nextHdr;
      }
      return nextM;
    });
    sections.mcpServers = { ...sections.mcpServers, data: nextMcp };
  }

  return { ...profile, sections };
}

export const SYNCABLE_UI_KEYS = Object.freeze([
  'theme',
  'lang',
  'fontScale',
  'sidebarAutoHide',
  'notifySound',
  'uiSounds',
  'mobileHaptics',
  'sendKey',
  'steerOnSend',
  'pasteImageAutoMention',
  'translateThinking',
  'translateEngine',
  'translateTargetLang',
  'showLeftMascot',
  'showComposerMascot',
  'floatingComposer',
  'composerTransparency',
  'composerBarFields',
  'composerBarOrder',
  'def',
]);

function normTranslateTargetLang(raw) {
  const s = String(raw || 'auto').trim().toLowerCase();
  if (s === 'zh-cn' || s === 'zh' || s.startsWith('zh-')) return 'zh-CN';
  if (s === 'ja' || s.startsWith('ja-')) return 'ja';
  if (s === 'en' || s.startsWith('en-')) return 'en';
  if (s === 'ko' || s.startsWith('ko-')) return 'ko';
  if (s === 'fr' || s.startsWith('fr-')) return 'fr';
  if (s === 'es' || s.startsWith('es-')) return 'es';
  if (s === 'hi' || s.startsWith('hi-')) return 'hi';
  if (s === 'id' || s.startsWith('id-')) return 'id';
  if (s === 'ar' || s.startsWith('ar-')) return 'ar';
  return 'auto';
}

function stableJsonHash(val) {
  try {
    const raw = JSON.stringify(val ?? null);
    return crypto.createHash('sha1').update(raw).digest('hex');
  } catch {
    return '';
  }
}

function normWsKey(p) {
  const s = String(p || '').trim().replace(/[\\/]+$/, '');
  if (!s) return '';
  return (process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(s)) ? s.replace(/\//g, '\\').toLowerCase() : s;
}

function sanitizeUiPrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const k of SYNCABLE_UI_KEYS) {
    if (raw[k] !== undefined) out[k] = raw[k];
  }
  return out;
}

function sanitizeUiFieldTs(rawFieldTs, data, fallbackTs = 0) {
  const out = {};
  const hasRawMap = Boolean(rawFieldTs && typeof rawFieldTs === 'object' && !Array.isArray(rawFieldTs));
  const fb = Number(fallbackTs) > 0 ? Math.floor(Number(fallbackTs)) : 0;
  for (const k of SYNCABLE_UI_KEYS) {
    if (hasRawMap) {
      const v = Number(rawFieldTs[k] || 0);
      if (Number.isFinite(v) && v > 0) out[k] = Math.floor(v);
    } else if (data && data[k] !== undefined && fb > 0) {
      out[k] = fb;
    }
  }
  return out;
}

function maxUiFieldTs(fieldTs, fallback = 0) {
  let m = Number(fallback) > 0 ? Math.floor(Number(fallback)) : 0;
  if (fieldTs && typeof fieldTs === 'object') {
    for (const v of Object.values(fieldTs)) {
      const n = Number(v || 0);
      if (Number.isFinite(n) && n > m) m = Math.floor(n);
    }
  }
  return m;
}

const OBSOLETE_SHORTCUT_IDS = new Set(['toggleKanban', 'toggleVideo']);

function sanitizeShortcuts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const id = String(k || '').trim().slice(0, 64);
    if (!id || OBSOLETE_SHORTCUT_IDS.has(id)) continue;
    out[id] = String(v ?? '').trim().slice(0, 64);
  }
  return out;
}

function sanitizePromptMenu(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
  const out = [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const body = String(it.body || it.title || '').trim().slice(0, 8000);
    const hk = String(it.hk || '').trim().slice(0, 40);
    if (!body) continue;
    out.push({ hk, body });
    if (out.length >= 100) break;
  }
  return out;
}

function isEmptySectionData(sec, data) {
  if (!data || typeof data !== 'object') return true;
  if (sec === 'shortcuts') return Object.keys(data).length === 0;
  if (sec === 'promptMenu') return !Array.isArray(data) || data.length === 0;
  if (sec === 'uiPrefs') return Object.keys(data).length === 0;
  if (sec === 'providers') {
    const provs = Array.isArray(data.customProviders) ? data.customProviders : [];
    const odKey = Boolean(data.openDesignAuth?.controlKey);
    return provs.length === 0 && !odKey;
  }
  if (sec === 'mcpServers') {
    return !Array.isArray(data) || data.length === 0;
  }
  return false;
}

export function createProfileSyncStore({
  DATA_DIR,
  settings,
  DEFAULT_SETTINGS = {},
  saveSettings = () => {},
  normalizeWorkspacePrefs = (v) => v,
  writeFileAtomicSync = null,
  onServerSettingsApplied = null,
  log = () => {},
}) {
  const PREFS_FILE = path.join(DATA_DIR, 'client-prefs.json');
  const notifier = createChangeNotifier('update');
  const notifyChanged = (reason = 'update') => notifier.notify(reason);
  const addChangeListener = (fn) => notifier.add(fn);

  let store = {
    version: 1,
    client: {
      shortcuts: { updatedAt: 0, data: {} },
      promptMenu: { updatedAt: 0, data: [] },
      uiPrefs: { updatedAt: 0, data: {}, fieldTs: {} },
    },
    serverMeta: {
      agentPrefs: { hash: '', updatedAt: 0 },
      optionalModules: { hash: '', updatedAt: 0 },
      providers: { hash: '', updatedAt: 0 },
      mcpServers: { hash: '', updatedAt: 0 },
    },
  };

  function load() {
    try {
      if (fs.existsSync(PREFS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          const c = parsed.client || {};
          const sm = parsed.serverMeta || {};
          store = {
            version: 1,
            client: {
              shortcuts: {
                updatedAt: Number(c.shortcuts?.updatedAt || 0) || 0,
                data: sanitizeShortcuts(c.shortcuts?.data),
              },
              promptMenu: {
                updatedAt: Number(c.promptMenu?.updatedAt || 0) || 0,
                data: sanitizePromptMenu(c.promptMenu?.data),
              },
              uiPrefs: (() => {
                const uiData = sanitizeUiPrefs(c.uiPrefs?.data);
                const uiUpdatedAt = Number(c.uiPrefs?.updatedAt || 0) || 0;
                const uiFieldTs = sanitizeUiFieldTs(c.uiPrefs?.fieldTs, uiData, uiUpdatedAt);
                return {
                  updatedAt: maxUiFieldTs(uiFieldTs, uiUpdatedAt),
                  data: uiData,
                  fieldTs: uiFieldTs,
                };
              })(),
            },
            serverMeta: {
              agentPrefs: {
                hash: String(sm.agentPrefs?.hash || ''),
                updatedAt: Number(sm.agentPrefs?.updatedAt || 0) || 0,
              },
              optionalModules: {
                hash: String(sm.optionalModules?.hash || ''),
                updatedAt: Number(sm.optionalModules?.updatedAt || 0) || 0,
              },
              providers: {
                hash: String(sm.providers?.hash || ''),
                updatedAt: Number(sm.providers?.updatedAt || 0) || 0,
              },
              mcpServers: {
                hash: String(sm.mcpServers?.hash || ''),
                updatedAt: Number(sm.mcpServers?.updatedAt || 0) || 0,
              },
            },
          };
        }
      }
    } catch (e) {
      log('[profile-sync:load]', e?.message || e);
    }
  }

  function persist() {
    try {
      const payload = JSON.stringify(store, null, 2);
      if (typeof writeFileAtomicSync === 'function') {
        writeFileAtomicSync(PREFS_FILE, payload);
      } else {
        fs.mkdirSync(path.dirname(PREFS_FILE), { recursive: true });
        fs.writeFileSync(PREFS_FILE, payload, 'utf8');
      }
    } catch (e) {
      log('[profile-sync:save]', e?.message || e);
    }
  }

  load();

  function resolveWorkspaceDisplayName(cwd) {
    const key = normWsKey(cwd);
    if (!key) return '';
    const names = settings?.workspaceNames && typeof settings.workspaceNames === 'object' ? settings.workspaceNames : {};
    for (const [k, v] of Object.entries(names)) {
      if (v && normWsKey(k) === key) return String(v).trim();
    }
    return pathBaseAny(cwd);
  }

  function extractServerSections() {
    const s = settings || {};
    // Build basename-keyed workspace names for portable cross-machine matching
    const workspaceNamesByBase = {};
    if (s.workspaceNames && typeof s.workspaceNames === 'object') {
      for (const [k, v] of Object.entries(s.workspaceNames)) {
        const base = pathBaseAny(k).toLowerCase();
        const name = String(v || '').trim();
        if (base && name) workspaceNamesByBase[base] = name;
      }
    }
    // Build workspaceName-keyed workspace prefs for portable cross-machine matching
    const workspacePrefsByName = {};
    if (s.workspacePrefs && typeof s.workspacePrefs === 'object') {
      for (const [k, v] of Object.entries(s.workspacePrefs)) {
        const wsName = resolveWorkspaceDisplayName(k).toLowerCase();
        if (wsName && v && typeof v === 'object') workspacePrefsByName[wsName] = v;
      }
    }

    const agentPrefs = {
      harness: String(s.harness || 'agy'),
      defaultModel: s.defaultModel ?? null,
      defaultPermissionMode: String(s.defaultPermissionMode || 'auto'),
      defaultThinking: s.defaultThinking ?? null,
      subagentModel: String(s.subagentModel || ''),
      subagentThinking: String(s.subagentThinking || ''),
      defaultPlanMode: Boolean(s.defaultPlanMode),
      autoSessionTitle: s.autoSessionTitle !== false,
      crossSessionEnabled: s.crossSessionEnabled !== false,
      autoResumeOnRestart: s.autoResumeOnRestart !== false,
      translateThinking: s.translateThinking !== false,
      translateEngine: s.translateEngine === 'argos' ? 'argos' : 'hunyuan',
      translateTargetLang: normTranslateTargetLang(s.translateTargetLang),
      starredModels: Array.isArray(s.starredModels) ? [...s.starredModels].map(String) : [],
      hiddenSkills: Array.isArray(s.hiddenSkills) ? [...s.hiddenSkills].map(String).sort() : [],
      disabledSkills: Array.isArray(s.disabledSkills) ? [...s.disabledSkills].map(String).sort() : [],
      mutedSkills: Array.isArray(s.mutedSkills) ? [...s.mutedSkills].map(String).sort() : [],
      disabledModules: Array.isArray(s.disabledModules) ? [...s.disabledModules].map(String).sort() : [],
      accountProfile: {
        name: String(s.account?.name || '用户'),
        avatar: String(s.account?.avatar || ''),
      },
      workspaceNamesByBase,
      workspacePrefsByName,
    };

    const optionalModules = {
      disabledModules: Array.isArray(s.disabledModules) ? [...new Set(s.disabledModules.map(String))].sort() : [],
      disabledBuiltinHooks: Array.isArray(s.disabledBuiltinHooks) ? [...new Set(s.disabledBuiltinHooks.map(String))].sort() : [],
      lanKvmEnabled: Boolean(s.lanKvm?.enabled),
      hiddenSkills: Array.isArray(s.hiddenSkills) ? [...new Set(s.hiddenSkills.map(String))].sort() : [],
      disabledSkills: Array.isArray(s.disabledSkills) ? [...new Set(s.disabledSkills.map(String))].sort() : [],
      mutedSkills: Array.isArray(s.mutedSkills) ? [...new Set(s.mutedSkills.map(String))].sort() : [],
    };

    const providers = {
      customProviders: Array.isArray(s.customProviders) ? s.customProviders : [],
      openDesignAuth: {
        controlKey: String(s.openDesignAuth?.controlKey || ''),
        runtimeKey: String(s.openDesignAuth?.runtimeKey || ''),
        email: String(s.openDesignAuth?.email || ''),
        updatedAt: Number(s.openDesignAuth?.updatedAt || 0) || 0,
      },
    };

    const mcpServers = Array.isArray(s.mcpServers) ? s.mcpServers : [];

    return { agentPrefs, optionalModules, providers, mcpServers };
  }

  function isDefaultOptionalModules(om) {
    if (!om || typeof om !== 'object') return true;
    if ((om.disabledModules || []).length > 0) return false;
    if ((om.disabledBuiltinHooks || []).length > 0) return false;
    if (Boolean(om.lanKvmEnabled)) return false;
    if ((om.hiddenSkills || []).length > 0) return false;
    if ((om.disabledSkills || []).length > 0) return false;
    if ((om.mutedSkills || []).length > 0) return false;
    return true;
  }

  function isDefaultAgentPrefs(ap) {
    const d = DEFAULT_SETTINGS || {};
    if (!ap || typeof ap !== 'object') return true;
    const hasCustomNames = Object.keys(ap.workspaceNamesByBase || {}).length > 0;
    const hasCustomPrefs = Object.keys(ap.workspacePrefsByName || {}).length > 0;
    const hasStarred = (ap.starredModels || []).length > 0;
    const hasHiddenSkills = (ap.hiddenSkills || []).length > 0;
    const hasDisabledSkills = (ap.disabledSkills || []).length > 0;
    const hasMutedSkills = (ap.mutedSkills || []).length > 0;
    const hasDisabledModules = (ap.disabledModules || []).length > 0;
    const hasCustomAvatar = Boolean(ap.accountProfile?.avatar);
    const hasCustomName = Boolean(ap.accountProfile?.name && ap.accountProfile.name !== '用户');
    if (hasCustomNames || hasCustomPrefs || hasStarred || hasHiddenSkills || hasDisabledSkills || hasMutedSkills || hasDisabledModules || hasCustomAvatar || hasCustomName) {
      return false;
    }
    if (ap.defaultModel && ap.defaultModel !== (d.defaultModel ?? null)) return false;
    if (ap.harness && ap.harness !== String(d.harness || 'agy')) return false;
    if (ap.defaultPermissionMode && ap.defaultPermissionMode !== String(d.defaultPermissionMode || 'auto')) return false;
    if (ap.defaultThinking && ap.defaultThinking !== (d.defaultThinking ?? null)) return false;
    if (ap.subagentModel && ap.subagentModel !== String(d.subagentModel || '')) return false;
    if (ap.subagentThinking && ap.subagentThinking !== String(d.subagentThinking || '')) return false;
    if (Boolean(ap.defaultPlanMode) !== Boolean(d.defaultPlanMode)) return false;
    if ((ap.autoSessionTitle !== false) !== (d.autoSessionTitle !== false)) return false;
    if ((ap.crossSessionEnabled !== false) !== (d.crossSessionEnabled !== false)) return false;
    if ((ap.autoResumeOnRestart !== false) !== (d.autoResumeOnRestart !== false)) return false;
    if ((ap.translateThinking !== false) !== (d.translateThinking !== false)) return false;
    if ((ap.translateEngine === 'argos' ? 'argos' : 'hunyuan') !== (d.translateEngine === 'argos' ? 'argos' : 'hunyuan')) return false;
    if (normTranslateTargetLang(ap.translateTargetLang) !== normTranslateTargetLang(d.translateTargetLang)) return false;
    return true;
  }

  function refreshServerMeta({ stampInitial = false, forceNow = false } = {}) {
    const sections = extractServerSections();
    let metaChanged = false;
    const now = Date.now();
    for (const sec of ['agentPrefs', 'optionalModules', 'providers', 'mcpServers']) {
      const data = sections[sec];
      const h = stableJsonHash(data);
      const cur = store.serverMeta[sec] || { hash: '', updatedAt: 0 };
      const untouchedDefault = sec === 'agentPrefs'
        ? isDefaultAgentPrefs(data)
        : (sec === 'optionalModules'
          ? isDefaultOptionalModules(data)
          : isEmptySectionData(sec, data));
      if (!cur.hash) {
        store.serverMeta[sec] = {
          hash: h,
          updatedAt: (!untouchedDefault && (stampInitial || forceNow)) ? now : 0,
        };
        metaChanged = true;
      } else if (cur.hash !== h) {
        store.serverMeta[sec] = { hash: h, updatedAt: now };
        metaChanged = true;
      } else if (stampInitial && cur.updatedAt === 0 && !untouchedDefault) {
        store.serverMeta[sec] = { hash: h, updatedAt: now };
        metaChanged = true;
      }
    }
    if (metaChanged) persist();
    return sections;
  }

  function noteServerSettingsChanged() {
    refreshServerMeta({ stampInitial: true, forceNow: true });
    notifyChanged('server-settings');
  }

  function getClientPrefs() {
    return {
      shortcuts: { ...store.client.shortcuts },
      promptMenu: { ...store.client.promptMenu },
      uiPrefs: {
        updatedAt: Number(store.client.uiPrefs?.updatedAt || 0) || 0,
        data: { ...(store.client.uiPrefs?.data || {}) },
        fieldTs: { ...(store.client.uiPrefs?.fieldTs || {}) },
      },
    };
  }

  function updateClientPrefs(patch = {}) {
    if (!patch || typeof patch !== 'object') return { changed: false, prefs: getClientPrefs() };
    let changed = false;
    const now = Date.now();
    const applyOne = (key, sanitizer) => {
      if (patch[key] === undefined) return;
      const incoming = patch[key];
      const hasEnvelope = Boolean(incoming && typeof incoming === 'object' && 'data' in incoming && 'updatedAt' in incoming);
      const rawData = hasEnvelope ? incoming.data : incoming;
      const data = sanitizer(rawData);
      const reqTs = (incoming && typeof incoming === 'object' && Number(incoming.updatedAt) > 0)
        ? Math.floor(Number(incoming.updatedAt))
        : now;
      const cur = store.client[key] || { updatedAt: 0, data: key === 'promptMenu' ? [] : {} };
      if (hasEnvelope && cur.updatedAt > 0 && reqTs < cur.updatedAt) {
        return;
      }
      if (stableJsonHash(cur.data) !== stableJsonHash(data)) {
        store.client[key] = { updatedAt: Math.max(reqTs, cur.updatedAt + 1), data };
        changed = true;
      } else if (cur.updatedAt === 0 && !isEmptySectionData(key, data)) {
        store.client[key] = { updatedAt: reqTs, data };
        changed = true;
      }
    };

    const applyUiPrefs = () => {
      if (patch.uiPrefs === undefined) return;
      const incoming = patch.uiPrefs;
      const hasEnvelope = Boolean(incoming && typeof incoming === 'object' && ('data' in incoming || 'fieldTs' in incoming));
      const rawData = hasEnvelope ? incoming.data : incoming;
      const data = sanitizeUiPrefs(rawData);
      const hasExplicitFieldTs = Boolean(
        hasEnvelope && incoming.fieldTs && typeof incoming.fieldTs === 'object' && !Array.isArray(incoming.fieldTs),
      );
      const reqTs = (hasEnvelope && Number(incoming.updatedAt) > 0)
        ? Math.floor(Number(incoming.updatedAt))
        : now;
      const cur = store.client.uiPrefs || { updatedAt: 0, data: {}, fieldTs: {} };
      const nextData = { ...(cur.data || {}) };
      const nextFieldTs = sanitizeUiFieldTs(cur.fieldTs, cur.data, cur.updatedAt);
      let uiChanged = false;

      for (const k of SYNCABLE_UI_KEYS) {
        if (data[k] === undefined) continue;
        let inTs = 0;
        if (hasExplicitFieldTs) {
          const rawT = Number(incoming.fieldTs[k] || 0);
          if (!Number.isFinite(rawT) || rawT <= 0) continue;
          inTs = Math.floor(rawT);
        } else {
          inTs = reqTs;
        }
        const curTs = Number(nextFieldTs[k] || 0) || 0;
        const valChanged = stableJsonHash(nextData[k]) !== stableJsonHash(data[k]);
        if (curTs === 0) {
          nextData[k] = data[k];
          nextFieldTs[k] = inTs;
          uiChanged = true;
        } else if (inTs > curTs) {
          nextFieldTs[k] = inTs;
          if (valChanged) nextData[k] = data[k];
          uiChanged = true;
        } else if (inTs === curTs && !hasExplicitFieldTs && valChanged) {
          nextData[k] = data[k];
          nextFieldTs[k] = curTs + 1;
          uiChanged = true;
        }
      }

      if (uiChanged) {
        store.client.uiPrefs = {
          updatedAt: maxUiFieldTs(nextFieldTs, cur.updatedAt),
          data: nextData,
          fieldTs: nextFieldTs,
        };
        changed = true;
      }
    };

    applyOne('shortcuts', sanitizeShortcuts);
    applyOne('promptMenu', sanitizePromptMenu);
    applyUiPrefs();

    if (changed) {
      persist();
      notifyChanged('client-prefs');
    }
    return { changed, prefs: getClientPrefs() };
  }

  function exportSyncProfile() {
    const serverSections = refreshServerMeta({ stampInitial: true });
    const uiFieldTs = sanitizeUiFieldTs(store.client.uiPrefs?.fieldTs, store.client.uiPrefs?.data, store.client.uiPrefs?.updatedAt);
    return {
      version: 1,
      exportedAt: Date.now(),
      sections: {
        shortcuts: { updatedAt: store.client.shortcuts.updatedAt, data: store.client.shortcuts.data },
        promptMenu: { updatedAt: store.client.promptMenu.updatedAt, data: store.client.promptMenu.data },
        uiPrefs: {
          updatedAt: maxUiFieldTs(uiFieldTs, store.client.uiPrefs.updatedAt),
          data: store.client.uiPrefs.data,
          fieldTs: uiFieldTs,
        },
        agentPrefs: { updatedAt: store.serverMeta.agentPrefs.updatedAt, data: serverSections.agentPrefs },
        optionalModules: { updatedAt: store.serverMeta.optionalModules.updatedAt, data: serverSections.optionalModules },
        providers: { updatedAt: store.serverMeta.providers.updatedAt, data: serverSections.providers },
        mcpServers: { updatedAt: store.serverMeta.mcpServers.updatedAt, data: serverSections.mcpServers },
      },
    };
  }

  function applyRemoteAgentPrefs(ap, { skipModuleFields = false } = {}) {
    if (!ap || typeof ap !== 'object' || !settings) return;
    if (ap.defaultModel !== undefined) settings.defaultModel = ap.defaultModel;
    if (ap.defaultPermissionMode) settings.defaultPermissionMode = String(ap.defaultPermissionMode);
    if (ap.defaultThinking !== undefined) settings.defaultThinking = ap.defaultThinking;
    if (ap.subagentModel !== undefined) settings.subagentModel = String(ap.subagentModel || '');
    if (ap.subagentThinking !== undefined) settings.subagentThinking = String(ap.subagentThinking || '');
    if (ap.defaultPlanMode !== undefined) settings.defaultPlanMode = Boolean(ap.defaultPlanMode);
    if (ap.autoSessionTitle !== undefined) settings.autoSessionTitle = Boolean(ap.autoSessionTitle);
    if (ap.crossSessionEnabled !== undefined) settings.crossSessionEnabled = Boolean(ap.crossSessionEnabled);
    if (ap.autoResumeOnRestart !== undefined) settings.autoResumeOnRestart = Boolean(ap.autoResumeOnRestart);
    if (ap.translateThinking !== undefined) settings.translateThinking = Boolean(ap.translateThinking);
    if (ap.translateEngine) settings.translateEngine = ap.translateEngine === 'argos' ? 'argos' : 'hunyuan';
    if (ap.translateTargetLang !== undefined) settings.translateTargetLang = normTranslateTargetLang(ap.translateTargetLang);
    if (Array.isArray(ap.starredModels)) settings.starredModels = ap.starredModels.map(String);
    if (!skipModuleFields) {
      if (Array.isArray(ap.hiddenSkills)) settings.hiddenSkills = [...new Set(ap.hiddenSkills.map(String))];
      if (Array.isArray(ap.disabledSkills)) settings.disabledSkills = [...new Set(ap.disabledSkills.map(String))];
      if (Array.isArray(ap.mutedSkills)) settings.mutedSkills = [...new Set(ap.mutedSkills.map(String))];
      if (Array.isArray(ap.disabledModules)) settings.disabledModules = [...new Set(ap.disabledModules.map(String))];
    }
    if (ap.accountProfile && typeof ap.accountProfile === 'object') {
      settings.account = {
        ...(DEFAULT_SETTINGS.account || {}),
        ...(settings.account || {}),
        ...(ap.accountProfile.name ? { name: String(ap.accountProfile.name) } : {}),
        ...(ap.accountProfile.avatar !== undefined ? { avatar: String(ap.accountProfile.avatar || '') } : {}),
      };
    }

    // Map basename-keyed workspaceNames onto local registered workspaces
    const localWorkspaces = [];
    if (settings.cwd) localWorkspaces.push(settings.cwd);
    for (const w of Array.isArray(settings.workspaces) ? settings.workspaces : []) localWorkspaces.push(w);
    if (ap.workspaceNamesByBase && typeof ap.workspaceNamesByBase === 'object') {
      const nextNames = { ...(settings.workspaceNames || {}) };
      for (const w of localWorkspaces) {
        const base = pathBaseAny(w).toLowerCase();
        const mappedName = ap.workspaceNamesByBase[base];
        const key = normWsKey(w);
        if (mappedName && key) nextNames[key] = mappedName;
      }
      settings.workspaceNames = nextNames;
    }
    if (ap.workspacePrefsByName && typeof ap.workspacePrefsByName === 'object') {
      const nextPrefs = { ...(settings.workspacePrefs || {}) };
      for (const w of localWorkspaces) {
        const wsName = resolveWorkspaceDisplayName(w).toLowerCase();
        const pref = ap.workspacePrefsByName[wsName];
        const key = normWsKey(w);
        if (pref && key) nextPrefs[key] = pref;
      }
      settings.workspacePrefs = normalizeWorkspacePrefs(nextPrefs);
    }
  }

  function applyRemoteOptionalModules(om) {
    if (!om || typeof om !== 'object' || !settings) return;
    if (Array.isArray(om.disabledModules)) settings.disabledModules = [...new Set(om.disabledModules.map(String))];
    if (Array.isArray(om.disabledBuiltinHooks)) settings.disabledBuiltinHooks = [...new Set(om.disabledBuiltinHooks.map(String))];
    if (Array.isArray(om.hiddenSkills)) settings.hiddenSkills = [...new Set(om.hiddenSkills.map(String))];
    if (Array.isArray(om.disabledSkills)) settings.disabledSkills = [...new Set(om.disabledSkills.map(String))];
    if (Array.isArray(om.mutedSkills)) settings.mutedSkills = [...new Set(om.mutedSkills.map(String))];
    if (typeof om.lanKvmEnabled === 'boolean') {
      settings.lanKvm = {
        ...(settings.lanKvm && typeof settings.lanKvm === 'object' ? settings.lanKvm : {}),
        enabled: om.lanKvmEnabled,
      };
    }
  }

  function applyRemoteProviders(pv) {
    if (!pv || typeof pv !== 'object' || !settings) return;
    if (Array.isArray(pv.customProviders)) {
      const localMap = new Map(
        (Array.isArray(settings.customProviders) ? settings.customProviders : [])
          .filter((p) => p && typeof p === 'object' && p.id)
          .map((p) => [String(p.id), p]),
      );
      settings.customProviders = pv.customProviders
        .filter((p) => p && typeof p === 'object' && p.id && p.baseUrl)
        .map((p) => {
          const localP = localMap.get(String(p.id));
          const next = { ...p };
          if (next.apiKey === undefined || String(next.apiKey || '').startsWith(SYNC_ENC_PREFIX)) {
            next.apiKey = String(localP?.apiKey || '');
          }
          if (next.headers && typeof next.headers === 'object' && !Array.isArray(next.headers)) {
            const mergedHeaders = {};
            for (const [hk, hv] of Object.entries(next.headers)) {
              if (!hk) continue;
              if (hv === undefined || String(hv || '').startsWith(SYNC_ENC_PREFIX)) {
                if (localP?.headers && typeof localP.headers[hk] === 'string' && !localP.headers[hk].startsWith(SYNC_ENC_PREFIX)) {
                  mergedHeaders[hk] = localP.headers[hk];
                }
              } else if (hv !== null) {
                mergedHeaders[hk] = String(hv);
              }
            }
            next.headers = mergedHeaders;
          }
          return next;
        });
    }
    if (pv.openDesignAuth && typeof pv.openDesignAuth === 'object') {
      const rawCk = pv.openDesignAuth.controlKey;
      const rawRk = pv.openDesignAuth.runtimeKey;
      const localOd = settings.openDesignAuth && typeof settings.openDesignAuth === 'object' ? settings.openDesignAuth : {};
      const nextCk = (rawCk === undefined || String(rawCk || '').startsWith(SYNC_ENC_PREFIX))
        ? String(localOd.controlKey || '')
        : String(rawCk || '');
      const nextRk = (rawRk === undefined || String(rawRk || '').startsWith(SYNC_ENC_PREFIX))
        ? String(localOd.runtimeKey || '')
        : String(rawRk || '');
      if (nextCk) {
        settings.openDesignAuth = {
          controlKey: nextCk,
          runtimeKey: nextRk,
          email: String(pv.openDesignAuth.email || localOd.email || ''),
          updatedAt: Number(pv.openDesignAuth.updatedAt || 0) || Date.now(),
        };
      }
    }
  }

  function applyRemoteMcpServers(list) {
    if (!Array.isArray(list) || !settings) return;
    const localMap = new Map(
      (Array.isArray(settings.mcpServers) ? settings.mcpServers : [])
        .filter((m) => m && typeof m === 'object' && (m.id || m.name))
        .map((m) => [String(m.id || m.name), m]),
    );
    settings.mcpServers = list.filter((m) => {
      if (!m || typeof m !== 'object' || !m.name) return false;
      const tr = String(m.transport || m.type || '').trim().toLowerCase();
      if (tr === 'http' || tr === 'sse' || (!m.command && /^https?:\/\//i.test(String(m.url || '').trim()))) {
        return /^https?:\/\//i.test(String(m.url || '').trim());
      }
      return Boolean(m.command);
    }).map((m) => {
      const localM = localMap.get(String(m.id || m.name));
      const next = { ...m };
      if (Array.isArray(m.env)) {
        const localEnv = new Map(
          (Array.isArray(localM?.env) ? localM.env : [])
            .filter((e) => e && typeof e === 'object' && e.name)
            .map((e) => [String(e.name), String(e.value || '')]),
        );
        next.env = m.env.map((e) => {
          if (!e || typeof e !== 'object') return e;
          if (e.value === undefined || String(e.value || '').startsWith(SYNC_ENC_PREFIX)) {
            return { ...e, value: localEnv.get(String(e.name || '')) || '' };
          }
          return e;
        });
      }
      if (Array.isArray(m.headers)) {
        const localHdr = new Map(
          (Array.isArray(localM?.headers) ? localM.headers : [])
            .filter((h) => h && typeof h === 'object' && h.name)
            .map((h) => [String(h.name).toLowerCase(), String(h.value || '')]),
        );
        next.headers = m.headers.map((h) => {
          if (!h || typeof h !== 'object') return h;
          if (h.value === undefined || String(h.value || '').startsWith(SYNC_ENC_PREFIX)) {
            return { ...h, value: localHdr.get(String(h.name || '').toLowerCase()) || '' };
          }
          return h;
        });
      }
      return next;
    });
  }

  function mergeExternalProfile(remoteProfile) {
    if (!remoteProfile || typeof remoteProfile !== 'object') {
      return { changed: false, updatedSections: [] };
    }
    const remoteSecs = remoteProfile.sections && typeof remoteProfile.sections === 'object'
      ? remoteProfile.sections
      : {};
    refreshServerMeta({ stampInitial: false });

    const updatedSections = [];
    let clientChanged = false;
    let serverChanged = false;
    let mcpChanged = false;

    const mergeClientSection = (key, sanitizer) => {
      const rem = remoteSecs[key];
      if (!rem || typeof rem !== 'object') return;
      const remTs = Number(rem.updatedAt || 0) || 0;
      const cur = store.client[key] || { updatedAt: 0, data: key === 'promptMenu' ? [] : {} };
      if (remTs <= 0 || remTs <= cur.updatedAt) return;
      const cleanData = sanitizer(rem.data);
      store.client[key] = { updatedAt: remTs, data: cleanData };
      clientChanged = true;
      updatedSections.push(key);
    };

    mergeClientSection('shortcuts', sanitizeShortcuts);
    mergeClientSection('promptMenu', sanitizePromptMenu);
    (() => {
      const rem = remoteSecs.uiPrefs;
      if (!rem || typeof rem !== 'object') return;
      const remTs = Number(rem.updatedAt || 0) || 0;
      const remData = sanitizeUiPrefs(rem.data);
      const remFieldTs = sanitizeUiFieldTs(rem.fieldTs, remData, remTs);
      const cur = store.client.uiPrefs || { updatedAt: 0, data: {}, fieldTs: {} };
      const nextData = { ...(cur.data || {}) };
      const nextFieldTs = sanitizeUiFieldTs(cur.fieldTs, cur.data, cur.updatedAt);
      let uiChanged = false;
      for (const k of SYNCABLE_UI_KEYS) {
        if (remData[k] === undefined) continue;
        const rKt = Number(remFieldTs[k] || 0) || 0;
        const cKt = Number(nextFieldTs[k] || 0) || 0;
        if (rKt > 0 && rKt > cKt) {
          nextData[k] = remData[k];
          nextFieldTs[k] = rKt;
          uiChanged = true;
        }
      }
      if (uiChanged) {
        store.client.uiPrefs = {
          updatedAt: maxUiFieldTs(nextFieldTs, cur.updatedAt),
          data: nextData,
          fieldTs: nextFieldTs,
        };
        clientChanged = true;
        updatedSections.push('uiPrefs');
      }
    })();

    const mergeServerSection = (key, applier) => {
      const rem = remoteSecs[key];
      if (!rem || typeof rem !== 'object') return;
      const remTs = Number(rem.updatedAt || 0) || 0;
      const curMeta = store.serverMeta[key] || { hash: '', updatedAt: 0 };
      if (remTs <= 0 || remTs <= curMeta.updatedAt) return;
      applier(rem.data);
      const after = extractServerSections()[key];
      store.serverMeta[key] = { hash: stableJsonHash(after), updatedAt: remTs };
      serverChanged = true;
      if (key === 'mcpServers') mcpChanged = true;
      updatedSections.push(key);
    };

    const prevDisabledModules = new Set(Array.isArray(settings?.disabledModules) ? settings.disabledModules.map(String) : []);
    const prevLanKvmEnabled = Boolean(settings?.lanKvm?.enabled);
    const hasDedicatedOptionalModules = Boolean(
      (remoteSecs.optionalModules && Number(remoteSecs.optionalModules.updatedAt || 0) > 0)
      || Number(store.serverMeta.optionalModules?.updatedAt || 0) > 0,
    );
    mergeServerSection('agentPrefs', (ap) => applyRemoteAgentPrefs(ap, { skipModuleFields: hasDedicatedOptionalModules }));
    mergeServerSection('optionalModules', applyRemoteOptionalModules);
    mergeServerSection('providers', applyRemoteProviders);
    mergeServerSection('mcpServers', applyRemoteMcpServers);

    const nextDisabledModules = new Set(Array.isArray(settings?.disabledModules) ? settings.disabledModules.map(String) : []);
    const nextLanKvmEnabled = Boolean(settings?.lanKvm?.enabled);
    const moduleDiffs = [];
    for (const id of new Set([...prevDisabledModules, ...nextDisabledModules])) {
      const wasOff = prevDisabledModules.has(id);
      const isOff = nextDisabledModules.has(id);
      if (wasOff !== isOff) moduleDiffs.push({ id, enabled: !isOff });
    }
    if (prevLanKvmEnabled !== nextLanKvmEnabled) {
      moduleDiffs.push({ id: 'lan-kvm', enabled: nextLanKvmEnabled });
    }

    if (serverChanged) {
      try { saveSettings(); } catch (e) { log('[profile-sync:save-settings]', e?.message || e); }
      if (typeof onServerSettingsApplied === 'function') {
        try { onServerSettingsApplied({ updatedSections, mcpChanged, moduleDiffs }); } catch { /* ignore */ }
      }
    }
    if (clientChanged || serverChanged) {
      persist();
    }
    return {
      changed: updatedSections.length > 0,
      clientChanged,
      serverChanged,
      updatedSections,
    };
  }

  return {
    PREFS_FILE,
    getClientPrefs,
    updateClientPrefs,
    noteServerSettingsChanged,
    exportSyncProfile,
    mergeExternalProfile,
    addChangeListener,
  };
}
