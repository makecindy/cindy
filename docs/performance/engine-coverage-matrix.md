# Cindy 性能指标的适用范围与引擎覆盖要求

本页描述报告目录声明的适用范围和验收方法，不保存某一批次的实测结果。
是否已采到由该构建、场景、引擎、平台的运行账与原件决定；目录注册或共享适配代码不构成实采证明。
连续采集 SDK 的事件定义、producer 和 validation 入口见[维护规则](../dev-rules/performance-collection-sdk.md)。
旧报告指标与 collection-v1 事件是不同层次，不能把下列字段数当作 SDK 埋点数。

## 共同边界

- B3.awaitAcceptance 与 B3.queueResidence 分别表示接纳等待和排队子区间，不能直接相加。
- B3.terminal、B3.turnTerminal 与 B4.union 分别解释用户等待、任务根区间与阶段并集。
- D1.toolService 是服务端 received→sent；D1.rpc 是客户端边界。不同进程时钟不能直接相减。
- 共享 UI／存储代码可复用组件验证；不同引擎、传输、原生进程及实际用户入口仍需对应路径证据。
- 成功、失败、取消、未触发、不可用和缺失分别记账；一个引擎的通过不能替代另一个引擎。
- Windows、macOS、Linux、Mobile／SSH 分别标记适用性；SDK 定义的平台列表不是已验证平台列表。

## 报告目录声明

下表来自 [report-catalog.mjs](../../apps/desktop/scripts/performance-benchmark/report-catalog.mjs)。
详细起止、单位和生产位置见[采集位置索引](metric-instrumentation-index.md)。
声明有多个引擎不表示每个字段已具有相同精度的适配；逐字段核对索引和本次原件。

| 指标组 | 字段 | 目录适用引擎 | 要求 |
| --- | --- | --- | --- |
| A1 冷启动 | `A1.editable` | shared | 按所选场景验收 |
| A2 扩展加载 | `A2.ready`、`A2.scan` | shared、pi、codex、claude | 按所选场景验收 |
| A3 MCP初始化 | `A3.list`、`A3.listen`、`A3.initializeList` | shared、pi、codex、claude | 按所选场景验收 |
| A4 Provider连接 | `A4.catalog`、`A4.connect` | shared、pi、codex、claude | 按所选场景验收 |
| B1 首段可见 | `B1.firstDom` | shared、pi、codex、claude | 按所选场景验收 |
| B2 流式更新 | `B2.cadence` | shared、pi、codex、claude | 按所选场景验收 |
| B3 完整回复 | `B3.terminal`、`B3.turnTerminal`、`B3.layout`、`B3.awaitAcceptance`、`B3.queueResidence`、`B3.beforeEnqueue`、`B3.afterDequeue` | shared、pi、codex、claude | 按所选场景验收 |
| B4 宿主开销 | `B4.union` | shared、pi、codex、claude | 按所选场景验收 |
| C1 上下文组装 | `C1.restore`、`C1.projection` | shared、pi、codex、claude | 按所选场景验收 |
| C2 上下文长度曲线 | `C2.prepare` | shared、pi、codex、claude | 按所选场景验收 |
| C3 token计数 | `C3.estimate` | shared、pi、codex、claude | 按所选场景验收 |
| C4 每轮预处理 | `C4.payload` | shared、pi、codex、claude | 按所选场景验收 |
| D1 MCP工具往返 | `D1.rpc`、`D1.toolService` | shared、pi、codex、claude | 按所选场景验收 |
| D2 工具冷启 | `D2.coldCall` | shared、pi、codex、claude | 按所选场景验收 |
| D3 工具结果序列化 | `D3.encode` | shared、pi、codex、claude | 按所选场景验收 |
| D4 工具并发 | `D4.wall` | shared、pi、codex、claude | 按所选场景验收 |
| D5 大结果持久化 | `D5.resume`、`D5.restore` | shared、pi、codex、claude | 按所选场景验收 |
| E1 压缩耗时 | `E1.compact` | shared、pi、codex、claude | 按所选场景验收 |
| E2 摘要请求 | `E2.response`、`E2.server` | shared、pi、codex、claude | 按所选场景验收 |
| E3 压缩后重建 | `E3.reconstruct` | shared、pi、codex、claude | 显式选择后验收 |
| E4 多轮压缩 | `E4.cycle` | shared、pi、codex、claude | 按所选场景验收 |
| F1 消息写入 | `F1.append`、`F1.encode` | shared、pi、codex、claude | 按所选场景验收 |
| F2 长历史 | `F2.routeToFirstDomMs`、`F2.responseToFirstDomMs`、`F2.rendererInvokeMs`、`F2.mainIpcMs`、`F2.readerMs`、`F2.queryMs`、`F2.decodeMs`、`F2.resultSerializeMs`、`F2.pageMs`、`F2.readWait`、`F2.projection`、`F2.hydration`、`F2.validation` | shared、pi、codex、claude | 按所选场景验收 |
| F3 Fork与clone | `F3.readable`、`F3.call`、`F3.firstRead` | shared、pi、codex、claude | 按所选场景验收 |
| F4 文件增长 | `F4.nativeBytes`、`F4.deltaBytes`、`F4.databaseBytes`、`F4.walBytes`、`F4.shmBytes` | shared、pi、codex、claude | 按所选场景验收 |
| G1 历史滚动 | `G1.operation`、`G1.frame` | shared | 按所选场景验收 |
| G2 增量呈现 | `G2.oldestAge`、`G2.latestAge` | shared、pi、codex、claude | 按所选场景验收 |
| G3 Markdown渲染 | `G3.ready` | shared | 按所选场景验收 |
| G4 输入响应 | `G4.input` | shared | 按所选场景验收 |
| H1 空闲CPU | `H1.cpu`、`H1.main`、`H1.renderer`、`H1.gpu`、`H1.utility`、`H1.other` | shared、pi、codex、claude | 按所选场景验收 |
| H2 活跃CPU | `H2.cpu`、`H2.driverCpu`、`H2.probeCpu`、`H2.main`、`H2.renderer`、`H2.gpu`、`H2.utility`、`H2.other` | shared、pi、codex、claude | 按所选场景验收 |
| H3 进程内存 | `H3.heap`、`H3.main`、`H3.renderer`、`H3.gpu`、`H3.utility`、`H3.other` | shared、pi、codex、claude | 按所选场景验收 |
| H4 内存增长 | `H4.heapGrowth`、`H4.main`、`H4.renderer`、`H4.gpu`、`H4.utility`、`H4.other` | shared、pi、codex、claude | 按所选场景验收 |
| H5 大输出内存 | `H5.peak`、`H5.recovery` | shared、pi、codex、claude | 按所选场景验收 |
| H6 磁盘IO | `H6.physical`、`H6.logical` | shared、pi、codex、claude | 按所选场景验收 |
| H7 网络 | `H7.firstByte`、`H7.body`、`H7.request` | shared、pi、codex、claude | 按所选场景验收 |
| I1 长期退化 | `I1.cycle` | shared、pi、codex、claude | 按所选场景验收 |
| I2 稳定性 | `I2.failed`、`I2.timeout` | shared、pi、codex、claude | 按所选场景验收 |
| I3 断线恢复 | `I3.recover` | shared、pi、codex、claude | 显式选择后验收 |
| I4 并发争抢 | `I4.wall`、`I4.session` | shared、pi、codex、claude | 按所选场景验收 |

## 每次验收单独生成覆盖账

覆盖账保存在仓库外，记录计划场景、实际构建、引擎／平台、独立尝试、字段资格、缺失原因和原件定位。
分别统计计划覆盖、已执行覆盖与实际字段覆盖；缺测不能填零，源数据不足不能称为通过。
同条件双版本比较先核验定义版本和采集设置，SDK 升级带来的变化单列。
执行入口见[统一跑测](unified-performance-suite.md)，解释规则见[统一报告](unified-performance-report.md)。
