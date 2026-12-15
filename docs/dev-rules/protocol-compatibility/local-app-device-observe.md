# 本机应用查看并切换任务（2026-11-19）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

本机 Agent API v1 可选追加 `device/activity` 与 `device/session/focus`，供外接硬件的伴随进程
（Stream Deck、宏键盘、ESP32 等）显示任务状态并打开任务，来源见 makecindy/cindy#11188。
`capabilities` 只在宿主提供对应能力时声明 `features.deviceObserve` 及这两个 method；旧版
Cindy 对它们返回 `METHOD_UNSUPPORTED`，旧客户端不调用即不受影响，既有令牌、恢复句柄与
工具策略不变。

应用授权记录可选保存 `observeLocalTasks: true`，缺省与旧授权均为关闭，`grants.json` 仍为
schema 2；不认识该字段的旧版本读取后按关闭处理，再次写入会丢掉它，升级后需重新开启。
设置操作 `local-agent:set-observe-local-tasks` 只接受本机受信 Renderer，不进入 device-link 的
invoke 白名单，RPC 参数不能开启。未开启时两个 method 返回 HTTP 403 与
`DEVICE_OBSERVE_DISABLED`，且不读取任务。

任务条目只有 `id`、`title`、`agentKind`、`status`、`lastActivityAt`、`startedAt`；
服务端按白名单重新投影，消息正文、工具参数、当前动作摘要与路径不出进程。
`agentKind` 是执行引擎，使用与 `models[].engine` 相同的 `claude-code`、`codex`、`pi`、
`acp`（插件提供的引擎）；客户端对未知值原样显示。
`status` 取值 `running`、`awaiting`、`error`、`done`、`idle`，客户端遇到不认识的值按 `idle`
显示。后续只追加可选字段。`cursor` 是不透明的单调整数，跨实例不复用。

`device/session/focus` 只接受该应用上一次通过 `device/activity` 收到、且目前仍可见的任务；
宿主重启后内存中的已读记录不保留，应用必须重新读取后才能打开任务。

| method | params | result / 语义 |
|---|---|---|
| `device/activity` | `{cursor?,waitMs?}` | `{cursor,tasks:[{id,title,agentKind,status,lastActivityAt,startedAt}]}`；返回完整快照 |
| `device/session/focus` | `{sessionId,focus?}` | `{}`；在 Cindy 中打开该任务。`focus` 缺省 true 把窗口带到前台，false 只在后台切换任务 |

- `device/activity` 首次调用不带 `cursor`（或传 0）立即返回；之后带上一次的 `cursor`，列表变化时立即返回新快照，否则最多等待 `waitMs` 毫秒（缺省 20000，上限 25000，0 表示不等待）后返回同一 `cursor`；非法 `cursor` 返回 `INVALID_CURSOR`。每个授权同时最多 4 个等待中的请求，超出返回 `BUSY`；启动初期或切换账号时可能暂时返回 `LOCAL_AGENT_FAILED`，客户端几秒后重试即可；关闭开关、撤销授权或切换账号会结束等待并返回错误。
- 任务范围是这台电脑侧栏里的普通任务（含未归属项目的对话与已转正的边聊），按最近活动排序，最多 100 条；不含已归档、隐藏、审查、未转正边聊、插件页、伙伴任务、SSH 或其他电脑上的任务，也不含团队成员与远端分配节点（团队成员的报错与等待会体现在负责人任务的 `status` 上）。`title` 最长 200 字符并去除控制字符；`lastActivityAt` 与 `startedAt`（仅 `running` 时非空，否则 `null`）为毫秒时间戳。
- `device/session/focus` 首次读取前、重新开启权限后尚未读取或任务已移出列表时返回 `TARGET_UNAVAILABLE`；打开前在数据库与授权层再次复核。Windows 下当 Cindy 未收到最近键鼠输入时窗口可能留在后台并仅闪烁任务栏，调用仍返回 `{}`。

本项只读：发送、中断、回答交互属于另一项独立授权，不随此开关开放。协议与验证见[示例客户端](../../../scripts/examples/local-agent-device-observer.mjs)与 `apps/desktop/src/main/local-agent/__tests__/server.integration.test.ts`。
