# 共享官方 IM Bot 群聊署名与群上下文身份标注

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

## 1. 增量可选字段（向后兼容）

`GroupMessageAuthor`（`group.message.author`）与 `ThreadContextEntry`（`task.dispatch.source.threadContext[]`）
追加两个可选字段，均只在共享官方 Bot 消息（`isBot: true`）时由服务端按需填充：

- `ownerPrincipalId?: string`（非空字符串，至多 128 字符）：归属主人的平台标识（与 `group.message.recipient.principalId` 同一 id 空间），用于在同群重名成员场景下精确区分「自己的 Cindy」与「其他成员的 Cindy」。
- `ownerName?: string`（非空字符串，至多 128 字符）：归属主人的可读显示名（不含 `@`、不传裸数字 ID）。

**旧端／旧服兼容**：
- 老服务端省略两字段时，新客户端直接兼容 `author.name` 的 `Cindy(bot · <主人名>)` 形态及旧版裸 `Cindy(bot)` 形态（并在正文末尾含系统署名时作兜底识别）。
- 老客户端忽略未知扩展字段，正常接收 `group.message` 与 `task.dispatch`。
- 本变更不新增 WS envelope、capability flag、SQLite schema 列或自建中转字段，客户端与服务端可独立分阶段上线。

## 2. 客户端直发群聊署名

- 官方 Telegram（`telegram-progress-ops-v1` / `telegram-final-ops-v1` / `telegram-question-ops-v1` / 独立 `msg.op` 通知）与官方飞书 / Lark（`feishu-progress-ops-v1` / `feishu-final-ops-v1`）在群聊 / 话题 lane 下，由客户端根据当前已确认绑定的 `principalName` 附加只含主人名的归属署名（绝不含模型名、设备名或 `@`，拿不到可读主人名或为裸 ID 时安全降级不署名）。
- 私聊（DM）与个人独立自建 Bot 一律不加署名。
- Telegram 群聊长消息分片仅在最后一条分片末尾加一次署名；飞书多卡片分条仅在最后一张卡片底部加一次署名；代码块末尾先闭合未闭合围栏，确保署名落在代码块之外；对已有同类署名的文本幂等去重。
- 交回服务端的 `turn.end.finalText` 与持久出箱保持无署名原文，避免服务端接管发布时双署名。

## 3. 验收入口

- `packages/slack-hook-protocol/src/__tests__/protocol-group-relay.test.ts`
- `packages/lizi-im/src/__tests__/sharedBotAttribution.test.ts`
- `apps/desktop/src/main/hook-control/__tests__/telegramTurnCarrier.test.ts`
- `apps/desktop/src/main/hook-control/__tests__/feishuTurnCarrier.test.ts`
- `apps/desktop/src/main/hook-control/__tests__/groupWindow.test.ts`
- `apps/desktop/src/main/hook-control/__tests__/dispatcher.test.ts`
