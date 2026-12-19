# 插件调用宿主工具 cindy.host.call

工具历史的显式 role、游标读取，以及自动化 Webhook / 插件 Node HTTP 的用法见
[读取工具历史与接收 HTTP 事件](plugin-history-and-http.md)。

运行中引擎的 MCP／active tools 原生入口见[原生工具目录](plugin-native-tool-catalog.md)。

插件可直接调用普通任务中 Agent 使用的宿主工具。宿主复用相同的工具处理器、数据范围和业务约束；插件没有当前任务，不借用其它任务身份。此接口与仅管理本插件所建任务的 `cindy.tasks` 分别声明。

## 只跑脚本读取宿主状态

定时任务选择只跑脚本时，沿原 `scriptConfig.capabilities` 分别声明 `settings.read` 或 `usage.read`。
这是定时脚本已有的能力白名单，不替代插件的 `agent.hostTools` 声明。
脚本通过原 `cindy-script/1` JSONL 的 `call` 帧调用以下方法，参数与同名宿主工具一致：

| 能力声明 | 方法 | 允许的参数 |
| --- | --- | --- |
| `settings.read` | `settings.list_provider_share_members` | `providerId?`、`device?` |
| `settings.read` | `settings.get_provider_share_model_access` | `providerId`、`memberId`、`device?` |
| `usage.read` | `usage.get_subscription_usage` | `providerId?`、`device?` |
| `usage.read` | `usage.get_provider_usage_history` | `providerId`、`device?` |
| `usage.read` | `usage.get_provider_group` | `providerId`、`device?` |

先调用免授权的 `host.capabilities` 查询方法及 `available`，再处理原 `call_result` 帧。
成功帧的 `result` 是同一宿主处理器的业务结果，不额外套 MCP `content`，不重新聚合或估算。
两种读取声明均不允许成员暂停／恢复、模型修改、账号登录、配置或其它相邻写操作；
原始供应商目录与 `subscriptionAccounts/read` 不在脚本白名单内。
伪造调用方身份参数被拒绝。没有服务装配时返回 `UNSUPPORTED_CAPABILITY`；旧 Host 没有方法时
返回 `METHOD_NOT_FOUND`。异机失败不退回本机，也不自动改用模型执行。

读取不启动 Agent，不消耗模型 token；原读取自身的本地、CLI 或网络成本仍存在。
额度沿用[订阅用量](plugin-host-tool-operations.md#读取订阅用量)的白名单投影，保留已知 `plan.type` / `plan.tier` 套餐字段；
用量和组状态保留原完整性标记与可见的成员／设备信息，组自动名称沿原投影去订阅身份。
不返回订阅登录邮箱、账号目录、内部身份指纹或凭证；账号切换和异机旧端行为沿同一宿主处理器。
额度分配、费用、停止线、到线暂停、定时恢复、看板和提醒由插件决定，宿主不增加这些策略。

## 声明与批准

```json
"agent": { "hostTools": ["history", "control", "scheduler"] }
```

| 组 | 服务 | 用途 |
| --- | --- | --- |
| `history` | `cindy_helper` | 任务列表、历史、搜索与标签读取 |
| `control` | `cindy_helper` | 任务运行、改名、移动、标签写入与项目管理 |
| `handoff` | `cindy_helper` | 工具目录中归属此组的协作能力 |
| `settings` | `cindy_helper` | 应用设置与运行配置，包括普通任务的应用默认模型 |
| `usage` | `cindy_helper`、`model-prices`、`provider-info` | [订阅用量、任务额度、已记录用量与供应商组状态](#供应商用量与组状态)、[本机覆盖价](#模型参考价查询)与[供应商路由详情](#查询供应商路由详情)，只读 |
| `scheduler` | `cindy_scheduler` | 定时任务管理 |
| `terminal` | `cindy_helper` | 宿主管理的命令、交互终端与后台作业 |
| `files` | `cindy_helper` | 授权目录的文件操作与监听；调用 `file_request` |
| `storage` | `cindy_helper` | 本插件存储接口与跨插件副本分享；调用 `storage_request` |
| `browser` | `cindy_browser` | 当前浏览器的统一自动操作工具 |
| `computer` | `cindy_computer` | 本机窗口、键盘和鼠标工具 |
| `ssh` | `cindy_ssh` | 已配置 SSH 连接与远程命令 |
| `docs` | `cindy_docs` | 插件私有目录内的文档生成、转换与读取 |
| `discovery` | `cindy_helper` | 查询执行宿主提供的服务、本插件声明与同账号电脑列表（`host_services`、`host_devices`） |
| `github` | `cindy_helper` | 读取 GitHub PR，并查询或管理本机和同账号电脑的任务关联 |
| `groups-read` | `cindy_helper` | 只读当前账号已加入的群聊列表、成员、消息与话题 |
| `groups-write` | `cindy_helper` | 以当前登录用户身份在已加入的群聊中发送消息、回复话题及表情回应（列入高风险授权摘要） |

各组在安装、更新确认和详情页展示。安装或更新确认是整体决定：接受即授予该版本 manifest 声明的全部已知能力，拒绝则不安装或不更新。已启用且整体安装批准有效的插件可直接调用已声明组，不另存分组批准，也没有补批入口。旧 receipt 中的分项批准字段读取时忽略，不迁移或清理数据。未知组按 Manifest v3 原样保存，当前宿主不支持。

## 调用与结果

逻辑页与随包 Node 工作进程使用同名接口：

```js
const result = await cindy.host.call('cindy_helper', 'list_sessions', { limit: 10 });
const schedules = await cindy.host.call('cindy_scheduler', 'schedule_list', {});
// archive_sessions 的参数与 Host 业务处理和 Agent 工具一致。
const archived = await cindy.host.call('cindy_helper', 'archive_sessions', {
  session_ids: [selectedSessionId]
});
```

返回值是原始 MCP 工具结果，包括 `content`、`isError` 和工具提供的其它字段；不添加 `data` 包装。可解析文本内容中的 JSON，但须先检查错误。接口不存在时提示宿主不支持；不要改用插件读写宿主文件。

需要目标任务的工具必须显式传目标参数（例如 `session_id` 或 `target_session_id`，以工具定义为准）。缺少目标时按工具返回参数错误或 `NO_SESSION_CONTEXT`，宿主不会替插件挑选任务。参数、设备寻址与返回结构均沿用对应 Agent 工具，可查该版本的 `list_tools` / `tool_schema`。插件能见的范围与普通用户任务一致，包含工具本身支持的跨设备范围。

整体安装批准有效、已启用且 manifest 声明对应组时，插件直接进入同一个 Host 工具处理器，不套用 Agent 的 MCP Full/Auto/Ask 逐次策略，也不自动弹出确认框或权限卡。真实 Agent 执行继续使用它自己的权限机制。调用仍核对账号、安装目录与批准版本、启用状态和声明组；停用、卸载、撤销安装批准或账号变化使旧请求失效，Host 原有业务准入与写入检查继续执行。

本入口仅支持表中服务的已声明组。插件管理（`ghost_*` 等）、用户代输入或 `ask_owner`、应用更新和反馈不开放。Node 子进程不提供此 API；应由声明的插件 Node 工作进程调用。

其他 AI 工具历史的 `scan_importable_sessions`、`get_session_import_status`、`import_sessions` 对插件统一返回 `UNSUPPORTED_CAPABILITY`，即使已批准 `control` 或 `history`。扫描和状态查询会触发宿主既有的中断导入恢复，因此本入口不将它们作为只读查询开放；Agent 和设置页保留原行为。

底层管子消息为 `{type:'host-tool-request',server,tool,args}`。身份由宿主从逻辑页或 Node 私有通道核验，不接受参数中的 `pluginId`、`sessionId` 或账号作为调用方身份。旧宿主和未提供此能力的执行宿主应按不支持处理。

大工具结果或大上下文请求的原文用独立服务名读回，不占上面任何能力组：

```js
const page = await cindy.host.call('lifecycle', 'original', {
  token: msg.data.retained.token, offset: 0, limit: 20000
});
// content[0].text 是 { ok, text, nextOffset, chars }；nextOffset 为 null 表示读完。
```

只有声明对应控制点（`did-tool-result` 或 `will-model-request`）、启用、安装批准有效、且当前任务
仍选中该插件时可调用；每页最多 20 000 字符，越界、跨账号或已淘汰的句柄返回空串 + `nextOffset: null`
（不是错误）。原文由宿主私有受控目录保存并按会话隔离，不暴露宿主机路径，退出最近一次模型请求、触及全宿主磁盘限额跳过、任务关闭、切号或宿主重启后失效。
完整语义见 [控制节点](plugin-control-points.md#大结果预览--分页读回)。

## 模型参考价查询

模型参考价是公开目录数据（无用户内容、无凭证、无副作用），与 lifecycle 同级作为内建只读通道开放，
不需要在 manifest 声明宿主工具组；调用仍要求插件已安装、已批准且启用：

```js
const page = await cindy.host.call('model-prices', 'quote', {
  models: ['glm-5.3-flash', 'z-ai/glm-5.4']
});
// content[0].text 解码后为 { ok, at, source, quotes, capabilities? }。
// 每个查询名对应一个 { model, quotes }，没有匹配报价时返回空数组。
```

公开参考价来自宿主模型目录。快照级来源为 `source: 'model-registry'`，同一模型可按
`quotes[].providerId` 区分各供应商的价格。

已批准且声明 `agent.hostTools: ["usage"]` 的插件可以在同一响应中读取执行宿主当前账号的匹配覆盖价。
覆盖价以 `source: 'user-override'` 单列在公开参考价之后，按 `providerId`、`modelId` 与
`agents` 选用。宿主仅投影报价字段，独立的连接价格、凭证和设置记录不在响应中。支持此读取时
`capabilities.userOverrides === true`，空覆盖价存储也会返回此标记。缺少标记时仍可使用公开报价。

名称匹配自带归一化：Claude Code 的日期型 wire id（`claude-sonnet-4-6-20260701`，含或不含
`anthropic/` 前缀）会归一到稳定路由 id；裸家族别名（`opus` / `sonnet` / `haiku`）按目录
声明序取第一条 `claude-<family>-` 路由（服务端策展的当前家族）。传原始上报名即可，不需要
插件侧预处理；但同一个名字在目录真不存在时返回空数组，不要把空数组当异常重试。

同一 `providerId + modelId` 在不同引擎下可能有不同价目，因此每条报价带 `agents`：只列这份价目
在其下已确认的引擎（`claude-code` / `codex`，来自目录的 route 维度），`pi` 表示引擎无关解析
（按 provider/模型路由，不传引擎）。相同价目合并标签，不同价目分别成条。先在同一 provider 和模型
中找 `agents` 包含当前引擎的报价，缺失时取带 `pi` 的通用价，两者都没有则显示未知。

匹配大小写不敏感，支持 `provider/model` 写法：先按原名查，未命中时只剥最外一层前缀再查
（`vendor/glm-5.4` → `glm-5.4`；`a/b/c` → `b/c`，不会削成尾段 `c`）。provider 前缀命中时优先
返回该 provider 的报价。单次最多 64 个名字，非字符串与空名字被跳过。每条报价的未定价字段
（`cacheReadPerMtok`、`cacheCreatePerMtok` 等）返回显式 `null`。公开报价标为
`provider-reference`，快照级 `at` 是这次投影的时间。承载进程没有接上公开目录时返回 `ok: false`
与 `pricing_directory_unavailable`，不会用空 `quotes` 冒充「目录未收录」——后者会被算成零价。

报价完整保留目录的计价结构：`inputTokenPriceBands` 是上下文长度分档价（`minInputTokens`
含、`maxInputTokens` 不含，未列的字段沿用基线价），`priority` 是目录声明的快/优先档价目
（同样可带分档）。估算长上下文或快档运行的费用时必须用这两项，只用基线价会算错。分档与
快档也计入价目身份：分档不同的报价不会跟基线报价合并成一条。

执行环境没有接上公开目录时（例如尚未接线的承载进程），调用返回 `INVALID_PARAMS`，
`message` 为 `pricing_directory_unavailable`，而不是“全部未收录”的空成功。

调用前先看能力位，避免在旧宿主上盲目试错：

```js
const caps = await cindy.host.capabilities();
const canQuotePrices = caps?.ok && caps.features['models.publicPrices'] === true;
```

- `models.publicPrices` 与 `model-prices` 通道由同一个目录接线状态决定：位为 true 时调用可用，
  位为 false 或宿主尚未接上目录时调用得到 `INVALID_PARAMS`，`message` 为
  `pricing_directory_unavailable`。
- 远程与多机场景以**执行任务的宿主**为准：插件逻辑页跑在哪台电脑，`capabilities()` 反映的就是
  那台电脑宿主的能力；手机或另一台电脑上的界面只是展示层，不代表逻辑页所在宿主支持该位。
- 旧宿主不认识 `models.publicPrices` 时该键缺失（undefined），按不支持处理：保留插件内置的
  价格快照兜底，并在展示层注明快照来源与日期。该通道的任何错误都按「通道不可用」降级：
  不当致命错误、不重试、不提示用户重新授权。已知形态供诊断参考——旧宿主对未知服务名返回
  `PERMISSION_DENIED`（与「插件未批准/未启用」同码，所以更不能当成权限问题）；新宿主对未知
  工具名返回 `UNKNOWN_TOOL`；目录未接线返回 `INVALID_PARAMS` 与
  `pricing_directory_unavailable`。

## 查询供应商路由详情

声明并获准 `agent.hostTools: ["usage"]` 后，使用内建只读槽位查询当前线路：

```js
const result = await cindy.host.call('provider-info', 'inspect', {
  providerId: 'openai', modelId: 'gpt-6.2-sol', agentKind: 'codex', sessionId
});
const snapshot = JSON.parse(result.content[0].text);
```

`providerId` 必填，其余参数可省略。传入 `sessionId` 时宿主只在当前账号任务库中校验并定位账号绑定。
`modelId` 用于筛选模型独占窗口，`agentKind` 用于区分供应商的不同引擎线路。

成功结果包含 `at`、`providerId`、`connected`、`topology`（`local/device/shared/group`）、
`accessKind`（`subscription/api/managed/unknown`）和 `billingMode`（`subscription/quota/metered/unknown`）。
已知套餐以 `plan: {label,type,tier}` 返回。额度包含 `status`、`updatedAt`、`windows` 和可选 `balances`。
窗口按通用优先、短周期优先返回，含已用／剩余百分比、时长和已知的 `capacity` 估算。
余额提供货币或单位、剩余、总量与重置时间。只有已知周期才提供窗口，月窗口可标为 30 天。
读取及重置时间均为 Unix 毫秒，未知值为 `null`。
已识别订阅的缓存缺失时额度为 `unavailable`，已过期为 `stale`。按量线路通常为 `quota: null`。
有多个候选且无法确定实际线路的组返回 `unknown`。插件应把这些状态保留为未知或过期。
宿主只读取当前账号已有缓存，沿用分享可见性。结果不含账号标签、凭证、设备指纹或地址。
旧宿主若拒绝此槽位，按不支持处理。

## 项目、任务和应用默认模型

- 已声明 `control` 的插件用 `list_projects`、`create_project`、`get_project_info`、`get_project_icon`、`update_project_info` 管理当前账号项目。需要时用 `device` 选择同账号已授权电脑，能力以目标宿主的版本为准。`rename_project` 和 `remove_project` 管理本机项目，使用 `list_projects` 返回的 `working_dir`。移除只改变项目的可见性。
- `move_session` 接收本机目标 `session_id` 和已登记项目的 `working_dir`，用 `null` 移出项目。`rename_sessions` 接收 `changes[].session_id`，先预览，再用同一批变更和返回的 `confirmation_token` 确认写入。
- `history` 读取标签，`control` 写入标签。`get_task_tags`、`add_task_tags`、`remove_task_tags` 必须提供非空 `session_ids`，省略返回 `INVALID_ARGS`。`find_tasks_by_tag` 与指定任务的标签操作沿用 Agent 的普通任务范围，排除伙伴任务。全局删除标签沿用预览与确认流程，换插件或账号后需要重新预览。
- `get_app_default_model` 与 `set_app_default_model` 使用 `settings` 组。先读取可用的模型 ID，再修改执行电脑的普通任务默认值。已有任务覆盖和伙伴模型配置保持原样。
- `set_current_session_title`、`create_task_worktree`、`get_shared_task_state`、`create_shared_task_invitation` 只作用于调用任务。插件调用返回 `UNSUPPORTED_CAPABILITY`。例如调用 `set_current_session_title` 时，合法的 `{ title: '计划' }` 也会得到该错误。

## 查询执行宿主的能力

整体安装批准有效且声明 `agent.hostTools:['discovery']` 后调用：

```js
const result = await cindy.host.call('cindy_helper', 'host_services', {});
const { scope, services } = JSON.parse(result.content.find(item => item.type === 'text').text);
```

`scope:'local'` 指执行插件的电脑，`services[]` 含 `group/server/tools/available`，有工具时另有示例 `entryTool`。
不可用时 `reason` 为 `unsupported`（未提供）或 `disabled`（宿主开关关闭）；无法读取开关时为 `unavailable`。
插件调用另含每组 `declared`，不返回独立 `approved` 状态；这是宿主现查的本实例声明，不接受自报身份，也不查询其他插件数据。
`entryTool` 是该服务的一个现有工具入口；目录查询不执行工具、不启动服务、不读取凭证或内部路径。
`available:true` 只说明宿主已接入且允许使用该服务；外部账号、浏览器连接、驱动安装和系统权限仍由原工具检查。
服务注册替换后目录重建，开关、声明和整体安装批准每次现查。Node Host 缺少生产调度器等服务时明确返回不可用。
普通 Agent 使用同一个 helper 工具查询服务，不附插件批准字段。查询能力不会赋予安装、停用或撤销其他插件的权限。

### 发现同账号电脑（`host_devices`）

声明 `agent.hostTools:['discovery']` 且整体安装批准有效后，无需另申 `history` 即可只读发现同账号电脑列表：

```js
const result = await cindy.host.call('cindy_helper', 'host_devices', {});
const { devices, crossDeviceAvailable, stale, partial } = JSON.parse(result.content.find(item => item.type === 'text').text);
```

- `devices[]` 含本机（`deviceId:'local'`、`local:true`）及同账号其他电脑的精确 `deviceId`、`deviceName`、`online`、`available`；不可用时附 `unavailableReason`（`REMOTE_DEVICE_OFFLINE` 或 `REMOTE_DISABLED`）。
- `available` 与 `unavailableReason` 仅表示当前账号下普通远程控制跨机宿主调用是否可用，不代表后续远程插件共享开关状态；未开启远控的同账号电脑仍会以 `available:false` 列出。
- `crossDeviceAvailable` 仅表示当前宿主是否接入同账号设备目录：Desktop 已登录云账号时为 `true`；未登录云账号或 Node Host（无设备目录）时均返回本机项并标注 `crossDeviceAvailable:false`。
- 当设备目录来自过期缓存或拉取不完整时，宿主分别透出 `stale:true` / `partial:true`；遇到这两个标记或跨机调用失败/离线时，须按不完整结果处理，不能把已返回设备的合计当作全部设备总数。
- 返回的 `deviceId` 可直接传给各已获准宿主工具（如 `usage`、`history`、`settings`、`github`、`control`）的 `device` 参数，跨设备执行沿用目标电脑现有的远程控制前提。
- 列表不含手机（iOS / Android / HarmonyOS）、非 Cindy 应用、SSH 主机、跨账号或共享任务访客；不会开启远程控制，也不读取目标电脑的数据。存量已批准 `discovery` 组的插件升级宿主后可免重批调用本工具。

## 查询 GitHub PR 与任务关联

在 manifest 中声明 `agent.hostTools: ["github"]`。整包安装或更新批准后，Desktop 逻辑页与随包 Node 工作进程可以调用
`get_pr_status`、`get_pr_changes`、`get_pr_details`、`find_pr_sessions` 和 `manage_session_prs`。
PR 选择器为 `{url: "https://github.com/owner/repo/pull/123"}` 或 `{repo: "owner/repo", number: 123}`。
省略 `device` 时使用本机，指定同账号已连接电脑的 ID 时由目标电脑执行。GitHub 数据读取使用目标电脑的现有 GitHub 登录。

```js
const result = await cindy.host.call('cindy_helper', 'find_pr_sessions', {
  pr: {repo: 'owner/repo', number: 123},
  device: selectedDeviceId,
});
```

反查只读目标 Cindy 任务库，无需 GitHub 登录。返回 `source_device`，以及零条或多条 `sessions`，
每条含 `session_id`、`title`、`status` 和可打开的 `sessionUrl`。远端的任务 ID 带 `deviceId::` 前缀。
每页默认 50 条、最多 100 条，`has_more` 为真时传回 `next_cursor` 作为同一查询的 `after`。
结果仅包含当前可见任务的有效关联。查询不会建立关联或启动自动跟进。

调用 `manage_session_prs` 必须明确传 `session_id`，操作有 `list`、`attach`、`detach`、`restore`、`pin`、`unpin`、`reorder`。
可以同时传 `device` 指定电脑，或用 `deviceId::sessionId` 指定任务归属。关联变更由目标宿主记录真实插件来源。
目标电脑只支持原方法时，反查和插件写入的调用端会收到 `GITHUB_READ_UNSUPPORTED`，目标不会执行写入。
旧执行宿主和当前 Node Host 未提供这组工具时，按执行宿主不支持处理。
离线或不可用的电脑须按失败处理，只有成功回包中的空列表表示没有关联。

## 读取与参与群聊

群聊能力按最小权限拆分为两个独立能力组，插件按需分别声明：

- **`agent.hostTools: ["groups-read"]`（只读）**：开放 `list_groups`、`get_group`、`search_group_messages`、`read_group_messages` 和 `list_group_threads`；不授予任何发言或互动权限。
- **`agent.hostTools: ["groups-write"]`（写入，列入安装/更新高风险摘要）**：开放 `send_group_message`、`reply_group_thread` 和 `set_group_reaction`；不自动授予读取权限。需同时读写的插件应显式声明 `["groups-read", "groups-write"]`。

整包安装或更新批准且启用后，Desktop 逻辑页、无头 Node Host 与随包 Node 工作进程均可按已批准组调用对应工具：

```js
const groups = await cindy.host.call('cindy_helper', 'list_groups', {});
const messages = await cindy.host.call('cindy_helper', 'read_group_messages', {
  group_id: selectedGroupId,
  limit: 30,
});
const sent = await cindy.host.call('cindy_helper', 'send_group_message', {
  group_id: selectedGroupId,
  text: '同步本周进展',
});
```

- **显式目标与账号范围**：插件没有当前任务上下文，除 `list_groups` 与跨群检索 `search_group_messages`（省略 `group_id` 时检索当前账号已加入的全部未归档群）外，其余工具必须显式传入 `group_id`（UUID 或精确群名）；省略或传 `"current"` 返回 `GROUP_REQUIRED`。所有读写均限定于当前登录账号已加入的群聊，未登录或云端群聊未就绪时返回 `CHAT_UNAVAILABLE`。
- **身份边界与安全守门**：插件没有伙伴身份，`send_group_message` 与 `reply_group_thread` 传入 `as_teammate: true` 时立即返回 `TEAMMATE_IDENTITY_UNAVAILABLE` 并拒绝发送；合法写入均以当前登录人类用户身份执行。共享访客回合触发的调用、无法核实归属的 `callId`、停用插件、撤销安装批准或账号切换均立即返回 `PERMISSION_DENIED` 且不执行写入。
- **能力探测**：调用前可通过 `cindy.host.capabilities()` 分别检查 `hostTools` 中 `group: "groups-read"` 与 `group: "groups-write"` 的 `available` 状态；未接通群聊服务或旧宿主不支持时按不可用降级。

## 服务依赖与生命周期

`agent.hostTools` 同时说明插件使用哪些宿主服务，不再另填一份服务依赖清单。
宿主在每次 `host.call` 时解析当前 provider、开关和批准；先查 `host_services` 可以提示执行电脑缺少的服务，
实际调用仍必须处理 `HOST_NOT_READY` / `UNSUPPORTED_CAPABILITY` 和原工具错误，不能把一次发现结果当授权。
缺少某项服务不自动停用整个插件；插件可继续提供不依赖它的功能，用户也能保留设置、停用或恢复插件。

动态安装和开发迭代继续走现有 Forge 安装所选实例的流程，同版本更新亦可；不要经宿主工具入口管理其他插件。
批准版本、启用状态和账号变化使旧调用失效。逻辑页退出和 Node Worker 显式停止走各自宿主的同一资源清理入口，
释放网络连接、文件监听、终端和电脑观察/驱动连接；旧电脑快照不能用于新一轮操作。
已注册的浏览器执行端继续由原 bridge 的 reconcile/prepareUpdate 接管，用户选择不被插件代码替代。
持久数据仍按原卸载、换源和作品库规则处理；运行资源退出本身不删除 KV、凭证或作品。

Node Worker 的自然退出与闲置回收继续沿用已有生命周期；宿主管理的终端作业不因一次 Worker 请求结束而重放。
执行 Host 退出后没有进程或服务自动恢复承诺，应重新查询。随包 Node/CLI 的第三方依赖按
[Node 打包规则](plugin-node-worker.md#4123-打包和生命周期红线)预先打入包，不在用户电脑另建安装器或下载可执行代码。

## 使用与提供宿主服务

四个服务复用 Agent 的同一 registry、参数校验和宿主处理器，直接传具体工具名：

```js
const status = await cindy.host.call('cindy_browser', 'browser', { action: 'status' });
const windows = await cindy.host.call('cindy_computer', 'list_windows', {});
const hosts = await cindy.host.call('cindy_ssh', 'ssh_list_hosts', {});
const document = await cindy.host.call('cindy_docs', 'make_docx', {
  outPath: 'documents/report.docx', markdown: '# Report\n\nContent'
});
```

浏览器使用用户已选择的后端；切换到「我的浏览器」、recipe、upload 等保留现有参数与业务校验，插件不追加风险确认。
插件没有任务归属，选中侧边栏 `rsb-webview` 时返回 `BROWSER_RUNTIME_ACTION_FAILED` 并明确不支持；
不会借用当前界面任务。专用浏览器与「我的浏览器」仍可用，原 Agent 和 UI 行为不变。
页面中的用户私密输入保护保持生效，插件不能调用代输入确认或取得秘密。依赖真实任务的文件授权
仍须由原工具确认上下文；缺少上下文时保留其错误，不借用正在前台的任务。
电脑观察快照按插件实例保留，停用、换版或账号变化后失效。录制等文件操作和文档工具的根目录
为本插件私有文件目录；文档不能用路径参数越界。需要读取产物字节时另声明 `fs:true`，
通过 `cindy.fs({op:'read',root:'data',path:'documents/report.docx'})` 读取；不能从宿主内部路径获取其他数据。
SSH 使用当前账号已配置的连接池，沿用原连接管理；插件不追加风险确认，私钥或认证值不进入插件。
每个执行 Host 必须已提供对应服务；Node Host 插件复用已有 browser 平台 provider。
Node Host 的插件 computer 调用与未装配的 scheduler、SSH 和文档服务返回
`UNSUPPORTED_CAPABILITY`，不会因 manifest 声明自行安装或启动第二套实现。

媒体生成继续使用已有 `cindy.media` / 模型目录接口；当前没有独立媒体 MCP server，
不声明不存在的 `media` 工具组。

提供浏览器实现请沿用 [`browserExtension.pageControl`](plugin-browser-extension.md)。普通插件可随包提供
扩展并实现既有页面控制契约，用户在详情页选择它作为「我的浏览器」执行端；Agent、Cindy 与其他
获准 browser 组的插件都消费相同后端。无需注册新的服务中心，不能从插件代码替用户激活自己。
停用、卸载、换版和来源变化撤销旧桥接，已有配对和用户选择按原实例保存，多个实现不静默混用。

## 供应商用量与组状态

按要回答的问题选择宿主入口。

| 想知道什么 | 选哪个工具 | 怎么读结果 |
| --- | --- | --- |
| 一台电脑上已连接的 Claude / Codex 订阅账号用了多少 | [`get_subscription_usage({providerId?,device?})`](plugin-host-tool-operations.md#读取订阅用量) | 按账号返回套餐与用量窗口。支持本机或同账号已授权电脑。`resetsAt` 是秒，`updatedAt` 是毫秒，两者都可能为 `null`。 |
| 这个任务当前实际执行来源还剩多少额度 | [`get_session_quota({sessionId})`](#读取任务额度) | 由宿主解析本机、同账号已授权电脑或获准的分享来源。返回可确认的窗口或余额，时间统一为毫秒。 |
| 某个模型的公开参考价是多少 | [`model-prices` 的 `quote`](#模型参考价查询) | 独立只读通道，无需 `usage` 声明。按 provider 和模型先找引擎价，再回落到 `pi` 标签的通用价。 |
| 指定供应商或待发线路按什么计费，还有多少可确认的额度 | [`provider-info` 的 `inspect`](#查询供应商路由详情) | 需要 `usage`，读取线路的计费方式、套餐及额度缓存，时间统一为毫秒。 |

声明 `agent.hostTools:["usage"]` 的插件与 Agent 调用同一宿主只读处理器，不需要当前任务或伪造 sessionId。
不声明 `usage` 的旧插件权限不变；manifest 新增 `usage` 声明走既有整体安装确认。
已声明且获整体安装批准的 `usage` 插件可调用该组内的读取，宿主新增组内工具不触发补批、分项批准或逐次确认。
`usage` 也涵盖按日/型号记录的用量和估算费用，以及供应商组配置/状态和可见成员/设备信息。
跨电脑读取仍限同账号已授权设备。以下读取须声明 `usage`，独立于 `settings`。

### 读取供应商历史用量与组状态

```js
await cindy.host.call('cindy_helper', 'get_provider_usage_history', {
  providerId: selectedProviderId, device: 'local'
});
await cindy.host.call('cindy_helper', 'get_provider_group', {
  providerId: selectedProviderId, device: selectedComputerId
});
```

沿原工具返回 MCP 结果；文本 JSON 中的 `ok` 是工具回执，其余数据保持原接口形态。
`list_model_providers` 和 `configure_model_provider` 的 `subscriptionAccounts/read` 仍要求目标电脑的本机任务上下文，
不对无 Session 的插件开放；`usage` 不授予账号管理、登录、文件读取或设置权限。
不返回订阅登录邮箱、CLI 配置目录、内部账号指纹、API key、OAuth token、授权请求头、登录文件内容或私钥。

`get_provider_usage_history({providerId,device?})` 原样返回已有 usage-history：`providerId/todayKey/coverageStart/self/relays/members`。
日期取供应商所在电脑的本地日，每行含模型、turns、inputTokens、outputTokens、cacheCreateTokens、cacheReadTokens 及原估算 amount；
成员项包含 shareId/memberId，中转项包含 deviceId/deviceName，后者可为空。会暴露原 owner 可见的使用日期、型号和成员/设备信息，
不含任务正文或平台凭证。`coverageStart` 非空表示裁剪，边界日也可能不完整；为空只表示未发现回包裁剪，不证明源账本完整。
当天仍累积，缺失不当零。原查询仍可能估价并使用已有价格来源；没有模型 token 消费不等于没有 API/进程成本。
筛选、合并、费用与停止线由插件计算。

`get_provider_group({providerId,device?})` 返回原 ProviderGroupView，包括组配置、成员/设备标识、设备与供应商显示名、
可见 ownerName、appVersion、state、running、并发/暂停配置、冷却及已知 quota。插件返回中的当前 `members[].providerName`
和 `config.members[].providerName` 快照，若为宿主生成的 `Claude · 登录身份` 或 `OpenAI · 登录身份`，只保留品牌；
不修改原视图、普通名称或 Agent/UI 的显示。原本可见的 reshare 还可能包含受邀成员的
memberId/displayName/avatarUrl 和批准状态。分享来的电脑仍沿原匿名与额度可见性边界；缺 quota 是未知，不是零。
两个读取的 device 默认本机，异机只经既有同账号授权管理通道，旧端不支持就明确报错，不退回本机数据。
不新增页面轮询、跨电脑额度协议或宿主聚合；额度分配、暂停/恢复策略、看板与提醒属于插件，不能保证严格零超用。

### 读取任务额度

声明 `agent.hostTools: ["usage"]` 后可调用 `cindy.host.call('cindy_helper', 'get_session_quota', { sessionId })`。
宿主在当前 Cindy 账号的任务库中定位该 ID，按当前生效路由查找绑定账号的额度。调用无需 `history`，也无需传设备参数。
本机和同账号电脑返回可确认归属的订阅账号额度。分享来源沿用「允许查看剩余额度」，当前接入 `xd` 分享的单账户余额或不限额。
任务不存在、无可确认的额度或读不到执行端时，返回 `{ok:true,status:'unavailable'}`，插件应清除该任务的旧读数。
SSH 执行、插件引擎及跨机订阅任务尚无原生会话时也返回该状态。

可用读数包含 `status`（`available`、`stale` 或 `unlimited`）、`source`（`local`、`device`、`shared`），
以及已知的 `windows`、`balance` 和 `updatedAt`。时间是 Unix 毫秒。窗口包含类型、已用百分比、时长、
重置和更新时间。余额包含剩余值、总额、单位及重置时间。缺失值按未知处理。
结果不含任务内容、设备或账号标识；旧宿主若未提供工具，应按不支持处理。

## 更多宿主工具

[应用设置、订阅用量、定时任务和任务操作](plugin-host-tool-operations.md)
