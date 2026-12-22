# 任务移动交接计划与 Goal

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

- 沿用 `maker:task-copy`，不新增通道、动作、中转帧或数据库迁移；三处只追加可选字段。
- 接收端 Node Host 在调度器与 Goal 运行时都就绪时，于 `preflight` 回包追加能力位 `peerBindings: 1`。
- 发送端仅在任务带可移动的计划或未结束的 Goal 时，才在工作区清单的 `move` 中追加：
  - `bindings`：与 Desktop 相同的 `TaskMoveBindingsBundle`，最多 100 个计划；
  - `sourceWorkingDir`：源目录，接收端据此把计划里的路径改到新目录。
- 同一任务在 `receipt` 回包追加 `restoredBindings: { schedules, goals }`，列出接收端已恢复的项目，只在 `stage: 'active'` 时出现。
- 旧 Node Host 不认识 `move` 里的新键，读清单会拒绝。因此发送端在上传前就要求 `peerBindings: 1`，对端缺位时以 `MIGRATION_UNSUPPORTED` 拒绝，不写记录、不上传。
- Desktop 对端不声明 `peerCopy`，带不带绑定都会在 `preflight` 被拒。
- 不带绑定的移动和普通复制不发新字段，旧对端照常可用。
- 接收端没有绑定所有者时，遇到带 `bindings` 的清单以 `MIGRATION_UNSUPPORTED` 拒绝；清单格式不对时返回 `MIGRATION_INVALID_MANIFEST`。
- 接收端在导入提交并把回执置为 `active` 之后才恢复计划与 Goal：
  - 计划用确定性 id 恢复，重复恢复会复用同一条；
  - Goal 以暂停状态导入，自动续跑被接受后，原本在运行的 Goal 再继续。
  - 计划里在源目录之内的路径改到新目录；经 `..` 跳出源目录的计划不恢复，留在源端按未到达处理。
  恢复结果写进本机回执的 `move.restored`。只有单项校验或身份不符的计划与 Goal 会被跳过；调度器未就绪、占用、账号变化、数据库出错等暂时失败让本次回执失败，已恢复的部分也不写回执，之后由 `receipt` 全部重做。
- 源端收到含 `restoredBindings` 的 `active` 回执后，先写移出分隔消息，再逐项收尾，可重试：
  - 已到达的计划删除，未到达的暂停；
  - Goal 以 `paused: task moved to another computer` 暂停。
  移出标记之后在源端改过的计划或 Goal 保持原样，不出现在 `movedBindings` 和 `pausedBindings` 中。
  逐项收尾只跳过校验不符或已不存在的项；调度器未就绪、占用、账号变化、数据库出错等暂时失败时，记录保持未完成、可继续重试，之后重试时再完整收尾一遍，已删除、已暂停的项再次收尾时不变。
- 收到 `active` 之前，源端在重发被打断的移动前核对绑定摘要，有变化时返回 `MIGRATION_WORKSPACE_CHANGED`。收到之后不再比对，源端的后续改动不会挡住收尾。
- 声明了能力位、`active` 回执却缺少 `restoredBindings` 时，源端按 `MIGRATION_OUTCOME_UNKNOWN` 保留记录，不动本机绑定。
- 仍不随任务移动的绑定：
  - 共享任务与 IM 绑定：以 `MIGRATION_TASK_BOUND` 拒绝；
  - 官方机器人路由：以 `MIGRATION_TASK_BUSY` 拒绝；
  - 脚本、Webhook、群投递计划：留在源端，收尾时暂停；
  - 队友计划：留在源端，不动。
- 回归入口：Host `apps/host/src/assembly/task-copy.test.ts` 与 `task-copy-receiver.test.ts`。
