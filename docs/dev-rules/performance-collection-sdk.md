# 内部性能采集 SDK 维护

> **状态**：权威开发规则（authoritative）
> **读取时机**：新增功能时判断性能观测覆盖；移动或重构采集入口、升级引擎／传输依赖、
> 改变异步任务／进程／窗口边界，或修改采集定义、配置、传输、留存、导出及报告解释之前。
> **适用路径**：`packages/maker-shared/src/performance/**`、`packages/maker-shared/src/performanceObservation.ts`、
> `packages/maker-shared/src/__tests__/performanceSdk*`、`scripts/performance-{catalog*,producers}.mjs`、
> `apps/desktop/src/main/{performance-trace,maker-ipc,maker-host,process-monitor,localDb,bot-import,mcp-integrations,git-snapshot,menubar,quota-overview,utility-model}/**`、
> `apps/desktop/src/main/lifecycle.ts`、`apps/desktop/src/renderer/lib/{*Collection*,makerChatStore.ts,replyReceiptProbe.ts}`、
> `packages/maker-core/src/{*observation*,observability*,session.ts}`、`packages/maker-core/src/agents/**`、
> `packages/maker-{cc,pi}-manager/src/**`、`apps/mobile/src/debug/*`、`apps/mobile/modules/cindy-performance-observation/**`、
> `apps/desktop/scripts/performance-benchmark/**`、`packages/maker-core/scripts/performance/**`

本 SDK 只负责采集、关联、留存与取数完整性，不设性能阈值、报警或自动诊断。
采到数据、fixture 验证、真实客户端入口与正式平台包验收必须分别报告。

Node Host 复用输入协调器与历史读取主体，但尚未启动 Desktop recorder 的采集生命周期。
其 `observeQueueTiming`、`startDiagnosticSpan`、`noteDbSnapshot` 端口显式不绑定；
不能把 Desktop 的队列与历史读取采集覆盖算到 Host。为共享主体新增端口时，仍须同时维护
Host 装配并运行 Host 测试和类型检查，见[架构规则](architecture-invariants.md#5-共用主体与两个启动器桌面装配node-host)。

## 功能变更与采集覆盖

每次新增或修改功能都要判断观测影响，结论放在 PR「怎么验证的」中；不要求每次都新增埋点。
没有直接改动 SDK 文件，也可能因调用方绕过公共入口、事件格式变化或异步归属变化而漏采。
路径提示不能发现所有新路径，新增功能仍须按本节的读取时机检查。

| 变更与已有覆盖 | 维护要求 |
| --- | --- |
| 复用公共入口，操作身份、起止边界和所需字段都覆盖 | 引用现有点 ID、实际入口和定向验证；不重复发射 |
| 新逻辑只被外层总耗时包住 | 总耗时可复用；需要独立定位重要阶段时补子阶段，不把父子耗时再次求和 |
| 只有进程 CPU／内存采样 | 只能说明该进程资源变化；不得据此宣称新功能已有耗时或成本归属 |
| 新操作在原计时之前／之后，或新增后台、窗口、子进程、远端路径 | 核对采集窗口、时钟域、任务身份与终态；缺失时补必要边界或适配 |
| 移动／重构生产入口，升级引擎事件或传输依赖 | 更新 producer 定义与解析适配，并验证实际成功、失败／取消路径仍能取数 |
| 改变字段含义、单位或 SDK 写入／采样方式 | 执行下文版本兼容规则；单独记录采集覆盖和 SDK 开销变化 |

复用依据至少包含：用户操作、点 ID／生产入口、实际开始和结束边界、任务／进程／窗口关联、
可回答的问题与剩余缺口。静态扫描通过只证明已识别的调用与目录一致，不能证明新业务经过该调用，
也不能发现一个完全没有埋点的新功能。正常、失败、取消和重试按实际独立 attempt 留存，不能重复计算。

## 交付边界与接手入口

仓库保留 SDK／平台适配／业务接线、字段定义、公共属性、配置合同、生成索引和生成检查工具，
以及维护文档、必要回归测试和不含真实账户资料的合成样例。JSON 扩展名不决定是否入仓：
`catalog/*.json`、`common-attributes.json`、`report-expectations.json` 与生成的 `report.json`
是代码契约和索引，必须交付；它们不是某次跑测的性能报告。

实际跑测原件、版本对比报告、profile、账户配置、日志、截图、临时分析及历史调查过程留在仓库外。
报告生成器可以入仓，生成结果不随 SDK 上传；运行时采集行为仍遵循原有授权与隐私边界。
本地 WIP 快照不作为外部发布包，发布前按最终文件清单核对；不得直接推送含历史报告的快照历史。

接手者先读本文件，再从以下唯一权威找到所需信息，不另维护一份手写点名清单：

| 接手问题 | 入口 |
| --- | --- |
| 采什么、单位与隐私类别、在哪里采、用什么验证 | `packages/maker-shared/src/performance/catalog/*.json` 的 measurements、attributes、producers、validation |
| 公共身份字段与数据格式 | `performance/common-attributes.json`、`performanceObservation.ts` |
| 如何开启／关闭，默认和覆盖优先级 | 本文「配置、生命周期与兼容」及 `performance/config.ts` |
| 报告期待什么、哪些字段不适用或未采到 | `performance/report-expectations.json`；事件合法与报告完整分别判断 |
| 如何修改与重新生成 | 本文「新增与维护点」；修改权威输入后运行 generate，再运行 check 和 drill |
| 如何执行采集及解读原件 | [采集说明](../../apps/desktop/scripts/performance-benchmark/collection-readme.md)、[统一跑测入口](../performance/unified-performance-suite.md) |

## 开发和发版验收

`client-ci` 的 `verify-checks` 执行 `check:performance-catalog` 和
`check:performance-catalog:drill`，失败阻断该检查；drill 仅在临时副本注入错误，不修改工作区。
同一必需检查执行 `pnpm test:performance`，用 Node + tsx 运行性能工具中的 `node:test` 回归；
这些文件不进入 Vitest。目录中的 Vitest 测试仍走原有 Desktop unit 门禁。
生成目录固定 LF 检出，避免 Windows 的 autocrlf 将未改动的生成物误判为漂移。
通过静态门禁后，按受影响入口执行已有行为测试；只在缺少实际行为覆盖时补测试，遵循工程约定的测试价值门槛。

| 层次 | 验证入口与通过依据 |
| --- | --- |
| 定义、接线与生成物 | `pnpm check:performance-catalog`；迁移位置、未知事件／字段、错误单位、退休点和生成漂移均不得静默放行 |
| 维护负测 | `pnpm check:performance-catalog:drill`；验证错误确实被拒绝，修正位置定义后可恢复 |
| SDK 行为 | shared 的 `performanceSdk.test.ts` 与类型检查：关闭懒执行、异常隔离、字段合同、终态至多一次 |
| Desktop 适配 | `collectionSdk.test.ts`、`collection.test.ts`：真实适配入口经严格 SDK，保留身份、缺测和关闭行为 |
| 落盘与回读 | `collection-window.integration.test.mjs`、`collection-handoff.integration.test.mjs`：独立 recorder、切窗、迟到、冻结、原件回读 |
| 正式平台包 | 固定构建的真实用户入口：对应事件实际产生，身份与时钟有效，落盘及报告可回读；列出适用平台和未测路径 |

每次发版保存源码／dirty 指纹、包哈希、SDK 定义与驱动／报告器标识、场景／负载／环境、
采集开关及原件索引。优先复用合格历史数据；比较前匹配指标定义、单位、场景、引擎、机器、
缓存及负载条件。独立样本不足时只报告受限观测；条件不同或未知时并列展示，不输出改善结论。
新增字段只有一侧有值时标单侧缺失；关闭、不可用、错误、丢样与未触发分别记录，不填零。
SDK 升级与产品升级混合时单列混杂因素，不能把少采／拒收／采样变化解释为产品变快。
报告生成成功、数据可比、产品性能验收通过是三个状态；静态检查、组件测试不能替代平台包验收。

## 权威输入和生成物

- `packages/maker-shared/src/performance/catalog/*.json`：每个稳定点或有界 family 一个文件。
  定义 ID、事件名、能力、模块、measurement 单位、属性隐私、平台、生产位置、验证入口和生命周期。
  不允许无界通配。`catalog.schema.json` 是定义格式，运行时不加载 JSON 文件。
- `performance/common-attributes.json`：identity、writer、fingerprint 公共属性的唯一权威。
  点用 `attributeGroups` 引用，不复制这些属性，也不允许任意属性通过。
- `performance/report-expectations.json`：**报告采集期望的唯一权威**。它保留 required、aliases、
  sourceCapabilities、适用条件；不是事件字段的第二份 schema。单事件 `measurement.required`
  只决定 live writer 是否接受该事件，不能代替报告 required。D04 CPU 可从 D01 取得的旧规则保留。
  生成器按能力、名字/alias、单位解析绑定；没有现存点的历史期望保留
  `legacy-expectation-no-current-point`，不得造空 producer 或删期望来宣称完整。
- `performanceObservation.ts` 的 `PERFORMANCE_OBSERVATION_UNITS` 是 wire 单位权威；生成器检查
  JSON schema 单位完全一致。旧 collection-v1 已接受的单位不因 SDK 收紧而消失。

运行 `pnpm generate:performance-catalog` 生成 TS/MJS 索引、精确事件类型、renderer 投影、报告目录和
独立 recorder bundle。首次生成不依赖磁盘上的 generated，bundle 使用本次编译的虚拟 catalog。
`pnpm check:performance-catalog` 重新扫描生产代码，检查定义/实际字段与单位、孤立定义、验证入口及生成漂移。
`pnpm check:performance-catalog:drill` 在独立临时副本上运行显式维护负测；它是静态协议 guard，不是客户端跑测。

普通 Node suite 直接使用 generated MJS，不要求为此用 tsx 启动。不要手改 generated。
TS 索引使用宽运行时类型；精确 ID union 与事件字段类型由生成器单独输出，避免整棵元数据的 literal 类型开销。

## 新增与维护点

1. 在真实生产入口明确观测边界，沿现有 Desktop/core/mobile/build wrapper 接线；业务语义不因观测改变。
2. 新建对应 owner 前缀的定义文件，填写实际 producer 文件/符号、有限 names/family、measurement、业务属性。
   validation 必须指向已存在的真实测试或适配验证文件。hash 属性只接受 64 位十六进制；enum 必须给有限 values；
   count 属性必须为非负有限 number。不要记录提示词、路径、密钥或被拒绝字段的原值。
3. 新 TypeScript 点可使用 `emitTyped(name, factory)`，factory 的泛型由首参数锁定；旧 string wrapper 保持兼容。
   measurement 用 `collectionMeasurement`，可显式保留 unavailable/unsupported/invalid 等既有状态。
4. 生成并运行 check，再通过真实入口验证成功、失败/取消和 disabled 行为。新包装器若尚不可静态解析，
   补窄范围 parser/transport 解析和负测，不能整文件豁免或给任意动态调用放行。
5. deprecated 点仍可生产和读取；removed 点必须先清除生产发射引用，再留下含 introduced/deprecated/removed 的墓碑。
   checker 拒绝 live emitter 指向 removed，SDK 也拒绝写入；历史 structural reader 仍读原件并标记退休状态。
   不删除墓碑来消除旧数据含义，不回写旧记录。

独立 scanner 检查直接 wrapper、span、有限 local emit、renderer wire、RECORDER_SOURCE 与 Pi native phase/host receipt。
recorder 的 `own` measurement 单位来自目录查找，不从数值猜单位；renderer wire 由真实 transport 合同加点的 alias 检查。
未知动态调用、未知字段、有限分支中的任一错误单位都报错。新增 transport 必须扩展这种有限解析，不另维护一份点名清单。

## 版本兼容规则

`collection-v1` 可兼容增加可选字段和新点；旧记录缺少新增字段时仍可结构读取，不能补造值。
`turn.prepare` / `turn.product-terminal` 的可选 `ownerSessionId` 是产品任务的 opaque ID，
与既有 `mcp.bridge.attach` 使用同一隐私和长度约束；它把产品任务关联到真实内部
`sessionInstanceId` / `turnGeneration`，不包含正文、路径或凭据，也不改变 renderer 事件脱敏。
驱动只能用同 run、同授权窗口、同 owner 的真实新增终态做精确关联；零个或多个候选均应缺测。
旧原件缺少该字段时仍可读，但不得靠回合序号、时间邻近或“只有一个进程”推断缺失关系。
同一稳定 ID 下既有字段的单位、含义或隐私类别不得原地改写并用来重新解释历史数据。
例如将毫秒改为微秒、将累计量改为增量、将公开枚举改为哈希标识，都应使用新字段或新点，
保留旧定义；若变更的是无法兼容的 envelope/wire 契约，则使用新 wire 版本并提供显式读取适配。
报告 aliases 只关联语义和单位相同的旧名，不能借 alias 隐式换算或重解释。

弃用先标记 deprecated 并保留过渡定义，迁移实际生产调用；删除业务发射后才标记 removed，
历史目录中的墓碑继续保留，旧原件保持原样可读。新增点或可选字段不要求人为递增全局数字版本，
也不要求单独发布一个数字版本；introduced/deprecated/removed 记录可追溯的实际变更标识即可。

## 配置、生命周期与兼容

有效配置顺序：平台默认 < 旧 `CINDY_PERFORMANCE_COLLECTION=1` 启用层 < host overrides <
`CINDY_PERFORMANCE_CONFIG` JSON；旧值 `0` 始终绝对关闭。JSON 支持 enabled、capabilities、modules 的布尔开关；
未知模块/键/类型计入 bounded `invalidOverrides`，不默默忽略。Mobile 保留既有 diagnostics opt-in 默认。
此阶段没有随机 sampling。essential 完整性/生命周期点受全局开关控制，避免模块关闭把 pairs/终态切断。

可将下面 JSON 作为 `CINDY_PERFORMANCE_CONFIG` 的值，或作为 host overrides 对象：

```json
{
  "enabled": true,
  "capabilities": { "D03": false },
  "modules": { "build.process": false, "mobile.resources": false }
}
```

这个例子关闭 D03 的非 essential 点及两个模块的采样，保留必要完整性/生命周期点。
要全部关闭使用 `{"enabled": false}`；若同时存在旧环境值 `CINDY_PERFORMANCE_COLLECTION=0`，
任何 enabled:true 都不能重新打开。Mobile 仍需先经过既有 diagnostics opt-in 入口。

真实迁移参照：`apps/desktop/src/main/quota-overview/service.ts` 中 `quota.refresh-request`
通过 `observeCollectionLazy` 在实际刷新请求入口记录 requests/count 及 force、started、interactive。
它把 measurements/attributes 构造放进 factory，关闭时不执行 factory；业务刷新逻辑仍照常运行。
对应定义在 `packages/maker-shared/src/performance/catalog/desktop-quota.refresh-request.json`，SDK 适配验证在
`apps/desktop/src/main/performance-trace/__tests__/collectionSdk.test.ts`。维护同类点时沿用该入口，
不要为配置例子新增一处业务发射器或复制 schema。

纯 SDK 注入 policy、sink、clock 和 context，不读宿主环境、不依赖 Electron/Node/React。
索引在 SDK 创建时构建一次；span 复用索引与计数器，冻结 policy/context，终态至多一次。
时钟异常/倒退保留终态和 null duration/clock-error，不用零伪造耗时；policy/factory/sink 失败隔离并计数。
宿主负责异步 owner 快照、HMAC、clockDomain、producer sequence、窗口和 retention。
operationWindowId 与 captureWindowId 不相互覆盖，不能把迟到事件改写为新场景。

全局关闭前置返回，不为观察创建 timer/listener/子进程/输出；实际请求的构建业务仍执行并返回真实退出结果。
suite 在自身交接账保存有效策略，关闭 collector 不等于 missing。模块关闭只停相应采样，保留必要生命周期。
策略 receipt 去重并有界；达到预算保留明确不完整状态，不能靠截断后的 off 子集宣称全部 disabled。

live writer 严格校验与 structural reader 分开。旧未知事件/字段继续可读，报告独立记录 unknown/retired，
显示有界白名单元数据，不改原件。自定义 fixture 点仅在明确 `allowCustomPoints`/compatibility 边界允许；
这个边界不能用于生产点避开严格校验。报告区分 disabled、retired、平台不可用与实际未采到，保留原 required。

## 定向验证与边界

共享 `performanceSdk.test.ts` 验证懒执行、隔离、配置优先级与 paired 终态；`performanceSdk.types.ts`
由 shared tsc 校验错事件/capability/字段/单位的 compile-time 负例。移动 adapter 测试用平台端口与 fake timers；
build driver 测试实际 Node 子进程退出/取消。handoff/window integration 覆盖独立进程、缺件重放和跨场景迟到归属。
原件回读只证明已冻结原件兼容，不代替 iOS/Android/macOS 平台包、完整 Forge/供应商内部不可见 API 验收。
未校准的跨进程时钟保留域与 null uncertainty，不发明校准精度。

### 本地数据库 worker 时钟

`WorkerThreadTransport` 与本地 `worker_threads` 用同一进程的 `process.hrtime.bigint()`
记录 dispatch、worker handler entry、response-ready 和 main receive。可选 RPC 时序字段
携带 PID 与十进制纳秒端点；消费侧要求同 PID、格式有效和四端点单调，不用挂钟对齐。
旧 worker、其他 PID、缺端点和倒序端点保留未知，不将负数钳成零作为有效样本。

`db.stages.delivery` 的范围是 **worker response-ready 至 main receive**，包含结果的
structured clone、入队与主线程调度；不是纯网络或纯 IPC 传输时间，也不能与这些内部
阶段再次相加。`workerWait` 是 dispatch 至 worker handler entry。`db.encode` 仍只提供
同步 postMessage 的 serialization-and-enqueue 边界，不冒充纯编码耗时；不为取得 bytes
而额外 JSON 序列化业务结果。真实 wire bytes 和纯 encode 仍缺公开端点。

该同进程时钟只适用于本地数据库线程，不能扩展到 renderer、独立引擎进程或远端。
连续采集关闭时，已有本地 OTel 诊断仍可请求同域端点，不因此打开连续采集或传输额外报告。

### 候选包联合验收的收件边界

`stream.owner-binding` 在生产持久化入口返回消息 ID 后、广播前绑定引擎回合与 renderer 消息，
此关联不是持久写入完成回执：
主进程记录同域的会话和消息 HMAC，回合身份只取真实 owner 快照，不使用当前窗口兜底。
它不保留消息正文或原始会话/消息 ID；同一持久消息去重，未知归属明确保留。
流式关联必须同时核对 owner、两个指纹、指纹域及原操作窗口，不能凭同进程或时间邻近匹配，
也不能把 renderer 时钟与 main 时钟直接相减。

`rejectionDiagnostics()` 保留最多 64 组已登记事件名和固定错误原因，以及溢出计数；
不保留拒绝值、未知事件名、未知属性名或异常文本。原 `diagnostics()` 计数接口保持兼容。
Desktop export 的 `sdkRejections` 和 `rendererDrain` 分别说明拒收与逐窗口排空回执，
不能把有拒收、超时或丢样的收件标成无损采集。

Recorder 以 64 条一批、单批等待持久化 ACK 的方式传送；队列同时受 4096 条和 4 MiB
序列化数据限制（原 256 × 16 KiB 的最坏载荷预算不变），超过限制仍保留丢样计数与范围。
新 writer 在打开文件并安装消息接收器后发送带自身 sinkId 的 ready；宿主必须等到匹配回执
才能把切窗返回成功并开始新窗口业务。就绪等待上限为 5 秒；之前的 router/recorder 缓冲仍受
上述双重限制，不扩容、不暂停产品后台工作。启动错误、退出或超时会终止本次创建的 recorder，
保留失败状态；kill 请求不等于 OS 已确认退出，失败 writer 不能返回 frozen=true。
export manifest 的 writerReadiness 保存实际同主进程单调时钟 waitMs 和开始/结算墙钟，
就绪等待属于采集入口 setup 成本，不冒充业务动作耗时，也不能从采集开销对照中删去。
关闭先排空已接收队列，再写 stop/fsync；2 秒内未确认冻结仍返回失败，不虚报已落盘。
窗口切换时的 router 缓冲同样受 4096 条 / 4 MiB 双重限制；fsync/export 期间的事件保留
原操作窗口归属，接入下一 writer 时只变更 captureWindowId。超限继续计入 transitionDropped。
Renderer 仅在实际状态监听器安装后发送 ready；主窗口必须登记，所有实际参与窗口都必须 ACK。
Renderer 的 64 条上限是单个 IPC 包的边界，满批立即发送，1 秒定时器只排空不足一批的尾部；
不能把包大小当成每秒采样配额。发送异常仍累计实际丢失条数，不能吞掉失败或扩大内存队列。
停止通知先调用真实观察器的排空回调，再移除监听器；若该观察器出现发送失败，控制屏障拒绝 ACK，
即使最后一次心跳来不及上报，也不能标记排空成功。普通业务采集和页面销毁仍隔离发送异常。
专用 preload 未安装观察器的辅助窗口计入 rendererCoverage.unregisteredWindows，不能宣称已采集；
失去已登记窗口或 flush 回调异常仍使冻结回执不完整。

生产默认滚动留存仍为 2 MiB × 4。套件可在已授权磁盘 `request.json` 中显式设置
`retention: {"maxBytes":2097152,"slots":8}`；启动及后续窗口都记录实际配置和来源。
只接受整数 maxBytes 256 KiB–4 MiB、slots 2–16、乘积不超过 32 MiB；非法请求拒绝，
不截断或钳制。Renderer 仍只传已登记窗口 ID，不能指定尺寸或路径。
有限留存到期/淘汰与 writer/drop 账继续保留；扩大单窗留存不能替代总交付预算、冻结和完整性检查。

### 终止尾窗与采集器成本的范围

资源采集默认 30 秒周期不变。每个授权窗口在 router attach 后立即调用一次真实
`app.getAppMetrics()` 建立基线，在 renderer 排空后、`collection.stop` 与 detach 前
同步调用一次记录终点；这两次边界采样的成本沿用 `collectorSampleCost` 账。startup
复用采集器启动时的首次采样，不重复建立基线。CPU 差值仍要求相同运行、构建、场景、
窗口和 PID 创建时间，使用实测墙钟间隔；首次采样、PID 重用或缺失计数仍为 null。
最终 close 排空 renderer 后采集终点，随即停止资源 producer 并冻结当前 recorder；
stop 仅清理定时器，不额外尾采，重复 freeze/close 不重复采样。每次异步
close/export 后重新检查 router；仍有晚到回调时最多打开四个 host tail 窗口，
8 秒是继续打开尾窗的准入截止时间，并不是文件系统调用的强制终止时间。
既有每次 recorder close 的 2 秒确认、router 4096 条 / 4 MiB 上限保留。
先前 export 失败不会被后续成功掩盖；未排空、丢样或封存失败继续留存 partial。
最后无待写数据的检查与关闭 sink 之间不再 await；该边界是采集截止，不宣称未来
产品事件不再发生。只排除本模块实际创建的 recorder 子进程退出，避免关闭观测器
本身又无限创建观测器；`observerLifecycle` 单独计数，不过滤任意产品 PID。

`resolveProcessBirth(pid)` 仅等待下一次已有 Windows OS 批量采样，不为每次 spawn
发起新查询，也不返回旧缓存。最多 256 个等待，40 秒内没有新鲜回执或 close 即
返回 null。CreationDate ticks 用 BigInt 精确转 Unix 毫秒，精度为 1 ms；sampled
时间来自实际 OS scan 回调结束。引擎侧仍须核 PID、spawn 时间范围和进程存活。

`observerAccounting` 按 run/build/sink 验证最终 stop/fsync 回执和全部成员 hash，
同 sink 副本去重、冲突排除；收到的逻辑 JSON 字节、writer 字节、留存/淘汰字节、
export 读取/写入字节各自列账，不能相加成一份 `observerBytes`。部分尾行的实际
读取字节包含被截去的部分，写入字节只计完整已复制成员。export 自身 manifest
不包含在该阶段计数。recorder CPU 是专用 recorder 进程 CPU，不含 OS 查询
子进程，也不是主进程、renderer 或整条观测链 CPU。物理 IPC/device 字节与共享
进程内观测器独占 CPU 仍无可用端点，`wholeObserverCostComplete` 保持 false。
读取侧另计自身 CPU/I/O，避免用应用 CPU 或周期累计快照替代观测成本。

`samplerIntervals` 分别保存 main JS、OS process、Electron appMetrics、recorder
heartbeat 的实测相邻采样间隔、subject 和原时钟/窗口，首样 null 保留；不存在
一个可将它们混合或相加的全局采样间隔。

### 参数边界及精确增量计数

D11 `chunkCount` 来自非空 Node HTTP data Buffer；`textDeltaCount` 是非空文本
到达 UI ingress，两者不等价。`flushCount` 在 store dispatch 完成后记录，
`commitCount` 是一次实际 parse 的首个 Markdown commit，不能推断物理显示。
`incrementCounts` 只聚合这四类显式 count measurement，以真实 producer、原
operationWindow、sequence 及 run/build/process/clock 精确去重。capture 窗改变
不制造新事件；值/owner 冲突令结果不完整。256 个磁盘分区只是寻址桶，仍比较
完整身份；每桶内存和输出 scope 至多 4096，写入/重读各至多 64 MiB。超额不淘汰
去重表再重计，而是明确 omitted/partial。总数仅描述已留存的唯一事件，不能据此
宣称没有原件淘汰、producer gap 或丢样；样本表中的 samples 仍是物理记录出现次数。
直接 scanner 无磁盘输出时最多保留 4096 条待去重记录，超额同样明确缺测。

D07 原生 accepted 至首次 closed、唯一 tool-use ID 数属于绑定 native receipt，
不是全任务/队列总耗时或工具总量，terminal-only/无 ID/有界表溢出保持 null。
D09 request-total cache-read/write 不分摊到 segment；segment cachedTokens 仍
明确不可见。D10 thinking-start/end 到达间隔属于 runtime 单时钟观察，不是 provider
内部 reasoningDuration。D06 planned backoff 不是实际休眠时间。上述相关值会显示
在独立 related 账，不能靠改名满足不同边界的 required 字段；旧原件不随新代码升级。

新增 producer 的 fixture/生产入口定向验证与真实候选实采分开。Windows 之外的
macOS native setters、移动端和供应商未公开内部端点继续保留平台/接口限制。

### 请求关联与取消验证条件

本机发送入口在 handoff 等包装之前捕获原始文本 hash，再记录准备完成的文本 hash。
只用本机 Symbol 传递证明，Session 校验 owner 和准备后内容后才绑定真实 operation/attempt；
Claude 成功加入 SDK 输入队列后记录实际文本及输入 UUID 的 hash。没有有效来源证明时
sourceInputSha256 为 null，并给出固定缺测原因；不能把包装后的内容冒充原始输入。
原生 reader 仍检查 SDK session、精确请求 hash/UUID、时间窗和回答父链，不用后缀匹配。

取消驱动的默认首段可见条件保持不变。显式 `owned-tool-wait-v1` 额外要求本次工具
和等待 helper 确实启动、身份正确且仍运行。`sdk-input-accepted-active-v1` 是独立的
“SDK 已接收输入、尚无终态时取消”补充条件，不要求模型输出或调用工具；必须标明
supplementaryScope，不能作为首段可见后取消的验收或性能基线。两者都正常点击可见且
可用的 Stop，条件未达到时不点击；原 marker/native 判据和原失败账不因补充条件放宽。
实际取消动作、SDK 原生终态、产品归一化和 UI 观测各自记账。测试 helper 的启动、关闭、
撤销回执只登记实际存在并通过固定身份/schema 校验的文件，缺失不得补造。


### 分量成本账与新版产品发送边界（2026-12-01）

`collection.json.observerCostLedger` 使用 `observer-cost-ledger-v1`，每个 component
独立声明 stage、metric、unit、source、scope、status、missingReason 和原件 locator。
recorder 最终 CPU/字节回执按 run/build/sink 去重；冲突回执不转为零，也不纳入有效和。
旧 `observerAccounting.totals` 为兼容保留，只有已验证子集，没有有效 sink 时的零不表示
实测为零；新消费者应检查 components 和 knownRecorderStagesComplete。

扫描器现在分别计 JSONL、collector manifest、accounting 验证、continuity 验证与磁盘
分区的真实 API 读取/写入字节，同一文件被两个必要阶段读取两次就计两次；不是物理磁盘
流量。`observer.bytesRead` 保留旧的 raw-only 定义，新增 `observer.io` 是各阶段成本。
`observer.cpuUs` 计时延伸至 continuity 完成，明确来源是共享 Node 进程的
`process.cpuUsage` 差值，包含该区间并行工作；不是观测器独占 CPU。没有新增 OS probe。

报告直接复用实际写出的 JSON/HTML 字节计算长度/hash，不为测量再次序列化全量数据。
`collection-cost.json` 独立记录这两份文件的字节/hash及 render/hash/write 阶段 wall/共享
进程 CPU；它明确排除自身，防止自观测递归。`collection.costReceipt` 指向该收据。
这些成本不能将全链 observerBytes/observerCpu 标完整；物理 IPC/磁盘、OS 查询子进程
CPU、共享 main/renderer 观测独占 CPU 继续显式未知。samplerIntervals 保留真实 sampler、
subject、producer、sink、时钟和窗口，各自首样 null，不用配置周期或全局间隔替代。

用户已批准 D07 的新 `product-turn-v1`：`turn.product-summary.duration` 为本次真实
Session.send 入口到首次产品终态；`enqueueToTerminalDuration` 另外保存经同进程可信
队列来源证明的 enqueue 到同终态，缺 enqueue 证明为 null，不能回退到 send 时间。
两者都不是全任务生命周期。报告仅接受同记录 version/boundary/endBoundary 与端点一致的
时长。`toolCount` 仅计本次 send 的实际执行唯一工具 ID，必须 complete execution coverage；
模型 tool_use 意图、未证明执行、身份缺失和有界表溢出不补为已执行。未派发/派发失败有自己的
endBoundary，不能满足产品终态 required。旧 native accepted/closed 原件仍按原定义显示，
不会因新代码成为产品发送数据。

D05 `postMessageSyncMs` 按 `direction=request|response` 分列，只紧包真实 postMessage
调用，不含 envelope 构造。response 的 `structuredCloneAndEnqueue` 为旧兼容字段，不能
与新字段重复求和。Node MessagePort 的 postMessage 返回 void，不公开实际 serializer
buffer 或纯 encoder 子区间；另调 `v8.serialize` 是重做一次序列化，不能当真实 wire bytes。
因此新耗时只是 clone+enqueue 同步区间，继续作为 pure encode required 的 related 观察。

`CINDY_PERFORMANCE_RENDERER_HEAP_PROBE=1` 是显式诊断开关，默认关闭，仍受 D01 和
`desktop.renderer` 总策略约束。suite 启动 request 记录 rendererHeapProbeRequested，独立
helper 只转发与请求一致的开关；可信主窗 ready 后可采样，30 秒周期、1 秒 deadline、单个
未结束 native command 上限，切窗不停止，最终 close 在冻结前同步取消。启动 manifest 记录
requested/enabled。仅 `Runtime.getHeapUsage` 的目标 isolate CppHeap brief used bytes
以 `renderer.heap-probe/embedderHeapUsedSize` 保存；零/缺字段/身份不稳/被占用等保持 null。
它不是全部 Blink/Oilpan 内存，原 oilpan required 仍未满足，只列相关数据。该探针不接管
他人的 debugger session，不采正文、对象图、trace 或路径。生产入口回归不等于候选实采。

## 报告指标口径 v2（2026-12-01）

`report-expectations.json` 是采集期望的唯一权威，`reportPolicy.version` 为
`metric-policy-v2-20261201`。这不是新的 wire 版本，也不重写历史原件或业务结果。
原 66 个定义全部保留，10 个旧定义不再必填：5 个标为 `deprecated-replaced`，
5 个标为 `optional-deferred`，均有原因及 replacement refs。新增 6 个正式报告定义
对应 5 组指标，合计 **72 个定义、62 个声明必填、10 个非必填**。
声明数、适用定义数、组件实例数、实际采到数是不同的账，不可声称 62 项全部实采。
E3/SSH 的场景可选政策由 suite 管理，不属于这 72 个字段定义。

| 新组 | 正式定义与单位 | 验收边界 |
| --- | --- | --- |
| 目标 isolate CppHeap | `D01:targetIsolateCppHeapBytes` / bytes | 仅 `renderer.heap-probe.embedderHeapUsedSize`，原条 target 身份及 `cdp-isolate-cppgc-brief-not-all-blink-memory` 边界；不是 renderer 全部 Blink/Oilpan |
| postMessage 同步调用 | `D05:postMessageRequestSyncMs`、`postMessageResponseSyncMs` / ms | 严格 direction=request/response；实际调用包含 clone/enqueue，不含 envelope 构造；不是 pure encode，不把 response 兼容字段再次求和 |
| 分组件 CPU | `D15:componentCpu` / us | 唯一 sink 的 recorder user/system；scanner、render/write 的共享进程区间；执行 build wrapper 时还有独立 build-observer。各组件分别列出，不求全链 CPU |
| 分阶段字节 | `D15:stageBytes` / bytes | ingress、written、retained、evicted、export 读写、scanner 每个 IO 阶段、JSON/HTML 输出分别记录；同一 payload 可跨阶段出现，禁止相加成总体成本 |
| 分 sampler 实际间隔 | `D15:samplerActualIntervals` / ms | main-js、external-process、appMetrics resource.sample、heartbeat 各自 producer/subject/clock/sink/window；首样 null 保留，不能用配置间隔代替 |

whole Oilpan、pure encode、whole observerCpu、whole observerBytes、global sampleInterval
旧定义为 `deprecated-replaced`，旧观测不会因新定义同名自动升级。
D05 native wire bytes、D11 physical visibility、D09 segment cachedTokens、D06 actual backoff、
D10 provider-internal reasoning duration 为 `optional-deferred`。请求总 cache-read、计划退避、
DOM 提交和 provider 事件到达区间仍只作为各自边界的 related 观察，不满足旧原定义。
Node MessagePort 的 `postMessage` 返回 void，不提供 native serializer 字节或纯编码子区间；
额外调用 `v8.serialize` 是另一次序列化，不能替代实际 wire。

每项输出 `acceptanceStatus` 和 `requiredSatisfied`：`collected=true` 只证明至少有一个
合法分量，不能代表全部适用实例完整。缺适用必填项为 incomplete，缺适用性证据为
applicability-unknown，明确关闭为 not-applicable。CppHeap 必须有同 run/build 窗口的
host manifest：未请求/关闭不失败；API 明确 unsupported-field 不伪造数值；zero-ambiguous、
命令错误、超时、缺目标身份仍明确缺测/错误，不能用 unsupported 总豁免。
非必填缺失不失败，已执行错误保留 optional-error 与计数，原业务失败不会消失。

D15 从既有严格组件账取值，不制造 SDK 点。final recorder 账按 run/build/sink 去重，
任何冲突、缺件、遗漏继续不完整。CPU 归属明确区分 dedicated recorder（不含 OS 查询子进程）
和 shared-process interval（不等于独占观测 CPU）。物理磁盘/IPC、未隔离 main/renderer CPU
及 whole-chain 总体仍 unknown。部分作用域数值为零须来自实际计数，不能从空集合推零。

输出自计量采用原有 `collection-cost.json` 侧车，排除它自身，不重写 collection.json。
collection.json 的输出阶段显示 pending-output-receipt，最终
`collection-cost.json.metricPolicyValidation` 具有该批实际 JSON/HTML 字节与 SHA256。
消费者使用 `readMetricPolicyValidation({out,runId})` 核验原字节 hash 后重算最终判据；
侧车缺失、错 run 或文件变化均不可接受。该验收只判指标要求，不替代业务、关闭、
身份、采集完整性门禁。构建 run 与 runtime run 永远分别派生和记账。

采样机会附加约束：报告器保留有界（默认 4096 个 unique sampler event）精确原始事件账，
包含没有 interval 字段的首个 OS 观测。subject 使用原 `PID:birth`（external 为原 ticks，
appMetrics 为原 startTimeUnixMs）并与同条 pid/birth 校验，不用 collector 身份替代。
至少两个同 source/sampler/producer/subject/clock/window 端点加实际 interval 才满足要求。
仅在封存、原件 hash/producer ranges 完整、无 drop/eviction/aggregation omission，且完整
subject 测次账证明只有首样时，记 `not-applicable/insufficient-sampling-opportunity`，
保留 null 与首样 locator，绝不计 satisfied。仅 `first-sample` 文本或含糊的 clock-error 原因
不能单独豁免；计数预算溢出或身份不明继续 incomplete。

`instanceRequirement` 明确区别：只有新增 6 个定义采用
`all-applicable-new-scope-instances`；其余 56 个旧必填沿
`legacy-any-exact-equivalent-sample` 原采集定义，不额外要求每个可选来源同时暴露同一字段。
旧字段所有来源的缺测、错误仍显示，相关近似值仍不能冒充精确等价 sample；指标验收与
raw schema/loss/aggregation/执行错误等独立硬门不能互相替代。
