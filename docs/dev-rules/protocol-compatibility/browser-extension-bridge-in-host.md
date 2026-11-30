# 浏览器扩展桥接迁入宿主

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

随包浏览器扩展的本机桥接从插件自带的 Node 接线进程迁入宿主（`main/browser-extension/bridge.ts`）。
线协议 `cindy-browser-extension/3`（协议号 3、签名线合同 0.4.13、回环端口 18810–18819、
`/health` `/poll` `/ack` `/authorize` `/result` `/learning/*` `/native/bind`）逐字不变：已装的
扩展 0.3.x / 0.4.x 不用更新即可连到宿主；`/health` 的 `plugin` 字段改为声明插件的 id（Cindy
Chrome 仍是 `my-browser`）。Native Messaging 的注册文件布局（`<App Support>/Cindy/browser-native/`
与各浏览器 profile 的 `NativeMessagingHosts/<name>.json`）与插件时期相同，已配对用户升级后无需
重新配对。

宿主只在已装、启用且 v3 清单声明 `browserExtension` 的插件存在时启动桥接；旧版插件不声明，宿主
不占端口，插件自带接线进程照旧工作，用户升级宿主不会断连。插件新版声明后由宿主接线，插件停止
自带监听，交错更新期间两边都写同一份 Native Messaging 清单。管子新增上行 `browser-extension-request`
与下行事件 `browser-extension-relay`；旧宿主对未知上行类型返回错误，插件须按运行时能力探测降级到
自带接线进程，不得把拒绝当作已连接。Browser Use 的 `BackendKind` 新增 `user-browser`：旧设置文件
的 `kind` 原样读取，未知值仍回落 `external`；回退旧版本时该值被当作默认处理，不丢其它偏好。

站点名单已取消（2026-10-30）：线上的 `policy` 字段保留，宿主在 `/ack`、`/authorize` 与 `setPolicy`
应答里恒给「全部允许」，旧扩展照常解析；旧插件推送的 `setPolicy` 应答成功但不生效；宿主缓存文件
只保存配对，旧版本存下的名单读到即忽略。事件 `browser-extension-policy-request` 沿用原名，现在只
在没有配对缓存时用来索要配对。

插件请求 `status` 时，若 `nativeBinding` 为 `unavailable` 且宿主已取得登记失败码，
响应附带可选的 `nativeBindingReason`。例如，`NATIVE_HOST_IN_USE` 表示同名登记已被占用，
`INSTALL_FAILED` 表示一般安装失败。登记恢复后省略该字段。旧宿主也可能省略它，
插件应保留原有的通用提示。

Native Messaging 临时注册失败由宿主按 5 秒、15 秒、30 秒、1 分钟、2 分钟、5 分钟退避，
之后保持每 5 分钟重试，不依赖打开插件面板或点击刷新。注册冲突、路径安全校验失败及
确认插件自带程序缺失时停止自动重试；通用 `ENOENT`、`EPERM` 等错误不直接判为永久失败。
停用后重新启用、更新安装或明确选择激活时重新尝试；自动恢复不会替用户接管其他注册。
自动重试与既有状态请求的恢复共用同一个在途安装和退避，状态查询不能提前重试，成功后停止计时。
重试前复核账号、插件安装版本、批准和启用状态，停用／卸载／更新／退出时取消旧实例的重试，
在途安装结束后才撤销注册。自动恢复不请求接管其他插件的注册，不改变配对、授权或线协议。
实现与回归见 `browserExtensionSlot.ts` 及其同名单测。

侧边栏模型选择器（2026-11-17，未发布）：`/learning/start` 的转交白名单新增 `models`（只读模型目录与
收藏、最近使用）和 `model-favorite`（收藏的增删改，形状同 `ModelFavoriteMutation`）；
`conversation` 在 `scenario: 'webpage-chat'` 时可带 `route`（只限本机，不含 `agentDeviceId`），
宿主按插件 learning-core 的同一判据校验后原样转交，插件与执行前的路由核验仍各自再查一次。
旧宿主对这两类请求返回 400 `INVALID_OPERATION`，并丢弃 `route` 字段：扩展侧须把前者显示为
「需要更新 Cindy」，不得当作空名单；旧宿主上网页问答回到插件默认模型，扩展线协议版本不变。
实现见 `main/browser-extension/relay-protocol.ts`，回归见 `bridge.test.ts`。

侧边栏流式回答（2026-11-17，未发布）：插件经管子 `relayProgress` 上报的进度在阶段属于白名单时
可另带 `text`（到目前为止的部分回答，≤32768 个 UTF-16 字符；超长整段丢弃、不截断，阶段照常
更新）；每次上报整体替换，`/learning/result` 未完成时返回 `progress: {stage, …, text?}`。
未知阶段仍整条忽略，结果大小上限不变。旧扩展忽略多出的字段，旧插件不发送，旧宿主丢弃该字段，
扩展只显示阶段；线协议版本不变。插件侧来源为 `tasks.getRun().preview`（见
[插件任务流式预览](plugin-task-run-preview.md)）。实现见 `bridge.ts` `relayProgress`，回归见
`bridge.test.ts`。

WebSocket 保活与即时唤醒（2026-11-28）：`/health` 的 `capabilities` 新增 `'ws-v1'`，线协议版本保持
`0.4.13` 不变。宿主在原回环端口新增 `POST /ws/ticket`（沿用现有自定义头与会话鉴权，发放一次性
15 秒有效期、绑定 `clientId`/`origin`/`session` 的短票据）、`GET /poll?nowait=1`（无任务立即返回
`{job: null}`）以及 `GET /ws` WebSocket 升级入口（仅接受 `127.0.0.1` Host 且持有有效票据的扩展
Origin；首帧校验 `{type: 'auth', clientId, session, ticket}` 后进入长连）。宿主每 15 秒发送
`{type: 'ping', ts}` 保活（扩展回 `{type: 'pong', ts}` 以刷新 `seen` 并重置 Chrome MV3 30 秒空闲
回收计时），有任务入队时主动推送 `{type: 'job_available'}` 触发扩展立即通过 `/poll?nowait=1` 取任务；
无在途任务且无 HTTP `/poll` 等待者时，WS 异常断开会立即失效该客户端租约，避免 macOS 零窗口 Profile
卸载后继续误判在线 35 秒。旧扩展无视 `ws-v1` 照常走 HTTP `/poll` 与 `/health`；新扩展在旧宿主
（`capabilities` 不含 `ws-v1`）或 WS 握手/断连失败时自动回落到既有 HTTP 长轮询，不要求同步升级。
实现见 `main/browser-extension/bridge.ts`，回归见 `bridge.test.ts`。

任务标签收尾（#11275）在 v3 内增量协商，宿主设置默认关闭。只有带浏览器启动代次的扩展在 `/health` 声明
`X-My-Browser-Task-Tabs: 1`，宿主才为任务的新建 `open` 发送一次性归属标识 `taskOwner`
（32 位小写十六进制）。扩展登记成功后返回 `taskTabOwned: true`。标识不进入 Agent 工具结果，
不授权操作既有页。显式交接时 `focus` 带同一标识，扩展保留交接状态直到标签关闭或浏览器会话结束。closeTaskTab 关闭失败时，扩展在用户接管、移窗或宿主不再授权（TAB_CHANGED）以及 Chrome 未确认关闭（TAB_CLOSE_FAILED）后释放任务归属并返回 released: true；交接页返回 handoff: true 并保留保护。宿主只在确认关闭、收到 released 或 handoff 时移除本地归属；断连、超时和未知结果保留记录，下个终态边界重试。

仅宿主任务终态，或一轮正常结束且没有待处理输入、没有排队中的后续消息、没有运行中的 Goal 时，可派发 `closeTaskTab`。载荷为同一连接的 `browser`、`tabId` 和 `taskOwner`，不带 URL。
宿主在 `/poll`、`/ack`、`/authorize` 复核能力和在途归属。扩展在最后一次 `tabs.get` 后马上核对
标识、受管窗口、移窗及交接状态，然后才请求关闭。扩展从闲置清理排除所有已登记任务页，
即使原宿主临时离线或扩展 service worker 重启。浏览器重启或扩展更新导致归属记录丢失时保留页面。
普通标签沿用原闲置规则，Chrome 扩展 API 没有与窗口校验合为单个原生操作的条件删除接口。

新宿主配旧扩展照常发送普通作业，缺少归属证据时不发条件关闭，也不退回无条件 `close`。
新扩展配旧宿主或插件自带桥接时，普通 `open` 没有归属标识，照常使用原闲置回收。
配对、端口、清单权限、签名线版本和跨设备通道沿用现有合同。

联合回归使用真实宿主 HTTP 和扩展后台处理函数，Chrome API 和时间由夹具注入。将
`CINDY_OFFICIAL_PLUGINS_CHECKOUT` 设为官方插件源码目录后，从客户端仓执行
`pnpm --dir apps/desktop exec vitest run src/main/browser-extension/__tests__/bridge.test.ts`。
