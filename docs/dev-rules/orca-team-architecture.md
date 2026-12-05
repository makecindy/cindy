# Orca 协同架构与执行单元规划

> 这是 Orca 的唯一权威文档，覆盖当前实现、设计约束与未来规划。
>
> **状态**：权威（authoritative）。
> **约束力**：本文「协同运行时行为契约」「坑点与不变量」两节是 Orca 协同代码的约束源，治理范围包括 `apps/desktop` 的 `maker-ipc/orca*` 服务与 `mcp-integrations` codex MCP 集成、`packages/lizi-mcps` 的 `orca` server 与 worker 控制工具、`packages/orca-workflow`、`packages/maker-core` 的 codex MCP context。改这些模块前先读本文；本文与代码实现冲突时以代码为准（遵循「以源码实现为准」原则），但必须同步修正本文。
>
> **读取时机**：修改 Orca 多 Agent 协同之前
> **适用路径**：`apps/desktop/src/main/maker-ipc/**/orca*`、`apps/desktop/src/main/localDb/**/orca*`、
> `apps/desktop/src/main/maker-host/**/orca*`、
> `apps/desktop/src/main/mcp-integrations/**/codexMcpThreadContextStore*`、
> `apps/desktop/src/renderer/features/cc-agent/**/*{Orca,orca}*`、
> `apps/desktop/src/renderer/features/right-sidebar/plugins/orca-workers/**`、
> `apps/desktop/src/shared/orca*`、`apps/mobile/src/session/*{Orca,orca}*`、
> `apps/host/src/agent/orca*`、
> `packages/orca-workflow/**`、`packages/lizi-mcps/src/orca/**`、
> `packages/lizi-mcps/src/xdt-helper/*worker*`、`packages/{maker-shared,device-link}/src/orca*`

## 目录

- [Part 1 · 当前架构](#part-1--当前架构)
  - [目标与边界](#目标与边界)
  - [核心概念与数据模型](#核心概念与数据模型)
  - [PR #101 后的服务边界](#pr-101-后的服务边界)
  - [MCP 与 IPC 控制面](#mcp-与-ipc-控制面)
  - [Codex Lead 机制](#codex-lead-机制)
  - [UI、Split View 与 Worktree](#uisplit-view-与-worktree)
  - [协同运行时行为契约](#协同运行时行为契约)
  - [测试与回归清单](#测试与回归清单)
  - [坑点与不变量](#坑点与不变量)
- [Part 2 · 未来规划](#part-2--未来规划)
  - [执行单元愿景](#执行单元愿景)
  - [三态拆分](#三态拆分)
  - [Worker 生命周期分型](#worker-生命周期分型)
  - [顶层类型与 Runner 分层](#顶层类型与-runner-分层)
  - [Side Chat](#side-chat)
  - [关系契约](#关系契约)
  - [控制面九大机制](#控制面九大机制)
  - [分阶段路线](#分阶段路线)
  - [待讨论项](#待讨论项)

## Part 1 · 当前架构

### 目标与边界

Orca 是 Cindy 的多 Agent 协同能力。一个 **Lead session** 负责拆任务、派活、验收与汇总，多个 **Worker session** 负责并行或串行执行。每个 Worker 都是完整会话，有自己的模型、effort、工具调用流、上下文与可见历史。

当前已经实现的能力：

- 多 worker：同一个 active team 下可创建多个 worker，支持 role、label、focused worker 切换、soft/hard limit 与归档。创建后可经协同面板的编辑入口或 `update_worker` 修改 worker 的展示角色名 `role` 与 team 内唯一标识 `label`（只改身份元数据，不换 Agent/模型/权限，见「Worker 运行态」第 10 条）。
- Split view：Lead 与 focused Worker 共用 `OrcaSplitView` pane 外壳，宽屏为左右 split，doc rail 为 Lead/Worker toggle。见 `apps/desktop/src/renderer/features/cc-agent/OrcaSplitView.tsx` 的 `OrcaSplitView`、`OrcaPaneShell`。
- 本地 Claude Code、Codex、Pi 与 ACP 插件引擎的普通 Lead 无论是项目还是对话都可开启协同；本地 Worker 同样支持这四类引擎（插件引擎 Worker 支持本机 worktree。Lead 工具可显式选同账号工作电脑，并以工作电脑可用且获授权的插件引擎作为模型来源。远程创建按[跨电脑 Worker 协议](protocol-compatibility/orca-remote-worker.md)协商能力，再由工作电脑复核来源。SSH Lead 仍拒绝插件引擎 Worker，`set_worker_runtime` 仍返回 `UNSUPPORTED_CAPABILITY`。详参[ACP 插件执行引擎](acp-plugin-harness.md)与[协议记录](protocol-compatibility/plugin-harnesses.md)）；SSH 远端会话的 Claude Code、Codex 与 Pi 均可作 Lead 或 Worker（远端 agent 经 SSH remote-forward 连接本机 MCP bridge：Codex 走 daemon config 注入，Claude Code 走 per-query HTTP 注入，Pi 走内部 MCP bridge URL 改写）；device-link 被控端的项目与对话同样可作 Lead（Lead / Worker / team 的真身都在被控端，控制端只是镜像）。renderer 的入口判定收敛在 `apps/desktop/src/renderer/features/cc-agent/collabEntryPolicy.ts` 的 `resolveCollabEntryPolicy`，新建草稿（`NewMakerDraftRoute`）与会话视图（`CCAgentSessionView` 的 `allowCollabToggle`）共用同一份：普通 Lead 都显示入口，只排除不能嵌套协同的 Orca Worker 子会话。项目按项目级策略查询；Main 的 `resolveLocalCollabPolicyWorkingDir` 同时服务入口状态查询与最终授权，只有 workspace kind 为 dialogue 且 Main 确认目录位于 app 托管 dialogue root 时才只查用户级/全局级策略（即使 cwd 内出现 `.cindy/plugins.json`），显式绑定真实目录的对话仍按该目录的项目级策略查询，不能靠自报 `workspaceKind` 绕过项目禁用。
- Codex Lead 使用全局注册的 `cindy_orca`，调用时通过 context 恢复身份并在 handler 内拒绝越权。远端 Codex 同样走 `params._meta.threadId` 路由——remote thread 与本地 thread 一样注册进 `CodexMcpThreadContextStore`（`packages/maker-core/src/agents/codex/index.ts` 的 `registerCodexMcpContext` 不再跳过 remoteHostId）。远端 cc 没有 threadId，身份走持久 bearer token + URL `?session=<id>` 路由（`codexHttpBridge.registerSessionCtx`），审批归属快照在 `remoteCcQueryFactory` 注入后按 `startParams.mcpServers` 最终清单定稿。
- SSH 远端 Codex 的 MCP 桥接：本机 `codexHttpBridge` 在原有 per-run 主 token 之外接受一个 persistent bearer token（safeStorage）；`remote-ssh/codex-remote-mcp.ts` 在 session start/resume 前置完成 per-host 固定端口 remote-forward（`RemoteHost.openRemoteForward`，重连自动 rebind）、远端 `$CODEX_HOME/config.toml` 的 `mcp_servers` 管理段漂移检测（行级 marker + 剥离用户同名 table）与 daemon 幂等 bootstrap（token 只经 stdin 的 KEY=value 块注入，不进 argv）；config 漂移需要重启 daemon 时若同 host 有 live turn 则本次降级（留待下次 ensure）。worker 创建经 `OrcaLeadSessionSnapshot.remoteHostId` 继承在同一台远端主机 spawn，创建前走 `ensureRemoteReadyForSessionStart`（SSH 重连 / agent 安装 / MCP 注入）；lazy resume 与 Orca worker 唤醒路径同样先 ensure 再 bootstrap。
- PR #107 提供 side_chat 的底层 fork 数据动作：user/assistant 消息都能 fork，assistant 按 turn 粒度复制，Claude 用 uuid 锚点，Codex 用 ThreadFork + ThreadRollback。当前作为普通 session 跳转；未来要登记为 side activity 并挂入统一 pane。

当前边界：

- Orca Team 仍严格绑定单个 Lead session，不支持跨 Lead 共享 worker。
- Worker focused 切换是“单 worker pane 替换”，不是多 worker 并排。
- Worker archive 后 UI 内没有 unarchive 入口；DB 记录保留，用户需要新建 worker 继续。已归档 Worker 不再占用名字，新 Worker 可以直接用原名（见「Worker 运行态」第 11 条）。
- workflow_run / CC Workflow 编排还未纳入当前实现。
- side_chat 尚未登记为 side activity 对象，也未挂进 pane；PR #107 只是 fork 数据动作。
- device-link 协同的 Lead / Worker / team 全部在被控端进程内编排，控制端只按 session 来源经隧道路由（`makerTransport` 的 `makerApiFor` / `orcaWorkflowsFor` / `subscribeOrcaWorkerChanged`，channel 见 `packages/device-link/src/allowlist.ts` 的 Orca 段）。collab 开关同样查被控端（`maker:plugins:get-state` 经 `pluginEnableStateFor`）：项目读取被控端项目级策略，对话读取被控端用户级/全局级策略。控制端本机状态不能代表被控端真相。老被控端没有该 channel 时回 `CHANNEL_NOT_ALLOWED`，控制端 fail-closed 置灰入口并提示设备版本过旧，而不是放行到 `enableOrca` 才撞错。
- 手机端是同一套 device-link 控制端：Lead / Worker 任务与普通任务一样可操作（发消息、处理确认、编辑队列、Fork / Rewind、任务设置），协同编排经 `apps/mobile/src/device-link/mobileMakerTransport.ts` 的 `orca` 组走与桌面控制端相同的 channel（开启 / 创建 / 确认完成 / 归档 / 结束、Worker 列表、协同设置只读）；「焦点」只决定电脑端协同面板展开哪个 Worker，手机上既不展示也不提供切换。入口判定、超时回查与错误文案在 `apps/mobile/src/session/orcaTeam.ts`，会话页与新建任务页的状态在 `useSessionOrcaCollab.ts`。归档 Worker（协同面板长按与 Worker 自身菜单）乐观生效：点击当帧把 Worker 任务移出其物理 shard、从团队视图摘掉（归档自身同时立即回到 Lead），在途登记复用任务归档的 `sessionMetaWriteGuard` / `sessionPendingWrites`，在途期间推送、全量对账与单条 upsert 都不会把它带回；超时回查 Worker 已不在即按成功收口，否则回滚（插回同一 shard、恢复团队视图并 reseed）并提示。被控端 `archiveWorkerSession` 与普通归档一样只等 status 落库就回执，worktree 回收经 `scheduleWorktreeRecycleForStatusChange` 放后台。新建任务开启协同不走二段派单：createSession 后、首条消息入队前即时 `enable-orca`，Worker 任务按 `buildDraftWorkerInitialTask` 附带待发送的 Lead 输入作为上下文；失败时任务照单任务继续并在会话页提示。协同设置（Worker 上限、空闲释放）在手机上只读；`maker:worker:update` 已在被控端 allowlist 与能力位（`supportsOrcaWorkerUpdate`）中，但手机端 UI 暂未提供改名入口（后续单独接入）。「创建 Worker」的记忆规则与桌面 `workerCreationPrefs` 一致（上次的 Agent、每个 Agent 的模型 / 推理强度 / Fast、Worker 权限；初始任务不记；首次默认值共用 `@cindy/maker-shared/orca-team`），与桌面控制端一样存在发起创建的一端（`apps/mobile/src/session/orcaWorkerPrefs.ts`，按账号隔离），不读写被控端偏好；记住的模型不在该电脑可用列表时回落被控端默认。
- SSH 远端协同支持 Claude Code、Codex 与 Pi Lead / Worker；Worker 继承 Lead 的 `remoteHostId` 与远端工作目录，在同一台远端主机执行，启动前复用远端就绪检查。cc 远端经 `cc-remote-mcp.ts` 把 `cindy_orca` / `orca_worker_bridge` 以 http 形态追加进 `startParams.mcpServers`（persistent token + `?session=` 路由，白名单仅此两个 server）。远端 worker 手动 `send_to_lead` 依赖 daemon 侧 `orca_worker_bridge` 经同一 bridge 可达；auto-bridge 回报不依赖 worker 侧 MCP，天然可用。Claude Code / Codex 共享 userData 多实例连同一远端 host 时，只有先建立 SSH 转发的实例能持有该 host 的 MCP bridge 端口，其余实例按“远端无 MCP”降级（与历史行为一致）。远端会话的项目级 collab 开关不查本机 fs；`assertCollabProjectEnabled` 对 remote 只查用户级/全局级开关，远端项目级配置机制是 follow-up。

Pi 的远端 Lead 沿用统一的 Lead 身份与 prompt 装配；内部 MCP（含 `cindy_orca`、
`orca_worker_bridge`）经独立 SSH remote-forward 连接本机 bridge，不复用 Codex 的
per-host 转发槽位。实际可用性仍受协同开关与桥接状态约束。核对入口：

- Lead 激活与 prompt：[orcaLifecycleService.ts](../../apps/desktop/src/main/maker-ipc/orcaLifecycleService.ts)
  的 `activateLeadTeam` / `startTeam`，以及
  [orcaSessionStartOptions.ts](../../apps/desktop/src/main/maker-ipc/orcaSessionStartOptions.ts)。
- Pi bridge 注入：[pi-host.ts](../../apps/desktop/src/main/maker-host/pi-host.ts) 的
  `preparePiExtraSpawnConfig`，以及 [maker-host/index.ts](../../apps/desktop/src/main/maker-host/index.ts)
  的 `rewriteRemotePiMcpBridgeUrl`。
- Worker 创建：[orcaWorkerCreationService.ts](../../apps/desktop/src/main/maker-ipc/orcaWorkerCreationService.ts)；
  [对应测试](../../apps/desktop/src/main/maker-ipc/__tests__/orcaWorkerCreationService.test.ts)中的
  `allows Pi workers for a remote lead` 验证 Pi Worker 继承远端主机、工作目录与 Worker 角色。

### 云端 Cindy 上的本机协同

桌面和手机经现有 Device Link 控制云端 Cindy。权威服务、Lead、Worker、任务资料和派活队列都在云端这台电脑。Node 入口
`apps/host/src/agent/orca.ts` 装配桌面共用的生命周期、Worker 创建、团队和派活服务。控制端沿用原 IPC
handler，Agent 沿用 `cindy_orca` 与 Worker 回报桥。Worker 的目录在云端解析，图片按云端可读附件校验。
模型组解析后核对运行位置，ACP 模型按本机引擎目录校验。桌面 Lead 可把 Worker 派到同账号的云端 Cindy，
Worker 任务及 Agent 在云端运行，云端用接收时的来源标记完成派活、回报和释放。云端发起团队时仍使用本机成员。
入站能力、回执和恢复边界见[跨电脑 Worker 协议](protocol-compatibility/orca-remote-worker.md)。

Worker 权限偏好由云端在当前账号下存储。Lead 主动将偏好从 Auto 提升到 Full access 时，沿用
`start_team` 的显式授权。至少一个已订阅该任务的同账号控制端在线时，确认通过现有任务交互通道投递。
没有这样的控制端、被拒绝、超时或任务结束时，确认失败，保留原权限与团队状态。

服务停止时拒绝新派活，已开始的回合按云端已有的中断规则处理。队列快照保留已接收但尚未发送的回报。
重启后，云端在运行时就绪时主动扫描有待发回报的队列。桌面占用同一资料期间暂停派发，占用解除并重建输入运行时后重新扫描。
无需控制端打开任务才恢复。恢复只接收仍有有效团队与成员关系、前次未触达发送边界的回报，并在发送前复核归属。
用户显式停止任务会暂停自动回报。Worker 归档保留会话历史以及仍在磁盘上的工作目录。
本地回环覆盖桌面、手机控制端及真实 SQLite 快照，见
[`orca.test.mjs`](../../apps/host/src/agent/orca.test.mjs)。

### 核心概念与数据模型

| 概念           | 当前含义                                                    | 载体                                                        |
| -------------- | ----------------------------------------------------------- | ----------------------------------------------------------- |
| Lead session   | 主线会话，负责开 team、创建 worker、派活与验收              | `sessions.orca_role = 'lead'`                               |
| Worker session | 被 Lead 派出的完整 side session，有独立 agent/model/context | `sessions.orca_role = 'worker'` + `orca_workers.session_id` |
| Team           | 一个 Lead 当前 active 的协同上下文                          | `orca_teams`                                                |
| Worker record  | worker 在 team 内的 role、label、status、focused 等元数据   | `orca_workers`                                              |
| Fork relation  | 普通 session fork 来源关系，为 side_chat 底座               | `sessions.parent_session_id` + `forked_at_message_id`       |

`orcaRole` 和 fork parent 是两个字段，不能混用。schema 明确写着 `orca_role` 用于 Orca split-session role，`parent_session_id` 保留给 fork/session-branch，见 `apps/desktop/src/main/localDb/schema.ts` 的 `sessions` schema。fork 关系不能承载 Orca 派单语义，这是后续把 side_chat 纳入 side activity 的数据前提。

`orca_teams` 保证同一个 Lead 同时最多一个 active team：唯一约束 `uniq_active_team_per_lead` 只约束 `status = 'active'`。约束：active 唯一性必须用 partial unique，不能用全表 unique，否则非 active team 占住索引会让同一个 Lead 无法重新开启协同。

`orca_workers` 保存 team 内 worker：`team_id`、`session_id`、`status(idle/running/done/error)`、`label`、`role`、`focused`、`idle_since`。同一个 team 只能有一个 focused worker，靠 partial unique `uniq_orca_workers_focused_per_team` 保证，见 `apps/desktop/src/main/localDb/schema.ts` 的 `orcaWorkers` schema。

fork/session-branch 的最小 provenance 当前只有两列：

- `parent_session_id`：源 session self-FK，源删掉时 set null。
- `forked_at_message_id`：来源 message 的 client id，无 FK。PR #107 后 assistant fork 也会写 assistant client id；schema 注释需要按实际语义同步，见 `apps/desktop/src/main/localDb/schema.ts` 的 `sessions.forkedAtMessageId`。

### PR #101 后的服务边界

PR #101 之后，Orca 的 main 侧业务由独立 service 承接，`register.ts` 只负责依赖装配、IPC/MCP wiring 和 host adapter。服务边界如下：

| 服务                        | 文件                                                           | 责任                                                                                                                                                                                    |
| --------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OrcaLifecycleService`      | `apps/desktop/src/main/maker-ipc/orcaLifecycleService.ts`      | `start_team`、开启协同 `enableTeam`、创建 team、读取或更新 Worker 创建权限偏好、设置 Lead `orcaRole`、首个 worker 创建补偿                                                              |
| `OrcaWorkerCreationService` | `apps/desktop/src/main/maker-ipc/orcaWorkerCreationService.ts` | 既有 team 下创建 worker，统一 role/label/model/effort/fast 校验与默认值；新 Worker 使用 `workerCreationPrefs` 的权限偏好，不继承 Lead 当前模式；创建 worker session 并写 `orca_workers` |
| `OrcaTeamService`           | `apps/desktop/src/main/maker-ipc/orcaTeamService.ts`           | 给既有 worker 派活、resume、idle、archive、terminal turn 处理与 auto-bridge                                                                                                             |
| `OrcaInterAgentDispatcher`  | `apps/desktop/src/main/maker-ipc/orcaInterAgentDispatcher.ts`  | Lead/Worker 之间的消息直发或排队、accepted callback、rollback/settle 语义                                                                                                               |

契约：team lifecycle、worker creation、worker lifecycle/auto-bridge、inter-agent dispatch 四类职责不能互相偷跑；所有入口都必须复用这组 service，不能在 IPC 或 MCP handler 内各自实现一套状态机。关键实现入口是 `OrcaLifecycleService.startTeam/enableTeam`、`OrcaWorkerCreationService.createWorkerInTeam`、`OrcaTeamService.dispatchWorkerTask/handleWorkerTerminalTurn`、`OrcaInterAgentDispatcher.dispatchOrEnqueueOrcaInterAgentMessage`。

### MCP 与 IPC 控制面

`cindy_orca` 是独立 MCP server，直接顶层注册 22 个工具：19 个 team 控制工具 + 3 个只读诊断工具（后者从已下线的 `orca_bridge` 桥入，保裸名）。它与 renderer IPC 共用同一组 main 侧 service，因此 MCP 和 UI 操作必须有一致的权限、状态和回滚语义。

1. `start_team`
2. `end_team`
3. `create_worker`
4. `create_workers`（批量创建；顺序执行、hard limit 后停止并返回逐项汇总；每项支持可选 `images` 随 `initial_task` 发本机图片）
5. `list_workers`
6. `switch_focus`
7. `send_to_worker`（支持可选 `images`：本机图片绝对路径，随消息发给本机 worker；SSH 远端 worker 拒绝）
8. `interrupt_worker`（原子预留下一条输入并优雅停止当前 turn；不支持图片）
9. `get_worker_queue_status`（工作态与完整队列）
10. `update_queued_message`（排队消息控制）
11. `cancel_queued_message`（排队消息控制）
12. `merge_queued_messages`（原子合并连续排队消息）
13. `steer_queued_message`（排队消息转插话）
14. `move_queued_message`（调整排队顺序）
15. `idle_worker`
16. `archive_worker`
17. `update_worker`（改 worker 的展示角色名 `role` 与 team 内唯一标识 `label`；只改身份元数据，不换 Agent/模型/权限）
18. `set_worker_runtime`（给已开始的本机 Worker 换引擎、模型、来源、推理强度与 Fast；与该 Worker 任务的 `set_session_runtime` 同一事务，见坑点 #13）
19. `list_available_models`
20. `get_workspace_info`（只读诊断）
21. `worker_status`（只读诊断）
22. `read_worker`（只读诊断）

创建回执陈述交接事实，不让 Lead 猜（2026-11-10 现场：五个 Worker「创建成功、首条任务已排队」被说成
「五个在跑」，随后全部因读不到 Lead 的文件受阻）。`create_worker` 与 `create_workers` 的每个成功项都带：

- `initial_task_state`：`delivered`（已送达并开始处理）／`queued`（已排队、尚未开始）／`unknown`（送达未确认，正在核对）／
  `not_delivered`（Worker 已创建但任务没送到）／`none`（没有附任务），由 `dispatched`、`queued_message_id` 与
  `dispatch_outcome` 确定推出；`create_workers.user_report` 按这五类计数，不再让用户自己核对终态。
- `file_access`：`lead_working_directory`（与 Lead 同一目录）／`own_worktree`／`explicit_directory`
  （同一台电脑的另一个目录）／`other_computer`（运行设备），后三类附一句 `handoff_hint`。按创建参数与
  实际落点判定，不读 Lead 目录。

跨电脑创建时，Lead 按首条任务的 clientId 查询运行设备的投递回执。只有与该输入匹配的引擎接手回执 `dispatchedInput` 才报告 `delivered`。入队成功、投递回执为 `pending`／`accepted`，或历史中已找到该输入时，缺少接手证据则报告 `queued`。入队回执丢失且回查也无法确认送达（包括旧端缺少回执字段）时报告 `unknown`，保留原 clientId 继续核对，请勿重复派发。明确拒绝或回执为 `removed` 时报告 `not_delivered`。

实现见 `create_worker.ts` 的 `initialTaskState` / `workerHandoffPayload`，回归见
`createWorkersTool.test.ts`。任务正文要自包含写在这两个工具与 `send_to_worker` 的工具说明里，不进系统提示词。

批量创建必须走一次 `create_workers` 调用，不能让 Lead 并行或连续发多个独立 `create_worker`。批量工具按输入顺序复用同一个 `OrcaLifecycleService.createWorker` 原语；首次收到 `WORKER_LIMIT_HARD_EXCEEDED` 或批次级 `HOST_NOT_READY` 后不再调用 host，剩余项稳定标为 `skipped`。返回值必须包含请求数、实际尝试数、成功数、失败数、跳过数、总未创建数、数量闸快照、代码确定生成的 `user_report`，以及逐项真实 worker/session 或失败终态，供 Lead 如实向用户收口；`success_count + failure_count + skipped_count` 必须等于 `request_count`，其中 `not_created_count = failure_count + skipped_count`。单个 `create_worker` 继续作为兼容入口，并返回相同的结构化 hard-limit 快照。

排队消息控制 6 工具让 Lead 在消息被 worker 消费前管理自己发出的排队消息：`send_to_worker` / `create_worker`（initial_task）在 `wakeKind='queued'` 时回传 `queued_message_id`（coordinator 队列内的 clientId），Lead 可据此查看工作态和完整队列、整条改写、撤回、原子合并连续的 Lead 消息、转为插话或调整顺序。`get_worker_queue_status` / `steer_queued_message` / `move_queued_message` 省略 `worker_id` 时作用于调用方自己的队列（Lead 忙时 Worker 回报排在这里）。实现走 `OrcaTeamService.listWorkerQueuedMessages / updateWorkerQueuedMessage / cancelWorkerQueuedMessage / mergeWorkerQueuedMessages / steerWorkerQueuedMessage / moveWorkerQueuedMessage`，语义约束见「协同运行时行为契约 · 消息派发与 auto-bridge」第 1b、6–9 条。

反方向由 `orca_worker_bridge` 承接：除 `send_to_lead` / `read_lead_history` / `read_lead` / `lead_status` 外，Worker 另有 `get_lead_queue_status` / `update_queued_report` / `cancel_queued_report` / `merge_queued_reports` 四个工具，管理自己发给 Lead、仍在 Lead 队列里等待的回报。两个方向的排队回执与送达提示见同一小节第 11 条，Worker 侧队列管理见第 12 条。Worker 提示词的 `Tools:` 一行必须与 bridge 实际注册的工具名逐个一致（`orca-bridge-mcp.test.ts` 有对应用例）。

诊断 3 工具是纯只读，实现走 host `apps/desktop/src/main/maker-ipc/orcaDiagnostics.ts`（读 active team + DB worker 列表 + live session 状态 + 最近 assistant 消息），**无建 team 写副作用**——这是与旧 `orca_bridge` 版本的关键差异（旧版经 `ensureWorkflowForLead` 会顺手建 team）。早期 Lead 侧 `orca_bridge`（门面 + 私有 registry/restore/auto-bridge）已整体删除：Lead→worker/team 工具面唯 `cindy_orca`（C）一套，worker→lead 唯 `orca_worker_bridge`（B，在 `packages/orca-workflow`）一套；`@cindy/orca-workflow` 包通过 B provider 与 `renderOrcaLeadSystemPrompt`/`renderOrcaWorkerSystemPrompt` 两个 render 函数继续被 host 依赖。

`cindy_orca` 直接注册到顶层，而不是藏在 `list_tools/call_tool` 后面；模型在“开协同 / 派 worker”时需要稳定发现 `start_team/create_worker`。实现见 `packages/lizi-mcps/src/orca/server.ts` 的 `createOrcaMcpServer`、`DirectToolSink`、`OrcaMcpDeps`。

Worker 权限默认优先遵循**完全访问 Lead**：当 Lead 本身处于完全访问（`bypassPermissions`）时，未显式指定权限的新建 Worker（包括 UI 弹窗与 MCP `start_team` / `create_worker` / `create_workers`）默认就是 `bypassPermissions`，不受历史保存的全局或角色 `auto` 偏好降级，也不会因此覆写非完全访问任务使用的全局 `auto` 偏好；用户或 Lead 仍可本次显式改选 `auto`。非完全访问 Lead 继续沿用 **Worker 创建偏好**（与 Agent、模型、effort、Fast 的“下次创建默认值”同类，只有团队显式指定的权限单独记录在团队行上）：

- 真源是 renderer `workerCreationPrefs` localStorage；main 只保存内存镜像，应用启动和偏好变化时由 renderer 同步。
- 没有保存过权限偏好时，产品默认是 `bypassPermissions`（Full access）；这只是可选择的初始值，不是固定模式。UI 每次创建 Worker 都可改选 `auto` 或 `bypassPermissions`，提交后成为下一次默认值；在非完全访问 Lead 中，已经保存过的选择继续优先，不随产品默认值变化而改写。
- MCP `start_team` 可显式指定 `worker_permission_mode`；省略时若 Lead 已是完全访问则默认 `bypassPermissions`，否则沿用当前偏好。非完全访问 Lead 显式从 `auto` 升级到 `bypassPermissions` 时，Main 必须在写入偏好或创建 Team 前等待宿主持有的用户确认，不能只依赖 MCP 审批、tool 描述或 prompt；取消／超时不得产生副作用。确认通过后才更新 main 镜像，并通知 renderer 回写同一份 localStorage。已由用户保存为 `bypassPermissions` 时，后续沿用不重复确认；Lead 本身已是完全访问时，传 `bypassPermissions` 仅作用于当前 Team、不弹出重复确认也不改写全局 `auto` 偏好。
- `create_worker` / `create_workers` 省略权限参数：若当前 Team 由 `start_team` 显式指定过模式则沿用该模式，否则完全访问 Lead 默认 `bypassPermissions`、其余 Lead 读取当前偏好；不修改已经创建的 Worker。显式选择写在团队记录的可空权限字段里（老团队为 null、不回填），重启或换进程后仍然生效，不会因为内存缓存丢失而静默升回完全访问。插件托管任务仍受宿主 `override` 约束保持 `auto`。
- device-link 新控制端只有在被控端 capabilities 明确声明支持 Worker 权限选择时才允许开启协同；已有旧版远程 Team 继续兼容旧创建行为，不宣称或回写该端不支持的偏好。
- 桌面远控和移动端只在被控端的 `maker:worker-permission-preference` 回包声明 `followsLeadPermissionDefault: true` 时展示继承的完全访问，提交时省略权限参数，由被控端解析。旧端不声明时保持原有权限偏好和角色记忆，不用显式「完全访问」模拟继承，避免覆盖被控端的全局偏好。复用既有读取和创建请求，不增 IPC 次数、轮询或中转字段。
- 创建弹窗按「跟随默认」提交时会带上 `followsWorkerPermissionDefault`，创建端按 Lead 权限与已保存偏好解析，不再用团队级显式权限替换；这样弹窗里看到的权限就是实际创建的权限。用户或 Lead 在弹窗里显式选择时照旧按选择创建。

工具注册是全局可见 + handler 拒绝：

- 工具可见性不是权限边界：`providers.ts` 的 `cindy_orca` provider 没有 per-role `isEnabled` gate，普通 session / worker / lead 的差异必须由 handler 和 host service 拒绝。
- Codex 场景的真实 session 身份来自 MCP request context；`session-context.ts` 用 `AsyncLocalStorage` 提供 `withLiziMcpSessionContext` / `resolveLiziMcpSessionContext`，不能依赖全局 fallback 猜身份。
- renderer 开启协同走 `CCAgentSessionView.tsx` 的 `requestEnableCollab`，MCP 工具通过 `cindy_orca` callback 进入同一组 service。
- renderer 通过 UI 开启协同且填写了首个任务时，`OrcaLifecycleService.enableTeam` 复用既有
  `initial_task` 正文，并附带 Lead session id 与按需回查说明。已有 Lead 会话继续即时派单；
  新建任务页先用 ready placeholder 建立可恢复的 Worker agent history，但不派发用户任务；等首条
  普通输入／目标已被宿主接受且 user history 可查询后，
  再通过 `maker:worker:dispatch-ui-assignment` 派发同一份 `initial_task`。Desktop slash command
  是被独立 handler 消费、不会形成普通 user history 的控制动作，因此以 command accepted
  作为排序边界，不等待不存在的 history 行；command rejected 或普通输入／目标交付失败时
  不派 Worker，并明确提示用户到 Worker 面板确认状态。
- 二段派单凭据在 Lead 首条输入 accepted 前持久化；若 renderer 在 accepted 后、实际 invoke 前退出，
  Lead 会话重新挂载并读到 user history 后会自动消费仍为 `pending` 的凭据。invoke 前先转为
  `uncertain`，配合进程内 tombstone，保证响应丢失、重启恢复和迟到 receipt 不会自动重复派单。
  多个窗口可能同时恢复同一条 `pending`，因此 Main 进程还要按 Lead、Worker 与快照时间建立
  共享 claim；同一 assignment 的并发或后续请求共用第一次派发结果，最终只调用一次 Worker
  投递。
- Worker 侧按需查询统一走 `orca_worker_bridge.read_lead_history`：工具从已认证的
  `worker_id + worker session` 归属反查唯一 Lead，调用方不能指定任意 session；只返回
  `user/assistant`、排除 rewound、限制单页数量并保持 `(createdAt,rowid)` 游标分页。它不
  create/resume Lead，也不发送消息，所以本机与 SSH Worker 都能在不唤醒 Lead 的前提下读取
  同一份上下文。界面派单只有在「当前工作／继续／这个 PR」等信息缺失时才引导查询。
  已有任务从最近 8 条开始；有快照的首条派单从快照时间起读 8 条。查到所需信息即可停，
  需要更多才按同一方向使用游标。工具省略 `order` 时沿用时间正序，旧调用的分页行为不变。
  自包含任务直接执行。没有显式 Worker 任务时不会用 Lead 输入擅自起任务；该 handoff 也不
  改写 MCP `create_worker` / `create_workers` 已由 Lead 组织好的 `initial_task`。
- device-link 只有在被控端 capability 与本次 `enableOrca` 成功响应都证明支持 deferred
  handoff（含 `dispatched=false` 与宿主时间戳）时才建立二段派单凭据；旧端继续即时派单，
  并为兼容保留待发送 Lead 文本。二段派单发生隧道超时时不自动重试，也不把模糊终态说成
  失败，避免同一任务重复执行；UI 引导用户先查看 Worker 面板。

### Agent 工具的 Worker 默认路线（2026-10-29）

`create_worker` / `create_workers` 的 `agent` 可省略。只有
`workerCreationPrefs.modelSelectionByHost[JSON.stringify([dataOwnerId, 'local'])]`
算用户已提交的模型路线；`lastAgent` 与逐 Agent prefs 不算。Main 只接收可信顶层 renderer
在当前账号／代次下同步的这一份路线，不同步控制端为其他电脑记录的选择。权限偏好不变。

- 省略 Agent 和模型时用完整记忆；只传相同 Agent 或相同模型时沿用整条路线，显式 effort／Fast 优先。
- 只传模型时按目录确定 Agent；多个 Agent 都可用时优先记住的 Agent，不在候选中则要求显式指定。
- 显式来源或位置完全禁用记忆；换 Agent／模型时走原策略。SSH 与运行设备 Worker 不用记忆；
  任务在本机、仅 Agent 使用远程或分享供应商的 Lead 仍可使用本机路线记忆。
- 记忆的设备、分享、来源、模型或档位不可用时整条弃用。显式 Agent 或可唯一推断的显式模型
  按原策略继续并返回原因；没有可确定的 Agent 则返回 `INVALID_PARAMS`，说明原路线、不可用原因，
  要求指定 Agent 后重试。不保留失效记忆中的单独字段，也不新增继承 Lead Agent 的规则。
- 单个与批量结果都返回实际 Agent、模型、来源、位置、档位，以及 `defaults` 的来源／回退原因。
  批量的参数失败只影响该项。Pi 动态读取 MCP `tools/list` 的 schema，无独立参数副本。

新 worktree：面板同目录逻辑不变；同一仓库的不同子目录或检出继续使用目标目录当前分支。
仅不同仓库只读主任务的仓库源分支记忆，不反写；仓库身份按 canonical baseRepo 比较。
工具省略 `source_branch` 时，同一仓库仍取目标目录当前分支；其他仓库先读仓库记忆。
记忆读取失败或分支不存在时退回当前检出分支；显式源分支仍严格校验提交引用。
源分支是 origin 默认分支（`refs/remotes/origin/main` 或 `origin/main`）时，创建前与桌面新建任务
一样先在网络预算内拉取它，拉取失败时使用本地已有的远端跟踪引用。创建和记录均使用完整远端引用。
Orca 工具的 `origin/<branch>` 简写在校验前展开为完整远端跟踪引用。探测默认分支只决定是否拉取，
所选远端引用缺失时创建失败。桌面新建任务保留本地分支选择，刷新只接受完整远端引用。
工具显式指定同名本地分支时用 `refs/heads/origin/main`。面板选择、仓库记忆与当前检出
也会补全形如 `origin/main` 的本地分支引用，保留所选分支。
工具结果的 `worktree_source` 写明实际源分支、来源与记忆回退原因。旧 Host 缺少读取能力时，
面板也使用当前分支，不新增远程协议或 relay 恢复行为。

### Codex Lead 机制

Codex app-server 是单例进程，多 thread 共用同一批 MCP server。Codex Lead 的设计边界是：工具全局注册，身份在调用时通过 thread context 恢复，并由 handler / host service 拒绝越权；它不是 per-thread MCP 工具隔离。

关键约束：`mcp-session-id` 只标识 MCP transport，不证明 maker session 归属，因此**不作为路由依据**。Codex HTTP bridge 在已初始化的 MCP POST message 里读取 `params._meta.threadId`，用它查 maker-core 注册的 Codex thread context；缺失、未知、batch 内不一致或不完整时，bridge 宁可不给 context（让工具调用安全降级为 NO_SESSION_CONTEXT），也不猜一个错误 context 造成跨会话串线。实现见 `apps/desktop/src/main/mcp-integrations/codexHttpBridge.ts` 的 MCP bridge request handling，以及 `apps/desktop/src/main/mcp-integrations/codexMcpThreadContextStore.ts` 的 `registerThreadContext`、`unregisterThreadContext`、`getContextForThreadId`。

Codex `developerInstructions` 有两条投递通道。最终选择取决于本 thread 的 Responses 传输形态以及 proxy registry 是否可用，不能只按凭据类型，也不能只看请求是否进入 loopback proxy。凭据类型会参与 provider 选择，但不是 instructions 通道的最终判据；在 proxy 就绪的本地 `oauth-bearer` host 中，`cindy_gateway` 与 `cindy_openai` 的 `base_url` 都指向同一个 proxy：

- `cindy_gateway`：`supports_websockets=false`，使用可解析请求正文的 HTTP Responses。proxy 就绪时，API key／gateway、`codex/` 前缀、第三方 provider，以及其它依赖正文路由或兼容改写的请求都使用这个 provider；proxy registry 通道可用时，maker-core 把启动时拼好的 instructions 按 thread 注册，再由 proxy 注入顶层 `instructions`。通道不可用时，只有满足下述 `gateway-key` 直连降级条件的会话改走原生通道。实现见 `apps/desktop/src/main/maker-host/codex-gateway-config.ts` 的 provider 装配、`packages/maker-core/src/agents/codex/index.ts` 的 `registerCodexDeveloperInstructions`，以及 `apps/desktop/src/main/maker-host/codex-proxy-host.ts` 的 `registerComposed`。
- `cindy_openai`：全部 host 都声明，但只被 `oauth-bearer` host 的官方订阅 thread 显式选择；选中时 `supports_websockets=true`，Codex 默认使用 Responses WebSocket。loopback proxy 在这条通道上只做 socket 隧道，看不到也不能改写请求正文，因此 instructions 由 `thread/start`／`thread/resume` 的原生 `developerInstructions` 承载。配置独立 Subagent Provider 路由时不全局关闭 WebSocket；proxy 根据 upgrade 中的 thread／subagent／parent-thread 身份，只对命中该路由的子 thread 回 426，让该子会话降到 HTTP transform，父 thread 继续使用 WebSocket。即使 proxy 用 426 让某个 session 降级到 HTTP，也继续以原生通道为唯一投递来源，不能临时切成 registry 注入。`env-key`／`provider-oauth` host 里它只是一个不被选中的占位（`env_key` 指向网关变量、`supports_websockets=false`，#8670）：订阅期创建的老 thread 元数据引用它，占位让 `thread/resume` 通过原生配置校验并拿到结构化 `modelProviderMismatch`，由既有历史分叉（#8171）保留对话；这类 host 的选择仍落在 `cindy_gateway`／`cindy_codex`，instructions 投递不变。
- proxy 不可用时不能假装 registry 仍有效：当前仅 `gateway-key` host 允许退化为直连 gateway，maker-core 会改走原生 `developerInstructions`；OAuth 与第三方凭证注入依赖 proxy，启动失败时 fail closed。

任何依赖宿主追加 instructions 的能力都必须复用 `isCodexProxyChannelReady`／`useProxyChannel` 的完整判定（host proxy active、thread 非 WebSocket、registry 注册 hook 可用），为每个 thread 选择且只选择一个投递来源；禁止按 API key／OAuth 另做一套推导，也禁止为了兜底同时走两条通道。未来若要在会话运行中刷新任意上下文，设计必须分别说明 HTTP registry 与 app-server 原生通道的更新入口，以及 start／resume／compact 后如何保持一致；原生通道没有运行期更新能力时，不得宣称 WebSocket thread 支持逐请求刷新。

#### ADR：Codex per-role 工具隔离不走 proxy 改写 tools

决策：不在 proxy 层改写 Responses `tools` 字段来让 Codex lead/worker/main 每个 thread 看到不同工具。

理由：

- Codex app-server 不支持单进程内 per-thread MCP 配置；MCP server 配置是 app-server spawn/config 层全局注入，thread/start 参数没有 per-thread MCP override。
- 另一个等价方案是按 profile 拆多个 app-server 实例，但会引入启动耗时、常驻内存、resume profile 匹配、shutdown 管理和 prompt cache 评估成本。
- Claude Code 侧的 `cindy_orca` 本身也是全局可见 + handler 拒绝。Codex 对齐这一语义即可，不为更强的曝光隔离付出多进程复杂度。
- 未来只有当 Codex app-server 原生支持 per-thread MCP 配置时，再重新评估。

### UI、协同 Tab 与 Worktree

普通聊天路由不再渲染独立 Worker pane，也不会在 Lead 变成 Orca Lead 后自动跳到 `/cc-agent/orca/<sessionId>`。当前主形态是普通 Lead route `/cc-agent/<leadSessionId>` + 右侧栏「协同」tab：Lead 仍由 `CCAgentSessionView` 渲染，Worker 列表与 focused Worker 会话流由 `apps/desktop/src/renderer/features/right-sidebar/plugins/orca-workers` 挂载。协同 tab 是 singleton，协同进行中常驻；点击 tab 的 X 等价于“结束协同”，会先弹确认，确认后 end team 并关闭 tab。

路由层：`/cc-agent/orca/:sessionId` 只保留为旧 deep link 的兼容 shim。它会转到普通 Lead route；若该 session 仍是 active Orca Lead，则打开/聚焦右侧栏「协同」tab，并把 `?worker=<workerSessionId>` 翻译为协同 tab state，随后清掉 URL query。Worker deep link 解析为 `/cc-agent/<leadSessionId>?worker=<workerSessionId>`，由 `CCAgentSessionView` 在普通 Lead route 中把 worker hint 翻译进协同 tab state 后清 query。实现见 `apps/desktop/src/renderer/lib/orcaSessionIdentity.ts` 的 `resolveSessionRoute`、`apps/desktop/src/renderer/features/cc-agent/OrcaWorkflowRoute.tsx`、`apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx`。

doc rail 不走右侧栏 tab，也不做 route navigate。WorkdirBrowseRoute 的窄聊天栏在 active session 是 Orca Lead 时复用 `apps/desktop/src/renderer/features/cc-agent/OrcaSplitView.tsx`；该组件现在仅服务 `/cc-agent/files/:sessionId` 文档模式，以 Lead / Worker toggle 同一时刻展示一个 pane。

Worker 不出现在普通 sidebar。renderer 用 `isOrcaWorkerSession(session) => session.orcaRole === 'worker'` 识别 worker，sidebar filter 直接排除 worker，见 `apps/desktop/src/renderer/lib/orcaSessionIdentity.ts` 的 `isOrcaWorkerSession` 与 `apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx` 的 `sidebarSessions` filter。worker deep link 会解析到所属 Lead 的普通 route，并通过 `?worker=` 一次性聚焦右侧栏协同 tab，见 `apps/desktop/src/renderer/lib/orcaSessionIdentity.ts` 的 `resolveSessionRoute`。

Worker 虽不进侧栏，它的出错与等待确认会汇总到所属 Lead 行（2026-10 用户裁决；出错与通用等待确认只覆盖本机 Lead，提问另按下述规则跨设备汇总）：Lead 行的状态点、项目折叠灯、rail 瓷砖、排序钉住与 Dock 角标都按「Worker 出错（红）> Worker 等待确认（蓝）> Lead 自己的状态」取一档，红 / 蓝同样盖过运行中；Worker 的完成不汇总。汇总只是读侧派生：来源是 Worker 自己在 `sessionAttentionStore` 里的 attention 与 Worker 投影（`workerProjectionStore` 中仍被持有的 Lead；已归档 Worker、已结束协同的团队不在投影里，自然不计），生命周期完全跟随 Worker 的 attention（重试 / 关横幅、Lead 重新派活、确认被回答即消失），点开 Lead 不会清掉，正在看该 Lead 时也照常显示。汇总结果**不得写回** `sessionAttentionStore`：那份会同步到 Main（Dock / 灵动岛 / 远端），并被「导航即已读」的被动清除抹掉，会破坏 Lead 自身的 attention 生命周期与完成保持判定。Dock 角标一个 Lead 只算 1，口径与侧栏行一致。逐行组件（`SessionItem` / `SessionCard` / `SessionStatusIcon`）只能用按 id 的 primitive 订阅 `useOrcaLeadWorkerAttentionKind`，聚合视图用 `useSessionAttentionKindsWithOrcaLeads` / `useOrcaLeadWorkerAttention` 与 `mergeOrcaLeadNotifications`。实现指针：`apps/desktop/src/renderer/features/cc-agent/lib/orcaLeadWorkerAttention.ts`、`workerProjectionStore.ts` 的 `listRetainedWorkerProjections`、`lib/appAttentionCount.ts` 的 `orcaLeadWorkerAttention` 入参。

待回答问题可跨设备汇总到主任务。点击时，协同面板选择 Worker 的代理 `sessionId`，
回答面板则展开 `executionDevice.remoteSessionId`（无运行设备时使用 Worker 自身 ID）。
真实任务的问题状态由 `makerChatStore` 或对应设备的活动镜像提供，问题出现和清除均更新主任务提示；
在运行设备本机查看远程 Lead 时，同样订阅真实任务的本机状态，不要求本机任务进入远程活动镜像。
主任务自己也有问题时优先回答主任务。列表补丁中的 `orcaLeadSessionId` 与
`orcaHasPendingQuestion` 还允许未打开聊天的控制端显示提示，兼容细则见
[手机任务列表活动快照](protocol-compatibility/mobile-home-session-activity-snapshot.md)。


Desktop 的「开启协同」与「创建新 Worker」共用 `CreateWorkerPopover`，表单按「让 Worker 做什么 → 首条任务 → 更多设置」
排列（2026-11-10）。预设只决定提交的角色名和任务框里带出的内容，不改变 Agent、模型、权限或能力，逻辑在
`apps/desktop/src/renderer/features/cc-agent/workerTemplates.ts`，记忆在 `state/workerCreationPrefs.ts`：

- **内置预设**与 `ORCA_PREDEFINED_WORKER_ROLES` 一一对应，只留主流分工里最常用的三类，依次为审查（`reviewer`）、开发
  （`developer`）、测试（`tester`）（用户要求精简，审查排第一）：拆解与规划由 Lead 承担。这份清单同时决定桌面「编辑 Worker」
  弹窗列出的角色，以及读不到被控端清单时手机与远程操作端列出的角色；已有 Worker 的角色名不受影响，不在清单里的名字
  按自定义显示。
- **用户添加的预设**：这一排末尾的加号原地变成角色名输入，起名并创建后这个角色留在这一排。最多保留
  `MAX_CUSTOM_WORKER_ROLES` 个，再添加时最久没用的让位。
- **所有预设都能移除**（用户要求），内置的也一样：移除按钮平时不显示，鼠标移到角色上或键盘聚焦到它时才出现在胶囊
  右上角；点击后先经确认弹窗（用户要求），确认后立即生效并清掉它记的内容。移除的内置预设只是不再列出
  （`removedBuiltinRoles`），用加号输入它的角色名或当前语言下的显示名（不分大小写）再创建一次就回来；这只影响这台电脑
  这个账号的创建表单（含从手机或另一台电脑操作它时看到的），不影响「编辑 Worker」弹窗。全部移除后这一排只剩角色名输入。
- **按最近使用排序**（用户要求）：创建时用到的角色排到最前（`recentRoles`），没用过的内置预设按默认顺序跟在后面，
  加号始终在最后。打开时选中第一个，也就是上次用的角色。
- **每个角色各自的记忆**（用户要求）：创建时记下这个角色的任务文字、权限和手动选定的模型路线，下次选中它时一起带回；
  没记过的字段跟随通用的上次选择，切换到这样的角色时表单当前的模型和权限保持不动。任务文字为空、超过
  `MAX_REMEMBERED_WORKER_TASK_LENGTH`，或就是内置预设自带的那句话时不记。模型路线沿用通用记忆的规则：按任务所在电脑
  隔离，SSH Lead 与选了其他运行设备时不记也不套用。项目、worktree 与运行设备仍然每次打开回到默认，不随角色记忆。
- **自带的首条任务**：「审查」「测试」检查的对象就是 Lead 已有的工作，没记过文字时在已有任务里带出一句话的任务
  （审查是「看一下 Lead 的工作，给出一些建议」，措辞由用户定：口吻放轻，不附加「不要修改」之类的限制）；新建任务的草稿还没有可查的
  工作（没有 `leadSessionId`），不带出。切换预设只替换空的或仍是带出原样的任务，用户正在写的内容保留。
- 角色记忆按账号隔离（`rolesByOwner`）：任务文字是用户内容，换账号后不显示。通用的模型与权限记忆（含 Agent 工具创建
  Worker 时读取的默认值）照旧在每次创建时更新，不受角色记忆影响。
- **以任务所在的电脑为准**（用户裁决）：角色清单、每个角色的记忆，以及不分角色的「上次选择」（上次用的 Agent、各
  Agent 的模型、权限、手动选定的路线）都只存在任务所在的那台电脑上。任务在另一台电脑（device-link 被控端）时，弹窗
  打开即向那台读（`maker:worker-roles:get`），读到后在没动过的表单上按它恢复；创建与移除改的也是那台
  （`maker:worker-roles:apply`），操作端不读不写自己的记忆。读到之前按首次默认值打开，不拿操作端自己的记忆垫底。
  那台版本太旧、没有这组通道时只列内置角色、不提供移除，「上次选择」沿用操作端原来的本地记忆（给旧版留的兼容）；
  一时读不到时保持首次默认值，创建时仍尝试写回那台。被控端 main 只转手：读的是 renderer 镜像过来的快照，写则转给
  自身 renderer 落回真源。协议细节见 [`protocol-compatibility/orca-worker-creation-memory-on-controlled-computer.md`](protocol-compatibility/orca-worker-creation-memory-on-controlled-computer.md)
  「协同创建 Worker 的记忆以被控端为准」。

权限与模型放在任务框底部一行，与聊天输入框同序（用户裁决）：权限在左，模型在右。项目与运行设备收在「更多设置」，
收起时显示当前取值，里面有需要用户处理的问题时自动展开。提交的字段与 `maker:session:enable-orca` /
`maker:worker:create` 的入参不变。界面验证见 `pnpm ui:check --page collab-start`。

**手机端**（`OrcaWorkerFormView` + `useOrcaWorkerForm`）是同一套规则的另一个操作端，始终读写任务所在的电脑：

- 打开表单即读那台电脑的清单，按它的顺序列出角色并选中第一个，带回它记的任务、权限和模型；读到时用户已经动过表单
  就只更新这一排。提交（含新建任务里确认协同草稿）后把这次的内容记回那台电脑；长按角色经确认后从那台移除。
  角色名、任务文字和按角色的记忆不写进手机的存储。
- 那台电脑读不到清单（版本太旧、一时连不上）时只列内置角色，不显示加号，长按无效，提交时不写。
- 判定规则与电脑端共用 `@cindy/maker-shared/orca-team`（哪些内置角色自带首条任务、输入内置角色的名字就是那个内置
  角色、换角色只替换没改过的任务）；文字各端自备。新建任务的草稿同样不带出自带的首条任务。
- 不分角色的「上次选择」也读写那台电脑（用户裁决）：角色自己没记过时表单从它起步，切 Agent 带出的也是那台电脑
  记的模型。手机本地的 `orcaWorkerPrefs` 只在那台电脑版本太旧、没有这组通道时沿用；那台电脑能读到时手机不读不写它。
  本页读到的内容只留在内存里，提交后同步更新，马上再打开表单时不用等那台电脑答复。
- 界面：一张卡片里是角色、任务和一行工具，工具行左边是只有图标的权限（对齐手机输入框里的权限圆钮），右边是模型；
  Agent、运行设备与目录收在「更多设置」。细则见 `apps/mobile/docs/mobile-design-guide.md` §4。

Worktree 是可选项。旧调用方与 MCP 不传新字段时，Worker 仍继承 Lead 记录的目录。
本机 Desktop 手动创建 Worker（包括开启协同的首个 Worker）可选择项目，并可为 Worker 单独新建 worktree。
项目每次打开默认当前项目、不记忆选择；列表依次为当前项目、当前 data owner 主动选择且成功创建 Worker 的其他项目
（本机独立记录，最多 10 项；默认当前项目不写入）、全局最近项目。当前项目按 Git 主仓去重，不额外提供 Lead 主目录选项；
Worker 项目历史写入时按规范化路径字符串去重，保留最近 10 条；
列表读取时按 realpath 身份去重，失败时退回规范化路径，显示和提交保留原路径；
列表以最多 4 路并发执行 realpath / stat，不逐项探测 Git；打开面板时读取 Lead 继承目录，
本次打开内保留列表，切换项目只探测选中目录，关闭后重新打开再现取 Lead 信息。
保留浏览文件夹，隐藏对话和从全局最近列表移除的入口。Worker 仍不写入 recent_workdirs。

新面板打开时由 Main 调用 resolveWorkerInheritedDirectory：在现有 resolveSessionGitDir 推断之上，
只采纳仍存在、真实 Git common dir 与 Lead 记录目录相同的遥测目录；跨 clone、嵌套独立仓库、
已删除或无遥测都回退记录目录。候选先按 realpath 后的 checkout 根目录比较：同一 checkout
始终保留记录目录；另一个 worktree 使用其根目录，若记录目录是 monorepo 子项目且同样的相对
路径仍存在，则保留该子项目位置。文件编辑产生的子目录不会改变 Worker 默认目录。
这个新封装不改变顶栏分支徽标，也不用于 MCP 默认继承。面板默认继承实际目录是 UI 行为；
工具省略 working_dir 时仍静默继承 Lead 任务记录目录，Agent 要共用当前 worktree 必须显式传参。
推断等于记录目录时不传 workingDir，否则显式传入面板展示的目录，再经现有目录与项目策略校验。

新 worktree 勾选及面板内改选的源分支不写回记忆；其他仓库的默认源分支只读主任务的仓库偏好（见上文 Agent 工具默认路线），同仓库沿用目标目录当前分支。换项目重置勾选、分支和 dirty 状态。资格取决于当前目标：
当前项目为 dialogue 或非 Git 时不提供；其他项目仅判断该目录。同目录默认源分支取 Lead 的 HEAD，同仓库其他目录取目标 HEAD，其他仓库先取主任务记住的源分支（不可用时回到当前 HEAD），
建树 baseRepo 则解析为主仓，允许从 linked worktree 再分出一个独立 worktree。
创建流程预留名额后用 Worker 自己的 sessionId 登记 worktree，再 bootstrap。选中 checkout 根目录时
与普通任务一致，只等待启动必读文件检出，全量 checkout 在后台继续；选中子项目时保留其相对路径，
等待全量 checkout 后进入对应子目录，若源分支没有该目录则回退新 worktree 根并记录警告。
失败补偿先等待本次后台 checkout 收口，
再在会话锁内走 cancelPrecreatedWorktree 的封存、preserveDirty 与所有权检查；保留结果写日志，绝不强删。
正常归档继续走已有快照与回收规则；仅继承 Lead（包括模型自建）的目录时不登记所有权，不回收它。

这套项目界面仅用于本机 Lead、本机运行设备；Agent 使用另一台电脑的供应商不改变任务目录归属。
SSH、device-link 控制端、手机端与其他运行设备维持原界面和行为；新增本机项目参数在这些入口被拒绝。
项目读取与标签读取使用仅本机 preload 方法，不进入 device-link allowlist；原创建协议只增加可选字段。
Worker 与 Lead 不同项目时在模型副行显示文件夹图标和项目名，同项目不额外标注。

Agent 工具也可通过 `new_worktree: { source_branch?: string }` 为单个或批量中的每个 Worker
新建独立 worktree。仅支持本机执行；SSH Lead、其他运行设备以及对话 Lead 未指定其他目标时
在预留名额和创建会话前拒绝。目标必须为有提交的 Git 仓库，省略源分支时同一仓库取目标目录当前分支，其他仓库先用仓库记忆，
记忆不可用时回到当前分支（分离 HEAD 时取当前提交）；创建、子项目路径保留和失败补偿复用上述面板流程。
`new_worktree` 的出现（包括空对象或非法值）与 `working_dir` 一样进入现有权限审批，
可信 MCP server 不得绕过；Full Access、Auto、Ask 仍按各自权限流程执行。
创建成功返回实际 `working_dir`，自有 worktree 另返回 `worktree: { path, branch }`。
`get_workspace_info` 的每个 Worker 返回 `owns_worktree`，有所有权时附同样的元数据；
所有权仅由 WorktreeManager 按 Worker sessionId 查询，不能按路径推断。继承 Lead 或模型
自行创建的目录不会成为 Worker 的自有 worktree。Pi 从动态 MCP 工具列表读取同一份 schema，
不维护另一份 Worker 参数定义。

`create_worker` / `create_workers` 的每个 Worker 可显式指定 `working_dir`（Worker
所在主机上已存在的绝对目录）。省略时仍继承 Lead 任务记录的工作目录（启动时的目录，
保持 #4332 的既有语义），不跟随之后 cd 或编辑操作推断出的目录。Agent 若希望共用正在操作的
worktree（含 git worktree add 自建的），显式传其绝对路径；需要独立检出时传 new_worktree。
显式 working_dir / new_worktree 按会话权限审批，返回的 working_dir 用于核对实际启动目录。
显式指定时，在 reservation、session
bootstrap 和首条任务派发之前校验并绑定，项目上下文与 agent 进程使用同一目录。
本机目录解析真实路径并检查目录及协同开关；SSH 目录通过继承的 remoteHostId 在远端校验，
探测前复用该主机的就绪/重连入口，不触碰其他主机；解析保留 shell 前置输出兼容与路径空格，
SSH 行协议不接受含 CR/LF 的输入或物理路径（含 symlink 目标），拒绝后不绑定其他目录。
不拿本机文件系统判断远端路径。无效目录或目标项目禁用协同时返回错误，不回退到 Lead
目录，也不创建 Worker。路径解析与会话落库均保留目录名中的空格。
运行期消费者同样保留目录身份：Git 初始化、仓库根探测与保存点清理只去掉 Git 输出的行结束符，
文档工具、历史筛选和 iOS 工具项目权限检查不得 trim 路径；trim 仅用于判空。
策略查询统一将 Cindy 托管 worktree 映射到 base repo，但运行目录与落库目录仍为实际 worktree；用户自建 worktree
保留独立项目设置。该参数不创建目录或
Git worktree，不改变供应商、模型与 Worker 创建权限偏好。
显式 `working_dir` 的单个或批量 MCP 调用走现有会话审批：Full Access 直接执行，Auto
审阅用户授权，Ask 使用现有确认；不得被可信 server 或缓存的 server 授权直接放行。
省略时保持原有静默继承；审批缺少工具名或参数证据时不静默放行。MCP 新建 worktree 参数与默认继承调整不在本次本机 UI 改动范围内。

### 协同运行时行为契约

自动输入经 `cindy_orca` 发起写操作时，需通过与 `cindy_helper` 共用的 Host 行动授权；主人私聊或经 Chat Server 核验的群内主人请求沿用普通权限流程，不增加行动确认卡。Lead 身份与协作开关只决定原有范围，不新增用户同意。普通用户任务的协作归属校验保持不变。普通 Lead 收到当前 active team 的 Worker 回报后，可继续该 team 的协作；Host 核验来源 Worker 与 team 的归属，并在执行前复查 team 仍然有效，不把回报视作向无关任务行动的授权。

跨电脑的 `create_worker` 进入 Auto 审批时，桌面和云端从本轮 `get_workspace_info` 与
`list_available_models` 的权威回包核实设备和模型来源。两项事实只适用于同账号、同一个 Lead
的当前已接纳输入，设备 ID、引擎、模型 ID 和供应商 ID 必须精确匹配。执行电脑声明本机内置模型
目录会广播变更时，该目录可提供来源事实。缓存或不完整的设备目录、未声明能力的执行端、其他电脑的
供应商、分享与插件引擎目录沿用原审批输入。
切号、输入或权限代次变化、已知的链路与目录变更使旧事实失效。审批仍依据用户意图和动作风险，
创建时仍由执行电脑复核准入。送审只附两项布尔值，无额外远程请求。

本节记录当前系统必须持续满足的运行时不变量。它们不是远期规划，而是 Lead / Worker 协同时已经依赖的行为契约。

#### Lead 派单与执行通道

1. **Orca Worker 派单不得由原生 subagent 冒充（状态：不变量）**<br>
   用户把任务指派给已有 Worker 的 role／label、要求 Lead 向 Worker 派单，或在 active team
   内按多个角色并行派单时，Lead 直接使用已知且匹配的 Worker 会话 ID；目标未知、有歧义或原映射已失效时才通过 `get_workspace_info` 核实。随后按场景通过
   `send_to_worker`（复用既有 Worker）／`create_worker`（显式新建一个 Worker）／`create_workers`（显式新建多个 Worker）进入 Orca 状态机；如果请求的 role／label 当前没有匹配的既有 Worker，Lead 必须先如实说明没有匹配项并征求是否创建，不能静默改派别的 Worker，也不能退回 native subagent。
   如果用户只泛称“Worker”且当前没有任何 Worker，Lead 同样必须先说明并询问是否创建；
   任务指派本身不等于创建授权。多角色请求必须在派发任何任务前解析全部 role／label；
   只要有目标缺失或创建授权未决，就不得部分派发，必须集中列出缺失项并先询问。全部映射
   和授权确定后，多角色请求必须在一个并行 tool-call batch 内一次发出：既有目标走
   `send_to_worker`，恰好一个授权新目标走带 `initial_task` 的 `create_worker`，两个及以上
   授权新目标走一次带齐 `initial_task` 的 `create_workers`；不能等待某个派发结果后才发
   剩余任务。Codex
   `spawn_agent` 或 Claude Code Agent/Task 的完成结果不能当成 Orca
   Worker 的完成。只有用户明确要求一次性 subagent／子代理且没有把任务指派给 Orca
   Worker，或明确要求不使用 Orca Worker 时，才走原生 subagent。

   Lead 启动时可从本队的活跃成员恢复唯一 Worker 的会话地址。多个候选时只使用仍匹配的既有 ID，
   启动提示只记录地址。角色和标签可在协同面板修改；按角色或标签选人时，本次派单尚未核实匹配项才查当前名单。按明确的 Worker 地址派单可直接发送。只读审阅直接回传发现和必要证据；实施任务按实际改动验证。
   独立复核按任务要求执行。验证证据可以直接写进回报，用户要求日志或失败排查需要时再保存文件。

   Lead 一次交代清楚任务和预期结果。影响 Worker 如何执行或判断完成、且它未必已知的背景、决定和限制，
   随单说明或提供它能直接查看的具体出处。简单追问可以只写一句，复杂派单按需分段；不强制模板、
   读取 Lead 历史或重复已知上下文。替换尚可能未读的旧单仍须给出完整替代指令并标明覆盖关系。

2. **实际执行通道必须披露并按同一通道验收（状态：不变量）**<br>
   Lead 汇总前必须按执行该任务的同一通道确认真实终态，并逐项标明
   `Orca Worker` 或 `native subagent`。原生 subagent 由 Codex
   `collabAgentToolCall`／Claude Agent/Task 任务卡展示标识、任务和终态，但不得写入 Orca
   Worker 状态，也不得触发 Orca Worker 完成提醒。native subagent lifecycle tools（包括
   `wait_agent` 或等价能力）只能管理用户明确要求的 native subagent，不得用来等待或管理
   Orca Worker。部分 Worker 报告先到时，Lead 只处理当前报告与必要追问，不主动等待仍在
   工作的 Worker；后续报告会作为新消息自动唤醒 Lead。实现指针：
   `packages/orca-workflow/src/orca-bridge-prompt.ts` 的
   `renderOrcaLeadSystemPrompt`，以及 `packages/maker-core/src/agents/codex/translator.ts`
   的 `handleCollabAgentToolCall`。

3. **只有真实异步派发才静默结束 turn（状态：不变量）**<br>
   `send_to_worker` 只有返回 `ok=true` 且 `wake_kind` 为 `resumed`／`already-active`／
   `queued` 时才算真实派发。`create_worker` 及 `create_workers` 的每个 created 结果，
   只有 `dispatched=true`、存在 `queued_message_id`，或
   `dispatch_outcome.kind=session-dispatch` 且 `dispatch_outcome.dispatched=true`
   （包括 `dispatch_outcome.wakeKind=queued`）时才算真实派发。Lead 只能据这些具体信号
   零输出结束当前 turn；工具失败、只创建 Worker 而没有首任务，或首任务未派发时，必须
   立即向用户报告真实结果，不能等待一个不会到来的 Worker 回报。`create_workers` 每次
   返回都必须先转告 `user_report`（若存在）并汇总逐项终态。多角色 batch 返回后还必须
   汇总其他工具的失败／未派发结果；若至少一个结果满足上述派发信号，只做这一次合并报告
   后立即结束 turn，全部成功且无 `create_workers` 必报内容时零输出结束。若没有任何任务
   派发，则报告结果后等待用户决定。所有情况都不得继续调用工具，也不 sleep、不 poll。
   实现指针：
   `packages/orca-workflow/src/orca-bridge-prompt.ts` 的
   `renderOrcaLeadSystemPrompt`，以及 `packages/lizi-mcps/src/xdt-helper/create_workers.ts`
   的批量结果契约。

3a. **回复引用协议外派发结果值才纠正，编号一律不核对（状态：不变量）**<br>
   收口核对只判闭集，不读 Lead 的散文，也不查账本：`wake_kind=<值>` 的值不在协议会返回的
   集合（`resumed`／`already-active`／`queued`／`created`／`provisioning`／`accepted`）里，那它就不可能是任何一次派发的
   结果——`provisioning` 是 `send_to_session` 建任务时 worktree 后台准备中的返回，`accepted` 是共享任务投递被接受的返回，两者也按同一套宿主投递协议放行。
   这个判断不依赖账本里存了多少条，也不依赖会话是否重启过。一条回复里引用多处时，
   逐处把值读完再判：`queued_v2` 不能被截成 `queued` 而放行；第一处合法不能掩盖后面那处。
   编号（`queued_message_id`／`message_id`／`dispatch_id`）一律不核对：账本只在内存里
   （24 小时、200 条），重启之后或过了保留期，一条真实编号与编造的编号在账本里长得完全
   一样，查不到不等于编造，放行才不误伤真话。命中一处即注入一条宿主纠正消息（点名是哪
   一处、是什么形状），同一轮至多一次，同一条假值在提醒窗口内不重复提醒；模型可以当场
   补派或改口。普通问答轮不含协议形状，不判。
   宿主仍记派发账（只来自真实动作，不来自模型输出），但核对不查它——它是流水，不是判据。
   Lead 收口不再需要额外工具调用，也不再存在声明入口、升级卡或能力开关；检查对正常派单
   完全无感，只在回复引用了协议不会返回的结果值时才说话。计划、分析、读文件都不构成派发，
   只有工具返回的具体派发信号才算。实现指针：
   `apps/desktop/src/main/maker-ipc/orcaDispatchClaims.ts`（闭集判定 + 每轮一次提醒）、
   `orcaTeamService.ts` 的 `handleLeadTurnSettled`、
   `sessionEventTerminal.ts` 的 lead 收口钩子，以及宿主提示行
   `chat.userMessage.orcaHostNoticeDispatchClaim`。与不变量 3 的分工：3 管「什么时候可以
   静默结束 turn」，本条只核对「收口时回复里出现的凭据是否有记录」。

3b. **收口闸门分三层，各自用可机判的输入（状态：不变量）**<br>
   三层共享一个原则：**只用宿主状态或宿主铸造的标识判，不读语义**。任一命中都在收口处拦一次
   （同一回合至多一次），注入纠正后不收口，让模型在同一 generation 内当场补做或改口。

   - **L0 凭据**：不变量 3a，零模型、零延迟。
   - **L1 判定**：只对本回合**零工具调用 + 零派发 + 有 Worker** 的 Lead 回合生效，避免正常
     干活轮付代价。把本回合末段文本与宿主事实（工具调用数、派发数、Worker 名）交给辅助模型，
     只要求回答「是否声称已经派活」。判定失败、超时（10 秒）、非布尔一律放行——闸门只减少
     误导，不能卡住会话。每回合最多判一次、最多拦一次。
   - **L2 欠账**：Worker 回报 `waiting` 且带问题时记账；同一问题跨两个 Lead 回合未被处理即
     唤醒一次，文案是「某 Worker 在等你的决定」并引用问题原文，不指控撒谎。`blocked` 不计入
     欠账（它等的可能不是 Lead）。Worker 再次回报或收到派发即清账。

   **L2 的输入依赖结构化回报**：`waiting` 与问题原文来自 `send_to_lead` 的 `report`
   入参（六态回报），该字段由结构化回报改动引入，尚未合并的上游分支里取不到；缺失时 L2
   静默不生效，不影响 L0／L1。L1 依赖辅助模型链，未配置即降级为不判定。
   实现指针：`apps/desktop/src/main/maker-ipc/orcaTurnGate.ts`（回合记录、判定、欠账）、
   `orcaRemoteWorkerBridge.ts`（记录 waiting 欠账、清账）、`orcaTeamService.ts` 的
   `handleLeadTurnSettled`／`clearRuntimeState`、`sessionEventTerminal.ts` 的每次事件计数。

#### 消息派发与 auto-bridge

#### Worker 结构化回报（六态）

`send_to_lead` **必须**携带 `report`：`state`（`waiting` / `ready` / `blocked` / `failed` / `dropped`，五态定义只写在 `state` 字段描述里）+ 单条 `question`、`summary`、`verification`、`risk`。必填约束落在工具 schema 上：能发但字段可选的结果就是没人填（#9818 上线后 184 次调用 0 次使用），所以不靠提示词反复说服。旧运行时（schema 缓存里没有该字段）仍按自由文本降级，宿主留一行 `send_to_lead without report` 日志供统计。

**回报内容是 Lead 要读的东西，不是宿主私货回执**：`report` 与 `message` 一起组成派发正文（`[Orca Worker report: <state>]` + Question / Summary / Verification / Risk），同时进
Lead 的消息流与历史记录。只放进回执等于没送——Worker 可以写一句 `Done`，但证据与问题必须随正文到达 Lead。

映射与结算规则（映射只有 `applyWorkerReportState` 一处，重复调用是最新一份覆盖）：

- `progress` **不进 `send_to_lead`**：它是遥测不是结论，走独立的 `report_progress` 工具——只经 Worker link 落 `latest_report` 并广播，从工具层就不接触派发、Lead 会话、队列与结算。`send_to_lead` 的 `report.state` 枚举（`ORCA_WORKER_SETTLING_REPORT_STATES`）只收五个终段状态，schema 层拒收 progress，处理器另有 fail-closed 拒绝（防绕过 schema 的直连调用）。远端桥（`orcaRemoteWorkerBridge.handle`）对载有 progress 的成功回执跳过结算——即便旧执行端经旧 schema 送达，派活也不得被遥测退役。本轮若没有终段回报，turn 结束仍走既有文本 auto-bridge。
- `waiting` 结算欠回报，映射时 worker 置 `idle`（不进完成待确认）。
- `ready` 结算欠回报，映射时按本轮终态置 `done`/`error`（既有语义）。
- `blocked` 结算欠回报，置 `done` 并携带 `question`：一轮干净结束、只是在等人回答，不是执行异常；问题随正文到达 Lead 后由 Lead 收口。
- `failed` 结算欠回报，置 `error` 并携带 `question`。`blocked` 缺 `question` 时 bridge 直接拒绝，不派发。
- `dropped` 结算欠回报，置 `done`：本轮没有产出任何值得看的结果，不单独提醒。

六态只存在于回报层与 Lead 的消息流，不向宿主面板投射任何标记或徽章：Worker 面板保持上游的 `idle/running/done/error` 与既有红/蓝/绿 attention（出错与等确认仍由 Worker 自己的 attention 汇总），避免宿主为 Lead 侧的工作流状态付出注意力预算。

映射的时序：终态先到时由终态侧映射；**终态先到、回报后到**（在途回执晚于 turn 终止事件）时由回报侧在同一 worker transition 内补映射，否则晚到的 `waiting` / `blocked` 会永久停在 `done`。每份新回报都覆盖 `latest_report`，后续消费者不读旧问题；settling 终段回报入档后迟到的 `progress` 不再覆盖（遥测不得洗掉已结算的结论）。

`worker status` 枚举保持 `idle/running/done/error` 不变——结构化状态属于回报层，不是新的 worker 状态轴（质量裁决与验收仍由 Lead 侧承担）。需人工处理的回报不另开一条 Worker 通知：任务的通知 owner 仍是 Lead（Worker 完成不单独通知的既有裁决），问题随正文到达 Lead 后由那一轮以 Lead 名义统一通知。远端 Worker（运行设备/SSH）第一期维持历史回读 + 文本回报，`latest_report` 由本机回报路径写入。

1. **忙碌目标不丢消息（状态：不变量）**<br>
   Lead/Worker 互发消息时，如果目标 session 正在跑 turn、存在 queue lock，或刚好在派发竞态里返回 `SESSION_RUNNING`，默认进入输入队列。只有发送方显式选择 `delivery='steer'` 时才按 1b 尝试同轮插话；auto-bridge 等系统补报永远不传 `delivery`。已尝试插话后的拒绝不能当成普通忙碌重发。实现指针：`orcaInterAgentDispatcher.ts` 的 `dispatchOrEnqueueOrcaInterAgentMessage`，以及 `register.ts` 的 `AgentInputCoordinator` wiring。

1b. **插话只由发送方显式选择，接管后不重复补报（状态：不变量）**<br>
   不设默认插话（2026-10-06 产品决策，#5505）。`send_to_worker` 与 `send_to_lead` 接受可选
   `delivery: 'queue' | 'steer'`，缺省 `queue`，旧调用行为不变。`steer` 只对正在运行的本机
   目标尝试：目标空闲时照常直发（不带原因）；运行时不支持 `sameTurnSteer` 或为 SSH 任务时
   照常排队并回 `STEER_UNSUPPORTED`；输入边界被占用时排队并回 `INPUT_BOUNDARY_BUSY`。
   插话成功回 `steered: true`；`send_to_worker` 的 `wake_kind` 仍为 Lead 提示词认可的
   `already-active`（插话是投递给已在线的 session），不必改动 Lead system 段。来源、原始正文和
   `delegated-continuation` 人类授权语义沿用原 Orca 消息格式，不经通用 `steer_session`。
   coordinator（`steerControlInput`）先恢复队列，禁止越过暂停、Stop、交互锁、待确认交互、
   恢复、凭证切换、其它插话和未完成的派发边界；发送方既然选择插话，允许越过更早的排队行。
   同一组守卫在异步筛查之后、provider 投递之前复核一次；插话绝不解除用户的队列暂停。
   session 对象与 turn generation 必须在准备后及 provider 投递前复核。
   插话并入对方正在运行的 turn，不开启新 turn：accepted/commit 回调接管的是「新 turn」的
   running／auto-bridge 身份，插话成功时一律不运行（否则会给已在跑的 Worker 另建一份
   pending，旧 terminal 收口后它再无 terminal 可结清）。Lead→Worker 插话由该 turn 原有的
   auto-bridge 回报；Worker→Lead 的回报结清由 `send_to_lead` 自身完成。插话进一个不是
   Lead 派发的 Worker turn 时不会自动回报，这是有意保持简单的已知边界。
   回执不确定而 coordinator 已将同一 `clientId` 保留在暂停队列时，dispatcher 返回 queued
   （`STEER_UNCERTAIN`）接管结果，不再 enqueue、不解除暂停，并按普通排队登记回调（之后若
   被 drain 就是新 turn）；bridge 立即结清回报，避免 terminal 再补一份。输入筛查拦截
   （`rejected`）是确定拒绝，直接返回失败，不得改走排队重试；其余未投递且无保留行
   （`not-attempted`）才回到普通直发/排队路径。
   device-link / 手机控制场景由被控 Desktop 执行同一判断，不在控制端另外发送。
   实现指针：`AgentInputCoordinator.steerControlInput` 与
   `OrcaInterAgentDispatcher.dispatchOrEnqueueOrcaInterAgentMessage`。

1a. **空闲 live 直发前必须先做换窗预检（状态：不变量）**<br>
目标空闲且已有 live session 时，dispatcher 仍走 `session.send()`，不经过 `sendToSessionInternal()`。这条直发必须先调用与用户发送相同的 `prepareUnhealthySession`：满窗或当前进程内 `needsRollover` 锁存时关闭旧原生窗口，再 `getLiveSession`。不能把 inter-agent 消息打进应被丢弃的旧窗口。prepare → 重新取 live → send 整段必须复用 `sendToSessionInternal` 的 per-session 锁；锁已被占用时先排队，不要把 in-flight prepare 当成健康状态继续直发。没有 live 后释放锁再走 `sendToSessionInternal`，避免自己把自己排队。实现指针：`orcaInterAgentDispatcher.ts` 的 live 分支，以及 `register.ts` 注入的 `prepareUnhealthySession` / `withSendToSessionLock`。

1d. **空闲 live 直发前必须先补齐 Orca 装载（状态：不变量）**<br>
runtime 已在线的 session 之后才成为 Lead（例如从协同面板开启协同）时，宿主只写 role 并对 live handle 调 `setVendorOptions`；Lead 说明要到 runtime 重建时才由 `bootstrapSession` 注入，`isOrcaMcpHydrated` 在此之前为 false。用户发送在 `sendToAgentAccepted` 内按该标记重建；inter-agent 直发不经过这个事务，必须在 `prepareUnhealthySession` 之后、重新取 live 之前调用同一套重建（`MakerSendTransaction.hydrateActiveOrcaSession`），并留在同一把 per-session 锁内。漏掉这一步，Worker 回报会开启一个没有 Lead 说明的 turn，Lead 可能直接以空回复结束（2026-11-10 实报：面板新建的 Worker 回报后，Lead 等到用户发话才响应）。已装载时不读库、不重建；重建失败不阻断投递：旧 runtime 仍在就照旧直发，已关闭则落到 `sendToSessionInternal` 的 lazy-resume，由它按持久化 role 启动。实现指针：`orcaInterAgentDispatcher.ts` 的 `hydrateOrcaSessionIfNeeded`、`makerSendTransaction.ts` 的 `hydrateActiveOrcaSessionIfNeeded`，以及 `register.ts` 的注入。

1c. **图片附件仅限本机目标，走既有附件通道（状态：不变量）**<br>
   `send_to_worker` 与 `create_worker` / `create_workers` 的 `images` 参数接受两类地址：
   用户在会话里贴的图用受管地址（`cindy-media://blobs/` / `xdt-image://`，即上下文
   `<cindy-host-image-references>` 的 uri），Lead 自己落盘的文件用本机绝对路径；
   经 `resolveOrcaImageAttachmentInput` 归一为可读图片文件（非图片一律拒）。张数上限 8，
   目标 session 的 DB 快照带 `remoteHostId` 时必须拒绝，
   不降级为纯文本（静默丢图是产品错误）。dispatcher 入口经 host 注入的
   `validateImageAttachments` 做校验；直发时 image block 跟在格式化文本后，
   排队/插话时文件挂在 entry `files`，drain 由 `buildMakerUserMessage` 还原成同样的
   block 序列；`update_queued_message` 重建只改文本字段，files 随 `...entry` 保留；
   `merge_queued_messages` 把其余被合并条目的图片按队列顺序并入保留条目。带图消息的
   `persistedContent`（DB/展示）仍是纯文本协议，
   队列气泡不预览图片（已知边界）。实现指针：`orcaInterAgentDispatcher.ts` 的
   `imageFiles` / `agentMessageTextWithImages`、`orcaImageAttachments.ts` 与 `register.ts` 的
   `validateImageAttachments`。

1d. **下一轮自动派发队首连续消息（状态：不变量）**<br>
   coordinator 在自动 drain 或用户恢复队列时选择队首连续的一段；不等待新消息，不改变顺序，不额外调用插话。
   仅同一来源任务（senderSessionId + senderBotId）、同一 Orca Lead 发给同一 Worker 的消息、
   同一目标 Lead 收到的 Worker 主动回报（可来自不同 Worker）或同一目标 Lead 的系统兜底回报，且派发设置
   （model / effort / permissionMode / workingDir / createOpts 含 planMode / vendorOptions、来源设备等）一致才合批；
   真人输入仍逐条派发；scheduler、插件与群消息等独立回发、带主人授权的委派、非 session 来源的授权守卫、合成触发、恢复、重试、优先中断、来源不明的条目单独派发。
   普通 send_to_session 的每条 taskAction guard 在内容筛查之前和落库前独立校验；已撤销的条目独立结清，其他条目继续派发，
   暂时无法检查则保留未派发条目供重试。重新启动后丢失的授权不能凭来源恢复。
   停点、编辑锁、/compact 分界及恢复暂停均不能跨越，恢复暂停期间每条 Worker 回报必须独立具备恢复资格。
   最多 8 条、预估批次正文含包装不超过 32000 字符；首条必发且不截断。通过宿主内容筛查的成员
   一次交给引擎，其他任务来源批次仅在该次模型载荷中注明数量和条目编号；每条保持原 clientId、正文、附件、来源、
   独立自动审核原话、落库行与 accepted / commit / rollback 回执。新批次每行的可选 agentMeta.queuedBatchHeadClientId
   指向同一队首（首行指向自己），不标为插话；回退按一次原生派发计数。Orca 协同消息仍不支持直接回退；其他任务来源批次定位到首行，预览列出所有同批撤回消息，
   提交须确认预览所列身份，跟随行禁止编辑重发。旧缺省字段与既有插话行沿用原有计数行为（Codex 插话回退的既有轮次计数问题见 #15286）；
   未送达且结果确定时恢复原顺序，未知送达结果不自动重发。每个成员的结局不差于它单独派发时：
   派发前停止、启动失败或会话关闭时队首按单条处理（取消行加重试入口），后续成员按原顺序回到队列：
   未落库的原样回队；已落库或写入中的成员不撤回原行，改以重试副本回队（`supersedesUserClientId` 指向原行，
   沿用单条重试的 recoverySourceClientId 链路，派发后取代原行，历史不重复），用户发新消息时副本按队列顺序发出，显式暂停不解除。
   副本带已接受附件重放标记，标记以独立快照记录落盘，旧版本读取时忽略。Stop 时已回滚的 accepted 回执不在副本上重跑，与单条重试一致。
   派发后零产出失败时，克隆重试按原顺序把整批一次交给引擎，人工重试的每个克隆各自取代旧行，有产出时只续跑；
   额度等待快照附带已落库的后续成员，重启后仍整批重放，队列快照不保存重放关联，重启后剩余副本逐条派发。
   自动重试在派发前被丢弃时，后续克隆随队首一起丢弃；控制重试的授权逐条绑定到每个克隆，撤销后整批都不再发送。新批次不写合并后的队列行或合并身份。
   主动回报与系统兜底回报不混批。主动回报的模型正文以 `[N worker reports, in the order they were sent]` 开头，
   沿用正文之间的分隔符，逐条保留自己的 Worker 身份前缀与历史来源；
   混合发送方的主动回报之后仍有排队消息时，Queue note 逐条列出来源名称，不以队首发送方代称「same sender」。
   系统兜底回报的模型正文仍以 `[Auto-bridged batch: N worker reports]` 开头，按顺序保留每条
   `[From Orca Worker ...(worker_id)]` 身份前缀、`[Auto-bridged: ...]` 状态及正文，历史和访客只使用各行原有可见内容。
   旧版本合批仍兼容：`origin.autoBridgeBatchCount`、`mergedDeliveryClientIds`、durable `members` 原样恢复与结算，
   不再次合批；旧批次展示保持数量型标题与访客脱敏。Worker 主动合并的身份转移及取消回执仍须等待完整快照保存；
   普通编辑与主动合并不继承自动恢复资格，不能抹掉尚未结清的交付 ID。
   实现指针：`queuedTurnBatch.ts`、`agent-input-coordinator.ts` 的 `selectDrainBatch`、
   `makerSendTransaction.ts` 的单次发送逐条持久化。回归见 `agent-input-coordinator.test.ts`、
   `orcaInterAgentDispatcher.test.ts`、`makerSendTransaction.test.ts`。

2. **accepted 才能产生运行副作用（状态：不变量）**<br>
   只有底层 send accepted 后，才能把 worker 标成 `running`、建立 auto-bridge pending 并广播 UI；dispatch 失败必须 rollback 到 accepted 前状态，且 rollback 不得覆盖已有终态。实现指针：`orcaTeamService.ts` 的 `dispatchResolvedWorker` 与 `rollbackAcceptedDispatchState`。

3. **queued accepted 也要同样结算（状态：不变量）**<br>
   如果 inter-agent 消息进入队列，accepted callback 必须与直发路径保持同样的 settle / rollback / discard 语义，避免 auto-bridge pending 泄漏。accepted 只表示临时接管 worker 的 running／auto-bridge／manual-interrupt 身份；只有 vendor dispatch 成功后才 commit。直发／恢复路径 accepted 后若因 `SESSION_RUNNING` 转回排队，必须先 rollback 本次临时接管，再等待下一次 accepted；accepted 生命周期函数自身失败则必须回滚并取消 vendor dispatch，不能让普通 callback 异常被吞后留下半套状态。旧 terminal 若撞上这个窗口，必须先释放 worker transition 锁，再等 commit／rollback：commit 后旧 terminal 作废，rollback 后恢复旧身份并继续最终收口；不得持锁等待 settlement；rollback 也不得覆盖 provisional 期间产生的更新 manual-interrupt 标记。若 Stop 在 provisional 窗口写入了更新标记，rollback settlement 必须携带最终保留的 manual identity，等待中的旧 terminal 重绑该 identity 后再收口，不能继续拿最初快照把自己判 stale。实现指针：`orcaInterAgentDispatcher.ts` 的 queued accepted callback API、`orcaTeamService.ts` 的 provisional dispatch settlement，以及 `register.ts` 的 `AgentInputCoordinator` callbacks。

   Worker 的首次输入直发和排队 accepted 均复用任务操作凭证；在任务接收的异步生命周期更新前后复核。拒绝派发时沿原有 provisional 回滚与 Worker 清理流程，不因 Lead 由插件创建而增加来源检查。


4. **worker 主动回报会结清自动回报态（状态：不变量）**<br>
   本机持有 Session 的 Worker（含 SSH Worker）主动 `send_to_lead` 被直发接收、入队或同轮插话接收后，只把本轮 auto-bridge 的 `pending` 置为 false，**不写 done**。回报身份保留到产品终态；真正结束才写 done / error，手动停止仍为 idle。已回报的轮次不再自动补报，失败投递仍欠回报；同轮多次显式回报各自送达，结清幂等。末步回报后的终态沿原事件即时收口，不加轮询或延时。实现指针：`orca-bridge-mcp.ts` 的 `send_to_lead` 与 `orcaTeamService.ts` 的 `captureLocalWorkerReport` / `handleWorkerTerminalTurn`。

   回报在投递前捕获本轮身份，迟到的 queued accepted 不再结算；B 派发临时接管期间，A 的回报只能结清捕获的 previous pending，B 回滚不能复活 A 的欠账，B 提交不能被 A 清掉。产品终态与回报结算经同一 Worker transition 锁串行修改；等待投递、回报或 provisional settlement 必须在锁外，自动回报完成后再核对对象身份，不能删掉新一轮。无 Lead 派单的用户直接轮次不建立欠回报账。自动续跑 / host continuation 会推进 vendor generation，不能用派活时的 generation 拒绝同产品轮次的回报；只有未被 suppress、未被恢复接管的产品终态才同步记录 Session 实例与 generation（先于终态处理的异步等待）。此后直发 B 的回报照常送达，但不能结清 A 的欠账；终态前已开始投递的 A 回报仍可结算，末步回报无需延时。所有本地终态写状态前均按 main Session 实例 / generation 隔离；用户直发新轮不替换旧回报身份时，旧终态仍结清自己的欠回报（捕获时已手动停止则静默移除，否则未回报才自动代报），但只移除同一旧对象，不写新轮状态、不清新轮的手动停止或 provisional 状态。运行设备 Worker 的 `settleReportedWorker` 与 remote commit 仍沿原有持久结算语义，本地规则不扩展到运行设备代理。

   `hasPendingWorkerReports` 只统计仍欠回报的 Worker，不代表仍在运行的 Worker。最后一份回报被接收时，沿已有 `onLeadWorkerReportsSettled` 通知灵动岛；Lead 自身忙碌或有队列时仍由其现有完成规则处理。相较旧实现等 Worker 终态再清 pending，这可能更早解除 Lead 的完成暂缓；不另增加「Worker 仍在工作」条件。

4a. **冷启动 Lead 的回报先留存，再恢复投递（状态：不变量）**<br>
   宿主接管 `send_to_lead` 时先核对 Worker 关系，不为取得 Lead 实例提前启动远程 Agent。
   Lead 尚无运行时的报告进入原输入队列；快照持久化成功前不返回 queued，也不派发。
   未确认入队的内部回滚沿用资源与回调清理，但不发布用户取消回执；快照失败不能把欠回报结清。
   回滚只作用于本次新入队且未被替换的对象；编辑／合并后的新对象及原有同 ID 输入不得被旧失败清理。
   排队条目接管 accepted 回调后，旧入队失败不得撤销替代项的回复捕获；未入队失败只释放本次注册，不能清掉同 ID 的已有或较新注册。
   入队结果未知仍保留交接身份，等待核实或人工处理，不自动重放；真实撤回／Stop／清空继续保留取消语义。
   手动回报与本机 auto-bridge 共用这条路径。保存失败仍欠回报，不能声称已经接收。
   主进程重启后只恢复当前账号、有效 Worker→Lead 关系且 Lead 为 active 的待投递报告；
   普通排队输入继续暂停，已落库 clientId 与清空边界沿用原有去重。内部恢复标记不接受
   renderer／远控传入，也不进入投影。停止后持久阻止自动恢复，重新尝试由用户发起。
   恢复后新到的受信报告也可在到达队首时跨越恢复暂停，不放行前面的普通输入；
   Stop 与回退历史共用报告暂停边界；显式暂停期间新到的报告同样持久保留停止状态，
   Stop 与回退历史的报告停止标记不依赖队列长度，即使没有待发项，也随既有快照原子保存。
   公共 `INPUT_STOP` 在冷会话中也先同步取消执行，再合并尚未恢复的旧队列，等待停止标记落盘
   后才返回确认；旧输入保持暂停，显式保留队列的 Stop 不被普通新输入解除，读写失败不返回成功。
   恢复前按 ID 撤销本任务旧的额度等待并等待删除落盘；异步校验途中发生的 Stop 也禁止重装旧续跑。
   停止确认不使用读取失败时的默认空记录；迟到校验须重新核对持久记录 ID，不能复活已取消的等待。
   回归见 `agent-input-coordinator.test.ts`
   的首次冷 `INPUT_STOP` 与并发恢复用例。
   新报告的直发、插话与排队均服从该标记；明确继续／重试或用户输入才解除它，自动输入不解除。
   重启后不会绕过用户暂停；回退历史锁尚未释放时，即使原队列为空，新报告也保留此边界。
   快照仍为 JSON 数组，停止标记是无 clientId 的 Main 元数据记录，不进入消息、计数、回执或远端投影；
   旧版读者忽略该记录并保留真实队列项，旧版自身不提供空队列停止跨重启保护。
   用户编辑或合并报告后不再继承自动恢复资格；`orcaReportDeliveryFence` 只保留 Main 持久化屏障，不授予恢复能力。
   排队发送、插话和在途快照共用该屏障，去资格快照未完成或写入失败时不进入发送；屏障不接受 renderer／远控传入，也不进入投影。
   报告准备失败的自动重试只进入原队首的持久保护入口，不先执行可能立即启动另一条路由的 runtime fallback；普通中断的 fallback 保持原行为。
   启动前先持久标记本次尝试结果尚未确认；
   若进程在分配或授权途中退出，保留报告等待人工重试，不把在途尝试当作从未发送的队列项。

   运行设备 Worker 向 Lead 实际交接前，在既有 `pending_remote_report` 中保存报告 clientId、
   本次覆盖的派活 ID 与自动回报游标；不增加消息正文副本或 wire 字段。队列已提交而远端
   等待记录尚未结清时，重启先查本机 Lead 回执：pending／accepted 代表已交接，removed
   代表用户已撤回，均只精确结清覆盖的输入，不再生成报告；unknown 或读取失败保留记录，
   不自动重放。核对不依赖运行设备在线，也不清除后续派活或把自动错误终态改成 done。
   待应用的路由可能提前分配或启动 Agent，宿主持有身份的报告先进入持久队列，由队列的在途
   标记保护这段恢复；没有待应用路由的正常报告保持直发。准备历史或队列参数时尚未调用投递
   入口的失败，返回明确未交接证明，允许原恢复流程重试；
   一旦调用入队、插话或发送入口，抛错不能充当拒绝回执（包括 `SESSION_RUNNING`），仅有明确
   拒绝才恢复可重试状态。该证明只用于宿主持有的报告身份，普通输入沿用既有异常与排队语义。
   同一 Worker 的报告交接串行，派活与持久化仍复用原入口；每次新显式报告使用独立身份。
   新显式报告可原子接管旧的未知交接记录；自动回报只允许经派活回执与历史核实的新输入接管，
   新显式报告保留重叠输入的旧未知交付链；新报告明确拒绝时恢复该防重放证据，重启后同样成立，不恢复已被新工作替代的旧独有输入。
   不因队列新增输入就重发旧报告。接管在一次写入中替换身份与旧独有输入，失败保留原记录，
   不把旧的未知报告标成成功、不推进它的游标，报告正文仍保留在运行设备的任务历史中。
   恢复队列的报告在真正 accepted 时，使用当前 bridge provider 补建 Lead 回复捕获，
   并复用原 accepted rollback；恢复检查本身不启动捕获、不标记 Lead 正在运行。

   报告尚未接收且启动失败已确认属于原电脑建链阶段的瞬时故障时，复用现有自动续跑
   退避与次数上限，重试同一队首和 clientId，显示既有重新连接活动。
   退避期间其他 Worker 的报告只按 FIFO 入队，保留队首报告的恢复令牌与宿主定时器；
   不视作用户接管，不重置重试预算。用户输入、停止和非报告输入沿用原有接管边界。
   分配、授权以及已分配后的执行电脑／能力失败不能重跑整条启动链；安全探测只在原步骤内有界补试。
   权限、额度、容量、版本不支持和未知原因保留报告并沿用分类错误提示；`unknown` 不等于离线。
   恢复不重启 App、不拆共享 relay、不影响其他任务，不新增服务端接口或迁移。

5. **手动中断不 auto-bridge（状态：不变量）**<br>
   用户手动 stop / abort worker 后，terminal turn 不应把最后消息 auto-bridge 给 Lead。实现指针：`register.ts` 的 stop / abort IPC handlers，以及 `orcaTeamService.ts` 的 `handleWorkerTerminalTurn`。

5a. **自动续跑窗口内的 vendor 终态不是产品错误（状态：不变量）**<br>
Worker turn 被 vendor 报终止型 error，但 interrupted-turn auto-resume 仍 pending / deferred 时，不得 auto-bridge「异常终止」，也不得把 worker DB 标成 `error`。同一失败轮随后的 unclaimed `done`（Codex/Claude 的 error→done 尾巴）同样不是产品终态，不得 `handleWorkerTerminalTurn(status:'done')`：那会把仍在续跑的 worker 标成 done、清掉 auto-bridge runtime，并让后续 L3 surface 命中终态短路而漏报。零输出 / 纯 tool 失败轮没有 assistant persist id；用户接手还会 force-flush suppressed entry 并清 pending。这条失败轮 completion tail 必须独立于这两份状态，按失败轮的 `sessionTurnGeneration` 活到配对 `done` 被消费，且不得在用户 enqueue 时清掉。新 attempt 的 token-bearing running 才丢掉它，以免误伤续跑成功后的产品 `done`。没有配对 `done` 的旧 tail（SDK / event loop crash 等）不得靠 `status(true)` 无 token 一直活着：后续普通用户 / Orca 新 turn 常常没有 `turnAttemptToken`，其更大 generation 的 `done` 不是这条尾巴，必须照常 `handleWorkerTerminalTurn`。auto-bridge pending 必须保留，以便续跑成功后的真实 `done` 仍能桥接。仅当续跑耗尽、被拒绝、或作为产品失败 surface 时，才用当初压住的 terminal payload（含 capture 身份）恰好一次调用 `handleWorkerTerminalTurn`。flush / discard / 用户接手 / 手动 stop 不得走这条收口。实现指针：`register.ts` 的 event adapter、`autoResumeBookkeeping.ts` 的 `shouldSkipOrcaWorkerTerminal` / `noteFailedTurnCompletionTail` 与 suppressed-error surface 路径。

跨设备自动回报遵守同一边界：`orcaRemoteWorkerRuntime.readDelivery` 检查运行设备投影的
`turnInProgress`、`autoResumePending`、`usageLimitWait` 及队列里的隐藏 `autoResume` 输入。
退避、排队或派发准备不能因 vendor 暂时空闲而回报进度、清除派活身份或累计缺少回复次数；
历史读取后复核一次，若恢复已开始则丢弃该次候选和分页游标，待真正结束后从最新历史重读。
后续插话的恢复按 `retrySourceClientId` / 输入身份隔离；`queue-head` 恢复先用 `clientId` 定位队列项，
再核对它的原始输入归属，不能用无关插话的额度等待挡住已完成的派活回报。宿主放弃恢复后仍按原错误边界收尾。
旧端字段缺省保留兼容行为。回归见 `orcaRemoteWorkerRuntime.test.ts` 及
`agent-input-coordinator.test.ts` 的真实协调器与轮询器组合用例。

6. **Lead 只能管理自己的排队消息，撤回必须结清 accepted 暂存（状态：不变量）**<br>
   `get_worker_queue_status` / `update_queued_message` / `cancel_queued_message` 经 `resolveWorkerRef` 按 caller Lead 归属校验后，只允许操作目标 worker 队列中 `origin.kind='orca'` 的条目（worker 队列中的 orca 条目只可能来自其 Lead）；队列可见性口径是「看得全、只能动自己的」（2026-07-21 产品决策）——用户手打与 scheduler 排队条目对 Lead 正文可见（供基于完整队列内容编排），pre-dispatch active / direct steering 条目也必须出现并标记 `consuming=true`，但非 Lead 条目不可改不可撤（`NOT_LEAD_MESSAGE`）。`get_workspace_info` 与 `get_worker_queue_status` 的 `queued_count` 都必须使用这份完整 inspection 的 `messages.length`，不能让 workspace 只数 pending。修改是整条正文替换，必须经 `rebuildQueuedOrcaLeadMessage` 按原派发格式重建 `text` / `persistedContent` / `chatMessage.content` / `origin.displayText`，身份字段（clientId / createOpts / createdAt / senderLabel）锚定原条目；不许直接调 coordinator 的 `updateText`（会破坏 orca 派发格式耦合）。撤回必须走 coordinator `remove`（触发 `onDiscardedQueuedMessage` → dispatcher 丢弃该 clientId 的 accepted 暂存回调，与 Stop 清队列同一条 settle 路径），否则 accepted 回调表泄漏。steering 中的条目一律拒绝（`MESSAGE_CONSUMING`）。实现指针：`orcaTeamService.ts` 的 `resolveLeadQueuedMessage` 与队列控制方法、`orcaInterAgentDispatcher.ts` 的 `rebuildQueuedOrcaLeadMessage`、`agent-input-coordinator.ts` 的 `replaceQueuedMessage`。

7. **中断是“预留下条输入 + 优雅停旧 turn”的单次原子操作（状态：不变量）**<br>
   `send_to_worker` 公开 schema 保持普通直发／排队语义，不带 interrupt 字段；`interrupt_worker` 是唯一公开中断入口。两者进入 `OrcaTeamService` 同一个私有 dispatch 路径，以内部 normal／interrupt mode 分流，不能把 `interrupt_worker` 实现成 stop + send 两次工具调用。interrupt 必须复用 `buildQueuedOrcaInterAgentMessage`、accepted 回调、host acceptance stamp、clientId 去重与持久化链路；队列恢复完成后，在无 await 的 coordinator 临界区把新消息插到现有 pending 队首，并在 emit／drain 之前同步发起旧 turn 的 graceful stop。消息在 `unsupported`／`unconfirmed` 时仍保留队首，不硬 abort；用户暂停态不得被解除；stop adapter 抛错／拒绝或结果为 `unconfirmed` 时，`queue_paused` 必须读取 coordinator 当前投影，不得默认成 `false`。`lead_interrupt` 必须在旧 terminal 唤醒 drain 前同步捕获，旧 turn 不 auto-bridge，也不得覆盖已 accepted 的新 turn 状态；下一次 accepted dispatch 清理标记。整个流程从预留前到 stop 结果确认都计入 `activeWorkerDispatches`，与 done 确认互斥。
   `onReserved` 可返回同一次停止请求的等待票据：本机 coordinator 仍同步调用，远端适配器等待票据后再投递替换消息，不能额外调用第二次 abort。票据吸收错误仅为等待结算，真实停止结果仍由 TeamService 原 stopPromise 返回。

8. **多条合并必须一次校验、一次交换、一次持久化（状态：不变量）**<br>
   `merge_queued_messages` 只接受至少两个不重复、按活队列顺序连续、pending、非 consuming／steering、由当前 Lead 发出的消息。durable restore 必须先成功；之后同步重读到一次性数组交换之间不得 await。任一消息缺失、次序变化、非连续、非 Lead 或已 consuming 时，整次零修改并返回 `QUEUE_CHANGED` 与最新完整队列，不能部分合并。survivor 保留最前目标的 clientId、队列位置与 `hostAcceptedAtMs`；移除项必须逐条走 discard settlement 结清 accepted 回调；最终只 emit／持久化一次，不暴露中间快照。`update_queued_message`、`cancel_queued_message` 继续保持单条语义，不得多步模拟合并。

9. **排队后转插话与调整顺序复用同一边界（状态：不变量）**<br>
   `steer_queued_message` / `move_queued_message` 与 cindy_helper 的
   `steer_session_queued_message` / `move_session_queued_message` 走共享
   `createSessionQueueControlService` 的定位、授权与竞态分类，宿主侧统一由
   `createQueueReorderAdapter` 判定运行态、能力与远程任务，再交给
   `AgentInputCoordinator.steerControlInput({ queuedClientId })` 与 `move`。转插话不改正文与身份；
   没插成时消息原位保留并回 `NO_ACTIVE_TURN` / `STEER_UNSUPPORTED` / `INPUT_BOUNDARY_BUSY` /
   `STEER_UNCERTAIN`。`position` 是等待中消息里的最终下标（0 = 最前，超出放最后），返回实际落点。
   授权：worker 队列只开放 Lead 发的 orca 条目（`NOT_LEAD_MESSAGE`）；省略 `worker_id` 时只开放
   调用方自己队列里的 orca 条目（`NOT_ORCA_MESSAGE`）。cindy_helper 只开放调用方自己发的
   消息，或自己队列里来自其它任务 / 协同成员的机器消息；用户手打、伙伴委派、插件与定时任务
   条目有各自的接受簿记，一律不开放。用户界面同样允许把协同排队行转为插话（编辑仍禁止），
   插话绕过 drain，因此 coordinator 在每次 provider 接受插话后调用 `onSteerAccepted`，由宿主
   释放该 clientId 排队时登记的 Orca 回调（不运行，理由见 1b）。排序同样遵守编辑锁：
   用户正在编辑的行不可移动（`MESSAGE_CONSUMING`）。

10. **停点(held)是用户独占的队列闸门（状态：不变量，2026-10-31）**<br>
   用户在会话队列里可以把某一条挂起为停点：`AgentInputQueuedMessage.held === true`，
   队列里至多一条，由 `AgentInputCoordinator.hold/releaseHold` 原子维护（新停点清旧停点、
   单次 emit），随队列快照持久化。它和 `queuePaused`（Stop／崩溃恢复）是两个独立闸门：
   队首被 held 时 `explainDrainBlockGate` 返回 `queue-head-held`，同一队列里的排队
   `/compact` 也一起停；Stop 不清除停点，恢复停点后队首立即派发。删除停点条目时停点
   后移到原位置的下一条（删除不等于恢复自动发送），编辑保留停点。FIFO 之下停点之后
   的条目同样不派发，也不提供第二个停点按钮；停点条目不接受插话
   （`MESSAGE_HELD`）。协同侧可观测：`get_worker_queue_status` 每条返回 `held` 并在
   顶层返回 `queue_held`；`send_to_worker` 的排队回执带 `queue_held`（说明本条只是
   入队、不会自动执行，否则 Lead 会等一个不会到来的回报）；`merge_queued_messages`
   区间含停点返回 `QUEUE_HAS_HELD`（整次零修改）；合并还会在同步替换回调里按最新条目
   再判一次，避免异步权限复核期间刚设的停点被合并删除。`move_queued_message` 拒绝把
   其它条目**跨过**停点（`QUEUE_HELD_BOUNDARY`，前后两侧各自区间内的排序仍可用），
   停点条目自身可以移动。Agent 侧与插话同地位：`hold_session_queued_message` /
   `release_session_queue_hold`（cindy_helper，与 steer 共用 `authorizeSessionQueueReorder`，
   只能挂在自己发的条目上）和 `hold_queued_message` / `release_queue_hold`（Orca，worker
   队列里只能挂自己发给它的条目）。解除只作用于自己的队列：worker 队列上的停点是用户
   按下的手，由用户自己抬。桌面队列行以消息气泡渲染（`PendingQueueBubble`），停点入口在行内队列菜单：
「停在这里 / 恢复自动发送」，停点行显示常驻标签且不可上下移、不提供插话，它和它之后的气泡弱化；
`clampReorderAcrossStop` 在发起侧把停点之前条目的重排目标钳在停点之前。转插话在 `isControlSteerBlocked`（预检与 provider 前复核共用）
   里读最新 `held`，而 `hold` 拒绝已在投递中的条目，两侧互斥封住「挂起条目被送进当前轮」。实现指针：
   `agent-input-coordinator.ts` 的 `hold`／`releaseHold` 与 `explainDrainBlockGate`、
   `sessionQueueControl.ts` 的 steer/move 校验、`orcaTeamService.ts` 的
   `listWorkerQueuedMessages` / `mergeWorkerQueuedMessages`、`register.ts` 的
   `maker:input:set-hold` handler。

11. **轮次结束后才落地的 accepted 只能用交付级凭证（状态：不变量，2026-10-24）**<br>
    排队消息的 accepted 回调要等目标排空队列才跑，此时发起它的那一轮早已结束；因此它只能复核
    交付级不变量（账号 epoch、会话行未 `deleted` 且 `cleared_at` 未变、权限档未被撤销、
    Worker 仍属于该 Lead 的活跃团队），不能复用轮次级凭证（本轮输入来源、`turnOrigin`）。
    运行时被释放／重建本身不算撤销：运行时在时比 live 档位、运行时不在时比持久化的
    permission mode / Plan，两条基线各自取自对应来源（冷启恢复可能跑着与库不同的档位，混用会
    误取消）；不能比 live 会话的 generation 计数——它随实例重建归零。权限档正在切换（stable
    快照为空）时拒绝投递。**归档（`status='archived'`）只是侧边栏里可逆的收纳，不触发结束团队，
    不算撤销**，排队派活照常投递。独立 UI 的 done 确认不带调用方凭证，不取交付凭证。
    只有账号／会话权限或 Worker 团队关系真的变了才取消，并按既有 rollback 恢复；accepted 里的状态写与广播
    失败仍走既有失败路径（簿记失败是否该取消投递是另一个议题，另单处理）。同步控制面（归档、结束团队、
    改名、切焦点、队列增删改）仍用轮次凭证。实现指针：`register.ts` 的 `captureOrcaTaskAuthority`（轮次）与
    `captureOrcaDeliveryAuthority`（交付）、`orcaTeamService.ts` 的
    `dispatchResolvedWorker.onAccepted` 与 `deferDoneAcknowledgement`；回归见
    `orcaTeamService.test.ts` 的 queued／deferred 用例。

11. **消息排队时，收发双方都要被告知（状态：不变量，2026-11-10）**<br>
    起因：一个 reviewer Worker 往忙碌的 Lead 连发三条回报，之后发现都已过时，却既看不到也撤不回，
    只能再发一条「请跳过前面三条」；Lead 则在不知道后面还有消息的情况下逐条各跑一轮。排队本身不是
    问题，问题是双方都不知道队列里有什么。宿主在两处陈述事实，判断交给模型：
    - **发送回执**：`send_to_lead` 排队时回传 `queued_message_id`、`queue_position`、
      `lead_queued_count` 与 `other_queued_reports`（该 Worker 此前发出、Lead 还没读到的其他回报，
      只给编号、位置与开头一行）；`send_to_worker` 排队时在既有 `queued_message_id` 之外回传
      `queue_position`、`queued_count` 与 `other_queued_messages`（Lead 自己发的其他未读消息）。
      读队列失败不影响已经成立的投递，只是回执里没有这部分；队列快照里找不到刚排进去的这条时
      （运行设备 Worker 的队列在那台电脑上，本机读到的是空快照）同样不附带，不对队列下结论。
    - **送达提示（Queue note）**：一条排队的协同消息经 drain 送达时，若它后面还有协同消息在等待，
      在发给模型的 wire 正文末尾追加 `(Queue note: …)`，逐条列出编号、发送方（与本条同一发送方时
      标 `same sender`）与开头一行，最多 5 条，其余只报数量。
    约束：提示只进这一次派发的 wire 消息，不写回队列项，因此不进排队正文、落库正文与系统提示词，
    派发失败重新入队后也不残留（与「消息来源」说明同一口径）。它同样不能进落库行的
    `agentFacingWireContent` 重放副本：那份副本经 `read_lead_history` 的 `agent_meta` 对所有 Worker
    可读，带上提示等于把别的 Worker 尚在排队（甚至之后撤回）的消息泄漏出去，所以 drain 把不带提示的
    消息交给落库、带提示的只交给 `sendToAgent`。只有送达的这条本身是协同消息才触发，且只列协同
    消息——用户手打与定时任务的排队项既不触发也不出现，派发内容保持逐字不变。失败轮的 Retry／
    自动续跑会复制原条目连同 `origin`，那是接收方自己的恢复输入，不算协同消息
    （`isOrcaCollaborationMessage`）。预览压成一行并限长，不在代理对中间截断，括号转全角、其他发送方
    的名字加引号，不让正文或 role 伪造提示结构。空闲直发与同轮插话不经 drain，不带提示；生成提示
    出错只记日志，不能挡住队首派发。
    收到之后怎么办写在两份协同提示词里：发送方看到自己有未读旧消息时合并、改写或撤回，不再发
    「请忽略前面几条」；接收方用 `steer_queued_message`（省略 `worker_id`）把列出的消息拉进当前轮
    一并读完再行动。实现指针：`packages/maker-shared/src/orcaQueue.ts`、`orcaQueueNote.ts`、
    `AgentInputCoordinator` 的 `describeQueueBehindDispatch`、`agentInputQueue.ts` 的
    `appendNoteToMakerUserMessage`、`orca-bridge-mcp.ts` 的 `describeQueuedReport`、
    `send_to_worker.ts` 的 `describeQueuedMessage`；回归见 `agent-input-coordinator.test.ts`、
    `orca-bridge-mcp.test.ts`、`sessionContext.test.ts` 与 `maker-shared` 的 `orcaQueue.test.ts`。

12. **Worker 只能看到、改动自己排在 Lead 队列里的回报（状态：不变量，2026-11-10）**<br>
    `get_lead_queue_status` / `update_queued_report` / `cancel_queued_report` /
    `merge_queued_reports` 的调用方身份只认 `resolveWorkerLink` 核实出的 worker link，模型参数里的
    `worker_id` 与实际会话不符即拒绝；三个写工具与 `send_to_lead` 一样只允许 Worker 本体调用
    （`authorizeSendToLeadCaller`），子代理不能绕过 Worker 改写它的回报。宿主再按排队项是真正的
    协同消息（`isOrcaCollaborationMessage`，排除第 11 条所说的恢复副本）且 `origin.senderSessionId`
    等于该 Worker 会话把关（老快照没有 `senderSessionId` 的条目一律不开放）。
    可见范围比 Lead 侧窄（2026-11-10 产品决策）：Worker 只拿到自己回报的正文与在整个队列里的下标，
    用户与其他 Worker 的排队消息只计入 `lead_queued_count`，不给正文；对非本人条目的改写与撤回回
    `NOT_YOUR_MESSAGE`。Worker 不能调序，也不能强行中断 Lead 当前轮——要让 Lead 立刻看到，只有发送时
    的 `delivery=steer`（1b），由 Lead 自己决定是否停手，因为那一轮可能是用户本人发起的。
    - **改写**整条正文替换，经 `rebuildQueuedOrcaWorkerMessage` 按 worker→lead 原派发格式重建四处
      正文，clientId、位置与 `hostAcceptedAtMs` 不变（与第 6 条同一套 `createSessionQueueControlService`）。
    - **撤回**走 coordinator `remove`，结清该条排队时登记的 accepted 回调。回报被接收（含入队）时
      已经结清「这次派活欠 Lead 一份回报」（第 4 条），撤回后不会再自动补报；所以判断以**当前这次
      派活**为范围（`OrcaTeamService.workerReportWithdrawalStanding`），不能只数队列里还有几条——
      上一次派活的回报还在排队，并不代表这一次有回报：
      - 这条属于当前派活：该派活另有被接收的回报（仍在排队、已被 Lead 读走，或直发／同轮插话
        送达）才放行，否则回 `LAST_REPORT`，让 Worker 改用改写；
      - 这条属于更早的派活：放行，当前派活的回报义务不受影响；
      - 没有派活在跑（用户直接对话的轮次，或重启后运行时状态已丢）：无账可查，队列里至少还留着
        该 Worker 的另一条回报才放行。
      账目由 `captureLocalWorkerReport` 的回执入参累计（送达计数、入队回报的 clientId），随新派活
      重置；排队回报没送达就被丢弃（撤回、合并、Stop、清空）时，由 coordinator 的
      `onDiscardedQueuedMessage` 统一销账，被 Lead 读走的不销。同一 Worker 的写操作在宿主内串行，
      避免同一批并行撤回互相把对方当成「还留着一条」。
    - **合并**复用 `mergeQueuedMessagesAtomically`，同样要求目标在 Lead 队列里连续且按队列顺序给出
      （第 8 条）；不满足或含非本人条目时零修改，回 `QUEUE_CHANGED` 与该 Worker 最新的排队回报。
      跨过他人消息合并会把较晚的内容挪到那条消息之前，所以不放宽。被合并掉的回报若属于当前派活，保留下来的那条
      接替它的账目（`adoptWorkerQueuedReport`，合并前判断、合并成功后过户）：否则合并后的回报会被
      当成更早派活的而放行撤回，Lead 就收不到本次结果。
    运行设备上的 Worker 暂不支持这四个工具：跨设备只转发四个既有桥接工具，其余在运行设备侧直接回
    `REMOTE_WORKER_NOT_SUPPORTED`（不触发远程调用）；排队回执由 Lead 所在电脑生成，远端 Worker 照常
    拿到。实现指针：`orcaWorkerReportQueue.ts`、`orcaInterAgentDispatcher.ts` 的
    `rebuildQueuedOrcaWorkerMessage`、`orcaRemoteWorkerBridge.ts` 的 `forwardTool`；回归见
    `orcaWorkerReportQueue.test.ts`、`orcaTeamService.test.ts`、`orcaRemoteWorkerBridge.test.ts`，
    以及 `agent-input-coordinator.test.ts` 里经真实 coordinator 的改写／撤回／合并用例。
    已知边界：Worker 处于 Plan 模式的自动轮次里，第 11 条所说的 `steer_queued_message` 会被行动授权
    拒绝，后面的消息照常作为后续轮次送达。

13. **出错的 Worker 原地恢复，过期的异常终止回报不再唤醒 Lead（状态：不变量，2026-11-11）**<br>
    起因：五个 Worker 同时撞上用量上限，Lead 把它们全部归档重建（丢了上下文，还撞上名字冲突），
    剩下四条「异常终止」回报又逐条唤醒 Lead，各跑一轮只为确认「旧通知，忽略」。宿主做两件事：
    - Worker 已接受派活后遇到可恢复中断（运行时事件流在终态前意外结束、SSE 断流、网络/过载/重连卡死、智能路由或供应商组可切换失败）时，
      无论队列派活还是空闲直投（含刚插话尚未落库窗口），Desktop 与 Node Host 均按已有的中断续跑 / 路由接替预算退避并原地恢复；
      意外流 EOF 即使未观察到工具结果也只发续跑指令，避免重投可能已执行的派活。用户停止、明确非可恢复错误（含非路由/非池的账号限额）与重试预算耗尽仍沿用原有处置。
    - **回报里写明可以原地继续**：`bridgeWorkerCompletion` 在异常终止回报正文之后附一段 Host note
      （`buildWorkerFailureRecoveryNote`）：Worker 的对话、工作目录与未提交改动都在，状态为 `error`；
      继续就向同一个 Worker `send_to_worker`。用量上限时保留所选模型，先由它的供应商组换同模型的其他账号；这些账号耗尽后
      按已配置的模型回退顺序续跑，没有可用候选才回报限额。Lead 主动要换路线时用 `cindy_orca` 的 `set_worker_runtime`
      （坑点 #6 的发送边界切换，运行设备 Worker 不适用）；归档重建会丢上下文。它是回报正文的一部分（用户在 Lead 对话里也看得到），不进系统提示词。
      Worker 的用量上限仍不走普通任务的等待续跑（`isUsageLimitAutoResumeEligible`）。已绑定模型组且自动换来源开着的 Worker，
      组内同模型账号耗尽、且本轮换电脑没改动路线时，由 `accountsExhausted` 把中断的输入交给模型组恢复续跑，不回报 Lead；
      模型组也没有可用候选时才回报，由 Lead 决定（2026-12-04，PR #11873；规则正文见
      [供应商组](../product-rules/provider-groups.md) §6.1「组内同模型账号耗尽后按模型组续跑」，依据
      [模型组](../product-rules/model-groups.md) §4.1「换来源」与 §4.7）。回归见 `orcaTeamService.test.ts` 的恢复说明断言与
      `provider-group/__tests__/service.test.ts` 的 `offers configured model recovery after exhausting same-model accounts`。
    - **直投派活明确失败时用户可以手动继续（2026-11-24）**：起因是一个 Worker 的直投派活撞上
      5 小时用量上限，错误横幅既没有「重试」也没有「继续」——直投派活不经队列，明确错误（非意外中断）
      落到无 active turn 的收尾，既不留重试记录也不标可续跑。现在同一回执（实例、轮次一致、未被用户停止、
      队列空闲）遇到明确错误时只把投影标为 `errorCanContinue`：Desktop 与 Mobile 的横幅照常出现按钮，
      点了发隐藏的续跑指令，不重放 Lead 的原派活，也不启动用量上限的等待续跑。
    - **换好的路线在派活时先落地（2026-11-17）**：起因是四个撞了 Claude 订阅上限的 Worker，Lead 已用
      `set_session_runtime` 登记新来源（`next_send`），`send_to_worker` 却回 `[SUBSCRIPTION_ACCOUNT_LIMITED]`：
      休眠的 Worker 在派发前先按数据库里的旧路线唤醒（`resumeWorkerSession`），撞上旧订阅的上限，登记的
      选择根本没机会落地。任务有待生效的选择（`agentSwitchPending`）时，派发不再先唤醒，由
      `orcaInterAgentDispatcher` 先应用选择、再在新路线上启动（`bootstrapSwitchedSession` 按任务记录带回
      协同身份与权限档）；切换焦点的后台预热同样跳过。随后 Lead 不带 `harness` 再调 `set_session_runtime`
      时，generation 一致也回 `CONFLICT`：发送边界的选择优先，turn 结束时生效的临时调整会被它拒绝。
      现在省略 `harness` 且已有待生效选择时，改为修改那次选择（未给的字段沿用它），与用户在面板里重选一致。
      修改用户登记的选择须保留用户来源，发送落地后继续记录 IM 手动路线覆盖。本机与运行在另一台电脑上的
      Agent 同样保留同一路线已确认的具体上下文窗口；改 effort / Fast 不丢确认，换引擎、模型、供应商或显式
      执行目标不沿用旧确认。发送前仍从执行电脑重读窗口，只有确认数值匹配才允许对应的窗口保护交接。
      Lead 用的是自己的 `set_worker_runtime`（按调用方自己团队里的 worker_id / session_id 定位，运行设备 Worker
      回 `REMOTE_WORKER_NOT_SUPPORTED`，属 Orca 写操作、逐次走任务权限；`expected_generation` 可省，省略时以调用时
      的 generation 做并发保护），背后仍是 `sessionControlService.setSessionRuntime`。`send_to_worker` 因订阅账号
      （上限、需登录、不可用）起不来时仍回 `AGENT_NOT_READY`，正文先说明原因与重置时刻，再提示换账号时保留所选模型、
      这些账号耗尽后按已配置的模型回退顺序，最后给出「用 `set_worker_runtime` 换来源，或等待」（2026-12-04，PR #11873），原错误
      附在后面（`workerRouteFailureHint`）。Agent 侧的 `get_session_runtime` 也投影用户在面板里登记的选择
      （`pending.source=user`），宿主内部读取不变。回归见 `orcaTeamService.test.ts`、
      `sessionRuntimeHarnessSelection.test.ts`、`orcaModelSelectionIntent.test.ts` 与 lizi-mcps `sessionContext.test.ts`。
      工具前缀与上下文实测见 [2026-11-18 测量](../benchmarks/orca-runtime-tool-2026-11-18/README.md)。
    - **Lead 已对该 Worker 采取行动时撤下它的旧回报**：归档（`archiveWorker`）成功后，或向状态为
      `error` 的 Worker 重新派活／打断改派成功后，把该 Worker 排在 Lead 队列里、Lead 还没读到的异常终止
      回报撤下（coordinator `remove`，与 Stop 清队列同一条结清路径）。正文不丢：`archive_worker` 回
      `withdrawn_failure_notices`（条数），`send_to_worker` / `interrupt_worker` 回
      `superseded_failure_notices`（编号与正文，限长）。
    约束：只认宿主生成的固定开头（`ORCA_AUTO_BRIDGE_FAILURE_HEADER`）且 `origin.senderSessionId` 等于该
    Worker 的协同消息——Worker 自己写的回报（成果、提问）与其他 Worker 的回报一律不动；正在投递或
    插话中的条目不动。重新派活只撤**派发前**已在队列里的那几条：派发之后才进队列的属于新一轮
    （新一轮可能立刻又失败），必须照常送达；派发失败时一条不撤。读队列或撤下失败只记日志，不能让
    已经成立的归档或派发变成失败。实现指针：`orcaTeamService.ts` 的 `listQueuedFailureNotices` /
    `withdrawQueuedFailureNotices`；回归见 `orcaTeamService.test.ts` 的
    `superseded worker failure notices` 用例。

14. **交给另一个任务的正文，路径必须是接收方读得到的（状态：不变量，2026-11-11）**<br>
    Agent 在另一台电脑上运行的任务（远程供应商）看到的是自己的虚拟工作区路径，每个任务一套；它写进
    `send_to_worker` / `create_worker(s)` 的 `initial_task` / `send_to_lead` 等正文里的路径原样转交后，
    接收方读不到（2026-11-10 现场：Lead 给五个 Worker 的任务说明文件全部「不存在」）。远程 Agent 的
    工具调用经 `remote-agent/controller/router.ts` 落到本机 MCP 时，`cindy_orca` 的 `message` /
    `initial_task`、`orca_worker_bridge` 的 `message` 与 `cindy_helper` 的 `message`（任务间消息）按
    `mapTextFromAgent` 还原成本机路径，与 #8728 的 `prompt` 同一做法；接收方若也是远程 Agent，出站时
    再按它自己的工作区投影。只认这三个服务的这几个字段，插件的业务参数不做文本替换。本机 Agent 的
    正文本来就是本机路径，不经过这里。回归见 `virtualWorkspace.test.ts`。

#### Worker 运行态

1. **worker 终态不被失败回滚覆盖（状态：不变量）**<br>
   派活 accepted 后如果后续失败，rollback 只允许把仍处于 `running` 的 worker 恢复到旧状态；已经进入 `done/error/idle` 的 worker 不得被回滚覆盖。实现指针：`orcaTeamService.ts` 的 `rollbackAcceptedDispatchState` 与 `handleWorkerTerminalTurn`。

2. **done 确认与派活必须互斥（状态：不变量）**<br>
   `done` worker 的隐式 `idle_worker(expectedStatus='done')` 确认不得与同一 worker 的派活交错：派活从 pre-resume reservation 起至 host dispatch settle 期间持有 active dispatch 计数，done 确认必须在每 worker transition 队列中串行执行，并在计数非零时拒绝。确认还必须在 DB CAS 前后检查 live turn、`send_to_session` 锁与 pending 输入；close 必须使用 `Session.closeIfIdle` 原子地与 send reservation 互斥。任一检查失败或 close 失败时，若已 CAS 为 `idle`，必须只恢复仍为 `idle` 的记录到 `done`，不得覆盖新终态。实现指针：`orcaTeamService.ts` 的 `withWorkerTransition`、`activeWorkerDispatches`、`dispatchWorkerTask`、`idleWorker`。

   自动完成确认和空闲回收不能把前台结束当作后台工作结束（#11042）。`Session.closeIfIdle`
   同步保护已跟踪的后台任务和待完成的 wake continuation；Orca 在调用前还查询
   `hasLiveBackgroundWork`，保护不在任务快照中的原生工作，读取失败则保留运行时。
   异步查询之后复核运行时身份、轮次和排队输入，最终关闭仍与发送预留同步互斥。
   完成确认被拒后沿既有终态边界重试；watcher 只有关闭成功才写释放标记。
   条件关闭正常返回 false 时也须复核原请求授权；回滚之后、捕获延迟授权前后继续复核，
   原授权失效则原样报错，不得把失效请求转成持有新授权的终态重试。
   跨电脑 Worker 当前只提供前台运行状态，不能据此证明后台任务或 continuation 已结束；
   `orcaRemoteWorkers.wrapTeamDeps` 对自动完成确认的条件关闭返回 false，保留 done 和回报状态。
   显式 `archiveWorker({onlyIfIdle:true})`（插件 `releaseWorker`）携带内部 explicit-release 意图，
   远程适配器保留原前台空闲判断，通过既有发送锁、队列和授权复核后执行 abort/归档；
   不把自动确认的未知后台保护扩张为禁止显式释放，也不放宽本地运行时的条件关闭判定。
   在通道提供可靠后台证据前，无后台工作的远程 Worker 也不会自动确认到 idle，仍可显式 idle。
   显式 idle、归档与结束团队继续沿原来的关闭路径，不把任意脱管 shell 进程当成已跟踪任务。
   回归见 `session.close.test.ts`、Claude `abort-stops-background-tasks.test.ts`、
   `orcaTeamService.test.ts`、`orcaRemoteWorkers.test.ts` 与 `orcaIdleReleaseWatcher.test.ts`。

3. **idle worker 恢复必须保留 extraDirs（状态：不变量）**<br>
   idle worker 被 `switch_focus` 或 `send_to_worker` 唤醒时，要从 DB 读取 `extra_dirs` 并带回 `bootstrapSession`，否则恢复后的 worker 会丢附加目录上下文。实现指针：`register.ts` 的 idle worker resume helper。

3a. **focus 切换不等待 worker 冷启动（状态：不变量）**<br>
   `switch_focus` 是纯 UI focus 操作：`setWorkerFocus` 成功并广播 `ORCA_WORKER_CHANGED` 后必须立即返回，不得同步 `await` 冷会话的 resume / `bootstrapSession`（Pi 冷启实测 2~3s，会阻塞面板切换）。idle worker 的 runtime 预热转后台，并与发送/派活路径共享同一套 per-session 去重 + `sendToSession` 锁：并发 focus / 派活只 bootstrap 一次；发送先取得锁完成懒恢复时，后台 resume 在锁内重查 live 并跳过；预热失败只告警，不改变 `switch_focus` 结果。worker 历史来自 DB，展示不需要 live runtime。后台预热必须可取消：关闭协同 / 归档 / 显式 idle 在释放 runtime 前先取消未落地的唤醒；冷启动前与 `bootstrapSession` 返回后都要复核会话仍为 active，失效则关掉刚拉起的 runtime，不得把已归档 worker 留在运行态。实现指针：`register.ts` 的 `resumeOrcaWorkerSessionIfMissing` / `disableOrcaInternal` / `orcaWorkerResumeScheduler.ts`、`orcaTeamService.ts` 的 `cancelWorkerResume`。

3b. **Worker 上限只约束新建，发送与唤醒不得排到用户直发前面（状态：不变量，2026-11-14）**<br>
   起因：团队满载（达到 hard limit）时，用户发给既有 Worker 的请求仍必须成功，而 Lead 派单、唤醒与预热会与
   用户直发争用同一条会话。三条约束：
   - **上限只约束新建**：`workerHardLimit` / `workerSoftLimit` 只在 `orcaWorkerCreationService` 的创建闸里判定
     （`register.ts` 只是把设置投影给界面）。桌面直发、steer、手机远程、运行设备 agent、`send_to_worker` 派发、
     唤醒与预热都不查上限——既有 Worker 的交互不受满载影响，也就不该被静默排队或丢弃。
   - **预热只让路，不抢占**：用户直发、Lead 派发、系统动作共用同一把 per-session 发送锁与同一个
     durable 队列（不变量 3a），彼此按队列 FIFO 串行，实现不给任何一方抢占权。预热 / 唤醒
     （`orcaWorkerResumeScheduler`）只是加速，因此**在该会话已有发送处理中或等锁时跳过本次预热**
     （`hasActiveSend`）；跳过一次预热只少一次加速，那次发送自己会 lazy resume，不丢东西。
     注意反过来不成立：预热已经拿到锁、正在冷启动时，后到的发送**排在它后面等它启动完**，不会插队。
     这是有意的——中途抢占会丢掉一个正在构建的 runtime，发送还得从头 bootstrap 一次，只是把等待
     搬到别处并多一次失败面；因此不变量表述为「跳过尚未开始的预热」，而不是「发送优先于预热」。
   - **满载要给出路**：单条 `create_worker` 与批量 `create_workers` 撞硬上限时，payload 的 `user_report`
     说明上限、已占用、剩余与「既有 Worker 不受影响」，`suggestions` 给出提高上限 / 复用 Worker /
     归档释放三件事（两处共用 `hardLimitSuggestions`），协同提示词要求逐字转告，不要只报错误码。
   实现指针：`orcaWorkerCreationService.ts`、`orcaWorkerResumeScheduler.ts` 的 `request`、
   `sendToSessionLock.ts` 的 `hasSendToSessionLock`；让路依赖有两个装配点，必须都注入
   `hasActiveSend`：desktop `register.ts` 与 host `apps/host/src/agent/orca.ts`（远程 / 手机控制走
   host 派发层，那边漏接等于不变量在该面不成立）；`packages/lizi-mcps/src/xdt-helper/create_worker.ts`
   的 `hardLimitUserReport`；回归见 `workerLimitScope.contract.test.ts`（扫描桌面 main 与
   `apps/host/src/agent`）、`orcaWorkerResumeScheduler.test.ts`（含两处装配点的 `hasActiveSend` 契约）、
   `createWorkerTool.test.ts`。

4. **worker 状态变更必须广播给 renderer（状态：不变量）**
   创建 worker、`enableOrca` 创建首个 worker、任意真实 worker turn 开始后的 running、idle、archive、terminal done/error 都必须广播 `ORCA_WORKER_CHANGED`。worker DB `status` 跟随真实 turn 生命周期：Lead 派活或用户直接对话 worker 时，只有真实 turn 开始才置 `running`，**产品** terminal 才置 `done/error`（auto-resume 仍 pending/deferred 的 vendor 终态不是产品终态，见消息派发与 auto-bridge 5a）；`switch_focus` / resume / restore 只能恢复可访问性，不能凭空置 `running`。实现指针：`orcaLifecycleService.ts` 的 `createWorker` / `enableTeam`、`orcaWorkerCreationService.ts` 的 `createWorkerInTeam`、`orcaTeamService.ts` 的 `dispatchWorkerTask` / `handleWorkerTurnStarted` / `handleWorkerTerminalTurn`、`register.ts` 的 status event adapter、`useWorkers.ts` 的 `useWorkers`。

   Worker 的普通继续与自动续跑同样进入共同活动状态机；「不单独展示灵动岛」仅在展示层过滤，
   不得丢弃事件或删除活动快照。`get_session_runtime`、`get_task_digest`、Lead 的活动聚合与
   `maker:list-active` 诊断查询读取新回合的真实状态，历史 error 行保留。跨电脑通知流及重连重放仍
   排除 Worker，避免旧控制端冒出独立卡片；远程 Worker 视图沿用任务与协同事件。错误行或空
   agentMeta 不是已接受／已运行的证据；Stop 与切账号沿原生命周期
   清理，不为消除旧错误而重放输入。回归见 `agent-island/__tests__/service.test.ts`、
   `makerOrcaRoleMarking.test.ts`。

   归档、结束协同或创建失败补偿在清除本机 Worker 身份前，必须先以 `discarded` 清理当前活动
   投影；单纯 `process-closed` 会保留未读完成／错误。身份先消失会让这份活动在下一次发布时
   变成普通任务卡片、提示音与公共通知流。统一入口是 `register.ts` 的
   `forgetKnownOrcaWorkerSession`；不删除持久化消息或历史错误。
   展示清理／通知刷新失败只记录诊断，不能中止 Worker 身份清理或角色落库；清理复用既有
   best-effort close 包装，身份在 `finally` 释放；不扩大原账号、Review 与权限准入异常的捕获范围。

5. **切换 session 不重置 worker 未读状态（状态：不变量）**
   worker done 的绿点由 renderer 进程级 edge-trigger attention store 维护，而不是跟随组件切换重置的局部 state。worker 状态跳变进 `done` 才标 attention；正在查看该 worker 时清除 attention；只切走 / 切回不应让同一轮 done 重新变未读。协同 tab 图标另外显示 Worker 的出错（红）与等待确认（蓝），出错取自 Worker 自己在 `sessionAttentionStore` 的 attention，等待确认取自未处理交互或任务 awaiting；多个 Worker 时按 红 > 蓝 > 绿（完成未读）取最高一档，红 / 蓝在 tab 激活时也显示，绿点仍是激活即视为看到。实现指针：`useOrcaWorkerAttentionWatcher.ts` 的 `computeWorkerAttentionUpdates`，`RolePillDropdown.tsx` 的 selected worker clear effect，`workerAttentionStore.ts` 的 `attentionWorkerIds`，`OrcaWorkersAttentionIcon.tsx` 的 `resolveOrcaWorkersTabTone`。

   Worker 列表（`RolePillDropdown.tsx` 的下拉行、平铺 tab、折叠入口）同样读取本机 Worker
   自己的任务提醒：仅任务提醒为 `error` 时显示红色描边与 ERR 徽章；关闭错误后即使运行状态
   仍为 `error`，列表及头像也同步清除错误表达。没有错误时，
   Worker 有未处理交互（AskUserQuestion / 权限 / 计划审阅 / 插件设置 / 代输入）或任务为
   `awaiting` 时显示蓝点，切到 Worker 再切走也保留，直到交互处理完且任务
   awaiting 消失；完成未读绿点仍只在未选中时显示。优先级为
   出错 > 待处理 > 完成未读。折叠入口仅汇总出错和待处理，出错优先，完成未读留在各 Worker 的列表行和标签上。右侧栏收起时的展开按钮提醒（`RightSidebarToggleWithOrcaAttention.tsx` → `useOrcaWorkersUrgentAttentionTone`）沿用同一口径，仅在 Worker 出错（红）或等待确认（蓝）时显示，不显示完成未读绿点。
   红、蓝、绿圆点分别表示出错、待处理、完成未读，使用读屏标签。列表和平铺标签将圆点放在行尾居中，
   鼠标悬停或键盘焦点进入时由操作按钮替换。列表选中项用对勾表示。出错项用红色图标和圆点表示，
   行、平铺标签和下拉触发按钮的底色、边框沿用各自的普通与选中样式。
   左侧使用与模型选择器同源的模型图标（模型条目 icon 优先，缺省取供应商标；来源未知回退引擎图标），
   智能路由托管显示星标、远程 Agent 显示天线，两者互斥，保留运行呼吸。24px 平铺标签与收起入口使用
   模型选择器的紧凑 12.3px 图标，角标同比例缩小（路由角标 8px），仅带角标时多留 2px 名称间距；
   两种列表行与详情维持 13px。标签详情在状态右侧显示圆点，
   字段依次为项目或执行设备、模型与档位、引擎、必要时的 Worker 标识；
   同名 Worker 或标识和角色名不同的 Worker 在详情显示完整标识。
   平铺菜单与下拉列表复用 `WorkerMenuRows`。首行为角色名，次行为「项目或设备 · 模型 [引擎小标] 档位」，
   同名 Worker 在两行之间额外显示一行 `#标识`。设备失联时，列表和详情显示设备名与状态不可用提示，
   恢复连接后才显示模型和档位。
   提醒与详情对应 [`WorkerAttentionDot` 和 `WorkerTab`](../../apps/desktop/src/renderer/features/cc-agent/RolePillDropdown.tsx)。
   「运行设备」Worker、远程 Worker 或远程 Lead 下的 Worker 无法读取本机任务提醒，
   保留运行状态为 `error` 的既有表达；远程供应商不改变任务所在电脑，不属于这一兜底范围。
   `orcaWorkerTaskAttention.ts` 统一为列表、协同 tab、Lead 行及 Dock 派生任务提醒；列表
   另用 `resolveWorkerListAttention` 按 `isLocalOrcaWorkerTask` 的同一范围选择错误来源。订阅只在相关 Worker 的 pending 布尔值
   变化时通知下游，primitive 快照避免流式输出或无关任务打穿渲染隔离。
   不写回任何提醒状态，不改变普通任务的被动清除、Worker 运行状态或系统通知发送规则，
   不改变 main / 灵动岛 / 手机端。列表标题的「运行中」仅按
   `isRunningWorkerStatus` 计数并排除失联设备上的 Worker；创建 Worker 的软、硬上限仍使用未归档的占槽数 `activeWorkerCount`。

6. **重启后对 known worker 懒登记（状态：不变量）**
   app 重启后内存里的 known worker / vendorOptions 都会丢。恢复时不能只信内存 cache，必须通过 DB 的 `sessions.orca_role`、`orca_workers`、`orca_teams` 懒合成 Orca vendorOptions / worker link，保证手动 stop、terminal turn、worker 列表仍能识别已存在 worker；手动中断跟踪只能作为运行时优化，不能作为唯一事实源。刚开启协同但 worker 尚未对话时，也必须先写出可恢复的 agent 侧历史；当前通过 ready placeholder 触发 worker 首次 send，避免 Codex worker 因 rollout 缺失在重启后无法 resume。实现指针：`register.ts` 的 `synthesizeOrcaVendorOptionsFromDb`、`sessionCreateHandler.ts` 的 `sendWorkerReadyMessage`、`orcaLifecycleService.ts` 的 `enableTeam` / `sendWorkerReadyPlaceholder` 依赖、`orcaTeamStore.ts` 的 `listWorkersByLead` / `getWorkerLink`、`orcaManualInterrupt.ts` 的 known worker / manual interrupt store。

7. **重启后 Lead↔Worker 互访 / resume 不随开启路径变化（状态：不变量）**
   无论协同通过 `enableTeam` 自动创建首个 worker、MCP `start_team` + `create_worker`，还是 renderer 的协同按钮开启；也无论重启发生在对话中途，还是初始化完毕但 worker 尚未接过真实任务，maker 重启后 Lead 与 Worker 都必须能继续互访。`send_to_worker`、`send_to_lead`、`switch_focus` / idle resume 不能因为内存态丢失、worker link 懒登记缺失或空 worker rollout 缺失而失败。实现指针：`CCAgentSessionView.tsx` 的 `requestEnableCollab`、`packages/lizi-mcps/src/orca/server.ts` 的 `start_team` / `create_worker` 顶层注册、`xdt-helper/start_team.ts` / `create_worker.ts`、`orcaLifecycleService.ts` 的 `startTeam` / `createWorker` / `enableTeam`、`register.ts` 的 `synthesizeOrcaVendorOptionsFromDb` / `resumeOrcaWorkerSessionIfMissing`、`orcaTeamService.ts` 的 `sendToWorker`、`orca-bridge-mcp.ts` 的 worker `send_to_lead` handler。

8. **被同 turn 收尾拒绝的 done 确认必须在 terminal 边界补收口（状态：不变量）**
   worker 的回报 settle（`send_to_lead` 被接受/入队）会先把持久化状态置 `done`，而 worker 自己的 turn 可能还在收尾；renderer「看到 done 即 ack」此时会被 active-turn / send 锁守卫以 `WORKER_STATE_CHANGED` 拒绝。被这两类守卫拒绝的确认必须登记下来，在该 turn 的 `handleWorkerTerminalTurn` done 分支重试一次（fire-once，重试失败不重登记）；新 turn 开始（`handleWorkerTurnStarted`）必须作废登记。没有登记过的 done 不得在 terminal 边界自动收口——`done` 的产品语义是「保持到用户看到为止」。实现指针：`orcaTeamService.ts` 的 `deferredDoneAcknowledgements`、`idleWorker`、`handleWorkerTurnStarted`、`handleWorkerTerminalTurn`。

9. **Lead 的完成以团队收口为准（状态：不变量）**
   Lead 派完活结束本轮时，团队仍在干活，这一轮不是完成：灵动岛保持 Lead 为运行中（不出完成卡片、不响完成音、不记未读），Work Louder 键盘、侧栏卡片与远程会话列表读同一份活动快照，因此一起保持运行中；renderer 不发完成通知（桌面／手机／飞书）、不亮完成角标。Worker 回报送达后 Lead 被唤起，那一轮的 done 才是团队完成。判据只有一份，在 Main：以「仍有 accepted 派活欠 Lead 回报」（auto-bridge pending）为准，最后一份回报送达或被丢弃（手动停止、归档等）时，若 Lead 空闲则补发被推迟的完成；renderer 不自行推算 Worker 状态，完成去抖落地时读灵动岛活动快照，Main 仍把该会话保持为 `running` 就不算完成（暂停的输入队列同样会让灵动岛保持运行中，但保留原有完成提醒，故排除）。Worker 自身仍不进灵动岛；Worker 的完成不单独通知，出错与需要确认以「Lead 标题 · Worker 标题」单独通知（桌面 / 飞书 / 手机推送，走同一个 `sendSessionEventNotification`；找不到 Lead 时退回 Worker 标题；只覆盖本机 Worker），点击按 Worker id 经 `resolveSessionRoute` 落到 Lead 并打开该 Worker。Worker 出错后 Lead 被唤起处理完还会有一条 Lead 完成通知，两条都保留。已知空档（用户接受）：开启灵动岛时渲染端不弹系统横幅，而 Worker 不进灵动岛，这段时间 Worker 的出错 / 确认收不到桌面弹窗，飞书 / 手机推送不受影响。实现指针：`CCAgentSidebarUpper.tsx` 的 `fireSessionNotification`，`orcaLeadWorkerAttention.ts` 的 `shouldNotifyOrcaWorkerEvent` / `formatOrcaWorkerNotificationTitle` / `findOrcaLeadSessionIdForWorker`。已知边界（刻意不处理，保持简单）：派给正忙 Worker、尚在其队列里未被接收的任务还没有待回报记录（Worker 正忙通常意味着已有同一 Lead 的待回报记录）；静默完成（如静默的自动运行）不走推迟，Lead 活动会直接变为完成。实现指针：`orcaTeamService.ts` 的 `hasPendingWorkerReports` / `deletePendingReport` / `onLeadWorkerReportsSettled`，`register.ts` 的 `setCompletionDeferResolver` 与 `onLeadWorkerReportsSettled` wiring，`agent-island/service.ts` 的 `notifyQueueEmptied`，renderer `state/agentIslandActivity.ts` 的 `isSessionCompletionHeldByAgentIsland` 与 `useSessionRunningStatus.ts` 的 done debounce。

10. **远端 Worker 只在运行设备上跑（状态：不变量）**
   Worker 可以放到同账号另一台电脑（运行设备）上运行：真实任务在那台，本机只有一条不跑 Agent、`working_dir` 为空的代理任务行，`orca_workers.execution_device_id` / `remote_session_id` 记录位置。代理行承接计槽、状态机、auto-bridge 与归档，任何路径都不得在本机为它起 Agent（`bootstrapSession` 对远端 Worker 直接拒绝）、不得把它复制到其他电脑；派活、停止与存活查询经 `orcaRemoteWorkers.ts` 的 `wrapTeamDeps` 分流到运行设备，其余依赖原样透传，不另造状态机。回报靠轮询：派出的消息已进入对话（投递回执 accepted）且设备不在跑时，分页读取 user / assistant 历史，按派活 user 的 clientId 定位对应的最后一条 assistant 回复并按消息 id 去重；后续用户插话的回复和异常状态不得归给此前派活，历史读取期间的新派活不得被旧回报清除。每轮最多扫描 2000 行，预算不足时保留游标下一轮续读，不误判缺少回复；宿主 onAccepted / onAcceptedCommit 完成后才冻结回报身份并允许轮询收尾，accepted 回调失败恢复上一代等待状态，保存旧结果期间不得消费新派活身份或写入其捕获文本。同一远端 Worker 的 enqueue、accepted / commit 和身份确认复用现成 session 发送锁串行执行，避免并发回调与投递顺序错位。用户在运行设备上直接发的消息算插话，不触发回报。设备不可达只是运行期投影（`executionDevice.reachable`），不扩展 `OrcaWorkerStatus`；派活时不可达直接失败，不回退到本机。远端 Worker 通过运行设备转发四个既有 Worker 桥接工具，Lead 按同账号来源设备、真实任务、Worker 与 active team 核对归属；旧端没有该通道时保留自动回报。远端队列编辑仍不支持（Worker 管理自己排队回报的四个工具在运行设备侧回 `REMOTE_WORKER_NOT_SUPPORTED`，见「消息派发与 auto-bridge」第 12 条）；send_to_lead 的 steer 由 Lead 所在电脑沿本机原有守卫判定。界面：创建弹窗的「运行设备」适用于桌面本机任务及手机控制的非 SSH Lead；桌面远控视角保留原目录读取边界，控制端自身不能经 device-link 读取自己的目录，跨设备派发仍可由 Lead 的 MCP 执行；Lead 的 Agent 在其他电脑运行也可派发跨设备 Worker。工作电脑与 Agent 所在电脑可独立选择，后者需工作电脑声明 `agentDevice` 能力。入口由 `CreateWorkerPopover.executionDevicesEnabled` 控制，复用标准下拉列表，以有界滚动和键盘按名称定位应对多设备；选了其他电脑后，工作目录提供「对话 / 指定目录」，「对话」不传 `workingDir`、在运行设备创建不绑定项目的任务，「指定目录」只使用那台电脑上的绝对路径。手机版的新任务「开启协同」与 Lead「创建 Worker」共用设备下拉列表和两种目录模式；设备列表从 Lead 所在电脑读取，Agent、模型和供应商目录从所选运行设备读取。协同面板对远端 Worker 展示运行设备上的真实任务（`RemoteWorkerSessionPane`，先登记归属再读写）。实现指针：`orcaRemoteWorkerRuntime.ts`、`orcaRemoteWorkers.ts`、`orcaWorkerCreationService.ts` 的 `createRemoteWorkerInTeam`、运行设备侧 `orcaRemoteWorkerHost.ts`；协议见 `protocol-compatibility/orca-remote-worker.md`「协同远端 Worker」。

11. **改名只改身份元数据，不重建执行单元（状态：不变量）**
   Worker 的展示角色名 `role`（1-32 字符）与 team 内唯一标识 `label`（slug，`/^[a-z0-9_-]+$/i`，≤32）在创建后可通过 `update_worker` / `maker:worker:update` 修改。改名不是换执行单元：Agent、模型、权限、工作目录与已发起的 turn 都不受影响，也**不允许**借改名实施中途换模型（见坑点 #6）。`label` 唯一性由 `uniq_orca_workers_team_label` 最终把关，冲突必须回 `DUPLICATE_LABEL` 且零副作用；唯一索引仍覆盖全部记录，但任务已归档或已删除的 Worker 在同名申请到来时让出名字——创建（`orca.reserveWorkerCreation`，worker 线程与内联两份实现）与改名（`updateWorkerIdentity`）都先把它的 `label` 改成 `<原名>~<worker id>`（`~` 不在可填写的字符集内，不会与任何新名字相撞），记录、历史与团队关联保留，所以只会与仍在团队里的 Worker 冲突（2026-11-10 现场：归档五个 Worker 后按原名重建，五个全部被拒）。回归见 `tx.test.ts` 与 `orcaTeamStore.test.ts`；空操作必须 idempotent。同一 Worker 的读-改-写必须按 worker id 串行化，避免 UI 改 role 与 Lead 改 label 的并发请求互相完整回写覆盖；UI 保存时也只能提交用户实际改过的字段（服务端锁拦不住请求自带的旧值）。当 worker session 标题仍是 `orcaWorkerSessionTitle` 生成形态（`Worker · role · label`，role 与 label 相同时去重为 `Worker · role`）时同步改写为新形态；用户自定义/重命名过的标题不得被覆盖。插件 `releaseWorker` 同样按稳定的 Worker ID、团队归属与完成凭据归档，不按计划标签识别；改名不影响释放。成功的改名必须广播 `ORCA_WORKER_CHANGED`，并同步 worker session 的 `local-db:sessions:patched`（若标题被改写）。实现指针：`orcaTeamService.ts` 的 `updateWorker`、`orcaTeamStore.ts` 的 `updateWorkerIdentity`、`orcaWorkerCreationService.ts` 的 `orcaWorkerTitle`、`packages/lizi-mcps/src/xdt-helper/update_worker.ts`。

11. **Worker 的 Agent 位置：远程供应商与本机供应商一视同仁（状态：不变量，2026-10-10 用户裁决）**
   与上一条「运行设备」不同，这里任务、目录、命令与文件都留在 Lead 所在电脑，只有 Worker 的 Agent 在另一台同账号电脑或分享来的供应商上运行（与普通任务的远程 Agent 同一机制，`sessions.agent_device_id`）。每个 Worker 可以单独选位置：`OrcaWorkerCreateParams.agentDeviceId` 不传 = 跟 Lead（旧调用方、旧控制端与没有适用面板记忆的 MCP 省略时都走这里），`null` = 任务所在电脑，string = 那台电脑或 `share:<id>`；等于本机设备 id 时按 `null`。模型与来源按 Worker 自己的位置读目录（那台只列允许被远程调用的供应商），只有与 Lead 同一位置时才沿用 Lead 的来源（来源 id 在不同电脑上不是一回事）；Agent 在另一台时不按本机的 Cindy AI key 判预算模型。那台读不到目录在占槽与启动前失败（`REMOTE_AGENT_DEVICE_UNREACHABLE` / `REMOTE_AGENT_SHARE_*`），不回退到本机。SSH Lead 不能指定另一台（`INVALID_PARAMS`）；跨设备 Worker 创建时可以指定独立的 Agent 电脑，`agentDeviceId` 相对工作电脑解释，省略或 null 使用工作电脑默认，不继承 Lead。工作电脑先按所选供应商电脑的目录准入，复用普通任务的远程 Agent 与工具执行通道，不迁移工作目录。入口一处一套：桌面「创建 Worker / 开启协同」弹窗与新建任务用同一个模型面板，任务所在电脑的供应商之后列其他电脑与分享（`useWorkerAgentDevices`），选中哪一行 Worker 的 Agent 就在哪运行，默认选中 Lead 的位置；选择远程供应商后仍保留工作电脑入口；切换工作电脑先恢复该电脑本机默认，随后可选择它能调用的远程供应商或分享。旧版工作电脑不开放独立 Agent 位置，显式请求不能被静默忽略。桌面手动选择模型并提交创建后，在 `workerCreationPrefs.modelSelectionByHost` 按账号与任务所在电脑保存完整选择（Agent、模型、来源、Agent 所在电脑、推理强度与 Fast），下次打开优先恢复，不被 Lead 后续换模型或换位置覆盖；未手动选择时仍跟随 Lead 的位置，取消未提交的编辑不保存。旧版逐 Agent 记忆继续可读，不推测它原先属于哪台电脑；SSH 与运行设备的临时选择不写入这份位置记忆。远程选择不覆盖旧版逐 Agent 的本机目录记忆，模型行的档位预设仍使用 `agentDeviceModelMemory`。回归见 `CreateWorkerPopover.test.tsx` 的重新打开与任务所在电脑隔离用例。手机同样支持选择 Agent 位置（`useOrcaWorkerForm` 的 `agentDeviceId`，模型面板 `remote` 与新建任务同一份 `useRemoteAgentCatalogs`），通过 `orcaWorkerPrefs.modelSelectionByHost` 在手机本地按账号与任务所在电脑保存同样的完整选择，创建成功或确认新任务协同草稿后写回；异步读取不能覆盖已编辑的表单。恢复的来源或模型不可用时保留原路线，由界面阻止或宿主明确拒绝，不静默换到别处；旧端不能兑现位置时同样拒绝。回归见 `useOrcaWorkerForm.test.tsx` 与 `orcaTeam.test.ts`。被控电脑声明 `supportsOrcaWorkerAgentDevice` 时新建任务的远程供应商与协同不再互斥。Lead 的 `list_available_models` 可按 `agent_device_id` 列那里的模型并给出 `locations`，`create_worker` / `create_workers` 用同一个 `agent_device_id`。Worker 列表投影 `session.agentDeviceId`，桌面 Worker 头像叠与远程任务同款的单波纹 + 点；手机 Worker 行保持原来的状态圆点，不加远程标识（2026-10-11 用户要求维持原样）。已开始的 Lead 与 Worker 可以由用户在模型列表里换 Agent 位置（本机供应商、其他电脑、分享来的供应商一起列出），与普通任务同一套换电脑事务：选择先登记为意图，下一次发送边界全量交接后在新位置重建，协同身份不变（2026-10-16 用户裁决：任务都在本机，只换供应商所在电脑，不应排除）。SSH 任务仍不开放；运行设备 Worker 2026-11-12 起同样开放（见下方「换位置的入口」）；被控电脑上的协同任务：被控端在 `maker:get-capabilities` 声明 `supportsOrcaAgentRelocation` 时，桌面控制端同样列出其他电脑与分享、走同一套换电脑事务（2026-11-04，makecindy/cindy#8840）；未声明的被控端不开放（v0.1.104–v0.1.110 的被控端会拒绝）。手机控制端按同一能力位开放（makecindy/cindy#8841）：声明后模型面板列出全部远程来源并可换电脑；未声明时与之前一样，只在 Agent 当前所在那台原地选模。供应商组为任务换电脑见第 12 条。实现指针：`orcaWorkerCreationService.ts` 的 `resolveWorkerAgentDeviceId` / `agentDeviceCatalogFailure`，`workerAgentLocations.ts` 的 `listWorkerAgentLocations` 与 `register.ts` 的 `listAvailableModels`，renderer `CreateWorkerPopover.tsx`、`hooks/useWorkerAgentDevices.ts`；协议见 `protocol-compatibility/remote-agent.md`「协同 Worker 的 Agent 位置」。

12. **协同任务归供应商组，换电脑不丢回报（状态：不变量，2026-10-10 用户裁决）**
   Lead 与 Worker 与普通任务一样归供应商组分配、出问题时自动换电脑（产品口径见 `docs/product-rules/provider-groups.md` §6.1「协同任务」），只有审查任务仍排除（`readProviderGroupSessionRow`）。要点：
   - **新 Worker 也分配**：Worker 的任务记录由启动这一步写入，分配时还读不到，`applyProviderGroupAssignment` 用启动参数作为「从没运行过」的快照（`assignBeforeStart` 的 `startRow`）；记录已存在时以记录为准。
   - **跟 Lead 就是跟 Lead 的组**：Lead 有组绑定、Worker 选的位置就是 Lead 现在所在且来源没另选（或选的就是 Lead 现在的来源 / 组那一项）、同一种 Agent 时，Worker 改用组那一项（本机的组：任务所在电脑 + 组的供应商；另一台电脑上的组：那台 + 组的供应商），再由组按策略选电脑；组那一项不提供该模型或读不到时照旧跟 Lead 所在那台。`list_available_models` 不指定位置时同口径。实现：`OrcaLeadSessionSnapshot.providerGroupEntry`、`leadProviderGroupFollowCandidate`。
   - **换位置的入口**：Lead 与本机 Worker 显式改变 `agentDeviceId` 与普通任务一样走 `performSessionAgentSwitch`（2026-10-16 起，见第 11 条）。点的是别处的供应商组、组在发送时又选回当前位置且引擎不变时，协同任务按交接重建，不走原地换模型：原地换模型要点选时核对过的窗口，而换位置点选不做这项核对，换到更小窗口的模型会一直卡在发送前；用户点选时已确认过按交接重新开始。运行设备 Worker（`orcaRemoteLead`）的任务在它所在的电脑上，2026-11-12 起（用户裁决：新建任务和创建 Worker 时运行设备都能选远程供应商，建好后的协同任务没道理不行）显式 `agentDeviceId` 同样走 `performSessionAgentSwitch` 登记意图、发送边界交接；重建时 `synthesizeOrcaVendorOptionsFromDb` 从 `orca_remote_lead` 恢复远端 Worker 身份，意图未落地时统一发送事务拒绝发到旧 Agent。控制端按那台的 `supportsOrcaRemoteWorkerAgentRelocation` 开放（协议见 `protocol-compatibility/remote-agent.md`「运行设备 Worker 换 Agent 位置」）。Lead 所在电脑的代理行仍只记录创建时的位置，换位置后 Lead 侧 Worker 列表的远程标识可能滞后。
   - **Lead 离开不可达的远程电脑**：Lead 的 Agent 在另一台电脑时，切换前要先关闭旧远程会话。关闭请求若因链路失败而没送到对方（`DeviceLinkError.code` 为 `DEVICE_OFFLINE`、`INVOKE_TIMEOUT`、`DEVICE_UNRESPONSIVE`、`NOT_CONNECTED`、`LINK_NOT_OPEN`、`PEER_RESET`、`BACKPRESSURE`，或消息里带对应的 `[DEVICE_LINK_*]` 前缀），`performSessionAgentSwitch` 记一条 warn 后仍提交新位置；权限、版本、业务类错误（如 `REMOTE_DISABLED`、`CHANNEL_NOT_ALLOWED`、`ACCESS_REVOKED`、`VERSION_MISMATCH`、无 code 的 `REMOTE_AGENT_UNAVAILABLE`）照旧中止，不写库。只对 Lead 生效，Worker 与普通任务的关闭失败语义不变。名单对应 `apps/desktop/src/main/device-link/ipc.ts` 的 `DEVICE_LINK_CODE_MAP`，改一处要看另一处。旧会话在本机已 finish，对方没收到 close 时由其 host 在 `REMOTE_AGENT_HOST_IDLE_MS`（3 分钟无 poll）后按 `controller-gone` 回收。未验证：未做实机 Orca 协同回归（Lead 离开不可达电脑后 team／Worker 回报链路）。
   - **换电脑资格与等额度恢复分开**：组的 `isFailoverEligible` 用 `isProviderGroupFailoverEligible`（Worker 可换），额度恢复后自动继续仍用 `isUsageLimitAutoResumeEligible`（Worker 不等，失败交给 Lead）。本机混合 OpenAI 账号池的 Key 与订阅实际运行租约均可接管明确的撞限终态；只在原供应商内核实同模型其他成员的准入，不为 Worker 等重置。已有文本、工具或交互产出时只发继续指令，证据丢失也不重放原文。重建之后、派发前复核任务绑定确实已改为另一成员；候选失效则按原终态收尾。
   - **换过去仍是成员**：`bootstrapSwitchedSession` 对协同任务调 `synthesizeOrcaVendorOptionsFromDb`，新会话带着协同身份、提示词与 `cindy_orca` / `orca_worker_bridge`，不靠下一次发送二次重启。
   - **Worker 终态按换电脑那次登记结算**（与 5a 同一原则）：输入协调器登记「先不呈现」期间，Worker 的终态不调 `handleWorkerTerminalTurn`，而是按登记 id 暂存（`provider-group/heldWorkerTerminals.ts`；error 事件随 error 行一起暂存，只以 done 收尾的失败在 terminal 末尾暂存）。换成了（续跑已发出）丢掉，auto-bridge pending 保留到续跑那一轮的产品终态再回报；没换成、迟迟没有结局或有人接手时恰好一次回报这次异常终止，账号已切换则不回报。迟到的旧结算只认自己那次登记。续跑派发前失败并成功恢复原输入的精确 recovery 时，暂存终态的运行时围栏改为此刻的运行时（也可能已关闭），保留原派活标识；避免 Lead 已收到回报但 Worker 还停在 running，也不覆盖后来的派活或直接输入。
   - **唤醒与换电脑互斥**：`resumeOrcaWorkerSessionIfMissing` 在会话发送锁内复查 live session 再启动，不会在「关闭 → 写库 → 启动」的空档里按旧记录在原来那台拉起 Worker。
   - **远端 Worker 回报**：`orcaRemoteWorkerRuntime.ts` 按历史收尾时跳过自动续跑的隐藏用户消息（`agentMeta.autoResume`），续跑之后的回复照常作为派活结果。
   - 换电脑途中 Lead 发给 Worker 的消息、到达 Lead 的 Worker 回报都按亲自接手处理（停下这一趟换电脑，那条消息开始新的一轮），不做插队或延后。

### 测试与回归清单

跨设备 Worker 的主动回报（2026-10-21）：运行设备从持久化 `orcaRemoteLead` 恢复桥接标记，
仍不写本机 `orcaRole`、不创建本机团队；Claude Code、Codex、Pi 共用既有四个 Worker 工具。
派发说明携带 Lead 分配的 `worker_id`；当前任务查询和历史任务列表投影来源标记，
`parentSessionId` 继续只表示 Fork。运行设备在转发前核验根 Agent 身份，Lead 核验来源设备、
真实任务、Worker 与当前 active team 后执行同一套本地桥接 handler，不接受任意工具或目标任务。
运行宿主在任何异步查询前同步捕获协调器当前已接受输入的来源与本轮已消费的输入 ID。
主动回报只允许当前输入来自 Orca 派活且具有已消费输入；用户在运行设备直接发送、已接受的
人工插话接管或没有活动输入时返回 `NOT_LEAD_ASSIGNED_TURN`，不转发或结清。不能仅凭持久
Worker 归属或累计回复 ID 判断当前输入仍属 Lead；只读 Lead 工具与本机 Worker 路径保持不变。
已消费输入 ID 经可选 `reportedInputClientIds` 传给 Lead，
不向模型工具增加参数。主动回报成功只剔除这些输入的运行期和持久等待记录；即使 B 已经
排队，A 的回报也不能清掉 B 或提前把 Worker 标为 done。新派活的回滚链同步剔除已回报输入，
避免失败回滚恢复旧等待记录。全部结清后才更新 Worker 终态；旧端缺少输入标识时保留自动回报。
完整主动回报先完成 TeamService 的查询与身份复核，再在同一条数据库 UPDATE 中提交剩余
等待记录与 Worker 终态，成功后才清除对应 Team 内存身份；数据库提交失败不清任何一层
等待记录，由既有轮询继续收口，重启也不会把已提交的退役记录重新当成未回报。等待 Team
复核期间出现新派活时重新读取剩余输入，不能按等待前的快照清掉新任务。
远端派发失败在同一发送锁内完成两层回滚后复核；运行期已无待报输入时，也结清 TeamService
刚恢复的旧等待身份，避免 Lead 永久等待已回报的 A；仍有待报输入时不结清。
自动回报只说明系统转交结果，不能推断 Worker 漏调工具；本机 Worker 的主动回报规则、
原工具定义和权限保持不变。旧端或断连仍保留自动回报，不盲目重发结果不明的写操作。
实现见 `orcaRemoteWorkerBridge.ts`、`orcaRemoteWorkerRuntime.ts`，生产入口回归见
`orcaRemoteWorkerBridge.test.ts` 与既有本机 `orca-bridge-mcp.test.ts`。

远端回报身份在 enqueue 前保存于 `orca_workers.pending_remote_report`，恢复时重建 TeamService
待回报身份；同一数据库 owner 的重复启动不清空派活。只有 Lead 接受回报或该捕获身份已被
结清/替换后，才原子更新去重游标与对应等待记录；拒收或落盘失败继续重试，不清掉新派活。
远端派活先保存未冻结的待回报身份，再执行 Lead 的 `onAccepted` 权限／状态复核；成功后
再次核对 owner 与派发身份，才向运行设备入队。复核拒绝时不发送，恢复上一代等待记录并
按既有 accepted 回滚恢复 Lead 状态；回滚次生错误记日志，不覆盖原始拒绝异常。
明确投递失败也回滚已暂存的 accepted 状态；投递成功或结果未知后才 commit 并冻结身份。
派活 accepted 仍表示远端持久入队，不表示输入已消费；主动回报按运行宿主已消费的输入结清，
不提供跨设备事务或撤销已执行输入。
结束协同不依赖缓存 running：先确认停止并保存 `remote_stop_confirmed_at`，再解除协同标记；
清理单飞且读取最新阶段，后续只补未完成阶段。归档提交成功后才取消远端路由。
创建回执丢失时使用同一 sessionId 核对，未确认身份保存在 `orca_remote_opens`；孤儿清理与
Worker 关联共用任务锁，锁内复查后仅解除未关联标记，保留任务、文件及用户发起的工作。
本机代理任务行在 Worker 关联时才创建，与 Worker、远端路由及 open 收据在同一事务提交；
open 成功后未关联即退出时，本机没有半成品代理，仅按持久 open 身份解除远端标记。
同 ID open 仅对来源匹配、尚未 release 且 `status = active` 的任务返回成功；用户已归档或
软删除的任务返回 `PRECONDITION_FAILED`，不复活、不关联或派活。创建收据保留供孤儿清理
仅解除来源标记，清理不停止或删除任务。回归覆盖丢回执后归档／删除再重试及 Host 重建。
运行设备的真实任务与 `orcaRemoteLead` 在同一 INSERT 写入，再启动 Agent；启动失败或
进程在两者之间退出时，同一来源与 Lead 仍能按任务 ID 对账，不留下无来源标记的普通任务。
实现见 `orcaRemoteWorkerHost.ts` 的 `createOrcaRemoteWorkerSessionOpener`，回归见
`apps/desktop/src/main/localDb/__tests__/sessionOpening.test.ts`。
新建和同 ID 重试的 open 回包带运行设备实际保存的 `fastMode`，本机代理与创建结果共同沿用；
旧运行设备缺少该可选字段时才按请求值降级，不用本机目录猜测远端 Fast 能力。
恢复完成前派发和本机启动入口
不得按缺失的运行期路由回退到本机，读取失败或 owner 改变时应拒绝继续。
创建回滚原子归档代理并释放名称与名额，未确认释放的 Worker 行保留供重启补发；正常
结束协同仍保留历史 link，回滚行只在 stop/release 已确认后删除。
运行设备上的真实任务通过 `orcaRemoteLead` 识别，不伪装为本机 `orcaRole='worker'`；
Desktop 和 Mobile 均隐藏协同入口，保留 `releasedAt` 的历史来源标记也不允许嵌套协同。
Mobile 的入口读取和残留表单提交都检查该身份，元数据补齐标记后返回主面板；
回归见 `apps/mobile/src/__tests__/orcaTeam.test.ts` 与 `useOrcaWorkerForm.test.tsx`。

显式归档单个跨设备 Worker 使用同账号专用通道 `maker:orca:remote-worker:archive`。运行设备在发送锁内核对来源、关闭会话并在原任务来源标记中保存关闭回执。重复请求只读回执；工作目录和任务记录保留。Lead 收到明确回执才归档代理，设备离线或旧端拒绝新通道时可在恢复连接或更新后重试。旧 Lead 继续使用原有通道。若 Worker 的 Agent 又运行在另一台电脑，通用 Remote Agent 关闭暂不能证明进程已停，运行设备在关闭前返回原因并保留协同归属。已有可信回执仍可重放。

团队结束和创建回滚的旧停止补偿仍有已知限制：`maker:abort-session` 只接受任务 ID，没有目标轮次与持久请求
身份；若运行设备已停止但回执丢失，后续补偿可能停止用户新发起的轮次。现有传输去重
不能覆盖新的请求或运行设备重启。不能把超时当成功、取消所有补偿，或用先查空闲再停止
代替解决；后续应在 Orca 专用边界设计持久幂等停止、目标轮次条件与旧端能力协商，覆盖
丢回执后新轮次、重启、并发重试及账号切换。当前实现尚未消除此风险。

当前结束协同的另一已知限制：abort 只停止当前轮次，release 只写结束标记，尚未执行的
远端 Lead 派活可能仍留在持久队列并随后执行。当前远控入队会剥离 Orca 语义来源，来源
设备也不能区分同一设备发出的用户消息与自动派活；仅用最后一个 clientId 无法覆盖多条
未消费输入。不直接清空整队列，以免丢失用户消息。完整修复须先建立可持久核对的 Lead
投递归属及释放边界，再持久化取消回执和队列快照；覆盖多条派活、用户混排、消费竞态、
丢回执、重启与其它控制端。该问题本轮未修复，不能视为结束协同已保证清除待执行派活。

当前文档要求保留以下回归方向：

- Service 边界：`orcaLifecycleService`、`orcaWorkerCreationService`、`orcaTeamService` 的单测覆盖 start/enable/create/dispatch/idle/archive/auto-bridge 关键路径。
- Auto-resume × auto-bridge：pending/deferred 的 vendor 终态不得 bridge / 置 `error`；失败轮随后的 unclaimed `done` 同样不得收口（含用户接手 force-flush 之后、无 persist-id 的零输出尾巴）；无配对 `done` 的旧 tail 不得吞掉后续更大 generation 的产品 `done`；surface/exhaust 恰好一次收口；成功续跑保持 `running` 且 pending 仍在；手动 stop 仍不 bridge。见 `autoResumeBookkeeping.test.ts` 的 `shouldSkipOrcaWorkerTerminal` 与 `interruptedContinuationContract.test.ts`。
- 空闲 live 直发：`orcaInterAgentDispatcher` 在 `session.send()` 前必须先 `prepareUnhealthySession`，再重新 `getLiveSession`；prepare 关闭旧 handle 后不得继续向旧对象 send。并发直发必须串行化到同一把 per-session 锁。
- Worker 创建权限偏好：覆盖无保存偏好时默认 `bypassPermissions`、已保存的 `auto` / `bypassPermissions` 继续优先、MCP 显式 `auto → bypassPermissions` 必须先经用户确认且取消／超时零副作用、复用 Team 时省略不重置／显式才更新、首个与后续 Worker 都读取共享创建偏好、已有 Worker 权限不反写、renderer localStorage 启动同步与 tool 写回，以及旧 device-link 被控端被阻止开启协同并提示升级。
- 交接与恢复（2026-11-11）：创建回执的 `initial_task_state` / `file_access`；出错 Worker 的异常终止回报带原地恢复说明；归档或重新派活后该 Worker 的过期异常终止回报被撤下且回执带回正文，成果与其他 Worker 的回报不动；已归档 Worker 的名字可重新使用；远程 Agent 写进协同正文的虚拟路径落成本机路径。
- MCP 工具：`cindy_orca` 22 工具（19 team + 3 只读诊断）的 role gate、ctx 缺失、worker/main 误调用、soft/hard limit、duplicate label、budget model API mode gate；`create_workers` 另覆盖默认 hard limit、配置 hard=3、部分成功、连续失败与 hard-limit 后不再调用 host；`update_worker` 覆盖归属校验（跨 lead 拒绝）、role/label 归一、idempotent 空操作、duplicate label 与生成标题同步；诊断工具的纯只读语义（无 active team 时返回空 workspace、不建 team）；排队消息控制 6 工具的归属校验（跨 lead 拒绝）、完整 consuming 投影、非 lead 条目拒绝（`NOT_LEAD_MESSAGE`）、自身队列非协同条目拒绝（`NOT_ORCA_MESSAGE`）、steering 拒绝（`MESSAGE_CONSUMING`）、撤回结清 accepted 暂存、合并的连续性、冲突零修改与移除回调结清，以及转插话的原因回执与排序落点；`send_to_worker` / `send_to_lead` 的 `delivery` 缺省不透传、显式插话与各类 fallback 原因；`interrupt_worker` 另覆盖队首预留、暂停态、graceful-stop 全部 outcome、auto-bridge 抑制和 done 互斥。
- Codex MCP context：`CodexMcpThreadContextStore` 覆盖按 threadId 查 context、unknown / missing threadId fail-closed、unregister 后清理、`vendorOptions` 引用保持；`codexHttpBridge` 覆盖从 JSON-RPC `params._meta.threadId` 注入真实 session context。
- Host 归属校验：`send_to_worker`、`interrupt_worker`、队列控制、`idle_worker`、`archive_worker` 经共享 `resolveWorkerRef`（同时接受 worker_id / session_id 两种 id）必须以 caller 自身 Lead 身份校验，拒绝跨 workflow worker id 与 ctx 缺失；即使模型传错 id 或换用另一种 id，也不能越权操作。
- UI route：Orca worker 不出现在 sidebar，Lead 自动进 split route，worker deep link 解析到 Lead split route；对应行为由 `apps/desktop/src/renderer/features/cc-agent/__tests__/OrcaWorkflowRoute.navigation.test.tsx` 与 `OrcaWorkflowRoute.compat.test.tsx` 覆盖。
- Fork / side_chat 底座：user fork、assistant fork、Codex `tailTurnsToDrop`、Claude turn-final assistant uuid、tool_use 拒绝。
- Worktree：toggle off/on、非 git/已在 worktree 只 disable worktree toggle、不阻断 send；Lead close 后清 worktree。
- 重启后 Lead↔Worker 互访(resume)回归矩阵：覆盖开启路径 `enableTeam` 自动首 worker / MCP `start_team` + `create_worker` / renderer `requestEnableCollab` → `SESSION_ENABLE_ORCA` → `enableTeam`，以及重启时机“对话中途”和“初始化完毕但未对话”；验收动作至少包含 `list_workers` 可见 worker、Lead 侧 `send_to_worker` 可投递或排队、Worker 侧 `send_to_lead` 可回传、focused / idle worker 可 resume。
- 重启矩阵 / 场景 1「lead worker 正常初始化」：创建协同后应同时写出 Lead `orca_role='lead'`、worker session `orca_role='worker'`、`orca_workers` link 与 focused/list projection，renderer split view 和 MCP `list_workers` 都能看到同一 worker。
- 重启矩阵 / 场景 2「协同进行到一半，重启 maker，lead worker 能正常互相访问」：已有 Lead↔Worker 对话历史和可能的 running/done 状态时，重启后依赖 `sessions.orca_role` + `orca_workers/orca_teams` 懒合成 vendorOptions / worker link，`send_to_worker` 与 worker `send_to_lead` 仍能恢复投递；恢复 Worker runtime 必须保留 `sessions.permission_mode`，不得静默升级权限。
- 重启矩阵 / 场景 3「刚开启协同，初始化完毕后，不进行任何对话，重启 maker，lead worker 能正常互相访问」：空 worker 不能只停留在 DB link；ready placeholder 必须让 worker agent 侧写出可 resume 的历史，尤其防止 Codex rollout 缺失。
- 重启矩阵 / 场景 4「先开单会话，进行到一半的时候，通过提示词开启协同，看到 lead worker 正常初始化，然后立刻重启 maker 后，lead worker 能正常互相访问」：提示词路径必须走 MCP `start_team` + `create_worker` 与 shared lifecycle service，不能绕开 worker link、role 标记、vendorOptions rehydrate 和 resume 约束。
- 重启矩阵 / 场景 5「先开单会话，进行到一半的时候，通过协同按钮开启协同，看到 lead worker 正常初始化，然后立刻重启 maker 后，lead worker 能正常互相访问」：按钮路径必须从 `requestEnableCollab` 进入 `SESSION_ENABLE_ORCA` / `enableTeam`，并满足与 MCP 路径相同的重启恢复与互访能力。

### 坑点与不变量

#### 1. Codex MCP context 路由必须 fail-closed（状态：不变量）

Codex HTTP bridge 只能把 JSON-RPC `params._meta.threadId` 当业务会话路由依据；`mcp-session-id` 只标识 MCP transport、不证明 maker session 归属，因此不作为路由依据。路由规则：threadId 命中已注册 context 时才注入；缺失、未知、batch 内不一致或不完整时一律不注入，让工具调用安全降级为 NO_SESSION_CONTEXT，绝不猜一个 ctx 造成跨会话串线。实现见 `CodexMcpThreadContextStore.getContextForThreadId` 与 `codexHttpBridge` 的 message-level routing。

#### 2. Codex MCP context 生命周期必须跟 thread 绑定（状态：不变量）

Codex thread start / resume 成功后必须注册 `threadId -> session context`；session close 时必须 unregister。context 注入发生在 tool-call message 处理期间，不依赖 turn/item notification 的时序窗口，也不依赖 TTL。这样长 turn、并发 tool call、outdated notification 都不会影响 session context 的可用性；真正缺少 `_meta.threadId` 时仍按坑点 #1 fail-closed。

#### 3. worker 控制入口必须按 caller 自身 Lead 身份做归属校验（状态：不变量）

`send_to_worker` / `interrupt_worker` / 队列控制 / `idle_worker` / `archive_worker` 通过共享的 `resolveWorkerRef` 解析目标：它**同时接受 worker_id 与 worker session_id 两种**（id 当 opaque token、精确匹配，命中 0 个 → NOT_FOUND、多匹配 → 报错且无副作用），但**只在 caller 自身的 worker 列表内**解析。必须用 caller 自身的 `ctx.sessionId` 作为 callerLeadSessionId，校验目标 worker 与该 Lead/team 一致；ctx 缺失必须直接拒绝（`LEAD_NOT_SUPPORTED`，不放行、不回填），跨 workflow 的 worker id 在 host service 层拒绝。这是与坑点 #1 正交的纵深防御：fail-closed 路由保证 ctx 不串成别人，归属校验再挡住“ctx 正确、模型传错 id”的越权。实现见 `orcaTeamService.ts` 的 `resolveWorkerRef` 与各 worker 控制方法。

`switch_focus` 是纯 UI focus 操作，走单独的纯函数 `findFocusTargetWorker`（`orcaTeamService.ts`）：**worker_id / session_id 优先精确匹配，label 兜底**——比 mutation 工具多接受人类友好的 label（人/agent 常按 label 切画面），故意不复用 `resolveWorkerRef`（mutation 工具不该认 label）。register.ts 的 IPC handler 与 MCP holder 两条 switch_focus 路径共用这一个 helper，不要再各自 inline find。

#### 4. `orca_worker_bridge` 对 Codex/Pi 共享桥接全局可见（状态：follow-up）

Claude 的 per-session MCP 仅在 `orcaRole === 'worker'` 或 `orcaRemoteWorker === true`
时挂载 Worker 桥接；普通任务与 Lead 也有 `getSessionContext`，不能把访问器存在当作 Worker
身份证据。Codex/Pi 共享 HTTP bridge 在工厂阶段没有真实任务身份，仍需注册全局 server；
工具调用时必须从 `getSessionContext` 读取宿主绑定的真实身份，按本地 Worker link 或远端
Worker 来源校验，普通任务 / Lead 调用返回明确错误，不猜测缺失的 ctx。实现与挂载矩阵
回归见 `packages/orca-workflow/src/orca-bridge-mcp.ts` 及其 `orca-bridge-mcp.test.ts`。

#### 5. Lead prompt 的诊断工具名（状态：已解决）

历史问题：`renderOrcaLeadSystemPrompt`（`packages/orca-workflow/src/orca-bridge-prompt.ts`）的 Lead prompt 用裸工具名引用 `get_workspace_info` / `worker_status` / `read_worker`，而这些过去只在 Claude-lead 专属的 `orca_bridge` 里、Codex Lead 看不到，会制造稳定噪音。统一后这 3 个诊断工具以**同名裸工具**桥入全局可见的 `cindy_orca`，Claude 与 Codex Lead 都能解析到真实工具，噪音消除。Lead prompt 继续只用裸工具名；新增流控文案只声明 `interrupt_worker`、`get_worker_queue_status`、`merge_queued_messages` 的选择与原子性边界，并按 [`maker-core-and-agent-behavior.md`](maker-core-and-agent-behavior.md) §4 保持 system 段改动最小、用快照测试锁定。

#### 6. Agent／模型选择在发送边界应用（状态：不变量）

Lead／Worker 可在 Claude Code、Codex、Pi 三者间双向切换并选择模型；选择先登记为 pending intent，不打断当前轮次。跨 Agent 切换在下一次发送前关闭旧 runtime 并重建，保留协同身份；协同直发先调用 `applyPendingAgentSwitchIfIdle`，队列出队与恢复继续复用统一发送事务。已派发的本地回执使用实际接受消息的 runtime 的 Agent，不能返回切换前的 Worker 快照；仍在队列中的消息沿用当前 Agent，不预报尚未执行的切换。SSH 任务仍不支持跨 Agent 切换，用户不能借此改变 Agent 位置。effort 仍是 per-turn 参数。实现见 `sessionAgentSwitchHandler.ts`、`orcaInterAgentDispatcher.ts`、`orcaTeamService.ts` 与 `register.ts`；三者六个方向与 Lead／Worker 的回归见 `sessionAgentSwitchHandler.test.ts`、`orcaInterAgentDispatcher.test.ts`、`orcaTeamService.test.ts` 和 `makerSendTransaction.test.ts`。

运行设备 Worker 的派发仍经 `maker:input:enqueue`，成功只确认投递到那台电脑，不等于模型已经执行。投递后经已有 `local-db:messages:around-client-id` 按该输入的 `clientId` 读取单条消息（`radius: 0`，正文限 1 字符）；非 queued 回执的 Agent 取接受输入时写入的消息行 `agentKind`（`cc` 归一为 `claude-code`），不取入队前或之后的任务配置。尚未接受、旧端缺少引擎字段或读取失败时只回 queued，不预报待切换引擎，也不把已投递输入变成失败重派。普通派发与打断改派复用这一口径；不增加 wire 字段或改变共享链路。运行设备出队、恢复发送时，统一事务同时识别本机 `orcaRole` 与持久化的 `orcaRemoteLead`；切换应用后意图仍在则拒绝发送到旧 Agent，不信任输入来源标签来判断身份。失败只阻断该任务本次发送，不断开共享链路、不影响其他 Worker。回归见 `orcaRemoteWorkers.test.ts`、`orcaRemoteWorkerRuntime.test.ts` 与 `makerSendTransaction.test.ts`。

执行设备上的真实 Worker 同样受原地切换边界约束：切换 handler 从任务行读取 `orcaRemoteLead`，用户不能通过显式 `agentDeviceId` 将它迁到第三台电脑；同位置的三 Agent／模型切换仍允许。既有供应商组内部立即换位置例外保持不变。手机模型面板在 Orca Agent 已位于另一台电脑时，目标 Harness 的预取、能力缓存、面板加载和选中校验均从那台电脑读取；切换意图仍交给任务所属电脑执行，不因此开放换电脑。
Desktop 与 Mobile 同时按已有的 `orcaRemoteLead` 投影隐藏换电脑入口，不把执行设备 Worker 的空 `orcaRole` 误认为普通任务，也不改变其协同角色。旧控制端仍由上述主进程拒绝迁移，不增加 wire 字段。

Desktop Orca 同 Agent 选模只登记意图，发送边界重新核实目标窗口（含 Pi 最终窗口）。
按 2026-11-18 用户裁决，同账号 owner 的设备互联选择在宿主核实精确窗口后自动整理；
device-link 仍拒绝控制端提交任何窗口确认数字。桌面本机确认继续绑定具体路由及当时的窗口，
仅调整 effort／Fast 可以保留。共享任务访客与供应商分享不获得设备互联自动整理权限。
执行设备上只有 `orcaRemoteLead` 的 Worker 也按同一授权判断与窗口核实流程处理。
Pi Worker 的换模若必须先退役原进程，又无从核实目标最终窗口，则保留原路线。

Orca Agent 在另一台同账号电脑时，发送边界重读执行电脑的授权目录。
这类远控选择若无法核实目标窗口、Pi 执行端不能提供最终窗口，或重建未完成，保留原路线和意图，
阻止本次发送。发送失败只影响当前任务，不重连、不重派，也不影响其他 Worker。

Worker 创建与默认模型继承边界对历史短 ID 做 provider-aware 兼容：优先保留目标路由上
可用的精确 ID；只有精确匹配失败、候选来源属于 managed Gateway、且
`namespace/short-id` 规范候选恰好一个并同时存在于 `list_available_models` 的 capabilities
清单、Model Registry 又确认该路由 ID 本身就是稳定模型身份时，才在内存中解析为规范 ID。
不能只按后缀推断，否则会把标准模型静默切到同后缀的折扣模型。Custom Provider 的精确短 ID
必须保持不变；候选为零、多个或目录身份不一致时 fail-closed，不猜测、不改写已有 Lead、
Session 或默认配置的持久化值。
Worker defaults 中单独缓存的 `providerId` 不约束从 Lead / 硬编码默认值继承模型的规范化；
它只有在仍提供最终精确模型 ID 时才参与最终路由。反过来，旧 defaults 只缓存 `model` 而
没有 `providerId` 时也不能借用 Lead 来源，必须按当前已连接来源解析默认路由。缓存来源已失效
或不提供该模型时，创建边界可回退搜索当前已连接来源，但最终仍必须得到精确路由或唯一
managed 规范候选，否则在 reservation / bootstrap 前拒绝。

Worker 创建边界一旦解析出实际来源，就必须把该 `providerId` 写入 Worker session；不能因为
来源属于官方订阅或 managed 默认路由而重新清成 `null`。显式来源优先；未显式选择时，同
agent 且提供目标模型的 Lead 来源优先，其次使用有效 Worker defaults 来源，再按同一份当前
provider routing snapshot 解析默认来源。Lead 已绑定的同模型来源当前不可用时必须在
reservation / bootstrap 前明确拒绝，不能静默改走 Cindy AI 或其它凭证家族；旧的 model-only
defaults 则按当前 snapshot 解析并保存实际来源。这样 Claude Code 的 Anthropic 来源会稳定得到
`oauth-bearer`，显式 Cindy AI / 自定义 Provider 仍保持各自路由。

#### 7. Prompt / tool / MCP 注册路径必须评估 maker-core 四指标（状态：不变量）

任何改动落在 prompt 拼接、tool/MCP 暴露、translator、event loop、model 映射、usage/token 计量路径时，都必须评估缓存率、性能/返回速度、返回内容准确性，并按 [`maker-core-and-agent-behavior.md`](maker-core-and-agent-behavior.md) §3 给出实测证据。尤其不要把 per-turn 易变内容塞进稳定 system/developer 前缀，不要在会话中途随意增删/重排 tool 定义。

#### 8. `forkedAtMessageId` schema 注释滞后（状态：follow-up）

`forkedAtMessageId` 需要覆盖 user 与 assistant 两种 fork 来源，schema 注释也应按该语义维护，见 `apps/desktop/src/main/localDb/schema.ts` 的 `sessions.forkedAtMessageId`。这是文档/注释 bug，不影响运行；后续改 schema 注释时必须通过正常 migration/代码 review 流程，不手改 migration。

#### 9. `parent_session_id` 不表示 Orca 派单（状态：不变量）

`parent_session_id` 是 fork/session-branch 关系，不是 worker 归属关系。Orca 归属必须查 `orca_teams/orca_workers`；route 行为回归见 `apps/desktop/src/renderer/features/cc-agent/__tests__/OrcaWorkflowRoute.navigation.test.tsx` 与 `OrcaWorkflowRoute.compat.test.tsx`。

#### 10. Worker 回收要克制（状态：无损 idle release 已落地）

Worker 的价值在于上下文可延续、可观察、可介入。PR #340 已落地无损的 idle release：idle watcher 在 Worker 超过设置的空闲阈值、没有运行中的 turn、已跟踪的后台工作、待完成的 wake continuation 或排队输入时，关闭本进程持有的 Maker runtime，并以 CAS 原子写入 `status = idle` 和 `idle_since`。`idle_since != null` 是 runtime 已释放的持久化标记，不是 `idle/running/done/error` 之外的第五种 Worker 状态；Worker 记录、session、历史和上下文都继续保留。

再次向该 Worker 派发任务时，既有 resume 链路会复用或重建 runtime，并在任务被接受时恢复运行态。共享 userData 多实例下，watcher 只释放本进程实际持有 runtime 的 Worker；没有本地 runtime 的记录保持不变，由其 runtime owner 负责处理。

这套机制只等价于无损 hibernate，不等价于 archive/delete。`idle_worker/archive_worker/end_team` 仍保留显式控制语义；长期 Worker 的自动有损回收，以及 persistent/ephemeral 分型后的差异化回收策略，仍应保持保守并在后续单独落地。

## Part 2 · 未来规划

### 执行单元愿景

Orca 的长期方向不是“进入一个固定协同模式”，而是在主线旁随手开启一组 **side activity / child execution**。不同类型底层能力不同，但 UI 和控制面尽量统一：都能被看见、被管理、被中断/归档、记录来源、产物和状态。

顶层 side activity 目标类型：

- `worker`：Lead 派单的 side session，可持续、可插话、可回传。
- `side_chat`：用户从某个消息/turn fork 的分支对话，自驱探索，默认不回传，可选回传。
- `workflow_run`：确定性编排运行，展示 step 树、进度、失败点和产物。

`subagent` 不是顶层 side activity。它是 runner：默认轻量、用完即弃，作为 workflow step 或 Lead 临时小活的底层执行体。只有当用户需要看过程、追问、接管、留痕时，才把其记录接手成可见 side session。

### 三态拆分

未来所有可见执行单元都要拆开三件事：

| 维度        | 问题                            | 示例取值          |
| ----------- | ------------------------------- | ----------------- |
| 对象在不在  | 身份、历史、上下文是否保留      | exists / deleted  |
| UI 显不显示 | 是否挂在当前面板或 sidebar      | active / archived |
| 后台醒没醒  | SDK/进程是否 live、能否马上接活 | live / dormant    |

不要再让 `idle`、`archive`、`close` 混着表达这三件事。archive 是 UI/可见性，dormant 是后台活性，delete 才是对象删除。

### Worker 生命周期分型

当前 schema 尚未落地 persistent/ephemeral 字段和分型策略。PR #340 先提供了与类型无关的 idle release/resume 基础能力：所有合法 Worker 状态都可在空闲超时后释放本地 runtime，以 `idle_since != null` 记录释放结果。下面两类是后续分型后的目标策略：

Worker 计划分两类：

| 类型       | 语义                                          | 默认回收策略                                     |
| ---------- | --------------------------------------------- | ------------------------------------------------ |
| persistent | 长期协作者，价值是上下文延续与可介入          | 允许无损 hibernate/resume；不自动 archive/delete |
| ephemeral  | 可观测的一次性执行单元，像“看得见的 subagent” | done/error 后可优先进入回收候选                  |

`role` 与 lifecycle 正交。`developer/reviewer/tester/merger` 是职责，不表示长期或一次性。分型落地后，创建时可以声明 lifecycle；运行中升降级放后续。

一次性任务不一定要开 worker。只有满足“需要独立可见历史、多轮追问、Lead 切过去 review、用户接管、共用模型/桥接/审计”等条件时，才值得用 ephemeral worker；否则应走 subagent。

### 顶层类型与 Runner 分层

第一层是顶层 side activity：

| 类型           | 可视化对象                 | 介入深度                               |
| -------------- | -------------------------- | -------------------------------------- |
| `worker`       | 单条 side session 的过程流 | 深：派活、追问、接管、回传             |
| `side_chat`    | 分支对话的过程流           | 深：用户自己驱动，可选择回传           |
| `workflow_run` | 编排树、进度、失败点、产物 | 编排级：pause/cancel/retry/skip/看产物 |

第二层是 workflow_run 内部 step 树：每个 step 有 runner，默认是 subagent；高风险、长耗时、失败、需要用户介入的 step 可以使用 worker runner 或被接手成 worker。

workflow step 不是顶层类型；它属于 workflow_run 内部。`subagent` 也不是顶层类型；它是 runner。

### Side Chat

side_chat 和 worker 共用同一套 pane 外壳。区别不在 UI 壳，而在关系契约：

| 维度     | worker                                             | side_chat                                               |
| -------- | -------------------------------------------------- | ------------------------------------------------------- |
| 发起者   | Lead 派单或用户显式创建 worker                     | 用户从当前消息/turn fork                                |
| 默认通信 | Lead ↔ Worker，可自动/手动回传                     | 用户 ↔ Side chat，默认不回传                            |
| 结果归属 | 默认回给 Lead，由 Lead 验收                        | 默认留在分支，可选采纳/回传                             |
| 关系字段 | task、role、label、return_to、communication policy | source session/message/turn、fork reason、return policy |

PR #107 已完成 side_chat 的底层 fork 数据动作：

- user fork：复制该 user 之前上下文，新 session composer 预填原提问。
- assistant fork：复制到该回复所在 turn 的末尾，避免 dangling tool_use。
- Claude：找复制边界前最近的非 subagent assistant uuid，传 `upToMessageId`。
- Codex：先 ThreadFork latest，再按 `tailTurnsToDrop` ThreadRollback 尾部 user turns。
- 新 session 记录 `parentSessionId/forkedAtMessageId`，但目前仍作为普通 session 跳转。

side_chat 待落地的是：

1. 登记成 side activity 对象：补 `execution_type='side_chat'` 和关系契约。
2. 挂进统一 pane，而不是现在 `navigate(/cc-agent/<newSession.id>)` 跳走。
3. 关系契约分型：默认不回传、可选回传/采纳、记录来源 turn 和产物 provenance。

### 关系契约

关系不应做成单一 `relation_kind` 枚举。它应是一组字段，至少包括：

- `execution_type`：`worker | side_chat | workflow_run`。
- `lifecycle_kind`：`persistent | ephemeral`，适用于 worker / side_chat。
- `source_session_id`。
- `source_message_id` 或 `source_turn_id`。
- `initiator`：用户 fork、Lead 派单、workflow 触发、系统恢复等。
- `return_to`：结果回给哪个 parent / step / 用户动作，或 none。
- `communication_policy`：父子单向、父子双向、允许用户接管、允许同级等。
- `artifact_ownership`：diff / 文件改动 / 产物默认归谁。
- `provenance`：来源、采纳、覆盖、人工介入、预算/门禁结果。

注意 workflow_run 不是扁平父子关系，它有 `run → step → runner` 的嵌套树；关系表需要能表达这一点。

### 控制面九大机制

统一 side activity 外壳背后需要九类控制面能力：

1. **能力矩阵 / UI 降级契约**：每种 `execution_type × lifecycle_kind × runtime state` 下哪些动作可用，例如 send、interrupt、effort、archive、resume、接管、delete。
2. **通信拓扑**：谁能给谁发消息，父子、同级、用户接管分别如何路由。
3. **结果回传**：自动回、人工拉、完成时聚合、只留分支，要与当前粗粒度 auto-bridge 区分。
4. **产物聚合**：多个执行单元的 diff、文件改动、报告、结论如何聚合进主线决策。
5. **取消 / 中断 / 重试语义**：谁有权中断，是否级联；workflow step retry 是新 runner 还是复用 worker。
6. **质量门禁 / Lead 验收**：`done` 只是执行结束，质量裁决是正交轴。不要把 `gate_failed` 塞进 worker status；应记录 quality verdict / terminal reason / provenance。
7. **并发与资源治理**：soft/hard limit、排队、优先级、压力下回收策略。
8. **预算闸**：per-worker 与 per-team 的 turn/token/cost 上限；soft limit 交给 Lead/用户决策，hard limit 终止并记录原因。
9. **权限 / 归属 / 一致性修复**：谁能接管，child 能否看 parent 上下文，孤儿 step/worker 如何 reconcile，回传失败如何补偿。

### 分阶段路线

1. **稳住当前 worker 底座**：Codex MCP context 路由已是 fail-closed、worker 控制入口已按 caller 归属校验（坑点 #1/#3 已是不变量）；剩余 follow-up 是补 worker bridge role gate（坑点 #4）、持续补回归测试。（坑点 #5 已随诊断工具桥入 `cindy_orca` 解决；`orca_bridge`（A）已整体删除。）
2. **生命周期建模**：引入 `lifecycle_kind` 与 live/dormant，统一 resume helper，默认不自动有损回收。
3. **side activity 关系层**：新增关系/side activity 数据结构，兼容现有 `parent_session_id/forked_at_message_id` 和 `orca_teams/orca_workers`。
4. **side_chat 纳入 pane**：复用 PR #107 fork 动作，但创建 side_chat child execution，挂到统一 pane，默认不回传。
5. **统一控制面**：能力矩阵、通信/回传/产物聚合、质量门禁、预算治理。
6. **workflow_run**：引入 step 树、runner 策略、step retry/skip/cancel、关键 step 接手成 worker。

### 待讨论项

1. 关系层是单表、事件表 + projection，还是按 side activity / workflow_run 拆表。
2. side_chat 默认展示策略：创建后立即占 worker pane、开新 pane tab、还是进入 side activity 列表待用户选择。
3. side_chat 结果采纳 UX：回传一段总结、插入 parent composer、生成 diff/provenance review，还是三者都支持。
4. persistent/ephemeral 默认值：side_chat 默认 persistent 还是 ephemeral。
5. workflow step 何时自动接手为 worker：失败、超时、高风险文件、用户点名，判据需要收紧。
6. budget / quality routing 作为 skill+memory 决策，还是主进程 deterministic policy，如何与用户偏好并存。
