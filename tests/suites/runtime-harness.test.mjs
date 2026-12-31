import { registerChecks } from './register-suite.mjs';
import {
  runHarnessEfficiencyAndSubagentChecks,
  runKimiConfigAndSessionAskChecks,
  runLongTaskResilienceChecks,
  runMultiHarnessChecks,
  runNativeCompactAndInterruptedResumeChecks,
  runNativeSteerSessionCheck,
  runProgressReportNudgeChecks,
  runTurnKernelHandoffChecks,
  runWindowsSpawnCommandChecks,
} from './runtime-harness.mjs';

registerChecks([
  ['multi-harness checks', runMultiHarnessChecks],
  ['kimi config & session ask checks', runKimiConfigAndSessionAskChecks],
  ['windows spawn command checks', runWindowsSpawnCommandChecks],
  ['native steer session check', runNativeSteerSessionCheck],
  ['harness efficiency & subagent checks', runHarnessEfficiencyAndSubagentChecks],
  ['turn kernel handoff & kimi bg-wait checks', runTurnKernelHandoffChecks],
  ['native compaction SSE isolation & boot resume checks', runNativeCompactAndInterruptedResumeChecks],
  ['long task resilience checks', runLongTaskResilienceChecks],
  ['progress report nudge watchdog checks', runProgressReportNudgeChecks],
]);
