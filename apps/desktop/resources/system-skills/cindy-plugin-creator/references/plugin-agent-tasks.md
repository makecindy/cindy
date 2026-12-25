## 4.11 发起 Agent 新回合(agent 能力)

新建与管理普通任务见独立章节 §4.11.3，可调用 `ghost_forge_guide({section:"4.11.3"})` 读取。

`main.js` 可把文字作为**普通用户消息**交给 Cindy Agent，支持用户点卡片后让 Agent 继续。
消息不进入系统提示词，也不修改该会话里其它插件或 Agent 的长期规则。

最安全、也是默认的用法，是消费 `card-action` 事件里的真实用户点击票：

```js
cindy.onHostMessage(async function (msg) {
  if (msg.type !== 'event' || msg.name !== 'card-action') return;

  const result = await cindy.agent.run({
    mode: 'continue', // continue = 继续原会话；fork = 从最新回复分叉；new = 新建会话
    promptTemplate: '用户要求：{{user_message}}\n插件事件：{{event_json}}\n请继续处理。',
    userMessage: msg.prompt || '继续',
    event: { actionId: msg.actionId, callId: msg.callId },
    userActionToken: msg.userActionToken,
    // title: '插件创建的新任务' // 仅 mode:'new' 时使用
  });

  if (!result.ok) {
    // result.errorCode / result.message 可用于把失败原因画回卡片
    return;
  }
  // result.sessionId = 实际工作的会话；disposition 说明新建/恢复/排队/分叉
});
```

模板规则由主机强制：

- `promptTemplate` 必须且只能出现一次 `{{user_message}}`；主机把
  `userMessage` 填进去。`{{event_json}}` 可出现零次或多次，主机统一替换成
  `event` 的 JSON。不要自己用字符串拼接绕开模板；
- `mode:'continue'` 使用被点卡片所属的原会话；`fork` 从原会话最新一条有效
  Agent 回复处分叉后再发送；`new` 继承原会话的 Agent、模型和工作目录配置；
- 票据绑定当前插件与卡片所属会话，两分钟有效、只能成功提交一次。runner 失败也
  不退票，避免一次点击被放大成多次收费回合；拿不到 `userActionToken` 时不要调用；
- 会话正在工作时不会硬插队，主机会把请求放进该会话的输入队列。最终文字、插件 id、
  插件版本、模板和事件 JSON 会随用户消息一起留存，方便用户知道这轮从哪里来。

只有清单额外声明 `"agent": { "background": true }` 时，才可不用当次票据：

```js
await cindy.agent.run({
  mode: 'continue',
  trigger: 'background',
  sessionId: rememberedSessionId,
  promptTemplate: '后台任务有新结果：{{user_message}}\n{{event_json}}',
  userMessage: '请检查并继续',
  event: { jobId: 'job-123', state: 'done' }
});
```

后台调用只能使用用户过去点击过你卡片、已与你建立关联的会话；每个插件同时只处理
一条 Agent 请求，后台请求之间至少间隔 10 秒。这个能力可能自动产生模型费用，只在
产品确实需要时申请，不要把 `sessionId` 当作任意跨会话控制口。

## 4.11.1 旧版任务接口:让 Agent 替你干活并取回结果(errand)

`agent.run` 用于用户已关联任务的交互；旧版 `errand` 接口提供结果查询适配：
任务在宿主按 sessionKey 关联的普通任务里运行,Agent 的最终回复文字交回**你**手里继续用。
需声明 `"agent": { "errand": true }`(插件详情高风险单列)。

```js
// 提交(默认异步:先拿单号,再轮询取件——Agent 干活是分钟级的):
const r = await cindy.agent.errand({
  task: '阅读工作目录下的 README 并总结要点(200 字以内)',
  // context: { anything: '结构化上下文,主机 JSON 化后附在任务消息尾部' },
  // title: '我的插件任务',   // 仅首次创建对应 errand 会话时用作标题
  // workingDir: repoDir,        // 可选:请求建在某目录(只认用户亲选过的,见下)
  // sessionKey: 'pr-123',       // 可选:分会话钥匙(1–64 位字母/数字/._-)。
  //                             // 不传 = 插件共用一间;同钥匙同间、异钥匙各间,
  //                             // 适合按业务对象各聊各的(如每条 PR 一间,标题
  //                             // 在该间首次创建时用 title 定,正好带上对象编号)
  // mode: 'wait',               // 同步等到完成(30 分钟顶);默认不传 = 异步
  // userActionToken: msg.userActionToken, // 卡片点击票；校验后切到 errand 任务，一次性
  callId: msg.callId,
});
// 受理:{ ok:true, jobId, status:'running', sessionId }
// 轮询取件(建议间隔 ≥5s;做成"提交 + 查询"两个工具让 AI 自己掌握节奏):
const q = await cindy.agent.queryErrand({ jobId: r.jobId });
// 进行中:{ ok:true, jobId, status:'running', sessionId, elapsedSeconds }
// 完成:  { ok:true, jobId, status:'done', sessionId, text, agentKind, model }
// 失败:  { ok:false, errorCode, message }
```

主机强制的边界(都不是建议):

- **任务只进普通 user 消息**,绝不进 system prompt;
- errand 会话在**侧边栏可见**,用户可随时旁观、叫停——errand 不支持隐藏;普通任务的
  后台隐藏只能经 §4.11.3 的 `hiddenTasks` 声明,且用户始终能在插件详情页查看与接手;
- 这是旧版任务接口，不是插件全部 AI 能力。普通任务管理用 §4.11.3，继续用户任务用 §4.11，
  快问快答用 §4.0.2；不要把这些能力统一称为代办。
- 新建任务共用插件详情「任务设置」中的模型组合（Agent、供应商、模型、推理强度、Fast）。
  没有覆盖时，沿用宿主核实的同插件本机在途 `callId` 所属任务；面板直接创建使用当前新任务选择。
  无显式覆盖的已有专属任务保留自身模型，用户在任务中改选后可继续复用。
  显式配置发生冲突时，新任务创建成功才替换映射，旧任务与历史保留。
- 保存、创建与派发前校验真实的模型／Agent／供应商组合；失效时引导用户到任务设置改选，
  或修复供应商连接。不静默换模型、不从报错猜凭证失效，也不把目录可用当作远端推理一定成功。
- 权限独立来自用户插件设置；旧接口缺省保留历史 plan 值及原 Agent 行为，不将它宣称为
  跨 Agent 的只读保证。新插件应使用普通任务接口，其缺省为普通任务的 ask 权限。
  用户可显式选择默认权限（ask）、自动审批（auto）或完全访问（bypassPermissions）；
  不继承调用任务的权限。工作目录由宿主分配。
- 目录有一个受控例外:run 请求可带 `workingDir`(绝对路径)**转述**一个目录,
  让 errand 会话建在项目里(Agent 能看到代码)。这不是授权——主机只认用户
  此前用 pick 能力(§4.14)在系统选目录窗口里**亲手选过**的目录(主机自己记的
  台账),别的路径一律 `INVALID_REQUEST`,此时应引导用户去你的设置页重新
  选一次目录;用户在「任务设置」卡里配置了目录时,以用户配置优先、本字段忽略;
- 每插件同时 1 单在途、相邻提交至少隔 10 秒;结果超过 64K 字符会截断(尾部带
  标记);完成结果保留 30 分钟,应用重启后查无此单(按可重新提交处理);
  `sessionKey` 只是分间,**不放大并发**——不同钥匙的两单同样要排队;
- 可选 `userActionToken`:把 `card-action` 里主机签发的点击票原样带上。
  主机校验通过才把这次派活当成用户发起并切到 errand 任务;票一次性消费,
  不能再拿去 `agent.run` 或再派一次。面板上的真实点击由主机自己记账,
  必须紧挨着这次派活,不能靠几分钟前点过输入框来顶替;
- `errorCode:'BUSY'` = 你已有一单在途,或用户恰好正在 errand 会话里说话;
  `'NO_CANDIDATE'` 不存在于此——但会话创建/派发失败有 `'SESSION_UNAVAILABLE'`,
  超时有 `'TIMEOUT'`(任务可能仍在会话里继续,提示用户打开会话查看)。
- 这个能力必然产生模型费用且耗时分钟级:能用快问快答(§4.0.2)解决的,不要派活。

## 4.11.2 请用户新建一条自动化(agent.schedule 加档)

**这是"让插件里的内容自己保持新鲜"的正路。** 你的插件自己跑不了业务逻辑——沙箱只在
被唤起时活着,也没有定时器。要做出「每小时帮我看一眼,有事就点亮插件入口」这种效果,
正确的分工是:

    插件不是执行者,而是**定时任务的目标**。执行者是 Cindy 的 AI。

完整回路(以「Codex 重置提醒」为例):

1. 用户在你的面板上点一个选项,比如「重置时间快到了提醒我」;
2. 你调 `cindy.agent.requestSchedule(...)`,请主机**打开预填好的新建自动化面板**;
3. 用户在面板上选个模型(或就用默认)→ **亲手点保存**。任务这才存在;
4. 到点了,Cindy 起一轮 AI 去干活:查本机重置时间、看 X 上的相关发帖、**判断**要不要
   提醒——这些判断是 AI 做的,不是你做的;
5. 那一轮 AI **调用你申报的 tool**(§3)把结果交给你,你在 tool 里更新自己的数据;
6. 你顺手发一个未读角标(§4.9.1),用户的插件入口和图标上就亮起点;
7. 用户回来点开面板,看到刷新后的内容。

所以你需要的是三样东西的组合:`agent.schedule` 加档(第 2 步)+ 一个 `tool`(第 5 步)
+ `badge` 能力(第 6 步)。三者缺一,回路就断在那里。

需声明至少一个 `tools` 条目、`"agent": { "schedule": true }`、`"badge": true`
以及 badge 所需的 `panel`(插件详情里单列一档,文案会告诉用户
"任务由你亲手保存、跑起来会产生模型费用")。

```js
// 用户在面板上点了「提醒我」之后:
const r = await cindy.agent.requestSchedule({
  name: 'Codex 重置提醒',            // 预填的自动化名称(≤60 字)
  prompt: [                          // 到点了让 AI 干什么——用自然语言写清楚,
    '检查本机 Codex 的限额重置时间。',  // 包含"什么情况下才值得提醒我"
    '再看一眼 X 上 @tobi 最近有没有相关发帖。',
    '如果重置时间在 2 小时内,调用 codex-reset-planner 插件的 update_status 工具',
    '把最新状态写回去;否则什么都不用做。',
  ].join('\n'),                      // (≤2000 字)
  intervalMs: 60 * 60 * 1000,        // 可选:建议每小时一次。**最小 30 分钟**,
                                     // 低于此值主机会自动上调
});
// { ok: true } = 请求已被接受并投递(**不保证面板真开了,更不代表用户存了**)
// { ok:false, errorCode:'PERMISSION_DENIED' | 'INVALID_REQUEST'
//            | 'RATE_LIMITED' | 'HOST_NOT_READY' | 'INTERNAL', message }
```

主机强制的边界(都不是建议):

- **你只能打开面板,不能创建任务。** 没有任何"直接建一条自动化"的接口——主机这一侧
  压根没接调度存储,不是"忍着不用"。用户不点保存,什么都不会发生;
- **本版没有回执。** `ok:true` 只表示请求被接受并投递给了主壳窗口:用户当时可能正开着
  另一个自动化表单在编辑,那种情况下本次草稿会被**丢弃**(保护他没保存的输入),他看到
  一句提示、面板不换内容。即使面板正常打开,任务也要他亲手点保存才落库。所以你的 UI
  **不要**显示"已开启"这类完成态,写"已为你打开创建面板,请确认"才准确;
  普通草稿的保存状态不提供查询。若插件需要同账号只在一台电脑执行，见下方的主机绑定用法。
- `prompt` 里要**自己说清楚该调你哪个工具**(见上面示例第 3 行)。AI 不会自动猜到
  "跑完要更新哪个插件";
- 预填内容会**净化 + 截断**(去控制字符,名称 60 字 / prompt 2000 字);净化后为空一律
  `INVALID_REQUEST`;
- `intervalMs` 低于 **30 分钟**会被自动上调。这不是权限闸门(用户自己在面板上改成
  1 分钟是他的自由),是不让你预填出一个每分钟烧一次模型额度的任务;
- 同一插件两次请求至少隔 **15 秒**(`RATE_LIMITED`)。这个面板是打断式的——它会把
  用户从当前页带到自动化页,别拿它刷屏;
- 面板上会显示**是你在请求**(插件名由主机填,你伪装不了),用户永远知道在替谁保存;
- **面板会开在主窗口**,不是你的面板窗。用户把你的面板拉成独立窗口后点这个入口时,
  创建表单出现在主窗口里(独立面板窗挂的是轻壳,承载不了自动化页)——文案上别写
  "将在此处打开",写"去自动化页确认"之类更准;
- 一个都没有主窗口时(极端情况)→ `HOST_NOT_READY`。

什么时候**不该**用它:一次性的事，用快问快答(§4.0.2)或普通任务接口
(§4.11.3)。这个加档是给"长期定期刷新"用的,每条任务都会反复产生模型费用。

### 只在用户指定的电脑执行

对同时声明 `deviceSync: true` 和 `agent.schedule: true` 的插件，先读取账号主机，再响应用户的创建操作。

```js
const role = await cindy.deviceSync({ op: 'automationHost' });
if (role.ok && role.isPrimary && role.localSchedule === 'none') {
  await cindy.agent.requestSchedule({
    name: '整理资料', prompt: '调用本插件的整理工具。', primaryDeviceOnly: true
  });
}
```

`primaryDeviceOnly` 默认关闭。开启后，首次保存必须在选中的执行电脑桌面窗口完成，从手机或另一台电脑发起也会打开执行电脑的桌面编辑器。用户在该电脑选择模型并保存。宿主按已安装插件的身份绑定草稿；修改标题或暂停任务会保留绑定。选主本身不会新建或启用自动化。已有任务的实际启停状态可从 `localSchedule` 获取。主机暂停、离线或无法确认账号归属时，其它电脑继续等待。选主及错误状态见 [同账号电脑间的插件资料同步](./plugin-files-and-library.md#4102-同账号电脑间的插件资料同步)。

## 4.11.2a 新建插件页面任务

声明 `agent.tasks`，并在 `mcpApps.host.views` 中为同一插件声明 `scope: "task"` 的具名页面。页面资源从 `mcpApps.ui.resources` 取得。插件批准后，先用 `cindy.tasks.capabilities()` 检查 `operations` 是否含 `createPage` 和 `updatePage`。

- `createPage({ requestKey, title, viewId })` 登记一个原生任务条目。请求键最多 128 字符，标题最多 100 字符，`viewId` 引用获准的任务视图。用同一组字段和请求键重试会返回同一任务。用同一个模板登记不同对象时，每个对象使用自己的请求键。
- `updatePage({ taskId, title?, hoverText?, preview?, phase?, unread?: true })` 至少提供一个更新字段。只能更新同一插件所属的页面任务。省略的字段保留现值，`hoverText: null` 和 `preview: null` 清除对应文字。两种操作均返回 `{ taskId, title, status, viewId }`，状态为 `active` 或 `archived`。更新保留归档与置顶结果，已移除任务按任务找不到处理。
- `hoverText` 是桌面任务行的纯文本悬停提示，最多 500 字符。宿主沿用任务行浮层的样式与换行规则。
- `preview` 写入任务的原有预览字段，最多 500 字符，按原有预览规则折叠和截断。插件可以在运行时汇报进展，结束后写入结果。等待处理时优先展示宿主的等待提示。此字段随任务同步，并且没有消息或模型调用副作用。上报非空预览或活动阶段会更新任务的最近活动时间；仅修改标题、悬停文字或清除阶段会保留原时间。
- `phase` 采用 Session 的活动阶段 `running`、`needs-interaction`、`completed`、`error` 和 `idle`。宿主展示插件最近报告的阶段。插件负责何时汇报，使用 `idle` 恢复平常状态。阶段变化遵循现有状态指示优先级。`unread: true` 继续发出未读信号，完成和错误的未读按现有已读与告警规则处理。
- 用返回的 `taskId` 关联插件自己的业务对象。页面收到同一个 Session ID。业务数据、保存结果、重试和同时编辑由插件处理。
- 页面任务无需模型、Agent 或工作目录。需要启动 AI 工作时，依照下节创建普通任务并调用已有能力。点击页面任务的列表行、标题搜索结果或独立窗口入口会打开相同对象。
- 停用或卸载插件时，宿主保留任务入口并说明原因。同一来源恢复后，仍可打开原任务和业务对象。只读访客与获准交互的访客沿现有共享任务权限访问。

```js
await cindy.tasks.updatePage({
  taskId, phase: 'running', preview: '正在检查第 2 页', hoverText: '打开页面查看检查进展',
});
await cindy.tasks.updatePage({ taskId, phase: 'completed', preview: '已检查 3 页', unread: true });
```

### 作为任务主页面

使用 [插件页面任务](plugin-agent-tasks.md#4112a-新建插件页面任务) 中的 `cindy.tasks.createPage` 把已获准的 `scope: "task"` 视图绑定到任务。宿主会在已打开任务的页面上下文中提供 `cindy.source.{instanceId,viewId,sessionId}` 和 `cindy.context.{sessionId,task}`，`task` 包含 `title` 与 `status`。标题与归档变化按现有 SDK host-context 事件更新。业务参数请由插件按 Session ID 读取。

纯静态 HTML 可以在该具名视图声明中设置 `readyWhen: "document-load"`。此时实际文档加载完成即就绪，页面无需接入 SDK。省略此字段时，任务主页面以 `@modelcontextprotocol/ext-apps` SDK 初始化成功为就绪，包括加载后稍晚才启动 SDK 的页面。宿主仅在就绪页面处于前台时自动标读。该字段只接受 `scope: "task"` 的视图声明，且只影响任务主页面。

页面在当前设备展示，资源与页面可见工具由原提供端分发。同账号远程访问和获准的共享交互继续走交互视图的 `tools/list`、`tools/call` 与现有回执。归档任务仍可打开原页面并读取归档状态。旧版宿主缺少页面任务操作时，插件可以通过能力检测保留原工作流。

## 4.11.3 新建任务与继续任务（普通 Session）

先按业务选择：
- 当前 Agent 已在处理你的工具：返回数据让它继续，不新建任务。
- 用户在稿件面板提交修改：`cindy.agent.run({mode: 'continue', ...})` 继续已关联原任务。OpenDesign 当前采用这一方式。
- 独立完成一项工作：`cindy.tasks.create` 新建普通任务，再用 `send` 开始执行。保存 taskId 后可继续同一任务。
- 需要更新插件页面：查询 `getRun/listRuns` 与 `readMessages`；没有默认回叫，不自动唤醒伙伴或 Agent。

任务权限、模型设置及后续管理见 §4.11.4，可调用 `ghost_forge_guide({section:"4.11.4"})` 读取。

用户界面统一叫「新建任务」「打开任务」「继续任务」。任务能使用什么模型、工具和权限，由普通任务配置与用户授权决定。
插件身份／业务关联在调用方保存，不把普通任务做成另一种产品对象。伙伴的完成回叫只属于伙伴自己的流程。

声明 `"agent": { "tasks": true }` 后，逻辑页可使用 `cindy.tasks`。它是独立权限，
旧 `errand` 声明不自动取得该权限。任务默认可见：出现在任务列表，用户可查看和接手。
安装时已明确展示并确认的任务能力不重复询问；否则首次使用时通过现有宿主权限界面确认并记录独立批准。旧版保存的未知字段不会自动授权。
用户拒绝或确认界面不可用时返回 `PERMISSION_DENIED`，不影响插件其它功能；不得自动循环重试确认。
面板通过既有逻辑页通道调用，不获得新的 preload 或内部 IPC 权限。

插件需要向项目、已有任务或伙伴投递内容时，使用独立的 `cindy.targets`（仅本机 Desktop 逻辑页，需要同时声明并获批 `agent.tasks: true` 与独立的 `agent.targets: true`）。先检查 `typeof cindy.targets?.list === 'function'`；旧客户端没有此入口，不调用私有 IPC 或自动改投别处。Host 只提供查询、解析和投递；选择 UI、临时选择及固定目标配置由插件自己维护。独立权限 `agent:targets` 会在既有安装/更新确认中展示；旧 tasks 批准和历史未知字段不授予目标访问。缺新批准只阻止新接口，首次调用复用既有宿主确认，不影响旧插件能力。

- `list({targetKind:'project'|'task'|'bot'})`：返回 `{targets:[{kind,id,label,detail,alias?}]}`，只含本机可用目标的名称和目录/说明，不含消息历史。插件可自行搜索和展示列表，最近活动只用于排序。项目的 `label` 优先用用户在 Cindy 侧栏设置的名称；用户改过名时 `alias` 为该名称，`label` 与它一致；未改过名或别名读取失败时没有 `alias`，`label` 回退目录名。`detail` 始终为目录路径。认项目请用 `id`，不要依赖 `label`、`alias` 匹配。
- `resolve({target:{kind,id}})`：复核已保存或本次选择的目标，返回最新 `{kind,id,label,detail}`。只查询，不创建任务、不打开 UI、不保存绑定；固定目标失效返回 TARGET_UNAVAILABLE，不自动替换。插件可将 `{kind,id}` 存入自己的配置。project 的 id 是 Cindy 已有项目目录，task/bot 的 id 是任务/伙伴标识。
- `resolve({session:sessionId})`：按会话查询同样的目标元数据。普通可用任务返回 `kind:'task'`，伙伴主对话返回 `kind:'bot'` 且 `id` 为伙伴 ID；伙伴的其他会话、失效或不可用会话返回 `TARGET_UNAVAILABLE`。`session` 与 `target` 必须二选一，同时传入返回 `INVALID_PARAMS`；只查询，不创建或切换会话。
- `send({target:{kind,id},requestKey,text,context?,title?,autoTitle?,route?,permissionMode?,delivery?,attachments?})`：直接指定目标，Host 当次复核。project 在目录中新建普通任务，可传统一模型目录的 route 和已授权范围内的 permissionMode；task/bot 沿用接收方模型、权限、目录，不接受 route 或 permissionMode。`delivery` 为 `queue | steer`，缺省 queue；project 不接受 steer。steer 尝试同轮注入，不停止当前轮，空闲或插话暂不可用时入队。返回 `{taskId,accepted:true,delivery:"queue"|"steer"}` 表示实际接受路径，不表示执行完成。筛查拒绝返回 DELIVERY_REJECTED，不入队重试；ACK 未知返回 DELIVERY_UNCERTAIN，不得换键重发。不开放读取任意任务历史或改模。
- 桌面端向 project 发送时，可用 `useWorktree:true` 创建工作树，并用 `baseRef` 指定基线。显式远端分支刷新失败但仍能从本地副本建树时，发送成功回执、同键重放和 `targets.get({requestKey})` 都会带上 `worktreeBaseStaleReason`。值为 `not-on-remote` 表示远端没有该分支，`fetch-failed` 表示拉取失败。旧回执缺少该字段，不能据此断定基线已刷新。无法建树时返回 `WORKTREE_UNAVAILABLE`，不会改在项目原目录创建任务。
- project 新建任务使用远程模型前，检查 `typeof cindy.targets.capabilities === 'function'` 且 `(await cindy.targets.capabilities({})).remoteRoutes === true`。此标记独立于 `tasks.capabilities().remoteRoutes`；支持时原样传入统一选择器返回的完整 route，包括可选 `agentDeviceId`（同账号电脑或 `share:<shareId>`）与 `modelGroup`（智能路由）。仅改变模型执行来源，项目目录仍在插件执行电脑上；显式远程来源不可用时返回 `ROUTE_UNAVAILABLE`，不改用同名本机供应商。旧 Host 缺少此标记时，新选择须限制 `allowRemote:false`，已保存的远程选择提示升级，不得删除 `agentDeviceId` 后执行。既有 task/bot 目标仍沿用接收方配置。
- 同一次 send 重试沿用相同 requestKey、target、内容和 delivery（缺省与 queue 等价）；同键参数变化返回 REQUEST_KEY_CONFLICT。新版回执使用版本化摘要，route 的执行来源和智能路由同样参与幂等检查，不能在未知结果时修改后重试。升级前的旧回执按原摘要只读回放，不补写路由或重新执行，无法据此确认旧任务的实际模型来源。Host 在执行前持久保留投递回执，重启后已接受的请求返回原结果，未确定结果的请求返回 DELIVERY_UNCERTAIN，不再次创建或投递。普通投递回执不保存正文或附件字节；显式委派另保存下述有界执行范围。不要通过更换 requestKey 绕过未知结果，应先让用户在 Cindy 检查。
- `cancel({requestKey})`：使本次请求及迟到的发送失效，仅撤回本插件该请求尚未执行的输入；不会停止接收方其他输入，也不保证撤销已经开始的工作。新操作使用新的 requestKey。
- `tasks.send` 和 `targets.send` 均支持可选 `attachments:[{base64,name?}]`：只接收插件提供的字节，不接受本机路径、URL、媒体 URI 或自报 MIME。去处由 Host 按真实字节判定，与 Cindy 自己的 IM 渠道一致：图片（PNG/JPEG/GIF/WebP）和音视频（MP4/MOV/WebM、MP3/WAV/M4A/OGG）进既有 cindy-media；其余字节（PDF、文档、压缩包、Host 不认识的音视频格式等）按普通文件放进该任务自己的附件目录，`name` 决定显示名和扩展名，请务必传。都作为消息附件展示并交给 Agent；不需要额外声明 media.deposit。附件内容及名称参与幂等签名，更换附件不能复用同键。
- 能力与上限看 `tasks.capabilities().messageAttachments`：`kinds` 列出可收的种类（旧客户端只有 `['image']`，只收 PNG/JPEG/WebP、最多 4 张、合计 20 MiB；此时只发图片，其余如实告诉用户未转交，不静默丢弃或改投临时路径），`maxCount` 条、单个不超过 `maxItemBytes`、一次发送合计不超过 `maxBytes`（当前 10 个、单个 30 MiB、合计 50 MiB）。
- `attachmentOnly === true` 时，`tasks.send` 的 `text` 可传空字符串 `''`，前提是带了 `attachments`（例如转发一张没有配文的照片）；不带附件时仍需非空 text。
- `contextMaxCount` 存在时，`tasks.send` 另可传 `contextAttachments:[{base64,name?}]`（最多 `contextMaxCount` 个，与 attachments 共用 `maxBytes`）：只给 Agent 参考、不显示也不随消息保存的附件，用于转发群聊记录或被引用消息里的图片和文件，相当于 Cindy 频道机器人的「群历史附件」。媒体以可回收缓存保存、文件留在会按时清理的暂存区，任务长时间排队后可能已被回收。它参与幂等签名；不传时签名与旧版相同。`targets.send` 不接受该字段。
- 所有插件的两种发送入口共用 100 MiB 在途附件额度；超额在解码和写回执前返回可重试的 `TASK_BUSY`。等待已有请求结束后沿用原 requestKey 重试，不自动改投或丢图。
- 目标只包含本机可见、可用的项目、普通任务或有唯一 canonical 对话的活跃伙伴；不提供 Mobile/device-link 透传。投递仍受当前插件启用、批准、账号和目标权限约束；插件内容不构成新真人授权。

调用统计由 Host 统一确认，不提供插件自报次数或定义计次规则的接口。独立的 `tasks.send` / `targets.send`
在输入被 Host 接受时记录一次；空任务创建、读取、附件处理、同键重试不额外计数。接受表示已派发或入队，
不是 Agent 完成工作；接受后取消不撤销已发生的记录。独立的 Host→插件工具派发继续按原规则记录。

`tasks.capabilities().invocationContext === true` 时，两种 send 均可附加 `invocationId`，
用于关联同一次工具调用内的宿主输入：将当前 `tool-call` 消息的 `callId` 原样转传。
Host 只接受同账号、同安装/批准及运行代次、尚未过期且已确认的身份，关联最长 10 分钟；
它不替代任何能力声明或执行授权。不传时视为独立输入，不按时间接近猜父子；存量插件无需更新也能调用，
但无法自动合并未关联的工具与输入。重试必须保留原关联及其它参数；错误或过期身份返回 `INVALID_INVOCATION`，
不要换键重发。关联不是插件生成的业务 ID，也不是设置计数增量的接口。

上述统计不覆盖插件自绘界面或自带原生程序的纯本地行为，也不要求插件迁移交互或重新授权。

### 正文、附带资料与自动标题（可选）

先检查 `tasks.capabilities().messageContext === true`。`tasks.send` 和 `targets.send` 可另外传
`context: string`，`text` 只放要在聊天中显示的指令。Host 保留完整资料并交给 Agent，
界面复用已有长文本胶囊，默认显示「附带资料」，点击可查看原文。截图仍走 `attachments`，
不要把截图路径或内部诊断重新拼进可见正文。context 是插件提供的参考资料，不是系统指令
或新的真人授权；原有来源标签和权限边界保持。context 最多 32768 个 UTF-16 字符，
text 与 context 合计不超过 64000；tasks.send 的 text 上限仍为 32768。
省略或传空 context 保持旧请求行为。同键重试必须携带相同资料；资料改变会触发既有幂等冲突，
不能换键绕过未知受理结果。回执仅保存摘要，资料随普通消息和队列保留，不另建资料存储。

`tasks.capabilities().autoTitle === true` 时，可用 `tasks.create({requestKey, autoTitle:true, route?})`
新建任务，省略 title；首次消息受理后，Host 复用普通任务自动命名。`targets.send` 仅在
`target.kind === 'project'` 时可传 `autoTitle:true` 并省略 title。生成期间先显示用户指令的简短占位，
随后根据用户指令生成标题，不会覆盖人工重命名；附带资料仍交给任务 Agent，不参与自动命名。
autoTitle 与 title 互斥，task/bot
目标不接受 autoTitle:true，也不更改已有目标标题。

默认不传 autoTitle 的存量插件保持原有命名：tasks.create 仍须传 title；项目投递缺省采用
项目名称。新模式参与幂等摘要；旧字段组合的摘要及重放行为保持，不需要重新批准或配置。
旧 Host 未宣告支持时，应明确提示所需客户端能力，不能静默丢弃资料或假称已经自动命名。

### 转发 IM 消息的出处（可选）

插件把它代管的 IM 消息转进任务时，先检查 `tasks.capabilities().messageRelay === true`，
再给 `tasks.send` 另传 `relay`，Cindy 会把这条消息显示成与自带 IM 渠道相同的卡片：

```js
await cindy.tasks.send({ taskId, requestKey, expectedRevision, text, context, relay: {
  platform: 'example-chat',      // 1–32 字符（去首尾空白后），不含换行等控制字符
  chatType: 'group',             // 'group' | 'direct'
  chatName: '产品群',            // 可选，≤100 字符
  sender: { id: 'sender-42', name: 'Chris', isOwner: false }, // id ≤128，name ≤64，isOwner 必须是布尔值
} });
```

- 各层只接受上面这些键，多一个、类型或长度不对都返回 `INVALID_REQUEST`。`targets.send` 不接受 `relay`。
- `text` 只放发言人的原话，卡片正文只显示它。群聊背景放进 `context`：Cindy 只把其中第一个
  `<group_chat_context>\n[群里最近的消息]（或 [自你上次请求后群里新增的消息]）\n…\n</group_chat_context>` 块显示为
  「群聊背景」，块外的说明（例如给 Agent 的回复方式说明）照常交给 Agent，但不显示。
- 桌面和手机都为任意有效的 `platform` 显示转发卡片。优先使用宿主提供的插件名称，桌面可用本机安装记录里的
  `imEntranceMetadata.name` 更新显示。历史记录缺少宿主名称时回退到 `relay.platform`。
- 卡片显示宿主认定的来源、发言人和会话。插件来源标签仍可见，Agent 也会收到插件转发来源和发言人信息。
  普通任务的 `relay` 提供展示上下文，权限和任务归属由宿主决定。共享任务的访客看不到 `relay`。
- 宿主会清洗这些字符串（去换行、限长、替换书名号）后保存；`relay` 参与幂等摘要，同键重试必须带相同的 `relay`。
  不带 `relay` 的请求与旧版完全一样，已有 requestKey 照常重放。
- 旧 Host 没有 `messageRelay` 时不要传 `relay`（会被当作未知字段拒绝）；照旧只发 `text` 和 `context`，消息显示为普通插件消息。

### 伙伴消息平台

在插件清单里声明 `imEntrance: true`、`agent.tasks: true` 和 `agent.targets: true`。用户在插件页配置平台账号后，在本机 Desktop 的
「伙伴 → 消息平台」明确连接插件和伙伴。启用插件或获得安装批准只会让它具备被连接的条件。调用前检查
`(await cindy.tasks.capabilities()).companionImLanes === true`，能力缺失时提示改用支持的宿主。

插件负责登录、平台消息接收、确认外部身份，以及把结果发回原会话。宿主按已批准的插件实例、伙伴 ID 和 `routeKey` 持久化消息会话任务。为每个外部会话或话题选择一个稳定路由键，在该账号下保留它的完整值。用户可以同时填写已验证私聊的发送者 ID 和路由键，授予这条私聊使用伙伴的私有权限。这里的路由键必须与 `ensureLane` 的 `routeKey` 完全一致，发送时也要提供匹配的 `relay.sender.id`。其他私聊和群聊始终按受限访客处理，访客权限为 `ask`。

下面的方法在 `cindy.tasks` 下，参数均为单个对象。

| 方法 | 参数 | 返回值 |
| --- | --- | --- |
| `reportStatus` | `{botId, status, detail?}`，状态为 `idle`、`connecting`、`connected`、`offline` 或 `error` | `{reported: true}` |
| `ensureLane` | `{botId, routeKey, chatType, title?, target?, routeOverride?, permissionMode?}` | 会话任务 |
| `listLanes` | `{botId}` | 会话任务数组 |
| `archiveLane` | `{botId, routeKey, expectedRevision}` | 更新后的会话任务 |
| `resetLane` | `{botId, routeKey, expectedRevision}` | 更新后的会话任务 |
| `setLaneModel` | `{botId, routeKey, expectedRevision, route}` | 更新后的会话任务 |

会话任务包含 `{botId, routeKey, sessionId, title, target, chatType, isOwnerLane, revision, routeOverride?, permissionMode?}`。
`chatType` 为 `direct` 或 `group`。`target` 默认是独立任务 `channel`。配对私聊可在第一次解析路由时选择
`canonical`，继续伙伴的主任务并沿用其配置。插件只可投递并读取自己的轮次结果，主任务的历史和会话管理保留给用户。
已有路由按原目标和会话类型接续。

独立任务可在 `ensureLane` 提交 `routeOverride: {route?, permissionMode?}`。权限字段只设置上限。如果同时传
顶层和 `routeOverride.permissionMode`，两值必须一致。已有 IM 项目的 `permissionGrant` 无法用于伙伴连接。
`setLaneModel` 使用统一模型选择器返回的完整 `route`，传 `'plugin-default'` 清除覆盖。
管理操作用最新会话任务的 `revision`，遇到 `PRECONDITION_FAILED` 且消息为 `STALE_REVISION` 时重新读取再决定是否重试。
归档收起列表条目，有新消息时可重现。重置保留记录，后续输入从干净上下文开始。状态的 `detail` 会向用户展示，应使用简短说明，避免放入凭证或平台原始报错。

```js
const lane = { botId, routeKey };
const session = await cindy.tasks.ensureLane({ ...lane, chatType: 'group', title: 'Design room' });
const run = await cindy.tasks.send({
  taskId: session.sessionId,
  lane,
  requestKey,
  expectedRevision: session.revision,
  text,
  relay: {
    platform: 'example-chat',
    chatType: 'group',
    chatName: 'Design room',
    sender: { id: senderId, name: senderName, isOwner: false },
  },
});
const status = await cindy.tasks.getRun({ runId: run.runId, lane });
```

沿用这一份 `lane: {botId, routeKey}` 调用 `getRun`、`listRuns`、`readMessages` 或 `cancel`。宿主按绑定和路由限制查询和控制，主任务结果按插件轮次读取。
发送用 `ensureLane` 返回的 `sessionId` 和 `revision`。受理不确定时沿用原请求和 `requestKey` 核对结果，收到明确的
`REVISION_CONFLICT` 再读取最新视图。配对私聊必须带 `relay`，宿主按真正的路由类型和配对结果写入 `sender.isOwner`。
绑定取消、插件停用或卸载后，宿主撤销插件的会话访问，已有记录保留。恢复入口在伙伴的「消息平台」，插件应重新检查绑定再继续投递。

### 后续轮次：它开出的任务发回结果（可选）

IM 里的一个提问，Agent 常常用 `send_to_session` 开一件任务去做，自己先简短回一句；那件任务做完把结果发回来时，
任务里会再起一轮，但这一轮不是插件发的，插件原本读不到它，结果就停在 Cindy 里。
`tasks.capabilities().followUps === true` 时，`tasks.send` 可以另传 `followUps: true`（只接受 `true`）：

- 这一轮里用 `send_to_session` **新开**的任务会被记下。支持跨电脑关联的宿主也会记下在同账号另一台电脑上新开的任务。它之后发回本任务的每条消息，宿主都排成单独的一轮，
  并为本插件记一条**后续轮次**：`getRun` / `listRuns` 照常能读到，带 `followUpOf`（开出那件任务的 runId），
  进展（`progressForRun`）和最终回答（`outputMessageId`）的读法与普通 run 相同。
- 只认那件任务的来信：用户在 Cindy 里对本任务说的话、别的任务发来的消息、这一轮之外开的任务都不会变成后续轮次。
  记录 7 天有效（从开出那件任务算起）；插件卸载、停用或不再拥有本任务时不再产生。
- 开出了任务的 run 在 `getRun` 里带 `followUps: { tasks, until }`：`tasks` 是这一轮开出的任务数，`until` 之后不会再有
  新的后续轮次。插件据此用 `listRuns({taskId, after})` 低频查看新的 run（例如 10 秒一次），`followUpOf` 有值的才是后续轮次；
  后续轮次自己也带 `followUps`，它再开的任务同样会回来。
- Agent 在这一轮开始时就从 `[消息来源]` 得知：这一轮最后的回答会由本插件发回原提问所在的地方；不需要发的话，
  整条回答只写 `NO_REPLY`。插件读到 `NO_REPLY` 时什么都不发。
- 后续轮次的输入是别的任务的话，不由插件决定：插件不能 `cancel` 它（返回 `INVALID_REQUEST`），插件自己的派发检查
  （权限上限、配置变化）也不会拦下这条消息。它跑在任务当时的设置下，插件要不要为某类提问开启，按提问者的权限自己判断
  （例如只为用户本人的提问开启）。
- `followUps` 只在为 `true` 时参与幂等摘要，不带它的请求与旧版一样。旧 Host 没有该能力时不要传（会被当作未知字段拒绝），
  这时结果仍只留在 Cindy。

## 4.11.4 插件任务的权限与管理

任务创建、目标选择与投递见 §4.11.3。

### 新建任务的权限选择（可选）

先检查 `tasks.capabilities().createPermissionMode === true`。`tasks.create` 和 project 的
`targets.send` 可传 `permissionMode: 'ask' | 'auto' | 'bypassPermissions'`，对应默认权限、自动审批、完全访问。
参数仅决定新任务，不写插件默认配置；已有 task/bot 不接受该参数。

启用默认卡时保留权限上限：ask 允许 ask，auto 允许 ask/auto，bypassPermissions 允许三档；
超出返回 PERMISSION_DENIED，省略沿用设置。历史 plan/acceptEdits 保留，但不是新参数选项。
本插件声明 `showTaskPreferences:false` 时，其卡片配置完全无效，不作为上限；插件自行传参，未传为 ask。
包括完全访问在内均按插件参数执行，不增加独立权限上限或逐次宿主确认。
此选择不影响其它插件或全局设置。两类都须 Host 批准任务能力，并在创建、投递及排队接受时复核归属和 Session/Plan。
requestWriteAccess 支持 acceptEdits/auto；`capabilities().fullAccessWriteRequest === true` 时还支持 `bypassPermissions`，宿主弹出独立的完全访问确认，不沿用 Auto 文案。启用卡片保留原写回规则，隐藏时只改目标 Session。
不接受自报 confirmed。权限参与幂等摘要，同键修改返回冲突；缺省旧请求可重放，旧 Host 未声明支持时不发新参数。

原有 `cindy.tasks` 的归属限制不变。先调用 `capabilities()` 获取实际支持操作。当前仅支持本插件创建的本机普通任务：
`models`、`create`、`get`、`setModel`、`list`、`send`、`getRun`、`listRuns`、`readMessages`、`cancel`、`setHidden`、`open`、`archive`。
`open({taskId})` 在 Cindy 主窗口直接打开本插件创建的自有任务（含后台隐藏任务，打开时不取消侧栏隐藏；未在后台抢焦点；移动插件页带 `mobilePageId` 时跳转到移动端对应任务），返回 `{opened:true, taskId}`；先检查 `capabilities().operations.includes('open')`。
`archive({taskId})` 归档自有的空闲任务（忙时 `TASK_BUSY`），用户可恢复，没有删除接口；按视频等开新任务的插件，切换时归档上一条。
可对自有任务调用 `startTeam({taskId})` 启用 Orca 主任务，并用 `getTeam({taskId})` 读取实际协同状态。通过此插件 API 启用团队需经用户授权 Auto；`capabilities().teamWorkerPermissions === true` 时主任务也可以是完全访问。开启团队不创建 Worker，也不改写全局 Worker 权限偏好；未指定时后续 Worker 使用普通 Orca 创建权限流程。同一能力下 `startTeam({taskId, workerPermissionMode})` 可为本团队指定 Worker 权限 `auto` 或 `bypassPermissions`，只作用于本团队、不写全局偏好；`bypassPermissions` 要求主任务已是完全访问，否则返回 PERMISSION_DENIED。`getTeam` 的每个 Worker 带 `permissionMode`，插件按它记录实际权限。`capabilities().teamArchivedWorkers === true` 时，`getTeam({taskId, includeArchived: true})` 可只读包含当前或已结束团队中已释放归档的 Worker（带 `archived: true`，不计入活跃槽位 `capacity.occupiedSlots` / `worker_count`，已删除会话不返回），用于历史用量与费用回填。
插件直接调用的 `cindy.tasks` 仍只能管理本插件创建的任务；这些任务及其 Worker 中的 Agent 则按普通任务权限使用 `cindy_helper`、`cindy_memory` 等已连接工具，包括账号级历史、跨任务操作和个人插件投稿。协调仍可使用独立 Orca 工具，插件通过 `readMessages/getTeam` 读取自己的结果。任务创建来源不参与 Agent 工具授权；插件消息标签不额外收窄任务权限，原本要求用户当场输入的操作仍按通用规则判断。卸载撤销归属后，插件不能继续管理旧任务；保留任务中的 Agent 仍按任务权限工作。撤销不保证停止已接受执行，也不构成通用执行沙箱。
若插件需要记录批次，可在首次派发前调用 `setTeamPlan({taskId,plan:{concurrency,task,items}})`；每项包含 `label, workingDir, route, task`。`task` 是插件自己的说明，不是用户原话，也不会改变 Agent 的 Auto 审阅或工具权限。计划登记后不可改写。`releaseWorker({taskId,workerId,completedAt})` 按 Worker ID 和终态凭据（成功完成时为 `getTeam` 返回的 `completedAt`，失败终态时为 `failedAt`）归档自有团队中的空闲 Worker，改名不影响释放；插件按 Worker ID 保存自己的结果和批次进度。没有计划的任务及 Worker 照常使用普通任务权限。

插件直接调用 `cindy.tasks` 时仍需当前插件批准和自有任务归属。Agent 使用公共 Orca 工具创建、调度或管理 Worker 时，按普通任务的账号、权限档、团队成员关系和操作凭证检查；任务创建来源、插件输入标签、插件计划与卸载状态不额外设限。Worker 目录、模型和运行位置沿普通 Orca 规则，目录不是持续的 OS 隔离保证。

`models()` 返回统一目录可选项的完整 route、efforts 和 supportsFastMode。用户明确选择后将 route 原样传给 create，或用 `setModel({taskId, expectedRevision, route})` 修改已有自有任务。运行中按普通任务的安全边界切换，不修改应用默认。两方法使用前检查 capabilities.operations。

**IM 共用项目与模型**：检查 `capabilities().imProjects === true`，并声明、获批
`agent.tasks` 与 `agent.targets`。`imProjects()` 返回 `{projects:[{id,label,directory?}]}`，包含
内置 `chat` 与宿主电脑侧栏项目；id 原样使用，不构造路径。项目选择与聊天绑定由插件保存。
`create({requestKey,title,imProject:id})` 同时读取该项目的模型、来源、推理档与权限；不能再带
route、permissionMode、callId、isolatedWorkspace。共用配置的插件可声明 `showTaskPreferences:false`
隐藏重复的任务设置卡，历史偏好保留。

接续前用 `followImProject({taskId,expectedRevision,imProject:id})`，返回 `{status,task}`，然后以
返回的 revision 发送新输入。只适用于插件自己空闲的任务，TASK_BUSY 时等待，STALE_REVISION 时重新读取；
PROJECT_MISMATCH 表示换了项目、任务被移动，或归档任务的工作目录已不可用，应新建任务并保留旧任务。
`capabilities().imProjectRestore === true` 时，`followImProject` 会对仍属于所选项目且工作目录仍在的
已归档任务先恢复为活跃状态再接续，与 Cindy 自带 IM 机器人一致；任务被删除（`TASK_NOT_FOUND`）或目录
已被回收（`PROJECT_MISMATCH`）时保持原归档状态不变，由插件新建任务。旧 Host 缺少该标记时，归档后仍由插件新建。
发送已受理或结果不确定时，先按原请求键查回执，不重新选项目或改写原输入。旧 Host 缺能力时提示升级，
不能改投插件默认模型。权限收紧与项目移除会在派发时再检查，插件不能绕过。项目属于插件宿主电脑，
远程模型来源不把项目搬到另一台电脑。

IM 入口插件在 ghost.json 顶层声明 `imEntrance: true`。「设置 → IM 机器人」会列出它，并在用户没开官方
机器人时也显示「项目与模型」，让用户能改这份共用配置。伙伴连接的独立授权见[伙伴消息平台](#伙伴消息平台)。

**按群聊/私聊单独设置**：`capabilities().imProjectOverrides === true` 时，插件可以让某个群聊或私聊
不跟随项目的模型与权限，目录始终跟随项目。`imProjectConfig({imProject})` 返回此刻「跟随 IM」的
`{imProject, route, permissionMode}`，用来在页面上显示。`create` 和 `followImProject` 可带
`imOverride: {route?, permissionMode?, permissionGrant?}`，省略的字段跟随项目；route 用统一选择器
（`cindy.pickModel`）返回的整份 route，原样保存与回传。权限与项目一样或更严时直接生效；比项目更宽时
先在用户点选后调用 `confirmImPermission({imProject, permissionMode, conversation:{label, kind:'group'|'direct'}})`，
Host 弹出 Cindy 自己的确认框（页面画不出、点不到）；允许后返回 `{granted:true, grant}`，把 `grant`
与该群聊/私聊的覆盖一起保存并放进 `imOverride.permissionGrant`；拒绝返回 `{granted:false}`。不更宽时直接
返回 `{granted:true}`。授权只对本插件、本项目有效，卸载后失效，更新插件保留；没有有效授权时
`create` / `followImProject` 返回 `CONFIRMATION_REQUIRED`，提示用户在插件页重新确认，不要自动改用别的权限。
改回跟随项目时去掉 `imOverride` 即可。创建键不含覆盖，改了覆盖后重试同一键返回原任务，再用
`followImProject` 应用新覆盖。在消息到来时（后台）不要调用 `confirmImPermission`，它只用于用户正在操作的页面。

**远程模型执行**：`capabilities().remoteRoutes === true` 时，
`create` 和 `setModel` 的完整 route 可带 `agentDeviceId`（同账号其他电脑或 `share:<shareId>`）。
省略表示插件运行电脑；它选择 Agent 执行来源，任务记录、文件、权限和结果仍归插件运行电脑。
先读取该能力再给统一选择器传 `allowRemote:true`，将返回的整份 route 原样保存与回传。
旧 Host 缺少标记时只提供本机选项，不得删除 `agentDeviceId` 后重试，也不得回落本机同名供应商。
这不支持远程 SSH 工作区或控制其他电脑上的任意任务，不增加插件的目录或工具权限。

Host 在创建、改模、发送及执行接受边界按精确来源重新校验授权目录、引擎、模型、强度和 Fast。
来源不可用或配置不再支持时返回 `ROUTE_UNAVAILABLE`，不自动换来源。
运行中的改模按普通任务的下一次发送边界生效；`get().resolvedConfig` 与 run 的 `acceptedConfig`
保留来源，来源变更参与 revision、配置比较及请求幂等。供应商组分配沿用宿主核验过的组绑定，
任务配置保留所选组，不把组内正常选电脑误认为用户改了来源。
`send / getRun / listRuns / readMessages / cancel` 沿用相同 taskId / runId，不在执行电脑另建插件任务；
取消按该输入绑定的执行实例与轮次停止，迟到的旧执行回执不能完成新输入。

```js
const caps = await cindy.tasks.capabilities();
const selection = await cindy.pickModel({ allowRemote: caps.remoteRoutes === true });
if (!selection.ok) return;
const task = await cindy.tasks.create({ requestKey, title, route: selection.route });
// 同一 task 的发送、查结果和取消仍走 cindy.tasks，保留 taskId / runId / requestKey。
```
当 `capabilities().pluginDefaultModel === true` 时，持续复用任务的插件可在每次新输入前调用
`setModel({taskId, expectedRevision, route:'plugin-default'})`。Host 当次读取本插件有效的任务模型设置（隐藏卡片时忽略旧值），
复用 create 的模型解析规则（未指定时跟随系统辅助模型，优先 Pi 引擎与较低推理强度，最后才是当前新任务选择），只同步模型、来源、引擎、强度和 Fast，
不改权限、目录或其它任务。返回 `{status,task}`；配置相同返回 unchanged，不反复切换。
后续 send 使用返回 task.revision。须先处理已接受/结果不确定的旧请求，再同步下一次输入，
不得修改旧请求的回执或为模型变化重发。旧 Host 未声明此能力时保留原任务行为，不传入该 route。
暂不支持接管任意现有任务、其他电脑上的任务/SSH 工作区/伙伴任务、其它配置修改、队列暂停或事件订阅。
旧 `agent.errand` 接口不变。

**后台任务（可选，需声明 `hiddenTasks`）**。任务默认可见。只有身份卡写了
`"agent": { "tasks": true, "hiddenTasks": true }`（详情页与安装/更新确认中单列一项权限），
插件才能把**自己创建的**任务放到后台：不进任务列表、会话搜索、未结束提示、新任务通知与灵动岛，
手机任务列表同样不显示。它不改变任务权限、模型或执行方式，也不扩大插件直接调用 `cindy.tasks` 的任务范围。
未声明时 `create({hidden:true})` 与 `setHidden` 返回 `PERMISSION_DENIED`；
`capabilities().hiddenTasks` 表示当前插件是否已声明。用户始终可以在插件详情页「后台任务」
看到这些任务、打开查看，或「显示到任务列表」接手；插件被卸载时它们会自动恢复显示。
请把后台任务用于用户不需要逐条关注的批量/辅助工作，并在插件界面说明它们在哪里能找到。

```js
const caps = await cindy.tasks.capabilities();
const bg = await cindy.tasks.create({ requestKey: 'grade-42-create', title: '批改第 42 份作答',
  hidden: caps.hiddenTasks === true });   // 未声明时退回默认的可见任务
// bg.hidden === true；get/list 快照都带 hidden 布尔值。hidden 参与 requestKey 的幂等摘要。
await cindy.tasks.send({ taskId: bg.taskId, expectedRevision: bg.revision,
  requestKey: 'grade-42-send', text: '按评分标准批改并给出分数。' });
// 出现需要用户处理的问题时，把它显示到任务列表（与用户在详情页点击效果相同）：
await cindy.tasks.setHidden({ taskId: bg.taskId, hidden: false });
```

```js
// requestWriteAccess({taskId, mode: 'auto'}) 请求宿主原生确认，不能替用户确认。
// 拒绝或失败后，同一账号代际/安装修订/任务在当前宿主进程不再自动弹窗（更换 mode 也不重置）。
// 用户可从本机任务权限菜单“重新确认插件写权限”恢复原请求；插件不能清除拒绝记录。
// 省略 mode 保留 acceptEdits；mode: 'bypassPermissions' 弹完全访问确认（需 capabilities().fullAccessWriteRequest）。
// startTeam 不改全局权限；要固定 Worker 权限时传 workerPermissionMode（需 capabilities().teamWorkerPermissions）。

const task = await cindy.tasks.create({ requestKey: 'experiment-1-create', title: 'My evaluation' });
const run = await cindy.tasks.send({ taskId: task.taskId, expectedRevision: task.revision,
  requestKey: 'experiment-1-send', text: 'Read the project and report your findings.' });
const status = await cindy.tasks.getRun({ runId: run.runId });
const page = await cindy.tasks.readMessages({ taskId: task.taskId, limit: 50 });
// 保存 nextCursor；下一页传 after，不以最后一条 assistant 推断 run 已完成。
```

**转发本轮进展**：当 `capabilities().runProgress === true` 时，调用
`readMessages({taskId, progressForRun: runId, after?, limit?})`。结果带有相同的
`progressForRun`，按时间返回这次输入已落库的用户可见进展。使用消息 ID 去重。
Codex 使用已结束的 commentary，Claude 和 Pi 使用明确以调用工具结束的助手文本。
没有明确进展的轮次可以只发最终答复。旧宿主继续按原有的 outputMessageId 读取最终答复。

**边生成边显示**：`capabilities().runPreview === true` 时，`getRun` 在
`status === 'running'` 且任务当前执行的正是这次输入时，可额外返回 `preview: { text }`：
Agent 正在输出的那一段回答（最多 32768 个 UTF-16 字符，超出只保留开头），已去掉内部引用标记。
它只是过程中的草稿：一次工具调用后会从新的一段重新开始，不是完整回答，也不是最终结果；
没有正在输出的文字、run 已结束或任务正在执行别的输入时不带此字段。最终回答仍在 run 结束后
按 `outputMessageId` 用 `readMessages` 读取，不要把最后一次 preview 当结果保存。
无需新声明，归属检查与 `getRun` 相同，只能看到本插件这次 run 的内容。旧 Host 没有该标记，
插件照常只显示阶段，不要为了取草稿而缩短轮询间隔（约 700 ms 足够）。

```js
const caps = await cindy.tasks.capabilities();
const state = await cindy.tasks.getRun({ runId: run.runId });
if (caps.runPreview === true && state.preview) showDraft(state.preview.text); // 可能变短或重置
```

SDK 成功返回 data，失败抛出带 code 的错误。原始管子响应为 `{ok:true,data}` 或
`{ok:false,error:{code,message,retryable}}`。不要将请求键换掉来绕过不确定的派发结果。
create/send 的 requestKey 持久去重；同键不同内容拒绝。删除后的记录不自动重建。
请求键及 taskId/runId 需要由插件保存。取消仅作用于该输入，不能停止用户后来的执行。

省略 route 时使用用户给本插件的任务模型覆盖；无覆盖则沿用发起任务，面板直接创建时
沿用当前新任务选择。可显式传
`{agentKind:'codex',providerId:'...',model:'...',effort:'high',fastMode:false}`；无推理档位模型用空 effort。
先查 `capabilities().sourceCallContext`：支持时，Agent 在途调用可在 create 中转传 `callId`。
宿主核对同插件本机调用后读取其模型；不能自报 sourceSessionId 或权限授权。面板直接创建省略 callId。
新字段需该能力为 true 才发送，旧客户端不能假定支持；同 requestKey 的重放保留原创建结果。
来源/模型/强度必须当前可用，派发前再次核对；失败引导改选或修复连接，不自动换模型或账号。
已有普通任务保留自身配置，用户在任务内修复后继续使用原任务。
工作目录由宿主分配，或沿用已启用卡片中的配置目录；不接受任意路径。
启用卡片时权限上限来自该插件设置，可在范围内选择本次权限；隐藏时不读卡片，由插件创建参数决定。
省略参数沿用有效设置，缺省 ask。工作区行为及询问规则与所选 Agent 的普通任务一致，
不继承发起任务的权限。既有任务与显式历史 plan/acceptEdits 配置保留原行为，不自动提权；需要改变时由用户选择。
create 可传 `isolatedWorkspace:true`，使用宿主为该任务生成的独立空目录，忽略插件的项目目录偏好。
返回 workingDir 仅属于本插件创建的任务，可交给插件 Node 进程放入候选项目；不接受插件自报任意目录。
任务视图同时返回 permissionMode；按实际权限展示，不将历史 plan 值视作跨 Agent 的只读保证，不能暗中升级权限。

run 的 acceptedConfig 是接收配置，execution 是观测到的原生 instance/generation，
不冒充完整实际用量/重试清单。outputMessageId 来自产品终态，不是文字猜测。
没有足够证据的重启/恢复窗口返回 reconciling，不能当 completed、failed 或零分；
不要自动重发可能已经产生副作用的输入。费用目前 unavailable，绝不以耗时推算。
实验性接口尚未提供全部恢复路径的最终对账和事件补拉，因此暂不用于无人值守正式评测。


## 4.11.7 伙伴委派协议与回执

此增量在插件系统实现，不创建普通任务代替伙伴，不更改伙伴身份、模型、目录或权限档。
插件声明 `agent: { tasks: true, targets: true, delegation: true }`；`agent:delegation`
为独立权限，需 Host 显式批准。既有 tasks/targets 批准和历史未知字段不授予委派执行。
存量插件、凭证、设置和普通消息投递不受影响。

先检查 `typeof cindy.targets?.capabilities === 'function'`，再调用 `await cindy.targets.capabilities({})`。
返回 `{delegation:{version:1,execution:boolean,targetKinds:['bot'],delivery:['queue']}}`。
version 只表示本 Host 理解协议；execution 才表示审核接线可用，不表示该插件已获批准。
审核接线安装完成后 execution 为 true；缺少接线时显式委派返回 UNSUPPORTED_CAPABILITY，且不会预留回执或投递。
旧 Host 缺少入口或返回 INVALID_PARAMS 时停止，不去掉 delegation 重发或改用 tasks.create。

审核接线可用时，通过原 `targets.send` 增加 `delegation:{task:string}`。
只支持 bot + queue，task 为非空、最多 8000 字符、不含 NUL 的执行范围；不接受其它委派字段。
插件应写明目标及允许的结果交付，外部业务正文仍为输入数据；该字段不成为用户原话。
Host 沿用投递回执，持久化版本 1 的范围、插件实例、目标伙伴/Session、requestKey 与批准版本。
范围参与幂等摘要：同键变更范围或去掉范围返回 REQUEST_KEY_CONFLICT；未知结果不得换键重投。
取消保留原请求身份，不恢复已取消回执；撤权、换安装版本或审核接线失效后拒绝排队派发。
审核消费者核对当前已接受输入、持久回执、原伙伴关联、安装批准与用户指令投影。输入切换、插话、重试、撤权或更换账号后不会借用旧回执。sourcePlugin 只是来源标签，不授予权限。
Auto 使用回执的任务范围并保留用户的限制；Ask、Full Access 沿用原权限档，插件不能提升伙伴权限。
`targets.cancel` 仍不停止伙伴。仅当 Host 已撤回原输入、当前无运行工作且无残留队列时，可额外返回
`{settled:true,requestKey,clientId}`。缺少 settled 或请求不匹配时不得解除未确认的执行占位；旧 Host 的回执行为不变。
执行能力声明及单元测试通过不代表某个业务插件已通过真实端到端验收。

### 委派收据查询

先检查 targets.capabilities().delegation 的 execution、receiptQuery 和 settled 均为 true。
显式 delegation 的 send 成功响应新增 executionId、requestKey、target；同键同内容仍返回原收据。
targets.get({requestKey}) 只读本插件原收据，未知键返回 {found:false}；已知键返回
{found:true,executionId,requestKey,target,taskId,status,delivery,settled,result?}。
status 是 pending/accepted/cancelled 投递状态，不能当作任务完成；result 含原输入的
instanceId、generation、outcome（completed/failed/cancelled/interrupted）及可选 outputMessageId。
自然终态持久记录，重启后仍可查询；崩溃而没有终态证据时 settled=false，不自动重发。
恢复尚未结束时保持 settled=false；恢复最终失败后记录原输入的 failed 终态，即使运行时已重建也保留原 instanceId/generation，不结算后来排队的请求。
取消只撤回该插件输入，只有原队列和执行确已结束时 settled=true。不读取伙伴历史。

## 4.11.8 只读查看项目任务

插件需要按项目展示任务列表和状态（例如看板）时，声明 `"agent": { "observe": true }`，在本机 Desktop 逻辑页使用 `cindy.observe`。
它不依赖、也不授予 `agent.tasks` / `agent.targets`；`agent:observe` 单列为独立权限，安装/更新时已确认的不重复询问，否则首次调用复用既有宿主确认。
旧 tasks/targets 批准和历史未知字段不授予查看权限；拒绝或确认界面不可用时返回 `PERMISSION_DENIED`，不得自动循环重试。
先检查 `typeof cindy.observe?.projectTasks === 'function'`；旧客户端没有此入口时隐藏相关界面，不调用私有 IPC。Mobile 插件页面返回 `UNSUPPORTED_CAPABILITY`。

- `projectTasks({project})`：project 为 Cindy 已登记、目录仍存在的本机项目路径（可用 `cindy.targets.list({targetKind:'project'})` 或用户选择获得）。
  返回 `{tasks:[{id,title,agentKind,archived,status,lastActivityAt}]}`，按最近活动倒序，最多 200 条；包含已归档任务和该项目 worktree 下的任务。
  `status` 为 `running | awaiting | error | done | idle`，与侧边栏右侧状态同源（团队主任务同样带上本机 Worker 的出错/待处理）；`lastActivityAt` 为毫秒时间戳。
  用户拒绝首次确认后，可在插件详情页点「确认任务查看权限」重新允许；插件不要反复调用来触发确认。
  不含消息、计划、文件或费用；不含对话、伙伴、Worker、隐藏、SSH 远程及记录在其他电脑上的任务。只把 Agent 执行来源换到其他电脑或供应商分享的本机任务照常列出。未登记或已删除的项目返回 `TARGET_UNAVAILABLE`。
- `openTask({taskId, newWindow?})`：默认在主窗口打开该任务，Cindy 未在前台时主窗口导航不抢焦点。可选布尔 `newWindow` 默认 `false`；传 `true` 表示「优先独立打开」（适合由插件响应用户点击时调用），在桌面端复用独立副窗链路打开该任务（会显示并可能聚焦副窗）并保持主窗口停留在插件页；宿主没有副窗能力但支持原导航时回退到主窗口导航（会切走插件页），不新增移动端或无头宿主的导航支持；非布尔值返回 `INVALID_PARAMS`。只接受 `projectTasks` 能列出的任务，否则返回 `TARGET_UNAVAILABLE`。返回 `{opened:true}`。
- 只读，不能发送消息、修改、归档或停止任务；需要这些操作请改用 `cindy.tasks` / `cindy.targets` 并声明对应权限。状态变化不推送，插件自行按需刷新。

`openSession({sessionId, deviceId?, newWindow?})` 默认在桌面主窗口打开本机或同账号其他电脑上的可见普通会话（包括独立对话），Cindy 未在前台时主窗口导航不抢焦点；可选布尔 `newWindow` 默认 `false`，传 `true` 表示「优先独立打开」（适合由插件响应用户点击时调用），在桌面端复用独立副窗链路打开目标会话（支持本机与远程 `deviceId`，会显示并可能聚焦副窗）并保持主窗口中的插件工作区不变；宿主没有副窗能力但支持原导航时回退到主窗口导航（会切走插件页），不新增移动端或无头宿主的导航支持；非布尔值返回 `INVALID_PARAMS`。除 `agent.observe` 外，还需声明并获批 `agent.hostTools: ['history']`。先检测 `typeof cindy.observe?.openSession === 'function'`。远程目标传设备 ID 和原始会话 ID 两个字段。如 `list_sessions` 返回 `deviceId::sessionId`，取该设备组的 ID 并移除会话 ID 的设备前缀。省略设备或传 `local` 表示本机。宿主按指定设备核验目标，返回 `{opened:true}` 表示已交给原生导航；不可见或不存在返回 `TARGET_UNAVAILABLE`，远程连接不可用返回 `REMOTE_UNAVAILABLE`。本方法只导航，不返回会话数据。

`sessionStatus({sessionIds, deviceId?})` 用于给已有的普通项目任务或独立对话显示侧栏状态点。先检测 `typeof cindy.observe?.sessionStatus === 'function'`。沿用 `openSession` 的 `agent.observe` 和 `agent.hostTools: ['history']` 批准。仅有 `observe` 批准的插件仍可通过 `projectTasks` 查看本机项目任务。

- 在 Desktop 插件逻辑页调用。按会话记录所在电脑分组，每批传 1–200 个原始 ID。记录可以保存在 Desktop 或无界面 Host，`deviceId` 指保存记录的电脑。设备前缀的处理与 `openSession` 相同。可省略 `deviceId` 来查本机。
- 结果形如 `{sessions:[{id:'s1',status:'awaiting'}]}`。同一 ID 在一批中只返回一次。状态取 `running | awaiting | error | done | idle`，`done` 表示侧栏仍有完成提醒。侧边追问在提升为独立任务后可查。隐藏、已删除、伙伴、Worker、Review 和缺失的 ID 均省略。回包只含 ID 和状态。
- 跨电脑 Worker 在派活和执行两端均省略，已释放的 Worker 记录也会省略。Lead 汇总所属电脑上的待确认和错误。桌面侧栏还能叠加来自另一台电脑的 Worker 提问提示，这个提示只在控制端展示。仅有尚未派发的输入时，桌面可显示 `queued`，插件收到 `idle`。
- 设备离线或回包无效时抛出 `REMOTE_UNAVAILABLE`，远程版本缺少该能力时抛出 `UNSUPPORTED_CAPABILITY`，权限不足时抛出 `PERMISSION_DENIED`。遇到错误或条目缺失时隐藏对应状态点。仅在打开视图或用户刷新时按需读取，切换账号、设备或失去批准时丢弃已显示及在途结果。

## 4.11.9 查看伙伴和状态

插件要把伙伴画成角色、头像墙或状态面板时，声明 `"agent": { "companions": true }`，在本机 Desktop 逻辑页使用 `cindy.companions`。
它是一项独立权限（`agent:companions`），覆盖伙伴名单、实时状态、待处理请求（内容与对话卡片上看到的一致）、最新一条回复与最近对话；安装/更新时已确认的不重复询问，否则首次调用复用既有宿主确认。
同时声明并获准 `agent.targets`（及其依赖的 `agent.tasks`）时，还可以用 `answer` 把用户在插件页面里给的回答交给伙伴；允许伙伴执行仍由 Cindy 自己的确认框确认。
它不依赖、也不授予 `agent.tasks` / `targets` / `delegation` / `observe`；旧批准和历史未知字段不授予查看伙伴。拒绝或确认界面不可用时返回 `PERMISSION_DENIED`，不得自动循环重试；用户可在插件详情页点「确认伙伴查看权限」重新允许。
先检查 `typeof cindy.companions?.list === 'function'`；旧客户端没有此入口时隐藏相关界面，不调用私有 IPC。Mobile 插件页面和没有逻辑页的 mainView 页面拿不到 `cindy.companions`（mainView 经 BroadcastChannel 向本插件逻辑页要数据）。

- `capabilities()`：返回 `{version:1}`。
- `list()`：返回 `{companions:[...], observedAt}`，包含账号下的全部伙伴，也包括在用户其他电脑上运行的伙伴。每位伙伴 `{id, name, description, home:{isSelf, online, deviceName}, status, activity, interactions, lastReplyAt}`：
  - `status` 为 `awaiting | error | running | done | unread | idle`，与侧边栏和手机同源。在其他电脑运行的伙伴（`home.isSelf=false`，`deviceName` 为那台电脑）从它的主力电脑读取，内容与在那台电脑上看到的一致；那台电脑离线、关闭远程控制或在本机被禁用时 `home.online=false`、`status='offline'`，只有名字。
  - 主力电脑是旧版 Cindy 时仍有状态与工作阶段，但没有当前步骤说明、待处理请求与回复。
  - `activity` 为 `{phase, workingPhase, summary, startedAt, lastActivityAt}`。`phase` 为 `running | needs-interaction | completed | error | idle`（其他电脑连不上时为 `unknown`）。
    `workingPhase` 只在工作中出现，是公开类别：`thinking` 思考、`replying` 写回复、`reading-file` / `saving-file` / `searching` / `searching-files` / `reading-web` / `testing` / `checking` 等执行工具，`compacting` 整理上下文，`processing` 其他；不含命令、参数、网址或思考原文。`summary` 是宿主写的粗粒度说明。
  - `interactions` 是伙伴正在等用户处理的请求 `[{ref, kind, title}]`。`kind` 为 `question`（提问）、`permission`（工具确认）、`plan`（计划审阅）或 `other`（Cindy 自己的确认，如安装插件、更新、任务操作、代输入，只能用 `open` 去 Cindy 里处理）。`title` 为问题或待确认的工具名，其他为 null；名单里不含工具输入、计划正文，用户在宿主步骤里输入的值任何时候都不给插件。`ref` 不透明，只能传回 `interaction` / `answer` / `open`。伙伴的主对话和它委派的任务同时等用户时，两边的请求都在这里。
  - `lastReplyAt` 是最新一条完成回复的持久化时间。一轮工作结束（`phase` 由 `running` 变为 `completed` 或 `lastReplyAt` 变化）时读一次 `reply`，即可拿到这一轮的最后一条消息。
  - 可选的 `unread` 是当前桌面侧栏的伙伴未读标记。读取快照只返回布尔值。旧客户端或状态不可用时该字段缺省。状态灯可优先显示运行状态，闲时用 `unread === true` 点亮绿灯。
- `avatar({companionId})`：返回 `{src, fallback}`。`src` 为 `data:image/jpeg` 头像或 null（伙伴用表情做头像时）；`fallback` 是可直接画的单个字形。
- `reply({companionId})`：返回 `{reply:null | {text, createdAt, truncated}}`：伙伴主对话里最新一条可见回复的文字（其他电脑上的伙伴从它的主力电脑读取），最多 8000 字，超出时 `truncated=true`；不含更早的消息、附件、私密内容或子 Agent 输出。回复可能含个人或工作信息，插件不得外传或长期保存。
- `history({companionId, limit?})`：返回 `{history:null | {messages, more}}`：伙伴主对话里最近的 `limit` 条消息（默认 20，最多 50），从旧到新，每条 `{role:'user'|'assistant', text, createdAt, truncated}`，单条最多 2000 字。
  只含对话里看得到的用户消息与伙伴回复（附件写成 `[附件: 名称]`），与其他电脑上看到的同一份；不含工具过程、进度说明、思考、子 Agent 输出和隐藏的系统输入，清空对话前的消息不返回。`more=true` 表示还有更早的消息，请用 `open` 让用户去 Cindy 里看完整历史。
  其他电脑上的伙伴从它的主力电脑读取；那台电脑是旧版、读不到对话时 `history:null`。对话可能含个人或工作信息，插件不得外传或长期保存。
- `open({companionId, interactionRef?, newWindow?})`：默认在主窗口打开伙伴的对话，Cindy 未在前台时主窗口导航不抢焦点；带 `interactionRef` 时打开该请求所在的任务；其他电脑上的伙伴打开为远程对话。可选布尔 `newWindow` 默认 `false`；传 `true` 表示「优先独立打开」（适合由插件响应用户点击时调用），在桌面端复用独立副窗链路打开该伙伴对话（或 `interactionRef` 指向的委派任务，会显示并可能聚焦副窗）并保持主窗口停留在插件页；宿主没有副窗能力但支持原导航时回退到主窗口导航（会切走插件页），不新增移动端或无头宿主的导航支持；非布尔值返回 `INVALID_PARAMS`。返回 `{opened:true}`。
- `interaction({companionId, interactionRef})`：返回 `{interaction}`，即这条请求在对话卡片上显示的内容（工具输入与手机上一样已脱敏）：
  - `{kind:'question', questions:[{question, header, options:[{label, description}], multiSelect}]}`；
  - `{kind:'permission', action, tool, subject, preview, allowHere}`：`action` 为 `command | file-read | file-write | browser | plugin | tool`，`preview` 是要确认的命令、路径或参数（≤4000 字）；
  - `{kind:'plan', plan, truncated, allowHere}`：计划正文最多 20000 字；
  - `allowHere`：插件能否代用户「允许」。Cindy 自己的确认框能完整显示它时为 true：整条命令（含工作目录）、读取的路径或 ≤1200 字的计划，且不超过 1200 字；浏览器步骤、插件或工具调用要参数短到不被摘要截断。写文件（框里只有位置、没有内容）和更长的请求为 false，界面上请改成「去 Cindy 里允许」（`open`）。拒绝不受影响；
  - `{kind:'other', title}`：只能 `open`。
- `answer({companionId, interactionRef, answer})`（另需 `agent.targets`）：把用户在插件页面里给的回答交给伙伴，返回 `{answered}`。
  - 提问：`{kind:'question', answers:[{choices:[...], text?}]}`，按问题顺序一一对应；`choices` 只能取该问题的选项 `label`（单选最多一个），`text` 是用户自己写的回答；每题至少答一项。
  - 拒绝工具：`{kind:'permission', decision:'deny'}`；对计划提意见或拒绝：`{kind:'plan', decision:'deny', feedback?}`（有 `feedback` 时伙伴按意见修改计划）。这些直接生效。
  - 允许：`{kind:'permission', decision:'allow'}` / `{kind:'plan', decision:'allow'}` 只用于 `allowHere` 为 true 的请求，会弹出 Cindy 自己的确认框，完整显示真实请求；用户在框里点允许才生效，取消时返回 `{answered:false}`。`allowHere` 为 false 时返回 `ALLOW_IN_CINDY`，请用 `open` 让用户在 Cindy 里允许。插件页面画不出、也点不到这个框，不要自己再做一层「确认允许」。同一时间只开一个框，再请求返回 `TASK_BUSY`；框打开期间请求变了或已在别处处理，返回 `TARGET_UNAVAILABLE`。
  - 只能回答 `interaction` 给出的内容，不能改写工具输入，也不能「本会话一直允许」。其他电脑上的伙伴经它的主力电脑作答（需那台电脑在线并开启远程控制）。
  - 回答后请求会从 `interactions` 里消失；用户在 Cindy、手机或其他插件里先处理了，同样消失，插件据此关掉自己的界面。
- `watch()` / `unwatch({subscriptionId})`：每插件一个订阅，再次 `watch` 会替换旧订阅。伙伴活动、新回复和用户阅读后提交的已读变化沿用 `cindy.onHostMessage` 的 `{type:'companions-changed', subscriptionId, seq}` 通知。插件收到后重新 `list` 即可读取 `unread`。其他电脑上伙伴的变化也会通知。每插件最快 1 秒一次，订阅期间另有约 5 秒一次的心跳；纯心跳带 `reason:'heartbeat'`，窗口内若合并了真实变化则不带该字段。插件可把心跳后的读取延后并合并，但仍应保留周期性读取，以便发现漏掉的变化通知。逻辑页关闭、撤权或卸载后订阅自动结束。
- 不存在、已归档、不可见、请求已不在等待，或主力电脑当前连不上的伙伴返回 `TARGET_UNAVAILABLE`；参数或回答不对返回 `INVALID_PARAMS`；要允许确认框显示不全的请求返回 `ALLOW_IN_CINDY`；宿主未就绪返回 `HOST_NOT_READY`。不能发消息、改伙伴设置或停止伙伴；派活请改用 `cindy.targets` 并声明对应权限。

```js
if (typeof cindy.companions?.list === 'function') {
  const seen = new Map();
  const render = async () => {
    const { companions } = await cindy.companions.list();
    for (const c of companions) {
      // A run just finished: fetch its last message once.
      if (c.lastReplyAt && seen.get(c.id) !== c.lastReplyAt) {
        seen.set(c.id, c.lastReplyAt);
        const { reply } = await cindy.companions.reply({ companionId: c.id });
        if (reply) report(c, reply.text);
      }
    }
    draw(companions);
  };
  let heartbeatReconciliation = null;
  const { subscriptionId } = await cindy.companions.watch();
  cindy.onHostMessage(msg => {
    if (msg?.type !== 'companions-changed' || msg.subscriptionId !== subscriptionId) return;
    if (msg.reason === 'heartbeat') {
      if (heartbeatReconciliation === null) heartbeatReconciliation = setTimeout(() => {
        heartbeatReconciliation = null;
        render();
      }, 30_000);
      return;
    }
    if (heartbeatReconciliation !== null) clearTimeout(heartbeatReconciliation);
    heartbeatReconciliation = null;
    render();
  });
  await render();
}

// The owner answers a companion's question in the plugin's page (agent.targets as well).
async function answerFirst(c) {
  const [request] = c.interactions;
  if (!request || request.kind === 'other') return cindy.companions.open({ companionId: c.id, interactionRef: request?.ref });
  const { interaction } = await cindy.companions.interaction({ companionId: c.id, interactionRef: request.ref });
  const answer = interaction.kind === 'question'
    ? { kind: 'question', answers: await askOwner(interaction.questions) }   // your own UI
    : { kind: interaction.kind, decision: await ownerAllows(interaction) ? 'allow' : 'deny' }; // allow opens Cindy's dialog
  const { answered } = await cindy.companions.answer({ companionId: c.id, interactionRef: request.ref, answer });
  return answered;
}
```
