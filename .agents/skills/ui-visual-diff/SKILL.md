---
name: ui-visual-diff
description: 修改网页界面、样式或前端布局时使用：改前自动/手动抓拍快照，改完生成「改前 vs 改后」左右对比拼图并直接贴进回复方便验收。
---

# UI 改前 / 改后自动对比图工作流

## 1. 何时使用

- 仅当本次任务修改了**可见的网页界面、样式或组件布局**（如 `.css` / `.scss` / `.html` / `.jsx` / `.tsx` / `public/*.js` / Vue 页面），且本机有可访问的本地预览地址时使用。
- 纯后端、脚本、配置或普通问答任务**不要**调用，保持零开销。

## 2. 自动抓拍如何触发

- **官方 `agy` 内核**：`PreToolUse` 钩子 `agy-ui-visual-diff` 会在第一次编辑前端界面文件前，自动探测本地服务并拍下原始「改前」快照并注入提醒。
- **Kimi Code 内核（第三方模型）**：网关自动在隔离 `config.toml` 中注入同款 `--kimi` 兼容 `PreToolUse` 钩子，同样在写入前端界面文件前自动拍下改前快照并注入提醒，无需手动提前拍。
- **自动还原现场**：无头浏览器会自动打开 `--session` 对应的当前对话（未指定时回退到最近活跃会话），并按改动文件自动匹配交互场景、只截取目标元素的局部高清图，避免只拍空白新会话主界面。
- 默认预览地址为 `http://127.0.0.1:${AGY_ACP_PORT:-7791}/`；如走自定义地址或开发端口，可设 `AGY_UI_DIFF_URL`，或在首次改代码前手动执行：
  ```bash
  node tools/ui-visual-diff.mjs before --url <预览地址> --session <会话标识> --target <改动文件路径> [--scenario <场景>] [--selector <CSS选择器>] [--mobile]
  ```
- 截图复用本机 Chrome / Edge 无头渲染（CDP 等待加载完成再截），同一会话 20 分钟内复用改前图。

## 3. 改完拼图并贴进最终回复

- 全部 UI 修改与刷新生效后，执行：
  ```bash
  node tools/ui-visual-diff.mjs after --session <会话标识>
  ```
  （若改前未自动拍到，可加 `--url <预览地址>` 直接拍改后图；用 `status --session <会话标识>` 可查是否已有改前记录）。
- 常用内置场景与识别规则（工具已按 `web/src/`、`public/apps/` 与 `public/styles/` 路径自动推断场景，也可显式传 `--scenario` / `--selector` 覆盖）：
  - `--scenario ideas` / `ideas-history`：收藏夹浮层（`#ideasPopover`）或收藏夹历史记录视图（对应 `web/src/islands/ideas.jsx`、`public/apps/dsh-ideas.js`）
  - `--scenario models`：模型切换弹窗（`.model-modal-dlg`，对应 `web/src/islands/model-pickers.jsx`）
  - `--scenario selection`：正文划词工具条（`.quote-float-bar`，对应 `web/src/islands/search-quote/`）
  - `--scenario settings --tab general|account|agent|providers|shortcuts|plugins|archived`：设置弹窗指定页签（`#settings`，对应 `web/src/islands/settings/`、`public/dsh-settings.js`）
  - `--scenario sidebar` / `right-panel` / `page-menu` / `composer-menu` / `office` / `file-picker` / `usage`：对应侧边栏、右侧面板、主界面/输入框右键菜单、Office 编辑弹窗、文件选择弹窗与额度面板
- 若改动藏在其他弹窗、页签或手机端布局中，请显式传参覆盖：`--scenario custom --selector "#你的浮层ID" --mobile`（手机视口 390×844）。
- **检查 JSON 输出**：
  - 若返回 `identical: true` 或 `warning` 提示「画面差异小于 0.15%」，说明没截到改动区域，**不要**把无差异图贴给用户；请补充 `--scenario` / `--selector` 后重拍。
  - 正常时取出 `diffPath`（例如 `C:/Users/.../diff-xxx.png`），在最终回复里直接用标准 Markdown 图片语法贴出：
    ```markdown
    ![界面改前与改后对比](file:///C:/Users/.../diff-xxx.png)
    ```
- Kim OS 工作台会自动内联渲染该对比图，用户点图即可放大细节验收。
