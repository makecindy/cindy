## 插件界面扩展：具名页面、原生入口和宿主操作

按 §0a 核验执行宿主源码包含 `mcpApps.host` 和 `open-resource`。
原生贡献入口用于 Desktop 本机。插件页面任务可在原提供电脑、同账号的另一台电脑和手机打开，并遵循既有共享任务授权。旧工具卡片和 panel/mainView/taskView 沿用原契约。

复杂页面继续使用官方 `@modelcontextprotocol/ext-apps` SDK 的 `App`、资源、主题、CSP 和销毁协议。
业务仍由原 `main.js` 执行，不另起 MCP 服务，不为打开页面伪造工具调用。

### 打开任务和设置链接

用原有 `app.openLink({ url })` 打开 `cindy://session/<任务 ID>` 或 `get_settings_link`
返回的 `cindy://settings-link/…`。任务链接可保留 `device` 和 `message` 参数。
Desktop 本机、同账号另一台电脑和手机都在当前查看端导航，远程 Desktop 和手机省略任务设备时
使用页面的执行电脑。其余 `cindy://` 链接及共享任务访客请求会失败。调用仍沿用原有
网页链接的触发规则，无额外点按要求。执行端或查看端版本不支持时，捕获这一次
`openLink` 的失败并保留页面原位。HTTP(S) 继续按原有规则打开。

### 标题、全屏与可用尺寸

右侧栏页签（含分离窗口）、入口旁弹层、`sidebar.section` 不重复显示卡片标题；加载与重试在页面区域。
来源由宿主安装记录决定，例外来源只在入口/页签悬停提示中显示，页面不能通过改名隐藏来源。
`message.body`、`tool.body`、`settings.section` 仍有紧凑标题栏。
桌面有标题栏且已就绪的页面默认有全屏按钮，前提是 App 的 `availableDisplayModes` 支持 fullscreen；手机只有 inline。
对话卡片的资源可声明 `mcpApps.ui.resources[].initialHeight`，值须为有限数字（例如 `240`），单位为 CSS px。宿主将超出范围的值限制到 80–720。同宽时宿主优先使用本机记住的高度，页面就绪后仍需上报实际尺寸。
资源可声明 `hostFullscreenButton: false` 隐藏该按钮（缺省 true），只影响宿主按钮，不禁止 `app.requestDisplayMode({mode:"fullscreen"})`。
该字段映射为资源 `_meta["cindy/host-fullscreen-button"]`，自定义 MCP 可直接提供此扩展。
旧宿主的资源解析保留并忽略该字段，不会拒装；要依赖按钮隐藏行为时，核验实际发布版本并填写对应 `minCindyVersion`，不要猜版本号。

页签与全屏收到固定 `hostContext.containerDimensions: {width,height}`，页面铺满可用区域；
尺寸变化走原 host-context 更新。页面应处理自身滚动，不要使用 `overflow:hidden` 截掉长内容。
对话、弹层和折叠区仍是 `{width,maxHeight}` 内容高度模式；不要把这两种模式混作同一种自动增高布局。

### 声明与打开

```json
{
  "mcpApps": {
    "ui": {
      "resources": [{ "uri": "ui://board", "file": "ui/board.html" }],
      "tools": {}
    },
    "host": {
      "views": [{ "id": "board", "title": "任务工作台", "resourceUri": "ui://board", "scope": "task" }],
      "contributions": [{ "id": "open", "title": "打开工作台", "position": "composer.toolbar", "view": "board" }],
      "capabilities": ["context", "draft"]
    }
  }
}
```

这是清单片段；其余身份字段仍按 [manifest](plugin-manifest.md) 填写。
页面只需引用 `mcpApps.ui.resources`，允许 `tools:{}`。`scope` 缺省为 `global`，不借台前任务；
`task` 页面只能从真实本机任务打开。已安装并启用插件声明的页面和命令可从插件详情、任务标题栏菜单进入。
同实例、视图和任务再次打开会聚焦已有页签；更新输入不重建页面。

页面也可成为 [插件任务的主页面](plugin-agent-tasks.md#4112a-新建插件页面任务)。

原生按钮可额外声明 `presentation:"popover"`，在入口旁打开同一插件交互视图资源；缺省仍打开侧栏页签。
仅适用于 `composer.header/composer.toolbar/session.header/statusbar/statusbar.trailing/workdir.menu/message.actions/turn.footer` 的页面按钮；
正文位置与更多菜单保持各自承载方式。页面在弹层打开后才加载，关闭、入口离开视口或区域隐藏即释放。
弹层也按[首屏超时与重试](plugin-interactive-pages.md#首屏超时与重试)实现，加载和重试留在弹层内，关闭时取消未完成的读取。
弹层方式在安装/更新时随声明展示，不需要为入口单独授权。例：
`{"id":"quick","title":"快捷面板","position":"composer.toolbar","view":"board","presentation":"popover"}`。
这类普通工具栏按钮显示在输入框底部的中部控件区，带 `icon` 也显示文字。
需要输入框内左侧的纯图标时，核对下文的任务内联动作。需要输入框上方入口时按
`composer.header` 检查图标或文字外观。

#### 输入框内联动作

`composer.header` 和 `composer.toolbar` 的原生按钮引用 `scope:"task"` 页面时可附加
`composerAction:"inline"`。按钮只在已有本机 Desktop 任务的输入框可用。工具栏入口在左侧显示
纯图标，以 `title` 作可访问名称和提示，`icon:"sparkles"` 可选。上方按钮复用靠右单行和标题截断。
新增内联入口没有隐式可见默认值：静态入口必须在 contribution 声明 `visible:true`；
需要等待配置或按需出现的入口声明 `visible:false`，只在确有内容时发布 `{visible:true,title}`。
空配置、读取失败或移除条目时发布 `{visible:false}`，隐藏后不留空槽或空行。
隐藏仍保留按需状态需求，后续更新可以恢复显示；既有非内联控件保持原声明行为。

`composer.header` 的按钮声明 `icon` 时显示为图标按钮，未声明时显示文字。
图标名沿用原生导航图标名，并支持 `sparkles`，未知名称显示 puzzle。
图标按钮与文字按钮同高并垂直居中，`title` 保留完整悬停提示和可访问名称。
收入「更多」后在上方横向浮动栏中展开，保留图标按钮或文字按钮的原样式与顺序。
浮动栏按内容收拢宽度，达到可用宽度上限后换行；图标按钮保持无常驻背景与边框，完整名称由悬停提示和可访问名称提供。

点击才加载该页面。同一编辑器一次只运行一个动作，工具栏按钮本身显示忙碌状态。
这只改变动作的呈现方式，不限定业务类型，也不增加权限。页面可以调用本插件已声明的
`app` 可见工具，组合其已获准的模型、网络、文件等能力；只有声明 `draft` 才获得草稿接口。
`read/append/replace/replace-selection` 沿用既有语义，追加始终追加；是否去重、如何组织文本、
使用什么提示词由插件决定。客户端只负责编辑器写入、版本校验与撤销边界。
仅由此入口打开的页面会收到 `app.getHostContext().cindy.composerAction`，其中 `version:1`
表示单次动作契约，`dynamicItems:true`、`draftDocument:true`、`queuedActions:true` 分别表示动态项目、结构化草稿写入和动作排队可用。
这些标记仅用于接口探测，不授予未声明的草稿、文件或模型权限。
依赖此能力的插件应将已验证支持此接口的 Cindy 版本登记为 `minCindyVersion`。
页面缺少此标记时应等待用户从支持版本的输入框打开。兼容旧式弹层的 manifest 可保留
`presentation:"popover"`，旧宿主的弹层不会提供内联动作标记。

连接后仅尝试一次 `cindy.ui.composerAction({phase:"start"})`。只有 MCP 回执明确包含
`{started:true}` 才执行，可从 `structuredContent` 或 JSON 文本正文读取。
错误回执、异常正文、超时和断线后的重复请求都应直接结束。任务草稿仍用
`cindy.ui.draft` 的既有读取、追加和带 revision 替换，替换作为独立的编辑器撤销步骤。
动作结束时调用 `cindy.ui.composerAction({phase:"finish",status:"success"|"error",message?})`。
`message` 为最多 160 个字符的本地化状态文本，请省略草稿内容、凭证和原始错误。
完成只更新本次点击的显示。由于完成会关闭页面，无需等待回执或重试。关闭、替换或重连都会释放页面。
内联动作的草稿和模型工具仍按
页面已获准的能力及工具可见性使用。

#### 动作调度与取消

内联动作可声明 `concurrency:"queue"|"replace"`；省略和未知值沿用 `replace`。
这只是同一编辑器的执行策略，不新增工具或草稿权限，也不按插件名称或草稿写入模式猜策略。

- `queue`：连续选择不同排队动作，按点击顺序执行。待执行动作不加载页面、不读草稿或调用工具；
  前一动作成功、失败或超时后才启动下一项。正在执行或已排队的同一项目重复点击会合并，完成后可再次点击。
- `replace`：替换当前动作并清空待执行动作。选择排队动作时，若当前运行的是互斥动作，也会先取消该互斥动作；
  只有排队动作之间顺序执行。原有未声明调度方式的内联动作保持原行为。

例：`{"id":"insert","title":"插入片段","position":"composer.header","view":"task-action","composerAction":"inline","concurrency":"queue","visible":true}`。
依赖排队的页面应检查 `hostContext.cindy.composerAction.queuedActions === true`，并登记实际验证的最低宿主版本。
每个输入框最多保留 512 个待执行动作，达到上限时宿主反馈失败，不启动额外工作。

隐藏、禁用、移除或撤权会取消对应的在途和待执行动作；切任务、编辑器失效或区域隐藏时全部释放。
仅收起「更多」不会取消已经接受的动作。执行中请使用按钮自身的忙碌状态或另行声明的状态控件，
不要通过禁用本动作来表示忙碌。无响应动作沿用工具调用的 30 分钟总时长上限，释放后继续处理下一项。

内联页面释放会取消其在途工具调用。工具调用 `oneshot_text` 时须透传收到的 `callId`，
原调用的取消会沿现有工具生命周期传到模型和模型启动等待，返回 `CANCELLED`，不采纳迟到结果。
取消是向供应商传递终止请求，不能撤回供应商已处理的内容或已产生的费用。

插件需要主动反馈时，复用已有通用入口，均由插件决定是否展示：

- 阶段、百分比或简短提示：声明 `kind:"status"` 的原生控件，使用 `cindy.ui.updateContribution`
  更新 `title/visible`；也可更新动作按钮本身的标题。工具的标准 `onprogress` 可供页面接收，
  由插件选择转换为哪些面向用户的状态，不自动把每条底层进度弹给用户。
- 成功、提醒或失败轻提示：后台声明 `notify:true`，使用既有 `cindy.send({type:'notify',text,tone})`。
  遵循通知能力的限速，不用连续 toast 刷进度。
- 需要查看详情或继续交互：显式调用 `cindy.ui.open` 打开本插件已声明的页面，或沿用原弹层入口。

例如，在 `contributions` 中声明按需出现的状态文字：

```json
{"id":"job-progress","title":"处理中","position":"composer.header","kind":"status","visible":false}
```

后台按该任务更新，结束时主动隐藏；不占用草稿，也不发送聊天消息：

```js
await cindy.ui.updateContribution('job-progress', () => ({ title: '处理中 40%', visible: true }), { sessionId });
await cindy.ui.updateContribution('job-progress', () => ({ visible: false }), { sessionId });
```

#### 动态按钮集合

在 `composer.header` 按钮上声明 `dynamicItems:true`，把它作为一组原生动作的模板。
本能力仅用于已有本机 Desktop 任务的真实输入框；新建页、临时草稿、远程任务和共享访客不展示或执行。
模板本身始终不渲染，也不预留固定槽位；每个实际项目继承该模板的 `tool` 或 `view`、静态参数与权限。
支持普通工具按钮及 `composerAction:"inline"` 的任务页面按钮。例如：

```json
{"id":"actions","title":"操作集合","position":"composer.header","view":"task-action","composerAction":"inline","dynamicItems":true,"visible":false}
```

只在有实际内容时发布 `visible:true` 与完整项目列表；项目顺序就是原生排列顺序：

```js
await cindy.ui.updateContribution('actions', () => ({ visible: true, items: [
  { id: 'first', title: '第一个操作' },
  { id: 'second', title: '第二个操作', icon: 'sparkles' },
] }), { sessionId });
// 清空后不留下模板按钮、更多按钮或间距。
await cindy.ui.updateContribution('actions', () => ({ visible: true, items: [] }), { sessionId });
```

项目字段只有 `id/title/icon/disabled/visible`，ID 唯一且不随排序改变；`visible:false` 隐藏单项。
项目不能改工具、页面、静态参数或权限。点击后将该项目 ID 作为既有 `value` 参数交给原动作；
内联页面从 `hostContext.cindy.input.value` 读取。普通工具调用会核对当前调用窗口已发布的项目，
移除、隐藏、禁用或撤权后的项目不能继续调用。沿用通用状态限制，单次列表最多 512 项，
每个模板仅占一份状态订阅，不为每个项目启动页面或增加轮询。

#### 结构化草稿写入

`cindy.ui.draft` 写入支持 `text` 或 `document` 二选一。`document` 使用读取接口返回的 Tiptap JSON
文档格式，可用于 `append/replace/replace-selection`；替换仍需起始 `revision`。
结构化写入要求当前任务已挂载可编辑的输入框，宿主用该编辑器 schema 校验，再沿原保存与撤销流程写入。
非法文档、版本冲突、锁定或已失效动作都不写；附件不属于该文档字段，继续由原输入框管理。

```js
await app.callServerTool({ name: 'cindy.ui.draft', arguments: {
  mode: 'replace', document, revision,
} });
```

插件需要保留引用、格式或其它非文本节点时，应在读取的原文档上只修改目标文字并提交完整文档。
宿主不替插件决定哪些文字需要整理，也不向模型自动发送引用元数据。文本写入及旧普通页面接口保持原有语义。
单次文本长度或结构化文档的 JSON 长度上限为 128000 字符；一次写入是一条独立撤销记录。

入口指定 `view` 或 `tool` 之一。`arguments` 为静态 JSON：页面收到 `hostContext.cindy.input`，
工具收到对应参数。`kind:"select"` 还会加入用户选择的 `value`，并须声明
`options:[{"label":"全部","value":"all"}]`。`kind:"status"` 只显示状态，不声明动作。
工具必须在 `tools[]` 声明，并在 `mcpApps.ui.tools` 开放 `app` 可见性；沿原插件执行入口及一次性来源凭据执行。
整版安装/更新批准有效且插件已启用即可使用这些声明，不另建分项授权，不走 Agent MCP 审批或调用时确认。

| position | 位置 |
| --- | --- |
| `composer.header` | 任务输入框卡片正上方，与运行状态、耗时和 token 速率同排；按声明顺序从右往左排列，文字按钮按内容取有上限的紧凑宽度，一行放不下的入口收入「更多」横向浮动栏，长标题截断并保留完整提示；无可见贡献时不占空间 |
| `composer.toolbar` | 输入框内底部工具栏 |
| `session.header` | 任务标题栏 |
| `statusbar` | 输入框下方的任务状态栏，位于目录／对话标识与用量信息之间，Popover 采用紧凑触发按钮 |
| `statusbar.trailing` | 已有任务的状态栏右侧，紧邻额度与上下文区域左边，Popover 贴紧凑按钮右边缘向上展开 |
| `workdir.menu` | 本机任务输入框下方的工作目录菜单，可声明多个页面或工具动作 |
| `message.actions` | 消息操作栏末尾，可声明[手动读取和扩展单条回复](#手动读取和扩展单条回复) |
| `message.menu` | 消息「更多」菜单内部 |
| `message.selection` | 选中 AI 回复正文时的浮动操作条 |
| `turn.footer` | 已结束的 AI 消息末尾 |
| `message.body` | 消息正文的可选展示 |
| `tool.body` | 工具详情的可选展示 |
| `sidebar.navigation` | 全局导航行，收窄侧栏时显示图标 |
| `session.menu` | 任务列表右键菜单及任务标题的同一操作菜单 |
| `session.badge` | 置顶卡片、单行和双行列表时间左侧的只读状态徽标 |
| `settings.section` | Cindy 设置页中的插件配置页面 |
| `composer.completion` | 输入 `/` 或 `@` 后的文本补全提供者 |
| `composer.attachment` | 用户新添加附件的处理提供者 |
| `sidebar.section` | 侧栏中的折叠插件交互视图分区 |
| `window.titlebar` | 窗口标题区的原生图标按钮 |

`statusbar` 等原生控件位置支持 `button`、`select` 和 `status`。需要点击打开页面或调用工具时，
声明 `kind:"button"` 并指定 `view` 或 `tool`；示例的底部「示例已就绪」按钮会打开当前任务页。
空闲时既无内容也无需保留手动入口的控件可用 `visible: false` 隐藏。用[按需状态更新](plugin-host-ui-sdk.md#原生小控件按需更新)
在有值时发布 `visible: true`，清空后恢复隐藏，减少空态占位。

本机插件已获 `agent.hostTools: ["history"]` 授权时，可在 `statusbar` 或 `statusbar.trailing` 的
`kind:"status"` 或 `kind:"button"` 条目加 `remoteSessions:true`，在查看端显示同账号已连接且允许远控的电脑上的任务、伙伴主聊和私聊话题状态。
按钮需指定 `tool`，或指定 `view` 且 `presentation:"popover"`；点击后在查看端运行本机已安装的同一插件（页面或工具），
使用查看端插件已获批准的宿主工具组，不转发目标电脑上的插件工具或页面。
默认关闭。共享任务访客、SSH 和选择框不支持；离线、撤权或关闭远控时入口隐藏或不可用。状态由查看端插件提供，不补取远端数据。

状态栏按钮默认使用与工作目录标签一致的 12 号字。`fontSize` 可设为数字 12、13 或 14，其他值沿用默认字号。

要把 Open in 放到工作目录上，在 `mcpApps.host.contributions` 声明：
`{"id":"open-in","title":"Open in","position":"workdir.menu","view":"open-in-page","presentation":"popover"}`。
`open-in-page` 是插件已声明的页面 ID。用户点目录名后可选系统文件管理器或插件操作。选择 Open in 才加载页面。
任务页面（弹层或侧栏）声明 `scope:"task"` 和 `context` 能力后，通过 `app.getHostContext().cindy.context.workingDir` 读取用户点选的目录（含当前显示的 worktree）。目录的文件操作沿用已有授权。
旧客户端忽略此位置，兼容旧版时可保留原状态栏入口。

`message.menu` 声明菜单动作，`kind` 缺省或填 `button`，引用 `view` 或 `tool`；
不在菜单内嵌选择框、状态条或任意页面。`match.roles` 可区分用户消息和 AI 消息。
例如 `{"id":"open-message","title":"打开任务页面","position":"message.menu","view":"board"}`。
菜单显示插件来源，点击沿同一已安装插件的页面/工具入口执行；只有菜单打开时才订阅该菜单项状态，关闭立即释放。

`message.selection` 只支持按钮，引用 `view` 或 `tool`，支持 `match.roles`；选区两端须在同一条 `assistant` 正文内，跨消息、正文外、取消、复制或滚动后隐藏，原有引用、跨消息引用与侧边追问不变。点击时才把文字快照（最多 128000 字符）交给动作：页面从 `hostContext.cindy.input.selection` 读取，工具参数收到 `selection`，静态 `arguments` 继续合并；未点击不共享，其他位置不接受选区输入，沿原审批、会话、权限和 `value` 校验；不支持 `presentation:"popover"`、`select` 或 `status`。

正文位置只引用页面；`match.roles/tools/plugins` 限定候选。原文默认可读，用户选择后才打开页面，
不可用时回原文。需要正文内容时声明任务页面及 `context`；内容来自已有展示投影，不另查消息数据库。
`commands` 声明 `{id,title,view|tool,arguments?,shortcut?}`，共用同一执行路径。
快捷键采用 `Mod/Meta/Ctrl/Alt/Shift+键`，服从 Cindy 原快捷键和编辑按键，冲突时不抢占。

新增导航和菜单只支持按钮形态。导航适合全局工作台；任务菜单带真实任务身份，工具参数中的
`cindy_ui.sessionId` 由 Host 填写，插件不能用静态 arguments 改写。菜单只在打开时订阅小状态。
`settings.section` 必须引用全局 view，页面使用原 AppBridge、CSP 和生命周期。
这几个位置不支持 `presentation:"popover"`。已安装版本声明的位置直接生效，不按位置记录分项批准。

`window.titlebar` 声明 `view` 或 `tool`，仅支持按钮；`icon` 使用原导航图标名，缺省为 puzzle。
按钮在主窗（含完整任务副窗）和分离侧栏窗口的原标题区内显示，提示带插件来源，沿原页面/工具入口执行。
系统窗口控件、菜单和快捷键保留原行为；没有任务时，引用任务 view 的按钮不可用。

任务行只开放宿主绘制的状态徽标。插件不能替换行内容、内置分组或任意布局面板。
插件可用全局插件交互视图和侧栏入口呈现自己的任务视图及分组，不向宿主列表逐行挂载组件。

`sidebar.section` 必须引用具名 view，默认收起；用户展开且侧栏可见时才加载页面，收起、隐藏或撤权后释放。
分区按钮默认显示「标题 · 插件名」。在该入口声明 `"showPluginName": false` 可只显示标题；
通过 `cindy.ui.updateContribution` 更新的标题也遵循此声明。悬停提示仍显示插件名及适用的安装来源提示。
任务 view 只绑定实际本机任务，全局 view 不借用当前任务。分区沿原页面的主题、CSP 和小状态显隐，
不接管内置任务列表与布局树，也不支持 `presentation:"popover"`。

## 单条回复、输入框与插件设置

### 手动读取和扩展单条回复

在已核实支持 `messageAccess` 的桌面版本上，可为本机任务的 AI 回复增加一个纯图标工具按钮。把已核实的最低客户端版本写入 `minCindyVersion`。作者声明版本 v3.15.0 和客户端版本号各自独立。旧客户端会忽略新字段，工具缺少 `cindy_ui.message` 时应直接结束，不能改为查找最新消息。

```json
{
  "tools": [{ "name": "explain", "description": "为这条回复添加术语注解" }],
  "mcpApps": {
    "ui": { "resources": [], "tools": { "explain": { "visibility": ["app"] } } },
    "host": {
      "contributions": [{
        "id": "notes", "position": "message.actions", "title": "术语注解",
        "icon": "languages", "iconOnly": true, "tool": "explain", "messageAccess": "append"
      }]
    }
  }
}
```

`iconOnly` 只改变按钮外观。`title` 提供悬停和无障碍名称，`icon` 支持导航图标、`languages` 和 `sparkles`。不声明 `messageAccess` 时，按钮沿用原有参数。声明后仅支持对 `app` 可见的工具按钮，跟随已结束的 AI 回复操作栏显示。可省略 `match.roles` 或填 `["assistant"]`。远程、共享访客、输出中和插件卡片不提供这项操作。

安装或更新时会列出所申请的最高权限。仅申请 `read` 可读取所点回复，`append` 还可在原文旁添加内容，`transform` 还可临时替换展示。旧安装凭据不能自动获得正文权限。联网、模型、文件、自动处理和访问其他会话均不随该权限开放。

用户点击后，工具参数 `cindy_ui` 包含 `sessionId` 和 `message:{clientId,role:"assistant",version,blocks}`。每个块有不透明的 `id`、`kind` 和可读的 `text`。类型包括 `paragraph`、`heading`、`quote`、`listItem`、`tableCell`、`code` 和 `math`。单元格另有从零开始的 `table/row/column`，表头为第 0 行。行内 `spans` 中的 `code/math/link/image` 用 UTF-16 的 `[start,end)` 标记。链接只取显示文字，明文网址仍属于正文。图片取替代文字。交互卡片内部、文件内容、链接隐藏目标及其他插件的附加内容均不传入。最多 8192 块、32768 个标记、1048576 个 UTF-16 码元。

用[按需状态更新](plugin-host-ui-sdk.md#原生小控件按需更新)向精确目标发布整份当前展示。例如在工具处理函数里给第一段追加一句注解。

```js
async function showNote({ cindy_ui }, text) {
  const message = cindy_ui?.message;
  const paragraph = message?.blocks.find(block => block.kind === 'paragraph');
  if (!paragraph) return;
  await cindy.ui.updateContribution('notes', () => ({
    title: '收起注解',
    message: { version: message.version, items: [{ block: paragraph.id, position: 'after', text }] }
  }), { sessionId: cindy_ui.sessionId, clientId: message.clientId });
}
```

- `version` 由 Cindy 绑定到本机账号、已授权入口、任务、原回复及内容。照传原值。重新生成或来源变化时丢弃旧结果。每批携带当前所有附加项，收起时发空的 `items`。可用 `busy:true` 表示正在准备，已有结果时允许继续点按钮。长操作应先结束按钮调用，后续按批更新。
- 桌面端根据 `append` 操作的现有状态显示反馈。纯图标按钮在 `items` 非空时高亮，分批返回期间保持 `busy:true` 可持续显示进度，结束时清除 `busy`。段后和单元格内的 `after` 纯文字会贴近原文。旧版可能在首批返回后就停止转动，插件无需判断客户端版本或另行声明样式。
- `block` 使用这次收到的块 ID。`position` 支持 `before`、`after` 或文字内的 UTF-16 偏移。偏移只插入有明显区分的行内文字，不能切开链接、代码、公式和图片。`text` 按纯文本显示。需要交互时，块级项可指定已声明的任务页面 `view`，页面接收 `{clientId,block,text}`，运行在原有页面沙箱中。每条状态最多 8192 项、4 个页面、524288 个 UTF-16 码元，普通文字请直接用 `text`。
- 获准的 `transform` 工具可在用户本次点击后对一组文字块指定 `replace`，用空文字折叠或用自定义任务页面重排展示。含原生交互卡片的回复保留原文，代码块和公式块只允许相邻注解。Cindy 标明插件来源，提供恢复原文操作。添加和替换均不修改聊天记录、整条复制、朗读、分支或后续 AI 上下文。手选复制按实际所选文字处理。
- 轮播卡片的 Markdown 源码不属于可读正文。正文内的交互页面由 Cindy 显示来源，可调用已授权的插件工具。此处不提供任务草稿、选区、输入框附件或窗口控制，也不允许页面通过 `ui/message` 发消息或通过 `ui/update-model-context` 写入后续上下文。
- 离屏时可以缓存结果。重新出现时，仅向曾经点开且仍需展示的原目标回放已缓存的附加项。视口订阅只含标识，不授予取文权限，也不应触发新的模型调用。

### 输入补全

```json
{"id":"reference","title":"业务引用","position":"composer.completion","tool":"lookup","trigger":"@"}
```

`trigger` 只接受 `/` 或 `@`，提供者必须是 app-visible 工具，不接收完整草稿。
Host 在现有输入触发状态出现后等待 200ms，传入 `{trigger,query}`，与静态 arguments 合并；
提供者使用该版本已声明的工具，最长 2 秒，不读取 Agent 的权限模式或另弹确认。
没有贡献时不安装监听或发送 IPC，普通打字不等待插件。
面板关闭、切换任务、查询或授权变化后取消/丢弃旧结果；内置命令和资源仍按原方式使用。

工具返回标准 MCP `structuredContent`，或内容为 JSON 的 text block：

```json
{"items":[{"id":"issue-1","label":"任务记录","insertText":"业务记录 #1","description":"插入引用文本"}]}
```

每个提供者最多展示前 8 项，id 在该次结果中唯一且不超过 64 字符；label 不超过 200 字符，
insertText 不超过 32768 字符，description 可选且不超过 2000 字符。
用户选择后只在原查询选区插入纯文本，不解释 HTML、不调用命令、不发送消息。

### 新添加附件的处理

```json
{"id":"prepare","title":"整理文本附件","position":"composer.attachment","tool":"prepare_attachment","accept":{"extensions":[".txt",".md"],"mimeTypes":["text/plain"]}}
```

`accept` 至少声明一项：小写的带点扩展名，或 MIME 类型（可用 `image/*`、`*/*`）；任一匹配即调用。
仅用户本次选取、拖入或粘贴的附件进入此入口，不扫描已有草稿和消息。没有贡献时不订阅或请求。
多个匹配提供者按声明目录顺序尝试，首个 `handled:true` 结束，`handled:false` 交给下一个。

工具必须 app-visible。插件整体安装/更新批准有效且已启用时，Host 将用户本次主动添加、匹配声明的附件
直接交给同一插件实例，不再询问文件权限、不写永久 grant，也不套用 Agent 的权限档位。
本次输入来自浏览器 File 或粘贴 Blob 已有的字节，Host 校验真实大小；原生附件入口不接受绝对路径或缓存 URL 请求主机读盘。
Host 填入 `attachment:{name,size,mimeType}` 元数据；媒体复用原媒体寄存并放入 `attachments` 哈希参数；
非媒体工具须声明保留参数 `cindy_handoff_files:{type:"array"}`，
得到 `handoff:` 引用。插件不能从参数取得本机路径。字节处理仍使用原文件能力（见 `plugin-files-and-library.md` §4.10.3），
需要联网时也沿原 network 声明；此入口不增添文件或网络权限。

返回标准 MCP `structuredContent`，或含同一 JSON 的 text block：

```json
{"handled":true,"text":"写入草稿的提取文字","files":[{"type":"resource_link","uri":"handoff:<本实例引用>","name":"prepared.txt"}]}
```

`text` 与 `files` 至少一项非空。文字为纯文本、最多 128000 字符；文件沿原每次 4 个、每个 64 MiB 上限，
只接受本实例可读的 `handoff:`、`library:` 或 `cindy-media:` 链接。Host 读取真实大小、类型与字节，再放入原附件仓；
不信任插件自报路径、URL 或大小。不要把临时页面 URL 当文件引用返回。
处理期间保留原附件，成功后才将结果写回同一份草稿并替换原附件，不自动发送。
用户移除原附件、清空草稿或来源撤权后不接纳晚到结果；错误保留原附件，不自动重试。
仅支持本机输入框，远程任务、手机和共享访客不在此入口传本机文件。

### 统一插件设置

```json
{"settings":[
  {"id":"enabled","title":"启用摘要","type":"boolean","default":true},
  {"id":"limit","title":"显示条数","type":"number","default":8,"min":1,"max":20},
  {"id":"style","title":"风格","type":"string","default":"brief","options":[{"label":"简洁","value":"brief"},{"label":"详细","value":"full"}]}
]}
```

把这个片段放在 `mcpApps.host`。支持 boolean/string/number、number 的 min/max、string 的 maxLength
（默认及上限为 32768），以及同类型的有限 options。字段和约束在安装/更新确认中展示，不记录独立批准状态。
只登记普通偏好，凭证继续走 secrets / OAuth。简单字段不要求声明 MCP 页面或 UI 权限。
复杂配置用 `settings.section` 全局 view；同一 view 可被多个带不同 arguments 的配置入口复用。

Cindy 设置页展示原生字段，搜索可按插件名、字段及选项定位。Agent 使用原 app-settings 的
`plugins.<物理实例>` section 进行 list/get/update/reset。同名 root/local/企业实例分开，不能用裸插件 id 合并。
插件交互视图可调用 `cindy.ui.settings({operation:"get"|"update"|"reset",patch?})`，Host 固定到该页面的实例。
读取返回 `state:{value,defaults,customizedKeys}`；只保存用户覆盖，恢复默认删除已登记键。
值仍为原插件 `/kv` 的同名键，不做第二份配置；未登记私有键不进入统一设置，也不会被恢复默认删除。
`/kv` 整体写入仍保留原语义，已登记字段须满足相同约束；插件读取缺失键时也应应用声明 default。

[SDK、外观资源与完整示例](plugin-host-ui-sdk.md)

### 桌面聊天输入框上的互动宠物

在 v3 清单中用 `mcpApps.host.composerPet` 指向一个全局具名视图。资源运行在原有插件交互视图沙箱，按页面协议初始化。宿主会让宠物页面跟随当前浅色或深色模式，页面仍需保持 html、body 和画布背景透明。角色、美术和动作由页面实现。下面的片段展示清单结构。正式包还应把 `minCindyVersion` 设为已确认支持该能力的发行版本。作者契约 v3.11.0 与客户端版本号各自独立。

```json
{
  "mcpApps": {
    "ui": {"resources": [{"uri": "ui://pet", "file": "pet.html"}], "tools": {}},
    "host": {
      "views": [{"id": "buddy", "title": "Buddy", "resourceUri": "ui://pet", "scope": "global"}],
      "composerPet": {
        "view": "buddy", "width": 48, "height": 60, "overhang": 12,
        "hitArea": [{"x": 8, "y": 4}, {"x": 40, "y": 4}, {"x": 44, "y": 48}, {"x": 4, "y": 48}],
        "menu": [{"id": "rest", "title": "休息"}]
      }
    }
  }
}
```

宽高各为 24–96 的整数，单位为 CSS 像素。安装确认中单列宠物事件。启用且经批准后，视图自动挂载在本机已有对话或群聊主输入框上沿，不增加外观选项。空白页、群聊线程、远程任务和共享访客不挂载。一个输入区只挂载一个角色，多份声明按实例标识升序选择首个有效来源。停用、撤权、切换任务或区域隐藏会释放页面。该位置的视图不占用普通页面启动入口。

三个可选字段控制绘制和交互范围。

- `overhang` 为画布底部伸入输入框的像素数，默认 0，最大 24 且不超过总高度的一半。下垂的尾巴等装饰可画在这里，该部分始终允许点击穿透。
- `hitArea` 用 3–24 个整数坐标按顺序围成可点击的多边形。原点在画布左上角，x 在 0 到 width 之间，y 在 0 到 height − overhang 之间。请按角色轮廓设置，让透明留白处的聊天操作可用。省略时使用上沿以上的画布矩形。
- `menu` 可声明 1–8 个右键菜单项。id 在菜单内唯一，沿用视图 id 的命名规则。title 为不超过 48 个字符的单行文字。宿主在画布外展示菜单和插件名，页面根据选中项决定动作。

本机任务显示授权、提问或计划确认卡时，宠物继续运行并停留在卡片上沿。输入框恢复后会重新计算位置。加载失败时显示提示并提供重试。企业默认安装随安装批准开启宠物权限，普通远程安装需要两端都支持宠物授权，旧批准记录不自动获得新权限。

在调用 App.connect 前监听 window 的 message 事件，检查来源为 window.parent，data.type 为 `cindy:composer-pet` 且 data.version 为 1。收到首个 layout 后再开始互动。在其他位置打开同一资源时不要假设存在此通道。data.event.kind 决定可用字段。

| kind | 字段及行为 |
| --- | --- |
| layout | width、height 为完整画布尺寸，overhang 为下垂高度。left 为距输入框左边的偏移，lift 为距上沿的向上偏移，静止时 left 在 0 到 maxLeft 之间，lift 为 0。拖动和回弹时 left 在 minDragLeft 到 maxDragLeft 之间，lift 在 minLift 到 maxLift 之间，可为负数。输入框宽度为 maxLeft + width，高度为 composerHeight。含 reducedMotion、activity 和 status。 |
| pointer、enter、down、up、tap、doubletap、contextmenu | x、y 相对角色左上角，向右、向下为正，另含 left、lift。移动每帧最多一次。第一次点按发送 tap，同类指针在 320 毫秒内、8 像素范围内第二次点按发送 doubletap。互斥动作可在页面延迟确认单击。 |
| menu | 用户点选右键菜单项后发送其 id。关闭菜单不发送。 |
| exit、leave、cancel | 分别表示离开角色、离开聊天区或窗口失焦、取消拖动。清理临时动作。 |
| dragstart、drag、drop、land | 前三项含与 pointer 相同的字段。移动超过 5 像素由宿主捕获并移动角色。drop 后可由页面计算下落轨迹，land 返回最终 left。 |
| typing、typingend | 键入或输入法上屏时给出 caret，表示光标距输入框左边的距离，取不到时为 null。连续 650 毫秒没有新输入、窗口失焦或输入框被确认卡替换时，结束当前打字并发送一次 typingend。 |
| activity | state 为 idle、running、waiting 或 failed。运行结束回到 idle。群聊提供运行、空闲和输入区错误状态。 |
| status | status 为状态标签的中心点和类别，形如 `{ x, y, state }`。以输入框或确认卡左上角为原点，向右、向下为正。state 为 waiting（等待远程响应）、working（工作中）或 other，标签不可见时 status 为 null。不传递标签文案。 |

页面通过 `window.parent.postMessage(message, origin)` 控制位置和显隐。用收到首个 layout 时的 `event.origin` 作为 origin。

- `{type:'cindy:pet-position', left, lift, settled:true}` 中两项坐标必须为有限数字，settled 可省略。拖动时由宿主接管位置，允许在当前聊天面板内移动。drop 后最多 1.8 秒可在面板内逐帧调整轨迹，途经 lift 为 0 的位置仍能继续回弹。仅在最后一帧发送 settled 为 true，宿主随即把落点限制在输入框上沿。超时或开启减弱动态效果也会自动落地。可在 land 后用已有插件存储保存相对落点，避免逐帧写入。
- `{type:'cindy:pet-visibility', visible:false}` 取消拖动，隐藏画布，释放点击区域并暂停互动事件。用 visible 为 true 恢复，页面会收到最新 layout。隐藏期间无法点角色唤回，请自行设计恢复方式。此开关只作用于当前页面实例。

页面负责遵守 reducedMotion 和窗口可见状态，停用时不要依赖最后一条通知。

本接口不提供会话标识、鼠标屏幕坐标、按键、草稿或消息正文。页面无需声明 draft、context 或 composer-state。高频事件在本机窗口内投递，沿用现有页面隔离和工具授权。

## 任务徽标

在 `mcpApps.host.contributions` 中声明
`{"id":"cache","position":"session.badge","kind":"status","title":"预计缓存剩余时间"}`。
只支持 `status`，不能绑定工具或页面。徽标入口获准且插件启用后，宿主按需提供侧栏可见区域附近的本机任务 ID。
旧版安装记录不会自动授权。更新或重新安装时，用户可以确认新增的徽标入口。
这个位置不提供消息正文。用户可在「任务信息」里关闭「插件徽标」。

在 `main.js` 中保存插件估算的绝对到期时间。估算变化时调用 `updateEstimate`，清除时传入 `null`。
重新收到需求时复用原来的时间，避免每次滚动都重置倒计时。

```js
const deadlines = new Map();
function updateEstimate(sessionId, expiresAt) {
  if (expiresAt == null) deadlines.delete(sessionId);
  else deadlines.set(sessionId, expiresAt);
  return cindy.ui.updateContribution('cache', () => expiresAt == null
    ? { visible: false }
    : { visible: true, title: '预计缓存剩余时间', expiresAt }, { sessionId });
}
function publishVisible() {
  for (const [sessionId, expiresAt] of deadlines) {
    if (cindy.ui.hasConsumers('cache', { sessionId })) void updateEstimate(sessionId, expiresAt);
  }
}
cindy.onHostMessage(message => {
  if (message.type === 'ui-consumers') publishVisible();
});
await cindy.ping();
publishVisible();
```

每次更新必须指定 `{ sessionId }`，不支持广播或消息目标。悬停展示插件名和 `title`。
`expiresAt` 是 Unix 毫秒时间戳。宿主显示剩余整分钟数（向上取整），剩余 5 分钟内提示，1 分钟内警示，到期移除。
也可传 `value`（单行，最多 12 个 UTF-16 代码单元，如 `"40%"`）代替分钟数，
用 `tone`（`neutral`、`success`、`warning` 或 `danger`）指定状态色。只传短文本时需主动清除。
同一行按入口顺序展示首个可见且未过期的徽标。隐藏时间或空间不足时，宿主优先保留原有信息。
