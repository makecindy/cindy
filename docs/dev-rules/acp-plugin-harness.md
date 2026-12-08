# ACP 插件执行引擎与插件模型不可约简契约

> **读取时机**：修改 `EngineKind` 分发、ACP 引擎、插件引擎准入/切换/收藏/账号池或插件路由模型之前
> **适用路径**：`packages/maker-core/src/agents/acp/**`、`packages/maker-core/src/types/common.ts`、`packages/device-link/src/modelFavorites.ts`、`apps/desktop/src/main/cindy-brain/pluginHarnesses.ts`、`apps/desktop/src/main/plugin-engine-accounts/**`、`apps/desktop/src/main/maker-ipc/{pluginEngineSessionAdmission,sessionAgentSwitchHandler,pluginEnginesIpc}*`、`apps/desktop/src/shared/{agentKindConversion,pluginEngines,pluginModelPicker}.ts`

- **四引擎穷举**：`EngineKind = AgentKind | 'acp'`。所有引擎分发使用 `matchEngineKind` / `assertNeverEngineKind`，严禁 `else → 'claude-code'` 隐式回落；不支持的入口双向 fail-closed。
- **`acp` 必配 `providerId` 与单账号后缀**：格式为 `acp-plugin:<instance>:<engine>` 或带独立单账号后缀 `~<8 位小写字母数字>`。查基础引擎注册项用 `acpHarnessKeyFromProviderId`（剥离后缀），查独立账号供应商设置用 `pluginEngineKeyFromProviderId`（保留后缀）；缺合法 `acp-plugin:` 前缀必须在准入层拒绝。
- **跨端收藏 wire 兼容特例**：写入 `packages/device-link/src/modelFavorites.ts` 收藏表时，插件引擎 `agent` 固定写 `PLUGIN_ENGINE_FAVORITE_WIRE_AGENT`（`'cc'`），**严禁发 `agent: 'acp'`**（否则旧 Desktop/Mobile 拒绝整张收藏表）；新端凭 `providerId` 中的 `acp-plugin:` 识别。
- **后端单点准入**：绝不信任前端 `hidden` 状态（`hidden` 仅控陈列、不阻准入）；用户关闭任一模型后 `defaultModelAllowed === false`，执行端必须拒绝 `model === 'default'`。
- **身份保留与懒启动**：分隔卡/摘要/反馈/图标全程保留 ACP 身份不回落 Claude；切换至插件引擎采用发送时懒启动，发前检查须优先核对持久化路由；跨账号分享须同时满足 `remoteWorkspace && guestWorkspace`。

## 本机独立连接的模型请求准备

Desktop 在本机普通会话的客户端握手中公布 `_meta.cindy.prepareModelRequest: 1`。托管执行、应用工具限定、只读评审以及已使用宿主模型代理的会话省略此字段。支持的引擎可在活跃普通轮次内调用 `_cindy/prepareModelRequest`，宿主按原生会话 ID 和当前轮次核验请求，再以 Cindy 自己绑定的业务会话查验授权。每轮最多一个并发请求。连接关闭、轮次结束、授权变化或未匹配授权时返回原样放行。旧引擎和旧 Host 可继续原来的请求流程。

## 本机 Gemini API 模型转发

`hostModelRouting.protocols` 可声明 `google-generative-ai`，用于使用原生 Gemini API 的本机自定义供应商。`CINDY_HOST_MODEL_PROXY_URL` 为回环地址根路径，入口可将 `CINDY_HOST_MODEL_PROXY_TOKEN` 作为 `x-goog-api-key` 提交。代理提供 `/v1beta/models` 及当次授权模型的 `generateContent`、`streamGenerateContent`，流式调用使用 SSE。宿主在准备请求时提供模型标识，出站模型从路径确定，凭据在宿主内注入。旧宿主忽略未知协议，旧引擎沿用既有地址和授权方式。

## 本机企业 BYOK 模型转发

`byokModelRelay` 仅申请 BYOK 安装授权；引擎须经 `PUT /harnesses` 上报 `available: true`，且生效的 `hostModelRouting.protocols` 包含 `anthropic-messages`。运行时路由整份覆盖静态声明，省略路由时使用静态声明，与普通宿主路由一致。插件拿不到密钥。首版仅支持来源为企业、由企业统一管理且使用 Anthropic Messages 格式的 BYOK 连接；个人自行配置的 BYOK 不在范围内。个人和企业使用的 Cindy AI 模型都不需要这项授权，也不受它控制。以后若扩大适用范围，必须用新的授权说明 key 让用户重新确认，不能沿用现有批准。要显示企业 BYOK 模型行，生效的路由须省略 `providers` 或在名单中包含 `byok`。`["byok"]` 只配企业 BYOK，不含个人自定义供应商或 xAI；和其他条目按并集匹配。不能逐个列企业 BYOK ID，显式空数组仍会被拒绝。

企业路由复用 `acp-plugin:<实例>:<引擎>@<供应商>`。模型更换沿用宿主路由的运行时刷新：先保存新型号，只关闭当前任务的引擎，下次启动使用同一任务原生会话 ID 和新路由；不向旧进程热切模型。包装进程退出触发原 ACP 中断处理；已有活跃轮次只发「继续」而不重放用户输入。断网续跑仍要求现有网络分类识别上报的状态，宿主不猜测外部 CLI 的报错文本。包装进程内部的 CLI 重启由插件处理，不主动断开 Cindy 的 ACP 会话。

宿主转发的上游用量按请求记到任务，以企业供应商作为计费来源；符合与内置引擎的企业 BYOK 用量相同的上报条件时，复用现有企业用量上报。ACP 的 prompt_end 和压缩回执不再重复结算或上报。普通 ACP 仍沿原用量和已批准的上报范围处理。账号、路由或插件授权变化只撤对应包装进程权限，不影响其它任务。作者和兼容约定见 [插件引擎协议](protocol-compatibility.md#本机企业-byok-模型转发)。

支持的企业插件引擎可以在 Cindy 桌面端本机使用当前企业为该成员配置的 Anthropic Messages BYOK 对话模型。安装确认单独说明这项能力；插件拿不到企业 BYOK 密钥，用量按实际模型供应商计入当前任务。选择另一个模型时重启该任务的引擎，不关闭别的任务。旧插件不受影响。任务和转发始终在持有企业凭证的这台电脑上运行；同账号手机远程操作、共享任务访客发消息与使用企业 BYOK 模型的内置引擎任务一致，用量计入这台电脑的当前账号。第一版不提供在其它电脑上运行（远程执行、供应商分享借用）、Node Host 或其它接口格式。
