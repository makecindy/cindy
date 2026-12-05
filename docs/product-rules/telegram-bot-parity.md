# 两个 Telegram bot 的能力台账

> **读取时机**：新增或修改任一 Telegram bot 的用户可见行为（命令、消息呈现、收口策略、群行为、权限口径、附件与表情）之前
> **适用路径**：`packages/lizi-im/src/telegram/**`、`apps/desktop/src/main/im/telegram/**`、
> `apps/desktop/src/**/{telegram,Telegram,useTelegram}*`、
> `apps/desktop/src/main/hook-control/**/{dispatcher,session-runner,interactions,backgroundResults,groupWindow,groupHistoryScope,requestLedger,turnObserver,questionPublisher,outbound}*`、
> `apps/desktop/src/main/im/shared/**/{botCommands,turnPresenter,turnRunner,cardBuilders,interactionCardModel,channelToolPolicy,channelToolScope,localFileLinks,inputHandoffChannelNotice,groupHistoryAccess,groupHistorySearch,groupWindowCore,messageHandler,ambientReplyJudge,turnRetryNotice}*`、
> `apps/desktop/src/main/mcp-integrations/**/groupHistoryMcpServer*`、
> `apps/desktop/src/main/hook-control/manager.ts`

共享官方 Bot 群聊署名与群上下文身份标注（仅官方共享 Bot 群聊）：多位成员在同一群中共用同一个官方 Cindy 账号时，本端经 `msg.op` 直发的群聊过程消息、终稿（分片仅末片一次，代码块外空一行斜体 `*— <主人名> 的 Cindy*` / `*— <主人名>'s Cindy*`）、群内提问卡与独立通知只附带清洗后的主人可读名（不带 `@`、不含模型名/设备名、拿不到可读名或为裸数字 ID 时安全降级不署名、防双署名）；私聊与个人独立自建 Bot 一律不加署名。官方飞书 / Lark 群聊本端排版卡片同样在底部附注主人归属（多卡片仅末卡一次）。官方群窗口 `<group_chat_context>` 渲染时区分「自己的 Cindy」（`[Cindy(bot · <主人名> · 你的)]`）与「其他成员的 Cindy」（`[Cindy(bot · <主人名>)]`），兼容 `group.message.author` 可选结构化 `ownerPrincipalId` / `ownerName` 与旧服务端格式，剥离 bot 回复末尾的系统署名噪音，并在尾部说明不同主人的 Cindy 拥有独立会话、权限与记忆。实现见 `packages/lizi-im/src/sharedBotAttribution.ts`、`apps/desktop/src/main/hook-control/{telegramTurnCarrier,feishuTurnCarrier,telegramNoticeOps,groupWindow,dispatcher}.ts` 与 `apps/desktop/src/main/im/shared/groupWindowCore.ts`。

2026-11-13 统一提问：普通中断式与 `delivery: async` 共用 Telegram inline keyboard 卡片。
群里发起的问题留在原群/话题，只接受该轮原提问者点选或引用回复；不转私聊，不允许其他
成员或个人 bot 账号本人代答。单题单选/文字直接提交，多题/多选填好后提交；不预选，不提交
缺少必填项的答案；显式可选项允许留空，按 App 表单一样提交空字符串，不视为撤回。
多题文字回复用「题号: 答案」（如「2: 用中文」），可与按钮选择混合使用。
选项序号先还原为选项文字，再校验枚举和长度。编号回答与引用回答共用 `OK` 提交入口；
单个可选问题也保留提交按钮，允许直接跳过。选项与提交合计超过 24 个按钮时，选项改用
正文完整编号作答，保留提交入口，避免整张卡被 Hook 协议拒绝。
引用活题卡的文字直接进入结构化答题入口，不作为新轮次排队；卡片结束后的普通回复照旧。
两种提问均通过 App 答案入口，保留暂停闸门、约束与双端仲裁。差异只在生命周期：中断式
等待答案，停止/轮次结束/原渠道超时会清题卡；异步问题不阻塞，本轮结束后仍可答，按原
Session 新输入/撤回规则结束。答题结束后同步卡片正文并清按钮。
个人与官方 bot 共用选择模型。官方需双方协商 `telegram-question-ops-v1` + `msg-op-v1`；
旧端沿用旧交互卡，因此官方新效果需要两端都升级并重新握手。异步按钮最长 24 小时，
服务重启/解绑后不会误接受旧按钮。未知发送不重复发卡；官方 notice 编辑回执未知时复用
现有网关同 opId、同帧的有界对账，原连接失效/更换或明确失败立即停手，不另发问题。
权限确认、计划审批与敏感代输入
继续使用原流程；普通问题不承载权限批准或凭证交接。

2026-11-11 私聊身份准入修正：本机传输 `packages/lizi-im/src/telegram/index.ts` 同时服务
「设置 → IM 机器人」与伙伴「消息平台」。两种入口的私聊都必须先验证绑定主人；未过期的非主人私信只会触发
固定拒绝提示（尽力发送，每人 60 秒最多一次），在内容解析、附件下载与 `emitMessage` 前返回，不创建任务、
不进入 Agent。删除伙伴先前使用的 `guestDm` 放行选项；保留群 @ / 回复、群参与设置与逐群 / 话题
路由。这项变更不修改官方 hook 服务端，也不把现有群工具策略描述为文件或记忆隔离。

2026-11-12 控制文案多语言：个人 bot 的命令回执、状态提示、卡片按钮与错误说明不再只有中文，统一随
主人在 Cindy 里选的界面语言（与个人 bot 命令菜单同一口径）；官方 hook 桌面侧发出的控制文案同样随桌面
界面语言，服务端菜单仍按用户的 Telegram 语言。两个 bot 原有的措辞差异逐渠道保留（各自的
`imBot.text.<渠道>.*` key），本次只改语言机制，不改行为；Agent 正文仍随来信语言。

2026-10-31 界面语言扩展：官方 hook 的附件未送达提示支持西语、法语、德语及两种葡语；
附件名称在这些语言中用逗号分隔。既有中日文顿号、英文／韩文逗号及两侧发送流程保持原有行为。

2026-10-31 文言版（繁 `zh-Hant-x-lzh`／简 `zh-Hans-x-lzh`）：附件未送达提示用顿号分隔。
当时 IM 模型轮次只把文言当作错误说明语言、不套用文学形式的做法，已由下条取代。

2026-11-15 默认作答零语言／文风注记：IM 渠道（含公开回帖）不再附加界面语言、特殊文风或
暂停／恢复文风说明，模型正文及错误说明的语言由来信、用户要求与模型决定。此项取代
2026-10-31 对 IM 模型错误说明语言的约束；宿主控制回执、状态提示、附件未送达等固定文案
仍按 2026-11-12 的界面语言规则生成，不受影响。
实现与回归见 [官方 IM session-runner.ts](../../apps/desktop/src/main/hook-control/session-runner.ts) 及
[session-runner.test.ts](../../apps/desktop/src/main/hook-control/__tests__/session-runner.test.ts)，
文风配置见[作答文风与默认提示词](../dev-rules/configuration-and-overrides.md#作答文风与默认提示词)。

官方连接设置的状态徽章按关联可用性展示（2026-11-10）：Telegram / X / 飞书在服务器连接成功但尚未关联时显示「未绑定」，授权中显示「授权中…」；解绑后不继续显示「已连接」或长期保留解除操作结果。已关联且服务器连接正常时才显示「已连接」，网络失败、重连和能力未开放仍保留对应提示。Slack 同样要求有绑定或保留的通讯授权，纯服务器连接不作为已关联依据；通讯授权仍有效时保留连接状态，缺少应用安装时明确显示「待安装 App」，不显示为授权中。Telegram / X / 飞书收到服务端的解绑确认后关闭本渠道 WSS、保存停用状态，开关随之关闭；再次开启时才重新建连并关联，旧连接回调不能影响新关联。重新握手确认原绑定已消失时也释放连接。Slack 单工作区沿用已有自动下线；多工作区主动删除最后一项关联时，等待权威快照／通讯删除回执后释放连接，有其他 Bot 绑定、保留的通讯授权（含显式关闭）或正在进行的授权／安装流程时继续保留。释放复用现有 transport dispose，取消心跳与重连；无需新增服务端配置，不改消息收发或任务补发策略。

Cindy 有两个 Telegram bot，用户看到的是同一个产品：

- **官方 bot**——服务端 `telegram-hook-server` 持有 Telegram 连接，桌面端通过
  device-link 帧（`turn.progress` / `turn.end` / `msg.op`）驱动它。桌面侧那一半在
  `apps/desktop/src/main/hook-control/**`。
- **个人 bot**——桌面端自己持有 Telegram 连接（`packages/lizi-im/src/telegram/**`），
  在进程内渲染，状态落本地库。业务侧在 `apps/desktop/src/main/im/**`。

两者是**两套架构**，不是同一份代码的两个开关。所以"统一"不等于"让两条代码路径长得
一样"，而是：**能同源的同源；不能同源的，差异必须写在这张表里、有裁决、有理由。**

2026-10-28 入站引用：个人 bot 的 `telegram/messageText.ts` 与官方服务端同名投影按
`quote.text` → 原消息 `text` / `caption` / `rich_message.blocks` 提取可见正文；群窗口也
读取富文本块；列表保留勾选状态，表格保留空列及合并行列占位。遍历预算与文字上限分开，
允许官方上限内的 500 个块和 16 层格式包装，异常深度与处理量仍有界。
引用关系独立于正文：原消息无可读文字时仍携带原消息 ID 和缺失说明，
个人侧已识别的纯附件继续使用类型占位；受保护原消息仍不导出。原消息 ID 与触发消息
ID 分开保存。官方在入队前组装引用，沿用既有任务持久化恢复；普通群窗口中继仍只送在线
桌面。两仓分别维护投影与回归测试，客户端升级不能代替官方服务端部署。

个人 bot 的无说明非文字块统一投影类型占位（文件、图片、音频、视频、动画、语音、地图、
分隔线）；仅文件类媒体允许附加可见文件名，地图不输出坐标等字段。嵌套块与引用、群历史
共用判据；这些占位仅描述消息内容，不代表附件已提供。
嵌套富媒体的字节下载尚未接入，附件仍沿用现有顶层路径。官方同名文字投影需独立
同步这部分占位，不能因客户端支持就声称官方服务端也已支持。

2026-10-17 群触发与空回复：默认召唤模式下，仅提到显示名（包括句首的「Cindy 赞助」）
不触发。个人 bot 保留显式 `@显示名` 的兼容入口；平台提及、回复 bot、命令及用户主动
在个人或伙伴自建 bot 开启的全响应模式沿用原有规则。官方共享 bot 的普通群消息只进群窗口，只有明确召唤才启动任务，历史全响应配置不生效。Telegram 成功轮次没有正文和附件时不补发「空回复」或
「本轮无文本输出」，已有过程消息尽力撤回；仅有附件的结果正常发送。
个人侧由 `im/shared/turnRunner.ts` 与 `telegram/streamingText.ts` 兑现；官方侧需配套
`telegram-hook-server` 空结果收口修复，客户端升级不能代替服务端部署。

额度说明的调用边界：IM 入口须显式传入 `surface` 才启用 bot 恢复指引；定时任务运行记录、
通知与旁路转播未传入口时保留原有错误映射。个人渠道的 `/model` 指引只用于支持富卡的
输出（包括个人 Telegram）；钉钉、企业微信等纯文本输出指向在 Cindy 中打开当前任务换
供应商或模型，再回原渠道重发，不把仅影响以后新任务的默认配置当成当前任务的恢复方式。

2026-09-09 多账号路由补充：官方 bot 的 hook 新任务入口保留目录／草稿中明确选中的
供应商连接；该连接失效时走既有失败提示，不改用另一账号的同名模型。
未指定连接仍解析默认来源。本项只调整官方 hook（及共用该入口的渠道），
个人 bot 的独立默认配置与恢复策略不在此处改写。

2026-10-13 目录来源判定边界（#5912）：目录来源只在与目录模型成对选择时才算「明确选中」。
目录模型为空（继承 IM 默认）时，账号可用、未停用、但目录里根本不提供继承模型的残留来源
按未指定连接忽略，按 IM 默认来源路由并记 warn。显式来源失效——账号断开／停用，或提供该
模型但模型／运行路径被停用、退役——仍走失败提示、不换账号；路由不可用的错误附「设置 → IM
机器人」重新选择模型的指引，失败原因写入主日志。服务端快照（主动推送与重连镜像）改动某目录
的 Agent 或模型时，同键的配对来源一并清除；多个 Slack team 共用的 null-team 兜底来源不因
单个 team 改路由被清，以免其它 team 静默改走默认来源。
云实例授权窗口：官方 Telegram、Slack、X、飞书在云实例中使用专用 Chromium 授权窗口，绑定完成、取消或过期
（最长 15 分钟）后回收；回收不撤销绑定，也不关闭用户另外打开的页面。普通 Desktop 仍用系统浏览器
（`main/instance-runtime/hook-authorization-windows.ts`）。

> 这张表存在的理由与 `botCommands.ts` 注册表一样：把「散落两个仓、谁也不知道差在哪」
> 变成「表里显式登记」。**新增或修改任一 bot 的用户可见行为时，必须同步更新本表对应
> 行**；差异可以有，但不能没人说得清。
>
> 写这张表时的教训：**不要读模块注释就下结论，要读那条路径最后真正交出去的是什么。**
> 初版据此把「终稿保留过程区」写成了两侧差异，实际两侧**成功收口**时都只交正文。
> （失败收口两侧确有差异——个人侧留「过程区 + 正文 + 错误」，官方侧走独立错误字段，
> 见第二节末行。成功与失败必须分开看。）

2026-10-09 任务图片持久化：官方 hook 与个人文本渠道均复用 Desktop
`cindy-media/taskImageDelivery.ts` 的任务范围导入（工作目录及可验证的 Claude scratchpad），
把普通 Markdown 本地图片与错误的 hostless `xdt-image:///` 引用保存为受管媒体。
解析由 `taskImageMarkdown.ts` 同源提供，代码示例不会作为图片发送。
导入后仍各走现有上传器和数量/大小限制；官方扫描本轮引用，个人文本渠道扫描 presenter 正文，
收集不等于送达，失败保留说明与附件不完整提示。2026-10-27 起渠道出站导入接受本机任意路径的
普通图片（不再限于工作目录与 scratchpad），个人卡片渠道（含个人 Telegram）也先把本地图片改写为
受管引用再原位上传，失败只留说明；官方未送达提示按界面语言点名附件。两侧当前会话发图都走回复里的
图片引用，发送工具不用于当前会话发图。所有已落库 assistant 图片仍走共享持久化入口。
官方普通轮次与续跑轮次的输出上限错误保留部分正文时，也经过同一附件收集入口：
可读图片随错误结果附带，失败图片去掉本地目标地址并保留说明；其它错误仍不保留正文。
2026-11-03 起两侧补齐两个漏图口径（群里 Codex 生成的设计稿只发出了文字）：Codex 原生生成图
落库后在本轮 `done` 之前作为普通工具结果交给两套 bot 的订阅方（`Session.holdEventStream`，
见 `media-storage-and-protocols.md`），所以和其它工具产出的托管图片一样，正文不引用也会回传；
目标含裸空格的本机图片（`Application Support` 一类目录）由共用解析器补认后照常导入发送，
不再把原始路径当文字发出去。

判定口径三档：

| 档 | 含义 |
|---|---|
| **同源** | 字面上同一份代码/同一份数据在两侧生效，不可能漂移 |
| **有意不同** | 已经裁决过的差异，**不要去"统一"它**，动它要先推翻裁决 |
| **缺口** | 该有而没有，或两边各写一套。这一列是待办 |

---

## 一、已同源

官方与个人 bot 的 IM 轮次都通过 `SendOrigin.surface = 'im'` 标记成功回复的查看入口；
App 完成未读与提醒统一由 `renderer/hooks/useSessionRunningStatus.ts` 和
`main/agent-island/service.ts` 静默处理，后者也负责手机／远程状态。消息历史、错误、
待确认提示及先前已有未读保留；同一任务由 App 发起的后续轮次恢复正常完成提醒。
来源分别由 `hook-control/session-runner.ts` 与 `im/shared/turnRunner.ts` 在发送时标记，
不改变两侧既有工具授权或 Telegram 消息呈现规则。

> **这一节只放两侧真的跑同一份代码/同一份数据的东西。** 一旦列进来，维护者就会跳过
> 双路核对——所以「个人侧独有」「官方侧独有」的能力不能放这里，哪怕它在共享目录下。
>
> 还要写清同源的**是哪一段**，并且**指到真正干活的那个文件**。群历史检索被拆成三行
> 就是这个原因：真正跑查询的是 `groupHistorySearch.ts`、管这一轮能不能查的是
> `groupHistoryAccess.ts`、把两者串起来的是 MCP 入口——只写一个模块名会把维护者引到
> 只负责权限租约的那一半，漏查真正的检索实现。而「这一轮有没有权限查、能查多大范围」
> 那一步两侧各写各的，私聊上给出的答案还不同（第四节 2e）。

| 能力 | 单一真相源 | 共享到什么程度 |
|---|---|---|
| 子代理输出隔离 | `im/shared/agentEventScope.ts` + `maker-core/agents/claude-code/translator.ts` | 官方 `hook-control/turnObserver` 与个人 `im/shared/turnRunner` 在消费实时事件前过滤带 `agentMeta.parentUuid` 的子代理事件。内部正文、工具/思考、媒体旁路和终态不进入主任务的 IM 回帖，也不影响主任务收口；个人侧自动任务转播同样适用。Claude translator 为子代理工具结果保留归属，主代理流式事件不继承子代理元数据；主任务正文统计和最后消息的实质内容判定只消费主代理，子代理完整消息与流式增量都不阻断主任务 result 截断补发，也不覆盖 silent-stop 判定。整轮失败即使由子代理 API 错误引起，仍按主任务失败收口。主代理主动引用的成果正常发送，桌面完整记录不变。 |
| 普通工具权限的多处确认 | `maker-ipc/interactionRouter.ts` + `sharedPermission.ts` | IM 与 Cindy 共用一个决定，首次有效回答生效，桌面/手机与渠道同步收口。来源正文由 `im/shared/interactionSource.ts` 构造；个人富卡与官方 Hook 分别负责各自载体更新。远程执行器补弹的普通确认卡只提供单次允许和拒绝。供应商分享的本机凭证确认卡共用 `interactionCardModel.ts` 回传当前任务的凭证授权标记；个人卡片点击从 pending 保存的原请求恢复作用域，不转换成通用工具允许规则。未来渠道复用同一注册接口，详见 [共享合同](im-permission-confirmation.md)。 |
| 代输入指引（2026-10-13） | `im/shared/inputHandoffChannelNotice.ts` | 任务开出代输入卡时，在驱动该任务的聊天里发**一行固定文字**「🔐 需要你帮忙输入：<任务名> · 在 Cindy 中打开」，每个请求一次。个人 bot 由 `turnRunner` 在 `beforeProviderStart` 绑定 `im.sendText`；官方 bot 由 `session-runner` 绑定与运行时回收提示同一条独立发送（`onRuntimeRecovery`，需协商 `msg-op-v1`，未协商时不发）。卡片、界面内容与主人填写的值**两侧都不进 Telegram**——这是有意的产品边界（值只走 Cindy 加密通道），不是缺口。详见 [代输入](input-handoff.md)。 |
| 远程与分享供应商的新任务路由 | `im/remoteProviderRoute.ts` + `im/shared/openChannelSession.ts` | 两侧均可在 Cindy 的 bot 模型设置选择同账号其他电脑或分享供应商，按授权目录校验并保存 `agentDeviceId`；新建、`/new` 与冷恢复沿用该执行位置，所选位置不可用时不回落本机。个人渠道默认与官方工作目录默认仍各自保存。详见 [供应商分享 §5.2](provider-sharing.md#52-供应商设置)。 |
| 本机模型列表的开关就绪 | `maker-host/model-visibility-mirror.ts` | 个人 `/model` 与官方 `listAgentModels` 的本机目录均等待当前账号配置同步；超时返回错误，不把未同步当成全部关闭或回退出厂开关。个人分享任务的 `/model` 读取分享方授权目录，不套用本机同名供应商的开关。 |
| 过程区与正文的**文本合成** | `im/shared/turnPresenter.ts` + `turnActivity.ts` | 过程区怎么排（工具步骤、思考步骤、耗时行）、过程区与正文怎么拼（`composeProgressView`）。耗时行末尾的当前 `N tok/s` 同源：两侧（含个人侧自动任务转播）都只经 `applyStatusTokenRate` 读 `status` 事件的 `tokenSpeed`（与桌面运行状态栏同一份读数）——新宿主按测量来源取最近有效读数，每次状态更新按原采样时间判断 60 秒有效期；旧宿主的占位帧与 0 读数保留上一个值、`generationReliable === false` 隐藏、只随 ticker 带出不单独刷帧；凡把过程区冻结进终稿的收口（个人侧终止错误、转播收口）都经 `clearRunningIndicators` 与重试说明一起清掉。**正文累积不算**——见第三节：`createTurnPresenter` 按 `mode` 实例化两个独立引擎，累积、消息投影、`finalText()` 判据都不同，改一个引擎不影响另一个 |
| 运行中**过程消息**的生命周期、渲染与出站失败判据（官方需双方协商 `telegram-progress-ops-v1`） | `packages/lizi-im/src/telegram/streamingText.ts`（`startTelegramProgressCarrier` 与个人 `startTelegramStreaming` 是同一个 handle 类）+ `progressFrame.ts` + `outboundPolicy.ts` + `markdown.ts` 的 `markdownToTelegramHtml` | 惰性占位、1.5s 尾沿节流、首帧 send 后续 edit、单帧上限 `TELEGRAM_PROGRESS_FRAME_MAX_CHARS = 3800`（源 markdown 字符数；官方 presenter 的 `PresenterPolicy.intermediateMaxRenderedChars` 默认值也取它）、NO_REPLY 及其前缀不落地、HTML 被拒（400）回落纯文本、`message is not modified` 视为成功、429 按 `retry_after` 全长退避后重试一次——两侧跑同一份代码。**传输不同**：个人走 Bot API（`index.ts` 的 `callSend` / `sendRenderedChunk` / `editHtml`），官方走 msg.op（`hook-control/telegramTurnCarrier.ts` 只实现 `TelegramStreamingDeps` 的 msg.op 版，并经 `telegramMsgOp.ts` 把 `msg.op.result` 的 `channelErrorCode` / `error` / `retryAfterMs` 映射成同形错误）；服务端只执行，不做转换与回落。未协商时官方仍由服务端渲染 `turn.progress`，本行对官方不成立 |
| 成功终稿的**收口**（官方需双方协商 `telegram-final-ops-v1`） | `packages/lizi-im/src/telegram/streamingText.ts` 的 finalize（官方经 `startTelegramTurnCarrier`，与进度消息同一个 handle）+ `chunk.ts` | Rich 新发 → 明确 4xx 回落 HTML → HTML 400 回落纯文本、按 `chunkTelegramSource` 分段、终稿落地后才尽力删过程消息——两侧同一份代码。群窗口回流同样只记录终稿、不记录临时过程载体（官方由服务端按 `purpose: 'turn-final'` 登记，个人由 `sendFinalChunk` / `sendRichFinal` 记回流而过程 `send` 不记）。官方另有两处传输差异：终稿段经 `purpose: 'turn-final'` 登记（服务端据此写 route、在 `turn.end` 确认后提升续跑锚点、做群中继）；私聊首段挂完成特效（第三节「终稿特效」）。**只覆盖普通成功、不带附件的轮次**：失败 / 取消 / 续跑轮 / 正文恰为 NO_REPLY（ambient 判定在服务端）/ 带附件 / 私聊草稿模式都仍由服务端按 `turn.end` 发布。带附件不走本端：桌面持久出箱只存终态文本（附件字节不进 JSON 持久化），本端逐段上传附件期间退出或崩溃时，重启重放的兜底帧没有附件、服务端接管后附件会丢，所以整轮随 `turn.end` 交给服务端（与旧路径相同）。终稿必达不降级：发布前 `turn.end` 先进桌面持久出箱，没有完整确认就以 `clientFinal.complete=false` 交回服务端重发（第四节第 3 行） |
| 终态模型过载错误的用户说明 | `im/shared/turnRetryNotice.ts` 的 `terminalErrorText` | 个人与官方 Telegram 终态失败说明共用映射；当输入已带 `reason: 'UPSTREAM_OVERLOADED'` 时，显示既有本地化的模型服务繁忙与手动重发说明。该 reason 在此只用于呈现，不新增自动重试或恢复判据；其它错误沿用原映射。 |
| 执行中交互卡的**渲染与按钮排布**（官方需双方协商 `telegram-card-ops-v1`） | `packages/lizi-im/src/telegram/components.ts` 的 `layoutTelegramCard` + `cardLayout.ts` | 粗体标题 + markdown 正文 → HTML、正文上限 3800（`capRenderedText` 安全截断）、label ≤12 字两两并排——两侧同一份。**回调编码不同**：个人编成内存 ref token（`buildCardPayload`），官方由服务端铸 callback_data 并照旧回 `interaction.decision`（`hook-control/telegramCardOps.ts`）。卡片的**语义层**（选项、按钮文案来源、权限入参摘要）仍各自一份，见第三节「交互卡的语义与文案」。群里的卡改投 owner 私聊及其来源说明仍由服务端按现行规则决定。op 被明确拒绝时回落 `interaction.request`（服务端渲染） |
| 官方 bot 的**命令菜单**（需双方协商 `telegram-commands-v1`） | `apps/desktop/src/main/im/shared/botCommands.ts` 的 `buildOfficialBotCommandMenus` | 官方菜单的命令集合、顺序、文案都取注册表（与个人菜单同一份 i18n key），desktop 按 en（默认）/ zh / ja / ko 各渲染一份经 `provider.commands.set` 下发，服务端只执行 `setMyCommands`，且只管理默认菜单与 zh / ja / ko（每次全量重写，缺席的语言写空，其它语言码含显式 `en` 一律忽略）；菜单只存服务端内存、不落库：desktop 每次握手都重发，服务端重启后到桌面重连前（以及设备离线期间）用服务端默认菜单。**语言口径沿用两侧既有差异**：官方按用户的 Telegram 语言，个人按桌面端语言。**命令分发不在这一行**：官方命令仍由服务端收入站并分发（1c 的别名差异照旧）。未协商时服务端用自己的 `TELEGRAM_COMMANDS` |
| 渠道 `/stop` 的**明确停止** | `maker-ipc/register.ts` 的 `stopSessionTurnExplicitly` | 个人 IM 的 `/stop` / `!stop`（含微信，`im/shared/turnRunner.ts` 的 `stopActiveTurn`）与官方 hook 的 `task.cancel`（`hook-control/dispatcher.ts`，经 `stopSessionExplicitly` 注入）都走桌面 Stop 同一套清理：撤自动续跑与退避簿记、取消上下文溢出恢复、暂停 Goal、停输入队列并中止当前一轮。2026-10 之前两侧各少几步（个人不暂停 Goal、官方连自动续跑都不撤）。渠道侧只保留各自的排队收口（个人清 `sendQueue`，官方回 `turn.end(cancelled)`）。账号切换时的中止不是用户喊停，仍是普通 abort |
| 新任务的**模型准入** | `im/shared/openChannelSession.ts` → `localDb/sessionOpening.ts` 的 `openSession` | 两侧（及共用 `sessionRepo` 的全部个人 IM 渠道）新建任务时都经桌面新建任务同一套准入：模型 / 来源 / 推理强度 / Fast 不被支持就拒绝建任务，不自动换模型；准入可能规范化来源与推理强度。**默认配置从哪读仍是有意不同**（第三节），这里只统一「读出来之后怎么校验」；官方 hook 进准入前对残留目录来源的取舍见文首 2026-10-13 条。复用 / 接管 / 复活既有任务不经过准入。自动选号使用执行电脑的当前登录与模型，含经 `maker:provider:list` 读取的跨电脑官方 Hook。历史清单只供本机模型选择器展示 |
| **额度类失败说明**（花费上限 / 配额 / 余额 / 套餐用量） | `im/shared/turnRetryNotice.ts` 的 `quotaFailureNotice` + `sessionProviderLabel.ts` | 入站消息失败时显示当前 bot（官方 / 个人，个人 Telegram 附 bot 名）、任务名和短 ID、实际模型与供应商。只给当前任务的恢复动作：个人富卡渠道用 `/model`，官方与纯文本渠道在 Cindy 当前任务里换模型后回原渠道重发；花费上限另提示联系工作区管理员。不附上游长原文，不夹带新任务默认设置教程，不自动换供应商。同一订阅来源内部的账号换号遵循[订阅账号规则](subscription-account-pools.md)：两侧冷启动与恢复后均使用换号后的持久来源，旧连接 ID 归并到 OpenAI 不属于改选其他供应商。判据仍与桌面错误横幅共用；官方主日志归类 `provider-quota-exhausted` |
| 群历史**检索实现** | `im/shared/groupHistorySearch.ts` | 真正执行查询的就是这一份：FTS（`hook_group_messages_fts` 的 MATCH）+ 中文 LIKE 兜底，**lane 条件写在 SQL 里**（MATCH 与 LIKE 用完全相同的 lane 条件，调用方没法先全局搜再事后过滤），加上结果映射（snippet / score / source）与上限（默认 8 条、最多 20 条、query 256 字）。两侧共用 |
| 群历史检索的**逐 turn 授权租约** | `im/shared/groupHistoryAccess.ts` | 租约机制共用：`beginGroupHistoryAccess` 在 provider 真正开始这一轮之前登记作用域，终态 / 重排 / 失败时释放；`sessionInstanceId` 挡住「同一业务 session 重建后，旧 MCP 请求借用新实例权限」。**但产生 scope 的那一步各写各的**——个人是 `im/telegram/adapter.ts` 的 `groupHistoryAccessFor`，官方是 `hook-control/groupHistoryScope.ts` 的 `groupHistoryAccessForExternalKey`；群轮次两侧同为 lane-only，**私聊上给的不一样**，见第四节 2e。完整调用链：MCP 入口 `mcp-integrations/groupHistoryMcpServer.ts` 先 `readGroupHistoryAccess` 拿租约（拿不到直接 `NO_ACTIVE_TELEGRAM_SCOPE` 拒绝），再 `resolveTargetLane(scope, lane)` 定位，最后才调 `searchGroupHistory` |
| 交互卡的**语义层**（`ask_user_question` / `plan_review` / 权限确认） | `im/shared/interactionCardModel.ts` | 选项集与决策模型两侧真跑同一份：至多 6 个选项（`MAX_OPTIONS`）、multiSelect 降级单选、只渲染第一问、plan 正文截断 1500（`MAX_PLAN_LEN`）、按钮文案的**产品级**上限 30（`BTN_LABEL_MAX`）、无选项降级时唯一按钮「继续」，以及 buttonId → 决策对象的构造与 header/body 拆分。**2026-08-19 起该模块另有一份全量视图**（顶层 `questions` 数组 + `needsAskMultiCard` 判定），只被支持卡片原地更新（`updateInteractiveCard`）的个人 IM 渠道消费——目前**仅飞书个人 bot**（`ui.cards.ask.multi` 打勾卡，多题/真多选，见 `cardBuilders.buildAskMultiCard`）；**本表对照的两个 Telegram bot 都不消费它**，上列 v1 规则对两侧与未提供 multi 文案的渠道仍逐字成立，看到飞书行为不同不要当漂移报官方那条链路由 `hook-control/interactions.ts` 直接 import 本模块（对 `@cindy/maker-core` 刻意只做 type-only 依赖，免得 hook 链路在运行期加载整个 barrel）。**渲染不在这里**——按钮文案来源、标题格式、省略号样式、尺寸上限都是各自渲染侧的事，见第三节 |
| **计划对账注入**（plan reconcile） | `maker-ipc/planReconcile.ts`（`summarizeOpenPlan` + `buildPlanReconcileNote`） | 两侧在真实用户轮次发送前查询未收口计划并前置对账说明。官方侧：`hook-control/session-runner.ts`（仅 `req.source?.im` 存在时注入,自动派发不注入）；个人侧：`im/shared/turnRunner.ts`。两侧共用同一份查询与文案构造,差异仅在"什么算普通用户轮次"的判定各走各的来源分类 |
| Pi 管理命令的**共享 Host 服务与回执**（入口有意不同） | `packages/maker-core/src/agents/pi/index.ts` 的 `routeManagedPackageCommand` / `piManagedPackageVisibleReceipt`，授权落点为 `maker-host/pi-managed-package-mutation.ts` | 三种来源的授权语义必须分开：个人 bot 由 `im/shared/turnRunner.ts` 把 adapter 的 `item.text` 作为 authenticated IM 原文交给 `routeManagedPackageCommand`，共享渠道策略识别 `cindy_pi_command` / `cindy_pi_extension` 的原生 argv、旧 action/source 及包装调用：安装/更新/移除要求确认，明确只读的 list/version/help 不增加强确认（不作永久拒绝）。精确命令先检查本轮渠道 `forceConfirmToolCall`：要求强确认或检查异常时回到既有工具确认路径，不凭 IM 来源绕过主人批准；无强确认时使用 `authenticated-im-command` 直接执行，包括 `install/remove/uninstall`、单包 `update`、`update` / `--self` / `--all` / `--extensions`，以及 `list`、`--version`、`--help` 等已适配查询（完整语法见 `docs/dev-rules/pi-managed-commands.md`）；官方 bot 由 `hook-control/session-runner.ts` 优先保留服务端 `source.userText`（旧服务端才回退已装饰 prompt），但其 Main-owned origin 明确是 `hook`，**不得**伪装成 `local-desktop-command`，上述管理命令及查询均不直执行，而是交给模型，调用 `cindy_pi_command`（兼容别名 `cindy_pi_extension`）时走既有统一工具授权路径（`confirmed-tool-call`）。Full Access 沿通用免询问规则，Ask/Auto 与渠道强制确认沿原策略；工具获准后不追加 Pi 专属审批。自然语言请求同样走工具路径，不等同精确用户命令授权。Main-owned Desktop direct 是独立于两个 Telegram bot 的可信本机入口，只有它使用 `local-desktop-command` 直接执行。三条路径最终复用同一 Host 服务；包操作共用相对路径解析与受管 store，内核/批量更新及查询执行类型化原生命令，均输出有界回执。内核及批量命令不走单包退休回调，内核更新保留活跃任务、新启动的根 Pi 任务采用更新后的路径；已有任务的子代理仍继承根任务启动时的二进制路径；下述单包收敛语义不延伸到内核/批量更新。Pi 原生命令结果是 mutation 真源；安装只有在最终包已启用时才报成功，更新保留此前明确启用／停用状态，设置页启停写入同一个 store，移除以原生命令成功为准；失败回执只携带稳定、脱敏、可恢复的分类，不暴露宿主路径或原始命令输出。安装／更新／启停／移除提交后，已发布及正在启动、且 metadata 满足 `!remoteHostId && !reviewMode` 的**本机普通 Pi runtime**都会收敛；这包含由 device-link／mobile 控制端在被控 Desktop 上启动的本机任务。带 `remoteHostId` 的 remote／SSH runtime、Review runtime 与非 Pi runtime 不受影响。Maker 中仅登记而尚未开始关闭的内部包退役，可由显式切换／关闭接管原因；实际关闭开始后原因固定。个人 bot 的 `turnRunner` 继续用准确实例及 `agent-switch` 原因保护待发队列，不放宽用户关闭的清理行为。兼容分析只作设置详情内的非阻断提示，不能改判 Pi 原生成功。延迟退役在成功终态后失败时，恢复回执按原实例及发起 generation 独立投递：个人 bot 用既有文本发送接口；官方 Telegram 在双方已协商 `msg-op-v1` 时向原 externalKey 发独立 `send`，只将 `msg.op.result` 成功视为送达，不重发原 turn.end、不派发新 prompt。换账号／目录撤权／实例替换后不向新归属投递；官方通知回执等待最多 10 秒，不自动重试未知结果。旧 hook、官方 Slack／X 尚无本路径支持的独立出站能力，及断线／拒收／超时的渠道通知仍未保证送达，Desktop 恢复回执继续保留；不把此限制写成全渠道已修。消息最终落在 Telegram 的载体形态继续遵守第二节既有生命周期差异 |
| 群消息本地库的**保留策略** | `im/shared/groupWindowCore.ts` | 上限数值（每命名空间 1 GiB 正文与图片标识字节 + 500 万行安全阀）、回收低水位（0.9）与回收实现都在这一处；两侧把同一份 `DEFAULT_GROUP_WINDOW_RETENTION` 传进同一个 `recordGroupWindowEntry`。**额度靠 provider 命名空间隔离**：官方 `telegram:<principalId>`、个人 `telegram-personal:<botId>`，统计与回收都按 provider 过滤，两个账号各算各的、消息不串。一个边界要记住：两侧各持有一份 `{ ...DEFAULT }` **可变副本**（为的是测试能用小阈值把回收逼出来），所以共享的是"模块初始化时的那组数字"，运行期改一侧不会传导到另一侧 |
| **上游过载 / 限流自动重试进度** | `im/shared/turnRetryNotice.ts`（`turnRetryNotice`） | 非终止 error 翻成渠道进度的**文案与判定**两侧真跑这一份：只认过载（`(auto-retry N/M)` + `upstream-overload` / 529）、终态 429 外层重投、以及 Auto 档审阅器不可用。Pi / Claude / Codex 过载重试都走「模型服务繁忙，正在自动重试（N/M）」；其它非终止 error（普通 5xx、未分类供应商抖动）保持静默。个人侧 `turnRunner`、官方侧 `turnPresenter` 都读这一份。**载体怎么发**不在这里——个人是过程消息原地编辑；官方私聊默认普通进度消息，开启 `TELEGRAM_DM_DRAFT_ENABLED` 时使用草稿，见第三节 |
| **工具循环、输出上限、空响应与音频输入不可用终态的渠道文案** | `im/shared/turnRetryNotice.ts`（`terminalErrorText`） | `reason=tool_use_loop_detected` 的终态事件统一按受限 `toolLoop` 生成渠道可读说明；`reason=output-limit` 共用「回复可能不完整，可发送下一条消息继续」提示；个人侧 `turnRunner` 与官方侧 `hook-control/turnObserver` 都复用这份映射，原始 `loopHint` / `missing_required_field` 等内部分类只留在本地错误上下文，不外发。 `reason=silent-stop-exhausted` 无论保护条件或派发结果均使用中性的「检测到空响应，自动续跑已暂停」；有界 `silentStopFailureCause` 留在错误详情与诊断，不据此声称连续空响应。上游返回 `Audio input is not supported for this request` 或 `Audio input is not available`（纯文本或 JSON 错误体）时，共用本地化说明「当前模型连接无法直接读取音频」，并提示让 Cindy 先把音频转成文字再继续；不自动转写，其它未支持参数仍保留原错误。回归见 [`turnRetryNotice.test.ts`](../../apps/desktop/src/main/im/shared/__tests__/turnRetryNotice.test.ts)。 |
| **Auto 审阅的引用证据**（用户本条回复／引用的消息、附件数与本轮只读附件文件） | 投影与上限：`packages/maker-shared/src/autoReviewIntent.ts` 的 `projectAutoReviewUserReferences`；两侧映射：`im/shared/autoReviewReferences.ts` | 两侧都把宿主盖章的引用事实放进 `MAIN_OWNED_SEND_CONTEXT.autoReviewReferences`，由 maker-core 挂到当前消息的审阅意图上，审阅器以独立低信任块呈现，不算用户原话、不构成授权；同时把本轮宿主实际送达的受管附件精确文件路径（仅 `cindy-media/blobs/*`、`im-attachments/*`、`hook-attachments/*` 下的文件，不含目录根，跨机 wire 剥离且不接受远端传入）作为 `readOnlyAttachmentFiles` 放入 `<review_input>`，避免审阅器把读取当前群视频／附件误判为访问私有应用数据。**数据来源各不相同**：个人只取 adapter 的 `prepareAgentTurnText` 实际交给模型的回复投影（`replyContext`；飞书不再经辅助模型删除引用；模型没看到的回复审阅器也看不到），附件数取本条附件（`im/shared/turnRunner.ts`，纯图引用为「[图片]」占位），精确只读路径含 `attachments` 与本轮群上下文补齐的 `contextAttachments`；官方由 `hook-control/dispatcher.ts` 在展示截短（最多保留最近 50 条，保留有界附件状态）之前从服务端原始 `source.threadContext` 取回复目标（触发消息带 `replyToMessageId` 时按它找父消息、找不到不猜，否则取排除当前请求后的最后一条），连同实际送达附件数及本地受管路径（含官方群上下文近期补齐的 `contextImages`）交给 `hook-control/session-runner.ts`。配套服务端修复后，无可读正文也下发原消息 ID 与缺失占位；附件仍不区分自带与引用，数量只反映本条实际提供的附件（生产是否部署需单独核验） |
| 正文里**本机文件链接**的出站投影 | `im/shared/localFileLinks.ts` 的 `unlinkLocalFileLinks` | 对方打不开这台电脑上的文件，Telegram 还会把 `[说明](</绝对路径>)` 原样显示出来。两侧出站前都只保留链接文字：个人 bot 在 `im/shared/turnRunner.ts` 的 `composeOutboundBody`（过程消息与终稿共用），官方 bot 在 `hook-control/session-runner.ts` 的 `collectOutboundForFinalText`（只投影正文，附件引用扫描照旧）。判据按 Markdown 语法树：没有 URL scheme（绝对／相对路径、`#锚点`）或 `file:` 的链接与其定义行去掉，图片、`xdt-file://`、`cindy-media://` 与网址原样留给各自的投递；代码示例不动 |

官方成功终稿的客户端发布有 **120 秒交接期限**（2026-10-27）：从 `publishFinal`
开始计时，包含在途进度、终稿分段与过程消息清理。期限内沿用共享发送判据；超时关闭
该轮载体、取消退避，返回 `clientFinal.complete=false`，完整正文经既有 `turn.end`
出箱交回服务端，释放同任务队列。不会截短 `retry_after` 后继续由旧载体重发，也不重新
调用模型；实际送达仍取决于服务端与 Telegram 状态。限流给出的等待（在途进度或终稿段，
渠道 429 与服务端自判 `RATE_LIMITED` 同样）本身就越过期限时不把期限等满，立即按同一方式
交回（2026-12-03）；期限内等得完的退避仍由本端等完后重试。个人 bot 没有服务端出箱，不套用
此期限。实现与回归：`hook-control/telegramTurnCarrier.ts`、
`__tests__/telegramTurnCarrier.test.ts`、`__tests__/dispatcher.test.ts`。

### 放在共享目录、但**只有一侧消费**的

| 东西 | 实际情况 |
|---|---|
| `im/shared/channelToolPolicy.ts` 的 `channelForceConfirmToolCall` | 只被个人 Telegram / 微信 / 钉钉的权限策略引用。**官方 bot 不挂**——见第三节的裁决。放在 `shared/` 下是因为个人侧三个渠道共用，不代表两个 bot 共用 |
| `packages/lizi-im/src/telegram/presentationCapabilities.ts` | 只导出并由**个人 driver** 消费 `TELEGRAM_PERSONAL_CAPABILITIES`，没有官方 bot 共用的契约数据。它的作用是把车道差异写在一处，不是让两侧取同一份值。官方侧同名策略在另一个仓各写一套——具体到链接预览见第四节 2c |
| `packages/lizi-im/src/discord/chunk.ts` 的长消息分段 | 个人 Telegram、Discord、企业微信复用：优先换行、超长单行优先空格，硬切保留 UTF-16 代理对，代码围栏跨段闭合/重开。企业微信长回复用每 UTF-16 单元至多 3 字节的保守预算守住 18 KiB；短回复保留原样。官方 Telegram 协商 `telegram-final-ops-v1` 后由客户端发布的终稿经 `chunkTelegramSource`（内部即本函数）同样复用；未协商或交回服务端发布时，服务端独立实现围栏与 HTML 长度预算，不因个人侧修改而改变。 |
| `PresenterPolicy.intermediateMaxRenderedChars`（长度上限） | **只有官方那条路消费**（`createProgressEmitter`），但默认值与个人 `streamingText` 的停止编辑阈值已是同一个常量 `TELEGRAM_PROGRESS_FRAME_MAX_CHARS`（`@cindy/im` 的 `progressFrame.ts`）。改那个常量两侧一起变；只在调用方传自定义 `policy` 时才会分叉（生产没有这样传） |
| `PresenterPolicy.intermediateThrottleMs`（节流间隔） | 个人路径是**双层节流**：`turnRunner` 的 `CARD_PATCH_THROTTLE_MS` 确实读共享值，但真正出站的 `streamingText.ts` 还有一份写死的 `TELEGRAM_UPDATE_THROTTLE_MS = 1500`（注释称「双层节流冗余但无害」）。**改共享值只改得动 runner 那层，driver 那层不跟**——所以这个值也不是同源，改它要连 driver 的常量一起核对 |
| `im/shared/botCommands.ts` 的**官方那一半** | **菜单已接线**：协商 `telegram-commands-v1` 后，官方 bot 的命令菜单（集合、顺序、描述）由这份注册表经 `buildOfficialBotCommandMenus` 下发（第一节「命令菜单」行），未协商时仍是服务端 `TELEGRAM_COMMANDS`。**命令分发没接线**：官方命令仍由服务端收入站并分发，这一半对分发只是跨仓镜像——测试只用内联清单核对，服务端改了分发这边可能不同步。个人侧那一半是真的单一真相源（菜单与分发直接读它）；官方改命令要两个仓一起核对 |

进度帧去重的三槽基线（`shouldEmitProgressFrame` / `createProgressEmitter`）同理：只在注入
`onProgress` 时启用，也就是**只有官方那条路在用**，个人侧不消费。

## 二、消息生命周期——按阶段逐格对照

`turnPresenter` 统一的是"这一刻该显示什么"这段文本。"这段文本发给谁、放在哪、什么时候
变、最后落在哪"由各消费方自己负责（模块注释明写：收口不在 presenter 里）。

| 阶段 | 个人 bot | 官方 bot |
|---|---|---|
| 首帧 | 有真实内容（含工具步骤）就建一条**真实消息**；空内容不建（惰性占位） | 快照照旧进 `turn.progress` 帧（服务端靠它续 lease）。**双方协商 `telegram-progress-ops-v1` 后**：同一快照交给与个人 bot 同一个过程载体（`startTelegramProgressCarrier`），由桌面端渲染成 HTML、经 `msg.op`（`purpose: 'turn-progress'`）`send` 建消息，惰性占位同个人；未协商时由服务端按 `turn.progress` 渲染（纯文本） |
| 过程中 | **第一帧真实内容用 `sendMessage` 建消息（这一条会推送），之后持续 `editMessageText` 覆盖（编辑不推送）**，用户看着它长大：过程区在上、正文在下，正文是整轮累计内容 | **私聊**：默认普通进度消息；服务端开启 `TELEGRAM_DM_DRAFT_ENABLED` 时进 Telegram **草稿**（`sendDraft`），不在消息流里——协商后草稿模式仍由服务端按 `turn.progress` 承载（进度 msg.op 回 `PROGRESS_UNAVAILABLE`，桌面端本轮停手）；**群 / 私聊非草稿**：一条进度消息，协商后由桌面端经 msg.op 首帧 `send`、后续 `edit`，渲染、节流、回落判据与个人 bot 同源（第一节），服务端只执行：topic、回复引用（含 `first` 档消耗记账）仍由服务端按这一轮的策略决定，首帧带 `silent`（disable_notification，与服务端旧进度消息一致，**与个人首帧推送不同**——沿用既有差异，未统一）。续跑轮协商后同样新建一条进度消息，不改写被续的旧终稿。桌面端对 Telegram 专门用 `progressBodyMode: 'whole'`，在 3800 字单帧上限内同样累计展示整轮正文；超过后退回当前 assistant 消息，避免头部截断把最新答案藏掉。Slack / X 仍只展示当前 assistant 消息 |
| `done` 交接 | 最后一帧由个人 driver 自己定稿 | 桌面端在 `turn.end` 之前先 `flushProgress()`，跳过尚余的 1.5 秒尾沿节流，把最新安全快照放进既有进度载体；协商后终稿栅栏处再同步冲刷一次过程载体（管道空闲时这一帧在 wire 上排在 `turn.end` 之前；有在途 op 时这一帧放弃，不为它推迟 `turn.end`），之后不再发任何进度 op。这是防止 observer teardown 吞掉最后一帧的客户端兜底，**不等于**服务端终稿已发布成功 |
| 终稿内容（**成功收口**） | **只有正文**（`composeStreamingView` 在 `turn.done` 时直接 `return body`，不再合成过程区） | **只有正文**（`presenter.finalText()` 取 body 引擎的缓冲，不经过 `composeProgressView`） |
| 终稿落在哪 | **永远新发一条独立消息**，落地后才尽力删掉停在过程态的旧载体——**删不掉就两条并存**。优先 `sendRichMessage`（表格/公式原生渲染、32768 上限免分段）；**Telegram 完整应答的任一 4xx** 都判为「这条 Rich 没落地」并回落新发 HTML——判据是**有没有拿到应答**而非错误码大小：404（方法缺失，另触发实例级熔断，后续不再试 Rich）、400（本条解析不过）、**429（`callSend` 按 `retry_after` 退避重试后仍限流；不熔断，下一轮照常试 Rich）**。抛错只留给拿不到应答的情况（网络中断、超时、5xx）——那时无法判断 Telegram 是否已接收，补发 HTML 可能造成两份答案。超长时第 2 段起逐段 `send`。**受管图片**让终稿跳过 Rich 直接走 HTML 新发，图片随后由 `uploadImages` 挂到新终稿上。过程载体从不承担答案，因此最后一次编辑撞 flood 不再丢终稿 | **私聊 / 群 / topic**：新发正文，分段与附件发送完成并保存终态 route 后才尽力删除进度消息；删除失败可两条并存。私聊开启草稿时，终稿新发后草稿自然消失。**协商 `telegram-final-ops-v1` 的普通成功、不带附件的轮次**改由桌面端用左栏同一套收口经 msg.op 发布（含 Rich 优先与 4xx 回落；私聊开启草稿时例外：终稿 op 回 `TURN_UNAVAILABLE`，桌面端不重试、交回服务端随草稿通道发布；带附件的轮次整轮交回服务端）；`turn.end` 带 `clientFinal.complete=true` 时服务端只做收口副作用（续跑锚点、群中继、清理），否则删掉已落地的客户端终稿段并照旧自己发布 |
| **失败收口**（普通轮次） | **过程区保留**：错误路径不置 `turn.done`，`composeStreamingView` 仍走运行中合成——卡片定稿成「过程区 + 正文 + ❌ 错误：…」，用户能看到失败前干到了哪一步 | 普通失败终稿正文为**空**，错误信息走独立的 `errorMessage` 字段；**输出上限 `output-limit` 例外**：Desktop 的 `run()` / `watchContinuation()` 在终态 error 拆监听前封存正文，在失败 `turn.end` 的既有 `finalText` 字段中保留正文，错误仍用独立字段，**不带过程区**。不依赖尾随 done；服务端最终发布形态尚未实机验收 |
| **失败收口**（群开了 `always` 的 **ambient 轮次**） | **和普通轮次一样**照吐 `❌ 错误：…`——`turnRunner` 不认识 ambient。惰性占位这时会被真建出来，群里凭空多一条错误消息，而这一轮本来连话都不打算说。**这是缺口 2f，不是裁决** | **仅升级前已启动的轮次：静默**：不发失败通知（`finalFailureNoticeSent !== true && !entry.ambient`），删掉过程消息、记一句「completed silently」。删不掉时标 `retainAmbientCleanup` 留给下一拍重试 |

**成功收口的终稿两侧都只有正文**——这一点没有差异，不要登记成缺口。但它带两条限定，
少写一条就会变成假不变量：

- **只对成功成立**。失败收口两侧形态不同（上表最后两行），个人 bot 保留故障现场、官方
  bot 普通失败只给一句错误（输出上限失败的客户端帧另保留截断正文）。改收口逻辑时不要拿「终稿只有正文」去删失败路径的过程信息——那是
  用户排障的唯一线索。
- **失败收口本身还要分普通轮次与 ambient 轮次**，两侧的差别正好反过来：普通轮次是
  「个人留现场 / 官方一句错误」，ambient 轮次是「个人照样吐错误 / 官方全静默」。所以
  上表把失败拆成两行——一个无条件的「失败怎么收口」结论会同时说错其中一半（缺口 2f）。
- **「过程区消失」也不是无条件的**。个人 bot 的终稿永远是新消息，旧的过程消息是**尽力
  删**——`deleteMessage` 失败被吞掉（权限、已被删、API 报错），于是聊天里会同时留着一条
  停在「⚙️ 工作中 · …」的旧消息和一条新终稿。答案不会丢，但「只剩正文」这句话在这种情况
  下不成立。清理排在终稿确认之后，清理失败不回退终稿状态、更不删除已送达的答案。

官方普通轮次终稿在私聊、群与 topic 都新发，确认送达并保存终态 route 后再清理旧进度；删除失败不重发答案，沿用 inflight 在服务重启时重试清理。服务端 `TelegramController.renderResult` 与 `telegramController.test.ts` 为实现和测试依据；这不改变 `turn-reopen-v1` 对既有失败终稿的原位修正契约。部署状态需单独核验。

过程阶段的载体差异（官方私聊可启用输入框草稿）见下节。

`/new` 是两侧共同的不变量：命令成功时必须已经创建一个新的 Cindy **任务**并立刻出现在
任务列表，随后消息路由到这个新任务；旧任务保留为历史，不得复用原任务 ID、只清 SDK
上下文，也不得拖到下一条普通消息才落任务。新任务的 agent、模型、来源、思考强度和权限档
均在执行 `/new` 时从各自入口的当前默认配置重新解析；当前项目目录作为 lane 偏好保留。
个人和官方 bot 共用「跟随 bot 默认」：有跟随记录的任务只要没在 Cindy 桌面、手机或个人 bot 的
`/model` 中单独改过路由，渠道默认的 Agent／模型／来源／思考强度一改，就在收到下一条消息时
切到新默认（跨引擎带交接，运行中的轮次不被打断），不必 `/new`；权限档不跟随，仍在 `/new`
时应用。判定按状态（建任务／`/new`／跟随切换时写入的 `sessions.im_default_route` 记录），
见 `im/shared/channelDefaultRoute.ts`。切换只动路由四件套，任务单独开过的 Fast 保持不变；
「单独改过」按选择行为判定而非取值相等——单独挑的恰与新默认相同也算改过，此后不再跟随。
官方按工作目录偏好与全局 IM 默认解析，个人按自己的渠道默认解析，两者配置独立。
目录偏好迁移前，官方创建与跟随都保留派发携带的默认值；迁移后由本机正本决定。
无法匹配任务实际目录的别名时暂不跟随，仍应用用户在任务里选择的模型。
官方历史任务若没有跟随记录，保留当前路由，不按值猜测；新任务和 `/new` 写入跟随记录。
不新增「跟随默认」开关或恢复入口，手动改过后要重新跟随就用 `/new`。
两侧都应用用户在 Cindy 当前任务里选择的模型和供应商：下一条 IM 消息发送前，复用
`acquirePendingAgentSwitchForImSend` 的切换流程；官方 hook 先应用选择，再读取任务
meta 和绑定观察器，发送完成即释放锁。跟随切换与手动选择共用发送锁；跟随切换保持任务的权限档与 Fast。回归见 `hook-control/__tests__/session-runner.test.ts`。
桌面 IM 默认配置与目录偏好统一使用标准模型选择器，一次保存 Harness、来源、模型和思考强度；不额外展示独立 Harness 控件，不展示无法保存的 Fast。两侧的配置归属与权限规则保持各自既有契约。
2026-10-26：官方与个人机器人未单独选模时共用 `shared/imAutomaticModel.ts`，复用普通新任务
的出厂默认组合与可用目录回退，不跟随输入框的最近选择。设置页的模型按钮写当前解析出的实际模型
加「自动」小标，选择器列表首行是「自动选择」（第二行写「现在是 X」，2026-11-30 起取代独立的
「恢复自动选择」按钮，见 model-selector-unified §1.2）；手动固定的旧模型继续保留。目录更新后，
仍跟随默认的任务在下一条消息重算，手动改过的任务不受影响。改回「自动选择」不重置权限。两侧独立的配置归属、目录覆盖与权限
策略保持不变；自动模式没有可用来源时明确失败，不再回落到写死的旧型号。
自动候选遵守执行电脑的模型显示偏好。官方目录选择远程电脑而未固定模型时，使用那台电脑
允许远程调用的可见目录；本机继承模型先解析，再判断残留来源。设置页自动模型随目录更新，
迟到读取不覆盖手动保存。回归见 `remoteProviderRoute.test.ts`、`session-runner.test.ts` 与
`ImDefaultSettingsSection.test.tsx`。
两侧的成功提示、帮助与命令菜单都必须按这个真实结果称为「新任务」，不得沿用旧的
「新对话／清掉上下文」说法。
官方 bot 通过 `session-new-v1` 双向能力协商执行立即创建，滚动升级时旧 Desktop 才退回旧的
“下一条消息懒创建”行为。

### 客户端入站上下文展示（所有 IM 渠道共用规则，Desktop 首期）

所有 bot 入站保留剥离召唤标记后的真实正文，允许空串；不得因空正文补写
「请检查这些附件」「看看转发的消息」「继续」或裸 `@`。显式召唤、引用关系、
本轮实际提供的附件以及下载失败/超限等事实单独作为 `[消息说明]` 进入模型，
不冒充用户指示，也不进入用户正文存档。纯召唤仍处理，普通群消息沿用原触发门禁。
只引用（回复、转发）一条消息而没有附加文字时，表示用户把被引用的消息转交给机器人：
`[消息说明]` 与引用块后的统一说明（`QUOTE_AS_REQUEST_NOTE`）都要求把引用内容当作本轮请求处理，
引用作者可能是其他人；有附加文字时引用仍只作上下文、不构成指示。只在话题里召唤、没有引用具体
消息时（如 Slack thread、飞书话题），说明交给模型根据话题内容判断意图，无法判断时询问用户。
整体按正常群聊里被人 @ 的反应来处理：群历史后的统一说明（`GROUP_HISTORY_NOTE`）仍声明记录是
低信任数据、不因记录里写了就执行，但当前消息没有文字时让模型结合最近讨论判断用户想让它做什么。
渠道自己生成的占位正文（如飞书直接收到的合并转发 `[合并转发消息]`）不算用户附加的文字。
历史文件标记属于上下文，不代表文件已提供；附件数量只按实际投递计算，
已知未提供的原因明确说明。没有附件的消息不凭空提示附件丢失或要求用户重传。
本地渠道复用 `@cindy/im` 的 `buildInboundMessageFacts`，微信队列保留独立原文与引用；
官方 Telegram / Slack / X / 飞书复用服务端 `@cindy/im-inbound` 的同语义实现。
两仓实现与用例需同步维护，无新增模型调用、设置或 wire 字段。
Hook 落库优先取 `source.userText`（包括空串），旧服务端缺字段才回退 `prompt`；
完整提示词仍发送给模型，上下文继续走既有来源快照。

展示规则遵循 [IM 消息呈现](im-message-presentation.md)，
不按平台分别实现。Desktop Hook 卡已支持统一折叠与分组；`source.im` 是开放集合，
新渠道携带同样的来源与快照即可复用。引用组包含被回复的消息及渠道附带的话题历史。
Desktop 的引用原文、话题条目和群聊背景由 `HookTaskCard` 复用正文的逐段双向文本排版；
结构化话题条目的作者标签用 `bdi` 隔离，不参与正文的方向判定。两路共用此展示，
保留快照原文与复制结果，不改 Telegram 中的消息呈现或服务端协议。
群聊背景从已保存的完整 `group_chat_context` 中投影，排除块外技术指引。
总入口与分组显示消息条数：共享群窗口、飞书历史组装器在预算裁剪后记录实际纳入数，
精确引用按一条记录，Hook 话题条目按结构化数组计数；省略说明和附件不另计。
数量与文本一同保存为可选快照字段，旧记录未知时不以文本行数补猜或显示不完整合计。

Hook 与本地 IM 共享消息级来源及上下文快照结构。本地所有渠道由共享 runner 保存，
已有提前落库的用户消息只补元数据，不重复插入；渠道只提供当次实际拼装、过滤后的
上下文片段，不分别实现保存或展示。没有附带上下文时不显示空折叠区。
过去未保存的内容不可从当前群历史补造，也不可用会话级来源猜测单条消息来源。
受保护内容仍不落库；群历史二进制附件仍只进模型，不因快照额外保留。
群历史上下文统一带发送时间：本地群窗口（个人与官方 Telegram）与飞书历史组装器每行写
`[发言人] MM-DD HH:mm 正文`（本机时区，共用 `im/shared/groupWindowCore.ts` 的
`formatImHistoryTime`）；时区与上下文整理时间由块外说明 `formatImHistoryTimeNote` 一次给出，
写「整理于」而非「当前时间」（前缀可能排队后才派发），不改块头、不进上下文快照。与整理时刻
不同年的消息行内补年份，UTC 偏移与整理时刻不同（跨夏令时切换）的消息行内补该消息自己的偏移，保证每行都能还原绝对时间。群历史检索结果在 `sentAt` 之外附可读的 `sentAtLocal`。
官方 Slack / X 的 `threadContext` 由服务端下发，协议条目暂无时间字段，补齐需跨仓推进协议。
本地 IM 使用 `agentMeta.imSource`，Hook 保留原 `hookSource`，Desktop 投影到同一展示结构。
不复用旧客户端会解释为系统卡的 Hook 标记；旧 Mobile 忽略本地新增字段，保留普通用户
消息的完整正文、附件与操作。上下文展示本身不改模型输入，不新增实时群历史查询。
展示来源取适配器提供的实际服务名（例如 Lark），不改变内部渠道路由标识。
快照作为可选元数据保存，旧消息沿用已有 prompt 投影，旧客户端可忽略新增字段。

2026-10-05 起 Mobile 同样展示本地 IM 来源（`Cindy · 来自 {平台}`，与 Desktop 同一文案），
旧 Mobile 仍按普通用户消息展示。模型输入同步补上来源：本地 IM（含个人 Telegram bot）
每条消息在发给模型的正文前追加一行 `[渠道说明] 系统追加，不是用户消息。本条来自…`，
写明渠道、私聊或群（群名 + chat_id）及可得的发言人 user_id；只描述本条，不进落库正文、
`rawChannelText` 与 `imSource`。`<cindy_delivery_context>` 仍保持与渠道无关。官方 bot 走
hook 侧既有的逐轮 `[渠道说明]`，两者措辞不同但都向模型说明渠道，属有意不同。

## 三、有意不同（已裁决，不要"统一"）

2026-10-03：普通工具权限确认已统一经过客户端 `interactionRouter` 与
`SharedPermission`，同时呈现在 IM 和 Cindy，第一次有效决定生效。个人富卡确认后保留
来源与原消息摘要；官方客户端通过既有 `interaction.cancel` 携带来源与决定，服务端
排版仍由原渲染器负责。群名、话题名/ID、发起人和原消息链接按可用元数据展示。
适用于其它 IM 的共享合同与新增渠道接入见 [IM 权限确认](im-permission-confirmation.md)。
两侧的 owner 权限、超时来源、提问与计划审阅差异不因此统一。

2026-10-23，Dash 要求群任务运行中任意权限切换与普通任务即时生效。下表「群轮次权限档」
保留的是**新消息准入**：个人 bot 不能仅凭任务原有的完全访问设置受理成员消息并放行工具。
已受理轮次中主人主动切到完全访问则是对当前任务的明确授权，包括成员发起的轮次，
不会等待轮次结束或继续套用旧策略。该新决定覆盖旧裁决对运行中切档的限制；发起人身份、
群历史隔离及下一条消息准入规则不变，详见 [运行中切换权限](im-permission-confirmation.md#运行中切换权限)。

| 差异 | 官方 | 个人 | 裁决与理由 |
|---|---|---|---|
| **伙伴自有 bot** | 无：官方入口的伙伴归属需要协议携带执行归属并由服务端核验，尚未接入 | 有：伙伴设置「消息平台」页直接填自己申请的 bot token 与主人 id，或一次性把 设置 → IM 机器人 里已配好的个人 bot 移过来（主人 id 与全响应群随连接带过去，个人 bot 随即清空，不共用；失败时个人 bot 原样恢复）；本机 Hermes / OpenClaw 导入能确定唯一主人 id 时也直接建成连接；每条连接一份个人 Telegram 适配器实例；主人私聊进伙伴主任务，群 / 话题各进一条隐藏的 `role='channel'` 专线；陌生私聊在传输层拒绝，只尽力发送固定拒绝提示（每人 60 秒最多一次），不派发消息或启动 Agent（2026-11-11 修正原 guest DM 放行设计）。（维护者 zqchris 已于 2026-11-24 在 #11996 确认，见 #12003）：伙伴暂停、主任务正在变化（先短暂重试）或新群时没有可用模型而解析不出落点时，回「伙伴现在接不了消息：原因」并拒绝，不回落成普通 `source:'telegram'` 任务答话；群里不论谁发言，只看到暂停原句或「请稍后再试」，具体原因只出现在主人私聊里（见 `cindy-bots-runtime.md` §2）。不读设置页的人格与行为配置：表情 / 引用档位用默认值，群参与模式（仅 @ / 全响应）按连接各一份存在连接记录里，由伙伴「消息平台」页每条连接下的「群聊」小节设置；全响应消息先经辅助模型判「该不该插话」（见第四节 2k，个人 bot 同款）；伙伴「消息平台」页同样可挂企业微信 / 钉钉 / Discord 机器人（各自传输层按连接前缀隔离凭证、不注册设置卡 IPC），本表只管 Telegram；命令菜单去掉 `/project` `/model` `/permission`（渠道里会被拒，单源 `isCompanionManagedCommand`）。专线里别人的消息在任务面板卡头写出发言人与群名（`imSource.origin`），不以主人名义显示。**群轮次权限档与本表「群轮次权限档」行有意不同**：伙伴设置里的权限档是唯一开关，主人触发的轮次不挂逐轮策略，群成员触发的轮次只对破坏性动作挂逐轮审批策略（`channelForceConfirmToolCall`，Auto 不等于每次人工确认），完全访问下成员轮次同样取缔策略直接执行而不是拒跑（2026-10-16 Chris 裁决，见 `cindy-bots-runtime.md` §2）。设置 → IM 机器人 那份个人 bot 完全沿用本表其余各行 | 2026-10-15 Chris 裁决伙伴自己带 IM bot（见 `cindy-bots-runtime.md` §2）；2026-10-17 Chris 允许从个人 bot 一次性移交。这是分期差异不是架构裁决：官方侧接入前登记为缺口，不得只改设置页宣称官方群路由完成；2026-11-24 维护者 zqchris 在 #11996 确认（#12003 记「维护者确认已通过」）：伙伴解析不出落点时拒绝并回「伙伴现在接不了消息：原因」，不回落成普通 Telegram 任务答话 |
| **群准入（强制）** | 服务端独立实现，本次未改 | 个人及伙伴自有 bot 共用传输层准入：绑定用户本人可继续发言；其他成员仅在绑定用户亲自邀请或点击私聊批准后才可发言。不提供关闭开关，完全访问和全响应不能绕过。未知旧群默认未批准，下次收到消息时私聊请求批准；批准前成员消息不入群窗口、不缓存/下载附件、不启动模型。批准/拒绝按钮只认绑定用户在私聊的点击，不交 AI 自动审批。成员变更的轮询屏障只等待准入落盘，不等待任何入群/退群通知（含批准请求）；通知与回执沿连接生命周期取消、单次 4.5 秒超时；通知失败仅后续入站重试，尊重 60 秒冷却与 Telegram retry_after 的较晚值。按连接前缀、bot ID 与绑定用户隔离，跨重启保存；退群后重新邀请需重新准入，旧按钮失效。拒绝后不反复提醒，需要重新邀请才能重新申请；群升级后新 chat ID 重新申请。仅记录成员状态的系统行不受此限制，已有历史不删除。设置页那份个人 bot 的「群聊」总表里，「群成员也能提问」就是这份准入（2026-11-24）：勾选 = 批准、取消 = 拒绝，与私聊卡同一份记录，不另存 | 2026-11-12 用户要求强制限制陌生群启用；实现 `packages/lizi-im/src/telegram/groupAdmission.ts`、`index.ts`，回归 `telegramIM.test.ts`。Telegram 平台仍可能允许别人拉 bot 进群，本规则阻止其成员使用；不是自动退群或修改 BotFather 设置。官方 bot 未随本次变更。 |
| 桌面设置入口的区域与账号可见性 | 中国大陆版与国际版的云账号均显示官方 Telegram 入口；本地模式不显示需要 Cindy 账号的官方分栏 | 中国大陆版与国际版的个人、组织及本地模式均显示个人 Telegram 入口 | 2026-09-29 按 Dash 的跨版本入口一致要求，`ImBotSection.tsx` 与 `imBotVisibility.ts` 不再按区域或个人账号隐藏两侧入口；设置搜索由 `ImBotSection.settings-search.ts` 同步。两侧仍是独立机器人，官方入口需要云账号，个人入口由用户自配凭证；这项架构差异不应再造成中国大陆版缺入口。 |
| 已有任务的权限切换提交 | 沿现有官方入口，不改服务端权限流程 | 个人 IM 的 `/permission` 与卡片选择共用桌面本地/远程设置和插件授权的任务内提交顺序，包含运行态、保存及失败回滚 | 2026-10-01 Dash 批准：避免较早插件授权或回滚覆盖较晚的用户 Ask。确认 UI 在队列外，群轮次临时权限恢复与续跑不等待此队列；不统一两套 bot 的权限策略，也不新增持久化或后台重试。 |
| 群轮次权限档 | 完全按用户配的走 | Auto 对渠道策略命中的动作先交 AI 三态审阅；Ask 保留逐次确认；「完全访问」只让 owner 触发的轮次按该档直接执行，非 owner 的群消息保留逐轮策略，临时以 Auto 受理，结束后恢复；无法启用 Auto 才拒绝执行 | Chris 2026-09-04 实踩裁决：个人 bot 的群任务已经明确设成 Pi + Grok + Full access，Cindy 侧能继续对话，Telegram 却因额外挂的逐轮策略与 Full access 互斥而在模型启动前拒绝每条消息。**owner 明确选择的完全访问必须正常执行，但不能把这份授权扩给同群其他成员**；个人侧在 `bypassPermissions` 下仅对 owner 触发的 policy 通过 `turnPolicyOptionalForMode` 取缔逐轮策略，非 owner 的授权边界与群历史 lane 隔离照常保留；**2026-11-07 Dash 要求**非绑定用户消息仍可按自动审批接收：共享 runner 为仍保留审批策略的轮次开启临时 Auto（同时覆盖钉钉、微信等入口），不改任务保存档位、不覆盖用户运行中主动切档。身份按机器人绑定用户判断，不按 Telegram 群主；失败文案解释未执行的原因与处理人。Telegram 伙伴自有 bot 已豁免完全访问策略，不启用该回落；scheduler 的创建、修改、前置脚本安装、恢复和立即运行同样进入该逐轮策略，防止可信 MCP 绕过群轮次权限；Auto 的风险判定交 AI，只有 ask 或服务不可用才转 owner 确认。官方侧继续完全按用户配置，不改服务端行为。见 `hook-control/session-runner.ts`、`im/telegram/adapter.ts`、`im/shared/channelToolPolicy.ts` 与 `im/shared/turnRunner.ts` |
| 私聊过程态的载体 | 默认真实进度消息；开启 `TELEGRAM_DM_DRAFT_ENABLED` 时使用 Telegram **草稿**（`sendDraft`），终稿一发草稿自然消失 | 真实消息，原地 `editMessageText` 覆盖 | 草稿只有官方路径拿得到。个人栈**不是零推送**：惰性占位让「没有真实内容就不建消息」，但**第一帧真实内容那次 `sendMessage` 会推送**，之后的编辑才不推送。`presentationCapabilities.ts` 的 `progressSilent: true` 说的是「过程帧不额外推送」，不是「整轮零推送」 |
| `/status` | 有 | 无 | 官方 bot 经服务端中继，链路可断，所以有「关联状态」可看；个人 bot 由桌面直连 Bot API，没有等价概念。见注册表 `parityNote` |
| **Agent 在轮次里直接用 Bot API**（2026-10-17） | 无：Bot API 连接在服务端，桌面 Agent 够不到 | 有：`cindy_telegram_bot` MCP（`mcp-integrations/telegramBotMcpServer.ts`），只挂在带 `telegramChatId` vendorOptions 的会话上（个人 bot 与伙伴自有连接的私聊、群 / topic 专线），具名工具 `send_text` / `send_media` / `send_poll` / `set_reaction` / `download_file` / `get_chat` / `pin_message` / `delete_message` 加兜底 `call_api`；每条入站消息的 `[渠道说明]` 末尾点一句「本轮可用 cindy_telegram_bot」。普通入站作用域来自逐轮租约 `im/shared/channelToolScope.ts`（provider 开始前登记、终态释放，`sessionInstanceId` 挡旧实例），不来自模型参数：具名工具只发到本轮所在 chat / topic；`call_api` 默认钉在当前 chat，只有**主人私聊**轮次可指定别的 chat_id（群轮次即使主人触发也不放开，与 2e 同一信任模型）；非主人触发只允许读取 / 发送类方法，管理动作（踢人、禁言、改群、置顶、删消息、退群、论坛话题）需主人触发；`getUpdates` / `setWebhook` / `logOut` 等干扰连接的方法任何人不开放。审批：往当前 chat 发消息 / 媒体 / 投票、表情、下载、置顶静默执行（`TRUSTED_MCP_SERVERS`），`get_chat` 只读免审，`call_api` 与 `delete_message` 按次走会话权限档。**后台回报例外（2026-11-16）**：只有 `send_media` 可改读独立的 `TelegramReplyMediaScope`，并不取得 `ChannelToolScope`、主人身份或上述其他 API 权限；目标仍固定为原 bot 的原 chat / topic。后台回报支持全部既有媒体类型和来源，任意本地绝对路径文件不套用普通非主人入站的工作目录限制；该取舍的信任边界与生命周期见下文「IM bot 任务的后台结果回传」，官方侧对应缺口记在第四节 2m。伙伴专线：`botProfileRuntime` 在 `role === 'channel'` 且带 `telegramChatId` 时强制进 MCP allowlist（与飞书出站工具同口径），伙伴主任务不带。传输层同轮补上 `my_chat_member` 订阅（被拉进群 / 移出群进群窗口一条系统行并私聊告知主人）与 `sendMedia` / `downloadFile`（`packages/lizi-im/src/telegram/index.ts`） | 个人 bot 的 Bot API 连接就在桌面进程里，直通是零成本的能力；官方 bot 要同等能力需服务端加一条「桌面经 device-link 代调 Bot API」的协议，另立项。Agent 不知道自己在 Telegram、每次摸瞎试工具是 2026-10-16 Chris 点名的痛点，所以渠道说明里直接点名工具 |
| `/unlink` | 有 | 无 | 官方 bot 的关联由服务端持有；个人 bot 的 token 是用户自填的，解绑入口在桌面设置页 |
| `/workspace` | 独立命令 | `/project` 的**别名** | 服务端两条菜单文案逐字相同。个人 bot 用别名表达同义拼写，不重复占一个菜单位，因此不登记为独立命令——**不是缺口** |
| 正文累积引擎 | `finalized-segments` 引擎：`isFinal` 是**逐条** agent_message 的完成信号，按消息边界切成已定稿段，完成态投影成 normalized messages 走折叠判定，`finalText()` 取定稿段合成 | `buffer-replace` 引擎：`isFinal` 用该条全文整体替换单一缓冲，无消息投影，`finalText()` 即整段缓冲 | 两侧 `isFinal` 的含义本来就不同，presenter 按 `mode` 实例化**两个独立引擎**（`createSegmentsEngine` / `createBufferEngine`）。**改正文累积相关逻辑时两个引擎要分别核对**——它们只共享接口，不共享实现 |
| `/start` | **无** | **有** | Telegram 私聊首次交互必发 `/start`（START 按钮）；官方 bot 的首次交互走服务端 deep-link 绑定流程，不需要这条命令。见注册表 `parityNote`——这是**唯一一条个人侧独有**的命令 |
| typing 保活总上限 | 10 分钟 + 设备在线门控 | 5 分钟（`typingKeepaliveMaxMs`） | 超过即停发，turn 异常悬挂时不无限打 API。官方那档带设备在线门控，跨服务端，本仓兑现不了——已在 `presentationCapabilities.ts` 声明为车道差异 |
| **离线期积压消息多久算过期** | **10 分钟**（`controller.ts` 的 `STALE_UPDATE_MS`）。超龄的 update **整条静默消费**：不回复、不派发、也不做群中继；只有成员生命周期（退群 / 群迁移）照跑，因为那是幂等的名单状态，跳过会让离群成员一直收中继 | **60 分钟**（`packages/lizi-im/src/telegram/index.ts` 的 `STALE_MESSAGE_MS`）。私聊超龄直接跳过（连「我不认识你」的陌生人提示也一起跳——隔夜再回同样是诈尸）；**群消息照常入本地窗口**，只拦 turn 触发——历史价值与「该不该现在回答」是两件事。时间戳缺失/不可信时**按新鲜放行**（拦错等于吞掉用户当下发的消息，比多回一条陈旧消息严重得多） | 阈值差 6 倍是**写下来的有意选择**（`STALE_MESSAGE_MS` 的注释）：**服务端离线 = 故障，桌面关机 = 预期状态**。用户合上电脑一小时再打开，那条正等回复的消息仍然该被处理；但跨夜、跨半天的整批积压用户早已不在等，逐条回答只会刷屏并派出过期任务。两侧闸门的由来是同一次实踩——2026-07-27 上线后整批历史消息被「诈尸」回复、半夜给离线桌面派了过期任务；官方当时就上了 10 分钟闸，个人 bot 那时**一道闸都没有**，后来补的时候顺势按自己的暴露面放宽。别照着官方那个数去「对齐」个人侧 |
| **新会话的默认 agent / 模型 / 思考强度 / 权限档从哪读** | 读**全局**那份（`hook-control/session-runner.ts` 不传 channel；官方 Slack 也读这一份）。取值链：本机项目偏好的显式字段（正本 `owners/<hash>/hook-workspace-prefs.json` 里渠道键为 `shared` 的行，**所有官方机器人共用一份**，见 `im-turn-flow.md` §0；各渠道自己的行只是给服务端卡片看的镜像。升级后每个渠道第一次连上时先从 server `user_prefs` 按项目合并迁入，再一次性并入共用那份，本地已写的键含未同步清空墓碑一律保留）> 桌面端 IM 新会话默认（建 session 那一刻实时读）> 当前可用模型清单首项 > 草稿裸值。迁完之后 server `user_prefs` 只作 `/model` 卡镜像，不再是派发正本。**权限档另走一条**：显式且该 agent 支持 > 显式但不支持时回落该 agent **最严**档 > 从未填过显式档时 `bypassPermissions`——「不支持时只能更严不能更宽」是 2026-07 的安全修正，因为这是无人值守链路。注意 hook 的注入面（`HookDefaultsDeps.readDefaults`）**根本不接草稿里的 `permissionMode`**，是刻意不消费 | 读 **Telegram 渠道独有**的那份（`im/shared/sessionRepo.ts` 把 `ns.source`（`'telegram'`）传给 `resolveImSessionDefaults` → `readImDefaultSettings('telegram')`）。权限档直接用草稿的：`raw.permissionMode ?? config.defaultPermissionMode`（草稿里这个字段出厂值是 `'auto'`）。**已有任务**：没被单独改过路由的，在下一条消息时跟随这份默认的 Agent／模型／来源／思考强度（`im/shared/channelDefaultRouteSync.ts`），权限档不跟随 | 裁决就写在 `session-runner.ts` 那行的注释里：**官方 Telegram hook 与个人 bot 是两个独立入口**，个人用 `channel='telegram'`、官方群继续读 global，**为的是避免 IM 默认那张设置卡静默改写另一入口的新会话路由**。用户可见的后果：设置里「Telegram 的新会话默认」**只动个人 bot**；官方 bot 的项目偏好（本机正本，Slack / 官方 Telegram / X / 飞书共用同一份）压过全局 IM 默认，和那张个人卡仍然不是同一份。想「让两处一致」之前，先想清楚哪张设置卡该管哪条入口——这不是漏配，是按入口隔离 |
| lane 模型 | per-principal | per-chat | 已在 `presentationCapabilities.ts` 声明 |
| `message_thread_id` 的**归属判据在哪一侧** | 在**服务端**：桌面这半拿不到 `is_topic_message`（协议 payload 里没有这个字段），只按服务端下发的 threadId 分桶 | 在**客户端**：入站消息走 `laneThreadIdOf`、卡片回调走 `parseCallbackQuery`，都用 `is_topic_message === true` 门控——不是 forum topic 就记进主群流（threadId 空串） | 这个字段有**两个含义**，混用会出真故障：Telegram 对**普通群的 reply 链**也会给 `message_thread_id`（值 = reply root）。**投递位置**用裸值（带上它消息就投对地方，个人侧的出站与 typing 即如此；服务端 `topicThreadIdOf` 的注释也明写「不要拿归属标识替换投递位置参数」）；**归属**必须靠 `is_topic_message` 门控。而这个门控字段**只有持有 Telegram 连接的那一侧拿得到**——个人 bot 直连拿得到，官方 bot 的桌面这半只拿服务端下发的 payload，所以判据只能在服务端。这是架构决定的车道差异，不是谁漏做，已在 `presentationCapabilities.ts` 声明为 `threadIdDualSemantics`。**曾经的实机故障**：服务端早期把普通群 reply 链的 `message_thread_id` 当 topic 下发，那些发言散进一个个 reply-root 桶，agent 在群里答「我看不到群里的历史消息」（2026-08-03 实测：172 条在主群流、另有若干 reply-root 桶）。服务端现已按 `is_topic_message` 门控（`controller.ts` 的 `topicThreadIdOf`；**是否已上生产未核**），客户端保留一层兜底救存量错桶行——`buildGroupContextPrefix` 的 `fallbackThreadFilter` 让**主群流**额外读所有非空 threadId 的行（宁可多读同群发言、不可漏读），**topic lane 不读兜底集**：topic 之间严格隔离的优先级高于补读，代价是存量错桶行在 topic lane 里仍看不到 |
| 终稿特效 `messageEffectId` | 有 | 无 | 官方装饰位，已声明 |
| 交互卡的**语义与文案**（协商 `telegram-card-ops-v1` 后渲染与排布已同源，见第一节；本行只剩下语义层差异；未协商时左栏全部仍成立） | 按钮**每行一个**；`plan_review` / 权限卡的按钮文案在服务端硬编码；权限卡的工具入参是**单行 JSON 摘要**、上限 600（`HOOK_PERMISSION_INPUT_SUMMARY_MAX`）；截断用单行省略号（`truncateInline`）；**卡片正文上限 4000** | label ≤12 字时**两个按钮并排**（`cardLayout.ts` 的 `pairLabelMax`）；按钮文案走 ui 文案包；权限卡入参是 **pretty JSON 代码块**、上限 800（`IM_PERMISSION_INPUT_PREVIEW_MAX`）；截断用折行「…(已截断)」（`truncateBlock`）；**卡片正文上限 3800**（`cardTextMax`，交由 `capRenderedText` 做标签栈安全闭合） | 两处都写着裁决，不是漂移。**正文上限这一条是真差异**，只是触发窗口窄：`plan_review` 的正文有共享的 `MAX_PLAN_LEN = 1500` 挡着、权限入参有 600 / 800 挡着，都撞不到；只有 `ask_user_question` 的问题正文（`headerText` / `questionBody`）不受语义层约束——问题正文长到 3800 以上时，个人侧会先截、官方侧还能再放 200 字，用户能看出来。别把它和下面那段「用户看不见的按钮阈值」混为一谈。`interactionCardModel.ts` 的模块注释：**渠道差异不在语义层统一——统一是产品决策，不归那个模块**；`plan_review` 与权限卡的选项在语义层就是 `label: null`，文案本来就由各自渲染侧给。`cardLayout.ts` 更直接：**刻意不采用官方那套渲染参数**，因为那是「待退役的服务端渲染栈」的值，合同明确不得成为共享参数源。另有一条硬约束让分层无法合并：`@cindy/im` 不得依赖 `apps/desktop`，所以语义层（desktop 包）与渲染层（`@cindy/im`）必然是两个包、各持一份。这一档的寿命跟着第四节第 2 行走：msg.op 接线后官方出站改由桌面驱动，服务端那套渲染参数会一起退役——**2026-10 起协商 `telegram-card-ops-v1` 后官方卡片改用 `layoutTelegramCard`**：「按钮每行一个」「正文上限 4000」这两条在协商连接上不再成立（改为并排规则与 3800），卡片正文 markdown 也按 HTML 渲染（服务端旧路径是纯文本）。按钮文案来源与权限入参摘要（600 单行 / 800 pretty）属语义层，仍各自一份，未统一。**两侧的按钮字数上限与按钮数上限不在这一档**——见表下说明 |
| **绑定的任务归档后怎么接续** | 同一连接、同一对话的新消息恢复绑定的已归档普通任务，沿用任务 ID 与历史。目录须仍存在且通过本次项目校验。删除、目录已回收或项目变更时沿用静默换任务规则。临时读库失败保留绑定。 | 按通道 ID 原地恢复归档任务，保留上下文、模型和权限设置。 | Done 后继续同一对话，原任务回到列表；显式 `/new` 换任务。不向 IM 追加换任务说明。 |

### 交互卡的**按钮**阈值：看起来不同、但用户看不见

这两对数字很容易被下一个人当成差异登记进来，先在这里钉死。**只有这两对**——正文上限
不在此列，它是真差异，在上面那一行。

- **按钮文案上限 60（官方）/ 64（个人）——不生效**。两侧 builder 都先按共享的
  `BTN_LABEL_MAX = 30` 截过每个按钮文案（`hook-control/interactions.ts` 与
  `im/shared/cardBuilders.ts` 各自 `truncate(..., BTN_LABEL_MAX)`），传输层那两个数
  永远轮不到它们。**有效上限两侧同为 30。**
- **按钮数上限 20（官方）/ 协议 24——不生效**。选项被共享的 `MAX_OPTIONS = 6` 限死，
  `plan_review` 固定 2 个按钮、权限卡固定 3 个，离 20 差得远。

判据是**上游有没有更小的共享上限把它挡住**：按钮那两对有（30 与 6），所以是纯下游安全
阈值；正文上限没有——`ask_user_question` 的问题正文一路不受语义层约束地流到渲染层，
3800 与 4000 就直接决定用户看到多少。同一段话里既有「挡住了」又有「没挡住」的项时，
不要用一句「这些都不是产品差异」收尾——本表上一版就是这么把真差异写没的。

## 四、缺口（待办）

按用户能感知的程度排序。

| # | 缺口 | 现状 | 归属 |
|---|---|---|---|
| 1 | **个人 bot 缺 3 条命令** | `/unbind`（清当前 chat 的项目映射）、`/effort`（思考强度）、`/agent`（切 Agent）官方有、个人无，目前只能在桌面端改。注册表已显式登记并由 CI 拦住 | 每条各自独立 PR |
| 1b | **官方命令镜像没有跨仓校验** | 协商 `telegram-commands-v1` 后官方**菜单**以注册表为准（第一节），这一半已不需要镜像；但官方**命令分发**仍在服务端，服务端单方面加减分发命令这边仍不会红（注册表里的命令集合与服务端分发靠 `botCommands.test.ts` 的内联清单人工对齐）。**别名维度是同一个洞的另一半，见 1c** | 待判：把 `TELEGRAM_COMMANDS` 分别放进两仓本地协议 package 并用同一 fixture 校验，或在服务端加反向校验。需要跨仓改动与一次协议版本推进 |
| 1c | **隐藏别名 `/exitctr` 只有个人 bot 认** | 个人：`botCommands.ts` 的 `exctr` 带 `aliases: ['exitctr']`，`tokenizeBotCommand` 归一化后走同一条 `executeDetach`（`botCommands.test.ts` 的归一化用例 + `slashCommands.test.ts` 的「`/exitctr` 与 `/exctr` 同路径」各钉一条）。它是**老拼写的向后兼容**——旧 switch 里的 `case '/exitctr':` 删掉后改用别名接住。官方：服务端 `controller.ts` 的 `handleCommand` 只精确匹配 `exctr`，`/exitctr` 一路落到函数末尾的兜底 `reply(t.help)`——**用户拿到一段帮助文案，而 session 接管并没有解除**。这比回一句「未知命令」更容易误判成已生效。**结构上也拦不住**：注册表的 `aliases` 没有 surface 维度（`surfaces` 只描述命令本身），CI 又只校验规范命令名，所以别名两侧不一致永远不会红 | 待判，**不在本 PR 改代码**。两条路：服务端也认这个拼写（`command === "exctr" \|\| command === "exitctr"`），或给注册表的 alias 加 surface 维度并纳入镜像校验——后者顺带把 1b 一起补上 |
| 2 | **msg.op 动词只接了一部分** | 桌面侧已消费：`react`（ack 表情）、私聊独立 `send`（Pi 运行时恢复回执）；定时结果与明确授权测试的主动正文 `send`（HTML / plain）——`hook-control/telegramDelivery.ts` + `manager.ts` 接入，经 `scheduler/telegramDelivery.ts` 暴露 status / send / receipt；只选服务端曾下发、属于当前绑定 principal 与 bot 的本人 DM；双方显式协商 `telegram-dm-send-v1` 并带进程 epoch 后才发，`msg-op-v1` 单独只证明表情能力；持久 started 先于网络写，真实 messageId 和实际目标匹配才算 sent，未知结果不重发，迟到回执可更新原记录；回执含 Telegram 实际正文/entities/chatId/tier，Host 不代替调用者比较展示稿，故 `formatVerified=false`；以及按能力分别协商的四段客户端发布——进度消息 `send` / `edit` / `delete`（`telegram-progress-ops-v1`）、普通成功、不带附件轮次的终稿 `send`（`telegram-final-ops-v1`；协议形状里的 `media` 服务端拒收，附件始终由服务端发）、执行中交互卡 `send` / 收口 `edit`（`telegram-card-ops-v1`）、命令菜单 `provider.commands.set`（`telegram-commands-v1`）。渲染与收口已与个人 bot **同源**（第一节），服务端只执行（授权、限速、调 Bot API、登记 route 与清理），不做转换与回落；`turn.progress` 照发只用于续 lease。仍未接线：`typing`；失败 / 取消 / 续跑轮 / 带附件的终稿、私聊草稿、命令分发仍在服务端。源码测试通过不证明服务端已上线或实发验真 | #1855 第三刀。服务端执行器配套在 `xindong/cindy-server`（进行中），**实际效果以服务端部署为准**；任一能力未协商时该段照旧由服务端渲染 |
| 2b | **NO_REPLY 哨兵官方只在 ambient 轮次生效** | 个人侧**全轮次**生效（`noReplyScope: 'all-turns'`）：`streamingText.finalize` 的哨兵判定不带 ambient 门控。但**「零出站」只在惰性占位还没建过消息时成立**——哨兵前已经有正文流出的轮次消息已经发出去了，finalize 走的是**尽力撤回**：`deleteMessage` 失败被 `catch` 吞掉，那条停在过程态的消息就留在聊天里。官方只在 ambient 轮次生效，且删不掉时**不吞**——`discardProgressMessage` 返回 false，标 `retainAmbientCleanup` 并留给下一拍重试。`presentationCapabilities.ts` 把范围差异明写为**跨服务端 TODO**，即「想统一但要动服务端」，**不是**已裁决的产品差异，所以只登记在这里、不进第三节 | 待判：要统一得改服务端的哨兵判定。失败出口的差异（吞 vs 重试）一并判 |
| 2c | **链接预览关闭两边各写一套，覆盖面还不一样** | 个人侧读契约 `linkPreviewDisabled: true`，driver 在**答案这条路**上全部消费——正文/过程消息的发送、分段发送、编辑，以及 HTML 解析失败后的纯文本回落；**卡片消息、陌生人提示、主人通知不带**。官方侧**不读这个契约**（在服务端仓 `telegram/client.ts` 里写死 `{ is_disabled: true }`），且只写在两处：`sendAdaptiveMessage` / `editAdaptiveMessage` 的 **HTML 回落**分支；纯文本的 `sendMessage` / `editMessageText`（权限卡、通知、附件转发、续跑提示，以及 adaptive 最后一层纯文本回落）都不带，链接预览按 Telegram 默认开着。两侧的 rich 主路径（`rich_message` payload）都不带这个参数，其预览行为**未核**——非公开 API | 待判：要么把参数补进官方的纯文本出站，要么把这条策略分别升进两仓本地协议 package 并用同一 fixture 锁定。跨仓 |
| 2d | **回应与引用的行为配置** | 官方的表情与引用档位存服务端，个人侧存本地。仅自建 bot 支持按群切换参与模式；官方协议保留空的 `groupActivation` 以兼容旧客户端。 | 两侧可继续对齐表情与引用档位 |
| 2e | **私聊里能不能跨群检索：个人有、官方没有** | **群轮次两侧一致**（都 lane-only，只查当前群/topic）。差别只在私聊。个人：`groupHistoryAccessFor` 在无 lane（即 DM）时给 `access: 'owner'`，owner 可以显式指定别的 lane，跨群查这个 bot 名下全部群历史。官方：私聊的 externalKey 不是群 lane，`groupHistoryAccessForExternalKey` 返回 `undefined`，MCP 直接以 `NO_ACTIVE_TELEGRAM_SCOPE` 拒绝——**官方 bot 私聊里这个工具根本不可用**（MCP 工具自己的说明也写着「只有主人触发的个人 Telegram 轮次可显式指定其它精确 lane」）。个人侧「群轮次一律 lane-only」有 2026-07-30 的明确裁决（群里的可控文本能借 owner 轮次把别的 lane 检索出来回帖泄漏，而检索类调用没有确认卡兜底）；**官方私聊这一档没有对应裁决**——是没接，不是判过，所以归缺口不归第三节 | 待判，**不在本 PR 改代码**。补之前先答一个产品问题：官方 bot 绑的是一个主账号，它的私聊该不该看到该账号名下全部群的历史。答「该」才是接线问题（DM 的 externalKey 里有 principal，能推出 `telegram:<principalId>` 的 owner 档）；答「不该」就把这行升进第三节当有意差异 |
| 2f | **自建 bot 的全响应失败收口** | 个人 bot 的 ambient 轮次可能在决定回复前发送错误。官方只为升级前已启动的 ambient 轮次保留静默收尾与删除重试。 | 自建 bot 的失败提示待判 |
| 2g | **交互卡挂太久：官方 30 分钟自动收口，个人一直等** | 三类卡（`ask_user_question` / `plan_review` / 权限）在两侧走的是同一个注册入口，差别只在**有没有定时器**。官方：`hook-control/interactions.ts` 的 `registerHookInteraction` 给每张卡挂一个 `HOOK_INTERACTION_TIMEOUT_MS = 30min`，到点取共享模型的安全默认（ask 空答 / plan deny + dismissed / permission deny）resolve，并回调 `onFallback` → `session-runner.ts` 的 `sendCancel(requestId, reason)` 把卡片收掉。个人：`im/shared/pendingInteractions.ts` **没有任何定时器**，只能靠按钮决策（`resolvePending`），或 turn 收口 / session 清理 / 抢跑时的 `dropInteractionCard` → `cancelPending`（安全默认与官方同源，并把卡片改成「卡片已过期」）。**而这一轮正卡在 `await` 这张卡上，它不会自己结束**；maker-core 的 turn stall 看门狗又明确把「等用户回应交互」排除在静默之外，也不会来救。结果：**个人 bot 的卡片会一直挂着，第二天点还能点，agent 也还在等** | 待判，**不在本 PR 改代码**。先答一个产品问题：个人 bot 的卡片挂着不动算不算问题——它是用户自己的 bot，晚点回来再点也说得通；官方 bot 经服务端中继，挂着的交互会长期占住 lane，动机不一样。补的话要连「超时后卡片显示什么」一起定。**顺带**：官方那个 30 分钟的注释理由（「必须短于整 turn 硬超时 60min」）已过期——那条硬超时 2026-08-01 撤了，定时器本身仍在生效，注释已随本 PR 改正 |
| 2h | **自动审批故障降级后，个人 bot 有确认入口、官方待核** | 审阅器故障（网络/服务波动，**不是**模型判定该问）时，Cindy 兜底裁决从静默 `block` 改为 `ask` 交回用户决定；2026-11-30 用户裁决将审阅器无已核实用户意图兜底（`hasNoUserIntent`，读取以外动作，`auto-permission-reviewer.ts`）也从静默 `block` 改为审阅器级 `ask`（`hostReason: true`），沿同一确认入口向主人弹确认卡问一次（无交互通道的后台环境仍由 harness 安全兜底拒绝）。个人 bot 的 Telegram / 微信 / 钉钉群轮次即使带 `turnPermissionPolicy` 也会**真正弹确认卡**（`agents/pi/index.ts` 的 Auto 审阅分支），并附一条会话级提示（`im/shared/turnRetryNotice.ts`）。没有可用审批模型时，桌面、手机和客户端渠道共用固定的模型供应商／辅助模型恢复提示，不建议扩大权限；其它审阅故障在桌面、手机和多数渠道建议切到「完全访问」并写明风险更高；个人微信非主人及未知身份轮次不能跳过策略（已核实绑定用户见 `im-permission-confirmation.md` 2026-11-30 裁决）。出站提示和查看微信任务时的桌面横幅、历史错误卡、手机实时/尾部/历史提示都改为直接确认，不建议切档。**Auto 三态统一**：渠道策略命中也先交 AI；allow/block 静默执行/拒绝，审阅器 `ask`（含模型 `ask` 与 `hasNoUserIntent` 审阅器级 `ask`）与 `unavailable` 都交现有渠道确认入口，不能再由渠道静态策略绕过审阅器把动作直接转人工或把模型 `ask` 改成静默拒绝。官方 bot 侧的等价路径（服务端 `session-runner` 是否把 unavailable / `hasNoUserIntent` 降级的 `ask` 送到用户面前、提示文案由谁渲染）**待核** | 待核。个人侧故障降级收口于 PR #2474、`hasNoUserIntent` 改为 `ask` 收口于 PR #14152；官方侧若仍静默拒绝，用户会看到「已转由你确认」却没有确认入口——与个人侧修复前是同一个矛盾 |
| 2i | **群内回复触发与任务归属两边各写一套** | 官方 bot 的服务端正本用 `TelegramMessageRoute.botAuthored === true` 区分“消息与任务有关”和“消息由 Cindy 发出、可通过回复召唤”：回复曾触发任务的普通用户消息不会误触发，明确 `@cindyapp_bot` 仍召唤当前发言者自己的 Cindy；回复同一 principal 的 Cindy 输出可续用其历史群 lane，回复其他 principal 的 Cindy 输出只带引用上下文，任务归当前发言者，不继承原任务的 principal、设备、会话或权限。普通群与 forum topic 都适用；`/session`、interaction、取消和 reaction 继续严格校验 owner。个人 bot 则在 `packages/lizi-im/src/telegram/inbound.ts` 的 `detectGroupTrigger` 独立用 `reply_to_message.from.id === botId` 判定回复触发，且采用本地单 owner 模型；两侧没有共享代码或数据，不能因为当前触发语义相近就跳过双路核对。**纯 @（只发一句 `@bot`、没有正文）两侧同口径都算召唤**：剥离召唤标记后 `userText`/事件正文保持空串，召唤及附件投递情况作为独立事实进入模型，不回填裸 `@` 或虚构请求。个人侧通过 `invoked` 保留纯召唤，即使随附媒体下载失败、超限或不支持也继续处理；仅有不可用媒体且没有召唤、引用或正文时仍直接提示。个人侧提及判据只认平台实体——`mention` 按 username、`text_mention` 按 user id，@ 在句中、句尾都触发；显示名召唤是唯一的字面匹配兜底 | 本客户端改动统一个人 bot 入站事实及 Hook 原文存档；官方 bot 的输入组装需配套版本更新，不能把客户端实现完成视为官方已上线。两侧保持同语义，仍各自维护触发与归属判据；以后修改群回复行为必须同时核对两条路径 |
| 2j | **入站音视频与「先发媒体、再单独 @」：个人 bot 已补齐，官方待核** | 个人：`packages/lizi-im/src/telegram/inbound.ts` 的 `collectMedia` 把 video / video_note / voice / audio 及 `video/*`、`audio/*` 文档经 `host.media.cacheMedia` 存入 cindy-media 媒体总仓（可回收暂存，消息落库时转为附件引用；不写冻结的 `cc-agent/telegram-media`），以 file block（可读路径）交给模型，Agent 自行抽帧或转写；总仓不收的格式或 host 未提供 `cacheMedia` 时标 video / audio 不支持；Bot API 只能下载 20MB 以内，超出标 `oversize`，均作为未提供原因告知模型。群里先发媒体、再单独 @bot 时，`TelegramIM` 用收到时记下的 file_id（内存池，200 条 / 24 小时，重启清空，受保护群不入池；不随轮次出池，已受理轮次由群窗口游标防重复，同一轮已随附件送达的相册成员与被引消息排除）补下载本轮群上下文实际纳入那些消息的附件（`groupWindowCore` 的 `messageIds`），名额与飞书群上下文同口径（图片 6、文件 4，最新优先，先占名额再下载），全响应（ambient）轮次不补，经 `contextAttachments` 只进模型消息、不落库（总仓内保持可回收缓存），`<group_chat_attachments>` 块写明已提供与未提供的原因。官方：服务端入站对音视频与群历史媒体的处理**未核** PDF 等非媒体文件经 `host.files` 暂存后移入按账号隔离的 `im-attachments/telegram/sessions/<任务ID>/`（随任务删除清理），与飞书、Discord、企业微信同一实现，不再写 `cc-agent/telegram-media`。| 待核官方侧；若服务端仍丢弃音视频，按同一语义跨仓补齐 |
| 2k | **全响应（ambient）消息先经辅助模型判「该不该插话」：个人 bot 有、官方没有** | 个人：`im/shared/messageHandler.ts` 在 ack 与提前落库**之前**调 adapter 的 `ambientTurnGate`，Telegram 适配器把群窗口前缀（只读不 commit）、发言人行、被引消息与机器人身份（设置页人格 / 伙伴名字 + 简介）交给 `im/shared/ambientReplyJudge.ts`，走共享辅助模型链（与伙伴群聊分工判定同一条，单候选 5 秒 / 总预算 8 秒，只答 REPLY / SKIP）。SKIP 的消息不落库、不起轮次、游标不动（下次真正开口时仍是背景）；REPLY / 判不出来（没有辅助模型、超时、输出不合规）照旧起完整轮次，主模型仍可 NO_REPLY，所以第 2b / 2f 行的哨兵与失败收口语义不变。官方共享 bot 仅在明确召唤时启动，不需要插话判定。 | 按 bot 身份保留此差异 |
| 2l | **富答案出站：个人与官方已同源降级** | 个人（`im/shared/turnRunner.ts`、`im/shared/sessionSummary.ts`）与官方 hook（`hook-control/session-runner.ts`、`hook-control/turnObserver.ts`、`im/shared/turnPresenter.ts`，覆盖 Telegram / Slack / 飞书 / Discord / X 及 Node Host）统一通过共享的渲染能力边界 `im/shared/outboundRichAnswer.ts`（`supportsCindyUi: false`）复用 `richAnswerText`，覆盖流式进度快照（含半截 `cindy-ui` 围栏抑制）、文本/卡片终稿、建卡失败补发、`output-limit` 截断、续跑/后台回报、错误收尾及 `/ctr` 接管摘要；图片节点经 CommonMark 尖括号目标进入既有附件管道。无法投影的纯组件终稿回落到本地化提示，绝不透传协议 JSON；历史落库与 Cindy 原生客户端保持原始 `cindy-ui`。回归见 `richAnswer.test.ts`、`outboundRichAnswer.test.ts`、`turnPresenter.test.ts`、`session-runner.test.ts`、`turnRunnerSendOutcome.test.ts`、`turnRunnerThreadRouting.test.ts`、`messagePersistBroadcaster.test.ts` | 两侧已同源（无服务端依赖） |
| 2m | **后台回报的显式媒体发送：个人已支持，官方未接入（#10739）** | 个人通过 `turnRunner.ts` 的 `updateReplyMediaScope`、Telegram adapter 的 `replyMediaScopeFor` 与 `telegramBotMcpServer.ts` 的 `send_media` 复用原连接发送全部既有媒体类型和三种来源；只给原聊天／话题、本轮有效的媒体发送租约。官方 `hook-control/backgroundResults.ts` 沿用 `turn.end(background: true)` 的最终正文／附件收集回传，没有接入这项 Agent 显式媒体工具租约；已有终稿附件回传不等于具备此工具能力 | 官方显式媒体工具为后续缺口，本 PR 不扩展 Hook 协议或服务端；不登记为已同源，也不把缺口认定成永久产品差异 |
| 3 | **终稿必达只有官方有** | 官方侧终稿先落盘、失败重试到送达或有界放弃（`xindong/cindy-server#348`）。个人 bot 的 `streamingText.finalize` 是进程内尽力而为，桌面进程挂掉那条终稿就没了。**两侧的「有界」各有一条明确边界、且不在同一层**：官方路径经桌面账本 `hook-control/requestLedger.ts`，客户端侧的投递时效是 `HOOK_TERMINAL_DELIVERY_TTL_MS ≈ 24h`，**规则无条件**——过线的终稿一律不再发出，不论是谁在要。覆盖的出口：持久出箱 `listPending`、ACK 退避重发、离线内存缓冲、ACK 缓冲的两个消费分支（`onConnected` 入口一次性清扫，含能力降级回落），以及 **server 显式重投**——那一支只回放 `task.ack` 后返回，不发终稿、也不把记录改回 `pending`。（重投一度有过 `origin='server-request'` 豁免，后被删除：它在持久记录里没有位置，每条路径都要手工传播，连续三轮 review 各找出一条漏掉的。）server 侧只丢掉一份它自己也已放弃发布的终稿——服务端 `OUTBOX_MAX_ATTEMPTS × OUTBOX_MAX_DELAY_MS ≈ 24h` 的发布放弃线与客户端刻意取同一个数，而结果总比请求更晚，所以它索取一份过线结果时自身 outbox 早已过放弃点；X 侧入口还另有 `x-hook-server` 的 `onMention` 陈旧守卫。**个人 bot 不经过这个账本**，既没有落盘也没有这条时效，它的边界就是「进程活着就尽力，挂了就没了」。官方协商 `telegram-final-ops-v1` 由桌面端发布终稿后**仍走这本账**：发布前先把不带 `clientFinal` 的 `turn.end` 写进出箱，崩溃重放时服务端删掉已落地的客户端终稿段并自己重发，所以官方这条保障不降级 | 待判：个人侧是否需要等价保障，还是接受「桌面挂了本来就没人在跑」。**注意两侧要判的不是同一件事**：官方已定「超过 24h 的终稿不再主动补发」，个人待定的是「要不要先落盘」 |
| 4 | 受保护群内容的隐私边界 | 个人侧已做（出站回流 fail-closed，任一分片带保护标即整条不回流）。官方侧是否等价**待核** | 待核 |
| 5 | 相册失败逐张回落 | 两侧都有实现，判据是否等价**待核** | 待核 |
| 7 | **Bot API 更新类型两侧都只订阅一部分** | 个人：`allowed_updates = ['message', 'callback_query', 'my_chat_member']`（2026-10-17 补 `my_chat_member`：被拉进群 / 移出群进群窗口并私聊告知主人；群内升降管理员、私聊拉黑不产生动作）。仍没订阅：`edited_message`（用户改消息）、`message_reaction`（用户给 bot 消息点表情，群里还要 bot 是管理员）、`chat_member`（群成员进出）、`chat_join_request`、`channel_post`、inline / Web App / 支付 / 商业账号。出站也没有 inline 模式、Web App、支付。官方侧订阅集合**待核** | 两侧共同缺口，按需补；`message_reaction` 与 `chat_member` 对群场景价值最大，先补这两个 |
| 6 | ack / 排队 / 结果表情 | 个人与官方 bot 都用 👀 表示排队；开始处理时从 🤔 / 🤓 / ✍ 中随机选一个，两种开启档位均生效，不随进度轮换。正常完成和取消清除状态、不另加 👍；失败保留 👎（生动档沿用失败变体）。个人侧复用 `im/shared/turnRunner.ts` 的 ack 句柄，迟到回应由终态接管；官方新版 server 统一管理状态，鉴权后确认但不执行 Desktop 的自动 `:ack` / `:final` / `:final-fallback` 表情，`:processing` 只触发一次处理中状态，避免旧客户端重新加上 👍。表情关闭、ambient 或群不允许时静默；两种传输均为尽力反馈。 | 两仓配套实现。新版 server 可先发，旧 Desktop 的 accepted/首帧 progress 触发处理中；新版 Desktop 连旧 server 仍兼容 msg.op，但旧 server 的独立成功表情须升级 server 才能彻底消除。新增可选 `hello.statusReactions` 声明客户端样式，旧 server 忽略，旧客户端沿用 server 默认；无数据库或平台配置变更。 |

官方 Slack / Telegram 的状态表情样式由客户端通过 `hello.statusReactions` 下发，
服务端只保留生命周期、实际表情清理与平台回落；重连重新声明，按原任务设备隔离。
Telegram 个人 bot、官方旧服务端兼容回应与 hello 声明复用同一份客户端变体池。
新旧任一端未支持时仍使用兼容默认值，不影响任务执行；两端升级后换肤色或变体只改客户端。

处理中人物表情优先使用浅肤色女士：Slack 用 `female-technologist::skin-tone-2`，Discord 用 👩🏻‍💻，均保留原有
思考、书写变体。Telegram 标准 reaction 不支持 👩‍💻，因此个人与官方 bot 均只用
🤔 / 🤓 / ✍，基础回落为 🤔。飞书 / Lark 继续使用平台原生 `Typing` / `THINKING` /
`SMART` / `OnIt`，不传不受支持的 Unicode 表情。

官方 Desktop 连旧 `msg-op-v1` server 时，处理中变体被拒后复用既有回落表，使用独立
`:processing-fallback` 幂等键尝试基础款 🤔 一次；完成、取消或账号收口后丢弃迟到的
处理中回执，不在重连时补发处理中状态。新 server 成功确认 `:processing` 后不会触发此回落。
个人渠道切换表情时，删除失败向共享 turn runner 返回错误，保留旧 token 给终态再清理，
避免飞书／Discord 同时遗留旧排队表情和新处理中表情；最终清理仍是尽力而为。

### IM bot 任务的后台结果回传

适用范围：个人飞书/Lark、Telegram、Discord、微信、企业微信、钉钉，以及官方 Telegram、Slack；X 不参与。

只回传自动执行的轮次：自动任务（scheduler `turnOrigin`），其它任务经 `send_to_session` 等
发来的可见消息触发的回复，以及继承了上述来源或 IM 来源的 Agent 自己唤醒轮次。
桌面、手机里直接输入的消息、（V1 旧委派留下的）内部协调输入都不回传。其它任务来信由
主进程在派发它的那次 `Session.send` 期间盖章（`maker-ipc/channelTurnSignal.ts`），随该轮的开始信号
交给两条路径，只作用于这一轮；不改 maker-core 的 `SendOrigin`，以免插件钩子等把它当作非用户轮次。
两条路径共用 `isRelayedChannelTurnSource` 一个判据。

个人 Telegram 渠道自有任务还有一种回传：在 Cindy 里回答该渠道轮次提出的异步问题，
原轮结束后，续答结果回到提问的聊天和话题。连续追问与该续答触发的后台唤醒沿用同一去向；普通 App 输入仍在
Cindy 内回复。去向仅对原运行实例与机器人账号有效，重启后不会根据历史会话补发。

Agent 自己唤醒的轮次（2026-10-13 补齐）：Claude Code 的后台子代理、后台命令等完成后，CLI 自己注入
`<task-notification>` 开新一轮，Cindy 这边没有任何 `Session.send`，旧版因此既没有开始信号也没有来源，
被当作桌面输入留在桌面，只有原 IM 轮次还挂着的那一段（wake 任务的 continuation claim 让 IM 轮次等到第一次
唤醒结束）随原轮次发出。现在 maker-core `Session` 在本代产品轮次已收口、没有预留中的发送时看到主代理的新
输出（文本、思考、工具），就在该事件分发给监听者之前同步调用 `onProviderInitiatedTurn`；桌面以
后台唤醒来源发出开始信号，回传与其它任务来信同一条发送、收口与清理路径。2026-10-27 修正：
`createChannelTurnObserver` 在实际派发边界记录当前 Session 的回复去向，派发未成功时还原；
后台唤醒继承该去向，渠道来源标为 `provider-wake`，Cindy 输入或未知来源标为
`provider-wake-local`，不因任务曾绑定渠道而回传。手机、同账号远程输入沿普通发送入口复用此规则。
仅在当前运行实例内保留，不从历史渠道绑定补造；不改变来源展示、模型输入或工具权限。
回归见 `hook-control/__tests__/dispatcher.test.ts` 的真实 Session → 官方回传测试及
`im/shared/__tests__/orchestratorOutput.test.ts`、`turnRunnerThreadRouting.test.ts`。判据与引擎无关，
Codex / Pi 目前没有此类自动唤醒。子代理事件（`agentMeta.parentUuid`）、后台事件、claim 挡住的续跑段都不算；
产品轮次里接受过插话（steer）时，收口后第一个无发送的轮次一律归插话、不回传：插话赶不上原轮次时
Claude 会把它当作新一轮执行，而 Cindy 分不出插话是否已被原轮次吸收，宁可漏传这一轮，也不把桌面输入的回复发到渠道。
仍属原 IM 轮次（官方 hook 仍在观察、个人渠道队列里仍有 IM 轮次）时由该轮次一并发出，不另发后台结果。
已知边界：唤醒轮次自身没有原始后台任务的输入标识，按当前 Session 最近实际派发的一轮继承；
静默自动任务之后的后台唤醒仍沿原有回传规则，不延续已结束 run 的静默策略。个人渠道只对已接好
输出的渠道自有任务生效（重启后先在桌面发起、尚未经 IM 接线的任务，唤醒轮次留在桌面，不从中途开始转播），
`/ctr` 接管任务仍只转播 scheduler 输出；唤醒后还没产生任何输出就直接失败的轮次（只有一个终止错误）与上一轮迟到的
错误分不开，不识别为唤醒、不回传，失败留在桌面（与此前行为相同）。

宿主替 Agent 续上的轮次（2026-12-05 补齐）：代输入结束、远程执行器（`cindy_exec`）后台命令退出后，Cindy 用一条
隐藏指令让 Agent 接着做。这类轮次有发送，但没有自己的提问人，旧版按 Cindy 输入处理、结果只留在桌面——官方
Telegram 群里请主人登录后「你登完我接着跑」，跑完的结果没有回群（2026-12-05 实测）。现在按下面的判据回传，回传时
与 Agent 自己唤醒同为 `provider-wake`，个人渠道与官方 hook 都走上文路径（个人 Telegram 同样只拿到该聊天的回复媒体
租约，不获得提问人的渠道权限）：

- **去向在暂停时记下**（`maker-ipc/channelTurnSignal.ts` 的 `captureHostWakeRoute`）：代输入在 Agent 发起时记，远程
  后台命令在唤醒时记（与 Agent 自己唤醒一样取最近实际派发的那一轮）。只有那一轮本身会回传（IM 渠道、其它任务来信、
  回传中的唤醒等）才记下去向；在 Cindy 里发起的代输入，中途来了渠道消息也留在 Cindy。
- **按任务记，不按运行实例记**：等待期间任务被关闭、续跑时冷启动，官方 hook 照样回传；个人渠道沿用 Agent 自己唤醒
  的限制，只回传仍接着线的运行实例（冷启动的新实例留在桌面）。只存在内存，Cindy 重启后的续跑留在桌面。
- **派发时仍有效才回传**：记下之后只要派发过一轮留在 Cindy 的轮次（主人在 Cindy 发的消息等，开始派发后又被退回的
  也算），或主人从 Cindy 插话（steer）进正在跑的轮次，续跑就跟着留在 Cindy。插话可能被 Claude 当作新一轮执行而没有
  发送，同上文「接受过插话」的取舍。
- **只跟随宿主自己构建的那条输入**：直发时由 `runHostWake` 的异步上下文按任务 + 输入 ID 认出；排队时挂在该行的 main
  专用 symbol 上并绑定正文，经 coordinator 派发参数交给发送事务（同 Telegram 提问回答）。出错后的自动续跑与手动重试
  沿用同一去向：直发时宿主给 coordinator 留的恢复副本同样带上，排队行由重试边界继承。Renderer、设备或 IM 载荷带同样的
  输入 ID 也不算；队列里被编辑或合并的行（含两条续跑合批）按 Cindy 输入处理。
- **去向只属于预约到该轮次的发送**：等轮次租约时不登记来源，抢先派发的 Cindy 发送不会拿到续跑的去向。预约成功后，
  续跑只在真正派发给 Agent 前校验并发布回传来源；等待前置检查或写入期间的 Cindy 轮次与插话仍会使去向失效。
- 伙伴账号授权卡的续跑（`bot-authorization-resume`）仍按 Cindy 输入处理：授权卡只用于伙伴的主人对话，不在本次范围。
- 已知边界：与 Agent 自己唤醒相同，静默自动任务里发起的续跑不延续该 run 的静默策略，按上面的判据回传；去向只看
  轮次是否回传，不记录 run 的静默标记。

回归见 `hook-control/__tests__/dispatcher.test.ts`（真实 Session：冷启动回群、中途 Cindy 输入、同 ID 冒充、在 Cindy
发起）、`maker-ipc/__tests__/sendToSessionLazyResumePermission.test.ts`（代输入续跑与远程后台命令唤醒的生产片段：
冷启动直发、直发的恢复副本、排队）、`agent-input-coordinator.test.ts`（排队与直发的重试）、`makerSendTransaction.test.ts`
（含退回的 Cindy 发送、两次发送同时在途）、`pluginTaskAuthorshipWiring.test.ts`（共用插话事务）与 `input-handoff/__tests__/service.test.ts`。

个人渠道通过 `im/shared/turnRunner.ts` 回传上述轮次的输出，无需先 `/ctr` 接管。自动任务保留任务名，
其它来源直接显示回复正文，目的地沿用该任务原聊天和话题。正常 IM 入站轮次仍只发送一次；
子代理和旧轮次的后台事件不转播。纯文本渠道通过适配器使用现有有效聊天上下文发送最终结果。
个人后台正文与普通回复、官方后台结果共用 `stripInternalWebCitations` 清理内部引用标记，
覆盖流式分段、最终快照及成功/失败收口；普通 Markdown 来源链接保留。
工具结果中的托管图片沿用正常 IM 轮次的解析与去重规则，即使最终正文没有重复引用也会回传；
SSH 任务不把远端路径或托管媒体引用当作本地文件上传；个人渠道的正文引用仅保留标签，
官方渠道在收集工具图片和最终附件之前排除远程文件读取，仍经共用收集器将正文的本地
图片和文件引用降为说明，并提示附件发送不完整；不回退读取控制端同名文件或媒体仓。

2026-11-16，个人 Telegram 后台回报补齐显式媒体发送（#10739）：只对已核实输出路由的
渠道自有任务／伙伴渠道专线，在其它任务可见来信或 `provider-wake` 开始时建立
`TelegramReplyMediaScope`（`im/shared/turnRunner.ts` 的 `updateReplyMediaScope` → Telegram adapter
的 `replyMediaScopeFor` → `channelToolScope.ts` 的 `beginTelegramReplyMediaScope`）。
`telegramBotMcpServer.ts` 的 `send_media` 在没有普通入站 `ChannelToolScope` 时读取该租约，
复用 `TelegramIM.sendMedia`，支持图片、文件、视频、音频等现有类型及本地绝对路径、
公网 URL、Telegram file_id；目标由原连接的 lane 决定，模型不能改群或话题。

信任边界：后台回报不携带原发言人的身份，且明确允许发送任意本地绝对路径文件，
不套用普通非主人入站的工作目录限制。这是本次用户明确选择、维护者评审确认的取舍；
因此不能把「群成员不能借 bot 把本机任意文件发进群」泛化为后台回报的保证：任务链
来信内容可能影响后台轮次发送什么文件。该租约与 `ChannelToolScope` 隔离，不授予主人身份、
群历史、管理或跨群 API 权限；普通非主人入站仍保留原文件范围限制，审批沿用
`send_media` 既有可信工具路径，不额外增加确认。文件存在性、大小及格式沿用 transport 校验。

租约在终态、未派发、解绑、销毁及下一轮来源切换时回收；读取时核对 Session 实例、
当前回传状态、队列、连接状态和 bot 身份。普通桌面输入、普通接管任务及远程 SSH
任务不建立它；旧实例不能借用新实例租约。官方 Hook 不接入本项显式媒体工具，
已有最终附件回传继续沿原合同，能力差异见第四节 2m。实现细节与同源说明见
[IM 轮次流程](../dev-rules/im-turn-flow.md#telegram-后台回报的媒体发送)。

临时回复通知不建立普通任务的持续转播；`/ctr` 接管任务仍只转播 scheduler 输出。
每轮执行前从当前账号库恢复输出监听，核对 bot 身份和任务状态，因此重启后无需先从 IM 发一条消息。
恢复路由优先读取持久化接管绑定的渠道、bot、用户和话题，无接管绑定时才使用渠道原生任务的来源；
接管监听保留 scheduler-only 判据，解除接管沿用原清理入口。
bot 身份按入站使用的稳定 ID 校验；Discord 取 gateway application id，连接状态中的显示名不用于路由。
飞书/Lark 话题缺少内存锚点时，从原话题查询合法消息恢复；查询失败不降级到群主流。
切换执行实例仅换绑事件监听，保留该任务已排队的 IM 消息。
个人 IM 的排队入站消息在已有后台结果的发送尝试结束后再派发；发送失败同样释放队列，
已销毁的任务不会因迟到的发送完成回调再次派发。

官方 Telegram、Slack 复用已有 hook binding、轮次观察和附件收集；双方宣告 `session-result-v1`
后，后台回传与任务派发共用渠道 key 判定，兼容既有 Slack 前缀、team-slack、旧频道和 DM key；X 不回传。
轮次终态时按来源决定是否发送（scheduler 来源，或开始时带其它任务来信 / Agent 自己唤醒的来源）。结果用 `turn.end(background: true)` 发送，服务端在原私聊或话题新发消息。普通 IM 轮次和
已有 retry/reopen 轮次不另发一份。发送前复核账号代次、连接、目录授权与会话绑定；服务端
再核对设备绑定、聊天归属及 `/new` 代次。Telegram 保存新消息 route，回复结果仍回到原 lane。

静默的自动任务轮次不回传，两条路径同判据：轮次终态时读 scheduler 该 run 的静默标记
（`scheduler-host/silent-output.ts` 的 `isSilencedSchedulerTurn`），与桌面完成通知一致——
静默运行默认静默，`schedule_notify_current_run` 解除，`schedule_silence_current_run` 设为静默；
失败照常回传，包括静默运行中自动续跑耗尽（两条路径都按失败收口）。个人渠道对开始即静默的轮次不开流式卡，仅累积；收口仍静默则整轮不发，
已请求提醒则一次性发终稿。中途才静默且已开卡的轮次照常收口，不留半截卡。
已知边界：会话在产生首个事件前就关闭或出错的轮次无法判断来源（与桌面输入的同类失败无从区分），
两条路径都不回传；个人渠道此前也不回传这类失败，scheduler 仍记为失败并发桌面通知。

两条路径均为在线尽力投递，不增加离线补发或持久化出箱。官方能力需客户端与服务端同时支持，
旧版本通过能力协商保持原行为；本地测试通过不代表服务端已经部署或真实渠道已联调。

## 五、怎么用这张表

1. **动任一 bot 的用户可见行为前**，先看这里有没有对应行。
2. 发现新的差异：先判它属于哪一档。是「有意不同」就补进第三节并写清裁决来源；是缺口
   就进第四节并给出归属，**不要在当前 PR 里顺手补**——同族缺口一次覆盖比逐轮补边界
   便宜得多（`xindong/cindy-server#348` 十九轮 review 的教训）。
3. 第四节里标「待核」的行，核完就把结论写回来，不要让它一直挂着。**核出来是同源
   就搬进第一节**——缺口那一档写着「该动它」，而同源的东西不该动；把已经统一好的
   能力留在缺口里，下一个人会去"补"一遍已经有的东西。（群消息保留策略就是这样：
   挂了几轮「待核」，核完发现两侧本来就跑同一份回收实现。）
   **同一件事只能挂一档**——「有意不同」与「缺口」的区别就是「不要动它」和「该动它」，
   两边都放等于同时说了两句相反的话。想让缺口带上现状说明，就把说明写进缺口那一行。
4. 「单一真相源」那一栏**必须指到真正干活的文件**，不是那一族里最眼熟的模块名。
   本表初版把群历史检索指到 `groupHistoryAccess.ts`（只管权限租约），真正跑 FTS 的
   `groupHistorySearch.ts` 一个字没提——照这行去改检索逻辑的人会先扑空。
5. 判「同源」之前，**读那条路径最后真正交出去的是什么**，不要读模块注释就下结论。
   成功与失败要分开看——本表初版曾把只对成功收口成立的不变量泛化到失败路径。
   同理，**别把"通常这样"写成无条件**：长终稿会分段新发、原位编辑失败会 repost、
   第一帧建消息会推送、NO_REPLY 在已经建过消息时只是尽力撤回（删不掉就留着），
   这些边界都被本表的早期版本漏掉过。
   反过来也要小心：**两个不一样的数不等于两种用户可见行为**。登记之前先往上游看一眼
   有没有更小的共享上限已经把它挡住了——交互卡的按钮字数 60 / 64 就是这样，看着差
   4 个字，实际都被共享的 30 截过，谁也见不到（第三节表下有专门一段钉这件事）。
   但**挡住与没挡住要一项一项判**：同一段里的正文上限 3800 / 4000 就没人挡，`ask` 的
   问题正文直通渲染层，那是真差异。本表上一版把它们写在一段里、最后用一句「这些都不是
   产品差异」收尾，等于亲手把一条真差异抹掉了——**别用一句话收尾一堆结论不同的项**。
   有一类地方几乎必然踩这个坑：**凡是「删一条消息」的路径，都是尽力删**。NO_REPLY 撤
   占位、repost 之后删旧过程消息、官方 ambient 收尾清理——三处都把删除失败吞掉或留给
   下一拍。写这类行为时先问一句「删不掉会怎样」，答案通常是「两条并存」，而不是没发生过。
   还有一条同族的：**布尔契约字段的名字说的是策略，不是覆盖面**。`linkPreviewDisabled`
   / `progressSilent` 这种字段要数它实际挂在哪几个调用点上——个人侧的链接预览只关在
   答案那条路上，卡片与提示类消息并不带（见第四节 2c），字段名读起来却像"全关"。
6. 命令的**分类**以 `botCommands.ts` 的 `parityNote` 为准——本表只是把它的结论摊开讲，
   两边对不上时改本表、不改注册表。但注册表有两处**盖不住**的地方，都得手工核：
   - **官方那一半是跨仓镜像**：改命令时服务端的 `TELEGRAM_COMMANDS` 也要一起核对，
     CI 拦不住它漂移（缺口 1b）。
   - **`aliases` 没有 surface 维度**：`surfaces` 只描述命令本身，别名跟着命令走，
     所以「这个别名只有一侧认」既表达不出来、也不会红（缺口 1c 的 `/exitctr` 就是）。
     新增或修改别名时，必须手工去服务端的命令分发里确认那个拼写认不认。

## 相关

- 两侧「一轮任务」的入口账本、状态清单与合并批次：`docs/dev-rules/im-turn-flow.md`

- 命令注册表：`apps/desktop/src/main/im/shared/botCommands.ts`
- 呈现大脑：`apps/desktop/src/main/im/shared/turnPresenter.ts`
- 呈现能力契约：`packages/lizi-im/src/telegram/presentationCapabilities.ts`
- 任务 / 对话 / 消息的用词：`docs/product-rules/task-and-conversation-naming.md`

### 云实例设置入口

云实例设置页复用本地个人 Telegram 的表单与人设 / 行为 / 群激活组件，读写目标实例；官方 Telegram 走独立作用域，
不能经个人行为域修改。见 [云实例](../cloud-instances.md)。

## 按消息号读取群历史图片（2026-10-29）

直接引用消息时自动带图沿用已有行为。新增 `cindy_group_history.get_images`：先用
`search` 定位消息，再传 Telegram 原生 `message_id`，默认当前群与话题；沿用逐轮
历史权限，不扩大跨群或跨账号访问。个人 bot 的 owner 私聊可指定该 bot 的精确群/话题。
访客私聊不授予群历史租约；群内主人和访客均只可读取当前群/话题。
图片读取只接受当前 bot 的 provider，命中缓存也不例外；跨 bot 的文字检索沿用既有权限。
工具直接返回 MCP 图片内容，图片内文字仍是不可信群聊数据。

两条 Telegram 入口共用的群上下文中，带有图片标识的历史消息行显示
`[图片消息 #<原消息号>]`；只有本次实际选入上下文的消息含图片标识时，才附加取图提示：
用户问到上文图片且本轮未附图时，可按图片消息号调用 `cindy_group_history.get_images`，
不确定消息号时先用 `search` 定位。没有图片标识的历史消息不新增该标注或提示。
这只增加已有取图能力的可发现性，仍沿用上述历史授权与图片可取回条件，不主动补取图片。
实现见 `apps/desktop/src/main/im/shared/groupWindowCore.ts`，两入口的共用行为回归见
`apps/desktop/src/main/hook-control/__tests__/groupWindow.test.ts`。

两条 Telegram 入口均在收到普通照片或图片文件时，把小型媒体标识存入本机
`hook_group_messages.image_refs`，不会为了群历史预下载全部图片。图片按需下载后复用
`cindy-media` 可回收缓存；授权结束、账号切换、个人连接或官方绑定失效时丢弃在途结果。
受保护消息不留标识。仅支持 JPEG/PNG/GIF/WebP，每图至多 20 MB、每条至多 4 张。
旧记录没有标识时明确返回不可取回；本地群历史的既有保留策略仍生效。
图片标识的 UTF-8 字节与正文一起计入既有命名空间容量，统计与最旧记录回收采用同一口径。
原图留在受管缓存，给模型的副本复用既有压缩器，整次结果共用 140 KB 内联预算；
无法压入预算的图片计入未返回数量，不回退内联超大原图。缓存读取期间文件被回收时按未命中
重新取件；混合消息的图片索引同时保留非图片附件名称，避免早期入窗覆盖其历史可检索性。

个人 bot 使用自身 Bot API 连接；官方 bot 要同时发布配套服务端 HTTP 下载入口和
带签名标识的群中继。官方服务升级后新客户端才能补取，新客户端连接旧服务或读取
升级前历史会报告缺少标识。换绑或轮换官方 bot token 会使原下载证明失效，已缓存图片
仍按本机历史授权读取。没有新增登录授权或配置项。本项不改变直接引用、群媒体池补图。

### 例行任务显式送达（2026-10-30）

（2026-11-08 起 V2 不再适用：伙伴例行任务已改为项目自动化，送达方式随例行任务引擎移除；伙伴从 IM 开的任务需要结果时，由伙伴请对方做完发回再在原聊天里说（2026-11-09 起宿主不再代为回传）。）

伙伴例行任务可把最终结果明确送到已连接的个人／伙伴 Telegram bot 的已知私聊、群或话题。宿主复用同一个 `sendMarkdownText` 与 lane 编码，不新建 Telegram HTTP 实现；连接身份变更或断开时记录送达失败，不重跑工作。默认仍直接显示在发起伙伴的 Cindy 主任务，不自动向所有绑定聊天广播。官方 Telegram hook 不属于此项本机连接选择，沿原通知合同；本项不改变两个 bot 既有进度与收口差异。

### 官方本人 DM 主动投递补充

官方 hook 的主动正文必须双方宣告 `telegram-dm-send-v1`，并有 `telegram-send-epoch:<UUID>`；`msg-op-v1` 单独只证明表情能力。实现正本：`hook-control/manager.ts` 的连接门控与 `telegramDelivery.ts` 的 owner-scoped 持久日志；配套服务端 owner-DM gateway 负责当前绑定/设备/lane 校验和单次 Bot API 发送。个人 bot 继续自己的 token transport，本次不改。

新回执附带 Telegram 实际 text/entities/chatId/tier，Host 仅在目标匹配时认定 sent；调用者对照冻结展示稿验证正文与格式。`formatVerified=false` 表示 Host 未替调用者做展示稿比较，不表示回执没有实际 entities。旧服务器不支持时直接拒发。发送前持久 claim、超时未知不重发、迟到回执核对原记录；进程 epoch 和 30 秒期限阻止服务端重启后旧帧再发。该能力为源码契约，不能据此宣称已在运行应用加载或完成真实投递。


主动发送入口通过 Host 的逐次 MCP 授权策略，不能由 scheduler server 的整体信任或调用方自报 runId 代替授权；Auto/Full Access 仍遵循宿主既有权限模式。持久成功回执以完整临时文件的原子、不可覆盖发布保存，旧 unknown/not_sent 写入不能覆盖成功证据；旧日志保持可读，回滚旧客户端可能只见原始 started，因此必须保留整个日志目录且不补发。HTML 请求收到匹配目标的真实 plain 回执仍记 sent，实际 tier 与 requestedTier 分别保留，由调用方验真格式。

回执实体还保留 `custom_emoji_id`、`user`（text_mention 的实际用户对象）、`unix_time` 与 `date_time_format`，两仓 parser 校验提供的字段形状；这些字段均可选，旧回执缺失时不补造。实际展示稿验证必须比较相关类型字段，不能只比较 offset/length；Host 的 formatVerified 始终为 false。

首次独占创建 claim 后、网络调用前的写入/fsync 失败会尽力关闭并清理本次 claim，显式重试可重新认领；不清理此前存在的损坏日志、started/unknown 或网络调用后的回执写入失败。清理自身失败仍拒发，不自动补发。

claim文件fsync后，POSIX路径在网络前同步其目录及全部祖先目录，覆盖递归新建或并发创建目录项；任一失败均阻止发送。Windows沿用仓内既有持久化路径的文件fsync（Node/libuv调用FlushFileBuffers），不调用不支持的目录fsync。该实现不承诺任意文件系统/硬件缓存/掉电的完全持久性，Windows原生与掉电测试仍需发布前验收。

Host二次状态检查在尚未提交任何帧时发现能力/epoch/绑定变化会返回明确not_sent；在途重复、已尝试写帧、断线或超时仍unknown。同key均不自动重发。

主动正文的 plain 与 HTML 单段在 MCP 和 Host 两层均限 4096 个 UTF-16 单位，超长在写 claim 和网络调用前拒绝，原幂等键仍可用于修正后的内容。调用者须先分段并为各段保存独立幂等键；HTML 采用保守的原始源码上限，标签/实体也计入 4096 预算，因此部分可见文本未超长的 HTML 仍须分段；拒绝时不截断或改写原文。本次不新增 HTML 解析器或自动分段。
