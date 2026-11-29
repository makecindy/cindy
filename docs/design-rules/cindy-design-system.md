# Cindy 设计系统索引

> 本文件是 `docs/design-rules/` 全部设计文档的索引与版本台账（2026-07-24 起启用，此前为跳转 stub）。
> 设计类 `.md` 一律放本目录，并在下表登记；规范正文不要写进本文件。


DS-6 已随 [#4135](https://github.com/makecindy/cindy/pull/4135) 合入（head `62472f559c` / merge `6559d2610a`）。表单贡献入口：先读 [DESIGN §4](./DESIGN.md#inputs--forms)，在真实字段中复用 [FormField](../../apps/desktop/src/renderer/components/ui/form-field.tsx) 与 [SettingsTextInput](../../apps/desktop/src/renderer/components/settings/SettingsTextInput.tsx)（普通域用 Input）；保存反馈用 [Button loading](../../apps/desktop/src/renderer/components/ui/button.tsx)。业务校验、请求与焦点由表单持有；首消费者为 [ProviderConnectionDialog](../../apps/desktop/src/renderer/components/settings/ProviderConnectionDialog.tsx)，第二消费者为 [McpServerDialog](../../apps/desktop/src/renderer/components/settings/McpServerDialog.tsx)。[证据与未验收项](../design-evidence/2026-09-08/ds6-forms.md) 区分组件/整页/人工/G2，settings 仍是 pilot。

DS-7 已合并 [#4215](https://github.com/makecindy/cindy/pull/4215)。入口：[规则范围与回退](./design-governance.md#8-治理接线纪律)、[固定历史回放、注入和接线证据](../design-evidence/2026-09-10/ds7-guards.md)。新增颜色可用 `pnpm check:design-colors --base-ref <基线> --worktree` 检查；只报告用 `pnpm report:design-colors`。main 已启用该接线；历史采证版本与最终合并事实见治理 §8。

> 2026-09-11：DS-8 已合并 [#4268](https://github.com/makecindy/cindy/pull/4268)，Desktop 静态数值已接 DTCG→Terrazzo。DS-9 已合并 [#4300](https://github.com/makecindy/cindy/pull/4300)，DS-10 已随 [#4427](https://github.com/makecindy/cindy/pull/4427) 合入（`2afecd89e5`），最终验收缺项仍单列；Mobile 留待独立阶段。工程、人工与平台验收分别记录。

DS-10 的报告分类、历史回放、真实运行和未验收项见 [结果索引](../design-evidence/2026-09-13/ds10-desktop-guards.md)。维护操作复用下面入口，独立贡献者试用与工程检查分别记录。

DS-11 按2026-09-15用户复核意见修订，Cindy亮暗逐项对照与未验收项见 [DS-11 结果索引](../design-evidence/2026-09-15/ds11-review-fixes.md)。原生目检与用户最终视觉批准另记。

## 文档索引

| 文档 | 内容 | 角色 |
|---|---|---|
| [`DESIGN.md`](./DESIGN.md) | 权威视觉规范入口：阅读路由、视觉语言（§1）、颜色（§2）、排版（§3）、组件（§4）、布局（§5）、交互约定与 Motion token（§14）、主题系统与 Token 参考（§10）、CINDY 皮肤族（§15）；已拆出的章节保留标题和跳转 | **权威正本**（原仓库根文件，根目录 `DESIGN.md` 保留为跳转入口） |
| [`login-flow.md`](./login-flow.md) | 登录链路（§16，编号不变），含生成的登录色表 | `DESIGN.md` 专题，规范效力相同 |
| [`message-link-clickability.md`](./message-link-clickability.md) | 聊天正文的链接操作与可点性信号（§14.5） | `DESIGN.md` 专题，规范效力相同 |
| [`container-transform.md`](./container-transform.md) | 输入框工具栏的容器形变与工具栏分档（§14.4） | `DESIGN.md` 专题，规范效力相同 |
| [`feature-introduction.md`](./feature-introduction.md) | 功能介绍：第一次用到某个功能时带小动画的一页引导（§4、§14.4） | `DESIGN.md` 专题，规范效力相同 |
| [`wallpaper.md`](./wallpaper.md) | 应用壁纸（§2） | `DESIGN.md` 专题，规范效力相同 |
| [`macos-menu-bar-quota.md`](./macos-menu-bar-quota.md) | macOS 菜单栏额度面板（§4） | `DESIGN.md` 专题，规范效力相同 |
| [`attachment-preview.md`](./attachment-preview.md) | 附件预览的结构与交互 | 专题补充 |
| [`usage-history-charts.md`](./usage-history-charts.md) | 用量历史图表与日期选择；图表强调动效（迁自 §14.4） | 专题补充；迁入的动效段规范效力相同 |
| [`new-task-home.md`](./new-task-home.md) | 新建任务页的内容位置、提示卡片与标题栏悬停（§1.1、§15.15） | `DESIGN.md` 专题，规范效力相同 |
| [`task-sidebar.md`](./task-sidebar.md) | 任务侧栏、伙伴侧栏与任务创建者筛选（§2、§5） | `DESIGN.md` 专题，规范效力相同 |
| [`provider-settings-ui.md`](./provider-settings-ui.md) | 模型供应商详情页头部与供应商弹窗折叠区（§4） | `DESIGN.md` 专题，规范效力相同 |
| [`settings-pages.md`](./settings-pages.md) | 设置里的单页：设备访问、伙伴模型与能力、harness 版本（§4） | `DESIGN.md` 专题，规范效力相同 |
| [`collaboration-worker.md`](./collaboration-worker.md) | 「开启协同」「创建新 Worker」弹窗与手机端 Worker 表单（§4） | `DESIGN.md` 专题，规范效力相同 |
| [`first-run-guide.md`](./first-run-guide.md) | 首次登录后的开始引导及其入场动效（§4、§14.4） | `DESIGN.md` 专题，规范效力相同 |
| [`chat-surfaces.md`](./chat-surfaces.md) | 聊天正文、群聊、频道与对话里的附件图片（§4 与文末无编号章） | `DESIGN.md` 专题，规范效力相同 |
| [`remote-connection-v2.md`](./remote-connection-v2.md) | 远程连接 V2 的拓扑、状态色与消息流动画（§4） | `DESIGN.md` 专题，规范效力相同 |
| [`composer.md`](./composer.md) | 输入框的发送 / 停止按钮、工作中光晕与伙伴私聊通话按钮（§2、§14.4） | `DESIGN.md` 专题，规范效力相同 |
| [`exceptions/color.md`](./exceptions/color.md) | 颜色例外：灰度以外的颜色在哪些组件可以用（原 §2 窄例外、§10 语义豁免表、§15.4） | 例外登记，规范效力相同 |
| [`exceptions/typography.md`](./exceptions/typography.md) | 排版例外：字号、字重、行高的豁免文件（原 §3 排版豁免登记表与排版 non-goals） | 例外登记，规范效力相同 |
| [`exceptions/layout.md`](./exceptions/layout.md) | 间距与内容形状例外：写死的间距值、内容和自带形状元素的圆角（原 §5） | 例外登记，规范效力相同 |
| [`exceptions/motion.md`](./exceptions/motion.md) | 动效例外：认可的动效类别与循环动效（原 §14.4 登记段） | 例外登记，规范效力相同 |
| [`exceptions/brand-surfaces.md`](./exceptions/brand-surfaces.md) | 品牌界面：品牌图像、字标与吉祥物能出现在哪里（原 §15.7） | 例外登记，规范效力相同 |
| [`design-governance.md`](./design-governance.md) | 设计系统治理合同：管道与记账（§1.1）、四种真相边界、Token 层级与现行 §10 三档的映射、兼容红线、工具单选、两级证据合同、PR 风险分类、治理接线纪律、待裁决登记、存量门禁处置表、实施路线图、已知边界（§13） | **治理正本**（管流程；视觉规则以 `DESIGN.md` 及其专题文件、例外登记为准，关系见 [design-governance §2](./design-governance.md#2-四种真相与职责边界)） |
| [`design-inventory.md`](./design-inventory.md) | Cindy Desktop / Mobile 生产可达 UI 台账：GENERATED 登记事实（稳定 ID / 平台 / 标题 / 入口 / 路由覆盖）+ 人工迁移状态；组件、样式来源与 Token / 裸值统计不入库 | **台账正本**（schema 见 [`design-governance.md`](./design-governance.md) §2.1；生成 `pnpm design:inventory`，校验 `pnpm check:design-inventory`，统计报告 `pnpm design:inventory:report`） |
| [`desktop-bot-list-status.md`](./desktop-bot-list-status.md) | Desktop 伙伴与群列表状态、未读提示、时间保留和收起头像选中态 | 平台补充（由 DESIGN §2 Thinking Orange / Bot Unread Badge 与 §5 伙伴列表指针授权） |
| [`ios-native-design.md`](./ios-native-design.md) | iOS 导航、原生面板与分组、玻璃材质、任务详情、紧凑搜索及触控验收；附当前迁移审查 | 平台补充（由 DESIGN Mobile 节授权） |
| [Token README](../../packages/design-tokens/README.md) | Desktop DTCG 生产生成、维护/回退、实际接管与保留项，Mobile 待新方案共同确认 | **Token 合同入口**（构建期接管 Desktop，运行时只读生成子集） |
| [`token-decision-table.md`](./token-decision-table.md) | 登录链路色值 / 尺寸 → token 决策记录（新增 / 复用 / 豁免的判定理由 + 各 wave 增补台账） | 决策记录（数值以 `packages/design-tokens`（DTCG）与 `cindyDecisionData.ts` 为准，登录链路规则见 `login-flow.md §16.1`） |
| [`design-decision-log.md`](./design-decision-log.md) | 全局设计决策史台账：被推翻的方案、勘误过程、backlog（已收录原 `DESIGN.md §13` G1–G4 归档与 §15 决策史全量） | 决策台账（只增不改；与 `DESIGN.md` 及其专题文件、例外登记冲突时以它们为准，关系见 [design-governance §2](./design-governance.md#2-四种真相与职责边界)） |
| [`desktop-bot-delegation-status.md`](./desktop-bot-delegation-status.md) | 桌面 Bot 与群委派卡片状态裁决（2026-11-03）：状态色、呼吸动效与范围；2026-11-08 起伙伴旧任务卡只读 | Desktop 裁决记录 |
| [`README.md`](./README.md) | 本目录使用规则 | 说明 |
| [`gamepad-silhouette-authoring.md`](./gamepad-silhouette-authoring.md) | 设置页手柄线稿交稿约定：画板网格、长弧画法、外壳/按键分家、热区与按下填充；附 Xbox Series 现稿 | 作者交稿约定 |
| [`xbox-series-gamepad.silhouette.svg`](./xbox-series-gamepad.silhouette.svg) | 设置页 Xbox Series 线稿现稿（与 `XboxGamepadLayout.tsx` 同坐标） | 样板图 |
| [`playstation-dualsense-gamepad.silhouette.svg`](./playstation-dualsense-gamepad.silhouette.svg) | 设置页 DualSense 线稿现稿（与 `PlayStationGamepadLayout.tsx` 同坐标） | 样板图 |
| [`gamepads/nintendo-switch-pro/`](./gamepads/nintendo-switch-pro/) | 设置页 Switch Pro 交稿包（SVG / PNG / 热区 / 键位表） | 交稿包 |
| [`gamepads/switch-joy-con/`](./gamepads/switch-joy-con/) | 设置页 Joy-Con 交稿包（SVG / PNG / 热区 / 键位表） | 交稿包 |
| [`gamepads/ultimate-c1/`](./gamepads/ultimate-c1/) | 设置页 Ultimate C1 / 通用手柄交稿包（SVG / PNG / 热区 / 键位表） | 交稿包 |

供应商设置的顶部视觉合同见 [供应商设置页](./provider-settings-ui.md#provider-detail-header)，身份、状态和操作语义见 [供应商设置](../product-rules/provider-settings.md)。

## 新贡献者从这里开始

1. 先读 [DESIGN.md](./DESIGN.md) 开头的「阅读路由」和适用规则，再读 [治理合同](./design-governance.md) §4 兼容、§6 证据、§7/8 风险与门禁；当前顺序及目标验收见 §12。
2. 在 [inventory](./design-inventory.md) 找实际入口、保护合同与人工下一动作；没认领的 owner 仍是 unassigned，按实际工作认领，不能把共享组件已被引用当成整页迁移完成。
3. 复用现有 [Button](../../apps/desktop/src/renderer/components/ui/button.tsx)、[Input / Textarea](../../apps/desktop/src/renderer/components/ui/input.tsx)；设置旧局部覆盖使用 [SettingsTextInput](../../apps/desktop/src/renderer/components/settings/SettingsTextInput.tsx)。表单字段的 label / hint / 错误组合用 [FormField](../../apps/desktop/src/renderer/components/ui/form-field.tsx)，保存期间的防重复反馈用 Button 的 loading 状态（均已随 DS-6 提供，用法见上方「DS-6 表单贡献入口」）。
4. 聊天复用 [chatChrome](../../apps/desktop/src/renderer/components/chat/chatChrome.ts) 与 [activityRowChrome](../../apps/desktop/src/renderer/components/chat/activityRowChrome.ts)：共用正文/代码排版、图标动作与行反馈，原调用方保留状态、回调及局部主题 alias。完整场景与局限见 [DS-9 证据](../design-evidence/2026-09-11/ds9-desktop-core.md)。
5. 需要改设计值时读 [Token README](../../packages/design-tokens/README.md)：Desktop 已接管族从 DTCG 生成到原生产入口；同源维护方法与保留清单在该处。Mobile 接口待新重构方案明确后共同确认，以后独立接管；新观感先查治理 §10 待决项，不因数值相同而删除局部主题覆盖。

6. 对未提交候选运行 `pnpm check:design-colors --base-ref <实际基线> --worktree`；单用默认命令只检查提交范围。报告的文件/行号指向待核位置，`report` 不代表违规或批准，来源引用也须符合组件用途。间距优先使用既有 `p-4` / `gap-x-2` 等尺度；不要猜 `--spacing-*` 变量。分类与盲区见治理 §8/13。
7. 新增/改名入口后运行 `pnpm design:inventory` 和 `pnpm check:design-inventory`（只改样式不改入口时台账不变，无需重新生成；想看统计跑 `pnpm design:inventory:report`）；只手工更新对应 surface 的 owner、状态、下一动作，不编辑生成区，不因共用组件已经迁移就把整页标 migrated。
8. 提交前按开发工作流跑根 `pnpm test:unit:related` 及涉及包的 typecheck。遇到失败先分清源/生成物过期、真实新增违规、仅报告待核；从现有源或消费者修复，不增加整文件豁免。维护和回退入口见 [Token README](../../packages/design-tokens/README.md) 与 [治理 §8](./design-governance.md#8-治理接线纪律)。

9. 改 Mobile 界面文字时，先查 [Mobile 设计指南 §3「文字规范速查」](../../apps/mobile/docs/mobile-design-guide.md#3-字体与排版)：按角色整行照抄字号、行高、字重、字色；守护测试会拦下阶梯外取值、缺行高和浅色字配粗字重，角色选错要靠 review。

以上仓内入口即可开始贡献；无需访问个人桌面记录。此阅读路径检查不代替 G2 的独立贡献者试用。

## 版本记录

- **2026-11-29（`DESIGN.md` 瘦身 4b/4c：单功能规格与窄例外迁出，纯文档）**：24 节单功能界面规格、Worker 创建弹窗，以及夹在例外登记里的 8 段功能规格，迁到 9 份新专题文件（新建任务页、任务侧栏、供应商设置页、设置里的单页、Worker 创建弹窗、开始引导、聊天界面、远程连接 V2、输入框发送按钮），另向 `usage-history-charts.md`、`macos-menu-bar-quota.md` 追加迁入段；颜色、排版、间距与内容形状、动效、品牌界面五个领域的窄例外迁到 `exceptions/` 下的登记文件；§15.1 色板表并入 §15.16。正文逐字搬动（Worker 创建弹窗按 2026-11-29 截图补齐，见 `design-decision-log.md`），原位置保留标题和「正文已移至」指针，章节编号不变；正文里的日期与来源括号移到 `design-decision-log.md`；「阅读路由」、本索引和 `README.md` 同步登记，`README.md` 新增「往哪里写」写入规则。不改任何界面数值。

- **2026-11-04（规范矛盾第二轮清理，纯文档）**：统一 CINDY 色值的决策记录与数值源指向；§9 示例改用 Token；红色白名单收敛到 §15.10；登录禁用态按两端分写；焦点写法明确为 box-shadow；语言范围改为全部支持语言；退役已不存在的群聊进度胶囊登记。不改任何界面数值，详见 `design-decision-log.md` 11-04。

- **2026-11-04（`DESIGN.md` 拆分专题，纯文档）**：§16 登录链路、§14.5 可点性、§14.4 容器形变、§2 壁纸与 §4 macOS 菜单栏面板移到同目录专题文件；iOS 导航并入 `ios-native-design.md` §8，手机气泡色、任务首页伙伴区和新建按钮形变并入手机设计指南 §9。正文逐字搬动，原位置保留标题和跳转，章节编号不变；`DESIGN.md` 开头新增「阅读路由」，改 UI 时按路由读取。登录色表的生成目标改为 `login-flow.md`。不改任何规则和界面数值。

- **2026-11-02（台账只保留登记与人工区）**：`design-inventory.md` 的 GENERATED 区块移除可达组件、样式来源与 Token / 裸颜色 / 裸圆角统计，只留 surface ID、平台、标题、生产入口与路由覆盖；统计改由 `pnpm design:inventory:report` 按需输出到 `tmp/`。原因：统计随任意样式改动变化，每个 surface 只占一行，改到同一 surface 的 PR 合并时必然冲突，且只能重跑生成器解决；这项检查也不拦欠账增加。登记检查与人工区不变，拦新增裸色仍由 `check:design-colors` 负责。落点：治理 §2.1 / §9。

- **2026-10-29（规范内部矛盾与过时说法清理，纯文档）**：`DESIGN.md` 主文字色改为 `--text-primary`（纯黑不再是普通文字层级，只留给已登记的 CTA 底与反相前景）；§7 / §9 的「零阴影 / 零渐变」改为指向 §6 与 §2 已登记例外；§9 设置页、Tabs、代码块示例对齐 §4 现行规则；Focus Blue 写明文本输入框例外；品牌红不再列「运行中」（§15.10 / §15.14）；Button 规格块补齐 28 / 24 / 22px；颜色审计、Toast 警告色、ConfirmDialog 危险色、motion token 位置、半透明 token、数值权威与 §13 待决指向按现状改写；§10 生成表 `--text-tertiary` 用途改源重生成。手机指南的圆角、颜色与交叉引用自相矛盾处一并修正；token 决策表与治理合同补取代 / 合并状态。不改任何界面数值。
- **2026-10-27（登录页面板、控件与主按钮并入墨水口径）**：`DESIGN.md §16.1 / §16.5` 改写——登录面板、控件、描边、主按钮与 hover / pressed 取 CINDY 主界面对应角色（`loginInkLadder.test.ts` 逐项守护），2026-07-24 Figma 按钮状态矩阵与禁用叠层退役（ID 保留）；新增 `pnpm ui:check --page login-skin` 截图场景。详见 `design-decision-log.md` 10-27。
- **2026-10-23（登录页文字并入墨水阶梯；移除 Figma 组件读取记录）**：`DESIGN.md §16` 改为登录域唯一现行规则来源，登录文字 token 与主界面墨水档同值（`loginInkLadder.test.ts` 守护）；`figma-component-spec.md` 移除，按钮族状态矩阵迁入 §16.5。详见 `design-decision-log.md` 10-23。

- **2026-09-27（Mobile 文字规范：字色 / 字号 / 字重 / 行高按角色收拢）**：`apps/mobile/docs/mobile-design-guide.md §3` 新增「文字规范速查」一张表作为 Mobile 文字规则正本（角色 → 字号 / 行高 / 字重 / 字色 + 四条硬规则 + 登记例外 + 机器拦截边界）；根 `AGENTS.md`、`DESIGN.md` Mobile 节与本索引「新贡献者」第 9 步指向该表；`typographyTokenDiscipline.test.ts` 新增「必须配行高」「浅色字不配粗字重」两条守护。裁决过程见 [`design-decision-log.md`](./design-decision-log.md) 09-26 / 09-27 各条。

- **2026-09-07（圆角改按可见层与登记分配）**：`DESIGN.md §5` 重写为两步判定树——Step 1 已登记形状（keycap / data mark）优先，Step 2 普通控件三档；判定对象从 DOM 标签改为「可见层」，§5 成为半径唯一权威（§§1/4/7/9 与组件条目只引用不另立）。新增 data mark 类目（0px 或 2px、按成员钉死），首批四个成员四角 2px：`usage-heatmap-day`、`usage-token-bar`、`workflow-status-cell`、`system-category-square`；07-28「status micro-cells（2px）」窄例外被后两个成员吸收——数值与组件不变，依据从「≤8px 非交互」改为图元角色，解除 non-interactive 限定、尺寸不再作归类边界。`every button` /「唯一豁免」等绝对化措辞改为「未命中 Step 1 的普通控件框」。命中尺寸采用 Equivalent 路径：用量历史同页补足产生相同单日筛选的合规日期选择控件；原定与密度恢复同 PR 交付的时序已被 #4064 先行恢复密度超越，控件单独交付，交付前密集目标为 §5 登记在案的过渡不合规。`REVIEW.md` 审查入口与 `design-governance.md §13` 同步；`UsageHeatmap` / `UsageTokenBars` 的生产差异登记为待迁移项。裁决全文与两处范围变更见 [`design-decision-log.md`](./design-decision-log.md)「09-07」条。**本条取代 08-29 条的「按钮一律胶囊／裸文字按钮唯一豁免」绝对化表述与 07-28 条的微格尺寸判据（三档数值本身不变）。**

- **2026-09-08（用量历史图表配色与交互登记，#4076）**：`DESIGN.md §2` 登记 Usage History 图表类别色（五个模型色相与热力图对进程蓝的引用）；§5 data mark 成员 `usage-heatmap-day` / `usage-token-bar` 之上登记悬停/焦点/选中有限放大、柱图选中淡化与热力格中性描边（Interaction constraints 内的组件交互登记）；§14.4 登记图表强调响应。移除草稿日期表单后的命中尺寸方案曾待裁决；DS-11 已补回 36px 带标签的原生日期输入作为等价入口（真实平台与用户验收待记录），现状见 `usage-history-charts.md`。

- **2026-09-07（设置分段选项与用量数据图形）**：`DESIGN.md §4` 补设置分段单选逐态与键盘合同，统一复用 `SettingsSegmentedControl`；§4/§5 明确用量热力方格、细柱与点击承载的 2px 数据图形例外，保留灰度色阶和日期筛选，避免普通按钮胶囊规则改变图表形状。

- **2026-09-07（DS-5 路线与双端设计合同）**：治理 §12 将未开始批次对齐为 DS-5—12（9=聊天、10=Mobile），以 G1—G4 分别验收；补 DS-4b / #4010 已合入及其局部兼容边界。Token README 登记当前数值权威、未来接管与两端真实消费样本；inventory 及生成器仅同步下一动作与静态说明，不改变迁移状态、发现能力或产品界面。此前日期记录中的旧编号保留为历史。

- **2026-09-06（DS-4 旧设置输入主题兼容收口）**：`SettingsTextInput` 复用标准 Input 并保留既有局部主题 alias；AgentResource / Collaboration 的四个数字框走同一封装。通用 Input 的 Tier-1 默认、错误态、焦点环及主题磁盘文件保持原合同。新增真实主题加载到组件消费的回归验证；DS-4 主线回填 #3920。

- **2026-09-04（DS-4 Button 与 Input 标准组件）**：`components/ui/button.tsx` / `input.tsx` 落地；§4 回写高度 / hover 换色 / pressed / 字号字重 / secondary 绑 Tier-1 / ivory 登记债（拍板人 = 用户/设计师，2026-09-03）。影子包新建 component 层。路线图 DS-3 已是 #3798；DS-4 号待本张合入后回填。 同日 self-review 收口三处：hover / pressed 改为从本变体 rest 底色朝前景 color-mix 派生（初版 alias 到 `--surface-hover` 在四个暗色主题里状态不可区分，违反 §10 双模式门槛；字面量 pressed 不跟主题），新增守卫 `themes/__tests__/buttonStateContrast.test.ts` 锁 11 主题每档 ΔRGB ≥ 8；按钮 hover / active 加 `enabled:` 前缀，修禁用态仍会 hover 换色的行为回归；§4 单行输入 focus 环还原为 `--focus-ring-soft`，spec 与实现的偏差改为登记进 [`design-governance.md`](./design-governance.md) §10 待裁决表，不擅自统一。

- **2026-09-02（Desktop 登录成功回调页 UX 覆盖）**：成功态移除返回 Cindy 按钮，改为 560×500 紧凑内容流卡片，底部显示本地化 3 秒倒计时并在结束时先移除文字再调用 `window.close()`；失败 / Warning 继续使用 680×680 卡片与返回操作。同步更新 `DESIGN.md §16`、`figma-component-spec.md §6`、`token-decision-table.md §4` 与客户端模板测试。

- **2026-09-02（DS-3 最小语义 Token 影子层）**：新建 `packages/design-tokens`（标准 DTCG JSON，reference → semantic 两层）。数据源为 DS-2b 冻结快照，零运行时接线；弃坑复查日期 2026-11-01。不改台账、不改产品代码。路线图 DS-2b 回填为 #3700。
- **2026-08-31（Switch / 通用手柄交稿包入仓）**：登记 `gamepads/nintendo-switch-pro/`、`gamepads/switch-joy-con/`、`gamepads/ultimate-c1/` 三组同事线稿，设置页 Nintendo 默认 Switch Pro、接上 Joy-Con 时换 Joy-Con 图，通用手柄用 Ultimate C1。零视觉规范改写。
- **2026-08-30（治理合同修订：管道/记账、已知边界、路线图勘误；同日按 review 收口）**：[`design-governance.md`](./design-governance.md) 新增 §1.1「管道与记账」（守卫红灯不是禁令——管道规则不许绕、记账值走「同 PR 更新快照/台账 + 设计师批」的合法路径改，消灭的是「没人决定过的变化」；**保护值例外**：CINDY 皮肤族 / U2 二级信息色 / `annotation-accent` 不适用通用路径，须按 `DESIGN.md` 各自的用户裁决或冻结条款；正式豁免登记是合法路径，只禁未经裁决为消红灯加豁免）与 §13「已知边界」（正则扫描边界——内联样式字面量会被 `hardcoded-color-audit` 发现、真正扫不到的是动态值与 canvas/xterm 自绘；复用道路唯一靠 review 不靠机器；**新代码默认走语义层**、保留 §3.3/§3.4 既有准入、仅存量渐进），两节自
  mivo-canvas-plugin 仓 4/7 张 PR 实战沉淀移植。勘误三处：§2 旧编号「PR-8」→「DS-8」；§12 依赖行 DS-6 前置由已关闭的圆角裁决改为「Permission 迁移余项」并补 DS-7 受 `radius` 覆盖裁决约束；§12 路线图回填 DS-1 = #3609（合入日期修正为 2026-08-30）。零视觉，非 DS 序号。
- **2026-08-30（生产 UI 台账）**：新建 [`design-inventory.md`](./design-inventory.md)，登记 Desktop 生产可达 surface（生成器 `pnpm design:inventory` / 校验 `pnpm check:design-inventory`）。首轮全部 `legacy`；Mobile 待 DS-9 增量。本条目仅登记台账与生成器；产品代码零改动。
- **2026-08-29（圆角三档写死）**：`DESIGN.md §5` Border Radius Scale 措辞加硬（拍板人 = 用户）：按钮一律胶囊（含权限允许/拒绝，删除「cannot wear the pill」主观逃生口）、8px 档判据改为「盒内非按钮」、4px 不入档（30 处生产存量登记为债、新代码禁止、机器拦截随设计系统棘轮 PR 落地）、「看起来小」不是改档理由、不加档。2px status micro-cells 窄豁免不变。**同轮补充裁决（随 #3619 review 落定）**：textarea 一律 8px（不设嵌套前提，§4/§7/§9 摘要句逐一对齐，§5 为唯一裁决源）；已登记的裸文字按钮（向导「← 上一步」、§16.3 登录文字按钮）是胶囊**唯一豁免**、不带圆角，新增用法须在组件条目登记——透明填充 / 仅描边控件不属豁免（fill 样式从不改变档位）。裁决全文与未决余项（允许/拒绝主次、双端几何）见 [`design-decision-log.md`](./design-decision-log.md)「08-29」两条。**［09-07 更新：圆角分配入口改为 §5 两步判定树（登记形状优先），「按钮一律胶囊／唯一豁免」绝对化措辞改为「未命中 Step 1 的普通控件框」，2px status micro-cells 例外改按 data mark 登记成员归类；三档数值不变，见 09-07 条。］**
- **2026-08-29（设计系统治理合同）**：新建 [`design-governance.md`](./design-governance.md)，启动设计系统治理（九张主线 PR 的第一张，纯文档）。定案：四种真相边界（规则 = `DESIGN.md`、数值现阶段 = `colors.ts` / 目标 = `packages/design-tokens` DTCG、台账 = 未来的 `design-inventory.md`、视觉 = 真实运行截图）；Token 工具单选 Terrazzo（锁 2.7.1，推迟到生成切换才安装）、不采用 Style Dictionary；可见 PR 两级证据合同（静态守卫测试 + 真实 Cindy Light/Dark 截图）；PR 三类风险不混张；旧 Token ID 不删不改名、用户主题不改写磁盘两条兼容红线；PermissionPrompt 圆角混用（8px×4 / 4px×4 / 12px×1，2026-08-29 实测，生成命令见 [`design-decision-log.md`](./design-decision-log.md)「08-29」条计数口径块）登记为待裁决项，裁决未关闭前相关文件不进迁移 diff。存量门禁与文档逐项登记处置去向（含 `DESIGN.md §10` Tier-1 表与 `§16.1` 表「生成切换后由机器摘要替代、此前维持人工维护」）。本条目仅登记治理文件；`DESIGN.md` 正文零改动。
- **2026-08-24（手柄线稿交稿）**：新增 [`gamepad-silhouette-authoring.md`](./gamepad-silhouette-authoring.md)，把设置页 Xbox 手柄图的画法收成同事交稿约定（同网格、长弧、键壳分家、热区与填充）。
- **2026-08-06（资源用量进程类别色）**：按用户对资源用量面板“icon 改为彩色”的走查要求，`DESIGN.md §2 / §10` 登记仅限 14px 进程类型 glyph 的六色 Light / Dark 调色板；颜色只编码任务 Agent、控制面服务、主进程、Renderer、GPU、Utility 类别，不表达健康或运行状态，行背景、文字、指标与操作继续保持中性。对应 token 加入外部主题导入保护，防类别色随导入主题漂移；该例外不得扩散到其它表格或进程 UI。
- **2026-08-03（排版立法：字重四档 + 桌面字号白名单，issue #1505 PR1）**：`DESIGN.md §3` 字重梯由「仅 400/500」修订为 400/500/600/700 四档（600 = 限量强调收编存量 72 处 semibold（生产代码口径）；700 仅限豁免域；800 及中间值全禁；与手机端 `fontWeight` token 对齐），§3 Principles / §7 Don'ts / §9 Iteration Guide 三处「never bold」表述同步改写；§3 新增四个小节——「字重阶梯」（含 CJK 伪粗体注记：中文层级不得依赖 600 vs 700）、「桌面 UI 字号白名单」（UI 段 {10–16} + 标题段 {18,20,24,28}，禁任意值 `text-[Npx]` 与小数；语义别名只收编 `xs/sm/base/lg`，源码侧禁止 `xl` 及以上，配置侧遗留项不在本轮删除范围；**四个权威来源的镜像关系已由 PR #1553 建立，另有 tailwind-merge 字号去重消费端单独校验**）、「排版豁免登记表」（登录品牌画布 / markdown `<strong>` / hljs 移植 / 外部页注入 / 手机 WebView 生成器 / 紧凑模式派生值）、「排版 non-goals」（line-height 混轨等本轮明确不治理）。走查数据、三项拍板与后续施工计划见 [`design-decision-log.md`](./design-decision-log.md)「2026-08-03」条与 issue #1505。
- **2026-07-29（修正：手机端功能区落位回新稿标注值）**：手机短屏 / 长屏的 `loginY` 由 main 原值 694 / 933 改回新稿标注值 **622 / 827**；短屏以下（dh<1334）改为 `min(622, max(0, dh-640))`——保留紧凑底距 18 再钳到短屏档落位（**不是**把锚常量改成 `dh-712`：那会让 dh∈[712,1222) 全段字标被面板压盖，review 实算 dh=1000 压 40 设计px）。起因：2026-07-28 剥离手机端跳过登录时把功能区落位一并退回 main，却保留了已换新稿的品牌簇，两半拼接使「字标底↔面板顶」间距变成 **92 / 131.65** 设计px（稿内为 20 / 25.65），实机肉眼可见一条空白。修正后间距回到稿值；面板 500→440 少掉的 60 落到底部留白（90 / 175，比稿内多 60）——审图拍板「方案 B」，未采纳「品牌簇整体下移 60」的方案 A。`DESIGN.md §16.2` 表与「60 去向」条目、§16 末尾勘误块 (6) 已就地更新；`loginSkinLayout.test.ts` 新增三条不变式：「间距上界不变式」（等于稿值，替代原先只判不重叠的下界）、「锚常量连续性不变式」（dh=1334 上下不跳变）、「间距不变式（短屏以下分支）」（dh∈[850,1334) 采样点面板顶不得压到字标底），防再次只改一半、也防窄屏压盖回归。pad 竖屏不受影响（无新稿帧、品牌簇未换基准，保持 621 / 158）。
- **2026-07-28**：`DESIGN.md §2` 语义色清单新增警告橙合法消费者「workflow agent 状态方块条的运行中格子」（8×8px 方块，后台任务面板详情 + workflow 聊天卡；done/failed/queued 各走自己的语义 token），并明确「不引入新 token 的消费者由 §2 清单登记即可、需要新 token 才必须先进 §10 豁免表」；`DESIGN.md §5` 新增小例外「status micro-cells（2px）」——≤8px 的非交互状态方块保留 2px 圆角（方块条格子与 SystemCard 分类方块），档位圆角在该尺寸会把方块变成圆点、丢掉大编队一眼总览的「方块条」读法，范围严格限定非交互 / ≤8px / 仅状态，按钮·标签·行·徽章·容器一律仍走三档。**［09-07 更新：本条的 §5 微格例外已并入 data mark 登记成员（`workflow-status-cell` / `system-category-square`），数值与组件不变，依据从「≤8px 非交互」改为图元角色；§2 警告橙消费者登记不受影响，见 09-07 条。］**
- **2026-07-28（勘误：手机端跳过登录剥离）**：手机端「跳过登录」与无账号通路整体从登录改版中剥离（2026-07-24「手机 / pad 必须有账号」拍板仍有效，07-27 的推翻缺产品侧确认）；手机端只保留纯视觉改版（品牌簇新稿基准 + 避脸），面板 / 组高 / 圆钮行 / 协议行 / error 槽 / 键盘停靠锚全部回到 main 等价值。`DESIGN.md §16` 末尾新增勘误块界定「哪些值只对桌面成立」，详情与依据归档至 [`design-decision-log.md`](./design-decision-log.md)「2026-07-28」条。
- **2026-07-27（登录改版：面板 500 + 跳过登录）**：`DESIGN.md §16` 几何表换新值（面板 440→500、登录组 560→620、圆钮行 y 480→540、协议行 y 582→642、error 槽回 680×50@380、新增「跳过登录」槽 680×60@430）+ 新增 §16.3「登录文字按钮」组件规格 + §16.4 协议门过门点与豁免表 + §16.2 移动端 stage 几何与键盘停靠锚；`figma-component-spec.md` 新增 §12（wave6 新稿 `700:783` / `705:799` / `705:915` 读取记录、跳过登录逐值规格、新旧稿差异、UNKNOWN 清单）；`token-decision-table.md` §3/§4 改值并登记跳过登录尺寸族（色源复用 `--login-secondary-text`，零新增颜色 token）；被推翻的两条 2026-07-24 产品拍板（游客过协议门 / 手机必须有账号）与 pad 竖屏推导值归档至 [`design-decision-log.md`](./design-decision-log.md)「2026-07-27」条。
- **2026-07-26**：`DESIGN.md §10` 新增「External Theme Import (VSCode / Obsidian)」小节——外部主题导入只映射从 7 个人工移植社区主题抽出的 91-token 模板、语义豁免族（`--login-*` / 危险红 / 警告橙 / 焦点蓝 / `--diff-*`）不参与导入、`-hsl` token 精确换算、新增 `--md-h1-fg`…`--md-h6-fg` / `--md-strong-fg`（默认 `inherit`，内置主题观感不变）、本地主题可选 `family` 字段。决策理由与取舍见 [`design-decision-log.md`](./design-decision-log.md) 2026-07-26 条。
- **2026-07-24（梳理批次 1）**：`DESIGN.md` 整体梳理第一批落地——去除 Ollama 官网叙事（标题改 `Cindy Design System`，§1/§4/§5/§8/§9 重写或删除官网内容）；focus ring 文档追平代码（`#3b82f6` → `#417CDD`）；§2/§9 二级三级文字与 chip 双 slot 表述按 `colors.ts` 修正；§10 移除写死 token 计数与过时豁免行；§12 结构化规格并入 §4（§12 编号留占位）；§13 G1–G4 归档至新建 [`design-decision-log.md`](./design-decision-log.md)；§14/§15/§16 若干失效指向修正。
- **2026-07-24**：目录整编（设计 md 统一归位 `docs/design-rules/`，本文件升级为索引）。同步 Figma 组件库更新：hover 统一「叠白变亮」口径（旧「白底钮 hover 叠黑」作废）、新增协议勾选 `radiobutton` 四态与双色模式小按钮四母版、`SSO 登录_企业` / `back` 扩 Dark 三态、`white_button` 增 loading 五态（`figma-component-spec §11`、`DESIGN.md §16.5`）。`figma-component-spec.md` / `token-decision-table.md` 自迁移前仓库最后版本恢复并更新至 wave5。
- **2026-07-23**：`DESIGN.md` 新增 §16 登录链路（登录全链路设计规范、`--login-*` 双态 token 表、深色模式落地机制）。
