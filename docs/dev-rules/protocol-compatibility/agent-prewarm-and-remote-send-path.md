# Agent 预热与远程发送路径

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

新增 invoke `maker:session:prewarm(sessionId, createOpts)`，Desktop 本机 Renderer 与 device-link
控制端共用，登记在 `REMOTE_INVOKE_ALLOWLIST` 并归入后台调度档；共享任务访客不在其准入表内。
控制端在已有任务的输入框里开始输入（打字、粘贴、开始语音输入）时调用（同一任务 30 秒最多一次；模型、深度、权限、引擎、目录等设置变了立即再请求一次），`createOpts` 与下一次发送
构造的相同；被控端立即回 `{ accepted }`，在同一把会话发送锁里复用发送路径的懒创建启动 Agent，
执行字段（agentKind、model、resume、provider、权限、Agent 所在电脑）照常按数据库校正。只对来源为
user / desktop / plugin / side-chat、状态 active、非协同 worker、Agent 在本机且非 SSH 工作区的任务生效（不要求已发送过：启动加载目录自带的设置与钩子与随后的发送相同，预热只是把时间提前）；协同 lead 由用户直接操作，与普通任务同性质，因此一并预热（worker 由 Orca 自己的 resume scheduler 负责）；
已有运行时、待切换引擎、已有排队输入时不做任何事。预热出来、尚未发送使用的运行时最多 2 个，
10 分钟未发送即关闭；设置变更关掉了它时，下一次请求会重新启动；任何真实发送会接管它。旧被控端返回 CHANNEL_NOT_ALLOWED，控制端静默忽略，
下一次发送照常冷启动；旧控制端不调用，行为不变。

同一通道带 purpose: 'pi-skill-dispatch' 时表示用户已发送项目 Skill。Desktop 和 Node Host 在任务发送锁内核验实际引擎和目录，等 Pi 可用后才返回 accepted 和 piRuntimePrepared: true。旧 Desktop 可能只返回 accepted；新版控制端不能据此发送未展开的命令，会保留草稿。Node Host 从任务记录恢复配置，不接受控制端覆盖授权，也不因普通打字请求启动进程。未实现该入口的旧 Node Host 仍可能返回 NOT_FOUND；控制端保留草稿并显示错误。此变化不需要更新中转。

显式发送 Skill 时，`pendingPiRoute` 只能应用与任务上已登记的模型和位置相符的意图。对同账号远控登记的路线，
两端沿用发送时的窗口核实与重建，拒绝控制端提供的 `confirmedContextWindow`。窗口核实失败时保留旧路线和原生记录。
`pendingPiRoute.nextInputChars` 可带别名展开前的输入长度，按非负安全整数解析，只用于为待发内容留空间；
它不能提高重放预算或证明模型窗口。字段缺失时沿用默认重放留白。
`pendingRouteApplied: true` 只在意图已应用且 Pi 准备成功后返回。

Desktop 新建页的未发送任务：本机普通项目 / 对话草稿开始输入时，任务先建出来（`local-db:sessions:create`
带 `provisional: true`，只接受本机普通任务），出现在本机任务列表、标题随输入变化，并按上面的规则预热；
清空输入经本机专用的 `maker:session:discard-provisional` 真正删除（仍未发送且无消息才删），第一次发送前经
`maker:session:commit-provisional` 转为普通任务（发送路径也会兜底转正）。这两个 channel 不进
`REMOTE_INVOKE_ALLOWLIST`。未发送期间不推给控制端：device-link 读任务列表时过滤掉、`sessions:created` /
`sessions:patched` 不经 tap 转发，IM 项目列表与 hook 最近任务也不列出；项目 git 初始化、插件「已创建」事件与
控制端创建通知延后到转正时补做。登记表在内存里，并写一份到 userData 下的 `provisional-sessions.json`，
没删掉的残留在下次启动、账号库就绪时清理；不加数据库列，旧版本只会把残留看成普通的未发送任务。

`maker:input:enqueue` 与 `maker:input:get-projection` 的 wire 不变。Mobile 已从同一被控端的
projection 见过 `inputDeliveryVersion: 1`、并从 projection / enqueue 回包得知该任务的
`clearBoundaryMs` 时，首次发送跳过发送前的 projection，直接带该边界 enqueue；被控端仍按原规则
校验，若以 `REMOTE_OPTIMISTIC_INPUT_CLEARED` 拒绝，Mobile 撤回本地准备并按原流程查询一次
projection 后重发（被控端拒绝时尚未收下，不产生重复）。旧被控端不回 `inputDeliveryVersion`，
Mobile 始终走原流程。Mobile 学到的这些结论绑定 device-link 连接代次，重连后清空并重新确认。
没有新的 push、数据库迁移或 Mobile 原生指纹变化。

Node Host 接通已有的 `local-db:messages:around-client-id(sessionId, clientId, opts?)`。同账号控制端可在
当前任务的可见历史中按消息 clientId 确认投递，返回桌面既有的消息数组。沿用撤权、会话可见性、
清空和撤回边界，以及 `radius` 和 `contentCharLimit` 上限。账号间的分享访客不能调用此 Host 入口。
旧 Host 仍返回 `CHANNEL_NOT_ALLOWED`。收到这个明确回执时，新版手机用同设备、同任务的
`local-db:messages:view` 取最新一页，凭已落库的用户行及原 clientId 结束确认。早期 Host 在宣布
`history-view-v1` 之前已提供此页读，兼容查询仅在续发确认时使用。找不到时保留原消息和队列顺序，
由「重新确认」再查原 ID。每次最多追加一页，确认只读，只有肯定证据才释放后续发送。新版 Host 的
精确读在现有任务缺少该消息时返回结构化 `NOT_FOUND`，保留 IPC 错误正文。手机只在同一连接上
再查到该 ID 未在队列投影中时，才允许用户点原有「重试」。重试前重核两项，以原 ID 尝试入队一次；结果
不明时仍可重新确认。旧端的缺通道回执和单页未命中均不能授权重发。旧手机升级 Host 后仍可用原流程确认。
桌面被控端也只向声明 `exact-message-not-found-v1` 的新控制端，在该精确读通道返回结构化 `NOT_FOUND`。
未声明的旧桌面和手机控制端仍收到 `IPC_ERROR`，普通历史读取调用方按原样处理；新桌面控制端用于重试的
核对要求收到结构化的未命中。该能力在 link 和订阅中都声明，Host 与桌面被控端同样守门。
Node Host 的同账号普通入队复用任务恢复
规则。在任务锁内恢复归档任务前重新核对归属、接纳状态和发送请求已有的 `expectedClearBoundaryMs`
（旧控制端可省略），已在队列或历史中的原 ID 不触发恢复。释放任务锁后才唤醒队列。共享、托管、已删除
任务的原有边界继续生效，handoff 仍要求活动任务。

手机和桌面控制端都单独呈现明确拒收和未知回执，按待发顺序派发。手动重试前按同一设备、同一任务核验原
ID。新版桌面的 `inputDeliveryVersion: 1` 可据新鲜投影沿用原有的安全重试路径，按队列内已知 ID 和已落库
ID 去重，兼容旧桌面的精确读回包和读取超时。其余可能已送达的记录需精确历史未命中和投影均无原 ID。
结果未知时的删除只移除控制端本机记录，不调用远端取消、删除或重发；迟到的落库回执仍会进入历史。
没有新通道或原生依赖；新增可选控制端能力声明，授权和中转沿用原有规则。

桌面被控端在队列快照中用可选的 `withdrawnQueueClientIds` 携带本会话最近 32 个显式撤回的待发消息 ID。
同一 ID 再次入队时移出该列表。桌面控制端收到后清掉对应的待发气泡、临时消息及回执等待；
已经入库的消息继续按历史显示。旧端缺省该字段时沿用原有的队列与入库回执处理。
可选的 `queueSnapshot` 带宿主实例标识和递增序号，控制端忽略同一实例的旧快照，遇到不同实例时向该设备重新取数。
队列恢复成功后快照才携带当前派发的消息 ID（空值表示没有）。控制端错过撤回推送时，须先确认消息已离开队列、插话和派发，
随后按 ID 查历史也明确返回不存在，才结束回执等待并移除临时气泡。旧被控端继续使用原有回执流程。

`withdrawnQueueClientIds` 和 `queueSnapshot` 位于现有队列查询回包与队列推送的业务载荷中。
官方与自建中转均按现有帧转发签名载荷，字段由两端桌面客户端解释。旧控制端忽略新增字段，
新控制端连接旧被控端时沿用原有回执流程，因此已部署的自建中转可继续使用现有帧格式、能力协商和内核。
本次验证通过共享客户端测试（1,382 项）、自建中转测试（62 项）及真实进程回环互通测试（2 项）。
回环场景覆盖客户端加入、签名通信和自动重连；撤回气泡本身由桌面队列回归用例验证。

## 手机普通对话先建记录、首条输入再启动 Agent

Mobile 在普通、本机执行、非协同的 dialogue 创建请求中增量携带
`deferRuntimeStart: true`（覆盖新建管线与持久发件箱断链代建路径）。Desktop 在既有创建锁、
创建取消和账号边界内，复用 `createUserSession` 的模型准入与持久化，只保存新任务，
不等待原生 Agent 启动。首次入队仍由既有持久输入协调器接收，随后发送事务按数据库配置懒启动
Agent；凭证、工作区、权限及运行期路由校验继续由该事务执行，启动失败沿用发送错误与恢复路径。
任务记录创建成功不代表消息已发送，手机仍须等入队回执。

手机收到持久接收回执后，保留已交接的 `host-owned` 投递事实，消息气泡不再显示发送圈。
若消息尚未回流、也未收到真实执行信号（`maker:status`、活跃快照的 `isTurnRunning: true` 或流式回复），活动行显示「准备中」；
活动推送的 `phase: running` 包含入队预览和冷启动，不能单独作为结束准备的依据。手机在本地运行状态中
单独记录执行证据，重连沿用现有活跃快照恢复；晚于新运行事件到达的旧快照不得覆盖新的开始或结束。
正式历史替换待发气泡也会结束此提示，因此不要求旧电脑新增一种启动事件。
排队、插话在途、失败、待核对、断线、重连、自愈和等待用户处理保留各自状态，不由准备提示覆盖；
上一轮残留的未读终态活动不会阻挡新一轮已接收消息显示「准备中」。
此显示改动仅消费现有 `inputDeliveryVersion: 1` 回执、队列/历史及运行事件，
不新增 wire 字段、请求或轮询。缺少持久接收能力的旧电脑继续走 `confirming` 与历史确认，
手机不会凭创建成功或超时推断「已接收」；旧手机连接新电脑继续使用原显示。

成功结果附带可选 `session`（与 `local-db:sessions:get` 相同的任务投影），手机核对
`id` 与非空 `workingDir === workDir` 后直接采用，省掉创建后的 `local-db:sessions:get`
往返，并在连接代次未变化时直接交进既有新建交接缓存（`seedOutboxSessionHandoff` /
`takeOutboxSessionHandoff` / `peekOutboxSessionClearBoundary`）供发件箱首条投递复用。
旧电脑及 Node Host 忽略新提示、照常启动 Agent；结果没有 `session` 或字段不匹配时手机保留
`local-db:sessions:get` 查询；旧手机不发提示，Desktop 保持原创建语义。已有同 `id` 的任务、
项目、协同、SSH、另一电脑执行、插件引擎和原生恢复继续走原创建路径。不更改
`local-db:sessions:create` 的本机准入边界。

沿用既有 `maker:create-session` invoke、结果与 relay 帧，不新增 channel、权限、重试、
缓存或中转字段；官方与自建中转只透明转发业务载荷，已部署自建中转无需修改或升级；
新旧客户端可任意顺序更新。无数据库 migration、system prompt 或 Mobile 原生指纹变化。
回归入口：`sessionCreateHandler.test.ts`、`sessionsUpdate.test.ts`、`newSession.test.ts`、
`newSessionCreation.test.ts`、`pendingSendItems.test.ts`、`PendingSendBubble.touch.test.tsx`。
