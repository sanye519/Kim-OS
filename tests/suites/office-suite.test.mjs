import { registerChecks } from './register-suite.mjs';
import { runOfficeSuiteChecks } from './office-suite.mjs';

registerChecks([
  ['office suite checks', runOfficeSuiteChecks],
]);
