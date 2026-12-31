import { test } from 'node:test';
import { runDualDeviceBrowserChecks } from './browser-dual.mjs';

test('dual-device browser checks (desktop + mobile touch)', { timeout: 240000 }, async (t) => {
  await runDualDeviceBrowserChecks({ optional: false, t });
});
