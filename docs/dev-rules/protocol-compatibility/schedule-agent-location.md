# 定时任务的 Agent 运行位置（2026-10-22）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

`maker:schedule:*` 读回的定时任务与写入参数新增可选 `agentDeviceId`（每次新建任务时 Agent 在哪台电脑或
分享来的供应商上运行，相对定时任务所在电脑；省略 = 本机），旧端忽略该字段。新 host 收到的写入改了
`agentKind` / `modelAgentKind` / `model` / `providerId` 却没带 `agentDeviceId` 时，把运行位置归回本机：
旧版手机端与旧版桌面远程编辑选的是任务所在电脑的目录，沿用旧位置会把那份来源派到另一台电脑。
`null` 同样表示回到本机。`cindy_scheduler` 跨电脑修改定时任务时拒绝设置 `agentDeviceId`，因为位置 id
只对定时任务所在电脑有意义。

项目自动化的 `.cindy/automations/schedules.json`（version 1）与既有 upsert 参数也保留可选
`agentDeviceId`：提升用户自动化、表单编辑和文件同步均与模型／供应商一起保存，字段删除时
清除已保存的位置。新 host 校验设备 ID 格式且要求显式模型；实际运行仍按当前账号的既有
远程／分享授权校验，不因配置文件带了设备 ID 而获得授权。旧配置省略时继续使用本机；旧客户端
不支持该字段，提升或编辑时可能丢失运行位置，远端项目自动化需使用支持此字段的客户端维护。

云端 Host 的普通 Agent 自动化复用同一字段和 `supportsScheduleAgentDeviceSelection`。计划、任务、
工作目录以及工具执行归自动化所在的 Host，Agent 进程和模型来源归选中的同账号电脑。显式位置用目标
电脑授权的目录校验。Host 经既有同账号 Device Link 连接和 `maker:remote-agent:v1` 派发，运行端
须支持虚拟工作区。旧 Host 缺少能力声明时由控制端拒绝远程位置写入。旧控制端可继续修改名称等字段，
修改带完整位置的模型必须一并传 `modelAgentDeviceId`。仅带旧 `agentDeviceId` 的记录仍沿用本页首段行为。
本机、脚本和已绑定任务沿用已有 Host 支持范围。

离线、撤权、资料被桌面占用或旧执行端由相应入口报告失败，保留计划里的位置。打开、发送与结果处理
沿用远程 Agent 的单次派发和回执语义，故障仅影响当前任务，不重建共用链路。官方与自建中继继续转发
原有加密载荷。

已生成的云端任务切换运行设置时，Host 先确认执行端 `caps.runtimeSelectionReceipt`。
已有句柄的 `requiresModelSwitchRebuild`／`setModel` 参数可携带 `remoteRuntimeAxes`（`effort`、
`fastMode`）。需要重建或冷启动时，同一组设置随现有 `open` 选项传递，`requireRuntimeSelection`
要求执行端按当前授权目录裁决。执行端完成设置后重读本机授权目录，确认来源和实际生效的
模型、推理强度及 Fast。模型必须是目录原始 ID 或所选接口明确声明的 wire ID。现有 `started`
和 `setModel` 的回执返回执行电脑、来源、选择的模型、实际模型与两项设置。Host 匹配本次选择后
提交有效配置，保留目录原始 ID。回执缺失或不一致时结束这条任务的未确认句柄，保留已保存配置，
不发送该回合、不自动重派、不重建共用连接。
旧执行端可继续按旧设置运行，用户发起的新切换会提示更新。协议沿用现有通道和错误回执，自建中转透明转发。

执行端在原生操作完成后才组装回执。Claude 使用当前 Query 对本次模型和档位请求的应用结果，旧 SDK
应用兼容档位时本次确认失败。Codex 冷启动读取本次 `thread/start` 或 `thread/resume` 的结果，热切换在
原线程的设置队列中提交整套配置并等候该线程的原生设置通知。原生 ACK、请求值和乐观缓存不足以确认。
Codex 的 Fast 及 Ultrafast 回执还要求实际模型在本机 app-server 所用的原生目录声明对应请求档位。
没有明确配置目录时，内置目录与可读的本机发现快照必须一致支持该档。此读取不刷新远程目录。
拒绝、结果缺失或实际配置不匹配沿用原有未确认处理。此处理只结束本任务的未确认句柄，原任务记录及
共用连接继续有效，当前正文保持未派发。
