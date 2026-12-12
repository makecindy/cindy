## 4.6.5 用 Forge 预演事件与控制节点

让 Agent 在当前账号拥有的本机任务中调用 `ghost_forge_install` 安装自测插件。可以从
[示例清单](https://github.com/makecindy/cindy/tree/main/apps/desktop/resources/system-skills/cindy-plugin-creator/references/examples/forge-simulation)
取 `ghost.json` 和 `main.js`，放入自己的插件源码目录。安装完成后，将回执中的 `instanceId`
原样传给 `ghost_forge_simulate` 的 `instance_id`。工具校验当前实例的安装来源与批准状态。

### 订阅事件

将示例的 `event.json` 用作 `scenario`。以下调用在示例插件订阅了 `turn` 且启用时，
返回 `wouldDeliver: true` 和 `resultType: "none"`。

```json
{
  "instance_id": "<安装回执的 instanceId>",
  "scenario": {
    "kind": "event",
    "name": "did-turn-end",
    "data": { "agent": "codex", "durationMs": 450, "endReason": "completed" }
  }
}
```

如需测试插件尚未运行时的投递，在场景中传 `"runtime": "asleep"`。缺省模拟已运行。
场景名称和字段沿用[事件订阅](plugin-event-subscriptions.md)与[工具执行旁听](plugin-tool-observation.md)。
由模拟工具生成 `sessionId`、消息和活动 ID 以及时间。会话和活动边界传 `"data": {}`。
- `"name": "did-message-created"` 搭配 `"data": { "role": "user", "content": "示例正文" }`。
- `"name": "did-task-state-changed"` 搭配 `"data": { "state": { "status": "active" } }`。

### 控制节点

将示例的 `control-point.json` 用作 `scenario`。已批准的 `will-schedule-run` 会返回
`wouldDeliver: true`、`resultType: "skip"` 和 `failure: false`。

```json
{
  "instance_id": "<安装回执的 instanceId>",
  "scenario": {
    "kind": "control-point",
    "name": "will-schedule-run",
    "data": { "prompt": "Check the example inventory." },
    "reply": { "action": "skip", "reason": "The example inventory is current." }
  }
}
```

- `reply` 用[控制节点](plugin-control-points.md)中的裁决字段。模拟工具补齐管子回包的
  `type` 与 `hookId`。用 `"reply": "timeout"` 预演超时，用 `onFailure` 指定该节点公开的失败处理。
- 缺省模拟任务显式选择该插件。`"selection": "none"` 预演未选择。
  `"selection": "default"` 只按已批准的默认生效声明和宿主的默认失败处理计算。
- 定时任务 ID、运行 ID、任务 ID、工具调用 ID、工具调用阶段由模拟工具生成。
  模型调用样例须指定 `phase` 和 `route`，`phase: "payload"` 还需传合成的 `request`。
  请在示例 JSON 中填写虚构的模型名称与提供方 ID。

结果来自真实派发和裁决代码配合内存传输，取决于声明、当前批准状态和输入场景。插件代码与真实任务、
自动化、网络、模型及工具在模拟中均不会启动；请用 `reply` 测试宿主如何处理你预期的裁决。
看到 `requiresHostValidation: true` 表示真实执行仍需通过模型路由检查。空投递只表示当前场景下不会收到事件，
例如没有声明对应主题、控制节点未经批准，或模拟任务没有选择该插件。
