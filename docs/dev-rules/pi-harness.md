# Pi Harness 集成红线

> **读取时机**：修改 Pi harness 集成、权限/配置/system prompt 桥接之前
> **适用路径**：`packages/maker-core/src/agents/pi/**`、`packages/maker-pi-manager/**`、`apps/desktop/src/main/maker-host/**/pi*`

- Pi 原生允许的安装、更新、扩展加载与 Agent 自助修复，Cindy 不得拒绝、停用或变为不可逆流程（Pi 原生能力非退化）；不确定、超时或遇新格式退回上游原生行为，不把 Cindy 失败伪装成上游不兼容。
- **零附加确认边界**：对 Pi 包的安装、更新、启用等操作，用户发出的完整确定性命令或精确点击即授权，不再叠加二次确认（仅限同一已验证身份/任务/安装，不继承给共享访客、非绑定用户 IM 参与者或被替换的插件实例；插件更新扩大权限等其他能力仍按各自规则确认）。
- Pi 的长期记忆沿用 Cindy 记忆开关。压缩摘要不再写入长期记忆，旧 `digest` 数据仍可清空，见 [Cindy 记忆](../product-rules/cindy-memory.md) §5–6。
- **任务进度**：普通任务可调用 Cindy 提供的 `update_plan`，同名 Pi 扩展保留原工具和审批。原生计划开始执行后以 `plan-todos` 挂件为准，首个未勾选步骤显示为进行中。两条路径复用现有计划卡片，同一轮更新同一条记录。取消时保留历史勾选状态，恢复会话时等待 Pi 在当前轮次重新报告进度。
- **请求超时与体积限制**：只有请求超时、没有任何流式输出且本次用量全为 0 时，才在 `auto_retry_start` 通过原生 `abort_retry` 停止重试，并报告 `pi-request-timeout`。502、503、504、连接重置和已有部分输出的超时保留 Pi 的原生重试。本地派发前拒绝的超大请求报告 `request-too-large`，也不重发同一请求。
