# Orca 协同不可约简契约

> **读取时机**：修改 Orca 的派单、调用者身份、协同队列、回报结算或 Worker 运行态之前
> **适用路径**：`packages/orca-workflow/**`、`packages/lizi-mcps/src/orca/**`、`packages/lizi-mcps/src/xdt-helper/{*worker*,*_queued_message*,start_team,end_team}.ts`、
> `packages/{device-link,maker-shared}/src/orca*.ts`、`packages/maker-core/src/agents/shared/orca-report-policy.ts`、
> `apps/desktop/src/main/maker-ipc/{orca*,agent-input-coordinator,queuedAcceptedCallbacks}.ts`、`apps/desktop/src/main/localDb/**/orca*.ts`、
> `apps/desktop/src/main/maker-host/orca*.ts`、`apps/desktop/src/main/device-link/orca*.ts`、`apps/desktop/src/shared/orca*.ts`、`apps/desktop/src/main/mcp-integrations/{codexHttpBridge,codexMcpThreadContextStore,codexEnvironment,piEnvironment}*.ts`、
> `apps/host/src/agent/orca*.ts`、`apps/mobile/src/session/orca*.ts`

- **Lead 提示词与宿主回执是同一份契约**：派单走 Orca、汇报标明实际执行通道、多角色先核实全部目标与创建授权、何时算派出与何时可静默收尾，正本是 `renderOrcaLeadSystemPrompt`，由 `orca-bridge-prompt.test.ts` 钉住；提示词引用的回执字段与取值（`wake_kind`、`queued_message_id`、`dispatched` 等）必须是对应工具真实返回的，由 `orcaLeadReceiptContract.test.ts` 拿真实工具输出逐项对照；改一边须同步另一边和测试。只建成员不算派出，原生子代理不能冒充 Orca Worker。
- **Lead 与 Worker 的分工**：细则正本是 `renderOrcaLeadSystemPrompt`（rule 2a），本文不复述；行为由 `orca-bridge-prompt.test.ts` 钉住。
- **身份和队伍由宿主确认**：Lead 控制入口以调用方身份经 `resolveWorkerRef` 解析自己活跃队伍的成员；`parent_session_id` 是会话分叉关系，不是派单归属。Worker 工具以宿主绑定的会话经 `resolveWorkerLink` 复核，Codex 以线程绑定恢复会话，跨电脑还须校验同账号来源、设备与代理任务；身份缺失或不符时拒绝，不信模型填的 ID。
- **忙时排队，接收才接管运行态**：`orcaInterAgentDispatcher.ts` 遇目标忙默认排队，只有显式 `delivery=steer` 才尝试插话；确定拒绝不改走排队，结果未知且原项仍在队列时不另投一份。入队不算运行；新轮的 `running` 与待回报身份绑定真实 `accepted`，底层派发成功才提交，失败按原归属回滚，不覆盖已成立的终态。
- **队列修改走宿主操作，不拼多步流程**：中断先保留替代输入再停旧轮，合并由宿主校验并交换队列；插话、改序、撤回走各自的队列入口，单条暂停由用户掌控。Worker 经 `orcaWorkerReportQueue.ts` 只读写自己仍在 Lead 队列的回报，本轮归属不可从正文或队首猜测。
- **送达回报不等于 Worker 完成**：`captureLocalWorkerReport` 只在回报被接收（排队时须已持久化）后，按捕获的派单身份结清自动回报义务，不凭回报写 `done`；`handleWorkerTerminalTurn` 再按实际轮次终态更新，未交且仍欠回报才由宿主兜底转交，手动停止不自动回报。旧轮或迟到回执不能改新轮；重派错误 Worker 时已过期的失败通知不再唤醒 Lead。
- **完成确认与派新活互斥，回收不丢数据**：`orcaTeamService.ts` 串行处理确认与派发；`orcaIdleReleaseWatcher.ts` 只释放符合条件的空闲运行实例，保留任务和工作目录：Desktop 与 Node Host 共用，默认空闲 30 分钟、用户保存 0 即关闭；以瞬态方式关闭，回合未结、有排队输入或待交回报、运行时无法恢复、跨电脑代理行均不释放，有待答提问时按更长宽限，`error` 行释放后仍显示失败。有执行设备的 Worker 只在登记的电脑执行，代理行不启动本地 Agent（`orcaRemoteWorkers.ts`）。
- **跨电脑按接收端能力降级**：桥接只转发 `ORCA_REMOTE_WORKER_BRIDGE_TOOLS` 白名单；旧端不支持主动桥接时保留历史回读兜底，结果未知不得自动重发。增量字段遵循[跨端协议兼容](protocol-compatibility.md)，不能把旧端可能忽略的新字段当作已交付的信息。

- **跨电脑归档**：执行设备在发送锁内核对 Lead 归属。主动归档本机供应商时关闭选定的 SDK 会话，包括进行中的回合。同账号其他供应电脑先通过 `maker:remote-agent:v1` 的 `worker-archive` 查询运行代次。确认请求带回本次选定的设备与代次，重新发起归档会重新选择。供应端确认原生句柄关闭后返回匹配的回执。执行设备切换供应电脑时，随路由提交保存离开的设备。归档还须向这些设备只读核实同一 Worker 已停机，或适配器已确认启动未留下运行实例。新 open 等待准入期间，历史设备的旧回执不可用。任一不可达或缺少凭据时保留槽位。他人分享的供应商（`share:`）不向使用者出具停机回执：当前或先前使用它时，由执行设备关闭选定的 SDK 会话并断开运行，确认本机已无该会话后即可归档，对方不可达也不阻塞；分享方在 `REMOTE_AGENT_HOST_IDLE_MS` 内无人读取时自行结束残留运行。同一 Worker 用过的同账号供应电脑仍须逐台出具回执。供应端记录按应用进程启动轮次隔离：同轮未确认的运行标记与共享中转等不可确认状态，即使代次缓存逐出或 host 重建，仍会阻止归档；换轮后无当前运行、准入或未确认标记时，可以使用本轮随机恢复代次，确认时逐个清理旧轮标记。旧版执行端无活代理时仍兼容原查询与确认；仍有已释放代理时需升级或重启执行端，新版执行端只允许该类代理接受恢复代次。旧供应端缺少可信回执、在途启动、繁忙或不可达均保留 Worker；持久化的 `done`、`error` 或空闲状态不能释放槽位。已完成归档的重试复用执行设备的持久回执。保留时执行设备把供应端原因（仍有未确认关闭的实例、需要更新、不可达或繁忙）转告 Lead；旧执行设备只能给出笼统结论时，Lead 补充更新提示。
- **跨电脑 Worker 只经 `archive_worker` 归档**：MCP 批量归档遇到跨电脑 Worker 的代理任务整批拒绝并提示使用 `archive_worker` 或协同界面归档。其余通用入口（侧栏、远程元数据补丁、定时归档）同样不绕过远端停止确认：队伍仍活跃且尚未确认停机时，`sessions.setStatus` 与 `sessions.setTerminalStatus` 两个 SQLite 事务拒绝把代理任务改为归档（`orcaRemoteWorkerArchiveGuard.ts`）；本机 Worker 与普通任务不受影响。`idle_worker` 对跨电脑 Worker 只停止当前一轮，回执标明执行电脑上的运行实例未释放，释放仍须 `archive_worker` 确认停机。

Worker 注意力真源与回报合批见[架构原则与不变量](architecture-invariants.md)；提示词进入模型时核对[maker-core 与 Agent 行为边界](maker-core-and-agent-behavior.md)。
