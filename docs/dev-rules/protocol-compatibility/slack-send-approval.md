# Slack 本地发帖逐次审批协商（slack-send-approval-v1）

客户端在 Slack hook 连接的 `hello.features` 声明 `HOOK_FEATURE_SLACK_SEND_APPROVAL`（`'slack-send-approval-v1'`），表明共享审批策略已对 `cindy_slack` 的 `cindy_send_message`、缺少内层工具名的 `slack_call_tool` 以及省略或未知外层工具名的调用强制启用逐次审批（`prompt-each-time`：不持久化会话级放行，每次调用均绑定具体目标会话与正文并经过当前任务权限档）。

`slack-hook-server` 仅对声明 `slack-send-approval-v1` 的连接在 `listTools` 暴露并放行 `cindy_send_message`；未声明该能力的旧客户端保持 fail-closed（既不列出也不执行，外部共享频道限制继续指引创建草稿或升级客户端）。服务端在 `welcome.features` 对称回告该标识。

两端均为 append-only 兼容变更，可任意顺序发布：旧服务端忽略新 `hello.features` 项，旧客户端不声明该标识且行为不变；双方升级后自动启用。

实现与回归：[审批策略](../../../apps/desktop/src/main/maker-host/mcp-tool-approval-policy.ts)、[审批测试](../../../apps/desktop/src/main/maker-host/__tests__/mcpToolApprovalPolicy.test.ts)、[Slack 握手](../../../apps/desktop/src/main/hook-control/manager.ts)、[握手测试](../../../apps/desktop/src/main/hook-control/__tests__/transport-manager.test.ts)、[协议定义](../../../packages/slack-hook-protocol/src/types.ts)、[协议测试](../../../packages/slack-hook-protocol/src/__tests__/protocol-tools.test.ts)。
