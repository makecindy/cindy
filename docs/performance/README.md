# Cindy 性能观测开发入口

接手 SDK 先读[维护规则](../dev-rules/performance-collection-sdk.md)，了解字段定义、配置开关、
生成索引、兼容与测试。权威定义和生成物均随代码交付；不要手改 generated。

- [采集位置索引](metric-instrumentation-index.md)：旧报告层的 40 个指标组、103 个子指标及代码位置。
- [引擎覆盖要求](engine-coverage-matrix.md)：适用范围与验收边界，不是已实采清单。
- [指标维护计划](performance-metric-roadmap.md)：缺口与变更的处理方式。
- [连续采集说明](../../apps/desktop/scripts/performance-benchmark/collection-readme.md)：采集格式及原件回读。
- [统一跑测](unified-performance-suite.md)、[报告工具](unified-performance-report.md)：执行与解释入口。

运行结果、历史调查、原始数据、账号配置和日志保存在仓库外；此目录只保存维护说明和必要的合成样例。
生成的 SDK `performance/generated/report.json` 是定义索引，不是实测报告，须随 SDK 交付。

维护时先运行 `pnpm check:performance-catalog` 与 `pnpm check:performance-catalog:drill`，
再按受影响生产入口执行行为回归。检查通过不能替代真实平台包的采集验收。
