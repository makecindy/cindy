# 配置分层与 override 契约

> **状态**：权威开发规则（authoritative）
> **读取时机**：新增或修改 Settings UI、配置文件、本地偏好存储、运行时 profile，或
> agent／MCP／provider 相关开关之前
> **适用路径**：`apps/desktop/src/renderer/components/settings/**`、
> `apps/desktop/src/main/app-settings/**`、
> `apps/desktop/src/main/**/*{settings-store,SettingsStore,settingsStore}*`、
> `apps/mobile/src/settings/**`、`apps/mobile/app/settings/**`、`apps/mobile/app/settings.tsx`

本规则适用于所有用户可配置项。Cindy 允许用户高度定制，但**默认配置承载创作者品味，
是产品体验的一部分**——不是让每个选项都堆进设置页。产品边界见
[`../product-rules/core-product-principles.md`](../product-rules/core-product-principles.md)；
进入 Settings UI 的配置还必须遵守
[`../design-rules/cindy-design-system.md`](../design-rules/cindy-design-system.md)（主题
token）与 [`engineering-conventions.md`](engineering-conventions.md)（i18n）。

> **增量适用原则**：约束新增和正在修改的配置项，不要求为统一形式专项重构存量配置。

## 1. 可见性分层

新增／修改任何可配置项前，先判断它属于常规设置、高级设置、隐藏配置还是内部常量；不要
因为技术上能配置就放进 Settings 外层。

- 只有大多数用户经常需要理解并调整、且无需理解内部实现的选项，才默认可见。
- 低频、专业或误改成本高的选项进入高级设置。
- 有定制价值但不值得占用 UI 注意力的选项进入配置文件、本地配置存储，或由 agent 通过
  自然语言修改。
- 涉及产品语义、安全边界、数据契约或核心体验的不变量保留为内部常量。
- 设置页只直接展示推荐用户了解的项（2026-10-02 裁决）：每个设置项分四档——直接展示 →
  所在分类页底部默认折叠的「高级」→ 不做 GUI、跟 Cindy 说 → 内部常量。「高级」是每个分类
  页里的折叠区，不做把整类设置堆进去的独立页面；分类沿用现有结构与名字，只合并明显重复的，
  不为精简大幅压缩分类数；「只能跟 Cindy 说」的项保持少量；新增设置项不默认加可见开关。

## 2. 默认值与用户 override 分离

截图翻译目标默认跟随当前界面语言，目标语言列表独立于界面支持的语言。
用户在截图或长截图编辑器的 Cindy 菜单中改选语言后，按本机客户端保存显式覆盖；
选择「跟随界面语言」删除覆盖。菜单展示本次目标，截图交接携带该目标快照，避免
进入任务时被后续偏好变化改写。实现见 Desktop 的 `shared/screenshotTranslation.ts`
与 `main/region-screenshot/translationPreferences.ts`。

- 每个配置项都必须能判断是否被用户显式自定义。
- 运行时以「系统默认值 + 用户 override」合并出有效值；持久化只记录 override 与必要的
  自定义标记，**不把完整默认配置复制进用户配置**。
- 未自定义的用户随版本获得新默认值，已自定义的用户保留自己的选择。

桌面显示语言按本机资料目录保存（`display-language.json`）。首次打开时沿用当前窗口已有的
有效 `localStorage.language`，并在之后启动时把已保存的选择同步回该键，供旧版和迁移助理
读取。保存异步等待落盘确认，显式选择「跟随系统」也会记住。迁移助理在写锁内确认本机
尚未设置语言才导入。辅助窗口收到实际显示语言时只更新本窗。

### 完整主题与外观设置

Desktop 的 `main/appearance/service.ts` 是唯一外观覆盖所有者；
`appearance-settings.json` 只保存明确覆盖。仅选中新主题包时，有效值依次为内置默认、
主题包的内存默认层、用户或已批准固定能力的明确覆盖。主题包不把默认值复制成覆盖，
也不直接写 DOM；`renderer/appearance/AppearancePresenter.ts` 和原壁纸消费者统一投影。
插件不提供／注册主题；固定字体、壁纸、阅读样式等操作保留原调用、声明、批准和资源校验，
其最终写入复用相同的定义转换与原子设置存储。

主题模式／家族继续由 renderer localStorage 的 `theme` / `theme.familyId`、原
`setTheme` / `setFamily` 和跨窗口 storage 同步持有，不迁入宿主。内置主题、旧 loose
JSON 和无包用户保留原启动、切换、重置、落盘及回滚行为；旧 loose 的未知 `appearance`
字段仍忽略。升级不操作时保留原主题与字体、壁纸。

Host 启动时没有主题包投影；renderer 按当前选择先同步应用配色和用户原字体、壁纸，再
通过现有 `selectTheme` 异步准备包资源。投影只在内存，旧文件里的 `themeSelection` 忽略。
主动选中新主题包时，先通过同一入口准备，成功后才提交原选择与配色；失败只提示，
不写 localStorage，不切换配色。沿用在途请求身份丢弃迟到结果；Agent 回执确认实际结果。
从主题包切回内置或 loose 才撤掉包默认层；从未选包的用户不发准备或清理 IPC。
只有主题包生效时，单项恢复删除相应覆盖并跟随包默认；没有主题包时仍按原静态默认写入。

v2 主题包文档可带 `decorations`（`shared/themeDecorations.ts` 解析），只含路径数据、数字和颜色，
不进入外观覆盖链：renderer 的 `themes/theme-service.ts` 与配色同步写入单张生成样式表
`#theme-decorations`（`themes/decorations.ts`），组件只暴露 `themes/decorationHooks.ts` 的稳定
挂点；签名由 `ThemeSignature` 在启动品牌画布书写一次、新建任务页静态展示。`row.selected.glideMs`
由 `themes/decorationGlide.ts` 实现：主题选用时才挂一个只看 `data-theme-decor-state` 的属性观察器，
外加 `data-theme-decor-pane`（侧栏、设置导航）内的指针与导航键监听（输入时先记下起点行，点击可能
先重排列表）；选中项在同一 pane 内移动时用临时覆盖层只动画 `transform`，落地行自身装饰隐藏到落地。
内置、loose 主题
和 v1 包不带装饰；装饰内未知字段忽略以兼容更新的包，某个槽位的已知字段非法时只丢弃该槽位，
主题其余部分照常生效（校验脚本仍报错）。回归入口为 `packages.test.ts`、`theme-service.test.ts`、
`ThemeBrandLockup.test.tsx`、`LoginHandoffContext.test.tsx`（签名替换 wordmark 不阻塞启动衔接）和
`decorationGlide.test.ts`。

全量恢复仅清外观覆盖，不重置主题模式或家族。字号恢复不清字体家族，壁纸恢复不清字体。
密度／动效默认 1，不添加可见设置项；动效服从系统减少动效。主题格式与素材限制见内置
`cindy-theme-creator` 的 package-format.md；回归入口为 `useTheme.test.tsx`、
`appearanceSettingsStore.test.ts` 和 `packages.test.ts`。

已知限制：没有选用主题包时，用户或插件显式设置为与 Cindy 默认值相同的外观项
（例如 `uiSize=14`、`wallpaperMotion=static`）不会记为覆盖；之后选择主题包时，
这些项目会采用主题包的默认值。此行为保留现有覆盖设置与“恢复默认”的语义。
主题包目前没有原生卸载入口，可以通过“打开目录”手动移除。

模型资料的系统层再区分公共默认、供应商默认、供应商实报与服务端明确修正；用户覆盖始终最高。
发现快照和用户字段分开持久化，详见 [模型资料优先级](../product-rules/model-metadata-precedence.md)。

### 自动任务的单次模型选择

绑定已有对话的自动任务，其模型、来源、推理档位与 Fast 仅用于该次运行。
选择器始终展示用户的选择；运行结束不切换运行模型、不重建或整理上下文。
仅在下一次实际发送时落实最终选择的模型；新的自动任务指定模型时直接应用该模型，
不先恢复用户模型再切过去。权限与计划模式保持原有语义。
跨引擎继续使用已有历史交接机制，不回滚原生会话检查点。
保存的用户选择需能跨进程恢复；恢复失败保留它，下次发送前重试，不能悄悄沿用自动任务模型。
用户在运行期间主动改选的模型优先；修改推理档位与 Fast 更新用户配置，不改正在运行的自动任务。

<a id="模型可见性2026-09-13-用户更正"></a>

### 模型可见性

显示开关的有效值是 **用户显式 override ?? 当前目录 defaultEnabled**。此条只约束模型显示开关。

- 目录下发哪些默认开、哪些默认关，没拨过开关的路线一律跟随。目录后来新增的默认开模型
  要显示出来；客户端不得把「没有开关记录」做成全关。
- 用户手动开过或关过的写成 override，升级不清、不覆盖。
- 「恢复默认」只删除本次点名路线的 override，重新跟随当前目录。
- 收藏、历史选择、引擎偏好不能当成开关。
- 桌面、IM 与远端用同一套 override；没 override 的路线由各端按当时目录 defaultEnabled 计算。

#### 隐藏与停用是两根轴（2026-11-19）

供应商和单款模型各有两个互不牵连的设置，两级用同一组词：

| | 在模型选择器中显示 | 停用 |
| --- | --- | --- |
| 管什么 | 只管给人挑的清单里列不列 | 新任务和后台功能能不能用它 |
| 供应商 | `model-disable-prefs.json` 的 `hiddenProviders`，投影为 `ProviderView.hidden` | 同文件的 `disabledProviders`，投影为 `suspended` |
| 对话模型 | 上文的显示开关（renderer 可见性 override） | 同文件的 `disabledModels` |
| 功能型模型（图片、视频、语音、向量、决策、重排等） | 不提供，它们本来就不进模型选择器 | 唯一的「启用」开关 |

- 隐藏不是准入。被隐藏的供应商或模型，已在用它的任务、辅助模型链、后台功能、收藏和显式点名
  照常使用；路由、来源解析和准入守卫一律不读隐藏标记。只有带可见性过滤的清单派生
  （`deriveModelList` 传了 `isVisible`）把隐藏的供应商当作未显示。
- 供应商隐藏单独存一个标记，不改写名下逐模型的显示开关：取消隐藏后原样恢复，目录新增的模型
  也不会绕过隐藏重新出现。
- 隐藏不影响分享：写入隐藏不走「先撤销云端备用分享」那一步（那一步只属于收窄调用权限的停用），
  服务器不可达时也能隐藏和取消隐藏。
- 存下来的东西照常解析：收藏和最近按「常规清单 ∪ 被隐藏的模型」解析，隐藏只决定常规分组里列不列。
  Desktop 选择器、其他电脑的目录和 Mobile 选择器同一口径。
- 功能型模型的恢复不看聊天登录：只配了图片 API 密钥、没登录聊天订阅时图片通道照常可用，被停用的
  功能型模型只要供应商没有被整体停用就能重新启用。对话模型仍要求聊天连接。
- 隐藏的东西必须找得到：模型选择器在列表末尾有可展开的「已隐藏」，搜索也覆盖它，见
  [统一模型选择器 §1.2](../product-rules/model-selector-unified.md)。
- 「全部启用」只清停用，不动隐藏；删除供应商时两者一并清除。
- 功能型模型的开关写停用轴。升级前被旧显示开关关掉的功能型模型继续显示为关，打开时把旧记录
  一并拨回，不做批量迁移。
- 其他电脑上的供应商同样两项，按 `remote:[设备, 供应商]` 记在本机，只影响这台电脑。
- 由插件提供的供应商（插件引擎，2026-11-22）同样两项，并可逐模型关闭、改这台电脑上的显示名，存在单独的
  `plugin-engine-prefs.json`，不写进上表的 `model-disable-prefs.json`：层级为按账号的本机 override，默认是插件声明的
  名称、显示、启用、全部模型开启，未改过的用户始终跟随插件声明；恢复默认即删除对应字段。停用是准入（新任务、换引擎、
  自动化、Worker、其他电脑与受邀者都不能用），隐藏只让它不进模型选择器；模型选择器暂时没有它的「已隐藏」展开区。
  字段与兼容约定见[插件引擎协议记录](protocol-compatibility/plugin-harnesses.md)。
- 已有的停用记录升级后保持停用，不自动改成隐藏。停用条带上的「改为隐藏」一步完成两项修改。
- 设置页左栏把已隐藏和已停用的供应商各收进一个分组，排在列表末尾，标题带数量，默认折叠且每次打开
  设置页都从折叠开始。常规列表因此只剩模型选择器里会出现的来源。正在看的供应商被隐藏或停用后保持
  选中，所在分组自动展开一次；默认选中优先落在还在用的供应商上。「我分享的供应商」保持原样，不拆进
  这两个分组。分组内的行不再重复「已隐藏／已停用」注记，仍可在组内拖动排序。

实现见 `packages/model-providers/src/disableOverrides.ts`、`modelList.ts`，
`apps/desktop/src/main/maker-host/model-disable-store.ts`，以及设置页的 `ProvidersSection.tsx`、
`UnifiedModelList.tsx`、`OwnRemoteProviders.tsx`。回归见 `disableOverrides.test.ts`、
`model-disable-store.test.ts`、`providerHandlers.test.ts`、`modelManagementActions.test.tsx`、
`unifiedModelPanelRendering.test.tsx`，界面核对用 `pnpm ui:check --page model-categories --case two-axes`
与 `--page provider-listing-consistency --case hidden-provider,hidden-provider-settings`。

已知范围：「已隐藏」展开区目前只在 Desktop 的统一选择器里有。Mobile 选择器、IM `/model` 卡片与旧版
分段列表按同一规则收起隐藏的供应商，但还没有展开入口；Mobile 上以及其他电脑上被隐藏的供应商，
在选择器里通过收藏和当前任务保留。

实现核对须区分上游原始目录与执行端活动目录：当前仍有客户端精简陈列投影，见
[已知实现差异](model-catalog-maintenance.md#visibility)。该说明不是对本节合同的豁免；
不得仅因代码仍在筛选就反向修改产品规则，也不能未验证便声称两者已一致。

### 辅助模型的直接调用

辅助选择复用统一模型面板，但不显示 Agent 配置；仅列出已有直接调用支持的来源。
本机 OpenAI 订阅与聊天使用同一账号池模型目录；每次轻量请求按所选供应商分配账号，
复用现有 OAuth 读取及发送前校验，结束后释放占用，不启动 Agent、不绑定聊天上下文。
Claude 订阅仍只供内置 Claude Code CLI 使用，不进入直接辅助调用。
开发阶段曾保存的 `remote-cat:` 记录保留为不可用项，供用户移除或替换；文本、审核、
语音及插件跟随辅助链时跳过该来源，绝不降级为同名本机来源。原生辅助执行及进程复用不在本次范围。

辅助模型的自定义 HTTP 连接按实际文本调用能力准入，不继承聊天引擎因兼容模式产生的
默认关闭状态。候选默认可见；连接模型配置中显式保存的 `defaultEnabled` 和用户显示
override 仍然优先。供应商／模型停用、退役、付费准入和凭证检查继续生效。
内置及原生订阅适配器保持原有默认规则。

选择记录继续使用 `cat:<连接>:<配置来源>:<模型>`；新增 `pi` 来源只标识连接与凭证，
不启动 Pi，也不要求其实现 `Agent.oneShot`。已有 Codex / Claude Code 记录及轻量档位
原样读取，不迁移或重排。候选和执行共用逐模型 HTTP 协议解析，未支持的 SDK 协议不列出。
插件自行钉选继续沿用既有候选规则（含主干已支持的 Pi 路由）；上述直接调用的默认准入
只用于辅助模型。插件跟随辅助模型链时使用用户已经保存的选择。
语音润色继续遵循现有的 OpenAI / Cindy AI 白名单，不因辅助模型候选扩大而新增通道。

实现与回归：`apps/desktop/src/main/utility-model/directTextRoute.ts`、
`__tests__/auxiliaryDirectRoutes.test.ts`、`__tests__/oneShotCandidates.test.ts`。

### Codex 服务器压缩

设置 → 个性化 → 上下文压缩提供一个开关，按本机 data owner 保存到
`codex-compaction-settings.json`。默认 `serverEnabled: null` 保留原生选择与失败后的
摘要回退；显式 `false` 对现有 OpenAI/Cindy Codex 远程压缩身份选择 `cindy_summary`，
显式 `true` 允许已保存的摘要任务恢复服务器压缩。恢复默认删除 override。
设置在本机 Codex 启动/恢复时读取，不打断正在运行的轮，不切模型、不改写历史。
第三方供应商、SSH 和受托访客任务保持原策略。设备互联执行由执行端读取自己的设置；
此本机设置不新增远程全局写权限。兼容旧宿主/缺省依赖时保留原行为。
回归：`compaction-settings-store.test.ts`、Codex `index.test.ts` 的 native compaction
identity / canonical account history 场景，以及
`provider-compatibility.integration.test.ts` 的原生开关往返与历史保留验证。

### Codex 原生 TOML 的 UTF-8 BOM

本机 Codex 配置读取（自定义上下文目录、插件桥接、上下文窗口、Browser companion 与
历史归档定位）只容忍文件开头的**一个** UTF-8 BOM；profile TOML 使用同一解析规则。
不 trim、不移除字符串中的 BOM，不把双 BOM 或其余损坏 TOML 当作空配置。
各入口原有的抛错、告警或不可用语义不变。

兼容只发生在解析内存副本，不为恢复启动而重写配置；插件追加仍保留原始文本（包括
BOM、注释和用户值），并用原始快照参与现有原子写入的并发比对。
随包原生 Codex `0.166.0` 已用隔离 home 实测接受单前导 BOM，因此启动仍读取原文件，
不需要另存无 BOM 配置或迁移凭证。
实现见 `maker-host/codex-config-toml.ts`；回归见 `codexCustomContextCatalog.test.ts`、
`codexGlobalPlugins.test.ts` 与隔离 home／回环供应商的
`codexContextSwitch.native.test.ts`（真实 `CodexAgent` 建会话、发送及冷恢复）。

## 3. 默认值演进与迁移

### 模型上下文与压缩（2026-10-27）

上下文圆环集中展示状态；任务窗口档位及模型设置入口只放在「调整窗口」展开区。
任务档位会随任务保存，不称作一次性「临时设置」。模型窗口仍同时约束任务上限，本次不放宽。
自动压缩设置归入供应商的模型详情高级区域，不再在个性化按 Harness 陈列。
压缩比例按供应商连接与模型保存，桥接前缀按供应商路由声明归一，同一模型的所有 Harness 共用。
默认统一为 90%；仅保存显式覆盖，恢复默认删除覆盖。比例等于默认值（90）等同恢复默认：
不落覆盖、也不标「已自定义」（用户 2026-10-29 指出拖回 90 仍显示已自定义）。
用户于本次方案复核后明确选择统一策略，
旧 Claude Code/Pi 全局比例退出运行时生效链路，原文件保留但不迁移成模型覆盖。
不再显示「沿用原有策略」或按 Harness 分列的比例。已有窗口上限和任务预算语义不变。
统一自定义范围为 50–95%，由各引擎适配；Codex 使用原生 token 阈值和逐模型目录，
Pi 使用逐模型 reserveTokens，Claude Code 同步原生环境与 host 判断。
比例按 1% 连续可调（用户 2026-10-29 裁决：恢复旧版 50–95 的 1% 粒度），
模型详情高级区用滑杆给出整段区间，不再只列 50/60/70/80/85/90 六档。
运行中的生成不被中断，复用已有模型设置刷新/回合边界处理；界面不得将新偏好冒充在途实际值。

- 默认值变化时，分别说明新用户、未自定义老用户、已自定义老用户的行为。
- 迁移必须基于「是否自定义」的状态判断，**不得通过旧值猜测用户意图**；只有历史数据缺少
  自定义状态时才允许一次性兼容迁移，并在代码或 PR 中说明判断依据与风险。

### 事件音效与系统通知

任务胶囊开启（且选定显示器可用）或系统实时活动正在接管提醒时，统一由主进程通过
`AgentIslandService.ownsTaskAlert` 仲裁接管，不再另弹系统通知，**与事件音效总开关是否开启、
单个事件是否选为「无」（`builtin/none`）无关**；仅开系统实时活动时，出错因无实时活动样式仍发
系统通知。renderer 只校验全局系统通知总开关与远程任务口径，不凭本地保存的胶囊开关提前吞掉
`channels.desktop`，确保选定外接屏断开期间本机任务也能正常回退系统通知。关闭事件音效或把某
事件设为「无」只表示不播放 Cindy 的 8-bit 音效，不重新放行系统通知弹窗。

当某条任务系统通知确实需要弹出时（例如仅开系统实时活动时的出错通知、选定外接屏断开期间的
回退通知，或主进程直接发出的提醒），主进程在系统通知创建出口按事件决定 `silent`：该事件已
配置内置或自定义音效且对应界面会播放该音效时置为静音，避免与事件音效叠音；否则保留系统通知音。
没有会话的提醒（如未创建会话就失败的定时任务）没有事件音效可替代，群聊回退消息也不触发任务音效，
二者沿用系统通知声音。实时活动原生 alert 保持无声；已有完成事件去重、免打扰和历史恢复静音规则不变。
实现见 `AgentIslandService.ownsTaskAlert`、`hasAgentIslandNotificationSound`、
`AgentIslandService.shouldSilenceTaskNotification`、`sessionEventNotification` 与 `notificationService`。

## 4. 恢复默认

- Settings 中「恢复默认」的语义是**删除对应 override、重新跟随当前版本默认值**，而不是
  写入一份静态默认值快照。配置组与整体设置页应提供相应粒度的恢复入口。
- 用户通过 agent 要求恢复默认时同样删除 override。

## 5. 隐藏配置也是正式契约

- 隐藏配置必须有清晰 schema、字段说明、取值约束和安全边界，不能依赖零散分支或隐式
  约定。
- agent 修改配置时，只有用户明确要求才写入 override，不得把当前默认值固化回用户配置。

### Pi 自定义 Chat 线路的存储与长缓存能力

当指定连接和型号因 `store`（#11023）或 `prompt_cache_retention`（#12771）被上游拒绝时，
可在执行端当前 owner 的
`model-catalog-overrides.json` 中合并以下稀疏覆盖；保留该文件的其它内容，不编辑临时
`models.json`。键使用活动目录的连接 ID（URL 编码）与原始模型 ID，不使用显示名称。

```json
{"version":1,"patches":{"connection-id:gemini-4-hydrogen":{"perAgent":{"pi":{"supportsStore":false,"supportsLongCacheRetention":false}}}}}
```

如果上游拒绝 `prompt_cache_retention`，将 `perAgent.pi.supportsLongCacheRetention`
设为 `false` 即可让 Pi 的 Chat 请求省略该字段。它只接受 `false`；删除后恢复 Pi 原生判断。
两个覆盖独立，只设置上游需要的字段。

`supportsStore` 只接受布尔值，且只允许写在 `perAgent.pi`；`base`、其它引擎及字符串值
均会使该条覆盖隔离。只在自定义供应商的 Pi `openai-completions` 启动投影中生效：
`false` 让 Pi 不发送 `store`，`true` 保留 Pi 对该字段的原生发送行为（不是要求保存回复）。
该字段与现有兼容元数据合并，显式覆盖优先；不改端点、认证、路由、工具或思考档位。
未配置的连接和型号保持原行为，不按 TrueFoundry 名称或 Gemini ID 推断兼容性。

手改文件后，先刷新模型目录，再重启该任务的 Pi 运行实例；也可等待在途请求结束后重启
执行端 Cindy。仅重启 Pi 不会重新读取覆盖文件，仍会使用内存中的旧目录。
恢复默认删除这一个字段，并按上述步骤重新加载；它随连接/型号 ID 保存，更改该连接的
上游后应重新核对或删除。
这不是服务端目录字段，不自动下发或修改用户的故障连接；旧客户端隔离不认识的条目，
文件原文保留。无需服务端或自建中转改动，手机控制同一执行端时沿用其配置。
实现为 `localCatalogOverrides.ts` 与 `pi-native-catalog.ts`，持久化、投影和真实 Pi 回归分别见
`model-catalog-override-store.test.ts`、`piNativeProviders.test.ts`、`piGoogleChat.e2e.test.ts`。

### Pi Chat 工具 ID 上限

官方 OpenAI Chat 端点 `https://api.openai.com/v1` 在生产启动投影中默认声明 64 字符
工具 ID 上限。仅按实际端点和 `openai-completions` API 判定，不按模型名、显示名或
保存的预设推断；Responses 保留原生处理，未知网关不自动继承此声明。

已确认受同样限制、且允许改写工具 ID 的自定义网关，可使用上述同一持久覆盖文件：

```json
{"version":1,"patches":{"connection-id:production-chat":{"perAgent":{"pi":{"maxToolCallIdLength":64}}}}}
```

仅接受 `64` 或 `null`，仅允许 `perAgent.pi`，且只对 Chat API 生效。`null` 明确关闭
缩短，删除字段恢复端点默认。不要给依赖签名 ID 的 Gemini 线路配置 `64`。
字段随连接和模型身份保存，刷新目录并重启 Pi 后生效；不修改临时 `models.json`，
不自动改写用户配置。更换上游时应重新核对或删除这项覆盖。配置合并、owner 隔离和
旧客户端未知条目的处理与上节一致。真实生产配置到 HTTP 的覆盖见
`piGoogleChat.e2e.test.ts`，别名和未知线路保护见 `pi-agent.integration.test.ts`。

### 请求体积控制

`XDT_REQUEST_SIZE_CONTROL_DISABLE` 是 Desktop／Node Host 宿主进程的隐藏环境开关，不新增
设置页或持久化 override。默认开启请求体积控制；只有值为字符串 `1` 时才关闭，未设置或其他值
均保持开启。修改启动环境变量后须重启宿主，新的环境才会进入该进程。

关闭后 HTTP 回到原有入口超限／上游 413 附件恢复路径，不启用新的主动重放和预算学习；
Codex 的回退上限为 **42 MiB**，不会恢复到原来的 128 MiB，Claude Code／Pi 仍为 32 MiB。
**图片压缩不受此开关控制**，已注入的图片预处理继续运行。完整阈值、恢复与归属边界以
[模型请求超限时的附件恢复](media-storage-and-protocols.md#模型请求超限时的附件恢复)为正本；
实现入口为 `oversizedAttachmentRecoveryCore.ts` 的 `createRequestSizeController`。

### 代理图片压缩

`XDT_IMAGE_COMPRESSION_DISABLE` 是 Desktop 与 Node Host 的隐藏进程环境开关，不进入设置页或
持久化配置。未设置时默认开启；仅字符串 `1` 关闭，其他值不关闭。移除该环境变量恢复默认。

开关只控制本地代理的图片预处理（`prepare`）及单张图片超限后的进一步压缩（`tighten`）；
关闭时保留输入图片，不调用编码器，也不复用已缓存的压缩结果。它不控制附件的
`image-resizer` 缩图，与 `XDT_REQUEST_SIZE_CONTROL_DISABLE` 控制的请求体积恢复互不替代。
每次调用都读取宿主进程当前的环境值；从外部修改启动环境后，需要重新启动宿主才能带入新值。

实现与回归见 `apps/desktop/src/main/maker-host/inlineImagePreprocessor.ts` 及
`__tests__/inlineImagePreprocessor.test.ts`。

### 全局快捷键

`XDT_DISABLE_GLOBAL_SHORTCUTS` 是 Desktop 的隐藏进程环境开关，适用于开发版（含
`--isolated` 沙箱）与打包版，不进入设置页或持久化配置。只有值为字符串 `1` 时才跳过
语音输入与区域截图的全局快捷键注册，未设置或其他值均保持原有行为。修改启动环境后
需重启进程；移除开关后重启即恢复用户已保存的快捷键，不清空或写回设置。
经 `restart:desktop:remote` 新开 Terminal 启动时，启动器会将此变量转发给开发进程。

语音输入的 Electron 全局注册、macOS 修饰键／功能键原生监听、Windows 原生监听及其
功能键保留注册均会跳过；区域截图同样跳过全局注册。主动跳过视为成功，不报快捷键占用、
不重试恢复或提示重启。每个进程仅记录一行 info 日志，由语音输入初始化入口统一记录。
输入框麦克风按钮、长按输入框、renderer 内的按键处理与浮层 Escape 等临时快捷键不受影响。

实现入口：`apps/desktop/src/main/voice-input/global.ts` 的 `setVoiceInputGlobalShortcut`、
`recoverPendingNativeShortcutRegistration` 与 `registerGlobalVoiceInputIpc`，以及
`apps/desktop/src/main/region-screenshot/index.ts` 的 `syncShortcut`。
启动环境转发见 `scripts/restart-desktop-remote.mjs` 的 `devEnvEntries`。

## 6. 设置搜索与页面定义

设置页新增、改写设置控件时，使用 `defineSettings` 声明稳定 ID、分类、定位锚点、
标题／说明 key、选项以及可见条件；静态定义放在设置目录的 `*.settings-search.ts`，
以默认模块的 `entries: Object.values(命名定义集合)` 接入自动发现。
页面通过 `useSettingDefinition` 复用文案与选项，将 `anchorProps` 放在实际设置行上、
`controlProps` 交给对应控件。定义文件保持轻量，不加载 React 组件、IPC 或用户配置，
未打开的页面同样可搜索。现有快捷键直接由 `APP_SHORTCUT_DEFINITIONS` 生成索引。

复杂页面可直接引用命名定义的 `titleKey` / `descriptionKey` / `options`，保留已有的
翻译参数、动态选项和控件组合；定位用 `id={definition.targetId}`，控件用
`data-setting-id={definition.id}`。两种写法共用同一份静态定义，均由门禁检查。
动态设备、账号、模型列表复用原有运行时数据源，搜索登记其所属设置入口；不把用户数据
复制到静态索引。复用的选择器在调用处绑定对应定义，不用操作按钮豁免设置控件。

`pnpm check:settings-search` 对照 Git HEAD 检查工作区；CI 用事件的可信 base SHA。
新控件及改写过的控件必须绑定已接入索引的定义；已迁移文件检查全部控件。
新增的设置标题、说明、选项标签翻译 key 也必须进入索引，避免复用旧控件时只改文案而漏登记。
未迁移文件仅保留与基准完全相同的旧控件，不维护可被手工上调的豁免基线。
取消、重试等普通操作可用 `data-settings-search-action` 说明具体理由，不得用它豁免设置项。
检查覆盖设置目录及通用页引用的伙伴设置；新增外置设置组件或特殊控件时需同步扩展检查范围。
静态检查不能判断文案语义或任意自定义控件，仍须 review 核对真实设置入口。
已登记的自定义选择器还需将调用方的 `data-setting-id` 传到实际 DOM；门禁同时读取组件
实现，检查参数转发，不能仅凭调用处绑定放行。新增自定义控件时同步登记此检查并验证真实渲染。

现有非空设置索引模块已统一为命名的 `defineSettings` 集合；快捷键继续附加原有快捷键
注册表生成的条目。常规行示例见 `AdditionalSettings.settings-search.ts`，复杂页面和选项
示例见 `AppearanceSection.settings-search.ts`、`LanguageSection.settings-search.ts`。
新增设置在所属集合声明后由页面复用，不另建手工索引副本。空的退役分类模块不制造设置。
搜索词回归通过真实翻译调用生产搜索函数，
定位回归验证异步挂载后的实际滚动；跨文件锚点合同进入 guard tier。

页面补验用 `pnpm ui:check --page settings-search --case all --theme all`：挂载真实
`SettingsView`，滚动长页面、展开折叠项，并通过侧栏搜索检查目标高亮与可见位置。
账号和宿主响应为隔离数据；远程连接另有登录态场景，灵动岛模拟平台能力。
这类检查不代表原生权限、持久化、真实连接或 macOS 原生行为已验收。

可见性必须与页面一致；新增平台能力条件时同步扩展 `SettingsSearchContext`。
已知常用别名作为定义的一部分维护，不把中文逐字 OR 匹配当作分词。

## Review 清单

1. 新配置的可见性层级选对了吗？是否因“技术上能配”就塞进了设置页外层？
2. 有效值是否由「默认 + override」合并？持久化是否只存 override 而非完整默认？
3. 默认值变化的迁移是否基于「是否自定义」，而非用旧值猜意图？
4. 「恢复默认」是否删 override 跟随版本，而不是写静态快照？
5. 隐藏配置是否有正式 schema 与安全边界？agent 是否只在用户明确要求时写 override？

实现／PR 说明至少写明：配置层级、默认值及推荐理由、override 如何记录与识别、未自定义
用户如何跟随新默认、恢复默认会清除什么。

## 作答文风与默认提示词

文风选择仅在显式选中「文言」界面时显示；普通语言忽略旧版保存的特殊文风。
默认普通作答及文言下的「照常作答」不附加任何语言／文风说明，也不注入取消文风的提示。
文言默认的「雅正文言」属于主动启用的文学模式，仍附加对应说明。

特殊文风只约束当前轮，普通发送与插话每次带上本轮说明，不走环境说明去重；
IM 不附加语言／文风说明。固定 system prompt 不因这个设置改变。
既有原生历史不可事后清除，旧版本留下的跨轮文风指令仍可能影响已有会话；不自动重置会话。
回归从 `uiLanguageErrorNote.test.ts`、`makerSendTransaction.test.ts` 与
`hook-control/__tests__/session-runner.test.ts` 进入，验证实际发送文本而非推断模型输出。

## 自定义 MCP 的统一范围

设置 → 工具 → 外部工具和 `request_mcp_setup` 使用同一配置入口，按当前账号保存在本机。
HTTP、SSE 和本地 stdio 都经现有 MCP Host facade 提供给 Claude Code、Codex、Pi。
stdio 属于专业配置：在现有添加表单选择传输类型后填写 `command`、`args`、`env`，
不增加默认开启项或独立常规设置。保存由受信 Desktop 表单发起，表示允许以当前系统账号执行
该程序；使用 SDK 的 stdio 启动方式，初始目录为用户主目录，不继承项目目录。绝对路径或可用
PATH 中的命令由用户指定；缺少运行时会报告启动失败，不静默安装。

命令、参数与环境变量整体经系统 safeStorage 加密并原子保存，不复制到引擎配置、进程命令行
桥接参数或日志。进程自身仍按正常系统语义持有命令参数；不承诺向本机进程查看器隐藏参数。
某条 stdio 配置无法解密时，仅该条不注册到运行期；设置保留不含秘密的错误行和删除入口，
不以空命令继续执行，不覆盖密文，也不阻断其他可读取的配置。
远端 Agent 经原有授权桥接访问时，程序仍在配置所属 Desktop 执行，不在 SSH 工作目录执行。
迁移助理不复制这类本机可执行配置。现有 HTTP/SSE 数据和各引擎原生文件保持原样；后者仍是
引擎自己的范围，不自动导入，不扫描项目配置扩大作用范围，添加相同服务前需核对原生重复项。

保存不等于连接成功。普通任务在新建或重启 Agent 后加载，伙伴按现有能力选择流程在下一轮
加载。工具未出现在当前目录、启动失败与工具报告设备离线分别处理；以真实目录和成功调用
确认可用。实现见 `custom-mcp-store.ts`、`custom-mcp-provider.ts`、MCP Apps `connection.ts`；
回归见对应测试及 `mcp-apps/__tests__/interop.test.ts` 的三引擎真实 stdio 调用。
