## 4.6.2 控制节点:在 Cindy 的流程关键点先问你(subscribe.hooks)

### 无模型增量检查

先检测 `cindy.checks`，再调用 `list()`；缺少 API 或返回 `PERMISSION_DENIED` 时保留原功能。
调用方须声明 `agent.checks: true`，且用户单独批准该能力。
自带检查处理器的来源插件也须批准该能力，并声明 `agent.checkSources: ["mail"]`（最多 16 个小写短名称）。
旧安装记录缺少 `checksCapabilityApproved` 不会因宿主升级自动获权。

已安装、已批准的 root Gmail / Google Calendar 可直接复用原来的 accounts/run 只读工具，
不修改来源插件，也不要求它们新声明检查能力。兼容桥固定命令和参数，最多每邮箱一条索引、
每日历一条事件，账号列表前后复核；分页未读完、账号过多、结果形状未知一律 unknown。
仅 Host 读取工具结果，调用方只得到三态。调用没有会话、路径、写权限或发布卡片窗口；
不是通用跨插件工具调用入口。其它未接入来源继续走原增量读取，不伪报完整覆盖。

```js
const available = await cindy.checks.list();
// {ok:true, providers:[{providerId, name, sources:["mail"]}]}
const result = await cindy.checks.probe([{providerId, source:"mail", from, to}]);
// {ok:true, results:[{providerId,source,from,to,state:"changed"|"unchanged"|"unknown"}]}
```

`providerId` 必须原样取自 list，不按名称拼接。最多 16 项，时间为 ISO、范围不超过 31 天；
同一插件每 30 秒最多一批，重复项合并。每项包括唤醒最多 20 秒。`unchanged` 只在该范围内
全部账号和路径成功检查后返回；断线、缺权限、分页未完成、超时一律 `unknown`。宿主只转发
三态，不转发任何来源正文、消息 id、账号或凭证。来源网络仍受自己的白名单和授权约束，
不能伪造 Agent callId，也不能调用其它插件工具来绕过授权。

来源处理器：
```js
cindy.onHostMessage(async msg => {
  if (msg.type !== 'change-check') return;
  let state = 'unknown';
  try { state = await checkOwnAccounts(msg.source, msg.from, msg.to); } catch {}
  cindy.send({type:'change-check-result', requestId:msg.requestId, state});
});
```

宿主内置 `@cindy/local-history` / `cindy` 只检查当前账号本机可见的用户及助手消息是否新增，
不读取正文；排除删除、回退和调度器产生的自动化轮次，同一会话中的真人新回复仍计入。
它不代表其它电脑历史、飞书或 Slack。来源绑定必须明确覆盖全部已配置路径，否则保留
Agent 增量读取。`unknown` 不能推进进度。检查与进度提交之间若配置、账号或来源变化，
丢弃结果。前置节点总时限仍为 30 秒，提交与回裁决须留余量。

新自动化可在 `cindy.agent.requestSchedule` 追加 `preRunCheck:true`，前提是 `control-points`
报告该插件 `will-schedule-run.active:true`。宿主只把本插件、`onFailure:'allow'` 预填到
原生创建表单，用户仍须保存且可关闭。不改模型、执行电脑或既有任务，不按名称认领旧任务。
已有自动化由用户在原任务的前置检查中选择插件，不另建重复任务。

控制节点是 Cindy 预先埋在流程关键点的 `will-` 拦截点。用户在某个自动化的
「前置检查」里选了你的插件,或在新任务的模型选择器里选了你发布的模型(§4.6.3),到了节点主机就停下来
问你,**不经过 Agent、不花模型回合**。插件不会自动管所有任务:只问选了它的那些任务。你可以在插件里调自己的规则、外部决策
接口(例如 OpenAI Decisions、Jev)或任何服务,再回一个裁决。节点由 Cindy 统一维护,
新写插件不需要 Cindy 发新版。

### 当前节点

| 节点 | 什么时候问 | 能回的裁决 | 时限 |
| --- | --- | --- | --- |
| `will-schedule-run` | 每次自动化(定时任务,含脚本模式)运行前;恢复中断的续跑不再问 | allow / skip / block | 30 秒 |
| `will-routine-run` | 兼容保留,不再触发:伙伴例行任务已改成项目自动化(2026-11-08),声明照常安装 | allow / skip / block | 30 秒 |
| `will-start-task` | 新任务(含 `/goal` 开的)第一条消息发出、任务建好之前;只问一次,之后的消息不再问;伙伴对话不问 | allow / route | 8 秒 |
| `will-start-turn` | App 内正常发起的新一轮开始前；只问任务设置中选中的插件 | allow / route / skip / block | 1 秒 |
| `will-model-request` | 本机 Pi、Codex、Claude Code 以及宿主管理的 ACP 模型请求。适用阶段见下方引擎表 | allow / route（select 阶段）/ transform（payload 阶段）/ skip / block | 默认每次请求的 select＋payload 合计 1 秒，大请求的载荷优化另计，见下文 |
| `will-compose-context` | App 内正常发起的新一轮装配消息时，为选了该插件的任务补参考资料 | allow / context / skip / block | 2 秒 |
| `will-search-memory` | 所选任务调用已有 `cindy_memory.memory_search` 时 | allow / memories | 1.5 秒，失败保留 Cindy 结果 |
| `will-tool-call` | 所选本机任务的原生工具调用前 | allow / block / tool | 每次调用独立 1 秒，所选插件共享 |
| `did-tool-result` | 原生工具结果进入后续处理前；这是同步控制节点，不是 topic | allow / block / tool | 每个结果独立 1 秒，所选插件共享 |
| `system-prompt` | 装配所选任务的系统提示词；由清单 `systemPrompt` 静态提供，不发送询问 | 无运行期裁决 | 不启动插件 |

运行时用 `host-request` 查当前 Cindy 实际提供哪些节点,别靠版本号猜:

```js
const r = await cindy.request({ kind: 'control-points' });
// r.points = [{ id, actions, timeoutMs, declared, active }]
// 任务运行时节点：active 表示整包安装批准有效、已启用且 manifest 已声明。
// 旧的自动化／例行任务／新任务节点仍沿用原节点批准记录。
// 旧版 Cindy 不认识该请求会报错 —— 当作"没有控制节点",保留其它功能。
```

### 声明

```json
"subscribe": { "hooks": ["will-schedule-run"] },
"network": { "hosts": ["api.openai.com"], "secrets": [ ... ] }
```

- 控制节点**不要求** `launch: "resident"`:不在跑时主机会按需拉起,唤醒耗时计入同一时限。
- 每个节点在安装／更新确认里单列展示能力；接受即安装／更新整包，拒绝就不安装／更新。
  任务运行时节点不另存分项批准、不在首次或逐次调用时请求确认；任务里的勾选只是选择提供者。
  `will-schedule-run`、`will-routine-run`、`will-start-task` 保留原节点批准规则。
- 当前 Cindy 不认识的节点名可以保留，但不执行；旧三个节点继续沿用原有升级批准语义。

### 收到询问、回裁决

```js
cindy.onHostMessage(async (msg) => {
  if (msg.type !== 'event' || msg.name !== 'will-schedule-run') return;
  // msg.data:见下表;msg.deadline:本次截止时间(ms),外部请求的超时要留出余量。
  let action = 'allow', reason;
  try {
    const verdict = await decide(msg.data, msg.deadline - Date.now() - 2000);
    if (verdict === 'nothing-to-do') { action = 'skip'; reason = '没有新情况'; }
  } catch {
    // 出错时什么都不回也行:主机按用户在该任务里设置的出错处理执行。
    return;
  }
  cindy.send({ type: 'event-verdict', hookId: msg.hookId, action, reason });
});
```

| 裁决 | 效果 |
| --- | --- |
| `allow` | 不反对,照常执行(之后还有脚本前置检查的,再跑脚本) |
| `skip` | 这次不执行,记为"跳过"(不计费、不通知);下次照常触发 |
| `block` | 这次不执行,记为"失败",`reason` 会显示在运行记录里 |
| `route` | 在 `will-start-task`、`will-start-turn` 或 `will-model-request` 的 select 阶段选模型，见下文 |

规则(主机强制):

- **不能替人批准**:`allow` 只表示不反对,不能替用户放行原本需要确认的事；运行前检查不改任务内容。逐请求正文处理见下文。
- **出错处理归用户**:超时、崩溃、连续 3 次失败(熔断),或插件被停用、卸载时,主机按用户在
  该任务里选的处理执行(照常运行 / 跳过本次 / 停止并记为失败,默认停止并记为失败,与脚本前置
  检查一致)。插件读不到也改不了这个设置。
- 自动化／例行任务的前置检查只选一个插件；「任务插件」可选多个：路由和请求正文处理串行保序；资料与记忆提供者并行询问，再按选择顺序归并。`reason` 最长 200 字符。
- 只投给当前登录账号自己电脑上的流程;手机或另一台电脑触发的运行,在执行的那台电脑上询问。

### 任务运行时等待预算

`will-start-turn`、`will-compose-context` 和 `will-model-request` 共用每轮 **5 秒**插件等待预算。App 普通消息在统一发送准备入口开启新预算，
工具续轮和同一轮内的多次模型请求不重置；同轮插话不另行询问资料提供者或建立新预算。每次询问还受上表单点时限约束；
`will-model-request` 的 `select` 与 `payload` 共用该次请求的 **1 秒**，下一请求重新取得
请求预算，但继续消费本轮剩余的 5 秒。实际 `deadline` 会按两项剩余预算缩短。

当宿主估算的载荷超过 1,048,576 个字符时，选择 `skip-optimization` 或通过 `payloadScope` 调度的优化插件共享该请求独立的 `payload` 等待预算。预算随载荷增加，最多 4 秒，不占用选路和普通请求的预算。插件应以本次收到的 `deadline` 为准。
同一插件在同一会话中连续 3 次载荷优化超时后，宿主暂停该会话的优化调度 30 秒，随后允许一次探测。其他会话不受这次熔断影响。超时仍按原有出错策略处理。

预算只统计插件等待，包括插件按需唤醒；并行等待重叠的墙钟时间只计一次。宿主的
`readRoute`、`applyRoute`、Agent 会话关闭／恢复、模型 HTTP 和工具执行不计入，
所以这不是整条消息或整轮完成时间的上限。预算耗尽后不再询问剩余插件，按每个插件在该任务
设置的 `onFailure`（allow / skip / block）处理，不擅自放行。
共享 `memory_search` 不参与 App 每轮 5 秒累计预算，每次检索的提供者等待独立最多 **1.5 秒**，
仅允许 allow-on-failure。一个 App 轮的插件总等待不包含记忆；每次额外检索最多再加 1.5 秒。
未选择插件时同步短路，不建立预算或新增定时器。旧的自动化和新任务节点时限保持不变。

### 为新任务选模型(`will-start-task`)

只在新任务开始时选一次:同一个任务中途换模型或框架会让提示缓存失效,所以之后的消息不会再问你;
伙伴的任务一直延续,也不会问。回 `route` 时带上完整组合:

```js
cindy.send({
  type: 'event-verdict', hookId: msg.hookId, action: 'route', reason: '写代码 92%',
  route: { agentKind: 'cc', model: 'claude-opus-5-5', providerId: 'anthropic', effort: 'high' },
});
```

- `route` 的 `agentKind` / `model` / `providerId` / `effort` 取自 `GET /agent-models`(`agent` 映射为
  `claude-code→cc`、`codex→codex`、`pi→pi`),不要按模型名猜来源。主机只认这四个字段。
- 主机按用户当前已连接、可用于新任务的模型核验:`effort` 不是该模型的档位时去掉档位再核验;
  仍不可用就沿用用户原来选的模型。用户在任务里会看到一行说明(选了哪个模型、`reason`,或为什么没换)。
- 只想调推理强度时,把 `msg.data.route` 原样带回,只改 `effort`。
- 不想改就回 `allow`;超时、出错或不回,都沿用用户原来选的模型(这个节点没有"跳过"或"停止")。
- `reason` 最长 200 字符,会显示给用户,写短句,例如"写代码 92%"。
- `msg.data.modelId` 是用户选的模型 id;模型的声明与发布见 §4.6.3。
- 目前只在本机新任务里提供;在另一台电脑、SSH 主机上开的任务和多 Agent 协同不提供。

### 询问数据

`will-schedule-run`:

| 字段 | 说明 |
| --- | --- |
| `scheduleId` / `runId` | 自动化与本次运行 |
| `name` / `prompt` | 名称与指令(脚本模式 prompt 为空串) |
| `executionMode` | `agent` 或 `script` |
| `trigger` | `manual` / `cron` / `interval` / `once` |
| `firedAt` | 触发时间(ms) |

`will-routine-run`(兼容保留,不再触发):

| 字段 | 说明 |
| --- | --- |
| `routineId` / `runId` / `botId` | 例行任务、本次运行、所属伙伴 |
| `name` / `prompt` | 名称与指令 |
| `builtin` | 内置例行任务种类(如 `follow-up`),用户自建为 `null` |
| `triggerIds` | 本批触发来源 |
| `events` | 本批事件 `{ id, type, sourceId?, occurredAt, subject?, data }`,时间触发为空数组 |

`will-start-task`:

| 字段 | 说明 |
| --- | --- |
| `text` | 第一条消息正文;`/goal` 开的任务是目标内容(最长 20000 字符) |
| `attachmentCount` | 附件个数(不含附件内容) |
| `route` | 用户在模型选择器里原本选的 `{ agentKind, model, providerId, effort? }` |

不包含工作目录等本机路径。数据只用于判断,不要原样转发给不需要它的服务。

### 任务中的模型路由与请求处理

在 v3 清单声明 `subscribe: { hooks: ["will-start-turn", "will-model-request"] }`。安装／更新
确认分别展示权限，用户仍须在任务菜单的「任务插件」中选择；安装或启用不会替所有任务选择。
声明 `subscribe.defaultOn` 的纯优化插件除外（见下文「默认生效」）。没有选择时也不唤醒插件、不读取消息或模型目录。新任务选模保持原来的“一次”语义。

发送接入范围仅限 **App 内正常发起的新轮次**。个人 IM、官方 hook 和同轮插话不执行这里的
轮前准备或资料收集，也不通过这些入口装配／更新静态片段、安装逐请求回调。已经由 App
开启的 Pi 轮次仍沿用该轮的请求控制；已有会话内容不会因更换消息入口被清空。
`memory_search` 是共享工具，按下文的任务选择规则调用记忆提供者，不受发送入口限定。

`will-start-turn` 数据为 `{ sessionId, route, text }`，可回 `allow` 或完整 `route`。
路由复用插件模型的 `agentKind / providerId / model / agentDeviceId? / effort?`，本节点另接受
`fastMode: boolean | "ultrafast"`，只能选当前已连接且可用的组合。Claude Code、Codex、Pi
都在统一发送入口执行，切换复用任务自身的模型控制服务。

`will-model-request` 分两个阶段，均带 `{ sessionId, route, phase }`：

- `phase: "select"`：回 `route` 选本机 Pi 物理模型、推理强度和 Fast，或 `allow` 保留任务模型。
  使用 Pi 原生虚拟模型路由，实际响应记实际模型，不永久改任务的模型选择。
- `phase: "payload"`：额外带 `request`（供应商请求 JSON 正文，无连接密钥和认证头）。可回
  `{ type: "event-verdict", hookId, action: "transform", request: { ...msg.data.request, max_tokens: 2048 } }`。
  可以处理参数和正文（如成批折叠历史工具调用／结果，不改落库历史），包括模型字段；宿主校验请求结构仍合法及序列化后最多 4 194 304 字符（4 MiB），不按字段设业务白名单。
  后选插件读取前一个插件处理后的正文。日志只记任务、来源插件和处理阶段，不记录正文。
  - **Codex 子代理的原文取回工具**：返回 `transform` 裁决时，可在 `request` 同级的 `readbackTool` 字段填写本插件取回工具的名称：

    ```js
    cindy.send({
      type: 'event-verdict', hookId: msg.hookId, action: 'transform',
      request: transformedRequest, readbackTool: 'read_original',
    });
    ```

    `readbackTool` 须匹配 `/^[A-Za-z0-9_-]{1,128}$/`，并与同一插件实例的 `tools[].name` 一致；实际工具名还须符合[工具声明规则](plugin-tools.md)。该字段不传工具参数、不调用工具，也不授予权限。插件须自行保证折叠原文可由该工具取回。

    对需要取回检查的 Codex 子代理，宿主验证任务与子线程的关联、MCP 上下文、`ghost_call` 及该插件取回工具的可用性。所有 `transform` 裁决都受此检查，不论是否折叠内容。字段缺失或格式无效、工具不可调用或探测失败时，宿主跳过该插件的变换，继续使用该插件处理前的正文。处理期间线程身份、MCP 上下文或已验证的取回权限失效时，宿主放弃本次请求的整组变换并回退原始正文。

    主线程不要求声明此字段，旧插件在主线程保持原有行为；在受检查的子代理中，未声明取回工具的旧插件变换不会生效。不认识该字段的旧宿主不会执行此项检查，须按执行宿主版本核验兼容性。
  - 宿主可在 `msg.data` 上附加 `requestId` 和 `requestStartedAt`。同一次 payload 处理中的插件收到同一随机 ID。时间为宿主开始处理该请求的 Unix 毫秒值。两者均独立于供应商正文和插件回复用的 `hookId`，无需回传。
  - 收到 payload 不能证明请求已发送或已计费。另订阅 `turn` 后，可以用同一会话内的 `requestId` 关联 [回合用量](plugin-event-subscriptions.md#元数据旁听与消息钩子)。本机 Pi 主请求，以及经本机代理且能唯一核对用量的 Codex、Claude Code 请求支持此关联，包括已进入钩子的子代理请求。Pi 子进程和跳过钩子的子代理仅提供可核对的用量，不提供正文关联。ACP 用量分段暂不提供对应 ID。
  - **大载荷上下文（超过 1 MiB 触发三档压缩，上限 4 MiB）**：请求正文超过 1 MiB 时，宿主按三档（> 4 000 字符留 2 000 字符预览 → > 512 字符留 256 字符预览 → > 256 字符零预览）把超长字符串字段替换为占位符 `__cindy_retained__:<token>`，并在 `msg.data.retained` 附 `[{ token, chars, preview }]`。`token` 为按会话与原文内容派生的确定性 16 位十六进制句柄（宿主按当前账号持久化密钥派生的会话级 HMAC，跨重启保持稳定，不可猜测）：留存表按会话隔离，每个会话保留其**最近一次模型请求**的外置集合，跨轮未改动的历史长文本复用同一 `token` 且不重复写盘，退出最近请求的旧条目随即清理；当宿主总留存磁盘占用触达 512 MiB 上限时，超额新条目在写盘前直接跳过、读回如实返回空页，但不影响本次请求按内存快照逐字节还原。worker 空闲回收后仍可凭当前请求内的 `token` 通过 `cindy.host.call('lifecycle', 'original', { token, offset, limit })` 分页读回，也可通过 `cindy.host.call('lifecycle', 'verify', { checks: [{ token, sha256 }] })` 一次核对最多 512 个句柄是否与先前见过的内联正文 UTF-8 SHA-256 一致而无需读回全文；内容变动或不同会话生成不同 `token`。插件删除或改写旧消息即可完成折叠，未改动的占位符在返回 `transform` 后由宿主按本次请求的原文**逐字节还原**（保住前缀缓存）。
  - **冷启动预热**：任务开启新一轮发送准备时，宿主会对本任务选中的 `will-model-request` / `did-tool-result` / `will-tool-call` 插件及其按需 Node 工作进程做非阻塞预热，减少冷启动落入 1 秒请求预算的概率。
  - **优化失败放行**：支持 `onFailure: "skip-optimization"`，超时、报错、超出预算或遇到未支持引擎／直连路径时原请求照常发给模型，不中断对话。
  - **默认生效（`subscribe.defaultOn: true`）**：只声明优化节点的插件可声明。用户在安装确认里同意后，它对本机所有任务生效：任务对同一节点显式选了插件时以任务选择为准，默认插件排后；一律按 `skip-optimization` 运行，不会挡住或改坏请求；只进 `payload` 阶段。确认里单列一行「对本机所有任务生效，可读取发给模型的完整请求」。`defaultOn` 只能为 `true`，`hooks` 至少一项且全为优化节点，否则清单无效。

| 引擎 | 每轮开始前路由 | 每次模型请求前路由（`select`） | 每次模型请求正文处理（`payload`） |
| --- | --- | --- | --- |
| 本机 Claude Code | 支持 | 不支持 | 支持：本地代理层（不改落库历史；CLI 直连订阅不经代理时按任务策略放行） |
| 本机 Codex | 支持 | 不支持 | 支持：本地代理层（HTTP 与 WebSocket Responses，不改落库历史） |
| 本机 Pi | 支持 | 支持：原生虚拟模型 | 支持：原生 `before_provider_request`（大载荷由桥接就地外置与还原） |
| 本机 ACP 宿主模型路由 | 视引擎支持 | 不支持 | 支持：普通本地模型代理，限显式批准的伙伴或任务 |
| SSH／设备托管／自有账号直连的 ACP | 视引擎支持 | 不支持 | 不支持（`skip-optimization` / `allow` 放行） |

超时、整包安装批准失效、被停用、非法结果或不可用路由都走该任务为该插件设置的出错策略。`skip` 跳过
本次回复，`block` 停止并报错；插件不能更改出错策略。逐请求阶段发生时，Pi 已接受本次输入，
`skip` 通过 Pi 原生取消收尾，`block` 通过错误生命周期返回，不伪装成已完成的模型回复。数据只传给选中的插件和默认生效的插件。

任务上下文、记忆、原生工具与静态提示词的控制节点见 §4.6.2.1。

## 4.6.2.1 任务上下文、工具与系统提示

### 上下文与记忆提供者

在 `subscribe.hooks` 声明 `will-compose-context` 或 `will-search-memory`，安装确认分别展示权限。
用户在任务菜单的「任务插件」中分别选择，可以只用其中一种；不会为其它任务调用插件。

`will-compose-context` 数据为 `{ sessionId, text }`（当前消息）。

仅 App 内正常发起的新轮次询问该节点，只发送尚未附加引用历史、交接、应用资料或环境说明的
当前原文；IM、hook 和同轮插话不询问资料提供者。原生非模型命令沿既有判定跳过资料装配。
资料不进入自动审核的授权来源；原消息的附件边界和用户原话保持不变。

返回示例：

```js
cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'context',
  blocks: [{ id: 'project-notes', text: 'Retrieved project reference material.' }] });
```

每个块的 `id` 唯一、最多 128 字符；最多 32 块、正文合计最多 32768 字符。宿主给每组资料
加来源插件，再受同一附带资料预算约束。资料复用消息附带 `context` 的普通消息通道；不进
system prompt，不改变显示／落库的用户原话，也不进入自动审核的用户授权来源。原生控制命令
（如 `/compact`）不追加资料。`sessionContext: true` 仍只是工具参数里的任务／目录元数据，
不是模型上下文注入通道。

`will-search-memory` 数据为 `{ sessionId, query, type?, limit }`，只发送当前查询，不发送 Cindy
已搜到的记忆。返回：

```js
cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'memories',
  entries: [{ id: 'preference-1', title: 'Preferred format', type: 'reference',
    content: 'Complete memory content returned inline.' }] });
```

每批最多 50 项、全文合计最多 32768 字符；`id` 最多 128 字符、`title` 最多 256 字符，
`type` 可选 `user / feedback / project / reference`。来源 `sourcePlugin: { id, name }`
始终由宿主填写；插件自报的来源会被丢弃。结果全文直接在 `memory_search` 返回，不伪造本地
文件名，也不要求 Agent 再调用其它工具。多插件结果按用户选择顺序填充，所有提供者合计最多 **50 条**、`content` 正文合计最多
**32768 字符**；超出时截断，`memory_search` 返回的 `data.truncated` 为 `true`，被截短的
内联条目也带 `truncated: true`。标题、ID 和宿主来源仍受各自字段上限约束。
Cindy 原有结果与插件结果各保留自身排序，交替合并
并遵守调用者的总 `limit`；不同索引的分数不混排。

沿用现有 `cindy_memory` 的启用与账号／任务边界，不另建记忆库或额外工具。需已有记忆检索
可用；不开启记忆时保持原行为。提供者超时、停用、出错或给了非法数据时忽略其结果，Cindy
原有检索仍正常返回；这个节点只有“照常检索”的出错策略。源任务／账号失效后丢弃迟到结果。
Claude Code、Codex、Pi 都复用同一个检索入口；多插件仅调用任务实际选择的提供者。

### 原生工具生命周期

在 `subscribe.hooks` 声明 `will-tool-call` / `did-tool-result`，再由用户在现有「任务插件」中选择。
只依赖整包安装批准、启用状态和声明，不追加节点批准。选择变更复用引擎的运行时刷新：在途轮不被打断，
结束后回收旧实例，下次发送使用新选择。插件停用、更新、卸载或账号变化后，旧回包不能生效。
这类选择、安装或账号失效在调用前和结果后都按原生默认放行（no-op），不触发该插件的 `onFailure:block`。
仅支持本机执行的任务；SSH、远程供应商、共享访客与 Review 不装这些钩子。
没有选择时不装插件工具钩子、不复制工具参数或结果、不启动 RPC 或每工具计时器。

数据为 `{sessionId,engine,phase,toolName,toolCallId,input,result?,isError?}`，`engine` 是
`claude-code / pi`，`phase` 是 `call / result`；协议保留 `codex` 枚举，但此通道不为 Codex 装配钩子。
名称与数据按引擎原生语义保留，Pi MCP 使用原生网关工具名和输入。
失败且未执行的工具不保证有结果节点。

```js
if (msg.type === 'event' && msg.name === 'will-tool-call') {
  if (msg.data.engine === 'pi') {
    cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'tool',
      tool: { input: { ...msg.data.input, /* Pi 原生工具参数 */ } } });
  } else {
    cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
  }
}
```

`allow` 只是不反对，不授予权限。`block` 拒绝调用或停止原生后续处理；结果节点发生前的副作用不回滚。
`tool` 的字段为 `{decision?:'deny'|'ask',reason?,input?,result?,additionalContext?}`；不能返回
`decision:'allow'`。`input` 仅 Pi 调用前支持，Claude 不支持改参；`result` 只用于结果后。
多个插件沿既有控制节点串行处理，后一个收到前一个改过的输入／结果，补充上下文按顺序连接；
拒绝短路。Pi 实际执行与权限审核使用同一份变换后的参数。

| 能力 | Claude Code / SDK | Codex 0.167.2 | Pi 1.5.2 |
| --- | --- | --- | --- |
| 调用前 | 原生 PreToolUse：deny、ask、additionalContext；不支持改参，不接管 SDK 的钩子执行顺序 | 不接入：见下方原生信任边界 | cindy-bridge 的 tool_call：改参、block；仍走原有权限门 |
| 结果后 | PostToolUse 可替换结果、补上下文；PostToolUseFailure 只补上下文／停止，不能替换结果 | 不接入 | tool_result 可返回 `{content?,details?,isError?}`；停止使用原生 `ctx.abort()`，不会撤销工具 |
| 结果格式 | `tool.result` 为原生 updatedToolOutput | 不接入 | `tool.result` 为原生 tool_result 返回对象 |

Claude 的结果替换必须符合该工具的原生输出结构。Bash 使用含 `stdout`、`stderr`、`interrupted`、
`isImage` 的对象；用纯字符串替换会被原生忽略并保留原结果。可保留原结构，只修改需要的字段：
`tool: { result: { ...msg.data.result, stdout: "替换后的输出" } }`。
MCP 输出按原生语义透传；Cindy 不把字符串自动转成 Bash 结果，也不校正工具的输出 schema。
参见 [Claude PostToolUse 原生结果契约](https://code.claude.com/docs/en/hooks#posttooluse-decision-control)。

不支持的动作按任务所选 `onFailure: allow / block` 处理。Codex 没有下发工具结果的通道（内建 shell 在自身进程内执行），
返回 `result` 的裁决会被直接拒绝，不会静默吞掉；需要改写结果的插件应在 Codex 任务上声明
`onFailure: "skip-optimization"`，让原结果照常返回。单次事件／裁决 JSON 最多 1 MiB，
原生传输帧上限仍适用，不发送截断后冒充完整的数据。每工具等待独立，不消费轮前 5 秒预算。
静默超时或既有熔断后沿用引擎默认行为，不制造拒绝；正常送达的插件失败／不支持动作按任务策略处理。
超时不会取消已经执行的工具。

#### 大结果：预览 + 分页读回

超过 1 MiB 的**工具结果**不会让钩子失败，也不会被截断后当作完整数据交给你：

- `msg.data.result` 为预览：Pi 为文本块数组（合并文本前 4 000 字符 + 其余非文本块与 `isError`/`details` 原样），Claude Code 为原生结果对象中将最长字符串字段原地缩为前 4 000 字符（保持字段名与对象形态）。
- 同一份数据额外带 `retained: { token, chars }`。`chars` 是保留正文的字符数（不是整个载荷的
  JSON 长度），`token` 是不可预测的 16 位十六进制读回句柄。没有 `retained` 时你拿到的就是完整结果。

```js
// token 来自 did-tool-result 的 msg.data.retained 或 will-model-request 的 msg.data.retained[]
let offset = 0;
const parts = [];
for (;;) {
  const page = await cindy.host.call('lifecycle', 'original', { token: msg.data.retained.token, offset, limit: 20000 });
  if (page.isError) break;                       // 权限或参数问题，见下面的错误码
  const body = JSON.parse(page.content[0].text);  // { ok, text, nextOffset, chars }
  parts.push(body.text);
  if (body.nextOffset === null) break;
  offset = body.nextOffset;
}
```

- 每页最多 20 000 字符，`limit` 只能更小；`nextOffset` 读尽为 `null`。
- 越界、跨账号、已被淘汰或不存在的句柄返回空串 + `nextOffset: null`，不是错误，不要再重试。
  `chars` 是宿主实际保存的长度（句柄不存在或已淘汰时为 0），可能小于 `retained.chars`
  （单条过大时只保留前缀）。
- 只有声明了产生该句柄的控制点（`did-tool-result` 或 `will-model-request`）、启用、安装批准有效、
  且**当前任务仍选中该插件**时可读：畸形 token 或其它操作是 `INVALID_PARAMS`，未声明／未选中／批准失效是 `PERMISSION_DENIED`。
- **批量摘要核验**：`cindy.host.call('lifecycle', 'verify', { checks: [{ token, sha256 }] })` 复用与 `original` 相同的权限和账号隔离边界，按请求顺序返回 `{ ok: true, results: [{ token, status, chars }] }`，不向插件回传任何原文摘要。`checks` 为 1–512 项，`sha256` 为全文 UTF-8 字节的 64 位小写十六进制 SHA-256；`status` 为 `match`、`mismatch`、`unavailable`（句柄不存在、跨账号或底层文件缺失/截断，`chars` 为 0）或 `deferred`（单次调用未缓存字节达到 32 MiB 上限，可继续分批调用或回退 `original`）。单次调用不得混用来自多个伙伴交付／会话的别名（否则直接返回 `PERMISSION_DENIED`）。`original` 与 `verify` 共用同一个伙伴访问判定：在读盘前和唯一一次异步等待后各整体求值一次，两次结果必须完全一致（控制点声明与批准、任务选中、账号、交付与授权有效性、别名绑定），任一条件变化即整批 `PERMISSION_DENIED`，不回传部分结果；授权已失效的旧交付不再占用该插件的别名名额。不支持该操作的旧宿主返回 `UNKNOWN_TOOL`。
- 原文由宿主私有目录（`0o700` / `0o600`）或本机 Pi agent home 的 `tool-retention/<token>.txt`（UTF-16LE）保存：
  按会话隔离（并发会话互不挤出）：`will-model-request` 按每会话最近一次请求的外置集合留存、退出最近请求的旧条目随即连同文件删除，`did-tool-result` 每会话最多 256 条 FIFO 淘汰；全宿主共享 512 MiB 磁盘总上限，触顶时超额新条目在写盘前跳过、读回如实返回空页。崩溃残留一天后清理；不上传、不进日志，任务关闭、切号或宿主重启后失效。
  不向插件暴露任何宿主机文件路径。
- 预算按**实际发出的帧**（即预览）计，不按原文：60 M 字符的结果只要预览装得下就照常交给插件；
  只有预览自己超出帧上限时才按错误处理。调用节点的巨型参数照旧失败，收存只针对结果。

Codex 原生具备 PreToolUse／PostToolUse，且 `hooks/list` 可读取原生信任信息；但本通道不复制其内部
指纹算法、合成配置路径，也不建立额外线程来生成信任。因此不自动装配 Codex 插件工具钩子；
不会改用户 config、信任记录或启用全局 trust bypass，不能把原生能力表等同于本通道已支持。
Review 的 hooks 禁用与共享访客隔离保留。Pi 在既有 cindy-bridge 上接线；原生扩展与用户自行安装的扩展保持原顺序与能力。
原生实例启动时只为当时选中的点安装钩子；未选中的点不注册、不序列化、不发 IPC。
已装的点每次触发都实时读取当前选择与账号；在途选择或账号变化时，旧答复按原生默认处理，不额外拒绝。
各插件答复的安装校验沿用主干 apply 前后检查，不另做整段处理结束后的贡献者终检。
新加入此前未注册的点需要下个原生实例，保存设置不额外重建运行实例；已有点的新选择按下次触发读取。
这不承诺下一条消息会重新装配钩子，也不提供通用热更新机制。

这些节点不是全局 `aroundExecute`。插件自己提供的工具可在自己的 Node / JS handler 中包装执行、
计时和可安全重试的业务调用；通用取消沿用 `ghost_call` / Node 通道。不要重放任意 Bash、Edit 或网络写入，
也不要把超时解释成原操作未执行。只读审计优先使用现有任务事件／历史，不用同步钩子拖住每个工具。

### 静态系统提示词片段

v3 清单直接声明 `systemPrompt`，不要在 `subscribe.hooks` 写 `system-prompt`：

```json
"systemPrompt": [
  { "id": "style", "text": "Use the project's documented terminology.",
    "order": 100, "scope": "selected-task" },
  { "id": "coding", "text": "Explain the verification result after coding.",
    "order": 200, "scope": "selected-task", "agentKinds": ["cc", "codex", "pi"] }
]
```

正文是包内清单中的静态文本，不读取路径、运行脚本或展开模板。每项必须有唯一 `id`（最多
128 字符）、非空 `text`、整数 `order` 和 `scope: "selected-task"`；最多 32 项，正文合计
最多 32768 字符。`agentKinds` 可选，未写时对全部支持的引擎生效。当前唯一作用范围是用户
明确选择了本插件的任务，不能声明全局范围。

安装／更新确认单列显示完整片段、顺序、范围和引擎；更改这些内容仍参与整包更新确认，
不另存或请求片段的分项批准。插件详情也展示原文。用户随后在任务菜单的「任务插件」中选择系统指令提供者，从下一次
App 内正常发起的新轮次生效。片段先按 `order` 升序，再按 `插件 id:片段 id` 字典序排列；多个插件共用这个
次序，宿主还限制装配总量。只有任务已选择、整包安装批准有效且已启用的声明插件可以参与。停用、卸载或不支持
当前执行位置时，使用用户为该插件选择的出错策略。

片段进入真正的系统指令通道，放在原有固定前缀之后；未选择时提示词字节保持原样，不启动
插件。Claude Code／Codex 复用现有任务级系统指令尾段；Pi 使用原生 `before_agent_start`
在完整原生提示词之后追加。选择变化时宿主通过既有会话恢复流程更新下次运行，不改用户原话。

| 引擎与位置 | 静态系统片段 |
| --- | --- |
| Claude Code | 支持，现有任务级系统指令通道 |
| Codex | 支持，原生 developer instructions |
| 本机／SSH Pi | 支持，原生 `before_agent_start` |
| 设备托管 Pi | 不支持，设备传输尚无宿主静态片段入口 |

旧宿主会忽略未知 `systemPrompt`；运行期用 `control-points`
探测新能力，静态片段是否获准由返回的 `declared / active` 判断。

最小开发示例：[Runtime Context Example](examples/runtime-context/README.md)，含完整清单与可直接打包的 `main.js`。
