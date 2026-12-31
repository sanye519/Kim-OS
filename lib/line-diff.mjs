import fs from 'node:fs';
import vm from 'node:vm';

/* Thin Node ESM adapter over the single shared line-diff engine in public/shared/30-line-diff.js. */
const SHARED_DIFF_URL = new URL('../public/shared/30-line-diff.js', import.meta.url);
const ctx = vm.createContext({ globalThis: {} });
vm.runInContext(fs.readFileSync(SHARED_DIFF_URL, 'utf8'), ctx, { filename: '30-line-diff.js' });
const shared = ctx.globalThis.AgyLineDiff;

export function diffLineStats(oldText, newText) {
  const r = shared.diffLineStats(oldText, newText);
  return { added: r.added, removed: r.removed, ...(r.approximate ? { approximate: true } : {}) };
}
export function diffLineOps(oldText, newText) {
  return Array.from(shared.diffLineOps(oldText, newText), (op) => ({ type: op.type, text: op.text }));
}
export const formatUnifiedDiffHunks = (ops, context = 3) => shared.formatUnifiedDiffHunks(ops, context);
export function collapseDiffOpsToHunks(ops, context = 3) {
  return Array.from(shared.collapseDiffOpsToHunks(ops, context), (op) => ({ type: op.type, text: op.text }));
}
