import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HARNESS_IDS,
  defaultAgyExe,
  defaultKimiExe,
  listHarnessStatuses,
  normalizeHarnessId,
} from './harness.mjs';
import { isHarnessModuleEnabled, normalizeDisabledModules } from './optional-modules.mjs';
import { writeFileAtomicSync } from './session-store.mjs';
import { resolveCustomModelEfforts } from './model-catalog.mjs';
import { isValidEffortName } from './effort-policy.mjs';

export { defaultAgyExe };

export const AGY_TOKEN_FILE = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');

function isAgyLoggedOut(settingsObj) {
  return Boolean(settingsObj?.account?.loggedOut) && !String(settingsObj?.activeGoogleAccountId || '').trim();
}

export function validCwd(p) {
  try { return Boolean(p) && fs.statSync(p).isDirectory(); } catch { return false; }
}

/**
 * 新建/导入工作区默认附带的通用工程规范（自动整合文档纪律、提交红线与通俗回复要点）。
 * 仅在目标目录缺失 `AGENTS.md` 时以原子 `wx` 模式写入（绝不覆盖已有项目规范）。
 */
export const DEFAULT_WORKSPACE_AGENTS_MD = `# AGENTS.md — 通用工程与协作规范

## 1. 动手前先想清

- 需求有歧义、存在多套合理方案或隐含前提时，先简短说清分歧并确认，不闷头按猜测硬写。
- 发现更简单直接的做法，或需求本身有明显矛盾，直接提出并给出理由。

## 2. 极简与精准小改

- **只做当前明确需求**：不加未经要求的配置开关、抽象层或“以后可能用到”的预留代码；能直接写清的逻辑不拆无意义封装。
- **只改本次相关范围**：绝不顺手重构、重排或重格式化无关的旧代码、注释与样式；只清理自己改动新引入的冗余引用或变量。

## 3. 反缝合怪四条铁律

1. **复用优先，拒绝重复造轮子**：写新工具函数、状态逻辑或组件前，先搜仓库里是否已有现成实现；确实需复用再抽公共函数，严禁复制粘贴第二份。
2. **禁止胆怯兜底**：不要为了掩盖异常随处套空 \`try/catch\`、塞吞错的默认返回值或保留“以防万一”的兼容死分支；让问题在根因处清楚暴露。
3. **禁止补丁叠补丁**：修 Bug 必须回到根因改结构，严禁靠新增 \`isFromX\` / \`skipY\` / \`fromFallback\` 类布尔标志给错误流程打补丁。
4. **零废代码容忍**：下线的分支、未使用的变量与导入、注释掉的旧代码块直接删除，历史交给 Git，不留死代码。

## 4. 文档、提交安全与诚实验证

- **文档纪律**：新建文档前先查已有同主题文档直接修改；一次性总结、复盘或调研草稿留在对话里不写入代码库；过时文档确认无人引用后直接删除，不留 \`archive/\`、\`.bak\` 或 \`_v2\` 副本。
- **提交与安全红线**：严禁提交 \`.env\`、密钥/令牌文件、临时调试脚本、日志或运行缓存；绝不未经用户明确要求自动 \`git push\` 或强推覆盖历史。
- **诚实验证**：改前明确验证标准，修 Bug 先复现并核对主链路与边界；严禁为凑通过而放宽测试断言、删除或跳过已有测试。

## 5. 通俗汇报与编码纪律

- **先说结论与变化**：回复优先用日常好懂的话讲清结果和可见变化；首次提到项目文件名、路径或内部功能时，先用一句话说明它负责什么，需要用户配合的操作放在最后。
- **无 BOM 的 UTF-8**：所有源码、配置、脚本与 Markdown 文件一律使用无 BOM 的 UTF-8 编码。
`;

export function ensureWorkspaceAgentsMd(dir, { log } = {}) {
  const cleanDir = String(dir || '').trim();
  if (!cleanDir || !validCwd(cleanDir)) return { created: false, path: '' };
  const target = path.join(cleanDir, 'AGENTS.md');
  const lowerTarget = path.join(cleanDir, 'agents.md');
  try {
    if (fs.existsSync(target) || fs.existsSync(lowerTarget)) {
      return { created: false, path: fs.existsSync(target) ? target : lowerTarget };
    }
    fs.writeFileSync(target, DEFAULT_WORKSPACE_AGENTS_MD, { encoding: 'utf8', flag: 'wx' });
    return { created: true, path: target };
  } catch (e) {
    if (e?.code === 'EEXIST') return { created: false, path: target };
    log?.('[workspace:agents-md]', cleanDir, e?.message || e);
    return { created: false, path: target, error: e?.message || String(e) };
  }
}

export function defaultCwd() {
  if (process.env.AGY_ACP_CWD && validCwd(process.env.AGY_ACP_CWD)) return process.env.AGY_ACP_CWD;
  return os.homedir();
}

export const DEFAULT_SETTINGS = {
  harness: 'agy',
  agyExe: defaultAgyExe(),
  kimiExe: defaultKimiExe(),
  cwd: defaultCwd(),
  proxy: process.env.AGY_PROXY ?? '',
  proxyScope: 'overseas-only',
  defaultModel: '',
  defaultPermissionMode: process.env.AGY_ACP_MODE || 'auto',
  defaultThinking: 'max',
  subagentModel: '',
  subagentThinking: 'xhigh',
  defaultPlanMode: false,
  autoSessionTitle: true,
  crossSessionEnabled: true,
  collabRulesEnabled: true,
  autoResumeOnRestart: true,
  translateThinking: true,
  translateEngine: process.env.AGY_TRANSLATE_ENGINE === 'argos' ? 'argos' : 'hunyuan',
  translateTargetLang: 'auto',
  translateShareKey: '',
  observedPublicOrigins: [],
  browser: { panelEnabled: true, liveStream: true, headless: true, cdpPort: 9229 },
  account: { name: '用户', email: '', plan: 'Google AI', avatar: '', planUrl: 'https://one.google.com/about/google-ai-plans/', loggedOut: false },
  googleAccounts: [],
  activeGoogleAccountId: '',
  workspaces: [],
  workspaceNames: {},
  workspacePrefs: {},
  hiddenWorkspaces: [],
  archivedWorkspaces: [],
  hiddenSkills: [],
  disabledSkills: [],
  mutedSkills: [],
  disabledModules: [],
  disabledBuiltinHooks: [],
  starredModels: [],
  customProviders: [],
  mcpServers: [],
  gitee: { token: '', baseUrl: 'https://gitee.com', username: '', name: '', avatarUrl: '', lastVerifiedAt: 0 },
  office: { serverUrl: 'http://127.0.0.1', jwtSecret: '', defaultSaveDir: '' },
  lanKvm: {
    enabled: false,
    deviceId: '',
    deviceName: '',
    secretKey: '',
    port: 24800,
    edgeMode: 'horizontal',
    wrapAround: false,
    clipboardText: true,
    clipboardImage: true,
    clipboardFiles: true,
    maxFileMb: 50,
    layout: [],
    layoutUpdatedAt: 0,
    manualPeers: [],
    recentPeers: [],
    trustedPeers: [],
  },
  authSecret: '',
};

export function normalizeTranslateTargetLang(raw) {
  const s = String(raw || 'auto').trim().toLowerCase().replace(/_/g, '-');
  if (!s || s === 'auto') return 'auto';
  if (s === 'zh-cn' || s === 'zh' || s.startsWith('zh-')) return 'zh-CN';
  if (s === 'in' || s.startsWith('in-')) return 'id';
  const base = s.split('-')[0];
  if (['en', 'ja', 'ko', 'fr', 'es', 'hi', 'id', 'ar'].includes(s)) return s;
  if (['en', 'ja', 'ko', 'fr', 'es', 'hi', 'id', 'ar'].includes(base)) return base;
  return 'auto';
}

export function normalizeArchivedWorkspaces(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const rawCwd = typeof item === 'string' ? item : item?.cwd;
    const clean = String(rawCwd || '').trim();
    if (!clean) continue;
    const key = clean.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const archivedAt = typeof item === 'object' && item?.archivedAt
      ? String(item.archivedAt).trim()
      : '';
    out.push({ cwd: clean, archivedAt: archivedAt || new Date().toISOString() });
  }
  return out;
}

export function listLocalLanUrls(port = 7791) {
  const p = Number(port) || 7791;
  const urls = [];
  const seen = new Set();
  try {
    const nets = os.networkInterfaces();
    for (const list of Object.values(nets || {})) {
      for (const item of (list || [])) {
        if (!item || item.internal || item.family !== 'IPv4') continue;
        const addr = String(item.address || '').trim();
        if (!addr || addr.startsWith('169.254.') || seen.has(addr)) continue;
        seen.add(addr);
        urls.push(`http://${addr}:${p}`);
      }
    }
  } catch { /* ignore */ }
  return urls.slice(0, 6);
}

function normalizeWorkspaceKey(p) {
  return String(p || '').trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
}

export function normalizeWorkspacePrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const nk = normalizeWorkspaceKey(k);
    if (!nk || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const harnessRaw = String(v.harness || '').trim().toLowerCase();
    const harness = HARNESS_IDS.includes(harnessRaw) ? harnessRaw : '';
    const model = String(v.model || '').trim().slice(0, 160);
    const thinking = String(v.thinking || '').trim().toLowerCase().slice(0, 24);
    const systemPrompt = String(v.systemPrompt || '').trim().slice(0, 4000);
    const additionalDirs = [];
    const seenDirs = new Set([nk]);
    if (Array.isArray(v.additionalDirs)) {
      for (const rawDir of v.additionalDirs) {
        const clean = String(rawDir || '').trim();
        if (!clean) continue;
        const dk = normalizeWorkspaceKey(clean);
        if (!dk || seenDirs.has(dk)) continue;
        seenDirs.add(dk);
        additionalDirs.push(clean);
        if (additionalDirs.length >= 12) break;
      }
    }
    if (harness || model || thinking || systemPrompt || additionalDirs.length) {
      out[nk] = {
        harness,
        model,
        thinking,
        systemPrompt,
        ...(additionalDirs.length ? { additionalDirs } : {}),
      };
    }
  }
  return out;
}

export function resolveMcpServerTransport(srv) {
  if (!srv || typeof srv !== 'object') return 'stdio';
  const raw = String(srv.transport || srv.type || '').trim().toLowerCase();
  if (raw === 'http' || raw === 'streamable-http' || raw === 'streamable_http') return 'http';
  if (raw === 'sse') return 'sse';
  if (!String(srv.command || '').trim() && /^https?:\/\//i.test(String(srv.url || '').trim())) return 'http';
  return 'stdio';
}

export function isValidMcpServerConfig(srv) {
  if (!srv || typeof srv !== 'object' || !String(srv.name || '').trim()) return false;
  const transport = resolveMcpServerTransport(srv);
  if (transport === 'http' || transport === 'sse') {
    return /^https?:\/\//i.test(String(srv.url || '').trim());
  }
  return Boolean(String(srv.command || '').trim());
}

export function getWorkspacePref(settingsObj, cwd) {
  const nk = normalizeWorkspaceKey(cwd);
  if (!nk) return null;
  const prefs = settingsObj?.workspacePrefs;
  if (!prefs || typeof prefs !== 'object') return null;
  return prefs[nk] || null;
}

// ───────────────────────── Google AI 账户识别 ─────────────────────────
export function detectGoogleAiEmail() {
  try {
    if (typeof AGY_TOKEN_FILE === 'string' && fs.existsSync(AGY_TOKEN_FILE)) {
      const raw = JSON.parse(fs.readFileSync(AGY_TOKEN_FILE, 'utf8'));
      const tokEmail = String(raw?.id_token_email || raw?.email || '').trim();
      if (tokEmail.includes('@')) return tokEmail;
    }
  } catch { /* ignore */ }
  try {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const storagePath = path.join(appData, 'Antigravity', 'app_storage.json');
    if (fs.existsSync(storagePath)) {
      const raw = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
      const email = raw?.['agy.onboarding.lastLoginUsername'];
      if (typeof email === 'string' && email.includes('@')) return email.trim();
    }
  } catch { /* ignore */ }
  return '';
}

export function normalizeGoogleAccounts(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const src = list[i];
    if (!src || typeof src !== 'object') continue;
    const email = String(src.email || '').trim();
    let id = String(src.id || '').trim() || (email ? `g-${email.toLowerCase().replace(/[^a-z0-9]/g, '_')}` : `g-${i + 1}`);
    while (seen.has(id)) id = `${id}-${crypto.randomUUID().slice(0, 4)}`;
    seen.add(id);
    out.push({
      id,
      email,
      name: String(src.name || (email ? email.split('@')[0] : `Google 账号 ${i + 1}`)).trim().slice(0, 60),
      avatar: String(src.avatar || ''),
      plan: String(src.plan || 'Google AI Pro').trim() || 'Google AI Pro',
      planUrl: String(src.planUrl || 'https://one.google.com/about/google-ai-plans/').trim() || 'https://one.google.com/about/google-ai-plans/',
      source: String(src.source || 'oauth'),
      accessToken: String(src.accessToken || '').trim(),
      refreshToken: String(src.refreshToken || '').trim(),
      expiryDate: Number(src.expiryDate || 0) || 0,
      clientId: String(src.clientId || '').trim(),
      clientSecret: String(src.clientSecret || '').trim(),
      projectId: String(src.projectId || '').trim(),
      lastSyncedAt: Number(src.lastSyncedAt || 0) || 0,
    });
  }
  return out;
}

export function createKeystoreSettings({
  ROOT_DIR,
  DATA_DIR,
  SETTINGS_FILE,
  log,
  isDeepSeekReasoningModel,
  normalizeGooglePlanName,
  platform = process.platform,
  agyTokenFile = AGY_TOKEN_FILE,
  execFileSyncImpl = execFileSync,
  execFileImpl = execFile,
}) {
  const KEYSTORE_FILE = path.join(DATA_DIR, '.keystore.dpapi');
  const KEYCHAIN_META_FILE = path.join(DATA_DIR, '.keystore.keychain');
  const LOCAL_KEY_FILE = path.join(DATA_DIR, '.keystore.local');
  const KEYCHAIN_ACCOUNT = 'settings-master-key';
  const defaultKeychainService = () => (
    `com.kimos.keystore.${crypto.createHash('sha256').update(path.resolve(DATA_DIR)).digest('hex').slice(0, 16)}`
  );
  let _settingsMasterKey = null;
  let _keystoreLocked = false;
  let _keystoreLockReason = '';
  let _keystoreLockLogged = false;

  function lockKeystore(reason) {
    _keystoreLocked = true;
    _keystoreLockReason = String(reason || 'keystore unlock failed');
    if (!_keystoreLockLogged) {
      _keystoreLockLogged = true;
      log('[settings:keystore] 已进入只读保护模式（禁止写入覆写密钥与备份）:', _keystoreLockReason);
    }
  }

  function readLocalKeyFile() {
    if (!fs.existsSync(LOCAL_KEY_FILE)) return null;
    try {
      const rawB64 = fs.readFileSync(LOCAL_KEY_FILE, 'utf8').trim();
      if (!rawB64) {
        lockKeystore('.keystore.local 为空文件');
        return null;
      }
      const keyBuf = Buffer.from(rawB64, 'base64');
      if (keyBuf.length === 32) return keyBuf;
      lockKeystore(`.keystore.local 密钥长度异常 (${keyBuf.length})`);
      return null;
    } catch (e) {
      lockKeystore(`.keystore.local 读取失败: ${e?.message || e}`);
      return null;
    }
  }

  function createLocalKeyFile() {
    const keyBuf = crypto.randomBytes(32);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    writeFileAtomicSync(LOCAL_KEY_FILE, keyBuf.toString('base64'), { mode: 0o600 });
    return keyBuf;
  }

  function readMacKeychainKey(service, account) {
    const rawB64 = execFileSyncImpl(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    const keyBuf = Buffer.from(rawB64, 'base64');
    if (keyBuf.length !== 32) {
      throw new Error(`钥匙串主密钥长度异常 (${keyBuf.length})`);
    }
    return keyBuf;
  }

  function writeMacKeychainKey(service, account, keyBuf) {
    // 通过 security -i 的标准输入写入密码，避免主密钥出现在进程命令行参数中
    const cmd = `add-generic-password -U -s "${service}" -a "${account}" -w "${keyBuf.toString('base64')}"\n`;
    execFileSyncImpl('/usr/bin/security', ['-i'], {
      input: cmd,
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  function getSettingsMasterKey(createIfMissing = false) {
    if (_settingsMasterKey) return _settingsMasterKey;
    if (platform === 'win32') {
      try {
        if (fs.existsSync(KEYSTORE_FILE)) {
          const sealedB64 = fs.readFileSync(KEYSTORE_FILE, 'utf8').trim();
          if (!sealedB64) {
            lockKeystore('.keystore.dpapi 为空文件');
            return null;
          }
          const ps = 'Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $r=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($r))';
          const rawB64 = execFileSyncImpl('powershell.exe', ['-NoProfile', '-Command', ps], { input: sealedB64, encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim();
          const keyBuf = Buffer.from(rawB64, 'base64');
          if (keyBuf.length === 32) {
            _settingsMasterKey = keyBuf;
            return _settingsMasterKey;
          }
          lockKeystore(`.keystore.dpapi 解密长度异常 (${keyBuf.length})`);
          return null;
        }
        if (!createIfMissing || _keystoreLocked) return null;
        const keyBuf = crypto.randomBytes(32);
        const ps = 'Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($p))';
        const sealedB64 = execFileSyncImpl('powershell.exe', ['-NoProfile', '-Command', ps], { input: keyBuf.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim();
        if (sealedB64) {
          fs.mkdirSync(DATA_DIR, { recursive: true });
          writeFileAtomicSync(KEYSTORE_FILE, sealedB64, { mode: 0o600 });
          _settingsMasterKey = keyBuf;
          return _settingsMasterKey;
        }
      } catch (e) {
        if (fs.existsSync(KEYSTORE_FILE)) {
          lockKeystore(e?.message || String(e));
        } else {
          log('[settings:keystore]', e?.message || String(e));
        }
      }
      return null;
    }

    if (platform === 'darwin') {
      if (fs.existsSync(KEYCHAIN_META_FILE)) {
        try {
          const meta = JSON.parse(fs.readFileSync(KEYCHAIN_META_FILE, 'utf8'));
          const service = String(meta?.service || defaultKeychainService()).trim();
          const account = String(meta?.account || KEYCHAIN_ACCOUNT).trim();
          _settingsMasterKey = readMacKeychainKey(service, account);
          return _settingsMasterKey;
        } catch (e) {
          lockKeystore(`macOS 钥匙串解锁失败: ${e?.message || e}`);
          return null;
        }
      }
      const existingLocal = readLocalKeyFile();
      if (existingLocal) {
        _settingsMasterKey = existingLocal;
        return _settingsMasterKey;
      }
      if (!createIfMissing || _keystoreLocked) return null;
      const service = defaultKeychainService();
      const keyBuf = crypto.randomBytes(32);
      try {
        writeMacKeychainKey(service, KEYCHAIN_ACCOUNT, keyBuf);
        fs.mkdirSync(DATA_DIR, { recursive: true });
        writeFileAtomicSync(KEYCHAIN_META_FILE, JSON.stringify({ version: 1, service, account: KEYCHAIN_ACCOUNT }), { mode: 0o600 });
        _settingsMasterKey = keyBuf;
        return _settingsMasterKey;
      } catch (e) {
        // 无界面 SSH / CI 环境中系统钥匙串可能未解锁，平滑降级到仅当前用户可读(0600)的本地主密钥文件
        log('[settings:keystore:keychain-fallback]', e?.message || String(e));
        try {
          _settingsMasterKey = createLocalKeyFile();
          return _settingsMasterKey;
        } catch (e2) {
          log('[settings:keystore]', e2?.message || String(e2));
          return null;
        }
      }
    }

    // Linux 等其他类 Unix 系统使用仅当前用户可读(0600)的本地 AES-256-GCM 主密钥文件
    const existingLocal = readLocalKeyFile();
    if (existingLocal) {
      _settingsMasterKey = existingLocal;
      return _settingsMasterKey;
    }
    if (!createIfMissing || _keystoreLocked) return null;
    try {
      _settingsMasterKey = createLocalKeyFile();
      return _settingsMasterKey;
    } catch (e) {
      log('[settings:keystore]', e?.message || String(e));
      return null;
    }
  }

  function sealSecretValue(plain) {
    const s = String(plain || '').trim();
    if (!s) return '';
    if (s.startsWith('enc:v1:')) return s;
    const key = getSettingsMasterKey(true);
    if (!key) return s;
    try {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
    } catch {
      return s;
    }
  }

  function unsealSecretValue(val) {
    const s = String(val || '').trim();
    if (!s || !s.startsWith('enc:v1:')) return s;
    const key = getSettingsMasterKey(false);
    if (!key) {
      lockKeystore('存在 enc:v1 密文但主密钥未能解锁');
      return '';
    }
    try {
      const parts = s.slice(7).split(':');
      if (parts.length !== 3) {
        lockKeystore('enc:v1 密文格式异常');
        return '';
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[0], 'base64'));
      decipher.setAuthTag(Buffer.from(parts[1], 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64')), decipher.final()]).toString('utf8');
    } catch (e) {
      lockKeystore(`enc:v1 解密失败: ${e?.message || e}`);
      return '';
    }
  }

  function transformSettingsSecrets(obj, fn) {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj.customProviders)) {
      obj.customProviders = obj.customProviders.map((p) => {
        if (!p || typeof p !== 'object') return p;
        const next = { ...p, apiKey: fn(p.apiKey) };
        if (p.headers && typeof p.headers === 'object' && !Array.isArray(p.headers)) {
          const nextHeaders = {};
          for (const [hk, hv] of Object.entries(p.headers)) {
            if (!hk || hv === undefined || hv === null) continue;
            nextHeaders[hk] = fn(hv);
          }
          next.headers = nextHeaders;
        }
        return next;
      });
    }
    if (Array.isArray(obj.googleAccounts)) {
      obj.googleAccounts = obj.googleAccounts.map((g) => (g && typeof g === 'object'
        ? {
            ...g,
            accessToken: fn(g.accessToken),
            refreshToken: fn(g.refreshToken),
            clientSecret: fn(g.clientSecret),
          }
        : g));
    }
    if (Array.isArray(obj.mcpServers)) {
      const SENSITIVE_ENV_RE = /KEY|TOKEN|SECRET|PASS|AUTH|CRED|COOKIE/i;
      obj.mcpServers = obj.mcpServers.map((m) => {
        if (!m || typeof m !== 'object') return m;
        const next = { ...m };
        if (Array.isArray(m.env)) {
          next.env = m.env.map((e) => (e && typeof e === 'object' && SENSITIVE_ENV_RE.test(String(e.name || ''))
            ? { ...e, value: fn(e.value) }
            : e));
        }
        if (Array.isArray(m.headers)) {
          next.headers = m.headers.map((h) => (h && typeof h === 'object' && SENSITIVE_ENV_RE.test(String(h.name || ''))
            ? { ...h, value: fn(h.value) }
            : h));
        }
        return next;
      });
    }
    if (obj.gitee && typeof obj.gitee === 'object') {
      obj.gitee = { ...obj.gitee, token: fn(obj.gitee.token) };
    }
    if (obj.office && typeof obj.office === 'object' && obj.office.jwtSecret !== undefined) {
      obj.office = { ...obj.office, jwtSecret: fn(obj.office.jwtSecret) };
    }
    if (obj.openDesignAuth && typeof obj.openDesignAuth === 'object') {
      obj.openDesignAuth = {
        ...obj.openDesignAuth,
        controlKey: fn(obj.openDesignAuth.controlKey),
        runtimeKey: fn(obj.openDesignAuth.runtimeKey),
      };
    }
    if (obj.lanKvm && typeof obj.lanKvm === 'object') {
      const nextKvm = { ...obj.lanKvm };
      if (nextKvm.secretKey !== undefined) nextKvm.secretKey = fn(nextKvm.secretKey);
      if (Array.isArray(nextKvm.trustedPeers)) {
        nextKvm.trustedPeers = nextKvm.trustedPeers.map((tp) => (
          tp && typeof tp === 'object' && tp.pairKey !== undefined
            ? { ...tp, pairKey: fn(tp.pairKey) }
            : tp
        ));
      }
      obj.lanKvm = nextKvm;
    }
    if (obj.translateShareKey !== undefined) {
      obj.translateShareKey = fn(obj.translateShareKey);
    }
    if (obj.authSecret !== undefined) {
      obj.authSecret = fn(obj.authSecret);
    }
    return obj;
  }

  // 读取设置文件；主文件损坏时先把坏文件原样留底，再退回上一份 .bak，绝不让默认值悄悄覆盖原配置
  function readSavedSettingsFile() {
    try {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    } catch (e) {
      const keep = `${SETTINGS_FILE}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(SETTINGS_FILE, keep); } catch { /* ignore */ }
      log('[settings:load] settings.json 已损坏，原文件已保留为', path.basename(keep), '-', e.message);
      try {
        const bak = JSON.parse(fs.readFileSync(`${SETTINGS_FILE}.bak`, 'utf8'));
        log('[settings:load] 已从 settings.json.bak 恢复');
        return bak;
      } catch {
        log('[settings:load] 没有可用备份，本次使用默认设置启动');
        return null;
      }
    }
  }

  function loadSettings() {
    const out = {
      ...DEFAULT_SETTINGS,
      browser: { ...DEFAULT_SETTINGS.browser },
      account: { ...DEFAULT_SETTINGS.account },
      googleAccounts: [],
      activeGoogleAccountId: '',
      openDesignAuth: { controlKey: '', runtimeKey: '', email: '', updatedAt: 0 },
    };
    try {
      if (fs.existsSync(SETTINGS_FILE)) {
        const saved = readSavedSettingsFile();
        if (saved && typeof saved === 'object') {
          Object.assign(out, saved);
          out.harness = 'agy';
          out.kimiExe = String(saved.kimiExe || '').trim() || defaultKimiExe();
          delete out.piExe;
          delete out.defaultPreferredHarness;
          delete out.piCompactionModel;
          delete out.piCompactionThinking;
          delete out.opencodeExe;
          delete out.claudeExe;
          delete out.codexExe;
          out.browser = { ...DEFAULT_SETTINGS.browser, ...(saved.browser || {}) };
          delete out.orchestrator;
          delete out.browser.searchEngine;
          delete out.browser.webFetchEnabled;
          out.translateEngine = saved.translateEngine === 'argos' ? 'argos' : 'hunyuan';
          out.translateTargetLang = normalizeTranslateTargetLang(saved.translateTargetLang);
          out.translateShareKey = String(saved.translateShareKey || '').trim().slice(0, 128);
          out.observedPublicOrigins = Array.isArray(saved.observedPublicOrigins)
            ? saved.observedPublicOrigins.map((u) => String(u || '').trim().replace(/\/+$/, '')).filter((u) => /^https?:\/\//i.test(u)).slice(0, 3)
            : [];
          delete out.translateShare;
          delete out.translateShareEnabled;
          out.account = { ...DEFAULT_SETTINGS.account, ...(saved.account || {}) };
          delete out.kimiCodeAccounts;
          out.googleAccounts = normalizeGoogleAccounts(saved.googleAccounts);
          out.gitee = { ...DEFAULT_SETTINGS.gitee, ...(saved.gitee && typeof saved.gitee === 'object' ? saved.gitee : {}) };
          out.office = { ...DEFAULT_SETTINGS.office, ...(saved.office && typeof saved.office === 'object' ? saved.office : {}) };
          out.openDesignAuth = {
            controlKey: String(saved.openDesignAuth?.controlKey || '').trim(),
            runtimeKey: String(saved.openDesignAuth?.runtimeKey || '').trim(),
            email: String(saved.openDesignAuth?.email || '').trim(),
            updatedAt: Number(saved.openDesignAuth?.updatedAt || 0) || 0,
          };
          out.activeGoogleAccountId = String(saved.activeGoogleAccountId || '').trim();
          out.subagentModel = String(saved.subagentModel || '');
          out.subagentThinking = saved.subagentThinking !== undefined
            ? String(saved.subagentThinking || '')
            : DEFAULT_SETTINGS.subagentThinking;
          delete out.compactionModel;
          delete out.compactionThinking;
          delete out.agyCompactionModel;
          delete out.agyCompactionThinking;
          delete out.kimiCompactionModel;
          delete out.kimiCompactionThinking;
          delete out.autoCompactTokens;
          delete out.dualModel;
          delete out.fallbackModel;
          delete out.fallbackThinking;
          delete out.autoFallbackOnError;
          delete out.webhook;
          delete out.debugMode;
          if (typeof out.translateThinking !== 'boolean') out.translateThinking = true;
          if (typeof out.crossSessionEnabled !== 'boolean') out.crossSessionEnabled = true;
          if (!Array.isArray(out.workspaces)) out.workspaces = [];
          if (!out.workspaceNames || typeof out.workspaceNames !== 'object' || Array.isArray(out.workspaceNames)) out.workspaceNames = {};
          out.workspacePrefs = normalizeWorkspacePrefs(saved.workspacePrefs);
          if (!Array.isArray(out.hiddenWorkspaces)) out.hiddenWorkspaces = [];
          out.archivedWorkspaces = normalizeArchivedWorkspaces(saved.archivedWorkspaces);
          if (Array.isArray(saved.hiddenSkills) && saved.hiddenSkills.length) {
            const mergedSkills = new Set([...(Array.isArray(out.disabledSkills) ? out.disabledSkills : []), ...saved.hiddenSkills]);
            out.disabledSkills = [...mergedSkills].map((x) => String(x || '').trim()).filter(Boolean);
          }
          if (!Array.isArray(out.disabledSkills)) out.disabledSkills = [];
          if (!Array.isArray(out.disabledBuiltinHooks)) out.disabledBuiltinHooks = [];
          else out.disabledBuiltinHooks = [...new Set(out.disabledBuiltinHooks.map((x) => String(x || '').trim()).filter(Boolean))];
          out.hiddenSkills = [];
          if (!Array.isArray(out.starredModels)) out.starredModels = [];
          if (!Array.isArray(out.customProviders)) out.customProviders = [];
          if (!Array.isArray(out.mcpServers)) out.mcpServers = [];
          transformSettingsSecrets(out, unsealSecretValue);
        }
      }
    } catch (e) { log('[settings:load]', e.message); }
    delete out.lanEnabled;
    delete out.kimiCu;
    delete out.accessToken;
    delete out.preventSleep;
    delete out.usagePort;
    delete out.opencodeAccount;
    delete out.opencodeAccounts;
    delete out.customQuotaPanels;
    delete out.googleQuotaEnabled;
    delete out.googleOAuthClient;
    delete out.skillDefaultsVersion;
    delete out.autoApproveTools;
    delete out.autoInstallUpdates;
    delete out.authPasscodeHash;
    delete out.updateExplainModel;
    delete out.updateExplainThinking;
    delete out.videoStudio;
    delete out.notifyNudge;
    delete out.collabRulesEnabled;
    if (!validCwd(out.cwd)) out.cwd = defaultCwd();
    return out;
  }

  const settings = loadSettings();

  // 校正历史配置里被冻结的错误档位（如 Kimi K3.1 多了 off/medium/xhigh、DeepSeek 多了 xhigh），
  // 未手动指定过的模型统一转为 auto，之后跟随上游 /models 元数据与最新内置规则。
  function migrateCustomModelEfforts() {
    let changed = false;
    for (const p of Array.isArray(settings.customProviders) ? settings.customProviders : []) {
      for (const m of Array.isArray(p?.models) ? p.models : []) {
        if (!m || typeof m !== 'object') continue;
        if (m.effortsSource === 'manual') continue;
        const mid = String(m.model || m.id || '');
        if (!mid) continue;
        const wasLegacy = m.effortsSource !== 'manual' && m.effortsSource !== 'auto';
        const resolved = resolveCustomModelEfforts(wasLegacy ? { ...m, effortsSource: 'auto' } : m, mid, p.type, p.name, p.baseUrl || '');
        if (wasLegacy || JSON.stringify(m.supportEfforts || []) !== JSON.stringify(resolved.supportEfforts)) {
          m.supportEfforts = resolved.supportEfforts;
          m.defaultEffort = resolved.defaultEffort;
          m.effortsSource = 'auto';
          changed = true;
        } else if (m.defaultEffort !== resolved.defaultEffort && resolved.defaultEffort) {
          m.defaultEffort = resolved.defaultEffort;
          changed = true;
        }
      }
    }
    return changed;
  }

  try {
    if (migrateCustomModelEfforts()) {
      saveSettings();
      log('[settings:migrate-efforts] custom model efforts normalized');
    }
  } catch (e) { log('[settings:migrate-efforts]', e?.message || String(e)); }

  // 原子写入（先写临时文件再替换），替换前把上一版留作 settings.json.bak
  function saveSettings() {
    if (_keystoreLocked) {
      log('[settings:save] 跳过写入：钥匙保险箱处于只读保护模式，已保留原 settings.json 与 .bak（原因：' + _keystoreLockReason + '）');
      return false;
    }
    try {
      const toDisk = transformSettingsSecrets({ ...settings }, sealSecretValue);
      const content = JSON.stringify(toDisk, null, 2);
      try {
        if (fs.existsSync(SETTINGS_FILE)) {
          const prev = fs.readFileSync(SETTINGS_FILE, 'utf8');
          // 只有可解析的上一版才留作备份：主文件损坏后若仍无条件轮转，会把损坏内容写进 .bak，
          // 让「从备份恢复」这条兜底链彻底失效（损坏文件已另存为 .corrupt-*）。
          JSON.parse(prev);
          fs.writeFileSync(`${SETTINGS_FILE}.bak`, prev, { mode: 0o600 });
        }
      } catch { /* ignore：主文件不存在或已损坏时保留现有 .bak */ }
      writeFileAtomicSync(SETTINGS_FILE, content, { mode: 0o600 });
      return true;
    } catch (e) {
      log('[settings:save]', e.message);
      return false;
    }
  }

  function isAllowedGoogleAvatarUrl(rawUrl) {
    try {
      const u = new URL(String(rawUrl || '').trim());
      if (u.protocol !== 'https:') return false;
      const h = u.hostname.toLowerCase();
      return h === 'lh3.googleusercontent.com'
        || h.endsWith('.googleusercontent.com')
        || h.endsWith('.ggpht.com')
        || h === 'accounts.google.com';
    } catch {
      return false;
    }
  }

  function avatarToClientUrl(rawAvatar) {
    const av = String(rawAvatar || '').trim();
    if (!av) return '';
    if (av.startsWith('data:image/')) return av;
    // Google 头像走公开 CDN 直连即可（已按域名白名单校验），不再经网关代理接口
    if (isAllowedGoogleAvatarUrl(av)) return av;
    return av;
  }

  let _agyCredMissing = false;

  function publicSettings() {
    const loggedOutNow = isAgyLoggedOut(settings);
    const detectedEmail = loggedOutNow ? '' : detectGoogleAiEmail();
    const activeGoogle = normalizeGoogleAccounts(settings.googleAccounts).find((g) => g.id === settings.activeGoogleAccountId) || null;
    const hasNativeCredFile = Boolean(readAgyTokenFile());
    if (hasNativeCredFile) _agyCredMissing = false;
    const customAvatar = String(settings.account?.avatar || '').trim();
    const hasCustomDataAvatar = customAvatar.startsWith('data:image/');
    const account = {
      ...DEFAULT_SETTINGS.account,
      ...(settings.account || {}),
      detectedEmail,
    };
    if (activeGoogle) {
      if (activeGoogle.email) account.email = activeGoogle.email;
      if (!String(settings.account?.name || '').trim() && activeGoogle.name) account.name = activeGoogle.name;
      if (activeGoogle.plan && activeGoogle.plan !== '已授权未同步套餐') account.plan = activeGoogle.plan;
      if (!hasCustomDataAvatar && activeGoogle.avatar) account.avatar = activeGoogle.avatar;
      if (activeGoogle.planUrl) account.planUrl = activeGoogle.planUrl;
      account.loggedOut = false;
    } else if (!account.loggedOut && !hasNativeCredFile && _agyCredMissing) {
      // 全新电脑尚未登录反重力 CLI（本机凭据文件与系统钥匙串均无 token）时，诚实标为未登录态以露出登录入口
      account.loggedOut = true;
    } else if (!account.loggedOut && !account.email && detectedEmail) {
      account.email = detectedEmail;
    }
    account.avatar = avatarToClientUrl(account.avatar);
    if (account.plan === '已授权未同步套餐') account.plan = 'Google AI';
    account.plan = normalizeGooglePlanName(account.plan);
    const SENSITIVE_ENV_RE = /KEY|TOKEN|SECRET|PASS|AUTH|CRED/i;
    const safeSettings = { ...settings };
    delete safeSettings.authSecret;
    delete safeSettings.openDesignAuth;
    delete safeSettings.translateShareKey;
    return {
      ...safeSettings,
      archivedWorkspaces: normalizeArchivedWorkspaces(settings.archivedWorkspaces),
      harness: normalizeHarnessId(settings.harness),
      harnesses: listHarnessStatuses(settings).map((h) => ({
        ...h,
        moduleEnabled: isHarnessModuleEnabled(settings, h.id),
      })),
      disabledModules: normalizeDisabledModules(settings.disabledModules),
      account,
      agyInstalled: detectAgyExeAvailable(),
      mcpServers: (Array.isArray(settings.mcpServers) ? settings.mcpServers : []).map((m) => {
        if (!m || typeof m !== 'object') return m;
        const SENSITIVE_HDR_RE = /KEY|TOKEN|SECRET|PASS|AUTH|CRED|COOKIE/i;
        const next = { ...m };
        if (Array.isArray(m.env)) {
          next.env = m.env.map((e) => (e && typeof e === 'object' && SENSITIVE_ENV_RE.test(String(e.name || '')) && e.value
            ? { ...e, value: '••••' + String(e.value).slice(-4), secretSet: true }
            : e));
        }
        if (Array.isArray(m.headers)) {
          next.headers = m.headers.map((h) => (h && typeof h === 'object' && SENSITIVE_HDR_RE.test(String(h.name || '')) && h.value
            ? { ...h, value: '••••' + String(h.value).slice(-4), secretSet: true }
            : h));
        }
        return next;
      }),
      customProviders: settings.customProviders.map((p) => {
        const maskedHeaders = (p.headers && typeof p.headers === 'object' && !Array.isArray(p.headers))
          ? Object.fromEntries(
              Object.entries(p.headers)
                .filter(([hk, hv]) => hk && hv !== undefined && hv !== null)
                .map(([hk, hv]) => {
                  const s = String(hv);
                  return [hk, s ? ('••••' + s.slice(-4)) : ''];
                }),
            )
          : undefined;
        return {
          ...p,
          apiKeySet: Boolean(p.apiKey),
          apiKey: p.apiKey ? '••••' + String(p.apiKey).slice(-4) : '',
          ...(maskedHeaders ? { headers: maskedHeaders, headersMasked: true } : {}),
        };
      }),
      googleAccounts: normalizeGoogleAccounts(settings.googleAccounts).map((g) => ({
        id: g.id,
        email: g.email,
        name: g.name,
        avatar: avatarToClientUrl(g.avatar),
        plan: g.plan,
        planUrl: g.planUrl,
        source: g.source,
        projectId: g.projectId,
        tokenSet: Boolean(g.accessToken || g.refreshToken),
        hasRefreshToken: Boolean(g.refreshToken),
        expiryDate: g.expiryDate || 0,
        lastSyncedAt: g.lastSyncedAt || 0,
        active: g.id === settings.activeGoogleAccountId,
      })),
      gitee: {
        baseUrl: String(settings.gitee?.baseUrl || 'https://gitee.com').trim().replace(/\/+$/, '') || 'https://gitee.com',
        username: String(settings.gitee?.username || ''),
        name: String(settings.gitee?.name || ''),
        avatarUrl: String(settings.gitee?.avatarUrl || ''),
        lastVerifiedAt: Number(settings.gitee?.lastVerifiedAt || 0) || 0,
        tokenSet: Boolean(settings.gitee?.token),
        envFallback: !settings.gitee?.token && Boolean(String(process.env.GITEE_TOKEN || process.env.Gitee || '').trim()),
        token: settings.gitee?.token ? '••••' + String(settings.gitee.token).slice(-4) : '',
      },
      office: {
        serverUrl: String(settings.office?.serverUrl || 'http://127.0.0.1'),
        jwtSecretSet: Boolean(settings.office?.jwtSecret),
        defaultSaveDir: String(settings.office?.defaultSaveDir || ''),
      },
      openDesignAuth: {
        connected: Boolean(settings.openDesignAuth?.controlKey),
        email: String(settings.openDesignAuth?.email || ''),
      },
      lanKvm: {
        enabled: Boolean(settings.lanKvm?.enabled),
        deviceId: String(settings.lanKvm?.deviceId || ''),
        deviceName: String(settings.lanKvm?.deviceName || ''),
        secretKeySet: Boolean(settings.lanKvm?.secretKey),
        port: Number(settings.lanKvm?.port || 24800) || 24800,
        edgeMode: settings.lanKvm?.edgeMode === 'vertical' ? 'vertical' : 'horizontal',
        wrapAround: Boolean(settings.lanKvm?.wrapAround),
        clipboardText: settings.lanKvm?.clipboardText !== false,
        clipboardImage: settings.lanKvm?.clipboardImage !== false,
        clipboardFiles: settings.lanKvm?.clipboardFiles !== false,
        maxFileMb: Number(settings.lanKvm?.maxFileMb || 50) || 50,
        layout: Array.isArray(settings.lanKvm?.layout) ? settings.lanKvm.layout : [],
        layoutUpdatedAt: Number(settings.lanKvm?.layoutUpdatedAt || 0) || 0,
        manualPeers: Array.isArray(settings.lanKvm?.manualPeers) ? settings.lanKvm.manualPeers : [],
        trustedPeersCount: Array.isArray(settings.lanKvm?.trustedPeers) ? settings.lanKvm.trustedPeers.length : 0,
      },
      workspacePrefs: normalizeWorkspacePrefs(settings.workspacePrefs),
    };
  }

  function detectAgyExeAvailable() {
    const exe = String(settings?.agyExe || defaultAgyExe() || '').trim();
    if (!exe) return false;
    if (path.isAbsolute(exe) || exe.includes('\\') || exe.includes('/')) {
      try { return fs.existsSync(exe); } catch { return false; }
    }
    const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
    for (const dir of pathDirs) {
      for (const ext of exts) {
        try {
          if (fs.existsSync(path.join(dir, exe + ext))) return true;
        } catch { /* ignore */ }
      }
    }
    return false;
  }

  const AGY_CRED_READ_PS = path.join(ROOT_DIR, 'tools', 'agy-cred-read.ps1');
  const AGY_CRED_WRITE_PS = path.join(ROOT_DIR, 'tools', 'agy-cred-write.ps1');
  const AGY_CRED_DELETE_PS = path.join(ROOT_DIR, 'tools', 'agy-cred-delete.ps1');

  function readAgyTokenFile() {
    try {
      const j = JSON.parse(fs.readFileSync(agyTokenFile, 'utf8'));
      return j && j.token && j.token.access_token ? j : null;
    } catch { return null; }
  }

  function runPowershell(scriptPath, args = [], timeout = 15000, stdinText = null) {
    return new Promise((resolve) => {
      const proc = execFileImpl(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
        { windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout) => {
          resolve({ ok: !err, out: String(stdout || '').trim(), err: err ? err.message : '' });
        },
      );
      if (stdinText !== null && proc?.stdin) {
        proc.stdin.on('error', () => {});
        proc.stdin.end(String(stdinText), 'utf8');
      }
    });
  }

  function runMacSecurity(args = [], timeout = 10000, stdinText = null) {
    return new Promise((resolve) => {
      const proc = execFileImpl(
        '/usr/bin/security',
        args,
        { timeout, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout) => {
          resolve({ ok: !err, out: String(stdout || '').trim(), err: err ? err.message : '' });
        },
      );
      if (stdinText !== null && proc?.stdin) {
        proc.stdin.on('error', () => {});
        proc.stdin.end(String(stdinText), 'utf8');
      }
    });
  }

  async function readAgyKeyringToken() {
    if (platform === 'win32') {
      const r = await runPowershell(AGY_CRED_READ_PS);
      if (!r.ok || !r.out) return null;
      try {
        const j = JSON.parse(r.out.replace(/^\uFEFF/, ''));
        return j && j.token && j.token.access_token ? j : null;
      } catch { return null; }
    }
    if (platform === 'darwin') {
      const r = await runMacSecurity(['find-generic-password', '-s', 'gemini:antigravity', '-a', 'antigravity', '-w']);
      if (!r.ok || !r.out) return null;
      const tryParse = (raw) => {
        try {
          const j = JSON.parse(String(raw || '').replace(/^\uFEFF/, ''));
          return j && j.token && j.token.access_token ? j : null;
        } catch { return null; }
      };
      // macOS security -w 遇到非 ASCII 或换行内容时可能返回十六进制编码字符串
      const direct = tryParse(r.out);
      if (direct) return direct;
      if (/^[0-9a-f]+$/i.test(r.out) && r.out.length % 2 === 0) {
        return tryParse(Buffer.from(r.out, 'hex').toString('utf8'));
      }
      return null;
    }
    return null;
  }

  async function writeAgyKeyringToken(json) {
    if (platform === 'win32') {
      try {
        const r = await runPowershell(AGY_CRED_WRITE_PS, [], 15000, JSON.stringify(json));
        return r.ok && /^ok/m.test(r.out);
      } catch { return false; }
    }
    if (platform === 'darwin') {
      try {
        const hex = Buffer.from(JSON.stringify(json), 'utf8').toString('hex');
        const r = await runMacSecurity(['-i'], 10000, `add-generic-password -U -s "gemini:antigravity" -a "antigravity" -X "${hex}"\n`);
        return r.ok;
      } catch { return false; }
    }
    return false;
  }

  function tokenExpiryMs(t) {
    const raw = t && t.token && t.token.expiry;
    const ms = raw ? Date.parse(raw) : 0;
    return Number.isFinite(ms) ? ms : 0;
  }

  async function syncAgyTokenStores() {
    if (isAgyLoggedOut(settings)) return false;
    const fileTok = readAgyTokenFile();
    const keyTok = await readAgyKeyringToken();
    let best = null;
    if (fileTok && keyTok) best = tokenExpiryMs(fileTok) >= tokenExpiryMs(keyTok) ? fileTok : keyTok;
    else best = fileTok || keyTok;
    if (!best) {
      _agyCredMissing = true;
      return false;
    }
    _agyCredMissing = false;
    if (!fileTok || tokenExpiryMs(best) > tokenExpiryMs(fileTok)) {
      try { fs.mkdirSync(path.dirname(agyTokenFile), { recursive: true }); fs.writeFileSync(agyTokenFile, JSON.stringify(best), 'utf8'); } catch { /* ignore */ }
    }
    if (!keyTok || tokenExpiryMs(best) > tokenExpiryMs(keyTok)) {
      await writeAgyKeyringToken(best);
    }
    return true;
  }

  async function deleteAgyKeyringToken() {
    if (platform === 'win32') {
      try {
        const r = await runPowershell(AGY_CRED_DELETE_PS, [], 15000);
        return r.ok;
      } catch { return false; }
    }
    if (platform === 'darwin') {
      try {
        const r = await runMacSecurity(['delete-generic-password', '-s', 'gemini:antigravity', '-a', 'antigravity']);
        return r.ok;
      } catch { return false; }
    }
    return false;
  }

  async function clearAgyLocalCredentials() {
    _agyCredMissing = true;
    try {
      if (fs.existsSync(agyTokenFile)) fs.unlinkSync(agyTokenFile);
    } catch { /* ignore */ }
    try {
      const gDir = path.join(os.homedir(), '.gemini');
      for (const fn of ['oauth_creds.json', 'google_accounts.json']) {
        const fp = path.join(gDir, fn);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      }
    } catch { /* ignore */ }
    await deleteAgyKeyringToken();
  }

  return {
    settings,
    encryptSecret: sealSecretValue,
    decryptSecret: unsealSecretValue,
    detectAgyExeAvailable,
    saveSettings,
    isAllowedGoogleAvatarUrl,
    avatarToClientUrl,
    publicSettings,
    AGY_TOKEN_FILE: agyTokenFile,
    readAgyTokenFile,
    readAgyKeyringToken,
    writeAgyKeyringToken,
    deleteAgyKeyringToken,
    syncAgyTokenStores,
    clearAgyLocalCredentials,
  };
}
