import { registerChecks } from './register-suite.mjs';
import {
  runBridgeMuxStreamChecks,
  runEmbedExtensionOfflineRuntimeChecks,
  runGeminiWebBridgeChecks,
  runGoogleFlowEmbedChecks,
  runGoogleUltraLedgerAndSidebarChecks,
} from './ext-flow-gemini.mjs';

registerChecks([
  ['Google Flow embed & bridge checks', runGoogleFlowEmbedChecks],
  ['Gemini Web bridge checks', runGeminiWebBridgeChecks],
  ['multiplexed bridge stream checks', runBridgeMuxStreamChecks],
  ['Google AI Ultra ledger & sidebar checks', runGoogleUltraLedgerAndSidebarChecks],
  ['Chrome embed extension offline runtime checks', runEmbedExtensionOfflineRuntimeChecks],
]);
