/**
 * Kim OS 统一前端主应用单一入口（web/src/app/index.jsx -> public/bundles/dsh-app.js）
 * 聚合全部引擎层、React 视图层与主启动编排，由单次 Vite 构建完成压缩与去重；
 * 重型扩展（设置中心 / Office / 收藏夹 / 媒体预览 / 文件选择器 / 旁路）保持按需懒加载（首屏 0 KB）。
 */
import '../engine/core.js';
import '../engine/prefs-layout.js';
import '../engine/prefs-sync.js';
import '../engine/tooltip.js';
import './bridge-core.js';
import '../engine/clipboard.js';
import '../engine/feedback.js';
import '../engine/icons-catalog.js';
import '../engine/i18n.js';
import '../features/ctx-popover.jsx';
import '../islands/model-pickers.jsx';
import '../engine/ui-primitives.js';
import '../engine/touch.js';
import '../engine/resizable.js';
import '../engine/markdown.js';
import '../features/drafts-relay.jsx';
import '../features/sidebar.jsx';
import '../features/history-window.js';
import '../features/session-controller.js';
import '../engine/thought-translate.js';
import '../features/turn-outline.jsx';
import '../features/turn-render.jsx';
import '../features/turn-summary.jsx';
import '../features/tools-render.jsx';
import '../features/tools-ask.jsx';
import '../features/turn-metrics.js';
import '../features/lazy-stubs.js';
import '../engine/composer-editor.js';
import '../features/composer-attachments.jsx';
import '../features/composer.jsx';
import './global-bridge.js';
import '../islands/composer-bars/index.jsx';
import '../engine/layout-drawers.js';
import '../features/subagents.jsx';
import '../features/screenshot-capture.jsx';
import '../features/lan-kvm-prompt.jsx';
import './boot.jsx';
import '../engine/shortcuts-restart.js';
import '../engine/page-menu.js';
