/**
 * 统一执行通道能力画像与健康摘要（RuntimeAdapter Registry）：
 * 直接由 `lib/drivers/` 注册的 CLI 驱动汇总生成，新增 CLI 驱动后自动暴露。
 */

import { listDrivers, normalizeDriverId } from './drivers/index.mjs';

function buildAdapterCapabilities(driver) {
  return {
    protocol: driver.protocol || 'acp',
    parallelTools: true,
    nativeResume: Boolean(driver.supportsSessionLoad),
    steer: Boolean(driver.supportsNativeSteer),
    wireTelemetry: Boolean(driver.hasWireTelemetry),
    ownsBackgroundTurns: Boolean(driver.ownsBackgroundTurns),
    thoughtLevels: true,
  };
}

export function createRuntimeRegistry({
  parseCustomModel = () => null,
  agents = null,
} = {}) {
  const adapters = new Map();

  for (const driver of listDrivers()) {
    adapters.set(driver.id, {
      id: driver.id,
      name: driver.name,
      driver,
      getCapabilities: () => buildAdapterCapabilities(driver),
    });
  }

  function resolveAdapterId(session, modelOverride = '') {
    const targetModel = String(modelOverride || session?.preferredModel || session?.model || '').trim();
    if (targetModel && parseCustomModel(targetModel)) return 'kimi';
    return 'agy';
  }

  function listAdapters() {
    return [...adapters.values()].map((a) => ({
      id: a.id,
      name: a.name,
      capabilities: a.getCapabilities(),
    }));
  }

  function healthSummary() {
    const activeProcesses = {};
    if (agents instanceof Map) {
      for (const a of agents.values()) {
        const h = normalizeDriverId(a?.harness || 'agy');
        activeProcesses[h] = (activeProcesses[h] || 0) + (a?.alive ? 1 : 0);
      }
    }
    return {
      activeHarness: 'agy',
      defaultThirdPartyHarness: 'kimi',
      activeProcesses,
      adapters: listAdapters(),
    };
  }

  return {
    get: (id) => adapters.get(id) || null,
    resolveAdapterId,
    listAdapters,
    healthSummary,
  };
}
