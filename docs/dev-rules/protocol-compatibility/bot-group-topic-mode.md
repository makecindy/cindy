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

- Desktop 经 `botGroupRemoteResourceCore` 向 Mobile 透传 `chatMode`、`topicPostPermission`、`chatModeChangedSeq`、`slowmodeSeconds`、`topicPostSlowmodeSeconds`、`supportsTopicMode`、`supportsMessageDelete`、`supportsSlowmode`、`supportsTopicLock`、消息 `title`、`entryMode`、`locked`/`lockedAt`/`lockedBy`、`canDelete` 与 `canLock`，不新增 Device Link relay 字段，自建中转无需改动。
- Mobile 直连路径（`apps/mobile/src/chat/chatServerClient.ts`）与 Desktop（`apps/desktop/src/main/maker-ipc/chatServer.ts`）共用上述 wire 语义与错误码。

## 二期追加契约（2026-12-09：限频、话题锁定与存量分界）

> 产品与交互闭环见[群聊话题模式二期产品与技术方案](../../product-rules/bot-group-topic-mode-v2.md)。以下全部为 append-only 扩展，旧服务端或旧客户端均零破坏。

### 能力协商（追加）

Chat Server `/me.capabilities` 新增两个可选能力位：

- `groupSlowmode: 1`：服务端支持群发言频率限制（`slowmode_seconds`）与话题模式发新话题频率限制（`topic_post_slowmode_seconds`），以及 `429 SLOWMODE_LIMITED` 冷却返回。
- `groupTopicLock: 1`：服务端支持群主/管理员锁定与解锁话题首帖，并在锁后拦截新回复与新唤醒（`409 TOPIC_LOCKED`）。

旧服务端不返回对应能力位时，客户端隐藏限频设置与锁定/解锁入口；存量老群分界线随消息与房间可选字段自动生效，无需单独能力位。

### 慢速模式 / 限频（Slowmode）

- `Room` 快照（仅 `kind === 'group'`）新增可选字段：
  - `slowmode_seconds?: number | null`：群内「发言 / 话题内回复」冷却间隔（秒），缺省或 `0` 表示关闭；普通群与话题模式共用。
  - `topic_post_slowmode_seconds?: number | null`：话题模式下「发布新话题（顶层首帖）」冷却间隔（秒），缺省或 `0` 表示关闭；切回普通群时服务端保留原值，再次切入话题模式时恢复。
  - 有效范围：`0` 到 `86400` 之间的整数；客户端预设档位 `[0, 10, 30, 60, 300, 900, 3600]`，并对服务端返回的任意合法正整数做友好格式化展示。
- `PATCH /conversations/:id`（`owner` / `admin` + `expectedRevision`）新增可选字段：
  - `slowmodeSeconds?: number`
  - `topicPostSlowmodeSeconds?: number`
- **豁免规则**：群主（`owner`）、管理员（`admin`）与伙伴/群 Cindy（`bot` / `integration`）天然豁免，不触发限频冷却。
- **双桶冷却语义**：
  - `scope = 'topic_post'`：话题模式下发布顶层首帖（`chat_mode === 'topic' && threadRootId === null`），受 `topic_post_slowmode_seconds` 约束；
  - `scope = 'message'`：普通群主线发言或话题内回复（`chat_mode !== 'topic' || threadRootId !== null`），受 `slowmode_seconds` 约束。
- **限频拒绝与全局 429 隔离**：
  - 触发限频时服务端返回 HTTP `429`，错误码固定为 `SLOWMODE_LIMITED`，并在 `details` 返回 `{ retryAfterMs?: number, retryAt?: string | number, scope?: 'topic_post' | 'message' }`（同时可附带标准 `Retry-After` 头）。
  - 客户端**不得**将 `SLOWMODE_LIMITED` 当作账号级全局 429 冷却或后台静默重试错误：必须立即撤回该条乐观发送、完整保留用户输入草稿、不阻塞其他群聊队列，并按 `retryAt` / `retryAfterMs` 更新本群对应 `scope` 的倒计时提示。

### 锁定 / 结案话题（Lock Thread）

- `Message`（仅顶层消息 `threadRootId === null`）新增可选字段：`locked?: boolean`、`lockedAt?: string | null`、`lockedBy?: string | null`。
- `/threads` 摘要项新增可选字段：`locked?: boolean`。
- 新增端点：`PATCH /conversations/:id/messages/:messageId/lock`，请求体 `{ locked: boolean, operationId?: string }`（支持现有 `X-Chat-Actor` 管理身份校验与幂等）。
  - 权限：仅 `owner` / `admin` 可对群内未删除的非系统顶层消息执行锁定或解锁；普通成员越权返回 `403 TOPIC_LOCK_FORBIDDEN`。
  - 回退闭环：群切回普通模式后，若存在历史已锁定话题（`locked === true`），群主/管理员仍可对其执行解锁。
  - 副作用：服务端更新 `locked`/`lockedAt`/`lockedBy` 并推送 `message.updated`；锁后对任意成员向该 `threadRootId` 发表新回复一律返回 `409 TOPIC_LOCKED`；切换锁定状态不强杀已入队或正在运行的 Bot 执行。

### 存量老群切换分界线（Legacy History Boundary）

- `Message` 新增可选字段：`entry_mode?: 'standard' | 'topic'`（记录该顶层消息发出时群所处的模式；存量历史消息缺省为 `'standard'`）。
- `Room` 新增可选字段：`chat_mode_changed_seq?: string | null`（最近一次模式切换的系统事件或分界序号，用于未填充 `entry_mode` 时的次级分界判断）。
- 切换模式时服务端写入的 `origin: 'system'` 系统事件可携带结构化卡片 `{ type: 'card', namespace: 'cindy.chat-mode-changed', schemaRevision: 1, data: { chatMode: 'standard' | 'topic', actorName?: string } }`，客户端渲染为居中分界线（「从这里开始使用话题模式」/「从这里恢复普通聊天」）。
- **降级推导顺序**（Desktop 与 Mobile 共用纯函数 `resolveBotGroupTimelineEntryModes`）：
  1. 顶层消息若明确携带 `entryMode`，直接使用；
  2. 否则若时间线中出现 `cindy.chat-mode-changed` 系统事件，按事件顺序分段推导前后消息的模式；
  3. 否则若房间携带 `chatModeChangedSeq` 且消息有可比较的 `serverSequence`，分界前旧消息在话题模式下保留 `'standard'`，分界后使用 `room.chat_mode`；
  4. 以上均缺省时回退到 `room.chat_mode ?? 'standard'`（完全兼容一期旧服与新建话题群）。

## 三期追加契约（话题重命名）

> 产品与交互闭环见 issue #25388。以下全部为 append-only 扩展，旧服务端或旧客户端均零破坏。

### 能力协商（追加）

Chat Server `/me.capabilities` 新增一个可选能力位：

- `groupTopicRename: 1`：服务端支持只改话题显示名（首帖 `title`）而不改正文，且允许群主、管理员与话题创建者执行。

旧服务端不返回该能力位时，客户端隐藏「重命名话题」入口；已带标题的话题仍按一期规则正常展示标题。

### 重命名话题（Rename Topic）

- 新增端点：`PATCH /conversations/:id/messages/:messageId/title`，请求体 `{ title: string | null, operationId?: string }`（支持现有 `X-Chat-Actor` 管理身份校验与幂等）。
  - 适用范围：仅 `chat_mode === 'topic'` 群内未删除的非系统顶层消息（`threadRootId === null`）；其他情况返回 `400 INVALID_PARAMS`。
  - 权限：消息作者（话题创建者）、`owner` 与 `admin` 均可执行；其他人越权返回 `403 TOPIC_RENAME_FORBIDDEN`。
  - 与「编辑消息」的区别：本端点只改 `title`，不触碰 `content`，不触发 Bot 重跑，不要求 `expectedRevision`。
  - 服务端规范化与一期 `title` 规则一致：去除首尾空白、折叠换行为单空格、上限 80 Unicode 字符；空串或 `null` 表示清除标题（清除后客户端回退展示正文首行）。
  - 副作用：服务端更新 `title` 并推送 `message.updated`；`/threads` 摘要项的 `rootText` 在下次索引刷新后反映新标题；不写入系统提示消息。

### 远控与多端兼容（追加）

- Desktop 经 `botGroupRemoteResourceCore` 向 Mobile 透传 `supportsTopicRename`、`supportsTopicRenameManagement` 与消息 `canRename`，并新增远程动作 `renameTopic`（输入 `{ messageId, title }`）；自建中转无需改动。
- Mobile 直连路径与 Desktop 共用上述 wire 语义与错误码 `TOPIC_RENAME_FORBIDDEN`。

## 发布顺序与降级矩阵

1. **先发服务端**：完成数据库增量迁移并部署 Chat Server（默认存量群 `chat_mode = 'standard'`、`topic_post_permission = 'all'`，对所有旧端零影响）。
2. **再发客户端（Desktop / Host / Mobile）**：
   - **新客户端连旧服务端**：不展示话题模式开关、可选标题与删帖入口，行为与现行版本完全一致。
   - **旧客户端连新服务端（群已开话题模式）**：仍可正常阅读首帖（忽略 `title`）和回复已有话题；若触发受限操作（无权发新帖、向已删首帖回复、贴回主群），由服务端硬拦返回对应错误码；**注意**：执行端（Desktop / Host）若未升级，遇到话题模式首帖唤醒 Bot 时，虽服务端 `complete` 会将最终回复落入 `target_thread_root_id`，但旧执行端仍可能把 `taskCard` / `capabilityNotice` 发到主群并拉取主群上下文——建议服务端对未声明新版执行能力的旧执行端在话题模式首帖上或要求升级、或由服务端校验拒绝顶层 `taskCard` 漂移。
