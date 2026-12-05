# 协同远端 Worker：Worker 在另一台电脑运行

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

同账号插件引擎派活（#13225）：`…:caps` 可选返回 `pluginEngines: true`，仅在目标声明支持时送 `…:open.agentKind = acp`。
`providerId`、`model` 指明插件提供的引擎与模型，`agentDeviceId` 仍相对工作电脑解释；`…:models` 可选附 `pluginEngines`，不改变内置引擎目录；插件目录暂不可读时回 `pluginEngineCatalogUnavailable: true`，与无可用插件的成功结果区分。
工作电脑复用创建与权限校验，模型来源电脑仍按现有远控和引擎开放状态放行。首条派活沿既有输入通道，仅实际关联的 Lead 电脑可带 ACP 入队，
完成回复走原有自动回报。旧端不声明能力时停止创建，不切换引擎或工作电脑。
不新增 channel 或中转帧，自建中转无需升级。回归见 `orcaRemoteWorkers.test.ts`、`orcaRemoteWorkerHost.test.ts` 和 `orcaRemoteWorkerRuntime.test.ts`。

## Worker 模型身份展示（2026-12-02）

协同列表的任务投影可选增加普通模型来源 `session.providerId`、托管路由名
`session.modelGroupRouteName` 与用于显示实际运行模型的 `modelIdentity`。不写回派活或权限。
跨电脑 Worker 复用现有的 `maker:list-active` v2 轮询：仅同账号 Lead 在
`orcaWorkerModelSessionIds` 指定自己已绑定的任务时，回包对应行可选附上
`workerModelIdentity`，未启动运行时的已绑定任务作为 idle 行返回；旧端忽略可选请求字段，
新 Lead 在缺少身份时回退引擎图标与既有模型名。被控端按传输来源、未释放的 Worker 绑定及
既有任务可见性逐项核对，普通列表、共享任务访客、供应商分享不返回这些身份字段。
不新增通道、轮询周期或 relay 帧；自建中转仍按原业务载荷透明转发。

## 云端 Cindy 作为运行设备

主动回报的 `…:bridge` 请求可选携带 `senderMessageClientId`：执行设备仅从发出该回报的输入中选择
仍可见的消息，Lead 用它做来源定位；`reportedInputClientIds` 仍只用于回报结算，不作定位兜底。
旧 Lead 忽略新字段，新 Lead 收到旧请求或无效锚点时仍投递回报，仅打开来源任务。自动回报只从
既有历史读取里对上且可见的输入行取锚点。不新增通道、网络往返或 relay 帧，两端可任意顺序升级。

桌面 Lead 使用现有版本 1 的 `caps`、`models`、`open`、`archive` 和 `release`。
云端沿用同账号 Device Link 授权，来源电脑取传输层盖章的设备号。任务与来源标记同一次写入。
打开或更新的回执写后失联时以原任务 ID 核对。明确返回 `DELIVERY_UNKNOWN` 时，Lead 保留创建收据，
由已有恢复流程核对归属或释放未关联标记。普通创建通道拒绝远端 Worker 标记及复用其任务 ID。

工作目录以运行设备为准，显式目录使用 Device Link 目录守卫并核对目录存在。未指定时由云端分配对话目录。
云端公布本地模型组和 ACP 能力，解析所选路线后核对运行位置、引擎、模型和权限。需要把 Agent 再放到另一台
电脑的选择会在创建前拒绝。明确选择运行设备自己的 Agent 仍可创建。派活附件沿用桌面对跨电脑 Worker 的限制。
Worker 的权限沿用 Lead 创建时给出的档位，云端的本机 Worker 创建偏好独立保存。
本机 ACP Worker 首次启动和恢复时均凭活跃的来源绑定为工具调用盖章，主动回报复用桌面 Lead 的桥接。
旧桌面 Lead 对 ACP Worker 的主动回报仍会拒绝；Worker 随后按原有流程在完成时自动回报，回报去重保持恰好一次。

云端保存 Lead 来源与派活输入的关联。相同输入 ID 回读既有回执。已释放的来源拒绝新的派活，
排队中的同类输入在执行前复核归属，用户输入队列保留。归档先停止 Worker 运行，再保存关闭回执。
任务与目录保留，用于查看原有记录。主动回报复用现有桥接，反向远控不可用时由桌面 Lead
沿已有投影及历史回读自动回报。恢复只影响这次 Worker 调用，复用当前连接与相同输入 ID 进行核对。

旧执行端对 `caps` 返回 `CHANNEL_NOT_ALLOWED`，桌面沿现有流程提示更新。
请求、回包和 relay 帧沿用已发布协议。自建中转可继续按现有 invoke、reply、push 转发。
两端生产接收处理器、桌面自动回报及反向桥接回归见 [云端 Orca 回环](../../../apps/host/src/agent/orca.test.mjs)。

## Auto 审批的模型目录查证

同账号执行电脑通过原有 `maker:orca:remote-worker:models` 回包可选声明
`modelCatalogInvalidations: true`，表示本机内置模型目录的既有通知能力。桌面执行端查询本机时保留
该字段，云端执行端当前省略。新版桌面和云端 Lead 在既有 `link-open` 声明
`orca-catalog-invalidations-v1`，表示能接收组目录失效。执行端在同一条已接受的
`background-link-v1` 链路上完成本机模型读取、并复核该控制端可接收四类失效时，才随原回包
附加 `backgroundCatalogInvalidations: true`。新版 Lead 用这个字段核实完整通知，并要求本轮已接纳输入的
设备、模型位置与 ID 精确匹配。旧执行端、未经后台链路协商的调用、撤权后的链路均不能提供完整查证；
模型读取仍按原路径，审批按普通输入处理。旧 Lead 忽略新增能力和字段。

已有 `maker:provider:changed`、`maker:agents:changed`、`maker:model-catalog:changed` 沿用
`sessions` 路由，已接受同账号后台链路也可接收空对象失效通知。已通过同账号认证的链路才能进入后台
投递，逐设备撤权、账号代次和连接代次在投递时复核，分享受邀者及共享任务访客不在该路径内。
受控目录转发时排除变更来源，来源 ID 留在执行端。Orca 目录读取与审批不为这些通知新建链接或
订阅，也不轮询。云端 Lead 的普通读取可能复用未完成后台协商的路径，这时保留普通审批。
打开链接时已有控制订阅的 Lead（例如正在远控执行端的桌面），若该链接未协商
`background-link-v1`，仍可读取目录，创建 Worker 走普通审批。

`provider-group:changed` 登记为 `sessions` 的只读失效事件。组设置变更、本机账号状态变化和转分享
状态变化接入既有广播旁路；本机窗口仍接收自己的 `providerId`。新远端事件的业务载荷为 `{}`，
同一目标同时持有订阅与后台链路时也只发一次。已有组设置通知对不识别新事件的同账号控制端
沿用 `maker:provider:changed`；新版 Mobile 消费组目录失效，桌面收到一种通知后沿现有目录刷新。
既有会话订阅与受控横幅判据保持原样。通知只使该设备的查证失效；在途旧结果不得进入审批，通知
正文和能力字段均不进入模型或 Agent 工具结果。

能够使用查证的控制端也走同一条可靠投递路径，即使已经订阅 `sessions`。写入窗口拥塞时，用现有的
队列暂存该对端尚未送出的失效，每类只留最后一条。窗口恢复后补送，已经进入传输层的帧仍由原传输负责。
暂存未清时，模型读取继续返回目录，但省略完整通知声明。撤权、换账号或旧链路结束时销毁暂存。
不能恢复的推送错误关闭该对端的被控方向，使用现有断链信号让 Lead 作废查证。健康对端照常收发，目录查证
不增加请求、订阅或中转帧类型。

此增量使用既有 `link-open` 能力列表、invoke 回包和 `push` 信封。自建中转按现有规则转发不透明
正文和签名，现有版本可用。签名互通覆盖 `scripts/device-link/interop.test.ts`，业务回环和审批
覆盖 `dispatchWeakNetwork.test.ts`、Host `device-link.test.mjs`、`orca.test.mjs` 与
`hostReviewContextParity.test.ts`。

### Mobile 目录刷新

新版 Mobile 仅在同账号、非 scoped 的 `link-open` 和 `subscribe` 同时声明 `background-link-v1` 和
`orca-catalog-invalidations-v1`，用于接收目录失效，不参与 Orca Auto 审批查证。分享和其他 scoped 链路
不声明这两项，Mobile 也不消费 scoped 来源的 `provider-group:changed`。支持这两项的被控端在建链时不装
legacy `'*'`，被控横幅仍由原有显式订阅决定；已接受的同账号链路通过既有可靠失效路径收到一次空对象通知。

Mobile 按来源设备合并 50 ms 内的通知，只补读仍在使用的模型组或供应商摘要；没有消费者时只标过期，不发 RPC。
软失效保留模型组展示快照，迟到的旧回包不写入。旧版 Mobile 继续用既有通知和按需读取；新版 Mobile 连接不推送
组失效的旧主机时仍按需读取：成功结果复用 15 秒，确认不支持则 5 分钟后可重试。此行为不新增帧、topic 或中转要求。
实现见 [`controllerCapabilitiesFor`](../../../apps/mobile/src/device-link/DeviceLinkContext.tsx) 和
[`hostModelGroups.ts`](../../../apps/mobile/src/session/hostModelGroups.ts)，回归见
[`historyViewProvider.test.tsx`](../../../apps/mobile/src/__tests__/historyViewProvider.test.tsx)。

## 云端 Cindy 作为 Lead

云端 Lead 选择另一台同账号电脑作为 Worker 运行设备时，复用桌面的
`orcaRemoteWorkers` 创建、派活、历史核对、回报与释放流程。控制端仍向 Lead 所在的云端
发送已有协同请求；云端再以自己的 Device Link 身份调用运行设备，不让控制端自报来源设备号。
反向 `maker:orca:remote-worker:bridge` 只认传输层盖章的调用设备：它必须对应云端 active team
中的 Worker、远端任务 ID 与 Lead ID。共享任务访客、scoped peer 和载荷里伪造的设备号均不能授权。

设备目录读取不完整时不开放新的运行设备选择；选定后仍按目标 `caps` 核验旧端能力。
新云端 Lead 连旧桌面执行端，缺少 `caps` 或 `open` 时明确提示更新，不借普通新建任务通道降级。
旧控制端连新云端 Lead 继续使用既有能力位和请求字段。工作目录、附件、模型组、Agent 位置与
插件引擎沿桌面的逐项协商；不额外修改协议版本、invoke 载荷外壳或 relay 帧，自建中转无须更新。
远端写入后断联时保留原 clientId 和 `DELIVERY_UNKNOWN`，只查询投递回执及历史，不自动重派。
归档先取得运行设备的停止回执，再保存释放状态；任务记录和目录保留。
控制端的授权在创建和派活请求发送前复核。已接纳派活的后台轮询和自动回报使用云端当前账号与团队绑定，
撤销原控制端不影响执行电脑继续回报。Lead 的诊断复用运行设备目录、轮询状态和远端最后一条回复。
云端生产入口回归见 `apps/host/src/agent/orca.test.mjs`，投递不明与恢复细节回归见
`apps/desktop/src/main/maker-ipc/__tests__/orcaRemoteWorkers.test.ts` 和
`orcaRemoteWorkerRuntime.test.ts`。

`read_lead_history` 通过已有 Worker bridge 的 `args` 接受可选 `order`，显式指定时由支持的 Lead
原样返回该字段。省略仍按时间正序。旧 Lead 会忽略新参数并返回原有正序分页，响应没有
`order` 时按旧行为解释。游标须沿用同一排序方向，Worker 的归属校验沿用原通道。

`maker:input:get-projection` 的既有输入投影可选增加 `turnInProgress`，由输入协调器按
当前派发、运行、交互及终态持久化边界生成；它不表示 vendor 的 `isTurnRunning`。
Lead 的自动回报同时识别既有 `autoResumePending`、`usageLimitWait` 和隐藏续跑队列，
读取历史后再次核对投影，恢复期间保留原派活身份，不推进回报去重游标。旧查看端忽略新字段；
新 Lead 连接旧运行端时仍使用既有恢复字段，完整的进行中边界核对需要运行端同时更新。
只调整单个 Worker 的回报收尾，不改变通道、权限、relay、服务端或 Mobile 原生配置。

主动回报可选追加 `maker:orca:remote-worker:bridge`，仅同账号 allowlist；不进入共享任务、
供应商分享清单。运行设备从本机持久来源标记选定 Lead 电脑，传真实任务 ID、Lead ID、
四个既有 Worker 工具名之一与其原参数。Lead 从 server 盖章的来源设备 ID 反查 active team
内的 Worker，核对真实任务和 `worker_id`，再调用与本机 MCP 相同的 handler／schema；
请求不能自报本机 role 或指定任意目标。根 Agent 回报限制在运行设备转发前执行。
桥接请求可选增加 `reportedInputClientIds`（最多 64 个安全 ID），由运行宿主在工具调用入口
同步捕获本轮已消费输入，不接受模型参数指定。Lead 仅结清相交的等待输入；仍在排队的新
输入保持持久等待记录和运行状态。旧端缺少此字段时不清除等待记录，保留自动回报兜底；
新字段不改变四个 MCP 工具 schema，也不改变本机 Worker 的回报路径。
`caps` 可选增加 `workerBridge: true`，协议版本仍为 1，既有 open/release 载荷不变；
桥接沿既有同账号远控授权，Lead 电脑未开放反向远控时也保留自动回报，不扩大授权。
旧端忽略可选字段或返回 `CHANNEL_NOT_ALLOWED`，保留原有完成后自动回报，不降级为通用 handoff，
不自动重试结果不明的写操作。完整主动往返需要 Lead 与运行设备均更新，服务端无需变化。
`get_current_session_id` 和 `list_sessions` 可选投影既有远端来源标记；普通任务不增加空字段。
桌面及手机的控制端继续通过任务所属电脑使用协同，不新增 UI、push 或 Mobile 原生输入。
故障动作只影响当前 Worker 的一次桥接请求，不重启 peer 或共享 relay；另一设备的自动回报
继续由既有运行时处理。权限隔离、旧端、账号切换与真实 handler 往返见
`apps/desktop/src/main/maker-ipc/__tests__/orcaRemoteWorkerBridge.test.ts`。

Orca 原地 Agent 切换补充边界：执行设备任务按既有 `orca_remote_lead` 判定，
与 `orca_role` 一样拒绝用户换 Agent 位置，不新增 wire 字段或版本要求。
Mobile 对已在另一台电脑运行的 Orca Agent，按所展示的模型目录所在电脑查询
`maker:get-capabilities`；登记切换仍发给任务所在电脑。旧端保持原能力校验，
不会因目标电脑未注册该 Harness 而回退到别的电脑执行。

Desktop 本机 `maker:switch-session-agent` 的可选第 7 参增加
`confirmedContextWindow`（正整数），仅供同 Agent 选模保留已核对的窗口。
Renderer 与本机 Host 同包升级；不向 device-link 发送该字段，Host 对远程传入
显式拒绝，沿用 SET_MODEL 的本机确认边界。无此字段仍可登记选择，但 Orca
发送时若需要未确认的窗口重建，会保留意图并拒绝发送，用户可重新选择后确认。

与[「远程 Agent」](remote-agent.md)方向相反：协同的 Lead 与团队留在 A，单个 Worker 的任务、目录、命令与文件都在 B(运行设备)。
B 上的 Worker 是一条普通任务，`sessions.orca_remote_lead`(migration 0124，JSON 见
`apps/desktop/src/shared/orcaRemoteWorker.ts`)记录派活电脑与 Lead；派活、停止与回报复用现有会话通道。
方案与产品决策见 [`../orca-cross-device-worker-plan.md`](../../orca-cross-device-worker-plan.md)。

- **新增 channel**(`packages/device-link/src/orcaRemoteWorker.ts`，只进同账号 allowlist，不进共享任务清单)：
  `maker:orca:remote-worker:caps`(能力探测，回 `{ version, agentDevice? }`)、`…:models`(查询工作电脑的模型与 Agent 位置)、`…:open`(按 A 给定的任务 id 新建 Worker 任务，
  幂等；超时 60s)、`…:release`(结束协同，任务与文件保留，幂等)。B 侧实现见
  `apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts`。
- **幂等 open 的终态检查**：同来源、同 Lead 且未 release 的已有任务也必须仍为 `active`；
  已归档／软删除时拒绝并返回既有 `PRECONDITION_FAILED`，不新建、不复活。A 保留未确认创建
  收据，恢复仅解除未关联标记。该检查使用 B 的现有 status 列，不新增 wire 字段或改变版本；
  旧 B 仍保留原行为，B 更新后生效。
- **实际档位**：`open` 回包可选 `effort` 是 B 已保存的解析结果，同 ID 重试也从已有任务读取。
  空字符串保留无档位状态；旧 B 不返回该字段时，A 保留原来的请求值降级规则。字段增量不改协议版本，
  旧 A 忽略它，新 A 不向旧 B 要求新增请求字段。
- **实际 Fast 状态**：`open` 回包可选 `fastMode` 是 B 已保存的布尔值，新建和同 ID 重试均取真实任务，
  A 的代理任务和创建结果沿用它，显式 `false` 不被请求中的 `true` 覆盖。旧 B 缺省时，A 保留请求值的
  降级规则；旧 A 忽略新增字段，版本与请求不变。完整状态一致性需要 A/B 均更新，服务端无需改动。
  此字段不改变 B 的模型准入：当前显式开启不支持的 Fast 仍在创建前拒绝，不新增静默降级。
- **来源身份**：派活电脑取 server 盖章的 `src`(`DeviceLinkInvokeContext.controllerDeviceId`)，不采信载荷自报；
  非 device-link 调用与共享任务访客一律拒绝。`open` 指定的 `workingDir` 与 `maker:create-session` 同口径经
  B 的目录守卫(`device-link/dispatch.ts` 的 `PATH_GUARDED_CHANNELS`)；不指定则由 B 分配任务目录。
- **旧端降级**：旧版 B 没有这三个 channel，回 `CHANNEL_NOT_ALLOWED`；A 据此把该电脑显示为「需要更新」，
  **不回退**到普通 `maker:create-session`(普通任务没有防嵌套与来源标记)。B 新、A 旧时 B 不受影响。
- **可选运行设备**：`maker:orca:execution-devices`(只读)由 A 本机界面与控制端共用，返回
  `{ devices: [{ deviceId, name, platform, supported }] }`；逐台探测 caps，旧版标 `supported:false`，
  探测失败的不列出。共享任务访客拒绝。
  Mobile 使用同一只读通道获取 A 视角的设备，模型与 Agent 从所选运行设备读取。
  新手机连接旧 A 收到 `CHANNEL_NOT_ALLOWED` 时隐藏设备选择，原来的 A 本机 Worker 创建不变。
  首个与追加 Worker 都沿用既有可选 `executionDeviceId` / `workingDir` 字段；「对话」不传目录，
  「指定目录」传 B 上的绝对路径，由 B 校验；失败不回退 A。
- **Worker 模型组**：`maker:session:enable-orca` 和 `maker:worker:create` 追加可选 `modelGroup`
  （任务运行电脑的组 ID，最长 64 字符）。控制端仅在 Lead 宿主声明 `supportsOrcaWorkerModelGroup`
  时显示并发送。若另选运行设备，Lead 从已有 `caps` 读取 `modelGroup: true`，在选项中标为
  `supportsModelGroup`，再次确认支持才把组 ID 随已有 `open` 请求交给运行设备。组 ID 由任务运行
  电脑解析，凭据停留在宿主进程。未提供组 ID 时沿用原创建路径。旧宿主和旧执行设备继续支持具体
  模型，选组后若发现设备降级则停在创建之前。沿用原有同账号授权、幂等 ID 和中转载荷外壳。
  - **2026-12-02 补充**：`maker:orca:remote-worker:models` 回包追加可选只读字段 `customRoutes`、`mergedProviderRoutes` 与 `modelGroups`（仅含脱敏后的模型简称与自定义路由说明，不含供应商连接名、邮箱、账号 ID 或设备 ID），供 `list_available_models(execution_device_id)` 同层优先展示执行电脑的自定义路由；旧执行端省略这些字段时自动兼容退化，旧 Lead 忽略新增字段。Agent 侧 `create_worker` / `create_workers` 现已放开 `execution_device_id` + `model_group` 组合：Lead 在线上传递非 `acp` 占位 `agentKind` 以兼容既有 `open` 解析器，执行端在 `modelGroup` 不可解析且无具体模型时 fail-closed 返回 `PROVIDER_ROUTE_UNAVAILABLE`，并在调用方显式指定 `effort` / `fastMode` 时优先保留调用方设置。不新增 channel 或中转帧，自建中转无需升级。

- **A 驱动 B 的其余通道**全部是已有同账号 channel：`maker:input:enqueue`(按 `clientId` 幂等，
  `durableDelivery`)、`maker:input:get-projection`(投递回执)、`maker:list-active`、`local-db:sessions:get`、
  `local-db:history:messages`、`maker:abort-session`；B 不需要知道「这是协同派活」，只认来源标签。
- **恢复暂停**：B 的 `INPUT_ENQUEUE` 按已有自动消息来源判据处理 `origin.kind`，Orca 派活不解除
  崩溃恢复后的队列暂停；普通手机／桌面用户输入仍可解除恢复暂停，用户 Stop 暂停不受影响。
  不新增 wire 字段或改变版本，A 的既有派活载荷不变；旧 B 保持其原有行为，需更新 B 才有此修复。
- **收尾限制**：当前 abort/release 不取消未消费的远端派活，结束协同后队列仍可能继续执行。
  远控入队后的来源不足以可靠区分 Lead 派活与用户输入，本轮不通过清空队列规避；待专门设计
  持久投递归属、取消回执与释放边界后修复，详见 `orca-team-architecture.md` 的已知限制。
- **B 侧约束**：带标记的任务不能再开启协同(`assertLeadCollabProjectEnabled` 统一拒绝 Worker 与远端 Worker，
  覆盖 IPC、远程与 Agent 工具入口)，不能复制到其他电脑(`task-migration/service.ts`)；侧栏照常显示，
  任务头标注「来自 X 的协同」，结束后显示「协同已结束」。
