# 群聊话题模式（2026-12-08，草案）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；产品与交互规则见[群聊话题模式一期产品与技术方案](../../product-rules/bot-group-topic-mode-v1.md)。本文件为跨仓协议契约草案，尚未上线。

## 能力协商

Chat Server `/me.capabilities` 新增两个可选能力位（均为 append-only）：

- `groupTopicMode: 1`：服务端支持群聊话题模式、发帖权限控制、首帖可选标题、首帖执行落位到话题以及话题模式禁贴回校验。
- `groupMessageDelete: 1`：服务端支持作者及群主/管理员软删除群消息，并通过 `message.deleted` 推送及首帖墓碑保护收敛回复与执行。

旧服务端不返回对应能力位时，客户端隐藏话题模式设置与删帖入口，保持现行普通群行为不变。

## 群配置与管理（Room & PATCH）

`Room` 快照（仅 `kind === 'group'` 生效）新增两个可选字段：

- `chat_mode?: 'standard' | 'topic'`（缺省为 `'standard'`）。
- `topic_post_permission?: 'all' | 'managers'`（缺省为 `'all'`；仅 `chat_mode === 'topic'` 时生效，切回 `'standard'` 时服务端可保留原值，再次切入 `'topic'` 时恢复）。

`PATCH /conversations/:id` 新增可选请求字段（需带 `expectedRevision`）：

- `chatMode?: 'standard' | 'topic'`：仅 `owner` 与 `admin` 可改，允许双向切换；同时允许在同一次 `PATCH` 中一并携带 `responseMode: 'mentioned'` 完成切入话题模式时的联动修改，避免两次写入产生中间态。
- `topicPostPermission?: 'all' | 'managers'`：仅 `owner` 与 `admin` 可改。

服务端切换 `chatMode` 后写入一条 `origin: 'system'` 事件消息（标明操作者与目标模式），并递增 `room.revision` 推送 `conversation.updated`。

## 首帖可选标题（Message `title`）

- 发新消息 `POST /conversations/:id/messages` 与编辑消息 `PATCH /conversations/:id/messages/:messageId` 新增可选字段 `title?: string | null`：
  - 仅在顶层消息（`threadRootId === null`）且 `chat_mode === 'topic'` 时允许设置非空标题；编辑存量已带标题的顶层消息时（即使群已切回 `standard`）允许修改或传 `null` 清空。
  - 服务端规范化：去除首尾空白、折叠换行为单空格、上限 80 Unicode 字符；空串视为 `null`。话题内回复携带非空 `title` 时服务端忽略或返回 `400 INVALID_PARAMS`。
- 消息读回（快照、历史分页、单条读取、实时推送）保留可选 `title?: string | null`。
- 旧客户端忽略未知 `title` 字段，照常渲染正文与附件（不把标题拼进旧 `text` 块，避免新客户端重复渲染或编辑回写污染正文）。

## 话题模式发帖与贴回限制

当 `room.chat_mode === 'topic'` 时，服务端对 `POST /conversations/:id/messages` 增加三条硬校验：

1. **发新话题权限**：`threadRootId === null` 且 `topic_post_permission === 'managers'` 且发帖人角色非 `owner` / `admin` → 返回 `403 TOPIC_POST_FORBIDDEN`。
2. **禁止贴回主群**：消息内容包含 `cindy.thread-share` 卡片 → 返回 `403 THREAD_SHARE_FORBIDDEN`。
3. **禁止向已删首帖回复**：`threadRootId !== null` 且对应根消息 `deleted === true` → 返回 `409 TOPIC_ROOT_DELETED`。

## Bot 执行与落位契约（Execution）

- `Execution` 新增可选权威字段 `target_thread_root_id?: string | null`：
  - 普通群主线执行：`null`；普通群话题执行：`source.threadRootId`。
  - 话题模式首帖执行（`source.threadRootId === null`）：**服务端写入 `source.id`**；话题模式话题内执行：`source.threadRootId`。
- **服务端写回**：执行 `complete` 生成 Bot 回复消息时，严格使用该执行固化记录的 `target_thread_root_id` 作为回复的 `threadRootId`，即使中途管理员将群切回 `standard` 也不改变本次执行的目标位置。
- **执行端消费**：Desktop 与 Node Host 的 `chatExecutionCore` 统一取 `execution.target_thread_root_id ?? (room.chat_mode === 'topic' ? (source.threadRootId ?? source.id) : source.threadRootId)` 作为 `effectiveThreadRootId`，用于 `executionLane`、`ensureLane`、`assistantTasks`、`postTaskCard`、`postCapabilityNotice`、上下文 Scope 与 AI 代答落位。
- **无 `@` 触发规则**：`room.chat_mode === 'topic'` 且 `response_mode === 'all'` 时，服务端仅对新话题首帖（`threadRootId === null`）按 `all` 规则派发；话题内消息（`threadRootId !== null`）在无明确 `@` 且未引用伙伴消息时不自动派发。

## 删帖接口（Message Delete）

- 新增端点：`DELETE /conversations/:id/messages/:messageId`（支持现有 `X-Chat-Actor` 管理身份校验与幂等 `operationId`）。
- 权限校验（服务端硬拦）：
  - 消息作者可删除自己的消息；
  - `owner` 可删除群内任意非系统消息；
  - `admin` 可删除普通成员（`member` / `guest`）与伙伴（`bot` / `integration`）的非系统消息，不能删除 `owner` 或其他 `admin` 的消息；
  - 越权返回 `403 MESSAGE_DELETE_FORBIDDEN`，系统消息不可删返回 `400 INVALID_PARAMS`。
- 副作用：
  - 软删除（`deleted = true`），递增消息版本并推送 `message.deleted`；
  - 自动取消源消息为该 `messageId` 的未结算 Bot 执行；
  - 若删除的是话题内回复，同步重算并更新根消息 `replyCount`；
  - 若删除的是话题首帖，保留已有回复的只读访问，后续向该 `threadRootId` 发新回复返回 `409 TOPIC_ROOT_DELETED`。

## 远控与多端兼容

- Desktop 经 `botGroupRemoteResourceCore` 向 Mobile 透传 `chatMode`、`topicPostPermission`、`supportsTopicMode`、`supportsMessageDelete`、消息 `title` 与 `canDelete`，不新增 Device Link relay 字段，自建中转无需改动。
- Mobile 直连路径（`apps/mobile/src/chat/chatServerClient.ts`）与 Desktop（`apps/desktop/src/main/maker-ipc/chatServer.ts`）共用上述 wire 语义与错误码。

## 发布顺序与降级矩阵

1. **先发服务端**：完成数据库增量迁移并部署 Chat Server（默认存量群 `chat_mode = 'standard'`、`topic_post_permission = 'all'`，对所有旧端零影响）。
2. **再发客户端（Desktop / Host / Mobile）**：
   - **新客户端连旧服务端**：不展示话题模式开关、可选标题与删帖入口，行为与现行版本完全一致。
   - **旧客户端连新服务端（群已开话题模式）**：仍可正常阅读首帖（忽略 `title`）和回复已有话题；若触发受限操作（无权发新帖、向已删首帖回复、贴回主群），由服务端硬拦返回对应错误码；**注意**：执行端（Desktop / Host）若未升级，遇到话题模式首帖唤醒 Bot 时，虽服务端 `complete` 会将最终回复落入 `target_thread_root_id`，但旧执行端仍可能把 `taskCard` / `capabilityNotice` 发到主群并拉取主群上下文——建议服务端对未声明新版执行能力的旧执行端在话题模式首帖上或要求升级、或由服务端校验拒绝顶层 `taskCard` 漂移。
