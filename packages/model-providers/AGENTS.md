# 模型目录入口

内置目录仅作客户端兜底，不替代 Cindy Server 发布目录；新增/修改模型先核对服务端发布目录与 revision。Pi 原生目录有独立来源。

## 模型识别

判断模型属于哪个厂商、哪个家族、是否同一个模型，一律用 `catalogModelIdentity()`（主进程，跟随下发目录）或 `@cindy/model-providers/model-identity`（界面与手机端，用随包规则）。不要在业务代码里手写厂商前缀或家族表，`pnpm check:engineering-guards` 会拦下。

- 识别引擎 `src/modelIdentity/` 是 Server `packages/model-identity` 的原样副本，只在 Server 改，改完用 `node scripts/sync-model-identity.mjs --source <Server 检出>` 同步；本地改动会被测试拦下。
- 厂商、家族与识别规则是 Server 目录数据，随目录的 `modelRegistry.modelIdentity` 下发；`catalog/model-identity.json` 与 `catalog/model-registry.json` 都由 `scripts/sync-registry.mjs` 写出，两者必须一致。
- 新模型认不出时补 Server 目录规则，不在客户端打补丁。
