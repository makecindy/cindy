# 跨平台 IM 主动外发（im-outbound-v1 / im-outbound-v2，2026-12-03）

双方在官方 Telegram（`telegram-hook-server`）、官方 Discord（`telegram-hook-server /discord`）或官方飞书／Lark（`feishu-hook-server`）的 `hello` / `welcome` 宣告可选能力 `im-outbound-v1`（基础列目标／发消息／发文件）与 `im-outbound-v2`（全量编辑、批量撤回、表情回应、置顶、读历史、原生投票、增强发送参数与目标能力画像）后，Desktop 统一通过 `cindy_im` MCP 经既有 `tool.request` / `tool.response` 帧调用对应工具。该能力独立于各渠道的基础门禁，不新增数据库表或环境变量；两仓 `packages/slack-hook-protocol/src/types.ts` 同步维护常量与 DTO。

- **向后兼容**：旧客户端不宣告 `im-outbound-v1` / `im-outbound-v2`，基础握手与既有收发不变；若发送 `tool.request`，服务端回 `UNSUPPORTED`。新客户端连接仅支持 `im-outbound-v1` 的旧服务端时，`list_targets` 自动将 v2 能力标为 `false`，调用 v2 专属工具（`im.edit_message` / `im.delete_message` / `im.set_reaction` / `im.pin_message` / `im.read_messages` / `im.send_poll`）或传入 v2 专属发送选项（`reply_to_message_id` / `silent` / `format: 'plain'` / `as_document`）在本地短路返回 `SERVER_TOO_OLD`，不发空帧；在途写操作（非 `im.list_targets` / `im.read_messages`）遇断线或超时返回 `DELIVERY_UNKNOWN`，只读调用返回 `TIMEOUT`。部署顺序遵循先服务端、后客户端。
- **服务端边界**：私聊仅限绑定用户本人；Telegram 与飞书群聊发送与读写前实时校验成员资格（Telegram `getChatMember`、飞书 `GET /open-apis/im/v1/chats/:chat_id/members?member_id_type=open_id`），Discord 仅限该用户已有会话／激活记录且实时通过 `getChannel` + `getGuildMember` + 权限位校验的服务器频道并固定 `allowed_mentions: { parse: [] }`；飞书多绑定下未指定 `bindingId` 返回 `AMBIGUOUS_BINDING`。编辑与撤回严格校验消息属于当前 bot 与当前会话，群消息原地编辑保留既有归属标注；服务端按设备维护内存幂等表（飞书同时叠加原生 `uuid` 去重）。
- **客户端边界**：`cindy_im` 聚合个人 bot（Telegram、飞书、Discord、企业微信、钉钉、个人微信）、官方 bot（Telegram、飞书／Lark、Discord）以及官方 Slack（经既有 `getSlackToolBridge()` 动态发现 `listTools` 并按实际 OAuth scope 投影能力，文件上传严格校验 `https://*.slack.com` 主机）。`list_targets` 返回逐目标 `capabilities` 与逐渠道去重 `formatting` 写作指南（明确 Telegram 与飞书支持原生 Markdown 表格），个人 Telegram 出站与服务端同样优先 `sendRichMessage` 并在 4xx 时回落对齐 `<pre>` 表格 + 表头续段分片。授权按当前轮次触发者身份判定：允许登录用户本人的普通任务、定时任务与用户本人触发的 IM 轮次（含私聊、本人在群聊或频道中发起的轮次，以及绑过群聊／频道的会话里用户在客户端或定时任务中发起的轮次）；非本人入站（含飞书群非本人卡片提交与非本人 IM 异步提问回复）、伙伴任务／轮次、共享访客、未授权非渠道轮次及 X 会话一律 fail-closed；`list_targets` 免审批，其余 8 个写／跨渠道读工具（含省略工具名的请求）按次走审批策略；个人／Slack 写路径内置 10 分钟 TTL 内存幂等缓存，`withTempFile` 落盘后发前复验会话与 bot 身份，跟进附言失败显式返回 `captionDelivered: false` 与 `warning`。

## 飞书、Slack、Discord、企业微信和钉钉附件分块

服务端先升级。双方在 `hello` / `welcome` 声明 `attachment-upload-v1` 后，桌面端通过该渠道的原连接逐块上传。沿用下文 Telegram 帧头和确认规则，魔数为 `CIM1`。飞书 / Lark 每个文件最多 30 MiB，Slack 1,000,000,000 字节。企业微信与钉钉的当前任务回传分别尝试最多 50 MiB 和 20 MiB，不开放新的主动外发权限。Discord 基础分块上限为 20 MiB，双方还声明 `discord-upload-25m-v1` 时可尝试小于 25 MiB 的附件。Discord 限制整条请求（包含表单开销）最多 25 MiB，目的地的实际额度还可能更低。普通任务和已有后台回传路径的 `turn.end.attachments[]` 使用 `attachmentUploadId` 和空 `dataBase64`。飞书和 Discord 的 `im.send_file` 可以用该引用替代内联字节。Slack 主动发送沿用平台的外部上传 URL，大文件分段读取并在分享前核对摘要。

两种上传引用互斥，入站任务和未协商的连接不可使用。每台设备在每个渠道的单个服务进程内最多暂存 128 个文件。桌面端在收齐 128 个引用后跳过超额文件，保留正文和已收齐的附件。引用绑定渠道和设备，30 分钟无活动或进程重启后失效。重新连接时按新连接协商，旧端沿用内联路径。分块确认只表示暂存成功，平台投递结果不明时不自动重发。

## 直连与专用工具

`list_targets` 按渠道及连接返回 `formatting.max_file_mb`，单位 MiB，值为 `null` 表示由平台判定。微信通过授权的文件句柄分块校验与加密，通用工具先复制到受限临时目录并校验内容摘要，投递结束后清理。iMessage 以文件流上传至已连接的 BlueBubbles。两者只移除出站固定上限，入站下载策略不变。Slack 专用工具在本机和 SSH 工作目录内按块上传，单文件最多 1 GB。飞书卡片中超过图片限制且不超过文件限制的常见格式图片按文件发送。

## Telegram 附件分块

先发布兼容服务端，再更新客户端。Telegram 在 hello / welcome 双向声明 `telegram-upload-v1` 后，使用原鉴权 WebSocket 发送二进制帧。帧头 84 字节依次为 ASCII `CTG1`、请求 UUID 和文件 UUID（各 36 字节）、总字节数和偏移（各 4 字节无符号大端）。非末块为 1 MiB，末块可小于 1 MiB，基础能力单文件不超过 50 MiB。每个分块通过 `tool.response.replyTo` 确认后继续。分块超时可用新请求 UUID 重放同一块，明确拒绝返回 `UPLOAD_FAILED`。

自建 Telegram Bot API 可在原有能力上协商以下扩展。只有 hello 和 welcome 都含对应标志时才能启用，连接重建后重新协商。

- `telegram-local-upload-2000000000-v1` 使 `telegram-upload-v1` 单文件上限变为 2,000,000,000 字节。超过 50 MiB 的文件按原 CTG1 格式逐块写盘。末块确认带有 `result.sha256`，小写十六进制摘要在客户端匹配后才能使用上传 ID。大文件作为文档发送，普通回复、后台续跑和主动发送使用同一上限。Hook 和 Bot API 共享本地文件，桌面端不能传入服务器路径。
- `telegram-local-download-2000000000-v1` 允许 Telegram 的 `task.dispatch.attachments[]` 带可选 `telegramDownload`，值为 `{ id, size }`。id 是随机 UUID，size 是 1 到 2,000,000,000 的整数字节数，`dataBase64` 必须为空，不能同时包含上传引用。桌面端向同源 `POST /telegram/task-file` 提交 `{ requestId, id }`，使用当前设备认证，校验 Content-Length 和 X-Cindy-SHA256 后原子落盘。禁止重定向和转发 Telegram 原始文件标识或路径。
- 协商下载能力后，若双方还声明 `telegram-task-file-chunks-v1`，同一请求增加 `offset`（从 0 起，4 MiB 对齐）。HTTP 202 空响应表示文件准备中，2 秒后重试原偏移。HTTP 200 的正文为 4 MiB 或最后一片剩余字节，X-Cindy-Offset 与 X-Cindy-Size 分别为起点和总字节数，X-Cindy-SHA256 始终是整份文件的摘要。每片带当前设备认证。只有完整写入一片才提交偏移和哈希进度，短暂断流或网关超时从当前分片开头重试，最多三次。拒绝错位、长度异常、摘要变化或连接失效的响应，整份校验通过才交给会话。单次请求限 5 分钟，整次限 65 分钟。未协商分片能力的连接继续用原始下载，重连后重新协商。

普通及后台 `turn.end.attachments[]` 增加可选 `telegramUploadId`，此时 `dataBase64` 为空字符串，入站任务不接受上传引用。主动发送在 `im.send_file` 参数中用 `telegramUploadId` 代替内联字节。与原设备绑定的引用只能消费一次，每设备最多暂存 128 个文件，30 分钟无活动过期，服务重启不恢复。正常发送前仍检查目标与授权。旧端不发送新帧，沿用内联；回滚重新协商后，未消费的暂存文件可能需单独重发。
