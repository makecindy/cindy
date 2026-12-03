# 云端 Cindy 的本机 Orca 协同

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件记录云端本机协同的协议约定。

Desktop 和手机用同一套 Device Link 调用控制任务所属的那台电脑。云端 Cindy 首次挂上桌面已有的
`maker:worker:*`、`maker:team:end`、`maker:session:enable-orca`、`maker:session:disable-orca`、
`maker:mark-orca-role`、`maker:collaboration-settings:get` 和 `local-db:orca-workflows:*`。
任务 ID、成员 ID、输入回执和历史沿用原载荷，派发后失联按现有 `DELIVERY_UNKNOWN` 处理，控制端核对历史和队列。

`supportsOrcaWorkerPermissionMode` 与 `supportsOrcaWorkerUpdate` 在 Orca 服务就绪时为真；同条件补报可选的
`supportsOrcaWorkerModelGroup`。新控制端连接旧后台时，能力为假或缺省，并按现有界面提示更新。
旧端仍会返回 `CHANNEL_NOT_ALLOWED` 拒绝未提供的调用，禁止用普通建任务冒充成功。旧控制端连接新后台
仍按原有能力位选择功能，忽略不认识的模型组能力。可按任意顺序更新后台和控制端。

`maker:orca:worker-changed` 复用当前 Lead 任务的订阅。权限决定走原任务交互，`INTERACTION_DISMISSED` 的
`resolvedAs` 为可选的 `allow` 或 `deny`，缺少时按已有的关闭事件处理。只有同账号、远控授权仍有效的控制端
可读写；sharedTask 访客和 scoped peer 在准入处被拒绝。资料被桌面占用时，读取团队和成员仍可用，修改会被拒绝。

Relay 仍转发原有的 invoke、reply 和 push。没有新增帧、路由、凭据或协议版本，自建中转沿用通用转发。
生产处理器、同账号订阅、授权代次变更、访客拒绝、关停及重启回报的回环验证见
[`orca.test.mjs`](../../../apps/host/src/agent/orca.test.mjs)。跨电脑运行 Worker 仍按[独立协议](orca-remote-worker.md)协商。
