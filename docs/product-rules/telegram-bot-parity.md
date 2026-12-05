# Telegram 任务结果回传

> **读取时机**：修改个人或官方 Telegram 的任务回复、后台轮次回传或群聊授权之前
> **适用路径**：`packages/lizi-im/src/telegram/**`、`apps/desktop/src/main/im/telegram/**`、`apps/desktop/src/main/hook-control/**`

个人 Telegram 与官方 hook 的后台结果、代输入续接和远程后台命令唤醒使用同一套 [IM 轮次与续接回传规则](../dev-rules/im-turn-flow.md)。仍属于原入站轮次的结果不另发；回传不扩大渠道权限。
