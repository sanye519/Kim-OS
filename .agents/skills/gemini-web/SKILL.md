---
name: gemini-web
description: 需要调用内嵌 Gemini 网页版自选模型、切对话或任务/Agent 模式、调思考等级时按需使用。
---

# Gemini 网页版直调

这些工具由 `agy-ask` 桥接提供，在不同内核里的真实名称与加载方式不同（下面示例中的 `gemini_run` / `gemini_status` / `gemini_inspect` 均代指你环境里实际可用的对应工具名）：

- **已在当前工具列表中（预载内核）**：直接调用列表里的真实名称（常见为 `mcp__agy-ask__gemini_run`、`mcp_agy-ask_gemini_run` 等带前缀名称，或部分环境的直出 `gemini_run`），无需先搜索。
- **按需延迟加载内核（当前工具列表里看不到它）**：先用网关 `mcp_tool_search` 查参数再用 `mcp_tool_call` 调（若内核自带 `tool_search` 也可先搜 `gemini_run` / `gemini_status` / `gemini_inspect` 加载后调用）。**禁止对未加载的裸工具名直接反复硬调重试。**

1. **按需直发（优先）**：工具可用且已明确模式、模型或思考等级时，直接调 `gemini_run({ prompt, mode, model, thinking })`；不要先习惯性查 `gemini_status` 或 `gemini_inspect`。
   - `mode`：`chat`（对话）、`task` / `agent`（任务/Agent）。
   - `model`：支持模糊名（如 `Carbon`、`Neon`、`Helium`、`4 Carbon`、`4 Neon`、`4 Hydrogen`、`自动`、`Pro`）；若报未匹配，直接按报错附带的 `availableModels` 重试。
   - `thinking`：支持档位名或中英文（如 `max` / `最高`、`high` / `高`、`medium` / `中`、`low` / `低`、`off` / `关闭`、`auto` / `自动`）；若当前模式/模型（例如任务模式或自动模式）网页版不提供思考等级菜单，会自动沿用默认设置继续执行，无需重复报错重试。
   - 续聊传 `new_chat: false` 或带上轮返回的 `conversation_url`。
2. **仅不确定选项时探测**：不知道当前账号有哪些模型或思考档位时，才调一次 `gemini_inspect({ probe: true })`（默认后台静默运行，勿随意开 `show_window`）。
3. **长任务分段取回**：超过 145 秒返回 `status="running"` 属正常后台运行，用 `gemini_status({ job_id, wait: true })` 接着等并适时用 `notify_user` 报进展；要中止传 `cancel: true`。
4. **严禁绕路**：遇到未登录、人机验证或 Agent 确认按钮时，等用户处理或用 `ask_user` 确认；**禁止改用 `chrome-devtools` 操作其他浏览器窗口，也不要跑去翻扩展源码排查**。
