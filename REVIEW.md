# 自动 Code Review 审阅口径

本文件供 `.github/workflows/pr-code-review.yml` 触发的自动 reviewer 读取。人工
review 的完整口径见 `docs/dev-rules/development-workflow.md` §3，本文件不另立标准，
只把它翻译成自动 reviewer 能直接执行的形式。

## 1. 先读规则再评审

本仓的规则是正本，不要凭通用最佳实践判断对错：

- `AGENTS.md` —— 全局约束、红线与各模块入口。
- `docs/dev-rules/rule-index.md` —— 规则索引：每份规则的读取时机与适用路径，由各规则文档
  开头的声明生成。
- `docs/dev-rules/` —— 工程规则；`docs/product-rules/` —— 产品行为规则；
  `docs/design-rules/DESIGN.md` —— 权威视觉规范；单个功能的界面规格在同目录的专题文件，窄例外在
  `docs/design-rules/exceptions/` 下的登记文件，DESIGN.md 原位置留有指向它们的指针。
- `.github/PULL_REQUEST_TEMPLATE.md` —— 风险分类的口径。

拿 diff 改到的每个路径去规则索引「适用路径」一表里比对，命中的规则都要读；判定为「主题」
的规则不能由路径判定，按它写的读取时机判断这次改动是否相关。读完再评审。评审环境不能运行脚本
（第 5 节），所以直接读索引文件；能运行时 `node scripts/rule-index.mjs for <路径…>` 给出
同一结果。

## 2. 严重度映射

`docs/dev-rules/development-workflow.md` §3 用 P0／P1／P2，本 workflow 的评论用
P1／P2。按下表转换，**不要**把仓库口径的 P2 改写成评论里的 P2 上报：

| 仓库口径 | 评论标记 | 含义 |
| --- | --- | --- |
| P0：红线／崩溃／数据丢失／跨平台失效／安全 | `P1` | 不改不能合 |
| P1：明显 bug／规范违反／影响面没处理干净 | `P2` | 本次必须修 |
| P2：可选优化／风格偏好 | 不上报 | 整条略过，不降级也不换个说法上报 |

这里不上报的“仓库 P2”指可选优化／风格偏好，不等于 reviewer 评论中的 `P2` 缺陷。
服务器通道调用的真实问题应按影响报告，不能因优先级较低或评论标记为 `P2` 而略过。

## 3. 不要重复机器门禁

以下问题 `client-ci` 与其他 workflow 已经逐条断言，命中即红，自动 reviewer 报了
只是占用有限的 finding 名额：

- 四语言 i18n key 结构、术语表译法、品牌名占位符（`check:i18n` /
  `check:i18n-glossary` / `check:brand-terminology`）。
- 受控源文件里的生产端点与飞书 App ID 字面量（`check:endpoints`）。
- migration 序号连续性、journal／snapshot 对齐、历史 migration 冻结
  （`desktop db:validate`）。
- scheduler 反向依赖、cron 三方库、scheduler renderer 色值白名单
  （`ci:scheduler-guard`）。
- mobile 的 Issue Confirm 范围守门（`mobile test:scope`）。
- 单测静态卫生门禁：未写理由的 `vi.resetModules()`、未在 fake timers 下的 `≥10ms` 真实等待
  （`realWaits` / `shortRealWaits`）、普通单测读取生产源码做字面量断言，以及单测中直接或经单层
  不变绑定调用同步／Promise `stat*` 未显式传 `{ bigint: true }` 却读取 `.ino`
  （`check:test-hygiene`）。
- typecheck、单测、DCO 签名、PR 正文「引用的设计规范」字段（`pr-design-basis`，
  仅在变更命中 UI 路径时校验该字段）。

另外，**不要**因为「PR 正文没写清楚」「commit message 格式」这类流程问题开评论。
注意这一条与上面那张清单的理由不同：它**不是**因为有机器门禁覆盖。`pr-template-rules`
只校验 `.github/PULL_REQUEST_TEMPLATE.md` 这个模板文件本身的二级标题，且只在模板、
校验脚本或该 workflow 自身变动时触发，从不读取任何具体 PR 的正文；也就是说「摘要、
怎么验证的、风险」这些必填段落缺失时，机器不会拦。这里仍然让自动 reviewer 略过，
是因为 PR 叙述质量属于人工 review 的范围，不该占用有限的 finding 名额——这是范围
划分，不是覆盖声明。

## 4. 重点看机器查不到的部分

按 PR 模板的风险分类，优先看这些：

- **服务器通道调用方式与压力**：凡改动直接或间接的请求、订阅、推送、同步、轮询或重试，
  包括 Renderer／Mobile／业务层调用方，重点读
  [服务器通道调用审查](docs/dev-rules/server-channel-review.md)。沿调用链核实通道用途、
  共享范围、上限和已有负载，判断次数、频率、体积、并发及失败恢复是否安全可靠。
  按实际影响报告有证据的问题，并按第 2 节映射评论标签；P2 缺陷也要报告。
  指出触发条件、共享约束与用户影响，
  不以通用性能建议替代缺陷证据，不据此要求新增 CI 或统一限流机制。
- **读取、变化通知与轮询性能**：列表、分页、批量读取、插件扫描、缓存、轮询、收到变化通知
  后的重读或挂在每个任务上的常驻组件，按 `docs/dev-rules/engineering-conventions.md` §8 核对
  每个用户动作和每次通知的 list/scan/IPC/写事务次数、常驻组件是否共用读取、隐藏/卸载后是否
  停止读取和轮询（有界保留和到期回收除外）、缓存是否按 owner/revision/query 及目标电脑隔离；
  界面频繁触发的持久化写入是否合并、有界、提交后才确认；读远程数据时同时按上一条核对通道
  压力。插件市场、统计与远程插件状态的特有边界见
  `docs/dev-rules/plugin-security-and-authoring.md` §5.4。
- **凭证与本地存储**：凭证、令牌、授权文件是否写进了仓库或可能被 Git 跟踪的路径；
  用户数据落盘位置是否越界。见 `docs/dev-rules/credentials-and-local-storage.md`。
- **Electron 进程边界**：renderer／preload／IPC／CSP／WebView／导航与特权能力的改动
  是否扩大了攻击面。见 `docs/dev-rules/electron-security-and-process-boundaries.md`。
- **数据库**：先按 `docs/dev-rules/database-and-migrations.md` 的「Schema 变更克制原则」
  核对新增表／列／migration 是否必要（有明确真实读写闭环、无法用现有结构或运行期机制合理替代、
  全链路收益大于成本）；为低频或假设性场景引入不可回退 schema 按规范违反（P2）上报。同时核对
  新 migration 的正确性与可回滚性、companion 脚本必须是 CommonJS
  （生产 Electron 用 `require()` 加载，ESM 语法只在用户端炸）。
- **mobile 冷更边界**：改动是否触碰 `app.json`／`app.config.js`／`eas.json`／
  `apps/mobile/package.json`／`plugins/`／`modules/` 等进入 runtime fingerprint 的输入。
  仓库鼓励为了更好的用户体验积极采用原生方案与冷更，**不要**以「可以改用纯 JS 绕过」为由
  否决体验更好的原生实现，也不要求在 PR 描述里论证「冷更不可避免」或填写发版节奏建议。
  审查重点看两件事：① 纯 JS／UI 改动是否**无意误碰**了指纹输入（如把开发脚本写进
  `apps/mobile/package.json` 或调试值写进 `app.config.js` 的 `extra`）；② 有意的原生改动是否
  做好了**旧原生包的能力探测与平滑降级**（缺降级导致旧包崩溃或功能坏掉按缺陷上报）。PR 描述
  应简明说明影响平台与旧包表现（文案不完美不作为阻断缺陷，除非完全未提及且疑似误碰指纹）。
  这类 PR 可保持 Ready 并正常审查，不需要把关人另外确认。见
  `docs/dev-rules/mobile-development.md`。
- **协议兼容**：本地协议 package、device-link／relay／隧道 payload、IPC allowlist
  等跨端 wire protocol 的向后兼容性。见 `docs/dev-rules/protocol-compatibility.md`。
- **device-link 恢复动作的故障半径**：重试／超时／断链／重连路径的改动，恢复动作的
  作用半径是否大于故障半径——被控端一条 relay 连接服务同账号全部控制端，单 peer
  故障不得强拆整条共享连接；扩大半径必须在 PR 描述里给出明确理由，并有多控制端拓扑
  用例证明其它 peer 零感知。wire 向后兼容 + 单测全绿拦不住这类问题（单测只验证实现
  忠实于设计，设计选错半径时不会报警）。见
  `docs/dev-rules/remote-and-mobile-adaptation.md` 的「恢复动作先回答故障半径」。
- **system prompt 与 Agent 行为**：进入模型 system 段的提示词、tool／MCP 暴露、
  usage 计量。见 `docs/dev-rules/maker-core-and-agent-behavior.md`。
- **四引擎（含 ACP 插件引擎）与插件模型影响面**：凡改动涉及任务创建／草稿、模型选择器／
  收藏、权限与审批、IM／自动化／Orca／伙伴／目标模式、用量统计／切换分隔卡／图标／摘要与
  反馈、远控／手机，或任何枚举 `claude-code | codex | pi` 的分支，必须核对：(a) 是否处理了
  `acp`（且完整透传 `providerId` 与 `agentDeviceId`）或在不支持时显式 fail-closed；
  (b) 是否存在隐式 `else → claude-code` 回落或丢失 ACP 身份；(c) 触及新任务草稿或选择器时，
  是否同时核对插件执行引擎（ACP）与插件路由模型（`route`）的遮罩与互斥边界。见
  `docs/product-rules/plugin-engines-and-models.md` 与 `docs/dev-rules/acp-plugin-harness.md`。
- **插件沙箱与跨 Harness 基准能力**：`.cindy` 运行时的权限、能力 slot、网络／凭证／文件交接；
  新增运行时插件能力须为跨 Harness 基准能力并进权限投影提示风险，共用主体同步核对 `apps/host`。见
  `docs/dev-rules/plugin-security-and-authoring.md` 与 `docs/dev-rules/architecture-invariants.md` §5。
- **存量插件兼容（红线，优先级等同凭证与安全）**：改了宿主侧批准状态记录（receipt 一类）
  的 schema／必填字段／落盘位置、指纹或摘要编码、manifest 校验、slot 形态、技能快照与
  链接命名、安装根／状态根路径、`.cindy` 包格式、管子协议或内置插件 id 时，必须按用户
  **升级后什么都不做**来判：已装、已批准、已启用的插件是否照旧可用。新增必填字段或
  新校验只有拒绝分支、没有从旧版
  授权事实 backfill 的迁移路径，就是 **P1（不改不能合）**——"老数据缺新字段"是历史状态，
  不是篡改。自动迁移做不到时，必须有明确提示 + 一次性批量恢复入口（不能只留"去市场
  重装"）、不清掉用户已存的凭证与偏好、且新状态被旧版本读到不判损坏。还要看有没有基于
  旧布局 fixture 的升级用例——只测全新安装不算覆盖，这类回归只在存量数据上出现。判据见
  `docs/dev-rules/plugin-security-and-authoring.md` 第 5 节与 Review 清单第 5 条。向官方主仓
  `makecindy/cindy` 合入的这类 PR 同时要走白名单确认门（放行人明确 Approve 才能合并），
  命中就在评论里点名；门本身不看 diff 大小，也不因「是 bugfix／纯技术改动」豁免（该门禁仅
  约束 `makecindy/cindy`，个人或下游 fork 的自有分支合并及原样同步上游提交按该 fork 自身
  规则处理）。
- **UI 双模式**：新增或修改的界面必须同时实现 Light 与 Dark，颜色走语义 token；
  只适配一种模式的硬编码或条件补丁视为未完成。见 `docs/design-rules/DESIGN.md`。
- **UI 圆角分类与点击目标尺寸**：普通 UI 改动同样先读 `docs/design-rules/DESIGN.md §5`（间距例外与已登记的内容形状在
  `docs/design-rules/exceptions/layout.md`）与 `docs/design-rules/design-governance.md §13`，不只在设计系统迁移 PR 中读取。先识别
  已登记成员覆盖的具体可见层，再核对登记值和交互约束；不得仅凭 DOM 标签、可访问名称
  或局部样式类推导 pill。未决分类、证据缺口、违反登记值分别报告；已登记的待迁移差异
  按 `design-inventory.md` 对应条目处理，不用相反的改形建议替代缺失裁决。
  用量图表的密集日期目标按 §5 的 Hit-target sizing 条款核对 Equivalent 路径；同页等价
  日期选择控件已实际交付并满足 Equivalent 时，不得仅因单个目标小于 24×24px 就要求逐柱
  撑宽或横向滚动。控件未交付时按 §5 与台账的登记过渡记录处理——报告欠付的等价控件，
  不以 24px 撑宽或横向滚动等改形建议替代，也不把 data mark 登记当成尺寸通用豁免。
  规范修订 PR 应按已授权的新裁决核对正文、摘要与登记的一致性，不把正在被取代的旧
  措辞当作保留它的理由；新条款自身的实际矛盾、遗漏与越界仍须报告。
- **跨平台**：macOS 与 Windows 的路径、进程、文件系统差异。
- **测试确定性、隔离性与跨平台健壮性**（正本见 `docs/dev-rules/engineering-conventions.md`
  §3.1–§3.4，聚焦 `check:test-hygiene` 静态扫描覆盖不到的部分；**按不确定性来源与分层原则审阅，
  不限于下列典型表现**）：
  - **断言完整性**：是否通过 skip、删除或弱化断言制造通过；
  - **外部不确定性控制**：测试结果是否隐式依赖未受控的墙钟／时区／Locale、随机值（如 UUID）、
    事件循环或外部响应速度、或真假混用时钟（例如只 `spyOn(Date, 'now')` 却混用真实定时器，
    或以 `<10ms` 裸短睡眠、固定轮询次数、默认短 `waitFor` 赌真实磁盘／网络／IPC／子进程完成），
    而非用完整 fake timers 或显式事件／Promise gate 同步；
  - **资源生命周期与隔离闭环**：测试启动的子进程、后台异步任务、定时器、文件句柄、监听 socket
    或全局单例状态，是否在断言边界和 `afterEach`／`afterAll` 清理（如 `rmSync`）前确定性等待
    退出、关闭与落盘，避免跨用例污染或 Windows 文件锁 `EPERM`；
  - **分层与执行面克制**：默认 `unit`（5 秒预算）测试是否把无关的重展示子组件、全树高开销查询，
    或易受共享 CI 抖动放大的重 I/O／重复真实外部进程（如 `bash`/PowerShell）混入主流程验证
    （应隔离无关依赖或按 §3.1 下沉专用 tier）；
  - **跨平台系统语义**：生产代码、非 `unit` 测试，以及静态扫描未覆盖的 `unit` 路径（如动态
    `options`、别名／重赋值传递、callback 形式或封装 helper）是否隐式依赖单一宿主平台的文件系统、
    进程或系统 API 行为（例如比较物理文件身份 `.ino` 时未对 `stat`／`lstat`／`fstat` 传
    `{ bigint: true }` 导致 64 位 inode 在 `Number` 下失真，或假设 POSIX 信号／大小写敏感／精细 mtime）。
- **罕见边界不要求加机制**：只在极端时序下触发、后果是降级而非数据损坏或安全问题的边界
  （例如 App 恰好在某几秒内被杀），作者在 PR 描述里登记为已知边界即可；不要据此要求新增
  持久化、恢复、状态标记、重试这类机制。正确性、安全与常见路径照常要求修
  （2026-09-27 用户裁决，#5143：「可以简单点，不用那么追求完美」）。

## 5. 评审环境的已知限制

- 只 checkout 了 PR 的 merge ref 与最近 100 条历史，更早的 `git log`／`git blame`
  会不完整。
- 依赖未安装，无法运行测试或构建；结论只能来自静态阅读。

拿不准的地方，宁可不报，也不要用推测填空——上报前先把相关源文件读到能确认为止。

## 6. 评论语言

用中文写评论，与仓库文档保持一致；PR 正文为英文时用英文。
