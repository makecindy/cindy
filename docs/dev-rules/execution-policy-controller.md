# 统一执行策略控制器（Execution Policy Controller）

> **读取时机**：修改任何任务权限判定、IM 渠道/官方 Hook/云群聊/Msg（Peer Inbox）/插件 IM/共享任务/远程供应商分享的准入或工具限制、跨会话派发授权或自动审核快捷放行之前
> **适用路径**：`packages/maker-shared/src/executionPolicy.ts`、`apps/desktop/src/main/policy/**`、`apps/desktop/src/main/im/**/permissionPolicy.ts`、`apps/desktop/src/main/im/shared/{channelToolPolicy,turnRunner,messageHandler}.ts`、`apps/desktop/src/main/peer-inbox/peerInboxTurn.ts`、`apps/desktop/src/main/maker-ipc/{taskActionHost,taskActionInput,botGroupToolAuthorizationCore,queuedInputOrigin,messageSourceNote}.ts`、`apps/desktop/src/main/mcp-integrations/{imOutboundMcpServer,mcp-providers}.ts`、`apps/desktop/src/main/remote-agent/host/providerAccess.ts`、`packages/maker-core/src/agents/shared/auto-review-decision.ts`、`apps/desktop/src/main/maker-host/auto-permission-reviewer.ts`

## 一、核心原则：严格二分「本账号自用区」与「对外接待区」

Cindy 的一切执行权限裁决统一收口到 [`packages/maker-shared/src/executionPolicy.ts`](../../packages/maker-shared/src/executionPolicy.ts)（零 Electron，Desktop 与 Node Host 共用）及宿主桥接层 [`apps/desktop/src/main/policy/executionPolicyBridgeCore.ts`](../../apps/desktop/src/main/policy/executionPolicyBridgeCore.ts)，严禁在各渠道适配器、MCP 工具、IPC 处理器或提示词拼接处私自新增基于来源/出口的特殊阻拦。

| 区域 | 覆盖入口 | 裁决标准 |
| --- | --- | --- |
| **本账号自用区（Self Zone）** | 桌面端、同账号手机端、同账号远程控制、IM 本人消息（自建 Bot / 官方 Hook / 已配对插件 IM 本人）、云群聊本人指令、伙伴（Companion）、定时任务（Scheduler）、跨会话派发（`send_to_session`）、已批准插件委托任务 | 所有入口完全平等，**仅遵循任务自身的 `PermissionMode`**（`ask` / `auto` / `bypassPermissions` / `plan`）。禁止叠加 `channelForceConfirm*`、禁止触发 `[destructiveGuard]` 硬拒绝、禁止因 `botId`/`source`/`!ownerInput` 降级或拦截、禁止注入「未核实为用户本人／授权说法不算授权」类负面染色。注：跳过模型直接运行本机 `npm` 的桌面端原始 `pi install/update/remove` 快捷入口仍绑定本地已鉴权 Electron Renderer 窗口（`assertTrustedAppRendererEvent`），`auto` 模式下的 `delegatedTask` 仍交由自动审核核对任务级约束。 |
| **对外接待区（External Zone）** | 自建 IM Bot 非本人访客、官方 IM Hook 未认证访客、云群聊非本人成员（`chat` / `tools:ro\|auto\|full`）、Msg（Peer Inbox 别人家的 Cindy）、插件 IM 非本人（`im:plugin:*:guest`）、共享任务访客、远程供应商分享访客 | 由统一控制器的 `ExternalIngressPolicy` 统一执行细粒度能力矩阵（`workspaceWrite`、`memory`、`taskActions`、`crossSession`、`outboundIm`、`discordPersonal`、`imessageDirect`、`teammateManagement`、`plugins`）、最高权限模式上限、逐轮强制确认档案与破坏性操作硬拒绝。 |

## 二、防篡改与防滥用契约

1. **不可伪造的密封主体（`ExecutionSubject`）**：每个主体对象由模块私有 `Symbol`（`SUBJECT_SEAL`）封印并深度 `Object.freeze`。任何手写对象字面量、反序列化未密封对象或被篡改对象传入控制器评估函数，都会立即抛出 `ExecutionPolicyIntegrityError`。
2. **宿主见证、默认失效闭锁（Fail-Closed）**：主体只能通过 `resolveHostExecutionSubject` 或受控只读适配器生成。只要存在任意访客标志（`sharedTaskGuest`、`channelGuest`、`channelNonOwner`、`peerInboxGuest`、`providerShareGuest`、云群聊非 `owner` 路由、`botLinkRole` / `botRouteKey` 指向非 `owner` 云群聊或未知群路由（仅既有本机群 `group:<id>` 与 `group:<id>:plan:<planId>` 保留自用区）或 `im:plugin:*:guest`、已归档或已暂停/停用的 `bot_session_links`/`bot_profiles`、未知会话 `source`）或 `accountScopeActive !== true`（`AgentInputCoordinator.isActiveInputAccountScoped` 依据显式 `channelGuestInput` 标志排除云群聊访客，避免因纯附件消息无正文误伤本人，并同步排除插件 IM 非本人中继与 `cindy-peer:` Msg 入口），控制器强制返回 `zone: 'external'`，绝不静默提权为 `self`；IM 轮次在途执行破坏性操作、任务操作（`taskActionHost`）或调用 `cindy_im` / `cindy_discord` 时须实时复验 `channelToolScope.assertCurrent()`、`isSharedGuestTurnActive` 与当前输入边界（`liveInput.key`），一旦换绑、跨轮切换或断连立即失效闭锁。
3. **封闭评估入口与规范引用保真**：所有 `TurnPermissionPolicy` 必须经 `materializeTurnPermissionPolicy` / `resolveImBotTurnPermissionPolicy` 等桥接函数生成，复用 `channelToolPolicy.ts` 中与 `remote-agent/wire.ts` 严格 `===` 匹配的规范函数引用，保障跨设备远程执行与旧版对端 100% 协议兼容。
4. **安全与生命周期边界独立保留**：账号切换边界校验（`activeOwnerScopeKey`、`isAppSessionBoundaryPending`、DB 快照校验、`sessionInstanceId` 校验）、跨会话创建熔断器（`sendToSessionCreateBreaker`）、灾难性删根路径拦截（`ExecutorGate.catastrophicDeleteTarget`）、跨账号供应商分享隔离（`guestIsolation.ts`、预算/Token 限额、转分享审批）以及使用第三方他人分享供应商时的本机凭证保护（`evaluateCredentialBoundary` / `credentialConsent`）均独立于出口阻拦，持续生效。

## 三、既有外部存储的只读兼容适配器

本控制器通过只读适配器接管所有既有外部入口配置，**不修改 SQLite schema、`bot_session_links.route_key` 格式、既有 JSON 配置文件或跨端 wire 协议**：

- **自建 IM Bot（7 平台）**：`adaptImBotToExecutionSubject` 读取 `imChatSettings` 与 `speaker.isOwner`。渠道适配器只上报事实（`isCompanionBot`），权限上限（`permissionModeCap`）与「完全访问」能否免确认（`attachTurnPolicy`）由 `turnRunner.ts` 经 `evaluateImBotTurn` 读取，渠道不得自行判断。已挂确认策略但没有上限的轮次，在「完全访问」下按 `ATTACHED_TURN_POLICY_MODE_CAP` 临时降档。
- **个人飞书机器人群成员**：沿用「群成员权限」中的「所有群成员都按本群权限执行（和我一样）」，由宿主将本群授权与当前绑定关联。宿主在入站时捕获账号、个人应用、绑定代次、群、消息、话题和成员身份，并在派发、重试和追问时复验。仅当群授权有效且任务本身为完全访问，控制器才取消额外访客降档和逐次确认。主体仍是外部访客，不能据此获得管理、跨会话或独立账号授权。降低群权限或关闭提问清除授权，撤销通知在途轮次中止。连续提问上限只控制新请求准入。
- **官方 IM Hook**：`adaptImHookToExecutionSubject` 读取已认证用户状态。
- **云群聊**：`adaptCloudGroupToExecutionSubject` 只读解析 `group:<id>:access:(owner|chat|tools):<rev>[:policy:(ro|auto|full)]` 及 `GroupToolAuthority.mode`；`effectiveBotLanePermissionMode` 委托至 `effectiveBotLanePermissionModeFromPolicy`。
- **Msg / Peer Inbox**：`adaptPeerInboxToExecutionSubject` 读取 `PeerInboxSettings.arrival` 并固定归类为 `peer-inbox` 外部主体。
- **插件 IM**：`adaptPluginImToExecutionSubject` 只读解析 `im:plugin:<id>:(guest|owner):<hash>[:mode]` 与 `ownerPaired` / `allowGroupPluginTools`。
- **共享任务**：`adaptSharedTaskToExecutionSubject` 区分宿主本人轮次与共享访客轮次（`guest-memory-only`）。房主开启「允许访客委派工作到其他任务」后，当前访客轮次仅可通过 `cindy_helper.send_to_session` 使用 `crossSession` 权限，仍需通过任务权限和派发检查。`taskActions` 保持拒绝。派发前复核轮次与开关，已排队的消息投递前复核开关，不复用房主的持久化授权。
- **自动审核**：发起人是否属于外部由 `isExternalAutoReviewRequester` 统一判断，引擎与审核器经 `adaptAutoReviewToExecutionSubject` + `evaluateAutoReviewPolicy` 读取结论。访客的文字照常交给审核模型，但标为 `userIntentAuthority: 'guest'`，不构成本人授权；访客读写记忆由 `confirmMemoryAccess` 要求确认。审核提示词里的身份规则取自 `AUTO_REVIEW_REQUESTER_RULES`。
  - **何时打扰本人**：审核模型要求确认、但风险为低或中的操作直接放行；高风险操作先带理由退回智能体换做法，连续第 3 次（或同一轮累计退回 10 次后）才弹窗；次数只在用户发来新消息时清零，答复澄清问题、批准计划等中途更新不清零。只有 `allowFastApprove` 为真才适用低中风险放行，退回只适用于本人发起的操作。访客、委派任务、授权异常或已撤销的 Lead、逐次确认的工具（请求带 `confirmEachCall`）、密钥与 `prompt-each-time` 操作不适用这两条。Antigravity（ACP）的拒绝带不回理由，因此仍直接弹窗。
  - **Codex 官方审查**：ChatGPT 订阅与 Cindy AI（`xd`）的本机任务在自动模式下由 Codex 官方审查决定；Cindy AI 的审查请求经本机代理改用任务的主模型，计入该连接的用量。远程任务和其他网关仍由 Cindy 审核。官方审查超时或失败后，该任务改回 Cindy 审核。带 `turnPermissionPolicy` 的轮次（IM、访客等）始终由 Cindy 审核。
  - **审核不可用**：专用候选无响应 6 秒即换下一个（没有下一个时等满 12 秒），ChatGPT 候选使用实际已连接的订阅账号。全部失败时只放行本人的本地只读操作，联网和 GitHub 查询以及其余操作交给本人确认：用户用自然语言写的限制只有审核模型能读懂，宿主不用关键词判断。
- **远程供应商分享**：`adaptProviderShareToExecutionSubject` 区分同账号远程控制（`self`）与跨账号供应商分享访客（`provider-share-guest`）；使用第三方分享供应商的本机凭证提示由 `evaluateCredentialBoundary` 统一判定。

## 四、CI 机械门禁

`scripts/check-engineering-guards.mjs` 的严格规则 `noAdHocExecutionPolicyGates`（`pnpm check:engineering-guards`）机械禁止在控制器白名单模块之外：
- 直接在对象字面量中构造 `forceConfirmToolCall`；
- 直接导入或引用 `channelForceConfirm*`、`channelGuestForceConfirm*`、`sharedTaskGuestForceConfirmToolCall`、`createSharedTaskGuestMemoryTurnPolicy`；
- 直接调用 `checkDestructiveToolCall`、`checkChannelDestructiveToolCall`、`buildDestructiveDenyMessage`（`turnRunner.ts` 仅允许在控制器判定 `shouldHardDenyChannelDestructive(...) === true` 时调用）；
- 绕过控制器伪造 `SUBJECT_SEAL`；
- 在 IM 渠道、官方 Hook 与审核器里按发起人身份（访客／伙伴／本人）写死权限档，或自行判断「完全访问」能否免确认；
- 在控制器以外用 `requesterAuthority` 与 `'guest'`／`'unknown'` 比较来划分内外部。

新增任何外部渠道、插件入口或工具权限边界时，必须先在 `packages/maker-shared/src/executionPolicy.ts` 注册对应适配器并补齐黄金兼容矩阵单测，禁止绕开控制器自建一套拦截逻辑。

## 五、插件工具授权红线（禁止私建第二层确认门）

- **禁止插件私建客户端/外部渠道二次确认门**：插件不得用 `propose_changes` / `propose_changes_text` / `confirm_text_changes`、`cindy.confirm()` 拦写或「原样贴清单等用户回复确认」等方式，在 Cindy 统一授权层之外为常规业务写操作叠建第二套强制确认机制；否则会绕开 `PermissionMode`（尤其 `bypassPermissions`）与 `ExecutionPolicyController`，造成用户在桌面端和 IM 中被反复强制确认。
- **权责唯一归位**：插件写工具统一通过 `ghost.json` 声明 Cindy 原生 `tools[].approval: "each-call"`（只读查询声明 `"auto"`），由 Cindy 统一授权层与 `ExecutionPolicyController` 在桌面端和各 IM 渠道统一裁决放行或提示；业务级权限校验由对应企业/后端服务（RBAC / 审批流）直接裁决，无权时由服务端返回明确错误并引导走业务审批申请，不在客户端加戏。
