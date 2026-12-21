# Pi Harness 集成红线

> **读取时机**：修改 Pi harness 集成、权限/配置/system prompt 桥接之前
> **适用路径**：`packages/maker-core/src/agents/pi/**`、`packages/maker-pi-manager/**`、`apps/desktop/src/main/maker-host/**/pi*`

- Pi 原生允许的安装、更新、扩展加载与 Agent 自助修复，Cindy 不得拒绝、停用或变为不可逆流程（Pi 原生能力非退化）；不确定、超时或遇新格式退回上游原生行为，不把 Cindy 失败伪装成上游不兼容。
- **零附加确认边界**：对 Pi 包的安装、更新、启用等操作，用户发出的完整确定性命令或精确点击即授权，不再叠加二次确认（仅限同一已验证身份/任务/安装，不继承给共享访客、非绑定用户 IM 参与者或被替换的插件实例；插件更新扩大权限等其他能力仍按各自规则确认）。
- Pi 的长期记忆沿用 Cindy 记忆开关。压缩摘要不再写入长期记忆，旧 `digest` 数据仍可清空，见 [Cindy 记忆](../product-rules/cindy-memory.md) §5–6。
- **任务进度**：普通任务可调用 Cindy 提供的 `update_plan`，同名 Pi 扩展保留原工具和审批。原生计划开始执行后以 `plan-todos` 挂件为准，首个未勾选步骤显示为进行中。两条路径复用现有计划卡片，同一轮更新同一条记录。取消时保留历史勾选状态，恢复会话时等待 Pi 在当前轮次重新报告进度。
- Pi 的 Cindy MCP 网关接受 `{server, tool, args?: object}`，不推断平铺字段、`arguments` 别名或 JSON 字符串。
  仅当所选普通 MCP 工具的 schema 明确声明非空根级 `required` 时，省略 `args` 才因缺参在审批和 `tools/call` 前被拒绝；
  无参工具仍可省略并发送 `{}`。规范的参数对象不改写，仍由工具校验；`cindy/ghost_*` 保留缺失字段提示。
  Ask／Auto 未审批的调用即使在发现或重连后变得可解析也必须以新的调用 ID 再发；Full access 不新增审批门。
  回归见 [桥接测试](../../packages/maker-core/src/agents/pi/__tests__/pi-mcp-bridge.integration.test.ts) 与
  [网关测试](../../packages/maker-core/src/agents/pi/__tests__/pi-mcp-client.test.ts)。
