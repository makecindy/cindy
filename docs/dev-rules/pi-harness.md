# Pi Harness 集成红线

> **读取时机**：修改 Pi harness 集成、权限/配置/system prompt 桥接之前
> **适用路径**：`packages/maker-core/src/agents/pi/**`、`packages/maker-pi-manager/**`、`apps/desktop/src/main/maker-host/**/pi*`

- Pi 原生允许的安装、更新、扩展加载与 Agent 自助修复，Cindy 不得拒绝、停用或变为不可逆流程（Pi 原生能力非退化）；不确定、超时或遇新格式退回上游原生行为，不把 Cindy 失败伪装成上游不兼容。
- **零附加确认边界**：对 Pi 包的安装、更新、启用等操作，用户发出的完整确定性命令或精确点击即授权，不再叠加二次确认（仅限同一已验证身份/任务/安装，不继承给共享访客、非绑定用户 IM 参与者或被替换的插件实例；插件更新扩大权限等其他能力仍按各自规则确认）。
- **用户扩展配置投影**：会话 `configHome` 每次启动都是随机的隔离目录，扩展自带的配置文件（例如 pi-web-access 的 `web-search.json`）没有跨任务的稳定落点；本地普通任务启动时把稳定根 `<agentHome>/config-overlay/` 里扁平、`*.json`、非保留名的普通文件复制进本次 `configHome`（0o600，复制内容、不建指向用户文件的可写链接）。只收惰性配置：`settings.json`／`models.json`／`auth.json`／`mcp.json`、`pi-cache-compatibility.json`、`SYSTEM.md`／`APPEND_SYSTEM.md`、上下文约定文件、`internal-extensions`、`extensions`、`skills`、`prompts`、`themes`、`sessions`、`runtime` 等保留名一律拒绝并记录原因 —— 投影它们会绕过 Cindy 的配置生成、凭证、MCP 审批与 skill／扩展装配边界；投影失败（目录不可读、单文件超 256 KiB、超过 32 个文件、JSON 非法、写盘失败）不阻断启动，只回报被拒文件名与原因。**单向快照、不写回**：写回等于给 Full access 会话一条把模型写的配置持久进用户 agent home 的通道，宁可让扩展的会话内改动随 `configHome` 清扫消失；远端、Bot 与受邀者会话不投影，内建子代理沿用父任务的启动快照。实现见 `packages/maker-core/src/agents/pi/config-overlay.ts`。
- Pi 的长期记忆沿用 Cindy 记忆开关。压缩摘要不再写入长期记忆，旧 `digest` 数据仍可清空，见 [Cindy 记忆](../product-rules/cindy-memory.md) §5–6。
- **任务进度**：普通任务可调用 Cindy 提供的 `update_plan`，同名 Pi 扩展保留原工具和审批。原生计划开始执行后以 `plan-todos` 挂件为准，首个未勾选步骤显示为进行中。两条路径复用现有计划卡片，同一轮更新同一条记录。取消时保留历史勾选状态，恢复会话时等待 Pi 在当前轮次重新报告进度。
