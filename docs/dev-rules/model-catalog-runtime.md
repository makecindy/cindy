# 模型运行时与展示细则

> 状态：权威开发规则。排查窗口、压缩、模型名称或展示行为时读取。
> 架构、数据归属与修改入口见 [模型配置与下发](model-catalog-maintenance.md)。
> 文中的版本号和日期限定对应引擎行为，升级引擎时需重新验证；不表示生产部署状态。

## Pi 原生目录与兼容代码

Pi 的 `thinkingLevelMap` 是稀疏映射：标准档位省略时仍支持，`null` 才表示不支持；
`xhigh`、`max` 则需要显式映射。目录导入、客户端目录和启动快照必须共用此解释，
不能把 `Object.keys(map)` 当成完整能力列表，导致默认档被错误替换成更高档。

原生档位表只为缺少公共定义的模型补默认；公共定义存在时按
[思考强度继承规则](../product-rules/model-metadata-precedence.md#思考强度模型默认按需覆盖)
解析。不要将静态思考档位放入 `discoveredMetadata` 压过 Registry，也不要在能力描述符
中追加档位。原生参数别名仍在 `thinkingLevelMap` 保留，显式通道能力及用户覆盖保持优先。
Server 明确给出的 Pi `reasoning: false` / `reasoningEfforts` 属于通道能力约束；
旧 Pi 条目的 `efforts` / `defaultEffort` 属于默认兜底，不能冒充实报压过公共配置。

删除临时兼容补项前，必须验证随包 Pi 已原生支持相同模型、协议及参数；
仅 Server 新增该模型不足以证明可以删除兼容代码。专项规则见 [Pi harness](pi-harness.md)。

## Codex 进程与任务供应商一致性

本地代理的原生 `model_provider` 必须与任务使用的 identity 一致；不能让进程固定为
`cindy_gateway`，仅在 `thread/start` 或 `thread/resume` 传 `cindy_openai`。
Codex 0.166.0 会在输入前复核进程配置并拒绝这种组合，0.159.2 未做同样限制。
供应商选择沿用任务的实际来源：ChatGPT 订阅、Cindy AI 普通模型、Cindy AI `codex/*`
及自定义供应商分别保留自己的路由；进程持有 OAuth 不代表任务应改走订阅。

不按版本号猜续接能力：先调用原生 resume，只有结构化 `modelProviderMismatch`
证明当前进程已是目标供应商、旧历史属于另一 identity 时，才用原生 fork 保留完整历史。
不改写旧 rollout，不忽略权限或认证错误。摘要压缩回退同样对齐进程；退出未确认时不启动
第二个 writer，仍有原生子代理运行时不为自动回退重启进程。SSH daemon 保持其原生配置。

升级候选 Codex 时，用候选二进制运行
`CINDY_CODEX_TEST_BINARY=<binary> pnpm --filter @cindy/maker-core exec vitest run src/agents/codex/provider-compatibility.integration.test.ts`。
该回归使用真实 CLI、独立临时目录和本地 Responses 服务，覆盖并行供应商、续聊、跨来源
切换、压缩回退与重开；不会读取账号凭证。它验证已知契约，不能保证未知上游破坏性变更自动兼容。

### Cindy AI 网关的 Codex 工具兼容

Codex 经 Cindy AI 网关使用 `x-ai/grok*` 或 `x-ai-grok/grok*` 时，两个型号前缀
使用同一套 Grok 工具兼容。需要转换 Responses 自定义工具的 Grok、DeepSeek 和
豆包型号，将命名空间工具转换为上游支持的函数调用，并在流式响应与历史回放中还原。
网关地址从当前端点解析，以实际请求的 origin、路径和查询参数匹配；其他供应商或不同
上游的同名型号不因此改变协议。回归见 `codexProxyHost.test.ts` 和
`codexXdGateway.e2e.test.ts`；后者使用真实 Codex、隔离目录和本地假网关，不代表
真实上游已验收。

## 上下文显示错误的排查顺序

先检查活动目录是否就写错了窗口，再检查当前路由的运行时上报与校正，最后检查旧任务
持久化快照及显示优先级。数据库里同一个大窗口数值，可能来自过去的上报，也可能来自
当前错误目录被当作 verified 写入；**仅凭旧任务或截图不能判断是哪一种**。

Codex 的圆环总窗口由绑定的 CLI 配置和原生模型元数据解析；运行期的
`modelContextWindow` 是预留空间后的可用容量，不能直接当作总窗口，也不能由 Cindy
模型目录覆盖。总窗口、可用容量和自动压缩阈值分开展示；读取失败显示未知，不猜 272K。
模型配置页的上下文上限统一写入该行所有引擎。未保存覆盖值时，Codex 也必须应用该供应商路由在设置页显示的默认窗口，不能只给自定义供应商注入窗口而漏掉 Gateway／订阅。Codex 使用每个任务独立的原生模型目录与
thread 配置，同时设置窗口和 90% 自动压缩预算，保留原生 5% 可用空间预留及原有压缩方式。
本地独立目录将预算写到逐模型 `context_window` / `auto_compact_token_limit`，并保留同供应商
其它原生型号各自的有效预算；不能把目标预算作为全局 `model_context_window` 覆盖旧模型，
否则 Codex 在恢复后的缩窗检查中看不到旧窗口大于新窗口，无法先用旧模型压缩。
同一 live 模型临时改变显式预算仍沿用 thread 冷恢复配置，切模型重载目录时撤掉这个覆盖。
SSH 共享 daemon 保留既有逐 thread 配置，不能传入本机目录路径；原生决定压缩方式。
缺少旧路由预算只影响先用旧模型压缩的优化，不会关闭原生按目标预算触发的采样前压缩。
本地冷恢复从原生线程元数据读取上次的模型 ID，按当前连接的精确型号列表核对。只有原生记录明确指向列表内的另一个型号，
才让它用自己的预算先压缩。记录缺席、旧型号不在列表内或记录已经是目标型号时，这次恢复使用目标窗口和压缩阈值。
上次尝试失败也可能已经把目标型号写进索引，原生历史里的上一轮仍属于旧型号。原生发现目录、带供应商前缀的同名型号
和智能子代理专用路由都不能证明根线程可用旧模型。
这些路径先让原生尝试目标模型压缩，明确失败后才走既有 Cindy 兜底；真实 CLI 回归见
`apps/desktop/src/main/maker-host/__tests__/codexContextSwitch.native.test.ts`。
显式设置可以超过原生目录默认最大值；它改变 CLI 预算，不改变供应商实际能接受的长度。
已运行任务在当前轮结束后重建执行句柄、保留原生历史；恢复默认删除 override。
保存后的运行时刷新失败时，仅恢复本次修改的原账号 override（保留各引擎原值和缺席状态，
不覆盖之后的外部修改）；界面失败后重新读回实际持久值，不沿用旧快照。
空闲任务释放执行句柄后，提示可读取下一次启动将应用的 CLI 配置，但必须标记待应用；不能把它当运行期窗口计算旧用量百分比。尚无实际用量时显示未知，不显示 0%。
未知模型保留 Codex 原生 fallback 的提示词和工具元数据，不克隆 GPT 模板。
`codex-native-fallback-prompt.md` 原样来自 OpenAI Codex `rust-v0.153.0` 的
`codex-rs/models-manager/prompt.md`（Apache-2.0）；升级 CLI 时需同步其 fallback 元数据与
原生提示词清理规则，并以实际 CLI 验证窗口、压缩触发、历史恢复和提示词／工具不变。

修复显示时复用运行时已有的路由判定，保留数据来源边界。目录错误应回到 Server／发布
源修正；不要把某个模型的正确数字硬编码进圆环，也不要用取最小值一律压掉显式长窗口。

相关规则：[`configuration-and-overrides.md`](configuration-and-overrides.md)、
[`pi-harness.md`](pi-harness.md)、[`remote-and-mobile-adaptation.md`](remote-and-mobile-adaptation.md)。

### 归档任务的模型设置

归档任务允许用户调整模型、推理强度与 Fast，不要求先恢复，也不因设置变化恢复任务。
模型选择沿用活动任务的暂存意图，下一次发送（含 Goal 直发）在现有发送锁内读取最新意图，经普通任务恢复入口恢复
任务再应用；取消在恢复状态写入发出前可见时保留归档，已发出的写入不补偿回滚。
受管任务的恢复限制保持不变。暂存意图仍只在被控端
内存中保留，不新增跨进程恢复。已有用户模型意图时，无论同引擎、跨引擎或换执行电脑，
推理强度与 Fast 按目标模型能力校验后更新完整待选意图，保留目标路由和窗口确认，不改写自动意图；否则
只保存任务字段，不重建归档时清掉的 runtime 状态。本地与远控档位均由 Main 协调提交，
Renderer 不提前写旧路由字段；恢复尾段表示路由已提交，后续档位先保存到该目标路由，
再更新意图展示，避免仅修复交接的尾段清意图时丢掉设置。自动模型变更与已删除任务仍拒绝。
跨引擎或远端执行的轴更新使用目标执行电脑的目录；旧窗口提交不兼容档位时拒绝，校验失败不改意图或数据库。
本机桌面、设备互联与手机共用此处理，见 `maker-ipc/register.ts` 和
`sessionRuntimeControlWiring.test.ts` 与 `orcaModelSelectionIntent.test.ts` 的归档生命周期回归。

### 默认型号与预览版的选择

以下描述既有默认陈列策略；默认开启的产品合同与实现差异见
[架构入口的默认可见性说明](model-catalog-maintenance.md#visibility)。

Cindy AI 每个厂商只选少量常用型号；同代优先具有实时图片输入能力的型号，然后比较版本变体和折扣。
DS4 Flash Vision Exp 与 HY4 Preview 是已确认的 Gateway 推荐例外；只有 XD 的实时 chat 路线
声明相应输入/输出能力时参与默认选择。不能只靠共享 Registry、模型名称或 Pi 内置数据将
直连供应商／自定义 API 的同名预览版默认打开。缺能力、需付费、无可用默认 Harness 时回退其它候选。
其它尚未确认的 exp/preview 和特殊长窗口型号仍由用户手动开启。显式用户偏好优先，目录更新不覆盖。

设置中的模型信息保留本地化简介、ID、厂商及必要生命周期提示；正常 active 与目录默认启用不展示，
alpha/deprecated/retired 必须翻译。供应商原始英文描述不直接作为本地化设置文案展示。

2026-09-05 Chris 确认这六款 Gateway 常用模型默认采用中档：GLM 5.3 Flash、Kimi K3、
Doubao Seed 2.1 Pro、Qwen3.8 Max、DS4 Flash Vision Exp、HY4 Preview。只设置模型默认意图，
真实可调档位仍取实时路由；不支持中档时适配，不合成能力。用户显式深度与收藏配置保留。
Kimi 的 XD 默认与公共直连路由分开维护。发布时将这份递增 revision 的 Registry 同步到
Server 目录；不改 Gateway 的价格、成员、上下文与可用性。

### 模型名称本地化

中文界面使用经核实的官方中文厂商／系列名；版本号与变体后缀保留原样。
例如 Qwen → 千问、Doubao → 豆包、HY/Hunyuan → 混元；GLM、Kimi、GPT、Claude、Gemini
保留其通用型号名，厂商另显示智谱、月之暗面等。未知品牌、未知型号与自定义名称不硬译。
英文及其它未登记译名的界面保持目录原名。名称在 Renderer 展示时翻译，管理页、选择器和
配置浮层复用同一个函数；搜索同时匹配原名、模型 ID、中文名及厂商，不把译名写回目录、
请求、收藏或用户偏好。远程新型号保留原始版本后缀，未登记系列直接显示上游原名。

2026-09-05 核实来源：[千问](https://www.aliyun.com/product/tongyi)、
[腾讯混元](https://hunyuan.tencent.com/)、[智谱](https://www.zhipuai.cn/zh)、
[月之暗面](https://www.moonshot.cn/)、[深度求索](https://www.deepseek.com/)、
[字节跳动 Seed](https://seed.bytedance.com/zh/seed2)、[豆包](https://www.doubao.com/)。不根据这些页面改变运行协议或能力。

### 模型简介本地化

旧入口的配置浮层及设置详情在展示简介时统一使用
`renderer/lib/modelDescriptions.ts` 解析本地简介，文案放在五语 `common.json` 的
`modelDescriptions`。只写简短用途，不从文案推导能力、协议、价格、窗口或默认档位。

模型选择器的「全部」「收藏」分栏中，除任务所在电脑自己的 Cindy AI 外，模型的第二行优先展示供应商、
已识别账号及可用的订阅套餐余量；账号已包含在供应商名称中时不重复追加。余量仅用
重置倒计时和剩余百分比表示，不显示图表或周期标题。耗量告警仅作用于百分比，
倒计时保持普通辅助文字色；过期窗口最多显示 10 分钟「重置中」，随后显示未知值，
不把旧百分比当作新周期余量。ChatGPT Web 套餐名不回退到 Codex CLI 来源。
费用符号、折扣和免费标签统一使用中性色，保留原价档位的符号个数、折扣明暗与百分比标签。
整行不换行，长来源名称省略；额度段最多占行宽 70%，过长时省略，
给来源保留可见空间，悬停仍可查看完整来源与额度状态。远程目录不读取本机账号余量，改读被控端用量镜像
（与会话用量 chip 共用同一缓存与推送，口径同 `useProviderWeeklyQuota.ts`）；统一模型选择器中原有的
简介行改为供应商名称，但仍用本地简介是否存在来决定该行显隐，原单行型号不新增第二行。
分享来的、同账号其他电脑上的 Cindy AI 以及外来收藏保留来源行，
与其他供应商一样展示来源（如 `Cindy AI · 来自 Magi 的分享`、`Cindy AI · 工作室 Mac`，#6110）；是否属于
本机目录由 `UnifiedModelPanel` 判断，可见行与定宽测量行共用同一判断，`UnifiedModelRow` 收到来源即展示。
实现见 `renderer/components/new-chat/ModelSourceDetails.tsx` 和 `UnifiedModelRow.tsx`，行为覆盖见
`renderer/__tests__/modelSourceDetails.test.tsx`、`unifiedModelPanelRendering.test.tsx` 及
`remoteAgentDeviceFavoritesPanel.test.tsx`。

Magpie 的 `magpie_label` / `owned_by` 作为连接内、完整 wire 模型 ID 下的发现来源，
只替换上述既有第二行中的供应商名称，不重复加 Magpie 前缀；账号、电脑、分享及余量信息保留。
完整模型 ID 不参与 bridge 前缀归一化；端点或授权上下文改变时清除旧来源，迟到刷新不得恢复。
收藏与最近记录复用带命名空间的路由身份存储，实际调用仍用完整 wire ID；旧的归一化记录
只有目录证明唯一时才恢复，歧义记录保留但不展示、不猜测绑定。旧客户端不识别新存储身份时
不显示该快捷方式，既有字段与协议不变。替换密钥或请求头后，新发现收据按提交的新上下文验证，
不能因为旧上下文已失效而丢弃有效的新来源。
重启后，缺少当前 Main 发现标记的持久化来源仅从目录展示投影移除，保留原始配置和完整 ID，
直到正常发现成功；这也覆盖凭证已写入、配置尚未提交时进程中断的情况。
实现及回归见 `modelSource.ts`、`model-source-snapshots.ts` 和
`renderer/__tests__/magpieModelSourceRow.test.tsx`。

同系列不同接入路径复用用途说明；特殊长上下文版本保留单独的费用提醒。
媒体用途优先尊重明确的类型字段，不能因厂商分组是 GPT 就介绍成编程模型。

本地简介属于显示文案，不覆盖 Registry、Pi 或 Gateway 的原始 description，也不新增
wire 字段或修改远程目录优先级。Server 仍可按原 schema/revision 下发模型和参数。
已知系列的新版本沿用系列简介；未知系列照常列出且可以搜索、选择，只省略未收录的简介，
不能用上游未翻译文本兜底、隐藏整个模型或阻断目录更新。不得按显示名称匹配简介，避免
用户重命名改变匹配；使用稳定的模型 ID。添加系列时补齐五语资源，覆盖测试遍历本地
Registry 的全部模型及其 routes，防止只翻译当前默认启用的几款。

### GPT 日常窗口与 Codex Chat Completions（2026-10-20 更新）

- OpenAI 聊天模型未声明订阅工作默认时采用至多 272,000 tokens 的日常默认窗口，包括内置订阅、XD、
  自定义 API／Sub2API、第三方预设和组织连接，覆盖 Claude Code、Codex、Pi。
  覆盖 GPT、Codex、o 系列的原始 ID、`codex/`、`openai/`、`chatgpt/` 别名，以及 Registry
  明确关联到 OpenAI 公共型号的部署 ID。已解析的公共型号身份优先于名称；只有未解析身份时
  才按上述系列与命名空间推断，任意私有命名空间不推断。较小模型不扩容；仅有兼容协议不推断厂商。
  `contextWindowMax` 保留供应商容量；这是客户端工作默认策略，不修改服务端能力声明。
- OpenAI 订阅的日常窗口由 Server 既有 `routes[].defaults.contextWindow` 与
  `perAgent[引擎].contextWindow` 下发；最终工作预算采用 perAgent，Pi 跟随 Codex 的订阅预算。活动目录以该工作
  默认限制已解析窗口，不扩容较小的实报，也不从 route 或 `baseModels` 的总容量推导工作默认。
  GPT-6.1 Sol 的订阅默认为 500,000，Astra 仍为 272,000；自定义 API、XD 和第三方预设
  不继承订阅工作预算。用户覆盖仍最高。实现及刷新/恢复默认回归见
  `active-catalog.ts` 与 `openAiContextDefaults.test.ts`。
- 显式上下文 override 仍优先，可设置 1M；恢复默认删除 override 后重新读取对应订阅工作默认，
  未声明的路由使用 272K。
  用户显式模型窗口、公共型号与连接／引擎补丁仍优先；非 OpenAI 模型和媒体模型不套用此策略。
  导入、刷新、离线回退、组织同步与本地 addition 经同一活动目录出口投影，不把默认值写回发现快照或用户配置。
- Codex CLI 0.153.0 已移除原生 Chat Completions。Cindy 的既有转换路径仍可使用，
  但按 2026-09-07 用户更正，界面恢复「兼容模式」、默认关闭，允许用户手动开启。
  不新增「支持」协议分类；用户显式开关保持优先。GPT 窗口默认与自动压缩修复不回退。

### Claude 1M 模型 400K 默认上下文（2026-12-02 更新）

- Claude 1M 聊天模型（`contextWindow > 400_000`）采用至多 400,000 tokens 的日常默认工作窗口（对齐 Claude Code 400K auto-compact 默认策略），覆盖 Anthropic 订阅、XD、自定义 API／Sub2API、第三方预设和组织连接，以及 Claude Code、Codex、Pi 三个引擎。200K 型号不扩容。
- 识别口径与 OpenAI 一致：已解析的公共型号身份（`anthropic/*`）优先于名称；仅未解析身份时按 `^(?:anthropic\/)?claude-` 回退，任意私有命名空间和媒体模型不套用。`contextWindowMax` 保留供应商 1M 容量；Anthropic 订阅若在 Server Registry 声明 `perAgent['claude-code'].contextWindow`（Pi 跟随 `claude-code`）则优先遵循。用户显式窗口、本地补丁及模型级/任务级设置始终优先，恢复默认后回到 400K。
- `ModelDescriptor` 保留 `contextWindowMax`，`ClaudeCodeAgent.sdkModelFor()` 按物理容量（`Math.max(contextWindow, contextWindowMax)`）决定 `[1m]` 通道后缀，防止 `claude-opus-4-6` / `claude-sonnet-4-6` 等需要 `[1m]` 通道的型号在 400K 默认下被 CLI 硬限回 200K；运行期自动压缩仍由 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 精确控制在工作预算（默认 400K，可调至 1M）。实现与回归见 `active-catalog.ts`、`catalog-to-descriptors.ts`、`claude-code/index.ts`、`claudeContextDefaults.test.ts` 与 `ModelAdvancedDrawer.tsx`（含 400K/500K/1M 快捷预设）。

### 三引擎上下文预算（2026-09-09）

- 远程 Agent 目录在供应商视图的模型行附加 `contextWindowOverride`，只取来源电脑当前账号的
  精确「引擎 + 供应商连接 + 模型 ID」显式预算。`contextWindow` 保留设置页的目录默认值，
  共用的 `remoteInvocationModels` 在远程选模时合入有效窗口；本机及远控设置页不把覆盖值当默认。
  恢复默认后下次目录读取移除该字段；分享备用目录发布时合入现有 `contextWindow`。
  Desktop 配置浮层按正在浏览的目录来源取值：远程 Agent、分享与被控电脑均使用来源窗口，
  不读取控制端同名模型的偏好或 Codex 原生窗口。被控电脑选模只合入预算，保留完整目录；
  本机浮层继续读取本机偏好与 Codex 原生元数据，远控设置页仍保留原始默认值。
  Mobile 的 `mobileUnifiedEntries` 在选模派生时同样合入来源预算，包含直接控制电脑的基础目录；
  仅合入预算，不套用远程 Agent 的授权过滤，也不修改缓存目录的默认值。
  缺字段或无效值沿用原窗口，旧使用端忽略新增字段，因此完整修复要求提供端和使用端都升级。
  压缩比例仍由执行电脑运行时读取，不从使用端反向覆盖；目录回归不代表真实长会话压缩已验收。
- 以下字段指客户端 `CatalogModel`：`contextWindow` 是工作默认值，`contextWindowMax` 保留上游最大支持值；后者不能写入 Registry。
  单模型上下文设置另存用户预算；恢复默认删除预算，重新读取当前工作默认值。
  Claude Code、Codex、Pi 的创建、恢复、切换和历史整理都必须使用同一路由预算。
- 修改预算或目录工作默认值后，空闲任务释放运行句柄、下次发送恢复原历史；正在回复的
  任务等当前轮结束再应用。不得覆盖已排队的模型／来源选择，也不得因刷新失败报告已生效。
- Claude Code 2.1.259 的已知模型不会靠 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 改变压缩窗口，
  必须同时配置 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`。该原生窗口最低 100K；更小的预算通过
  `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` 等比例降低触发阈值。`/context` 的原生窗口／阈值展示
  不包含这项百分比调整，不能据此断言小预算无效，需验证真实 `compact_boundary`。
- 预算控制自动整理的触发时机，不代表每个请求（系统提示、工具定义、最新消息和输出）
  都能严格压到该 token 数以内。原生引擎的最少历史组数和保留空间仍适用。
- Pi 的模型窗口同时用于请求输出长度裁剪，不能把 1K 等小预算直接写成模型容量。
  保留目录容量（显式较大预算可提高运行窗口）及原生协议、OAuth、兼容参数，通过
  `compaction.reserveTokens = capacity - budget * pct / 100` 设置原生压缩阈值。
  用量快照与圆环报告已应用的工作预算；设置变更等待原生配置重载后再更新。
- Claude/Pi 已校正的运行时预算和已确认来源的历史用量快照不得再被目录值覆盖。
  持久化时原子记录 `contextWindowRuntime`，只有与 `contextWindow` 相等的正数才证明
  运行时来源；旧记录缺标记、或被旧写入路径改成不同窗口时仍走既有读取校正。
  该标记仅用于 Desktop 数据库投影，不进入跨端返回值；Codex/Pi 原生窗口仍不借目录猜测。
  首轮前的模型选择元数据可以连续更新，收到实际运行快照后才冻结其分母。
  圆环最多填满 100%，但提示中的已用 token 不截断，须保留实际超预算用量。
- 模型高级设置的新编辑值默认最低 100K；若可用引擎的模型默认窗口不足 100K，取其中
  最小窗口的整数 K（最低 1K）。已识别的 Ollama / 本地运行时保持原有 1K 编辑下限，
  不从其目录最大容量推断实际加载窗口，不修改 Ollama 加载参数。此为编辑防误设，
  不是模型容量声明；已有低值和精确值在未编辑时保持原样，恢复默认仍取模型默认值。
  底层继续兼容旧的小预算。Pi `/context` 的分母与百分比统一按已应用预算报告。
- 原生回归进入显式 integration tier，使用隔离目录与本地假上游，不能依赖开发者凭证。

### 本地模型目录

本地模型筛选与更新遵循 [`local-model-selection.md`](../product-rules/local-model-selection.md)。
Server 维护 Registry V4 的 `localModels`，本仓 `model-registry.json` 仅作离线副本；
不得重新增加独立的硬编码推荐名单。更新时协调完整 Registry revision 和服务端覆盖源，
保持旧客户端的版本投影与显式空推荐语义。

### 原生缓存与简略列表的字段完整性（2026-09-07）

Codex 的 `context_window` 是工作默认，`max_context_window` 是原生最大窗口，不能互相代替。
原生明确的最大值要经过 Registry 合并和 Claude 订阅桥继续保留；Pi 与 Gateway 保持独立来源。
`input_modalities` 明确的图片 / 纯文本能力同样需要导入；`service_tiers: []` 表示明确无 Fast，
与字段缺失不同，旧 Registry 不能将账号明确没有的速度档重新开启。本地显式 override 的优先级不变。

`model/list` 是简略刷新：它负责当前成员、排序、思考和速度档位，不含窗口 / 图片元数据时，
只对存续型号保留同账号已知的这类字段。完整 cache 刷新与账号清空不得沿用旧字段；
下架型号不能因为补元数据而被重新加入。无原生数据时仍依赖 Registry，不能把读取失败推断成 872K 或 1M。

2026-09-07 的全目录核对与源侧待办见 [2026-09-07 核对记录](../model-catalog-audit-2026-09-07.md)。

官方 OpenAI API 的 Codex 连接另行读取 API 模式的 `model/list`，将明确报告的思考档位与
Fast 合入 discovery 层；仅适用于 `https://api.openai.com/v1` Responses 路由及精确型号 ID。
不从订阅账号复制能力、不扩充已配置模型成员，也不授予 Ultrafast；未知别名、中转和其它
引擎保持原有能力来源。显式用户配置、服务端强制覆盖及本地覆盖仍按既有优先级处理。
该快照只存内存，账号边界清空；API 探测不改写共享 Codex 历史目录。能力报告不证明 API
账号的服务端权限。实现见 `codex-api-model-capabilities.ts`，原生验证见
`packages/maker-core/src/agents/codex/api-capabilities.integration.test.ts`。
Ultra 由 Codex 原生解释（含多 Agent 行为及普通 HTTP effort 映射），不能把字符串
`ultra` 直接当成公共 Responses API 的 reasoning effort。

在 [#13713](https://github.com/makecindy/cindy/issues/13713) 的本地对照中，以
`codexTerraProxy.integration.test.ts` 的真实 Codex、Desktop 代理和回环 Responses
上游模拟自定义连接。Codex CLI 0.167.2 的原生目录未列出精确型号
`codex/gpt-6.2-astra`。普通任务的实测字段如下。

| `turn/start.effort` | 代理入口 `reasoning.effort` | 回环上游收到的 `reasoning.effort` |
| --- | --- | --- |
| ultra | medium | medium |
| high | high | high |
| xhigh | xhigh | xhigh |
| max | max | max |

排查同类反馈时，在同一次请求上关联这三个位置，并检查 `x-openai-subagent`。
本次以上样本均未带该请求头，Ultra 到普通 HTTP 档位的转换在进入 Desktop 代理前已经发生。
此结果仅覆盖本地合成路由。真实 Magpie 的目录、转发、日志展示、模型计算量及子任务档位仍需各自的证据。

### 型号标准与 Gateway 控制（2026-09-07 用户裁决）

Gateway 下发不是所有模型事实的唯一依据。先对照官方规格、当前原生目录和实际通道，
维护经核实的 Registry。思考档位有两层：Registry 的基础档位描述型号标准；Gateway 的
`efforts` / `perAgent.efforts` 决定该通道当前可以选择的档位。Desktop 投影的 `displayEfforts`
只供展示两者并集，Gateway 目录未声明可用的档位置灰，不进入运行时能力或可发送参数。空数组关闭全部档位，
未知型号不猜档位；服务端放开后正常刷新即可恢复可选。不把订阅 Codex 的 ultra 推给公共 API。
该展示字段不加入 Server Registry schema。实际价格、缓存报价、折扣继续取实时通道，
官方参考价只用于相应参考价入口，不覆盖实价。

Astra / Sol / Terra / Luna 的官方容量为 1,050,000；本地 Registry 分开写模型容量和
Codex / Claude 的 272,000 工作默认，账号原生明确的最大值继续优先。Pi 按显式订阅路由声明，
不借公共 API 扩大订阅能力。用户可显式调整工作预算，预算不代表通道承诺。
GPT `[1m]` 是旧窗口预设，退出 Desktop 管理和新选择清单；完整运行目录及历史价保留兼容，
不改收藏、历史模型 ID 或用户已保存的窗口。自定义供应商、Claude / GLM 的真实变体不受影响。

对应批次的源侧同步记录见 [历史记录](../model-catalog-history.md)；今天的发布状态必须重新核对目标环境。

置灰只能证明当前目录未声明可用，不等于已实测后端拒绝。模型管理页未启用分区始终展开，旧折叠偏好不再隐藏这些型号。

## 从需求找到代码

Desktop 本机目录只有在 providers、capabilities 和当前账号的模型显示设置均就绪后才提交。
初始化失败保留上一份有效列表，并在选择器和供应商设置页显示原因与重新加载入口；
启动的三次短重试结束后，主窗口还会进行有界退避重试，回到窗口或网络恢复时可再次尝试。
错误与重试均按账号代际隔离。设置损坏不自动重置，原有显示开关和迁移归属检查继续保留；
本机恢复不修改 device-link 的远端目录缓存或重连策略。

| 阶段                         | 代码入口与函数                                                                                                                                                                                                                                                                                                   | 相关验证位置                                                                                                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 完整 Catalog / Registry 校验 | [catalog.ts](../../packages/model-providers/src/catalog.ts) `parseCatalog`；[modelAccessValidator.ts](../../packages/model-providers/src/modelAccessValidator.ts) `parseModelRegistry`                                                                                                                           | [catalog.test.ts](../../packages/model-providers/src/__tests__/catalog.test.ts)、[modelAccessValidator.test.ts](../../packages/model-providers/src/__tests__/modelAccessValidator.test.ts)                        |
| 数据源、缓存、内置回退       | [source.ts](../../packages/model-providers/src/source.ts) `loadCatalogWithSource` / `selectNewerModelRegistry`；[modelRegistry.ts](../../packages/model-providers/src/modelRegistry.ts) `decideModelRegistrySnapshot`                                                                                            | [source-registry.test.ts](../../packages/model-providers/src/__tests__/source-registry.test.ts)、[modelRegistry.test.ts](../../packages/model-providers/src/__tests__/modelRegistry.test.ts)                      |
| 资料继承与预设               | [modelMetadataLayers.ts](../../packages/model-providers/src/modelMetadataLayers.ts) `resolveModelMetadata`；[user-provider.ts](../../packages/model-providers/src/user-provider.ts) `buildUserProvider`                                                                                                          | [modelMetadataLayers.test.ts](../../packages/model-providers/src/__tests__/modelMetadataLayers.test.ts)、[user-provider.test.ts](../../packages/model-providers/src/__tests__/user-provider.test.ts)              |
| Desktop 活动目录与刷新       | [createDesktopProviderService.ts](../../apps/desktop/src/main/maker-host/createDesktopProviderService.ts)；[active-catalog.ts](../../apps/desktop/src/main/maker-host/active-catalog.ts)                                                                                                                         | [host 测试](../../apps/desktop/src/main/maker-host/__tests__)                                                                                                                                                     |
| 用户覆盖                     | [localCatalogOverrides.ts](../../apps/desktop/src/main/maker-host/model-plane/localCatalogOverrides.ts)；[model-catalog-override-store.ts](../../apps/desktop/src/main/maker-host/model-catalog-override-store.ts)                                                                                               | host 的 modelPlane / override 测试                                                                                                                                                                                |
| 多账号与公共目录身份         | [provider-identity.ts](../../packages/model-providers/src/provider-identity.ts) `providerCatalogId`；[subscription-account-models.ts](../../apps/desktop/src/main/maker-host/subscription-account-models.ts) `refreshSubscriptionAccountModels`；凭证适配见同目录 codex-account-auth / subscription-account-auth | [目录共用与账号隔离测试](../../apps/desktop/src/main/maker-host/__tests__/openAiAccountCatalogParity.test.ts)、[订阅凭证测试](../../apps/desktop/src/main/maker-host/__tests__/subscription-account-auth.test.ts) |
| 媒体列表投影                 | [providerMediaModels.ts](../../packages/model-providers/src/providerMediaModels.ts) `projectProviderMediaModels`                                                                                                                                                                                                 | [providerMediaModels.test.ts](../../packages/model-providers/src/__tests__/providerMediaModels.test.ts)                                                                                                           |
| 本地候选与推荐               | [localModelCatalog.ts](../../packages/model-providers/src/localModelCatalog.ts)；[localModelRuntime.ts](../../apps/desktop/src/shared/localModelRuntime.ts) `recommendForHost`                                                                                                                                   | [localModelRuntime.test.ts](../../apps/desktop/src/shared/__tests__/localModelRuntime.test.ts)                                                                                                                    |
| 模型路由进入执行配置         | [runtime-configs.ts](../../apps/desktop/src/main/maker-host/runtime-configs.ts)、[model-plane](../../apps/desktop/src/main/maker-host/model-plane)、[pi-host.ts](../../apps/desktop/src/main/maker-host/pi-host.ts)                                                                                              | host 及 [maker-core 测试入口](../../packages/maker-core/src/agents)                                                                                                                                               |

Server 对应入口为 `model-access-server/src/routes/modelCatalog.ts`、`services/catalogSource.ts` 与本仓独立维护的 contracts。
先确认 Server 分支是否具备目标能力；不要把本仓解析器直接视为 Server 已部署的实现。
两仓边界遵守 [协议兼容规则](protocol-compatibility.md)。

### Sub2API 与自定义模型发现

- Sub2API 在供应商预设中提供自托管入口；地址与 API Key 由用户填写，不预填公共站点、
  账号或模型清单。三个引擎共用该站点的 Responses 入口，协议兼容开关仍遵循现有用户偏好。
- `https://{endpoint}/v1` 是整段自托管地址模板，允许 HTTP(S)、端口和部署前缀；绑定后
  模型发现 URL 必须落在相同站点。普通站点地址补 `/v1`，已给出的 `/v1` 与
  `/backend-api/codex` 保留。未完成的模板与内嵌凭证不得发请求或保存。
- 预设和隐式 Codex Responses 查询优先使用当前托管 Codex 安装包的版本，安装包清单不可用时以随包版本兜底。请求携带 `client_version`，上游按此版本筛选兼容型号。
  存量 Sub2API 预设连接在刷新时识别旧默认目录地址。404/405 时仅去掉该参数查询普通列表，
  不对鉴权、限流或服务异常做静默回退。新预设随客户端 bundled 合并，旧线上目录缺少该
  条目也不会遮掉它；不改变已有自定义连接地址。
- 通用解析器兼容 `supported_reasoning_levels/default_reasoning_level` 与 Grok 的
  `reasoningEfforts/reasoningEffort/supportsReasoningEffort`；同时读取 `input_modalities`、
  `service_tiers` 中的 `priority` 和 `max_context_window`。未声明或非法值保持未知，空列表
  与显式 false 保持关闭，不根据供应商品牌猜能力。
- `max_context_window` 仅作为连接实报的 `discoveredMetadata.contextWindowMax` 持久化并投影
  到客户端容量；`context_window` 仍是工作窗口。只有最大容量时可用它作为窗口，二者都给出
  时不以容量覆盖工作预算；不将 `contextWindowMax` 写入 Registry。刷新保留用户显式覆盖。
- Fast 不仅是目录字段：Claude 自定义桥按能力将用户选择转换成 `service_tier: priority`，
  原生适配器保留它；Pi 直连在既有 `before_provider_request` 钩子通过现有 RPC 只读查询
  宿主内存中的 Fast 开关。宿主按当前运行实例及精确 provider/model 校验，只对该连接明确
  支持的 OpenAI 协议模型启用 Fast，不接受查询方传入的开关值。关闭、实例失效、查询失败、
  超时或回复无效时删除该参数，使用普通档；不弹确认、不增加模型工具。
  不再读写 `runtime/request-prefs-*.json`，遗留文件不参与判定；不改权限文件、凭证或
  Full Access 的原生 shell 权限。详见 [Pi Fast 偏好](pi-harness.md#原生请求-fast-偏好)。
- Mobile 与远控消费执行端已有目录和 Fast 设置入口；Pi 也接入原有设置保存／失败恢复流程。
  不增加 IPC、凭证传输通道或独立模型配置。


### 自定义供应商的新代际默认继承

导入、刷新与读取已保存连接均在 `buildUserProvider` 中重算缺项，不把继承值写成实报或用户覆盖。
同系列、同变体的数字代际按数值比较（含小版本），只从较旧代际继承；Sol / Luna、不同私有命名空间不互借。
同协议的公共型号资料、同供应商适配表和同连接旧型号提供候选；较近代际优先，同代际连接配置优先。
连接候选必须保持相同端点、请求路径与协议。预设绑定的账号地址继续使用自己的地址。

继承窗口/输出上限、模态、思考档位/默认值、Fast/工具能力，以及同协议适配器的
`thinkingLevelMap` / `compat` / `samplingParams`；不继承模型身份、价格、地址、凭证、headers、
开关或成员资格。型号自身配置、明确实报（包括 false / [] / null）和用户覆盖高于继承层。
继承默认档不会压过新型号实报的推荐档；既有型号目录默认优先规则保持不变。
未来型号沿已实现的 API 序列化发送自身 ID。新协议仍需实现，不能靠继承配置获得新传输能力。
Desktop、Mobile 和远程选择器共同消费执行端目录，不增加 UI 提示或用户步骤。
