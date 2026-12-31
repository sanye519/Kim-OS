import { registerChecks } from './register-suite.mjs';
import {
  runCorePlatformAndSearchChecks,
  runSilentAbortAndCheckpointChecks,
  runFrontendDiffAndTurnFoldingVmChecks,
  runBrowserToolAndReviewContractChecks,
} from './ext-architecture.mjs';

registerChecks([
  ['core platform, search & virtual bundler checks', runCorePlatformAndSearchChecks],
  ['silent abort, diff engine & checkpoint isolation checks', runSilentAbortAndCheckpointChecks],
  ['frontend diff & turn phase-folding VM checks', runFrontendDiffAndTurnFoldingVmChecks],
  ['browser-tool, review annotations & extension contract checks', runBrowserToolAndReviewContractChecks],
]);
