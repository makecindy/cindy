# 宿主设置、定时任务与任务操作

[宿主工具入口、权限和调用方式](plugin-host-tools.md)

## 定时任务与应用设置

`settings` 组也提供供应商分享成员工具。先用 `list_provider_share_members({providerId?,device?})`
查询精确的 `providerId` 与 `memberId`；只返回自己分享的成员 id、名字和状态，不包含分享给我的供应商。
`device` 默认本机，另一台电脑必须属于同账号并已授权远控；沿用现有 Device Link 管理入口，旧端明确不支持。
名单复用原 `owned` 的 `includeUsage:false` 读取，不计算历史用量或激活管理页快速轮询；缺少明确回执的旧电脑返回
`UNSUPPORTED_CAPABILITY`，不会反复退回完整读取。暂停/恢复仅需 memberId，模型范围需要 providerId 与 memberId。

```js
await cindy.host.call('cindy_helper', 'set_provider_share_member_status', {
  memberId: selectedMemberId, status: 'pause' // 或 resume
});
const access = await cindy.host.call('cindy_helper', 'get_provider_share_model_access', {
  providerId: 'anthropic', memberId: selectedMemberId
});
// 从 access 的工具结果读取准确型号 id，再提交完整名单。
await cindy.host.call('cindy_helper', 'set_provider_share_model_access', {
  providerId: 'anthropic', memberId: selectedMemberId, models: selectedModelIds
});
```

关闭分享会立即打断该成员在跑的任务，成功回执不等全部关停完成；恢复只允许后续消息，不自动续跑。
模型名单 `null` 跟随供应商范围，`[]` 禁止所有模型；不改成员预算等其它设置。调用超时或失败可能已产生
副作用，先查询，不自动重发。插件不借用任务身份，也不新增逐次审批或分项补批；受邀者不能通过该入口
获得分享者的管理权限。未装配供应商分享服务的 Host 不提供这些工具。
共享任务中的 Agent 按任务权限可管理用户的分享成员。

`settings` 组还提供供应组与供应商级开关，规则与设置页相同，改的是供应商所在电脑上的全局设置：
`configure_provider_group({providerId,device?,change})` 的 `change.action` 为 `get`、`candidates`、
`save`(选法 `expiring`/`order`、`autoSwitch`、`allowFast`、`add` 候选 key、`remove`、`update` 成员的
`paused`/`limit`/`weight`、`order`)或 `delete`。`save` 与 `delete` 按刚读到的组条件写入，期间组被改过时返回
`PROVIDER_GROUP_CHANGED` 且不写入；提交前被拒绝的修改返回 `INVALID_CHANGE`。
`configure_provider_policy({providerId,device?,change})` 用 `{action:'get'}` 读取 `allowFast` 与
`shareVisibility`，用 `{action:'set',setting:'allowFast',value}` 或
`{action:'set',setting:'shareVisibility',value:{quota?,usage?}}` 修改；供应商没有 Fast 开关时返回
`UNSUPPORTED_CAPABILITY`。返回给插件的组视图与候选沿用 `get_provider_group` 的投影，不含订阅账号身份。

### 读取菜单栏供应商额度

声明 `agent.hostTools: ["usage"]` 并获安装批准后，调用 `get_provider_account_usage` 读取与目标电脑菜单栏同源的额度。省略 `providerId` 会列出可见的本机来源，也可用返回的 `providerId` 筛选某个供应商。支持 Kimi Code 等供应商和声明了 `reportsUsage` 的插件引擎。

```js
const result = await cindy.host.call('cindy_helper', 'get_provider_account_usage', {
  providerId: selectedProviderId
});
```

默认读取执行插件的电脑。传入 `device` 可查询同账号已授权的另一台电脑；离线、权限撤销或版本不支持时返回错误。分享来源的任务额度请用 [`get_session_quota`](plugin-host-tools.md#读取任务额度)。

成功回执的文本 JSON 中，`accounts` 每项包含 `providerId`、`status`、`windows`、`balances` 和 `updatedAtMs`。
窗口的 `usedPercent` 是已用百分比，`resetsAtMs` 和账号的 `updatedAtMs` 是 Unix 毫秒。插件引擎提供适用模型时，`windows[].models` 列出对应的模型 ID，可区分同名窗口。
货币余额使用 `{ currency, amount }`，零是有效读数。缺失值表示未知。账号状态为 `available`、`unlimited`、`stale` 或 `unavailable`。即使 `accounts` 为空，也要检查顶层 `status` 以区分过期和无读数。
供应商报告积分或剩余请求次数时，可从 `quotaBalances[]` 读取 `unit`、`remaining`、`total` 和 `resetsAtMs`。有些额度还带有 `expiresAtMs`。例如 Copilot 剩余 0 次高级请求时，`unit` 为 `premiumRequests`、`remaining` 为 0。供应商未报告百分比时，`windows` 可以为空。不限量账号的 `unlimitedResetsAtMs` 可用于显示已知的周期重置时间。以上时间均为 Unix 毫秒，旧版宿主可能省略这些字段。
Codex 账号的 `updatedAtMs` 取返回窗口和 credits 中最新的已知观测时间；任一返回读数的已知观测时间过期时，账号状态为 `stale`。

### 读取订阅用量

声明 `"agent": { "hostTools": ["usage"] }`，安装或扩权更新获准后调用：

```js
const result = await cindy.host.call('cindy_helper', 'get_subscription_usage', {});
const remote = await cindy.host.call('cindy_helper', 'get_subscription_usage', { device: selectedDeviceId });
```

结果沿用 MCP `content` / `isError`。成功文本 JSON 在本机为 `{ok:true,scope:'local',accounts:[...]}`，
跨机为 `{ok:true,scope:'remote',device,accounts:[...]}`。省略 `device` 或传 `local` 指执行插件的电脑；
跨机请传 `list_machines` 或 `list_history_devices` 返回的同账号已授权电脑 ID。目标离线、拒绝授权
或版本不支持时返回错误，勿回退到本机读数。可用返回的 `providerId` 筛选账号。

范围限于目标电脑上当前 Cindy 账号已连接的 Claude / Codex 订阅账号。其他第三方订阅、供应商组、
他人分享和未绑定的系统 CLI 登录均无此投影。普通本机 Agent 也能使用同一工具；Node Host 尚未接入时按不支持处理。

每个账号的结构：

```json
{
  "providerId": "anthropic", "provider": "anthropic", "accountId": "second",
  "status": "connected", "plan": { "type": "max", "tier": "max_20x" },
  "windows": [{ "id": "five_hour", "usedPercent": 24, "windowMinutes": 300,
    "resetsAt": 1794844800, "updatedAt": 1794841200000 }],
  "updatedAt": 1794841200000, "usageStatus": "available"
}
```

- `provider` 为 `anthropic` / `openai`；`providerId` 是账号所在的供应商，包含用户单独创建的供应商。
  `accountId` 是 Cindy 本机账号标识，和 `provider` 一起定位账号；不是邮箱、上游账号 ID 或登录凭证。
  移动账号不改变 `accountId`。接口不返回账号目录、邮箱、内部指纹、任务内容或凭证。
- `status` 为 `connected` / `signed-out` / `unavailable`。`plan.type`、`plan.tier` 保留上游套餐值，未知为 `null`。
  套餐字段用于展示来源信息。勿用同名套餐（如 `pro`）推断不同供应商的权益、额度或计费等价。
- Claude 窗口 ID 为 `five_hour`、`seven_day`、`weekly:<modelId 或名称>`；Codex 为 `<额度桶>:primary/secondary`。
  `usedPercent` 为 0–100 **已用**百分比，未知为 `null`，不能当作 0；未知时长、重置时间也为 `null`。
- `resetsAt` 是 Unix 秒，用 `Date` 前仅转换非 `null` 的值（乘 1000）。`updatedAt` 已是 Unix 毫秒，表示用量观测时间。
  窗口保留各自时间，账号级时间为最新窗口时间。没有用量时 `windows:[]`、`updatedAt:null`。
  部分 SDK 事件会保留未更新的窗口；无法证明各窗口观测时间时，保留用量值但时间为 `null`、
  状态为 `stale`，不会用最新事件时间冒充所有窗口的更新时间。下一次完整读取恢复已知时间。
- `usageStatus` 为 `available` / `stale` / `unavailable`。任一窗口更新时间未知、超过既有 180 秒缓存窗口
  或重置时刻已过则为 `stale`；没有用量为 `unavailable`。过期数据不能当成当前剩余额度。
- 与设置页共用逐账号身份校验、缓存和并发合并。不支持强制刷新、指定 owner 或账号目录。
  失败只返回脱敏错误，不能回退读宿主数据库。插件停用、批准版本或 Cindy 账号变化后，旧调用不交付数据。

`usage` 与 `settings` 权限独立：只读用量不授予改账号、登录、文件读取或设置权限。
旧版宿主没有本工具时按不支持处理；旧插件不新增声明则权限与行为保持不变。

### 管理定时任务与应用设置

`scheduler` 组直接复用 `cindy_scheduler` 的完整管理工具：`schedule_create`、`schedule_update`、
`schedule_pause`、`schedule_resume`、`schedule_delete`、`schedule_run_now` 与 `schedule_list_runs`。
参数和执行位置沿用原工具；插件没有当前任务，不能用 `bindToCurrentSession:true`，
需要绑定已有任务时显式传 `targetSessionId`。需要为新自动化原子建一条独立专属任务并直接绑定时，
传 `dedicatedSession:{sourceSessionId,title?,useWorktree?:"auto"|true|false,workingDir?,baseRef?}`
（插件必须显式传 `sourceSessionId`；宿主沿用来源任务的项目、工作目录、默认模型路由与权限档且绝不提权，
不耗 LLM token；需要 worktree 时，宿主等检出就绪再注册调度，检出失败不创建调度，调度创建失败则回滚新任务与 worktree；
旧宿主不支持时返回 `UNSUPPORTED_CAPABILITY` 或 `INVALID_ARGS`）。
运行记录由 `schedule_list_runs({scheduleId})` 读取。
调用使用整体安装授予的 `scheduler` 声明和 Host 业务准入；回执不明时先查询，不自动重试写操作。
在工具调用处理函数（`tool-call`）内收尾调用 `schedule_delete` / `schedule_pause` 时，可传第 4 个参数 `{ callId }` 精确绑定当前在途调用，让宿主仅豁免发起方这一轮 run 不被中断；卡片或面板的手动停止不要传 `callId`。

没有已批准 `node` 能力的插件，不支持提交或修改脚本、前置命令，以及运行或恢复已有脚本或前置命令的调度，
统一返回 `UNSUPPORTED_CAPABILITY`，不提供额外确认放行。更新时也检查任务实际配置，不能通过只改 `recurring` 等字段重新激活脚本。
普通调度的更新、运行与恢复复用主干 `expectedSchedule` 执行点检查：读后配置被另一处改动时按原不匹配结果拒绝，重新读取后再决定操作。
普通定时任务的读改不受影响。使用脚本仍需已批准的 `node` 能力；Agent 的工具分类与权限档保持原行为。

`settings` 组使用 `list_app_settings` 发现分类，再用 `get_app_settings({section})` 读取当前值和修改 schema，
最后调用 `update_app_settings({section,patch})`。省略的字段保持原值，写入复用设置页的保存与生效路径；
秘密值不返回，也不能通过此工具提交密码或密钥。插件自己的偏好设置仍由插件设置界面管理。

## 删除、分叉与检查点

整体安装已批准且声明 `control` 组的插件通过 `delete_session({session_id})` 使用宿主已有删除路径。
跨电脑传 `deviceId::sessionId`，复用同账号远程控制；返回 `REMOTE_RESULT_UNKNOWN` 时先查询，不能自动重发。
删除后的任务不能用 `unarchive_sessions` 恢复。插件没有当前任务；任务中的 Agent 不能删除调用任务自身。

`fork_session({session_id,message_client_id})` 使用历史消息的 `clientId`，返回新任务的 `session_id`，不自动发送消息。
user 锚点复制它之前的历史；assistant 锚点复制至下一条 user 之前，沿用界面已有的原生历史语义与限制。
`rewind_session({session_id,message_client_id,stop_if_running:false,restore_files:true})` 恢复指定 user 消息之前的历史与检查点，
只有明确要停止当前执行时才传 `stop_if_running:true`；`restore_files:false` 只回退对话。
两项支持 `deviceId::sessionId`，复用同账号远程控制。没有原生历史或检查点时返回宿主既有错误；不创建替代任务、不自动重试。
跨电脑回执未知时先查看目标状态与历史，分叉尤其不能盲目重复，否则会生成多个任务。

## 运行设置与任务消息

`get_session_runtime({session_id})` 返回 `permission_mode` 与运行设置的 `generation`。有实时上下文计数时，另返回只读 `context_tokens`。
`set_session_runtime({session_id,expected_generation,permission_mode})` 支持宿主现有权限档：
`ask` / `default` / `acceptEdits` / `plan` / `auto` / `bypassPermissions`。整体安装已批准且声明 `control` 组的插件直接调用，
变更使用界面同一提交队列、运行时更新、持久化与失败回滚；不会由插件直接写权限设置，也不新增逐次审批。
单独改权限保留模型和待生效路线；同时修改时先应用运行设置，成功后提交权限。`generation` 保护运行设置，权限仍按原队列提交，
模型可能等到下一次发送生效；权限档字段不替代独立的 Plan 开关。
合法的模型与权限组合仍可一次提交；目标运行实例不支持的权限档会在模型写入前拒绝。
若模型已应用或已延后、之后权限提交失败，结果仍为 `isError:true`，文本 JSON 的 `data.runtime`
说明 `status`、已得 `generation` 与 `fields`，`data.failed` 为 `permission_mode`，`data.original_error`
保留权限错误。该失败不表示模型未变；先用 `get_session_runtime` 核对后再决定重试，不自动回滚已成功的模型设置。
持有任务操作授权（admission）的调用任务不能修改自身 `permission_mode`，包括同时修改模型的混合请求：写入任何字段前返回 `UNSUPPORTED_CAPABILITY`。插件没有任务身份，不受此自身限制；无 admission 的任务、修改其他任务及仅改模型的路径保持原行为。

插件用 `send_to_session` 继续明确任务、或用 `steer_session({session_id,message})` 在本机插话时，宿主记录插件来源，
不会借用任务身份，也不会继承别的任务权限档。收件任务继续使用它当前的权限与 Plan 状态，界面标签和模型来源说明同源。
`send_to_session` 支持 `deviceId::sessionId`；派发前协商 `pluginCaller:1`，旧电脑缺少该能力时返回 `REMOTE_UNSUPPORTED`，不发送正文。
来源标识为 `deviceId::pluginId`，仅用于来源展示；排队执行仍由既有一次性派发回执复核账号、安装、批准与原参数。
消息已成功排队后，关闭逻辑页或 Node 正常空闲回收不取消该消息；执行、准入及返回仍要求来源有效。
实际投递继续复核账号、安装目录与批准版本、启用状态、manifest 工具组声明以及目标和原消息；停用、卸载、安装批准失效或账号变化仍使它失效。
宿主进程重启后沿用现有无内存守卫失效规则，不提供持久重放或恢复。

## 命令、终端和后台作业

整体安装批准有效且声明 `agent.hostTools:["terminal"]` 后，逻辑页和 Node Worker 使用同一入口。
启动、输入、调整尺寸、停止和清除已退出记录不追加调用确认；读取、列表不会执行新命令。
命令以用户身份在执行电脑上运行，能访问其本机文件和应用；这项能力不是文件沙箱。
宿主只传筛选后的系统路径、语言与用户配置目录环境，不继承宿主 API key、token 或 Node
启动注入变量，也不自动传任何 `node.secretBindings` 的凭证。
Agent 使用这套托管作业时，作业归属于当次真实 Session；该实例关闭即终止并回收其进程，
普通轮次结束或客户端断开不触发回收。插件自主作业仍归属安装实例，不受其他任务关闭影响。

```js
const unpack = result => {
  const value = JSON.parse(result.content.find(item => item.type === 'text').text);
  if (result.isError || !value.ok) throw new Error(value.errorCode || 'TERMINAL_FAILED');
  return value;
};
const { job } = unpack(await cindy.host.call('cindy_helper', 'terminal_start', {
  program: { command: '/bin/sh', args: ['-c', 'printf "ready\\n"'] }
}));
// Windows 请显式选用本机存在的程序；省略 program 则启动用户选定的交互 shell。
let output = unpack(await cindy.host.call('cindy_helper', 'terminal_read', { id: job.id }));
output = unpack(await cindy.host.call('cindy_helper', 'terminal_read', {
  id: job.id, cursor: output.cursor, generation: output.generation
}));
```

`terminal_start` 立即返回 `{scope:'local',job}`，job 含 id、pid、generation、执行目录、
起始时刻、尺寸、状态与退出事实。`cwd` 缺省为本插件私有文件目录；普通任务调用时为真实任务
工作目录。`program.command/args` 直接传给程序；需要 shell 语法时显式选择该 shell 及参数。
`cols/rows` 为 1–1000；`shell` 可按 `list_tools({name:'terminal_start'})` 查询可选值。

`terminal_list` 返回当前调用方的 `jobs`。`terminal_write({id,data})` 写入最多 64 KiB UTF-8
文本（换行与控制字符显式包含在 data）；`terminal_resize({id,cols,rows})` 改尺寸；
`terminal_stop({id})` 请求停止该进程，收到退出后状态才是 `exited`；
`terminal_forget({id})` 只清除已退出记录。不能以别的插件或任务的 id 越过归属。

每个调用方最多同时运行 10 个托管作业（含启动中与停止中）；超出返回
`TERMINAL_JOB_LIMIT`，`data.current/limit` 为当前数量和上限，不排队或终止已有作业。
收到退出状态才释放并发名额。已退出作业保留最近 100 条，按结束顺序回收更早的记录；
`terminal_forget` 可提前释放。这些限制不作用于界面中自行打开的终端。
运行中输出缓冲最多 256 KiB / 256 段，退出后最多 16 KiB；每次读取最多 64 KiB，`chunks` 含 sequence/data。
每个客户端独立保存 cursor/generation；相同游标可重复读取，`hasMore` 表示还有保留输出，
`resetRequired` 表示代次变化或旧输出被淘汰，不能把缺口拼成完整输出。
作业不随一次调用或读连接结束；重连用 `terminal_list` 找回。停用、更新、卸载或切账号清理
对应资源，Host 进程退出后不会自动重放命令。SSH 工作区返回 `REMOTE_TERMINAL_UNSUPPORTED`，
不把远端路径当本机路径；旧 Host 未注册这些工具时按不支持处理。

### 无界面宿主

Node Host 为逻辑页和 Node Worker 装配相同的公共入口、helper registry 与宿主终端服务。
`history` 组的本机任务列表、工作目录、历史消息与搜索复用桌面宿主的查询回调和同一账号数据库；
另一个已认证客户端读取的是这份任务数据，不创建插件专用任务副本。普通任务的来源、权限与
Plan 状态继续由共享输入协调器和任务动作检查判定，插件调用继续使用宿主核验的插件身份。
无需打开插件页面或连接确认客户端；整体安装批准有效、启用且声明的能力直接使用原处理器。
没有补批端点或独立工具组批准；Agent 自身的权限流程保持原样。
安装/更新和 Host 现有独立业务确认继续由原有流程处理。

宿主原有安装确认及显式交互的确认只发送给一个已认证控制端，不写入任务事件回放；`host.call` 不产生这类批准请求。断线、停用、更新或账号边界使
旧确认失效；插件应把取消作为本次未获批准，不能循环重试或伪造回答。
确认发送积压超过 1 MiB，或写入遇到背压且缓冲未排空时，同样按无法送达拒绝本次确认。
终端作业留在执行 Host，重新调用列表和续读不会再次启动程序。Node Host 当前已装配
的工具以其实际 registry 为准；执行位置、桌面集成或工具未提供时按不支持处理。
当前 Node Host 未装配生产调度器，`cindy_scheduler` 调用返回 MCP 错误
`UNSUPPORTED_CAPABILITY`，说明当前执行环境不支持此宿主服务；不会创建另一套调度任务。
`history` 的本机查询与 `terminal` 已接通，其他组须以执行 Host 的工具目录和实际回执为准。
Node Host 已提供的 `browser` 平台 provider 同时接入 Agent 与插件入口，不另建浏览器实现。
Node Host 插件的 `computer` 在创建观察 runtime 或驱动执行之前返回 `UNSUPPORTED_CAPABILITY`，
`host_services` 同样报告不可用：现有平台桥尚未接通 Node 插件的安装归属与调用生命周期。
不新增跨进程授权证明；Node Agent 与 Desktop 插件的电脑调用保留原路径、快照生命周期和门禁。
已保存凭证的既有引用可由 Node Host 通过共享管理器注入，撤回来源后拒绝；建立引用仍只在可信 Desktop 详情页完成。
需要定时任务时使用已提供调度器的执行宿主，不循环重试不支持结果。

## 完整历史与附件

`list_teammates({device:'all',limit:100})` 分页枚举伙伴目录（含隐藏、暂停和归档），返回 `teammates`。
用 `list_teammates({device,teammate_id,limit:100})` 分页读取该伙伴保存的任务关系，返回 `relationships`。
两种查询的 `limit` 默认 100、最多 1000；`hasMore:true` 时带回 `nextCursor` 继续同一电脑、同一过滤条件，直到结束。
跨设备聚合按各电脑的游标分别翻页；伙伴 id 不加电脑前缀，关系中的任务 id 使用返回的 `deviceId::sessionId`。
本机目录包含隐藏和归档伙伴；远程目录沿用来源宿主既有的远程伙伴可见范围，在分页前过滤并在返回时复核，不扩大远程管理权限。
`list_sessions` 包含隐藏任务，并在隐藏时返回 `hiddenAt`。普通任务、独立对话、伙伴私聊、话题和渠道专线均以数据库里实际保存的来源和关系为准。未查到的电脑保留错误与 `partial`，不据此认定任务不存在。

`get_chat_history`、`search_chat_history` 与 `get_task_digest` 沿用原工具。需要原生可导入任务包时使用 `export_session`，不必自行组装历史。

`read_session_attachment` 只覆盖已有宿主授权的本机媒体和交接引用：Cindy 管理的聊天媒体、已授予当前插件的 grant / deposit，以及已有的 handoff 回执。历史消息 JSON 的 `files.path`、绝对路径或旧文件直读 URL 不构成授权，返回 `UNSUPPORTED_CAPABILITY`；跨电脑任务也返回此错误，不发起远程查询或传输。
`attachment_index` 从 0 开始，沿用先图片、后普通文件的历史位置；普通文件位置不能直接取源，须使用已有 `attachment_ref`：

```js
const result = await cindy.host.call('cindy_helper', 'read_session_attachment', {
  session_id: selectedSessionId, message_id: selectedMessageId, attachment_index: 0
});
```

文本结果中的 `base64` 为本段字节，每次最多 64 KiB；`name`、`mimeType`、`size` 与 `sha256` 描述整份附件。`nextOffset` 非空时继续传 `offset:nextOffset`，媒体带回 `mediaHash`，普通文件带回原 `attachment_ref`，直到返回 null；保留同一组任务、消息和附件序号。两类续读都从已有 grant / 交接副本按范围读取，不重复读取来源、入仓或对整份文件重算摘要。普通文件的摘要标识原交接内容，组装完成后必须核对 SHA-256；交接副本被编辑或校验不符时丢弃本次组装，使用既有授权交接流程重新取得。不能混合不同版本的分块，也不能把正文里的路径或链接当成附件传入。

媒体复用既有聊天附件账本或当前插件的 grant / deposit，返回 `mediaHash`；不把孤立媒体或其他插件的作品当作公共附件。普通文件仅读取已有的 7 天 handoff 交接副本，回执也可交给现有 `upload.handoff`，本工具不凭历史路径创建副本。插件逻辑页和 Node 都只得到引用、元数据与分块字节，不得到宿主绝对路径。回执过期返回 `HANDOFF_UNAVAILABLE`，通过既有交接流程重新取得；账号、安装或批准变化使读取失效。

## 原生任务包导入导出

`history` 组的 `export_session` 与 `control` 组的 `import_session` 同时供 Agent 和插件调用。
插件按整体安装授权调用已声明能力；Agent 运行时遵循自身权限流程。只处理本机；跨电脑仍使用原有任务迁移功能。

```js
const exported = await cindy.host.call('cindy_helper', 'export_session', {
  session_id: selectedSessionId, exclude_media: false
});
// 解析 MCP 文本结果中的 attachment_ref，再交给已有文件上传/读取流程，或原生导入：
const imported = await cindy.host.call('cindy_helper', 'import_session', {
  attachment_ref: selectedFileRef, overwrite: false
});
```

导出复用原生 `.cshare` 打包器，包含可见历史、可用媒体、原生续做记录与适用的协同关系；原生导入也兼容旧
`.xdtshare`。文件默认不加密，可能含敏感任务内容；不会自动上传。运行中的任务可能缺最后一轮。
`fidelity`、`missing_transcript_count`、`media_missing`、`media_dropped` 和 `orca_workers` 如实描述打包结果。
原生超限返回 `status: 'oversize'`，不产生文件；可显式选择 `exclude_media:true` 再导出。

插件导出返回本实例的 `attachment_ref`、`name`、`size`、`sha256`，不返回宿主文件路径。复用既有 handoff
的 7 天生命周期、单文件 64 MiB 和每实例 512 MiB / 200 文件配额；引用可用于已有 `upload.handoff` 与
`read_session_attachment`。插件导入只接本实例已有 `attachment_ref`，例如此前用户通过 `ghost_call.attachments`
交出的文件，或本实例的导出结果。插件不能提交 `output_path`、`file_path` 或 `working_dir`，也不能借引用读取其他实例的文件。
导入从既有 handoff 的同一安全句柄读取并核对原始 SHA-256，再把已核对字节交给原生解析器；副本被编辑后须重新交接。

Agent 导出由用户在原生保存对话框中选择位置，成功后将最终 `file_path` 返回给 Agent；取消选择则返回 `canceled`。
导出工具不接受 `output_path`，沿用既有 schema 的未知参数校验返回 `INVALID_ARGS`，不允许 Agent 指定导出位置。
Agent 导入传 `file_path`，
项目任务还可传 `working_dir` 和 `use_worktree`；相对路径按调用任务的本机工作目录解析，SSH 路径不支持。
导入复用原生校验、事务、资源补偿和通知，默认不覆盖；`overwrite:true` 表示按原生规则替换冲突任务，须明确有此意图。

加密包，或未提供目标目录的项目包，会打开同一个原生导入向导，由用户填写密码或选择目录。
此时返回 `status: 'awaiting_user'` 和 `reason`，不代表已导入；向导里的目录、模型、worktree 与覆盖选择以用户实际填写为准。
工具不收密码、不代替用户确认。直接导入完成才返回 `status: 'imported'`、`session_id`、`fidelity`、`notes` 和 `orca_workers`。
引用失效返回 `HANDOFF_UNAVAILABLE`；冲突返回 `SHARE_CONFLICT`，不会自动覆盖或重试。结果不明时先查任务历史，避免重复导入。
