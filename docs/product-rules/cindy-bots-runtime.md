# 伙伴工具装配

> **读取时机**：修改伙伴的 MCP 挂载、工具权限或 Codex 能力路由之前
> **适用路径**：`packages/maker-core/src/agents/codex/capability-routing.ts`、`apps/desktop/src/main/maker-host/**/{botMcpCatalog,botToolsetAvailability}*`

提示词只能承诺实际挂载的能力。伙伴显式加入 `collab` 工具集时，Codex 线程按 `cindy_orca` 的实际挂载结果开放工具；未加入、目录未记录或标为不可用时不开放。权限审核、Worker 归属及远程设备检查不变，也不新增伙伴聊天的协同界面入口。
