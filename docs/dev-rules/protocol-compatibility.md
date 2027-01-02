# 跨端协议兼容

> **读取时机**：修改 `packages/{device-link*,*-protocol}/**` 或跨端 wire payload / allowlist 之前
> **适用路径**：`packages/{device-link*,*-protocol}/**`、`apps/{desktop/src/main,mobile/src}/device-link/**`

- 客户端与服务端独立发布、不共享代码仓。新增字段必须 append-only 且带旧端降级；不兼容变更须声明升级窗口并同步两端校验器与 fixture。
- Ghost manifest（`packages/plugin-protocol/src/manifest.ts` 与 `apps/desktop/src/shared/ghost.ts`）必须保留未知扩展字段/能力动作不拒绝，仅校验已知结构与安全路径；客户端不含内置插件种子。
- **自建中转同步维护（硬性要求）**：任何影响 `packages/device-link-relay` 的改动须在同一次改动完成适配并运行 `pnpm --filter @cindy/device-link-relay run interop`。
- **绑定飞书对话的自动化**：官方通道发送前复核用户授权、计划定义和当前对话。文字沿用 `im.send_message`；双方都声明 `feishu-cards-v1` 和 `feishu-bound-card-v1` 时才用 `feishu.create_bound_card` 新建卡片。外层请求标识关联本次调用，内层 `bound:<UUID>` 随同一张卡及其提交保存，结果未知时按原标识重放。旧服务端仍可接收文字。运行记录分别显示文字和卡片结果，静默结束记为“静默，未发送”。个人飞书仍由原转发器发送文字、失败原因和附件，定时卡片沿用同一目标，无需另行确认。

## 请求附带设备签名

- `payload` 追加可选字段 `deviceSignature: { v: 1, at, o, n?, s }`，用于同账号设备之间的请求、建链与断开消息、直连信号，以及除订阅内容外的全部推送。推送是否附带只看频道名：`packages/device-link/src/deviceSignedPushes.ts` 的 `SUBSCRIPTION_CONTENT_PUSH_CHANNELS` 明确列出不附带的频道，其余（包括未登记的新频道）一律附带，新增频道须在该文件归类。旧端忽略该字段，中转无需升级。跨账号分享等独立授权的连接、Agent-Net 加密连接和 remote-daemon 的 `self-hosted-relay` 模式不附带。自建中转的成员取得设备证书之前也不附带。
- 传输层的送达确认（`__cindy/device-link/transport-ack` 推送）与占位帧，以及中转认证握手（`device-link:relay-auth`）都不附带签名。
- 签名原文为 `JSON.stringify(['cindy-device-link/device-signature/1', from, to, kind, channel, id, at, o, digest])`，`s` 为设备签名密钥的 Ed25519 签名（base64url）。`channel` 缺省为空串，`digest` 为去掉 `deviceSignature` 后 `JSON.stringify(payload)` 的 SHA-256（base64url）。签名覆盖整个 `payload`，接收方不认识的字段也要计入；以后增加字段不改变签名格式。
- 签名原文的 `id` 按消息类型取：`push` 和 `link-close` 一律取 `n`，`invoke`、`link-open` 和 `link-accept` 一律取外层 `id` 且不带 `n`。附带签名的只有这五种。`push` 和 `link-close` 发出时也有外层 `id`，它在签名之后才生成，不在签名范围内，核对时须忽略。
- 计算 `digest` 时保持收到的键顺序，数字和字符串按 ECMAScript 2019 的 `JSON.stringify` 书写，不成对的代理字符写成小写的 `\uxxxx`。Node 与手机端的 Hermes 均已核对。其他语言的实现须得到逐字节相同的文本，不能用会改变键顺序或数字写法的解析器重新序列化，也可以从收到的原文中去掉 `deviceSignature` 后直接计算。用途标记、字段顺序与编码发布后不可更改，需要变更时使用新版本号。
- 签名密钥按账号、服务地址或自建中转分别生成和保存，不在不同账号、官方服务与自建中转之间共用，所以签名原文不含这些信息。以后若要共用密钥，须先使用新版本号把它们写进原文。
- `at` 使用服务器时间校正后的毫秒时间，与对端消息无关。`o` 为整数顺序值，平时等于 `at`，只按下文的 `after` 调整，不表示时间。同一请求标识只签一次，重发沿用原内容。设备没有可用密钥或签名失败时照常发送，不带该字段。
- 设备关闭、退出登录、切换账号或恢复账号状态的过程中，发出的消息可能不带签名，接收方不能假定一定带；这期间也可能不回复签名询问。
- 收到 `device-link:device-signature:request` 推送 `{ n }` 的设备以 `device-link:device-signature:response` 回复同一个 `n` 并附带签名，每个连接每 10 秒对同一对端最多回复 10 次，对全部对端合计最多 50 次，超出时不回复。旧端忽略该推送。询问可带可选的 `after`（0 到 2^52 的整数）：回答方此后给该对端签名的 `o` 须大于它，`at` 已大于它时仍取 `at`，否则从它开始逐条加一。以最近一次询问为准，数值变小时随之降回，进程重启后清零，超出范围时忽略。`after` 不改变 `at`。
- `link-close` 可带可选的 `openId`，只表示对方这次没有接受标识为 `openId` 的 `link-open`：发起方按超时结束这次等待，不改变已有链路，也不通知上层断开。只发给附带设备签名的发起方，旧端不会收到。

## 伙伴通知头像

`NotifySender.avatarKey` 是可选的缓存标识。对受管头像，桌面端取 `SHA-256(JSON.stringify([accountKey, deviceId, mediaUrl]))` 的前 32 个小写十六进制字符。输入按 UTF-8 编码，`accountKey` 为 `JSON.stringify([realm, membershipId])`，设备为伙伴所属电脑，图片地址包含内容哈希。发送者 ID 不随头像更新而变化。通知不携带本地路径或受管图片地址。

桌面端仅在直接通过 Agent-Net 加密发送时附带缓存标识。Device Link 主连接、混合连接的中转补发和可能改走中转的后台程序转发均沿用原有 `sender.avatar`，不发送缓存标识。

Agent-Net 的签名与明文合计上限为 1889 字节。普通通知按实际路由、头像、JSON 转义和 UTF-8 字节数截取能随图发送的正文。缓存标识挤占前 80 个字符时优先去掉标识。权限和提问通知沿用手机可核验的预览长度。图片仍超限时可单独保留缓存标识，再超限时保留发送者 ID。不得为图片截断路由或改写操作选项。

iOS 主应用保留应用内头像缓存，不向通知扩展共享头像。通知扩展通过钥匙串访问组读取 Agent-Net 通知密钥，无需 App Groups 权限。扩展忽略 `avatarKey`，按 `sender.avatar` 展示随包头像。只有缓存标识或头像不可用时，使用姓名首字。伙伴会话通知优先使用系统的 `threadIdentifier`，缺失时可用通知自带的 `collapseId` 作为通讯会话标识。缺少发送者时保留普通通知。关闭通知预览时不得用发送者 ID 推断头像。

## 伙伴会话活动通知

`maker:remote-resources:changed` 可附带 `activity`。桌面端仅在单个伙伴主会话新增消息时发送 `{ kind: 'message', sessionId }`，仅在单个伙伴话题新增消息时发送 `{ kind: 'topic-message' }`，仅更新已读位置时发送 `{ kind: 'read-position' }`。与其他变更合并时省略该字段。旧手机忽略新字段，旧电脑与仅发集合通知的 Host 沿用通用失效流程。中转无需升级。

手机仅对单个匹配的 `teammates/bot` 主会话或话题保留已经核验的停止能力，话题页同时保留输入框；`message` 还须匹配当前会话 ID。活动通知不能证明绑定有效，发送与已读仍等刷新完成。其他变更立即使原核验失效，即使同一批次已排定刷新也要处理。

## 远程桌面文件传输

仅在被控端声明 `desktopFiles: true` 且获得完整桌面控制权后使用[文件清单、分块与取消协议](protocol-compatibility/remote-desktop-files.md)。旧端继续原有图文剪贴板流程。

## 远程桌面多显示器独立窗口（多屏控多屏）

- `RemoteDesktopCapabilities` 追加可选能力位 `multiDisplay?: true`（仅当被控端启用远程桌面、支持多路采集与按屏输入隔离且物理显示器数 > 1 时声明；Desktop Host 仅在 macOS/Windows 声明；handoff 与 liveScreen 能力裁剪白名单不包含该字段）。`op: "start"` 追加可选字段 `multiDisplay?: true`（禁止与 `handoff` 或 `screen` 同时传入）。
- 仅当被控端声明 `capabilities.multiDisplay === true` 时，新版控制端才展示多屏标签页与独立窗口分离/合并入口，并在 `start` 请求中携带 `multiDisplay: true`，为同一被控主机的不同显示器并行持有独立租约与 WebRTC 会话；跨控制端互斥与抢占语义保持不变。
- 滚动兼容：新版控制端连接未声明 `multiDisplay` 的旧被控端时不发送 `multiDisplay` 且隐藏多窗口入口，保持原有单窗口切换显示器流程；旧控制端连接新版被控端时忽略 `capabilities.multiDisplay` 且 `start` 不带 `multiDisplay`，被控端照旧走单租约逻辑。仅当被控端同时声明 `capabilities.channelRequests === true` 与 `capabilities.multiDisplay === true` 时，`switchDisplay` 才走既有 WebRTC 控制数据通道；不支持无感视频切换的被控端返回 `DESKTOP_CHANNEL_UNSUPPORTED`（旧端返回 `INVALID_REQUEST`），控制端均自动回退信令转发，旧端不受影响。无新增中转帧、独立 IPC 通道或数据库迁移。

## 跨区供应商分享目录的只读核验

- 官方签发区域的 `POST /api/device-link/provider-shares/x/session` 可追加 `directoryReadSupported: true`。仅当明确声明支持时，客户端向同一签发区域发送 `POST /x/directory`，请求体为 `{}`，认证为现有的 `ProviderShareGuest` 凭证，响应为 `{ shares: ReceivedShare[] }`。
- 目录读取只核验名单与主机状态，不签发、延长或轮换凭证，不登记设备、不触发 relay 重连。客户端在从请求开始计算的 30 分钟展示期限到期前 5 分钟按区域单飞核验；换证期限仍独立保持 ≤12 小时或凭证到期前一小时，不因目录读取而顺延。
- 网络失败不延长目录展示期限；429 与 Retry-After 沿用现有退避，权威空名单、暂停与撤权仍及时移除或停用。换账号或退出后的迟到响应不得恢复旧名单。
- 先部署兼容服务端再发布客户端；新客户端连接未声明支持的旧服务端不探测新接口，保留原换证周期与有界展示，旧客户端忽略能力位。仅官方跨区 HTTP 接口增加能力，不改变同区域、Agent-Net、自建 relay 或跨端帧格式。
- 回归入口为 Desktop `providerShareCrossRegion.test.ts` 与 Server `providerShareCrossRegionRoutes.test.ts`，覆盖超过展示期限后的新名单、旧连接与凭证保持、失败不续期、身份隔离及撤权。

## 本机 Agent API 临时会话

本机应用通过 [v1 客户端](../../scripts/examples/local-agent-client.mjs) 向同一实例的 `/rpc` 请求 `capabilities`。仅当返回结果满足 `features.ephemeralSessions === true` 时，才向 `session/open` 传入 `ephemeral: true`。旧实例可能忽略新字段并创建永久恢复记录。依赖临时会话的客户端遇到缺失或不支持的能力位时应停止打开会话，实例变化后重新探测。

已授权客户端可以这样打开一次审查会话。这里的 `model.id` 取自本次连接的 `models` 结果，`cwd` 为现有目录的绝对路径。

```js
const capabilities = await client.request('capabilities');
if (capabilities.features?.ephemeralSessions !== true) throw new Error('需要支持临时会话的 Cindy');
const { sessionId } = await client.request('session/open', {
  sessionId: crypto.randomUUID(), cwd, model: model.id,
  ephemeral: true, toolPolicy: 'client-only', tools: [],
});
try {
  await client.request('send', { sessionId, parts: [{ type: 'text', text: prompt }] });
  let cursor = 0;
  for (;;) {
    const batch = await client.request('events', { sessionId, cursor });
    cursor = batch.cursor;
    for (const { event } of batch.events) {
      if (event.type === 'text') process.stdout.write(event.data);
    }
    const end = batch.events.find(({ event }) => event.type === 'turn_end');
    if (end) {
      if (end.event.data.status !== 'completed') throw new Error(end.event.data.status);
      break;
    }
  }
} finally {
  await client.request('session/close', { sessionId });
}
```

- `ephemeral` 可省略，显式传入时必须为布尔值。`true` 与任何 `resume` 字段互斥，含空串或 `null`。参数冲突或类型不符返回 `INVALID_REQUEST`。省略或传 `false` 保留原来的恢复协议，关闭后仍可用返回的 `id` 恢复。
- 临时打开返回 `{ sessionId, resumed: false }`。连接启用了创建可见任务时仍额外返回 `cindySessionId`，任务和消息按原偏好保存。两个会话编号都不能用作恢复凭据。临时请求不查找、分配、返回或写入本机 API 恢复绑定，已有 4096 条记录也能打开，不淘汰旧记录。打开、发送和回合结束都不因此改写授权文件。
- 连接授权、账号边界、请求去重、工具策略与 16 个活动会话的总上限不变。客户端仍须在结束或异常时关闭会话。收到 `turn_end` 后也可以继续发送。HTTP 断开不会立即关闭会话，超过 3 分钟没有会话请求时服务端会回收。撤销授权、退出服务时也会关闭运行时。收到 `RUNTIME_CLOSE_UNCONFIRMED` 表示清理尚未确认。
- 在本机执行且未创建可见任务的临时会话使用独立临时目录，关闭时清理输入文件和使用该目录的 Codex 原生历史。同一活动会话在更新指令或重建引擎时仍可内部接续。此能力不保证崩溃后清除文件，也不控制可见任务、其他引擎、远程执行端或供应商的历史和日志。
- `client-only` 保持所选模型，只注册调用方提供的应用工具。引擎仍可能提供 MCP 资源查询、提问等协议工具。不要把它视为系统级沙箱。共享执行端须支持 `localApplication`，旧端会返回 `REMOTE_AGENT_PEER_TOO_OLD`。缺少隔离工具目录的 Codex 执行端会拒绝启动。调用方应报告失败，不能自动改用 `native` 或换模型。

## 本机应用使用远程 ACP 插件引擎

- 远程 ACP 的 Skill 列表和斜杠展开共用启动授权。控制端从伙伴配置推导 `options.acpSkillsAllowed: true`，新宿主仅接受布尔值 `true`。旧控制端缺少此字段时，宿主关闭这两项能力。隔离伙伴首次启动和重连时，若宿主声明 `pluginEngineHostedSkills`，还须声明 `pluginEngineSkillPolicy` 才能开任务。

- `maker:remote-agent:v1` 沿用原有版本和 `open` 请求结构。同账号控制端要同时确认 `caps.pluginEngineLocalApplication === true`，以及 `maker:list-plugin-engines` 或 `maker:model-catalog:read` 返回的对应 `providerId` 项有 `hostToolsOnly === true`。旧宿主或旧插件缺少字段时，该引擎不出现在本机应用候选项里。普通远程任务继续使用原有发现条件。
- 以 `agentKind: 'acp'` 打开，传入精确的 `options.providerId`、`virtualWorkspace: true`、`options.localApplication: { mcpName, hostToolsOnly: true, storageKey }`，以及 `mcpServers: [mcpName]`。控制端在反向 `/mcp/<mcpName>` 提供工具。按原协议生成 `storageKey`（64 位小写十六进制字符串）。宿主按控制端、应用及引擎派生历史目录。跨账号分享、组分配与中转不支持此模式。
- 宿主对不支持的运行方式返回 `REMOTE_AGENT_UNSUPPORTED`，对额外或不匹配的 MCP 名称返回 `REMOTE_AGENT_INVALID`，对未开放的来源或模型返回 `REMOTE_AGENT_PROVIDER_NOT_ALLOWED`。启动确认与运行中工具越界的错误分别为 `ACP_HOST_TOOLS_ONLY_UNCONFIRMED` 和 `ACP_HOST_TOOLS_ONLY_VIOLATION`。

## 同账号电脑组分配的 ACP 插件引擎任务

- `maker:remote-agent:v1` 的 `caps` 追加可选能力位 `pluginEngineGroupAssigned: true`，只在同账号控制端且执行端已接入插件引擎时声明。它表示执行端接受既有 `open` 载荷中 `agentKind: 'acp'` 与 `groupAssigned: true` 的组合，并不表示任何特定引擎或模型已开放。
- 执行端仅允许同账号直连、无 `relay`、无 `options.localApplication` 的这类任务；原有 `virtualWorkspace: true`、精确 `options.providerId`、引擎与模型远程调用授权仍需通过。跨账号分享、组中转和本机应用使用远程插件引擎仍不接受组分配。
- 旧执行端不声明该能力且拒绝上述组合，支持插件引擎组分配的发起端只将任务分给声明该位的执行端，启动和重新连接时再次确认能力；旧发起端不发送该组合，连接新执行端行为不变。Desktop 与 Node Host 复用同一 `createRemoteAgentHost`，后者接入 `pluginEngines` 时也声明此能力。本节不新增通道。
- 执行端在启动原生会话之前确认所有可用订阅账号均不支持请求模型时，启动失败回包可带错误码 `PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE`。新发起端只对未启动且收到该明确拒绝的组任务尝试其他成员；旧端仍使用原错误消息，不根据未知错误码重发。
- 只有 Desktop 发起本机插件引擎组任务。已有原生会话不自动跨电脑迁移。组的任务切换建议可返回 `kind: 'plugin-switch'`、`memberKey` 和 `label`；不认识此建议的旧界面忽略它。用户确认后执行既有任务交接，使用同账号的目标引擎；不转移插件原生会话 ID。

## Node Host 为同账号电脑运行内置引擎

- Node Host 沿用 `maker:remote-agent:v1` 的 `caps`、`open` 与 `fork` 结构，不新增通道或能力位。`caps.agents` 按 Host 已登记的引擎如实声明 `claude-code`、`codex`、`pi` 是否可用，并声明 `nativeFork: true`；旧 Host 对三者一律返回 `available: false`。
- 只接受同账号控制端。来源须开启远程调用并通过远程模型范围，否则返回 `REMOTE_AGENT_PROVIDER_NOT_ALLOWED`；分享来宾和供应商组任务返回 `REMOTE_AGENT_UNSUPPORTED`。Host 仍不声明 `guestRelay`、`directGuestExecution`、`runtimeSelectionReceipt` 和 `nativeHistoryTransfer`。
- 同账号控制端不变，照旧直接发起 `open`：旧 Host 仍以 `REMOTE_AGENT_UNSUPPORTED` 拒绝，新 Host 正常启动。

## 云机保留数据重装后的模型来源

- 同账号电脑上的普通本地任务保留原模型、供应商和引擎。若旧设备已不可达，桌面端可用机主的 `GET /personal/cloud-computer/requests` 回执判断模型所在云机是否已更换设备。可选的 `modelSourceHashes` 最多包含同一备份链上 16 个旧设备的 SHA-256 摘要（UTF-8 的 `cindy/cloud-model-route/v1`、一个零字节、设备 ID，结果用小写十六进制）。旧服务端缺少此字段时仍使用原路径。
- 新增仅本机可信界面可用的只读通道 `device-link:cloud-computer-restored-model`。传入原设备 ID，主进程在本地匹配唯一已绑定的新设备，返回 `{ deviceId: string | null }`。不改变列表通道。旧客户端无需调用，旧 Host 不支持时沿用原路径。发送前的模型检查和实际启动分别复核。原设备 ID 不随查询上传，摘要不传给界面。设备名、地区、在线状态均不能单独证明继承关系。
- 新设备要在线、有当前控制权限并实时提供原模型。先将设备变更、旧原生会话编号清空和上下文交接记录写入同一事务，随后用任务自己的可用历史在新设备上建立新会话。沿用现有上下文预算，不重发已经提交的指令。换号不迁移授权，跨账号分享、模型组、固定原生历史、远程运行中的任务不走此路径。

## 远程任务的替身目录名

- `maker:remote-agent:v1` 的 `open` 载荷追加可选 `acceptsWorkspaceNames: true`，由项目所在电脑声明。执行端只对带此声明的全新原生会话使用新目录名，并按原生会话编号记录；旧执行端忽略该字段，旧控制端不发送，两种组合都沿用 24 层 `p`。
- 没有记录的原生会话一律沿用 24 层 `p`，包括升级前的会话和从其他电脑搬来的历史；分支沿用来源会话的目录名。项目层级过深时也沿用原目录。
- 新目录名由执行端目录中的控制端标识推导，控制端与执行端各自计算，算法与层数不可变更。任务搬到旧执行端，或执行端降级后再升级时，历史中会同时出现两种目录。新控制端无论当前使用哪种目录都识别另一种，只用于解析收到的路径，发给模型的路径始终使用当前目录；执行端读取 Claude 超长工具结果文件时也接受同一任务的两种目录。目录名会遮住上级目录中的同名文件夹，因此固定用两个字符并避开常见文件夹名。

## Orca Worker 归档原因

- `maker:remote-agent:v1` 的 `worker-archive` 请求追加可选 `acceptsArchiveReasons: true`。供应端只对带此声明的执行设备在本轮仍有未确认关闭的实例、停机标记或不可确认的中转运行时返回 `REMOTE_AGENT_WORKER_UNCLOSED`；未声明时照旧返回 `REMOTE_AGENT_UNAVAILABLE`。它不是停机回执，Worker 保留。旧供应端忽略该字段。
- `maker:orca:remote-worker:caps` 追加 `archiveReasons: true`。执行设备归档失败且缺少该位时，Lead 在原提示后补充更新 Worker 所在电脑的建议；探测失败时不补充，不改变保留结论。

## 同账号远程 Worker 自有 worktree

- 设备能力 `maker:orca:remote-worker:caps` 追加可选 `ownedWorktree: 1`。目前只由 Desktop 执行端声明。新 Lead 仅向声明能力的目标发送 `maker:orca:remote-worker:worktree:v1`，不会退回普通 open、本机创建或其他设备。旧执行端在写入前拒绝新通道，Node Host 明确返回不支持。旧 Lead 与新端继续使用原 open、archive 和 release 载荷。
- 新通道通过同账号远程控制调用，`open` 必须指定执行电脑上已授权的项目。四个动作 `open`、`status`、`archive`、`abandon` 都按 Lead 会话、团队、Worker 与目标会话四个 ID 关联。只有 `status` 是只读并可重试的设备请求；写请求结果未知时保留原 ID，禁止换 ID 或回退旧通道。确认完整检出、任务绑定和启动后才返回 `ready`。归档结算后保留普通任务的恢复入口。
- 本机 Host 的执行设备列表、合同指纹、移动端和中转帧保持原协议。新旧版本组合验证时，尤其覆盖「能力探测成功后连接改接到旧端」，并核实旧端零工作树、零任务写入。
- 执行电脑确认创建失败且没有遗留检出、分支或会话时，保存终态，并在原有 `abandoned` 结果追加可选的 `creationFailure`。同一编号重放返回相同失败。新 Lead 核对四个编号后释放待创建占位。旧 Lead 忽略附加字段，仍可用原编号归档来确认已清理。缺失回执或清理未确认时继续保留原编号。
- 未创建会话的请求也可按原编号归档或放弃。执行端先封住迟到的创建，只有预备记录和创建时保存的物理身份都能核对时才回收。确认无会话和运行时后，如果必须保留目录，可返回终态 `abandoned` 并追加可选的 `retainedWorktreePath`，无法确认路径时为 `null`。Lead 核对四个编号后释放占位，旧 Lead 忽略附加字段。目录路径仅供显示。

## ACP 会话级审批标记（`acpSessionApproval`）与模式切换失效通知

- 当 ACP 引擎在 `session/request_permission` 的 `allow_always` 选项上显式声明 `_meta.cindy.scope: "session"` 且满足宿主安全边界（非只读审查、`hostToolsOnly`、受限 `permissionGate`、`auto` 模式转人工或 `prompt-each-time` MCP 策略）时，执行端在 `InteractionRequest.suggestions` 中下发不透明会话标记 `{ type: "acpSessionApproval", destination: "session" }`，并在 `metadata.permissionScope` 标记 `"session"`（否则标记 `"once"`）。
- `sharedTaskDispatch` 白名单接受仅含 `type` 与 `destination: "session"` 的 `acpSessionApproval` 放行项，并仍要求与当前挂起请求的 `suggestions` 逐项匹配。
- 权限模式切换失效通知：当宿主调用 `setPermissionMode`（含引擎未声明 `auto` 模式、`applyAgentMode` 回落到 `default`/`ask` 未发送 `session/set_config_option` 的场景）或 `setPlanMode` 改变模式时，执行端立即向引擎发送 JSON-RPC 2.0 通知 `_cindy/invalidateSessionPermissions`（`{ sessionId, reason: "permission_mode_changed" | "plan_mode_changed", permissionMode, planMode?, generation }`，无需回复），同时递增本地 `sessionPermissionGeneration`，将切换瞬间仍挂起的旧交互审批降级为 `allow_once`。声明 `_meta.cindy.scope: "session"` 的引擎收到该通知后须立即清除对应会话的内存级 `allow_always` 缓存。
- 运行中途切换生效时机：通知在切换时即写入 stdin，不等当前 `session/prompt` 结束。支持轮中并发消费 stdin 通知的引擎自当前轮下一次工具调用起即生效（已派发执行中的调用不回溯中止）；仅在轮次间隙消费 stdin 通知的引擎由管道顺序保证最晚在下一轮 `session/prompt` 开始前生效。
- 滚动兼容：新控制端或旧控制端收到 `acpSessionApproval` 不透明标记时按既有 `destination: "session"` 通用文案展示「本任务总是允许」，不虚报工具匹配粒度；旧执行端不发该标记与失效通知、仅发 `permissionScope: "once"` 或省略 `suggestions`；未实现 `_cindy/invalidateSessionPermissions` 的旧引擎按 JSON-RPC 2.0 / ACP `_` 前缀扩展通知规则直接忽略，无 RPC 错误；旧中转与移动端无需协议升级。

## ACP 引擎请求空闲重启

- 可选 ACP v1 扩展。宿主在 `initialize` 请求的 `_meta.cindy.runtimeRefresh` 追加 `{version:1}`，仅限由本机空闲回收管理的任务。只读审查、`hostToolsOnly` 与 `deviceHosted` 会话不声明，也不处理该请求。引擎无需在回包中声明。
- 引擎以 JSON-RPC 通知 `_cindy/requestRuntimeRefresh`（`{sessionId}`，无回执）请求关闭当前进程。宿主只记在当前运行时上，每个进程一次；会话 ID 不符时忽略，会话打开期间到达的请求保留到打开完成。
- 关闭复用插件引擎空闲回收的会话锁与守卫，并额外要求没有任何挂起的交互卡片，再以 `runtime-refresh` 且 `onlyIfIdle` 关闭。条件不满足时不报错、不强杀，等后续空闲扫描；关闭失败后退回普通空闲期限。未完成的 `/goal` 与 Orca 任务不走此路径。
- 滚动兼容：旧引擎忽略能力字段；旧宿主不声明，引擎不得发送，误发时旧宿主也会忽略。不改 `ghost.json`、Device Link 载荷或数据库。

## 消息来源定位

- 任务来源锚点 `senderMessageClientId`、`createdBySession.messageClientId` 和群聊来源的 `messageId` / `threadRootId` 均为可选字段。宿主只选发送侧可见对话中的消息；向共享任务访客脱敏时不保留任务来源锚点。缺失或无效时仍可打开有权访问的来源任务或群聊。
- Orca 远端 Worker 的主动回报可在既有 `…:bridge` 请求携带 `senderMessageClientId`。自动回报只从已有历史读取中取匹配的可见输入；`reportedInputClientIds` 只用于结算，不作定位兜底。旧客户端忽略新字段，不新增通道、网络往返、relay 帧或数据库迁移。

## Cindy 会话上下文快照

- 可选 ACP v1 扩展，不增加 ACP 方法、不改主协议、`ghost.json`、作者清单或 `PUT /harnesses`。普通任务的宿主在 `initialize` 请求的 `_meta.cindy.contextSnapshot` 追加 `{version:1}`；理解的引擎可在回包同字段回复 `{version:1,maxUtf8Bytes}`，上限需为正安全整数。
- 双方同意且文本不大于两方预算（宿主最多 32 KiB UTF-8）时，`session/new|load|resume` 的同字段带 `{version:1,snapshotId,text}`。插件在系统级仅装入一次，成功结果同字段回 `{snapshotId}`；未确认不派发用户轮次。本次不同时发送旧 `systemPrompt` 或在消息重复附加快照。缺声明、未知版本或超预算按旧流程；在旧宿主上运行的新插件也须保留旧流程。快照 ID 仅用于关联回执，不授予权限。
- 不持久化正文，不锁定旧会话的方式，不新增 Device Link 载荷。同次 Cindy 运行且授权范围相同的缓存命中可复用，降级补一次；缓存淘汰后再次打开或冷恢复时按启动时数据重建，不记忆前一次协商方式。短路回退不改原有工具、撤权或派发规则。压缩沿用 `session/update` 中 `usage_update._meta.cindy.compacted: true`，使用快照时只恢复需要的动态提示。

## ACP 发起者身份透传与策略拒绝

- `maker:remote-agent:v1` 的 `send` / `steer` 选项在 `cindy` 命名空间下追加可选 `executionActor?: { version: 1, kind: "owner" | "automation" | "guest" | "unknown", surface?: string }`。解码端校验 `version === 1` 与合法枚举值，非法或缺失时静默忽略；跨账号分享（`trust === "guest"`）由执行端强制覆写为 `guest`（`surface: "provider-share-guest"`）。
- ACP 侧 `session/prompt` 与 `_session/steering` 默认 append-only 附带 `_meta.cindy.actor`，不新增 `initialize` 协商字段，不改变正文投递；旧插件和旧执行端忽略该字段。
- ACP `session/prompt` 响应在 `stopReason: "refusal"` 下可追加可选 `_meta.cindy.refusal = { kind: "policy", message?: string }`；旧宿主忽略该扩展并维持既有 `refusal` 行为，新宿主将其映射为 `acp-policy-refusal` 终止本轮且不换模重试。

## ACP 插件需要用户处理的错误

插件在 `session/new` 或 `session/prompt` 失败时可用 JSON-RPC 错误码 `-32603`，在现有 `error.data._meta.cindy` 放入 `{ kind: "action-required", userMessage, userMessages?, action? }`。有效的 `action-required` 优先于旧登录错误码 `-32000`。`session/load` 与 `session/resume` 暂不使用此类别，旧 Cindy 可能把非账号错误当成历史会话无法恢复。

`userMessage` 是必填纯文本。宿主清除控制字符和敏感内容后保留最多 300 个 Unicode 字符，清洗后为空时仍按旧规则处理错误。`userMessages` 可提供最多 16 条相同长度上限的翻译，键用语言标签，忽略无效项。显示端按自己的界面语言选择完整标签或基础语言，最后回退到 `userMessage`。首版唯一支持的 `action` 为 `open-plugin-settings`，插件有设置页且任务允许打开本机设置时才提供入口。未知动作被忽略。IM 展示同一提示，无自动重试或账号切换。

任务错误照旧携带回退 `message`，新增 `reason: "acp-action-required"` 和可选 `actionRequired: { userMessages?, action? }`。原任务事件、消息内容和输入投影均可传递该对象，旧客户端可忽略它并使用 `message`。不新增通道或能力位，中转继续透传现有载荷。宿主日志只记录分类、已识别动作和是否提供翻译。

## 远程桌面跨设备会话管控与独立锁屏

- `RemoteDesktopCapabilities` 追加可选能力位 `sessionControl?: boolean` 与 `standaloneLock?: boolean`；`REMOTE_DESKTOP_CHANNEL` 追加同账号请求 `op: "sessions"`（标记为 background 调用，不抢占前台队列）、`op: "forceStop"`（可选 `peerDeviceId` 与 `lockScreen?: boolean`）及 `op: "lockScreen"`。
- `sessions` 返回 `{ sessions: RemoteDesktopActiveSession[] }`，按 `(peerDeviceId, kind)` 聚合当前活跃桌面/交接/屏幕观察会话，不暴露租约密钥、窗口标题或屏幕内容。`forceStop` 终止匹配租约并标记为强制停止（避免被踢端静默重连），开启 `lockScreen: true` 时在终止后立即锁屏（无活跃会话时亦可执行锁屏）；`lockScreen` 在无活跃租约时直接锁定被控端系统屏幕。
- 滚动兼容：新版控制端向未实现的旧被控端发送 `sessions` / `forceStop` / `lockScreen` 收到 `INVALID_REQUEST` / `INVALID_LEASE`（旧版解析器对未知无租约 op 先校验 `lease` 而返回 `INVALID_LEASE`）/ `CHANNEL_NOT_ALLOWED` / `DESKTOP_LOCK_UNAVAILABLE` 时，按设备与版本缓存降级状态并静默隐藏或置灰跨设备管控入口、提示升级，不再重复探测，不影响原有远程桌面连接；桌面端在启用 Standby 守护进程时同时汇合本机与守护进程会话，并兼容不识别新 op 的旧版守护进程。无新增中转帧、服务端接口或数据库迁移。

## 远程电源控制扩展（关机与动作能力协商）

- `WOL_WAKE_CHANNEL`（`device-link:wol:wake:v1`）的 `op: "power"` 将动作集合从 `sleep | restart` 扩展为 `sleep | restart | shutdown`，沿用同账号授权及本机「允许远程电源控制」显式开关。
- `profile` 与 `probe` 响应追加可选字段 `supportedPowerActions?: ('sleep' | 'restart' | 'shutdown')[]`。新版控制端在 `remotePowerEnabled === true` 且未收到 `supportedPowerActions` 时按旧端回退为 `['sleep', 'restart']`，不展示关机入口；旧控制端忽略新增字段，继续按原有 `remotePowerEnabled` 逻辑工作。不新增中转帧或数据库迁移。

## 企业与个人媒体模型

Desktop 在 BYOK v3 目录请求头中声明 `byok_media_passthrough`，只接收服务端回显能力的直通模型。目录把完整别名、模态和接口系列单独存进 `mediaModels`，允许只有媒体的供应商。旧版加载失败时重拉目录。

## 远端 Agent 技能与个人配置内容缓存

- `maker:remote-agent:v1` 的 `caps` 响应仅对同账号所有者直连控制端（`trust === 'owner'`）追加可选字段 `personalFileCache?: { digests: Record<string, string>; managedDigests?: Record<string, string> }`，按控制端隔离上报执行端已落盘缓存的个人技能/配置包（三段路径键 → 64 位 SHA-256）及未本地安装的托管技能（`plugin:skill` → 64 位 SHA-256）。`open` 载荷追加可选 `acceptsCacheMiss?: true`，`personal` 追加可选 `cachedBundles?: Array<{ key: string; digest: string }>`；错误码集合追加 `REMOTE_AGENT_CACHE_MISS`。
- 新控制端与新执行端协商时，命中的个人包改以 `cachedBundles` 引用并省略对应 `personal.files`，命中的缓存托管技能沿用 `managedSkills[].reuse = true` 并携带 `acceptsCacheMiss: true`。执行端在授权通过后按控制端缓存还原并做哈希、路径与预算校验，任一缓存失效或超预算时返回 `REMOTE_AGENT_CACHE_MISS`，控制端自动以全量文件（同时保留主机自有已装技能 `managedSkills.digests`）重发一次 `open`。
- 访客（`trust === 'guest'`）与供应商组中转（`relay` 存在）绝不声明 `personalFileCache`、绝不读写 `skill-cache` 持久化缓存且拒绝携带 `cachedBundles`，从根源保持共享访客的零持久化隐私边界。
- 滚动兼容：新控制端连接未声明 `personalFileCache` 的旧执行端时不发送 `cachedBundles` 或 `acceptsCacheMiss`，沿用原全量上传；旧控制端连接新执行端时忽略 `personalFileCache`，仍照常全量上传且仅在 `managedSkills.digests` 命中执行端本地安装技能时复用。无新增中转帧、独立 IPC 通道或数据库迁移。


Node Host 读取同一快照，把已就绪企业连接的媒体模型交给 media 工具，其执行路径与 Desktop 相同。Host 的 media 工具只开放企业模型，不导入本机图片，也不解析本机路径。下载地址超出调用说明的范围时直接拒绝。401 后重读快照，不在 Host 内同步目录。Host 自行同步目录时同样声明这项能力。

个人连接按预设 ID、地址、协议和请求路径匹配 `runtimes.pi.media`。旧版会忽略这个字段。媒体模型随预设更新，不写回连接配置。个人调用直连已匹配的供应商，企业直通只读取官方调用说明、使用当前成员凭据和完整别名。查询可在同一账号和端点下换 Key，切换账号或端点必须停止。401 最多刷新一次并只重试查询，403 不刷新。

调用说明以 operation 的 `requires` 声明新能力。客户端丢弃未知说明字段、跳过不认识的操作，已知操作规范化后再存入任务快照。若目标操作需要升级，返回 `CLIENT_UPGRADE_REQUIRED`。启用 `strictInput` 时先校验原始请求，再注入模型和展开引用。异步查询遇到业务错误时，匹配状态码和错误字段才判失败，未确认的请求不自动重提。

## 本机企业 BYOK 模型转发

`byokModelRelay` 允许插件引擎经 Cindy 转发调用 BYOK 模型，插件拿不到密钥。首版仅支持来源为企业、由企业统一管理且使用 Anthropic Messages 格式的 BYOK 连接；个人自行配置的 BYOK 不在范围内。个人和企业使用的 Cindy AI 模型都不需要这项授权，也不受它控制。以后若扩大适用范围，必须用新的授权说明 key 让用户重新确认，不能沿用现有批准。

在既有宿主选型 `acp-plugin:<实例>:<引擎>@<供应商>` 上，v3 `harnesses[].byokModelRelay?: { protocol: 'anthropic-messages' }` 独立声明企业 BYOK 能力。普通手动安装仅当前组织市场来源或当前组织 Forge 作者自测，且 receipt `approvedByokModelRelay` 记录本引擎时可用；旧 receipt 缺字段不授权、不迁移，普通引擎和宿主代理不变。发布该能力前的宿主保留未知的引擎扩展，但不会启用企业转发。理解本期协议的宿主安装新包时只接受 `byokModelRelay` 对象中的 `protocol`，有额外字段就会拒装；扩展只在同一个引擎声明中追加可选的同级字段。声明格式由 plugin-protocol 校验；存量快照只忽略不合规的企业转发字段而保留普通引擎。

Desktop BYOK 任务复用 `hostModelRouting` 会话契约：只有安装回执已批准、`PUT /harnesses` 上报 `available: true`，且生效的路由包含 `anthropic-messages` 时才配对。与普通路由相同，运行时提供路由则整份覆盖 `ghost.json` 静态声明；省略路由时回退到静态声明。生效的路由须省略 `providers` 或在名单中包含 `byok`；名单条目按并集匹配。上报 `available: false`，或运行时路由不再支持 Messages 或匹配企业 BYOK 时，已运行的引擎立即撤权；仅省略路由且静态声明仍匹配时不撤权。`byok` 已符合原 slug 校验，wire 格式、拒绝空数组及拒绝 `byok-<UUID>` 的规则不变。从支持本类别的版本起，`byok` 是保留类别，不再按精确 ID 匹配同名个人供应商。旧版 Cindy 接受上报，但只按精确 ID 匹配，不会匹配企业 BYOK；若个人供应商的 ID 恰好是 `byok`，则可能匹配该行。只允许配对企业 BYOK 的插件必须把 `minCindyVersion` 设为首次支持该类别的 Cindy 版本或更高版本。新版 Node Host 的普通代理不匹配此类别。入口使用 `CINDY_HOST_MODEL_PROXY_URL`（带 `/v1`）、`CINDY_HOST_MODEL_PROXY_TOKEN`、`CINDY_HOST_MODEL_PROTOCOL`、`CINDY_HOST_MODEL_ID`；口令可复用，可放在 `Authorization: Bearer` 或 `x-api-key`。所有宿主模型路由可追加 `CINDY_HOST_MODEL_CONTEXT_WINDOW` 和 `CINDY_HOST_MODEL_MAX_OUTPUT_TOKENS`，为已确认的十进制 token 数，未知时省略，旧插件可忽略。安装授权项、确认指纹和回执字段不变。

企业 BYOK 目录 v3 可选能力 `byok_plugin_engines` 使用现有 `X-Cindy-Model-Capabilities` 请求头。服务端在 v3 响应顶层以 `capabilities: ["byok_plugin_engines"]` 确认能力，声明并收到确认的客户端接收供应商 `pluginEngine: { market: "organization", pluginId, ghostId, name }` 和模型 `pluginEngine: { wireProtocol: "anthropic-messages" }`。模型可仅有插件引擎，此时 `agents: []`，不伪造内置引擎路由；未协商时保留原解析规则。能力集合随目录缓存保存，能力变化不做同 revision 内容比较。缓存不能授予本次运行的绑定授权；请求失败或旧服务端返回未确认能力的目录时，仍可保留本次运行最后一次确认的绑定。旧响应照常更新普通模型，但不能授予新绑定或判定解绑。同一供应商的连接换代不撤销绑定；如果旧响应明确给出的模型 nativeApi 与已确认的 wireProtocol 不同，则在本次运行中按供应商与模型暂停该插件路由；后续未确认的目录即使显示格式匹配、没有给出格式或省略了模型，也不会解除暂停。重新收到确认能力且通过校验的目录时再判断；切换账号清除暂停记录。模型行手动重试或审阅安装会先刷新目录；没有取到确认时只提示稍后再试，不开始安装。已经关联的成员安装不能借未知状态恢复到不限供应商。账号切换时绑定授权失效。绑定要求当前企业市场、ghostId 和已核实的 pluginId 交付身份；规范 ID 对应市场区域别名时，以按规范 ID 请求返回的实际交付 ID 写入账本和维护路径，另记规范绑定 ID。非法绑定或模型插件字段暂停授权而不解释为解绑，未协商或未成功取得实时目录同样不触发卸载；管理员授权不写入成员批准回执。绑定安装复用市场下载与账本，按 ID 取详情，不依赖市场可见列表或默认安装开关。后续维护使用账本内 pluginId 经 `POST /api/plugins/resolve?usage=none` 获取版本摘要与下架通知，复用现有空闲静默升级与下架卸载流程。绑定安装由供应商管理，解绑先撤权再卸载；此前已有的成员安装不接管，解绑后仅按独立成员批准恢复旧行为。

企业 BYOK 目录 v3 可通过同一请求头单独声明 `byok_upstream_guide_copy`。响应顶层回显客户端已声明的支持能力，空目录也可回显。仅在双方确认且供应商带原有 `upstreamAccess` 时读取同级可选对象 `upstreamGuide: { hint?, description? }`。客户端归一化换行并去除首尾空白，按 Unicode 码点分别限制为 100 和 500 字符，拒绝非法代理项、控制字符和双向控制符，正文允许 LF。非法文案只丢对应字段。原锁对象字段保持不变，旧客户端和 Host 可读取带新字段的本机加密快照。未确认文案能力的目录不继承此前文案，包括保留旧插件绑定时。插件授权仍单独以 `byok_plugin_engines` 为准。文案仅在本机桌面展示为纯文本，设备连接和供应商分享目录剔除该字段。

BYOK 只开放 `POST /v1/messages`，保持查询参数，直接将 `model` 改写为当次授权模型；真凭证只在 Main 向受信任 HTTPS 上游注入，不跟随重定向。保留 BYOK 专有 `byok_relay_*` 错误码和错误脱敏规则。不新增 ACP、Device Link 通道或发送失败码；启动时撤权的消息沿用「未发送」，只有手动重试才重新校验。同账号远程操作及共享访客输入仍以执行电脑当前账号复核授权和归属用量；第一版不支持 Node Host 上的 BYOK、跨电脑执行或通过供应商分享借用。`models.byokPluginRelay` 只说明宿主支持企业 BYOK，不表示某条路由可用。


仅当前企业目录明确绑定的 Anthropic Messages 模型使用目录思考档位。ACP `session/new`、`session/load`、`session/resume`、`session/prompt` 可附带 `_meta.cindy.byokModelEffort: { efforts, effort }`，其中 `efforts` 是目录声明的有效档位，`effort` 是当前任务档位，未指定时为 `null`。未声明有效档位时省略此扩展。插件可以忽略它，宿主不要求回执，也不为这条路径调用 `session/set_config_option`。本机转发向缺少 `output_config.effort` 的请求补入当前档位，保留插件提交的字段；其他 ACP 任务和非绑定转发沿用原来的请求和配置协商。

### 插件引擎的速度档位

`PUT /harnesses` 的模型可选字段 `speeds` 取 `standard`、`fast`、`ultrafast` 的子集，宿主按此顺序去重；仅有标准速度时省略。旧宿主忽略该字段，未声明的旧插件只有标准速度。跨设备引擎目录原样携带规范化后的 `speeds`，旧控制端忽略，旧执行端不返回，因此不会显示速度开关。

会话中的档位以 ACP `category: "speed"` 的配置项为准，缺少分类时按 `id: "speed"` 识别。任务、草稿、自动化和协作成员沿用既有 `fastMode` / `fast` 字段，不新增通道。用户显式选择模型不支持的档位时返回 `INVALID_PARAMS`，消息带 `[ACP_SPEED_UNAVAILABLE]`；沿用旧偏好时收敛到该模型的合法档位。插件发起任务的路由配置仍要求标准速度，兼容旧手机的校验。

调用方默认带上的 `fastMode: false` 不算显式选择标准速度：模型没有标准档时收敛到它提供的档位。只有直接切换速度或运行时指令明确要求标准速度时才报错。`maker:set-model` 带 `taskChoice` 且模型未变时，`false` 保留任务已有速度，因此旧手机只改思考档位不会关掉加速。跨设备启动插件引擎时 `fastMode` 可为 `ultrafast`，旧执行端忽略该值并以默认速度启动。会话准入用 `fastMode` 表示用户直接指定的速度，用 `carriedFastMode` 表示继承、已保存或自动选路带来的速度；后者以及 `configStaged` 的切换一律收敛。模型声明只有 `standard` 时覆盖此前从会话学到的加速档。远程创建协作成员时，请求可带 `fastModeCarried: true`，表示 `fastMode` 只是偏好；旧执行端忽略该标记，仍按显式速度处理。手机创建插件引擎成员时用 `carriedFast` 传递角色里保存的速度，旧宿主忽略该字段并以标准速度创建。供应商分享的访客看不到 `speeds`，执行端固定用标准速度启动，并拒绝访客切换到加速档位。

### 手机控制任务所在电脑时的企业 BYOK 选模

手机在现有 `maker:provider:list` 的 `capabilities` 和控制链路已有的能力列表声明 `mobile-bound-byok-picker-v1`。同账号 Desktop 在该目录响应附上 `mobileBoundByok: { version: 1, routes }`。每条路线包含供应商 ID、模型 ID 和名称、带供应商后缀的 ACP 路线 ID、引擎名称、管理员开放的思考档位、默认档位、权限选项及插件是否自行管理登录。空路线列表表示已支持但当前没有可选绑定。无确认位、未知版本、旧手机、共享任务访客、供应商分享或 Node Host 沿用原目录。

选择后继续使用已有任务创建、设置模型和切换引擎入口。Desktop 按当前同账号手机连接、任务执行位置、绑定目录和模型档位复核。无效路线返回既有 `MODEL_SELECTION_UNAVAILABLE`，手机保留草稿并提示重新选择。已配置任务的消息操作沿用原授权和转发检查。目录能力不会改变帧格式、通道、订阅频率、重连或重试逻辑。

## 插件下载确认

- 新桌面宿主提供 `cindy.downloads.confirm({ id, url, sha256, bytes, body, confirmText? })`。插件先检查 `typeof cindy.downloads.confirm === 'function'`；旧宿主没有这个方法，保留插件原有确认和 `downloads.start({ id, url, sha256, bytes? })` 流程。旧插件无需修改调用。
- `bytes` 是必填的精确字节数。`body` 为 1–300 个 UTF-16 单元的纯文本；可选的 `confirmText` 为 1–12 个 UTF-16 单元的纯文本。宿主独立显示插件名、域名、URL 文件名和易读的大小；插件文本不替换这些事实，不解析链接或富文本。
- 用户确认后返回 `{ ok: true, start() }`，此时尚未访问网络或下载。无参 `start()` 只能启动原样确认的 `id`、`url`、`sha256`、`bytes`，结果与直接下载相同。许可只可使用一次，5 分钟内未用即失效；插件实例、版本、批准状态、运行页面或账号范围改变也失效。内部许可不作为插件 API 的字段，不与实际下载后交给 Node 入口的凭证混用。
- 用户取消或发起确认的插件页关闭／重载时，返回 `{ ok: false, cancelled: true, message: string }`，并收起确认框。确认超时或宿主无法打开确认框时，返回 `{ ok: false, message: string }`，分别说明超时或确认不可用，不带 `cancelled`。这些情况均不发网络请求、不发放凭证；通用 `cindy.confirm` 超时仍按未确认处理。
- 托管插件没有成员联网批准时，直接调用 `downloads.start` 仍由宿主逐次询问；带确认的 `start()` 不再二次询问。已批准联网的插件直接下载行为不变，主动调用 `confirm` 则同样显示一次。确认不授予一般联网；经确认的下载不跨域跳转，仍校验公网地址、SHA-256 和大小。

## 任务重试进度

- `autoResumePending` 和 `autoResumeInfo` 可带 `recoveryAction`（`retry`、`retry-source`、`switch-source`）。旧控制端忽略该字段，新控制端在字段缺省或未知时沿用原提示。引擎继续用非终止 `maker:event` 错误的 `willRetry` 和可选的 `retryAttempt/maxRetries`。仅用于展示的 `retryProgressOnly` 不消耗渠道外层预算。自建中转经原通道透传。

## 暂停队列恢复

- `maker:input:resume` 沿用原通道，追加可选的 `options.resumeExecution`。Desktop 仅在显式传 `true` 且不属于共享任务协作者时解除任务暂停；Node Host 保留无参数的旧行为，传 `false` 时只恢复队列，不释放任务暂停或延迟交互。
- 新客户端补交回答时，若入队回执已包含 `execution-pause`，不发送恢复请求，兼容忽略新选项的旧宿主；否则发送 `resumeExecution: false`，由支持该选项的宿主在提交时保留随后加上的任务暂停。不新增通道或往返。

## 失败任务的收尾恢复

- 输入投影追加可选的 `tailRecovery: { id, action, targetClientId? }`，由 Desktop 与 Node Host 共用的输入协调器声明。`action` 为 `retry`（`targetClientId` 指向待重试的输入）、`continue` 或 `dismiss`；需要改配置或换模型才能成功的失败只给 `dismiss`，投影里只要有协调器给出的 `error` 就带该字段（Node Host 用本地存储错误覆盖 `error` 时不带）。`id` 绑定失败的那一次发生：同一次失败在落库或补上重试目标后保持不变；错误清除或再次失败（即使文案相同）后重新生成。
- `maker:input:retry-last-error` 与 `maker:input:clear-error` 沿用原通道，选项追加可选的 `expectedTailRecoveryId`。宿主在入口和修改队列前各核对一次，仅在它等于当前 `tailRecovery.id`（重试还要求仍有可重试的输入，因此改配置后对同一次失败重试仍被接受）时执行，否则原样返回投影，重试结果记为 `superseded`；值存在但格式不合法时返回 `INVALID_PARAMS`。
- 旧宿主不发 `tailRecovery`，控制端不带该选项，沿用原行为；新手机端在字段存在时按 `action` 决定是否显示“重试”“继续”；旧控制端不带该选项，新宿主按原逻辑执行。“继续”仍由控制端入队续写提示，本字段只提供宿主判断，暂不按 `id` 去重。无新通道、无新 frame，relay 原样透传。

## 跨电脑任务窗口与退出智能路由

- `DL_SESSION_HANDOFF_CHANNEL` 追加 `get-context-window` / `set-context-window` 动作（`window` 为 `default`、`max` 或整数 tokens），接收端在 `task-action-capability` 申报 `sessionControlContextWindow: 1`；`set-runtime` 的 `patch.modelGroup` 可为 `null`（退出智能路由，必须单独提交），接收端申报 `sessionControlModelGroupDetach: 1`。
- 控制端先探测能力位：旧端缺位时返回 `REMOTE_UNSUPPORTED`，不发送写入、不降级成别的操作。写入在途失败返回 `REMOTE_RESULT_UNKNOWN`，不自动重发。Desktop 与 Node Host 都接入两项能力。

## 跨电脑任务动作租约（单方面发送）

- 接收端在 `task-action-capability` 申报 `taskActionLease: 1`。发起端看到该位时，在 `send`、`create`、`steer`、`queue-update` 请求上带 `taskActionLease: 1`；接收端按「发起设备 + `taskActionReceipt`」在本机开租约，投递和延迟派发前只查本机租约，不再回调发起端 `validate-task-action`。缺位的旧接收端照旧反向验票，旧发起端发来的请求照旧走 `validate`。
- 续约只走发起端到接收端方向：同一通道追加 `{ action: 'task-action-lease', renew: string[], revoke: string[] }`，每批最多 256 个、每个 1–128 字符，返回 `{ settled, unknown }`。发起端每 3 秒在本机复核授权，失效立即撤销，其余每 10 秒续约一次。接收端租约 25 秒未续约时最多再等 20 秒，仍无续约即拒绝投递；租约最长 1 小时。`settled` 表示已派发或已结束，发起端据此释放票据；只有发起端在本次续约发出前已收到原请求的成功回执，且票据未进入撤销流程时，才可根据 `unknown` 释放票据。超时等结果不明时继续保留票据并复核授权，直至终态或到期。不新增通道、relay 帧或服务端改动，接收端仍须允许同账号设备控制。
- 发起电脑没有允许同账号设备控制，或撤销过目标电脑的控制权限时，会话发送方追加 `sender.replyUnavailable: true`，接收端写入 `origin.replyUnavailable`，提示目标任务把结果留在任务里而不是回发。旧接收端忽略该字段。目标为旧版本且本机不接受控制时，发起端在发送前返回 `UNSUPPORTED_CAPABILITY`，不发出消息。
- `send_to_session` 结果追加可选 `reply_access`（`remote_control_off`、`controller_revoked`）、`reply_access_prompt` 和 `reply_access_note`，失败结果在 `data` 里附 `target_device_id`。桌面端据此在这条回复下提示允许；同一任务对同一目标电脑的成功发送只提示一次，未发出时每次提示。手机端忽略这些字段。

- 发起端按目标电脑隔离续约请求；单台电脑迟迟不回包不影响本机复核或给其他电脑续约。已送出的续约还在等待时，可以单独发撤销。接收端也会记录先于原请求到达的撤销，避免延迟请求重新获得租约；租约簿满时暂停新租约接纳，既有租约仍可续约和撤销。租约模式下修改排队消息时，发起端显式传 `sender.replyUnavailable` 的当前布尔值；接收端据此更新消息来源。旧发起端省略该字段时保留原来源。

## 插件账号可能需要重新连接

- 插件详情 `plugin-capabilities` 的 `usage` 和 `management:snapshot` 的每个插件追加可选 `accountReconnect: 'here' | 'source'`，表示默认账号可能需要重新连接：`here` 在本插件操作，`source` 在提供该账号的插件操作。被控端不发送来源插件的名称或标识。旧控制端忽略该字段；旧被控端不发送时不显示提示；无法识别的值按缺失处理，不影响其余内容。

## 跨电脑 Agent 插件卸载

- 插件资源的 `management:snapshot` 能力回包追加 `agentPluginUninstall: true`。能力缺失时，控制端返回 `REMOTE_UNSUPPORTED`，不会发送卸载。
- 支持的宿主复用 `management:begin` 的 `agent-write`。请求的 `agentRequest` 带 `kind: 'uninstall'` 和逻辑目标。宿主解析安装实例并暂存确认时的实例快照，确认阶段随原 `writeConfirmationId` 提供 `uninstallTarget`。调用端用原 `management:answer` 应答。确认前和提交时都需有当前账号、目标电脑与调用任务的权限。
- 提交沿用宿主的卸载锁和清理链路。失去可信回包时，用同一目标电脑和操作号经 `management:operation` 查询回执。手动卸载继续使用原 `uninstall` 操作。

## 手机取回同账号本地绝对路径文件

- 桌面在 `device-link:media:fetch` 准备大文件时可返回 `supportsFileExport: true`（`videoCompat` 兼容转码请求不申报该能力并拒绝 `fileExport`）。手机仅在下载或分享完整文件、直传未命中且拿到该标识和版本时发起异步导出。旧宿主沿用单次完整请求，旧手机忽略新增字段。播放、共享任务、SSH、相对路径导出不变。
- 同一通道的 `fileExport` 字段以 `action: start` 和准备阶段的 `version` 启动一次上传，后续 `status`、`accept`、`cancel` 仅凭原控制端的 `transferId` 操作该任务。每次状态查询最多等上传 5 秒，完成时重新核验授权路径、大小和版本。手机确认接管后负责对象清理。撤权、无人查询满 60 秒、无进展满 90 秒或总计 30 分钟时宿主取消未交付任务。沿用原有 30 秒请求超时，不新增中转帧或持久化状态。

## filePeer 图片预览缩略图

- `device-link:file-peer` 的 `open` 请求追加可选字段 `preview?: { maxWidth?: number; format?: 'webp' }`（`maxWidth` 限幅 `128..1600`，默认 `1024`；`format` 仅接受 `'webp'`）。未知或非法 `preview` 字段忽略并平滑降级为返回原文件，绝不拒绝请求；携带 `range` 时忽略 `preview`。
- `open` 响应追加可选字段 `preview?: true`（仅在实际返回转码后的 WebP 预览字节时设置），其 `size` 与 `mimeType`（`image/webp`）严格匹配实际预览字节且省略原文件 `version`；静态光栅图以外（GIF / SVG / 音视频 / 普通文件）、小图（`≤ 16 KiB`）、`sharp` 不可用/失败/超时或转码结果不小于原图时自动回退原文件且不带 `preview: true`。
- 旧被控端忽略 `open.preview` 照常返回原文件，新控制端正常解码渲染；旧控制端不发送 `preview`，新被控端行为不变。移动端与桌面端仅在聊天内联图片预览路径传 `preview`，全屏原图/保存/复制/分享/文件下载不传 `preview`，且本地预览缓存与原图缓存严格分键隔离。自建中转（`@cindy/device-link-relay`）经原通道透传，无需修改中转帧格式。

## 新建任务自定义路由与插件引擎默认同步

- `maker:get-new-maker-defaults` 与 `maker:new-maker-draft:changed` 追加可选根字段 `selectedModelGroup?: { type: 'route'; id: string } | null`（仅本机自定义路由，排除 `src:` / `auto:` 与跨机路由；缓存就绪且未选时为 `null`，旧端缺省为 `undefined`）与 `selectedPluginEngine?: { providerId: string; modelId: string; permissionMode?: string; effort?: string; deviceId?: string } | null`（缓存就绪且未选时为 `null`，旧端缺省为 `undefined`；`permissionMode` 仅透传合法且非 `plan` 的插件引擎权限档，并从镜像的 `permissionMode` 兜底）。
- `maker:apply-new-maker-draft-pref` 追加可选 `modelGroup?: { type: 'route'; id: string } | null`（仅 `active: true` 且无 `taskProviderId` 时有效，支持独立写入 `{ active: true, modelGroup }` 或随内置选模一并清除 `modelGroup: null`）、可选 `permissionMode?: SharedPermissionMode`（仅 `active: true` 且无 `taskProviderId` 时有效，排除 `plan`，支持独立写入 `{ active: true, permissionMode }` 或随选模一并写回，被控端同步更新草稿默认权限与插件引擎权限档），并支持 `agent: 'acp'` 写穿插件引擎默认（需 `active: true`、无 `taskProviderId` 且合法 `acp-plugin:` `providerId` + `modelId`，可选 `effort` / `deviceId` / `permissionMode`）。旧主机忽略未知字段或以 `INVALID_PARAMS` 拒绝新载荷；桌面控制端在写回被拒时回滚本次待确认权限缓存并沿用远端实态，同时保留当前草稿选择；手机端保持原有本机 `newSessionPreferences` 权限记忆与按设备持久化模型组兜底。Desktop 与 Node Host 均已接入，自建中转经原通道透传。

## 跨电脑新建任务以任务所在电脑的默认模型为准（含其他设备上的模型）

- `maker:get-new-maker-defaults` 与 `maker:new-maker-draft:changed` 追加可选根字段 `selectedAgentDevice?: { deviceId: string; providerId: string | null; model: string; effort: string; fastMode: boolean | 'ultrafast' }`：被控端新建任务的默认模型运行在另一台 Agent 设备（供应商分享或其他电脑）上时，只随该模型所属引擎的 vendor 槽返回；默认模型在被控端本机、属于插件引擎或设备 ID 不合法时缺省。推理强度与快速模式优先取被控端对该设备、该模型记住的调节值，否则沿用默认路由自带的值。
- 默认模型运行在另一台 Agent 设备上时，`selectedAgentKind` 回报该模型所属引擎（此前此情形下缺省，控制端不会跟随引擎）。
- 新桌面控制端收到该字段后，只在跨电脑草稿尚未指定 Agent 设备、且自己能读到这台设备时，让草稿跟随到同一台 Agent 设备，并把被控端的这个模型作为草稿默认；被控端默认改回本机时撤掉自己跟随上去的设备，用户另行选择模型或 Agent 设备后不再跟随。
- Desktop 在 `maker:get-capabilities` 追加申报可选布尔位 `supportsNewMakerAgentDevicePref: true`。新桌面控制端只有收到真值，才在 `maker:apply-new-maker-draft-pref` 上追加可选的 `agentDeviceId?: string`（合法的 Agent 设备 ID）与 `agentDeviceName?: string`（不超过 256 字符），要求 `agent` 为内置引擎且没有 `taskProviderId`：`active: true` 且 `markModelChoice` 不为 `false` 时，被控端把这个模型记成自己的新建任务默认，效果与在本机手动选择它一致，因此本机之后新建任务也用它；只调档的写回只更新被控端对这台设备、这个模型的推理强度与快速模式记忆。被控端不接受时以 `INVALID_PARAMS` 拒绝，控制端忽略该失败。
- 跨电脑草稿里选了其他 Agent 设备上的模型、已有任务里切换到其他 Agent 设备上的模型或在同一台 Agent 设备上换模型，都按上一条写回任务所在电脑；在已有任务里改回任务所在电脑自己的模型时沿用内置选模写回并带 `selectDraftAgent`，被控端据此清掉其他设备上的默认。本机任务里做同样的切换时直接记进本机新建草稿。
- 旧控制端不发送 `agentDeviceId`；旧被控端缺省 `selectedAgentDevice`，也不申报 `supportsNewMakerAgentDevicePref`，新控制端对它的行为不变，并保持不写回其他 Agent 设备上的模型。Node Host 没有草稿，不返回 `selectedAgentDevice`、不申报该能力位，并以 `INVALID_PARAMS` 拒绝带 `agentDeviceId` 的写入。手机端忽略这些字段。不新增通道或往返。

## 远控 Lead 的 Worker 项目选择

- Desktop 在 `maker:get-capabilities` 申报可选布尔位 `supportsOrcaWorkerProject: true`。新桌面控制端只有收到真值才提供现有 Lead 的 Worker 项目选择；SSH、共享任务访客、未解析归属、分离侧栏与草稿不提供。Node Host 不申报；旧桌面和手机忽略该字段，原有运行设备及目录设置照旧。
- 同账号普通 device-link 通道开放 `maker:worker:project-context`，请求与本机相同（`leadSessionId`，可选 `directory`）；首读返回项目上下文，选目录返回该目录的探测结果。主机按当前 owner 验证 Lead、拒绝 SSH 与共享访客；跨账号 scoped peer 不进入普通 allowlist。`maker:worker:project-label` 仍只供本机。远控全局最近列表最多取 50 条，Worker 项目历史最多 10 条；分支/目录浏览沿用现有通道。
- `maker:worker:create` 和 `maker:session:enable-orca` 沿用 `workingDir`、`projectPath`、`worktree` 字段。无 `executionDeviceId` 且带项目字段时，写入前必须再次确认上述能力，与已有模型组/开启协同的能力复核合并；缺位、读取失败或非真值均拒绝，不能删字段后在默认目录建 Worker。#6588 之前的旧宿主可能静默忽略字段、#6588 后至本功能前会拒绝远端项目字段；新控制端对这两种旧端均不显示项目选择、不发送项目字段。旧控制端连接新宿主仍沿用旧默认行为。指定另一台运行设备的 `workingDir` 仍按既有执行设备语义处理。项目与 worktree 由 Lead 所在电脑校验和创建，失败补偿由其现有生命周期负责，不依赖控制端连接；结果未知不自动重发。

## 插件引擎用量窗口超过上限

插件引擎上报的 `windows` 超过 24 条时，本机只保留前 24 条并标记 `windowsTruncated: true`，仅供本机显示，不用于选择、限制或停用账号。旧版本会忽略这个标记并按残缺的列表调度，因此 `maker:get-plugin-engine-usage` 与 `maker:subscription-accounts` 的跨设备响应、供应商分享额度和本机保存的用量快照都不带这些窗口，只保留余额。控制端除余额外看到的结果与旧版整份拒绝时一致。Desktop 与 Node Host 共用同一处响应投影，不新增通道、字段协商或往返。

## 供应商组转分享的匿名额度

`provider-share:insights:v1` 的请求可在 `includeUsage: false` 时携带 `reshareKey`，沿用任务转分享授权的 32 位小写十六进制标识。组所在电脑按当前受邀者查验授权，上游按连接身份再次验证转分享许可和额度查看权限，只读取本机执行账号，禁止递归查询其他组。组所在电脑只转发匿名额度，不跨受邀者复用转分享结果。旧端拒绝扩展请求时保留其他来源的额度，标记结果不完整，不回退到普通受邀者查询。普通查询和响应格式保持不变。

## 跨账号供应商分享插件配额窗口的模型范围

- `provider-share:insights:v1` 的 `quota.accounts[].windows[]` 追加可选 append-only 字段 `models?: string[]`（最多 200 项、每项 1–256 字符、去重清洗；缺省表示不限模型，空数组表示不匹配任何模型），供多配额池插件引擎（如 Antigravity）在跨账号分享时保留各窗口所属模型 ID。
- 旧接收端的 Zod 校验（非 `.strict()`）自动忽略未知字段，正常解析其余额度；新接收端智能路由优先按显式 `models` 匹配，不以窗口的周期分类决定模型范围；缺省时仍按整账号限额，仅对已知 Antigravity 的旧版模型分组标签（`labelHasModelScope` / `scopedLabelAppliesToModel`）隔离模型池，避免单一子池耗尽误判其他模型池为 `limited`。不新增通道或往返，自建中转按原通道透传。
- Claude / OpenAI 分享额度的 `quota.accounts[]` 追加可选 `capacityTier?: string`（`[a-z0-9-]`，1–32 字符），值为 `normalizeCapacityPlanTier` 的档位键（如 `max-5x`、`team`、`pro-lite`），只用于合并余量时的容量加权；仅在原额度阅读授权下发送，不附带套餐原文、账号标识或身份。供应组成员电脑经 `quota-account` 返回的同名字段按同一格式校验后透传。旧接收端忽略字段；旧分享端缺省或格式不符时，新接收端按同供应商账号的容量估算，不影响额度展示。
- 同账号手机的被动选路预览（`model-groups:resolve`，`passiveQuota: true`）返回的 `sharedQuotaAccounts` 由仅含 OpenAI 分享扩展为同时包含 Claude 分享，并追加同名 `capacityTier`。旧手机忽略档位，按已有匿名账号窗口汇总；新手机连接旧电脑收不到 Claude 分享的账号时，沿用原代表读数。
- Antigravity 好友分享额度的 `quota.accounts[]` 追加可选 `routing: { models: string[], coolingScopes: Record<string, number> }`，仅在原额度阅读授权下发送。模型限于同次已披露额度窗口的模型 ID（最多 200 项），并经宿主账号准入及模型目录校验；冷却只保留账号级及这些模型对应的作用域和截止时刻（最多 64 项）。不附带账号标识、身份或错误详情。旧接收端忽略字段并保留额度展示；新接收端在任一可读账号缺失或无法解析该信息、或仍含旧版仅标签分池窗时，沿用原代表账号选路。默认模型及没有目标模型额度证据时仍沿用原处理。无需新通道、往返或存量插件迁移。

## Lead 所在电脑的独立 Worker 对话目录

- Desktop 在 `maker:get-capabilities` 新增可选布尔位 `supportsOrcaWorkerDialogue: true`；只有同时明确支持 Worker 项目设置与此能力的被控端才展示「对话」选项。Node Host 不声明。现有入口范围（已有 Lead、非 SSH、非共享任务访客、非分离侧栏）不扩大。
- `maker:worker:create` 与 `maker:session:enable-orca` 增加可选 `workerDialogue?: true`。仅真值表示要求在 Lead 所在电脑生成独立的受管对话目录（复用按会话 ID 分配目录的逻辑），拒绝与 `workingDir`、`projectPath`、`worktree` 或 `executionDeviceId` 同时出现。省略字段仍继承 Lead 实际目录及原有 workspaceKind；远程运行设备的对话逻辑不变。
- 老被控端会静默丢弃未知字段，可能误在 Lead 的项目中创建，因此新版控制端在显式选择对话时须在提交前通过既有能力读取重新确认 `supportsOrcaWorkerDialogue === true`；读失败、缺失、为 false 或异型均拒绝本次操作，不剥字段重试、不回退。此读取与已有项目、模型组能力检查合并；默认继承不额外读取。旧桌面与手机不发送该字段，行为不变；自建中转原样透传，无新 channel 或 frame。

## 卡片点击的处理中状态

- 插件按钮的处理中文字、`card-action` 的 `clickId`、插件回执 `card-action-ack` 与远端 `plugin-card-pending` 读取均为可选追加，旧端按原规则短暂锁定。约定见[卡片点击的处理中状态](protocol-compatibility/plugin-card-pending.md)。

## 跨设备查看与编辑普通任务记忆（`maker-memory` Remote Resource）

- Desktop 与 Node Host 复用既有 `maker:remote-resources:invoke` 通道，新增隐藏集合 `maker-memory`（`resourceKind: 'memory'`、`placement: 'hidden'`），提供 `scopes`、`list`、`read`、`update`、`delete` 动作；不新增 Device Link 通道，自建中转按原通道透传。
- `read` 支持传入 `{ scopeKey, filename }` 或按回执定位 `{ scope?: 'user' | 'project', task?: { workingDir, remoteHostId? }, filename }`，由执行端校验账号边界、profile hold 与允许的范围清单后返回 `{ ok: true, value }` 或业务错误封套 `{ ok: false, code, message }`（保留 `NOT_FOUND` 与 `PRECONDITION_FAILED` / `bot-memory-changed` 并发冲突语义）。
- 仅开放给同账号已授权控制端与手机端；共享任务访客（`isSharedTaskPeer`）在设备互联派发层和 Provider 入口均被拒绝。旧被控端未注册 `maker-memory` 集合时，`invoke` 在传输层返回 `NOT_FOUND` / `UNSUPPORTED_CAPABILITY`，新控制端与手机端据此展示升级提示而非崩溃；旧控制端忽略 `placement: 'hidden'` 的未知集合，行为不变。

## 跨设备草稿同步与零重复上传

- 同账号 Device Link 开放 `maker:composer-draft:get`、`maker:composer-draft:list`、`maker:composer-draft:mutate`（超时覆盖 30s），推送事件 `maker:composer-draft:changed` 归属 `sessions` 主题；严格拒绝跨账号 scoped peer 与共享任务访客。
- 写操作采用细粒度语义（`setText` / `addAttachment` / `removeAttachment` / `clear` / `importLegacy`）与宿主单调 `revision`：图片与 ≤ 20 MiB 非图片文件可在草稿阶段以 `remoteRef`（`oss-attachment://` 或 `peer-attachment://`）预上传并在目标电脑落盘为 `cindy-media://blobs/` 或受控 `chat-attachments/drafts/`；> 20 MiB 非图片文件留在本地直到发送。
- 真实发送时若附件已落盘于目标电脑（Desktop 侧标记仅本地使用的 `remoteMaterializedOnTarget` 并在出站剥离，Mobile 侧直接携带目标 `cindy-media://` 或 `stagedPath`），出站跳过二次上传。旧宿主返回 `CHANNEL_NOT_ALLOWED` 时控制端静默降级为纯本地草稿持久化，不影响发送与既有协议；无新 relay frame 或数据库迁移。
- 图片草稿附件（`ComposerDraftAttachment` / `ComposerDraftAttachmentInput`）追加可选字段 `annotationStrokes`（含画笔、文字与 `crop` 裁剪标记，总序列化上限 512 KiB）与 `annotationImageSize`，仅对未烧录的图片附件生效并随 `composer-drafts.json` 持久化；已落盘于目标电脑的远端图片在增改或清除标注时，通过仅本地的 `remoteMaterializedOnTarget: true` 标记复用目标 `mediaUrl` 发送轻量 `addAttachment`（出站剥离标记且不重传图片字节）。旧宿主自动忽略新字段并在回包中省略标注，控制端把省略视为未存下，保留本地内存标注，并按“单张图片的当前标注 + peer 代次”记录，同一版标注在 15 分钟内不再重复发送，其他图片与后续修改不受影响，图片写入的先后以宿主 `revision` 为准，较早的回包不改已同步状态；超时的写入可能晚到，控制端只在本地内存记住发出时间与标注内容，宿主把请求的 `updatedAt` 存为附件 `addedAt` 并随推送带回，两者都吻合才认作自己的旧写入，此时保留本机标注并补发，不新增协议字段，旧控制端读取含新字段的草稿时同样忽略未知字段。
- 网页批注草稿（`ComposerDraftRecord.browserComments`）作为可选字段随本机 `composer-drafts.json` 持久化（单草稿上限 50 条、总序列化上限 512 KiB；页面辅助字段 `pageUrl` / `editableText` / `styleChanges` 单值上限 32 KiB、`provenance` 单值上限 8 KiB、选择器上限 4 KiB，写入端对超长辅助字段做截断或省略超长 `editableText`，不截断用户评论且单条超限不阻断同草稿其余批注落盘），截图仅引用既有 `cindy-media://blobs/` 地址而不写入内联图片字节；写操作新增仅本机允许的 `setBrowserComments`（远端调用返回 `PERMISSION_DENIED`），变更广播一律沿用既有 `addAttachment` 操作码（含删空最后一条批注、`draft: null` 场景，以保持旧端与移动端版本游标兼容并避免触发最后一个普通附件被删的清理分支）。远端出口（Desktop 主进程与 Host 的远端 `get` / `list` / `mutate` 响应及经 `forwardPush` 发往远端的 `maker:composer-draft:changed` 推送）一律剥离 `browserComments`，仅含批注的草稿对远端投影为 `null`（`list` 中省略），本机窗口及 Host 到本机桌面窗口的推送照旧接收完整内容。远端调用发起 `clear`（`sent` / `manual`）时仅清空正文与附件并保留本机网页批注，仍向远端返回 `{ applied, draft: null, revision, clearedAt }` 确认清空并保留 `clearedRevision` / `clearedAt` 墓碑以拒绝晚到的旧正文写入；远程任务/远程新任务草稿收到远端清空事件时同样保留本机控制端内存中的未发送批注，仅在本机发送或丢弃时清空；`deleted` 与本机 `clear` 照旧连同批注一起清空并推进批注清空游标以拒绝晚到的旧批注写入。跨设备同步暂不同步网页批注，控制端不对远端目标发送 `setBrowserComments` 也不上传批注截图；旧端读取含 `browserComments` 的本地草稿记录时直接忽略未知字段，截图文件缺失时按无图降级而不阻塞正文与其他附件。
- Desktop 输入框在输入法组字期间及组字结束后的短暂落定窗口内不外传未选字的拼音等中间态：这段时间到了草稿同步时机只发组字开始前已落定的文字，正在组字的正文也不被其他设备的回包或清空覆盖；落定后按原有的保存节奏同步最终文字（选定后文字未变且无待发保存时立即补发一次），不增加 `setText` 次数；页面关闭时先于其他待发保存把组字中的正文强制落盘，避免丢稿。

## 同账号 Harness 只读状态

- 被控端在同账号 `link-accept.capabilities` 追加 `agent-status-binary-only-v1`，表示 `maker:agent:status` 的 `[agentKind, { binaryOnly: true }]` 走只读主体：只读二进制路径，不查认证、不做恢复写。Node Host 声明该位；Desktop 的状态主体已支持该参数，但同账号入站路径未经验证，暂不声明。
- Node 映射仅在第二参数显式为 `{ binaryOnly: true }` 时向 `/api/agents/status` 转交 `binaryOnly: true`；旧调用、缺参或异型参数照旧取得完整状态。旧 Node 会丢弃该参数，因此控制端只认能力位，不凭 relay `hello-ack` 放行。
- 控制端按目标 peer、连接与链路代次保存声明；旧端、缺位、异型或未知版本都视为未知，不发状态查询。无新通道、无新 frame，relay 原样透传。

## 任务轮次的实时状态归属

- `maker:event` 的前台 `status`、`done`、`error` 事件在事件根上追加可选字段 `hostTurn: { runtime: string; seq: number }`。`runtime` 是宿主由内部会话实例派生的不透明标识（1–64 位 URL 安全字符），不外露原值，会话实例重建后改变；`seq` 是该实例内单调递增的轮次代次（正整数）。字段在 `redactEventForRenderer` 边界标注，Desktop 与 Node Host 共用该边界；后台事件、无轮次代次的事件及宿主合成事件不带该字段。自建中转按原通道透传。
- 客户端用 `@cindy/maker-shared` 的 `createHostTurnTracker` 判断，只看这三类事件上的字段：同一 `runtime` 内按 `seq` 排序，较小的是旧轮次，其读数、结束与错误一律忽略，不改变运行状态，不推进活动时间，也不修改未指明轮次的计划卡片；较大的是新轮次，清零 token 用量与生成速度，可直接打开运行状态。客户端仍认为上一轮在运行（漏收结束）时重新计时，否则保留已有起始时间；流式回复与子任务卡片只在确实收到上一轮结束时才按轮次开始收尾，漏收时保持原样，以免误收新轮次先到的内容。`runtime` 变化时只有运行中的 `status` 才切换，之后该任务最近 64 个旧 `runtime` 的事件按旧轮次处理；其余无法排序的事件按原规则处理。同一轮次结束后补发的最终用量照常接收。
- `seq` 按发送计数：Claude Code 未经发送自行唤醒的轮次沿用上一次发送的 `seq`，客户端对它按原规则识别轮次开始。
- 旧宿主不发送该字段，事件按原规则处理；旧客户端忽略未知字段。手机端已接入；桌面端作为远程控制端暂未使用该字段。不新增通道、往返或中转帧。

## Agent-Net 中转连接先连后断

- 客户端建立中转 WebSocket 时在升级请求追加可选头 `x-agent-net-instance`：每个 `AgentNetSocket` 实例随机生成的 16 字节 base64url，重连时不变。它声明客户端认识控制帧 `{"type":"reconnect"}`，也让服务端识别同一客户端的前后两条连接；不是凭据，不写日志。
- 官方中转副本退出前向带此头的连接发送 `reconnect`。客户端保留当前连接，另建一条，收到新 `hello` 后切换；旧连接再接收 1 秒在途数据报后关闭。切换不触发 `onRelayClosed`、`onRelayReplaced`、`onRelayConnected`，也不重置端到端会话。两次切换至少间隔 1 秒，建连失败时在旧连接仍可用期间每秒重试。
- 切换中旧连接先断开时按普通断线上报，正在建立的连接即作为重连；此时的 `4409` 来自尚不支持并存的服务端，不计为身份冲突。等待期间打开的会话会等这条连接就绪。
- `4401`、`4403`、`4408`、`4410` 的处理不变；切换后仍在收尾的旧连接收到撤权或访客授权到期时，同样立即结束整个会话并关闭新连接，只上报一次。桌面端由主进程持有网络连接、Worker 运行连接状态机，切换期间并存的连接断开时由状态机决定是否上报：替换连接未就绪就失败或被拒不上报，两条连接同时失去授权只上报一次。服务端在新连接还没用上就断开时会让设备回到旧连接，客户端继续使用旧连接并重试。
- 旧客户端不带此头，服务端不会向其发送 `reconnect`（旧客户端会把未知控制帧当作协议错误），仍以 `1012` 重连。旧服务端和自建中转忽略此头，新客户端行为不变。两端可按任意顺序发布。

## Agent-Net 媒体直传加速备选路线

- `media-direct-v1` 的直传签发响应（创建 `POST /api/agent-net/media` 返回 `{ id, chunkBytes, transfer?, preferAccelerate? }`、上传 `POST /api/agent-net/media/:id/upload` 返回 `{ request, accelerate?, preferAccelerate? }`，下载 `GET /api/agent-net/media/:id` 带 `x-agent-net-media-transfer: direct-v1` 返回 `{ transfer, size, request, accelerate?, preferAccelerate? }`）追加可选 append-only 字段 `accelerate?: DirectMediaRequest`（结构与 `request` 同源，由服务端用 OSS 传输加速域名独立签名）与 `preferAccelerate?: true`（服务端按客户端出口 IP 国家与 OSS 桶区域是否跨区给出的初始路由提示，仅在具备加速通道且跨区时返回，不参与鉴权、限流或计费）。
- 旧客户端仅读取 `request` 自动忽略 `accelerate` 与 `preferAccelerate`；旧服务端不返回 `accelerate` 时新客户端沿用单地址直传与中转降级，未返回 `preferAccelerate` 时继续走原客户端首包探测/竞速逻辑；`accelerate` 校验非法、与 `request.url` 相同或 `method` 不一致时客户端静默忽略 `accelerate` 与 `preferAccelerate`，不阻断 `request`。自建中转 `RelayDirectMedia` 追加可选 `appendAccelerate` / `readAccelerate` 钩子，`RelayOptions` 追加可选 `preferMediaAccelerate` 钩子，缺省保持原单地址与无提示响应。
- 新客户端（Desktop/Host `AgentNetClient` 与 Mobile `PortableAgentNetClient` 共用 `DirectMediaRouteState`）在存在 `accelerate` 时：若服务端提示 `preferAccelerate: true` 且加速通道未被本地抑制，上传跳过 1 MiB 首块探测、下载 0ms 直走 `accelerate`（但不会仅因服务端提示把状态永久钉死，同区或关闭海外代理后下一次即回源站）；否则下载首读在普通直传 1.5s 无响应头或失败时并行竞速 `accelerate`，上传首块未校准时探测 1 MiB 并在普通直传超时/出错或低速（< 128 KiB/s）时经 `/commit` 对齐写入位置后切 `accelerate`，实测胜出后记忆 30 分钟。任意直走 `accelerate` 失败、403 或中途停滞时立即回退主源站并抑制加速 30 分钟（覆盖持续的 `preferAccelerate` 提示），在 `networkChanged` / `resetMediaRoutes` 时清空全部偏好与抑制；双直传均不可达仍按原链路降级到 Agent-Net 服务端中转。

### 本机 Host 的插件名册通知

Host 在 `/control/attachment` 声明 `ghosts-roster-sync`。客户端提交插件变更后，经受信回环 POST `/api/ghosts/roster-changed`，携带当前数据所有者和代次。Host 按盘上的安装回执重新加载。旧客户端继续使用原有通道。新客户端连接旧 Host 时保留待通知记录，旧 Host 在启动时扫描安装目录；Desktop 在客户端模式下始终由 Host 拉起常驻插件。

安装事务尚未结算时，Host 可返回 HTTP 202 和 `{ deferred: true, updating: true }`。Desktop 保留待通知记录，5 秒后用当前连接重试。只返回 `deferred` 的持有状态仍按原重连流程补发。

### 本机插件交接目录

`ghosts:handoff-folder` v1 仅向可信本机窗口确认当前列表的物理目录。Desktop 列举时记录目录身份与原窗口回执；Host 核对当前账号、安装和目录后，Desktop 在原生派发前复核回执，使用列举时的路径。连接旧 Host、两个 profile 指向不同物理根或无法确认时，窗口保留已读取的文件，禁用打开目录。列表清理和删除仍由 Desktop 执行。

### 本机 SSH 密钥生成与加载

`maker:remote-ssh:generate-key` 与 `maker:remote-ssh:add-key-to-agent` 在客户端模式下由 Desktop 原窗口执行，Host 只签发操作标识。Desktop 依次发送 `offer`、`begin`、`settle`：`begin` 在原生写入前核对当前账号、写者租约和 hold 代次，`settle` 结清这次操作。渲染端的调用和返回保持不变，也不能传入步骤参数。同一个标识只能开始一次、结清一次。回执丢失时 Desktop 报告结果未知，不会重做。旧 Desktop 维持原状：客户端模式下这两项不可用，独立模式照旧在本地执行。Host 不提供这两条通道时，新 Desktop 直接拒绝，不改由本地写入。口令、选定的文件和 SSH agent 都留在 Desktop，不发给 Host。

### 本机 SSH 主机增删改

`maker:remote-ssh:add`、`maker:remote-ssh:update` 与 `maker:remote-ssh:remove` 在客户端模式下由 Host 写入 `~/.ssh/config`、Cindy 受管配置和主机偏好，入参与返回沿用 Desktop 原通道。Desktop 与 Host 写 `~/.ssh` 时都持有同一把 `~/.cindy/.locks/ssh-directory-writer.lock`：Desktop 增删改主机、钉选和改名设备主机都在锁内完成；Host 拿不到锁时返回 `SSH_CONFIG_CONCURRENT_MODIFICATION`，不做部分写入，同一 profile 上有存活的独立 Desktop 时拒绝写入。只有带发布版本和提交的打包版 Host 开放这三条通道：打包版 Host 只接受同一发布的 Desktop 附着，附着的 Desktop 一定按这把锁写入，并登记在 `host-client-singleton` 下。开发版或未打包的 Host 返回 `UNSUPPORTED_CAPABILITY`，与此前客户端模式下的不可用一致。未附着的旧 Desktop 或使用其他 profile 根的 Desktop 不持这把锁，仍可能与 Host 并发写 `~/.ssh`。

### 设备主机读取与 Codex 登录同步

`ssh-device-hosts:request` 仍由 Desktop 的设备钉选控制器处理，入参与返回不变。`read` 与 `restore` 在 `~/.cindy/.locks/ssh-directory-writer.lock` 内执行，与 Host 写 `~/.ssh` 互斥：锁被占用超过 12 秒时返回 `SSH_CONFIG_CONCURRENT_MODIFICATION`，无法创建锁时返回 `SSH_CONFIG_IO_FAILED`，两种情况都不读写设备记录。

`maker:remote-ssh:sync-codex-auth` 在客户端模式下由 Host 执行：读取本机 Codex 登录，经原 SSH 连接写入远端。推送前复核 hold、owner 和原窗口；推送发出后的回包按已提交写入交付。远程主机上有进行中的轮次时，Host 不中断它，返回 `daemonRestart: { ok: true, deferred: true }`，轮次结束后再重启远端 Codex 服务；没有轮次时立即重启。尚未开始的重复重启合并为一次。`deferred` 是新增的可选字段，界面据此提示「将在当前任务结束后生效」，不认识它的旧界面按「已同步」提示。Desktop 本地通道仍立即重启，不返回该字段。Host 尚未接管 SSH 运行时时返回 `UNSUPPORTED_CAPABILITY`。

## 远程插件预览的同源跳转

`preview:fetch` 可在跟随同源跳转后附带 `redirectedUrl`。桌面控制端再次校验来源，并把跳转映射到本机预览地址，使页面和样式的相对路径按最终地址解析。旧控制端忽略该字段，旧被控端省略字段时维持原资源响应。请求权限、跳转上限和跨源限制沿用现有规则。

手机在首块请求可附加 `revalidate`、`acceptGzip` 和已有原始内容的 `ifSha256`。电脑复核当前页面与同源权限、重读本地资源后，才可返回 `notModified`、`sha256`、`transferSize` 或 `encoding: gzip`。分块按传输字节偏移，每块仍为 48 KiB，后续请求携带同一 revision。手机只在声明长度时并发取后续块，最多同时读取三块。解压仍受单文件 8 MiB 限制。旧电脑忽略附加参数，手机沿用串行分块。旧手机未声明压缩时只返回原文。中转帧和插件许可保持不变。

## 插件交互视图代码包

- 执行端在同账号建链回执追加 `view-package-v1`。查看端仅在收到此能力且自身可以挂载代码包时，才在既有 `maker:mcp-apps:v1` 的 `open` 或 `open-session` 请求追加 `viewPackage: 1`。旧端、缺能力和未开启时沿用原请求与 `MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY` 提示；单文件和自定义 MCP 沿用原文档格式。
- 代码包文档的入口由 `viewPackage` 描述（`format: 'tar+gzip'`、`ticket`、`entry`、`size`、`sha256`、`installSha256`）。`html` 为空，入口字节在包中。每次 `package-read` 携带 `viewId`、`ticket` 和按 64 KiB 对齐的 `offset`，返回 `offset` 和 Base64 数据 `data`；末块可短于 64 KiB。压缩后最多 4 MiB，包中文件最多 512 个、单个 4 MiB、总计 8 MiB。`package-ready` 使用同一 View 和票据复核挂载许可并释放宿主的临时包，缓存命中也复核。关闭沿用 `teardown` / `cancel-open`。
- 票据仅绑定已授权的设备、任务和文档代次，60 秒失效。每次取块校验当前来源及批准版本，延迟发送继续复核，块结果不进完成缓存。只有验证整个包和接到挂载许可才可提供文件。远端的后台线程、WASM 执行和本机文件访问能力维持原边界。同账号中转保留既有通道及帧格式。由 remote daemon 代理的连接沿用原提示。
- 执行端同一时间只处理并发送一个数据块，待当前块交付或超时后按查看设备轮转。双方把包块作为低优先级业务，发送前检查 socket 和前台积压，拥堵时带抖动退避。查看端在一次 15 秒的整包预算内，仅对 `BACKPRESSURE` 或读超时补试一次同一块。Agent-Net 自管会话不宣告代码包能力，换至该链路后，带旧能力的打开请求按普通打开处理，取块和挂载复核返回 `MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY`。旧端、授权失败及其余交互视图操作沿用原行为。
- Desktop 查看端只在开关开启且建链回执声明 `view-package-v1` 时协商代码包。校验完整包后按执行设备、安装版本、入口及摘要复用内存缓存，并为每个 View 单独请求挂载许可。每个 View 沿用独立来源和既有帧校验；关闭、断链或宿主拒绝后不再提供该 View 的文件。原有单文件请求和未协商时的提示沿用旧行为。
- 手机查看端仅在实验开关开启、现有原生文件清单接口可用并且链路协商成功时声明代码包支持。包块、校验与每个 View 的挂载复核沿用电脑端流程。手机在私有缓存为每个 View 生成独立文件清单，保留原路径，关闭或链路失效后停止服务。旧原生端不协商代码包，插件视图提示在电脑上打开。

## 交互视图页面复用

- 沿用 `maker:mcp-apps:v1`，不新增 channel 或建链能力。查看端打开卡片时，可在 `open` 请求追加 `htmlCacheHashes`，列出本次运行中从同一执行设备收到的页面 HTML 的 SHA-256（小写十六进制，最多 8 个）。`open-session` 为严格校验，不追加该字段。
- 执行端仍先完成授权、来源和 CSP 校验并读取当前页面。摘要命中时返回 `htmlRef` 且 `html` 为空，未命中时返回完整 `html`。CSP、权限、View 身份和 SDK 每次都按当前状态返回，不随页面复用。本机打开和代码包文档不使用该字段。
- 查看端自行计算收到内容的摘要，按账号和执行设备隔离，只在内存中保留，最多 8 个页面、合计 4 Mi 字符，短于 16 Ki 字符的页面不保留。引用无法对应时关闭该 View，不带摘要重新打开一次；仍无法对应则报 `MCP_APP_INVALID_DOCUMENT`。
- 旧执行端的 `open` 校验会丢弃未知字段并返回完整页面；旧查看端不发送该字段，行为不变。两端都更新后才减少重复传输。

## 插件交互视图远程文件

- 沿用 `maker:mcp-apps:v1`，不新增 channel 或建链能力。同账号查看端仅在插件卡片的 `open` 请求追加 `files: 1`；旧执行端的 `open` 校验会丢弃未知字段，按原样返回 `MCP_APP_FILES_LOCAL_ONLY`。`open-session` 为严格校验，不追加该字段。
- 新执行端仅在同账号、插件卡片、调用方已声明 `files: 1` 且本机具备插件文件读取能力时，为该 View 建立文件授权并在文档上返回 `files: 1`。`resource_link` 的 `_meta["cindy/file"].url` 与本机同格式：`cindy-mcp-app://<viewId>-view/__cindy/files/<token>`；CSP 的 `connect-src` 追加 `'self' data:`。
- `file-read` 携带 `viewId`、`token` 和按 192 KiB 对齐的 `offset`，返回 `{ offset, size, mimeType, data }`，`data` 为该块 Base64，末块可短于 192 KiB。每次读取都按设备、任务、owner、View 与插件实例复核授权；非同账号调用返回 `MCP_APP_OWNER_ONLY`，块结果不进执行端完成缓存，查看端以 `noResultCache` 发送。
- remote daemon 代理的连接会去掉 `files` 并拒绝 `file-read`，保持原提示。旧查看端不发送 `files: 1`，行为不变；新查看端连接旧执行端时收不到 `files: 1`，沿用原提示。

## Android 16 实时更新（Live Updates）与进行中任务摘要

- `HostTaskActivity`（`PUT /api/device-link/task-activity` 与前台 `agent-island:task-activity` 快照）追加可选字段 `ongoingSelected?: { sessionId: string; title: string; status: 'attention' | 'running' } | null`。仅在存在未读终态同时仍有运行中任务（`waitingCount === 0 && unreadCount > 0 && runningCount > 0`）时由 Desktop 与 Node Host 附带，用于 Android 16 仅展示进行中任务的 Live Updates 指向真实运行中的任务。旧宿主不发该字段时，服务端与手机端在 `runningCount > 0` 下自然回退为通用运行中摘要；旧服务端忽略该未知字段。
- `PUT /api/device-link/live-activity` 追加可选字段 `platform?: 'ios' | 'android'`（缺省视为 `'ios'`，旧 iOS 端不变）。Android 16+ 端传 `platform: 'android'`、`fcmToken`（nullable）、`directStream`（布尔）与 `active`（布尔）；服务端经 FCM data-only（`category: 'live-activity'`）与 `/api/device-link/push-stream?liveActivity=1` 的独立 `event: live-activity` 仅推送进行中状态（`attention` / `running`）及 `event: 'end'` 收起信号。未带 `liveActivity=1` 的旧 Android 客户端不接收该 SSE 事件，不改变原有 `notification` 流与游标语义。

## 远程决策模型（`maker:remote-agent:v1` 的 `decisions`）

- 沿用 `maker:remote-agent:v1` 通道与版本，不新增 channel 或 relay frame，自建中转原样透传。
- 执行端在 `caps` 追加可选字段 `decisions: true` 表示支持 `{ op: 'decisions', action: 'list' | 'start' | 'read' | 'release' }`。旧端缺位时控制端不发送远程列表与执行请求；调用方显式指定远程模型且目标端未声明 `decisions: true` 时在发出前拒绝。
- 同账号与共享供应商均复用既有 `providerAccess` 与成员预算校验；共享访客列表隐藏执行端内部供应商名称，实际消耗（含失败尝试与组转发）按访客成员计入共享用量账本。供应商组转发沿用 `groupRelay` 与 `reshare` 授权校验，为每个访客派生独立 `requestId` 并在 `start` / `read` / `release` 上统一携带 `relay` 隔离作业、回收中转用量。
- 插件 `cindy-request` 的 `list_models(api: 'decisions')` 仅在显式传入 `includeRemote: true` 时追加 `source: 'remote'` 条目（带 `agentDeviceId`、`deviceName`、`shared`），避免不认识 `agentDeviceId` 的旧插件误将远程模型发往本机同名供应商。
- 决策列表追加 `execution_mode` 和 `capabilities`。旧宿主缺字段时控制端按纯文本模拟处理。新控制端仅在选中远端已声明支持原生决策的模型时给 `start` 追加 `executionMode: 'native'`。宿主重新核对实际路由类型，组中转只选择支持原生决策的成员。缺该字段时仍使用旧请求的题数和体积上限。
- 原生请求最多 400 题，题目 JSON 上限继续为 65536 字符，`state` 上限为 768 KiB。控制端按现有权限读取并缩放图片，宿主只接受内嵌 PNG 或 JPEG 并重新校验。成功的原生结果可追加 `nativeUsage`，老客户端忽略此字段，既有 `usage` 仍用于主机和共享预算归因。

## 远程辅助模型（`maker:remote-agent:v1` 的 `utility-text`）

- 沿用 `maker:remote-agent:v1` 通道与版本，不新增 channel 或 relay frame，自建中转原样透传。
- 执行端在 `caps` 追加可选字段 `utilityText: true`，表示支持 `{ op: 'utility-text', action: 'list' | 'start' | 'read' | 'release' }`。旧端缺位时，控制端不列出它的模型，也不发出提示词；已保存的选择按不可用处理，继续尝试下一个辅助模型。
- `start` 携带 `providerId`、`agentKind`、`model`、`prompt`，可选 `systemPrompt`、`responseInstructions`、`maxTokens`、`timeoutMs`、`reasoningEffort`、`disableReasoning`。`prompt` 上限 200000 字符，两段指令各 32768 字符，`timeoutMs` 上限 60 秒。结果一次返回，不做流式。
- 执行端每次都按自己当前的可见模型、停用设置与凭证重新核对，不信任控制端给出的模型。授权、成员预算、供应商组转发、作业隔离与用量归因和 `decisions` 共用同一套实现。共享访客看不到执行端内部的供应商名称；Cindy AI 不经此通道提供。
- 失败只回传原因代码、HTTP 状态和是否额度耗尽，不回传上游原文。
- 目前由 Desktop 提供和使用，Node Host 不声明 `utilityText`。

## Worktree 仓库声明式稀疏检出配置

- 同账号 Device Link 与本机 Host IPC 新增只读通道 `worktree:list-sparse-profiles`（入参 `{ baseRepo }`，返回 `{ profiles: Array<{ id, label?, summary?, pathCount }>, defaultProfile? }`），用于读取仓库根目录 `.cindy/worktree-profiles.json`（支持内联 `profiles` 或仓内相对路径 `profiles_file` 委托，严格校验路径不出仓）声明的 cone 模式稀疏检出档位；仓库无配置文件时返回空数组。
- `worktree:create` 请求追加可选字段 `sparseProfile?: string`（匹配 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`），`WorktreeMeta` 追加可选字段 `sparseProfile?: string`。选中档位时，被控端跳过 Multibox 整仓克隆，改用 `git worktree add --no-checkout` 加工作树级 `config.worktree`（`lfs.fetchinclude`、`lfs.fetchexclude` 与 `git sparse-checkout set --cone`）完成轻量检出，不影响主仓库与其他工作树。
- Agent 查询沿用同账号 Device Link 的 `worktree:list-sparse-profiles`。仅传 `includeDetails: true` 时，Desktop 和 Node Host 按创建规则定位基础仓库，返回的档位追加规范化目录 `sparsePaths` 和跳过 LFS smudge 的标志 `skipLfsSmudge`。旧端可只回摘要，缺少详情代表未知。原 UI 请求及本机 Host IPC 合同不变。工具 `list_worktree_sparse_profiles` 将详情映射为 `sparse_paths` 和 `skip_lfs_smudge`，跨电脑必须传目标仓库的 `repo_dir`。
- `send_to_session` 仅在新建且 `use_worktree=true` 时接受 `sparse_profile`。远程创建先探测 `task-action-capability`，只有 `ordinaryCreateSparseProfile: 1` 才发送 `create.sparseProfile` 并将其纳入创建授权回执，否则在写入前返回 `REMOTE_UNSUPPORTED`。目标端校验 ID 和仓库配置，找不到档位返回 `WORKTREE_UNAVAILABLE`。回包 `worktreeSparseProfile` 对应工具的 `worktree_sparse_profile`，准备中表示已选定，完成时来自工作树元数据。创建后回执不匹配时按结果未知处理，禁止自动重发。
- `create_task_worktree` 与 `send_to_session` 省略档位时，新建工作树仍完整检出。仓库的 `default_profile` 仅作推荐，不保留特殊 ID。前者已绑定工作树时返回实际 `sparse_profile`，显式选择与已有工作树不符则拒绝复用。
- 旧被控端未注册 `worktree:list-sparse-profiles` 时，新控制端静默降级为空列表、不展示档位选择器、也不在 `worktree:create` 上附带 `sparseProfile`；旧控制端不发送 `sparseProfile` 时，新宿主照旧执行完整检出。自建中转（`@cindy/device-link-relay`）经原通道透传，无需修改中转帧格式。

## 超大群消息已读名单（关键相关人）

- `GET /conversations/:room/messages/:messageId/readers` 对主群消息、话题模式首帖、话题（Thread）首帖与话题回复统一生效：在 `listed: false`（超过大群人数上限）时追加可选 append-only 字段 `relevant?: { readers: Array<{ actorId: string; readAt: string | null }>; unread: Array<{ actorId: string }>; truncated?: boolean }`。服务端按消息所属读位（主群与首帖按 `thread_key = 'main'`，话题回复按 `thread_key = threadRootId.toLowerCase()`）结合消息显式 `@` 对象（不含 `@所有人` / `@所有伙伴`）、参与对象（引用原作者、话题首帖作者与近期话题发言者）及群管理（群主 / 管理员）取并集去重（排除消息作者本人与无读资格成员）并返回已读与未读分组；小群（`listed: true`）行为不变，外层 `othersRead` 与单/双勾回执逻辑不变。
- 滚动兼容：`listed: false`、`readers: []`、`readCount`、`eligibleCount` 保持原样，Host IPC `maker:chat-server:readers` 响应同步声明可选 `relevant` 字段。旧客户端的 Zod schema 忽略未知字段，继续展示「已读 N/总人数 + 群成员太多」；新客户端连接未返回 `relevant` 的旧服务端（或 `409 GROUP_TOO_LARGE`）时自动回退至同一提示，不增加额外 HTTP 请求或中转帧。


## Agent-Net 供应商分享按账号查成员身份

- 官方 Agent-Net 服务在 `/api/agent-net/info` 的 `features` 追加 `provider-share-memberships-v1`，并新增 `GET /api/agent-net/sharing/provider-shares/memberships`，返回 `{ memberships: Array<{ shareId, networkId, rootPublicKey }> }`（最多 512 项）。只列出调用账号在本服务上状态为 active 或 paused 的成员身份，以及分享所在网络。同账号的任一设备不需要加入哪个网络、也不需要开启 Agent-Net，就能查到分享在哪；之后照旧用该网络的 `/provider-shares/received` 与 `/transport` 接入。
- 鉴权使用独立的 `AgentNetAccount` 头：`{ deviceId, signingKey, card, proof }`。名片沿用 `audience: 'cindy-agent-net-sharing'`、`purpose: 'network-session'`，`nonce` 为 `sha256(sharingAccountPayload(deviceId, signingKey))`，签名前缀为 `cindy-agent-net/sharing-account/1`。它与 `AgentNetIdentity` 的网络会话前缀不同，两种凭证不能互相顶替。`proof` 绑定请求方法、路径与空请求体，并计入防重放。只信任本区和对区签发方，跨区账号沿用 `x:<region>:<sub>`。
- 新客户端只在服务端声明该能力时才调用。旧服务端没有这一能力，客户端保持现有发现方式，不报错、不重试。旧客户端不受影响。自建中转与私有分享不提供此接口，接入方式不变。客户端用 `providerShareMembershipsValid` 校验应答，未知字段一律忽略。
- 桌面端刷新收到的分享时，同时查询本区和对区的官方服务。查询成功后 5 分钟内不再查；失败时按退避重试，网络变化或唤醒后立即重试。查到的网络记为分享来源，与 `sharing-origins` 发现的来源合并。打开分享链接时如果服务端返回 `PROVIDER_SHARE_ALREADY_MEMBER`，桌面端也会记下该分享所在的网络。

## 队列改序锚点

- `maker:input:move` 沿用原通道与参数顺序，第四个参数 `opts` 追加可选 `beforeClientId` 或 `afterClientId`（二选一，非空且不含空白/控制字符，长度沿用 `sanitizeSourceMessageClientId` 上限），由 `@cindy/maker-shared/queue` 的 `QueueMoveAnchor` 声明，`queueMoveAnchor()` 按客户端当时的队列取被越过的相邻行（若相邻行 `clientId` 不满足上述格式则省略锚点，回退为按序号移动）。Desktop 主进程（`maker-ipc/register.ts`，供远控 Device Link 与主进程入口调用）与 Node Host HTTP 入口 `/api/input/move` 共用 `inputQueueEditCore.ts` 与 `AgentInputCoordinator.move`，按当前队列解析锚点并忽略 `targetIndex`；锚点已不在队列时，返回 `PRECONDITION_FAILED`（消息含 `QUEUE_MOVE_ANCHOR_STALE`）且不改序，两个字段同时出现或类型/格式不符返回 `INVALID_PARAMS`。因 Desktop 渲染层暂不发送锚点，Desktop `preload` / `ElectronAPI` 类型与本机 `MAKER_INPUT_EDIT_IPC` `v1` 合约路由（`moveLocal`）仍保持仅按序号移动且合约指纹不变，避免跨版本 Desktop 与本机 Node Host 的普通序号改序因指纹不匹配被拒绝（后续 Desktop 渲染层接入锚点时再协商扩展本机合约）。
- 新客户端仍发送当时正确的 `targetIndex`，旧宿主忽略锚点按序号移动；旧客户端不带锚点，新宿主照旧按序号移动。手机端上下移动以被越过的可见行为锚点，被拒时多一次投影读取刷新队列而不报错；Desktop 渲染层暂不发送。Node Host 收到 `opts` 后同时按 `expectedClearBoundaryMs` 校验，与 Desktop 一致。无新通道、relay 帧或数据库迁移。

## 排队消息单条暂停

- `maker:input:set-hold`（Node Host `/api/input/set-hold`）沿用原通道与参数顺序。新宿主上暂停只作用于该条：被暂停的消息留在原位不发送，其余消息照常按顺序派发（合并连发跳过被暂停行，`/compact` 不再等待被暂停行）；可同时暂停多条；删除被暂停行不再把暂停转给下一条；改序不再受暂停行限制。插话与合并仍拒绝被暂停行。
- 新宿主在队列非空时于输入投影追加可选 `queueHoldPerMessage: true`。`clientId` 为 `null` 时，第三个参数 `opts` 追加可选 `releaseClientId`（格式沿用 `sanitizeSourceMessageClientId`，由 `@cindy/maker-shared/queue` 的 `readQueueHoldReleaseTarget` 解析，不合规返回 `INVALID_PARAMS`）只恢复该条；缺省时恢复全部。
- 新客户端（Desktop 渲染层、手机）只在投影带 `queueHoldPerMessage` 时按单条展示并发送 `releaseClientId`；连到旧宿主时 Desktop 保持“从这条开始暂停”的展示并按整队恢复，手机不提供暂停入口，只把旧宿主的暂停行显示为已暂停。旧宿主忽略 `releaseClientId` 时退化为恢复全部，与其单停点语义一致。旧客户端连新宿主：旧 Desktop 仍按停点展示、按整队恢复；旧手机不读暂停字段。
- AI 工具 `release_queue_hold` / `release_session_queue_hold` 追加可选 `queued_message_id`，缺省恢复全部；`hold_queued_message` / `hold_session_queued_message` 改为单条暂停语义。`send_to_worker` 回执不再返回 `queue_held`（新消息不受其它暂停行阻挡），`get_worker_queue_status` 的 `queue_held` 仍表示队列里有暂停行。无新通道、relay 帧或数据库迁移。

## 同账号远控批量读取任务 PR 关联

- 同账号普通 device-link 通道开放既有 `git-context:pr-refs:list-all`（无参数，结果为 `SessionPrRef[] | null`，`null` 表示被控端未登录），按后台读取调度。共享任务访客与跨账号 scoped peer 仍拒绝。
- Desktop 被控端与 Host `git-worktree` 绑定对非本机调用均使用 `listRemoteListablePrRefs`，先按远程侧栏的任务范围查询再取前 2000 条：与 `local-db:sessions:list` 相同的任务来源与 Bot 条件、未删除、非草稿，并排除远端不可见的 Bot 会话；回包前按当前任务可见性复核，只留普通任务与可见 Bot 会话，可见性未就绪时拒绝。结果优先返回活跃任务（`status = 'active'` 排在 `archived` 之前），其后再按置顶、优先级、最近出现排序，序列化超过 1 MiB 时截去排在后面的条目。本机调用不变。Node Host 的 device-link 目前未挂载 `git-context:pr-refs:*`，对该通道仍返回 `CHANNEL_NOT_ALLOWED`。
- 旧被控端返回 `CHANNEL_NOT_ALLOWED`，控制端继续逐任务调用 `git-context:pr-refs:list`；旧控制端不调用新通道，行为不变。本次不改控制端，`git-context:pr-refs-changed` 仍不转发给远端。不新增通道、relay 帧或数据库迁移。

## 跨电脑 send_to_session 统一投递（`steerDelivery`）

- `DL_SESSION_HANDOFF_CHANNEL` 的 `task-action-capability` 追加可选能力位 `steerDelivery: 1`；Desktop 与 Node Host 共用 `sessionHandoffCore.ts`（`attemptHandoffSteer`）同时声明。
- 向已有任务发送时，handoff 请求追加可选 `delivery?: 'queue' | 'steer'`（缺省 `'queue'`；`action: 'create'` 拒绝 `delivery: 'steer'`）；响应的 `wakeKind` 追加 `'steered'`，并追加可选 `queuedMessageId` 与 `steerFallbackReason`（`'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN'`）。插话成功时两端释放任务动作租约/票据；未能插成（含静默轮次、插件回传续接、SSH/不支持同轮插话的引擎、输入边界忙或不确定状态）自动安全回退排队并返回 `steerFallbackReason`，被输入筛选拦截时返回 `PERMISSION_DENIED` 不回退排队。
- 新发起端检测到旧接收端缺 `steerDelivery: 1` 时，省略 `delivery` 字段沿用原排队投递，并在收到 `wakeKind: 'queued'` 时于回执补充 `steerFallbackReason: 'STEER_UNSUPPORTED'`；目标空闲直接启动时不附加回退原因。旧发起端不发送 `delivery`，新接收端保持原行为。无新通道、relay 帧或数据库迁移。
- `maker:list-active`（含 `summary: true, snapshotVersion: 2` 投影）在 Desktop 与 Node Host 同步追加可选安全摘要字段 `activityCurrentActionSummary`（由 `safeSessionActionSummary` 派生并经 tunnel 投影截断至 120 字符，不含提示词或工具参数），供跨电脑 `get_task_digest` 读取远程任务 `current_action_summary`。旧被控端省略该字段，旧控制端忽略未知字段；不新增通道、relay 帧或数据库迁移。

## 隐藏 Lead 跨电脑创建远端 Worker 继承隐藏状态

- `maker:orca:remote-worker:open` 请求追加可选 append-only 布尔字段 `hidden?: boolean`（仅在发起端 Lead 处于后台隐藏状态 `hidden_at != null` 时传 `true`；非布尔值返回 `INVALID_PARAMS`）。
- Desktop 与 Node Host 共用的 `createOrcaRemoteWorkerSessionOpener` 收到 `hidden: true` 时，为远端执行会话写入 `hidden_at`、更新 `sessionFlagRegistry` 并跳过 `broadcastSessionCreated`，避免隐藏任务的跨电脑 Worker 暴露到执行端侧栏、跨设备列表或移动端。
- 旧执行端解析器忽略未知字段并照旧创建远端任务（不报错）；旧发起端省略 `hidden` 时新执行端行为不变。不新增通道、能力位、relay 帧或数据库迁移。

## 手机端原子新建任务与快速入队回执

- 新增同账号 Device Link 交互通道 `maker:session:create-and-enqueue`（`CREATE_SESSION_AND_ENQUEUE_CHANNEL`），沿用 `maker:create-session` 同等的 `workingDir` 路径守卫与 SSH 目录解析；Desktop 与 Node Host 共用零 Electron 核心 `sessionCreateAndEnqueueCore.ts`，按 `(id, firstMessage.clientId)` 幂等在电脑本地一次完成会话检查、模型组解析、供应商登录态校验、worktree 异步准备（`handoffProvisioningHolder` 后台建库与落盘不阻塞回包）、建库与首条消息持久化入队，并返回 `{ status: 'accepted' | 'archived' | 'deleted', sessionId, workDir, agentKind, session, projection }`。
- 回执里 `session` 的时间字段与 `local-db:sessions:get` 一样是 ISO 字符串，不得直接返回数据库行。旧电脑端在立即启动运行时和重试命中已有任务时会返回数据库行：没有 `createdAt` / `updatedAt`，`userSendAt` 等是毫秒数。手机端写入列表前用 `withIsoSessionTimes` 转换，缺失的时间沿用本地乐观行；旧手机端连新电脑端时直接收到 ISO 时间。
- 旧被控端对该通道返回 `CHANNEL_NOT_ALLOWED` / `UNKNOWN_CHANNEL` / `UNSUPPORTED_CAPABILITY` 时，手机端按 `(deviceId, connectionEpoch)` 记录不支持并立即回退至既有分步新建流程，无感知降级；旧控制端不调用该通道，行为不变。
- 既有通道 `maker:input:enqueue` 在远控调用路径追加可选返回字段 `inputDeliveryVersion: 1` 与 `accepted: true`（仅增量扩展，旧控制端忽略未知字段）；对带 `durableDelivery: true` 的远控入队，电脑端在幂等落库后立即返回回执，将远端 OSS 附件二次物化、auto-title 资格预检与 Agent 唤醒后移至异步阶段。无 relay 帧变更或数据库迁移。

## 远程设置新增设置域（`gitSafetyMode`、`codexCompaction`）

- Desktop 被控端在远程设置的 `open` 响应与设置网页 `connect` 的 `domains` 中追加两个设置域：`gitSafetyMode`（`{ mode: 'off' | 'existing-git' | 'all-projects' }`，经 `git-safety` 设置段读写，与本机三档选择一致）和 `codexCompaction`（`{ serverEnabled: boolean }`，未自定义时读作 `true`，清除即恢复默认）。Node Host 仍不申报设置域。
- 旧控制端按自身已知设置域过滤，忽略新域，旧的布尔 `gitSafety` 域保留不变；新控制端连接旧被控端时，因对方未申报新域而不显示 Git 安全与 Codex 压缩，行为与之前一致。
- 远程「关于」页的自动更新策略不新增设置域，复用现有 `device-link:peer-app-update:v1` 的 `status` 与 `set-policy`；被控端未声明 `canManageAutoUpdate: true` 或为 Node Host 时不显示。
- 申报列表现为 60 个（含 2 个已退役域）。`cloudClientCapabilitiesSchema.domains` 与设置网页 `batchDomains` 上限均为 64，超过后经云端与设置网页路径的连接会被旧端拒绝（device-link 路径不限数量）；以后新增设置域前须先核对余量，必要时改为按需申报。

## 远程设置管理被控电脑的智能路由（`cloud:model-groups:v1`）

- 新增云端私有 device-link 通道 `cloud:model-groups:v1`（`CLOUD_MODEL_GROUPS_CHANNEL`），不进入 `packages/device-link` allowlist，只在被控端本机注册，和 `cloud:provider-settings:v1` 同一套门禁：入口校验调用方是当前账号拥有者（否则 `PERMISSION_DENIED`，换人后 `OWNER_CHANGED`），写入走 `runReportedRemoteChange` 维护闸门。
- 请求为 `{ op: 'read' }` 或 `{ op: 'save', ownerGeneration, revision, update }`。`read` 返回 `{ status: 'ready' | 'unreadable', ownerGeneration, revision, config, supportedOps }`，`config` 是被控端完整的智能路由配置（含隐藏的自动路由，控制端自行过滤显示），响应超过 512 KiB 时返回 `SETTINGS_RESPONSE_TOO_LARGE`；`save` 的 `update` 超过 384 KiB 时在写入前返回 `INVALID_PARAMS`，为保存后的完整配置（含自动路由与 `autoModelPriorities`）留出回包余量。`save` 的 `update` 与本机 `model-groups:set` 同一解析与校验（含 `sourceRouteEdits`），只在 `revision` 与被控端配置文件当前 HMAC 修订一致、拥有者代次未变时提交；修订不一致返回 `REVISION_CONFLICT`（已登记为 IPC 错误码），控制端只在这个错误码下重读一次、且仅在同一拥有者代次下重放本次修改；超时等结果不明的错误不重放，避免已落盘的修改被再次应用。其余错误原样上抛、未知错误统一为 `PRECONDITION_FAILED` 且不泄露细节。控制端丢弃在一次保存发出前开始、却在其后返回的读取结果。
- 实时选路与额度沿用已在 allowlist 的 `model-groups:resolve`（`dryRun`、`cachedQuota`、`passiveQuota`）；订阅账号额度沿用 `maker:subscription-accounts` 的只读 `read`。本机 `model-groups:set` 仍不对远程开放。
- Desktop 与 Node Host 都注册该通道：Host 经 `/api/model-groups/settings-read`、`/api/model-groups/settings-save` 复用桌面同一核心，`settings-save` 缺少非空 `revision` 时直接拒绝；`settings-read` 可在维护暂停期间读取，`settings-save` 被暂停拒绝。保存成功后两端都推送 `maker:provider:changed`，控制端据此重读。
- 旧被控端未注册通道，返回 `DEVICE_LINK_CHANNEL_NOT_ALLOWED`，新控制端视为不支持，不显示「智能路由」入口，不回退到其他写入路径；被控端返回 `unreadable` 或暂时读不到时同样不显示入口；旧控制端不调用该通道，行为不变。relay 不检查通道名，无 relay 帧、服务端或数据库迁移改动。
- 测试：`instance-runtime/__tests__/modelGroupsChannel.test.ts`（读写、修订冲突、拥有者变更、维护闸门、错误透传与隐藏），`model-groups/__tests__/store.test.ts`（按修订原子提交），`cloud-settings/__tests__/remoteModelGroupsStore.test.ts`（控制端重读重放与拥有者隔离），`cloud-settings/__tests__/remoteSmartRouting.test.tsx`（远程页打开路由、保存只写被控端；旧端不显示入口），Host `service.test.mjs`（维护暂停时拒绝保存）。

## 同账号远控端按需触发电脑模型自动刷新

- `REMOTE_INVOKE_ALLOWLIST` 与 `BACKGROUND_INVOKE_CHANNELS` 追加既有通道 `maker:provider:models-auto-refresh`；不进入分享访客白名单（`SHARE_LIGHTWEIGHT_INVOKE_CHANNELS`、`sharedTaskDispatch`、`providerShareDispatch`），且桌面 `providerHandlers` 仅对同账号 owner 控制端（`isDeviceLinkInvoke() && readDeviceLinkModelSelectionOrigin() === 'owner'`）放行，并由 `providerModelRefreshCore` 限定仅接受 `'model-selector-open'`，异步触发受 30 分钟冷却与 ETag 条件请求保护的刷新后立即返回 `{ ok: true }`，目录或供应商模型实际变化时经既有 `maker:provider:changed` 推送同步给控制端。
- 旧被控端或未挂载该通道的 Node Host 返回 `CHANNEL_NOT_ALLOWED` / `DEVICE_LINK_CHANNEL_NOT_ALLOWED` 时，手机端与远控桌面端按连接/设备静默缓存不支持状态并降级为既有只读拉取，不重试刷屏也不报错；旧控制端不调用该通道，行为不变。无新通道名、relay 帧或数据库迁移。

## 文件读取的编码标记（`notUtf8`）

- `file-browser:remote-op` 与 SSH 文件服务的 `readFile` 结果追加可选布尔字段 `notUtf8`，表示正文无法按 UTF-8 无损解码。编辑器据此只读打开；截断读取时，末尾不完整的字符不算。
- 旧控制端忽略该字段，保存时仍由被控端返回 `FILE_NOT_UTF8` 拒绝。旧被控端不返回该字段，新控制端在正文含 U+FFFD 时按只读处理，因此原本就含有该字符的文件此时也只读。SSH 主机随文件服务打包版本更新。

## 文件树的重新读取通知（`rescan`）

- 被控端的目录监听说不清哪个文件变了时，`maker:file-browser:event` 与 SSH 文件服务的 `fileTree` 事件发出 `{ type: 'rescan', relPath: '' }`，表示可能漏了改动。每个持续监听的目录每分钟最多一次，期间的通知合并成一次补发。
- 桌面控制端不因未知 `type` 丢弃事件，均按空 `relPath` 走既有刷新路径，但两个已发布版本的降级行为不同：
  - 早于 `f02dabf2c1` 的旧桌面控制端：`useFileTree` 将空 `relPath` 归到根目录并重读根目录（不重读已展开子目录）；`useFileContent` 仅处理 `add` / `change` / `unlink` 且要求 `event.relPath` 与当前打开文件精确相等，因此不会清缓存，也不会重读当前打开的文件。
  - 含 `f02dabf2c1` 及之后的桌面控制端：`useFileTree` 同样重读根目录（含指向根目录的目录符号链接别名，不重读其余已展开普通子目录）；`useFileContent` 不再过滤 `type`，遇到空 `relPath` 会清空该工作区文件内容缓存并静默重读当前打开的文件。
- 手机端对任意事件都重读当前目录。旧被控端不发送该事件，行为不变。SSH 主机随文件服务打包版本更新。

## 移动端视频兼容转码（`videoCompat`）与流式上传复用（`reusable`）

- `device-link:file-peer` 的 `open`、`device-link:media:fetch` 及 `file-browser:remote-op` 的 `exportFileStart` 均追加可选 append-only 字段 `videoCompat?: 'mp4'`；`device-link:media:fetch` 与 `exportFileStart` 另追加可选布尔字段 `reusable?: boolean`（`exportFileStart` 还接受可选 `skipCache?: boolean`，`exportFileStatus` 在完成态追加可选 `mimeType?: string`）。非 `'mp4'` 的 `videoCompat` 静默忽略并回退原文件，不拒绝请求。
- 被控端（Desktop）在收到 `videoCompat: 'mp4'` 且源文件为 `.webm` / `video/webm` 且体积 ≤ 256 MiB 时，经单飞按需转码为 faststart H.264/AAC `.mp4`（优先 `ffmpeg`，显式限定 `-protocol_whitelist file -f matroska,webm`；未安装时对 ≤ 64 MiB 源文件自动回退至 Electron 隐藏宿主进程 WebCodecs + 纯 TS WebM 解复用与 MP4 封装，结果以 `0o600` 写入用户私有临时目录 `os.tmpdir()/cindy-video-compat-<uid>-v1` 的受限 LRU 缓存，缓存键绑定源文件 `sourceVersion`），并统一返回兼容 MP4 的 `size`、`mimeType: 'video/mp4'` 与与 `fileVersion` 一致的确定性 64 位十六进制 `version`；`file-peer` 的 `open + range` 在校验 `range.version` 前即切至兼容 MP4，确保 P2P 分片流播与 `prepare` 元数据一致。转码失败或超限时平滑回退原 `.webm`，不阻断请求。
- `reusable: true` 仅用于流式预览上传，将 `xdt-file://` 与 `exportFileStart` 的云端对象复用缓存及在途单飞与 `stream: false`（下载后即删对象）严格隔离，避免移动端重试时从头重传；下载/分享原文件不传 `videoCompat` 与 `reusable`，始终返回原始未转码文件。
- 兼容性：旧被控端在 `file-peer`、`media:fetch` 与 `exportFileStart` 上忽略未知字段并照常返回原 `.webm`；旧桌面端共享任务 `sharedTaskDispatch` 对 `media:fetch` 参数有白名单校验，故移动端对 `isSharedTaskPeer(deviceId)` 省略 `videoCompat` 与 `reusable`（新桌面端 `sharedTaskDispatch` 已放行两字段）；旧控制端不发送新字段，行为不变。两端针对 `videoCompat: 'mp4'` 与 `prepareOnly: false` 将 `media:fetch` 及 `file-peer` `open` 的调用/宿主超时基准提升至 120s。无新通道、relay 帧或服务端改动。

## 同账号远控 PR 状态与关联变更推送（`git-context:pr-status-changed`、`git-context:pr-refs-changed`）

- 同账号 Device Link 推送白名单追加既有内部推送通道 `git-context:pr-status-changed`（载荷为经 `withoutPrMetadata` 剥离后的 `PrStatusResult`）与 `git-context:pr-refs-changed`（载荷为 `{ sessionId }`），均归属 `sessions` 主题，并在派发前校验当前账号 `ownerStamp` 且严格排除跨账号 scoped peer 与共享任务访客。
- Desktop 嵌入模式与 Node Host（含客户端模式本地窗口转发）同步接入两通道推送，由 `createPrStatusBroadcastGate` 按内容摘要去重，profile hold 期间不外发；Desktop 远控 `PrRefsContext` 与 Mobile `DeviceLinkContext` / `homeSessionPrStore` 收到后按账号与 `observedAt` 防倒退立即同步本地 PR 缓存、会话底部 PR 条与消息内 PR 插件卡。
- 旧被控端不发送这两条推送时，新控制端继续沿用既有轮询与同屏插件卡联动同步；旧控制端不认识这两条推送通道时安全忽略，行为不变。自建中转按原通道透传，不新增 invoke 通道、relay 帧或数据库迁移。

## 普通任务的跨电脑模型目录快照

工具发现沿用 `maker:orca:remote-worker:caps` 和 `maker:orca:remote-worker:models`。执行端声明 `modelCatalogSnapshot: true` 后，发起端可传 `snapshotOnly: true` 避免主动发现供应商及刷新路由，可传 `omitLocations: true` 跳过供应商位置枚举。两个字段省略时沿用完整目录语义。旧执行端和未实现快照的 Host 不声明能力，工具发现省略该电脑的候选，普通任务创建和显式完整目录查询仍可用。每次显式跨电脑发现最多一次能力查询和一次目录查询，沿用原有同账号控制权限与通道。

## 同账号手机媒体首包和视频分块

同账号 Agent-Net 手机预览在 `device-link:media:fetch` 的 `prepareOnly: true, metadataOnly: true` 请求上可追加 `mediaStart: 'image' | 'video'`。仅在显式请求时，电脑可随元数据带回不超过 512 KiB 的完整图片，或在 `transferRequired: true` 的视频上带回 `playbackOffset: 0` 和 `playbackBase64`（开头最多 128 KiB）。缓存复核、缩略图、普通文件导出与共享任务沿用原路径。仅收到元数据的手机继续用原文件通道。未发送新字段的旧手机行为不变。

视频封面沿用 `device-link:media:fetch` 的 `{ url, prepareOnly: true, metadataOnly: true, thumbnail: true }`，不加新字段。目标是电脑本机的视频时，电脑随响应带回 `mimeType: 'image/jpeg'` 的 `inlineBase64` 小图；取不到画面、SSH 文件或旧电脑只返回元数据，不传视频内容，控制端显示文件图标。控制端只认 JPEG 封面，不为封面下载原片。

同账号手机在中继上点开原图时可额外传 `inlineOriginal: true`。电脑仍要求 `mediaStart: 'image'`，此时图片上限为 768 KiB，对应手机已支持的 1 MiB Base64 上限。请求走后台数据通道。旧电脑忽略字段，旧手机及其他路径保留原上限。

iOS 消息内播放可在 `mediaStart: 'video'` 时请求 `playbackPreview`，值为 `mobile` 或 `compact`。仅同账号、非共享、非兼容转码的 MP4 可用。Mac 对 4–128 MiB、3–150 秒且原码率较高的片段按需生成预览。用授权句柄复制，在私有临时目录里转换，结束时清理。转换失败、预览过大、繁忙或不支持时返回原画。桌面仅在实际返回预览时回传档位，使用独立的版本和长度。缓存按账号、对端、授权代次、源版本和档位隔离，限制为四项、每项 16 MiB，空闲十分钟过期。原画按钮与下载重新请求原文件。

只有收到预览标记的播放流才在后续分块附上相同档位。每次都重新校验权限与文件。若缓存过期、换代或返回档位不同，不得将原片字节拼到预览中。预览播放报错时可重新打开原画。中继按近期四个连续完整块的有效速度选择下一段视频的档位。无样本时往返至少 200 ms 才请求预览，直连及未知路径先播原画。换网和退出账号时清除样本。

iOS 消息内和全屏播放的开头按近 1.5 秒与全程中较快的速度估算剩余下载时间。已连续收到至少 2 秒内容，且留 15% 余量仍能在播完前下完，就短暂取消系统等待并开播。全屏仅在用户点过播放后生效。开头 2.5 秒后若估计原画等待明显长于电脑转换时间，手机在后台用同一 `mediaStart: 'video'` 请求附带 `playbackPreview`，不区分直连和中继，每个原画流最多一次。原画照常下载。预览就绪时仍未开播且估计还要等 8 秒以上才切换，否则关闭预览流。用户选过原画后不再自动切换。此行为只在手机端决定，不增加字段，旧电脑或不支持转换的电脑返回原画时忽略。

视频首块验证通过后，后续读在同一通道、相同准备标志之上使用 `playbackRange: { start, end, version }`（闭区间，每次最多 256 KiB）。每次重新授权和检查文件版本，响应的 `size` 是完整文件大小，`playbackOffset` 是此次起点。缺失能力且版本一致时切回旧分块，版本、大小、偏移或内容长度不匹配时终止。视频分块沿用文件并发限额且不重放缓存结果。仅同账号手机主动标记的中继当前块走普通通道，预读继续走后台。手机保留最近验证的最多十二块和首段，复用最多两个已经发出的短试读。关闭播放时释放。

直连最多四块，未知线路两块。中继从两块开始，原图和视频观察至少四个完整块且最近两块均短于 1.2 秒后增至三块，再连续两块短于 1.1 秒增至四块。视频若首块短于 1.2 秒、第二块预读稍后到达且短于 1.8 秒，可提前试第三块。其他完整文件仅在至少 4 MiB 时观察八块后尝试第三块。单块达到 1.8 秒或切换线路时重置。未增加服务端通道或修改 relay 帧。

手机本机 HTTP 播放代理的 `httpMediaStart` 追加可选 `prefixBytes`、`blockBytes`。旧原生包按原有 1 MiB 读取，JS 拼接已验证的开头和缺失部分。新版原生包可先交付开头，再按块边界交付。完整收益需要更新电脑和手机原生包。

## Worktree 恢复失败原因细分

- Desktop 被控端的 `worktree:restore-for-session` 回包 `reason` 与 `worktree:restore-status` 的 `autoRestoreFailureReason` 追加 `in-use`（另一个任务仍在使用）和 `state-changed`（目录在快照后有变化，拒绝覆盖）。抛出的 Git 异常仍为 `git-error`，核查受阻仍为 `references-unverified`。
- Node Host 不改 `worktree:restore-for-session` 的结果合同与指纹，沿用 `WORKTREE_REFERENCES_UNVERIFIED` 的做法改抛受控错误码 `WORKTREE_IN_USE`、`WORKTREE_STATE_CHANGED`（409）。
- 新控制端按回包原因或错误码显示对应文案。旧控制端遇到未知原因或错误码时显示通用的「未知错误」，仍可从原按钮重试，无需新增通道、能力位或中转帧改动。旧被控端照旧只回 `git-error`。

## 供应商分享免审批直加、24 小时链接与使用前撤销

- 共享包 `@cindy/device-link-sharing` 与自建中转 `@cindy/agent-net-relay` 同步将 `PROVIDER_SHARE_LINK_TTL_MS` 放宽为 24 小时，`POST /api/device-link/provider-shares/requests`（含跨区 `/x/requests` 与 Agent-Net 同路径）在校验签名身份名片后原子消耗一次性链接并直接返回 `status: 'approved'`、`shareId`、`memberId`（保留占位 `pairingCode: '0000'` 与跨区 `requestToken` 兼容旧端）。`GET /api/device-link/provider-shares` 在每个 `OwnerShare` 上追加可选字段 `links?: Array<{ linkId, createdAt, expiresAt }>`（仅未过期且未使用链接摘要，不含明文口令），并新增 `POST /api/device-link/provider-shares/links/:linkId/revoke`（空体 `{}`，仅宿主设备可调，返回 `{ linkId, status: 'withdrawn' }`）。
- 桌面端与手机端远控管理通道 `provider-group:remote`（`manage-share`）与本地 `provider-share:command` 追加 `revoke-link` 动作（参数 `{ linkId }`，64 位小写 hex 摘要）；`ProviderShareOwnedView` 追加可选 `links`。
- 手机通过同账号的 `provider-group:remote` 向一台选定的在线电脑发送 `{ action: 'receive-share', operation: 'preview' | 'accept', link }`。预览仅返回分享人和供应商显示名，用户确认后才执行接收。接收返回状态。旧服务端返回待审批时附带配对码、请求 ID 和过期时间。手机通过同一通道的 `{ action: 'receive-share', operation: 'status', requestId }` 只读查询这台电脑现有的轮询结果，不增加服务端请求。状态仅在当前账号会话内对实际发起接收的控制端可见，过期后短暂保留。同一请求 ID 复用桌面已有轮询。老电脑回包没有请求 ID 时，新手机版提示核对结果。旧电脑不识别此动作时可复制链接到电脑打开。此动作不开放给分享访客，也不扩展 `manage-share` 的权限。
- 滚动兼容：保留旧 `approve`、`reject`、`withdraw`、`GET /requests/:requestId` 及 `status: 'pending'` 展示与轮询路径；连旧服务端或旧被控电脑时，`OwnerShare.links` 缺省且前端隐藏未用链接撤销列表，受邀端遇到旧服务端返回 `status: 'pending'` 时自动回退到既有等待审批与配对码流程；新客户端连接旧被控电脑尝试 `revoke-link` 时按既有 `UNSUPPORTED_CAPABILITY` 降级提示。无新增中转帧、独立通道或数据库迁移。

## 伙伴话题未读

- `bots:list`／`bots:get` 的话题行、`teammates` 集合的 `display` 与话题推送链接只追加可选字段，不新增通道、动作或中转帧；缺字段时保持原来的显示，不当成 0。约定见[伙伴话题未读](protocol-compatibility/companion-topic-unread.md)。

## Host 间任务复制携带授权图片与本地 Git 历史

- 沿用 `maker:task-copy`，不新增通道、动作或中转帧。约定见[任务复制的图片与 Git 历史](protocol-compatibility/task-copy-media-git.md)。

## Host 间任务移动交接计划与 Goal

- 沿用 `maker:task-copy`，只在 `preflight`、工作区清单 `move` 与 `receipt` 追加可选字段。旧对端在上传前以 `MIGRATION_UNSUPPORTED` 拒绝。约定见[任务移动交接计划与 Goal](protocol-compatibility/task-copy-bindings.md)。

## 任务移动不受目标电脑的模型限制

- 沿用 `maker:task-copy`，`caps` 与 `move-info` 追加 `anyModel`，清单成员追加 `agentDeviceId`。旧目标端保持原来的模型检查。约定见[任务移动不受目标电脑的模型限制](protocol-compatibility/task-move-any-model.md)。

## 远程桌面远端输入法、扩展键位与输入源切换

- `RemoteDesktopCapabilities` 追加可选 append-only 字段 `extendedKeys?: boolean` 与 `switchInputSource?: boolean`；`DESKTOP_KEY_CODES` 追加 `DESKTOP_EXTENDED_KEY_CODES`（`CapsLock`、`ShiftRight`、`ControlRight`、`AltRight`、`MetaRight`）；`RemoteDesktopRequest` 与 `REMOTE_DESKTOP_CHANNEL_OPS` 追加 `{ op: "switchInputSource", lease }`（归入既有 `device-link:remote-desktop:v1` 通道与数据通道，不进入原始 `DesktopInput` 事件联合类型，不新增 relay 帧）。`handoffWindowCapabilities` 透传两项能力，`liveScreenCapabilities` 不声明这两项。
- 新控制端连接旧被控端（未声明 `extendedKeys: true`）时：桌面物理键直通仅发送原有基础键位，仍将 `*Right` 折叠为 `*Left` 且不发送 `CapsLock`；未声明 `switchInputSource: true` 时，「切换远端输入法」动作按被控端平台回退发送标准快捷键（Windows 为 `MetaLeft+Space`，macOS/Linux 为 `ControlLeft+Space`），不发新 op。旧控制端安全忽略新增能力字段，行为不变。

## 代输入实时画面的输入框识别

- 代输入单窗口画面复用既有 `editableClick` 能力位与 `{ op: "editableClick" }` 请求，字段、返回结构与通道不变：`handoffWindowCapabilities` 透传该能力，被控端在代输入会话中放行该 op，坐标只按被交出的窗口换算，点不属于该窗口、窗口已换进程或屏幕已锁定时一律返回非输入框。设备画面（`liveScreen`）仍不声明也不放行。
- 新控制端连接旧被控端时，旧端在代输入会话中拒绝该 op，控制端忽略这次失败，仍可用工具栏键盘按钮；旧控制端不会在代输入画面里发送该 op，行为不变。

## 代输入实时画面的正常结束

- 代输入已完成（用户点完成或自动识别到完成）或由用户取消后，被控端对该画面原租约的 `heartbeat` 与 `stop` 返回既有错误码 `DESKTOP_HANDOFF_ENDED`。超时、失败、断线、租约已过期，以及任务停止、用户发新消息或新请求替换造成的关闭，仍返回 `DESKTOP_LEASE_EXPIRED`；其他租约请求的错误码不变。不新增字段、能力位、通道或中转帧。
- `start` 返回的 `DESKTOP_HANDOFF_ENDED` 也包含找不到窗口等情况，单独出现时不能当作正常结束。控制端只有在同一画面的 `heartbeat` 或 `stop` 先收到该码后，才把它记为正常结束。
- 旧控制端的心跳收到该码时沿用“代输入已经结束”的提示，不再先重连一次；旧被控端仍返回 `DESKTOP_LEASE_EXPIRED`，新控制端照旧按错误记录。

## 记忆整理运行记录与改动撤销（`maker:memory:tidy-status:v2`、`maker:memory:tidy-status:v3`、`maker:memory:tidy-run-detail`、`maker:memory:tidy-run-undo`）

本机 Host 通道按合同指纹精确匹配，`maker:memory:tidy-status` 与 `maker:memory:tidy-set-cadence` 的 v1 返回结构不变，`maker:memory:tidy-status:v2` 返回结构不变。v2 只追加可选 `recentRuns`，最多 20 条，每条只含触发方式、起止时间、结果和固定的原因分类。v3 追加可选 `undoing` 并在 `recentRuns` 每条上追加可选的 `id`、`changeStatus`、`changedFileCount`、`undoableFileCount` 与 `undoneAt`，配合只传 `runId` 的 `maker:memory:tidy-run-detail` 与 `maker:memory:tidy-run-undo` 查看改动差异和撤销。Desktop 仅在 Host 声明的 v3 指纹一致时改用 v3；若 Host 只支持 v2 则回退 v2（照常显示运行记录但不显示查看改动和撤销按钮）；若只支持 v1 则回到 v1（不显示运行记录）。旧 Desktop 继续读取 v1 或 v2，Host 在 v2 返回前去掉 v3 字段，在 v1 返回前去掉 `recentRuns` 与 `undoing`。

## 插件已下载、等待生效的版本

本机 Host 保持插件市场的 `detail`、`lookup`、`query`、`recommendations` 和 `snapshot` 返回格式不变。已下载待生效的版本沿用 `updateScheduled`，Desktop 将它从更新队列和计数中移除。仅在市场结果有可更新项且 Host 声明的 `plugin-market:pending-updates` 指纹匹配时，Desktop 才查询哪些插件正在使用。插件和发布版本都匹配时，详情页通过 `pendingUpdateVersion` 显示等待提示。旧 Host 不支持这项查询时，市场页面照常使用，隐藏等待提示。旧 Desktop 继续使用原有接口。

## 让另一台电脑等到空闲再安装更新

- 沿用 `device-link:peer-app-update:v1`，只追加可选字段与 `cancel-idle-install` 动作；仅当对方在 `status` 声明 `idleInstallSupported: true` 时使用，旧端仍按原 `install` 立即安装。约定见[等到空闲再安装更新](protocol-compatibility/peer-app-update-when-idle.md)。

## 远程桌面剪贴板的隐藏内容与清空

- **隐藏内容**：自动同步（`clipboardContent` 带 `sync: true`）跳过来源应用标记为不应记录的内容。被控端沿用 `CLIPBOARD_UNSUPPORTED` 回复，旧控制端按原有流程跳过，不新增错误码。用户主动粘贴时，控制端照常发送本机内容。
- **清空**：`RemoteDesktopCapabilities` 追加可选能力位 `clipboardClear` 和 `clipboardEmptyIsCleared`。前者表示被控端接受 `clipboardContent` 的 `action: "clear"`，请求须带 `sync: true` 和 `version`，版本不符时拒绝。后者表示被控端的 `CLIPBOARD_EMPTY` 已确认剪贴板里没有任何格式。
- 核对版本与清空须在同一次系统操作里完成，不能先查版本再调用无条件清空。Windows 打开剪贴板后核对，GNOME 与 Hyprland 只释放 Cindy 自己仍持有的内容；macOS 没有原子接口，在同一脚本内连续核对与清空，版本不连续时不算清空成功。做不到核对的 Linux X11 不声明 `clipboardClear`；手机端没有对应原生接口，不清空手机本机，iOS 清空后仍可带动电脑清空。
- 控制端只清空本次租约内由同步写入、版本未变的那一份。未声明能力的旧端不会收到 `clear`，它回复的 `CLIPBOARD_EMPTY` 也不会触发清空。中转无需升级。

## 共享生图的失败原因

- `maker:remote-agent:v1` 的 `shared-image` 读取结果为 `state: 'failed'` 时追加可选字段 `reason` 和 `notSent: true`，不新增通道、能力位或中转帧。`reason` 只取 `apps/desktop/src/main/cindy-media/sharedImageFailure.ts` 的固定清单，不带原始错误、账号、路径或提示词；接收端遇到清单外的值按 `unknown` 处理。
- 仅当提供方能确认生图请求没有发出时才带 `notSent: true`，使用方据此显示明确失败。缺少该字段时一律按结果未知处理，不自动重试。组内转发沿用执行电脑给出的结论，不自行补上。
- `sharedImageFailure.ts` 的 `REFUSED_BEFORE_DISPATCH` 只能列出仅在发请求之前出现的原因。以后若在请求发出之后再做授权或额度检查，必须改为明确记录请求是否已发出，不能继续按原因推断。
- 旧提供方只返回 `state`，新使用方保持“未能确认结果”；旧使用方忽略新字段，行为不变。

## TapTap 账号关联确认

- TapTap 没有私信，关联码只能公开发在论坛里，所以由电脑确认账号。服务端推送 `awaiting_confirmation`，带发码用户的 `principalId`、`principalName`，`actions` 含新值 `confirm`；桌面端用新增的 `provider.bind.confirm`（`{requestId, provider, attemptId, principalId}`）确认，服务端回 `confirmed` 或 `expired`。其他渠道的关联流程不变。
- 双方都声明 `provider:taptap` 才使用；`actions` 不含 `confirm` 时桌面端不发送。旧桌面端没有入口，也不会连接。服务端没有开启时 `/taptap` 返回 404，桌面端只显示连接失败。

## 审查面板多仓库选择（`git-review:repos` 与 `:v2` / `:v3` 通道）

- 本机 Host 保持全部既有 `git-review:*` 通道（含 `git-review:discard-all:v2`、`git-review:discard-file:v2`）的请求结构与合同指纹不变，旧通道遇到 `repoPath` 时显式拒绝，不会悄悄忽略并落回默认仓库。
- 发现候选仓库走 `git-review:repos`；携带可选 `repoPath` 的读取与写入分别走对应的 `:v2`（9 个读取/打开目标通道、7 个暂存/取消暂存/提交通道、`discard-hunk:v2`、`push:v2`）与 `:v3`（`discard-all:v3`、`discard-file:v3`）通道。
- Desktop 代理仅在用户实际选中具体仓库（`repoPath` 非空）时切换到对应 `:v2` / `:v3` 通道；未选仓库或沿用自动解析仓库时照旧走既有通道。
- Desktop 仅在连接的 Host 同时声明指纹一致的 `git-review:repos` 与全部 20 个多仓库 `:v2` / `:v3` 通道时才透传 `git-review:repos` 并显示仓库选择框；旧 Host 缺少任一匹配指纹时直接返回 `eligible: false` 隐藏选择框，且若收到带 `repoPath` 的调用则以 `UNSUPPORTED_CAPABILITY` 拒绝，绝不丢弃 `repoPath`。
- SSH 远程任务、设备互联与共享任务一律拒绝 `repoPath`。
