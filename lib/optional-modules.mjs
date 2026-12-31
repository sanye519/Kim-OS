/**
 * 选配中心统一清单（Optional Modules Catalog）：
 * 管理内置功能扩展、跨设备联动插件、外部 Harness 内核与 data/plugins 外部插件包的默认状态、分类与启停判定。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VALID_HOOK_EVENTS, buildHookJsonEntry, normalizeHookSpec } from './hooks-sidecars.mjs';

export const OPTIONAL_MODULES = [
  {
    id: 'ideas',
    name: '收藏夹',
    category: 'extension',
    tag: '扩展',
    icon: 'ideas',
    description: '划词批注、灵感速记与待办浮窗，支持贴图收藏',
    summary: '开启后可在工作台右侧随时打开收藏夹浮窗，支持划词摘录、随手记灵感、粘贴截图和待办整理，并自动跨电脑同步。',
    defaultEnabled: true,
    hasConfig: false,
  },
  {
    id: 'office-suite',
    name: 'Office 文档套件',
    category: 'extension',
    tag: '扩展',
    icon: 'file',
    description: 'OnlyOffice 完整 Word / Excel / PPT 居中弹窗编辑、AI 批量修改与默认保存目录',
    summary: '接入本地或远程 OnlyOffice 文档服务，在居中弹窗中提供完整 Word、Excel、PowerPoint 编辑能力，支持自然语言批量修改、自定义默认保存目录，并可被智能体直接调用创建和修改文档。',
    defaultEnabled: true,
    hasConfig: true,
    configKind: 'office-suite',
  },
  {
    id: 'flow-browser',
    name: 'Gemini 与 Flow 内嵌',
    category: 'extension',
    tag: '扩展',
    icon: 'vendor-google',
    description: '内嵌 Gemini 网页版与 Google Flow 弹窗及智能体直调桥接',
    summary: '开启后可在工作台内嵌打开 Gemini 网页版和 Google Flow，并让智能体直接调用生图、生视频或对话任务。',
    defaultEnabled: true,
    hasConfig: false,
  },
  {
    id: 'browser-live',
    name: 'AI 托管浏览器投屏',
    category: 'extension',
    tag: '扩展',
    icon: 'browser',
    description: '智能体操控浏览器时的右侧实时画面投屏与远程接管',
    summary: '开启后在智能体使用浏览器自动化工具时，右侧自动弹出实时画面投屏并支持点击输入接管；关闭后彻底释放托管浏览器与实时流。',
    defaultEnabled: true,
    hasConfig: false,
  },
  {
    id: 'translate',
    name: '离线思考翻译',
    category: 'extension',
    tag: '扩展',
    icon: 'translate',
    description: '本地混元 / Argos 离线翻译模型思考过程',
    summary: '开启后自动把英文思考过程在本地离线翻译成中文（支持混元 HY 与 Argos 两种引擎），不消耗在线模型额度，也可局域网共享给其他电脑。',
    defaultEnabled: true,
    hasConfig: true,
    configKind: 'translate',
  },
  {
    id: 'gitee',
    name: 'Gitee 仓库与云同步',
    category: 'device',
    tag: '跨设备',
    icon: 'refresh',
    description: '多电脑静默同步收藏夹/账本/设置，以及 Gitee 仓库按需工具',
    summary: '配置 Gitee 私人令牌后，通过独立分支静默双向同步收藏夹（含图）、消耗账本、设置与选配中心状态，同时提供操作 Gitee 仓库、Issue 与 PR 的按需工具。',
    defaultEnabled: true,
    hasConfig: true,
    configKind: 'gitee',
  },
  {
    id: 'lan-kvm',
    name: '局域网无界键鼠',
    category: 'device',
    tag: '跨设备',
    icon: 'lan-kvm',
    description: '局域网密钥加密互联，边缘穿越共用鼠标键盘与文字/图片/小文件剪贴板',
    summary: '在局域网内的多台 Windows 电脑之间建立加密直连，鼠标滑过屏幕边缘即可无缝控制另一台电脑，并自动同步文字、图片与小文件剪贴板。',
    defaultEnabled: false,
    hasConfig: true,
    configKind: 'lan-kvm',
  },
  {
    id: 'screenshot',
    name: '桌面截屏助手',
    category: 'extension',
    tag: '效率',
    icon: 'cut',
    description: 'Windows / macOS 全局快捷键（Alt+A / Option+A）框选截屏、标注打码、下载与离线 OCR 识字',
    summary: '在 Windows 与 macOS 上注册全局截屏快捷键（默认 Alt+A / Option+A，可自定义），随时框选截图、做方框/椭圆/箭头/画笔/马赛克标注与下载保存，内置离线 OCR 识字与截图翻译，并支持写备注一键存入收藏夹。',
    defaultEnabled: false,
    hasConfig: true,
    configKind: 'screenshot',
  },
];

const MODULE_BY_ID = new Map(OPTIONAL_MODULES.map((m) => [m.id, m]));
const VALID_MODULE_IDS = new Set(OPTIONAL_MODULES.map((m) => m.id));
const EXTERNAL_PLUGIN_ID_RE = /^plugin:[a-zA-Z0-9._-]{1,64}$/;

export function normalizeExternalPluginSlug(rawId, fallback = '') {
  const clean = (v) => String(v || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64);
  return clean(rawId) || clean(fallback);
}

export function scanExternalPlugins(dataDir) {
  if (!dataDir) return [];
  const root = path.join(String(dataDir), 'plugins');
  if (!fs.existsSync(root)) return [];
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const out = [];
  const seen = new Set();
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dirName = String(ent.name || '').trim();
    if (!dirName || dirName.startsWith('.')) continue;
    const pluginDir = path.join(root, dirName);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    if (!fs.existsSync(manifestPath)) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch { continue; }
    if (!parsed || typeof parsed !== 'object') continue;
    const slug = normalizeExternalPluginSlug(parsed.id, dirName) || dirName;
    const id = `plugin:${slug}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const skillsDir = path.join(pluginDir, 'skills');
    const hasSkills = fs.existsSync(skillsDir) && (() => {
      try { return fs.statSync(skillsDir).isDirectory(); } catch { return false; }
    })();
    const hooksFile = path.join(pluginDir, 'hooks.json');
    const hasHooks = fs.existsSync(hooksFile) && (() => {
      try { return fs.statSync(hooksFile).isFile(); } catch { return false; }
    })();
    out.push({
      id,
      slug,
      name: String(parsed.name || slug).trim().slice(0, 80) || slug,
      version: String(parsed.version || '').trim().slice(0, 32),
      description: String(parsed.description || '').trim().slice(0, 240),
      summary: String(parsed.summary || parsed.description || '').trim().slice(0, 600),
      category: 'extension',
      tag: parsed.version ? `外部 · v${String(parsed.version).trim().replace(/^v/i, '')}` : '外部插件',
      icon: 'plugin',
      defaultEnabled: parsed.defaultEnabled !== false,
      hasConfig: false,
      external: true,
      dir: pluginDir,
      skillsDir: hasSkills ? skillsDir : '',
      hooksPath: hasHooks ? hooksFile : '',
      hasHooks,
    });
  }
  return out;
}

export function getOptionalModuleDef(id, dataDir = '') {
  const clean = String(id || '').trim();
  const builtin = MODULE_BY_ID.get(clean);
  if (builtin) return builtin;
  if (dataDir && EXTERNAL_PLUGIN_ID_RE.test(clean)) {
    return scanExternalPlugins(dataDir).find((p) => p.id === clean) || null;
  }
  return null;
}

export function normalizeDisabledModules(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = String(item || '').trim();
    const isValid = VALID_MODULE_IDS.has(id) || EXTERNAL_PLUGIN_ID_RE.test(id);
    if (!id || id === 'lan-kvm' || id === 'screenshot' || !isValid || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function isModuleEnabled(settings, id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return true;
  if (cleanId === 'lan-kvm') {
    return Boolean(settings?.lanKvm?.enabled);
  }
  if (cleanId === 'screenshot') {
    return Boolean(settings?.screenshot?.enabled);
  }
  const def = MODULE_BY_ID.get(cleanId);
  const disabled = Array.isArray(settings?.disabledModules) ? settings.disabledModules : [];
  if (disabled.includes(cleanId)) return false;
  return def ? def.defaultEnabled !== false : true;
}

export function isHarnessModuleEnabled(_settings, _harnessId) {
  return true;
}

export function buildOptionalModulesSnapshot(settings, {
  DATA_DIR = '',
  extensionStatuses = [],
  lanKvmStatus = null,
  screenshotStatus = null,
} = {}) {
  const extMap = new Map(
    (Array.isArray(extensionStatuses) ? extensionStatuses : []).map((x) => [String(x?.id || ''), x]),
  );
  const externalPlugins = scanExternalPlugins(DATA_DIR);
  const allDefs = [...OPTIONAL_MODULES, ...externalPlugins];

  return allDefs.map((def) => {
    const enabled = isModuleEnabled(settings, def.id);
    const extSt = extMap.get(def.id) || null;
    let statusText = enabled ? '已启用' : '未启用';
    let statusTone = enabled ? 'live' : 'idle';

    if (def.id === 'lan-kvm' && lanKvmStatus) {
      if (!lanKvmStatus.supported) {
        statusText = '仅 Windows';
        statusTone = 'idle';
      } else if (enabled && lanKvmStatus.running) {
        const cnt = Array.isArray(lanKvmStatus.peers) ? lanKvmStatus.peers.length : 0;
        statusText = cnt > 0 ? `已互联 ${cnt} 台` : '等待配对';
        statusTone = cnt > 0 ? 'live' : 'wait';
      } else if (enabled && lanKvmStatus.lastError) {
        statusText = '连接异常';
        statusTone = 'err';
      }
    } else if (def.id === 'screenshot' && screenshotStatus) {
      if (!screenshotStatus.supported) {
        statusText = '仅 Windows / macOS';
        statusTone = 'idle';
      } else if (enabled && screenshotStatus.running && screenshotStatus.hotkeyRegistered) {
        statusText = `监听 ${screenshotStatus.activeHotkey || 'Alt+A'}`;
        statusTone = 'live';
      } else if (enabled && screenshotStatus.hotkeyConflict) {
        statusText = '热键冲突';
        statusTone = 'err';
      } else if (enabled && screenshotStatus.lastError) {
        statusText = '启动异常';
        statusTone = 'err';
      } else if (enabled) {
        statusText = screenshotStatus.state === 'compiling' ? '编译中' : '启动中';
        statusTone = 'wait';
      }
    } else if (def.external) {
      let loadedLabel = '已加载';
      if (def.skillsDir && def.hooksPath) loadedLabel = '已加载技能与钩子';
      else if (def.hooksPath) loadedLabel = '已加载钩子';
      else if (def.skillsDir) loadedLabel = '已加载技能';
      statusText = enabled ? loadedLabel : '未启用';
      statusTone = enabled ? 'live' : 'idle';
    }

    return {
      ...def,
      enabled,
      statusText,
      statusTone,
      ...(extSt ? { runtime: extSt } : {}),
    };
  });
}

const PLUGIN_HOOK_KEY_RE = /^plugin:([a-zA-Z0-9._-]{1,64}):([a-zA-Z0-9._-]{1,64})$/;

/**
 * 将 data/plugins/<slug>/hooks.json 随选配中心启停同步到全局 ~/.gemini/config/hooks.json：
 * - 已启用的外部插件：将其钩子以 plugin:<slug>:<hookName> 命名空间写入（自动展开 ${PLUGIN_DIR}）
 * - 已禁用或已移除的外部插件：自动清理其 plugin:<slug>:* 钩子，避免残留误触发
 */
export function syncExternalPluginHooks({
  DATA_DIR = '',
  settings = {},
  hooksFilePath = path.join(os.homedir(), '.gemini', 'config', 'hooks.json'),
  writeFileAtomicSync = null,
  log = () => {},
} = {}) {
  if (!DATA_DIR || !hooksFilePath) {
    return { ok: true, changed: false, activeCount: 0, removedCount: 0 };
  }
  let obj = {};
  try {
    if (fs.existsSync(hooksFilePath)) {
      const raw = fs.readFileSync(hooksFilePath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, changed: false, error: 'hooks.json 格式无效' };
        }
        obj = parsed;
      }
    }
  } catch (e) {
    log('[plugin-hooks] 读取全局 hooks.json 失败，跳过同步：', e?.message || e);
    return { ok: false, changed: false, error: e?.message || String(e) };
  }

  const desired = new Map();
  const plugins = scanExternalPlugins(DATA_DIR);
  for (const plugin of plugins) {
    if (!plugin.hooksPath || !isModuleEnabled(settings, plugin.id)) continue;
    let parsed;
    try {
      const raw = fs.readFileSync(plugin.hooksPath, 'utf8').replace(/^\uFEFF/, '').trim();
      parsed = raw ? JSON.parse(raw) : null;
    } catch (e) {
      log(`[plugin-hooks] 插件 ${plugin.slug} 的 hooks.json 解析失败：`, e?.message || e);
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    for (const [rawName, rawSpec] of Object.entries(parsed)) {
      const hookKey = String(rawName || '').trim().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64);
      if (!hookKey) continue;
      const norm = normalizeHookSpec(rawSpec);
      const resolvedHandlers = norm.handlers.map((h) => ({
        ...h,
        command: String(h.command || '').replace(/\$\{PLUGIN_DIR\}/g, plugin.dir),
      }));
      const entry = buildHookJsonEntry({ enabled: norm.enabled, handlers: resolvedHandlers });
      const hasAnyEvent = VALID_HOOK_EVENTS.some((ev) => Array.isArray(entry[ev]) && entry[ev].length > 0);
      if (!hasAnyEvent) continue;
      desired.set(`plugin:${plugin.slug}:${hookKey}`, entry);
    }
  }

  const nextObj = { ...obj };
  let changed = false;
  let removedCount = 0;

  for (const key of Object.keys(nextObj)) {
    if (!PLUGIN_HOOK_KEY_RE.test(key)) continue;
    if (!desired.has(key)) {
      delete nextObj[key];
      changed = true;
      removedCount += 1;
    }
  }

  for (const [key, entry] of desired.entries()) {
    if (JSON.stringify(nextObj[key]) !== JSON.stringify(entry)) {
      nextObj[key] = entry;
      changed = true;
    }
  }

  if (changed) {
    fs.mkdirSync(path.dirname(hooksFilePath), { recursive: true });
    const serialized = JSON.stringify(nextObj, null, 2) + '\n';
    if (typeof writeFileAtomicSync === 'function') {
      writeFileAtomicSync(hooksFilePath, serialized);
    } else {
      const tmp = `${hooksFilePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, serialized, 'utf8');
      fs.renameSync(tmp, hooksFilePath);
    }
    log(`[plugin-hooks] 已同步外部插件钩子（生效 ${desired.size} 条，清理 ${removedCount} 条）`);
  }

  return { ok: true, changed, activeCount: desired.size, removedCount };
}
