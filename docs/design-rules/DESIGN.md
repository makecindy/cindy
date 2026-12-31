# Cindy Design System（不可约简视觉裁决）

> **读取时机**：新增或修改任何 Desktop/Mobile UI 组件、样式、布局、动效或文案之前
> **适用路径**：`apps/desktop/src/renderer/**`、`apps/mobile/app/**`、`apps/mobile/src/**/*.tsx`、`apps/mobile/src/theme/**`、`apps/harmony/entry/src/main/ets/pages/**`、`packages/design-tokens/**`

- **双模式与语义 Token**：所有界面必须同时成立 Light/Dark，一律使用语义 Token（禁硬编码色值，由 `pnpm check:design-colors` 门禁）；优先复用 `apps/desktop/src/renderer/components/ui/*` 标准原语（`Button`/`Input`/`SearchInput`/`Select`/`Badge`/`ConfirmDialog`/`SettingsRow`/`Spinner` 等）。
- **三层层次**：全窗页面用扁平 `--surface` + 1px `--border-default` 分隔（不做整页 Card 拆分）；居中卡片/弹窗/输入框等浮起控件用 `--surface-elevated`；默认无阴影，仅浮层用 `--shadow-menu`。
- **文本阶梯与层级**：严格遵循 `primary > description > secondary > tertiary > placeholder` 五档中性字色，禁用 `tertiary` 作 placeholder，禁靠 `opacity` 凑灰阶；叠放用 `z-<layer>` token（禁裸 `z-50`/`z-[999]`）。
- **时间与数字用界面字体**：时间、日期、用时、计数、进度、百分比、大小、金额、版本号和改动行数沿用所在角色的字号、字重与字色；原位更新或纵向对齐时加 `tabular-nums`（手机用 `fontVariant: ['tabular-nums']`）。等宽字体只给代码类内容：代码与 diff、命令与工具输出、路径、网址与主机、标识符（ID、哈希、分支名、PR／Issue 编号等）、验证码与配对码、快捷键、原始日志；其中的数字随所在内容。桌面 `typographyDiscipline.test.ts` 的 `mono-numeral` 禁止同一 class 字符串同时使用 `font-mono` 和 `tabular-nums`。
- **单一动效焦点与视觉克制**：同屏尽量只保留一个主动态焦点，避免多个 spinner/光环同时争抢注意力；状态与进度优先用结构化视觉（分段条、进度环、节奏条、大纲）表达而非长段解释文案，图标 + tooltip 能说清就不堆冗余文字标签；刷新态静默更新、保留旧内容不闪白。
- **渐变与环状动效例外**：默认使用扁平语义 Token；经批准的品牌/连接态多段渐变例外须将全套调色板色标集中定义在对应主题 token（如 `apps/mobile/src/theme/tokens.ts` 的 `resolveHomeAvatarRingPalette`），每个组件实例用 `useId()` 隔离 SVG `<Defs>` ID，对 `rotation={-90}` 等旋转 SVG 做渐变坐标补偿，并遵守 `useReducedMotion()`。当前显式例外：`apps/mobile/src/components/HomeConnectionAvatar.tsx` 头像连接环；手机语音输入浮层的底色过渡带（只用 `surface` 同色改透明度，见下方「手机语音输入浮层」）；Desktop/Mobile 项目内置图标的 10 组渐变及颜色选择器内的 135° 渐变色样，色标分别定义在 `packages/design-tokens` 和 `apps/mobile/src/theme/tokens.ts`，每个图标与 SVG 色样实例独立生成渐变 ID。
- **伙伴插画头像例外**：26 位内置伙伴形象（`apps/desktop/src/renderer/vendor/cindy-avatars`）是自带配色的美术资源，插画内部色值不走语义 Token，头像外圈、状态点与底色仍用 Token；每个挂载实例由引擎自动隔离 SVG ID。动效只出现在当前会话顶部、正在回复的那一条、干活中的伙伴行与头像选择器的悬停预览，历史消息、@ 提及、群成员等其余位置一律静态，开启减弱动态效果时全部回退静态图。
- **英文与界面文案**：不用 `Please`、`successfully`、直引号或无宾语 `Confirm`/`OK`/`Submit`；严禁使用「主人」「主仆」「仆人」「之主」「ご主人」「主様」「주인」等主仆称谓，面向人直呼姓名或使用中性词（用户／本人／所属成员／绑定用户／拥有者）（由 `check:i18n-glossary` 与 `check:brand-terminology` 校验）；全部文案走 `useTranslation()` `t(...)`。
- **手机任务与项目全滑**：iOS／Android 共用 `useTaskRowSwipeWidth.ts`，阈值按实际行宽取 `clamp(160pt, 55% 行宽, 248pt)`；项目标题左滑越过同一阈值，松手只打开预填的新建页。iOS 只按位移触发，动作文字出现即表示松手生效，回拉超过 12pt 可取消；主图标轻弹确认，遵循减弱动态效果。左滑完成／归档在原位生效并随行收拢，取消归档和右滑已读回位，不拉伸到整行宽度。

- **搜索输入**：右侧附加内容用 `SearchInput.trailing`，与清除按钮并排；命令面板的项目筛选胶囊用 `leadingAccessory`，放在搜索图标后、文字前，复用侧栏搜索的中性 `--surface-chip`，最多占输入框 45%，文字留出胶囊宽度，按胶囊不失焦。

- **额度恢复斜纹**：只允许用[额度面板的实边斜纹](macos-menu-bar-quota.md#恢复与尽情用)表示恢复后的水位，不作为装饰性渐变。

- **节日特效由插件提供**：客户端不内置节日外观、落雪、角色等装饰特效，也不为它们保留设置项；需要时用插件实现。

## 卡片按钮的点击反馈（Desktop／Mobile）

- 点下插件卡片或邮件卡片的按钮后，被点的按钮立即显示小转圈和插件声明的处理中文字（如「正在发…」），同卡其他按钮变灰锁定。没有声明处理中文字的按钮只锁定，不换文字。
- 声明需要任务工作区的按钮，在工作区已被收起时先显示「恢复中…」，恢复后换回自己的处理中文字（未声明处理中文字时沿用短暂锁定）并继续这次点击；锁定、变慢提示和解锁沿用同一套状态。
- 处理中状态一直保持到插件答复：卡片换了新内容、插件回报处理完成或拒绝。不能按固定时长或「消息已送达」把按钮变回原样，否则用户会以为没点上而重复操作。
- 约 4 秒仍无答复时，按钮下方显示一行「网络较慢，仍在处理…」，按钮保持锁定；约 45 秒仍无答复时解锁，并提示「上次点击未得到确认，可以重试」。插件拒绝时立即解锁并显示插件给的原因。没能发出点击时立即解锁并用提示说明。
- 打开外部网页的按钮（如「打开 example.com」）只在本机打开浏览器，不经过插件：不随同卡处理中、状态未确认或手机与电脑断开而锁定。
- 状态以电脑上的记录为准，电脑本机、其他电脑和手机看到同一个结果。转圈遵循减弱动态效果。协议约定见[卡片点击处理中状态](../dev-rules/protocol-compatibility/plugin-card-pending.md)。

## macOS 并排对话窗口

主窗口最小 360×600 点，独立会话窗最小 360×420 点。缩窄窗口时，展开的任务列表先给对话留出 320 点；空间更少时，任务列表最多占窗口的 40%。重新拉宽时恢复用户设置的侧栏宽度。

## 任务状态高亮（Desktop）

- 任务行按状态叠一层状态色浅底（浅色 12%、深色 18%）：运行中橙、等你回复青、失败红；已完成默认只留绿点。浅底叠在悬停底色之上，选中行只用选中底色。
- 运行转圈一律用 `--status-bar-accent`，选中时也不变色。文本行与分栏标题栏的等你回复、失败写短文字，列表和卡片样式保留圆点。
- 「强提醒」默认关闭。开启后，任务进入完成、失败或等你回复时，任务行与未在查看的对话区边框闪 3 次（共 2.7 秒），再保持静态描边，已完成此时也加浅底。在任一窗口查看后，所有窗口的描边都消失，切到别的任务或页面再回来也不恢复；仍在等你回复或失败的任务保留浅底，再次运行、定时任务有新结果、协作成员重试后再次失败或提出新问题后才重新提醒，并重新闪烁。分栏标题与任务行共用运行、未读和失败的推导。同一次状态变化只闪一次，滚动、重排、重新挂载不重播；减弱动态效果时只显示静态描边。

## 桌面伙伴与群聊气泡

短消息按内容收窄。长消息和 Markdown 表格最多使用所在消息行的 86%，侧边操作栏至少留出 120px。消息行宽度不超过 480px 时，正文可用整行；桌面有悬停设备下主对话操作栏保持悬停浮出：气泡旁仍有空位时紧贴气泡侧边，放不下时带作者行的浮于作者行右侧，无作者行的续发与本人消息贴于当前气泡内底角并避开底角的已读回执（不侵占相邻消息气泡），消息行极窄（不超过 220px，例如 360px 最小窗同时展开侧栏）时悬停条收束为「回应 + 更多」，将引用、话题回复与朗读收纳进「更多」菜单；仅无悬停设备才移到气泡外下方常驻。宽屏布局按用户选择的内容宽度计算消息行。

群聊所有消息定位（个人 @ 提醒、话题列表跳转、引用原文、贴回主群、失败提醒与通知跳转）统一使用同一套临时绝对定位高亮浮层（柔和 `--bot-unread-bg` 浅底、无描边无阴影、平滑淡入淡出，隐藏时不占布局）；不得在群内为不同定位入口混用多套高亮样式。常态消息气泡及其他伙伴页面保持无阴影；显示和消退不改变消息尺寸、留白或滚动位置。

## 用户消息附图

Desktop 与 Mobile 在任务对话中按发送顺序将附图放在同一行。1 张图高 176，2 张高 132，3 张及以上高 104（桌面 px，手机 pt）。从占位、解码到加载失败都保留同一行高。缩略图宽高比夹在 0.7 至 2.4，长截图优先保留顶部，横幅保留中央，极小图在柔和底色中按原尺寸居中。空间不足时横向滚动，桌面仅在有更多图片的一侧显示渐隐，纵向滚轮继续滚动消息流。点开图片仍查看原图。Desktop 上图片地址页面加载不了时（例如还是附件中转地址），显示「图片暂时无法显示」占位，不给重试、不能点开，也不进翻图；消息里的地址更新为可加载地址后，原位显示图片。

Mobile 的文件交付卡片按交付顺序一行一个文件，行高 48pt 起。图片行用 36pt 方形缩略图（居中裁切）代替文件图标，加载前后占位不变，加载失败时退回文件图标；视频行在封面加载好之后换成同尺寸封面，中央叠 18pt 播放标记，取不到封面就一直用文件图标；其他文件显示类型图标，并与缩略图同列对齐。Desktop 的文件交付卡片用同样的缩略图、封面和播放标记尺寸（px）。需要让用户直接看清的图片放在正文，不靠卡片展示。

两端的交付卡片里，每个文件单独操作，互不禁用；Mobile 依次下载，排队的行写「等待下载」，Desktop 同时下载。下载中该行右侧的按钮换成进度环，环内方块表示可取消；百分比在 Mobile 写进文件详情行，在 Desktop 放在按钮提示里。取消或失败后再点，从已下载的进度继续显示，不先跳回 0；还不知道进度时，Mobile 写「连接中」，不写 0%。

## 手机语音输入浮层

按住或点按说话时不再整屏盖住：上半屏只盖一层 `surface` 浅底（浅色 50%、深色 60%），对话仍可读；往下 120pt 过渡带底色渐浓（iOS 同时渐糊），接到底部实底栏。实底栏只放取消、编辑两个 60pt 圆（随字号放大，最大 72pt）、两圆之间的提示和 78pt 发送弧（另加底部安全区），iPhone 上约 218pt，连过渡带不超过系统键盘高度。转写文字贴在实底栏上方、字多了向上长；输入框里已有草稿时，浮层打开就显示草稿，并按插入位置接上正在说的话，所见即将要发出的全文；还没出字时不显示单独的音量条，音量只在发送弧里显示；滑到取消时只淡化文字，卡片保持不透明。iOS 按住途中触摸被系统取消时录音继续，浮层原位变成点按操作，由用户点发送、编辑或取消。iPhone 开启「降低透明度」时整屏改用实色底。iOS 原生 `HoldToTalkOverlay.swift` 与 JS `MobileVoiceOverlayHost.tsx` 保持同一布局。

支持收起的点按说话浮层在转写气泡正上方只放一个淡色向下箭头，不写文字；点按实底栏以上的任意位置（含气泡）或滑动屏幕都会收起。实底栏上只认下滑，气泡文字长到需要滚动时在气泡内滑动只滚动文字。气泡变高时过渡带随气泡上移，箭头不压在对话文字上；收起时浮层淡出。收起后可以滚动对话，录音继续且不弹键盘。输入框使用卡片态，字号、行距和按钮尺寸与平时的输入框一致，实时转写保留原草稿和插入位置，文字区最多五行并在内部滚动，不露出半行。底部依次提供取消、展开箭头、录音胶囊和发送。录音胶囊与 Desktop 一致：中性底色，三根红条随实时音量起伏，后接录音时长；普通听写用同一枚胶囊，开启减弱动态效果时红条不做过渡。展开延续原录音时长，点录音胶囊可结束录音并保留文字，点文字区则结束后进入编辑。录音不设时长上限，只由用户结束，浮层不显示倒计时；录音期间手机保持亮屏。

点发送或松手后，消息立即以正式的用户消息气泡出现，不另做预览样式：任务页直接进入消息列表的最终位置，转写整理完成和真正发出时沿用同一条，不闪动、不重复；新建任务页显示在输入框上方，进入任务时新页面从第一帧就带着同一条气泡，不重播出现动画，文字任何时候都不先落进输入框。这段时间输入框呈现为已清空，发送没成功则文字回到输入框。还没有文字可显示，或点编辑后仍在整理时，在话筒位置显示标准尺寸的转圈。

iOS 任务页输入框的麦克风按钮：点按打开浮层；长按不出现浮层，直接在输入框内录音，样式与收起后的输入框一致，但没有展开箭头。新建任务页和 Android 点按、长按都打开浮层。

## 提问导航（Desktop／Mobile）

- 对话中已隐藏或默认折叠收起的自动化触发消息（合成触发与定时自动化）不进入提问导航；Hook 渠道 IM、跨任务、Orca、插件与已回答提问卡照常保留。
- 「只看我的提问」是全局单一选择，切换任务、重启 App 和切换窗口后都保持。任务只有一种来源时不显示筛选入口、筛选不生效，但不能清除选择。
- Desktop：普通任务采用居中、最高占可用高度 70% 的独立滚动提问导轨，经只读分页索引覆盖全量历史并仅渲染可见窗口；伙伴私聊仍仅基于已加载消息展示刻度。筛选开启时，选中开关始终可见，随导航条整体空闲变淡且仍可点击；关闭时，入口只在指针进入刻度组或键盘聚焦时出现。开关的开合和显示、隐藏都不得移动刻度。
- 两端预览中，只有本人提问使用与用户气泡同色的圆角底框，其他来源不加框；所有消息都加框会让人难以一眼认出自己的提问。
- Mobile：非 Worker 且有本人提问时，任务详情顶部「提问导航」（仍有更早提问时用 N+ 表示已加载条数）与搜索并排；进入同一面板子页，保留半屏／全屏、可返回及下拉关闭。混合来源才在标题下显示「全部｜我的」分段，默认全部，「我的」直接移除其他来源；选择仅本机全局记住。本人气泡至多两行，其他来源署名及图标同聊天、正文次级色一行无框；气泡随内容等距排列，纯附件显示类型图标。标记正在看，切换筛选后取对应范围此前最近提问。普通任务在打开菜单时按需读取只读分页索引，补载更早提问时保持位置。旧设备、伙伴私聊与日程详情沿用已加载历史。点击收起并定位高亮，未加载的提问打开目标附近的独立阅读窗口，可回到最新消息。

## 上次进展回顾（Desktop）

- 只在本机普通任务里显示，位于输入框上方、与输入框同宽，用普通信息卡样式，不用警示色，不自动消失也不抢焦点。标题旁始终标明「自动生成」，正文最多两句，右侧只放一个关闭按钮。
- 对话安静至少 5 分钟且有实质进展才生成；打开任务先显示已存的回顾，停留片刻后才请求辅助模型，不阻塞打开。任务运行时隐藏，关闭后同一段不再出现。
- 回顾是界面辅助信息，不写入对话记录，不发送给 Agent，不提供引用、复制到输入框或继续执行的入口。

## 折叠工作里的命令图片

- Desktop／Mobile：命令步骤新写入的图片，在所属工作段收起时显示在标题下方，取最新 4 张，行高、裁切和横向滚动与「用户消息附图」相同；展开后只在各自步骤里显示，不重复。运行中、读图和截图步骤、伙伴私聊不显示。

## 伙伴主对话的静默轮次（Desktop／Mobile）

- 由内部回信触发、已静默且正常完成的轮次默认折成一行，相邻的合并计数；有收尾正文时同一行露出最近一条的单行预览。点开后按原样显示每一轮，不改动消息记录和模型上下文。
- 以下轮次始终完整显示：用户发起（下一条除外）、用户中途插话、含提问、授权、计划确认、报错、失败或受阻回信、图片、文件、插件卡、有派发没送达，以及仍在运行的。拿不准时不折。
- 用户亲自发起、伙伴只在话题里回复且主对话没有正文的轮次：原消息和话题入口留在原位，只把用时行和派发卡收成一行。必须能确认派发都指向本轮的话题且入口已显示，否则完整显示。
- 话题入口和新建任务的卡片永不折叠，包括内部回信触发的轮次。
- 只用于伙伴主对话。话题、普通任务、分享只读视图和选择分享消息时不折。时间、未读、搜索、定位、引用和相册按未折叠的内容计算。
- 已在屏幕上展开的轮次，等用户停在底部且没有在读、选中文字或手动展开时再收起；读到一半切到后台也不收起。Mobile 上，打开对话时已经铺开的历史轮次原地不动，离开再回来才折叠，不在用户眼前重排。动画可中途反向，减弱动态效果时直接切换。Mobile 上折叠行靠近屏幕底部时，展开的同时列表平滑上移，让内容露出来；折叠行不移出屏幕，手指一碰列表就停。

## 对话工作节奏条

- Desktop／Mobile：每段工作一簇，每步一根宽 2px／2pt 的竖条；思考 2、查看 5（浅墨）、执行 9（中墨）、修改 13（主墨）。只有引擎失败标记、结构化错误、结果开头的报错行或行首非零退出码才标红，且保留原高度；仅提到错误词不算失败。运行中不加专用竖条或循环动效；超出 40 步合并相邻竖条并保留失败色，超过 40 段时合为一簇。
- Desktop：每簇可点击并支持方向键导航，指向或打开时显示胶囊底；指向时其他簇淡到 35%。悬停 200ms 或键盘聚焦显示阶段说明、分类计数、改动文件、首处失败、阶段序号及用时；点击展开并定位首处失败，没有失败时定位首步。此淡化仅用于节奏条，遵循减弱动态效果。
- 展开后两步以上时，首行总览兼作图例，只显示有步骤的分类。Desktop 指向图例时其他竖条淡到 25%，点失败项跳到首处失败；Mobile 图例静态，点标题行展开。不加首次教学。失败判定与阶段汇总以 `messagePresentation.ts` 和 `workActivityProjection.ts` 为准。

## 生成的语义色表与字号阶梯（DS-8）

<!-- BEGIN GENERATED DS-8: numeric-type -->
- **UI 段:{10, 11, 12, 13, 14, 15, 16}px;标题 / 内容段:{18, 20, 24, 28}px。** 下限 10px —— 9px 及以下禁止(再小就不是文字是纹理)。
<!-- END GENERATED DS-8: numeric-type -->

<!-- BEGIN GENERATED DS-8: semantic-colors -->
| Category | Slot | Classic Light | Classic Dark | Primary use |
| --- | --- | --- | --- | --- |
| **Surface** | `--surface` | `#f8f8f6` | `#1f1f1e` | Page Surface (hex form) |
|  | `--surface-hsl` | `60 12.5% 97%` | `60 2% 12%` | Same, HSL triplet — consume via `hsl(var(--xxx))` |
|  | `--surface-elevated` | `#ffffff` | `#2c2c2a` | Card lift / dialogs / popovers |
|  | `--surface-elevated-soft` | `#e5e5e5` | `#2c2c2a` | Disabled-state Card |
|  | `--surface-card-ivory` | `#faf9f5` | `#2c2c2a` | Slightly warm ivory Card (Settings) |
|  | `--surface-chip` | `#e5e5e5` | `#3c3c3a` | Chips / pills / selected rows |
|  | `--surface-chip-alt` | `#e5e5e5` | `#2c2c2a` | Chip variant that collapses to Card in Dark |
|  | `--surface-hover` | `#e5e5e5` | `#3c3c3a` | General hover bg |
|  | `--surface-hover-soft` | `#f8f8f6` | `#3c3c3a` | Soft hover bg |
|  | `--surface-hover-hsl` | `0 0% 90%` | `60 2% 23%` | Hover, HSL form |
|  | `--surface-on-card` | `#ffffff` | `#1f1f1e` | Dark foreground on CTAs / checked icons |
| **Border** | `--border-default` | `#d7d7d4` | `#3c3c3a` | This spec's Board 1px border |
|  | `--border-default-hsl` | `60 3% 84%` | `60 2% 23%` | Board, HSL form |
|  | `--border-shadcn-hsl` | `0 0% 90%` | `30 4% 28%` | shadcn input/border HSL |
|  | `--border-transparent-mixed` | `transparent` | `#3c3c3a` | Single-side borders (progress track etc.) |
| **Text** | `--text-primary` | `#262626` | `#d4d4d4` | Primary headings / body |
|  | `--text-primary-hsl` | `0 0% 15%` | `0 0% 83%` | Primary, HSL form |
|  | `--text-primary-on-dark` | `#262626` | `#ffffff` | Inverse text (stop-button icon etc.) |
|  | `--text-primary-emphasis` | `#1a1a1a` | `#d4d4d4` | Plan emphasized primary text |
|  | `--text-primary-inv` | `#1a1a1a` | `#ffffff` | Plan-action approve text |
|  | `--text-primary-body-strong` | `#525252` | `#d4d4d4` | Plan content body, strong |
|  | `--text-secondary` | `#737373` | `#a3a3a3` | Secondary text / icons |
|  | `--text-secondary-cross` | `#a3a3a3` | `#a3a3a3` | Lighter cross-theme secondary |
|  | `--text-secondary-mid` | `#525252` | `#a3a3a3` | Muted body text |
|  | `--text-tertiary` | `#a3a3a3` | `#737373` | Tertiary text / metadata (never placeholders — use --text-placeholder) |
|  | `--text-tertiary-stone` | `#737373` | `#737373` | Cross-theme Stone tertiary |
|  | `--text-tertiary-mid` | `#525252` | `#737373` | Mid-gray tertiary |
|  | `--text-tertiary-hsl` | `0 0% 45%` | `0 0% 64%` | Secondary tier (`--text-secondary`), HSL form — sidebar muted / welcome text |
|  | `--text-disabled` | `#d4d4d4` | `#525252` | Disabled / failed |
|  | `--text-disabled-tertiary` | `#a3a3a3` | `#737373` | Disabled placeholder variant |
|  | `--text-placeholder` | `#c4c4c4` | `#525252` | Unified placeholder slot (lighter than tertiary — reads as empty); chat/ask/settings/plan-action-fb inputs all resolve here |
| **Accent** | `--accent-cta-bg` | `#262626` | `#ffffff` | Inverse CTA bg |
|  | `--accent-cta-bg-pure` | `#000000` | `#ffffff` | Pure CTA bg |
|  | `--accent-emphasis` | `#262626` | `#d4d4d4` | Settings primary button etc. |
|  | `--accent-soft` | `#262626` | `#ffffff` | Soft accent (folder button etc.) |
|  | `--accent-hover` | `#262626` | `#e5e5e5` | CTA pressed/hover |
|  | `--accent-pure-cta-fg` | `#ffffff` | `#000000` | Pure-inverse CTA text |
<!-- END GENERATED DS-8: semantic-colors -->
