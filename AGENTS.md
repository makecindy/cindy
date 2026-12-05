# Cindy 客户端仓：Agent 工作入口

Cindy 是面向大众用户的开源 AI 助手，连接模型、工具与设备，帮助用户在自己的文件和
应用中完成工作。

## 仓库边界与安全底线

- 本仓库负责 Desktop、iOS／Android、原生鸿蒙客户端及其共享 packages。
- 服务端位于独立仓库；除非用户明确要求，不要跨仓修改服务端。
- 开始工作前先检查工作区状态，不覆盖、不回退用户已有改动。
- 先读实际代码和测试，再决定实现；不要只依赖文档猜测现状。
- 用户凭证、令牌、授权文件和密钥不得写入仓库或任何可能被 Git 跟踪的路径。
- 未经用户明确授权，不执行删除数据、覆盖改动、推送、发布、合并等外部或难以
  恢复的操作。
- 发现任务会触及系统提示词、更新器、协议兼容、数据库 schema／migration，或会放宽／改变
  权限边界、影响既有用户数据安全时，必须先停下来核对专项规则，并在动手前向用户说明风险
  或请求确认；若是在已授权的修复或 PR 跟进中，为本分支代码补齐仓库既有的安全／来源校验、
  防路径／符号链接穿越或修复跨账号／异步竞态漏洞（仅收紧缺陷，不放宽权限、不改协议或
  预期产品行为），核对专项规则后直接修复验证，无需为此停下等待确认。

## 产品方向

Cindy 面向大众用户，让人以简单高效的方式用 AI 完成工作。我们追求极致的体验：
用户面前的每一分简单，都是产品在背后承担的复杂和匠心。产品、UI 与架构的取舍，以
[产品原则](docs/product-rules/core-product-principles.md)、[设计规范](docs/design-rules/DESIGN.md)
与[架构原则](docs/dev-rules/architecture-invariants.md)为准。

## 按模块进入

开发、启动、调试或验证对应模块前，先读下表入口，再按改动触发条件读专题；根级规则始终适用。
跨模块行为先从[仓库地图的行为导航](docs/dev-rules/repo-map.md#按用户行为定位)查找公共入口与测试，
不要只修改最先找到的页面或渠道。

| 修改范围 | 模块规则入口 | 开发与架构正本 |
| --- | --- | --- |
| Desktop：main、renderer、preload、数据库、个人 IM / 官方 hook | [apps/desktop/AGENTS.md](apps/desktop/AGENTS.md) | [Desktop 开发](docs/dev-rules/desktop-development.md) |
| Mobile：Expo 页面、远程调用、原生配置与模块；在手机上查看效果 | [apps/mobile/AGENTS.md](apps/mobile/AGENTS.md) | [Mobile 开发与冷更边界](docs/dev-rules/mobile-development.md) |
| HarmonyOS：ArkUI 手机页面、系统能力、Device Link 与原生 HAP | [apps/harmony/AGENTS.md](apps/harmony/AGENTS.md) | [鸿蒙开发与验收](docs/dev-rules/harmony-development.md) |
| maker-core：Agent 编排、prompt、工具、translator、用量 | [packages/maker-core/AGENTS.md](packages/maker-core/AGENTS.md) | [Agent 行为](docs/dev-rules/maker-core-and-agent-behavior.md) |

## 找到要读的规则

专题规则在各自文档的开头声明读取时机与适用路径，[规则索引](docs/dev-rules/rule-index.md)由这些
声明生成。动手前按要改的路径运行 `pnpm rules:for <路径…>` 或直接查索引，提交前运行
`pnpm rules:changed`，把列出的规则读完；索引里判定为「主题」的规则不能由路径判定，按读取时机
判断。没有 pnpm 时用 `node scripts/rule-index.mjs for <路径…>`。产品、设计、工程的完整导航
分别见 [产品规则](docs/product-rules/README.md)、[设计规则](docs/design-rules/README.md)、
[开发规则](docs/dev-rules/README.md)。新增规则不在本文件登记，写法见
`docs/dev-rules/development-workflow.md` §4、§5。

下列规则多数任务都会碰到，始终适用；涉及多个主题时同时适用。

- 首次接触本仓、需要定位功能代码位置或判断新代码归属模块时，先读仓库地图
  `docs/dev-rules/repo-map.md`。
- 首次安装、修复依赖或准备新 worktree 时，必须先读
  `docs/dev-rules/environment-setup.md`。
- 修改凭证或授权信息处理、文件落盘位置、用户持久数据、临时文件或测试目录前，必须
  先读 `docs/dev-rules/credentials-and-local-storage.md`。
- 新增或调整产品功能、判断能力应进入 Core / Skill / 插件、设计人机交互或多端体验
  前，必须先读 `docs/product-rules/core-product-principles.md`。
- 新增或修改任何界面、组件、布局、样式、动效或 UI 文案前，必须先读权威设计规范
  `docs/design-rules/DESIGN.md` 开头的「阅读路由」，再按路由读相关章节与专题，不需要
  通读全文。Light／Dark 双模式交付门槛、圆角与点击目标、术语表、「任务／对话／消息」
  的叫法、Token 与标准组件的治理都从这张路由进入。
- 修改任何进入模型 system 段的提示词前（无论文件位于哪个模块），必须先读
  `docs/dev-rules/maker-core-and-agent-behavior.md`。
- 新增或修改 Desktop 日志、IPC 错误处理、main 侧业务逻辑与测试、客户端本地或远程数据读取／
  扫描、变化通知后的刷新、界面频繁触发的持久化写入、缓存与轮询性能、跨平台（macOS／Windows）
  行为、每个功能都要登记的列表或版本号，或任何 UI 文案的 i18n 落地前，必须先读
  `docs/dev-rules/engineering-conventions.md`。
- 新增或改写任一测试前，必须先读该文件 §3.2「新增测试的价值门槛」与其中的「性能预算」：
  测试经真实生产入口验证可观察结果，写明依据、覆盖缺口、最小失败输入和 tier；
  `pnpm check:test-hygiene` 在 CI 阻断违规，基线只减不增。
- 修改本地协议 package、插件分发来源边界或 device-link 协议／relay／隧道
  payload／IPC allowlist，或任何改动跨端 wire protocol 前，必须先读
  `docs/dev-rules/protocol-compatibility.md`；影响自建中转的改动要在同一次改动里完成同步
  适配与互通验证。
- 新增或修改直接／间接的服务器请求、订阅、推送、同步、轮询或重试（包括界面调用方）前，
  必须先读 `docs/dev-rules/server-channel-review.md`：结合通道用途、共享容量与累计压力
  检查调用方式及次数频率；自审与 AI review 按实际严重程度报告问题，不排除 P2 缺陷。
- 修改 package 依赖方向、main 进程模块加载方式、桌面与 Node Host（`apps/host`）共用的业务主体
  （`*.desktop.ts` 装配、工厂端口注入），或主界面布局树结构前，必须先读
  `docs/dev-rules/architecture-invariants.md`；改共用主体后还要跑 Host 的测试和类型检查（§5）。
- 新增或修改涉及 workdir 文件、agent 进程、会话数据的功能，新增 IPC channel／推送事件，
  或修改 device-link 的重试／超时／断链恢复逻辑前，必须先读
  `docs/dev-rules/remote-and-mobile-adaptation.md`；其中恢复路径改动必须回答该文件的
  「故障半径三问」。
- 在 Cindy 内嵌 worktree 会话里工作、准备提交或直推、或做 code review 前，必须先读
  `docs/dev-rules/development-workflow.md`。

### 红线

漏读会造成难以挽回的后果。改到对应路径时规则索引同样会列出它们。

- **存量插件兼容**：修改插件（`.cindy`）运行时、沙箱、权限、能力 slot、批准状态、manifest、
  安装布局、包格式或插件市场前，必须先读 `docs/dev-rules/plugin-security-and-authoring.md`。
  用户升级后什么都不做，已装、已批准、已启用的插件必须照旧可用，不得要求重新安装、重新确认
  权限或重新配置；漏迁移 = P0。合入 `makecindy/cindy` 的插件基座 PR 需放行人明确 Approve。
- **Pi 原生能力非退化**：修改 PI harness 集成、PI 会话权限／配置／system prompt／桥接或上线
  判断前，必须先读 `docs/dev-rules/pi-harness.md`。Pi 原生允许的安装、更新、扩展加载与 Agent
  自助修复，Cindy 不得拒绝、停用或变成不可逆流程，不能让 Cindy Pi 比同版本原生 Pi 更难用。
- **自动更新链路**：修改 `cindy-updater` 或 Electron 侧更新服务前，必须先读
  `docs/dev-rules/cindy-updater.md`，并先取得仓库维护者确认。
- **日志脱敏**：修改客户端日志采集／脱敏／上报链路、main 日志行格式、崩溃判定或待补传标记
  前，必须先读 `docs/dev-rules/log-upload-and-redaction.md`。记录边界、白名单方向、标记代次
  三条不变量不得破坏，脱敏规则只增不减。

## Git 与交付

尊重用户与宿主工作流，复用已有分支或 worktree，不嵌套创建或混用工作区。新工作基于最新
`main`（有意基于旧提交或其他分支须说明）。本仓默认 PR-first，仅仓库维护者明确例外时直推
主干；规则本身不额外授权 commit、push、发布或合并。上游审批门禁仅限 `makecindy/cindy`，
fork 合并／同步上游按其分支保护与维护者指令执行。普通缺陷、本机竞态、常规加固与已公开问题
直接走公开 PR（见 `SECURITY.md`）。

每个 commit 须带与 author 或 committer 一致的 DCO `Signed-off-by`（`git commit -s`），
以 PR 的 DCO App check 与真实范围（`origin/main..PR head`）为准（合成 HEAD 本地失败不构成
缺签）。提 PR 遵循 [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md)；
自动审阅属建议性检查，改 [REVIEW.md](REVIEW.md) 或其 workflow 前先读说明。

提交前完成匹配风险的测试与相关 package 类型检查（默认 `pnpm test:unit:related`，已有等效
定向验证不重跑整仓；纯文档跑 `pnpm check:dev-docs`），完成后 review 整体 diff。失败、既有
故障、未验证与待定项须如实报告，不得跳过、删除或弱化测试。本机预算、并发与排队由用户或
宿主决定，完整门禁由 CI 保障；DCO、追加验证与直推门禁见[开发工作流](docs/dev-rules/development-workflow.md)。

可复用的项目知识写进仓库；个人路径、设备标识、账号偏好、凭据和私聊原文留在本地。
整理文档只改组织与索引，不得丢失或弱化 Cindy 特有信息；细则见
[开发工作流](docs/dev-rules/development-workflow.md) §4、§5。
