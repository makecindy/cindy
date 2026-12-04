# 同账号远程任务观测关联

> 通用规则见[跨端协议兼容](../protocol-compatibility.md)。

Desktop 在既有同账号 Device Link 的 `link-accept.capabilities` 中追加
`task-trace-context-v1`。只用当前出站链路明确协商得到的能力；链路关闭或对端代次
切换会撤销旧能力。没有新通道、消息重试、授权变更或协议版本升级。

正在录制时，支持此能力的同账号对端可在既有 `maker:input:enqueue` /
`maker:input:steer` 的 options 中，或 `maker:remote-agent:v1` 的 `op: 'call'`、
`method: 'send' | 'steer'` 请求中收到可选 `taskTraceContext`。它只含
`{ version: 1, traceId, spanId }`，两个 ID 分别是 32、16 位小写十六进制非全零字符串。
不携带附加字段、时间戳或正文。控制端剥离本机调用方自带的诊断上下文，
只发送本机录制器生成的关联 ID。新控制端在真正派发前重新核对
链路能力与录制状态；撤销辅助字段后保留原业务参数的数量、未传参、显式
`undefined` 和选项值。旧控制端照常发送原格式。

执行端只在原有同账号授权通过后读取该字段。共享身份、非法或缺省字段继续执行
原业务，不建立关联。远程 Agent relay 路径也不采纳该上下文。关联依附于已接受的
输入或唯一调用，仅用于链接两端各自的录制，不用于授权、重放、排序、耗时相减
或判定任务完成。未录制的一端不建立跨度；Node Host 和 Mobile 继续使用原协议，
无需同时升级。失效范围仅为该次调用的诊断关联，其他任务与设备请求照常执行。

字段位于既有端到端 invoke payload，能力位位于已有可扩展字符串列表。自建中转
沿用通用透传，无需新增 relay 路由或检查业务字段。兼容回归入口包括共享客户端
`client.test.ts`、`remoteAgent.test.ts`，Desktop 的
`agentNetSessionLinks.test.ts`、`hostLifecycle.test.ts` 和 `taskChain.test.ts`。
真实自建中转联调使用 `pnpm --filter @cindy/device-link-relay run interop`。
