# Mobile 开发与冷更边界

> **读取时机**：开发/调试 `apps/mobile` 或修改原生配置/插件/模块之前
> **适用路径**：`apps/mobile/**`

- 鼓励为更好体验采用原生方案并正常触发冷更；纯 JS/UI 改动避免误碰 runtime fingerprint 输入（`app.json`/`app.config.js`/`eas.json`/`package.json`/`plugins/`/`modules/`）；有原生改动时对旧包做能力探测与平滑降级。
- 历史缓存持久层（`Paths.document/history-views-v1`，512 MiB LRU / 单条 8 MiB）依赖本地原生模块 `CindyHistoryStorage`（`apps/mobile/modules/cindy-history-storage/`）在运行时确认排除出 iOS iCloud / Android 备份后才启用；未含该模块的旧原生包仅收 JS 热更时自动留在 `Paths.cache/history-views-v1`。
