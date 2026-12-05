# 伙伴工具装配与回合恢复

> **读取时机**：修改伙伴的 MCP 挂载、工具权限、Codex 能力路由、IM 连接或伙伴回合额度恢复之前
> **适用路径**：`packages/maker-core/src/agents/codex/capability-routing.ts`、`apps/desktop/src/main/maker-host/**/{botMcpCatalog,botToolsetAvailability}*`、`apps/desktop/src/main/maker-ipc/interruptedTurnAutoResumeHooks.ts`

提示词只能承诺实际挂载的能力。伙伴显式加入 `collab` 工具集时，Codex 线程按 `cindy_orca` 的实际挂载结果开放工具；未加入、目录未记录或标为不可用时不开放。权限审核、Worker 归属及远程设备检查不变，也不新增伙伴聊天的协同界面入口。

伙伴可连接多个 IM 平台。飞书／Lark 可扫码或打开授权链接建 App；企业微信可扫码建智能机器人，也可手填 Bot ID 与 Secret。伙伴页和「设置 → IM 机器人」复用各渠道的扫码授权流程，凭证只在主进程落成连接；其他渠道在伙伴的「消息平台」页填写凭证。伙伴连接与独立个人机器人连接保持各自归属，不共用连接。

## 本机 Codex 伙伴的额度恢复

已接受的伙伴回合因账号额度耗尽中断，且由伙伴候选链负责恢复时，先检查同池内获准接手的其他账号。派发前须复核实际绑定已换号，再在原会话、原模型路由上发送一次继续指令，保留已完成的工作。已选候选在派发前撤回时停止该次续跑。首次检查没有同池候选时沿用原模型候选链，候选耗尽则保留错误。智能路由接管的回合沿用其恢复策略。见[伙伴恢复与候选撤回回归测试](../../apps/desktop/src/main/subscription-accounts/__tests__/runtime.test.ts)。
