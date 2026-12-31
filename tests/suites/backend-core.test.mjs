import { registerChecks } from './register-suite.mjs';
import {
  runAgyOAuthChecks,
  runModelCatalogChecks,
  runPhase3BackendChecks,
  runPhaseReportingChecks,
  runPrecisionAskAndSteadyStateChecks,
  runPrecisionAuditDeepHardeningChecks,
  runPrecisionCompactionRevertAndReviewChecks,
  runPrecisionDualCliRootFixChecks,
  runPrecisionLedgerSyncAndDocChecks,
  runRepetitionGuardChecks,
  runSharedCoreChecks,
} from './backend-core.mjs';

registerChecks([
  ['phase reporting checks', runPhaseReportingChecks],
  ['precision: ledger, profile sync, checkpoint & docx checks', runPrecisionLedgerSyncAndDocChecks],
  ['precision: ask broadcast, steady-state busy & hooks checks', runPrecisionAskAndSteadyStateChecks],
  ['precision: compaction revert, TTFT & review annotations checks', runPrecisionCompactionRevertAndReviewChecks],
  ['precision: dual-CLI root-fix regressions (diff/shell/ads/subagents)', runPrecisionDualCliRootFixChecks],
  ['precision: deep hardening (SDK timeout/kimi wire/headers/atomic cp/prune)', runPrecisionAuditDeepHardeningChecks],
  ['shared core checks', runSharedCoreChecks],
  ['backend architecture checks', runPhase3BackendChecks],
  ['model catalog checks', runModelCatalogChecks],
  ['repetition guard checks', runRepetitionGuardChecks],
  ['agy oauth checks', runAgyOAuthChecks],
]);
