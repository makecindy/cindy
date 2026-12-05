# 普通 IM 问题卡（2026-11-13）

双方协商 `im-question-cards-v1` 后，官方 Slack、飞书／Lark 可以用
`interaction.request` 的可选 `questionMode: blocking | async` 与 `questionCode`
承载普通 `ask_user_question`。同一 interactionId 可更新正文和按钮；无选项时 buttons
允许为空。非 question 请求不能带这些字段；旧请求的校验和权限语义不变。
文字答案只允许放在 `interaction.decision` 的 `buttonId=question:reply`＋`answerText`。
终态 `interaction.cancel` 仍是最终答案的权威收口。两仓使用同一 protocol-notice fixture。

新客户端只有在 server welcome 宣告能力后启用；新版服务端接收不含可选字段的旧请求
保持原呈现。客户端与 Slack／飞书服务端可独立升级，无数据库 migration 或新环境变量。
需要两端都升级并重新握手才能启用；本地测试通过不代表已部署。

## 飞书任务卡

当前飞书轮次通过内建机器人的外层工具 `interactive_card` 发卡，轮次结束后原任务仍可续写已有卡片。个人机器人使用自己的应用身份创建和更新 CardKit 实体。
官方飞书连接须在 hello 和 welcome 都声明 `feishu-cards-v1` 后使用新帧。旧节点继续使用原有普通问题卡，
通用卡工具返回 `CARD_UNSUPPORTED`。QQ 和其它渠道沿用各自的问答入口。

- `feishu.card.request` 与 `feishu.card.result` 配对。原派发的 `requestId` 决定会话，`cardId` 归发起任务所有。
  每次操作使用不同的 `operationId`。结果不明时带原参数和相同标识重试。
  `create` 的版本为 1，后续 `update`、`stream` 和 `close` 逐次加一。流式发送完整文本，关流确认后可更新同一实体添加表单。
- `feishu.card.submit` 包含已核实的操作者、当前绑定、卡片版本、动作名、字段和值。原生表单提交按已登记按钮名识别，
  同时核对发卡应用、卡片消息和当前归属。操作者默认是发起本轮的人，群会话可明确限定成员。群内只回显提交状态。
- 飞书事件重传沿用相同 `submissionId`，可重复动作的下一次真实点击使用新标识。一次性动作按卡片与动作名称收口。
  服务端持久收件后等待原设备，设备确认原任务队列已持久保存才回 `feishu.card.receipt` 的 `accepted`。暂时无法写入时保留重试，
  过期、撤权或任务消失返回终态拒绝。动作和字段经普通任务输入入口传递，审批继续使用已有确认流程。

绑定官方飞书任务的自动化在发送前复核主人的授权、计划定义和当前对话。最后的文字走既有的
`im.send_message`。只有两端都声明 `feishu-cards-v1` 和 `feishu-bound-card-v1`，
才可用 `feishu.create_bound_card` 新建卡片。外层请求标识关联本次调用，内层
`bound:<UUID>` 随同一张卡及其提交保存。结果不确定时保留原标识。旧服务端仍能接收文字；
运行记录分别显示文字和卡片的结果。静默结束的运行只记录“静默，未发送”。
个人飞书仍由原来的转发器发送文字、失败原因和附件。定时卡片沿用同一个转发目标，无需另行确认。

[四帧兼容样例](../../../packages/slack-hook-protocol/src/__tests__/fixtures/feishu-cards-v1.json)。
此增量只涉及飞书官方 hook。客户端与服务端可独立升级，Device Link、自建中转无需升级。
