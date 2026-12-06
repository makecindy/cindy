# Orca 协同不可约简契约

> **读取时机**：修改 Orca 的派单、调用者身份、协同队列、回报结算或 Worker 运行态之前
> **适用路径**：`packages/orca-workflow/**`、`packages/lizi-mcps/src/orca/**`、`packages/lizi-mcps/src/xdt-helper/{*worker*,*_queued_message*,start_team,end_team}.ts`、
> `packages/{device-link,maker-shared}/src/orca*.ts`、`packages/maker-core/src/agents/shared/orca-report-policy.ts`、
> `apps/desktop/src/main/maker-ipc/{orca*,agent-input-coordinator,queuedAcceptedCallbacks}.ts`、`apps/desktop/src/main/localDb/**/orca*.ts`、
> `apps/desktop/src/main/maker-host/orca*.ts`、`apps/desktop/src/main/device-link/orca*.ts`、`apps/desktop/src/shared/orca*.ts`、`apps/desktop/src/main/mcp-integrations/{codexHttpBridge,codexMcpThreadContextStore,codexEnvironment,piEnvironment}*.ts`、
> `apps/host/src/agent/orca*.ts`、`apps/mobile/src/session/orca*.ts`

- **Lead 提示词与宿主回执是同一份契约**：派单走 Orca、汇报标明实际执行通道、多角色先核实全部目标与创建授权、何时算派出与何时可静默收尾，正本是 `renderOrcaLeadSystemPrompt`，由 `orca-bridge-prompt.test.ts` 钉住；提示词引用的回执字段与取值（`wake_kind`、`queued_message_id`、`dispatched` 等）必须是对应工具真实返回的，改一边须同步另一边和测试。只建成员不算派出，原生子代理不能冒充 Orca Worker。
- **协同期间后续任务消息按 Worker 最新结算状态转派**：归属先看该 Worker 最近一条 `[Orca Worker report: <state>]`（落库 `orca_workers.latest_report`）；`waiting`/`blocked` 或尚无结算回报时任务仍开着，用户发给 Lead 的后续消息凡涉及该任务（追加、修正、催办、相关反馈）以用户原话经 `send_to_worker` 转给该 Worker，Lead 不得在会话内自行分析或执行；运行中的单按既有插话规则走 `delivery=steer` + supersedes 注记，须停下换新指令走 `interrupt_worker`，目标空闲时普通发送，转发回执带 `other_queued_messages` 且新消息补充/替换旧单时先按既有队列规则对账。`ready`/`failed`/`dropped` 表示该任务已终结、报告即它的最终结论，后续消息归 Lead 自己处理：直接回答、自己动手，或当新工作开一张新单，此时再把消息投给同一个 Worker 属未经验证的猜测；归属无法唯一确定时必须先询问用户，不得静默自执行或擅自改派；与任何 Worker 任务无关的问答、汇总仍由 Lead 直接回答。Worker 侧配套：Lead 转发的用户原文等同用户直接指示，依赖 Lead 近期讨论时经 `read_lead_history` 自取上下文。正本 `renderOrcaLeadSystemPrompt`（rule 2a）与 Worker 提示词转发原文句，由 `orca-bridge-prompt.test.ts` 钉住。
- **身份和队伍由宿主确认**：Lead 控制入口以调用方身份经 `resolveWorkerRef` 解析自己活跃队伍的成员；`parent_session_id` 是会话分叉关系，不是派单归属。Worker 工具以宿主绑定的会话经 `resolveWorkerLink` 复核，Codex 以线程绑定恢复会话，跨电脑还须校验同账号来源、设备与代理任务；身份缺失或不符时拒绝，不信模型填的 ID。
- **忙时排队，接收才接管运行态**：`orcaInterAgentDispatcher.ts` 遇目标忙默认排队，只有显式 `delivery=steer` 才尝试插话；确定拒绝不改走排队，结果未知且原项仍在队列时不另投一份。入队不算运行；新轮的 `running` 与待回报身份绑定真实 `accepted`，底层派发成功才提交，失败按原归属回滚，不覆盖已成立的终态。
- **队列修改走宿主操作，不拼多步流程**：中断先保留替代输入再停旧轮，合并由宿主校验并交换队列；插话、改序、撤回走各自的队列入口，停点由用户掌控。Worker 经 `orcaWorkerReportQueue.ts` 只读写自己仍在 Lead 队列的回报，本轮归属不可从正文或队首猜测。
- **送达回报不等于 Worker 完成**：`captureLocalWorkerReport` 只在回报被接收（排队时须已持久化）后，按捕获的派单身份结清自动回报义务，不凭回报写 `done`；`handleWorkerTerminalTurn` 再按实际轮次终态更新，未交且仍欠回报才由宿主兜底转交，手动停止不自动回报。旧轮或迟到回执不能改新轮；重派错误 Worker 时已过期的失败通知不再唤醒 Lead。
- **完成确认与派新活互斥，回收不丢数据**：`orcaTeamService.ts` 串行处理确认与派发；`orcaIdleReleaseWatcher.ts` 只释放符合条件的空闲运行实例，保留任务和工作目录。有执行设备的 Worker 只在登记的电脑执行，代理行不启动本地 Agent（`orcaRemoteWorkers.ts`）。
- **跨电脑按接收端能力降级**：桥接只转发 `ORCA_REMOTE_WORKER_BRIDGE_TOOLS` 白名单；旧端不支持主动桥接时保留历史回读兜底，结果未知不得自动重发。增量字段遵循[跨端协议兼容](protocol-compatibility.md)，不能把旧端可能忽略的新字段当作已交付的信息。

Worker 注意力真源与回报合批见[架构原则与不变量](architecture-invariants.md)；提示词进入模型时核对[maker-core 与 Agent 行为边界](maker-core-and-agent-behavior.md)。
