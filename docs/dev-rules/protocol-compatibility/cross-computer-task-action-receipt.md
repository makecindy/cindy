# 跨电脑任务行动回执

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

`maker:session:handoff` 增量支持 `task-action-capability` 与 `validate-task-action`。
新发送端先查询 `taskActionVersion: 1`，再发送带 Host 生成 `taskActionReceipt` 的消息；
缺能力时明确拒绝，不回退到旧发送方式。新接收端拒绝缺回执的旧请求，要求发送端更新。
完整任务互发需要两台电脑均升级；同账号鉴权、隐藏任务和共享访客限制不扩大。

回执只存在发送 Host 内存，绑定接收设备、发送任务、目标任务与正文，最长一小时；
接收端一次认领，强制经队列，在消费前回调发送 Host 复核。
确定未发送的本机失败或目标明确未接受时，发送端立即释放回执，避免离线尝试耗尽容量；
在途断连、超时、远端写后回执查询失败和无法识别的结果保留原有效期，不自动重发。
队列派发或丢弃后通过同一 `validate-task-action` 请求的可选 `release` 标志释放回执；
发送端删除回执后返回 `released: true`，重放无法通过验证，接收端才清除认领。
旧端没有该确认或未收到释放回执时保留原过期清理，不把旧端的普通验证成功当作释放成功。断线、撤销、账号切换或重启后
无法复核时不投递，不自动重放；已送达历史保留。未知投递结果仍要求先读取目标核实。
没有新 relay channel、服务端变更、数据库 migration 或 Mobile 原生指纹变化。

## 转达原话的核实标记（2026-10-23）

`maker:session:handoff` 与伙伴跨电脑私信的 `requestSource` 增加可选 `ownerVerified: true`：发送端只在宿主
核实为主人代办的轮次里转达时携带。接收端经 `readForwardedRequestSource` 只认字面量 `true`，并继续用
`matchesForwardedRequest` 校验正文；正文三行格式不变。旧接收端忽略该字段，行为与之前相同；旧发送端
不发送，新接收端按未核实处理。同账号鉴权、行动回执与共享访客限制不变。产品语义见
[伙伴代表谁](../../product-rules/teammate-authority.md)。

## 跨任务委派的原文正文（2026-11-05）

新版发送端的跨任务正文是 Agent 写的原文，回执 `requestSource` 增加可选 `plainBody: true` 与 `delegatedText`
（仅在发送端这一轮代表用户时出现，并与正文逐字相同；2026-11-08 起不再另经发送端审核）；`plainBody` 回执不再携带 `userText`，
只保留原请求出处的 `sessionId` / `clientId`；`delegatedText` 存在本身就是用户授权，不再另带 `ownerVerified`
（它只留在发给旧接收端的包装回执里）。`matchesForwardedRequest` 对 `plainBody`
只接受 `delegatedText === 正文`；三行包装与最初中文格式的校验、显示解码全部保留。

- `maker:session:handoff` 的 `task-action-capability` 回答增加 `plainRequestBody: 1`。发送端只在看到它时发原文与
  新回执；旧接收端收到的仍是改动前的三行包装与原话回执，逐字校验照旧通过。
- 伙伴跨电脑私信没有能力探测，且接收端按发送端存下的正文核对发件人，发送端暂时继续发旧格式。
  （2026-11-08 起 V2 不再适用：伙伴私信已移除，伙伴之间改用 `maker:session:handoff`。）
- 接收端 Auto 审核经 `verifiedOwnerRequestText` 读 `delegatedText`；旧发送端的回执没有 `plainBody`，
  继续以 `userText` 为意图。旧接收端的回退包装由发送端从自己当前的输入读原话生成，转过一手的委派读不到原话，
  回退为不带回执的普通正文。
- 本机持久化的队列与委派快照可选携带新字段；旧版本读到缺少 `userText` 的回执时按无效回执处理（不授权），
  不需要迁移。
  没有新 relay channel、服务端变更或数据库 migration。产品语义见
  [消息来源](../../product-rules/message-source.md#跨任务委派代办轮的转交带授权正文是原文)。

## 普通任务远程创建与项目发现（2026-11-11）

同一 `maker:session:handoff` 通道增加 `ordinaryCreateVersion: 1`、`projectCatalogVersion: 1` 能力。
显式选择插件引擎的普通任务仅在接收端另外声明 `ordinaryCreatePluginEngine: 1` 时发送。`create.agentKind` 增加 `acp`，
`create.providerId` 指定引擎，与 `model` 和 `agentDeviceId` 一起绑定在现有创建回执里。跨电脑创建的工作电脑须为同账号电脑，
接收端按其插件目录准入，不经此回执转借跨账号引擎。普通任务在本机创建时仍可按原授权使用已收到的插件引擎分享，
见[插件引擎远程调用](plugin-harnesses.md)。旧 Desktop 与只支持内置引擎的 Node Host 不声明该能力，显式选择 ACP 时不发送创建请求。
不变更 channel、授权规则或中转帧。回归见 `sessionHandoffRemote.test.ts` 和 Node Host `device-link.test.mjs`。
新发送端先探测；旧接收端没有能力时不发送创建请求。旧的既有任务投递与 `plainRequestBody` 协商不变。

- `action: create` 携带预分配 UUID、普通创建选项 `create`、原有正文与来源回执。
  模型、项目与工作目录在接收端解析；权限档由发送宿主读取来源任务，不能由工具参数指定。
  不携带 Worker、父任务、Bot 关系或自动回传配置。
- 行动回执增加可选 `operation`，创建时为严格解析后的完整配置序列化结果。接收端在准备与首次
  持久化前核对原宿主回执，防止同一正文被换成不同目录、模型或权限档。
- 支持自动命名的接收端在同一次能力查询返回 `ordinaryCreateAutoTitle: 1`。普通任务的委托未指定标题时，
  新发送端向有此能力的电脑省略 `create.title`，由接收端从委托正文提炼主题。向只支持
  `ordinaryCreateVersion: 1` 的电脑发送时，先从委托正文生成可读短标题，再把实际发送的创建参数绑定到回执。
  旧发送端传入的标题和调用方指定的标题按原值处理。插件沿用自身的命名约定。
- 同一回执只能认领一次；UUID 已存在时不修改、不重发首条消息。已建任务后的发送失败返回
  `CREATED_NOT_DELIVERED`，无法确定持久化结果返回 `DELIVERY_UNKNOWN`，工具保留 qualified ID
  供读取记录与队列；不自动重建。创建成功后首条消息沿原有普通输入队列消费。
- Desktop 接收端在发送锁前发现任务正在重启，或等待锁期间被重启打断时，返回已支持的
  `HOST_NOT_READY`。共享处理器按原协议结算认领，创建请求返回 `CREATED_NOT_DELIVERED`。
  此项判定限于获取发送锁前的重启拒绝，无法确认送达时仍保留 `DELIVERY_UNKNOWN`。
  旧版 Desktop 接收端仍会在重启屏障处抛出异常，发送方会收到 `DELIVERY_UNKNOWN`。
- `action: list-projects` 只读目标账号已有项目，使用已有分页与隐藏项目标记。只对同账号远控开放，
  不经 preload 暴露、不给共享访客开放。无新 channel、relay 载荷类型、服务端或数据库 migration；
  自建中转仍透传原有加密 invoke，对新旧两端都不增加中转要求。

## 新任务 worktree 的基线与回执中的实际位置（2026-11-28）

`action: create` 的 `create` 增加可选 `baseRef`：新任务 worktree 的显式基线（分支、远端引用或提交），
只在 `useWorktree` 为真时有意义。接收端在同一次能力查询返回 `ordinaryCreateBaseRef: 1`。

- 创建选项是严格解析的，旧接收端会拒绝未知字段。新发送端只在调用方传了基线时才带 `baseRef`，
  并且先看能力位：目标没有 `ordinaryCreateBaseRef` 时返回 `REMOTE_UNSUPPORTED`，不发送创建请求，
  也不去掉基线改从默认分支创建。没传基线的创建请求与此前逐字相同，新旧两端照常互通。
- `baseRef` 是创建配置的一部分，随 `operation` 一起绑定到行动回执，接收端在准备 worktree 和首次
  持久化前照常核对，同一正文不能被换成另一条基线。
- 接收端不信任对端：再次校验格式（不允许以 `-` 开头或含控制字符），有 `baseRef` 而没有
  `useWorktree` 返回 `INVALID_ARGS`。基线在任务所在电脑上解析；点名远端分支时先在同一份有界网络
  预算内拉取这一条分支。解析不了返回 `WORKTREE_UNAVAILABLE`，不创建任务、不回退默认分支。
- 创建成功的回包增加三个可选字段，均为追加，旧发送端忽略：
  - `worktreeBaseRef`：worktree 实际切出的引用，建了 worktree 时出现（没传基线时为默认基线）。
  - `worktreeBaseStaleReason`：基线没能从远端刷新，取自任务所在电脑上已有的副本。
  - `agentDeviceId`：模型由哪台电脑提供，`null` 为任务所在电脑自己。
- 旧接收端不返回这些字段。发送端按缺失处理：工具回执不给出 `provider_device_id`，并说明位置未知，
  不推断为目标电脑自己的供应商。
- Desktop 接收端与 Node Host 共用同一份创建实现，两者都声明 `ordinaryCreateBaseRef: 1`。
  没有新 channel、relay 载荷类型、服务端或数据库 migration；自建中转仍透传原有加密 invoke，
  对新旧两端都不增加中转要求。

回归覆盖 `apps/desktop/src/main/maker-ipc/__tests__/sessionHandoffIpc.test.ts`（接收端）、
`apps/desktop/src/main/mcp-integrations/__tests__/sessionHandoffRemote.test.ts`（发送端协商与旧端回包）、
`apps/host/src/device-link.test.mjs`（真实回环连接上的 Node Host 创建），以及
`apps/desktop/src/main/__tests__/worktreeDetectCwd.git-integration.test.ts`（真实 Git 的远端基线拉取）。

## Node Host 接收普通任务

Node Host 在同账号 Device Link 注册同一组 `maker:session:handoff` 操作，声明
`taskActionVersion: 1`、`plainRequestBody: 1`、`pluginCaller: 1`、
`ordinaryCreateVersion: 1`、`ordinaryCreateBaseRef: 1` 和 `projectCatalogVersion: 1`。控制桌面沿用现有的能力探测和参数；
未接入的旧 Host 仍拒绝此通道。Host 未声明 `ordinaryCreateAutoTitle`，控制端沿用生成短标题的兼容路径。
回执复核沿原通道向发送电脑请求，使用现有后台链路，不订阅推送。关远控、撤权、换账号或换资料所有权后，
先前入队的消息无法继续通过复核。目标在最终入队检查中已不存在或不可用时返回
`NOT_FOUND`，并走原有未投递回执释放。
Desktop 可向未被接管、可见的普通伙伴任务投递，内部群会话另有准入限制。
Node Host 的伙伴执行链尚未接入。对可见伙伴任务，返回普通结果中的 `UNSUPPORTED_CAPABILITY`，
发送端沿用已支持的错误码，并展示接收端使用现有语言资源生成的提示。缺失、隐藏及内部群任务
仍按 `NOT_FOUND` 拒绝。先前的 Node Host 仍可能把伙伴任务报为不存在。

Node Host 建好任务后，在输入队列尚未开始接受首条消息时，确定的资料占用、前置条件失效、
回执授权失效或入队前取消，作为明确未送达的结果交给共享接收逻辑。创建请求返回已有的
`CREATED_NOT_DELIVERED`，既有任务投递采用发送方已识别的错误码。共享逻辑通过
`validate-task-action` 的 `release` 结算，收到发送端 `released: true` 后清除接收端认领。
资料被桌面占用时也能释放本次既有回执，仍核对同一账号、对端和控制权限代次，且不能借此
验证新投递或写入任务。发送端未确认释放时保留既有过期清理。队列可能已接受或回包丢失时
继续按 `DELIVERY_UNKNOWN` 保留回执，不自动重派。

`list_available_models(device)` 沿用 `maker:orca:remote-worker:models` 的请求和模型目录回包，
只列 Host 已连接且能在本机执行的模型。Orca Worker 的能力探测、创建和桥接归独立的运行时接入，
Host 在此阶段仍不声明 Worker 执行能力。共享任务访客不获准调用上述通道。

注意先读取历史再决定是否重发。Node Host 实现现有的单任务只读通道
`local-db:history:messages`，供 `get_chat_history` 按完整任务 ID 读取结果及核对未知投递。
两端复用参数校验、游标、分页预算、错误正文脱敏和终态提示，并走同账号远控、撤权及任务可见性检查。

未新增 wire 字段或中转处理，自建中转继续透传同样的 invoke 和 invoke-result。
回归覆盖 `apps/host/src/device-link.test.mjs` 的真实回环连接、伙伴拒绝、创建后未送达与回执释放，
以及队列写后结果不明时保留认领。`apps/host/src/agent/input-queue.test.mjs` 覆盖排队撤销。

## 异步 Worktree 两阶段准备（2026-11-28）

为避免大型或 Multibox 仓库在远程 `send_to_session(use_worktree=true)` 期间超过 `maker:session:handoff`
65 秒隧道超时并回退为 `DELIVERY_UNKNOWN`，Desktop 与 Node Host 接收端在 `task-action-capability`
中新增可选能力位 `ordinaryCreateAsyncWorktree: 1`：

- **两阶段准备与短阈值快路径**：接收端在落库前先完成轻量 Git 预检（非仓库 / 未装 Git / 未登记 worktree
  仍同步返回 `WORKTREE_UNAVAILABLE`，不留空任务）。落库后挂起宿主自持的 `worktree-provisioning` 队列锁
  （`preserveOnStop: true`，拒绝外部 IPC 解锁）并后台创建 worktree。若 3 秒快路径内完成且队列空闲，
  直接绑定 worktree 并按原有同步结果返回；快路径内失败则删除未广播的未发送行并返回 `WORKTREE_UNAVAILABLE`；
  超出阈值或仓库/Multibox 队列繁忙时立即返回任务 ID，首条消息保持在持久化队列中，待 worktree 就绪并绑定
  DB `workingDir`/`worktreePath` 后自动解冻派发。失败时保持锁定，绝不降级到 base 仓库执行。
- **前后兼容**：wire 回包仍保持 `wakeKind: 'created'`，仅附带可选增量字段 `worktreeStatus?: 'provisioning'`，
  旧控制端按既有 `created` 成功接收而不会误报 `DELIVERY_UNKNOWN`；新控制端与本机 `send_to_session`
  将其投影为 MCP 输出 `wake_kind: 'provisioning'`、`worktree_status: 'provisioning'`、`worktree_path: null`。
- **可观测性**：`maker:list-active`（含 Device Link `summary: true, snapshotVersion: 2` 投影）保留兼容的
  `activityPhase: 'running' | 'error'`，并附带可选 `worktreeProvisioningStatus` / `Stage` / `StartedAt` / `Error`
  （脱敏裁剪），供远端 `get_task_digest` 返回 `phase: 'provisioning'` 或 `phase: 'errored'`，同时旧移动端与桌面
  控制端可直接显示运行中或错误指示。
- **不新增 relay channel 或 SQLite migration**：准备态持久化在 `<userData>/worktree-provisioning.json`；
  进程重启后残留的 `provisioning` 记录转为 `failed` 并继续持锁等待用户重试或删除。自建中转透传既有通道无需改造。

## 跨电脑任务运行控制、队列管理与订阅用量（2026-11-28）

同一 `maker:session:handoff` 通道增量声明 `sessionControlVersion: 1` 能力位，覆盖任务运行探针与控制面：

- `action: 'get-runtime'` / `'list-queue'`：只读查询目标电脑任务的完整运行时状态与输入队列，目标任务 ID 位于顶层 `sessionId`，由 `dispatch` 的隐藏伙伴边界统一拦截。
- `action: 'set-runtime'` / `'stop-turn'` / `'control-session'`：在目标电脑直调 `sessionControlService`，保留 `expectedGeneration` CAS、原子补丁、可选 `agentDeviceId`（`local` 或目标本机 ID 归一为 `null`）、`permissionMode` 权限提交回滚与优雅停止语义；绝不静默降级为 UI 通道。`control-session` 且 `control.action === 'compact'` 时，`resolveRemoteInvokeTimeoutMs` 沿用 11 分钟预算（同 `maker:compact-session`），其余动作保持 65 秒。
- `action: 'steer'` / `'queue-update'`：携带正文、`sender`、可选 `requestSource` 与发送端签发的 `taskActionReceipt`（`operation` 分别为 `'steer'` 与 `'queue-update:<queuedMessageId>'`），与原投递共用认领表与回执复核。`steer` 为同轮同步注入，结束后立即释放回执；`queue-update` 成功后将新回执绑定到替换后的排队项并释放旧排队项回执，失败时立即释放新回执。
- `action: 'queue-cancel'` / `'queue-steer'` / `'queue-move'`：以服务端认证的 `controllerDeviceId` 构造任务身份 `deviceId::callerSessionId` 或插件身份 `deviceId::pluginId` 校验队列项归属。
- 写操作在探测阶段发现缺 `sessionControlVersion: 1` 时明确返回 `REMOTE_UNSUPPORTED`（覆盖旧版 Desktop 与未装配 `sessionControlService` 的 Node Host）；在途超时、断连或账号切换后返回 `REMOTE_RESULT_UNKNOWN`（`steer` 返回 `DELIVERY_UNKNOWN`），不自动重试。
- `get_subscription_usage(device)`（Agent 工具、插件与自动化脚本 `usage.get_subscription_usage` 共用）复用既有白名单通道 `maker:subscription-accounts` 新增只读 `action: 'usage'`（仅同账号电脑 `isOwnComputerContext`，拒绝共享访客与供应商分享受邀者），在目标电脑直接执行 `readSubscriptionUsage` 返回已脱敏白名单投影（敏感字段永不上网线），旧端报 `INVALID_PARAMS` / `CHANNEL_NOT_ALLOWED` 时映射为 `REMOTE_UNSUPPORTED`。
- `get_task_digest` 跨电脑摘要复用既有的 `local-db:sessions:get`（`runtimeGeneration`）与 `maker:input:get-projection`。后者可选请求 `{ summary: true }`，新版接收端只返回 `queuedCount` 与 `queuePaused`，不在共享连接上传排队正文；旧端忽略选项并返回完整投影，发送端仍能从 `pendingQueue.length` 读取队列数。读取失败时优雅回退为 `null` / 省略。无新增 channel、relay kind 或自建中转改动。
- 无新增 Device Link channel、relay kind、allowlist 变更、服务端变更或数据库 migration；自建中转继续透传既有加密 invoke，无需升级。

### 无图形 Linux 云主机接收端（2026-11-30）

Node Host 把同一份 `SessionControlService` 接入 `maker:session:handoff`，只有十个既有动作全部装配后才声明
`sessionControlVersion: 1`：`get-runtime`、`set-runtime`、`stop-turn`、`control-session`、`list-queue`、
`steer`、`queue-update`、`queue-cancel`、`queue-steer`、`queue-move`。普通任务和实际在 Host 上执行的
Orca Worker 均以目标设备限定 ID 进入发送端，接收端只接受本机任务 ID；不代理转发到第三台电脑。
同账号 Device Link、控制端授权代次、账号和资料占用代次仍逐次核验；共享访客和供应商共享对端没有此权限。
已有 Worker 代理行不能当成本机执行任务，即使任务自身没有远端设备标记。

资料被桌面占用时，Host 继续响应 `get-runtime` 与 `list-queue`，仍核对账号和控制端授权。
八项写操作在占用期间仍拒绝。读取一律不触发恢复，未被占用的冷会话也一样。
没有可用的内存队列时，从持久快照投影，排除清空前、已落库以及不再恢复的 V1 伙伴私信和委派指令，
保留有效的委派完成回执。读取不触发快照修复或消费。
`get-runtime` 使用桌面已有的 `routeSource` 字段。有效模型由本机提供时，在能够证明账号绑定时返回
`accountId`。设备名取本机名称或同账号链路已知名称，分享来源或未知名称为 `null`。
`managedBy` 优先报告现有模型组绑定，其次是供应商组绑定，没有绑定时为 `null`。
云端定时任务的模型组装配随 [#13934](https://github.com/makecindy/cindy/pull/13934) 接入，
此前由这条路径生成的任务暂缺模型组绑定。已有绑定的任务可直接读回这项数据。

Host 的模型回读复用与桌面相同的运行时投影：已有控制覆盖优先于当前有效资料；写入沿用
`expectedGeneration` 比较交换，目标 Host 自身设备号归一为本机。`control-session: compact` 只能调用
当前引擎实际支持的原生压缩能力，冷任务须先恢复该引擎；不支持时明确返回
`UNSUPPORTED_CAPABILITY`，不以队列文字模拟压缩。Host 没有桌面窗口的交互面，运行时设置若需要
窗口确认，沿用现有明确拒绝而不静默采用。Host 本机 Agent 的 `cindy_helper` 也使用同一服务执行
`get_session_runtime` / `set_session_runtime`，不借远程控制端身份提升权限。

旧 Host 不声明 v1，新桌面在探测阶段继续给出 `REMOTE_UNSUPPORTED` 和现有更新提示，不发写请求。
写请求已发而回包不明时，发送端按原任务 ID、队列消息 ID、轮次和运行代次读回对账，不自动重放。
本次不增 wire 字段、通道、中转 payload 或数据库 migration；自建中转仍透传原有加密 invoke。

### 来源电脑的反向验票准入

跨任务发送（`send_to_session`）、实时插话（`steer`）和修改排队消息正文（`queue-update`）需要
来源电脑开启「允许同账号设备控制本机」，以便 Desktop 或 Node Host 被控端通过既有 Device Link
反向复核。两端仍按同账号准入、设备撤权和票据绑定检查；来源关闭入站时，已被明确拒绝的操作不写入。
移动、撤回和转插话的队列操作继续使用各自现有的队列归属和投递检查。

新版被控端在首次验票明确收到反向 `REMOTE_DISABLED` 时，沿用 `UNSUPPORTED_CAPABILITY`，说明
发起电脑关闭了远程控制，并指引用户直接在目标任务操作。旧发送端照常读取该错误正文，旧被控端仍可能
显示笼统的授权过期。撤权、验票结果为否、入队后的复核和结果不明处理均沿用现有约定。没有新增
能力位、通道、报文字段或中转改动。回归见 `apps/host/src/device-link.test.mjs` 的来源入站关闭用例。

## 跨电脑新建任务与运行控制支持模型组（2026-12-02）

同一 `maker:session:handoff` 通道在 `task-action-capability` 中增量声明两个可选能力位（Desktop 与 Node Host 共用同一套创建/控制服务）：

- **`ordinaryCreateModelGroup: 1`**：`action: 'create'` 的 `create` 接受可选 `modelGroup`（与 `agentKind` / `model` / `providerId` / `agentDeviceId` 互斥，长度上限 64）。`modelGroup` 纳入既有创建 `operation` 回执绑定，在目标电脑解析并绑定持续托管，回包追加可选 `modelGroup?: string`。新发送端仅在调用方显式传 `model_group` 时先核对 `ordinaryCreateModelGroup === 1`，旧接收端缺少该能力位时直接返回 `REMOTE_UNSUPPORTED`，不发送请求也不静默回退到默认模型。未传 `model_group` 时请求与旧版逐字相同。
- **`sessionControlModelGroup: 1`**：`action: 'set-runtime'` 的 `patch` 接受可选 `modelGroup`（与 `harness` / `model` / `providerId` / `agentDeviceId` 互斥，可与 `effort` / `fast` / `permissionMode` 组合），由目标电脑解析、切换并绑定持续托管，回包增量带可选 `modelGroup?: string | null`；`action: 'get-runtime'` 的 `routeSource` 增量带可选 `modelGroup?: { id: string; name: string } | null`。新发送端仅在 `patch.modelGroup` 存在且目标缺少 `sessionControlModelGroup === 1` 时返回 `REMOTE_UNSUPPORTED`；旧发送端忽略追加回包字段。
- 无新增 Device Link channel、relay 载荷类型、allowlist 变更、服务端或数据库 migration；自建中转继续透传既有加密 invoke，无需升级。回归见 `sessionHandoffIpc.test.ts`、`sessionHandoffRemote.test.ts`、`sessionControlRemote.test.ts` 及 Node Host `device-link.test.mjs`。
