# 卡片点击的处理中状态（`plugin-card-pending`）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

## 约定（2026-12-09，未发布）

网络慢时，卡片按钮不能在插件答复前变回原样。点击状态由电脑宿主统一记录，本机卡片、其他电脑和手机只负责显示：

- 插件在按钮上声明 `data-ghost-pending-label`（纯文字，≤32 字），净化器只在合法的 `data-ghost-action` 按钮上放行。
  邮件卡片由宿主为「发送」「立即发送」写入，文字来自邮件草稿的可选字段 `sendingLabel`。
- 宿主派发 `card-action` 时追加 `clickId`（8–64 位 `[A-Za-z0-9_-]`），并在唤醒插件前记下这一下点击。
  同一张卡上带处理中文字的点击仍在处理时，再次点击返回 `action-pending`，不重复派发。
- 插件可回 `{ type: 'card-action-ack', clickId, status, note? }`：`accepted` 表示开始处理，此后这张卡的任何更新都算答复；
  `done` 表示处理完但不改卡；`rejected` 表示不执行，`note` 为纯文字（≤200 字）。只有收到这次点击的插件能答复。
- 卡片更新在写盘完成后才结束点击，远端读者不会先看到「完成」再看到旧卡。未回 `accepted` 时，仍保留被点按钮
  （存在、未禁用）的更新视为点击前排队的后台刷新，不算答复；由这张卡长出的新卡总算答复。
- 点击投递给插件之前收到的卡片更新都不算答复，写盘完成得再晚也一样；唤醒插件或恢复工作区期间按钮保持锁定。
- 点击一结束（答复、`done`、`rejected`、无答复超时、插件停止或切换账号），宿主就撤掉它带来的任务运行状态。
  `state: 'working'` 的卡仍等自己的 `done`；没有处理中文字的按钮 8 秒解锁时插件可能还在处理，运行状态保留到答复，最长约 3 分钟。
- 时限：4 秒转为 `slow`（保持锁定，提示网络较慢）；45 秒无答复转为 `unconfirmed`（解锁并提示可以重试）；
  已回 `accepted` 的点击最多等到受理后 5 分钟。没有处理中文字的按钮沿用 8 秒短暂锁定，不提示网络较慢。
- 本机卡片通过推送通道 `ghosts:card-pending` 与 `ghosts:card:pending-snapshot` 读取记录。远端读者读取 `plugin-results` 时
  声明 `plugin-card-pending`，宿主在 `plugin-card-actions.data` 中附带 `pending`（无点击时为 `null`），并为动作附带 `pendingLabel`。
  记录变化时宿主发出与卡片更新相同的资源变更通知。

## 点击前恢复任务工作区

- 插件在 `<button data-ghost-action>` 上声明 `data-ghost-restore-workspace`，净化器只在合法的动作按钮上放行。
  未声明的按钮、表单变更和邮件动作不检查工作区。
- 仅当任务未归档、在本机运行，且它的受管工作区确实不存在（`ENOENT`）时才恢复。恢复走与发送消息相同的
  `ensureImWorktreeReady`，不另写恢复逻辑；工作区还在时照常投递。
- 需要恢复时，宿主先答复点击并把它记为 `accepted`，按钮文字换成「恢复中…」，再在后台恢复，避免手机的单次请求超时。
  恢复期间再次点击返回 `action-pending`。
- 恢复结束并投递后，按钮换回自己的处理中文字；未声明处理中文字的按钮清除临时的「恢复中…」，沿用 8 秒短暂锁定。
- 恢复结束后重新核对账号、插件启用状态和批准版本，再投递同一个 `card-action`；核对不过或投递失败时该点击转为 `rejected`。
  恢复失败仍投递，由插件说明原因。
- 旧宿主丢弃未知属性，插件沿用自己的提示；旧手机无需升级。Node Host 暂未接入，行为与旧宿主一致。

## 新旧组合

- 旧插件：不声明处理中文字、不回执。按钮沿用短暂锁定，卡片更新照常结束点击。
- 新插件 + 旧宿主：旧宿主丢弃未知属性，事件不带 `clickId`，插件不发回执，行为与之前一致。
- 旧手机：不声明 `plugin-card-pending`，收不到 `pending` 和 `pendingLabel`，沿用送达后解锁。
- 新手机 + 旧宿主：没有 `pending` 字段，按旧规则在送达后或卡片更新后解锁。
- 新客户端在点击发出途中不按时间解锁；送达后若宿主始终不报告，8 秒后解锁。
- 不新增权限、握手、服务端接口或数据库字段；官方与自建中转透传既有 remote-resource 请求，不需要升级。

回归入口：`cardActionPending.test.ts`、`cardRemoteResource.test.ts`、`MailCardEditor.test.tsx`、
`pluginCardActions.test.tsx`、`packages/maker-shared/src/ghostCardAction.test.ts`。
