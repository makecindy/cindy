# 伙伴名册置顶（Remote Resource，2026-12-04）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

桌面伙伴侧栏已支持本机伙伴置顶（`bot_profiles.pinned_at`，按置顶时间降序固定排序）与群聊置顶（账号级本地偏好），
手机伙伴段原只按活跃时间排序且没有置顶写入口。本改动为私聊伙伴补齐跨端置顶协议，并在手机端同时支持私聊和群聊置顶：

- **声明**：`teammates` 集合的 `bot` 行在 `display` 中追加可选 `pinned`（`boolean`）和 `pinnedAt`（Unix 毫秒时间戳，已置顶时下发）。
  带 `pinned` 字段的电脑接受该行的 `pin` 动作；旧电脑省略这两个字段，新手机对旧电脑行和纯云端占位行自动回落到手机本机按账号保存的置顶偏好，待电脑升级下发 `pinned` 后无缝切换回电脑权威记录。
- **请求**：沿用 `maker:remote-resources:invoke`，`collectionId: "teammates"`、`actionId: "pin"`、
  `resourceRef: { collectionId: "teammates", kind: "bot", id }`、`input: { pinned: boolean }`。
  只接受布尔值；旧电脑对未知动作回 `UNSUPPORTED_CAPABILITY`。
- **响应**：`{ effects: [{ kind: "refresh-collection", collectionId: "teammates" }], pinned, pinnedAt }`。
  写入的是这台电脑自己的伙伴记录（与桌面侧栏、`local-db:bots:update` 的 `pinned` 同一字段），
  因此其他电脑和手机重读后看到同一置顶状态。
- **一致性**：`pinnedAt` 已包含在 `revision` 里；写入后电脑按既有 `maker:remote-resources:changed`
  推送（Desktop 走 `broadcastBotRemoteResourceChanged`，Node Host 走 `companion_roster_changed`），
  控制端重读列表。重复提交同一状态不产生第二次写。
- **安全边界**：沿用同账号设备控制授权、撤权、共享任务 / 供应商分享对端拒绝与伙伴可见性校验；
  请求仍由 `remoteResourceContext` / Host `captureResourceAccess` 检查通道、控制器与 Desktop hold 状态。
  写前复核账号 owner 与伙伴仍可见，写后复核未切换。
- **群聊与排序**：群聊（Chat Server 共享群与旧电脑群）沿用桌面端 #14374 规则，按账号保存在手机本机，归档、退出、隐藏或解散时自动清除置顶。
  私聊与群聊在手机伙伴段混排：置顶项固定排在最前，多个置顶项按 `pinnedAt` 降序稳定排列（不因新消息打乱顺序），未置顶项按最近活跃时间降序排列。

不新增 device-link 通道、帧、能力位或 relay 行为，官方与自建中转只透传既有 `invoke`／`push`，服务端与自建中转（`packages/device-link-relay`）均无需修改或升级；
无原生指纹变化。旧控制端忽略新字段，旧电脑继续正常列表与对话。回归入口：Desktop
`botRemoteResourceProvider.test.ts` 与 `botRemoteResourceProjection.test.ts`、Host `companion-stream.test.mjs`、Mobile
`remoteResources.test.ts`、`teammateNavigation.test.ts`、`TeammateList.test.tsx` 与 `HomeTeammatesSection.test.tsx`。
