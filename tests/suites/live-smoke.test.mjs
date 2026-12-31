import { registerChecks } from './register-suite.mjs';
import { runLiveRealAcpStreamingSmoke, runLiveSmoke, runRealStdioAcpPoolChecks } from './e2e-live.mjs';

registerChecks([
  ['live HTTP API integration smoke', runLiveSmoke],
  ['live real-ACP stdio streaming E2E (prompt/abort/revert/routes)', runLiveRealAcpStreamingSmoke],
  ['real stdio ACP process pool (SDK timeout & crash exit)', runRealStdioAcpPoolChecks],
]);
