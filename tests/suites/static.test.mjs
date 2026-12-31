import { registerChecks } from './register-suite.mjs';
import { runModuleIndexIntegrityChecks, runSyntaxChecks } from './static-syntax.mjs';

registerChecks([
  ['syntax & HTML/CSS static checks', runSyntaxChecks],
  ['MODULE_INDEX integrity checks', runModuleIndexIntegrityChecks],
], { timeoutMs: 60000 });
