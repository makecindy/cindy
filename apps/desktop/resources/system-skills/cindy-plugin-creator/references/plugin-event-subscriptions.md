## 4.6 订阅:旁听事件 + 钩子处理消息(subscribe 能力)

工具输入、结果与错误使用独立的 [`tool-execution` 主题](plugin-tool-observation.md)，
不改变以下消息、状态或旧元数据主题的内容边界。

新增内容与状态订阅：`subscribe.topics` 可单独声明 `message` / `task-state`，在安装或更新确认中展示。
接受即整体授予该版本的全部已知能力。已启用且整体安装批准有效的插件按 manifest 声明接收事件，不另存 topic 批准，也没有详情补批或调用时确认。旧 receipt 的分项批准字段读取时忽略。

```json
"subscribe": { "topics": ["message", "task-state"] }
```

`did-message-created` 的 `data` 包含 `{sessionId,messageId,role,content,createdAt,historyCursor}`。
覆盖宿主已经保存的用户消息和 AI 回复，更新同一行时按 `messageId` 合并，不是逐 token 流。
结构化内容只包含正文与附件位置 `{attachment_index,name,mimeType?}`；已有宿主授权的本机媒体与交接引用可用
`cindy.host.call('cindy_helper','read_session_attachment',...)` 读取，manifest 另需声明 `history` 组；历史文件路径和跨电脑附件返回 `UNSUPPORTED_CAPABILITY`。
`did-task-state-changed` 的 `data` 为 `{sessionId,state}`，只在生命周期变化时发布：一轮开始、结束、出错、等待权限、等待回答、排队或取消，
以及归档、恢复和删除。归档等变化提供相应状态字段，运行变化提供宿主规范投影的 `activity` 状态字段（或退出活动投影时的 null）及 `changedAtMs`。
活动摘要、进度、流式输出和仅隐藏状态的变化不触发此主题。
仅含阶段、时间、运行/等待/注意状态与代次，不含活动摘要、标题派生标签、工具参数或消息内容。
两种新 topic 包含宿主实际保存的各类任务，不套用下文旧 topic 的主任务/轮次过滤。
消息事件不主动订阅其它电脑；跨电脑历史读取仍使用原工具的设备参数。

它们复用既有 `onHostMessage`、`seq`、100 条缓冲、唤醒与 `dropped` 语义，没有持久事件日志。
使用原有逐事件投递，不增加合批、进度折叠或 timer；`running → completed → running` 按顺序完整送达。
每条保留单调 `seq`，熄灯队列最多 100 条，溢出沿用 `dropped` 标记。
没有已启用、整体安装批准有效且声明该主题的订阅者时，不投影内容、不取游标、不发事件或唤醒插件。
断线、重启或 `dropped` 后，用最后保存的 `historyCursor` 调用 `get_chat_history({session_ids:[sessionId],cursor,order:'asc'})`
补拉（另需 `history` 组），并按消息 ID 合并；任务当前状态用 `get_session_runtime` 重读（另需 `control` 组）。
首次连接先分页读取所需历史；事件顺序号只属于当次宿主运行，不能用作跨重启游标。
停用、卸载、移除声明、更新安装或账号切换后，旧缓冲不会继续投递给新安装或新账号。

### 输入区快照（Desktop）

在清单声明 `subscribe.topics: ["composer-state"]` 和 `mcpApps.host.capabilities: ["draft","context"]`。
安装或更新确认会列出此订阅。整版批准且已启用后，通过 `onHostMessage` 接收
`{ type: "event", topic: "composer-state", name: "did-composer-state-changed", seq, ts, data }`。

`data` 包含 `{ sessionId, draftText, draftRevision, attachments, runtimeConfig, contextTokens }`。
`draftText` 是输入或粘贴的纯文本。一次观察期间，文本、待发附件或运行配置任一变更都会递增 `draftRevision`。仅上下文计数变化时沿用当前修订号。
`attachments` 的每项仅有 `{ kind, mimeType?, sizeBytes?, name? }`。名称是文件名，快照不含文件字节或路径。
`runtimeConfig` 取待生效配置，缺省取当前有效配置，字段为
`{ agentKind, model, providerId?, effort, fastMode, permissionMode }`。`providerId` 只返回供应商标识，
未选定时可为 `null`，旧宿主或无法安全投影时可缺省。`contextTokens` 是输入区对应任务的当前上下文计数。

本机已有任务的输入区开始被观察时推送初值，包括订阅启用或切换任务。变化合并约 250 毫秒后推送当前值。
新建空白页和远程任务不提供此快照。切任务、停用或切账户后丢弃旧待投递快照。
快照不会写入历史或参与发送裁决。处理异步结果时按 `sessionId` 和 `draftRevision` 核对是否仍适用。

### 查询当前工具调用的上下文用量（Desktop）

已批准并启用、声明了 `subscribe.topics: ["turn"]` 的插件，可以在处理 `tool-call` 时调用
`await cindy.contextUsage({ callId: msg.callId })`。旧版请先检查 `typeof cindy.contextUsage === "function"`。
宿主只查本实例当前调用绑定的会话，不接受会话 ID。无需 `control`、`history` 或请求正文权限。

- `status: "available"` 时，`source: "codex-last-input"` 表示当前回合最近一次由 Codex 上报的输入 token 数（含缓存），
  `usedTokens` 不含之后产生的输出。`sampledAt` 是宿主收到样本时的 Unix 毫秒时间。
  只在 `windowTrusted: true` 时展示同次上报的 `contextWindow` 和 `percentage`（0–100）。不要用模型目录或累计用量补算。
- `status: "waiting"` 表示当前线路还没有有效样本。两种成功结果都带不透明的 `routeGeneration`，只用于相等比较。
  切换线路、代次变化、等待或失败时清除旧读数。调用结束后不能复用该调用号。
- `ok: false` 时，`PERMISSION_DENIED` 表示绑定或授权无效，`UNAVAILABLE` 表示会话不可用，
  `UNSUPPORTED` 表示当前引擎或远端没有提供可核实的样本。用量不代表支持压缩。

### 查询会话状态（Desktop）

重启、错过归档事件或收到 `dropped` 后，电子脑可用 `cindy.sessionStates({ sessionIds })`
对账，对应管子消息 `{ type: 'session-state-request', sessionIds }`。插件须已安装、已启用、
整体安装批准有效，且 `subscribe.topics` 包含 `session`。不需要 `control` 或 `history`，
也没有额外确认。

- 每次传 1–100 个 id；每个 id 由 1–64 个 ASCII 字母、数字或连字符组成。任一项不合法就拒绝整批。
- 成功返回 `{ ok: true, sessions: [{ sessionId, status }] }`。顺序和重复项与请求一致，每项只有这两个键。
- `active` 表示在用，`archived` 表示已归档，`deleted` 表示本机仍留有已删除记录。
  未知 id（包括已清除的删除记录）与范围外统一返回 `out_of_scope`，不能据此推断是否删除。
- 只读当前账号的本机会话记录，沿用 `did-session-created`／`did-session-archived` 的用户主会话资格。
  SSH 远端执行或 Agent 在同账号另一台电脑上执行，不改变本机记录的查询资格。协同会话（含 Orca Lead
  和 Worker）、后台自动化和本机没有记录的会话均返回 `out_of_scope`，不会向其他设备取数。
- 失败返回 `{ ok: false, errorCode, message }`，没有 `sessions`。错误码：
  `PERMISSION_DENIED`（未获资格或查询期间被撤权）、`INVALID_REQUEST`（参数无效）、
  `HOST_NOT_READY`（账号或数据库尚未就绪／在途上下文已切换）、`INTERNAL`（状态读取失败）。
  调用通道拒绝、传输失败也不是会话状态。

旧版 Desktop 没有 `cindy.sessionStates`，调用前检查该方法。方法存在时，不能把拒绝或查询
失败当成旧版，也不能把失败当成 `active`。该接口仅支持 Desktop，独立 Node Host 未接入。

```js
async function reconcileSessionStates(sessionIds) {
  if (typeof cindy.sessionStates !== 'function') return { outcome: 'unsupported' };
  try {
    const result = await cindy.sessionStates({ sessionIds });
    if (!result.ok) return { outcome: 'failed', errorCode: result.errorCode };
    return { outcome: 'ok', sessions: result.sessions };
  } catch {
    return { outcome: 'failed' };
  }
}
```

### 元数据旁听与消息钩子

`did-turn-end` 的 `endReason` 区分正常完成 `completed`、中断 `interrupted`（包括用户主动停止）和异常 `error`。
成功次数只计 `completed`，中断和异常单独记。统计已消耗 token 时，按任何终态实际提供的 `usage` 记账。

### 优化插件按请求接收用量

本机优化插件在 `will-model-request` 的 `payload` 阶段收到 `requestId` 和 `requestStartedAt` 后，可以在本次 `event-verdict` 的顶层附带 `observeUsage: true`。适用于失败时跳过优化（`skip-optimization`）的 `allow` 或有效 `transform` 答复。此字段不放入模型请求。每次请求单独选择，省略时行为不变。远端执行和仅凭伙伴会话授权的调用不适用。

宿主用 `did-model-request-usage` 向本次参与的插件发送 `data.sessionId` 和 `data.requests[]`。该事件无需订阅 `turn`，也不包含回合总量、消息或其他插件的请求。定时回合、机器人、侧聊和 Orca 任务仍遵守原有回合事件范围。宿主在投递时复核账号、任务选择、安装版本与运行状态。插件停止、授权变化、暂挂、宿主重启或待配对上限（最近 8192 个请求）可能导致缺失，不唤醒插件或重放。

Pi 主请求可在回合内收到回执。Codex 和 Claude Code 等待宿主确认唯一关联，通常在回合结束时收到。子代理也必须有可核对的请求标识。回执沿用下述用量明细字段，不表示回合已经成功。时间字段均为 Unix 毫秒。

### 用回合明细核对

同时订阅 `turn` 的插件可以用回合和独立子代理事件补漏。按 `sessionId`、`requestId` 和 `requestStartedAt` 去重，先到的明细结算一次。不要再叠加已结算的分段或其所在的回合总量。旧宿主会忽略 `observeUsage`，继续使用原有回合明细。

- `did-turn-end.data.turnStartedAt` 记录宿主看到回合开始的时间。若回合跨过统计起点，不能把整轮用量都算入新时段。
- 本机 Pi 主请求，以及经本机代理且能唯一核对的 Codex、Claude Code 请求可带 `requestId` 和 `requestStartedAt`。用同一会话内的 `requestId` 关联 [payload 阶段](plugin-control-points.md)的记录，按请求开始时间判断所属时段。
- Claude Code 用代理消息 ID 核对 SDK 或代理补全的分段。Codex 在同一线程、同一回合内核对 Responses 终态的输入、缓存读取和输出 Token。相同用量对应多条请求或分段时不提供请求标识。WebSocket 还要求创建事件与终态的响应 ID 一致。
- `did-turn-end.data.usage.requests[]` 是回合明细。可确认来源时，`agentRole` 为 `main` 或 `subagent`。Pi 同步子代理的分段计入回合总量。Claude Code 用上报总量核对各分段，可能有代理补回的子代理用量。
- `includedInTurnTotal: true` 表示回合总量已含这条用量。只有 `includedInTurnTotal: false` 且分段完整时才额外计入。字段缺省时归属未确认，保留总量，勿直接累加。
- `turn` 主题的 `did-subagent-usage` 单独报告 Codex 子线程和 Pi 后台子代理的独立结算。读取 `data.sessionId`、`data.agent` 和 `data.requests[]`。这些分段带 `includedInTurnTotal: false`，可能在父回合结束后到达。按会话计入一次，不要归给收到事件时正在运行的回合。
- 同一宿主进程和会话内，子代理明细用匿名的 `subagentId` 分组，用 `usageId` 去重。二者都不能代替 `requestId`。宿主不提供原始线程、工具调用或供应商消息 ID。
- Pi 子进程没有请求正文钩子。Claude Code 直连、未进入请求钩子的 Codex 子代理、压缩、旧宿主或边界不明的分段也可能没有请求标识。未配对的用量可以汇总，不参与逐请求比较。不要按数组下标、时间邻近或相同 Token 数猜配。
- `usage.segmentsComplete === false` 表示宿主已知分段有缺口。字段缺省时也不能假定所有请求都有分段。使用实际收到且可关联的记录，并检查行内的 `complete` 和 `requestBoundaryUnknown`。

`did-session-switched` 只报告切到台前的会话。多窗、分屏中的原生入口以
[`ui-consumers` 活跃集合](plugin-host-ui-sdk.md#原生小控件按需更新)判断哪些任务和窗口需要更新。

以下为原有元数据旁听与消息钩子，行为保持：一种事件模型,两个类型:

- **监听(`did-`)** = 纯数据通知,事后告诉你发生了什么,你改变不了流程——适合做
  统计面板、成本记账、工作流水、"跟随用户正在看的会话"联动等纯观察型能力;
- **钩子(`will-`)** = 主机在对话流的关键点**停下来把数据交给你,做完再继续**。
  裁决窗口内你可以做**任何**你权限内的事(经 network 调自己的服务、经 cindy
  请主机代办、任意本地计算、跨会话攒状态),最后用一个收敛动作收尾。两个钩点,
  一进一出:
  - `will-user-message`(入口):用户消息发给 AI **之前**交到你手上,动作
    allow/block/rewrite——改写不限于"优化提示词":翻译、脱敏、拼接你的知识库
    上下文、加路由标记,任何文本变换都行;block 则是前置合规/安全审;
  - `will-assistant-message`(出口):AI 回复完成后交到你手上,动作
    allow/rewrite/**render**——rewrite 同样是任意变换(后置合规改写、双语对照、
    补充署名…),render 则是**基于结果重新绘制呈现**,卡片形态与原文无关
    (图表、评分卡、警告卡、摘要卡都行)——见 §4.6.1。
    纯副作用场景(审计留痕、上报你自己的系统、记账)两头都支持:干完活回 allow
    即可,对话零感知。
- 除了这两个消息钩子,Cindy 还在自动化流程里预埋了**控制节点**(自动化运行前、新任务选模型
  时…),同样用 `subscribe.hooks` 声明、回 `event-verdict`;只问用户在任务「前置检查」里选了
  本插件的任务,出错处理也由用户在任务里设置,见 §4.6.2。

主机经管子把事件下发到你的电子脑 `onHostMessage`;钩子还要你回一条 `event-verdict`。
声明:

```json
"subscribe": {
  "topics": ["turn", "session", "activity"],           // did- 旁听(元数据,不含消息内容)
  "hooks": ["will-user-message", "will-assistant-message"]  // will- 拦截(声明任一必须 launch:"resident")
},
"launch": "resident"               // 拦截要求常驻在场(否则每条消息都等你冷启动)
```

```js
cindy.onHostMessage(function (msg) {
  if (msg.type !== 'event') return;
  // ── did- 旁听:收到就收到,主机不等你,你也改变不了任何事 ──
  if (msg.name === 'did-turn-end') {
    // msg.data = { sessionId, agent, model?, turnStartedAt?, durationMs, endReason, usage? }
    // usage 各字段可选(各引擎上报详尽度不同,别假设字段必在):
    //   { inputTokens?, outputTokens?, cacheReadTokens?, cacheCreationTokens?,
    //     requests?, segmentsComplete? }
    // usage.requests(可选)= 引擎上报的**逐请求真实用量分段**:Pi `segments` /
    //   CC `usageSegments` / ACP `usageParts`。落点因引擎而异(宿主都已兼容):
    //   Pi 展平在事件顶层或嵌在 data.usage(新旧桥两种形态都真实存在),
    //   CC/ACP 与分段同在事件顶层。宿主把三引擎统一投影为同一套白名单扁平行:
    //   { inputTokens?, outputTokens?, cacheReadTokens?, cacheCreationTokens?,
    //     cacheCreate1hTokens?, reasoningTokens?, model?, modelConfirmed?,
    //     agentRole?, subagentId?, usageId?, includedInTurnTotal?,
    //     requestId?, requestStartedAt?, complete?, requestBoundaryUnknown? }。映射:Pi/CC 扁平行字段直接取
    //   (cacheCreateTokens 改名为 cacheCreationTokens,与父级聚合同键);ACP 行
    //   计数从 row.usage 拉平、模型名从 row.usageModel 拉平到 model。引擎内部
    //   字段(id/priceVariant/costUsd/requestModel 等)全部丢弃——引擎字段演进
    //   不再泄漏进插件契约,依赖未知字段的插件拿不到(这是有意的)。宿主只做
    //   行级清洗(丢弃无有效输入 token 数的行,计数在行上或嵌在 row.usage 都算
    //   有效);缺省 = 引擎本回合未上报分段。适合计费、成本统计、监控与节省量
    //   估算类插件;行内数字是引擎侧真实用量,不要与本地估算混用。
    // error 终态也可带已消耗的 usage；Pi 输出上限会保留它，不要只统计 completed。
    // msg.seq 每个插件单调递增;msg.dropped(可选)= 你熄灯期溢出丢弃的事件数。
    // 生命周期:会话被关掉或引擎被替换时,主机会给还在场的那一轮补发
    // endReason: 'interrupted',让 start/end 成对。但这不是投递保证——熄灯期
    // 缓冲溢出照样会丢(见 msg.dropped),状态机别只靠 end 归位。
    return;
  }
  // did-turn-start / did-session-created / did-session-archived 同理(见 topics)。
  // activity topic 只提供内层活动边界元数据:
  // did-thinking-{start,end}: { sessionId, blockId }(不含 reasoning 正文);
  // did-approval-{start,end}: { sessionId, requestId };
  // did-user-input-{start,end}: { sessionId, requestId }。
  // approval = permission / plan_review; user-input = ask_user_question。
  // **blockId / requestId 都是主机生成的不透明配对键**,不是 agent 或 provider 侧的
  // 原始 id:只保证同一段思考 / 同一个请求的 start 与 end 拿到同一个值,同一个上游
  // 请求在不同会话里也是不同值。它们不承载任何语义(看不出是哪个工具、哪个 MCP
  // 服务、是不是计划审批),也**关联不到**主机或 provider 的任何其他标识 —— 别拿它
  // 去和你从别处拿到的 id 对齐,只用来配对。
  // **按 requestId 配对,不是全局开关**:一轮里并行工具调用可能同时挂着多个审批,
  // 每个 requestId 各发自己的 start / end。要判断"是否仍在等审批",用 requestId
  // 集合(收到 start 加入、end 移除),集合非空即仍在等;别用单个布尔位,否则先结束
  // 的那个请求会把还在等的抹掉。
  // **审批可能跨过 did-turn-end**:codex 计划模式的 plan_review 就是在计划轮次
  // 收尾之后才发起的,你会先收到 did-turn-end、再收到 did-approval-start。所以
  // 别拿 did-turn-end 去清空审批状态——只认对应 requestId 的 did-approval-end。
  // thinking 不同:它只在轮次内,did-turn-end 前主机必定先补发未收口的
  // did-thinking-end。审批 / 等待输入则由主机在真实决策落地(批准、拒绝、回答、
  // 超时、取消)时收口,会话被关闭 / 重建时也会给所有在场 requestId 各补一条 end。
  if (msg.name === 'did-session-switched') {
    // 用户把某个会话切到台前(切换会话 / 从非会话页切回都算)。
    // msg.data = { sessionId, workdir? }。连续停留同一会话不重发。
    // 典型用法:面板按"用户正在看的会话"聚焦展示该会话的数据。
    return;
  }
  if (msg.name === 'did-session-updated') {
    // 任务标题在本机落库后变化(用户重命名、首轮自动起名、AI 改名都算)。
    // 自动起名若直接取自首条消息或附件名,不会投递。
    // msg.data = { sessionId, workdir?, changes: { title } }。改名成同名也会投递。
    // 典型用法:刷新统计面板里的任务名缓存,不必等下一轮对话再重查。
    return;
  }

  // ── will-user-message 钩子:3 秒内必须回裁决,否则主机按放行处理 ──
  // 语义 = "主机停下来交给你做,做完继续":你可以在这窗口里做任何事(记账、
  // 经 network 过合规接口…),然后用三种动作之一收尾:
  if (msg.name === 'will-user-message') {
    // msg.data = { sessionId, text, model? };新 turn 时 model 是本轮已选模型 id,
    // 同轮插话(steer)时是当前运行中 turn 的模型 id。
    // msg.hookId 原样带回。
    if (/(内部代号|密钥)/.test(msg.data.text)) {
      // ① block:打回,不继续(reason 展示在被拦气泡上)。
      cindy.send({
        type: 'event-verdict',
        hookId: msg.hookId,
        action: 'block',
        reason: '疑似包含敏感信息',
      });
    } else if (msg.data.text.indexOf('润色') === 0) {
      // ② rewrite:改写正文再继续(提示词优化 / 合规改写)。text 替换即将
      //    落库/显示/交给 agent 的正文;v1 静默替换(气泡直接显示改写版,无标记)。
      cindy.send({
        type: 'event-verdict',
        hookId: msg.hookId,
        action: 'rewrite',
        text: '请结构化回答:' + msg.data.text.slice(2),
      });
    } else {
      // ③ allow:原样继续(纯副作用的钩子也走这条:记完账放行)。
      cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
    }
  }
});
```

硬规则(主机代码强制):

- **旁听 topic**:`turn`(回合开始、结束及独立子代理用量)、
  `session`(会话创建 / 归档 / 切换 / 更新——切换 = 用户把哪个会话切到台前,连续停留
  同一会话不重发;更新 = 任务标题变化,`data.changes.title` 给新标题)、
  `activity`(思考 / 审批 / 等待用户输入的开始结束边界)。
  activity 只带 `sessionId` + `blockId` 或 `requestId`;**不会给 reasoning、工具
  input、命令、文件内容、计划正文、问题内容或答案**。旧插件不声明 activity 时行为
  完全不变;没声明的 topic 主机不投;
- **只覆盖你自己的主会话**:orca worker、后台自动化会话不投(与你无关的噪音)。
  粒度到**轮次**:主会话里由 `/goal` 自动续跑、定时任务、hook 渠道发起的轮次不投,
  **连它们触发的审批与提问也不投**。
  已知例外:飞书 / Slack 等渠道**接管**(attached)现有主会话代发的轮次,其
  `did-turn-*` 与 thinking 边界仍会投给你(该轮次在主机侧没打来源标记,这是
  `turn` topic 的既有行为,不是 activity 引入的);它触发的审批与提问**不会**投
  (走渠道卡的确认面,主机按面拦掉)。所以:`did-approval-*` /
  `did-user-input-*` 一定是用户本人在 Desktop 上被问到,不会出现没有对应轮次的
  孤儿审批;但 `did-turn-*` / `did-thinking-*` 偶尔可能来自渠道代发的轮次,别把
  "有 thinking"直接等同于"用户本人正在用 Desktop";
- **旁听是 fire-and-forget**:主机投完即走,你崩了/慢了不影响任何会话;熄灯期事件
  进队列(上限 100,溢出丢最旧,下一条带 `dropped` 计数),事件到达会把你按需
  拉起补投——但订阅型插件**建议 `launch:"resident"`**(要秒收就得在场)。
  **`dropped` 非零就必须重置你本地派生的状态**:被丢的可能正是某条
  `did-turn-end` 或 `did-*-end`,你要是继续拿旧状态往下推,就会永久停在
  "在忙 / 在等审批"。收到 `dropped` 时把状态清空、以此后到达的事件为准;
- **钩子超时 = 放行**:`will-` 裁决必须 3 秒内回,超时主机按 allow 放行(聊天绝不
  因你卡死);连续 3 次超时/崩溃,主机**熔断**你的钩子能力(降级为只旁听 + 提示
  用户),旁听不受影响。要过外部合规接口就在窗口内 `await cindy.fetch`(network),
  但整段必须 3 秒内出裁决;
- **三种动作**:`allow`(原样继续)/ `block`(打回,reason ≤200 字符,显示在被拦
  气泡)/ `rewrite`(改写正文再继续,`text` ≤16000 字符替换即将落库/显示/交给
  agent 的正文)。多个钩子插件按装入序串行,**链式变换**(前一个改写的输出是后
  一个的输入),任一 block 即短路;
- **block 的呈现**:消息发不出去(不落库不起 turn),气泡照常显示,其下渲一条
  **error 红条,内容 = 你返回的 reason 原文**(主机直接显示,不加框不署名——所以
  reason 写成一句完整的话)。用户用消息的编辑铅笔改了重发(改干净了自然通过,
  没改就再次被拦);**没有"强制发送"**,拦截就是发不出去;
- **rewrite 静默替换**:气泡直接显示改写后的正文(与交给 AI 的一致),**无标记、
  无弹窗**;空改写 / 改写等于原文一律被忽略;
- **UI 全主机画**:红条、气泡都由主机绘制,你只提供 reason / text 文本,伪装不了、
  也冒充不了别的插件;
- **钩子作用于发给 Agent 的用户消息**:即将启动新 turn 的消息和运行中 turn 里的
  用户插话(steer)都经同一道钩子。新 turn 的 `model` 是本轮已选模型,steer 的
  `model` 是当前运行中 turn 的模型;拦下新 turn = turn 不启动,拦下 steer = 不注入
  当前 turn;
- **没有绕过通道(v1)**:被拦消息用户只能编辑后重发,重发仍会经你再审。即便
  如此也别把拦截当硬性管控设计(插件是工具不是管理员):reason 要引导用户怎么
  改,而不是单纯说不;
- **权限最重**:声明 hooks 在插件详情里是最重的一条(「可读取、拦截或改写你
  发出的消息」),用户会看得很清楚,只在真需要时申请。

### 原生恢复边界

在 `subscribe.topics` 声明 `native-recovery`，并在 `onHostMessage` 监听 `did-native-recovery`。
仅本机 Claude Code、Codex、Pi 的普通任务提供此主题。引擎会话启动时按已启用且获整体安装批准的订阅注册。
事件实时投递给该版本已运行的插件。需要持续接收时，可声明 `launch: "resident"`。

`data` 包含 `{sessionId,engine,nativeEvent,metadata}`。字段按原生事件提供，仅含下表列出的状态。

| 引擎        | `nativeEvent` 与 `metadata`                                                                                                              |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `PreCompact`、`PostCompact` 带 `trigger`，`Stop` 带 `stop_hook_active`，`StopFailure` 带错误分类 `error`。使用当前 SDK 提供的事件。      |
| Codex       | `contextCompaction`，当前轮的 `turn/completed` 带 `status`，原生 `error` 带 `willRetry`。                                                |
| Pi          | `auto_retry_start` 可带 `attempt`，`auto_retry_end` 带 `success`，`compaction_start`，`compaction_end` 带 `aborted`，本仓宿主另附 `success`（旧宿主缺少 `success` 时压缩成败未知），`agent_settled` 带 `aborted`。 |

此主题用于观察。消息、压缩摘要、转录路径、原生错误详情和模型凭据不进入事件。
主动重试任务或手动压缩可调用 [`control_session`](plugin-queue-control.md)。
此主题不提供自动重试开关、任意上下文改写、文件检查点或继续执行裁决。
