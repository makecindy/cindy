## 4.6.4 提供任务执行引擎(harnesses)

插件可以把一个支持 [Agent Client Protocol](https://agentclientprotocol.com)(ACP)的外部 Agent
(如本机安装的某个 CLI)提供给 Cindy,作为任务的「执行引擎」。Cindy 用统一的 ACP 引擎驱动它:
发送、停止、工具确认、模型切换都走 ACP,不为某个具体 CLI 写特例。

Cindy **只启动你包里声明过的 JS 入口**,不执行你提供的命令;入口自己找到并启动外部 Agent,
把字节原样转发。

需要使用企业 BYOK 模型的引擎，另见 [企业 BYOK 模型附加授权（§4.6.4.3）](#4643-企业-byok-模型附加授权)。

### 声明

`harnesses` 只在 `schemaVersion: 3` 有效,必须同时声明 `node`,且每项的 `entry` 必须**逐字命中**
`node.entries` 里的一项(不能是 `node.entry` 主入口——主入口走插件宿主协议):

```json
{
  "schemaVersion": 3,
  "minCindyVersion": "1.2.3",
  "node": { "entry": "worker.js", "protocol": "json-rpc-stdio", "entries": ["dsh-acp.js"] },
  "harnesses": [{
    "id": "dsh",
    "name": "DeepSeek Harness",
    "description": "Runs the dsh CLI on this computer",
    "protocol": "acp",
    "entry": "dsh-acp.js",
    "locales": { "zh-CN": { "name": "DeepSeek Harness", "description": "运行本机的 dsh 命令行" } }
  }]
}
```

| 字段 | 说明 |
| --- | --- |
| `id` | 小写字母开头,小写字母、数字、`-`,最长 32,插件内唯一 |
| `name` | 必填,1–64 字 |
| `description` | 可选,最长 200 |
| `protocol` | 目前只有 `acp` 生效;其它值保留但不生效,也不出现在安装确认里 |
| `entry` | `node.entries` 里的一项 |
| `locales` | 可选,按语言给 `name` / `description`;找不到时用同语言其它地区,再回到默认文案 |
| `hostModelRouting` | 可选,声明该 Harness 支持接入 Cindy 宿主侧模型路由与账号池(`{ protocols: ("openai-responses" \| "openai-chat" \| "anthropic-messages" \| "google-generative-ai")[], providers?: string[] }`) |
| `byokModelRelay` | 可选，仅申请企业 BYOK 使用授权；需要配合 `hostModelRouting`（静态声明或运行时上报均可）。 |

同时支持宿主路由与自有账号或独立模型的引擎，在同一条目另外声明 `"standaloneProvider": true`，让尚未发布运行状态的引擎也保留「模型供应商」入口。运行时仍应上报自己的账号或模型。宿主只在收到 `available: true` 后启用静态路由。

最多 4 项。旧版 Cindy 把不认识的字段当未知字段保留,不拒装也不生效。

### 宿主模型路由（账号无关 Harness）

外部 CLI 本身支持自定义推理端点、希望复用 Cindy 自己的模型供应商与账号池（如 xAI／SuperGrok 订阅账号池、用户自定义的 BYOM 供应商），而**不需要插件自己做一套独立登录**时，在 `harnesses[]` 条目里声明 `hostModelRouting`：

```json
{
  "id": "grok",
  "name": "Grok Harness",
  "protocol": "acp",
  "entry": "grok-acp.js",
  "hostModelRouting": {
    "protocols": ["openai-responses"]
  }
}
```

运行时也可在插件的 `PUT /harnesses` 可用条目中上报 `hostModelRouting`；运行时路由只要还有宿主认识的协议，就整份覆盖静态声明。宿主会忽略不认识的协议；若过滤后没有可用协议，和省略路由一样，回退到 `ghost.json` 的静态声明。企业 BYOK 采用同一规则，详见 [§4.6.4.3](#4643-企业-byok-模型附加授权)。例如：

```json
{
  "id": "grok",
  "available": true,
  "hostModelRouting": { "protocols": ["openai-responses"] }
}
```

- `protocols`（必填，非空数组）：该 Harness 能说哪些上游模型协议，取值为 `openai-responses`、`openai-chat`、`anthropic-messages`、`google-generative-ai`。
- `providers`（可选）：省略时按协议匹配所有合格供应商。填写时必须是非空数组，条目按并集匹配：普通供应商 ID 精确匹配，`xai` 也匹配 xAI 订阅账号池，从支持本类别的版本起，`byok` 是保留类别，只匹配[符合条件的企业 BYOK 模型](#4643-企业-byok-模型附加授权)，不再按精确 ID 匹配同名个人供应商。例如 `["byok", "xai"]` 允许这两类；不能把组织目录中的 `byok-<UUID>` 当作 slug 逐个列出。
- **UI 呈现**：不单独上报 `models`（且无自有 `accounts`）的纯宿主路由 Harness 不会出现在「设置 → 模型供应商」、「添加供应商 → 官方模型插件」或模型选择器左栏，只在「设置 → 插件」中管理，并在匹配模型行的「执行引擎（Harness）」选择器里作为可选项呈现。在 `ghost.json` 的 `harnesses[]` 中静态声明 `hostModelRouting` 后，即使外部 CLI 尚未安装（`available: false`），宿主也会将其识别为纯 Harness 而不列入模型供应商。
- **单会话环回代理与注入环境变量**：当任务选择 `acp-plugin:<ghostId>:<harnessId>@<hostProviderId>` 时，Cindy 在主进程按会话启动一个仅监听 `127.0.0.1:0`、带本会话可重复使用的随机口令的模型代理，并把以下环境变量注入入口进程：
  - `CINDY_HOST_MODEL_PROXY_URL`：代理 base URL（OpenAI / Anthropic 协议带 `/v1` 前缀，如 `http://127.0.0.1:54321/v1`；`google-generative-ai` 不带 `/v1`，如 `http://127.0.0.1:54321`）
  - `CINDY_HOST_MODEL_PROXY_TOKEN`：本次会话可重复使用的口令，可通过 `Authorization: Bearer …`、`x-api-key` 或 `x-goog-api-key` 每次提交。
  - `CINDY_HOST_MODEL_PROTOCOL`：协商好的协议（如 `openai-responses`）
  - `CINDY_HOST_MODEL_ID`：上游 wire 模型 ID
  - `CINDY_HOST_MODEL_CONTEXT_WINDOW`、`CINDY_HOST_MODEL_MAX_OUTPUT_TOKENS`：可选，分别是已确认的上下文窗口和最大输出，十进制 token 数。没有已确认值时不设置，不要猜测。
- **安全边界**：真实 OAuth token 与 API Key 留在 Cindy 主进程。代理仅允许当前会话授权的模型和协议。会话结束、取消、切换模型或切换 Cindy 账号时立即吊销 token 并关闭代理。入口可把外部 CLI 指向 `CINDY_HOST_MODEL_PROXY_URL` 并使用 `CINDY_HOST_MODEL_PROXY_TOKEN` 作为临时凭证。
- Gemini API 使用 `x-goog-api-key`。请求路径为 `/v1beta/models/<CINDY_HOST_MODEL_ID>:generateContent` 或 `:streamGenerateContent`，流式响应采用 SSE。主机将出站路径中的模型固定为当次授权模型，正文沿用 Gemini 格式。`GET /v1beta/models` 仅列出当次授权的模型。
- `CINDY_HOST_MODEL_PROFILE_DIR`：Desktop 的 Gemini 代理同时提供此绝对目录。按 Cindy 数据所有者和插件引擎隔离，用于保存外部 CLI 的会话状态以便重启续接。代理口令只在本次进程使用，勿写入此目录。

### 模型请求插件的授权

本机 ACP 宿主模型代理的 `payload` 路由使用 `agentKind: "acp"`，并带有 `harnessId`（引擎的完整注册键）。请求仍只发送到本次会话获准的模型。企业 BYOK 转发沿用其单独的授权入口。

伙伴设置提供「主对话插件」和「委派任务插件」两个独立的授权范围。委派授权只适用于该伙伴发起、由 Cindy 登记的本机委派任务。宿主按实际任务查验来源，每次投递和应用改写时重验授权。旧的主对话授权不会开启委派任务授权。

### 安装确认

安装确认单列一项「提供执行引擎:<名称>」,说明引擎可以在用户的任务里读写工作目录、执行命令,并使用与
内置 Pi 相同范围的 Cindy 工具。更新时新增引擎、改名或换 `id` 都算权限变多,需要用户再次确认。
在 Cindy 认识此字段之前就已安装的版本不会自动生效,下一次更新时作为新增权限确认。

### 发布可用状态

外部 Agent 可能没装、版本不够。插件页面(设置页、面板等)检测后用 `PUT /harnesses` 发布每个引擎的
状态,整体覆盖上一次;内容没变时没有副作用,可以每次启动或打开设置页时发布:

```js
await fetch('/harnesses', {
  method: 'PUT',
  body: JSON.stringify({
    harnesses: [{
      id: 'dsh',
      available: false,
      reason: 'not-installed',
      message: 'Install with npm i -g @deepseek-ai/dsh (Node 24.9+)',
    }],
  }),
});
```

| 字段 | 说明 |
| --- | --- |
| `id` | 必须是清单里声明过的引擎 |
| `available` | 必填,`true` / `false` |
| `reason` | 可选,小写字母、数字、`-` 的短标识,如 `not-installed` |
| `message` | 可选,最长 200 的纯文本,不可用时作为提示原样显示 |
| `version` | 可选,最长 64,检测到的外部 Agent 版本 |
| `modes` | 可选,Agent 自己的工作模式,用 Cindy 权限档 id:`default` / `acceptEdits` / `auto` / `plan`,按 Agent 的顺序;`defaultMode` 是 Agent 启动时所在的模式。对 ACP 引擎,取它 `mode` 配置项里能对上这些 id 的取值(`accept-edits` 对应 `acceptEdits`) |
| `models` | 可选,这个引擎的模型列表,最多 200 个:`[{ id, name, description?, group?, efforts?, defaultEffort?, speeds? }]`。`id` 最长 256、必须是引擎自己在任务里切换模型时接受的取值(ACP 的 `model` 配置项取值);`name` / `description` / `group` 最长 200 的纯文本;`id` 不能重复。`efforts` 是这个模型可选的思考深度,用 Cindy 的档位 id(`minimal` / `low` / `medium` / `high` / `xhigh` / `max`),`defaultEffort` 是引擎不指定时用的那一档。`speeds` 是这个模型可选的速度档位,取值 `standard` / `fast` / `ultrafast`;只有标准速度时省略 |

只接受这些元数据,其它字段丢弃,不能借它传命令。`GET /harnesses` 读回当前状态。格式错误或写了
未声明的 `id` 返回 400,`error` 说明原因,原状态不变;清单没声明 `harnesses` 时返回 403。
从没发布过的引擎按「未知」处理:允许尝试启动,失败时显示入口进程的报错。

Cindy 存下最新状态,显示引擎列表时只读这份记录,**不调用插件**。卸载时一起删除;停用时保留但不显示。
旧版 Cindy 没有这个端点(404),插件应按「不支持」处理。

**模型列表**:和普通供应商一样,模型由来源自己提供。发布了 `models` 时,模型选择器按它列出这个引擎的
模型;没发布时,列出引擎上一次跑任务时自己报告的模型(之前只有「默认模型」)。怎么拿到模型由插件决定,
例如向外部 Agent 读取它的模型配置。**刷新**也和普通供应商同一时机:用户打开模型选择器时,Cindy 给提供
引擎的插件的逻辑页发一条 `{ type: 'harnesses-refresh-requested' }`(经 `cindy.onHostMessage`),同一个
插件 10 分钟内最多一次;插件收到后重新检测并 `PUT /harnesses` 即可,不需要回复。

**思考深度**:模型带上 `efforts` 后,模型选择器在这一行末尾显示档位,配置浮层里用和内置模型一样的滑杆
选择;新建任务和任务里切换都会把选中的档位交给引擎。对 ACP 引擎,档位就是它 `thought_level` 配置项里
与 Cindy 档位 id 相同的取值(例如 `low` / `high` / `max`),Cindy 用这个值去切换,其它取值(例如 `off`)
没有对应档位、不要上报。ACP 只公布当前模型的 `thought_level`,要列出每个模型的档位,可以在插件自己的
探测会话里逐个切换模型读取(不发提示,不会调用模型)。不认识的档位 id 会被跳过;不发 `efforts` 的模型
没有可选档位。

**速度档位**:模型带上 `speeds` 后,模型选择器按声明显示速度开关,只列出声明过的档位(例如只声明
`standard` 和 `ultrafast` 时不显示 `fast`)。Cindy 会去重并按 `standard` / `fast` / `ultrafast` 排序,
忽略不认识的取值;不发 `speeds` 或只有 `standard` 的模型没有速度开关。ACP 引擎用一个 `type: "select"`、
`category: "speed"`、`id: "speed"` 的配置项公布当前模型支持的档位,取值与上面相同,`currentValue` 是当前档位。
启动和任务内切换都经 `session/set_config_option`;模型和速度一起变时先切模型再切速度。引擎拒绝时返回错误,
Cindy 会把失败告诉用户,不会静默改回标准速度。旧版 Cindy 忽略 `speeds`,任务照常以引擎默认速度运行。

**工作模式**:发布了 `modes` 时,输入框的权限菜单列出这些模式,可用时由 Cindy 补入「自动审批」,末尾固定是 Cindy 的「全部允许」;没发布时是
「逐项确认 / 自动审批 / 全部允许」。用户切换模式时 Cindy 让 Agent 切到对应模式(ACP 的 `mode` 配置项;Agent 未声明 `auto` 时切回其 `default`/`ask` 模式)。在 `auto` 档
（非计划模式）,Agent 的 `session/request_permission` 与 Cindy 宿主侧权限复核会走 Cindy 统一自动审批:可放行的操作
自动同意,需要用户决定或自动审批不可用时再请用户确认。其他非「全部允许」档位的普通权限请求由用户逐个确认;
普通会话中已挂载的第一方 MCP 工具在这些档位仍遵循 Cindy 的工具审批策略,其中允许自动批准的调用可直接同意。
若 Agent 声明 `plan` 或 `acceptEdits`，它还须提供 `auto`、`default` 或 `ask`，Cindy 才能切到自动审批。远程任务以执行端公布的权限档位为准。旧执行端未公布 `auto` 时，更新执行端 Cindy 后才能使用该档。

**插话**:ACP v1 每个会话同一时间只跑一个 prompt,没有「往正在跑的这一轮里补一句」的方法。Agent 支持生态里通行的
`_session/steering` 扩展(claude-agent-acp、codex-acp 等已实现)时,在 `initialize` 结果的**顶层** `_meta` 里声明
`{ "steering": { "supported": true } }`,用户就能在任务运行中插话:Cindy 发请求
`_session/steering`,参数 `{ sessionId, prompt: ContentBlock[], _meta: { steering: { idleBehavior: "promptRequired" } } }`,
Agent 可返回以下结局:

- `{ "outcome": "injected" }`:已注入当前这一轮,插话之后的回复继续走这一轮的 `session/update`,这一轮的 `session/prompt` 等插话工作做完再返回;
- `{ "outcome": "queued" }`:当前轮无法中段注入、已由引擎内部排队受理,Cindy 按已受理处理且不提前截断当前回复段;
- `{ "outcome": "promptRequired", "reason": "noRunningTurn" }`:当前轮已经结束,请不要自己开新一轮,Cindy 会把这条消息作为下一轮发送;
- `{ "outcome": "startedNewTurn" }`:不认识 `idleBehavior` 的旧适配器自己开了一轮,Cindy 按受理处理并按回合外工作显示。

如果 Agent 声明了支持却实际返回 JSON-RPC `method not found` (`-32601`),Cindy 会立即在本会话撤回插话能力并同步给控制端与手机端,后续输入改为排队。没有声明支持时,桌面与手机界面会自动隐藏插话入口,将输入改为「这一轮结束后发送」排队。

入口原样转发字节时什么都不用做,外部 Agent 自己声明、自己处理。入口会改写 `initialize` 回包时要保留 `_meta.steering`;
外部 Agent 本身不支持时,不要替它声明,否则 Cindy 会把插话发给它而收不到有效结局。

**提问卡片、计划更新、分叉／回退／压缩与协同**:

- **提问卡片（`elicitation/create`）**:外部 Agent 支持 ACP Form Elicitation 时,发起 `elicitation/create` 请求(JSON Schema 表单),Cindy 会渲染为原生提问卡并把用户回答编码回 `{ action: "accept" | "decline" | "cancel", content? }`。当某个选择字段 `k` 同时附带一个可选纯文本字段 `${k}_other` 时,Cindy 会自动把两者折叠为「单选／多选 + 内置自填框」,不会拆成两步表单。
- **计划更新**:通过 ACP `plan` 更新通知上报的步骤清单会自动渲染在 Cindy 的任务计划视图里。
- **分叉、回退、压缩与 Orca 协同**:本机插件引擎任务支持分叉、编辑／回退、手动压缩、侧聊、Worktree、定时任务(含本机与同账号远程/分享、以及绑定任务临时切换),以及作为 Orca Lead 或本机 Orca Worker 运行。外部 Agent 无需额外实现分叉或回退原语时,由 Cindy 通过交接与文件恢复点模拟。

**聊天里的每轮权限闸**:用户把任务接到飞书、微信等聊天后,群聊、访客和个人微信发来的消息带一条「这一轮哪些操作必须先让
用户确认」的规则,内置引擎在执行每个工具前检查它。插件引擎要让 Cindy 看到这一轮的每一次工具调用,才能执行这条规则。
Agent(或入口)能做到时,在 `initialize` 结果的**顶层** `_meta` 里声明 `{ "permissionGate": { "supported": true } }`。
声明支持后，每条 `session/prompt` 的 `_meta.permissionGate` 都带 `turnId`。受限轮次另外带
`scope: "all-tool-calls"`，Agent 在这轮及其后台工作中执行任何工具前都发 `session/request_permission`。
所有审批请求都要在顶层 `_meta.permissionGate.turnId` 原样回传发起这项工作的轮次 ID。新一轮开始后，
旧轮次的审批请求会拒绝。Agent 自己原本无需询问的调用可同时带 `routine: true`。Cindy 能识别操作和输入且
渠道规则允许时会直接同意读取和搜索，其余请求走审批。只允许文字回复的轮次拒绝全部工具请求。

`toolCall.kind` 照 ACP 填写(`read`、`edit`、`delete`、`execute` 等),执行命令时把命令放在 `rawInput.command`:聊天的安全
规则按它们判断,例如群聊里不能删除文件。没有声明的 Agent 收不到这类轮次,聊天里提示当前引擎不支持,本人私聊的普通消息
照常运行;任务处在「全部允许」时这类轮次同样不运行,与内置引擎一致。声明了就必须做到,做不到时不要声明。当受限轮次带
`permissionGate.scope: "all-tool-calls"` 时，必须覆盖此前由会话级 `allow_always` 缓存的放行规则，仍对该轮每一次工具调用发
`session/request_permission`。

**会话级「本任务总是允许」（可选）**:ACP 标准里的 `allow_always` 选项未限定作用范围,默认按一次性审批处理（Cindy 向控制端和 IM 卡片标记 `permissionScope: "once"`）。若 Agent 保证某条 `allow_always` 选项只在当前任务内存会话生效、不写入全局/项目磁盘配置文件、会话关闭即失效、在受限轮次（`permissionGate.scope: "all-tool-calls"`）会被覆盖，且在收到 Cindy 权限失效通知后立即清除会话级缓存，可在该 `option` 上显式附带 `_meta.cindy.scope: "session"`。Cindy 仅在普通交互审批（非 `auto` 自动审批转人工、非 `prompt-each-time` MCP 策略、非只读审查/工具限制模式/受限 `permissionGate` 轮次）中向用户展示「本任务总是允许」，并以不透明会话标记（`{ type: "acpSessionApproval", destination: "session" }`）回流；用户选择后回传该 `optionId`，否则回传 `allow_once`。

- **切换权限模式或计划模式时失效（`_cindy/invalidateSessionPermissions`）**：当用户切换权限模式（如 `ask` → `auto`）或切换计划模式时，即使 Agent 未声明 `auto` 模式导致 Cindy 未发送 `session/set_config_option`，Cindy 也会立即发送 JSON-RPC 通知 `_cindy/invalidateSessionPermissions`，参数为 `{ sessionId, reason: "permission_mode_changed" | "plan_mode_changed", permissionMode, planMode?, generation }`（无需回复）。声明了 `_meta.cindy.scope: "session"` 的 Agent 收到该通知后**必须清除**对应 `sessionId` 的全部内存会话级 `allow_always` 缓存，使后续工具调用重新发起 `session/request_permission`（以便进入 `auto` 自动审批或新模式策略）。
- **运行中途切换的生效时机**：Cindy 在切换发生时立即写入 stdin 通知，不等当前 `session/prompt` 轮次结束。能在运行中并发读取 stdin 通知的 Agent（与处理 `session/cancel` 相同）须在当前轮次下一次工具调用前立即清缓存生效；已派发执行中的工具调用不回溯中止；切换瞬间仍在等待用户确认的挂起审批，即便用户随后点选「本任务总是允许」，Cindy 也会降级回传 `allow_once` 而不写入新模式的缓存。若 Agent 仅在轮次间隙处理非取消类 stdin 通知，受 stdio 顺序保证，最晚在下一轮 `session/prompt` 开始前清缓存生效。旧版 Cindy 忽略 `_meta.cindy.scope` 并按一次性审批处理；未实现该通知的旧 Agent 按 JSON-RPC 2.0 与 ACP `_` 前缀扩展通知约定直接忽略即可。

**请求空闲时重启引擎进程（`_cindy/requestRuntimeRefresh`，可选）**：入口程序或它启动的 CLI 已升级，当前长驻进程仍是旧版时，可以请 Cindy 在任务空闲后关闭这个进程，下一条消息用新版接回同一会话。不要自行退出：Cindy 会把它当成意外退出，可能关掉等待用户回答的卡片，或取消待续跑的目标。

1. 支持时，Cindy 在 `initialize` 请求的 `params._meta.cindy.runtimeRefresh` 发送 `{ "version": 1 }`。入口无需在回包中声明。
2. 看到这个字段后，在 `session/new`、`session/load` 或 `session/resume` 成功后的任意时刻发送 JSON-RPC **通知**（不带 `id`，没有回执）：

```json
{ "jsonrpc": "2.0", "method": "_cindy/requestRuntimeRefresh", "params": { "sessionId": "<当前会话 ID>" } }
```

- 每个进程发一次即可，重复发送没有额外效果；`sessionId` 不是当前会话时忽略。
- 这是请求，不是立即关闭。运行中的回合、后台工作、排队消息、等待用户处理的卡片和未完成的 `/goal` 都会让 Cindy 继续等待，之后约每分钟检查一次。Orca 协作中的任务不按这个请求关闭进程。等待期间入口必须照常处理消息，也不要因为没有动静而自行退出。
- 关闭时按正常流程收尾：声明了 `sessionCapabilities.close` 的 Agent 先收到 `session/close`，随后进程被结束。
- Agent 必须支持 `session/resume` 或 `session/load`，否则 Cindy 不会关闭进程。
- 没有看到 `runtimeRefresh` 时不要发送。旧版 Cindy、只读审查、应用工具限制模式和其他电脑借用的任务都不提供它；入口可以自行决定是否保留空闲自退作为兜底。

**发起者身份与策略拒绝（可选消费）**:Cindy 会在每条 `session/prompt` 与 `_session/steering` 请求的 `_meta.cindy.actor` 上默认按 append-only 方式附带发起者身份投影 `{ version: 1, kind: "owner" | "automation" | "guest" | "unknown", surface?: string }`（无需在 `initialize` 协商，旧引擎可安全忽略）。该字段仅作只读元数据，不改变 Cindy 宿主自身权限判定。当引擎需要基于自身访问策略拒绝本轮（且不希望 Cindy 按模型安全拒答触发换模型重试）时，可在 `session/prompt` 返回 `stopReason: "refusal"` 同时附带 `_meta.cindy.refusal: { kind: "policy", message?: string }`；Cindy 会清洗并截断 `message` 后按策略拒绝终止本轮。

### 入口进程

用户在任务里选了你的引擎后,Cindy 以插件 Node 运行时的「原样 stdio」模式启动 `entry`(与
[§4.12.4 childSpawn](plugin-node-worker.md#4124-宿主代启子进程childspawn) 同一通道,但由 Cindy 发起,
不需要声明 `childSpawn`)。一个任务一个进程:

- CommonJS 入口可用 `if (require.main === module)` 启动 ACP。若还要兼容按模块加载入口的旧版 Cindy，请在独立入口文件顶层启动，并将可复用逻辑放在另一个模块中。
- 本机普通任务的工作目录是该任务的 `workingDir`（目录缺失、不可访问或落入插件目录内时回退到隔离临时目录）；只读审查、远程工作区（`--cindy-remote-workspace`）、访客分享（`--cindy-guest-workspace`）、应用工具限制模式（`--cindy-host-tools-only`）以及普通插件 worker / `childSpawn` 子进程的工作目录固定为隔离临时目录。环境与插件 Node 进程相同：默认保留原有基础环境；声明
  `node.inheritEnv: true` 时全量继承执行宿主已有环境，可能包含密钥，见
  [§4.12 继承宿主环境](plugin-node-worker.md#继承宿主环境);
- `process.stdin` / `process.stdout` 只承载 ACP JSON-RPC,每条消息一行;日志写 `process.stderr`,
  Cindy 截断后写入插件日志；开启 `node.inheritEnv` 时只记录 `[REDACTED]`，不落原始 stderr;
- 入口退出就是 Agent 退出;外部 Agent 退出时入口也要退出;
- 插件停用、更新、卸载前,Cindy 先结束这些进程。

一个最小的转发入口(参数是常量,不拼接用户输入):

```js
// dsh-acp.js
const { spawn } = require('node:child_process');
const agent = spawn(findDsh(), ['--profile', 'acp'], { stdio: ['pipe', 'pipe', 'inherit'] });
process.stdin.pipe(agent.stdin);
agent.stdout.pipe(process.stdout);
agent.on('exit', (code) => process.exit(code ?? 1));
agent.on('error', (error) => { console.error(String(error)); process.exit(1); });
```

`findDsh()` 由你实现。在 `PATH` 中查找可执行程序，找不到就向 stderr 写明原因并退出。Windows 上若只有
npm 的 `.cmd` 启动器，从可信的安装目录定位该包声明的 JavaScript 入口，再用独立安装的 `node.exe` 和参数
数组启动入口。上例中的参数为固定值。

引擎在安装插件的电脑上运行。手机可以选择被控电脑提供的引擎来新建普通任务。每次新建本机任务的自动化也可以选择插件引擎。

### 接收用户的自定义提示词

Cindy 不把内置引擎的完整系统提示词交给插件引擎。未启用[会话上下文快照](#4644-cindy-会话上下文快照)时，按 ACP 字段 `systemPrompt` 交出用户在「个性化 → 自定义提示词」
里写的指令。入口在 `initialize` 回包里声明 `agentCapabilities.sessionCapabilities.systemPrompt: {}` 后，Cindy 在
`session/new`、`session/load`、`session/resume` 里带上 `systemPrompt: { mode: "append", content: [{ type: "text", text }] }`；
没有声明就不发。

- **只在真能放进系统级指令时声明**。收到却用不上(模式不支持、内容过长等)时，按 ACP 要求返回错误(推荐
  `-32602`)、不建会话，不要悄悄丢掉。Agent 自己不支持时，入口可以替它实现，例如写进这次启动私有的 Agent 定义或规则，
  同样只对这一次启动生效、不改用户的全局配置。
- 隔离的伙伴任务与只读审查任务不带。同账号远程任务(`--cindy-remote-workspace`)带的是任务所在电脑上那位用户的指令；
  分享受邀者任务(`--cindy-guest-workspace`)带的是**受邀者**的指令，不是分享者的。把它当作对方写的文字处理：
  不要让其中的内容触发读取这台电脑的文件，例如 Agent 规则里的文件引用语法要先转义。

### 让用户的其他电脑与分享好友免装使用

用户可以在自己账号的另一台电脑上新建任务，也可以把引擎分享给好友——对方无需安装插件或 CLI，就能让
Agent 在装了插件的这台电脑上运行：用这台的程序、登录和额度，项目文件与命令仍在任务所在的那台电脑。这类任务里，
Agent 自带的读写文件、执行命令的工具只能碰到 Agent 所在的电脑，而项目不在这里，所以必须关掉，改用 Cindy 经 MCP 提供的工具。

支持同账号远程调用的引擎，在 `PUT /harnesses` 对应条目设置 `remoteWorkspace: true`(只在 `available: true` 时有效)。
不设置时，这个引擎只能运行本机任务。用户还要在插件设置里为该引擎打开「允许被远程调用」，默认关闭；
开关由 Cindy 提供，插件不能替用户打开。

若引擎同时支持跨账号分享给好友，还需在 `PUT /harnesses` 对应条目设置 `guestWorkspace: true`(与 `remoteWorkspace: true` 一起发布)。
声明 `guestWorkspace: true` 后，插件详情页会显示「远程与分享」入口，允许用户生成一次性分享链接并管理授权成员。

- 同账号远程任务启动时，入口进程的 `process.argv` 会收到固定参数 `--cindy-remote-workspace`；
- 跨账号分享受邀者任务启动时，入口进程的 `process.argv` 会收到 `--cindy-remote-workspace` 和 `--cindy-guest-workspace`。

同账号本机应用可使用[工具限制模式（§4.6.4.1）](#4641-同账号本机应用的工具限制模式)。

看到 `--cindy-remote-workspace` 时入口必须做到：

- **只对这一次启动关掉 Agent 自带的文件与命令工具**，包括读写与搜索文件、执行命令、后台任务、切换目录，
  以及在本机运行模型写的代码的工具。用这次启动的命令行参数、环境变量或一份独立的配置实现，
  **不要改写用户的全局配置**：用户自己在终端里用这个 Agent 时，它的工具必须照旧可用。
- **做不到就不要启动**。Agent 的版本不支持关闭工具、关不干净或无法确认时，向 stderr 写明原因并以非零
  状态退出，不要带着自带工具继续运行，否则它会在错误的电脑上读写文件。新版本 Agent 可能新增工具，
  建议启动前读回它的实际配置，只放行确认无害的工具。Agent 没有办法读回配置时，入口改为在任务进行中检查它
  报告的工具调用，出现自带的文件或命令工具就结束任务。
- **让 Agent 在一个空目录里启动**，不要用用户的主目录或项目目录作为它的工作目录。

当同时看到 `--cindy-guest-workspace` 时，入口还必须做到：

- **隔离分享者本机的个人配置、技能、自定义命令、记忆与会话列表**，避免受邀者的会话读取分享者的个人提示词、
  本地插件/MCP 配置或列举历史会话（但保留 CLI 登录凭据使其可正常访问模型服务）；
- **关掉 Agent 在分享者本机直接发起网页抓取的工具**（如 `WebFetch` / `tool-web`），防止受邀者借分享者网络访问内网地址；
  Cindy 会在受邀者自己的电脑上通过 `cindy_exec` 提供 `WebFetch`。

普通远程工作区中，Cindy 在 `session/new` 的 `mcpServers` 里交给 Agent 的全部是任务所在电脑的工具(HTTP 传输，
带 `Authorization` 头)。其中 `cindy_exec` 提供 `Bash`、`BashOutput`、`KillShell`、`Read`、`Write`、`Edit`、
`NotebookEdit`(受邀者任务还包含在受邀者本机执行的 `WebFetch`)，在任务所在电脑上执行。Agent 握手时没有声明 `mcpCapabilities.http` 的，这类任务会被拒绝；
Agent 实际能连 HTTP 的 MCP 服务却没有声明时，由入口在转发 `initialize` 的回包时补上。
`session/new` 的 `cwd` 是一个只含项目说明文件的目录，路径仅用于对话，不代表项目在这台电脑上。
Cindy 会用消息说明项目位置和当前工具权限。协商了[会话上下文快照](#4644-cindy-会话上下文快照)时，固定的上下文走系统附录；否则按旧流程送首条消息说明，声明了 `systemPrompt` 的入口另收用户的自定义提示词。

Cindy 按工具调用里的名称和参数显示卡片，并在用户同意后核对随后执行的操作。Agent 把这些工具报告成别的样子时
(例如套一层通用的 MCP 调用器，真正的参数嵌在里面)，入口在转发 `session/request_permission` 与
`tool_call` / `tool_call_update` 时把 `title` 和 `rawInput` 还原成被调用的工具和它的参数：`cindy_exec` 的工具
用原名(`Bash`、`Read`、`Write` 等)，`command`、`file_path` 等保持在 `rawInput` 顶层。不还原时，用户确认过的
命令与实际执行的对不上，需要确认的高风险操作会一直被任务所在电脑拒绝。

插件引擎目前不加入多机供应商组或备用机委托。

账号用量、登录及供应商设置的接入见[账号、用量与联调（§4.6.4.2）](#4642-账号用量与联调)。

## 4.6.4.1 同账号本机应用的工具限制模式

引擎能完全关闭自带工具时，可在 `PUT /harnesses` 的可用条目里同时发布 `remoteWorkspace: true` 和 `hostToolsOnly: true`。Cindy 对这类应用任务同时传入 `--cindy-remote-workspace` 与 `--cindy-host-tools-only`。

- 在该进程中禁用自带读写、命令、联网、子代理、用户配置中声明的 MCP 及其他工具。只注册 ACP 会话请求 `mcpServers` 提供的唯一 HTTP MCP。使用本次进程自己的配置，保留模型登录。若无法满足，请拒绝启动或拒绝会话请求。
- 在 `session/new`、`session/resume` 或 `session/load`，接收 `_meta.cindy.hostToolsOnly: true` 及 `_meta.cindy.storageDirectory`。把应用会话历史放在这个宿主分配的目录，拒绝恢复目录之外的会话。只有应用限制生效、MCP 初始化完成后，才在会话结果返回 `_meta.cindy.hostToolsOnly: true`。未确认时 Cindy 会结束进程。
- 在工具调用通知及权限请求中，用 `name: "mcp:<server>:<tool>"` 标识应用工具。后续 `tool_call_update` 可以用已报告的 `toolCallId` 关联。Cindy 拒绝其他工具的权限请求，收到越界调用报告时结束会话。插件入口本身负责在工具执行前禁用这些能力。

## 4.6.4.2 账号、用量与联调

### 显示账号用量

当引擎可用，并且主 Node worker 使用 `json-rpc-stdio` 时，可以在 `PUT /harnesses` 对应条目设置
`reportsUsage: true`。用户查看任务时，Cindy 向该插件主 worker 调用 JSON-RPC 方法 `usage`，
参数为 `{ "harnessId": "dsh" }`。插件设置页也可以复用这个方法。无数据时返回 `null`。
worker 只返回账号可显示的快照，例如：

```json
{
  "updatedAt": 1893456000000,
  "windows": [{ "label": "Weekly", "remainingPercent": 80, "resetsAt": 1894060800000 }],
  "balances": [{ "currency": "CNY", "amount": "12.30" }]
}
```

时间使用 Unix 毫秒，额度填剩余百分比（0–100），余额填币种及十进制字符串。只返回有依据的字段：
可单独提供窗口或余额，也可两者都提供。`windows` 超过 24 条时只显示前 24 条，且不会用来选择账号，请把重要的排在前面；需要按余量选择账号时，请控制在 24 条以内。标签应能区分套餐、模型组和周期。账号用量按需读取，
请把凭据留在 worker，避免把快照写入引擎列表。任务本身的上下文占用继续由 ACP `usage_update` 上报。

支持分阶段读取的宿主会在 JSON-RPC 请求顶层提供 `cindy.usagePreview: true`。若已读到余量、仍在补全模型范围，worker 可先发一次 `cindy/harness-usage-preview` 通知，其 `params` 为 `{ requestId, usage }`，`requestId` 必须原样使用本次请求的 id。随后照常返回完整快照，两者使用同一读数时间。设置页可先显示预览，调度使用完整答复。读取余量超时可用 JSON-RPC 错误的 `data.reason: "usage-timeout"` 表示；用户重试时，宿主可附 `cindy.retryTimedOutUsage: true`。未提供 `usagePreview` 的宿主继续使用原有的单次答复。

### 上报单次模型请求输出（生成速度更准确，可选）

Cindy 默认会根据 `agent_message_chunk`、`agent_thought_chunk`、工具暂停区间与 `session/prompt` 返回的 `usage`（含可选 `thoughtTokens`）计算插件引擎的实时 `tok/s` 与轮次速度曲线，普通插件无需额外改动。

如果你的入口能在多步工具回合中途拿到单次模型请求的真实输出 token，可以在每次请求结束时的 `usage_update` 通知里附带 `_meta.cindy.requestUsage`（也可省略 `used`/`size` 单独发送一条 `usage_update`）：

```json
{
  "sessionUpdate": "usage_update",
  "_meta": {
    "cindy": {
      "requestUsage": { "outputTokens": 420, "thoughtTokens": 180, "durationMs": 3200 }
    }
  }
}
```

`outputTokens` 为该次模型请求的输出 token（正整数，含思考），`thoughtTokens` 与 `durationMs` 可选。该扩展仅用于展示生成速度与请求刻度，不参与费用或账本统计；旧版 Cindy 会忽略 `_meta`。

### 多个账号

外部 Agent 能把登录与会话历史放进指定目录时（类似 Claude 的 `CLAUDE_CONFIG_DIR`、Codex 的 `CODEX_HOME`），可以让用户在 Cindy 里
给这个引擎添加多个账号：Cindy 像内置供应商一样在账号之间分配任务、设置并发上限和权重、额度用完时换号，并显示每个账号的身份。
做不到按目录隔离登录的 Agent（例如登录固定存在系统钥匙串里）不要声明登录方式，只报告原有登录的身份即可。

1. 在 `PUT /harnesses` 对应条目加 `accounts`(只在 `available: true` 时有效，主 worker 须为 `json-rpc-stdio`)：

   ```json
   { "id": "dsh", "available": true,
     "accounts": { "methods": [{ "id": "api-key", "label": "DeepSeek API Key", "kind": "secret", "secretLabel": "DeepSeek API Key" }] } }
   ```

   `kind` 为 `browser`(你的 worker 打开浏览器完成登录)或 `secret`(Cindy 弹窗收一个 Key 交给你)，最多 4 种。`methods: []` 表示只报告原有登录
   的身份、不能添加账号。
2. Cindy 加的账号运行任务时，入口的 `process.argv` 末尾多两项 `--cindy-account-dir <绝对路径>`。只对这一次启动让 Agent 的登录、写入的设置和会话
   历史都用这个目录(例如设置 `DSH_HOME`)，**不要回落到原有登录**；目录用不了就向 stderr 写明原因并以非零状态退出。没有这个参数时就是原有登录，
   行为不变。与 `--cindy-remote-workspace` / `--cindy-guest-workspace` 同时出现时，分享模式的隔离以这个目录为来源。
3. 主 worker 处理下面的方法(不带 `accountDir` 都指原有登录)：
   - `accountStatus({ harnessId, accountDir? })` → `null` 或 `{ state: "signed-in" | "signed-out", identity?: { email?, name?, detail? }, plan?, fingerprint?, models? }`。
     身份只给能显示的：邮箱、用户名，或「API Key ····abcd」这类说明；`fingerprint` 是同一账号的稳定摘要(例如 Key 的 sha256 前缀)，只用来识别重复登录；
     `models` 只在这个账号的模型和引擎清单不同时给。没给时，所选模型在引擎清单里、却不在该账号新会话的 `model` 配置项里，Cindy 会关掉这个会话改用下一个账号；
     所有账号都不提供时报告没有可用账号，不会改用别的模型。
   - `accountLogin({ harnessId, accountDir?, methodId, secret? })` → `{ ok: true }` 或 `{ ok: false, error: "cancelled" | "timeout" | "busy" | "unsupported" | "invalid-secret" | "failed", message? }`。
     浏览器登录最长等 11 分钟，等待期间至少每 20 秒发一次进度 notification 或写一行 stderr，否则 60 秒没有动静就会超时。`secret` 只用来写进
     这个账号目录里 Agent 自己的凭据存储，不要写日志、不要回传。
   - `accountLoginCancel({ harnessId, accountDir? })` → `{ ok: true }`，结束正在等待的登录。
   - `usage` 多一个可选参数 `accountDir`，返回那个账号的用量。窗口可以加 `windowMinutes`(窗口长度，例如 5 小时为 300)和 `models`(这个窗口只限这些模型)，
     Cindy 据此优先用快要作废的额度。账号报告 `usage-limit` 后，Cindy 会立即重新读取它的用量。
4. 让 Cindy 能换号与识别连接故障：Agent 在 `session/new`、`session/load`、`session/resume`、`session/prompt` 因账号或网络/代理原因失败时，入口在 JSON-RPC 错误里加
   `error.data._meta.cindy = { kind: "usage-limit" | "auth-required" | "overloaded" | "network-error", resetsAt?: <毫秒>, model?, proxy? }`：额度用完(有周期重置的给 `resetsAt`，
   余额不足这类没有重置时刻的不给)、需要重新登录、服务繁忙或限流、上游或出站代理不可达(`proxy` 可选，只放脱敏后的 `host:port` 或不含凭证的代理地址，避免把断网/代理拒连误判为账号故障或无法恢复历史会话；注意旧版 Cindy 会把 `session/load`/`session/resume` 的非账号错误视作无法恢复历史会话，需兼容旧端时优先在 `session/new` 和 `session/prompt` 上报 `network-error`)。若引擎向 `PUT /harnesses` 发布了具体模型列表，`session/new` 须返回对应 `model` 配置项，否则新建会话在缺少可用模型时会快速失败而不是继续发送 `session/prompt`（仅默认模型的引擎保持不发 `models` 列表即可）。其余消息原样转发。没有分类时 Cindy 只能识别启动失败和 `-32000` 登录失效。
   - 遇到需要用户自己处理的情况，在 `session/new` 或 `session/prompt` 用 JSON-RPC 错误码 `-32603`，并提供
     `error.data._meta.cindy = { kind: "action-required", userMessage: "面向用户的原因和处理办法", userMessages?: { en: "...", ja: "..." }, action?: "open-plugin-settings" }`。
     `userMessage` 必填，使用纯文本，清洗后最多 300 个 Unicode 字符；可选的 `userMessages` 按语言标签提供最多 16 条翻译，每条同样最多 300 字符。Cindy 按界面语言选择，缺少对应翻译时使用 `userMessage`。
     可选动作只支持 `open-plugin-settings`，由 Cindy 在插件有设置页时提供入口。`session/load` 和 `session/resume` 暂不使用这个类别，旧版 Cindy 会把这两步的非账号错误当成无法恢复历史会话。


旧版 Cindy 不会传这个参数，也不会调用这些方法，插件照旧按原有登录运行。

### 让用户到模型供应商里管理引擎

引擎的账号、用量、模型开关和显示名都在 Cindy 的「设置 → 模型供应商」里管理，设置页不必自己再做一套。
放一个按钮，在点击时请 Cindy 打开那一页并选中这个引擎：

```js
button.addEventListener('click', async () => {
  const response = await fetch('/harnesses/open-settings', {
    method: 'POST',
    body: JSON.stringify({ id: 'dsh' }),
  });
  if (!response.ok) hint.hidden = false; // 例如「请到 设置 → 模型供应商 → DeepSeek Harness 管理账号」
});
```

- `id` 只能是本插件 `harnesses` 里声明的引擎。Cindy 在主窗口打开「设置 → 模型供应商」并选中它，成功时回
  `{ "ok": true }`。这只是导航：不改任何设置，也不返回引擎或账号的任何信息。
- 必须紧跟用户在这个页面里的一次点击或按键：Cindy 只认它自己看到的那一次操作，约 3 秒内有效，用过即失效。
  页面加载时、定时器里或没有用户操作时调用得到 403；同一次操作不能既打开设置页、又用于派活或打开任务页。
- 始终保留一句文字引导。不支持这个接口的 Cindy、手机和远程查看的设置页返回 404，没有可显示设置的窗口时
  返回 503；请求不成功时让用户按文字自己过去。
- 想只在能用的地方显示按钮，页面加载时 `GET` 同一路径：支持的 Cindy 回 405（它只收 POST），其余回 404。
  这次探测不需要用户操作，也不会打开任何界面。

### 联调与生产实践常见坑

以下是真实 ACP 插件（如 Antigravity、DSH）联调中反复踩过的关键点，编写入口和 worker 时请逐项核对：

1. **退出前刷空 stdout**：外部 Agent 退出时，不要在 `exit` 事件里立刻 `process.exit()` 丢掉尚未读完的 `agent.stdout` 缓冲；等待 stdout `end`／刷空后再退出，否则最后一条响应或错误会丢失。
2. **远程工作区的 MCP 预热与断流清理**：部分外部 CLI 对 `mcpServers` 的启动预载有短超时（例如 5 秒），在跨电脑／高延迟网络下容易来不及完成首次握手。若入口自行代理或预热 MCP HTTP 握手，失败时必须立即关闭半开流、限制保留的失败连接数，并将断流状态传播给对端，避免悬空连接泄漏。
3. **用量探测节流与并发失效防护**：主 worker 的 `usage` 方法可能被桌面、菜单栏、小组件与手机高频触发。插件内部应对上游 `/usage` 探测做「活跃短 TTL（如 5 分钟）+ 空闲长冷却（如 60 分钟）」的持久化节流，并合并在途探测、在长回合运行中刷新活跃时间戳，避免打爆上游限流或因并发失效返回错乱快照。
4. **配置／模型探测必须响应取消并回收子进程**：用临时会话探测模型列表与 `efforts` 时，必须给探测加硬超时与并发上限，桥接取消或插件停用时立即中止探测子进程，并在升级 CLI 后回收旧安装目录。
5. **外部 CLI 的工具数量上限**：部分外部 CLI 对所有 MCP 暴露的总工具数有共享上限，超限时可能丢弃后续工具；确保你的入口不额外膨胀冗余工具，并让 Cindy 的插件网关与 Orca 发现入口保持可用。
6. **环境变量**：插件入口默认沿用基础环境和已有代理兼容；需要完整的 Proxy、证书或 CLI 环境时，声明 `node.inheritEnv: true`，按 [§4.12](plugin-node-worker.md#继承宿主环境) 全量继承执行宿主已有的环境。它不额外加载用户终端 shell 配置。CLI 专有路径或配置仍可通过插件设置提供，不假定宿主已持有所需变量。

### 从其他界面发来的用户消息

同一会话可能同时开在引擎自己的界面里。用户在那边发消息时，引擎可在该会话发标准 ACP `user_message_chunk`，
Cindy 会把它显示为用户消息，并标明来自此插件。分段发送时用同一个 `messageId`，不同消息换新的 `messageId`。
Cindy 自己发出的 `session/prompt` 或插话被原样回显时不会重复显示。这类消息只用于显示和历史，不作为用户授权。

### 让用户打开引擎已有的会话

用户可在「设置 → 任务导入」展开你的引擎，列出并打开它自己保存的会话。全部使用标准 ACP，不需要额外声明：

- 在 `initialize` 声明 `sessionCapabilities.list` 后，Cindy 才会调用 `session/list`。只在用户展开或刷新时启动一次入口，
  可能带 `cwd` 过滤，并按 `nextCursor` 翻页。没有 `sessionId` 或 `cwd` 的条目会被忽略。
- 用户首次打开时，声明了 `loadSession` 就调用 `session/load`，即使同时声明 `resume`。返回响应前按原顺序发完全部历史，
  用户消息用 `user_message_chunk`；响应之后才到的历史不会显示。没有历史也可以继续，Cindy 会提示历史不可见。
- 只声明 `sessionCapabilities.resume` 时调用 `session/resume`；两者都没有时只展示列表。
- 这次连接的 `mcpServers` 为空，读完历史就退出，不发 `session/prompt`。之后用户发消息时，Cindy 按平常的方式恢复同一个 `sessionId`。
- 会话不存在或无法恢复时返回错误，不要改为新建会话。

### 子代理对话

Cindy 在 ACP 握手中声明可选的 `clientCapabilities.subagents: {}`。引擎可在父会话发
`subagent_update`（`update.sessionId` 是子会话 ID），随后在子会话的
`session/update` 中上报公开消息、工具调用和结果。Cindy 按父任务保存这些记录。
同一个子会话可以继续工作；发布新的 `state` 即可。仅当客户端声明该能力时发送这些通知。

## 4.6.4.3 企业 BYOK 模型附加授权

`byokModelRelay` 只申请安装授权。引擎还须经 `PUT /harnesses` 上报 `available: true`，且生效的 `hostModelRouting.protocols` 包含 `anthropic-messages`。取值与普通宿主模型路由相同：上报的路由整份覆盖 `ghost.json` 的静态声明；没有上报路由时使用静态声明。插件拿不到密钥。首版仅支持来源为企业、由企业统一管理且使用 Anthropic Messages 格式的 BYOK 连接；个人自行配置的 BYOK 不在范围内。个人和企业使用的 Cindy AI 模型都不需要这项授权，也不受它控制。以后若扩大适用范围，必须用新的授权说明 key 让用户重新确认，不能沿用现有批准。

要配对企业 BYOK 模型，生效的路由须省略 `providers`（不限），或在名单中包含 `byok`。仅声明 `["byok"]` 时不会匹配个人自定义供应商或 xAI；企业来源、Messages 协议和安装批准仍是必需条件。显式空数组仍会被拒绝。Node Host 首版不支持企业 BYOK，不匹配此类别。旧版 Cindy 接受该 slug 但只把它当精确 ID，匹配不到 `byok-<UUID>` 企业行，也不会因这个值拒绝上报。只允许配对企业 BYOK 的插件，必须把 `minCindyVersion` 设为首次支持 `byok` 类别的 Cindy 版本或更高版本。这只能约束正常分发渠道；如果手动安装到旧版 Cindy，运行时上报的 `providers: ["byok"]` 仍可能匹配 ID 恰好为 `byok` 的个人供应商。

要明确撤回企业 BYOK，请上报 `available: false`，或上报至少包含一个宿主认识的协议、但不含 `anthropic-messages` 的路由，或在可识别的运行时路由中上报不含 `byok` 的有效非空 `providers` 名单。宿主会立即撤销转发并中止正在运行的任务引擎。省略 `hostModelRouting`，或上报的协议全部被宿主忽略时，都会回退到 `ghost.json` 的静态声明；若静态路由仍匹配，不会撤权。

仅当前企业市场安装的插件、以及在当前企业命名空间显式 Forge 安装的作者自测包可申请。引擎的 `harnesses[]` 清单中声明 `byokModelRelay: { "protocol": "anthropic-messages" }`；非纯桥接插件按原流程手动安装或更新扩大权限时，宿主显示「使用企业 BYOK 模型」并要求确认；不继承普通引擎批准。纯桥接插件新手装时不申请这项确认，须有企业绑定才能路由 BYOK；已有独立批准的安装继续沿用。

**企业 BYOK 供应商绑定**：企业管理员可在后台将声明了 `byokModelRelay` 的企业插件绑定到一个 BYOK 供应商，并选定使用该插件的模型。支持绑定的客户端收到该成员可用的供应商目录后，会按插件 ID 安装或复用该插件；它只在选定的模型下作为执行引擎出现。只走企业 BYOK 的 ACP 桥接插件不出现在成员市场，企业成员可按插件 ID 获取。旧客户端不会自动安装，仍走原有手动安装流程。

绑定只自动批准运行引擎必需的权限（执行插件代码、驻留、Node 入口与引擎）、企业 BYOK 转发，以及声明的 `confirm: true`。工具免审批、文件关联、交互页面、控制点等不在此范围；纯桥接插件不要声明这些额外权限。

桥接插件可在 `network.hosts` 声明 1–8 个具体公网主机。使用裸 ASCII DNS 名，国际化域名写合法的 ASCII Punycode；不接受通配符、IP、端口或本地域名。只检查 ICANN 公共后缀，允许 `sample.github.io` 等私有后缀下的具体公网主机。绑定安装不会批准一般联网；未获成员独立批准的域名每次通过 Cindy 下载都要确认，其他联网仍须经安装审阅。插件可检查 `typeof cindy.downloads.confirm === 'function'`，先确认，再调用返回的 `start()`。成员取消或插件页关闭／重载带 `cancelled: true`；确认超时或弹窗不可用返回各自的失败说明，不带 `cancelled`。完整契约见[下载公开大文件与进度](plugin-node-worker.md#下载公开大文件与进度)。

绑定消失时（例如管理员解绑或成员失去供应商访问权限），宿主撤权并停止依靠绑定运行的会话，再卸载由绑定安装的实例；成员原先手动安装的实例保留，回到原有的成员批准规则。

发布企业转发能力之前的宿主会保留不认识的引擎扩展，但不会启用企业转发。理解本期协议的宿主在安装新包时只接受 `byokModelRelay` 对象中的 `protocol`，有额外字段就会拒装。以后如需扩展，应在 `harnesses[]` 的引擎声明上追加可选的同级字段。

手动导入、公开市场、root 和旧来源不授予本能力。第一版不支持 Node Host、在其它电脑执行或通过供应商分享借用。本机执行的任务可像使用企业 BYOK 模型的内置引擎任务一样接受同账号远程操作以及共享任务访客输入；转发和用量始终归持有企业凭证的电脑及其当前账号。

BYOK 任务复用 [宿主模型路由（§4.6.4）](#464-提供任务执行引擎harnesses) 的环境变量：`CINDY_HOST_MODEL_PROXY_URL`、`CINDY_HOST_MODEL_PROXY_TOKEN`、`CINDY_HOST_MODEL_PROTOCOL`、`CINDY_HOST_MODEL_ID`，以及有已确认值时才设置的 `CINDY_HOST_MODEL_CONTEXT_WINDOW` 和 `CINDY_HOST_MODEL_MAX_OUTPUT_TOKENS`。Anthropic Messages 发送到 `POST <CINDY_HOST_MODEL_PROXY_URL>/messages`（即 `/v1/messages`），换模型关闭旧代理和引擎，下次发送时用新路由续接。不要记录或落盘代理口令；如果包装进程自己做 CLI 回环代理，不要再把宿主口令和地址继承给 CLI 子进程。包装进程退出、会话关闭、插件停用/卸载/换版/换源、切换账号或组织、模型不可用或 BYOK 凭证撤销后，口令失效；最长保留 24 小时。

**思考强度**：企业目录明确绑定这个引擎时，Cindy 可在 `session/new`、`session/load`、`session/resume` 和每次 `session/prompt` 附带 `_meta.cindy.byokModelEffort`。例如 `{ "efforts": ["low", "high", "max"], "effort": "high" }` 说明此模型允许这三个档位，本任务当前使用 `high`。档位取自企业目录，未指定当前档位时 `effort` 为 `null`，无有效档位时省略整个扩展。插件可以忽略它，也可以用当前档位生成自己的请求。Cindy 不要求回执，也不通过 `session/set_config_option` 设置该档位。普通 ACP 模型继续使用插件自己声明的思考强度。

BYOK 只接受 `POST /v1/messages`，保留查询参数，按本次授权直接改写 `model` 并重新编码 JSON。企业目录绑定的任务若有当前档位，代理仅在请求缺少 `output_config.effort` 时补上；插件已经提供的值和其他参数保留。任务切档后，下一条请求使用新值。回环口令可通过 `Authorization: Bearer` 或 `x-api-key` 提交；同名鉴权头不得重复，同时发送两种时都必须是当前口令。仍拒绝 `Origin` 或 `Upgrade`。出站替换凭证，移除 Cookie、逐跳请求头（含 `Connection` 点名字段）和转发来源标记，强制 `Accept-Encoding: identity`，重算 `Host` 和 `Content-Length`；其它请求头照常转发。

上游响应保留状态码和响应头（包括 `request-id`、限流头和 `Retry-After`），但移除逐跳头和 `Set-Cookie`，并修正与实际回包不一致的长度和编码。上游 HTTP 错误体和 SSE 错误事件原样转发，仅将回显的本次上游密钥替换为 `[REDACTED]`。HTTP 错误体和 SSE 只接受未压缩（包括 `identity`）或宿主可确认解压的单层 `gzip`、`x-gzip`、`deflate`、`br`。媒体类型冲突或无法解析时，不转发上游正文。HTTP 错误体在未声明字符集或使用 UTF-8 / US-ASCII 时才整段检查；超过 64 KiB 或无法确认密钥已抹掉时，保留上游状态码并返回通用错误。无法检查的 SSE 流不转发；可以检查的流只扫描完整错误事件，不扫描正常模型输出。Cindy 自己生成的错误仍以 Anthropic 格式返回。下列是企业 BYOK 专有的附加错误码与文案：

| HTTP 状态 | `error.code` | `error.message` |
| --- | --- | --- |
| 401 | `byok_relay_auth_required` | `Enterprise BYOK model relay authentication failed.` |
| 403 | `byok_relay_revoked` | `Enterprise BYOK model permission has changed. Restart the task engine.` |
| 403 | `byok_relay_revoked` | `The enterprise BYOK model is no longer available. Restart the task engine.` |
| 403 | `byok_relay_invalid_target` | `The enterprise BYOK model relay accepts only local Anthropic Messages requests.` |

上游错误码也会透传。即使收到 `byok_relay_revoked`，包装进程也不能仅凭回包认定宿主已撤权；以宿主停止包装进程或关闭连接为准。

流式请求开始交付后宿主不重放；包装器按自身的 ACP 恢复策略处理流中的错误。CLI 主动断开时宿主只取消相应上游请求，不关闭包装进程。宿主按收到的上游用量对任务结算，不依赖插件重复上报用量。该能力不提供外部 CLI 自身的登录资格。

插件页面可读 `cindy.host.capabilities().features['models.byokPluginRelay']` 判断宿主是否支持同一套进程契约；这不表示某条远程路由可用，也不是对当前包、对话或模型的授权证明。实际是否获准以本次入口的启动数据为准。

## 4.6.4.4 Cindy 会话上下文快照

这是可选 ACP 扩展，不写进 `ghost.json` 或 `PUT /harnesses`。它只把普通任务已经能接收的内容改放到系统附录：用户个性化指令、当前可见的插件和技能索引、适用的记忆索引和规则，以及已开放工具的通用说明。权限、目录变更、Orca 角色和设备说明走原来的通道。审查、应用工具限制模式和伙伴任务不启用。

1. Cindy 在 `initialize` 请求的 `_meta.cindy.contextSnapshot` 发送 `{"version":1}`。入口确认能把文本作为本会话的系统附录安装，且在加载或续接时不会重复追加，才在同一回包字段回复 `{"version":1,"maxUtf8Bytes":32768}`（可声明更小的正整数上限）。
2. 双方支持时，Cindy 在 `session/new`、`session/load` 或 `session/resume` 的 `_meta.cindy.contextSnapshot` 中发送 `{version:1,snapshotId,text}`。只追加一次，成功回包用同一字段回复 `{snapshotId}`；没安装不可确认。Cindy 收到匹配回执才发送用户消息。本次不另发 `systemPrompt`，也不在消息里补送相同内容。优先使用引擎的原生系统提示词接口；不要写到全局配置或日志。
3. 缺少任一方声明、版本不认识，或正文超过双方上限（Cindy 最多 32 KiB，按 UTF-8 字节计）时，使用旧流程：若声明了 `systemPrompt`，它仍只包含用户自定义的指令。新插件也要能在旧宿主或降级时接收旧流程；是否启用看本次会话请求，而不是只看 `initialize`。
4. 文本只在 Cindy 当前运行中保留，仍在缓存的会话重连复用；缓存满时淘汰最久未用的快照，淘汰后再次打开或冷启动时重新读取。远程或托管会话按执行端当前授权和宿主提供的启动资料装配。不随分享包迁移。没变化的系统附录有助于缓存，不代表服务商保证命中。快照提供线索，不是权限；只有执行时宿主的检查能授权访问。

引擎原生压缩完成后，可发 `session/update`，在其中的 `update` 填 `{"sessionUpdate":"usage_update","used":12000,"size":200000,"_meta":{"cindy":{"compacted":true}}}`。填实际压缩后的用量与上下文窗口，只为这次压缩标记一次；不是计费回执。使用快照的会话里，Cindy 下一条普通消息只按需恢复目录授权、当前 Orca 角色等动态说明，不请求插件重装系统附录，也不补发花名册或记忆索引。
