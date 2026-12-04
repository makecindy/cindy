# 103 个性能子指标采集位置索引

按报告字段 ID 查找采集位置。目录来自 [report-catalog.mjs](../../apps/desktop/scripts/performance-benchmark/report-catalog.mjs)，共 40 个大项、103 个子指标。报告适配器的 [adapt 函数](../../apps/desktop/scripts/performance-benchmark/report-adapters.mjs) 将原件字段投影到这些 ID；同一份证据可以支撑多个指标。

**怎样读表**　“起点”和“终点”是计时事件，或计数、差值和分布的采样边界。CPU、内存、字节和比例按行内口径读取。源码列指向产品回调、驱动计时函数或计算函数；标为预检的入口只检查可观测性。产品内 OTel span 见[任务链规则](../dev-rules/performance-tracing.md#本机任务执行链)。SDK 夹具和系统计数器也可以直接产出原件。

**引擎与版本**　“共用”表示 Cindy、浏览器或系统侧的测点；具名引擎标记本索引所描述的适配路径，不保证任意版本已经实采。不同场景、引擎和构建的读数分别解释。适用范围见[引擎覆盖要求](engine-coverage-matrix.md)，连续采集 SDK 点的当前位置和测试入口以[维护规则](../dev-rules/performance-collection-sdk.md)所列 catalog 为准。运行结果、历史样本与版本比较报告保存在仓库外；本页保留字段口径和代码导航，不充当实测覆盖证明。

## A 启动

| 报告字段（单位） | 起点 | 终点 | 适用引擎／已核路径 | 源码文件／函数 | 采集口径 |
|---|---|---|---|---|---|
| `A1.editable`（ms） | 进程启动 | 可编辑DOM | 共用 | [full-desktop-startup-metrics.mjs](../../apps/desktop/scripts/performance-benchmark/full-desktop-startup-metrics.mjs#L50) · `parseFullDesktopStartupLog` | 开发版记录可编辑 DOM；附着后首次发现只给上界 |
| `A2.ready`（ms） | 开始发现 | 扩展入口可用 | 共用 | [plugin-load.ts](../../apps/desktop/scripts/performance-benchmark/plugin-load.ts#L30) · `sample` | 隔离插件真实调用成功；候选 capture-a2.mjs 单独记录 discoveryToCallableMs |
| `A2.scan`（ms） | 异步插件扫描开始 | 扫描结束 | 共用 | [GhostManager.ts](../../apps/desktop/src/main/cindy-brain/GhostManager.ts#L2824) · `GhostManager.listAsync` | 首次异步扫描阶段 |
| `A3.list`（ms） | 启动传输 | tools/list返回 | 共用 | [cde-stdio.mjs](../../packages/maker-core/scripts/performance/cde-stdio.mjs#L80) · `run` | stdio 子进程创建至匹配目录响应 |
| `A3.listen`（ms） | 惰性HTTP桥开始监听 | 监听完成 | 共用 | [codexHttpBridge.ts](../../apps/desktop/src/main/mcp-integrations/codexHttpBridge.ts#L499) · `startCodexHttpBridge` | 本地 HTTP 桥惰性监听 |
| `A3.initializeList`（ms） | 开始连接本地 MCP 服务 | 初始化并取得工具列表 | Pi | [mcp-cold-parallel.ts](../../packages/maker-core/scripts/performance/mcp-cold-parallel.ts#L141) · `measure` | 本地 MCP 固定工具；冷调用、热调用、串行与并行分别取样 |
| `A4.catalog`（ms） | 请求模型目录 | 收到有效目录 | Pi、Codex、Claude Code | [a4ProviderReadiness.test.ts](../../apps/desktop/src/main/maker-host/__tests__/a4ProviderReadiness.test.ts#L107) · `fetchProviderModels 调用点` | 隔离 Settings 请求；目录用端到端请求时间，冷连接取 Undici 事件 |
| `A4.connect`（ms） | Undici 发出建立冷连接事件 | 同一测试连接发出 connected 事件 | 共用 | [a4ProviderReadiness.test.ts](../../apps/desktop/src/main/maker-host/__tests__/a4ProviderReadiness.test.ts#L65) · `onStart / onConnected` | 隔离 Settings 请求；目录用端到端请求时间，冷连接取 Undici 事件 |

2026-11-25 增加 3 个字段，保留既有 98 个字段及其定义。B3 的上下界和控制归属作为报告解释数据。D1.rpc、D2.coldCall 的 Pi 报告入口、传输和 SDK 两种边界由 [cde-client-clock.mjs](../../packages/maker-core/scripts/performance/cde-client-clock.mjs) 的 `withClientClock` 及 [report-pi-client.mjs](../../apps/desktop/scripts/performance-benchmark/report-pi-client.mjs) 的 `projectPiClient` 核对。传输从 tools/call 发出到同 ID result，SDK 从 callTool 入口到返回，冷启动从已绑定子进程创建通知到首个 SDK 返回。两项原生 stdio 客户端边界仍缺。以上本轮入口已进入核心仓库，下方候选说明保留历史版本背景。

## B 对话与回复

| 报告字段（单位） | 起点 | 终点 | 适用引擎／已核路径 | 源码文件／函数 | 采集口径 |
|---|---|---|---|---|---|
| `B1.firstDom`（ms） | 提交 | 首段视口DOM | Pi、Codex、Claude Code | [foreground-turn-reply.mjs](../../apps/desktop/scripts/performance-benchmark/foreground-turn-reply.mjs#L3) · `installForegroundTurnReply` | 匹配同轮目标消息与视口；物理呈现另取 Chromium 收据 |
| `B2.cadence`（Hz） | 首次DOM提交 | 最后DOM提交 | Codex | [replyReceiptProbe.ts](../../apps/desktop/src/renderer/lib/replyReceiptProbe.ts#L77) · `noteReplyStreamDomCommitted` | 同一消息的批次；频率为 (提交数−1)/秒，年龄按批次记录 |
| `B3.awaitAcceptance`（ms） | 本地输入按 sessionId/clientId 登记等待 | 同输入绑定接纳成功 | 共用 Main | [task-chain.ts](../../apps/desktop/src/main/performance-trace/task-chain.ts#L396) · `queueTaskTraceInput / bindTaskTraceInput` | 完整录制中成功的 await_acceptance，有同 trace 的直接子 task.turn；可能包含前轮和存储等待 |
| `B3.queueResidence`（ms） | 同输入实际进入队列 | 从队列移除、开始派发 | 共用 Main | [task-chain.ts](../../apps/desktop/src/main/performance-trace/task-chain.ts#L421) · `observeTaskInputQueue` | 只取上述接纳跨度内同父的唯一成功 queue_residence；恢复或旧录制缺起点时留空 |
| `B3.beforeEnqueue`（ms） | 输入登记 | 同输入入队 | 共用 Main | `queueTaskTraceInput / observeTaskInputQueue / queueStages` | 唯一同父队列跨度、同一录制时钟 |
| `B3.afterDequeue`（ms） | 同输入出队 | 输入接纳绑定 | 共用 Main | `observeTaskInputQueue / queueStages` | 阶段内部归属混合 |
| `B3.terminal`（ms） | 提交 | 产品终态 | Pi、Codex、Claude Code | [task-chain.ts](../../apps/desktop/src/main/performance-trace/task-chain.ts#L635) · `captureProductTerminal 调用点` | 同窗同代 Main 回执、同一输入与直接子 task.turn；按产品终态记上下界，精确提交点留空 |
| `B3.turnTerminal`（ms） | task.turn开始 | 产品终态 | Pi、Codex、Claude Code | [task-chain.ts](../../apps/desktop/src/main/performance-trace/task-chain.ts#L668) · `turn.root.end` | 同一 task.turn 的唯一 SDK 子跨度识别引擎，接纳前等待单列 |
| `B3.layout`（ms） | 最终快照进入 Renderer | 该消息行提交 layout effect | 共用 | [replyReceiptProbe.ts](../../apps/desktop/src/renderer/lib/replyReceiptProbe.ts#L145) · `noteFinalReplyLayout` | 最终快照到达 Renderer 后，按同一行的 layout effect 取值；组件样本 |
| `B4.union`（ms） | 各已观察宿主阶段开始 | 各阶段结束，求区间并集 | Codex | [report-adapters.mjs](../../apps/desktop/scripts/performance-benchmark/report-adapters.mjs#L890) · `adapt` | 报告计算已观测宿主区间并集，重叠只算一次；单位 ms |

## C 上下文准备

| 报告字段（单位） | 起点 | 终点 | 适用引擎／已核路径 | 源码文件／函数 | 采集口径 |
|---|---|---|---|---|---|
| `C1.restore`（ms） | 开始恢复 | 历史恢复完成 | Pi | [cde-c4.mjs](../../packages/maker-core/scripts/performance/cde-c4.mjs#L121) · `sample / buildSessionContext` | 重建历史消息，取同步调用区间 |
| `C1.projection`（ms） | 投影调用 | 投影返回 | Pi | [cde-c4.mjs](../../packages/maker-core/scripts/performance/cde-c4.mjs#L138) · `sample / convertToLlm` | 会话消息转换为模型输入 |
| `C2.prepare`（ms） | 固定字节档开始重建历史 | 同请求 onPayload 回调 | Pi | [cde-c4.mjs](../../packages/maker-core/scripts/performance/cde-c4.mjs#L28) · `sample` | 固定输入；onPayload 在 fetch 之前，token 数为本地估算 |
| `C3.estimate`（ms） | 计数函数进入 | 计数函数返回 | Pi | [cde-c4.mjs](../../packages/maker-core/scripts/performance/cde-c4.mjs#L162) · `sample / estimateContextTokens、estimatePiContext` | 分别计时并标识估算器；输入是否包含系统消息随估算器记录 |
| `C4.payload`（ms） | 本轮恢复开始 | payload就绪 | Pi | [cde-c4.mjs](../../packages/maker-core/scripts/performance/cde-c4.mjs#L28) · `sample` | 固定输入；onPayload 在 fetch 之前，token 数为本地估算 |

## D 工具调用

| 报告字段（单位） | 起点 | 终点 | 适用引擎／已核路径 | 源码文件／函数 | 采集口径 |
|---|---|---|---|---|---|
| `D1.rpc`（ms） | 发出工具请求 | 同ID结果 | 共用 Desktop 客户端、Pi；Codex、Claude Code 原生客户端缺收据 | [mcp-cold-parallel.ts](../../packages/maker-core/scripts/performance/mcp-cold-parallel.ts#L172) · `measure / call` | 热调用发出到工具响应通过检查  host-stdio 以固定批次同 ID 回执投影；Pi 另用 withClientClock / projectPiClient。|
| `D1.toolService`（ms） | stdio 工具记录 received | 同 PID、同 RPC、同业务调用记录 sent，准备写回 | Pi、Codex、Claude Code 的固定工具 | [cde-full-stdio.mjs](../../packages/maker-core/scripts/performance/cde-full-stdio.mjs#L45) · readline 的 tools/call 回调 | 子进程自己的单调时钟；Codex、Claude 的 cde-native-stdio 复用同一工具，仅证明工具端 |
| `D2.coldCall`（ms） | 启动工具进程 | 首次调用返回 | 共用 Desktop 客户端、Pi；Codex、Claude Code 原生客户端缺收据 | [mcp-cold-parallel.ts](../../packages/maker-core/scripts/performance/mcp-cold-parallel.ts#L181) · `measure` | 从创建进程前到首调返回，包含握手与列目录  host-stdio 以固定批次同 ID 回执投影；Pi 另用 withClientClock / projectPiClient。|
| `D3.encode`（ms） | 编码调用 | 编码返回 | Pi | [cde-d3.mjs](../../packages/maker-core/scripts/performance/cde-d3.mjs#L75) · `observedStringify` | 仅匹配追加目标 entry 的 JSON.stringify |
| `D4.wall`（ms） | 首项派发 | 末项完成 | Pi | [mcp-cold-parallel.ts](../../packages/maker-core/scripts/performance/mcp-cold-parallel.ts#L184) · `measure` | 分别计量串行和并行整组墙钟时长 |
| `D5.resume`（ms） | 开始追加目标工具结果 | 下一轮上下文恢复完成 | Pi | [cde-d5.mjs](../../packages/maker-core/scripts/performance/cde-d5.mjs#L20) · `sample` | Pi SDK 重开 JSONL；跨追加的计时由候选 appendToNextContext 收据补全 |
| `D5.restore`（ms） | 下轮历史恢复开始 | 恢复返回 | Pi | [cde-d5.mjs](../../packages/maker-core/scripts/performance/cde-d5.mjs#L20) · `sample` | Pi SDK 重开 JSONL；跨追加的计时由候选 appendToNextContext 收据补全 |

## E 上下文压缩

| 报告字段（单位） | 起点 | 终点 | 适用引擎／已核路径 | 源码文件／函数 | 采集口径 |
|---|---|---|---|---|---|
| `E1.compact`（ms） | compaction_start | compaction_end | Pi | [cde-native-pi.mjs](../../packages/maker-core/scripts/performance/cde-native-pi.mjs#L318) · `run` | 同次 start/end 收据的时差，含摘要生成 |
| `E2.response`（ms） | 摘要请求派发 | 对应响应结束 | Pi | [cde-native-pi.mjs](../../packages/maker-core/scripts/performance/cde-native-pi.mjs#L105) · `run（摘要路径）` | 候选 summary-http-cycle.mjs 单独取客户端派发与结束，不含真实模型内部计时 |
| `E2.server`（ms） | 摘要请求服务端收到 | 响应写完 | Pi | [cde-native-pi.mjs](../../packages/maker-core/scripts/performance/cde-native-pi.mjs#L19) · `gateway 的请求与 finish 回调` | 服务端读完摘要请求正文 → 写响应触发 finish；固定本地服务 |
| `E3.reconstruct`（ms） | 原生内部重建开始 | 原生内部重建结束 | Pi、Codex、Claude Code（接口受限） | [cde-e3-interface-audit.mjs](../../packages/maker-core/scripts/performance/cde-e3-interface-audit.mjs#L33) · `fingerprints（接口审计）` | 暂缓；原生引擎缺内部重建成对事件，无计时函数 |
| `E4.cycle`（ms） | 同profile第N次压缩开始 | 同次压缩结束 | Pi | [cde-native-pi.mjs](../../packages/maker-core/scripts/performance/cde-native-pi.mjs#L105) · `run` | 固定本地摘要服务；E4 候选按同一 profile 成功压缩序列取点 |

## F 会话存储与历史

| 报告字段（单位） | 起点 | 终点 | 适用引擎／已核路径 | 源码文件／函数 | 采集口径 |
|---|---|---|---|---|---|
| `F1.append`（ms） | 开始追加 | 逻辑提交确认 | 共用 | [storage-write.ts](../../apps/desktop/scripts/performance-benchmark/storage-write.ts#L108) · `measureRun / append` | 单条 SQLite 自动提交返回；不含编码或 fsync 保证 |
| `F1.encode`（ms） | 消息编码开始 | 消息编码返回 | 共用 | [storage-write.ts](../../apps/desktop/scripts/performance-benchmark/storage-write.ts#L102) · `measureRun / append` | 消息体 JSON.stringify 的同步耗时 |
| `F2.routeToFirstDomMs`（ms） | 打开目标历史路由 | 匹配消息行首次挂载 DOM | 共用 | [desktop-history-viewport.mjs](../../apps/desktop/scripts/performance-benchmark/desktop-history-viewport.mjs#L87) · `arm / analyze` | 路由、Renderer 调用和匹配行 DOM 在同次打开中关联；DOM 挂载与可见分记 |
| `F2.responseToFirstDomMs`（ms） | Renderer 页读取返回 | 匹配消息行首次挂载 DOM | 共用 | [desktop-history-viewport.mjs](../../apps/desktop/scripts/performance-benchmark/desktop-history-viewport.mjs#L87) · `arm / analyze` | 路由、Renderer 调用和匹配行 DOM 在同次打开中关联；DOM 挂载与可见分记 |
| `F2.rendererInvokeMs`（ms） | Renderer调用 | Renderer返回 | 共用 | [desktop-history-viewport.mjs](../../apps/desktop/scripts/performance-benchmark/desktop-history-viewport.mjs#L87) · `arm / analyze` | 路由、Renderer 调用和匹配行 DOM 在同次打开中关联；DOM 挂载与可见分记 |
| `F2.mainIpcMs`（ms） | Main进入IPC | Main返回IPC | 共用 | [messages.ts](../../apps/desktop/src/main/localDb/ipc/messages.ts#L473) · `ipcMain.handle('local-db:messages:view')` | Main 处理页读取 IPC 的区间 |
| `F2.readerMs`（ms） | 页Reader进入 | 页Reader返回 | 共用 | [historyViewReader.ts](../../apps/desktop/src/main/localDb/ipc/historyViewReader.ts#L141) · `createHistoryViewReader` | 页级 db.history.page；子阶段按页内实际执行累计 |
| `F2.queryMs`（ms） | SQL准备 | SQL读取结束 | 共用 | [storage-history.ts](../../apps/desktop/scripts/performance-benchmark/storage-history.ts#L103) · `measureStorageHistory` | 隔离 SQLite 读页；同页多次 SQL/解码分别累计 |
| `F2.decodeMs`（ms） | 解码开始 | 行映射结束 | 共用 | [storage-history.ts](../../apps/desktop/scripts/performance-benchmark/storage-history.ts#L103) · `measureStorageHistory` | 隔离 SQLite 读页；同页多次 SQL/解码分别累计 |
| `F2.resultSerializeMs`（ms） | 页结果编码开始 | 页结果编码结束 | 共用 | [storage-history.ts](../../apps/desktop/scripts/performance-benchmark/storage-history.ts#L103) · `measureStorageHistory` | 隔离 SQLite 读页；同页多次 SQL/解码分别累计 |
| `F2.pageMs`（ms） | SQLite页调用开始 | 页调用返回 | 共用 | [storage-history.ts](../../apps/desktop/scripts/performance-benchmark/storage-history.ts#L103) · `measureStorageHistory` | 隔离 SQLite 读页；同页多次 SQL/解码分别累计 |
| `F2.readWait`（ms） | Reader请求数据 | 返回数据 | 共用 | [historyViewReader.ts](../../apps/desktop/src/main/localDb/ipc/historyViewReader.ts#L217) · `createHistoryViewReader` | 页内等待读取累计 |
| `F2.projection`（ms） | 页投影开始 | 投影结束 | 共用 | [historyViewReader.ts](../../apps/desktop/src/main/localDb/ipc/historyViewReader.ts#L194) · `createHistoryViewReader` | 页内投影累计 |
| `F2.hydration`（ms） | 补全开始 | 补全结束 | 共用 | [historyViewReader.ts](../../apps/desktop/src/main/localDb/ipc/historyViewReader.ts#L258) · `createHistoryViewReader` | 页内补全累计 |
| `F2.validation`（ms） | 校验开始 | 校验结束 | 共用 | [historyViewReader.ts](../../apps/desktop/src/main/localDb/ipc/historyViewReader.ts#L318) · `createHistoryViewReader` | 页内校验累计 |
| `F3.readable`（ms） | 发起分叉 | 子历史可读 | Pi、Codex、Claude Code | [fork-clone-codex.mjs](../../packages/maker-core/scripts/performance/fork-clone-codex.mjs#L39) · `sample（Codex 路径）` | 各引擎独立复跑；子文件首读不等于逻辑历史完全重建 |
| `F3.call`（ms） | 分叉调用 | 分叉返回 | Pi、Codex | [fork-clone-codex.mjs](../../packages/maker-core/scripts/performance/fork-clone-codex.mjs#L39) · `sample（Codex 路径）` | 各引擎独立复跑；子文件首读不等于逻辑历史完全重建 |
| `F3.firstRead`（ms） | 返回后首次读子文件开始 | 读取返回 | Pi、Codex | [fork-clone-codex.mjs](../../packages/maker-core/scripts/performance/fork-clone-codex.mjs#L39) · `sample（Codex 路径）` | 各引擎独立复跑；子文件首读不等于逻辑历史完全重建 |
| `F4.nativeBytes`（字节） | 会话文件创建 | 第N轮写后文件总长度 | Pi、Codex、Claude Code | [native-session-growth.mjs](../../packages/maker-core/scripts/performance/native-session-growth.mjs#L49) · `bytesAt` | 每轮同会话文件长度及相邻差；Pi 另走 pi-session-growth.mjs |
| `F4.deltaBytes`（字节） | 本轮写前 | 本轮写后 | Pi、Codex、Claude Code | [native-session-growth.mjs](../../packages/maker-core/scripts/performance/native-session-growth.mjs#L49) · `bytesAt` | 每轮同会话文件长度及相邻差；Pi 另走 pi-session-growth.mjs |
| `F4.databaseBytes`（字节） | 写入开始 | 第N条提交 | 共用 | [storage-write.ts](../../apps/desktop/scripts/performance-benchmark/storage-write.ts#L83) · `measureRun` | SQLite WAL/NORMAL；文件长度按提交笔数读取，逻辑提交不保证 fsync |
| `F4.walBytes`（字节） | 写入开始 | 第N条提交 | 共用 | [storage-write.ts](../../apps/desktop/scripts/performance-benchmark/storage-write.ts#L83) · `measureRun` | SQLite WAL/NORMAL；文件长度按提交笔数读取，逻辑提交不保证 fsync |
| `F4.shmBytes`（字节） | 写入开始 | 第N条提交 | 共用 | [storage-write.ts](../../apps/desktop/scripts/performance-benchmark/storage-write.ts#L83) · `measureRun` | SQLite WAL/NORMAL；文件长度按提交笔数读取，逻辑提交不保证 fsync |

## G 渲染与输入

| 报告字段（单位） | 起点 | 终点 | 适用引擎／已核路径 | 源码文件／函数 | 采集口径 |
|---|---|---|---|---|---|
| `G1.operation`（ms） | 滚动开始 | 滚动操作结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L127) · `summarizeHeadlessReport` | 读取 headless 浏览器原始操作、rAF 或 heap 样本 |
| `G1.frame`（ms） | 前一rAF | 本次rAF | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L127) · `summarizeHeadlessReport` | 读取 headless 浏览器原始操作、rAF 或 heap 样本 |
| `G2.oldestAge`（ms） | 最早增量入站 | 该批DOM提交 | Codex | [replyReceiptProbe.ts](../../apps/desktop/src/renderer/lib/replyReceiptProbe.ts#L77) · `noteReplyStreamDomCommitted` | 同一消息的批次；频率为 (提交数−1)/秒，年龄按批次记录 |
| `G2.latestAge`（ms） | 最新增量入站 | 该批DOM提交 | Codex | [replyReceiptProbe.ts](../../apps/desktop/src/renderer/lib/replyReceiptProbe.ts#L77) · `noteReplyStreamDomCommitted` | 同一消息的批次；频率为 (提交数−1)/秒，年龄按批次记录 |
| `G3.ready`（ms） | 渲染开始 | DOM就绪 | 共用 | [run-markdown.mjs](../../apps/desktop/scripts/performance-benchmark/run-markdown.mjs#L60) · `measure` | 固定 Markdown 负载，取 DOM 就绪 |
| `G4.input`（ms） | 输入事件 | 编辑器DOM | 共用 | [run-composer-input.mjs](../../apps/desktop/scripts/performance-benchmark/run-composer-input.mjs#L46) · `measureKeyboard` | 受信键盘事件到编辑器 DOM mutation |

## H 资源与网络

| 报告字段（单位） | 起点 | 终点 | 适用引擎／已核路径 | 源码文件／函数 | 采集口径 |
|---|---|---|---|---|---|
| `H1.cpu`（%） | 空闲采样窗口开始 | 窗口结束 | 共用 | [capture.ts](../../apps/desktop/src/main/performance-trace/capture.ts#L212) · `beginNativeTrace` | 按测试窗口汇总有身份的进程 CPU；候选 report-missing-resource.mjs 校验范围 |
| `H1.main`（%） | 进程类型采样窗口开始 | 窗口结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H1.renderer`（%） | 进程类型采样窗口开始 | 窗口结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H1.gpu`（%） | 进程类型采样窗口开始 | 窗口结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H1.utility`（%） | 进程类型采样窗口开始 | 窗口结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H1.other`（%） | 进程类型采样窗口开始 | 窗口结束 | 共用（进程未出现） | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；无该类型时留空，候选另存快照质量 |
| `H2.cpu`（%） | 活跃采样窗口开始 | 窗口结束 | 共用 | [capture.ts](../../apps/desktop/src/main/performance-trace/capture.ts#L212) · `beginNativeTrace` | 按测试窗口汇总有身份的进程 CPU；候选 report-missing-resource.mjs 校验范围 |
| `H2.driverCpu`（s） | 驱动进程创建 | 本次CPU采样 | Pi、Codex、Claude Code | [engine-resource-concurrency.mjs](../../packages/maker-core/scripts/performance/engine-resource-concurrency.mjs#L166) · `observe` | 同一驱动 PID 和创建时间的累计 CPU 秒 |
| `H2.probeCpu`（%） | 同一采样器自有进程前次CPU读数 | 同身份本次CPU读数 | 共用 | [process-resource-platform.mjs](../../packages/maker-core/scripts/performance/process-resource-platform.mjs#L120) · `cpuInterval` | 自有进程前后两次 CPU 秒之差 / 墙钟间隔 |
| `H2.main`（%） | 进程类型采样窗口开始 | 窗口结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H2.renderer`（%） | 进程类型采样窗口开始 | 窗口结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H2.gpu`（%） | 进程类型采样窗口开始 | 窗口结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H2.utility`（%） | 进程类型采样窗口开始 | 窗口结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H2.other`（%） | 进程类型采样窗口开始 | 窗口结束 | 共用（进程未出现） | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；无该类型时留空，候选另存快照质量 |
| `H3.heap`（MiB） | 首次heap采样 | 最后heap采样 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L157) · `summarizeHeadlessReport` | 有效样本的 usedJSHeapSize 分布 |
| `H3.main`（MiB） | 进程类型工作集采样开始 | 采样结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H3.renderer`（MiB） | 进程类型工作集采样开始 | 采样结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H3.gpu`（MiB） | 进程类型工作集采样开始 | 采样结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H3.utility`（MiB） | 进程类型工作集采样开始 | 采样结束 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H3.other`（MiB） | 进程类型工作集采样开始 | 采样结束 | 共用（进程未出现） | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；无该类型时留空，候选另存快照质量 |
| `H4.heapGrowth`（MiB） | 首次heap采样 | 最后heap采样 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L158) · `summarizeHeadlessReport` | 最后减首次有效 usedJSHeapSize，再换算 MiB |
| `H4.main`（MiB） | 同PID首次采样 | 同PID最后采样 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H4.renderer`（MiB） | 同PID首次采样 | 同PID最后采样 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H4.gpu`（MiB） | 同PID首次采样 | 同PID最后采样 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H4.utility`（MiB） | 同PID首次采样 | 同PID最后采样 | 共用 | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；按 Electron 类型分组 |
| `H4.other`（MiB） | 同PID首次采样 | 同PID最后采样 | 共用（进程未出现） | [metrics.mjs](../../apps/desktop/scripts/performance-benchmark/metrics.mjs#L50) · `summarizeReport` | 采样源 beginNativeTrace → app.getAppMetrics()；无该类型时留空，候选另存快照质量 |
| `H5.peak`（MiB） | 输出加载 | 清除前工作集峰值 | 共用 | [tool-output-memory-metrics.mjs](../../apps/desktop/scripts/performance-benchmark/tool-output-memory-metrics.mjs#L10) · `summarizeToolOutputRun` | 同 PID 工作集；取采样最大值或窗口中位数 |
| `H5.recovery`（MiB） | 清除后3秒 | 回落窗口结束时段的工作集中位数 | 共用 | [tool-output-memory-metrics.mjs](../../apps/desktop/scripts/performance-benchmark/tool-output-memory-metrics.mjs#L10) · `summarizeToolOutputRun` | 同 PID 工作集；取采样最大值或窗口中位数 |
| `H6.physical`（字节） | 物理设备窗口开始 | 物理设备窗口结束 | 共用（Windows，待权限） | [h6-physical-io-readiness.mjs](../../apps/desktop/scripts/performance-benchmark/h6-physical-io-readiness.mjs#L20) · `query（权限与来源预检）` | 暂缓；无已验证按进程归属的物理字节采集函数 |
| `H6.logical`（字节） | 进程IO窗口开始 | 进程IO窗口结束 | 共用 | [storage-disk-io-child.mjs](../../apps/desktop/scripts/performance-benchmark/storage-disk-io-child.mjs#L8) · `windowsLogicalIo` | Windows 进程逻辑传输计数器差值，可能包含非磁盘 I/O |
| `H7.firstByte`（ms） | 桥派发上游请求 | reader 读到首个非空正文块 | 共用 | [handler.ts](../../packages/anthropic-responses-bridge/src/handler.ts#L297) · `createResponsesHandler / handle` | 候选桥接收据，首个非空正文块；部分读失败保留已读取字节 |
| `H7.body`（字节） | 开始读取响应正文 | 结束或中断时累计已读字节 | 共用 | [handler.ts](../../packages/anthropic-responses-bridge/src/handler.ts#L297) · `createResponsesHandler / handle` | 候选桥接收据，首个非空正文块；部分读失败保留已读取字节 |
| `H7.request`（字节） | 接收请求正文开始 | 正文接收结束 | Pi、Codex、Claude Code | [engine-resource-concurrency.mjs](../../packages/maker-core/scripts/performance/engine-resource-concurrency.mjs#L86) · `createHttpServer 请求回调` | 固定本地网关；组耗时由候选 runner 在同一父进程时钟计量 |

## I 稳定性与并发

| 报告字段（单位） | 起点 | 终点 | 适用引擎／已核路径 | 源码文件／函数 | 采集口径 |
|---|---|---|---|---|---|
| `I1.cycle`（ms） | 第N次操作开始 | 第N次操作结束 | 共用 | [resource-soak.mjs](../../apps/desktop/scripts/performance-benchmark/resource-soak.mjs#L96) · `switchCompanion / 运行循环` | 固定 UI 操作；结算 attempted、completed、failed、timeout |
| `I2.failed`（%） | 已尝试操作 | 失败结算 | 共用 | [resource-soak.mjs](../../apps/desktop/scripts/performance-benchmark/resource-soak.mjs#L96) · `switchCompanion / 运行循环` | 固定 UI 操作；结算 attempted、completed、failed、timeout |
| `I2.timeout`（%） | 已尝试操作 | 超时结算 | 共用 | [resource-soak.mjs](../../apps/desktop/scripts/performance-benchmark/resource-soak.mjs#L96) · `switchCompanion / 运行循环` | 固定 UI 操作；结算 attempted、completed、failed、timeout |
| `I3.recover`（ms） | 驱动记录受控断连起点 | 重新挂接并核验同实例状态 | Pi | [i3-ssh-recovery.mjs](../../packages/maker-core/scripts/performance/i3-ssh-recovery.mjs#L217) · `场景主流程 disconnectAt` | 恢复后核验同一实例、会话及状态 |
| `I4.wall`（ms） | 并发组启动 | 最后一轮终态 | Codex | [engine-resource-concurrency.mjs](../../packages/maker-core/scripts/performance/engine-resource-concurrency.mjs#L224) · `并发组调度入口` | 固定本地网关；组耗时由候选 runner 在同一父进程时钟计量 |
| `I4.session`（ms） | 并发组内派发单轮 | 单轮终态 | Pi、Codex、Claude Code | [engine-resource-concurrency.mjs](../../packages/maker-core/scripts/performance/engine-resource-concurrency.mjs#L266) · `instances.map 中的会话任务` | 固定本地网关；组耗时由候选 runner 在同一父进程时钟计量 |

## 候选补丁与特殊边界

以下位置按候选补丁内的仓库路径查找。Desktop 脚本目录为 `apps/desktop/scripts/performance-benchmark/`，引擎跑测目录为 `packages/maker-core/scripts/performance/`。

| 字段 | 候选实现与读数条件 |
|---|---|
| A2.ready、A3.list、A4.connect、B3.layout | Desktop 的 `report-missing-abg.mjs / projectMissing` 分别核验插件业务函数、同 ID 目录响应、冷连接和最终行布局收据。A2 的 `capture-a2.mjs` 采集发现到函数可调用的时间。 |
| B3.terminal | Desktop 的 `report-submit-terminal-bound.mjs / resolveBound` 将同轮提交、Main 时钟与产品终态关联。报告将可复算的上下界作为独立记录，精确值留空；屏幕绘制另行测量。 |
| C2.prepare、D5.resume、E2.response、H7.firstByte、H7.body | Desktop 的 `report-missing-cde.mjs / projectMissing` 读取逐请求证据。引擎脚本 `summary-http-cycle.mjs` 采摘要客户端请求至响应结束；Responses 桥 `handler.ts` 记录正文块。空正文可测为零字节，首个非空块时间仍为空。 |
| F3.readable、H1/H2 CPU、I4.wall | Desktop 的 `report-missing-resource.mjs / projectMissing` 核验同一次分叉、进程身份和组内终态。I4 的开始和最终终态须在同一父进程时钟上。 |
| H1–H4 的 other | Desktop 的 `desktop-other-coverage.mjs / desktopOtherCoverage` 单列有效快照中类型未出现、清单范围不足和采样质量不足。未知类型单列；只有识别到 other 且计数器有效才产出数值。 |

目录变更时，同步核对本页字段、采集函数及报告适配器。运行范围和达标情况分别以[统一跑测入口](unified-performance-suite.md)与[报告规则](unified-performance-report.md)为准。

E4.cycle 与 H1–H4.other 使用已验候选的定义版本 2。E4 只接纳同一 profile 前三次手动成功压缩，other 只接纳正面 Electron 原生类别；历史报告保留原定义版本，跨定义禁止速度比较。

诊断回放由 `pinned-diagnostic-input.mjs` 核验 plan、批次和原件哈希，`dev-specialist-proof.mjs` 核验同轮 UI 与录制。外层计量 profile 的内层 index=0 只在对应诊断协议证明身份时接纳；热身和缺边界仍为空。独立 suite 原账保留初次投影状态，离线回放只补证据。
