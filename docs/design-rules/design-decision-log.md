# Cindy 设计决策史(design-decision-log)

- **2026-11-16 项目图片图标裁剪白角**——用户报告项目选择器中自动获取的网站图标露出不透明白角，并要求修复。图片缩略图沿用项目字母图标边长 25% 的圆角裁剪，Desktop 与 Mobile 同步，覆盖自动图片、上传图片和预览；不改源图颜色或持久化图片，不扩展到 emoji、线性符号及外围操作框。现行落点：DESIGN.md §2 Project icon identity colors、两端 ProjectIcon。

- **2026-11-15 新建任务分支切换的局部打磨**——用户认可 HTML 方向稿中的分组三选一（带过去／保存／worktree）与中性运行状态卡。分组外框 12px、内层图标与文件预览 8px，原生 radio 配 16px 视觉圆点；操作仍经原有确认按钮。空闲任务提示降为一行，运行中其它分支仍禁用；不增加查看任务跳转或点分支直接创建 worktree。范围仅限新建任务的 CheckoutDialog 与分支菜单，不推广为其它页面的新样式。


> `DESIGN.md` 只保留「现行有效」的规范;历史决策、被推翻的方案、勘误过程按日期
> 归档在本文件(中文)。每条记录:日期 / 决策 / 背景与被取代方案 / 现行落点
> (DESIGN.md 章节 + token / 冻结测试)。
> 本文件是只增不改的台账,不承载任何现行规范——**与 `DESIGN.md` 及其专题文件、例外登记冲突时,
> 以它们为准**(三者的关系见 [design-governance §2](./design-governance.md#2-四种真相与职责边界))。
>
> 范围现状:2026-07-24 建档,首批归档原 `DESIGN.md §13` 的 G1–G4 勘误全文;
> 2026-07-25 起 `§15` CINDY 皮肤族的决策史(红色体系重构、caret 改稿、vibrancy
> 定稿等)已随 §15 保号重构迁入本文件,`DESIGN.md §15` 只保留现行规范。

## 2026-12

- **12-05 「快过期」改为「尽情用」：从损失警告改成邀请（用户裁决）**——用户要求把各端「配额快过期、还没用完」的提示从警告感改成激励感：不是提醒会损失，而是鼓励放手去做有趣的东西，且不靠多加说明文字。同一件事换个说法：这部分配额到重置时用不完，重置后又回满，现在用了也不亏。现行：各端都叫「尽情用」（Use freely；先做成「放手用」，用户看过实际截图后改定「尽情用」），一句话写「N 份配额即将回满，尽情用」，Mac 菜单栏胶囊写「N 份尽情用」；小饼图、胶囊和「多久后回满」的时间统一用一种青绿 `#14B8A6` / `#2DD4BF`（Desktop `--quota-bar-spare` alias 到 `--usage-model-1`，Mac 面板与 Windows 托盘 `spare`，Mobile `quotaBarSpare`，iPhone / 安卓组件 `spare`；与组件里余量充足的液柱同值，不新增色相），离重置再近也不升级成黄、红。判定（周限 24 小时内重置、按当前速度还剩 10 个百分点以上）、小饼图画法和各端之间传的数据都不变，`whenLevel` / `level` 仍按一天内、六小时内给出，旧版本组件照常读取。被取代：12-01 的「快过期」叫法、11-30「外面只用黄色、悬停内容里一天内黄六小时内红」、10-31「重置时间一天内黄、六小时内红」、12-04 的琥珀色快过期胶囊，以及悬停卡片末尾「重置后不保留，趁现在多用。」一行（文案 key 一并删除）。黄、红只留给余量偏低与已用完。落点：`product-rules/model-groups.md` §3.5、`macos-menu-bar-quota.md`、`exceptions/color.md`「Quota colors, one rule everywhere」、`apps/mobile/docs/mobile-design-guide.md` §3 token 表。同日用户追问「点进去之后呢」：Mac 菜单栏胶囊点开的「尽情用」列表里液柱也用这种青绿、不带黄红和光晕，账号详情页那句话换成同一句邀请并带同一个小饼图（「本周还剩 75%，5 小时后回满，尽情用。」），终点是页面原有的「用 X 开新任务」，不另加按钮。

- **12-05 海外模型金额统一按美元显示，汇率改由服务端下发**——用户看到菜单栏 Claude 订阅的「周满额估算」显示「~¥10.8k」，指出海外模型的价格应统一按美元算，并要求汇率不要写死。现为：订阅满额估算（菜单栏、托盘、设置页订阅容量条、用量悬停卡片）本来就按海外官方美元参考价算，固定以美元展示；今日花费、用量历史、菜单栏与托盘汇总、手机小组件等合计只有一种币种时保留原币，海外（美元）与国内（人民币）混在一起时按参考汇率统一换成美元（应用内的金额标为约数；菜单栏、托盘和手机小组件只收到数值，不另加约数标记）；首页「今日花费」在混合时默认显示美元合计，账号自身的人民币花费与每日额度要在币种切换里选 CNY 才显示（用户明确选择了合计换成美元，而不是两种币种并列）；单条消息、单个任务的金额仍按原币显示、不换算。菜单栏设置里用户手动指定的展示币种照旧优先。换算汇率由 AI Gateway 每日同步、随模型目录下发，本机保存最近一次的值，从没拿到过才用 6.7 兜底。被取代：#15488 起混合合计换成账号结算币种（国内账号为人民币）、满额估算跟随结算币种，以及写死的 1 USD = 6.7 CNY。现行落点：`shared/regionalMoney.ts` 的 `aggregateDisplayCurrency`、`shared/usdCnyRate.ts`；协议见 [model-access-exchange-rate](../dev-rules/protocol-compatibility/model-access-exchange-rate.md)。

- **12-05 时间和数字统一用界面字体，代码字体只给代码类内容**——用户指出「正在工作」后面的计时等时间和数字用的是代码字体，和整个 App 不一致，要求整理规范并统一。清点后，全 App 的时间和数字绝大多数本来就是界面字体，只有二十来处例外。现行：时间与日期、用时与计时、计数与进度、百分比、大小、金额、版本号、改动行数（`+12 −3`）一律用界面字体，数值会原位跳动或要纵向对齐时加等宽数字；字号、字重、颜色不变，只换字体。代码字体只留给本身是代码的内容：代码与改动内容、命令与工具输出、路径、网址与主机、各类 ID、哈希、分支名、PR 与 issue 编号、验证码与配对码、快捷键、原始日志行。这次改掉的：桌面的工作计时、思考用时、待办进度、重复次数、各处改动行数（对话卡片、本轮改动、审查面板）、分支面板的领先与落后数和文件大小、壁纸滑块数值、中转部署用时、设备与插件的版本号；手机的工作计时、改动行数、冲突文件的行数。守卫新增 `mono-numeral` 规则，同一段样式里代码字体和等宽数字并用即判红。被取代：`exceptions/typography.md` 里「font-family 不治理」对数字读数不再适用。落点：DESIGN.md §3「Numbers and time」、`apps/mobile/docs/mobile-design-guide.md` §3「等宽 `monoFont`」、`typographyDiscipline.test.ts`。手机画面未在模拟器目检。

- **12-05 工作节奏条：四种竖条各有高度和墨色，可悬停、可点击，展开后第一行是图例**——用户看不懂「已工作」后面那排竖条，红色也常常出现在其实没出错的步骤上，要求更直观、鼠标移上去能看懂、并且对用户有用。用户看过可交互的 HTML 演示后确认。现行：竖条宽 2px，思考 2px、查看 5px（浅墨）、执行 9px（中墨）、修改 13px（主墨），出错的步骤保持自己的高度、换成错误色；红色只在真正失败时出现（引擎的失败标记、结构化错误、结果开头的报错行、行首的非零退出码），输出里只是提到 error 之类的词不算。桌面上每一簇是一段工作：悬停或键盘聚焦时这一簇垫一层胶囊底、其他簇淡到 35%，并出现这一段的卡片（这段开头的说明、各类步骤数、改了哪些文件、第一处出错、第几段与用时）；点击展开折叠并定位到这一段出错的那一步，没有出错就到第一步。展开后第一行是总览，也是图例（「共 18 步 · 思考 3 · 查看 6 · 执行 6 · 修改 3 · 出错 2」），桌面上指到某一项时对应的竖条保持原样、其余淡到 25%，「出错」一项可点，跳到第一处出错。手机没有悬停：竖条同样的外观，点标题行照旧展开，展开后同样有总览行。被取代：四种高度同一种灰、运行中最新一条用主墨；凡输出里出现 error／failed／timeout 等词就标红。被否：首次使用时弹出教学说明（用总览行和卡片自己解释）。悬停淡化原先只登记给用量图表，这里是用户确认的单独登记，不推广到其他聊天元素。落点：[chat-surfaces.md](./chat-surfaces.md)「Work fold and rhythm bar」「Rhythm bar interaction」「Overview line」；`WorkGroupBlock.tsx`、`globals.css` 的 `.work-rhythm*`、手机 `WorkTimeline.tsx`、共享 `workActivityProjection.ts` 与 `messagePresentation.ts`。手机画面未在模拟器目检。

- **12-04 智能路由角标改为细线空心星**——用户反馈 Google Gemini 的品牌图形与智能路由角标都是实心四角星，合并路由的 Gemini 一格像并排放了两个 Gemini。先否决了两组方案：把 Gemini 换成 Google「G」、把角标换成分叉或交换箭头——Gemini 的品牌图形不动，角标仍用星形。第一版空心星线宽约 1px，镂空在 9px 里糊成实心，用户要求再细，并要求两颗星本来不同的造型能看出来。现为 lucide Sparkle 的主星（细长直臂、小圆腰，区别于 Gemini 饱满的弧边星）画 0.6px 细线，只此一颗。同日试过在右上、右下各加一颗 0.5px 线宽的「+」小星，做成一枚缩小的智能路由图形；用户看过改前改后对照后决定不要小星，只留空心星。Desktop 的空心星比原实心星大 1px（12–14px 图标上 9px，16px 模型左栏 10px，Worker 短胶囊 8px），只向上、向左长，右缘不动，不贴近右侧名称；Mobile 原本就是 9pt，边长不变、上移 1pt，与 Desktop 13px 图标上的角标同值。线宽按屏幕像素定，再换算进 24 单位画布，角标变大时线不跟着变粗。被取代：两端的实心四角星。现行落点：`RouteSourceMark.tsx`、Mobile `MobileProviderMark.tsx`；`DESIGN.md` §15.14 的 Worker 短胶囊角标尺寸。

- **12-04 提问导航条：本人预览两行与只看我的提问**——用户在三轮 HTML 演示后确认：本人提问最多两行，混合任务的导航条顶部悬停时出现无框横线过滤开关，其他来源的刻度原位变淡，指针吸附最近的本人提问，切换任务重置。用户实机查看后要求横线图标再小、再淡。否决本人刻度加圆点（单人任务全是自己，等于没标，Apple 系圆点又代表未读）、收起其他刻度（整组居中导致开关上下跳）、人像图标（别扭且与刻度不对齐）、实心底按钮（抢眼）、气泡与漏斗图标（选定横线）、右键菜单（难发现）。落点：`chat-surfaces.md`「Desktop message nav rail preview」、`MessageNavRail`、`messageNavRailModel`。

- **12-03 设备卡片「⋯」菜单与设置页单台设备弹窗**——用户反馈：在「我的设备」里删除离线设备要先选中它、再到详情里找删除按钮，不符合操作习惯；设置页点卡片后详情接在整个列表下方，常在屏幕外；中间一版改为打开「状态与设备管理」弹窗，又把所有设备一起弹了出来。现为卡片右上角「⋯」、右键卡片与详情标题栏共用一份菜单，只列这台设备用得上的操作，在线时「删除」置灰并说明原因；设置页点卡片弹出只含这台设备的居中弹窗。被取代：卡片上悬停的重命名铅笔、详情底部的重命名与删除按钮、设置页列表下方的内联详情。现行落点：[settings-pages.md](./settings-pages.md)「Device actions menu and details」；`DeviceManagementCards`、`DeviceActionsMenu`。

- **12-01 光球进入完成改为平滑提亮**——负责人反馈光球各阶段切换都丝滑，唯独切到完成很硬：原因是完成的提亮在进入瞬间直接置满，读作一闪。现为按时间包络先用 0.35s 缓升到 0.7、再以 0.5s 时间常数回落，幅度同时收小。落点：`exceptions/motion.md` Running indicator styles；`RunningIndicator.tsx` 的 `orbDoneFlare`。
- **12-01 闪光完成改回对勾、去掉整段弹跳；像素猫干活就跑**——负责人看了测试环境：闪光原来的对勾可以保留，但完成时「往左弹」的动作太大、不丝滑——原因是 `status-done-pop` 缩放的是整段（图标 + 文字），段落很宽，以中心缩放时图标明显左移。现为闪光完成收在对勾上，对勾在自身中心淡入放大（0.6 → 1，0.24s，不过冲），整段只上色、不再缩放；光球 / 猫的完成文字也不再弹跳。上一条闪光「小星飞散只留大星」的收尾作废。负责人还发现选 Pi 时看不到猫跑：Pi 几乎每一步都报 Working（归为用工具，原来配偶尔舔爪子）。现为只要在动手干活（写回复、工具、搜索、编辑、画图、子任务；Pi 的 Working 归为工具）猫就一直跑；思考时按负责人要求保留坐着摇尾巴、眨眼；等待确认（偶尔舔爪子）、压缩上下文与后台（偶尔伸懒腰）和完成（眯眼）时坐下。落点：`exceptions/motion.md` Running indicator styles；`RunningIndicator.tsx`、`CCAgentSessionView.tsx`、`globals.css` 的 `.status-bar-done` / `.status-done-check`。
- **12-01 状态动画补上「完成」收尾**——负责人在测试环境发现三种状态动画都没有完成态：任务结束时直接换成 lucide 对勾，光球和猫尤其接不上。现为完成时保留所选动画并做一次性收尾：闪光大星一缩一弹、两颗小星飞散，只留一颗静止的大星；光球提亮外扩一次后慢下来停住；像素猫坐着眯上眼。完成不受阶段最短停留约束，文字颜色随样式（闪光色 / 光球实色主文字 / 猫琥珀），完成弹跳只作用于闪光整段或光球 / 猫的文字。设置预览的轮播最后加一步「完成」。被取代：完成时统一换成对勾。落点：`exceptions/motion.md` Running indicator styles；`RunningIndicator.tsx`、`RunningStatusText.tsx`、`CCAgentSessionView.tsx`、`StreamFadeSection.tsx`、`globals.css` 的 `.star-done`。
- **12-01 闪光也可换色；颜色设置改版：下拉选样式、色块并入预览行、自绘取色浮层**——负责人要求闪光可换色且文字跟着换：六个单色预设（暖橙默认、绯红、海洋、极光、紫罗兰、银白，按文字对比度取色）+ 自定义，自定义色太浅 / 太深时自动调到 4.6:1。看了测试环境后负责人指出：Chromium 原生取色器不是 Cindy 的样子，改为标准 Popover 内一条色相滑条加色值输入框；色块的标题与说明去掉，色块挪到预览右侧靠右对齐；样式的分段控件改为下拉，为以后加动画留位置。落点：`DESIGN.md` §2 Orb / Pixel Cat status palette；`StreamFadeSection.tsx`、`runningIndicatorPalette.ts`、`useRunningIndicatorPreference.ts`、`globals.css` 的 `.running-hue-slider`。
- **12-01 默认光球配色改名「绯红」并减少紫色**——负责人要求默认那套不要叫「品牌红」，且紫色元素更少：改名为「绯红」（英文 Crimson，预设 id 由 `brand` 改为 `crimson`；默认值不落盘，已存的自定义色不受影响），四色由「品牌红 → 玫红 → 兰紫 → 紫」改为「品牌红 → 红玫 → 玫红 → 一点洋红」。落点：`runningIndicatorPalette.ts`、12 种语言文案、`DESIGN.md` §2。
- **12-01 光球颜色可自定义**——负责人要求光球加入自定义颜色，选定“预设配色 + 自由取色”。设置 → 外观 → 状态动画下，选了光球时出现“光球颜色”：六套预设（品牌红默认、极光、海洋、日落、薄荷、银白，各有浅深两套四色），最后一个色块打开系统取色器自选主色，由主色按色相偏移 0 / −12 / −28 / −45 度生成两套流光（初版偏移到 −90 度，绿会滑到黄、天蓝滑到黄绿，认不出自己选的色，已收小；近乎无彩的主色保持银灰）。柔光随配色的第一、三色生成。色块沿用任务标签色块的写法。只换光点与柔光，状态文字保持中性扫光。偏好存预设 id 或 `#rrggbb`，取色拖动时界面实时跟随、落盘去抖 300ms。落点：`DESIGN.md` §2 Orb / Pixel Cat status palette；`runningIndicatorPalette.ts`、`useRunningIndicatorPreference.ts`、`StreamFadeSection.tsx`、`RunningStatusText.tsx`。
- **12-01 光球配色往品牌红靠、文字改为半透明扫光；像素猫文字用琥珀色加省略号小跳**——负责人看过桃 → 粉 → 紫 → 蓝的版本后要求：光球颜色再往 Cindy 品牌红靠，文字不要彩色，改为白色（半透明）加淡淡的彩色扫光；猫的文字选预览页方案 B（奶油琥珀色 + 省略号像素小跳）。现为：光点从品牌红经玫红、兰紫到紫；光球文字为 65% 主文字色（浅色对比度 4.6:1），一道高光从左往右扫过——高光先试了带玫红到兰紫的颜色，负责人看后认为彩色光不好看，改为纯主文字色（深色白光、浅色黑光）；猫的文字为奶油琥珀色，末尾省略号拆成三个依次小跳 2px 的点。上一条的彩色流动文字作废。落点：`DESIGN.md` §2 Orb / Pixel Cat status palette、§6、§14.4；`runningIndicatorPalette.ts`、`CCAgentSessionView.tsx`、`globals.css` 的 `.status-text-sweep` / `.status-dots-hop`。
- **12-01 光球改为流光配色并带柔光，状态文字跟随**——负责人认为单一思考橙的点阵球颜色怪，参考霓虹光环截图要求类似配色、外面带一点发光，并要求右侧文字的颜色与动画随样式一起改。现为：光点沿缓慢摆动的斜向渐变取桃 → 粉 → 紫 → 蓝（按方位角取色会在球心附近出现五彩碎点，已弃用），canvas 加 CSS 柔光；选光球时状态文字改用同组颜色的渐变并缓慢往返流动，不再用橙色呼吸。文字色按对比度取加深色（浅色粉色初版 4.19:1 不达标，改为 `#A21CAF`），浅色下光点另用更亮的同色系。作为 §2 新登记的例外，只用于光球样式；闪光与像素猫仍用思考橙。落点：`DESIGN.md` §2 Orb status palette、§14.4；`runningIndicatorPalette.ts`、`RunningIndicator.tsx`、`CCAgentSessionView.tsx`、`globals.css` 的 `.status-text-orb`。
- **12-01 像素猫：待机会眨眼，小动作改为偶尔播一遍，统一加白色外描边**——负责人要求：坐着摇尾巴时眨眨眼，并把它作为舔爪子、伸懒腰之间的待机姿势；舔爪子和伸懒腰原来一直循环，太频繁；深色背景上黑猫不清楚，所有动作统一加白色外描边。现为：待机三圈摇尾巴、约 4.4 秒眨一次眼（在原图眼睛像素上画半闭 / 闭合两帧）；舔爪子（坐 → 舔两轮 → 回坐姿）与伸懒腰播一遍即回待机，同一动作在同一阶段内至少隔 12 秒再播；奔跑照旧循环；每帧加 1px 白色四邻接外描边；同日负责人认为纯白描边太白，改为 45% 不透明（比较了 100% / 60% / 45% / 30%）。实测 Chromium 中同一张 GIF 再次挂载不会从头播，无法实现「隔一会儿再播一遍」，素材因此由 GIF 改为横排逐帧 PNG，用 Web Animations 只动 `transform` 逐帧播放；各段按坐姿身体中心与脚底对齐。落点：`DESIGN.md` §14.4 Running indicator styles；`RunningIndicator.tsx`、`assets/running-cat/*.png`。
- **12-01 运行语义的星星统一换成 `RunningSparkle`（lucide 线条大星 + 实心小四角星），闪光四式细化**——负责人先比较了空心描边（现状）、实心四角星、实心加亮芯、实心加柔光晕四组，选了实心四角星：lucide Sparkles 在 14px 以下描边单薄、两颗「+」号小星与大星不是同一形状、重心偏下需上移 1px；亮芯在实际尺寸下不可见，柔光晕会糊且需新增渐变例外。负责人要求所有表示「正在运行」的星星一起换，保持同一含义同一外形：运行状态栏、伙伴群聊发言行 / 顶栏状态 / 侧栏运行行、私聊运行预览、分工进行中的步骤；一般「AI」含义的 Sparkles 不变。同时细化闪光四式：思考时大星只缩放不转（负责人要求），小星闪时转 90°；旋转时大星拨动中一收一弹；环绕的小星自身反转保持正立。同日负责人看过实心大星后要求大星仍用线条，又认为自绘的内凹描边四角星不如原来的线条造型，最终大星恢复 lucide Sparkles 原路径，小星保持实心四角星；并要求迸火花不只蹦向右上 / 左下：现为每次大星弹起时小星从中心朝伪随机序列中的下一个方向迸出、飞远淡出再回原位亮起，A 3 个方向、B 4 个方向，组合 16.8 秒才重复。移动端的同类星星（会话活动胶囊、分工进行中步骤）未改，随移动端单独处理。现行落点：`DESIGN.md` §2 Thinking Orange 条、§14.4（Registered looping indicators、Running indicator styles）；`components/icons/RunningSparkle.tsx`、`RunningIndicator.tsx`、`globals.css` 的 `.star-*`、伙伴 `BotGroupLiveStatus` / `BotGroupSidebarRow` / `TeammateStatusDot` / `BotGroupPlan`。

## 2026-11

- **11-29 IM 机器人「谁来回复」改为「收到消息后：开新任务 / 交给伙伴」（主人裁决）**——主人反馈：交给伙伴时提示看不懂；没有伙伴时下拉只有「普通任务」一项，很诡异；交给伙伴的好处（独立记忆、电脑上接着聊）没写出来；而且内置伙伴就叫 Cindy，「Cindy 回复」和「伙伴 Cindy」会撞名。先后否掉三版：单选平铺（伙伴十几个时太长）、「Cindy 直接回复」加一行「让它成为你的伙伴」推荐按钮（同一设置两处改，仍撞名）、只换文案。看过可交互原型 r1 后定稿：仍是一行一个下拉；标题「收到消息后」，取值「开新任务」/「交给 {伙伴}」，不交给伙伴的方式不再用 Cindy 命名；下拉分「开新任务」（带一句说明）与「交给伙伴 · 记得你们聊过的事」两组，伙伴带头像和自我介绍，超过 8 位时组内顶上出搜索框；末尾「新建伙伴…」打开现有建伙伴对话框，建好直接交给它；搜索框与「新建伙伴…」在列表滚动时钉在上下两端。说明文字讲交给伙伴得到什么；官方机器人交给伙伴后进伙伴那边单独的一条记录，用另一句说明。新连上的机器人默认仍是开新任务。被取代：11-24「谁来回复：Cindy 或一位伙伴」的命名与下拉内容。现行落点：`ImReplyTargetField.tsx`、`pnpm ui:check --page im-bot-pages --case picker-*`。

- **11-28 DESIGN.md 正文只写 Token 名，历史说明移入本文件（主人裁决，DESIGN.md 瘦身 4a）**——主人裁决：DESIGN.md 正文写角色和 Token 名，不再写具体色值；Classic 的值只留在 §10 生成表，CINDY 的值只留在 §15.16（§15.1 表仍保留 CINDY 色值记录）。§10 生成表的表头由「Default Light / Default Dark」改为「Classic Light / Classic Dark」，避免被误读成新用户默认皮肤。§9 删去颜色速查，Iteration Guide 改为指向原章节。§15.13 的手机色值一节并入手机设计指南 §2，DESIGN.md 原位置留指针。同时修正几处措辞矛盾：§6 的层次改为「靠字号」，与 §3、§7 一致；§6 阴影清单补上 `--shadow-soft-panel` 与 `--shadow-chip-raised`。正文里的历史说明逐字移入本文件，见文末「2026-11-28 · DESIGN.md 瘦身 4a」。

- **11-28 分段控件定为 4 档，下划线标签的黑线必须贴着分割线（主人裁决）**——组件入库 B 加了 `density` 四档后，还有 20 个调用点写着对不上四档的高度。主人逐处看过真实位置的候选图（现在和候选档、浅色和深色）后全部按建议定档：设置、表单和弹窗里的 15 处并到 md；dense 的 Agent 切换用 sm，远程连接页的「设备 / 供应商」标签原本就是 28/24，改写成 sm；自定义供应商的 Runtime 切换和飞书「服务」用 lg；代码审查工具栏的「统一 / 分栏」保留 xs，因为同行的按钮都是 24px，换 sm 会高出 4px。由此 4 档定稿，xs 只给两种场景：和 24px 控件同行的紧凑工具栏，以及和 12px 图标同行的紧凑菜单行（侧边栏「显示设置」菜单的分段行，2026-11-28 主人确认，尺寸沿用 #13544）。看图时主人另定一条通则：下划线标签的黑线必须贴着下面的分割线（黑线底边与分割线底边重合，盖住那条线）。技能页「公开 / 本地技能」原来与分割线空 1px，改为保留原组件、只修贴线；插件页「已安装 / 插件市场」原本就贴线，不动。这两处是改成下划线样式的分段控件，保留显式尺寸：套档位只会让标签变矮、黑线离开分割线；也不换成 `UnderlineTabs`，因为插件页标题级标签要 15px 字、市场总数加载前占位、窄窗横向滚动，换过去还会和标题栏原有分割线叠成两层。被取代：11-23「显式尺寸只留给尚未归档的旧调用点」。候选图见该批 PR 的 review 目录 candidates.html。现行落点：DESIGN.md §4 Tabs「Underline on the divider」、Desktop segmented controls「Density presets」、`skillhub-home.css`。

- **11-27 经中转的两段各写各的：本机那段写在本机到中转的线上，通往对方的线写对方那段**——用户对照两台分别通过 WS 和 UDP 经中转的电脑，发现拓扑上的协议标注对不上。原因是经中转的线一直跟着本机到中转那段写，本机并不知道对方那段怎么走。看过原型后用户要求：中转在中间，两段各自写在自己那段线上，中转点上方不再写走法。现行：本机到中转的「UDP / WS · 往返」写在这台电脑到中转站的线上（中转点往外挪、设备列跟着往外让，扇出的线只让出设备标签富余的宽度；名字列不足 100px 或线上标签会盖住本机名称或协议时，写回中转点旁）；空间不足时标签可上下叠放，两行标签用 4px 圆角防止文字被裁。通往对方的线写对方到中转那段，由对方经加密连接的控制流告诉本机，旧版对方不说时只写往返。设备卡片「连接方式」写「本机 UDP · 对方 WS」。线上往返仍是两台之间的总往返（用户先按此体验）。被取代：11-19「经中转随本机中转走法写」及 11-18 中转点上方第三行的位置。落点：DESIGN.md §4「Remote connection V2 topology」、`topologyGeometry` 的 `trunkLabel`、`RemoteConnectionTopology` 的 `TrunkPill`；回归 `pnpm ui:check --page remote-connection-v2`。

- **11-26 推翻「中文徽标至少用 sm」，改为 xs 加宽到左右 8（主人裁决）**——同日先定的「中文徽标至少 sm」让中文徽标的字号和高度都变大了。主人看图后改口：中文字号不要变大、高度不要变大，可以在原来的基础上把胶囊左右加宽。对比了四组候选（高度都是 16px）：A 10px·左右 8、B 9.5px·左右 8、C 9px·左右 8、D 9px·左右 7，选定 A。B、C、D 在普通（非 Retina）屏幕上 9px 中文笔画发糊，也低于 §3 的 10px 下限；D 的 7px 不在间距刻度上。现行：`xs` 为 10px、左右 8、高 16，中英文共用；原改成 sm 的 24 处改回 xs，Beta、折扣、待推送数这 6 处原有 xs 随之变宽。候选对比图见该批 PR 的 review 目录 candidates.md。现行落点：DESIGN.md §4 Badges。

- **11-26 中文徽标至少用 sm（主人裁决）**——看 Badge 入库的对比图时，主人指出会话交接卡的「新建」从高 20px、左右 8px 变成 16px、6px 后中文显得拥挤贴边。现行：`xs`（10px）只给数字、计数和短英文（版本号、Beta 等）；文字是中文或可能被翻译成中文的徽标至少用 `sm`。同批主人还定：统一时带出的文字变深、描边变深、字重 400→500、账单计数变小等接受；NewTag 文字、Beta 标签白底、命令结果状态的卡片底色与文字色退回原样。现行落点：DESIGN.md §4 Badges。

- **11-26 徽标、计数、快捷键键帽入库（主人 2026-11-23 裁决：组件盘点 #3 / #4 / #5 按建议）**——盘点发现桌面端约 70 处徽标有 15 种以上写法（字号 10–12、内边距、有无描边、大小写各异），计数徽标只在侧栏抽过一次，键帽 7 处各写各的。主人选定：默认规格取 B1（11px、左右 8px、上下 1px 的灰底胶囊），另给 `xs`（10px，计数与密集列表）；保留描边样式、去掉强制大写（大写只对英文生效，中英界面效果不一致）；计划气泡徽标并入 `md`，它的专用主题槽位保留为一种 tone。现行：新增 `Badge` / `CountBadge` / `Kbd`，旧的 `NavigationCountBadge` 升格为 `CountBadge`（读屏改为读完整说明，不再只读到被截断的数字），`NewTag`、`LocalModelTag`、`SkillTagList` 等小组件改用 `Badge` 实现、对外接口不变。保留原写法的位置和理由、外观变化清单记在该批 PR 正文。现行落点：DESIGN.md §4 Badges。
- **11-27 从侧栏任务范围下拉菜单移除云主机入口**——11-25 #12823 在「远程连接 → 我的设备」加入云主机一行时，误将用户「侧边栏的菜单不用动」（意指不在菜单里新增「设备管理」入口）理解为保留菜单里原有的「管理云主机」「添加云主机」入口。用户明确纠正：侧栏任务范围下拉菜单去掉云主机入口，云主机的添加、查看进度与管理统一留在「远程连接 → 我的设备」。被取代：11-25 条目中「侧栏机器菜单不动／与侧栏菜单读同一份入口」。落点：`DESIGN.md` §4「Device access pills」段、`MachineSwitcherMenu.tsx`、`CloudComputerRow.tsx`；回归测试 `features/cloud-settings/__tests__/menu-entry.test.tsx`。

- **11-25 「我的设备」就是设备管理：Agent-Net 开着也列出全部设备，云主机入口放进来**——用户找不到设备列表：这台电脑开着「Agent-Net (Beta)」，按 11-07 的决定「我的设备」只剩本机卡片，其它设备只在拓扑图里。用户要求单独有一个设备管理的地方，暂时放在「远程连接」页里，云主机的添加和管理也放进来，侧栏机器菜单不动。现行：开关开不开，「我的设备」都是同一个可折叠列表（本机卡常驻，其它设备展开可见），拓扑图接在下面只管连接；设备深链统一由「我的设备」定位，拓扑不再打开深链指向的那台设备的卡片。有云主机入口的组织成员在本机卡下面多一行「云主机」，按入口状态给出添加云主机、查看进度或管理云主机，打开网页；与侧栏菜单读同一份入口。被取代：11-07「开关打开时『我的设备』只留本机卡片」及「深链指向其它设备时在拓扑里打开它的卡片」。没做：单独的设置页面（用户说暂时放在远程连接里）、改名「设备管理」（沿用「我的设备」，消息里的「在我的设备中查看」等仍指向这里）。落点：DESIGN.md §4「Remote connection V2 topology」与「My devices」段，RemoteControlSection、CloudComputerRow、features/device-link/cloudComputerEntry；测试 remoteControlDevicesDeepLink.test.tsx。

- **11-25 流式正文改为匀速放出，淡入拉长到 500ms 线性**——用户认为流式输出不够丝滑，要求对照 Codex Desktop 优化，并加回归防止被误改。黑盒基准（隔离 `--mock` 桌面 + 本机假模型，`apps/desktop/scripts/streaming-smoothness.e2e.mjs`）测得改动前：匀速流每秒约 9 次可见更新；突发流每秒约 3 次、单次跳出约 300 字、单帧滚动近 300px；打字时每秒约 4 次。原因是 Markdown 前固定 100–400ms 按长度分档的节流，且到达多少就显示多少；多标题长文还会整篇重解析。被取代的方案：固定时间节流（`useStreamingThrottle`）；150ms ease-out 加 16ms 错峰的短淡入（成批时仍是一批词同时闪现）。现行：自适应缓冲按积压匀速放出，按词边界截断，在动画帧内发布，按实测渲染耗时退避，打字时至少 50ms 一次；淡入改为 `--motion-stream-word` 500ms 线性，形成连续渐显前沿；多标题长文分片解析，标题 id 在渲染后按文档顺序统一分配，与终版一致（不从源码猜标题）。用户追加要求覆盖不同出字速率（有些模型非常快）：基准分慢速约 60、匀速约 160、长文约 600、快速约 1500、超快约 4000 字/秒五档。持续高速时摊开速度跟随实测到达速度，淡入按出字密度逐段缩短（最短 150ms），同时淡入的段数有上限。流式结束时剩余积压在 150ms 内收尾放完；改写、隐藏窗口、关闭动效时立即显示全文。500ms 淡入这一可见动效变化已由用户确认。落点：DESIGN.md §14.4「Stream-word fade」的 Stream pacing 与 Motion tokens 的窄例外、`streamingReveal.ts`、`streamingReveal.test.tsx`、`streamingMarkdownChunks.test.tsx`。

- **11-24 提问导航条只在悬停预览里区分本人消息**——找自己问过的那一轮时，任务、插件和 IM 来信也有刻度，原有预览看不出谁发的。保留所有刻度，只给本人的问题加用户气泡同色的圆角底框；其余沿用聊天来源，正文降一档。未读圆点、已读状态和「N 条提问已回答」会给人催促感；长短刻度已有悬停和当前阅读位置的含义，再加来源需要学图例；只画本人提问会丢掉其他轮次的跳转入口。时间轴与滚动条重复，补载时位置会跳；目录面板、⌥↑／⌥↓ 快捷键和新设置超出本次需要。落点：DESIGN.md §4「Desktop message nav rail preview」、MessageNavRail 与 messageNavRailModel 的预览测试。

- **11-22 速度浮窗的图只画本轮，最近速度不再过期，状态栏只写数值**——用户截图指出浮窗里「推理占比 0%」与图上明显的推理笔画矛盾、「最近速度」显示「—」、状态栏写成「最近 98 tok/s」。原因：速度图沿用早期「新一轮接着上一轮画」的做法，最多保留 60 个速度点、240 次请求，而下方四项统计只算当前一轮；当前一轮没有推理时，图上仍是前几轮的长笔画。最近速度采样后 60 秒即被清空，一轮结束或长时间执行工具后浮窗只剩「—」。现行：新一轮开始时图从空白重画，图与本轮平均、累计输出、峰值、推理占比同属一轮；浮窗一直显示本轮最后一次读数，新一轮开始才清空；状态栏仍只在采样后 60 秒内显示速度，且只写「98 tok/s」，读数的类别由浮窗标签说明。Desktop 与 Mobile 同步：Mobile 浮窗同样保留本轮最后一次读数，状态条只显示 60 秒内的读数；Mobile 原先还会因旧计数的可靠标记（Claude 有子代理输出时为 false）或状态条收起而丢掉读数、打不开浮窗，一并改为以主机测速为准。落点：`recordTokenSpeed`、`useRunningTokenRateHistory`、`RunningStatusBar`。

- **11-20 速度图只在查看读数时标记采样点**——常驻圆点在密集请求中遮住了速度曲线。运行中速度浮窗和结束后用量明细共用的 `GenerationTraceChart` 只在悬停或触屏按住时画一个小实心圆点，移开或松手即隐藏。选中时继续显示读数浮层和对应推理笔画的高亮，取消曲线与推理笔画之间的引导线。回归场景 `pnpm ui:check --page running-speed-trace`。

- **11-20 终端画布与 Windows 关闭按钮红登记为固定色例外（2026-11-20 维护者裁决）**——来源是 #10019 正文「发现的其他问题（不在本 PR 范围，只报告）」：终端面板底色 `bg-[#1c1c1c]` 与 xterm 配色写死成一块固定深色画布、没有对应 token；`WindowControls` 的 Windows 关闭按钮悬停 `#E81123` 写死，既没列进审核也没登记例外。裁决：两处都不改可见颜色。终端画布的底色与 xterm 主题收进同一份常量 `TERMINAL_CANVAS`（值不变），登记「固定深色、不跟随主题」的例外——没有定义 ANSI 16 色，xterm 默认色板按深底调校；核对时仓库里没有终端配色设置，外观设置只管终端字体。跟随主题需另做设计决策并配一套 ANSI 色板，本次不做。Windows 关闭按钮红属于平台窗口约定色，保持 `#E81123`，收进 `WINDOWS_CLOSE_HOVER_CLASS` 并登记为平台标准色例外。两处都在 `scripts/hardcoded-color-exemptions.json` 按值和位置登记窄例外，同文件其他位置再用这些值照样判红。落点：`DESIGN.md` §2「Terminal canvas」「Windows window close button」、`terminalCanvasColors.ts`、`WindowControls.tsx`。

- **11-19 速度图加上每次模型请求的推理量**——用户看到外部工具把每次响应的推理 token 数显示出来、用来判断模型「想没想」，要求 Cindy 也能看到，并指定位置：运行中画在状态栏速度浮窗的速度图里，结束后画在消息用量明细浮窗的顶部，不新增面板、不在消息末尾另起一行。现行：速度曲线的基线下方，每次模型请求结束的时刻挂一笔，笔长表示这次请求的推理 token（开方缩放，避免一次长思考把其余压平；上报为 0 的请求保留一段短笔，连续「没推理就回答」读成一排贴地的短笔）。无论一轮有多少次请求，时间轴都等分成 28 段、同段内的请求合成一笔，宽度不随请求数增长。文字里以「推理占输出」的比例为主、token 数为辅：用户看过本机约 6 万次请求的统计后认为比例比绝对数直观（单次请求多为调用工具，中位数只有几十个 token；同一档位不同模型的比例差一倍以上）。比例只按上报了推理拆分的请求计算，且只给整轮的：用户明确不需要逐次请求的占比，图上的笔画不逐次展开；图上两半不加文字标签，靠指针说明：指针移到图上（触屏按住）选中 28 段里的一段，图的上方显示那一刻的速度和它在本轮里的时间位置；那一段有推理量时再加一行推理 token，没有请求结束、没有上报或为 0 时不显示这一行。选中的时刻用曲线上的空心圆点和一小段竖线标出，竖线只从圆点画到那一段笔画的末端（没有笔画时到基线），不贯穿整张图；选中的一笔变实、其余变淡。用户在 HTML 体验稿上逐轮确认了这套交互，此前「固定一句说明」的悬停提示被否决。两个浮窗一致。提示复用 Floating UI 的视口避让，空间不足时翻到下方；滚动、缩放、失焦或触屏取消时清除选中。运行中的浮窗把本轮到目前为止的比例放在底下那排统计的同一行，作为第四项，中文名「推理占比」（用户在体验稿里对比「单独一行」后选定，并要求浮窗宽度尽量不增加）；浮窗保持 320 宽，四项按各自文字所需分配宽度，图表大小不变；结束后的图下方一行只写两件事：整轮的比例与请求次数。引擎没有上报推理拆分时不画下半部分、不显示比例，运行中的浮窗与此前一致，结束后的明细顶部只留速度曲线和请求次数；一轮太短、画不出速度曲线时只留笔画，不留上方的空白；两者都没有时明细顶部不出现图。旧消息没有保存图，同样不出现。没有金额的回复（免费模型、价表缺失、估值未命中）这一格只显示 token 数：有图时它与金额一样悬停预览、点击固定，打开同一张图加 token 明细，不带费用明细一节（评审提出、用户 11-20 确认）；没有图时仍是原来的文字提示。笔画与速度曲线同为图表线条（`currentColor` 描边、直角端点），不是 §5 的数据色块成员。落点：`GenerationTraceChart`、`RunningTokenRatePopover`、`TurnGenerationTrace`；回归场景 `pnpm ui:check --page running-speed-trace` 与 `--page usage-cost-details`。

- **11-19 运行中发送：常驻提示条改为发送键上的提示**——#10998 在任务运行中、输入框有草稿时于输入框上方常驻一条提示（「任务运行中发送的消息默认排队。默认改为插话 ×」）。用户认为它在想发这一条的时候打断人去决定以后每一条怎么发，要求从发送键的悬停提示出发、平时不占界面，并在 HTML 原型上逐轮确认。现行：提示条及其「已关闭」本机状态删除；发送键提示在可插话的运行中任务里变成两行（下面一行是默认方式、紧挨发送键，上面一行是另一种方式），点哪行这一条就按哪种方式发；Enter 为发送键时按住 ⌘ / Ctrl 高亮滑到另一行、发送键图标随之变化，修饰键+Enter 与修饰键+点击按另一种方式发（收回 #10998「不提供临时反选快捷键」的范围排除）；左侧对调图标原地改默认、不发送。被否决的方案：发送键旁常驻「排队⌄」选择器（占界面）、横排带小尾巴的双按钮提示、提示顶部的「默认：排队　改为插话」文字行。落点：`DESIGN.md §14.6`（Send button delivery tip）、`SendDeliveryTip.tsx`、`resolveComposerEnterIntent` 的 `alternateOnModifier`。

- **11-18 运行状态栏：闪光呼吸柔和化，新增可选「状态动画」（闪光四式 / 光球 / 像素猫）**——设计负责人认为状态栏「正在生成…」的整行呼吸一闪一闪：原 1 → 0.45 → 1、`steps(18)` 的阶梯呼吸改为 1 → 0.7 → 1、`ease-in-out`（与侧栏 `session-breathing` 同曲线），仍按真实产出触发、静默期常亮，取代 08-07 的低帧率阶梯写法；此后呼吸只作用于文字。同日按负责人要求，参考 libraries.dev 的 Thinking orbs，在 设置 → 外观 → 回复动效 新增「状态动画」三选一，三种都随运行阶段换动作：闪光（默认）把 ✦ 拆成大星与两颗小星，做一闪一闪 / 旋转 / 迸火花 / 环绕四式，换式等一圈播完再换；光球最初用 `thinking-orbs` 库，负责人看后指出其状态在平面圆环与立体球之间跳来跳去，改为自绘的同一颗立体点阵球，各阶段只调转速、波纹、扫描线等参数并逐帧平滑过渡，库依赖撤回；像素猫用负责人提供并授权开源的 GIF，负责人要求去掉闭眼点头（读作摇头）、等待改用伸懒腰，现为思考摇尾巴、写回复奔跑、工具舔爪子、压缩 / 等待 / 后台伸懒腰，1:1 像素、身体略高出文字行。作为 §14.4 第十一类登记，并在「Registered looping indicators」补登闪光四式；也是 §1 / §7「工作区不放吉祥物」与「canvas 非 compositor 动画」的窄例外：仅此状态栏图标位及其设置预览，减少动效时静止，窗口隐藏时暂停。默认用户从此看到会动的闪光（此前是静态图标加整行呼吸）。现行落点：`DESIGN.md` §1、§7、§14.4（Cadenced running shimmer、Registered looping indicators、Running indicator styles）；`RunningIndicator.tsx`、`runningIndicatorPhase.ts`、`useRunningIndicatorPreference.ts`、`globals.css` 的 `.star-*`、`StreamFadeSection.tsx`。

- **11-16 交互回答输入框默认单行，文字换行后再展开为全宽**——用户指出提问卡回答框空白时也有约 108px 高（两行高的文字区加单独一行按钮），默认一行就够了，且多张交互卡片都有此问题。现行：普通回答、自定义回答、多选补充、撤回补充与计划反馈的输入框空白或单行时，文字与语音、发送按钮同处一行（约 48px）；文字换行或含回车后展开为全宽文字区、按钮移到下方，清空前不收回，避免输入中两种布局来回切换。修订 11-10「操作位于框内下方」的说法，全宽长文本体验保留。落点：`DESIGN.md §4 Inputs & Forms`（Interaction answer composers）；`useAnswerComposerExpanded.ts`；单页验证 `ask-user-question` 的单行断言。

- **11-12 #10019 旧阴影 ID 兼容修复**——生产注册与本地主题导出回归证实，删除 `shadow-chip-raised` 会使旧主题的 `shadow-menu: var(--shadow-chip-raised)` 引用失效。按治理合同 §4 保留旧 ID 及原 Light/Dark 默认值，仅作兼容项，不恢复生产 UI 的直接消费；这是对 11-11 A-14 实施范围的兼容修正，历史记录保留。现行落点：`DESIGN.md` §10、DTCG reference/semantic 与 desktop bindings、`colors.ts` 注册项及 ThemeService 回归测试。

- **11-12 内联字号加守卫，选中态外框登记例外（维护者追加裁决，随规范整理一组落地）**——B-06 只登记了内联字号不随「外观 → UI 字号」缩放的缺口；维护者追加：现在就加守卫，只拦新增，存量登记基线只减不增，登录 / Splash 品牌画布按已登记例外豁免。现行：`typographyDiscipline.test.ts` 新增 `inline-literal-size` 规则，`apps/desktop/src/renderer` 里白名单内的静态内联字号也判红；基线 `INLINE_SIZE_DEBT` 登记真实界面 11 处（技能市场 6、`MakerExperimentalView` 4、`ModelLightbox` 1）与核对时新发现的 CodeMirror 编辑器主题 6 处 px 字面量；登录画布家族 10 处（`LoginControls` 2、`LegacyMigrationDialog` 3、`LoginCaptchaOverlay` 5）与分享图片生成按次数登记为豁免，§3 豁免表「登录 / Splash 品牌画布」行补上 `LoginCaptchaOverlay` 与 `LegacyMigrationDialog` 的设计 px 字号。已验证新增一处、删掉一条基线或修掉一处未下调基线都会失败。选中态外框：`TemplateCard` 1.5px、外观页主题预览与壁纸预览 2px 不改，在 §7 登记「选中态指示」例外，允许 1.5–2px，普通容器仍为 1px。落点：`DESIGN.md` §3「内联字号守卫」条与豁免表、§7 Don't 边框条。

- **11-11 规范文档整理：合并重复、删除失效说法（维护者裁决：E-01 方案 B、E-19 方案 B，E-04 / E-06 / E-07 / E-08 / E-09 / E-10 / E-11 / E-14 / E-15 / E-17 / E-18 / A-08 / A-12 / A-13 / C-09 / C-10 / C-11 / C-14 / B-09 / D-02 / D-03 / D-08 / D-09 / D-12 / D-14 / D-15 方案 A）**——设计规范矛盾审核（基准 `6b8468f37c`）发现同一参数多处重复、部分说法已与代码不符，Agent 读到的颜色也不是大多数用户看到的。维护者要求给规范瘦身、去矛盾，只合并与删除，不重写其他章节。现行：称呼——原 Default 主题统一称 Classic，新用户默认是 CINDY，§9 速查表改列 CINDY Light / Dark（墨水写成「黑 88%」），Classic 降为附注，§15 标题去掉「可选」（E-01）。单一出处——按钮尺寸只在 §4 按钮结构块写一次（C-09）；用量图表几何、淡化与选中只留在 `usage-history-charts.md`，§4 两节合成一段指针，§5 只留圆角与点击区登记，§14.4 只留动效 token 与一次性超调例外，放大效果的适用范围写成「用量历史 + 供应商『远程与分享』页用量块」（C-10、D-08）；运行橙以 §15.14 为唯一正文，Desktop 中性按钮色值以 §15.10 为准（E-09）；品牌红用途只看 §15.10 白名单（E-08）；§7 圆角与 700 字重改为引用 §5 / §3（B-09）；CINDY 墨水透明度只在 §15.16，决策表 §9 只留裁决经过与对比度（A-13）；Android 更新弹层搬到手机设计指南 §9（C-14）。纠错——数值编辑源统一写成 `packages/design-tokens`（DTCG），`colors.ts` 是注册 API 与生成产物（E-04、A-08）；§9 示例拆分 Select 与 DropdownMenu，设置卡与输入框改为复用 `SettingsSection` / `ComposerCard`（E-06、E-07）；`status-badge-fg` 无界面使用，与 `shadow-chip-raised` 一样作兼容保留（E-10）；聊天代码块底为 `surface-elevated`，`perm-code-bg` 只给权限卡（E-11）；创建页登记可用宽度 < 560px 时的窄档位置（E-14）；外观页不再写「只保留三项」（E-15）；颜色门禁同时阻断规范外圆角（E-17）；治理、索引与入口的失效引用改到现行出处（E-18）；中性按钮的 8% / 10% 规则限定中性变体，并改正 `colors.ts` 旧注释（C-11）；`outline` 只对被聚焦元素本身失效（D-02）；展开收起参考实现改为 `components/ui/collapse.tsx`，`SectionCollapse` 改用 `--motion-base` / `--motion-ease-move`，默认值不变（D-03）；用量历史页面标题沿用设置页标题（D-09）；壁纸文档后半段的三张场景图规则只作退役兼容，见下条（D-12）；可点性文档旧接口名标为已被不变量 C 取代，「只多一条下划线」并入文件类型图标例外（D-14、D-15）；决策表「跳过登录」文字色标注 Desktop 已改为墨水次要档（A-12）；台账人工区去掉「尚未合并」、过期复查日期与临时负责人安排，未排期的下一动作写「待定」，`owner` 列按台账 schema 保留（E-19）。在最新 main 上核对时已失效、不再处理：E-18 中豁免表 Toast 一处（A-15 已把 Toast 改为 token，条目已删）、A-08 中权限高亮 token 的出处（§2 已无该句）、D-02 中输入框 `outline: revert` 的误述（已更正）。被取代：§9「Default-theme values」速查与三条示例、§15.13 品牌红 only-for 清单、§15.8 失效消费者行号、§7 圆角与豁免域列举、决策表 §9 的透明度列。落点：`DESIGN.md` §2、§3、§4、§5、§7、§9、§10、§14.2、§14.4、§15；`design-governance.md`、`cindy-design-system.md`、`token-decision-table.md`、`design-inventory.md`、`usage-history-charts.md`、`message-link-clickability.md`、`wallpaper.md`、手机设计指南 §9；`motionDiscipline.test.ts` 基线删去 `SectionCollapse`。

- **11-11 壁纸文档退役场景归档（D-12）**——Window Companion、Future Atelier、Dream Wander 已于 2026-10-17 退出选择器，`wallpaper.md` 后半段仍按「三张场景图」写现行规则。现行：通用的动态壁纸规则（固定机位、按需下载与校验、每窗一个解码器、静态 / 动态切换淡入淡出、消息层淡出）改写为适用于所有内置视频；三张退役场景只保留兼容已保存选择所需的说明（构图、遮罩、素材规格与「不得重做动效」）。以下为原文中只属于这三张场景的美术与动效验收要求，原样归档：

  > The scene-led Cindy wallpaper alternatives (2026-10-01) place the recognizable
  > character and black cat in three distinct illustrated environments: a sunny
  > window, a futuristic atelier and a floating garden above clouds. Preserve each
  > landscape as one viewport-sized, cover-fitted canvas behind navigation, chat and
  > tools. Do not confine the scene to chat, fade its edges into a separate backdrop,
  > or reposition/scale it when sidebars open: that splits the app into disconnected
  > pieces (user correction, 2026-10-01). Only window resizing changes the crop.
  > These curated scenes use a lighter theme-derived
  > veil than arbitrary photos, with a stronger Dark veil to preserve reading
  > contrast. Validate real long messages, not only empty chat views.
  >
  > The three approved scenes also offer an explicit Static / Dynamic choice (2026-10-01).
  > Static remains the default. Dynamic uses a silent, subtly moving loop with a fixed
  > camera, preserving the same composition and full-window crop. Camera position,
  > viewing angle and field of view must stay constant throughout the entire loop,
  > including Dream Wander and Future Atelier (user correction, 2026-10-02). No pans,
  > tilts, dolly movement, zooms or perspective drift; matching first and last frames
  > alone is insufficient. Built-in static artwork
  > uses 3584×2240 WebP. The three official scenes use bundled 640×400 previews and
  > download the full WebP or 2304×1440 MP4 on demand (2026-10-15 decision), with no
  > resolution switching on window resize. Only the previews enter the Renderer bundle.
  > The motion approved on 2026-10-02 is preserved frame for frame at its original
  > 24fps. The 2304×1440 delivery is Real-ESRGAN anime-video super-resolution
  > of the approved 1214×758 sources, not native 2K generation; do not regenerate,
  >
  > Environment motion must be clearly perceptible rather than concentrated on the
  > character (user correction, 2026-10-01). Animate existing foliage, curtains and
  > leaf shadows in the sunny scene; rain, plants and reflections in the atelier;
  > clouds, grasses, vines and waterfalls in the floating garden. Keep architecture
  > and the camera stationary. Prefer several slow, independent environmental rhythms
  > with restrained character movement; verify foliage crops and loop transitions,
  > including after the Light/Dark readability veil is applied.
  > For the floating garden, keep the environmental amplitude restrained: tiny leaf
  > and vine-tip movement, slow cloud-edge drift and fine downward water flow. Avoid
  > large drifting petals, rolling cloud banks and whole flowerbeds sweeping across
  > the view (user correction, 2026-10-01). Demonstrate motion in recordings of the real
  > chat interface with messages, composer and pane chrome, not only isolated artwork.
  > In the sunny window scene, keep the curtain close to its resting drape: small,
  > slow folds rather than large billows across the window. Nearby leaves and light
  > shadows should move gently without competing with messages (user correction,
  > 2026-10-01).
  > The window scene needs infrequent, natural blinking and coherent whole-scene
  > motion (user corrections, 2026-10-01). Judge hair, face, eyes, cat, curtains and
  > foliage together at normal playback speed. Do not retime an isolated eye patch
  > against a differently moving face or reverse hair motion to manufacture a loop.
  > Keep the blink gentle and the environment moving at a steady pace: never speed
  > up the entire frame to shorten a blink, which also accelerates curtains, hair and
  > shadows (user correction, 2026-10-02). Avoid mid-blink reopening, alternating-frame
  > holds and doubled eyelid outlines. Decoder frame counts alone do not establish natural
  > motion; inspect the complete action and loop boundary before accepting an asset.

- **11-11 颜色与主题一组落地（维护者裁决：A-03 A、A-04 A（含 E-16）、A-05 B、A-06 A、A-07 A、A-09 A、A-14 A、A-15 A、A-16 A、E-02 B、E-03 A、E-05 A、E-12 A）**——设计规范矛盾审核（基准 `6b8468f37c`）颜色组。改界面：Classic 的 `text-primary-hsl` / `surface-hover-hsl` / `text-tertiary-hsl` 改为与 hex 同色（Light `0 0% 9%`→`0 0% 15%`，Dark `60 2% 17%`→`60 2% 23%`、`0 0% 45%`→`0 0% 64%`；`text-tertiary-hsl` 跟随次要档，与 CINDY 一致；取代 DS-8「历史 HSL 不按名称纠正」），Classic 浅色 shadcn 正文/主按钮略浅、深色侧栏与标题栏悬停更明显、深色侧栏灰字提亮一档；聊天输入框占位字注册默认改为占位档本身（不再叠 40%），删除 CINDY 的同值覆盖，未使用的 `chat-placeholder-text` 改指占位档（ID 保留）；图片预览底、文件预览「未保存」浮签与旧副本横幅、worktree 失败提示、计划保存失败、搜索错误、转换对话框对勾、语音权限对勾、终端错误改走现有 token，删除 composer-pill 兜底色；`.diff` / `.patch` 文件在文件预览与文档预览里按 `--diff-*` 整行上色，patch 代码块与 diff 代码块同款渲染，深色 hljs 增删行改走 token；Toast 四色改走 `--focus-ring` / `--card-status-done` / `--warning-fg` / `--card-status-error`，撤销 10-30 续期的 Toast 豁免（与已过期的 composer 兜底豁免一起移入归档）；CINDY Dark `sidebar-item-hover` 由白 9% 并入墨水阶梯白 6%（取代 07-21 玻璃面白 9%；核对 #9828 只改侧栏底色、薄黑与系统磨砂，未改此值）；计划编辑框去掉自设光标、CodeMirror 主题删除被全局规则覆盖的 `caretColor`。只改规范：§2 补登在用的功能彩色（推理强度、价格档、Fast 蓝、收藏金、引擎徽标、SSH 状态点、Skill Hub 审核徽标、info 蓝），完整清单改为 §2 + §10 + §15.4 合读；§2 渐变清单补登模型名预算彩虹（7 段、深浅两套、只用于折扣路由模型名文字）、GhostTool 中性扫光与 Computer Use 光晕，改正 §7 / §15.4「中性色条」说法；§10 登记 `--shadow-soft-panel` 为命令面板 / 确认框阴影基值并删除未使用的 `--shadow-chip-raised`，§7 只引用 §6 清单；§10 豁免表补 `--warning-accent` 根 token，四个跟随者写成 `= var(--warning-accent)`；§15.11 登记截图标注光标跟随画笔色为例外；§15.4 改正 `destructive` / `search-match-bg` 与 `HSL_FORMAT_IDS` 的关系，`cindyThemes.test.ts` ③ 补「名单外不得写成 HSL」断言；CINDY 主题与冻结数据文件头改为数值看 `packages/design-tokens`、规则看 §15。现行落点：`DESIGN.md` §2、§7、§10、§15.4、§15.6、§15.11、§15.16；`packages/design-tokens` 源与生成物，`cindyDecisionData.ts` 与两份冻结快照。
- **11-11 动效一组：面板宽度回到 base 档，循环指示器逐个登记或移除（2026-11-11 维护者裁决：D-04 方案 A、D-05 方案 C、D-06 方案 C、D-07 方案 A、D-11 方案 B、D-16 方案 A）**——设计规范矛盾审核（基准 `6b8468f37c`）发现动效规范、开发规范与代码三方不一致。D-04：左右侧栏、标题栏红绿灯让位与浮动按钮簇、文件浏览聊天栏的宽度动画写死 250ms，比面板开合的 base 档（200ms）慢；Toast 列表重排写死 300ms + 浏览器默认 ease-out。现行：全部改用 `--motion-base` / `--motion-ease-move`（侧栏开合快 50ms），开发规范不再写死数值；新增守卫禁止 renderer 的 `.ts` / `.tsx` 写死时长与 `cubic-bezier`，存量 67 个文件 117 处登记为只减不增的基线。D-05：语音「整理中」转圈与麦克风波形在 SVG 内部做循环动画，违反「SVG 上不做动画」红线，但改到 HTML 层会让多行文字每帧重绘抖动；登记为 SVG 例外，转圈从 0.9s 改为共用的 `--motion-spinner-cycle`（1 秒）。D-06：Thinking 三点与 GhostTool 运行扫光登记为循环例外；插件页唯一一处呼吸脉冲未读点改为与其他未读点一致的静态点（`AttentionDot` 去掉 `breathing`）；已无人使用的 `session-card-prog`、`session-running-dot-wave` 残留样式删除。D-07：Agent Island 设置页吉祥物预览登记为品牌例外，代码与参数保持现状。D-11：壁纸视频 Static / Dynamic 淡入淡出从 base（200ms）改为与预览图相同的 fast / ease-move（150ms），下载进度条的 base + linear 登记为窄例外（以 #9828 后的现状为准，只改时长）。D-16：菜单栏面板任务列表的运行中图标扩散环（2.2s）与呼吸点（0.8s）补登记，代码不动。被取代：§14.4 菜单栏「持续动效只有液面涟漪与份额条高光两种」的说法、`wallpaper.md`「视频淡入淡出 base/ease-move (200ms)」、`desktop-development.md`「250ms 宽度动画」。落点：`DESIGN.md` §14.4（Panel width and list reorder、Registered looping indicators、红线、菜单栏段落、Application wallpaper）、§15.7（Agent Island mascot preview）；`wallpaper.md`、`macos-menu-bar-quota.md`、`desktop-development.md`；守卫 `motionDiscipline.test.ts`。

- **11-11 固定行高的定义扩展到 rem 与 Tailwind 数字档（维护者裁决：方案 A）**——设计规范矛盾审核（基准 `6b8468f37c`，B-01）发现：§3 只把 `text-<n>` + `leading-[Mpx]` 算作固定行高缺陷，§4 DS-11 却要求行框随字号设置增长；而 Tailwind 自带的 `leading-3…10` 是 rem 长度，字号设置只改写 `--text-*`、不改根字号，UI 字号 24 时 `text-13` 变成 22px 而 `leading-5` 仍是 20px，多行文字几乎贴住。守卫只匹配 `leading-[数字px]`，renderer 中同类组合约 370 处，包括共享的 ErrorNotice 与 DownloadToast。维护者在三个方案中选 A：补规范和守卫，先改共享组件，存量分批。现行：固定行高 = `leading-[Mpx]` / `leading-[Nrem]` / `leading-3…10`，一律改无单位比例（原 px ÷ 默认字号）；守卫只拦新增，存量 119 个文件 375 处登记为只减不增的基线，按区域分五批迁移。被取代：#1553「只有 px 行高算缺陷」的口径。落点：`DESIGN.md §3` 排版 non-goals 行高例外条款；`typographyDiscipline.test.ts` 的 `fixed-leading` 规则与 `FIXED_LEADING_DEBT`；`components/ui/error-notice.tsx`、`components/ui/toast/DownloadToast.tsx`。

- **11-11 确认弹窗按钮顺序改为「取消在左、主操作在右」，标准按钮成为唯一呈现（维护者裁决：C-01 方案 B、C-02 方案 A）**——设计规范矛盾审核（基准 `6b8468f37c`）发现：§4 规定确认弹窗按「主操作 → 可选第三按钮 → 取消」排列（DS-6），但 `ConfirmDialog` 另有未登记的 `cancelFirst` 开关，9 处调用把取消挪到左边，同一 App 出现两种顺序；同时 §4 仍写 `presentation="standard"` 只在两处删除入口试点，实际已有三十余处显式使用，其余调用仍是旧呈现，长按钮文案会冲出弹窗。维护者选 C-01 B：所有确认弹窗统一为取消在最左、主操作在最右，三个按钮时为取消 → 第三按钮 → 主操作，移除 `cancelFirst`；选 C-02 A：标准按钮设为唯一呈现，移除 `presentation` 参数，Full Access 与插件授权确认一并统一（对话内权限卡不是 ConfirmDialog，不受影响）。默认焦点仍落在取消（Radix 按 Cancel 定位，与 DOM 位置无关），`autoFocusConfirm` 与逐字输入分支、Enter / Esc 行为不变。手写弹窗中按钮顺序相反的一并对调：「删除定时任务」「任务运行时插件」，以及供应商分享 / 中转 / 供应商组共用底栏的申请、粘贴链接、成员备注、分享审批、中转审批、加入供应商组，和账单结账失败态的「关闭 / 重试」。被取代：DS-6 D3 的「主 → 第三 → 取消」排列与「仅两处 opt-in」范围。落点：`DESIGN.md §4` Inputs & Forms、Dialog & Modal（Button order / Focus on open）；`components/ui/confirm-dialog.tsx`。

- **11-11 对话框其余：删除伙伴改用共享确认弹窗、「下次不再提示」用共享复选框、弹窗一律带浮层阴影（维护者裁决：C-05 A、C-13 A、C-04 A、C-06 A、A-01 A、C-03 A）**——设计规范矛盾审核（基准 `6b8468f37c`）对话框组的其余条目。改界面：删除伙伴的确认弹窗原是手写的一套（右上角 × 与「取消」并存、取消是无边框小字、标题红色、正文 12px），改用共享 `ConfirmDialog` 的破坏性样式，去掉 ×、取消变描边胶囊、标题常规色、正文 16px，取消在左；删除失败提示保留在弹窗内（C-05）。共享确认弹窗里的「下次不再提示」从手写 14px 原生复选框改为共享 `Checkbox`（16px、`--text-primary` 强调色、统一焦点环与禁用态）（C-13）。实验页「关闭会话」不是确认步骤，从红底实心改为 `tone="danger"` 红字透明底；数据库清理与图像生成中断两处手写确认的红底按钮写法统一为与 ConfirmDialog 相同的 `variant="primary" tone="danger-solid"`，外观不变（C-06）。只改文档：`danger-solid` 的使用范围从「只给 ConfirmDialog 的确认按钮」放宽为「确认弹窗的最终确认按钮」，含同结构的手写确认，手写确认优先迁到 ConfirmDialog（C-06）；确认弹窗正文以代码为准写成 regular 400，标题仍为 500（C-04）；所有弹窗（确认与其他）统一保留现有浮层阴影 `--shadow-menu`，§6 层级表新增「Floating」一行，Lifted 行与 §2 居中卡片不再列模态，§1 的阴影例外改为指向 §6 登记（A-01，维护者备注；并入 B-17）；按钮迁移说明去掉已过时的「legacy ConfirmDialog」（C-03）。被取代：§2「Centered-card layouts（含 modal）无需阴影」、§6 Lifted 行的「modals」、§1「窄例外由 §10 的 Token 约束」、§4「Title / description … medium weight」与「danger-solid reserved for the ConfirmDialog confirm button」。落点：`DESIGN.md` §1、§2（Layer rule、ConfirmDialog Danger）、§4 Buttons / Desktop settings controls / Dialog & Modal、§6；`BotDeleteDialog.tsx`、`confirm-dialog.tsx`。

- **11-11 字体一组：标题字重统一为 500，§3 / §5 对齐生成源与实际用法（2026-11-11 维护者裁决：B-03 方案 B，B-02 / B-04 / B-05 / B-06 / B-07 / B-08 / B-11 / B-12 方案 A）**——设计规范矛盾审核（基准 `6b8468f37c`）发现标题字重四处说法不一：字重阶梯写 500，Hierarchy 表 Card Title 写 400，§7 写 400/500，§4 DS-11 又规定表单弹窗标题 18/600、紧凑提示标题 15/600，相邻弹窗看起来轻重不一。维护者选 B：标题全部回到 500。现行：桌面端页面、弹窗、分区、卡片与提示卡标题一律 500，600 只做局部强调、不用于标题；登录 / Splash 品牌画布的标题按 §16 / `login-flow.md` 的明确规定取字重（§3 豁免表的 700 只限该行所列文件，注销状态气泡标题 Regular 400），登录规范没有规定的界面同样用 500；手机端角色表不变。代码：原先 600 的 16 处弹窗标题（服务商、MCP、语音、代输入、技能扫描、Cindy Make、中转服务、任务标签等）、9 处提示卡标题（权限、插件授权、重命名、计划审阅、插件配置、收起的提示卡外壳、远程桌面确认）与 12 处页面 / 卡片 / 面板标题改为 500，自动化表单弹窗标题由 400、人机验证弹窗、文本附件读取失败提示与 Review 授权确认窗（main 进程生成的独立窗口）标题由 600 改为 500；分组小标签、表头与名称不是标题，仍可用 600。同批纯文档纠错：§3 Hierarchy 桌面行按实际角色重写（13px 按钮与可阅读说明、15px 聊天正文与卡片标题、20px 页面标题；去掉「按钮 18px」）；代码行改为跟随 `--app-code-font-size`（默认 14，可设 10–24）与系统等宽栈；UI 与代码回退字体栈改为引用生成值并说明中文字体排在 Segoe UI 之前的原因；§5 间距改为引用生成的 DTCG `space-*`（4px 基准，含 2px 半档），删除手写的 8px 基准与 12 档；豁免表改正桌面守卫扫描范围（整个 `apps/desktop/src`）与 xterm 字号来源（`terminalSize`，默认 13，可设 10–24），补登 Windows 任务栏角标 8–12px / bold；§3 登记内联字号不随 UI 字号缩放的缺口与分批迁移计划，存量本轮不改。被取代：DS-11「provider/MCP form title 18/600；compact prompt title 15/600」、§7「display headings 400 / 500」、§5「Base unit: 8px」及 12 档列表。落点：`DESIGN.md` §2 Windows 角标条、§3、§4 DS-11、§5 Spacing System、§7；`typographyDiscipline.test.ts` 盲区注释。

- **11-11 英文文案一组：统一 sentence case，写作规则只拦新增（维护者裁决：B-13 A、B-14 A、B-15 A、B-16 A）**——设计规范矛盾审核（基准 `6b8468f37c`）发现：§11.2 要求英文按钮、标题用 Title Case，而 en 词库约 455 : 129 以 sentence case 为主（B-13）；§11.1 的写作规则在 en 词库里大量违反，含 Please 237 条、直引号 120 条、successfully 5 条、无宾的 Confirm / OK / Submit 15 条，且没有存量登记（B-14）；§11 仍写「5 种语言」，实际 12 种，es / fr / de / pt 与文言版没有大小写与标点规则（B-15）；§11.1 与 §2 的示例 `Spelunking…` 已不存在（B-16）。维护者裁决：英文统一 sentence case，专有名词、产品名、保留英文的术语、缩写与系统界面名称例外，存量 Title Case 随页面改动迁移；保留写作规则，先修高频文案，新增由 `check:i18n-glossary` 的英文写法规则拦截，存量 350 条登记进 `i18n/glossary-baseline.json`，只减不增；语言数改为引用 `SUPPORTED_LOCALES`，按词库现状补各语言标点（fr 冒号等前空格与 « »、de „ “、es ¿ ¡、pt-BR “ ”）；示例改为 `Thinking…`。被取代：§11.2「英文 labels / buttons / titles / tabs 用 Title Case」。落点：`DESIGN.md` §2 Thinking Orange 条、§11 导语、§11.1、§11.2；`scripts/shared/glossary-rules.mjs` 的 `findEnglishCopyIssues`；`docs/dev-rules/engineering-conventions.md` §5.1。

- **11-10 交互回答输入框统一全宽、操作放框内**——用户指出撤回补充卡中语音和长文字发送按钮挤占输入宽度，要求所有交互输入一起优化。普通回答、自定义回答、多选补充、撤回补充与计划反馈改用全宽输入区，已有语音及发送操作位于框内下方；发送复用主消息输入框的纸飞机图标，动作名通过提示和无障碍标签保留。多选自定义输入只保留一个发送入口。落点：`DESIGN.md §4 Inputs & Forms`、桌面 `AskUserQuestionPrompt` / `PlanActionCard`、手机 `InteractionPanel`；证据：`ask-user-question` 的 withdrawn / input-free / input-custom / input-multi / input-plan 窄屏深浅色场景。

- **11-06 桌面伙伴展开行与任务列表模式的任务行统一**——用户发现展开后的伙伴行比列表模式的一条任务高（头像外层是行内盒，落在文字基线上把行撑到 66px），要求「和任务一样高」，看过选中对比图后要求选中样式也统一。现行：伙伴、远程伙伴、多电脑 Cindy 与群行共用任务行的高度（`SIDEBAR_LIST_ROW_HEIGHT_CLASS`，默认约 59px，随界面字号缩放，头像仍为 44px）与选中样式（`SIDEBAR_LIST_ROW_ACTIVE_CLASS`：实色底 + 文字色 + 1px 内描边），行间距由 4px 改为与任务一致的 2px，行圆角由 12px 改为任务行的 8px（悬停与选中底色同形）。被取代：10-29「伙伴选中用淡色表面、不用任务侧栏选中底色」。收起头像行的圆形描边选中不变，手机端不变。落点：`cc-agent/sidebar/listRowStyle.ts`、`desktop-bot-list-status.md`；守护：`teammatesSectionSpacing.test.ts`、`teammates-section` 单页验证。
- **11-05 填充按钮的悬停与按下改由基础色算出，借鉴苹果「基础色 + 系统效果」**——用户看 `cta` 按下色时发现白字按钮按下反而变亮（公式朝按钮文字色混 10%），11 个内置主题中 4 个反向；发送按钮在非 Cindy 主题没有悬停和按下反馈；授权按钮按下明显变亮；确认框按下与悬停同色。用户要求统一成一条规则，便于以后做更自由的主题自定义，看过对比图后确认。规则：OKLCH 亮度悬停 -0.045、按下 -0.085，亮度不高于 0.25 的底色改抬到 0.27 / 0.355。步长由 Cindy 定稿值反推（浅色 -0.051 / -0.091，深色 -0.036 / -0.079），Cindy 不留例外：`#2E3237` / `#25282C` → `#303337` / `#27292D`，`#E2E2E2` / `#D4D4D4` → `#DFDFDF` / `#D2D2D2`。唯一例外是深色 `danger-solid` 继续朝文字色走，否则对比度低于 4.5。列表与菜单悬停、登录页、设置页自有按钮、中性按钮不在范围内。落点：DESIGN §4 Filled button states、§15.10；`themes/filledButtonStates.ts`；`buttonStateContrast.test.ts`。

- **11-04 规范内部矛盾第二轮清理，纯文档**——对最新 main 通读后，修正能从日期、代码和产品规则直接判定的矛盾，不改任何界面数值。其中 `Desktop group progress capsule` 从 `DESIGN.md §5` 退役：群聊进度已于 10-31 改为时间线内的过程记录入口（`BotGroupLiveStatus.tsx`、`bot-group-chat.md §5`），胶囊外框不再存在。隐藏渠道记录改为打开普通任务页（`cindy-bots-runtime.md`）。文字层级收窄：10-22 裁决针对 Cindy，其他内置主题只要求不倒置。阴影与渐变清单、CTA 按下色等需要裁决的项未动。落点：`DESIGN.md` 与各专题文件；清单见 `cindy-design-system.md` 版本记录。

## 2026-10

- **10-31 余量变色统一为一条规则 + iPhone 组件液柱按余量着色（D）**——用户看 iPhone 组件觉得灰色液柱在桌面上发闷，对比品牌色、柔和品牌色、统一心动橙与按余量变色四个方案后选 D；同时要求把「什么时候黄、什么时候红」在各端统一。现行：最紧窗口剩 ≤30% 黄 `#F3A115`、≤10% 红 `#EF4444`，服务端警告至少黄、超限/被拒为红，余额按剩余占比、为零即红；判据唯一来源 `@cindy/maker-shared/quota-level`。用户裁决：Mac 菜单栏面板与 App 进度条充足时保持中性灰，只统一黄红；iPhone 组件充足时青绿 `#14B8A6`/`#2DD4BF`。同日追加裁决：液柱界面（Mac 面板、iPhone 组件）的百分比、金额和重置时间数字不变色，只有液柱、光晕和详情圆环着色；没有进度条的纯文字处（输入框胶囊、模型行百分比、手机任务菜单）仍给数字上色。再追加：重置时间单独一条规则——周期长于 1 天的窗口按当前节奏到重置时用不完，离重置 ≤1 天黄、≤6 小时红（用户选「按节奏算」，不设余量门槛；实测周限最后一天几乎总是用不完，除非已用约 86% 以上），与液柱颜色互不影响，只用在 Mac 面板与 iPhone 组件。同日用户裁决：Cindy 本期配额（组织预算）不做这条提醒；液柱下只显示时长，不再带「后重置」。被取代：菜单栏/组件的 15%/用完、桌面输入框胶囊按供应商各异（Codex 从不变色、Kimi 80%、智谱 20%）、Mac 与手机的红 `#D91F37`（深色组件上发暗，用户看对比后改用桌面原有的 `#EF4444`）、Mac 黄 `#EA6B17`、手机任务菜单看不见的警告色。落点：DESIGN.md §2 额度色条目、§macOS menu bar 状态色、§10 Mobile token 表；Desktop `--quota-bar-crit` 维持 `--error-flat`（`#EF4444`），桌面 token 无改动。

- **10-30 额外模型费用统一为「附加费用」，入口复用现有用量显示（#8082）**——用户要求图片、视频、语音等额外模型调用的费用不另开入口：消息底部的价值写成「价值 xx + xx」，加号后是本轮附加费用合计，展开后解释；右下角沿用现有「本任务价值」，只显示一个累计总额，不拆成两个。悬停临时查看、点击固定、手机点击，两处共用同一个用量面板。明细按模型与实际调用渠道分行（同一模型走不同渠道也分行），标明订阅账户的估算价值、Cindy AI 扣费与其他渠道，不按图片／视频等内容类型分类；主对话同样可能用到多个模型。没有额外调用时不显示无意义的「+0」；不同币种不静默换汇；总价值包含对话折算价值与附加费用，不得描述成全部实际扣款。

- **10-27 登录页面板、控件、描边、主按钮与悬停/按下并入墨水口径**——用户先看了亮 / 深两套「现在 vs 方案」对比稿，深色面板在 A（`#1F1F1F`，主界面卡片档）与 B（`#272727`，输入框档）之间选了 A，其余按方案执行。被取代：登录页自有的「墨黑–米白反色」实色（面板 `#FBFBFB` / `#312F2F`、控件 `#EEEEEE` / `#2C2A2A`、主按钮 `#2A2828` / `#EEEEEE`、暖灰描边与白边）、2026-07-24 Figma「全按钮族 hover 叠白」口径及其状态矩阵、禁用钮「深底叠白 70%」。现行：面板 = 主界面卡片面，控件 = 墨水填充，描边 = 墨水线，主按钮 = 主界面反相 CTA（亮色因此由暖黑变为 `#3C3F43`），填充控件悬停 / 按下叠同色墨水加深一档，反相按钮叠黑；Apple 圆钮另设 `login-overlay-apple-*`；禁用主按钮 = 墨水填充 + 占位字，`login-disabled-button-overlay` 退役（ID 按治理合同 §4 保留）；旧版导出的本地主题（至少 10 个登录色同时等于历史值才认定为旧快照）里等于该模式历史默认值的 `login-*` override 在加载期丢弃（对照表取自冻结快照全部历史，`loginLegacyDefaults.json`）（不沿用主界面 Button 的 60% 透明度，因首屏主按钮默认禁用）。反相按钮按下叠黑亮色取 40%（用户看实图后要求比悬停明显更深）。浏览器回调页内联常量同步。`login-*` 仍是独立 token 族，不跟随扩展主题；Mobile 登录皮暂不改。落点：`DESIGN.md §16.1 / §16.5`、`loginInkLadder.test.ts`、`desktop-color-defaults.json`。

- **10-26 滚动截图沿用截图流程，不新增独立面板**——用户指出缩小预览／保存面板割裂体验。滚动时保留原选区，在选区外预览拼接结果并提供编辑、保存、取消、完成；完成复制并关闭，编辑回原标注器。预览缩放不得降低导出尺寸。落点：`DESIGN.md §4`、`RegionScreenshotOverlay`、`ScrollCaptureOverlay`。

- **10-26 群聊顶栏群名下一行改为人数，不再列出所有成员**——用户指出群名下面把成员名用「、」平铺列满，跨账号的群里「Miao (dash)、Cindy (chris)、dash、Opus (dash)…」又长又乱，要求「不能列满」。现行：Desktop 与 Mobile 群聊顶栏群名下只写「N 位成员」（人与伙伴一起算，Desktop 用等宽数字），不再在这一行标「负责人」；Desktop 有人在发言、安排或做某一步时，这一行换成原有的进行中状态（✨「X 正在说…」），结束后回到人数；Mobile 群聊主界面始终显示人数，不做该状态切换。完整名单移到悬停提示（Desktop）与读屏标签（Mobile），群设置的成员列表不变；私聊仍显示对方名字。`memberCount` 文案由「N 位伙伴」改为「N 位成员」，因为群里也有人类成员，群设置抽屉同步受益。被取代：bot-group-chat.md §5「成员名单（负责人带标）」。落点：`BotGroupChatView.tsx` 顶栏、`BotGroupChatScreen.tsx` 副标题；单页场景 `group-chat --case crowded`。

- **10-24 手机退役「任务／伙伴」两种首页模式：伙伴与任务完全打平，和电脑一致**——用户指出伙伴段上线后抽屉里的「任务 | 伙伴」切换和标题范围菜单里的「伙伴」仍是一套独立筛选，既然伙伴已经并入任务首页就不应再有独立筛选。现行：首页只有一种；抽屉不再放任务／伙伴分段控件，标题范围菜单不再列出伙伴；首页搜索同时列出匹配的伙伴；伙伴未读显示在伙伴段行与头像条蓝点上。被取代：10-13 的任务／伙伴左右滑动切换、伙伴首页、分段计数与菜单键注意点（`menu-attention` 资源已删除）。旧版本存下的「上次停在伙伴页」偏好在下次写入时清除，不再恢复。落点：`DESIGN.md` 手机首页段落；`apps/mobile/src/session/HomeSurface.tsx`、`HomeTeammatesSection.tsx`、`useHomeMode.ts`。

- **10-23 登录页文字并入墨水阶梯；移除 `figma-component-spec.md`**——用户裁决：登录页不再单独挑灰，文字与主界面共用一条墨水阶梯，规则只写一处。`login-*` 仍是独立 token 族（只跟随 light / dark、受主题导入保护），但标题、输入已填字、回调页标题取正文档 88% / 82%，副标题 / 倒计时 / 「跳过登录」/ 回调页正文取次要档 56% / 55%，输入占位取占位档 32% / 30%；品牌回调页（`oauthResultPage.ts`）的标题、正文与错误码细节同步改用墨水档；新增 `loginInkLadder.test.ts` 断言六个 token 与 CINDY 主界面同值。背景：原副标题双模同值 `#6F6F6F` 在深色面板 `#312F2F` 上只有 2.6:1（现 5.2:1）；亮色输入占位 `#D4D4D4` 在输入框上 1.3:1 几乎看不见（现 2.2:1）；其余各档视觉基本不变（亮色副标题 4.9 → 4.9，深色已填字 12.3 → 10.1）。按钮前景（主按钮字、链接字、禁用钮字）不属文字档，保留实色。同批移除 `figma-component-spec.md`：它是 2026-07 的 Figma 组件逐态读取记录，7 月底后未再回写（10-01 画布底改值等均未跟进），现行值早已以 `DESIGN.md §16` 与代码常量为准；仍现行的按钮族 hover / pressed 状态矩阵已迁入 §16.5，其余为历史读取记录，可在移除前的提交 `70b32d7578` 查阅。范围：Desktop；Mobile 登录皮暂保留原实色，另行收拢。现行落点：`DESIGN.md` §16.1 / §16.2 / §16.5，`colors.ts` login 组，`oauthResultPage.ts` 品牌回调页。

- **10-22 Cindy 中性色改为墨水加透明度（苹果 label 色做法）：文字、悬停与选中底、边框；退役 U2、2026-08 文字暖阶梯与双锚定**——用户在实验皮肤 Cindy Next 里对比后裁决：Cindy 的中性色不再逐档挑实色灰，统一为浅色黑、深色白加透明度。文字：强调 95/100%、正文 88/82%、说明 70/66%、次要 56/55%、三级 44/40%、占位与禁用 32/30%，层级严格由深到浅；填充与线：柔和悬停 3.5/4%、悬停与标签底 5/6%、选中与按下 8/10%、弱档 10/13%、边框与分割线 8/10%；浅色关闭态开关轨道随之由 `#888888` 加深到 `#808080`，压在悬停行上保住 3:1；Fast/思考小开关的关闭轨道原本借用禁用文字色，改为跟随开关关闭轨道；三处设置输入框去掉叠在占位色上的额外透明度，与标准输入框一致；随后整体复查，把组件里不合规则的文字一并收回到档位：借用三级/说明/次要档的占位文字 25 处改用占位档，在文字色上再叠透明度假装层级的 110 处改用最接近的档位(深色悬浮提示等反色底、分段选择器内的计数、拖动影子 9 处按规则保留)，写死的灰色 1 处改用次要档，主聊天输入框占位不再叠 40%，并新增 `textTierDiscipline` 守卫防止退回。10-23 用户追加裁决：思考过程正文由三级改为次要（三级下浅色 3.2、深色 3.8 过淡；次要浅色与改前持平 4.8、深色 6.1）。同时修复半透明墨水带来的图标问题：多段描边的图标在笔画交叉处叠色出深点（浅色）/亮点（深色），改为整枚合成（`globals.css`，lucide 自动生效，手画多段单色图标加 `data-ink-icon`）。背景：原 Cindy 的三级比次要更醒目（浅 `#6B6B67` 对 `#888883`，深 `#C1C1C1` 对 `#6F6F6F`），「平时三级、悬停变次要」会越悬停越淡；占位与三级同值，读起来像已填写；深色下标签底 `#1D1D1D` 比卡片 `#1F1F1F` 还暗；实色灰和实色边框压在毛玻璃、壁纸上会丢层级或变成一道道白线。实测：壁纸·浅色时侧栏的时间、项目名、分组标题约 1.5:1 → 约 2.7:1，浅色悬停与页面色差 1.04 → 1.10。用户确认范围时已知悉：壁纸上的分割线会明显变淡（嫌淡可把边框提到 10–12%）。被取代：§15.5 U2（及其反向冻结）、§15.16 浅色「文字渐进暖」与「双锚定」。同时改写壁纸一节「Never reduce text or control opacity」的措辞：原意是调壁纸可见度时不淡化文字与控件，并非禁止半透明文字色。范围：Desktop 的 Cindy 皮肤；其他内置皮肤与用户主题不变，Mobile 另行阶段。现行落点：`DESIGN.md` §2 / §7 / §10 / §15.5 / §15.6 / §15.16，`token-decision-table.md` §9.1–§9.4。

- **10-22 伙伴输入框双按钮切换**——用户审核交互原型后确认：空输入保留听写与语音对话两个按钮，有可发送内容后在同一槽位显示发送。初稿缩放不明显，按用户反馈扩大到图标 55% ↔ 100%，保留 250ms；按钮壳和命中区固定，不弹跳。只用于本机一对一伙伴，录音、停止、排队和编辑待发内容沿用现有语义。现行依据见 `DESIGN.md §14.4`，实现为 `ChatInput` / `SendButton`，真实组件回归与单页验证随 [#6768](https://github.com/makecindy/cindy/pull/6768) 交付。

- **10-22 消息平台隐藏任务记录登记为无框文字点击层**——用户要求点击记录进入只读详情，并保留列表原有样式；中国大陆版 macOS 测试包已验收。现行：`BotChannelsPage` 的记录名称与摘要是一处窄口径无框文字控件，静止、悬停和按下都不加底、边框或圆角；「重新开始」仍是已登记的紧凑次要按钮，不属于该豁免。键盘焦点用 `--focus-ring` 的 box-shadow ring，因为全局规则会抹掉非输入控件的 outline。这不是设置页其他操作的通用豁免，也不新增键盘焦点的实机截图结论。落点：DESIGN.md §4 Desktop hidden channel records、§5 已登记无框按钮例外。

- **10-21 群聊话题未读沿用伙伴未读蓝点**——用户确认 r4 独立话题原型（话题入口「N 条新回复」「@你」、输入框上方右下角的话题提示与本群话题列表、话题面板「新回复」分隔线）。原型里未读字用蓝色；为守住「近乎全灰」规则，实现只把伙伴未读 token `--bot-unread-bg` 用在 6px 圆点上，旁边文字保持 `--text-primary` 中粗。`DESIGN.md §2 Bot Unread Badge` 的作用域加上这四处话题未读标记，仅限圆点、不作文字色。提示是普通按钮（胶囊档）、列表是普通容器（12px、行 8px），不新增登记形状。现行规则见 `bot-group-chat.md §10「话题未读与提示」`。

- **10-20 Desktop 群聊进行中胶囊登记**——[#6549](https://github.com/makecindy/cindy/pull/6549) 的群聊设计采用输入框上方居中、按内容宽的进行中胶囊，展开过程时转为面板。补齐 `DESIGN.md §5` 的具体形状登记与 §4 组件条目，使其与 `bot-group-chat.md §5` 一致：登记仅覆盖 `BotGroupProgressStrip` 收起时承载状态与独立操作的外层可见框；展开面板、内部按钮和其它工具栏不继承此例外。本次只补文档，不改变实现或视觉，也不新增实机验收结论。

- **10-19 取代注记：Bot Market 开场气泡改为轻量样式，不再使用主按钮同色**——用户反馈 10-16 取代注记里的 `--accent-cta-bg` 底「跟 button 一样、颜色太重」。现行：气泡底 `--surface-elevated`、1px `--border-default` 描边、正文 `--text-primary`、发送图标 `--text-secondary-mid`，与用户自己的消息气泡（`--msg-user-*`）同配方，Light/Dark 同源；悬停与键盘焦点底色升到 `--surface-hover`，仍有「可点」反馈（早期纯 `--surface` 无描边版在 Light 下看不清，描边正是为此补上）。尾巴填充随气泡底色，另用 SVG 描边把气泡边框续接过曲线与底边；气泡形状登记范围不变（仅此一处）。同日：模块大标题「一起工作的方式」改为「我的配置」（英文 My Setup），四个模块标题前加同源图标（技能、知识与记忆、例行任务引用伙伴设置的 `botSettingsIcons.ts`；工作工具即插件，引用侧栏「插件」导航项图标），入口菜单文案与弹窗标题同用「发现伙伴」。同日用户追加：例行任务列表每一行前面的单条图标不再显示（标题、「· 节奏」、说明与「默认关闭」左对齐），10-16 `presentation.detailZh` 条里「例行任务 = 图标 + 标题」的部分被取代；客户端对包内 routine `icon` 字段读取时接受并忽略（旧包与去掉该字段的新包都可读），不再有行内图标表。用户再追加：「列表前不要图标」适用于详情页所有列表项——工作工具每一行前的插件图标 / 拼图占位块一并去掉（只留「名称 + 用途 + 右侧安装状态」，同卡内文字左对齐），客户端不再读取已装插件的 `iconDataUrl`；仅分区标题图标与头部「关键能力」三项图标保留。10-16 `presentation.detailZh` 条里「工作工具 = 20px 图标 + 名称 + 用途」的图标部分被取代。10-16 取代注记里的颜色一句与 10-15 的颜色一句均被本条取代；旧条目保留不改。

### 2026-10-18：手机错误卡片增加呼吸空间

用户指出紧凑版按钮和文字太挤：保留操作集中与可换行结构，卡片内边距和说明到操作区改为 16pt，标题与说明间距 8pt；按钮增加内部留白与 12pt 操作间距，视觉高度 36pt、触控区仍至少 44pt。详情保留弱化文字入口，窄屏优先换行。

### 2026-10-18：手机错误卡片进一步紧凑化

用户看过实际截图后选择紧凑卡片：说明集中在标题下，重试/Fork/详情共用换行操作区；关闭入口替代「忽略」，沿用原回调与忙碌/只读门控。按钮缩小视觉底板，保留 44pt 热区。原生表单错误由 Section 承载，移除双层卡片。现行规范见 DESIGN.md「Error notices」。

- **10-18 补齐独立错误卡片，手机改为纵向排版**——用户要求统一整理适合卡片化的错误提示，并优化手机版。补齐文件保存、搜索、插件加载与市场操作、模型与目录选择、任务详情、设备管理及自动任务失败等入口。手机说明与操作分行，操作使用完整宽度与至少 44pt 热区；SwiftUI 表单使用同款原生卡片。字段校验、状态徽标、内嵌工具结果与系统警告不强制卡片化，避免重复容器。恢复与 Fork 判据保持原样。

- **10-18 错误提示统一为中性卡片，历史恢复沿用 Fork 图标**——用户认为原有大面积红底错误提示难看，且「可读历史」「内部加密信息」等文案难懂，要求统一错误提示。错误卡片使用中性底色、细边框、小红色图标和清晰操作，技术详情默认折叠；历史恢复改为「在新任务中继续」。用户特别澄清，图标应与消息 Fork「开启一个新任务」入口一致，使用 `Split`。桌面与移动端分别复用 `ErrorNotice`。示意图用于确认方向，不代表实机视觉验收。

- **10-18 「主题」改为单行下拉，与显示模式之间恢复分割线**——用户要求主题选择做成一行，并指定用「通用 → 显示语言」同款的胶囊下拉。现行：「主题」左侧名称、右侧 320×36 胶囊下拉，触发器、展开面板、选项与选中样式与「显示语言」同一实现（Radix Select），单方案主题的「仅浅色 / 仅深色」标记保留在当前值与选项上；「主题」「显示模式」「本地主题」三行之间都用分割线隔开。被取代：同日的整行宽下拉与「主题、显示模式之间不加分割线」。落点：DESIGN.md Theme switching 段；`AppearanceSection.tsx` `FamilyDropdown`。验证为开发版实测（两只下拉同为 320×36）与截图。

- **10-18 外观页首卡去掉节标题**——用户裁决：页面标题「外观」下直接接主题卡片，不再另设「主题」节标题；卡片内下拉框名称由「配色」改回「主题」并去掉说明小字；「主题」与「显示模式」之间不加分割线（两者是一组：主题决定可用模式），「本地主题」前保留分割线。被取代：同日早些时候的「主题」节标题与「配色」命名。落点：DESIGN.md Theme switching 段。

- **10-18 「外观」恢复页面标题，显示模式改为窗口缩略图**——用户更正：左侧菜单的「外观」与页内「外观」是两层，页内的是整页标题，应保留，并问是否该更大。现行：页内标题 20px / 500、行高 1.3，下距首节 24px，比各节标题 16px 高一级（取桌面标题段白名单的下一档）；「配色」名称保留。显示模式按用户给的参考图改为一行：左侧名称，右侧三张 92×60 的迷你 Cindy 窗口缩略图（侧栏、右上用户消息、几行回复、底部输入框与发送键）加 12px 说明，颜色直接取所选配色的浅 / 深方案，「跟随系统」左浅右深；选中项外圈 2px 描边加 2px 间隙，未选中悬停显出普通描边。缩略图不用品牌红（品牌红只用于品牌画布）。同日用户要求去掉「本地主题」与「壁纸」下方的小字说明。被取代：三张大图标卡片（太阳 / 月亮 / 显示器）与当日早些时候「页内不重复页名」的做法。落点：DESIGN.md Theme switching 段；测试：`AppearanceSection.accessibility.test.tsx`。验证为开发版实机截图（浅 / 深色、Eclipse 仅深色、Solarized 仅浅色）。

- **10-18 「外观」栏目内重排信息层级**——用户指出「外观」已是独立栏目，页内不应再以「外观」为标题，各栏目也应重新梳理层级与标题。现行：去掉页内「外观」大标题，分为主题、壁纸、字体、侧边栏与面板、回复动效五节，标题在卡片外，卡片内按设置行排并以分割线隔开；主题节内的下拉框改名「配色」以免与节标题重复，「本地主题」补一句说明并把四个按钮移到行右侧；壁纸的「恢复默认」移到节标题右侧，原卡片内小标题与说明改为节标题与节说明；「面板布局」并入侧边栏与面板卡片；字号的恢复默认按钮改用与其他恢复默认一致的回退图标；设置搜索为「字体」「侧边栏与面板」两节补入口。字体与配色下拉框保持整行宽度，因为展开面板须与触发器同宽，压窄会挤坏字体预览与自定义输入。同日用户裁决：设置页下拉框的当前值与选项统一为常规字重 400，选中项只靠勾与底色表示；壁纸滑块名称保持 12px。被取代：页内「外观」大标题与单卡堆叠。落点：DESIGN.md Theme switching 段与「Desktop settings rows」；测试：`settingsSearchCatalog.test.ts`、`AppearanceSection.accessibility.test.tsx`。验证为开发版实机截图与逐元素字号字重测量。

- **10-17 桌面设置拆出「外观」栏目，「通用」页重排；单方案主题锁定显示模式**——用户认为外观相关设置值得单列，并要求桌面端先拆。现行：设置左侧菜单「通用」下新增「外观」，收纳主题与显示模式、本地主题、壁纸、字体与字号、侧边栏样式、插件面板恢复入口、面板布局，以及原在「个性化」的「回复动效」；旧的「通用 → 外观」「个性化 → 回复动效」链接与搜索结果自动落到新栏目，帮助助手知识拆为「外观」和「语言与通知」两篇。「通用」按常用程度重排为：账号、语言、通知、应用行为、消息输入、伙伴、协同、Agent 资源占用、Git 安全、Pi 扩展、实验性功能；「消息输入」按用户裁决不挪到「键盘快捷键」。排版统一为「标题在卡片外、同类设置同卡多行、行间分割线」：应用行为与实验性功能各合成一张卡，消息输入改为与其他行一致的字号字色，Pi 扩展补标题并改为带箭头的标准行，伙伴的默认模型改为「左名称说明、右选择器」，备用模型单列一行并带添加按钮；Agent 资源占用的长说明经用户同意精简为一句，生效时机挪到各行说明。用户同时指出部分主题没有浅色或深色方案：主题改排在显示模式之前，主题列表给单方案主题标「仅浅色 / 仅深色」，选中时显示模式只读并说明原因，保存的模式不变。被取代：外观作为「通用」中的一节、单方案主题仅在卡片底部给一行提示。落点：DESIGN.md「Desktop settings rows」与 Theme switching 段；`settingsRowClasses.ts`；测试：`settingsSearchCatalog.test.ts`、`AppearanceSection.accessibility.test.tsx`。验证为开发版实机截图（浅 / 深色、Eclipse 单方案、备用模型增删）；其他设置页仍有 20px 单行卡片，未声明统一。

- **10-16 macOS 菜单栏余量面板改为暖色液体（B2）+ Barlow 数字**——用户反馈浅色面板和 Cindy 的配色不搭（系统冷灰毛玻璃加纯黑白液柱），并希望动效更生动、点击有反馈。用户先后看过 HTML 方案 A / B 及降低液柱对比度的 A2 / B2，选定 B2 并指定第二款数字字体（Barlow Condensed）。现行：材质上叠暖色调与左上角极淡的 Heart Orange 光晕，文字与填充改为暖灰；液柱为玻璃槽内的柔和渐变，浅色按用户要求再降一档对比度；数字与 % 号统一用 Barlow，% 约为数值的 60%，只有纯数字用 Barlow，同日用户看测试环境后改判：中英文与数字混排的文字（如「15天12时后重置」「周四 14:13」）整段用系统字体，不再把数字拆出来用窄体；“打开 Cindy”前加 Logo 的红色 `>`。动效按用户裁决只表达“正在消耗”：本机有运行中任务正在使用的来源，液面轻微荡漾，没在用的来源完全平静；不要气泡；推荐光环与低余量光晕保持静止；同日用户裁决把推荐柱的外圈描边从 1.5pt 深色减弱为 1pt 次要灰（液柱变柔和后深色描边成了最强的对比，像“选中”或“出错”），保留淡光晕，由标题前的图标与光晕负责对号入座。同日后续裁决：面板半透明，所有中性色（文字、描边、分割线、卡片、玻璃槽、液体、中性圆环）一律用暖黑 / 暖白加透明度，不再用实色灰；液体去掉渐变，改为单色加透明度；详情页圆环的 Codex 蓝、Claude 橙等品牌色保留；水柱升起时带轻微晃动，停住后再按惯性晃动并平静。同日再裁决：去掉标题前的推荐来源图标（标题文字已写明来源）和推荐柱外的光晕，推荐柱只保留 1pt 次要灰描边；鼠标移到柱子上时液面轻晃一下。被取代：v6 原型的冷灰材质、纯黑白液柱、系统数字字体与 0.5s 液柱填充。落点：DESIGN.md「macOS menu bar quota panel」与 §14.4 菜单栏动效登记；数据：`MenubarSourceCell.active`、`MenubarView.headlineAlert`；测试：`collect.test.ts`、`snapshot.test.ts`。验证为 helper 预览截图（浅 / 深、中文 / 英文、矮屏布局）与逐帧像素对比；未在真实菜单栏点开实测。

- **10-16 取代注记：Bot Market 开场气泡颜色与详情模块展示以现行实现为准**——10-15「开场气泡」一条里的颜色（`--surface`、悬停 `--surface-chip`）已被现行实现取代：气泡与尾巴走 `--accent-cta-bg`，文字 `--accent-pure-cta-fg`，悬停与键盘焦点 `--accent-hover`，与 `docs/product-rules/bot-market-native.md` 一致，Light/Dark 同源；气泡形状的登记范围不变。10-16「纵向四模块」一条里的「长内容预览 3 行渐隐、展开上限 320px、同模块手风琴」及同日第二轮的展开/收起按钮已被后一条 `presentation.detailZh` 的展示取代：现为技能最多两行描述、知识最多三行说明，没有展开与手风琴。其余裁决不变；旧条目保留不改。

- **10-16 Bot Market 详情弹窗内「会记住你的」偏好标签不用 `--surface-chip`，改用卡片层 + 细边框**——场景：伙伴详情「知识与记忆」模块下的偏好标签行（开场确认后会记住的时区、关注的主题等）。偏离：DESIGN.md「Chip & Button Neutrals」规定 tag pill 用 `--surface-chip`，本处改用 `--surface-elevated` 底 + 1px `--border-default` + `--text-secondary-mid` 文字。理由：Dark 下 `--surface-chip` 与弹窗底色无法区分，标签看起来是纯文字（截图证据：`tmp/opus-build/shots-t6/modules-cooper-dark-1280x800.png` 对比修正后的 `shots-t6b/modules-cooper-dark-1280x800.png`），而同模块的技能/知识/工具卡与伙伴群 `BotGroupPlan.tsx` 现有药丸标签用的就是 `--surface-elevated` + `--border-default`，Light/Dark 都清晰。范围：仅 `BotMarketModules` 里的这一个标签组件；不改全局 `--surface-chip`（其它位置仍在用），不推广到其它弹窗。

- **10-16 Bot Market 详情页展示字段改为包作者撰写的 `presentation.detailZh`，取消步骤列表与展开**——取代同日上一条里「技能的操作顺序、方法参考正文、预览 3 行渐隐/展开」的做法：技能 = 名称 + 最多两行描述；知识 = 标题 + 最多三行说明，其下一行小标题「会记住你的」+ 偏好标签；工作工具 = 一张卡内逐行，20px 图标 + 名称 + 用途同一行；例行任务 = 图标 + 标题 ·节奏 同一行、下一行单行说明、右侧「默认关闭」。客户端不再从技能步骤、方法文档或例行任务指令里截取文字，不再有展开/手风琴；没有工具或例行任务的包整块隐藏。现行落点：DESIGN.md §14.4（已删「展开预览」一句）、`docs/product-rules/bot-market-native.md`。

- **10-16 Bot Market 详情页改为纵向四模块、吸顶主操作，并登记详情入场错峰为窄例外**——用户批准设计稿：「一起工作的方式」不用 Tab，改为技能 → 知识与记忆 → 工作工具 → 例行任务四个纵向模块，每块展示包内真实字段（技能的操作顺序、方法参考正文与开场会了解的偏好、插件名称/说明/安装状态、例行任务的人话节奏与任务说明）；条目卡 12px 容器圆角 + Board 描边，长内容预览 3 行渐隐，「展开」上限 320px，同模块手风琴。大头像滚出可视区后，顶栏淡入小头像、名称与紧凑主按钮（与身份区按钮共用 busy 状态）。详情打开时身份区、能力带与各模块依次淡入并上移 6px，相邻错峰 30ms、最多 6 段（`--motion-base` / `--motion-ease-out`，减弱动态效果直落终态）——现行规范只允许 composer 容器 ≤20ms 逐行错峰，这是用户批准的窄例外，登记为 DESIGN.md §14.4 第八类，范围只限此详情页，不推广到列表、其他弹窗或页面。加载占位 300ms 后才出现、静态无 shimmer。正文类文字用 `--text-secondary-mid`（Cindy Light/Dark 实测 5.25 / 9.16），不用 `--text-secondary`（3.5 / 3.3，对正文太淡）。例行任务展示的是包内示例节奏，不带时区；用户的真实时区、时间与启用在开场设置里确认。同日第二轮：展开/收起是带 ChevronDown 的安静文字按钮（热区 ≥28px，展开时图标旋转 180°，`--motion-fast`）；节奏用当前语言说不出来就隐藏该行；插件说明只取第一个分句、单行；开场技能与脚本/模板计数不显示；步骤、知识与例行任务文字统一做维护者措辞的句级过滤。

- **10-15 Bot Market 详情开场气泡使用带尾巴样式（仅此一处）**——用户裁决：详情页身份区下方的开场白是伙伴发给用户的话，做成 IM 常见的圆角气泡，左下角带一个同色弯曲小尾巴（CSS/SVG，颜色走 `--surface`（比弹窗底低一档，两种模式都可见），悬停与键盘焦点走 `--surface-chip`，Light/Dark 同源）。气泡本体 12px 容器圆角、左下角收直角与尾巴相接；不带头像，也不再显示详情头部的一句话副标题（列表页保留）。这是 DESIGN.md §5 Step 1 已登记形状之外的内容形状，登记范围只限 `BotMarketDialog` 的这一处气泡，不推广到聊天消息或其它气泡；桌面没有“对方消息气泡”色 token（助手消息是无底正文，`--msg-user-*` 是用户自己的气泡），蓝色气泡需新增 token，等用户确认再议。

- **10-13 伙伴私聊与群聊顶栏对齐任务详情：系统返回、两个独立圆钮、渐隐模糊底**——用户指出这两个聊天页的返回按钮、右上两个图标的粗细、以及顶栏下方的“分割线”都和任务详情不同。身份区按用户裁决保持靠左；返回改为与任务详情相同的系统箭头。右上待办、设置一度被合进一个玻璃胶囊并换成系统图标，用户否决：保留两个独立圆钮和原有图标，只把线宽从约 1.5pt 调到约 1.65pt。所谓分割线并不是画出来的线，而是顶栏底色不透明：私聊用实色底盖住了任务页同款的渐隐模糊，群聊顶栏与消息区上下分开，消息在顶栏下沿被直接切断。现在 iOS 上两者都浮在任务页同款的渐隐模糊上，消息从下面滚过。删除了从未接入的 `CompanionBackButton`。同日追加：用户截图指出聊天页模糊开始得太高，名字下方副标题旁的消息文字仍清晰可见。原因是通用模糊从顶栏下沿往上 24pt 开始变淡，而聊天顶栏是两行身份信息，副标题正落在变淡段。聊天顶栏改为整段保持完全模糊，只在下沿以外 16pt 内渐隐；任务页和首页的单行顶栏不变。同日再追加：用户认为设置页（系统柔和滚动边缘）的过渡更柔和。差别在于自绘顶栏只有一层固定强度的模糊，靠透明度淡出，过渡区里清楚的字和模糊的影子叠在一起；系统效果是模糊程度本身逐渐减弱。iOS 所有页面的顶栏模糊改为三层等强度模糊叠加，逐层提前淡出，形成渐进效果，外侧渐隐从 16pt 拉长到 24pt；底部输入框的模糊不变。

- **10-13 任务／伙伴滑动改用临界阻尼弹簧，顶部模糊固定不随页面滑动**——review 发现两处问题：一是原 250ms 先慢后快再慢的曲线，在快速反向切换时会从零开始慢起步，剩余距离很短时也要重走整段时长；二是模糊背景跟着页面一起滑动，离开的一页立刻失去模糊，滑动途中顶部半边模糊、半边清晰。现改用不回弹的临界阻尼弹簧，并作为移动端例外登记在 DESIGN.md §14.4；模糊由 HomeModePanes 在滑动层外统一绘制一层。滑动进度只保留 ResidentHomeListProvider 这一处来源，左右两页与宽屏任务列表使用同一滑动距离。

- **10-13 任务／伙伴作为左右页签滑动切换，菜单提示点收口为 6pt**——用户指出直接切换缺乏左右 tab 的方向感，且标题下拉选择也应同样转场。所有入口由 HomeModePanes 统一横向滑动，任务在左、伙伴在右；保留列表状态、快速反向及减弱动态效果降级。用户截图中的大黑点来自 iOS header 将空 Badge 作为文字徽章创建；改用固定 6pt 圆点的模板图，普通、Duo 和 Android 伙伴入口统一可见点尺寸，计数徽章保持原有角色。现行依据见 DESIGN.md §5。

- **10-13 iOS 两个首页共用导航组件，伙伴标题允许独立对齐**——用户指出任务、伙伴菜单按钮与顶部高度不一致，并要求真正复用组件。批准首批改造时明确伙伴标题可与任务采用不同对齐规则。两个首页共用 HomeStackHeader，任务长名称避让与伙伴居中分别由标题内容负责；伙伴新建使用系统工具栏，隐藏首页不注册导航项，保留抽屉、未读提示与创建语义。现行规则见 DESIGN.md §5 与 Mobile 设计指南。首批只覆盖 iOS 两个首页，其他页面后续处理；不代表实机视觉验收通过。

- **10-13 手机端自动化组展开箭头移到标题后**——用户反馈手机首页 / 设备页的定时任务分组展开后，子任务看起来比上面的分组更靠左，层级容易误读。原因是组行把展开箭头放在行首，箭头列把组行图标与标题推右约 30pt（标题 94pt），而子行只比普通行多缩进 16pt（标题 80pt）。现行：箭头紧跟组行标题（与桌面 `AutomationSessionGroupItem` 一致），仍是独立热区；组行图标 / 标题与同级普通任务对齐（项目内标题 64pt），子行比组行深一档，「查看全部 N 次运行」继续对齐子行文字。被取代：行首箭头（与项目组行首 chevron 对齐的旧做法）。落点：`apps/mobile/src/session/HomeSurface.tsx` 的 `sessionGroupChevronCell`。

- **10-09 伙伴设备导航热区收缩（#5648）**——侧栏与伙伴详情顶部的设备触发器随名称收缩，保留 24px 高度，侧栏其余区域仍打开聊天。设备列表需要同时显示名称、离线与未读状态，因此仅这两处采用独立的 256px 列表宽度并受窗口可用宽度约束；普通表单 Select 继续与触发器等宽。顶部长名称上限 176px，保留截断和完整 title。现行规则：`DESIGN.md §4 Select & Dropdown`；实现：`CindyDevicePicker` / `CindyDeviceRow`；验证：生产组件浏览器夹具的浅深、宽窄、点击边界与键盘场景。该验证不代表 Electron 实机或真实跨设备验收。

- **10-06 远控「影音」分辨率拆成画面比例与推荐档位，档位用效果词（#5525）**——用户指出 0.8x / 1.25x 这类倍数会被读成界面缩放（数字大 = 字大），与分辨率倍数方向相反，「调低分辨率不是更多空间」。现行：画面比例三选一（电脑原始 / 本机屏幕（推荐）/ 当前窗口，后者只在非全屏且比例不同时出现）；分辨率以本机屏幕逻辑尺寸为基准，「与本机一致」「字更大（约 80%）」常备，「更多空间（约 125%）」只在高清屏（devicePixelRatio ≥ 1.5）提供，超过远端 2560 上限的合并为「最大」并补一档字更大。手机端或其它分辨率选择界面沿用这套效果词；手机逻辑尺寸太小，基准需另定并先确认。

- **10-04 Desktop 弹窗外框统一：遮罩加背景模糊、面板同一套外观**——用户要求检查全部弹窗（含手写弹窗），「统一都加背景模糊，Windows 不需要」，目标是「所有弹窗的样式、规则都一致」。盘点到 67 个带遮罩的弹窗（61 个 Radix + 6 个手写）：遮罩有 8 种写法（6 处色板写死、4 处内联、插件外链确认完全透明；只有飞书冲突弹窗与浏览器标签页崩溃提示带模糊）；64 个居中面板有 24 种外观组合——6 种底色写法（`--confirm-bg`、`--surface-elevated`、带毛玻璃的 `--cmd-palette-bg`、`--surface`、两种设置卡片色）、8 / 12 / 14 / 16 / 18px 圆角、描边有无不一，规范要求的 `--confirm-shadow` 写成了不生效的 `shadow-[var(--confirm-shadow)]`，实际几乎都没有阴影。现行：遮罩一律 `.modal-scrim`（`--overlay-modal` + 4px 背景模糊，Windows 不模糊，与菜单毛玻璃的 Windows 口径一致），面板一律 `.modal-panel`（12px、`--confirm-bg`、1px Board 描边，阴影与下拉菜单同一个登记浮层阴影 `--shadow-menu`——初稿按 §6 定为无阴影，用户在 Design Lab 看过后改判「这个弹框应该也要加和下拉菜单一样的阴影」，取代 §4 原写的 `--confirm-shadow`；伙伴界面的零阴影约束只管页内表面，伙伴弹窗同样用这个面板）；手写弹窗（Mermaid 源码编辑、新建 Worker、添加供应商向导、自定义供应商表单、浏览器标签页崩溃提示、插件卡片外链确认）同样改用这两个类；Radix 侧边抽屉只共用遮罩。出现 / 消失动画同日统一（用户问「弹出框现在有出现动画吗」并指定参考 Fluid Functionalism 的 chat-message）：原先只有约 20 个弹窗按 §14.4 淡入 + 缩放，47 个直接出现；现由两个共享类提供——面板淡入 + 上浮 8px + 0.96→1（`--motion-enter` / `--motion-ease-out`），消失只淡出（`--motion-exit` / `--motion-ease-in`），调用处的 `animate-confirm-*` 全部删去。保留：宽度、定位、内边距、层级与点遮罩不关闭的规则。不含：整窗退出提示、Diff 面板抽屉遮罩、媒体灯箱、登录品牌画布（§16）。落点：DESIGN §4 Dialog & Modal「Overlay / Container」；守护：`modalSurfaceContract.test.ts`（遮罩 / 面板必须用共享类且不得自带颜色、模糊、圆角、底色、描边、阴影，含 `dark:` 等变体）。Windows 未实机验收。
- **10-04 输入框菜单与手写菜单接入共享下拉菜单外观**——承接 10-03 与 09-30（#5272）「不含」的两类菜单。①输入框菜单（模型 / 权限 / ＋ / 智能体选择、/ 与 @ 面板、伙伴群聊 @ 点名、设置搜索结果、模型配置浮层）保留各自外壳（MorphPopover 容器形变 §14.4 不变；/、@、伙伴 @、设置搜索的焦点继续留在输入框），只换用共享菜单的行零件：共享逻辑抽到 `components/ui/menu-row.tsx`（行文字、悬停 500、图标 1.5 → 2、宽度预留、整面板一块滑动高亮），`attachMenuHighlight` 新增可配置的「当前项」，让焦点留在输入框的列表按自己的当前序号驱动高亮。按 Design Lab Dropdown Menu v8 的建议实现，用户要求据此完成（原话「做完上面的任务」），逐项最终确认在草稿 PR 阶段进行：悬停色由 `--model-item-hover` 改为共享菜单的 `--sidebar-item-hover`（Cindy 浅 1.11 / 深 1.25:1，原 1.13 / 1.16:1）；选中行「勾 + 500、不铺底」，适用于权限 / ＋ / 智能体菜单；用户看过测试版后明确**模型菜单是例外**（原话「保持整行灰底，不要打钩；模型名保持加粗；面板是毛玻璃，这个地方特例」）：选中模型行保留整行 `--sidebar-item-hover` 底色、不加勾，2026-08-13 裁决继续有效，面板仍用共享毛玻璃与滑动高亮；/ 与 @ 面板阴影由 `--cmd-palette-shadow` 改为登记阴影 `--shadow-menu`；MorphPopover 终态材质改为共享菜单的毛玻璃（`--menu-panel-surface`，Windows 实色）；模型配置浮层 16px 圆角改为 12px 并修正无效的阴影写法。被取代：2026-07-22「三个输入框菜单行用 `--model-item-hover` 悬停与选中铺底」契约（模型菜单的选中铺底保留）。②手写或直接调用 Radix 的点击菜单改用共享组件：更新公告版本跳转（当前版本改为单选勾选行）、右侧面板「添加标签页」、发布到市场与编辑市场信息里的标签多选（CheckboxItem，勾选后菜单不关）。发布团队 / 可用范围选择器（`TeamScopePicker.tsx`）未接入任何界面，不在本次范围。行为不变，另外获得共享组件自带的方向键、Home / End、首字母跳转与关闭后焦点回到触发按钮。悬停打开的协同面板 Worker 列表 / 显示方式菜单与折叠侧栏的项目 / 对话面板若换成共享菜单会改变打开方式，本次不动，单列报告。落点：DESIGN §4「Composer dropdown rows」「Menu hover highlight」；守护：`composerMenuHighlight.test.tsx`、`sharedMenuCallers.test.tsx`、`PlatformTagSelector.test.tsx`、`dropdownMenuHighlight.test.tsx`。本条为方向与规则裁决；macOS 浅 / 深色用 Design Lab 真组件对比过，Windows 未实机验收。

- **10-03 Desktop 下拉菜单调用方改回共享默认**——承接 09-30（#5272）「明确不包含」中自带逐行底色的菜单：文件树 / 右侧栏页签 / 会话页签右键菜单、项目切换、自动化与运行记录、插件页与插件详情、技能市场、套餐、伙伴触发器、审查面板、iOS 模拟器、标题栏菜单按钮等调用方，删去行级 `focus:` / `hover:` / `data-[state=open]:` 底色、行圆角 / 字号 / 字色、面板圆角 / 底色 / 描边色 / 阴影覆盖（含无效的 `shadow-[var(--shadow-menu)]`、`shadow-none` 与内联 `boxShadow: 'none'`）及分隔线颜色，改由共享面板与滑动高亮接管；自带淡红底的危险项改为 `variant="danger"`（灰底红字）；原来不是红字的「删除自动化」与技能「卸载」也按用户确认改为危险项，伙伴分组计划菜单的分组标题删去字重与字色覆盖、回到共享 Label 默认。行内文字同样收口（用户确认「两类都改」）：两行菜单的主标题（内置工具 / 插件作用范围、安卓设备、账号切换、伙伴添加成员）删去常驻 13px / 500，回到行默认 14px、悬停变 500；行内辅助说明（项目进行中数、成员说明、画质当前值、提交相对时间、副本路径、版本号及上述两行菜单的说明行）由 10–12px 与各自的灰统一为 `text-12 leading-[1.33] text-[var(--cmd-palette-item-meta)]`，与共享快捷键、侧栏菜单一致。按键标签（审查提交快捷键）与面板底部的说明段落不在此列。用户确认：行高统一为共享默认 32px / 14px，原 28px / 13px 的紧凑右键菜单与 36–40px 的加高菜单都不留例外（原话「都可以统一」）；标题栏菜单按钮不再用 `bg-titlebar` / `titlebar-button-hover`，改用共享菜单配色。保留：宽度、定位、层级，DESIGN §5 允许的 6–8px 面板内边距，以及有状态含义的字色字重（当前项加粗、被拒设备灰字、脱敏 Key 等宽灰字）。不含：输入框内模型 / 权限 / ＋ 菜单（MorphPopover）、手写菜单（`FileBodyView`、`FileTabsBar`、`UpdateNoticeDialog`）、Select、弹窗与 Popover。实测（dev 实例，Cindy 浅 / 深）：旧悬停与面板 1.02–1.14:1（深色多处悬停色比面板更暗），新灰高亮 1.12（浅）/ 1.28–1.31:1（深）。落点：DESIGN §4 Select & Dropdown；守护：`dropdownMenuHighlight.test.tsx`、`IOSSimulatorTabBody.test.tsx`。macOS 实机看过浅深两种模式，Windows 未实机验收。

- **10-02 手机端任务标签同样紧跟标题**——勘误 09-28 条目「手机端原本已在标题后常显，不变」：手机首页／设备任务列表的色球虽在代码顺序上排在标题后，但标题占满整行剩余宽度，色球实际被挤到行尾、贴着来源与时间；iPhone 横屏／折叠屏系统标题栏分支未传入标签，色球不显示。现行：列表行标题与色球成组，标题只取文字宽度、过长截断，色球紧跟标题，来源与时间仍靠右；横屏／折叠屏标题栏与竖屏一致在标题后显示色球、点击打开任务详情。竖屏原生标题栏与安卓标题栏原本已紧跟标题，不变。落点：`apps/mobile/src/session/HomeSurface.tsx`、`HomeListVisuals.tsx`、`app/sessions/[sessionId].tsx`，守护测试 `homeDesktopFirst.test.ts`、`sessionHeaderDesktopFirst.test.ts`。本条为方向裁决，不代表实机视觉验收。

- **10-01 所有模态弹窗点遮罩都不关闭**——用户在「复制到本机」弹窗上发现点窗口外部会直接关掉，要求这类窗口一律不因点外部而关闭，并排查全项目同类问题。原规则（09-24）只覆盖带「取消」的表单类弹窗，说明型提示仍允许点背景关闭。现行：表单、向导、确认、进度 / 复制、更新说明等说明型提示，桌面与手机端都只能用自身按钮（取消 / 主操作 / ×）或 Esc（安卓返回键）关闭。本次补齐任务复制弹窗、更新说明弹窗、插件外链确认框与手机端「访问已撤销」提示；同日用户确认插件卡片的提示词输入浮层（锚在按钮下方、无遮罩外观）也改为点外部不收起，避免误点丢掉已输入的文字。图片 / 视频等查看器、普通弹出菜单、侧滑面板与手机底部浮窗保留点外部关闭。旧数据迁移失败整屏页（无按钮、点任意处继续）维持现状。Cindy Make 前置准备弹窗的「点遮罩先弹确认」例外（09-20）不变。落点：`DESIGN.md §4 Dialog & Modal` 的 Closing affordance；`dialogScrimDismissal.test.ts` 静态守护所有 Radix `Dialog.Content`，`TaskMigrationDialog.test.tsx` 覆盖行为。本条为规则裁决，不代表实机视觉验收。

## 2026-09

- **09-30 移动端列表展开 / 收起改为 iOS 节奏**——用户要求任务列表及同类列表从折叠到展开的过程「丝滑、符合 iOS 节奏」，并明确箭头不需要动画。排查发现原有的 150ms 折叠动画（RN `LayoutAnimation`）在本 App 里从未生效：Reanimated 接管了 Fabric 挂载层，分组实际是一帧跳变（模拟器录屏逐帧确认）。现行：改用 Reanimated 布局动画，仅在过渡窗口内挂上；列表行的位置与高度以 225ms 二次缓出变化（约 150ms 完成九成位移，无回弹；同日用户要求把首版 450ms 加快一倍），行裁剪内容，新行由变高的分组从标题下逐步露出，下方的行同步下移；收起反向合上，被移除的行临近结束才淡掉；箭头仍直接切换。覆盖首页置顶 / 共享 / 项目 / 对话分组、首页与设备页的自动化组；同日用户要求把设置页的调试分组与任务行的归档 / 置顶移位也接上同一套过渡（被移走的行保持可见、被下方上移的行盖住后淡掉；原来这两处用的旧写法同样从未生效），旧的 `configureCollapseAnimation` 随之删除。录音胶囊（红点 + 计时）展开 / 收回原先也依赖同样失效的 `LayoutAnimation`，一直是跳变；改为 Reanimated 直接驱动语音按钮外框与工具排占位的宽度，参数不变（`motionDuration.base` + `motionEasing.move`，仍在 §14.4 登记的 ≤240ms 窄变体内）。同日被取代：箭头随动画旋转与新行淡入的首版方案。同日用户反馈触发有卡顿，实测点击到开始动需要 250–390ms：开关放在页面状态、点击后整页重渲染一遍再等一帧才执行。改为开关只在包住列表的一层里切换、分组块内的逐行只在嵌套分组切换时登记、手指按下即提前准备，降到约 45–80ms（开发构建实测）；动画常驻、用 UI 线程开关控制的做法会在滚动位置恢复后把行画错位置，已放弃。控制器逻辑独立成纯模块并有单测，「减弱动态效果」偏好未查到（null）时按不播处理。桌面 `base` 200ms 不变，本条只是移动端例外。落点：`DESIGN.md §14.4`、`apps/mobile/src/theme/tokens.ts` 的 `listDisclosureMotion`、`apps/mobile/src/session/listDisclosureTransition.tsx`。模拟器录屏已确认置顶组与项目组的展开 / 收起过程，实机手感待用户验收。

- **09-29 移动端新建按钮形变登记为动效例外**——用户确认保留侧栏抽屉导航与首页悬浮新建按钮：按下即原位拉长成等高输入框药丸，带一次可见的 iOS 式回弹（刚度 305、阻尼比 0.67）；手动点药丸再向上展开成卡片（临界阻尼、无回弹）后聚焦。登记为 `DESIGN.md §14.4` 第七类动效例外，仅限该按钮与药丸，减弱动态效果时直接到位。方向授权不代表真机帧率验收。
- **09-28 任务标签改为紧跟标题常显**——用户要求任务标签不再作为「任务信息」里可选的显示项，而是跟在任务标题后面必然显示。桌面侧栏移除「任务信息 → 标签」复选项；文字版、列表版色球由行尾信息槽移到标题之后，置顶卡片版由底部信息行移到标题首行之后。聊天标题栏与手机端原本已在标题后常显，不变。同日用户指出悬停任务时色球「变大、描边消失」：根因是悬停把外圈改为半透明的 `sidebar-item-hover`，透出色球本色；改为悬停不换外圈色，选中与当前任务仍跟随不透明行底。被取代：09 月「标签」与时间并列、默认勾选并留在行尾信息槽的处理。现行行为见 `docs/product-rules/task-tags.md`；本条为方向裁决，不代表实机视觉验收。
- **09-27 移动端主菜单账号层级与抽屉层次**——用户要求姓名放大、默认头像取代公司大 Logo、公司 Logo 缩为小图标、不展示 ID；左侧菜单滑出更流畅，右侧有圆角和适当阴影。账号头以用户姓名为主，邮箱与组织信息为辅；仅首页主菜单抽屉（含伙伴入口）登记柔和投影例外，取代该处零阴影要求，不扩展到页面卡片与任务列表侧栏。落点：`DESIGN.md §6`、`mobile-design-guide.md §1`、`HomeChromeDrawer.tsx` 与 `homeDrawerShadow` 色板 token。方向授权不代表实机视觉验收。

- **09-27 字重 / 字号 / 行高规则复核补丁**——整体复核后补齐遗漏并澄清三条口径：chip 底上的徽标与字母标记可用 600（按图形元素处理，不受「浅色字不配粗字重」限制）；文字需与相邻图标、按钮或行内正文对齐时，行高跟随被对齐对象（对齐例外）；只有单行输入框不设行高，多行编辑区可配标准行高。同时补齐：iOS 对话输入框占位字改用 `textPlaceholder`；队友主页顶栏标题与「所有任务」一致（20 · 600）；远程任务建议空状态标题、浏览器菜单标题、伙伴邀请等待页标题改为 600；伙伴变体里的二级色类别标签改为 500；计划正文由 12 改为 13；11 处独立段落的非标准行高回到标准配对。本条为规则裁决，不代表实机视觉验收。

- **09-27 移动端文字行高补齐并按字号成对**——字号收拢后单独一轮处理行高。约 330 处没配行高的文字样式（含 30 处内联样式）按标准配对补齐：11/16、12/18、13/18、15/20、16/22、17/26、18/26、20/25、24/30、30/36、40/44；20 号标题统一回 20/25（原 19 号并入的首页顶栏标题 27、弹窗标题 26），删除不再使用的 27 行高（`listTitleCompact`）。保留的登记场景：首页列表与队友行节奏值、代码 / diff 紧凑行高、对话流 Markdown 标题、长文阅读 24。输入框不设行高（iOS 占位字与光标会偏位），登录画布不动。新增守护测试：设了字号的文字样式必须同时设行高。落点：`apps/mobile/src/theme/tokens.ts`、`typographyTokenDiscipline.test.ts`、`mobile-design-guide.md §3`。本条为规则裁决，不代表实机视觉验收。

- **09-27 移动端字号收拢为 11 档，按角色选字号**——字重、字色收拢后，用户确认按角色表收拢字号：删除 14（`listBody`，21 处并入 15）与 19（`listTitle`，3 处并入 20，含首页顶栏「所有任务」）；原 15 号 `code` 更名为 `bodySmall`（次级正文与等宽代码共用）；12 号只留给短元数据，约 85 处成句的说明、提示、报错与分组小标签由 12 改为 13。现行阶梯 11 / 12 / 13 / 15 / 16 / 17 / 18 / 20 / 24 / 30 / 40。行高补齐单独一轮处理，本轮不改行高（原 19 号标题暂沿用 27 行高）。落点：`apps/mobile/src/theme/tokens.ts`、`themeTokens.test.ts`、`mobile-design-guide.md §3`。本条为规则裁决，不代表实机视觉验收。

- **09-27 移动端中性字色收拢为五档，占位字单列**——用户要求整理移动端全部字色并判断是否过多。结论：主界面收拢为正文、二级、三级、占位字、反色字五档；新增占位字专用 `textPlaceholder`（浅色 `#858581`、深色 `#757575`，页面 / 卡片 / chip 上 ≥ 3:1，是低于三档文字 4.5:1 的登记例外，只用于输入框占位字与同源的语音态提示），三级色不再兼任占位字；删除与正文同值的 `sheetActionText`（改用 `textPrimary`）；3 处把页面底色 `surface` 当字色的深底按钮改用 `ctaText`；共享任务危险按钮文字由 `#fffefa` / `#272727` 并入 `#FFFFFF` / `#121212`（红底上 6.3 / 8.5:1）。同日设置页行标题改为正文色 500、16pt，取值退为二级色，说明文字 13pt；新建任务页选择器文字改为二级色。登录页自带的灰阶暂不动，另行评估。落点：`apps/mobile/src/theme/tokens.ts`、`themeTokens.test.ts`、`DESIGN.md §15.13`、`mobile-design-guide.md §2 / §8`。本条为规则裁决，不代表实机视觉验收。

- **09-26 移动端文字按角色选字重，浮层卡两模式都不透明**——象牙白色板定稿后，用户确认按角色搭配字重与字色：页面 / 导航 / 弹窗 / 面板标题 600，列表行、选项、卡片标题、按钮文字 500（首页任务标题由 600 改为 500），正文与说明 400，时间 / 元数据 / 占位字 400，分组小标签与徽标 600；浅色字不配粗字重（三级色只配 400，分组小标签除外；二级色只配 400 / 500），同字号内的主次与选中态靠颜色区分。被取代：移动端「默认 500、600 仅限大写微标签」的旧口径。同日把深色浮层卡 `surfaceGlassPanel` 由 `rgba(36,36,36,.95)` 改为不透明 `#242424`，与浅色 `#FFFFFC` 一致。落点：`mobile-design-guide.md §3`、`DESIGN.md` 排版节、`apps/mobile/src/theme/tokens.ts` 与各屏样式。同日用户把移动端浅色正文近黑由 `#1A1A1A` 加深到 `#0F0F0F`（页面上 16.5 → 18.2:1），`cta`、`homeListFab`、`sheetActionText`、`errorText` 随正文一起变；深色不变，桌面 `#262626` 不变。本条为规则裁决，不代表实机视觉验收。

- **09-26 移动端色板独立并改为「象牙白 / 中性近黑」，加入显示模式设置**——用户 09-25 确认移动端设计规范与组件可与桌面解耦（共享品牌与业务语义、自定色阶与对比度，要求更高对比度）；09-26 在 Design Lab 对比多版方案后定稿，并要求设置里提供跟随系统 / 浅色 / 深色。被取代：2026-07-18「双端色彩同构」基线与 2026-08 待办的移动端同步、移动端浅色边框例外 `#C6C9CE`、U2 在移动端的适用（二级文字 `#8C8E94` / `#6F6F6F` 比三级更浅且仅 2.8 / 2.9:1）。现行：浅色页面 `#F9F9F6`（用户指定；比桌面 `#F2F2ED` 更亮，暖度 B = R−3）、卡片 `#FFFFFC`、正文 `#1A1A1A`、二级 `#4D4D4A`、三级 `#686864`；深色页面 `#121212`、卡片 `#1E1E1E`、正文 `#EDEDED`、二级 `#BDBDBD`、三级 `#999999`；三档文字在所在底色上均 ≥ 4.5:1。近白页面只给浅色卡片留 1.05 的抬升（桌面 1.12），因此浅色浮起面以 1px `border` 分层，代码卡改为下沉 `#F1F1EC`。落点：`DESIGN.md §15.13`（§15.5 标注仅桌面）、`apps/mobile/src/theme/tokens.ts`、`themeTokens.test.ts`、`theme-colors-snapshot.json`、`mobile-design-guide.md §2`。各轮候选与对比保留在 Design Lab `colors` 专题。本条为方向与色值裁决，不代表实机视觉验收。

- **09-26 用量历史每日柱图改用自绘悬停浮层**——所有者看过原生 title 提示的截图后要求「重绘，要更好看、有设计感」。每日 token 柱图改用整张图共用的 `UsageBarsTooltip`：日期与大号总量、与柱段同色的占比条、按 token 降序的模型明细（色块、token、占比，最多 6 行）。深底白字与 12px 圆角沿用共享 Tooltip；色块与占比条沿用 `usage-token-bar` 的 2px 数据图元角，不新增形状登记。本条**替代 `DESIGN.md` 对两张用量图「保留原生 tooltip」的要求中柱图部分**，热力图仍用原生 title。现行规格见 `usage-history-charts.md`「每日柱图悬停浮层」；本条为需求授权记录，实机视觉验收待所有者完成。

- **09-21 Cindy 设备选择器沿用未读语义色**——Cindy 在多设备聚合后仍表示同一个任务的未读消息；侧栏设备行、设备选择器的入口/选项以及共享聊天头设备选择器沿用 `--bot-unread-bg` / `--bot-unread-fg`，与伙伴列表未读数量和待处理点保持一致。作用域扩展到 `features/bots` 的 Cindy 设备未读指示器，仍不用于连接状态、其它徽章或表面；两种模式保持同一蓝白配对，现行规范见 `DESIGN.md §2`、`§10`。

- **09-21 Cindy Make 个人版左对齐并常显括号状态（后续修订）**——用户指出个人版看起来没有与 main 左对齐，并要求名称后加括号描述状态。去掉标识底色与额外内边距，使图标从 main 行相同的左边界起排；显示“图标 + cindy-personal（已是最新／有更新／版本状态未确认）”，整组随状态着色，SHA 和修改数量仍在后面。取代同日仅在悬停时显示状态词的处理，现行规范见 `DESIGN.md §2`。

- **09-21 Cindy Make 个人版状态图标前置、名称随状态着色（最终修订）**——用户纠正合并后的样式，要求图标放最前，`cindy-personal` 名称按最新／不是最新显示颜色。标识只显示图标与名称，移除旁边重复的状态词；最新为绿色，有更新使用兼容明暗模式的更新提示色，未确认保持灰色。完整状态由悬停／键盘聚焦提示与无障碍名称承载。覆盖前两次同日布局，现行规范见 `DESIGN.md §2`。

- **09-21 Cindy Make 个人版标题与状态合并（后续修订）**——用户看过新增状态的实机截图后，要求与 `cindy-personal` 标题合并显示。标题和状态共用一个胶囊，排在 SHA 与个人修改数量之前；两行版本信息分别换行，避免合并后的标题撑宽 main 行的标题列。状态含义与配色沿用同日裁决；落点为 `DESIGN.md §2` 与 `CindyMakeSourceDetails`。

- **09-21 Cindy Make 个人版增加醒目的线上版本状态**——用户指出「已包含本地 main」不容易看出个人版是否跟上线上最新版本，要求一致和不一致都有状态。个人版 SHA 后显示带图标的状态胶囊：已包含线上全部更新为「已是最新」，确认缺少线上更新为「有更新」，查询失败或关系无法确认时为「版本状态未确认」；个人修改数量继续用次要文字显示。绿色使用 `status-success`，更新提示的图标使用 `warning-fg`、文字使用 `text-primary` 保证浅色模式可读，未知使用 `text-secondary`，底色复用 `surface-chip`。个人改动导致 SHA 不同不能判为落后，仅包含本地 main 也不能直接判为线上最新。落点为 `DESIGN.md §2` 与 `CindyMakeSourceDetails`；本条不代表实机视觉验收。

- **09-20 Cindy Make 的 main 版本合为一行（后续修订）**——用户要求本地 main 与线上 main 合并显示：相同 SHA 只显示一次并用绿色；不同时显示灰色本地 SHA → 绿色线上 SHA，保留提交差距。personal 独占下一行，继续显示其 SHA 与本地 main 的关系，取代此前三行排列。复用 `text-secondary`、`text-tertiary`、`status-success`，两种主题同样适用；落点为 `DESIGN.md §2` 与 `CindyMakeSourceDetails`。此条记录用户方向授权，不表示实机视觉验收。

- **09-20 Cindy Make 合并上游概览布局**——用户确认个人版源码、当前版本和切换入口合并到版本控制概览，保留该页创建入口；正常时显示实际版本差距，更新成功仅提示一次，进度及异常共用状态区域。前置弹窗保留右上角关闭与状态确认，继续制作按钮移到底部。版本对比颜色角色沿用语义 token，见 `DESIGN.md §2`；行为与回归见 `docs/cindy-make-upstream.md`。方向授权不等于实机视觉验收。

- **09-20** **Cindy Make 前置准备弹窗改用右上角关闭图标**——用户指出准备结果下方单独一行「取消」显得奇怪，要求改为右上角关闭图标，并根据当前状态二次提示。仅此前置弹窗移除底部取消；关闭图标、Esc 和遮罩点击统一确认，实时说明环境／源码准备、上游查询与已结束状态下的关闭影响，创建任务期间禁止关闭。标题及关闭入口固定，报告单独滚动。现行落点：`DESIGN.md §4 Dialog & Modal` 的局部例外与 `CindyMakePreflightDialog.test.tsx`；这是方向授权，不代表实机视觉已验收。

- **09-18 搜索命中层级（Issue #4650，用户授权实施）**：全局 Ctrl+F 普通与当前命中原本同色，且两模式底色与内容表面接近。增强普通命中，新增当前命中的独立金色背景与深色文字；全局保留下划线，文件预览与编辑器保留描边，统一消费搜索语义 token。旧 ID 与显式主题覆盖保留。方向授权不等于最终实机验收。落点：`DESIGN.md §10`、`themes/colors.ts`、颜色冻结快照与 `searchHighlightContrast.test.ts`。

- **09-17（撤销 CINDY placeholder 降对比度）**：用户明确要求撤销提交 `7bf645447cf9ae8feeffb781220d44aab79cde45`。CINDY Light / Dark 的 `text-placeholder` 恢复为 `#6B6B67` / `#C1C1C1`，DTCG 数值源、内置主题与独立冻结预期同步恢复；取代 09-16 降低占位文字显著程度的决定。09-16 原记录作为历史保留，Cindy Make 与后续 Switch 改动不受影响。现行规则见 `DESIGN.md §4 / §15`；本条不代表 Light/Dark 实机视觉验收。

- **09-16（Switch 亮滑块与轻微形变）**：用户确认 HTML 并要求应用到当前 Cindy Switch。CINDY Dark 的开/关滑块统一为 `#FCFCFC`，开启轨道沿用蓝色 `#417CDD`；新增 `switch-thumb-on`，默认跟随旧 `background`，保留其他主题与用户覆盖。参考 Fluid Functionalism 后，用户认为压缩过大，将按压由 20×12 收敛到 18×14、悬停由 18×16 收敛到 17×16，静止仍为 16×16；沿用 Cindy 150ms 缓动和 80ms 轨道变色，无过冲、无阴影。共享 Desktop 组件支持拖动，保留 Radix 的 ref、checked/defaultChecked、键盘与表单回调；禁用与减少动态效果适配。规范见 `DESIGN.md §14.4 / §15.17`。本次为独立有意可见变化，DS-10 #4427 已合并，DS-11 #4455 的远端内容不在本次修改范围。

- **09-15（CINDY 开关开启态改蓝）**：用户查看浅深模式 HTML 对比后明确要求「把开关打开状态改成蓝色 #417CDD 应用到 Cindy UI」。Desktop CINDY Light / Dark 的 `switch-track-on` 同为 `#417CDD`，取代 2026-08-05 的 Light `#4A4D51` / Dark `#EEEEEE`。关闭轨道、滑块、禁用透明度、尺寸与焦点处理沿用既有合同；普通主操作保持中性，其他主题与 Mobile 不扩展。蓝色与光标、焦点、自动批准同色但不互相绑定。现行规范见 `DESIGN.md §2 / §10 / §15.17`；DTCG 主题源生成生产值，`cindyDecisionData.ts` 与内置主题快照独立锁定新预期。此裁决独立于仍待合并的 DS-10 / DS-11，不将旧截图或其验收结论当作本次改色的实机证据。

- **09-12 IM 上下文卡片的轻量折叠入口（#4367，补记已确认方向）**：用户看过深浅 HTML 示意后确认统一所有 IM bot 的折叠分组与数字展示。本轮补齐组件登记：仅 `HookTaskCard` 的长正文和附带上下文开关使用无背景、无边框的文字控件；不将其他聊天操作豁免为裸文字按钮。两处共用点击留白与独立键盘焦点处理，分组不套背景框；规范落点为 `DESIGN.md §4`。本条记录既有需求与展示方向，不表示真实客户端双模式或真实 IM 端到端已经验收。

- **09-12** **侧栏整理菜单收为子菜单**——用户逐轮确认 HTML 后授权实施：一级为分组、任务排序、项目排序、任务状态、筛选、显示、任务信息，右侧均显示当前选择。任务排序直接并列优先级、最近活动、创建时间；优先级列首不改变默认值。筛选维度名为 Harness，补 Pi；任务状态独立于内容筛选的计数和重置。所有菜单行配图标，分组入口按真实侧栏的组标题与缩进任务行绘制，取代网格及 FolderTree 候选。替代旧菜单的平铺区块、嵌套时间排序及部分行刻意无图标的处理。现行行为见 `docs/product-rules/sidebar-redesign-plan.md §3`，实现为 `SidebarFilterPopover.tsx`；本条记录设计批准，不代表客户端实机验收通过。

- **09-09** **用量历史 pi 标记改为青绿**——所有者试用后认为 Codex 蓝色与 pi 紫色不易区分，指定 pi 改用青绿。仅用量历史 harness 表的 pi 三处标记改为 `--usage-model-1`，随 Light/Dark 使用已有青绿值；Claude 陶土橙和 Codex 蓝色保留。替代本日上一条 pi 紫色选择，不修改全局 `--engine-badge-pi` 或模型配色。

- **09-09** **用量历史 harness 改用已有引擎身份色**——所有者要求 Claude 品牌偏橙、Codex 蓝色，pi 可自选但不用红色。替代本日早先的青绿 / 靛蓝 / 琥珀方案：复用 `--engine-badge-cc` / `--engine-badge-codex` / `--engine-badge-pi`，分别为陶土橙 / 蓝 / 紫；三种标记位置同步，沿用这些身份 Token 的 Light/Dark 固定值合同。仅扩展这些既有 Token 在用量历史 Agent/harness 表中的消费范围，不改 Token 值、模型配色或其他功能。当前规则见 `usage-history-charts.md`。

- **09-09** **用量历史：Agent 分类上色，模型配色取消前五名上限**——所有者根据真实用量截图要求 Agent/harness 区块有颜色，且无论模型数量多少都能分配颜色。Agent 顶部占比条、行前色块和行内占比条固定对应青绿 / 靛蓝 / 琥珀；模型沿用现有五个主题色作为种子，为后续模型派生色相。完整历史模型统一登记，切换筛选不跳色，历史用量排名更新可重新分配；模型表与柱图片段保持一致，不再把第六名起的真实模型全部染灰。派生公式与当前范围见 `usage-history-charts.md`，数值来源仍为 colors.ts 的既有 Token，动态计算留在 `usageHistoryColors.ts`（治理合同 §3.4）。大量模型可能颜色近似，不承诺无限可辨识颜色；名称和 tooltip 保留。本次只优化分类颜色，不改日期筛选、几何、热力图蓝色、动效或统计口径，不扩张首页金额与任务表配色。本条为需求授权记录，不表示视觉验收已通过。

- **09-08 DS-6 表单五项裁决（用户已采纳）**：输入焦点环按 soft/50% 实施，实际亮暗/错误/旧主题可辨识度仍须验收；保留 elevated 默认及有明确白面板用途的 ivory。普通确认复用标准按钮但保留中性反相/轮廓主次、排列、默认取消焦点和显式/typed 分支，不整体改为 CTA、不迁授权。必填/格式错误移到字段并定位首错，服务失败仍 Toast；真正保存时防重复并禁止关闭，成功关闭、失败恢复，独立连接测试/模型获取不被锁住。取代治理 §10 对这三组视觉项的 pending，以及 §4 对 ivory 暂留/焦点偏差和普通确认焦点的旧描述。业务规则、payload、凭证和配置语义不变。落点：`DESIGN.md §4`、治理 §10、真实 provider/MCP 表单；工程/证据/G2 状态分别见 [证据索引](../design-evidence/2026-09-08/ds6-forms.md)，批准不等于验证通过。

- **09-08** **手机版操作菜单图标统一为 18 pt**——用户对照现有手机版菜单后确认「好的，统一一下，并且作为以后的规范」。消息、任务、文件操作菜单以 `iconSize.lg = 18`、`iconStroke.regular = 2` 为基线；原生菜单资源按 18 / 36 / 54 px 输出，保留桌面同名 Lucide 的 24-unit viewBox 与笔画几何。替代本次恢复图标时误选的 24 pt，以及尚未实施的 20 pt 建议。既有紧凑筛选/导航菜单的 16 档、工具栏/lightbox 的 20 档保留各自用途，不全局改尺寸。落点：`DESIGN.md §15.13 Iconography` 与消息菜单资源尺寸校验；本条记录规范裁决，不代表用户已验收最终画面。

- **09-08** **同一操作的双端图标必须完全一致**——用户在手机版消息菜单图标恢复过程中明确要求「图标需要和桌面版的完全一致。这个设计原则你也要记录一下」。裁决：同一操作复用相同来源的图形与笔画几何，Lucide 使用同名 glyph，不以语义相近的 SF Symbols 替代；尺寸可适配平台，颜色继续走 Light/Dark 语义 token。消息菜单对应 `MessageSquarePlus` / `Link2` / `Undo2` / `Trash2`。本条替代原先只要求普通图标「语义等价」的宽松口径，落点为 `DESIGN.md §15.13 Iconography`；记录裁决不代表实现或实机验收已完成。

- **09-07** **圆角体系改为「可见层 + 登记驱动」，新增 data mark 类目**——
  **决策依据：** 项目所有者授权本轮采用独立评审定案；条款由 AI 整理。授权记录：项目所有者 kirozeng 以 [PR #4072](https://github.com/makecindy/cindy/pull/4072) 作者身份提交并全程推进本裁决（PR 描述载明「按所有者已定案方案；所有者 2026-09-07 圆角裁决」）；2026-09-08 所有者指示补记本条并解除全部合并阻塞。PR 作者身份、描述原文与所有者本人执行的合并操作互为可核验佐证。**本条确定规范目标，不表示实现已完成或视觉验收已通过。**
  **背景：同一缺陷两次发作。** ①PR #3802（09-03 合入）给用量历史热力图与每日 token 柱图加日期点击，为可点击把图元包成 `<button>`；自动 review 据 §5「every button is a pill」连提两轮 P1，作者依次给外层按钮、再给实际可见的彩色内层加 `rounded-full`，方格变圆点、柱变胶囊；另一条 24×24 命中区 P2 促使热力图 `cellSize` 12→24、柱图容器最小宽度撑到 807px 并横向滚动。#3802 记录了筛选与点击的手工验证，但缺少可复核的完整视觉验收证据，**不能据此推断无人看过界面**。②PR #4001（09-06 合入）将快捷键外框登记为 4px 特例，但保留了与之冲突的「三档且仅此三档」和「唯一豁免」措辞。
  **根因不是这两个组件，是 §5 的分类锚点。** 旧条文没有明确区分动作外框与其内部图元；在 #3802 的两轮审查中，review bot 将 `<button>` 标签作为套用 pill 的充分依据，并进一步要求实际可见的图元服从该半径。规则虽保留申请批准例外的路径，但默认分类缺少数据图元的明确分流，因而把新增交互引向形状变化。
  **裁决：**
  1. **判定对象改为「可见层」**（某一层框 / 表面 / 裁剪轮廓），不是 DOM 标签也不是整个组件。父层半径不作为其内含层的归档依据；容器已批准的内容裁剪继续有效，但交互包装层不得用自身几何替换内含图元的登记几何。
  2. **两步判定树，登记优先**：Step 1 已登记形状（keycap / data mark）→ Step 2 控件三档。§5 为半径归档的唯一权威，§§1/4/7/9 与组件条目只引用、不另立归档规则。
  3. **新增 data mark 类目**，取值 `0px` 或 `2px`，**按成员钉死**，调用方无可选项。首批四个成员均为**四角 2px**：`usage-heatmap-day`、`usage-token-bar`、`workflow-status-cell`、`system-category-square`。`0px` 保留为可登记值，本批未使用。登记单位是稳定的可见角色 ID + 明确作用层，不是文件名或整个组件子树；语义不变的重构只更新引用，扩大用途或改变几何才重新裁决。
  4. **三条判据降为登记申请时的举证要求**，不作为作者自助分类的准入门。评审反例证明其无法稳定划界：数据筛剩一条时「同构成组」失效、给 aria-label 补动作说明反而使图元掉出类目、日期选择器与灰度强度选项三条全中。
  5. **区分「普通控件表面」与「独立焦点指示」**：无框可圆的层无需归档，但控件不得靠省略填充/边框摆脱其规定的框处理；hover / pressed 的临时表面仍是该控件的框、取其档位。**焦点或选中指示是独立视觉处理，其出现本身不创建普通控件框、不重新归类关联层**——已登记的裸文本按钮保持无框并保留可见焦点处理。判定须跨状态评估已批准的组件处理（含共享样式与伪元素）；局部没有 bg/border 类不构成无框证据。
  6. **交互不改变归类**：命中判定与图元几何是两项独立职责，**可共用同一 DOM 元素或绘制图元，不要求额外包装层**；命中几何不得替换、裁剪或扭曲图元的登记几何与数据映射。指示器可画在既有元素、伪元素、浮层或绘制表面上，但不得改变图元登记几何与数据编码。**承载数据的层上，hover 不得改动编码数据的视觉映射**。同一数据与显示配置下，登记图元的几何与角处理**不得仅因交互启用/停用而改变**；独立的 hover / focus / 选中指示允许存在。
  7. **命中尺寸：采用 Equivalent 路径。** 用量历史同页补足覆盖全部可选日期、产生相同单日筛选结果的合规日期选择控件，与密集图表恢复**同 PR 交付**。现有相对时间范围预设不足以替代任意单日选择；在等价控件可用前，不以待办承诺缩小目标。不同日期的目标重叠不是合格的扩大手段。**此次不批准 data mark 类目的 Essential 通用豁免。** 键盘可达与可见焦点仍独立要求。
  8. **去绝对化**：`every button` / `the only exemption` / `Anything that triggers an action` 改为「未命中 Step 1 的普通控件框」。保留「"it looks small" is never a reason to move a layer down a tier」但**限定只在 Step 2 内生效**。
  9. **补内容轮廓与未决分类出口**：图像/图标等资产内部的像素与固有几何不是控件框，已有内容与裁剪规范按其组件规范执行，外围动作框单独归档；新的内容自有轮廓或混合对象须送裁决，评审报告分类未决、请求缺失决定，**不得仅因可点击就强制归入 pill，也不得自行批准未登记例外**。
  **两处实质范围变更，显式登记，不得默认推广：**
  - **解除 `non-interactive` 限定**：07-28 微格例外原文限定非交互；归入 data mark 后，状态微格将来可点仍为 2px。
  - **`≤8px` 不再是归类边界**：尺寸不再作为该类归档依据。已有微格的实际尺寸与用途继续留在组件条目约束，**这不是全局任意放大许可**，也不推广到所有状态徽标。
  **边界说明（非放宽）：** 数值清单只穷尽受治理的角圆角，不穷尽可见几何；固有内容与图元几何在清单之外。
  **明确不改：** keycap 4px 的值与适用对象（09-06 裁决）不重开，本次只整理其归属与优先级；控件三档的数值与常规用途不变。
  **每日 token 柱：四角统一 2px。** 恢复 #3802 前柱体自身的 2px 全角处理；本次不采用上角 2px、基线两角 0，也不采用全 0。命中区与焦点/选中指示不得将柱体重新改为 pill。
  **实施状态：待迁移。** 本 PR 仅修改规范与登记，不修改产品渲染。main 上 `UsageHeatmap` 的交互/非交互半径分支、`UsageTokenBars` 的 pill 柱体以及相关命中布局，作为**已知待修差异**在迁移台账对应条目记录负责人与后续 PR，本次不记为已合规。后续视觉修复一并落实登记形状、等价单日选择与密度处理，并交付实际视觉证据。**该过渡记录不授权新增同类偏差。** 注意热力图 `3px → 2px` 是本次新裁决的视觉调整、不是原样回退；只有柱体 2px 可称恢复——后续 PR 应命名为「按裁决修复图表形状与日期选择」，不得整体描述为纯回退。
  **落点：** `DESIGN.md §5`（本节重写）、§1 line 19/21、§7 line 355/363/368、§9 line 418、§4 line 274；`design-governance.md §13`（同 PR）。

- **09-07** **设置分段选中态与用量数据图形修复（用户要求修复；图表方向选定“恢复方格和细柱”）**：分段选项误借页面级 `chat-input-chip-bg`，CINDY Dark 下选中 `#1D1D1D` 与卡底 `#1F1F1F` 几乎同色；统一复用 `SettingsSegmentedControl`，补完整 radio 键盘语义。用户后续选择原「浏览器自动化目标」效果：无外描边的 `surface-chip` 轨道，选中使用 `surface-elevated` 与 `border-default` 胶囊边框；链接打开方式与浏览器自动化目标采用同一组件。用量历史 [#3802](https://github.com/makecindy/cindy/pull/3802) 将点击日期图形套成胶囊，并以 24px 最小列宽撑大图表；用户选定恢复紧凑方格和细柱、保留点击筛选及灰度配色。`DESIGN.md §4/§5` 登记数据图形例外，防止按“按钮胶囊”再次改变数据编码。此记录是修复方向裁决，不代表最终实机视觉已验收。
- **09-08（同步本地优化供评审）**——所有者获知 #4076 远端未包含最后一轮本地修改及命中尺寸缺口后，明确要求“同步上去”。据此同步热力格选中描边、七日范围强调、60% 柱体不透明度、最终排版（概览 16px/500）及移除新增日期入口；保留远端 `779f9f47b` 的颜色分类登记修复。本次授权为本地版本与 PR 同步，**不作为 Equivalent 已满足、Essential 豁免或合并授权**。替代此前仅限本地、待命中方案确定后再提交的交付时序；合入前仍须解决命中尺寸。测试按已批准的日期入口删除更新为两张图表的筛选路径，不以旧表单存在性作为当前功能要求，也不把行为测试当成命中尺寸合规证明。

- **09-08** **概览数值缩小至 16px**——所有者反馈概览的 20px 数值太大，调整为 16px/500；替代本日排版预览中的概览数值档位，其余字号层级保持不变。当前为本地试用，未提交、未作视觉验收结论。

- **09-08** **用量历史排版对齐设置页面**——所有者试用反馈“文字偏小”，授权优化整个用量历史页面的字号和字重。页面标题 16px/500、分区标题 14px/500、正文与表格 13px、辅助信息 12px、图表注释 11px、概览数值 20px/500；沿用 §3 既有 Token，长统计值允许换行。仅调整该页排版，不修改共享首页热力图的字号、筛选功能或全局字体设置。当前为未提交的本地预览，不表示人工视觉验收通过；具体层级见 `usage-history-charts.md`。

- **09-08（选中反馈再调整）**——所有者在实机试用后明确要求热力图选中时放大并带明暗主题描边、最近 7 天对应柱图高亮、选中超出 30 天的日期时柱图无选中，以及降低未选中柱的透明程度。据此仅热力图恢复独立的 1px 中性描边，与放大后的方格间隔 1px；柱图保持无框，非强调柱从 24% 调为 60% 不透明度。最近七个日历日（含今天与零值日）新增视觉范围强调，单日选中优先；图外日期没有柱选中，也不把整图淡化。范围强调不伪造七个 aria-pressed 单日选择、不同时放大七柱，不改统计筛选或固定图表窗口。这是对先前“不增加”边界的本次明确视觉联动授权，不推广为其他新功能；取消点击/范围选择功能均不添加。另按所有者明确选择，新增日期输入入口已移除，替代命中布局仍待裁决，当前密集布局仅供预览，不宣称原 Equivalent 条件已满足。最终视觉验收待所有者完成。

- **09-08（撤回热力图品牌红试用）**——所有者查看测试环境后明确要求“不好看，还是退回原来的蓝色吧”。恢复此前热力图蓝色色阶及 `usage-heatmap-high` 对进程蓝的引用，撤销本日前条热力图品牌红的用途许可与对应白名单增补。仅撤回本轮红色试用；柱图配色、交互与移除新增日期入口的改动保持原状。本条优先于紧邻的品牌红试用记录。

- **09-08（热力图品牌红）** **用量热力图改用 Cindy UI 品牌红色阶**——所有者在测试环境要求“上面热力图的颜色能否用 Cindy 的品牌红色去做变色”。据此将 `usage-heatmap-high` 从进程蓝色别名改为 `login-brand-accent` 的品牌红别名，Light/Dark 共用已登记的 UI 品牌红，强度仍按四档与各模式底色混合；零值保持中性。替代本日早先热力图蓝色裁决，仅扩展这一已登记数据图元的配色用途，不新增形状或产品功能；柱图配色、日期窗口、选择行为、统计口径及命中布局不变。同步 §2/§10/§15.10/§16.1 与品牌红许可表，品牌色值本身不改，不借用错误状态色或修改标志资产。最终实机视觉验收仍待所有者完成。

- **09-08（参考图微调）** **用量柱图配色与无框选中反馈**——所有者指出首版多色堆叠“有一点脏”，提供参考图 3 要求微调，并明确“选中之后不要外面有一个框，参考截图 4”。据此将五个 usage-model 角色由进程色别名改为专属青绿、珊瑚红、紫、靛蓝、琥珀 Light/Dark 配色，数值仅由 colors.ts 维护；热力图蓝色与原进程颜色不变。两图取消鼠标选中外框，保留轻弹和选中放大；柱图内存在选中日时，其他柱降为 24% 不透明度，选中柱与临时悬停/键盘聚焦柱保持全色，无选中日或日期在图外时不淡化。**此限定调整替代本日早先“数据颜色交互呈现一概不变”及组件条目的选中细框处理**；类别 Token、堆叠比例、柱高、基线和命中框不变，热力图强度不参与淡化。键盘 `:focus-visible` 仍保留独立可见提示，不将鼠标去框误用于无障碍焦点。没有新增图形成员或改变四角 2px。最后一行全空已核实来自隔离演示 fixture 每 7 天固定零值恰逢星期六；重采样时改为分散零值日，生产日期与零值算法不改，不把模拟数据问题描述为产品修复。方向授权不等于最终实机视觉批准，后者仍待所有者验收。

- **09-08** **用量历史采用蓝色热力图、多色模型柱图与悬停微弹**——所有者在本轮选择卡明确选择“蓝色热力图＋多色柱图（推荐）”和“悬停微弹，选中保持（推荐）”，作为 #4076 的后续设计裁决。热力图沿用强度映射，蓝色高值端；柱图前五模型用既有蓝/青/紫/绿/琥珀调色板，新图表用途通过 colors.ts 的 usage 专属别名登记，不改变原进程/状态语义；模型表色块与柱段对应，Agent/任务色保持中性。仅 `usage-heatmap-day`、`usage-token-bar` 登记悬停/焦点/选中的可见尺寸扩张：格子宽高各加 2px，柱体仅宽加 2px；基准形状、四角 2px、柱高、基线、数据颜色、堆叠比例及点击命中框不变。直接过渡宽/高，200ms 一次轻微回弹，150ms 退出；选中保持，减少动态效果时立即切换。本条**明确替代 09-07 对这两个成员交互几何一概不变的限制**，不推广给其他图元，亦不新增形状成员。§14.4 同步登记为独立于 Done 的窄范围回弹，§2/§10 登记颜色用途；具体交互规格见 `usage-history-charts.md`。等价日期选择与密度修复保留；**设计方向已批准，最终实机视觉验收仍待所有者完成**，不是 AI 自批截图。


- **09-06** **键盘快捷键外框统一使用 4px 圆角（用户裁决，PR #4001）**：所有可见快捷键外框，无论使用 `<kbd>` 还是承载快捷键的交互按钮，统一采用 `rounded-[4px]`；边框、填充、内边距和文字颜色按所在表面保留上下文差异。该规则是圆角体系的注册例外，覆盖 08-29「4px 不入档」对键盘键帽的适用范围；`DESIGN.md §5` 与 `design-governance.md §10` 已同步回写。

- **09-06** **首页撤掉订阅与赠送余额告知大卡（拍板人 = 用户）**——用户重申：
  「我要求撤掉的……重新发个 pr，按我要求调整。」
  [首页改版最初提交](https://github.com/makecindy/cindy/commit/c1b88f8824a342d9976c042aaea446c77d3194a5)
  已撤掉两张卡，但[后续评审](https://github.com/makecindy/cindy/pull/3835#pullrequestreview-5103638527)
  根据旧注释把移除判成 P1，随后恢复生产挂载并反向修改测试。
  本次明确取代旧的「有模型仍须告知一次」要求：删除「已沿用本机订阅」与
  「已为你开通 Cindy AI / 赠送余额到账」两张首页卡及其专用实现，
  不迁成另一处自动告知。余额、有效期与订阅详情继续在既有设置入口查看，
  不改变实际订阅继承、赠送发放或计费行为。
  逐项核对原 PR 后续提交：失败建议 prompt 清理、日语错字、任务/工作目录措辞、
  规范圆角和字号修正保留；建议数量、轮换、整块关闭与零模型登录流程未被另改方向。
  现行落点：`DESIGN.md §1.1`、`NewMakerDraftRoute.tsx`。

- **09-03** **DS-4 Button / Input 规格缺口六项裁决（拍板人 = 用户/设计师）**——
  背景：`DESIGN.md §4` 按钮 `height ⚠ not yet specified`，hover / pressed / 字号字重 /
  secondary token 归属 / SettingsTextInput ivory 底均未写死。本张把既有
  PillButton / CtaPillButton / SettingsTextInput 升格进 `components/ui/`，
  规格按下列裁决回写 §4（去掉 `⚠ not yet specified`）。
  1. **G1 高度**：按钮双档 32/36px、输入框三档 32/36/40px，共用 4px 步进；按钮不设 40，
     不为对称造无消费者的档。
  2. **G2 hover**：机制统一为换色 token，禁用透明度 hover。Cta 私有原型的
     `hover:opacity-90` 换成 `--accent-hover` 是**有意视觉变化**。
  3. **G3 pressed**：进最低状态矩阵。
     **值的实现方式在 2026-09-04 self-review 后改过一轮**：初版把 hover 记账成
     既有 slot 的 alias（primary hover → `--surface-hover`、secondary pressed →
     `--surface-chip`），pressed 用字面量（`#cfcfcd` / `#4a4a48` / `#1a1a1a`）。
     复核发现两类问题：
     - **暗色状态不可区分（真实缺陷）**：暗色下 `--surface-hover` 与 `--surface-chip`
       同值，default-dark / cindy-dark / one-dark-pro / monokai-pro 四个主题
       primary 悬停零反馈；`--surface-hover-soft` 在 cindy-dark 距
       `--surface-elevated` 仅 2/255，secondary 同样失效。违反 `DESIGN.md §10`
       双模式交付门槛。
     - **字面量 pressed 不跟主题**：monokai-pro 色板 `#403E41`，按下会跳到
       无关的 `#4a4a48`。
     **改法与比例经用户 2026-09-04 补批**（越界经过见下方 09-04 条）：每一档从
     **本变体的 rest 底色朝本变体的前景色**混色——hover 8%、pressed 自 hover 再 10%；
     cta hover 仍是 `--accent-hover`，另给组件名 `--button-cta-hover` 便于 DS-8
     落回 semantic。11 个内置主题实测每档 ΔRGB ≥ 8。守卫
     `themes/__tests__/buttonStateContrast.test.ts`。这五个派生值按治理合同 §3.4
     只登记不进 DTCG 影子层。
  4. **G4 字号字重**：text-13 + font-medium（500），直接写进 §4。
  5. **G5 secondary token**：`ui/button` secondary 绑 Tier-1
     (`--surface-elevated` + `--border-default`)，不继承 `--settings-btn-secondary-*`。
     同值性核查（默认 Light/Dark 快照）：**不同值**——Light fill
     `settings-btn-secondary-bg` → `--surface-chip-alt` `#e5e5e5` vs
     `--surface-elevated` `#ffffff`；Dark fill 同值 `#2c2c2a`。用户 2026-09-03
     看对照图后裁决**接受有意统一成白底**（设置页这批灰药丸改成规范次级；
     亮色从灰变白，暗色几乎不变）。2026-09-04 用户在隔离沙箱实机
     （CINDY Light，设置通用 / 模型供应商）确认空心描边「可以，没问题」。
  6. **G6 ivory**：保留为显式 `surface="ivory"` variant，三处标登记债
     （§4 / 台账 `desktop.settings` 下一动作 / 组件注释）。本张不翻案。
  落点：`DESIGN.md §4`、`components/ui/button.tsx`、`components/ui/input.tsx`、
  `colors.ts` `button-*` token、影子包 `src/component/color.json`。

- **09-04** **Button 状态梯改为派生，比例 hover 8% / pressed 10%（拍板人 = 用户/设计师）**——
  取代 09-03 G2/G3 原本的「值从 `--surface-hover` 族现值取 / 用现有 chip-hover token
  加深一档」。**改法的动因是缺陷，比例是新裁决**：
  - 照原指令实现后，`--surface-hover` 在暗色下与 `--surface-chip` 同值，
    default-dark / cindy-dark / one-dark-pro / monokai-pro 的 primary 悬停零反馈；
    `--surface-hover-soft` 在 cindy-dark 距 `--surface-elevated` 仅 2/255，secondary 同样失效。
    字面量 pressed 则不跟主题（monokai-pro 色板 `#403E41`，按下会跳到无关的 `#4a4a48`）。
  - 定案：每档从本变体 rest 底色朝本变体前景色混色，**hover 8%、pressed 自 hover 再 10%**。
    这与 G2 当初选换色 token 的理由同向——「能被主题 override，直接关系换风格只改颜料表」；
    派生跟随任何主题覆盖，固定色号做不到。
  - 实机验证（CINDY Dark，即修复前坏得最厉害的主题）：secondary rest `#1F1F1F` →
    hover `45,45,45` → pressed `62,62,62`，悬停差值由 2 拉到 14。

  **同时记下一次流程越界，供后续张次引用**：计划 §5 要求「六项裁决之外若再遇现状差异，
  列出报告，不擅自统一」，G2/G3 也明确「值走记账，设计师 review 批」。执行方虽然报告了
  暗色撞色这一差异，但在收到「全部修」后**自行选定了派生方案与 8% / 10% 两个比例并直接落地**，
  没有把方案本身回交裁决——落地时这两个比例处于未获批状态，直到 2026-09-04 用户补批。
  治理合同 §1.1 把这类具体色号列为「记账值」，合法改值路径是「同 PR 更新快照 + 交证据 +
  设计师批准」；前三步当时已完成，缺的正是第四步。**结论不是「派生错了」，而是
  「修缺陷可以自主，定值不可以」**——本条留档，避免被后人当成「执行方可自行发明设计值」的先例。

- **09-04** **DS-4 两项次要差异裁决：输入框禁用态保留、域 alias 不回退（拍板人 = 用户/设计师）**——
  这两项是 self-review 时补申报、当时尚未单独获批的差异。逐条走查后裁决：
  1. **输入框禁用态 60% 不透明度：保留。** 全仓 19 个输入调用点里**只有 1 个**会传
     `disabled`（`AgentResourceSection` 的「并发命令上限」，仅在三档预设写盘在途时为真）。
     关键事实：该输入框**改造前就已经传 `disabled`**，只是没有任何视觉表现；而**同一
     section 的三档预设按钮改造前就带 `opacity-60`**（`AgentResourceSection.tsx` 既有代码）。
     所以改造前的实际观感是「按钮变淡、紧邻的数字框不变」——本项不是新增禁用观感，
     是补齐同屏不一致。CINDY Light 合成后：边框 `#E4E4DF`→`#EEEEE9`、数字
     `#1A1A1A`→`#757573`、填充与卡片同色故无变化。
  2. **`ui/input` 保持绑 Tier-1，不回退域 alias。** 分裂风险已量化：仅在用户持有
     **「新建本地副本」导出型本地主题**时可见。该导出把全部 520 个 token 解析成**字面量**
     写进 JSON（`theme-service.ts` `exportThemeColors` 遍历整个 colorRegistry），而
     `resolveThemeValue` 优先读本地主题字面量——于是这类用户改 `border-default` 时，
     标准输入框（6 处）跟着变，被字面量钉住的 `--settings-input-border` 消费者（138 处）不变。
     判定保留的三条理由：(a) **导入型 VSCode / Obsidian 主题零影响**——导入器只写 108 个
     token、不含 `settings-input-*`，那批消费者会向上回落到同一个 slot，一致；
     (b) **这条断层线既存、非 DS-4 新造**：导出型主题里「直接读 `border-default`」（全仓
     513 处）与「读 `settings-input-border`」（138 处）本来就会因改其一而分裂，DS-4 只是把
     6 个调用点从 138 那侧挪到 513 那侧，即让标准件站到人多的一侧；
     (c) `settings-input-placeholder` 一项本就被 `local-themes-normalize` 丢弃并转成
     `text-placeholder`，零影响。
     **代价照实登记**：那 138 处（连同同族共 49 个文件）的收口作为 **DS-5 待办**写入
     `design-inventory.md` 的 `desktop.settings` 人工区下一动作；因其跨 6 个其它 surface，
     须整族一次收口，不按 surface 零敲。修的方向是把未收口的一侧拉过来，而非把标准件退回去。
  本条不带任何产品代码改动——两项实现在 self-review 时已落地，这里只补裁决与登记。

- **09-04** **DS-4 self-review 追加的三项收口（非新裁决，是修缺陷与补申报）**——
  1. **禁用态不再触发 hover 换色**：`ui/button` 的 hover / active 一律加 `enabled:`
     前缀。CSS 的 `:hover` 对 disabled 元素照样匹配，而 `globals.css` 只把禁用态
     指针收成普通箭头、不管背景；旧 `PillButton` 根本没有 hover，所以这属 DS-4
     迁移引入的行为回归（ProvidersSection 多处传 `disabled={busy}`）。
  2. **`§4 input/text` 的 focus 槽还原为 `--focus-ring-soft`**：初版把规范值改成
     opaque `--focus-ring` 去迁就实现，但这不在六项裁决里。按「六项裁决之外遇到
     现状差异只登记、不擅自统一」还原 spec，偏差登记进 `design-governance.md §10`
     待裁决表。
  3. **`ui/input` 换绑 Tier-1 的事实补申报**：border / text / placeholder /
     focus-border 从 `--settings-input-*` 域 alias 改绑
     `--border-default` / `--text-primary` / `--text-placeholder` /
     `--text-tertiary-stone`（与 G5 对 button/secondary 同一条判据）。11 个内置
     主题与外部主题导入 allowlist 均未 override 这些 alias，故默认外观逐值不变；
     变的是 override 面——手写过 `settings-input-*` 的用户本地主题不再作用于本组件。
     旧 token ID 一个未删，兼容红线未破。

## 2026-08

- **08-29** **圆角三档写死：按钮一律胶囊、4px 不入档（拍板人 = 用户）**——
  背景：设计系统改造调研发现 PermissionPrompt 混用 `rounded-[8px]`×4 /
  `rounded-[4px]`×4 / `rounded-[12px]`×1，与 §5 三档冲突；全仓走查
  `rounded-[4px]` 生产存量共 30 处（2026-08-29 快照，不止权限弹窗，是普遍债；
  仅为字面量语法局部计数，裸 `rounded` / `rounded-sm` 等价写法见下方口径块
  与补充裁决 (6)）。
  计数口径（`design-governance.md` §9 计数纪律，均为当日快照）：

  ```bash
  # PermissionPrompt 内圆角分布（2026-08-29 快照：8px×4 / 4px×4 / 12px×1）
  git grep -o 'rounded-\[8px\]' -- apps/desktop/src/renderer/components/new-chat/PermissionPrompt.tsx | wc -l
  git grep -o 'rounded-\[4px\]' -- apps/desktop/src/renderer/components/new-chat/PermissionPrompt.tsx | wc -l
  git grep -o 'rounded-\[12px\]' -- apps/desktop/src/renderer/components/new-chat/PermissionPrompt.tsx | wc -l
  # 全仓 rounded-[4px] 存量（2026-08-29 快照：30；字面量语法，全 renderer 无 tests/vendor 命中）
  git grep -o "rounded-\[4px\]" -- apps/desktop/src/renderer | wc -l
  # 解析后等价 4px 的其它写法（2026-08-29 快照；生产代码 = pathspec 排除 tests/vendor）。
  # 数值依据：tailwind.config.ts 的 borderRadius.lg/md/sm 基于 var(--radius) 派生；
  # --radius 由 theme-service 运行时注入（colors.ts registerColor('radius', 0.5rem)
  # → serializeThemeCss 写入 :root，dark 主题经 resolveThemeValue 回退 light 默认），
  # 故 rounded-sm = calc(0.5rem − 4px) = 4px、rounded-md = calc(0.5rem − 2px) = 6px，
  # 裸 rounded = Tailwind DEFAULT 0.25rem = 4px。
  # ⚠ 上述求值以「主题未覆盖 colors.radius」为前提：resolveThemeValue 优先读
  # theme.colors[id]，本地主题 JSON 手写 colors.radius（如 '1rem'）会整体平移
  # rounded-sm/md 的 computed 值（sm 变 12px、md 变 14px）——外部主题导入的
  # 108-token allowlist 不含 radius，但本地主题无白名单过滤。按类名的档位分类
  # 只对内置 / 未覆盖 radius 的主题成立；「radius 是否冻结为不可覆盖不变量」
  # 登记为待裁决项（见下方补充裁决 (7)），裁决前 DS-7 棘轮按类名建基线、
  # 以默认主题 computed 值为准。
  # 裸 rounded 计数限定「字符串字面量内的独立 token」（PCRE 词边界 + 前瞻排除
  # rounded-* 变体；grep -v 排除 `${rounded}` 模板插值）——旧口径曾把注释与局部
  # 变量名（如 turnUsageTooltip.ts 的 const rounded）计入 80，属假阳性，已修正为 58。
  # DS-6 迁移与 DS-7 棘轮的基线按三语法合计（30+58+11）建立；此为静态扫描近似，
  # 棘轮落地时应以 AST / 编译产物扫描为准。
  git grep -oP "[\"'\`][^\"'\`]*\brounded\b(?![-a-zA-Z\[])[^\"'\`]*[\"'\`]" -- apps/desktop/src/renderer ':!*/__tests__/*' ':!*.test.*' ':!*/vendor/*' | grep -v '\${rounded' | wc -l    # 裸 rounded：58
  git grep -oP "[\"'\`][^\"'\`]*\brounded-sm\b(?![-a-zA-Z\[])[^\"'\`]*[\"'\`]" -- apps/desktop/src/renderer ':!*/__tests__/*' ':!*.test.*' ':!*/vendor/*' | wc -l                                 # rounded-sm：11
  # 同为非档位值的 rounded-md（6px，亦不入 §5 三档；供 DS-7 棘轮一并建基线）
  git grep -oP "[\"'\`][^\"'\`]*\brounded-md\b(?![-a-zA-Z\[])[^\"'\`]*[\"'\`]" -- apps/desktop/src/renderer ':!*/__tests__/*' ':!*.test.*' ':!*/vendor/*' | grep -v '\${rounded' | wc -l   # rounded-md：196
  ```

  裁决四条：(1) **三档不变、不加档**，把 §5 的软表述写死——会提交决定 / 触发动作
  的按钮**一律胶囊**（权限允许/拒绝按钮包含在内），原「only for small interactive
  pieces that cannot wear the pill」的主观逃生口删除；(2) 8px 档的判据改为
  「套在盒子里、自己不是按钮」（textarea、菜单行高亮、块内小格照旧合法）；
  (3) **4px 不入档**：存量登记为债、随设计系统迁移逐步偿还，新代码禁止再写
  （机器拦截随棘轮 PR 落地，此前靠 review 按 §5 执行）；(4) **「看起来小」不是
  改档的理由**——元素按「是什么」（按钮 / 盒子 / 盒内非按钮）定档，不按尺寸。
  2026-07-28 已登记的 status micro-cells 2px 窄豁免（非交互、≤8px、仅状态）
  维持不变，不因本裁决扩大或收回。**尚未裁决、随 Permission 迁移再关**：允许 /
  拒绝按钮的视觉主次、危险授权样式、Desktop 与 Mobile 权限弹窗几何是否一致。
  （→ `DESIGN.md §5` Border Radius Scale；治理合同
  [`design-governance.md`](./design-governance.md) §10 待裁决登记表「PermissionPrompt
  圆角」行已随本裁决改为已关闭；迁移执行 = 设计系统路线图 DS-6 / 棘轮 = DS-7，
  见 `design-governance.md` §12）
- **08-29（补充裁决，随 #3619 review 落定）** **圆角判据二则收口：textarea 单一
  归档、裸文字按钮豁免（拍板人 = 用户）**——review 指出 §4/§5/§7/§9 四处对
  textarea 的判据互相冲突（「盒内非按钮」vs「无条件 8px」vs「所有交互元素胶囊」），
  以及 §5「every button is a pill — no exceptions」与 §4 向导「← 上一步」裸文字
  按钮互相矛盾。两条收口：(1) **textarea 一律 8px**——不设嵌套前提，嵌在 12px
  容器内或作为表单最外层控件都是同一档（胶囊对高框体会变形，8px 是其唯一档位）；
  §5 判据句同步改写，§4/§7/§9 摘要句逐一对齐，并声明 §5 为唯一裁决源、摘要句
  漂移时以 §5 为准。(2) **无自身背景的裸文字按钮豁免胶囊**——「← 上一步」与
  §16.3 登录文字按钮这类只有文字、没有可圆角的填充底色的按钮不带任何圆角；
  豁免随组件条目登记（§4 向导条目已写明），新增裸文字按钮用法须在引入它的
  组件条目登记。`AddProviderWizard.tsx` 现行实现（无圆角文字按钮）与裁决一致，
  无需迁移。（→ `DESIGN.md §5` / §4 Inputs & Forms / §4 Multi-step dialogs / §7 / §9）
  追加两处（第二轮 review 指出同节残留）：(3) §5 判据分类句由三分类
  「button / box / nested non-button」扩为四分类「button / box / textarea（一律
  8px）/ nested non-button」，独立 textarea 不再落在分类缝隙里；(4) §7「Keep all
  buttons at 10px 24px padding with pill shape」与 §5 Spacing「consistent across
  all buttons」两处绝对表述收窄为「filled buttons」，裸文字按钮不受 pill padding
  约束、按其组件条目执行；§5 Pill 档首句同步由「every button」改「every filled
  button」。（同上条落点）
  追加修正（第三轮 review 指出 (4) 的「filled」限定误伤透明控件）：(5) **撤销
  「filled」反向排除措辞**——透明填充 / 仅描边的交互控件（对话框 secondary/cancel
  透明填充按钮、inactive tab、composer chip 静止态 borderless）都保留胶囊，「fill
  样式从不改变档位」。豁免改回**直接正向表述**：唯一豁免 = 已登记的裸文字按钮，
  §1 / §5 Pill 档（首句恢复「every button」，豁免句同步改为「no shape to
  round」）/ §5 Spacing / §7 Do 共五处统一为「all (buttons|interactive
  elements) + registered bare text buttons are the only exemption」；(4) 中「filled
  buttons」字样随本轮撤销作废，裸文字按钮不受 pill padding 约束的实质不变。
  （同上条落点）
  追加修正（第五轮 review 指出 4px 计数口径漏等价写法；第六轮 review 指出注入链
  未交代、裸 rounded 计数混入非样式文本）：(6) **「4px 不入档」的禁令覆盖所有解析后
  等价于 4px 的写法**——本仓 `tailwind.config.ts` 只覆盖 `borderRadius.lg/md/sm`
  （基于 `var(--radius)` 派生），裸 `rounded`（Tailwind DEFAULT 0.25rem）与
  `rounded-sm`（8px−4px）同样解析为 4px，与 `rounded-[4px]` 同属禁止档位的等价
  语法；`rounded-md`（8px−2px=6px）亦不入三档。**`--radius` 的数值依据**：该变量
  不在任何静态 CSS 文件中，由 `theme-service.ts` 运行时注入——`colors.ts`
  `registerColor('radius', { light: '0.5rem' })` 经 `serializeThemeCss` 写入
  `:root`（dark 主题经 `resolveThemeValue` 回退 light 默认，值不变），故
  `rounded-sm`/`rounded-md` 的 `calc(var(--radius) ± Npx)` 在运行时有效求值。
  主裁决「全仓 30 处」只是 `rounded-[4px]` 字面量语法的局部计数——生产代码中
  裸 `rounded` 另有 58 处（字符串字面量内独立 token 口径；旧口径 80 曾混入注释与
  局部变量名假阳性，如 `turnUsageTooltip.ts` 的 `const rounded`、
  `AppearanceSection.tsx` 注释行，已修正）、`rounded-sm` 11 处（计数命令见上方
  口径块）；DS-6 迁移与 DS-7 棘轮建基线时必须按三种 4px 等价语法合计（30+58+11）
  建立，并把 `rounded-md` 的 196 处一并纳入非档位值清理范围，不得只按 30 建基线。
  静态计数是近似口径，棘轮落地时应以 AST / 编译产物扫描复核。§5 行内数字句同步补
  「in ANY of its equivalent spellings」限定并指向口径块。（同上条落点）
  追加（第七轮 review 指出主题覆盖可平移派生值）：(7) **`rounded-sm`/`rounded-md`
  的档位分类以「主题未覆盖 `colors.radius`」为前提**——`resolveThemeValue` 优先读
  `theme.colors[id]`，本地主题 JSON 手写 `colors.radius`（如 `'1rem'`）会把
  `rounded-sm` 平移到 12px、`rounded-md` 到 14px（外部主题导入的 108-token
  allowlist 不含 radius，本地主题无白名单过滤）。口径块已补 ⚠ 前提说明；DS-7
  棘轮按类名建基线、以默认主题 computed 值为准。**待裁决（随 DS-7 棘轮设计一并关）**：
  `radius` 是否冻结为不可覆盖的主题不变量（冻结则类名分类对全部主题成立；不冻结则
  棘轮须按 computed value 分类或豁免覆盖主题）——冻结涉及 `local-themes-normalize`
  加白名单与既有本地主题兼容（治理合同兼容红线：用户主题不改写磁盘），属代码改动，
  不随本纯文档 PR 落地。（同上条落点）

- **08-16** **登录：唯一 SSO 不再经过 method-choice（拍板人 = 用户）**——
  用户已经从登录首页选了企业 SSO（组织标识探测），或邮箱 / 组织探测结果只剩
  一条 SSO、没有个人邮箱验证码替补时，再出「选择登录方式」是假选择（截图上只剩
  「以企业身份登录」一行）。`soleAutoStartSsoMethod` 命中后直接进入
  `browser-redirect`。仍经过 method-choice 的：企业 SSO + 个人邮箱；多条 SSO
  连接。跨区企业仍先 `realm-confirmation`，确认后再套同一条唯一 SSO 规则。
  跨区「连接企业所在区域」点继续后，确认窗必须立刻消失并进入等待登录；桌面
  renderer 在 method-choice 唯一 SSO 时改派 `start-browser`，复用既有
  `browser-redirect` 乐观投影，不得在 main 里套住浏览器授权把确认框卡住。
  个人邮箱探测若只剩验证码一种方式，同样不经过「以个人身份登录」假选择，直接发码。
  （→ `DESIGN.md §16.4` method-choice 行；`packages/auth-client` `soleAutoStartSsoMethod`）

- **08-03** **排版立法:字重梯改四档、桌面字号白名单建档(拍板人 = 用户,issue #1505)**——
  本条**推翻**原 `DESIGN.md §3` 的「字重只允许 400/500、never bold」表述(§3 Principles /
  §7 Don'ts / §9 Iteration Guide 三处同步改写)。背景:2026-08-03 全仓走查发现桌面端在无守卫
  状态下已实际漂移——`font-semibold`(600)生产代码 ×72(含测试 ×74)、`font-bold`(700)×11、
  `font-extrabold`(800)×1,任意值字号 `text-[Npx]` 生产代码约 549 处(含 21 处小数、
  7 处 <10px:6×9px + 1×8.4px;计数口径 = 生产代码 occurrence,测试与注释另计);
  而手机端 2026-07 已收敛到
  400/500/600/700 四档 token 并有 `typographyTokenDiscipline.test.ts` 守卫。三项决策:
  (1) **字重四档收编**:400/500/600/700,与手机端 `fontWeight` token 对齐,两端一张梯子;
  600 收编存量 72 处 semibold(合法化、不改代码),700 只许经豁免登记表(markdown `<strong>` /
  hljs 主题移植 / 登录品牌画布),800 清零。工程理由:桌面未设 `font-synthesis: none`,
  PingFang 公开档位到 600,UI 用 700 会触发中文伪粗体——中文层级不得依赖 600 vs 700。
  (2) **字号「只归写法、不动数值」**:本轮不做档位迁移,白名单 = UI 段 {10–16} + 标题段
  {18, 20, 24, 28};只做小数吸附、<10px 升下限、任意值归 `text-<n>` token；语义别名只收编
  `xs/sm/base/lg`，源码侧禁止 `xl` 及以上（由守卫拦截）。`theme.extend.fontSize` 中的
  `xl..5xl` 遗留项不在配置侧删除范围，避免删除后静默回退到 Tailwind 内置固定值、失去用户字号缩放；
  配置遗留项的清理另行处理。
  任意值归 token 的附带修复:
  doc 紧凑模式(`.chat-rail-compact`)按类名枚举缩字号,任意值不在枚举内会静默漏缩。
  (3) **`LegacyMigrationDialog` 裁决**:其 23/19/17 字号是登录画布 680→490(×0.72)的缩放
  产物而非手滑,但仍吸附回白名单(24/18/16,±1px);字重 700 归登录品牌域豁免。
  line-height 混轨、语义类 `text-xs/sm` 机械统一等登记为 non-goals。
  (→ `DESIGN.md §3`「字重阶梯 / 桌面 UI 字号白名单 / 排版豁免登记表 / 排版 non-goals」
  四个新小节;施工与守卫拆四个 PR,台账 = issue #1505)

## 2026-07

- **07-29** **「跳过登录」恢复过协议门 + 协议行整行热区 + 未登录态命名(拍板人 = 用户)**——
  本条**推翻** 07-27 记录里的「跳过登录免协议门」(桌面侧;那条其余内容——入口形态换文字按钮、
  面板 440→500、圆钮行删游客——继续有效)。三项决策:
  (1) **跳过登录过协议门**:不登录账号也是在使用 Cindy 客户端,面板内「跳过登录」文字按钮与
  桌面 `error` 步 footer 逃生口都改回经 `requireConsent`——未勾选先弹服务条款 / 隐私协议弹窗,
  同意后才进未登录状态,并写入统计采集同意。是否真的上报仍由 main 侧闸决定
  (`analyticsSettingsService` 对本地会话一律 `!isLocalMode()` 不放行,该逻辑不动)。
  ⚠️ 合规实现约束(#907 review 引出,勿改顺序):这条链路的同意记录必须落在
  `auth:enter-local` **之后**——`acceptPrivacyConsent` 会同步广播 `allowed`,提前落时
  `isLocalMode()` 还是 false,`allowed:true` 会让 TapDB 当场 init 并发 `device_login`,
  把「未登录态不上报」破一个窗口。落码 = `deferConsentPersist` 选项 + `openLocalMode`
  自己落同意,顺序由 consent 测试的 `invocationCallOrder` 断言锁住。同批还要求切换窗口内
  不接任何新动作(`requireConsent` 顶部 `localModePendingRef` guard;企业 SSO 入口与
  `error` 步 `reset` 因绕过 requireConsent 另行自挡),否则窗口里点邮箱 / 社交会走
  「放行即落同意」分支再次广播 `allowed:true`。取舍:用行为层 guard 而非给全部控件加
  disabled(窗口只有几十毫秒,全量 disabled 会换来可见闪变)。
  (2) **协议同意行整行可点**:热区由 radio 的 24px 圈体扩到整行 680×40(原来要瞄准一个小圆点);
  两个内联链接与 radio 自身 `stopPropagation`(前者只开链接,后者防冒泡二次 toggle),
  行容器不加 role / tabIndex(radio 仍是唯一无障碍交互点),整行 `select-none`。
  (3) **未登录态改名**:应用内不再出现「本地模式」这个说法——账号状态名统一为「未登录」
  (侧边栏账号胶囊、设置页资料卡、语音服务提示四语同步),动作名沿用「跳过登录」;
  未登录态头像不再取状态文案首字(会渲染成「未」/「N」)或写死「L」,改中性人形图标。
  代码内部标识(`AuthState mode='local'`、`authEnterLocal` IPC、data owner)不受影响,仍用 local。
  术语已登记 `not-signed-in` / `skip-sign-in` 两条 proposed(`i18n/glossary.json`)。
  (→ `DESIGN.md §16` 协议门表 + 协议行整行热区条 / `LoginPage.consent.test.tsx`
  与 `LoginPage.region.harness.test.tsx` 的过门断言 / UserInfoSection 的组件行为测试)
- **07-29** **手机端功能区落位改回新稿标注值(拍板人 = 用户,依据 = 实机比例对照图)**——
  本条**修正**下方 07-28 记录里「功能区落位保持 main 原值不动」那一句(该句作废,原记录
  保留在册)。**背景**:07-28 剥离手机端跳过登录时,把功能区落位一并退回 main
  (`loginY` 694 / 933、锚常量 `dh-640`),但**品牌簇已整档换成新稿基准**——两半来自不同
  构图,拼接后「字标底↔面板顶」间距变成 **短屏 92 / 长屏 131.65** 设计px,而 main 是
  18.98 / 22、新稿是 20 / 25.65,**该值在任何一份稿里都不存在**;实机折算短屏多空 ≈38pt、
  长屏 ≈57pt(约半个输入框高),肉眼可见。当时的不变式只断言「字标底 < 面板顶」(不重叠),
  对「空太多」无感,故静默通过。
  **决策(方案 B)**:`loginY` 取新稿标注值 **622 / 827**(figma `705:915` / `705:799` 的
  Log_in 组 @(35,622) / @(35,827))。间距回到稿内 20 / 25.65。dh<1334 段改为
  `min(622, max(0, dh-640))`——保留紧凑底距 18 再钳到短屏档落位;**曾试过把锚常量直接
  改成 `dh-712`,被 review 实算否掉**:那会让 dh∈[712,1222) 全段字标被不透明面板盖住
  (dh=1000 压 40 设计px),因为短屏档那 90 的底距只属于 dh≥1334,窄屏空间不足时不该保留。
  **已知偏离**:新稿手机帧面板为 500 高(含「跳过登录」栏),手机端已剥离该入口、面板回 440、
  组回 560,少掉的 60 **全部落到底部留白**(90 / 175,稿内为 30 / 115)。
  **被否方案 A**:品牌簇整体下移 60(`loginY` 682 / 887),可让间距与底距双双回稿值,
  代价是品牌簇整体比稿位低 60(叠加避脸上移后立绘顶 120 / 166);审图后不采纳——优先
  保真品牌簇的稿内顶部构图。
  **pad 竖屏不受影响**:无 figma 新稿帧、品牌簇未换基准,内部自洽,保持 621 / 158。
  **防回归**:`loginSkinLayout.test.ts` 新增三条不变式——「间距上界不变式」(= 稿值,取代
  原先只判不重叠的下界)、「锚常量连续性不变式」(dh=1334 上下不跳变)、「间距不变式
  (短屏以下分支)」(dh∈[850,1334) 采样点面板顶不得压到字标底);任一侧单独改动、或窄屏
  分支被改出压盖,都先在此红(已用注入 `dh-712` 实测:2 条转红)。
  (→ `DESIGN.md §16.2` 几何表 + 「面板 500→440 少掉的 60 去向」条 + §16 末尾勘误块 (6);
  `cindy-design-system.md` 版本记录 2026-07-29 行)
- **07-28** **手机端「跳过登录」与无账号通路整体剥离(拍板人 = 用户)**——本条**修正**下方
  两条 07-27 记录(「手机端新增跳过登录入口与无账号通路」及其连带的移动端键盘锚 / 配置错误屏
  逃生口 / 移动命中区 50),07-27 那两条**作废但保留在册**(决策轨迹不删)。背景:本轮 PR 的
  任务边界是「登录页只改 UI」;独立核实确认 (a) 手机端在 main 基线(`55e3eac2b`)**从无**
  游客 / 无账号功能,(b) 2026-07-24 产品拍板「手机 / pad 为远程连接客户端、必须有账号、
  不加游客登录」**仍然有效**——07-27 的「推翻」缺产品侧确认,且 `loginConsent.test.ts` 里
  锁死该拍板的反向断言当时被改写掉了。故手机端跳过登录属越界新增功能,整体剥离。
  **剥离范围**:删 `localModeStore` / `skipLoginGate` / `homeRemoteSyncGate` /
  `authGeneration` 及其测试;`AuthContext` 回 main 等价(无 `isLocalMode` / `enterLocalMode` /
  冷启动恢复 / 账号优先清标记,`clearLocalSession` 回裸 generation bump,
  `acceptOutcome` / `completeOAuthCallback` 的 `expectedGeneration` 一并回退——它是跳过登录
  review 引出的改动,越界不留);登录页删入口挂载与协议门豁免、路由门回 `isAuthenticated`、
  首页回 main 行为、删 `LoginSkipLoginLink` 组件与 `skipLogin` 四语 key;几何回 main
  (面板 440、组 560、圆钮行 480、协议行 582、error 槽 680×60 @380、删 `LOGIN_SKIP_LOGIN` 与
  键盘停靠锚常量、pad 竖屏推导值回原值);`loginConsent.test.ts` 恢复 2026-07-24 三条反向断言。
  **保留的手机端视觉改版**(与跳过登录无关,本轮唯一保留项):短屏 / 长屏品牌簇换新稿
  `705:915` / `705:799` 逐字段基准(cindy / slogan / word),含 07-27 拍板的避脸落值
  (长屏 slogan 下移 31.32 距字标 24px、短屏立绘上移至 y=60);功能区落位 `loginY`
  (694 / 933 / `dh-640`)与面板几何同源,**保持 main 原值不动**。
  **桌面端不动**:桌面本来就有 local-mode 能力,UI 换成「跳过登录」文字按钮合法,
  07-27 的桌面侧决策继续有效。手机端保持无游客 / 无账号行为不变。
  (→ `DESIGN.md §16` 末尾勘误块 / `cindy-design-system.md` 变更史 2026-07-28 行)
- **07-27** 登录页改版:**「跳过登录」取代游客圆钮入口,且免协议门**(拍板人 = 用户;
  依据 = figma 新稿 `705:915` / `705:799` / `700:783` + 本轮任务指令)。第三方圆钮行
  删除游客人形圆钮(guest 图标资产一并删除,`count` 按 provider 动态:CN = Apple+SSO
  2 颗 / Global = Apple+Google+SSO 3 颗),入口改为**面板内「跳过登录」文字按钮**
  (新稿容器 `705:1068` / `700:910` 680×60 @面板内 y430)。同时**推翻 2026-07-24
  「个人登录一律先同意协议再发起(含游客)」**:跳过登录 / 本地模式(含桌面 `error`
  步 footer 逃生口)不过 `requireConsent`、radio 未勾选也直接进主界面,**且不写入统计
  采集同意**(不创建账号、不上报数据,没有明示同意就保持采集闸关闭);其余个人链路协议门
  与企业 SSO 豁免均不变。(→ §16.2 几何表 / §16.3 组件表 / §16.4 协议门过门点与豁免 /
  §16.5 决策记录;`figma-component-spec §12.1`)
- **07-27** **手机端新增「跳过登录」入口与无账号通路**(拍板人 = 用户;依据同上,新稿
  手机帧已画出该入口)——**推翻 2026-07-24「手机 / pad 为远程连接客户端、必须有账号、
  不加游客登录」**。落点:`AuthContext.isLocalMode` 与登录态**正交**(本态下无 token /
  user,业务请求仍 UNAUTHENTICATED,只有路由门「有账号 ∨ 已跳过」并列放行),标记跨重启
  保留(AsyncStorage `cindy.mobile.auth.localMode`,非凭证不占安全存储);账号优先——
  真正登录成功即清标记,登出 / 会话终止一并清除回登录页。原锁死该拍板的测试断言
  (mobile 登录源码不得出现 localMode 入口)随之改写。(→ §16.3 组件表 / §16.4 逐屏表)
- **07-27** **面板 440→500、登录组 560→620**(拍板人 = 用户;依据 = 新稿三端一致
  680×500,`700:791` / `705:886` / `705:1062`,同文件旧稿对照 440)。增的 60 全部给面板内
  新增的「跳过登录」槽(430..490,槽底距面板底 10),**面板内其余元素 y 坐标一律不动**
  (标题 31 / 副标题 75 / 输入框 158 / 主按钮 300 / error 380);error 槽由 h60 回到
  **680×50 @380**(2026-07-24 的「占满到面板底 h60」是面板 440 时代的等价写法),与跳过槽
  首尾相接、同时可见不重叠;圆钮行 480→**540**、协议行 582→**642** 随组顺移(圆钮行距
  面板底恒 40、协议行距组底恒 22 均不变)。**Splash 借用登录面板时不跟随 500,保持 440**
  (拆出 `SPLASH_PANEL.height`:Splash 五帧无该入口、设计稿未改版,跟随会在启动态凭空多
  50 CSS px 空白;同批把 Splash 的 `no-drag` 盒高度从登录组高 620 收到面板高 440——盒语义
  是「只有面板内容不参与窗口拖拽」,跟着组高会把面板下方空白也划成不可拖拽区)。
  (→ §16.2 / §16.3 `LoginPanel`;`token-decision-table §4`)
- **07-27** **「登录文字按钮」定性为新组件类别,与「文字链接」分家**(拍板人 = 用户)。
  `LoginSkipEntry`(桌)/ `LoginSkipLoginLink`(手)**不是** `LoginTextLink`:色走
  `--login-secondary-text`(`#6F6F6F`,light / dark 同值,**零新增 token**、不走
  `--login-link-*` 族),**hover / pressed 不变色**(只靠常显下划线 + 指针形状反馈),
  字号取稿值 24(≠ Text_link 的 20);**热区 = 当前语言实际文字渲染宽度 + 左右各扩
  (桌面 30 / 移动 50 设计px)、高度占满 60 槽**,680×60 仅布局容器且自身不可点
  (桌面 `pointer-events:none` + 内层 button;移动 `box-none` + 内层 `Pressable`
  放大 bounds——不用 `hitSlop`,它不越父 View 边界、Android 界外触摸不派发);超长译文靠
  `maxWidth 680` + 单行 + ellipsis 防御兜底,**可见截断 = 文案 bug**(改文案不改布局)。
  文案复用既有 `login.localModeEntry`(四语齐全,mobile 影子 catalog 新增同译法
  `skipLogin` key;孤儿 key `login.returnToLocalMode` 四语删除)。
  (→ §16.3「登录文字按钮」/ §16.2 长度预算表;`figma-component-spec §12.1`)
- **07-27** **移动端键盘停靠锚由「面板底」改为「error 槽底」(面板坐标 y=430)**
  (拍板人 = 用户)。背景:面板 440→500 后若继续拿面板底当停靠锚,每次停靠会比改版前多顶
  60 设计px,短屏更容易触发 clamped-fallback 把品牌层 / 标题挤掉。**取舍**:键盘弹起时
  「跳过登录」槽(430..490)允许被遮挡——它不是输入链路必需元素,收起键盘即可见;停靠引擎
  (10px 贴附 + safe-top 上限 + clamped-fallback)与悬浮相交判定锚(输入框 ∪ 主按钮)不变。
  (→ §16.2「键盘停靠锚」)
- **07-27** **SLOGAN 避脸:长屏 slogan 下移 31.32(距字标留 24px)+ 短屏立绘上移 27**
  (拍板人 = 用户,审 demo 两次拍板:先「slogan 下移不挡脸也不压字标」,再「短屏走方案 B
  立绘上移」)。判据是**像素级实测**而非目测:立绘脸部 skin 连通域 x402..552 / y315..475、
  slogan 资产 ink 5244px,双方按各自 `contain` 折算到 stage 求交——长屏原值 `y=536.68`
  时 ink ∩ 脸 = 290px、短屏 = 91px、中段 dh≈1400 最高 113px。落值:长屏 slogan inner
  `y` 536.68→**568**(容器 514→545.32,x / 宽高不动),底 645.29 距字标顶 669.17 = **23.88**
  (该档硬上限,再下移撞字标);短屏无下移余量(底距字标顶仅 5.83),改为立绘 `y` 87→**60**,
  改后 dh ≤1450 全段 ink ∩ 脸 = **0**,dh 1500..1624 残留 3..9px(仅下巴尖,受长屏 24px
  上限约束)。边界:可见发顶 = 60 + 86×0.79823 = 128.65,仍在 Status Bar 下沿 115.67 之下
  12.98(资产 y<86 是透明留白),**不侵入状态栏、无顶部裁切**;底部淡出渐隐,上移后尾部由
  「藏在面板下 20.6」变成「露出面板上 6.4」(长屏本来就露 25,同款观感)。
  (→ §16.2「移动端 stage 几何」/「SLOGAN 避脸」)
- **07-27** 手机 stage 几何**整档换新稿基准**(依据 = 新稿 `705:915` / `705:799` 逐字段
  实测;其中立绘 / slogan 的 y 随同日「避脸」拍板再修正,见上一条):短屏 dh=1334
  (立绘 599×720@(75,60)、slogan 254.01×72.8@(462.55,408.37)、
  字标 335×115@(208,487)、loginY 622)、长屏 dh=1624(立绘 750×902@(0,106)、
  slogan 269.66×77.29@(444.9,568)、字标 387×132.18@(182,669.17)、loginY 827);
  短屏以下锚常量 `dh-640`→**`dh-712`**(= 组底 682 + 新稿底距 30,在 dh=1334 处与
  loginY=622 连续)。**2026-07-24「视觉+功能区整体上移 40 设计px」拍板由本次新稿取代**
  (那条是为修旧稿协议行溢出,新稿自带 30 底距,不再叠加)。**pad 竖屏无 figma 新稿**:
  按「组底仍落 1114.94 / 字标框底↔面板顶仍 14.84 / splash 期簇位不变」三条不变量,把品牌簇
  与登录组一起上移 `60 × 0.794117 = 47.647` 设计px(`loginY` 621→573.353,`splashOffset`
  158→206)——**该值为推导、非设计源,用户 2026-07-27 接受推导,竖屏几何待设计侧回看确认**;
  pad 横屏组底 774.95 仍在 stage 820 内,几何原值不动。(→ §16.2「移动端 stage 几何」;
  `figma-component-spec §5.4`)
- **07-26** 外部主题导入(VSCode / Obsidian)落地,同批引入 Markdown 文字色 token。
  两条关键决策:
  ① **转换模板不新设计,取自已有的人工移植成果**。
  `apps/desktop/src/renderer/themes/builtin/` 下 7 个从
  VSCode 移植的社区主题,`colors` 的 key 集合逐字相同(91 个 token = 35 个 Tier1
  slot + 56 个 alias/singleton),值全部由同一组 13 个色板角色派生;
  `apps/desktop/src/shared/theme-import/palette.ts` 就是那套派生规则的代码化,并以这些主题自身做
  golden 对照(喂入其手写色板常量应重现其 colors)。选 allow-list(只产出这 91 个
  key)而非"先大量产出再过滤",因为这 7 个主题本来就没碰豁免族,照抄 key 列表即
  自动守住 §10/§16 边界。
  ② **`--md-h1-fg`…`--md-h6-fg` / `--md-strong-fg` 默认值定为 `inherit`,不是
  `var(--text-primary)`**。这些元素在引入 token 前的颜色就是继承来的
  (`baseComponents` 只给字号字重);若默认接主文字槽,blockquote / tool card /
  secondary 文字区里的标题与加粗会由弱化色变回主色 —— 那是实打实的观感回退。
  `inherit` 让全部内置主题渲染结果不变,同时给导入主题(Obsidian `--hN-color` /
  VSCode `markup.heading`)留出可覆盖槽位。守卫见
  `themes/__tests__/markdownColorTokens.test.ts`。
  连带扩展:本地主题 JSON 新增可选 `family` 字段,让 Obsidian 双态 CSS 的两个产物
  合成一个可跟随 Light/Dark 的家族;无该字段的老主题家族 id 与行为逐字不变。
  已知取舍:Obsidian 侧是**调色板导入**(只取 CSS 变量,布局/圆角/字体一律丢弃,
  `color-mix()` 等动态值跳过并计入报告),还原度低于 VSCode 侧,UI 文案如实说明。
- **07-26** §10「双模式交付门槛」放宽为「实现硬性 / 目检尽力」:**实现**两模式(走语义
  token、禁单模式硬编码、覆盖本次改动涉及的状态)仍是硬性要求;**两模式实机目检**从
  硬门槛降为尽力项——做不到不阻塞交付,但必须在 commit / PR 验证说明里写明哪种模式
  未验证,且不得把「复用既有 themed 样式、无新增裸色值」当作「双模式已验证」;一旦目检
  发现某模式不可读 / 无区分 / 缺态 / 明显回退,仍按真实缺陷处理必须修。背景:原门槛
  要求每次 UI 改动都实机跑两遍,纯复用 themed 样式的小改动也被卡在「未完成」上,与
  Agent 日常交付节奏不匹配(用户拍板)。同步改 `AGENTS.md` 规则索引对应条目。
- **07-25(梳理批次 2)** `DESIGN.md §15` 保号重构:小节编号冻结为稳定标识
  (15.9 从未分配;15.13 物理位置移回 15.12 与 15.14 之间),各小节只留现行规范,
  决策史迁入本文件;§10/§11/§14/§15 及 §2/§4/§5 残留中文段英文化(§16 冻结暂缓,
  外部引用的关键标题保留中文括注);§16 两处「§2 双模式交付门槛」误指修正为 §10
  (门槛正文在 §10,冻结例外,一行级)。
- **07-24(梳理批次 1)** 设计文档整体梳理启动:DESIGN.md 去除 Ollama 官网叙事(标题改
  `Cindy Design System`,§4/§5/§8/§9 官网内容删除或重写为 Cindy 自述);
  §12 结构化组件规格试点采纳并入 §4(§12 编号保留占位);§13 G1–G4 归档至本文件;
  focus ring 文档追平代码(`#3b82f6` → `#417CDD`,代码 2026-07-17 已定稿,文档滞后);
  §2/§9 二级三级文字与 chip 双 slot 表述修正(以 `colors.ts` 为准);
  §10 写死 token 计数移除(以 `colors.ts` 为准);§10 Tier-1 表删除幽灵行
  `--accent-fg-on-pure`(colors.ts 无注册,值与 `--surface-on-card` 重复)。
- **07-22** splash 字标资产统一:白字(DARK 用)/深字(LIGHT 用)两版统一为
  459×156(@2x),渲染框 229.5×78 恰为 2x 满框——此前白字版 486×184 塞同框被
  object-contain 缩小 ~10%,DARK 字标偏小(用户实机发现,换图修复);同日拍板
  splash 字标双模式**均不带投影**(原 drop-shadow 移除),`SplashScreen.test.tsx`
  反向断言。(→ §15.7)
- **07-20** U2 二级信息色 light 两轮调参定稿:`#9A9DA3`(Figma 原值)→ `#919399`
  → `#8C8E94`,桌面 cindy-light 与移动 tokens.ts 同步;dark `#6F6F6F` 不变;
  `text-secondary-cross` light 未随调仍 `#9A9DA3`。`cindyThemes.test.ts` ⑦ 锁值。(→ §15.5)
- **07-20** `sidebar-item-active` 撤红改反相胶囊(light 深底 `#3C3F43`+浅字
  `#FCFCFC` / dark 浅底 `#EEEEEE`+深字 `#252222`,描边 transparent;用户三轮改稿
  定稿,PR #174/#190 落地),同时退出红例外 map。(→ §15.10)
- **07-19** `drop-overlay-bg` 红 10% 撤红回中性灰遮罩(用户实机否决:整窗红罩语义
  似警报);`migration-bar-fill` 随主干迁移条退役(token 已删,非撤红);splash 根
  容器由半透改**不透明 `--surface`**(加载完成前必须完全遮盖已挂载主界面);vibrancy
  材质缺省定稿 `hud`(sidebar 实测回写)。(→ §15.10/§15.12)
- **07-18** caret 光标:日间定品牌红 `#DF0C27`、当晚被用户覆盖定稿为蓝 `#417CDD`
  (与 focus ring 同值,双端一致);历史文档中「caret 品牌红」表述一律作废。(→ §15.11)
- **07-18** vibrancy 体系定稿:透壁纸三重管线经实机 A/B 实证(窗口创建期设透明底
  + 根容器让路 + 禁 CSS backdrop-filter);唯一半透面 token
  `surface-translucent-sidebar`;浅色红渐变层经用户确认设计稿无此元素整层砍除,
  splash 渐变辉光层未实现入 backlog。同日发布双端换肤定稿规则(§15.13)。(→ §15.12/§15.13)
- **07-17** E1D 红色体系重构(用户批准):常规主操作弃品牌红改反相中性四态
  (light `#3C3F43`/`#FCFCFC`,hover `#2E3237`,pressed `#25282C`;dark `#EEEEEE`/
  `#252222`,hover `#E2E2E2`,pressed `#D4D4D4`)。B 类改中性 11 项:
  `accent-cta-bg`/`-pure`/`-emphasis`/`-soft`/`-hover`、`update-btn-border`/`-text`、
  `confirm-btn-primary`、`perm-allow-btn`、`primary`、`settings-btn-primary`(alias)、
  `accent-pure-cta-fg`/`settings-btn-primary-text`(中性字)。C 类逐项裁决:confirm
  普通中性(danger 另设)/ perm-allow 中性+警示橙 chip / primary 中性 /
  sidebar-item-active 当时 light 红胶囊、dark 深红(07-20 撤红,见上)/
  migration-bar-fill 保留红(07-19 退役)/ drop-overlay 保留红 10%(07-19 撤红)/
  brand-login-cta 不动。send-btn 族六 token 纳入 CINDY override 值表 + disabled 灰
  `#444242`/`#585555`;侧栏颜色层级整改(正文/二级暗灰/选中胶囊/running 橙,
  详见 §15.10 现行文)。三份新 map(`NEUTRAL_PRIMARY_EXPECTED_BY_ID`/
  `NEUTRAL_PRIMARY_FOREGROUND_BY_ID` + `RED_EXCEPTION_ALLOWED_IDS`)取代旧
  `BRAND_RED_*`;D2T ⑤/⑦/⑧ 迁移。(→ §15.2/§15.10)
- **07-17** 〔归档〕E1D 前的旧 `BRAND_RED_*` 三份名单原文(cindyDecisionData.ts 中
  保留供 D2T 迁移、迁完删):
  - `BRAND_RED_EXPECTED_BY_ID`(必须等于品牌红/深红):`accent-cta-bg`/
    `accent-cta-bg-pure`/`accent-emphasis`/`confirm-btn-primary-bg`/
    `perm-allow-btn-bg`/`update-btn-border`/`update-btn-text`(均 `#DF0C27`);
    `primary`(HSL,RGB 归一等价品牌红)。
  - `BRAND_RED_ALLOWED_IDS`(允许含红全集 = EXPECTED ∪ 派生):上述 +
    `accent-soft`/`accent-hover`/`confirm-btn-primary-hover`/
    `settings-btn-primary-bg`/`-border`/`-hover-bg`。
  - `CTA_FOREGROUND_WHITE_IDS`(红底白前景):`accent-pure-cta-fg`/
    `confirm-btn-primary-text`/`perm-allow-btn-text`/`primary-foreground`/
    `settings-btn-primary-text`。
- **07-17** `status-badge-fg` 拆分推导:橙徽章此前借用 `accent-pure-cta-fg` 白字,
  `#FFFFFF`×旧橙 `#FF6600`=2.94:1 不达标 → 拆独立 token,default 镜像
  `accent-pure-cta-fg`(9 主题零变化),CINDY 两模式 override `#1F1F1F`
  (×新橙 `#EA6B17`=5.19:1 ≥4.5,用户亲批;不达 4.5 则加深 `#000000`);覆盖数组
  115→116;消费点迁移见 §15.8 现行文。(→ §15.8)
- **07-17** hljs 语法高亮双门槛 D 裁决全推导:hljs 属辅助性视觉编码,对齐
  selection/边界 3:1 口径(语法色 ≥3:1、正文 ≥4.5:1)。light 三项 <4.5 但 ≥3
  (keyword 4.31 / built_in 3.29 / name 4.36)判 default 同源折损不整改,逐项落
  豁免档;dark `.hljs-section` `#1f6feb`×`#312F2F`=2.87 <3 补
  `[data-theme="cindy-dark"]` 提亮 `#2573ec`(H212 S84% L52→53.5%,=3.00);
  `.hljs-punctuation`/`.hljs-tag` github-dark 无显式色,继承 text `#c9d1d9`
  (8.62 达标),防御性补显式覆盖。落档 `cindyCodeBlockContrast.test.ts`。(→ §15.4)
- **07-16** U2 裁决:二级信息色 (b) 忠于 Figma 原值,接受可读性折损(实测
  × surface 2.32/2.92:1 等,均低于 AA 4.5:1),作为记录在案的显式偏离;
  `#686B72` 加深方案证伪仅存档。(→ §15.5)
- **〔勘误注记〕`brand-login-*` 已退役**:`brand-login-bg`/`brand-login-error-border`/
  `brand-login-error-text`(E1D A 类「保留红」)已随 wave4 登录白底改版退役——
  `colors.ts` 无注册,仅存于 `cindyDecisionData.ts` 红例外白名单字符串(白名单语义
  是"允许存在",token 不存在时无害);现行品牌红唯一出口为 `--login-brand-accent`
  (§16.1)。

## 2026-06 · Spec / Token Gaps 勘误(原 DESIGN.md §13 全文归档)

> §12 结构化重写过程中暴露的设计系统欠债。下列"现状"均已 grep 源码核实(以源码
> 为准),非臆测。四条均已解决,结论已并入 §2 / §4 / §5 / §10。

- [x] **G1 — 白底次按钮文字 `#404040`「Button Text Dark」是文档漂移,非真 token**(已解决 2026-06)
  现状:§2 / §4 称其"专用于白底按钮文字",但全仓库只有 `features/maker-experimental/MakerExperimentalView.tsx`(实验视图,裸 hardcode)出现 #404040,**无任何真实次按钮**用它做文字色;§10 也无对应 token。
  处理:§2 标废弃、§4 White Pill 文字改引 `--text-primary`(#262626)。未动 token,纯文档。

- [x] **G2 — 次按钮边框 `#d4d4d4`「Border Light」同为漂移**(已解决 2026-06)
  现状:§4 称白底按钮边框 `1px solid #d4d4d4`,但无真实组件这么用;#d4d4d4 的线上出现要么在实验视图(裸 hardcode),要么是**暗色主文字**(`--text-primary` dark = #d4d4d4,如 SchedulerPage CTA 注释),与"边框"无关。真边框 token 是 `--border-default`(#d7d7d4)。
  处理:§2 标废弃、§4 White Pill 边框改引 `--border-default`(#d7d7d4)。纯文档。

- [x] **G3 — placeholder token 碎片化 + 取值自相矛盾(真欠债)**(已解决 2026-06)
  现状:4 个 per-surface alias 无统一 slot,且取值打架——`--settings-input-placeholder` = #c4c4c4(§4 认证的"淡到读着像空"),但 `--chat-input-placeholder` = `var(--text-tertiary)` = **#a3a3a3(Silver)**,而 §4 白纸黑字说 Silver **太显眼、读着像已填、不可做 placeholder**。即聊天输入框 placeholder 实际违反了我们自己的 §4 规范。
  处理:`colors.ts` 新增语义 slot `--text-placeholder`(#c4c4c4 / #525252),4 个 alias(chat/ask/settings/plan-action-fb)default 收口为 `var(--text-placeholder)`;7 套非默认主题原 `settings-input-placeholder` override 就地改名为 `text-placeholder`(沿用原常量,避免回退,符合第 10 节对每套主题的 override 评估)。默认主题下 chat placeholder 由 #a3a3a3 修正为 #c4c4c4。2 套亮色主题(atom-one-light / solarized-light)的 `text-placeholder` 进一步从 tertiary 改用各自 **disabled 档**(更淡)——亮色背景下 tertiary≈2.6:1 命中 §4 禁用 Silver 的对比度,placeholder 须更淡才读着像空(2026-06 review 反馈)。**本地/复制主题兼容**:slot 引入前创建的本地主题快照只冻结了旧 per-surface placeholder key、无 `text-placeholder`,加载期 `mapWireTheme` 经 `local-themes-normalize.ts` 归一化——缺 `text-placeholder` 时从旧 `settings-input-placeholder`(或任一 per-surface 值)播种并丢弃 4 个旧 per-surface override,使四个输入面统一走新 slot(不改写盘上 JSON、幂等;2026-06 review 反馈)。

- [x] **G4 — `--radius`(8px)与容器圆角同名不同义(已解决 2026-06)**
  现状:`--radius` 实为 `0.5rem`(8px,shadcn 原语用);容器 12px 圆角实际靠 Tailwind `rounded-xl` 直接量实现。
  处理:**圆角体系正式从"二元"改为"三档"**(8px 内层控件 / 12px 容器 / 9999px pill,见 §5 + §7 + §1)。8px 这一档窄范围限定多行输入框、下拉 / 菜单选中行、段内小单元,实现为 `rounded-lg`;shadcn `--radius`(8px)与这个内层档数值相同但语义独立(原语专用),容器仍走 `rounded-xl`(12px)。**本次纯文档,未动 token**。是否进一步 token 化为 `--radius-inner`(8px)/ `--radius-container`(12px)/ `--radius-pill`(9999px),收益偏低、**暂缓**,要做走第 10 节的新增 token 流程。

## Backlog(已知、刻意搁置)

- [x] **MakerExperimentalView.tsx 裸 hardcode hex 清理**(已解决 2026-08-31)
  现状:诊断页通篇裸 hardcode 暗色 hex(页面文字、卡片、输入框、按钮、事件流等),
  违反 DESIGN.md 第 10 节 token 规则;路由生产包按 URL 可达,Light 主题下不可读。
  处理:全量改成语义 token(text-primary / text-secondary / text-tertiary /
  surface-elevated / border-default / accent-cta-bg / accent-pure-cta-fg /
  error-flat / surface-chip / surface-chip-alt),
  双模式由 token 体系自动覆盖;新增源契约守卫 `makerExperimentalThemeContract.test.ts`
  锁「零裸色 + token 已注册 + light/dark 双槽位」。
  合并范围(与 PR 3 同一「renderer 硬编码颜色清理」):CCAgentSessionView handoff pill
  两处裸灰文字色改 text-muted-foreground;context 环阈值红/橙改 error-flat /
  warning-fg 语义 token,双模式由 token 体系覆盖。
  review 修订(PR 3686 auto-review P1):事件流标题从 warning-accent 改为
  text-secondary——11px 小字在 Light 白色 surface-elevated 上对比度不足,且
  warning-accent 语义限定运行/警告状态表面,普通诊断事件标题不在其列。
- R2 §4.3 Project_List 五点差异(2026-07-17 lead 裁决本轮不做,出处为设计阶段工作文件 `2026-07-17-r2-ui-specs.md` §4.3,不入仓库):① Project_List 三态拆分(active-task-pill / project-card / flat-list-row 不共用 `sidebar-item-active`);② 项目 header / list card 选中应中性底(`#312F2F`/`#F6F6F6`,非 `#DF0C27` 大红);③ 去 Project_List 选中组 `focus-ring-soft` 蓝 ring,改 card stroke `#DCDFE3`/`#434343`;④ 小箭头 `#A61629` 强调(非整行红底);⑤ 本轮收敛不扩战线,后续另开。
- splash 渐变辉光层未实现(2026-07-18 backlog,待用户表态)。

## 2026-09-11 DS-8 内置主题依据迁移

本条只迁移既有依据，不批准改色。摘录自接管前 `4f03ea9a7b5f6425e517acd91071df6d397c6079` 的
`apps/desktop/src/renderer/themes/builtin/*.ts`；原行尾 Token 说明继续随 DTCG `$description` 生成，
以下跨 Token、分组和否决式决定保存在生成区外。现行规则以 `DESIGN.md §4/§10/§15` 为准，
数值仍仅编辑 `packages/design-tokens/src/{reference,themes}`；兼容预期见
`builtinThemesFreeze.test.ts` 与 `cindyThemes.test.ts`。旧常量名只用于解释历史角色，不能恢复为第二数值源。

### atom-one-light

> CREATE AGENT 卡片 / 顶部 pill / 分段开关 + composer pill(#607):
> 卡片底与 surface 同值收敛(模板惯例),icon 圆底用 CHIP,send 走 tier1 反相 CTA。
> 用 disabled(比 tertiary 更淡)而非 tertiary:亮色背景下 tertiary≈2.6:1,
> 命中 docs/design-rules/cindy-design-system.md §4 禁用 Silver 的对比度,placeholder 需更淡才"读着像空"。

### cindy-dark

菜单行说明对应 model-item-hover，侧栏说明对应 surface-translucent-sidebar。
“色阶改版”与“对侧入表”指 token-decision-table.md §9 及 cindyDecisionData.ts 的双边冻结；
这些是历史分组依据，不授权将原 alias 改成固定色。

> 下拉行 hover/选中底:必须比弹层面板(surface-elevated #312F2F)更亮才可见。
> surface-hover(#2F2D2D)是为"压在页面底 #2A2828 上"调的,比抬起的面板还暗→行高亮隐形。
> 故菜单行专用 token 单独抬亮一档(+12/通道),模型/权限/+ 三个菜单共用它,hover 统一可见。
> 侧栏玻璃: 用户调参 2026-08-11(黑 5 度 85%)
> ── 2026-08 色阶改版新增 override(原走注册表默认值,现按新阶梯定值;决策表 §9)──
> ── 对侧入表锚定: 值 = 本侧此前的注册表解析原值(解析结果不变, 仅为决策表双边冻结)──

### cindy-light

菜单行说明对应 model-item-hover，侧栏说明对应 surface-translucent-sidebar。
“色阶改版”与“对侧入表”指 token-decision-table.md §9 及 cindyDecisionData.ts 的双边冻结；
这些是历史分组依据，不授权将原 alias 改成固定色。

> 下拉行 hover/选中底:surface-hover(#F1F1F1)相对面板(#F8F8F8)只差 7,行高亮几乎看不清。
> 菜单行专用 token 压深一档(-14/通道)使 hover 在面板上清晰,模型/权限/+ 三菜单共用。
> 侧栏面: 独立压暗一档+85% 遮盖(用户调参 2026-08-17, 与深色对齐)
> ── 2026-08 色阶改版新增 override(原走注册表默认值,现按新阶梯定值;决策表 §9)──
> ── 对侧入表锚定: 值 = 本侧此前的注册表解析原值(解析结果不变, 仅为决策表双边冻结)──

### eclipse

> CREATE AGENT 卡片 / 顶部 pill / 分段开关 + composer pill(#607):
> 卡片底与 surface 同值收敛(模板惯例),icon 圆底用 CHIP,send 走 tier1 反相 CTA。

### github-dark

> CREATE AGENT 卡片 / 顶部 pill / 分段开关 + composer pill(#607):
> 卡片底与 surface 同值收敛(模板惯例),icon 圆底用 CHIP,send 走 tier1 反相 CTA。

### material-ocean-hc

> CREATE AGENT 卡片 / 顶部 pill / 分段开关 + composer pill(#607):
> 卡片底与 surface 同值收敛(模板惯例),icon 圆底用 CHIP,send 走 tier1 反相 CTA。

### monokai-pro

> CREATE AGENT 卡片 / 顶部 pill / 分段开关 + composer pill(#607):
> 卡片底与 surface 同值收敛(模板惯例),icon 圆底用 CHIP,send 走 tier1 反相 CTA。

### one-dark-pro

> CREATE AGENT 卡片 / 顶部 pill / 分段开关 + composer pill(#607):
> 卡片底与 surface 同值收敛(模板惯例),icon 圆底用 CHIP,send 走 tier1 反相 CTA。

### solarized-light

旧常量角色：SURFACE_BG → surface（base3），CHIP_BG → surface-chip（base2），
BORDER_BG → border-default，TEXT_PRIMARY/SECONDARY/TERTIARY → 对应 text 槽。
下面的卡片说明对应 create-agent-control-* / create-agent-quick-card-*；placeholder 对应 text-placeholder。

> base3
> ELEVATED (Card 层) 与 Chip 同色 = base2。Solarized 官方只有两档色板,
> docs/design-rules/cindy-design-system.md §2.54 也明文承认 Dark Mode 里 "Card layer color and chip color
> collapse to the same value — both represent one step lifted off Surface"
> 这里把同一惯例搬到 light 模式:Card 比 Surface 略深一档 (94% → 88% L,
> 差 6%) 产生"下沉式抬起"视觉,与 macOS 浅色模式 input 类似。
> base2 — Card / Chip / Hover / sidebar-active 同源
> base2 加深,1px 分界
> 中性灰,正文,刻意比 default-light 淡
> label / desc
> meta / 弱化
> CREATE AGENT 快速开始卡片 / 顶部 pill / 分段开关(#607):
> 卡片用 base2(CHIP)下沉式抬起,与 chat-input 同层;边框/文字走 tier1 同源常量。
> hover 必须提亮到 base3(SURFACE):CHIP 与 HOVER 在本主题同值,沿用 HOVER 会让
> 卡片 default/hover 同色、icon 圆底与卡片同色(codex P1 3671116833)。
> icon 圆底 resting 提到 base3(SURFACE) 与 base2 卡片区分;hover 时卡片升到
> base3、圆底由模板规则落回 base2(CHIP),两态均可分(codex P1 3671457570)。
> send 不用 accent(green) 底:共享 send token 还渲染 10-12px 文本
> (VoiceInputOverlay / SessionHandoffCard),白字仅
> 3.20:1,不达 DESIGN.md §10 小字 4.5:1;回退 registry 反相中性(codex P1
> 3671457561),故本主题不覆盖 send-btn-*。
> 用 disabled(比 tertiary 更淡)而非 tertiary:亮色背景下 tertiary 偏深,
> 命中 docs/design-rules/cindy-design-system.md §4 禁用 Silver 的对比度,placeholder 需更淡才"读着像空"。

## 2026-09-11 DS-8 默认代码字体依据迁移

接管前 globals.css 已明确：默认代码字体使用系统等宽字体（macOS 的 SF Mono 不以该字体名暴露给网页，实际命中 Menlo；Windows 命中 Consolas），CJK 显式回退 PingFang / 微软雅黑。JetBrains Mono 已降级为可选预设、不再是默认。DS-8 将这条依据保存在 reference/foundations.json 的 app-font-code-default.$description，字体家族、顺序和用户选字体逻辑均不变。DESIGN.md §3 的 JetBrains Mono 排版样本是历史设计样本，不能据此把默认代码字体改回 JetBrains Mono；当前默认来源为该 DTCG token，运行期字体选择仍由原适配器负责。


## 2026-09-16 · Settings placeholder and Cindy Make task list

- 用户指出设置中的 placeholder 看起来与普通文字相同，要求降低其显著程度。CINDY Light/Dark
  的 `text-placeholder` 改为沿用 DESIGN §4 的空输入色阶（Light `#C4C4C4` / Dark `#525252`），
  不再复用三级文字；修改 DTCG 正本并生成内置主题，同时更新独立预期。其它文字色阶不变。
- 用户要求多个未完成制作可容纳、可重新打开，归档可恢复，完成与放弃后清理。Settings 采用
  搜索＋列表／详情双栏，560px 以下改为上下布局；只显示当前选中项详情，列表与详情内容
  分别滚动，底部操作不随长需求滚出。全部表面、边框、文字与焦点使用语义 token，按钮复用
  标准组件。完成、归档和删除的具体合同见 [Cindy Make](../cindy-make-upstream.md)。
- 这是根据用户反馈完成的实现决定，不代表用户已经对最终视觉签字验收。

## 2026-09-11 · DS-9 Desktop 范围与授权呈现

- **决定人：用户/设计师。** 用户将本期余项合为 DS-9（桌面聊天、跨入口、桌面授权）与 DS-10（成熟保护、维护、最终验收），Mobile 以后独立做；内部工序不另编号或拆批。
- 在隔离 Electron 中以真实 PermissionPrompt 制作现状/主次降低/宽松密度对照，可切换默认与 CINDY Light/Dark、窄栏；按钮回调为受控记录，不执行命令。用户分别明确选择“允许一次突出”“保持中性”“沿用当前密度”。
- Desktop Allow once 沿用 perm-allow 局部色为主，其余为次；没有可信风险字段，不从命令名或 autoReviewUnavailable 推断高风险；保留输入区内的位置、信息顺序与密度。已有胶囊按钮、键帽 4px 决定直接实施，不重投票。授权含义、默认、顺序、快捷键、提交与恢复行为不变，Mobile 对应视觉决定后续独立处理。
- 同批聊天按 DESIGN §5 / §14 复用现有数值链、消息与活动行呈现，补图标 Tip、键盘可见焦点、代码与附件操作一致性；业务状态仍由原组件持有。
- 用户授权交付到本地实现与视觉测试环境，并明确免本地双审；此记录不表示提交、合并或最终人工视觉已验收。实施证据见 `docs/design-evidence/2026-09-11/ds9-desktop-core.md`。

## 2026-09-15 — DS-11 复核收尾，以 Cindy 皮肤效果为准

- 决定人：用户在本次实施指令中授权全部已确认修复、逐项前后审核，并指定 Cindy Light / Dark 效果优先于相冲突的外观描述；不是旧主题兼容或业务权限的豁免。
- 保留：字号公开别名、已裁决标题角色/控件尺寸、历史无单位行高、CINDY/U2 原色与用户局部覆盖。FormField hint 消费 text-secondary-mid，Cindy 两模式默认色与原 hint 相同。
- 修订：标准 Button 固定高度垂直居中；普通确认默认 Cancel；选择即安装的 InstallTargetPicker 初始 Cancel、闲时 Esc/遮罩可关闭、安装忙碌期阻止重复与关闭；MarketCard 标题登记为卡内容内的无框文字入口，焦点指示独立，不改变整卡/管理动作。
- 用量页补 36px 任意日期输入，与图表共用 day 筛选；保留已登记数据标记形状及密度。
- 实施、验证与用户逐项视觉验收分别记录；代码修复和截图自审不记为用户已批准最终结果。

DS-11 补充分类：实际文字或动作换行的 Toast 外框按 §5 内容容器取 12px；短通知仍为 pill。依据同日用户明确要求以 Cindy 实际 UI 效果为先，消除长通知被撑成大椭圆的效果；颜色与默认停留时长不改。最终亮暗截图供用户逐项验收，不把实现裁决写成最终验收通过。

DS-11 帮助文字补验：新增 `form-field-hint`，默认保持 `text-secondary-mid` 运行期 alias，Cindy 原色不变。One Dark Pro 的帮助角色为 #8b909a，Solarized Light 为 #686868，仅修说明文字，不调整原 secondary/tertiary 或用户主题文件。独立冻结预期只添加此 ID 和两项覆盖，不自动刷全部快照。

## 2026-09-17 — Slider 三变体统一

用户要求在一个 PR 中落地 Design Lab v6，并统一调用入口。普通数值 Slider 原先轨道与滑块在
暗色中不易分辨，改成独立中性色 token、无描边浅阴影滑块；hover 放大、按压成为真正药丸形、
左右箭头光标。推理强度是明确例外：保留原彩色圆块的面板描边与外晕，只增加同族交互。
媒体进度条保留细轨道，增加透明点击区、拖动与键盘定位。原生播放器不改。

入口：外观的界面字号/代码字号，压缩阈值 Claude/Pi，Work Louder 键盘亮度；模型配置推理强度；
音频卡、音效卡、插件音频插槽。键盘亮度原使用 Switch token，导致预览曾误用蓝色；现在与
Switch 解耦。插件插槽挂载同一个媒体组件，不再维护单独拖动实现。规范见 DESIGN §15.18。

## 2026-09-18 — Desktop Segmented v8

用户确认将 Design Lab v8 落到 Desktop，全量复用共享 `SegmentedControl`；仅自审和 E2E，不做本地双审。轨道用浅色黑 6% / 暗色黑 25% 透明叠加，选中药丸用低对比描边和两层轻阴影。保留各场景密度、业务回调及独立分离式选项；Mobile / iOS 延后。规范见 DESIGN.md §4 Desktop segmented controls，精确颜色/阴影进入 DTCG。实施与实际验证另见本次证据，不把线上设计预览等同客户端验收。

## 2026-09-30 — 共享下拉菜单：面板、悬停与侧栏菜单统一（#5272）

- **决定人：用户/设计师**（经 Orca lead 转达，Design Lab `#/dropdown-menu` v3–v7 对比后确认）。关键原话：
  「我倾向于选择A，有阴影的」「悬停时字色不变，只变字重；锁住面板宽度，长文字悬停时下拉框不再变宽」
  「危险项悬停底色还是和普通状态的底色一样就好了」「整体都用半透明 + 毛玻璃效果，……如果windows实现不了
  或者性能会变差，那windows下就不用实色」（按上下文应为「用实色」，笔误已确认）。
- **最终规则**（DESIGN §4 Select & Dropdown、§14.4、§15.12）：
  - 面板：12px、`p-1`、登记阴影 `shadow-[shadow:var(--shadow-menu)]`（阴影方案 A）；`--cmd-palette-bg` /
    `--cmd-palette-border` / `--cmd-palette-item-text`。macOS Cindy 主题下为毛玻璃，Windows 一律实色、无模糊。
    `PopoverContent` 仍为不透明 `bg-popover`；Select 面板不改。
  - 文字：14px / `leading-[1.43]`（32px 行），快捷键与分组标题 12px `--cmd-palette-item-meta`，危险项
    `variant="danger"` 用 `--error-fg`。字色悬停前后不变；高亮 / 勾选 / 展开行 400 → 500，行内 Lucide
    图标 1.5 → 2，`--motion-instant`。
  - 悬停：每个面板一块 `--sidebar-item-hover` 高亮，整面板最近行判定、跨分隔线连续滑动；危险行同为灰底。
  - 宽度：行文字与 `truncate` 用零高度 `::after` 预留 500 宽度，面板排版后锁宽。
  - 分隔线：`bg-muted` → `--cmd-palette-border`（与面板描边同色）。
  - 侧栏菜单：`menuStyles.ts` 只保留 `h-8 gap-2`（触发行加 `cursor-pointer`），并入共享高亮；
    `ConversationSearchBox`、`SessionProjectMoveSubmenu`、`MessageActionBar` 的副本改为共享写法，四处手写
    红字删除行改为 `variant="danger"`。
- **试过又撤回**：按分隔线分组淡入淡出（试用时读成「跳一下」）；平时文字 `--text-tertiary`、高亮恢复（浅色下
  对比度偏低）；菜单毛玻璃不透明度 0.94（随平时灰字撤回而不再需要）；危险项淡红底 `--error-bg`（浅色下读作粉红）。
- **关键实测**：无类型的 `shadow-[var(--shadow-menu)]` 被 Tailwind 当成阴影颜色、不产生阴影；暗色旧悬停色
  `--cmd-palette-item-hover` #1D1D1D 比面板还暗（1.02–1.07:1），新高亮 #2B2B2B / #333333（1.28–1.30:1）；
  分隔线 #1D1D1D → #313131；长文字行变粗曾把面板撑宽 459.89 → 465.69px，锁宽后逐帧不变；主字色浅色
  最差 13.39:1、深色最差 6.57:1。
- **明确不包含**：其余约 68 处 `shadow-[var(--shadow-menu)]`、24 处 `--confirm-shadow` 等无效阴影写法；
  自带逐行底色（含 `focus:bg-[var(--error-bg)]` 的插件页、套餐、iOS 模拟器等）或不走共享高亮的菜单，后续清理
  方向为统一成灰底；Popover 与 Select。
- **危险红字**：保持 `--error-fg`，高亮时不换 `--error-fg-strong`。原话「红字先保持现在的红（B）吧。」浅色灰高亮上
  只有 4.23:1（不透明）/ 4.15:1（毛玻璃），低于 4.5:1（换 `-strong` 为 7.27 / 7.14:1），用户知情后选择保留。
- 以上为 Design Lab 对比与 dev 实例实测，不代表 Windows 实机已验收。

### 2026-10-12: 手机版「我的消息气泡颜色」

用户在 iPhone 试用包上多轮调整后决定先提交手机版,桌面端暂不提交。预设定名为初稿、晨光、灵感、梦境、夜猫、项圈:「心动」是公司名不用;夹在灵感与梦境之间、辨识度不足的青绿色去掉,改为取品牌红色相的「项圈」。系统 ColorPicker 面板过重、大圆盘不好看,改为点选「自定义颜色」后才展开的彩虹色带。自定义色放宽柔化(浅色 30%、深色 18%),深色上限受 7:1 对比度约束。设置预览的描边与内边距按真实气泡(#5787 后的 border、compact 密度)对齐。实现见 DESIGN §2「Personal message bubble colors」。本条记录方案裁决,不代表最终视觉验收。

### 2026-10-26: 截图模式入口移到屏幕顶部

用户验收指出底部工具栏过密，要求将截图、滚动截图、区域录制、GIF 和 Cindy 放到屏幕顶部；底部保留标注和输出，滚动／录制框选后由开始按钮启动。用户随后明确“长截图改为滚动截图”“采集的单独工具栏也不要”。滚动过程中沿用原全屏截图浮层，选区内透明并把滚轮交给原窗口；选区外显示拼接缩略图与编辑、保存、取消、完成图标，自动滚动／停止滚动按钮贴近选区。支持手动向上和向下拼接，已截内容不重复追加；完成直接复制并关闭，编辑回原标注器，不增加结果页面。静止和短暂局部重绘不提示接不上，持续丢失重叠时停止自动滚动并保留已截内容。本条为产品方向与实现记录，实机验证以当次验收报告为准。

双屏补验确认：顶部模式条只显示在鼠标当前操作的屏幕，鼠标跨屏后转移；非当前屏幕不常驻重复的工具栏和操作提示。

顶部栏拖动补验确认：左侧独立手柄左右拖动，纵向保持在顶部；两端限制在当前屏幕内。拖动不切换模式、不触发选区，本次截图内保留各屏的位置，新截图恢复居中。

滚动预览补充裁决（2026-10-26）：用户指出窄缩略卡片与期望体验不同。预览优先使用选区旁可用空间，随选区宽度扩展、最大宽度 640 DIP，随内容增高至屏幕可用高度；图片按宽度保持比例，超高后在预览内滚动，不再随整图长度继续缩小。新增长图向下／向上扩展时分别跟随尾部／头部，停止增长时可滚轮回看。

### 2026-10-29: 逐模型自动压缩阈值改回 50–95 的 1% 粒度

用户复核 2026-10-27 的「统一上下文圆环与模型压缩设置」方案后指出：模型详情高级区的自动压缩
只给了 50/60/70/80/85/90 六档，不能像旧版全局滑杆那样在 50–95 之间按 1% 连续调节。裁决：
逐模型设置（供应商连接 + 规范模型 ID，三个引擎共用）保留不变，比例区间放回 50–95，
UI 从下拉改为滑杆：整段区间、1% 一档，拖动只做预览、松手才落盘，未改动的模型仍按默认 90%。
「恢复默认」沿用共享的还原按钮，未自定义时显示为禁用占位；该按钮的无障碍名带
「自动压缩」前缀，避免与同一抽屉里的窗口上限还原按钮同名。
比例等于默认值 90 等同恢复默认：存储层不落这一条覆盖，界面也就不会把 90 标成
「已自定义」（用户 2026-10-29 实测指出拖回 90 仍显示已自定义）。区间常量收在
`shared/modelContextLimit.ts`，主进程存储与 IPC 校验共用同一口径。
拖动只预览、松手才落盘；取消手势由共享 Slider 显式报告（消费者没法靠数值巧合
分清「取消回放」与「正常调到同一个值」），取消即丢弃预览、界面跟住落盘值；
预览在策略变化时也跟住落盘值，但属于
还没发送的尾部提交或在途写入的预览留住，界面显示值永远等于主进程保存的值；尾部提交
绑定提交时的账号代次，账号已切换直接作废，换模型与卸载也会作废还没发送的提交。
写入节奏：距上次写入超过 300ms 的提交立刻落盘
（拖拽只有一次提交，不让人等窗口），窗口内的连续提交（键盘连按）合并成窗口末尾的
一次写入 —— 一次按键风暴只多落一次盘、只多刷一次运行期。
本条为产品与实现记录，实机视觉验收以当次 dev 验收为准。
### 2026-10-31 — 收起伙伴头像小于展开头像

用户纠正收起头像比展开更大的倒挂：Desktop / iOS / Android 收起头像从 48 缩为 36，展开保持 44；点击热区独立保留至少 48，头像周围 6 的余量容纳右下角状态点；选中样式沿用独立的 56 底板，不随头像缩放。组合头像、+N 与新增圆形入口同步缩小，状态语义不变。当前规格见 `DESIGN.md §5`。

## 2026-11-01：伙伴内部通讯恢复单行入口

用户要求恢复可点击的单行收发痕迹，并避免内部伙伴工作制造用户未读。
撤回 2026-10-15 的 B2B 摘要卡呈现，恢复原小型单行入口及完整只读往来页；后台任务卡、群聊和工作台不变。
内部普通答复恢复静默，同时保留交接授权与审批/提问/错误通道；当前规范见 DESIGN.md「伙伴内部通讯入口」。

## 2026-11-03 · 供应商弹窗折叠标题对齐（#8599）

用户选择并验收「A · 轻量缩进」：手动添加模型对齐高级连接设置，采用左侧箭头的无边框标题，两节纵向排列；手动表单展开后缩进。替代手动添加模型原有的整行描边按钮。仅登记这两个折叠入口的静止、悬停、按下与独立键盘焦点表现，不扩展为其他按钮的豁免；业务逻辑不变。现行规范见 `DESIGN.md §4` 的 Provider dialog disclosures，已验收的真实组件深浅截图见 [PR #8599](https://github.com/makecindy/cindy/pull/8599)。

## 2026-11-06 · 远程连接 V2 拓扑（克制模式）

用户在设计稿上多轮调整后确定远程连接 V2 页面的拓扑形态：这台电脑在中间，其它设备按「怎么连」分到左右两列，线全部用曲线（先拐到那一行再直走），经中转的设备中途经过中转站图块，直走段中间贴往返延迟。状态用线框图块的颜色表达（在线绿、要处理金、离线红、中转站蓝、未建链灰），描边与图标带透明度、悬停实色；用户要求去掉顶部的「XX 连得最好」标题句和下方的设计说明，顶部只留一行数字。多台设备时一组超过六台对半分、离线折成一行、九台起进入紧凑模式并显示组名。试过又撤回：同心圆距离图（用户认为看不出谁连谁、直连还是中转）、单侧从左到右的树（用户要求两侧都用起来）、直角折线、实心状态点（像提示）。不做立体盘面、自转与粒子拖尾，`docs/agent-net-plan.md` §9 的「酷炫」效果按「克制」模式落地，不需要动效例外。开关「新版连接」按设备保存、默认关，关闭时页面与原来完全一致。现行规范见 `DESIGN.md §2`「Remote connection V2 topology status colors」与 `§4`「Remote connection V2 topology」。本条记录方案裁决与 `pnpm ui:check` 场景截图，不代表实机已验收。

## 2026-11-03：设备卡权限改为「我可以 / 它可以」胶囊

用户评价「远程连接 → 我的设备」每台设备叠四个开关「越来越差」，在 A 列表+详情、B 胶囊、C 矩阵中选 B；随后指出第一版 B 仍留一个蓝色开关、且「我控制它、它控制我」应是两行。定稿：按方向分两行，四项全用同一种胶囊，本 PR 先落现有的两项（控制它 / 控制本机），模型 key 同步与模型共享随各自功能加入「它可以」行。本机总开关仍是 Switch。当前规范见 DESIGN.md「Device access pills」。

## 2026-11-04 · 手机群聊点名与 PC 对齐

用户明确要求点名身份信息和 `@` 样式对齐 PC。移动端身份卡第一行复用成员显示名规则：他人的伙伴带主人后缀，自有伙伴和人类成员不新增后缀。已发送正文点名采用对应 CINDY 主题 `msg-link` 的专用 `groupMentionText`，仅着色，不添加下划线、底色或额外字重；作者的 Markdown 强调保留。广播及歧义点名保留高亮但不猜个人身份。已选定的原生锚定 Popover 与原生局部选字继续保留；不扩展为普通消息链接改色。

## 2026-11-06 · 远程连接 V2 拓扑去色、系统图标与消息流动

用户看过当天的「克制模式」后提出三处调整：系统类型改用图标；按延迟排序会让界面跟着延迟刷新一直变，不需要；图标颜色太花，换成没有颜色的设计；并要求在操作某台机器工作时，线上能看到消息在流动。落地：图块改为 `--surface-chip` 方块里的单色系统标志（Apple / Windows / Linux / Android，按光学大小对齐），全图只有灰阶，唯一的颜色是「要处理」原因那行字；组内只按名字排，往返刷新不挪位置；device-link 记录每条链路最近一次业务收发的时刻，页面每 2 秒读一次，最近几秒真有消息时线上跑小胶囊（发出往外、收到往回），闲着的线静止，减弱动效时只加深线并写「收发中」。同时把中转站挪近中间、扇出按距离加宽拐弯，延迟标签改为贴着图块对齐成一列，中转站的名字和往返挪到小圆点旁边；悬停或打开一台设备时只描出它的整条路径。被取代：同日登记的绿 / 金 / 红 / 蓝状态色与绿 / 金延迟色、按延迟排序、行副标题里的「系统 · 路径」、「不画流量」的克制口径。现行规范见 `DESIGN.md §2`「Remote connection V2 topology: grayscale with one warning line」、`§4`「Remote connection V2 topology」与 `§14.4`「Remote connection message packets」。本条记录 `pnpm ui:check` 场景截图（流量为场景值），不代表实机已验收。

## 2026-11-06 · 远程连接 V2 拓扑：区分手机与电脑、消息流动加颜色和节奏

用户看过灰阶版后提出两点：只看系统标志分不出手机和电脑（尤其 iPhone 和 Mac 都是 Apple 标志）；消息流动太素，要有颜色，要有「duang duang duang」的感觉。落地：手机改成带「灵动岛」短条的竖窄条图块，电脑仍是方块；在用的线、消息包、撞上时的涟漪和「收发中」统一用一种「在用」色 `--status-info`，静止时仍是灰阶。消息包改成带拖尾的彗星，所有线共用 1 秒一拍并对齐同一时钟：本机发出的消息越飞越快撞上对端，对端图块鼓起回弹并扩散涟漪；对端发来的消息由对端图块先缩一下弹出，落到这台电脑时圆盘外扩散涟漪。图块拆成「外层管定位、里层管弹跳」，弹跳不会带着图块移位。被取代：同日灰阶版里白色小胶囊匀速流动与「在用的线只加深不上色」。现行规范见 `DESIGN.md §2`「Remote connection V2 topology: grayscale at rest, one live hue in motion」、`§4`「Remote connection V2 topology」与 `§14.4`「Remote connection message packets」。截图来自 `pnpm ui:check` 场景（流量为场景值），不代表实机已验收。

## 2026-11-06 · 远程连接 V2 拓扑：只用绿、蓝、红，不用黄

用户确定拓扑页的颜色只用三种：绿色表示连接正常，蓝色表示正在收发消息，红色表示出错或需要处理；不用黄色（用户认为黄色不好看）。落地：已建好的连接线（直连、经中转、中间到中转站那一段）静止时是绿色细线；正在收发时整条线连同彗星、涟漪和「收发中」换成蓝色；「要处理」的原因文字和它的点线由金色改为红色；卡片上方与中转的连接状态在线为绿、出问题为红。图块、文字、未建链与离线仍是灰阶。被取代：同日「静止时全灰、只有要处理用金色」的配色。现行规范见 `DESIGN.md §2`「Remote connection V2 topology: green, blue and red only — no yellow」。同时给 `ui:preview` 加了 `--motion`，人工预览时可以看到真实动效；检查与截图仍按减弱动效渲染。

同日追加：用户反馈颜色「太灰」——彩色线叠了透明度、又只有 1.25px。改为彩色线一律不透明并加粗（绿 1.5px、蓝与红 2px），这台电脑外的细环在线时为绿、中转站小圆点为绿，正在收发的设备图块描边与图标为蓝、要处理的为红；普通设备图块仍保持中性。

## 2026-11-06 · 远程连接 V2 拓扑：消息流动改成水管里的圆点

用户看过彗星版后认为「有点丑」，要求改成圆点像水管里的水那样流动。落地：去掉彗星、图块鼓起回弹和涟漪；正在收发的线画成一根半透明的蓝色管子，一排等距的小圆点在管子里匀速流动，从线头冒出、在线尾没入，所有线一样快。发出的往设备流、收到的往这台电脑流；两个方向都有时两列圆点各靠自己前进方向的右侧，管子相应加宽。减弱动效或超过八条在用的线时，不画圆点，线仍是实心蓝线。被取代：同日的 1 秒一拍、越飞越快的彗星、鼓起 / 缩一下的弹跳和涟漪，以及彗星拖尾的渐变例外。现行规范见 `DESIGN.md §2`「Remote connection V2 topology: green, blue and red only — no yellow」与 `§14.4`「Remote connection message packets」。截图来自 `pnpm ui:check` 场景（流量为场景值），不代表实机已验收。

## 2026-11-07 · 远程连接 V2 拓扑：照 hhh 蓝图做消息流动和状态切换

用户看过「水管里的圆点」后仍认为不好看，指定参考 hhh 项目会话流程图（「蓝图」，`hhh-friend` 的 flow-board）的状态转换动效。参考其做法落地：平时克制、有事才亮。在用的线回到 2px 实心蓝线，线上一排卡片底色的小点每秒 16px 慢慢流；每来一条新消息（两次快照之间最近一次收发的时刻往后挪了），一颗带光晕和光尾的光点沿线走一趟，先加速后减速，到站时那一点散开一圈细涟漪，收到的图块或这台电脑亮一下；一来一回都有时先走发出的、到站后再走回来的；经中转的设备，光点从这台电脑穿过中转站一路走到设备。状态切换不再跳变：线的颜色、粗细、透明度，图块的描边、图标和光晕，以及中间的细环都淡过去；设备名下面那行字换了时淡入并上浮。正在收发的图块外面加一圈同色柔光。被取代：同日的半透明蓝色管子、管子里的匀速圆点和一来一回分两道；以及「SVG 线悬停不做过渡」。hhh 蓝图里的四种状态色、卡片形变与镜头弹簧没有搬过来，本页仍只用绿、蓝、红。同日追加：用户反馈光点走得太快，一趟由按路长每 px 1.2ms（0.3–0.9 秒）放慢到每 px 3ms，同一条线上的光点没走完时不叠着再发；随后要求匀速移动，光点改为全程同一速度（不再先加速后减速），所有线一样快，不再按 0.9–1.8 秒的上下限卡时长；线上小点的速度不变。用户在真机上看过后又要求再慢一倍（每 px 6ms，约每秒 167px），并指出打开页面时中间那台电脑会滑一下：打开时先按默认宽度排、量到宽度和数据回来后重排，位置过渡已经开着。改为打开时直接落到最终位置，设备目录和第一份链路快照到齐后再等 0.6 秒（最多 2 秒）才打开位置过渡和消息动效。现行规范见 `DESIGN.md §2`、`§4`「Remote connection V2 topology」与 `§14.4`「Remote connection message packets」。截图来自 `pnpm ui:check` 场景（流量为场景值），不代表实机已验收。

## 2026-11-07 · 远程连接 V2：去掉设备列表，管理搬进拓扑卡片

用户问拓扑上线后下面的设备列表是否冗余。对照后结论是：状态信息重复，但改名、删除和两个方向的控制开关只在列表里。用户拍板去掉列表，把改名、删除和开关都搬进拓扑卡片。落地：设备卡加上就地改名、「我可以控制它」「它可以控制这台电脑」两个开关和「从账号移除」（确认后删除），开关规则沿用旧版列表；中间这台电脑的卡加上改名、连接问题与待机说明，原本本机卡上的「允许远程桌面」设置也搬进来（总开关打开时显示）；刷新挪到统计数字那一行；离线设备多、旧开发版重复时可用「移除全部离线设备…」一次清掉，只汇总提示一次。消息上的设备标签、侧栏入口和设置搜索等原来跳到列表的深链，改为直接打开那台设备的卡片（离线折叠时先展开）。旧版页面（关掉「新版连接」）的「我的设备」列表不变。被取代：同日 `DESIGN.md §4` 里卡片上的「管理设备…」与拓扑下方可折叠的「设备列表」。现行规范见 `DESIGN.md §4`「Remote connection V2 topology」。截图来自 `pnpm ui:check` 场景，写操作在场景里被拦截，不代表实机已验收。

## 2026-11-07 · 远程连接 V2 拓扑：只用绿和红，有消息时绿线变成流动虚线

用户在真机上看过光点版后认为不需要圆形的移动动画，也不需要用蓝色表示第二种状态：连着就是绿色实线，有消息时同一条绿线变成朝消息方向流动的绿色虚线。落地：去掉光点、光晕、光尾、到站涟漪和图块亮一下；在用的线是 2px 绿线，上面一排卡片底色的空隙以每秒 16px 朝消息方向匀速走（发出 / 收发中往设备，接收中往这台电脑），中转站那一段一起流；正在收发的图块描边、图标、柔光和「收发中」都改为绿色。顺手修了一个偏差：空隙绕自身中心旋转，竖直和弯曲的线段上会偏到线旁边（看着像实线），改为绕左上角旋转。被取代：同日的蓝色「在用」色 `--rcv2-live`、按新消息走一趟的光点。同日追加：用户反馈设备名下面那行状态字换的时候会闪一下（新字先完整画出一帧，动画才把它设成透明再淡入）。改为在同一格里交叉淡入淡出：旧字往上淡出、新字晚 60ms 从下方淡入，动画在画出前就开始；整行出现或消失时设备名平滑挪到新位置，不再跳半行。随后用户觉得这个切换又快又晃眼：改为只做透明度、不上下移动，旧字 0.22 秒淡出、新字在它快淡完时再用 0.32 秒淡入，设备名挪位放慢到 0.32 秒；同时行字的方向放宽到 15 秒（另一个方向 15 秒内有过就写「收发中」），一问一答时不再在「发送中 / 收发中」之间来回跳，线上虚线的方向仍按 4 秒。现行规范见 `DESIGN.md §2`「Remote connection V2 topology: green and red only — no blue, no yellow」与 `§14.4`「Remote connection message packets」。截图来自 `pnpm ui:check` 场景（流量为场景值）。

## 2026-11-07 · 远程连接 V2 拓扑：状态只用颜色，忙碌用心动橙

用户看到设备名下面灰色的「忙碌中」后指出：忙碌应该是应用里的心动橙，灰色看着像不能用；随后决定先不要状态文字，只用颜色表达。落地：设备名下面不再写状态字，名字对着图块居中（折叠的离线行仍保留「显示离线设备」这句操作提示）；忙碌的设备在图块右上角显示一个 8px 心动橙 `--warning-accent` 小圆点，带全局的 `session-status-breathing` 呼吸，与侧栏「运行中」同一套，用圆点是为了能和绿色的「在收发」描边同时出现；设备卡片里状态一行的「忙碌中」也用心动橙。绿色（连着 / 在收发）、红色（要处理）不变，灰色只留给离线和未建链。文字状态仍在设备卡片、图块的悬停提示与读屏标签、「需要处理」列表和顶部统计里。被取代：同日设备名下面的状态行及其淡入淡出切换（`SubtitleSwap`）。心动橙的新用法已在 `DESIGN.md §2`「Thinking / Warning Orange」登记，现行规范见同节「Remote connection V2 topology: state by color only」与 `§4`。截图来自 `pnpm ui:check` 场景。

## 2026-11-07 · 远程连接：开关改名 Agent-Net (Beta)，拓扑图只管拓扑，「我的设备」保留

用户看过「去掉设备列表、管理搬进拓扑卡片」后改主意：「我的设备」的配置还是留着，拓扑图管拓扑图；打开开关后才显示拓扑图；开关「新版连接」改名为「Agent-Net (Beta)」，说明写成新版本的 device-link、逐渐迭代中、当前实现了什么。落地：开关打开时在「我的设备」上方多一块拓扑图和「需要处理 / 最近」，关掉就没有这一块；「我的设备」（改名、两个方向的开关、删除、本机总开关与远程桌面设置）、连接线路和 SSH 开不开都一样。拓扑卡片回到只读：设备卡展示连接信息，带「管理设备…」（展开「我的设备」并定位那一行）和「远程桌面」；这台电脑的卡展示与中转的连接、连接问题与待机说明和「管理设备…」，不再放总开关。撤掉：同日搬进卡片的改名、开关、从账号移除，「移除全部离线设备…」，统计行旁的刷新，以及深链直接打开卡片。说明文案在 12 种语言里同步。同日追加：用户进一步明确只要「我的设备」的本机卡片放在最上面、下面就是拓扑，其它设备不需要。开关打开时「我的设备」只留本机卡片（改名、允许控制本机、远程桌面、锁屏控制），不再列出其它设备；设备卡片因此去掉「管理设备…」，这台电脑的卡片上的「管理设备…」定位到本机卡片；设备深链指向其它设备时改为在拓扑里打开它的卡片。开关关闭时页面不变。现行规范见 `DESIGN.md §4`「Remote connection V2 topology」。截图来自 `pnpm ui:check` 场景。

## 2026-11-07 · 远程连接 Agent-Net：去掉「需要处理 / 最近」卡片

用户认为拓扑下面的「需要处理 / 最近」卡片多余：设备有问题已经在拓扑里显示为红色，点开设备就该看到问题；最近活动可以在拓扑右上角放一个图标，点开再看。落地：去掉这张卡片；要处理的设备，卡片里「状态」一行直接用红字写原因（如「对方未允许远程控制」），「路径」只写怎么连；本机总开关没开、连接出问题这两类原先列在里面的事项，分别由上方本机卡片和拓扑右上角的连接状态表达；最近上下线收进统计行右端「已连接」旁的时钟图标，点开是「最近活动」弹出层。Agent-Net 的说明同步改为「……以及最近活动」，不再使用的文案在 12 种语言里一并删除。现行规范见 `DESIGN.md §2`「Remote connection V2 topology: state by color only」与 `§4`「Remote connection V2 topology」。截图来自 `pnpm ui:check` 场景。

## 2026-11-07 · 远程连接 Agent-Net 拓扑：连着是绿、有消息是蓝

用户看过「只用绿和红」版后改为：有消息时是蓝色的流动线、电脑图块也是蓝色；没有消息但能连上时是绿色实线、图块也是绿色。落地：恢复蓝色「在用」色 `--rcv2-live` = `--status-info`，只用于有消息在走的线（2px 蓝色流动虚线）和那台设备的图块（描边、图标、柔光）；直连和经中转的设备平时图块描边与图标为绿，与绿色实线一致；忙碌心动橙圆点、要处理红色、离线与未建链灰色不变。被取代：同日「有消息时仍是绿色虚线、没有第二种颜色」和「普通设备图块保持中性」。现行规范见 `DESIGN.md §2`「Remote connection V2 topology」与 `§14.4`「Remote connection message packets」。截图来自 `pnpm ui:check` 场景。

## 2026-11-07 · 插件标记只表达用户选择

用户反馈调用过飞书后，后续普通消息也出现「XD Feishu 调用中」，像是一直由插件接管。用户同意修复，并明确不要增加上下文控制。

- 普通用户消息不因 AI 后续调用插件而追加标记；历史提及不再升级为调用卡。
- 显式插件指令保留名称、静态标记与展开详情，仅显示已选择。
- 调用进度沿用工作过程中的真实工具步骤，结果返回即结束，不跟随整轮 AI 状态。
- 移除旧的按轮次反向关联和召唤结束动画，不改提示词、上下文、调用路由或设置。

实现：桌面 `GhostSummonCard.tsx`、`UserMessage.tsx`、`MessageStream.tsx` 与手机 `MessageRenderer.tsx`；现行规则见 `DESIGN.md` §14.4。

## 2026-11-07 · 阴影、渐变与失效写法收口

用户裁决：跳转胶囊、Tooltip、查找栏等浮层统一走 `--shadow-menu`；边缘渐隐登记为功能性例外；模型和权限面板跟随 §4 带阴影；Cindy 的分段控件与侧栏选中态登记为实色例外，`create-agent` 按下加深到 8%。看过对比图后，用户决定音频封面保留渐变并登记为例外，伙伴消息保留「已发消息给 X／消息来自 X」，规范改为与界面一致。

全量扫描后同类处理：无类型 `shadow-[var(--x)]` 从不产生阴影，浮层改为有类型写法，页内元素删掉；HSL 三元组直接当颜色的写法修正；本地悬停低于 Button 变体优先级的写法修正。PDF 页面、WorkLouder 摇杆帽和 `ThemeBrandLockup` 图标保留阴影并登记为例外。`designEffectsDiscipline.test.ts` 防止这些问题复发。

## 2026-11-07 · 设置分区和行进入组件库

此前有三套写法：群设置抽屉的 `ChatGroupSettingsRows`、手柄页各自复制的局部组件、设置页的 `settingsRowClasses` 类名。提升为 `components/ui/settings-rows.tsx`，行名称按用户裁决统一 13px/500（群设置原为 14px）。局部副本已删除；其余设置页仍用类名，按页面分批迁移。

用户确认 13px 符合 §4 后，同时把窄抽屉登记为例外：群设置抽屉保留 13px 次要色组名和 48px 行高，不套用设置页的 16px 组名与 `py-4`，行名称仍是 13px/500。

## 2026-11-08 · 设置页全部迁到设置行组件

剩下 17 个直接用 `settingsRowClasses` 类名的设置页迁到 `SettingsSection`、`SettingsCard`、`SettingsRow`，`settingsRowClasses.ts` 删除。迁移时补了几处组件此前没覆盖的约定：设置页分区标题是 `h2`、标题到卡片 14px（与其余设置页一致，抽屉仍是 8px），组名下一行说明用 `description`；滑块、字体选择这类不是「名称 + 控件」的内容用 `SettingsBlock`；原来同一卡片里靠「不画分割线」表示一组的行（应用连接和它的开关），改为一组一张卡片。组件原本沿用群设置抽屉的行距（名称行高 1.38、与说明间隔 2px），迁过来的设置行会矮约 3px；§4 此前没写行高。用户裁决设置页沿用原来的节奏：名称行高 1.5、说明 1.4、间隔 4px，分割线和手写卡片里一样占 1px 高度，与没用组件的手写设置行一致，迁移前后行高不变；抽屉维持紧凑行距。

实现：`components/ui/settings-rows.tsx` 与各设置页；现行规则见 `DESIGN.md` §4 Desktop settings rows。

## 2026-11-08 · 手写设置区块迁到组件，设置页面标题统一 20px

一直手写的设置区块（语音输入、存储、关于、帮助、自动操作、记忆、小技巧、辅助模型、视觉桥、上下文压缩、供应商共享等）迁到 `SettingsSection` / `SettingsCard` / `SettingsRow` / `SettingsBlock`。只迁「组名 + 卡片 + 设置行」结构；对话框、模型和供应商列表、图表、键位图、连接向导这类不是设置行的内容保持原样。手写卡片的 20px 内边距、14px 标题、全宽分割线等走样统一到 §4 的数值。

迁移后有自己页面标题的设置页里，分组标题变成 16px，和 16px 的页面标题一样大，同一页还混着 13px 的手写小标题。用户裁决：设置页的页面标题统一 20px（沿用外观页先例），页内分组一律 16px 组名，不再用更小的页内小标题。组件新增 `variant="page"` 和 `SETTINGS_PAGE_TITLE_CLASS`。

实现：`components/ui/settings-rows.tsx` 与各设置页；现行规则见 `DESIGN.md` §4 Desktop settings rows。

## 2026-11-08 · 页面标题区与「名称在上、控件在下」的间距统一

用户检查开发版时指出模型供应商、IM 机器人、工具、自动操作的标题仍偏小，并要求统一卡片里小标题和下面内容的间距。核查后：页面标题到第一块内容的间距有 14、16、18、24、32px 五种，说明文字有 12px 和 13px 两种；卡片里名称与下方宽控件的间距有 6、8、12、14、16px，有的中间还画了分割线。

统一为：所有设置标签页和子页面（含配件、手柄页）用 `SettingsPageHeader` / `SettingsSection variant="page"`，标题 20px、说明 13px、到第一块内容 24px，子页面返回按钮放在标题前；通用页没有页面标题，插件页保留自己的插件管理头部。名称在上、宽控件在下的一项设置用 `SettingsField`，名称到控件 12px，中间不画分割线。

实现：`components/ui/settings-rows.tsx` 与各设置页；现行规则见 `DESIGN.md` §4 Desktop settings rows。

## 2026-11-08 · 设置页内的分区间距

页面标题统一后，页内相邻分区的距离出现三种：通用、外观 36px，用 `variant="page"` 的页面 24px，个性化、工具页叠加外层 18px 下边距后 42px；没有组名、连着放的卡片之间也被拉到 24px。用户裁决：页面标题到第一块 24px，分区之间 36px，同一分区内的卡片和说明 14px，与通用、外观已定稿的节奏一致；连着的无标题卡片算一个分区。`SettingsSection variant="page"` 内置这套间距，自己排版的页面用 `SettingsPageHeader` 加 `SettingsPageScope`（让里面的分区成为 `h3`）。§4 同时列出尚未迁移的已知例外，不再写成「一律」。

实现：`components/ui/settings-rows.tsx` 与各设置页；现行规则见 `DESIGN.md` §4 Desktop settings rows。

## 2026-11-08 · 设置页控件用法统一

检查设置页时发现同一类操作用的控件不一致：要点保存才生效的表单里用了开关，用户会以为已经生效；单选字段有原生下拉、菜单单选组、自绘弹层和共用 `Select` 四种做法，触发器高度有 32/36/40/44px，宽度各页不同；「恢复默认」有图标按钮、文字按钮、方形按钮几种形态，位置时左时右；不可撤销的清除、删除和可撤销的操作用同样的次要按钮。

用户裁决四条：立即生效用开关、点保存才生效用复选框，并新增共用复选框；下拉默认 36px、紧凑 32px，宽度 220 / 320 两档加撑满；单项重置用「已修改」标记加 28px 圆形图标按钮，放在控件左边，整页重置用带图标和文字的小号按钮；不可撤销的操作用危险色，可撤销的保持次要按钮，菜单里的删除项一律危险样式。

看过对比图后，用户决定两处暂不改：模型详情的推理强度保留分段按钮（不换成下拉）；群管理的接话方式和发言方式保留原样（本地群分段切换、服务端群下拉），作为「同一设置同一控件」的已知例外。

实现：`components/ui/checkbox.tsx`、`components/ui/select.tsx` 的 `size` / `width`、`DefaultOverrideControls` 与各设置页；现行规则见 `DESIGN.md` §4 Desktop settings controls。

## 2026-11-08 · 伙伴 V2：退役 V1 伙伴专属界面

伙伴升级为「项目 + 任务 + 身份」后（PR #9314），只服务 V1 伙伴机制的界面一并移除，不改其余视觉规则：

- 近况（桌面浮层、手机 sheet）去掉待办块、到期红点（`TodoDueDot`，原 `DESIGN.md` §3 例外色登记改为退役说明）、「帮我查查／每天帮我查一次」；现在只显示电脑、近期任务与输出内容。
- 自动跟进的对话内邀请（桌面 `BotFollowUpInvitation`、手机 `CompanionFollowUpInvitation`）与伙伴设置的「跟进我的任务」「例行任务」「夜间学习」页移除；右侧栏 `routines` 页签移除。
- 伙伴能力页去掉「系统技能」分组；模型页去掉「任务模型」分组（见 `DESIGN.md`「Teammate model settings」）。
- 伙伴聊天里的 V1 后台任务卡只读：不再有停止与补一句，未落终态的旧卡按子任务实际状态或「状态未知」显示（`desktop-bot-delegation-status.md`）。伙伴间私信不再产生新的单行入口，历史入口照常打开只读往来页。

现行落点：`DESIGN.md` §3 例外色、「Teammate capability page」、「Desktop and Mobile task creator filters」、「伙伴内部通讯入口」；产品规则 `cindy-bots-runtime.md`。

## 2026-11-11 · 组件与控件：输入框默认高度、选框、图标按钮、窄下拉（维护者裁决 C-08、B-10、C-07、C-12）

设计规范审核发现四处规范与组件不一致，维护者裁决：

- **C-08（A）**：共享 `Input` 默认尺寸从 40px（lg）改为 36px（md），与同一行默认 `Select`、`Button lg` 等高；40px 只给需要宽松的字段显式传 `size="lg"`。
- **B-10（B）**：「边框不超过 1px」只管容器与分隔线，不管控件描边；手绘的复选框改用共享 `Checkbox`（系统原生样式，外观会变）；思考强度滑块 2.5px 描边登记为例外。没有共享组件的单选圆点、编辑框焦点框、头像/状态点镂空环和加载圈不在迁移范围。
- **C-07（A）**：共享 `Button` 的正方形用法（28 / 32 / 36px，无框 quiet 或带边框 secondary）就是通用图标按钮；原有 28×24 的扁图标按钮改成 28px 正方形。
- **C-12（A）**：设置页里与其他控件同行的短选项下拉（并发上限、权重、文言文字体）新增 120px 窄档 `width="xs"`；高度用 `size`、宽度用 `width`，不再用 className 自定。

现行规则见 `DESIGN.md` §4 Buttons、Desktop settings controls、Inputs & Forms、§7、§14.6、§15.18。

## 2026-11-13 · 远程连接拓扑：Agent-Net 与 Device Link 用图标和紫色区分

用户反馈拓扑图设备名下面的「Agent-Net」「Device Link」字号、颜色完全一样，只能逐字读，希望更好看、区分更明显。这一页的绿、蓝、红、橙都已表示状态（连着、有消息、要处理、忙碌），黄色此前已否决，协议不能再借这几种颜色。先在真实页面（`pnpm ui:check` 的 fleet 形状，一半 Agent-Net、一半 Device Link）对比了三种做法：A 只加图标（全灰）、B 图标 + 紫色、C 图块右下角紫色盾牌角标。用户选 B。

落地：新增 `--remote-agent-net-accent`（浅色 `#7C5CFF`、深色 `#A993FF`），只用于协议标识。Agent-Net 是 lucide `Waypoints` 图标 + 名称，紫色、500 字重；Device Link 是 lucide `Link2` 图标 + 名称，保持原来的灰色。设备名下面那行与设备卡片的「路径」行共用 `ProtocolMark`。紫色不进连线、图块、光晕和圆点，不表示连接状态。被取代：设备名下面的协议只写文字、两种协议同色。现行规范见 `DESIGN.md §2`「Remote connection V2 topology」与 §10 Semantic Exemption Colors。

## 2026-11-16 · 恢复插件调用辨识，状态按真实调用结算

普通插件调用恢复用户气泡顶部的单行摘要，包含头像法阵、多个插件名字合排及完成编舞；正文保留普通气泡形态。该摘要记录所属消息的真实工具使用：调用结果全部返回即结束，不等待助手整轮回答；后续没有新调用的消息不继承旧标记，合成触发与已封口轮次隔离归属，中断不加完成勾。显式选择未执行只显示“已选择”。这是对 #9235 静态选择方案的局部调整，执行进度仍以真实调用和结果为准；调用路由、上下文、权限、Mobile、工作日志折叠和插件自绘结果卡保持原状。

## 2026-11-22 · 桌面端写死间距与圆角收到刻度，正当例外登记

桌面 renderer 的写死值盘点（基线 `391fd9ab9b7`）按分组裁决：等值处已在 #11979 换成 token；本次处理不在刻度上的间距与圆角。用户裁决：1–2px 的偏差就近收到刻度（7→6、5→4、3→2、9→8、18→16、22→20 等）；圆角按 §5 归档：行高亮和小图标按钮 8px，容器 12px，徽标和单行输入胶囊，推理强度滑块的数值气泡与 Tip 一致取 12px；手绘勾选框换共享 `Checkbox`。设置页分区上下各 18px 是 11-08 定稿的 36px 分区节奏，改写成 `gap-9`，像素不变。

由其他几何推出来、单改会错位的值登记为例外，不改：悬挂缩进、1–3px 光学对齐、输入区破出套组、用量图表 3px 网格、红绿灯让位、语音输入透明窗口的阴影边距（与主进程常量联动）、登录族冻结几何、CodeMirror 编辑器主题、Markdown 正文节奏、Windows 托盘额度卡、品牌字标间距。圆角新增数据标记成员（用量堆叠柱、占比条、图例色块、富回答数值条）与「文字高亮标记 2px」，图标裁切与插画几何登记为内容形状，纯文字按钮的 4px 只作焦点环；少数 4px 债务保持原样。阴影新增托盘液柱槽内阴影与远程拓扑发光两条单处例外。

现行规则见 `DESIGN.md` §5 Spacing System、Border Radius Scale 与 §6。

## 2026-11-22 · 全局阻断提示层 `modal-blocking`：登录过期确认框不再被弹窗压住

登录过期时，`AuthContext` 用全局 `confirm()` 弹出确认框。全局确认框的遮罩和面板都在 `modal`（10000）层，而层级刻度 PR（#11982）把 17 个面板升到 `modal-raised`（10001），另有 31 个面板原本就在 10001。只要用户正开着其中任何一个，登录过期框就被压在下面，看不到也点不到。另一个问题是全局确认框单队列依次显示：队头已有普通确认（例如插件发来的确认，它本身也可能被 `modal-raised` 面板压住）时，登录过期框只能排在后面。维护者裁决不去逐个改 48 个面板，而是从确认框本身入手。

现行：新增 `z-modal-blocking` = 10050（`modal-popover-nested` 10020 之上、`toast` 10100 之下），只经 `confirm({ blocking: true })` 使用，现在只有登录过期使用。阻断提示走独立槽位，不排在普通确认后面，多个阻断提示之间依次显示；阻断提示在显示或排队期间普通确认暂缓，只排队不显示（Radix 按挂载顺序而不是层级决定焦点与 Esc 归属，之后挂载的普通确认会把焦点从阻断提示抢走，#12118 review 指出）；界面里自己挂载的 `ConfirmDialog`（如 Windows / Linux 首次关窗确认）不经普通槽位，同样会被后挂载抢走焦点，因此在 `ConfirmDialog` 原语里统一暂缓：阻断提示显示或退场期间新打开的先不挂载，阻断前已开着的原地保留，不逐个改调用方；直接用 Radix Dialog / AlertDialog 的宿主暂未覆盖；关闭后焦点回到被打断的弹窗或普通确认。没有取消按钮时，开场焦点落在主按钮：Radix AlertDialog 只会自动聚焦取消按钮，原先登录过期框开场没有任何焦点。

被否决的方案：复用 `modal-nested`（10002）。它和二级弹窗同值，只能靠 DOM 顺序分先后；已打开的菜单、Tip 和浮层上的浮层（10010–10020）仍会盖住它，语义上也把「二级弹窗」和「全局阻断」混在一起。逐个下调 48 个面板，改动面大，以后新面板还会再犯。开放 `zIndex` 参数，调用方会开始自己挑数字。

Toast 仍在它之上：Toast 不拦截操作、只占角落，盖住阻断提示一角的是结果反馈；反过来让阻断提示的遮罩盖住 Toast，用户会错过同一时刻发生的失败或完成通知。

明确不包含：Codex（ChatGPT）凭证失效提示可以选「稍后」，不属于阻断提示。主进程发起的授权请求（插件确认、插件安装授权、本机 Agent 确认等）同样会被 `modal-raised` 面板压住，被压住时等到超时按拒绝处理；要不要让它们盖过用户正在用的弹窗，另行决定。

现行规则见 `DESIGN.md` §6 层级刻度。落点：`packages/design-tokens`（`z-modal-blocking`）、`confirm-dialog-provider.tsx`、`AuthContext.tsx`；测试 `confirmDialogBlocking.test.tsx`、`modalBlockingLayer.guard.test.ts`。

## 2026-11-23 · 桌面端预设圆角类改到刻度值

桌面 renderer 里的预设圆角类 `rounded-md`（6px，随主题 `--radius`）、`rounded-sm`（4px，随主题）、裸 `rounded`（4px）与 `rounded-2xl`（16px）按盘点（基线 `ceb6e01d077`，208 处）分组裁决，32 组全部按推荐。改值：图标按钮的悬停面、焦点环包裹层、菜单与列表行高亮、多行输入、说明块与日志块、缩略图、拖拽影像改 8px（网页批注取色框例外，主人 2026-11-25 裁决保持 4px）；横幅、Diff 文件卡与手写浮层改 12px；单行输入、行内重命名、徽标、16px 以下的小图标按钮、输入框里的清除钮与加载骨架条改胶囊。行内代码统一 6px 并入「内容排版」；键帽、拖拽柄与应用图标等值替换；注释与变量名里的 rounded 是误报。

手写控件换共享组件与正当例外登记见「预设圆角：手写控件换共享组件，正当例外登记」一条。

现行规则见 `DESIGN.md` §5 Border Radius Scale。

## 2026-11-23 · 控件用法回到已有规则：危险操作、选框、下拉尺寸、恢复默认（主人裁决，组件库盘点 PR A）

组件库盘点发现四类控件大多是没跟上已有规则，不是缺规则。主人 2026-11-23 定：盘点里「需要主人定的事」全部按建议。本条记下其中落到现行规则的部分。

- **#6 选框**：手画方框和手画圆形选择圈换成共享 `Checkbox` 后，选中色从 CTA 色或专用色变成文字色，14px 变 16px，接受（B-10 已定 Checkbox 是唯一样式）。登录同意框有专门的读屏设计，保留。菜单里的打勾不算选框，走 `DropdownMenuCheckboxItem`；侧栏机器切换菜单保留已批准的右侧勾选位（`indicator="none"`）。
- **#7 行内下拉**：给 `Select` 加 `size="inline"`（24px、无边框、跟随文字颜色），用于插件 UI 贡献位、运行位置行、伙伴设备选择；没有选强制 32px，因为这几处嵌在一行文字里，32px 会撑高整行。
- **#10 恢复默认**：设置页内的页面/分组级恢复默认统一成 `ResetGroupButton`（secondary sm + 图标 + 文字）；输入框浮层里的下划线文字链接保留（空间小），下拉列表里的「恢复默认」选项和不可恢复的用量清零不算恢复默认按钮。
- **#11 清理源码**：Cindy Make「清理源码」的 `clear-source` 会删除 Cindy 管理的源码目录、它的 worktree 和尚未打包的修改（`main/cindy-make/sourcePreparation.ts`），属于不可恢复操作，按钮用 `tone="danger"`，不换成还原图标。
- **解绑**：按实际效果判断。个人微信解绑会删除本机凭证并清理未完成的执行，确认按钮标红；飞书、Telegram、X、Slack workspace 解绑只解除这台电脑的绑定、可以重新绑定，插件作品库「解除自定义位置」不删数据，保持默认。

现行规则见 `DESIGN.md` §4 Desktop settings controls、§4 Select & Dropdown。

## 2026-11-23 · 预设圆角：手写控件换共享组件，正当例外登记

同一次预设圆角裁决（盘点基线 `ceb6e01d077`，32 组全部按推荐）中：手写文字按钮换共享 `Button`，定时任务「Cron / 相对间隔」换共享 `SegmentedControl`，手画勾选框换共享 `Checkbox`（尺寸与选中色随共享组件）。只塑形焦点环的无框文字按钮、远程连接拓扑图的名称标注、邮件发件域名图标裁切、插画与示意图内部形状登记为例外，值不变。改值部分见「桌面端预设圆角类改到刻度值」一条。

现行规则见 `DESIGN.md` §5 Border Radius Scale。

## 2026-11-25 · 分享对话选择模式：消息勾选恢复圆形，全选恢复成按钮（主人裁决）

#12342 按 B-10 把分享选择模式里两处手画圆形勾选换成了共享 `Checkbox` 的方框。主人裁决恢复原样：

- 每条消息左侧是 20px 圆形勾选；底栏「全选」是 32px 胶囊按钮，里面是 16px 圆形指示。尺寸、颜色与 #12342 之前一致。
- 仍然用共享组件，不回到各自手画：`components/ui/checkbox.tsx` 增加 `shape="circle"`（原生 input）和两处共用的 `CheckCircleMark`（纯装饰）。「全选」保持 `role="checkbox"` + `aria-checked` 的按钮，按钮里不嵌 input。
- 圆形样式只用于消息多选（分享对话选择），圆角归 pill 档。侧栏导航自定义、模型分组添加、新建群聊、话题「同时发送」四处和其他勾选框保持方形，2026-11-23 的「#6 选框」对它们继续有效。

现行规则见 `DESIGN.md` §4 Desktop settings controls（Switch or Checkbox）。

## 2026-11-25 · 交互组件入库：搜索框、分段控件密度、下划线标签条（主人裁决，组件库盘点 PR B）

组件库盘点（基线 `ceb6e01d077`）里搜索框有 12 种写法、分段控件调用方直接传 11 种高度组合、页面级下划线标签条两处手写。主人 2026-11-23 定「需要主人定的事」全部按建议，本条记下 #1、#2、#8、#9 落到现行规则的部分。

- **#1 搜索框选 A、#2 图标 14px**：新增 `SearchInput`（`Input` 加 `leading` 插槽），一律 32px 胶囊、13px 文字、14px 图标。菜单和浮层里透明底、跟面板描边，聚焦只加深描边；页面、设置卡片和弹窗正文里 elevated 底。原来 34/36/40px 的设置页和弹窗搜索框降到 32px，28px 的文件筛选与代码审查搜索框升到 32px，方角（`rounded-lg` / `rounded-md`）改胶囊，12/15/16px 图标统一 14px。侧栏悬停展开的搜索、插件 / 技能管理页标题栏的搜索（展开式或毛玻璃）、选择器面板顶部的无框搜索行、文件内容搜索（带大小写切换）和 PDF 查找栏是各自的形态，保留。
- **#8 分段控件收成四档**：`density="xs/sm/md/lg"` = 24/18、28/24、32/28、38/32，默认 `md`。恰好等于某一档的调用点改成 `density`，外观不变；对不上的组合（34/28、34/30、36/26、36/30、30/24、32/24、32/32、40/32、40/40、44/34）暂时保留显式 `height`，并到哪一档另行裁决，不静默换成最近一档。
- **#9 下划线标签条入库**：新增 `UnderlineTabs`，替换插件详情（目前被产品开关隐藏）和设置里共享任务页的手写下划线标签；补齐方向键、Home/End 和 tablist 语义。Cindy Make 设置里用按钮拼的标签改成 `SegmentedControl`（胶囊式标签就是分段控件）。

现行规则见 `DESIGN.md` §4 Inputs & Forms、§4 Tabs、§4 Desktop segmented controls。

## 2026-11-27 · 6 套内置主题与导入主题的「允许」键帽改色（主人裁决，设计系统 PR2）

- **键帽**：atom-one-light、solarized-light、eclipse、one-dark-pro、monokai-pro、material-ocean-hc 给「允许」按钮配了彩色底，但 `--perm-allow-kbd-*` 仍是页面级 chip 色，键帽文字（70% 不透明）只有 1.06–1.33:1。看候选图后选「混用」：eclipse、monokai-pro、material-ocean-hc 沿用 cindy-dark 的写法叠黑 8% / 描边 20%；atom-one-light 叠黑 30% / 42%、solarized-light 叠黑 40% / 52%、one-dark-pro 叠白 30% / 42%，因为这三套按钮主文字本身只有 3.20–5.92:1，只能让键帽往文字的反方向走。6 套都到 4.08–4.59:1；cindy、default、github-dark 不变。值登记在 DTCG `reference/themes.json` 与 `themes/builtin.json`。
- **导入主题同一规则**（主人同日裁决）：主题导入模板（`shared/theme-import/palette.ts`）不再把键帽设成 chip / border，改按同一规则派生：先按 cindy 方向叠（深字叠黑 8% / 描边 20%，浅字叠白 16% / 30%），键帽文字（70% 不透明，叠在按钮底上）不到 4:1 就往反方向从 10% 起每档 +10%，取第一个到 4:1 的，描边 = 底 + 12%；加到 100% 仍不到时取对比度最高的一档。这条规则对 6 套内置主题算出的就是上面的值，golden 测试对照。已导入的主题导入时就写成文件，不重算；Omarchy 主题每次跟随系统重新转换，会跟着变。

现行规则见 `DESIGN.md` §4 Kbd、主题导入一节。

## 2026-11-27 · 危险按钮保持无描边（主人裁决，设计系统 PR2）

共享 `Button` 的 `tone="danger"` 会把描边清成透明，`variant="secondary"` 的危险按钮因此没有 secondary 那条描边（#12342 只在 Cindy Make「重置来源」上局部补过一个 class）。设计系统 PR2 曾经让危险按钮统一带描边（含 `danger-surface`、Webhook「释放地址」），主人看过加描边前后的对比图后决定：**危险按钮保持无描边（现状），这是定稿，不是待修问题。** `tone="danger"`（任何 variant）与 `danger-surface` 都不带描边；`danger-solid` 不变。PR2 的描边改动已撤回，只保留键帽部分。「重置来源」上的局部描边本次未动，与其它危险按钮不一致，留待后续处理。

现行规则见 `DESIGN.md` §4 Icon buttons、§4 Desktop settings controls（Destructive actions）。

## 2026-11-24 · 设置 → IM 机器人：一个聊天软件一行，点进去设置（主人裁决，方案 A）

原页面把官方、个人两组共 11 张卡依次展开，页面很长，每张卡展开后也很长，普通用户找不到要改的东西。主人选方案 A：

- **主页**：一个聊天软件一行（图标、名称、一句状态，例如「已连接 · Cindy 回复」「已连接 · 小雪回复」），分「已连接」「还可以连接」两组；底部「插件」组里是「项目与模型」入口。行内只放状态，不放开关。
- **子页**：点进去是该软件自己的页面，左上角返回。主卡固定顺序「谁来回复 → 项目 → 模型」，之后是群聊、名字与性格等二级入口（再点进下一层），最后是连接身份、在本机接收、解绑。同时有官方机器人和自建机器人的软件，两种方式在同一页分开写。
- **谁来回复**：Cindy 或一位伙伴。选伙伴后「项目」「模型」两行收起，换成「{伙伴} 的设置」入口，因为说什么、用什么模型都来自伙伴。伙伴是可选项，不另开一套接线页。
- **项目**：子页只选项目，不在子页改项目的模型（主人：内页只要能选项目）。选了项目就没有「模型」行，模型与权限只在主页的「项目与模型」页改；个人机器人选「对话」时才显示这个平台自己的「模型」行。官方机器人子页也是一个「项目」下拉（所有官方机器人共用一个默认项目，Slack 在频道里各自选所以没有），不再嵌整张项目表。
- **项目与模型页**：只管每个项目的模型与权限，没有默认项目单选；没开官方机器人、没装插件也显示，因为个人机器人选了项目也用它。
- 伙伴设置「消息平台」页只读列出从设置交给它的机器人，一键回到设置。

回归见 `scripts/fixtures/im-bot-pages`；实现见 `components/settings/ImBotSection.tsx`、`ImBotPageParts.tsx`。

## 2026-11-24 · 个人 IM 机器人「群聊」总表：蒸馏微信插件的会话设置（主人裁决）

主人认为微信插件「会话设置」对每个群的控制做得好，要求把好的部分都搬进 设置 → IM 机器人，并入同一个 PR：

- **版式照微信插件**（主人看过第一版后要求「和微信插件一样」）：平台页上一张「群聊」卡（Discord「频道」），收起时
  写群数、单独设置数并露出几个群头像，右边「展开」；展开就地出现搜索框和群列表，不另开子页。组件
  `components/settings/ImChatSettingsSection.tsx` 的 `ImChatSettingsCard`，飞书、Telegram、Discord、钉钉、企业微信同一份。
- **一行一个群**：头像（群名首字，灰度，不用彩色头像）、群名、「群聊」，右边一句状态「demo-shop · 已单独设置 ·
  群成员可提问」，没设就是「跟随机器人」；群成员被暂停或项目已不在侧栏时这句用警示色。单独设置过的排前，不搜索时
  先显示 20 个；窄于 520px 时状态换到群名下面。
- **展开一个群**：项目、模型、权限三格并排（窄时竖排），跟随时显示继承的值；模型单独设过时下面有「模型改回跟随」，
  权限第一项是「跟随 · 继承的档位」。下面是「群成员也能提问」（勾选框 + 两段说明，暂停时写原因并给「恢复」），
  最后一句生效说明。放宽权限先确认。
- 微信插件的「允许对方私聊提问」没有搬：个人机器人的私聊只认主人。Telegram 的「群成员也能提问」就是原有的群准入。
- 未合并：Telegram 原有的「群聊里什么时候回复」（仅 @ / 全响应）仍是单独一行，与官方机器人共用组件，合并另做。

回归见 `ImChatSettingsSection.test.tsx`、`scripts/fixtures/im-bot-pages`。

## 2026-11-28 · DESIGN.md 瘦身 4a：从正文移出的历史说明

DESIGN.md 瘦身 4a 把下列历史说明从正文移到这里，原文逐字保留。它们记录的是被取代的做法或裁决经过，现行规则以 `DESIGN.md` 为准。

- **§2 Chip & Button Neutrals：已废弃的 Border Light**

  > > ~~**Border Light** (`#d4d4d4`)~~ — deprecated (2026-06, G2). Once labeled the "white-button border color", but no real component ever used it (only bare hardcodes in the experimental view). White Pill secondary borders uniformly use **Board** (`--border-default` `#d7d7d4`).

- **§2 Neutrals & Text：已废弃的 Button Text Dark**

  > > ~~**Button Text Dark** (`#404040`)~~ — deprecated (2026-06, G1). Once labeled the "white-surface button text color", but no real button ever used it (only bare hardcodes in the experimental view). White Pill secondary text uniformly uses **Near Black** (`--text-primary` `#262626`).

- **§3 Principles · Weight restraint 末尾的历史说明**

  > (2026-08 revision, issue #1505 — this supersedes the former "400/500 only" wording)

- **§4 Typography roles · Title weights 的来源说明**

  > (2026-11-11 maintainer ruling, audit B-03; the former 600 form and prompt titles were moved to 500)

- **§4 Dialog & Modal · 弹窗内浮层的旧做法**

  > (2026-09-08 DS-6 review fix; superseded 2026-11-22 by the §6 z-index layers): the shared `Tip` used to portal on `z-[60]` and the shared menus/popovers on `z-50`, both **below** the `z-[10000]` overlay, so every call site inside a dialog had to raise them by hand.

- **§15.1 Palette · Secondary info 一格的历史说明**

  > (2026-10-22 ink ladder, supersedes `#888883` and U2; full ladder in 15.16)

- **§15.2 Red-Boundary Test Maps · 旧 `BRAND_RED_*` 表的保留状态**

  > - The pre-E1D `BRAND_RED_*` maps are retained in `cindyDecisionData.ts` only for D2T migration and are marked for deletion; their contents are archived in the decision log — do not treat them as current rules.

- **§15.13 Cross-platform color semantics 全文（现行正本已并入手机设计指南 §2）**

  > #### Cross-platform color semantics (mobile owns its ramp — ruling 2026-09-26)
  >
  > - Mobile shares Cindy's brand identity and semantic roles with desktop — the same meanings for background, card, body, secondary / tertiary text, borders, neutral-inverse CTA, brand red, status colors, caret and focus blue — but **owns its own ramp values, contrast and warmth** (user ruling 2026-09-25: mobile design may decouple from desktop and should be higher contrast; values finalized 2026-09-26). Do not copy desktop hex values into mobile, and do not sync them back to desktop; semantics stay mirrored, values do not. This supersedes the 2026-07-18 "isomorphism" baseline and the 2026-08 pending mobile follow-up.
  > - **Mobile light = bright ivory**: page `#F9F9F6` (user-specified: brighter than desktop `#F2F2ED`, warmth B = R−3 — a lighter ivory than desktop's R−5), card / list row / popover `#FFFFFC`, chip / selected `#EAEAE6`, border `#CCCCC8`. Body text stays neutral `#0F0F0F`; secondary `#4D4D4A`, tertiary `#686864`.
  > - **Consequence of the brighter page — mobile light cards separate by hairline, not by fill.** Against `#F9F9F6` the near-white ceiling leaves only a 1.05 card lift (desktop 1.12, iOS grouped background 1.12). Every new raised mobile-light surface (card, list row, popover, input container) therefore **must carry the 1px `border`**; do not rely on the `surfaceElevated` fill alone. Surfaces that must read as recessed (chip / selected, expanded block, code card) sit **below** the page instead.
  > - **Mobile dark = pure neutral near-black**: page `#121212`, card `#1E1E1E`, chip `#2A2A2A`, border `#383838`; body `#EDEDED`, secondary `#BDBDBD`, tertiary `#999999`. No warmth.
  > - **Text tiers are ordered and legible**: body → secondary → tertiary go from strongest to weakest, and all three are ≥ 4.5:1 on every surface they sit on (page, card, chip, code card, sheet action group). This replaces the inverted pre-2026-09 mobile order where secondary (`#8C8E94` / `#6F6F6F`, 2.8 / 2.9:1) was lighter than tertiary; the U2 exception (15.5) no longer applies to mobile. Guarded by `themeTokens.test.ts` and the frozen `theme-colors-snapshot.json`.
  > - **Mobile text colors are five neutral tiers** (ruling 2026-09-27): body, secondary, tertiary, placeholder, neutral-inverse (`ctaText`). `textPlaceholder` (light `#858581` / dark `#757575`, ≥ 3:1 on page, card and chip) is a registered exception to the 4.5:1 tier rule and may be used only for input placeholders and the voice-listening prompt that mirrors them. Sheet action labels use `textPrimary` (the former `sheetActionText` alias was removed); text on a `textPrimary` / `cta` fill uses `ctaText`, never `surface`; the shared-task danger button label uses `#FFFFFF` / `#121212`. The login skin (§16) keeps its own registered grays for now.
  > - **Neutral-inverse CTA on mobile**: light `#0F0F0F` / `#FFFFFF`, dark `#EDEDED` / `#121212` (19.17 / 16.00:1).
  > - The appearance mode is a user setting (Settings → Appearance: follow system / light / dark, default follow system; only an explicit light / dark choice is persisted). It forces native system surfaces to the same mode; the first-launch light login gate (§16.5) still applies inside the login stage.
  > - Values live only in `apps/mobile/src/theme/tokens.ts`; the proposal record and before / after comparison are in Design Lab (`colors` study, platform iPhone / Android). Login skin tokens (§16), brand splash, status four, task tags and syntax colors are outside this ramp and keep their own registered values.
  > - Mobile-only tokens carry only mobile-specific layers or geometry:
  >
  > | Mobile token          | Light                    | Dark                  | Use                             |
  > | --------------------- | ------------------------ | --------------------- | ------------------------------- |
  > | `surfaceListRow`      | `#FFFFFC`                | `#1E1E1E`             | List project/task rows          |
  > | `surfaceTranslucent`  | `rgba(249,249,246,0.78)` | `rgba(18,18,18,0.78)` | Sticky chrome (page at opacity) |
  > | `edgeBlurShade`       | `transparent`            | `rgba(0,0,0,0.18)`    | Shade on the single-layer edge blur (composer), so an empty page stays `surface` |
  > | `edgeBlurShadeLayered`| `transparent`            | `rgba(0,0,0,0.08)`    | Same shade on each of the three header blur layers |
  > | `surfaceListExpanded` | `#EAEAE6`                | `#121212`             | Expanded list block             |
  > | `activeGlyph`         | `#DF0C27`                | `#A61629`             | Leading active glyph in lists   |
  > | `chatCodeSurface`     | `#F1F1EC` (recessed)     | `#1A1A1A`             | Chat / task code card           |
  > | `chatCodeBorder`      | `#CCCCC8`                | `#383838`             | Chat / task code card border    |
  > | `inputCaret`          | `#417CDD`                | `#417CDD`             | All input carets                |
  > | `sheetSurface`        | `rgba(249,249,246,0.96)` | `rgba(28,28,28,0.96)` | Bottom-sheet root               |
  > | `sheetActionSurface`  | `#FFFFFC`                | `#262626`             | Sheet action group / row        |
  > | `sheetActionBorder`   | `#CCCCC8`                | `#383838`             | Sheet action group / row border |
  > | `sheetGrabber`        | `#C2C2BE`                | `#5C5C5C`             | Sheet / composer grabber        |
  > | `textPlaceholder`     | `#858581`                | `#757575`             | Input placeholder only (≈3.5:1) |

现行规则见 `DESIGN.md` §2、§3、§4 Dialog & Modal、§15.1、§15.2，以及手机设计指南 §2。

## 2026-11-29 · DESIGN.md 瘦身 4b：功能规格搬到专题文件时移出的来源说明

下列括号里的来源与日期说明，在功能规格从 DESIGN.md 搬到专题文件时从正文移出，原文逐字记在这里。规则本身没有改，现行规则以各专题文件为准。

- **15.15 Create-Page Content Position + Titlebar Hover Discipline**（现在在 [new-task-home.md](./new-task-home.md)）：`(registered 2026-11-11, maintainer ruling E-14)`
- **Filter reminder inside display settings**（现在在 [task-sidebar.md](./task-sidebar.md)）：`(owner decision)`
- **Desktop and Mobile task creator filters**（现在在 [task-sidebar.md](./task-sidebar.md)）：`(owner decision)`；`(2026-11-08)`
- **Device access pills**（现在在 [settings-pages.md](./settings-pages.md)）：`(owner decision 2026-11-25)`；`(owner correction 2026-11-27)`
- **Teammate model settings**（现在在 [settings-pages.md](./settings-pages.md)）：`(2026-11-09)`
- **Get-started guide**（现在在 [first-run-guide.md](./first-run-guide.md)）：`(2026-11-11)`
- **Desktop chat and operation authorization**（现在在 [chat-surfaces.md](./chat-surfaces.md)）：`(#13171)`；`(registered 2026-10-16, #6199)`
- **Desktop group progress strip**（现在在 [chat-surfaces.md](./chat-surfaces.md)）：`(2026-10-31)`
- **流式正文与可组合组件**（现在在 [chat-surfaces.md](./chat-surfaces.md)）：`（2026-10-29）`；`（2026-11-01）`
- **Remote connection V2 topology**（现在在 [remote-connection-v2.md](./remote-connection-v2.md)）：`(owner request)`；`(owner request 2026-11-19)`；`(owner decision 2026-11-12)` ×2

## 2026-11-29 · Worker 创建弹窗：确认现行布局，规格补齐（主人裁决，DESIGN.md 瘦身 4b）

主人对照现在的弹窗截图（浅色、深色各 17 个状态）确认了现行布局，去掉「layout pending sign-off」。规格一节搬到 [collaboration-worker.md](./collaboration-worker.md)，并补上截图核对时发现规格没写的部分：工具栏的语音输入按钮、模型面板里的智能路由与插件引擎、「上次选择的模型或来源不可用」与没有可用模型的提示、旧版本远程电脑的 Agent 切换与 Fast 开关、远程不支持 Worker 权限档时的提示、远程读不到角色清单时不能移除角色、新任务草稿省略项目字段与内置起手句、「更多设置」里的项目与运行设备细节、Agent 在另一台电脑时的供应商标识。选了插件引擎时权限菜单取引擎档位与 Worker 档位的交集，主人确认这是预期。同时按 #13716 写入关闭按钮改用共享图标按钮并带提示、Esc 先收起提示，以及含设备名的标签不转大写。

搬动时从正文移出的来源说明：标题 `(owner-requested simplification, 2026-11-10; layout pending sign-off)`；Roles `owner request, 2026-11-10:`；Remove role `(owner decisions, 2026-11-10)`、`(owner request)`；First task `(owner decision, 2026-11-10)`；Mobile `(owner request, 2026-11-10)`。

## 2026-11-29 · DESIGN.md 瘦身 4c：段落级功能规格搬到专题文件时移出的来源说明

下列括号里的来源与日期说明，在夹在例外登记里的功能规格段落搬到专题文件时从正文移出，原文逐字记在这里。规则本身没有改。

- **§2 Remote connection V2 状态色**（现在在 [remote-connection-v2.md](./remote-connection-v2.md)）：`(owner request 2026-11-18)`
- **§2 Gradient：Windows 托盘额度卡**（现在在 [macos-menu-bar-quota.md](./macos-menu-bar-quota.md)）：`(owner decision, 2026-11-18, PR #11277)`
- **§14.4 macOS 菜单栏额度填充动效**（现在在 [macos-menu-bar-quota.md](./macos-menu-bar-quota.md)）：`(owner request, 2026-10-16)`；`(registered 2026-11-11, maintainer ruling D-16)`；`(owner request, 2026-11-19)`
- **§14.4 开始引导入场动效**（现在在 [first-run-guide.md](./first-run-guide.md)）：`(2026-11-11)`
- **§14.4 Composer 通话 / 发送 / 停止动效**（现在在 [composer.md](./composer.md)）：`(owner-approved prototype, 2026-10-22)`；`(owner correction, 2026-10-29)`

## 2026-11-29 · DESIGN.md 瘦身 4c：颜色登记搬出时移出的来源说明

下列括号里的来源与日期说明，在颜色例外从 DESIGN.md 搬到登记文件时从正文移出，原文逐字记在这里。规则本身没有改。

- **§2 Semantic & Accent：窄范围颜色例外**（现在在 [exceptions/color.md](./exceptions/color.md)）：`(owner decision 2026-10-31)` ×2；`(user decision 2026-11-11)`；`(2026-10-23)`；`(2026-09-20, refined 2026-09-21)`；`(finalized 2026-07-17)`；`(A-15)`；`(owner-approved 2026-09-08, extended 2026-09-09)`；`(owner approved the prototype)`；`(registered 2026-08-17)` ×2；`(registered 2026-10-30)`；`(registered 2026-10-26, owner-approved)`；`(registered 2026-11-20, maintainer ruling)`；`(2026-11-11)` ×2
- **Semantic Exemption Colors (theme-invariant)**（现在在 [exceptions/color.md](./exceptions/color.md)）：`(2026-08-17)` ×3；`(finalized 2026-07-17)` ×4；`(registered 2026-11-11, A-14)`；`(2026-07-27)`；`(2026-09-29)`；`(2026-10-28)`；`(2026-09-08)`；`(2026-11-13)`；`(2026-08-06)`；`(user-approved 2026-11-09)`；`(user request, 2026-11-14)`
- **15.4 Cross-Theme Exemptions (not covered by CINDY overrides)**（现在在 [exceptions/color.md](./exceptions/color.md)）：`(2026-07-17)`

## 2026-11-29 · DESIGN.md 瘦身 4c：间距与内容形状例外搬出时移出的来源说明

下列括号里的来源与日期说明，在间距与内容形状例外从 DESIGN.md 搬到登记文件时从正文移出，原文逐字记在这里。规则本身没有改。

- **§5 Spacing System：间距例外与保留债务**（现在在 [exceptions/layout.md](./exceptions/layout.md)）：`(owner decision 2026-11-22)`
- **§5 Content and unresolved shapes：已登记的内容形状**（现在在 [exceptions/layout.md](./exceptions/layout.md)）：`(owner decision 2026-11-22)` ×2；`(owner decision 2026-11-23)` ×2；`(owner decision 2026-11-25)` ×2

## 2026-11-29 · DESIGN.md 瘦身 4c：动效与品牌界面例外搬出时移出的来源说明

下列括号里的来源与日期说明，在动效与品牌界面例外从 DESIGN.md 搬到登记文件时从正文移出，原文逐字记在这里。规则本身没有改。

- **§14.4 Motion tokens：已登记的循环动效**（现在在 [exceptions/motion.md](./exceptions/motion.md)）：`(maintainer rulings D-05 / D-06 / D-07, 2026-11-11)`；`(owner-approved 2026-11-18)`；`(D-06)` ×3
- **Other sanctioned motion classes**（现在在 [exceptions/motion.md](./exceptions/motion.md)）：`(approved 2026-07-23)`；`(updated by user decision, 2026-09-12)`；`(user-approved 2026-11-09)`；`(approved 2026-07-29)`；`(2026-11-16)`；`(approved 2026-08-10)`；`(approved 2026-10-16)`；`(maintainer ruling D-11, 2026-11-11)`
- **15.7 Brand Assets (icon + logo)**（现在在 [exceptions/brand-surfaces.md](./exceptions/brand-surfaces.md)）：`(registered 2026-11-11, maintainer ruling D-07)`；`(owner-requested 2026-11-11)`；`(approved 2026-07-25)`；`(owner-requested 2026-11-16)` ×2；`(owner-approved 2026-11-19)`；`(approved 2026-07-29)`；`(approved 2026-08-04)`

## 2026-11-29 · 设计文档整理：重复规则只留一处，额度颜色 30% 边界按代码改正（主人确认范围）

DESIGN.md 瘦身 4b/4c 审查时列出的 main 原有重复与过时指向，这次按「全局规则 → DESIGN.md、单功能 → 专题、窄例外 → exceptions/」各留一处正本，别处改成一句话加链接。合并前逐条对照了代码，取值都一致；唯一改了说法的是下面第一条。

- **额度颜色在「剩 30%」时的判法**：手机设计指南 §1 与 §2 色表写「剩余 ≥30% 用 textSecondary」「不足 30%」，产品规则 `model-selector-unified.md` 写「低于 30%」，都把正好剩 30% 判为中性；代码 `@cindy/maker-shared/quota-level` 判为黄（剩 ≤30% 黄、≤10% 红），Desktop 与 Mobile 都调用它。按代码改正：阈值只在 [exceptions/color.md](./exceptions/color.md)「Quota colors, one rule everywhere」写一份，手机指南、产品规则、`macos-menu-bar-quota.md` 和颜色登记里的 Mobile 额度条改为指向它。
- **规则真相的范围**：`design-governance.md` 开头与 §2 原来只写「以 DESIGN.md 为准」。现在写明 DESIGN.md、专题文件与例外登记效力相同、按范围分工；同一参数只写一处，两处取值不同视为登记错误，先对照代码和本日志，定不了交负责人裁决。
- **各组正本**：Toast 四色、伙伴未读、资源用量进程色的取值在 exceptions/color.md 语义豁免表；用量历史类别色在同文件窄例外段；Desktop 伙伴与群列表状态在 [desktop-bot-list-status.md](./desktop-bot-list-status.md)；`--login-error-fg` 的值在 login-flow.md 生成表；BrandLoadingMark 的出现时机与禁用范围在 exceptions/motion.md；二维码不加品牌边在 exceptions/brand-surfaces.md；远程连接流动虚线在 exceptions/motion.md；GuideCover 字号与卡片尺寸在 first-run-guide.md「Cover page」；供应商折叠区在 provider-settings-ui.md；用量图表放大在 usage-history-charts.md。
- **合并时从正文移出的来源说明**（原文逐字）：
  - DESIGN.md §2 Gradient System「Session-loading wordmark sheen — narrow functional exception」：`(Desktop approved 2026-08-10)`
  - exceptions/brand-surfaces.md「Sanctioned brand surface — session-switch deferred-loading overlay」：`(Desktop approved 2026-08-10)`
  - DESIGN.md §5「Registered interaction emphasis — Usage History charts」：`(owner-approved 2026-09-08)`；`(maintainer ruling D-08, 2026-11-11)`
  - exceptions/motion.md「Retired: mobile-download QR brand edge」：`at the user's request`
- **没有动的**：`DESIGN.md` 里「Thinking / Warning Orange」那条超长行（其中也有「Desktop 显示设置不再亮提醒点」与颜色登记的重复），等 #12825 合入后再处理。

## 2026-11-30 · IM 机器人：一个平台一组机器人，每个机器人同一套设置（主人定稿）

主人实际用了一遍，反馈设置页「乱成一团」：官方、自己的、伙伴专属三套机器人各自能设的东西不一样，有的能选项目有的不能，
自己的机器人第二个起只能挂在伙伴下，官方 Telegram 卡把不常用的设置全摊开。原型三轮（`Cindy-IM机器人统一-2026-11-30`，
r1 机器人列表 → r2 模型怎么定 A/B → r3 参照微信群插件的管理页）后定稿：

- 平台页是机器人列表（官方 / 自己的 / 伙伴专属各一行，末尾「添加机器人」）；每个机器人页依次是收到消息后 → 新任务默认
  （项目 / 模型 / 权限三格并排）→ 群聊和私聊（逐行展开单独改，私聊固定第一行）→ 更多设置 → 连接。
- **保留**「项目与模型」的统一规则：不设置就跟随项目里的模型与权限（主人原话「老的统一的项目设置留着」），不做模型与
  项目解耦、不做数据迁移。跟随时格子写明「跟随项目」并显示此刻的值。
- **被否**：r2 方案 A「模型跟机器人走、项目只管文件夹」（要改运行规则并迁移）；「自动选择」字样（看不出实际用哪个
  模型）；原型 r1 的「你的私聊」作为纯展示行（改为可单独设置的一行）。
- **暂缓**：一个平台加多个「开新任务」的机器人（下一步另做）；官方机器人每个单独设模型（需服务端一起改 /model 卡）。

## 2026-12-05 · 菜单栏用量页：模型优先，引擎按名称拆开（Dash 提出）

- **改动**：用量页图表上方加「模型／引擎」两个页签，默认「模型」；图表、占比条和图例随页签切换。模型页签按所选
  天数取用量前五的模型（同一模型跨引擎合计）加「其他」，辅助请求单独一层，颜色沿用 `--usage-model-1` … `--usage-model-5`。
  引擎页签把原来合在一起的「插件引擎」按 Antigravity、DSH 等各自名称拆开。
- **理由**：Dash 原话「模型放在更重要的地位……harness 不那么重要，可以分成两个页签」「需要能够识别出具体的，类似于
  Antigravity、DSH 这些」。
- **历史数据**：Cindy 开始记录引擎名之前的插件引擎用量只有模型 ID，按本机已装引擎的模型列表认领；只有一个引擎提供该
  模型时才归给它，否则仍显示「插件引擎」，不猜测。经别的电脑模型转发、拆出账号运行的用量算回原引擎；叫不出名字的
  都并进同一个「插件引擎」。
- **下方模型列表**：去掉。Dash 看过第一版截图后指出，图表有了「模型」页签，下面的「近 N 天模型」只是把图例再列一遍；
  下方只留「本机今天的任务」，有套餐体量时与之并列两个页签。代价：不再单独显示同一模型分别跑在哪个引擎上，
  前五以外的模型归入「其他」。辅助请求是 Cindy 自己的后台请求，在模型页签里也单独一层。正本见
  [macos-menu-bar-quota.md](./macos-menu-bar-quota.md)。
