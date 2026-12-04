# Cindy 统一性能跑测入口

### 无人值守批次

由统一注册表选择场景、执行条件和采集器。仓库根目录可执行下列 PowerShell 命令。三个收据参数分别指向候选构建、已授权的专用 Cindy 会话和同构建的匿名测试偏好。默认全量执行必需项；E3 原生重构和 I3 SSH 恢复仅在显式选择时执行。

```powershell
$suite = 'apps/desktop/scripts/performance-benchmark/suite.mjs'
node $suite run --package-build $candidate --test-profile $anonymous --account-profile $account --sso-flow retained --sso-org xd
```

保留配置启动后，脚本先读取应用返回的认证状态。直接进入的会话记为 `retained-session`，应用启动后自行恢复的会话记为 `session-restored-by-app`。指定 `--sso-flow retained` 后，已授权的专用配置也可通过应用的组织 SSO 入口重新认证，单独记为 `new-sso-on-retained-profile`。需要本人验证时，该批次记录受阻并释放所开进程，无人负责在窗口补点。全新配置的首次 SSO 仅适用于组织明确授权的非交互测试身份，并需显式使用 `--account-profile fresh --sso-flow unattended --sso-org ORG`。

账户操作通过实包模型菜单、发送及停止按钮执行。Pi 的模型路由来自原生助手记录。Claude Code、Codex 的路由来自可见的 Cindy 模型选项，另行核对原生助手记录、同引擎 UI 终态及单轮 OTel。产品将停止报告为失败时，保留真实结果并判该场景失败。匿名故障注入、组件测量、契约核验和真实账户回合分别保留原本条件。

`verify-account-chain` 选择 SQLite 和注册表内全部账户回合，接受同样的账户参数。测试结束后，`scene-results/index.html` 提供场景及字段的来源表。`run-facts.json`、`fields.json`、`evidence-check.json` 和原始回执仍可独立核对。若按场景在另一批次复测，可保留两次原件并生成汇总。

```powershell
node $suite results --out $newReportDirectory $fullRun $retest
```

报告 catalog 当前为 40 组、103 个字段。共用队列跨度由 Desktop 原录制读取；Pi 工具客户端与三条路径的子工具读数从保留的测量启动批次回放，适配先核对 plan、输入 SHA 和角色。报告入口详见[用户等待与控制归属](unified-performance-report.md)。本次回放无需重新执行套件。

在仓库根目录运行。Node 和工作区依赖沿用对应专项的版本。以下 PowerShell 命令先跑独立 SQLite 生产读取路径。省略 `--out` 时每轮自动在现有性能证据根下创建独立 UUID 目录。

```powershell
$suite = 'apps/desktop/scripts/performance-benchmark/suite.mjs'
node $suite run --metrics F2 --scenes sqlite-page
node $suite run --metrics F1,F2,F4 --scenes sqlite-page,sqlite-write
```

F2 的 1800 行合成 SQLite 测量覆盖页读取、查询、解码和结果序列化。报告分别记录复用连接与重新打开只读连接的样本。F1 与 F4 共享一次 SQLite 写入场景。F4 在这里覆盖数据库、WAL 和 SHM 文件长度，引擎原生历史文件使用单独场景。

## 选择与依赖

2026-12-01 起，新计划使用 `suite-required-v2`。目录仍保留 40 组、103 个字段；默认选择 38 组，E3 内部上下文重建与 I3 SSH 断线恢复是非必填能力。可通过 `--scenes native-reconstruction,ssh-recovery` 或显式选择相应指标／类别来执行；原有候选端点、专用 SSH 环境与身份检查仍适用。可选缺值或前置受阻不阻塞必填验收，也不记作已采集。

`run.json` 的 `status`、`executionExitCode` 保留全部已选场景的实际执行结局；`acceptance` 单列必填场景与指标的结论。只选择可选项时，必填结论为 `not-applicable`、`passed:null`，不宣称通过。新计划的进程 `exitCode` 在仅有可选缺测时为 0；实际执行失败仍为 1，必填不完整为 2。清理失败、驱动漂移、原件冲突及报告错误不会因非必填而豁免。合并到同一账户物理操作的普通必填请求仍保留其必填性。

旧设计与旧回放没有此版本字段时继续使用 `legacy-all-selected-v1`，不重写旧状态。新政策离线派生必须另建目录并列出原 run 的状态与哈希。A–I 套件验收和 D01–D15 参数报告的定义数量是两套范围，不相加成已采参数总数。

```powershell
node $suite list
node $suite dry-run
node $suite dry-run --metrics A1,B1,F2
node $suite dry-run --category F
node $suite dry-run --scenes S5
node $suite dry-run --metrics B1 --scenes package-reply --package apps/desktop/out/Cindy-win32-x64
```

正本为同目录 `report-catalog.mjs` 的 40 组。指标 ID 与类别取并集，场景筛选与该集合取交集。场景可以传 S1–S6 或注册表的具体 ID。含未知符号、空字段或无匹配项时返回错误。输出 `requested`、`unselected` 及每个场景的指标、范围、依赖和入口。一次选测只调度命中的唯一场景。冷启动、新实例惰性加载、独立登录窗口、短负载与 30 分钟长稳分开运行。

使用同一组候选与账户参数运行 `list` 可以列出默认的 53 个物理场景。将其中一个 ID 传给 `--physical-scene`，会保留全量计划为它合并的操作与指标，在新批次单独执行。例如：

```powershell
$suiteArgs = @('--package-build', $candidate, '--test-profile', $anonymous, '--account-profile', $account, '--sso-flow', 'retained', '--sso-org', 'xd')
node $suite list @suiteArgs
node $suite run @suiteArgs --physical-scene package-reply
```

单项的执行结论在 `run.json` 的 `scenarios[0]`。其中 `observed` 是有来源的字段，`eligibleObserved` 是符合该指标计量条件的字段。某组指标由多个场景共同贡献时，单项批次可能返回 2。两个契约场景单独交付经哈希核对的检查报告。全量验收使用一次新建完整批次的结果。

账户操作关联的本地 SDK、固定回复服务和 renderer 夹具随物理组串行执行。在 `preflight.json` 中查看该组的 `supplements`。每个专项在 `<物理组>/specialists/<专项>/` 保存自己的运行 ID、测量条件、原件和哈希。多个账户引擎共用的 renderer 最终布局只测一次。账户操作和本地专项保留各自的来源。字段是否满足登记来源和能否比较生产性能分别记录在 `registeredFields` 和 `eligibleObserved`。有正式暂缓依据的 H6 物理 I/O 及有原始采样证明未出现的 Electron other 角色列入 `exemptions`，字段页保留实际缺值状态。

`dry-run` 逐项解析选中场景共享的前置条件。包含账户场景时，预检与实际启动共用账户回执检查，核对专用目录、启动模式及 EXE/ASAR 身份。`run` 会在获取测量锁和创建运行账本之前拒绝不匹配的账户回执；更换候选包后必须重新通过真实启动生成对应回执。它可以读取包的字节并计算身份哈希。长稳计划给出 1800 秒活动和 30 秒回落，启动、构建、退出核验另计。单个专项在派发时继续校验实际版本、源码稳定性、清理、样本及身份。查看 `blockedReason` 可区分预检受阻和可尝试派发。

- `--out NEW_DIRECTORY` 要求新目录。若调用固定证据根的专项，请使用默认目录或在该根下指定新目录。
- `--sdk PATH` 指定 Pi SDK 0.85.1；Windows 默认探测当前用户的 npm 安装。C/D/E 复用 pinned batch 的单 family 模式，保留各自热身、三个计量 profile 与前后指纹。收录计量 profile 的原件。
- `--browser PATH` 指定本地 Chromium；`--hardware LABEL` 接受匿名标签。不同浏览器、硬件与场景的可比性由原报告判断。
- H1 登录页场景需专项交付仍在运行的独占 CN 登录页、`--login-precheck FILE` 和 `--login-created ISO`。执行器沿用其只读 PID 与创建时间核验。
- 真实候选包三条路径分别是 `package-startup`、`package-reply`、`package-history`。`--package DIRECTORY` 计算 EXE 与 app.asar 的 SHA-256。派发还需 `--package-build FILE` 提供本轮 `cindy-candidate-build-v1` 清单，绑定源文件表、官方 build-info、包内 cindy-source.json 以及同一目录的 EXE 与 asar。已有旧包无匹配收据时保留受阻。
- 单场景演练可用 `node $suite run --metrics F2 --scenes package-history --package $packageDir --package-build $buildInfo`。每轮使用独立 profile 与 SDK home。启动器检查 Windows 主进程映像、创建时间、标记和独占 profile 中的调试端口，UI 驱动复核实际进程和包内页面。主调记录 `launch.json`、`ui/receipt.json` 与 `cleanup.json`。DOM、前台和实际屏幕由专项原件各自界定。固定回复还需核对服务来源及同轮身份。

## 执行和解读

正式窗口开放后，在仓库根运行 `node $suite run` 可串行调度默认集合，包括长稳。实际窗口和正式样本由总调度协调。个别场景失败会落本轮账本和专项原件，随后继续独立项。每次重跑使用新目录。未指定候选包时，包场景的阻塞不会妨碍 SQLite 等独立项。

| 制品 | 内容 |
| --- | --- |
| `run.json` | 本轮 runId、各场景状态、实际执行、来源、样本 ID、缺失子项及 40 组分类。按场景原子更新。 |
| `inputs.json` | 本轮统一报告输入。每份入选来源绑定相对路径、SHA-256、runId、场景和样本身份。构建信息只取该原件或同录制的 manifest。 |
| `report/comparison.html`、`comparison.json`、`comparison.md` | 同一选择范围的离线页面、机器结果及 CI 摘要。使用现有 unified-report，不会自动读取历史示例。 |
| 场景目录、日志、固定根专项目录 | 原始读数、退出原因或专项核验输出。固定根专项的原始目录记录在运行账中。 |

已测表示本次所选场景已收齐该大项的合格子指标；部分表示有读数且缺少完整边界或场景。另列失败、受阻、已派发但无适配读数、未选。共享原件中附带的其他指标不会扩大此次请求。真实包、dev/mock、本地假模型、离屏或 headless 夹具分别保留范围。版本比较、目标健康度与执行覆盖分别解释。

`legacy-all-selected-v1` 的退出码 0 要求所选场景全部完成且每个请求大项均已测。`suite-required-v2` 的 0 要求必填验收没有缺项且没有执行或安全错误；仅选可选项时也可为 0，须同时读 `acceptance.status`，不能把 `not-applicable` 当通过。退出码 1 表示参数、执行或报告失败，2 表示必填部分仍受阻或无完整读数。完整执行结局另看 `executionExitCode`；完整报告沿用 [统一报告契约](unified-performance-report.md)。

```powershell
node --test apps/desktop/scripts/performance-benchmark/suite.test.mjs
```

同一 Main 录制、唯一父子跨度且时间嵌套时，`B3.beforeEnqueue` 取登记至入队，`B3.afterDequeue` 取出队至接纳。两端与驻留均保留纳秒原始时钟，缺队列起止则两个阶段均未知。

集中运行可用同一新 UUID v4 传给 dry-run、run 的 `--run-id`，每次 run 仍须新输出目录。B3 前置 Main 取时移到已确认编辑器、填好消息且发送按钮可用之后。B1 前台元素记录另外保留 Element Timing 支持、匹配条数与 presentationTime 暴露状态。Electron other 仅接纳枚举中的原生类别；完整有效清单未见该类型时登记缺席。

诊断回放由 `pinned-diagnostic-input.mjs` 核验 plan、批次和原件哈希，`dev-specialist-proof.mjs` 核验同轮 UI 与录制。外层计量 profile 的内层 index=0 只在对应诊断协议证明身份时接纳；热身和缺边界仍为空。独立 suite 原账保留初次投影状态，离线回放只补证据。

## Windows 候选包单命令全量

在仓库根目录执行。指定已构建候选包的清单，执行器从清单解析包目录并校验源文件表、官方 build-info、包内 source resource、EXE 和 ASAR。省略指标和场景筛选会调度默认必需场景，包括长稳，排除可选 E3 和 I3。输入包为预构建时，运行耗时从本次预检算起。

```powershell
node apps/desktop/scripts/performance-benchmark/suite.mjs run --package-build "C:\perf\candidate\candidate-build.json" --test-profile "C:\perf\accepted\package-reply\launch.json"
```

普通用户与 Windows CI 可以把两个路径分别设为 `CINDY_PERF_CANDIDATE_BUILD` 和 `CINDY_PERF_TEST_PROFILE`，再调用 `node apps/desktop/scripts/performance-benchmark/suite.mjs run`。按完整执行组选测时，在相同的包、专用测试档案及账号参数后追加 `--physical-scenes claude-fork,codex-native-stdio`。只填一个物理 ID 即可单跑，省略此参数即运行默认集合。逻辑过滤仍可使用 `--metrics`、`--category`、`--scenes`。每个物理组在 `preflight.json` 中有自己的 `effectiveConfig`。例如 `codex-native-stdio` 默认保留 16 个 4 MiB 分片，`package-history` 默认保留 12 个 8 MiB 分片。采集子进程和窗口核对同一份配置。全量和子集共享这些定义；在相同候选包、测试档案及显式参数下，选择哪些相邻组不会改变本组参数。固定证据根中的独占锁包含发起 PID；若主机异常退出，先核对该 PID、进程创建时间及专项子进程，再处理遗留锁。与旧的独立专项运行器共享机器时仍需协调性能窗口。相邻的两个纯功能契约检查默认可同时执行；指定 `--contract-workers 1` 可逐个执行。计时、资源采样及账号交互场景在本机各自独占运行时段。

传入专用测试 profile 后，包内启动、历史、三引擎固定回复和终态默认各执行一个预热及三个独立测量窗口。每个窗口校验 PID 创建时间、profile 和退出收据，热身原件仅登记在运行账。准备过的冷启动复用对应窗口刚关闭的本机模式 profile。定向功能调试可传 `--package-sampling single`。入口 HTML 的包内独立采样表列出实际窗口数；字段具备重复样本后，仍须另外满足比较条件和阈值校准要求。

SSH 故障测试使用仓内 Pi 管理器客户端。目标仅由仓库外的 `CINDY_PERF_SSH_HOST` 或 `--ssh-host TEST_ALIAS` 提供。未指定时该场景受阻，单独运行 I3 的 `--preflight` 仅检查本地依赖。远端测试断开自建 SSH bridge，核对同一 Pi 进程的状态与事件账本，并回收该次临时目录。

`--test-profile` 指向经授权、同构建的专用本机模式基准 profile 的 B1 启动收据。脚本逐份校验成功收据、匿名本机模式切换、用户可见的条款确认记录、清理以及包身份。每场景新建 profile，仅原样恢复已核验的 `app-session.json` 与 `analytics-settings.json`，并将两份文件 SHA 写入启动收据。业务数据库和原录制均留在来源目录。驱动等待新实例的生产认证接口返回可进入的匿名本机模式。无此输入时走全新 profile，遇到条款页后记受阻。准备过的 profile 冷启动还需要同轮成功的固定回复收据。远程 SSH 断连只在通过 `--ssh-host` 指定已分配的专用测试主机时派发。

打开本轮目录的 `index.html` 查看实测场景、已记录终态、失败窗口、未测范围与证据差异。默认 `run` 和 `replay` 均生成此页。原来的字段页移至 `fields.html`，字段账 `fields.json` 和旧比较入口 `report/comparison.html` 仍由首页链接。

性能管家的本地入口是 `run-facts.json`。按 `scenarios[].windows`、`attempts[].stages` 及其 `source` 和 JSON Pointer 访问 `evidence[]` 引用的原件，文件路径相对该 JSON。操作与 HTTP 请求分别标明类型。预热与正式窗口分别统计。区间的两个端点均为毫秒，精确值未知时为 null。读者可按 `audit` 遍历身份差异、目录中未归属文件、缺件、校验冲突和跳过的范围。首次计算的哈希标作 `hashed`，与来源声明哈希吻合标作 `verified`。保留现有目录关系以支持离线下钻。

生成器核对本轮预检、执行账及清单，并独立列举本轮声明的场景和收据目录中的 JSON/JSONL。派生汇总、私有 profile 和运行环境目录排除在盘点外。目录中独有的记录保留定位，不能据此认定一次已归属的产品操作。缺少执行账记录的行为没有已知分母。UI 复核包支持 `runId/sources` 清单；文件名携带的原采集 ID 与清单归属分别保存。

```powershell
node apps/desktop/scripts/performance-benchmark/suite.mjs replay --from ORIGINAL_RUN --out NEW_DIRECTORY
node apps/desktop/scripts/performance-benchmark/suite-run-facts.mjs UI_REVIEW_DIRECTORY NEW_DIRECTORY
node apps/desktop/scripts/performance-benchmark/suite-run-facts.mjs --verify ORIGINAL_RUN NEW_DIRECTORY
```

`--verify` 从原件重建身份与绑定，再和已交付索引逐项核对。输出的 differences 是索引与复算结果的差异，issues 和 unattributed 描述采集证据本身的限制。套件回放沿用原执行结果的退出状态。全流程只读历史输入并生成本地文件。

### 新脚本的交付目录

普通脚本或使用 `@out` 的位置参数脚本，没有指定指标收据时，runner 将专用交付目录作为 `--out` 或 `@out` 传入。任意子目录、CSV、二进制和未知格式均可直接写入。已有脚本使用混合工作目录及 `receipts` 时，额外的测试产物写入子进程环境变量 `CINDY_SUITE_DELIVERY_DIR`。同进程采集器可写入 `ctx.deliveryDir`。只把拟交付的测试文件放入此目录；账户、浏览器 profile、依赖、缓存和临时工作树使用单独的工作目录。

每次调用开始前记录运行 ID、场景、调用 ID、父调用及采样窗口，正常或异常退出时登记文件相对路径、字节数和 SHA-256。场景和进程可能各有一份调用收据。首页“脚本交付”和 `run-facts.json → scenarios[].deliveries[]` 提供原件入口。`registered` 表示清单与磁盘哈希相符，`found-only` 表示仅在专用目录发现，`missing`、`hash-mismatch` 分别表示缺件和字节不符。登记仍为 `unfinished` 时进程可能被强制终止；失败调用中已经发布的文件仍保留。文件计数按调用登记，不是指标样本数。

`suite.mjs real-ui` 的通用 `save` 同时保留原有收据位置和本次调用的交付副本。命令收尾时输出本次会话的报告路径，位于 `OUT/delivery-reports/`。外部脚本可在 Node 中复用 `withDelivery({root,runId,sceneId}, async call => …)`，将专门交付的文件写入 `call.dir`，工作文件另存。以下命令只读取对应运行的调用收据并输出独立报告。

```powershell
node apps/desktop/scripts/performance-benchmark/suite-run-facts.mjs --deliveries OUT RUN_ID NEW_REPORT_DIRECTORY
node --test apps/desktop/scripts/performance-benchmark/suite-deliveries.test.mjs
```

旧批次继续使用原执行账和输入清单回放。缺少调用收据时首页显示“无通用调用登记记录”。外部脚本写在约定目录以外、也没有显式交付的文件，无法据此确认归属。

本地回环夹具自动采插件发现、MCP 初始化、目录冷连接、最终行布局、固定摘要、工具结果恢复、响应正文与 Electron 角色资源等场景。每项保留自己实际使用的实现、引擎和采样范围。三引擎包内终态按场景、结局和唯一请求身份核验。Claude 的主请求按随机报名提示、工具和消息结构核验，摘要流量单列。取消后的产品终态与预期不符时保留失败原件。E3 内部重建与 I3 SSH 恢复已转为显式选用的非必填能力；H6 按进程物理 I/O 保留暂缓。

更新报告适配后，可从已结束的一轮直接重放，输出目录必须不存在。执行器只遍历该轮已登记的场景原件，重新核验 SHA 和相关录制。原账保留，重放沿用采集 runId，并记录原清单 SHA。命令不会启动采集程序。

```powershell
node apps/desktop/scripts/performance-benchmark/suite.mjs replay --from "C:\perf\original-run" --out "C:\perf\replayed-report"
```

默认运行和离线重放均在统一比较报告写出后生成一次 `diagnosis/diagnosis.json` 及 `diagnosis/diagnosis.html`。诊断包绑定本次清单和比较报告 SHA，提供可回查原件的 JSON Pointer。缺少启动、历史或并发录制等前提时查看 `insufficient`。单基线不能判定跨版本回归；未提交审核目标时无阈值结论。

## 按已发布的场景设计运行

统一入口的 `--design DIR` 接受同一批次的 `preflight.json` 与 `run-lock.json` 所在目录。也可由调用脚本设置 `CINDY_PERF_DESIGN`。运行器核对计划哈希，按原场景、S1–S6 分类、测量范围和指标组选择当前注册的采集器。已删除或重定义的场景会在派发前报错。注册表后来新增的场景列入 `design.additionalRegisteredScenes`。原有命令未指定设计时仍选当前注册表。

```powershell
node $suite list --design $designDirectory
node $suite dry-run --design $designDirectory
node $suite run --design $designDirectory --package-build $candidateBuild
```

候选包、匿名测试偏好和专用 SSH 主机可通过原有配置传入。正式执行由同一入口依次生成本轮计划、分场景状态、原件清单、比较报告、诊断和运行事实页。需要调查通知时，性能管家的现有 run-and-analyze.ps1 可以调用同一命令并转交已完成批次。历史基线含固定本地回复、SDK 和 dev/mock；指定历史设计保留其测量含义。账户模型交互须保留独立运行条件与引擎证明。
