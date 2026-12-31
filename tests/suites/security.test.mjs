import { registerChecks } from './register-suite.mjs';
import { runSecurityHardeningSmoke } from './e2e-live.mjs';

registerChecks([
  ['security hardening integration smoke', runSecurityHardeningSmoke],
]);
