import { registerChecks } from './register-suite.mjs';
import { runBuiltinLazyMcpAndSkillsChecks, runWorkspaceUsageAndIdeasChecks } from './ext-workspace.mjs';

registerChecks([
  ['builtin lazy MCP & skills checks', runBuiltinLazyMcpAndSkillsChecks],
  ['workspace usage, ideas & sync checks', runWorkspaceUsageAndIdeasChecks],
]);
