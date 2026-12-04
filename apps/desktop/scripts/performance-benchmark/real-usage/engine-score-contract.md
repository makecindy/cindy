# 引擎旅程评分采集契约 v1

本契约冻结 `engine-score-measurements.mjs` 的测量边界；它不定义评分预算。实际分数由性能观测仓库的理想值曲线计算。离线测试值不作为 Cindy 性能结果。

| 指标 | 起点 → 终点 | 归属与适用条件 |
|---|---|---|
| `project.firstFeedback` | Renderer 调用真实发送 API 前 → 新回复正文首次在当前任务视口可见 | 同 Renderer 时钟；精确路由、新 `persistId`、实际正文；流回调、旧消息和时间戳文字不作可见反馈 |
| `project.hostOverhead` | 本回合 `turn.prepare` 本地阶段区间的并集 | 必须包含完整 `input_acceptance` 与引擎输入转换；重叠不重复相加；`vision_bridge` 可能包含外部成本，不纳入本地阶段 |
| `project.toolRoundTrip` | 完整原生工具请求到达 → 同 `callId` 的转换结果返回宿主 | 同进程、时钟、operation、内层 attempt；边界为 `native-tool-request-to-host-result`，不与 MCP RPC 或单纯执行耗时混用 |
| `concurrent.queueResidence` | Coordinator 实际 enqueue → 同输入实际 dequeue | 持续流期间向同一 owner 提交第二输入，必须确实 pending；按 owner + clientId 配对；独立 owner 并发和队列长度不能替代 |
| `concurrent.input` | 可信 `beforeinput` → 实际编辑器内容变化且可见 | 同 Renderer 时钟、实际流 owner、输入期间确有流事件；缺失输入端点不静默丢弃 |
| `concurrent.cancel` | Renderer 调用取消前 → 同原生轮次 terminal 回调 | 同时钟；只适用于被取消 owner，保留成功 control owner |
| `fault.stop` | 挂起故障的明确取消操作 → 同原生轮次 terminal 回调 | 仅 `fault-hang`；配置超时不替代用户停止耗时 |
| `fault.recover` | 实际解除受控故障并执行既有恢复操作 → 同 owner 输入投影明确 ready | `turnInProgress=false`（含 abort、interaction、steer 的生产 busy 并集）、pending=0、dispatch=null、无 recovery/error/credential wait/auto resume；必要时调用真实 clearError；恢复前已 ready 不记 0 |
| `fault.successRate` | 完整故障注入分母中，后续同 owner 成功恢复的比例 | 导出器跨 action 计算；覆盖 provider delay/429/disconnect/hang 和原生工具失败/超时；缺恢复不能从分母删除；完整验证任务耗时不作 `fault.recover` |

## Renderer 身份关联

原始 `sessionInstanceId`、`sessionTurnGeneration` 和 `turnAttemptToken` 继续由原有脱敏器移除。SDK 开启且存在明确本地原生 owner 时，Main 用既有 HMAC 工具生成包含 run、owner、实例、代次和 attempt 的 opaque token。

该 token 通过 WeakMap 与广播对象关联，只在 Desktop 本地 `webContents.send` 前复制为 `performanceOwner`。Device Link 和 Node Host 使用原始脱敏 payload；没有新增远端 wire 字段。SDK 关闭时不生成也不发送 token。真实 terminal 广播同时写 `turn.renderer-terminal`，导出器必须将其与当前 action 的 operation/attempt 及 Renderer terminal token 精确对齐。

Session 会在 listener 执行前注销 active owner。因此 core 将注销前的真实 owner 快照仅以 WeakMap 关联到该次脱敏 listener event；Desktop 使用这个快照，不从后来的当前轮次补身份。该快照不能序列化，也不保存到普通日志、模型输入或业务事件字段。

## 统计与验证

每个 action 保留实际样本，主值取样本中位数。输入、工具、宿主阶段的端点缺失、重复歧义、错 owner、跨时钟、时间倒退均保留为缺测，不填零。业务结果与预期不符、工程步骤证明失败或者原生 terminal 归属失败，正确性检查失败。最终旅程及总分仍受导出器的完整性、环境可比性与重复跑测门槛约束。

离线层包含纯提取负测、真实 Edge DOM 可见性测试、真实 Session.send 转换 SDK 测试、SDK off/隐私测试。最后必须用包含新采集点的 Cindy 安装包跑六旅程，确认原件、评分输出和清理结果；离线通过不等于包验收完成。
