# Telegram 任务结果回传

> **读取时机**：修改个人或官方 Telegram 的任务回复、后台轮次回传或群聊授权之前
> **适用路径**：`packages/lizi-im/src/telegram/**`、`apps/desktop/src/main/im/telegram/**`、`apps/desktop/src/main/hook-control/**`

个人 Telegram 与官方 hook 的后台结果、代输入续接和远程后台命令唤醒使用同一套 [IM 轮次与续接回传规则](../dev-rules/im-turn-flow.md)。仍属于原入站轮次的结果不另发；回传不扩大渠道权限。

桌面端主动外发（`cindy_im` / `im-outbound-v2`）：个人 Telegram 与官方 Telegram 服务端同步支持原生 GFM 表格渲染（优先 `sendRichMessage`，4xx 回落按 CJK 宽对齐的 `<pre>` 等宽表格，超长表续段自动补表头）、编辑、批量撤回（校验 bot 归属）、表情回应、置顶、本地群窗口读历史与原生投票；官方通道需两端协商 `im-outbound-v2`，旧服务端优雅降级回 `im-outbound-v1`，详见 [`im-outbound-messaging.md`](../dev-rules/protocol-compatibility/im-outbound-messaging.md)。

## 视频附件

官方 Telegram 任务回复可用 `[成片](xdt-file:///工作目录/成片.mp4)` 指定本地文件，或在最终回复的 Markdown 链接中使用工具返回的 `cindy-media://` 视频地址。只在工具结果里出现的视频不自动发送。单个视频上限为 20 MiB，每轮全部附件合计最多 30 MiB、8 个。无法读取或超限时，回复列出未发出的附件。

个人 Telegram 机器人通过 `cindy_im.send_file` 发送 MP4 时默认使用视频消息，设置 `as_document: true` 可按文件发送。Telegram 明确拒绝 MP4 格式时回退为文件，网络超时或限流不触发回退。
