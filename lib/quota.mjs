import { createProviderQuotaHelpers } from './quota-providers.mjs';
import { createGoogleQuotaHelpers } from './quota-google.mjs';

export function createQuotaService({
  AGY_TOKEN_FILE,
  DATA_DIR = '',
  DEFAULT_SETTINGS,
  defaultAgyExe,
  detectAgyExeAvailable,
  detectGoogleAiEmail,
  formatAcpModels,
  log,
  normalizeGoogleAccounts,
  rawHttpOnce,
  resolveEffectiveProxyUrl = null,
  readAgyKeyringToken,
  readAgyTokenFile,
  resolveModelMaxContext,
  saveSettings,
  settings,
}) {
  const {
    rawHttpJson,
    fetchKimiCodeQuota,
    fetchCustomProvidersQuota,
  } = createProviderQuotaHelpers({ log, rawHttpOnce, resolveEffectiveProxyUrl, settings, DATA_DIR });

  const {
    fetchGoogleQuota,
    normalizeGooglePlanName,
    bustModelCaches,
    resolveEffectiveAcpModels,
  } = createGoogleQuotaHelpers({
    AGY_TOKEN_FILE,
    DEFAULT_SETTINGS,
    defaultAgyExe,
    detectAgyExeAvailable,
    detectGoogleAiEmail,
    formatAcpModels,
    log,
    normalizeGoogleAccounts,
    rawHttpJson,
    resolveEffectiveProxyUrl,
    readAgyKeyringToken,
    readAgyTokenFile,
    resolveModelMaxContext,
    saveSettings,
    settings,
  });

  return {
    rawHttpJson,
    fetchKimiCodeQuota,
    fetchGoogleQuota,
    fetchCustomProvidersQuota,
    normalizeGooglePlanName,
    bustModelCaches,
    resolveEffectiveAcpModels,
  };
}
