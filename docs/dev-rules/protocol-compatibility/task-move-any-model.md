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
- 运行中且有排队消息、或另一个任务正在使用同一目录时，移动保持等待且不锁定输入，空闲后自动开始。空闲任务里没有会话在处理的排队消息仍以 `MIGRATION_TASK_QUEUED` 拒绝。
- 打包期间内容变化、上传中断时，源端在同一次移动里最多重试三次。
- `receive` 发出后，只有目标端明确答复失败才会再次上传。没有答复时记为 `confirming`，由 `status` 触发 `receipt` 查询，间隔从 30 秒倍增到 10 分钟，期间只自动补传一次。在目标端确认没有收到之前，源端不得自行解除锁定，否则两台电脑会各有一份任务。
- 普通复制不自动重试。
- 回归入口：`apps/desktop/src/main/task-migration/__tests__/service.test.ts` 与 `apps/desktop/src/main/session-share/__tests__/sessionShareImport.test.ts`。
