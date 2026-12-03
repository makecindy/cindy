# 对话组件按钮调用插件工具（2026-11-29）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

`cindy-ui` 的 `button` / `form` 新增可选属性 `call:{plugin,namespace?,tool,args}`，以及
`result`、`once`（写在按钮上或 `call` 里都认）。点击后查看端发
`maker:answer-plugin-call:v1(sessionId, {plugin, namespace?, tool, args})`，由运行任务的电脑执行，
回包 `{ok:true,result}` 或 `{ok:false,message}`。桌面本机走 preload `maker.answerPluginCall`，
桌面远控与手机走 device-link 通用 invoke；该 channel 已进 `packages/device-link/src/allowlist.ts`，
超时 5 分 30 秒（执行端在 5 分钟停止，留出等待用户确认的时间）。

执行端校验：会话属于当前账号且有效；SSH 远程工作区任务与共享任务旁观者拒绝；插件按任务工作
目录解析，只接受已批准实例里对模型可见的工具；每次点击走任务权限（计划模式拒绝、完全访问
放行、插件 `tools[].approval`、自动审批复核、否则确认卡片）；同一调用方最多 4 个并发；参数
JSON 不超过 64 KiB。结果只回到调用方，不写消息、不进模型上下文。

旧端降级：旧渲染器忽略 `call`，按钮按原本地按钮渲染、不会调用；新增的 `table`、`steps`、
`badge` 在旧端显示为未识别节点的可读回退。新手机连旧电脑时返回 `CHANNEL_NOT_ALLOWED`，手机按钮
下提示更新电脑上的 Cindy。旧手机连新电脑不受影响。服务端与 relay 不解析 payload，无需同步发布。

实现：`packages/maker-shared/src/richAnswer.ts`（协议与求值）、
`apps/desktop/src/main/mcp-apps/answerPluginCall.ts`（执行端）、
`apps/desktop/src/main/mcp-apps/ipc.ts`（注册）、两端 `RichAnswer.tsx`。回归见
`packages/maker-shared/src/__tests__/richAnswer.test.ts` 与 `answerPluginCall.test.ts`。
