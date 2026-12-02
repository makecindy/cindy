# Device Link 任务正文快照

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)。

支持 `session-text-snapshot-v1` 的控制端在任务订阅和丢帧修复时收到原有
`maker:session-sync` 推送。根流继续使用外层的 `event` 和 `persistId`。
本机 Claude 有在途子流时，可选的 `childSnapshots` 携带同一任务各子流的
`event` 和 `persistId`。控制端使用外层的任务 ID，将正文按持久化 ID
还原，然后根据 `resyncRequired` 决定是否重读历史。重复快照替换同一条
在途正文。已落库的行优先于快照。

本机 SDK 确认的根流正文与工具事件使用 `agentMeta.parentUuid: null`，
子流使用原父工具 ID。设备托管事件经 JSON 到达时，由持久化端明确投影它选中的归属。
缺少字段时保留旧行为。旧控制端仍读取原有根流，
子流完结后由普通落库消息补齐。新版控制端可以照常读取没有子流数组的旧快照。
快照超出帧预算时保留原格式并要求历史修复。

恢复限于当前订阅的任务和控制端。发出的正文仍走原来的访问检查和可靠推送，
沿用原订阅、排队及重试，无新增通道或轮询。官方和自建中转透明转发业务载荷，
无需解析新增字段或升级中转。
