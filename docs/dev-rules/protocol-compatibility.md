# 跨端协议兼容

> **读取时机**：修改 `packages/{device-link*,*-protocol}/**` 或跨端 wire payload / allowlist 之前
> **适用路径**：`packages/{device-link*,*-protocol}/**`、`apps/{desktop/src/main,mobile/src}/device-link/**`

- 客户端与服务端独立发布、不共享代码仓。新增字段必须 append-only 且带旧端降级；不兼容变更须声明升级窗口并同步两端校验器与 fixture。
- Ghost manifest（`packages/plugin-protocol/src/manifest.ts` 与 `apps/desktop/src/shared/ghost.ts`）必须保留未知扩展字段/能力动作不拒绝，仅校验已知结构与安全路径；客户端不含内置插件种子。
- **自建中转同步维护（硬性要求）**：任何影响 `packages/device-link-relay` 的改动须在同一次改动完成适配并运行 `pnpm --filter @cindy/device-link-relay run interop`。
- **任务重试进度**：`autoResumePending` 和 `autoResumeInfo` 可带 `recoveryAction`（`retry`、`retry-source`、`switch-source`）。旧控制端忽略该字段，新控制端在字段缺省或未知时沿用原提示。引擎继续用非终止 `maker:event` 错误的 `willRetry` 和可选的 `retryAttempt/maxRetries`。仅用于展示的 `retryProgressOnly` 不消耗渠道外层预算。自建中转经原通道透传。
