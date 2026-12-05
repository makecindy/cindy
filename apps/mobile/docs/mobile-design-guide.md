# Cindy 手机版设计指南

> 状态:权威设计规范。新增 / 修改任何 UI 前先读本文。
> 定位:这是根规范 `docs/design-rules/DESIGN.md` 的**轻量移动版**——共享 Cindy 品牌与业务语义,但不照搬桌面的 ColorRegistry 重型架构。手机端用一套 light/dark 双色板 + 收敛阶梯 + RN 主题 hook。
> 色值由移动端**独立决定**(「象牙白」色板,见本文 §2):语义与桌面一一对应,具体色阶、对比度与暖度不与桌面同步。不要把桌面的色值搬进移动端,也不要把移动端的值同步回桌面。

---

## 1. 视觉哲学

承接桌面:**灰度为主、默认零阴影、pill 几何、字重克制**。在此之上叠加移动端约束:

- **iOS 优先**,触控优先,跟随系统 light / dark 自动切换(`useColorScheme`)。
- **灰度环境**:除已登记、各有限定用途的语义色外(品牌 teal 就绪态、Heart Orange 运行 / thinking 态、伙伴未读的信息蓝、额度条、失败状态红和 Beta 渠道红色状态徽标等,见 §2 色表、根规范 `DESIGN.md` §2 / §15.13 与[颜色例外登记](../../../docs/design-rules/exceptions/color.md)),界面全是黑白之间的灰阶。不引入未登记的装饰色;新增有色用途先在[颜色例外登记](../../../docs/design-rules/exceptions/color.md)登记。
  - 个性化例外:用户在设置里主动选择的「我的消息气泡颜色」,只染用户自己的消息气泡,默认仍是灰阶;规则见本文 §9「Personal message bubble colors」。
  - 模型选择器的账号额度条沿用桌面语义：额度充足用 `textSecondary`，偏低用 `quotaBarWarn`，告急用 `quotaBarCrit`。黄、红的判定阈值与两端共用的判法只在[颜色例外登记](../../../docs/design-rules/exceptions/color.md#narrowly-scoped-exceptions)「Quota colors, one rule everywhere」写一份，本文不另写。额度专用语义登记在同一文件，不借用房主皇冠或任务错误 token。颜色只用于额度条，百分比文字继续保留；iOS / Android 共用真实比例绘制，不设置最小填充长度，0% 留空。
- **圆角走四档阶梯**(与 `src/theme/tokens.ts` 的 `radius` 一致,守护测试拦截阶梯外值):`micro`(4,缩略图内 chip、勾选指示器等微元素)/ `control`(8,卡片内层控件)/ `container`(12,卡片 / 容器)/ `pill`(9999,交互元素)。**禁止**阶梯外中间值(0 / 3 / 6 / 28 等)与字面量圆角。根规范 `docs/design-rules/DESIGN.md` §5 的圆角清单约束的是桌面 surface;mobile 圆角阶梯以 `tokens.ts` 为准。两端档位差异(如 `micro 4` 不等于桌面只给键帽的 4px)是 `design-governance.md` §10「Mobile 用途差异」的待裁决项,裁决前保持现状。
- **默认零阴影**:层次靠背景色差 + 1px 边框。2026-09-27 用户明确要求的局部例外：首页主菜单抽屉（含伙伴入口）用右侧容器圆角与柔和投影，颜色走 homeDrawerShadow，外壳承载阴影、内层裁切内容；不扩展到页面卡片或任务列表侧栏，见 DESIGN.md §6。
- **字重克制**:按角色用 400 / 500 / 600(见 §3「字重与字色按角色搭配」)。**UI chrome 无 700+**。唯一例外是[排版例外登记](../../../docs/design-rules/exceptions/typography.md)「排版豁免登记表」已登记的域——原生 Markdown strong(`src/session/MessageRenderer.tsx` 的 `markdownStrong` → `fontWeight.bold`)与登录品牌画布(`app/(auth)/login.tsx`、`src/components/LoginSkinControls.tsx`、`src/auth/loginSkinLayout.ts`)。这些是用户内容语义与品牌画布,不算 chrome;chrome 本身的上限仍是 600。
- **手机只做减法**(详见 `mobile-current-execution-plan.md`):主层信息量不超过桌面主层;视觉轻、触控够(可见图标小,hitSlop 补足热区)。

---

项目设置顶部图标与名称分别可点按编辑，常显小铅笔提示；名称就地输入，键盘完成或失焦回到标题展示，统一通过表单保存提交。取消沿用草稿丢弃确认，不再重复列名称字段或「更换图标」按钮。

项目设置的用户所选线性图标与字母颜色直接复用标签的十二种 `taskTag*` 颜色、顺序与名称，规则见根规范 §2；仅作用于项目图标、预览和色样，控制与项目名称保持中性。无图片时自动用当前项目名生成字母方块，按项目名稳定选色，前景随深浅主题调整亮度、背景为同色 14% 透明度；作为身份图形使用边长 25% 圆角和 600 字重，手动文字图标复用此形状并保留所选颜色。

## 2. 颜色 token

颜色分两层:**随主题切换的 `ThemeColors`** 与**主题无关的不变量**。组件**永远写 token,不写 hex**(写死 hex 的组件在 dark 下不会变色)。

源:`src/theme/tokens.ts`(`lightColors` / `darkColors` / `palettes`)。

浅色为象牙白:页面比桌面更亮,暖度 B = R−3(桌面为 R−5),页面、卡片、描边带一点暖,正文中性。深色为纯中性近黑,不带暖。下表是常用的底色 / 文字 / 描边和移动端专用层;完整清单以 `tokens.ts` 为准。提案记录与前后对比在 Design Lab 的 `colors` 研究(iPhone / Android)。

| token | light | dark | 用途 |
|---|---|---|---|
| `surface` | `#F9F9F6` | `#121212` | 页面背景 |
| `surfaceElevated` | `#FFFFFC` | `#1E1E1E` | 抬一层:Card / 弹窗 / 输入框 |
| `surfaceListRow` | `#FFFFFC` | `#1E1E1E` | 列表行 |
| `surfaceListExpanded` | `#EAEAE6` | `#121212` | 展开的列表块 |
| `activeGlyph` | `#DF0C27` | `#A61629` | 列表行首的活动标记 |
| `chatCodeSurface` | `#F1F1EC`(沉下去) | `#1A1A1A` | 对话 / 任务里的代码卡 |
| `chatCodeBorder` | `#CCCCC8` | `#383838` | 代码卡描边 |
| `surfaceTranslucent` | rgba(249,249,246,.78) | rgba(18,18,18,.78) | 吸顶栏半透明 |
| `edgeBlurShade` | `transparent` | rgba(0,0,0,.18) | 输入框单层边缘模糊上的压暗,空页面仍是 `surface` |
| `edgeBlurShadeLayered` | `transparent` | rgba(0,0,0,.08) | 顶栏三层模糊每层上的同一压暗 |
| `sheetSurface` | rgba(249,249,246,.96) | rgba(28,28,28,.96) | 底部面板根层 |
| `sheetActionSurface` | `#FFFFFC` | `#262626` | 底部面板操作组 / 操作行 |
| `sheetActionBorder` | `#CCCCC8` | `#383838` | 底部面板操作组 / 操作行描边 |
| `sheetGrabber` | `#C2C2BE` | `#5C5C5C` | 底部面板与输入框的拖动条 |
| `inputCaret` | `#417CDD` | `#417CDD` | 所有输入框的光标 |
| `surfaceChip` | `#EAEAE6` | `#2A2A2A` | chip / pill / 选中行填充 |
| `border` | `#CCCCC8` | `#383838` | 1px 分隔线 / 边框 |
| `borderTranslucent` | rgba(204,204,200,.62) | rgba(56,56,56,.62) | 半透明边框 |
| `borderStrong` | `#858581` | `#8A8A8A` | 强调边框 / 次要图标点(≥ 3:1) |
| `textPrimary` | `#0F0F0F` | `#EDEDED` | 主标题 / 主正文 |
| `textSecondary` | `#4D4D4A` | `#BDBDBD` | 次要文字 / 多数图标 |
| `textTertiary` | `#686864` | `#999999` | 三级文字 / 时间、计数等 metadata |
| `textPlaceholder` | `#858581` | `#757575` | **仅限**输入框占位字与同源的语音态提示(≈3.5:1,低于 4.5:1 的登记例外) |
| `cta` | `#0F0F0F` | `#EDEDED` | 主操作填充(**dark 反相为近白**) |
| `ctaText` | `#FFFFFF` | `#121212` | CTA 上的文字 |
| `homeListFab` | `#0F0F0F` | `#E6E6E6` | 素雅新建对话 FAB:dark 比 cta 略收,避免主入口在深底上过跳 |
| `statusReady` | `#19D2C1` | `#19D2C1` | 就绪 / 在线点(品牌 teal,**语义不变**) |
| `statusAccent` | `#EA6B17` | `#EA6B17` | 运行 / thinking(Heart Orange,**语义不变**) |
| `quotaBarWarn` | `#F3A115` | `#F3A115` | 账号额度条偏低（黄）的填充，判定见[颜色例外登记](../../../docs/design-rules/exceptions/color.md#narrowly-scoped-exceptions)「Quota colors」，其他用途不复用 |
| `quotaBarCrit` | `#EF4444` | `#EF4444` | 账号额度条告急（红）的填充，判定同上，其他用途不复用 |
| `betaChannelBadgeBackground` | `#DF0C27` | `#DF0C27` | Beta 渠道开关已打开时,当前版本旁的状态徽标底色 |
| `betaChannelBadgeForeground` | `#FFFFFF` | `#FFFFFF` | Beta 渠道状态徽标文字,与底色对比度 4.98:1 |
| `permAutoAccent` | `#417CDD` | `#417CDD` | 历史 token；权限模式改用中性色 |
| `botUnread` | `#417CDD` | `#417CDD` | **仅限**伙伴列表的未读点(桌面 `--bot-unread-bg` 的移动端镜像,见 `DESIGN.md` Bot Unread Badge) |
| `errorText` | `#0F0F0F` | `#EDEDED` | 错误说明文字(跟随 textPrimary) |
| `errorBorder` | `#858581` | `#8A8A8A` | 错误边框(跟随 borderStrong) |
| `overlay` | rgba(38,38,38,.35) | rgba(0,0,0,.45) | modal / lightbox 背板 |

**规则:**
- **语义不变色**(`statusReady` / `statusAccent` / `betaChannelBadgeBackground` / `betaChannelBadgeForeground` / `botUnread`)跨 light / dark 一致——它们是状态语义,不随主题漂移。Beta 红色只用于设置页当前版本旁的渠道徽标,不得扩展为装饰色、错误色或 CTA。
- **浅色卡片主要靠描边分层**:页面提亮到 `#F9F9F6` 后,近白卡片相对页面只剩 1.05 的色差(桌面和 iOS 分组背景都是 1.12)。新增浮起面(卡片 / 列表行 / 浮层 / 输入容器)**必须带 1px `border`**,不要只靠 `surfaceElevated` 的填充色差;需要“沉下去”的块(选中底、展开块、代码卡)用比页面更暗的档。
- **文字三档由深到浅**:正文 → 二级 → 三级,在所在底色上(页面、卡片、chip、代码卡、底部面板操作组)都 ≥ 4.5:1,由 `themeTokens.test.ts` 和冻结快照 `theme-colors-snapshot.json` 守护。中性文字一共五档:正文、二级、三级、占位、反相(`ctaText`)。占位字单独用 `textPlaceholder`,比三级更淡但 ≥ 3:1,只给输入框占位字用。新增文字不要拿 `textTertiary` 当“更弱的二级”以外的用途,也不要为了“更淡”自行调低透明度。
- **CTA 在 dark 反相为近白**:`cta` 近白底 + `ctaText` 深字(对比度 light 19.17:1、dark 16.00:1)。`textPrimary` / `cta` 填充上的文字一律用 `ctaText`,不要用 `surface`;底部面板操作文字用 `textPrimary`(旧的 `sheetActionText` 别名已删除);共享任务的危险按钮文字用 `#FFFFFF` / `#121212`。注意别让近白 pill 看起来像 disabled——新增主操作 / 选中态后在 dark 下目检。
- **显示模式由用户设置**:设置 → 外观 → 显示模式(跟随系统 / 浅色 / 深色,默认跟随系统)。只有明确选了浅色或深色才会保存;所选模式同时作用于原生系统界面;首次启动的浅色登录关口(`DESIGN.md` §16.5)在登录阶段仍然生效。组件只读 `useTheme()`,不要自己调 `useColorScheme()`。
- **Home 对话列表用 base token**:列表背景 / 分隔 / 文字使用 `surface` / `border` / `text*`,菜单选中用 `surfaceChip`,不另起暗色调色板;菜单 / FAB 只用 1px `border` 分层、零阴影,保持桌面「单一 flat Surface + 1px Board」哲学。
- 登录皮肤([登录链路](../../../docs/design-rules/login-flow.md) §16)、品牌开屏、四个状态色、任务标签和语法高亮不属于这套色阶,各自保留登记的值;登录皮肤暂时保留自己的灰阶。
- 不要在组件里硬编码 hex / rgba;找不到合适 token 时跟维护者确认是否新增,而不是写死。

---

「设置 → 外观」中的「色盲友好状态色」为在线与成功提供蓝色，连接与告警使用琥珀色，错误使用紫红色。状态点保留文字说明，工具行保留运行、完成和失败图标。组件从当前色板取语义 token，明暗模式各有对应的辅助色。

## 3. 字体与排版

排版是过去最乱的一块(各屏自造了 ~19 个字号 + ~13 个行高)。现在收敛到一套阶梯,**优先用 token 不写裸数字**。

源:`src/theme/tokens.ts` 的 `typeScale` / `lineHeight` / `fontWeight` + `src/theme/monoFont.ts`。

### 文字规范速查(新增或修改任何文字前先看这张表)

2026-09-26 / 27 用户定稿。**先判断这段文字的角色,再整行照抄字号、行高、字重、字色**,不要按「看起来要大一点 / 淡一点」单独调某一项。

| 角色 | 字号 / 行高(token) | 字重 | 字色 | 例子 |
|---|---|---|---|---|
| 页面、弹窗、面板大标题 | 20 / 25(`title`) | 600 | `textPrimary` | 弹窗标题、首页顶栏「所有任务」 |
| 导航栏、面板顶栏标题 | 16 / 22(`body`) | 600 | `textPrimary` | 设置页顶栏「设置」 |
| 列表 / 卡片标题 | 18 / 26(`subtitle`) | 500 | `textPrimary` | 首页任务标题、队友名 |
| 行标题、选项、按钮、菜单项 | 16 / 22(`body`) | 500 | `textPrimary`(主按钮 `ctaText`) | 设置行标题、操作按钮 |
| 行右侧取值 | 16 / 22(`body`) | 400 | `textSecondary` | 「跟随系统」「0 个词条」 |
| 对话消息正文 | 17 / 26(`bodyLarge`) | 400 | `textPrimary` | 用户 / Agent 消息 |
| 次级正文 | 15 / 20(`bodySmall`) | 400(面板操作项 500) | 预览 `textSecondary`;操作项 `textPrimary` | 列表预览、面板操作项、搜索框 |
| 说明、提示、报错(成句的话) | 13 / 18(`footnote`) | 400 | `textSecondary` | 开关下的说明、表单报错 |
| 分组小标签 | 13 / 18(`footnote`,紧凑处可 12) | 600 | `textTertiary` | 设置分组标题「通知」 |
| 时间、计数、状态词(短元数据) | 12 / 18(`caption`) | 400 | `textTertiary` | 「2 小时」「3 个文件」 |
| 徽标、字母标记 | 11 / 16(`micro`) | 600 | 专用前景色,或 chip 底上 `textSecondary` | Beta 徽标、订阅徽标 |
| 输入框占位字 | 同所在输入框 | 400 | `textPlaceholder` | 「今天我们做点什么呢~」 |
| 等宽代码 | 15 / 20(`bodySmall`)+ `monoFont` | 400 | `textPrimary` | 代码块、行内代码 |

**四条硬规则**(违反会被守护测试拦下,拦截点见表后):

1. **字色只有五档中性色**:正文 `textPrimary`、二级 `textSecondary`、三级 `textTertiary`、占位字 `textPlaceholder`、深底上的字 `ctaText`。不要新增一次性灰,不要拿 `surface` 当字色,不要调透明度「做淡」。
2. **颜色越浅,字重不能越粗**:三级色只配 400(分组小标签除外);二级色只配 400 / 500(徽标、字母标记除外)。
3. **字号只用 11 档阶梯**:11 / 12 / 13 / 15 / 16 / 17 / 18 / 20 / 24 / 30 / 40。成句的话至少 13。
4. **每个文字样式都配行高**,按上表成对;单行输入框不设行高。

**登记例外**(只有这些可以偏离上表,新增例外先改本节):MCP App 卡片的第三方来源、本地安装、来源未知标签按 2026-11-16 定稿使用 `warningFg`、caption 字号/行高与常规字重；只用于宿主安装事实的例外来源，不用于插件名或普通自定义 MCP 标签。群聊正文 `@点名` 按用户 2026-11-04 裁决与 PC 对齐，使用专用 `groupMentionText`（数值正本 `tokens.ts`，对应 CINDY `msg-link`），不加下划线、底色或额外字重，详见根规范 §14.5；群聊主时间线与话题的未读分割线沿用桌面样式。主时间线标签居中，两侧各一条细线；话题标签靠左，右侧接一条细线。标签字号 11、行高 16、中等字重，文字与细线使用 `botUnread`；首页列表与队友行的节奏行高(18/28、15/26、13/22);代码 / diff 的紧凑行高;对话 Markdown 标题与长文 24 行高;与相邻图标 / 按钮对齐的文字;行内强调(Markdown strong 700、搜索命中、价格折扣);登录品牌画布(见根规范 §3 豁免表)。

PR 卡片的「已合并」状态文字（`PluginCardActions.statusMergedText`）使用 `prMerged`，与合并图标及桌面端同义（[颜色例外登记](../../../docs/design-rules/exceptions/color.md#narrowly-scoped-exceptions)「PR Status Colors」）；仅限 PR 合并状态，不扩展为普通蓝色文字。检查通过仍使用 `statusDone`。

群聊「外部 / External」徽标（`BotGroupExternalBadge.label`，2026-11-25 用户确认）仅面向企业视角在外部群与外部成员上出现，复用 `groupMentionText` 前景与 14% 淡底、`radius.micro` 圆角与 `micro` 11/16 medium；C 端个人账号永不显示。同组织部门小标保持中性 `surfaceChip` + `textSecondary`。

**机器会拦什么**:阶梯外字号 / 行高 / 字重与裸数字、缺行高、浅色字配粗字重(`typographyTokenDiscipline.test.ts`);文字用了五档中性字色与已登记语义色以外的 token、占位字没用 `textPlaceholder`(`textColorDiscipline.test.ts`,存量按次数登记、只许减少);字号阶梯本身、文字三档与占位字对比度、深浅双模式同键(`themeTokens.test.ts`)。**拦不住、靠 review 的**:角色选错(比如把说明文字放 12 号、把标题写成 500)、例外被滥用。评审时对照上表逐行看。

复古键帽的主、副印字使用 `retroKeyboardMaterials` 中与机身配套的 `ink` 和 `secondaryInk`，范围仅限实体键面，见下文「复古键盘的实体按压」。

### 字号 `typeScale`(按角色选,2026-09-27 用户定稿收拢为 11 档)

| token | px | 角色 |
|---|---|---|
| `micro` | 11 | 徽标、极小标签 |
| `caption` | 12 | 短元数据:时间、计数、状态词、chip 文字。**不放成句的话** |
| `footnote` | 13 | 说明、提示、报错、备注、分组小标签。**成句的话至少 13** |
| `bodySmall` | 15 | 次级正文:列表预览、紧凑行、面板操作项、搜索框、输入框,以及等宽代码 |
| `body` | 16 | 界面主文字:行标题、按钮、菜单项、导航栏标题 |
| `bodyLarge` | 17 | 对话消息正文(专用) |
| `subtitle` | 18 | 列表 / 卡片标题(首页任务、队友) |
| `title` | 20 | 页面、弹窗、面板大标题 |
| `headline` | 24 | 大数字、大名称 |
| `largeTitle` | 30 | 引导页等超大标题 |
| `hero` | 40 | 登录页品牌标题(已登记例外) |

已删除 14(`listBody`,并入 15)与 19(`listTitle`,并入 20);原 15 号 `code` 更名为 `bodySmall`。11 / 12 / 13 / 15 / 16 / 17 / 20 与 iOS 系统正文字号一致,18 / 24 / 30 / 40 为移动端自定。阶梯外字号由守护测试拦截。

### 行高 `lineHeight`(与字号配对)

**每个文字样式都必须配行高**(2026-09-27 用户定稿,`typographyTokenDiscipline.test.ts` 守护)。标准配对:

| 字号 | 11 | 12 | 13 | 15 | 16 | 17 | 18 | 20 | 24 | 30 | 40 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 行高 | 16 | 18 | 18 | 20 | 22 | 26 | 26 | 25 | 30 | 36 | 44 |

直接用 `textStyles.*` 预设最省事。标准之外只允许已登记的场景,不要为单个页面再造行高:
- 首页列表与队友行的节奏值(18/28 标题、15/26 预览、13/22 元数据),对话流 Markdown 标题;
- 代码、diff、媒体 hint 等「行高即盒高」的紧凑场景(`micro` / `bodySmall` 行高);
- 长文阅读的 `bodyRelaxed`(24):登录副标题、伙伴记忆。

另有一类**对齐例外**:文字要与相邻图标、按钮或行内正文对齐时,行高跟随被对齐对象(如行内引用 chip、任务标签、消息操作行的时间、伙伴记忆日期)。

**单行输入框(TextInput)不设行高**:iOS 上会让占位字与光标偏位。多行编辑区可以配标准行高。登录品牌画布按其登记例外处理。

「阅读字号」提供 88%、94%、100%、112%、125% 五档，默认 100%。对话正文、Markdown 和代码在各自原有字号与行高上等比缩放。通过 `createReadingStyles` 指定消息样式；操作行、输入框和导航继续使用各自的排版 token。Android 表格文档使用与原生正文相同的应用倍率和系统字号上限。

### 字重 `fontWeight`

`regular '400'` · `medium '500'` · `semibold '600'` · `bold '700'`(**仅限已登记豁免域**,见下)。**UI chrome 不超过 600。**

#### 字重与字色按角色搭配(2026-09-26 用户定稿)

按元素的**角色**选字重,不按字号选:

| 角色 | 常用字号 | 字重 | 字色 |
|---|---|---|---|
| 页面 / 导航栏 / 弹窗 / 面板标题 | `body`–`largeTitle` | `semibold` 600 | `textPrimary` |
| 列表行、选项、卡片标题、按钮文字(含首页任务标题) | `bodySmall`–`subtitle` | `medium` 500 | `textPrimary`(主按钮用 `ctaText`) |
| 正文、描述、输入内容 | `bodySmall`–`bodyLarge` | `regular` 400 | `textPrimary`;描述性文字用 `textSecondary` |
| 辅助说明 | `caption` / `footnote` | `regular` 400 | `textSecondary` |
| 时间、元数据 | `micro` / `caption` | `regular` 400 | `textTertiary` |
| 输入框占位字 | 同所在输入框 | `regular` 400 | `textPlaceholder` |
| 分组小标签(eyebrow / 区块标题)、徽标与字母标记 | `micro`–`footnote` | `semibold` 600 | 分组小标签用 `textTertiary`;徽标 / 字母标记用专用前景色,或在 chip 底上用 `textSecondary` |

搭配规则:
- **颜色越浅,字重不能越粗**:`textTertiary` 只配 400(唯一例外是分组小标签的 600);`textSecondary` 只配 400 或 500(例外:chip 底上的徽标与字母标记可用 600,它们按图形元素处理)。
- 标题与正文靠**字号 + 字重**拉开;同一字号内的主次靠**颜色**拉开,不再用 500 / 600 细分。选中态同理(如分段选项选中只换色,字重保持 500)。
- 行内语义强调不受本表约束:Markdown strong(700,见下)、搜索命中高亮、价格折扣等局部加重保留现状。

`bold '700'` 只允许用在[排版例外登记](../../../docs/design-rules/exceptions/typography.md)「排版豁免登记表」登记的两处:原生 Markdown strong(`src/session/MessageRenderer.tsx` 的 `markdownStrong`)与登录品牌画布(`app/(auth)/login.tsx`、`src/components/LoginSkinControls.tsx`、`src/auth/loginSkinLayout.ts`)。除此之外一律不得使用 700,新增用途必须先改该登记表。

### 等宽 `monoFont`

`Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' })`。**禁止**写死 `'Courier'`。

**只给本身是代码的内容**:代码块与行内代码、命令与工具输出、文件路径、网址与主机、各类 ID / 哈希 / 分支名、验证码与配对码、快捷键、原始日志行。

**数字读数不用 `monoFont`**:时间与日期、用时与计时、计数与进度、百分比、大小、金额、版本号、改动行数(`+12 −3`)都是界面文字,沿用所在角色的字号、字重与字色;数值会原位跳动或需要纵向对齐时加 `fontVariant: ['tabular-nums']`,数字宽度就不会抖。与桌面同一条规则,见 `docs/design-rules/DESIGN.md` §3「Numbers and time」。

### 旧值 → 新 token 映射(迁移时套用)

- 字号:`10→micro` ·`14→bodySmall(15)` ·`19→title(20)` ·`22/23/28→headline`;成句的说明文字不要落在 12,用 `footnote`。
- 行高:`16→caption(18)` ·`20→body(22)或 bodySmall(20)` ·`23→body(22)` ·`24/25/26→subtitle(26)` ·`28/30/31→headline(30)`。
- 字重:`'700'` → 按上面的角色表选 400 / 500 / 600。**已登记豁免域除外**(原生 Markdown strong、登录品牌画布)——那两处保留 `bold '700'`,不要按此条降档。
- 等宽:`'Courier'` 与内联 `Platform.select` → `monoFont`。

---

## 4. 组件约定

### 优先复用 primitives

新组件先去 `src/components/MobilePrimitives.tsx` 找,不要自造按钮 / 行 / 卡片 / 空态。已有:

- 按钮 / 行:`MainWindowActionButton` · `MainWindowActionGroup` · `MainWindowOptionButton` · `MainWindowRowButton` · `MainWindowCardButton`
- 头部 / 条:`ScreenHeader` · `SummaryStrip`
- 指示 / 标签:`StatusDot` · `ActionPill` · `InfoPill` · `MainWindowMetric`
- 空态:`MainWindowEmptyState`
- 其它共享:`CenteredScreen` · `ConnectionBanner` · `MobileVendorIcon`

文本 / 卡片 / 分隔线目前仍在各屏重复定义——这是已知优化点(见执行计划),新代码尽量收敛、不要再新增一份同义样式。

### 设置类分组:说明文字写在卡片外(2026-10-19 用户定稿)

设置页及其二级页统一用 `src/session/SettingsGroupRows.tsx` 的 `SettingsGroup`。对齐 iOS Section footer / Android 列表辅助文字:

- **卡片里只放「名称 + 取值 / 开关 / 箭头」**。成句的说明写在分组下方的 `footer`(13/18 400 `textSecondary`);操作结果、权限被拒、保存失败等临时提示走 `messages`,接在说明后面。行组件不提供 `hint` / `detail`。
- **一组只配一段说明**。同组几行各需说明时拆成几个分组。
- **点不了的入口不摆出来**:检查更新等当前不可用的动作直接不显示,原因写进 footer,不留灰按钮加解释。
- 原地执行的动作行(检查更新、清空日志)传 `chevron={false}`,只有进入子页 / 外链的行画箭头。
- 例外:列表条目自身的元数据(如词典别名)和录入流程里紧贴控件的步骤状态,可以留在行内。
- **「+」面板里的表单(开启协同 / 创建 Worker 等 `ContextSheet*`)同一规则**:`ContextSheetGroup` 的 `footer` 承载说明与校验提示(报错传 `footerTone="error"`),`ContextSheetRow` 用 `value` 放右侧取值、不再把说明塞进行内 `detail`;iOS 下拉行自带行名、分段控件选项自明,分组不再加标题(Android 药丸没有行名,保留分组标题);底部主按钮撑满宽度。iOS 上「+」面板的分组标题用 13/18 600 `textTertiary`(系统默认分组标题在新版 iOS 是大号粗体,由 `ComposerSectionSettingsHeader` 统一换掉);面板底与卡片保持系统玻璃样式,不改实色,以免丢掉原生 sheet 的玻璃过渡动画。
- **开启协同 / 创建 Worker 表单(2026-11-10 用户裁决,与电脑端弹窗同一套内容)**:一张卡片从上到下是角色、交给它的第一件事、一行工具。角色是一排可点的小标签(`ContextSheetChipRow`:iOS 横向滑动,Android 换行),按最近使用排序,末尾加号添加角色;**长按**一个角色经系统确认后移除(措辞与电脑端一致,轻量、不用警告色)。工具行与聊天输入框同序、同形:**左边是只有图标的权限圆钮**(与输入框里的权限圆钮同尺寸、同一套图标与着色,见 §6;点开在旁边列出选项),**右边是模型胶囊**;iOS 上两者与角色标签用同一档底色(`surfaceChip`),标签排、任务文字和工具行左右对齐到系统表单行的文字缩进。点加号后直接聚焦角色名输入。Agent、运行设备等不常改的收在「更多设置」,里面有需要处理的问题时自动展开。角色清单和每个角色记的内容读写任务所在的电脑,手机不存;电脑读不到时只列内置角色,不显示加号、长按无效。实现见 `src/session/ContextSheetCollabView.tsx`、`orcaWorkerRoles.ts`。

### 主题接入模式(强制)

样式随主题变化,**不能再用模块级静态 `StyleSheet.create`**。统一两种写法:

```tsx
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { spacing, radius, typeScale, lineHeight } from '@/theme/tokens';

// ① 样式里的颜色:模块级工厂 + hook
const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    row: { borderColor: c.border, paddingHorizontal: spacing.lg },
    title: { color: c.textPrimary, fontSize: typeScale.title, lineHeight: lineHeight.subtitle },
  });

function Foo() {
  const styles = useThemedStyles(makeStyles);       // 按当前色板缓存,热路径零分配
  const { colors } = useTheme();                    // ② JSX 内联色
  return (
    <View style={styles.row}>
      <ChevronLeft color={colors.textPrimary} size={iconSize.lg} />
    </View>
  );
}
```

> ⚠️ **`makeStyles` 必须是模块级常量**(身份稳定)。在组件体内内联定义会让 `useThemedStyles` 的 WeakMap 缓存每次 miss,退化成每帧新建 sheet,拖垮 `MessageRenderer` 这类热路径。
> 叶子 helper 函数若要用颜色,把 `colors: ThemeColors` 作为参数传进去,别从模块级 `colors` 取。

### iOS 外壳 vs Cindy 内容

- **任务行滑动（2026-10-24 用户裁决，iOS / Android）**：右滑提供已读与置顶，全滑默认标记已读；左滑提供选项与归档，全滑归档。跨端组合沿用已有方案：已读用青绿色底上的虚线圆（Lucide `CircleDashed` / SF Symbols `circle.dashed`，2026-11-20 用户裁决；收件箱把左滑的归档换成单勾「完成」后，原来的已读单勾会与它混淆，虚线圆表示未读圆点被清掉），手机与任务胶囊同步，归档沿用手机版的蓝色归档盒（`Archive` / `archivebox`），置顶为橙色图钉，选项为中性灰省略号。Mobile 的已读底色独立加深以保证白色图标对比度，数值由 `swipeActionRead` 管理；不把灵动岛深色背景上的高亮色直接复制到手机浅色背景。
  拉过两个按钮的宽度后，主按钮（右滑的已读，左滑的归档／取消归档／完成）跟着拉长，贴到随任务行外移的次按钮旁边，中间不留空，这一段只有图标；越过全滑阈值后主按钮盖过次按钮铺满露出区，并在图标旁淡入该动作的名称（16/22、500、`swipeActionText`，单行，放不下省略），iOS 同步让主图标做一次轻弹确认（1 → 1.12 → 1，遵循减弱动态效果），表示此时松手即生效（2026-11-20 用户裁决）。
  全滑阈值按实际行宽取 `clamp(160pt, 55% 行宽, 248pt)`（`useTaskRowSwipeWidth.ts`，iOS / Android 共用）：手机竖屏与窄侧栏保持 55% 比例且不低于 160pt；iPad 全屏／横屏等宽行封顶在 248pt（比 148pt 双按钮面板多出整段 100pt 缓冲带），单指／单手拇指即可顺手触发；iOS 严格所见即所得——仅以位移触发（短滑甩手不借惯性误触），一旦动作文字（「完成」「归档」「已读」）出现即落锁，松手必生效，同时在落锁后保留 12pt 回拉迟滞吸收抬手微移，往回拉过迟滞区文字立即消失即取消；左滑完成／归档松手后按钮原地生效（`hold`）并随列表就地收拢，不再把按钮拉长到整行宽度，左滑取消归档与右滑已读直接归零回位（`close`）。
  Android 任务行、项目标题与设备管理行共用 `ClassicSwipeable` 的 16pt 横向激活／纵向失效边界：纵向先越界时交回列表，横向先激活后继续正常跟手；iOS 原有识别实现不变。

- **项目标题滑动（iOS / Android）**：仅标题整行横移，展开的子任务不随之移动。左滑露出「新建任务」，超过全滑阈值（与任务行共用按实际行宽计算的 `clamp(160pt, 55% 行宽, 248pt)`）松手打开预填项目电脑与目录的新建页；发送后才创建任务。右滑露出「全部任务」「搜索」，必须点按，搜索限定当前项目并聚焦输入框。点标题继续展开／收起，已有滑开行时先收起操作；自定义排序仍为长按后纵向拖动。项目与任务共用滑动互斥注册表，滚动收行，左屏缘保留返回手势。动作沿用普通任务的圆形到胶囊形态，按钮直径为 56pt，间距使用 spacing.md、图标使用 iconSize.swipeAction；使用双模式 token，并通过标题的无障碍动作提供等价入口。只对有明确电脑和目录的项目启用，不把对话或 Cindy Make 聚合组视为单一目录。实现见 `src/session/SwipeableProjectHeader.tsx`、`HomeSurface.tsx`。
- **首页导航共用组件（2026-10-13，2026-10-24 收为单一首页）**：iOS 首页调用 platform/chrome/HomeStackHeader，统一系统导航栏、菜单按钮与居中标题宽度；顶部模糊背景由首页路由绘制一层。页面只提供标题内容、菜单动作和右侧工具；任务标题保留长名称避让。列表、安全区、滚动指示器和下拉刷新只计算一次顶部占位。手机不再有任务／伙伴两种首页与切换转场，伙伴以任务首页的伙伴段呈现。普通页面、聊天身份栏、面板及 Android 导航暂未纳入这一批，不视为全端迁移完成。

iOS 新增与改造界面遵循 [iOS 原生界面规范](../../../docs/design-rules/ios-native-design.md)。该规范区分系统容器、原生控件和 Cindy 业务内容；取代原先“复杂内容面板一律使用 SheetSurface”的规定。

- 首页和简单页继续使用系统导航栏。任务页采用原生操作控件与透明标题布局，按首页实际导航中心对齐；保留返回锚点及 testID。
- iOS 弹层优先使用系统 BottomSheet，表单和操作分组优先原生 Form / Section 或分组 List。左滑任务选项已有 BottomSheet + List，可参考其关闭生命周期。任务详情与搜索的高度、材质及入口顺序见新规范。
- 消息、Markdown、代码和复杂业务内容可继续用 RN 与主题 token；业务图标保留原有 Lucide。系统导航符号由原生控件提供。不得用“原生外壳”概括成“整页已原生化”。
- 系统管理的圆角、字体、材质与反馈保留系统默认，不强制套自绘圆角档位或零阴影约束；自绘内容继续遵守本文 token 规则。
- 模型／权限、Context、账号切换等存量自绘面板列为渐进迁移项，不因本规范批量重写。Android 与必要兼容回退继续复用现有基础组件，不降低业务能力。
- 首页的显示与筛选菜单使用原生 UIMenu。设备范围菜单复用设备详情的图标，支持自动识别、项目预设和相册图片，当前范围以勾选替代图标。左侧抽屉与文件浏览顶部的存量实现需分别审查。
- Android 首页任务行「选项」采用现有 Expo UI 的 Compose `ModalBottomSheet`
  （`SessionActionSheetFrame.android.tsx`）：原生容器负责拖动、遮罩、系统返回与关闭动画，
  任务标题、Lucide 图标和标签操作继续复用 RN 内容及双模式 token。关闭动画完成且容器卸载后，
  才通过 `onClosed` 打开重命名或删除确认；不得用固定延时推测原生动画结束。
  窄屏、横屏和标签展开时内容可滚动，系统容器保留平台几何，自绘内容仍遵守本文排版规则。
  账号切换、权限、标签、消息操作、分支和浏览器菜单等单层面板通过 `SheetModal.nativePresentation`
  复用 Material 容器。折叠屏分区、浮动布局、二级返回与未保存表单继续保留兼容外壳，
  不把不同关闭回调合并。设置、模型、权限和 Context 的普通行保留 RN 实现，
  复用既有主题、排版、禁用态、独立配置按钮与业务回调，不为静态表单逐行嵌套 Compose Host。
  Android 模型目录通过 `FlatList` 按可见范围分批挂载 RN 行，分组标题与模型共用列表；
  使用 `SheetSurface.renderScrollContent` 替换内容滚动层，不能嵌套同向 `ScrollView`。
  搜索或来源变化须滚回首条结果，配置入口与模型选择仍是独立点击目标。
  新建任务的设备、工作区和远程目录选择复用 RN `NewTaskSelectionRow`；设备使用原生底部弹层，
  目录仍在同一兼容弹层内逐级返回，盘符通过原生菜单切换，继续调用被控端目录接口。
  开关和普通文本输入原本已是原生控件；富文本编辑器不属于此次迁移。
- **Android 交互跟随 iOS**（2026-09-27 产品裁决）：入口位置、顺序、分组、显示哪些信息与输入校验以 iOS 为准；外观保持 Android 平台实现，不照搬玻璃。贴着控件弹出的菜单统一走 `NativePullDownMenu`，Android 通过 `AnchoredPullDownMenu.android` 使用现有 Expo UI 的 Material `DropdownMenu`，保留分组标题、勾选、禁用、危险操作、子菜单返回行及 `keepPresented`。弹出定位、滚动、焦点及动画交给系统；外部点击和系统返回收起原生菜单。触发器整块是一个读屏按钮，触发控件禁用时不挂菜单。例外是伙伴私聊气泡的长按菜单：气泡里有引用、链接和横向滚动，菜单不能接管整块触摸，改由调用方用同一个 RNGH 长按手势识别后，以受控方式（`open` / `onOpenChange`）打开 `AnchoredPullDownMenu`。自绘实现保留用于兼容，不使用能力不足的基础 PopupMenu 替代。
  原生菜单首次使用时创建 Compose 容器，随后随触发器复用；收起只修改 `expanded`，保留系统关闭动画，避免每次点击重建整棵原生树。锚点的 RN 外层使用 `pointerEvents="none"`，防止关闭后的容器挡住触发器；弹出窗口独立接收菜单点击。验收必须覆盖关闭后再次打开、外部点击和菜单项选择，不能只验证首次呈现。
  可勾选菜单项在原生弹出窗口中使用 `RNHostView` 承载一个 RN `menuitem`，通过 `accessibilityState.checked` 表达选中、未选中和半选，禁用态与整行点击共用同一节点；勾号只是装饰，不能代替无障碍语义。现有 Compose modifier 未提供完整三态设置，不增加第二个可点击复选框。回归见 `androidMaterialMenu.test.tsx`，模拟器须核验真实节点。

首页「所有任务」下拉只负责范围筛选：点设备名直接切换到该设备的任务，不得为补充管理动作改成设备子菜单或增加一次确认。设备详情、重命名与删除集中在左侧抽屉的「设备管理」页；列表不画进入箭头或重命名图标。所有设备无论在线、离线或未开启远程控制，都能点进资料详情，再重命名或删除；右滑显示重命名、左滑显示删除，删除需系统确认。iOS 使用系统原生列表与滑动操作。删除使用服务端接口，在线设备当前需先离线才能删除，不以本地隐藏代替删除。iOS 原生菜单与自绘回退、Android 遵守同一交互边界。

---

### 首页项目顺序稳定性

首页先恢复同账号、同设备范围与筛选条件下的列表缓存及显示顺序，再展示首屏；本地读取沿用
有时限的启动读取，不等所有电脑联网。没有缓存时，首个完成的设备列表批次可以先显示。
加载和停留期间，主列表已有行保持相对位置，新行追加，删除的行移除；标题、状态与未读数
继续使用最新数据。活动时间、优先级、迟到的主机手动排序只更新候选顺序，不抢走用户正在点的行。
下拉刷新完成、切换排序／筛选／设备、重新进入列表（含回前台）时应用最新候选顺序；用户
手动拖动立即生效。抽屉卸载后重开也算重新进入，磁盘种子仅用于冷启动；刷新等待覆盖主机排序
已有的有界重试，取消后不再发起下一次读取。置顶区保留原有行为。显示顺序不回写主机手动排序账本，随现有账号隔离的
首页快照一起去抖落盘，登出一并清理。实现见 `src/session/homeStableOrder.ts`，回归见
`src/__tests__/homeStableOrder.test.tsx` 与 `mobileHomeListCache.test.ts`。

### 首页任务列表：设备段头、身份卡与状态过渡（2026-12-05）

对齐桌面任务栏改版后的手机端外观与动效。结构与逻辑沿用既有实现，这里只约定长相和动法。

- **一张网格**：设备段头、项目行、任务行共用同一组竖线。段头高 36pt，箭头（14）与设备图标（16）各自居中在
  22pt 图标列里，正好落在下方项目行的箭头列与文件夹列上；设备名 13/18 medium `textSecondary`，与项目名左对齐。
  离线设备整行 0.55 透明度，行尾「离线」12/18 `textTertiary`。折叠后行尾 18×18 状态槽显示该设备的聚合状态。
  任务行双行 70pt、单行 52pt。
- **身份卡**：任务长按 / 左滑面板顶部（`SessionContextHeader`）与设备面板顶部（`DeviceSectionContextHeader`）
  是同一种外形：左侧 44pt 图块（项目图标；对话与设备用 `surfaceChip` + `radius.container` 的字形图块），右侧文字列。
  任务卡三档文字：标题 16/22 semibold `textPrimary`（最多两行）→「项目 · Harness」13/18 `textSecondary` →
  设备、用量、自动化、伙伴、派生来源等事实 12/18 `textTertiary`，小图标与文字并排、不加底色、不用标签块。
  设备卡第一行「型号 · 系统」15/20 medium，第二行 6pt 状态点 +「在线 · 链路 · 传输 · 延迟」12/18 `textSecondary`。
  卡片自身不画底色，由所在面板的分组承载；iOS 原生分组内左右不再加内边距，图块左缘与下方操作行对齐。
- **设备图标编辑**：顶部居中的 88pt 预览图块 + 设备名 17/26 semibold + 当前选择说明 13/18 `textTertiary`；
  图标网格按面板宽度取整分列（每列不少于 52pt，最少 5 列），格子均分整行，触控格 44pt；
  选中 = `surfaceChip` 底 + 1.5pt `textPrimary` 描边，不再叠角标；「自定义图片」是整行 44pt 的 `surfaceChip` 胶囊。
- **动效**（只动 transform / opacity；减弱动态效果或偏好未知时直接落到终态）：
  - 分组箭头随展开 / 收起旋转 90°，时长与曲线取 `listDisclosureMotion`（225ms 二次缓出），和下面拉开的行是同一个动作。
  - 行尾状态位（转圈 / 状态点）与折叠聚合灯在状态切换时由 0.6 缩放淡入（`motionDuration.base` + `motionEasing.out`）；
    只在挂载之后的真实变化上播放，滚动带出的新行不播。
  - 运行中的项目图标外环：出现时由 1.14 收拢淡入（`base`），结束时淡出（`exit`）后卸载；呼吸节奏不变。
  - 图标编辑器：预览图块新旧图标交叉淡化（进 `base`、出 `exit`，缩放 0.86）；选中底 `fast` 淡入淡出；
    每次改选一次 `selection` 触感。
  - 「列表 / 单行」显示密度切换走列表过渡，行高平滑收放。
- 实现见 `src/session/listMotion.tsx`、`HomeListVisuals.tsx`、`SessionContextHeader.tsx`、
  `DeviceSectionContextHeader.tsx`、`src/device-link/DeviceIconEditorSheet.tsx`。

### 伙伴列表行与伙伴卡片(2026-09-29 定稿)

伙伴页的行与聊天里的卡片各有一个共享组件,新入口直接复用,不要另画一套:

- **列表行 `CompanionListRow`**:私聊与群聊同一种行。行高 78,头像 44(群为双人叠放 `BotGroupDuoAvatar`),
  分隔线只画在文字列下方(从 72 到屏幕右缘)、最后一行不画；右上保留时间，第二行显示预览。
  收起头像统一为 48；列表和收起态均在右下角使用 10 实心点 + 2 隔离边，与 Desktop 共用尺寸及判定。
  首页收起态头像下的伙伴名与群名统一为 12/18 medium（500）`textPrimary`，已读与未读保持相同字重和字色，未读由头像状态点表达。
  状态优先级为待确认、异常、工作中、已完成且未读、普通未读、无状态；读到答复后清完成点，阅读不能清待确认点。
  不叠工作外圈或右侧重复蓝点；有准确未读数量时保留数字。离线头像降透明度；同名伙伴加「· 电脑名」。
  首次读取慢时显示同几何的骨架行。
- **聊天顶栏 `ChatIdentityHeader`**:私聊与群聊共用。返回 + 32 标记 + 标题 16/22 600 + 副标题 12/18
  三级色 + 操作入口；私聊副标题保留设备名,离线时前面加「离线 ·」。伙伴在设置前显示四宫格近况入口，
  复用 44px 按钮、18px 图标与语义颜色；四宫格和身份区打开同一份 `CompanionGlanceSheet`，设置仍打开伙伴资料。
  电脑默认只显示当前运行的一台，其余在线与离线电脑统一收在「显示更多（数量）」里；可展开与收起，重新打开近况默认收起。
  近况沿用电脑、近期任务与输出内容：点任务进入所在电脑上的原任务页，点 PR 直接打开对应 PR 链接。
  群聊的身份与设置行为不变。伙伴待办已移除，不恢复待办或添加通话入口。
- **卡片外壳**:`surfaceElevated` 底 + 1px `border` + `radius.container` + 内边距 16。眉题 13/18 medium 二级色,
  标题 16/22 medium,状态行 13/18 二级色;只有运行中(`statusAccent` 呼吸)与失败(`statusError`)带颜色。
- **卡片按钮 `CompanionCardButton`**:高 38(hitSlop 补到 44)、pill、15/20 medium,**文字始终居中**;一行里等宽
  平分,次要在左、主操作在右;次要按钮用 `surfaceChip` 填充不加描边。不要在卡片里写 `textAlign: 'left'` 的按钮。
- **群内执行与确认（2026-11-09，按 PC 语义适配手机）**：手机群消息作者、执行中伙伴、分工／讨论条目与下一位的名称按用户选择试用 400；字号、行高和状态层级不变，卡片标题和按钮仍为 500。原生分工按钮采用 38pt 可见胶囊、15pt medium 字体，胶囊外保留 44pt 命中区域；次操作用 chip 底色。分工、讨论保留卡片。分工开始后姓名与状态同一行，说明紧随其下，不再给状态另起整行；待开始不拆开姓名与任务说明。讨论每行头像与姓名居中，状态和跳过统一收在行尾，普通行 44pt，不叠加头像顶部偏移或行内外两层留白。下一步／重试的人员与末尾操作放在同一横行并垂直居中：左侧「下一步＋头像＋姓名」，右侧「结束／继续（或重试）」；短名不拆行，长名在可用宽度内单行省略，保留完整无障碍名称。分工的完整步骤说明另放在这行下方，不把操作按钮单独推到下一行，也不使用等宽大按钮。支持远控的电脑为自己发起且可管理的未结束分工提供本机自动交接开关，旧电脑／直连不提供假开关。群停止在过程折叠外。手机暂时隐藏跳到原任务页的「看过程」文字入口，群内过程仍可展开／收起。`InteractionPanel` 的伙伴权限／提问卡采用 PC 的标题层级、带描边的选项组与按内容宽度排列的末尾操作，次要透明描边、主操作在后，长文案可换行；视觉按钮 38、触控补到 44。权限卡标题为请求伙伴，操作种类放次级行；提问优先展示题目标签。手机当前仍为选择后提交，与 PC 的交互差异尚待对齐。其它仍使用 `CompanionCardButton` 的卡片沿用上一条规范。
- **动效**:新消息与卡片用 `CompanionEntering` / `CompanionFadeIn`(RN `Animated`,原生驱动,只动 opacity /
  transform,系统减弱动效时静止);工作中用 `CompanionPresenceRing` + `ThinkingDots`,不另写循环动画。

### 待发送气泡（2026-10-21 定稿，任务与伙伴私聊共用）

`PendingSendBubble` 是自己刚发出、还没被确认的消息。稿件：`Designs/cindy/send-bubble`（选定 B 方案）。

- **一直是实色**：点发送当帧上屏，与正式气泡同款；网络往返、排队、等电脑都不变灰。只有「正在下方输入框编辑」时淡化。
- **状态只放两处**：气泡左侧图标（转圈 = 发送中 / 上传中，队列图标 = 排队中，时钟 = 等电脑或网络，红色感叹号 `statusError` = 失败），以及气泡下方那一行。送达后正式消息的「复制 / …」占的就是这一行，所以前后行高不变、列表不跳。
- **本机刚发出的消息**：0.6 秒内不出任何状态，慢了才淡入转圈；入场上浮一次，确认时不重播。
- **下方那一行**：排队中「排队中 | 插话 编辑 取消」；失败「未发送 | 重试 删除」，有具体原因时原因写在下面；等待电脑时显示「连上〈电脑名〉后自动发送」，同账号电脑提供「立即重连」，可取消的消息保留「取消」。文字 13/18，按钮命中区补到 44。报错文字保持黑白（`errorText`），只有左侧图标是红色。
- **带图**：每张图自己转圈；只有那张没传上去的图上显示重传按钮。
- **点发送先收起软键盘（2026-11-18 初版；2026-12-01 改为点按即收）**：任务页、新建任务页、伙伴群聊及交互卡文本回复在点击发送通过同步校验后（Android WebView 在捕获当前组字快照后）立即失焦并收起软键盘，不等附件上传或网络往返。新建任务页有图片附件、伙伴群聊等待在途上传时保留无键盘的附件托盘卡片以显示上传进度与离开提醒；其余场景收回单行简洁态。等待期间用户重新点入输入的内容不会被完成回调打断，发送失败时草稿与附件保留供重试。

### 任务页关联 PR 横条（2026-12-05，P5-2 用户裁决：仅手机端）

`SessionPrStrip` 与协同条、回到主任务条同一停靠层，紧贴输入框上方（运行状态行之下、编辑 / 排队编辑条之上），与下方元素保持 8pt 间距；运行状态行出现或消失都不推动卡片条。一眼看清本任务并行的多条 PR，不必打开右上菜单。菜单里的 PR 入口保留不变。

- **只在有关联 PR 时出现**：没有 PR 时不渲染、不占高度；键盘弹起、待处理请求占用输入区、分享选择时只收起界面，数据照常保留。可见范围与菜单 PR 入口一致（共享任务访客、伙伴托管任务、Orca Worker 不显示）。
- **单行横向滑动**：卡片高 52pt，宽 160–240pt 随标题伸缩，最多 10 张，不显示滚动条。卡片与目标胶囊同款：`surfaceElevated` 底、hairline `border`、`radius.container`，按下透明度 .72，零阴影。
- **顺序**：用户固定 / 手动排过的在前；其余进行中（开放、草稿、状态未知）排在已合并 / 已关闭之前，同组按最近出现。
- **卡片内容**：左侧状态图标复用 `prStatusVisual`（形状 + 颜色双编码）；第一行标题 13/18 500 `textPrimary` 单行截断（取不到状态时显示 `owner/repo`）；第二行编号 12/18 400 `textTertiary`，后接 3pt 高的分段 CI 细条（通过 `statusDone`、跳过 `borderStrong`、失败 `statusError`、进行中 `statusAccent`，宽度按数量占比，底色 `surfaceChip`），末尾一个形状提示：有失败 `CircleX` + 数量，否则有进行中 `Clock` + 数量，全部完成 `Check`。没有检查时不画空条，改为「编号 · 状态词」。
- **点按**：打开由关联身份推导的 PR / MR 页面（与菜单入口同一 `sessionPrUrl`），打不开时系统提示；无障碍标签读出仓库、编号、标题、状态、冲突与各类检查数量。
- **数据**：复用 `git-context:pr-refs:list` 与 `git-context:pr-status` / `mr-status`，不新增协议。可见且在线时按 90 秒轮询，任务更新或手机上编辑关联最快 10 秒补查引用。已合并的 PR 不再重查状态；每轮最多查 10 条，已结束的卡片让出后续轮次的查询名额，不会一直挡住更早的进行中 PR。离页、退到后台或设备断线时停止后续查询。实现见 `src/session/SessionPrStrip.tsx`、`src/session/sessionPrStripModel.ts`。

## 5. 间距 / 圆角 / 触控 / 安全区

- **间距 `spacing`**:`xs 4 · sm 8 · md 12 · lg 16 · xl 24 · xxl 32`(基数 4)。避免 `2 / 6 / 13 / 17` 这类裸数字;1-2pt 的微调若实在需要,集中、少量、写注释。
- **圆角 `radius`**:四档阶梯——`micro 4` / `control 8` / `container 12` / `pill 9999`(定义与各档用途见 `src/theme/tokens.ts`,守护测试 `designTokenDiscipline.test.ts` 拦截字面量与 token 算术)。**禁止**阶梯外值。
- **触控目标**:主操作命中区 ≥ 44×44(iOS HIG)。可见图标可小(14–18),用 `hitSlop` 或不可见外层把热区补到 44。
- **任务页侧边系统栏**：系统导航移到左／右侧时，紧凑任务页标题行在顶部安全区之外至少保留 `spacing.md`（12pt）留白；常驻任务列表布局保留已有 `spacing.lg`（16pt）。输入框下沿继续使用系统底部安全区 + `composerGeometry.restingGap`（8pt），不因系统手势条隐藏而扣除安全区。
- **安全区**:屏幕根用 `SafeAreaView`(react-native-safe-area-context);需要精确 inset 用 `useSafeAreaInsets()`。键盘遮挡用 `KeyboardAvoidingView` + inset,务必开软键盘实测。

---

## 6. 图标

- 库:**lucide-react-native**(统一,不混用其它图标库)。
- **图标选择必须与桌面版保持一致**:同一动作 / 语义,手机和桌面用**同一个** lucide 图标。新增图标前先去桌面对应组件确认它用的是哪个(如权限模式用 `Hand`/`CodeXml`/`ClipboardList`/`Sparkles`/`LockOpen`,见桌面 `new-chat/PermissionSelector.tsx`),**不要**另选近似图标。这样跨端心智模型一致。
  - 已沉淀的对齐映射:权限模式的图标见 `src/session/permissionPresentation.ts`，严格对照桌面 PermissionSelector；所有档位统一中性色。
  - 权限选择（2026-11-11）：收起时保留纯图标；列表用简短说明解释哪些操作直接允许、哪些由谁审批。自动审批明确说明由 AI 模型审批、可能需要额外等待，必要时由用户确认。直接选中完全访问后即生效，不追加确认弹窗。
  - **伙伴私聊回复**：消息下方的回复按钮使用 `ChatReplyIcon`，与 Desktop 共用同一款扁圆、下尾的纯气泡路径。复用原「添加到对话」操作，并从伙伴更多菜单移除重复入口；普通任务的「添加到对话」仍用 `MessageSquarePlus`。手机尚未提供的群聊／话题引用回复入口不因此新增。实现见 `src/session/CompanionMessageActions.tsx`。
  - **模型下拉对齐桌面 provider-aware 结构**:同一 model 可挂多家「供应商(来源)」,选行 = 选「来源 + 模型」,选择经 device-link 把 `model + providerId` 路由到被控端。**复用 `@cindy/model-providers` 的 `buildProviderSections` 作分段唯一真相**(`src/session/providerModelSections.ts`),被控端供应商目录经隧道 `maker:provider:list` 取(`src/device-link/useDeviceProviders.ts`);0 供应商 / 旧被控端回退 capabilities 扁平列表。**来源 mark 与桌面同源**:三个内置供应商(Claude / Codex / XD)用官方单色 SVG mark(path 常量在 `src/components/vendorIconPaths.ts`,与桌面 ClaudeMark / CodexMark / XDIncMark 逐字同源),自定义供应商回退首字母 monogram(`MobileProviderMark`)。早期「手机故意不搬品牌 SVG、全用 monogram」的决策已在「模型选择列表与桌面完全对齐」改造(2026-07)中推翻:react-native-svg 本就在依赖里,复制 path 常量零成本,而跨端一眼可辨的来源图标价值更高。唯一保留差异:monogram 容器用 pill 圆角(桌面 4px 方盒)——圆角走 §5 手机圆角阶梯,不引入阶梯外值。
  - **Agent 身份与厂牌分槽**:`MobileAgentMark` / `MobileVendorIcon` 只表示运行时 Agent，使用 Claude Code 像素脸或 Codex CLI `>_` 多瓣花；Anthropic / OpenAI 来源与模型品牌继续由 `MobileProviderMark` / `MobileModelIconMark` 表示。两类 mark 即使名称相近也不得互换。
- **设备「已撤销访问权限」状态**:控制端(手机)被某台被控电脑撤销访问时,设备 chip 用 `Lock` 图标(`colors.textSecondary`)替代状态圆点 —— 与「离线 / 未开启远控」的灰圆点明确区分,读作「被锁在外」,且不引入非调色板色(遵守 §1 灰度 + teal/orange 约束)。**无桌面对端**:桌面是被控方(管理「允许哪些控制器」),没有「控制器被撤销」这一侧视图,故此处不套用「与桌面同图标」规则。点按该 chip 弹 `RevokedAccessTip`(说明 + 「重试访问」),重试复用 device-link 探测路径(成功经 `withAccessRevokedHandling` 清除本地撤销标记);重连 / 回前台也会静默重试自愈。
- 移动端可以比桌面**更省**:紧凑工具栏里的触发器只放图标、不带文字标签(桌面 PermissionSelector 是图标+文字,手机为省空间只留图标);但展开后的下拉面板仍按桌面给出图标 + 文字 + 选中态的完整选项。
- 尺寸走 `iconSize`:`xs 12 · sm 14 · md 16 · lg 18 · xl 22 · xxl 26`(`md`/`lg` 最常用)。避免 17 个散乱尺寸。
- `strokeWidth` 统一约 2。
- 颜色走 token(`colors.textPrimary` / `textSecondary` / `statusAccent` / `permAutoAccent` 等),不写死。
- 会话 Agent 身份图标走 `MobileVendorIcon`；provider / model 厂牌图标分别走 `MobileProviderMark` / `MobileModelIconMark`。
- **底部浮窗按平台承载**：iOS 新增与迁移优先系统 sheet，详情默认中等高度、短工具按内容高度，具体见 iOS 规范。Android 和尚未迁移的兼容实现继续复用 `SheetModal` / `SheetSurface`，不另造自绘外壳；其二级内容保留单 Modal 内导航。不同面板之间等待关闭回调后再呈现，避免叠加遮罩。
- **创建群表单（2026-10-28 用户修正）**：iOS 使用展开的系统 page sheet 与 UIKit 导航栏，正文采用不透底的主题 surface。左侧为系统关闭图标按钮，右侧为文字创建按钮，均保留中性玻璃底；创建不用蓝色或 prominent 填充。标题、按钮几何与交互由导航栏负责，不在内容里用自定义标题行模拟 toolbar。表单可滚动并避让键盘，呈现完成后聚焦群名；有草稿或提交中禁止滑动关闭，显式关闭沿用丢弃确认。

---

## 7. Do / Don't

**Do**
- 页面背景用 `surface`,抬层用 `surfaceElevated`,chip/选中用 `surfaceChip`。
- 圆角按 §5 阶梯选档:交互元素 pill(9999)、卡片 / 容器 12、卡片内层控件 8、微元素 4。
- 颜色 / 字号 / 行高 / 圆角 / 图标尺寸全部走 token。
- 主题色走 `useThemedStyles` / `useTheme`,跟随系统 light/dark。
- 复用 `MobilePrimitives`,优先减法。

**Don't**
- ❌ 写死 hex / rgba / `'Courier'`(dark 下不变色 / 字体不统一)。
- ❌ 未登记的阴影（首页主菜单抽屉例外见 §1）。
- ❌ 阶梯外圆角(0 / 3 / 6 / 28 等)与字面量圆角。
- ❌ UI chrome 字重 > 600(已登记豁免域除外:原生 Markdown strong、登录品牌画布)。
- ❌ 在组件体内内联定义 `makeStyles`(破坏缓存)。
- ❌ 渐变、装饰性插画、品牌色泛滥。

---

## 8. Token 速查 + 选择规则

**背景层选择**:页面=`surface`;浮起的卡片/输入框/弹窗=`surfaceElevated`;chip/pill/选中行=`surfaceChip`;hover/pressed 用透明度(`pressed: { opacity: .72 }`)而非新色。

**文字层级**:主=`textPrimary`;次=`textSecondary`;三级=`textTertiary`;占位字=`textPlaceholder`;深底上的字=`ctaText`(不要用 `surface` 当字色)。主界面中性字色只有这五档,不要新增一次性灰。字重按 §3「字重与字色按角色搭配」选,浅色字不配粗字重。

**CTA**:主操作填充 `cta` + 文字 `ctaText`(dark 自动反相);次要操作用边框 + `textPrimary`。

**字号角色**:见 §3 字号表——短元数据 `caption`、成句说明 `footnote`、次级正文与代码 `bodySmall`(代码配 `monoFont`)、主文字 `body`、对话 `bodyLarge`、列表标题 `subtitle`、页面标题 `title`。

### 迁移 / 新建 checklist
- [ ] 每段文字都能在 §3「文字规范速查」里找到角色,字号 / 行高 / 字重 / 字色整行一致(例外已登记)。
- [ ] 颜色全走 `useThemedStyles(makeStyles)` + `useTheme().colors`,无裸 hex/rgba。
- [ ] `makeStyles` 在**模块级**定义。
- [ ] 字号 / 行高 / 字重 / 圆角 / 图标尺寸全走 token,无裸数字(必要微调写注释)。
- [ ] 等宽用 `monoFont`,且只给代码类内容;时间、计数等数字读数用界面字体,需要对齐时加 `fontVariant: ['tabular-nums']`。
- [ ] 无未登记的阴影（首页主菜单抽屉例外见 §1）、无阶梯外圆角、**UI chrome 字重 ≤ 600**(已登记豁免域除外:原生 Markdown strong `src/session/MessageRenderer.tsx`、登录品牌画布 `app/(auth)/login.tsx` / `src/components/LoginSkinControls.tsx` / `src/auth/loginSkinLayout.ts` —— 这两处保留 `bold '700'`,验收时不要按 ≤ 600 降档)。
- [ ] 复用了 `MobilePrimitives`,没有重复造按钮/卡片/空态。
- [ ] 在模拟器 light + dark(Cmd+Shift+A)都目检过。

---

**交叉引用**:桌面权威规范 `docs/design-rules/DESIGN.md` §2(颜色)/ §3(排版)/ §10(token 架构),设计文档目录见 `docs/design-rules/cindy-design-system.md`。本文是其轻量移动版;色值由移动端独立决定,规则见 `DESIGN.md §15.13`。

### 群邀请 V9（2026-10-28 用户批准）

邀请身份区采用居中 88pt 成员头像集合；1–5 槽沿现有群头像叠放语义，并将可见轮廓居中。
新增 `typeScale.inviteTitle`（22）仅用于邀请群名，配 `lineHeight.listTitle`（28）、semibold；
人数和邀请人仍为 13/18。其他字号角色不改。内容与主操作左右 24pt，输入框外层为 Cindy
50pt 胶囊、内部左右 16pt；编辑、选择、粘贴、清除和键盘由 iOS 原生 TextInput 承担，
胶囊不是 UIKit 默认 borderStyle。输入只用内容高度 detent，大字/横屏使用 large 并可滚动。
加入中保留身份、关闭和修改链接的位置，关闭与修改仅禁用；主 CTA 用不降对比度的原生
ActivityIndicator。未知结果保留原有退出/修改/同 operationId 重试语义。永久或未知有效期
不占位，只有真实有限期显示日期。Android 保留现有键盘适配 sheet，仅复用上述身份和操作。
原生验收由主控统一完成；独立 SwiftUI 设计样张不等于产品 RN 运行证据。

### 远程桌面适配与手势（2026-11-07）

「适配屏幕」与声音、后台运行同级，使用 Fullscreen 图标；选中状态沿用本机按被控设备和显示器保存的分辨率偏好。方向跟随系统，不再提供手动旋转按钮。开启后，旋转、折叠和复古外观切换按实际画面区域调整电脑分辨率；布局稳定 200ms 后才发起调整，请求期间发生变化只采用最新区域。

内屏竖向适配保留顶部返回按钮、底部工具栏及各 16pt 留白；Duo 外屏和展开后的横屏使用完整画面，系统安全区仅用于安排控件。复古外观按显示器玻璃开口适配，不能让旧的电脑长宽比反过来决定开口。

触屏模式下，画面在适配大小及以下保持居中，放大后可拖动查看局部。手势过程中不吸附；捏合的全部手指松开后，大小在适配大小的 80%～120% 内时，以 280ms 动画恢复到适配大小并居中。这里的 1:1 指适配大小，不是电脑像素与手机像素一一对应。偏离更远则保留缩放大小。

在允许自由平移的浏览模式下，适配大小的画面按水平、垂直方向独立吸附：距离中心不超过对应可用画面尺寸的 20%（每轴最多 96pt）时，松手后对齐该轴；更远仍可停留。新触摸立即中断动画，减少动态效果时直接到达目标。实现与回归见 `src/remote-desktop/RemoteDesktopScreen.tsx`、`packages/maker-shared/src/remote-desktop/viewerRuntime.js` 及 `screen.test.tsx`、`viewer.test.ts`。

### 折叠态远程桌面默认键盘（2026-11-01）

竖向半折叠时，下半屏默认是跟随 Light/Dark 主题的完整键盘与触控板，替代原来的 Macintosh II 复古外观和工具栏。
顶行是无键帽的图标条：esc、桌面级快捷键、撤销、重做、fn 和手机输入法入口。图标条高度取一行按键的 0.74 倍，不高于按键行（2026-11-07 用户决定）；触控板固定占下半屏可用高度的 32%（不低于 96pt），其余给按键。桌面级快捷键按被控电脑系统变化，按住图标时显示名称。
顶行右端是剪贴板和控制面板。触控板按 1.9:1 居中，两侧留白；可见面板之外的掌托区域同样移动指针。
修饰键点一次作用于下一个键，点两次锁定，再点一次取消；按住则与同时按下的键组合。单独点按不发给电脑。
默认键盘使用 8pt 圆角、3pt 键缝和跟随主题的浅键帽，行程 1.25pt。字号用 `body` 与 `micro`，数字主字和 Shift 副字分开排印。
顶部保留与复古外观相同的 44pt 左右滑动切换栏（2026-11-06 用户决定），从折痕处开始、覆盖折痕下的安全边距，按键紧接在它下面；「控制」面板里也能切换外观。

所有远程键盘共用一套布局和输入逻辑（`RemoteKeySurface`）：
- 复古外观只保留标准键盘（`classic`）：13 列错列键位、印刷文字键帽、没有图标条，工具栏照常显示。键盘按宽度定成近方形，机身底座按键槽九宫格贴合，手掌区留给控件和工具栏。其余按键从工具栏的键盘按钮进入。
- 非折叠屏「电脑键盘」宽度不足 560pt 时用紧凑布局：字母页 10 列，符号和方向键放到 `#+=` 页，F1–F12 与 Home 等由 fn 层提供；更宽时与折叠态相同。
- 面板顶部是两种键盘共用的一条 44pt 栏：左边切换键盘，右边剪贴板和收起，中间的键随模式变化。系统键盘模式下中间是 esc、Tab 和方向键。
- 切换时栏和画面不动：电脑键盘的高度取该方向上系统键盘最近一次的高度。切到系统键盘时，iOS 先保留按键，等系统键盘升起盖住后再换成栏。

---

## 9. 从根规范迁入的手机规则

> 迁自 `docs/design-rules/DESIGN.md`，规范效力不变。本节未注明文档的 `§N` 均指根规范 `DESIGN.md`，不是本文的章节。

### Personal message bubble colors (Mobile, 2026-10-12)

手机版设置提供「我的消息气泡颜色」:默认继续跟随现有主题,另有初稿、晨光、灵感、梦境、夜猫、项圈六个预设和自定义颜色。名称取自 Cindy 自身的设定(创作的一天、黑猫与红项圈),不使用公司名或游戏 IP;各语言意译,不逐字翻译。此项是用户主动选择的个性化例外,只作用于确认是自己发出的消息气泡(会话、待发送与伙伴群聊)和设置预览,不染色 Agent 回复、系统卡片或页面背景。共享任务里所有 user 消息都右对齐,因此按归属而不是对齐判断:访客消息只有作者账号是当前账号才染,房主消息只在不是以访客身份查看时染;归属只用于展示,不作权限依据。偏好仅保存在本机;选「默认」即删除 override。桌面端暂未提供。

颜色由 packages/maker-shared/src/userBubbleAppearance.ts 在运行期按 light/dark 生成背景、前景与描边,属于治理合同 §3.4 的运行时派生值,消费者只用该结果,不把用户输入直接拼进样式。预设柔化较强;自定义色着色更明显。着色强度会自动收敛到气泡内实际出现的文字(正文、次要文字、弱提示、行内代码)都不低于 4.5:1、派生前景不低于 7:1;已满足的颜色不降低。项圈取品牌红色相,只用柔化后的浅红调,不直接使用品牌红。

iOS 使用原生 Form 二级页:顶部是与真实气泡同款的预览,预设与「自定义颜色」同在一个 inline Picker 勾选列表;选中自定义才在其下展开一条彩虹色带(仅选色相,外形对齐系统滑块)。iOS 没有比系统 ColorPicker 更轻的自由选色组件,系统取色面板因功能过多不采用。拖动时只更新本页预览,松手才保存;保存失败的提示提供「重试」。Android 沿用设置页内的面板实现。

### 礼品卡卡面（Mobile，2026-11-16 用户要求）

兑换礼品卡的底部面板（`src/gift-card/GiftCardSheet.tsx`）在「确认」与「到账」两步展示卡面，与桌面端兑换弹窗是同一张卡，登记见[品牌界面登记](../../../docs/design-rules/exceptions/brand-surfaces.md)「gift card face」。这是手机上唯一带品牌图稿的面板内容，不作为其他卡片、确认面板带插画的先例。

- **卡面 = 底图 + 印在上面的金额**。底图（1200×757，不含金额）、金额印法与各语言名称由服务端随卡下发（`@cindy/maker-shared/gift-card` 的 `GiftCardFaceStyle`），新卡面不用发版就能显示。`assets/gift-cards/{cindy,cat,bell,leap}.webp` 四张内置图只作兜底：认识的卡面在服务端底图到之前先显示内置图，服务端没给卡面（旧服务端）、给得不合法或底图取不到时用内置图；兜底时图与金额印法都用内置的，不混用。仍不认识的卡面按默认卡面显示，新卡面的底图还没到时只留同比例的中性占位。金额（币种符号 + 数字，小数末尾的 0 不印）的字形轮廓与内置卡面的印法在 `@cindy/maker-shared/gift-card-amount`，用 `react-native-svg` 画成矢量；它属于卡面图稿，不是界面文字，`GiftCardFace.tsx` 自己不写任何颜色，也不加载额外字体。
- **处理**：容器圆角（`radius.container`）+ 1px `border`，深浅两种面板上都能和背景分开；不倾斜、无阴影、无动效。卡面最宽 420pt，在平板与横屏下居中。
- **卡面以外全部走本文 token**：来源与到账说明 13/18 `textSecondary` 居中，留言 15/20 `textPrimary` 居中，条款行沿用「行标题 16/22 500 `textPrimary` + 行右侧取值 16/22 400 `textSecondary`」，报错 13/18 `errorText`。金额不在卡面下方重复；只有金额印不上卡面时（本版本没有轮廓的字符）才退回 24/30 600 `textPrimary` 的普通文字。兑换码输入框是 50pt 胶囊，等宽 15 号、自动大写。
- **容器**：复用 `CompanionSheet`（iOS 系统 sheet，Android 兼容外壳）；主操作撑满宽度，领取请求在途时面板不可关闭。入口是设置页「礼品卡」分组与 `cindy://gift/<code>`、`cindycn://gift/<code>` 链接，两者共用根级 `GiftCardHost`，同时只呈现一张卡。

### Mobile task home teammate section (owner-approved “A+B”, 2026-10-24)

The task home opens with a “Teammates” section above shared tasks, Pinned and projects. Its header uses the project/Pinned header geometry (56pt, 22 chevron + 20 icon + 16/28 title + 13 count) and a trailing 20pt “+” whose 44pt target ends on the 16pt right edge. Expanded, it shows 78pt teammate rows (teammates and groups mixed by activity), previewing three; the “Show all N” / “Show less” row is 48pt, 15/20 secondary text aligned to the rows’ text column (72pt). Collapsed, it shows the existing avatar strip by default; disabling avatars keeps only the 56pt header and its small create action, with no empty body. The existing home display menu (···) has a “Teammates” submenu whose “Show avatars when collapsed” item controls the horizontally scrolling strip: 36pt avatars in 48pt touch cells, 8pt gap, 16pt side insets, 12/18 names (primary + medium when unread), one 10pt solid status dot in a 2pt surface ring anchored 1pt beyond the bottom-right edge, and a dashed 36pt create circle in the same 48pt touch cell last. Phones scroll instead of the Desktop +N. Desktop, iOS and Android use the same 36px/pt collapsed portrait and 44px/pt list portrait (owner correction, 2026-10-31). Keep collapsed touch targets at least 48px/pt: the portrait has 6px/pt space on each side for the bottom-right dot. Anchor the dot to the portrait, not the touch target; keep the selection plate independent of portrait sizing. The Desktop +N circle and Mobile create circle follow the collapsed portrait size; group portraits scale within the same 36px/pt frame (two-member portraits use 26px/pt images). Status-dot size and meaning are unchanged. A pending decision (cyan) takes priority over error/offline (red), running (orange), completed unread (green), and ordinary unread (blue); idle has no dot. The overflow entry aggregates the highest-priority hidden state. Completion requires a real result and a local unread receipt; selection alone never clears a pending decision. Roster avatars have no online dot or working ring; unread counts remain separate. Teammate selection uses the quiet theme surface with normal sidebar text (never the task sidebar’s inverse fill); Desktop collapsed selection is a 56px quiet-surface plate behind the avatar with the governed 12px container radius (the expanded selected row's fill and radius), not an outline, so stacked group avatars are not cut (owner decision, 2026-10-30; replaces the 1px tertiary circular outline). Selection does not replace or recolor the activity dot. Phones navigate to the full-screen chat and retain their native press feedback, without a persistent selected home row. The avatar preference is an explicit account-scoped override, default on for new and existing users without writing an override, preserving explicit off choices and independent of the remembered fold state; changing it while expanded takes effect on the next collapse. When collapsed, the header summarizes pending decisions, errors and unread (including group threads) with a single status dot, including for avatars beyond the visible strip. In the three-row preview, “Show all” carries the same dot for entries outside the preview. Both disclosures include the status in their accessible labels and keep the existing roster count. New messages never expand the section or enable avatars; header taps only expand/collapse. Both states swap with the list’s 225ms disclosure; reduced motion switches instantly. Every language must fit the header and names without widening; long names truncate to one line within the cell.

There is one mobile home, as on Desktop (owner decision, 2026-10-24): no separate teammate home, no Tasks/Teammates switch in the drawer and no Teammates entry in the title scope menu. Home search keeps the section and lists every matching teammate and group as expanded rows, without the fold toggle or create entries; with no match the section is absent. Clearing search restores the saved display choice. Teammate unread shows on the section's rows, enabled strip cells and the relevant disclosure. Implementation and regression coverage: `apps/mobile/src/session/HomeTeammatesSection.tsx`, `homeChromeMenus.ts`, and `src/__tests__/HomeTeammatesSection.test.tsx`.

### Mobile new-task morph

- **Mobile new-task morph(移动端新建按钮形变)** — the seventh sanctioned motion class (approved 2026-09-29), **only** for the iOS home floating new-task button and the composer pill it becomes (`apps/mobile/modules/cindy-composer-morph`):
  - **Definition**: on touch-down the 55pt round button stretches horizontally, in place, into the equal-height composer pill (it does not play the button's own press). A stand-in glass grows over the old screen while the new-task page mounts; once the page is ready the real composer glass takes over with the stand-in's current velocity, so the trajectory is continuous and nothing is swapped at the end. Sliding off before release springs back into the button and does not navigate. Later, a tap on the pill opens it upward into the full composer card and then focuses the input; the keyboard follows (per-frame keyboard follow is layout, not motion, and has no easing).
  - **Parameters**: button → pill uses an underdamped spring, stiffness **305**, damping ratio **0.67** (response ≈ 0.36s), one visible overshoot of ≈ 14pt on a phone pill, kept inside the 16pt screen inset; the stand-in, the real glass and the slide-off return share this spring. Pill → card uses a critically damped spring, stiffness **320**, damping ratio **1** (no overshoot), so the card is open before the keyboard starts rising. Both springs take their duration from physics; the nominal `UIViewPropertyAnimator` durations in code are ignored. Handoff fades: the old-screen snapshot clears in 0.16s ease-out, the stand-in reveals over 0.18s ease-out and dissolves over 0.22s ease-in-out after a 0.06s delay, and the composer controls fade in over 0.24s ease-out after a 0.1s delay. Native focus is requested 0.05s after the card starts opening.
  - **Timing guards (not motion)**: a 1.6s native timeout ends a morph whose target never appears; the new-task page restores its normal push animation on `transitionEnd`, with a 1600ms fallback; the JS fallback focus (320ms) and focus-release grace (400ms) in `useComposerPillOpen.ts` only cover a missing native view or refused focus.
  - **Degradation**: under Reduce Motion neither the morph nor the pill opening plays — the page and card land directly in place. Without the native module (non-iOS or older binaries) the JS path navigates and focuses without a morph.
  - **Scope boundary**: this button and pill only. Its overshoot must not leak into other buttons, sheets or navigation; other mobile transitions stay on the §14.4 Motion tokens. Implementation: `CindyComposerMorphModule.swift`, `ComposerMorphSource.ios.tsx`, `ComposerFrame.ios.tsx`, `useComposerPillOpen.ts`; geometry in `composerGeometry.ts`, behavior notes in `apps/mobile/docs/navigation-and-composer.md`.

### 复古键盘的实体按压（2026-11-07）

参考 [Tiny Computers 官方键盘近照](https://www.fountaininteractive.com/TinyComputers/press/)，
学习键帽厚度、键缝、印字和材质的统一关系；不打包第三方素材。

复古键的键帽与印字作为整体下沉，触摸命中框保持原位；不通过整键半透明表达按压。
厚键帽键程 4pt，PowerBook／ThinkPad／Ice Blue 为 2.5pt，MacBook 为 1.5pt，
小尺寸按键不超过键高的 12%。实体按键反馈使用 45ms 下压、110ms 回位的 ease-out，
这是硬件模拟的短反馈，不影响普通按钮动效。减弱动态效果开启或状态未知时直接切换。
Shift 点一次后键帽保持下沉，输入下一个键后复位。连续点两次则锁定并亮起圆点，再点一次解锁熄灯。
其他修饰键也只在锁定时显示圆点。F/J 带定位横条。
皮肤材质在亮暗模式保持物理颜色，键字与状态仍取对应皮肤的语义色。
声音与触觉继续沿用已有本机反馈，不等待远程响应。

2026-11-07 视觉复核：新皮肤独立命名「冰蓝 / Ice Blue」，不使用参考应用的
产品名或图形标志。材质采用低对比细磨砂、窄倒角、浅凹键面；冷白、米白和深灰
分别对应机身材质。位图本身已包含形状与光照，不额外倾斜形成重复透视。
字母印字采用 footnote，功能键采用 micro；底部接触投影随按压减弱，避免仅移动
整块图片。最终质感需按实际组件组合与手机实机判断，生成素材不能代替验收。

同日材质方向修正：冰蓝外壳以 iMac G3 的厚实有色半透明注塑为参考，不能做成
淡蓝玻璃细边。厚边与转角颜色更浓，薄处更透；内层乳白带青色映色，筋位和卡扣
隔着壳朦胧可见。高光随圆润曲面宽窄变化，不做均匀发光描边；保留独立命名。

全部实体键帽按键宽绘制连续侧壁。键高决定倒角和前缘厚度，按下时前缘与接触阴影一起收短。
经典原版、窄边经典、极简大屏共用暖象牙键盘；Macintosh II 用白金灰，四者均为 2.5pt 键缝，
功能键比字母键略深。PowerBook 用石墨灰配暖白字，ThinkPad 用炭黑配左上角直立字母，
冰蓝用冷白配蓝灰丝印，三者均为 2pt 键缝。MacBook 的薄型炭灰键帽采用居中字母与 3pt 键缝。
各套功能键沿外侧排字、方向箭头居中，窄键面优先显示主字。F/J 定位凸筋随键面移动。

前三款经典外观和 Macintosh II 的可见触摸板以键盘槽宽的三分之一为目标，在掌托中居中。
掌托较矮时，板面最宽为 2:1，上下各留至少 4pt；两端的圆角和凹边随高度等比缩放。

### Android in-app update card (owner-approved HTML direction, registered 2026-10-16, #6199)

`AndroidUpdateSheet` is one content-height Material bottom sheet for discovery, install permission, download and install. Its paired actions are pills (secondary `surfaceChip` left, primary `cta` right). The only bare-text control is the centered browser-download fallback ("改用浏览器下载" / "Download in Browser Instead") shown under the pills while a decision is pending: frameless, `footnote` 13/18 medium in `textSecondary`, full-width 44pt hit height, pressed opacity 0.72. It is a secondary escape route rather than a commit action, so it stays out of the pill pair; this is not a general exemption for other sheet actions. In short windows the details region scrolls while the actions stay pinned. Floating compatibility presentations round all four container corners. The Light/Dark HTML previews are not Android device screenshots. Behavior rules (download, install permission, fallback) are in [Mobile development](../../../docs/dev-rules/mobile-development.md).
