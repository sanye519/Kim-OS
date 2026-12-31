---
name: google-flow
description: 需要调用内嵌 Google Flow 生图（Nano Banana / Imagen）或生视频（Veo / Omni）时按需使用。
---

# Google Flow 直调

这些工具由 `agy-ask` 桥接提供，在不同内核里的真实名称与加载方式不同（下面示例中的 `flow_generate` / `flow_status` / `flow_inspect` 均代指你环境里实际可用的对应工具名）：

- **已在当前工具列表中（预载内核）**：直接调用列表里的真实名称（常见为 `mcp__agy-ask__flow_generate`、`mcp_agy-ask_flow_generate` 等带前缀名称，或部分环境的直出 `flow_generate`），无需先搜索。
- **按需延迟加载内核（当前工具列表里看不到它）**：先用网关 `mcp_tool_search` 查参数再用 `mcp_tool_call` 调（若内核自带 `tool_search` 也可先搜 `flow_generate` / `flow_status` / `flow_inspect` 加载后调用）。**禁止对未加载的裸工具名直接反复硬调重试。**

1. **直接生成**：确认工具已可用后调 `flow_generate({ mode, prompt, aspect_ratio, resolution, model, count, reference_images, output_dir, output_name })`，成品会自动下载并保存到当前工作区（默认 `flow-outputs/`）。
   - `mode`：`image` 或 `video`；`count` 默认 `1`（省积分），非明确需要勿开多份。
   - 需要高清图传 `resolution: "2k"` 或 `"4k"`；参考图传工作区内路径（最多 4 张）。
2. **慢任务分段取回**：慢视频或高分辨率生图可传 `wait: false` 立刻拿 `job_id`，或等首次返回 `status="running"` 后用 `flow_status({ job_id, wait: true })` 分段等待取回 `savedFiles`，期间用 `notify_user` 报进展。
3. **探测与取消**：仅需排查登录/页面状态时调 `flow_inspect({ probe: true })`；卡住需中止时调 `flow_status({ job_id, cancel: true })`。
4. **严禁绕路**：遇到未登录或人机验证时交由用户在自动弹出的窗口中处理；**禁止改用 `chrome-devtools` 绕路，也不要在任务运行中盲目重复提交扣多份积分**。
