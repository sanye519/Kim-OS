import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mapModelIdForHarness } from '../model-catalog.mjs';

export function defaultAgyExe() {
  if (process.env.AGY_EXE) return process.env.AGY_EXE;
  const home = os.homedir();
  const nodeDir = path.dirname(process.execPath);
  const candidates = process.platform === 'win32'
    ? [path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe')]
    : process.platform === 'darwin'
      ? [
          path.join(home, '.local', 'bin', 'agy'),
          path.join(home, '.agy', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy',
          path.join(nodeDir, 'agy'),
          '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
          '/Applications/Antigravity.app/Contents/MacOS/agy',
        ]
      : [
          path.join(home, '.local', 'bin', 'agy'),
          path.join(home, '.agy', 'bin', 'agy'),
          '/usr/local/bin/agy',
          path.join(nodeDir, 'agy'),
        ];
  for (const fp of candidates) {
    try {
      if (fp && fs.existsSync(fp)) return fp;
    } catch { /* ignore */ }
  }
  return 'agy';
}

export const agyDriver = {
  id: 'agy',
  aliases: ['agy', 'antigravity'],
  name: 'Antigravity CLI',
  shortName: 'Antigravity',
  providerName: 'Antigravity',
  protocol: 'acp',
  exeSettingKey: 'agyExe',
  description: 'Google 官方反重力 ACP 内核，承载反重力模型',
  installHint: '需先安装 Antigravity CLI（agy）并完成 Google 账号登录',
  defaultExe: defaultAgyExe,
  spawnArgs: ['acp', '--stdio'],

  // 能力与策略画像
  usesAgyLogin: true,
  supportsMcpServers: true,
  supportsHttpMcp: true,
  supportsSseMcp: false,
  supportsAudioPrompt: true,
  nativePlanMode: true,
  nativeAgentsMd: true,
  nativeGoalSlash: true,
  stagesAttachmentsToAgyBrain: true,
  supportsWarmSession: true,
  supportsSessionLoad: true,
  preferConfigOptionModel: false,
  // 允许按 ACP initialize 握手能力动态探测原生 _session/steering，不写死阻断
  supportsNativeSteer: true,
  hasWireTelemetry: false,
  ownsBackgroundTurns: false,
  usesGlobalThoughtOptions: false,
  defaultThoughtConfigId: 'thought_level',
  readToolName: 'read_file',
  builtinSubagentName: 'invoke_subagent',

  prepareSpawn({ env }) {
    env.NO_BROWSER = '1';
    env.BROWSER = 'none';
    if (!env.SSH_CONNECTION) env.SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 0';
    return {};
  },

  matchesConfigModel(modelId, parseCustomModel) {
    return Boolean(modelId) && !parseCustomModel?.(modelId);
  },

  toWireModel(modelId) {
    return String(modelId || '');
  },

  mapModelForCaps(modelId, capsModels, opts = {}) {
    if (!modelId || !Array.isArray(capsModels) || !capsModels.length) return null;
    return mapModelIdForHarness(modelId, capsModels, opts);
  },

  isInternalModelReject() {
    return false;
  },

  deleteSnapshot({ sid, currentSid, purgeAgyConversation }) {
    if (sid && sid !== currentSid && typeof purgeAgyConversation === 'function') {
      try { purgeAgyConversation(sid); } catch { /* ignore */ }
    }
  },
};
