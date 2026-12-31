---
name: gitee-repo
description: 用户明确涉及 Gitee 仓库（看仓库/文件、Issue、PR、克隆私有仓库）时使用，凭据托管在本地服务端，全程不进模型上下文。
---

# Gitee 仓库操作

内置按需工具服务名 `gitee-repo`（懒加载）。直接 `mcp_tool_call` 调用即可，无需先 `mcp_tool_search`；**不要索要或猜测令牌**，凭据由服务端注入。

1. **确认绑定**：`gitee_repo({ action: "status" })` / `{ action: "me" }`。未配置就提示用户到「设置 → 插件选配 → Gitee 仓库与云同步 → 私人令牌」填写并验证。
2. **按需查询与操作**：`gitee_repo({ action, repo: "owner/repo", ... })`
   - 仓库：`repos`（可加 `q` 搜索）、`repo`、`branches`
   - 远程目录/文件：`tree`、`file`（可加 `ref` 指定分支）
   - Issue：`issues`、`create_issue`、`comment_issue`
   - PR：`prs`、`pr_detail`、`create_pr`（需 `title` `head` `base`）、`comment_pr`
   - 其他 v5 接口：`api`（需 `method`、`api_path`，可选 `api_query` / `api_body`；非查询类仅在用户明确要求时用）
3. **克隆私有仓库**：`gitee_clone({ repo, target_dir, branch, add_workspace })`，不会把明文凭据写进 `.git/config`；`add_workspace: true` 同时注册为工作区。

用户明确要求提交 Issue/PR 时直接执行，不做多余二次确认。
