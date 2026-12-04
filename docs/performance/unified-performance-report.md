# Cindy 统一性能报告

## 人工阈值表同步

维护者保管的 `Performance Metric Threshold Settings.xlsx` 是人工编辑阈值的入口。字段 ID、组名和单位来自报告 catalog，起止事件来自采集位置索引。变更这些内容时，关闭 Excel 中的工作簿，从仓库根目录在有桌面 Excel 的 Windows 上执行以下命令（PowerShell 7、Node）。将路径替换为实际工作簿路径。

```powershell
$book = 'D:/reports/Performance Metric Threshold Settings.xlsx'
$sync = 'apps/desktop/scripts/performance-benchmark/sync-threshold-workbook.ps1'
pwsh -NoProfile -File $sync -Workbook $book
pwsh -NoProfile -File $sync -Workbook $book -Apply
```

第一条只读检查退出码为 0 表示一致，2 表示有待同步差异。第二条按 ID 更新名称、范围和单位，为新 ID 追加空阈值行，保留现有行的比较符、目标值、条件及同一字段的多条规则；写入前保留备份。删除或改名的 ID 由维护者先核对、归档再处理。已有目标的行若改变了说明或单位，请先复核目标和单位，手工调整所需数值，再以 `-Apply -ReviewedDefinitions` 同步。修改采集器、统计方法或定义版本但表内文字未变时，也须人工复核可比性。

当前触发方式是指标变更时由维护者运行；工作簿保存在仓库外，GitHub Actions 无法直接访问。表中建议值须经审核并映射至具体报告序列和条件，机器判定沿用下文的 `--targets` 规则。

## 用户等待与控制归属

`comparison.json` 的 `waitAnalysis` 与 HTML、Markdown 使用同一解释。每条记录列出测量范围、控制归属、场景、证据 SHA 与 JSON 指针。先看同输入的提交到终态，随后按收据看接纳等待、真实队列驻留、任务根和宿主阶段并集。工具调用单列客户端 SDK、传输往返、冷启动和子工具处理。引擎列仅标识路径。控制代码或改变并发、连接复用策略的能力，无法直接折算为独占毫秒；本报告不从嵌套区间求和、相减或推算缺陷。用户终态和可见渲染是不同终点。

以 `--baseline inputs.json --out 新目录` 回放。批次工具原件保留 plan、batch、父 report 及 measured 目录，输入清单包含 sceneId 和 SHA；B3 清单与其绑定的原报告放在同一目录。旧统一 JSON 可作输入，旧证据缺新增边界时保持缺数。B3 的 `waitBounds` 可携带已核验区间；旧版 observationDetails 的合法区间也可读取，精确标量仍空。



在仓库根目录用 Node 运行。最短示例从随仓的合成数据生成可离线打开的页面；输出目录放在仓库外。

```sh
node apps/desktop/scripts/performance-benchmark/unified-report.mjs --baseline docs/performance/examples/unified-baseline.json --out ../cindy-performance-example-report
```

该例含三个 F2 标量录制、两个流式条件组，以及 Pi、Codex、Claude 各三个文件长度曲线，
用于演示分组、聚合、筛选和离线回读。全部身份、哈希、指针和数值均为人工构造，
不对应真实原件，不是 Cindy 性能基线或验收证据。实际历史报告和原始数据须从仓库外传入。

## 生成完整历史示例

如果本机保留了 2026-11-23 至 24 日的集中证据，传入包含 `cindy-performance-benchmark` 和 `cindy-otel` 的目录。该命令只读文件；F2 的桌面与 OTel 原件按索引中的 SHA-256 逐一复核。

```sh
# 历史 Linux 原件位于其他目录时，通过 CINDY_PERF_LINUX_REPORT 指定其路径。
node apps/desktop/scripts/performance-benchmark/report-example.mjs ../../outputs full-history-report
```

当前配方读取 96 份主输入，输出 159 条测量序列，含 A–I 的 39 项局部读数。E3 缺少原生压缩后重建的成对边界。各项已测和仍缺的子指标见 JSON 的 `coverage`。C2 按输入字节档引用 C4 的准备时延，B2 引用 G2 的批次年龄；引用共享证据时，机器序列和录制数只记一次。

完整示例是多个既有专项的基线集合，各条目保留自己的构建身份。未知版本、机器和冷暖状态仍为未知。Linux 记录属于采样器自有 Node 进程的功能验证。macOS 在本批没有真机样本。正式重复采样、隐藏开发窗口、浏览器夹具、功能探针和真实本地任务的覆盖边界可按 adapter、scope 与 evidence 核对。

## 版本比较与 CI

### 单版本健康检查

只传 `--baseline` 即可看当前基线集合的绝对目标状态，版本退化显示“未评估”。传入候选文件时，首页健康面板仅统计候选侧；仅在基线出现的序列记入当前缺数。面板中的超标、达标、未校准和证据不足按当前侧有读数的序列计数，缺数按子指标另列。同一大项有局部读数只计入覆盖。

长历史页面的关注点是路由到首段 DOM，输入探针使用可信按键到编辑器 DOM 的区间。H5 按输出大小和进程分开：peak 取加载阶段、清除前的工作集最大值；recovery 取清除后至少 3 秒至回落窗口末的工作集中位数。每个窗口先在单次录制内汇总，再取独立录制间的中位数。回落窗口可能高于先前峰值。若只有峰值，没有同条件的回落读数，面板标出缺失。

**使用团队确认的预算**。先生成无目标报告，选中 `series` 内一个明确的负载、进程、场景与平台，复核单位和起止，再将该序列的 `id`、`adapter`、`conditions` 复制到目标数组的一项。设置 `definitionVersion`、`protocol`（本版均为 1）、`bound`（max 或 min）、`value`（已确认的预算）及 `calibrationSha256`（对应校准依据文件的 SHA-256）。同一 ID 的不同场景须分别匹配。该哈希供追溯，团队审批由预算维护者负责。历史读数与举例数字均不自动成为预算。

```sh
node apps/desktop/scripts/performance-benchmark/unified-report.mjs --baseline base-inputs.json --targets targets.json --out health-report
```

缺少已匹配目标时显示未校准。匹配后仍需同一构建、完整实验条件和至少三份合格独立录制；不足时保留读数并显示证据不足。首页及 CI 列出超标场景、当前值、门限、录制数与证据编号。HTML 健康面板覆盖整个当前侧；下方平台、引擎筛选只作用于指标矩阵。机器可从 `comparison.json.health` 定位重点行，从 `anomalies.json.health.exceptions` 读取绝对目标异常。

```sh
node apps/desktop/scripts/performance-benchmark/unified-report.mjs --baseline base-inputs.json --candidate next-inputs.json --out comparison-builds
node apps/desktop/scripts/performance-benchmark/unified-report.mjs --baseline base-inputs.json --candidate next-inputs.json --markdown-only ci-summary.md
```

两组均可重复传文件。可直接使用已生成的 comparison.json 作为输入，有候选组的制品会选择其候选快照。输出目录／单独摘要使用新路径。CLI 失败返回非零，描述性差异保存在制品，由 CI 调用者决定门禁。

| 制品 | 如何使用 |
| --- | --- |
| comparison.html | 离线筛选平台、引擎和逐行展开证据。通过“核对原始 JSON”选择本地文件后，匹配哈希的收据可打开该原件。 |
| comparison.json | 含协议版本、40 项定义、子指标、平台／构建条件、覆盖、观测、比较、目标状态、输入哈希和证据索引。 |
| anomalies.json | 只读变化和限制。evidence 的数字键与 finding 引用对应，SHA-256 与 JSON Pointer 指向本地源。 |
| comparison.md | 供 CI 展示退化、覆盖和不可比数量。 |
| source-locations.json | 完整历史示例额外提供此表，将 96 份主输入的 SHA-256 映射到相对于证据根目录的原件路径。 |

原始 Desktop 报告、独立 OTLP、浏览器／资源 summary 和专项收据都可直接输入。summary-v1 继续使用现有摘要器的质量门禁、分布与进程口径。新入口与旧 compare.mjs 能并存。适配器使用固定字段白名单；通用标签及机器标识匿名化，原始任务正文、命令行、绝对路径和凭据留在原件。

### 按本轮选择输出报告

`cindy-report-inputs` v1 可带可选字段 `selection`。示例选中 B2，场景同时服务 B2、G2：

```json
{"kind":"cindy-report-inputs","protocolVersion":1,"selection":{"runId":"example-run","requested":["B2"],"scenarios":[{"id":"stream","status":"partial","metrics":["B2","G2"]}]},"sources":[]}
```

`requested` 填选择器展开后的大项 ID。执行器提供场景状态，报告独立按数值证据计算覆盖。无原件时可传空 sources；没有选中的组列入 unselected，只有选中组及其声明的跨组引用进入观测、矩阵和缺数计算。例中 B2 可展示 G2 的两条延迟引用，独立选择 B2 和 G2 也只存一份观测。选测制品携带 selection、按侧保存的 selections、当前侧 currentCoverage 和跨组 referenceDefinitions。双版本时，候选选择决定本轮展示范围，基线保留自身原始范围限制。同侧多清单须描述同一次相同选择；不同轮次用不同报告。省略 selection 时保持全指标行为。运行 ID、场景 ID 和状态使用匿名标识，可用字母数字、点、冒号、下划线及短横线。

### 同条件清单

选测清单可另附 `selection.execution`。其中 `executed` 保存实际执行的场景 ID，每个 ID 必须出现在同一清单的 scenarios 中且只出现一次。`metrics` 对 catalog 的 40 个大项各给一条 `{id,status}`，状态可取 measured、partial、failed、blocked、unmeasured 或 unselected。requested 内的项必须是前五种状态，其余项必须为 unselected。报告原样保留执行账，并在 `comparison.json.executionSummary`、离线页面和 CI 摘要分别给出场景数与六类大项计数。旧清单省略 execution 即可；报告不据局部读数推算执行结果。

多个来源可放在同一个清单，file 相对于清单目录。可选 sha256 将条目绑定至原始字节。manifest 只填写采集时有凭据的条件。下面展示字段结构，占位值需要替换成该次实验的实际信息。

```json
{
  "kind": "cindy-report-inputs",
  "protocolVersion": 1,
  "sources": [{
    "file": "run-1/summary.json",
    "protocolVersion": 1,
    "definitionVersion": 1,
    "manifest": {
      "scenario": "long-scroll", "workloadId": "workload-v1",
      "scope": "fixture-renderer", "engine": "shared", "cacheState": "warm",
      "platform": "win32", "arch": "x64", "runtimeVersion": "runtime-version",
      "hardwareId": "anonymous-machine", "viewport": {"width": 1000, "height": 700},
      "mode": "headless-fixture", "buildType": "packaged", "revision": "revision-id",
      "dirtyFingerprint": "clean"
    }
  }]
}
```

dirtyFingerprint 接受经确认的 clean 或脏构建 SHA-256。无视口的实验可显式声明 viewport 为 inapplicable。适配器优先使用原件可识别的条件。原件与清单的工作量必须属于同一测量。缺平台／架构、运行时、硬件、场景、负载、缓存、引擎、范围、录制模式、视口、构建类型、修订或构建指纹时，只保留描述性数值。不同协议或指标语义版本、同组混用构建、同版本自比较、重叠录制和不足三份独立录制均有单独原因。未知输入格式在 inputs 留有条目。

### 数值与目标

- 分布先在每份录制内计算，再比较录制中位数的中位数。另保留每录制 p95 的中位数及各录制最大值。流式批次 p95 沿用专项的线性插值；通用分布沿用既有分布函数的 nearest-rank p95。专项起止可能相互包含，例如 Reader 位于 Main IPC 内，禁止将它们相加。
- 版本提示同时要求 20% 相对变化和单位绝对差。默认绝对差为 5 ms、10 MiB、5 个 CPU 百分点、1 Hz、4 KiB 或 0.05 s。失败率使用 1 个百分点。中位数／p95 的提示独立。零或负基线保留绝对差，相对差为空。门槛用于描述变化，不提供统计显著性或因果归因。
- 失败、超时各自保留分子和尝试分母，汇总按分子和／分母和。0 次尝试的比率为空。增长曲线保留轮序或提交条数，同网格逐点比较；网格不同保留不可比原因。压缩与文件格式可改变大小，文件长度不判越小越好。
- 绝对目标默认 uncalibrated。经同条件校准后，传入 `--targets targets.json`。文件是数组，每项含 id、adapter、protocol、definitionVersion、conditions、calibrationSha256、bound（max 或 min）及数值 value。conditions 复制同批 comparison.json 中相应序列的条件，匹配时排除 revision 和 build，保留 buildType。标量目标比较使用当前组至少三份合格独立录制。缺证据标为 insufficient-evidence。曲线需有独立的标量目标定义才能做达标判定。

## 定向验证

```sh
node --test apps/desktop/scripts/performance-benchmark/unified-report.test.mjs apps/desktop/scripts/performance-benchmark/comparison.test.mjs
```

设置 CINDY_REPORT_BROWSER 为本机 Chromium 可执行文件并运行同目录的 report-browser.test.mjs，可在离线上下文验证 Light／Dark、平台引擎筛选与原件哈希下钻。全指标定义与实际采集范围分别见 [指标路线图](performance-metric-roadmap.md)及[引擎矩阵](engine-coverage-matrix.md)。

同一 Main 录制、唯一父子跨度且时间嵌套时，`B3.beforeEnqueue` 取登记至入队，`B3.afterDequeue` 取出队至接纳。两端与驻留均保留纳秒原始时钟，缺队列起止则两个阶段均未知。

E4.cycle 与 H1–H4.other 使用已验候选的定义版本 2。E4 只接纳同一 profile 前三次手动成功压缩，other 只接纳正面 Electron 原生类别；历史报告保留原定义版本，跨定义禁止速度比较。

诊断回放由 `pinned-diagnostic-input.mjs` 核验 plan、批次和原件哈希，`dev-specialist-proof.mjs` 核验同轮 UI 与录制。外层计量 profile 的内层 index=0 只在对应诊断协议证明身份时接纳；热身和缺边界仍为空。独立 suite 原账保留初次投影状态，离线回放只补证据。
