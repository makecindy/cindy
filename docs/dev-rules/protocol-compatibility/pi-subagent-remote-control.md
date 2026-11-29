# Pi 子代理远程控制

同账号 Desktop 控制端继续使用现有 `maker:pi-subagent:control`
（`sessionId`、`taskId`、`action`、可选 `childId` 和 `message`）及
`maker:agent-task:stop`（`sessionId`、`taskId`）。Host 接收端现与 Desktop
共用子代理运行记录的查找、子项校验、终态判断、运行者归属和精确停止逻辑。
`stop`、`steer`、`follow_up` 只控制活跃运行；`resume` 只在父 Pi 任务已加载且
该运行终态时可用。Mobile 同账号控制端使用同一通道和操作条件，入口位于 Pi 子代理详情卡，
与 Desktop 共用 `maker-shared/agentTask` 的旧通道错误判定。Host 在写入运行者邮箱前，
以及恢复路径异步准备后的新运行记录和
子进程启动前，均核对本次捕获的账号与资料占用代次；启动前失效会清理尚未启动的
新运行记录并明确拒绝。账号切换按捕获的 owner 快照拒绝；资料被桌面占用或占用代次
变化按资料写闸拒绝。

本次没有新增 wire 字段、channel、推送、轮询或 relay 类型。
新 Desktop／Mobile 对新 Host 可正常控制。新控制端对旧 Host 收到 `CHANNEL_NOT_ALLOWED`
（桌面 IPC 归一为 `DEVICE_LINK_CHANNEL_NOT_ALLOWED`）时显示既有的「被控端需升级」提示，
保留运行中状态，停止按钮仍可重试。`UNSUPPORTED_CAPABILITY` 是业务拒绝，
沿用原操作的失败处理。旧 Desktop 对新 Host 保持原有能力。不同账号、资料占用或另一仍存活的
运行者持有该运行时，接收端在可见副作用之前拒绝。终态、运行者已消失和未加载父任务沿用现有结果语义。

回归入口：`apps/host/src/device-link.test.mjs` 经真实回环 Device Link 验证
远程控制、精确停止、恢复、账号切换和资料占用拒绝；
`apps/desktop/src/main/maker-ipc/__tests__/stopAgentTaskHandler.test.ts`
验证共用控制逻辑的运行者归属；桌面侧栏生产入口的旧 Host 降级用例验证提示与忙态。
