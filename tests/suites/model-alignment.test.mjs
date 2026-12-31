import { registerChecks } from './register-suite.mjs';
import { runModelAlignmentChecks } from './model-alignment.mjs';

registerChecks([
  ['model upstream alignment & effort policy checks', runModelAlignmentChecks],
]);
