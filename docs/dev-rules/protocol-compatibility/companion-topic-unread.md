# 伙伴话题未读（2026-12-24）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

电脑和手机共用一套话题未读口径。私聊主聊天与话题分开计数、分开记已读，只在伙伴行、折叠头像和应用角标处相加。以下字段都是可选追加，不新增通道、动作、能力位、中转帧或数据表。

## 字段

- **话题行**：Electron 桌面的 `local-db:bots:list` 与 `local-db:bots:get`（含手机经设备连接读取的版本）的 `sessions[]` 追加 `unreadCount`（0–100，100 表示至少 100，界面显示 `99+`）、`lastMessagePreview` 和 `lastMessageAt`。只给可以打开的话题下发，因此有 `unreadCount` 也表示话题当前可打开；已归档、已删除、原消息已撤回或主聊天已清空的话题不带这些字段。Node Host 本次不提供这三个字段，也不做这轮查询：它的 IPC 登记指纹按精确相等比对，单端追加字段会让只升级一端的电脑与 Node Host 无法读写伙伴。
- **伙伴行**：`teammates` 集合的 `display` 追加 `unreadCount`（只算主聊天）、`topicUnreadCount`（全部可打开话题之和）、`topicPreview` 和 `topicTimestamp`。后两个字段只在话题最新一条晚于主聊天最新一条消息（按消息时间，不按活动时间）时成对下发，否则都不带；控制端有就用它们显示那句话和时间，不自行比较。原有的 `preview`、`timestamp`、`lastReplyAt` 和 `lastReadAt` 仍只表示主聊天。四个字段均计入 `revision`。
- **手机推送链接**：话题通知在伙伴链接上追加 `resourceThreadRootSessionId` 与 `resourceThreadRootClientId`。超过 `NOTIFY_DEEP_LINK_MAX_LENGTH` 时退回只含任务与设备的原链接。

## 计数与已读

- 未读是已完成、可见且 `createdAt` 晚于 `thread:<sessionId>` 已读位置的伙伴回复。进行中、失败和内部消息不算。是否可见与聊天里的预览同一口径：只有空代码块、无说明图片等看不见内容的回复不算。`turnCompleted: false` 也会由用户停止、任务交接和自动续跑写入，单凭它不能判定失败：只有它的下一条用户、伙伴或错误消息是错误记录时才不计数，分不清时照常计数。最后一句话仍显示这条回复。
- 新建话题时将初始位置设为 `1`，首次打开前收到的回复也算未读。首次加载没有已读记录的旧话题时，以最新可见消息时间为初始位置，空话题用 `1`。自动初始化只补缺失位置，不代表用户已确认阅读。
- 如果桌面窗口稍后才恢复旧阅读位置，电脑用它校正自动起点，手机读取同一结果。恢复位置不能回退用户的实际确认，也不会产生新回执。窗口不会把电脑下发的自动起点当作恢复的阅读位置回传。
- 新建、首次加载或恢复位置写入失败时，当前进程按账号和话题保留待写位置。再次读取时沿用该位置，写入恢复后重试，期间到达的新回复仍计入未读。尚未写入的记录无法跨进程重启保留。
- `teammates` 的 `read` 动作沿用可选 `threadSessionId`。电脑把位置收敛到该话题最新一条已完成回复；不论话题是否仍在回复，都不越过已写入但尚未确认可见（`samplingAttemptPending`）的更早回复，仍在回复时也不越过更早的未完成回复。live pending 以电脑内存里的回复名单为准；已接受但确认元数据尚未成功写入的回复由 settlement 记录持有，并按消息 `client_id` 匹配，不与 `agentMessageId` 混用。首次为旧话题补基线时也保护这些未落库回复，使后续重试成功后仍能计入未读。只有遗留 pending 标记、既不在 live roster 也没有 unsettled settlement 时不拦截。手机主动回执在确认元数据写入失败时不推进；话题响应的 `lastReadAt` 只返回已确认的阅读位置，尚未确认时为 `0`，可能早于请求值。位置只往前走，看话题与看主聊天互不影响。
- `thread:` 已读位置不占用伙伴与群的 2000 条上限，单独最多保留 20000 条，超出时先丢最久没有写入的，不按已读时间排序。
- 已读位置是毫秒时间，两种极端情况会漏掉提醒：一条回复在已读之后才写入，且时间与已读位置是同一毫秒；或电脑时钟回拨，使之后写入的回复时间不晚于已读位置。
- 话题有新回复、回复结束、归档、删除、原消息撤回或已读变化后，电脑沿用 `maker:remote-resources:changed` 通知所属伙伴，控制端重读。只是话题新增消息时附带 `{ kind: 'topic-message' }`，只是已读变化时附带 `{ kind: 'read-position' }`：手机重读期间保留已核实的停止按钮，话题页也保留输入框。合并了其他变化时不带，照常重新核实。

## 新旧端

| 组合 | 表现 |
| --- | --- |
| 新手机连接旧电脑 | 没有新字段，沿用原来的显示，不把缺失当成 0，也不猜数字 |
| 旧手机连接新电脑 | 忽略新字段；不认识 `topic-message`，按普通通知重新核实，话题连续来消息时主聊天的停止按钮会短暂不可用；`read` 请求照常接受。话题推送链接见下 |
| 新电脑显示其他电脑的伙伴 | 本次不显示话题数，保持原样 |
| Node Host 伙伴名册 | 不提供新字段，与旧电脑相同；登记指纹不变，新旧电脑与 Node Host 可任意组合 |

话题推送链接在各版手机上的落点（按首次支持的提交区分）：

- `14ed2554ea`（2026-11-05）及以后：打开该话题，已读带 `threadSessionId`。
- `b76c8fd235`（2026-10-29）起、`14ed2554ea` 之前：打开该话题，但在话题里不上报也不保存已读。
- 更早：不认识话题参数，按伙伴链接转到主聊天，不会停在话题。转到主聊天并核实之前不记已读，话题回复的时间不会用来清除主聊天未读。

官方与自建中转只透传既有载荷，无需升级。

回归入口：Desktop `botTopicActivity.test.ts`、`botRemoteResourceProjection.test.ts`、`botRemoteResourceProvider.test.ts`、`botRemoteResourceInvalidation.test.ts`、`botReadStateStore.test.ts`、`botCanonicalSession.test.ts` 与 `mobileNotify.test.ts`，Host `batch5c1c-bot-profiles.test.mjs`（不含新字段）。
