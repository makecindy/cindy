# 上下文预算、引擎能力矩阵与 Prompt Cache 守门

> **读取时机**：调整会话上下文注入、MCP 工具面门控、系统提示词分段、工具默认返回上限或新增上下文瘦身 PR 之前
> **适用路径**：`packages/maker-core/src/agents/shared/context-{footprint,capability-matrix}.ts`、`apps/desktop/src/main/mcp-integrations/{codexEnvironment,piEnvironment,sessionMcpGating,ghost}.ts`

## 1. 先查能力矩阵，再拿掉任何「预注入」（PR #15965 教训）

任何把「主动推送（push）」改为「按需拉取（pull）」的上下文瘦身改动，必须先对照 [context-capability-matrix.ts](../../packages/maker-core/src/agents/shared/context-capability-matrix.ts)（单测锁全 4 × 9 矩阵）核实每类受影响会话是否具备拉取能力：

| 会话类型 | `cindy_helper` 拉取能力 | 系统段 `<ghost-roster>` | 挂载 `orca_worker_bridge` | 瘦身改动约束 |
| --- | --- | --- | --- | --- |
| 普通本地任务 (`ordinary`) | Claude / Codex / Pi：`yes`；ACP：`conditional`（看 `hasAcceptedMcpServer('cindy_helper')`） | 是 | 否 | 可改按需拉取；ACP 须按运行期接收结果决定是否回落紧凑兜底 |
| Orca Lead (`orca-lead`) | 同上 | 是 | 否 | 使用 `cindy_orca`，不得挂载 `orca_worker_bridge` |
| Orca Worker (`orca-worker`) | 同上 | 是 | **是** | 唯一挂载 `orca_worker_bridge` 的角色；启动期定死，不得中途抖动 |
| 隔离伙伴 (`bot-isolated`) | `conditional`（受 `botMcpPolicy` 冻结策略约束） | 否 | 否 | 不继承全量插件花名册 |
| 代码评审 (`review`) | **无 (`no`)** | 否 | 否 | 无 `cindy_helper`；拿掉预注入时必须提供紧凑兜底 |
| 普通 SSH 远程 (`remote-ssh`) | **无 (`no`)** | 否 | 否 | 远端只透传白名单 MCP；拿掉预注入时必须提供紧凑兜底 |
| 设备托管访客 (`hosted-guest`) | 同普通任务（经控制端隧道） | 是（控制端快照） | 否 | 不注入本机插件与本机 MCP |
| Headless Host (`host-headless`) | 本机 `get_chat_history`（无远端摘要） | 是 | 否 | 引导文案须仅引用本机实际暴露的工具 |
| Local App (`local-app`) | **无 (`no`)** | 否 | 否 | 仅挂载外部客户端 MCP，无 `cindy_helper` |

## 2. 按成本类型排优先级与 Prompt Cache 红线

- **变动前缀与单次爆量最伤**：会话中途改变工具列表会让已写入的 Prompt Cache 前缀整段作废；按作用域门控 MCP server 必须在**会话启动 / 线程创建时定死**（如 `codexEnvironment.buildSessionMcpConfig`、`piEnvironment.capabilityGated`），禁止中途反复开关。
- **静态前缀分引擎看成本**：Codex 默认全量内联工具 schema（`inline-all`）；Claude Code 在 XD / Anthropic 路由支持 `ENABLE_TOOL_SEARCH=true` 按需加载（`deferred-supported`），兼容供应商仍可能全量内联；Pi 走 2-tool 网关（`gateway-2tool`）；ACP 取决于插件引擎能力（`catalog-or-native`）。
- **带撤销语义的上下文标签**：如目录授权与 `<cindy-library-native-read>`，减少重复下发时必须在**变更、撤销、上下文压缩或换会话**时重发。
- **`ghost_list` 花名册条件化**：只有能证明当前会话实际收到了同一份 `<ghost-roster>`，才能省略工具描述里的副本。不能按引擎类型推断；评审、隔离伙伴和共享 bridge 可能没有可证明的系统段副本。

## 3. 可观测与 CI 预算守门

- **启动字节基线**：Claude Code / Codex / Pi / ACP 均在启动期调用 `buildStartupContextFootprint` 记录结构化日志 `session startup context footprint`（仅字节数与 server 名称，不含正文、路径或凭证）。Codex 的名单仅统计实际提交到线程配置的 MCP transport，不包含仅由 app-server 原生配置继承的服务。
- **CI 预算断言**：`apps/desktop/src/main/mcp-integrations/__tests__/mcpContextBudget.test.ts` 通过真实 `tools/list` 校验包含代表性插件花名册的普通任务内置 MCP schema 总字节，以及 Codex / Pi 对 `orca_worker_bridge` 与未绑定 `cindy_slack` 的会话级门控。
