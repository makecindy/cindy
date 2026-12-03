# 云端作为被控端的任务运行控制 v1：实施方案

基点：`main` 4b86b9fb79。桌面接收端位于 `apps/desktop/src/main/maker-ipc/sessionHandoffCore.ts`，Host 已复用该接收器，但 `apps/host/src/device-link.ts:631–638` 未传 `sessionControl`，故能力探测不声明 `sessionControlVersion: 1`。本笔只装配共用 `createSessionControlService`，不导入 `*.desktop.ts`，不新增 wire 字段。

| 桌面 v1 动作 | Host 接线与结果 |
| --- | --- |
| `get-runtime`、`set-runtime` | 复用 Host 的 `readSessionRuntimeProfiles` 和 `createSessionControlRuntimeWriter`；读取含运行中、待生效、权限、路由与代次，实际模型按 `control.effectiveOverride ?? profiles.effective`；写入保留 `expectedGeneration` CAS，目标为本机或本设备号时归一为本机。 |
| `stop-turn` | 接 Host 活会话的优雅停止及轮次代次，不把请求发送成功误写成已停止。 |
| `control-session` | 接既有输入协调器的暂停、继续、重试和原生压缩，沿用 `runSessionExecutionAction` 与持久队列快照。 |
| `list-queue` | 先完成队列恢复，再返回与桌面同形状的队列检查结果。 |
| `steer`、`queue-update` | 共用发送方回执、正文校验、队列项来源和一次性认领；新旧回执在落盘后结算。 |
| `queue-cancel`、`queue-steer`、`queue-move` | 复用队列控制主体；原项身份、消费中状态及位置检查和桌面一致。 |

**装配与闸门。** 在 Host 输入队列增加受限控制端口（恢复、快照、比较替换、文字更新、撤销、插话、移动及持久完成），避免外部直接操作内部 coordinator。`runtime-selection.ts` 暴露受保护的读写端口；`main.ts` 将它们、Maker 活会话、任务元数据、权限提交、执行动作与队列端口装入同一个 `SessionControlService`，再交给 `createHostSessionHandoff`。每次读写捕获同一账号/DB 实例、资料占用代次和 Device Link 控制端授权代次；异步后、写入前、返回读取结果前复核。写闸同时拒绝停服、资料被桌面占用、账号切换和撤权。设备限定任务 ID 只在发送端拆成目标设备与本机任务 ID；Host 不代转发。普通任务和真正执行在 Host 上的 Orca Worker 均按本机任务行、当前归属和可见性校验；代理任务不可冒充本机 Worker。

**协议与未知结果。** 只有十个端口全部就绪才传 `sessionControl`，由现有接收器声明 `sessionControlVersion: 1`；更新 `docs/dev-rules/protocol-compatibility/cross-computer-task-action-receipt.md` 记录 Host 的声明和新旧互通。旧 Host 继续因能力位缺失返回 `REMOTE_UNSUPPORTED` 与现有“需更新”提示。已发写请求断链/超时沿用 `REMOTE_RESULT_UNKNOWN`（插话为 `DELIVERY_UNKNOWN`）；调用方凭原任务 ID、队列消息 ID、轮次/运行代次或回执读回对账，绝不自动重放。`get/set_session_runtime`（迁移表 22b）可向 Host 的 `cindy_helper` 传入这同一服务：`host-tools.ts` 已有调用授权，写闸仍由服务端口保证；实施时先用本机 Agent 真实工具入口验证，若其冷启动/任务身份不能安全接入，就保持 22b 待办并在 PR 写明阻点，不单独造服务。

**控制端入口核对。** 十项动作的唯一非测试发送装配在桌面 `mcp-integrations/sessionControlRemote.ts`，由 `mcp-providers.ts` 的 Agent `cindy_helper` 路由调用。手机 `apps/mobile/src` 和桌面 renderer/preload 没有调用 `maker:session:handoff` 的这些动作；它们现有的任务设置、排队与停止界面走各自既有的远程通道。本笔云上验收因此由独立桌面的 Agent 工具入口发起，不把手机模拟器当成这条 v1 能力的验收前置。

**测试。** 先在 `apps/host/src/device-link.test.mjs` 的真实回环 Device Link、合成账号与 SQLite 夹具中钉修复前红例：桌面远程客户端探测缺 v1。随后逐项测十个动作及持久状态，普通任务和设备限定的 Host Worker 各至少一例；旧 Host 仍提示升级；账号换代、资料占用、控制端撤权和写后丢回包均拒绝旧结果且不重放。另以 Host 的本机 Agent 工具入口验证 22b；跑 Host/桌面相关单测、类型检查、协议及规则检查。

**云上验收（须 Lead 排时段）。** 先由 Lead 排独立桌面及云主机候选包，不碰用户正在用的桌面；在同账号独立桌面建隔离的普通任务和 Host 执行的 Worker，读取运行设置与队列，依次做改设置、停止、暂停/继续/重试、插话及队列操作，逐步记录 UTC 与截图并对云端 SQLite 只读核对同一 ID 和次数。压缩只在独立测试任务满足引擎条件时执行。旧版降级、撤权、占用及丢回包用本地真实回环夹具，不更改云主机账号或权限配置。云上使用前先向 Lead 要独立桌面和云主机时段；无需手机模拟器。
