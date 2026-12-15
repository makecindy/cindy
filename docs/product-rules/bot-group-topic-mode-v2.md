# 群聊话题模式二期产品与技术方案

> **状态**：已确认二期范围并进入客户端实现。一期规则见 [群聊话题模式一期产品与技术方案](bot-group-topic-mode-v1.md)，跨端协议契约见 [群聊话题模式协议兼容](../dev-rules/protocol-compatibility/bot-group-topic-mode.md)。

## 1. 已确认二期范围（2026-12-09）

1. **慢速模式 / 限频（Slowmode）**：
   - 区分两个独立频率设置：**发新话题间隔**（仅话题模式生效）与**发言 / 回复间隔**（普通群与话题模式共用）。
   - 预设档位：关闭（`0`）、10 秒、30 秒、1 分钟、5 分钟、15 分钟、1 小时；服务端下发的其他合法正整数也按实际时长展示。
   - **豁免角色**：群主（`owner`）、管理员（`admin`）与伙伴 / 群 Cindy（`bot` / `integration`）天然豁免。
2. **锁定 / 结案话题（Lock Thread）**：
   - 群主与管理员可随时锁定或解锁任意未删除的非系统话题首帖。
   - 锁定后全员只读（不可发表新回复或唤醒新 Bot），仍可读、可搜索、可取消关注、管理员仍可删不当回复；进行中的 Bot 执行照常完成不强杀。
   - 切回普通群后，对存量已锁定话题仍保留管理员「解锁话题」入口，避免死锁。
3. **存量老群切换分界线**：
   - 存量普通群切换为话题模式后，切换之前的历史主群聊天保留原有连续聊天流展示（已有 Thread 仍可正常打开讨论），仅从分界线起的新消息以话题卡片展示。
   - 往返切换（普通 ↔ 话题）逐段保真：每段历史保留当时发出时的展示形态，并在模式切换点显示清晰的分界提示（「从这里开始使用话题模式」/「从这里恢复普通聊天」）。
4. **桌面端展开话题选中块高亮**：
   - 桌面端右侧展开话题面板（含原生右侧栏 `group-thread` 标签页与内嵌话题面板）时，左侧主时间线对应的话题卡片或普通消息同步呈持续的选中块高亮；切换话题随之转移，关闭或收起右侧栏立即清除，多选分享模式下不显示。

## 2. 完整生命周期闭环

### 2.1 慢速模式（设置 → 生效 → 调整/关闭 → 碰撞恢复）
- **正向配置**：Desktop「群管理」与 Mobile「群管理」仅在服务端声明 `groupSlowmode: 1` 且当前用户为群主/管理员时展示限频选项；保存走 `PATCH /conversations/:id`（乐观锁 `expectedRevision`）。
- **发送体验**：非豁免成员在开启限频的输入区看到克制的次级规则提示；发送成功后立刻进入该作用域倒计时（`tabular-nums`），倒计时期间允许继续编辑草稿、仅禁用发送按钮，倒计时归零自动恢复可发送。
- **修改与关闭**：管理员调短间隔或关闭限频后，客户端依据最新配置立即重算/清空倒计时，不残留旧冷却。
- **多端并发撞线恢复**：若多设备几乎同时发送触发服务端 `429 SLOWMODE_LIMITED`，客户端**不触发账号级全局 429 冷却、不进后台自动重发死循环**，而是撤回乐观消息、完整保留正文/标题/附件草稿，并按服务端 `retryAt` / `retryAfterMs` 对齐倒计时。

### 2.2 话题锁定（锁定 → 只读提示 → 解锁 → 并发碰撞恢复）
- **入口**：主时间线话题卡片更多菜单（Desktop）/ 长按菜单（Mobile）、以及话题面板顶部菜单。
- **锁定态呈现**：
  - 话题卡片元信息栏与话题面板顶部展示轻量「已锁定」标识；
  - 话题面板底部输入框替换为只读状态提示「该话题已锁定，无法继续回复」，群主/管理员在同位置直接提供「解锁话题」动作，一步闭环。
- **失败恢复**：成员本地未刷新即向刚被锁定的话题提交回复时，服务端返回 `409 TOPIC_LOCKED`，客户端撤回乐观回复、保留草稿并提示「该话题已锁定，无法继续回复」，同时刷新话题状态。

### 2.3 存量老群切换分界
- **优先使用服务端 `entry_mode`**，其次按时间线中的 `cindy.chat-mode-changed` 系统事件或 `room.chat_mode_changed_seq` 推导；一期旧服缺省字段时平滑回退到 `room.chat_mode`。
- 分界线支持两种触发来源：
  1. 时间线中存在 `cindy.chat-mode-changed` 系统事件卡片时直接渲染语义分界线；
  2. 分页边界若跨越不同 `entryMode` 的相邻顶层消息且中间无系统事件，自动插入轻量分界线，避免用户困惑为何上下样式切换。
- 老群普通历史消息在话题模式群中：不渲染为话题卡片，仍可点开已有 Thread 或悬停开串、复制、表情回应与按权限删帖；新话题区保持话题卡片与可选标题体验。

## 3. 客户端与 Host 工程拆解

1. **共享模型与纯规则（`packages/maker-shared`）**：
   - `botGroupChat.ts`：扩展 `BotGroupSummary`（`supportsSlowmode`、`supportsTopicLock`、`slowmodeSeconds`、`topicPostSlowmodeSeconds`、`chatModeChangedSeq`）、`BotGroupMessageView`（`entryMode`、`locked`、`lockedAt`、`lockedBy`、`canLock`）、`BotGroupThreadSummary`（`locked`）、`ChatGroupAction`（`update` 增加 `slowmodeSeconds`/`topicPostSlowmodeSeconds`；新增 `lockTopic`）、`BotGroupErrorCode`（`SLOWMODE_LIMITED`、`TOPIC_LOCKED`、`TOPIC_LOCK_FORBIDDEN`）、`BotGroupFailure`（可选 `retryAfterMs`/`retryAt`/`slowmodeScope`）。
   - 纯函数：`normalizeBotGroupSlowmodeSeconds`、`isBotGroupSlowmodeExempt`、`activeBotGroupSlowmodeSeconds`、`canLockBotGroupTopic`、`readBotGroupChatModeChangeEvent`、`resolveBotGroupTimelineEntryModes`。
   - `botGroupPresentation.ts`：补齐 3 个新错误码映射与系统事件文案支持。
2. **Desktop Main & Node Host（`apps/desktop/src/main/maker-ipc/`、`apps/host/`）**：
   - `chatServerErrors.ts` / `botGroupOutboxCore.ts`：精确隔离 `SLOWMODE_LIMITED` 与全局 429 重试/冷却，透传 `retryAfterMs`/`retryAt`；加入 `TOPIC_LOCKED` 永久拒绝拦截。
   - `chatServerGroupCore.ts` / `chatServer.ts` / `chatGroupSend.ts` / `botGroupRemoteResourceCore.ts`：映射新能力位与房间/消息字段、校验与发送 `slowmodeSeconds`/`topicPostSlowmodeSeconds`、`lockTopic` 请求与远控透传。
3. **Desktop UI（`apps/desktop/src/renderer/features/bots/`）**：
   - `ChatGroupSettings.tsx`：群管理增加限频配置（普通群单选发言间隔，话题模式分别配置发新话题间隔与回复间隔）。
   - `BotGroupComposer.tsx` & `ChatThreadPanel.tsx` & `BotGroupChatView.tsx` & `BotGroupTimelineItem.tsx` & `BotGroupThreadViews.tsx`：慢速模式提示与实时倒计时、锁定/解锁操作与只读恢复条、老群分界线与历史连续聊天渲染。
4. **Mobile（`apps/mobile/src/`）**：
   - `chatServerClient.ts` / `chatOutbox.ts` / `useChatServer.ts` / `botGroupRemote.ts` / `useBotGroupSettingsManagement.ts`：直连与经电脑双路径完整对齐，严格隔离 `SLOWMODE_LIMITED` 不触发 `ACCOUNT_COOLDOWN`。
   - `ChatGroupSettingsSheet.tsx` / `BotGroupComposer.tsx` / `BotGroupChatScreen.tsx` / `BotGroupMessageGestures.tsx` / `BotGroupThreadListSheet.tsx`：双端体验一致并补全所有 12 语种 i18n。
