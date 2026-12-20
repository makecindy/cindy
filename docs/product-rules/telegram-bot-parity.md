# Telegram 任务结果回传

> **读取时机**：修改个人或官方 Telegram 的任务回复、后台轮次回传或群聊授权之前
> **适用路径**：`packages/lizi-im/src/telegram/**`、`apps/desktop/src/main/im/telegram/**`、`apps/desktop/src/main/hook-control/**`

个人 Telegram 与官方 hook 的后台结果、代输入续接和远程后台命令唤醒使用同一套 [IM 轮次与续接回传规则](../dev-rules/im-turn-flow.md)。仍属于原入站轮次的结果不另发；回传不扩大渠道权限。

桌面端主动外发（`cindy_im` / `im-outbound-v2`）：个人 Telegram 与官方 Telegram 服务端同步支持原生 GFM 表格渲染（优先 `sendRichMessage`，4xx 回落按 CJK 宽对齐的 `<pre>` 等宽表格，超长表续段自动补表头）、编辑、批量撤回（校验 bot 归属）、表情回应、置顶、本地群窗口读历史与原生投票；官方通道需两端协商 `im-outbound-v2`，旧服务端优雅降级回 `im-outbound-v1`，详见 [`im-outbound-messaging.md`](../dev-rules/protocol-compatibility/im-outbound-messaging.md)。

## 媒体附件

官方 Telegram 任务回复可用 `[成片](xdt-file:///工作目录/成片.mp4)` 指定本地文件，或在最终回复的 Markdown 链接中使用工具返回的 `cindy-media://` 图片、视频、音频或 GLB 模型地址。明确列出的附件按首次引用顺序排列，同一路径只发送一次。只在工具结果里出现的音视频和模型不自动发送。双方协商 `telegram-upload-v1` 后，视频与文件使用 1 MiB 二进制分块，任务正文只带上传引用。小图仍可内联组成相册。视频与文件默认单个最多 50 MiB，不受旧内联合计限制。官方自建 Bot API 与新版桌面端同时启用大文件发送时，单文件上限为 2,000 MB（2,000,000,000 字节），超过 50 MiB 的原件作为文档发送。超限视频尝试通过可用的 FFmpeg 或 macOS 系统转码工具生成临时 MP4，成功时注明压缩副本，原片不变。上传失败、未安装转码工具或转码仍超限时，回复点名未发出的文件。旧服务端保留原有内联限制（视频 20 MiB、普通文件 10 MiB、图片 5 MiB，合计 30 MiB、8 个）。

官方自建 Bot API 支持大文件下载时，当前绑定的新版桌面端可在任务中接收最高 2,000 MB 的文件。大文件按任务和设备鉴权，校验完整性后才以本地文件交给会话。双方支持分片时，服务端异步准备文件，桌面端等待就绪后逐片读取。在当前任务和授权连接有效期间，短暂断流从中断的分片续传。取消、重试耗尽或校验失败时清理残片，未取到的附件不交给模型。收发能力分别协商，未协商的连接沿用原限制。

官方 Telegram 的正常回复、续跑、仅绑定一个 Telegram 目标的后台回传及主动发文件可复用同一连接。上传进度表示服务端已接收的字节，未收到分块确认时仅重试当前块。最终发送结果未知时先核对聊天再重发。上传不创建公开下载链接。详见[协议约定](../dev-rules/protocol-compatibility/im-outbound-messaging.md)。

通过 `cindy_im.send_file` 发送本地媒体时，按源文件识别类型。自定义显示名或截短长文件名时保留媒体扩展名。设置 `as_document: true` 可按文件发送。

个人 Telegram 机器人默认把 MP4 发为视频。能确定播放尺寸时会考虑旋转方向，只有一条启用的视频轨且变换可识别时才填写宽高。GIF 按原顺序单独发送动画，MP3 和 M4A 发为音频，检测到 Opus 的 Ogg 发为语音，其他不支持的音频保留为文件。能读取时长时随音视频一并发送。Telegram 明确拒绝媒体格式时可回退为文件，网络超时或限流不触发回退。
