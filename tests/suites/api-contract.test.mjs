import { registerChecks } from './register-suite.mjs';
import { runApiContractAndArchitectureChecks } from './api-contract.mjs';

registerChecks([
  ['API contract & app context checks', runApiContractAndArchitectureChecks],
]);
