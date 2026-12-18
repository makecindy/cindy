模型请求实测序列化字节数

- 在 `will-model-request` 的 payload 阶段提供可选字段 `requestBytes`，记录外置压缩前实际待序列化 JSON 请求体的 UTF-8 字节数（含内联图片 base64 与多字节文本）。
- 链上前序插件返回 `transform` 修改请求体后，宿主按新正文重算 `requestBytes`；若当前进程无法还原外置占位符则省略，避免下发过期值。
- 沿用既有选择与授权边界，旧宿主缺省。
