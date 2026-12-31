import fs from 'node:fs';
import path from 'node:path';
import { resolveAcpThoughtCandidate } from './effort-policy.mjs';
import { getDriver, listDrivers, normalizeDriverId, resolveDriverForModel } from './drivers/index.mjs';
import { defaultAgyExe } from './drivers/agy.mjs';
import { defaultKimiExe } from './drivers/kimi.mjs';

export { defaultAgyExe, defaultKimiExe };

/**
 * 双 ACP 执行内核画像（驱动注册由 `lib/drivers/` 提供；静态常量避免循环导入顶层求值顺序依赖）：
 * - `agy`：Google 官方 Antigravity CLI（承载反重力模型）
 * - `kimi`：Moonshot AI 官方 Kimi Code CLI（自动承载所有 `custom:*` 第三方自定义供应商模型）
 */
export const HARNESS_IDS = ['agy', 'kimi'];

export function resolveHarnessForModelChoice(modelId) {
  return resolveDriverForModel(modelId).id;
}

export function normalizeHarnessId(raw) {
  return normalizeDriverId(raw);
}

function isExistingFile(fp) {
  try {
    return Boolean(fp) && fs.statSync(fp).isFile();
  } catch {
    return false;
  }
}

export function resolveExecutableOnPath(exe) {
  const raw = String(exe || '').trim();
  if (!raw) return '';
  const isWin = process.platform === 'win32';
  const hasWinExt = isWin && /\.(exe|cmd|bat|com)$/i.test(raw);
  const winExts = hasWinExt ? [''] : ['.exe', '.cmd', '.bat', '.com', ''];
  if (path.isAbsolute(raw) || raw.includes('\\') || raw.includes('/')) {
    if (!isWin) return isExistingFile(raw) ? raw : '';
    for (const ext of winExts) {
      const candidate = raw + ext;
      if (isExistingFile(candidate)) return candidate;
    }
    return '';
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = isWin ? winExts : [''];
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, raw + ext);
      if (isExistingFile(candidate)) return candidate;
    }
  }
  return '';
}

export function getHarnessProfile(harnessId) {
  return getDriver(harnessId);
}

export function getActiveHarnessId(_settings) {
  return 'agy';
}

export function resolveHarnessExe(harnessId, settings) {
  const profile = getDriver(harnessId);
  const configured = String(settings?.[profile.exeSettingKey] || '').trim();
  if (configured) {
    const isBareDefault = configured.toLowerCase() === profile.id
      && !configured.includes('\\')
      && !configured.includes('/');
    if (!isBareDefault) {
      const resolved = resolveExecutableOnPath(configured);
      if (resolved) return resolved;
      return configured;
    }
  }
  const fallback = profile.defaultExe();
  return resolveExecutableOnPath(fallback) || fallback;
}

/**
 * Extract available models & modes from an ACP session/new response.
 */
export function extractAcpSessionCaps(sessionRes, opts = {}) {
  const r = sessionRes && typeof sessionRes === 'object' ? sessionRes : {};
  const configOptions = Array.isArray(r.configOptions) ? r.configOptions : [];
  const driver = opts?.harness ? getDriver(opts.harness) : null;
  const preferConfigOptionModel = opts?.preferConfigOptionModel !== undefined
    ? Boolean(opts.preferConfigOptionModel)
    : Boolean(driver?.preferConfigOptionModel);

  const flattenSelectOptions = (opt) => {
    const out = [];
    const list = Array.isArray(opt?.options) ? opt.options : [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item.options)) {
        for (const sub of item.options) {
          if (sub && typeof sub === 'object' && (sub.value || sub.id)) out.push(sub);
        }
      } else if (item.value || item.id) {
        out.push(item);
      }
    }
    return out;
  };

  const modelConfig = configOptions.find((c) => c && (c.id === 'model' || c.category === 'model'));
  const modeConfig = configOptions.find((c) => c && (c.id === 'mode' || c.category === 'mode'));
  const thoughtConfig = configOptions.find((c) => {
    if (!c || typeof c !== 'object') return false;
    const cid = String(c.id || '').trim().toLowerCase();
    const cat = String(c.category || '').trim().toLowerCase();
    return cid === 'thought_level'
      || cat === 'thought_level'
      || cid === 'reasoning_effort'
      || cat === 'reasoning_effort'
      || cid === 'thinking_level'
      || cid === 'thinking'
      || cid === 'variant'
      || /thought|reason|thinking|effort/.test(cid)
      || /thought|reason|thinking|effort/.test(cat);
  });

  let models = Array.isArray(r.models?.availableModels) ? r.models.availableModels : [];
  let usesConfigOptionModel = false;
  const cfgModels = modelConfig
    ? flattenSelectOptions(modelConfig).map((o) => ({
      modelId: String(o.value || o.id || '').trim(),
      name: String(o.name || o.label || o.value || o.id || '').trim(),
      description: String(o.description || '').trim() || undefined,
    })).filter((m) => m.modelId)
    : [];
  if (modelConfig && (preferConfigOptionModel || !models.length) && cfgModels.length) {
    usesConfigOptionModel = true;
    models = cfgModels;
  } else if (modelConfig) {
    usesConfigOptionModel = true;
  }

  let modes = Array.isArray(r.modes?.availableModes) ? r.modes.availableModes : [];
  let usesConfigOptionMode = false;
  if (!modes.length && modeConfig) {
    usesConfigOptionMode = true;
    modes = flattenSelectOptions(modeConfig).map((o) => ({
      id: String(o.value || o.id || '').trim(),
      name: String(o.name || o.label || o.value || o.id || '').trim(),
      description: String(o.description || '').trim() || undefined,
    })).filter((m) => m.id);
  } else if (modeConfig) {
    usesConfigOptionMode = true;
  }

  const thoughtConfigId = thoughtConfig ? String(thoughtConfig.id || '').trim() : '';
  const thoughtOptions = thoughtConfig
    ? [...new Set(flattenSelectOptions(thoughtConfig).map((o) => String(o.value || o.id || '').trim()).filter(Boolean))]
    : [];

  return {
    models,
    modes,
    currentModelId: String(
      (preferConfigOptionModel && modelConfig?.currentValue)
        || r.models?.currentModelId
        || modelConfig?.currentValue
        || '',
    ).trim(),
    currentModeId: String(r.modes?.currentModeId || modeConfig?.currentValue || '').trim(),
    usesConfigOptionModel,
    usesConfigOptionMode,
    hasConfigOptions: configOptions.length > 0,
    thoughtConfigId,
    thoughtOptions,
    currentThought: String(thoughtConfig?.currentValue || '').trim(),
  };
}

function detectHarnessStatus(harnessId, settings) {
  const profile = getDriver(harnessId);
  const exe = resolveHarnessExe(profile.id, settings);
  const resolvedPath = resolveExecutableOnPath(exe);
  return {
    id: profile.id,
    name: profile.name,
    shortName: profile.shortName,
    protocol: profile.protocol,
    description: profile.description,
    installHint: profile.installHint,
    exe,
    installed: Boolean(resolvedPath),
    resolvedPath: resolvedPath || '',
    active: true,
    usesAgyLogin: profile.usesAgyLogin,
    nativePlanMode: profile.nativePlanMode,
  };
}

export function listHarnessStatuses(settings) {
  return listDrivers().map((d) => detectHarnessStatus(d.id, settings));
}

export function normalizeUiModeId(rawMode) {
  const m = String(rawMode || '').trim().toLowerCase();
  if (!m || m === 'default' || m === 'ask' || m === 'manual') return 'default';
  if (m === 'accept-edits' || m === 'accept_edits' || m === 'acceptedits' || m === 'yolo') return 'accept-edits';
  if (m === 'auto' || m === 'auto_approve' || m === 'auto-approve' || m === 'full-auto' || m === 'bypasspermissions' || m === 'bypass-permissions') return 'auto';
  if (m === 'plan' || m === 'architect' || m === 'readonly' || m === 'read-only') return 'plan';
  return '';
}

export function normalizeWireModeToUiMode(harnessId, wireModeId, currentUiMode = '') {
  const driver = getDriver(harnessId);
  const w = String(wireModeId || '').trim().toLowerCase();
  if (!w) return normalizeUiModeId(currentUiMode) || 'default';
  const custom = driver.normalizeWireMode?.(w, currentUiMode, normalizeUiModeId);
  if (custom) return custom;
  return normalizeUiModeId(w) || normalizeUiModeId(currentUiMode) || 'default';
}

export function resolveHarnessAcpModeId(harnessId, uiModeId, availableModes = []) {
  const driver = getDriver(harnessId);
  const canonical = normalizeUiModeId(uiModeId);
  const raw = canonical || String(uiModeId || '').trim();
  if (!raw) return '';
  const list = Array.isArray(availableModes) ? availableModes : [];
  if (!list.length || !driver.modeAliases) return canonical || raw;
  const aliases = driver.modeAliases[raw.toLowerCase()];
  if (aliases) {
    for (const cand of aliases) {
      const hit = list.find((m) => String(m?.id || '').toLowerCase() === cand.toLowerCase());
      if (hit) return hit.id;
    }
  }
  const exact = list.find((m) => String(m?.id || '').toLowerCase() === raw.toLowerCase());
  if (exact) return exact.id;
  if (raw.toLowerCase() === 'plan') {
    const planMode = list.find((m) => /plan/i.test(String(m?.id || '')));
    return planMode ? planMode.id : '';
  }
  // 不存在匹配模式时返回空字符串，绝不向更宽松的 auto/yolo 回退
  return '';
}

export function resolveHarnessThoughtOption(harnessId, uiLevel, {
  thoughtConfigId = '',
  thoughtOptions = [],
} = {}) {
  const driver = getDriver(harnessId);
  const raw = String(uiLevel || '').trim().toLowerCase();
  if (!raw) return null;
  return resolveAcpThoughtCandidate(driver.id, raw, thoughtConfigId, thoughtOptions);
}

/** Harness-aware native MCP name lookup so we do not launch duplicate MCP servers. */
export function readNativeMcpNames(harnessId, cwd = '', opts = {}) {
  const driver = getDriver(harnessId);
  return typeof driver.readNativeMcpNames === 'function'
    ? driver.readNativeMcpNames(cwd, opts)
    : new Set();
}
