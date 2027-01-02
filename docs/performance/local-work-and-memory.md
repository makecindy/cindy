# 多任务开发时的 Git、并发和内存排查

## 工作树迟迟没有建好

先区分排队、Git 对象读取和检出文件三个阶段。对象读取的加速不能直接换算为整个工作树的创建时间。比较两次检出时要固定提交、检出方式和目标磁盘，分开记录首次与重复运行。

- 同一调用范围的相同分支状态请求可以共用正在进行的查询。关联工作树的改动数量仅在列表预览中复用 1 秒。连续超时后，预览探测会暂停 5 到 80 秒。缺失的计数表示未知。切换分支前仍重新验证状态。
- 完整检出成功后，符合条件的仓库可以在后台刷新已有的 Git 多包索引。同一进程对同一仓库最多每 15 分钟检查一次。仅当索引文件数量比索引头中记录的包数至少多 128 时才考虑重建。遇到维护锁、位图、增量索引或显式禁用时跳过。操作不回收对象，也不改仓库配置。
- 在桌面包目录运行 `pnpm db:validate` 验证历史迁移。每份基线用 `git ls-tree -rz` 列出对象，再用 `git cat-file --batch` 批量读取。核对输出中的冻结文件数量和摘要校验结果。

## 工作树大小统计的开销

- 列表只做 Git 检查，不测大小。每批最多检查 6 个新条目，结果缓存 20 分钟。
- 大小在空间面板打开时逐个补测，与 Git 检查共用一条串行队列，任何时刻最多一个统计进程。关闭面板、重新列表或开始清理时立即中止。单次打开累计最多 5 分钟，结果缓存 6 小时。
- 面板关闭时，只有当前可见任务自己的工作树会测一次。Windows 上最多 15 秒，超时或被打断后重试间隔逐次加倍。
- Windows 用 `robocopy /L` 只列不拷，不要改回逐个文件读取。以 31 万个文件的目录为例，文件信息已在系统缓存时为 3–8 秒，冷启动并且磁盘争用时可能超过 1 分钟。

## 多个任务同时测试和编译

同一用户、同一临时目录下，接入调度的本机 Vitest、TS7、桌面打包、Host 构建和重型 Git 操作共享并发额度。上限取可用逻辑核数减一、每 2 GiB 内存一个额度和 14 三者的最小值，至少为一。高负载或低可用内存时，新申请按减半后的上限分配。额度大于一时为前台 Git 保留一个。已有任务继续执行，等待中的任务可在获得部分额度后启动。

额度约束参与调度的入口。它不能代表操作系统的进程总数，也不限制未接入的外部命令。CI 沿用独立的并发配置。本机显式指定的编译器并发设置仍生效。

桌面端每次都按当前源码完整检查所有分片。在仓库根目录运行 `pnpm --filter desktop typecheck`，对比各分片的 `Total time` 和 `Memory used`。在同一目录运行以下测试，检查文件时间戳回退后能否检出缺失的导出、取消等待是否影响其他任务，以及进程异常退出后能否回收并发额度。

```sh
node --test scripts/__tests__/run-ts7-typecheck.test.mjs scripts/__tests__/vitest-local-workers.test.mjs
```

## 哪部分内存还在增长

在相同操作前后比较 `memory-usage` 日志。桌面开发模式每 30 秒采样，正式桌面和 Host 每 10 分钟采样。先看 `trackedWorkers` 和 `sampledWorkers`。工作线程已退出、不支持取样或在一秒内没有响应时，样本可能不完整。缺项不能按零计算。

| 字段 | 含义 |
| --- | --- |
| `main.rss`、`main.heapUsed`、`main.external`、`main.arrayBuffers` | 进程常驻集、主线程已用堆、外部内存和其中的二进制缓冲，单位 MiB |
| `mainCodeSpaceUsedBytes`、`mainCodeSpaceCommittedBytes` | 主进程 V8 机器码空间（`code_space` 与 `code_large_object_space`）的已用与已提交字节数。不含 Worker 的用量。arm64 上机器码使用进程级 256 MiB 保留区，独立于堆上限；已提交量达到其 55% 时触发空闲会话回收，降到 40% 以下时解除 |
| `mainV8CodeAndMetadataBytes`、`mainV8BytecodeAndMetadataBytes`、`mainV8ExternalScriptSourceBytes`、`mainV8CpuProfilerMetadataBytes` | 主进程 `v8.getHeapCodeStatistics()` 提供的聚合字节数，分别是代码及元数据、字节码及元数据、外部脚本源，以及 V8 提供时的 CPU profiler 元数据。不含 Worker 的用量。这些类别不是正则编译专属的用量，也不等于机器码空间的已提交量，彼此不要相加；V8 未提供或读数非有限非负数的字段会省略，不按 0 记录 |
| `processPrivateKiB`、`processSharedKiB` | Electron 可提供时记录进程私有与共享内存 |
| `db`、`libraryDb`、`cliProxy`、`speaker` 前缀 | 按工作线程用途汇总。比较 `HeapUsedBytes`、`HeapPhysicalBytes`、`ExternalBytes` 和 `V8MallocBytes` 的变化 |
| `dbRpcInFlight`、`dbRpcQueued` | 采样时正在处理和排队的数据库请求数 |
| `dbRpcWindowReplies`、`dbRpcWindowQueryRows`、`dbRpcWindowTransferredBytes` | 上次采样以来的回复数、查询结果行数和显式移交给工作线程的缓冲区字节数。未估算结构化克隆大小 |
| `remoteMediaPayloadBytes`、`remoteMediaBackingBytes` | 本地缓存有效载荷与按底层缓冲区去重后的容量。多个视图可以共享同一缓冲区 |

桌面主进程在同一 `memory-usage` 来源下紧随 `sample main{...}` 另起一行输出 `sample mainWindow{...}`，避免挤占原有 `Tab=` 列表的 2000 字符上传上限；独立 Host 进程只写 `sample main{...}`，没有 `sample mainWindow{...}` 行。各数值字段读取失败或不可用时省略，不按 0 记录。

| `sample mainWindow{...}` 字段 | 含义与单位 |
| --- | --- |
| `present`、`pid`、`workingSetMb` | 主窗口是否存在（0/1）、主窗口渲染进程 OS PID，以及按 PID 匹配 `app.getAppMetrics()` 得到的工作集（单位 MiB，可据此在 `Tab=` 列表中精确区分主窗口与内嵌网页/插件 Tab） |
| `hidden`、`displayInactive`、`awayCover`、`backgroundThrottlingAllowed` | 主窗口不可见或最小化（0/1）、系统锁屏或休眠（0/1）、远程桌面离开遮罩激活（0/1），以及 WebContents 是否允许后台节流（0/1，表示允许而非当前正在节流） |
| `rendererSampled`、`rendererSkipCode` | 本轮是否采到至少一个有效的渲染进程数值（0/1）；为 0 时记录跳过码：`1` 上轮未完成、`2` WebContents 已销毁、`3` 渲染进程已崩溃、`4` 主框架加载中、`5` IPC 发送失败、`6` 1 秒超时、`7` 返回空样本或无有效字段、`8` 采样期间渲染进程退出 |
| `heapUsedKiB`、`heapTotalKiB`、`heapPhysicalKiB`、`v8MallocKiB`、`blinkAllocatedKiB`、`blinkTotalKiB` | 渲染进程 preload 读取的 V8 堆与 Blink 内存（单位 KiB）。当 preload 无法提供堆统计时，`heapUsedKiB` 与 `heapTotalKiB` 会兜底读取 `performance.memory`（字节换算为 KiB）；两者口径略有差异，来源切换时不宜直接同比 |
| `domNodes` | `document.getElementsByTagName('*').length` 元素计数，仅含当前文档内元素，不含文本节点、Shadow DOM 或已脱离文档的节点，不能单独用来排除 DOM 泄漏 |
| `sessions`、`activeSessions`、`historyViews`、`historyItems`、`messages`、`messageChars` | 渲染进程 `makerChatStore` 当前持有的会话数、活跃视图数、历史视图数、历史视图加载项总数（含主窗口项、`earlier` 早期窗口项、未就绪回退的 `retained` 项及已加载的工作区详情消息）、消息数组条数及估算字符数。`messages` 与 `historyItems` 存在镜像重叠，禁止相加 |

RSS 已包含同一进程内的工作线程。各字段有重叠，不能相加后再从 RSS 中扣除。数据库初始化日志中的 `sqliteCacheTargetKiB` 和 `sqliteMmapLimitBytes` 是配置值。若上表中各项稳定而进程私有内存持续增长，需要结合系统分配器和内存映射工具继续定位。

对照本地 `released idle runtime` 和远程 `gently reclaiming cold idle run` 日志时，查看 `trigger=memory-pressure` 的记录。`pressureSources` 列出决策样本中达到触发条件的所有信号，可同时包含可用内存不足（`available`）、系统告警（`system`）、压缩内存（`compressed`）、V8 堆（`v8-heap`）和机器码（`v8-code`）。单独出现 `hysteresis` 表示本次没有信号达到进入阈值，但尚未退出压力状态。样本中有读数时，日志还记录 `v8HeapUsedBytes`、`v8HeapLimitBytes`、`v8CodeCommittedBytes` 和 `v8CodeLimitBytes`。这些是回收决策使用的数值，判断回收效果还要看后续的 `memory-usage`。

ARM64 主进程沿用 V8 启动时的正则编译策略。Electron 加载业务入口时已经初始化 V8，此时再用 `v8.setFlagsFromString` 切换到 `--regexp-interpret-all`，在 macOS arm64 的 Electron 42.11.16 上可触发 `SIGTRAP`，导致主窗口无法创建。无需再设置 `XDT_REGEXP_NATIVE`。排查长时间运行后的机器码压力时，继续观察上表的 `mainCodeSpaceCommittedBytes` 和空闲会话回收情况；V8 堆代码统计只用于区分代码类别变化，不参与回收判断。

V8 默认只回收长时间没有执行的字节码。仍被引用的函数一旦有了基线编译（Sparkplug）代码，机器码和字节码会继续保留，即使之后不再执行。主进程的模块函数大多一直可达，关闭会话不会让这部分变小，占用会随用过的功能增多而累积。ARM64 主进程因此在 `startDesktop()` 开头请求 `--flush-baseline-code`，减少这一个累积来源。它不处理其他机器码来源，目前也没有证据证明它能消除机器码保留区耗尽导致的闪退。

函数约经过 6 次符合条件的主 GC 都没有执行，基线代码才成为回收候选，再次执行时按需重新编译。正在执行或 V8 要求保留的函数不会释放。空闲本身不保证占用回落：V8 在一个空闲周期里默认最多主动发起 2 次主 GC，没有新分配时可能一直达不到回收条件。JIT 各层编译保持开启。

启动时带了任何 `--js-flags`，或 `--enable-features`、`--disable-features` 里有 V8 开头的特性，应用就不再自动请求，V8 完全按启动参数运行。应用不解析这些参数的内容，所以与回收无关的 V8 参数也会让自动请求跳过。需要对照时，用 `--js-flags=--no-flush-baseline-code` 启动。

在当前的 Electron 42.11.16 上，这个标志可以在 V8 初始化后、启动 Worker 之前设置。它对同一进程的 Worker 也生效，只设置一次，不在运行中反复切换。升级 Electron 或新增其他运行时 V8 开关时，需在真实 Electron 中重新验证。

V8 编译缓存会校验标志。改变标志后，Electron 内置的 Node 模块编译缓存不再匹配，每次启动后才加载的内置模块和新建的 Worker 都要重新编译这部分代码。应用自己的主进程编译缓存在标志设置之后启用，旧缓存失效后会重新生成；打包的 macOS 应用不启用这份缓存。

手动调用 `gc()`、`HeapProfiler.collectGarbage` 或生成堆快照触发的 GC 不会增加函数的闲置次数，不能用来验证这项回收。验证时需要持续分配来触发主 GC，或在测试进程中临时使用 `--gc-global`。这两种方式都会加快回收，不代表实际空闲时的回落速度。

需要判断机器码空间里主要是哪些正则时，在日志目录的 `log-config.json` 中设置 `"mainRegexpDiagnostics": true`，重启后每 30 分钟在 `regexp-diagnostics` 日志类别输出一次来源汇总；该开关默认关闭，未开启时不启动堆快照解析。每条记录包含 `regexpTotalObjects`、`regexpTotalGroups`、`regexpTotalBytes`、`codeSpaceUsedBytes`、`codeSpaceCommittedBytes`、`heapUsedBytes`、`heapTotalBytes`、`heapSizeLimitBytes`、`mcpBridgeSessions`，以及按数量排序的前 20 组 `regexpGroups`。每组只包含 `hash` 前缀、`flags`、数量、脱敏截断并转义的 `summary` 和对象总字节数 `totalBytes`：`summary` 最多取原文长度减一的前缀并追加省略号，反斜杠和控制字符转义，其余字符逐个用 `*` 遮蔽，不输出完整正则原文、文件路径、会话正文或原始堆快照，也不把堆快照写入磁盘。输出组数、摘要长度和总字节数都有上限；读取或解析失败时只记录警告并省略对应字段，不按 0 记录。

## 远程工作区恢复后机器码持续增长

先用与崩溃报告中 Electron Framework 标识和架构匹配的符号还原主线程。若调用链包含 `CompileIrregexpFromBytecode`、`RegExpMacroAssemblerARM64::GetCode`、`CodeBuilder::BuildInternal` 和 `FatalProcessOutOfMemory`，可以确认最后失败的分配来自正则编译。仅凭这条栈无法判断此前哪些正则占用了空间。

在隔离的同版本 Electron 进程中只使用合成路径。每轮创建 10 个带独立标识的 Windows 虚拟工作区，各含工作目录、主目录和 24 层祖先别名。重新构造其中一半，释放其中两个。分别用 ASCII 和中文文件名重复执行命令映射、输入和输出投影。连续六轮记录上表两项机器码指标，再释放全部引用并触发回收。比较时保持工作区数量、路径深度和采样时机一致。

单独跑一次归因实验。按 V8 代码创建记录中正则源的哈希汇总生成字节，与同轮回收后堆快照中的存活指令块交叉核对。生成量可能包括已释放的代码，大小相同的指令块也可能来自不同来源，需单列未归因部分。代码记录和快照可能包含原文，只在隔离环境分析，公开结果仅保留汇总数字。

旧版 `aliasPrefixes` 把所有路径拼成一个正则，还为每条路径构造独立正则。不同工作区的路径会产生不同的机器码，释放工作区也不能保证 V8 同步释放机器码。当前实现只用固定模式找候选位置，按原有优先级逐条比较路径。排查时应同时覆盖命中和未命中的输入。
