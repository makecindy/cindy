---
title: "协调多个并行任务"
description: "让执行任务主动交件，确认接收方已核收，换任务时接着做，避免重复派发。"
sidebar:
  order: 3
sources:
  - "packages/lizi-mcps/src/xdt-helper/send_to_session.ts"
  - "packages/lizi-mcps/src/xdt-helper/list_dispatched_tasks.ts"
  - "packages/lizi-mcps/src/xdt-helper/list_session_queue.ts"
  - "packages/lizi-mcps/src/xdt-helper/get_chat_history.ts"
  - "apps/desktop/src/main/maker-ipc/dispatchReceipt.ts"
  - "apps/desktop/src/main/maker-ipc/taskActionHost.ts"
verified: 2026-12-27
verifiedRevision: 9b42373f56ad1a87c96ef0ec0c1ca640f0819e27
---

打开一个普通任务，专门用来协调各个项目。让 Cindy 给每项长期工作一个唯一编号，记录项目、执行任务 ID 和下一步。普通任务写出最终答复后，还需要把结果发回协调任务。提前约好怎么回传，就不必等到下次定时检查才核收。

## 派单时约好回传和下一步

把下面这段发给协调任务，把项目名和工作内容换成自己的。这个例子用的是同一台电脑上的普通任务。

> 请协调两个项目。A1 为项目甲起草公告，等我审核才能发布。B1 检查项目乙的文档链接，B2 根据 B1 的结果整理修复清单。A1 和 B1 现在就分别开始，B2 只等 B1。
>
> 先按编号查重。用 `send_to_session` 派单。新工作用 `project_path` 指定已有项目，记下编号和返回的 `target_session_id`。继续已有工作时务必传原来的 `target_session_id`，省略它会新建任务。
>
> 每次派单都把这段要求连同编号发给执行任务：“请用 `send_to_session` 发回派单任务，`target_session_id` 填消息来源的 `session_id`。在 `message` 里写编号、产物位置和验证结果。完成时带 `receipt_status=done`，失败时带 `failed`，等审核或需要决定时立即用 `blocked` 说明在等什么。”
>
> 每收到一份结果，先核对产物，写下编号、核收结论和下一步。马上启动条件已满足且还没派出的工作。派完就结束本轮，不要循环等待。

例如，A1 在等审核时，B1 交件后，协调任务可以回复“B1 已核收，发现两处失效链接，已派 B2”。审核通过后，让协调任务按原 ID 通知 A1 继续。

跨电脑新建普通任务时，用 `device` 指定任务和文件所在电脑。如果目标电脑把另一台电脑提供的模型设为默认，省略模型和来源即可沿用该设置。回执中的 `provider_device_id` 会标明实际提供模型的电脑。要指定任务所在电脑提供模型，请传 `provider_device_id="local"`。

## 确认接收方处理到了哪一步

默认情况下，回传消息可以唤醒空闲的接收任务。接收方忙时，消息排在当前轮后面。请 Cindy 按同一编号核对以下记录。

1. **看发送结果。** `wake_kind=queued` 只确认已入队。记下返回的 `queued_message_id`（如有），不要重发。
2. **看接收方队列。** 用 `list_session_queue`，把 `session_id` 设为接收任务 ID。在 `queue` 中按消息 ID 或 `content_summary` 找编号。`consuming=true` 表示正在投递。即使队列已空，还要查对话。
3. **看核收结论。** 用 `get_chat_history`，把接收任务 ID 放进数组 `session_ids`。在 `messages` 中核对来信和之后带编号的答复。只有来信时，先看接收方是否还在处理。若该轮已经结束，请它核收已有结果并继续下一项。

## 缺少回信时补收

可以用[定时任务](/docs/zh-cn/work/automation/)偶尔查漏。让原协调任务调用 `list_dispatched_tasks`，在 `tasks` 中查看 `session_id` 和 `phase`。`finished` 只表示本轮结束。默认只列当前任务用 `send_to_session` 新建的本机未归档任务，查归档项可传 `include_archived=true`。其他电脑的任务和协同 Worker 不在其中。

- **执行任务已有答复。** 对照两边的历史和接收方队列。若漏了回传，直接从执行任务的历史取回结果核收，或请原任务只补发结果。需要核对发送调用时，在历史查询的 `roles` 中加上 `tool_use` 和 `tool_result`。
- **投递结果不明。** 遇到 `DELIVERY_UNKNOWN`，先核对目标任务的历史和队列。新建时也可能已经建好了，按返回的 `target_session_id` 查找。未确认前别再发，也别重新建任务。
- **换了协调任务。** 先让旧协调任务停止派单，交接编号、双方任务 ID、已核收结果和待办。新协调任务的派单列表看不到旧任务派的工作。让新协调任务核对旧任务的历史和队列，再按原执行任务 ID 发送“后续结果请回给我，不用重做”。交接期间发往旧任务的结果按编号补收一次。

`receipt_status` 只适用于本轮由本机派单消息触发、且回给该派单任务的情况。如果你直接在执行任务里让它继续、改发给其他任务或跨电脑回传，请发不带这个参数的普通消息，否则会收到 `INVALID_ARGS`，消息不会发出。
