# 委派任务与自动任务的完成通知策略

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

既有 `SessionActivityPayload` 可选字段 `completionNotification` 影响远端桌面、手机与飞书完成通知：
`pending` 表示该轮终态回传正在判定，`teammate` 表示同一委派执行结果已成功交回伙伴，
`silent` 表示本轮完成静默（即使保留历史未读，也不重新弹出、响铃或发外部通知）；
缺省或未知值按普通任务完成通知处理。完成 phase、摘要和 attention 在 pending 阶段照常发送，
回传决定通过同一活动通道更新；执行宿主等到真实 `done` 的回传边界再决定，前置
`status: Done` 不能提前消费归属。本机外部通知共用这一决定；控制端的手机/飞书调用
在活动仍运行或 `pending` 时等待同一活动通道更新，已回传伙伴或本轮静默则取消调用。
没有活动记录（例如静默完成的清除帧早于 renderer 的 done 回调）不能当作新完成的证据。
`silent` 随未读账本和重连快照保留，新一轮运行清除；聊天过程与历史未读不受影响。已读、断开、
新一轮运行、报错或待交互使旧完成调用失效，不延迟错误与待答通知，也不更改任何未读。
控制端桌面仅对已观察运行的任务补发必要 fallback 一次，重连的
基线终态不补发历史提醒。错误与待交互不受此字段影响。

新控制端连接旧执行端时，明确的普通未读完成仍按原规则通知；旧控制端忽略该字段或未知枚举，
仍可能发独立完成通知，完整远端去重和保留旧未读时的静默需要两端更新。
手机外部推送在执行端及远控 Desktop 的通知出口完成去重，手机无需新增协议处理；
移动列表继续原 phase/attention 语义。无需服务端、数据库 migration 或 Mobile fingerprint 改动。

V1 伙伴后台任务退役后（2026-11-08，见[「伙伴后台任务（委派）退役」](teammate-background-task-delegation-retirement.md)），新执行端不再发出 `pending` / `teammate`：
宿主不再判定「同一委派执行结果已交回伙伴」，完成通知按普通任务处理。控制端继续识别旧执行端
发来的这两个值，不改字段或枚举。

### 通用轮次静默通知（2026-12-04）

- 轮次级静默（`send_to_session(..., silent: true)`、脚本 `sessions.dispatch(..., silent: true)`、Orca `send_to_lead(..., silent: true)`、以及任务内
  `cindy_helper` 的 `silence_current_turn` / `notify_current_turn`）在完成事件上统一复用了既有的
  `SessionActivityPayload.completionNotification: 'silent'` 与 `SilencedRelayHoldRegistry`（`done` 时若携带
  `agentMeta.quietArchivePending: true` 则在远端活动流保持 `running` 直到静默归档提交，避免远端桌面与手机端
  收件箱一闪进「待处理」）。成功结束的活动可附带 `turnInboxPolicy`（`silent` / `notify`），只记录该轮明确的决定：
  静默不进入「待处理」，明确恢复提醒可覆盖项目默认免打扰。该字段不改变未读、错误、待交互或通知渠道，
  不新增推送通道，缺省或未知值继续用旧判据。执行宿主保留本次运行期间的终态，可在连接恢复时随活动重放；
  新轮次开始后退役，不落盘。旧版控制端忽略该字段。无需服务端、数据库或 Mobile 原生变更。
- 桌面 Agent Island 与 Node Host 均以最终 `done` 为成功完成提醒的入口；同轮前置或尾随的
  `status: 'Done'` 不发未读、声音或活动完成提醒，取消、失败与待交互仍走各自的事件入口。
- 个人 IM 与官方渠道的后台回传在成功终态上读取宿主已确定的静默决定；即使运行登记已清理，也不补发静默结果。
  失败和待交互照常提醒；伙伴专线的渠道终稿不受个人静默影响。续跑中间边界不产生成功回传。
- 跨电脑 `send_to_session`（`maker:session:handoff`）新增可选请求字段 `silent?: boolean`，由接收端能力位
  `SESSION_HANDOFF_CAPABILITY.silentDelivery: 1` 门控：仅当发送端显式传 `silent: true` 且目标电脑未声明
  `silentDelivery: 1` 时，在发出前 fail-closed 返回 `REMOTE_UNSUPPORTED`；不传 `silent` 时与旧版目标电脑完全兼容。
