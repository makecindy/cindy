# 伙伴工具装配

> **读取时机**：修改伙伴的 MCP 挂载、工具权限、Codex 能力路由或 IM 连接之前
> **适用路径**：`packages/maker-core/src/agents/codex/capability-routing.ts`、`apps/desktop/src/main/maker-host/**/{botMcpCatalog,botToolsetAvailability}*`

提示词只能承诺实际挂载的能力。伙伴显式加入 `collab` 工具集时，Codex 线程按 `cindy_orca` 的实际挂载结果开放工具；未加入、目录未记录或标为不可用时不开放。权限审核、Worker 归属及远程设备检查不变，也不新增伙伴聊天的协同界面入口。

伙伴可连接多个 IM 平台。飞书／Lark 可扫码或打开授权链接建 App；企业微信可扫码建智能机器人，也可手填 Bot ID 与 Secret。伙伴页和「设置 → IM 机器人」复用各渠道的扫码授权流程，凭证只在主进程落成连接；其他渠道在伙伴的「消息平台」页填写凭证。伙伴连接与独立个人机器人连接保持各自归属，不共用连接。

伙伴的账号级与项目记忆、访客轮次的记忆权限，以及共用的记忆页与保存回执，见 [Cindy 记忆](cindy-memory.md) §4、§7、§9。

**中断与续跑**：Pi 的短暂网关掉线（`pi-gateway-drop`）可以走原有的自动续跑。无输出且零用量的请求超时（`pi-request-timeout`）与本地拒绝的超大请求（`request-too-large`）不会触发自动续跑，避免重发同一请求。
