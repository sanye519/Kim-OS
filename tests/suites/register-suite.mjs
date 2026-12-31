import { test } from 'node:test';

// Register legacy domain check functions as isolated node:test cases inside a per-file child process
export function registerChecks(entries, { timeoutMs = 180000 } = {}) {
  for (const [name, fn] of entries) {
    test(name, { timeout: timeoutMs }, async (t) => {
      await fn(t);
    });
  }
}
