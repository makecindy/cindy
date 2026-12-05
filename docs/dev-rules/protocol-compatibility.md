# 跨端协议兼容

> **读取时机**：修改 `packages/{device-link*,*-protocol}/**` 或跨端 wire payload / allowlist 之前
> **适用路径**：`packages/{device-link*,*-protocol}/**`、`apps/{desktop/src/main,mobile/src}/device-link/**`

- 客户端与服务端独立发布、不共享代码仓。新增字段必须 append-only 且带旧端降级；不兼容变更须声明升级窗口并同步两端校验器与 fixture。
- Ghost manifest（`packages/plugin-protocol/src/manifest.ts` 与 `apps/desktop/src/shared/ghost.ts`）必须保留未知扩展字段/能力动作不拒绝，仅校验已知结构与安全路径；客户端不含内置插件种子。
- **自建中转同步维护（硬性要求）**：任何影响 `packages/device-link-relay` 的改动须在同一次改动完成适配并运行 `pnpm --filter @cindy/device-link-relay run interop`。
