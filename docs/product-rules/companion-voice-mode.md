# 桌面伙伴语音模式

## 全任务语音模式、全局语音设置统一与移动端悬浮条优化（2026-12-02）

- **全任务支持语音模式（桌面端 + 移动端）**：桌面端与移动端的所有本机可写普通任务对话均直接开放语音模式入口（桌面端同时开放消息朗读），无需任何任务级前置配置；普通任务发起语音通话时不传 `botId`，在主进程按 `sessions` 行校验本地有效会话并复用全局语音配置。共享任务访客、供应商分享、定时任务详情与只读/归档会话仍不开放语音通话。普通任务实时语音提示词在 `maker-core` 中按 `targetKind: 'session'` 构造（注入任务标题、项目名、工作目录、近期消息、用户记忆与活跃任务快照），普通任务通话记录里的说话人显示为 Cindy，通话条优先显示任务标题，无标题时显示 Cindy；普通任务若使用 `acp` 或缺少直连 utility-text 路由，语音合成对话路径回退至 `requestUtilityText`。
- **全局默认实时语音与统一「语音」设置页**：
  - 全局语音对话模式默认「实时语音」（`realtime`），未显式固定模式且无可用实时模型时才自动回退至「语音合成」（`speech`）。桌面端「设置 → 语音输入」展示名称升级为「语音」（保留 Tab ID `voice-input` 与旧链接兼容），按「全局语音对话 → 共享识别与音频（语言、麦克风、提示音、声纹过滤、个人语音词典、服务来源、离线识别）→ 语音听写专属（快捷键、听写润色、听写静音、快速唤起、用量与历史）」分层编排，个人语音词典改为无条件显示（不再依赖润色开关）。
  - 移动端在「设置」中将原独立的「语音词典」与「识别我的声音」合并为统一的「语音」入口（`/settings/voice`），承载与所选在线电脑双向同步的全局语音对话模式（实时语音／语音合成）、模型、协议、音色、语速、按句朗读与备用模式配置，下方聚合「个人语音词典」与「识别我的声音」两项共享识别能力（离线或旧版桌面端时共享能力仍可正常使用）。
  - **实时语音费用参考**：当前账号的模型目录若提供真实的音频或文本计价，设置页可展示按每分钟估算的费用区间。按实际用量计费，费用随对话密度和时长变化。目录没有价格时不展示参考价。
- **伙伴语音设置极简覆盖**：伙伴语音设置默认完全继承全局语音配置，仅提供可选的「对话方式覆盖（跟随全局／实时语音／语音合成）」与「伙伴音色覆盖（跟随全局／自定义音色）」两项轻量覆盖，不再重复提供伙伴级模型选择器；上方展示当前全局语音摘要并提供「修改全局语音设置」直达链接。若切换全局模型或协议后伙伴已保存的自定义音色不再兼容，自动回退为全局音色并在界面给出提示；百炼实时复刻音色跟随选择时的供应商与型号，切换后使用全局音色，切回时恢复原覆盖。缺少型号记录的旧复刻音色覆盖仍保留，用户可在原型号下重新选择以确认归属。新型号仍支持的系统音色继续沿用。旧版按伙伴保存的通话方式和模型继续沿用，直到用户编辑伙伴覆盖。保存或恢复跟随全局时，清理该伙伴旧的模型和按句朗读覆盖。
- **移动端远程语音合成模式（零原生冷更新）**：桌面端 `RemoteVoiceCallBridge` 与 `@cindy/device-link` 扩展支持 `mode: 'speech'` 远程语音通话，复用现有 16 kHz 上行与 24 kHz 下行 PCM 通道、本机 ASR 识别、任务提交、按句／整条 TTS 合成流式下发与打断机制（含 `finish-utterance` 与 `get-voices`），无需修改原生音频模块即可让手机端与电脑端在实时语音和语音合成两种模式下行为对齐。注：OpenRouter `minimax/speech-*` 仅返回 MP3，桌面端本地可播。手机语音设置不提供此路线，若电脑版已选此路线，手机会在探测和开始通话时提示模型不可用。
- **极简语音通话卡片与单行实时字幕（桌面端 + 移动端）**：
  - 桌面端通话条收起态仅在右侧保留核心实时控制（常态仅「静音」与「结束」两个圆钮，仅在播报中、有待发草稿、退出倒计时或断连/暂停时于左侧互斥槽位临时显示对应操作）；声波/加载状态融入左侧身份区，整块左侧身份与字幕区即展开热区，右侧附轻巧的「展开/收起」引导，并在第二行以单行直接展示当前正在说的话（用户实时转写或最新一句用户／AI 对话，未开口时显示「点此查看通话记录与设置」轻提示）。点击展开 Popover 后显示完整通话记录、跨页时的「打开对话」（普通任务统一走 `/cc-agent/:sessionId`）以及直达系统语音设置（普通任务 `/settings?tab=voice-input`、伙伴走伙伴语音设置抽屉）的「语音设置」按钮，点击跳转时同步收起 Popover 且保持通话不断。
  - **桌面端与移动端通话期间保持输入框完全可用（2026-12-03 用户裁决）**：语音对话期间不再锁定或隐藏下方聊天输入框，用户可随时正常输入文字、粘贴／添加附件、使用斜杠命令与 `@` 引用、采纳推荐输入、发送／排队／插话消息，并照常使用停止任务与模型／思考强度／权限模式控件；空草稿主槽位在当前会话通话中不再重复展示「开始语音对话」按钮（通话结束后自动恢复，且正在编辑时不抢夺输入框焦点）。桌面端听写点击沿用 Main 协作挂起／恢复机制；移动端在输入框上方展示行内语音条并保留下方输入框可输入发送，同时仅在手机单麦克风被通话占用期间隐藏听写按钮以防原生音频会话冲突；通过输入框发送的文本消息仍由实时语音宿主在静默边界静默同步给语音模型。
  - 移动端任务页内通话栏与跨页悬浮条同样去掉冗余的「通话记录」圆钮（常态右侧仅保留「静音」与「结束」，悬浮条另留收起胶囊；播报或有待发草稿时临时显示互斥操作），左侧单行直接带说话人前缀展示最新语音内容并附轻巧展开/回跳引导；展开的通话记录 Sheet 顶栏去重，模型标签作为纯信息展示，右上保留单一明确的「设置」按钮直达语音设置页。
- **实时语音会话实时可见性与 Leader 式编排能力（2026-12-03）**：
  - **实时看见当前聊天、增量指纹同步与过期快照自动回收**：接通与自动重连时将当前会话实时状态（`phase`、`activeTurnRunning`、当前动作摘要、脱敏待处理交互摘要 `pendingInteraction`、宿主维护的在途语音交接列表 `inFlightHandoffs`、`canSteer`/`canStop` 能力与待处理队列条目）一并注入实时语音上下文；通话全程保持会话消息广播订阅，对非本次语音发起的新消息（如用户在输入框手打、已运行回合的最终回复或错误行）、实时状态变化与按 UTF-8 字节预算（约 1200 字节）去时间戳指纹门控的跨任务活跃/待确认摘要（含非空转空 `changedToEmpty` 过渡）在静默边界通过 `conversation.item.create`（不触发 `response.create`、不打断也不主动抢话）持续同步给语音模型，并在重连上下文中保留最新对话与活跃任务。实时状态与活跃任务读取受 1.5s 超时兜底，超时保留上次已知状态而不误清空；游标与指纹仅在 `syncChatContext` 确认受理后推进，重连恢复时主动补推断链期间未确认的增量。OpenAI Realtime 上每次静默状态同步附带短 `item.id`，自动保留最近 1 条权威滚动快照并通过 `conversation.item.delete` 回收更早的过期快照，避免长通话上下文线性膨胀（实现见 `apps/desktop/src/main/voice-conversation/dialogue.ts`、`realtimeSession.ts` 与 `packages/maker-core/src/voice-call.ts`）。
  - 其他可见任务的活动状态变化触发合并刷新：常规跨任务列表查询每 5 秒最多一次，窗口内的最后一次变化也会补查；重连或唤醒可立即补查，读取失败或投递未受理则在下次已有同步事件时重试，不新增常驻轮询。当前会话读取不到状态时保留最近有效快照，已确认的空闲状态仍正常同步。清空标记只投递一次，之后的滚动快照仅保留空列表状态。命令审批只向语音模型发送审批类型，完整命令和参数只在原审批卡查看；后台结果正文的 24,000 字符预算包含批次标题、分隔符与防注入围栏。
  - **按协议分级的结构化编排工具与真实投递回执**：OpenAI Realtime、Qwen Audio Realtime 与 Gemini Live 开放 6 项精简编排工具（GLM Realtime 因协议不带 `call_id` 保持 4 项核心子集：`handoff_task` / `get_chat_state` / `stop_chat` / `manage_queue`）：
    - `handoff_task`（支持可选 `delivery: "queue" | "steer"`，复用 `inputCoordinator.steerControlInput` 中途插话，并在 `function_call_output` 返回包含 `delivery`、`queuedMessageId`、`queuePosition`、`activeTurnRunning`、`canSteer` 的真实回执）；
    - `get_chat_state`（只读实时查询当前会话或任意可见任务 `session_id` 的状态、队列与最新消息含流式未完成片段，跨任务读取按精简字数预算裁剪）；
    - `list_tasks`（复用 `taskInboxSection` 与 `createCanonicalSessionActivityBatchReader` 按收件箱 / 运行中 / 待处理 / 延后 / 全部及关键词筛选本机可见任务与伙伴）；
    - `open_task`（复用 `openMainWindowSession` 在桌面直接切屏打开可见目标任务且保持通话不断）；
    - `stop_chat`（复用 `sessionControlService.stopSessionTurn` 优雅停止当前回合，如实区分 `stopped`、`waiting_for_safe_point`、`unconfirmed`、`no_active_turn`、`unsupported` 与 `failed`，未确认停下时附 `confirmed: false` 并触发语音模型如实告知而非冒充已停下）与 `manage_queue`（复用 `createSessionQueueControlService` 支持对可见待处理队列执行 `steer` / `move` / `update` / `cancel`）。
  - **工具链与安全边界**：只读工具（`list_tasks`、`get_chat_state`）支持最多 3 跳有界“先查再做”工具链（如 `list_tasks` → `get_chat_state(session_id)` → `open_task` / `handoff_task`），并在链式续播中保留原用户轮次归属；所有变更与切屏操作严格复用通话的 `owner` / `clearBoundary` / `hasValidTargetBinding` 守卫，严禁在 `taskResult` / `taskProgress` 播报回合触发变更或导航工具，隐藏任务与已删除任务不可通过 `list_tasks` / `get_chat_state` / `open_task` 访问；`manage_queue(update)` 同步撤销桌面可信来源并降级为安全 `agent-request` 审核边界，内部/插件/定时/Orca 队列项禁止通过语音改写或撤回；插话合并到同一运行回合的多个语音交接在回合结束时自动去重，仅播报一次最终结果。
- **移动端悬浮通话条防遮挡与拖拽收起**：
  - 离开通话所属任务页后，全局悬浮通话条默认吸附在顶栏正下方（`insets.top + 54pt`）作为完整横向控制横条，通过 `mobileVoiceCallStore` 发布 `floatingDockTopInset`，由首页列表、设置页及其他任务页消息区自动让出等高顶部间距，实现默认 0 遮挡（不再遮住底部输入框与首页按钮）。
  - 悬浮横条精简标题前缀并配有顶部拖拽指示条，支持沿纵轴自由拖拽并在靠近顶部 34pt 内磁吸回顶部停靠态、随键盘自动避让；右上提供一键收起为 40pt 边缘贴靠拖拽胶囊（左右吸边、可任意拖拽、点击展开；发生错误、后台暂停、断链重连或告别倒计时时自动展开，确保关键提示不被隐藏）。同时修正会话页内嵌通话栏外层冗余的 `insets.bottom` 底部留白。
- **桌面端悬浮通话条脱离文档流、可自由拖动与设置页零下移（2026-12-03）**：
  - 根因与分层修复：`VoiceCallFloatingSlot` 从 `<ContentHeaderSlot>` / `<main>` 常规文档流移出至窗口级浮层（与 `FloatingUpdateBanner` 同级，CSS `position: fixed; z-index: var(--z-float)`，使用已登记的 `--shadow-menu` 投影并声明 `WebkitAppRegion: 'no-drag'`），确保离开任务进入设置页（`/settings`、`/cloud-settings`、`/device-settings`）或切换任意路由时**完全不参与页面布局**：设置页整体、左侧设置导航及左上角返回按钮零下移、顶部不再出现多余占位条，且右侧工具栏最大化隐藏 `<main>` 时悬浮通话条仍可见；同时严格低于弹窗（`z-modal`）、通话记录 Popover（`z-dropdown`）与轻提示（`z-toast`）。
  - 路由避让默认锚点：用户未手动拖动时，普通聊天/任务/收件箱等路由默认停靠在 46px 标题栏下方水平居中（`top-center`，`y >= 54px`，避开底部输入框与左侧栏）；进入设置页时自动停靠至右下角（`bottom-right`，避开左上角退出按钮、左侧设置菜单、顶栏窗口控制按钮、左下角更新提示与顶部设置卡片）。
  - 拖动、边界约束与无障碍：悬浮态左侧提供专用抓握把手（`GripVertical`，2px 防抖即拖；双击或聚焦后按 `Home`/`0` 复位默认位置；方向键按 16px / `Shift+方向键` 按 48px 键盘微调），卡片非操作按钮区域亦支持移动满 6px 后起拖并在捕获阶段抑制松手后的误触点击，而静音、打断、发送、结束等操作按钮与错误提示区严禁拦截点击；起拖瞬间自动收起已展开的通话记录 Popover；拖动及窗口/卡片尺寸变化全程钳制在安全可视区内（顶部始终留出 46px Electron 拖拽区与窗口按钮安全距 `54px`，左右及底部留 `12px` 边距），并按悬浮条中心所在上下半区自动翻转通话记录 Popover 方向（上半区向下、下半区向上）；拖动与动画遵循 `prefers-reduced-motion`（仅使用 GPU `translate3d` 合成变换，拖动中关闭过渡）。用户手动拖动后的位置在当前通话内保持，通话结束或开启新通话时恢复默认锚点。
- **语音通话接通开场提示（提示音 + 简短 AI 语音开场，2026-12-03）**：
  - 桌面端与移动端（普通任务与伙伴、实时语音与语音合成模式、手机／CarPlay／Watch）在每通新语音通话首次就绪后，按序播放短促接通提示音并由当前通话通道播报一句简短的界面语言开场问候（实时模式直接下发开场回合、语音合成模式经现有 TTS 队列播报），支持用户随时说话插话打断；断链自动重连与静音待机唤醒视为续接原通话，不重复播报开场问候。
  - 桌面端「设置 → 语音」与移动端「设置 → 语音」均提供可独立配置的「接通语音开场白」开关（全局偏好 `openingGreeting`，默认开启，通过 `device-link` 双向同步，兼容旧版对端），接通提示音复用现有语音提示音开关；移动端开启屏幕阅读器（VoiceOver / TalkBack）时自动抑制开场白以避免语音冲突。

## 同账号 CarPlay 入口

CarPlay 构建直接复用移动端伙伴实时语音通话能力（`MobileVoiceCallHost`、`xdt-mobile-realtime-audio` 全双工 AEC 与 24 kHz 播放，以及同账号 `device-link:voice:call` / `device-link:voice:call:event` 通道），同时支持 Device-Link（官方与自建中转）和 Agent-Net。车端打开后默认自动联通上次选中的伙伴（首次默认 Cindy），待机标题与单列表伙伴选择页均展示伙伴所在主力电脑名称与在线状态；通话中可直接打开伙伴列表无缝切换伙伴（底层先结束旧通话并等待收尾后再自动拨通新伙伴，不切换返回则保持原通话不断）；因 iOS 27 `CPVoiceControlTemplate` 会对 `backgroundImage` 强制叠加全屏 `systemThinMaterial` 毛玻璃模糊，背景图专用于呈现伙伴主题色氛围光晕，实时字幕由原生多行 `CPInformationTemplate` 承担（按最新对话置顶、就地无闪烁流式刷新、展示后台派活任务状态，并在底部内置静音与挂断按钮，最大导航深度 2 层），通话默认留在语音主屏、不自动弹出字幕，语音主屏左上角提供一键进入「实时字幕」按钮按需查看，挂断后自动回到语音主屏。发起前经 `local-db:bots:get` 解析目标伙伴主力电脑上的主对话，再复用桌面端 `RemoteVoiceCallBridge` 与伙伴已有实时模型、音色、声纹过滤、任务交接和通话记录（实时模式放行 ACP 伙伴绑定），取消静音时等待桌面端从静音待机态唤醒并返回最新 `inputGeneration` 后再恢复麦克风采集。驾驶中切去导航地图或 CarPlay 主屏（`sceneWillResignActive`）保持通话在线不挂断，切回时不重复拨号（手动挂断后切回亦保持待机）；遇到导航播报等短时 `AVAudioSession` 音频中断时原生层暂挂并在系统发出 `.shouldResume` 后自动恢复采集、静音状态与单调音频序号；`VoiceProcessingIO` 与 `.voiceChat` 回退仅限 CarPlay / `.carAudio` 路由，普通手机通话保持原有完整硬件 AEC 与蓝牙 A2DP 选项。CarPlay 与手机端共用同一全局通话状态：手机端发起的通话接入 CarPlay 后实时投影对应伙伴身份、支持车端直接挂断并在车端在线期间允许手机锁屏保活；断开 CarPlay 仅结束 CarPlay 发起的通话，手机已解锁时的手机发起通话可继续在手机端进行，用户挂断或切换账号时立即释放。共享访客和供应商分享关系没有车载音频权限。参见[移动端伙伴实时语音通话协议兼容](../dev-rules/protocol-compatibility/mobile-companion-voice-call.md)。

## 原生实时语音（2026-11-17；Cindy AI Gateway 接入 2026-11-28；专用别名与转写降级 2026-11-29）

- 本机伙伴一对一通话增加 `mode=realtime`：支持有权限的 Cindy AI Gateway 实时模型，以及 BYOK 的 OpenAI GPT-Realtime、Google Gemini Live 双向语音模型与百炼 Qwen-Audio Realtime 3.0/3.1 Plus、Flash。百炼普通 API 与 Token Plan 使用各自连接及密钥；Token Plan 仅列出已核对的 3.0 Plus。Codex 订阅 OAuth、Coding Plan、远程麦克风、Mobile 与群聊不进入本批范围。
- **Cindy AI Gateway 实时模型合同**：
  - **目录决定可以使用哪些实时模型与两档默认推荐**：Desktop 在 V5 请求中声明 `realtime_guides`、`realtime_endpoints` 与 `realtime_protocol:dashscope.realtime`。Cindy AI 实时通话只使用当前账号目录中 `mode: realtime`、双向音频、可用且未停用的条目（严格排除 `realtimePurpose: 'transcription'` 及其他非对话用途的纯 ASR/转写模型）；网关地址、凭据及权限仍在 Main 验证。首次未加载、刷新失败或缺少条目不补本地候选。服务端可通过 V5 响应中的 `realtimeVoiceDefaults`（`{ standard?, pro? }`）将两档推荐分别指向当前地区与权限下最合适的真实明文实时模型（过渡期网关尚未公开明文模型组时平滑回退到地区化 `cindy/realtime` / `cindy/realtime-pro` 别名并展示真实模型名与实时估算单价）。桌面端与移动端「实时语音模型」一级选项固定呈现三项——「默认（标准档）」「高质量（Pro 档）」（均透明展示当前指向的真实模型名与每分钟估算单价）与「自定义」（展开分组二级列表，可任选 Cindy AI 明文实时模型或本机已配置的 BYOK 兼容实时模型）。用户处于两档推荐时本地仅持久化档位指针（`defaultRealtimeTier`，默认标准档不落 override）与按档位保存的音色/语速偏好（`realtimeTierVoicePreferences`），**绝不快照具体 `modelId`**，以便后续服务端升级默认模型时未自定义用户自动跟随；同厂商升级自动保留已选音色与语速，跨厂商切换经调用说明安全回退至新模型默认音色与语速；历史保存的 `cindy/realtime` / `cindy/realtime-pro` 偏好自动平滑映射为对应推荐档位，不因旧别名退场而失效。目录撤回不修改保存的偏好，不能再用撤回的型号拨号；没有可用实时型号时回退至语音合成设置。BYOK 不依赖该目录。
  - **调用说明决定音色和语速**：按 `modelId` 从 `/api/model-access/invocation-guide` 单独获取 `realtime_voice` 说明（支持可见明文实时模型与过渡期别名，优先消费网关实时元数据，上限 1024 音色并前向兼容可选 `revision`），和模型列表分开。不共用音色表或做音色映射。说明无效或不可取时不展示音色和语速，也不向网关发送这两个参数。网关返回 `realtime_guide_outdated` 时刷新该模型说明、清空开场白音频缓存并重试一次，再被拒绝就提示用户。
  - 所有 Cindy AI Gateway 实时路由的已保存偏好与 Device-Link 外部合同保持 `openai-realtime`（`protocolLocked: true`，`providerId: 'xd'` 无 `agent`）；实际建连按目录 `realtimeEndpoints` 在凭据所属同源网关上选择协议端点：若声明 `dashscope.realtime`（`operation: 'realtime.session'` 且路径通过安全相对路径校验），则使用原生 DashScope 协议（`qwen-audio-realtime`，标记 `gatewayNative: true`，与 BYOK 百炼共用同一客户端 DashScope 协议适配层）直连 `<ws origin><path>?model=<id>`；若未声明 `realtimeEndpoints` 或显式声明 `/v1/realtime` 的 `openai.realtime`，则补齐末尾 `/v1` 并连接到 `<ws base>/v1/realtime?model=<id>`（`Authorization: Bearer <gatewayKey>`）；若声明了 `realtimeEndpoints` 但不含任何受支持且合法的同源条目则 fail-closed 隐藏该型号，绝不跨源发送凭据或隐式回退。不回写聊天或其他媒体共用的 endpoint，也不开放第三方自定义音色查询。OpenAI Realtime（含 Cindy AI Gateway `cindy/realtime` 与 BYOK OpenAI）及 Cindy AI Gateway 原生 DashScope 均不开启上游附带输入转写（`session.audio.input.transcription`），避免无上下文小转写模型在中文与中英混说中把专有名词听错并污染任务交接；需要用户侧字幕、提问卡语音填选与本地退出指令时，由宿主在后台以非阻塞、故障隔离方式复用现有本机语音听写 ASR 链（如火山 SAUC + 个人词典）作为纯字幕旁路，旁路无配置、失败或断连时静默降级，绝不中断实时通话。
  - **DashScope 原生协议适配（Cindy AI Gateway 原生端点与 BYOK 百炼统一复用）**：使用扁平 `session.update`（`modalities: ['text', 'audio']`、`output_audio_format: 'pcm'`、`input_audio_format: 'pcm'`、`speech_rate`、服务端 VAD `threshold: 0.5`，不含 `enable_search` 与 `input_audio_transcription`），并将 `session.updated` 的 `speech_rate` 归一回输出语速以复用开场白缓存键。客户端内置 DashScope 主动播报与语言跟踪桥接（与网关 `qwen.py` 对齐）：无新增用户/工具输入时在 `response.create` 前注入隐藏合成触发消息（`qt_` 前缀），对 `taskResult` / `taskProgress` 结合握手 `Accept-Language` 与最近已完成的直接用户回复语言生成防注入播报提示并要求不调用工具，屏蔽合成触发回显与删除回执并拼接 `previous_item_id`，且所有内部追踪集合有界（上限 256）；断链重连将最近已完成对话轮次在 `session.updated` 后以原生 `conversation.item.create`（`user`/`assistant`）回放，不再在系统提示词中重复粘贴；用户打断发送 `response.cancel` 后删除被打断的 assistant item，仅基于已确认播放毫秒数写入系统打断说明（绝不引用未对齐的部分转写）并将未播完轮次从重连回放中排除；活跃会话期 `invalid_request_error`（含 `InternalError.Algo.InvalidParameter` 归类）仅记录日志并轻提示不中断通话，桌面端专属提示（`realtime-request-rejected`、`realtime-idle-ended`）不下发到 versioned 移动端通道；`response_idle_timeout` 正常提示并结束通话，`server_error` 按不可恢复服务端错误终止，WebSocket `1011` 走既有重连逻辑；挂断时同步停采麦克风并废止音频代次后再发 `1000` 正常关闭帧。所有非用户主动轮次（`greeting` / `result` / `progress` / `tool`）在宿主侧一律硬拦截全部 6 项工具调用（含 `get_chat_state` / `list_tasks`）并限制连续拒调重试上限。
- 添加「智谱 GLM（中国大陆）」普通 API Key 预设或刷新已保存连接时，各运行时照常拉取聊天模型，同一把 Key 在本次操作中共用一次对官方实时端点的探测。智谱确认 `glm-realtime-flash` 后，添加向导显示「实时语音」分区，保存的型号可供伙伴选择。探测不开麦、不生成回复。专用 Coding Plan 预设不参与补探。超时保留同一连接上次验证的结果，明确拒绝时取消其可用状态；普通列表照常返回。按官方普通 API 路由锁定 GLM 协议，默认音色为 `tongtong`。试听发送示例文本，通话使用服务端 VAD 和客户端显式请求回复。工具回执缺少调用 ID 时，只交接能对应单次工具请求和用户原话的工作；同一回复内出现无法区分的多个工具请求时结束本次通话。协议参考见[智谱实时通话指南](https://docs.bigmodel.cn/cn/guide/models/sound-and-video/glm-realtime)。
- 添加「Google Gemini」API Key 连接或刷新已保存连接时，模型发现按 `supportedGenerationMethods` 包含 `bidiGenerateContent` 自动识别双向对话实时模型（排除 `translate`、`transcribe`、`whisper`、`asr` 等非双向对话型号，如 `gemini-3.5-transcribe-live`）并归入「实时语音」分组；新增模型弹窗与兼容中转同样支持 `gemini-live` 协议。官方 `generativelanguage.googleapis.com` 路由自动锁定 `gemini-live` 协议，经 WebSocket `BidiGenerateContent`（`/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`，请求头 `x-goog-api-key` 鉴权）传输 16 kHz PCM 上行与 24 kHz PCM 下行，提供 30 个 Gemini 预设音色（默认 `Aoede`），支持 `inputAudioTranscription` / `outputAudioTranscription` 原生双语字幕、6 项编排工具的 `toolCall` / `toolResponse` 闭环、静默上下文增量同步、打断清空队列与行内试听。对支持思考档位的实时型号（如 `gemini-4-live`、`gemini-3.1-flash-live-preview`）默认下发 `thinkingLevel: 'MINIMAL'` 以平衡首音延迟与编排准确率；对不支持思考参数的型号（如 `gemini-3.8-live` 及 Gemini 2.x）省略 `thinkingConfig`。
- 仓库内置可复用语音编排基准测试 `pnpm benchmark:voice-conductor`（覆盖离线 4 档 mock 协议评测、桌面 CDP 与云端直连对比，支持 `S1–S12` 核心场景、`H1–H5` 留出泛化与反幻觉场景及 `--core-only` / `--held-out-only` 分集、`S0` 协议兼容探针 `--probe`、`--audio-input` 真实音频停顿 VAD 评测、`--runs N` 多轮稳定率、Wilson 95% 置信区间、基础设施故障与模型评分分离 `infraFailures`、非评分口播风格观测 `styleSummary`（字数中位/峰值及内部 ID／本机路径泄漏计数）、按模型 `@voice` 音色配置、P50/P95 首音延迟 TTFB、模态 token 明细及基准/10 分钟通话费用估算），用于长期评测与对比不同实时语音模型在 Cindy 编排场景下的工具调用准确率、延迟、成本、诚实度与抗注入表现（实现见 `apps/desktop/src/main/voice-conversation/benchmark/`）。
- 添加供应商和已有连接的模型管理沿用 `audio_speech` 的入口与追加规则，实时模型单独分组，并过滤掉非双向对话实时型号（如 Whisper/Translate/ASR/TTS 流式型号）。OpenAI 官方 API 与阿里云百炼官方/Token Plan 端点在新建向导及「添加实时语音模型」弹窗中提供常用双向实时参考型号（新建向导默认不勾选，仅用户显式勾选或手动添加时写入配置；不暗示账号已开通）。伙伴语音设置中的实时语音区提供「自带 API Key」快捷入口直达模型供应商配置。公共 Registry 按精确 ID 或别名补充缺失的类型和输入输出能力，不添加连接成员；发现目录的明确类型优先，未知兼容路由需声明音频输入、音频输出和协议。凭证始终由 Main 从原连接读取，不跨 origin 借用。
- 伙伴语音设置单独保存实时模型和音色；启用后下一次通话直接使用原生音频输入/输出，不再串接 ASR、文字聊天和 TTS。未启用时继续原语音链路，消息朗读与已有 TTS 偏好独立。所选模型失效时显示设置入口，不静默换模型或退回另一种计费路径。
- 选择实时模型时，通话区显示实时模型和音色，原有 TTS 设置收在默认折叠的「消息朗读」里。分别标注实时通话音色与朗读音色，朗读的重置入口属于朗读区域。整页底部的伙伴保存范围说明在展开和收起时均可见。逐句播放只在使用语音合成通话时显示。切回语音合成会记住上次保存的实时模型和音色，再选回同一型号时恢复。
- 通话音色按当前实时型号选择。OpenAI 展示系统预设；百炼 3.0 展示五个系统音色，3.1 复用按地域筛选的官方 3.1 TTS 音色及实时默认音色。百炼普通 API 支持刷新当前连接下与型号匹配、状态为 OK 的复刻音色。Token Plan 和兼容代理保留手动输入，不跨连接查询。刷新失败保留当前音色 ID。切换型号、重新刷新或离开设置会取消当前窗口的旧查询，停止后续分页和详情请求。实时音色菜单的行内试听使用当前 BYOK 实时模型生成短示例。点音色名称立即保存到当前伙伴；手动输入有效音色 ID 后按回车或移出焦点保存。返回或关闭设置时等待写入完成；保存失败则留在当前页提示并允许重试。试听按钮与朗读菜单共用悬停、键盘聚焦和播放中的显示规则。点小喇叭保留菜单和原选择，切换或关闭菜单会停止试听；只发送示例文本，不采集麦克风或写入伙伴通话记录。
- 实时通话按用户开始发言和伙伴回复项出现的顺序展示并保存；OpenAI Realtime 关闭上游附带输入转写后，由本机语音识别旁路（`VoiceConversationInput`）以最佳努力方式提供实时流式草稿、用户气泡、提问卡语音作答与本地退出词，并自动按发言起始槽位对齐穿插顺序；若本机旁路 ASR 不可用或中途故障，记录脱敏原因并按有界退避（2s / 5s / 15s，最多 3 次，稳定运行 30s 后重置计数）自动重建，耗尽后静默降级为无用户闲聊字幕，绝不影响实时通话或 `handoff_task`（交接轮次仍会以实时模型提交的 `request` 显示用户请求气泡与任务进度链接）。Qwen/GLM 仍兼容其上游原生输入转写事件与失败降级逻辑。
- OpenAI Realtime 支持原生输出语速 `audio.output.speed`（0.25–1.5，默认 1.1×，在伙伴语音设置中可调，通话和试听使用同一默认值或已保存的语速，保存失败后滑杆回到先前的语速）；若自定义兼容代理在握手期拒绝 `speed` 参数，客户端自动去掉 `speed` 重试一次 `session.update` 保证建链兼容。
- 原生通话由供应商 VAD 确定说话轮次，不套用下文 ASR 路径的 1.25 秒提交计时。麦克风、声纹筛选、全局独占通话、静音、结束、账号代次与权限确认仍复用现有生命周期；普通询问卡的语音回答继续回到原卡，不能变成任务请求。当用户在其他任务或应用触发本机听写时，活跃的本机桌面语音通话自动协作挂起（暂停上行采集、旁路 ASR 与下行播放，不阻断听写也不挂断通话），听写结束或取消后自动恢复通话先前的静音与播放状态（原先手动静音的不自动取消静音）；远程手机通话使用手机自身麦克风与扬声器，不阻塞电脑本机听写。
- 实时通话的初始上下文按界面语言构造结构化提示词，分别独立限长注入伙伴身份、当前时间、账号级用户偏好记忆索引、伙伴记忆索引、接通时刻的本机活跃可见任务快照（排除隐藏任务与协同子 Worker）与主对话近期记录（自动重连时再附带本次通话断线前最近 12 轮已完成的对话前文，承接上下文且不重新打招呼）；外部不可信文本块（记忆索引、活跃任务快照、当前对话实时状态、主对话记录、断线前文与后台 `taskResult`）均使用动态宽度围栏 `fenceQuotedText`（`<<<` / `>>>` 严格长于正文最长尖括号连续串）和单行控制字符清洗 `inlineUntrusted` 防止提示词越界注入。OpenAI Realtime 配置近场降噪（`noise_reduction: { type: 'near_field' }`）与 `1200ms` 服务端静音断句阈值（`silence_duration_ms`，静音结束缓冲同步扩至 `1400ms` 以降低句中思考停顿误截断），关闭上游 `session.audio.input.transcription`（同时保留宿主侧提示词复读过滤兜底）。提示词明确双脑分工与极简口语节奏（日常 1 句说完、长报告先报 1–2 句总览再按需展开），要求可直接依据快照与近期对话回答本机状态与聊天回顾，在需要更深查询、具体任务改动/对话记录、更宽时间范围（如“从上周开始”）、日志排查或跨任务派活时直接静默调用 `handoff_task`（并明确保留外发/写操作的执行或草稿确认边界；严禁先开口铺垫、严禁反问“要我现在去查吗？”拖延、严禁拿此前局部结果凑答、严禁在未核实时拍胸脯编造系统能力、严禁编造未出现的 PR/Issue 编号或向用户空口承诺无机制支撑的持续守望、严禁在工具失败或停止未确认时谎称成功或盲目重试）；同时明确区分当前钟表时间与模型训练知识截止日期，并要求遇到明显环境杂音/外语误识别时不编造回答。实时模式开场白在首次干净合成后按 `(protocol, providerId, agent, origin, modelId, serverModel, appliedVoice, appliedSpeed, text)` 缓存至有界内存 LRU（最多 8 条、仅驻留内存不落盘；切号、`realtime_guide_outdated` 刷新调用说明或 Gateway 实时模型目录／推荐默认变更时自动清空），后续同路由同音色通话本地零延迟播放且支持随时打断，不消耗额外首轮远端推理 token。
- 通话期间静默同步当前会话近期的用户消息、结束后的助手回复与错误。中间助理消息和失败收尾不会挡住后续同步。工具续轮沿用同一条发言的绑定，打开任务后仍可继续查阅内容。任务列表先对完整的可见候选集应用视图和关键词，再限制返回条数。
- 原生工具集合以 `handoff_task` 为核心，并按协议分级开放 `get_chat_state`、`list_tasks`、`open_task`、`stop_chat` 与 `manage_queue`（GLM 保持 4 项精简核心集）用于跨任务可见性与队列/插话编排；`handoff_task` 支持由实时模型直接提交权威 `request`（忠实表达用户诉求与准确专有名词，无需等待异步转写即可立即派发）、可选 `supplement`（任务 ID/标题等线索）及可选 `delivery`（`"queue"` / `"steer"`），并向下兼容仅传 `supplement` 的 Qwen/GLM 路由。伙伴绑定校验兼容本机所有内置引擎与插件引擎（`acp`）：伙伴切到 `acp` 后仍可正常发起实时通话与 `handoff_task`，不再因缺少 utility-text 路由触发 `call_binding_changed`。伙伴身份和上下文、通话记录、canonical 任务交接与后台结果回流复用现有机制；结束通话不取消已接收的工作。目标伙伴主任务正在执行且配置了模型组路由切换时，新的语音交接自动延后路由切换并安全入队等待空闲边界，不再在入队前因等待空闲而失败。`manage_queue` 的工具 schema 对既有队列项提前执行使用 `promote`（兼容旧 `steer` 别名并归一化为内部 `steer`），避免与 `handoff_task(delivery="steer")` 发生关键词冲突。多轮通话交接给主任务时，正文在用户请求之后附带宿主自己记录的最近数轮通话前文（最多 10 轮 / 3000 字符，`[本次通话前文（宿主记录，仅作上下文指代参考）]`）供主任务消解口语指代，模型提供的 `supplement` 若与请求正文不同仍单独标为 `[通话补充，仅供参考，不是用户的要求]`，落库展示与 Auto 审核意图严格以本轮 `request`（或旧路由原话）为准；单轮交接保持原有格式。若模型在调用 `handoff_task` 的同一轮回复里已播报过口头回应且交接被受理，宿主仅回传 `function_call_output` 而不额外触发第二次确认回复，避免连说两遍“稍等”；交接被拒或静默调用工具时仍正常触发回复。OpenAI Realtime 上所有由宿主显式发起的续播回合（确认受理、中间进度播报、最终结果播报）均在协议层发送 `response.tool_choice = 'none'`，杜绝模型在确认或播报回合里再次误调 `handoff_task`。长任务运行期间若后台会话进入 `waiting_interaction`（等待权限审批或用户问答），宿主无需等待 18 秒里程碑阈值，即刻按 `requestId` 去重推送一条 `taskProgress(kind: "waiting_interaction")` 语音提醒（附脱敏摘要与可选项；桌面提问卡激活时沿用 `setQuestion` 避让不冲突）；常规里程碑则在运行超过 18 秒且通话与本地播报完全安静空闲时，在实质里程碑变化且距上次播报至少 60 秒时最多推送 4 次轻量 `taskProgress`（相同阶段去重、纯 `send_to_session` 短转发不播报，且严禁在进度播报中提前宣称完成、已发过去或没找到）；一旦最终结果到达，正在生成或仍在播放的旧进度播报会立即被取消并让位给最终结果。后台最终结果回流优先按 `replyToClientId` 精确匹配对应交接任务并沿中断自动续跑链（`autoResume: true` 及 `recoveryCheckpoint.rootUserClientId`/`failedUserClientId`）追踪续跑后的最终回复（忽略被续跑取代的前序失败行），遇到 `role: "error"` 终态行时经 `classifyVoiceTaskErrorRow` 归类为脱敏结构化错误原因（额度耗尽、限流、鉴权失败、上下文超限、已取消、超时、网络异常、空响应自动续跑暂停、上游异常等，不泄露堆栈/凭据/绝对路径）而非千篇一律的通用兜底句；同一刷新边界内有多个 `taskResult` 到达时自动按时间顺序合并为单条围栏批次投递（显式标注最新覆盖旧值，并保持 `xindong/litellm#334` 顶层 `taskResult` / `taskId` / `narrationRequirement` 契约）；在会话消息广播时 50ms 内唤醒观察（保留 600ms 兜底轮询），送入语音模型前清洗冗长 `cindy://`、Markdown 链接、表格分隔行与超长代码块，短结果用 1–2 句直给核心结论，超 600 字符的长结构化报告强制两段式口播（首轮 1–2 句总览 ≤12 秒并引导按需展开，不一口气念全文与表格），严禁以“好的／明白了／收到”等机器人确认词起手、严禁空洞敷衍或只复述末尾反问。其中 `role: "system"` 后台播报消息首段 JSON 顶层的 `taskResult` / `taskProgress`（含可选 `taskId`）与 `narrationRequirement` 为客户端与 AI Gateway（`xindong/litellm#334` Qwen Realtime 适配器）双端约定字段，调整键名或结构前须先与网关对齐。旧路由输入转写失败或等待超时的轮次立即／超时返回 `not_accepted` 拒绝交接，但保留通话继续对话。天气等依赖实时信息的普通问句也应交接。缺少城市等必要信息时先追问，用户补充后携带查询上下文交接。
- 用户打断立即停止本地播放，OpenAI 按已播放毫秒截断；Qwen 没有已核对的截断接口，因此取消生成并删除本轮被打断的 assistant item（已听到的片段也不保留在上游上下文中）。迟到停止只影响原回复范围。通话期间若浏览器麦克风采集偶发掉帧/中断（如 `audio_frame_stalled`），控制器优先保住当前 `callId`、实时连接与播放，最多原位自动重开麦克风 2 次；仅在自动恢复失败后才转入麦克风错误态。已接通的实时会话在静音或本机听写挂起期间遇到上游空闲断连且无待播报的后台结果时，转入零连接静音待机态（不触发 60 秒循环重连、不消耗空闲上下文 token、不弹断链告警），待用户取消静音或后台 `taskResult` 到达时再恢复连接，取消静音时等待当前唤醒连接就绪后再恢复采集。非静音期间遇到网络抖动、服务端超时关闭或可恢复上游断链时，主进程记录脱敏结构化诊断（原因、阶段、HTTP 状态码、关闭码、受控关闭原因分类、受控错误码、在线时长、请求型号、服务端实际型号、音色、语速及建链各阶段耗时，不记音频、转写、原始错误正文或凭证），并保留同一 `callId`、通话记录与后台交接观察，按退避策略（最多 3 次：1s / 2.5s / 5s）原位自动重连、携带断线前通话上下文、恢复静音与提问卡状态、并在恢复后自动补播断链窗口内到达的后台任务结果；首次建连遇到可恢复的瞬时断连（如就绪前上游偶发 `1011 WebSocket passthrough error` 或 `5xx` 拒绝，不含超时）时亦自动间隔 1 秒静默重试 1 次以平滑瞬时抖动；重连期间不重放旧音频也不重复提交已受理任务。若检测到模型、密钥或账号变化，或在建连握手／重连／待机唤醒时收到不可恢复拒绝（HTTP `3xx` 或除 `408`/`429` 外的 `4xx`、超过交互重连预算的 `Retry-After`、`x-should-retry: false`、命中 `isQuotaExhaustedErrorMessage` 或规范计费错误码的配额耗尽、TLS 证书错误，或 `1008`/`4xxx` WebSocket 关闭码与鉴权/配额类 provider error），或自动重连耗尽，则立即停止重试并转入断开错误态；其中配额耗尽统一经 `VOICE_QUOTA_EXCEEDED` / `quota` 错误态向用户展示明确配额提示（通话与音色试听一致），不再误标为普通网络中断。断链自动重连与重连失败时，界面操作条通过醒目的警告/错误边框与底色、明确状态文案（「连接已断开，正在自动重连（x/3）…」／「语音连接已断开 · 麦克风已关闭」）、带图标的错误横幅和「重新连接」主按钮提示，并配合受语音提示音开关控制的下降双音断链提示音（重连成功时播放恢复提示音，本机听写挂起期间保持静音），让用户即使未紧盯窗口也能立刻察觉；手动点击「重新连接」创建新通话。通话记录保留已经收到的回复文字，正常插话不显示发送失败。
- 本地 WebSocket、单元回归、UI 场景与完整应用启动分别留证；它们不代表真实供应商账户权限、声音质量、延迟或真人麦克风验收。音频仅在有界内存队列中处理，不新增录音落盘。

## 移动端伙伴实时语音通话（2026-11-30）

- **全链路传输兼容（Device-Link 官方/自建中转 + Agent-Net）**：移动端伙伴一对一主对话支持通过 `device-link:voice:call` 与 `device-link:voice:call:event` 发起实时语音通话，同时支持同账号下的 Device-Link（含官方中转与自建中转）与 Agent-Net 加密直连／中转会话。实时语音控制与音频帧在 Agent-Net 上自动走最高优先级 `control` 通道，且瞬时音频帧／心跳在断链时不重放，下行 PCM 音频推送跳过同步压缩以控制延迟与 CPU 开销。同账号强校验，不向跨账号共享任务或供应商分享开放。
- **桌面端托管执行、凭证零下发**：所有实时语音模型凭证（Cindy AI Gateway `cindy/realtime` 或 BYOK OpenAI/Qwen/GLM/Gemini）、伙伴身份与记忆上下文、活跃可见任务快照、`handoff_task` 任务交接、后台结果回流、自动重连与通话记录落盘均保留在桌面端 Main（`RemoteVoiceCallBridge` + `VoiceConversationService`），手机端不持有任何实时模型密钥。桌面端若该伙伴未显式配置实时模型且当前账号有可用实时模型（优先 `cindy/realtime`），远程发起通话自动选用可用实时模型。
- **原生全双工回声消除与流式播放（冷更新边界）**：iOS（`AVAudioSession.Mode.voiceChat` + VoiceProcessingIO + 同引擎 `AVAudioPlayerNode` 24 kHz 流式播放与内置提示音）与 Android（`MODE_IN_COMMUNICATION` + `VOICE_COMMUNICATION` + `AcousticEchoCanceler` + `NoiseSuppressor` + 低延迟 `AudioTrack`）扩展在 `apps/mobile/modules/xdt-mobile-realtime-audio` 中，属于原生冷更新范围，且 100% 保持既有听写链路不变。JS 热更新在启动通话前探测原生全双工能力：旧版安装包优雅提示升级并保持听写正常；旧版桌面端返回 `CHANNEL_NOT_ALLOWED` 时同样清晰提示升级电脑端。
- **移动端交互、语音设置与生命周期**：伙伴一对一主对话在空闲无草稿时于发送槽位展示声波通话按钮（输入文字、添加附件或启动听写时无跳动切回发送按钮）；同一时间全端仅允许一通通话，已有通话时其他伙伴入口置灰并提示「正在与 X 通话」。伙伴设置页（「语音通话」入口，iOS/Android 一致）与实时通话字幕抽屉顶栏均支持打开移动端语音通话设置页（经 `device-link:voice:call` 的 `get-settings` / `set-settings` 读写桌面端偏好，零凭证下发），可切换默认策略、Cindy AI 标准档／Pro 档、本机已配置的 BYOK 实时模型、兼容协议与音色（含手动输入自定义音色 ID），通话中修改仅在下一通生效；旧版桌面端优雅提示升级。通话归属于全局 `MobileVoiceCallHost`，所属会话页在输入框位置呈现紧凑行内通话栏，切走页面后自动转为底部悬浮通话条，点击可回到对话或展开全屏实时字幕抽屉；断链重连与错误状态以醒目横幅与「重新连接」按钮提示；App 退入后台时主动释放麦克风与扬声器并挂断远端通话、保留一键重连入口，登出或切换账号立即清理。协议细节见 [移动端伙伴实时语音通话协议兼容](../dev-rules/protocol-compatibility/mobile-companion-voice-call.md)。

协议参考：[OpenAI Realtime](https://developers.openai.com/api/docs/guides/realtime-conversations)、[Gemini Live API](https://ai.google.dev/gemini-api/docs/live)、[Qwen-Audio Realtime](https://help.aliyun.com/zh/model-studio/qwen-audio-realtime-user-guides)、[Token Plan](https://help.aliyun.com/zh/model-studio/token-plan-realtime-voice)。下文 ASR、TTS 规则继续适用于原语音链路。

## 范围与行为

- 本机伙伴一对一输入框在空闲、无正文、附件或浏览器评论时显示听写与语音对话两个按钮，语音对话使用声波图标和“开始语音对话”提示。推荐输入与语音对话入口同时保留（2026-10-29 用户裁决）：推荐出现不替换声波按钮，点击声波不采纳或发送推荐；推荐仍可按 Tab 或点击采纳，也可按发送快捷键直接发送。推荐采纳为正文、输入非空文字、添加附件或浏览器评论后，语音对话按钮在同一槽位切换为发送；250ms 图标缩放与淡切，减弱动效时即时切换。录音／转写期间保留结束并发送入口，伙伴工作时的停止、排队和待发内容编辑保持原有语义。标题栏不再提供语音入口。沿用伙伴身份和所选聊天模型，为每次通话建立独立上下文；日常语音不逐条写入 canonical 任务。需要执行的工作交给原 canonical 任务，继续复用其工作目录、工具权限和后台执行流程。
- 用户点击输入框的语音对话按钮后，重新读取当前目录和该伙伴偏好；配置有效即开始连接并采集麦克风，无需再点击“开始”。模型缺失、音色未选或接口不明时在当前窗口直接打开“伙伴设置 → 语音”，不采集麦克风；设置完成不会自动开始，需返回输入框明确点击。
- **通话属于应用，不属于任务页**（2026-11-01 用户裁决）：切换任务或页面、打开设置、切换或关闭窗口都不结束通话；只有用户结束、语音或空闲退出、账号切换、窗口重载和应用退出才结束。同一时间全设备只有一通：已有通话时，其他伙伴输入框的语音按钮不可用并提示“正在与 X 通话”，新通话不会替换当前通话。使用现有语音输入的 ASR 设置和当前账号的服务模式；不启用听写润色，不修改原有听写行为。
- 自动发送仍保留 1.25 秒停顿，但声音停顿与文字稳定独立计时。上游提供可校验的音频结束位置时，依据实际已处理音频核对停顿；迟到／修订的最终文字只重新等待 350ms 稳定窗口，不再重启整段 1.25 秒。没有时间信息、时间越界或恢复重放无法对齐音频时钟时，继续从文字变化开始保守等待 1.25 秒，保护只有 ASR 检出的弱声。后续声音活动仍延后发送，未定稿分段仍阻止发送；手动发送可跳过停顿，但不能发送未完成的识别文字。900ms 声音释放只提前提交 ASR 缓冲，声音活动检测本身不能产生消息。
- ASR 能力声明区分片段定稿（`segment-final`）、声学停顿（`acoustic`）、手动提交（`manual`）与语义结束（`semantic`）。`final` 只锁定片段文字，实际 `turnEnd` 需要独立证据；能力声明本身也不是一次轮次结束事件。本阶段不启用语义提前发送、不增加语义断句模型调用，所有模式仍保留 1.25 秒回退。SAUC 传递有效 `end_time`，其 `definite` 不推断语义结束；Qwen 关联同一 item 的 `speech_stopped.audio_end_ms`，只标声学结束；OpenAI 手动模式标明 commit，不能当作用户说完；ElevenLabs Scribe 声明 VAD 能力，但没有时间／结束原因的 committed 文本仍按回退处理。fallback 只继承实际胜出的供应商能力与事件，旧连接回调和恢复后的失配时间戳不能缩短等待。
- 普通交流进入本次通话；只有实际执行请求或明确要求后台／主任务处理的工作才交接。已有上下文足以回答的总结、解释、建议、草稿和计划留在通话里；不能仅因“总结／计划／报告”等词就交接，信息不足或行动意图不明确时先询问。通话专用提示与上下文由 maker-core 管理，不改变主任务的系统提示。交接时主任务收到的正文是用户在通话里说的原话，通话模型的理解以「[通话补充]」附在后面；宿主把原话记为用户本人的请求（审核以原话为准），通话模型的补充不扩展权限（2026-11-05）。不执行桌面斜杠命令。
- 默认开启“按句朗读”：可靠标记为 `final_answer` 的回复在输出完整句子后即可开始朗读，未完成的尾句留到后续输出或完成时再处理。关闭后，等整条最终回复经过持久化完成标记确认再朗读。按本次语音发送的 clientId 关联，不朗读历史、过程文字、工具、子代理、内部协调或群来源私信。文本消息始终是对话记录的正本。
- 在“伙伴设置 → 语音”中独立选择朗读模型和音色，按当前账号下的伙伴保存，不改变聊天模型。来源包括有权限的 Cindy AI，以及已连接的本地 BYOK 供应商；候选必须是 `audio_speech`、未停用且具备可用的 API key 或明确的本机免鉴权连接。同名模型按连接 ID、runtime 和上游模型 ID 区分，不能借另一连接的密钥。无候选时显示空状态，不采集麦克风。语音设置页在目录读取成功且候选为空时仅显示介绍（支持 MiniMax、ElevenLabs、Qwen / CosyVoice HTTP 与 OpenAI 兼容语音合成接口）和“前往模型供应商”入口，隐藏配置说明、模型选择与刷新、按句朗读和恢复默认，不清除已有偏好。跳转复用既有离页保存检查；返回页面时重新读取目录，有可用候选后显示完整配置并隐藏接入提示。首次加载不闪现配置控件；目录读取失败时显示错误和重试入口，不误报为空列表。
- “按句朗读”同样按伙伴保存，未设置时继承开启默认值。显式开关保存在已有语音设置的 `conversationSentencePlayback` 映射中，不另建配置文件；恢复默认删除当前伙伴的覆盖，不影响其他伙伴。切换模型或音色不重置此开关；仅修改开关不丢弃尚未补齐的音色草稿。设置在下一次开始语音对话时生效。
- BYOK 支持 OpenAI 兼容、ElevenLabs、MiniMax、Qwen3-TTS HTTP 和 Qwen-Audio / CosyVoice HTTP 语音接口。已知官方 HTTPS 地址自动匹配并固定接口；Alibaba 平台还需匹配已验证的具体型号及地域，设置页隐藏接口选择及自动匹配说明，用户只需选择模型和音色；Main 同样采用该官方接口，不接受旧偏好或调用参数切换到其他厂商协议。自定义／中转地址保留手动选择；已声明的 OpenAI speech 协议可作为默认，其余候选（包括显式未验证协议）须用户明确选择。不能只凭模型名、`mode` 或聊天协议推断，切换接口不会更换连接地址或凭证。这个覆盖仅作用于当前伙伴的朗读，不重写公共 Registry 或供应商的聊天协议。音色支持列表选择、手动输入和试听；本次不提供创建或删除克隆音色的能力。
- 模型、语音接口和音色为伙伴级显式偏好，重开设置、重启后保留。设置页只负责配置与试听，不创建通话。离开设置前等待试听停止和有效音色保存；保存失败保留当前页面。未补齐的型号／接口／音色选择仅作本地草稿，不覆盖此前可用偏好。尚无 canonical 任务时可配置，试听需等待伙伴对话建立。恢复默认删除该伙伴的选择，继续跟随可用目录；已有旧版全局偏好仍可继承，单独重置一个伙伴时以 `null` 清除该伙伴的旧偏好继承，不复制默认模型、不影响其他伙伴。保存失败明确提示。保存的连接消失或停用时保留选择并禁止开始，不静默改用同名模型。
- 更换连接、runtime、型号或接口时，不沿用旧音色；目标型号有明确参考默认值才填入，否则等待用户选择或输入。同一连接下的不同型号也不视为音色兼容。已有保存音色不因刷新失败、列表未收录而被覆盖；刷新失败保留已知名称，成功获取后仍未收录的 ID 显示在手动输入中。
- 旧偏好中的接口与官方地址冲突时，面板采用官方接口，接口选择仍隐藏，在音色区域上方提示重新选择音色，重新选择前不试听或开始；正确接口下的已有音色继续保留。读取偏好时不写回推导默认值，用户选择音色后通过既有保存流程移除不适用的接口覆盖。自定义／中转地址的显式接口与音色偏好不受影响。
- 刷新重新读取当前有效目录，并尝试刷新 Cindy AI；Gateway 刷新失败不阻止本机 BYOK 目录显示。新增第三方型号仍沿设置页已有的获取列表、手动添加和启用流程。
- 朗读结束继续监听。检测到可能开口时先暂停播放并保留待回复的关联；只有最终、非空的新发言提交时才永久取消旧朗读，新的文字仍投递到原任务。仅有噪声或最终为空时，停顿窗口结束后恢复等待或从原播放位置继续，不再次请求合成。用户明确停止朗读仍立即取消；停止朗读不会取消 Agent 工具、清空任务队列或代答权限确认。
- 静音仅关闭麦克风采集和 ASR 输入，保留当前通话、伙伴任务、待回复关联和朗读队列；静音期间仍可继续收听新到达的回复。若因疑似插话暂时暂停朗读，静音会恢复原朗读。按钮切换为“取消静音”，显式操作后重新开启输入；开启失败保持静音并提示重试，不中断朗读。未发送的识别文字留在面板，可点次要“发送”操作，或取消静音后与下一段发言合并；单纯取消静音不自动发送。已被任务接收的输入不因迟到确认而重复发送。
- 普通提问卡显示在主窗口时保留麦克风与 ASR，暂缓朗读；卡片不在主窗口屏幕上（用户看别的任务，或在副窗口查看）时不接受语音作答，发言按普通通话处理，操作条提示有问题等待回答，回到任务后恢复语音作答。可说“第一项／第一个”或完整选项名称，编号按卡片实际显示的选项顺序计算。明确单选直接复用卡片提交；多选先更新勾选，需说“确认选择”或点击确认后提交，“取消选择”清除当前选择。歧义或无法匹配时留在卡片，提示重新说编号／完整名称或手动选择，不猜测答案；无选项的普通问题先将识别文字放入原有回答草稿，确认后提交。语音答案绑定发声开始时的问题步骤，切题、替换请求或手动操作后迟到的识别不得回答新问题，也不转成普通聊天消息。卡片提交回执、失败保留及后续执行均复用已有接口；问题解决后继续原任务的回复朗读，不重建麦克风。待回答的问题阻止空闲退出；现有明确退出／告别规则仍有效。诊断只记录通话 ID、路由结果和字符数，不记录问题或回答正文。
- 权限、计划或其他执行批准，以及任务队列暂停时，仍关闭麦克风并暂停语音模式，即使该任务不在屏幕上；不得用普通提问卡的语音入口代答，用户完成确认后显式继续。锁屏、休眠同样暂停并释放采集和播放资源，不在后台重新开始；账号切换结束通话。切走任务、隐藏或切换窗口不属于此类，通话继续。
- 未发送的文字在可恢复错误或暂停后留在面板内；用户可选中复制或明确重新连接并发送。TTS 失败保留任务中的文字回复，不自动重发用户消息。等待语音响应或读取音频超时时提示“语音响应超时”；未知原因只说明朗读失败，不推断模型或音色配置有误。

## 交互与动效

语音通话在所属任务的页面上以输入框上方居中的紧凑悬浮操作条呈现；窗口当前不在该任务时，同一操作条显示在主内容区顶部并占用布局高度，不遮挡内容。主窗口与副窗口（完整应用窗口）显示同一通话、可执行同样的操作；分离出的右侧栏窗口和页签窗口是工具面板，使用独立的窗口壳和预加载，本次不显示通话操作条，也不接收通话状态，用户在主窗口或副窗口操作。操作条收起态在左侧保留小尺寸伙伴头像（或普通任务动态声波圆标）、姓名、状态、单行实时发言字幕与轻量展开引导，右侧常态仅保留静音与结束两个圆钮（播报、待发草稿、退出倒计时或断连/暂停时临时展示 1 个互斥情境操作）。操作条在 composer 布局流内预留约 60px 的紧凑空间；完整记录、跨页时的“打开对话”入口与直达系统/伙伴语音设置的快捷入口收在同宽、限高的 Popover 中，展开不推挤主对话，点击外部、跳转设置或按 Escape 可收起。输入框保持挂载，草稿原位保留，通话期间锁定编辑、拖入、快捷键发送和听写；结束后恢复原草稿及语音入口焦点。操作条不新增窗口、语音控制器或状态机。

状态区分读取设置、连接语音识别、开启麦克风、监听、思考、准备语音、朗读和暂停。等待阶段复用 Spinner；音量条仅在监听或朗读时反映实际输入或输出音量。静音只关闭麦克风，思考和朗读继续显示；不会把静音中的播放标为可插话。操作条使用约 200ms 的淡入／淡出及占位收展，复用 SectionCollapse 与现有 motion token；关闭后立即释放麦克风、ASR 和播放，短暂保留的画面不可交互，不等待退场动画才清理。快速重新打开可中断退场，迟到的连接结果不恢复旧通话。进入与详情展开动效、音量条使用 opacity/transform；减少动态效果时瞬时切换。Light/Dark 使用语义颜色，窄窗自动换行，结束操作始终可见。

点击操作条左侧主体展开完整通话记录与语音设置快捷入口，当前识别文字与未发送原句合并在记录流中；收起态仅展示最新单行实时发言，展开后不在操作条重复显示该文本。用户发言靠右用中性气泡，伙伴正文靠左，不逐条重复昵称。通话控件保留伙伴实际姓名。未发送文字可选择复制及手动发送。收起详情或按 Escape 仅关闭详情，不结束通话、不重新启动麦克风、不改变退出倒计时。错误持续显示在操作条下，暂停后保留继续与结束；准备语音和朗读时保留停止朗读。退出倒计时显示原因、剩余秒数与取消入口，沿用既有空闲、明确指令、告别及独立语义判断；退出清理不取消已接受的后台任务。模型、接口、音色与试听仍集中在系统/伙伴设置；详情中的设置快捷入口及标题栏伙伴设置不结束通话并自动收起 Popover，修改在下一通生效；通话期间停用试听，因为试听与通话共用语音占用。

设计依据为 `DESIGN.md` §4 标准控件、§5 圆角分层、§14.4 动效与 `design-governance.md` §13 点击层分类：输入框语音对话入口沿用相邻听写／发送按钮的 30px 圆形控制样式，监听或转写听写内容时不可开启通话；操作条和识别文字详情属于容器，使用 12px 圆角；音量条是无交互的指示层，不是按钮。设置、开始、静音、结束等操作复用现有 Button / Select / Input / FormField，模型、音色及需要手动选择的接口均有可见标签。配置区在设置抽屉内按可用宽度自动换行，音色单独成行。试听可随时停止，主要操作区保持可见。

## 执行边界

- **窗口与资源归属**：麦克风、播放和控制器始终在主窗口的 `GlobalVoiceCallHost`，副窗口发起也转交主窗口；任务页和主内容区只提供显示位置，路由变化不卸载通话。通话期间关闭主窗口后台节流，保证隐藏时计时与音频继续。macOS 和选择托盘的 Windows／Linux 关闭主窗口只是隐藏，通话继续；选择退出应用则结束。副窗口只读状态并转发操作，关闭副窗口不影响通话。主进程只把状态发给主动订阅的应用窗口，只接受主窗口发布的状态；状态通道不进入 device-link 或插件白名单。窗口重载会失去采集，主进程同时结束通话并清除状态，避免留下占用。主窗口尚未就绪（启动或重载中）时，主进程拒绝新的发起，不会先确认再丢弃；线路占用以主进程的线路状态加上语音租约为准：结束中的通话释放线路后，旧通话的采集与朗读还在收尾，租约释放前的新发起同样被拒绝；离开任务页时仍在等待的页面级暂停（远程接手准备、Cindy Make 输入锁定）会保持暂停，回到该任务页后按页面实时状态为准。
- 语音合成通话限 Desktop 本机伙伴一对一。原生双向语音见上文 BYOK 实时语音。
- 新 IPC 只接受可信应用顶层 Renderer，通话运行接口按主窗口、账号代次、callId 和 canonical 任务绑定。callId 在发起请求前生成，使结束按钮也能取消连接过程；它不是授权凭证。接口不加入 device-link 或插件白名单。输入静音控制仍绑定当前窗口与 callId，输入每次重开分配新代次；旧代次 PCM 和识别回调不能进入新输入，结束中的迟到麦克风或 ASR 分配仍须释放。模型权限在开始和每次 TTS 请求、读取时复核。
- ASR 适配器额外提供按上游 utterance/item ID 标识的分段事件，现有累积 `AsrEvent` 合同保持不变。连接在 150 秒轮换，沿用 voice-server 的 dictation 协议；切换期间最多缓存 5 秒输入，不能无声丢弃或重复发送前文。
- Gateway 执行合同为 OpenAI 兼容 `POST <语音 API base>/audio/speech`。服务端下发的是与密钥配对的推理部署地址：仅在本地 Cindy AI TTS 连接中补齐末尾 `/v1`，已有 `/v1` 不重复添加，保留部署路径前缀；不回写聊天、图像等共用的 endpoint，也不改 BYOK 配置的 API base。body 包含 `model`、`voice`、`input`、`response_format: pcm`。PCM 固定为该协议规定的 24kHz、单声道、16bit little-endian。显式声明其他 native API 或 `null` 未验证 API 的 Cindy AI 模型不进入选择器；未声明协议的 Gateway 新模型沿用此端点合同。解析当前及内置 Registry 时均传入已发现的媒体 `mode`，避免 Qwen 等品牌的聊天前缀规则误排除语音型号；精确协议声明仍优先，不因 `mode` 绕过。下发 `mode` 只代表能力分类，不证明具体音色、音频格式或端点可用。回归见 `main/voice-conversation/__tests__/models.test.ts`。
- 凭证只在 Main：Gateway 使用当前账号配对的 baseUrl / 密钥，BYOK 复用对应连接、对应 runtime 的 safeStorage 密钥和固定请求头。排除原生订阅 OAuth、远程或共享供应商；per-model 地址不得跨越凭证所属连接的 origin。开始时固定连接，每次合成与音频读取复核资格及路由/密钥是否变化；变化则停止该语音请求。禁止自动切换到其他供应商、系统朗读或另一条凭证。响应按 Renderer 播放速度读取，播放只预排约 300ms；中断丢弃旧请求和迟到音频。原始音频只在内存，不新增录音文件或对话音频归档。
- 初始实现的声音活动判断是带迟滞的音量检测，配合浏览器回声消除与降噪。它不是语义 VAD，不能保证所有扬声器、蓝牙或噪声环境都能准确分辨插话。

## 本机声纹过滤

- 伙伴语音复用设置 → 语音输入中的「识别我的声音」开关、当前账号在本机录入的声纹、严格程度和现有 `SpeakerFilterService` / `SpeakerGate`。默认仍关闭，不新增伙伴专属开关、声纹副本或音频存储。每次开启麦克风（包括取消静音）读取当前设置；通话中的 ASR 连接轮换保留同一过滤器及其短句上下文。隔离测试实例与正式实例的数据不同，须在测试实例中完成录入和开启。
- 处理顺序为麦克风 → 声纹过滤 → 发声检测与 ASR。被拒绝的声音替换为等长静音，因此不会通过发声事件暂停朗读、重置空闲时间或取消退出倒计时，也不会作为识别文字进入本地／临时语义退出判断。音量指示仍表示麦克风实际输入强度，不代表声音已通过声纹验证。混合说话、回声和声纹误判仍需真实设备验收，不能把过滤器当作身份授权边界。
- 每段被拒绝的声音都会在通话栏伙伴名称下方显示一行「已忽略其他人的声音」，最后一次拒绝后约 4 秒（`SPEAKER_FILTER_NOTICE_MS`）消失，让用户在本人语句被误过滤时知道原因；语音输入的全局浮窗、输入框与提问卡及手机端语音入口使用同一提示与时长，错误提示优先。该提示只是界面状态：不算用户活动、不重置空闲时间或取消退出倒计时；迟到的拒绝结果同样核对通话、输入代次及账号，静音、结束或换输入后不再显示。
- 保留现有 1.5 秒最长判定窗口、短句停顿判定、首音保留及严格程度阈值，不增加第二层声纹判定或插话延时；短句可以在停顿时提前判定，不必凑满 1.5 秒。连续发声须先等待身份判定，所以开启后插话通常比关闭时晚，实际耗时还取决于本机推理和采集设备。
- 1.25 秒自动发送同时检查过滤后音频已累计的静音与原有文字稳定条件，不把等待声纹判定的墙钟时间误算成用户停顿。手动「发送」仍提交已识别的文字，不强行释放尚未判定的音频。停止、静音、权限暂停与故障沿用现有输入清理，丢弃待判定音频；迟到结果再次检查通话、输入代次及账号，不能进入已结束或新输入的 ASR。后台任务、TTS 及退出策略保持原合同。
- 关闭开关、未录入、模型未就绪或平台不支持时，沿用普通输入；运行时引擎异常／超时继续复用现有过滤器的透传降级，不新增静默阻塞。日志沿用 `voice-conversation` 的 `input filter configured`（是否实际启用、通话与输入代次）、`input settled`（过滤后静音时长），以及既有声纹过滤器的判定耗时、接受／拒绝统计和透传原因；不记录声纹、音频或识别正文。

## 按句朗读与完整回复回退

- 提前朗读只接受明确标记为 `final_answer` 的顶层回复；没有可靠阶段标记的引擎仍等待最终完成，不靠标点猜测过程文字是否已成为答案。Main 在每次提前合成前检查是否启用回复处理插件；存在时不发起该次合成，等待最终处理及 `ghostReplyPending` 清除后再朗读。若播放开始后才出现需要等待处理的情况，停止本条剩余朗读，不重复读出已播放内容。
- 文本缓冲按中文句末标点或英文句末边界释放；英文小数、常见缩写和未完成尾句不会被提前当成完整句子。解析未完成的 Markdown 时跳过代码块、图片、链接地址，暂存未闭合的链接和行内结构。最终快照只补尚未朗读的尾部；若此前已排队的前缀被整体改写，取消剩余音频，不把新全文再读一遍。
- 默认模式每段最多 500 个字符，长句优先沿词或从句边界拆分；完整回复模式沿用最多 3500 个字符分段。复用各供应商的 HTTP 音频流适配器，只有一个播放器，最多存在当前段和一个预取段。空队列但模型尚未完成时显示思考状态，完成且全部音频播放完才回到监听状态。可能插话时暂停播放与追加预取，识别为空后从原位置恢复；明确插话、结束、账号切换和权限暂停统一取消当前音频与预取；静音仅停止输入，当前音频和预取继续。
- 按句请求能缩短首句等待，但会增加请求次数，句间音色和语调的连续性取决于供应商；不保证无缝播报。厂商原生文本增量 WebSocket、跨句上下文参数及自适应分句仍属后续适配，不作为本轮已实现能力。

## BYOK 音频合同

OpenRouter 的普通 `/api/v1/models` 目录不包含完整语音列表。对未指定查询条件的官方目录，
模型发现额外查询 `?output_modalities=speech`，按 ID 合并，并仅将明确输出 `speech` 的条目
识别为 `audio_speech`；`audio` 输入／输出的聊天模型保持聊天分类，已有名称、类型及开关覆盖
继续生效。额外查询失败时保留已获取的聊天目录；用户指定的过滤参数或代理目录不被改写。
语音的按字符／时长报价不写入聊天的 token 单价字段。
登录后的发现与手动刷新均在每次分页／语音补查前复核登录代次及当前账号；取消、关闭登录
窗口或切换账号后，不再使用已捕获的凭证追加目录请求，迟到结果不写入模型配置。

OpenRouter BYOK 的官方 `/api` 和 `/api/v1` 连接只在语音请求中统一到
`https://openrouter.ai/api/v1/audio/speech`，使用对应连接的 Bearer key、OpenAI 兼容音频
适配器及原模型 ID；聊天地址不变。每次进入型号、切换型号或点击音色刷新时，从语音模型
目录读取该型号的 `supported_voices`，不套用 Gateway 或厂商直连的参考音色；缺少该字段时
保留手动输入，查询失败沿用现有错误／重试行为，不覆盖已选音色。仍可手动输入并试听。
音色目录仅在内存，不进入公共 Registry 或持久配置。
官方 OpenRouter OAuth 连接同样可用：只放行已识别的 OpenRouter PKCE contract 与官方
API 地址，复用当前账号 generic OAuth 凭证库中的 API key；缺少凭证时不可选、不回退到
API Key 连接的密钥。其他订阅 OAuth、未知 OAuth contract 及代理地址仍不进入此语音路由。

OpenRouter 的 `minimax/speech-*` 型号实测拒绝 PCM，因此直接请求 MP3，不先发起会失败的
付费 PCM 请求或自动换模型。仅匹配官方 API 地址；Gateway、自定义代理与 MiniMax 原生
SSE 仍保持原合同。MP3 每个句段在现有预取阶段完整接收，最多 8 MiB，保留响应头 30 秒、
读取停滞 15 秒及账号／连接／取消校验。通过本机 IPC 返回明确标记的内存音频，由浏览器
原生解码器按实际采样率解码，再复用有界播放、暂停与插话取消；不落盘、不新增解码依赖。
解码后最多 10 分钟，迟到解码结果不可在取消后重新播放。按句切分及一个预取段保持不变，
但 MP3 需收齐当前句段才能解码，不承诺逐音频帧开播；其他模型仍边收 PCM 边播放。

OpenRouter 没有统一的型号语速范围，部分上游会拒绝非默认值，因此本阶段使用供应商默认
语速，不发送 `speed`；设置页复用“不支持调整语速”的现有状态。Main 投影的可选
`speedRange` 为本机能力信息（`null` 表示不支持、缺省沿用原协议范围），不接受 Renderer
自报能力、不写入偏好、不加入远程协议。旧偏好中的语速在运行时忽略，明确修改设置时才
通过原保存流程移除。可发现和可选择不等于账户具有执行权限；音频听感仍需按实际上游验收。
接口依据：[OpenRouter TTS](https://openrouter.ai/docs/guides/overview/multimodal/tts)。

| 接口 | 请求与鉴权 | 响应 |
| --- | --- | --- |
| OpenAI 兼容 | `<base>/audio/speech`，Bearer，`model / voice / input / response_format: pcm` | 原始 24kHz、单声道、16bit little-endian PCM |
| ElevenLabs | `<base>/text-to-speech/<voiceId>/stream?output_format=pcm_24000`，`xi-api-key`，`model_id / text` | 原始 PCM |
| MiniMax | `<base>/t2a_v2`，Bearer，`stream: true`、`exclude_aggregated_audio: true`、`output_format: hex`、`voice_setting.voice_id`、24kHz 单声道 PCM | SSE JSON 的 hex 音频；检查业务错误及格式，结束包的聚合音频不重复播放 |
| Qwen3-TTS HTTP | `<base>/services/aigc/multimodal-generation/generation`，Bearer，`x-dashscope-sse: enable`，`model / input.text / input.voice` | SSE Base64 的 24kHz、单声道、16bit little-endian PCM；必须收到 `output.finish_reason: stop` |
| Qwen-Audio / CosyVoice HTTP | `<base>/services/audio/tts/SpeechSynthesizer`，Bearer，同一 SSE header；`input` 中明确 `format: pcm / sample_rate: 24000`，显式语速映射到 `input.rate` | 同上；句子边界帧允许无音频，最终完整文件 URL 不下载、不重复播放 |

已知官方 HTTPS origin（默认端口）固定使用该服务的接口；具体列表由 `main/voice-conversation/models.ts` 维护；Alibaba 多接口平台同时核对精确型号和地域，不按品牌前缀推断。此规则确定执行适配器，不修改 Registry 的 `nativeApi` 声明，也不证明目录里的型号可执行。ElevenLabs / MiniMax 使用文档规定的 `/v1` 语音端点，MiniMax 的 `/anthropic` 聊天路径不会被沿用。用户指定的兼容代理保留配置的 API base 路径前缀；如果代理提供不同的语音根路径，应在设置中新增独立连接。接口选择不证明供应商的型号、付费方案或音色可用，执行失败仍回到文字。

原生接口依据：[ElevenLabs stream](https://elevenlabs.io/docs/api-reference/text-to-speech/stream)、[MiniMax HTTP TTS](https://platform.minimax.io/docs/api-reference/speech-t2a-http)。响应有类型、大小、超时和完整性检查，重定向被拒绝，上游原始错误不穿过 IPC。流式传输与插话取消共用原有代次检查和播放背压，不增加音频落盘。

### Qwen / CosyVoice HTTP 接入范围

- Qwen3：`qwen3-tts-flash` 在 `dashscope.aliyuncs.com` 或 `dashscope-intl.aliyuncs.com` 自动使用 `/api/v1` 下的多模态合成接口；同 origin 的 `/compatible-mode/v1` 聊天连接可以复用凭证。其他型号（包括 Realtime）不因名称前缀自动匹配。
- Qwen-Audio：`qwen-audio-3.1-tts-flash`、`qwen-audio-3.0-tts-plus`、`qwen-audio-3.0-tts-flash` 使用 `<workspace>.cn-beijing.maas.aliyuncs.com` 或 `<workspace>.ap-southeast-1.maas.aliyuncs.com` 下的 `/api/v1`。CosyVoice 的 `v2`、`v3-plus`、`v3-flash`、`v3.5-plus`、`v3.5-flash` 仅对文档支持的北京 workspace origin 自动匹配；原公共 DashScope 聊天地址不会自动变成 workspace 地址。
- 配置沿用“模型供应商”中的连接、密钥和模型列表：已发现或手动添加并标记为“语音合成”的模型，才进入伙伴设置候选。型号资料不增加账户授权。自定义代理保留 API base 前缀，并可显式选择 `Qwen3-TTS (HTTP)` 或 `Qwen-Audio / CosyVoice (HTTP)`；代理必须实现选中的实际接口。无匹配协议时继续要求用户选择，不换 origin、地域或密钥。
- Qwen3 每个 HTTP 请求最多 600 字符：传输层按 UTF-16 长度保守切分，优先句子/空白边界且不切断代理对，不截断文本。播放拉取到上一段完成后才请求下一段；每段重新核查当前连接，取消、插话、账号变更或读取失败后不再请求剩余段。每段单独检查非空且 PCM 字节对齐。既有整次朗读大小、超时和播放背压上限继续生效。
- Qwen3 HTTP 没有已验证的语速参数，因此隐藏语速滑块，切换到它时不携带旧语速；Qwen-Audio / CosyVoice 支持 `0.5–2`，由 UI 与 Main 共用限制。输出统一为 PCM 24kHz 单声道，不改变播放器。
- 系统音色按官方目录、精确型号和已知地域收录，展示官方名称，选择与请求保留完整且区分大小写的 ID。Qwen3-TTS Flash 为 48 个；北京 CosyVoice v3-flash / v3-plus / v2 分别为 88 / 2 / 106 个；Qwen-Audio 3.1 Flash / 3.0 Plus / 3.0 Flash 分别为 68 / 2 / 12 个（2026-10-21 核对）。新加坡按文档排除仅北京的音色；自定义代理地域未知时保留该型号参考集并提示兼容服务支持可能不同。CosyVoice v3.5 没有系统音色。系统目录不包含另行下载的基础音色包，也不保证当前账户可执行。
- Qwen-Audio / CosyVoice 使用当前连接 `<base>/services/audio/tts/customization` 的 `voice-enrollment` 查询自定义音色：`list_voice` 分页获取，缺少型号或状态时以 `query_voice` 补齐，只合并 `target_model` 精确匹配且状态为 `OK` 的音色，不按音色 ID 前缀猜测绑定。请求不换 origin、路径前缀、地域或密钥；最多 10 页、每页 100 条，额外详情查询最多 100 次，共用 15 秒总时限。达到上限提示手动输入，查询失败保留系统音色及本轮已核实的结果并提示重试。账号或连接变化仍丢弃所有结果，不将它当作可恢复的供应商故障。
- Qwen3 标准 Flash 仅使用系统目录；不向它调用另一系列的自定义音色 API。所有查询均不创建、更新、删除或克隆音色，不下载返回的音频 URL，不传递音色设计提示词等私有元数据到 Renderer。所选 ID 与已有偏好不因刷新自动更改。
- SSE 共享有界分帧器，Base64 与 MiniMax hex 分别解码；业务错误、无结束标记、无效编码或空音频都按既有合成失败处理。音频只在内存中；最终 URL 不请求，不向它传递凭证。适配器仍是代码，不接受服务器下发请求模板。
- 这是客户端执行器与本地伙伴偏好的扩展：不修改公共 Registry、服务端 schema、Gateway 鉴权或模型下发；没有服务端合并顺序要求。不包含 Realtime/WebSocket 增量文本、音色克隆、语言/情绪/SSML 设置。真实供应商联调独立记录，单元测试与 UI 截图不代表账户授权或端到端语音验收。

契约来源（2026-10-21 核对）：[Qwen3-TTS HTTP](https://www.alibabacloud.com/help/en/model-studio/qwen-tts-api)、[Qwen-Audio HTTP](https://www.alibabacloud.com/help/en/model-studio/qwen-audio-tts-http-api)、[CosyVoice HTTP](https://www.alibabacloud.com/help/en/model-studio/cosyvoice-tts-http-api)、[型号和地域](https://www.alibabacloud.com/help/en/model-studio/non-realtime-tts-user-guide)。

音色目录来源：[Qwen3](https://help.aliyun.com/zh/model-studio/qwen-tts-voice-list)、[CosyVoice](https://help.aliyun.com/zh/model-studio/cosyvoice-voice-list)、[Qwen-Audio](https://help.aliyun.com/zh/model-studio/qwen-audio-tts-voice-list)、[账号音色查询契约](https://help.aliyun.com/zh/model-studio/voice-clone-design-http-api)。

## 音色目录与试听

- 音色菜单在悬停或键盘聚焦的行内提供试听按钮；准备和播放中的按钮保持可见并可停止。悬停／聚焦不请求语音，点击试听复用当前模型与语速，保持菜单打开且不改变已选音色；只有点击名称才保存。切换试听对象先停止上一段，关闭菜单（含 Escape／点外部）、改选音色、切换模型或离页均停止试听，复用既有取消与迟到结果保护。菜单由共享 Popover、菜单行和 Button 组成，选择与试听是同级按钮，支持方向键浏览、Tab 到试听及 Enter／Space 激活；不在 listbox option 内嵌交互按钮。菜单内保留试听状态和失败反馈，设置页不再重复展示独立试听区；手动音色在输入框旁保留试听／停止按钮及状态反馈，试听采用当前语速。
- 伙伴语音设置提供「语速」，属于常规偏好，与音色一起保存在既有伙伴配置；只记录用户显式选择，旧配置缺字段时保持默认 1.0×，恢复默认删除 override。通话、按句朗读、消息朗读和试听共用；改动用于下一次合成，修改设置会停止当前试听，不修改已经生成的 PCM 或播放器采样率。
- 原生语速范围：OpenAI `speed` 为 0.25–4，ElevenLabs `voice_settings.speed` 为 0.7–1.2（Eleven v3 不提供此控件），MiniMax `voice_setting.speed` 为 0.5–2。UI 与 Main 共用范围定义；Main 按实际解析出的接口验证，不能靠界面传来的接口覆盖越界。切换模型时把显式语速限制到新范围并显示调整提示；不支持时删除该次新选择中的语速 override。目录变化只调整当前有效值，不自动重写持久配置。兼容网关是否转发参数仍须按实际连接试听验证。
- 参数依据：[OpenAI Speech](https://developers.openai.com/api/reference/resources/audio/subresources/speech/methods/create)、[ElevenLabs speed](https://elevenlabs.io/docs/eleven-creative/playground/text-to-speech#speed)、[MiniMax HTTP TTS](https://platform.minimax.io/docs/api-reference/speech-t2a-http)。

- **OpenAI 兼容**：仅对已知精确型号及已知格式的日期版本提供代码内的官方参考列表；`gpt-4o-mini-tts` 与 `tts-1` / `tts-1-hd` 的集合分开。未知型号不强行填 `alloy`，也不探测不存在的通用 `/voices`。兼容服务可能只实现部分音色，列表明确标注为参考，是否可用仍需试听。[资料来源](https://developers.openai.com/api/docs/guides/text-to-speech#voice-options)。
- **Cindy AI Gateway**：在服务端尚未提供音色目录接口时，为明确匹配的 `elevenlabs/eleven_multilingual_v2`、`elevenlabs/eleven_v3` 和 `minimax/speech-{2.8,2.6,02,01}-{hd,turbo}` 提供各 4 个公共参考音色，维护在 `shared/speechVoices.ts`。ElevenLabs 采用官方旧默认音色的替代项 Talia、Darian、Eldrin、Elowen；MiniMax 采用官方系统音色候选，不宣称已通过 Gateway 验证。进入页面和刷新均读取本地参考表，不探测 `/voices`，不增加可用模型或授权。仅新选择使用参考默认值，已有音色 ID 和手动输入继续保留，试听仍使用当前 Gateway 的真实合成接口。未来接入 Gateway 音色目录时，应以该连接的成功响应为准（包括空列表），不能用参考列表掩盖服务端结果。[ElevenLabs 替代说明](https://elevenlabs.io/docs/help-center/product/voices/my-voices/what-are-default-voices)、[MiniMax 系统音色](https://platform.minimax.io/docs/faq/system-voice-id)。
- **Gateway Qwen**：`qwen/qwen-audio-3.1-tts-plus` 同样走 OpenAI 兼容接口，提供龙安灵心_v3.1、许南川、龙安欢_v3.1、龙安风悦_v3.1 四个参考音色，新选择默认龙安灵心_v3.1。名称和完整 ID 来自 [Qwen-Audio 官方目录](https://help.aliyun.com/zh/model-studio/qwen-audio-tts-voice-list)，2026-10-23 已通过 Gateway 实测四个音色的 PCM 合成；该结论不扩展到其他 Qwen 型号或 BYOK 原生接口。该型号的语速范围为 0.5–2，UI 与 Main 共用限制；Gateway 实测 0.5 / 1.2 / 2 成功，0.25 / 4 失败，不能直接套用 OpenAI 的宽范围。范围依据见 [Qwen-Audio HTTP 参数](https://www.alibabacloud.com/help/en/model-studio/qwen-audio-tts-http-api)，更换模型沿用已有的语速调整提示，不自动重写旧偏好。刷新、手动输入、已有偏好和试听仍沿用上述 Gateway 规则。实现见 `shared/speechVoices.ts`，回归见 `main/voice-conversation/__tests__/voices.test.ts`。
- **BYOK ElevenLabs**：从对应连接的 `/v2/voices` 分页查询账号音色；由既有 `/v1` base 替换末段，保留代理 origin 和路径前缀。无版本后缀的自定义代理尝试其 `<base>/voices` 旧接口。`high_quality_base_model_ids` 不作为模型可用性的硬过滤条件。失败时允许重试或手动输入。[资料来源](https://elevenlabs.io/docs/api-reference/voices/search)。
- **BYOK MiniMax**：调用 `<base>/get_voice`，`voice_type: all`，合并 `system_voice`、`voice_cloning`、`voice_generation`；名称与 ID 分开，缺名称时显示 ID。音色 ID 接受真实型号所需的空格、括号等字符，保留长度、控制字符和路径分隔符校验。[资料来源](https://platform.minimax.io/docs/api-reference/voice-management-get)。
- 音色选项与当前选中项默认只显示名称及供应商提供的风格说明；同名音色附加短 ID 尾缀，尾缀冲突时延长至可区分，缺名称时回退为完整 ID。不提供已选音色的 ID 展示栏或复制入口；手动输入仅作为目录外音色的兜底。显示缩写不改变选择值、伙伴偏好或合成请求中的完整 ID，也不触发已有偏好重写。
- 进入页面先读取该伙伴已保存的选择，并显示所选音色上次成功获取的名称，再后台刷新目录；名称变化只更新显示，不改选音色、不重写伙伴偏好。没有名称缓存时，在原选择框内显示加载状态，不提前判定已选音色缺失或展开手动输入框。同一路由刷新保留现有名称和列表，刷新失败保留已知名称并提供重试提示；没有已知名称且获取失败、返回空列表或成功获取后已选 ID 未收录时才进入手动输入兜底，用户也可主动选择手动输入。切换伙伴、连接、runtime、型号或接口后立即隔离旧列表，迟到结果不能覆盖当前页面。加载状态使用既有控件和 Spinner，不通过新增、移除一整块表单表达加载。
- 用户主动切换朗读模型时，优先使用该型号的已知默认音色；没有默认音色则在当前路由的音色目录成功返回后选择第一项，通过既有伙伴偏好保存完整选择，适用于所有供应商。空列表或查询失败不保存不完整选择，重试成功可继续补选；用户开始手动选择或输入（包括清空输入）后取消自动补选。打开页面、恢复默认和已有选择的目录刷新不触发补选或偏好重写；不跨模型沿用音色，不增加逐模型历史记忆，也不自动试听。实现与回归见 `CompanionVoiceSettings.tsx`、`SpeechVoicePicker.tsx` 与 `CompanionVoiceSettings.test.tsx`。
- 目录请求只在 Main 使用当前连接的凭证，拒绝重定向，限制 15 秒、每页 2MB 和最多 1000 个音色 / 10 页；超过显示范围时提示手动输入兜底。账号、密钥或路由在请求期间变化则丢弃结果。账号专属完整音色列表只留在面板内存，不写入公共 Registry 或新的配置文件；已有伙伴偏好仅保存所选 ID，不自动迁移或重写。所选音色的显示名称单独缓存在现有 Renderer localStorage，按账号、伙伴、完整模型路由及音色 ID 匹配，每个账号最多 64 条，不含凭证或执行权限；重开、Renderer 重载后可复用，缓存损坏或不可用不影响真实配置。账号切换前发起的迟到请求不得写入缓存。
- 用户点击试听后，以当前连接、型号、接口和音色合成短示例文本，并明确提示可能产生用量。复用既有 PCM 合成、解码和播放；不采集麦克风、不发送伙伴消息、不调用聊天模型，不使用供应商返回的任意 `preview_url`。试听结果表示这次调用结果，不持久标记整个账号或型号已验证。
- 试听与语音模式/听写互斥，绑定可信窗口、账号和伙伴 canonical 任务。生成过程中也可停止；改选、隐藏页面、关面板、账号变化、系统挂起或权限阻塞时取消；开始语音前等待试听停止。窗口销毁与 60 秒总时限均释放 Main 的语音占用。晚到的结果不恢复播放、不覆盖新选择。

## 诊断日志

复用现有 Main / Renderer `createLogger`，使用 `voice-conversation` / `r:voice-conversation` scope，统一写入既有 `main-YYYY-MM-DD.log`，沿用按天轮换和 30 天保留规则。开发实例保存在 `apps/desktop/logs`，安装版在当前 `userData/logs`；不创建另一套日志文件或音频存储，不改变现有上传来源白名单。

记录通话开始、ASR 就绪、发送判定、消息关联、可能插话时的暂停与恢复、明确取消、TTS 请求 / 响应状态 / 首段 PCM / 完成，以及播放调度和失败。退出诊断记录倒计时开始／取消、退出原因（空闲超时／明确指令／告别／临时语义判断／手动／Main 结束）和资源清理耗时及失败操作数；不逐秒输出倒计时。用 callId、clientId、requestId 关联各阶段，只附接口枚举、耗时、字符数、字节数、HTTP 状态和受控错误码；发送判定包含手动或停顿触发、距离最后一次声音或文字更新的毫秒数、ASR 稳定时长。噪声归零也留下判定记录，便于区分“没有触发朗读”“上游失败”和“播放被暂停或取消”。不记录识别文字、回复正文、音频、音色 ID、供应商地址、请求头、凭证或上游原始错误，不逐音频帧输出日志。新增 scope 沿用现有默认不上传规则，诊断完整记录保留在本机。

麦克风诊断只从既有音频引擎事件挑选白名单字段：实际生效的回声消除、降噪、自动增益开关，采样率、声道数和延迟；浏览器未返回的参数记为未知，不把请求值当成生效值。记录 AudioContext 状态、处理器路径、采集就绪／首帧耗时、静音切换／恢复失败阶段、状态停留时长和疑似插话的暂停时长。丢弃设备名称、deviceId、groupId、原始异常与任意附加字段；不按帧输出音量日志。

ASR 输入故障统一通过现有 WARN `input failed` 记录受控原因：`final_timeout`（等待定稿满 8 秒）、`upstream_disconnected`、`upstream_error`，以及缓冲上限、文字上限和连接轮换失败。附通话／输入代次、等待时长、待定稿分段数量、字符数及缓冲音频时长；不记录供应商原始错误、分段 ID 或正文。每次失败只记一次，继续沿用原有保留未发送文字和清理流程，不把临时识别文字当作最终结果自动提交。

轻声未触发本地发声检测、但 ASR 已返回临时分段时，同样从文字停顿边界起等待最多 8 秒定稿；新文字延后边界，重复的相同临时结果不延长等待。重新检测到发声时取消旧计时，真实最终结果仍走现有稳定与静音条件。超时保留草稿供恢复，不自动提交临时识别结果。

SAUC 使用 `result_type=full`，只有 `definite=true` 的分句才不可变；未定稿分句的时间坐标不能充当永久 ID（[协议依据](https://docs.volcengine.com/docs/DoubaoVoice/bidirectional-streaming-automatic-speech-recognition-websocket?lang=zh)）。适配器按有效全量快照撤掉已被替换的临时分句，避免旧草稿残留并一直等待定稿；保留已确定分句的去重，ACK／缺失或非法分句列表不视为撤稿。修订时用既有 DEBUG `conversation snapshot reconciled` 记录撤掉的临时分句数和当前待定稿数，不记录文本或时间坐标。1.25 秒停顿、文字稳定窗口和真实定稿超时预算保持原值，不通过缩短等待或提交未定稿结果掩盖故障。

办公室噪声排查增加 DEBUG 级 `input settlement blocked`：有待完成的发言且发送判定持续受阻时，每 5 秒至多一条；正常空闲、发送完成、输入停止后不输出。记录发声活动、ASR 未定稿数量、连接轮换、各静音／文字稳定窗口剩余毫秒数，以及最近一帧的 RMS／判定阈值／噪声基线、最近采集／过滤后音频／ASR 更新的间隔。用于区分持续声音、识别未定稿和音频尚未释放，不把“超阈值”当成真人发声结论，也不记录正文或原始 PCM。该诊断不参与发送判定、不更改停顿时长，复用当前日志等级与保存方式；问题确认后复核并移除临时诊断。

按句队列沿用相同日志，增加可朗读句子到达时长、是否完整回复、首句播放调度及句间间隔，区分模型输出等待、TTS 准备和播放器等待；这些时间是本机阶段耗时，不替代真实设备听感验收。

## 消息朗读与静音等待

- 桌面本机普通任务与伙伴一对一的已完成回复，在现有操作栏提供“朗读”。优先使用伙伴已有的朗读选择。尚未选择或已恢复默认时，使用“消息朗读”设置中显示的默认模型和音色，协议和音色可用即可直接朗读，无需先保存。实时通话的模型和音色独立选择。生成中可停止，播放中显示停止按钮；点击另一条回复会先停止前一条。未完成或仍在插件处理中的回复、仅含代码块的消息不提供该动作。
- 点击时重新读取并校验配置，复用现有 Main TTS 队列、PCM 播放器、连接凭证与诊断日志。完整回复分段播放，不截断长文；不启动 ASR／麦克风，不新建任务、不重发消息、不写语音偏好。朗读失败不自动切换供应商或重试。
- 离开伙伴页面、打开设置、账号切换、系统挂起或窗口销毁时释放播放；进入连续语音模式前先等待消息朗读释放。连续语音期间不并行朗读历史消息，避免声音重叠。消息朗读与试听一样，在用户点击后可能产生所选 TTS 的用量。
- **连续空闲 1 分钟后显示 10 秒退出倒计时**。只有输入已就绪，且没有用户发声、识别草稿／未发送文字、发送中的输入、待回复关联、任务／队列／后台子任务活动、待合成／播放中的声音时才计为空闲；不能只看上次 ASR 文字的时间。等待设置、连接、麦克风开启、权限确认或错误暂停期间不计时。任务活动复用当前任务的运行、历史加载、队列、后台模型／Bash 与工作流状态，不因其他无关任务运行而一直保留通话。
- 已接收输入在最终回复前失败或被取消时，按现有任务状态及输入 ID 结束对应的朗读等待，恢复监听和正常空闲判断；保留用户正在说的新草稿，不重发已接收消息、不停止后台任务。普通空闲、排队、自动重试及用量恢复等待不等于任务失败；其他输入的错误不能解除当前回复关联。
- 倒计时期间继续说话或点击“取消退出”即可保留语音；活动结束后重新累计完整 1 分钟。倒计时每次更新及到期前复查任务和语音活动，并校验当前通话代次。任务在倒计时中启动也会取消空闲退出。静音且没有其他活动时同样可空闲退出；取消退出不会偷偷打开已静音的麦克风。声音音量帧本身不重置空闲时间，使用现有声音活动事件，避免底噪永久保留通话。
- 语音退出只检查 ASR 汇总后的完整发言，不检查临时识别文字。首版保守整句匹配：简／繁体“结束语音”“退出语音模式”“关闭语音对话”等明确指令（可带“请”）直接退出；独立“再见／再見／拜拜”及 `bye` / `bye bye` / `goodbye` 显示 **3 秒可取消退出**。英语明确指令支持 `end` / `exit` / `close` + `voice mode` / `voice chat`。只忽略首尾空白和末尾句号／感叹号，保留问号、引号、否定与额外子句；“再见用英语怎么说”“他说了拜拜”“不要结束语音”“暂停一下”不命中本地退出规则，不做子串匹配。已有保留文字或排队发言时不把后来的短语单独当成退出指令。
- 本地退出指令／告别只控制当前语音，不发送成伙伴消息、不新建任务、不调用额外模型。告别倒计时暂时暂停朗读，保留位置、回复关联及队列；取消后恢复，新的用户发言仍走原有插话流程。所有退出复用原有资源清理，关闭麦克风、ASR、TTS 及面板，恢复输入框焦点，保留历史与伙伴上下文，**不停止已接受的伙伴任务或后台工作**。迟到回调不能恢复旧通话或结束新通话。
- **发送与语义退出判断并行**：本地规则未命中的完整发言直接走原有伙伴发送流程，在正式消息中显示原句，不额外插入“待发送”气泡。语义开关开启或关闭都不增加发送等待，也不阻塞后续消息与回复朗读；原有发送前检查、权限及接收流程保留。语义判断只决定是否结束当前语音，不能拦截、撤回或重复发送消息。
- 本地规则未命中时，可用**独立临时语义判断**补充自然表达：只发送当前 ASR 最终完整发言，不读取或发送伙伴身份、历史、长期记忆、工作目录、工具和上一条响应；调用现有无工具 HTTP 文本通道，固定使用 canonical 任务保存的供应商、引擎与型号，分类请求本身不创建／唤醒 Agent，不写入伙伴消息或学习链；原始发言先进入独立通话；复合退出需要主任务接受工作，不能把通话上下文接收当作任务接受。只接受严格 `EXIT` / `CONTINUE` / `SUBMIT_THEN_EXIT`。`EXIT` 只用于没有工作或实质消息的独立退出。否定、引用、讨论退出功能、暂时暂停／静音／停止朗读，以及“等报告做完再挂断”等以未来结果为退出条件的要求仍按普通文字处理，保持语音；不确定时同样继续。
- “帮我查资料，然后退出语音模式”等明确交代工作后离开语音的复合发言使用 `SUBMIT_THEN_EXIT`：把 ASR 原句完整提交到原伙伴任务，不让分类模型提取、改写或删减指令。判断先返回、发送尚未确认时显示“正在提交，成功后退出语音模式…”，保留取消退出入口；只有判断确认退出且发送返回已接受并关联到输入 clientId 后，才**立即退出，不再倒计时**，不等待后台执行完成。判断晚于接收回执时直接退出，不再发一次消息。等待接收期间取消退出只取消关闭，不撤回或重复发送工作；独立告别和纯语义退出仍保留 3 秒可取消倒计时。
- 真实模型可能误判；纯语义 `EXIT` 也先确认原句已接受，再开始 3 秒可取消倒计时。点击取消、重新开口、静音或权限暂停只取消退出，不将已经发送的消息恢复成草稿、不撤回或重复提交。发送失败则保留尚未发送的原句，取消自动退出并显示原有错误／重试入口；重试不重新分类或恢复已取消的退出意图。
- 前一句发送失败时，按发言顺序保留失败原句、排队发言和随后尚未定稿的新草稿。定稿文字进入队列后不再同时作为草稿拼接；用户实际重复说出的相同内容仍须保留。
- 前一句已经出队、仍等待发送前检查或接收回执时，后来的明确退出指令与告别倒计时不能使该发送失效：等待确认已接受后再关闭。新的发声、静音、权限暂停或明确取消会撤销等待中的退出，迟到的接收回执不能重启退出。手动结束及账号／页面生命周期清理仍立即释放资源，不推迟强制关闭；后台已经接受的工作不受影响。
- 内部开关在 `apps/desktop/src/main/voice-conversation/semanticExitConfig.ts` 的 `SEMANTIC_VOICE_EXIT_ENABLED`，暂设 `true` 供本地验收；改为 `false` 并重启 Desktop Main 后，完全跳过语义模型请求，本地指令、告别及空闲退出仍生效。没有 UI 开关或持久化偏好，不改用户已有设置。开启时未命中规则的短发言会多一次后台模型调用及相应用量；整条判断（含路由与凭证读取）最多等待 2 秒，该等待不在消息发送链路中。超时／失败／不支持直连／所选路由不可用时保留语音模式，不影响已开始的原句发送，不换模型兜底。超出 512 字符的完整发言直接继续，不截断后判断；带有未发送／排队上下文或重试的输入不单独取后半句判断。
- 语义 IPC 仅限可信本机顶层 Renderer，绑定 sender、callId、ASR 代次和最后一次最终识别 ID；文字由 Main 读取自己的临时 ASR 结果，同一结果最多判断一次。新发声、静音、权限暂停和结束会使在途判断失效，结束后新通话不继承旧判断或文字。派发前与结果返回后复核伙伴、账号及模型路由；Main 仅返回本地决定（沿用 true/false，并增加 `submit_then_exit`），UI 再复核当前输入和接收结果：纯退出在接收成功后开启倒计时，复合指令接收成功后立即关闭。没有新增 SSH、device-link、Mobile 或插件执行入口，不改跨设备 wire 协议或权限。分类提示与结果不进 Cindy 历史、长期记忆或正文日志；上游供应商仍按自身请求计费／留存规则处理。
- 诊断沿用 `voice-conversation` 日志，记录 `semantic exit judged` 的 callId、耗时和受控结果（exit／submit_then_exit／continue／disabled／timeout／cancelled／invalid_response 等）。沿用 `voice input accepted`，增加 `voice input dispatch started`、`exit waiting for input acceptance`、`exit input acceptance confirmed`，仅记录通话 ID、受控原因和字符数；不记录判定提示、识别文字或模型回复。模型语义质量和两秒预算命中率须通过真实账号本地测试，单测中的分类替身不能证明识别准确率。
- 运行期保留 `speech requested`、`playback scheduled`、`playback completed`、失败与资源释放等必要日志；不常驻记录 PCM 幅度、音频时钟、节点结束或定时播放进度。`playback scheduled` 仅表示安排播放，完成日志也不证明扬声器实际可听。页面关闭（`view_closed`）、仍打开时的组件清理（`view_cleanup`，包括可能的热更新）和账号切换（`account_changed`）分别记录，不能把生命周期清理推断为用户手动点击结束。所有日志复用现有管道，不放宽既有上传白名单。
- **1.25 秒仍只用于当前发言的停顿发送**，不发送空消息；声音活动释放、ASR 最终文字与稳定窗口仍须满足。静音按钮仍只关闭麦克风和 ASR，保留模式及伙伴回复朗读，随后按上述完整空闲规则判断是否退出。
- 未静音时 ASR 连接按既有 150 秒周期轮换，轮换成功后继续监听；这不是空闲退出。用户结束或账号／系统生命周期变化会停止输入和播放，离开页面不会；权限确认、设备或连接故障会暂停／停止并显示对应状态。网络断开或 ASR 最终结果超时属于故障，不应描述成“静音超时退出”。

## 后续扩展计划

HTTP 执行器已拆成独立适配器，语速与文本长度规则由本地共享模块统一；Qwen / CosyVoice HTTP 范围见上节。公共 Registry schema、更多可配置参数及厂商文本增量 WebSocket 仍属于后续演进方向。

- **独立协议适配器**：新增接口沿用 `main/voice-conversation/adapters/`；适配器负责请求与解码，共享层维护 PCM 格式、完成、错误、取消及资源上限。WebSocket 若要接入，需实现实际增量文本/任务会话合同，不能只替换 URL，不增加第二套伙伴任务或播放状态机。
- **统一参数定义与校验**：已有语速与请求文本限制由 `shared/speechProtocols.ts` 定义，Main 执行前复核，厂商字段映射留在适配器。后续语言、情绪等枚举/默认值继续按实际型号能力扩展，不将远端资料当作通用序列化程序。
- **公共 Registry 扩展**：后续可补充已验证的原生协议标识、型号支持的参数与限制、资料来源。声明须对应实际供应商/型号路由：同一型号通过原厂端点与兼容 Gateway 接入时，协议可以不同；不能从品牌、型号名称或 `audio_speech` 推断。Registry 负责描述能力，协议执行继续保留在代码中，不引入远端 JSON 请求模板或脚本执行机制。
- **正本与兼容性**：新增公共字段或协议枚举时，协调更新 cindy-server 正本、客户端 Bean/解析与校验、客户端离线副本及相应契约测试；按既有 schema/能力协商兼容旧客户端。保留未声明与显式 `null` 的区别及用户显式覆盖语义，未知协议不能因此成为已支持协议。分别记录客户端支持、服务端实现与生产部署状态；目录资料不新增用户可访问的模型、授权或执行路由。
- **配置存储延续**：API base 和密钥继续复用已有供应商连接与凭证存储，伙伴模型、音色等偏好继续使用现有账号隔离的本地设置，不额外创建通用协议配置文件。若后续把接口覆盖从伙伴偏好调整为连接/型号路由配置，须兼容并保留已有显式选择，不能静默覆盖或丢失设置。
- **扩展验收**：每个新适配器需覆盖参数错误、流式完成、业务错误、取消与迟到数据，再用真实供应商验证型号、音色和连续语音体验。新增 Registry 条目或测试替身通过均不能替代真实执行验收。

## 验证

声纹接入回归通过真实 `VoiceConversationInput` 和 `SpeakerGate`、合成 PCM 与推理替身覆盖旁人过滤在发声检测／ASR 之前、160ms／240ms 短句首音保留、连续发声的首个判定窗口、连接轮换保留待判定音频、引擎异常沿用透传降级，以及等待判定不提前发送半句话。Main 服务回归覆盖静音／结束／账号变化后迟到结果隔离、取消静音重读当前过滤设置与静音期间继续朗读；测试不下载模型、不调用真实 ASR，不证明声纹识别准确率或真实插话延迟。

全局通话回归（`GlobalVoiceCall.test.tsx`、`floatingVoiceGeometry.test.ts`、`callCoordinator.test.ts`）使用真实宿主、面板和控制器验证任务页卸载后采集不中断、操作条在任务与窗口级浮层之间切换、进入设置页时悬浮条脱离文档流且默认避让至右下角不引起设置页与左上角返回按钮下移、拖动与键盘微调／双击复位／点击与拖拽阈值区分／起拖自动收起 Popover／窗口缩放钳制在 46px 顶栏之下、第二通被拒绝、不在屏幕上的权限确认仍暂停、卡片不在屏幕上时语音不被丢弃，以及副窗口只转发操作；音频和 IPC 为替身，不代表真实隐藏窗口下的采集与播放验收。

悬浮操作条回归使用真实通话控制器验证展开／收起识别文字不重连、不丢失未发送文字或取消静音；暂停与权限确认时仍可结束，退出倒计时仍可取消。真实 ChatInput 回归验证通话期间输入框保持可编辑与正常发送／排队／停止任务、空草稿不重复显示发起通话入口、退出通话后按需恢复入口焦点且不打断输入。操作条展示层以模拟状态实渲染检查 Light/Dark、320px 窄宽以及各阶段操作可见性；此渲染检查不替代真实 ASR／TTS 端到端测试。

计时拆分回归覆盖迟到修订只等文字稳定、ASR 弱声的音频进度、缺失／非法时间戳回退、重新开口取消待发送、连接轮换时间原点隔离，以及能力声明不能绕过停顿；供应商回归核对 Qwen 声学事件与 OpenAI 手动提交的区别、SAUC 时间投影和 fallback 胜出者元数据传递。仅记录等待依据、结束能力／信号、数量和耗时，不记录转写正文。

停顿与插话回归覆盖 1.25 秒等待、弱声识别、思考停顿后继续说话、空识别和无 ASR 结果的噪声、首轮回复在噪声期间完成、播放暂停后原位置继续，以及权限、静音、退出或明确停止后的迟到结果。临时语义回归覆盖开关关闭零模型调用、精确路由不回退、两秒超时及取消、无历史／记忆上下文、未知结果继续发送、再次发声／静音／关闭后的迟到结果、3 秒退出与取消及原始发言不丢失。空闲／指令退出回归使用假时钟覆盖 60+10 秒、3 秒告别、取消后重新计时、任务启动与发送／等待回复／合成／播放阻止空闲退出、完整发言与引用／否定区分、通话与输入代次隔离、静音不被自动取消以及退出资源清理。按句回归覆盖提前首句、未知阶段与关闭开关时等待完成、插件处理回退及取消竞态、Markdown 尾部缓冲、最终全文去重、前缀替换、顺序播放、单段预取和伙伴开关重开／重置。麦克风静音回归覆盖任务确认迟到、保留并显式发送未发送文字、按句队列继续播放、旧代次 PCM／ASR 隔离、恢复输入失败和退出期间迟到的设备分配。日志测试确认输出只包含白名单诊断元数据，不包含输入、回复、凭证或设备身份。

自动化覆盖分段去重、乱序完成、空转写、连接轮换、权限与账号边界、取消启动、插话抢占、迟到音频、PCM 字节边界、回复关联、无模型空状态及现有 ASR 回归。BYOK 回归覆盖接口请求、SSE 断帧与结束聚合包、连接/密钥隔离、停用与账号切换、伙伴偏好重开与重置、未知接口须用户选择，以及合成失败不换供应商、不重发消息。音色与试听回归包含真实 MiniMax ID、OpenAI 型号差异、ElevenLabs 分页、账号私有列表边界、手动输入与刷新失败、改选清除旧音色、试听取消与迟到结果、窗口销毁，以及试听不启动 ASR。入口回归覆盖设置深链、输入框按钮顺序与草稿保留、缺配置转到设置、直接启动、StrictMode 不重复采集、关闭后的迟到配置结果，以及设置关闭前保存失败不离开。

没有真实 Gateway / BYOK TTS 账号可用于验收时，自动化和组件预览使用明确的测试替身；产品目录不添加演示模型。真实模型开放后，还需验证其音色和 PCM 合同，并在 macOS/Windows 的耳机、扬声器、蓝牙设备上验证连续多轮、回声与插话延迟。测试替身不构成这些项目已通过的证据。


## 独立通话、交接与结果回流

- 通话上下文位于 maker-core，由 Main 提供已有精确模型路由与 canonical 派发适配；Renderer 不运行 Agent 循环，不读取凭证。每次通话独立，不续接上一通电话的临时上下文。
- 使用伙伴身份、用户画像和有界主对话参考。通话没有文件、命令、权限批准或长期记忆写入能力；需要执行的请求进入原主任务，仍走既有授权与队列。普通问题卡只有属于当前通话已交接输入时才接受语音选择，权限卡始终手动。
- 模型以受约束的逐行结构返回完整语句或交接请求。完整语句可流式进入现有按句 TTS 队列；缓冲式上游在返回后播放。交接参数只允许补充说明，原话来自宿主收到的输入并作为用户请求，稳定 clientId 去重；主任务未接受时保留原话，不退出。
- 临时语义判断仍与普通通话提交并行；判定为“交接后退出”时，原句提升为主任务输入，并等待主任务接收再关闭。这期间显示可取消退出状态；语义超时继续通话，不阻塞文字记录。短告别的三秒可取消倒计时、空闲一分钟后的十秒倒计时、静音、插话和声纹过滤保持不变。
- 通话中完整记录只在悬浮条气泡按钮的浮层展示，ASR 临时文字、未发送原话及待确认回答也在同一记录流中，不再另设识别文字区域。收起后保留轻量发送操作；展开／收起不重建采集、朗读或退出计时。用户向上滚动时停止自动跟随，并显示「跳到底部」快捷入口；回到底部后继续跟随。
- 通话卡仍持续按完整轮次和交接状态保存，使用已有消息元数据且正文为空；当前通话不在主对话显示，结束后有内容的通话出现一张默认收起、最大宽度 580px 的卡；日期和时长并入标题行，不再额外占用主对话的时间分隔行。没有非空正文且没有任务交接的记录，在时间分组前过滤，不留下空卡或单独的时间分隔；发送失败的原句、未完成的伙伴正文和任何交接状态均算内容。过滤只影响展示，不删除持久记录；有内容的历史中断记录仍可查看。上下文重建排除该卡，普通通话文字不进入主任务或长期记忆。未保存原始录音。
- 真正交接的输入在主对话标为“来自通话的工作”，保留原句和 user 角色，结果沿原任务流程显示。标记依据宿主稳定交接 ID 和匹配的受保护来源回执，不以正文关键词猜测，亦不作为权限或接收成功凭据。通话浮层在接收成功后提供“查看进展”：定位原任务的交接入口，尚在队列时展开原队列，不再新建或重复发送任务。沿用 Cindy 的语义颜色和按钮，记录浮层复用 Popover，历史卡片复用 Collapse 动效。
- 历史通话卡和“来自通话的工作”卡均在对话内容区域内居中，最大宽度保持 580px，窄窗口随可用宽度收缩。卡片内部标题和正文保持左对齐，通话记录继续以左右位置区分双方；普通伙伴回复仍沿用原来的消息排列。
- 空通话与当前通话的隐藏规则必须在最终消息渲染入口执行，覆盖普通消息、独立历史分页和缓存恢复，不只过滤页面传入的实时列表。结束后的记录不显示“说话后……”引导；该提示仅用于进行中的通话。
- 结果仅观察本通话稳定交接 clientId 后的对应最终回复，不把历史和其他用户输入后的回复当成本次结果。结果只回流一次；通话结束后不再次启动推理或朗读，已经接受的主任务继续运行并在主对话保留结果。
- 调用固定使用伙伴选择的供应商和型号，无法通过现有独立文本通道调用的路由明确失败，不静默换模型。该通道与主任务是两次独立推理，均可能计费。退出意图分类仍保持原来的代码开关与无历史契约。
