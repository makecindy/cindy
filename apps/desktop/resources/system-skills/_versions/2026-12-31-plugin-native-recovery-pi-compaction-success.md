# 2026-12-31：plugin-event-subscriptions.md Pi 压缩事件补充 `success`

PR #29148（makecindy/cindy）在 Pi `compaction_end` 原生恢复事件上新增 `success` 元数据：`success: true` 仅在压缩未中止且返回了压缩结果时上报，`aborted: true` 继续区分中止与失败。配套修订本文档「原生恢复边界」Pi 行：`compaction_end` 带 `aborted` 与宿主附带的 `success`，并注明旧宿主缺少 `success` 时压缩成败未知；`auto_retry_end` 的 `success` 已有，未改动。

验证：`pnpm --filter @cindy/maker-core test -- src/agents/pi/__tests__/pi-native-auto-compact.test.ts`（含压缩事件 `success` 参数化断言）。
