## 4.26 用对话组件做业务界面（默认推荐）

填写、提交、查询、看板、审批进度这类业务界面，默认不写网页。插件只提供工具和 JSON 数据；
当前对话里的 AI 用 Cindy 自带组件（`cindy-ui`）把界面画在回答里，颜色、深浅色、手机窄屏和
多语言都由 Cindy 负责。插件不需要声明 `mcpApps`，不需要页面、页面 SDK 或页面权限。

只有组件表达不了的界面才用 [§4.23 交互页面](plugin-interactive-pages.md)：画布、复杂编辑器、
拖拽排序、地图、实时流、需要自己脚本的可视化等。

### 1. 插件做什么

- 按业务动作拆工具：查询（如 `get_budget`、`list_requests`、`get_request`）和写入（如
  `submit_request`）。工具说明写清“做什么、返回什么字段”，AI 据此画界面。
- 返回普通 JSON：字段名稳定、含义清楚；列表是对象数组；金额、数量用数字，不拼成字符串；
  状态用可读的词（如 `done`、`current`、`pending`、`rejected`），AI 可以直接画成进度条。
- 写工具自己校验参数和业务规则（预算、权限、重复提交），失败时 `message` 写清哪个字段、
  怎么改，这句话会原样显示在按钮下面。
- 写工具接收 `idempotencyKey`，同一编号只执行一次。组件按钮在同一设备上不会重复提交同样的
  内容，但插件仍要防重。
- 读工具可以声明 `"approval": "auto"`（[§3.2](plugin-tools.md)）：用户安装时确认一次，之后点
  “查询”不再逐次确认。写工具保持默认，或用 `"each-call"` 要求每次确认。

完整示例：[`examples/native-components/procurement/`](examples/native-components/procurement/)
（采购与预算：查预算、查申请、查进度、提交申请，全部为合成数据，没有网页）。

### 2. AI 怎么画、按钮怎么调用插件

AI 先自己调用插件取当前数据，把数据画成统计、表格、图表或进度条；需要用户操作的地方放
按钮。按钮声明 `call`，点击时由 Cindy 调用插件工具：

```text
{"op":"create","id":"submit","kind":"button","props":{
  "label":"提交采购申请",
  "call":{"plugin":"procurement-budget-example","tool":"submit_request",
          "args":{"department":{"ref":"dept"},"items":{"ref":"items"},"idempotencyKey":"…"}},
  "result":"receipt","once":true}}
```

- `plugin` / `tool` 与 AI 用 `ghost_call` 调用时相同；两个已装插件同名时再给 `namespace`。
- 只能调用 AI 自己在这个任务里能调用的工具：已启用、当前工作目录可用、已批准的插件里，
  对模型可见的工具。`mcpApps.ui.tools` 里只对页面可见（`visibility: ["app"]`）的工具不能由
  组件按钮调用。
- `result` 把返回的 JSON 存进界面，其他节点用 `{"ref":"receipt.id"}`、
  `{"ref":"receipt.steps"}` 读取；结果回来之前，引用它的节点先不显示。
- `once: true` 用于提交：同样的内容提交成功后按钮变成“已提交”；内容改了可以再提交。
  查询按钮不设 `once`，可以反复点。
- 可编辑表格（加行、删行、计算列）、`sum` 合计、`steps` 进度条、`badge` 状态标签和按条件
  重新查询的写法，以 Cindy 返回的完整组件说明为准（AI 用
  `get_capabilities({key:"rich-answers"})` 读取），本章不重复。

### 3. 权限与数据边界

- 每次点击都走这个任务的权限：计划模式拒绝；完全访问直接执行；插件声明的
  `tools[].approval` 生效；自动审批交给审核；否则弹出确认卡片，显示插件名、工具和参数。
- 只有用户明确点击才会调用；输入、选择不会触发调用，也不会自动刷新或轮询。
- 结果只回到点击的那个界面，保存在这台设备的本地界面状态里，不进入 AI 上下文，也不跨设备
  同步。需要 AI 继续处理时，由用户发消息。
- 手机和远程控制的电脑点击时，由运行任务的那台电脑执行同一套检查；SSH 远程工作区的任务和
  共享任务的旁观者暂不支持。

### 4. 需要固定样式时

AI 每次按数据自行排版。插件希望页面每次一样（字段顺序、页签、按钮文案），就在自己的
[Manual](plugin-manual.md) 里给 AI 一个 `cindy-ui` 模板，并在工具说明里指向它。不要把模板
写进 `whenToUse`，也不要要求宿主加系统提示。

### 5. 验收

- 用不带格式要求的自然请求（如“看下本月各部门预算”“帮我提个采购申请”）在 Claude Code、
  Codex、Pi 各试一次，确认 AI 会取数据并画出组件，按钮能提交并显示返回结果。
- 写工具失败时按钮下显示插件的 `message`，填写内容保留；改正后可以重试。
- 浅色、深色、桌面和手机各看一遍；颜色和布局由 Cindy 负责，插件不需要也不能指定。
