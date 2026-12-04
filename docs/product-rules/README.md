# 产品专题

[核心产品原则](core-product-principles.md)解释长期取舍，下列专题维护具体契约。改动涉及某个
主题时先读正文。这里只记录 Cindy 特有的决策与理由，临时待办留在跟踪系统，不要求每篇套用
同一份验收清单。

实现与发布状态以专题正文为准：旧索引对供应商组“方案，未实现”的说法已被
[供应商组](provider-groups.md)的分阶段实现记录取代，不据此推断生产已部署；供应商分享的
跨区域能力仍由服务端开关控制、默认关闭，见[供应商分享](provider-sharing.md)。

| 主题 | 正文 |
| --- | --- |
| Agent 管理用户自己的资源、跨电脑工具与能力发现 | [Agent 与用户同权](agent-user-parity.md) |
| 任务、对话、消息的用户称谓 | [命名](task-and-conversation-naming.md) |
| 消息发送、来源标签与模型说明 | [消息来源](message-source.md) |
| IM 上下文展示与完成未读 | [IM 消息呈现](im-message-presentation.md) |
| IM 工具授权、多端确认与暂停回执 | [IM 权限确认](im-permission-confirmation.md) |
| Telegram 命令、消息、附件与官方／个人 bot 差异 | [Telegram 能力台账](telegram-bot-parity.md) |
| 通知上的按钮：在锁屏与 Apple Watch 上允许一次、拒绝、回复 | [通知上的按钮](notification-actions.md) |
| 登录、密码、验证码等主人代输入 | [代输入](input-handoff.md) |
| 隐私屏：用遮罩代替锁屏、远程控制时遮住屏幕、退出后保护，以及「离开电脑时」设置 | [隐私屏](privacy-screen.md) |
| 邮件卡的收件人与编辑、发送确认、深浅色、已读标记与头像权限 | [邮件卡](mail-card.md) |
| 目标运行、补充消息、停止与手机 `/goal` | [目标模式](goal-mode.md) |
| 自动任务与目标任务的生命线：归档后恢复、归档前确认、失败后手动继续 | [归档与自动化](archive-pauses-automations.md) |
| 自动化被 Webhook、GitHub App 事件叫醒：接收地址、发送方、合并与可靠性 | [Webhook 触发](schedule-webhook-trigger.md) |
| 插件提供的事件（消息、邮件等）叫醒自动化，不需要账号或地址 | [插件事件触发](plugin-event-triggers.md) |
| 用量上限、重置时刻与自动继续 | [用量上限](usage-limit-auto-continue.md) |
| 断网、代理失效与重启后的无人值守自动恢复 | [断网与重启自动恢复](network-outage-auto-recovery.md) |
| 任务模型、来源、推理强度与 Fast | [运行时控制](session-runtime-control.md) |
| 插件执行引擎（ACP）、插件路由模型与插件任务选模的边界与能力台账 | [插件引擎与插件模型](plugin-engines-and-models.md) |
| 共享任务、跨账号访客与成员权限 | [共享任务](shared-task-mode.md) |
| 普通任务的长期记忆：账号级与项目两份、按仓库归并、索引预算、按需整理、记忆页与保存回执 | [Cindy 记忆](cindy-memory.md) |
| 伙伴身份、生命周期、fallback、伙伴项目、Skill / MCP 与开任务 | [伙伴运行时](cindy-bots-runtime.md) |
| 伙伴的工作方式属于伙伴：专属工具盘点、通用化方向与待裁决条款 | [伙伴专属能力台账](teammate-capability-ledger.md) |
| 伙伴的来源与操作权限（2026-11-08 起不加伙伴专属权限门）、转达主人原话 | [伙伴授权](teammate-authority.md) |
| 伙伴跨电脑身份、主力电脑、云端对话与资料 | [云端伙伴](cloud-companions.md) |
| 伙伴群聊、群专线、分工与手机群聊 | [伙伴群聊](bot-group-chat.md) |
| `/review`、成果快照、Finding 与复核生命周期 | [成果复核](review-product-direction.md) |
| 区域、构建身份、端点与版本文案 | [区域与版本](region-and-editions.md) |
| 模型资料、目录下发、窗口、价格与默认值 | [模型架构入口](../dev-rules/model-catalog-maintenance.md)、[资料优先级](model-metadata-precedence.md) |
| 辅助模型全部不可用时的提示与插件任务的退回 | [辅助模型提示](auxiliary-model-health.md) |
| 本地模型候选、包装、硬件与推荐 | [本地模型](local-model-selection.md) |
| 供应商连接、状态、操作与用量 | [供应商设置](provider-settings.md) |
| 跨账号供应商分享、申请、审批与管理 | [供应商分享](provider-sharing.md) |
| 供应商组、选电脑策略、转发与用量 | [供应商组](provider-groups.md) |
| 远程供应商在本机执行命令与文件操作时的权限确认、两台电脑的分工 | [远程执行的权限确认](remote-execution-permissions.md) |
| 模型组：把已有来源合成路线与模式、新任务选来源 | [模型组](model-groups.md) |
| 自动选择怎么分层：智能路由、电脑组、订阅账号与故障接替谁先谁后 | [自动选择总览](auto-selection-overview.md) |
| 同一供应商内的 Claude / Codex 多订阅账号、目录与分配；单独供应商与合并／拿出 | [供应商内的订阅账号](subscription-account-pools.md) |
| 媒体模型资料与发布兼容 | [V4 全类型规范](../model-registry-v4-media.md) |
| 文档成果、四格式与插件增强 | [文档工坊](document-workshop-quality.md) |
| 新电脑迁移插件、技能、设置与经确认的密钥 | [迁移助理](new-device-setup-migration.md) |
| 首次登录后的综合引导：认识 Cindy、迁移、连接模型、导入本机已有内容 | [开始引导](first-run-guide.md) |
