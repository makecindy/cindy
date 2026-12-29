# ACP 插件执行引擎与插件模型不可约简契约

> **读取时机**：修改 `EngineKind` 分发、ACP 引擎、插件引擎准入/切换/收藏/账号池或插件路由模型之前
> **适用路径**：`packages/maker-core/src/agents/acp/**`、`packages/maker-core/src/types/common.ts`、`packages/device-link/src/modelFavorites.ts`、`apps/desktop/src/main/cindy-brain/pluginHarnesses.ts`、`apps/desktop/src/main/plugin-engine-accounts/**`、`apps/desktop/src/main/maker-ipc/{pluginEngineSessionAdmission,sessionAgentSwitchHandler,pluginEnginesIpc}*`、`apps/desktop/src/shared/{agentKindConversion,pluginEngines,pluginModelPicker}.ts`

- **四引擎穷举**：`EngineKind = AgentKind | 'acp'`。所有引擎分发使用 `matchEngineKind` / `assertNeverEngineKind`，严禁 `else → 'claude-code'` 隐式回落；不支持的入口双向 fail-closed。
- **`acp` 必配 `providerId` 与单账号后缀**：格式为 `acp-plugin:<instance>:<engine>` 或带独立单账号后缀 `~<8 位小写字母数字>`。查基础引擎注册项用 `acpHarnessKeyFromProviderId`（剥离后缀），查独立账号供应商设置用 `pluginEngineKeyFromProviderId`（保留后缀）；缺合法 `acp-plugin:` 前缀必须在准入层拒绝。
- **跨端收藏 wire 兼容特例**：写入 `packages/device-link/src/modelFavorites.ts` 收藏表时，插件引擎 `agent` 固定写 `PLUGIN_ENGINE_FAVORITE_WIRE_AGENT`（`'cc'`），**严禁发 `agent: 'acp'`**（否则旧 Desktop/Mobile 拒绝整张收藏表）；新端凭 `providerId` 中的 `acp-plugin:` 识别。
- **后端单点准入**：绝不信任前端 `hidden` 状态（`hidden` 仅控陈列、不阻准入）；用户关闭任一模型后 `defaultModelAllowed === false`，执行端必须拒绝 `model === 'default'`。
- **身份保留与懒启动**：分隔卡/摘要/反馈/图标全程保留 ACP 身份不回落 Claude；切换至插件引擎采用发送时懒启动，发前检查须优先核对持久化路由；跨账号分享须同时满足 `remoteWorkspace && guestWorkspace`。

## 打开引擎自有会话

「设置 → 任务导入」的引擎分组打开的是原会话，不是导入副本：任务直接绑定原生 `sessionId`，续聊写回原引擎。

- 关联身份是「插件引擎路由 + 原生 `sessionId`」。`session_imports.source` 写完整 `providerId`、`mode` 为 `native`；文件导入器的来源（如 `antigravity`、`deepseek`）始终是副本，只标记「已导入过副本」，不得改绑到原会话。是否已关联只看任务当前绑定的引擎、账号和原生 `sessionId`；任务换过引擎或会话后不再算关联，重新打开时新建任务，不改动旧任务。
- 列表与首次打开各用一次短连接（`packages/maker-core/src/agents/acp/native-sessions.ts`）。历史只在首次 `session/load` 的响应返回前收集一次；普通恢复仍走 `openAcpSession`，不输出回放。
- 首次打开失败不留下任务，也不得用 `session/new` 顶替。回放的用户消息带 `sourcePlugin`，不作为用户授权。
- 只列默认账号下的会话；独立账号供应商和仅转发宿主模型的引擎不提供此入口；默认账号已暂停、移除或移到独立供应商、原生 `sessionId` 已绑定到其他账号时拒绝打开；后台隐藏任务正在使用的会话不列出。不做后台轮询和双向合并。

## 本机 Gemini API 模型转发

`hostModelRouting.protocols` 可声明 `google-generative-ai`，用于使用原生 Gemini API 的本机自定义供应商。`CINDY_HOST_MODEL_PROXY_URL` 为回环地址根路径，入口可将 `CINDY_HOST_MODEL_PROXY_TOKEN` 作为 `x-goog-api-key` 提交。代理提供 `/v1beta/models` 及当次授权模型的 `generateContent`、`streamGenerateContent`，流式调用使用 SSE。宿主在准备请求时提供模型标识，出站模型从路径确定，凭据在宿主内注入。旧宿主忽略未知协议，旧引擎沿用既有地址和授权方式。

## 本机 Cindy AI 模型转发

内置 Cindy AI 供应商 `xd` 可作为 `hostModelRouting` 的普通供应商匹配：`providers` 省略或包含 `xd` 即可，其他内置供应商继续只开放 xAI 订阅与个人自定义 BYOM。由任务所在电脑（Desktop 或 Node Host）本地代理转发，不支持 SSH 工作区；账号无权使用 Cindy AI、`xd` 已停用、网关端点或 Cindy AI Key 缺失时不启动代理。模型必须来自当前 `xd` 目录，且其可用协议属于 `hostModelRouting.protocols`；`openai-completions` 按 `openai-chat` 转发。代理固定当次模型和协议，在宿主内注入凭据：`anthropic-messages` 发送到 `/v1/messages` 并同时注入 `x-api-key` 与 `Authorization: Bearer`，`openai-responses`、`openai-chat` 与 `google-generative-ai` 只注入 `Authorization: Bearer`。每条请求重新读取当前 Key；账号、Key、端点或模型路由失效时撤销代理，上游 401 报告当前 Key 失效。用量按 `cindy-ai` 计费来源归因，并按网关定价估算任务费用，不占插件账号额度。旧宿主不识别 `xd` 行；插件继续使用自己的登录与配置。

## Cindy 会话上下文快照

普通插件任务可按 [ACP 扩展](protocol-compatibility.md#cindy-会话上下文快照)协商系统附录。只移动经既有作用域与 MCP 筛选的个性化、插件/技能索引、记忆索引与规则、通用工具说明；不借系统附录授予权限。审查、应用工具限制模式和伙伴任务不启用。Cindy 只在当前运行中保留最近使用的快照，缓存命中时子进程接回用原字节，淘汰后再打开或冷恢复时重新生成；远端沿用启动选项已有的快照输入，不加跨设备传输。未匹配的宿主/插件继续旧路径，已接回快照的会话在同一运行中降级时只在下一条普通消息补一次允许的上下文。系统附录和动态说明分开：插件用 `usage_update._meta.cindy.compacted` 报压缩；新版会话只在消息里补动态说明，旧路径继续按既有规则恢复上下文。作者约定见 [内置作者手册](../../apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-harnesses.md#4644-cindy-会话上下文快照)。

## 本机企业 BYOK 模型转发

`byokModelRelay` 仅申请 BYOK 安装授权；引擎须经 `PUT /harnesses` 上报 `available: true`，且生效的 `hostModelRouting.protocols` 包含 `anthropic-messages`。运行时路由整份覆盖静态声明，省略路由时使用静态声明，与普通宿主路由一致。插件拿不到密钥。首版仅支持来源为企业、由企业统一管理且使用 Anthropic Messages 格式的 BYOK 连接；个人自行配置的 BYOK 不在范围内。个人和企业使用的 Cindy AI 模型都不需要这项授权，也不受它控制。以后若扩大适用范围，必须用新的授权说明 key 让用户重新确认，不能沿用现有批准。要显示企业 BYOK 模型行，生效的路由须省略 `providers` 或在名单中包含 `byok`。`["byok"]` 只配企业 BYOK，不含个人自定义供应商或 xAI；和其他条目按并集匹配。不能逐个列企业 BYOK ID，显式空数组仍会被拒绝。

企业路由复用 `acp-plugin:<实例>:<引擎>@<供应商>`。模型更换沿用宿主路由的运行时刷新：先保存新型号，只关闭当前任务的引擎，下次启动使用同一任务原生会话 ID 和新路由；不向旧进程热切模型。包装进程退出触发原 ACP 中断处理；已有活跃轮次只发「继续」而不重放用户输入。断网续跑仍要求现有网络分类识别上报的状态，宿主不猜测外部 CLI 的报错文本。包装进程内部的 CLI 重启由插件处理，不主动断开 Cindy 的 ACP 会话。

企业管理员可在供应商目录绑定当前企业市场插件。绑定模型与内置执行引擎并列，可独立声明 Messages 转发，不借用 Claude Code 路由。绑定期间只允许匹配的模型；成员手动安装且未被绑定的插件沿用原有批准与配对规则。绑定授权不修改成员批准，撤销绑定时运行中的绑定会话立即中止。

宿主转发的上游用量按请求记到任务，以企业供应商作为计费来源；符合与内置引擎的企业 BYOK 用量相同的上报条件时，复用现有企业用量上报。ACP 的 prompt_end 和压缩回执不再重复结算或上报。普通 ACP 仍沿原用量和已批准的上报范围处理。账号、路由或插件授权变化只撤对应包装进程权限，不影响其它任务。作者和兼容约定见 [插件引擎协议](protocol-compatibility.md#本机企业-byok-模型转发)。

支持的企业插件引擎可以在 Cindy 桌面端本机使用当前企业为该成员配置的 Anthropic Messages BYOK 对话模型。安装确认单独说明这项能力；插件拿不到企业 BYOK 密钥，用量按实际模型供应商计入当前任务。选择另一个模型时重启该任务的引擎，不关闭别的任务。旧插件不受影响。任务和转发始终在持有企业凭证的这台电脑上运行；同账号手机远程操作、共享任务访客发消息与使用企业 BYOK 模型的内置引擎任务一致，用量计入这台电脑的当前账号。第一版不提供在其它电脑上运行（远程执行、供应商分享借用）、Node Host 或其它接口格式。

## 发起者身份投影与策略拒绝语义

- 宿主默认在 `session/prompt` 与 `_session/steering` 的 `_meta.cindy.actor` 上按 append-only 方式透传 `{ version: 1, kind: "owner" | "automation" | "guest" | "unknown", surface?: string }`（无需 `initialize` 协商）。该字段仅作只读投影，不改变宿主侧 `self` / `external` 权限裁决：`self` 区内 `companion` 归属 `owner`，`scheduler` / `session-handoff`（含 `autoResume`）/ `plugin-task` 归属 `automation`，`external` 区按 `requesterAuthority` 映射为 `guest` 或 `unknown`。
- 当 ACP 引擎在 `session/prompt` 返回 `stopReason: "refusal"` 且附带 `_meta.cindy.refusal = { kind: "policy", message?: string }` 时，宿主对 `message` 经 `sanitizeAcpActionRequiredText` 清洗截断，并以独立原因码 `acp-policy-refusal` 终止本轮；协调器、交接历史裁剪、智能路由候选恢复、中断自动续跑、渠道过载回退、子任务失败回执以及双端错误横幅均将 `acp-policy-refusal` 排除在模型安全拒答与换模重试之外。

