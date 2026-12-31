---
title: "从聊天软件给 Cindy 发任务"
description: "在 IM 机器人设置中连接聊天渠道，验证第一条消息。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/ImBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/WechatBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/HookConnectionsSection.tsx"
  - "apps/desktop/src/renderer/components/settings/FeishuBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/FeishuReplySettings.tsx"
  - "apps/desktop/src/renderer/components/settings/FeishuCardSetupLinks.tsx"
  - "apps/desktop/src/renderer/components/settings/TelegramBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/DiscordBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/ImChatSettingsSection.tsx"
  - "apps/desktop/src/main/im/shared/turnRunner.ts"
  - "apps/desktop/src/main/im/wechat/taskStore.ts"
  - "apps/desktop/src/main/localDb/worker/opHandlers/wechatTx.ts"
  - "apps/desktop/src/main/hook-control/outbound.ts"
  - "apps/desktop/src/main/mcp-integrations/imOutboundAdapters.ts"
  - "packages/lizi-im/src/telegram/index.ts"
verified: 2026-12-17
verifiedRevision: 50b6f4c3becea4a4747593f637c2879fe0544ad2
---

在桌面打开 **设置 → IM 机器人**，选择自己的聊天平台。可选方式随账号、版本和服务配置而变化。

| 平台 | 如何开始 |
| --- | --- |
| Slack | 在 Slack 项中打开工作区连接入口，在浏览器确认工作区和授权账号。 |
| 微信 | 打开微信连接项，按页面提示扫码并在手机上确认。 |
| 飞书 / Lark | 选择对应服务，可按页面提供的扫码方式连接，或填写自建应用的 App ID 和 App Secret。 |
| 钉钉 / 企业微信 | 使用自己的机器人时，按设置页指引在平台创建机器人，把相应凭据填入设置表单。 |
| Telegram / Discord | 创建机器人，把平台签发的 Bot Token 填入设置表单，按要求指定可以发起任务的用户。 |

保存后在目标平台私聊机器人，发送「回复：已连接」。收到回复再测试群聊。在群里使用时，将机器人加入目标群并按设置中的唤起方式发送消息。

## 在飞书私聊中分开讨论多个问题

在飞书 / Lark 连接的回复设置中打开「私聊话题」。在私聊主界面分别发送两个问题，机器人会在各自的话题下回复。要继续追问，请在对应话题里回复。此开关默认关闭，不影响群聊。

## 给自建飞书 / Lark 机器人开通卡片

在设置的连接卡或伙伴的渠道页展开「权限配置指南」，复制权限 JSON。打开「权限管理」，选择「批量导入/导出权限」→「导入」，粘贴 JSON 并申请所需权限。读群历史需单独申请。要使用卡片按钮，打开「配置卡片回调」，选择长连接并添加 `card.action.trigger`。按后台提示在「管理版本」发布新版本。

## 怎样让指定飞书群的成员免去逐次审批？

连接个人飞书机器人后，在「设置」→「IM 机器人」→「飞书 / Lark」→「你自己的机器人」中展开目标群。打开「群成员也能提问」，将本群权限设为「完全访问」。在「群成员权限」中选「所有群成员都按本群权限执行（和我一样）」，核对群名和风险后点「确认放开」。同一群的话题共用这项设置，无需逐个授权。

**只向完全信任的群开放。** 现在和以后能提问的成员在该群及话题的完全访问任务中都可以运行本机命令、读取、更改或删除文件、调用已授权的插件和发送数据。命令能使用宿主进程的系统权限，工作目录不是安全沙箱。成员仍不能使用绑定人专属的管理命令。平台授权、其他设备和外部账号的独立权限仍然有效。飞书文件工具仍只允许成员回传当前任务工作目录内的文件。

- 授权跨新任务和重启保留。已有任务若权限更低，仍按该任务的权限执行。计划模式下不会免审批。群成员连续提问次数独立生效。需长时间离开时可将「你不在时最多连续回答」设为「不限」，这会持续消耗模型配额。
- 账号本人无需在线点确认。运行 Cindy 的宿主、机器人、模型及所用工具需保持可用。
- 改回「最高按自动审批执行」即可撤销。关闭成员提问或将本群从「完全访问」调低也会清除授权。更换绑定或升级后若旧授权无法核实，需重新选择一次。Cindy 会尝试中止使用旧授权的操作，但无法撤回已发送的数据、已执行的命令或独立启动的进程。

## 在飞书群话题里怎么让机器人收到引用的视频？

在「设置」→「IM 机器人」→「飞书 / Lark」→「你自己的机器人」选择「开新任务」，在「群聊和私聊」展开目标群，勾选「接收话题中引用的视频」。默认关闭，关闭时仍按原来的近期消息范围处理话题附件。

在同一话题内直接回复视频并 @ 机器人。开启后，Cindy 会按引用优先获取这条视频或以文件发送的视频，单个不超过 30 MiB，计入本轮的文件数量上限。仍需有提问和读取资源的权限。单独发视频不会启动任务，普通群聊引用不受此开关影响。视频作为附件提供，能否分析画面取决于所选模型和工具。

## 如何在飞书、Slack 或 Discord 一次发多份附件？

可以直接说「把成片、封面、配乐和项目文件按这个顺序发到这里」。官方机器人支持分块上传时，Cindy 按最终回复里首次引用的顺序交付附件，同一个文件只发一次。单个附件的上传上限为飞书 / Lark 30 MiB、Slack 1 GB、Discord 20 MiB。聊天所在组织也可能有额外限制。视频过大时，Cindy 会尝试在本机制作压缩副本，保留原片。

上传进度达到 100% 表示文件已经传给中转服务。若提示部分附件未确认送达，请先查看聊天记录，再让 Cindy 只补发缺少的文件。旧版连接仍有单个附件和整批大小限制。

## 怎么让 Telegram 机器人发视频？

告诉 Cindy「把这十条 MP4 原片按顺序发到这里」。官方机器人支持分块上传时，每个视频或文件最多 50 MiB，可以一次发多条。超限视频会尝试在电脑上生成压缩副本，保留原片。看到「附件发送不完整」时，可以只让 Cindy 重发列出的文件。若提示送达状态未知，请先查看聊天记录，避免重复发送。旧版连接仍有单个视频 20 MiB、每轮合计 30 MiB 和 8 个附件的限制。

使用个人机器人时，MP4 默认按视频发送。需要保留原文件时，可以说「把 MP4 作为文件发送」。

## Telegram 群里提示引擎无法确认权限怎么办？

群消息可能包含其他成员的发言和附件。在飞书 / Lark 群里，当前消息和被回复消息的附件会直接交给 Cindy；更早的附件只列出名称和来源消息，Cindy 需要时再读取。想让 Cindy 直接看图或听音频，请回复那条消息再提问。

需要逐条确认权限时，Cindy 会在发送前检查引擎能力。开启智能路由的自动切换后，Cindy 会尝试使用同组的其他可用引擎，保留原消息和权限要求。

如果仍然提示不支持，请在 Cindy 桌面端打开对应任务，点击最新错误卡上的「换个模型」，选择其他引擎（例如 Codex），然后回到原群重发消息。仅切换同一引擎下的模型可能无法解决问题。

## 飞书话题提示启动失败怎么办？

在 Cindy 桌面端打开这个话题对应的任务，查看消息记录里的错误。如果任务已经打开，错误保存后就会显示在当前对话里。如果已有可公开的原因，例如订阅账号用量已达上限，话题提示和任务记录都会显示它。

## 怎么关闭个人微信的长任务提醒？

在个人微信设置中关闭「长任务处理中提醒」，就不会再收到「任务仍在处理中」这条定时消息。微信仍会显示「正在输入」，也会收到正常回复、提问、授权请求和任务完成或失败的通知。这个开关默认开启。

## 微信提示消息排队已过期怎么办？

如果前一条消息还在处理，后续消息会在同一任务里排队。从收到起满 30 分钟仍未开始处理时，Cindy 会在微信中提醒你，并在原桌面任务中留下过期记录。请重新发送这条消息及其附件，过期消息的暂存附件会被释放。
