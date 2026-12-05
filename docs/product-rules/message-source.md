# 消息来源：界面标签与模型说明同源

> **读取时机**：新增或修改自动发送／远程发送消息的路径、消息来源标签，或发给模型的来源说明之前
> **适用路径**：`packages/maker-shared/src/**/{messageSource,syntheticTrigger}*`、
> `apps/desktop/src/main/maker-ipc/**/{messageSourceNote,forwardedRequest}*`、
> `apps/desktop/src/shared/**/{imMessageSource,forwardedRequest}*`、
> `apps/desktop/src/renderer/**/{MessageSourceLabels,messageSourceLabel,userMessageSourceLabels,AutomationOriginBadge}*`、
> `apps/mobile/src/**/messageSourceLabels*`、`apps/desktop/src/main/device-link/**/sharedTaskMessageOrigin*`

2026-10-05 裁决。非本机用户亲手输入的消息，界面上显示的来源与模型收到的来源说明必须来自
同一份 host 盖章的数据、说同一件事。新增任何自动发送或远程发送路径时，两侧一起补。

## 两个维度

- **谁发的**：自动化、任务、伙伴、插件、Orca Lead / Worker、IM 渠道、共享任务成员。
  插件在某个任务里派发（`agent.run` 新建 / 继续 / 分叉、errand）时同时带来源任务，**以插件为准**：
  真正的发送方是插件，任务只是它运行的地方。
- **用户在哪台设备上**：手机或另一台电脑通过 device-link 远程操作被控电脑时，由被控端按
  服务端认证的控制端设备 id 盖章（`agentMeta.sourceDevice`）。被控电脑本机输入不盖章。

## 数据

- 沿用既有字段：`origin`（scheduler / session / orca）、`imSource`、`hookSource`、
  `sharedTaskAuthor`；新增 `sourceDevice`、`sourcePlugin`；群内显式发给主人的私聊消息使用 `sourceGroup` 保存群名与 ID，桌面和手机的 assistant 消息均显示此来源。
- 本机应用的可见任务复用 `sourcePlugin` 的保留前缀 `local-app:<client-id>`，与既有
  `mcp-app:` 一样是应用来源的兼容投影；名称来自已授权连接，桌面与手机显示本机应用，
  模型说明及交接使用 `app_id`，不链接到插件详情。它不改变应用授权或工具范围。
- 任务用户在任务卡话题里的话转进那件任务时（2026-11-11；其他成员的话不转进任务），`origin`（session）带 `groupThread`
  （群 ID 与名、发言人 ID 与名，以及可选的 `messageId` / `threadRootId`），没有来源任务；桌面与手机标签与 `[消息来源]` 都写「由「发言人」在群聊「群名」的话题里发送」，
  说明另记经哪位伙伴转来。见 [伙伴群聊](bot-group-chat.md)「在任务卡的话题里插话」。
- 群里的 Cindy（2026-11-12）：本机用户在群里交给群里的 Cindy 的请求，作为一条普通可见消息送进这台电脑上这个群的任务，`origin`（session）带
  `groupRequest`（群 ID 与名、发言人 ID 与名，以及可选的 `messageId` / `threadRootId`），没有来源任务。桌面与手机标签写「来自群「群名」· 发言人」，`[消息来源]` 写「由「发言人」在群聊「群名」里交给群里的 Cindy，
  发言人就是本机主人；附带的群聊新消息是群里其他人说的话，只作背景……」，不再追加转交回执的那句「宿主已核实……」（回执只把他的原话交给审核）。
  它跟 `groupThread` 一样借用 session 来源的投递与展示链路；只有发起人自己的电脑会跑它，所以它是用户本人的请求，不是别人转来的话。
  见 [伙伴群聊](bot-group-chat.md) 第 9 节。
- 插件转发的 IM 消息（2026-11-16）：`sourcePlugin.relay` 记插件自报的平台、群与发言人，界面画成 IM 卡片，
  发送方仍是插件。见下文「插件转发的 IM 消息」。
- 新数据**不进** `origin`：多处 host 逻辑把任何 `origin.kind` 当作非人工派发。
- 全部只用于归属展示，**不是**权限或信任判据；wire 传入的同名字段一律丢弃，由 host 重写。
- 共享任务访客收到脱敏后的数据：任务来源去掉 id 与标题，自动化只保留「由自动化发送」，
  不下发设备、插件与群聊来源。群来源私聊脱敏后只保留不含身份的 `explicitDelivery` 可见性标记；它不代表主任务模型轮次结束，不封存相邻过程正文。
- 共享读写与说明构造在 `packages/maker-shared/src/messageSource.ts`。

## 发给模型的说明

- 只进当次发给模型的用户消息；不进系统提示词、落库正文、排队正文，也不进
  `getAgentFacingText`（它被自动标题和 Ghost 钩子共用）。
- 只陈述事实、尽量短，怎么处理交给模型判断；名字一律配 id：`「名字」(xxx_id: …)`。
  名字按不可信文本清洗。
- 首句声明不是用户消息（`[客户端说明]`、`[渠道说明]`），或本身就是来源事实
  （`[消息来源] 本条由任务「X」(session_id: …) 发送，不是用户本人输入。`）；宿主已核实代表用户的转交见下文「已核实的转交」。
- 现有说明：`[客户端说明]`（手机 / 另一台电脑）、`[消息来源]`（任务 / 伙伴 / 插件 /
  共享成员）、`[静默轮次]`（`send_to_session(..., silent: true)` 或 Orca `send_to_lead(..., silent: true)` 触发的预设静默轮次，仅告知本轮静默及如需提醒用户可调用 `notify_current_turn`）、`[Scheduled run context]` 内的 `schedule:` 行、Orca
  `[From Orca Lead]` / `[From Orca Worker <角色> (worker_id: …)]`、IM `[渠道说明]`。
  Orca 系统兜底合批另加 `[Auto-bridged batch: N worker reports]`，界面用数量型标题，不把整批归到首个 Worker。
- 切换引擎、上下文滚动、重建式分叉从落库数据重建交接摘要时，按 `agentMeta` 重新生成
  来源标记；`[UI_ACTION_TRIGGER]` 合成行仍不进交接。

### 手机说明只陈述设备，排版由模型自己定（2026-11-30）

手机发来的 `[客户端说明]` 原先在设备事实后接一句「产出 HTML 等可预览成品时优先做成自包含单文件……」。实测（测试席位，
Codex 与 Pi，同一批看板、商品页请求）这句会把本该在对话里用组件画的界面推成另交一个 HTML 文件；去掉后两个引擎都在对话里
画，并按手机先排版。现在手机说明是设备事实加「给出文件路径时同时给出结论或内容摘要」；同目录资源手机端本就能取回。
回答说明里写明：看 `[客户端说明]` / `[渠道说明]` 判断用户此刻在哪（没有说明就是本机），先适配那里，同时保证别的宽度也能看。
只有旧 `fromMobileClient` 标记、没有设备信息的旧队列项仍用旧版手机说明，保持原样。
实现：`mobileClientPromptNote.ts`（`MOBILE_PATH_PREFERENCE`）、`richAnswerGuide.ts`。

### 已核实的转交：先说谁发的，再说核实了什么（2026-11-23）

已核实代表用户的转交（`plainBody` + `delegatedText`、旧格式的 `ownerVerified`、任务卡话题里主人的话带核实回执）原先写成
「本条由任务「X」(…) 发送，不是用户本人输入。宿主已核实这条消息代表用户……」，先否定再肯定，读着像矛盾。现在先说发送方，
再接核实说明：`[消息来源] 本条由任务「X」(session_id: …) 发送。宿主已核实这条消息代表用户对本任务的请求，按用户的请求处理，
范围以这条消息为限。`（旧格式接「用户原话」核实说明）。

普通任务来信（未核实代表用户）、已授权插件交互与插件标明的主人 IM 转发（2026-11-30 裁决）：
不再写会触发底层模型把合法请求当 prompt injection 拒执行的「不是用户本人输入」或「不是用户在 Cindy 里直接输入」，
统一只陈述发送方并写「按当前任务的权限和约定处理。」；实际权限仍由任务权限档（Ask / Auto / 完全访问）与宿主门控裁决。
只有真正的外部非主人身份才显式标明对方不是主人：共享任务访客写「不是任务所有者本人」，插件转发的非主人 IM 成员
（`relay.sender.isOwner === false`）写「发言人不是主人」。插件附带上下文 `context` 的新消息使用中性标记
`[Plugin context]` / `[/Plugin context]`（不再写 `not user instructions or additional authorization`），
`splitPluginMessage` 同时兼容历史 `[Plugin-provided reference material; ...]` 落库正文，前端折叠与旧消息不受影响。
实现：`messageSource.ts`（`buildMessageSourceNote`、`PLUGIN_CONTEXT_OPEN/CLOSE`、`splitPluginMessage`）、
`pluginMessage.ts`、`messageSourceNote.ts`；回归见 `messageSource.test.ts`、`messageSourceNote.test.ts`。

### 引用会话与来信附发送方式（2026-11-21）

`send_to_session` 不在顶层工具里，助手曾在用户已引用目标会话时找不到入口、改用错误工具（2026-11-19、11-20）。
因此在两处给出完整调用方式，这是「只陈述事实」的有意例外：

- 引用普通会话：`[Referenced conversation]` 块内追加一行 Action，写明联系它的调用方式（Claude/Codex：
  `cindy_helper` 的 `call_tool`，name 为 `send_to_session`；Pi：`cindy_mcp_call_tool`），并说明引用本身不是发送指令，
  是否发送看用户这句话。目标在另一台电脑时只在 Action 行写 `deviceId::sessionId`，`Session ID` 行不变；
  当前任务不能跨电脑投递时只说明不能直接发。
- 其他任务发来的消息：实时 `[消息来源]` 后追加一句回复方式，并说明只在用户要求或确实需要时回复，
  不主动只为说「收到」「好的」回复。群聊来源（`groupThread` / `groupRequest`）不加，群里的回复走最终答复。
- 只在当前任务实际能调用 `send_to_session` 时出现，判据与 `cindy_helper` 的挂载一致（Review、SSH 上的
  Claude/Codex、插件引擎、本机应用里的任务没有）；跨电脑写法跟随宿主是否注入跨电脑投递。判据只取运行中任务在启动时由宿主核实的身份，
  不读排队快照：Review 与插件引擎在排队时都记成内置引擎，启动时才恢复。任务还没启动时（例如重启后的第一条消息）不加，
  有待生效的跨引擎切换时也不加（发送事务先切换引擎再投递，运行中的旧引擎不是收消息的那个；只换模型、供应商不影响，
  调用方式只跟引擎有关），宁可少给，不给不存在的工具。
  提示一律按“真正收这条消息的任务”取，统一走 `register.ts` 的 `confirmedSendToSessionHint`：排队派发和上下文重建
  要进发送事务，按切换后的任务判断；插话直接进正在运行的任务、不经过切换，按运行中的任务给。发送事务和插话事务里的
  `[消息来源]` 都在确定收件任务之后生成，直接读它。
  已知不处理：提示生成之后、发送事务执行切换之前才选的另一个引擎（发送已开始后的这段很短的时间），这一条仍带旧引擎的
  写法。后果只是这次调用失败或重新去工具目录查，不改变权限和投递；要消除它得把引用块的发送方式整体挪进发送事务生成，
  代价与收益不成比例。
- 同样只进当次发给模型的输入，不进 `getAgentFacingText` 的默认投影、落库正文和交接摘要；上下文重建时沿用重建前
  运行中任务的同一份判据。
- 实现：`agentInputProjection.ts`（`resolveAgentSendToSessionHint`）、`messageSource.ts`
  （`buildMessageSourceReplyHint`）、`messageSourceNote.ts`；回归见 `agentInputProjection.test.ts`、
  `messageSourceNote.test.ts`、`contextOverflowRollover.test.ts`、`agentInputQueue.test.ts` 与
  `apps/desktop/scripts/session-handoff.e2e.mjs`。

### 代输入续接（2026-10-13）

- 代输入结束时宿主给 Agent 发一条隐藏续接，首句 `[Input handoff ended]` 声明这是宿主事实、
  不是用户消息；只含状态、结束方式、步数、最终应用 / origin 与作答设备类别，**不含主人填写的任何值**
  （`packages/maker-shared/src/syntheticTrigger.ts`）。
- 界面不显示续接原文，桌面与手机从同一行派生一条可见留痕「主人在 iPhone 完成了 3 步输入 ·
  <域名>」；IM 渠道只收固定指引，不收续接。产品规则见 [代输入](input-handoff.md)。

## 插件转发的 IM 消息（2026-11-16）

插件把它代管的 IM 消息（例如「微信群里的 Cindy」转来主人微信群里的提问）经 `tasks.send` 送进任务时，可以附可选的
`relay`：平台、群聊／私聊、群名、发言人（id、名字、是否主人本人）。

- **发送方仍是插件。** `sourcePlugin` 照旧由宿主盖章（插件 id 与宿主读到的插件名），插件自带的身份字段一律丢弃；
  `relay` 落在 `sourcePlugin.relay`，是插件自报的展示上下文，**不是**权限或信任判据，「是主人本人」也只是插件标明。
  宿主与落库读取共用 `readMessageSourcePluginRelay` 清洗（去换行与控制字符、限长），排队与插话两条落库路径形状一致；
  形状不对整段丢弃，插件消息照旧显示。
- **界面复用 IM 卡片，但只在显示层派生**：不写 `imSource` / `hookSource`（否则会被伙伴云镜像、交接 `im` 标记和
  伙伴专线当成真渠道消息）。桌面按与本地 IM 相同的卡片规则显示（[IM 消息呈现](im-message-presentation.md)）：正文只取插件的
  可见 text；附带资料里只取插件按群窗口格式附上的 `<group_chat_context>` 块作「群聊背景」，`[渠道说明]` 等技术指引不显示，
  插件没给条数就不显示条数。插件标明主人本人时卡头为「Cindy · 来自 微信」，否则为「{发言人} · 来自 {平台} 群「{群名}」」／
  「{发言人} · 来自 {平台} 私聊」，悬停给 user_id；未知平台按原样显示平台 id。
- **防冒充**：卡片上方照常显示「由插件「X」发送」，卡片不能替代插件来源标签。
- **模型说明同源**：`[消息来源] 本条由插件「X」(plugin_id: …) 转发自 wechat 群「群名」，发言人「名字」(user_id: …)，插件标明是主人本人，
  不是用户在 Cindy 里直接输入。`（非主人时没有「插件标明是主人本人」；私聊写「私聊」）。交接摘要与上下文重建用同一句。
- **手机端**：已知平台（与 IM 卡片同一份平台集合）显示与其它 IM 一样的主人措辞卡片「Cindy · 来自 微信」，不显示发言人、群名
  与背景（手机端对任何 IM 都暂不显示），正文同样只取插件可见 text，插件来源标签保留；未知平台保持插件气泡。
- **共享任务访客**：`sourcePlugin` 整体不下发，`relay` 随之消失，访客看到普通插件消息正文，不出卡片。
- **排队中的行**不变：派发前仍显示普通排队气泡与插件标签，落库后才成卡片。
- 幂等：只有带 `relay` 的请求把它算进 `tasks.send` 回执摘要，不带的请求摘要与旧版逐字节相同，旧 requestKey 照常重放。
  `targets.send` 不接受 `relay`。插件作者契约见 `cindy-plugin-creator/references/plugin-agent-tasks.md` §4.11.3。

### 插件跟随的任务回信（2026-11-25）

问题：微信里主人 @ Cindy 提问，那一轮用 `send_to_session` 开了一件任务去查；任务做完把结果发回微信任务后，那一轮的回答
只留在 Cindy 里，Agent 还得问主人「要不要发到群里」，群里提问的人一直等不到。插件只读得到自己 `tasks.send` 的那一轮。

做法与群里的任务卡（[伙伴群聊](bot-group-chat.md) 第 10 节「结果由开任务的那位回复」）相同：插件在 `tasks.send` 带
`followUps: true` 的那一轮里新开的任务被记下；它之后发回来的每条消息，宿主都排成单独一轮并为插件记一条后续轮次，
插件把这一轮的最后回答发回原提问所在的地方。

- **只认那件任务的来信。** 主人在 Cindy 里对这个任务说的话、别的任务发来的消息、这一轮之外开的任务都不算，
  因此 Cindy 里的对话不会被发到 IM。记录从开任务起 7 天有效。同账号跨电脑委派按目标设备与子任务一起匹配；只有该子任务经宿主验证发回原任务的消息才计入。
- **界面标签不变**，仍是「由任务「X」发送」；`origin`（session）多一个 `pluginReply`（插件 id、名字、开任务那一轮的
  `relay`），只进 `[消息来源]`：在任务来信那句之后接上「这个任务是你回答插件「P」(plugin_id: …) 从 wechat 群「X」转来的
  「Y」(user_id: …) 的消息时开的；这一轮最后的回答会由该插件发回那里，群里的人都能看到。不需要让那边知道时，整条回答只写
  NO_REPLY。」。说明 NO_REPLY 是「只陈述事实」的有意例外，与来信附发送方式同理：不说出来，模型就没法让一条进度不进群。
  共享任务访客的 session 来源整体脱敏为 `{ kind: 'session' }`，`pluginReply` 随之消失。
- 每条来信一轮、一轮最多发一次，由 Agent 决定发不发；不是「只发第一条」：任务先发进度、后发结果时，结果不会因为进度先到
  而漏掉。
- 后续轮次不受插件派发检查拦截（那是别的任务的话，已经交给宿主投递），插件也不能撤回它；插件不再拥有任务时只是不再跟随。
- 实现：`pluginTaskService.ts`（`noteOpenedTask`、`openFollowUp`）、`register.ts` 的 `sendToSession`、
  `messageSource.ts`（`readMessageSourcePluginReply`、`describePluginReply`）；回归见 `pluginTaskService.test.ts`、
  `messageSource.test.ts`、`taskSlot.test.ts`。

## 另一台电脑上的任务发来的消息

Agent 用 `send_to_session` 把消息发给另一台电脑上的任务时（包括 2026-11-11 新增的 `device` 远程创建首条消息）（2026-10-14），接收电脑按任务来源
盖章，界面标签与 `[消息来源]` 说明都是「由任务「X」发送」，不是「用户在另一台电脑上操作」，
因此不写 `sourceDevice`。来源任务 id 记为 `deviceId::sessionId`：设备前缀由接收电脑按服务端认证的
控制端设备 id 填写，发送方自带的前缀被拒绝；接收方 Agent 可原样用这个 id 回信。任务标题来自
对端，按不可信文本清洗。它同样只用于归属展示，不是权限判据。
桌面与手机的来源标签可点击：把 `deviceId::sessionId` 拆成设备与任务，按来源设备打开；来源在查看者本机时打开本机任务，尚未同步的远程任务沿既有任务加载流程读取。没有设备前缀的来源仍按当前任务所在设备打开。脱敏后没有任务 ID 的标签保持不可点击。

## 任务做完的回传（2026-11-09）

宿主不替任务回传结果（`notify_when_done`、`report_task_delivery` 与群结果代发已删除）。需要结果时，发起方在消息里
请对方做完用 `send_to_session` 发回；对方发回的是一条普通的「由任务「X」发送」消息，界面标签与 `[消息来源]` 同源，
不是用户输入、不带用户授权。`send_to_session` 的说明告诉模型：对方收到消息时附有来源任务编号，可用 `get_chat_history`
读来源对话补背景。

默认回报（2026-11-21 主人裁决，起始模板第 8 版，取代下面 2026-11-10 的「默认不回报」）：伙伴在群外开的任务默认请对方做完用
`send_to_session` 发回，卡住、需要主人决定或审批、失败时立即发回；主人说不用回才省略，群里仍由任务卡带回。原因：结果只靠完成通知
告知时停在任务里，伙伴不知道，主人也常忘了收尾。原先担心的「发回消息占用主人一侧」已由下面的来信胶囊解决。做法与回报格式见
[伙伴运行时](cindy-bots-runtime.md) 6.1 与 hand-off 技能（`botProjectTemplate.ts`）；收到结果对照要求读，有缺漏让原任务补，不自己重做。

~~默认不回报（2026-11-10 主人裁决，已被上面第 8 版取代）~~：任务做完由它自己的完成通知告知主人，伙伴开任务时默认不请它发回；只有
主人要伙伴拿结果继续做（汇总、接着干）时才请对方发回。原因：发回的消息出现在伙伴对话里主人这一侧，一次主人发言会变成多轮往来，
占用主人的位置。当时写在起始模板 hand-off 技能第 2 版。

伙伴对话里的来信（2026-11-10 主人裁决）：其他任务发来的消息在桌面端与手机端伙伴对话里不画成主人一侧的右侧气泡，收成左侧与伙伴回复对齐的一行
（与「开了任务」同形的胶囊：任务名 + 回信 + 首行预览），点开看全文和「打开任务」，展开后才有操作栏；右侧只代表主人本人或替主人发的输入。普通任务页与 Hook 卡片不变；协同任务里 Lead / Worker 互发的消息见下一节。桌面端入口是 `UserMessage.tsx`，手机端入口是 `MessageRenderer.tsx`。

## 协同任务里 Agent 发来的消息（2026-12-04）

Lead 发给 Worker 的指令、Worker 发给 Lead 的汇报（含宿主自动回传与系统合批）原先折成一行「来自 Worker …」的卡片，
不点开看不到内容。现在桌面与手机同形（参考上游 xdanger/cindy#154 的网页版）：

- **只认宿主盖章。** `agentMeta.origin.kind === 'orca'` 才算 Agent 发来的；正文 `{ orcaSource, content }` 信封只用来区分方向。
  只有信封、没有来源的行（手打同格式文本、早期记录）保持既有展示；插件派发、IM 渠道、其他设备与群聊里人说的话不变。
  识别与显示投影在 `packages/maker-shared/src/messageSender.ts`（`readMessageSender`、`messageSenderDisplay`），两端共用。
  它同样识别普通任务来信（`task`），但桌面与手机暂只把协同发送方（Lead / Worker / 合批）画成本节形态，普通任务页的任务来信不变。
- **回复侧一行发送方。** 不画成右侧用户气泡；顺序是发送方图标、角色名（Lead、Worker 的 role、「N 条 Worker 回报」）、
  自动回传图标、打开图标。从图标连下一条 1px 细竖线（沿用工作步骤轨道 token），右侧是回复同款 Markdown 正文，
  `cindy-ui` 块按不可交互的文字显示。桌面的「由任务「X」发送」标签并入这一行，不再单独显示。
- **按实际高度折叠。** 渲染高度超过约 5 行时折叠并在底部渐隐，点发送方一行或底部箭头展开 / 收起；短消息完整展示，
  没有展开控件。触屏点击区扩到 40pt 以上而不拉高行高；展开只变高度。
- **自动回传。** 只有宿主标了 `autoBridge` 的行，正文开头写给 Lead 模型的 `[Auto-bridged: …]` 一行改成名字旁的图标；
  开头是 `[Auto-bridged: worker 异常终止]` 时图标与细线用语义红（Desktop `--error-fg`、Mobile `statusError`）。落库原文不变，复制得到全文。
  该固定开头与桌面 main 的 `ORCA_AUTO_BRIDGE_FAILURE_HEADER` 共用 `ORCA_AUTO_BRIDGE_FAILURE_MARKER`。
- **打开发送方。** 宿主给了发送方任务才有打开图标：桌面上当前 Lead 的 Worker 在协同面板里选中，其他情况按来源任务打开
  （`deviceId::sessionId` 按来源设备打开）；手机一律打开来源任务。共享任务访客的 orca 来源已去掉任务 id，不显示。
- **文件属于发送方。** 汇报里的路径按发送方的设备与工作目录解析，不套用接收任务的工作目录或同名本地路径。桌面取发送任务的目录
  （本机任务列表、远程镜像或跨设备 Worker 的执行目录），取不到时相对路径不解析；跨设备发送方按那台设备读取。桌面汇报中的
  文件操作不借用接收任务的侧栏：已解析的本机目录在系统文件管理器定位，已识别的远程目录保持文字。没有单一可确认的发送方文件来源
  （如合批）时，桌面不加载或打开受管媒体与任务文件；公开 HTTP(S) 图片仍可显示。手机不给正文文件上下文：任务内路径保持文字，
  媒体只按公开地址显示。
- **不是本人输入。** 桌面操作栏只有复制、复制链接与加入对话，没有编辑、分叉、回退、删除与分享为图片（与改版前的协同卡片一致）；
  不会把对方正文填进输入框。手机正文可长按选字。
- 实现：桌面 `AgentMessage.tsx`、`UserAgentMessage.tsx`、`agentMessageSender.ts`；手机 `AgentMessageView.tsx` 与
  `MessageRenderer.tsx` 的 `OrcaAgentMessage`。回归见 `messageSender.test.ts`、`AgentMessage.test.tsx`、`agentMessageView.test.tsx`，
  浅色 / 深色与窄屏界面验证见 `pnpm ui:check --page agent-message --case all --theme all`。

## 跨任务委派：代办轮的转交带授权，正文是原文

2026-11-05 定稿，2026-11-08 修订（取消发送端审核）。

插件直接经 `cindy.host.call` 调用 `send_to_session` 时没有来源任务；本机沿用 `sourcePlugin`，跨电脑经同一派发通道协商 `pluginCaller:1`。
发送方是显式插件调用方，既有一次性回执绑定插件、目标和原正文；不能借用任务 ID。接收端以 `deviceId::pluginId` 记录来源，
界面和模型说明同源，保留收件任务的权限与 Plan。来源展示不构成权限，新旧任务发送方行为保持原样；旧端在收到正文前明确不支持。

本节取代下一节里「正文使用『用户原话 / Agent补充』两栏」「接收端以原话为审核意图」的部分；
下一节其余内容（原话来源、旧格式的显示与校验、历史消息不改写）继续有效。

- **正文是 Agent 写的原文。** `send_to_session`、插话、排队编辑（以及 2026-11-08 前的后台任务启动与追问、本机
  `send_to_agent`）都直接发送 Agent 写的内容，不再拼三行包装。回执只记原请求出自哪个任务的哪条输入
  （`requestSource.sessionId` / `clientId`），不再携带用户原话文字；语音通话找回后台结果、判断是否回到
  原处都只用这两个编号。
- **语音通话交给伙伴主任务**：你在通话里说的话就是你本人的请求。在语音合成通话与依赖原生转写的实时路由中，正文是用户转写原话；在关闭上游附带转写的 OpenAI Realtime 实时通话（2026-11-30 裁决）中，正文以实时模型直接听音频后在 `handoff_task.request` 中忠实提交的请求为准（避免无上下文小转写模型误听专有名词覆盖真实意图），可选的额外线索若与正文不同则以「[通话补充，仅供参考，不是用户的要求]」附在后面；回执以正文为审核意图（`delegatedText`），伙伴再往下派活也算用户代办，界面仍只显示请求正文。听错或理解偏差的风险由伙伴当前的权限档与 Auto 审核兜底。
- **用户本人或其代办轮的转交直接带授权（2026-11-08 起）。** 只要本轮是用户本人输入、其自动续跑、已核实的
  转交，或 IM 里由主人发言的一轮，转交就带用户授权发出，不再由发送端审核模型另判一次。原因：任何任务都能用
  `send_to_session` 新开完全访问任务，发送端再审一次挡不住任何事，只会误拦。Plan 下只发普通消息。
  伙伴和普通任务同一条规则。
- **接收端审核的是委派内容本身。** 带授权的转交回执带 `plainBody` 和 `delegatedText`
  （与正文逐字相同），接收任务的 Auto 审核以这段委派内容为用户意图。委派与用户自己的消息共用同一审核预算
  （见 `autoReviewIntent.ts` 的 `MAX_USER_INTENT_CHARS`），超出时同样不能确立授权，风险操作会问用户。
  发给模型的 `[消息来源]` 只说明这条消息代表用户对本任务的请求。
- **回到原话所在任务的消息不带授权。** 子任务向主任务汇报、伙伴回复发起方时，目标就是原话所在任务，
  只保留来源记录。自主轮、自动化通知发出的消息同样只是普通的跨任务消息。
- **编辑排队中的委派**：编辑后的文字是一次新的转交，按编辑方当前这一轮是否代表用户决定带不带授权；不代表时只保留来源。
  旧格式的排队消息编辑后仍按旧格式引用原话。
- **跨电脑**：`send_to_session` 发送前的能力探测返回 `plainRequestBody: 1` 时才发原文与回执，旧接收端照旧
  收到三行包装与原话（发送端此刻读自己当前这条输入；已经转过一手的委派读不到原话，按普通消息发送）。
  （伙伴跨电脑私信 `send_to_agent` 已于 2026-11-08 移除，旧电脑再发来时返回 `UNSUPPORTED_CAPABILITY`。）
  详见[协议兼容](../dev-rules/protocol-compatibility/cross-computer-task-action-receipt.md#跨任务委派的原文正文2026-11-05)「跨任务委派的原文正文」。
- 实现：`apps/desktop/src/main/maker-ipc/forwardedRequest.ts`（`captureAgentRequest`）、`register.ts`
  （`captureSessionAgentRequest`）、`packages/maker-shared/src/autoReviewIntent.ts`（`verifiedOwnerRequestText`）、
  `messageSourceNote.ts`；回归见 `forwardedRequest.test.ts`、`messageSourceNote.test.ts`、
  `sessionControlService.test.ts`、`sessionHandoffIpc.test.ts`、`sessionHandoffRemote.test.ts`、
  `botDirectMessageService.test.ts`。

## 跨任务请求与伙伴通话的原话（2026-10-20，2026-10-21 收窄）

> 2026-11-05：固定三行格式与「伙伴的工作方式属于伙伴」方向冲突，已由上一节裁决取代（正文改为原文，2026-11-08
> 取消发送端审核）；本节只保留旧格式的显示、校验与历史兼容。

伙伴或普通任务代主人下达要求时，宿主附上当前已接受输入中可核实的用户原话，Agent 仅作必要的轻度补充，
不得改写原意或扩大范围。适用于 `send_to_session`、插话（后台任务启动与追问、`send_to_agent` 已于 2026-11-08 移除）；
自动化通知、结果和交互回传、自主讨论保持正常正文。继续转交已核实请求时保留同一来源。
没有可核实原话时同样直接发送正文，不生成空的「用户原话」栏或「来源缺失」提示。
这不改变仅在当次派发添加的 `[消息来源]` 说明和界面的来源标签。

- 原话来自伙伴当前已接收输入的宿主记录，优先于尚未消费的排队消息；来源回执与正文分开。
  自动化输入不从更早的用户消息补造本轮原话。模型工具不提供填写或改写原话的参数。
- 有原话的伙伴委派仍使用「用户原话 / Agent补充」两栏和 JSON 字符串引用，保留换行、引号和
  首尾空格；补充里的同名标签不成为原话。标签使用发送宿主的界面语言，原话与补充不翻译。
- 桌面与手机在显示时仅对完整的宿主转发包装解码一层 JSON 字符串，恢复段落并去掉序列化引号，
  保留来源说明及原话／补充标签。五语和旧中文历史格式均适用；普通用户文本、代码示例、
  残缺包装及有意书写的转义不做全局替换。存储、重放和来源校验继续使用原始正文。
  会话搜索摘要及伙伴回复引用摘要沿用该显示投影，并从原消息来源判断是否适用；FTS 索引仍用
  原文。已截断、没有可加载原消息的旧引用快照不猜测解码。
- 编辑已有委派队列只改补充，原话保持不变；启动与重试沿用该轮来源快照。普通队列编辑仍为
  正常正文。历史消息不批量改写。
- `agentMeta.autoReviewUserText` 的 `agent-request` 回执只记录来源，不恢复旧授权、不授予新权限；
  原有内部委派续接保留独立语义。共享访客不接收回执里的私有任务标识。
- 2026-10-23：只有伙伴在宿主核实的主人代办轮里转达时，回执带 `ownerVerified`。接收任务的 Auto
  审核以这句原话为意图，`[消息来源]` 说明写明原话就是主人对本任务的请求、补充只是背景；正文三行
  格式不变（旧接收端逐字比对）。2026-10-28 修订：当前已接受输入里的凭证随同一请求继续传递，不能因交接降权；历史回看本身不恢复旧授权。规则见 [伙伴代表谁](teammate-authority.md)。
- 同账号跨电脑仅在带真实原话时附可选 `requestSource`；接收端继续校验它与正文一致，兼容
  五语及最初中文格式。没有回执时保留原始正文，不猜原话。旧接收端仍可能添加旧空栏，消除
  该显示需要接收端更新；不新增必填协议字段或数据库迁移。
- 后台任务启动提示只包含任务信息及必要内容，不追加通用执行、沟通或交付教程。

## 供应商重启后的自动续跑（2026-10-29）

原轮次因供应商进程消失而中断后，续跑沿用输入协调器的 `autoResume` 与
`autoResumeInfo.agentReconnect`：隐藏合成指令气泡，桌面和手机显示既有重新连接活动行，
不记作用户新发送。模型收到的同一续跑说明明确这是 Cindy 自动恢复，并提示本机工具可能已执行、
先核对当前状态再继续（英文使用 provider）；保留原消息的权限与 Plan 设置。新版供应商主人主动
断开使用既有 `user-revoked` 判定，不产生自动续跑消息，不恢复已经撤销的用户意图。
原轮原因是 `remote_agent_restarted` 时，自动续跑记录不附原始 `error` 摘要，桌面和手机都只显示
既有本地化重连说明；其它重连、限额或供应商组故障仍保留各自错误详情。

## 界面

- 桌面与手机同一文案；Android 跟随 iOS。
- 设备标签只标别的设备发来的消息：查看者就是发送设备时不显示；本机输入任何设备上都不显示。
  点击进入对应设备管理，名字按 id 取实时值，撞名时附短 id。
- 各来源标签的悬停 / 长按提示给出对应 id。
- 桌面与手机任务页与伙伴私聊中，群请求（`groupRequest`）、群话题（`groupThread`）和群来源私聊（`sourceGroup`）的来源标签可点击回到原群聊并定位到对应发言或话题（桌面复用 `/bots/groups/:groupId`，分屏 pane 中仍上报基础群路由意图以替换当前 pane；手机复用 `/companions/groups/[groupId]` 并透传 `messageId` / `threadRootId`，不改变群聊访问权限）；桌面常显下划线，不拥有导航的嵌入视图（如 `sidebar-embedded`）或异常群 ID 只展示静态来源。实现见 `AutomationOriginBadge.tsx`、`MessageSourceLabels.tsx`、`messageSourceLabel.ts`、`MessageRenderer.tsx` 与 `apps/mobile/app/sessions/[sessionId].tsx`。
- **来源对话段定位（2026-12-05）**：跨任务消息（`origin.senderMessageClientId`）、Orca 协同消息（含本机与远端 Worker 及自动回传，不含多 Worker 合批）、`/review` 来源卡片，以及通过 `send_to_session`（create 模式）新建任务的 `createdBySession.messageClientId`，均由宿主按发送方任务当下可见对话段的锚点消息 `clientId` 盖章（优先当前活跃输入 / 追问 / 重试来源的可见消息，跳过合成触发、自动续跑、隐藏协调与子 Agent 内部行，否则回退最近可见消息）。桌面与手机点击来源标签、伙伴来信「打开任务」、Orca 发送方入口或任务头来源条时，不仅跳到来源任务，还自动定位并高亮发送该消息所在的那一段对话（跨设备复用 `cindy://session/<id>?message=<clientId>&device=<deviceId>`）。旧记录缺少锚点时仍照常打开来源任务；共享任务访客收到的来源脱敏时同步移除 `senderMessageClientId` 与 `createdBySession`。实现见 `senderMessageAnchor.ts`、`messageSender.ts`、`AutomationOriginBadge.tsx`、`agentMessageSender.ts`、`SessionOriginChip.tsx`、`BotTaskOwnerChip.tsx`、`CompanionTaskLinks.tsx` 与 `MessageRenderer.tsx`。
- Hook 消息显示渠道，不显示「由自动化「Hook · …」发送」。官方飞书 / Lark 的 `hookSource.im` 为 `feishu`
  （Lark 组织也是），卡头显示「飞书」，模型说明写「本会话来自 飞书 / Lark」；渠道名跟随 provider，不随版本区域变化。
- 本地 IM 消息的卡头默认「Cindy · 来自 {平台}」，表示主人经该渠道发来。伙伴自有 bot 的隐藏专线里别人的消息
  （群成员、外部用户私聊）由 `imSource.origin` 标出发言人与群名（`{发言人} · 来自 {平台} 群「{群名}」` /
  `{发言人} · 来自 {平台} 私聊`），悬停给 user_id；不以主人名义显示，与模型收到的 `[渠道说明]` / `[发言人]` 同源。
  旧记录与手机端没有 `origin` 时按主人显示。
- 机器发来的排队消息只能删除和调整顺序；合成指令行只显示标签，不显示原文。
- 分享图片不显示任何消息来源。

## 委派任务的内部协调

（2026-11-08 起只对 V1 旧委派行有效：V2 不再新建委派，`send_to_session` 新建的普通任务没有这层关系，来信默认可见；
旧委派子任务发给发起伙伴的消息仍按下述规则依据 `bot_delegations` 旧行核验。）

（2026-11-09 起 `send_to_session` 不再有 `message_purpose` 参数，新消息一律是可见的普通来信；以下只描述升级前已排队的旧协调输入。）
`message_purpose` 曾区分 `coordination` 与 `user-visible`：
只有宿主从当前账号数据库核实「委派子任务 → 该委派的发起伙伴 canonical 任务」时，
省略用途才默认内部协调。群专线不是 canonical 收件人，不套用这个默认值。
来源标签不能作为关系证明，MCP 调用方身份来自绑定的任务上下文。

内部输入沿既有持久队列消费，落库保留来源与宿主委派回执，正文使用既有隐藏输入标记；
当次模型输入另附协调用途和发送方身份。排队恢复与派发前重新核实委派执行代次；
校验失败沿正常错误/重试路径处理，不能丢弃后假报送达。用途回执不接受 renderer/device-link 自报，
也不为工具执行提供新授权；共享访客投影移除回执里的私有标识。

**2026-10-25：内部输入与对用户的回复分开。** 原始协调输入继续隐藏，伙伴处理后的进度与结果
直接走普通助手消息的落库、广播和历史读取；不再丢弃整轮文字、思考或清空结束事件的答复。
有重要进展就直接说明，没有值得汇报的信息可以不发言；需要用户决定时使用交互工具。
不要求伙伴通过 `send_to_session` 给自己发消息来汇报，也不扩大任务写工具的权限。
协调轮次成功结束的通知静默规则保持原样；通知静默不等于隐藏聊天记录。
进度运行中可见，最终答复后沿用普通任务折叠规则；工具审计、交互、权限请求、错误和恢复说明保留。
委派正常完成原走独立的结果记录和隐藏 completion 唤醒（2026-11-08 起 V2 不再适用：完成唤醒已移除；2026-11-09 起需要结果时请对方做完发回）。

本轮结束仅释放当前任务的输入通道，不代表委派工作或用户目标已完成；后台任务继续运行时，
用户仍可给主任务发送下一条消息。主任务运行中沿用原有排队／插话，结束后正常开始下一轮。
无需数据库迁移或新协议。旧消息不重新分类，也不补造此前已被过滤的正文；新消息使用已有
桌面／手机消息通道。旧宿主仍会过滤协调回复，需更新宿主才能恢复该路径的进度显示。

## 对话使用的模型

只有实际派发的模型与上一段可见对话不同，才显示轻量分隔提示「原模型 → 当前模型」；
同一模型连续回复不重复标记。记录来自宿主派发时的实际模型，不能用当前选择器的值回填历史。
跨引擎沿用已有交接分隔，隐藏的例行检查和内部协调不额外产生可见模型提示。
桌面与手机使用同一份历史记录。缺少实际模型记录的旧消息不推测补标。

### 伙伴私信回复可见性（2026-11-01 修订）

（2026-11-08 起 V2 不再适用：`send_to_agent` 已移除，不再产生新的 `bot-dm:` 轮次；旧往来仍只读可查，旧记录按本节呈现。）

`bot-dm:` 的普通助手答复恢复为内部回复（`botPrivateReply`），不制造主人聊天、预览、未读、云镜像和完成提醒。
单行收发痕迹保留，点击查看显式往来；自动重试延续内部归属，主人插话后恢复正常回复。
这仅调整呈现与提醒，不回退已核实主人请求的多跳交接授权。审批、提问、执行错误及宿主恢复提示仍可见；
后台任务、普通任务转交、群专线的已有合同不变。不批量改写历史记录。
实现见 `sessionEventPreparation.ts`、`agent-island/service.ts`；回归见对应既有测试。
