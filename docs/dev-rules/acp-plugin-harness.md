# ACP 插件执行引擎与插件模型工程规范

> **状态**：权威开发规则（authoritative）
> **读取时机**：新增或修改 ACP 引擎（`packages/maker-core/src/agents/acp/**`）、插件执行引擎注册／准入／切换／账号池／远程与分享调用／用量统计、插件路由模型、或任何可能受第 4 种引擎 `acp` 影响的跨模块任务入口之前
> **适用路径**：`packages/maker-core/src/agents/acp/**`、`packages/maker-core/src/types/common.ts`、
> `packages/plugin-protocol/src/{pluginHarnesses,pluginHarnessUsageReader,pluginModels}*`、
> `apps/desktop/src/main/cindy-brain/pluginHarnesses*`、
> `apps/desktop/src/main/cindy-brain/runtime/{ghostHarnessesEndpoint,ghostModelsEndpoint}*`、
> `apps/desktop/src/main/plugin-engine-accounts/**`、
> `apps/desktop/src/main/maker-host/{plugin-engine-prefs-store,pluginEngineModelCache,pluginEngineRemoteUse,pluginEngineSkills}*`、
> `apps/desktop/src/main/maker-ipc/{pluginEngineSessionAdmission,sessionAgentSwitchHandler,pluginEnginesIpc}*`、
> `apps/desktop/src/main/device-link/pluginEngineSwitchIntentPush*`、
> `apps/desktop/src/main/im/shared/pluginEngineCatalog*`、
> `apps/desktop/src/main/learn-host/pluginEngineLearnSession*`、
> `apps/desktop/src/main/mcp-integrations/antigravityToolCatalog*`、
> `apps/desktop/src/shared/{agentKindConversion,pluginEngines,pluginModelPicker}.ts`
> **要点**：`EngineKind = AgentKind | 'acp'` 已有 4 种引擎。凡分发引擎的分支必须显式处理 `'acp'`（优先用 `matchEngineKind` 穷举或 `isPluginEngineKind` 显式分流），禁止隐式 `else → 'claude-code'`；`agentKind === 'acp'` 永远与 `providerId = 'acp-plugin:...'` 配对；不支持的入口必须显式 fail-closed。

本文是 Cindy 插件执行引擎（ACP）与插件路由模型的工程规则正本，与
[PI harness 规则](pi-harness.md) 并列。产品定位与全场景能力台账见
[插件引擎与插件模型](../product-rules/plugin-engines-and-models.md)，跨端兼容、wire 字段与旧端降级见
[插件任务执行引擎协议记录](protocol-compatibility/plugin-harnesses.md) 与
[插件提供的模型协议记录](protocol-compatibility/plugin-provided-models.md)，安全与存量插件兼容红线见
[插件运行时安全与作者契约](plugin-security-and-authoring.md)。

## 1. 架构分层与代码导航

```text
Desktop / Mobile UI（UnifiedModelPanel / PluginEnginesSection / PluginModelsSection / pluginEngines.ts）
   │ IPC / Device Link（maker:list-plugin-engines、maker:set-plugin-engine-prefs、maker:get-plugin-engine-usage）
   ▼
Desktop Host（pluginEngineSessionAdmission / sessionAgentSwitchHandler / plugin-engine-accounts / remote-agent）
   │ 注册表 & 进程托管（cindy-brain/pluginHarnesses.ts → nodeRuntimeBroker.spawnHarness）
   ▼
maker-core（packages/maker-core/src/agents/acp/：protocol / connection / capabilities / session / translator / elicitation / briefing / mcp-tool-result）
   │ ACP v1 JSON-RPC（utilityProcess 原始 stdio 逐行，超长行分帧 stdin）
   ▼
插件声明的 JS 入口（harnesses[].entry ∈ node.entries）──► 外部 ACP Agent CLI（如 agy / dsh）
```

| 职责 | 权威位置 |
| --- | --- |
| 通用 ACP 协议、连接、翻译、能力、提问表单、首轮 briefing、MCP 工具结果回填 | `packages/maker-core/src/agents/acp/`（零 Electron、零插件、零具体 CLI 特例） |
| 清单与用量协议解析 | `packages/plugin-protocol/src/{pluginHarnesses,pluginHarnessUsageReader,pluginModels}.ts` |
| 引擎注册表与插件端点 | `apps/desktop/src/main/cindy-brain/pluginHarnesses.ts`、`runtime/{ghostHarnessesEndpoint,ghostModelsEndpoint}.ts` |
| 引擎偏好、模型缓存、远程/分享开关、Skill 扫描 | `apps/desktop/src/main/maker-host/{plugin-engine-prefs-store,pluginEngineModelCache,pluginEngineRemoteUse,pluginEngineSkills}.ts` |
| 任务准入、会话内切换、IPC 投影 | `apps/desktop/src/main/maker-ipc/{pluginEngineSessionAdmission,sessionAgentSwitchHandler,pluginEnginesIpc}.ts` |
| 多账号存储、目录隔离、失败换号与冷却 | `apps/desktop/src/main/plugin-engine-accounts/{store,runtime,agent,failover,ids,paths}.ts` |
| 共享类型、键解析、DB/maker 转换 | `packages/maker-core/src/types/common.ts`、`apps/desktop/src/shared/{agentKindConversion,pluginEngines,pluginModelPicker}.ts` |
| 桌面与手机选择器／设置／收藏 | `apps/desktop/src/renderer/components/new-chat/{PluginEnginesSection,PluginModelsSection}.tsx`、`components/settings/{PluginEngineProviders,OwnRemotePluginEngines,PluginEngineSignIn,PluginModelAdvancedDialog}.tsx`、`lib/pluginEngineFavorites.ts`、`apps/mobile/src/session/pluginEngines.ts` |

## 2. 类型与身份不变量（防漏改与防隐式回落）

1. **区分内置三引擎与全部四引擎**：
   - `AgentKind`（`packages/maker-core/src/types/common.ts`）仅表示内置三引擎（`'claude-code' | 'codex' | 'pi'`），只用于明确限定内置引擎的供应商品类、原生二进制或旧 wire 兼容层。
   - 凡任务生命周期、消息归因、UI 展示、统计、调度、IM、Orca、远程控制、MCP 工具与反馈摘要路径，**默认使用 `EngineKind`（`AgentKind | 'acp'`）**（或 Desktop DB 层的 `DbEngineKind` / `MakerEngineKindWire`）。
   - 做引擎分支时使用 `matchEngineKind(kind, { 'claude-code': ..., codex: ..., pi: ..., acp: ... })` 或 `assertNeverEngineKind`，禁止写 `if (k === 'codex') ... else if (k === 'pi') ... else /* 当成 claude-code */`。
2. **`acp` 必配 `providerId`**：
   - 本机或执行端插件引擎的 `providerId` 固定为 `acp-plugin:<插件实例>:<引擎 id>`；独立拿出的单账号供应商为 `acp-plugin:<插件实例>:<引擎 id>~<8 位小写字母数字>`。
   - 遇到 `agentKind === 'acp'` 但缺少有效 `acp-plugin:` 前缀的请求，必须在准入层明确拒绝（不得按无供应商或默认内置引擎继续）。
   - 从 `providerId` 查找基础引擎注册项时，用 `acpHarnessKeyFromProviderId`（或在 Main 账号层用 `parsePluginEngineProviderId().engineKey`）剥离可选 `~[a-z0-9]{8}` 后缀；查找独立账号供应商身份及其独立设置（停用、关闭模型、思考深度等）时必须保留后缀，`pluginEngineKeyFromProviderId` 返回的键会保留该后缀。
3. **跨端收藏 wire 编码特例**：
   - 统一模型收藏通道（`packages/device-link/src/modelFavorites.ts`）写入插件引擎收藏时，`agent` 固定写 `PLUGIN_ENGINE_FAVORITE_WIRE_AGENT`（`'cc'`），**严禁发 `agent: 'acp'`**——否则旧 Desktop / Mobile 的 `parseModelFavorites` 会拒绝整张收藏表。新端通过 `providerId` 中的 `acp-plugin:`（含 `agent-device-favorite:` / `provider-share-favorite:` 复合前缀）识别插件引擎收藏并忽略 wire `agent`。
4. **身份全程保留（防回退成 Claude Code）**：
   - 同任务切模型分隔卡（`turnModelAttribution.ts` / #13274）、任务摘要（`get_task_digest` / `taskDigest.ts`）、反馈与 Issue 元数据（`issueRuntimeMetadata.ts` / #13153）、侧栏与菜单栏图标（`PluginEngineIcon.tsx` / `PluginEngineMark.tsx` / #12735）都必须保留 ACP 身份、引擎显示名与插件图标，不能因未识别 `'acp'` 而回落为 Claude Code 名称或图标。

## 3. 准入、懒启动与偏好不变量

1. **后端单点准入，不信前端隐藏**：
   - 新建任务、已有任务切入、自动化、Orca Worker、IM 渠道、`/learn`、远程与分享调用，必须通过执行端 `admitPluginEngineSession` / `admitPluginEngineSwitchTarget` / `isPluginEngineOffered*` 复核：插件已启用、已批准、`approvedHarnesses` 已批准、引擎未停用、模型未关闭、且不在 `unavailable` 状态。
   - `hidden` 仅控制模型选择器陈列，**不参与准入**，且不得影响同账号其他电脑或分享受邀者的可见目录。
   - 用户在供应商设置里关闭任一模型后，`defaultModelAllowed` 必为 `false`，本机与远程执行端均拒绝 `model = 'default'`（防止引擎暗中选中被关闭的模型）。
2. **切引擎与绑定自动化的懒启动契约（#13003）**：
   - `performSessionAgentSwitch` 切到插件引擎后会关闭旧会话并把新引擎留到发送事务懒启动。
   - 因此，发送前检查（如调度器 `onPreparing`）对 `acp` 选型必须优先核对持久化路由（仅当活会话已存在时核对活会话），待发送事务实际启动后再在 `onAccepted` 复核活会话；跨插件临时切换还必须记录并恢复原 `permissionMode` 基线，防止覆盖用户在临时切换期间的手动修改。
3. **多账号隔离与存储边界**：
   - `--cindy-account-dir <dir>` 只能由宿主生成在 `owners/<账号>/plugin-engine-accounts/<插件实例>/<引擎 id>/<账号 id>/` 下的一级子目录；注册表启动前复核目录归属与 `accounts.methods` 声明。
   - 插件引擎账号冷却单独存于 `owners/<账号>/plugin-engine-account-cooling.json`（不得混入内置 `subscription-account-cooling.json`，避免旧版写回丢键）。
   - 原始账号指纹不出 Main。用于本机及同账号电脑展示去重的 `accountKey` 只携带规范化插件引擎作用域与指纹的摘要；企业命名空间各自隔离，不对分享访客开放。
   - `kind: 'secret'` 凭证仅由本机受信窗口交 Main 透传给插件 worker 一次，不落盘、不写日志、不进模型，device-link 一律 `PERMISSION_DENIED`。

## 4. 进程、传输与 MCP 工具桥不变量

1. **进程托管与回收**：
   - Main 只启动包内声明且逐字命中 `node.entries` 的 JS 入口，无命令／参数面；停用、更新、卸载与切账号前必须先结束引擎进程并关闭启动闸。
   - 后台自动更新在该插件引擎会话建立、消息准备发送、任务回合运行或回合间后台工作（`hasActiveBackgroundWork`）进行时延后；停止引擎前再同步复核一次，覆盖浏览器与插件连接的等待窗口。更新因旧进程没及时退出而放弃时，等进程真实退出后恢复旧版本并重新放行启动（见[插件运行时安全](plugin-security-and-authoring.md#任务执行引擎harnesses)）。
   - 不对插件引擎进程设固定 8 进程硬上限（#12798）；普通任务空闲 90 分钟后自动释放引擎进程（绑定活跃 PR/webhook 触发或 ≤60 分钟间隔的自动调度时保持常驻，避免重启打断提示缓存）。
   - 长期常驻的 ACP 引擎服务不计入桌面「未完成工作」提示（#13012）。
   - 超过 utilityProcess 管道单帧上限的 ACP JSON-RPC 行必须切分为多帧 stdin 写入（#12061），避免大提示词或大上下文被截断／报错。
2. **远程与分享安全隔离**：
   - 同账号远程任务传固定参数 `--cindy-remote-workspace`，跨账号分享同时传 `--cindy-guest-workspace`；受邀者任务必须同时满足 `remoteWorkspace && guestWorkspace`，且在 `open` / `send` / `steer` / `setModel` 时实时复核授权与 `remoteModelAccess`。
   - 远程工作区依赖 HTTP MCP（`cindy_exec`），握手未声明 `mcpCapabilities.http` 时明确拒绝启动。
3. **MCP 工具结果回填与工具目录预算**：
   - 部分 ACP 外部 Agent 会在 `tool_call_update` 里省略、返回空结果，或对超长 MCP 结果做纯文本截断／包装（丢掉 JSON 内的 `xdt_card_id` / `xdt_anchor_card_id` / `xdt_media_produced` 等宿主呈现 token），导致插件卡片与媒体无法渲染；本机、远程与子代理转录路径通过 `packages/maker-core/src/agents/acp/mcp-tool-result.ts` 从本机 MCP 桥回填权威结果（原 #12891，现覆盖非空截断/包装场景，且 >200KB 裁剪保活 JSON 呈现结构；非 ACP 引擎亦通过 `hostMcpPresentationStore.ts` + `messagePersistBroadcaster.ts` 统一保活）。
   - 外部 CLI 存在共享工具总数上限时（如 Antigravity 的工具预算），经 `antigravityToolCatalog.ts` 控制暴露目录体积，确保 Orca 与插件发现入口不被挤出（#12663）。
   - 非空结果只允许按精确调用 ID 或完整入参关联，不按插件和工具名猜测；ACP 仅在成功但无输出时保留旧的宽松关联。引擎失败保留原诊断，只有未给出错误文本且宿主也报告失败时才补充错误；中断不回填。媒体操作对象在裁剪预算内整体保留，不拆散按钮及其任务 ID。
   - 裁剪回执、数据库落库和手机投影共用结果展开规则：内层声明内联的单图／单视频 URL 不升为自动卡片；显式顶层引用、媒体账本和其他呈现令牌不受影响。
   - 每次 MCP 调用只由实际执行入口记录一份呈现回执：本机 Claude SDK 由插件网关记录；HTTP 调用只由桥记录（ACP 仍走专用桶）。远端 Claude 也会附带工具调用 ID，该 ID 不能作为进程内执行的依据。成功匹配即消费，不把旧卡片留给后续同入参调用。
   - 插件卡片交接等本机 ghost agent 回调必须显式接纳本机插件引擎会话（#13011）。

## 5. Briefing、斜杠指令与协议扩展不变量

1. **首轮 Briefing 与防斜杠误触发（#12683）**：
   - 用户自定义提示词只经 ACP 标准 `systemPrompt` 协商交出（本机与托管任务的取值见
     [协议记录](protocol-compatibility/plugin-harnesses.md) 的「用户自定义提示词」一节）。
   - 插件引擎不接入 Cindy 的 system prompt（保持内置引擎前缀与缓存稳定）。新会话首条用户消息前按固定顺序附适用段落：`远程工作区说明 → 伙伴说明 → 记忆说明 → 已装插件花名册（仅 cindy MCP 实际挂载时）→ Skill 清单（内置 Pi 范围，隔离进程扫描）→ 协同说明`。
   - 2026-11-27 用户决定：在 2026-11-24 已批准的花名册和 Skill 清单之外，本机普通插件引擎新会话（含 Antigravity、DeepSeek Harness）也复用内置引擎的协同发现原文。仅当全局协同启用、项目未禁用，且对端 `initialize` 声明支持对应传输、`session/new` 请求带了 `cindy_orca`、会话建立成功时才准备说明。这不证明逐个 MCP 服务已连通或工具已可调用，不新增探活。
   - 说明写入首条普通提示前，宿主可在同一任务恢复原生会话时交接待发说明，并重新检查全局／项目开关、MCP 传输和请求及建立结果、协同角色。首条普通提示写出，或任务成为 Lead／Worker，均清除待发状态；已有角色只附角色说明。伙伴、Review、没有待发状态的普通恢复均不附发现说明。和 Lead 说明一样，交接只存在宿主内存，宿主进程重启后不补发。
   - 同账号另一台电脑上运行的插件引擎普通任务暂不附协同发现说明；内置引擎在同场景仍会附（`apps/desktop/src/main/maker-host/index.ts` 的启动钩子，原 2693–2702 行）。待远程路径单独评审后再对齐。
   - 宿主拼入的非用户文本必须清洗独立 `/命令` 的前导 `/`（不动路径、URL 与用户原话），防止 `agy acp` 等对端自动激活非预期工作流。只有原样交给 CLI 的斜杠命令才把首轮说明顺延到下一条普通消息；由 Cindy 展开为文本的 `/Skill` 按普通消息处理，首轮说明随该条发出。
   - 桌面 `/` 菜单读取插件引擎 Skill 清单必须按 `agentKind: 'acp'` 走 `AcpAgent.listAgentSkills`，不得借用内置 Pi 的清单。
   - **长会话压缩后持久 Briefing 自动恢复与跨恢复水位持久化**：ACP 对端上下文压缩会裁剪早期轨迹中的首轮持久说明（Maker Memory、已装插件花名册、Skill 清单、伙伴说明、远程工作区说明、授权目录清单与仍活跃的 Orca 角色说明）。`AcpSession` 监听三类压缩信号：① 显式 `sessionUpdate: 'context_compacted'`；② `usage_update._meta.cindy.compacted === true`；③ 首轮说明送达且窗口选型稳定后的断崖下跌（`used > 0`、`peak >= min(40_000, floor(window * 0.25))`、`used <= peak * 0.55` 且 `peak - used >= 25_000`）。命中后按懒加载重新拉取最新持久内容，在下一条普通用户消息前一次性补注（原样斜杠命令顺延不消费，一次性切换交接稿不重注，只读 `reviewMode` 永不补注），避免未压缩轮次破坏提示缓存。宿主通过 `apps/desktop/src/main/maker-host/pluginEngineBriefingState.ts` 在 `owners/<账号>/plugin-engine-briefing-watermarks.json` 按 `nativeSessionId` 仅持久化非敏感数值水位（峰值 token、窗口大小与 `briefingRefreshPending`，达里程碑或状态翻转才落盘，不存任何用户消息或路径，跨账号分享访客会话跳过），确保进程重启或冷恢复也能识别已压缩会话而不干扰未压缩会话。
   - **插件引擎自动压缩分隔线（2026-12-04）**：上述信号命中时，`AcpSession` 另出一条与内置引擎自动压缩同形的 `compact_boundary`（`trigger: 'auto'`），压缩前取本次会话里亲眼看到的上一次读数，压缩后取变小的新读数，拿不到可信数字就不带（显式 `context_compacted` 只带压缩前；带标记但没变小的读数两个都不带）。回合中途压缩时先收住正在输出的回复与思考，分隔线留在当前回合；回合之间为 `turnScope: 'background'`。不发 `done`、不算回复与后台工作、不打断回合。只有本次会话里看到压缩前读数时才出（`autoCompactBaseline`）：加载回放、恢复后与切换模型／思考档位后的第一个读数、`reviewMode`、会话关闭中、手动 `/compact` 那一轮及其之后对端迟报的同一次压缩一律不出；同一次压缩只出一条：出过分隔线（或手动 `/compact`）之后、对端报出比压缩后更大的读数之前，再来的压缩信号（先骤降后 `context_compacted`、带标记读数重复等）都算同一次（`latestCompactedContext`）；骤降阈值不变（agy 实测 486,723 → 45,177、499,066 → 33,244 远低于阈值）。Briefing 补注与水位持久化不受这些条件影响。分隔线走现有 `maker:event` 实时通道，与内置引擎一样不写入任务历史。依据与范围见 [ACP 插件桥接「插件引擎自动压缩分隔线」](../plans/acp-plugin-bridge.md#插件引擎自动压缩分隔线2026-12-04)。
2. **协议扩展与运行期能力同步**：
   - **插话（`_session/steering`）**：支持 `injected`、`queued`（不提前截断当前回复段）、`promptRequired`（改下一轮发送）、`startedNewTurn`（按回合外工作显示）四类结局；超时／断连按 `delivery uncertain` 暂停队首不重发；若声明后实际返回 `method not found`，立即撤回 `sameTurnSteer` 能力并通过 `AgentSessionHandle.onCapabilitiesChange` 同步到 remote-agent、输入协调器与手机端（#13231）。
   - **每轮权限闸（`_meta.permissionGate`）**：支持引擎每轮带 `turnId`，受限轮次带 `scope: 'all-tool-calls'`，宿主只受理当前轮（或空闲时最近正常结束轮）的请求并按 ACP `kind` 与 `rawInput.command` 执行频道安全策略；未声明该能力的引擎在策略轮受理前以 `TurnPermissionPolicyUnsupportedError('acp', mode)` fail-closed。
   - **问题卡（`elicitation/create`）**：经 `packages/maker-core/src/agents/acp/elicitation.ts` 转换为原生 `ask_user_question`，强制校验 schema 约束，并把成对的 `k` + 可选纯文本 `${k}_other` 折叠为单题选项 + 自填框（#13001）。
3. **用量与计费归因**：
   - 回合 token 从 `session/prompt` 结果的 `usage` 结算，保留 `promptModel` 与零值；设备托管的 ACP token 在控制端结算。企业非网关上报按[插件引擎能力台账](../product-rules/plugin-engines-and-models.md#3-插件执行引擎能力对齐台账)检查成员授权、引擎用量能力及公开模型白名单。限额自动继续只认 `error.data._meta.cindy.resetsAt`，不解析外部错误原文。

4. **任务中途切到插件引擎的交接**：
   - 本机从已有 ACP `usage_update.size` 记下目标供应商和实际模型最近一次有效的窗口。只留在宿主内存，不随会话退出清除；宿主重启或切换登录状态后不复用旧值。只接受正整数，最多 4,000,000 token（内置模型目录最大为 3,500,000，向上取整留余量）。无效更新不覆盖已有的有效值。
   - 用同一套交接长度算法：窗口的 30%，最多 100,000 估算 token 和 250,000 字符；已知下一条输入长度时额外留出空间。没有可匹配的窗口（包括未报告实际模型或选择默认模型但尚不知实际路由）则保持 16,000 字符。
   - 另一台电脑执行和分享执行的目录不提供这个运行期窗口，继续使用 16,000 字符。不新增远程请求，也不把本机同名模型的窗口当作远端窗口。

5. **手动压缩（2026-11-30）**：
   - `manualCompact` 只在对端最近一次 `available_commands_update` 含 `compact` 时为支持，随上报变化；同名的 Cindy Skill 不算。
   - 支持时 `AcpSession.compactSession` 在同一原生会话里发裸 `/compact` 作为宿主回合，不关会话、不写交接；这一轮的回复、思考与工具输出不展示也不保存，事件只有 `turnScope: 'background'` 的压缩状态、`trigger: 'manual'` 的 `compact_boundary` 与收尾状态（与 Pi 空闲手动压缩同形），不发 `done`。这一轮的用量读数不参与自动压缩识别，之后对端再报的同一次压缩不再出自动分隔线。聚焦指令一律拒绝（`UNSUPPORTED_CAPABILITY`），不拼到命令后面。
   - 对端未上报时保持 Desktop 原有交接重建；远程、SSH 与正在运行的任务保持原有拒绝。行为与实测依据见 [ACP 插件桥接「插件引擎原生压缩」](../plans/acp-plugin-bridge.md#插件引擎原生压缩2026-11-30)。

## 6. Review 清单与最小回归入口

新增或修改任何任务、模型、对话、协作、自动化、IM 或多端功能时，逐条核对：

1. 是否把 `agentKind` 写死为三引擎枚举，或出现 `else → claude-code` 隐式回落？
2. 遇到 `agentKind === 'acp'` 时，`providerId`（含 `~<suffix>`）与 `agentDeviceId` 是否完整透传、持久化并参与准入？
3. 若该功能暂不支持插件引擎，是否在入口与执行端双向 fail-closed（返回明确错误／隐藏入口），而不是静默降级？
4. 若触及新任务草稿或模型选择器，是否同时验证了插件执行引擎（`PluginEnginesSection`）与插件路由模型（`PluginModelsSection`）的遮罩、收藏与远控边界？
5. 若触及远程控制或手机端，是否核对旧被控端 `CHANNEL_NOT_ALLOWED` 降级、图标大小预算与 `steerUnsupported` / `onCapabilitiesChange` 同步？
6. 若修改了 ACP 协议扩展或插件可见字段，是否同步更新了 `docs/dev-rules/protocol-compatibility/plugin-harnesses.md` 与 `cindy-plugin-creator/references/plugin-harnesses.md`（并新增 `apps/desktop/resources/system-skills/_versions/` 记录文件）？

最小回归入口（按改动范围挑选）：

```bash
# maker-core ACP 引擎与类型穷举
pnpm --filter @cindy/maker-core test -- src/agents/acp/acp-session.test.ts src/types/common.test.ts

# Desktop 插件引擎注册、准入、切换、账号、选择器与分隔卡
pnpm --filter desktop exec vitest run \
  src/main/cindy-brain/__tests__/pluginHarnesses.test.ts \
  src/main/maker-ipc/__tests__/pluginEngineSessionAdmission.test.ts \
  src/main/maker-ipc/__tests__/pluginEngineSessionSwitch.test.ts \
  src/main/maker-ipc/__tests__/turnModelAttribution.test.ts \
  src/main/plugin-engine-accounts/__tests__/runtime.test.ts \
  src/renderer/components/new-chat/__tests__/PluginEnginesSection.test.tsx \
  src/renderer/components/new-chat/__tests__/PluginModelsSection.test.tsx

# Mobile 插件引擎选择器与插话降级
pnpm --filter mobile exec vitest run \
  src/__tests__/pluginEngines.test.ts \
  src/__tests__/inputProjection.test.ts
```
