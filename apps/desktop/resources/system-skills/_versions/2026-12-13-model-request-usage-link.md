模型请求与用量分段的可选关联字段

- 在 `will-model-request` 的 payload 阶段提供宿主生成的请求 ID 和请求开始时间。本机 Pi 主请求的用量分段可带相同字段。
- 在 `did-turn-end` 提供回合开始时间。宿主发现用量分段缺失时标记 `segmentsComplete: false`。
- 沿用现有订阅权限。没有可核实的关联时省略请求标识。
