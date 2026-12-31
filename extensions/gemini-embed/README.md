# Gemini & Google Flow 内嵌扩展

用于在 Kim OS 中央弹窗里直接内嵌显示 **Gemini 官网**（`gemini.google.com`）与 **Google Flow**（`flow.google.com` / `labs.google` / `flow.google`）。页面内容直接来自 Google，不使用截图、远程视频或远程操控通道。

## 手动安装

1. 用 Edge 或 Chrome 打开扩展管理页。
2. 开启“开发人员模式”。
3. 选择“加载解压缩的扩展”，选择本目录。
4. 刷新工作台页面：
   - 按 **`Shift+E`** 或在右侧面板点击 **Gemini 网页版**，可在中央弹窗中打开 **Gemini 网页版**（后台预加载 + 30 分钟保活缓存）。
   - 按 **`Shift+R`** 或在右侧面板点击 **Google Flow**，可在独立弹窗中开关 **Google Flow**（收起时离屏保尺寸冷冻媒体与动效、记忆上次项目 URL，再开秒醒；右键右侧栏按钮可刷新或释放内存）。
   - 按 **`Shift+W`** 开关输入框上方状态胶囊中的额度面板；按 `Esc` 或点击弹窗外空白处均可收起弹窗。
   - 内嵌页面会跟随 Kim OS 工作台的明暗主题并精简与核心工作流无关的入口。扩展默认监听本地 `7791` 端口，如修改了 `AGY_ACP_PORT` 或需要通过自有反向代理域名访问，可在 `manifest.json`、`background.js`、`shared.js`、`auth-guard.js` 与 `rules.json` 中同步补充对应地址。

Gemini 与 Google Flow 均复用当前浏览器里的 Google 登录状态，不会强迫使用 CLI 的授权账号。CLI 的模型授权与网页端登录是两回事；如果当前浏览器尚未登录，请先在该浏览器完成一次 Google 登录，再回到工作台使用内嵌页面。若在弹窗内点击切换 Google 账号或触发 Google 403 拦截，扩展（`v1.9.8+`）会自动拉起独立登录/切号小窗，切完关闭窗口后自动刷新内嵌页面；也可以在右侧栏对应入口按钮上右键直接选择「切换 Google 账号」。

扩展会自动为工作台与 Gemini / Flow 设置第三方 Cookie 例外。如果 Edge 中仍显示“登录”，请打开 `edge://settings/privacy/trackingPreventionExceptions`，点击“添加站点”，加入当前工作台域名（例如 `https://your-domain.example.com`），然后刷新工作台。这是一项一次性的浏览器设置。
