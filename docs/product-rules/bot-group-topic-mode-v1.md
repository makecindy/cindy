# 群聊话题模式一期产品与技术方案（Draft）

> **状态**：方案评审稿（已确认核心产品裁决）。事实基线：本地 `HEAD@67ef83068c8`。本文件不表示功能已经实现；权威已上线群聊规则仍见 [伙伴群聊](bot-group-chat.md)，跨端协议契约草案见 [群聊话题模式协议兼容](../dev-rules/protocol-compatibility/bot-group-topic-mode.md)。

## 1. 目标与平台对标

解决大群（多人 + 多伙伴 / 群 Cindy）中多个议题混在一条主时间线里互相刷屏、上下文串味、Bot 在主群串行排队的问题。

- **主骨架参考飞书话题群**：复用现有服务器群与 Thread 数据模型，由群主/管理员在群设置中直接将群切换为「话题模式」，并允许随时切回普通群；底层不迁移消息，不新建频道容器。
- **治理吸收 Discord Forum**：控制「谁可以发布新话题」、支持管理员删帖、禁用回复回流主线，大群默认按话题关注降噪。
- **复用 Cindy 现有 Thread 基座**：沿用单层话题、`reads[].following` 关注未读、话题内按 `threadRootId` 隔离的 Bot 并发 Session 与干净上下文。

## 2. 已确认产品裁决（一期范围）

1. **发帖形态（正常发文 + 可选标题）**：不强制填写标题；成员像平时一样直接发正文/附件即可发布新话题，提供轻量的可选标题输入（单行、最多 80 字，未填时不占位）。
2. **无 `@` 回复策略（`response_mode`）**：
   - 从普通群切入话题模式时，若原群为 `all`，引导并建议同步切为 `mentioned`（仅被 `@` 时回答）。
   - 若管理员刻意保持或后续开启 `all`，在话题模式下 **`all` 仅自动回答新话题首帖**（由群 Cindy 或按现行规则响应）；话题内追问无论 `all` 还是 `mentioned`，均须明确 `@` 或引用伙伴消息才唤醒，避免人类在话题内自由讨论时 Bot 句句插嘴。
3. **一期治理边界**：
   - **必做**：谁可以发布新话题（全员 / 仅群主和管理员）、作者与管理员删帖、沿用现有 `@所有人`（`allowMemberMentionAll`）与 `@所有伙伴`（`allowMentionAllBots`）权限开关、话题模式下禁用「同时发到主群 / 贴回主群（`threadShare`）」。
   - **二期再做（本期不做）**：慢速模式（Slowmode）、锁定/结案话题（Lock Thread）、帖子标签（Tags）/分类筛选、二级嵌套话题。
4. **双向切换**：允许群主（`owner`）和管理员（`admin`）随时在「普通群 ↔ 话题模式」之间自由切换。
5. **首页排序**：沿用既定裁决——桌面与手机的话题群首页均按**首帖发布时间从旧到新正序排列**（同一天内也正序，新发布的话题在最下方），不因话题内产生新回复而把旧话题顶到底部或顶部。

## 3. 完整生命周期闭环

### 3.1 切换模式（普通群 ↔ 话题模式）

- **入口与权限**：Desktop [ChatGroupSettings.tsx](../../apps/desktop/src/renderer/features/bots/ChatGroupSettings.tsx)「群管理」子页、Mobile [ChatGroupSettingsSheet.tsx](../../apps/mobile/src/session/ChatGroupSettingsSheet.tsx)「群管理」区块；仅 `owner` / `admin` 可见可改，提交带 `expectedRevision` 乐观锁。
- **普通群 → 话题模式**：
  - 历史主群顶层消息（`threadRootId === null`）自然作为话题首帖呈现，已有 Thread 保留为该话题的回复；不删除或搬迁任何历史消息。
  - 若当前群 `response_mode === 'all'`，切换确认弹窗提供默认勾选的「同时改为仅被 @ 时回答」（用户可取消勾选以保留 `all` 仅答首帖）。
  - 服务端写入一条系统事件：「XXX 将群切换为话题模式」。
  - 切换瞬间正在运行的 Bot 执行继续完成并按其入队时的目标位置写回，不强杀。
- **话题模式 → 普通群（回退闭环）**：
  - 群主/管理员随时可切回普通群；服务端写入系统事件：「XXX 将群切换为普通模式」。
  - 存量话题首帖恢复为普通主群消息，已填写的可选标题继续展示（不丢失内容），编辑时仍支持修改或清空；话题回复继续保留在各自 Thread 中。
  - 主输入框恢复普通聊天形态，话题内「贴回主群」入口重新可用。

### 3.2 群组成员如何发帖与回复

- **主时间线（话题列表页）**：
  - 底部主输入框切换为「发布新话题」态：主输入区正常输入正文/附件/`@`，顶部/工具区提供轻量「添加标题」开关（展开单行标题栏，可随时收起清空）。
  - 主时间线移除针对顶层消息的「引用回复到主群」快捷动作；点击某条话题的「回复」或回复摘要栏一律打开该话题面板并在话题内回复。
  - 侧栏与主群时间线仍遵守「群里显示什么」：新话题首帖计入群主线动态与侧栏预览（有标题时优先展示 `名字：标题`）；话题内的新回复不顶置侧栏群行，只在未读角标与对应话题摘要上体现。
- **话题面板（Desktop [ChatThreadPanel.tsx](../../apps/desktop/src/renderer/features/bots/ChatThreadPanel.tsx) / Mobile 话题页）**：
  - 严格单层：话题内支持正常文字、引用、附件、`@`、表情回应，不支持再开二级话题。
  - 隐藏并禁用输入框「同时发到主群」勾选项以及单条回复的「贴回主群（`shareToMain`）」操作。
- **编辑首帖与回复**：
  - 沿用现有 `editMessage` 乐观锁机制；作者编辑话题首帖时可同时新增、修改或清空可选标题。
  - 若该首帖正在触发 Bot 执行，沿用现有 `rerunIfActive` 规则停旧重跑。

### 3.3 成员权限与治理限制

| 能力 | 群主（`owner`） | 管理员（`admin`） | 普通成员（`member`） | 说明 |
| --- | --- | --- | --- | --- |
| 切换话题模式 / 切回普通群 | 允许 | 允许 | 禁止 | `PATCH /conversations/:id` 核权 |
| 修改「谁可以发布新话题」 | 允许 | 允许 | 禁止 | `all`（默认）或 `managers` |
| 在主线发布新话题 | 允许 | 允许 | 按 `topic_post_permission` | 设为 `managers` 时普通成员主输入框显示只读说明，保留未发草稿 |
| 在已有话题内回复 | 允许 | 允许 | 允许 | 首帖未删除时均可参与讨论 |
| `@所有人` / `@所有伙伴` | 允许 | 按现有开关 | 按现有开关 | 沿用 `allowMemberMentionAll` 与 `allowMentionAllBots`（首帖与话题内一致） |
| 删除自己的帖子或回复 | 允许 | 允许 | 允许 | 软删除，立即生效 |
| 删除他人帖子或回复 | 任意成员 | 仅普通成员与伙伴（不可删群主与其他管理员） | 禁止 | 防止管理员越权互删或删群主公告 |

#### 删帖语义（闭环细节）
- **删除无回复的话题首帖**：服务端软删除（`deleted = true`），主时间线不留空壳占位；若有尚未结算的 Bot 执行，服务端立即取消。
- **删除已有回复的话题首帖**：服务端软删除并保留轻量墓碑占位（「该话题已被作者/管理员删除」），**禁止继续在该话题下发表新回复或唤醒 Bot**，但既有回复仍允许成员只读翻阅、允许管理员继续清理其中不当回复。
- **删除话题内回复**：软删除占位，扣减首帖 `replyCount`，刷新最新回复摘要与未读计数；若该回复关联未完成 Bot 执行，服务端取消该执行。

### 3.4 通知与未读降噪

- 复用现有 `reads[].following`（话题关注状态）与群默认通知策略：
  - 成员在以下 3 种情况自动关注该话题：**自己是首帖作者**、**在话题内发过回复**、**在首帖或话题内被明确 `@`**（含个人伙伴被 `@` 的所属成员按现有规则计入提醒）。
  - 已关注话题的新回复计入未读并在对应首帖下方显示未读圆点/计数；未关注话题的新回复只刷新回复数与摘要，不弹强提醒。
  - 成员可随时在话题面板顶部手动开关「关注 / 取消关注」。

### 3.5 失败与边界恢复

- **无权限发帖（`TOPIC_POST_FORBIDDEN`）**：管理员刚将发帖权限改为 `managers`，普通成员本地尚未刷新即提交发帖 → 服务端返 `403 TOPIC_POST_FORBIDDEN`，客户端撤回乐观消息、**完整保留正文/标题/附件草稿**、就地提示并刷新群快照。
- **话题模式下尝试贴回主群（`THREAD_SHARE_FORBIDDEN`）**：旧客户端或切模式瞬间发出的 `cindy.thread-share` → 服务端返 `403 THREAD_SHARE_FORBIDDEN`，新客户端刷新群快照并隐藏入口。
- **向已删首帖发回复（`TOPIC_ROOT_DELETED`）**：服务端返 `409 TOPIC_ROOT_DELETED`，客户端保留回复草稿并提示「原话题已删除，无法继续回复」。
- **并发改设置冲突（`REVISION_CONFLICT`）**：回滚本地乐观开关并拉取最新快照。

## 4. Bot 工作机制与必须做的调整

当前实现（[chatExecutionCore.ts](../../apps/desktop/src/main/maker-ipc/chatExecutionCore.ts)）默认认为 `source.threadRootId === null` 代表主群聊天，因此回复写回主群、Session 进 `${room}:main`、上下文抓主群最近 12 条。在话题模式下，这一假设必须调整为**以话题为唯一执行单元**。

### 4.1 核心不变量：`effectiveThreadRootId`

话题模式下，对首帖 `M1`（`threadRootId === null`）的响应目标不是主群，而是 `M1` 自身开启的话题：

```text
effectiveThreadRootId =
  execution.target_thread_root_id
  ?? (room.chat_mode === 'topic' ? (source.threadRootId ?? source.id) : source.threadRootId)
```

> **竞态防护**：服务端在创建 `execution` 时固化并返回可选字段 `target_thread_root_id`（话题模式下首帖执行填 `source.id`，话题内回复填 `source.threadRootId`，普通群主线填 `null`）。即使管理员在 Bot 执行中途切回普通群，这条已入队的执行仍按 `target_thread_root_id` 完整落回原话题，避免一半在话题、一半漂移到主群。

### 4.2 必须调整的 6 个执行链路环节

1. **回复与附属卡片落位**：
   - 服务端 `complete` 写回 Bot 最终回复时，按 `target_thread_root_id` 写入 `threadRootId`，绝不在话题群主线另开新帖。
   - 执行端 `postTaskCard`、`postCapabilityNotice`、过程行（`process` card）与运行状态展示全部使用 `effectiveThreadRootId`。
2. **Lane / Session 隔离与天然并发**：
   - `executionLane` 返回 `${room}:thread:${effectiveThreadRootId}`，不再进入 `${room}:main`。
   - `ensureLane`（个人伙伴）与 `assistantTasks.forRequest`（群 Cindy）均传 `effectiveThreadRootId`：
     - 多位成员同时发不同话题 `@` 同一个伙伴时，**天然并发执行、互不排队阻塞**；
     - 成员发首帖 `@Bot` 的首答，与随后在同一话题内的追问，命中**同一个 Session**，对话完全连续。
3. **上下文彻底隔离**：
   - 话题模式下，首帖触发时**不再注入 `mainGroupContext`（主群最近 12 条其他无关话题）**。
   - 统一走 Thread 干净上下文：只送 `thread.root`（含可选 `title`、正文与附件）+ 本话题已有回复 + 群名/群简介/成员名单。
4. **触发矩阵（服务端确定性调度）**：

| 场景 | 明确 `@` 某伙伴 / 群 Cindy | 引用伙伴消息（未手写 `@`） | 无 `@` 且未引用伙伴 |
| --- | --- | --- | --- |
| 话题模式 · 新话题首帖（`response_mode = mentioned`） | 唤醒被 `@` 者，答在首帖话题内 | 不适用（主线无引用） | 保持安静 |
| 话题模式 · 新话题首帖（`response_mode = all`） | 唤醒被 `@` 者，答在首帖话题内 | 不适用 | 仅群 Cindy 接首帖（若关闭群 Cindy 则按单发言首伙伴规则），答在首帖话题内 |
| 话题模式 · 话题内回复（`mentioned` 或 `all`） | 唤醒被 `@` 者，答在同话题内 | 唤醒原作者伙伴（沿用现行规则） | **保持安静**（人类在话题内自由讨论不打扰） |
| 话题模式 · 话题内伙伴发的任务卡下回复 | 唤醒被 `@` 者 | 唤醒对应伙伴 | 按现行 `runInCardTask` 仅在专属任务卡场景衔接；话题内不嵌套二级话题 |

5. **伙伴间 `@` 接力、任务卡与旧 Plan**：
   - 伙伴回复中 `@其他伙伴` 时，因为回复本身在 `threadRootId = M1.id` 中，服务端天然在同一话题内排接力执行，协作全程收口在该话题。
   - 伙伴接任务生成的任务卡发在当前话题内；点击任务卡查看任务详情，不允许在任务卡下再开二级话题。
   - 话题模式主线禁用旧版全群「安排分工 / 讨论队列卡（Plan）」，统一走独立回复与 `@` 接力。
6. **AI 代答（Group Mask）与私聊汇总（Digest）**：
   - 成员开启 AI 代答后，首帖或话题内被 `@` 时由代答伙伴按 `effectiveThreadRootId` 落回该话题，不在主线另开新帖。
   - 私聊汇总报告（Digest）按话题聚合未读提及与待办（附话题标题/首帖摘录），避免把大群多个话题的碎片混成一段。

## 5. 客户端与 Host 工程拆解

> Chat Server 位于独立服务端仓库；本仓负责 `packages/maker-shared`、`apps/desktop`、`apps/mobile`、`apps/host`。

### Phase 0：服务端前置（独立服务端仓）
- 按 [群聊话题模式协议兼容](../dev-rules/protocol-compatibility/bot-group-topic-mode.md) 完成 DB 迁移与接口部署，并在 `/me.capabilities` 声明 `groupTopicMode: 1` 与 `groupMessageDelete: 1`。

### Phase 1：共享模型与纯规则（`packages/maker-shared`）
- [botGroupChat.ts](../../packages/maker-shared/src/botGroupChat.ts)：
  - 扩展 `BotGroupSummary`（`chatMode`、`topicPostPermission`、`supportsTopicMode`、`supportsMessageDelete`）、`BotGroupMessageView`（`title?: string | null`、`canDelete?: boolean`）、`ChatGroupAction`（`update` 增加 `chatMode` / `topicPostPermission`；新增 `deleteMessage`）、`BotGroupErrorCode`（`TOPIC_POST_FORBIDDEN`、`THREAD_SHARE_FORBIDDEN`、`TOPIC_ROOT_DELETED`、`MESSAGE_DELETE_FORBIDDEN`）。
  - 新增纯函数：`resolveEffectiveThreadRootId`、`canPostNewTopic`、`canDeleteGroupMessage`、`isThreadShareAllowed`。
- [botGroupPresentation.ts](../../packages/maker-shared/src/botGroupPresentation.ts)：
  - 更新侧栏消息预览投影（话题首帖含 `title` 时优先展示标题）与系统事件文案映射。

### Phase 2：Desktop Main & Node Host 共用执行核心
- [chatServerGroupCore.ts](../../apps/desktop/src/main/maker-ipc/chatServerGroupCore.ts)：`Room` 映射 `chat_mode` / `topic_post_permission`、`Message` 映射 `title`、扩展 `chatGroupCapabilities`。
- [chatExecutionCore.ts](../../apps/desktop/src/main/maker-ipc/chatExecutionCore.ts)（**Desktop 与 [group-executor.ts](../../apps/host/src/agent/group-executor.ts) 共用**）：
  - 统一接入 `effectiveThreadRootId`：覆盖 `executionLane`、`runAssistantExecution`、伙伴执行 `ensureLane` / `contextScope` / `postTaskCard` / `postCapabilityNotice`、以及上下文构造（话题首帖不再拉取 `mainGroupContext`，向模型结构化消息补充 `title`）。
- [chatServer.ts](../../apps/desktop/src/main/maker-ipc/chatServer.ts) & [botGroupRemoteResourceCore.ts](../../apps/desktop/src/main/maker-ipc/botGroupRemoteResourceCore.ts)：
  - 透传 `chatMode` / `topicPostPermission` 更新、发帖/编辑携带可选 `title`、接入 `deleteMessage`、话题模式下拦截 `shareToMain`、并将新字段透传至手机经电脑路径。
- 验证要求：修改共用执行核心后，除 Desktop 单测与 typecheck 外，同步运行 `apps/host` 类型检查与群执行集成测试。

### Phase 3：Desktop UI（`apps/desktop/src/renderer/features/bots/`）
- [ChatGroupSettings.tsx](../../apps/desktop/src/renderer/features/bots/ChatGroupSettings.tsx)：「群管理」增加「话题模式」切换（带 `response_mode === 'all'` 联动确认）与「谁可以发布新话题」。
- [BotGroupChatView.tsx](../../apps/desktop/src/renderer/features/bots/BotGroupChatView.tsx)、[BotGroupComposer.tsx](../../apps/desktop/src/renderer/features/bots/BotGroupComposer.tsx)、[BotGroupTimelineItem.tsx](../../apps/desktop/src/renderer/features/bots/BotGroupTimelineItem.tsx) 与 [BotGroupThreadViews.tsx](../../apps/desktop/src/renderer/features/bots/BotGroupThreadViews.tsx)：
  - 话题模式下首页严格按首帖发布时间正序展示、渲染可选标题、强化回复摘要入口、移除主线引用回复与旧版 Plan 入口；
  - 主输入框切为「发布新话题」（含轻量可选标题开关；`managers` 模式下对普通成员展示只读提示并保留草稿）；
  - 首帖编辑支持改标题；消息操作菜单按权限提供「删除」与二次确认。
- [ChatThreadPanel.tsx](../../apps/desktop/src/renderer/features/bots/ChatThreadPanel.tsx)：话题模式下隐藏「同时发到主群」勾选与单条「贴回主群」动作；已删首帖呈现只读墓碑并禁用回复输入。
- 补齐所有支持语言的 i18n 文案（`apps/desktop/src/renderer/i18n/locales/*/common.json`）。

### Phase 4：Mobile UI（`apps/mobile/src/`）
- [chatServerClient.ts](../../apps/mobile/src/chat/chatServerClient.ts)、[useChatServer.ts](../../apps/mobile/src/chat/useChatServer.ts) 与 [botGroupRemote.ts](../../apps/mobile/src/session/botGroupRemote.ts)：直连与经电脑双路径补齐 `chatMode`、`topicPostPermission`、可选 `title`、`deleteMessage` 与话题模式错误码处理。
- [ChatGroupSettingsSheet.tsx](../../apps/mobile/src/session/ChatGroupSettingsSheet.tsx)：群管理增加「话题模式」开关（含 `all → mentioned` 建议确认）与「谁可以发布新话题」。
- [BotGroupChatScreen.tsx](../../apps/mobile/src/session/BotGroupChatScreen.tsx)、[BotGroupComposer.tsx](../../apps/mobile/src/session/BotGroupComposer.tsx) 与 [BotGroupThreadViews.tsx](../../apps/mobile/src/session/BotGroupThreadViews.tsx)：对齐桌面首页正序、可选标题输入/展示、删除入口、禁用贴回主群、只读提示与 Light/Dark 双模式目检；完成后走本机模拟器实看验收。

### Phase 5：联调与回归验收矩阵
- **模式互切**：普通群 ↔ 话题模式来回切换，核对历史消息、已有 Thread、可选标题、运行中任务收口与系统事件。
- **权限矩阵**：`all` vs `managers` 下普通成员/管理员/群主发帖与 `TOPIC_POST_FORBIDDEN` 草稿保留；删帖权限矩阵（含管理员不可删群主、删除有回复/无回复首帖的不同行为）。
- **Bot 执行闭环**：
  - 话题首帖 `@Bot` / `@Cindy` 回复、任务卡、能力提示均落入该首帖话题，主群不新增顶层消息；
  - 同一伙伴在两个新话题中同时被 `@` 时并发执行且上下文完全不串；
  - 首帖首答 → 话题内追问命中同一 Session；
  - `response_mode = all` 时首帖自动回答、话题内人类互聊不插嘴；
  - 切换模式瞬间已入队执行按 `target_thread_root_id` 稳定落位。
- **跨版本兼容**：新端连旧服（隐藏开关、原样工作）、旧端连新服（正常读写已有消息，受限操作收到明确服务端拒绝）。
