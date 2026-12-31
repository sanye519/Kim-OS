/**
 * 内置重功能扩展集合入口。
 */

import { createTranslateExtension } from './translate-ext.mjs';
import { createFlowBrowserExtension } from './flow-browser-ext.mjs';
import { createBrowserLiveExtension } from './browser-live-ext.mjs';
import { createGiteeExtension } from './gitee-ext.mjs';
import { createIdeasExtension } from './ideas-ext.mjs';
import { createLanKvmExtension } from './lan-kvm-ext.mjs';
import { createOfficeSuiteExtension } from './office-suite-ext.mjs';
import { createScreenshotExtension } from './screenshot-ext.mjs';

export function registerBuiltinExtensions(registry) {
  registry.register(createTranslateExtension());
  registry.register(createFlowBrowserExtension());
  registry.register(createBrowserLiveExtension());
  registry.register(createGiteeExtension());
  registry.register(createIdeasExtension());
  registry.register(createLanKvmExtension());
  registry.register(createOfficeSuiteExtension());
  registry.register(createScreenshotExtension());
  return registry;
}
