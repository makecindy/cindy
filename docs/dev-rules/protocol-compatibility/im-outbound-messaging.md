# 跨平台 IM 主动外发（im-outbound-v1，2026-12-02）

双方在官方 Telegram（`telegram-hook-server`）、官方 Discord（`telegram-hook-server /discord`）或官方飞书／Lark（`feishu-hook-server`）的 `hello` / `welcome` 均宣告可选能力 `im-outbound-v1` 后，Desktop 统一通过 `cindy_im` MCP 经既有 `tool.request` / `tool.response` 帧调用 `im.list_targets`、`im.send_message`、`im.send_file`。该能力独立于各渠道的基础门禁，不新增数据库表或环境变量；两仓 `packages/slack-hook-protocol/src/types.ts` 同步维护常量与 DTO。

- **向后兼容**：旧客户端不宣告 `im-outbound-v1`，基础握手与既有收发不变；若发送 `tool.request`，服务端回 `UNSUPPORTED`。新客户端连接旧服务端时在本地按 `welcome.features` 短路返回 `SERVER_TOO_OLD`，不发空帧；在途写操作（`im.send_message` / `im.send_file`）遇断线或超时返回 `DELIVERY_UNKNOWN`，提示先核对聊天记录再决定是否重试。两端可独立升级，官方外发需两端均升级并重连后生效。
- **服务端边界**：私聊仅限绑定用户本人；Telegram 与飞书群聊发送前实时校验成员资格（Telegram `getChatMember`、飞书 `GET /open-apis/im/v1/chats/:chat_id/members?member_id_type=open_id`），Discord 仅限该用户已有会话／激活记录且实时通过 `getChannel` + `getGuildMember` 的服务器频道并固定 `allowed_mentions: { parse: [] }`；飞书多绑定下未指定 `bindingId` 返回 `AMBIGUOUS_BINDING`。群消息与群附件保持既有归属标注；服务端按设备维护内存幂等表（飞书同时叠加原生 `uuid` 去重）。
- **客户端边界**：`cindy_im` 同时聚合个人 bot（Telegram、飞书、Discord、企业微信、钉钉、个人微信）与官方 bot（Telegram、飞书／Lark、Discord），仅允许普通用户任务与用户本人私聊任务调用，群聊入站、非本人入站、伙伴任务及共享访客一律 fail-closed；`list_targets` 免审批，`send_message` / `send_file`（含省略工具名的请求）按次走审批策略。
