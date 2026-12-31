import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getKimiWireFileSize,
  readKimiCompactionDeltaFromOffset,
  readKimiLifecycleDeltaFromOffset,
  readKimiStepEndDeltaFromOffset,
  readKimiUsageDeltaFromOffset,
  resolveKimiWireFilePath,
  syncKimiHomeConfig,
  toKimiModelAlias,
  waitForKimiWireLifecycle,
} from '../kimi-config.mjs';

function findExeInCandidates(explicitEnv, candidates, fallbackCmd) {
  if (explicitEnv && String(explicitEnv).trim()) return String(explicitEnv).trim();
  for (const fp of candidates) {
    try {
      if (fp && fs.existsSync(fp)) return fp;
    } catch { /* ignore */ }
  }
  return fallbackCmd;
}

export function defaultKimiExe() {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const nodeDir = path.dirname(process.execPath);
  const candidates = process.platform === 'win32'
    ? [
        path.join(nodeDir, 'kimi.cmd'),
        path.join(localAppData, 'nodejs', 'current', 'kimi.cmd'),
        path.join(appData, 'npm', 'kimi.cmd'),
        path.join(home, '.local', 'bin', 'kimi.exe'),
        path.join(home, '.local', 'bin', 'kimi.cmd'),
        path.join(home, 'scoop', 'shims', 'kimi.cmd'),
      ]
    : [
        path.join(nodeDir, 'kimi'),
        path.join(home, '.local', 'bin', 'kimi'),
        '/opt/homebrew/bin/kimi',
        '/usr/local/bin/kimi',
      ];
  return findExeInCandidates(process.env.KIMI_EXE || process.env.KIMI_CODE_EXE, candidates, 'kimi');
}

// UI 权限模式 → Kimi Code 真实 ACP 模式映射（1:1 严格对齐）：
// default(绝对安全) -> default(手动批准)、accept-edits(半自动) -> yolo(Kimi「默认」：常规自动、敏感询问)、
// auto(全自动) -> auto(全自动)、plan(计划模式) -> plan(计划模式)。
const KIMI_MODE_ALIASES = {
  default: ['default'],
  'accept-edits': ['yolo'],
  acceptedits: ['yolo'],
  yolo: ['yolo'],
  auto: ['auto'],
  'full-auto': ['auto'],
  plan: ['plan'],
};

export const kimiDriver = {
  id: 'kimi',
  aliases: ['kimi', 'kimi-code', 'kimicode', 'kimi-cli'],
  name: 'Kimi Code CLI',
  shortName: 'Kimi Code',
  providerName: 'Kimi Code',
  protocol: 'acp',
  exeSettingKey: 'kimiExe',
  description: 'Kimi Code 官方 ACP 内核（kimi acp），自动承载所有非反重力第三方供应商模型',
  installHint: '可通过 npm i -g @moonshot-ai/kimi-code@latest 安装最新版 Kimi Code CLI',
  defaultExe: defaultKimiExe,
  spawnArgs: ['acp'],

  // 能力与策略画像
  usesAgyLogin: false,
  supportsMcpServers: true,
  supportsHttpMcp: true,
  supportsSseMcp: true,
  supportsAudioPrompt: false,
  nativePlanMode: true,
  nativeAgentsMd: true,
  nativeGoalSlash: false,
  stagesAttachmentsToAgyBrain: false,
  supportsWarmSession: true,
  supportsSessionLoad: true,
  preferConfigOptionModel: true,
  supportsNativeSteer: true,
  hasWireTelemetry: true,
  ownsBackgroundTurns: true,
  usesGlobalThoughtOptions: true,
  defaultThoughtConfigId: '',
  readToolName: 'Read',
  builtinSubagentName: 'Agent/Task 子代理',
  modeAliases: KIMI_MODE_ALIASES,

  prepareSpawn({ env, DATA_DIR, ROOT_DIR, CFG, settings, log }) {
    const synced = syncKimiHomeConfig({ DATA_DIR, ROOT_DIR, CFG, settings, log });
    if (synced?.homeDir) {
      env.KIMI_CODE_HOME = synced.homeDir;
      env.NO_COLOR = '1';
    }
    return {};
  },

  syncConfig({ DATA_DIR, ROOT_DIR, CFG, settings, log }) {
    return syncKimiHomeConfig({ DATA_DIR, ROOT_DIR, CFG, settings, log });
  },

  matchesConfigModel(modelId, parseCustomModel) {
    return Boolean(modelId && parseCustomModel?.(modelId));
  },

  toWireModel(modelId, parseCustomModel) {
    const raw = String(modelId || '');
    if (parseCustomModel && !parseCustomModel(raw)) return raw;
    return toKimiModelAlias(raw);
  },

  isInternalModelReject(err) {
    return Number(err?.code) === -32603 || /\binternal error\b|-32603/i.test(String(err?.message || err || ''));
  },

  readNativeMcpNames(cwd = '', { dataDir = '' } = {}) {
    const names = new Set();
    const files = [];
    if (dataDir) files.push(path.join(path.resolve(String(dataDir)), 'kimi-home', 'mcp.json'));
    if (cwd) {
      const resolvedCwd = path.resolve(String(cwd));
      files.push(path.join(resolvedCwd, '.mcp.json'));
      files.push(path.join(resolvedCwd, '.kimi-code', 'mcp.json'));
      let cur = path.dirname(resolvedCwd);
      for (let depth = 0; depth < 6 && cur && cur !== path.dirname(cur); depth += 1) {
        if (fs.existsSync(path.join(cur, '.git'))) {
          files.push(path.join(cur, '.mcp.json'));
          break;
        }
        cur = path.dirname(cur);
      }
    }
    for (const fp of [...new Set(files)]) {
      try {
        if (!fs.existsSync(fp)) continue;
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, ''));
        const mcpObj = parsed?.mcpServers;
        if (mcpObj && typeof mcpObj === 'object' && !Array.isArray(mcpObj)) {
          for (const [k, v] of Object.entries(mcpObj)) {
            if (!k || (v && typeof v === 'object' && v.enabled === false)) continue;
            names.add(String(k).trim().toLowerCase());
          }
        }
      } catch { /* ignore */ }
    }
    return names;
  },

  wire: {
    resolveFilePath: resolveKimiWireFilePath,
    getFileSize: getKimiWireFileSize,
    readUsageDelta: readKimiUsageDeltaFromOffset,
    readStepEndDelta: readKimiStepEndDeltaFromOffset,
    readLifecycleDelta: readKimiLifecycleDeltaFromOffset,
    readCompactionDelta: readKimiCompactionDeltaFromOffset,
    waitLifecycle: waitForKimiWireLifecycle,
  },

  deleteSnapshot({ agent, sid }) {
    if (sid && agent?.alive && agent.harness === 'kimi') {
      agent.conn?.agent?.request('session/delete', { sessionId: sid }, { timeout: 3000 }).catch(() => {});
    }
  },
};
