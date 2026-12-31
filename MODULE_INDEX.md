# MODULE_INDEX

> 规范：本文件仅做一级和二级功能/模块的地址索引，不允许做任何注释解释。

## 1. 网关与基础设施

| 二级功能 | 索引路径 |
| --- | --- |
| 网关主入口 | [server.mjs](./server.mjs)、[lib/load-env.mjs](./lib/load-env.mjs) |
| 安装与自守护脚本 | [setup.ps1](./setup.ps1)、[setup.sh](./setup.sh)、[run.ps1](./run.ps1)、[run.sh](./run.sh) |
| 应用上下文与领域契约 | [lib/app-context.mjs](./lib/app-context.mjs)、[lib/contracts.mjs](./lib/contracts.mjs) |
| 静态托管与安全头 | [lib/static-server.mjs](./lib/static-server.mjs) |
| 设置与密钥存储 | [lib/keystore-settings.mjs](./lib/keystore-settings.mjs)、[tools/agy-cred-read.ps1](./tools/agy-cred-read.ps1)、[tools/agy-cred-write.ps1](./tools/agy-cred-write.ps1)、[tools/agy-cred-delete.ps1](./tools/agy-cred-delete.ps1) |
| 代理与上游 HTTP | [lib/proxy-http.mjs](./lib/proxy-http.mjs)、[lib/http-router.mjs](./lib/http-router.mjs)、[lib/internal-client.mjs](./lib/internal-client.mjs)、[lib/util.mjs](./lib/util.mjs) |
| 扩展注册表 | [lib/extension-registry.mjs](./lib/extension-registry.mjs)、[lib/optional-modules.mjs](./lib/optional-modules.mjs) |

## 2. 执行内核与会话引擎

| 二级功能 | 索引路径 |
| --- | --- |
| 内核适配器注册 | [lib/runtime-adapter.mjs](./lib/runtime-adapter.mjs)、[lib/drivers/index.mjs](./lib/drivers/index.mjs)、[lib/drivers/agy.mjs](./lib/drivers/agy.mjs)、[lib/drivers/kimi.mjs](./lib/drivers/kimi.mjs) |
| 内核画像与路径探测 | [lib/harness.mjs](./lib/harness.mjs) |
| Kimi Code 隔离配置与用量同步 | [lib/kimi-config.mjs](./lib/kimi-config.mjs) |
| 统一交互提问调度 | [lib/session-ask.mjs](./lib/session-ask.mjs) |
| ACP 进程与会话绑定 | [lib/acp-runtime.mjs](./lib/acp-runtime.mjs)、[lib/acp-process-pool.mjs](./lib/acp-process-pool.mjs) |
| PowerShell 7 命令执行适配 | [lib/pwsh-shell.mjs](./lib/pwsh-shell.mjs)、[tools/powershell-pwsh-shim.cs](./tools/powershell-pwsh-shim.cs) |
| ACP 回合执行与续跑 | [lib/acp-turn-helpers.mjs](./lib/acp-turn-helpers.mjs)、[lib/acp-turn-runner.mjs](./lib/acp-turn-runner.mjs)、[lib/acp-turn-goal-steer.mjs](./lib/acp-turn-goal-steer.mjs)、[lib/acp-turn-finalize.mjs](./lib/acp-turn-finalize.mjs) |
| 事件归并与遥测 | [lib/acp-events.mjs](./lib/acp-events.mjs)、[lib/acp-telemetry.mjs](./lib/acp-telemetry.mjs)、[lib/acp-permissions.mjs](./lib/acp-permissions.mjs) |
| 会话存储与检索 | [lib/session-store.mjs](./lib/session-store.mjs)、[lib/session-search.mjs](./lib/session-search.mjs)、[lib/session-history.mjs](./lib/session-history.mjs) |
| 上下文压缩 | [lib/compaction-engine.mjs](./lib/compaction-engine.mjs)、[lib/cli-context-ledger.mjs](./lib/cli-context-ledger.mjs) |
| 回合文件检查点 | [lib/turn-checkpoint.mjs](./lib/turn-checkpoint.mjs)、[lib/turn-checkpoint-analyzer.mjs](./lib/turn-checkpoint-analyzer.mjs)、[lib/line-diff.mjs](./lib/line-diff.mjs) |
| Git 分支工作树 | [lib/git-worktree.mjs](./lib/git-worktree.mjs) |
| 子代理调度 | [lib/subagent-runtime.mjs](./lib/subagent-runtime.mjs) |

## 3. 模型、配额、MCP 与技能

| 二级功能 | 索引路径 |
| --- | --- |
| 思考档位统一策略 | [lib/effort-policy.mjs](./lib/effort-policy.mjs) |
| 模型目录与映射 | [lib/model-catalog.mjs](./lib/model-catalog.mjs) |
| Token 用量账本 | [lib/token-ledger.mjs](./lib/token-ledger.mjs) |
| 配额与账号同步 | [lib/quota.mjs](./lib/quota.mjs)、[lib/quota-google.mjs](./lib/quota-google.mjs)、[lib/quota-providers.mjs](./lib/quota-providers.mjs)、[lib/quota-opendesign.mjs](./lib/quota-opendesign.mjs)、[lib/agy-oauth.mjs](./lib/agy-oauth.mjs) |
| 提示词与 MCP 装配 | [lib/prompt-mcp-builder.mjs](./lib/prompt-mcp-builder.mjs)、[lib/tool-schemas.mjs](./lib/tool-schemas.mjs) |
| 项目工程规范 | [AGENTS.md](./AGENTS.md) |
| 内置 MCP 工具注册 | [lib/mcp-builtin-tools.mjs](./lib/mcp-builtin-tools.mjs) |
| 交互式 MCP | [ask-mcp.mjs](./ask-mcp.mjs) |
| 技能发现与管理 | [lib/skills.mjs](./lib/skills.mjs)、[tools/agy-skill-hooks.mjs](./tools/agy-skill-hooks.mjs) |

## 4. 后台路由与重功能扩展

| 二级功能 | 索引路径 |
| --- | --- |
| 会话主路由 | [lib/routes-sessions.mjs](./lib/routes-sessions.mjs)、[lib/routes-session-actions.mjs](./lib/routes-session-actions.mjs)、[lib/session-revert.mjs](./lib/session-revert.mjs) |
| 内部回调路由 | [lib/routes-internal.mjs](./lib/routes-internal.mjs) |
| 工作区管理路由 | [lib/routes-workspaces.mjs](./lib/routes-workspaces.mjs) |
| 系统管理路由 | [lib/routes-admin.mjs](./lib/routes-admin.mjs)、[lib/routes-admin-plugins.mjs](./lib/routes-admin-plugins.mjs)、[lib/routes-admin-auth.mjs](./lib/routes-admin-auth.mjs)、[lib/btw-service.mjs](./lib/btw-service.mjs)、[lib/hooks-sidecars.mjs](./lib/hooks-sidecars.mjs) |
| 文件与附件路由 | [lib/routes-fs-attachments.mjs](./lib/routes-fs-attachments.mjs)、[lib/fs-attachment-utils.mjs](./lib/fs-attachment-utils.mjs)、[lib/document-preview.mjs](./lib/document-preview.mjs) |
| 扩展总注册入口 | [lib/extensions/index.mjs](./lib/extensions/index.mjs) |
| 离线翻译扩展 | [lib/extensions/translate-ext.mjs](./lib/extensions/translate-ext.mjs)、[lib/translate.mjs](./lib/translate.mjs)、[translate-server.py](./translate-server.py) |
| Gemini 与 Flow 内嵌扩展 | [lib/extensions/flow-browser-ext.mjs](./lib/extensions/flow-browser-ext.mjs)、[lib/apps/bridges/bridge-core.mjs](./lib/apps/bridges/bridge-core.mjs)、[lib/apps/bridges/flow-bridge.mjs](./lib/apps/bridges/flow-bridge.mjs)、[lib/apps/bridges/gemini-bridge.mjs](./lib/apps/bridges/gemini-bridge.mjs)、[extensions/gemini-embed/](./extensions/gemini-embed/) |
| AI 托管浏览器投屏扩展 | [lib/extensions/browser-live-ext.mjs](./lib/extensions/browser-live-ext.mjs)、[lib/apps/bridges/cdp-browser.mjs](./lib/apps/bridges/cdp-browser.mjs)、[lib/routes-browser.mjs](./lib/routes-browser.mjs) |
| Gitee 仓库与同步扩展 | [lib/extensions/gitee-ext.mjs](./lib/extensions/gitee-ext.mjs)、[lib/gitee.mjs](./lib/gitee.mjs)、[lib/gitee-sync.mjs](./lib/gitee-sync.mjs)、[lib/gitee-sync-extensions.mjs](./lib/gitee-sync-extensions.mjs)、[lib/gitee-sync-peers.mjs](./lib/gitee-sync-peers.mjs)、[lib/profile-sync.mjs](./lib/profile-sync.mjs) |
| 收藏夹扩展 | [lib/extensions/ideas-ext.mjs](./lib/extensions/ideas-ext.mjs)、[lib/apps/ideas/ideas.mjs](./lib/apps/ideas/ideas.mjs) |
| Office 文档套件扩展 | [lib/extensions/office-suite-ext.mjs](./lib/extensions/office-suite-ext.mjs)、[lib/apps/office/office-suite.mjs](./lib/apps/office/office-suite.mjs)、[lib/routes-office.mjs](./lib/routes-office.mjs)、[presets/office-templates/](./presets/office-templates/) |
| 局域网无界键鼠扩展 | [lib/extensions/lan-kvm-ext.mjs](./lib/extensions/lan-kvm-ext.mjs)、[lib/apps/lan-kvm/lan-kvm.mjs](./lib/apps/lan-kvm/lan-kvm.mjs)、[tools/lan-kvm-agent.cs](./tools/lan-kvm-agent.cs) |
| 桌面截屏助手扩展 | [lib/extensions/screenshot-ext.mjs](./lib/extensions/screenshot-ext.mjs)、[lib/apps/screenshot/screenshot.mjs](./lib/apps/screenshot/screenshot.mjs)、[tools/screenshot-agent.cs](./tools/screenshot-agent.cs)、[tools/screenshot-ocr.cs](./tools/screenshot-ocr.cs)、[tools/screenshot-agent.swift](./tools/screenshot-agent.swift)、[tools/screenshot-ocr.swift](./tools/screenshot-ocr.swift) |

## 5. 前端工作台与样式

| 二级功能 | 索引路径 |
| --- | --- |
| 共享底层内核 | [public/shared/00-format-catalog.js](./public/shared/00-format-catalog.js)、[public/shared/10-api-client.js](./public/shared/10-api-client.js)、[public/shared/20-stream-store.js](./public/shared/20-stream-store.js)、[public/shared/30-line-diff.js](./public/shared/30-line-diff.js)、[public/bundles/agy-react-runtime.js](./public/bundles/agy-react-runtime.js)、[public/bundles/dsh-app.js](./public/bundles/dsh-app.js)、[web/scripts/build-islands.mjs](./web/scripts/build-islands.mjs)、[web/src/runtime.jsx](./web/src/runtime.jsx)、[web/src/app/index.jsx](./web/src/app/index.jsx)、[web/src/app/bridge-core.js](./web/src/app/bridge-core.js)、[web/src/app/global-bridge.js](./web/src/app/global-bridge.js)、[web/src/app/boot.jsx](./web/src/app/boot.jsx)、[web/src/shared/icons.jsx](./web/src/shared/icons.jsx)、[web/src/shared/select-picker.jsx](./web/src/shared/select-picker.jsx)、[web/src/shared/hosts.js](./web/src/shared/hosts.js)、[web/src/shared/stores.js](./web/src/shared/stores.js) |
| 页面骨架与主入口 | [public/dsh.html](./public/dsh.html)、[public/dsh-settings.js](./public/dsh-settings.js)、[web/src/engine/core.js](./web/src/engine/core.js)、[web/src/engine/prefs-layout.js](./web/src/engine/prefs-layout.js)、[web/src/engine/prefs-sync.js](./web/src/engine/prefs-sync.js)、[web/src/engine/tooltip.js](./web/src/engine/tooltip.js)、[web/src/engine/clipboard.js](./web/src/engine/clipboard.js)、[web/src/engine/feedback.js](./web/src/engine/feedback.js)、[web/src/engine/i18n.js](./web/src/engine/i18n.js)、[web/src/features/lazy-stubs.js](./web/src/features/lazy-stubs.js)、[web/src/features/ctx-popover.jsx](./web/src/features/ctx-popover.jsx)、[web/src/islands/model-pickers.jsx](./web/src/islands/model-pickers.jsx)、[web/src/engine/shortcuts-restart.js](./web/src/engine/shortcuts-restart.js)、[web/src/engine/page-menu.js](./web/src/engine/page-menu.js) |
| 设计令牌与样式模块 | [public/assets/fonts/fonts-noto-sc.css](./public/assets/fonts/fonts-noto-sc.css)、[public/styles/00-tokens.css](./public/styles/00-tokens.css)、[public/styles/01-primitives.css](./public/styles/01-primitives.css)、[public/styles/10-layout-sidebar.css](./public/styles/10-layout-sidebar.css)、[public/styles/20-right-panel.css](./public/styles/20-right-panel.css)、[public/styles/30-chat-composer.css](./public/styles/30-chat-composer.css)、[public/styles/35-composer-widgets.css](./public/styles/35-composer-widgets.css)、[public/styles/40-overlays-modals.css](./public/styles/40-overlays-modals.css)、[public/styles/42-ideas-capsules.css](./public/styles/42-ideas-capsules.css)、[public/styles/44-demo-filepicker.css](./public/styles/44-demo-filepicker.css)、[public/styles/50-settings-dark.css](./public/styles/50-settings-dark.css)、[public/styles/60-quota-telemetry.css](./public/styles/60-quota-telemetry.css)、[public/styles/70-motion-search.css](./public/styles/70-motion-search.css)、[public/styles/80-auth-video.css](./public/styles/80-auth-video.css)、[public/styles/86-office-suite.css](./public/styles/86-office-suite.css) |
| 控件库与图标 | [web/src/engine/ui-primitives.js](./web/src/engine/ui-primitives.js)、[web/src/engine/touch.js](./web/src/engine/touch.js)、[web/src/engine/resizable.js](./web/src/engine/resizable.js)、[web/src/engine/icons-catalog.js](./web/src/engine/icons-catalog.js) |
| 左侧边栏与会话列表 | [web/src/features/sidebar.jsx](./web/src/features/sidebar.jsx)、[web/src/features/history-window.js](./web/src/features/history-window.js)、[web/src/features/session-controller.js](./web/src/features/session-controller.js)、[public/apps/dsh-sidebar-dialogs.js](./public/apps/dsh-sidebar-dialogs.js)、[web/src/islands/sidebar-dialogs-entry.jsx](./web/src/islands/sidebar-dialogs-entry.jsx)、[web/src/islands/sidebar-dialogs.jsx](./web/src/islands/sidebar-dialogs.jsx)、[web/src/features/worktree.jsx](./web/src/features/worktree.jsx) |
| 对话渲染与工具交互 | [web/src/features/turn-render.jsx](./web/src/features/turn-render.jsx)、[web/src/features/turn-render-user.jsx](./web/src/features/turn-render-user.jsx)、[web/src/features/turn-summary.jsx](./web/src/features/turn-summary.jsx)、[web/src/engine/thought-translate.js](./web/src/engine/thought-translate.js)、[web/src/features/turn-outline.jsx](./web/src/features/turn-outline.jsx)、[web/src/features/tools-render.jsx](./web/src/features/tools-render.jsx)、[web/src/features/tools-ask.jsx](./web/src/features/tools-ask.jsx)、[web/src/features/turn-metrics.js](./web/src/features/turn-metrics.js)、[public/apps/dsh-review.js](./public/apps/dsh-review.js)、[web/src/islands/review-annotations.jsx](./web/src/islands/review-annotations.jsx)、[web/src/engine/markdown.js](./web/src/engine/markdown.js) |
| 输入框与媒体预览 | [web/src/features/drafts-relay.jsx](./web/src/features/drafts-relay.jsx)、[web/src/engine/composer-editor.js](./web/src/engine/composer-editor.js)、[web/src/features/composer-attachments.jsx](./web/src/features/composer-attachments.jsx)、[web/src/features/composer-att-drag.js](./web/src/features/composer-att-drag.js)、[web/src/features/composer-att-clipboard.js](./web/src/features/composer-att-clipboard.js)、[web/src/features/composer.jsx](./web/src/features/composer.jsx)、[public/apps/dsh-composer-menu.js](./public/apps/dsh-composer-menu.js)、[web/src/features/composer-menu.jsx](./web/src/features/composer-menu.jsx)、[web/src/features/composer-prompts.jsx](./web/src/features/composer-prompts.jsx)、[public/apps/dsh-file-picker.js](./public/apps/dsh-file-picker.js)、[web/src/islands/file-picker.jsx](./web/src/islands/file-picker.jsx)、[web/src/islands/composer-bars/index.jsx](./web/src/islands/composer-bars/index.jsx)、[web/src/islands/composer-bars/bars.jsx](./web/src/islands/composer-bars/bars.jsx)、[public/apps/dsh-media-preview.js](./public/apps/dsh-media-preview.js)、[web/src/islands/media-preview/index.jsx](./web/src/islands/media-preview/index.jsx)、[web/src/islands/media-preview/lightbox.jsx](./web/src/islands/media-preview/lightbox.jsx)、[web/src/islands/media-preview/doc-helpers.js](./web/src/islands/media-preview/doc-helpers.js) |
| 右侧面板与子代理 | [public/apps/dsh-right-panel.js](./public/apps/dsh-right-panel.js)、[web/src/islands/right-panel/index.jsx](./web/src/islands/right-panel/index.jsx)、[web/src/islands/right-panel/components.jsx](./web/src/islands/right-panel/components.jsx)、[web/src/engine/layout-drawers.js](./web/src/engine/layout-drawers.js)、[web/src/features/subagents.jsx](./web/src/features/subagents.jsx)、[web/src/features/composer-bar-menu.js](./web/src/features/composer-bar-menu.js)、[public/apps/dsh-btw.js](./public/apps/dsh-btw.js)、[web/src/islands/btw.jsx](./web/src/islands/btw.jsx) |
| 账户与配额面板 | [public/apps/dsh-quota.js](./public/apps/dsh-quota.js)、[web/src/islands/quota/index.jsx](./web/src/islands/quota/index.jsx)、[web/src/islands/quota/quota-cards.jsx](./web/src/islands/quota/quota-cards.jsx)、[public/apps/dsh-token-dashboard.js](./public/apps/dsh-token-dashboard.js)、[web/src/islands/quota/token-dashboard-entry.jsx](./web/src/islands/quota/token-dashboard-entry.jsx)、[web/src/islands/quota/token-dashboard.jsx](./web/src/islands/quota/token-dashboard.jsx)、[web/src/islands/quota/helpers.js](./web/src/islands/quota/helpers.js) |
| 搜索与引用 | [public/apps/dsh-search-quote.js](./public/apps/dsh-search-quote.js)、[web/src/islands/search-quote/index.jsx](./web/src/islands/search-quote/index.jsx)、[web/src/islands/search-quote/selection.jsx](./web/src/islands/search-quote/selection.jsx) |
| 收藏夹面板 | [public/apps/dsh-ideas.js](./public/apps/dsh-ideas.js)、[web/src/islands/ideas.jsx](./web/src/islands/ideas.jsx)、[web/src/islands/ideas-helpers.js](./web/src/islands/ideas-helpers.js)、[web/src/islands/ideas-store.js](./web/src/islands/ideas-store.js)、[web/src/islands/ideas-rows.jsx](./web/src/islands/ideas-rows.jsx)、[web/src/features/screenshot-capture.jsx](./web/src/features/screenshot-capture.jsx)、[web/src/features/lan-kvm-prompt.jsx](./web/src/features/lan-kvm-prompt.jsx) |
| 扩展前端入口 | [public/apps/dsh-embed-modals.js](./public/apps/dsh-embed-modals.js)、[web/src/features/embed-modals-entry.jsx](./web/src/features/embed-modals-entry.jsx)、[web/src/features/gemini-browser.jsx](./web/src/features/gemini-browser.jsx)、[web/src/features/flow-browser.jsx](./web/src/features/flow-browser.jsx)、[public/apps/dsh-browser-live.js](./public/apps/dsh-browser-live.js)、[web/src/features/browser-live.jsx](./web/src/features/browser-live.jsx)、[web/src/shared/browser-tool.js](./web/src/shared/browser-tool.js)、[public/apps/dsh-office.js](./public/apps/dsh-office.js)、[web/src/islands/office.jsx](./web/src/islands/office.jsx) |
| 设置页签模块 | [web/src/islands/settings/index.jsx](./web/src/islands/settings/index.jsx)、[web/src/islands/settings/primitives.jsx](./web/src/islands/settings/primitives.jsx)、[web/src/islands/settings/search.jsx](./web/src/islands/settings/search.jsx)、[web/src/islands/settings/tab-extensions.jsx](./web/src/islands/settings/tab-extensions.jsx)、[web/src/islands/settings/tab-general-account.jsx](./web/src/islands/settings/tab-general-account.jsx)、[web/src/islands/settings/tab-lan-kvm.jsx](./web/src/islands/settings/tab-lan-kvm.jsx)、[web/src/islands/settings/tab-screenshot.jsx](./web/src/islands/settings/tab-screenshot.jsx)、[web/src/islands/settings/tab-providers.jsx](./web/src/islands/settings/tab-providers.jsx) |

## 6. 自动化测试

| 二级功能 | 索引路径 |
| --- | --- |
| 测试入口与辅助 | [tests/smoke.mjs](./tests/smoke.mjs)、[tests/suites/helpers.mjs](./tests/suites/helpers.mjs)、[tests/suites/register-suite.mjs](./tests/suites/register-suite.mjs)、[tools/test-dual-device.mjs](./tools/test-dual-device.mjs) |
| UI 视觉对比工具 | [tools/ui-visual-diff.mjs](./tools/ui-visual-diff.mjs)、[tools/ui-visual-diff-hook.mjs](./tools/ui-visual-diff-hook.mjs) |
| 静态与契约校验 | [tests/suites/static-syntax.mjs](./tests/suites/static-syntax.mjs)、[tests/suites/api-contract.mjs](./tests/suites/api-contract.mjs) |
| 核心与运行时套件 | [tests/suites/backend-core.mjs](./tests/suites/backend-core.mjs)、[tests/suites/runtime-harness.mjs](./tests/suites/runtime-harness.mjs)、[tests/suites/model-alignment.mjs](./tests/suites/model-alignment.mjs) |
| 扩展与交互套件 | [tests/suites/ext-architecture.mjs](./tests/suites/ext-architecture.mjs)、[tests/suites/ext-flow-gemini.mjs](./tests/suites/ext-flow-gemini.mjs)、[tests/suites/ext-lan-kvm.mjs](./tests/suites/ext-lan-kvm.mjs)、[tests/suites/ext-workspace.mjs](./tests/suites/ext-workspace.mjs) |
| 专项与端到端套件 | [tests/suites/e2e-live.mjs](./tests/suites/e2e-live.mjs)、[tests/suites/browser-dual.mjs](./tests/suites/browser-dual.mjs)、[tests/suites/office-suite.mjs](./tests/suites/office-suite.mjs) |
| node:test 入口（核心与运行时） | [tests/suites/static.test.mjs](./tests/suites/static.test.mjs)、[tests/suites/api-contract.test.mjs](./tests/suites/api-contract.test.mjs)、[tests/suites/backend-core.test.mjs](./tests/suites/backend-core.test.mjs)、[tests/suites/runtime-harness.test.mjs](./tests/suites/runtime-harness.test.mjs)、[tests/suites/model-alignment.test.mjs](./tests/suites/model-alignment.test.mjs) |
| node:test 入口（扩展与专项） | [tests/suites/ext-flow-gemini.test.mjs](./tests/suites/ext-flow-gemini.test.mjs)、[tests/suites/ext-architecture.test.mjs](./tests/suites/ext-architecture.test.mjs)、[tests/suites/ext-workspace.test.mjs](./tests/suites/ext-workspace.test.mjs)、[tests/suites/ext-lan-kvm.test.mjs](./tests/suites/ext-lan-kvm.test.mjs)、[tests/suites/office-suite.test.mjs](./tests/suites/office-suite.test.mjs) |
| node:test 入口（集成与浏览器） | [tests/suites/live-smoke.test.mjs](./tests/suites/live-smoke.test.mjs)、[tests/suites/security.test.mjs](./tests/suites/security.test.mjs)、[tests/suites/browser-dual.test.mjs](./tests/suites/browser-dual.test.mjs) |
