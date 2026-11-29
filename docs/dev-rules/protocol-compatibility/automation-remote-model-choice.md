# 自动化的远程模型选择

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

`Schedule` / 创建与更新输入增量增加可选 `modelAgentDeviceId`：缺省保持旧版绑定任务的位置继承，
空字符串表示自动化所在电脑，非空使用既有远程／分享 Agent 标识。SQLite 新增可空文本列，
SQL NULL 对应缺省；项目 `version: 1` 配置同样允许该字段，旧文件无需改写。
既有 `agentDeviceId` 仍只提供新建／重建任务的默认位置；绑定任务存在时继续跟随它的当前位置。
显式 `modelAgentDeviceId` 优先于该默认值（包括空字符串本机），仅查看或修改旧记录的非模型字段
不会将默认位置转换为显式覆盖。MCP 的旧 `agentDeviceId: "local"` 仍沿用原协议；从
`schedule_list_models` 选择本机并填写 `modelAgentDeviceId` 时使用空字符串，不使用 `"local"`。
绑定任务或持续模式的 Agent 自动化显式选本机时也须有 `modelAgentKind` 与 `model`；不完整选择在保存前拒绝，
不把“选本机”误作继承绑定任务的位置。更新可沿用已存的完整选择，恢复跟随时清除显式选择。
支持选择其它电脑或分享供应商的执行端在 `maker:get-capabilities` 返回
`supportsScheduleAgentDeviceSelection: true`。
远程创建定时任务前，调用方还必须看到 `supportsRemoteScheduleDirectoryCheck: true`。旧端虽有 `maker:schedule:create`，但不会检查 `workingDir` 是否存在，因此缺此能力时必须在写入前返回 `REMOTE_UNSUPPORTED`，不能静默落库。
新调用方只有明确看到此能力才向其它电脑提交位置选择；旧端未知字段会被忽略，禁止静默降级。
跨电脑更新非空 `modelAgentKind` 时，即使省略位置以继承原位置，也必须先确认既有
`supportsScheduleModelSelection: true`；旧端不支持时在写入前拒绝。同时设置位置或清空模型
字段时，两项所需能力一起核验，复用一次能力查询及原有账号代次检查。
跨电脑 `schedule_update` 清空 `modelAgentDeviceId` / `modelAgentKind` / `model` / `providerId` /
`effort` 时，同样先核验此能力，再保留可序列化的 `null` 发送；接收端 IPC 转成带 key 的
`undefined` 后交给 Scheduler 与存储。省略字段仍是不修改，不在发送前丢掉清空意图。
旧调用方修改新自动化的非模型字段仍保留位置；修改模型路线却未携带已固定的位置时拒绝保存，
避免意外把另一台电脑的供应商当作本机来源。执行与恢复仍使用既有远程授权、目录与切换协议。
直接发送与排队派发在准备完成后，按实际运行位置、模型及供应商重新读取远程目录；来源或模型
已停用、离线或授权不可用时拒绝本次调用，排队项取消发送预留并失败收口，不回退到本机来源。
`Schedule` / 创建与更新输入增量增加可选 `modelGroup`（模型组即模式的 id，按目标电脑自己的模型组解析；
SQLite 新增可空列，SQL NULL 对应没选模式）。跨电脑创建或更新时带非空 `modelGroup`，调用方必须先看到
`maker:get-capabilities` 的 `supportsScheduleModelGroup: true`，否则在写入前返回 `REMOTE_UNSUPPORTED`：
旧端会丢掉这个未知字段后照样报成功，任务静默按具体模型运行。清除（`null`）不需要此能力，复用同一次能力查询。

Node Host 接入基础定时任务后，同账号控制端使用原有 `maker:schedule:*` 基础管理通道和
`maker:schedule:event` 推送。Host 就绪时声明已有的目录校验能力，在执行机上校验
`workingDir` 后保存。Host 同时声明 `supportsScheduleModelSelection` 和可选的
`supportsScheduleLocalModelSelection`。后者允许设置或清空本机模型字段，包括空字符串的本机标记。
指定其它电脑或分享供应商的标识仍需 `supportsScheduleAgentDeviceSelection`。旧控制端忽略
可选标记，仍按旧规则判断。旧被控端未声明相关能力时，调用方在写入前拒绝。
基础定时任务阶段未接通的脚本、前置检查、已有任务绑定、远程 Agent、模型组和外部触发会明确拒绝，
防止写入后改用另一种方式执行。旧 Host 仍沿用原有的能力缺省和通道不支持回执。

Host 高级执行阶段复用桌面的调度主体，接通本机脚本、前置检查、已有任务绑定、
持续会话、工作目录、worktree 和模型组。Host 只有本机 Agent 执行位置：
`supportsScheduleAgentDeviceSelection` 继续不声明，指定其他设备时控制端沿用
`REMOTE_UNSUPPORTED` 在写入前拒绝；直接向 Host 发出的旧请求由 Host 以
`INVALID_PARAMS` 确定拒绝，不把未知字段静默丢弃。模型组使用既有可选的
`supportsScheduleModelGroup`，旧端未声明时调用方在写入前拒绝，清空仍可传 `null`。
本阶段没有新增 channel、请求字段、数据库迁移或重试；旧控制端仍可管理基础计划。
Host 尚无桌面的绑定任务临时模型档案。绑定已有任务或使用持续会话的计划，带
`modelAgentKind` 时在创建或更新时明确拒绝。持续会话会在首轮生成任务后建立绑定，
因此首次保存时也做同一检查。未显式另选档案的绑定任务沿用原有选路规则，
模型组仍可用于新任务。

Host 在写入前拒绝远端 Agent 位置或桌面通知时，沿用 `IPC_ERROR` 回执及其
`[INVALID_PARAMS]` 前缀。原因以 `[SCHEDULE_UNSUPPORTED:agent-location]` 或
`[SCHEDULE_UNSUPPORTED:desktop-notifications]` 开头；绑定任务显式另选 profile
使用 `[SCHEDULE_UNSUPPORTED:bound-model-selection]`。标记后是可供旧控制端展示的英文说明。
桌面和手机识别标记后用各自的语言显示，收到无标记的旧回执时沿用原来的错误说明。
只更新 `agentDeviceId` 也先检查既有的位置能力。同一操作最多查询一次目标能力；
拒绝时不发写请求。中转继续原样转发该消息字符串。
