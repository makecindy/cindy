# 任务移动不受目标电脑的模型限制

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

- 沿用 `maker:task-copy`，不新增通道、动作、中转帧或数据库迁移，只追加可选字段：
  - `caps` 与 `move-info` 回包追加 `anyModel: true`；
  - 工作区清单 `move.prefs` 的成员追加 `agentDeviceId`，只在任务的模型由另一台电脑提供时发送。
- 目标端声明 `anyModel` 后，移动不再要求它有同样的引擎、插件或模型。接收端为每个成员依次尝试：
  1. 本机能运行的同一模型；
  2. 原来提供模型的电脑（`agentDeviceId`，缺省为源端）仍能远程提供的同一模型，写入任务的 `agent_device_id`；
  3. 本机同一引擎的备选模型；
  4. 本机其他内置引擎的备选模型，任务的 `agentKind` 随之改写；
  5. 保留原设置，等用户选择模型，并且不自动继续。
- 第 2 步在提交导入前由接收端直接读取那台电脑的供应商或插件引擎清单，遵守对方「允许远程使用」的设置；读取失败按不可用处理，继续第 3 步。
- 模型不在接收端运行、或原本就不在源端运行的成员只带对话，不带原生会话记录，首轮由上下文交接恢复。
- 到达分隔消息追加可选字段 `modelHost`（提供模型的电脑名）与 `needsModel: true`。旧客户端忽略，只显示移动本身。
- 滚动兼容：
  - 目标端未声明 `anyModel` 时保持原来的模型检查，不满足时返回 `MIGRATION_TARGET_MODEL_UNAVAILABLE`；任务带 `agentDeviceId` 时返回 `MIGRATION_UNSUPPORTED`。两者都在上传前拒绝，不发新字段。
  - 源端未声明 `anyModel` 时，弹窗只开放自身具备所需引擎的电脑，其余提示更新源端。
  - Node Host 暂不声明 `anyModel`，收发行为不变。
- 普通复制（不带 `move`）规则不变：仍要求目标端有可用模型，仍以 `MIGRATION_REMOTE_AGENT_UNSUPPORTED` 拒绝模型在另一台电脑上的任务。
- 普通分享文件导入忽略 `agentDeviceId` 与引擎改写，不能借此指定另一台电脑。

## 移动自己等待和重试

- 追加可选字段 `waitingFor: "queue" | "directory"`（只与 `waitingForTurn` 同时出现）与 `moveInfo.queued`。旧界面忽略，仍显示「这一轮结束后移动」。
- 运行中且有排队消息、或另一个任务正在使用同一目录时，移动保持等待且不锁定输入，空闲后自动开始。排队消息暂停且 20 秒没有新轮次运行时，不再等它们处理完，改为随任务带走（见下节）。查看状态不重新计时，只有这个任务自己的轮次会。
- 打包期间内容变化、上传中断时，源端在同一次移动里最多重试三次。
- `receive` 发出后，只有目标端明确答复失败才会再次上传。没有答复时记为 `confirming`，由 `status` 触发 `receipt` 查询，间隔从 30 秒倍增到 10 分钟，期间只自动补传一次。在目标端确认没有收到之前，源端不得自行解除锁定，否则两台电脑会各有一份任务。
- 任何任务的一轮结束都会唤醒全部等待中的移动，包括等同一目录的移动。没拿到源端锁、实际没执行的恢复或核对不计入次数，稍后再试。
- 普通复制不自动重试。

## 带不全也照样移动

只在移动（带 `move`）且目标端声明 `partialMove` 时生效；`caps` 回包追加 `partialMove: true`，与 `anyModel` 分开协商，因为只声明 `anyModel` 的上一版接收端会丢掉 `left`，也不会处理带走的排队消息。目标端未声明时保持原来的拒绝码和排队限制（包括 `MIGRATION_TASK_QUEUED`），不带 `left`；普通复制规则不变。源端弹窗对只声明 `anyModel` 的电脑，在有排队消息或带不全时提示更新。

- 每个项目依次尝试：只带代码改动 → 整个文件夹连同 Git 历史 → 整个文件夹但不带 Git 历史 → 去掉可重建的目录（依赖、构建产物、缓存）→ 空文件夹。没有读取权限的条目跳过。打包期间反复变化的条目，在最后一次重试时跳过。
- 附件超过大小限制、目标端空间不足或目标端无法写入时，源端换更小的内容重发：先减项目文件，再丢图片，最后只带对话文字。每次重发都用新的传输编号；没有明确答复时仍按上节的 `confirming` 处理，不得重发。
- 空闲任务里没有会话在处理的排队消息随任务带走，写进到达后的第一条提示，由 Agent 继续处理。它们在源端不再执行。
- 工作区清单 `move` 追加可选字段 `left`，列出每个项目缺少的部分、仓库地址与分支、跳过的条目、图片数和带走的排队消息。接收端校验后写入上下文交接，由 Agent 按需补齐；字段损坏时以 `MIGRATION_INVALID_MANIFEST` 拒绝。
- 追加可选字段 `estimate.leaves: "rebuildable" | "files"`、`TaskMigrationView.left` 与到达分隔消息的 `left`（同为 `TaskMoveLeft`）。旧客户端忽略，只显示移动本身。
- `skippedReasons` 追加 `MIGRATION_FILE_UNREADABLE` 与 `MIGRATION_FILE_CHANGED`。旧界面显示原码。
- 来自飞书、Slack 等聊天的任务可以移动。原聊天收到任务去向的回复，发 `/new` 开始新任务。
- 仍然拒绝移动的情况：目标端关闭了远程控制、任一端版本过旧、目标端连对话文字都放不下、任务运行在 SSH 服务器上、目标是独立 Node Host。
- 回归入口：`apps/desktop/src/main/task-migration/__tests__/` 下的 `service.test.ts`、`partialMoveCore.test.ts`、`packProject.git-integration.test.ts`，以及 `apps/desktop/src/main/session-share/__tests__/sessionShareImport.test.ts`。
